/** Durable retry and post-push reconciliation state for the PR babysitter. */

import { atomicWrite } from "./file_utils.ts";
import { buildDedupMarker } from "./needs_human_escalation.ts";
import {
  computeFailureSignature,
  type FailureSignatureInput,
} from "./auto_fix_attempt_tracker.ts";
import {
  buildCiFixAttemptMarker,
  type CiFixAttemptMarker,
  type CiFixMarkerComment,
  collectFleetCiFixMarkers,
  parseCiFixAttemptMarkers,
} from "./ci_fix_attempt_markers.ts";

/** Distinguishes a stall handoff from a label the fleet applied. */
export const BABYSITTER_HANDOFF_MARKER = "<!-- vibe-babysitter-handoff -->";

/**
 * The dedup-key prefix of the babysitter's non-CI hand-off comment (Issue
 * #5697). The merge-conflict drain reads it to learn the babysitter has paused
 * its repair at a head.
 */
export const BABYSITTER_HANDOFF_KEY_PREFIX = "babysitter-handoff";

export type BabysitterBlockerClass =
  | "infrastructure"
  | "capability"
  | "race"
  | "code"
  | "owner"
  | "unknown";

export type BabysitterReconciliation =
  | "repair-needed"
  | "waiting-for-ci-review"
  | "closed-unmerged"
  | "merged"
  | "owner-hold";

export interface BabysitterRetryRecord {
  version: 2;
  repo: string;
  prNumber: number;
  failureIdentity: string;
  observedHead: string;
  blockerClass: BabysitterBlockerClass;
  lastOutcome: string;
  attempts: { infrastructure: number; substantive: number };
  /** Local no-progress attempts whose shared marker could not be published. */
  unpublishedAttempts?: number;
  /** A push reset awaiting publication to the shared tally. */
  pendingPushReset?: string;
  nextEligibleAt: string | null;
  nextAction: string;
  pushedHead: string | null;
  reconciliation: BabysitterReconciliation;
  /** Bounded diagnostics from substantive no-progress attempts. */
  evidence?: string[];
  /** The deduplicated stall-ladder handoff raised for this incident. */
  escalation?: { issue: string; at: string };
}

/** A repair failure whose blocker class is known where it is thrown. */
export class BabysitterFailure extends Error {
  readonly blockerClass: BabysitterBlockerClass;
  constructor(
    message: string,
    blockerClass: BabysitterBlockerClass,
    readonly retryAt?: number,
  ) {
    super(message);
    this.name = "BabysitterFailure";
    this.blockerClass = blockerClass;
  }
}

/**
 * A repair that stopped because a provider's quota, credit or balance is spent
 * (Issue #5072). That is normal, not a fault: the pass records the cooldown and
 * logs one quiet line, and it never joins the pass's AggregateError.
 */
export class BabysitterParked extends BabysitterFailure {
  constructor(message: string, retryAt?: number) {
    super(message, "infrastructure", retryAt);
    this.name = "BabysitterParked";
  }
}

/**
 * A repair whose agent ran and judged the PR not ready to push: it needs a
 * human (a label or approval only the owner can give), or its checks still
 * fail. That is the PR's outcome, not a babysitter fault. It keeps the code
 * blocker class, so the retry budget and escalation are unchanged, but it
 * never joins the pass's AggregateError, whose exit code the health hook
 * reports as a failed babysitter.
 */
export class BabysitterNeedsHuman extends BabysitterFailure {
  constructor(message: string) {
    super(message, "code");
    this.name = "BabysitterNeedsHuman";
  }
}

export interface LoadBabysitterRetryStateOptions {
  stateDir: string;
  repo: string;
  prNumber: number;
  failureIdentity: string;
  head: string;
  legacyPath?: string;
  now?: number;
}

const LEGACY_COOLDOWN_MS = 5 * 60_000;

function statePath(
  stateDir: string,
  repo: string,
  prNumber: number,
  failureIdentity: string,
): string {
  const signature = computeFailureSignature({
    repo,
    locus: { kind: "pr", number: prNumber },
    checkName: failureIdentity,
  });
  return `${stateDir}/attempt-v2-${signature}.json`;
}

