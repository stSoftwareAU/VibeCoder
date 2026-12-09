/**
 * Durable per-repository fast-failure tracker (Issue #1950).
 *
 * `repo_failure_tracker.ts` counts unique failing issues *within one scan
 * cycle* and `run_core.ts` clears it at the top of every cycle, so nothing
 * it records outlives the cycle — and each scheduled cycle is a fresh
 * process. A repository whose runs die in the first minute at setup was
 * therefore retried every cycle for a week: 47 sub-minute failures in one
 * week of fleet records, 12 of 14 runs in one repository.
 *
 * This module tracks the other signal — **how fast the run died** — and
 * persists it, using the same durable sidecar pattern as
 * `fleet_telemetry_sidecar.ts`:
 *
 *   {workDir}/repo_fast_failures_{host}.json
 *
 * The hostname rides in the filename, never the PID, so the counters
 * survive a worker restart (the PID-scoped `failures-<pid>` file could
 * not) while several workers sharing a work volume keep separate files.
 *
 * A *fast* failure is one that ended before the agent produced any output,
 * or inside `fastFailureSeconds` (default 60). That is a claim or setup
 * fault — a missing toolchain, a broken quality-gate bootstrap, a
 * credential or branch problem — not a property of the issue. After
 * `threshold` fast failures inside `windowSeconds` (default 3 in 24 h) the
 * repository is backed off, and the back-off decays on its own: events
 * older than the window are pruned on every read, so a repaired repository
 * recovers without an operator touching anything.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import {
  type AlertDedupAuthorOptions,
  selectFleetAuthoredMatches,
} from "./alert_dedup_authors.ts";
import {
  type FailureCategory,
  workerGateCategoryOf,
} from "./failure_diagnosis.ts";
import { DIAGNOSTICS_HEADING } from "./failure_message.ts";
import {
  isPrimaryRateLimitMessage,
  primaryQuotaLatchedUntil,
} from "./primary_quota_latch.ts";
import { isHostDiskFaultText } from "./host_fault.ts";
import { atomicWrite } from "./file_utils.ts";
import {
  type ActionScopedTallyReleaseOutcome,
  formatActionScopedReleaseCounts,
  isActionScopedFailurePhase,
  isRepoFastFailureTallyIssue,
  readRepoFastFailureTally,
  releaseActionScopedTallyBackOff,
  releasedTallyHolds,
  REPO_FAST_FAILURE_MARKER_PREFIX,
  restoreReleasedTallyHold,
  tallyBackOffApplies,
} from "./repo_fast_failure_issue.ts";
import { redactedLineTail, redactedTail } from "./redacted_text.ts";
import { withStateLock } from "./state_mutex.ts";
import { getHostname } from "./worker_identity.ts";

/** Sidecar schema version — bumped when the shape changes. */
export const REPO_FAST_FAILURE_SCHEMA = 1;

/** A failure inside this many seconds is a claim/setup fault, not the issue. */
export const DEFAULT_FAST_FAILURE_SECONDS = 60;

/** Fast failures inside the window before a repository is backed off. */
export const DEFAULT_REPO_FAST_FAILURE_THRESHOLD = 3;

/** Rolling window the threshold is counted over, and the decay period. */
export const DEFAULT_REPO_FAST_FAILURE_WINDOW_HOURS = 24;

/** How long a diagnostic issue's state is cached before it is re-checked. */
export const REPO_FAST_FAILURE_DIAGNOSTIC_RECHECK_SECONDS = 600;

/** Characters of the last error line kept per recorded event. */
export const REPO_FAST_FAILURE_DETAIL_CHARS = 400;

/** Newest events retained per repository and scope, for diagnostic evidence. */
export const REPO_FAST_FAILURE_MAX_EVENTS = 20;

/**
 * Categories that fail fast for reasons that are not the repository's.
 *
 * A rate-limited run dies in seconds on every repository at once, and a
 * scheduled release is a deliberate handover, not a fault. Counting either
 * would back off healthy repositories for a host-wide condition. An
 * execute-phase host-disk park (Issue #5077) is the host's condition too, on
 * every repository at once; counting it backed off healthy repositories
 * (Issue #5237).
 */
const NOT_REPO_FAULT: ReadonlySet<FailureCategory> = new Set<FailureCategory>([
  "rate_limit",
  "scheduled_release",
  "host_disk",
]);

/** One fast failure, as recorded on disk. */
export interface RepoFastFailureEvent {
  /** Epoch seconds when the run was released. */
  at: number;
  /** Phase that died. */
  phase: string;
  /** The line that says why it failed — bounded and redacted. */
  detail: string;
  /** Issue the run was claiming, when known. */
  issueNumber?: number;
  /** Wall-clock seconds from claim to release. */
  elapsedSeconds?: number;
}

/** Everything the tracker holds for one repository. */
export interface RepoFastFailureRecord {
  failures: RepoFastFailureEvent[];
  /** Repository the diagnostic issue was filed in. */
  diagnosticRepo?: string;
  /** Diagnostic issue number, once one has been filed. */
  diagnosticIssue?: number;
  /** Epoch seconds the diagnostic issue's state was last checked. */
  diagnosticCheckedAt?: number;
}

/** On-disk shape of the sidecar. */
export interface RepoFastFailureFile {
  schema: number;
  host: string;
  /** ISO timestamp of the write. */
  updatedAt: string;
  /** Keyed by `owner/repo`. */
  repos: Record<string, RepoFastFailureRecord>;
}

/** Why a sidecar could not be used. */
export type RepoFastFailureReadFault =
  | "absent"
  | "unreadable"
  | "unparseable"
  | "future-schema";

/** The resolved back-off policy. */
export interface RepoFastFailurePolicy {
  /** A failure under this many seconds counts as fast. */
  fastFailureSeconds: number;
  /** Fast failures inside the window before the repository is backed off. */
  threshold: number;
  /** Rolling window, in seconds. */
  windowSeconds: number;
}

/** Operator-supplied policy values, straight from `.config.json`. */
export interface RepoFastFailurePolicyInput {
  fastFailureSeconds?: number;
  threshold?: number;
  windowHours?: number;
}

/** A repository's current state, derived from its pruned events. */
export interface RepoFastFailureState {
  repo: string;
  /** Fast failures still inside the window. */
  count: number;
  /** Whether the repository is backed off right now. */
  backedOff: boolean;
  /** Epoch seconds the back-off lapses; absent when not backed off. */
  backedOffUntil?: number;
  /** Phase of the most recent fast failure. */
  lastPhase?: string;
  /** Diagnostic error line of the most recent fast failure. */
  lastDetail?: string;
  /** Epoch seconds of the most recent fast failure. */
  lastAt?: number;
  diagnosticRepo?: string;
  diagnosticIssue?: number;
  diagnosticCheckedAt?: number;
}

