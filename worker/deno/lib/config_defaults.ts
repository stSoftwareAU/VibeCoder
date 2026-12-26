import { modelsForPhaseTiers } from "./phase_routing.ts";
import { DEFAULT_CLAUDE_MAX_TURNS } from "./claude_turn_limit.ts";
/**
 * Configuration defaults — single source of truth for TypeScript.
 *
 * These values mirror the shell defaults in worker/shared/config_defaults.sh.
 * Both files must be kept in sync. Tests verify consistency.
 *
 * Issue #216: Consolidate configuration defaults into single source of truth.
 * Issue #277: All configuration (including operational) loaded from .config.json.
 * Issue #2166: buildDefaultWorkerConfig() now returns a concrete WorkerConfig
 *   rather than `any`, so missing or stale fields in the literal are caught at
 *   compile time and call sites no longer need `as WorkerConfig` rescue casts.
 */

import type {
  CopilotCodeReviewMode,
  ExternalOrchestrationSettings,
  IssueSubAgentTier,
  UpdateMode,
  WorkerConfig,
} from "../types.ts";
import { DEFAULT_AGENT_PROVIDER_ID } from "./agent_provider.ts";
import { DEFAULT_MIN_CLAIM_RUNWAY_SECONDS } from "./claim_runway.ts";
import {
  DEFAULT_RUN_FINISH_SECONDS,
  DEFAULT_RUN_TARGET_SECONDS,
} from "./run_timeline.ts";
import { DEFAULT_CALL_STORM_NOVEL_SHARE } from "./call_storm.ts";
import { DEFAULT_LONG_JOB_LABELS } from "./claim_runway_evidence.ts";
import { DEFAULT_CADENCE_POLICY } from "./idle_task_cadence.ts";
import { DEFAULT_RUN_MODE } from "./run_mode.ts";
import { cloneCadencePolicy } from "./idle_task_cadence_config.ts";
import { noCallbacks } from "./run_callbacks_config.ts";
import { graftContextOff } from "./graft_context_config.ts";

/**
 * Default label values used across shell and TypeScript configuration.
 *
 * Issue #1834: `topPriorityLabel`, `workOnLabel` and `lowPriorityLabel` are
 * the three hardwired discovery labels — every Vibe Coder picks them up
 * with zero configuration. `.config.json` may not override any of them.
 */
export const LABEL_DEFAULTS = {
  /**
   * Top-priority label (Issue #1834).
   * Hardwired — `.config.json` may not override. Highest-priority pickup
   * signal in the configured-label tier.
   */
  topPriorityLabel: "top-priority",
  /**
   * Work-on label.
   * Hardwired since Issue #1834 — `.config.json` may not override.
   * Signals worker pickup on issues not created by an allowed author
   * (verified via the GitHub timeline API).
   */
  workOnLabel: "work-on",
  failedOnceLabel: "failed-once",
  failedLabel: "failed",
  refineIssueLabel: "refine-issue",
  planningLabel: "planning",
  questionLabel: "question",
  needsRevisionLabel: "needs-revision",
  documentationLabel: "documentation",
  needsScreenshotLabel: "needs-screenshot",
  needsHumanLabel: "needs-human",
  /**
   * Routing label (Issue #5946), hardwired. It sends empirical research,
   * reconstructed score history and private-data validation to the dedicated
   * backtesting fleet. Discovery never selects an issue carrying it and
   * promotion never lifts one, at any priority (`top-priority` included), and
   * the claim-time label re-check refuses a claim on it. It is a routing
   * label, not a pickup tier.
   */
  backtestingLabel: "backtesting",
  grillMeLabel: "grill-me",
  /**
   * Quorum plan-off label (Issue #4112, parent #4102).
   *
   * Human-applied only: it routes the issue into a three-agent plan-off ahead
   * of planning, so it is reserved (see {@link RESERVED_LABELS}) and the
   * worker refuses to self-apply it.
   */
  quorumLabel: "quorum",
  /**
   * Low-priority label (Issue #1723).
   * Hardwired since Issue #1834 — `.config.json` may not override.
   * Reserved so the worker never self-applies it. Used by the priority
   * hierarchy collector and selector built in subsequent sub-issues of #1721.
   */
  lowPriorityLabel: "low-priority",
} as const;

/**
 * The three hardwired discovery labels (Issue #1834).
 *
 * `top-priority`, `work-on`, and `low-priority` are the canonical
 * pickup signals. They are not configurable — every Vibe Coder picks
 * them up by default with zero configuration. The diagnostic discovery
 * check uses this set, deduplicated, when reporting which labels make
 * an issue eligible.
 */
export const DISCOVERY_LABELS: readonly string[] = [
  LABEL_DEFAULTS.topPriorityLabel,
  LABEL_DEFAULTS.workOnLabel,
  LABEL_DEFAULTS.lowPriorityLabel,
] as const;

/**
 * Partial Failure-Detection repair label (Issue #59, part of #54).
 *
 * Marks a planning parent whose run published a usable plan but left one or
 * more sub-issues without a filled `## Failure Detection` section. Defined here
 * rather than beside its apply helper because being *reserved* is the property
 * that governs it: the worker raises it, and the planner must never be able to
 * apply it as a descriptive label on a sub-issue. Not configurable.
 */
export const FAILURE_DETECTION_REPAIR_LABEL = "needs-failure-detection-repair";

/**
 * Reserved labels that must not be applied when the worker creates issues.
 *
 * These labels are used by the worker for operational purposes (issue discovery,
 * prioritisation, failure tracking, workflow state). Only the repository owner
 * should apply these labels.
 *
 * Issue #297: Prevent the vibe coder from labelling created issues with
 * special operational labels.
 */
export const RESERVED_LABELS: readonly string[] = [
  // Issue #2022: the legacy `claude` and `help wanted` discovery/watch
  // labels are still reserved so the worker never self-applies them on
  // repos that have not yet been cleaned up — but the canonical
  // discovery set is now `top-priority` > `work-on` > `low-priority` >
  // `idle-task`. `idle-task` is the only label the worker may add.
  "claude",
  "help wanted",
  // Issue #1834: top-priority is the canonical highest-priority discovery
  // signal and reserved so the worker never self-applies it.
  LABEL_DEFAULTS.topPriorityLabel,
  // Issue #1723: low-priority is reserved so the worker never self-applies it.
  LABEL_DEFAULTS.lowPriorityLabel,
  // Prioritisation label
  LABEL_DEFAULTS.workOnLabel,
  // Failure tracking labels
  LABEL_DEFAULTS.failedLabel,
  LABEL_DEFAULTS.failedOnceLabel,
  // Workflow state labels
  // Issue #2031: needs-clarification retired — needs-human is the handoff
  // signal. The literal label name stays reserved here as defence in depth
  // so the worker never re-applies it to a newly filed issue and the
  // PR-copy filter strips it from older repos that still carry the label.
  "needs-clarification",
  LABEL_DEFAULTS.refineIssueLabel,
  LABEL_DEFAULTS.planningLabel,
  LABEL_DEFAULTS.questionLabel,
  // Issue #2030: `answered` retired — question workflow now signals handoff
  // with `needs-human`. The literal label name stays reserved as defence in
  // depth so the worker never re-applies it to a freshly filed issue and the
  // PR-copy filter strips it from older repos that still carry the label.
  "answered",
  LABEL_DEFAULTS.needsRevisionLabel,
  LABEL_DEFAULTS.needsHumanLabel,
  LABEL_DEFAULTS.grillMeLabel,
  // Issue #4112: `quorum` starts a three-agent plan-off — a privileged,
  // triple-billed phase. It is human-applied only, so it is reserved here and
  // the worker's own label guard refuses it.
  LABEL_DEFAULTS.quorumLabel,
  // Issue #59 (part of #54): `needs-failure-detection-repair` marks a planning
  // parent whose published sub-issues still need their `## Failure Detection`
  // criterion. The worker raises it (see `failure_detection_repair_label.ts`);
  // reserved so the planner can never apply it as a descriptive label on a
  // sub-issue and manufacture a phantom repair queue.
  FAILURE_DETECTION_REPAIR_LABEL,
];

/**
 * Lower-cased view of {@link RESERVED_LABELS} for case-insensitive membership
 * checks (Issue #3088).
 *
 * GitHub treats label names case-insensitively (it forbids two labels that
 * differ only in case), so the reserved-label guards must match the same way.
 * Built once at module load from the single `RESERVED_LABELS` constant so the
 * set stays in sync automatically (no second hand-maintained list — DRY).
 */
const RESERVED_LABELS_LOWER: ReadonlySet<string> = new Set(
  RESERVED_LABELS.map((label) => label.toLowerCase()),
);

/**
 * Return true if `label` is a reserved workflow label, comparing
 * case-insensitively (Issue #3088).
 *
 * The canonical `RESERVED_LABELS` entries are all lower-case, but a repo could
 * store a canonical label in a non-lower-case form (e.g. `Planning`). A
 * case-sensitive `RESERVED_LABELS.includes(label)` would then miss it, leaving
 * the strip guards out of step with the dispatch gate
 * (`requiresLabelAdderTrust`), which already lower-cases. This helper keeps all
 * the guards consistent.
 *
 * @param label - The label name to test
 * @returns True if the label (case-insensitively) is reserved
 */
export function isReservedLabel(label: string): boolean {
  return RESERVED_LABELS_LOWER.has(label.toLowerCase());
}

/**
 * Operational defaults — timeouts, intervals, and numeric settings.
 *
 * Issue #277: These values are now configurable via .config.json.
 * Only values that differ from these defaults need to be stored in the config file.
 * If a default changes in the codebase, all users get the new default unless
 * they have explicitly overridden it.
 */