function parseRecord(value: unknown, path: string): BabysitterRetryRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `Invalid babysitter retry state in ${path}: expected object`,
    );
  }
  const record = value as Record<string, unknown>;
  const attempts = record.attempts as Record<string, unknown> | undefined;
  const blockerClasses: BabysitterBlockerClass[] = [
    "infrastructure",
    "capability",
    "race",
    "code",
    "owner",
    "unknown",
  ];
  const reconciliations: BabysitterReconciliation[] = [
    "repair-needed",
    "waiting-for-ci-review",
    "closed-unmerged",
    "merged",
    "owner-hold",
  ];
  const valid = record.version === 2 && typeof record.repo === "string" &&
    Number.isSafeInteger(record.prNumber) &&
    typeof record.failureIdentity === "string" &&
    typeof record.observedHead === "string" &&
    blockerClasses.includes(record.blockerClass as BabysitterBlockerClass) &&
    typeof record.lastOutcome === "string" && attempts !== undefined &&
    Number.isSafeInteger(attempts.infrastructure) &&
    Number.isSafeInteger(attempts.substantive) &&
    (attempts.infrastructure as number) >= 0 &&
    (attempts.substantive as number) >= 0 &&
    (record.unpublishedAttempts === undefined ||
      (Number.isSafeInteger(record.unpublishedAttempts) &&
        (record.unpublishedAttempts as number) >= 0)) &&
    (record.pendingPushReset === undefined ||
      typeof record.pendingPushReset === "string") &&
    (record.nextEligibleAt === null ||
      (typeof record.nextEligibleAt === "string" &&
        Number.isFinite(Date.parse(record.nextEligibleAt)))) &&
    typeof record.nextAction === "string" &&
    (record.pushedHead === null || typeof record.pushedHead === "string") &&
    reconciliations.includes(
      record.reconciliation as BabysitterReconciliation,
    ) &&
    (record.evidence === undefined ||
      (Array.isArray(record.evidence) &&
        record.evidence.every((line) => typeof line === "string"))) &&
    (record.escalation === undefined ||
      (typeof record.escalation === "object" && record.escalation !== null &&
        typeof (record.escalation as Record<string, unknown>).issue ===
          "string" &&
        typeof (record.escalation as Record<string, unknown>).at ===
          "string"));
  if (!valid) throw new Error(`Invalid babysitter retry state in ${path}`);
  return record as unknown as BabysitterRetryRecord;
}

export async function saveBabysitterRetryState(
  stateDir: string,
  record: BabysitterRetryRecord,
): Promise<void> {
  await Deno.mkdir(stateDir, { recursive: true });
  const path = statePath(
    stateDir,
    record.repo,
    record.prNumber,
    record.failureIdentity,
  );
  const result = await atomicWrite({
    targetFile: path,
    content: `${JSON.stringify(record)}\n`,
  });
  if (!result.ok) {
    throw new Error(
      `Could not save babysitter retry state: ${result.error.message}`,
    );
  }
}