/**
 * Sanitise a hostname for safe use in a filename. Anything outside the
 * allowlist becomes `_`, so a hostname carrying a separator can never
 * escape the sidecar out of `workDir`.
 */
function sanitiseHostname(hostname: string): string {
  const cleaned = hostname.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "unknown-host";
}

/** Path to this host's fast-failure sidecar inside `workDir`. */
export function repoFastFailurePath(
  workDir: string,
  hostname: string = getHostname(),
): string {
  return `${workDir}/repo_fast_failures_${sanitiseHostname(hostname)}.json`;
}

/** A positive finite integer, or the fallback. Config arrives untrusted. */
function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/** Resolve the policy, guarding every operator-supplied value. */
export function resolveRepoFastFailurePolicy(
  input: RepoFastFailurePolicyInput = {},
): RepoFastFailurePolicy {
  return {
    fastFailureSeconds: positiveInt(
      input.fastFailureSeconds,
      DEFAULT_FAST_FAILURE_SECONDS,
    ),
    threshold: positiveInt(
      input.threshold,
      DEFAULT_REPO_FAST_FAILURE_THRESHOLD,
    ),
    windowSeconds: positiveInt(
      input.windowHours,
      DEFAULT_REPO_FAST_FAILURE_WINDOW_HOURS,
    ) * 3600,
  };
}

/** What the release site knows about a failed run, for classification. */
export interface FastFailureCandidate {
  category: FailureCategory;
  /** Wall-clock seconds from claim to release. */
  elapsedSeconds?: number;
  /**
   * The run died in setup, before the agent started, or on a recognised
   * host fault (Issue #2954) — fast whatever the category or the clock.
   */
  setupFault?: boolean;
  /**
   * The failure message. A host-disk stop in it is the host's condition,
   * not this repository's fast failure (Issue #4388).
   */
  message?: string;
  /**
   * The phase that died. An {@link isActionScopedFailurePhase} phase is one issue's
   * action, never the repository's fault (Issue #5727).
   */
  phase?: string;
}

/**
 * Whether a failed run counts as a *fast* failure for its repository.
 *
 * `zero_output` is fast whatever the clock says — the run ended before the
 * agent produced any output, which is the setup fault this tracker exists
 * to catch. A run flagged `setupFault` (Issue #2954) is likewise fast
 * regardless of category or elapsed time. Host-wide causes
 * ({@link NOT_REPO_FAULT}) never count, whichever of those applies. A
 * host-disk stop is the same kind of host-wide cause: it is still a setup
 * fault for the issue ladder, and it does not back this repository off
 * (Issue #4388); the `host_disk` category is in {@link NOT_REPO_FAULT} for
 * the same reason (Issue #5237). An {@link isActionScopedFailurePhase} phase
 * (a repository-admin repair) never counts either, whatever the category,
 * setup-fault flag or clock: the refusal is that one issue's (Issue #5727).
 */
export function isFastFailure(
  candidate: FastFailureCandidate,
  policy: RepoFastFailurePolicy,
): boolean {
  if (
    isActionScopedFailurePhase(candidate.phase)
  ) return false;
  if (hostDiskIsNotThisRepository(candidate)) return false;
  if (NOT_REPO_FAULT.has(candidate.category)) return false;
  if (candidate.category === "zero_output") return true;
  if (candidate.setupFault === true) return true;
  const elapsed = candidate.elapsedSeconds;
  if (typeof elapsed !== "number" || !Number.isFinite(elapsed)) return false;
  return elapsed < policy.fastFailureSeconds;
}

/**
 * A host-disk stop is the host's condition, on every repository at once.
 *
 * Checked before `zero_output` and `setupFault`, both of which would
 * otherwise count it. A worker-gate marker, and any category other than
 * `internal_error` or `zero_output`, stays the issue's own failure: a gate
 * that quotes the floor is not the host (Issue #3454).
 */
function hostDiskIsNotThisRepository(candidate: FastFailureCandidate): boolean {
  const message = candidate.message;
  if (typeof message !== "string" || message.length === 0) return false;
  if (workerGateCategoryOf(message) !== null) return false;
  if (
    candidate.category !== "internal_error" &&
    candidate.category !== "zero_output"
  ) {
    return false;
  }
  return isHostDiskFaultText(message);
}

/** Trailing lines searched for the diagnostic one. */
const LAST_LINE_WINDOW = 20;

/**
 * Trailing lines that end a failure without saying what went wrong.
 *
 * git's push summary is the case that cost a diagnostic (Issue #2034):
 * `error: failed to push some refs to '<url>'` is always the last line and
 * names only the repository, so a setup phase that died on a refused push
 * filed an issue whose one piece of evidence was "a push failed". The reason
 * — `! [remote rejected] … (push declined due to repository rule violations)`
 * — sits one line above it, and is what a reader can act on.
 *
 * Deliberately narrow: each pattern matches a line that carries no diagnosis
 * at all, so skipping it can only improve what is recorded. `hint:` is on the
 * list because git's hints are advice appended *after* the rejection, and the
 * last of them ("see the note about fast-forwards") explains nothing.
 */
const UNINFORMATIVE_LINE_PATTERNS: readonly RegExp[] = [
  /^error: failed to push some refs\b/i,
  /^To\s+\S+$/, // git's destination line, printed above the rejection
  /^remote:\s*$/i, // GitHub's blank padding inside a `remote:` block
  /^hint:/i,
  /^Aborting$/i, // Git's generic trailer after a failed checkout
  // git's advice under a refused checkout or merge: tracked local edits, or
  // untracked files that the target would overwrite.
  /^Please (?:commit your changes or stash them|move or remove them) before you (?:switch branches|merge)\.$/i,
  // git's discovery trailer under `fatal: not a git repository` (Issue #2848).
  /^Stopping at filesystem boundary\b/i,
  // The worker's failure message fences the agent's last output in a
  // collapsible block (Issue #2590): its closing lines are scaffolding.
  /^<\/?details>$/i,
  /^<summary>.*<\/summary>$/i,
  /^```[\w-]*$/,
];

/** Whether `line` is one of the trailing lines that carries no diagnosis. */
function isUninformativeLine(line: string): boolean {
  const trimmed = line.trim();
  return UNINFORMATIVE_LINE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * A path git lists under a refused checkout or merge: one tab-indented line
 * per path, between the cause and its advice. Dropped before the
 * {@link LAST_LINE_WINDOW} cut, so a long list cannot push the cause out of it.
 */
function isGitPathLine(line: string): boolean {
  return /^\t\S/.test(line);
}

/**
 * Drop the worker's `### Diagnostics` block: its heading and the `- Key: value`
 * bullets directly under it. A line that is not a bullet ends the block and is
 * kept.
 */
function withoutDiagnosticsBlocks(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === DIAGNOSTICS_HEADING) {
      inBlock = true;
      continue;
    }
    if (inBlock && trimmed.startsWith("- ")) continue;
    inBlock = false;
    kept.push(line);
  }
  return kept;
}

