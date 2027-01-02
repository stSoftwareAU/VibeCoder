/**
 * Claude execution with retry, timeout, and health checking (Issue #913).
 *
 * Provides the high-level Claude CLI execution wrapper with:
 *   - Timeout management via watchdog with process-tree kill
 *   - Rate-limit retry with exponential backoff
 *   - Pre-flight health checks
 *   - Content summarisation for large inputs
 *   - Heartbeat updater for stuck issue detection
 *
 * Builds on claude_executor.ts for low-level subprocess and text handling.
 *
 * Migrated from worker/shared/claude_runner.sh.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { withLifecycleInvocation } from "./lifecycle_recording.ts";

import type { AgentDecodedOutput, AgentFailure } from "./agent_output.ts";
import {
  type AgentMcpServerRequest,
  ensureAgentMcpConfig,
} from "./agent_mcp_config.ts";
import {
  agentPreFlightCommands,
  agentPreFlightCommandsByRepo,
} from "./agent_pre_flight.ts";
import type { CiCargoScan } from "./ci_cargo_checks.ts";
import { installPrePushHook, type PrePushHook } from "./pre_push_hook.ts";
import { managedAgentGitEnv, runGitCommand } from "./git_timeout.ts";
import { SSH_REFUSED_COMMAND } from "./service_account_env.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { buildCacheEnvForCheckout } from "./ephemeral_build_cache.ts";
import {
  babysitterDipWaitWithin,
  type CargoBuildHold,
  type EphemeralRootDeps,
  finishCargoBuildHold,
  HOST_DISK_PARK_NOTE,
  HostDiskParkError,
  inFlightHostDiskGateEnabled,
  newCargoBuildHold,
  parkInFlightBuild,
  parkRunningBuild,
} from "./heavy_build_gate.ts";
import {
  GUEST_MEMORY_HANDLE_KILL,
  GUEST_MEMORY_KILL_FAILED,
  GUEST_MEMORY_POLL_MS,
  GUEST_MEMORY_TAG_SWEEP,
  guestMemoryFloorArmed,
  GuestMemoryFloorError,
  GuestMemoryFloorWatch,
} from "./guest_memory_floor.ts";
import {
  type GuestMemoryTagReaper,
  startGuestMemoryTagReaper,
} from "./guest_memory_tag_reaper.ts";
import { type Clock, systemClock, type TimerHandle } from "./clock.ts";
import {
  appendFinishDeadlinePrompt,
  clampTimeoutToFinishDeadline,
  finishSessionReserveSeconds,
  getRunTimeline,
  MIN_AGENT_SESSION_SECONDS,
} from "./run_timeline.ts";
import {
  commandOutputWithTimeout,
  isCommandTimeoutError,
  spawnCommandWithTimeout,
} from "./subprocess_timeout.ts";
import { formatCoarseDuration } from "./rate_limit_wait.ts";
import {
  describeMemoryPressure,
  memoryPressureLogFields,
  type MemoryPressureReading,
  probeHostMemoryPressure,
} from "./memory_pressure.ts";
import type { Logger, Result } from "../types.ts";
import { createLogger } from "./logger.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  agentCredentialMaskPaths,
  type AgentCredentialRootMask,
  agentCredentialRootMask,
  maskedAgentSpawn,
  probeAgentCredentialMask,
} from "./agent_credential_mask.ts";
import { resolveOwnUid } from "./private_cache_dir.ts";
import { PROVIDER_ISOLATION_FAILED_MARKER } from "./failure_diagnosis.ts";
import { runningInContainerImage } from "./container_stamp.ts";
import {
  prepareVerifiedProviderInvocation,
  type ProviderInvocation,
} from "./provider_invocation.ts";
import { posix } from "node:path";
import { AgentTurnLimitError } from "./claude_turn_limit.ts";
import {
  captureTimeoutDiagnostics,
  type ClaudeExecutionResult,
  detectModelScopedUsageLimit,
  detectModelUnavailable,
  detectOutOfMemory,
  detectRateLimit,
  detectResumedSessionUnusable,
  detectUsageLimit,
  extractStreamJsonText,
  getTokenEstimate,
  hasExplicitEffortOverride,
  OOM_EXIT_CODE,
  parseUsageLimitReset,
  stripEscapeCodes,
  TIMEOUT_EXIT_CODE,
  type TimeoutDiagnostics,
} from "./claude_executor.ts";
import {
  applyFablePreflightRouting,
  isFablePreferringPhase,
  warnProviderHasNoFableTier,
} from "./fable_routing.ts";
import {
  type GhGuardShim,
  prepareGhGuardShim,
  UNGUARDED_AGENT_GH_ENV,
} from "./gh_guard_shim.ts";
import {
  buildBoundaryIntegrityInstruction,
  fenceUntrustedIssueText,
  generateBoundaryId,
  isBoundaryId,
} from "./prompt_delimiter.ts";
import { modelFamily } from "./planning_run_stats.ts";
import {
  firstModelNotCooling,
  readActiveModelCooldown,
  recordModelUsageCooldown,
} from "./model_usage_cooldown.ts";
import { summariseHealthFailure } from "./claude_health_message.ts";
import {
  DEFAULT_HEALTH_CACHE_TTL,
  type FableAvailability,
  readFableAvailability,
  recordFableAvailability,
} from "./health_check_cache.ts";
import {
  captureProcessIdentity,
  type ProcessIdentity,
  terminateDescendants,
  terminateProcessTree,
} from "./pid_guard.ts";
import {
  captureKillDiagnostics,
  describeCgroupMemory,
  formatMemoryPressureWarning,
  parseProcessTable,
} from "./kill_diagnostics.ts";
import {
  formatMemoryGuardKill,
  isBelowMemoryGuardFloor,
  killMemoryGuardVictim,
  MEMORY_GUARD_COULD_NOT,
  MEMORY_GUARD_LEFT_ALONE,
  memoryGuardFloorBytes,
  selectMemoryGuardVictim,
} from "./memory_guard.ts";
import {
  DEFAULT_DESCENDANT_SNAPSHOT_INTERVAL_MS,
  DescendantTracker,
  type OrphanCollectorDeps,
} from "./orphan_collector.ts";
import {
  AGENT_SPAWN_TAG_ENV,
  type LeftoverReaperDeps,
  newAgentSpawnTag,
  reapAgentLeftovers,
} from "./agent_leftover_reaper.ts";
import { applyJitter } from "./rate_limit_jitter.ts";
import { writeRateLimitSignal } from "./rate_limit_signal.ts";
import { heldProviderCredentialLabel } from "./credential_preflight.ts";
import { mountedHostsPath } from "./gh_credential_stage.ts";
import { recordInRunBlockedSeconds } from "./fleet_telemetry.ts";
import { logInvocation } from "./credit_tracker.ts";
import { extractProviderTokenUsage } from "./provider_token_usage.ts";
import {
  cacheHitRateWarning,
  computeCacheHitRate,
  formatCacheHitRate,
} from "./prompt_cache_telemetry.ts";
import { buildRunStats, type RunStats } from "./run_stats.ts";
import {
  formatIssueEditDenialLog,
  hasUnfinishedIssueExecutor,
  resolveIssueExecutorHookSettings,
  summariseIssueExecutorSplitRun,
  UNFINISHED_ISSUE_EXECUTOR_MESSAGE,
  UnfinishedIssueExecutorError,
} from "./issue_executor_enforcement.ts";
import { settingsJsonOption } from "./rtk_output.ts";
import {
  monitorTokenEconomizerRun,
  syncTokenEconomizerLearnings,
  tokenEconomizerMaySync,
} from "./token_economizer_control.ts";
import {
  overlayTokenEconomizerEnv,
  type TokenEconomizerLaunch,
} from "./token_economizer_plugin.ts";
import { currentAgentRunOwner } from "./handler_watchdog.ts";
import {
  type AgentActivitySnapshot,
  AgentProgressTracker,
} from "./agent_progress.ts";
import {
  type AgentTranscriptWriter,
  maybeCreateAgentTranscriptWriter,
} from "./agent_transcript.ts";
import {
  CALL_STORM_CONSECUTIVE_CHECKS,
  callStormWindowMs,
  decideCallStorm,
} from "./call_storm.ts";
import {
  combineExternalEvidence,
  combineTreeEvidence,
  decideProgressExtension,
  type ExternalProgressSample,
  type ExternalProgressState,
  nextProgressCheckDelayMs,
  progressCheckIntervalMs,
  type ProgressExtensionOptions,
  type TreeProgressSample,
  type TreeProgressState,
} from "./progress_extension.ts";
import {
  shouldWindDown,
  shouldWriteRunBudgetNotice,
} from "./wind_down_notice.ts";
import {
  buildExtensionTelemetry,
  buildTimeoutKillMessage,
  type ExtensionTelemetry,
} from "./timeout_extension_telemetry.ts";
import type { ScheduledReleaseReason } from "./failure_diagnosis.ts";
import {
  attemptModelFallback,
  resolveCurrentModel,
  warnNoModelLadder,
} from "./model_fallback.ts";
import { selectModelForLargeInput } from "./phase_model_escalation.ts";
import {
  sessionResumeForProvider,
  type SessionResumeState,
} from "./session_resume.ts";
import { scopeModelUsageToInvocation } from "./model_usage_scope.ts";
import {
  activeAgentProvider,
  type AgentDefinition,
  type AgentProviderSelector,
  type AgentRunSettings,
  CLAUDE_PROVIDER_ID,
  selectAgentProvider,
} from "./agent_provider.ts";
import {
  clearAutomaticProviderOutage,
  recordAutomaticProviderOutage,
} from "./provider_auto_state.ts";
import {
  configuredProviderFallbackPolicy,
  providerAfterModelRefusal,
} from "./provider_fallback_policy.ts";

// Re-export for convenience
export {
  buildClaudeEffortArgs,
  buildClaudeModelArgs,
  captureTimeoutDiagnostics,
  extractStreamJsonText,
  getTokenEstimate,
  OOM_EXIT_CODE,
  stripEscapeCodes,
  TIMEOUT_EXIT_CODE,
} from "./claude_executor.ts";
export type {
  ClaudeExecutionResult,
  TimeoutDiagnostics,
} from "./claude_executor.ts";
import {
  agentCredentialRoot,
  makeAgentCredentialDir,
  provisionAgentGhCredential,
} from "./agent_run_credential.ts";
import { agentRunTargetRepository } from "./agent_run_target.ts";
import { spawnGh, withRunScopedGhToken } from "./gh_spawn.ts";
import {
  GitHubAppAuthRequiredError,
  isGitHubAppRequired,
} from "./github_app_auth.ts";
import { redactedLineTail } from "./redacted_text.ts";

/** A run shorter than this with no output reads as a start-up failure (#35). */
const STARTUP_FAILURE_MS = 2000;

/** Stderr lines carried into a failure log or comment (Issue #1257). */
const STDERR_TAIL_LINES = 5;

/**
 * How many back-to-back silence periods an in-flight agent activity may
 * span before the no-output watchdog fires anyway (Issue #6032). With the
 * default 600s watchdog that is 40 minutes: past the ~30-minute silent build
 * and the ~9-minute API turn that were wrongly killed, yet still short of
 * the ~49-minute wedge of Issue #5062, which must be killed in-container.
 */
export const IN_FLIGHT_SILENCE_PERIODS = 4;

/**
 * Build the log line for a non-rate-limit Claude failure (Issue #35).
 *
 * The generic failure path used to log only `exited with status N` and drop
 * the captured stderr, so a transient start-up refusal (a lock held by the
 * just-finished session, a bad flag, an auth refusal, a stdin race on the
 * streamed prompt) was indistinguishable from a mid-run crash. This surfaces
 * the CLI's own signal: a bounded, secret-redacted stderr tail (the 5-line
 * shape the 137 path uses) and the wall time since spawn. An exit within
 * {@link STARTUP_FAILURE_MS} of spawn with no output is named a start-up
 * failure — a different instruction to the operator than a run that failed
 * after working.
 */
export function buildClaudeFailureLog(input: {
  exitCode: number;
  stderr: string;
  output: string;
  wallClockMs: number;
}): string {
  const stderrTail = redactedLineTail(input.stderr.trim(), STDERR_TAIL_LINES);
  const elapsedSeconds = Math.round(input.wallClockMs / 100) / 10;
  const startupFailure = input.wallClockMs < STARTUP_FAILURE_MS &&
    input.output.trim().length === 0;
  const heading = startupFailure
    ? `Claude Code exited ${input.exitCode} ${elapsedSeconds}s after spawn ` +
      `with no output — a start-up failure (the CLI never reached a model call)`
    : `Claude Code exited with status ${input.exitCode} after ${elapsedSeconds}s`;
  return heading +
    (stderrTail ? `; stderr tail:\n${stderrTail}` : " (stderr empty)");
}
export type { RunStats } from "./run_stats.ts";
export type {
  AgentDecodedOutput,
  AgentFailure,
  AgentFailureCategory,
} from "./agent_output.ts";

/** Default error scan tail lines. */
const DEFAULT_ERROR_SCAN_TAIL_LINES = 30;

/** The stats-bearing fields of one provider call inside an orchestrated run (Issue #4595). */
export type OrchestratedCallStats = Pick<
  ClaudeRunResult,
  | "runStats"
  | "fallbackModel"
  | "preflightDegraded"
  | "preflightDegradedReason"
  | "extensions"
>;

/** Result from a Claude run with retry. */
export interface ClaudeRunResult {
  /** Per-attempt usage retained for lifecycle follow-on costs (Issue #3720). */
  invocationStats?: (RunStats | undefined)[];
  /**
   * The stats of every provider call an external-orchestration run made other
   * than the one this result is (Issue #4595): the plan and executor calls,
   * and any earlier attempt of a retried call. Set only by the orchestration
   * gate, in call order, so the run's cost and models cover every call and
   * not just the one returned. The stats-bearing fields only, never output.
   */
  orchestrationCalls?: OrchestratedCallStats[];
  /**
   * Exit code (0 = success, 124 = timeout, 2 = rate limit exhaustion,
   * 137 = out of memory or killed — see {@link outOfMemory} and
   * {@link killed}).
   */
  exitCode: number;
  /**
   * The child's true exit status before any classification (Issue #4202).
   * Present whenever a child process actually ran. A watchdog timeout
   * remaps `exitCode` to 124; this field keeps the real status so a
   * SIGKILL, an OOM and a genuine timeout stay distinguishable in the
   * diagnostics.
   */
  rawExitCode?: number;
  /**
   * The run was SIGKILLed (exit 137) with neither worker watchdog firing
   * and no memory evidence in the output (Issue #4202). The usual culprit
   * is the VM's out-of-memory killer — a SIGKILLed process prints nothing,
   * so {@link outOfMemory} cannot fire. Terminal at the runner level;
   * classified as infrastructure by the phases so the bounded #1550 retry
   * may run. Observed live: such a kill at 539 s of a 3600 s budget was
   * reported as "timed out", which this flag ends.
   */
  killed?: boolean;
  /**
   * The host/VM memory-pressure reading taken at the moment of a
   * {@link killed} result (Issue #4374). Logged beside `AGENT_KILLED` so
   * the OOM attribution is evidence, not an inference from exit 137, and
   * carried here so the phase can refuse the in-process retry when the
   * pressure is still high — a retry re-runs the same workload into the
   * same memory. `unknown` when the probe cannot read.
   */
  memoryPressureAtKill?: MemoryPressureReading;
  /**
   * The run hit the subscription usage window (Issue #4315). Terminal at
   * the runner level — no retry, no model fallback — and reported with
   * exit code 2 so the phases classify it as infrastructure (the issue is
   * never blamed). `waitSeconds` is how long the durable signal pauses
   * agent work; `resetEpochMs` is present when the message named a time.
   */
  usageLimit?: { waitSeconds: number; resetEpochMs?: number };
  /**
   * No credential in the pool passed the pre-spawn quota gate, so **no child
   * was spawned** (Issue #1669). Carried beside {@link usageLimit} so a phase
   * can tell "this token is spent, another may serve" from "every token is
   * spent": the execute phase switches credential on the first and parks the
   * work on the issue branch on the second (Issue #1670).
   */
  noEligibleCredential?: boolean;
  /**
   * Billed `claude` invocations this call made, against the #3648 call
   * ceiling. Reported so a caller that makes a **second** call for the same
   * unit of work — the execute phase's credential switch (Issue #1670) —
   * can hand it what is left of the budget instead of a fresh one.
   */
  invocationsBilled?: number;
  /** Path to the output file (if written). */
  outputFile?: string;
  /** The output text from Claude. */
  output: string;
  /**
   * Captured stderr (Issue #4237) — carried on the killed classification so
   * the phase diagnostics can show the stream a V8 heap abort or CLI
   * self-termination actually writes to.
   */
  stderr?: string;
  /** Whether the run timed out. */
  timedOut: boolean;
  /**
   * Whether the run failed with an out-of-memory (heap-exhaustion) error
   * (Issue #2741, parent #2721).
   *
   * OOM is terminal: the run loop returns immediately with {@link exitCode}
   * set to {@link OOM_EXIT_CODE} (137) and never enters the rate-limit
   * wait-and-retry loop, never sleeps, and never waits on a model fallback —
   * waiting cannot recover memory. This flag is the unambiguous, code-value-
   * independent signal for the caller (`execute_claude_phase.ts`).
   */
  outOfMemory?: boolean;
  /**
   * Which timeout fired, when `timedOut` is true (Issue #1825).
   *
   * - `"hard-timeout"` — wall-clock `timeoutSeconds` watchdog fired.
   * - `"no-output"` — silence watchdog fired (`noOutputTimeout`).
   * - `"call-storm"` — the run was polling rather than working: dozens of
   *   tool calls a minute with no working-tree change (Issue #2230).
   */
  timeoutReason?: "hard-timeout" | "no-output" | "call-storm";
  /**
   * The run was stopped on schedule, not because it failed (Issue #424,
   * parent #397).
   *
   * A hard-cap release still fires the worker's own watchdog, so
   * `timedOut` and `timeoutReason` read exactly as a genuine timeout does —
   * the kill path is the only place that knows the difference, and this is
   * how it says so. Present only when the release was scheduled; absent
   * means the run really did exhaust its own budget.
   */
  scheduledRelease?: ScheduledReleaseReason;
  /**
   * The session was bounded by the run's finish deadline (Issue #4244).
   *
   * Set when the agent was not spawned because less than the minimum session
   * remained, and when a spawned session ended at the clamped timeout.
   * Absent means the run used its own budget, or no timeline was set.
   */
  finishDeadline?: boolean;
  /**
   * Seconds the hard watchdog fired past its configured budget
   * (Issue #4254). Deno timers in a starved VM are not a reliable clock —
   * host-25 saw the 3600 s watchdog fire 487 s and 3470 s late. Present on
   * hard-timeout results so the diagnostics can say so.
   */
  watchdogLateSeconds?: number;
  /**
   * Why the call-storm guard stopped the run (Issue #2230).
   *
   * Present only with `timeoutReason: "call-storm"`, and carried in its own
   * field rather than folded into the extension telemetry: no extension was
   * refused, so reporting the storm as a refusal would state something that
   * did not happen. The execute phase puts it in the failure reason so the
   * issue comment names the loop.
   */
  stallReason?: string;
  /**
   * Set when the post-kill wait expired before the child settled
   * (Issue #4254): the runner abandoned `child.status` and the stream
   * pumps after this many seconds rather than blocking for hours. When
   * set, `exitCode`/`rawExitCode` are synthesised — the child never
   * reported a status; the pre-spawn orphan sweep collects any survivor.
   */
  killIncompleteSeconds?: number;
  /**
   * Bounded kill-time evidence (Issue #4382) — who held the memory when the
   * agent was killed from outside, and any kernel OOM lines. Carried into
   * the failure diagnostics beside {@link memoryPressureAtKill}.
   */
  killDiagnostics?: string;
  /**
   * What the re-armable deadline did to this run (Issue #4298, part of
   * #4290): extensions granted, seconds added, the final deadline, the true
   * elapsed and why the last extension was refused. Present only when the
   * progress-extension feature was active for the run, so every message
   * built from it is byte-identical to the pre-#4290 wording when absent.
   */
  extensions?: ExtensionTelemetry;
  /** Timeout diagnostics (if applicable). */
  diagnostics?: TimeoutDiagnostics;
  /**
   * The agent was terminated from outside by SIGTERM with no watchdog
   * asking for it (Issue #4369) — the run is ending or a handler was
   * abandoned. Terminal: never classified as a rate limit, never retried.
   */
  terminated?: boolean;
  /**
   * The agent received a SIGTERM the worker never requested (Issue #46):
   * `isAgentRunsTerminating()` was false, so it came from outside — a tool the
   * agent ran, the CLI, the container, a stray signal. Unlike {@link
   * terminated} (our own shutdown), this is an external kill: it carries the
   * kill diagnostics and is a retryable failure, never a silent run-end.
   */
  externalSigterm?: boolean;
  /** The fallback model used when the original was rate-limited (Issue #1113). */
  fallbackModel?: string;
  /**
   * Per-run generation stats (Issue #2647): served model IDs declared by the
   * API, requested model/effort, token usage, turn count, and durations.
   * Present on every completed run; the observability foundation for the
   * per-plan-run stats comment and degraded-model detection (#2646).
   */
  runStats?: RunStats;
  /**
   * Whether this run was flagged **degraded** by the pre-flight Fable reroute
   * (Issue #3231): the cached probe said Fable was unavailable, so a
   * Fable-preferring phase was dispatched on Opus @ `max` instead. Present
   * (`true`) only when the reroute fired; the recording sub-issue consumes this
   * explicit signal to apply the `degraded-model` label / post the stats
   * comment, independently of the served-vs-expected check (#2720).
   */
  preflightDegraded?: boolean;
  /**
   * Human-readable reason accompanying {@link preflightDegraded}
   * (`"fable-unavailable (pre-flight health probe)"`).
   */
  preflightDegradedReason?: string;
  /**
   * This invocation decoded into the provider-neutral contract (Issue #1695).
   *
   * The agent's answer with its source, the provider's session identity,
   * usage, progress and terminal status, plus every structured error event
   * verbatim. Present whenever the run's provider has an output adapter;
   * absent for a provider whose CLI events are not decoded yet, which is an
   * absent decode rather than one vendor's events read with another's parser.
   */
  agentOutput?: AgentDecodedOutput;
  /**
   * This invocation's failure, normalised (Issue #1695).
   *
   * A named category — authentication, model-unavailable, quota-exhausted,
   * rate-limit, network, invalid-session, timeout, out-of-memory, cancelled
   * or task-failure — with the evidence it was read from, the quota scope and
   * reset where the provider stated them, and any retry-after. Absent when
   * the run did not fail, which is what keeps a success that merely *quotes*
   * a rate limit from reading as a refusal.
   *
   * Reporting only: the retry, wait and model-fallback ladder below is
   * unchanged by it.
   */
  agentFailure?: AgentFailure;
  /**
   * Id of the coding-agent provider that produced this result (Issue #4109).
   *
   * Carried on every result the agent actually ran for, so a Quorum run
   * attributes two drafts and a verdict to the right agent. Absent only when
   * no invocation was made (e.g. the invocation budget was already spent).
   */
  provider?: string;
}

/** Options for running Claude with timeout. */
export interface RunClaudeOptions {
  /** Target-cache measurement; defaults to the strict production filesystem reader. */
  buildFootprintDeps?: EphemeralRootDeps;