export const OPERATIONAL_DEFAULTS = {
  // Issue #1824: lowered from 14400 (4h) to 3600 (1h). A 4-hour wedge on
  // a single Claude run consumed an entire iteration's run-duration budget
  // and starved other repositories. If issue work genuinely needs more
  // than an hour, the escape hatch should raise a sub-issue.
  claudeTimeout: 3600,
  claudeMaxTurns: DEFAULT_CLAUDE_MAX_TURNS,
  /**
   * Claim-runway floor in seconds (Issue #289). Five minutes: enough to rule
   * out a claim that cannot finish setup, small enough that a run keeps
   * claiming until its last minutes. The single definition lives in
   * `claim_runway.ts`.
   */
  minClaimRunwaySeconds: DEFAULT_MIN_CLAIM_RUNWAY_SECONDS,
  /**
   * Run target in seconds from run start (Issue #6206): one hour. Nothing
   * new starts after it. The single definition lives in `run_timeline.ts`.
   */
  runTargetSeconds: DEFAULT_RUN_TARGET_SECONDS,
  /**
   * Run finish deadline in seconds from run start (Issue #4242): two hours.
   * Must exceed the run target. The single definition lives in
   * `run_timeline.ts`.
   */
  runFinishSeconds: DEFAULT_RUN_FINISH_SECONDS,
  /**
   * Re-armable hard deadline for issue work (Issue #4296, part of #4290).
   *
   * **On by default** (Issue #422, parent #397): killing a claim that is
   * demonstrably progressing throws the run's work away, so the
   * `claudeTimeout` kill for **issue work only** is deferred while the run
   * shows recent tool activity together with progress — a working tree that
   * actually advanced, or a descendant process doing work outside the
   * checkout (Issue #508). Every other phase keeps its unconditional cap.
   *
   * The chain is bounded, not open-ended: every grant is clamped to the
   * supervisor hard cap `VIBE_RUN_MAX_SECONDS` (Issue #421), the no-output
   * watchdog still kills a silent run, and a stalled run dies within one
   * grant. Set `progress_extension_enabled: false` to get the flat one-shot
   * kill back.
   */
  progressExtensionEnabled: true,
  /**
   * Tee every agent invocation's raw stream-json to a redacted transcript
   * (Issue #1141).
   *
   * **Off by default.** A transcript is the raw agent stream — model output,
   * issue and repository text, file contents the agent read, command output —
   * passing only through the console secret redaction, which is a net for
   * known credential shapes rather than a guarantee. That is not something to
   * start capturing on a deployment's behalf, so it stays off until
   * `agent_transcript_enabled` asks for it.
   */
  agentTranscriptEnabled: false,
  /** Seconds each grant adds to the deadline, measured from now (#4296). */
  progressExtensionGrantSeconds: 900,
  /**
   * Timeout for the screenshot gate's one extra in-run agent turn
   * (Issue #2960) — long enough to navigate, screenshot and commit.
   */
  screenshotRetryTimeoutSeconds: 600,
  /**
   * Timeout for the pre-push gate's one extra in-run agent turn (Issue #4128)
   * — long enough to fix, re-check and commit.
   */
  prePushRetryTimeoutSeconds: 600,
  /** A tool call older than this is no longer evidence of activity (#4296). */
  progressExtensionStallSeconds: 300,
  /**
   * How often progress is sampled between deadline checks (#4295): the
   * working tree, and the agent's descendant CPU (Issue #508).
   *
   * Bounds how stale the tree verdict can be when the deadline decision is
   * taken, so a run that stops changing the checkout is noticed within a
   * check interval rather than a whole grant. Must not exceed
   * `progressExtensionStallSeconds`, or a run that progressed inside the
   * sampling window could still be killed for stale tool activity.
   */
  progressExtensionCheckSeconds: 300,
  /**
   * Call-storm stall guard (Issue #2230).
   *
   * **On by default.** A run polling a background job turn by turn — GRQ-23
   * managed ~700 tool calls and `echo w252` in an hour — is stalled by
   * definition, and neither the no-output watchdog (it sees output every
   * second) nor the progress extension (it only declines to extend) stops
   * it. Set `call_storm_enabled: false` to give a polling loop its whole
   * budget back.
   */
  callStormEnabled: true,
  /**
   * Tool calls inside the window at which a run is judged a storm (#2230).
   *
   * Sixty calls in five minutes is twelve a minute, sustained, with nothing
   * to show for it in the checkout; the incident that prompted the guard ran
   * at roughly twenty-five a minute for twenty minutes. Raise it if an
   * exploration phase that genuinely reads faster than this is being stopped.
   */
  callStormCalls: 60,
  /**
   * Sliding window the calls are counted over (#2230).
   *
   * Matched to `progressExtensionCheckSeconds`, because that is the cadence
   * the guard is evaluated at: the window judged is the window observed.
   */
  callStormWindowSeconds: 300,
  /**
   * Novel share below which a busy window is a storm (#2773).
   *
   * A security sweep reads a new module on nearly every call and a poll loop
   * repeats three or four commands, so under a quarter distinct is the loop.
   * Lower it if an investigation that revisits files is being stopped.
   */
  callStormNovelShare: DEFAULT_CALL_STORM_NOVEL_SHARE,
  /**
   * Quota-aware polling gate floors (Issue #3628).
   *
   * `quotaPollParkFloor`: below this many GraphQL points remaining, repos
   * with `nice >= quotaPollParkNice` are skipped whole for the cycle.
   * `quotaPollIdleFloor`: below this many, idle-task collection is deferred
   * fleet-wide (scan collector and filer). Both are strict less-than
   * boundaries; a floor of 0 disables its tier. A failed quota probe defers
   * nothing — the gate fails open.
   */
  quotaPollParkFloor: 1500,
  quotaPollParkNice: 99,
  quotaPollIdleFloor: 500,
  /**
   * Nice-derived poll cadence (Issue #3667): the per-repo Priority 1.x
   * passes poll a `0 < nice < quotaPollParkNice` repo every
   * `pollCadenceLowCycles` cycles and a `nice >= quotaPollParkNice` repo
   * every `pollCadenceParkCycles` cycles. `nice <= 0` repos are polled every
   * cycle; 1 turns a tier's cadence off.
   */
  pollCadenceLowCycles: 3,
  pollCadenceParkCycles: 10,
  /**
   * Self-scheduling for auto-filed worker diagnostics (Issue #505).
   *
   * **On by default.** The worker diagnoses its own faults accurately and
   * then stopped dead at the one action reserved for humans, so on an
   * unattended host the alarm just accumulated — `NEAT-AI-Rebase#39` waited
   * two days for a label the fix then took 79 minutes to honour. Only
   * issues the worker filed about itself, in its own repo, carrying a
   * recognised provenance marker, qualify; no label is ever self-applied.
   * Set `self_schedule_diagnostics_enabled: false` to restore the
   * wait-for-a-human behaviour exactly.
   */
  selfScheduleDiagnosticsEnabled: true,
  /**
   * Start a verification issue the worker split out of an approved issue, once
   * its code is deployed (Issue #5971, owner decision of 25 December 2026).
   */
  selfScheduleVerificationsEnabled: true,
  /**
   * One self-scheduled diagnostic in flight at a time (Issue #505), so a
   * misfiring detector cannot fill the queue with its own work.
   */
  selfScheduleDiagnosticsMaxInFlight: 1,
  claudeKillAfter: 30,
  maxClarificationRounds: 3,
  /**
   * Seconds slept between scan cycles. Raised from 120 to 300 because each
   * cycle carries a fixed GraphQL cost; fewer cycles reduce shared-account
   * quota spend. An explicit
   * `sleep_interval` in `.config.json` still wins.
   */
  sleepInterval: 300,
  // Concurrent-issue slots (Issues #4174/#4177, VibeCoder#170): two by
  // default — the intended cadence is "work as many issues as possible in
  // each hourly run", and the slot governor (#4179) lowers the effective
  // count under memory pressure. `1` opts back into the serial loop.
  maxConcurrentIssues: 2,
  creditWaitInterval: 300,
  refinementTimeout: 300,
  refinementKillAfter: 10,
  // Issue #1824: lowered from 14400 (4h) to 1800 (30 min). Planning produces
  // sub-issues — it should be quick.
  planningTimeout: 1800,
  planningKillAfter: 10,
  /**
   * Hard timeout in seconds for the PR feedback phase (Issue #1824).
   * A single PR comment cannot reasonably need more than 30 minutes.
   * Distinct from `claudeTimeout` so reactive phases do not inherit
   * the larger issue-work budget.
   */
  prFeedbackTimeout: 1800,
  /**
   * Hard timeout in seconds for the CI fix phase (Issue #1824).
   * The failed annotation set is bounded — 30 minutes is generous.
   * Distinct from `claudeTimeout` so reactive phases do not inherit
   * the larger issue-work budget.
   */
  ciFixTimeout: 1800,
  questionTimeout: 600,
  questionKillAfter: 10,
  clarificationTimeout: 120,
  clarificationKillAfter: 10,
  /**
   * Runaway ceiling on grill-me clarification rounds (Issue #1616, #1933).
   *
   * Not a productivity budget: a grilling stops when the stall guard sees a
   * round repeat every question stem it had already asked, so this number only
   * bounds a grilling that keeps finding new questions forever. The
   * ceiling-th round is itself the forced final round, so a grilling posts at
   * most this many rounds since its latest Ready comment. Raised from 5 by
   * Issue #1933, where a five-round productive grilling was halted mid-flow.
   */
  maxGrillMeRounds: 20,
  /**
   * Timeout in seconds for a single grill-me round (Issue #1616).
   *
   * Grill-me is an analysis phase, not a code change — a round may need to
   * investigate the codebase, run a live model probe (e.g. confirm the
   * top-tier model is actually served), and reason at high effort. The old
   * 600s ceiling was borrowed from the lightweight question/clarification
   * phases and starved that work, so heavy rounds died at "Claude timed out"
   * and escalated to `needs-human` (Issue #3154). It now matches the
   * issue-work budget (`claudeTimeout`, 1h); the process is killed at the
   * hour regardless, which is the intended safety cap.
   */
  grillMeTimeout: 3600,
  /** Grace period in seconds after grillMeTimeout before kill (Issue #1616). */
  grillMeKillAfter: 10,
  /**
   * Wall-clock budget in seconds for **one** Quorum agent (Issue #4112).
   *
   * A Quorum agent drafts (or judges) a plan, which is planning-shaped work —
   * so the budget matches `planningTimeout` rather than the hour an
   * implementation run gets. The two drafts run concurrently, so a whole run
   * costs one draft plus one judgement, not three sequential budgets.
   */
  quorumTimeout: 1800,
  /** Grace in seconds after quorumTimeout before the agent is killed (#4112). */
  quorumKillAfter: 10,
  maxRateLimitRetries: 2,
  maxRateLimitWait: 600,
  /**
   * One hour between collaborator refreshes (Issue #1453). The operator's
   * stated trade-off: a newly added team member may wait an hour or two to
   * be trusted; in return the fleet stops spending ~33 API calls per cycle
   * per host on a set that changes a few times a year.
   */
  trustedAuthorsCacheHours: 1,
  retryMaxDelay: 60,
  maxIssueBodyTokens: 50000,
  summariseTimeout: 120,
  summariseKillAfter: 10,
  featureCheckTimeout: 5,
  // Issue #1825: lowered from 900 (15 min) to 600 (10 min). 15 minutes of
  // silence is too generous for unattended self-healing — wedged Claude
  // processes need the silence watchdog to kick in earlier.
  claudeNoOutputTimeout: 600,
  qualityCheckTimeout: 600,
  claimChurnThreshold: 3,
  healthCacheTtl: 900,
  enableModelFallback: true,
  minDiskSpaceMb: 500,
  syncMilestoneBranches: true,
  repoTimeoutThreshold: 3,
  /**
   * Issue #1950: a failed run under a minute never reached the agent's
   * work — it died claiming or setting up. 60s separates that from a run
   * the agent genuinely spent on the issue.
   */
  fastFailureSeconds: 60,
  /** Issue #1950: fast failures in the window before a repo is backed off. */
  repoFastFailureThreshold: 3,
  /** Issue #1950: the rolling window, and the decay period, in hours. */
  repoFastFailureWindowHours: 24,
  staleFailedDiagnosticDays: 3,
  stalePlanningWarningDays: 2,
  includeRecentActivity: true,
  recentActivityMergedPrLimit: 10,
  recentActivityCommitLimit: 20,
  recentActivityMaxTokens: 1000,
  recentActivityCacheTtlSeconds: 300,
  /**
   * Inject the generated per-repo codebase map into issue prompts
   * (Issue #4281). On by default: without it every session pays a
   * rediscovery tax before it can start work.
   */
  includeCodebaseMap: true,
  /**
   * Graft repo-context injection (Issue #2098, part of #2060). Off: a host
   * that never writes the `graft_context` block behaves exactly as today,
   * and the operator turns it on per host for the #2060 trial.
   */
  graftContext: graftContextOff(),
  /**
   * The CodeGraph repo-context switch (Issue #2154, part of #2145). Off by
   * default: turning it on adds an index step at run start and a `codegraph`
   * MCP entry, so a host opts in rather than inherits it.
   */
  codegraphContext: { enabled: false },
  /**
   * The RTK output switch (Issue #2380, part of #2328). On by default since
   * Issue #2432 — the owner's decision once it was seen to function in a live
   * run, not a verdict on the trial's token bar. It adds a `PreToolUse` Bash
   * rewrite hook and a prompt line to the wired Claude spawns; a host that
   * wants the raw output back sets `rtk_output.enabled` to `false`.
   */
  rtkOutput: { enabled: true },
  /**
   * The TokenEconomizer block (Issue #4955, part of #4953). Off by default, so
   * an unconfigured host is unchanged; `learningsRepo` has no default and is
   * required once `enabled` is set. `enabled`, `microskills` and `loopguard`
   * are read by the run launch decision; `learnings_repo` is accepted,
   * validated and read by the learnings persistence in
   * `lib/token_economizer_learnings.ts` (pull at launch, push after each spawn).
   */
  tokenEconomizer: {
    enabled: false,
    learningsRepo: undefined,
    microskills: "envfacts+distiller",
    loopguard: "nudge",
  },
  /**
   * TTL in seconds for the issue-timeline cache used by label-author
   * checks (Issue #1673). Defaults to 5 minutes — shorter than the
   * 10-minute issues TTL because timelines mutate when labels are
   * re-applied. The worker invalidates the entry whenever it adds a
   * label itself.
   */
  timelineCacheTtlSeconds: 300,
  /**
   * CLI-level session continuity (Issue #2339). On by default: the stream
   * machinery (Issues #2333–#2338) is in place, so an unconfigured host runs
   * one conversation per (repository, milestone) plus one blank stream per
   * repository, takes the stream locks, and compacts the conversation before
   * each new issue. Setting `enable_session_resume: false` returns the host
   * to per-issue sessions with no stream lock; the milestone-close
   * housekeeping sweep runs either way.
   */
  enableSessionResume: true,
  /**
   * Whether `issue`-phase runs use the split executor (Issue #2341): the
   * manager plans and dispatches sub-agent executors that edit, on the
   * sub-agent tier (`issue_sub_agent_tier`, Haiku by default, Issue #3402). On
   * by default since Issue #2812; `issue_executor_split: false` opts out.
   */
  issueExecutorSplit: true,
  /**
   * Model tier of the `issue`-phase executor and Standards reviewer
   * sub-agents, and whether the read-only `explorer` rides the run
   * (Issues #3401, #3402). Resolved per repo by
   * `resolveIssueSubAgentTier` and consumed by `buildIssueRunAgents`
   * in `issue_executor_agents.ts`. Each `issue` run also records the
   * resolved tier in fleet telemetry (per-tier runs and USD) and stamps it
   * on the PR body as a `vibe-sub-agent-tier` marker (Issue #3403).
   */
  issueSubAgentTier: "sonnet" as IssueSubAgentTier,
  /**
   * Whether `issue`-phase runs dispatch the Spec and Standards reviewers as
   * defined cheaper sub-agents (Issue #2575). On by default (Issue #2812);
   * `issue_reviewer_agents: false` opts out, and they inherit the phase model.
   */
  issueReviewerAgents: true,
  /**
   * Whether `issue`-phase runs go through the external orchestrator (Issue
   * #3642) instead of Claude-native `--agents`. Off by default;
   * `external_orchestration: true` opts in. Host-wide only.
   */
  externalOrchestration: false,
  /**
   * Optional provider, model, effort and bounds for the orchestrated path
   * (Issue #3642). Empty by default, so the built-in role defaults apply.
   */
  externalOrchestrationSettings: {} as ExternalOrchestrationSettings,
  /** Maximum session store size in bytes before compaction (50 MB) (Issue #1328). */
  maxSessionSizeBytes: 50 * 1024 * 1024,
  /** Maximum session age in days before cleanup (Issue #1328). */
  maxSessionAgeDays: 7,
  contextBudgetWarningPercent: 50,
  contextBudgetErrorPercent: 80,
  /**
   * Hard context-budget ceiling as a percentage (Issue #3713). At or above
   * this usage the execution phase stops and escalates instead of sending a
   * prompt the model would truncate. `0` disables the ceiling.
   */
  contextBudgetBlockPercent: 95,
  /** Maximum total characters across all comments included in the prompt (Issue #1342). */
  maxTotalCommentChars: 20_000,
  /** Maximum characters per untrusted comment before truncation (Issue #1342). */
  maxUntrustedCommentChars: 2_000,
  /** Maximum number of untrusted comments to include in the prompt (Issue #1342). */
  maxUntrustedCommentCount: 5,
  /** Threshold of untrusted comments that triggers a flood audit event (Issue #1342). */
  commentFloodThreshold: 10,
  /**
   * Whether to include untrusted comments in the prompt (Issue #1340).
   * - `true` (default): include with trust-level annotations (defence in depth)
   * - `false` (strict mode): exclude untrusted comments entirely
   */
  includeUntrustedComments: true,
  /**
   * Cooldown in seconds before an issue with a recently-closed PR can be
   * picked up again (Issue #1427). Prevents creating duplicate PRs for the
   * same issue when the previous PR was closed without merge.
   */
  closedPrCooldownSeconds: 3600,
  /**
   * Whether to unassign the worker from the source issue immediately after
   * a successful PR creation (Issue #1453). This removes the
   * "assigned + no heartbeat" state that triggers false-positive recoveries
   * in `detectAssignedWithoutHeartbeat`. Defaults to `true`.
   */
  unassignOnPrCreated: true,
  /**
   * Age threshold in days before a repo work directory with no heartbeat
   * is classified as stale and removed (Issue #1493). Defaults to 7 days.
   */
  staleWorkDirDays: 7,
  /**
   * Maximum retry attempts for a single software update command (Issue #1496).
   * Defaults to 3 so transient failures self-heal without dropping the
   * weekly update entirely.
   */
  updateRetryMaxAttempts: 3,
  /**
   * Exponential backoff delays in seconds between software update retries
   * (Issue #1496). The i-th entry is the delay AFTER attempt i+1 failed.
   * Defaults to [30, 90, 300] — gentle for flaky mirrors, short enough to
   * complete inside the weekly update window.
   */
  updateRetryBackoffSeconds: [30, 90, 300] as readonly number[],
  /**
   * Per-tool minimum version floors for software auto-update (Issue #2622).
   * When the installed version of a tool is below its floor, the update runs
   * immediately, bypassing the 7-day interval gate. Generic per-tool map so
   * gh/deno floors can be added later; empty for tools without a floor.
   *
   * `claude` is pinned to 2.1.293 (PR #3432 review, Issue #3400) — the oldest
   * release whose bundled alias table resolves `haiku` to Haiku 5.5
   * (`claude-haiku-5-5`), the model `MODEL_CONTEXT_WINDOWS.haiku`'s 1M window
   * assumes. It was 2.1.280 (Issue #2560), the oldest release resolving `opus`
   * to Opus 5.5; 2.1.293 is above that, so an Opus- or Fable-pinned phase keeps
   * its own generation too. The CLI resolves each alias from its own bundled
   * table, so this floor decides which generation the phases are served; the
   * per-version evidence is in
   * `docs/MODEL-AND-CACHING.md#which-cli-version-actually-serves-51-issue-1362`.
   */
  softwareMinVersions: { claude: "2.1.293" } as Readonly<
    Record<string, string>
  >,
  /**
   * Whether the worker's quality gate should treat the post-Claude run as
   * passed when every current diffable finding (mermaid, markdownlint,
   * docs prompt-version) was already present at baseline (Issue #1549,
   * generalised by #2604). When true, a failing post-Claude quality run
   * is compared against the baseline finding set captured before Claude
   * started; if no new findings were introduced the gate is treated as
   * passed. When false, any failing run consumes a `failed-once` attempt
   * regardless of the baseline. Defaults to `true`. Per-repo override is
   * honoured via `repoConfig[repo].baselineAwareQualityGate`.
   */
  baselineAwareQualityGate: true,
  /**
   * Backoff in milliseconds before an in-process retry of an
   * infrastructure-category phase failure (Issue #1550). Defaults to 15s —
   * gives transient environment blips (rate limits, zero-output, push
   * rejection) a chance to clear before applying the `failed-once` label.
   */
  infraRetryBackoffMs: 15_000,
  /**
   * Maximum automatic fix attempts per failure signature before the worker
   * stops and escalates with `needs-human` (Issue #3582). Counted against a
   * signature that survives pushes, so three attempted fixes on one failure
   * exhaust the budget. `infrastructure`-category failures do not consume an
   * attempt. Per-repo override: `repoConfig[repo].maxAutoFixAttempts`.
   */
  maxAutoFixAttempts: 3,
} as const;