/**
 * The last line of a failure message that says *why* it failed, redacted and
 * bounded.
 *
 * That is the last non-empty line, except that trailing lines carrying no
 * diagnosis ({@link UNINFORMATIVE_LINE_PATTERNS}) are stepped over. When
 * every line in the window is one of those, the true last line is kept: a
 * record that says something imperfect beats one that says nothing.
 * Git's checkout refusal also lists affected paths and ends with generic
 * advice and `Aborting`; the path lines are dropped before the window is cut
 * (however many there are) and the rest are skipped in favour of the refusal.
 * The worker's `### Diagnostics` block (its heading and `- Key: value` bullets)
 * is dropped before the window is cut too, so with no last-output block the
 * reason above it is kept.
 *
 * The line is filed into a public issue body and the failure message quotes
 * the agent's own output, so the message is handed to `redactedLineTail`
 * **whole** (Issue #1257) rather than having a line picked out of it first:
 * a PEM block, a multi-line base64 blob and a `--token <value>` pair all
 * span lines, and a rule that never sees the line above cannot match them.
 */
export function diagnosticErrorLine(message: string): string {
  // Redact the whole message, drop git's path list and the Diagnostics block,
  // and only then cut the window: a refusal listing 20+ paths would otherwise
  // lose its cause line. The setup path joins several refusals with "; ",
  // gluing git's `Aborting` trailer onto the next command's line, so split it
  // back onto its own line.
  const allLines = redactedLineTail(message ?? "", Number.MAX_SAFE_INTEGER)
    .replaceAll("Aborting; ", "Aborting\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const withoutNoise = withoutDiagnosticsBlocks(
    allLines.filter((line) => !isGitPathLine(line)),
  );
  const lines = (withoutNoise.length > 0 ? withoutNoise : allLines)
    .slice(-LAST_LINE_WINDOW);
  const informative = lines.filter((line) => !isUninformativeLine(line));
  const candidates = informative.length > 0 ? informative : lines;
  const chosen = candidates.length > 0
    ? candidates[candidates.length - 1]!
    : "";
  return redactedTail(chosen.trim(), REPO_FAST_FAILURE_DETAIL_CHARS);
}

/** Coerce an unknown record read from disk into a well-formed one. */
function parseRecord(raw: unknown): RepoFastFailureRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const candidate = raw as Partial<RepoFastFailureRecord>;
  if (!Array.isArray(candidate.failures)) return null;
  const failures: RepoFastFailureEvent[] = [];
  for (const event of candidate.failures) {
    if (typeof event !== "object" || event === null) continue;
    const e = event as Partial<RepoFastFailureEvent>;
    if (typeof e.at !== "number" || !Number.isFinite(e.at)) continue;
    failures.push({
      at: e.at,
      phase: typeof e.phase === "string" ? e.phase : "unknown",
      detail: typeof e.detail === "string" ? e.detail : "",
      ...(typeof e.issueNumber === "number"
        ? { issueNumber: e.issueNumber }
        : {}),
      ...(typeof e.elapsedSeconds === "number"
        ? { elapsedSeconds: e.elapsedSeconds }
        : {}),
    });
  }
  return {
    failures,
    ...(typeof candidate.diagnosticRepo === "string"
      ? { diagnosticRepo: candidate.diagnosticRepo }
      : {}),
    ...(typeof candidate.diagnosticIssue === "number"
      ? { diagnosticIssue: candidate.diagnosticIssue }
      : {}),
    ...(typeof candidate.diagnosticCheckedAt === "number"
      ? { diagnosticCheckedAt: candidate.diagnosticCheckedAt }
      : {}),
  };
}

/**
 * Read the sidecar.
 *
 * A corrupt sidecar is diagnostic data, so it is replaced on the next write
 * rather than failing the run — but "absent" and "present but unusable" are
 * kept apart so a caller can say which happened instead of silently
 * restarting the host's counters.
 */
export async function readRepoFastFailureFile(
  workDir: string,
  hostname: string = getHostname(),
): Promise<RepoFastFailureFile | RepoFastFailureReadFault> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(repoFastFailurePath(workDir, hostname));
  } catch (err) {
    return err instanceof Deno.errors.NotFound ? "absent" : "unreadable";
  }
  let parsed: RepoFastFailureFile;
  try {
    parsed = JSON.parse(raw) as RepoFastFailureFile;
  } catch {
    return "unparseable";
  }
  if (
    typeof parsed?.schema !== "number" ||
    typeof parsed?.repos !== "object" || parsed.repos === null
  ) {
    return "unparseable";
  }
  // A file written by a newer worker is not ours to rewrite as schema 1.
  if (parsed.schema > REPO_FAST_FAILURE_SCHEMA) return "future-schema";
  const repos: Record<string, RepoFastFailureRecord> = {};
  for (const [repo, record] of Object.entries(parsed.repos)) {
    const parsedRecord = parseRecord(record);
    if (parsedRecord) repos[repo] = parsedRecord;
  }
  return {
    schema: parsed.schema,
    host: typeof parsed.host === "string" ? parsed.host : hostname,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    repos,
  };
}

/** Narrow a {@link readRepoFastFailureFile} result to a usable file. */
export function isRepoFastFailureFile(
  result: RepoFastFailureFile | RepoFastFailureReadFault,
): result is RepoFastFailureFile {
  return typeof result !== "string";
}

/**
 * Drop events that have decayed out of the window, newest first.
 *
 * Keep action evidence separately within the same bound, so action refusals
 * cannot evict genuine repository failures. Only repository events count.
 */
function pruneEvents(
  events: readonly RepoFastFailureEvent[],
  nowSeconds: number,
  policy: RepoFastFailurePolicy,
): RepoFastFailureEvent[] {
  const live = [...events]
    .filter((event) => event.at + policy.windowSeconds > nowSeconds)
    .sort((a, b) => b.at - a.at);
  return [
    ...live.filter((event) => !isActionScopedFailurePhase(event.phase)).slice(
      0,
      REPO_FAST_FAILURE_MAX_EVENTS,
    ),
    ...live.filter((event) => isActionScopedFailurePhase(event.phase)).slice(
      0,
      REPO_FAST_FAILURE_MAX_EVENTS,
    ),
  ].sort((a, b) => b.at - a.at);
}

/**
 * Decay every record: events outside the window go, and a record they leave
 * empty goes with them — diagnostic pointer included.
 *
 * Keeping a pointer alone looked tidy and was a bug. The next time the
 * repository broke, the release path would see a diagnostic already attached
 * and file nothing, and that long-closed issue would then release the fresh
 * back-off on the next scan: no diagnostic and no back-off, exactly when both
 * were wanted.
 */
