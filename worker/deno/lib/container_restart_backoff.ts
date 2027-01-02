/**
 * Self-healing restart backoff for the worker container (Issue #4072).
 *
 * The container is a disposable execution environment: when it dies, the host
 * supervisor re-invokes the launcher and a fresh container is built and
 * started. Two things must not happen while that heals itself — the
 * supervisor must not restart-storm a host that cannot start a container at
 * all, and a permanently broken host must not disappear into a local log.
 *
 * This module is the state machine behind both. Since Issue #6580 its
 * decision and state half (the classification, the backoff, the streak, the
 * escalation plan and the state file) is the host program's
 * (`vibecoder container-restart-backoff`, asked through
 * `container_restart_program.ts`). Since Issue #6589 the program also
 * writes each outcome's self-heal events, and
 * since Issue #6590 it keeps the escalation's books: the report's marker and
 * parameters, the in-flight issue, and the settlement of each attempt with
 * its events. The crash channel (`crash_notification.ts`) and the host's
 * hook (`host_failure_hook.ts`) are asked from here, and since Issue #6591
 * each asks the program for its host side: the rate limit and the webhook,
 * the hook's configuration and its start. The issue comment stays on the
 * worker's `gh` chokepoint. Since Issue #6666 the command's launch-log tail
 * and its spent-credential record are the program's too, and since Issue
 * #6675 so is the flow that joins every step: `recordContainerRestartOutcome`
 * asks the program's `record` step once. Two of its answers are still
 * TypeScript's, asked of `mod.ts container-restart-helper`: the crash
 * report's issue comment (#6677) and the pool budget (#6678). The
 * command's own arguments and its launchers move in #6676:
 *
 *   1. **Backoff.** Consecutive launcher failures are counted in a small
 *      persistent state file and each failure waits longer than the last,
 *      capped. A successful run resets the counter.
 *   2. **Attribution.** The launchers (`run.sh`, `run.ps1`) write the phase
 *      they reached to a marker file, so a failure is attributed to runtime
 *      detection, image build, container start or the worker run itself. A
 *      failed image build means the environment cannot be reconstructed on
 *      this host, so it escalates sooner than a crashed worker.
 *   3. **Escalation.** Once the consecutive-failure count crosses the phase's
 *      threshold, the failure is delivered to the host's own
 *      `callbacks.host_failure` hook (Issue #2108) — the operator's channel,
 *      whatever it is. The recorder used to file (or comment on) an issue in
 *      the worker's own repository when the crash channel had nobody to tell
 *      (Issue #556), which published a host's outage to a public repository;
 *      that fallback is gone. The crash channel still runs exactly as before
 *      — a comment on whatever issue was in flight, plus `CRASH_WEBHOOK_URL`
 *      — but once a hook is configured it is the hook's exit status alone
 *      that says whether anyone was told.
 *   4. **One report per streak, not one per failure** (Issue #343). The
 *      threshold used to be re-evaluated every cycle, so failures 3, 4, 5 …
 *      54 of a single ongoing condition each filed their own report — 59
 *      `escalated` events for a handful of incidents. A streak is now
 *      identified by its phase and its start, escalates once on the crossing,
 *      and re-notifies on a decaying schedule (crossing, then hourly, then
 *      daily), marking each delivery `first` or `repeat` so the hook can tell
 *      a new incident from an update of one it already has. And a delivery
 *      that did not land is queued and retried rather than dropped: a channel
 *      refusing us is exactly the state in which a worker most needs to raise
 *      its hand, so an escalation still undelivered after
 *      {@link ESCALATION_MAX_ATTEMPTS} attempts is recorded as an
 *      `escalation_lost` failure in the self-heal health report. A host with
 *      no hook configured has nothing left to try, so it records the
 *      `escalated` event locally and keeps the re-notify schedule instead of
 *      burning five retries per streak.
 *   5. **A stop is not a failure either** (Issue #1072). `run.sh` forwards a
 *      termination signal to the runtime client and exits with that client's
 *      status — 255 on the fleet's macOS hosts — so an operator's `kill`, a
 *      launchd stop or a host shutdown was counted towards the escalation
 *      streak and reported as a runtime fault. The launcher declares the
 *      signal in a marker this recorder consumes, and a declared stop is
 *      counted neither up nor down: the streak it interrupted is carried
 *      through, nothing escalates, and the next attempt comes at the base
 *      cadence. The supervisor's own deadline kill is exempt — a cycle that
 *      had to be killed is a fault (Issue #322).
 *   6. **Quota pauses are not failures** (Issue #342). A run that stops
 *      because the host is out of Claude quota exits on purpose, with the
 *      reset already known. It resets the failure streak, escalates nothing,
 *      claims no recovery, and re-probes at a fixed cadence — because the
 *      quota may be extended before its stated reset, and a host whose
 *      interval doubles every cycle would not notice.
 *   7. **A read-only root relaunches promptly** (Issue #3179). A run whose
 *      container root filesystem went read-only or I/O-faulted exits on
 *      `ROOT_FS_FAULT_EXIT_STATUS`. Only a fresh container repairs that,
 *      so the wait is the base cadence, never the grown backoff. It is still
 *      a host fault: it counts on the failure streak and escalates at the
 *      phase's threshold, because a host whose disk keeps faulting needs its
 *      operator.
 *
 * Every action is also emitted as a structured self-heal event so recoveries
 * show up in `self-heal-summary` rather than only in a host log. The events
 * up to the escalation are the program's to write (Issue #6589), and so,
 * since Issue #6590, are the escalation's own `escalated` and cap-reached
 * `escalation_lost` events.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import type { Result } from "../types.ts";
import {
  type CrashNotificationConfig,
  type CrashNotificationParams,
  WEBHOOK_TIMEOUT_SECONDS,
} from "./crash_notification.ts";
import { askRestartProgram } from "./container_restart_program.ts";
import type { QuotaPauseMarker } from "./quota_pause.ts";
import type { HostFailureHookConfig } from "./host_failure_hook.ts";
import {
  type WorkerBuildFacts,
  workerBuildFacts,
} from "./worker_build_info.ts";
import type { LaunchTerminationMarker } from "./launcher_termination.ts";

/** Backoff state file, relative to the work directory. */
export const STATE_FILENAME = ".container_restart_state.json";