/**
 * Default list of trusted PR review bot accounts (Issue #1856).
 *
 * Bots in this list have their **PR review comments** (line-level
 * comments on `/pulls/{n}/comments`) auto-trusted by the PR feedback
 * worker without requiring a thumbs-up reaction or membership in
 * `authorisedCommenters`. Issue comments (top-level discussion) are
 * NOT auto-trusted by this list — they still require a thumbs-up or
 * `authorisedCommenters` membership.
 *
 * Names are case-sensitive exact GitHub usernames.
 */
export const DEFAULT_TRUSTED_REVIEW_BOTS: readonly string[] = [
  "github-code-quality[bot]",
  "coderabbitai[bot]",
  "sonarcloud[bot]",
  "deepsource-io[bot]",
  "codeclimate[bot]",
] as const;

/**
 * Default `authorized_commenters` — the known bots whose input the worker
 * acts on (Issue #1066).
 *
 * Trust for **directing** work is derived from repository permissions, and a
 * GitHub App is never a repository collaborator: Copilot's reviews and the
 * Actions bot's results would silently stop being processed under a pure
 * `hasWriteAccess` rule. They are a third category the one-sentence rule does
 * not cover — neither humans with write access nor Vibe Coders — so they are
 * trusted because they are *named*, and named only for input.
 *
 * Applied only when `authorized_commenters` is absent from `.config.json`,
 * so an operator who sets the key keeps exactly what they wrote — including
 * an empty list, which denies every bot.
 */
export const DEFAULT_TRUSTED_INPUT_BOTS: readonly string[] = [
  "github-copilot[bot]",
  "github-actions[bot]",
] as const;

/**
 * @deprecated Use OPERATIONAL_DEFAULTS instead (Issue #277).
 * Kept for backward compatibility with existing code.
 */
export const NUMERIC_DEFAULTS = {
  claudeTimeout: OPERATIONAL_DEFAULTS.claudeTimeout,
  maxClarificationRounds: OPERATIONAL_DEFAULTS.maxClarificationRounds,
} as const;

/**
 * Default worker_name setting (Issue #436).
 * When empty (default), falls back to the GitHub username.
 * When set, appears in issue comments and PR descriptions for
 * multi-worker visibility.
 */