function decayRecords(
  repos: Record<string, RepoFastFailureRecord>,
  nowSeconds: number,
  policy: RepoFastFailurePolicy,
): Record<string, RepoFastFailureRecord> {
  const live: Record<string, RepoFastFailureRecord> = {};
  for (const [repo, record] of Object.entries(repos)) {
    const failures = pruneEvents(record.failures, nowSeconds, policy);
    if (failures.length === 0) continue;
    live[repo] = failures.some((event) =>
        !isActionScopedFailurePhase(event.phase)
      )
      ? { ...record, failures }
      : { failures };
  }
  return live;
}

/**
 * Derive a repository's current state from its record.
 *
 * The back-off is not a stored flag: it is the count of events still inside
 * the window. That is what makes the decay automatic — a repaired
 * repository stops adding events and the count falls below the threshold on
 * its own, with no operator action and no separate expiry to keep in step.
 */
export function repoFastFailureState(
  repo: string,
  record: RepoFastFailureRecord | undefined,
  nowSeconds: number,
  policy: RepoFastFailurePolicy,
): RepoFastFailureState {
  const events = pruneEvents(record?.failures ?? [], nowSeconds, policy)
    .filter((event) => !isActionScopedFailurePhase(event.phase));
  const newest = events[0];
  const backedOff = events.length >= policy.threshold;
  // The count drops below the threshold when the threshold-th newest event
  // decays, so that is when the back-off lapses.
  const decisive = events[policy.threshold - 1];
  return {
    repo,
    count: events.length,
    backedOff,
    ...(backedOff && decisive
      ? { backedOffUntil: decisive.at + policy.windowSeconds }
      : {}),
    ...(newest ? { lastPhase: newest.phase, lastAt: newest.at } : {}),
    ...(newest && newest.detail ? { lastDetail: newest.detail } : {}),
    ...(record?.diagnosticRepo
      ? { diagnosticRepo: record.diagnosticRepo }
      : {}),
    ...(record?.diagnosticIssue !== undefined
      ? { diagnosticIssue: record.diagnosticIssue }
      : {}),
    ...(record?.diagnosticCheckedAt !== undefined
      ? { diagnosticCheckedAt: record.diagnosticCheckedAt }
      : {}),
  };
}

/** Shared options for every sidecar operation. */
export interface RepoFastFailureOptions {
  workDir: string;
  hostname?: string;
  /** Injected clock (epoch seconds). */
  nowSeconds?: () => number;
  policy?: RepoFastFailurePolicyInput;
  /**
   * Reports a sidecar that exists but could not be read. The operation
   * still proceeds from empty, but losing the host's counters is never
   * silent.
   */
  warn?: (message: string) => void;
  /**
   * Optional fleet-wide signal (Issue #2955): when set, `backedOffRepos`
   * also honours any open, fleet-authored diagnostic issue found by
   * {@link lookupFleetDiagnosticBackOffs}, so every host in the fleet backs
   * off a repository another host has already diagnosed — not only the
   * host whose own sidecar recorded the failures.
   */
  fleetDiagnostics?: FleetDiagnosticLookupOptions;
}

/** Read the sidecar's repo map, reporting an unusable file rather than hiding it. */
async function loadRepos(
  workDir: string,
  hostname: string,
  warn?: (message: string) => void,
): Promise<Record<string, RepoFastFailureRecord>> {
  const prior = await readRepoFastFailureFile(workDir, hostname);
  if (isRepoFastFailureFile(prior)) return prior.repos;
  if (prior !== "absent") {
    warn?.(
      `Repo fast-failure sidecar at ${
        repoFastFailurePath(workDir, hostname)
      } is ${prior} — the host's fast-failure counters restart from zero.`,
    );
  }
  return {};
}

/**
 * Read-modify-write the sidecar under a per-path lock.
 *
 * Every record is pruned to the window on the way out, so decay happens on
 * any write and the file cannot grow without bound. A write failure is
 * returned, never swallowed: counters that quietly stop persisting are the
 * exact fault this module exists to remove.
 */
async function mutate<T>(
  options: RepoFastFailureOptions,
  apply: (
    repos: Record<string, RepoFastFailureRecord>,
    nowSeconds: number,
    policy: RepoFastFailurePolicy,
  ) => T,
): Promise<Result<T>> {
  const hostname = options.hostname ?? getHostname();
  const path = repoFastFailurePath(options.workDir, hostname);
  const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const policy = resolveRepoFastFailurePolicy(options.policy);
  return await withStateLock(`repo-fast-failure:${path}`, async () => {
    const stored = await loadRepos(options.workDir, hostname, options.warn);
    // Decay BEFORE `apply` sees the map, so a caller reads — and returns —
    // the state the window actually holds.
    const repos = decayRecords(stored, now, policy);
    const value = apply(repos, now, policy);
    const contents: RepoFastFailureFile = {
      schema: REPO_FAST_FAILURE_SCHEMA,
      host: hostname,
      updatedAt: new Date(now * 1000).toISOString(),
      // Again after `apply`, so a mutation that leaves a record empty writes
      // nothing rather than an orphan.
      repos: decayRecords(repos, now, policy),
    };
    const written = await atomicWrite({
      targetFile: path,
      content: JSON.stringify(contents, null, 2) + "\n",
    });
    if (!written.ok) {
      return {
        ok: false,
        error: new Error(
          `Failed to write repo fast-failure state to ${path}: ${written.error.message}`,
        ),
      } as Result<T>;
    }
    return { ok: true, value } as Result<T>;
  });
}

/** A fast failure to record. */
export interface RepoFastFailureInput {
  phase: string;
  /** Raw failure message; the diagnostic line is kept, redacted and bounded. */
  message: string;
  issueNumber?: number;
  elapsedSeconds?: number;
}

/**
 * Record one fast failure for `repo` and return the repository's new state.
 *
 * The caller decides what counts as fast via {@link isFastFailure}; this
 * function records what it is given.
 */
export async function recordRepoFastFailure(
  options: RepoFastFailureOptions & {
    repo: string;
    failure: RepoFastFailureInput;
  },
): Promise<Result<RepoFastFailureState>> {
  return await mutate(options, (repos, now, policy) => {
    const record = repos[options.repo] ?? { failures: [] };
    record.failures = [...record.failures, {
      at: now,
      phase: options.failure.phase,
      detail: diagnosticErrorLine(options.failure.message),
      ...(options.failure.issueNumber !== undefined
        ? { issueNumber: options.failure.issueNumber }
        : {}),
      ...(options.failure.elapsedSeconds !== undefined
        ? { elapsedSeconds: options.failure.elapsedSeconds }
        : {}),
    }];
    repos[options.repo] = record;
    return repoFastFailureState(options.repo, record, now, policy);
  });
}

/**
 * Clear a repository's fast-failure history — a run that got somewhere.
 *
 * Returns whether anything was cleared, so a caller can log the recovery.
 */
