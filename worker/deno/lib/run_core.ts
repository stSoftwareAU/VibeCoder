/**
 * Main event loop with priority dispatch and signal handling.
 *
 * Owns the priority-dispatch main loop in type-safe Deno TypeScript:
 * initialisation, the priority dispatch loop, rate limiting, circuit breaker
 * integration, and graceful shutdown. Invoked as the Deno `run-core` command.
 *
 * This is the main loop only. The surrounding orchestration — PID guard, the
 * bootstrap prelude, startup housekeeping, and exit cleanup — lives in the Deno
 * worker driver (worker/deno/lib/run_worker.ts), which calls this loop last.
 * Issue #3504 deleted the bash `worker/run_core.sh` conductor that previously
 * sequenced these steps and delegated the main loop here via
 * `deno_run_command "run-core"` (Issue #1124).
 *
 * Issue #968: Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import { withPhaseProgress } from "./phase_progress.ts";
import { configuredProviderFallbackPolicy } from "./provider_fallback_policy.ts";
import {
  type DeferredSweep,
  settleDeferredSweeps,
  startDeferredSweep,
  type SweepTimer,
} from "./deferred_startup_sweep.ts";
import {
  type AgentProviderSelector,
  selectAgentProvider,
  setConfiguredAgentProviderId,
  setRunProviderOverride,
} from "./agent_provider.ts";
import {
  anyPhaseRoutesToFableTier,
  type FableRoutingProvider,
} from "./fable_routing.ts";
import {
  classifyProviderBilling,
  type ProviderBillingEvidence,
} from "./provider_billing.ts";
import type { CooldownFailureKind } from "./cooldown_state.ts";
import {
  advanceLaneRotation,
  readLaneRotation,
  rotate,
} from "./lane_rotation.ts";
import { OPERATIONAL_DEFAULTS } from "./config_defaults.ts";
import type { FableAvailability } from "./health_check_cache.ts";
import type { RefreshOutcome } from "./trust_snapshot.ts";
import {
  formatCounterSummary,
  resetCounters,
} from "./fault_tolerance_counters.ts";
import {
  formatGhCallsByPrioritySummary,
  formatGhCallShapesSummary,
  formatGhCallSummary,
  formatGraphQLSummary,
  resetGhCallMetrics,
  withPriorityContext,
} from "./gh_call_metrics.ts";
import {
  MAINTENANCE_LANE_SLOT_ID,
  type MaintenanceLaneBroker,
  runInMaintenanceLane,
} from "./maintenance_lane.ts";
import {
  formatCycleTimingsSummary,
  recordStepDuration,
  startCycleTimings,
} from "./cycle_timings.ts";
import {
  beginBusy,
  endBusy,
  type FleetIdleReason,
  type FleetTelemetrySnapshot,
  formatFleetSummary,
  getFleetTelemetry,
  recordBlockedSeconds,
  recordClaim as recordFleetClaim,
  recordCycleIdle,
  recordOutcome as recordFleetOutcome,
  startFleetCycle,
  startFleetTelemetry,
} from "./fleet_telemetry.ts";
import type { HeartbeatLiveKey } from "./heartbeat.ts";
import { formatInFlightHold, InFlightRepoRegistry } from "./in_flight_repos.ts";
import {
  awaitGuestMemoryForClaim,
  GUEST_MEMORY_CLAIM_WAIT_MS,
  GUEST_MEMORY_LOW_MARKER,
  type GuestMemoryClaimStatus,
  type GuestMemoryClaimVerdict,
} from "./guest_memory_claim_gate.ts";
import {
  BlankStreamLockRegistry,
  type BlankStreamRef,
  formatBlankStreamBusy,
} from "./stream_lock.ts";
import type { InFlightClaim } from "./work_stream.ts";
import type {
  ProcessedIssueReason,
  ProcessedIssueRegistry,
} from "./processed_issue_registry.ts";
import type { SlotCeiling } from "./slot_governor.ts";
import {
  formatSlotUtilisationSummary,
  getIdleSlotCapacity,
  IdleFilerLatch,
  noteSlotActivity,
  noteSlotRetired,
  recordBlockedSlotSeconds,
  recordSlotBlockedStop,
  startSlotIdleAccounting,
} from "./slot_idle_accounting.ts";
import {
  createIdleDisagreementTracker,
  formatIdleDisagreementFragment,
  IDLE_CYCLE_OBSERVER_ID,
  type IdleDisagreementTracker,
} from "./idle_disagreement_streak.ts";
import {
  deriveRunOutcome,
  describeRunOutcome,
  type RunOutcome,
} from "./run_outcome.ts";
import {
  createRunOverheadClock,
  type RunOverheadClock,
} from "./run_overhead.ts";
import {
  DEFAULT_RUN_FINISH_SECONDS,
  DEFAULT_RUN_TARGET_SECONDS,
  describeRunTimeline,
  finishDeadlineBounds,
  finishSessionReserveSeconds,
  pastRunTarget,
  resolveRunTimeline,
  setRunTimeline,
} from "./run_timeline.ts";
import type { CodegraphContextResult } from "./codegraph_context.ts";
import type { RtkOutputResult } from "./rtk_output.ts";
import type { TokenEconomizerRunStats } from "./token_economizer_run_stats.ts";
import type {
  CallbackGraftContext,
  CallbackRunTelemetry,
  CycleEndReason,
  CycleFleetSummary,
  TelemetryAbsentReason,
  TerminalIssueRun,
  TerminalScanCycle,
} from "./run_callbacks.ts";
import { IssueCallbackGuard } from "./issue_callback_guard.ts";
import {
  formatSlotPrefix,
  renderSlotStatus,
  runInSlotContext,
} from "./slot_context.ts";
import {
  createWriteRepoAllowlistContext,
  withWriteRepoAllowlistContext,
} from "./write_repo_allowlist.ts";
import {
  createClaimedIssueGuardContext,
  withClaimedIssueGuardContext,
} from "./claimed_issue_guard.ts";
import {
  getInaccessibleRepos,
  logRepoAccessOnce,
} from "./monitored_repo_access.ts";
import {
  anchorClaimCapToFinish,
  belowClaimRunwayFloor,
  type ClaimHardCap,
  claimRunwayBoundPhrase,
  type ClaimRunwayFloor,
  hardCapRunwaySeconds,
  resolveClaimRunwayFloor,
} from "./claim_runway.ts";
import {
  decideAdaptiveClaim,
  type IssueClaimEvidence,
  issueClaimKey,
} from "./claim_runway_evidence.ts";
import {
  ADAPTIVE_FLOOR_STARVATION_LIMIT,
  formatAdaptiveFloorStarvation,
} from "./adaptive_floor_starvation.ts";
import {
  type DiagnosticSummary,
  formatScanOutcome,
} from "./issue_finder_logger.ts";
import { formatRateLimitReset } from "./rate_limit_signal.ts";
import {
  clearPrimaryQuotaLatch,
  isPrimaryRateLimitMessage,
} from "./primary_quota_latch.ts";
import { waitUntilRateLimitReset } from "./rate_limit_wait.ts";
import {
  handlerLandingStep,
  newAgentRunOwner,
  runAsAgentRunOwner,
  runWithWatchdog,
} from "./handler_watchdog.ts";
import {
  decideHandlerExtension,
  type ProgressExtensionPolicy,
} from "./progress_extension.ts";
import { resolveStartPriority, type ScanCursor } from "./scan_cursor.ts";
import {
  formatBuildStamp,
  resolveWorkerBuildInfo,
} from "./worker_build_info.ts";
import {
  formatTransientNetworkHalt,
  isTransientNetworkFailure,
} from "./transient_network_failure.ts";
import { computePacedSleepSeconds, isInReserve } from "./budget_pacing.ts";
import {
  type GraphqlQuotaReading,
  graphqlSpendBetween,
} from "./graphql_quota_probe.ts";
import {
  formatRootFilesystemFault,
  type RootFilesystemFault,
} from "./root_filesystem_fault.ts";
import { logAt } from "./log_sink.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Configuration for the main worker loop. */
export interface RunCoreConfig {
  /**
   * Total duration to run before planned shutdown (seconds, default: 3600).
   * This is the run's *target* deadline; the run timeline (Issue #4242)
   * derives the target instant from it.
   */
  runDurationSeconds: number;
  /**
   * The run's *finish* deadline (seconds from start, default: 7200 —
   * `DEFAULT_RUN_FINISH_SECONDS`). Published by the run timeline
   * (Issue #4242). Agent sessions, extension grants, the claim floor and
   * the drain read it (Issues #4244, #4245, #4246).
   */
  runFinishSeconds: number;
  /**
   * The agent subprocess's kill-after grace (seconds, default:
   * `OPERATIONAL_DEFAULTS.claudeKillAfter`). Feeds the run timeline's
   * hard-kill fallback (Issue #4242) so the logged kill pair matches what
   * the agent launch actually uses.
   */
  claudeKillAfterSeconds: number;
  /** Base sleep interval between scan cycles (seconds, default: 300). */
  sleepInterval: number;
  /**
   * Concurrent-issue slot count (Issue #4174; default 1). Made available and
   * validated here; `runIssueScanLoop` does not yet consume it — the pool is
   * a sub-issue of #4168.
   */
  maxConcurrentIssues: number;
  /** Whether periodic PR maintenance runs on this host. */
  prScanningEnabled?: boolean;
  /** Maximum consecutive failures before exit (default: 10). */
  maxConsecutiveFailures: number;
  /** Rate limit backoff duration (seconds, default: 300). */
  rateLimitBackoff: number;
  /**
   * Ordered provider alternatives the health gate probes when the active
   * provider is usage/rate limited (Issue #2055; default: [] — pinned).
   * Copied from the loaded `.config.json` `agent_provider_fallback`, which
   * config load already validated against the enabled set.
   */
  agentProviderFallback: string[];
  /** Drain the held Claude token to zero (Issue #2474); default true. */
  claudeWeekPaceDrain: boolean;
  /**
   * Per-handler hard watchdog timeout (seconds, default: 600 — Issue #2473).
   *
   * Each Priority 1.x handler's `execute()` is bounded by this timeout so a
   * hung `gh`/network call cannot freeze the whole dispatch loop. On timeout
   * the loop logs a `[watchdog]` line and proceeds to the next priority. A
   * value `<= 0` disables the watchdog. Kept conservative so it never trips a
   * legitimately slow handler nor interferes with the rate-limit pause/resume.
   */
  handlerTimeoutSeconds: number;
  /**
   * Per-handler soft watchdog threshold (seconds, default: 120 — Issue #2473).
   *
   * A handler that returns but took at least this long emits a `[watchdog]`
   * soft-warning so slow handlers stay visible in logs. A value `<= 0`
   * disables soft warnings.
   */
  handlerSoftTimeoutSeconds: number;
  /**
   * The planning agent's own wall-clock timeout (seconds, default 1800 —
   * mirrors `WorkerConfig.planningTimeout`).
   *
   * Read only to size Planning Mode's watchdog floor (Issue #62): the handler
   * budget must never be smaller than the agent timeout it wraps plus
   * `PLANNING_TAIL_SECONDS` for the post-publish gate and self-repair.
   */
  planningTimeoutSeconds: number;
  /**
   * The progress-extension policy the handler watchdog re-arms on (Issue
   * #2720) — the same `progress_extension_*` settings the issue path uses.
   * Optional: absent, a handler is abandoned at its first hard timeout.
   */
  handlerProgressExtension?: ProgressExtensionPolicy;
  /**
   * Directory the worker clones repositories into — the work volume root
   * (Issue #966).
   *
   * The lane-rotation cursor and the idle-disagreement streak live beside the
   * other worker state on the volume, so the loop needs the work directory.
   * It used to read `WORK_DIR` at the point of use; the resolved value now
   * arrives here from `createProductionRunCoreDeps`, which already has it,
   * and this field is the only place the loop looks (Issue #1177 — see
   * {@link resolveRunStateWorkDir}). A caller that names none keeps that
   * state in memory.
   */
  workDir?: string;
  /**
   * Whether runs join their stream's shared conversation (Issue #2335;
   * mirrors `WorkerConfig.enableSessionResume`).
   *
   * The pool's host-local blank-stream lock exists to keep two slots out of
   * one conversation, so with resume off there is no conversation to protect
   * and no lock is taken.
   */
  enableSessionResume: boolean;
}

/** Result of a single priority handler execution. */
export interface PriorityHandlerResult {
  /** Whether an item was found and processed. */
  processed: boolean;
  /** Whether a rate limit was detected. */
  rateLimited?: boolean;
}

/** What the dispatcher tells a handler about its own watchdog bound (#58). */
export interface HandlerExecuteOptions {
  /**
   * Epoch-millisecond instant at which the watchdog will abandon this handler.
   * A handler doing bounded post-work (e.g. the Failure-Detection self-repair)
   * uses it to stop cleanly rather than be killed mid-way. Optional: a handler
   * that ignores it behaves exactly as before.
   */
  deadlineEpochMs: number;
}

/** A single entry in the priority dispatch table. */
export interface PriorityHandler {
  /** Numeric priority (lower = higher priority). */
  priority: number;
  /** Human-readable name for logging. */
  name: string;
  /** Execute this priority level's work. */
  execute: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult | void>>;
  /**
   * The handler may spawn a coding agent (Issue #4369). Its watchdog is
   * bounded by the cycle deadline rather than the flat handler timeout — an
   * agent run legitimately takes 10–60 min — and an abandonment terminates
   * the agent instead of leaving it running detached.
   */
  agentBacked?: boolean;
  /**
   * Lower bound in milliseconds for this handler's watchdog budget (Issue
   * #62), for an agent-backed handler that keeps working after its agent
   * returns. Built with `agentHandlerFloorMs()` from the wrapped agent's own
   * timeout plus the handler's post-agent tail allowance, so the budget can
   * never be smaller than the agent timeout it contains — even when the cycle
   * has no time left. Undefined for a handler with no post-agent tail, which
   * keeps the Issue #4369 cycle-deadline bound unchanged.
   */
  agentFloorMs?: number;
  /**
   * Run this handler in the **maintenance lane**, concurrently with the
   * Priority-2 issue-scan pool, rather than serially ahead of it (Issue
   * #213). A CI fix with a 30-minute agent budget used to hold every issue
   * slot idle for half the cycle; in the lane it competes for wall-clock
   * with issue work instead of pre-empting it.
   *
   * Only for handlers whose wiring takes an `acquireMaintenanceRepoLease()`
   * before it touches `${WORK_DIR}/<repo>` — without the lease a pass and a
   * slot can write the same working tree. Handlers without the flag keep
   * running serially, exactly as before, and so does every handler when the
   * pool is off (`max_concurrent_issues: 1`).
   */
  maintenanceLane?: boolean;
  /**
   * The handler claims an issue and starts an agent on it, so the dispatch
   * loop checks guest memory first, as the issue scan does before each of its
   * claims (Issue #6162). Never for a pass that works on a pull request. Only
   * for a pass in the serial ladder: the maintenance lane does not check.
   */
  claimsIssue?: boolean;
  /**
   * Skip this handler for the cycle while the host disk is low and reclaim
   * did not heal it (Issue #2889). Set only on the shared-clone ref sweep:
   * a ref write interrupted by low disk is what it exists to repair. Every
   * other pass keeps running under low disk, because those are what land
   * the PRs already open (Issue #226).
   */
  pausesOnHostDiskLow?: boolean;
  /**
   * `deferrable` marks a **fixed-cost maintenance sweep** the cycle skips
   * while the GraphQL budget is inside its reserve (Issue #2449). These
   * sweeps spend their calls whether or not there is work for them, so once
   * `inReserve` is set (`computePacedSleepSeconds`, Issue #2447) a longer
   * sleep alone is not enough — what is left of the window goes to issue work
   * instead, and the sweep runs a cycle later.
   *
   * Only for a sweep whose work is genuinely deferrable by a cycle. Never for
   * a handler that services in-flight work (issue scanning, PR feedback, CI
   * fixes, auto-merge), and never for a handler that spends no GraphQL
   * budget.
   */
  budgetTier?: "deferrable";
}

/** What one dispatched priority handler did. */
type PriorityDispatchOutcome =
  /** Ran to completion (or was abandoned by the watchdog). */
  | { kind: "completed" }
  /** The handler reported a rate limit: stop dispatching this cycle. */
  | { kind: "rate-limited" }
  /** A primary rate limit was thrown: the caller owns the pause. */
  | { kind: "rate-limit-error"; error: Error };

/** Discovered issue for processing. */
export interface DiscoveredIssue {
  repo: string;
  issueNumber: number;
  issueTitle: string;
  milestoneTitle: string;
  /**
   * Small related issues the scan offered to work in this issue's PR (Issue
   * #6281). Set only when bundling is switched on; the run vets and claims
   * each before using it.
   */
  bundleCompanions?: readonly number[];
}

/** Result of the main loop execution. */
export interface RunCoreResult {
  /** Whether the loop exited due to planned shutdown (duration expired). */
  plannedShutdown: boolean;
  /** Whether the loop was skipped due to PID lock. */
  skippedDueToPidLock: boolean;
  /** Whether the loop exited due to consecutive failures. */
  exitedOnFailures: boolean;
  /** Number of issues processed during the run. */
  issuesProcessed: number;
  /** Total duration in seconds. */
  durationSeconds: number;
  /** Human-readable reason for exit. */
  exitReason: string;
  /**
   * Issue #342: whether the loop stopped because the host is out of quota and
   * the wait would outlast this run. A scheduled pause, not a failure — the
   * supervisor re-probes at a fixed cadence instead of backing off.
   */
  quotaPaused: boolean;
  /**
   * When the usage window the pause was waiting on reopens, in epoch
   * milliseconds. Only set alongside `quotaPaused` (Issue #342).
   */
  quotaResetEpochMs?: number;
  /**
   * Issue #5973: the pool credential the run held and found spent, when it
   * ended so the host launcher selects another, with when its window reopens
   * in epoch milliseconds. Only set alongside `quotaPaused`.
   */
  spentCredential?: { label: string; resetEpochMs: number };
  /**
   * Issue #3179: the container's root filesystem (its scratch or a state
   * volume) stopped being writable, so the run ended at the top of the cycle
   * for the launcher to start a fresh container. A host fault — never an
   * issue or provider failure. Absent on every other exit.
   */
  rootFilesystemFault?: RootFilesystemFault;
  /**
   * Issue #2602: whether the most recent health checks (Claude + GitHub auth)
   * passed. Reported on the loop result so the caller can tell a healthy
   * exit from an unhealthy one — a worker that could not authenticate must
   * not be recorded as healthy.
   */
  lastHealthCheckPassed: boolean;
  /**
   * Issue #563: the loop died on an unhandled error rather than finishing.
   *
   * A run that lost its GitHub credentials fourteen minutes in reported
   * `COMPLETED: Run complete: Fatal error: …` and a zero exit status, so the
   * supervisor's backoff, escalation and self-heal — every one of which reads
   * the launcher's exit status — saw a clean run. A crash must be a crash.
   */
  fatalError: boolean;
}

/** Mutable progress tracker for a scan cycle. */
export interface WorkProgressTracker {
  /** Number of issues successfully processed this run. */
  issuesProcessed: number;
  /**
   * Whether the current scan cycle had any success.
   *
   * Set true by either:
   *   - a Priority 1–1.85 handler returning `{ processed: true }`, or
   *   - a successful Priority 2 issue claim via `recordSuccess()`.
   *
   * Retained for callers that still need the broad "did anything happen"
   * signal. The idle-task filer gate (Issue #2048) uses the narrower
   * `foundClaimableIssue` flag instead.
   */
  scanHadSuccess: boolean;
  /**
   * Whether the current scan cycle found and processed a claimable issue
   * via the Priority 2 scan path (Issue #2048).
   *
   * Set true only from `recordSuccess()` — i.e. only when Priority 2
   * claimed and successfully processed an issue. Priority 1–1.85
   * handlers do **not** flip this flag, because their work (PR
   * feedback, planning, milestone bookkeeping, refinement, etc.) is
   * orthogonal to "is there a claimable issue this cycle".
   *
   * The idle-task filer gate uses this flag so a busy Priority 1
   * handler in one repo does not suppress idle-task filing when the
   * Priority 2 scan came up empty across every monitored repo.
   */
  foundClaimableIssue: boolean;
  /**
   * Repos the Priority 2 scan claimed an issue from this cycle (Issue #460).
   *
   * Distinct from {@link WorkProgressTracker.foundClaimableIssue}, which
   * flips only on *success*. GRQ#4465 was filed against a repo the scan had
   * claimed from and worked for thirteen minutes — the run then timed out at
   * the cycle deadline, so no success was recorded and the idle-inversion
   * streak counted the repo as one the scan "keeps refusing". A claim that
   * later fails is still not a refusal.
   */
  claimedRepos: Set<string>;
  /** Startup and shutdown time for the run (Issue #6206). */
  overhead?: RunOverheadClock;
  /**
   * Issues the scan returned this cycle (Issue #1955). Distinct from
   * {@link WorkProgressTracker.claimedRepos}: a skip still scanned.
   */
  issuesScanned: number;
  /**
   * `processIssue` calls this cycle (Issue #1955) — claims the worker
   * attempted, whether or not they were taken.
   */
  claimsAttempted: number;
  /** Record a successful issue processing. */
  recordSuccess: () => void;
  /** Record that the scan claimed an issue from `repo` this cycle (#460). */
  recordClaim: (repo: string) => void;
  /** Record that the scan returned an issue this cycle (Issue #1955). */
  recordIssueSeen: () => void;
  /** Record that `processIssue` was invoked this cycle (Issue #1955). */
  recordClaimAttempt: () => void;
  /** Reset scan-level progress tracking for a new cycle. */
  resetScanProgress: () => void;
}

/** Options for one auto-merge sweep (Issue #1136). */
export interface EnsureAutoMergeOptions {
  /**
   * Bypass the iteration-scoped open-PR cache and list live.
   *
   * The priority 1.65 sweep populates `prs_${author}` before the issue scan
   * runs. A second sweep in the same cycle that read that cache would be
   * served the pre-scan list — precisely the list with the cycle's own new
   * PRs missing — and would attempt nothing.
   */
  refreshOpenPrs?: boolean;
  /**
   * With {@link refreshOpenPrs}, the only repos listed live (Issue #2662).
   *
   * The post-scan pass exists for the PRs this cycle raised, and a cycle
   * raises PRs only in the repos it claimed from. Every other repo's open-PR
   * set is what the cross-repo prefetch already holds, so listing each of
   * them live per fleet author cost `repos x authors` GraphQL calls a cycle
   * for no new answer. Absent, every repo is listed live, as before.
   */
  refreshRepos?: readonly string[];
}

/**
 * Whether an auto-merge sweep lists `repo`'s open PRs live rather than from
 * the prefetch-served cache (Issues #1136, #2662).
 *
 * @param opts - The sweep's options.
 * @param repo - Repository in "owner/repo" format.
 */
export function refreshesRepoLive(
  opts: EnsureAutoMergeOptions | undefined,
  repo: string,
): boolean {
  if (opts?.refreshOpenPrs !== true) return false;
  if (opts.refreshRepos === undefined) return true;
  const key = repo.toLowerCase();
  return opts.refreshRepos.some((r) => r.toLowerCase() === key);
}

/**
 * Dependency injection interface for the main event loop.
 *
 * All external operations are injected, enabling testing without
 * real file I/O, network calls, or process management.
 */
/** The dispatcher's warning sink, with the `log` fallback for harnesses that state none. */
function warnOf(
  deps: { log: (m: string) => void; logWarn?: (m: string) => void },
): (message: string) => void {
  return deps.logWarn ?? ((message) => logAt(deps.log, "warn", `${message}`));
}

export interface RunCoreDeps {
  /**
   * Environment reader for the run timeline (Issue #4242) — it reads
   * `VIBE_HARD_KILL_AT_EPOCH`. Absent means no environment is read, so the
   * timeline's hard kill reads as "not set"; the production factory passes
   * the real environment.
   */
  env?: (name: string) => string | undefined;

  // Logging
  log: (message: string) => void;
  logError: (message: string) => void;
  /**
   * A condition that is degraded but continuing, and that someone should
   * act on before it gets worse — the host disk below the floor while the
   * pool drains. Optional so every existing test harness still compiles;
   * absent, it falls back to `log` at warning level. ERROR is kept
   * for what cannot continue (CODING-STANDARDS.md, "Log Levels Are a
   * Promise About What the Reader Must Do").
   */
  logWarn?: (message: string) => void;
  logTiming: (operation: string, durationSeconds: number) => void;
  logWorkerSummary: (issuesProcessed: number, durationSeconds: number) => void;

  // PID management
  checkPidFile: () => Promise<{ canProceed: boolean; message: string }>;
  claimPidFile: () => Promise<void>;
  releasePidFile: () => Promise<void>;

  // Initialisation
  gitResetToOrigin: () => Promise<Result<void>>;
  setupLogging: () => Promise<void>;
  loadAndValidateConfig: () => Promise<Result<RunCoreConfig>>;
  checkDependencies: () => Promise<Result<void>>;
  checkSoftwareUpdates: () => Promise<void>;
  checkDiskSpace: () => Promise<Result<void>>;
  rotateLogFiles: () => Promise<void>;
  cleanupStaleTempFiles: () => Promise<void>;
  recoverStuckIssues: () => Promise<void>;
  /**
   * Stale branch cleanup. Issue #4822: run in the background alongside the
   * main loop, not awaited before it, and always before
   * {@link cleanupMergedBranches}. A rejection is logged and does not stop
   * the merged cleanup.
   */
  cleanupStaleBranches: () => Promise<void>;
  checkFeatureAvailability: () => Promise<void>;

  /**
   * Grace the run gives the background startup cleanups once the main loop
   * has ended, before abandoning them (ms). Absent means the production
   * default (`DEFERRED_SWEEP_GRACE_MS`). Tests only.
   */
  deferredSweepGraceMs?: number;
  /**
   * Timer behind that grace. Absent means the real `setTimeout`. Tests only.
   */
  deferredSweepTimer?: SweepTimer;

  // Health checks
  /**
   * Agent health probe. An unhealthy value carries the probe's `message` so
   * the skip-cycle line can say why (Issue #3180), and `pauseSeconds` when
   * the failure wrote the durable usage signal (Issue #4014 — absent for a
   * classified outage that deliberately writes none).
   */
  checkClaudeHealth: (
    provider?: AgentProviderSelector,
  ) => Promise<
    Result<
      {
        healthy: boolean;
        exitCode?: number;
        message?: string;
        pauseSeconds?: number;
      }
    >
  >;
  /**
   * Fresh (uncached) agent auth re-probe for the mid-cycle auth-outage
   * breaker (Issue #4167). The cycle-start health gate passed, but a
   * credential can die mid-cycle: one outage churned six claims in 16
   * minutes, each a billed Fable-tier run against a dead credential.
   * Optional — when absent the breaker is inert.
   */
  recheckAgentAuth?: () => Promise<{ authFailed: boolean; message?: string }>;
  /**
   * In-place tier adaptation for the health gate (Issue #2059): probe the
   * active provider's same-provider alternatives and re-route this run's
   * designed-default phases onto a healthy one. Absent (or returning
   * `{ adapted: false }`) → the fallback-provider and skip paths stand.
   */
  tryModelAdaptation?: () => Promise<{ adapted: boolean; detail?: string }>;
  /**
   * Switch the run to a preferred-provider credential that still has budget
   * on every window (Issue #2637).
   *
   * The owner's rule is to drain Claude completely before flipping to a
   * fallback provider: one exhausted subscription rotates to the next one in
   * the pool, and `agent_provider_fallback` is consulted only once every
   * credential is spent on its five-hour window or its weekly limit. With
   * `excludeHeld` the credential the run holds (the one just refused) is
   * never chosen. Returns the label switched to, or null when none has
   * budget. Absent → the health gate falls back as before.
   */
  selectPreferredCredential?: (
    options: { excludeHeld: boolean },
  ) => Promise<string | null>;
  /**
   * Another credential of the preferred provider's host pool that this
   * container does not hold but that had budget when the launcher measured
   * it (Issue #5973). The container holds one pool token, so rotation inside
   * it finds nothing; asked only after `selectPreferredCredential` returns
   * null on an exhausted credential. A label ends the run as a quota pause so
   * the host launcher selects that token at the next launch, instead of
   * switching to `agent_provider_fallback`. Absent or null → the fallback
   * probe runs as before.
   */
  relaunchForPreferredCredential?: () => Promise<string | null>;
  /**
   * The label of the preferred provider's pool credential this container
   * holds (Issue #5973). Read when the run ends to relaunch, so the quota
   * pause names the spent label and the host leaves it out of its next
   * selection. Absent or undefined names nothing.
   */
  heldPreferredCredentialLabel?: () => string | undefined;
  /**
   * How a candidate fallback provider is billed (Issue #1923).
   *
   * The health-gate fallback is a provider switch no human authorises at the
   * time it happens, so it must never be silent about moving work off a
   * fixed-price subscription and onto per-token billing. Absent → the shared
   * descriptor-driven classifier. That classifier reads environment presence
   * for most providers, but Codex's declared probe also reads its `auth.json`
   * synchronously — one small file, on a path already taken only after a
   * failed health check, never in the hot loop.
   */
  classifyProviderBilling?: (providerId: string) => ProviderBillingEvidence;
  checkGhAuth: () => Promise<Result<{ valid: boolean }>>;
  /**
   * Fable-availability probe (Issue #3230, parent #3217).
   *
   * Optional and best-effort: populates the `.health_cache_fable` cache
   * alongside the Claude health-check cadence so a later pre-flight reroute
   * (a separate sub-issue) can read a fresh verdict. Fable being unavailable
   * MUST NOT fail the health check or block the worker — this only sets the
   * cache. Returns the verdict; never throws.
   */
  checkFableAvailability?: () => Promise<FableAvailability>;
  /**
   * Resolves the active provider for the Fable-probe routing check
   * (Issue #2586). Defaults to `selectAgentProvider`; a test injects a
   * throwing resolver to prove a resolution fault never aborts the cycle.
   */
  resolveFableRoutingProvider?: () => FableRoutingProvider;

  /**
   * Monitored repos the worker can no longer see (Issue #4038).
   *
   * Optional test seam. When omitted the loop reads the real access-state
   * store (#4036), which is what production uses — so a host wired without
   * this dep still gets the gate.
   */
  getInaccessibleRepos?: () => string[];

  // Priority 1: PR feedback
  findAndProcessPrFeedback: () => Promise<Result<PriorityHandlerResult>>;
  /** Reuse existing repair lanes when a repository is draining (#4942). */
  processCompletionWork?: () => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.5: Spelling checks
  findAndProcessSpellingFailure: () => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.55: CI checks
  findAndProcessCiFailure: () => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.6: Update PR branches
  updateOpenPrBranches: () => Promise<Result<void>>;

  /**
   * Priority 1.61: resolve PRs stuck at `mergeable == CONFLICTING` (Issue #84).
   *
   * Runs straight after the branch updater, which detects the conflict but
   * refuses to side-pick it (Issue #4373), and before the CI nudge, which
   * would otherwise poke a PR no CI can ever run on.
   *
   * Optional — when absent the priority is a no-op, so a host wired without
   * the conflict pass runs every other priority unchanged.
   */
  findAndProcessMergeConflict?: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.62: Nudge stalled CI on Vibe Coder PRs (Issue #2100)
  nudgeStalledCi: () => Promise<Result<void>>;

  /**
   * Priority 0.9: raise the PRs GitHub's secondary (content-creation) rate
   * limit refused mid-run (Issue #1951).
   *
   * The work behind each one is finished, quality-gated and pushed; only the
   * create was refused. Running it ahead of every other pass is deliberate — a
   * PR that does not exist yet cannot have its feedback answered, its branch
   * updated, its CI nudged or its merge enabled — and it costs one REST call,
   * never an agent. Never claims an issue, so it always reports
   * `processed: false`.
   *
   * Optional — when absent the priority is a no-op, so a host wired without
   * the drain runs every other priority unchanged.
   */
  drainDeferredPrs?: () => Promise<Result<void>>;

  /**
   * Whether the PR that reserved `repo` for the maintenance lane is closed or
   * merged — the positive signal that drops the reservation (Issue #2795).
   *
   * Resolves `undefined` when the state is unknown. Optional — when absent a
   * reservation is spent only by its own PR's lease or the TTL.
   */
  isReservingPrClosed?: (
    repo: string,
    pr: number,
  ) => Promise<boolean | undefined>;

  /**
   * Priority 1.63: repair PRs that block `work-on` issues while red or
   * carrying an unanswered authorised comment (Issue #4025) — sync and rerun
   * the owning lane once, then abandon and redo (Issue #2802).
   *
   * Optional — when absent the priority is a no-op, so a host wired
   * without the watchdog still runs every other priority unchanged.
   */
  scanBlockingPrStalls?: () => Promise<Result<void>>;

  /**
   * Priority 1.64: re-sync a PR body whose recorded summary digest no longer
   * matches the summary at the PR head, whoever pushed it (Issue #3760).
   *
   * Optional — when absent the priority is a no-op.
   */
  reconcilePrBodyDigests?: () => Promise<Result<void>>;

  /**
   * Priority 1.65: Auto-merge, and the post-scan pass that repeats it once
   * the issue-scan pool has drained (Issue #1136).
   *
   * The priority runs it with no options — the cached open-PR list is fresh
   * enough that early in the cycle. The post-scan pass sets
   * `refreshOpenPrs`, because the PRs it exists to catch were raised *after*
   * that cache was populated.
   */
  ensureAutoMerge: (opts?: EnsureAutoMergeOptions) => Promise<Result<void>>;

  // Startup branch cleanup (Issue #4822): run in the background alongside the
  // main loop, after cleanupStaleBranches. Not a priority handler. A failed
  // Result is logged; it does not change the run's outcome.
  cleanupMergedBranches: () => Promise<Result<void>>;

  // Priority 1.67: Close issues for merged PRs
  closeIssuesForMergedPrs: () => Promise<Result<void>>;

  // Priority 1.68: Recover assigned with closed PRs
  recoverAssignedWithClosedPr: () => Promise<Result<void>>;

  /**
   * Priority 1.72: Milestone branch sync (Issue #1238).
   *
   * Receives the dispatcher's watchdog deadline (Issue #1778) so the cycle's
   * single conflict-agent rung is only offered while the budget left covers
   * a whole agent run.
   */
  syncMilestoneBranches: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<void>>;

  /**
   * Priority 1.73: hourly sweep of shared clones for broken refs, also run
   * straight after a HOST_DISK_LOW episode ends (Issue #2889). Optional so
   * existing test deps need no change.
   */
  sweepSharedCloneRefs?: () => Promise<Result<void>>;

  // Priority 1.7: Milestone completions
  checkMilestoneCompletions: () => Promise<Result<void>>;

  /**
   * Priority 1.71: milestone-close housekeeping (Issue #2338).
   *
   * A closed milestone's stream is over, so this host drops the worktrees,
   * local branches and stream session it still holds for it. Optional: a
   * deps set that does not wire it leaves the sweep unrun, exactly as before.
   */
  sweepClosedMilestones?: () => Promise<Result<void>>;

  // Priority 1.75: Refinement
  findAndProcessRefinement: () => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.78: Grill-me iterative clarification (Issue #1615, #1619)
  findAndProcessGrillMe: () => Promise<Result<PriorityHandlerResult>>;

  /**
   * Priority 1.79: Quorum plan-off (Issue #4112, parent #4102).
   *
   * Runs **before** planning: Quorum decides what the plan is, then the
   * planning phase splits that plan into sub-issues.
   *
   * Optional — when absent the priority is a no-op, so a host wired without
   * Quorum runs every other priority unchanged.
   */
  findAndProcessQuorum?: () => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.80: Planning mode
  /**
   * Issue #58: receives the dispatcher's watchdog deadline so the planning
   * run's post-publication self-repair can defer work it cannot finish.
   */
  findAndProcessPlanning: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult>>;

  /**
   * Priority 1.81: Failure-Detection repair resume (Issue #60, part of #54).
   *
   * Finishes the outstanding repairs a partially-repaired planning run left
   * behind: re-gates each `needs-failure-detection-repair` parent's native
   * sub-issues, repairs what still offends, and clears the label when the set
   * is empty. Sits immediately after Planning because it consumes the state
   * Planning produces.
   *
   * Optional — when absent the priority is a no-op, so a host wired without
   * the resume pass runs every other priority unchanged.
   */
  resumeFailureDetectionRepairs?: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.85: Question answering
  findAndProcessQuestion: () => Promise<Result<PriorityHandlerResult>>;

  /**
   * Priority 1.86: Custom label prompts (Issue #848, part of #843).
   *
   * Dispatches an issue carrying a configured `custom_label_prompts` label
   * into the generic implementation phase with the operator's prompt file
   * substituted for `prompts/issue/` — a real branch, commits and PR, exactly
   * as `work-on` produces.
   *
   * Optional, and **absent when no mapping is configured**: the priority row
   * is only added to the dispatch table when this dep is wired, so an operator
   * who never opts in gets a byte-identical ladder.
   */
  findAndProcessCustomLabelPrompts?: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult>>;

  /**
   * Priority 1.87: PR-phase custom label prompts (Issue #1011, part of #938).
   *
   * Dispatches an **open PR** carrying a configured `pr`-phase
   * `custom_label_prompts` label: the label is consumed, the PR head branch is
   * checked out, and the operator's prompt runs against it with a full working
   * tree and `gh` — like a PR-feedback run. Each label application dispatches
   * at most one run; the developer re-applies the label to run again.
   *
   * Optional, and **absent when no `pr` mapping is configured**, so an
   * operator who never opts in gets a byte-identical ladder.
   */
  findAndProcessCustomLabelPrPrompts?: (
    opts?: HandlerExecuteOptions,
  ) => Promise<Result<PriorityHandlerResult>>;

  // Priority 1.9: Stale workflow detection (Issue #1240)
  // Issue #1781: caller passes `shouldShutdown` so the rate-limit
  // pause-and-resume loop can abort cleanly on SIGTERM/SIGINT.
  scanStaleWorkflowIssues: (
    opts: { shouldShutdown: () => boolean },
  ) => Promise<Result<void>>;

  // Priority 2: Issue scanning
  /**
   * Find the next claimable issue.
   *
   * `options.excludeRepos` (Issue #4176, narrowed by Issue #1091):
   * repositories leased **wholesale** by the maintenance lane (Issue #213),
   * whose pass may touch any branch of the clone — skipped before any
   * eligibility check runs. A sibling *slot*'s hold is no longer in this
   * set: it occupies one work stream, not a repository.
   *
   * `options.inFlightClaims` (Issue #1091): every issue a slot on this host
   * holds, each with the work stream it occupies. Overlaid on the scan's
   * fetched issue list so the existing `isMilestoneOccupied` check sees a
   * claim the iteration-scoped issue cache has not caught up with. Not a
   * second notion of occupancy — the same check, told the truth.
   *
   * `options.onScanSummary` (Issue #219): invoked with the scan's counts
   * before the result is returned, so a slot that receives `null` can log
   * how many issues were considered and which skip reasons dominated. Not
   * every implementation reports one; a caller must handle its absence.
   */
  findNextIssue: (
    options?: {
      excludeRepos?: ReadonlySet<string>;
      inFlightClaims?: readonly InFlightClaim[];
      /**
       * Issues this cycle has already deferred for the adaptive claim floor
       * (Issue #245), keyed `owner/repo#number`. Skipped so the scan offers
       * the next candidate instead of the same doomed one; the set is
       * cycle-scoped because the runway it was judged against only shrinks.
       */
      excludeIssues?: ReadonlySet<string>;
      onScanSummary?: (summary: DiagnosticSummary) => void;
    },
  ) => Promise<Result<DiscoveredIssue | null>>;
  /**
   * Drop the cached issue list for one repository (Issue #219).
   *
   * Called by a slot that lost the acquire race, so its next scan is not
   * served the same ranking that just lost from the per-cycle cache.
   * Optional: absent means the next scan reuses whatever the cache holds.
   */
  invalidateRepoIssueCache?: (repo: string) => Promise<void>;
  processIssue: (
    issue: DiscoveredIssue,
    /**
     * Epoch-ms deadline of the current cycle (Issue #4254). Passed through
     * to the execute phase so a claim taken late cannot run a full
     * claudeTimeout past the planned shutdown. Optional — the CLI
     * single-issue path omits it.
     */
    cycleDeadlineEpochMs?: number,
    /**
     * Stable id of the lane running this issue (Issue #923) — `s1`, `s2`,
     * or `serial` for the single-stream loop. The issue pipeline works in
     * a git worktree named for it, so two slots in one repository never
     * share a working tree, a Claude session or resume state. Absent (CLI
     * single-issue runs, tests): the shared clone, exactly as before.
     */
    laneId?: string,
  ) => Promise<
    Result<{
      success: boolean;
      skipped?: boolean;
      /**
       * Why the claim path refused this issue (Issue #2404) — the reason key
       * `claim_issue.ts` bailed out on, e.g. `stream_affinity`. Present only on
       * a skip that was a refused claim. The no-work line tallies these: they,
       * not the finder's skips, are what refused an *eligible* issue.
       */
      claimRefusal?: string;
      /**
       * The run never held the claim (Issue #1139) — it stood down because
       * a sibling host holds the issue. There is nothing to release, and
       * releasing anyway would strip the **winner's** assignee and clear its
       * heartbeat marker: the fleet shares one GitHub login, so
       * `--remove-assignee <githubUser>` removes the other host's claim and
       * leaves it running unassigned (the Issue #214 state).
       */
      claimNotHeld?: boolean;
      /**
       * Failure kind (Issue #4304, broadened by Issue #1949): "timeout"
       * marks a run that burned its whole budget and produced nothing,
       * "non_transient" any other failure that is the issue's own rather
       * than transient infrastructure. Both feed the escalating re-claim
       * cooldown. A skip names one only when repeating it cannot help until
       * somebody outside the fleet acts (Issue #5989). Absent on success, on
       * every other skip and on transient failures.
       */
      failureKind?: CooldownFailureKind;
      /**
       * Which phase the run failed at (Issue #855) — `setup`, `execute`,
       * `quality_gate`, … It is the failure class fleet telemetry reports,
       * so "13 failures" says *where*. Absent on success/skip.
       */
      failurePhase?: string;
      /**
       * What the run achieved (Issue #4325, part of #4291) — carried to the
       * claim-release comment. Absent on skip (the run never ran).
       */
      outcome?: RunOutcome;
      /**
       * The workflow this run served (Issue #2100) — the configured
       * implementation label or `idle-task`. Carried into the post-run
       * callback context so an archive can compare implementation runs only.
       */
      mode?: string;
      /**
       * Token and cost telemetry for the post-run callback context
       * (Issue #806). Absent when no agent invocation reported parseable
       * usage.
       */
      telemetry?: CallbackRunTelemetry;
      /**
       * Why telemetry is absent (Issue #1948). Present exactly when
       * `telemetry` is not, on a run that actually ran.
       */
      telemetryAbsentReason?: TelemetryAbsentReason;
      /**
       * What the run's Graft repo-context collection did (Issue #2104, part
       * of #2060) — status, and the figures it reached. Carried into the
       * callback context so a GRQ-23 run is comparable with the rest of the
       * fleet. Absent when the run ended before the collection.
       */
      graftContext?: CallbackGraftContext;
      /**
       * Terminating phase name, when the run ran (Issue #1947).
       */
      phase?: string;
      /**
       * What the run's CodeGraph step produced (Issue #2162, part of
       * #2145) — status, index seconds, node and relationship counts and
       * the `codegraph_explore` queries the agent made. Absent on a run
       * that reported no CodeGraph step at all.
       */
      codegraph?: CodegraphContextResult;
      /**
       * What the run's RTK preparation decided (Issue #2386, part of #2328)
       * — the switch, the status and RTK's own saved-token figure. Absent on
       * a run that reported no RTK preparation at all.
       */
      rtk?: RtkOutputResult;
      /** What TokenEconomizer did and cost in the run (Issue #4958). */
      tokenEconomizer?: TokenEconomizerRunStats;
      /** The agent provider that served the run (Issue #5163). */
      provider?: string;
    }>
  >;

  /**
   * Sweep heartbeat intervals leaked by a previous claim's processor
   * (Issue #3760).
   *
   * Called before each `processIssue` so a leaked interval is stopped —
   * and logged by the production implementation — instead of firing
   * against the next claim's reseeded write-repo allowlist forever
   * (`WRITE_REPO_BLOCKED` … `heartbeat_failure (consecutive: N)`).
   * Optional so existing test fixtures and callers are unaffected.
   */
  sweepLeakedHeartbeats?: () => Promise<void>;
  /**
   * Slot-aware variant (Issue #4178): stop only heartbeats that none of the
   * given live keys owns. The pool calls this instead of
   * `sweepLeakedHeartbeats`, so a sibling slot's healthy heartbeat is never
   * mistaken for a leak. The live set names every hold that owns a
   * heartbeat, the maintenance lane's PRs included (Issue #391).
   */
  sweepLeakedHeartbeatsExcept?: (
    live: ReadonlyArray<HeartbeatLiveKey>,
  ) => Promise<void>;
  /**
   * Host-local registry of repositories held by slots (Issue #4176). The
   * pool creates one when absent; production supplies a shared instance so
   * status rendering and heartbeat sweeps see the same holds.
   */
  inFlightRepos?: InFlightRepoRegistry;
  /**
   * Host-local registry of the blank streams slots hold (Issue #2335). The
   * pool creates one when absent; injecting one lets a caller observe that
   * every terminal path releases its hold.
   */
  blankStreamLocks?: BlankStreamLockRegistry;
  /**
   * Per-run record of issues already finished this run (Issue #181). Every
   * terminal outcome — success, skip, failure — is recorded here, and the
   * production `findNextIssue` excludes what it holds, so a stale cached
   * issue list (600 s TTL) can no longer re-offer an issue this run has
   * already handled or closed. Optional: absent means no exclusion, which is
   * the pre-#181 behaviour.
   */
  processedIssues?: ProcessedIssueRegistry;
  /**
   * Memory-pressure slot ceiling (Issue #4179). Optional: absent means the
   * configured `maxConcurrentIssues` is the effective count.
   */
  slotCeiling?: SlotCeiling;
  /**
   * Terminate every agent subprocess the worker is awaiting and refuse new
   * ones (Issue #4369). Called when a handler is abandoned by the watchdog
   * and when the run ends, so no agent runs detached from the loop or is
   * relaunched after "Run complete". Optional for test deps.
   */
  terminateActiveAgentRuns?: (
    reason: string,
    options?: { keepTerminating?: boolean; owner?: string },
  ) => Promise<void>;

  // Failure tracking
  trackFailure: (key: string) => Promise<void>;
  resetFailures: () => Promise<void>;
  shouldExitOnFailures: () => Promise<boolean>;
  recordIssueCooldown: (
    repo: string,
    issueNumber: number,
    failureKind?: CooldownFailureKind,
  ) => Promise<void>;

  /**
   * Minimum seconds of **hard-cap** runway required before taking another
   * claim (Issues #4304/#425). A claim the supervisor will kill before it
   * can finish setup is doomed on arrival, so it is not taken.
   *
   * Measured against `claimHardCap` below, not against the cycle deadline:
   * since Issue #420 a claim taken late in the cycle keeps its full execute
   * budget, so cycle runway no longer says anything about whether a claim can
   * fit. Optional: absent (or `0`) leaves the floor inert and the cycle
   * deadline alone stops new claims.
   */
  minClaimRunwaySeconds?: number;

  /**
   * The supervisor hard cap this run is bounded by (Issues #421/#425):
   * the absolute ceiling past which no run of this worker survives, and the
   * whole window from the run's start to it.
   *
   * Optional: absent means the run is uncapped (a CLI run, a host with
   * `VIBE_RUN_MAX_SECONDS=0`, tests). Nothing then truncates a claim's
   * execute, so both runway floors are inert — logged once, never silent.
   */
  claimHardCap?: ClaimHardCap;

  /**
   * The configured execute budget (`config.claudeTimeout`). Sizes the
   * adaptive floor an issue with evidence of a long job must clear against
   * the hard-cap runway (Issues #245/#425). Optional: absent disables that
   * floor.
   */
  executeBudgetSeconds?: number;

  /**
   * Claim-time evidence for the adaptive floor (Issue #245): preserved WIP,
   * a prior `timeout` in `execute`, or a long-job size label. Optional —
   * absent means no issue is ever deferred and the plain floor alone
   * decides, exactly as before #245.
   */
  gatherIssueClaimEvidence?: (
    issue: DiscoveredIssue,
  ) => Promise<
    { evidence: IssueClaimEvidence; lookupError?: string; warning?: string }
  >;

  /**
   * Record that the adaptive floor deferred an issue this cycle, and return
   * how many consecutive cycles it has now been deferred (Issue #375). The
   * key is `issueClaimKey(repo, number)`. Optional: absent means the floor
   * defers without a memory, exactly as before #375 — which on a host whose
   * hard cap can never satisfy the floor strands the issue for ever.
   */
  recordAdaptiveFloorDeferral?: (key: string) => Promise<number>;

  /**
   * Forget an issue's deferral streak (Issue #375) — called whenever the
   * adaptive floor stops deferring it, so the next starvation run starts
   * from zero. Optional, and paired with `recordAdaptiveFloorDeferral`.
   */
  clearAdaptiveFloorDeferral?: (key: string) => Promise<void>;

  /**
   * Consecutive deferred cycles after which the adaptive floor yields and the
   * issue is claimed on whatever runway is left (Issue #375). Defaults to
   * {@link ADAPTIVE_FLOOR_STARVATION_LIMIT}; tests override it.
   */
  adaptiveFloorStarvationLimit?: number;

  /**
   * How long a shutdown (SIGTERM / SIGINT) waits for in-flight slots to
   * finish before abandoning them (Issue #4182). Only a SHUTDOWN is
   * bounded — a deadline drain always lets a slot that started before the
   * deadline complete. When the grace elapses, every outstanding claim is
   * released so nothing stays assigned to a dead worker, and the exit
   * cleanup terminates the abandoned agent subprocesses. Default 300 s.
   */
  slotDrainGraceSeconds?: number;

  // Circuit breaker
  circuitBreakerReset: () => Promise<void>;
  circuitBreakerRecordZeroProgress: () => Promise<void>;
  circuitBreakerGetSleepInterval: () => Promise<number>;
  isRateLimitActive: () => Promise<boolean>;

  /**
   * Remaining seconds in the current rate-limit signal, or 0 when the
   * signal is absent / expired. Used by the mid-loop pause-and-resume
   * branch to derive the reset epoch instead of sleeping a fixed
   * backoff (Issue #1780).
   */
  getRateLimitRemainingSeconds: () => Promise<number>;

  /**
   * What the active rate-limit signal says blocked the worker — a GitHub
   * API limit or a model usage/quota limit (Issue #855). Only the shared
   * signal file can tell them apart at the mid-loop pause, and fleet
   * telemetry reports the two separately. Optional: when absent the pause
   * is attributed to GitHub, the signal's long-standing meaning.
   */
  getRateLimitBlockKind?: () => Promise<"github" | "usage">;

  /**
   * Persist the fleet-telemetry sidecar (Issue #855). Best-effort — a
   * failure is logged, never fatal. Optional so test deps can omit it.
   */
  writeFleetTelemetrySummary?: () => Promise<void>;

  /**
   * Fetch the current GitHub rate-limit reset epoch (Unix seconds) via
   * the free `gh api rate_limit` endpoint. Used by the pre-flight and
   * outer-catch pause-and-resume paths (Issue #1780).
   */
  getRateLimitReset: () => Promise<number>;

  // Pre-flight GitHub rate-limit gate (free call; runs once at worker start
  // to prevent doomed respawn cycles when the primary quota is exhausted).
  preflightGitHubRateLimit: () => Promise<{
    rateLimited: boolean;
    remainingSeconds: number;
    message: string;
  }>;

  /**
   * One `graphql-quota:` line from the free GraphQL probe — the account's
   * true spend, window and reset, as GitHub counts it — for the per-cycle
   * telemetry (Issue #1456). Optional; resolves `null` when the probe could
   * not run.
   */
  describeGraphqlQuota?: () => Promise<string | null>;
  /**
   * The account's GraphQL quota as GitHub counts it (Issue #1888): the free
   * probe's `limit`/`remaining`/`reset`, or null when it cannot be read. The
   * mid-cycle rate-limit catch asks it before pausing, so a latch set on a
   * window boundary cannot idle the run for an hour with a full quota.
   */
  readGraphqlQuota?: () => Promise<
    { limit: number; remaining: number; reset: number } | null
  >;

  // Repo failure tracking
  // Issue #2793: these perform read-modify-write file I/O, so they return
  // promises that the loop awaits — preventing a lost-update race between
  // overlapping unsynchronised writes and surfacing any write failure.
  resetRepoFailures: () => Promise<void>;
  recordRepoFailure: (repo: string, issueNumber?: number) => Promise<void>;
  recordRepoSuccess: (repo: string) => Promise<void>;

  /**
   * The durable per-repository fast-failure state, for the cycle summary
   * (Issue #1950) — `repo X: 5 fast failures, backed off until …`. Returns
   * null when no repository has a live fast failure, so a healthy fleet
   * adds no line. Optional: test deps omit it.
   */
  describeRepoFastFailures?: () => Promise<string | null>;

  // Crash handling
  sendCrashNotification: (details: string) => Promise<void>;
  clearHeartbeat: () => Promise<void>;
  cleanupInProgressIssue: () => Promise<void>;

  /**
   * Release the worker's claim on a specific issue (Issue #2670): unassign
   * the worker AND clear the heartbeat/marker. Every scan-loop release path
   * (success, failure, skip-after-claim) calls this so a released issue is
   * never left assigned — clearing the heartbeat alone left the issue
   * permanently assigned and blocked all future pickup (incident #2648).
   *
   * Best-effort and idempotent: a double-unassign is harmless. Optional so
   * existing test deps can omit it; when omitted the loop falls back to
   * `clearHeartbeat()` (the previous, marker-only behaviour).
   */
  releaseClaim?: (
    repo: string,
    issueNumber: number,
    outcome?: RunOutcome,
  ) => Promise<void>;

  /**
   * Run the operator's post-run callbacks for one terminal issue run
   * (Issue #806, parent #796).
   *
   * Called once per claim that actually ran, after the claim is released:
   * `success` or `failure`, then `always`. Never called for a skip (the run
   * never ran). Must never throw and must never alter the run's outcome —
   * the production wiring hands this to `invokeRunCallbacks`, which reports
   * a hook fault rather than propagating it.
   *
   * Optional: absent — or configured with no hooks — means no callbacks,
   * which is the behaviour of every configuration that predates the contract.
   */
  runIssueCallbacks?: (run: TerminalIssueRun) => Promise<void>;

  /**
   * Run the operator's per-cycle heartbeat callback (Issue #1955).
   *
   * Called once at the end of every scan cycle that reached the loop,
   * including cycles that claimed nothing. A launcher that never enters
   * the loop never calls this, so an archive can tell idle from dead.
   * Must never throw.
   *
   * Optional: absent — or configured without `callbacks.cycle` — is a no-op.
   */
  runCycleCallback?: (cycle: TerminalScanCycle) => Promise<void>;

  /** Latest automatic-routing evidence; omitted when not using auto mode. */
  providerAvailability?: () =>
    | `candidate:${string}`
    | "unavailable"
    | undefined;

  /**
   * Report the hard-kill evidence files the launcher watchdog left behind
   * (Issue #4254). Runs once per process, inside the first scan cycle and
   * after that cycle's fleet snapshot, so a kill it counts lands in that
   * cycle's `fleetSummary.failures`. Must never throw; a throw is logged and
   * the loop continues.
   *
   * Optional: absent is a no-op.
   */
  reportHardKills?: () => Promise<void>;

  // Status
  setStatusIdle: () => Promise<void>;
  setStatusWorking: (details: string) => Promise<void>;
  setStatusSuccess: () => Promise<void>;
  setStatusFailure: () => Promise<void>;
  resetWindowTitle: () => void;

  // Signal handling
  addSignalListener: (signal: string, handler: () => void) => void;
  removeSignalListener: (signal: string, handler: () => void) => void;

  // Fault tolerance observability (Issue #1173)
  writeFaultToleranceSummary: () => Promise<void>;

  /**
   * Check the daily model-spend ceiling (Issue #3648).
   *
   * Called at the top of every priority-loop iteration, before any further
   * billed work is claimed. Returning `exceeded: true` stops the cycle with a
   * `[SPEND_CEILING]` error line. Optional so test deps and deployments
   * without a configured ceiling can omit it; production wires it to
   * `checkDailySpendCeiling`.
   */
  checkSpendCeiling?: () => Promise<{ exceeded: boolean; message?: string }>;
  /**
   * Host free-disk status (Issue #226). Consulted before every claim, next
   * to the spend ceiling: a `low` reading drains the pool / stops the
   * serial loop claiming, so a host short of disk finishes what it is
   * running and starts nothing new. Optional so test deps and native
   * deployments without the launcher baseline can omit it.
   */
  checkHostDisk?: () => Promise<
    { level: "ok" | "low" | "unknown"; detail: string }
  >;
  /**
   * Guest memory status (Issue #6162). Consulted before every claim in the
   * serial loop and in each slot, and before each
   * {@link PriorityHandler.claimsIssue} pass; a `low` reading that does not
   * recover ends the run. Optional so test deps can omit it.
   */
  checkGuestMemory?: () => Promise<GuestMemoryClaimStatus>;
  /** Names what holds the guest's memory, for the low-memory warning. */
  describeGuestMemoryHolders?: () => Promise<string>;
  /**
   * Reclaim disposable work-volume space (Issue #242). Called once per
   * cycle when {@link RunCoreDeps.checkHostDisk} reports `low`, *before*
   * the cycle stops claiming: the work root's second tier — the sibling
   * data clones a gate pulled in as `../<name>` — is removed largest
   * first, so a host merely short of room heals itself instead of idling
   * for a cycle. `healed` is the post-reclaim disk reading: true only when
   * the host is no longer `low`. Optional; production wires it to the
   * two-tier reclaim.
   *
   * Issue #384: `bytesReclaimed` counts bytes deleted **inside the guest**.
   * On a containerised host those blocks stay allocated to the thin
   * volume image, so the host figure does not move and `healed` stays
   * false — `detail` names that condition and the remedy rather than
   * reading as a cleanup that failed.
   */
  reclaimDiskSpace?: () => Promise<
    { bytesReclaimed: number; detail: string; healed: boolean }
  >;
  /**
   * Work-volume I/O fault (Issue #229): set once a git call surfaced a
   * filesystem-level error ("Structure needs cleaning", EIO, read-only).
   * Consulted next to the host-disk status: a faulted volume claims
   * nothing new; the launcher repairs or recreates it next launch.
   */
  checkWorkVolumeFault?: () => { faulted: boolean; detail: string };
  /**
   * Container root-filesystem probe (Issue #3179), run at the top of every
   * cycle: `/tmp`, `/var/tmp`, `TMPDIR` and the state volumes must accept a
   * write, and no mount may be `emergency_ro`. A fault ends the run — a
   * read-only root cannot recover inside the launch. Optional so test deps
   * can omit it.
   */
  checkRootFilesystem?: () => Promise<RootFilesystemFault | null>;
  /**
   * Standing work-volume totals by category (Issue #244), logged at cycle
   * start beside the `Concurrency:` line and again at end of run. Returns
   * the formatted line — monitored repos, side/data clones, build artefacts,
   * caches, other, with the top offenders named — so growth is visible in
   * the worker log long before the host-disk gate (Issue #226) trips.
   *
   * Issue #345: `label` names the sample and `force` skips the walk's
   * cadence, so the end-of-run line is a fresh reading of the volume at its
   * fullest rather than a replay of the cycle-start one. Optional;
   * production wires it to a depth-1 `du` walk of the work root.
   */
  reportWorkVolumeUsage?: (
    options?: { label?: string; force?: boolean },
  ) => Promise<string>;
  /**
   * Whether this host can still see its own disk (Issue #345).
   *
   * `blind` is true only when **both** disk signals have failed — the
   * host-disk reading (Issue #226) and the work-volume totals (Issue #244).
   * A host with neither signal cannot warn anybody before it fills up, which
   * is how GRQ-23 crashed out of disk with every line reading `available`,
   * so it is a health condition in its own right: the iteration marks the
   * host unhealthy and the fleet payload names it. Optional.
   */
  checkDiskTelemetry?: () => { blind: boolean; detail: string };

  // Misc
  touchPidFile: () => Promise<void>;
  /** An optional signal wakes a between-cycle sleep on shutdown. */
  sleep: (ms?: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;

  /**
   * Injected watchdog timer (Issue #2473): resolves after `ms` milliseconds.
   *
   * Used to bound each Priority 1.x handler's `execute()` so a hung call
   * cannot freeze the dispatch loop. Production wires this to `setTimeout`;
   * tests pass a controllable promise so the timeout fires deterministically
   * without a real sleep. Optional — when omitted the loop falls back to a
   * real `setTimeout`-based timer.
   */
  watchdogDelay?: (ms: number) => Promise<void>;

  /**
   * The freshest activity across the live agent runs one handler dispatch
   * started (Issue #2720), keyed by its `handler_watchdog.ts` id; undefined
   * when it has none. The watchdog re-arms a handler's hard timeout while its
   * agent is still working. Optional — absent, no handler is ever re-armed.
   */
  agentRunActivity?: (
    owner: string,
  ) => { lastToolCallAtMs?: number; lastChunkAtMs?: number } | undefined;

  /**
   * Run an agent-backed Priority 1.x handler under the per-minute run
   * pressure line (Issue #6090), the same line an issue run logs (Issue
   * #4815), so a guest that freezes in PR feedback or a CI fix leaves a
   * reading taken after the handler started. Optional — absent, the handler
   * runs unwrapped.
   */
  withRunPressureTicks?: <T>(work: () => Promise<T>) => Promise<T>;

  /**
   * Reset iteration-scoped in-memory caches at the start of each
   * main-loop iteration (Issue #1783). Optional so test deps can omit
   * it. Called alongside `resetGhCallMetrics` so the registry mirrors
   * the same iteration boundary as the gh-call telemetry.
   */
  resetIterationCaches?: () => void;

  /**
   * Pick the repos this cycle's per-repo Priority 1.x passes poll
   * (Issue #3667): `nice > 0` repos every few cycles, the rest every cycle.
   * Called once per main-loop iteration, before any pass runs. Optional so
   * test deps can omit it; without it every pass polls every repo.
   */
  selectCyclePollRepos?: () => unknown;

  /**
   * Prefetch the fleet's open-PR listings cross-repo (Issue #1486).
   *
   * One GitHub search per repository owner replaces the per-repo per-author
   * `gh pr list` fan-out: the result is written into the same per-cycle cache
   * entries the duplicate guard, the maintenance scans and the invitation
   * lookup already read, so those passes are served without a call each.
   * Called at the start of every iteration, after the trusted-author
   * refresh whose `allowed_authors` decide which logins to search for, and
   * again before every issue scan and the post-scan auto-merge pass (Issue
   * #2662) - a no-op inside the listing cache's TTL.
   *
   * A failure is logged and the iteration continues on the per-repo path;
   * the saving is forfeited, never the correctness. The exception is a
   * primary rate limit with no last good result to reuse (Issue #2662): that
   * is re-thrown so the cycle pauses for the quota. Optional so existing
   * test deps can omit it.
   */
  prefetchFleetOpenPrs?: () => Promise<void>;

  /**
   * Refresh the trusted-author snapshot at the top of each cycle
   * (Issue #253).
   *
   * Production currently copies the static config arrays, so the
   * snapshot's contents never change between cycles. The hook exists so
   * a later source flip (Issue #256) can replace that copy with a
   * GitHub-derived resolve without touching the loop again.
   *
   * A failed refresh is fail-closed and stricter than the spend-ceiling
   * or host-disk gates: no issue claiming, no comment-driven work, no
   * label-driven work, and no PR-invitation or escape-hatch processing
   * for that cycle. No maintenance pass is treated as trust-independent
   * — if that is not obvious for a given pass, it is skipped.
   *
   * Optional so existing test deps can omit it; when omitted the gate
   * is inert and behaviour is unchanged.
   */
  refreshTrustedAuthors?: () => Promise<RefreshOutcome>;

  /**
   * Fire the idle-task issue filer (Issue #2005).
   *
   * Invoked after a scan cycle ends with no claimed work. The hook
   * delegates to the `maybe-file-idle-task` Deno command, which
   * short-circuits on any monitored repo with claimable work, shuffles
   * the monitored-repo list, picks the first repo with no open
   * `idle-task` issue, and files a new GitHub issue carrying the
   * `idle-task` label and the per-template milestone. The next
   * priority-dispatch iteration claims and executes that issue via the
   * standard machinery — no in-process security-scan trigger and no
   * state files are required (Issue #2023).
   *
   * Best-effort: any error thrown is caught and logged by the caller
   * so a filer crash never aborts the worker's main loop. Optional so
   * test deps can omit it.
   */
  runIdleTaskFiler?: () => Promise<void>;
  /** Scheduled local security scan, independent of GitHub filing gates. */
  runTranscriptScan?: () => Promise<void>;

  /**
   * Whether the weekly-quota pace guard is engaged right now (Issues #1885,
   * #1915).
   *
   * Engaged, the Priority 2 scan drops the `low-priority` and `idle-task`
   * tiers from its ladder for the rest of the week, so an idle-task the
   * filer raises cannot be picked up before the window resets — and the
   * filer walks every monitored repository to decide where to raise it,
   * which on GRQ-25 cost ~800 of the fleet's shared 5,000 GraphQL points
   * every cycle and filed nothing. The hooks therefore defer filing while
   * it is engaged.
   *
   * Read without a probe or a log line (`ClaudeWeekPaceGate.lastEngaged`),
   * so asking costs nothing. Optional; omitted reads as off, which is the
   * behaviour every caller had before this hook existed.
   */
  weekPaceEngaged?: () => boolean;

  /**
   * Quota deferral verdict for the idle-task filer (Issue #3628).
   *
   * Resolves a short reason — `remaining=N/limit below idle_floor=F` —
   * while the GraphQL quota is below the idle floor and the filer's repo
   * walk must be deferred; null to file as usual. Production probes the
   * free GraphQL quota (one call); tests inject a fixed verdict. Optional;
   * omitted reads as off.
   */
  idleFilerQuotaDeferred?: () => Promise<string | null>;

  /**
   * Idle-detection audit hook (Issue #2106).
   *
   * Invoked at the same gate as `runIdleTaskFiler` — i.e. only when
   * the Priority 2 scan returned `foundClaimableIssue === false`. The
   * audit emits per-repo `[idle-detect] ...` lines and a per-tick
   * summary so operators can verify the scan's verdict against an
   * independent probe and so concurrent multi-host idle declarations
   * are visible (each line is tagged with `host=<hostname>:<pid>`).
   *
   * `tick` is a monotonic counter incremented by the loop on every
   * iteration, so log scrapers can correlate per-repo lines with the
   * summary. `scanFoundClaimable` is forwarded verbatim from
   * `tracker.foundClaimableIssue` so the audit can raise a
   * `mis_classification` alert when its own probe disagrees with the
   * scan loop.
   *
   * Issue #898: `scanExcludedRepos` names the repos the scan was never
   * shown, because a slot or the maintenance lane held them. The scan
   * cannot disagree about a repository it was not allowed to see, so those
   * repos raise no alert — their claimable counts are unchanged.
   *
   * Best-effort — any throw is caught by the loop and logged so an
   * audit failure never aborts the main loop. Optional so test deps
   * can omit it.
   */
  runIdleDetectAudit?: (
    info: {
      tick: number;
      scanFoundClaimable: boolean;
      scanExcludedRepos: readonly string[];
    },
  ) => Promise<{ claimableTotal: number } | void>;

  /**
   * Idle-decision claimable-work census hook (Issue #2811).
   *
   * Invoked at the same gate as `runIdleTaskFiler` — i.e. when the
   * Priority 2 scan returned `foundClaimableIssue === false` and the
   * worker is about to decide whether to file an idle-task. For every
   * monitored repo the census logs a single structured block recording
   * availability, the resolved `nice` tier, the counts of open unblocked
   * `top-priority`/`work-on`/`low-priority`/`idle-task` issues, and the
   * inversion signal (any repo holding unblocked priority work while an
   * idle-task is about to be filed/selected).
   *
   * Reads through the iteration-scoped `IssueCache`/`fetchAllIssues` so a
   * quiet cycle costs no extra issue-list call. Best-effort — any throw
   * is caught by the loop and logged so a census failure never aborts the
   * main loop. Optional so test deps can omit it.
   *
   * Issue #2813: the hook now returns `{ inversionDetected }` so the loop
   * can use the same cache-backed census to *suppress* the idle-task filer
   * when any monitored repo holds an open, unblocked
   * `top-priority`/`work-on`/`low-priority` issue — even one merely
   * *deferred* this cycle by `nice`/rotation/cooldown. A `void` return (or
   * a throw) is treated as "no inversion detected" so the filer still runs.
   *
   * Issue #437: `claimScanCompleted` states whether the Priority 2 scan
   * actually finished an eligibility pass this cycle — i.e. a scan returned
   * "no eligible work" — as opposed to stopping before its next claim for
   * the cycle deadline / claim-runway floor, a shutdown, or a pool drain.
   * Only a completed pass is evidence that the scan *refused* the census's
   * claimable work, so it gates the Issue #321 escalation (never the filer
   * suppression: work the scan did not reach is still work).
   *
   * Issue #460: `claimedRepos` names the repos the scan actually claimed
   * from this cycle. GRQ#4465 was filed against a repo the scan had claimed
   * from four minutes earlier, so "the claim scan keeps refusing this work"
   * was already false when it was written. A served repo never feeds the
   * escalation streak.
   *
   * Issue #898: `scanExcludedRepos` names the repos that completed pass was
   * never shown, because an issue slot (Issue #4176) or the maintenance lane
   * (Issue #213) held them. The scan skips those before any collector runs,
   * so `claimScanCompleted` says nothing about them and they must not
   * escalate as work the scan refused.
   *
   * Issue #2800: `blankStreamHeldRepos` names the repos whose blank stream a
   * slot on this host holds (Issue #2335). The pool refuses a sibling every
   * non-milestone issue of those repos, whatever its tier, so the census
   * counts them as stream-occupied rather than claimable. Omitted → none.
   */
  runIdleDecisionCensus?: (
    info: {
      decisionPoint: "filing" | "selection";
      claimScanCompleted: boolean;
      claimedRepos: readonly string[];
      scanExcludedRepos: readonly string[];
      blankStreamHeldRepos?: readonly string[];
    },
  ) => Promise<
    {
      inversionDetected: boolean;
      /**
       * The one reason the fleet was idle this cycle (Issue #855),
       * reduced from the same census rows. Fleet telemetry attributes the
       * cycle's idle seconds to it. Absent when the census could not
       * derive one.
       */
      idleReason?: FleetIdleReason;
    } | void
  >;

  /**
   * Combined liveness-guard observation hook (Issue #2479, the wiring for
   * the #2478 guard that closes #2472).
   *
   * Invoked best-effort at the end of every loop cycle. The production
   * implementation delegates to `liveness_guard.checkLivenessWindow`,
   * which unions the #2476 productive-work signal with the #2477
   * idle-task-claim signal across the monitored fleet and emits a single
   * `[liveness] ALERT` once a dual-silent window exceeds the threshold.
   *
   * `tick` is a monotonic per-cycle counter so the production hook can
   * bound `gh` cost by only doing real work on a cadence boundary (the
   * exact unbounded-`gh` failure mode the Issue #2106 short-circuit
   * guards against). It is purely an observation call — it never mutates
   * dispatch or filer state.
   *
   * Best-effort — any throw is caught by the loop and logged so a guard
   * failure never aborts the main loop. Optional so test deps can omit it.
   */
  checkLivenessWindow?: (info: { tick: number }) => Promise<void>;

  /**
   * Per-cycle stale-assignment recovery scan (Issue #2672).
   *
   * Runs the GitHub-side recovery scans (`detectAssignedWithoutHeartbeat`
   * and `recoverStaleGithubAssignments`, including the cross-account
   * evidence rules from Issue #2671) on every scan cycle — not just at
   * worker start-up — so a leaked assignment is recovered within a cycle
   * rather than waiting for a worker restart.
   *
   * Reuses the iteration-scoped `IssueCache` / `fetchAllIssues` (Issue
   * #1787) so a quiet cycle adds no extra issue-list API call: whichever
   * of this scan and the Priority 2 issue scan runs first populates the
   * shared `issues_all` cache and the other reads through it. Per-issue
   * lookups (marker comments, PR linkage) run only for candidates that
   * pass the cheap `updatedAt` threshold pre-check.
   *
   * Best-effort — any throw is caught and logged by the loop
   * (`Stale-assignment recovery failed (continuing): <msg>`) so a
   * recovery failure never aborts the scan loop. Quiet on a no-op: the
   * hook itself emits only the existing `[recovery-decision]` telemetry,
   * so a cycle that recovers nothing adds no extra log noise. Optional so
   * test deps can omit it.
   *
   * The start-up `recoverStuckIssues()` invocation is retained for local
   * `.heartbeat_*` crash cleanup (`detectAndRecoverStuckHeartbeats`).
   */
  recoverStaleAssignments?: () => Promise<void>;

  /**
   * Per-host scan-cursor hooks (Issue #2427).
   *
   * The cursor persists the priority level in flight when the dispatch loop
   * last advanced, so a rate-limit pause that resumes (or a quick worker
   * restart) re-enters the dispatch near where it stopped instead of always
   * restarting at Priority 1 and burning the freshly-refreshed quota.
   *
   * - `loadScanCursor` is read when the dispatch loop (re)starts — a fresh
   *   process and after each rate-limit resume.
   * - `saveScanCursor` is written as each priority is entered (cheap integer
   *   overwrite).
   * - `resetScanCursor` is written after a successful claim, so the next
   *   cycle starts at Priority 1.
   *
   * All three are best-effort: a throw is caught and logged, never aborting
   * the loop. Optional so test deps can omit them.
   */
  loadScanCursor?: () => Promise<ScanCursor | null>;
  saveScanCursor?: (priority: number) => Promise<void>;
  resetScanCursor?: () => Promise<void>;

  // Test hook — not used in production
  _callLog?: string[];
}

// ---------------------------------------------------------------------------
// Idle-task filer short-circuit bound (Issues #2475, #3526, #1051)
// ---------------------------------------------------------------------------
//
// The #2106 guard skips the filer whenever the independent idle-detect probe
// (or the census) reports claimable work while the Priority-2 scan set
// `foundClaimableIssue = false`, on the assumption the scan mis-classified
// and the next iteration will pick the work up. A *persistent* disagreement
// would otherwise suppress every wrapper indefinitely, so Issue #2475 bounded
// the short-circuit: once the disagreement has run long enough, exactly ONE
// filer attempt is forced through and the run restarts.
//
// The bound itself lives in `idle_disagreement_streak.ts` (Issue #1051): it
// is measured in elapsed time rather than iterations, kept per starved
// observer rather than per pool, and persisted across the worker's roughly
// hourly restarts. As three-cycles-in-memory it could never fire — see
// `IDLE_DISAGREEMENT_BOUND_MS` for why each of those is load-bearing.

// ---------------------------------------------------------------------------
// Liveness-guard cadence (Issue #2479)
// ---------------------------------------------------------------------------

/**
 * Run the liveness guard once every N loop cycles rather than every cycle.
 *
 * The guard makes roughly `2 × repos` `gh` calls (one productive-work probe
 * and one idle-task-activity probe per monitored repo), so invoking it every
 * cycle would multiply the loop's `gh` cost — the exact unbounded-`gh`
 * failure mode the Issue #2106 short-circuit guards against. At the default
 * ~120s cycle (Issue #2446) this cadence runs the guard roughly every forty
 * minutes, still far finer than the 8-hour stall threshold it watches for, so
 * detection latency is unaffected. The guard fires on the first cycle (`tick === 1`)
 * and every `LIVENESS_CHECK_CADENCE` cycles thereafter.
 */
export const LIVENESS_CHECK_CADENCE = 20;

// ---------------------------------------------------------------------------
// Default configuration
// ---------------------------------------------------------------------------

/**
 * Create a default RunCoreConfig with sensible operational values.
 */
export function createDefaultRunCoreConfig(): RunCoreConfig {
  return {
    runDurationSeconds: DEFAULT_RUN_TARGET_SECONDS,
    runFinishSeconds: DEFAULT_RUN_FINISH_SECONDS,
    claudeKillAfterSeconds: OPERATIONAL_DEFAULTS.claudeKillAfter,
    // Issue #2446: 120 s, sourced from OPERATIONAL_DEFAULTS so the loop
    // default and the config default cannot drift apart again.
    sleepInterval: OPERATIONAL_DEFAULTS.sleepInterval,
    maxConcurrentIssues: 1,
    prScanningEnabled: true,
    agentProviderFallback: [],
    claudeWeekPaceDrain: true,
    maxConsecutiveFailures: 10,
    rateLimitBackoff: 300,
    // Issue #2473: conservative per-handler watchdog bounds. A single
    // Priority 1.x handler should never legitimately run for ten minutes,
    // so a hard timeout at 600s catches a genuine wedge without tripping
    // slow-but-healthy handlers; the 120s soft threshold surfaces slow
    // handlers in the logs first.
    handlerTimeoutSeconds: 600,
    handlerSoftTimeoutSeconds: 120,
    // Issue #62: mirrors `OPERATIONAL_DEFAULTS.planningTimeout` so Planning
    // Mode's watchdog floor tracks the agent timeout it wraps.
    planningTimeoutSeconds: OPERATIONAL_DEFAULTS.planningTimeout,
    // Issue #2720: the issue path's progress-extension settings.
    handlerProgressExtension: {
      enabled: OPERATIONAL_DEFAULTS.progressExtensionEnabled,
      grantSeconds: OPERATIONAL_DEFAULTS.progressExtensionGrantSeconds,
      activityStallSeconds: OPERATIONAL_DEFAULTS.progressExtensionStallSeconds,
    },
    // Issue #2335: follows the shipped default — on since Issue #2339 —
    // unless the operator turned session resume off.
    enableSessionResume: OPERATIONAL_DEFAULTS.enableSessionResume,
  };
}

/**
 * The directory the loop keeps run-outliving state in — the idle-disagreement
 * streak (#1051) and the lane-rotation cursor (#608).
 *
 * `config.workDir` and nothing else. `commands/run_core.ts` resolves the
 * chain once — `--work-dir`, then `WORK_DIR`, then the default — and
 * `createProductionRunCoreDeps` copies the answer into the config, so the loop
 * has no reason of its own to read the process environment.
 *
 * It used to end `|| Deno.env.get("WORK_DIR")`, and Issue #1177 is what that
 * cost: the container exports the live work volume, so every suite driving the
 * loop without naming a directory shared the running fleet's
 * `idle_disagreement_streak.json`. Under `--parallel` a sibling process's
 * load-apply-save dropped the run a test was accumulating, the elapsed-time
 * bound was never reached and the forced filer attempt never came — `0` where
 * `1` was expected — while the operator's real state was overwritten with test
 * timestamps. The gate scrubs `WORK_DIR` from the test stage (Issue #1098);
 * a plain `deno task test` does not, and state reached through an ambient
 * variable rather than an argument is a dependency nothing declares.
 *
 * Exported so that guard can be tested where it lives: a child process
 * carrying a planted `WORK_DIR` must still resolve to `undefined`.
 *
 * @param config - The run's configuration.
 * @returns The work directory, or `undefined` when the caller named none —
 *          which means the state is kept in memory for the life of the run.
 */
export function resolveRunStateWorkDir(
  config: RunCoreConfig,
): string | undefined {
  return config.workDir?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Work progress tracker
// ---------------------------------------------------------------------------

/**
 * Create a mutable progress tracker for the main loop.
 */
export function createWorkProgressTracker(): WorkProgressTracker {
  const tracker: WorkProgressTracker = {
    issuesProcessed: 0,
    scanHadSuccess: false,
    foundClaimableIssue: false,
    claimedRepos: new Set<string>(),
    issuesScanned: 0,
    claimsAttempted: 0,
    recordClaim(repo: string) {
      // Issue #460: the claim, not its outcome. A repo the scan served is
      // not a repo the scan refused, however the run ended.
      tracker.claimedRepos.add(repo);
    },
    recordIssueSeen() {
      tracker.issuesScanned++;
    },
    recordClaimAttempt() {
      tracker.claimsAttempted++;
    },
    recordSuccess() {
      tracker.issuesProcessed++;
      tracker.scanHadSuccess = true;
      // Issue #2048: only the Priority 2 success path flips the narrow
      // "found a claimable issue" flag used to gate the idle-task filer.
      tracker.foundClaimableIssue = true;
    },
    resetScanProgress() {
      tracker.scanHadSuccess = false;
      tracker.foundClaimableIssue = false;
      tracker.claimedRepos.clear();
      tracker.issuesScanned = 0;
      tracker.claimsAttempted = 0;
    },
  };
  return tracker;
}

// ---------------------------------------------------------------------------
// Sleep with jitter
// ---------------------------------------------------------------------------

/**
 * Calculate a sleep duration with ±25% random jitter.
 *
 * @param baseSeconds - Base sleep interval in seconds
 * @returns Jittered duration in seconds
 */
export function sleepWithJitter(baseSeconds: number): number {
  if (baseSeconds <= 0) return 0;
  const jitterRange = baseSeconds * 0.25;
  const jitter = (Math.random() * 2 - 1) * jitterRange;
  return Math.round(baseSeconds + jitter);
}

// ---------------------------------------------------------------------------
// Priority dispatch table
// ---------------------------------------------------------------------------

/**
 * Build the priority dispatch table from dependencies.
 *
 * Each entry maps a priority level to its handler function. Entries are
 * returned sorted by ascending priority (lowest number = highest priority).
 *
 * Repo `nice` scope (Issue #2776, part of #2771): the Priority 1–1.9 handlers
 * below maintain the worker's **already-in-flight** work — PR feedback, CI
 * fixes, branch updates, auto-merge, refinement, etc. — and intentionally do
 * **not** consult the operator-side repo `nice` resolver (`getRepoNice`).
 * `nice` gates only **new-work** selection (the Priority 2 cross-repo scan in
 * `find_oldest_issue.ts`, plus the planning and label scans — Issues #2774,
 * #2775). An open PR in a high-`nice` (deprioritised) repo must still be
 * serviced here so it does not rot; deprioritising a repo slows down picking up
 * *new* work there, never the upkeep of work already started. Regression test:
 * `tests/run_core_nice_scope_test.ts`. Upkeep there is polled less often, not
 * never: the per-repo passes see the cycle's `selectCyclePollRepos` pick, in
 * which a `nice > 0` repo appears every few cycles (Issue #3667).
 */
export function buildPriorityDispatchTable(
  deps: RunCoreDeps,
  shouldShutdown: () => boolean = () => false,
  config: RunCoreConfig = createDefaultRunCoreConfig(),
): PriorityHandler[] {
  const table: PriorityHandler[] = [
    {
      priority: 1,
      name: "PR Feedback",
      agentBacked: true,
      maintenanceLane: true,
      execute: deps.findAndProcessPrFeedback,
    },
    {
      // Issue #1951: finished work whose PR a content-creation throttle
      // refused. Raised before the rest of the PR upkeep, which all assumes
      // the PR exists.
      priority: 0.9,
      name: "Deferred PR Raise",
      execute: () =>
        (deps.drainDeferredPrs?.() ??
          Promise.resolve({ ok: true as const, value: undefined })).then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      priority: 1.5,
      name: "Spelling Fix",
      agentBacked: true,
      maintenanceLane: true,
      execute: deps.findAndProcessSpellingFailure,
    },
    {
      priority: 1.55,
      name: "CI Fix",
      agentBacked: true,
      maintenanceLane: true,
      execute: deps.findAndProcessCiFailure,
    },
    {
      priority: 1.6,
      name: "Update PR Branches",
      execute: () =>
        deps.updateOpenPrBranches().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      // Issue #84: the receiver for the hand-off Issue #4373 defers to.
      // The branch updater above detects a CONFLICTING PR and leaves it
      // untouched rather than side-picking; this priority merges the base
      // in for real. It runs before the CI nudge so a conflicting PR is
      // resolved rather than poked — GitHub runs no checks on a PR whose
      // merge commit it cannot build.
      priority: 1.61,
      name: "Resolve PR Merge Conflicts",
      agentBacked: true,
      maintenanceLane: true,
      // The cycle deadline is passed through (Issue #561): the pass drains
      // every due conflict rather than one per cycle, and needs to know how
      // much of the cycle is left before starting another agent run.
      execute: (opts?: HandlerExecuteOptions) =>
        deps.findAndProcessMergeConflict?.(opts) ??
          Promise.resolve({
            ok: true as const,
            value: { processed: false },
          }),
    },
    {
      // Issue #2100: nudge CI on Vibe Coder PRs idle >5 min between
      // "Update PR Branches" and "Auto-Merge". Never claims an issue;
      // always returns `processed: false` so the dispatch keeps going.
      priority: 1.62,
      name: "Nudge Stalled CI",
      execute: () =>
        deps.nudgeStalledCi().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      // Issue #4025: backstop watchdog over PRs that block `work-on`
      // issues. Issue #2802: it repairs rather than escalates — sync and
      // rerun the owning lane once, then abandon and redo — so it touches the
      // clone and dispatches agent lanes, and runs in the maintenance lane
      // under its lease. Never claims an issue: always `processed: false`.
      priority: 1.63,
      name: "Blocking PR Stall Repair",
      agentBacked: true,
      maintenanceLane: true,
      execute: () =>
        (deps.scanBlockingPrStalls?.() ??
          Promise.resolve({ ok: true as const, value: undefined })).then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      // Issue #3760: a push made outside a worker repair path never reaches
      // its post-push sync. This pass compares digests through the contents API
      // with no checkout, and stays silent when they match. Never claims an
      // issue. Not in the maintenance lane: it never touches the shared clone
      // (it uses a disposable clone only on a mismatch). Deferrable because it
      // is a fixed-cost sweep (Issue #2449).
      priority: 1.64,
      name: "Reconcile PR Body Digests",
      budgetTier: "deferrable",
      execute: () =>
        (deps.reconcilePrBodyDigests?.() ??
          Promise.resolve({ ok: true as const, value: undefined })).then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      priority: 1.65,
      name: "Auto-Merge",
      execute: () =>
        deps.ensureAutoMerge().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    // Branch cleanup runs once at startup (in the background, Issue #4822),
    // not every cycle
    {
      priority: 1.67,
      name: "Close Issues for Merged PRs",
      budgetTier: "deferrable", // Issue #2449
      execute: () =>
        deps.closeIssuesForMergedPrs().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      priority: 1.68,
      name: "Recover Assigned with Closed PRs",
      budgetTier: "deferrable", // Issue #2449
      execute: () =>
        deps.recoverAssignedWithClosedPr().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      priority: 1.7,
      name: "Milestone Completions",
      budgetTier: "deferrable", // Issue #2449
      execute: () =>
        deps.checkMilestoneCompletions().then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      // Issue #2338: a closed milestone's stream is over — sweep this host's
      // worktrees, local branches and stream session for it. Placed straight
      // after the completion pass that closes milestones, so a milestone
      // closed this cycle is swept on the next scan rather than waiting for
      // the time-based cleanups at the next startup.
      priority: 1.71,
      name: "Closed Milestone Housekeeping",
      execute: () =>
        (deps.sweepClosedMilestones?.() ??
          Promise.resolve({ ok: true as const, value: undefined })).then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      priority: 1.72,
      name: "Milestone Branch Sync",
      // Issue #1777 gave the sync the conflict ladder's agent rung, so the
      // handler can spawn a coding agent and needs the cycle-deadline
      // watchdog rather than the flat 600 s one. Issue #1778 spends the
      // deadline it is handed: the rung is offered at most once a cycle, and
      // only while the budget left covers a whole run.
      //
      // Issue #2030: that rung used to run in the sequential list and stall
      // every issue slot on the host for up to an hour. It now runs in the
      // maintenance lane beside the pool, leasing each repository it touches
      // so a slot never resets the shared clone mid-merge.
      agentBacked: true,
      maintenanceLane: true,
      execute: (opts) =>
        deps.syncMilestoneBranches(opts).then((r) =>
          r.ok
            ? { ok: true as const, value: { processed: false } }
            : { ok: false as const, error: r.error }
        ),
    },
    {
      // Issue #2889: hourly sweep of the shared clones for broken refs, also
      // run straight after a HOST_DISK_LOW episode — a fetch or ref write
      // interrupted by low disk is what leaves NUL-filled refs behind. Runs
      // in the maintenance lane, leasing each repository it touches, and
      // never claims an issue.
      priority: 1.73,
      name: "Shared Clone Ref Sweep",
      maintenanceLane: true,
      pausesOnHostDiskLow: true,
      execute: () =>
        (deps.sweepSharedCloneRefs?.() ??
          Promise.resolve({ ok: true as const, value: undefined })).then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      priority: 1.75,
      name: "Issue Refinement",
      agentBacked: true,
      claimsIssue: true,
      execute: deps.findAndProcessRefinement,
    },
    {
      // Issue #1619: Grill-me runs before planning so a freshly-grilled
      // issue does not also enter planning in the same scan pass — the
      // single-issue progression is grill → transition → plan across runs.
      priority: 1.78,
      name: "Grill-Me Clarification",
      agentBacked: true,
      claimsIssue: true,
      execute: deps.findAndProcessGrillMe,
    },
    {
      // Issue #4112: Quorum runs before planning — it decides *what the plan
      // is*, and planning then splits that plan into sub-issues.
      priority: 1.79,
      name: "Quorum Plan-Off",
      agentBacked: true,
      claimsIssue: true,
      execute: () =>
        deps.findAndProcessQuorum?.() ??
          Promise.resolve({
            ok: true as const,
            value: { processed: false },
          }),
    },
    {
      priority: 1.80,
      name: "Planning Mode",
      agentBacked: true,
      claimsIssue: true,
      // Issue #62: planning keeps working after its agent returns — the
      // Failure-Detection gate re-reads every published sub-issue and the
      // self-repair makes a Claude call per offender. The budget must cover
      // the planning agent's own timeout plus that tail, so it cannot
      // collapse onto the flat 600 s late in a cycle and kill the repair.
      agentFloorMs: agentHandlerFloorMs(
        config.planningTimeoutSeconds,
        PLANNING_TAIL_SECONDS,
      ),
      execute: deps.findAndProcessPlanning,
    },
    {
      // Issue #60: finishes the Failure-Detection repairs a partially-repaired
      // planning run left outstanding. Runs straight after Planning — it
      // consumes the `needs-failure-detection-repair` state Planning produces —
      // and is Claude-backed, so its watchdog follows the agent-backed bound.
      priority: 1.81,
      name: "Failure-Detection Repair Resume",
      agentBacked: true,
      claimsIssue: true,
      budgetTier: "deferrable", // Issue #2449
      execute: (opts) =>
        deps.resumeFailureDetectionRepairs?.(opts) ??
          Promise.resolve({
            ok: true as const,
            value: { processed: false },
          }),
    },
    {
      priority: 1.85,
      name: "Question Answering",
      agentBacked: true,
      claimsIssue: true,
      execute: deps.findAndProcessQuestion,
    },
    // Issue #848 (part of #843): an issue carrying a configured
    // `custom_label_prompts` label runs the generic implementation phase with
    // the operator's private prompt. It keeps the label-dispatch family
    // contiguous and sits ahead of the generic scan, and — unlike the other
    // optional priorities — the row exists only when a mapping is configured,
    // so an operator who never opts in gets an unchanged ladder.
    ...(deps.findAndProcessCustomLabelPrompts
      ? [{
        priority: 1.86,
        name: "Custom Label Prompts",
        agentBacked: true,
        claimsIssue: true,
        execute: deps.findAndProcessCustomLabelPrompts,
      }]
      : []),
    // Issue #1011 (part of #938): the PR-phase half of the same family. An
    // open PR carrying a configured `pr` mapping's label gets a full checkout
    // and the operator's prompt, and the run consumes the label. Like 1.86 the
    // row exists only when a mapping of that phase is configured.
    ...(deps.findAndProcessCustomLabelPrPrompts
      ? [{
        priority: 1.87,
        name: "Custom Label PR Prompts",
        agentBacked: true,
        execute: deps.findAndProcessCustomLabelPrPrompts,
      }]
      : []),
    {
      priority: 1.9,
      name: "Stale Workflow Detection",
      execute: () =>
        deps
          .scanStaleWorkflowIssues({ shouldShutdown })
          .then((r) =>
            r.ok
              ? { ok: true as const, value: { processed: false } }
              : { ok: false as const, error: r.error }
          ),
    },
    {
      priority: 2,
      name: "Issue Scanning",
      execute: () =>
        Promise.resolve({ ok: true as const, value: { processed: false } }),
    },
  ];

  // Host-local opt-out for work assigned to an external PR babysitter.
  if (config.prScanningEnabled === false) {
    const scans = new Set([
      "PR Feedback",
      "Spelling Fix",
      "CI Fix",
      "Update PR Branches",
      "Resolve PR Merge Conflicts",
      "Nudge Stalled CI",
      "Blocking PR Stall Repair",
    ]);
    return table.filter((handler) => !scans.has(handler.name)).sort((a, b) =>
      a.priority - b.priority
    );
  }

  // Sort by ascending priority (belt-and-suspenders — already in order)
  table.sort((a, b) => a.priority - b.priority);

  return table;
}

// ---------------------------------------------------------------------------
// Initialisation sequence
// ---------------------------------------------------------------------------

/**
 * Run the initialisation sequence before the main loop.
 *
 * The two branch cleanups do not run here: they start as one background
 * sweep (Issue #4822), pushed onto `deferredSweeps` for the caller to settle
 * when the loop ends. The sweep is not awaited, so the first claim is not
 * delayed by it.
 *
 * @param deferredSweeps - Caller-owned list the started sweep is pushed onto
 * @returns Result with error details if any step fails fatally
 */
function runInitialisation(
  deps: RunCoreDeps,
  deferredSweeps: DeferredSweep[],
): Promise<Result<void>> {
  // Issue #1587: initialisation issues `gh` calls (stuck-issue recovery,
  // the branch cleanups, the feature-availability probe) outside
  // priority dispatch, so they were counted but attributed to nothing.
  // Async-scoped (Issue #213), never enterPriority/exitPriority.
  return withPriorityContext("Initialisation", async () => {
    // Git reset to clean state
    const gitResult = await deps.gitResetToOrigin();
    if (!gitResult.ok) {
      return {
        ok: false,
        error: new Error(`git reset failed: ${gitResult.error.message}`),
      };
    }

    // Logging setup
    await deps.setupLogging();

    // Dependency checks
    const depsResult = await deps.checkDependencies();
    if (!depsResult.ok) {
      return {
        ok: false,
        error: new Error(
          `dependency check failed: ${depsResult.error.message}`,
        ),
      };
    }

    // Non-fatal initialisation steps — best-effort
    try {
      await deps.checkSoftwareUpdates();
    } catch { /* best-effort */ }
    try {
      const diskResult = await deps.checkDiskSpace();
      if (!diskResult.ok) {
        deps.logError(`Disk space warning: ${diskResult.error.message}`);
      }
    } catch { /* best-effort */ }
    try {
      await deps.rotateLogFiles();
    } catch { /* best-effort */ }
    try {
      await deps.cleanupStaleTempFiles();
    } catch { /* best-effort */ }
    try {
      await deps.recoverStuckIssues();
    } catch { /* best-effort */ }
    // Issue #4822: the two branch cleanups run in the background alongside
    // the main loop, stale first, then merged. Each is best-effort on its
    // own, so a failure in one does not stop the other.
    deferredSweeps.push(
      startDeferredSweep(
        "startup-branch-cleanup",
        async () => {
          try {
            await deps.cleanupStaleBranches();
          } catch (error) {
            deps.logError(
              `Stale branch cleanup failed (continuing): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
          try {
            const merged = await deps.cleanupMergedBranches();
            if (!merged.ok) {
              deps.logError(
                `Merged branch cleanup failed (continuing): ${merged.error.message}`,
              );
            }
          } catch (error) {
            deps.logError(
              `Merged branch cleanup failed (continuing): ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        },
        {
          log: (message) => deps.log(message),
          logError: (message) => deps.logError(message),
        },
      ),
    );
    try {
      await deps.checkFeatureAvailability();
    } catch { /* best-effort */ }

    return { ok: true, value: undefined };
  });
}

// ---------------------------------------------------------------------------
// Priority 2 — Issue scanning inner loop
// ---------------------------------------------------------------------------

/**
 * Run the Priority 2 issue scanning inner loop.
 *
 * Implements scan continuation: after a failure, immediately tries the
 * next issue instead of sleeping. This prevents one repo's failures from
 * starving other repos.
 *
 * @returns Whether the scan had any success, and whether to exit the outer loop
 */
/**
 * Release the worker's claim on the just-processed issue (Issue #2670).
 *
 * Prefers the injected `releaseClaim` (unassign + clear heartbeat). Falls back
 * to the marker-only `clearHeartbeat()` for deps that predate the helper so
 * older test wirings keep working — production always supplies `releaseClaim`.
 *
 * Issue #1139: a run that stood down because a **sibling host** holds the
 * issue passes `claimNotHeld` and releases nothing. The fleet shares one
 * GitHub login, so `--remove-assignee <githubUser>` would strip the winner's
 * claim and its release would clear the winner's heartbeat marker — leaving a
 * live run unassigned and the issue claimable by a third host, which is the
 * duplicate this guard exists to stop. The callbacks still run, so the
 * stand-down is reported.
 */
async function releaseIssueClaim(
  deps: RunCoreDeps,
  repo: string,
  issueNumber: number,
  outcome?: RunOutcome,
  ran?: TerminalRun,
  options: { claimNotHeld?: boolean } = {},
): Promise<void> {
  if (options.claimNotHeld) {
    deps.log(
      `Not releasing ${repo}#${issueNumber} — this run never held the claim ` +
        `(Issue #1139); the host that does still holds it.`,
    );
  } else {
    // Log the resolved outcome kind (Issue #4325) so a worker-log grep tells
    // "outcome never computed" from "computed but not rendered".
    deps.log(
      `Releasing claim ${repo}#${issueNumber} — outcome ${
        describeRunOutcome(outcome)
      }`,
    );
    if (deps.releaseClaim) {
      await deps.releaseClaim(repo, issueNumber, outcome);
    } else {
      await deps.clearHeartbeat();
    }
  }
  // The callbacks run after the release, on every path where a claim
  // actually ran (Issue #806). A skip passes no `ran`, so an unclaimed or
  // rejected candidate never triggers a hook.
  if (ran) await dispatchIssueCallbacks(deps, repo, issueNumber, ran);
}

/**
 * What a terminal run reports to the callback layer: the original result and
 * when the claim started (Issue #806).
 */
interface TerminalRun {
  result: "success" | "failure";
  startedAtEpochMs: number;
  /** The workflow this run served, when the dispatch named one (#2100). */
  mode?: string;
  /** Token and cost telemetry the run reported, when it reported any. */
  telemetry?: CallbackRunTelemetry;
  /** What the run's Graft collection did, when it reached one (#2104). */
  graft?: CallbackGraftContext;
  /** What the run achieved, when the worker computed a RunOutcome. */
  outcome?: RunOutcome;
  /** Terminating phase, when known. */
  phase?: string;
  /** Why telemetry is absent, when it is (Issue #1948). */
  telemetryAbsentReason?: TelemetryAbsentReason;
  /** What the run's CodeGraph step produced (Issue #2162), when it ran. */
  codegraph?: CodegraphContextResult;
  /** What the run's RTK preparation decided (Issue #2386), when it ran. */
  rtk?: RtkOutputResult;
  /** What TokenEconomizer did and cost in the run (Issue #4958), when it ran. */
  tokenEconomizer?: TokenEconomizerRunStats;
  /** The agent provider that served the run (Issue #5163). */
  provider?: string;
  /**
   * The cycle's exactly-once guard. Every dispatch site for a claim shares
   * one, so a run reported by its own release is not reported again by the
   * slot catch or the shutdown drain.
   */
  guard: IssueCallbackGuard;
}

/**
 * Copy mode / outcome / telemetry / Graft / CodeGraph / RTK / phase from a
 * processIssue result onto a TerminalRun (`mode` added by Issue #2100,
 * `graft` by Issue #2104, `codegraph` by Issue #2162, `rtk` by Issue #2386,
 * `brief` by Issue #2603, `provider` by Issue #5163).
 */
function withProcessCallbackFacts(
  ran: TerminalRun,
  processResult: {
    ok: boolean;
    value?: {
      mode?: string;
      telemetry?: CallbackRunTelemetry;
      graftContext?: CallbackGraftContext;
      outcome?: RunOutcome;
      phase?: string;
      telemetryAbsentReason?: TelemetryAbsentReason;
      codegraph?: CodegraphContextResult;
      rtk?: RtkOutputResult;
      tokenEconomizer?: TokenEconomizerRunStats;
      provider?: string;
    };
  },
): TerminalRun {
  if (!processResult.ok || processResult.value === undefined) {
    return {
      ...ran,
      telemetryAbsentReason: ran.telemetryAbsentReason ?? "agent_not_invoked",
    };
  }
  const value = processResult.value;
  return {
    ...ran,
    ...(value.mode ? { mode: value.mode } : {}),
    ...(value.telemetry ? { telemetry: value.telemetry } : {}),
    ...(value.graftContext ? { graft: value.graftContext } : {}),
    ...(value.outcome ? { outcome: value.outcome } : {}),
    ...(value.phase ? { phase: value.phase } : {}),
    ...(value.telemetryAbsentReason
      ? { telemetryAbsentReason: value.telemetryAbsentReason }
      : value.telemetry
      ? {}
      : { telemetryAbsentReason: "agent_not_invoked" }),
    ...(value.codegraph ? { codegraph: value.codegraph } : {}),
    ...(value.rtk ? { rtk: value.rtk } : {}),
    ...(value.tokenEconomizer
      ? { tokenEconomizer: value.tokenEconomizer }
      : {}),
    ...(value.provider ? { provider: value.provider } : {}),
  };
}

/**
 * Fire the operator's post-run callbacks for one terminal issue run
 * (Issue #806, parent #796).
 *
 * Never throws and never alters the run's outcome: a hook that fails is one
 * more thing to report, not a reason to rewrite what VibeCoder achieved.
 */
function dispatchIssueCallbacks(
  deps: RunCoreDeps,
  repo: string,
  issueNumber: number,
  ran: TerminalRun,
): Promise<void> {
  // Issue #1587: the operator's callbacks run after the scan has released
  // the issue, so their `gh` calls belong to the callbacks, not to
  // whichever context happened to be on the async chain.
  return withPriorityContext("Issue Callbacks", async () => {
    if (!deps.runIssueCallbacks) return;
    if (!ran.guard.tryClaim(repo, issueNumber)) {
      // Said out loud: "already reported" is a very different fact from
      // "never ran", and only the log can tell them apart afterwards.
      deps.log(
        `Post-run callbacks for ${repo}#${issueNumber} already ran for this ` +
          `claim — not repeating them (Issue #806).`,
      );
      return;
    }
    try {
      await deps.runIssueCallbacks({
        repo,
        issueNumber,
        result: ran.result,
        startedAtEpochMs: ran.startedAtEpochMs,
        finishedAtEpochMs: deps.now(),
        ...(ran.mode ? { mode: ran.mode } : {}),
        ...(ran.telemetry ? { telemetry: ran.telemetry } : {}),
        ...(ran.graft ? { graft: ran.graft } : {}),
        ...(ran.outcome ? { outcome: ran.outcome } : {}),
        ...(ran.phase ? { phase: ran.phase } : {}),
        ...(ran.telemetryAbsentReason
          ? { telemetryAbsentReason: ran.telemetryAbsentReason }
          : {}),
        ...(ran.codegraph ? { codegraph: ran.codegraph } : {}),
        ...(ran.rtk ? { rtk: ran.rtk } : {}),
        ...(ran.tokenEconomizer
          ? { tokenEconomizer: ran.tokenEconomizer }
          : {}),
        ...(ran.provider ? { provider: ran.provider } : {}),
      });
    } catch (error) {
      deps.logError(
        `Post-run callbacks for ${repo}#${issueNumber} faulted: ${
          error instanceof Error ? error.message : String(error)
        }. The original VibeCoder result (${ran.result}) is unchanged.`,
      );
    }
  });
}

/** Per-cycle deltas of the process-wide fleet accumulators (Issue #1955). */
function fleetSummaryDelta(
  start: FleetTelemetrySnapshot,
  end: FleetTelemetrySnapshot,
): CycleFleetSummary {
  const delta = (from: number, to: number) => Math.max(0, to - from);
  return {
    claims: delta(start.claims, end.claims),
    successes: delta(start.successes, end.successes),
    failures: delta(start.failures, end.failures),
    skips: delta(start.skips, end.skips),
    idleSeconds: delta(start.idleSeconds, end.idleSeconds),
    occupiedSeconds: delta(start.occupiedSeconds, end.occupiedSeconds),
    rateLimitedSeconds: delta(start.rateLimitedSeconds, end.rateLimitedSeconds),
    tokenBlockedSeconds: delta(
      start.tokenBlockedSeconds,
      end.tokenBlockedSeconds,
    ),
  };
}

/**
 * Fire the operator's per-cycle heartbeat (Issue #1955).
 *
 * Never throws: a hook fault is one more thing to report, not a reason to
 * abort the loop. A launcher that never reaches the scan loop never calls
 * this, so an archive can tell idle from dead.
 */
function dispatchCycleCallback(
  deps: RunCoreDeps,
  cycle: TerminalScanCycle,
): Promise<void> {
  return withPriorityContext("Cycle Callback", async () => {
    if (!deps.runCycleCallback) return;
    try {
      await deps.runCycleCallback(cycle);
    } catch (error) {
      deps.logError(
        `Cycle callback faulted: ${
          error instanceof Error ? error.message : String(error)
        }. The scan cycle's own outcome is unchanged.`,
      );
    }
  });
}

/** Count the pool's remembered claim refusals by reason (Issue #2404). */
function tallyClaimRefusals(
  refusals: ReadonlyMap<string, string>,
): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const reason of refusals.values()) {
    tally[reason] = (tally[reason] ?? 0) + 1;
  }
  return tally;
}

/**
 * Mark an issue as finished for the rest of this run (Issue #181).
 *
 * Called on every terminal outcome in both the serial loop and the pool. The
 * scan excludes what this registry holds, so a cached issue list that still
 * lists the issue — the list TTL is 600 s — cannot re-offer it seconds later.
 */
function noteIssueProcessed(
  deps: RunCoreDeps,
  issue: DiscoveredIssue,
  reason: ProcessedIssueReason,
  /** Failing phase, or `timeout` — the fleet failure class (Issue #855). */
  failureClass?: string,
  /**
   * The claim path's reason, when this skip was a refused claim (Issue
   * #2405). The idle census reads it back to tell a deferral from a finished
   * run — a bare `skip` hid a 23-hour fleet deadlock behind `run_local_hold`.
   */
  claimRefusal?: string,
): void {
  deps.processedIssues?.record(
    issue.repo,
    issue.issueNumber,
    reason,
    claimRefusal ? { claimRefusal } : {},
  );
  // Issue #855: the single seam every terminal outcome passes through in
  // both the serial loop and the slot pool, so the fleet success rate is
  // counted once and cannot drift from the registry.
  if (reason !== "closed") recordFleetOutcome(reason, failureClass);
}

/** Note a claim starting, and log the run's startup time for the first one. */
function noteClaimStarted(
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
): void {
  const startup = tracker.overhead?.claimStarted(deps.now());
  if (startup !== undefined) deps.log(startup);
}

/**
 * The fleet failure class for a finished run (Issue #855): a timeout-class
 * failure first, otherwise the phase it failed at.
 *
 * Issue #1949 added the `non_transient` cooldown kind, which describes what
 * the failure *earns* rather than where the run died — so it is deliberately
 * not reported here; the phase stays the telemetry label for everything that
 * is not a timeout.
 */
function fleetFailureClass(
  result:
    | { failureKind?: CooldownFailureKind; failurePhase?: string }
    | undefined,
): string | undefined {
  return result?.failureKind === "timeout" ? "timeout" : result?.failurePhase;
}

/**
 * How many times in a row a scan may re-offer an issue this cycle already
 * deferred (Issue #245) before the loop stops looking.
 *
 * One re-offer is ordinary: two slots can judge the same candidate at once,
 * and the loser sees the winner's deferral a moment later. A scan that keeps
 * serving it is a wiring fault — the exclusion set is not reaching the finder
 * — and claiming it would repeat the same doomed decision forever, so the
 * loop says so and stops rather than spinning silently.
 */
const MAX_DEFERRED_REOFFERS = 3;

/**
 * Adaptive claim floor (Issues #245/#425): should this candidate be left for a
 * run that can host a real execute?
 *
 * The plain floor (#4304) knows nothing about the issue; this one reads what
 * the issue already carries — preserved WIP, a prior `timeout` in `execute`,
 * a long-job size label — and refuses a slice that such an issue cannot
 * finish. Deferring records the issue so the next scan offers a *different*
 * candidate (the #219 rule: never park the slot), and logs the reason once,
 * the first and only time the issue is deferred this cycle.
 *
 * Post-#397 the runway it measures is the runway to the **supervisor hard
 * cap**, not to the cycle deadline: since Issue #420 a claim keeps its full
 * execute budget however late in the cycle it is taken, so only the hard cap
 * can still cut a long job short. An uncapped run therefore has no adaptive
 * floor at all — nothing will kill the execute early, so no evidence makes a
 * claim doomed.
 *
 * Returns false — claim as before — whenever the gate cannot decide: no
 * evidence lookup wired, no execute budget known, no hard cap to measure
 * against, or a lookup that failed (which is logged as a warning, never
 * swallowed).
 *
 * Issue #375: the deferral is **bounded**. On a host whose hard cap can never
 * offer the floor's required runway, the floor would refuse the same issue
 * every cycle for ever while wording it "leaving it for the next cycle". After
 * {@link ADAPTIVE_FLOOR_STARVATION_LIMIT} consecutive deferred cycles the
 * floor yields: the claim proceeds on the runway that is left and the
 * hard-cap kill commits and pushes its WIP for the next run to resume.
 */
async function deferClaimForAdaptiveFloor(
  deps: RunCoreDeps,
  issue: DiscoveredIssue,
  floor: ClaimRunwayFloor,
  deferredClaims: Set<string>,
  log: (message: string) => void,
): Promise<boolean> {
  const budgetSeconds = deps.executeBudgetSeconds ?? 0;
  if (!deps.gatherIssueClaimEvidence || budgetSeconds <= 0) return false;
  // No hard cap, no adaptive floor: nothing truncates this run's execute, so
  // evidence of a long job is not evidence of a doomed claim (Issue #425).
  // The caller has already logged why the floor is inert this cycle.
  const hardCap = floor.hardCap;
  if (!hardCap) return false;

  const { evidence, lookupError, warning } = await deps
    .gatherIssueClaimEvidence(issue);
  if (warning !== undefined) {
    warnOf(deps)(
      `Claim-evidence branch summary unread for ${issue.repo}#${issue.issueNumber}: ${warning}.`,
    );
  }
  if (lookupError !== undefined) {
    warnOf(deps)(
      `Claim-evidence lookup failed for ${issue.repo}#${issue.issueNumber}: ` +
        `${lookupError} — claiming on the plain runway floor alone ` +
        `(Issue #245).`,
    );
    return false;
  }

  const remainingRunwaySeconds = hardCapRunwaySeconds(floor, deps.now()) ?? 0;
  const decision = decideAdaptiveClaim({
    evidence,
    remainingRunwaySeconds,
    fullExecuteBudgetSeconds: budgetSeconds,
    runwayWindowSeconds: hardCap.windowSeconds,
  });
  const key = issueClaimKey(issue.repo, issue.issueNumber);
  if (decision.claim) {
    // The floor no longer defers this issue, so its starvation streak ends.
    await deps.clearAdaptiveFloorDeferral?.(key);
    // Issue #5726: a claim with no floor at all is otherwise silent.
    if (evidence.decomposeBeforeAgentCall) {
      log(
        `[adaptive-floor] ${key}: no adaptive floor — ${
          decision.evidence.join("; ")
        }`,
      );
    }
    return false;
  }

  // Issue #375: how long has the floor been refusing this issue?
  const deferredCycles = await deps.recordAdaptiveFloorDeferral?.(key) ?? 0;
  const limit = deps.adaptiveFloorStarvationLimit ??
    ADAPTIVE_FLOOR_STARVATION_LIMIT;
  if (deferredCycles >= limit) {
    log(
      formatAdaptiveFloorStarvation({
        key,
        consecutiveCycles: deferredCycles,
        limit,
        remainingRunwaySeconds,
        requiredRunwaySeconds: decision.requiredRunwaySeconds,
      }),
    );
    await deps.clearAdaptiveFloorDeferral?.(key);
    return false;
  }

  deferredClaims.add(key);
  const streak = deferredCycles > 0
    ? ` [deferred cycle ${deferredCycles} of ${limit}]`
    : "";
  log(`${issue.repo}#${issue.issueNumber} ${decision.reason}${streak}`);
  return true;
}

/**
 * Priority 2 issue-scanning inner loop.
 *
 * Issue #3648: the loop used to take `_config` (unused) and had no view of the
 * cycle deadline honoured by the outer loop, so on the failure path — which
 * `continue`s straight into the next issue with no sleep — it could keep
 * claiming and fully billing runs of up to `runDurationSeconds` each, long
 * past the planned shutdown time. It was bounded only by
 * `shouldExitOnFailures()` at 10 consecutive failures.
 *
 * Two guards close that: the `endTime` deadline is re-checked before every
 * pass, the first included (Issue #4243: the Priority ladder may cross the
 * target after the outer loop's own `while (now < endTime)` check), and a run
 * of consecutive failures backs off for `sleepInterval` before the next claim
 * — unless no further claim follows (deadline or runway floor reached), when
 * the fresh auth probe and the back-off are skipped (Issue #5544).
 * An isolated failure still continues immediately, so normal scan throughput
 * is unchanged.
 *
 * @param config - Run configuration (supplies the failure back-off interval)
 * @param deps - Injected dependencies
 * @param tracker - Work progress tracker
 * @param endTime - Epoch-millisecond deadline for the current cycle
 */
async function runIssueScanLoop(
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  shouldShutdown: () => boolean = () => false,
  /** The run's shared idle instruments (Issue #925). */
  idleHooks?: IdleHookState,
): Promise<
  {
    exitOuterLoop: boolean;
    spendCeilingReached?: boolean;
    hostDiskLow?: boolean;
    workVolumeFaulted?: boolean;
    /** Guest memory stayed low, so the run must end (Issue #6162). */
    guestMemoryLow?: boolean;
    /**
     * Whether a scan completed an eligibility pass — `findNextIssue`
     * returned `null` after considering the backlog (Issue #437). `false`
     * means the loop stopped before its next claim (deadline, runway floor,
     * shutdown, drain) without ever evaluating the work, so nothing refused
     * it and the idle-inversion escalation must not fire.
     */
    eligibilityScanCompleted?: boolean;
    /**
     * The repositories that pass was never shown (Issue #898). Always empty
     * for the serial loop — one slot shares no clone, so it excludes
     * nothing; the pool sets it from its in-flight registry.
     */
    scanExcludedRepos?: readonly string[];
  }
> {
  /**
   * One exactly-once post-run callback guard per scan (Issue #806). The
   * serial loop dispatches from three places — the success release, the
   * failure release, and the pre-release exit-threshold branch — and each
   * claim must reach the callback layer once.
   */
  const callbackGuard = new IssueCallbackGuard();

  // Concurrent slots (Issue #4177, part of #4168): above one slot the pool
  // takes over. At the default of 1 the serial loop below runs unchanged —
  // exactly today's call sequence, including its shutdown timing (Issue
  // #4182 keeps single-slot behaviour byte-for-byte).
  if (config.maxConcurrentIssues > 1) {
    return await runIssueScanPool(
      config,
      deps,
      tracker,
      endTime,
      shouldShutdown,
      idleHooks,
    );
  }
  await deps.resetRepoFailures();
  // Issue #925: the serial loop is a one-slot pool, so it opens the same
  // idle span its pooled siblings do — scanning and finding nothing is idle
  // here too. Closed on every exit below, so the span never outlives the
  // scan, and never books time spent elsewhere in the cycle against it.
  noteSlotActivity("serial", "idle", deps.now());

  /** Consecutive failures within this scan loop, for the back-off. */
  let consecutiveFailures = 0;
  let iteration = 0;

  // Claim-runway floor for this cycle (Issues #4304/#425), measured against
  // the finish deadline when a timeline is set (Issue #4245) and otherwise
  // the supervisor hard cap — never the cycle deadline. Resolved once;
  // applied before every claim below.
  const runwayFloor = resolveClaimRunwayFloor({
    minClaimRunwaySeconds: deps.minClaimRunwaySeconds ?? 0,
    hardCap: anchorClaimCapToFinish(
      deps.claimHardCap,
      config.claudeKillAfterSeconds,
    ),
  });
  if (runwayFloor.inertReason) {
    deps.log(`Claim-runway floor: ${runwayFloor.inertReason}`);
  }
  // Issues this cycle deferred for the adaptive floor (Issue #245), so the
  // next scan offers a different candidate rather than the same one.
  const deferredClaims = new Set<string>();
  /** Consecutive scans that re-offered an already-deferred issue. */
  let reofferedDeferred = 0;
  /**
   * Set once a scan has considered the whole backlog and come up empty
   * (Issue #437) — the only state in which "the claim scan refused this
   * work" is a claim the idle-inversion escalation may make.
   */
  let eligibilityScanCompleted = false;
  /** Set when guest memory stayed low and the run must end (Issue #6162). */
  let guestMemoryLow = false;

  while (true) {
    // Deadline gate (Issues #3648/#397): never claim another billed issue run
    // once the cycle's planned shutdown time has passed. It applies on EVERY
    // pass, the first included (Issue #4243): the outer loop checks the
    // deadline before the Priority ladder, and the ladder runs between that
    // check and this scan and may cross the target, so the first pass is no
    // longer in time by construction. It stops *new claims* only — a claim
    // already taken keeps its full budget (Issue #420).
    const stop = serialClaimStop(deps, endTime, runwayFloor);
    // Minimum-runway floor (Issues #4304/#425/#4245): a claim the finish
    // deadline (or, with no timeline, the supervisor hard cap) will end
    // before setup finishes is not taken. Measured against that instant,
    // not the one-hour cycle — cycle runway stopped bounding an execute
    // at #420. Applies on EVERY pass, including the outer loop's re-entry
    // after a success.
    if (stop) {
      deps.log(
        stop === "hard-cap"
          ? `Issue scan loop stopping before the next claim: ${
            hardCapRunwaySeconds(runwayFloor, deps.now())
          }s of runway left to ${
            claimRunwayBoundPhrase(runwayFloor)
          }, below the ` +
            `${runwayFloor.floorSeconds}s claim floor (Issues #4304/#425).`
          : "Issue scan loop reached the cycle deadline — stopping before the next claim.",
      );
      break;
    }
    // Issue #6162: before the completion pass too, which also starts an agent.
    const memory = await guestMemoryPreClaim(
      deps,
      "",
      () => shouldShutdown() || deps.now() >= endTime,
    );
    if (memory === "waited") continue;
    if (memory === "stopped") {
      deps.log(
        "Issue scan loop stopping before the next claim: shutdown or the " +
          "cycle deadline arrived while waiting for guest memory (Issue #6162).",
      );
      break;
    }
    if (memory === "low") {
      warnOf(deps)(GUEST_MEMORY_END_RUN_MESSAGE);
      guestMemoryLow = true;
      break;
    }
    iteration++;

    // Issue #2662: keep the prefetch-served listings current for this scan.
    await refreshFleetPrPrefetch(deps);

    if (await runCompletionPass(config, deps, tracker, endTime, "serial")) {
      continue;
    }

    // Find next issue
    const findResult = await deps.findNextIssue({
      excludeIssues: deferredClaims,
    });
    if (!findResult.ok) {
      // Rate limit or error during find
      deps.logError(`Issue scanning error: ${findResult.error.message}`);
      break;
    }

    const issue = findResult.value;
    if (issue === null) {
      // No more issues — the backlog was evaluated and refused (Issue #437).
      eligibilityScanCompleted = true;
      break;
    }
    tracker.recordIssueSeen();

    // Adaptive claim floor (Issue #245): an issue already known to be a long
    // job is left for a cycle that can host a real execute, and the scan
    // moves on to the next candidate rather than parking the loop.
    if (deferredClaims.has(issueClaimKey(issue.repo, issue.issueNumber))) {
      reofferedDeferred++;
      if (reofferedDeferred > MAX_DEFERRED_REOFFERS) {
        deps.logError(
          `Issue scan loop stopping: the scan re-offered deferred issue ` +
            `${issue.repo}#${issue.issueNumber} ${reofferedDeferred} times, ` +
            `so the adaptive claim floor (Issue #245) cannot advance to ` +
            `another candidate.`,
        );
        break;
      }
      await deps.sleep(Math.max(1, config.sleepInterval) * 1000);
      continue;
    }
    reofferedDeferred = 0;
    if (
      await deferClaimForAdaptiveFloor(
        deps,
        issue,
        runwayFloor,
        deferredClaims,
        (message) => deps.log(message),
      )
    ) {
      continue;
    }

    // Issue #3138: stamp the worker build on the claim-time log line so an
    // outdated host is detectable and a duplicate-PR miss can be attributed
    // to the exact build that claimed the issue.
    deps.log(
      `Processing issue ${issue.repo}#${issue.issueNumber}: ${issue.issueTitle} ` +
        `[${formatBuildStamp(resolveWorkerBuildInfo())}]`,
    );
    await deps.setStatusWorking(`${issue.repo}#${issue.issueNumber}`);

    // Issue #3760: stop any heartbeat interval a previous claim's processor
    // failed to close before this claim reseeds the write-repo allowlist —
    // left running, the leaked interval's marker refreshes are refused
    // indefinitely and sibling hosts' stuck-detection can steal that issue.
    if (deps.sweepLeakedHeartbeats) {
      await deps.sweepLeakedHeartbeats();
    }

    // Issue #460: record the claim before the run, not after it. The
    // outcome does not change the fact that this repo was served.
    tracker.recordClaim(issue.repo);
    // Process the issue. The claim time bounds the post-run callback
    // context (Issue #806); a throw takes the failure/always path exactly
    // once and then propagates as before.
    const claimedAtEpochMs = deps.now();
    // Issue #855: fleet-level claim/busy/outcome counters. The claim is
    // recorded before the run, matching `tracker.recordClaim` above.
    recordFleetClaim();
    // Process the issue
    beginBusy("serial", deps.now());
    // Issue #925: the serial loop is a one-slot pool, so it books its
    // occupied slot-seconds the same way the pool's slots do.
    noteSlotActivity("serial", "claim", deps.now());
    noteClaimStarted(deps, tracker);
    let processResult;
    try {
      tracker.recordClaimAttempt();
      processResult = await processSerialIssueWithFinishDrain(
        issue,
        endTime,
        config,
        deps,
        callbackGuard,
      );
      if (processResult === undefined) return { exitOuterLoop: false };
    } catch (thrown) {
      // Issue #1222: a throw is a terminal run, so it releases its claim —
      // the same unassign-and-clear the ordinary failure path makes. Without
      // it the heartbeat stopped (the pipeline and `runWithRouteClaim` both
      // stop it in a `finally`) but the assignee stayed, so every host read
      // the issue as a live claim until the 30-minute
      // assigned-without-heartbeat recovery freed it. The slot pool's own
      // catch has done this since Issue #4178; this is the serial loop's.
      //
      // Released unconditionally: `claimNotHeld` (Issue #1139) travels on a
      // *returned* result, and every stand-down — the pipeline's setup phase
      // and all three pre-pipeline routes — returns rather than throws, so a
      // throw reaching here never carries one.
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      // The release states what happened (Issue #4325) rather than going out
      // blank, and carries the failure/always callbacks exactly once
      // (Issue #806). Covered by `run_core_callbacks_test.ts` and
      // `run_core_throw_release_test.ts` — a sync merge has collapsed this
      // `catch` into the `finally` below twice, silently.
      const thrownOutcome = deriveRunOutcome({
        success: false,
        phase: "serial",
        reason: message,
        elapsedSeconds: Math.max(0, deps.now() - claimedAtEpochMs) / 1000,
      });
      await releaseIssueClaim(
        deps,
        issue.repo,
        issue.issueNumber,
        thrownOutcome,
        {
          result: "failure",
          startedAtEpochMs: claimedAtEpochMs,
          guard: callbackGuard,
          outcome: thrownOutcome,
          phase: "serial",
          // Issue #5296: the run may already have launched an agent.
          telemetryAbsentReason: "run_unreported",
        },
      );
      throw thrown;
    } finally {
      // In a `finally` so a throw cannot leave the stream marked busy
      // for the rest of the run, which would read as 100% utilisation.
      tracker.overhead?.claimEnded(deps.now());
      endBusy("serial", deps.now());
      noteSlotActivity("serial", "idle", deps.now());
    }
    // The run outcome (Issue #4325) rides the claim release so the comment
    // states what happened; absent when the run never ran (skip).
    const runOutcome = processResult.ok
      ? processResult.value.outcome
      : undefined;
    /**
     * The run stood down without ever holding the claim (Issue #1139), so
     * there is nothing of ours to release — and under the fleet's shared
     * login an unassign here would strip the holder's claim.
     */
    const claimNotHeld = processResult.ok &&
      processResult.value.claimNotHeld === true;
    /** What this run reports to the post-run callbacks (Issue #806). */
    const ran = (result: "success" | "failure"): TerminalRun =>
      withProcessCallbackFacts({
        result,
        startedAtEpochMs: claimedAtEpochMs,
        guard: callbackGuard,
      }, processResult);

    if (processResult.ok && processResult.value.success) {
      // Success path
      noteIssueProcessed(deps, issue, "success");
      tracker.recordSuccess();
      // Issue #2427: a successful claim resets the scan cursor to the
      // start-of-cycle position so the next cycle dispatches from
      // Priority 1. Best-effort — a failure here must not abort the loop.
      if (deps.resetScanCursor) {
        try {
          await deps.resetScanCursor();
        } catch (cursorErr) {
          deps.log(
            `Scan cursor reset failed (continuing): ${
              cursorErr instanceof Error ? cursorErr.message : String(cursorErr)
            }`,
          );
        }
      }
      await deps.resetFailures();
      await deps.setStatusSuccess();
      await deps.recordRepoSuccess(issue.repo);
      // Issue #2670: release the claim (unassign + clear heartbeat) so a
      // completed issue is never left assigned to the worker.
      await releaseIssueClaim(
        deps,
        issue.repo,
        issue.issueNumber,
        runOutcome,
        ran("success"),
      );
      deps.log(`Successfully processed ${issue.repo}#${issue.issueNumber}`);
      break; // Exit inner loop, earn normal sleep
    }

    // Skip path — issue was not available (claim rejected, already assigned)
    // Record cooldown so findNextIssue doesn't return the same issue, but
    // don't track as a failure (no circuit breaker / repo failure impact).
    const skipped = processResult.ok && processResult.value.skipped;
    if (skipped) {
      noteIssueProcessed(
        deps,
        issue,
        "skip",
        undefined,
        processResult.ok ? processResult.value.claimRefusal : undefined,
      );
      await deps.recordIssueCooldown(
        issue.repo,
        issue.issueNumber,
        processResult.ok ? processResult.value.failureKind : undefined,
      );
      // Issue #2670: release any claim taken before the skip — unless this
      // run never held one (Issue #1139), in which case the assignment on
      // the issue belongs to the host that does.
      await releaseIssueClaim(
        deps,
        issue.repo,
        issue.issueNumber,
        runOutcome?.kind === "claim_stale" &&
          runOutcome.reason === "work_already_merged"
          ? runOutcome
          : undefined,
        undefined,
        { claimNotHeld },
      );
      continue;
    }

    // Failure path (detailed reason already logged by processIssue).
    // Timeout-class failures feed the escalating cooldown (Issue #4304) so
    // the same doomed issue cannot burn consecutive hourly cycles.
    noteIssueProcessed(
      deps,
      issue,
      "failure",
      fleetFailureClass(processResult.ok ? processResult.value : undefined),
    );
    await deps.recordIssueCooldown(
      issue.repo,
      issue.issueNumber,
      processResult.ok ? processResult.value.failureKind : undefined,
    );
    await deps.trackFailure(`issue|${issue.repo}|${issue.issueNumber}`);
    await deps.setStatusFailure();
    await deps.recordRepoFailure(issue.repo, issue.issueNumber);

    // Check exit threshold
    const shouldExit = await deps.shouldExitOnFailures();
    if (shouldExit) {
      // The run still terminated in failure, so its callbacks fire before
      // the loop unwinds (Issue #806).
      await dispatchIssueCallbacks(
        deps,
        issue.repo,
        issue.issueNumber,
        ran("failure"),
      );
      noteSlotRetired("serial", deps.now());
      return { exitOuterLoop: true, eligibilityScanCompleted };
    }

    // Issue #2670 (root cause of incident #2648): the failure path used to
    // call `clearHeartbeat()` only, which invalidated the marker but left the
    // issue assigned to the worker, blocking all future pickup. Release the
    // full claim (unassign + clear heartbeat) instead.
    await releaseIssueClaim(
      deps,
      issue.repo,
      issue.issueNumber,
      runOutcome,
      ran("failure"),
      { claimNotHeld },
    );

    // Scan continuation (Issue #3648): the failure path used to `continue`
    // with no sleep, so a systematically failing repo was re-attempted
    // immediately — each attempt a fully billed run. Back off once failures
    // become consecutive; a single isolated failure still continues straight
    // to the next issue so normal throughput is unaffected.
    consecutiveFailures++;
    // The loop top stops the scan, so a pass that will not claim again skips
    // the auth probe and the back-off (Issue #5544).
    if (serialClaimStop(deps, endTime, runwayFloor)) continue;

    // Auth-outage breaker (Issue #4167): after two consecutive claim
    // failures, one fresh (uncached) auth probe decides whether the
    // credential died mid-cycle. Dead credential → one loud line and stop
    // claiming; the next cycle's health gate re-checks, so recovery is
    // automatic once auth returns. A healthy probe costs a few seconds on
    // an already-failing streak and the loop continues unchanged.
    if (consecutiveFailures >= 2 && deps.recheckAgentAuth) {
      const probe = await deps.recheckAgentAuth();
      if (probe.authFailed) {
        deps.logError(
          `ACTION REQUIRED: agent credential is failing (fresh auth probe ` +
            `after ${consecutiveFailures} consecutive claim failures)` +
            (probe.message ? ` — ${probe.message}` : "") +
            `. Stopping claims for this cycle; the next cycle's health ` +
            `gate re-checks automatically.`,
        );
        noteSlotRetired("serial", deps.now());
        return { exitOuterLoop: true, eligibilityScanCompleted };
      }
    }

    const backoffMs = Math.max(0, config.sleepInterval) * 1000;
    if (consecutiveFailures >= 2 && backoffMs > 0) {
      deps.log(
        `${consecutiveFailures} consecutive issue failures — backing off ${
          backoffMs / 1000
        }s before the next claim.`,
      );
      await deps.sleep(backoffMs);
    }
    continue;
  }

  noteSlotRetired("serial", deps.now());
  return { exitOuterLoop: false, eligibilityScanCompleted, guestMemoryLow };
}

/**
 * Why the serial scan will not take another claim, if it will not: the cycle
 * deadline, else the claim-runway floor (Issue #5544). One owner for the loop
 * top and the failure path, so the back-off never outlives the loop.
 */
function serialClaimStop(
  deps: RunCoreDeps,
  endTime: number,
  runwayFloor: ClaimRunwayFloor,
): "deadline" | "hard-cap" | undefined {
  if (deps.now() >= endTime) return "deadline";
  if (belowClaimRunwayFloor(runwayFloor, deps.now())) return "hard-cap";
  return undefined;
}

// ---------------------------------------------------------------------------
// Concurrent issue slots (Issue #4177, part of #4168)
// ---------------------------------------------------------------------------

/**
 * Pool-wide state shared by every slot. Deno is single-threaded, so the
 * counters here are only ever mutated between awaits — no lost updates —
 * but the *policy* is deliberately pool-wide: N slots must not multiply
 * the failure budget, and a stop signal from any slot stops them all.
 */
/** Detect the primary GitHub rate-limit message variants we treat as
 *  self-healing (Issue #1523, #1780, #42). Single-sourced in
 *  `primary_quota_latch.ts` so the chokepoint latch and the cycle loop pause
 *  on exactly the same signal; re-exported here for existing importers. */
export { isPrimaryRateLimitMessage };

/** Grace past the cycle deadline for an agent-backed handler's watchdog (Issue #4369). */
export const AGENT_HANDLER_GRACE_MS = 5 * 60 * 1000;

/**
 * The absolute ceiling, from dispatch, on re-arming a handler whose agent is
 * still making progress (Issue #2720) — one full default agent budget
 * (`claude_timeout`). Never below the handler's base hard timeout, so the
 * re-arm only ever adds time.
 */
export const HANDLER_PROGRESS_CEILING_MS = OPERATIONAL_DEFAULTS.claudeTimeout *
  1000;

/**
 * Allowance in seconds for Planning Mode's **post-agent tail** (Issue #62).
 *
 * Planning does not finish when its agent returns: the Failure-Detection gate
 * re-reads every published sub-issue over the network, and the model-driven
 * self-repair then costs roughly one ~20 s Claude call per offending
 * sub-issue. Ten minutes covers a gate sweep plus a repair across a large
 * plan's fan-out (~25 sub-issues) — beyond that the watchdog should still
 * fire. Observed on GRQ-validation#835: planning ~5 min, repair ~18 s × 8
 * ≈ 2.5 min, abandoned by the 600 s floor with the repair 6/8 done.
 */
export const PLANNING_TAIL_SECONDS = 600;

/**
 * The floor a handler's watchdog budget may never drop below (Issue #62): the
 * timeout of the agent the handler wraps plus the allowance for the work it
 * does after that agent returns.
 *
 * The invariant this establishes is that a handler budget can never be smaller
 * than the agent timeout it is meant to contain. Before this, Planning Mode's
 * budget fell back to the flat `handlerTimeoutSeconds` (600 s) late in a cycle
 * — one third of planning's own 1800 s agent timeout — and the watchdog
 * abandoned the handler mid-repair.
 */
export function agentHandlerFloorMs(
  agentTimeoutSeconds: number,
  postAgentTailSeconds: number,
): number {
  return Math.max(0, agentTimeoutSeconds + postAgentTailSeconds) * 1000;
}

/**
 * The watchdog's hard timeout for one handler (Issue #4369): the flat
 * `handlerTimeoutSeconds` for a non-agent handler; for an agent-backed one,
 * at least that but otherwise the time left in the cycle plus a grace, so a
 * legitimately long agent run is never abandoned mid-flight while the cycle
 * still has room.
 *
 * `agentFloorMs` (Issue #62) raises that lower bound for an agent-backed
 * handler that declares one — `agentHandlerFloorMs()` of the agent timeout it
 * wraps plus its post-agent tail. Late in a cycle `endTime - now` is small and
 * the budget used to collapse onto the flat 600 s, which is smaller than the
 * agent timeout being wrapped. Non-agent handlers are unaffected: they keep
 * exactly the flat budget.
 */
export function handlerHardTimeoutMs(
  handlerTimeoutSeconds: number,
  agentBacked: boolean,
  endTime: number,
  now: number,
  agentFloorMs = 0,
): number {
  const flat = handlerTimeoutSeconds * 1000;
  if (!agentBacked) return flat;
  return Math.max(flat, agentFloorMs, endTime - now + AGENT_HANDLER_GRACE_MS);
}

/**
 * Dispatch one Priority-1.x handler: watchdog, `gh`-call attribution, wall
 * time, and error classification.
 *
 * Extracted by Issue #213 so the serial ladder and the concurrent
 * maintenance lane run a handler in exactly the same way — a lane that
 * dropped the watchdog, the telemetry or the rate-limit classification would
 * be a second, quietly divergent dispatcher.
 *
 * Never throws: a primary rate limit comes back as `rate-limit-error` so the
 * caller decides whether to re-throw (serial) or carry it out of the lane.
 *
 * @param handler - The dispatch-table entry to run.
 * @param config - Run configuration (watchdog budgets).
 * @param deps - Injected dependencies.
 * @param tracker - Work progress tracker; a processed handler flips it.
 * @param endTime - Epoch-millisecond deadline for the current cycle.
 * @param logPrefix - Prepended to this handler's own log lines, e.g. `[m1] `.
 */
async function executePriorityHandler(
  handler: PriorityHandler,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  logPrefix = "",
): Promise<PriorityDispatchOutcome> {
  const handlerStartMs = deps.now();
  // Issue #1845: attribute this handler's `gh` calls to it. Async-scoped
  // (Issue #213) so the lane and the pool do not cross-credit each other.
  return await withPriorityContext(handler.name, async () => {
    try {
      deps.log(`${logPrefix}Priority ${handler.priority}: ${handler.name}`);
      // Issue #2473: bound the handler with a watchdog so a hung
      // `gh`/network call cannot freeze the whole dispatch loop. On a
      // hard timeout the loop logs a `[watchdog]` line and proceeds to
      // the next priority instead of awaiting forever. A rejection
      // (e.g. a primary rate-limit error) propagates unchanged to the
      // catch below, preserving the existing re-throw.
      // Agent-backed handlers (Issue #4369) are bounded by the cycle
      // deadline plus a grace, not the flat handler timeout: a CI-fix
      // or planning agent legitimately runs 10–60 min, and abandoning
      // it at 600 s left it running detached (observed live: it was
      // then SIGTERMed at run end, misread as a rate limit, and
      // relaunched after "Run complete").
      // Issue #62: a handler that keeps working after its agent
      // returns (planning's Failure-Detection gate and self-repair)
      // also carries a floor, so its budget is never smaller than the
      // agent timeout it wraps plus that tail's allowance.
      const dispatchNowMs = deps.now();
      const hardTimeoutMs = handlerHardTimeoutMs(
        config.handlerTimeoutSeconds,
        handler.agentBacked === true,
        endTime,
        dispatchNowMs,
        handler.agentFloorMs,
      );
      // Issue #58: hand the handler the instant the watchdog will
      // abandon it, derived from the very budget armed below so the
      // two cannot drift. A handler doing bounded post-work (the
      // Failure-Detection self-repair) stops cleanly and defers what it
      // cannot finish instead of being killed mid-way.
      const handlerDeadlineEpochMs = dispatchNowMs + hardTimeoutMs;
      // Issue #2720: every agent this dispatch starts is stamped with its
      // owner, so an abandonment terminates this handler's runs only —
      // never an issue slot's beside it.
      const owner = newAgentRunOwner(handler.name);
      // Issue #2720: while the handler's own agent is still working, the
      // hard timeout is re-armed on the issue path's progress-extension
      // policy, up to an absolute ceiling.
      const handlerCeilingMs = dispatchNowMs +
        Math.max(hardTimeoutMs, HANDLER_PROGRESS_CEILING_MS);
      // A maintenance grant stops at the finish deadline less the reserve
      // when that instant is nearer than the handler's own ceiling (Issue
      // #4245). With no timeline the handler ceiling is unchanged.
      const finishCeiling = finishDeadlineBounds(
        config.claudeKillAfterSeconds,
      )?.ceilingMs;
      const ceilingMs = finishCeiling === undefined
        ? handlerCeilingMs
        : Math.min(handlerCeilingMs, finishCeiling);
      let abandonReason: string | undefined;
      const extend = (): number => {
        const policy = config.handlerProgressExtension;
        if (!policy || !deps.agentRunActivity) return 0;
        const nowMs = deps.now();
        const decision = decideHandlerExtension({
          nowMs,
          activity: deps.agentRunActivity(owner.id),
          landing: handlerLandingStep(owner.id),
          ceilingMs,
        }, policy);
        if (decision.action === "kill") {
          abandonReason = decision.reason;
          return 0;
        }
        const grantMs = decision.newDeadlineMs - nowMs;
        deps.log(
          `${logPrefix}[watchdog] Priority ${handler.priority} (${handler.name}) ` +
            `still making progress — ${decision.reason}; deadline extended ` +
            `by ${Math.round(grantMs / 1000)}s`,
        );
        return grantMs;
      };
      const run = () =>
        runAsAgentRunOwner(
          owner,
          () => handler.execute({ deadlineEpochMs: handlerDeadlineEpochMs }),
        );
      const watch = await runWithWatchdog(
        // Issue #6090: agent-backed handlers log the run pressure line too.
        () =>
          handler.agentBacked === true && deps.withRunPressureTicks
            ? deps.withRunPressureTicks(run)
            : run(),
        {
          hardTimeoutMs,
          softTimeoutMs: config.handlerSoftTimeoutSeconds * 1000,
          now: deps.now,
          delay: deps.watchdogDelay ??
            ((ms) => new Promise((r) => setTimeout(r, ms))),
          extend,
          onTimeout: () => {
            // Issue #2720: name what was abandoned and why, so the line
            // can be diagnosed without piecing the log together.
            const workItem = owner.workItem ? ` on ${owner.workItem}` : "";
            const why = abandonReason ? ` (${abandonReason})` : "";
            // The deadline that expired is the base plus every extension
            // already granted (Issue #4173), not the base alone.
            const expiredSeconds = Math.round(
              (deps.now() - dispatchNowMs) / 1000,
            );
            deps.logError(
              `${logPrefix}[watchdog] Priority ${handler.priority} (${handler.name}) ` +
                `exceeded hard timeout ${expiredSeconds}s` +
                `${workItem}${why} ` +
                `— abandoning handler and continuing to next priority`,
            );
            // Nothing runs detached (Issue #4369): the agent the
            // abandoned handler spawned is terminated, and its retry
            // loop will not relaunch it.
            if (deps.terminateActiveAgentRuns) {
              // Issue #55: a handler abandonment is transient — clear
              // the terminating flag once its agents are dead so the
              // next priority can still launch its own agent.
              // Issue #2720: scoped to this handler's own runs.
              deps.terminateActiveAgentRuns(
                `handler ${handler.name} abandoned by the watchdog`,
                { keepTerminating: false, owner: owner.id },
              ).catch(() => {});
            }
          },
          onSoftWarning: (durationMs) =>
            deps.log(
              `${logPrefix}[watchdog] Priority ${handler.priority} (${handler.name}) ` +
                `slow: completed in ${Math.round(durationMs / 1000)}s ` +
                `(soft threshold ${config.handlerSoftTimeoutSeconds}s)`,
            ),
        },
      );
      if (watch.outcome === "timedout") {
        // Skip this handler this cycle; the caller advances to the next.
        return { kind: "completed" };
      }
      const result = watch.value!;
      if (result.ok && result.value) {
        const handlerResult = result.value as PriorityHandlerResult;
        if (handlerResult.processed) {
          tracker.scanHadSuccess = true;
        }
        if (handlerResult.rateLimited) {
          deps.log(`${logPrefix}Rate limit detected during ${handler.name}`);
          return { kind: "rate-limited" };
        }
      }
      return { kind: "completed" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Issue #1921: a thrown primary rate-limit error must
      // short-circuit the priority dispatch loop. Handed back so the
      // caller's rate-limit path owns the pause logic — without this,
      // each subsequent priority retries `gh` against an exhausted
      // quota and emits a noisy ERROR line per priority.
      if (isPrimaryRateLimitMessage(message)) {
        return {
          kind: "rate-limit-error",
          error: err instanceof Error ? err : new Error(message),
        };
      }
      deps.logError(
        `${logPrefix}Error in priority ${handler.priority} (${handler.name}): ${message}`,
      );
      return { kind: "completed" };
    } finally {
      // Issue #4299: wall time per priority, whatever the outcome.
      recordStepDuration(handler.name, deps.now() - handlerStartMs);
    }
  });
}

/** Dispatch completion work through the existing watchdog and slot owner. */
async function runCompletionPass(
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  slotId: string,
): Promise<boolean> {
  if (!deps.processCompletionWork) return false;
  return await runSlotPrPass(
    {
      priority: 1.59,
      name: "Completion Mode",
      agentBacked: true,
      execute: deps.processCompletionWork,
    },
    config,
    deps,
    tracker,
    endTime,
    slotId,
  );
}

/**
 * How long the slots leave the PR Feedback scan alone after one that serviced
 * nothing (Issue #6205). The scan reads the comments and reviews of every open
 * fleet PR, and an idle slot comes round every `sleepInterval`.
 */
export const SLOT_PR_FEEDBACK_RESCAN_MS = 5 * 60_000;

/**
 * Service one waiting change request or PR comment from a free issue slot
 * (Issue #6205). The maintenance lane asks once per run, so feedback that
 * arrives later used to wait for the next run while slots took new issues.
 *
 * One slot scans at a time, and a scan that serviced nothing (none waiting, or
 * the one found is leased, cooling or capped) holds the next one off for
 * {@link SLOT_PR_FEEDBACK_RESCAN_MS}, so the slot goes on to claim.
 *
 * @returns Whether an agent may have run (feedback serviced, or a long pass):
 *   the caller then re-checks its stops and guards before it claims anything
 */
async function runSlotPrFeedbackPass(
  handler: PriorityHandler | undefined,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  slotId: string,
  scan: SlotPrFeedbackScan,
): Promise<boolean> {
  const startedMs = deps.now();
  if (!handler || scan.running || startedMs < scan.notBeforeMs) return false;
  scan.running = true;
  let processed = false;
  /** Long enough to have run an agent, rather than only looked. */
  const ranLong = () => deps.now() - startedMs >= 60_000;
  try {
    processed = await runSlotPrPass(
      handler,
      config,
      deps,
      tracker,
      endTime,
      slotId,
    );
    return processed || ranLong();
  } finally {
    scan.running = false;
    // A short pass is held off whatever it reported, so a PR that is never
    // retired cannot spin a slot.
    if (!processed || !ranLong()) {
      scan.notBeforeMs = deps.now() + SLOT_PR_FEEDBACK_RESCAN_MS;
    }
  }
}

/** Run one PR pass on an issue slot; returns whether it serviced a PR. */
async function runSlotPrPass(
  handler: PriorityHandler,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  slotId: string,
): Promise<boolean> {
  let processed = false;
  const outcome = await executePriorityHandler(
    {
      ...handler,
      execute: async () => {
        const result = await handler.execute();
        processed = result.ok && result.value?.processed === true;
        return result;
      },
    },
    config,
    deps,
    tracker,
    endTime,
    `[${slotId}] `,
  );
  if (outcome.kind === "rate-limit-error") throw outcome.error;
  if (outcome.kind === "rate-limited") return false;
  return processed;
}

/**
 * Run the deferred agent-backed maintenance passes beside the issue-scan
 * pool (Issue #213).
 *
 * One pass at a time — the lane is a single extra agent alongside the N
 * issue slots, not another pool — and every pass leases the repository it
 * selects from `registry`, the pool's own in-flight registry. That lease is
 * what makes the concurrency safe: a slot and a maintenance pass otherwise
 * share the single `${WORK_DIR}/<repo>` clone, and `setupRepo` opens with
 * `reset --hard` + `clean -fd`.
 *
 * A shutdown bounds the lane exactly as it bounds the pool's drain: no new
 * pass starts once SIGTERM has landed, and a pass still running
 * `slotDrainGraceSeconds` after it is abandoned — its agent terminated —
 * rather than keeping the cycle's final await pending for the rest of the
 * hour.
 *
 * Never throws. A primary rate limit is returned so the caller can re-throw
 * it once the pool has drained too, exactly as the pool's own is.
 */
async function runMaintenanceLane(
  handlers: readonly PriorityHandler[],
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  registry: InFlightRepoRegistry,
  shouldShutdown: () => boolean,
): Promise<{ rateLimitError?: Error }> {
  const prefix = `[${MAINTENANCE_LANE_SLOT_ID}] `;
  const broker: MaintenanceLaneBroker = {
    // `maintenance: true` so nothing downstream mistakes the lane's hold for
    // a claimed issue — `ref` is a PR number, not an issue number. Only a
    // pass servicing a PR opts in to `reserve` (Issue #2793).
    tryAcquire: (repo, ref, options) =>
      registry.tryAcquire(repo, ref, MAINTENANCE_LANE_SLOT_ID, {
        maintenance: true,
        reserve: options?.reserve === true,
      }),
    // A lane lease is repository-wide (Issue #1091), so it is given back
    // through the lease path rather than the per-stream one.
    release: (repo) => registry.releaseRepoLease(repo),
  };
  deps.log(
    `${prefix}Maintenance lane: ${handlers.length} agent-backed pass(es) ` +
      `(${handlers.map((h) => h.name).join(", ")}) running beside the ` +
      `issue scan pool (Issue #213)`,
  );
  return await runInMaintenanceLane(broker, async () => {
    let fullSequence = true;
    for (const handler of handlers) {
      // A shutdown stops the lane taking on more work, just as it stops a
      // slot claiming another issue.
      if (shouldShutdown()) {
        deps.log(
          `${prefix}stop reason=shutdown — ${handler.name} and any pass ` +
            `after it defer to the next run.`,
        );
        fullSequence = false;
        break;
      }
      // The lane never starts a pass past the cycle deadline: an
      // agent-backed watchdog budget is `endTime - now` plus a grace, so a
      // pass started late would run on borrowed time the drain must wait for.
      if (deps.now() >= endTime) {
        deps.log(
          `${prefix}stop reason=deadline — cycle deadline reached; ` +
            `${handler.name} and any pass after it defer to the next cycle.`,
        );
        fullSequence = false;
        break;
      }
      const dispatch = executePriorityHandler(
        handler,
        config,
        deps,
        tracker,
        endTime,
        prefix,
      );
      const bounded = await raceShutdownGrace(
        dispatch,
        deps,
        shouldShutdown,
        finishDrainBound(config.claudeKillAfterSeconds),
      );
      if (bounded.outcome === "abandoned") {
        // Loud, not silent: the pass is unfinished and its agent is killed.
        if (bounded.why === "finish-deadline") {
          deps.log(
            `${prefix}${handler.name} released on schedule: the finish ` +
              `deadline was reached`,
          );
        } else {
          deps.logError(
            `${prefix}stop reason=shutdown — drain grace elapsed while ` +
              `${handler.name} was still running; abandoning the pass and ` +
              `terminating its agent. The PR is picked up again next run.`,
          );
        }
        if (deps.terminateActiveAgentRuns) {
          await deps.terminateActiveAgentRuns(
            `maintenance lane pass ${handler.name} abandoned at shutdown`,
            { keepTerminating: true },
          ).catch(() => {});
        }
        fullSequence = false;
        break;
      }
      const outcome = bounded.value;
      if (outcome.kind === "rate-limit-error") {
        return { rateLimitError: outcome.error };
      }
      if (outcome.kind === "rate-limited") {
        fullSequence = false;
        break;
      }
    }
    // A cut-short sequence (shutdown, deadline, rate limit) makes no further
    // GitHub calls; its reservations wait for the next cycle or the TTL.
    if (fullSequence) {
      const rateLimitError = await releaseClosedReservations(
        deps,
        registry,
        prefix,
      );
      if (rateLimitError) return { rateLimitError };
    }
    return {};
  });
}

/**
 * Drop each lane reservation whose reserving PR is closed or merged — the
 * only positive signal that it no longer needs the repository (Issue #2795).
 *
 * A pass that skipped the PR this cycle (it picked a PR elsewhere, or failed
 * before its lease) says nothing, so absence never drops a reservation. Green
 * checks are no signal either: the PR-feedback and merge-conflict passes
 * reserve PRs whose checks are often green. An open, unknown or unreadable
 * PR keeps its reservation until its ref wins the lease or the TTL lapses;
 * an unreadable one is a WARNING, since the TTL still bounds it.
 *
 * A primary rate limit stops the reads and is returned, so the lane hands it
 * back like a pass's own (Issue #1921) rather than retrying `gh` per repo.
 */
async function releaseClosedReservations(
  deps: RunCoreDeps,
  registry: InFlightRepoRegistry,
  prefix: string,
): Promise<Error | undefined> {
  if (!deps.isReservingPrClosed) return undefined;
  for (const { repo, ref } of registry.reservations()) {
    let closed: boolean | undefined;
    try {
      closed = await deps.isReservingPrClosed(repo, ref);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isPrimaryRateLimitMessage(message)) {
        return error instanceof Error ? error : new Error(message);
      }
      warnOf(deps)(
        `${prefix}reservation kept repo=${repo} — could not read the state ` +
          `of ${repo}#${ref}: ${message} (Issue #2795).`,
      );
      continue;
    }
    if (closed === true && registry.releaseReservation(repo, ref)) {
      deps.log(
        `${prefix}reservation released repo=${repo} pr=${ref} — its PR is ` +
          `closed or merged (Issue #2795).`,
      );
    }
  }
  return undefined;
}

/** Await the default serial claim under the same finish bound as pooled claims. */
async function processSerialIssueWithFinishDrain(
  issue: DiscoveredIssue,
  endTime: number,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  callbackGuard: IssueCallbackGuard,
): Promise<Awaited<ReturnType<RunCoreDeps["processIssue"]>> | undefined> {
  const finish = finishDrainBound(config.claudeKillAfterSeconds);
  if (!finish) return await deps.processIssue(issue, endTime, "serial");
  // This registry describes the one serial claim for the shared drain. It
  // does not change serial selection or introduce concurrent processing.
  const registry = new InFlightRepoRegistry(deps.now);
  registry.tryAcquire(issue.repo, issue.issueNumber, "serial", {
    milestone: issue.milestoneTitle,
  });
  let result: Awaited<ReturnType<RunCoreDeps["processIssue"]>> | undefined;
  const processing = trackSlotRun((async () => {
    result = await deps.processIssue(issue, endTime, "serial");
  })());
  try {
    const abandoned = await drainSlots([processing], deps, {
      registry,
      callbackGuard,
      draining: false,
      // Preserve serial shutdown timing; only the new finish contract bounds
      // this claim. The outer serial loop still handles ordinary shutdown.
      shouldShutdown: () => false,
    }, finish);
    return abandoned ? undefined : result;
  } finally {
    registry.release(issue.repo, issue.milestoneTitle);
  }
}

/** Finish instant plus the kill grace and the WIP reserve (Issue #4246). */
function finishDrainBound(killAfterSeconds: number): {
  finishMs: number;
  drainAtMs: number;
} | undefined {
  const bounds = finishDeadlineBounds(killAfterSeconds);
  if (!bounds) return undefined;
  return {
    finishMs: bounds.finishMs,
    drainAtMs: bounds.finishMs +
      finishSessionReserveSeconds(killAfterSeconds) * 1000,
  };
}

/**
 * Await `pass`, abandoning it once a shutdown request has outlived
 * `slotDrainGraceSeconds` (Issue #213), or once the finish deadline plus
 * the kill grace and the WIP reserve has passed (Issue #4246).
 *
 * The shutdown flag and the finish instant are polled on a short **real**
 * timer (the injected `sleep` is a fake clock in tests) while both bounds
 * are measured on the injected clock. At the finish the in-flight agents
 * are terminated so the execute path can checkpoint during the grace.
 */
async function raceShutdownGrace<T>(
  pass: Promise<T>,
  deps: RunCoreDeps,
  shouldShutdown: () => boolean,
  finish?: { finishMs: number; drainAtMs: number },
): Promise<
  | { outcome: "completed"; value: T }
  | { outcome: "abandoned"; why: "shutdown" | "finish-deadline" }
> {
  const graceMs = Math.max(0, deps.slotDrainGraceSeconds ?? 300) * 1000;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let terminatedForFinish = false;
  const completed = pass.then((value) => ({
    outcome: "completed" as const,
    value,
  }));
  const watch = (async () => {
    let shutdownAt: number | undefined;
    while (!settled) {
      const now = deps.now();
      if (
        finish && now >= finish.finishMs && !terminatedForFinish
      ) {
        terminatedForFinish = true;
        deps.log(
          "Finish deadline reached — terminating in-flight agents so they can checkpoint (Issue #4246)",
        );
        if (deps.terminateActiveAgentRuns) {
          await deps.terminateActiveAgentRuns("finish deadline reached", {
            keepTerminating: true,
          }).catch(() => {});
        }
      }
      if (finish && now >= finish.drainAtMs) {
        return {
          outcome: "abandoned" as const,
          why: "finish-deadline" as const,
        };
      }
      if (shouldShutdown()) {
        if (shutdownAt === undefined) shutdownAt = now;
        if (now - shutdownAt >= graceMs) {
          return { outcome: "abandoned" as const, why: "shutdown" as const };
        }
      }
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 50);
      });
    }
    return { outcome: "abandoned" as const, why: "shutdown" as const };
  })();
  const result = await Promise.race([completed, watch]);
  settled = true;
  if (timer !== undefined) clearTimeout(timer);
  return result;
}

/** The pool's shared PR Feedback scan state (Issue #6205). */
interface SlotPrFeedbackScan {
  /** A slot is scanning or servicing feedback now. */
  running: boolean;
  /** Epoch ms before which no slot scans again. */
  notBeforeMs: number;
}

interface SlotPoolState {
  /** Shared by the slots, so one looks for PR feedback at a time. */
  prFeedbackScan: SlotPrFeedbackScan;
  /** Consecutive failures across the whole pool (drives the back-off). */
  consecutiveFailures: number;
  /** Set when any slot decides the outer loop must exit. */
  exitOuterLoop: boolean;
  /** Set when no slot may take another claim (deadline, breaker, exit). */
  draining: boolean;
  /** Repositories currently held by a slot (Issue #4176). */
  registry: InFlightRepoRegistry;
  /**
   * The blank streams this host's slots hold (Issue #2335) — one
   * non-milestone issue per repository per host, so two slots never run two
   * runs inside one blank conversation. Consulted only when
   * `config.enableSessionResume` is on.
   */
  blankStreamLocks: BlankStreamLockRegistry;
  /** Set when the pre-claim spend-ceiling gate tripped (Issue #4180). */
  spendCeilingReached: boolean;
  /** Set once the host-disk guard tripped, so it is logged once (Issue #226). */
  hostDiskLow?: boolean;
  /** Set once the work-volume fault guard tripped (Issue #229). */
  workVolumeFaulted?: boolean;
  /** Set once guest memory stayed low with nothing running (Issue #6162). */
  guestMemoryLow?: boolean;
  /** SIGTERM/SIGINT seen (Issue #4182): no new claims; bounded drain. */
  shouldShutdown: () => boolean;
  /** Effective claim-runway floor for this cycle (Issues #4304/#425). */
  claimFloor: ClaimRunwayFloor;
  /**
   * Issues deferred this cycle by the adaptive floor (Issue #245), keyed
   * `owner/repo#number`. Pool-wide: an issue one slot judged too big for the
   * runway left is too big for its siblings too, and sharing the set keeps
   * the skip logged once per cycle rather than once per slot.
   */
  deferredClaims: Set<string>;
  /**
   * The primary rate-limit error a slot hit mid-run (Issue #4180). The pool
   * drains, then re-throws it so the cycle's existing pause-until-reset
   * path runs exactly as it does for the serial loop.
   */
  rateLimitError?: Error;
  /**
   * Set once any slot's scan considered the backlog and found nothing
   * eligible (Issue #437). A pool that only ever stopped on the deadline,
   * a shutdown or a drain leaves this `false` — it refused nothing, so the
   * idle-inversion escalation has no evidence to escalate.
   */
  /**
   * The claim path's latest refusal of each issue this run, by `repo#n`
   * (Issue #2404). Keyed by issue, not counted per decision: a refused issue
   * is on cooldown for the rest of the run, so this is the set the no-work
   * line's "eligible, none claimable" is talking about.
   */
  claimRefusals: Map<string, string>;
  eligibilityScanCompleted: boolean;
  /**
   * The cycle's exactly-once post-run callback guard (Issue #806), shared by
   * every slot, the slot-level catch and the shutdown drain.
   */
  callbackGuard: IssueCallbackGuard;
  /**
   * The repositories the completed eligibility pass was never shown
   * (Issue #898) — `findOldestIssue`'s `excludeRepos` set at the moment a
   * scan came up empty.
   *
   * Issue #1091 narrowed that to the maintenance lane's whole-repository
   * leases (Issue #213). A slot's hold occupies one work stream, which the
   * scan does evaluate and refuse as `milestone-occupied`, so it belongs in
   * the per-issue skip reasons rather than here.
   *
   * The scan skips a leased repository before any collector runs, so it
   * records no per-issue skip reason for it and the census must not read
   * {@link SlotPoolState.eligibilityScanCompleted} as covering it.
   */
  scanExcludedRepos?: ReadonlySet<string>;
  /**
   * The run's shared idle instruments (Issue #925). A slot that scans and
   * finds nothing runs the same audit / census / filer the end-of-cycle gate
   * runs, against the same tick counter, the same disagreement streak and
   * the same single-flight filer latch. Absent only when the caller supplied
   * none, in which case the slot logs its idle observation and nothing else.
   */
  idleHooks?: IdleHookState;
}

/**
 * The reasons a slot stops looking for work; a stop by any slot that is
 * pool-wide (`deadline`, `exit`) drains every other slot too.
 */
type SlotStop =
  | "deadline"
  | "hard-cap"
  | "no-work"
  | "find-error"
  | "exit"
  | "draining"
  | "shutdown";

/**
 * Run the Priority-2 issue scan as a pool of concurrent slots (Issue #4177).
 *
 * Each slot loops claim → process → release until the deadline, the
 * failure threshold, or no eligible work. What differs from the serial loop
 * is only what concurrency forces:
 *
 * - `findNextIssue` gets the work streams other slots hold (Issues #4176,
 *   #1091), so no two slots share a stream — different milestones of one
 *   repository are worked in parallel, each in its own lane worktree;
 * - the deadline / runway gate runs before EVERY claim in EVERY slot;
 * - the consecutive-failure back-off and `shouldExitOnFailures()` are
 *   pool-wide, so N slots cannot multiply the failure budget;
 * - `exitOuterLoop` from any slot drains the rest: running slots finish,
 *   no new claims;
 * - a slot that succeeds sleeps `sleepInterval` and claims again rather
 *   than retiring (Issue #178) — retiring parked it until every sibling
 *   drained, degrading two slots to one after the first completion;
 * - the pool is fully drained before this returns, so the serial
 *   priorities that follow never overlap with issue work.
 *
 * A slot that throws releases its repo and its claim in `finally` and does
 * not take its siblings down.
 */
async function runIssueScanPool(
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  shouldShutdown: () => boolean = () => false,
  /** The run's shared idle instruments (Issue #925). */
  idleHooks?: IdleHookState,
): Promise<
  {
    exitOuterLoop: boolean;
    spendCeilingReached: boolean;
    hostDiskLow: boolean;
    workVolumeFaulted: boolean;
    /** See the serial loop's field of the same name (Issue #6162). */
    guestMemoryLow: boolean;
    /** See the serial loop's field of the same name (Issue #437). */
    eligibilityScanCompleted: boolean;
    /** See {@link SlotPoolState.scanExcludedRepos} (Issue #898). */
    scanExcludedRepos: readonly string[];
  }
> {
  await deps.resetRepoFailures();
  // Claim-runway floor for this cycle (Issues #4304/#425) — resolved once,
  // applied by slotShouldStop before every claim in every slot, and measured
  // against the finish deadline when a timeline is set (Issue #4245),
  // otherwise the supervisor hard cap, never the cycle deadline.
  const poolRunwayFloor = resolveClaimRunwayFloor({
    minClaimRunwaySeconds: deps.minClaimRunwaySeconds ?? 0,
    hardCap: anchorClaimCapToFinish(
      deps.claimHardCap,
      config.claudeKillAfterSeconds,
    ),
  });
  if (poolRunwayFloor.inertReason) {
    deps.log(`Claim-runway floor: ${poolRunwayFloor.inertReason}`);
  }
  const pool: SlotPoolState = {
    prFeedbackScan: { running: false, notBeforeMs: 0 },
    consecutiveFailures: 0,
    exitOuterLoop: false,
    draining: false,
    registry: deps.inFlightRepos ?? new InFlightRepoRegistry(),
    blankStreamLocks: deps.blankStreamLocks ?? new BlankStreamLockRegistry(),
    spendCeilingReached: false,
    shouldShutdown,
    claimFloor: poolRunwayFloor,
    deferredClaims: new Set<string>(),
    claimRefusals: new Map(),
    eligibilityScanCompleted: false,
    // Issue #806: the cycle's exactly-once post-run callback guard, shared
    // by every slot, the slot-level catch and the shutdown drain. Restored
    // in this merge for the third time (Issues #928, #808) — `main` has no
    // such field, so every sync merge that rewrites this literal drops it
    // and nothing on `milestone/*` runs to notice.
    callbackGuard: new IssueCallbackGuard(),
    idleHooks,
  };
  // Effective slots = min(configured, memory-pressure ceiling) (Issue
  // #4179): under pressure the pool STARTS fewer slots; it never cancels
  // one that is running.
  const configured = Math.max(1, config.maxConcurrentIssues);
  const slotCount = Math.max(
    1,
    Math.min(configured, await effectiveSlotCeiling(deps, configured)),
  );
  deps.log(
    `Issue scan pool: ${slotCount} concurrent slot(s)` +
      (slotCount < configured ? ` of ${configured} configured` : "") +
      " (Issue #4177)",
  );

  const slots: Promise<void>[] = [];
  for (let i = 0; i < slotCount; i++) {
    slots.push(
      trackSlotRun(runSlot(i, config, deps, tracker, endTime, pool)),
    );
  }
  await drainSlots(
    slots,
    deps,
    pool,
    finishDrainBound(config.claudeKillAfterSeconds),
  );
  // Every slot is drained; now surface the primary rate limit one of them
  // hit so the cycle pauses until reset (Issue #4180) — the same path the
  // serial loop's throw takes.
  if (pool.rateLimitError) throw pool.rateLimitError;
  return {
    exitOuterLoop: pool.exitOuterLoop,
    spendCeilingReached: pool.spendCeilingReached,
    hostDiskLow: pool.hostDiskLow === true,
    workVolumeFaulted: pool.workVolumeFaulted === true,
    guestMemoryLow: pool.guestMemoryLow === true,
    eligibilityScanCompleted: pool.eligibilityScanCompleted,
    scanExcludedRepos: [...(pool.scanExcludedRepos ?? [])],
  };
}

/**
 * Wait for every slot to finish (Issue #4182). A slot that started before
 * the one-hour target completes, unless the two-hour finish plus the kill
 * grace and the WIP reserve arrives first (Issue #4246). At the finish the
 * in-flight agents are terminated so the execute path can commit and push;
 * at the end of that grace a slot that has still not settled has its claim
 * released and one line names it. A SHUTDOWN request bounds the wait the
 * same way after `slotDrainGraceSeconds`.
 */
async function drainSlots(
  slots: Promise<void>[],
  deps: RunCoreDeps,
  pool: Pick<
    SlotPoolState,
    "registry" | "callbackGuard" | "draining" | "shouldShutdown"
  >,
  finish?: { finishMs: number; drainAtMs: number },
): Promise<boolean> {
  // Issue #1815: settle EVERY slot before surfacing a rejection. With
  // `Promise.all` a slot that threw rejected the drain at once and the
  // siblings ran on unawaited — their agents were then terminated at run
  // end and their scheduled-release tails (claim release, failure and
  // always callbacks) raced the exit cleanup's descendant sweep, which
  // killed the callbacks mid-flight and lost the run's record.
  const all = Promise.allSettled(slots).then((results) => {
    const rejected = results.find((r) => r.status === "rejected");
    if (rejected && rejected.status === "rejected") throw rejected.reason;
    return "drained" as const;
  });
  const graceMs = Math.max(0, deps.slotDrainGraceSeconds ?? 300) * 1000;
  // Watch for the shutdown flag on a short REAL timer (not the injected
  // sleep, which tests use as a fake clock) and measure the grace on the
  // injected clock, so a signal that arrives mid-drain starts the bounded
  // grace from that moment.
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () =>
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 50);
    });
  let terminatedForFinish = false;
  const watch = (async () => {
    let shutdownAt: number | undefined;
    while (!settled) {
      const now = deps.now();
      if (finish && now >= finish.finishMs && !terminatedForFinish) {
        terminatedForFinish = true;
        pool.draining = true;
        deps.log(
          "Finish deadline reached — terminating in-flight agents so they can checkpoint (Issue #4246)",
        );
        if (deps.terminateActiveAgentRuns) {
          await deps.terminateActiveAgentRuns("finish deadline reached", {
            keepTerminating: true,
          }).catch(() => {});
        }
      }
      if (finish && now >= finish.drainAtMs) return "finish-elapsed" as const;
      if (pool.shouldShutdown()) {
        if (shutdownAt === undefined) {
          shutdownAt = now;
          pool.draining = true;
          // Name every in-flight run with the deadline it is working to
          // (Issue #4297): a progress-extended run is drained like any
          // other, and the operator can see why it is still running.
          // Slot holds only (Issue #213) — the drain waits on slots; the
          // maintenance lane is awaited by the cycle, not by this grace.
          const live = pool.registry.slotHolds();
          deps.log(
            `Shutdown requested — draining ${live.length} in-flight slot(s), grace ${
              graceMs / 1000
            }s (Issue #4182)` +
              (live.length > 0
                ? `: ${
                  live.map((h) => formatInFlightHold(h, Date.now())).join(", ")
                }`
                : ""),
          );
        }
        if (now - shutdownAt >= graceMs) return "grace-elapsed" as const;
      }
      await tick();
    }
    return "drained" as const;
  })();
  let outcome;
  try {
    outcome = await Promise.race([all, watch]);
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
  }
  if (outcome === "finish-elapsed" || outcome === "grace-elapsed") {
    // Slot holds only (Issue #213): the maintenance lane's hold is a PR, not
    // a claim to release, and the lane frees its own lease in a `finally`.
    const abandoned = pool.registry.slotHolds();
    const finishRelease = outcome === "finish-elapsed";
    if (finishRelease) {
      if (abandoned.length === 0) {
        deps.log(
          "Finish deadline grace elapsed — no slot still holds a claim (Issue #4246)",
        );
      }
      for (const hold of abandoned) {
        deps.log(
          `Abandoned at the finish deadline: ${hold.repo}#${hold.issueNumber} — claim released, work resumes next run`,
        );
      }
    } else {
      deps.logError(
        `Shutdown grace elapsed with ${abandoned.length} slot(s) still running — ` +
          `releasing their claims and abandoning the runs: ${
            abandoned.map((h) => formatInFlightHold(h, Date.now())).join(", ")
          }`,
      );
    }
    for (const hold of abandoned) {
      // The abandoned run's release states why (Issue #4330). A finish
      // deadline is a scheduled handover: the success and always hooks fire,
      // and nothing here adds `failed-once` (Issue #4246).
      const abandonedOutcome = deriveRunOutcome({
        success: false,
        phase: finishRelease ? "execute" : "shutdown",
        reason: finishRelease
          ? "Released on schedule: the finish deadline was reached"
          : `Run abandoned: shutdown grace (${
            graceMs / 1000
          }s) elapsed while the slot was still running`,
        elapsedSeconds: (Date.now() - hold.sinceMs) / 1000,
      });
      await releaseIssueClaim(
        deps,
        hold.repo,
        hold.issueNumber,
        abandonedOutcome,
        // A shutdown after a claim is a terminal failure for that run, so it
        // takes the failure/always path exactly once (Issue #806). The finish
        // deadline takes the success/always path: the run ended on schedule.
        // The abandoned slot keeps running and may still reach its own
        // release, so the shared guard — not the ordering — is what makes it
        // once.
        {
          result: finishRelease ? "success" : "failure",
          startedAtEpochMs: hold.sinceMs,
          guard: pool.callbackGuard,
          outcome: abandonedOutcome,
          phase: finishRelease ? "execute" : "shutdown",
          // Issue #5296: the run may already have launched an agent.
          telemetryAbsentReason: "run_unreported",
        },
      );
    }
  }
  return outcome !== "drained";
}

/**
 * Slot runs still executing, whatever the pool did with them (Issue #1815).
 *
 * A slot the drain abandoned at the shutdown grace (Issue #4182), or that
 * the pool stopped waiting for, keeps running: its agent is terminated at
 * run end (Issue #4369) and its handler then runs the scheduled-release
 * tail — the claim release and the failure/always callbacks. The run-ending
 * path awaits this set, bounded, before the exit cleanup's descendant sweep
 * can kill those callbacks; on VibeCoder#1773 the sweep ran one second
 * after the failure callback started and no archive or health record ever
 * landed.
 */
const liveSlotRuns = new Set<Promise<void>>();

/** Track a slot run until it settles. */
function trackSlotRun(run: Promise<void>): Promise<void> {
  liveSlotRuns.add(run);
  run.finally(() => liveSlotRuns.delete(run)).catch(() => {});
  return run;
}

/** Slot runs still executing. Exported for tests. */
export function liveSlotRunCount(): number {
  return liveSlotRuns.size;
}

/**
 * Wait, bounded, for every still-running slot to finish its tail
 * (Issue #1815). Called on the run-ending path after the active agents have
 * been terminated and before the exit cleanup. A tail that outlives the
 * grace is named, so a missing callback record is never silent.
 */
async function settleLiveSlotTails(
  deps: RunCoreDeps,
  graceMs: number,
): Promise<void> {
  const pending = [...liveSlotRuns];
  if (pending.length === 0) return;
  deps.log(
    `Run ending with ${pending.length} slot run(s) still finishing — ` +
      `waiting up to ${
        Math.round(graceMs / 1000)
      }s for their release and callbacks before the exit cleanup (Issue #1815)`,
  );
  // The injected sleep, so a test's fake clock bounds the wait as it bounds
  // the drain's grace, and production waits real seconds.
  const grace = deps.sleep(graceMs).then(() => "grace" as const);
  const settled = Promise.allSettled(pending).then(() => "settled" as const);
  const outcome = await Promise.race([settled, grace]);
  if (outcome === "grace" && liveSlotRuns.size > 0) {
    warnOf(deps)(
      `${liveSlotRuns.size} slot run(s) still finishing after the ` +
        `${Math.round(graceMs / 1000)}s grace — the exit cleanup may cut ` +
        `their callbacks short (Issue #1815)`,
    );
  }
}

/** One slot's claim → process → release loop. Never throws. */
/**
 * The issues one slot's next scan must not be offered.
 *
 * The pool's adaptive-floor deferrals (Issue #245), plus the issues this slot
 * refused because a sibling slot on this host holds their work stream — the
 * blank-stream lock (Issue #2335) or the slot registry (Issues #1091, #2532)
 * — **whose stream is still busy**. Entries whose holder has released are
 * dropped here rather than lingering: the whole point of a host-local lock is
 * that the stream frees the moment the sibling's run ends, so the issue behind
 * it must become claimable on the very next scan.
 *
 * Issue #2532 is why the registry is consulted too. Until then the scan never
 * offered an issue in a stream a sibling slot held — occupancy refused every
 * tier — so `registry.tryAcquire` could not lose to a sibling on this host.
 * Now `top-priority` and `work-on` share the stream at selection, so the
 * refusal is reachable, and without this the slot would invalidate the repo's
 * cache and re-scan onto the same refused issue for as long as the sibling ran.
 *
 * Exported for its own test: the self-healing is the whole behaviour, and
 * observing it through the pool would depend on run timing.
 *
 * @param deferredClaims - The pool's adaptive-floor deferrals (Issue #245)
 * @param blankStreamLocks - The host's blank-stream holds (Issue #2335)
 * @param streamBusyIssues - This slot's stream refusals, pruned in place
 * @param registry - The host's slot holds (Issues #1091, #2532)
 * @returns The union to hand `findNextIssue` as `excludeIssues`
 */
export function scanExcludedIssues(
  deferredClaims: ReadonlySet<string>,
  blankStreamLocks: BlankStreamLockRegistry,
  streamBusyIssues: Map<string, BlankStreamRef>,
  registry?: InFlightRepoRegistry,
): ReadonlySet<string> {
  if (streamBusyIssues.size === 0) return deferredClaims;
  const union = new Set(deferredClaims);
  for (const [key, ref] of streamBusyIssues) {
    const streamHeld = blankStreamLocks.holder(ref) !== undefined ||
      registry?.isStreamHeld(ref.repo, ref.milestoneTitle ?? "") === true;
    if (!streamHeld) {
      streamBusyIssues.delete(key);
      continue;
    }
    union.add(key);
  }
  return union;
}

async function runSlot(
  slotIndex: number,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  pool: SlotPoolState,
): Promise<void> {
  const slotId = `s${slotIndex + 1}`;
  const log = (message: string) => deps.log(`[${slotId}] ${message}`);
  // Issue #219: how long an idle slot waits before scanning again. At least
  // one second, so a misconfigured `sleepInterval: 0` cannot turn the
  // re-scan into a hot loop against the GitHub API.
  const rescanMs = Math.max(1, config.sleepInterval) * 1000;
  /** Consecutive scans that re-offered an issue the pool already deferred. */
  let reofferedDeferred = 0;
  /**
   * Issues this slot refused because a sibling slot holds their blank stream
   * (Issue #2335), keyed `owner/repo#number` and carrying the stream to
   * re-check.
   *
   * Slot-local and self-healing rather than added to
   * {@link SlotPoolState.deferredClaims}: that set is cycle-scoped, so
   * deferring there would strand the issue for the rest of the run even after
   * the holder released seconds later. See {@link scanExcludedIssues}.
   */
  const streamBusyIssues = new Map<string, BlankStreamRef>();
  // Issue #6205: absent on a host that leaves PR work to the babysitter
  // (`prScanningEnabled: false`), exactly as in the ladder.
  const prFeedbackHandler = buildPriorityDispatchTable(
    deps,
    pool.shouldShutdown,
    config,
  ).find((handler) => handler.name === "PR Feedback");
  // Issue #925: a live slot is idle until it claims. The `finally` below
  // closes the span on every exit path, so a slot that stops for the
  // deadline, a drain or a find error cannot leave an idle span open and
  // accrue idle seconds for the rest of the run.
  noteSlotActivity(slotId, "idle", deps.now());
  try {
    while (true) {
      const stop = await slotShouldStop(deps, endTime, pool);
      if (stop) {
        // Every slot exit states its reason (Issue #219) — a slot that stops
        // silently is indistinguishable from one that is still working.
        if (stop === "deadline") {
          pool.draining = true;
          log(
            "stop reason=deadline — reached the cycle deadline; stopping " +
              "before the next claim (in-flight claims keep their full " +
              "budget, Issue #397).",
          );
        } else if (stop === "hard-cap") {
          pool.draining = true;
          log(
            `stop reason=hard-cap — ${
              hardCapRunwaySeconds(pool.claimFloor, deps.now())
            }s of runway left to ${
              claimRunwayBoundPhrase(pool.claimFloor)
            }, below the ` +
              `${pool.claimFloor.floorSeconds}s claim floor; stopping before ` +
              `the next claim (Issues #4304/#425).`,
          );
        } else if (stop === "shutdown") {
          pool.draining = true;
          log("stop reason=shutdown — no further claims (Issue #4182).");
        } else if (stop === "exit") {
          log("stop reason=exit — the cycle is ending; no further claims.");
        } else {
          log("stop reason=drain — the pool is draining; no further claims.");
        }
        return;
      }

      // Host-wide guards before EVERY claim (Issue #4180): the serial loop
      // consults the spend ceiling and rate-limit signal once per cycle; N
      // slots re-checking between claims would otherwise let a ceiling hit
      // during slot A's run go unnoticed by slot B's next claim. A tripped
      // guard drains the whole pool — running slots finish, nobody claims.
      const guard = await slotPreClaimGuard(slotId, deps, pool, endTime);
      if (guard === "tripped") return;
      // A burst cool-down was waited out (Issue #5743): re-run every check —
      // the deadline, a drain a sibling started, and the guards themselves —
      // before claiming.
      if (guard === "waited") continue;

      // Memory-pressure ceiling (Issue #4179): when it has dropped below this
      // slot's index, the slot stops before its next claim — the pool shrinks
      // by idling, never by cancelling running work.
      const ceiling = await effectiveSlotCeiling(
        deps,
        Math.max(1, config.maxConcurrentIssues),
      );
      if (slotIndex >= ceiling) {
        log(
          `memory-pressure slot ceiling is ${ceiling} — this slot stops before its next claim.`,
        );
        return;
      }

      // Issue #2662: keep the prefetch-served listings current for this
      // scan - a sibling's long run has usually outlived the 600 s listing
      // cache. A rate limit with nothing to reuse is pool-wide, exactly as
      // the claim path below treats it.
      try {
        await refreshFleetPrPrefetch(deps);
      } catch (err) {
        pool.draining = true;
        pool.rateLimitError ??= err instanceof Error
          ? err
          : new Error(String(err));
        log(
          "primary rate limit hit refreshing the PR prefetch — draining the " +
            "pool before the cycle pauses.",
        );
        return;
      }

      // A free implementation slot can finish existing PRs using the same
      // watchdog, repository leases and distributed PR owners as lane m1.
      const slotBroker = (mayReserve: boolean): MaintenanceLaneBroker => ({
        tryAcquire: (repo, ref, options) => {
          const acquired = pool.registry.tryAcquire(repo, ref, slotId, {
            maintenance: true,
            reserve: mayReserve && options?.reserve === true,
          });
          if (acquired) noteSlotActivity(slotId, "claim", deps.now());
          return acquired;
        },
        release: (repo) => {
          pool.registry.releaseRepoLease(repo);
          noteSlotActivity(slotId, "idle", deps.now());
        },
      });
      const completionProcessed = await runInMaintenanceLane(
        slotBroker(true),
        () => runCompletionPass(config, deps, tracker, endTime, slotId),
      );
      if (completionProcessed) continue;

      // Issue #6205: a waiting change request goes before a new issue. A busy
      // repository is not reserved from here: these scans repeat all run, and
      // a refreshed reservation would keep every slot out of the repository.
      const feedbackRan = await runInMaintenanceLane(
        slotBroker(false),
        () =>
          runSlotPrFeedbackPass(
            prFeedbackHandler,
            config,
            deps,
            tracker,
            endTime,
            slotId,
            pool.prFeedbackScan,
          ),
      );
      if (feedbackRan) continue;

      // Find the next issue outside the work streams siblings hold.
      let scanSummary: DiagnosticSummary | undefined;
      // Issue #898: kept, because it is the census's only record of what this
      // pass was not allowed to see. Issue #1091 narrowed it to the
      // maintenance lane's whole-repository leases — a slot's hold occupies
      // one stream, and the scan evaluates that stream and refuses it as
      // `milestone-occupied` rather than never looking. Issue #2789 adds the
      // lane's reservations, which a slot would only be refused.
      const excludedRepos = pool.registry.claimExcludedRepos();
      const findResult = await deps.findNextIssue({
        excludeRepos: excludedRepos,
        // Issue #1091: what this host already holds, so the scan's own
        // occupancy check sees it even when the issue cache predates the
        // sibling's claim.
        inFlightClaims: pool.registry.heldIssues(),
        // Issues this cycle already deferred for the adaptive floor (#245),
        // plus any this slot refused for a busy blank stream (#2335) that is
        // still busy — see {@link scanExcludedIssues}.
        excludeIssues: scanExcludedIssues(
          pool.deferredClaims,
          pool.blankStreamLocks,
          streamBusyIssues,
          pool.registry,
        ),
        onScanSummary: (summary) => {
          scanSummary = summary;
        },
      });
      if (!findResult.ok) {
        deps.logError(
          `[${slotId}] stop reason=find-error — Issue scanning error: ${findResult.error.message}`,
        );
        return;
      }
      const issue = findResult.value;
      if (issue === null) {
        // The backlog was evaluated and refused (Issue #437) — the pool-wide
        // record the idle-inversion escalation reads to tell "the scan said
        // no" from "the scan never looked".
        pool.eligibilityScanCompleted = true;
        // Issue #898: and the repos this pass was never shown, so the census
        // does not read "refused" over a repository a slot had made invisible.
        pool.scanExcludedRepos = excludedRepos;
        // Issue #219: an empty scan is reported with its counts, and the slot
        // retires only when nothing else is running. Returning on the first
        // null parked the slot until the whole pool drained — a two-slot pool
        // ran as one for an hour with a dozen eligible issues waiting, and
        // the log said nothing at all.
        // Issue #1573: the sentence agrees with the counters it carries —
        // a scan with `eligible=3` reports eligible-but-unclaimable work
        // rather than "no eligible work", which reads as a contradiction
        // and gets investigated by a human who cannot yet know it is
        // benign.
        const detail = scanSummary
          ? formatScanOutcome(
            scanSummary,
            undefined,
            tallyClaimRefusals(pool.claimRefusals),
          )
          : "no eligible work: scan summary unavailable";
        // Sibling *slots* only (Issue #213): a maintenance pass running beside
        // the pool is not a reason for an idle slot to keep re-scanning for an
        // hour, so it does not count.
        const siblings = pool.registry.slotHolds()
          .filter((h) => h.slotId !== slotId).length;
        // Issue #4823: a repository this scan was not shown still has work the
        // slot may claim when the lane releases it, so its scan proves nothing.
        if (siblings === 0 && excludedRepos.size === 0) {
          log(
            `stop reason=no-work — ${detail}; ` +
              "no sibling slot is running, so the pool drains and the cycle continues.",
          );
          return;
        }
        log(
          `${detail} — re-scanning in ${rescanMs / 1000}s while ${
            siblings > 0
              ? `${siblings} sibling slot(s) work (Issue #219)`
              : `the maintenance lane holds ${excludedRepos.size} repo(s) (Issue #4823)`
          }.`,
        );
        // --- Per-slot idle accounting and idle hooks (Issue #925) ---
        //
        // This slot has considered the backlog and been refused. That a
        // sibling is busy says nothing about THIS slot, which is doing
        // nothing at all — yet until #925 every idle instrument was gated on
        // the fleet-wide, per-cycle `tracker.foundClaimableIssue`, which the
        // sibling's claim held true for the life of the cycle. A two-slot
        // fleet ran 47 minutes with one slot in exactly this branch, 74 times
        // over, and recorded zero idle seconds and filed zero idle-tasks.
        //
        // The slot's idle seconds are booked as idle even while siblings
        // work, and the hooks run here so an idle slot leaves the fleet
        // better supplied than it found it.
        //
        // The gate is deliberately NOT widened back to `scanHadSuccess`
        // (Issue #2048, symptom in #2046): an adjacent repo's PR-feedback
        // work must still not drive this decision. What changed is only the
        // *scope* of the question — this slot, rather than the whole fleet.
        noteSlotActivity(slotId, "idle", deps.now());
        if (pool.idleHooks && refuseIdleFilerPastTarget(deps.now(), log)) {
          // Issue #4243: refused past the target. No permit is spent and no
          // hook runs; `refuseIdleFilerPastTarget` logged the one line.
        } else if (
          // The latch, not the re-scan, is the unit of filing: 74 empty scans
          // in one cycle must not become 74 idle-tasks, and N slots idling
          // together must not become N. The first observer of an idle episode
          // wins; `tryConsume` sets the flag synchronously, before the first
          // `await` below, so two slots cannot both win it.
          pool.idleHooks && pool.idleHooks.filerLatch.tryConsume(slotId)
        ) {
          // Issue #898, extended by Issue #925: the repos this pass was
          // never shown. `excludedRepos` was read before the scan, and a
          // sibling can acquire a repository between that read and this
          // observation, so the registry's current holds are unioned in.
          // Union, never replacement — a repo the scan was not shown stays
          // excluded even if its holder has since released it. Both
          // directions only ever REMOVE repositories from the audit's
          // comparison, so this cannot invent a `mis_classification`; it can
          // only avoid one the scan never had a chance to disagree about.
          const hookExcludedRepos = new Set<string>([
            ...excludedRepos,
            ...pool.registry.claimExcludedRepos(),
          ]);
          await runIdleWorkHooks(deps, pool.idleHooks, {
            // `[sN] ` prefixed, so the `[idle-hooks]` line names the slot.
            log,
            // This slot is the one being starved, so the disagreement run
            // is counted against it and cleared only by its own claim
            // (Issue #1051).
            observerId: slotId,
            // Per slot, not per fleet — the whole point of Issue #925.
            scanFoundClaimable: false,
            scanHadSuccess: tracker.scanHadSuccess,
            // This slot completed an eligibility pass: `findNextIssue`
            // returned null after considering the backlog (Issue #437).
            claimScanCompleted: true,
            claimedRepos: [...tracker.claimedRepos],
            // The repos a sibling held, which this pass was never shown.
            // Without them the audit would call a sibling's in-flight
            // repository a mis-classification on every observation.
            scanExcludedRepos: [...hookExcludedRepos],
            // Issue #2800: a sibling's blank-stream hold refuses this slot
            // every non-milestone issue of that repo, whatever its tier, so
            // the census must not count them as claimable.
            blankStreamHeldRepos: pool.blankStreamLocks.heldRepos(),
          });
        }
        await deps.sleep(rescanMs);
        await yieldToEventLoop();
        continue;
      }

      tracker.recordIssueSeen();

      // Adaptive claim floor (Issue #245): an issue with evidence that it is
      // not a short job needs a runway that can host a real execute. Deferred
      // rather than claimed, the slot looks for another candidate (#219).
      if (
        pool.deferredClaims.has(issueClaimKey(issue.repo, issue.issueNumber))
      ) {
        reofferedDeferred++;
        if (reofferedDeferred > MAX_DEFERRED_REOFFERS) {
          deps.logError(
            `[${slotId}] stop reason=deferred-reoffered — the scan re-offered ` +
              `deferred issue ${issue.repo}#${issue.issueNumber} ` +
              `${reofferedDeferred} times, so the adaptive claim floor ` +
              `(Issue #245) cannot advance to another candidate.`,
          );
          return;
        }
        await deps.sleep(rescanMs);
        await yieldToEventLoop();
        continue;
      }
      reofferedDeferred = 0;
      if (
        await deferClaimForAdaptiveFloor(
          deps,
          issue,
          pool.claimFloor,
          pool.deferredClaims,
          log,
        )
      ) {
        await yieldToEventLoop();
        continue;
      }

      // Host-local blank-stream lock (Issue #2335): a repository's
      // non-milestone issues share one conversation *per host*, so at most
      // one of them runs here at a time. A milestone issue takes nothing —
      // the fleet-wide lock of Issue #2334 gates that one — and with session
      // resume off there is no shared conversation, so no lock at all.
      //
      // Taken before the slot registry's hold so the refusal is reported in
      // the stream's own terms; released below on the one path that does not
      // go on to run, and in the run's `finally` on every path that does.
      // Nothing awaits between taking the hold and entering that `try`, so
      // there is no window in which a throw could leak it.
      //
      // Keyed on the stream rather than on the run kind. `STREAM_JOIN_POLICY`
      // (`stream_session.ts`) says an `idle-task` run keeps a per-issue
      // session and joins no conversation, and the claim scan does serve that
      // kind — but `DiscoveredIssue` carries no labels, so the kind is not
      // knowable here without a `gh` read this lock must not make. The hold
      // is redundant rather than wrong for such a run: an idle-task issue
      // carries no milestone, so the slot registry below already occupies the
      // same `(repo, blank)` stream and excludes the sibling either way. What
      // this costs is a refusal logged in the stream's terms instead of the
      // registry's; what it must never cost is a claim, and it does not.
      const blankStream = config.enableSessionResume
        ? pool.blankStreamLocks.tryAcquire({
          repo: issue.repo,
          milestoneTitle: issue.milestoneTitle,
          issueNumber: issue.issueNumber,
          slotId,
        })
        : undefined;
      if (blankStream !== undefined && !blankStream.acquired) {
        log(
          `${formatBlankStreamBusy(blankStream.holder)} — skipping ` +
            `${issue.repo}#${issue.issueNumber} and looking for other ` +
            `eligible work (Issue #2335).`,
        );
        // Held out of this slot's next scan so it offers the next candidate
        // rather than the same refused one — but only while the stream stays
        // busy. `scanExcludedIssues` drops the entry the moment the holder
        // releases, so the issue is claimable on the very next scan instead
        // of being stranded for the cycle.
        streamBusyIssues.set(issueClaimKey(issue.repo, issue.issueNumber), {
          repo: issue.repo,
          milestoneTitle: issue.milestoneTitle,
        });
        await yieldToEventLoop();
        continue;
      }
      /** Release this slot's blank-stream hold, if it took one. */
      const releaseBlankStream = () => {
        if (blankStream?.acquired === true && blankStream.locked) {
          pool.blankStreamLocks.release({
            repo: issue.repo,
            milestoneTitle: issue.milestoneTitle,
          });
        }
      };

      // Atomic against sibling starts (Issue #4176): exactly one slot wins a
      // repository; a loser looks again.
      if (
        !pool.registry.tryAcquire(issue.repo, issue.issueNumber, slotId, {
          // Issue #1091: the stream this claim occupies, so a sibling on a
          // different milestone of the same repository is not locked out —
          // and one on the same milestone still is.
          milestone: issue.milestoneTitle,
        })
      ) {
        releaseBlankStream();
        // Issue #2532: held out of this slot's next scan while the stream
        // stays held, exactly as the blank-stream refusal above is. The
        // stream-sharing tiers are now offered in a stream a sibling slot on
        // this host holds, so without this the slot re-scans onto the same
        // refused issue — cache invalidation and all — for as long as the
        // sibling's run lasts. `scanExcludedIssues` drops the entry the
        // moment the sibling releases.
        streamBusyIssues.set(issueClaimKey(issue.repo, issue.issueNumber), {
          repo: issue.repo,
          milestoneTitle: issue.milestoneTitle,
        });
        // Issue #219: the ranking this scan produced has already lost, so
        // drop the repository's cached issue list before looking again —
        // otherwise the next scan can be served the same stale list.
        log(
          `lost the acquire race for ${issue.repo}#${issue.issueNumber} — ` +
            "invalidating its cached issue list before re-scanning (Issue #219).",
        );
        await invalidateRepoIssueCache(deps, slotId, issue.repo);
        await yieldToEventLoop();
        continue;
      }

      /** Set by a successful claim so the settle sleep runs holding no repo. */
      let claimSucceeded = false;
      /**
       * Whether the claim actually started running (Issue #806).
       *
       * A throw before `processIssue` is an unclaimed cycle, not a run, and
       * must report nothing; a throw after it is a terminal failure that
       * takes the failure/always path exactly once. Restored here for the
       * third time (Issues #928, #808): `main` carries no callback layer, so
       * every sync merge that rewrites this region drops it, and nothing on
       * `milestone/*` runs to notice.
       */
      const runStarted = { value: false };
      try {
        // This slot found work and took it, so it is not starved: end its own
        // disagreement run (Issue #1051). Only its own — a sibling still being
        // refused keeps counting, which is the whole point of keying the run
        // per slot.
        //
        // Inside the `try` (Issue #2335): it is the one await between taking
        // the holds and this block, so a throw here used to leak both the
        // registry hold and the blank-stream hold for the life of the process,
        // and no later scan could claim that stream again.
        await pool.idleHooks?.disagreement.clear(slotId);

        // Every claim gets its OWN write-repo allowlist (Issue #183). The
        // per-slot context exists (#4175) but nothing wired it up here, so
        // both slots fell through to the process-wide default context:
        // `seedWriteRepoAllowlist` clears `allowed` on every claim, so the
        // slot that claimed second clobbered its sibling's allowlist and the
        // loser's agent shim was baked with the wrong repo — every GitHub
        // write from that agent was refused, including writes to its own
        // claim repo and its `needs-human` escalation.
        //
        // Per CLAIM, not per slot: each claim seeds and resets its own
        // allowlist, so a fresh context per claim keeps a heartbeat pin
        // (Issue #3760) scoped to the claim that took it.
        //
        // Every line written on behalf of this claim — the pool's own, the
        // issue phases, the agent's progress heartbeats — is attributed to
        // `[sN repo#issue]` (Issue #4181).
        //
        // Every claim also gets its OWN claimed-issue guard (Issue #5914): the
        // guard bakes the agent's lifecycle-guarded claim into the gh shim and
        // picks the run's write-token and git-credential target (Issue #5879).
        // A shared guard let the second claim's seed overwrite the first's, and
        // the first finisher's reset clear the sibling's claim.
        const outcome = await withWriteRepoAllowlistContext(
          createWriteRepoAllowlistContext(),
          () =>
            withClaimedIssueGuardContext(
              createClaimedIssueGuardContext(),
              () =>
                runInSlotContext(
                  {
                    slotId,
                    repo: issue.repo,
                    issueNumber: issue.issueNumber,
                    // The run publishes the deadline it is working to (Issue
                    // #4297), including every progress extension, so the shutdown
                    // drain sees a legitimately extended run as in-flight rather
                    // than as a hang.
                    onRunDeadline: (deadline) => {
                      pool.registry.noteRunDeadline(
                        issue.repo,
                        issue.milestoneTitle,
                        deadline,
                      );
                    },
                  },
                  () =>
                    runSlotIssue(
                      slotId,
                      issue,
                      config,
                      deps,
                      tracker,
                      endTime,
                      pool,
                      runStarted,
                    ),
                ),
            ),
        );
        if (outcome === "exit") {
          pool.exitOuterLoop = true;
          pool.draining = true;
          return;
        }
        // A success must NOT retire the slot (Issue #178). The serial loop's
        // `break` hands back to the outer loop, which runs the maintenance
        // ladder and re-scans seconds later — cheap. In the pool a return
        // parks the slot until EVERY sibling drains, so one long execute
        // next door left `max_concurrent_issues: 2` running as one slot plus
        // an idle one for the rest of the cycle. The slot claims again after
        // the settle sleep below, re-gated by `slotShouldStop` and the
        // pre-claim guards at the top of the loop; the maintenance ladder
        // runs when the pool next drains.
        claimSucceeded = outcome === "success";
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        deps.logError(
          `${
            formatSlotPrefix({
              slotId,
              repo: issue.repo,
              issueNumber: issue.issueNumber,
            })
          } slot threw: ${message}`,
        );
        // A thrown slot must not leak its claim (Issue #4178); the release
        // still states what happened (Issue #4325).
        const since = pool.registry.holds().find((h) => h.repo === issue.repo)
          ?.sinceMs;
        const thrownOutcome = deriveRunOutcome({
          success: false,
          phase: "slot",
          reason: message,
          elapsedSeconds: since === undefined ? 0 : (Date.now() - since) / 1000,
        });
        await releaseIssueClaim(
          deps,
          issue.repo,
          issue.issueNumber,
          thrownOutcome,
          // An exception after a claim takes the failure/always path exactly
          // once (Issue #806). Reported only when the run actually started,
          // and the shared guard refuses a repeat if it already reported.
          runStarted.value
            ? {
              result: "failure" as const,
              startedAtEpochMs: since ?? deps.now(),
              guard: pool.callbackGuard,
              outcome: thrownOutcome,
              phase: "slot",
              // Issue #5296: the run may already have launched an agent.
              telemetryAbsentReason: "run_unreported",
            }
            : undefined,
        );
        // A primary rate limit is pool-wide (Issue #4180): stop every slot
        // from claiming and let the pool re-throw once drained so the cycle
        // pauses until reset instead of N slots each discovering it.
        if (isPrimaryRateLimitMessage(message)) {
          pool.draining = true;
          pool.rateLimitError ??= err instanceof Error
            ? err
            : new Error(message);
          log(
            "primary rate limit hit — draining the pool before the cycle pauses.",
          );
        }
      } finally {
        pool.registry.release(issue.repo, issue.milestoneTitle);
        // Issue #2335: the blank stream goes back with the claim, on every
        // terminal path — success, skip, failure, throw, timeout, kill — so a
        // crashed run can never hold this host's conversation shut.
        releaseBlankStream();
      }

      // Settle sleep after a success (Issue #178): the same `sleepInterval`
      // the serial loop earns between issues, so a slot paces its claims
      // instead of hot-looping. Taken AFTER the registry hold is released so
      // a sibling is never locked out of the repository while this slot
      // idles.
      if (claimSucceeded) {
        const settleMs = Math.max(0, config.sleepInterval) * 1000;
        if (settleMs > 0) await deps.sleep(settleMs);
      }
    }
  } finally {
    noteSlotRetired(slotId, deps.now());
  }
}

/**
 * Hand control back to the event loop (Issue #219).
 *
 * A slot that re-scans without claiming only awaits injected functions, and
 * an injected `sleep` can resolve immediately. Without a macrotask boundary
 * such a loop starves a sibling slot's in-flight I/O — the idle slot would
 * spin while the working one made no progress.
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Drop a repository's cached issue list (Issue #219), best effort.
 *
 * A cache that refuses to clear is reported — the next scan may then be
 * served a stale ranking — but it never retires the slot: looking again
 * with a stale list still beats idling for the rest of the cycle.
 */
async function invalidateRepoIssueCache(
  deps: RunCoreDeps,
  slotId: string,
  repo: string,
): Promise<void> {
  if (!deps.invalidateRepoIssueCache) return;
  try {
    await deps.invalidateRepoIssueCache(repo);
  } catch (err) {
    deps.logError(
      `[${slotId}] failed to invalidate the cached issue list for ${repo} ` +
        `(the next scan may be served a stale ranking): ${
          err instanceof Error ? err.message : String(err)
        }`,
    );
  }
}

/**
 * Pre-claim host-wide guards for one slot (Issue #4180). Returns true when
 * the slot must stop; drains the pool for the pool-wide conditions.
 *
 * - Guest memory (Issue #6162): a short guest is waited on; while other work
 *   holds a repository the slot keeps waiting, and with nothing running the
 *   pool drains and the run ends.
 * - Spend ceiling: reported once (`[SPEND_CEILING]`, the line the serial
 *   gate emits) and the cycle ends after the drain.
 * - Rate-limit signal: no new claim while it is active; the pool drains
 *   and the cycle-level check pauses until reset, as for the serial loop.
 * - GitHub preflight: a limited API refuses the claim the same way.
 *
 * - A GitHub secondary (burst) cool-down (Issue #5743) does not drain: the
 *   slot waits out the named reset and re-checks. Only a spent hourly quota,
 *   or a reset the cycle would not live to see, drains.
 *
 * A guard that itself throws is reported and treated as "not tripped" — a
 * monitoring fault must not silently halt the fleet.
 *
 * @returns `tripped` when the pool must drain, `waited` when the slot waited
 *   out a burst cool-down or short guest memory (or was told to stop while
 *   waiting) and must re-check before claiming, `clear` to claim
 */
async function slotPreClaimGuard(
  slotId: string,
  deps: RunCoreDeps,
  pool: SlotPoolState,
  endTime: number,
): Promise<"clear" | "tripped" | "waited"> {
  try {
    if (deps.checkSpendCeiling) {
      const ceiling = await deps.checkSpendCeiling();
      if (ceiling.exceeded) {
        if (!pool.spendCeilingReached) {
          deps.logError(
            `[SPEND_CEILING] ${
              ceiling.message ?? "Daily spend ceiling reached"
            } — draining the issue pool before claiming further work.`,
          );
        }
        pool.spendCeilingReached = true;
        pool.draining = true;
        return "tripped";
      }
    }
    // Host disk (Issue #226): a host short of room must not start more
    // agent work — every byte the work volume gains is a byte the host
    // loses, and a full host takes the running work and the host down.
    if (deps.checkHostDisk) {
      const disk = await deps.checkHostDisk();
      if (disk.level === "low") {
        if (!pool.hostDiskLow) {
          // A WARNING, not an ERROR: the pool drains and the run continues;
          // what the reader must do is make room on the host.
          warnOf(deps)(
            `[HOST_DISK_LOW] ${disk.detail} — draining the issue pool before claiming further work (Issue #226).`,
          );
        }
        pool.hostDiskLow = true;
        pool.draining = true;
        return "tripped";
      }
    }
    // Work-volume fault (Issue #229): a broken filesystem under the clones
    // fails every run the same way — stop claiming until the launcher has
    // repaired or recreated the volume.
    if (deps.checkWorkVolumeFault) {
      const fault = deps.checkWorkVolumeFault();
      if (fault.faulted) {
        if (!pool.workVolumeFaulted) {
          deps.logError(
            `[WORK_VOLUME_FAULT] ${fault.detail} — draining the issue pool; the volume is checked on the next launch (Issue #229).`,
          );
        }
        pool.workVolumeFaulted = true;
        pool.draining = true;
        return "tripped";
      }
    }
    // Guest memory (Issue #6162): another agent run on a nearly full guest
    // can freeze it.
    const memory = await guestMemoryPreClaim(
      deps,
      `[${slotId}] `,
      () => pool.draining || pool.shouldShutdown() || deps.now() >= endTime,
    );
    if (memory === "waited" || memory === "stopped") return "waited";
    if (memory === "low") {
      // Running work (this slot holds nothing here) is what holds the memory:
      // stay idle and re-check rather than drain the pool.
      if (pool.registry.holds().length > 0) return "waited";
      if (!pool.guestMemoryLow) {
        warnOf(deps)(GUEST_MEMORY_END_RUN_MESSAGE);
      }
      pool.guestMemoryLow = true;
      pool.draining = true;
      return "tripped";
    }
    if (await deps.isRateLimitActive()) {
      // Issue #5743: a GitHub burst cool-down is a minute's pause, not the
      // hour's quota — wait it out in the slot rather than drain the pool
      // for the rest of the cycle.
      const burstWaitSeconds = await burstCooldownWaitSeconds(deps, endTime);
      if (burstWaitSeconds !== null) {
        deps.log(
          `[${slotId}] GitHub secondary (burst) cool-down — the hourly quota ` +
            `is still available; waiting ${burstWaitSeconds}s for the reset, ` +
            `then re-checking; the pool keeps claiming (Issue #5743).`,
        );
        await deps.sleep(burstWaitSeconds * 1000);
        recordBlockedSlotSeconds("rate_limited", burstWaitSeconds);
        return "waited";
      }
      // Issue #925: a slot that stops here is blocked, not idle. Which
      // quota ran out matters — "no GitHub calls left" and "no model tokens
      // left" are different faults — so the signal's own kind
      // (`rate_limit_signal.ts`) names the stop. Counted rather than timed:
      // the pool drains at once and the waiting happens at the loop level,
      // where `recordBlockedSlotSeconds` books the seconds.
      const signalKind = await deps.getRateLimitBlockKind?.() ?? "github";
      recordSlotBlockedStop(
        signalKind === "usage" ? "usage_blocked" : "rate_limited",
      );
      deps.log(
        `[${slotId}] Rate limit signal active — no further claims; draining the pool.`,
      );
      pool.draining = true;
      return "tripped";
    }
    const preflight = await deps.preflightGitHubRateLimit();
    if (preflight.rateLimited) {
      // Issue #925: the GitHub preflight names its own quota.
      recordSlotBlockedStop("rate_limited");
      deps.log(
        `[${slotId}] GitHub preflight rate-limited (${preflight.message}) — draining the pool.`,
      );
      pool.draining = true;
      return "tripped";
    }
  } catch (err) {
    deps.log(
      `[${slotId}] pre-claim guard check failed (continuing): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return "clear";
}

/** The one line logged when guest memory ends the run (Issue #6162). */
const GUEST_MEMORY_END_RUN_MESSAGE =
  `${GUEST_MEMORY_LOW_MARKER} guest memory did not recover within ` +
  `${GUEST_MEMORY_CLAIM_WAIT_MS / 1000}s — claiming no more issues and ` +
  `ending the run so the launcher starts a fresh container (Issue #6162)`;

/**
 * The guest-memory check before one claim, for both scan loops and the
 * issue-claiming passes of the priority ladder (Issue #6162). A check that
 * throws is reported and reads `clear`: a monitoring fault must not silently
 * halt the fleet.
 */
async function guestMemoryPreClaim(
  deps: RunCoreDeps,
  prefix: string,
  shouldStop: () => boolean,
): Promise<GuestMemoryClaimVerdict> {
  const check = deps.checkGuestMemory;
  if (!check) return "clear";
  try {
    return await awaitGuestMemoryForClaim({
      check,
      describeHolders: deps.describeGuestMemoryHolders,
      sleep: (ms) => deps.sleep(ms),
      shouldStop,
      info: (message) => deps.log(`${prefix}${message}`),
      warn: (message) => warnOf(deps)(`${prefix}${message}`),
    });
  } catch (err) {
    deps.logError(
      `${prefix}guest memory check failed (continuing): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return "clear";
  }
}

/**
 * How long a slot should wait out an active rate-limit signal instead of
 * draining the pool, or null when it must drain (Issue #5743).
 *
 * A GitHub secondary (burst) cool-down writes the same signal as a spent
 * hourly quota, with a reset about a minute out. Draining the pool for it
 * stopped every claim for the rest of the cycle: GRQ-23 made no claims in an
 * hour with 4,900 points left. The signal is waited out only when all three
 * hold:
 *
 * - it is a GitHub signal, not a model usage limit;
 * - its reset falls before the cycle's deadline;
 * - the account still holds the hour's quota, by the same free probe and
 *   threshold the Issue #1888 stale-latch check uses. A probe that cannot run
 *   answers "drain", the behaviour before this change.
 */
async function burstCooldownWaitSeconds(
  deps: RunCoreDeps,
  endTime: number,
): Promise<number | null> {
  const kind = await deps.getRateLimitBlockKind?.() ?? "github";
  if (kind !== "github") return null;
  const remaining = await deps.getRateLimitRemainingSeconds();
  if (remaining <= 0) return null;
  if (deps.now() + remaining * 1000 >= endTime) return null;
  if (!deps.readGraphqlQuota) return null;
  let reading: { remaining: number } | null;
  try {
    reading = await deps.readGraphqlQuota();
  } catch {
    return null;
  }
  if (reading === null || reading.remaining < QUOTA_REOPENED_MIN_REMAINING) {
    return null;
  }
  return remaining;
}

/** The pressure-derived slot ceiling, or the configured count when absent. */
async function effectiveSlotCeiling(
  deps: RunCoreDeps,
  configured: number,
): Promise<number> {
  if (!deps.slotCeiling) return configured;
  try {
    return Math.max(
      1,
      Math.min(configured, await deps.slotCeiling.effectiveSlots(configured)),
    );
  } catch (err) {
    deps.log(
      `Slot ceiling check failed (running the configured count): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return configured;
  }
}

/**
 * Why a slot should not take another claim right now, or undefined.
 *
 * Two distinct refusals, each named in the log (Issue #219): `deadline` is the
 * cycle's soft gate — the hour is up, so no *new* claim is taken while the
 * in-flight ones keep their full budget (Issue #397) — and `hard-cap` is the
 * runway floor, which since Issue #425 refuses a claim the supervisor would
 * kill before it could finish setup.
 */
async function slotShouldStop(
  deps: RunCoreDeps,
  endTime: number,
  pool: SlotPoolState,
): Promise<SlotStop | undefined> {
  if (pool.exitOuterLoop) return "exit";
  if (pool.shouldShutdown()) return "shutdown";
  if (pool.draining) return "draining";
  const now = deps.now();
  if (now >= endTime) return "deadline";
  if (belowClaimRunwayFloor(pool.claimFloor, now)) return "hard-cap";
  return undefined;
}

/**
 * Process one claimed issue in a slot and apply the serial loop's
 * bookkeeping. Returns what the slot should do next.
 */
async function runSlotIssue(
  slotId: string,
  issue: DiscoveredIssue,
  config: RunCoreConfig,
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
  endTime: number,
  pool: SlotPoolState,
  /** Set when the claim starts running, so a pre-claim throw reports nothing. */
  started: { value: boolean } = { value: false },
): Promise<"success" | "skip" | "failure" | "exit"> {
  const prefix = formatSlotPrefix({
    slotId,
    repo: issue.repo,
    issueNumber: issue.issueNumber,
  });
  const log = (message: string) => deps.log(`${prefix} ${message}`);
  log(
    `Processing issue ${issue.repo}#${issue.issueNumber}: ${issue.issueTitle} ` +
      `[${formatBuildStamp(resolveWorkerBuildInfo())}]`,
  );
  // The status line represents EVERY active slot (Issue #4181): rendered
  // from the live slot table, so a sibling finishing never blanks it.
  const holds = () =>
    pool.registry.holds().map((h) => ({
      slotId: h.slotId,
      repo: h.repo,
      issueNumber: h.issueNumber,
    }));
  const siblingsWorking = () => holds().some((h) => h.slotId !== slotId);
  await deps.setStatusWorking(renderSlotStatus(holds()));
  /** This slot's terminal status: siblings still working keep the line. */
  const settleStatus = async (outcome: "success" | "failure") => {
    if (siblingsWorking()) {
      await deps.setStatusWorking(
        renderSlotStatus(holds().filter((h) => h.slotId !== slotId)),
      );
    } else if (outcome === "success") {
      await deps.setStatusSuccess();
    } else {
      await deps.setStatusFailure();
    }
  };

  // Leaked-heartbeat sweep, slot-aware (Issue #4178): only heartbeats no
  // live hold owns may be stopped, so a sibling's healthy heartbeat is
  // never mistaken for a leak. `heldHeartbeatKeys()` — not `heldIssues()` —
  // because the maintenance lane takes heartbeats too, and sweeping a live
  // merge-conflict resolution's heartbeat hands its work to another worker
  // mid-edit (Issue #391). Production supplies the slot-aware sweep; the
  // legacy whole-process sweep is NOT called from the pool.
  if (deps.sweepLeakedHeartbeatsExcept) {
    await deps.sweepLeakedHeartbeatsExcept(pool.registry.heldHeartbeatKeys());
  }

  // Issue #460: see the sibling call site — the claim, not the outcome.
  tracker.recordClaim(issue.repo);
  // Each slot bounds its own callback context (Issue #806), so concurrent
  // slots never share a start time or a result.
  const claimedAtEpochMs = deps.now();
  // Issue #806: from here a throw is a *run* that failed, not an unclaimed
  // cycle, so the slot-level catch reports it. Restored in Issue #928 — a
  // `main` sync merge dropped this line, leaving `runStarted` permanently
  // false and every thrown slot run silently reporting nothing.
  started.value = true;
  recordFleetClaim();
  // Issue #855: busy time is per work stream, so a pool slot's utilisation
  // is reported separately from its siblings'. Fleet occupancy is "any
  // slot busy", never the sum, so a half-idle pool still reports idle.
  beginBusy(slotId, deps.now());
  // Issue #925: this slot's occupied slot-seconds — everything a claim does
  // (setup, the agent run, tests, the quality gate) is occupied, not idle.
  noteSlotActivity(slotId, "claim", deps.now());
  // Issue #925: the fleet has work again, so a later idle episode in this
  // same cycle may file again. Without this a long cycle that alternates
  // between work and idle would file only for its first idle episode.
  pool.idleHooks?.filerLatch.release();
  noteClaimStarted(deps, tracker);
  let processResult;
  try {
    tracker.recordClaimAttempt();
    processResult = await deps.processIssue(issue, endTime, slotId);
  } finally {
    tracker.overhead?.claimEnded(deps.now());
    endBusy(slotId, deps.now());
    noteSlotActivity(slotId, "idle", deps.now());
  }
  const runOutcome = processResult.ok ? processResult.value.outcome : undefined;
  /**
   * The run stood down without ever holding the claim (Issue #1139) — see
   * the serial loop's copy: releasing would strip the holder's assignment.
   */
  const claimNotHeld = processResult.ok &&
    processResult.value.claimNotHeld === true;
  /** What this slot's run reports to the post-run callbacks (Issue #806). */
  const ran = (result: "success" | "failure"): TerminalRun =>
    withProcessCallbackFacts({
      result,
      startedAtEpochMs: claimedAtEpochMs,
      guard: pool.callbackGuard,
    }, processResult);

  if (processResult.ok && processResult.value.success) {
    noteIssueProcessed(deps, issue, "success");
    tracker.recordSuccess();
    if (deps.resetScanCursor) {
      try {
        await deps.resetScanCursor();
      } catch (cursorErr) {
        log(
          `Scan cursor reset failed (continuing): ${
            cursorErr instanceof Error ? cursorErr.message : String(cursorErr)
          }`,
        );
      }
    }
    await deps.resetFailures();
    pool.consecutiveFailures = 0;
    await settleStatus("success");
    await deps.recordRepoSuccess(issue.repo);
    await releaseIssueClaim(
      deps,
      issue.repo,
      issue.issueNumber,
      runOutcome,
      ran("success"),
    );
    log(`Successfully processed ${issue.repo}#${issue.issueNumber}`);
    return "success";
  }

  const skipped = processResult.ok && processResult.value.skipped;
  if (skipped) {
    // Issue #2404: a refused claim is what makes an eligible issue
    // unclaimable, so the no-work line can only explain itself if the
    // refusal is remembered here.
    if (processResult.ok && processResult.value.claimRefusal) {
      pool.claimRefusals.set(
        `${issue.repo}#${issue.issueNumber}`,
        processResult.value.claimRefusal,
      );
    }
    noteIssueProcessed(
      deps,
      issue,
      "skip",
      undefined,
      processResult.ok ? processResult.value.claimRefusal : undefined,
    );
    await deps.recordIssueCooldown(
      issue.repo,
      issue.issueNumber,
      processResult.ok ? processResult.value.failureKind : undefined,
    );
    await releaseIssueClaim(
      deps,
      issue.repo,
      issue.issueNumber,
      runOutcome?.kind === "claim_stale" &&
        runOutcome.reason === "work_already_merged"
        ? runOutcome
        : undefined,
      undefined,
      { claimNotHeld },
    );
    if (siblingsWorking()) {
      await deps.setStatusWorking(
        renderSlotStatus(holds().filter((h) => h.slotId !== slotId)),
      );
    }
    return "skip";
  }

  noteIssueProcessed(
    deps,
    issue,
    "failure",
    fleetFailureClass(processResult.ok ? processResult.value : undefined),
  );
  await deps.recordIssueCooldown(
    issue.repo,
    issue.issueNumber,
    processResult.ok ? processResult.value.failureKind : undefined,
  );
  await deps.trackFailure(`issue|${issue.repo}|${issue.issueNumber}`);
  await settleStatus("failure");
  await deps.recordRepoFailure(issue.repo, issue.issueNumber);

  if (await deps.shouldExitOnFailures()) {
    await releaseIssueClaim(
      deps,
      issue.repo,
      issue.issueNumber,
      runOutcome,
      ran("failure"),
      { claimNotHeld },
    );
    return "exit";
  }
  await releaseIssueClaim(
    deps,
    issue.repo,
    issue.issueNumber,
    runOutcome,
    ran("failure"),
    { claimNotHeld },
  );

  // Pool-wide consecutive-failure policy (Issue #4180 keeps thresholds
  // per host): the auth-outage probe and the back-off see every slot's
  // failures, so N slots do not multiply the budget.
  pool.consecutiveFailures++;
  // The slot loop logs the stop reason; a slot that will not claim again
  // skips the auth probe and the back-off (Issue #5544).
  if (await slotShouldStop(deps, endTime, pool)) return "failure";
  if (pool.consecutiveFailures >= 2 && deps.recheckAgentAuth) {
    const probe = await deps.recheckAgentAuth();
    if (probe.authFailed) {
      deps.logError(
        `${prefix} ACTION REQUIRED: agent credential is failing (fresh auth probe ` +
          `after ${pool.consecutiveFailures} consecutive claim failures)` +
          (probe.message ? ` — ${probe.message}` : "") +
          `. Stopping claims for this cycle; the next cycle's health ` +
          `gate re-checks automatically.`,
      );
      return "exit";
    }
  }
  const backoffMs = Math.max(0, config.sleepInterval) * 1000;
  if (pool.consecutiveFailures >= 2 && backoffMs > 0) {
    log(
      `${pool.consecutiveFailures} consecutive issue failures — backing off ${
        backoffMs / 1000
      }s before the next claim.`,
    );
    await deps.sleep(backoffMs);
  }
  return "failure";
}

// ---------------------------------------------------------------------------
// Main event loop
// ---------------------------------------------------------------------------

/**
 * Log the work volume's standing totals, if the hook is wired (Issue #244).
 *
 * Best-effort: a failed walk is reported loud and never blocks the cycle.
 * Sampled twice per run (Issue #345) — at cycle start, and again at end of
 * run, which is both when the volume is at its fullest and after the clones
 * the cycle-start walk may have been too early to see.
 */
async function logWorkVolumeUsage(
  deps: RunCoreDeps,
  options: { label?: string; force?: boolean } = {},
): Promise<void> {
  if (!deps.reportWorkVolumeUsage) return;
  try {
    const line = await deps.reportWorkVolumeUsage(options);
    if (line) deps.log(line);
  } catch (err) {
    deps.logError(
      `Work volume: standing totals unavailable (continuing): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Shared mutable state for the idle hooks (Issue #925).
 *
 * The audit tick and the disagreement streak used to be closure variables
 * in `runCoreLoop`, reachable only from the end-of-cycle gate. Now that an
 * idle *slot* runs the same hooks mid-cycle, both instruments must be the
 * same instruments — a slot with its own tick counter would break the
 * correlation ids log scrapers group on, and a slot with its own streak
 * would sidestep the Issue #2475 bound.
 */
interface IdleHookState {
  /** Monotonic idle-detect correlation id (Issue #2106). */
  idleDetectTick: number;
  /**
   * How long each observer has been starved by an audit/census disagreement
   * (Issues #2475, #3526, #1051).
   *
   * Shared like the tick counter, but the count inside it is keyed per
   * observer, so a slot's claim clears only its own run.
   */
  disagreement: IdleDisagreementTracker;
  /**
   * Capacity guard so each idle slot files at most one idle-task per idle
   * episode, and the episode's total never exceeds the fleet's idle
   * capacity (Issues #925, #1083). Reset at the start of every cycle, and
   * released whenever a slot takes a claim, so a long cycle that keeps
   * cycling between work and idle can still supply the fleet.
   */
  filerLatch: IdleFilerLatch;
}

/** One observation of "there is no claimable work here" (Issue #925). */
interface IdleHookRequest {
  /**
   * Where to write the hooks' decision lines. The cycle gate passes
   * `deps.log`; an idle slot passes its own `[sN] `-prefixed logger, so the
   * `[idle-hooks]` line names the slot that had nothing to do.
   */
  log: (message: string) => void;
  /**
   * Who was starved (Issue #1051) — the slot id (`s1`, `s2`, …) for a slot
   * that scanned and was refused, or {@link IDLE_CYCLE_OBSERVER_ID} for the
   * end-of-cycle gate.
   *
   * The disagreement run is kept under this key, so `s2` claiming work
   * cannot clear the starvation `s1` has been accumulating. That pool-wide
   * clear is what made a two-slot fleet with one busy slot invisible, and it
   * is the same fault `slot_idle_accounting.ts` removed from the accounting
   * half (Issue #925).
   */
  observerId: string;
  /**
   * Whether the scan that produced this observation found claimable work.
   * Always `false` at both call sites — it is forwarded verbatim to the
   * audit, which raises `mis_classification` when its own probe disagrees.
   * Per **observer**, not per fleet: a sibling slot's claim is not evidence
   * that *this* slot had work, which is the whole of Issue #925.
   */
  scanFoundClaimable: boolean;
  /** The fleet-wide flag, reported unchanged in the `[idle-hooks]` line. */
  scanHadSuccess: boolean;
  /** See `runIdleDecisionCensus`'s `claimScanCompleted` (Issue #437). */
  claimScanCompleted: boolean;
  /** Repos the scan claimed from this cycle (Issue #460). */
  claimedRepos: readonly string[];
  /**
   * Repos this pass was never shown (Issue #898). For a slot these are the
   * repositories its siblings hold: the scan cannot disagree with the audit
   * about a repository it was not allowed to see, and without this a slot
   * idling beside a busy sibling would raise `mis_classification` on every
   * observation.
   */
  scanExcludedRepos: readonly string[];
  /**
   * Repos whose blank stream a slot on this host holds (Issue #2800). See
   * `runIdleDecisionCensus`'s `blankStreamHeldRepos`.
   */
  blankStreamHeldRepos: readonly string[];
}

/** What the hooks decided. */
interface IdleHookOutcome {
  /** The census's fleet idle reason, when it derived one (Issue #855). */
  idleReason?: FleetIdleReason;
  /** Whether the idle-task filer was invoked. */
  filed: boolean;
}

/**
 * Run the cross-repo open-PR prefetch, if wired (Issues #1486, #2662).
 *
 * Called at the start of every cycle, before every issue scan and before the
 * post-scan auto-merge pass. Inside the listing cache's TTL it is a marker
 * read and costs no call; past it - a cycle that ran work for longer than
 * 600 s - it is one search per owner where each consumer would otherwise
 * list every repo per author.
 *
 * An ordinary failure is logged and the caller carries on: the consumers
 * still have the per-repo path. A primary rate limit is re-thrown - the
 * prefetch raises one only when it had no result to reuse, and answering
 * that with per-repo listings is the storm Issue #2662 removed.
 */
async function refreshFleetPrPrefetch(deps: RunCoreDeps): Promise<void> {
  const prefetchOpenPrs = deps.prefetchFleetOpenPrs;
  if (!prefetchOpenPrs) return;
  try {
    // Issue #1587: one `gh search` per owner, outside dispatch.
    await withPriorityContext("Fleet PR Prefetch", () => prefetchOpenPrs());
  } catch (prefetchErr) {
    const message = prefetchErr instanceof Error
      ? prefetchErr.message
      : String(prefetchErr);
    if (isPrimaryRateLimitMessage(message)) throw prefetchErr;
    deps.logError(
      `[fleet-pr-prefetch] cross-repo prefetch failed: ${message} - ` +
        "falling back to per-repo listings this cycle",
    );
  }
}

/**
 * Sweep auto-merge again once the issue-scan pool has drained (Issue #1136).
 *
 * The priority 1.65 sweep runs at the top of the cycle and the Priority 2
 * scan — the pass that actually raises PRs — runs after it. The ordering
 * guaranteed that a PR raised by cycle N was never swept by cycle N, so it
 * waited for cycle N+1: up to an hour of a green, unblocked PR sitting with
 * auto-merge unarmed, freezing every sibling issue the blocking guard defers
 * to it. Five fleet PRs in one day needed a human to arm or merge them.
 *
 * Arming at PR creation is the primary fix; this is the structural backstop
 * for the paths that cannot arm (a PR whose arming call failed, an
 * unprotected base whose gated merge deferred because CI was still running
 * when the PR was raised).
 *
 * Runs only when the cycle actually did work — an idle cycle raised no PR,
 * so a second sweep would cost a `gh pr list` per repo per fleet author and
 * find exactly what the first one did. Both branches log: "swept nothing"
 * and "did not sweep" must never look the same from outside.
 *
 * The gate is a **claim**, not a success. A run that raised its PR and then
 * failed — the security gate refused, the watchdog took the run at the
 * deadline — leaves exactly the PR this pass exists for, and records only
 * `recordClaim`. Gating on success would skip the sweep in the case where
 * arming at creation is most likely to have been missed.
 *
 * Best-effort — a failure is logged loudly and the cycle continues.
 */
function runPostScanAutoMerge(
  deps: RunCoreDeps,
  tracker: WorkProgressTracker,
): Promise<void> {
  // Issue #1587: the sweep runs after the pool drains, outside priority
  // dispatch, and refreshes the open-PR list — attribute it by name.
  return withPriorityContext("Post-scan Auto-merge", async () => {
    const claimed = tracker.claimedRepos.size > 0;
    const state = `claimedRepos=${tracker.claimedRepos.size} ` +
      `foundClaimableIssue=${tracker.foundClaimableIssue} ` +
      `scanHadSuccess=${tracker.scanHadSuccess}`;
    if (!claimed && !tracker.scanHadSuccess && !tracker.foundClaimableIssue) {
      deps.log(
        `[post-scan-auto-merge] skipped reason=no-work-this-cycle ${state}`,
      );
      return;
    }
    deps.log(
      `[post-scan-auto-merge] sweeping reason=work-this-cycle ${state}`,
    );
    try {
      // Live listing, not the cache the 1.65 sweep filled before these PRs
      // existed (see {@link EnsureAutoMergeOptions.refreshOpenPrs}).
      // Issue #2662: live only where this cycle claimed - the only repos it
      // can have raised a PR in. The rest are served by the prefetch, which
      // is refreshed first: a cycle that ran work has usually outlived the
      // 600 s listing cache its start-of-cycle prefetch filled.
      await refreshFleetPrPrefetch(deps);
      const result = await deps.ensureAutoMerge({
        refreshOpenPrs: true,
        refreshRepos: [...tracker.claimedRepos],
      });
      if (!result.ok) {
        deps.logError(
          `[post-scan-auto-merge] sweep failed: ${result.error.message}`,
        );
      }
    } catch (err) {
      deps.logError(
        `[post-scan-auto-merge] sweep threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  });
}

/**
 * Refuse the idle-task filer once the run's target has passed (Issue #4243).
 *
 * Filing is a start, so nothing new begins after the target. The refusal is
 * decided before the filer latch is consumed, so a refused observation spends
 * no permit, and before the hooks run, so it makes no transcript, audit or
 * census call. Logs one line for each refused observation.
 *
 * @param now - Current epoch-ms (the caller's injected clock).
 * @param log - The observer's log sink.
 * @returns True when the filer is refused for the target.
 */
function refuseIdleFilerPastTarget(
  now: number,
  log: (message: string) => void,
): boolean {
  if (!pastRunTarget(now)) return false;
  log(
    "[idle-hooks] skipping=idle-task-filer reason=past_run_target — the run " +
      "target has passed; no idle task is raised (Issue #4243)",
  );
  return true;
}

/**
 * Run the idle-detect audit, the idle-decision census and the idle-task
 * filer for one "no claimable work" observation (Issues #2005, #2018,
 * #2023, #2048, #2106, #2475, #2811, #2813, #3526, #437, #460, #898).
 *
 * Extracted from the end-of-cycle gate by Issue #925 so an idle slot can
 * run exactly the same three instruments, in the same order, against the
 * same shared state. Running the audit anywhere the filer runs is not
 * optional: the audit compares its own probe against what the scan saw and
 * raises `mis_classification` when they disagree, so a per-slot filer with
 * a fleet-only audit would alert on every cycle.
 *
 * Best-effort throughout — every hook's throw is caught and logged so a
 * failure here can never abort the loop.
 */
function runIdleWorkHooks(
  deps: RunCoreDeps,
  state: IdleHookState,
  req: IdleHookRequest,
): Promise<IdleHookOutcome> {
  // Issue #1587: the audit, the census and the filer all issue `gh` calls
  // from outside priority dispatch — attribute them to the hooks.
  return withPriorityContext("Idle Work Hooks", async () => {
    const outcome: IdleHookOutcome = { filed: false };
    // A scan interrupted by a cooldown is blocked, not idle. Both the
    // per-slot and end-of-cycle callers share this gate: the audit and
    // census also consume API quota and must not prolong a burst limit.
    if (await deps.isRateLimitActive()) {
      req.log(
        `[idle-hooks] foundClaimableIssue=${req.scanFoundClaimable} scanHadSuccess=${req.scanHadSuccess} skipping=idle-hooks reason=rate_limit_active`,
      );
      return outcome;
    }
    await deps.runTranscriptScan?.();
    const flagFragment =
      `foundClaimableIssue=${req.scanFoundClaimable} scanHadSuccess=${req.scanHadSuccess}`;
    // Issue #2106: run the idle-detect audit at the same gate
    // as the filer so its `[idle-detect] ...` lines (and the
    // `mis_classification` ALERT when the probe disagrees with
    // the scan) appear in the log immediately before the filer
    // makes its decision. Best-effort — any throw is caught
    // and logged so an audit failure never aborts the loop.
    let auditClaimableTotal: number | null = null;
    if (deps.runIdleDetectAudit) {
      state.idleDetectTick += 1;
      try {
        const auditResult = await deps.runIdleDetectAudit({
          tick: state.idleDetectTick,
          scanFoundClaimable: req.scanFoundClaimable,
          // Issue #898: the scan and the audit cannot disagree about
          // a repository the scan was never shown.
          scanExcludedRepos: req.scanExcludedRepos,
        });
        if (
          auditResult !== undefined &&
          typeof auditResult.claimableTotal === "number"
        ) {
          auditClaimableTotal = auditResult.claimableTotal;
        }
      } catch (auditErr) {
        const msg = auditErr instanceof Error
          ? auditErr.message
          : String(auditErr);
        req.log(`Idle-detect audit failed (continuing): ${msg}`);
      }
    }
    // Issue #2811: emit the per-repo claimable-work census at the
    // idle-task filing decision point so the idle-vs-work-on
    // inversion is observable from the log alone. Best-effort —
    // any throw is caught and logged, never aborting the loop
    // (mirrors the `Idle-task filer failed (continuing)` pattern).
    // Issue #2813: capture the census's fleet-global inversion
    // verdict (cache-backed — no extra issue-list call) so it can
    // suppress the filer below when real work exists anywhere in
    // the monitored set, even when it was only deferred this cycle.
    //
    // Issue #437: the census is also told whether the scan
    // completed an eligibility pass this cycle. Every VibeCoder
    // inversion alert on 2026-08-26 followed a `stop reason=deadline`
    // line by about a minute — the scan had stopped before its next
    // claim and never evaluated the backlog — yet three such cycles
    // escalated to a human as "the claim scan keeps refusing" work
    // nothing had refused.
    let censusInversionDetected = false;
    if (deps.runIdleDecisionCensus) {
      try {
        const censusResult = await deps.runIdleDecisionCensus({
          decisionPoint: "filing",
          claimScanCompleted: req.claimScanCompleted,
          // Issue #460: a repo the scan served is not one it refused.
          claimedRepos: [...req.claimedRepos],
          // Issue #898: nor is one it was never shown. A slot or the
          // maintenance lane holding a repo makes it invisible to
          // the scan, which then records no reason for any of its
          // issues — the empty section in every escalation filed.
          scanExcludedRepos: req.scanExcludedRepos,
          // Issue #2800: the pool refuses a sibling every non-milestone
          // issue of a repo whose blank stream a slot holds.
          blankStreamHeldRepos: req.blankStreamHeldRepos,
        });
        if (
          censusResult !== undefined &&
          censusResult.inversionDetected === true
        ) {
          censusInversionDetected = true;
        }
        // Issue #855: the census already knows why every repo was
        // passed over, so it names the reason the fleet's idle
        // seconds are booked against.
        if (censusResult?.idleReason !== undefined) {
          outcome.idleReason = censusResult.idleReason;
        }
      } catch (censusErr) {
        const msg = censusErr instanceof Error
          ? censusErr.message
          : String(censusErr);
        req.log(`Idle-decision census failed (continuing): ${msg}`);
      }
    }
    // Budget guard: when the audit's independent probe already
    // sees claimable work somewhere in the monitored set, the
    // scan loop's `foundClaimableIssue=false` is almost
    // certainly mis-classification (see Issue #2106 and the
    // private-repo-10 #45-#48 incident). Filing more `idle-task`
    // wrappers won't help and burns GraphQL budget the next
    // iteration needs to actually claim the existing ones, so
    // skip the filer this iteration. The next iteration's
    // scan gets a fresh chance to pick up the existing
    // claimable issues.
    //
    // Issue #2475: bound the short-circuit so a *persistent*
    // disagreement cannot suppress filing indefinitely. Each
    // disagreement observation extends this observer's run and
    // emits a structured diagnostic; while the run stays inside
    // the bound the filer is skipped as before, but once it
    // exceeds the bound exactly ONE filer attempt is forced
    // through and the run restarts — so a durable disagreement
    // still produces wrappers without re-introducing the #2106
    // wrapper flooding.
    //
    // Issue #1051: the run is measured in elapsed time (so it
    // does not silently depend on the liveness-guard cadence),
    // kept per starved observer (so a sibling slot's claim
    // cannot clear it) and persisted across the worker's roughly
    // hourly restarts. Without all three the bound could never
    // be reached and the fleet filed no idle-task for ten days.
    // Issue #1915: while the week-pace guard is engaged (Issue #1885) the
    // scan claims no `low-priority` and no `idle-task` issue until the weekly
    // window resets, so nothing the filer raises can be picked up this week —
    // and raising it means walking every monitored repository, which on
    // GRQ-25 spent ~800 of the fleet's shared 5,000 GraphQL points a cycle to
    // file nothing at all. Filing is deferred here, above the disagreement
    // chain, so the cost is not paid at any point in it.
    //
    // The observation is *agreement*, not a disagreement: every eligible
    // issue was refused by a rule the fleet applied deliberately, which is
    // exactly what the "no disagreement" branch below means, so this
    // observer's run is cleared rather than extended. Without that, the
    // guard's own suppression accumulated toward the #2475 bound and forced
    // the filer through it every twenty minutes for the rest of the week.
    if (deps.weekPaceEngaged?.() === true) {
      await state.disagreement.clear(req.observerId);
      req.log(
        `[idle-hooks] ${flagFragment} skipping=idle-task-filer reason=week_pace_engaged — pace guard engaged, idle-task filing deferred`,
      );
      return outcome;
    }
    // Issue #3628: below the idle floor the scan already deferred idle-task
    // collection, so nothing the filer could raise would be claimable before
    // the window resets — and the filer's decision walk costs ~800 of the
    // fleet's shared GraphQL points a cycle (the Issue #1915 measurement).
    // Deferred here, exactly like the week-pace gate above: a deliberate
    // deferral clears the disagreement run rather than accumulating toward
    // the #2475 bound. The week-pace check stays first (free) so the quota
    // probe is only paid when pace is not engaged.
    if (deps.idleFilerQuotaDeferred) {
      const quotaIdleReason = await deps.idleFilerQuotaDeferred();
      if (quotaIdleReason !== null) {
        await state.disagreement.clear(req.observerId);
        req.log(
          `[idle-hooks] ${flagFragment} skipping=idle-task-filer ` +
            `reason=graphql_quota_below_idle_floor — ${quotaIdleReason}`,
        );
        return outcome;
      }
    }
    const nowMs = deps.now();
    const auditDisagrees = auditClaimableTotal !== null &&
      auditClaimableTotal > 0;
    if (censusInversionDetected) {
      // Issue #2813: the cache-backed census found an open,
      // unblocked top-priority/work-on/low-priority issue
      // somewhere in the monitored set — even if it was only
      // deferred this cycle by nice/rotation/cooldown. The fleet
      // has real work, so filing an idle-task would invert
      // priority (#2806). Suppress the filer this iteration.
      //
      // Issue #3526: the suppression participates in the same
      // #2475 bound as the audit disagreement instead of clearing
      // the streak. The census does not model every rule the scan
      // applies (open-PR blocking, milestone occupancy, TOCTOU,
      // cooldowns), so its "there is work" verdict can be wrong
      // about work the scan will never claim — in the host-23
      // incident one open PR made the whole low-priority backlog
      // unclaimable while the census counted it as available, and
      // the then-unconditional streak reset suppressed the filer
      // for hours. Once the run exceeds the bound, exactly ONE
      // filer attempt is forced through and the run restarts, so
      // a durable census/scan divergence still produces wrappers
      // without re-introducing the #2106 wrapper flooding.
      //
      // The observation is recorded whether or not a filer hook is
      // wired — the bound describes the disagreement, not the hook —
      // so a caller with no filer (test deps only; production always
      // wires one) sees the run restart with nothing filed.
      const streak = await state.disagreement.record(req.observerId, nowMs);
      const streakFragment = formatIdleDisagreementFragment(
        req.observerId,
        streak,
      );
      if (streak.action === "bound-exceeded" && deps.runIdleTaskFiler) {
        req.log(
          `[idle-hooks] ${flagFragment} invoking=idle-task-filer reason=census_inversion_bound_exceeded ${streakFragment}`,
        );
        try {
          outcome.filed = true;
          await deps.runIdleTaskFiler();
        } catch (filerErr) {
          const msg = filerErr instanceof Error
            ? filerErr.message
            : String(filerErr);
          req.log(`Idle-task filer failed (continuing): ${msg}`);
        }
      } else {
        req.log(
          `[idle-hooks] ${flagFragment} skipping=idle-task-filer reason=unblocked_work_exists ${streakFragment}`,
        );
      }
    } else if (auditDisagrees && deps.runIdleTaskFiler) {
      const streak = await state.disagreement.record(req.observerId, nowMs);
      const streakFragment = formatIdleDisagreementFragment(
        req.observerId,
        streak,
      );
      // Structured diagnostic on every disagreement so the
      // scan/probe mismatch is observable per iteration.
      req.log(
        `[idle-hooks] ${flagFragment} action=audit_scan_disagreement claimable_total=${auditClaimableTotal} ${streakFragment}`,
      );
      if (streak.action === "bound-exceeded") {
        // Bound exceeded: force a single filer attempt. The run
        // has already restarted from this observation, so we do
        // not file again until the disagreement persists for
        // another full bound.
        req.log(
          `[idle-hooks] ${flagFragment} invoking=idle-task-filer reason=audit_disagreement_bound_exceeded ${streakFragment}`,
        );
        try {
          outcome.filed = true;
          await deps.runIdleTaskFiler();
        } catch (filerErr) {
          const msg = filerErr instanceof Error
            ? filerErr.message
            : String(filerErr);
          req.log(`Idle-task filer failed (continuing): ${msg}`);
        }
      } else {
        req.log(
          `[idle-hooks] ${flagFragment} skipping=idle-task-filer reason=audit_found_claimable claimable_total=${auditClaimableTotal} ${streakFragment}`,
        );
      }
    } else if (deps.runIdleTaskFiler) {
      // No disagreement (probe agreed, audit unavailable, or no
      // positive claimable total) — this observer's run ends
      // here and the filer runs as usual.
      await state.disagreement.clear(req.observerId);
      req.log(
        `[idle-hooks] ${flagFragment} invoking=idle-task-filer`,
      );
      try {
        outcome.filed = true;
        await deps.runIdleTaskFiler();
      } catch (filerErr) {
        const msg = filerErr instanceof Error
          ? filerErr.message
          : String(filerErr);
        req.log(`Idle-task filer failed (continuing): ${msg}`);
      }
    } else {
      req.log(
        `[idle-hooks] ${flagFragment} skipping=idle-task-filer reason=no_hook`,
      );
    }
    return outcome;
  });
}

/**
 * Points the account must still hold for a rate-limit refusal to be read as
 * a stale latch rather than the hour's quota being gone (Issue #1888).
 * Mirrors `SECONDARY_LIMIT_MIN_REMAINING` in `github.ts`: below it the
 * refusal is the real thing and the pause stands.
 */
const QUOTA_REOPENED_MIN_REMAINING = 100;

/**
 * Whether the GraphQL window has (re)opened despite a rate-limit refusal
 * (Issue #1888). Probes once; a probe that cannot run or reports the quota
 * spent answers `false`, so the existing pause is the default.
 */
async function quotaWindowReopened(deps: RunCoreDeps): Promise<boolean> {
  if (!deps.readGraphqlQuota) return false;
  let reading: { limit: number; remaining: number; reset: number } | null;
  try {
    reading = await deps.readGraphqlQuota();
  } catch {
    return false;
  }
  if (reading === null || reading.remaining < QUOTA_REOPENED_MIN_REMAINING) {
    return false;
  }
  clearPrimaryQuotaLatch();
  deps.log(
    `Rate limit reported mid-cycle, but the GraphQL window has reopened — ` +
      `${reading.remaining}/${reading.limit} points available, resets ${
        formatRateLimitReset(reading.reset, Math.floor(deps.now() / 1000))
      }. Clearing the stale latch and continuing (Issue #1888).`,
  );
  return true;
}

/**
 * The per-cycle `gh` call telemetry (Issues #1671, #4299, #1845, #1924,
 * #1456): what this process spent, where the wall time went, which priority
 * spent it, the GraphQL share, and the account's quota as GitHub counts it.
 *
 * Emitted at the end of a completed cycle and, since Issue #1843, from the
 * primary-rate-limit catch too — the cycle that exhausted the quota is the
 * one whose breakdown an operator most needs, and it was the one skipped.
 * Best-effort: a failed quota probe costs the last line only.
 */
async function logCycleGhTelemetry(deps: RunCoreDeps): Promise<void> {
  deps.log(formatGhCallSummary());
  deps.log(formatCycleTimingsSummary(deps.now()));
  deps.log(formatGhCallsByPrioritySummary());
  deps.log(formatGraphQLSummary());
  // Issue #2409: which call shapes spent it — `pr list` by author, by head, a
  // label listing — so the largest consumer is read off the log, not guessed.
  deps.log(formatGhCallShapesSummary());
  if (deps.describeGraphqlQuota) {
    try {
      const quotaLine = await deps.describeGraphqlQuota();
      if (quotaLine) deps.log(quotaLine);
    } catch (err) {
      deps.log(
        `graphql-quota: probe failed (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
    }
  }
  // Issue #1950: which repositories are failing at setup, and how long each
  // is backed off for. Previously the pattern was only ever visible in a
  // hand-written weekly report.
  if (deps.describeRepoFastFailures) {
    try {
      const line = await deps.describeRepoFastFailures();
      if (line) deps.log(line);
    } catch (err) {
      deps.log(
        `repo-fast-failures: state unreadable (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
    }
  }
}

/**
 * How often, while a fallback provider stands in, the health gate re-checks
 * the preferred provider's credentials for budget (Issue #2637): the credential
 * pool's own snapshot age, so a re-check costs at most one probe per token.
 */
const PREFERRED_PROVIDER_RECHECK_MS = 10 * 60_000;

/** The active provider's id, or undefined when it cannot be resolved. */
function activeProviderIdOrUndefined(): string | undefined {
  try {
    return selectAgentProvider().id;
  } catch {
    return undefined;
  }
}

/**
 * Describe why a health probe failed, for the line that reports it
 * (Issue #3180). A failed `Result` yields its error; an unhealthy value its
 * message, or its exit code when the probe gave no message. Without this the
 * operator saw only "health check failed — skipping cycle" and had to read
 * `dmesg` to learn the root filesystem had gone read-only.
 *
 * @param health - The probe's result
 * @returns A one-line reason, never empty
 */
export function describeHealthCheckFailure(
  health: Result<{ healthy: boolean; exitCode?: number; message?: string }>,
): string {
  if (!health.ok) return health.error.message || String(health.error);
  const message = health.value.message?.trim();
  if (message) return message;
  return health.value.exitCode === undefined
    ? "no reason reported"
    : `exit ${health.value.exitCode}, no reason reported`;
}

/**
 * Probe the configured fallback providers in order for a healthy one
 * (Issue #2055).
 *
 * Called only when the active provider's health check failed with
 * `exitCode: 3` — a usage/rate limit, or another classified provider outage
 * (quota exhaustion or model unavailability, Issue #4014) — the same failure
 * classes the invocation-layer `agent_provider_fallback` path fires on. Each
 * alternative is probed with the same health check; the first healthy id is
 * returned and the caller switches the active provider for this run. A failed
 * alternative is logged loudly rather than skipped silently, because an
 * operator who configured it as the fallback needs to know it is down too.
 *
 * @param deps - Injected dependencies
 * @param config - Loop configuration carrying the ordered alternatives
 * @returns The first healthy alternative id, or undefined when none is
 *   healthy (or none is configured — the caller's skip-cycle path stands).
 */
async function probeHealthGateFallback(
  deps: RunCoreDeps,
  config: RunCoreConfig,
): Promise<string | undefined> {
  // Issue #5079: in auto mode the failing provider need not be the preferred
  // one, so the preferred subscription is probed first when it is not the
  // provider that just failed. The configured list already puts the other
  // subscriptions ahead of the pay-per-call alternatives.
  const active = activeProviderIdOrUndefined();
  const preferred = configuredProviderFallbackPolicy()?.preferred;
  const order = [
    ...new Set([
      ...(preferred && preferred !== active ? [preferred] : []),
      ...config.agentProviderFallback,
    ]),
  ];
  for (const id of order) {
    const probe = await deps.checkClaudeHealth(id);
    if (probe.ok && probe.value.healthy) return id;
    deps.logError(
      `[provider-fallback] alternative ${id} is not healthy ` +
        `(${describeHealthCheckFailure(probe)}) — ` +
        `trying the next configured alternative (Issue #2055)`,
    );
  }
  return undefined;
}

/**
 * Run the main worker event loop.
 *
 * This is the top-level orchestration: PID locking, initialisation, the
 * priority dispatch loop, rate limiting, circuit breaker integration,
 * and graceful shutdown.
 *
 * @param config - Loop configuration
 * @param deps - Injected dependencies
 * @returns Summary of the run
 */
export async function runCoreLoop(
  config: RunCoreConfig,
  deps: RunCoreDeps,
): Promise<RunCoreResult> {
  const tracker = createWorkProgressTracker();
  // Issue #925: one set of idle instruments for the whole run, shared by
  // the end-of-cycle gate and by every idle slot.
  //
  // `idleDetectTick` (Issue #2106) is the monotonic correlation id the
  // idle-detect audit stamps on its per-repo lines and per-tick summary.
  // `disagreement` (Issues #2475, #3526, #1051) measures how long each
  // observer has been refused work while the probe or the census insists
  // there is some, so the #2106 budget-guard short-circuit cannot suppress
  // the idle-task filer for ever. It is keyed per observer and persisted to
  // the work volume, because as a single in-memory counter reset by any
  // slot's claim the bound could never be reached. `filerLatch` is the
  // Issue #925 single-flight guard.
  //
  // Where the state that outlives a run is kept — the streak here and the
  // lane-rotation cursor below. `config.workDir` and nothing else; see
  // {@link resolveRunStateWorkDir}. Absent, the streak degrades to in-memory,
  // the pre-#1051 behaviour and honest for a caller with no volume.
  const resolvedWorkDir = resolveRunStateWorkDir(config);
  const idleHookState: IdleHookState = {
    idleDetectTick: 0,
    disagreement: createIdleDisagreementTracker({
      workDir: resolvedWorkDir,
      log: (message) => deps.logError(message),
    }),
    // Issue #1083: the latch is bounded by the fleet's idle capacity, read
    // from the #925 ledger at each attempt rather than fixed at one. Six
    // idle slots may raise six idle tasks; a fully occupied fleet raises
    // none.
    filerLatch: new IdleFilerLatch(() => getIdleSlotCapacity()),
  };
  // Issue #2479: monotonic per-cycle counter so the liveness guard runs on
  // a bounded cadence (see LIVENESS_CHECK_CADENCE) instead of every cycle.
  let livenessTick = 0;
  const startTime = deps.now();
  // Issue #1780: pull `endTime` up so the pre-flight pause-and-resume
  // path can refuse to wait past the run-duration cap.
  const endTime = startTime + config.runDurationSeconds * 1000;

  // Issue #4242: resolve the run timeline once at start, publish it for any
  // later reader, and log it beside the `Run hard cap:` line the execute
  // phase logs per execution.
  const timeline = resolveRunTimeline({
    startedMs: startTime,
    runDurationSeconds: config.runDurationSeconds,
    runFinishSeconds: config.runFinishSeconds,
    env: deps.env ?? (() => undefined),
    killAfterSeconds: config.claudeKillAfterSeconds,
    warn: deps.logWarn ?? deps.log,
  });
  setRunTimeline(timeline);
  deps.log(`Run timeline: ${describeRunTimeline(timeline)}`);
  // Issue #6206: what the run spends before its first claim and after its
  // last, so an operator can judge what a longer target would save.
  const overhead = createRunOverheadClock(
    startTime,
    deps.env ?? (() => undefined),
  );
  tracker.overhead = overhead;

  // Log the configured concurrency once at loop start (Issue #4174). Above
  // one slot the Priority-2 scan runs as a pool (Issue #4177); the effective
  // count may be lowered under memory pressure (Issue #4179).
  deps.log(
    `Concurrency: maxConcurrentIssues=${config.maxConcurrentIssues} ` +
      (config.maxConcurrentIssues > 1
        ? `(issue pool; effective slots may be lowered under memory pressure)`
        : `(serial loop; claims run one at a time)`),
  );

  // What the work volume is holding right now (Issue #244) — the standing
  // totals beside the concurrency line, so growth is visible before the
  // host-disk gate stops the cycle claiming.
  await logWorkVolumeUsage(deps);

  let plannedShutdown = false;
  let exitedOnFailures = false;
  // Set only on the unhandled-error path below (Issue #563).
  let fatalError = false;
  let shutdownRequested = false;
  const cycleSleepAbort = new AbortController();
  /** Set when the daily spend ceiling stopped the cycle (Issue #3648). */
  let spendCeilingReached = false;
  /** Set when guest memory stayed low, so the run ends (Issue #6162). */
  let guestMemoryLow = false;
  /** Set once the low host disk has been reported this cycle (Issue #226). */
  let hostDiskLowReported = false;
  /** Set once the work-volume fault has been reported this cycle (Issue #229). */
  let workVolumeFaultReported = false;
  /** Set once blind disk telemetry has been reported (Issue #345). */
  let diskTelemetryBlindReported = false;
  // Issue #2602: tracks whether the latest iteration's health checks passed.
  // Starts false so a run that never reaches a healthy iteration (e.g. Claude
  // 401 every cycle) does not report healthy at end of run.
  let lastHealthCheckPassed = false;
  /**
   * Issue #2637: the provider the health gate switched away from, while this
   * run is on a fallback, and when its pool was last re-checked for a
   * credential with budget again. Undefined while on the preferred provider.
   */
  let fallbackSwitchedFrom: string | undefined;
  let preferredRecheckedAtMs = 0;
  /**
   * Set once this run stopped for quota exhaustion (Issue #342): the wait
   * would outlast the run-duration cap, so the run ends and the supervisor
   * re-probes on its own fixed cadence.
   */
  let quotaPaused = false;
  /** Issue #5973: the run ended so the launcher can select another token. */
  let relaunchedForCredential = false;
  /** Issue #5973: the held credential that run found spent, for the host. */
  let spentCredential: { label: string; resetEpochMs: number } | undefined;
  /** Reset the quota pause was waiting on, in Unix seconds (Issue #342). */
  let quotaResetEpochSeconds = 0;
  /** Set when the root filesystem stopped being writable (Issue #3179). */
  let rootFilesystemFault: RootFilesystemFault | null = null;
  /**
   * Why the fleet was idle this cycle (Issue #855). Set from the idle
   * census when the scan claimed nothing, and used to attribute the
   * cycle's idle seconds — and the run's trailing segment.
   */
  let fleetIdleReason: FleetIdleReason = "unknown";
  /** Set once the fleet summary has been emitted, so `finally` is a no-op. */
  let fleetSummaryEmitted = false;
  /** Set once hard-kill evidence has been reported (Issue #4254). */
  let hardKillsReported = false;
  /** Wall-clock the current scan cycle opened (Issue #1955). */
  let cycleStartedAtMs = startTime;
  let cycleProviderHealthConfirmed: string | undefined;
  let cycleFleetStart = getFleetTelemetry(startTime);
  // Issue #2447: the reading captured at the end of the previous cycle, so
  // the end-of-cycle sleep can pace itself against how much of the window the
  // account spent across the cycle that just finished. The first cycle has no
  // previous reading, so it sleeps the fixed interval.
  let lastGraphqlQuotaReading: GraphqlQuotaReading | null = null;
  /** When that reading was taken, so the spend and its span share a window. */
  let lastGraphqlQuotaReadingAtMs = startTime;
  // Issue #2449: set by the end-of-cycle quota probe when the window is at or
  // below its reserve, and consumed by the next cycle's dispatch, which skips
  // the `deferrable` sweeps for that cycle. Consumed, not merely read: only a
  // fresh reading re-arms it, so a skip can never outlive the reading behind
  // it — a cycle that takes no reading (no dep, a `null` reading, a probe that
  // threw, the circuit-breaker branch, a rate-limit pause) skips nothing.
  let budgetInReserve = false;

  // Name waits after the liveness tick separately from concurrently finishing slots.
  const cycleEndStep = <T>(step: string, work: () => Promise<T>): Promise<T> =>
    withPhaseProgress({
      label: `cycle_end_${step}`,
      log: (message) => deps.log(message),
      now: deps.now,
    }, work);

  const fireCycleCallback = (
    reason: CycleEndReason,
    hostUsagePaused = false,
  ): Promise<void> => {
    const finishedAt = deps.now();
    const provider = deps.providerAvailability?.();
    const providerAvailability = hostUsagePaused || provider === "unavailable"
      ? "unavailable" as const
      : (provider ?? "pinned") === cycleProviderHealthConfirmed
      ? "available" as const
      : undefined;
    return dispatchCycleCallback(deps, {
      ...(providerAvailability === undefined ? {} : { providerAvailability }),
      startedAtEpochMs: cycleStartedAtMs,
      finishedAtEpochMs: finishedAt,
      issuesScanned: tracker.issuesScanned,
      claimsAttempted: tracker.claimsAttempted,
      claimsTaken: tracker.claimedRepos.size,
      endReason: reason,
      fleetSummary: fleetSummaryDelta(
        cycleFleetStart,
        getFleetTelemetry(finishedAt),
      ),
    });
  };

  // Issue #855: open the fleet accumulation window. Everything from here
  // is either occupied, blocked, or idle for a recorded reason.
  startFleetTelemetry(startTime);
  // Issue #925: and the per-slot window beside it. Fleet occupancy is "at
  // least one stream busy", which reads a half-idle pool as fully occupied;
  // this measures the same run against the capacity the operator configured,
  // so `1 of 2 slots busy` is 50% rather than 100%.
  startSlotIdleAccounting(startTime, config.maxConcurrentIssues);

  /**
   * Close the current segment, log the fleet summary and persist the
   * sidecar (Issue #855). Best-effort — a telemetry failure is reported
   * but never aborts or fails the run.
   */
  async function emitFleetSummary(reason: FleetIdleReason): Promise<void> {
    recordCycleIdle(reason, deps.now());
    deps.log(formatFleetSummary(deps.now()));
    // Issue #925: occupied slot-seconds against available slot-seconds, so
    // an idle slot beside a busy sibling is a number an operator can trend.
    deps.log(formatSlotUtilisationSummary(deps.now()));
    if (!deps.writeFleetTelemetrySummary) return;
    try {
      await deps.writeFleetTelemetrySummary();
    } catch (telemetryErr) {
      const msg = telemetryErr instanceof Error
        ? telemetryErr.message
        : String(telemetryErr);
      deps.log(`Fleet telemetry write failed (continuing): ${msg}`);
    }
  }

  /**
   * The end-of-cycle sleep for the `scanHadSuccess` branch (Issue #2447):
   * paced by what the account spent since the previous reading when that
   * exceeds what the remaining window can afford per cycle. A missing dep or
   * a `null` reading (the probe could not run) keeps today's fixed sleep; a
   * probe that throws keeps it too and says so, rather than going quiet.
   * Emits the one `budget-pacing:` line itself, only when pacing moved the
   * sleep.
   */
  async function pacedEndOfCycleSleepSeconds(
    baseSleepSeconds: number,
  ): Promise<number> {
    if (!deps.readGraphqlQuota) return baseSleepSeconds;
    let reading: { limit: number; remaining: number; reset: number } | null;
    try {
      reading = await cycleEndStep(
        "quota_probe",
        () => deps.readGraphqlQuota!(),
      );
    } catch (error) {
      warnOf(deps)(
        `budget-pacing: the GraphQL quota probe threw, so the fixed ` +
          `${baseSleepSeconds}s sleep stands — ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
      return baseSleepSeconds;
    }
    if (reading === null) return baseSleepSeconds;
    // Read from the reading itself, not from the pacing decision below, so
    // the run's first reading — which has no previous reading to diff a spend
    // against — already tiers the next cycle (Issue #2449). Same rule either
    // way: `computePacedSleepSeconds` reports this very function's result.
    budgetInReserve = isInReserve(reading.limit, reading.remaining);

    // `graphqlSpendBetween` diffs `used`, which this dep does not carry. Both
    // readings synthesise it the same way, so the difference it takes is the
    // exact fall in `remaining` — the spend we want — and it still resets the
    // diff when the window rolls over. `source` is not read.
    const current: GraphqlQuotaReading = {
      limit: reading.limit,
      remaining: reading.remaining,
      used: reading.limit - reading.remaining,
      reset: reading.reset,
      source: "headers",
    };
    const previous = lastGraphqlQuotaReading;
    const previousAtMs = lastGraphqlQuotaReadingAtMs;
    lastGraphqlQuotaReading = current;
    lastGraphqlQuotaReadingAtMs = deps.now();
    // The first reading of the run has nothing to diff against.
    if (previous === null) return baseSleepSeconds;

    const spentLastCycle = graphqlSpendBetween(previous, current);
    // The span the spend accrued over is the time since the *previous
    // reading*, not since this cycle opened: a cycle that left by the
    // circuit-breaker branch or a rate-limit pause took no reading, so its
    // spend is still inside this diff. Measuring both over the same span
    // keeps the spend-per-cycle estimate honest (Issue #2447).
    const spanSeconds = Math.max(1, (deps.now() - previousAtMs) / 1000);
    const decision = computePacedSleepSeconds({
      limit: reading.limit,
      remaining: reading.remaining,
      reset: reading.reset,
      nowSeconds: Math.floor(deps.now() / 1000),
      spentLastCycle,
      cycleSeconds: spanSeconds,
      baseSleepSeconds,
    });
    if (decision.sleepSeconds === baseSleepSeconds) return baseSleepSeconds;

    const logLine = `budget-pacing: remaining=${reading.remaining} ` +
      `affordable/cycle=${Math.round(decision.affordablePerCycle)} ` +
      `spent=${spentLastCycle} sleep=${
        Math.round(decision.sleepSeconds)
      }s (${decision.reason})`;
    // Inside the reserve the window is all but spent and the worker is being
    // throttled — degraded but continuing, so WARNING. An ordinary stretch is
    // the feature working as designed, so INFO.
    if (decision.inReserve) warnOf(deps)(logLine);
    else deps.log(logLine);
    return decision.sleepSeconds;
  }

  // Build result helper
  function buildResult(reason: string): RunCoreResult {
    const durationSeconds = (deps.now() - startTime) / 1000;
    return {
      plannedShutdown,
      skippedDueToPidLock: false,
      exitedOnFailures,
      fatalError,
      issuesProcessed: tracker.issuesProcessed,
      durationSeconds,
      exitReason: reason,
      quotaPaused,
      ...(quotaPaused && quotaResetEpochSeconds > 0
        ? { quotaResetEpochMs: quotaResetEpochSeconds * 1000 }
        : {}),
      ...(quotaPaused && spentCredential ? { spentCredential } : {}),
      ...(rootFilesystemFault ? { rootFilesystemFault } : {}),
      lastHealthCheckPassed,
    };
  }

  /**
   * Pause until the GitHub rate-limit reset epoch, honouring shutdown
   * and the run-duration cap. Returns a discriminated outcome so each
   * call site can decide whether to retry, break, or fall through.
   * Issue #1780.
   */
  async function pauseUntilRateLimitReset(
    resetEpoch: number,
    source: string,
    /**
     * What the fleet was blocked on (Issue #855). Every caller but the
     * mid-loop signal branch knows statically that it is GitHub.
     */
    blockKind: "rate_limited" | "usage_blocked" = "rate_limited",
  ): Promise<{ outcome: "ok" | "shutdown" | "cap" | "duration" | "error" }> {
    // Refuse to wait past the run-duration cap — exit cleanly so the
    // supervisor can respawn for the next window.
    const waitMs = (resetEpoch - Math.floor(deps.now() / 1000)) * 1000;
    if (deps.now() + Math.max(0, waitMs) >= endTime) {
      // Issue #342: this is the quota-pause exit. Record it so the driver can
      // declare it to the supervisor — a clean pause that shares its exit
      // status with a crash is read as a crash, and the host then backs off
      // exponentially instead of re-probing hourly.
      quotaPaused = true;
      quotaResetEpochSeconds = resetEpoch;
      deps.log(
        `${source}: rate-limit wait would exceed run-duration cap — exiting cleanly`,
      );
      return { outcome: "duration" };
    }

    const waitResult = await waitUntilRateLimitReset(
      { resetEpoch },
      {
        now: () => Math.floor(deps.now() / 1000),
        sleep: (ms) => deps.sleep(ms),
        shouldShutdown: () => shutdownRequested,
        // Periodic heartbeat so the worker does not appear hung during
        // long rate-limit pauses (Issue #1903).
        log: (msg) => deps.log(`${source}: ${msg}`),
      },
    );
    if (!waitResult.ok) {
      deps.log(
        `${source}: rate-limit wait failed: ${waitResult.error.message}`,
      );
      return { outcome: "error" };
    }
    // Issue #855: the seconds the fleet actually spent blocked, whatever
    // ended the wait. A wait cut short by shutdown still cost that time.
    recordBlockedSeconds(blockKind, waitResult.value.waited);
    // Issue #925: no slot is idle while the fleet waits for a quota to
    // refresh — every configured slot is blocked, so the capacity the pause
    // consumed is booked to the block, by reason, and never to idle.
    recordBlockedSlotSeconds(blockKind, waitResult.value.waited);
    if (waitResult.value.aborted === "shutdown") {
      deps.log(`${source}: shutdown during rate-limit wait — exiting cleanly`);
      return { outcome: "shutdown" };
    }
    if (waitResult.value.aborted === "cap") {
      deps.log(`${source}: rate-limit wait hit safety cap — proceeding`);
      return { outcome: "cap" };
    }
    deps.log(
      `${source}: resumed after ${waitResult.value.waited}s rate-limit wait`,
    );
    return { outcome: "ok" };
  }

  /**
   * Persist the scan cursor at the given priority (Issue #2427). Best-effort —
   * a throw is logged and swallowed so cursor I/O never aborts the loop.
   */
  async function saveCursor(priority: number): Promise<void> {
    if (!deps.saveScanCursor) return;
    try {
      await deps.saveScanCursor(priority);
    } catch (cursorErr) {
      deps.log(
        `Scan cursor save failed (continuing): ${
          cursorErr instanceof Error ? cursorErr.message : String(cursorErr)
        }`,
      );
    }
  }

  // --- PID lock check ---
  const pidCheck = await deps.checkPidFile();
  if (!pidCheck.canProceed) {
    deps.log(`PID lock: ${pidCheck.message}`);
    return {
      plannedShutdown: true,
      skippedDueToPidLock: true,
      exitedOnFailures: false,
      fatalError: false,
      issuesProcessed: 0,
      durationSeconds: 0,
      exitReason: pidCheck.message,
      quotaPaused: false,
      lastHealthCheckPassed: false,
    };
  }

  // Claim PID file
  await deps.claimPidFile();

  // --- Signal handling ---
  const shutdownHandler = () => {
    shutdownRequested = true;
    cycleSleepAbort.abort();
  };
  deps.addSignalListener("SIGTERM", shutdownHandler);
  deps.addSignalListener("SIGINT", shutdownHandler);

  // Issue #4822: background startup sweeps started by initialisation. Held
  // here so the outer `finally` can give them a bounded grace on every exit.
  const deferredSweeps: DeferredSweep[] = [];

  try {
    // --- Pre-flight GitHub rate-limit gate ---
    // `gh api rate_limit` is a free call. If the primary GraphQL quota is
    // already exhausted, pause-and-resume in place rather than exiting
    // and forcing the supervisor to respawn every 30s until the reset
    // (Issue #1780; see Issue #1523 for the original graceful exit).
    let preflight = await deps.preflightGitHubRateLimit();
    while (preflight.rateLimited && !shutdownRequested) {
      const resetEpoch = Math.floor(deps.now() / 1000) +
        Math.max(1, preflight.remainingSeconds);
      deps.log(
        `Pre-flight: ${preflight.message} — pausing until reset ${
          formatRateLimitReset(resetEpoch, Math.floor(deps.now() / 1000))
        }`,
      );
      const wait = await pauseUntilRateLimitReset(resetEpoch, "Pre-flight");
      if (wait.outcome === "shutdown") {
        return buildResult("Shutdown during pre-flight rate-limit wait");
      }
      if (wait.outcome === "duration") {
        return buildResult("Run duration expired");
      }
      // "ok", "cap", and "error" all proceed to re-check the quota.
      preflight = await deps.preflightGitHubRateLimit();
    }
    if (shutdownRequested) {
      return buildResult("Shutdown signal received");
    }

    // --- Initialisation ---
    const initResult = await runInitialisation(deps, deferredSweeps);
    if (!initResult.ok) {
      return buildResult(initResult.error.message);
    }

    // --- Main loop ---
    // `endTime` is computed once at the top of runCoreLoop so the
    // pre-flight pause-and-resume path can refuse to wait past it.
    const priorityTable = buildPriorityDispatchTable(
      deps,
      () => shutdownRequested,
      config,
    );

    // Issue #1780: the inner while is wrapped in a rate-limit retry so
    // a primary rate-limit thrown mid-cycle pauses the worker until the
    // quota refreshes instead of exiting. Non-rate-limit errors fall
    // through to the outer catch as before.
    // Named counters cover the whole run, including rate-limit pause/resume.
    resetCounters();
    let resumeAfterRateLimit = true;
    while (resumeAfterRateLimit) {
      resumeAfterRateLimit = false;

      // Issue #2427: consult the persisted scan cursor when the dispatch
      // loop (re)starts — on a fresh process and after every rate-limit
      // resume. When the cursor is fresh (< 60s old) the first iteration of
      // the inner while skips priorities below `cursor.priority`, so a
      // resume continues near where the rate limit fired instead of burning
      // the freshly-refreshed quota on PR feedback / spelling / CI / etc.
      // before reaching Priority 2 issue scanning. The skip applies once:
      // after the first full sweep, `skipBelowPriority` reverts to 1 so
      // subsequent iterations dispatch normally. A stale cursor (≥ 60s,
      // e.g. left by a SIGTERM/crash) resolves to 1 and is ignored.
      let skipBelowPriority = 1;
      if (deps.loadScanCursor) {
        try {
          const cursor = await deps.loadScanCursor();
          const nowSec = Math.floor(deps.now() / 1000);
          skipBelowPriority = resolveStartPriority(cursor, nowSec);
          if (cursor !== null && skipBelowPriority > 1) {
            deps.log(
              `[scan-cursor] resuming dispatch from priority ${skipBelowPriority} (cursor age ${
                nowSec - cursor.savedAt
              }s)`,
            );
          }
        } catch (cursorErr) {
          deps.log(
            `Scan cursor load failed (continuing): ${
              cursorErr instanceof Error ? cursorErr.message : String(cursorErr)
            }`,
          );
        }
      }

      try {
        while (deps.now() < endTime && !shutdownRequested) {
          // Issue #1671: reset per-iteration `gh` call telemetry so the
          // end-of-cycle summary reports just this iteration's calls.
          resetGhCallMetrics();
          // Issue #4299: per-cycle wall-time telemetry starts here.
          startCycleTimings(deps.now());
          // Issue #855: fleet accumulators are deliberately NOT reset per
          // cycle — they accumulate for the run. This only opens the cycle
          // and clears last cycle's idle reason.
          startFleetCycle(deps.now());
          fleetIdleReason = "unknown";
          // Issue #925: a new cycle is a new idle episode. Releasing the
          // latch here preserves the pre-#925 cadence — at most one
          // idle-task filed per cycle — whichever path files it.
          idleHookState.filerLatch.release();
          // Issue #1783: drop the timeline-batch registry's accumulated
          // entries so the next iteration starts with a clean in-memory
          // map. Production wiring sets this; test deps may omit it.
          deps.resetIterationCaches?.();
          deps.selectCyclePollRepos?.();
          tracker.resetScanProgress();
          cycleStartedAtMs = deps.now();
          cycleProviderHealthConfirmed = undefined;
          cycleFleetStart = getFleetTelemetry(cycleStartedAtMs);

          // --- Hard-kill evidence (Issue #4254) ---
          // Once per process, after the cycle's fleet snapshot so a kill it
          // counts is in this cycle's `fleetSummary.failures`. Placed above
          // every early exit in the loop body (root filesystem, trust
          // refresh, spend ceiling), so none of them can skip it.
          if (!hardKillsReported && deps.reportHardKills) {
            hardKillsReported = true;
            try {
              await deps.reportHardKills();
            } catch (hardKillErr) {
              warnOf(deps)(
                `Hard-kill reporting faulted: ${
                  hardKillErr instanceof Error
                    ? hardKillErr.message
                    : String(hardKillErr)
                }. The scan cycle continues.`,
              );
            }
          }

          // Touch PID file for proof of life
          await deps.touchPidFile();

          // --- Root filesystem (Issue #3179) ---
          // First, before anything that needs to write: a read-only or
          // I/O-faulted root otherwise surfaces as a failed provider health
          // check every cycle until the launch cap, and nothing inside this
          // container can repair it. End the run under its own name and
          // status so the launcher relaunches promptly into a fresh one.
          if (deps.checkRootFilesystem) {
            const fault = await deps.checkRootFilesystem();
            if (fault) {
              rootFilesystemFault = fault;
              lastHealthCheckPassed = false;
              deps.logError(formatRootFilesystemFault(fault));
              await fireCycleCallback("host_fault");
              break;
            }
          }

          // --- Trusted-author snapshot (Issue #253) ---
          // Fail-closed: a refresh failure skips every trust-dependent
          // pass for this cycle (claiming, comment-driven work,
          // label-driven work, PR invitation, escape hatch, and every
          // maintenance pass that reads fleet-author sets). No pass is
          // treated as trust-independent — if that is not obvious, it
          // is skipped. The failure is logged every cycle it persists
          // so a worker that is quietly doing nothing is not mistaken
          // for a healthy idle host. The host is marked unhealthy so
          // the end-of-run FLEET report cannot claim otherwise.
          const refreshTrust = deps.refreshTrustedAuthors;
          if (refreshTrust) {
            let refresh: RefreshOutcome;
            try {
              // Issue #1587: the refresh lists collaborators on every
              // monitored repo — attribute those calls to it, not to
              // nothing.
              refresh = await withPriorityContext(
                "Trust Refresh",
                () => refreshTrust(),
              );
            } catch (refreshErr) {
              const reason = refreshErr instanceof Error
                ? refreshErr.message
                : String(refreshErr);
              refresh = { ok: false, reason };
            }
            if (!refresh.ok) {
              lastHealthCheckPassed = false;
              deps.logError(
                `[TRUST_REFRESH] ${refresh.reason} — skipping all trust-dependent processing this cycle (Issue #253).`,
              );
              await fireCycleCallback("error");
              await deps.sleep(config.sleepInterval * 1000);
              continue;
            }
          }

          // --- Cross-repo open-PR prefetch (Issue #1486) ---
          // One search per owner fills the listing caches the duplicate
          // guard, the maintenance scans and the invitation lookup read, so
          // this cycle does not issue ~130 per-repo per-author listings. Runs
          // after the trust refresh because `allowed_authors` decides which
          // logins are searched. A failure is reported and the cycle
          // continues on the per-repo path.
          // Issue #2662: a rate-limited search with no last good result to
          // reuse re-throws here, so the inner catch pauses the cycle until
          // the quota resets instead of every consumer listing per repo.
          await refreshFleetPrPrefetch(deps);

          // --- Daily spend ceiling (Issue #3648) ---
          // The credit log was append-only and never compared against a
          // threshold, so wall-clock was the only backpressure on model spend.
          // Check the ceiling before claiming any further billed work and stop
          // the cycle loudly when it is reached. A check that itself fails is
          // reported and treated as "not exceeded" — a monitoring fault must
          // not silently halt the fleet, but it must never be silent either.
          if (deps.checkSpendCeiling) {
            const ceiling = await deps.checkSpendCeiling();
            if (ceiling.exceeded) {
              deps.logError(
                `[SPEND_CEILING] ${
                  ceiling.message ?? "Daily spend ceiling reached"
                } — stopping this cycle before claiming further work.`,
              );
              spendCeilingReached = true;
              await fireCycleCallback("quota_paused");
              break;
            }
          }

          // --- Host disk (Issue #226) ---
          // A host short of room claims nothing new this iteration, but the
          // maintenance passes below still run — they are what lands the
          // PRs already open and what reclaims space. Only the shared-clone
          // ref sweep pauses (Issue #2889). Reported once per cycle; the
          // pool's own pre-claim guard reports a mid-pool drop.
          let skipScanForHostDisk = false;
          let pauseSweepForHostDisk = false;
          if (deps.checkHostDisk) {
            const disk = await deps.checkHostDisk();
            if (disk.level === "low") {
              // Reclaim before the gate trips (Issue #242): the work
              // root's disposable tier goes largest-first, and only a
              // host still short after that stops claiming.
              let healed = false;
              if (deps.reclaimDiskSpace) {
                try {
                  const reclaim = await deps.reclaimDiskSpace();
                  healed = reclaim.healed;
                  deps.log(
                    `[HOST_DISK_LOW] reclaimed ${reclaim.bytesReclaimed} bytes of disposable space INSIDE the work volume — ${reclaim.detail} (Issue #242)`,
                  );
                } catch (err) {
                  // A reclaim that fails must be loud, never silent: the
                  // gate below still stops the cycle claiming.
                  deps.logError(
                    `[HOST_DISK_LOW] disposable-space reclaim failed (continuing to the disk gate): ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                }
              }
              if (healed) {
                hostDiskLowReported = false;
              } else {
                skipScanForHostDisk = true;
                pauseSweepForHostDisk = true;
                if (!hostDiskLowReported) {
                  hostDiskLowReported = true;
                  // Degraded and continuing — maintenance still runs and the
                  // next launch reclaims the disk — so a WARNING.
                  warnOf(deps)(
                    `[HOST_DISK_LOW] ${disk.detail} — claiming no new issues this cycle; maintenance continues (Issue #226).`,
                  );
                }
              }
            }
          }
          // Work-volume fault (Issue #229): same treatment as a low disk.
          if (deps.checkWorkVolumeFault) {
            const fault = deps.checkWorkVolumeFault();
            if (fault.faulted) {
              skipScanForHostDisk = true;
              if (!workVolumeFaultReported) {
                workVolumeFaultReported = true;
                deps.logError(
                  `[WORK_VOLUME_FAULT] ${fault.detail} — claiming no new issues this cycle; the volume is checked on the next launch (Issue #229).`,
                );
              }
            }
          }

          // Reset window title and status
          deps.resetWindowTitle();
          await deps.setStatusIdle();

          // --- Rate limit check ---
          // Issue #1780: when the signal is active, wait for the actual
          // remaining seconds (derived into a reset epoch) instead of the
          // fixed `config.rateLimitBackoff`. Falls back to the configured
          // backoff when the signal lacks a remaining-seconds value.
          const rateLimited = await deps.isRateLimitActive();
          if (rateLimited) {
            // Issue #855: "no GitHub calls left" and "no model tokens left"
            // share this signal but are different faults, so the pause is
            // attributed to whichever the signal names.
            const signalKind = await deps.getRateLimitBlockKind?.() ??
              "github";
            const blockKind = signalKind === "usage"
              ? "usage_blocked" as const
              : "rate_limited" as const;
            // A host-wide usage pause means no configured provider can take
            // work. Publish before waiting, which may last the whole run.
            if (
              signalKind === "usage" ||
              deps.providerAvailability?.() === "unavailable"
            ) {
              await fireCycleCallback("quota_paused", signalKind === "usage");
            }
            const remaining = await deps.getRateLimitRemainingSeconds();
            if (remaining > 0) {
              const resetEpoch = Math.floor(deps.now() / 1000) + remaining;
              deps.log(
                `Rate limit signal active — pausing until reset ${
                  formatRateLimitReset(
                    resetEpoch,
                    Math.floor(deps.now() / 1000),
                  )
                }`,
              );
              const wait = await pauseUntilRateLimitReset(
                resetEpoch,
                "Mid-loop signal",
                blockKind,
              );
              if (wait.outcome === "shutdown" || wait.outcome === "duration") {
                await fireCycleCallback(
                  wait.outcome === "shutdown" ? "shutdown" : "quota_paused",
                );
                break;
              }
            } else {
              deps.log("Rate limit active — backing off");
              await deps.sleep(config.rateLimitBackoff * 1000);
              recordBlockedSeconds(blockKind, config.rateLimitBackoff);
              // Issue #925: the backoff is blocked capacity, not idle.
              recordBlockedSlotSeconds(blockKind, config.rateLimitBackoff);
            }
            await fireCycleCallback(
              blockKind === "usage_blocked" ? "quota_paused" : "rate_limited",
            );
            continue;
          }

          // --- Per-pass pre-flight quota gate (Issue #42) ---
          // The pre-flight gate above the main loop runs once, at process
          // start. The signal check immediately above only sees exhaustion
          // this process (or a sibling sharing the work dir) already
          // recorded — so when another worker on the same token drains the
          // primary GraphQL quota mid-run, this pass would learn about it
          // only by making a doomed call of its own. `gh api rate_limit` is
          // free and rides the core quota, so re-reading it at the top of
          // every priority pass catches an exhausted window before the pass
          // spends anything, and pauses on the same #1780 path.
          const passPreflight = await deps.preflightGitHubRateLimit();
          if (passPreflight.rateLimited) {
            const nowSec = Math.floor(deps.now() / 1000);
            const resetEpoch = nowSec +
              Math.max(1, passPreflight.remainingSeconds);
            deps.log(
              `Per-pass pre-flight: ${passPreflight.message} — pausing until reset ${
                formatRateLimitReset(resetEpoch, nowSec)
              }`,
            );
            const wait = await pauseUntilRateLimitReset(
              resetEpoch,
              "Per-pass pre-flight",
            );
            if (wait.outcome === "shutdown" || wait.outcome === "duration") {
              await fireCycleCallback(
                wait.outcome === "shutdown" ? "shutdown" : "quota_paused",
              );
              break;
            }
            await fireCycleCallback("rate_limited");
            continue;
          }

          // --- Health checks ---
          // Issue #2602: a failed check marks the worker unhealthy, so the
          // loop result carries `lastHealthCheckPassed: false` and the host
          // is never recorded as healthy for this run.
          // (Issue #2637) While a fallback stands in for the preferred
          // provider, re-check the preferred pool at most once per budget
          // snapshot age: as soon as one of its credentials has budget
          // again, the run returns to it rather than staying on the
          // fallback until the next run.
          if (
            fallbackSwitchedFrom !== undefined &&
            deps.selectPreferredCredential &&
            deps.now() - preferredRecheckedAtMs >=
              PREFERRED_PROVIDER_RECHECK_MS
          ) {
            preferredRecheckedAtMs = deps.now();
            const label = await deps.selectPreferredCredential({
              excludeHeld: false,
            });
            if (label !== null) {
              deps.log(
                `[provider-fallback] ${fallbackSwitchedFrom}/${label} has ` +
                  `budget again — switching back from the fallback ` +
                  `provider (Issue #2637)`,
              );
              setConfiguredAgentProviderId(fallbackSwitchedFrom);
              setRunProviderOverride(undefined);
              fallbackSwitchedFrom = undefined;
            }
          }
          const claudeHealth = await deps.checkClaudeHealth();
          if (!claudeHealth.ok || !claudeHealth.value.healthy) {
            lastHealthCheckPassed = false;
            // (Issue #2055) An exhausted preferred provider is not a
            // host-wide failure when the operator configured fallback
            // alternatives: probe them in order, and the first healthy one
            // becomes the active provider for this run — the same
            // process-wide switch `provider_auto_runtime` performs. Only a
            // classified provider outage (exitCode 3: usage/rate limit, or a
            // quota-exhausted / rate-limit / model-unavailable refusal read
            // from the provider's structured events, Issue #4014) is
            // fallback-eligible; an auth failure is not fixed by switching
            // providers, and every other failure keeps the skip-cycle path.
            // The next run re-reads config and starts on the preferred
            // provider again.
            const exitCode = claudeHealth.ok
              ? claudeHealth.value.exitCode
              : undefined;
            // (Issue #2059) An unavailable tier adapts in place before any
            // provider switch is considered: the adaptation probes the
            // provider's same-provider alternatives and re-routes the
            // designed defaults onto a healthy one for this run.
            if (exitCode !== 2 && deps.tryModelAdaptation) {
              const adaptation = await deps.tryModelAdaptation();
              if (adaptation.adapted) {
                deps.log(
                  `[provider-adaptation] routing adapted for this run: ` +
                    `${adaptation.detail ?? "unavailable tier"} (Issue #2059)`,
                );
                continue;
              }
            }
            // (Issue #2637) Drain the preferred provider before any fallback:
            // an exhausted credential rotates to the next one in the pool
            // that still has budget, and the configured alternatives are
            // probed only once every credential is spent. Rotation only
            // terminates on the usage signal the pause-bearing failure wrote,
            // so a classified outage without one (Issue #4014 — a signal
            // would pause auto-mode claim routing and defeat the fallback)
            // goes straight to the fallback probe instead of rotating
            // between two budgeted credentials for ever.
            if (
              exitCode === 3 &&
              claudeHealth.ok &&
              claudeHealth.value.pauseSeconds !== undefined &&
              fallbackSwitchedFrom === undefined &&
              deps.selectPreferredCredential
            ) {
              const label = await deps.selectPreferredCredential({
                excludeHeld: true,
              });
              if (label !== null) {
                deps.log(
                  `[provider-fallback] the held credential is exhausted but ` +
                    `${label} still has budget — rotating to it rather than ` +
                    `switching provider (Issue #2637)`,
                );
                continue;
              }
              const relaunchLabel = await deps
                .relaunchForPreferredCredential?.();
              if (relaunchLabel) {
                deps.log(
                  `[provider-fallback] the held credential is exhausted but ` +
                    `${relaunchLabel} in the host pool still has budget — ` +
                    `ending this launch as a quota pause so the launcher ` +
                    `selects it (Issues #2637, #5973)`,
                );
                quotaPaused = true;
                relaunchedForCredential = true;
                const spentLabel = deps.heldPreferredCredentialLabel?.();
                if (spentLabel) {
                  spentCredential = {
                    label: spentLabel,
                    resetEpochMs: deps.now() +
                      claudeHealth.value.pauseSeconds * 1000,
                  };
                }
                await fireCycleCallback("quota_paused", true);
                break;
              }
            }
            const fallbackId = exitCode === 3
              ? await probeHealthGateFallback(deps, config)
              : undefined;
            if (!fallbackId) {
              // The preferred credential pool and every configured fallback
              // have been exhausted or failed their health probe.
              if (exitCode === 3) {
                await fireCycleCallback("quota_paused", true);
              }
              // Issue #2119: this is the one branch that knows every
              // configured provider is down. The mid-loop signal wait above
              // is provider-scoped, so with a fallback configured it let the
              // loop through to here, where a 30 s sleep re-probed both
              // providers ~700 times across a seven-hour weekly-limit pause
              // the health check had itself just written. When the signal
              // has time left, wait for it (capped, so a topped-up fallback
              // is noticed at the next probe); a plain failure with no
              // signal is still worth re-probing soon.
              const remaining = await deps.getRateLimitRemainingSeconds();
              if (remaining > 0) {
                const nowSec = Math.floor(deps.now() / 1000);
                const resetEpoch = nowSec + remaining;
                deps.logError(
                  "Claude health check failed " +
                    `(${describeHealthCheckFailure(claudeHealth)}) and no ` +
                    "configured alternative is healthy — pausing until the usage window reopens " +
                    `${formatRateLimitReset(resetEpoch, nowSec)} rather than ` +
                    `re-probing every ${config.sleepInterval}s (Issue #2119)`,
                );
                const wait = await pauseUntilRateLimitReset(
                  resetEpoch,
                  "Health gate",
                  "usage_blocked",
                );
                if (
                  wait.outcome === "shutdown" || wait.outcome === "duration"
                ) {
                  await fireCycleCallback(
                    wait.outcome === "shutdown" ? "shutdown" : "quota_paused",
                  );
                  break;
                }
                continue;
              }
              deps.logError(
                "Claude health check failed — skipping cycle: " +
                  describeHealthCheckFailure(claudeHealth),
              );
              await deps.sleep(config.sleepInterval * 1000);
              continue;
            }
            // (Issue #1923) Name the billing mode before the switch. The
            // subscription-only policy governs `agent_provider_mode: "auto"`;
            // this list is an explicit operator opt-in and is honoured as
            // written — but an unattended move onto per-token billing must be
            // loud, not indistinguishable from a move onto another
            // fixed-price subscription.
            const classify = deps.classifyProviderBilling ??
              ((id: string) =>
                classifyProviderBilling(id, {
                  workDir: config.workDir ?? "",
                }));
            const billing = classify(fallbackId);
            if (billing.billingMode !== "fixed-subscription") {
              // Say only what was proved. `metered` is per-token spend;
              // `unknown` is a credential whose billing this worker could
              // not establish — calling that "billed per token" would be the
              // same over-claim the classifier refuses to make.
              const consequence = billing.billingMode === "metered"
                ? `so work switched to it is billed per token`
                : `so what work switched to it costs cannot be established ` +
                  `from here`;
              deps.logError(
                `[provider-fallback] ${fallbackId} billing=` +
                  `${billing.billingMode} (${billing.reason}) — this ` +
                  `configured alternative is not a proved fixed-price ` +
                  `subscription, ${consequence} (Issue #1923)`,
              );
            }
            deps.log(
              `[provider-fallback] ${fallbackId} is healthy — switching ` +
                `active provider for this run (billing=` +
                `${billing.billingMode}, Issue #2055)`,
            );
            // (Issue #2637) Remember what the fallback stands in for, so the
            // gate above can switch back once its pool has budget again.
            fallbackSwitchedFrom ??= activeProviderIdOrUndefined();
            preferredRecheckedAtMs = deps.now();
            setConfiguredAgentProviderId(fallbackId);
            // (Issue #2062) The switch must survive the in-process config
            // reloads: the run override is a module record the resolver
            // consults before the file's value (Issue #2065 — the file
            // beside the read-only config staging dir crashed the run).
            setRunProviderOverride(fallbackId);
          }

          // Issue #1587: `gh auth status` spawns through the recorded
          // chokepoint on a health-cache miss, once per cycle, outside
          // priority dispatch.
          const ghAuth = await withPriorityContext(
            "GitHub Auth Check",
            () => deps.checkGhAuth(),
          );
          if (!ghAuth.ok || !ghAuth.value.valid) {
            lastHealthCheckPassed = false;
            deps.logError("GitHub auth check failed — skipping cycle");
            await deps.sleep(config.sleepInterval * 1000);
            continue;
          }

          // Issue #4038: third health condition — can this identity still see
          // the repos it is configured to monitor? In the host-3 incident
          // (#4028) `gh auth status` was valid for the *wrong* identity, so
          // both checks above passed while every monitored repo 404'd for
          // days. Deliberately does NOT `continue`: one inaccessible repo
          // marks the host unhealthy while the worker keeps working the repos
          // that remain accessible. Visibility only — nothing is filed or
          // escalated here. Recovery is automatic: the next successful probe
          // clears the store (#4036) and the following iteration is healthy
          // again, with no operator action and no restart.
          const inaccessibleRepos = deps.getInaccessibleRepos?.() ??
            getInaccessibleRepos();
          if (inaccessibleRepos.length > 0) {
            lastHealthCheckPassed = false;
            // Issue #4039: one structured, greppable line per iteration —
            // `[repo-access] host=… status=inaccessible repos=… consecutive=…`
            // — so the outage is recoverable from the log after the fact.
            // `logRepoAccessOnce` suppresses the identical line from the
            // other call sites in the same iteration, and the iteration
            // boundary resets it.
            logRepoAccessOnce(
              inaccessibleRepos,
              (line) => deps.logError(line),
              {
                suffix:
                  "host marked unhealthy; continuing this cycle for the repos " +
                  "that remain accessible",
              },
            );
          } else {
            lastHealthCheckPassed = true;
            cycleProviderHealthConfirmed = deps.providerAvailability?.() ??
              "pinned";
          }

          // Issue #345: fourth health condition — can this host still see its
          // own disk? Both disk signals blind (host-disk unreadable *and* the
          // work-volume totals unmeasurable) is exactly the state GRQ-23 was
          // in for days before it crashed out of disk, with every feature line
          // still reading `available`. Visibility only, like the repo-access
          // check above: the host is marked unhealthy and the fleet payload
          // names it, but nothing is gated — a monitoring fault must not stop
          // the fleet working. Recovery is automatic on the next readable
          // probe.
          if (deps.checkDiskTelemetry) {
            const telemetry = deps.checkDiskTelemetry();
            if (telemetry.blind) {
              lastHealthCheckPassed = false;
              if (!diskTelemetryBlindReported) {
                diskTelemetryBlindReported = true;
                deps.logError(
                  `[DISK_TELEMETRY_BLIND] ${telemetry.detail} — this host cannot ` +
                    `see its own disk filling; marking it unhealthy (Issue #345).`,
                );
              }
            } else {
              diskTelemetryBlindReported = false;
            }
          }

          // Issue #3230: populate the Fable-availability cache alongside the
          // Claude health-check cadence. Best-effort — the probe only sets the
          // cache; a failure never affects the worker's overall health or the
          // loop, and it does NOT gate this cycle (routing is a later
          // sub-issue). The 15-min cache gate inside limits actual Fable calls
          // to at most one per TTL window.
          //
          // Gate on whether any phase routes to the Fable tier under the active
          // provider: if no phase will ever route to Fable (including
          // operator-pinned phases), there is no point calling the probe. This
          // avoids unnecessary Fable calls on Codex and Gemini providers.
          //
          // Issue #2586: resolve the provider only when the probe is wired,
          // and a resolution fault skips the probe loudly — it must never
          // abort the cycle, like the other best-effort per-cycle steps.
          const probeFable = deps.checkFableAvailability;
          if (probeFable) {
            let routesToFable = false;
            try {
              routesToFable = anyPhaseRoutesToFableTier(
                (deps.resolveFableRoutingProvider ?? selectAgentProvider)(),
              );
            } catch (resolveErr) {
              deps.logError(
                `Fable probe skipped: could not resolve the agent provider (continuing): ${
                  resolveErr instanceof Error
                    ? resolveErr.message
                    : String(resolveErr)
                }`,
              );
            }
            if (routesToFable) {
              try {
                await probeFable();
              } catch (fableErr) {
                deps.logError(
                  `Fable availability probe failed (continuing): ${
                    fableErr instanceof Error
                      ? fableErr.message
                      : String(fableErr)
                  }`,
                );
              }
            }
          }

          // --- Per-cycle stale-assignment recovery (Issue #2672) ---
          // Run the GitHub-side recovery scans every cycle (reusing the
          // iteration-scoped issue cache) so a leaked assignment is freed
          // within a cycle rather than only at worker start-up. Placed
          // before the priority dispatch so a just-recovered issue is
          // available to the Priority 2 scan in this same cycle.
          // Best-effort — any throw is caught and logged so recovery never
          // aborts the loop. Quiet on a no-op: the hook emits only the
          // existing `[recovery-decision]` telemetry.
          const recoverStale = deps.recoverStaleAssignments;
          if (recoverStale) {
            try {
              // Issue #1587: two GitHub-side recovery scans, outside
              // dispatch.
              await withPriorityContext(
                "Stale Assignment Recovery",
                () => recoverStale(),
              );
            } catch (recoveryErr) {
              const msg = recoveryErr instanceof Error
                ? recoveryErr.message
                : String(recoveryErr);
              deps.log(`Stale-assignment recovery failed (continuing): ${msg}`);
            }
          }

          // --- Priority dispatch (1 through 1.9) ---
          // Issue #2776: these Priority 1.x handlers maintain in-flight work
          // and are deliberately not `nice`-gated — `nice` only tiers new-work
          // selection in the Priority 2 scan below. See
          // `buildPriorityDispatchTable` for the full rationale.
          //
          // Issue #213: the agent-backed passes flagged `maintenanceLane` are
          // deferred out of this serial ladder and run beside the Priority-2
          // pool instead. Serially they held every issue slot idle for as long
          // as their agent ran — a CI fix with a 30-minute budget cost half a
          // cycle of two-slot concurrency before the pool even started. The
          // cheap non-agent passes stay here: they are `gh` calls measured in
          // seconds, and running them first keeps the pool's first scan
          // working from freshly-updated branch and merge state.
          //
          // The lane needs the pool's own in-flight registry to lease
          // repositories against; without it (a test wiring that omits
          // `inFlightRepos`) every pass stays serial rather than racing the
          // slots for a shared clone.
          const laneRegistry = deps.inFlightRepos;
          const laneEnabled = config.maxConcurrentIssues > 1 &&
            laneRegistry !== undefined;
          if (config.maxConcurrentIssues > 1 && laneRegistry === undefined) {
            deps.logError(
              "[maintenance-lane] no in-flight repo registry wired — " +
                "agent-backed maintenance runs serially ahead of the pool " +
                "and will idle the slots (Issue #213).",
            );
          }
          /** Lane passes deferred out of the ladder, in priority order. */
          const deferredLanePasses: PriorityHandler[] = [];
          /**
           * Fixed-cost sweeps skipped this cycle because the previous cycle's
           * quota reading put the window inside its reserve (Issue #2449).
           * Collected so the cycle logs one line rather than one per sweep.
           */
          const skippedDeferrable: string[] = [];
          /** The ladder found memory low, or stopped waiting for it (Issue #6162). */
          let skipScanForGuestMemory = guestMemoryLow;
          // Consume the tier gate: this cycle owns the reading that set it,
          // and only the next reading can arm it again (Issue #2449).
          const inReserveThisCycle = budgetInReserve;
          budgetInReserve = false;

          for (const handler of priorityTable) {
            if (handler.priority >= 2) break; // Priority 2 handled separately

            // Issue #2427: on the first sweep after a resume, skip priorities
            // below the cursor's priority so we continue near where the rate
            // limit fired. `skipBelowPriority` is 1 on a normal cycle, so this
            // is a no-op except immediately after a fresh start / resume.
            if (handler.priority < skipBelowPriority) {
              continue;
            }

            // Issue #2449: inside the reserve the window has too little left
            // for the fixed-cost sweeps as well as issue work, so the sweeps
            // stand down for the cycle. Checked ahead of the lane deferral so
            // the tier holds wherever the handler would have run.
            if (inReserveThisCycle && handler.budgetTier === "deferrable") {
              skippedDeferrable.push(handler.name);
              continue;
            }

            // Issue #2889: the shared-clone ref sweep stands down while the
            // host disk is low — a ref write interrupted by low disk is what
            // it repairs. Every other pass keeps landing PRs (Issue #226).
            if (handler.pausesOnHostDiskLow === true && pauseSweepForHostDisk) {
              continue;
            }

            if (laneEnabled && handler.maintenanceLane === true) {
              deferredLanePasses.push(handler);
              continue;
            }

            // Issue #4243: nothing new starts once the run's one-hour target
            // has passed. Work already dispatched is not interrupted; this
            // handler and every one after it defer to the next cycle.
            if (timeline.pastTarget(deps.now())) {
              deps.log(
                `stop reason=deadline — ${handler.name} and any after it ` +
                  `defer to the next cycle.`,
              );
              break;
            }

            // Issue #6162: a pass that claims an issue needs memory for its
            // agent, exactly as a scan claim does. Nothing else is running
            // here, so memory that stays low ends the run after the cycle's
            // pull-request passes; the wait is not repeated for each pass.
            if (handler.claimsIssue === true) {
              if (guestMemoryLow) continue;
              const memory = await guestMemoryPreClaim(
                deps,
                "",
                () => shutdownRequested || timeline.pastTarget(deps.now()),
              );
              if (memory === "stopped") {
                skipScanForGuestMemory = true;
                deps.log(
                  `${handler.name} and any after it defer: shutdown or the ` +
                    `run target arrived while waiting for guest memory ` +
                    `(Issue #6162).`,
                );
                break;
              }
              if (memory === "low") {
                warnOf(deps)(GUEST_MEMORY_END_RUN_MESSAGE);
                guestMemoryLow = true;
                skipScanForGuestMemory = true;
                continue;
              }
            }

            // Issue #2427: persist the cursor as we enter each priority so a
            // mid-cycle rate-limit pause records the priority in flight.
            await saveCursor(handler.priority);

            const dispatched = await executePriorityHandler(
              handler,
              config,
              deps,
              tracker,
              endTime,
            );
            if (dispatched.kind === "rate-limit-error") {
              // Issue #1921: hand a thrown primary rate limit to the outer
              // catch, which owns the pause-until-reset logic.
              throw dispatched.error;
            }
            if (dispatched.kind === "rate-limited") {
              break; // Stop processing further priorities this cycle
            }
          }

          // Issue #2449: one line per cycle, naming what stood down and why,
          // so a cycle missing its sweeps is never silent.
          if (skippedDeferrable.length > 0) {
            warnOf(deps)(
              `budget-pacing: in reserve — skipped deferrable sweeps: ${
                skippedDeferrable.join(", ")
              }`,
            );
          }

          // --- Priority 2: Issue scanning inner loop ---
          // Issue #2427: persist the cursor at Priority 2 so a rate limit
          // during issue scanning records that scanning was in flight. The
          // maintenance lane deliberately does NOT move the cursor: it runs
          // beside Priority 2, and recording 1.55 while scanning is in flight
          // would send a rate-limit resume backwards through the ladder.
          await saveCursor(2);
          const scanStartMs = deps.now();
          // Wrapped so any `gh` calls inside `findNextIssue` /
          // `processIssue` attribute to "Issue Scanning" (Issue #1845),
          // async-scoped (Issue #213) so the lane running beside it keeps
          // its own attribution.
          const scanTask = (async () => {
            try {
              return skipScanForHostDisk || skipScanForGuestMemory
                // A scan that never ran refused nothing (Issue #437).
                ? { exitOuterLoop: false, eligibilityScanCompleted: false }
                : await withPriorityContext(
                  "Issue Scanning",
                  () =>
                    runIssueScanLoop(
                      config,
                      deps,
                      tracker,
                      endTime,
                      () => shutdownRequested,
                      idleHookState,
                    ),
                );
            } finally {
              recordStepDuration("Issue Scanning", deps.now() - scanStartMs);
            }
          })();
          // Issue #867: the `allSettled` below is the real await, but two
          // `await`s (the lane rotation read and advance) sit between here and
          // there. A rejection landing in that window has no handler attached
          // yet, so the runtime reports an unhandled rejection — which aborts
          // the whole module under `deno test` and made `quality.sh` red
          // whenever a scan failed fast enough. Attaching a no-op handler now
          // marks the rejection handled; `allSettled` still observes it and
          // the rethrow below is unchanged.
          scanTask.catch(() => {});
          // Issue #213: the deferred agent-backed passes run here, beside the
          // pool, each leasing its repository from the pool's own registry.
          // Issue #608: rotate which pass leads. The four share one slot and
          // ran in a fixed order, so whoever was last got whatever the others
          // left — on a busy host, nothing. Conflicts were last, and a
          // conflicting PR is one CI will not even start on, held behind the
          // open-PR gate that also holds new issue claims. Rotating costs
          // nothing and changes no resource bound: still one agent-backed
          // pass at a time, just not always the same one first.
          // The lane's own state belongs beside the other worker state on
          // the volume — `resolvedWorkDir`, above (Issue #966).
          const laneWorkDir = resolvedWorkDir;
          const laneOffset = await readLaneRotation(laneWorkDir);
          const rotatedLanePasses = rotate(deferredLanePasses, laneOffset);
          if (rotatedLanePasses.length > 1) {
            await advanceLaneRotation(
              laneWorkDir,
              laneOffset,
              undefined,
              (message) => deps.logError(message),
            );
          }
          const laneTask = rotatedLanePasses.length > 0 && laneRegistry
            ? runMaintenanceLane(
              rotatedLanePasses,
              config,
              deps,
              tracker,
              endTime,
              laneRegistry,
              () => shutdownRequested,
            )
            : Promise.resolve({} as { rateLimitError?: Error });
          // `allSettled`, not `all`: a primary rate limit thrown by the scan
          // must not abandon a maintenance agent mid-run. Both lanes finish,
          // then the error is surfaced on the same pause-until-reset path.
          const [scanSettled, laneSettled] = await Promise.allSettled([
            scanTask,
            laneTask,
          ]);
          // The lane is designed never to throw; if it ever does, say so
          // loudly rather than letting a settled-but-rejected promise pass
          // for a clean maintenance pass.
          if (laneSettled.status === "rejected") {
            const reason = laneSettled.reason;
            deps.logError(
              `[${MAINTENANCE_LANE_SLOT_ID}] maintenance lane threw: ${
                reason instanceof Error ? reason.message : String(reason)
              }`,
            );
          }
          if (scanSettled.status === "rejected") {
            throw scanSettled.reason;
          }
          const scanResult = scanSettled.value;
          if (
            laneSettled.status === "fulfilled" &&
            laneSettled.value.rateLimitError
          ) {
            throw laneSettled.value.rateLimitError;
          }

          // --- Post-scan auto-merge sweep (Issue #1136) ---
          // Every slot has drained, so every PR this cycle raised now
          // exists. Sweep once more here rather than leaving them to the
          // next cycle's priority 1.65 pass, which is up to an hour away
          // and blocks every sibling issue while it waits.
          //
          // Placed BEFORE the cycle-ending breaks below: a cycle that
          // stops on the failure threshold or the spend ceiling still
          // raised the PRs it raised, and they must not be stranded until
          // the next cycle — which, on those two paths, may never come.
          await runPostScanAutoMerge(deps, tracker);

          if (scanResult.exitOuterLoop) {
            exitedOnFailures = true;
            await fireCycleCallback("error");
            break;
          }
          if (scanResult.spendCeilingReached) {
            // A slot's pre-claim gate found the ceiling reached (Issue
            // #4180): end the cycle the way the serial gate above does.
            spendCeilingReached = true;
            await fireCycleCallback("quota_paused");
            break;
          }
          if (guestMemoryLow || scanResult.guestMemoryLow) {
            // Issue #6162: end the run so the next launch gets a fresh guest.
            guestMemoryLow = true;
            await fireCycleCallback("host_fault");
            break;
          }
          if (scanResult.hostDiskLow) {
            // The pool already reported the drop (Issue #226); the next
            // iteration's own check must not repeat it.
            hostDiskLowReported = true;
          }
          if (scanResult.workVolumeFaulted) {
            workVolumeFaultReported = true;
          }
          // --- Idle-task issue filer (Issue #2005, #2023, #2048) ---
          // After a Priority 2 scan that found no claimable issue, fire
          // the framework filer so an `idle-task` issue is raised
          // against one of the monitored repos. The next
          // priority-dispatch iteration will then claim and execute it
          // like any other labelled issue. The filer shuffles the
          // monitored-repo list randomly and picks the first repo with
          // no open `idle-task` issue — no last-scan timestamps or
          // idle-cycle counters are needed. Best-effort: any throw is
          // logged and the loop continues.
          //
          // Issue #2048: gate on `foundClaimableIssue` (set only from
          // the Priority 2 success path) instead of `scanHadSuccess`
          // (which any Priority 1–1.85 handler flips). The previous
          // broad gate suppressed the filer whenever PR feedback,
          // planning, or any other priority handler processed work in
          // an adjacent repo — even when no claimable issue existed
          // anywhere — which is the symptom Issue #2046 captured.
          //
          // Issue #2018: emit a single `[idle-hooks]` decision line
          // every iteration so operators can see, from the log alone,
          // whether the filer was invoked or skipped. Both flags appear
          // in every line so operators can tell at a glance which
          // signal drove the decision.
          // Issue #925: the cycle gate keeps its fleet-wide question —
          // "did the fleet claim anything?" — because at this point every
          // slot has drained and the answer is the same either way. What
          // changed is that it is no longer the ONLY place the hooks run:
          // an idle slot runs them mid-cycle (see `runSlot`), and the
          // shared latch bounds the two paths together by the fleet's idle
          // capacity for one episode (Issue #1083).
          if (!tracker.foundClaimableIssue) {
            if (
              refuseIdleFilerPastTarget(
                deps.now(),
                (message) => deps.log(message),
              )
            ) {
              // Issue #4243: refused past the target. No permit is spent and
              // no hook runs; `refuseIdleFilerPastTarget` logged the one line.
            } else if (
              idleHookState.filerLatch.tryConsume(IDLE_CYCLE_OBSERVER_ID)
            ) {
              const hookOutcome = await runIdleWorkHooks(deps, idleHookState, {
                log: (message) => deps.log(message),
                // The fleet-wide question, asked once every slot has
                // drained — its own observer, never a slot's (Issue #1051).
                observerId: IDLE_CYCLE_OBSERVER_ID,
                scanFoundClaimable: tracker.foundClaimableIssue,
                scanHadSuccess: tracker.scanHadSuccess,
                claimScanCompleted:
                  scanResult.eligibilityScanCompleted === true,
                claimedRepos: [...tracker.claimedRepos],
                scanExcludedRepos: scanResult.scanExcludedRepos ?? [],
                // Every slot has drained, so no blank stream is held
                // (Issue #2800).
                blankStreamHeldRepos: [],
              });
              // Issue #855: the census already knows why every repo was
              // passed over, so it names the reason the fleet's idle
              // seconds are booked against.
              if (hookOutcome.idleReason !== undefined) {
                fleetIdleReason = hookOutcome.idleReason;
              }
            } else {
              // The idle slots have already used the episode's capacity
              // (Issues #925, #1083) — the count names how many filed, so
              // "the fleet raised nothing" is distinguishable in the log
              // from "the fleet raised all it had capacity for".
              deps.log(
                `[idle-hooks] foundClaimableIssue=${tracker.foundClaimableIssue} scanHadSuccess=${tracker.scanHadSuccess} skipping=idle-task-filer reason=idle_capacity_used filed=${idleHookState.filerLatch.filedCount} idle_slots=${getIdleSlotCapacity()}`,
              );
            }
          } else {
            // Issue #2475: the scan found claimable work, so there is no
            // disagreement to bound — end this observer's run.
            //
            // Issue #1051: only the cycle gate's own run. This branch means
            // "some slot claimed something", which says nothing about a
            // slot that was refused all cycle; clearing every observer here
            // is precisely what stopped a starved slot ever reaching the
            // bound in a two-slot pool.
            await idleHookState.disagreement.clear(IDLE_CYCLE_OBSERVER_ID);
            deps.log(
              `[idle-hooks] foundClaimableIssue=${tracker.foundClaimableIssue} scanHadSuccess=${tracker.scanHadSuccess} skipping=idle-task-filer reason=found-issue`,
            );
          }

          // --- Per-iteration `gh` call telemetry summary (Issue #1671) ---
          // One structured line per loop iteration so we can baseline the
          // reduce-gh-calls work (#1662) and verify subsequent caching
          // changes actually reduce calls. Also emitted from the
          // rate-limit catch below (Issue #1843), so the cycle that
          // exhausted the quota is never the one without a breakdown.
          await logCycleGhTelemetry(deps);

          // --- Liveness guard (Issue #2479) ---
          // Best-effort end-of-cycle observation. The combined #2478 guard
          // unions productive work (#2476) with idle-task claims (#2477)
          // across the fleet and alerts on a dual-silent 8h window. Run on
          // a bounded cadence so the guard's `2 × repos` `gh` probes do not
          // multiply the loop's API cost every cycle. Any throw is caught
          // and logged so the guard can never abort the loop.
          const checkLiveness = deps.checkLivenessWindow;
          if (checkLiveness) {
            livenessTick += 1;
            if (livenessTick % LIVENESS_CHECK_CADENCE === 1) {
              try {
                // Issue #1587: the guard's `2 × repos` probes, attributed
                // to it rather than to nothing.
                await withPriorityContext(
                  "Liveness Guard",
                  () => checkLiveness({ tick: livenessTick }),
                );
              } catch (livenessErr) {
                const msg = livenessErr instanceof Error
                  ? livenessErr.message
                  : String(livenessErr);
                deps.log(`Liveness guard failed (continuing): ${msg}`);
              }
            }
          }

          // --- End-of-cycle sleep ---
          await cycleEndStep(
            "callback",
            () => fireCycleCallback("no_eligible_work"),
          );
          let cycleSleepSeconds: number;
          if (tracker.scanHadSuccess) {
            await cycleEndStep(
              "breaker_reset",
              () => deps.circuitBreakerReset(),
            );
            const jitteredSleep = sleepWithJitter(config.sleepInterval);
            // Issue #2447: pace the sleep by the GraphQL budget left in the
            // window. When the account spent more last cycle than the
            // remaining window can afford per cycle, stretch the sleep so the
            // hour's quota lasts the hour; otherwise today's fixed sleep
            // stands, unchanged.
            cycleSleepSeconds = await pacedEndOfCycleSleepSeconds(
              jitteredSleep,
            );
          } else {
            await cycleEndStep(
              "breaker_record",
              () => deps.circuitBreakerRecordZeroProgress(),
            );
            const backoffInterval = await cycleEndStep(
              "breaker_interval",
              () => deps.circuitBreakerGetSleepInterval(),
            );
            cycleSleepSeconds = sleepWithJitter(backoffInterval);
          }
          // Pace another cycle, never delay an exit whose deadline already passed.
          const cycleRunwayMs = endTime - deps.now();
          if (!shutdownRequested && cycleRunwayMs > 0) {
            await cycleEndStep("sleep", () =>
              deps.sleep(
                Math.min(cycleSleepSeconds * 1000, cycleRunwayMs),
                cycleSleepAbort.signal,
              ));
          } else {
            deps.log(
              `End-of-cycle sleep skipped — ${
                shutdownRequested ? "shutdown requested" : "run target reached"
              }.`,
            );
          }

          // --- Fleet telemetry (Issue #855) ---
          // After the sleep, so the cycle's idle seconds include it. A
          // cycle that served work books its unoccupied remainder against
          // `served`; a cycle that claimed nothing books the whole of it
          // against the census's reason. The reason is retained so the
          // run's trailing segment is attributed, not left `unknown`.
          if (tracker.foundClaimableIssue) fleetIdleReason = "served";
          await cycleEndStep(
            "summary",
            () => emitFleetSummary(fleetIdleReason),
          );

          // Issue #2427: the resume skip applies once. After a full sweep
          // completes, subsequent iterations dispatch from Priority 1.
          skipBelowPriority = 1;
        }
      } catch (innerErr) {
        // Issue #1780: a primary rate-limit thrown mid-cycle pauses the
        // worker until the quota refreshes, then re-enters the inner
        // while. Other errors fall through to the outer catch.
        const innerMessage = innerErr instanceof Error
          ? innerErr.message
          : String(innerErr);
        if (!isPrimaryRateLimitMessage(innerMessage)) {
          throw innerErr;
        }
        // Issue #1843: the cycle ended in the quota, so say what it spent
        // BEFORE the pause. A cycle that completes logs these at its end;
        // one that throws here used to skip them — and it is exactly the
        // cycle whose per-priority breakdown names what burnt the budget.
        await logCycleGhTelemetry(deps);
        await fireCycleCallback("rate_limited");
        // Issue #1888: ask GitHub before pausing. A refusal on the window
        // boundary latched the process to the NEXT window's reset while the
        // account already held a fresh 5000 points; the pause then idled
        // the run for an hour on nothing. When the probe says the quota is
        // there, the latch is stale: clear it and keep working.
        if (await quotaWindowReopened(deps)) {
          resumeAfterRateLimit = true;
        } else {
          let resetEpoch: number;
          try {
            resetEpoch = await deps.getRateLimitReset();
          } catch (resetErr) {
            const msg = resetErr instanceof Error
              ? resetErr.message
              : String(resetErr);
            deps.log(
              `Failed to fetch rate-limit reset (${msg}) — falling back to a 1h wait`,
            );
            resetEpoch = Math.floor(deps.now() / 1000) + 3600;
          }
          deps.log(
            `Primary rate limit hit mid-cycle — pausing until reset ${
              formatRateLimitReset(resetEpoch, Math.floor(deps.now() / 1000))
            }. ${innerMessage}`,
          );
          const wait = await pauseUntilRateLimitReset(
            resetEpoch,
            "Main loop catch",
          );
          if (wait.outcome === "ok" || wait.outcome === "cap") {
            // Quota cleared (or cap reached — try anyway). Re-enter the
            // inner while to keep working without a respawn.
            resumeAfterRateLimit = true;
          }
        }
        // "shutdown" and "duration" fall through to the planned-shutdown
        // path so the run ends cleanly.
      }
    }

    // The run is ending (Issue #4369): terminate any agent still running
    // (an abandoned handler's, an in-flight retry's) and refuse relaunches,
    // BEFORE the exit cleanup's descendant sweep — otherwise the sweep's
    // SIGTERM is misread downstream and the agent is spawned again after
    // "Run complete".
    if (deps.terminateActiveAgentRuns) {
      try {
        await deps.terminateActiveAgentRuns("run ending");
      } catch { /* best-effort */ }
    }
    // Issue #1815: a terminated agent's slot is still running its tail —
    // the scheduled-release classification, the claim release, the
    // failure and always callbacks. Wait for it, bounded, so the exit
    // cleanup's descendant sweep cannot kill the callbacks mid-flight.
    // Issue #4246: the drain has already waited until the finish plus
    // the kill grace and the WIP reserve, and it has released any claim
    // still held. Another slotDrainGraceSeconds here would hold
    // "Run duration complete" past that bound. Once the finish grace
    // has elapsed the tail wait is zero; a shutdown earlier in the
    // cycle still gets the full slot grace.
    const finishBound = finishDrainBound(config.claudeKillAfterSeconds);
    const tailGraceMs = finishBound !== undefined &&
        deps.now() >= finishBound.drainAtMs
      ? 0
      : Math.max(0, deps.slotDrainGraceSeconds ?? 300) * 1000;
    await settleLiveSlotTails(deps, tailGraceMs);

    // --- Planned shutdown ---
    if (!exitedOnFailures) {
      plannedShutdown = true;
    }

    // Measure where the bytes actually are (Issue #345): the cycle-start
    // walk lands ~2 minutes in, before the clones a cycle creates exist, so
    // it can describe an empty work root. End of run is when the volume is
    // at its fullest — the sample that would have warned before GRQ-23
    // filled up. `force` skips the walk's cadence so this is a fresh
    // reading, not a replay of the cycle-start one.
    await logWorkVolumeUsage(deps, {
      label: "Work volume (end of run)",
      force: true,
    });

    // Write fault tolerance summary (Issue #1173)
    const counterSummary = formatCounterSummary();
    if (counterSummary) {
      deps.log(counterSummary);
    }
    await deps.writeFaultToleranceSummary();

    // Fleet telemetry for the whole run (Issue #855). Closes the trailing
    // segment — the shutdown work after the last cycle is idle too — then
    // logs the run's totals and persists them for the next run to add to.
    // The `finally` below repeats this for every abnormal exit; a quota
    // pause is exactly the run whose numbers matter most.
    await emitFleetSummary(fleetIdleReason);
    fleetSummaryEmitted = true;

    deps.logWorkerSummary(
      tracker.issuesProcessed,
      (deps.now() - startTime) / 1000,
    );
    deps.log(
      shutdownRequested
        ? "Shutdown signal received. Exiting for refresh."
        : guestMemoryLow
        ? "Guest memory stayed low. Exiting for a fresh container."
        : "Run duration complete. Exiting for refresh.",
    );

    return buildResult(
      rootFilesystemFault
        ? "Root filesystem fault"
        : exitedOnFailures
        ? "Consecutive failure threshold reached"
        : spendCeilingReached
        ? "Daily spend ceiling reached"
        : guestMemoryLow
        ? "Guest memory stayed low — ending the run for a fresh container"
        : relaunchedForCredential
        ? "Held Claude credential exhausted — relaunching to select another"
        : shutdownRequested
        ? "Shutdown signal received"
        : "Run duration expired",
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    // Issue #1523 (graceful exit) → Issue #1780 (pause-and-resume).
    // Primary rate-limit errors are handled by the inner-catch retry
    // loop above and never reach this outer catch. Anything that does
    // reach here is either an unexpected error from outside the inner
    // while (e.g. preflight, init) or a non-rate-limit fatal error —
    // crash-notify and exit.
    if (isPrimaryRateLimitMessage(message)) {
      // Issue #342: the run is ending because the quota is gone, not because
      // anything broke — the same scheduled outcome as the in-loop pause.
      quotaPaused = true;
      let resetFragment = "";
      try {
        const resetEpoch = await deps.getRateLimitReset();
        quotaResetEpochSeconds = resetEpoch;
        resetFragment = ` — quota resets ${
          formatRateLimitReset(resetEpoch, Math.floor(deps.now() / 1000))
        }`;
      } catch {
        // Best-effort enrichment only — fall back to the bare log if the
        // free `gh api rate_limit` lookup fails (e.g. transient gh error).
      }
      deps.log(
        `Main loop halting: primary rate limit reached outer catch${resetFragment} — will retry on next cycle. ${message}`,
      );
      return buildResult("Primary rate limit exhausted");
    }

    // Issue #644: a transient network failure is not a crash. A run that has
    // done 7.5 minutes of startup and then loses one GraphQL POST to
    // "unexpected EOF" is ending because the network went away, not because
    // anything broke — the same reasoning as the rate-limit branch above, and
    // it exits the same way. Recorded as a crash it spends the launcher's
    // escalation budget on a fault nobody can act on, and buries the real
    // ones: five consecutive "failures" on GRQ-23 were all one flaky link.
    if (isTransientNetworkFailure(message)) {
      deps.log(formatTransientNetworkHalt(message, tracker.issuesProcessed));
      return buildResult("Transient network failure");
    }

    // Unexpected fatal error
    deps.logError(`Fatal error in main loop: ${message}`);
    try {
      await deps.sendCrashNotification(message);
    } catch { /* best-effort */ }
    // Issue #563: the result must carry the crash, or the launcher records a
    // clean run and the host neither backs off nor escalates.
    fatalError = true;
    return buildResult(`Fatal error: ${message}`);
  } finally {
    // Issue #855: a run that exits through the quota-pause, transient-network
    // or fatal-error path is exactly the run whose idle and blocked seconds
    // an operator needs, so the summary and the sidecar are emitted here too
    // — once, guarded by the flag the normal path sets.
    if (!fleetSummaryEmitted) {
      fleetSummaryEmitted = true;
      try {
        await emitFleetSummary(fleetIdleReason);
      } catch { /* best-effort */ }
    }

    // --- Cleanup ---
    // Issue #4822: a startup branch cleanup still running gets a bounded
    // grace here, on every exit path. It is abandoned, not killed, if the
    // grace expires. Its progress persists, so the next run resumes it.
    try {
      await settleDeferredSweeps(
        deferredSweeps,
        {
          log: (message) => deps.log(message),
          logError: (message) => deps.logError(message),
        },
        {
          graceMs: deps.deferredSweepGraceMs,
          timer: deps.deferredSweepTimer,
        },
      );
    } catch { /* best-effort */ }
    // Issue #2670 (shutdown/rate-limit path): the per-issue claim is released
    // inside the scan loop (success/failure/skip). For an issue interrupted
    // mid-processing, `cleanupInProgressIssue()` unassigns the worker — so the
    // shutdown path also leaves nothing assigned. The `clearHeartbeat()` below
    // only clears the generic run-core marker (no specific issue in scope).
    try {
      await deps.cleanupInProgressIssue();
    } catch { /* best-effort */ }
    try {
      await deps.clearHeartbeat();
    } catch { /* best-effort */ }
    try {
      deps.resetWindowTitle();
    } catch { /* best-effort */ }
    try {
      await deps.setStatusIdle();
    } catch { /* best-effort */ }
    try {
      deps.log(overhead.describeShutdown(deps.now()));
    } catch { /* best-effort */ }
    try {
      await deps.releasePidFile();
    } catch { /* best-effort */ }

    // Remove signal listeners
    try {
      deps.removeSignalListener("SIGTERM", shutdownHandler);
      deps.removeSignalListener("SIGINT", shutdownHandler);
    } catch { /* best-effort */ }
  }
}