export const DEFAULT_WORKER_NAME = "" as const;

/**
 * Default shuffle_repos setting (Issue #435).
 * When true (default), repos are shuffled to prevent starvation.
 * When false, repos are scanned in configured order for per-worker priority.
 */
export const DEFAULT_SHUFFLE_REPOS = true as const;

/**
 * Every update mode a host may be configured with (Issue #622, part of #583).
 *
 * `dynamic` tracks the latest Vibe Coder; `frozen` holds the host at a pinned
 * checkout and pinned tool versions. Named here so the validator can list the
 * accepted values in its fail-loud message.
 */
export const UPDATE_MODES: readonly UpdateMode[] = ["dynamic", "frozen"];

/**
 * Default update mode (Issue #622, part of #583).
 *
 * `dynamic` is what every host did before the key existed, so an existing
 * `.config.json` with no update-mode keys behaves exactly as it does today.
 */
export const DEFAULT_UPDATE_MODE: UpdateMode = "dynamic";

/**
 * Default answer the setup conversation offers for a host being configured
 * (Issue #692, part of #674).
 *
 * Deliberately **not** {@link DEFAULT_UPDATE_MODE}: a new host is pinned to
 * the latest release and the tool versions that release recorded, so accepting
 * every default reproduces a released, tested combination. `dynamic` stays a
 * valid typed answer — the deliberate, opt-in exception.
 *
 * An *absent* `update_mode` still resolves to {@link DEFAULT_UPDATE_MODE} at
 * config load: existing hosts carry no pins, and freezing them by default
 * would fail validation at their next launch (frozen is all-or-nothing,
 * Issue #622). This constant is the setup conversation's default answer, not
 * the meaning of a missing key.
 */
export const SETUP_DEFAULT_UPDATE_MODE: UpdateMode = "frozen";

/**
 * Every `copilot_code_review` value a host may set (Issue #2701), named here
 * so the validator and the setup conversation list the same three.
 */
export const COPILOT_CODE_REVIEW_MODES: readonly CopilotCodeReviewMode[] = [
  "on",
  "off",
  "leave",
];

/**
 * What an absent `copilot_code_review` means (Issue #2701): read and write
 * nothing, so a host that never answered the question changes nothing, and
 * setup offers it as the answer on a fresh host.
 */
export const DEFAULT_COPILOT_CODE_REVIEW: CopilotCodeReviewMode = "leave";

/**
 * Tools whose exact version a frozen host pins (Issue #622, part of #583).
 *
 * All three are required under `update_mode: "frozen"` — a host that pinned
 * only some of them would silently drift on the rest.
 */
export const PINNED_TOOLS = ["claude", "gh", "deno"] as const;

/**
 * Default per-repo `nice` value (Issue #2772, part of #2771).
 *
 * Unix-`nice` semantics: **lower = worked sooner**. `0` is the neutral
 * default, so a repo with no configured `nice` is neither promoted nor
 * deprioritised. Operator-side only — read from `.config.json`
 * `repo_config.<owner/repo>`, never from the target repo (Issue #2626).
 *
 * Single source of truth for the resolver `getRepoNice()` in
 * `repo_config.ts` (Issue #904).
 */
export const DEFAULT_REPO_NICE = 0 as const;

/**
 * Verbosity levels for configurable response output (Issue #1330).
 *
 * Part of #1329 (caveman mode). Different repositories benefit from different
 * levels of output detail — the level is configured, never derived from the
 * phase (Issue #798):
 * - minimal: bare minimum output (e.g. "done", one-line summary)
 * - concise: brief but informative — key decisions and outcomes only
 * - standard: current default behaviour — balanced detail
 * - verbose: detailed explanations of reasoning, trade-offs, alternatives
 */
export const VERBOSITY_LEVELS = {
  minimal: "minimal",
  concise: "concise",
  standard: "standard",
  verbose: "verbose",
} as const;

/**
 * Default verbosity level (Issue #1330).
 * "standard" preserves existing behaviour for all repositories unless overridden.
 */
export const DEFAULT_VERBOSITY = "standard" as const;

// Issue #798: a per-phase verbosity default map used to live here and was
// deleted as dead configuration — see `resolveVerbosity()` in verbosity.ts for
// why, and do not reintroduce it without threading a resolved level through
// every prompt builder.

/**
 * Effort levels for the Claude CLI `--effort` flag (Issue #1402, #2620).
 *
 * Part of #1389. Different task phases benefit from different effort levels —
 * planning needs maximum effort for architectural decisions, while simple tasks
 * like spelling fixes need minimal effort to save cost and time.
 *
 * `xhigh` (Issue #2620) sits between `high` and `max`. Claude Code 2.1.170+
 * accepts five levels (`low, medium, high, xhigh, max`); `xhigh` is Anthropic's
 * recommended setting for most coding and agentic use on Opus 4.7+ / Fable 5
 * (Claude Code's own interactive default).
 */
export const EFFORT_LEVELS = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} as const;

/**
 * Default effort level (Issue #1402).
 * "high" is the global fallback for phases not listed in PHASE_EFFORT_DEFAULTS.
 */
export const DEFAULT_EFFORT = "high" as const;

/**
 * Default effort level for the planning phase (Issue #1402, #3229, #2560).
 * Planning is one of the planning-shaped phases — where the Vibe Coder
 * interprets the user's words into an implementable state — that run on the
 * Opus top tier (see PHASE_MODEL_DEFAULTS). Since #2560 those phases share
 * Opus with every other substantive phase, so "high" effort is what marks
 * them out; the `max` bump is reserved for the #3217 pre-flight reroute that
 * fires only when an operator has pinned a phase back to Fable and Fable is
 * unavailable. Previously max.
 */
export const DEFAULT_CLAUDE_EFFORT_PLANNING = "high" as const;

/**
 * Default effort level for the grill-me phase (Issue #2621, #3229, #2560).
 * Requirements interrogation shapes every downstream sub-issue — the same
 * plan-quality argument as planning — so it is one of the planning-shaped
 * phases that run on the Opus top tier at "high" effort. Previously max.
 */
export const DEFAULT_CLAUDE_EFFORT_GRILL_ME = "high" as const;

/**
 * Default effort for both Quorum phases (Issue #4112, parent #4102).
 * Drafting a plan and judging two of them are planning-shaped work, so both
 * run at the same "high" effort as planning and grill-me.
 */
export const DEFAULT_CLAUDE_EFFORT_QUORUM = "high" as const;

/**
 * Default effort level for the issue phase (Issue #1402).
 * General implementation benefits from thorough reasoning.
 */
export const DEFAULT_CLAUDE_EFFORT_ISSUE = "high" as const;

/**
 * Default effort level for the question phase (Issue #1402, #2391, #3229,
 * #2560). Answering a user's question is one of the planning-shaped phases —
 * the Vibe Coder interprets the user's words into an implementable state — so
 * it runs on the Opus top tier at "high" effort (see PHASE_MODEL_DEFAULTS).
 * Previously opus + medium.
 */
export const DEFAULT_CLAUDE_EFFORT_QUESTION = "high" as const;

/**
 * Default effort level for the CI fix phase (Issues #1402, #2812).
 * Reactive and well-scoped; high because it now runs on Sonnet, not Opus.
 */
export const DEFAULT_CLAUDE_EFFORT_CI_FIX = "high" as const;

/**
 * Default effort level for the PR feedback phase (Issues #1402, #2812).
 * Targeted reviewer fixes; high because it now runs on Sonnet, not Opus.
 */
export const DEFAULT_CLAUDE_EFFORT_PR_FEEDBACK = "high" as const;

/**
 * Default effort level for the quality fix phase (Issues #1402, #2812).
 * Reactive test/lint fixes; high because it now runs on Sonnet, not Opus.
 */
export const DEFAULT_CLAUDE_EFFORT_QUALITY_FIX = "high" as const;

/**
 * Default effort level for the refinement phase (Issue #1402, #3229, #2560).
 * Rewording titles/descriptions is one of the planning-shaped phases —
 * the Vibe Coder interprets the user's words into an implementable state — so
 * it runs on the Opus top tier at "high" effort. Previously medium.
 */
export const DEFAULT_CLAUDE_EFFORT_REFINEMENT = "high" as const;

/**
 * Default effort level for the revision phase (Issue #1402, #3229, #2560).
 * Review-based rewriting is one of the planning-shaped phases — the Vibe
 * Coder interprets the user's words into an implementable state — so it runs
 * on the Opus top tier at "high" effort. Previously medium.
 */
export const DEFAULT_CLAUDE_EFFORT_REVISION = "high" as const;

/**
 * Default effort level for the clarification phase (Issue #1402, #3229, #2560).
 * Assessing issue clarity is one of the planning-shaped phases — the Vibe
 * Coder interprets the user's words into an implementable state — so it runs
 * on the Opus top tier at "high" effort. Previously medium.
 */
export const DEFAULT_CLAUDE_EFFORT_CLARIFICATION = "high" as const;

/**
 * Default effort level for the spelling fix phase (Issue #1402).
 * Simple typo corrections — minimal effort needed.
 */
export const DEFAULT_CLAUDE_EFFORT_SPELLING_FIX = "low" as const;

/**
 * Default effort level for the summarise phase (Issue #1402).
 * Lightweight summarisation — minimal effort is sufficient.
 */
export const DEFAULT_CLAUDE_EFFORT_SUMMARISE = "low" as const;

/**
 * Default effort level for the health check phase (Issue #1402).
 * Trivial health check — minimal effort needed.
 */
export const DEFAULT_CLAUDE_EFFORT_HEALTH = "low" as const;

/**
 * Phase-specific effort defaults (Issue #1402, #2391).
 *
 * Maps phase names to their default effort level. Phases not listed here
 * fall back to DEFAULT_EFFORT ("high").
 *
 * Effort-first routing (Issue #2391): effort is the *primary* cost lever
 * and the effort tiers below encode each phase's complexity. Model tier is
 * the *secondary* lever, and since Issue #2560 collapsed the top tier onto
 * Opus it separates only the trivial phases (Haiku) from everything else —
 * so effort alone distinguishes the eight planning-shaped phases from the
 * reactive ones (see PHASE_MODEL_DEFAULTS). The effort tiers:
 * - planning / grill_me / refinement / revision / question / clarification /
 *   quorum / quorum_judge → high (the eight planning-shaped phases; their
 *   `max` bump is reserved for the #3217 pre-flight reroute, which fires only
 *   when a phase has been pinned back to Fable and Fable is unavailable)
 * - issue → high (thorough reasoning for implementation)
 * - ci_fix / pr_feedback / quality_fix / merge_conflict → high (reactive
 *   tasks, run on Sonnet since Issue #2812 so they take the deeper effort at
 *   half the Opus rate; merge_conflict is the same class, Issue #4174)
 * - spelling_fix / summarise / health / compaction → low (trivial or
 *   summarising tasks; compaction is the fast tier, Issue #4174)
 */