export async function clearRepoFastFailures(
  options: RepoFastFailureOptions & { repo: string },
): Promise<Result<boolean>> {
  return await mutate(options, (repos) => {
    if (!repos[options.repo]) return false;
    delete repos[options.repo];
    return true;
  });
}

/** Attach the diagnostic issue a back-off filed, so it is filed only once. */
export async function recordRepoFastFailureDiagnostic(
  options: RepoFastFailureOptions & {
    repo: string;
    diagnosticRepo: string;
    diagnosticIssue: number;
  },
): Promise<Result<void>> {
  return await mutate(options, (repos, now) => {
    const record = repos[options.repo] ?? { failures: [] };
    record.diagnosticRepo = options.diagnosticRepo;
    record.diagnosticIssue = options.diagnosticIssue;
    record.diagnosticCheckedAt = now;
    repos[options.repo] = record;
  });
}

/** Every repository the sidecar holds, pruned to the window. */
export async function loadRepoFastFailureStates(
  options: RepoFastFailureOptions,
): Promise<RepoFastFailureState[]> {
  const hostname = options.hostname ?? getHostname();
  const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const policy = resolveRepoFastFailurePolicy(options.policy);
  const repos = await loadRepos(options.workDir, hostname, options.warn);
  return Object.entries(repos)
    .map(([repo, record]) => repoFastFailureState(repo, record, now, policy))
    .filter((state) => state.count > 0)
    .sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo));
}

/** A repository backed off fleet-wide by an open, fleet-authored diagnostic issue. */
export interface FleetDiagnosticRef {
  repo: string;
  diagnosticRepo: string;
  diagnosticIssue: number;
}

/**
 * A tally whose ordinary back-off proven action refusals lifted (Issue #5727).
 * The repository is not held by it; the reference, its counts and the
 * outcome of the release write are kept so the cycle summary names them.
 */
export interface FleetReleaseRef extends FleetDiagnosticRef {
  /** Admin-only repair refusals, each scoped to its own action. */
  actionScoped: number;
  /** Repository-or-unknown failures inside the window and before it. */
  repositoryCount: number;
  threshold: number;
  outcome: Exclude<ActionScopedTallyReleaseOutcome, "held">;
  /** The redacted gh error behind a `failed` outcome. */
  cause?: string;
}

/** One owner's cached fleet-wide lookup. */
export interface FleetDiagnosticCacheEntry {
  /** Epoch seconds of the last `gh` call, successful or not. */
  attemptedAt: number;
  /** Last good result; absent until a lookup has succeeded. */
  good?: FleetDiagnosticRef[];
  /** Releases recorded by the last good lookup; replayed with `good`. */
  releasedGood?: FleetReleaseRef[];
  goodAt?: number;
  lastError?: string;
  /**
   * Epoch seconds before which the owner is not searched again (Issue #5076).
   * Unset after a success, where the window is `attemptedAt` plus the recheck
   * interval. After a failure it is `attemptedAt` plus the recheck interval,
   * or the GitHub rate-limit latch's reset when the failure was a rate limit
   * that lifts sooner, so the first lookup after the quota resets retries.
   */
  retryAt?: number;
}

/** In-process cache, keyed by owner. */
export type FleetDiagnosticCache = Map<string, FleetDiagnosticCacheEntry>;

/** A fresh, empty fleet-diagnostic lookup cache. */
export function createFleetDiagnosticCache(): FleetDiagnosticCache {
  return new Map();
}

/** Unique owners of `owner/repo` slugs (malformed slugs skipped), sorted. */
export function ownersOfRepos(repos: readonly string[]): string[] {
  const owners = new Set<string>();
  for (const repo of repos) {
    const slash = repo.indexOf("/");
    if (slash <= 0 || slash !== repo.lastIndexOf("/")) continue;
    const owner = repo.slice(0, slash);
    const name = repo.slice(slash + 1);
    if (owner.length === 0 || name.length === 0) continue;
    owners.add(owner);
  }
  return [...owners].sort();
}

/** The marker regex, built from the imported prefix — an allowlist, not a free-form match. */
const FLEET_DIAGNOSTIC_MARKER_RE = new RegExp(
  `<!-- ${REPO_FAST_FAILURE_MARKER_PREFIX}:([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+) -->`,
);

/** A released tally's marker (Issue #5727 review): discoverable, not a hold. */
const FLEET_RELEASED_MARKER_RE = new RegExp(
  `<!-- ${REPO_FAST_FAILURE_MARKER_PREFIX}:([A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+):released -->`,
);

export interface FleetDiagnosticLookupOptions extends AlertDedupAuthorOptions {
  /** Owners to search, read at call time (the monitored repo list can change). */
  owners: () => readonly string[];
  ghCommandFn: (args: string[]) => Promise<string>;
  cache: FleetDiagnosticCache;
  /** Minimum seconds between searches of one owner; default REPO_FAST_FAILURE_DIAGNOSTIC_RECHECK_SECONDS. */
  recheckSeconds?: number;
  /** Same policy as the local tracker and tally writer. */
  policy?: RepoFastFailurePolicy;
  /** Every lookup failure is logged here: the worker carries on without fleet back-offs. */
  warn: (message: string) => void;
}

export interface FleetDiagnosticLookupResult {
  /** Repositories backed off fleet-wide, keyed by `owner/repo`. */
  backedOff: Map<string, FleetDiagnosticRef>;
  /** Owners whose lookup has never succeeded — their fleet state is unknown. */
  failedOwners: string[];
  /**
   * Repositories whose ordinary back-off proven action refusals lifted, keyed
   * by `owner/repo`. Such a tally does not hold its repository, but another
   * open diagnostic for the same repository can still hold it, in which case
   * the repository also appears in `backedOff`. The summary line names them.
   */
  released: Map<string, FleetReleaseRef>;
}

interface FleetSearchRow {
  number: number;
  body: string;
  author?: { login?: string | null } | null;
  diagnosticRepo: string;
  backedOffRepo: string;
  /** The body carries only a release marker, not the back-off marker. */
  released: boolean;
}

/** One owner's fleet-wide diagnostic search, parsed into candidate rows. */
function parseFleetSearchRows(raw: string): FleetSearchRow[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const rows: FleetSearchRow[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.number !== "number" || typeof record.body !== "string") {
      continue;
    }
    const state = typeof record.state === "string" ? record.state : "";
    if (state.toLowerCase() !== "open") continue;
    const backOff = FLEET_DIAGNOSTIC_MARKER_RE.exec(record.body);
    const match = backOff ?? FLEET_RELEASED_MARKER_RE.exec(record.body);
    if (!match) continue;
    const markerRepo = match[1]!;
    const repository = record.repository;
    const diagnosticRepo =
      repository !== null && typeof repository === "object" &&
        typeof (repository as Record<string, unknown>).nameWithOwner ===
          "string"
        ? (repository as Record<string, unknown>).nameWithOwner as string
        : markerRepo;
    const author = record.author;
    rows.push({
      number: record.number,
      body: record.body,
      author: author !== null && typeof author === "object"
        ? author as { login?: string | null }
        : null,
      diagnosticRepo,
      backedOffRepo: markerRepo,
      released: backOff === null,
    });
  }
  return rows;
}

