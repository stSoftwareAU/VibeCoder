/**
 * Build the post-run callback context for one terminal issue run (Issue #806,
 * parent #796) and the per-cycle heartbeat (Issue #1955).
 *
 * The scan loop knows the claim, the result and the wall-clock bounds; this
 * module adds the host, worker, provider, session and transcript facts that
 * identify *which* run a hook is looking at.
 *
 * Every optional fact is **omitted when unknown**, never guessed and never
 * emitted empty, so `sessionId in context` is a truthful test rather than a
 * value a hook has to second-guess. Telemetry and the session log are the
 * exception (Issue #1948): when the value is absent a reason code is present
 * instead, never neither.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import type { FailureCategory } from "./failure_diagnosis.ts";
import type { HostParkCycleFact } from "./host_park_record.ts";
import type {
  CallbackRunOutcome,
  CycleCallbackContext,
  IssueRunCallbackContext,
  SessionLogAbsentReason,
  TerminalIssueRun,
  TerminalScanCycle,
} from "./run_callbacks.ts";
import { callbackGraftFacts } from "./run_callbacks.ts";
import { CODEGRAPH_OFF, RTK_OFF } from "./run_callbacks.ts";
import { classifyRunFailure } from "./run_outcome_classifier.ts";
import {
  agentTranscriptDir,
  agentTranscriptEnabled,
  agentTranscriptPath,
  peekTranscriptAbsence,
} from "./agent_transcript.ts";
import {
  type WorkerBuildFacts,
  workerBuildFacts,
} from "./worker_build_info.ts";
import type { UpdateMode } from "../types.ts";
import { UPDATE_MODES } from "./config_defaults.ts";
import { pinValueErrors } from "./config_validator.ts";
import { runGitReadSync } from "./git_timeout.ts";

/** Host-side facts the loop cannot supply on its own. */
export interface CallbackIdentity {
  /** Canonical worker run id (`VIBE_RUN_ID`). */
  runId: string;
  /** Host the worker runs on. */
  host: string;
  /** Operator-configured worker name, when set. */
  workerName?: string;
  /** Agent session id for this claim, when the run recorded one. */
  sessionId?: string;
  /** Home directory the transcript tee writes beneath. */
  home?: string;
}

/** Non-blank trimmed value, or undefined. */
function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Whether a path exists on disk. Injectable so tests need no filesystem. */
export type PathExists = (path: string) => boolean;

/** Default existence probe, tolerating a denied `--allow-read`. */
function fileExists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

/** Seams the builder resolves the transcript through. */
export interface CallbackContextSeams {
  /** Whether the agent transcript tee is switched on for this run. */
  transcriptEnabled?: () => boolean;
  /** Existence probe for the resolved transcript path. */
  exists?: PathExists;
  /** Last disable reason the writer recorded for this issue, when any. */
  transcriptAbsenceReason?: (
    issueNumber: number,
  ) => SessionLogAbsentReason | undefined;
  /**
   * Worker build identity for this run (Issue #2444). Defaults to the
   * process-wide memo, so a caller never resolves it per run.
   */
  buildFacts?: () => WorkerBuildFacts;
  /**
   * Checkout whose tag, commit and update mode identify this worker
   * (Issue #4120). Set, that checkout is read. Unset, the builder reads
   * the worker repository unless {@link buildFacts} was injected, which
   * keeps a test that supplies the build stamp off the real checkout.
   */
  checkoutDir?: string;
}

/**
 * Absolute path of this run's agent transcript, when one was actually
 * written, or the reason it is absent (Issue #1948).
 *
 * The tee writes nothing unless `.config.json`'s `agent_transcript_enabled`
 * asks for it (Issue #1141), and it disables itself when its directory cannot
 * be created — so the path is **verified on disk** before it is published.
 * Naming a file a hook cannot open would be worse than naming none.
 *
 * The directory comes from {@link agentTranscriptDir}, the same helper the
 * writer uses: this call site has to find the file that one made, so the two
 * must not be able to disagree.
 */
