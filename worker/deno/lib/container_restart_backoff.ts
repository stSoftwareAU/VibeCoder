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
 * `container_restart_program.ts`); the escalation below is still here and
 * moves with the command in Issue #6581:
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
 *      {@link ROOT_FS_FAULT_EXIT_STATUS}. Only a fresh container repairs that,
 *      so the wait is the base cadence, never the grown backoff. It is still
 *      a host fault: it counts on the failure streak and escalates at the
 *      phase's threshold, because a host whose disk keeps faulting needs its
 *      operator.
 *
 * Every action is also emitted as a structured self-heal event so recoveries
 * show up in `self-heal-summary` rather than only in a host log.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { NETWORK_UNAVAILABLE_MARKER } from "./github_user_resolution.ts";
import type { Result } from "../types.ts";
import {
  type CrashNotificationConfig,
  type CrashNotificationParams,
  sendCrashNotification,
} from "./crash_notification.ts";
import { emitSelfHealEvent } from "./self_heal_events.ts";
import { askRestartProgram } from "./container_restart_program.ts";
import {
  QUOTA_PAUSE_EXIT_STATUS,
  type QuotaPauseMarker,
} from "./quota_pause.ts";
import { EXTENSION_START_ABORT_EXIT_STATUS } from "./container_extension_start.ts";
import { TOOLCHAIN_SELFCHECK_EXIT_STATUS } from "./toolchain_selfcheck.ts";
import { EGRESS_SELFCHECK_EXIT_STATUS } from "./egress_selfcheck.ts";
import { ROOT_FS_FAULT_EXIT_STATUS } from "./root_filesystem_fault.ts";
import { escalationHostId } from "./host_escalation.ts";
import type { CallbackInvocation, CallbackStatus } from "./run_callbacks.ts";
import {
  type HostFailureHookConfig,
  type HostFailurePayload,
  invokeHostFailureHook,
} from "./host_failure_hook.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  explainExitStatus,
  knownWorkerStatuses,
} from "./launcher_failure_evidence.ts";
import {
  HOST_EGRESS_BLOCKED_EXIT_STATUS,
  HOST_EGRESS_BLOCKED_REASON,
} from "./container_egress_probe.ts";
import {
  formatSlotUtilisation,
  parkedHostCapacity,
} from "./slot_idle_accounting.ts";
import type { LaunchTerminationMarker } from "./launcher_termination.ts";

/**
 * Statuses the worker's own commands return deliberately (Issue #633).
 *
 * Duplicated as literals rather than imported: `container_build_heal.ts` and
 * `container_reap.ts` are commands, and this library is imported BY them —
 * importing back would be a cycle. The values are asserted against their
 * sources in the tests, so a drift fails there rather than silently making
 * an alert wrong.
 */
const BUILD_NOT_HEALABLE_STATUS = 3;
const ANOTHER_WORKER_RUNNING_STATUS = 4;

/** Module name used for the self-heal events this file emits. */
export const SELF_HEAL_MODULE = "container_restart";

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
 * The run prints {@link NETWORK_UNAVAILABLE_MARKER} when every attempt at
 * the first GitHub call failed on a network-class error. That is not a host
 * fault, so the outcome does not climb the failure ladder.
 */