export async function loadBabysitterRetryState(
  options: LoadBabysitterRetryStateOptions,
): Promise<BabysitterRetryRecord | undefined> {
  const path = statePath(
    options.stateDir,
    options.repo,
    options.prNumber,
    options.failureIdentity,
  );
  try {
    const record = parseRecord(
      JSON.parse(await Deno.readTextFile(path)),
      path,
    );
    if (
      record.repo !== options.repo || record.prNumber !== options.prNumber ||
      record.failureIdentity !== options.failureIdentity
    ) {
      throw new Error(`Babysitter retry state identity mismatch in ${path}`);
    }
    return record;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (!options.legacyPath) return undefined;
  try {
    await Deno.readTextFile(options.legacyPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  const now = options.now ?? Date.now();
  const record: BabysitterRetryRecord = {
    version: 2,
    repo: options.repo,
    prNumber: options.prNumber,
    failureIdentity: options.failureIdentity,
    observedHead: options.head,
    blockerClass: "unknown",
    lastOutcome: "legacy-attempt",
    attempts: { infrastructure: 0, substantive: 0 },
    nextEligibleAt: new Date(now + LEGACY_COOLDOWN_MS).toISOString(),
    nextAction: "retry after the migrated legacy cooldown",
    pushedHead: null,
    reconciliation: "repair-needed",
  };
  await saveBabysitterRetryState(options.stateDir, record);
  return record;
}

export async function listBabysitterRetryStates(
  stateDir: string,
  repo: string,
  prNumber?: number,
): Promise<BabysitterRetryRecord[]> {
  const records: BabysitterRetryRecord[] = [];
  try {
    for await (const entry of Deno.readDir(stateDir)) {
      if (
        !entry.isFile || !/^attempt-v2-[a-f0-9]{16}\.json$/.test(entry.name)
      ) {
        continue;
      }
      const path = `${stateDir}/${entry.name}`;
      const record = parseRecord(
        JSON.parse(await Deno.readTextFile(path)),
        path,
      );
      if (
        record.repo === repo &&
        (prNumber === undefined || record.prNumber === prNumber)
      ) {
        records.push(record);
      }
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return records;
    throw error;
  }
  return records;
}

export async function clearBabysitterRetryStates(
  stateDir: string,
  repo: string,
  prNumber: number,
): Promise<void> {
  for (
    const record of await listBabysitterRetryStates(stateDir, repo, prNumber)
  ) {
    await Deno.remove(
      statePath(stateDir, repo, prNumber, record.failureIdentity),
    );
  }
}

/** Classify a thrown failure from its structured cause, then from its text. */
export function classifyBabysitterFailure(
  error: unknown,
): BabysitterBlockerClass {
  if (error instanceof BabysitterFailure) return error.blockerClass;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOSPC" || code === "ENOENT") return "capability";
  return classifyBabysitterBlocker(
    error instanceof Error ? error.message : String(error),
  );
}

export function classifyBabysitterBlocker(
  message: string,
): BabysitterBlockerClass {
  const text = message.toLowerCase();
  if (/needs-human|human decision|owner hold|manual hold/.test(text)) {
    return "owner";
  }
  if (
    /no space left|enospc|command not found|missing tool|not installed|chromium.*(?:sandbox|launch)/
      .test(text)
  ) {
    return "capability";
  }
  if (
    /head changed|changed during|lock renewal|another worker holds|reference lock/
      .test(text)
  ) {
    return "race";
  }
  if (
    isTransientNetworkFailure(message) ||
    /timeout|timed out|fetch failed|network|dns|econn|rate limit|http\s+(?:401|403|408|429|5\d\d)\b|resolve host|connection (?:reset|refused)|hung up|rpc failed|internal server error|failed to connect|bad credentials|token expired|token expires|sigkill|sigterm|out of memory|code 137|code 143/
      .test(text)
  ) {
    return "infrastructure";
  }
  return "code";
}

export function babysitterRetryDelayMs(
  blockerClass: BabysitterBlockerClass,
  attempts: number,
): number | null {
  if (blockerClass === "owner") return null;
  const exponent = Math.max(0, Math.min(6, attempts - 1));
  switch (blockerClass) {
    case "infrastructure":
      return Math.min(30 * 60_000, 60_000 * 2 ** exponent);
    case "capability":
      return Math.min(2 * 60 * 60_000, 15 * 60_000 * 2 ** exponent);
    case "race":
      return 60_000;
    case "code":
      return Math.min(60 * 60_000, 5 * 60_000 * 2 ** exponent);
    case "unknown":
      return 5 * 60_000;
  }
}

export function babysitterRetryEligible(
  record: BabysitterRetryRecord | undefined,
  now = Date.now(),
  head?: string,
): boolean {
  return !record || (head !== undefined && head !== record.observedHead) ||
    (!record.escalation && (record.nextEligibleAt === null ||
      Date.parse(record.nextEligibleAt) <= now));
}

/** Count consecutive no-progress outcomes in our fleet-authored marker family. */
export function sharedBabysitterAttemptCount(
  comments: readonly CiFixMarkerComment[],
  fleetLogins: readonly string[],
  signature: string,
): number {
  // Translate only our own family for the shared strict attribute parser.
  // CI-fix markers are deliberately not evidence of babysitter attempts.
  const isolated = [...comments].sort((a, b) => a.id - b.id).map((comment) => ({
    ...comment,
    body: (comment.body ?? "").replaceAll(
      "vibe-ci-fix-attempt",
      "ignored-ci-attempt",
    )
      .replaceAll("vibe-babysitter-attempt", "vibe-ci-fix-attempt"),
  }));
  const markers = collectFleetCiFixMarkers(isolated, fleetLogins);
  if (!markers.fleetResolved) {
    throw new Error(
      "Cannot resolve fleet authors for the babysitter attempt tally",
    );
  }
  if (markers.ignoredOutsideFleet > 0) {
    console.warn(
      `[babysitter-retry] ignored ${markers.ignoredOutsideFleet} attempt marker comment(s) from outside the fleet`,
    );
  }
  let consecutive = 0;
  for (const attempt of markers.attempts.get(signature) ?? []) {
    consecutive = attempt.outcome === "pushed" ? 0 : consecutive + 1;
  }
  return consecutive;
}

/** Build a babysitter-only marker that cannot authorise lifting human holds. */
export function buildBabysitterAttemptMarker(
  repo: string,
  prNumber: number,
  failureIdentity: string,
  head: string,
  attempt: number,
  outcome: CiFixAttemptMarker["outcome"],
): { signature: string; marker: string } {
  const signature = babysitterFailureSignature(repo, prNumber, failureIdentity);
  return {
    signature,
    marker: buildCiFixAttemptMarker({
      signature,
      checkName: failureIdentity,
      head,
      attempt,
      outcome,
    }).replace("vibe-ci-fix-attempt", "vibe-babysitter-attempt"),
  };
}

/**
 * The attempt record's one visible line: a marker-only body would render as
 * a blank comment.
 */
export const BABYSITTER_ATTEMPT_RECORD_LINE = "Babysitter repair recorded.";

/** Build the top-level comment body that records one babysitter attempt. */
export function buildBabysitterAttemptRecordBody(marker: string): string {
  return `${BABYSITTER_ATTEMPT_RECORD_LINE}\n\n${marker}`;
}

/**
 * True when `body` is exactly the babysitter's attempt record: the record
 * line, a blank line and one well-formed `vibe-babysitter-attempt` marker,
 * with nothing else (Issue #5150). The worker uses it to avoid spending a
 * pr_feedback run on the babysitter's own bookkeeping. No regex runs over
 * the whole body, so a hostile long body cannot cause backtracking. Anything
 * unexpected returns false, so the comment is acted on as before.
 */
export function isBabysitterAttemptRecord(body: string): boolean {
  const normalised = body.replaceAll("\r\n", "\n").trimEnd();
  const prefix = `${BABYSITTER_ATTEMPT_RECORD_LINE}\n\n`;
  if (!normalised.startsWith(prefix)) return false;
  const marker = normalised.slice(prefix.length).trim();
  const opening = "<!-- vibe-babysitter-attempt";
  if (!marker.startsWith(opening) || !marker.endsWith("-->")) return false;
  if (!/^\s/.test(marker.slice(opening.length, opening.length + 1))) {
    return false;
  }
  if (marker.split("<!--").length !== 2 || marker.split("-->").length !== 2) {
    return false;
  }
  // Same translation sharedBabysitterAttemptCount uses for the strict parser.
  const parsed = parseCiFixAttemptMarkers(
    marker.replace("vibe-babysitter-attempt", "vibe-ci-fix-attempt"),
  );
  return parsed.length === 1;
}

/**
 * The dedup key of the babysitter's handoff header (Issue #5662), or `null`
 * when `body` does not open with one. Line one is a `needs-human-escalation`
 * dedup marker whose key starts `auto-fix-cap:` or `babysitter-handoff:`, and
 * line two is exactly `BABYSITTER_HANDOFF_MARKER`. Only the first two lines are
 * inspected (split with a limit), and no regex runs over the body, so a hostile
 * long line cannot cause backtracking. A marker quoted elsewhere, or anything
 * extra on either header line, returns `null`, so the comment is acted on as
 * before.
 */
export function babysitterHandoffKey(body: string): string | null {
  const [first = "", second = ""] = body.replaceAll("\r\n", "\n").split(
    "\n",
    2,
  );
  // The dedup prefix is derived from the builder, so the two cannot drift.
  const prefix = buildDedupMarker("x").slice(0, -"x -->".length);
  const close = " -->";
  if (!first.startsWith(prefix) || !first.endsWith(close)) return null;
  const key = first.slice(prefix.length, first.length - close.length);
  if (key.includes("-->")) return null;
  if (
    !key.startsWith("auto-fix-cap:") &&
    !key.startsWith(`${BABYSITTER_HANDOFF_KEY_PREFIX}:`)
  ) {
    return null;
  }
  return second === BABYSITTER_HANDOFF_MARKER ? key : null;
}

/**
 * True when `body` opens with the babysitter's handoff header (Issue #5662).
 * See {@link babysitterHandoffKey} for the exact header it accepts.
 */
export function isBabysitterHandoff(body: string): boolean {
  return babysitterHandoffKey(body) !== null;
}

/**
 * Opens the PR comment in which the babysitter links the issues it split out
 * of a review repair (Issue #6517). The comment records work already routed
 * elsewhere, so the worker's PR comment scan skips it. The visible
 * `Split out to #N: title` lines stay, because the reviewer and the verifier
 * read them; the marker goes only on the posted comment.
 */
export const BABYSITTER_SPLIT_OUT_MARKER = "<!-- vibe-babysitter-split-out -->";

/** The split-out comment the babysitter posts: its marker, then the links. */
export function buildBabysitterSplitOutCommentBody(links: string): string {
  return `${BABYSITTER_SPLIT_OUT_MARKER}\n${links}`;
}

/**
 * True when `body`'s first line is exactly {@link BABYSITTER_SPLIT_OUT_MARKER}
 * (Issue #6517). Only the first line is read (split with a limit) and no regex
 * runs over the body. A comment that merely says "Split out to" is not matched,
 * so a person's comment using those words stays actionable.
 */
export function isBabysitterSplitOutComment(body: string): boolean {
  const [first = ""] = body.replaceAll("\r\n", "\n").split("\n", 1);
  return first.trimEnd() === BABYSITTER_SPLIT_OUT_MARKER;
}

export function babysitterFailureSignature(
  repo: string,
  prNumber: number,
  failureIdentity: string,
): string {
  const input: FailureSignatureInput = {
    repo,
    locus: { kind: "pr", number: prNumber },
    checkName: failureIdentity,
  };
  return computeFailureSignature(input);
}
import { isTransientNetworkFailure } from "./transient_network_failure.ts";