  /** Enforced read/research-only CLI; caller publishes the returned discussion. */
  discussionOnly?: boolean;
  /**
   * Marks a provider-neutral orchestrator role call, passed through to the
   * provider request. It does not by itself provide a sandbox: Claude roles get
   * tool denials through `disallowedTools` (`--disallowed-tools`) and Gemini
   * roles through the per-run settings file (Issue #5341); Codex roles run
   * unsandboxed in the container, and a read-only Codex role on the issue-run
   * gate is held only by checkout restoration (`orchestration/issue_run_gate.ts`).
   */
  orchestrationRole?: "manager" | "executor" | "reviewer";
  /** Retain each retry's usage for lifecycle follow-on attribution (Issue #3720). */
  captureInvocationStats?: boolean;
  /** Explicit observable role for lifecycle telemetry (Issue #3719). */
  lifecycleRole?: import("./lifecycle_ledger.ts").LifecycleRole;
  /** The prompt to send to Claude. */
  prompt: string;
  /**
   * Set to `"none"` by worker code for a launch that needs no GitHub. On a
   * `github_app_required` host the agent then gets no credential and needs no
   * target repository; elsewhere it changes nothing (Issue #6566).
   */
  githubAccess?: "none";
  /**
   * Pre-flight commands the agent's own `git push` must pass (Issue #3394).
   * Overrides the registry lookup by `repo`; production leaves it unset.
   */
  preFlightCommands?: readonly string[];
  /**
   * The ref a failing CI cargo check on the agent's own `git push` is compared
   * against (Issue #4630 review): the PR base as `origin/<branch>` for a PR
   * repair, so a failure the base already has is no verdict on the push. `""`
   * means a comparison is required but the base is unknown, so such a failure
   * is refused as infrastructure. Unset for a run with no PR base.
   */
  ciCargoCompareRef?: string;
  /**
   * Static system prompt for Claude prompt caching (Issue #1262).
   *
   * Passed via `--system-prompt` flag to the Claude CLI. Content in the system
   * prompt is cached independently by the Claude CLI, reducing costs by 70–90%
   * when the same static content (coding guidelines, tool instructions) is
   * reused across consecutive invocations.
   *
   * Leave undefined to omit the --system-prompt flag entirely.
   */
  systemPrompt?: string;
  /** Timeout in seconds (default from config). */
  timeoutSeconds?: number;
  /** Kill-after grace period in seconds (default from config). */
  killAfterSeconds?: number;
  /**
   * Override for the post-kill settle cap in seconds (Issue #4254) — how
   * long the runner waits for `child.status` and the stream pumps after a
   * watchdog kill before abandoning the wait. Test seam: production leaves
   * this unset and uses {@link killCompletionCapMs}.
   */
  killCompletionCapSeconds?: number;
  /**
   * Seconds to keep draining the child's streams after its status has
   * settled (Issue #325). Short by design: the process is already gone, and
   * anything still holding the pipe is a survivor we will not outlast. Test
   * seam; production leaves this unset and uses five seconds.
   */
  streamDrainCapSeconds?: number;
  /**
   * Milliseconds between agent-progress lines (Issue #4169). Test seam:
   * production leaves this unset and uses the one-minute default.
   */
  progressIntervalMs?: number;
  /**
   * Activity observer (Issue #4293, part of #4290): called with the
   * progress tracker's snapshot after every stdout chunk, so a
   * progress-aware watchdog can ask whether the run is still doing
   * anything. Purely observational — never blocks the stream, never
   * changes timeout behaviour on its own.
   */
  onActivity?: (snapshot: AgentActivitySnapshot) => void;
  /**
   * Opt-in re-armable hard deadline (Issue #4296, part of #4290).
   *
   * Present, the hard watchdog stops being a one-shot kill: when the
   * deadline expires the runner takes the activity snapshot (#4293) and a
   * fresh working-tree verdict (#4294), asks the policy (#4295), and either
   * moves the deadline or fires the ordinary hard-timeout kill.
   *
   * Absent — every caller other than issue work: PR feedback, CI fix,
   * planning, grill-me, health checks — behaviour is bit-for-bit unchanged,
   * one timer and one kill at `timeoutSeconds`, and the probe is never
   * called. The #1825 silence watchdog is untouched either way.
   */
  progressExtension?: ProgressExtensionOptions;
  /**
   * Issue number this invocation is working, for the transcript file name
   * (Issue #4169) and any other per-issue telemetry. Optional — phases
   * without an issue (health checks, summaries) leave it unset.
   */
  issueNumber?: number;
  /**
   * Explicit transcript destination (Issue #4169). Test seam / caller
   * override: production leaves this unset and the tee is created only when
   * `.config.json` states `agent_transcript_enabled: true` (Issue #1141),
   * writing to `<log dir>/agent-<runid>[-<issue>].jsonl`.
   */
  transcriptPath?: string;
  /**
   * Silence watchdog: kill the process tree if no bytes have been written to
   * stdout for this many seconds (Issue #1825). Distinct from the hard
   * `timeoutSeconds`. When omitted or non-positive, the silence watchdog is
   * disabled and only the hard timeout applies.
   */
  noOutputTimeout?: number;
  /** Claude model override. */
  model?: string;
  /** Phase name for model selection (e.g., "planning"). */
  phase?: string;
  /** Working directory. */
  cwd?: string;
  /** Logger instance. */
  logger?: Logger;
  /**
   * Tools Claude's CLI denies with `--disallowed-tools` (default:
   * `["EnterPlanMode", "ExitPlanMode"]`). Gemini enforces them through the
   * run's settings file (Issue #5341): an unmapped name or an unwritable file
   * refuses the spawn. Codex receives the list as a prompt request only.
   * Callers relying on enforcement must verify the adapter and every
   * permitted fallback; this is not process, filesystem or network isolation.
   */
  disallowedTools?: string[];
  /**
   * Sub-agent definitions for this run (Issue #2342), handed to the Claude
   * CLI as `--agents`.
   *
   * Absent (no sub-agent definitions were built — see `buildIssueRunAgents`
   * in `issue_executor_agents.ts`) — emits no argument, so each sub-agent
   * inherits the phase's model. No fallback: a CLI that rejects the flag fails
   * the run with its own error rather than being re-invoked without it.
   */
  agents?: Readonly<Record<string, AgentDefinition>>;
  /**
   * This is a split `issue` run (Issue #2344), so keep every `Edit`/`Write`
   * inside an executor.
   *
   * Set `true` and the Claude invocation carries the `PreToolUse` guard that
   * denies the advisor's own edits and allows an executor's, and the run's
   * stream is summarised into {@link RunStats.executorSplit}. Absent — the
   * split is off (`issue_executor_split: false`) or the run is not an `issue`
   * run — configures no hook, parses nothing, and carries no such field.
   */
  issueExecutorSplit?: boolean;
  /**
   * Hand the agent the Playwright MCP server for this run (Issue #4355),
   * narrowed to an explicit need signal by Issue #192.
   *
   * Opt-in: the browser — outbound HTTP through a full browser context — is
   * wired only when the caller sets this `true` *and* a `cwd` (the clone the
   * server is configured against) is set. Every other run gets no browser
   * tool, so a prompt-injected agent working a backend issue cannot reach
   * arbitrary or internal hosts through it. Absent or `false` means no
   * browser.
   *
   * The object form (Issue #2156) carries additional servers — CodeGraph —
   * independently of that browser grant: `{ playwright: false, servers: … }`
   * writes a config with those servers and no browser entry. `true` is
   * exactly `{ playwright: true }`, so a browser run is unchanged.
   */
  mcpConfig?: boolean | AgentMcpServerRequest;
  /**
   * Memory-pressure probe consulted when the run is SIGKILLed with no
   * watchdog firing (Issue #4374). Defaults to the host probe; injectable
   * for tests. Never throws through — a failed probe reads `unknown`.
   */
  probeMemoryPressure?: () => Promise<MemoryPressureReading>;
  /**
   * Cadence of the descendant-tree snapshot taken while the child runs
   * (Issue #4382), so the survivors of an external kill can be collected.
   * `0` disables the snapshot and the collection. Default 20 s.
   */
  descendantSnapshotIntervalMs?: number;
  /**
   * How often a running agent is asked whether the host is still above its
   * disk floor (Issue #4360). Default 30 s. The watch itself starts only
   * once production has armed the in-flight gate.
   */
  hostDiskPollMs?: number;
  /**
   * Cadence of the guest memory floor check (Issue #4815). Default
   * `GUEST_MEMORY_POLL_MS` once production has armed it, otherwise off; `0`
   * disables; an explicit positive value arms it (tests).
   */
  guestMemoryPollMs?: number;
  /** Process-table seams for the orphan collector — tests only. */
  orphanCollectorDeps?: OrphanCollectorDeps;
  /** Process-table seams for the leftover reaper — tests only. */
  leftoverReaperDeps?: LeftoverReaperDeps;
  /**
   * Minimum gap between two "memory pressure high" evidence lines during
   * one run (Issue #4384). Default 60 s; the watch itself rides on the
   * descendant snapshot tick.
   */
  memoryWatchMinIntervalMs?: number;
  /** `ps` reader for the memory watch — tests only. */
  memoryWatchRunPs?: () => Promise<string>;
  /**
   * The memory guard's kill (Issue #5529): SIGKILLs the largest process in
   * the agent run's tree when the guest is below its floor. Defaults to
   * `Deno.kill(pid, "SIGKILL")`. Injectable for tests. It is only reached
   * once the victim's identity and tree membership are proven.
   */
  memoryGuardKill?: (pid: number) => void;
  /**
   * The process-tree kill the guest memory floor runs (Issue #5638). Defaults
   * to `killClaudeProcessTree`; tests inject one whose probes signal nothing.
   */
  killProcessTree?: typeof killClaudeProcessTree;
  /** Injectable tag-reaper startup, to exercise the handle fallback in tests. */
  startGuestMemoryTagReaper?: typeof startGuestMemoryTagReaper;
  /**
   * The start-time reader the memory guard proves identities with (Issue
   * #5529). Defaults to the start token from `pid_guard.ts`. Tests only.
   */
  memoryGuardReadStartTime?: (pid: number) => Promise<string>;
  /**
   * Kill-time evidence capture (Issue #4382); defaults to the real process
   * table and dmesg. Injectable for tests.
   */
  captureKillDiagnostics?: (
    agentPid: number,
    knownDescendants: readonly number[],
  ) => Promise<string>;
  /** Number of tail lines to scan for errors (default: 30). */
  errorScanTailLines?: number;
  /** Directory for credit usage logs (Issue #1074). When set, invocations are logged. */
  creditLogDir?: string;
  /** Worker name for credit tracking (Issue #1074). */
  workerName?: string;
  /** Repository identifier for credit tracking (Issue #1074). */
  repo?: string;
  /** Whether to attempt cheaper model fallback on rate limit (Issue #1113, default: true). */
  enableModelFallback?: boolean;
  /**
   * Whether a model refusal with no cheaper model may move the invocation to
   * the next provider in `agent_provider_fallback` (Issue #4034); default true.
   * External orchestration role calls set it false: the role's provider passed
   * the role-support, billing and read-only checks and another provider did
   * not (Issue #4986).
   */
  enableProviderFallback?: boolean;
  /**
   * Original model this invocation was downgraded *from* (Issue #2707).
   *
   * Set by `runClaudeWithRetry()` when a rate-limit or model-unavailable
   * fallback re-invokes `runClaudeWithTimeout()` on a cheaper tier. Forwarded
   * verbatim to `logInvocation()` so the credit log records the
   * original→cheaper transition (populating the daily-summary `byFallback`
   * aggregation). Left undefined on the first, un-downgraded invocation.
   */
  fallbackFrom?: string;
  /** SHA of the static prompt content for monitoring (Issue #1273). */
  promptSha?: string;
  /** Whether the prompt cache was hit for this invocation (Issue #1273). */
  promptCacheHit?: boolean;
  /** Session resume state for multi-phase continuity (Issue #1324). */
  sessionResumeState?: SessionResumeState;
  /**
   * Claude Code settings for this one spawn, already serialised (Issue #2383).
   *
   * Forwarded unchanged as `--settings`, which is how a run installs its hooks
   * without writing to `~/.claude/settings.json`. Omitted, no flag is emitted
   * and the argv is the one every host spawned before.
   */
  settingsJson?: string;
  /**
   * The TokenEconomizer plugin launch for this spawn (Issue #4956): the
   * directory handed to `--plugin-dir`, and the allow-listed environment
   * overlaid on the child's. Claude provider only; any other provider (a
   * fallback such as Codex) is spawned without it. Omitted, the argv and the
   * environment are the ones every host spawned before.
   */
  tokenEconomizer?: TokenEconomizerLaunch;
  /** Notification transport; production uses the worker's guarded GitHub channel. */
  tokenEconomizerNotify?: (args: string[]) => Promise<string>;
  /** Effort level override — low, medium, high, xhigh, max (Issue #1403, #2620). */
  effort?: string;
  /**
   * Coding-agent provider selected for **this invocation** (Issue #4109).
   *
   * A registered id (`"codex"`) or a descriptor. Selecting a provider here
   * mutates no process-wide state, so a Quorum run can drive two planners and
   * a judge concurrently in one worker process. Omit it and the invocation
   * uses the active provider exactly as before.
   *
   * Naming a provider the running image did not install fails loudly, naming
   * the installed set (Issue #3234). Selection alone does not disable the
   * model-refusal provider fallback or provide filesystem/network isolation.
   * A caller pins the provider with `enableProviderFallback: false`
   * (Issue #4986).
   * Callers relying on a provider-specific tool restriction must check the
   * selected adapter and every permitted fallback.
   */
  agentProvider?: AgentProviderSelector;
  /**
   * Absolute path to the agent binary for this invocation (Issue #959).
   *
   * Omitted — every production caller — the runner spawns the provider's
   * binary *name* and the operating system resolves it on the inherited
   * `PATH`, exactly as before.
   *
   * Supplied, that path is spawned verbatim and no `PATH` lookup happens.
   * The child environment was never the leak here: it is already built
   * explicitly (`clearEnv: true`, `provider.buildChildEnv()`). What leaked
   * was *binary resolution*, which is process-wide, so a test wanting a stub
   * agent had to prepend a directory to `Deno.env.get("PATH")` and race every
   * other test in the process. With this it names the stub instead.
   */
  agentBinaryPath?: string;
  /**
   * The root holding every run's per-run GitHub token directory (Issue #5879).
   *
   * Omitted — every production caller — the runner uses the shared
   * `agentCredentialRoot()` exactly as before.
   *
   * Supplied, the token directory is created inside that root and the
   * credential mask hides that root, so a test can keep its credential root
   * inside its own temporary directory instead of the production one.
   */
  agentCredentialRoot?: string;
  /**
   * The `unshare` binary the credential mask's probe and launch run (Issue #5879).
   *
   * Omitted — every production caller — `unshare` is resolved on the inherited
   * `PATH`, exactly as before.
   *
   * Supplied, that path is run verbatim, so a test can point the mask at a
   * binary that does not exist and exercise the mask-unavailable path without
   * touching the process `PATH`.
   */
  unshareBinary?: string;
  /**
   * The durable work volume root for this invocation (Issue #960).
   *
   * Two things are derived from it and both used to be read straight off the
   * process: where the fleet-wide rate/usage-limit signal is written, and
   * where the per-run Playwright MCP config lives. Omitted — every
   * production caller — `WORK_DIR` is read exactly as before.
   *
   * Supplied, it wins over `WORK_DIR`, so a test names the directory instead
   * of exporting one into the process environment and racing every other
   * test in the run (Issue #880, plan #944).
   */
  workDir?: string;
  /**
   * Environment lookup this invocation makes its own process-level reads
   * through (Issue #961).
   *
   * One lookup covers every variable the *worker side* of a run consults:
   * the phase-routing chain behind `--model`/`--effort` (the `env` field
   * `AgentInvocationRequest` and `PhaseRoutingSources` already carry), the
   * provider selection's image stamp, and the gh-guard shim's operator
   * opt-in and audit gate. Omitted — every production caller — each is read
   * from the process environment exactly as before.
   *
   * It is deliberately **not** the child's environment: that is
   * {@link parentEnv}, a map rather than a lookup, and no credential-shaped
   * value belongs here.
   */
  env?: EnvLookup;
  /**
   * The clock this invocation reads time and arms its timers through.
   *
   * Omitted — every production caller — the runner uses {@link systemClock},
   * which is `Date.now()` and the runtime's own `setTimeout`/`setInterval`,
   * exactly as before.
   *
   * Supplied, the hard deadline, the #1825 silence watchdog, the #4254
   * post-kill cap, the #325 stream drain and the #4382 descendant snapshot
   * all run on it, and so does the progress tracker's own `now`. A test then
   * *drives* the deadline instead of sleeping through it: twenty-five suites
   * asked for a real one- to four-second budget, which cost the serial pass
   * 108 s and reported a watchdog that woke late on a loaded host as a
   * correctness failure. See `tests/support/fake_clock.ts`.
   */
  clock?: Clock;
  /**
   * The parent environment the agent's child environment is built from
   * (Issue #961).
   *
   * `provider.buildChildEnv(parentEnv)` already takes one; this exposes it
   * at the run options so a test can name the `PATH` the child sees — and
   * hand it dummy vendor credentials — without exporting either into the
   * process every other test in the run shares. Omitted, the provider reads
   * the process environment exactly as before.
   */
  parentEnv?: Record<string, string>;
  /**
   * Run the Claude CLI without project or user settings or ambient MCP
   * servers (Issue #4657); see `AgentInvocationRequest.isolateClaudeConfig`.
   */
  isolateClaudeConfig?: boolean;
}

/** Options for retry behaviour. */
/**
 * Default ceiling on billed `claude` invocations per `runClaudeWithRetry`
 * call, across every rung of the model-fallback ladder (Issue #3648).
 *
 * With the default `maxRetries = 2` and a four-tier ladder the previous
 * behaviour could bill ~12 invocations, because both `retryCount` and
 * `totalWaitTime` reset on each fallback. Six leaves room for a full retry
 * cycle plus a fallback tier with its own retries, and halves the worst case.
 */
export const DEFAULT_MAX_TOTAL_INVOCATIONS = 6;

/** The default `maxRetries` of `runClaudeWithRetry` (Issue #3642). */
export const DEFAULT_RETRY_MAX_RETRIES = 2;

/** The default `maxWaitSeconds` of `runClaudeWithRetry` (Issue #3642). */
export const DEFAULT_RETRY_MAX_WAIT_SECONDS = 600;

/** The default hard `timeoutSeconds` of one `claude` run (Issue #3642). */
export const DEFAULT_CLAUDE_TIMEOUT_SECONDS = 14400;

/** The default `killAfterSeconds` grace of one `claude` run (Issue #3642). */
export const DEFAULT_CLAUDE_KILL_AFTER_SECONDS = 30;

/**
 * Requested-model value used when the routing chain resolves no `--model` arg.
 *
 * The CLI then runs on its own built-in default, which the worker cannot know
 * up front. The sentinel matches no pricing row, so the credit log substitutes
 * the served model id where the stream reported one (Issue #3870); where it did
 * not, the daily summary charges the tokens at the unpriced upper bound rather
 * than counting them as `$0`.
 */
export const UNRESOLVED_MODEL_SENTINEL = "default";

/**
 * Wait when a usage-limit message carries no parseable reset time (Issue
 * #4315). An hour is short against a 5-hour window but long enough that
 * the worker is not re-probing a dead window every cycle.
 */
export const USAGE_LIMIT_DEFAULT_WAIT_SECONDS = 3600;

/**
 * Longest single usage-limit pause (Issue #333).
 *
 * The reset time and the retry cadence are deliberately separate. A weekly
 * window can reopen two days out, but the quota may be *extended* before
 * then, and a worker asleep until the stated reset would not notice. So the
 * pause is `min(time-until-reset, this)` — re-probe about hourly, and pick up
 * a topped-up quota within that window. Matches the safety cap
 * `rate_limit_wait.ts` already applies for the same reason.
 */
export const USAGE_LIMIT_MAX_WAIT_SECONDS = 3600;

/**
 * Where the fleet-wide rate/usage-limit signal lives (Issue #4315): the
 * durable WORK_DIR every worker on the volume reads, never the per-issue
 * clone the agent happens to run in. Falls back to cwd only when WORK_DIR
 * is unset (tests, ad-hoc CLI use).
 *
 * `explicitWorkDir` — `RunClaudeOptions.workDir` (Issue #960) — wins over the
 * environment, so a test names the volume rather than exporting `WORK_DIR`
 * into a process it shares with every other test in the run.
 */
function resolveSignalDir(
  cwd: string | undefined,
  explicitWorkDir?: string,
): string | undefined {
  const named = explicitWorkDir?.trim() || undefined;
  if (named) return named;
  let workDir: string | undefined;
  try {
    workDir = Deno.env.get("WORK_DIR")?.trim() || undefined;
  } catch {
    workDir = undefined;
  }
  return workDir ?? cwd;
}

export interface RetryOptions {
  /** Maximum retries on rate limit (default from config). */
  maxRetries?: number;
  /** Maximum total wait time in seconds (default from config). */
  maxWaitSeconds?: number;
  /** Initial wait interval in seconds (default from config). */
  initialWaitInterval?: number;
  /**
   * Hard ceiling on billed `claude` invocations across the whole call,
   * including every rung of the model-fallback ladder (Issue #3648).
   *
   * `maxRetries` and the accumulated wait are reset on each fallback, so
   * without a call-scoped cap a `maxRetries = 2` run could bill roughly a
   * dozen invocations while walking four model tiers. Defaults to
   * {@link DEFAULT_MAX_TOTAL_INVOCATIONS}.
   */
  maxTotalInvocations?: number;
}

/** Health check result. */
export interface HealthCheckResult {
  /** Whether Claude is responsive. */
  healthy: boolean;
  /**
   * 0 = healthy, 1 = unresponsive, 2 = auth failure,
   * 3 = rate/usage limited (Issue #4315 — the caller pauses instead of
   * re-probing; every probe is a billed invocation) or another classified
   * provider outage — quota exhaustion, rate limit or model unavailability —
   * read from the provider's structured events (Issue #4014).
   */
  exitCode: number;
  /** Human-readable message. */
  message: string;
  /**
   * Seconds to pause agent work when `exitCode` is 3 (Issue #4315): the
   * parsed usage-window reset when the message named one, otherwise the
   * default hour for a usage limit / ten minutes for a rate limit.
   */
  pauseSeconds?: number;
}

// ---------------------------------------------------------------------------
// Child-environment sanitisation (Issue #3203)
// ---------------------------------------------------------------------------

/**
 * Child-environment sanitisation, re-exported from its own module.
 *
 * The agent runs with `--dangerously-skip-permissions` (unrestricted bash), so
 * any secret in its inherited environment is reachable by a prompt-injected
 * model. `claude_env.ts` owns the denylist and the shape-based denial of
 * unknown credential-looking names (Issue #3707); this module previously
 * carried a second, narrower copy that silently drifted from it.
 */
export {
  buildClaudeChildEnv,
  CLAUDE_ENV_DENYLIST,
  CLAUDE_ENV_SECRET_ALLOWLIST,
  CLAUDE_ENV_SECRET_NAME_PATTERN,
  isDeniedClaudeEnvVar,
} from "./claude_env.ts";

// ---------------------------------------------------------------------------
// Run Claude with timeout
// ---------------------------------------------------------------------------

/**
 * Read the value that follows a flag in a built argument list.
 *
 * The argument list comes from the provider descriptor (Issue #4067), so the
 * resolved model and effort are read back from it rather than re-derived.
 *
 * @param args - The built argument list.
 * @param flag - The flag whose value is wanted.
 * @returns The value, or undefined when the flag is absent.
 */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Run Claude CLI with timeout and process cleanup.
 *
 * Uses --output-format stream-json for real-time output visibility.
 * Disables EnterPlanMode/ExitPlanMode by default.
 *
 * @param options - Execution options
 * @returns Result containing the execution result
 */
/**
 * Post-kill settle cap (Issue #4254): after a watchdog kill, the child gets
 * `killAfterSeconds × KILL_COMPLETION_MULTIPLIER` seconds (never less than
 * the floor) to report its status before the runner abandons the wait.
 */
export const KILL_COMPLETION_MULTIPLIER = 4;
export const KILL_COMPLETION_FLOOR_SECONDS = 60;

// ---------------------------------------------------------------------------
// Active agent runs (Issue #4369)
// ---------------------------------------------------------------------------

/** One agent subprocess the worker is currently awaiting. */
interface ActiveAgentRun {
  pid: number;
  label: string;
  killAfterSeconds: number;
  logger?: Logger;
  /** Spawn-time fingerprint (Issue #501); `null` when it could not be taken. */
  identity: ProcessIdentity | null;
  /**
   * The handler dispatch that started this run (Issue #2720), from
   * `handler_watchdog.ts`; undefined for an issue slot's run.
   */
  owner?: string;
  /** Set when an owner-scoped termination signalled this run (Issue #2720). */
  terminationRequested?: boolean;
  /** The run's live activity, once its progress tracker exists. */
  activity?: () => AgentActivitySnapshot;
}

const activeAgentRuns = new Map<number, ActiveAgentRun>();
let agentRunsTerminating = false;

/**
 * Cancellation for every in-flight `runClaudeWithRetry` backoff ladder
 * (Issue #1667).
 *
 * `activeAgentRuns` holds pids, and a ladder *between* attempts owns none — so
 * a watchdog abandonment signalled nothing, the ladder slept on, and woke
 * after `keepTerminating: false` had already cleared the flag, spawning a
 * third agent with `retry_count=3 max_retries=2` eighteen seconds behind a
 * `[watchdog] … abandoning handler` line. Registering the ladder's own
 * `AbortController` closes that gap.
 */
const activeRetryLadders = new Map<AbortController, string | undefined>();

/** Live agent subprocesses, for status and tests. */
export function listActiveAgentRuns(): { pid: number; label: string }[] {
  return [...activeAgentRuns.values()].map(({ pid, label }) => ({
    pid,
    label,
  }));
}

/**
 * The freshest activity across the live agent runs `owner` started, or
 * undefined when it has none (Issue #2720). The maintenance-handler watchdog
 * reads it to tell a handler whose agent is still working from one that has
 * stalled.
 */
export function agentRunActivity(
  owner: string,
): { lastToolCallAtMs?: number; lastChunkAtMs: number } | undefined {
  let freshest:
    | { lastToolCallAtMs?: number; lastChunkAtMs: number }
    | undefined;
  for (const run of activeAgentRuns.values()) {
    if (run.owner !== owner || !run.activity) continue;
    const { lastToolCallAtMs, lastChunkAtMs } = run.activity();
    const tool = Math.max(
      lastToolCallAtMs ?? -Infinity,
      freshest?.lastToolCallAtMs ?? -Infinity,
    );
    freshest = {
      ...(Number.isFinite(tool) ? { lastToolCallAtMs: tool } : {}),
      lastChunkAtMs: Math.max(lastChunkAtMs, freshest?.lastChunkAtMs ?? 0),
    };
  }
  return freshest;
}

/**
 * Whether the worker has begun terminating agent runs (run end, handler
 * abandonment, shutdown). Once set, an in-flight retry loop never spawns
 * another agent — observed live: an agent SIGTERMed by the run-end cleanup
 * was misread as a rate limit and relaunched five minutes AFTER
 * "Run complete" (Issue #4369).
 */
export function isAgentRunsTerminating(): boolean {
  return agentRunsTerminating;
}

/** Set the terminating flag without killing anything (run end, tests). */
export function markAgentRunsTerminating(): void {
  agentRunsTerminating = true;
}

/** Clear the flag — a fresh run in the same process (tests). */
export function resetAgentRunsTerminating(): void {
  agentRunsTerminating = false;
}

/**
 * Terminate every active agent run and refuse new ones (Issue #4369).
 * Called when a handler is abandoned by the watchdog and when the run
 * ends, so no agent keeps running detached from the loop that awaited it.
 * Best-effort; returns the pids it signalled.
 *
 * Issue #55: the terminating flag is process-global. Leaving it set is correct
 * only when the whole run is ending; a watchdog HANDLER abandonment is
 * transient — the loop continues to the next priority, which must be able to
 * launch its own agent. Pass `keepTerminating: false` for that case: the flag
 * is cleared once the abandoned agents are confirmed dead (their runners
 * already returned on the SIGTERM, so they cannot relaunch), so a single
 * abandonment no longer silently refuses every agent for the rest of the run.
 *
 * Issue #2720: `owner` scopes the termination to the runs and retry ladders
 * one handler dispatch started (`handler_watchdog.ts`). Abandoning PR Feedback
 * used to kill every live agent, issue-slot runs included. A scoped call never
 * touches the process-global flag — the slots beside it keep launching — and
 * marks each run it signals instead, so that run's runner still reads the
 * SIGTERM as ours rather than as an external kill.
 */