export function isNetworkUnavailableLaunch(
  logTail: string | null | undefined,
): boolean {
  return (logTail ?? "").includes(NETWORK_UNAVAILABLE_MARKER);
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
export function describeFailurePhase(phase: ContainerFailurePhase): string {
  switch (phase) {
    case "runtime_detection":
      return "container runtime detection";
    case "container_egress":
      return "container egress (host networking)";
    case "image_build":
      return "container image build";
    case "volume_init":
      return "work volume preparation";
    case "container_start":
      return "container start";
    case "worker_run":
      return "worker run";
  }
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

/** Body-marker prefix that identifies a container escalation report. */
export const CONTAINER_ESCALATION_MARKER_PREFIX = "VIBE_CONTAINER_ESCALATION";

/**
 * The dedup marker for one streak's report (Issue #343).
 *
 * Keyed by phase and streak start, so every re-notification for one ongoing
 * condition edits that condition's report — and a different streak, or the
 * same streak turning into a different fault, can never overwrite it. Same
 * body-marker dedup as the script-failure streak (#207) and the
 * idle-inversion streak (#321).
 */
export function formatContainerEscalationMarker(
  phase: ContainerFailurePhase,
  streakStartedAt: number,
): string {
  return `<!-- ${CONTAINER_ESCALATION_MARKER_PREFIX}:${phase}:` +
    `${Math.max(0, Math.floor(streakStartedAt))} -->`;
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
export function buildContainerEscalationParams(
  input: ContainerEscalationInput,
): CrashNotificationParams {
  const description = describeFailurePhase(input.phase);
  const priorEscalations = Math.max(0, input.priorEscalations ?? 0);
  const lines = [
    "Vibe Coder container self-heal escalation",
    // Issue #633: the host is knowable and was not being said. The same run
    // writes `run mode: container host=GRQ-23` to its own log, and an alert
    // that cannot name the machine is close to useless in a fleet reporting
    // into one shared repository.
    ...(input.hostId ? [`Host: ${input.hostId}`] : []),
    `Failure phase: ${input.phase} (${description})`,
    `Consecutive launcher failures: ${input.consecutiveFailures} ` +
    `(escalation threshold ${input.threshold})`,
    `Last launcher exit status: ${input.exitStatus}`,
    // Issue #633: rule things out. Establishing that 255 could not have come
    // from worker code took a manual trace through four files; it is one
    // line here, and it points the reader at the runtime instead.
    explainExitStatus(
      input.exitStatus,
      knownWorkerStatuses(
        QUOTA_PAUSE_EXIT_STATUS,
        BUILD_NOT_HEALABLE_STATUS,
        ANOTHER_WORKER_RUNNING_STATUS,
        EXTENSION_START_ABORT_EXIT_STATUS,
        // The park (Issue #997) is this launcher's own status, so an
        // escalation must not send the reader hunting the runtime client for
        // a status the worker chose deliberately.
        HOST_EGRESS_BLOCKED_EXIT_STATUS,
        // The refused claim of Issue #1956, for the same reason: the worker
        // chose this status when the image failed its toolchain self-check.
        TOOLCHAIN_SELFCHECK_EXIT_STATUS,
        // Issue #3179: the run's own read-only-root declaration.
        ROOT_FS_FAULT_EXIT_STATUS,
        // Issue #4048: the worker chose this status when egress was not
        // proved. It is not a runtime-client failure.
        EGRESS_SELFCHECK_EXIT_STATUS,
      ),
    ),
    `Next attempt after a ${input.backoffSeconds}s backoff`,
  ];

  if (priorEscalations > 0) {
    lines.push(
      `This is update ${priorEscalations + 1} for the same ongoing streak — ` +
        "the streak is reported once and updated on a decaying schedule " +
        "(crossing, then hourly, then daily), not once per failure.",
    );
  }
  if (input.undelivered && input.undelivered.attempts > 0) {
    lines.push(
      `${input.undelivered.attempts} earlier escalation attempt(s) for this ` +
        `streak were never delivered (${input.undelivered.reason}). This ` +
        "report carries them — nobody was told at the time.",
    );
  }
  if (input.phase === "image_build") {
    lines.push(
      "The container image could not be built, so the known-good environment " +
        "cannot be reconstructed on this host — a retry alone will not fix it.",
    );
  }
  if (input.phase === "container_egress") {
    // Issue #997: this report exists because the same fault used to arrive as
    // `image_build`, and the reader went looking at an image that was fine.
    lines.push(
      "A container on this host cannot reach the network, while the host " +
        "itself reaches the same address — so this is the host's own " +
        "networking, not the image build and not the link. The hop table " +
        "below shows which hop failed; a reject route on the container " +
        "bridge, or a tunnel interface holding a default route, is the usual " +
        "cause.",
      "The worker cannot repair this itself: the routing is host state a " +
        `non-root process cannot change. The host is parked for ` +
        `${input.backoffSeconds}s at a time and will keep re-probing, but it ` +
        "claims nothing until a person clears the route.",
      `Fleet capacity: this host is unavailable — reason: ` +
        `${HOST_EGRESS_BLOCKED_REASON}.`,
      // The same statement as a number, in the Issue #925 vocabulary, so the
      // lost capacity can be read rather than inferred from a host that
      // stopped reporting.
      ...(input.capacityLine ? [input.capacityLine] : []),
    );
  }
  if (input.logTail) lines.push("", input.logTail);

  return {
    exitCode: input.exitStatus,
    repo: input.repo ?? "",
    issueNumber: input.issueNumber ?? 0,
    logTail: lines.join("\n"),
    claudeOutput: "",
    workStage: `container launch — ${description}`,
    workStartTime: 0,
    plannedShutdown: false,
    dedupMarker: formatContainerEscalationMarker(
      input.phase,
      input.streakStartedAt ?? 0,
    ),
  };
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
  if (!workDir) return null;

  let newest: { issue: InFlightIssue; modified: number } | null = null;
  try {
    for await (const entry of Deno.readDir(workDir)) {
      if (!entry.isFile || !entry.name.startsWith(".heartbeat_")) continue;

      // `.heartbeat_<owner>_<repo>_<issue>`; GitHub owner names cannot
      // contain an underscore, so the first separator splits owner from repo
      // and the last splits repo from the issue number.
      const body = entry.name.slice(".heartbeat_".length);
      const lastSeparator = body.lastIndexOf("_");
      const firstSeparator = body.indexOf("_");
      if (lastSeparator <= firstSeparator || firstSeparator <= 0) continue;

      const issueNumber = Number(body.slice(lastSeparator + 1));
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) continue;

      const owner = body.slice(0, firstSeparator);
      const repoName = body.slice(firstSeparator + 1, lastSeparator);
      if (!owner || !repoName) continue;

      let modified = 0;
      try {
        const info = await Deno.stat(`${workDir}/${entry.name}`);
        modified = info.mtime?.getTime() ?? 0;
      } catch {
        continue;
      }

      if (!newest || modified > newest.modified) {
        newest = {
          issue: { repo: `${owner}/${repoName}`, issueNumber },
          modified,
        };
      }
    }
  } catch {
    // An unreadable work directory just means no target — never fatal.
    return null;
  }

  return newest?.issue ?? null;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/** Notification seam — the real crash channel by default. */
export type CrashNotifier = (
  config: CrashNotificationConfig,
  params: CrashNotificationParams,
) => Promise<Result<{ notified: boolean; reason?: string }>>;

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
  /** Optional host log tail to include in the escalation. */
  logTail?: string;
  /** The machine this alert is about (Issue #633). */
  hostId?: string;
  /**
   * The host's configured concurrency (Issue #997) — the capacity a parked
   * host can no longer offer the fleet. Defaults to one slot, so an
   * unresolved capacity is understated rather than invented.
   */
  slots?: number;
  /** Clock seam, in Unix seconds. */
  now?: () => number;
  /** Notification seam (tests inject a recorder). */
  send?: CrashNotifier;
  /**
   * The host's `callbacks.host_failure` hook, as read by
   * `readHostFailureHook` (Issue #2107).
   *
   * Defaults to `none`, so a caller that did not read the configuration —
   * every unit test that is not about this path — spawns nothing at all.
   */
  hostFailureHook?: HostFailureHookConfig;
  /**
   * Hook-invocation seam (Issue #2108). Tests inject a recorder; production
   * uses {@link invokeHostFailureHook}.
   */
  invokeHook?: HostFailureHookInvoker;
  /** Sink for warnings (defaults to `console.error` via the state reporter). */
  warn?: (message: string) => void;
  /**
   * Whether some OTHER Claude subscription in this host's token pool still has
   * budget (Issue #919 follow-up).
   *
   * Consulted only when the outcome is a quota pause, so a host with one token
   * — every single-subscription host — makes no probe and behaves exactly as
   * before. When it answers true the pause takes the base cadence instead of
   * the hour-long quota cadence: worker start already ranks the pool and takes
   * the token with the most seven-day quota left (Issue #4504), so the only
   * thing keeping this host idle is the sleep, and the spent token — having
   * burned its five-hour window — fails that ranking's gate on the next pass.
   *
   * A probe that fails must answer false — never leave a host spinning on a
   * cadence it cannot justify.
   */
  poolHasAnotherTokenWithBudget?: () => Promise<boolean>;
}

/**
 * How the host-failure hook answered, or why it was never asked
 * (Issue #2108).
 *
 * The four spawn outcomes are the callback contract's own
 * {@link CallbackStatus}; the two extra values are the states in which no
 * hook ran — nothing is configured, or what is configured could not be read.
 * Both are terminal for a plan step: there is nothing to retry.
 */
export type HostFailureHookStatus =
  | CallbackStatus
  | "no_hook_configured"
  | "config_invalid";

/**
 * Hook-invocation seam (Issue #2108).
 *
 * Narrower than {@link invokeHostFailureHook} itself: the recorder supplies
 * the log seams, so a test injects a two-argument recorder and no unit test
 * can spawn a process by accident.
 */
export type HostFailureHookInvoker = (
  payload: HostFailurePayload,
  hook: { path: string; timeoutSeconds: number },
) => Promise<CallbackInvocation>;

/** Production invoker: spawn the host hook, reporting through the host log. */
function invokeConfiguredHostFailureHook(
  payload: HostFailurePayload,
  hook: { path: string; timeoutSeconds: number },
): Promise<CallbackInvocation> {
  return invokeHostFailureHook(payload, hook, {
    log: (message: string) => console.error(message),
    logError: (message: string) => console.error(message),
  });
}

/** What the supervisor is told after recording an outcome. */
export interface ContainerRestartOutcome {
  /** What the invocation was (Issue #342). */
  kind: LauncherOutcomeKind;
  /** Failure phase, or null when the launcher exited cleanly. */
  phase: ContainerFailurePhase | null;
  /** Consecutive failures after this outcome. */
  consecutiveFailures: number;
  /** Seconds to wait before re-invoking the launcher. */
  backoffSeconds: number;
  /** True when this clean run followed at least one failure. */
  recovered: boolean;
  /** True when the escalation was actually delivered. */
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
 * Record one launcher outcome: update the backoff, emit the self-heal events,
 * and escalate through the host's own `callbacks.host_failure` hook once the
 * phase's threshold is crossed (Issue #2108).
 *
 * Telemetry and escalation failures never change the returned backoff — the
 * supervisor must keep supervising even when it cannot report.
 */
export async function recordContainerRestartOutcome(
  options: RecordContainerOutcomeOptions,
): Promise<ContainerRestartOutcome> {
  const config = await resolveContainerRestartConfig(options.config);
  const now = options.now ?? nowSeconds;
  const send = options.send ?? sendCrashNotification;

  const previous = await loadContainerRestartState(
    options.workDir,
    options.warn,
  );
  // Only a quota pause can be shortened by another token, so nothing else
  // pays for the question (Issue #919 follow-up). A probe that throws or is
  // absent answers false: an unshortened pause is the behaviour this host has
  // always had, and is never worse than spinning on a cadence we cannot
  // justify.
  let anotherTokenHasBudget = false;
  if (
    (await classifyLauncherOutcome(
        options.exitStatus,
        options.quotaPause,
        isNetworkUnavailableLaunch(options.logTail),
        options.terminated,
      )) === "quota_pause" &&
    options.poolHasAnotherTokenWithBudget &&
    // A reselection pause (Issue #5973) already takes the base cadence, and
    // the next launch plan re-probes the pool live, so the probe is not paid.
    !options.quotaPause?.spentCredential
  ) {
    try {
      anotherTokenHasBudget = await options.poolHasAnotherTokenWithBudget();
    } catch {
      anotherTokenHasBudget = false;
    }
  }

  const decision = await nextContainerRestartDecision(
    previous,
    options.exitStatus,
    options.phaseMarker,
    config,
    now,
    options.quotaPause,
    isNetworkUnavailableLaunch(options.logTail),
    options.terminated,
    anotherTokenHasBudget,
  );

  const persisted = await persistContainerRestartState(
    options.workDir,
    decision.state,
  );
  if (!persisted.ok) {
    // Fail loud: without the state file the backoff silently resets to the
    // base sleep on every failure, which is the restart storm this guards.
    (options.warn ?? console.error)(
      `[container-restart] ${persisted.error.message}`,
    );
  }

  // The parked host's lost capacity, in the Issue #925 vocabulary (Issue
  // #997). Built where the park is recorded and carried into the escalation,
  // so the event and the report quote one line rather than two spellings.
  let capacityLine: string | undefined;

  const outcome: ContainerRestartOutcome = {
    kind: decision.kind,
    phase: decision.phase,
    consecutiveFailures: decision.state.consecutiveFailures,
    backoffSeconds: decision.backoffSeconds,
    recovered: decision.recovered,
    escalated: false,
    escalationReason: null,
    escalationsDelivered: decision.state.escalation?.delivered ?? 0,
    escalationPendingAttempts: decision.state.escalation?.pending?.attempts ??
      0,
  };

  // Issue #343: the streak the queued escalation belongs to is over — the host
  // recovered, a pause was scheduled, or the fault moved to a different phase —
  // while that escalation was still undelivered. Nobody was ever told about
  // that outage, so record it rather than letting it vanish with the streak.
  // `reported` means the loss already reached the health report when the
  // attempt cap was hit; recording it again would double-count one outage.
  // A stop is exempt (Issue #1072): it carries the streak through rather than
  // ending it, so the queued escalation still belongs to a live incident.
  const abandoned = previous.escalation?.pending &&
      !previous.escalation.pending.reported &&
      decision.kind !== "terminated"
    ? (!decision.phase ||
      previous.escalation.phase !== decision.phase ||
      previous.escalation.streakStartedAt !== decision.state.streakStartedAt)
    : false;
  if (abandoned && previous.escalation?.pending) {
    const lost = previous.escalation.pending;
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "escalation_lost",
      reason: `${lost.attempts} escalation attempt(s) for the ` +
        `${previous.escalation.phase} streak were never delivered ` +
        `(${lost.lastReason}) — the streak ended before the operator ` +
        "was told",
      result: "failed",
      details: {
        phase: previous.escalation.phase,
        streakStartedAt: previous.escalation.streakStartedAt,
        attempts: lost.attempts,
        reason: lost.lastReason,
        previousFailures: previous.consecutiveFailures,
        endedBy: decision.phase ? "phase_change" : "streak_end",
      },
    }, { workDir: options.workDir });
  }

  // A run that was stopped from outside (Issue #1072): recorded so the stop is
  // visible to an operator reading `self-heal-summary`, and recorded as a stop
  // — no failure counted, no escalation, no recovery claimed. The streak it
  // interrupted is stated, because "2 failures, then somebody stopped it" is
  // the context a reader of the next escalation needs.
  if (decision.kind === "terminated") {
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "terminated",
      reason:
        `launcher stopped by SIG${
          options.terminated?.signal ?? "unknown"
        } — not counted as a failure (Issue #1072); next attempt in ` +
        `${decision.backoffSeconds}s`,
      result: "ok",
      details: {
        signal: options.terminated?.signal ?? null,
        exitStatus: options.exitStatus,
        sleepSeconds: decision.backoffSeconds,
        carriedFailures: decision.state.consecutiveFailures,
      },
    }, { workDir: options.workDir });
    return outcome;
  }

  // One worker per host (Issues #26, #1056): recorded as the by-design
  // condition it is. Loud in the log — the launcher already said so on
  // stderr — but the streak is already reset above, nothing escalates, and
  // the next attempt comes at the base cadence.
  if (decision.kind === "another_worker_running") {
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "another_worker_running",
      reason:
        "another worker is already running on this host — one worker per " +
        `host (Issue #26), so this launch stopped before it built or ` +
        `launched anything and re-attempts in ${decision.backoffSeconds}s` +
        (previous.consecutiveFailures > 0
          ? ` (failure streak of ${previous.consecutiveFailures} cleared — ` +
            "the design invariant holding is not a failure)"
          : ""),
      result: "ok",
      details: {
        exitStatus: options.exitStatus,
        sleepSeconds: decision.backoffSeconds,
        previousFailures: previous.consecutiveFailures,
      },
    }, { workDir: options.workDir });
    return outcome;
  }

  // Quota pause (Issue #342): recorded as the scheduled outcome it is, with
  // the streak already reset above. No escalation, no recovery claim, and a
  // fixed cadence — the operator reading `self-heal-summary` sees "out of
  // quota", not a host that keeps crashing.
  if (decision.kind === "quota_pause") {
    const reset = options.quotaPause?.resetEpochMs;
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "quota_pause",
      reason: `worker paused: out of quota — re-probing in ` +
        `${decision.backoffSeconds}s` +
        (previous.consecutiveFailures > 0
          ? ` (failure streak of ${previous.consecutiveFailures} cleared — ` +
            "a scheduled pause is not a failure)"
          : ""),
      result: "ok",
      details: {
        exitStatus: options.exitStatus,
        sleepSeconds: decision.backoffSeconds,
        previousFailures: previous.consecutiveFailures,
        reason: options.quotaPause?.reason ?? null,
        resetEpochMs: reset ?? null,
        remainingSeconds: typeof reset === "number"
          ? Math.max(0, Math.ceil((reset - now() * 1000) / 1000))
          : null,
      },
    }, { workDir: options.workDir });
    return outcome;
  }

  if (decision.recovered) {
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "recovered",
      reason:
        `launcher succeeded after ${previous.consecutiveFailures} consecutive ` +
        "failures — container environment reconstructed",
      result: "ok",
      details: {
        previousFailures: previous.consecutiveFailures,
        previousPhase: previous.lastPhase,
      },
    }, { workDir: options.workDir });
  }

  if (!decision.phase) return outcome;

  // Issue #997: a host that cannot run containers is unavailable capacity, and
  // it says so with the reason attached — per host, every cycle it is parked,
  // so the fleet's record answers "why is that host claiming nothing?" without
  // anyone reading its console.
  if (decision.phase === "container_egress") {
    const capacity = parkedHostCapacity({
      ...(options.hostId ? { host: options.hostId } : {}),
      slots: options.slots ?? 1,
      parkedSeconds: decision.backoffSeconds,
      reason: HOST_EGRESS_BLOCKED_REASON,
    });
    capacityLine = formatSlotUtilisation(capacity);
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "host_parked",
      reason:
        `this host is unavailable capacity: ${HOST_EGRESS_BLOCKED_REASON}` +
        ` — a container cannot reach the network while the host can, so it ` +
        `claims nothing and re-probes in ${decision.backoffSeconds}s`,
      result: "failed",
      details: {
        availability: "unavailable",
        reason: HOST_EGRESS_BLOCKED_REASON,
        hostId: options.hostId ?? null,
        phase: decision.phase,
        exitStatus: options.exitStatus,
        consecutiveFailures: decision.state.consecutiveFailures,
        parkedSeconds: decision.backoffSeconds,
        unavailableSlotSeconds: capacity.unavailable?.slotSeconds ?? 0,
        slots: capacity.slots,
        slotUtilisation: capacityLine,
      },
    }, { workDir: options.workDir });
  }

  // Issue #3179: named as what it is, so `self-heal-summary` reads "the
  // container's filesystem went read-only" rather than a generic crash.
  if (decision.kind === "root_fs_fault") {
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "root_fs_fault",
      reason: "the container's root filesystem went read-only or " +
        "I/O-faulted — relaunching into a fresh container in " +
        `${decision.backoffSeconds}s (${decision.state.consecutiveFailures} ` +
        "consecutive host fault(s); Issue #3179)",
      result: "failed",
      details: {
        phase: decision.phase,
        exitStatus: options.exitStatus,
        consecutiveFailures: decision.state.consecutiveFailures,
        backoffSeconds: decision.backoffSeconds,
      },
    }, { workDir: options.workDir });
  }

  await emitSelfHealEvent({
    module: SELF_HEAL_MODULE,
    action: "restart_backoff",
    reason: `${describeFailurePhase(decision.phase)} failed ` +
      `(${decision.state.consecutiveFailures} consecutive) — retrying in ` +
      `${decision.backoffSeconds}s`,
    result: "ok",
    details: {
      phase: decision.phase,
      exitStatus: options.exitStatus,
      consecutiveFailures: decision.state.consecutiveFailures,
      backoffSeconds: decision.backoffSeconds,
    },
  }, { workDir: options.workDir });

  // Issue #343: an ongoing streak is one incident. The plan decides whether
  // this failure is its first report, a scheduled update, a retry of one the
  // channel refused, or the 51st cycle of something already reported.
  const nowSec = now();
  const plan = await planStreakEscalation(
    previous.escalation,
    decision,
    nowSec,
  );
  if (!plan.send) {
    if (plan.reason === "suppressed_same_streak") {
      // Deliberately no self-heal event: one per cycle here is the same flood
      // in a different log. The `restart_backoff` event above already records
      // every failure of the streak.
      outcome.escalationReason = "suppressed_same_streak";
    }
    return outcome;
  }

  const target = options.repo
    ? { repo: options.repo, issueNumber: options.issueNumber ?? 0 }
    : await resolveInFlightIssue(options.workDir);

  const carried = plan.pending;
  const params = buildContainerEscalationParams({
    phase: decision.phase,
    exitStatus: options.exitStatus,
    consecutiveFailures: decision.state.consecutiveFailures,
    backoffSeconds: decision.backoffSeconds,
    threshold: decision.threshold,
    repo: target?.repo,
    issueNumber: target?.issueNumber,
    logTail: options.logTail,
    ...(options.hostId ? { hostId: options.hostId } : {}),
    ...(capacityLine ? { capacityLine } : {}),
    streakStartedAt: decision.state.streakStartedAt,
    priorEscalations: plan.delivered,
    ...(carried
      ? {
        undelivered: { attempts: carried.attempts, reason: carried.lastReason },
      }
      : {}),
  });

  // The crash channel runs exactly as it always has — a comment on whatever
  // issue was in flight plus `CRASH_WEBHOOK_URL` — and its result is recorded
  // as `crashChannel`. What changed in Issue #2108 is that it no longer
  // decides whether anyone was told when a hook is configured.
  let crashNotified = false;
  let crashReason: string | null = null;
  try {
    const result = await send(options.crashConfig, params);
    if (result.ok) {
      crashNotified = result.value.notified;
      crashReason = result.value.reason ?? null;
    } else {
      crashReason = result.error.message;
    }
  } catch (err) {
    crashReason = err instanceof Error ? err.message : String(err);
  }
  const crashChannel = crashNotified ? "delivered" : (crashReason ?? "unknown");

  // Issue #2108: the host's own `callbacks.host_failure` hook is the
  // escalation channel. The recorder used to file an issue in the worker's
  // own repository when the crash channel had nobody to tell (Issue #556),
  // which published a host's outage to a public repository; nothing here
  // reaches GitHub any more.
  const hookConfig = options.hostFailureHook ?? { kind: "none" as const };
  const carriedAttempts = carried?.attempts ?? 0;
  let hookStatus: HostFailureHookStatus;
  let notified: boolean;
  let reason: string | null;

  if (hookConfig.kind === "hook") {
    const payload: HostFailurePayload = {
      host: options.hostId ?? escalationHostId(),
      condition: "launcher",
      phase: decision.phase,
      consecutiveFailures: decision.state.consecutiveFailures,
      lastExitStatus: options.exitStatus,
      backoffSeconds: decision.backoffSeconds,
      streakStartedAt: new Date(decision.state.streakStartedAt * 1000)
        .toISOString(),
      delivery: {
        kind: plan.kind === "crossing" ? "first" : "repeat",
        count: plan.delivered + 1,
      },
      attempt: carriedAttempts + 1,
      // The launcher's own 40-line tail, redacted before it leaves this
      // process: a hook is an operator's channel, not a trusted vault.
      ...(options.logTail ? { logTail: redactSecrets(options.logTail) } : {}),
    };
    const invoke = options.invokeHook ?? invokeConfiguredHostFailureHook;
    let fault: string | null = null;
    try {
      const invocation = await invoke(payload, {
        path: hookConfig.path,
        timeoutSeconds: hookConfig.timeoutSeconds,
      });
      hookStatus = invocation.status;
    } catch (err) {
      // `invokeHostFailureHook` never throws, so this is an injected seam
      // misbehaving — recorded as the delivery failure it is, never as a
      // silent success.
      hookStatus = "spawn_failed";
      fault = err instanceof Error ? err.message : String(err);
    }
    // The hook's status alone decides whether anyone was told.
    notified = hookStatus === "ok";
    reason = notified
      ? null
      : `hook_${hookStatus}${fault === null ? "" : `: ${fault}`}`;
  } else {
    // No hook to ask: the crash channel's own bookkeeping stands, and the
    // event below records locally that nobody could be asked.
    hookStatus = hookConfig.kind === "invalid"
      ? "config_invalid"
      : "no_hook_configured";
    notified = crashNotified;
    reason = notified ? null : crashReason;
  }

  // `no_channel` with no hook is terminal: there is nothing left to try, so
  // retrying it five times per streak would only burn cycles. The re-notify
  // schedule still governs, so an unconfigured host keeps its own record.
  const nothingLeftToTry = hookConfig.kind !== "hook" && !notified &&
    reason === "no_channel";

  // A delivery that did not land is queued, not dropped: the next cycle
  // retries it and the report that finally lands names what was lost.
  const pending: PendingEscalation | null = notified || nothingLeftToTry
    ? null
    : {
      attempts: carriedAttempts + 1,
      lastReason: reason ?? "unknown",
      firstAttemptedAt: carried?.firstAttemptedAt ?? nowSec,
      reported: carried?.reported ?? false,
    };
  const escalation: StreakEscalationState = {
    phase: decision.phase,
    streakStartedAt: decision.state.streakStartedAt,
    delivered: plan.delivered + (notified ? 1 : 0),
    lastNotifiedAt: notified
      ? nowSec
      : (plan.kind === "crossing"
        ? 0
        : previous.escalation?.lastNotifiedAt ?? 0),
    lastAttemptAt: nowSec,
    pending,
  };

  outcome.escalated = notified;
  outcome.escalationReason = notified ? null : reason;
  outcome.escalationsDelivered = escalation.delivered;
  outcome.escalationPendingAttempts = pending?.attempts ?? 0;

  // Every attempt is recorded, whatever the hook said — including the host
  // that has no hook at all, whose only record this is.
  const channel = hookConfig.kind === "hook"
    ? "callbacks.host_failure"
    : "the crash channel";
  await emitSelfHealEvent({
    module: SELF_HEAL_MODULE,
    action: "escalated",
    reason: notified
      ? (plan.kind === "crossing"
        ? `reported the ${decision.phase} failure through ${channel} after ` +
          `${decision.state.consecutiveFailures} consecutive failures`
        : `updated the ${decision.phase} report through ${channel} (update ` +
          `${escalation.delivered}) at ` +
          `${decision.state.consecutiveFailures} consecutive failures`)
      : nothingLeftToTry
      ? `no channel for the ${decision.phase} failure (${hookStatus}, crash ` +
        `channel ${crashChannel}) — recorded here and re-notified on the ` +
        "streak's own schedule"
      : `escalation for ${decision.phase} not sent (${reason ?? "unknown"}) ` +
        `— queued for retry (attempt ${pending?.attempts ?? 0} of ` +
        `${ESCALATION_MAX_ATTEMPTS})`,
    result: notified ? "ok" : "skipped",
    details: {
      phase: decision.phase,
      consecutiveFailures: decision.state.consecutiveFailures,
      threshold: decision.threshold,
      hookStatus,
      // Fail loud: a malformed `callbacks` block is never repaired here, so
      // the message an operator needs is carried rather than swallowed.
      ...(hookConfig.kind === "invalid" ? { hookError: hookConfig.error } : {}),
      crashChannel,
      reason,
      streakStartedAt: escalation.streakStartedAt,
      escalationKind: plan.kind,
      delivered: escalation.delivered,
      pendingAttempts: pending?.attempts ?? 0,
    },
  }, { workDir: options.workDir });

  // Attempts exhausted and still nobody has been told. Record it once as a
  // failure so the health report carries the outage the channel swallowed.
  if (
    pending && pending.attempts >= ESCALATION_MAX_ATTEMPTS && !pending.reported
  ) {
    pending.reported = true;
    await emitSelfHealEvent({
      module: SELF_HEAL_MODULE,
      action: "escalation_lost",
      reason: `${decision.phase} escalation undeliverable after ` +
        `${pending.attempts} attempts (${pending.lastReason}) — the operator ` +
        "has not been told about this outage",
      result: "failed",
      details: {
        phase: decision.phase,
        streakStartedAt: escalation.streakStartedAt,
        attempts: pending.attempts,
        reason: pending.lastReason,
        consecutiveFailures: decision.state.consecutiveFailures,
      },
    }, { workDir: options.workDir });
  }

  // Persist the escalation bookkeeping now the outcome of the attempt is
  // known — without it the dedup has no memory and the flood returns.
  decision.state.escalation = escalation;
  const escalationPersisted = await persistContainerRestartState(
    options.workDir,
    decision.state,
  );
  if (!escalationPersisted.ok) {
    (options.warn ?? console.error)(
      `[container-restart] ${escalationPersisted.error.message}`,
    );
  }

  return outcome;
}