export const PHASE_EFFORT_DEFAULTS: Readonly<Record<string, string>> = {
  planning: DEFAULT_CLAUDE_EFFORT_PLANNING,
  grill_me: DEFAULT_CLAUDE_EFFORT_GRILL_ME,
  // Issue #4112: the two Quorum phases — `quorum` drafts, `quorum_judge`
  // adjudicates (the phase names `quorum_orchestrator.ts` stamps).
  quorum: DEFAULT_CLAUDE_EFFORT_QUORUM,
  quorum_judge: DEFAULT_CLAUDE_EFFORT_QUORUM,
  issue: DEFAULT_CLAUDE_EFFORT_ISSUE,
  question: DEFAULT_CLAUDE_EFFORT_QUESTION,
  ci_fix: DEFAULT_CLAUDE_EFFORT_CI_FIX,
  pr_feedback: DEFAULT_CLAUDE_EFFORT_PR_FEEDBACK,
  quality_fix: DEFAULT_CLAUDE_EFFORT_QUALITY_FIX,
  // Issue #4174: the merge engineer, same effort as the other reactive phases.
  merge_conflict: DEFAULT_CLAUDE_EFFORT_QUALITY_FIX,
  refinement: DEFAULT_CLAUDE_EFFORT_REFINEMENT,
  revision: DEFAULT_CLAUDE_EFFORT_REVISION,
  clarification: DEFAULT_CLAUDE_EFFORT_CLARIFICATION,
  spelling_fix: DEFAULT_CLAUDE_EFFORT_SPELLING_FIX,
  summarise: DEFAULT_CLAUDE_EFFORT_SUMMARISE,
  health: DEFAULT_CLAUDE_EFFORT_HEALTH,
  // Issue #4174: a summarising /compact turn, same effort as summarise.
  compaction: DEFAULT_CLAUDE_EFFORT_SUMMARISE,
} as const;

/**
 * Default Claude model selection (Issue #260, #2391).
 *
 * Opus is the single base tier. Under effort-first routing (#2391) every
 * phase defaults to this one tier and varies *effort* rather than switching
 * model families — see the per-phase constants below and PHASE_EFFORT_DEFAULTS.
 */
export const DEFAULT_CLAUDE_MODEL = "opus" as const;

// ---------------------------------------------------------------------------
// Per-phase model defaults — effort-first routing (Issues #2390, #2391)
//
// Now that a single model (Opus 4.8) spans the full effort range and the
// Opus↔Sonnet price gap is small (~1.7×), the worker consolidates the former
// mid (Sonnet) tier up onto the single top tier (Opus) and uses effort
// (PHASE_EFFORT_DEFAULTS) as the *primary* cost lever — one quality bar with a
// tunable depth dial — instead of routing each phase to a different model
// family. This also sidesteps the Opus alias→pricing mismatch (#2389).
//
// Tier is the *secondary* lever, and since Issue #2560 it is applied at the
// cheap extreme only: the three trivial phases (spelling_fix, summarise,
// health) stay on Haiku — the Opus↔Haiku gap is still ~5×, summarise can be
// fed very large inputs, and the large-input escalation in
// phase_model_escalation.ts (#2393) already lifts a Haiku phase to a 1M-window
// tier when an input would otherwise truncate. The eight planning-shaped
// phases used to sit on a Fable tier above Opus (#2621 promoted planning and
// grill_me, #3229 extended it to refinement, revision, question and
// clarification, #4112 added quorum and quorum_judge) under one guiding rule:
// wherever the Vibe Coder interprets the user's words into an implementable
// state, use the highest model available. Opus 5.5 matches or beats Fable 5.1
// on plan quality at roughly half the price, so #2560 collapsed that tier onto
// Opus — the rule is unchanged, the highest model available is simply Opus
// now, and "high" effort is what still separates those phases from the
// reactive ones.
//
// Issue #2390 specifically evaluated whether the reactive phases (ci_fix,
// pr_feedback, quality_fix) should drop to opus + LOW effort, and whether
// refinement / clarification / question should demote to Haiku. The decision
// — recorded in docs/MODEL-AND-CACHING.md under "Per-phase decision log" — was
// to consolidate the reactive phases on opus + medium: preserve the
// medium-effort floor on reactive work (the hard cases need the reasoning
// depth) and let operators override per-repo if they want a cheaper tier.
// Issue #3229 later re-tiered refinement / revision / question / clarification
// *up* (not down to Haiku): they are planning-shaped phases where the Vibe
// Coder interprets the user's words, so they join planning and grill_me at
// high effort. Issue #2812 then moved the three genuinely reactive phases
// (ci_fix, pr_feedback, quality_fix) to sonnet + high: Sonnet 5.5 costs half
// of Opus 5.5, so the medium-effort floor rises to high at lower cost.
//
// The named per-phase constants are retained so the override chain
// (CLAUDE_MODEL_<PHASE> env vars, phase_model_overrides config) and the
// shell-default emitter keep working unchanged.
// ---------------------------------------------------------------------------

/**
 * Top model tier — the `opus` alias (Issues #2619, #2621, #2543, #2560).
 *
 * The worker passes the `opus` alias; the Claude CLI resolves it to the latest
 * Opus model (combined with the CLI minimum-version floor in #2622, this keeps
 * the tier current with no per-release config change). Opus 5.5 matches or
 * beats Fable 5.1 on plan quality at ~half the price, so Issue #2560 collapsed
 * the top tier onto the base tier: the planning-shaped phases now share the
 * `opus` alias with every other substantive phase, and **effort** alone
 * separates them (high for planning-shaped, medium for reactive).
 *
 * The constant is kept — rather than folded into {@link DEFAULT_CLAUDE_MODEL} —
 * so a future tier above Opus is a one-line change again, and so operators
 * pinning `CLAUDE_MODEL_PLANNING=fable` keep a documented rollback.
 *
 * Issue #5081 (owner policy 2026-11-12) made it that one-line change: the top
 * tier is `fable`, served by Claude Fable 5.2, which at `high` effort scores
 * about as Opus 5.5 at `max` at roughly half the cost per task. Planning
 * retains this tier when the code review model changes.
 */
export const DEFAULT_CLAUDE_MODEL_TOP_TIER = "fable" as const;

/** Pin code reviews independently of planning and the installed CLI's alias table. */
export const DEFAULT_CLAUDE_REVIEW_MODEL = "claude-opus-5-6" as const;

/** Planning phase model — Fable top tier (effort: high, Issues #2621, #3229, #2560). */
export const DEFAULT_CLAUDE_MODEL_PLANNING = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/**
 * Default configured best planning model (Issue #2654).
 *
 * The degraded-model detector (`planning_run_stats.ts`) flags a planning run
 * as degraded when a plan-generating response was served by a model other than
 * this configured best planning model, then labels the parent issue and every
 * sub-issue with `degraded-model` (#2646).
 *
 * Empty by default: an empty value means "derive the expected model from the
 * planning routing chain" — `buildClaudeModelArgs("planning")`, which already
 * resolves to {@link DEFAULT_CLAUDE_MODEL_PLANNING} and honours every per-repo
 * and global model override. This keeps the per-repo-override-for-free
 * behaviour (#2625) and never flags a repo that deliberately routes planning to
 * a different tier. Pin a specific model (globally via `best_planning_model`,
 * or per-repo via `repo_config`) to expect that exact model regardless of which
 * tier the worker routes the request to.
 */
export const DEFAULT_BEST_PLANNING_MODEL = "" as const;

/** Grill-me phase model — Opus top tier (effort: high, Issues #2621, #3229, #2560). */
export const DEFAULT_CLAUDE_MODEL_GRILL_ME = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/**
 * Quorum phase model — Opus top tier (effort: high, Issues #4112, #2560).
 *
 * Quorum decides *what the plan is* before the planning phase splits it into
 * sub-issues, so both its phases are planning-shaped and take the same tier as
 * planning. A non-Claude provider ignores the alias — the routing entry is what
 * the Claude-backed members of the trio resolve.
 */
export const DEFAULT_CLAUDE_MODEL_QUORUM = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/**
 * The two drafting providers of a Quorum run (Issue #4112).
 *
 * Claude-only by default: the wiring lands ahead of the multi-vendor
 * credential work, so an unchanged deployment runs both planners on the
 * provider it already has credentials for.
 *
 * A function, not a top-level constant: `agent_provider.ts` imports this
 * module back, so reading `DEFAULT_AGENT_PROVIDER_ID` at module-evaluation
 * time throws a temporal-dead-zone error. Deferring the read to call time —
 * the same thing `buildDefaultWorkerConfig` already does — keeps the single
 * source of truth without the cycle.
 */
export function defaultQuorumPlanners(): string[] {
  return [DEFAULT_AGENT_PROVIDER_ID, DEFAULT_AGENT_PROVIDER_ID];
}

/** The adjudicating provider of a Quorum run — Claude by default (#4112). */
export function defaultQuorumJudge(): string {
  return DEFAULT_AGENT_PROVIDER_ID;
}

/**
 * Issue (coding/implementation) phase model — the Sonnet manager (effort:
 * high).
 *
 * The coding run routes through `phase: "issue"`, so this pins the
 * implementation tier explicitly rather than relying on the CLI default. Since
 * the owner's decision on #3473 the run is Sonnet managing Haiku executors
 * ({@link OPERATIONAL_DEFAULTS}.issueSubAgentTier), with the PR reviewer on
 * Opus: an Opus manager cost about a whole solo Opus run on its own, so the
 * subscription ran out and the fleet fell back to DeepSeek, while the Opus
 * review is what keeps merged quality high. `phase_model_overrides.issue:
 * "opus"` restores the Opus manager.
 *
 * Issue #5081 (owner policy 2026-11-12) restored the Opus manager by default,
 * over Sonnet executors: the actual work takes the daily drivers, and
 * subscription-first routing (#5079) now spills to Codex rather than stalling
 * when Claude runs out. `phase_model_overrides.issue: "sonnet"` restores the
 * Sonnet manager.
 */
export const DEFAULT_CLAUDE_MODEL_ISSUE = "opus" as const;

/**
 * Claude's `standard` model tier — Sonnet, the daily driver for the reactive
 * code phases (ci_fix, pr_feedback, quality_fix, merge_conflict; Issue #2812).
 *
 * Issue #5081 split it from {@link DEFAULT_CLAUDE_MODEL_ISSUE}: the `issue`
 * manager is Opus while the reactive phases stay on Sonnet, so the `issue`
 * phase is pinned on top of the shared tier map in {@link PHASE_MODEL_DEFAULTS}
 * rather than riding the `standard` tier.
 */
export const DEFAULT_CLAUDE_MODEL_STANDARD_TIER = "sonnet" as const;

/**
 * Refinement phase model — Opus top tier (effort: high, Issues #3229, #2560).
 * A planning-shaped phase: the Vibe Coder interprets the user's words into an
 * implementable state. Effort, not tier, is what marks it out.
 */
export const DEFAULT_CLAUDE_MODEL_REFINEMENT = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/** CI fix phase model — Sonnet (effort: high, Issue #2812). */
export const DEFAULT_CLAUDE_MODEL_CI_FIX = "sonnet" as const;

/**
 * Revision phase model — Opus top tier (effort: high, Issues #3229, #2560).
 * A planning-shaped phase: the Vibe Coder interprets the user's words into an
 * implementable state. Effort, not tier, is what marks it out.
 */
export const DEFAULT_CLAUDE_MODEL_REVISION = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/** PR feedback phase model — Sonnet (effort: high, Issue #2812). */
export const DEFAULT_CLAUDE_MODEL_PR_FEEDBACK = "sonnet" as const;