/** Phase marker file name, relative to the Vibe Coder state directory. */
export const LAUNCH_PHASE_MARKER_FILENAME = "last-launch-phase";

/**
 * What a launcher writes to the marker file as it progresses.
 *
 * Container is the only run mode (Issue #4): the phases are the container
 * launch's own. A marker from a removed mode (`native_run`, `seatbelt_*`,
 * from a checkout older than the removal) is simply unrecognised and
 * attributed to the worker run.
 *
 * `volume_init` covers the work-volume preparation between the image and the
 * worker container (Issue #710).
 */
export type LaunchPhaseMarker =
  | "runtime_detection"
  | "container_egress"
  | "image_build"
  | "volume_init"
  | "container_run";

/**
 * The phase a launcher failure is attributed to.
 *
 * `container_egress` is the host-networking fault of Issue #997: the launcher's
 * pre-build probe found that a container on this host cannot reach the network
 * while the host itself can.
 */
export type ContainerFailurePhase =
  | "runtime_detection"
  | "container_egress"
  | "image_build"
  | "volume_init"
  | "container_start"
  | "worker_run";

/**
 * Runtime CLI exit codes that mean the container never started: Docker and
 * Podman use 125 for "the run command itself failed", 126 for "the entry
 * point could not be invoked" and 127 for "the entry point was not found".
 * The program attributes a `container_run` failure with one of them to the
 * container start; a test holds its copy equal to this one, which the
 * launcher tests drive the recorder with.
 */
export const CONTAINER_START_EXIT_CODES: readonly number[] = [125, 126, 127];

/** Tunables for the backoff and escalation behaviour. */
export interface ContainerRestartConfig {
  /** Sleep applied after a clean run, and the first failure's backoff. */
  baseSleepSeconds: number;
  /** Ceiling on the grown backoff. */
  maxBackoffSeconds: number;
  /** Consecutive failures before a failure is escalated. */
  escalationThreshold: number;
  /** Lower threshold used when the image itself cannot be built. */
  imageBuildEscalationThreshold: number;
  /**
   * Threshold used when a container on this host cannot reach the network
   * (Issue #997). One, by default: the host cannot repair its own routing.
   */
  egressEscalationThreshold: number;
  /** Fixed re-probe interval while the host is out of quota (Issue #342). */
  quotaPauseSleepSeconds: number;
}