export function resolveSessionLog(
  identity: CallbackIdentity,
  issueNumber: number,
  seams: CallbackContextSeams = {},
): { path: string } | { reason: SessionLogAbsentReason } {
  const transcriptEnabled = seams.transcriptEnabled ?? agentTranscriptEnabled;
  const exists = seams.exists ?? fileExists;
  if (!transcriptEnabled()) return { reason: "tee_disabled" };
  const home = present(identity.home);
  if (!home) return { reason: "log_dir_unavailable" };
  const path = agentTranscriptPath(
    agentTranscriptDir(home),
    identity.runId,
    issueNumber,
  );
  if (exists(path)) return { path };
  const recorded = seams.transcriptAbsenceReason?.(issueNumber) ??
    peekTranscriptAbsence(identity.runId, issueNumber);
  return { reason: recorded ?? "file_missing" };
}

/**
 * Absolute path of this run's agent transcript, when one was actually
 * written. Prefer {@link resolveSessionLog} when the absence reason matters.
 */
export function resolveSessionLogPath(
  identity: CallbackIdentity,
  issueNumber: number,
  seams: CallbackContextSeams = {},
): string | undefined {
  const resolved = resolveSessionLog(identity, issueNumber, seams);
  return "path" in resolved ? resolved.path : undefined;
}

/** Map a {@link TerminalIssueRun} onto the structured callback outcome. */
export function callbackOutcomeFromRun(
  run: TerminalIssueRun,
): CallbackRunOutcome | undefined {
  const outcome = run.outcome;
  if (!outcome) {
    if (!run.phase) return undefined;
    return {
      kind: "no_pr",
      category: "unknown" satisfies FailureCategory,
      phase: run.phase,
    };
  }
  const result: CallbackRunOutcome = { kind: outcome.kind };
  if ("categories" in outcome && outcome.categories) {
    result.categories = outcome.categories;
  }
  if (outcome.kind === "summary_incomplete" && outcome.category) {
    result.category = outcome.category;
    result.failureClass = outcome.classification?.failureClass;
  }
  if ("phase" in outcome && typeof outcome.phase === "string") {
    result.phase = outcome.phase;
  } else if (run.phase) {
    result.phase = run.phase;
  }
  if (outcome.kind === "no_pr") {
    result.category = outcome.category;
    if (outcome.termination) result.termination = outcome.termination;
    result.failureClass = (outcome.classification ?? classifyRunFailure(
      outcome.category,
      outcome.message,
      false,
    )).failureClass;
  } else if (outcome.kind === "pr" && outcome.blocked) {
    // A PR-then-later-step failure (Issue #2044): the archive reads the PR
    // number AND why the run still failed, so "delivered, one finding
    // outstanding" is countable separately from "delivered nothing".
    result.phase = outcome.blocked.phase;
    result.category = outcome.blocked.category;
    if (outcome.blocked.categories) {
      result.categories = outcome.blocked.categories;
    }
    result.failureClass = (outcome.blocked.classification ?? classifyRunFailure(
      outcome.blocked.category,
      outcome.blocked.reason,
      false,
    )).failureClass;
  }
  if ("prNumber" in outcome && typeof outcome.prNumber === "number") {
    result.prNumber = outcome.prNumber;
  }
  return result;
}

/** Identity of the checkout this worker is running, when each fact can be read. */
export interface CheckoutWorkerFacts {
  /** Release tag, or `git describe`, with one leading `v` removed. */
  version?: string;
  /** Full 40-character SHA of HEAD. */
  commit?: string;
  /** `dynamic` when `.config.json` is absent or names no mode. */
  updateMode?: UpdateMode;
  /** The pin. Present only when {@link updateMode} is `frozen`. */
  pinnedRef?: string;
}

/** The worker repository that contains this module. */
export function defaultWorkerCheckoutDir(): string {
  return decodeURIComponent(new URL("../../../", import.meta.url).pathname);
}

