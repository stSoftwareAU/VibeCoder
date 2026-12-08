/**
 * Dependency-age incident ledger (Issue #5751).
 *
 * A native package-manager age failure (for example
 * `ERR_PNPM_NO_MATURE_MATCHING_VERSION`) carries no eligibility date, so the
 * CI-fix lane used to buy a fresh paid repair every cycle on every pull
 * request, even after an agent had already proved that no eligible dependency
 * graph exists. The agent is asked to declare that proof as one
 * `vibe-dependency-age:` line in its `.pr_response_message`; this ledger
 * stores the verdict, per repo + dependency + version + a fingerprint of the
 * failure's normalised age-failure lines, until its earliest eligibility
 * passes. The fingerprint masks log timestamps, dates and pnpm's relative
 * "released N hours ago", so the same failure repeated on later pull requests
 * or runs stands down without an agent run. A material change (a different
 * constraint, version or registry message) does not match, so it is diagnosed
 * afresh and may record its own incident. When the date passes the record is
 * pruned and the next failure is diagnosed afresh (the recheck).
 *
 * The ledger is advisory and fails open: unknown or unreadable state never
 * suppresses a repair.
 */

import { atomicWrite } from "./file_utils.ts";
import type { Logger } from "../types.ts";
import { normalisedDependencyAgeSignals } from "./ci_failure_classifier.ts";

/** A parsed, dated, alternatives-exhausted age verdict. */
export interface DependencyAgeVerdict {
  dependency: string;
  version: string;
  /** ISO timestamp of the earliest eligibility. */
  eligibleAt: string;
  detail: string;
}

/** One stored incident. */
export interface DependencyIncident extends DependencyAgeVerdict {
  repo: string;
  firstPr: number;
  recordedAt: string;
  /**
   * SHA-256 of the normalised age-failure lines the verdict answered. Optional
   * only because records written before the fingerprint existed lack it; such
   * records are ignored (never match, so never suppress) and are pruned when
   * they expire (at most 30 days).
   */
  signalFingerprint?: string;
}

/**
 * Fingerprint of the normalised age-failure lines in `ageSignalText`, or null
 * when there are none (no evidence to key on).
 */
export async function dependencyAgeSignalFingerprint(
  ageSignalText: string,
): Promise<string | null> {
  const lines = normalisedDependencyAgeSignals(ageSignalText);
  if (lines.length === 0) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(lines.join("\n")),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An agent-declared date cannot park a pull request for longer than this.
 */
export const MAX_INCIDENT_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;

const LEDGER_FILE = "dependency-incidents.json";
const EXHAUSTED = /; eligible alternatives exhausted;/i;
const ELIGIBILITY =
  /\bearliest eligibility\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)\b/i;
const PACKAGE_NAME = /^[A-Za-z0-9@][A-Za-z0-9@/._+-]{0,213}$/;
const VERSION = /^v?\d[0-9A-Za-z.+-]*$/;
/** Bounds the tokens inspected so a hostile line cannot cost more than this. */
const MAX_DETAIL_LENGTH = 4096;

/**
 * The earliest-eligibility date of a dated, alternatives-exhausted verdict, or
 * `null`. Unlike {@link parseDependencyAgeVerdict} it does not require the
 * detail to lead with a package name and version: the CI-fix stand-down needs
 * only the date, as it did before Issue #5751 (`left-pad@2.0.0; …`,
 * `serde ^1.0; …` and prose-led verdicts all stand down). Recording an
 * incident still needs the stricter parse.
 */
export function parseDependencyAgeEligibility(
  detail: string | undefined,
): string | null {
  if (detail === undefined) return null;
  if (!EXHAUSTED.test(detail)) return null;
  const iso = ELIGIBILITY.exec(detail)?.[1];
  if (iso === undefined || !Number.isFinite(Date.parse(iso))) return null;
  return iso;
}

/**
 * Parse the text after a `vibe-dependency-age:` token. Non-null only for a
 * verdict that names a dependency and version, records that eligible
 * alternatives are exhausted, and carries a valid earliest-eligibility date.
 */
export function parseDependencyAgeVerdict(
  detail: string | undefined,
): DependencyAgeVerdict | null {
  const iso = parseDependencyAgeEligibility(detail);
  if (iso === null || detail === undefined) return null;
  const tokens = detail.slice(0, MAX_DETAIL_LENGTH).trim().split(/\s+/, 3);
  const dependency = tokens[0] ?? "";
  const version = (tokens[1] ?? "").replace(/[;,]$/, "");
  if (!PACKAGE_NAME.test(dependency) || !VERSION.test(version)) return null;
  return { dependency, version, eligibleAt: iso, detail };
}

function ledgerPath(stateDir: string): string {
  return `${stateDir}/${LEDGER_FILE}`;
}

type ReadOutcome =
  | { kind: "ok"; entries: DependencyIncident[] }
  | { kind: "corrupt"; reason: string };

