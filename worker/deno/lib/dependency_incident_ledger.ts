/**
 * Dependency-age incident ledger (Issue #5751).
 *
 * A native package-manager age failure (for example
 * `ERR_PNPM_NO_MATURE_MATCHING_VERSION`) carries no eligibility date, so the
 * CI-fix lane used to buy a fresh paid repair every cycle on every pull
 * request, even after an agent had already proved that no eligible dependency
 * graph exists. The agent is asked to declare that proof as one
 * `vibe-dependency-age:` line in its `.pr_response_message`; this ledger
 * stores the verdict, per repo + base branch + dependency + version + a
 * fingerprint of the failure's normalised age-failure lines, until its earliest eligibility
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
import { classifyBumpFile } from "./bump_diff_scan.ts";
import { isSafeRef } from "./conflict_fallback_context.ts";
import {
  DENO_CONFIG_FILES,
  PNPM_WORKSPACE_FILE,
  RENOVATE_CONFIG_FILES,
} from "./configured_dependency_age.ts";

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
  /**
   * The base branch's head commit, read before the agent ran, when it
   * could be read. A later lookup asks whether the base has since changed a
   * dependency manifest, lockfile, age configuration or workflow; if so it is
   * stale and the failure is rechecked even when the resolver prints the same
   * lines. A record without a base commit cannot suppress a scoped repair.
   */
  baseSha?: string;
  /** The base branch `baseSha` was read from. */
  baseRef?: string;
  /** Fingerprint of dependency inputs changed by the checked-out PR head. */
  prInputsFingerprint?: string;
}

/**
 * Whether the base branch changed a dependency-resolution input since the
 * given commit. Rejecting counts as changed (fail open: recheck).
 */
export type BaseDependencyChangeCheck = (
  baseSha: string,
  recordedBaseRef?: string,
) => Promise<boolean>;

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
 * Whether a change to this repo-relative path can change how dependencies
 * resolve or how old they must be: a manifest or lockfile the bump scanner
 * classifies, an age configuration file, or a workflow (Actions pins and
 * install steps). Used to tell a material base-branch change from an
 * unrelated one, so an unrelated base commit never buys a fresh diagnosis.
 */