/** Quality fix phase model — Sonnet (effort: high, Issue #2812). */
export const DEFAULT_CLAUDE_MODEL_QUALITY_FIX = "sonnet" as const;

/**
 * Question phase model — Opus top tier (effort: high, Issues #3229, #2560).
 * A planning-shaped phase: the Vibe Coder interprets the user's words into an
 * implementable state. Effort, not tier, is what marks it out.
 */
export const DEFAULT_CLAUDE_MODEL_QUESTION = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/**
 * Clarification phase model — Opus top tier (effort: high, Issues #3229, #2560).
 * A planning-shaped phase: the Vibe Coder interprets the user's words into an
 * implementable state. Effort, not tier, is what marks it out.
 */
export const DEFAULT_CLAUDE_MODEL_CLARIFICATION = DEFAULT_CLAUDE_MODEL_TOP_TIER;

/**
 * Spelling fix phase model — Haiku (secondary tier lever, effort: low).
 * Simplest, lowest-volume task; the ~5× Opus premium buys nothing here.
 */
export const DEFAULT_CLAUDE_MODEL_SPELLING_FIX = "haiku" as const;

/**
 * Summarise phase model — Haiku (secondary tier lever, effort: low).
 * Lightweight compression, but fed the largest inputs (whole sessions); the
 * #2393 escalation lifts it to a 1M-window tier when an input would truncate.
 */
export const DEFAULT_CLAUDE_MODEL_SUMMARISE = "haiku" as const;

/**
 * Health check phase model — Haiku (secondary tier lever, effort: low).
 * Trivial pre-flight ("Respond with exactly: OK") run frequently — keep cheap.
 */
export const DEFAULT_CLAUDE_MODEL_HEALTH = "haiku" as const;

/**
 * Model tier fallback mapping (Issue #1112, #2619).
 *
 * Maps each model tier to its next-cheaper alternative.
 * Used by the budget-exceeded fallback feature to downgrade models.
 * Fable 5 is the top tier above Opus, so the chain degrades
 * fable → opus → sonnet → haiku.
 */
export const MODEL_FALLBACK_MAP: Readonly<Record<string, string | null>> = {
  fable: "opus",
  opus: "sonnet",
  sonnet: "haiku",
  haiku: null,
} as const;

/**
 * Look up the cheaper fallback model for a given model string.
 *
 * Handles both short names (e.g. "opus") and full model IDs
 * (e.g. "claude-opus-4-7"). Returns null if no cheaper model
 * exists or the model is unrecognised.
 *
 * Issue #1112: Foundational utility for budget-exceeded fallback.
 */
export function getCheaperModel(currentModel: string): string | null {
  // Direct match on short name
  if (currentModel in MODEL_FALLBACK_MAP) {
    return MODEL_FALLBACK_MAP[currentModel] ?? null;
  }

  // Try to extract tier from full model ID (e.g. "claude-opus-4-6")
  for (const tier of Object.keys(MODEL_FALLBACK_MAP)) {
    if (
      currentModel.includes(`-${tier}-`) || currentModel.includes(`-${tier}`)
    ) {
      return MODEL_FALLBACK_MAP[tier] ?? null;
    }
  }

  return null;
}

/**
 * Phase-specific model defaults (Issue #1071, #2391).
 *
 * Maps phase names to their default model. Phases not listed here
 * fall back to the base CLAUDE_MODEL env var (or no model args).
 *
 * Routing (Issues #2391, #2621, #3229, #2560): effort (PHASE_EFFORT_DEFAULTS)
 * is the *primary* cost lever; model tier is the *secondary* lever, and since
 * #2560 it is applied at the cheap end only. The eight planning-shaped
 * phases (planning, grill_me, refinement, revision, question, clarification,
 * quorum, quorum_judge) run on the Fable top tier at "high" effort (#5081),
 * because wherever the Vibe Coder interprets the user's words into an
 * implementable state a better interpretation compounds across every
 * downstream sub-issue and PR (#2621, #3229); `issue` runs on the Opus manager,
 * pinned above the Sonnet `standard` tier (#5081). The reactive phases
 * (ci_fix, pr_feedback, quality_fix, merge_conflict) run on Sonnet at "high"
 * (#2812). The three trivial phases
 * (spelling_fix, summarise, health) stay on the cheaper Haiku tier. The map
 * stays populated (rather than empty) so each phase is explicitly pinned
 * regardless of the CLI's own default, while the override chain keeps tier
 * fully tunable.
 */
export const PHASE_MODEL_DEFAULTS: Readonly<Record<string, string>> = {
  ...modelsForPhaseTiers({
    best: DEFAULT_CLAUDE_MODEL_TOP_TIER,
    standard: DEFAULT_CLAUDE_MODEL_STANDARD_TIER,
    fast: DEFAULT_CLAUDE_MODEL_HEALTH,
  }),
  // Issue #5081: the Opus manager sits above the Sonnet standard tier.
  issue: DEFAULT_CLAUDE_MODEL_ISSUE,
};

// ---------------------------------------------------------------------------
// Codex per-phase routing (Issue #363, parent #357)
//
// The Codex CLI has both levers Claude has — `--model` and
// `-c model_reasoning_effort=…` — so the phase cost design documented in
// docs/MODEL-AND-CACHING.md applies to it unchanged: effort is the primary
// lever, model tier the secondary one applied at both extremes. The tables
// below therefore mirror PHASE_MODEL_DEFAULTS / PHASE_EFFORT_DEFAULTS key for
// key, with Codex model ids and Codex effort values substituted.
//
// The model ids are an implementation decision (Issue #363 leaves the "correct"
// ids open): a sane cheap/base/top mapping over the current Codex-capable
// OpenAI line-up. Explicit configuration always overrides them — a
// `CODEX_MODEL_<PHASE>` env var, a per-repo `codex_phase_model_overrides`
// entry, a per-repo `codex_model` base tier, or a global
// `codex_phase_model_overrides` entry — so a deployment on a different line-up
// re-pins the tier without a code change.
// ---------------------------------------------------------------------------

/**
 * Top Codex model tier — Codex's Opus (Issue #363; owner decision
 * 2026-10-22).
 *
 * `gpt-6-astra`, "frontier intelligence for the most demanding work" in the
 * account's Codex models catalogue. Reserved for the planning-shaped phases
 * and the reviewer role, where a better judgement compounds across every
 * downstream sub-issue and PR. The `gpt-5*` ids this replaced were refused by
 * the ChatGPT login (Issue #4019).
 */
export const DEFAULT_CODEX_MODEL_TOP_TIER = "gpt-6-astra" as const;

/**
 * Base Codex model tier — Codex's Sonnet (Issue #363; owner decision
 * 2026-10-22).
 *
 * `gpt-6.1-sol`, the catalogue's "latest workhorse model". The `issue`
 * manager and every non-extreme phase run on it, differentiated by effort
 * rather than by tier.
 */
export const DEFAULT_CODEX_MODEL = "gpt-6.1-sol" as const;

/**
 * Cheap Codex model tier — Codex's Haiku (Issue #363; owner decision
 * 2026-10-22).
 *
 * `gpt-6-luna`, the catalogue's "fast and affordable model for easier
 * tasks". The executor role and the three trivial phases (`spelling_fix`,
 * `summarise`, `health`) run on it. The flagship premium buys nothing on a
 * typo fix.
 */
export const DEFAULT_CODEX_MODEL_CHEAP_TIER = "gpt-6-luna" as const;

/**
 * Reasoning-effort levels the Codex CLI accepts for
 * `-c model_reasoning_effort=…` (Issue #363).
 *
 * Four levels, not Claude's five: Codex has `minimal` below `low` and nothing
 * above `high`, so Claude's `xhigh`/`max` have no Codex equivalent and the
 * planning-shaped phases top out at `high`.
 */
export const CODEX_EFFORT_LEVELS = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
} as const;

/**
 * Per-phase Codex model defaults (Issue #363).
 *
 * Same phase keys as {@link PHASE_MODEL_DEFAULTS}, same tier design: the
 * planning-shaped phases (planning, grill_me, both Quorum phases, refinement,
 * revision, question, clarification) take the top tier; the trivial trio takes
 * the cheap tier; everything else runs on the base tier and varies effort.
 */
export const CODEX_PHASE_MODEL_DEFAULTS: Readonly<Record<string, string>> =
  modelsForPhaseTiers({
    best: DEFAULT_CODEX_MODEL_TOP_TIER,
    standard: DEFAULT_CODEX_MODEL,
    fast: DEFAULT_CODEX_MODEL_CHEAP_TIER,
  });

/**
 * Per-phase Codex reasoning-effort defaults (Issue #363).
 *
 * Same phase keys and the same tiering as {@link PHASE_EFFORT_DEFAULTS},
 * clamped to the four levels Codex accepts: the planning-shaped phases and
 * `issue` run at `high`, the reactive phases (including `merge_conflict`) at
 * `medium`, and the trivial phases plus `compaction` at `low`.
 */
export const CODEX_PHASE_EFFORT_DEFAULTS: Readonly<Record<string, string>> = {
  planning: CODEX_EFFORT_LEVELS.high,
  grill_me: CODEX_EFFORT_LEVELS.high,
  quorum: CODEX_EFFORT_LEVELS.high,
  quorum_judge: CODEX_EFFORT_LEVELS.high,
  refinement: CODEX_EFFORT_LEVELS.high,
  revision: CODEX_EFFORT_LEVELS.high,
  question: CODEX_EFFORT_LEVELS.high,
  clarification: CODEX_EFFORT_LEVELS.high,
  issue: CODEX_EFFORT_LEVELS.high,
  ci_fix: CODEX_EFFORT_LEVELS.medium,
  pr_feedback: CODEX_EFFORT_LEVELS.medium,
  quality_fix: CODEX_EFFORT_LEVELS.medium,
  // Issue #4174: reactive code, so medium like ci_fix, not the issue manager's high.
  merge_conflict: CODEX_EFFORT_LEVELS.medium,
  spelling_fix: CODEX_EFFORT_LEVELS.low,
  summarise: CODEX_EFFORT_LEVELS.low,
  health: CODEX_EFFORT_LEVELS.low,
  // Issue #4174: a summarising turn, low like summarise.
  compaction: CODEX_EFFORT_LEVELS.low,
} as const;

// ---------------------------------------------------------------------------
// Gemini per-phase routing (Issue #364, parent #357)
//
// The Gemini CLI has one of the two levers: `--model`, but no
// reasoning-effort option at all. The model half of the phase cost design
// documented in docs/MODEL-AND-CACHING.md therefore applies unchanged, and the
// table below mirrors PHASE_MODEL_DEFAULTS key for key with Gemini model ids.
// There is deliberately no GEMINI_PHASE_EFFORT_DEFAULTS: a table of efforts
// the CLI can never apply would be dead configuration. An effort that is
// nonetheless requested for a Gemini phase is reported loudly by
// `gemini_executor.ts` rather than dropped in silence (Issue #3234).
//
// The model ids are an implementation decision (Issue #364 leaves the
// "correct" ids open): a sane cheap/base/top mapping over the current Gemini
// line-up. Explicit configuration always overrides them — a
// `GEMINI_MODEL_<PHASE>` env var, a per-repo `gemini_phase_model_overrides`
// entry, a per-repo `gemini_model` base tier, or a global
// `gemini_phase_model_overrides` entry — so a deployment on a different
// line-up re-pins the tier without a code change.
// ---------------------------------------------------------------------------