/**
 * Fleet-wide back-off lookup (Issue #2955): search each monitored owner for
 * an open, fleet-authored fast-failure diagnostic issue, so every host in
 * the fleet honours a diagnostic any host has filed — not only the host
 * whose own sidecar recorded the failures.
 *
 * One `gh search` per owner per `recheckSeconds`, plus bounded comment reads
 * for matched fleet tallies, cached across calls within a process. For each
 * tally whose ordinary back-off proven action refusals have lifted, a fresh
 * lookup also makes one body re-read and, when the body is unchanged, one
 * body edit that appends a release record ({@link releaseActionScopedTallyBackOff});
 * such a tally does not hold its repository in any outcome, and the outcome
 * is kept in `released`. A failed release is retried at the first lookup
 * after the recheck window, because a successful search is cached as good
 * for that long. A failed lookup never throws: it falls back to the last good
 * result when one exists, or reports the owner's fleet state as unknown.
 *
 * A failure is a degraded-but-continuing case (only this host's own back-offs
 * apply), so it is logged once, at WARNING, when it happens; replaying the
 * cached failure inside its window logs nothing (Issue #5076). The window
 * ends `recheckSeconds` after the failure, or sooner when the failure was
 * the GitHub rate-limit latch and the quota resets within the window, so the
 * first lookup after the reset retries instead of replaying a stale message.
 */
export async function lookupFleetDiagnosticBackOffs(
  options: FleetDiagnosticLookupOptions & { nowSeconds?: () => number },
): Promise<FleetDiagnosticLookupResult> {
  const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const recheck = positiveInt(
    options.recheckSeconds,
    REPO_FAST_FAILURE_DIAGNOSTIC_RECHECK_SECONDS,
  );
  const backedOff = new Map<string, FleetDiagnosticRef>();
  const released = new Map<string, FleetReleaseRef>();
  const failedOwners: string[] = [];

  for (const owner of options.owners()) {
    const cached = options.cache.get(owner);
    if (cached && now < (cached.retryAt ?? cached.attemptedAt + recheck)) {
      // The failure was already warned about when it happened (Issue #5076).
      if (cached.good === undefined) {
        failedOwners.push(owner);
        continue;
      }
      for (const ref of cached.good) {
        backedOff.set(ref.repo, ref);
      }
      for (const ref of cached.releasedGood ?? []) {
        released.set(ref.repo, ref);
      }
      continue;
    }

    let good: FleetDiagnosticRef[] | undefined;
    const ownerReleased: FleetReleaseRef[] = [];
    let failureMessage: string | undefined;
    try {
      // SIMPLE-ON-PURPOSE: one page of 100 results per owner — upgrade when
      // an owner has more than 100 open fast-failure diagnostics
      const raw = await options.ghCommandFn([
        "search",
        "issues",
        REPO_FAST_FAILURE_MARKER_PREFIX,
        "--owner",
        owner,
        "--state",
        "open",
        "--match",
        "body",
        "--json",
        "number,body,author,repository,state",
        "--limit",
        "100",
      ]);
      const rows = parseFleetSearchRows(raw);
      if (rows === null) {
        failureMessage =
          `unparsable response from gh search issues for ${owner}`;
      } else {
        const verified = await selectFleetAuthoredMatches(
          rows,
          `repo-fast-failure fleet lookup ${owner}`,
          options,
          options.warn,
          "none is treated as a fleet-wide back-off and only this host's " +
            "own back-offs apply",
        );
        const byRepo = new Map<string, FleetDiagnosticRef>();
        for (const row of verified) {
          if (row.released) {
            // A released tally holds nothing by itself. Its comments can call
            // for the hold again: failures another host recorded around the
            // release, or a repeat clone corruption whose body the release
            // overwrote. Then it holds, and the back-off is written back
            // (Issue #5727 review).
            if (!isRepoFastFailureTallyIssue(row.body, row.backedOffRepo)) {
              continue;
            }
            try {
              const policy = options.policy ?? resolveRepoFastFailurePolicy();
              const tally = await readRepoFastFailureTally(
                row.backedOffRepo,
                row.diagnosticRepo,
                row.number,
                policy,
                now,
                options.ghCommandFn,
                options,
                options.warn,
              );
              if (
                !releasedTallyHolds(row.body, row.backedOffRepo, tally, policy)
              ) continue;
              const cause = await restoreReleasedTallyHold({
                diagnosticRepo: row.diagnosticRepo,
                issueNumber: row.number,
                seenBody: row.body,
                repo: row.backedOffRepo,
                tally,
                policy,
                ghFn: options.ghCommandFn,
                now,
              });
              options.warn(
                `repo-fast-failure tally ${row.diagnosticRepo}#${row.number}: ` +
                  `the released back-off of ${row.backedOffRepo} holds again (${
                    (tally.cloneEscalations ?? 0) > 0
                      ? "repeat clone corruption"
                      : `${tally.repositoryCount} repository or unknown ` +
                        `failures, threshold ${policy.threshold}`
                  })${
                    cause === undefined
                      ? ""
                      : `; ${cause}, retried at the next fleet lookup`
                  } — the repository is held`,
              );
            } catch (error) {
              options.warn(
                `repo-fast-failure tally ${row.diagnosticRepo}#${row.number}: ${
                  error instanceof Error ? error.message : String(error)
                } — the released back-off's evidence is unreadable; the ` +
                  `release stands until the next fleet lookup`,
              );
              continue;
            }
          } else if (
            isRepoFastFailureTallyIssue(row.body, row.backedOffRepo)
          ) {
            try {
              const policy = options.policy ?? resolveRepoFastFailurePolicy();
              const tally = await readRepoFastFailureTally(
                row.backedOffRepo,
                row.diagnosticRepo,
                row.number,
                policy,
                now,
                options.ghCommandFn,
                options,
                options.warn,
              );
              if (
                !tallyBackOffApplies(row.body, row.backedOffRepo, tally, policy)
              ) {
                // Proven action refusals lifted an ordinary back-off: release
                // it from the body, and keep the repository unheld either way.
                const release = await releaseActionScopedTallyBackOff({
                  diagnosticRepo: row.diagnosticRepo,
                  issueNumber: row.number,
                  seenBody: row.body,
                  repo: row.backedOffRepo,
                  policy,
                  rereadTally: () =>
                    readRepoFastFailureTally(
                      row.backedOffRepo,
                      row.diagnosticRepo,
                      row.number,
                      policy,
                      now,
                      options.ghCommandFn,
                      options,
                      options.warn,
                    ),
                  ghFn: options.ghCommandFn,
                  now,
                });
                // A body changed by another host since the search is judged
                // as re-read: a genuine hold it installed still holds the
                // repository, and is not recorded as a release.
                // A tally another host pushed back over the threshold since
                // the comments were read keeps its hold the same way.
                if (release.outcome === "held" && release.cause !== undefined) {
                  options.warn(
                    `repo-fast-failure tally ${row.diagnosticRepo}#${row.number}: ` +
                      `${release.cause} — the repository stays held`,
                  );
                }
                const reheld = release.outcome === "held" ||
                  (release.outcome === "skipped" &&
                    release.currentBody !== undefined &&
                    tallyBackOffApplies(
                      release.currentBody,
                      row.backedOffRepo,
                      tally,
                      policy,
                    ));
                if (release.outcome !== "held" && !reheld) {
                  // The counts the release decision (and record) used.
                  const counts = release.tally ?? tally;
                  ownerReleased.push({
                    repo: row.backedOffRepo,
                    diagnosticRepo: row.diagnosticRepo,
                    diagnosticIssue: row.number,
                    actionScoped: counts.actionScoped,
                    repositoryCount: counts.repositoryCount,
                    threshold: policy.threshold,
                    outcome: release.outcome,
                    ...(release.cause === undefined
                      ? {}
                      : { cause: release.cause }),
                  });
                  if (release.outcome === "failed") {
                    options.warn(
                      `repo-fast-failure tally ${row.diagnosticRepo}#${row.number}: ` +
                        `fleet back-off release not applied (${row.backedOffRepo}): ` +
                        `${release.cause} — the repository is not held, and the ` +
                        `release is retried at the first fleet lookup after the ` +
                        `${recheck}-second recheck window`,
                    );
                  }
                  continue;
                }
              }
            } catch (error) {
              options.warn(
                `repo-fast-failure tally ${row.diagnosticRepo}#${row.number}: ${
                  error instanceof Error ? error.message : String(error)
                } — retaining the back-off; scope is unknown`,
              );
            }
          }
          const existing = byRepo.get(row.backedOffRepo);
          if (existing && existing.diagnosticIssue <= row.number) continue;
          byRepo.set(row.backedOffRepo, {
            repo: row.backedOffRepo,
            diagnosticRepo: row.diagnosticRepo,
            diagnosticIssue: row.number,
          });
        }
        good = [...byRepo.values()];
      }
    } catch (err) {
      failureMessage = err instanceof Error ? err.message : String(err);
    }

    if (good !== undefined) {
      // No `retryAt`: the window is `attemptedAt` plus the recheck interval.
      options.cache.set(owner, {
        attemptedAt: now,
        good,
        releasedGood: ownerReleased,
        goodAt: now,
      });
      for (const ref of good) {
        backedOff.set(ref.repo, ref);
      }
      for (const ref of ownerReleased) {
        released.set(ref.repo, ref);
      }
      continue;
    }

    let retryAt = now + recheck;
    if (
      failureMessage !== undefined && isPrimaryRateLimitMessage(failureMessage)
    ) {
      const resetAt = primaryQuotaLatchedUntil();
      if (resetAt !== null && resetAt > now && resetAt < retryAt) {
        retryAt = resetAt;
      }
    }
    options.cache.set(owner, {
      ...cached,
      attemptedAt: now,
      lastError: failureMessage,
      retryAt,
    });
    if (cached?.good !== undefined) {
      options.warn(
        `repo-fast-failure fleet lookup ${owner}: ${failureMessage} — ` +
          `keeping the last good result from ${
            cached.goodAt !== undefined
              ? new Date(cached.goodAt * 1000).toISOString()
              : "earlier"
          }.`,
      );
      for (const ref of cached.good) {
        backedOff.set(ref.repo, ref);
      }
      for (const ref of cached.releasedGood ?? []) {
        released.set(ref.repo, ref);
      }
    } else {
      failedOwners.push(owner);
      options.warn(
        `repo-fast-failure fleet lookup ${owner}: ${failureMessage} — ` +
          `fleet back-offs for this owner are unknown, so only this host's ` +
          `own back-offs apply.`,
      );
    }
  }

  return { backedOff, failedOwners, released };
}