export function isDependencyResolutionPath(path: string): boolean {
  if (classifyBumpFile(path).kind !== "other") return true;
  if (
    path.startsWith(".github/workflows/") ||
    path.startsWith(".github/actions/")
  ) return true;
  if (RENOVATE_CONFIG_FILES.includes(path)) return true;
  const base = path.slice(path.lastIndexOf("/") + 1);
  // Workspace hooks, import maps and package patches can change the resolved
  // graph without a manifest or lockfile edit. Recheck rather than reusing
  // an exhausted-alternatives verdict against those changed inputs.
  return base === PNPM_WORKSPACE_FILE || base === ".npmrc" ||
    base === ".pnpmfile.cjs" || base === "pnpmfile.cjs" ||
    base === ".yarnrc" || base === ".yarnrc.yml" || base === ".yarnrc.yaml" ||
    base === "import_map.json" || base === "import-map.json" ||
    base === "bump-deps.sh" || base === "action.yml" ||
    base === "action.yaml" || /(?:^|\/)patches\//.test(path) ||
    DENO_CONFIG_FILES.includes(base) ||
    path.endsWith(".cargo/config.toml") || path.endsWith(".cargo/config");
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** A base branch safe to place in a REST path and never read as an option. */
function safeBaseRef(ref: string): boolean {
  return !ref.startsWith("-") && isSafeRef(ref);
}

/** Runs `gh` with the given arguments and resolves with its stdout. */
export type GhRunner = (args: string[]) => Promise<string>;

/**
 * The base branch's head commit, or undefined when it cannot be read (no
 * base branch, an unsafe name, an API failure or an unexpected answer).
 */
export async function readBaseHeadSha(
  gh: GhRunner,
  repo: string,
  baseRef: string | undefined,
): Promise<string | undefined> {
  if (baseRef === undefined || !safeBaseRef(baseRef)) return undefined;
  try {
    const sha = (await gh([
      "api",
      `repos/${repo}/commits/${baseRef}`,
      "--jq",
      ".sha",
    ])).trim();
    return COMMIT_SHA.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A {@link BaseDependencyChangeCheck} that compares the recorded base commit
 * with the base branch's head through the GitHub compare API and reports
 * whether any changed file is a dependency-resolution input. Undefined when
 * there is no safe base branch to compare with. A failed or malformed
 * comparison rejects, so the lookup fails open.
 */
export function baseDependencyChangeCheck(
  gh: GhRunner,
  repo: string,
  baseRef: string | undefined,
): BaseDependencyChangeCheck | undefined {
  if (baseRef === undefined || !safeBaseRef(baseRef)) return undefined;
  return async (baseSha, recordedBaseRef) => {
    // A verdict for a different branch does not qualify this base.
    if (recordedBaseRef !== undefined && recordedBaseRef !== baseRef) {
      return true;
    }
    if (!COMMIT_SHA.test(baseSha)) {
      throw new Error("recorded base commit is not a commit SHA");
    }
    const out = await gh([
      "api",
      `repos/${repo}/compare/${baseSha}...${baseRef}`,
      "--jq",
      ".status, (.files // [] | length), (.files // [] | .[] | .filename, (.previous_filename // empty))",
    ]);
    const [status = "", countText = "", ...files] = out.split("\n")
      .map((line) => line.trim()).filter((line) => line.length > 0);
    // Only a base that moved forward has a complete, meaningful file list;
    // GitHub lists at most 300 files, so a full page may hide more.
    if (status === "identical") return false;
    const count = Number(countText);
    if (
      status !== "ahead" || !Number.isInteger(count) || count <= 0 ||
      count >= 300 || files.length < count || files.length > 2 * count
    ) {
      return true;
    }
    return files.some(isDependencyResolutionPath);
  };
}

/**
 * Identify dependency-input changes introduced by the exact PR head.
 * Source-only changes share a fingerprint; incomplete comparisons never
 * qualify as an empty dependency diff.
 */
export async function prDependencyInputsFingerprint(
  gh: GhRunner,
  repo: string,
  baseSha: string,
  headSha: string | undefined,
): Promise<string | undefined> {
  if (!COMMIT_SHA.test(baseSha) || !COMMIT_SHA.test(headSha ?? "")) {
    return undefined;
  }
  try {
    const out = await gh([
      "api",
      `repos/${repo}/compare/${baseSha}...${headSha}`,
      "--jq",
      "{status, files: (.files | if type == \"array\" then map({filename, previous_filename, status, sha}) else null end)}",
    ]);
    const result = JSON.parse(out);
    if (
      result === null || !Array.isArray(result.files) ||
      !["ahead", "diverged", "identical"].includes(result.status) ||
      result.files.length >= 300 ||
      (result.status === "identical" && result.files.length !== 0) ||
      (result.status !== "identical" && result.files.length === 0)
    ) return undefined;
    const inputs: string[] = [];
    for (const file of result.files) {
      if (
        file === null || typeof file.filename !== "string" ||
        file.filename.length === 0 ||
        !["added", "removed", "modified", "renamed", "copied", "changed"]
          .includes(file.status) ||
        typeof file.sha !== "string" || !COMMIT_SHA.test(file.sha) ||
        (file.previous_filename != null &&
          typeof file.previous_filename !== "string") ||
        (["renamed", "copied"].includes(file.status) &&
          !file.previous_filename)
      ) return undefined;
      if (
        isDependencyResolutionPath(file.filename) ||
        (file.previous_filename != null &&
          isDependencyResolutionPath(file.previous_filename))
      ) {
        inputs.push(JSON.stringify([
          file.filename,
          file.previous_filename ?? null,
          file.status,
          file.sha,
        ]));
      }
    }
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(inputs.sort())),
    );
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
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
 * no age-failure line. An open record for the same repo + base branch +
 * dependency + version + signal fingerprint is kept, but when a new
 * `baseSha` is given it is moved to that base with the new date and detail (the verdict was re-proved
 * after a base change, so the next lookup compares against the new base). A
 * different fingerprint is a separate entry.
 */
export async function recordDependencyIncident(
  stateDir: string,
  repo: string,
  verdict: DependencyAgeVerdict,
  prNumber: number,
  ageSignalText: string,
  nowMs: number,
  logger?: Logger,
  baseSha?: string,
  baseRef?: string,
  prInputsFingerprint?: string,
): Promise<"recorded" | "already-open" | "rebased" | "refused"> {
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
    e.version === verdict.version &&
    e.signalFingerprint === signalFingerprint &&
    e.prInputsFingerprint === prInputsFingerprint &&
    e.baseRef === (baseSha === undefined ? undefined : baseRef)
  );
  if (existing !== undefined) {
    if (baseSha !== undefined && existing.baseSha !== baseSha) {
      existing.baseSha = baseSha;
      if (baseRef === undefined) delete existing.baseRef;
      else existing.baseRef = baseRef;
      existing.eligibleAt = verdict.eligibleAt;
      existing.detail = verdict.detail;
      existing.recordedAt = new Date(nowMs).toISOString();
      await writeLedger(stateDir, open);
      return "rebased";
    }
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
    ...(prInputsFingerprint === undefined ? {} : { prInputsFingerprint }),
    ...(baseSha === undefined ? {} : { baseSha }),
    ...(baseSha === undefined || baseRef === undefined ? {} : { baseRef }),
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
 * Scoped lookups require a recorded base commit and the same base branch.
 * A matched record that carries a `baseSha` is also not returned when
 * `baseChanged` reports (or rejects, failing open) that the base branch has
 * changed a dependency-resolution input since then: a material base change is
 * rechecked. Expired records are pruned. Unreadable
 * state returns null (never suppress a repair on unknown state).
 */
export async function findOpenDependencyIncident(
  stateDir: string,
  repo: string,
  ageSignalText: string,
  nowMs: number,
  logger?: Logger,
  baseChanged?: BaseDependencyChangeCheck,
  baseRef?: string,
  prInputsFingerprint?: string,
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
    e.repo === repo && e.baseRef === baseRef &&
    e.prInputsFingerprint === prInputsFingerprint &&
    mentionsToken(ageSignalText, e.dependency)
  );
  const matched = byDependency.find((e) => e.signalFingerprint === fingerprint);
  if (matched !== undefined) {
    if (matched.baseSha === undefined || baseChanged === undefined) {
      return baseRef === undefined && baseChanged === undefined
        ? matched
        : null;
    }
    let changed: boolean;
    try {
      changed = await baseChanged(matched.baseSha, matched.baseRef);
    } catch (error) {
      logger?.warn(
        "Could not compare the base branch with the incident's base; " +
          "diagnosing the failure afresh (Issue #5751)",
        {
          repo,
          dependency: matched.dependency,
          reason: error instanceof Error ? error.message : String(error),
        },
      );
      return null;
    }
    if (!changed) return matched;
    logger?.info(
      "The base branch changed a dependency manifest, lockfile, age " +
        "configuration or workflow since the incident was recorded; diagnosing the " +
        "failure afresh (Issue #5751)",
      { repo, dependency: matched.dependency, baseSha: matched.baseSha },
    );
    return null;
  }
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