/**
 * Top Gemini model tier — the reasoning flagship (Issue #364).
 *
 * Reserved for the planning-shaped phases, where the Vibe Coder interprets the
 * user's words into an implementable state and a better interpretation
 * compounds across every downstream sub-issue and PR.
 */
export const DEFAULT_GEMINI_MODEL_TOP_TIER = "gemini-2.5-pro" as const;

/**
 * Base Gemini model tier (Issue #364) — the general-purpose model every
 * non-extreme phase runs on. Gemini has no effort lever to differentiate them
 * further, so the tier itself carries the whole routing decision.
 */
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash" as const;

/**
 * Cheap Gemini model tier (Issue #364) — the small model the three trivial
 * phases (`spelling_fix`, `summarise`, `health`) run on, mirroring Claude's
 * Haiku tier. The flagship premium buys nothing on a typo fix.
 */
export const DEFAULT_GEMINI_MODEL_CHEAP_TIER = "gemini-2.5-flash-lite" as const;

/**
 * Per-phase Gemini model defaults (Issue #364).
 *
 * Same phase keys as {@link PHASE_MODEL_DEFAULTS}, same tier design: the
 * planning-shaped phases (planning, grill_me, both Quorum phases, refinement,
 * revision, question, clarification) take the top tier; the trivial trio takes
 * the cheap tier; everything else runs on the base tier.
 */
export const GEMINI_PHASE_MODEL_DEFAULTS: Readonly<Record<string, string>> =
  modelsForPhaseTiers({
    best: DEFAULT_GEMINI_MODEL_TOP_TIER,
    standard: DEFAULT_GEMINI_MODEL,
    fast: DEFAULT_GEMINI_MODEL_CHEAP_TIER,
  });

// ---------------------------------------------------------------------------
// DeepSeek per-phase routing (Issue #413, parent #396)
//
// DeepSeek is carried on the *Claude* CLI, so its argv shape is Claude's — and
// Claude's routing resolves to tier aliases (`fable`, `opus`, `sonnet`,
// `haiku`), which DeepSeek's endpoint cannot resolve. A provider with no
// routing of its own would therefore send an Anthropic tier alias to a
// third-party endpoint and fail mid-run, so every phase is pinned here to a
// real DeepSeek model id.
//
// The CLI's `--effort` flag is not reachable either: DeepSeek's
// Anthropic-compatible endpoint does not implement Anthropic's effort control.
// There is deliberately no DEEPSEEK_PHASE_EFFORT_DEFAULTS and no DeepSeek
// effort config key — either would be dead configuration. An effort requested
// for a DeepSeek phase is reported loudly by `deepseek_executor.ts` rather than
// dropped in silence (Issue #3234), which is the Gemini precedent (Issue #364).
//
// Explicit configuration always overrides these — a `DEEPSEEK_MODEL_<PHASE>`
// env var, a per-repo `deepseek_phase_model_overrides` entry, a per-repo
// `deepseek_model` base tier, or a global `deepseek_phase_model_overrides`
// entry — so a deployment on a different line-up re-pins the tier without a
// code change.
// ---------------------------------------------------------------------------

/**
 * Top DeepSeek model tier — the pro model (Issue #413).
 *
 * Reserved for the planning-shaped phases, where the Vibe Coder interprets the
 * user's words into an implementable state and a better interpretation
 * compounds across every downstream sub-issue and PR.
 */
export const DEFAULT_DEEPSEEK_MODEL_TOP_TIER = "deepseek-v4-pro" as const;

/**
 * Base DeepSeek model tier (Issue #413) — the general-purpose model every
 * other phase runs on. DeepSeek has no usable effort lever, so the tier itself
 * carries the whole routing decision.
 */
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash" as const;

/**
 * Per-phase DeepSeek model defaults (Issue #413).
 *
 * Same phase keys as {@link PHASE_MODEL_DEFAULTS}: the planning-shaped phases
 * (planning, grill_me, both Quorum phases, refinement, revision, question,
 * clarification) take the reasoning model; everything else takes the base
 * tier.
 *
 * There is no cheap rung here, unlike Claude and Gemini: DeepSeek publishes no
 * third, cheaper tier, so the trivial trio (`spelling_fix`, `summarise`,
 * `health`) runs on `deepseek-flash` too. That is a deliberate absence, not an
 * omission.
 */
export const DEEPSEEK_PHASE_MODEL_DEFAULTS: Readonly<Record<string, string>> =
  modelsForPhaseTiers({
    best: DEFAULT_DEEPSEEK_MODEL_TOP_TIER,
    standard: DEFAULT_DEEPSEEK_MODEL,
    fast: DEFAULT_DEEPSEEK_MODEL,
  });

/** Concrete provider models for the shared best/standard/fast policy. */
export const PROVIDER_MODEL_TIERS = {
  claude: {
    best: DEFAULT_CLAUDE_MODEL_TOP_TIER,
    standard: DEFAULT_CLAUDE_MODEL_STANDARD_TIER,
    fast: DEFAULT_CLAUDE_MODEL_HEALTH,
  },
  codex: {
    best: DEFAULT_CODEX_MODEL_TOP_TIER,
    standard: DEFAULT_CODEX_MODEL,
    fast: DEFAULT_CODEX_MODEL_CHEAP_TIER,
  },
  gemini: {
    best: DEFAULT_GEMINI_MODEL_TOP_TIER,
    standard: DEFAULT_GEMINI_MODEL,
    fast: DEFAULT_GEMINI_MODEL_CHEAP_TIER,
  },
  deepseek: {
    best: DEFAULT_DEEPSEEK_MODEL_TOP_TIER,
    standard: DEFAULT_DEEPSEEK_MODEL,
    fast: DEFAULT_DEEPSEEK_MODEL,
  },
} as const;

/**
 * Overrides accepted by {@link buildDefaultWorkerConfig}. Issue #2166: typed as
 * `Partial<WorkerConfig>` so a misspelt key is caught at compile time.
 */
type DefaultConfigOverrides = Partial<WorkerConfig>;

/**
 * Build a default WorkerConfig with all operational values filled in.
 *
 * Use this to construct a WorkerConfig without specifying every field.
 * Pass overrides to customise specific values.
 *
 * Issue #277: Centralised default config builder to keep things DRY.
 * Issue #2166: Returns a concrete `WorkerConfig` (previously `any`) so the
 *   literal below is structurally checked against the interface. Excess
 *   fields and missing required fields are both compile-time errors.
 */