/**
 * The repositories the implementation claim scan must not offer this cycle.
 *
 * Unioned into `findOldestIssue`'s `excludeRepos`; the label-driven lanes
 * are deliberately not filtered, because each removes its own label and so
 * stops itself.
 *
 * When `options.fleetDiagnostics` is set, also unions in every repository
 * backed off fleet-wide by an open, fleet-authored diagnostic issue
 * ({@link lookupFleetDiagnosticBackOffs}) — the fleet-wide back-off
 * (Issue #2955), honoured on top of this host's own sidecar.
 */
export async function backedOffRepos(
  options: RepoFastFailureOptions,
): Promise<Set<string>> {
  const states = await loadRepoFastFailureStates(options);
  const result = new Set(
    states.filter((s) => s.backedOff).map((s) => s.repo),
  );
  if (options.fleetDiagnostics) {
    const fleet = await lookupFleetDiagnosticBackOffs({
      ...options.fleetDiagnostics,
      nowSeconds: options.nowSeconds,
    });
    for (const repo of fleet.backedOff.keys()) {
      result.add(repo);
    }
  }
  return result;
}

/** `2026-09-11T04:05Z` — minute precision is enough for a back-off. */
function formatUntil(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().replace(
    /:\d\d\.\d+Z$/,
    "Z",
  );
}

/**
 * The cycle-summary line: what each tracked repository's state is, so an
 * operator sees "repo X: 5 fast failures, backed off until …" rather than
 * discovering the pattern in a hand-written weekly report.
 *
 * `fleet`, when given, names every repository backed off fleet-wide by an
 * open, fleet-authored diagnostic issue (Issue #2955): a repository already
 * named with its own fast failures gets the fleet-wide diagnostic appended
 * (unless it already names the very same one), and a repository that is
 * backed off fleet-wide but has no fast failures of its own on this host
 * gets its own part, sorted in with the rest.
 *
 * `released`, when given, names every repository whose ordinary back-off
 * proven action refusals lifted (Issue #5727), with the counts and the outcome
 * of the release write — so an operator sees that a hold was released, or
 * why it was not. A repository with local state gets the release appended to
 * its part; one without gets its own part. A `released` outcome reads as
 * released; `failed` and `skipped` read as not applied, with the cause.
 *
 * Returns `null` when `states`, `fleet` and `released` have nothing to say,
 * so a healthy fleet adds no noise to the cycle summary.
 */