/**
 * Production defaults. The program decides with its own copy
 * (`vibecoder container-restart-backoff defaults`); a test holds the two
 * equal, so the command's flags and this module's readers name the same
 * values.
 */
export const CONTAINER_RESTART_DEFAULTS: Readonly<ContainerRestartConfig> = {
  baseSleepSeconds: 60,
  maxBackoffSeconds: 1800,
  escalationThreshold: 3,
  imageBuildEscalationThreshold: 2,
  egressEscalationThreshold: 1,
  quotaPauseSleepSeconds: 3600,
} as const;

/**
 * Delivery attempts made for one streak before the escalation is declared
 * undeliverable (Issue #343). The escalation below counts against it, and
 * the program's escalation plan stops retrying at it; a test holds the two
 * equal.
 */
export const ESCALATION_MAX_ATTEMPTS = 5;

/** An escalation that was attempted but never delivered (Issue #343). */
export interface PendingEscalation {
  /** Delivery attempts made so far for this streak. */
  attempts: number;
  /** Why the most recent attempt did not land (e.g. `rate_limited`). */
  lastReason: string;
  /** Unix seconds of the first undelivered attempt. */
  firstAttemptedAt: number;
  /** Whether the loss has already been recorded in the health report. */
  reported: boolean;
}

/** Escalation bookkeeping for one failure streak (Issue #343). */
export interface StreakEscalationState {
  /** Phase this streak is escalating for — half of the streak's identity. */
  phase: ContainerFailurePhase;
  /** Unix seconds the streak began — the other half of its identity. */
  streakStartedAt: number;
  /** Escalations actually delivered for this streak. */
  delivered: number;
  /** Unix seconds of the last delivered escalation (0 when none landed). */
  lastNotifiedAt: number;
  /** Unix seconds of the last delivery attempt, delivered or not. */
  lastAttemptAt: number;
  /** An escalation queued for retry, or null when nothing is outstanding. */
  pending: PendingEscalation | null;
}