async function readLedger(stateDir: string): Promise<ReadOutcome> {
  let text: string;
  try {
    text = await Deno.readTextFile(ledgerPath(stateDir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { kind: "ok", entries: [] };
    }
    return {
      kind: "corrupt",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      return { kind: "corrupt", reason: "ledger is not an array" };
    }
    const entries = parsed.filter((e): e is DependencyIncident =>
      typeof e === "object" && e !== null &&
      typeof e.repo === "string" && typeof e.dependency === "string" &&
      typeof e.version === "string" && typeof e.eligibleAt === "string" &&
      Number.isFinite(Date.parse(e.eligibleAt))
    );
    return { kind: "ok", entries };
  } catch (error) {
    return {
      kind: "corrupt",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

async function writeLedger(
  stateDir: string,
  entries: DependencyIncident[],
): Promise<void> {
  await Deno.mkdir(stateDir, { recursive: true });
  const result = await atomicWrite({
    targetFile: ledgerPath(stateDir),
    content: JSON.stringify(entries, null, 2) + "\n",
  });
  if (!result.ok) throw new Error(result.error.message);
}

function unexpired(
  entries: DependencyIncident[],
  nowMs: number,
): DependencyIncident[] {
  return entries.filter((e) => Date.parse(e.eligibleAt) > nowMs);
}

/**
 * Record a verdict. Refused (nothing written) when the date is already past
 * or beyond {@link MAX_INCIDENT_HORIZON_MS}, or when `ageSignalText` carries
 * no age-failure line. An open record for the same repo + dependency + version
 * + signal fingerprint is kept unchanged; a different fingerprint is a
 * separate entry.
 */
export async function recordDependencyIncident(
  stateDir: string,
  repo: string,
  verdict: DependencyAgeVerdict,
  prNumber: number,
  ageSignalText: string,
  nowMs: number,
  logger?: Logger,
): Promise<"recorded" | "already-open" | "refused"> {
  const eligibleMs = Date.parse(verdict.eligibleAt);
  if (
    !Number.isFinite(eligibleMs) || eligibleMs <= nowMs ||
    eligibleMs - nowMs > MAX_INCIDENT_HORIZON_MS
  ) {
    return "refused";
  }
  const signalFingerprint = await dependencyAgeSignalFingerprint(ageSignalText);
  if (signalFingerprint === null) return "refused";
  const read = await readLedger(stateDir);
  // A corrupt ledger is replaced: it could never have suppressed a repair.
  if (read.kind === "corrupt") {
    logger?.warn(
      "Dependency incident ledger unreadable; replacing it (Issue #5751)",
      { stateDir, reason: read.reason },
    );
  }
  const open = read.kind === "ok" ? unexpired(read.entries, nowMs) : [];
  const existing = open.find((e) =>
    e.repo === repo && e.dependency === verdict.dependency &&
    e.version === verdict.version && e.signalFingerprint === signalFingerprint
  );
  if (existing !== undefined) {
    if (open.length !== (read.kind === "ok" ? read.entries.length : 0)) {
      await writeLedger(stateDir, open);
    }
    return "already-open";
  }
  open.push({
    repo,
    dependency: verdict.dependency,
    version: verdict.version,
    eligibleAt: verdict.eligibleAt,
    detail: verdict.detail,
    firstPr: prNumber,
    recordedAt: new Date(nowMs).toISOString(),
    signalFingerprint,
  });
  await writeLedger(stateDir, open);
  return "recorded";
}

function mentionsToken(text: string, dependency: string): boolean {
  const haystack = text.toLowerCase();
  const needle = dependency.toLowerCase();
  const isNeighbour = (ch: string | undefined) =>
    ch !== undefined && /[a-z0-9_.@/-]/.test(ch);
  // `name@version` is the package managers' own form, so a trailing `@` ends
  // the token; a leading `@` would make it a scope and does not.
  const endsToken = (ch: string | undefined) => ch === "@" || !isNeighbour(ch);
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    if (
      !isNeighbour(haystack[at - 1]) &&
      endsToken(haystack[at + needle.length])
    ) {
      return true;
    }
    from = at + 1;
  }
  return false;
}

/**
 * The unexpired incident for `repo` whose dependency appears as a whole token
 * in the given age-signal text (the lines that carry the age signal, see
 * `dependencyAgeSignalLines`, not the whole log) and whose recorded signal
 * fingerprint equals the text's, or null. A record that names the dependency
 * but has a different fingerprint is a material change and is not matched, so
 * the failure is rechecked. Records without a fingerprint (written before it
 * existed) are ignored, never matched, so the failure is diagnosed afresh.
 * Expired records are pruned. Unreadable
 * state returns null (never suppress a repair on unknown state).
 */
export async function findOpenDependencyIncident(
  stateDir: string,
  repo: string,
  ageSignalText: string,
  nowMs: number,
  logger?: Logger,
): Promise<DependencyIncident | null> {
  const read = await readLedger(stateDir);
  if (read.kind === "corrupt") {
    logger?.warn(
      "Dependency incident ledger unreadable; not suppressing the repair " +
        "(Issue #5751)",
      { stateDir, reason: read.reason },
    );
    return null;
  }
  const open = unexpired(read.entries, nowMs);
  if (open.length !== read.entries.length) {
    try {
      await writeLedger(stateDir, open);
    } catch (error) {
      logger?.warn("Dependency incident ledger prune failed (Issue #5751)", {
        stateDir,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const fingerprint = await dependencyAgeSignalFingerprint(ageSignalText);
  const byDependency = open.filter((e) =>
    e.repo === repo && mentionsToken(ageSignalText, e.dependency)
  );
  const matched = byDependency.find((e) => e.signalFingerprint === fingerprint);
  if (matched !== undefined) return matched;
  const changed = byDependency[0];
  if (changed !== undefined) {
    logger?.info(
      "Dependency age resolver evidence changed (or the record has no " +
        "fingerprint); diagnosing the failure afresh (Issue #5751)",
      { repo, dependency: changed.dependency, version: changed.version },
    );
  }
  return null;
}