function gitText(dir: string, args: string[]): string | undefined {
  try {
    const out = runGitReadSync(["-C", dir, ...args]);
    if (out.code !== 0) return undefined;
    const text = out.stdout.trim();
    return text.length > 0 ? text : undefined;
  } catch (error) {
    if (error instanceof Deno.errors.NotCapable) return undefined;
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

/** `v1.10.124` and `1.10.124` are the same release tag. */
function versionFromTag(raw: string): string {
  return /^v\d/.test(raw) ? raw.slice(1) : raw;
}

/**
 * Read `update_mode` the way the checkout updater does (Issue #624).
 *
 * A missing file is `dynamic`. Unreadable, malformed, an unrecognised mode,
 * or `frozen` without a usable `pinned_ref` throws: reporting that host as
 * dynamic would hide a pin it asked for.
 */
function readCheckoutUpdateModeSync(
  dir: string,
): { updateMode: UpdateMode; pinnedRef?: string } {
  const configPath = `${dir}/.config.json`;
  let content: string;
  try {
    content = Deno.readTextFileSync(configPath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { updateMode: "dynamic" };
    }
    throw new Error(
      `cannot read ${configPath} to resolve update_mode: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(
      `${configPath} contains invalid JSON, so update_mode cannot be resolved`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `${configPath} is not a JSON object, so update_mode cannot be resolved`,
    );
  }
  const record = parsed as Record<string, unknown>;
  const rawMode = record.update_mode;
  if (rawMode === undefined) return { updateMode: "dynamic" };
  if (
    typeof rawMode !== "string" ||
    !(UPDATE_MODES as readonly string[]).includes(rawMode)
  ) {
    throw new Error(
      `Invalid update_mode ${JSON.stringify(rawMode)} in ${configPath}. ` +
        `Accepted values: ${UPDATE_MODES.join(", ")}.`,
    );
  }
  if (rawMode !== "frozen") return { updateMode: "dynamic" };
  const rawRef = record.pinned_ref;
  if (typeof rawRef !== "string" || rawRef.trim() === "") {
    throw new Error(
      `update_mode "frozen" requires pinned_ref in ${configPath}`,
    );
  }
  const ref = rawRef.trim();
  const errors = pinValueErrors("pinned_ref", ref);
  if (errors.length > 0) throw new Error(errors.join(" "));
  return { updateMode: "frozen", pinnedRef: ref };
}

/**
 * Version, commit and update mode of a worker checkout (Issue #4120).
 *
 * Version is `git describe --tags --exact-match` when HEAD is a release
 * tag, otherwise `git describe --tags`. The commit is `git rev-parse HEAD`.
 * Either is omitted when git cannot say. The update mode follows
 * {@link readCheckoutUpdateModeSync}.
 */
export function readCheckoutWorkerFacts(dir: string): CheckoutWorkerFacts {
  const exact = gitText(dir, ["describe", "--tags", "--exact-match"]);
  const described = exact ?? gitText(dir, ["describe", "--tags"]);
  const commit = gitText(dir, ["rev-parse", "HEAD"]);
  const mode = readCheckoutUpdateModeSync(dir);
  return {
    ...(described ? { version: versionFromTag(described) } : {}),
    ...(commit && /^[0-9a-f]{40}$/.test(commit) ? { commit } : {}),
    updateMode: mode.updateMode,
    ...(mode.pinnedRef ? { pinnedRef: mode.pinnedRef } : {}),
  };
}

/** Assemble the versioned context handed to every hook this run triggers. */
export function buildIssueRunCallbackContext(
  run: TerminalIssueRun,
  identity: CallbackIdentity,
  seams: CallbackContextSeams = {},
): IssueRunCallbackContext {
  const sessionLog = resolveSessionLog(
    identity,
    run.issueNumber,
    seams,
  );
  const outcome = callbackOutcomeFromRun(run);
  const injected = seams.buildFacts !== undefined;
  const facts = (seams.buildFacts ?? (() => workerBuildFacts()))();
  // Issue #4120: the checkout is the source of the tag, the commit and the
  // update mode. An injected build stamp (the tests for Issue #2444) is
  // left alone unless the caller also names a checkout.
  const checkout = seams.checkoutDir !== undefined || !injected
    ? readCheckoutWorkerFacts(seams.checkoutDir ?? defaultWorkerCheckoutDir())
    : undefined;
  const version = checkout?.version ?? facts.version;
  const commit = checkout?.commit ?? facts.commit;
  return {
    runId: identity.runId,
    result: run.result,
    repository: run.repo,
    issueNumber: run.issueNumber,
    host: identity.host,
    ...(present(identity.workerName)
      ? { workerName: present(identity.workerName)! }
      : {}),
    // Issue #2444: omitted rather than guessed when the build could not be
    // read; resolved once per process, never per run.
    ...(version ? { workerVersion: version } : {}),
    ...(commit ? { workerCommit: commit } : {}),
    ...(checkout?.updateMode ? { updateMode: checkout.updateMode } : {}),
    ...(checkout?.pinnedRef ? { pinnedRef: checkout.pinnedRef } : {}),
    // Issue #2100: the workflow label the dispatch matched, so an archive can
    // compare implementation runs only. Absent when the loop named none.
    ...(present(run.mode) ? { mode: present(run.mode)! } : {}),
    ...(present(run.provider) ? { provider: present(run.provider)! } : {}),
    ...(present(identity.sessionId)
      ? { sessionId: present(identity.sessionId)! }
      : {}),
    ...("path" in sessionLog
      ? { sessionLogPath: sessionLog.path }
      : { sessionLogAbsentReason: sessionLog.reason }),
    startedAt: new Date(run.startedAtEpochMs).toISOString(),
    finishedAt: new Date(run.finishedAtEpochMs).toISOString(),
    durationSeconds: Math.max(
      0,
      Math.round((run.finishedAtEpochMs - run.startedAtEpochMs) / 1000),
    ),
    exitCode: run.result === "success" ? 0 : 1,
    ...(run.telemetry ? { telemetry: run.telemetry } : {
      telemetryAbsentReason: run.telemetryAbsentReason ??
        "agent_not_invoked",
    }),
    // Issue #2104: what this run's Graft collection did, rebuilt field by
    // field so the bundle text can never ride along. Absent when the run
    // ended before the collection — the document reports `off` for it.
    ...(run.graft ? { graft: callbackGraftFacts(run.graft) } : {}),
    ...(outcome ? { outcome } : {}),
    // Issue #2162: stated on every run, so a host without the switch is
    // explicitly comparable with the hosts that have it.
    codegraph: run.codegraph ?? CODEGRAPH_OFF,
    // Issue #2386: likewise stated on every run, `off` when the run reported
    // no RTK preparation.
    rtk: run.rtk ?? RTK_OFF,
    // Issue #4958: carried only when the run reported it, never defaulted
    // here; the document omits the block on a switched-off host.
    ...(run.tokenEconomizer ? { tokenEconomizer: run.tokenEconomizer } : {}),
  };
}

/** Assemble the versioned context handed to the per-cycle heartbeat. */
export function buildCycleCallbackContext(
  cycle: TerminalScanCycle,
  identity: Pick<CallbackIdentity, "runId" | "host" | "workerName">,
  hostPark?: HostParkCycleFact,
): CycleCallbackContext {
  return {
    runId: identity.runId,
    host: identity.host,
    ...(present(identity.workerName)
      ? { workerName: present(identity.workerName)! }
      : {}),
    startedAt: new Date(cycle.startedAtEpochMs).toISOString(),
    finishedAt: new Date(cycle.finishedAtEpochMs).toISOString(),
    durationSeconds: Math.max(
      0,
      Math.round((cycle.finishedAtEpochMs - cycle.startedAtEpochMs) / 1000),
    ),
    issuesScanned: cycle.issuesScanned,
    claimsAttempted: cycle.claimsAttempted,
    claimsTaken: cycle.claimsTaken,
    endReason: cycle.endReason,
    fleetSummary: cycle.fleetSummary,
    ...(cycle.providerAvailability === undefined
      ? {}
      : { providerAvailability: cycle.providerAvailability }),
    ...(hostPark !== undefined ? { hostPark } : {}),
  };
}