export async function terminateActiveAgentRuns(
  reason: string,
  logger?: Logger,
  options: { keepTerminating?: boolean; owner?: string } = {},
): Promise<number[]> {
  const keepTerminating = options.keepTerminating ?? true;
  const owner = options.owner;
  const owned = (runOwner: string | undefined) =>
    owner === undefined || runOwner === owner;
  if (owner === undefined) agentRunsTerminating = true;
  try {
    // Cancel every sleeping backoff ladder BEFORE anything can clear the flag
    // (Issue #1667). The kill loop below only reaches runs that own a pid, and
    // a ladder waiting between attempts has none; a ladder consults its own
    // signal ahead of the process-global flag, so the `keepTerminating: false`
    // clear in the `finally` cannot race it awake.
    for (const [ladder, ladderOwner] of activeRetryLadders) {
      if (owned(ladderOwner)) ladder.abort();
    }
    const runs = [...activeAgentRuns.values()].filter((r) => owned(r.owner));
    for (const run of runs) run.terminationRequested = true;
    if (runs.length === 0) return [];
    (logger ?? runs[0]?.logger)?.warn(
      `Terminating ${runs.length} active agent run(s) — ${reason}: ${
        runs.map((r) => `${r.label} (pid ${r.pid})`).join(", ")
      }`,
    );
    await Promise.all(runs.map(async (run) => {
      try {
        await killClaudeProcessTree(
          run.pid,
          run.killAfterSeconds,
          run.logger,
          run.identity,
        );
      } catch (err) {
        run.logger?.warn(
          `Failed to terminate agent pid ${run.pid}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }));
    return runs.map((r) => r.pid);
  } finally {
    if (owner === undefined && !keepTerminating) agentRunsTerminating = false;
  }
}

/** Milliseconds the runner waits for the child to settle after a kill. */
/** Default niceness for the agent process (Issue #324). */
export const DEFAULT_AGENT_NICENESS = 5;

/**
 * Scheduler niceness for the agent, or `undefined` to spawn it unwrapped
 * (Issue #324).
 *
 * `VIBE_AGENT_NICE` overrides the default; `0` or an unparseable value means
 * "do not wrap", so an operator can turn this off without editing code and a
 * typo degrades to today's behaviour rather than to something surprising.
 * Only positive values are accepted: a *negative* niceness would raise the
 * agent above the worker, which is the opposite of the point and needs
 * privileges the container does not have.
 */
/**
 * Absolute path to `nice`, or `undefined` where it is not present
 * (Issue #324).
 *
 * Resolved by absolute path rather than through `PATH`. The agent is spawned
 * with `clearEnv: true` and a curated environment, so a `PATH`-based lookup
 * depends on that environment containing a directory it was never guaranteed
 * to contain — which is how the first cut of this change broke the
 * `withGhLessStubClaude` tests, whose `PATH` holds only the stub. Where `nice`
 * is absent the agent is spawned unwrapped, exactly as before.
 */
export function resolveNiceBinary(
  exists: (path: string) => boolean = (path) => {
    try {
      return Deno.statSync(path).isFile;
    } catch {
      return false;
    }
  },
): string | undefined {
  for (const candidate of ["/usr/bin/nice", "/bin/nice"]) {
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

export function resolveAgentNiceness(
  env: (key: string) => string | undefined = (k) => Deno.env.get(k),
): number | undefined {
  const raw = env("VIBE_AGENT_NICE");
  if (raw === undefined || raw.trim() === "") return DEFAULT_AGENT_NICENESS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(19, Math.floor(parsed));
}

export function killCompletionCapMs(killAfterSeconds: number): number {
  return Math.max(
    KILL_COMPLETION_FLOOR_SECONDS,
    killAfterSeconds * KILL_COMPLETION_MULTIPLIER,
  ) * 1000;
}

/**
 * The repo CI's cargo checks, precomputed before the agent starts so the
 * owning checkout's pre-push hook can reuse them without importing the
 * workflow scanner (`ci_cargo_checks.ts` and its bare `@std/yaml/parse`
 * specifier) (Issue #4630 review). Without a checkout there is nothing to
 * scan and no scan is written. When the scan cannot be produced (the
 * tracked-file list is unreadable, or the scanner fails to load or throws), the returned
 * scan has no checks and one `unverifiable` reason naming the fault, and a
 * warning is logged: a Rust-relevant push through the hook is then refused as
 * infrastructure, as the worker's own gates refuse it, instead of running no
 * CI cargo check at all.
 */
export async function scanAgentCiCargoChecks(
  cwd: string | undefined,
  warn: (message: string) => void = (message) => console.warn(message),
  // Loaded here, not imported at the top: a static import would put the YAML
  // parser (`@std/yaml/parse`) into the graph of every script that reaches
  // this module without the worker's import map (the review-fleet-prs
  // helpers run with no config), so they could not resolve it. A load that
  // fails (the parser cannot be resolved) is an unverifiable scan too.
  loadScanner: () => Promise<typeof import("./ci_cargo_checks.ts")> = () =>
    import("./ci_cargo_checks.ts"),
): Promise<CiCargoScan | undefined> {
  if (cwd === undefined) return undefined;
  const failed = (cause: string): CiCargoScan => {
    const reason =
      `the worker could not scan the CI workflows before the agent ran: ${cause}`;
    warn(`${reason}; the agent's own Rust pushes will be refused`);
    return { checks: [], unverifiable: [reason] };
  };
  try {
    const tracked = await runGitCommand(["ls-files", "-z"], { cwd });
    if (!tracked.ok) return failed(`git ls-files: ${tracked.error.message}`);
    if (tracked.value.code !== 0) {
      return failed(
        `git ls-files exited ${tracked.value.code}: ${
          tracked.value.stderr.trim().split("\n")[0] ?? ""
        }`,
      );
    }
    const { repoCiCargoChecks } = await loadScanner();
    return await repoCiCargoChecks(
      cwd,
      tracked.value.stdout.split("\0").filter((path) => path !== ""),
    );
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

export async function runClaudeWithTimeout(
  options: RunClaudeOptions,
): Promise<Result<ClaudeExecutionResult>> {
  // This run's own claim on its checkout's cargo headroom (Issue #5797). A nested
  // run in the same checkout holds its own, so releasing it never frees an outer
  // run's hold.
  const hold = options.cwd ? newCargoBuildHold(options.cwd) : undefined;
  try {
    return await withLifecycleInvocation(
      options,
      () => runClaudeWithTimeoutBody(options, hold),
    );
  } finally {
    // The headroom an admitted cargo build held lasts only for this run, and
    // the cache its build left sets that checkout's next headroom (Issue #5797).
    if (hold) {
      await finishCargoBuildHold(
        hold,
        (level, line) => options.logger?.[level](line),
        options.buildFootprintDeps,
      );
    }
  }
}

async function runClaudeWithTimeoutBody(
  options: RunClaudeOptions,
  hold: CargoBuildHold | undefined,
): Promise<Result<ClaudeExecutionResult>> {
  const {
    prompt,
    systemPrompt,
    timeoutSeconds = DEFAULT_CLAUDE_TIMEOUT_SECONDS,
    killAfterSeconds = DEFAULT_CLAUDE_KILL_AFTER_SECONDS,
    noOutputTimeout = 0,
    model,
    phase,
    cwd,
    logger,
    disallowedTools = ["EnterPlanMode", "ExitPlanMode"],
    creditLogDir,
    workerName,
    repo,
    // The clock seam: production passes none and gets the real one, so every
    // deadline, watchdog and snapshot below behaves exactly as before.
    clock = systemClock,
  } = options;

  // The finish deadline bounds every session (Issue #4244). With no timeline
  // set the prompt, the arguments and the timeout stay exactly as the caller
  // asked. The line is appended to the user prompt only — the system prompt
  // is the cached prefix and is not touched.
  const timeline = getRunTimeline();
  let finishClamp = timeline
    ? clampTimeoutToFinishDeadline({
      requestedTimeoutSeconds: timeoutSeconds,
      killAfterSeconds,
      nowMs: clock.now(),
      timeline,
    })
    : undefined;
  let userPrompt = finishClamp
    ? appendFinishDeadlinePrompt(prompt, finishClamp)
    : prompt;
  let sessionTimeoutSeconds = finishClamp?.timeoutSeconds ?? timeoutSeconds;
  const finishRefusal = () => {
    logger?.info(
      `claude_timeout=${sessionTimeoutSeconds} (clamped to finish deadline ${
        finishClamp!.finishIso
      }) — ` +
        `below ${MIN_AGENT_SESSION_SECONDS}s, not spawning the agent`,
    );
    return {
      ok: true as const,
      value: {
        exitCode: TIMEOUT_EXIT_CODE,
        output: "",
        stderr: "",
        timedOut: true,
        timeoutReason: "hard-timeout" as const,
        finishDeadline: true,
      },
    };
  };
  if (finishClamp?.belowFloor) return finishRefusal();

  // An agent in a checkout runs cargo and deno. Below the floor it does not
  // start (Issue #4360). No checkout means there is no build to bound, and
  // the gate is a no-op until production arms it.
  //
  // A dip the babysitter's live repairs explain is waited out first (Issue
  // #5105), but never past the session's finish deadline: the wait leaves the
  // minimum session behind, and the spawn clamp below re-reads the clock.
  // With no run timeline the bound is the caller's own `timeoutSeconds`, so a
  // call is never held longer than the session it asked for.
  if (cwd) {
    const park = options.discussionOnly
      ? await parkRunningBuild()
      : await parkInFlightBuild(
        cwd,
        undefined,
        babysitterDipWaitWithin(
          (sessionTimeoutSeconds - MIN_AGENT_SESSION_SECONDS) * 1000,
          clock,
        ),
        { hold },
      );
    if (park) {
      return { ok: false, error: new HostDiskParkError(park, false) };
    }
  }

  // The provider seam (Issue #4067) owns the binary, the argument list and
  // the child environment, so a second provider is a new descriptor rather
  // than an edit here. Resolved once, per invocation (Issue #4109): the
  // descriptor is held as a local for the whole call, so a concurrent
  // invocation naming a different provider cannot change this one's binary,
  // arguments or child environment mid-run.
  const provider = selectAgentProvider(
    options.agentProvider,
    options.env ? { env: options.env } : {},
  );
  // Tool restrictions must survive provider retries. A provider that only
  // mentions denials in its prompt cannot run without the build headroom.
  if (options.discussionOnly && provider.id !== CLAUDE_PROVIDER_ID) {
    return {
      ok: false,
      error: new Error(
        `Read-only discussion requires enforced Claude tool restrictions; ` +
          `${provider.displayName} waits for build headroom. ${HOST_DISK_PARK_NOTE}`,
      ),
    };
  }
  // Isolation flags and tool denials are Claude-specific; refuse fallback
  // providers before spawning them rather than silently losing the boundary.
  if (options.isolateClaudeConfig && provider.id !== CLAUDE_PROVIDER_ID) {
    return {
      ok: false,
      error: new Error(
        "Claude configuration isolation requires the Claude provider",
      ),
    };
  }
  // The Playwright MCP server for this run (Issue #4355): written per clone
  // to the worker cache and passed as --mcp-config. Wired only when the
  // caller declares the browser needed (Issue #192) — a cwd alone no longer
  // grants outbound browser/network capability to a run that has no use for
  // it. Best-effort even then: absent on failure.
  // `true` is the Playwright-only request; the object form (Issue #2156) names
  // what it wants. Anything falsy writes no config at all.
  const mcpRequest: AgentMcpServerRequest | undefined = options.discussionOnly
    ? undefined
    : options.mcpConfig === true
    ? { playwright: true }
    : typeof options.mcpConfig === "object"
    ? options.mcpConfig
    : undefined;
  const mcpConfigPath = mcpRequest && cwd
    ? await ensureAgentMcpConfig({
      // The request is spread first: the clone path, the logger and the
      // work dir below are this call's to set, never the caller's to shadow.
      ...mcpRequest,
      cwd,
      log: (message) => logger?.warn?.(message),
      ...(options.workDir ? { workDir: options.workDir } : {}),
    })
    : undefined;
  // The prompt travels on stdin when the provider can read it there
  // (Issue #4385): Linux caps one argv element at 128 KiB, and a grill-me
  // round or a long issue thread exceeds that — "Argument list too long"
  // at spawn, observed live in container mode.
  const promptViaStdin = provider.promptTransport === "stdin";
  // The TokenEconomizer plugin (Issue #4956) is the Claude CLI's: any other
  // provider, such as a Codex fallback, is spawned with neither the flag nor
  // the environment. External orchestration shares the implementation options
  // across roles: learned facts may reach only its executor.
  let tokenEconomizerLaunch = provider.id === CLAUDE_PROVIDER_ID &&
      (options.orchestrationRole === undefined ||
        options.orchestrationRole === "executor")
    ? options.tokenEconomizer
    : undefined;
  // A launch resolved before a stop (a re-run, a recovery run or a rate-limit
  // retry reuses it) must not outlive that stop: re-check the latch for every
  // spawn, failing closed on an unreadable or aliased controller directory.
  if (
    tokenEconomizerLaunch &&
    !(await tokenEconomizerMaySync(tokenEconomizerLaunch.workDir))
  ) {
    logger?.warn(
      "token-economizer: plugin off for this spawn, a stop is latched or the controller directory is unverified",
    );
    tokenEconomizerLaunch = undefined;
  }
  const invocationRequest = {
    discussionOnly: options.discussionOnly,
    orchestrationRole: options.orchestrationRole,
    prompt: userPrompt,
    systemPrompt,
    model,
    phase,
    ...(options.env ? { env: options.env } : {}),
    effort: options.effort,
    disallowedTools,
    ...(options.isolateClaudeConfig || options.discussionOnly
      ? { isolateClaudeConfig: true }
      : {}),
    // Issue #2342: absent unless the caller resolved the split on, and an
    // absent value emits no `--agents` argument.
    ...(!options.discussionOnly && options.agents
      ? { agents: options.agents }
      : {}),
    sessionResumeState: options.discussionOnly
      ? undefined
      : options.sessionResumeState,
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(tokenEconomizerLaunch
      ? { pluginDir: tokenEconomizerLaunch.pluginDir }
      : {}),
    // Issue #2344's advisor edit guard, merged with this spawn's own hooks
    // (Issue #2383's RTK settings) rather than one silently replacing the
    // other when a run has both on. The advisor guard remains Claude-only;
    // Codex translates RTK settings to its own per-spawn hook configuration.
    ...settingsJsonOption(
      options.discussionOnly
        ? { disableAllHooks: true }
        : options.issueExecutorSplit && provider.id === CLAUDE_PROVIDER_ID
        ? resolveIssueExecutorHookSettings()
        : undefined,
      !options.discussionOnly && options.settingsJson
        ? JSON.parse(options.settingsJson)
        : undefined,
    ),
  };
  let args = provider.buildInvocation({
    ...invocationRequest,
    promptViaStdin,
  });
  // Fail loud on the native split (Issue #4010): the native `issue` run hands
  // the CLI `--agents` sub-agent definitions (executor, reviewers, or the
  // Haiku-tier explorer). A provider whose argv cannot carry them drops them —
  // Codex and Gemini silently, DeepSeek with a warning — so the advisor would
  // be told to dispatch sub-agents the CLI never defines. Refuse before spawn
  // instead. This is a backstop: the issue-run planner
  // (lib/issue_run_provider_agents.ts) normally reroutes or strips such a run
  // before it reaches here, but the retry loop switches `agentProvider` to
  // `agent_provider_fallback` after a model refusal and keeps `agents`, so this
  // guard can still refuse a fallback provider such as Codex, as well as any
  // caller that bypasses the planner.
  // `invocationRequest.agents` is present only when the run's flags
  // resolved some definition, and the check asks the provider's own argv rather
  // than a provider-id table.
  if (invocationRequest.agents && !args.includes("--agents")) {
    return {
      ok: false,
      error: new Error(
        `Refused to start the agent: ${provider.displayName} cannot carry ` +
          `the issue run's sub-agent definitions (--agents), so the advisor ` +
          `would be told to dispatch executors and reviewers the CLI never ` +
          `defines. Turn the definitions off (issue_executor_split: false, ` +
          `issue_reviewer_agents: false, issue_sub_agent_tier: "sonnet") or ` +
          `run the issue phase on the Claude provider. (Issue #4010)`,
      ),
    };
  }
  // Assigned once the finish clamp has settled the final prompt (below).
  let stdinPayload: string;

  let timeoutMs: number;
  const noOutputMs = noOutputTimeout > 0 ? noOutputTimeout * 1000 : 0;

  let timedOut = false;
  let timeoutReason: "hard-timeout" | "no-output" | "call-storm" | undefined;
  // Why the deadline check refused the last extension, when the answer was
  // "the supervisor's cap left no runway" rather than "the run stalled"
  // (Issue #424). Carried onto the result so the phase can report a
  // scheduled release instead of a per-issue timeout.
  let scheduledRelease: ScheduledReleaseReason | undefined;
  // Set when an extension grant was refused because the finish deadline left
  // no runway (Issue #4245). The session-clamp path sets the same flag from
  // `finishClamp` at return time; this covers a grant the ceiling stopped.
  let finishDeadlineReached = false;
  let hardWatchdog: TimerHandle | undefined;
  let silenceWatchdog: TimerHandle | undefined;
  let killBoundTimer: TimerHandle | undefined;
  // Descendant-tree snapshot (Issue #4382): what the child had spawned, so
  // the survivors of an external kill can be collected after the fact.
  let descendantSnapshotTimer: TimerHandle | undefined;
  let descendantTracker: DescendantTracker | undefined;
  // The spawn tag of this run (Issue #4815), hoisted so the catch reaps too.
  let agentSpawnTag: string | undefined;
  // Set when the host crosses its disk floor while the agent is running
  // (Issue #4360). The run then fails as infrastructure, not as a timeout.
  let hostDiskPark: string | undefined;
  let hostDiskPoll: TimerHandle | undefined;
  let guestMemoryPark: string | undefined;
  let guestMemoryPoll: TimerHandle | undefined;
  // The pre-started tag reaper, the floor's kill chain and its sweep (Issue #5638).
  let guestMemoryTagReaper: GuestMemoryTagReaper | undefined;
  let guestMemoryFloorKill: Promise<void> | undefined;
  let tagSweep: Promise<void> | undefined;
  let ghGuard: GhGuardShim | undefined;
  // The run's own GitHub credentials (Issue #5879), stopped in `finally` so
  // its tokens are revoked when the agent exits or is cancelled.
  let agentGhCredential:
    | {
      // The three files are absent for a GitHub-free launch (Issue #6566).
      readonly tokenFile?: string;
      readonly readTokenFile?: string;
      readonly rejectedMarkerFile?: string;
      stop(): Promise<void>;
    }
    | undefined;
  // Paths hidden from the agent by a verified credential mask (Issue #5879).
  // Empty when no mask is on.
  let agentCredentialMasks: string[] = [];
  // Roots hidden from the agent except its own token directory, so it cannot
  // read other concurrent runs' tokens (Issue #5879).
  let agentCredentialRootMasks: AgentCredentialRootMask[] = [];
  let providerInvocation: ProviderInvocation | undefined;
  let providerSessionId: string | undefined;
  let prePushHook: PrePushHook | undefined;
  // The provider's per-run settings file (Issue #5341), removed in `finally`.
  let runSettings: AgentRunSettings | undefined;
  let transcript: AgentTranscriptWriter | undefined;
  // The prompt file (Issue #4385): the prompt is written to disk and
  // streamed from there into the child's stdin — inspectable after the
  // fact, never an argv element.
  let promptFilePath: string | undefined;
  let stdinFeed: Promise<void> | undefined;
  // In-flight deadline check (Issue #4296). Tracked like `killPromise` so the
  // awaited tree probe — and any timer it re-arms — cannot outlive the call.
  let extensionWork: Promise<void> | undefined;
  // Set once the child has settled: a check still in flight then abandons its
  // decision rather than killing a process that has already exited.
  let runFinished = false;
  // Set the instant `child.status` resolves — i.e. the child has been REAPED
  // (Issue #471). The watchdogs stay armed through the bounded stream drain
  // that follows, so without this a late watchdog would signal a pid the
  // kernel is already free to have reused, and the kill would land on a
  // stranger's process tree.
  let childReaped = false;

  let tokenEconomizerMonitor:
    | ReturnType<typeof monitorTokenEconomizerRun>
    | undefined;
  try {
    if (tokenEconomizerLaunch) {
      try {
        tokenEconomizerMonitor = monitorTokenEconomizerRun(
          tokenEconomizerLaunch,
          options.tokenEconomizerNotify,
          logger,
        );
      } catch (error) {
        // Never fail the run on a monitor fault, but keep its redacted cause.
        logger?.warn(
          `token-economizer: plugin off, hook failure monitor could not start: ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
        tokenEconomizerLaunch = undefined;
        delete invocationRequest.pluginDir;
      }
    }
    // Sanitise the child environment (Issue #3203): clear it and pass an
    // explicit copy with the GitHub App private-key material dropped, so a
    // prompt-injected model running unrestricted bash cannot read the PEM.
    const sanitisedEnv = provider.buildChildEnv(options.parentEnv);
    // Scope the agent's own credential to this run (Issue #1423). The
    // write-repo allowlist's second layer — a token GitHub itself refuses to
    // use outside the run's scope (Issue #1391) — reached only the worker's
    // direct `gh` calls; the agent's went through the shim with the ambient,
    // installation-wide credential, leaving the component most exposed to
    // prompt injection with the argv check as its only backstop. A run with a
    // single target repository (the claimed issue's, or the one repository an
    // idle-task scan seeded its write allowlist with) and a configured GitHub
    // App gets its own single-repository token, capped to the permissions of
    // the run's role (the cap follows the phase) and refreshed in place
    // (Issue #5879), and launching fails closed if that token cannot be
    // minted. Every other run keeps the allowlist-scoped overlay onto the
    // SANITISED environment, never rebuilt from the worker's own.
    const appEnv: EnvLookup = options.env ?? processEnvLookup;
    const warnSink = (m: string) => (logger?.warn(m) ?? console.error(m));
    const credentialRoot = options.agentCredentialRoot ?? agentCredentialRoot();
    const unshareBinary = options.unshareBinary ?? "unshare";
    // Container providers are isolated even when no GitHub App is configured.
    if (runningInContainerImage(appEnv)) {
      try {
        providerInvocation = await prepareVerifiedProviderInvocation({
          provider,
          childEnv: sanitisedEnv,
          env: appEnv,
          workDir: options.workDir ?? appEnv("WORK_DIR") ?? "",
          cwd: cwd ?? Deno.cwd(),
          sessionId: sessionResumeForProvider(
            invocationRequest.sessionResumeState,
            provider.id,
          )?.sessionId,
          unshareBinary,
        });
        agentCredentialMasks = [...providerInvocation.masks];
        agentCredentialRootMasks = [providerInvocation.rootMask];
      } catch (error) {
        return {
          ok: false,
          error: new Error(
            `${PROVIDER_ISOLATION_FAILED_MARKER} ${
              redactSecrets(
                error instanceof Error ? error.message : String(error),
              )
            }`,
          ),
        };
      }
    }
    // Runs after provider isolation, which replaces the provider's home: Gemini's
    // MCP home links into that private home, never the real one (Issue #6017).
    // A provider that enforces denials through a settings file writes it here
    // (Issue #5341), and gets the run's MCP config path so Gemini can carry the
    // servers in that file (Issue #5343). Enforcement is a safety control, so it
    // fails closed: the MCP config is written best-effort (ensureAgentMcpConfig
    // logs `config not written` and the run goes on without servers, so the
    // path may be absent), but a settings file that cannot be written, or a
    // written MCP config the provider cannot read, refuses the spawn.
    if (provider.prepareRunSettings) {
      const prepared = await provider.prepareRunSettings({
        disallowedTools: invocationRequest.disallowedTools ?? [],
        childEnv: sanitisedEnv,
        ...(options.env ? { env: options.env } : {}),
        ...(invocationRequest.mcpConfigPath
          ? { mcpConfigPath: invocationRequest.mcpConfigPath }
          : {}),
      });
      if (!prepared.ok) {
        return {
          ok: false,
          error: new Error(
            `Refused to start the agent: ${provider.displayName} could not prepare its run settings: ${prepared.error.message}`,
          ),
        };
      }
      runSettings = prepared.value;
      for (const [name, value] of Object.entries(prepared.value.env)) {
        sanitisedEnv[name] = value;
      }
    }
    // On a `github_app_required` host every agent gets its own scoped token
    // pair or does not start (Issue #6566).
    const managed = isGitHubAppRequired(appEnv);
    const githubFree = managed && options.githubAccess === "none";
    const targetRepository = githubFree
      ? undefined
      : agentRunTargetRepository({ managed, repo });
    const credentialOutcome = await provisionAgentGhCredential({
      baseEnv: sanitisedEnv,
      repository: targetRepository,
      managed,
      ...(githubFree ? { githubAccess: "none" as const } : {}),
      phase,
      appConfig: {
        appId: appEnv("GITHUB_APP_ID"),
        installationId: appEnv("GITHUB_APP_INSTALLATION_ID"),
        privateKeyPath: appEnv("GITHUB_APP_PRIVATE_KEY_PATH"),
      },
      warn: warnSink,
      makeDir: () => makeAgentCredentialDir(credentialRoot),
    });
    if (credentialOutcome.kind === "failed") {
      return {
        ok: false,
        error: new Error(
          `Refused to start the agent: ${credentialOutcome.reason}`,
        ),
      };
    }
    if (
      credentialOutcome.kind === "provisioned" ||
      credentialOutcome.kind === "no-github"
    ) {
      agentGhCredential = credentialOutcome;
      // The one directory of the credential root this agent may see.
      const ownDir = credentialOutcome.kind === "provisioned"
        ? posix.dirname(credentialOutcome.tokenFile)
        : credentialOutcome.dir;
      // Hide the worker's broad credential paths from the agent (Issue #5879).
      // In a container the provider isolation above has already proved that
      // namespaces work, so a mask that cannot be verified refuses the run.
      // Elsewhere it warns and continues, as the entrypoint does.
      if (Deno.build.os === "linux") {
        const home = appEnv("HOME");
        const masks = agentCredentialMaskPaths({
          appKeyPath: appEnv("GITHUB_APP_PRIVATE_KEY_PATH"),
          workerGhConfigDir: appEnv("GH_CONFIG_DIR"),
          // The source the staged gh config is copied from (Issue #5879).
          credentialGhDir: home
            ? posix.dirname(mountedHostsPath(home))
            : undefined,
          home,
          keep: [cwd ?? Deno.cwd(), ownDir],
        });
        const rootMask = agentCredentialRootMask({
          root: credentialRoot,
          ownDir,
          keep: [cwd ?? Deno.cwd()],
        });
        const rootMasks = rootMask ? [rootMask] : [];
        const maskRefusal = (cause: string) =>
          new Error(
            `Refused to start the agent: [SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE] the worker's GitHub App key, its gh config and other runs' tokens could not be hidden from the agent. Cause: ${
              redactSecrets(cause)
            }.`,
          );
        const inContainer = runningInContainerImage(appEnv);
        if (inContainer && rootMask === null) {
          return {
            ok: false,
            error: maskRefusal(
              `the working directory is inside the credential root ${credentialRoot}`,
            ),
          };
        }
        const maskUnavailable = (cause: string) =>
          warnSink(
            `[SECURITY] [AGENT_CREDENTIAL_MASK_UNAVAILABLE] the agent runs without the credential mask, so it can read the worker's GitHub App key and gh config by path, and other runs' token directories are readable. Cause: ${
              redactSecrets(cause)
            }. User namespaces must be allowed for the worker (unshare --user --mount).`,
          );
        if (masks.length > 0 || rootMasks.length > 0) {
          const probe = await probeAgentCredentialMask(
            masks,
            resolveOwnUid(),
            unshareBinary,
            rootMasks,
          );
          if (probe.ok) {
            agentCredentialMasks.push(...masks);
            agentCredentialRootMasks.push(...rootMasks);
            logger?.info(
              `Agent credential mask: ${masks.length} path(s) and ${rootMasks.length} root(s) hidden from the agent (Issue #5879)`,
            );
          } else if (inContainer) {
            return { ok: false, error: maskRefusal(probe.reason) };
          } else {
            maskUnavailable(probe.reason);
          }
        }
      }
    }
    let baseEnv: Record<string, string>;
    // `withRunScopedGhToken` is for unmanaged hosts only (Issue #6566): a
    // managed run is "provisioned", "no-github" or was refused above, so no
    // agent there ever holds the worker's broader token.
    try {
      baseEnv = credentialOutcome.kind === "provisioned" ||
          credentialOutcome.kind === "no-github"
        ? credentialOutcome.env
        : await withRunScopedGhToken(sanitisedEnv);
    } catch (error) {
      if (!(error instanceof GitHubAppAuthRequiredError)) throw error;
      return {
        ok: false,
        error: new Error(`Refused to start the agent: ${error.message}`),
      };
    }
    // The agent's own git gets the worker's App-only rule (Issue #6566).
    if (managed) {
      try {
        baseEnv = await managedAgentGitEnv(baseEnv, cwd);
        baseEnv.GIT_SSH_COMMAND = SSH_REFUSED_COMMAND;
      } catch (error) {
        return {
          ok: false,
          error: new Error(
            `Refused to start the agent: ${
              redactSecrets(
                error instanceof Error ? error.message : String(error),
              )
            }`,
          ),
        };
      }
    }
    // Keep the agent's build artefacts off the persistent work volume
    // (Issue #2247). Where the runtime refuses to trim that volume, every
    // block a `cargo build` writes inside it is allocated on the host for
    // good — 20 GB an hour through a Rust-heavy cycle — so the target
    // directory is pointed at the container's own ephemeral layer, keyed by
    // the checkout this run works in. On a runtime that honours the trim, and
    // on a developer host, this adds nothing.
    Object.assign(baseEnv, buildCacheEnvForCheckout(cwd, { source: baseEnv }));
    // One spawn tag per agent run (Issue #4815). Every process the agent
    // starts inherits it, detached jobs included, so the leftover reaper can
    // find and terminate what outlives the agent. Set before the gh guard
    // shim and the pre-push hook copy baseEnv, so the child carries it.
    agentSpawnTag = newAgentSpawnTag();
    baseEnv[AGENT_SPAWN_TAG_ENV] = agentSpawnTag;
    // The TokenEconomizer plugin's allow-listed environment (Issue #4956),
    // overlaid before the gh guard shim and the pre-push hook copy baseEnv, so
    // both carry it to the agent. The plugin's own hooks and model calls are
    // child processes of this agent: they inherit the same clear-env child
    // environment and sit in the same descendant tree the timeout watchdogs
    // and kill path track (Issue #4382).
    if (tokenEconomizerLaunch) {
      overlayTokenEconomizerEnv(baseEnv, tokenEconomizerLaunch);
    }
    // Interpose the `gh` guard on the child's PATH (Issue #3643): the agent
    // holds GH_TOKEN and runs unrestricted bash, so without this its own `gh`
    // writes bypass the write-repo allowlist and the reserved-label guard the
    // worker enforces at `runGhCommandRaw`.
    // Fail closed (Issue #3869): while the write-repo allowlist is active an
    // uninstallable shim aborts the phase rather than silently downgrading to
    // the raw environment, which would run the agent with no egress
    // containment at all.
    const shimOutcome = await prepareGhGuardShim(
      baseEnv,
      warnSink,
      options.env,
      agentGhCredential?.tokenFile,
      agentGhCredential?.readTokenFile,
      agentGhCredential?.rejectedMarkerFile,
      targetRepository,
    );
    if (shimOutcome.status === "blocked") {
      return {
        ok: false,
        error: new Error(
          `Refused to start the agent: the gh guard shim could not be ` +
            `installed (${shimOutcome.reason}), so the agent's own gh calls ` +
            `would bypass the write-repo allowlist and the reserved-label ` +
            `guard. Set ${UNGUARDED_AGENT_GH_ENV}=1 to permit a degraded, ` +
            `unguarded run.`,
        ),
      };
    }
    ghGuard = shimOutcome.status === "installed" ? shimOutcome.shim : undefined;

    // Agent self-pushes bypassed the worker's pre-flight chokepoint (Issue
    // #3394): install a per-run git pre-push hook, active only for the agent's
    // env. Fail closed, like the shim. The repo CI's cargo checks are scanned
    // here and bound to this checkout in the hook spec. A dependency checkout
    // resolves its own checks through the trusted worker modules after the
    // existing manifest authorisation, without widening credentials.
    const agentCiCargo = await scanAgentCiCargoChecks(
      cwd,
      (m) => (logger?.warn(m) ?? console.warn(m)),
    );
    const hookOutcome = await installPrePushHook({
      cwd: cwd ?? Deno.cwd(),
      repository: repo,
      preFlightByRepo: agentPreFlightCommandsByRepo(),
      baseEnv: ghGuard?.env ?? baseEnv,
      preFlightCommands: options.preFlightCommands ??
        agentPreFlightCommands(repo),
      ...(agentCiCargo === undefined ? {} : { ciCargo: agentCiCargo }),
      ...(options.ciCargoCompareRef === undefined
        ? {}
        : { compareRef: options.ciCargoCompareRef }),
    });
    if (!hookOutcome.ok) {
      return {
        ok: false,
        error: new Error(
          `Refused to start the agent: the pre-push gate hook could not be ` +
            `installed (${hookOutcome.error.message}), so the agent's own git ` +
            `pushes would bypass the pre-flight and changed-files checks ` +
            `(Issue #3394).`,
        ),
      };
    }
    prePushHook = hookOutcome.value;

    if (promptViaStdin) {
      promptFilePath = await Deno.makeTempFile({
        prefix: "vibe-agent-prompt-",
        suffix: ".md",
      });
    }
    // Setup can consume the remaining runway. Refresh only after every
    // awaited preparation step, then render the invocation from that budget.
    finishClamp = timeline
      ? clampTimeoutToFinishDeadline({
        requestedTimeoutSeconds: timeoutSeconds,
        killAfterSeconds,
        nowMs: clock.now(),
        timeline,
      })
      : undefined;
    sessionTimeoutSeconds = finishClamp?.timeoutSeconds ?? timeoutSeconds;
    timeoutMs = sessionTimeoutSeconds * 1000;
    if (finishClamp?.belowFloor) return finishRefusal();
    userPrompt = finishClamp
      ? appendFinishDeadlinePrompt(prompt, finishClamp)
      : prompt;
    invocationRequest.prompt = userPrompt;
    args = [
      ...provider.buildInvocation({ ...invocationRequest, promptViaStdin }),
      ...(runSettings?.args ?? []),
    ];
    stdinPayload = promptViaStdin
      ? (provider.stdinBody?.(invocationRequest) ?? userPrompt)
      : userPrompt;

    // Issue #324: run the agent at a lower scheduler priority.
    //
    // On 2026-08-22 two agents each wrote an unbounded bash busy-wait — one
    // with no `sleep` at all — and pinned the container. The worker's own
    // watchdogs then fired 1350 s and 2737 s late, `vminitd` stopped
    // answering, and the cycle had to be killed by hand. The guards were not
    // wrong; they were starved by the thing they were guarding.
    //
    // `quality.sh` already nices itself for precisely this reason, and the
    // Containerfile names the hazard outright ("kill-on-unresponsive monitors
    // exist in this ecosystem: vminitd's vsock health checks"). The agent —
    // and every shell it spawns, since priority is inherited — is the other
    // way the container gets saturated, and it was not covered.
    //
    // `nice` is a priority, not a quota: the agent still gets every idle
    // core and only yields under contention, so a healthy run is unaffected.
    // It `execvp`s, so the child PID is still the agent's and the existing
    // process-tree kill is unchanged. Where `nice` is absent the prefix is
    // empty and behaviour is exactly as before.
    const agentNice = resolveAgentNiceness();
    const niceBinary = agentNice === undefined
      ? undefined
      : resolveNiceBinary();
    const wrapped = agentNice !== undefined && niceBinary !== undefined;
    // The binary this invocation runs (Issue #959). An explicit path is
    // spawned verbatim; without one the provider's name goes to the OS and
    // is resolved on `PATH`, which is the production path and is unchanged.
    // Either way `nice` wraps the same binary, because it `execvp`s its
    // argument and the child PID stays the agent's.
    const agentBinary = options.agentBinaryPath ?? provider.binary;
    const spawnBinary = wrapped ? niceBinary! : agentBinary;
    const spawnArgs = wrapped
      ? ["-n", String(agentNice), agentBinary, ...args]
      : args;
    // With the credential mask on, every step of the wrapper `exec`s, so the
    // child PID is still the agent's and the existing kill and reaper paths are
    // unchanged (Issue #5879).
    const launch = agentCredentialMasks.length > 0 ||
        agentCredentialRootMasks.length > 0
      ? maskedAgentSpawn(
        spawnBinary,
        spawnArgs,
        agentCredentialMasks,
        unshareBinary,
        agentCredentialRootMasks,
      )
      : { binary: spawnBinary, args: spawnArgs };

    const finishClampNote = finishClamp?.clamped
      ? ` (clamped to finish deadline ${finishClamp.finishIso})`
      : "";
    logger?.info(
      // Name the provider that is about to run (Issue #4109) so a Quorum
      // run's interleaved log lines attribute to the agent that produced them.
      `Running ${provider.displayName} with ${sessionTimeoutSeconds}s timeout (${killAfterSeconds}s grace period)` +
        (args.includes("--max-turns")
          ? ` claude_timeout=${sessionTimeoutSeconds} claude_max_turns=${
            args[args.indexOf("--max-turns") + 1]
          }${finishClampNote}`
          : finishClampNote
          ? ` claude_timeout=${sessionTimeoutSeconds}${finishClampNote}`
          : "") +
        (noOutputMs > 0 ? `, no-output watchdog ${noOutputTimeout}s` : "") +
        "...",
    );

    // Log prompt SHA and cache status for monitoring (Issue #1273)
    if (options.promptSha) {
      const shaPrefix = options.promptSha.slice(0, 12);
      const cacheStatus = options.promptCacheHit === true
        ? "hit"
        : options.promptCacheHit === false
        ? "miss"
        : "unknown";
      logger?.info(
        `Prompt SHA: ${shaPrefix}... (cache ${cacheStatus}) repo=${
          repo ?? "unknown"
        }`,
      );
    }

    // Spawn so we have a PID for the watchdog. Previous AbortController-based
    // approach only delivered SIGTERM to the immediate child; when claude was
    // wedged on a hung descendant (e.g. a `tail -f` whose writer had died) it
    // ignored the signal because it was blocked on wait(). The watchdog kills
    // descendants first to free claude from wait(), then claude itself,
    // escalating to SIGKILL after the grace period.
    // Wall-clock start for per-run stats (Issue #2647). Measured around the
    // whole subprocess lifetime; used as the duration fallback when the CLI
    // result line does not report its own `duration_ms`.
    if (promptViaStdin && promptFilePath) {
      // Finalise the already allocated file without an await between the
      // refreshed budget and spawn. It remains inspectable for the run.
      Deno.writeTextFileSync(promptFilePath, stdinPayload);
      logger?.info(
        `Prompt file: ${promptFilePath} (${
          new TextEncoder().encode(stdinPayload).length
        } bytes, streamed to the agent's stdin)`,
      );
    }
    const startMs = clock.now();
    // Even synchronous prompt I/O can consume time. Refuse if it crossed the
    // admission floor; the absolute deadline below also bounds shorter delays.
    if (timeline) {
      const spawnClamp = clampTimeoutToFinishDeadline({
        requestedTimeoutSeconds: timeoutSeconds,
        killAfterSeconds,
        nowMs: startMs,
        timeline,
      });
      finishClamp = spawnClamp;
      sessionTimeoutSeconds = spawnClamp.timeoutSeconds;
      timeoutMs = sessionTimeoutSeconds * 1000;
      if (spawnClamp.belowFloor) return finishRefusal();
    }
    // The spawn backstop, reused by the tag reaper so both end together (Issue #5638).
    const agentBackstopMs = agentSpawnBackstopMs(
      sessionTimeoutSeconds,
      killAfterSeconds,
      options.progressExtension === undefined ? undefined : {
        enabled: options.progressExtension.policy.enabled === true,
        ceilingMs: options.progressExtension.ceilingMs,
      },
      clock.now(),
    );
    await providerInvocation?.started();
    const child = spawnCommandWithTimeout(launch.binary, {
      args: launch.args,
      cwd,
      clearEnv: true,
      env: prePushHook.env,
      stdout: "piped",
      stderr: "piped",
      stdin: promptViaStdin ? "piped" : "null",
      // Backstop past the latest deadline the watchdog can reach. The
      // watchdog still kills the tree at its deadline; this signal fires only
      // if that child is still alive.
      timeoutMs: agentBackstopMs,
    });
    const childPid = child.pid;
    // Set the instant the agent is reaped (Issue #5638): the guest memory
    // floor reads it after its tree kill returns.
    let childExited = false;
    void child.status.then(() => {
      childExited = true;
    }, () => {
      childExited = true;
    });
    if (promptViaStdin && promptFilePath) {
      // Stream the file into stdin and close it at EOF (pipeTo closes the
      // writable). A child that exits before reading — an auth failure —
      // breaks the pipe; that is its problem, not the runner's.
      const promptFile = await Deno.open(promptFilePath, { read: true });
      stdinFeed = promptFile.readable.pipeTo(child.stdin).catch(() => {
        // EPIPE / early exit: the child's exit status tells the story.
      });
    }
    // Fingerprint the child while it is provably ours (Issue #501). All
    // PID-based signals are checked against this: a reaped and reused PID
    // belongs to a stranger. A failed capture stays null and refuses those
    // signals. The guest memory floor's handle SIGKILL (Issue #5638) is the
    // exception, even with a null fingerprint: Deno refuses to signal a
    // reaped ChildProcess handle, so it cannot reach a reused PID.
    const childIdentity = await captureProcessIdentity(childPid);
    if (childIdentity === null) {
      logger?.warn(
        `Could not fingerprint agent PID ${childPid} — a watchdog kill will ` +
          `refuse to signal it rather than risk a reused pid (Issue #501).`,
      );
    }

    const activeRun: ActiveAgentRun = {
      pid: childPid,
      label: `${phase ?? "agent"}${repo ? ` ${repo}` : ""}`,
      killAfterSeconds,
      logger,
      identity: childIdentity,
      // Issue #2720: a handler abandonment terminates only its own runs.
      owner: currentAgentRunOwner()?.id,
    };
    activeAgentRuns.set(childPid, activeRun);

    // Remember the child's descendants while it lives (Issue #4382). After
    // an external SIGKILL the kernel has re-parented them, so they can only
    // be found from a snapshot taken beforehand. Interval-driven for the
    // long silent tool calls (a whole-tree `deno test`), and topped up on
    // stdout activity so a shell spawned between ticks is seen soon after.
    const snapshotIntervalMs = options.descendantSnapshotIntervalMs ??
      DEFAULT_DESCENDANT_SNAPSHOT_INTERVAL_MS;
    let lastSnapshotRequestMs = 0;
    // Pre-kill evidence (Issue #4384): the post-kill table only shows the
    // survivors, so while the run is alive each tick probes the memory
    // pressure and, when it reads high, logs the top processes — the
    // eventual victim included — at most once per window.
    // The in-guest guard (Issue #5529) rides the same tick but is not held
    // back by that window: a reading below its floor SIGKILLs the largest
    // process in this run's tree at once, and the kill is logged. It is the
    // one action the watch takes; the warning above stays evidence only. The
    // signal is identity-gated: the victim must still be the process chosen
    // and still have a live parent chain to the agent, or it is left alone.
    let lastMemoryWarnMs = 0;
    let memoryWatchInFlight = false;
    const memoryWatchMinIntervalMs = options.memoryWatchMinIntervalMs ??
      DEFAULT_MEMORY_WATCH_MIN_INTERVAL_MS;
    const memoryWatch = async () => {
      if (memoryWatchInFlight || runFinished) return;
      memoryWatchInFlight = true;
      try {
        const reading = await readMemoryPressureAtKill(
          options.probeMemoryPressure,
        );
        const now = clock.now();
        // The guard's absolute floor is checked on its own, not behind the
        // telemetry level: on a small guest the probe can still read "ok"
        // (over 10% available) once less than 256 MiB is left (PR #5611
        // review). The pressure warning keeps its own level and window.
        const critical = isBelowMemoryGuardFloor(reading);
        const warnDue = reading.level === "high" &&
          now - lastMemoryWarnMs >= memoryWatchMinIntervalMs;
        if (!critical && !warnDue) return;
        if (warnDue) lastMemoryWarnMs = now;
        let psText: string;
        try {
          psText = await (options.memoryWatchRunPs ?? defaultRunPs)();
        } catch (err) {
          // Fail loud below the floor (CODING-STANDARDS.md "Never Fail
          // Silently"): a `ps` that fails or times out while the guest is
          // thrashing would otherwise leave the guard silent, and the log
          // could not tell "could not act" from "never reached".
          if (critical) {
            logger?.warn(
              `${MEMORY_GUARD_COULD_NOT} read the process table: ${
                err instanceof Error ? err.message : String(err)
              } (Issue #5529)`,
            );
          }
          return;
        }
        const rows = parseProcessTable(psText);
        const knownDescendants = descendantTracker?.snapshot() ?? [];
        if (critical) {
          const victim = selectMemoryGuardVictim({
            reading,
            rows,
            agentPid: childPid,
          });
          if (victim !== undefined) {
            try {
              const outcome = await killMemoryGuardVictim(
                { victim, agentPid: childPid, agentIdentity: childIdentity },
                {
                  runPs: options.memoryWatchRunPs ?? defaultRunPs,
                  kill: options.memoryGuardKill ?? defaultMemoryGuardKill,
                  ...(options.memoryGuardReadStartTime
                    ? { readStartTime: options.memoryGuardReadStartTime }
                    : {}),
                },
              );
              if (outcome.killed) {
                logger?.warn(formatMemoryGuardKill({
                  reading,
                  victim,
                  floorBytes: memoryGuardFloorBytes(reading.totalBytes ?? 0),
                }));
              } else {
                // Unproven means no signal (CODING-STANDARDS.md).
                logger?.warn(
                  `${MEMORY_GUARD_LEFT_ALONE}${victim.pid} alone: ` +
                    `${outcome.reason}, so it is not provably this agent ` +
                    `run's process (Issue #5529)`,
                );
              }
            } catch (err) {
              // Fail loud: a guard that cannot kill must say so in the log.
              logger?.warn(
                `${MEMORY_GUARD_COULD_NOT} kill pid=${victim.pid}: ${
                  err instanceof Error ? err.message : String(err)
                } (Issue #5529)`,
              );
            }
          }
        }
        if (warnDue) {
          const cgroup = await describeCgroupMemory((path) =>
            Deno.readTextFile(path)
          );
          logger?.warn(formatMemoryPressureWarning({
            reading,
            rows,
            agentPid: childPid,
            knownDescendants,
            ...(cgroup !== undefined ? { cgroup } : {}),
          }));
        }
      } catch {
        // The guard's SIGKILL is the only action, and its failure or
        // refusal is logged where it happens above. Anything else that
        // throws here is evidence lost, never a reason to disturb the run.
      } finally {
        memoryWatchInFlight = false;
      }
    };
    const requestDescendantSnapshot = () => {
      if (!descendantTracker || runFinished) return;
      lastSnapshotRequestMs = clock.now();
      void descendantTracker.refresh();
      void memoryWatch();
    };
    if (snapshotIntervalMs > 0) {
      descendantTracker = new DescendantTracker(
        childPid,
        options.orphanCollectorDeps,
      );
      descendantSnapshotTimer = clock.setInterval(
        requestDescendantSnapshot,
        snapshotIntervalMs,
      );
    }

    // The watchdog kill is fire-and-forget from the timer callback's point of
    // view but we track the promise so the caller can await full cleanup
    // (descendant kills, SIGTERM→SIGKILL escalation) before returning.
    // Without this, kill timers from terminateDescendants/terminateProcessTree
    // leak past the test boundary and Deno's leak detector flags them.
    let killPromise: Promise<void> | undefined;

    // Bounded post-kill wait (Issue #4254): once a watchdog kill fires, the
    // child gets a hard cap to settle before the runner abandons the wait —
    // host-25 spent 1 h 40 m and 8 h 37 m blocked here when an orphan
    // survived the tree kill and held the stdout pipe open.
    let killFiredMs = 0;
    let watchdogLateSeconds: number | undefined;
    // Why the call-storm guard stopped the run, when it did (Issue #2230).
    let stallReason: string | undefined;
    let killBoundResolve: ((v: "kill-bound") => void) | undefined;
    const killBound = new Promise<"kill-bound">((resolve) => {
      killBoundResolve = resolve;
    });
    const killBoundMs = options.killCompletionCapSeconds !== undefined
      ? options.killCompletionCapSeconds * 1000
      : killCompletionCapMs(killAfterSeconds);

    // Issue #325: how long to keep draining the streams after the child's
    // status has settled. Short by design — at this point the process is gone
    // and anything still holding the pipe is a survivor we are not going to
    // outlast. Armed only when the drain is actually reached, so a normal run
    // never creates the timer.
    const streamDrainMs = options.streamDrainCapSeconds !== undefined
      ? options.streamDrainCapSeconds * 1000
      : 5_000;
    let streamDrainTimer: TimerHandle | undefined;
    const streamDrainBound = new Promise<void>((resolve) => {
      streamDrainTimer = clock.setTimeout(resolve, streamDrainMs);
    });

    const fireKill = (
      reason: "hard-timeout" | "no-output" | "call-storm",
      message: string,
    ) => {
      if (timedOut) return; // already firing — don't double-kill
      // The child has already been reaped (Issue #471): there is nothing left
      // to kill, and the pid may since have been reused by an unrelated
      // process. Signalling it would take that stranger's process group down —
      // on CI, the runner's, reported as "the runner has received a shutdown
      // signal". The run is already settling on the child's real status, so a
      // watchdog waking here has nothing left to decide.
      if (childReaped) {
        logger?.debug?.(
          `Watchdog (${reason}) woke after PID ${childPid} was reaped — ` +
            `no signal sent; the run is settling on the child's own status.`,
        );
        return;
      }
      timedOut = true;
      timeoutReason = reason;
      killFiredMs = clock.now();
      // Issue #5118: a kill that is a scheduled release is not an error.
      const isScheduledRelease = reason === "hard-timeout" &&
        (scheduledRelease !== undefined || finishClamp?.clamped === true);
      if (isScheduledRelease) logger?.info(message);
      else logger?.error(message);
      killPromise = killClaudeProcessTree(
        childPid,
        killAfterSeconds,
        logger,
        childIdentity,
      )
        .catch((err) => {
          logger?.error(
            `Watchdog kill failed for PID ${childPid}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      killBoundTimer = clock.setTimeout(
        () => killBoundResolve?.("kill-bound"),
        killBoundMs,
      );
    };

    // While the agent runs, a build it started can fill the host. Stop the
    // tree when the reading crosses the floor and fail the run as a host
    // fault, not as a timeout (Issue #4360).
    if (cwd && inFlightHostDiskGateEnabled()) {
      hostDiskPoll = clock.setInterval(() => {
        if (runFinished || hostDiskPark) return;
        void parkRunningBuild().then((reason) => {
          if (!reason || runFinished || hostDiskPark) return;
          hostDiskPark = reason;
          // A protective stop, not a worker error (Issue #5077).
          logger?.warn(reason);
          void killClaudeProcessTree(
            childPid,
            killAfterSeconds,
            logger,
            childIdentity,
          ).catch((err) => {
            logger?.error(
              `Host-disk kill failed for PID ${childPid}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
        });
      }, options.hostDiskPollMs ?? 30_000);
    }

    // Stop the agent before the guest runs out of memory (Issue #4815).
    const guestMemoryPollMs = options.guestMemoryPollMs ??
      (guestMemoryFloorArmed() ? GUEST_MEMORY_POLL_MS : 0);
    if (guestMemoryPollMs > 0) {
      const memoryWatch = new GuestMemoryFloorWatch();
      let memoryReadInFlight = false;
      if (agentSpawnTag !== undefined) {
        try {
          guestMemoryTagReaper = (options.startGuestMemoryTagReaper ??
            startGuestMemoryTagReaper)(agentSpawnTag, {
              spawnTimeoutMs: agentBackstopMs,
            });
        } catch (err) {
          // The tree kill and the handle kill still stop the agent without it.
          logger?.warn(
            `Guest-memory tag reaper did not start for PID ${childPid}: ${
              err instanceof Error ? err.message : String(err)
            } (Issue #5638)`,
          );
        }
      }
      guestMemoryPoll = clock.setInterval(() => {
        if (
          runFinished || guestMemoryPark || hostDiskPark || memoryReadInFlight
        ) return;
        memoryReadInFlight = true;
        void readMemoryPressureAtKill(options.probeMemoryPressure).then(
          (reading) => {
            memoryReadInFlight = false;
            const reason = memoryWatch.observe(reading);
            if (
              !reason || runFinished || guestMemoryPark || hostDiskPark
            ) return;
            guestMemoryPark = reason;
            logger?.warn(reason);
            // Awaited on every exit path, so the sweep runs before the reaper closes (Issue #5638).
            // No grace at the floor (Issue #5634): a TERM grace lets the tree keep its memory while each wait-loop probe spawns on a starving guest.
            guestMemoryFloorKill = (options.killProcessTree ??
              killClaudeProcessTree)(
                childPid,
                0,
                logger,
                childIdentity,
              ).catch((err) => {
                logger?.error(
                  `${GUEST_MEMORY_KILL_FAILED} ${childPid}: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              }).finally(() => {
                // The tree kill spawns cat/ps/kill, which time out on a full guest; the handle needs no spawn and cannot reach a reused pid.
                if (childExited) return;
                try {
                  child.kill("SIGKILL");
                  logger?.warn(
                    `${GUEST_MEMORY_HANDLE_KILL} ${childPid}: the process-tree kill returned and the agent had not exited (Issue #5638)`,
                  );
                } catch (err) {
                  // Deno throws a TypeError once the child has been reaped.
                  if (
                    err instanceof TypeError &&
                    /already terminated/.test(err.message)
                  ) return;
                  logger?.error(
                    `${GUEST_MEMORY_KILL_FAILED} ${childPid}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                }
              });
            // The sweep forks nothing, so it starts beside the tree kill, not after it: each of the tree kill's spawns can wait 10 s on a full guest (Issue #5647).
            if (guestMemoryTagReaper) {
              tagSweep = guestMemoryTagReaper.sweep().then(
                (signalled) => {
                  logger?.warn(
                    `${GUEST_MEMORY_TAG_SWEEP} ${signalled} signalled for PID ${childPid} (Issue #5638)`,
                  );
                },
                (err) => {
                  logger?.error(
                    `${GUEST_MEMORY_KILL_FAILED} ${childPid}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                },
              );
            }
          },
        );
      }, guestMemoryPollMs);
    }

    // Periodic progress lines (Issue #4169): the same stream the silence
    // watchdog reads, folded into one compact line per interval so a long
    // agent phase is no longer a black box in the worker log. Chunk-driven,
    // no timers; the streaming decoder keeps multi-byte characters whole
    // across chunk boundaries.
    // Constructed unconditionally (Issue #4293): the activity signal must
    // exist for logger-less callers too. Without a logger the log sink is
    // a no-op, so nothing is emitted — existing log output is unchanged
    // when a logger IS supplied. Built before the watchdog (Issue #4296),
    // which reads its snapshot when the deadline expires.
    const progress = new AgentProgressTracker({
      phase: phase ?? "agent",
      log: logger ? (message) => logger.info(message) : () => undefined,
      // The same clock the deadline runs on (Issue #1170 follow-up): the
      // policy compares `nowMs` against this tracker's `lastChunkAtMs` and
      // `lastToolCallAtMs`, so a run on an injected clock whose tracker still
      // read `Date.now()` would compare two unrelated epochs.
      now: () => clock.now(),
      ...(options.progressIntervalMs !== undefined
        ? { intervalMs: options.progressIntervalMs }
        : {}),
    });
    // Issue #2720: the handler watchdog reads this to see the agent working.
    activeRun.activity = () => progress.snapshot();
    const progressDecoder = new TextDecoder();

    // The hard deadline, epoch-ms (Issue #4296). Without the opt-in it is
    // `startMs + timeoutMs` for the whole run and every figure below reduces
    // to what it was; with it, each granted extension moves it forward.
    let deadlineMs = Math.min(
      startMs + timeoutMs,
      timeline
        ? timeline.finishMs -
          finishSessionReserveSeconds(killAfterSeconds) * 1000
        : Infinity,
    );
    let extensionsGranted = 0;
    let extensionInFlight = false;
    const extension = options.progressExtension;
    // The most recent interim working-tree sample (Issue #4295), carried
    // into the next deadline decision so a check landing moments before the
    // deadline cannot shrink the observed window to nothing.
    let lastTreeSample:
      | { outcome: TreeProgressState; atMs: number }
      | undefined;
    // When the checkout last actually moved (Issue #2230), seeded with the
    // run start so a young run has not yet stood still for a whole window.
    // The call-storm guard reads it, so a run that edits a file every few
    // minutes can never be mistaken for one that only polls.
    let lastTreeAdvancedMs = startMs;
    // Consecutive interim checks that read as a storm (Issue #2230). One
    // window is a warning, not a verdict: a read-heavy investigation can
    // genuinely make dozens of calls in five minutes before its first edit,
    // so the run is stopped only when the next check agrees.
    let callStormStreak = 0;
    // The same for external work (Issue #508): a descendant process burning
    // CPU is progress even when the checkout never moves, and an interim
    // reading is carried into the next deadline decision for one interval.
    let lastExternalSample:
      | { outcome: ExternalProgressState; atMs: number }
      | undefined;
    // Whether the agent has already been handed a wind-down notice, so the
    // log says it once while the notice itself is refreshed on every check.
    let windDownLogged = false;
    // The same, for the wider band where the notice only refuses the quality
    // gate (Issue #1138). Latched separately so a refusal at 1000s of runway
    // cannot swallow the wind-down line an operator greps for later.
    let gateRefusalLogged = false;

    // Extension telemetry (Issue #4298) is produced only when the feature is
    // genuinely active: no opt-in, or a policy present but disabled, means no
    // telemetry and every operator-facing message keeps its legacy wording.
    const telemetryActive = extension?.policy.enabled === true;
    // The policy's own reason for refusing the last extension, recorded so
    // the kill log and the issue comment can name the stalled signal.
    let lastRefusalReason: string | undefined;
    // The snapshot taken when the watchdog killed, kept for the result.
    let killTelemetry: ExtensionTelemetry | undefined;

    /** Snapshot what the deadline has done to this run so far. */
    const snapshotExtensions = (
      nowMs: number,
    ): ExtensionTelemetry | undefined =>
      telemetryActive
        ? buildExtensionTelemetry({
          baseTimeoutSeconds: sessionTimeoutSeconds,
          startMs,
          deadlineMs,
          nowMs,
          granted: extensionsGranted,
          ...(lastRefusalReason ? { refusalReason: lastRefusalReason } : {}),
        })
        : undefined;

    const fireHardTimeout = (trigger: "timer" | "wall-clock") => {
      // Late-fire visibility (Issue #4254): a starved VM delays Deno
      // timers — host-25 saw this watchdog fire 487 s and 3470 s late.
      const firedAfterSeconds = Math.round((clock.now() - startMs) / 1000);
      // Measured against the deadline actually armed (Issue #4296), which is
      // the configured budget until an extension moves it.
      const budgetSeconds = Math.round((deadlineMs - startMs) / 1000);
      const late = Math.max(0, firedAfterSeconds - budgetSeconds);
      watchdogLateSeconds = late;
      // Say what actually happened (Issue #4298): an extended run reports its
      // true elapsed and extension history, not the budget it started with.
      killTelemetry = snapshotExtensions(clock.now());
      fireKill(
        "hard-timeout",
        buildTimeoutKillMessage({
          pid: childPid,
          budgetSeconds,
          ...(killTelemetry ? { extensions: killTelemetry } : {}),
        }) +
          (late > 0 || trigger === "wall-clock"
            ? ` (fired at +${firedAfterSeconds}s via ${trigger} — ${late}s late)`
            : ""),
      );
    };

    /**
     * Stop a run that is polling rather than working (Issue #2230).
     *
     * GRQ-23 spent an hour and ~700 billed turns on `echo w252` while a
     * background test run finished. Neither existing watchdog could see it:
     * the silence watchdog had output every second, and the progress
     * extension only declines to extend, which changes nothing until the
     * deadline arrives. This kill lands at the interim check instead, so the
     * remaining budget goes back to the fleet and the WIP-preservation path
     * keeps whatever the agent had committed.
     *
     * @param reason - The guard's own reason, naming the loop.
     * @param nowMs - When the check that decided this ran.
     */
    const fireCallStorm = (reason: string, nowMs: number) => {
      // Its own field, not the extension telemetry's `refusalReason`: no
      // extension was refused here, and saying one was would report something
      // that did not happen.
      stallReason = reason;
      killTelemetry = snapshotExtensions(nowMs);
      const elapsedSeconds = Math.round((nowMs - startMs) / 1000);
      logger?.info(
        `[call-storm] stopping the agent after ${elapsedSeconds}s: ${reason}`,
      );
      fireKill(
        "call-storm",
        `Watchdog: stopping PID ${childPid} after ${elapsedSeconds}s — ` +
          `${reason}. A polling loop advances nothing: one bounded ` +
          `foreground command is the way to wait.`,
      );
    };

    /**
     * Arm the hard watchdog for the next wake.
     *
     * That is the deadline, or the configured check interval when one is set
     * and lands sooner (Issue #4295). Any pending timer is cleared first, so
     * a re-arm from the wall-clock backstop cannot leave two running.
     */
    const armHardWatchdog = () => {
      if (hardWatchdog) clock.clearTimeout(hardWatchdog);
      const delay = extension
        ? nextProgressCheckDelayMs(clock.now(), deadlineMs, extension.policy)
        : Math.max(0, deadlineMs - clock.now());
      hardWatchdog = clock.setTimeout(() => onWatchdogWake("timer"), delay);
    };

    /**
     * Ask the external-work probe about this agent's own process tree
     * (Issue #508).
     *
     * Never throws: a probe fault is read as `unknown`, which is not evidence
     * of progress and so can never earn an extension. Returns `undefined`
     * when no probe is wired, which is how every caller before #508 keeps the
     * tree-only decision it always had.
     */
    const probeExternal = async (
      opts: ProgressExtensionOptions,
      kind: "interim" | "deadline",
    ): Promise<ExternalProgressState | undefined> => {
      if (!opts.externalProbe) return undefined;
      try {
        return await opts.externalProbe(childPid);
      } catch (err) {
        logger?.warn(
          `[progress-extension] ${kind} external-progress probe failed: ${
            err instanceof Error ? err.message : String(err)
          } — treating as unknown`,
        );
        return "unknown";
      }
    };

    /**
     * Hand the agent its remaining budget once the runway can no longer cover
     * something it might start (Issues #508, #1138).
     *
     * Two bands, one file. Inside the wind-down window the notice orders the
     * agent to stop waiting and push; above it, while the runway is still
     * short of what the quality gate needs, it refuses the gate and says the
     * run continues. Each band logs once, on its own latch.
     *
     * The agent cannot be interrupted mid-session, so the notice is written
     * where it can read it between polls of a long-running job, and refreshed
     * on every later check. A sink that throws is logged and ignored —
     * telling the agent about its budget must never decide whether the run
     * lives.
     */
    const maybeWindDown = async (
      opts: ProgressExtensionOptions,
      nowMs: number,
    ): Promise<void> => {
      if (!opts.onWindDown || opts.ceilingMs === undefined) return;
      const remainingSeconds = Math.max(
        0,
        Math.round((opts.ceilingMs - nowMs) / 1000),
      );
      // Wider than the wind-down window itself (Issue #1138): the quality
      // gate needs more runway than the window is, so an agent with 1000s
      // left has to be told the gate no longer fits even though it is not
      // winding down.
      if (
        !shouldWriteRunBudgetNotice(
          remainingSeconds,
          opts.windDownSeconds,
          opts.typicalGateSeconds,
        )
      ) return;
      const notice = {
        remainingSeconds,
        elapsedSeconds: Math.round((nowMs - startMs) / 1000),
        extensionsGranted,
        ...(opts.windDownSeconds === undefined
          ? {}
          : { windDownSeconds: opts.windDownSeconds }),
        ...(opts.typicalGateSeconds === undefined
          ? {}
          : { typicalGateSeconds: opts.typicalGateSeconds }),
      };
      try {
        await opts.onWindDown(notice);
      } catch (err) {
        logger?.warn(
          `[progress-extension] wind-down notice could not be delivered: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
      // Two signals, two latches (Issue #1138). The file is written over a
      // wider band than the wind-down window, so the gate refusal must not
      // consume the latch the genuine wind-down needs — an operator grepping
      // for "wind-down notice written" would otherwise never see the run that
      // actually wound down.
      if (shouldWindDown(remainingSeconds, opts.windDownSeconds)) {
        if (windDownLogged) return;
        windDownLogged = true;
        logger?.info(
          `[progress-extension] wind-down notice written: ` +
            `${remainingSeconds}s of runway left before the run hard cap, so ` +
            `the agent can stop waiting and preserve its work in progress`,
        );
        return;
      }
      if (gateRefusalLogged) return;
      gateRefusalLogged = true;
      logger?.info(
        `[progress-extension] run-budget notice written: ` +
          `${remainingSeconds}s of runway left — too little for the full ` +
          `quality gate, so the agent is told to skip it and record the skip ` +
          `(Issue #1138). The run itself continues.`,
      );
    };

    /**
     * Ask the call-storm guard about this check (Issue #2230).
     *
     * Pure apart from reading the tracker: the tool calls come from the
     * sliding window `agent_progress.ts` keeps, the tree evidence from the
     * probe this check just ran, and the decision itself lives in
     * `call_storm.ts`. Returns the reason when the run is storming, or
     * undefined — including when no policy is wired, which is every caller
     * before #2230.
     *
     * @param opts - The progress-extension options, which carry the policy.
     * @param treeState - What the probe said at this check.
     * @param nowMs - When this check ran.
     * @returns The stall reason, or undefined when the run is not storming.
     */
    const checkCallStorm = (
      opts: ProgressExtensionOptions,
      treeState: TreeProgressState,
      nowMs: number,
    ): string | undefined => {
      const policy = opts.callStorm;
      if (!policy) return undefined;
      const windowMs = callStormWindowMs(policy);
      if (windowMs <= 0) return undefined;
      const lastToolSummary = progress.snapshot().lastToolSummary;
      const verdict = decideCallStorm({
        toolCalls: progress.toolCallsSince(nowMs - windowMs),
        novelToolCalls: progress.novelToolCallsSince(nowMs - windowMs),
        treeState,
        treeUnchangedForMs: nowMs - lastTreeAdvancedMs,
        ...(lastToolSummary ? { lastToolSummary } : {}),
      }, policy);
      return verdict.stalled ? verdict.reason : undefined;
    };

    /**
     * An interim check inside the budget (Issue #4295): sample the progress
     * signals and re-arm. A probe fault only downgrades the sample to
     * `unknown` — the deadline is what guards the budget.
     *
     * One thing here *can* end the run (Issue #2230): consecutive checks that
     * read as a call storm — a flood of tool calls with a checkout that has
     * not moved — stop the agent, because a run polling its own background
     * job would otherwise spend the whole budget one `echo` at a time.
     */
    const sampleTree = async (
      opts: ProgressExtensionOptions,
    ): Promise<void> => {
      let outcome: TreeProgressState;
      try {
        outcome = await opts.treeProbe();
      } catch (err) {
        logger?.warn(
          `[progress-extension] interim working-tree probe failed: ${
            err instanceof Error ? err.message : String(err)
          } — treating as unknown`,
        );
        outcome = "unknown";
      }
      const external = await probeExternal(opts, "interim");
      if (timedOut || runFinished) return;
      const atMs = clock.now();
      lastTreeSample = { outcome, atMs };
      if (outcome === "advanced") lastTreeAdvancedMs = atMs;
      if (external !== undefined) {
        lastExternalSample = { outcome: external, atMs };
      }
      await maybeWindDown(opts, atMs);
      if (timedOut || runFinished) return;
      // A run polling its own background job makes dozens of calls a minute
      // and changes nothing (Issue #2230): stop it here rather than let it
      // spend the whole budget one echo at a time.
      const storm = checkCallStorm(opts, outcome, atMs);
      if (storm) {
        callStormStreak++;
        if (callStormStreak >= CALL_STORM_CONSECUTIVE_CHECKS) {
          fireCallStorm(storm, atMs);
          return;
        }
        logger?.warn(
          `[call-storm] ${storm} — check ${callStormStreak} of ` +
            `${CALL_STORM_CONSECUTIVE_CHECKS}; the run is stopped if the ` +
            `next check agrees`,
        );
      } else {
        // Any check that is not a storm spends the evidence: the streak has
        // to be consecutive, or a busy run would accumulate one over hours.
        callStormStreak = 0;
      }
      armHardWatchdog();
    };

    /**
     * The deadline expired and the caller opted in (Issue #4296): gather both
     * progress signals, ask the policy, then extend or kill.
     */
    const evaluateDeadline = async (
      opts: ProgressExtensionOptions,
      trigger: "timer" | "wall-clock",
    ): Promise<void> => {
      // Interim evidence is aged to here, not to when the probes return: a
      // slow probe must not age out the sample that has to stand in for it.
      const checkStartedMs = clock.now();
      let treeState: TreeProgressState;
      try {
        treeState = await opts.treeProbe();
      } catch (err) {
        // A probe fault is not evidence of progress (Issue #4294): say so
        // loudly and let the policy kill on schedule.
        logger?.warn(
          `[progress-extension] working-tree probe failed: ${
            err instanceof Error ? err.message : String(err)
          } — treating as unknown`,
        );
        treeState = "unknown";
      }
      const externalState = await probeExternal(opts, "deadline");
      if (timedOut || runFinished) return;

      const nowMs = clock.now();
      // Written before the decision, so an agent the cap is about to stop has
      // its remaining budget in hand rather than only in the worker log.
      await maybeWindDown(opts, nowMs);
      if (timedOut || runFinished) return;
      // Fold in the last interim sample (Issue #4295) and spend it: evidence
      // may justify one grant, never every grant after it.
      const sample: TreeProgressSample | undefined = lastTreeSample
        ? {
          outcome: lastTreeSample.outcome,
          ageMs: checkStartedMs - lastTreeSample.atMs,
        }
        : undefined;
      lastTreeSample = undefined;
      const combinedTreeState = combineTreeEvidence(
        treeState,
        sample,
        opts.policy,
      );
      // The deadline probe moves the call-storm baseline too (Issue #2230):
      // a checkout that advanced here has not stood still for a window.
      if (combinedTreeState === "advanced") lastTreeAdvancedMs = nowMs;
      // The same fold for external work (Issue #508), and spent the same way.
      const externalSample: ExternalProgressSample | undefined =
        lastExternalSample
          ? {
            outcome: lastExternalSample.outcome,
            ageMs: checkStartedMs - lastExternalSample.atMs,
          }
          : undefined;
      lastExternalSample = undefined;
      const combinedExternalState = externalState === undefined
        ? undefined
        : combineExternalEvidence(externalState, externalSample, opts.policy);
      const snapshot = progress.snapshot();
      const decision = decideProgressExtension({
        nowMs,
        startMs,
        deadlineMs,
        ...(snapshot.lastToolCallAtMs !== undefined
          ? { lastToolCallAtMs: snapshot.lastToolCallAtMs }
          : {}),
        // The stream clock too (Issue #767): an agent waiting inside one long
        // tool call issues no new `tool_use`, and judging it on the tool clock
        // alone killed a live run on #732.
        lastChunkAtMs: snapshot.lastChunkAtMs,
        treeState: combinedTreeState,
        ...(combinedExternalState !== undefined
          ? { externalState: combinedExternalState }
          : {}),
        extensionsGranted,
        // The supervisor's wall-clock cap (Issue #421): a grant that would
        // cross it is clamped to it, and a run with no runway left is
        // refused so the worker's own kill lands first.
        ...(opts.ceilingMs !== undefined ? { ceilingMs: opts.ceilingMs } : {}),
        ...(opts.ceilingLabel !== undefined
          ? { ceilingLabel: opts.ceilingLabel }
          : {}),
      }, opts.policy);

      const elapsedSeconds = Math.round((nowMs - startMs) / 1000);
      if (decision.action === "kill") {
        // Name the stalled signal in the telemetry (Issue #4298).
        lastRefusalReason = decision.reason;
        // The cap stopped a progressing run, so this kill is a scheduled
        // release (Issue #424) — the issue is not at fault and must not be
        // told it ran out of time.
        if (decision.cause === "hard-cap") scheduledRelease = "hard-cap";
        if (decision.cause === "finish-deadline") {
          scheduledRelease = "finish-deadline";
          finishDeadlineReached = true;
        }
        logger?.info(
          `[progress-extension] not extending after ${elapsedSeconds}s ` +
            // Name every signal the decision saw (Issue #767): the #732
            // refusal reported only the stalled one, so the log could not say
            // whether the other two agreed.
            `(extensions granted ${extensionsGranted}, tree ` +
            `${combinedTreeState}` +
            (combinedExternalState === undefined
              ? ""
              : `, external ${combinedExternalState}`) +
            `): ${decision.reason}`,
        );
        fireHardTimeout(trigger);
        return;
      }

      extensionsGranted++;
      deadlineMs = decision.newDeadlineMs;
      // Tell whoever is watching that this run now lives past the original
      // budget (Issue #4297) — the shutdown drain accounts for it as
      // in-flight rather than as a hang. Never let telemetry kill the run.
      try {
        opts.onExtension?.({ deadlineMs, extensionsGranted });
      } catch (err) {
        logger?.warn(
          `[progress-extension] deadline reporter threw: ${
            err instanceof Error ? err.message : String(err)
          } — the extension stands`,
        );
      }
      logger?.info(
        `[progress-extension] ${decision.reason} — extension ` +
          `${extensionsGranted} at ${elapsedSeconds}s elapsed, new deadline ` +
          `in ${Math.round((deadlineMs - nowMs) / 1000)}s ` +
          `(+${Math.round((deadlineMs - startMs) / 1000)}s from start)`,
      );
      armHardWatchdog();
    };

    /**
     * The watchdog woke, whichever trigger noticed. Without the opt-in this
     * is the one-shot kill it has always been; with it the wake is either an
     * interim tree sample (still inside the budget, Issue #4295) or the
     * deadline decision itself.
     */
    const onWatchdogWake = (trigger: "timer" | "wall-clock") => {
      if (timedOut || runFinished) return;
      if (!extension) {
        fireHardTimeout(trigger);
        return;
      }
      // One check at a time: a burst of chunks past the deadline must not
      // launch a probe each.
      if (extensionInFlight) return;
      // An interim wake only happens when a check interval is configured;
      // without one the sole wake is the deadline itself (Issue #4295).
      const interim = progressCheckIntervalMs(extension.policy) > 0 &&
        clock.now() < deadlineMs;
      extensionInFlight = true;
      const work =
        (interim ? sampleTree(extension) : evaluateDeadline(extension, trigger))
          .catch((err: unknown) => {
            // Never let a fault in the check mask an expired deadline
            // (Issue #3234) — fail loud. Inside the budget the deadline has not
            // expired, so the loud part is the log and a re-armed watchdog.
            logger?.error(
              `[progress-extension] ${
                interim ? "interim" : "deadline"
              } check failed: ${
                err instanceof Error ? err.message : String(err)
              } — falling back to the hard timeout`,
            );
            if (timedOut || runFinished) return;
            if (interim) armHardWatchdog();
            else fireHardTimeout(trigger);
          })
          .finally(() => {
            extensionInFlight = false;
          });
      extensionWork = extensionWork ? extensionWork.then(() => work) : work;
    };

    armHardWatchdog();

    /**
     * @param inFlightPeriods - How many silence periods in a row have already
     *   been suspended for an in-flight activity. Zero for a re-arm caused by
     *   output, which starts a fresh silence window.
     */
    const resetSilenceWatchdog = (inFlightPeriods = 0) => {
      // Wall-clock backstop (Issue #4254): every stdout chunk re-checks the
      // hard budget against real elapsed time, so a starved timer is not
      // the only trigger. It follows the *current* deadline (Issue #4296),
      // or it would kill a run the policy has just extended.
      if (!timedOut && clock.now() >= deadlineMs) {
        onWatchdogWake("wall-clock");
        // Without the opt-in the run is already dying — nothing to re-arm,
        // exactly as before. With it the decision is still in flight, so the
        // silence watchdog keeps its own clock running.
        if (!extension || timedOut) return;
      }
      if (noOutputMs <= 0) return;
      if (silenceWatchdog) clock.clearTimeout(silenceWatchdog);
      silenceWatchdog = clock.setTimeout(() => {
        // A tool step or an assistant message in flight is silence on the
        // wire, not a hung agent (Issue #6032): a multi-minute build, or a
        // long API turn, produces no stdout until it finishes. Suspend the
        // watchdog — re-armed for another full period — while the tracker
        // says an activity is in flight, but only up to
        // IN_FLIGHT_SILENCE_PERIODS periods in all: a tool that never
        // returns is the Issue #5062 wedge, and it must still be killed
        // in-container rather than left to the launcher deadline.
        const periods = inFlightPeriods + 1;
        if (
          progress.activityInFlight() && periods < IN_FLIGHT_SILENCE_PERIODS
        ) {
          logger?.debug?.(
            `silence watchdog suspended: an agent activity is in flight ` +
              `(tool or assistant message); re-armed for ${noOutputTimeout}s ` +
              `(period ${periods} of ${IN_FLIGHT_SILENCE_PERIODS})`,
          );
          resetSilenceWatchdog(periods);
          return;
        }
        fireKill(
          "no-output",
          `Claude produced no output for ${noOutputTimeout}s — killing process tree (PID ${childPid})`,
        );
      }, noOutputMs);
    };

    // Stream stdout through the silence watchdog. Each chunk resets the
    // silence timer; if the timer ever fires the process tree is killed.
    // stderr is collected without resetting the silence watchdog — Claude
    // emits its real work to stdout via stream-json, so a process spinning
    // on stderr-only chatter is still considered silent.
    resetSilenceWatchdog();

    // Raw-transcript tee (Issue #4169, proposal 2): when the deployment
    // configured `agent_transcript_enabled` (Issue #1141), the same decoded
    // stream lands redacted in the worker log directory so a stuck, failed or
    // misbehaving session can be diagnosed after the fact without re-running
    // it. Without it nothing extra is written.
    transcript = maybeCreateAgentTranscriptWriter({
      ...(options.issueNumber !== undefined
        ? { issueNumber: options.issueNumber }
        : {}),
      ...(options.transcriptPath !== undefined
        ? { explicitPath: options.transcriptPath }
        : {}),
      ...(logger ? { warn: (m: string) => logger.warn(m) } : {}),
    });
    if (transcript) {
      logger?.info(`Agent transcript tee: ${transcript.filePath}`);
    }

    const stdoutChunks: Uint8Array[] = [];
    const stdoutPump = (async () => {
      const reader = child.stdout.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) {
            stdoutChunks.push(value);
            resetSilenceWatchdog();
            // A tool call has just started or ended — re-snapshot soon,
            // throttled to a quarter of the interval (Issue #4382).
            if (
              descendantTracker &&
              clock.now() - lastSnapshotRequestMs >= snapshotIntervalMs / 4
            ) {
              requestDescendantSnapshot();
            }
            const text = progressDecoder.decode(value, { stream: true });
            progress.feed(text);
            transcript?.feed(text);
            // Observational only (Issue #4293): a throwing observer must
            // never take the stream pump down with it.
            if (options.onActivity) {
              try {
                options.onActivity(progress.snapshot());
              } catch {
                // observer error is the observer's problem
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    })();

    const stderrChunks: Uint8Array[] = [];
    const stderrPump = (async () => {
      const reader = child.stderr.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) stderrChunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    })();

    // The settle promise gathers everything the runner used to await
    // unconditionally. After a watchdog kill it races the kill-completion
    // cap (Issue #4254) instead of blocking without bound.
    //
    // Issue #325: the child's *status* and the stream *pumps* fail
    // independently, and lumping them together is what held a pool slot for
    // 2473 s against a 120 s cap on 2026-08-22. After SIGKILL the direct
    // child is reaped promptly — `child.status` is about the process — but a
    // surviving descendant can hold the write end of the stdout pipe open
    // indefinitely, and the pump only ends at EOF. Awaiting the pumps as part
    // of "settled" therefore made an unkillable *grandchild* able to wedge
    // the slot, and with both slots wedged the cycle could not end.
    //
    // The status is now the settle condition. The pumps are drained as a
    // bounded courtesy: whatever has arrived is kept, and a pipe nobody will
    // ever close is abandoned rather than waited on. Losing the tail of
    // stdout on a run that is already a timeout failure is a far smaller harm
    // than never releasing the slot.
    const settle = (async () => {
      const s = await child.status;
      // Reaped: from here the pid is no longer ours to signal (Issue #471).
      childReaped = true;
      await Promise.race([
        Promise.all([
          stdoutPump.catch(() => {/* reader closed by kill */}),
          stderrPump.catch(() => {/* reader closed by kill */}),
        ]),
        streamDrainBound,
      ]);
      return s;
    })();

    const settled = await Promise.race([settle, killBound]);

    // The child is done, so no deadline check may still decide anything
    // (Issue #4296). Flagging first makes an in-flight check abandon its
    // decision; awaiting it settles the tree probe and stops it re-arming a
    // timer after the clear below — the leak Deno's sanitisers would flag.
    runFinished = true;
    if (extensionWork) await extensionWork;

    let status: { success: boolean; code: number; signal: Deno.Signal | null };
    let killIncompleteSeconds: number | undefined;
    if (settled === "kill-bound") {
      killIncompleteSeconds = Math.round((clock.now() - killFiredMs) / 1000);
      logger?.error(
        `Kill of PID ${childPid} did not complete within ` +
          `${killIncompleteSeconds}s of the ${
            timeoutReason ?? "watchdog"
          } firing (cap ${Math.round(killBoundMs / 1000)}s): child status ` +
          `and streams still unsettled after SIGTERM→SIGKILL escalation — ` +
          `likely an orphaned descendant holding the stdout pipe. ` +
          `Abandoning the wait with ${stdoutChunks.length} stdout / ` +
          `${stderrChunks.length} stderr chunks collected; the descendant ` +
          `snapshot collects any survivor (Issue #4382).`,
      );
      // Detach the abandoned waits so a late settle cannot surface as an
      // unhandled rejection.
      settle.catch(() => {/* abandoned */});
      killPromise?.catch(() => {/* abandoned */});
      // Synthesised: the child never reported a status (Issue #4254).
      status = { success: false, code: TIMEOUT_EXIT_CODE, signal: "SIGKILL" };
    } else {
      status = settled;
    }

    if (killBoundTimer) {
      clock.clearTimeout(killBoundTimer);
      killBoundTimer = undefined;
    }
    // Issue #325: the drain timer is armed unconditionally, so it must be
    // cleared on every path or Deno's sanitisers flag a leaked timer on a
    // perfectly healthy run.
    if (streamDrainTimer !== undefined) {
      clock.clearTimeout(streamDrainTimer);
      streamDrainTimer = undefined;
    }
    if (hardWatchdog) {
      clock.clearTimeout(hardWatchdog);
      hardWatchdog = undefined;
    }
    if (silenceWatchdog) {
      clock.clearTimeout(silenceWatchdog);
      silenceWatchdog = undefined;
    }
    if (descendantSnapshotTimer) {
      clock.clearInterval(descendantSnapshotTimer);
      descendantSnapshotTimer = undefined;
    }
    if (guestMemoryPoll) {
      clock.clearInterval(guestMemoryPoll);
      guestMemoryPoll = undefined;
    }
    if (hostDiskPoll) {
      clock.clearInterval(hostDiskPoll);
      hostDiskPoll = undefined;
    }

    // Wait for any kill cascade to finish so its internal timers complete
    // before we return — otherwise they outlive the call and leak. Skipped
    // when the kill-completion cap expired: that cascade is already known
    // to be stuck and is exactly what we are refusing to wait for.
    if (killPromise && killIncompleteSeconds === undefined) {
      await killPromise;
    }

    const stdoutBytes = concatChunks(stdoutChunks);
    const rawOutput = new TextDecoder().decode(stdoutBytes);
    const stderrBytes = concatChunks(stderrChunks);
    const stderr = stripEscapeCodes(
      new TextDecoder().decode(stderrBytes),
    ).trim();

    // Decode through the provider's own adapter (Issue #1695). The descriptor
    // names it, so this call site knows no vendor: Claude's adapter returns
    // exactly what `extractStreamJsonText` returned, and a provider with no
    // adapter yet keeps that shared extraction rather than being decoded with
    // another vendor's parser.
    const agentOutput = provider.output?.decode(rawOutput);
    providerSessionId = agentOutput?.sessionId;
    const output = agentOutput?.text ?? extractStreamJsonText(rawOutput);

    // Resolve the requested model and effort once (Issue #2392, #2647) so both
    // credit logging and the per-run stats reuse the same resolution rather
    // than re-deriving it.
    const resolvedModel = model ??
      flagValue(args, "--model") ?? UNRESOLVED_MODEL_SENTINEL;
    // Read the explicit effort first (Issue #4109): a provider that carries
    // effort in its own syntax — Codex's `-c model_reasoning_effort=…` — has no
    // `--effort` flag to read back, so reading only the argument list would
    // drop the level from that provider's stats and credit log.
    const resolvedEffort = options.effort ?? flagValue(args, "--effort");

    // Per-run generation stats (Issue #2647) — served model IDs, requested
    // model/effort, token usage, turn count, and durations. Parsed from the
    // same raw stream-json; the effort string is passed through verbatim so
    // new levels (e.g. xhigh, #2620) flow untouched.
    const { toolCallCounts } = progress.snapshot();
    // Issue #2344: what the split's enforcement seam saw — the advisor edits
    // the guard denied, the ones that got through anyway, the executors
    // dispatched and the re-tasks issued. Computed only for a split run, so a
    // run with the key off carries no such field at all. Each denial is a
    // line in this run's log naming the tool, and none of them fails the run.
    const executorSplit = options.issueExecutorSplit
      ? summariseIssueExecutorSplitRun(rawOutput)
      : undefined;
    for (const tool of executorSplit?.deniedAdvisorEdits ?? []) {
      logger?.info(formatIssueEditDenialLog(tool));
    }
    const { modelUsage: sessionModelUsage, ...streamStats } = buildRunStats(
      rawOutput,
      {
        requestedModel: resolvedModel,
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        wallClockMs: clock.now() - startMs,
        // Attribute the run to the provider that produced it (Issue #4109).
        provider: provider.id,
      },
    );
    // The result's `modelUsage` is the whole session's running total, so a
    // resumed session's would bill every earlier invocation again (Issue
    // #3603 follow-up). Scoped against the session's saved baseline on the
    // durable volume — never the clone, so cwd is not a fallback here.
    const modelUsage = await scopeModelUsageToInvocation({
      modelUsage: sessionModelUsage,
      session: options.sessionResumeState,
      workDir: resolveSignalDir(undefined, options.workDir),
    });
    const runStats = {
      ...streamStats,
      ...(modelUsage ? { modelUsage } : {}),
      ...(agentOutput?.usage ? { tokenUsage: agentOutput.usage } : {}),
      // Per-tool call counts (Issue #2157) from the tracker that already
      // parsed this stream's tool events — Claude `tool_use` blocks and
      // Codex tool items alike. Omitted when the run made no tool call, so
      // the field's absence never masquerades as a zeroed tally.
      ...(Object.keys(toolCallCounts).length > 0 ? { toolCallCounts } : {}),
      // Issue #2344: present only on a split run, so its absence reads as
      // "this run was not split" rather than "the split recorded nothing".
      ...(executorSplit ? { executorSplit } : {}),
    };

    // Anthropic prompt-cache effectiveness for this invocation (Issue #4282).
    // Distinct from the disk prompt cache logged above: this is the share of
    // prompt tokens the API served from its own cache. Logging it per
    // invocation makes a prefix regression visible at the run that caused it,
    // not a fortnight later in the bill. Codex usage is measured but is not
    // Anthropic's cache, so the line stays Claude-only (Issue #1701).
    const cacheRate = computeCacheHitRate(runStats.tokenUsage);
    if (cacheRate.measured && provider.id === CLAUDE_PROVIDER_ID) {
      const context = `${repo ?? "unknown"} phase=${phase ?? "unknown"}`;
      logger?.info(
        `Anthropic prompt cache: ${formatCacheHitRate(cacheRate)} ${context}`,
      );
      const warning = cacheHitRateWarning(cacheRate, context);
      if (warning) logger?.warn(warning);
    }

    // Credit-log model (Issue #3870). When the routing chain resolved no
    // `--model` arg the request ran on the CLI's own default, and logging the
    // literal `"default"` sentinel matched no pricing row — the invocation was
    // billed by Anthropic yet counted as $0 against the daily spend ceiling.
    // Prefer the id the API says it served, which the pricing table can match.
    const billedModel = resolvedModel === UNRESOLVED_MODEL_SENTINEL
      ? runStats.servedModels[0] ?? UNRESOLVED_MODEL_SENTINEL
      : resolvedModel;

    // Token usage for this run (Issue #366). Extraction is Claude-shaped, so a
    // non-Claude provider whose output it cannot parse is marked UNKNOWN and
    // warned about once — never recorded as a silent zero (Issue #3234). The
    // warning fires whether or not credit logging is configured, because the
    // run stats under-report just the same.
    const providerUsage = extractProviderTokenUsage(rawOutput, {
      provider: provider.id,
      displayName: provider.displayName,
      ...(repo ? { repo } : {}),
      ...(phase ? { phase } : {}),
      ...(billedModel ? { model: billedModel } : {}),
    });
    const tokenUsage = agentOutput?.usage ?? providerUsage.usage;
    const usageUnknown = agentOutput?.usage
      ? false
      : providerUsage.usageUnknown;
    if (!agentOutput?.usage && providerUsage.warning) {
      logger?.warn(providerUsage.warning);
    }

    // Log credit usage (Issue #1074) — fire-and-forget, never block execution
    if (creditLogDir && workerName) {
      logInvocation({
        logDir: creditLogDir,
        workerName,
        phase: phase ?? "unknown",
        repo: repo ?? "unknown",
        model: billedModel,
        // Which agent CLI was billed (Issue #4109) — a Quorum run's three
        // invocations land in one log, on three different vendors.
        provider: provider.id,
        ...(options.fallbackFrom ? { fallbackFrom: options.fallbackFrom } : {}),
        ...(resolvedEffort ? { effort: resolvedEffort } : {}),
        ...(usageUnknown ? { usageUnknown: true } : {}),
        tokenUsage,
        // Issue #3616: a split run's sub-agent tokens are only in `modelUsage`.
        modelUsage: runStats.modelUsage,
      }).catch((err: unknown) => {
        // Credit logging must never fail the main flow — but it must never be
        // silent either (Issue #1239). A refused append means the log was
        // tampered with (a planted symlink) or is unwritable, and the daily
        // spend ceiling reads that same file.
        logger?.warn(
          `Credit logging failed for ${creditLogDir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    }

    // A killed run reports the snapshot taken at the kill; one that finished
    // reports where the deadline ended up (Issue #4298).
    const extensions = killTelemetry ?? snapshotExtensions(clock.now());

    activeAgentRuns.delete(childPid);
    const gotSigterm = !timedOut &&
      (status.signal === "SIGTERM" || status.code === 143);
    // Issue #46: a SIGTERM is only "our shutdown" when the worker actually
    // requested the termination (`terminateActiveAgentRuns` set the flag).
    // #4369 fixed the flag-true case; the flag-FALSE case is an external kill
    // — a tool the agent ran, the CLI, the container, a stray signal — and
    // must be surfaced and retried like the SIGKILL path, not accepted as a
    // silent run-end that lets the phase continue over a half-done tree.
    // Issue #2720: an owner-scoped termination marks the run it signals and
    // leaves the process-global flag alone.
    const ourShutdown = isAgentRunsTerminating() ||
      activeRun.terminationRequested === true;
    const terminated = gotSigterm && ourShutdown;

    // Classify the run into the shared failure contract (Issue #1695), now
    // that the process facts are settled: a cancelled or watchdog-killed run
    // is never re-explained by whatever its output happened to end with.
    const normalisedFailure = provider.output && agentOutput
      ? provider.output.classify({
        stdout: rawOutput,
        stderr,
        exitCode: timedOut ? TIMEOUT_EXIT_CODE : status.code,
        timedOut,
        cancelled: terminated || scheduledRelease !== undefined,
        nowMs: clock.now(),
      }, agentOutput)
      : undefined;
    if (normalisedFailure?.category === "turn-limit") {
      const failureLogger = logger ?? createLogger();
      failureLogger.error(
        normalisedFailure.message + " — invocation stopped at its turn cap.",
      );
      failureLogger.security?.("AGENT_TURN_LIMIT", "reason=error_max_turns");
    }
    if (
      normalisedFailure?.category === "authentication" ||
      normalisedFailure?.category === "quota-exhausted"
    ) {
      recordAutomaticProviderOutage(provider.id, normalisedFailure.category, {
        observedAt: clock.now(),
        ...(normalisedFailure.quota?.resetEpochMs === undefined
          ? {}
          : { retryAt: normalisedFailure.quota.resetEpochMs }),
      });
    } else if (
      status.code === 0 && !timedOut && !terminated &&
      scheduledRelease === undefined
    ) {
      clearAutomaticProviderOutage(provider.id);
    }
    const externalSigterm = gotSigterm && !ourShutdown;
    // The child died from outside, or our kill never settled: collect the
    // descendants it left behind before anything else starts (Issue #4382).
    const externallyKilled = !timedOut &&
      (status.code === 137 || status.signal === "SIGKILL" || gotSigterm);
    // Who held the memory at the kill (Issue #4382)? Captured before the
    // orphans are collected, so the table still shows them.
    let killDiagnostics: string | undefined;
    if (externallyKilled) {
      const capture = options.captureKillDiagnostics ??
        ((pid: number, known: readonly number[]) =>
          captureKillDiagnostics({ agentPid: pid, knownDescendants: known }));
      try {
        await descendantTracker?.settle();
        killDiagnostics = await capture(
          childPid,
          descendantTracker?.snapshot() ?? [],
        );
      } catch (err) {
        killDiagnostics = `kill diagnostics unavailable: ${
          err instanceof Error ? err.message : String(err)
        }`;
      }
    }
    if (descendantTracker) {
      if (externallyKilled || killIncompleteSeconds !== undefined) {
        const collection = await descendantTracker.collectOrphans({
          reason: killIncompleteSeconds !== undefined
            ? "KILL_INCOMPLETE"
            : terminated
            ? "AGENT_TERMINATED"
            : "AGENT_KILLED",
          maxWaitSeconds: killAfterSeconds,
          logger,
        });
        // Did signalling descendants give memory back (Issue #4382)? A VM that
        // still reads high after a complete or partial sweep is evidence for the
        // operator's restart decision — named, not inferred.
        if (externallyKilled && collection.collected.length > 0) {
          const after = await readMemoryPressureAtKill(
            options.probeMemoryPressure,
          );
          if (after.level === "high") {
            logger?.security?.(
              "VM_MEMORY_NOT_RECLAIMED",
              `after_orphan_collection ${memoryPressureLogFields(after)} ` +
                `collected=${collection.collected.join(",")}`,
            );
          }
        }
      } else {
        await descendantTracker.settle();
      }
    }
    // The floor's kill and tag sweep finish before its reaper is closed (Issue #5638).
    await guestMemoryFloorKill;
    await tagSweep;
    await guestMemoryTagReaper?.close();
    // The agent has exited, by any path: terminate what it left running under
    // its spawn tag (Issue #4815). A detached job never reaches the descendant
    // snapshot, so this pass and the floor's tag sweep (Issue #5638) are the
    // only collections that see it.
    await reapAgentLeftovers({
      tag: agentSpawnTag,
      maxWaitSeconds: killAfterSeconds,
      logger,
      deps: options.leftoverReaperDeps,
    });
    const runResult: ClaudeExecutionResult = {
      exitCode: timedOut ? TIMEOUT_EXIT_CODE : status.code,
      // The unclassified truth (Issue #4202): what the process really
      // exited with, kept alongside whatever the classification says.
      rawExitCode: status.code,
      output,
      stderr,
      timedOut,
      timeoutReason,
      ...(scheduledRelease ? { scheduledRelease } : {}),
      // The hard watchdog that fired is the finish clamp, not the caller's
      // own budget (Issue #4244). A silence watchdog or a call storm is a
      // different ending and does not carry the flag.
      ...(finishDeadlineReached ||
          (timedOut && timeoutReason === "hard-timeout" &&
            finishClamp?.clamped)
        ? { finishDeadline: true }
        : {}),
      ...(terminated ? { terminated: true } : {}),
      ...(externalSigterm ? { externalSigterm: true } : {}),
      ...(watchdogLateSeconds !== undefined && watchdogLateSeconds > 0
        ? { watchdogLateSeconds }
        : {}),
      ...(stallReason ? { stallReason } : {}),
      ...(killIncompleteSeconds !== undefined ? { killIncompleteSeconds } : {}),
      ...(killDiagnostics !== undefined ? { killDiagnostics } : {}),
      ...(extensions ? { extensions } : {}),
      // The normalised decode/classification (Issue #1695). Additive: every
      // pre-existing field above is unchanged, so a consumer that has never
      // heard of the contract reads the same result it always did.
      ...(agentOutput ? { agentOutput } : {}),
      ...(normalisedFailure ? { agentFailure: normalisedFailure } : {}),
      runStats,
      provider: provider.id,
    };
    // A protective stop ended an agent that ran and was billed, so its error
    // carries the result (Issue #6070).
    if (hostDiskPark) {
      return {
        ok: false,
        error: new HostDiskParkError(hostDiskPark, true, runResult),
      };
    }
    if (guestMemoryPark) {
      return {
        ok: false,
        error: new GuestMemoryFloorError(guestMemoryPark, runResult),
      };
    }
    if (
      options.issueExecutorSplit && !timedOut && status.code === 0 &&
      hasUnfinishedIssueExecutor(rawOutput)
    ) {
      // Refused, not crashed: the error carries the result so the execute
      // phase can preserve the work on the branch (Issue #5048).
      return {
        ok: false,
        error: new UnfinishedIssueExecutorError(
          UNFINISHED_ISSUE_EXECUTOR_MESSAGE,
          runResult,
        ),
      };
    }
    return { ok: true, value: runResult };
  } catch (error: unknown) {
    // Same ordering as the success path (Issue #4296): stop any in-flight
    // deadline check before the timers are cleared, so it cannot re-arm one.
    runFinished = true;
    if (extensionWork) await extensionWork.catch(() => {/* already logged */});
    if (hardWatchdog) clock.clearTimeout(hardWatchdog);
    if (silenceWatchdog) clock.clearTimeout(silenceWatchdog);
    if (killBoundTimer) clock.clearTimeout(killBoundTimer);
    if (descendantSnapshotTimer) clock.clearInterval(descendantSnapshotTimer);
    if (hostDiskPoll) clock.clearInterval(hostDiskPoll);
    if (guestMemoryPoll) clock.clearInterval(guestMemoryPoll);
    if (descendantTracker) await descendantTracker.settle();
    // On a throw the agent may still be alive, and it carries the tag too, so
    // it is terminated along with its leftovers rather than abandoned
    // (Issue #4815). The floor's kill and sweep finish before the reaper closes.
    await guestMemoryFloorKill;
    await tagSweep;
    await guestMemoryTagReaper?.close();
    if (agentSpawnTag !== undefined) {
      await reapAgentLeftovers({
        tag: agentSpawnTag,
        maxWaitSeconds: killAfterSeconds,
        logger,
        deps: options.leftoverReaperDeps,
      });
    }
    for (const [pid, run] of activeAgentRuns) {
      if (run.logger === logger && run.label.startsWith(phase ?? "agent")) {
        activeAgentRuns.delete(pid);
      }
    }

    return {
      ok: false,
      error: new Error(
        `Failed to execute Claude: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    };
  } finally {
    if (tokenEconomizerMonitor) {
      try {
        await tokenEconomizerMonitor.close();
      } catch (error) {
        // Never fail the run on a stop-record fault, but keep its redacted cause.
        logger?.warn(
          `token-economizer: could not persist the trial stop; plugin failure was not reported as a clean result: ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
      }
    }
    // Push what this spawn learned, after any hook-failure stop has latched
    // (Issue #4957). A fault is a WARNING; the run's result is unchanged.
    if (tokenEconomizerLaunch) {
      try {
        await syncTokenEconomizerLearnings(
          tokenEconomizerLaunch,
          options.tokenEconomizerNotify,
          logger,
        );
      } catch (error) {
        logger?.warn(
          `token-economizer learnings: sync failed, run result unchanged: ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
      }
    }
    // Flush the transcript's trailing partial line, whatever path exits.
    transcript?.close();
    // The shim directory is per-spawn — remove it once the child has exited.
    if (providerInvocation) {
      try {
        await providerInvocation.finish(providerSessionId);
      } catch (error) {
        console.error(
          `[PROVIDER_ISOLATION_CLEANUP_FAILED] ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
      }
    }
    if (ghGuard) await ghGuard.cleanup();
    // Revoke the run's own GitHub token once the agent has exited (Issue #5879).
    // A failed stop is logged, never a reason to fail the run.
    if (agentGhCredential) {
      try {
        await agentGhCredential.stop();
      } catch (error) {
        logger?.warn(
          `agent GitHub credential: the run's token could not be revoked cleanly: ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
      }
    }
    if (prePushHook) await prePushHook.cleanup();
    // The settings file is per-run too (Issue #5341). A failed removal is
    // logged, never a reason to fail the run.
    if (runSettings) {
      try {
        await runSettings.cleanup();
      } catch (error) {
        logger?.warn(
          `${provider.displayName} settings: the per-run settings file could not be removed: ${
            redactSecrets(
              error instanceof Error ? error.message : String(error),
            )
          }`,
        );
      }
    }
    // The stdin feed has either completed or broken by now; settle it so
    // no pending write outlives the call, then drop the prompt file unless
    // the transcript tee is keeping evidence (Issue #4385).
    if (stdinFeed) await stdinFeed;
    if (promptFilePath && !transcript) {
      await Deno.remove(promptFilePath).catch(() => {/* already gone */});
    }
  }
}

/** Concatenate Uint8Array chunks into a single buffer. */
function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Kill a claude process tree on timeout: descendants first, then the parent.
 *
 * Killing descendants first frees a parent that may be blocked on `wait()`
 * for a hung child (the failure mode that left workers stuck for hours).
 * `terminateProcessTree` then handles the parent and its process group with
 * SIGTERM → SIGKILL escalation. Targeted at the known PID only (Issue #4275):
 * the old broad `pgrep claude`/`pkill deno test` sweep is gone — a stuck
 * container is run.sh's kill-and-reap responsibility (#4173), not an
 * in-container process hunt that could match the live agent.
 *
 * `identity` is the agent's fingerprint from spawn time (Issue #501). Passing
 * it makes every signal below provably reach the process we started: a pid
 * reaped and reused between the spawn and the watchdog belongs to a stranger,
 * and signalling it — or sweeping its children — is what took a CI runner down
 * mid-suite. `null` means the spawn-time capture failed, and nothing is
 * signalled at all.
 *
 * @param pid - The agent PID
 * @param killAfterSeconds - Seconds to wait before escalating to SIGKILL
 * @param logger - Optional logger for failures
 * @param identity - Spawn-time fingerprint; omit only when the caller has none
 */
export async function killClaudeProcessTree(
  pid: number,
  killAfterSeconds: number,
  logger?: Logger,
  identity?: ProcessIdentity | null,
): Promise<void> {
  const options = identity === undefined ? {} : { identity };
  if (identity === null) {
    logger?.warn(
      `Refusing to signal PID ${pid}: the agent was never fingerprinted, so ` +
        `the pid cannot be proven to still hold it (Issue #501).`,
    );
    return;
  }
  try {
    await terminateDescendants(pid, killAfterSeconds, undefined, options);
  } catch (err) {
    logger?.error(
      `Failed to kill claude descendants (PID ${pid}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  try {
    await terminateProcessTree(pid, killAfterSeconds, undefined, options);
  } catch (err) {
    logger?.error(
      `Failed to kill claude process (PID ${pid}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Default gap between two memory-pressure evidence lines (Issue #4384). */
export const DEFAULT_MEMORY_WATCH_MIN_INTERVAL_MS = 60_000;

/** The longest delay `setTimeout` honours; a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The agent spawn's backstop timeout, in milliseconds (Issue #4251).
 *
 * It must not fire before the watchdog's own deadline plus its grace. With
 * the progress extension on (Issue #4296) that deadline moves: up to the
 * supervisor's ceiling when there is one, and without limit when there is
 * not, so the backstop is then the longest timer there is.
 */
export function agentSpawnBackstopMs(
  timeoutSeconds: number,
  killAfterSeconds: number,
  extension: { enabled: boolean; ceilingMs?: number } | undefined,
  nowMs: number,
): number {
  let budgetMs = timeoutSeconds * 1000;
  if (extension?.enabled === true) {
    if (extension.ceilingMs === undefined) return MAX_TIMER_DELAY_MS;
    budgetMs = Math.max(budgetMs, extension.ceilingMs - nowMs);
  }
  return Math.min(budgetMs + killAfterSeconds * 1000, MAX_TIMER_DELAY_MS);
}

/** `ps` for the memory watch. Seconds. A timeout is not an empty table. */
const AGENT_PS_TIMEOUT_MS = 10_000;

/** `ps -eo pid,ppid,rss,etime,args` for the memory watch. */
export async function readAgentProcessTable(
  timeoutMs: number = AGENT_PS_TIMEOUT_MS,
): Promise<string> {
  const out = await commandOutputWithTimeout("ps", {
    args: ["-eo", "pid,ppid,rss,etime,args"],
    stdout: "piped",
    stderr: "null",
    timeoutMs,
  });
  if (!out.success) throw new Error("ps failed");
  return new TextDecoder().decode(out.stdout);
}

/** `ps -eo pid,ppid,rss,etime,args` for the memory watch. */
async function defaultRunPs(): Promise<string> {
  return await readAgentProcessTable();
}

/** The memory guard's SIGKILL (Issue #5529). Tests inject `memoryGuardKill`. */
function defaultMemoryGuardKill(pid: number): void {
  Deno.kill(pid, "SIGKILL");
}

/**
 * Take the memory-pressure reading at a kill (Issue #4374). The probe never
 * blocks a result: a throwing probe reads `unknown`.
 */
async function readMemoryPressureAtKill(
  probe: (() => Promise<MemoryPressureReading>) | undefined,
): Promise<MemoryPressureReading> {
  try {
    return await (probe ?? probeHostMemoryPressure)();
  } catch {
    return { level: "unknown" };
  }
}

/**
 * The evidence that a failed run was rate-limited by its provider, or
 * undefined when it was not (Issue #4114).
 *
 * The provider's own classifier (Issue #1695) decides when it gave a verdict:
 * it reads the CLI's error records and stderr, never the agent's transcript.
 * An overloaded upstream (529) is classified `network` there but keeps the
 * short-backoff ladder it has always taken. Only a provider with no output
 * adapter falls back to the prose match, over the CLI's error surface alone.
 *
 * @param failure - The provider's normalised failure, if it classified one.
 * @param cliErrorSurface - Stderr plus the provider's structured error text.
 * @param tailLines - Lines from the end of the surface to scan.
 * @returns The redacted line or message that matched, or undefined.
 */
export function rateLimitEvidence(
  failure: AgentFailure | undefined,
  cliErrorSurface: string,
  tailLines: number,
): string | undefined {
  if (failure) {
    const overloaded = failure.category === "network" &&
      (failure.httpStatus === 529 || /overloaded/i.test(failure.message));
    return failure.category === "rate-limit" || overloaded
      ? failure.message
      : undefined;
  }
  const { matchedLine } = detectRateLimit(cliErrorSurface, tailLines);
  return matchedLine === undefined
    ? undefined
    : redactedLineTail(matchedLine.trim(), 1);
}

// ---------------------------------------------------------------------------
// Run Claude with retry
// ---------------------------------------------------------------------------

/**
 * Run Claude CLI with rate-limit retry logic and exponential backoff.
 *
 * The ladder is registered for cancellation for the whole of its life
 * (Issue #1667), so {@link terminateActiveAgentRuns} ends one that is asleep
 * between attempts — the state in which it owns no pid and the kill loop
 * cannot reach it. A cancelled ladder returns the run-end shape
 * (`terminated: true`, `exitCode: 143`) without spawning again.
 *
 * @param options - Execution options
 * @param retryOptions - Retry configuration
 * @returns Result containing the run result
 */
export async function runClaudeWithRetry(
  options: RunClaudeOptions,
  retryOptions: RetryOptions = {},
): Promise<Result<ClaudeRunResult>> {
  const ladder = new AbortController();
  activeRetryLadders.set(ladder, currentAgentRunOwner()?.id);
  try {
    return await runRetryLadder(options, retryOptions, ladder.signal);
  } finally {
    activeRetryLadders.delete(ladder);
  }
}

/**
 * The retry ladder itself — see {@link runClaudeWithRetry}, which owns the
 * registration this function's `ladderSignal` comes from.
 *
 * @param options - Execution options
 * @param retryOptions - Retry configuration
 * @param ladderSignal - Aborted when the worker abandons this ladder
 * @returns Result containing the run result
 */
async function runRetryLadder(
  options: RunClaudeOptions,
  retryOptions: RetryOptions,
  ladderSignal: AbortSignal,
): Promise<Result<ClaudeRunResult>> {
  const {
    maxRetries = DEFAULT_RETRY_MAX_RETRIES,
    maxWaitSeconds = DEFAULT_RETRY_MAX_WAIT_SECONDS,
    initialWaitInterval = 300,
    maxTotalInvocations = DEFAULT_MAX_TOTAL_INVOCATIONS,
  } = retryOptions;

  const errorScanTailLines = options.errorScanTailLines ??
    DEFAULT_ERROR_SCAN_TAIL_LINES;
  const enableFallback = options.enableModelFallback ?? true;
  const enableProviderFallback = options.enableProviderFallback ?? true;
  // The same seam the timeout path takes (Issue #1170 follow-up): the
  // backoff ladder sleeps in-process, and a test driving the ladder should
  // not have to spend five real minutes to see the second rung.
  const clock = options.clock ?? systemClock;

  // Pre-flight Fable reroute (Issue #3231, parent #3217). This is the single
  // chokepoint every Fable-preferring phase (planning, grill_me, refinement,
  // revision, question, clarification) dispatches through. When the cached
  // probe (#3230) says Fable is unavailable and the operator has NOT pinned the
  // phase, force this one invocation onto Opus @ `max` and flag the run
  // degraded. The override is applied at the invocation layer only — it never
  // rewrites PHASE_MODEL_DEFAULTS, so `buildClaudeModelArgs(phase)` still
  // resolves to `fable` and the #2720 served-vs-expected check keeps working.
  //
  // Provider-gated since Issue #398: `opus` is an Anthropic tier alias, so the
  // reroute fires only for an invocation whose provider routes the phase to the
  // Fable tier. Without the gate a Quorum draft naming `agentProvider: "codex"`
  // was handed `--model opus --effort max` — a model that CLI cannot resolve —
  // and flagged degraded for a tier it never requested.
  let preflightDegraded = false;
  let preflightDegradedReason: string | undefined;
  if (isFablePreferringPhase(options.phase)) {
    // The provider for *this* invocation (Issue #4109), not the process-wide
    // active one: a Quorum round drives three invocations naming their own.
    const preflightProvider = selectAgentProvider(
      options.agentProvider,
      options.env ? { env: options.env } : {},
    );
    // Detect a genuine operator override so the probe never second-guesses a
    // pinned phase. Model overrides cannot be detected by env-var presence:
    // `load_config` exports the *default* fable routing as `CLAUDE_MODEL_<PHASE>`,
    // so the reliable signal is the resolved model tier — if the phase no
    // longer resolves to fable, an operator moved it off the tier. Effort has
    // no default env export, so a call-site or env/config effort value is a
    // genuine pin.
    const effectiveModel = options.model ??
      preflightProvider.resolveModel(options.phase, options.env) ?? "";
    const routedToFable = modelFamily(effectiveModel) === "fable";
    const hasExplicitOverride = !routedToFable ||
      options.effort != null ||
      hasExplicitEffortOverride(options.phase, options.env);
    const fableVerdict = readFableAvailability(options.cwd ?? ".");
    const applied = applyFablePreflightRouting(
      options,
      fableVerdict,
      hasExplicitOverride,
      preflightProvider,
      options.env,
    );
    options = applied.options;
    preflightDegraded = applied.routing.degraded;
    preflightDegradedReason = applied.routing.reason;
    if (preflightDegraded) {
      options.logger?.warn(
        `Fable unavailable (pre-flight probe): rerouting phase ` +
          `"${options.phase}" to --model opus --effort max ` +
          `(run flagged degraded).`,
      );
    }
    // Loud about the gap rather than silent (Issue #3234): under an agent with
    // no Fable tier the outage reroutes nothing, once per provider per process.
    warnProviderHasNoFableTier(
      preflightProvider,
      options.phase,
      fableVerdict,
      options.logger,
      options.env,
    );
  }

  /**
   * Id of the provider the last invocation actually ran (Issue #4109), stamped
   * onto every result so retries and model fallbacks stay attributed to the
   * agent that produced them. Call-scoped, so a concurrent call naming another
   * provider cannot disturb it.
   */
  let invokedProvider: string | undefined;

  /**
   * Extension telemetry from the last invocation (Issue #4298), stamped onto
   * every result so the honest timeout wording survives the retry wrapper.
   * Absent while the feature is off, and before the first invocation.
   */
  let invokedExtensions: ExtensionTelemetry | undefined;

  // Issue #3648: call-scoped invocation budget. `retryCount` and
  // `totalWaitTime` are deliberately reset on each fallback rung so each model
  // tier gets a fresh backoff, which means neither bounds the total spend of
  // the call. This counter never resets, and rides out on every result
  // (`invocationsBilled`) so a caller making a second call — the execute
  // phase's credential switch, Issue #1670 — can spend what is left of the
  // budget rather than a fresh one.
  let totalInvocations = 0;
  const invocationStats: (RunStats | undefined)[] = [];

  /**
   * The last invocation's normalised decode and classification (Issue #1695),
   * stamped onto every result the retry wrapper builds for itself — a
   * rate-limit give-up, a fallback exhaustion, an ordinary failure — so the
   * contract survives the wrapper the way the provider id does. A result that
   * already carries its own (the invocation's own value, returned verbatim)
   * keeps it.
   */
  let invokedAgentOutput: AgentDecodedOutput | undefined;
  let invokedAgentFailure: AgentFailure | undefined;

  /**
   * Thread the pre-flight degraded flag, the invoked provider, the extension
   * telemetry and what this call billed onto a run result. The degraded
   * fields stay absent when the reroute did not fire, so a normal run's
   * result shape is otherwise unchanged.
   */
  const withPreflight = (value: ClaudeRunResult): ClaudeRunResult => ({
    ...(invokedAgentOutput ? { agentOutput: invokedAgentOutput } : {}),
    ...(invokedAgentFailure ? { agentFailure: invokedAgentFailure } : {}),
    ...value,
    invocationsBilled: totalInvocations,
    ...(options.captureInvocationStats ? { invocationStats } : {}),
    ...(invokedProvider ? { provider: invokedProvider } : {}),
    ...(invokedExtensions ? { extensions: invokedExtensions } : {}),
    ...(preflightDegraded
      ? { preflightDegraded: true, preflightDegradedReason }
      : {}),
  });

  // Track the current effective options (may be mutated on fallback)
  let currentOptions = { ...options };
  let fallbackModel: string | undefined;
  // Start below a tier that is on a model-scoped usage cooldown (Issue #5086):
  // a previous phase hit "You've reached your Fable limit", so re-probing it
  // would only burn another invocation before stepping down.
  if (enableFallback) {
    const cooldownDir = resolveSignalDir(
      currentOptions.cwd,
      currentOptions.workDir,
    );
    if (cooldownDir) {
      const requested = resolveCurrentModel(
        currentOptions.model,
        currentOptions.phase,
        currentOptions.agentProvider,
        currentOptions.env,
      );
      const cooldownProvider = selectAgentProvider(
        currentOptions.agentProvider,
        currentOptions.env ? { env: currentOptions.env } : {},
      ).id;
      if (requested) {
        const start = await firstModelNotCooling(
          cooldownDir,
          cooldownProvider,
          requested,
          clock.now(),
          (m) => {
            const r = attemptModelFallback(
              m,
              true,
              currentOptions.agentProvider,
            );
            return r.ok ? r.cheaperModel : null;
          },
        );
        if (!start.ok) {
          currentOptions.logger?.warn(
            `[model-cooldown] could not read the model usage cooldown store; running the requested model "${requested}": ${start.error.message}`,
          );
        } else if (start.value.skipped.length > 0) {
          const until = await readActiveModelCooldown(
            cooldownDir,
            cooldownProvider,
            requested,
            clock.now(),
          );
          fallbackModel = start.value.model;
          currentOptions = {
            ...currentOptions,
            model: start.value.model,
            fallbackFrom: requested,
          };
          currentOptions.logger?.info(
            `[model-cooldown] ${
              modelFamily(requested) ?? requested
            } is on a model-scoped usage cooldown until ${
              until.ok && until.value
                ? new Date(until.value.untilEpochMs).toISOString()
                : "its window ends"
            } — starting on "${start.value.model}" on the same provider (Issue #5086).`,
          );
        }
      }
    }
  }
  // Providers this invocation moved away from after a model refusal
  // (Issue #4034), so the configured fallback walk never revisits one.
  const providersRefusedModel: string[] = [];

  /**
   * The run-end result: this ladder was stopped by the worker, not by the
   * API. Shared by the cancelled-ladder and terminating-flag branches so the
   * two cannot drift; `reason` is what the caller is told in the log.
   */
  const terminatedRunResult = (reason: string): Result<ClaudeRunResult> => {
    currentOptions.logger?.warn(reason);
    return {
      ok: true,
      value: withPreflight({
        exitCode: 143,
        rawExitCode: 143,
        output: "",
        timedOut: false,
        terminated: true,
        fallbackModel,
      }),
    };
  };
  let retryCount = 0;
  let totalWaitTime = 0;
  let waitInterval = initialWaitInterval;
  while (true) {
    // This ladder was cancelled (Issue #1667): a watchdog abandoned the
    // handler while the loop slept between attempts. Checked ahead of the
    // process-global flag because a handler abandonment clears that flag
    // (`keepTerminating: false`, Issue #55) the moment the abandoned agents
    // are dead — this signal is the one that stays true for this ladder.
    // First in the loop, ahead of the invocation budget, so an abandoned
    // ladder always reports the run-end shape rather than a give-up.
    if (ladderSignal.aborted) {
      return terminatedRunResult(
        "Retry ladder cancelled (agent runs terminating) — not launching " +
          "the agent (no retry, no wait).",
      );
    }
    if (totalInvocations >= maxTotalInvocations) {
      currentOptions.logger?.error(
        `Invocation budget exhausted: ${totalInvocations} billed ` +
          `\`claude\` invocations reached the call ceiling of ` +
          `${maxTotalInvocations} (Issue #3648). Giving up.`,
      );
      currentOptions.logger?.security?.(
        "INVOCATION_BUDGET_EXHAUSTED",
        `total_invocations=${totalInvocations} max=${maxTotalInvocations}`,
      );
      return {
        ok: true,
        value: withPreflight({
          exitCode: 2,
          output: "",
          timedOut: false,
          fallbackModel,
        }),
      };
    }
    // The worker is terminating agent runs (run end, handler abandonment,
    // shutdown — Issue #4369): never spawn another agent from a retry loop.
    if (agentRunsTerminating) {
      return terminatedRunResult(
        "Agent runs are terminating — not launching the agent " +
          "(no retry, no wait).",
      );
    }
    totalInvocations++;
    const result = await runClaudeWithTimeout(currentOptions);
    if (options.captureInvocationStats) {
      invocationStats.push(result.ok ? result.value.runStats : undefined);
    }

    if (!result.ok) {
      return {
        ok: false,
        error: result.error,
      };
    }
    if (result.value.terminated) {
      // Killed by our own cleanup/abandonment, not by the API (Issue #4369):
      // the output tail may well contain "rate limit"/"exceeded" from the
      // agent's own tool output, so it must never reach detectRateLimit.
      currentOptions.logger?.warn(
        `Agent terminated (SIGTERM, exit ${
          result.value.rawExitCode ?? 143
        }) — the run is ending; no retry, no wait.`,
      );
      return { ok: true, value: withPreflight(result.value) };
    }
    if (result.value.externalSigterm) {
      // Issue #46: a SIGTERM the worker never requested — an external kill.
      // Surface it like the SIGKILL path (stderr tail, elapsed, kill
      // diagnostics) instead of accepting it as run-end; the execute phase
      // then fails the phase (not `continue`) and the bounded infrastructure
      // retry applies.
      const stderrTail = redactedLineTail(
        (result.value.stderr ?? "").trim(),
        STDERR_TAIL_LINES,
      );
      const elapsedSeconds = Math.round(
        (result.value.runStats?.wallClockMs ?? 0) / 1000,
      );
      currentOptions.logger?.warn(
        `Agent killed by an external SIGTERM (exit ${
          result.value.rawExitCode ?? 143
        }) after ${elapsedSeconds}s — the worker did not request this ` +
          `shutdown` +
          (stderrTail ? `; stderr tail:\n${stderrTail}` : " (stderr empty)") +
          (result.value.killDiagnostics
            ? `\nKill diagnostics:\n${result.value.killDiagnostics}`
            : ""),
      );
      currentOptions.logger?.security?.(
        "AGENT_KILLED",
        `raw_exit_code=${
          result.value.rawExitCode ?? 143
        } external_sigterm=true`,
      );
      return { ok: true, value: withPreflight(result.value) };
    }

    const {
      exitCode,
      rawExitCode,
      output,
      stderr,
      timedOut,
      timeoutReason,
      runStats,
    } = result.value;
    invokedProvider = result.value.provider ?? invokedProvider;
    invokedExtensions = result.value.extensions ?? invokedExtensions;
    invokedAgentOutput = result.value.agentOutput ?? invokedAgentOutput;
    // Cleared, not carried, when this invocation did not fail: a stale
    // failure from a previous attempt must never describe a later success.
    invokedAgentFailure = result.value.agentFailure;

    if (invokedAgentFailure?.category === "turn-limit") {
      return {
        ok: false,
        error: new AgentTurnLimitError(
          invokedAgentFailure.message,
          withPreflight(result.value),
        ),
      };
    }

    // Out of memory (Issue #2741, parent #2721) — TERMINAL. Checked first,
    // before the timeout and rate-limit paths, for two reasons:
    //   1. An OOM's "heap limit" wording matches the secondary rate-limit
    //      pattern (`/(try again|retry|limit)/i`), so without this short-circuit
    //      the run would be paused-and-retried — waiting cannot reclaim memory.
    //   2. A `137` exit (128 + 9, SIGKILL — the Linux OOM-killer) would
    //      otherwise be lumped in with timeouts by the branch below.
    // A genuine watchdog timeout (`timedOut === true`) is a real timeout
    // regardless of output, so OOM reclassification only fires when the
    // watchdog did NOT trip and the exit is non-zero: a `137` with memory
    // evidence becomes OOM, while a `137` without it keeps timeout semantics.
    // Both streams are scanned (Issue #4237): a Node/V8 heap abort prints
    // its FATAL ERROR to STDERR, and scanning stdout alone misclassified
    // the agent's own heap ceiling as an external SIGKILL.
    // The provider's own structured error messages join the scan surface
    // (Issue #1695): a CLI whose refusal never reaches `output` — Codex says
    // it in a `turn.failed` event, not in prose — would otherwise be read as
    // an ordinary failure. Additive: for Claude the same words are already in
    // `output`, so every existing classification is unchanged.
    const structuredEvidence = (result.value.agentOutput?.errors ?? [])
      .map((error) => error.message)
      .join("\n");
    const scanSurface = `${output}\n${stderr ?? ""}\n${structuredEvidence}`;

    if (
      exitCode !== 0 && !timedOut &&
      detectOutOfMemory(scanSurface, errorScanTailLines)
    ) {
      currentOptions.logger?.warn(
        `Out of memory detected (exit code: ${exitCode}). Terminal — no retry, no wait.`,
      );
      currentOptions.logger?.security?.(
        "OUT_OF_MEMORY",
        `exit_code=${exitCode}`,
      );
      return {
        ok: true,
        value: withPreflight({
          exitCode: OOM_EXIT_CODE,
          rawExitCode,
          output,
          timedOut: false,
          outOfMemory: true,
          fallbackModel,
          runStats,
        }),
      };
    }

    // Timeout — return immediately. ONLY a genuine watchdog fire is a
    // timeout (Issue #4202): the old `exitCode === 124 || exitCode === 137`
    // arms remapped a self-exited 124 and a bare SIGKILL onto the timeout
    // code, destroying the evidence — observed live, a VM OOM-kill at 539 s
    // of a 3600 s budget was reported as "timed out".
    if (timedOut) {
      const diagnostics = captureTimeoutDiagnostics(
        output,
        "claude execution",
      );
      return {
        ok: true,
        value: withPreflight({
          exitCode: TIMEOUT_EXIT_CODE,
          rawExitCode,
          output,
          timedOut: true,
          timeoutReason,
          // A scheduled release wears the same watchdog and exit status as a
          // genuine timeout (Issue #424) — without this the phase could only
          // guess, and guessed "the issue ran out of time".
          ...(result.value.scheduledRelease
            ? { scheduledRelease: result.value.scheduledRelease }
            : {}),
          ...(result.value.finishDeadline ? { finishDeadline: true } : {}),
          // Carry the #4254 evidence: a late-firing watchdog and an
          // abandoned post-kill wait must survive into the diagnostics.
          ...(result.value.watchdogLateSeconds !== undefined
            ? { watchdogLateSeconds: result.value.watchdogLateSeconds }
            : {}),
          // Why the call-storm guard stopped the run (Issue #2230), so the
          // failure reason can name the loop rather than blame the clock.
          ...(result.value.stallReason
            ? { stallReason: result.value.stallReason }
            : {}),
          ...(result.value.killIncompleteSeconds !== undefined
            ? { killIncompleteSeconds: result.value.killIncompleteSeconds }
            : {}),
          diagnostics,
          fallbackModel,
          runStats,
        }),
      };
    }

    // SIGKILL with no watchdog and no memory evidence (the OOM branch above
    // already claimed 137-with-evidence): report the kill faithfully
    // (Issue #4202). Terminal here — waiting cannot un-kill a process, and
    // the phase-level infrastructure retry (#1550) owns the one bounded
    // retry, because transient memory pressure may have passed.
    if (exitCode === 137) {
      // Redacted before the cut (Issue #1257): this tail is logged and reaches
      // the failure comment, and it had no redaction at all.
      const stderrTail = redactedLineTail(
        (stderr ?? "").trim(),
        STDERR_TAIL_LINES,
      );
      // Read the memory pressure now, at the kill (Issue #4374): the
      // reading is the OOM evidence the release comment and the auto-filed
      // issue carry, and the phase's retry decision consults it.
      const memoryPressureAtKill = await readMemoryPressureAtKill(
        currentOptions.probeMemoryPressure,
      );
      currentOptions.logger?.warn(
        `Claude exited 137 (SIGKILL) with no watchdog firing — killed ` +
          `externally; memory pressure: ${
            describeMemoryPressure(memoryPressureAtKill)
          }.` +
          (stderrTail ? ` stderr tail:\n${stderrTail}` : " (stderr empty)"),
      );
      currentOptions.logger?.security?.(
        "AGENT_KILLED",
        `raw_exit_code=${rawExitCode ?? exitCode} ${
          memoryPressureLogFields(memoryPressureAtKill)
        }`,
      );
      // The evidence the operator asks for at a kill (Issue #4382): who
      // held the memory, and whether the kernel says it was an OOM.
      const killDiagnostics = result.value.killDiagnostics;
      if (killDiagnostics) {
        currentOptions.logger?.warn(`Kill diagnostics:\n${killDiagnostics}`);
      }
      return {
        ok: true,
        value: withPreflight({
          exitCode: 137,
          rawExitCode,
          output,
          stderr,
          timedOut: false,
          killed: true,
          memoryPressureAtKill,
          ...(killDiagnostics ? { killDiagnostics } : {}),
          diagnostics: captureTimeoutDiagnostics(
            output,
            "claude execution (killed: SIGKILL, no watchdog)",
          ),
          fallbackModel,
          runStats,
        }),
      };
    }

    if (exitCode !== 0) {
      // Model unavailable / not permitted (Issue #2724) — e.g. a top-tier
      // model suspended or removed. This is checked BEFORE the rate-limit
      // path: such an error is terminal for the current model (retrying it is
      // futile), and its wording can incidentally match the secondary
      // rate-limit pattern, which would otherwise route it into the
      // wait-and-retry loop. Fall back to the next-best model immediately,
      // with no wait.
      // Both streams (Issue #4315) plus the provider's structured error
      // messages (Issue #1695): the CLI writes its refusals to stderr, and
      // with no stream-json `result` line stdout is empty — scanning stdout
      // alone made every stderr-only refusal an "unknown" failure.
      const bothStreams = scanSurface;

      // The CLI refused the session id (Issue #204) — checked first because it
      // is a start-up failure: the process died before any model call, so
      // nothing downstream (rate limit, model availability) can be read from
      // this output. The remedy is the flags, not the model or a wait: drop
      // them and retry once. Clearing the state is also what bounds the retry —
      // a second refusal has no session flags left to blame and falls through
      // to the ordinary failure path. Loud, because the run continues without
      // CLI session continuity and the caller must see that in the log.
      // Issue #4147 widens "refused" to "unusable": a resume of a transcript
      // that is gone (`No conversation found with session ID`) or one whose
      // size thrashes autocompaction fails at the same point, before the
      // task's work, and the same fresh retry is the remedy.
      if (
        currentOptions.sessionResumeState &&
        detectResumedSessionUnusable(bothStreams, errorScanTailLines)
      ) {
        const rejectedId = currentOptions.sessionResumeState.sessionId;
        const rejectingProviderName = selectAgentProvider(
          currentOptions.agentProvider,
          currentOptions.env ? { env: currentOptions.env } : {},
        ).displayName;
        currentOptions.logger?.warn(
          `${rejectingProviderName} refused session "${rejectedId}" ` +
            `and exited ${exitCode} without running. ` +
            `Retrying once without it — this run loses CLI ` +
            `session continuity (Issues #204, #1580).`,
        );
        currentOptions.logger?.security?.(
          "INVALID_SESSION_ID",
          `exit_code=${exitCode} session_id=${rejectedId}`,
        );
        currentOptions = { ...currentOptions, sessionResumeState: undefined };
        continue;
      }

      if (detectModelUnavailable(bothStreams, errorScanTailLines)) {
        const currentModel = resolveCurrentModel(
          currentOptions.model,
          currentOptions.phase,
          currentOptions.agentProvider,
          currentOptions.env,
        );
        const fallbackResult = attemptModelFallback(
          currentModel,
          enableFallback,
          currentOptions.agentProvider,
        );

        if (fallbackResult.ok) {
          fallbackModel = fallbackResult.cheaperModel;
          // Record the pre-fallback model so the post-fallback credit-log
          // entry carries the original→cheaper transition (Issue #2707).
          currentOptions = {
            ...currentOptions,
            model: fallbackModel,
            fallbackFrom: currentModel,
          };
          currentOptions.logger?.warn(
            `Model "${currentModel}" unavailable or not permitted (exit code: ${exitCode}). Falling back to "${fallbackModel}" without waiting.`,
          );
          currentOptions.logger?.security?.(
            "MODEL_UNAVAILABLE",
            `from=${currentModel} to=${fallbackModel} exit_code=${exitCode}`,
          );

          // Reset retry state for the new model tier. No wait — the previous
          // model is gone, not throttled.
          retryCount = 0;
          totalWaitTime = 0;
          waitInterval = initialWaitInterval;
          continue;
        }

        // No cheaper model on this provider. A Codex built-in default that a
        // ChatGPT login refused is first retried once without --model
        // (Issue #4221). Otherwise a refusal is terminal for the provider — a
        // ChatGPT login that does not offer a model never will (Issue #4019) —
        // so the configured `agent_provider_fallback` is the remedy (Issue
        // #4034). Only the health gate consulted it before, and a phase whose
        // model the provider refused gave up every cycle while a healthy
        // alternative stood idle. The fallback resolves its own model: the
        // refused id names the old provider's catalogue, and a session id
        // belongs to the CLI that recorded it.
        const refusingDescriptor = selectAgentProvider(
          currentOptions.agentProvider,
          currentOptions.env ? { env: currentOptions.env } : {},
        );
        // (Issue #4221) A ChatGPT login refused a built-in default: retry once
        // on the same provider with the CLI's own default, before any switch.
        // A second refusal falls through to the switch: the refused default now
        // resolves to no model, so adaptAfterModelRefusal returns false.
        // An explicit request model is never dropped: only a routed default.
        if (
          !currentOptions.model &&
          refusingDescriptor.adaptAfterModelRefusal?.(
            currentModel,
            currentOptions.phase,
            currentOptions.env,
          )
        ) {
          currentOptions.logger?.info(
            `[model-adaptation] ${refusingDescriptor.id} refused built-in default model "${currentModel}" — retrying once with the CLI default model (Issue #4221).`,
          );
          currentOptions = { ...currentOptions, model: undefined };
          retryCount = 0;
          totalWaitTime = 0;
          waitInterval = initialWaitInterval;
          continue;
        }
        const refusingProvider = refusingDescriptor.id;
        // A caller that pinned the provider (an orchestration role call,
        // Issue #4986) never consults agent_provider_fallback: the pinned
        // provider passed the caller's checks and another one did not.
        if (!enableProviderFallback) {
          currentOptions.logger?.warn(
            `[provider-fallback] ${refusingProvider} refused model ` +
              `"${currentModel}" — the caller pinned the provider, so ` +
              `agent_provider_fallback is not consulted (Issue #4986).`,
          );
        }
        const nextProvider = enableProviderFallback
          ? providerAfterModelRefusal(
            configuredProviderFallbackPolicy(),
            refusingProvider,
            providersRefusedModel,
          )
          : undefined;
        if (nextProvider) {
          providersRefusedModel.push(refusingProvider);
          currentOptions.logger?.warn(
            `[provider-fallback] ${refusingProvider} refused model ` +
              `"${currentModel}" and has no cheaper model — retrying on ` +
              `${nextProvider} from agent_provider_fallback (Issue #4034).`,
          );
          currentOptions = {
            ...currentOptions,
            agentProvider: nextProvider,
            model: undefined,
            sessionResumeState: undefined,
          };
          retryCount = 0;
          totalWaitTime = 0;
          waitInterval = initialWaitInterval;
          continue;
        }

        // No cheaper model and no fallback provider — give up rather than
        // re-run an unavailable model. Name the provider when it has no
        // ladder at all (Issue #365), so "no downgrade attempted" is visible
        // rather than inferred.
        warnNoModelLadder(fallbackResult, currentModel, currentOptions.logger);
        currentOptions.logger?.error(
          `Model "${currentModel}" unavailable and no cheaper fallback available (${fallbackResult.reason}). Giving up.`,
        );
        return {
          ok: true,
          value: withPreflight({
            exitCode,
            rawExitCode,
            output,
            timedOut: false,
            fallbackModel,
            runStats,
          }),
        };
      }

      // Model-scoped usage limit (Issue #5086): the CLI names a tier ("You've
      // reached your Fable limit"), so only that tier is spent. Step down the
      // ladder on the SAME provider, record a model-scoped cooldown, and write
      // NO provider pause. Checked BEFORE the account-wide branch below because
      // a weekly-worded Fable cap also matches `weekly limit` there.
      const scopedFamily = detectModelScopedUsageLimit(
        bothStreams,
        errorScanTailLines,
      );
      if (scopedFamily !== null) {
        const currentModel = resolveCurrentModel(
          currentOptions.model,
          currentOptions.phase,
          currentOptions.agentProvider,
          currentOptions.env,
        );
        const nowMs = clock.now();
        const scopedResetMs = parseUsageLimitReset(bothStreams, nowMs);
        const cooldownSeconds = Math.min(
          scopedResetMs !== null
            ? Math.max(60, Math.ceil((scopedResetMs - nowMs) / 1000))
            : USAGE_LIMIT_DEFAULT_WAIT_SECONDS,
          USAGE_LIMIT_MAX_WAIT_SECONDS,
        );
        const invokingProvider = selectAgentProvider(
          currentOptions.agentProvider,
          currentOptions.env ? { env: currentOptions.env } : {},
        ).id;
        const cooldownDir = resolveSignalDir(
          currentOptions.cwd,
          currentOptions.workDir,
        );
        if (cooldownDir) {
          const recorded = await recordModelUsageCooldown(cooldownDir, {
            provider: invokingProvider,
            model: scopedFamily,
            untilEpochMs: nowMs + cooldownSeconds * 1000,
            nowMs,
          });
          if (!recorded.ok) {
            currentOptions.logger?.warn(
              `Could not record model usage cooldown: ${recorded.error.message}`,
            );
          }
        }
        currentOptions.logger?.security?.(
          "MODEL_USAGE_LIMIT",
          `exit_code=${exitCode} family=${scopedFamily} cooldown_seconds=${cooldownSeconds}`,
        );
        const scopedFallback = attemptModelFallback(
          currentModel,
          enableFallback,
          currentOptions.agentProvider,
        );
        const familyLabel = scopedFamily.charAt(0).toUpperCase() +
          scopedFamily.slice(1);
        if (scopedFallback.ok) {
          fallbackModel = scopedFallback.cheaperModel;
          currentOptions.logger?.warn(
            `[model-cooldown] ${familyLabel} usage limit reached on "${currentModel}" (model-scoped, not account-wide) — retrying on "${fallbackModel}" on the same provider; no provider pause written (Issue #5086).`,
          );
          currentOptions = {
            ...currentOptions,
            model: fallbackModel,
            fallbackFrom: currentModel,
          };
          retryCount = 0;
          totalWaitTime = 0;
          waitInterval = initialWaitInterval;
          continue;
        }
        warnNoModelLadder(
          scopedFallback,
          currentModel,
          currentOptions.logger,
        );
        currentOptions.logger?.error(
          `${familyLabel} usage limit reached on "${currentModel}" (model-scoped) and no cheaper model is available (${scopedFallback.reason}); no provider pause is written (Issue #5086).`,
        );
        return {
          ok: true,
          value: withPreflight({
            exitCode,
            rawExitCode,
            output,
            stderr,
            timedOut: false,
            fallbackModel,
            runStats,
          }),
        };
      }

      // Subscription usage limit (Issue #4315) — TERMINAL for this call,
      // checked before the rate-limit branch. The 5-hour/weekly window is
      // account-wide: retrying burns it further and a model downgrade bills
      // the same window, so there is no fallback ladder here. The durable
      // signal (WORK_DIR, not cwd) tells run_core and every other worker on
      // the volume to pause until the parsed reset — or an hour when the
      // message carries no time.
      if (detectUsageLimit(bothStreams, errorScanTailLines)) {
        const resetMs = parseUsageLimitReset(bothStreams);
        // Issue #333: cap the pause so an extended quota is picked up within
        // the hour, whatever the stated reset. The reset is reported, not
        // slept on.
        const untilResetSeconds = resetMs !== null
          ? Math.max(60, Math.ceil((resetMs - clock.now()) / 1000))
          : USAGE_LIMIT_DEFAULT_WAIT_SECONDS;
        const waitSeconds = Math.min(
          untilResetSeconds,
          USAGE_LIMIT_MAX_WAIT_SECONDS,
        );
        currentOptions.logger?.error(
          `Claude usage limit reached (subscription window) — exit code ` +
            `${exitCode}. Not retrying and not falling back (every model ` +
            `bills the same window). Pausing agent work for ${waitSeconds}s` +
            // Issue #333: say what the message actually said. This used to
            // claim "no reset time in the message" against a message reading
            // `resets Aug 25, 1am (UTC)`, which is what hid the missing
            // dated-form parse for a day and a half.
            (resetMs === null
              ? " (the message carried no parseable reset time)"
              : waitSeconds < untilResetSeconds
              ? ` — the window reopens in ${
                formatCoarseDuration(untilResetSeconds)
              } (${
                new Date(resetMs).toISOString()
              }); re-probing every ${waitSeconds}s in case the quota is extended`
              : ` (until ${new Date(resetMs).toISOString()})`) +
            ".",
        );
        currentOptions.logger?.security?.(
          "USAGE_LIMIT",
          `exit_code=${exitCode} wait_seconds=${waitSeconds}`,
        );
        const signalDir = resolveSignalDir(
          currentOptions.cwd,
          currentOptions.workDir,
        );
        if (signalDir) {
          // Issue #333: carry the true reset beside the capped wait, so the
          // FLEET report can say "no quota until Tuesday" rather than only
          // "unhealthy".
          const signalResult = await writeRateLimitSignal(
            signalDir,
            waitSeconds,
            resetMs ?? undefined,
            "usage",
            // Issue #2002: the credential that ran out, never its value.
            {
              provider: "claude",
              credentialLabel: heldProviderCredentialLabel("claude"),
            },
          );
          if (!signalResult.ok) {
            currentOptions.logger?.warn(
              `Could not write usage-limit signal: ${signalResult.error.message}`,
            );
          }
        }
        return {
          ok: true,
          value: withPreflight({
            exitCode: 2,
            rawExitCode,
            output,
            stderr,
            timedOut: false,
            fallbackModel,
            runStats,
            usageLimit: {
              waitSeconds,
              ...(resetMs !== null ? { resetEpochMs: resetMs } : {}),
            },
          }),
        };
      }

      // Check for rate limiting on non-zero exit — the provider's refusal
      // only, never the agent's own transcript (Issue #4114).
      const rateLimited = rateLimitEvidence(
        invokedAgentFailure,
        `${stderr ?? ""}\n${structuredEvidence}`,
        errorScanTailLines,
      );

      if (rateLimited !== undefined) {
        retryCount++;
        currentOptions.logger?.warn(
          `Credits exhausted or rate limited (exit code: ${exitCode}): ${rateLimited}`,
        );
        currentOptions.logger?.security?.(
          "RATE_LIMIT",
          `retry_count=${retryCount} max_retries=${maxRetries} total_wait=${totalWaitTime}s max_wait=${maxWaitSeconds}s`,
        );

        // The next wait, jittered (±30%, Issue #1073), decided *before* the
        // exhaustion check so the ladder can give up rather than schedule a
        // wait that reaches its ceiling (Issue #1667). The old code clamped
        // the wait down to whatever budget remained, so a 375 s wait followed
        // by a 225 s one put the next attempt at exactly the 600 s
        // `maxWaitSeconds` — the handler watchdog's own budget — and the
        // watchdog abandoned the ladder instead of the ladder giving up.
        const jitteredWait = applyJitter(waitInterval);
        const waitBudgetExhausted =
          totalWaitTime + jitteredWait >= maxWaitSeconds;

        // When retries or wait time exhausted, attempt model fallback (Issue #1113)
        if (retryCount > maxRetries || waitBudgetExhausted) {
          const currentModel = resolveCurrentModel(
            currentOptions.model,
            currentOptions.phase,
            currentOptions.agentProvider,
            currentOptions.env,
          );
          const fallbackResult = attemptModelFallback(
            currentModel,
            enableFallback,
            currentOptions.agentProvider,
          );

          if (fallbackResult.ok) {
            fallbackModel = fallbackResult.cheaperModel;
            // Record the pre-fallback model so the post-fallback credit-log
            // entry carries the original→cheaper transition (Issue #2707).
            currentOptions = {
              ...currentOptions,
              model: fallbackModel,
              fallbackFrom: currentModel,
            };
            currentOptions.logger?.info(
              `Model fallback: downgrading from "${currentModel}" to "${fallbackModel}" after rate limit exhaustion.`,
            );

            // Reset retry state for the new model tier
            retryCount = 0;
            totalWaitTime = 0;
            waitInterval = initialWaitInterval;
            continue;
          }

          // No fallback available — give up. A provider with no ladder is
          // named once (Issue #365) rather than left to look like a run that
          // was already on the cheapest tier.
          warnNoModelLadder(
            fallbackResult,
            currentModel,
            currentOptions.logger,
          );
          const reason = retryCount > maxRetries
            ? `Rate limit retry count exceeded (${retryCount} > ${maxRetries}).`
            : `Rate limit wait budget exhausted (${totalWaitTime}s waited; ` +
              `the next ${jitteredWait}s wait would reach the ` +
              `${maxWaitSeconds}s ceiling).`;
          currentOptions.logger?.error(
            `${reason} No cheaper model available (${fallbackResult.reason}). Giving up.`,
          );
          return {
            ok: true,
            value: withPreflight({
              exitCode: 2,
              rawExitCode,
              output,
              timedOut: false,
              fallbackModel,
              runStats,
            }),
          };
        }

        // Signal other workers on this machine about the rate limit. The
        // signal lives in WORK_DIR (Issue #4315): it used to be written to
        // cwd — the per-issue clone — which run_core never reads, and the
        // main execute path passed no cwd at all, so it was never written.
        const rateSignalDir = resolveSignalDir(
          currentOptions.cwd,
          currentOptions.workDir,
        );
        if (rateSignalDir) {
          const signalResult = await writeRateLimitSignal(
            rateSignalDir,
            jitteredWait,
            undefined,
            "usage",
            // Issue #2002: the credential that ran out, never its value.
            {
              provider: "claude",
              credentialLabel: heldProviderCredentialLabel("claude"),
            },
          );
          if (!signalResult.ok) {
            currentOptions.logger?.warn(
              `Could not write rate-limit signal: ${signalResult.error.message}`,
            );
          }
        }

        currentOptions.logger?.info(
          `Retry ${retryCount} of ${maxRetries}. Waiting ${jitteredWait}s (jittered from ${waitInterval}s, total waited: ${totalWaitTime}s, max: ${maxWaitSeconds}s)...`,
        );

        await clock.sleep(jitteredWait * 1000, ladderSignal);
        // Cancelled mid-sleep (Issue #1667): back to the top, where the
        // signal check returns the run-end shape. The wait is neither
        // recorded nor counted — it was not served.
        if (ladderSignal.aborted) continue;
        // Issue #855: this ladder sleeps in-process, inside a claimed run.
        // Without recording it, an hour spent waiting on the model's own
        // rate limit reads as an hour of work and `usage_blocked` stays 0.
        recordInRunBlockedSeconds("usage_blocked", jitteredWait);
        totalWaitTime += jitteredWait;
        waitInterval *= 2; // Exponential backoff
        continue;
      }

      // Non-rate-limit failure (Issue #35): the old log said only the exit
      // status and dropped the captured stderr, so a transient start-up
      // refusal was indistinguishable from a mid-run crash and its cause was
      // lost. See buildClaudeFailureLog.
      currentOptions.logger?.warn(
        buildClaudeFailureLog({
          exitCode,
          stderr: stderr ?? "",
          output,
          wallClockMs: runStats?.wallClockMs ?? 0,
        }),
      );
      return {
        ok: true,
        value: withPreflight(
          {
            exitCode,
            rawExitCode,
            output,
            timedOut: false,
            fallbackModel,
            runStats,
          },
        ),
      };
    }

    // Success
    return {
      ok: true,
      value: withPreflight(
        {
          exitCode: 0,
          rawExitCode,
          output,
          timedOut: false,
          fallbackModel,
          runStats,
        },
      ),
    };
  }
}

// ---------------------------------------------------------------------------
// Health check (Issue #387)
// ---------------------------------------------------------------------------

/**
 * Pre-flight health check to verify Claude CLI is responsive.
 *
 * Runs a trivial prompt with a short timeout to detect rate limiting
 * or authentication issues BEFORE attempting real work.
 *
 * @param timeoutSeconds - Timeout for the health check (default: 30)
 * @param logger - Optional logger
 * @param agentProvider - Provider to probe for this call only (Issue #4109);
 *   omit for the active provider.
 * @param agentBinaryPath - Explicit path to the agent binary (Issue #959);
 *   omit and the provider's binary name is resolved on `PATH`, as before.
 * @param model - Explicit model to probe (Issue #2059); omit for the phase's
 *   routed model.
 * @param runner - Injectable agent runner (test seam, Issue #3180); defaults
 *   to {@link runClaudeWithTimeout}.
 * @returns Health check result
 */
export async function checkClaudeHealth(
  timeoutSeconds: number = 30,
  logger?: Logger,
  agentProvider?: AgentProviderSelector,
  agentBinaryPath?: string,
  model?: string,
  runner: (
    options: RunClaudeOptions,
  ) => Promise<Result<ClaudeExecutionResult>> = runClaudeWithTimeout,
): Promise<HealthCheckResult> {
  // Resolve once, per call: the probe, the auth message and the log lines all
  // describe the same agent even while another provider is probed
  // concurrently (Issue #4109).
  const provider = selectAgentProvider(agentProvider);
  logger?.info(
    `Running ${provider.displayName} health check (${timeoutSeconds}s timeout)...`,
  );

  const result = await runner({
    prompt: "Respond with exactly: OK",
    timeoutSeconds,
    killAfterSeconds: 5,
    phase: "health",
    githubAccess: "none",
    logger,
    disallowedTools: [],
    agentProvider: provider,
    // An explicit model probes a specific tier rather than the phase's
    // routed one (Issue #2059's tier-adaptation probe); absent, the phase
    // routing decides exactly as before.
    ...(model ? { model } : {}),
    ...(agentBinaryPath ? { agentBinaryPath } : {}),
  });

  if (!result.ok) {
    // The run failed before the agent produced an exit code — e.g. the
    // runner could not create its temp or prompt files on a read-only root
    // filesystem. Log the cause here (Issue #3180): the non-zero-exit paths
    // below log their details, and this one used to log nothing, leaving
    // the operator only "health check failed — skipping cycle".
    const message = `Health check error: ${result.error.message}`;
    logger?.error(
      `${provider.displayName} health check could not run: ${message}`,
    );
    return { healthy: false, exitCode: 1, message };
  }

  const { exitCode, output, stderr } = result.value;

  if (exitCode === 0 && output.trim().length > 0) {
    logger?.info(
      `${provider.displayName} health check passed (${output.length} bytes output)`,
    );
    return {
      healthy: true,
      exitCode: 0,
      message: `${provider.displayName} is responsive`,
    };
  }

  // Build an accurate, evidence-based failure summary (Issue #1980). Replaces
  // the historical catch-all "rate-limited or unresponsive" warning that
  // discarded stderr and mis-attributed every failure mode to rate limiting.
  const summary = summariseHealthFailure(exitCode, output, stderr);

  // Auth errors keep their specific message + actionable instructions.
  if (summary.category === "auth") {
    // Provider-auth classification goes through the seam (Issue #4067), for
    // the provider this call probed rather than the process-wide active one
    // (Issue #4109).
    const actionable = provider.authActionableMessage();
    logger?.error(`${provider.displayName} requires login`);
    logger?.error(`ACTION REQUIRED: ${actionable}`);
    logger?.error(
      `Health check failed: exit=${exitCode} stderr=${summary.stderrPreview} stdout=${summary.stdoutPreview}`,
    );
    return { healthy: false, exitCode: 2, message: actionable };
  }

  logger?.warn(summary.message);
  logger?.warn(
    `Health check details: exit=${exitCode} stderr=${summary.stderrPreview} stdout=${summary.stdoutPreview}`,
  );

  // Rate/usage limited (Issue #4315): report it as such so the caller
  // pauses until the window resets instead of firing a fresh billed probe
  // every cycle — observed as ~120 probes/hour for the whole window.
  if (summary.category === "usage-limit" || summary.category === "rate-limit") {
    const resetMs = summary.category === "usage-limit"
      ? parseUsageLimitReset(`${output}\n${stderr}`)
      : null;
    const pauseSeconds = resetMs !== null
      ? Math.max(60, Math.ceil((resetMs - Date.now()) / 1000))
      : summary.category === "usage-limit"
      ? USAGE_LIMIT_DEFAULT_WAIT_SECONDS
      : 600;
    return {
      healthy: false,
      exitCode: 3,
      message: summary.message,
      pauseSeconds,
    };
  }

  // (Issue #4014) A provider whose CLI reports its refusal only as structured
  // events — Codex writes errors into its JSONL stream, not stderr — leaves
  // the text summariser above with nothing to classify, and the probe read as
  // a generic exit-1 failure that skipped the cycle for ever. The provider's
  // own classifier (Issue #1695) decoded those events onto the result; when
  // the text evidence was unclassifiable, its verdict stands in.
  const classified = result.value.agentFailure;
  if (classified?.category === "authentication") {
    // A structured auth refusal is the same verdict the text branch above
    // returns, reached without text evidence (Issue #4014).
    const actionable = provider.authActionableMessage();
    logger?.error(
      `${provider.displayName} requires login (structured refusal)`,
    );
    logger?.error(`ACTION REQUIRED: ${actionable}`);
    return { healthy: false, exitCode: 2, message: actionable };
  }
  if (
    classified &&
    (classified.category === "quota-exhausted" ||
      classified.category === "rate-limit" ||
      classified.category === "model-unavailable")
  ) {
    // The same failure classes the invocation-layer fallback policy fires on
    // (PROVIDER_OUTAGE_CLASSES): the health gate must probe the configured
    // alternatives rather than skip the cycle. Deliberately no `pauseSeconds`
    // — writing a usage signal for the provider would pause auto-mode claim
    // routing, defeating the fallback this verdict exists to reach.
    logger?.warn(classified.message);
    return {
      healthy: false,
      exitCode: 3,
      message: classified.message,
    };
  }

  return {
    healthy: false,
    exitCode: 1,
    message: summary.message,
  };
}

// ---------------------------------------------------------------------------
// Fable-availability probe (Issue #3230, parent #3217)
// ---------------------------------------------------------------------------

/** Injectable Claude runner for the Fable probe — test seam. */
export type FableProbeRunner = (
  options: RunClaudeOptions,
) => Promise<Result<ClaudeExecutionResult>>;

/**
 * Probe whether Fable 5 is currently reachable by running the trivial health
 * prompt with `--model fable` and classifying the outcome.
 *
 * Classification (deliberately optimistic — a transient error must never be
 * mistaken for "Fable removed"):
 *   - Exit 0 with output ⇒ **available**.
 *   - Non-zero *and* {@link detectModelUnavailable} matches (model-access / 403
 *     / suspended / export-control) ⇒ **unavailable**.
 *   - Any other failure (rate-limit, timeout, transient network, runner error)
 *     ⇒ **available** (not conclusive).
 *
 * @param timeoutSeconds - Timeout for the probe (default: 30)
 * @param logger - Optional logger
 * @param runner - Injectable Claude runner (default: runClaudeWithTimeout)
 * @returns The Fable-availability verdict
 */
export async function checkFableAvailable(
  timeoutSeconds: number = 30,
  logger?: Logger,
  runner: FableProbeRunner = runClaudeWithTimeout,
): Promise<FableAvailability> {
  logger?.info(`Probing Fable availability (${timeoutSeconds}s timeout)...`);

  const result = await runner({
    prompt: "Respond with exactly: OK",
    model: "fable",
    timeoutSeconds,
    killAfterSeconds: 5,
    phase: "health",
    githubAccess: "none",
    logger,
    disallowedTools: [],
  });

  if (!result.ok) {
    // Runner error (spawn failure etc.) — not conclusive. Optimistic.
    logger?.warn(
      `Fable probe inconclusive (runner error): ${result.error.message}. Assuming available.`,
    );
    return "available";
  }

  const { exitCode, output, stderr } = result.value;

  if (exitCode === 0 && output.trim().length > 0) {
    logger?.info("Fable probe: available");
    return "available";
  }

  // Scan both stdout and stderr — the CLI's model-access error may land on
  // either stream.
  const combined = `${output}\n${stderr ?? ""}`;
  if (detectModelUnavailable(combined)) {
    logger?.warn("Fable probe: unavailable (model-access failure)");
    return "unavailable";
  }

  // Rate-limit / timeout / other transient failure — not conclusive.
  logger?.warn(
    `Fable probe inconclusive (exit ${exitCode}). Assuming available.`,
  );
  return "available";
}

/** Options for {@link checkFableAvailability}. */
export interface CheckFableAvailabilityOptions {
  /** Directory containing the `.health_cache_fable` file. */
  workDir: string;
  /** Cache TTL in seconds (default: DEFAULT_HEALTH_CACHE_TTL). */
  ttlSeconds?: number;
  /** Timeout for the probe when it runs (default: 30). */
  timeoutSeconds?: number;
  /** Optional logger. */
  logger?: Logger;
  /** Injectable probe — test seam (default: checkFableAvailable). */
  probe?: (
    timeoutSeconds: number,
    logger?: Logger,
  ) => Promise<FableAvailability>;
  /** Injectable time source (default: Date.now). */
  now?: () => number;
}

/**
 * Cached Fable-availability read path (Issue #3230).
 *
 * Returns the cached verdict when the `.health_cache_fable` entry is still
 * fresh; otherwise runs {@link checkFableAvailable}, records the result for the
 * TTL, and returns it. Fable being unavailable only sets the cache — it never
 * throws, so callers can run it best-effort alongside the Claude health-check
 * cadence without risk of blocking the worker. A probe error is logged and
 * treated as `available` (optimistic).
 *
 * @param opts - Cache directory, TTL, and injectable probe/clock
 * @returns The Fable-availability verdict (never throws)
 */
export async function checkFableAvailability(
  opts: CheckFableAvailabilityOptions,
): Promise<FableAvailability> {
  const {
    workDir,
    ttlSeconds = DEFAULT_HEALTH_CACHE_TTL,
    timeoutSeconds = 30,
    logger,
    probe = checkFableAvailable,
    now,
  } = opts;

  const cached = readFableAvailability(workDir, ttlSeconds, now);
  if (cached !== "unknown") {
    return cached;
  }

  let verdict: FableAvailability;
  try {
    verdict = await probe(timeoutSeconds, logger);
  } catch (err) {
    logger?.warn(
      `Fable availability probe threw: ${
        err instanceof Error ? err.message : String(err)
      }. Assuming available.`,
    );
    verdict = "available";
  }

  const recorded = recordFableAvailability(
    workDir,
    verdict === "available",
    now,
  );
  if (!recorded.ok) {
    logger?.warn(
      `Failed to record Fable availability: ${recorded.error.message}`,
    );
  }

  return verdict;
}

// ---------------------------------------------------------------------------
// Content summarisation (Issue #43)
// ---------------------------------------------------------------------------

/**
 * Static system prompt for the summarise phase (Issue #2395).
 *
 * Carries the standardised summarisation instructions that are byte-identical
 * across every invocation, so the Claude CLI can route them through the
 * `--system-prompt` cache breakpoint. `summarise` runs on Haiku 4.5, whose
 * minimum cacheable prefix is 4,096 tokens (the Opus tier's is 512 since
 * Opus 5, and Opus 4.8's was 1,024 — see `docs/MODEL-AND-CACHING.md`, Issue
 * #2572). This constant is well below the Haiku floor on its own, but
 * structuring the call this way keeps the dynamic `content` out of the cached
 * prefix and lets the prefix cache as soon as it grows past the threshold or
 * the phase moves to a tier with a lower one.
 */
export const SUMMARISE_SYSTEM_PROMPT =
  `You are summarising a large GitHub issue or comment to reduce token usage.
Read the content and create a concise summary that:

1. Preserves ALL technical requirements and instructions
2. Keeps code snippets, file paths, and technical details intact
3. Maintains the original intent and action items
4. Removes verbose explanations, repeated information, and unnecessary context
5. Uses bullet points for clarity where appropriate

Output rules:
- Start with the summary itself, with no preamble such as "Here is a summary": the text stands in for the original content, so any framing reads as part of it
- Keep all code blocks and technical specifications
- Preserve any URLs, issue references, or file paths mentioned
- The summary should be self-contained and actionable

Output the summarised content and nothing else.`;

/**
 * Tools the summarise phase must NEVER call (Issue #1607).
 *
 * Summarisation is a text-in/text-out task: it needs no file write, no shell
 * and no sub-agent. The content it is handed is an issue or comment body of
 * unbounded origin, so the phase runs with the narrowest grant that still
 * does the job — mirroring `SECURITY_SCAN_DISALLOWED_TOOLS` in `security_scanner.ts` and adding
 * `Bash`, which the security scan needs for `gh issue create` and this phase
 * does not.
 *
 * Exported so tests can assert the runner was invoked with this exact set.
 */
export const SUMMARISE_DISALLOWED_TOOLS: readonly string[] = [
  "Bash",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Task",
  "WebFetch",
  "WebSearch",
  "EnterPlanMode",
  "ExitPlanMode",
];

/** Names the block this phase fences, for the integrity instruction. */
const SUMMARISE_UNTRUSTED_BLOCK = "the content to summarise";

/**
 * Build the user-prompt payload for `summariseLargeContent` (Issues #2395,
 * #1607).
 *
 * Carries only the dynamic content to be summarised, so the static
 * instructions in {@link SUMMARISE_SYSTEM_PROMPT} stay a stable, cacheable
 * prefix across invocations.
 *
 * The content is an issue or comment body of unbounded origin, so it is
 * fenced exactly as every other prompt builder fences untrusted text
 * (Issue #1607): {@link fenceUntrustedIssueText} scrubs delimiter-shaped and
 * HTML-comment-shaped forgeries and wraps what is left in this render's
 * CSPRNG boundary nonce, and {@link buildBoundaryIntegrityInstruction} names
 * that nonce so the model treats the span as data. It previously landed in
 * the prompt raw.
 *
 * `boundaryId` is injectable so tests can pin the nonce; production omits it
 * and a fresh nonce is minted per render. A malformed id is discarded rather
 * than adopted, so no caller can weaken the fence with a guessable marker.
 *
 * Exported for direct unit testing of the prompt structure.
 *
 * @param content - The untrusted content to summarise
 * @param boundaryId - Optional pinned boundary id (tests only)
 * @returns The fenced user prompt, integrity instruction included
 */
export function buildSummariseUserPrompt(
  content: string,
  boundaryId?: string,
): string {
  const id = isBoundaryId(boundaryId) ? boundaryId : generateBoundaryId();
  const fenced = fenceUntrustedIssueText(
    content,
    "### [UNTRUSTED] Content to summarise:",
    id,
  ).join("\n");
  const instruction = buildBoundaryIntegrityInstruction(id, [
    SUMMARISE_UNTRUSTED_BLOCK,
  ]);
  return `${fenced}\n\n${instruction}`;
}

/** Options for content summarisation. */
export interface SummariseOptions {
  /** The content to summarise. */
  content: string;
  /** Context description (e.g., "issue body", "PR comment"). */
  context?: string;
  /** Timeout in seconds for summarisation. */
  timeoutSeconds?: number;
  /** Kill-after grace period in seconds. */
  killAfterSeconds?: number;
  /** Logger instance. */
  logger?: Logger;
  /**
   * Provider for this summarisation (Issue #1701). Omit and the active
   * coding-agent provider is used, so a Codex worker never escalates to
   * Claude aliases such as `sonnet`.
   */
  agentProvider?: AgentProviderSelector;
  /**
   * Environment lookup the model resolution reads through (Issue #957).
   */
  env?: EnvLookup;
  /**
   * Injectable Claude runner — test seam (Issue #3037).
   *
   * Defaults to {@link runClaudeWithTimeout}. Tests pass a stub so the
   * summarisation path (payload assembly, success/error mapping) can be
   * exercised without spawning the Claude CLI.
   */
  runner?: (
    options: RunClaudeOptions,
  ) => Promise<Result<ClaudeExecutionResult>>;
}

/**
 * Summarise large content using Claude.
 *
 * When issue bodies or comments exceed token limits, this creates a concise
 * summary preserving key technical details.
 *
 * @param options - Summarisation options
 * @returns Result with the summarised content, or error if summarisation failed
 */
export async function summariseLargeContent(
  options: SummariseOptions,
): Promise<Result<string>> {
  const {
    content,
    context = "content",
    timeoutSeconds = 120,
    killAfterSeconds = 10,
    logger,
    runner = runClaudeWithTimeout,
  } = options;

  const tokenEstimate = getTokenEstimate(content);
  logger?.info(
    `Summarising large ${context} (estimated ${tokenEstimate} tokens)...`,
  );

  // Guard against truncation on a small-window model (Issue #2393). The
  // `haiku` alias has a 1M-token context window since Haiku 5.5 (Issue
  // #3400), but `summarise` is pinned to Haiku for cost and is the phase
  // most likely to be fed an input that exceeds a 200k window — whether
  // that is a phase pinned to a Haiku 4.x id or an unrecognised model.
  // Silently truncating the input degrades the summary without any
  // signal, so when the estimate approaches/exceeds the resolved model's
  // window we escalate to a larger-window tier for this run only.
  const escalation = selectModelForLargeInput("summarise", tokenEstimate, {
    ...(options.agentProvider ? { provider: options.agentProvider } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (escalation.escalated) {
    logger?.info(`Phase model escalation: ${escalation.reason}`);
  }

  const result = await runner({
    prompt: buildSummariseUserPrompt(content),
    systemPrompt: SUMMARISE_SYSTEM_PROMPT,
    timeoutSeconds,
    killAfterSeconds,
    phase: "summarise",
    githubAccess: "none",
    model: escalation.escalated ? escalation.model : undefined,
    logger,
    // Text-in/text-out — no write or execute capability (Issue #1607).
    disallowedTools: [...SUMMARISE_DISALLOWED_TOOLS],
    ...(options.agentProvider ? { agentProvider: options.agentProvider } : {}),
    ...(options.env ? { env: options.env } : {}),
  });

  if (!result.ok) {
    logger?.warn(`Summarisation failed: ${result.error.message}`);
    return { ok: false, error: result.error };
  }

  const { exitCode, output } = result.value;
  const cleanOutput = stripEscapeCodes(output).trim();

  if (exitCode !== 0 || !cleanOutput) {
    logger?.warn(
      `Summarisation failed (exit code ${exitCode}), using original content`,
    );
    return {
      ok: false,
      error: new Error(`Summarisation failed with exit code ${exitCode}`),
    };
  }

  const newTokens = getTokenEstimate(cleanOutput);
  logger?.info(
    `Summarisation reduced content from ~${tokenEstimate} to ~${newTokens} tokens`,
  );

  return {
    ok: true,
    value:
      `**Note: This content has been automatically summarised to reduce token usage.**\n\n${cleanOutput}`,
  };
}

// ---------------------------------------------------------------------------
// Dependency checking
// ---------------------------------------------------------------------------

/**
 * Required CLI tools for the worker.
 *
 * The agent binary comes from the provider seam (Issue #4067), so selecting a
 * different provider checks for that provider's binary instead.
 */
function requiredTools(agentBinaryPath?: string): string[] {
  return [
    "gh",
    "git",
    agentBinaryPath ?? activeAgentProvider().binary,
    "jq",
  ];
}

/** `which` probe. Seconds. A timeout is not "tool missing". */
const WHICH_TIMEOUT_MS = 10_000;

/**
 * Check whether a CLI tool is available.
 *
 * @param tool - The tool name to look up on `PATH`, or an explicit path to
 *   the tool (Issue #959).
 * @returns true if the tool is found
 */
export async function isCommandAvailable(
  tool: string,
  timeoutMs: number = WHICH_TIMEOUT_MS,
): Promise<boolean> {
  // An explicit path is checked where it is, not searched for (Issue #959):
  // `PATH` has nothing to say about a binary the caller already located, and
  // a `which` probe here is what forced a test holding a stub agent to
  // prepend its directory to the process-wide `PATH`.
  if (tool.includes("/")) {
    try {
      const info = await Deno.stat(tool);
      return info.isFile && ((info.mode ?? 0o111) & 0o111) !== 0;
    } catch {
      return false;
    }
  }
  try {
    const output = await commandOutputWithTimeout("which", {
      args: [tool],
      stdout: "piped",
      stderr: "piped",
      timeoutMs,
    });
    return output.success;
  } catch (error) {
    if (isCommandTimeoutError(error)) throw error;
    return false;
  }
}

/** Options for {@link checkDependencies} (Issue #959). */
export interface DependencyCheckOptions {
  /**
   * Explicit path to the agent binary. Given, the agent is checked at that
   * path rather than looked up by name on `PATH`; omitted, the active
   * provider's binary name is resolved on `PATH` exactly as before.
   */
  agentBinaryPath?: string;
}

/**
 * Validate that required CLI tools are installed.
 *
 * Checks for: gh, git, the active provider's binary, jq, and
 * timeout/gtimeout.
 *
 * @returns Result with the timeout command name on success, or error describing
 *          missing dependencies
 */
export async function checkDependencies(
  options: DependencyCheckOptions = {},
): Promise<Result<string>> {
  const missing: string[] = [];

  for (const tool of requiredTools(options.agentBinaryPath)) {
    if (!(await isCommandAvailable(tool))) {
      missing.push(tool);
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      error: new Error(`Missing required tools: ${missing.join(", ")}`),
    };
  }

  // Check for timeout command (gtimeout on macOS)
  if (await isCommandAvailable("timeout")) {
    return { ok: true, value: "timeout" };
  }
  if (await isCommandAvailable("gtimeout")) {
    return { ok: true, value: "gtimeout" };
  }

  return {
    ok: false,
    error: new Error(
      "timeout command is not installed. Install with: brew install coreutils",
    ),
  };
}

// ---------------------------------------------------------------------------
// GitHub user
// ---------------------------------------------------------------------------

/**
 * Get the authenticated GitHub username.
 *
 * @returns Result with the GitHub login
 */
export async function getGithubUser(): Promise<Result<string>> {
  try {
    const output = await spawnGh(["api", "user", "--jq", ".login"]);
    if (!output.success) {
      return {
        ok: false,
        error: new Error(
          `Failed to get GitHub user: ${output.stderr.trim()}`,
        ),
      };
    }
    return { ok: true, value: output.stdout.trim() };
  } catch (error: unknown) {
    return {
      ok: false,
      error: new Error(
        `Failed to get GitHub user: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    };
  }
}