/** Persisted backoff state, as the program reads and writes it. */
export interface ContainerRestartState {
  /** Consecutive failed launcher invocations. */
  consecutiveFailures: number;
  /** Phase of the most recent failure, or null after a clean run. */
  lastPhase: ContainerFailurePhase | null;
  /** Exit status of the most recent launcher invocation. */
  lastExitStatus: number | null;
  /** Unix timestamp (seconds) of the last update. */
  lastUpdated: number;
  /**
   * Unix seconds the current failure streak began, 0 when there is none
   * (Issue #343). With the phase, this identifies the streak.
   */
  streakStartedAt: number;
  /** Escalation bookkeeping for the current streak (Issue #343). */
  escalation: StreakEscalationState | null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A clean slate — no failures recorded. */
export function emptyContainerRestartState(
  now: () => number = nowSeconds,
): ContainerRestartState {
  return {
    consecutiveFailures: 0,
    lastPhase: null,
    lastExitStatus: null,
    lastUpdated: now(),
    streakStartedAt: 0,
    escalation: null,
  };
}

// ---------------------------------------------------------------------------
// The program (Issue #6580)
// ---------------------------------------------------------------------------

/**
 * Merge caller overrides over the defaults, rejecting values that would
 * disable the protection (a zero or negative sleep, a threshold below one, a
 * ceiling under the base sleep).
 */
export async function resolveContainerRestartConfig(
  overrides: Partial<ContainerRestartConfig> = {},
): Promise<ContainerRestartConfig> {
  return await askRestartProgram("config", {
    overrides,
  }) as ContainerRestartConfig;
}

/**
 * Seconds to wait before re-notifying, given the escalations already
 * delivered for this streak: immediately, then hourly, then daily.
 */
export async function reNotifyIntervalSeconds(
  delivered: number,
): Promise<number> {
  return await askRestartProgram("renotify", { delivered }) as number;
}

// ---------------------------------------------------------------------------
// Outcome classification (Issue #342)
// ---------------------------------------------------------------------------

/** What one launcher invocation actually was. */
export type LauncherOutcomeKind =
  | "success"
  | "quota_pause"
  | "network_unavailable"
  | "another_worker_running"
  | "terminated"
  /** The container's root filesystem went read-only (Issue #3179). */
  | "root_fs_fault"
  | "failure";

/**
 * Statuses that mean the supervisor's own deadline ended the run (Issue #322):
 * `timeout`'s 124 and 137. A cycle the supervisor had to kill is a fault,
 * never a deliberate stop. The program classifies with its own copy; a test
 * holds the two equal.
 */
export const SUPERVISOR_DEADLINE_EXIT_CODES: readonly number[] = [124, 137];

/**
 * Whether the launch died because GitHub was unreachable (Issue #949).
 *
 * The run prints `NETWORK_UNAVAILABLE_MARKER` when every attempt at
 * the first GitHub call failed on a network-class error. That is not a host
 * fault, so the outcome does not climb the failure ladder.
 */
export async function isNetworkUnavailableLaunch(
  logTail: string | null | undefined,
): Promise<boolean> {
  return await askRestartProgram("network-unavailable", {
    logTail: logTail ?? null,
  }) as boolean;
}

/**
 * Classify a launcher outcome. A declaration (a quota pause, a termination)
 * is preferred over the exit status; the rules are the program's.
 *
 * @param exitStatus - Exit status the launcher reported (0 is success)
 * @param quotaPause - Marker the run wrote, when it declared a quota pause
 * @param networkUnavailable - True when the run died with GitHub unreachable
 * @param terminated - Declaration the launcher wrote when it forwarded a
 *   termination signal (Issue #1072)
 */
export async function classifyLauncherOutcome(
  exitStatus: number,
  quotaPause?: QuotaPauseMarker | null,
  networkUnavailable?: boolean,
  terminated?: LaunchTerminationMarker | null,
): Promise<LauncherOutcomeKind> {
  return await askRestartProgram("classify", {
    exitStatus,
    quotaPause: quotaPause ?? null,
    networkUnavailable: networkUnavailable === true,
    terminated: terminated ?? null,
  }) as LauncherOutcomeKind;
}

/**
 * Seconds to wait before the next attempt while the host is out of quota:
 * the configured cadence, unless the window reopens sooner, and the base
 * sleep when another pool token has budget or the run ended only so the
 * host reselects (Issue #5973).
 */
export async function computeQuotaPauseSleepSeconds(
  quotaPause: QuotaPauseMarker | null | undefined,
  config: ContainerRestartConfig,
  nowMs: number = Date.now(),
  anotherTokenHasBudget: boolean = false,
): Promise<number> {
  return await askRestartProgram("quota-sleep", {
    quotaPause: quotaPause ?? null,
    config,
    nowMs,
    anotherTokenHasBudget,
  }) as number;
}

/**
 * Attribute a failed launcher invocation to the phase it happened in.
 *
 * @param marker - Contents of the launcher's phase marker file (may be null)
 * @param exitStatus - Exit status the launcher reported
 */
export async function resolveFailurePhase(
  marker: string | null | undefined,
  exitStatus: number,
): Promise<ContainerFailurePhase> {
  return await askRestartProgram("phase", {
    marker: marker ?? null,
    exitStatus,
  }) as ContainerFailurePhase;
}

/** Human-readable name for a failure phase, used in escalation messages. */
export async function describeFailurePhase(
  phase: ContainerFailurePhase,
): Promise<string> {
  return await askRestartProgram("describe-phase", { phase }) as string;
}

/** Consecutive failures required before a phase escalates. */
export async function escalationThresholdFor(
  phase: ContainerFailurePhase,
  config: ContainerRestartConfig,
): Promise<number> {
  return await askRestartProgram("threshold", { phase, config }) as number;
}

/**
 * Backoff to apply after `consecutiveFailures` failed invocations: doubling
 * from the base sleep, capped at the ceiling.
 */
export async function computeBackoffSeconds(
  consecutiveFailures: number,
  config: ContainerRestartConfig,
): Promise<number> {
  return await askRestartProgram("backoff", {
    consecutiveFailures,
    config,
  }) as number;
}

/** What one recorded launcher outcome implies. */
export interface ContainerRestartDecision {
  /** State to persist. */
  state: ContainerRestartState;
  /** What the invocation was (Issue #342). */
  kind: LauncherOutcomeKind;
  /** Failure phase, or null when the launcher exited cleanly. */
  phase: ContainerFailurePhase | null;
  /** Seconds the supervisor should wait before the next attempt. */
  backoffSeconds: number;
  /** True when the failure count has reached the phase's threshold. */
  escalate: boolean;
  /** True when a clean run followed at least one failure. */
  recovered: boolean;
  /** Threshold applied to this phase (0 on a clean run). */
  threshold: number;
}

/**
 * The state transition for one launcher outcome, decided by the program.
 *
 * @param previous - State loaded from disk
 * @param exitStatus - Launcher exit status (0 is success)
 * @param marker - Launcher phase marker contents
 * @param config - Resolved tunables
 * @param now - Clock seam, in Unix seconds
 * @param quotaPause - Quota-pause marker the run wrote, when it declared one
 * @param networkUnavailable - True when the run died with GitHub unreachable
 * @param terminated - Termination marker the launcher wrote, when it was
 *   signalled (Issue #1072)
 * @param anotherTokenHasBudget - Whether another pool token has budget
 */
export async function nextContainerRestartDecision(
  previous: ContainerRestartState,
  exitStatus: number,
  marker: string | null | undefined,
  config: ContainerRestartConfig,
  now: () => number = nowSeconds,
  quotaPause?: QuotaPauseMarker | null,
  networkUnavailable?: boolean,
  terminated?: LaunchTerminationMarker | null,
  anotherTokenHasBudget?: boolean,
): Promise<ContainerRestartDecision> {
  return await askRestartProgram("decide", {
    previous,
    exitStatus,
    marker: marker ?? null,
    config,
    nowSeconds: now(),
    quotaPause: quotaPause ?? null,
    networkUnavailable: networkUnavailable === true,
    terminated: terminated ?? null,
    anotherTokenHasBudget: anotherTokenHasBudget === true,
  }) as ContainerRestartDecision;
}

// ---------------------------------------------------------------------------
// Per-streak escalation planning (Issue #343)
// ---------------------------------------------------------------------------

/** What should happen to the escalation channel for one recorded failure. */
export type EscalationPlan =
  /** The streak has not reached its phase's threshold. */
  | { send: false; reason: "below_threshold" }
  /** This streak has already been reported and its next update is not due. */
  | { send: false; reason: "suppressed_same_streak"; dueInSeconds: number }
  /** Send now — a threshold crossing, a scheduled update, or a retry. */
  | {
    send: true;
    kind: "crossing" | "renotify" | "retry";
    /** Escalations already delivered for this streak. */
    delivered: number;
    /** The queued escalation being retried, when this is a retry. */
    pending: PendingEscalation | null;
  };

/**
 * Decide whether this failure should reach the escalation channel: one
 * report per streak, retries of a refused one up to
 * {@link ESCALATION_MAX_ATTEMPTS}, then updates on the decaying schedule.
 *
 * @param previous - Escalation bookkeeping carried from the last failure
 * @param decision - The transition just computed for this failure
 * @param nowSec - Current time, in Unix seconds
 */
export async function planStreakEscalation(
  previous: StreakEscalationState | null,
  decision: ContainerRestartDecision,
  nowSec: number,
): Promise<EscalationPlan> {
  return await askRestartProgram("plan-escalation", {
    previous,
    decision,
    nowSeconds: nowSec,
  }) as EscalationPlan;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Path of the phase marker a launcher writes inside a state directory. */
export function launchPhaseMarkerPath(stateDir: string): string {
  return `${stateDir}/${LAUNCH_PHASE_MARKER_FILENAME}`;
}

/** Read a launcher's phase marker; returns null when there is none. */
export async function readLaunchPhaseMarker(
  path: string,
): Promise<string | null> {
  return await askRestartProgram("read-phase-marker", { path }) as
    | string
    | null;
}

/**
 * Load the backoff state.
 *
 * A missing file is the ordinary first run and stays quiet; a corrupt file is
 * reported through `warn` rather than silently discarding accumulated backoff.
 */
export async function loadContainerRestartState(
  workDir: string,
  warn?: (message: string) => void,
): Promise<ContainerRestartState> {
  return await askRestartProgram(
    "load-state",
    { workDir },
    warn,
  ) as ContainerRestartState;
}

/** Persist the backoff state atomically, in a 0600 file. */
export async function persistContainerRestartState(
  workDir: string,
  state: ContainerRestartState,
): Promise<Result<void>> {
  let answer: unknown;
  try {
    answer = await askRestartProgram("persist-state", { workDir, state });
  } catch (error) {
    return { ok: false, error: error as Error };
  }
  if (answer === null) return { ok: true, value: undefined };
  return {
    ok: false,
    error: new Error((answer as { error: string }).error),
  };
}

// ---------------------------------------------------------------------------
// Escalation
// ---------------------------------------------------------------------------

/**
 * The dedup marker for one streak's report (Issue #343).
 *
 * Keyed by phase and streak start, so every re-notification for one ongoing
 * condition edits that condition's report — and a different streak, or the
 * same streak turning into a different fault, can never overwrite it. Same
 * body-marker dedup as the script-failure streak (#207) and the
 * idle-inversion streak (#321).
 */
export async function formatContainerEscalationMarker(
  phase: ContainerFailurePhase,
  streakStartedAt: number,
): Promise<string> {
  return await askRestartProgram("escalation-marker", {
    phase,
    streakStartedAt,
  }) as string;
}

/** Everything the escalation message needs. */
export interface ContainerEscalationInput {
  phase: ContainerFailurePhase;
  exitStatus: number;
  consecutiveFailures: number;
  backoffSeconds: number;
  threshold: number;
  /** Repository of the issue the container was working on, if known. */
  repo?: string;
  /** Issue the container was working on, if known. */
  issueNumber?: number;
  /** Optional host-side log tail to append. */
  logTail?: string;
  /**
   * The machine this alert is about (Issue #633). Resolved by
   * `resolveRunHostId()`, the same source the run's own log line uses, so the
   * alert and the log agree. Omitted only when it genuinely cannot be read.
   */
  hostId?: string;
  /**
   * The parked host's slot-utilisation line (Issue #997) — the capacity the
   * fleet has lost, in the vocabulary of Issue #925. Set only for the
   * `container_egress` phase, where a host offers no capacity at all.
   */
  capacityLine?: string;
  /** Unix seconds the streak began — identifies the report (Issue #343). */
  streakStartedAt?: number;
  /** Escalations already delivered for this streak (Issue #343). */
  priorEscalations?: number;
  /** Attempts for this streak that never reached anyone (Issue #343). */
  undelivered?: { attempts: number; reason: string };
}

/**
 * Build the crash-notification parameters for a container failure.
 *
 * The phase is carried in both the stage field (which renders in the
 * notification's summary table) and the body, so the report names what broke
 * — an image that cannot be built is a different operator action from a
 * worker that keeps crashing.
 *
 * Issue #343: the report carries a per-streak dedup marker so a
 * re-notification updates the existing report rather than filing another, and
 * names any earlier attempt that was suppressed — the next successful channel
 * carries what the suppressed ones could not.
 */
export async function buildContainerEscalationParams(
  input: ContainerEscalationInput,
): Promise<CrashNotificationParams> {
  // The report is the program's (Issues #6590, #6675): the phase's name, the
  // exit status's explanation (Issue #633: rule things out) and the log tail
  // as its last section. The recorder itself reads the tail from the launch
  // log; only this asker passes one in.
  return await askRestartProgram(
    "escalation-report",
    { ...input },
  ) as CrashNotificationParams;
}

/** Issue a crashed container was working on, recovered from the work dir. */
export interface InFlightIssue {
  repo: string;
  issueNumber: number;
}

/**
 * Find the issue the container was working on when it died.
 *
 * The worker writes `.heartbeat_<owner>_<repo>_<issue>` into the work
 * directory while an issue is claimed, and the work directory is host-visible,
 * so the most recently touched heartbeat names the escalation target. Returns
 * null when no issue was in progress — the escalation then goes to the
 * webhook channel only.
 */
export async function resolveInFlightIssue(
  workDir: string,
): Promise<InFlightIssue | null> {
  return await askRestartProgram("in-flight-issue", { workDir }) as
    | InFlightIssue
    | null;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * How the program starts `mod.ts container-restart-helper`, which answers
 * what is still TypeScript's (Issue #6675): `<deno> run <permissions>
 * <entry> <args...> --step <step>`, with Deno's directory first on PATH.
 */
export interface RestartHelper {
  /** Absolute path of the Deno to run. */
  deno: string;
  /** The lock file the run is frozen to. */
  lock: string;
  /** The script to run. */
  entry: string;
  /** Arguments before `--step`. */
  args: string[];
  /** How long one answer may take. */
  timeoutSeconds: number;
}

/**
 * How long one helper answer may take: Deno's start and a `gh` comment or a
 * pool probe.
 */
export const RESTART_HELPER_TIMEOUT_SECONDS = 60;

/**
 * Slack on the whole `record` start beyond what its parts may take: the
 * program's own reads and writes, and the hook's own start.
 */
const RECORD_SLACK_MS = 30_000;

/**
 * The file path a `file:` URL names: percent-escapes decoded, and on Windows
 * the drive path (`C:\…`) rather than the URL's `/C:/…`.
 */
export function filePathOf(
  url: URL,
  os: typeof Deno.build.os = Deno.build.os,
): string {
  const path = decodeURIComponent(url.pathname);
  if (os !== "windows") return path;
  return path.replace(/^\/([A-Za-z]:)/, "$1").replaceAll("/", "\\");
}

/**
 * This checkout's own helper: the Deno running now, and the `mod.ts` and lock
 * file beside `moduleUrl` (this module).
 */
export function defaultRestartHelper(
  moduleUrl: string = import.meta.url,
  os: typeof Deno.build.os = Deno.build.os,
): RestartHelper {
  return {
    deno: Deno.execPath(),
    lock: filePathOf(new URL("../deno.lock", moduleUrl), os),
    entry: filePathOf(new URL("../mod.ts", moduleUrl), os),
    args: ["container-restart-helper"],
    timeoutSeconds: RESTART_HELPER_TIMEOUT_SECONDS,
  };
}

/**
 * The budget for the one `record` start. It runs up to two helper answers
 * (the pool question and the crash report's comment), the webhook and the
 * host's hook, so the default budget for a program start is too short for
 * it: a hook near its 60-second default would see the program stopped
 * before the attempt is settled.
 */
export function recordBudgetMs(
  hook: HostFailureHookConfig,
  helper: RestartHelper,
  slackMs: number = RECORD_SLACK_MS,
): number {
  const hookMs = hook.kind === "hook" ? hook.timeoutSeconds * 1000 : 0;
  return 2 * helper.timeoutSeconds * 1000 +
    WEBHOOK_TIMEOUT_SECONDS * 1000 + hookMs + slackMs;
}

/** Options for {@link recordContainerRestartOutcome}. */
export interface RecordContainerOutcomeOptions {
  /** Work directory holding the state file and the self-heal events log. */
  workDir: string;
  /** Exit status the launcher reported (0 is success). */
  exitStatus: number;
  /** Phase marker the launcher wrote, if any. */
  phaseMarker?: string | null;
  /**
   * Quota-pause marker the run wrote on the way out (Issue #342). Already
   * consumed by the caller, so it describes this invocation and no other.
   */
  quotaPause?: QuotaPauseMarker | null;
  /**
   * Termination marker the launcher wrote when it forwarded a signal (Issue
   * #1072). Already consumed by the caller, so it describes this invocation
   * and no other.
   */
  terminated?: LaunchTerminationMarker | null;
  /** Tunable overrides. */
  config?: Partial<ContainerRestartConfig>;
  /** Crash-notification channel configuration (cooldown, webhook, state). */
  crashConfig: CrashNotificationConfig;
  /** Escalation target repository — resolved from the work dir when absent. */
  repo?: string;
  /** Escalation target issue — resolved from the work dir when absent. */
  issueNumber?: number;
  /**
   * The launcher's own log (Issue #633). The program reads its tail, which
   * is unbounded and unredacted, so it never travels in a request.
   */
  launchLog?: string;
  /** The machine this alert is about (Issue #633). */
  hostId?: string;
  /**
   * The host's configured concurrency (Issue #997) — the capacity a parked
   * host can no longer offer the fleet. Defaults to one slot, so an
   * unresolved capacity is understated rather than invented.
   */
  slots?: number;
  /** The time, in Unix seconds; the program's own clock when absent. */
  nowSeconds?: number;
  /**
   * The host's `callbacks.host_failure` hook, as read by
   * `readHostFailureHook` (Issue #2107). Defaults to `none`, so a caller
   * that did not read the configuration starts no hook.
   */
  hostFailureHook?: HostFailureHookConfig;
  /** The worker's build facts for the hook (defaults to this checkout's). */
  facts?: WorkerBuildFacts;
  /** Where the Claude pool's tokens are, for the pool-budget question. */
  credentialDir?: string;
  /** The helper the program asks (defaults to this checkout's). */
  helper?: RestartHelper;
  /** Slack on the start's budget beyond its parts (see {@link recordBudgetMs}). */
  budgetSlackMs?: number;
  /** Sink for warnings (defaults to `console.error`). */
  warn?: (message: string) => void;
}

/**
 * How the host-failure hook answered, or why it was never asked
 * (Issue #2108): the callback contract's spawn outcomes, or
 * `no_hook_configured` and `config_invalid`, in which no hook ran.
 */
export type HostFailureHookStatus =
  | "ok"
  | "failed"
  | "timed_out"
  | "spawn_failed"
  | "no_hook_configured"
  | "config_invalid";

/** What the supervisor is told after recording an outcome. */
export interface ContainerRestartOutcome {
  /** What the invocation was (Issue #342). */
  kind: LauncherOutcomeKind;
  /** Failure phase, or null when the launcher exited cleanly. */
  phase: ContainerFailurePhase | null;
  /** Consecutive failures after this invocation. */
  consecutiveFailures: number;
  /** Seconds the supervisor should sleep before the next attempt. */
  backoffSeconds: number;
  /** True when this invocation recovered from a failure streak. */
  recovered: boolean;
  /** True when this invocation delivered an escalation. */
  escalated: boolean;
  /**
   * Why an escalation was not sent — a delivery reason (`rate_limited`) or
   * `suppressed_same_streak` when this streak has already been reported and
   * its next update is not due (Issue #343). Null when one was sent.
   */
  escalationReason: string | null;
  /** Escalations delivered for the current streak so far (Issue #343). */
  escalationsDelivered: number;
  /** Undelivered attempts queued for retry on this streak (Issue #343). */
  escalationPendingAttempts: number;
}

/**
 * Record one launcher outcome (Issue #6675: the program's `record` step):
 * update the backoff, write the outcome's self-heal events, and escalate
 * through the crash channel and the host's own `callbacks.host_failure` hook
 * once the phase's threshold is crossed (Issue #2108).
 *
 * Telemetry and escalation failures never change the returned backoff — the
 * supervisor must keep supervising even when it cannot report.
 */
export async function recordContainerRestartOutcome(
  options: RecordContainerOutcomeOptions,
): Promise<ContainerRestartOutcome> {
  const hook = options.hostFailureHook ?? { kind: "none" as const };
  const helper = options.helper ?? defaultRestartHelper();
  return await askRestartProgram(
    "record",
    {
      workDir: options.workDir,
      exitStatus: options.exitStatus,
      phaseMarker: options.phaseMarker ?? null,
      quotaPause: options.quotaPause ?? null,
      terminated: options.terminated ?? null,
      config: options.config ?? {},
      crashConfig: options.crashConfig,
      repo: options.repo ?? null,
      issueNumber: options.issueNumber ?? null,
      launchLog: options.launchLog ?? null,
      hostId: options.hostId ?? null,
      slots: options.slots ?? 1,
      nowSeconds: options.nowSeconds ?? null,
      hostFailureHook: hook,
      facts: options.facts ?? workerBuildFacts(),
      credentialDir: options.credentialDir ?? null,
      helper,
      webhookTimeoutSeconds: WEBHOOK_TIMEOUT_SECONDS,
    },
    options.warn,
    {
      timeoutMs: recordBudgetMs(hook, helper, options.budgetSlackMs),
    },
  ) as ContainerRestartOutcome;
}