export function buildDefaultWorkerConfig(
  overrides: DefaultConfigOverrides = {},
): WorkerConfig {
  return {
    allowedAuthors: [],
    allowedAuthor: "",
    prReviewer: "",
    prReviewers: [],
    repos: [],
    // Issue #1834: issueLabels is hardwired — only the top-priority label
    // is iterated by the configured-label collector. The work-on and
    // low-priority labels have dedicated, author-checked collectors.
    issueLabels: [LABEL_DEFAULTS.topPriorityLabel],
    // Issue #1066: axis 2 only — the known bots whose input we act on. Axis
    // 1 (who may direct work) is derived from collaborators and starts empty.
    authorisedCommenters: [...DEFAULT_TRUSTED_INPUT_BOTS],
    // Issue #3528: identity-guard allowlist. Empty by default — the guard
    // warns loudly that it is inactive until operators configure it.
    serviceAccounts: [],
    // Issue #3530: service-account auth env (gh_config_dir / ssh_key_path).
    // Empty defaults mean "ambient auth" — applyServiceAccountEnv is a no-op.
    ghConfigDir: "",
    sshKeyPath: "",
    trustedReviewBots: [...DEFAULT_TRUSTED_REVIEW_BOTS],
    fleetPrAuthors: [],
    workOnLabel: LABEL_DEFAULTS.workOnLabel,
    failedOnceLabel: LABEL_DEFAULTS.failedOnceLabel,
    failedLabel: LABEL_DEFAULTS.failedLabel,
    refineIssueLabel: LABEL_DEFAULTS.refineIssueLabel,
    planningLabel: LABEL_DEFAULTS.planningLabel,
    questionLabel: LABEL_DEFAULTS.questionLabel,
    needsRevisionLabel: LABEL_DEFAULTS.needsRevisionLabel,
    needsHumanLabel: LABEL_DEFAULTS.needsHumanLabel,
    grillMeLabel: LABEL_DEFAULTS.grillMeLabel,
    quorumLabel: LABEL_DEFAULTS.quorumLabel,
    lowPriorityLabel: LABEL_DEFAULTS.lowPriorityLabel,
    workDir: "",
    // Issue #4146: containment is the default — native is an explicit opt-in.
    runMode: DEFAULT_RUN_MODE,
    // Issue #622: dynamic is what every host did before the key existed, so
    // an unconfigured host tracks the latest exactly as it always has.
    updateMode: DEFAULT_UPDATE_MODE,
    // Issue #4067: the coding-agent provider seam defaults to Claude.
    agentProvider: DEFAULT_AGENT_PROVIDER_ID,
    // Issue #4108: only the active provider is enabled unless a deployment
    // enables more, so an existing deployment mounts exactly what it did.
    enabledAgentProviders: [DEFAULT_AGENT_PROVIDER_ID],
    agentProviderFallback: [],
    // Issue #2474: drain the held Claude token to zero rather than parking
    // the backlog at the week-pace projection. The default, because a pool
    // host has subscriptions to rotate and the outage fallback handles the
    // token that dies mid-issue — the projection guard's reservation buys
    // nothing there. `false` opts a host back into the guard.
    claudeWeekPaceDrain: true,
    claudeModel: "",
    // Issue #2654: configured best planning model for degraded-model detection.
    bestPlanningModel: DEFAULT_BEST_PLANNING_MODEL,
    claudeTimeout: OPERATIONAL_DEFAULTS.claudeTimeout,
    claudeMaxTurns: OPERATIONAL_DEFAULTS.claudeMaxTurns,
    minClaimRunwaySeconds: OPERATIONAL_DEFAULTS.minClaimRunwaySeconds,
    runTargetSeconds: OPERATIONAL_DEFAULTS.runTargetSeconds,
    runFinishSeconds: OPERATIONAL_DEFAULTS.runFinishSeconds,
    // Adaptive claim floor (Issue #245): the labels that mark a long job.
    claimLongJobLabels: [...DEFAULT_LONG_JOB_LABELS],
    progressExtensionEnabled: OPERATIONAL_DEFAULTS.progressExtensionEnabled,
    // Issue #1141: the agent transcript tee, off until configured on.
    agentTranscriptEnabled: OPERATIONAL_DEFAULTS.agentTranscriptEnabled,
    progressExtensionGrantSeconds:
      OPERATIONAL_DEFAULTS.progressExtensionGrantSeconds,
    progressExtensionStallSeconds:
      OPERATIONAL_DEFAULTS.progressExtensionStallSeconds,
    progressExtensionCheckSeconds:
      OPERATIONAL_DEFAULTS.progressExtensionCheckSeconds,
    callStormEnabled: OPERATIONAL_DEFAULTS.callStormEnabled,
    callStormCalls: OPERATIONAL_DEFAULTS.callStormCalls,
    callStormWindowSeconds: OPERATIONAL_DEFAULTS.callStormWindowSeconds,
    callStormNovelShare: OPERATIONAL_DEFAULTS.callStormNovelShare,
    // Issue #3628: quota-aware polling gate floors.
    quotaPollParkFloor: OPERATIONAL_DEFAULTS.quotaPollParkFloor,
    quotaPollParkNice: OPERATIONAL_DEFAULTS.quotaPollParkNice,
    quotaPollIdleFloor: OPERATIONAL_DEFAULTS.quotaPollIdleFloor,
    // Issue #3667: nice-derived poll cadence.
    pollCadenceLowCycles: OPERATIONAL_DEFAULTS.pollCadenceLowCycles,
    pollCadenceParkCycles: OPERATIONAL_DEFAULTS.pollCadenceParkCycles,
    // Issue #505: self-scheduling for auto-filed worker diagnostics.
    selfScheduleVerificationsEnabled:
      OPERATIONAL_DEFAULTS.selfScheduleVerificationsEnabled,
    selfScheduleDiagnosticsEnabled:
      OPERATIONAL_DEFAULTS.selfScheduleDiagnosticsEnabled,
    selfScheduleDiagnosticsMaxInFlight:
      OPERATIONAL_DEFAULTS.selfScheduleDiagnosticsMaxInFlight,
    prFeedbackTimeout: OPERATIONAL_DEFAULTS.prFeedbackTimeout,
    ciFixTimeout: OPERATIONAL_DEFAULTS.ciFixTimeout,
    claudeKillAfter: OPERATIONAL_DEFAULTS.claudeKillAfter,
    maxClarificationRounds: OPERATIONAL_DEFAULTS.maxClarificationRounds,
    sleepInterval: OPERATIONAL_DEFAULTS.sleepInterval,
    maxConcurrentIssues: OPERATIONAL_DEFAULTS.maxConcurrentIssues,
    creditWaitInterval: OPERATIONAL_DEFAULTS.creditWaitInterval,
    refinementTimeout: OPERATIONAL_DEFAULTS.refinementTimeout,
    refinementKillAfter: OPERATIONAL_DEFAULTS.refinementKillAfter,
    planningTimeout: OPERATIONAL_DEFAULTS.planningTimeout,
    planningKillAfter: OPERATIONAL_DEFAULTS.planningKillAfter,
    questionTimeout: OPERATIONAL_DEFAULTS.questionTimeout,
    questionKillAfter: OPERATIONAL_DEFAULTS.questionKillAfter,
    clarificationTimeout: OPERATIONAL_DEFAULTS.clarificationTimeout,
    clarificationKillAfter: OPERATIONAL_DEFAULTS.clarificationKillAfter,
    maxGrillMeRounds: OPERATIONAL_DEFAULTS.maxGrillMeRounds,
    grillMeTimeout: OPERATIONAL_DEFAULTS.grillMeTimeout,
    grillMeKillAfter: OPERATIONAL_DEFAULTS.grillMeKillAfter,
    quorumTimeout: OPERATIONAL_DEFAULTS.quorumTimeout,
    quorumKillAfter: OPERATIONAL_DEFAULTS.quorumKillAfter,
    quorumPlanners: defaultQuorumPlanners(),
    quorumJudge: defaultQuorumJudge(),
    maxRateLimitRetries: OPERATIONAL_DEFAULTS.maxRateLimitRetries,
    maxRateLimitWait: OPERATIONAL_DEFAULTS.maxRateLimitWait,
    trustedAuthorsCacheHours: OPERATIONAL_DEFAULTS.trustedAuthorsCacheHours,
    retryMaxDelay: OPERATIONAL_DEFAULTS.retryMaxDelay,
    maxIssueBodyTokens: OPERATIONAL_DEFAULTS.maxIssueBodyTokens,
    summariseTimeout: OPERATIONAL_DEFAULTS.summariseTimeout,
    summariseKillAfter: OPERATIONAL_DEFAULTS.summariseKillAfter,
    featureCheckTimeout: OPERATIONAL_DEFAULTS.featureCheckTimeout,
    claudeNoOutputTimeout: OPERATIONAL_DEFAULTS.claudeNoOutputTimeout,
    qualityCheckTimeout: OPERATIONAL_DEFAULTS.qualityCheckTimeout,
    // Issue #2166: claimChurnThreshold is consumed by shell scripts via the
    // CLAIM_CHURN_THRESHOLD env var, not via WorkerConfig — the previous
    // builder field was dead (no `config.claimChurnThreshold` reader exists).
    healthCacheTtl: OPERATIONAL_DEFAULTS.healthCacheTtl,
    shuffleRepos: DEFAULT_SHUFFLE_REPOS,
    workerName: DEFAULT_WORKER_NAME,
    enableModelFallback: OPERATIONAL_DEFAULTS.enableModelFallback,
    minDiskSpaceMb: OPERATIONAL_DEFAULTS.minDiskSpaceMb,
    syncMilestoneBranches: OPERATIONAL_DEFAULTS.syncMilestoneBranches,
    fastFailureSeconds: OPERATIONAL_DEFAULTS.fastFailureSeconds,
    repoFastFailureThreshold: OPERATIONAL_DEFAULTS.repoFastFailureThreshold,
    repoFastFailureWindowHours: OPERATIONAL_DEFAULTS.repoFastFailureWindowHours,
    staleFailedDiagnosticDays: OPERATIONAL_DEFAULTS.staleFailedDiagnosticDays,
    stalePlanningWarningDays: OPERATIONAL_DEFAULTS.stalePlanningWarningDays,
    phaseModelOverrides: {},
    phaseEffortOverrides: {},
    codexPhaseModelOverrides: {},
    codexPhaseEffortOverrides: {},
    geminiPhaseModelOverrides: {},
    deepseekPhaseModelOverrides: {},
    issueExecutorSplit: OPERATIONAL_DEFAULTS.issueExecutorSplit,
    issueSubAgentTier: OPERATIONAL_DEFAULTS.issueSubAgentTier,
    issueReviewerAgents: OPERATIONAL_DEFAULTS.issueReviewerAgents,
    externalOrchestration: OPERATIONAL_DEFAULTS.externalOrchestration,
    externalOrchestrationSettings: {},
    includeRecentActivity: OPERATIONAL_DEFAULTS.includeRecentActivity,
    recentActivityMergedPrLimit:
      OPERATIONAL_DEFAULTS.recentActivityMergedPrLimit,
    recentActivityCommitLimit: OPERATIONAL_DEFAULTS.recentActivityCommitLimit,
    recentActivityMaxTokens: OPERATIONAL_DEFAULTS.recentActivityMaxTokens,
    recentActivityCacheTtlSeconds:
      OPERATIONAL_DEFAULTS.recentActivityCacheTtlSeconds,
    includeCodebaseMap: OPERATIONAL_DEFAULTS.includeCodebaseMap,
    // Fresh object per config: the default must never be shared and mutated.
    codegraphContext: {
      enabled: OPERATIONAL_DEFAULTS.codegraphContext.enabled,
    },
    rtkOutput: { enabled: OPERATIONAL_DEFAULTS.rtkOutput.enabled },
    // Issue #4955. `learnings_repo` is read by the learnings persistence in
    // `lib/token_economizer_learnings.ts` (pull at launch, push after each spawn).
    tokenEconomizer: {
      enabled: OPERATIONAL_DEFAULTS.tokenEconomizer.enabled,
      learningsRepo: OPERATIONAL_DEFAULTS.tokenEconomizer.learningsRepo,
      microskills: OPERATIONAL_DEFAULTS.tokenEconomizer.microskills,
      loopguard: OPERATIONAL_DEFAULTS.tokenEconomizer.loopguard,
    },
    timelineCacheTtlSeconds: OPERATIONAL_DEFAULTS.timelineCacheTtlSeconds,
    enableSessionResume: OPERATIONAL_DEFAULTS.enableSessionResume,
    verbosity: DEFAULT_VERBOSITY,
    contextBudgetWarningPercent:
      OPERATIONAL_DEFAULTS.contextBudgetWarningPercent,
    contextBudgetErrorPercent: OPERATIONAL_DEFAULTS.contextBudgetErrorPercent,
    contextBudgetBlockPercent: OPERATIONAL_DEFAULTS.contextBudgetBlockPercent,
    // Issue #2166: includeUntrustedComments is required on WorkerConfig
    // (Issue #1340) and was missing from the builder literal because the
    // previous `any` return type silently allowed the gap.
    includeUntrustedComments: OPERATIONAL_DEFAULTS.includeUntrustedComments,
    // Issue #2166/#2873: comment-rate-limit fields (maxTotalCommentChars,
    // maxUntrustedCommentChars, maxUntrustedCommentCount, commentFloodThreshold)
    // live in COMMENT_RATE_LIMIT_DEFAULTS in comment_rate_limiter.ts, not on
    // WorkerConfig. They are enforced by prepareTrustAnnotatedComments() in
    // comment_trust_filter.ts, which applies the caps and flood detection to
    // every comment forwarded into a Claude prompt.
    closedPrCooldownSeconds: OPERATIONAL_DEFAULTS.closedPrCooldownSeconds,
    unassignOnPrCreated: OPERATIONAL_DEFAULTS.unassignOnPrCreated,
    staleWorkDirDays: OPERATIONAL_DEFAULTS.staleWorkDirDays,
    updateRetryMaxAttempts: OPERATIONAL_DEFAULTS.updateRetryMaxAttempts,
    updateRetryBackoffSeconds: [
      ...OPERATIONAL_DEFAULTS.updateRetryBackoffSeconds,
    ],
    baselineAwareQualityGate: OPERATIONAL_DEFAULTS.baselineAwareQualityGate,
    infraRetryBackoffMs: OPERATIONAL_DEFAULTS.infraRetryBackoffMs,
    // Issue #3582: auto-fix attempt cap per stable failure signature.
    maxAutoFixAttempts: OPERATIONAL_DEFAULTS.maxAutoFixAttempts,
    // Issue #2401: default to an empty map → uniform idle-task draw. An
    // operator opts into biasing via `idle_task_template_weights`.
    idleTaskTemplateWeights: {},
    // Issue #4003/#4011: the converged cadence policy ships as the default —
    // an operator who changes nothing gets weekly `sonnet` and monthly `fable`
    // floors on the three important templates. Cloned so a caller mutating the
    // built config can never corrupt the shared default.
    idleTaskCadence: cloneCadencePolicy(DEFAULT_CADENCE_POLICY),
    // Issue #2622: per-tool minimum version floors for software auto-update.
    softwareMinVersions: { ...OPERATIONAL_DEFAULTS.softwareMinVersions },
    // Issue #846 (part of #843): no custom label → prompt mappings until an
    // operator opts in — the feature is off by default.
    customLabelPrompts: [],
    // Issue #806: no hooks configured — an existing configuration without a
    // `callbacks` block behaves exactly as before.
    callbacks: noCallbacks(),
    // Issue #2098: Graft off. Spread so a caller mutating the built config
    // cannot corrupt the shared default.
    graftContext: { ...OPERATIONAL_DEFAULTS.graftContext },
    ...overrides,
  };
}