export function formatRepoFastFailureSummary(
  states: readonly RepoFastFailureState[],
  fleet?: ReadonlyMap<string, FleetDiagnosticRef>,
  released?: ReadonlyMap<string, FleetReleaseRef>,
): string | null {
  if (
    states.length === 0 && (!fleet || fleet.size === 0) &&
    (!released || released.size === 0)
  ) {
    return null;
  }
  const named = new Set(states.map((state) => state.repo));
  const parts = states.map((state) => {
    const plural = state.count === 1 ? "" : "s";
    const backOff = state.backedOff && state.backedOffUntil !== undefined
      ? `, backed off until ${formatUntil(state.backedOffUntil)}`
      : "";
    const diagnostic = state.diagnosticIssue !== undefined
      ? ` (${state.diagnosticRepo ?? "?"}#${state.diagnosticIssue})`
      : "";
    const fleetRef = fleet?.get(state.repo);
    const alreadyShown = state.diagnosticIssue !== undefined &&
      state.diagnosticRepo === fleetRef?.diagnosticRepo &&
      state.diagnosticIssue === fleetRef?.diagnosticIssue;
    const fleetPart = fleetRef && !state.backedOff && !alreadyShown
      ? `, backed off fleet-wide (${fleetRef.diagnosticRepo}#${fleetRef.diagnosticIssue})`
      : "";
    const releasePart = released?.get(state.repo);
    const releaseText = releasePart
      ? `, ${describeFleetRelease(releasePart)}`
      : "";
    return `${state.repo}: ${state.count} fast failure${plural}${backOff}${diagnostic}${fleetPart}${releaseText}`;
  });
  const fleetOnly = [...(fleet?.values() ?? [])]
    .filter((ref) => !named.has(ref.repo))
    .sort((a, b) => a.repo.localeCompare(b.repo))
    .map((ref) =>
      `${ref.repo}: backed off fleet-wide (${ref.diagnosticRepo}#${ref.diagnosticIssue})`
    );
  const releasedOnly = [...(released?.values() ?? [])]
    .filter((ref) => !named.has(ref.repo))
    .sort((a, b) => a.repo.localeCompare(b.repo))
    .map((ref) => `${ref.repo}: ${describeFleetRelease(ref)}`);
  return `repo-fast-failures: ${
    [...parts, ...fleetOnly, ...releasedOnly].join("; ")
  }`;
}

/** The summary text for one released tally (Issue #5727). */
function describeFleetRelease(ref: FleetReleaseRef): string {
  const counts = formatActionScopedReleaseCounts({
    actionScoped: ref.actionScoped,
    repositoryCount: ref.repositoryCount,
    threshold: ref.threshold,
  });
  const pointer = ` (${ref.diagnosticRepo}#${ref.diagnosticIssue})`;
  switch (ref.outcome) {
    case "released":
      return `fleet back-off released — ${counts}${pointer}`;
    case "skipped":
      return `fleet back-off not applied — ${counts}; release skipped: tally body changed${pointer}`;
    case "failed":
      return `fleet back-off not applied — ${counts}; release write pending: ${ref.cause}${pointer}`;
  }
}

/**
 * The cycle-summary line, including the fleet-wide signal when
 * `options.fleetDiagnostics` is set (Issue #2955). Thin composition of
 * {@link loadRepoFastFailureStates}, {@link lookupFleetDiagnosticBackOffs}
 * and {@link formatRepoFastFailureSummary}.
 */
export async function describeRepoFastFailureBackOffs(
  options: RepoFastFailureOptions,
): Promise<string | null> {
  const states = await loadRepoFastFailureStates(options);
  // Released tallies (Issue #5727) come from the same lookup as the back-offs,
  // so the line agrees with the claim decision.
  const fleet = options.fleetDiagnostics
    ? await lookupFleetDiagnosticBackOffs({
      ...options.fleetDiagnostics,
      nowSeconds: options.nowSeconds,
    })
    : undefined;
  return formatRepoFastFailureSummary(
    states,
    fleet?.backedOff,
    fleet?.released,
  );
}

/**
 * Clear the back-off for every repository whose diagnostic issue has been
 * closed — the fault it named was fixed, so the repository is claimable
 * again without waiting out the rest of the window.
 *
 * Only repositories that are backed off *and* carry a diagnostic issue are
 * probed, and each is re-checked at most once per `recheckSeconds`, so the
 * cost is bounded by the number of genuinely broken repositories.
 *
 * @returns The repositories whose back-off was cleared.
 */
export async function refreshRepoFastFailureBackOffs(
  options: RepoFastFailureOptions & {
    /** Resolves the issue's state; `undefined` when it cannot be read. */
    isIssueClosed: (
      repo: string,
      issueNumber: number,
    ) => Promise<boolean | undefined>;
    /** Minimum interval between probes of the same diagnostic issue. */
    recheckSeconds?: number;
    log?: (message: string) => void;
  },
): Promise<string[]> {
  const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const recheck = positiveInt(
    options.recheckSeconds,
    REPO_FAST_FAILURE_DIAGNOSTIC_RECHECK_SECONDS,
  );
  const states = await loadRepoFastFailureStates(options);
  const cleared: string[] = [];
  for (const state of states) {
    if (!state.backedOff || state.diagnosticIssue === undefined) continue;
    if (
      state.diagnosticCheckedAt !== undefined &&
      now - state.diagnosticCheckedAt < recheck
    ) {
      continue;
    }
    const diagnosticRepo = state.diagnosticRepo ?? state.repo;
    let closed: boolean | undefined;
    try {
      closed = await options.isIssueClosed(
        diagnosticRepo,
        state.diagnosticIssue,
      );
    } catch (err) {
      // An unreadable issue state is not "closed": the back-off stands and
      // the reason is logged rather than swallowed into a silent release.
      options.log?.(
        `repo-fast-failures: could not read ${diagnosticRepo}#${state.diagnosticIssue} — back-off for ${state.repo} stands (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
      continue;
    }
    if (closed === true) {
      const result = await clearRepoFastFailures({
        ...options,
        repo: state.repo,
      });
      if (result.ok) {
        cleared.push(state.repo);
        options.log?.(
          `repo-fast-failures: ${state.repo} released — diagnostic ${diagnosticRepo}#${state.diagnosticIssue} is closed`,
        );
      } else {
        options.log?.(
          `repo-fast-failures: failed to release ${state.repo}: ${result.error.message}`,
        );
      }
      continue;
    }
    // Still open (or unreadable): stamp the probe so it is not repeated
    // every scan, and leave the back-off in place.
    const stamped = await mutate(
      { ...options, nowSeconds: () => now },
      (repos) => {
        const record = repos[state.repo];
        if (record) record.diagnosticCheckedAt = now;
      },
    );
    if (!stamped.ok) {
      options.log?.(
        `repo-fast-failures: failed to stamp the diagnostic probe for ${state.repo}: ${stamped.error.message}`,
      );
    }
  }
  return cleared;
}
