import { isAutomaticProviderRoutingActive } from "../provider_auto_state.ts";
import {
  AllocationAdmissionError,
  type IssueAllocationSelection,
} from "../subscription_allocation_runtime.ts";
import {
  effectiveRoleSelections,
  resolveIssueOrchestration,
  resolveOrchestrationSettings,
} from "../orchestration/role_config.ts";
import { classifyRunFailure } from "../run_outcome_classifier.ts";
import { AgentTurnLimitError } from "../claude_turn_limit.ts";
import { billedResultOfError } from "../failed_invocation_result.ts";
import { UnfinishedIssueExecutorError } from "../issue_executor_enforcement.ts";
import {
  GUEST_MEMORY_FLOOR_MARKER,
  GuestMemoryFloorError,
} from "../guest_memory_floor.ts";
import { HostDiskParkError } from "../heavy_build_gate.ts";
/**
 * Phase 3 — Execute Claude.
 *
 * Builds the prompt with per-repo customisations, invokes Claude with
 * timeout/retry, records the prompts commit and session resume state,
 * then detects whether any code changes were actually produced. Single
 * responsibility: drive Claude and classify the outcome (continue /
 * early_exit:no_changes / failure).
 *
 * Extracted from worker/deno/lib/issue_worker.ts (Issue #1527).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { redactSecrets } from "../secret_redaction.ts";
import {
  branchCriteriaFromSummary,
  buildNarrowScopePromptNote,
  buildRemainingWorkSection,
  buildSelfHealPlanningReason,
  loadSelfHealDecision,
  remainingCriteriaFromSummary,
} from "../self_heal_recovery.ts";
import {
  findMergedPartials,
  type MergedPartials,
} from "../merged_partial_prs.ts";
import { PLANNING_HANDOFF_ANCHOR } from "../planning_handoff_trust.ts";
import { loadPrSummary } from "../pr_summary_loader.ts";
import { hasAnalysisOnlyMarker } from "../analysis_only.ts";
import { tokenEconomizerSpawnOptions } from "../token_economizer_plugin.ts";
import { summariseTokenEconomizerRun } from "../token_economizer_run_stats.ts";
import { CLAUDE_PROVIDER_ID } from "../agent_provider.ts";
import { activateLifecycleAssignment } from "../lifecycle_recording.ts";
import { fingerprintWorkerReviewPolicy } from "../pr_completion_report.ts";

import type {
  ExternalOrchestrationSettings,
  IssueSubAgentTier,
  Logger,
} from "../../types.ts";
import { browserGranted } from "../browser_grant.ts";
import { issueRunCompareRef } from "../git_push.ts";
import {
  type IssueContext,
  type PhaseResult,
  type PhaseState,
  recordClaudeRunStats,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import { getPromptsCommit } from "../prompt_manager.ts";
import { promptOverrideMappings } from "../custom_label_prompts_config.ts";
import { LABEL_DEFAULTS } from "../config_defaults.ts";
import {
  detectScreenshotRequired,
  emptyRunFailureReason,
} from "../execute_claude_phase.ts";
import {
  describeGraftContext,
  graftContextFacts,
  graftQueryFor,
} from "../graft_context.ts";
import { isGraftContextEnabled } from "../graft_context_config.ts";
import { isIssueExecutorSplitEnabled } from "../issue_executor_split.ts";
import {
  buildIssueRunAgents,
  HAIKU_ISSUE_EXECUTOR_MODEL,
  ISSUE_EXECUTOR_MODEL,
} from "../issue_executor_agents.ts";
import { resolveIssueSubAgentTier } from "../issue_sub_agent_tier.ts";
import {
  buildRefusalFailureReason,
  decideRefusalAction,
  REFUSAL_RETRY_TIER,
  refusalsRecordedSince,
} from "../haiku_refusal_retry.ts";
import { postWorkOnRunStats } from "./completion_phase.ts";
import {
  buildQualityInstructions,
  getCustomInstructions,
} from "../repo_config.ts";
import { formatDetailedFailureMessage } from "../failure_message.ts";
import {
  adoptProviderSession,
  createSessionResumeState,
  recordPhaseCompletion,
} from "../session_resume.ts";
import { ensureHistoryDepth } from "../git_history.ts";
import { resolveComparableBaseRef } from "../git_base_ref.ts";
import {
  changesOnlyRunRecords,
  readBranchChangedPaths,
} from "../run_record_only.ts";
import { saveResumeState } from "../resume_state_store.ts";
import { handOnStreamSession } from "../stream_session.ts";
import { recordStreamHolderForRun } from "../stream_holder.ts";
import {
  resolveFleetAuthors,
  resolveFleetMaintenanceAuthorSet,
} from "../fleet_authors.ts";
import { issueRunRoleTreatments } from "../issue_assignment.ts";
import {
  agentProviderById,
  type AgentProviderDescriptor,
  plannedActiveAgentProvider,
  resolveAgentProvider,
  resolveInvocationAgentProvider,
  selectAgentProvider,
} from "../agent_provider.ts";
import { buildPriorProgressNote } from "../handover_prompt_note.ts";
import { planIssueRunProvider } from "../issue_run_provider_agents.ts";
import {
  ensureDraftContinuationPr,
  holdCompanionsOnOpenPr,
} from "../draft_continuation_pr.ts";
import {
  buildInterruptedWipCommitMessage,
  startWipCheckpoints,
} from "../wip_checkpoint.ts";
import {
  type InterruptedRunRelease,
  type PreservedRunWip,
  preserveRunWip,
  releaseInterruptedRun,
} from "./run_wip_preservation.ts";
import {
  type ClaudeRunResult,
  DEFAULT_MAX_TOTAL_INVOCATIONS,
} from "../claude_runner.ts";
import {
  classifyExistingPrForIssue,
  type ExistingPrDisposition,
  formatSupersededReason,
} from "../superseding_pr.ts";
import { claimStaleOutcome, supersededOutcome } from "../run_outcome.ts";
import {
  checkClaimFreshness,
  formatStaleClaimReason,
} from "../claim_freshness.ts";
import { buildProgressExtension } from "../progress_extension_runtime.ts";
import { describeRunHardCap, resolveRunHardCap } from "../run_hard_cap.ts";
import { extensionCeiling } from "../run_timeline.ts";
import {
  hasRunwayForInfraRetry,
  MIN_INFRA_RETRY_RUNWAY_SECONDS,
  shouldRetryInfrastructureFailure,
} from "../infra_retry.ts";
import {
  buildScheduledReleaseReason,
  getFailureCategoryDisplay,
} from "../failure_diagnosis.ts";
import {
  buildPromptTooLongReason,
  decidePromptTooLong,
  discardResumedSession,
  resumedSessionIdOf,
} from "../prompt_too_long.ts";
import { describeMemoryPressure } from "../memory_pressure.ts";
import {
  checkContextBudget,
  formatBudgetBreakdown,
} from "../context_budget.ts";
import {
  buildContextBudgetEscalationReason,
  buildContextComponents,
  handOffOversizedIssueToPlanning,
} from "../context_budget_guard.ts";
import { joinRedacted, redactedTail } from "../redacted_text.ts";
import { reportRunDeadline } from "../slot_context.ts";
import { prepareCodegraphRun } from "../codegraph_run.ts";
import { bindGraftRun } from "../graft_run.ts";
import { settingsJsonOption } from "../rtk_output.ts";

/**
 * True when the worker branch has at least one commit ahead of its base
 * (Issue #45). Used to detect a false-positive auth classification: a run that
 * produced commits is not a credential failure, so its outcome must not be
 * released as "no PR raised". Best-effort — any git error resolves to `false`
 * so the caller keeps its existing behaviour.
 */
async function branchHasCommitsAhead(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<boolean> {
  const base = await resolveComparableBaseRef(
    deps.git.runGitCommand,
    state.baseBranch,
    { cwd: state.repoPath },
  );
  if (!base.ok) return false;
  const log = await deps.git.runGitCommand(
    ["rev-list", "--count", `${base.value}..${state.branchName}`],
    { cwd: state.repoPath },
  );
  if (!log.ok || log.value.code !== 0) return false;
  return parseInt(log.value.stdout.trim(), 10) > 0;
}

/**
 * Heading of the failure a spent subscription window produces (Issue #4315).
 *
 * Exported because it is also the marker `workOnIssueExecuteClaude` reads to
 * skip the in-process infrastructure retry (Issue #1670): the phase has
 * already checkpointed the work and tried the pool's other credential, so a
 * retry would only bill a spawn into the same shut window. The check reads it
 * at the **start** of a `rate_limit` reason, never anywhere in it, because
 * other failure reasons quote the agent's own output (Issue #5037).
 */
export const USAGE_LIMIT_HEADING =
  "Claude usage limit reached (subscription window)";

/**
 * Heading of the run the Claude CLI stopped at its per-run turn cap
 * (error_max_turns, Issue #3701; released as `interrupted`, Issue #4949).
 *
 * Exported because it is also the marker `workOnIssueExecuteClaude` reads to
 * skip the in-process infrastructure retry: the cap is a policy stop, so a
 * retry would only bill the same capped run again. The work is already on
 * the issue branch and the next claim resumes it.
 */
export const TURN_LIMIT_HEADING = "Claude stopped at its per-run turn limit";

/**
 * The worker-written start of a turn-capped run's failure reason (Issue #4949).
 * The no-retry check matches this prefix only, never the heading anywhere in
 * the reason: other failure reasons quote the agent's own output, which may
 * contain the heading (PR #5025 review).
 */
export const TURN_LIMIT_REASON_PREFIX =
  `Run interrupted before completing — ${TURN_LIMIT_HEADING}`;

/**
 * Heading of the run a split issue run stopped with an executor sub-agent
 * still unfinished (Issue #5048; released as `interrupted`, not a crash).
 */
export const EXECUTOR_UNFINISHED_HEADING =
  "Claude stopped with executor work unfinished";

/**
 * The worker-written start of an executor-unfinished run's failure reason
 * (Issue #5048). Like {@link TURN_LIMIT_REASON_PREFIX}, it is not added to the
 * in-process retry check: the interrupted result keeps its one bounded retry,
 * which resumes the work from the preserved branch.
 */
export const EXECUTOR_UNFINISHED_REASON_PREFIX =
  `Run interrupted before completing — ${EXECUTOR_UNFINISHED_HEADING}`;

/**
 * Credential switches one exhausted execute phase may make (Issue #1670).
 *
 * A switch costs one billed invocation, so the loop is bounded rather than
 * walking the whole pool: one switch covers the token this phase exhausted,
 * and #1669's pre-spawn gate — which answers `noEligibleCredential` without
 * spawning — is what ends the sequence when nothing else can serve.
 */
const MAX_USAGE_LIMIT_CREDENTIAL_SWITCHES = 1;

/**
 * Execute-budget seconds below which a switched-to credential is not worth
 * spawning: the phase deadline bounds the switch, so a run with minutes left
 * parks its work for the next claim instead of billing an invocation that
 * cannot finish (VibeCoder#174 made the same call for the infra retry).
 */
const MIN_CREDENTIAL_SWITCH_RUNWAY_SECONDS = 60;

/**
 * True when the runner gave up on the subscription's usage window
 * (Issue #4315): exit 2 **carrying the limit evidence**. Exit 2 alone is not
 * enough — the #3648 invocation budget gives up with the same status and no
 * `usageLimit`, and switching credential would not help it.
 */
function isUsageLimitResult(result: ClaudeRunResult): boolean {
  return result.exitCode === 2 && result.usageLimit !== undefined;
}

/**
 * What is left of the #3648 call ceiling after `result`'s call, so the
 * credential switch spends the same budget rather than opening a fresh one.
 * At least 1 — a switch worth making is worth one invocation — and undefined
 * when the runner did not report what it billed (a test double, an older
 * result), which leaves the default ceiling exactly as it was.
 */
function remainingInvocationBudget(
  result: ClaudeRunResult,
): number | undefined {
  if (result.invocationsBilled === undefined) return undefined;
  return Math.max(
    1,
    DEFAULT_MAX_TOTAL_INVOCATIONS - result.invocationsBilled,
  );
}

/**
 * Why an exhausted run parks on its branch instead of switching credential
 * (Issue #1670), or `undefined` when a switch is still worth making.
 */
function describeUsageLimitPark(
  result: ClaudeRunResult,
  context: { credentialSwitches: number; runwaySeconds: number },
): string | undefined {
  if (result.noEligibleCredential) {
    return "no credential in the pool passed the quota gate (Issue #1669)";
  }
  if (context.credentialSwitches >= MAX_USAGE_LIMIT_CREDENTIAL_SWITCHES) {
    return `this phase has already switched credential ` +
      `${context.credentialSwitches} time(s)`;
  }
  if (context.runwaySeconds < MIN_CREDENTIAL_SWITCH_RUNWAY_SECONDS) {
    return `only ${Math.max(0, Math.round(context.runwaySeconds))}s of the ` +
      `execute budget remain — too little for another invocation to finish`;
  }
  return undefined;
}

/**
 * Existing PR for this issue, classified as absent / open / superseding
 * (Issue #218). Every interrupted-run branch asks this instead of "did
 * `findExistingPrForIssue` return anything" — a merged sibling PR is not a
 * reason to carry on as though this run had succeeded.
 */
function classifyExistingPr(
  ctx: IssueContext,
  deps: WorkerDeps,
): Promise<ExistingPrDisposition> {
  return classifyExistingPrForIssue(ctx.repo, ctx.issueNumber, {
    findExistingPrForIssue: deps.pr.findExistingPrForIssue,
    runGhCommand: deps.github.runGhCommand,
    warn: (m: string) => deps.logger.warn(m),
  });
}

/**
 * Stop the run because a merged/closed PR already resolved the issue
 * (Issue #218) — not a failure, so no failure label, no `unknown` class and
 * no auto-filed run-failure issue.
 */
function supersededResult(
  phase: string,
  disposition: Extract<ExistingPrDisposition, { kind: "superseded" }>,
  wip: PreservedRunWip,
  deps: WorkerDeps,
): PhaseResult {
  const reason = formatSupersededReason(disposition, wip.wipNote);
  deps.logger.warn(
    `Issue already resolved by ${
      disposition.prState === "MERGED" ? "merged" : "closed"
    } PR #${disposition.prNumber} — stopping this run rather ` +
      `than continuing against a branch that has nothing left to raise ` +
      `(Issue #218)`,
    {
      phase,
      prUrl: disposition.prUrl,
      ...(disposition.headRefName ? { prBranch: disposition.headRefName } : {}),
      ...(wip.wipNote ? { wip: wip.wipNote } : {}),
    },
  );
  return {
    category: "unknown",
    status: "early_exit",
    reason,
    outcome: supersededOutcome({
      phase,
      prUrl: disposition.prUrl,
      prNumber: disposition.prNumber,
      prState: disposition.prState,
      ...(wip.wipNote ? { wipNote: wip.wipNote } : {}),
    }),
  };
}

/**
 * Build the prompt and execute Claude to implement the issue.
 *
 * Handles prompt building, Claude invocation with timeout, change
 * detection, and self-healing for timeouts/no-changes.
 *
 * Issue #1550: Wraps the phase body in a bounded in-process retry for
 * infrastructure-category failures (timeout/zero-output, rate limit,
 * internal error). On infra-category failure the phase sleeps briefly and
 * re-runs once before surfacing the failure, so transient environment
 * blips do not apply the `failed-once` label.
 */
export async function workOnIssueExecuteClaude(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  const result = await executeWithRefusalRetry(ctx, state, deps);
  if (result.status !== "failure") return result;

  // Issue #4374: a SIGKILL under memory pressure that is still high at the
  // kill is not retried — the retry re-runs the same workload into the same
  // memory (observed live: #4189 killed at 23 min, retried, killed again at
  // 90 s). Release now with the reading in the diagnostics instead of paying
  // a second billed start. An `ok`/`unknown` reading keeps the one bounded
  // #1550 retry: transient pressure often passes.
  const pressure = state.lastKillMemoryPressure;
  if (pressure?.level === "high") {
    deps.logger.warn(
      "Not retrying the killed run in-process: memory pressure was still " +
        "high at the kill, so a retry would meet the same wall (Issue #4374)",
      { phase: "execute", memoryPressure: describeMemoryPressure(pressure) },
    );
    return result;
  }

  // Issue #1670: a spent subscription window is not a blip a retry outlasts.
  // The phase has already checkpointed the work on the issue branch, written
  // the resume pointer, and — where the pool had one — tried another
  // credential. Retrying in-process would bill a spawn into the same shut
  // window; the next claim resumes from the branch instead. Only the
  // worker-written start of a rate_limit reason matches: killed and
  // interrupted reasons quote the agent's own output (Issue #5037).
  if (
    result.category === "rate_limit" &&
    result.reason?.startsWith(USAGE_LIMIT_HEADING)
  ) {
    deps.logger.warn(
      "Not retrying the run in-process: the subscription window is spent " +
        "and the work is parked on the issue branch (Issue #1670)",
      { phase: "execute" },
    );
    return result;
  }

  // Issue #4949: the Claude turn cap is a policy stop, not a fault. The phase
  // has already preserved the work on the issue branch with a handover note;
  // a retry would only bill the same capped run again, so the next claim
  // resumes from the branch instead.
  if (
    result.category === "interrupted" &&
    result.reason?.startsWith(TURN_LIMIT_REASON_PREFIX)
  ) {
    deps.logger.warn(
      "Not retrying the run in-process: the Claude turn cap is a policy stop " +
        "and the work is on the issue branch; the next claim resumes it (Issue #4949)",
      { phase: "execute" },
    );
    return result;
  }

  // Issue #4815: a guest memory stop is not retried in-process for the same
  // reason as #4374: the retry would start the workload into the memory that
  // just fell below the floor. The work is preserved; the next claim resumes it.
  if (
    result.category === "interrupted" &&
    result.reason?.startsWith(GUEST_MEMORY_FLOOR_MARKER)
  ) {
    deps.logger.warn(
      "Not retrying the run in-process: the guest memory floor stopped it " +
        "and the work is on the issue branch; the next claim resumes it (Issue #4815)",
      { phase: "execute" },
    );
    return result;
  }

  // VibeCoder#174: a retry needs runway. Late in the cycle the retry gets
  // the 60 s execute floor, cannot possibly finish, and its verdict replaces
  // the first attempt's (which may have preserved WIP). Keep the first
  // attempt's outcome and let the next cycle resume the branch.
  if (!hasRunwayForInfraRetry(ctx.cycleDeadlineEpochMs)) {
    deps.logger.warn(
      "Not retrying the failed run in-process: fewer than " +
        `${MIN_INFRA_RETRY_RUNWAY_SECONDS}s of cycle runway remain, so a ` +
        "retry could not finish — the next cycle resumes the branch " +
        "(VibeCoder#174)",
      {
        phase: "execute",
        category: result.category,
        runwaySeconds: Math.max(
          0,
          Math.round(((ctx.cycleDeadlineEpochMs ?? 0) - Date.now()) / 1000),
        ),
      },
    );
    return result;
  }

  const shouldRetry = await shouldRetryInfrastructureFailure(
    "execute",
    result.reason,
    state,
    deps.logger,
    {
      category: result.category,
      backoffMs: ctx.config.infraRetryBackoffMs,
      cycleDeadlineEpochMs: ctx.cycleDeadlineEpochMs,
    },
  );
  if (!shouldRetry) return result;

  return await executeWithRefusalRetry(ctx, state, deps);
}

/** The sub-agent tier this attempt runs on: sonnet once a refusal was seen. */
function runSubAgentTier(
  config: IssueContext["config"],
  repo: string,
  state: PhaseState,
  logger: Logger,
): IssueSubAgentTier {
  if (state.agentRefusal) return REFUSAL_RETRY_TIER;
  return resolveIssueSubAgentTier(
    config,
    config.repoConfig?.[repo],
    (m) => logger.warn(m),
  );
}

/**
 * One execute attempt, with the safety-refusal policy on top (Issue #3406).
 *
 * A refusal can hide behind a clean outcome (`continue` or `no_changes`), so a
 * clean attempt that recorded one never passes as success: a Haiku refusal on
 * the haiku tier re-runs the phase once on sonnet, anything else fails the run.
 */
async function executeWithRefusalRetry(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  const { repo, issueNumber } = ctx;
  const recordedBefore = state.claudeRunStats?.length ?? 0;
  const tier = runSubAgentTier(ctx.config, repo, state, deps.logger);
  const result = await executeWithFreshSessionFallback(ctx, state, deps);
  // Only the two clean outcomes can hide a refusal; a failed attempt already
  // fails loud on its own path.
  const clean = result.status === "continue" ||
    (result.status === "early_exit" && result.reason === "no_changes");
  if (!clean) return result;

  const refusals = refusalsRecordedSince(state.claudeRunStats, recordedBefore);
  const action = decideRefusalAction({
    tier,
    refusals,
    alreadyRetried: state.agentRefusal !== undefined,
  });
  if (action === "none") {
    if (state.agentRefusal?.retry === "ran") {
      state.agentRefusal.retry = "succeeded";
    }
    return result;
  }

  const categories = refusals.map((r) => r.category).join(", ");
  if (action === "retry-on-sonnet") {
    state.agentRefusal = { tier, refusals, retry: "ran" };
    deps.logger.error(
      `Haiku safety refusal (${categories}) on the haiku sub-agent tier — ` +
        "re-running the execute phase once on the sonnet tier (Issue #3406)",
      { repo, issueNumber, refusals },
    );
    return await executeWithRefusalRetry(ctx, state, deps);
  }

  state.agentRefusal = state.agentRefusal
    ? { ...state.agentRefusal, retry: "refused", retryRefusals: refusals }
    : { tier, refusals, retry: "not-retried" };
  deps.logger.error(
    `Agent safety refusal (${categories}) — failing the run (Issue #3406)`,
    { repo, issueNumber, refusals },
  );
  await postWorkOnRunStats(ctx, state, deps, { recordFigures: false });
  return {
    category: "unknown",
    status: "failure",
    reason: buildRefusalFailureReason(state.agentRefusal),
  };
}

/**
 * One execute attempt, plus the `Prompt is too long` fallback (Issue #2682).
 *
 * A refusal on a resumed session is the worker's fault — it resumed an
 * oversized transcript, and `/compact` would resend it — so the session is
 * discarded and the attempt re-run once on a fresh session, with no label and
 * no retry budget spent. A refusal on a fresh session becomes a counted
 * `prompt_too_long` failure.
 */
async function executeWithFreshSessionFallback(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  // Read before the attempt: a completed run advances the phase count.
  const resumedSessionId = resumedSessionIdOf(state.sessionResumeState);
  const result = await executeClaudeBody(ctx, state, deps);
  const decision = decidePromptTooLong({
    output: state.claudeOutput,
    resumedSessionId,
    alreadyRetried: state.promptTooLongRetried === true,
  });
  if (decision === "none") return result;

  if (decision === "fail" || !resumedSessionId) {
    deps.logger.error(
      "Agent CLI refused the run as Prompt is too long on a fresh session",
      {
        phase: "execute",
        category: getFailureCategoryDisplay("prompt_too_long"),
      },
    );
    return {
      category: "prompt_too_long",
      status: "failure",
      reason: buildPromptTooLongReason(state.claudeOutput),
    };
  }

  state.promptTooLongRetried = true;
  state.sessionResumeState = await discardResumedSession({
    workDir: ctx.config.workDir,
    repo: ctx.repo,
    issueNumber: ctx.issueNumber,
    sessionId: resumedSessionId,
    ...(state.streamSession ? { streamSession: state.streamSession } : {}),
    ...(state.sessionResumeState?.providerId
      ? { providerId: state.sessionResumeState.providerId }
      : {}),
    logger: deps.logger,
    reason: "agent CLI refused it as Prompt is too long (Issue #2682)",
  });
  state.claudeOutput = "";
  return await executeWithFreshSessionFallback(ctx, state, deps);
}

/**
 * Record this run's lifecycle assignment on the host ledger (Issue #3718).
 *
 * Called before the first agent invocation by design: the assignment event
 * must exist before the billed work it describes. Telemetry must not stop the
 * work, so a failure is logged at error level, naming what was not recorded
 * and the error, and the run carries on without it.
 */
async function recordRunAssignment(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  agents: ReturnType<typeof buildIssueRunAgents>,
  orchestration?: ExternalOrchestrationSettings,
  cohort?: string,
  runProvider?: AgentProviderDescriptor,
): Promise<void> {
  const { repo, issueNumber, config } = ctx;
  try {
    const trustedAuthors = resolveFleetMaintenanceAuthorSet({
      githubUser: ctx.githubUser,
      fleetPrAuthors: config.fleetPrAuthors,
      serviceAccounts: config.serviceAccounts,
    });
    const roles = orchestration
      ? Object.entries(effectiveRoleSelections(orchestration)).map((
        [role, value],
      ) => ({
        role: role as "manager" | "executor" | "reviewer",
        provider: value.provider,
        ...(value.model ? { model: value.model } : {}),
        ...(value.effort ? { effort: value.effort } : {}),
      }))
      : issueRunRoleTreatments({
        provider: runProvider ??
          (cohort ? agentProviderById("claude")! : selectAgentProvider()),
        claudeModel: cohort ? "sonnet" : config.claudeModel || undefined,
        agents,
      });
    const assignment = await deps.infrastructure.recordIssueAssignment({
      workDir: config.workDir,
      repo,
      issueNumber,
      trustedAuthors,
      ...(cohort ? { cohort } : {}),
      roles,
      reviewPolicyFingerprint: await fingerprintWorkerReviewPolicy(config),
      ...(config.subscriptionAllocationLabel
        ? { subscriptionAllocation: config.subscriptionAllocationLabel }
        : {}),
    });
    state.assignmentId = assignment.assignmentId;
    activateLifecycleAssignment(assignment.assignmentId);
    deps.logger.info(
      `Lifecycle assignment ${assignment.assignmentId} for ${repo}#${issueNumber} ` +
        `(cohort ${assignment.cohort}, ${
          assignment.reused ? "reused" : "minted"
        }) (Issue #3718)`,
      { repo, issueNumber },
    );
  } catch (error) {
    activateLifecycleAssignment("unknown");
    const message = error instanceof Error ? error.message : String(error);
    deps.logger.error(
      `Could not record the lifecycle assignment for ${repo}#${issueNumber}: ` +
        `this run's assignment was not recorded, and the run continues ` +
        `(Issue #3718). Error: ${redactSecrets(message)}`,
      { repo, issueNumber },
    );
  }
}

/** Single-attempt execute-phase body — see `workOnIssueExecuteClaude`. */
async function executeClaudeBody(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult> {
  const { repo, issueNumber, issueTitle, issueBody, config } = ctx;
  const logger = deps.logger;
  state.executeStartTime = Date.now();
  state.lastKillMemoryPressure = undefined;
  // Cleared per attempt (Issue #768) for the same reason as the memory
  // reading above: a later attempt that also ends classed `timeout` must not
  // put an earlier run's grants and refusal on the release comment.
  state.extensionTelemetry = undefined;

  // The cheap half of the claim-freshness re-check (Issue #344). A cycle that
  // spent forty minutes rate-limited holds a claim that may already be
  // resolved; one `gh issue view` here is the difference between finding that
  // out now and finding it out after a full agent run. Only the decisive
  // signal is consulted before the agent runs — the issue is closed — so an
  // in-flight PR (#174, #218 territory) still reaches the paths that know how
  // to handle it.
  const freshness = await checkClaimFreshness({
    repo,
    issueNumber,
    runBranch: state.branchName,
    mode: "pre-write",
    deps: {
      findExistingPrForIssue: deps.pr.findExistingPrForIssue,
      runGhCommand: deps.github.runGhCommand,
      warn: (m: string) => logger.warn(m),
    },
  });
  if (freshness.kind === "stale") {
    logger.warn(
      `Claim on ${repo}#${issueNumber} went stale before the agent ran — ` +
        `stopping rather than spending a run on resolved work (Issue #344)`,
      { reason: freshness.reason, detail: freshness.detail },
    );
    return {
      category: "unknown",
      status: "early_exit",
      reason: formatStaleClaimReason(freshness),
      outcome: claimStaleOutcome({
        phase: "execute",
        stale: freshness,
        branch: state.branchName,
      }),
    };
  }

  // Validate repo state before Claude invocation (Issue #621)
  const repoValidation = await deps.git.validateRepoState(
    state.branchName,
    state.baseBranch,
    false,
    { cwd: state.repoPath },
  );
  if (!repoValidation.ok) {
    return {
      category: "unknown",
      status: "failure",
      reason: `Repository validation failed: ${repoValidation.error.message}`,
    };
  }

  // Build prompt with per-repo quality and custom instructions (Issue #1187).
  // The baseline gate has already run this cycle, so the agent is told what
  // the gate actually costs here rather than the fleet-wide assumption
  // (Issue #1138) — that figure is what it weighs the run budget against.
  const qualityInstructions = buildQualityInstructions(
    config.repoConfig,
    repo,
    {
      runBudgetSeconds: config.claudeTimeout,
      ...(state.baselineQualityDurationSeconds === undefined
        ? {}
        : { typicalGateSeconds: state.baselineQualityDurationSeconds }),
    },
  );
  const customInstructions = getCustomInstructions(config.repoConfig, repo);

  // Whether this issue must produce screenshot evidence: the
  // `needs-screenshot` label, or a repo configured with
  // `requiresScreenshots`, and never a repo that sets `skip_screenshot_check`
  // (Issue #1584). It drives the prompt's screenshot retry notice only; the
  // browser itself is granted on every run unless `skip_screenshot_check`
  // (`browserGranted`, Issue #2925).
  const screenshotRequired = detectScreenshotRequired(
    ctx.issueLabels.join(","),
    LABEL_DEFAULTS.needsScreenshotLabel,
    config.repoConfig,
    repo,
    (message) => logger.info(message),
  );
  if (screenshotRequired) {
    logger.info(
      "Screenshot evidence required — injecting the screenshot retry notice " +
        "(Issue #192)",
    );
  }

  // Codebase map (Issue #4281). Built here too, not only on the CLI path, so
  // `include_codebase_map` reaches the fleet's main-loop runs (Issue #2621).
  // A map fault is logged and the run proceeds unmapped.
  let codebaseMap: string | undefined;
  if (config.includeCodebaseMap) {
    const mapResult = await deps.infrastructure.getCodebaseMap({
      repo,
      repoDir: state.repoPath,
    });
    if (mapResult.ok) {
      codebaseMap = mapResult.value.content;
      logger.info(
        `Codebase map: ${codebaseMap.length} chars, tree=${
          mapResult.value.treeHash.slice(0, 12)
        }... ${mapResult.value.cacheHit ? "(cached)" : "(generated)"}`,
        { repo, issueNumber },
      );
    } else {
      logger.warn(
        `Codebase map unavailable for ${state.repoPath} (non-fatal, ` +
          `Issue #4281): ${mapResult.error.message}`,
        { repo, issueNumber },
      );
    }
  }

  // Graft repo-context bundle (Issue #2102, part of #2060). Off on a host
  // that has not opted in — the collector returns `off` without spawning. A
  // `failed` collection is reported on the phase state and the run proceeds
  // unbundled: the bundle is an accelerator, never a precondition.
  // The #1550 infra retry re-enters this body, so an enabled host collects
  // again on a retried run — the graph persists under `<git-dir>/graft`, so the second
  // build replays Graft's own cache rather than re-parsing the checkout.
  const graftContext = await deps.infrastructure.collectGraftContext({
    repoDir: state.repoPath,
    query: graftQueryFor(issueTitle, issueBody),
    enabled: isGraftContextEnabled(config),
    logger,
  });
  // The #1550 retry re-enters this body; the earlier attempt's Graft tool
  // calls were still made (Issue #2314), so they are carried forward exactly
  // as CodeGraph's queries are below.
  const priorGraftQueries = state.graftContext?.queries;
  if (priorGraftQueries !== undefined) {
    graftContext.queries = (graftContext.queries ?? 0) + priorGraftQueries;
  }
  state.graftContext = graftContextFacts(graftContext);
  if (graftContext.status !== "off") {
    logger.info(describeGraftContext(graftContext), { repo, issueNumber });
  }

  // The issue-executor split (Issue #2342): on — the default since Issue
  // #2812 — the invocation carries `--agents` definitions so the advisor
  // delegates mechanical edit work to executors on the run's sub-agent tier —
  // Haiku by default, Sonnet under `issue_sub_agent_tier: "sonnet"` (Issue
  // #3402) — and the prompt carries the advisor/executor block that tells it
  // to (Issue #2343). Off (`issue_executor_split: false`), no executor
  // definitions are built and the advisor/executor block renders nothing.
  // `--agents` is still emitted when reviewer agents are on
  // (`issue_reviewer_agents`, default on), or when the Haiku sub-agent tier
  // adds the explorer definition (see `buildIssueRunAgents` in
  // `issue_executor_agents.ts`). Resolved once, before the prompt is built,
  // so the prompt and the argv cannot disagree. Wired here as well as
  // on the standalone command path, or the key would be inert on exactly the
  // runs the fleet actually makes.
  let allocation: IssueAllocationSelection | undefined;
  try {
    allocation = await deps.infrastructure.resolveIssueAllocation(
      config,
      repo,
      issueNumber,
    );
  } catch (error) {
    logger.error("Subscription allocation blocked this run", {
      error: redactSecrets(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return {
      status: "failure",
      category: error instanceof AllocationAdmissionError
        ? "rate_limit"
        : "repo_config",
      reason: error instanceof AllocationAdmissionError
        ? "Subscription allocation has no eligible provider capacity."
        : "Subscription allocation configuration or evidence is unavailable; see allocation diagnostics.",
    };
  }
  if (allocation) {
    logger.info(
      `Subscription allocation ${allocation.cohort} selected for ${repo}#${issueNumber}`,
    );
  }
  // The repo pin (Issue #2048). Resolved once. A non-external subscription
  // allocation names Claude for this invocation and wins. The pin binds when
  // this run names no provider of its own, and then it wins over the host's
  // active provider. A #4109 reroute is a later substitution: it does not
  // replace a pin. The same resolver the standalone command path calls
  // (`execute_claude_phase.ts`).
  const invocationAgentProvider = resolveInvocationAgentProvider(
    undefined,
    config.repoConfig?.[repo],
  );
  const routing = resolveIssueOrchestration(
    (config.repoConfig?.[repo]?.externalOrchestration ??
      config.externalOrchestration) === true,
    resolveOrchestrationSettings(
      config.externalOrchestrationSettings ?? {},
      config.repoConfig?.[repo]?.externalOrchestrationSettings,
    ),
    selectAgentProvider(
      invocationAgentProvider,
      { env: deps.claude.env },
    ).id,
    isAutomaticProviderRoutingActive(),
  );
  const externalOrchestration = allocation?.external ??
    routing.externalOrchestration;
  const effectiveOrchestrationSettings = allocation?.settings ??
    routing.effectiveOrchestrationSettings;
  const requestedExecutorSplit = !externalOrchestration &&
    isIssueExecutorSplitEnabled(
      "issue",
      config.repoConfig?.[repo],
      config,
    );
  // The sub-agent tier (Issue #3402): host-wide `config.issueSubAgentTier`,
  // with the repository's own `repo_config` override layered over it.
  // Resolved and logged unconditionally, every issue run.
  const issueSubAgentTier = allocation && !allocation.external
    ? "haiku"
    : runSubAgentTier(config, repo, state, logger);
  logger.info(
    `Issue sub-agent tier resolved to '${issueSubAgentTier}' for ${repo} ` +
      `(Issue #3402)`,
  );
  // The run's provider and sub-agent switches, decided before spawn (Issue
  // #4109). An unpinned non-Claude provider that cannot carry `--agents` is
  // rerouted or stripped here. A repo pin is stripped and kept (Issue #4346).
  // Either way the spawn is not refused later by the #4010 guard.
  const issueRunPlan = externalOrchestration
    ? undefined
    : planIssueRunProvider({
      // Only reached when `allocation` (if any) is non-external.
      provider: allocation
        ? agentProviderById("claude")!
        : typeof invocationAgentProvider === "string"
        ? resolveAgentProvider(invocationAgentProvider)
        : invocationAgentProvider ?? plannedActiveAgentProvider(),
      // A pin is kept and stripped when it cannot carry `--agents` (Issue
      // #4346). Allocation has already named Claude, so it is not a pin.
      pinned: !allocation && invocationAgentProvider !== undefined,
      selection: { env: deps.claude.env },
      executorSplit: requestedExecutorSplit,
      // The reviewer sub-agents (Issue #2575): host-wide, on by default (Issue
      // #2812); `issue_reviewer_agents: false` opts out.
      reviewerAgents: config.issueReviewerAgents === true,
      subAgentTier: issueSubAgentTier,
      logger,
    });
  const issueExecutorSplit = issueRunPlan
    ? issueRunPlan.executorSplit
    : requestedExecutorSplit;
  const issueRunAgents = issueRunPlan
    ? buildIssueRunAgents({
      executorSplit: issueRunPlan.executorSplit,
      reviewerAgents: issueRunPlan.reviewerAgents,
      subAgentTier: issueRunPlan.subAgentTier,
    })
    : undefined;
  // The provider this invocation spawns (Issues #2048 and #4109). A
  // non-external allocation names Claude. A reroute to Claude names that
  // provider only when this run has no repo pin; a pin that cannot carry
  // sub-agents is stripped and kept. Otherwise the pin binds; undefined
  // keeps the host's active provider. The runner, the RTK, CodeGraph and
  // Graft sinks and the auth classifier receive it, as
  // `execute_claude_phase.ts` binds them to `effectiveAgentProvider`. When
  // the planner ran, the run assignment receives its provider: Claude for a
  // non-external allocation, the rerouted provider when the plan rerouted,
  // otherwise the provider it was given (the pin, including a stripped pin,
  // or the host provider when the repo pins none). An externally orchestrated
  // run has no plan, so the assignment records the orchestration roles
  // instead.
  const explicitInvocationProvider = allocation && !allocation.external
    ? "claude"
    : issueRunPlan?.outcome === "rerouted-to-claude"
    ? issueRunPlan.provider.id
    : undefined;
  const effectiveAgentProvider = explicitInvocationProvider ??
    invocationAgentProvider;
  if (issueExecutorSplit) {
    const executorModel = issueSubAgentTier === "haiku"
      ? HAIKU_ISSUE_EXECUTOR_MODEL
      : ISSUE_EXECUTOR_MODEL;
    logger.info(
      `Issue-executor split is on for ${repo}: the invocation carries ` +
        `${executorModel} executor sub-agent definitions (Issue #2342)`,
    );
  }

  // Issue #4298: built by a closure so the context-budget ceiling below can
  // rebuild the prompt with the comment history trimmed and try again,
  // rather than asking a human to trim it.
  const buildRunPrompt = (withComments: boolean) =>
    deps.infrastructure.buildPrompt({
      repo,
      issueNumber: String(issueNumber),
      issueTitle,
      issueBody,
      issueLabels: ctx.issueLabels.join(","),
      // Present only on an `ok` collection (Issue #2102).
      graftContextBundle: graftContext.bundle,
      codebaseMap,
      // The issue's comments (Issue #1910). Selected and trust-annotated where
      // the context was built, fenced by the builder: a maintainer who narrows
      // scope in a reply is now visible to the agent without the description
      // being edited.
      ...(withComments && ctx.issueComments
        ? { issueComments: ctx.issueComments }
        : {}),
      ...(withComments && ctx.commentBoundaryId
        ? { commentBoundaryId: ctx.commentBoundaryId }
        : {}),
      // Owner direction on the milestone parent (Issue #3205): a design the
      // owner replaced on the parent after this sub-issue was written.
      ...(ctx.parentOwnerDirection
        ? { parentOwnerDirection: ctx.parentOwnerDirection }
        : {}),
      // Per-claim intent revalidation record (Issue #5690).
      ...(ctx.intentRevalidation
        ? { intentRevalidation: ctx.intentRevalidation }
        : {}),
      // Issue #6281: the bundled companions this run claimed.
      ...((state.companionClaims ?? []).length > 0
        ? { bundleCompanions: state.companionClaims }
        : {}),
      qualityInstructions,
      customInstructions,
      milestoneBranch: state.milestoneBranch,
      // An operator's custom prompt replaces the built-in issue template for
      // this run (Issue #848). Passed through rather than resolved here, so the
      // dispatch handler stays the single place that decides a run is custom.
      customPromptPath: ctx.customPromptPath,
      customPromptLabel: ctx.customPromptLabel,
      // An operator's `work-on` mapping overrides the built-in issue template
      // for every implementation run (Issue #849); the per-run custom prompt
      // above still wins when this run was dispatched by a custom label.
      promptOverrides: promptOverrideMappings(config),
      // Issue #2343: a split run's prompt carries the advisor/executor block.
      issueExecutorSplit,
      // Issue #2930: name this host's configured fleet run archive, when any.
      ...(config.fleetRunArchive
        ? { fleetRunArchive: config.fleetRunArchive }
        : {}),
    });
  const promptResult = await buildRunPrompt(true);
  if (!promptResult.ok) {
    return {
      category: "internal_error",
      status: "failure",
      reason: `Failed to build prompt: ${promptResult.error.message}`,
    };
  }

  // Destructure PromptParts for prompt caching (Issue #1262)
  let { systemPrompt, prompt: basePrompt } = promptResult.value;

  // Issue #5726: the narrow-scope recovery note, set below before the first
  // measurement; it rides every rebuild of the prompt, trimmed history too.
  let selfHealNote = "";

  // Prior progress exists (Issue #4170): setup resumed a checkpointed
  // branch, so tell the agent to review and continue instead of starting
  // again. Appended after the cached prefix so prompt caching is intact.
  //
  // When that branch carries the interrupted run's handover file (Issue #771),
  // its content is spliced in here — fenced and framed as prior-run status —
  // instead of the generic "review `git log`" paragraph alone. It rides the
  // user prompt, so the budget check below measures it like any other prompt
  // input. Independent of `enable_session_resume` and of the provider: the
  // committed file is the contract, a `--resume` transcript is the bonus.
  //
  // The Issue #5726 narrow-scope note (`selfHealNote`) is appended last when
  // set, so it too rides every rebuild of the prompt.
  const withPriorProgress = (prompt: string): string =>
    (state.resumedFromCheckpoint
      ? prompt + buildPriorProgressNote(issueNumber, state.handoverNote)
      : prompt) + selfHealNote;

  // --- CodeGraph repo-context index (Issue #2159, part of #2145) ---
  // Prepared against the checkout the agent will work in — the same path it
  // is handed as `cwd`. Off, nothing is spawned and the prompt and MCP
  // configuration below are exactly what they were. On and indexed, the run
  // gains the `codegraph` MCP entry and the one prompt line together; on any
  // other status it gains neither, and the run proceeds regardless.
  const codegraph = await prepareCodegraphRun({
    repoDir: state.repoPath,
    enabled: config.codegraphContext.enabled,
    ...(effectiveAgentProvider
      ? { agentProvider: effectiveAgentProvider }
      : {}),
    logger,
    prepare: deps.claude.prepareCodegraphContext,
  });
  // The #1550 infrastructure retry re-enters this body, which prepares a
  // second time (a cheap `sync` — `.codegraph/` survives). The earlier
  // attempt's queries were still made and still cost tokens, so they are
  // carried forward rather than replaced.
  const priorQueries = state.codegraphContext?.queries;
  if (priorQueries !== undefined) {
    codegraph.result.queries = (codegraph.result.queries ?? 0) + priorQueries;
  }
  state.codegraphContext = codegraph.result;

  // Issue #2314: the pull side of Graft — the `graft` MCP server and its
  // prompt line ride beside CodeGraph's on an `ok` collection, for a provider
  // with an MCP transport, and change nothing otherwise. The facts on the
  // phase state are re-published after each tally so the completion phase
  // reports the run's queries.
  const graft = bindGraftRun({
    result: graftContext,
    repoDir: state.repoPath,
    ...(effectiveAgentProvider
      ? { agentProvider: effectiveAgentProvider }
      : {}),
    logger,
  });
  const syncGraftFacts = (): void => {
    state.graftContext = graftContextFacts(graft.result);
  };
  // --- RTK shell-output filtering (Issue #2383, part of #2328) ---
  // Installed per spawn, so nothing is written to `~/.claude/settings.json`.
  // The provider is the one this invocation spawns. A pin is named as itself.
  // A non-external allocation names Claude. A reroute names Claude only when
  // the run has no pin. With none of those, the selector is omitted and both
  // this sink and the runner keep the host's active provider. A provider that
  // takes no hooks skips the accelerator rather than failing the run. The
  // hook and its one prompt line travel together or not at all.
  const rtk = await deps.claude.prepareRtkRun({
    enabled: config.rtkOutput.enabled,
    providerId: deps.claude.rtkProviderId(effectiveAgentProvider, logger),
    logger,
    cwd: state.repoPath,
  });
  // `record()` writes its figure into this same object, so the phase state
  // reports the saved-token total without a second assignment.
  state.rtkOutput = rtk.result;

  // Appended to the built prompt rather than written into the template, for
  // the same reason as the prior-progress note above: it is run-conditional,
  // and appending leaves the cached prefix untouched.
  const applyRunLines = (prompt: string): string =>
    rtk.applyPrompt(
      graft.applyPrompt(codegraph.applyPrompt(withPriorProgress(prompt))),
    );

  // --- Self-healing recovery (Issue #5726) ---
  // Read before the billed call: repeated timeouts that left the work
  // unchanged mean the same prompt will time out again, so decompose through
  // planning, or narrow this run's scope when planning cannot take it. A
  // lookup outage never invents a decomposition.
  // The branch's PR summary is read first: its remaining criteria feed both
  // the decision (nothing left to split) and the recovery below.
  const prSummary = await loadPrSummary(state.repoPath, issueNumber);
  const branchCriteria = prSummary.ok
    ? branchCriteriaFromSummary(prSummary.value.content)
    : null;
  // The same fleet set the claim-evidence reader trusts: this host, its
  // siblings and the `service_accounts` (Issue #209); never the human
  // `allowed_authors`, who do not write attempt tallies.
  const selfHealAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser: ctx.githubUser,
    fleetPrAuthors: config.fleetPrAuthors,
    serviceAccounts: config.serviceAccounts,
  });
  // Issue #6204: two merged partial PRs send the rest of the issue to
  // planning. Read only where that hand-off is possible; an unreadable list
  // leaves the run as it would have been.
  let mergedPartials: MergedPartials | undefined;
  if (
    ctx.issueLabels.includes(PLANNING_HANDOFF_ANCHOR) &&
    !hasAnalysisOnlyMarker(issueBody)
  ) {
    const lookup = await findMergedPartials({
      repo,
      issueNumber,
      ghCommandFn: deps.github.runGhCommand,
      fleetAuthors: selfHealAuthors,
      ...(prSummary.ok ? { checkoutSummary: prSummary.value.content } : {}),
    });
    if (lookup.ok) {
      mergedPartials = lookup.partials;
    } else {
      logger.warn(
        "Could not read the issue's merged partial pull requests — proceeding without them (Issue #6204)",
        { repo, issueNumber, error: lookup.error },
      );
    }
  }
  const selfHeal = await loadSelfHealDecision({
    repo,
    issueNumber,
    ghCommandFn: deps.github.runGhCommand,
    fleetAuthors: selfHealAuthors,
    analysisOnly: hasAnalysisOnlyMarker(issueBody),
    longJobLabels: config.claimLongJobLabels,
    issueTitle,
    issueBody,
    branchCriteria,
    ...(mergedPartials ? { mergedPartials } : {}),
  });
  if (selfHeal.lookupError) {
    logger.warn(
      "Self-heal lookup failed — proceeding unchanged (Issue #5726)",
      {
        repo,
        issueNumber,
        error: selfHeal.lookupError,
      },
    );
  } else {
    logger.info("Self-heal recovery decision (Issue #5726)", {
      repo,
      issueNumber,
      action: selfHeal.decision.action,
      evidence: selfHeal.decision.evidence,
      noProgressRepeats: selfHeal.decision.noProgressRepeats,
      latestFingerprint: selfHeal.decision.latestFingerprint,
    });
    let decision = selfHeal.decision;
    let remainingCriteria: string[] = [];
    let remainingSource = "";
    if (decision.action === "decompose" || decision.action === "narrow-scope") {
      if (prSummary.ok) {
        remainingCriteria = remainingCriteriaFromSummary(
          prSummary.value.content,
        );
        remainingSource = prSummary.value.source;
      } else {
        logger.warn(
          "Self-heal could not read the PR summary — recovery proceeds without remaining criteria (Issue #5726)",
          { repo, issueNumber, error: prSummary.error.message },
        );
      }
    }
    if (decision.action === "decompose") {
      const handoff = await handOffOversizedIssueToPlanning({
        ghClient: deps.github.createClient(logger),
        repo,
        issueNumber,
        githubUser: ctx.githubUser,
        issueLabels: ctx.issueLabels,
        reason: buildSelfHealPlanningReason(
          decision,
          state.branchName,
          remainingCriteria.length,
        ),
        ...(decision.mergedPartials
          ? {
            remainingWork: buildRemainingWorkSection(decision.mergedPartials),
          }
          : {}),
        logger,
        ensureLabelExists: deps.github.ensureLabelExists,
      });
      if (handoff.applied) {
        return {
          category: "unknown",
          status: "early_exit",
          reason: "self_heal_decomposed",
          ...(handoff.outcome ? { outcome: handoff.outcome } : {}),
        };
      }
      // Issue #6204: planning could not take it, so the run goes on as the
      // attempt history alone decides.
      decision = decision.fallback ?? decision;
    }
    if (
      decision.action === "narrow-scope" ||
      decision.action === "decompose"
    ) {
      selfHealNote = buildNarrowScopePromptNote(
        decision,
        issueNumber,
        { source: remainingSource, criteria: remainingCriteria },
      );
    }
  }
  let userPrompt = applyRunLines(basePrompt);

  // --- Context budget hard ceiling (Issue #3713) ---
  // The budget check used to be observational only, so an issue whose prompt
  // kept growing was bounded by wall-clock alone. Stop here — before any
  // billed invocation — when the assembled prompt reaches the ceiling.
  //
  // Issue #4298: never by handing the issue to a human. The comment history
  // is what grows without bound, so the prompt is rebuilt without it and
  // checked again; one that still does not fit goes to planning to be split.
  const measureBudget = () =>
    checkContextBudget(
      buildContextComponents({
        systemPrompt,
        userPrompt,
        issueBody,
        customInstructions,
      }),
      config.claudeModel || "opus",
      {
        warningThresholdPercent: config.contextBudgetWarningPercent,
        errorThresholdPercent: config.contextBudgetErrorPercent,
        blockThresholdPercent: config.contextBudgetBlockPercent,
      },
    );
  let budgetResult = measureBudget();
  logger.info(formatBudgetBreakdown(budgetResult));
  if (!budgetResult.ok && ctx.issueComments) {
    logger.warn(
      "Context budget ceiling reached — retrying with the comment history " +
        "trimmed (Issue #4298)",
      { repo, issueNumber, usagePercent: budgetResult.usagePercent },
    );
    const trimmed = await buildRunPrompt(false);
    if (trimmed.ok) {
      systemPrompt = trimmed.value.systemPrompt;
      basePrompt = trimmed.value.prompt;
      userPrompt = applyRunLines(basePrompt);
      budgetResult = measureBudget();
      logger.info(formatBudgetBreakdown(budgetResult));
    }
  }
  if (!budgetResult.ok) {
    const reason = buildContextBudgetEscalationReason(budgetResult);
    logger.error("Context budget ceiling reached — stopping the phase", {
      repo,
      issueNumber,
      totalTokens: budgetResult.totalTokens,
      contextWindowSize: budgetResult.contextWindowSize,
      usagePercent: budgetResult.usagePercent,
    });
    const handoff = await handOffOversizedIssueToPlanning({
      ghClient: deps.github.createClient(logger),
      repo,
      issueNumber,
      githubUser: ctx.githubUser,
      issueLabels: ctx.issueLabels,
      reason,
      logger,
      ensureLabelExists: deps.github.ensureLabelExists,
    });
    if (handoff.applied) {
      return {
        category: "unknown",
        status: "early_exit",
        reason: "context_budget_exceeded",
        ...(handoff.outcome ? { outcome: handoff.outcome } : {}),
      };
    }
    // Planning could not take it: a failure on the normal `failed-once`
    // ladder, retried like any other run that could not finish.
    return {
      category: "prompt_too_long",
      status: "failure",
      reason: `Context budget ceiling reached: ${reason}`,
    };
  }

  // Record the prompt revision for traceability (Issue #1190, #844).
  // Templates carry no version number since #844 — the checkout's commit is
  // what pins the text. A failure is surfaced, never logged as "unknown".
  const promptsCommit = await getPromptsCommit();
  if (promptsCommit.ok) {
    logger.info("Using prompts from commit", { commit: promptsCommit.value });
  } else {
    logger.warn("Could not resolve the prompts commit", {
      error: promptsCommit.error.message,
    });
  }

  // Initialise session resume state if enabled (Issue #1324).
  //
  // Normally already set: the setup phase primed it from the issue's
  // checkpoint, or joined the issue's stream conversation (Issue #2333). This
  // is what is left — a run whose stream could not be resolved, or a run kind
  // that keeps a per-issue session — and it starts one, as it always did.
  if (config.enableSessionResume && !state.sessionResumeState) {
    state.sessionResumeState = createSessionResumeState();
    logger.info("Session resume enabled", {
      sessionId: state.sessionResumeState.sessionId,
    });
  }

  // The whole configured budget, cycle deadline or not (Issue #420, parent
  // #397). Issue #4254 used to truncate a claim to the runway left in the
  // cycle, so a claim taken 16 minutes before the hour was killed mid-task
  // and could not extend even while demonstrably progressing (GRQ#4398). The
  // deadline now stops *new* claims only — `slotShouldStop` in the scan loop
  // — while the run itself is bounded by the supervisor hard cap.
  const executeTimeoutSeconds = config.claudeTimeout;

  // The supervisor's wall-clock cap, published by loop.sh (Issue #421).
  // Extensions may re-arm the deadline only up to this ceiling, which holds
  // back the kill grace and the WIP commit-and-push window so the worker
  // stops itself before `timeout` SIGTERMs the whole launcher. Absent env —
  // a CLI run, a host with the cap disabled — means no ceiling.
  const hardCap = resolveRunHardCap({
    killAfterSeconds: config.claudeKillAfter,
  });
  logger.info(`Run hard cap: ${describeRunHardCap(hardCap, Date.now())}`);

  // Re-armable deadline for issue work only (Issue #4296, part of #4290):
  // while the agent shows recent tool activity and progress — a working tree
  // that is advancing, or a descendant process doing work outside the
  // checkout (Issue #508) — the hard deadline moves instead of killing. With
  // truncation gone the operator's flag is the only gate (Issue #420);
  // `undefined` leaves the timeout exactly as it was, which is what every
  // other phase gets. The ceiling is the finish deadline less the reserve
  // when a timeline is set, otherwise the supervisor cap (Issue #4245).
  const extensionBound = extensionCeiling(
    config.claudeKillAfter,
    hardCap.capped ? hardCap.cap.ceilingMs : undefined,
  );
  const progressExtension = await buildProgressExtension(
    config,
    state.repoPath,
    (deadline) => {
      reportRunDeadline(deadline);
    },
    extensionBound?.ceilingMs,
    // What the baseline gate cost here this cycle (Issue #1138) — the budget
    // notice warns earlier on a repo whose gate is slow than on one whose
    // gate is quick.
    state.baselineQualityDurationSeconds,
    extensionBound?.label === "the finish deadline"
      ? extensionBound.label
      : undefined,
  );

  // The run-start line an operator reads to know which budget applies. It
  // replaces the #4297 regime sentence, retired with the regime it named.
  logger.info(
    `Execute budget: ${executeTimeoutSeconds}s — the full configured ` +
      `claude_timeout, never truncated by the cycle deadline (Issue #420); ` +
      `progress extensions ${progressExtension ? "on" : "off"}.`,
  );

  // The deadline this run is working to, published to the slot's in-flight
  // hold (Issue #4297) so the shutdown drain accounts for the run — and, if
  // it is extended below, for the deadline it actually ends up with.
  reportRunDeadline({
    deadlineMs: Date.now() + executeTimeoutSeconds * 1000,
    extensionsGranted: 0,
  });

  if (progressExtension) {
    logger.info(
      `Progress-extension deadline enabled (Issue #4290): ` +
        `${executeTimeoutSeconds}s budget, extended by ` +
        `${progressExtension.policy.grantSeconds}s while tool activity is ` +
        `within ${progressExtension.policy.activityStallSeconds}s and the ` +
        `working tree advances` +
        (progressExtension.ceilingMs !== undefined
          ? `, bounded by the run hard cap (Issue #421).`
          : `, unbounded — this run has no supervisor cap (Issue #421).`),
    );
  }

  // Where the branch stood before the agent ran (Issue #148). A re-claim
  // resumes a branch that may already carry an earlier run's WIP commits;
  // the completion phase needs this SHA to tell "the resume advanced the
  // branch" from "nothing new happened, do not raise a half-done PR". Best
  // effort: an unreadable HEAD leaves it unset and the gate fails open.
  const headBeforeExecute = await deps.git.runGitCommand(
    ["rev-parse", "HEAD"],
    { cwd: state.repoPath },
  );
  state.executeStartHeadSha =
    headBeforeExecute.ok && headBeforeExecute.value.code === 0 &&
      headBeforeExecute.value.stdout.trim().length > 0
      ? headBeforeExecute.value.stdout.trim()
      : undefined;

  // Periodic WIP checkpoints (Issue #4170): while the agent runs, commit
  // and push its progress to the claim-locked issue branch every ~10
  // minutes, and refresh the durable resume state so a killed session
  // resumes from the last checkpoint instead of restarting from zero.
  // Gated with session resume — together they form resume-on-reclaim.
  const saveCheckpointState = () =>
    saveResumeState(config.workDir, repo, issueNumber, {
      ...(state.sessionResumeState
        ? {
          sessionId: state.sessionResumeState.sessionId,
          ...(state.sessionResumeState.providerId
            ? { providerId: state.sessionResumeState.providerId }
            : {}),
          ...(state.sessionResumeState.credentialScope
            ? { credentialScope: state.sessionResumeState.credentialScope }
            : {}),
        }
        : {}),
      phaseCount: state.sessionResumeState?.phaseCount ?? 0,
      branch: state.branchName,
    }).then(() => undefined);
  // A branch that already has an open PR is under validation (Issue #5856):
  // checkpoints stay local so they do not restart its CI every ten minutes.
  const prUnderValidation = config.enableSessionResume &&
    (await deps.pr.findExistingPrForBranch(repo, state.branchName)).ok;
  const startCheckpoints = () =>
    config.enableSessionResume
      ? startWipCheckpoints({
        repoPath: state.repoPath,
        branchName: state.branchName,
        localOnly: prUnderValidation,
        logger: {
          info: (m: string) => logger.info(m),
          warn: (m: string) => logger.warn(m),
        },
        onCheckpoint: saveCheckpointState,
      })
      : undefined;

  // Execute Claude with timeout and retry.
  //
  // One invocation, with the periodic WIP checkpoints (#4170) running for its
  // duration and the phase-end checkpoint taken before it returns. Called
  // again — once — when the first invocation's subscription window ran out
  // and another credential is worth trying (Issue #1670).
  const invokeAgent = async (
    timeoutSeconds: number,
    maxTotalInvocations?: number,
  ) => {
    const checkpoints = startCheckpoints();
    try {
      // The TokenEconomizer plugin for this spawn (Issue #4956). Resolved per
      // invocation, so a stop recorded between a first and second call takes
      // effect. External orchestration forwards the launch too: the runner's
      // role guard loads it only for a Claude executor, never its reviewers
      // or manager.
      const tokenEconomizer = await tokenEconomizerSpawnOptions({
        config: config.tokenEconomizer,
        pluginDir: deps.claude.tokenEconomizerPluginDir,
        workDir: config.workDir,
        repo,
        runKind: "implementation",
        subject: `${repo}#${issueNumber}`,
        logger,
      });
      // Every `TOKENECONOMIZER_HOME` this run's launches used (Issue #4958),
      // kept on the phase state rather than per body: the infrastructure
      // retry, the sonnet refusal retry and the prompt-too-long fallback all
      // re-run this body in the same run, and each earlier attempt's plugin
      // calls were billed too.
      if (tokenEconomizer.tokenEconomizer) {
        const home = tokenEconomizer.tokenEconomizer.env.TOKENECONOMIZER_HOME;
        const homes = state.tokenEconomizerHomes ??= [];
        if (!homes.includes(home)) homes.push(home);
        (state.tokenEconomizerLaunches ??= []).push(
          tokenEconomizer.tokenEconomizer,
        );
      }
      const run = async (
        runOptions: Parameters<typeof deps.claude.runClaudeWithRetry>[0],
        retryOptions: Parameters<typeof deps.claude.runClaudeWithRetry>[1],
      ) =>
        externalOrchestration
          ? await deps.claude.runOrchestratedIssueRun({
            claudeOptions: runOptions,
            retryOptions: retryOptions ?? {},
            workDir: config.workDir,
            repo,
            issueNumber,
            branch: state.branchName,
            workspaceDir: state.repoPath,
            brief: userPrompt,
            settings: effectiveOrchestrationSettings,
          }, {
            runClaudeWithRetry: deps.claude.runClaudeWithRetry,
            log: (message) => logger.info(message),
          })
          : await deps.claude.runClaudeWithRetry(runOptions, retryOptions);
      return await run(
        {
          prompt: userPrompt,
          systemPrompt,
          // Route the coding run through the documented `issue` phase (Issue
          // #2709) — the standalone command path already did; this main-loop
          // path never had it, so fleet runs bypassed the per-phase
          // model/effort chain and every telemetry line read
          // `phase=unknown` / `[agent-progress] agent:`. `repo` names the
          // repository in the credit log and cache-hit lines.
          phase: "issue",
          repo,
          timeoutSeconds,
          // The documented stuck-process detector (claude_no_output_timeout) must
          // reach issue work too, or a silent agent turn runs until the launcher
          // watchdog reaps the container (Issue #5062).
          noOutputTimeout: config.claudeNoOutputTimeout,
          killAfterSeconds: config.claudeKillAfter,
          model: allocation && !allocation.external
            ? "sonnet"
            : config.claudeModel || undefined,
          ...(allocation && !allocation.external
            ? {
              agentProvider: "claude",
              effort: "high",
              enableModelFallback: false,
            }
            : {}),
          // The pin, kept when the plan strips sub-agents; Claude when a
          // non-external allocation or an unpinned reroute named it (Issues
          // #2048, #4109, #4346). Absent, the runner keeps the host provider.
          ...(effectiveAgentProvider
            ? { agentProvider: effectiveAgentProvider }
            : {}),
          cwd: state.repoPath,
          // The PR base for this issue (the milestone branch, else the base branch),
          // so a CI cargo failure the base already has is no verdict on the
          // agent's own push (Issue #4630 review).
          ciCargoCompareRef: issueRunCompareRef(state),
          // The browser on every run unless `skip_screenshot_check`
          // (Issue #2925). Issue #2159 layers the `codegraph` server beside
          // that grant on an enabled run whose index built.
          mcpConfig: graft.mcpConfig(
            codegraph.mcpConfig(browserGranted(config.repoConfig, repo)),
          ),
          // Issue #2342: only a split run carries the executor definition,
          // and only a split run carries the guard that keeps every
          // `Edit`/`Write` inside one of them (Issue #2344).
          // `claude_runner.ts` merges that guard's hooks with the ones below
          // rather than one replacing the other. Issue #2575: a host with
          // `issue_reviewer_agents` on adds the Spec and Standards reviewer
          // definitions. Both off, no `agents`.
          ...(issueRunAgents ? { agents: issueRunAgents } : {}),
          ...(issueExecutorSplit ? { issueExecutorSplit: true } : {}),
          // This spawn's hooks (Issue #2383), carried on the command line. A
          // run that installs none leaves the key absent, so the argv is the
          // one it always spawned; when the split-executor guard reaches this
          // path its entry merges into the same object rather than replacing
          // this one.
          ...settingsJsonOption(undefined, rtk.hookSettings()),
          ...tokenEconomizer,
          logger,
          sessionResumeState: state.sessionResumeState,
          // Transcript tee file name (Issue #4169): agent-<runid>-<issue>.jsonl.
          issueNumber,
          // Opt-in only (Issue #4296) — absent, the hard timeout is unchanged.
          ...(progressExtension ? { progressExtension } : {}),
        },
        {
          maxRetries: config.maxRateLimitRetries,
          // Issue #3648's ceiling is call-scoped, so a second call would
          // otherwise start a fresh budget. The switch spends what the
          // exhausted call left (Issue #1670).
          ...(maxTotalInvocations !== undefined ? { maxTotalInvocations } : {}),
        },
      );
    } finally {
      if (checkpoints) {
        checkpoints.stop();
        // Phase-end checkpoint, before verification (Issue #4170): push
        // whatever the run produced — including a timed-out or killed run's
        // partial work — so nothing later in the pipeline can lose it.
        await checkpoints.runNow();
      }
    }
  };

  // Lifecycle assignment (Issue #3718): recorded before the first agent
  // invocation by design, so the event exists before any billed work it
  // describes. It sits after every early exit, so only a run that actually
  // invokes the agent records one. The planned provider started from the
  // repo pin, so the record names the pin unless an allocation or a reroute
  // replaced it.
  await recordRunAssignment(
    ctx,
    state,
    deps,
    issueRunAgents,
    externalOrchestration ? effectiveOrchestrationSettings : undefined,
    allocation?.cohort,
    issueRunPlan?.provider,
  );

  let claudeResult = await invokeAgent(executeTimeoutSeconds);
  /** What the usage-limit checkpoint preserved, when one ran (Issue #1670). */
  let usageLimitWip: PreservedRunWip | undefined;
  /** Output of an invocation superseded by a credential switch (#1670). */
  let supersededOutput = "";
  let credentialSwitches = 0;
  while (claudeResult.ok && isUsageLimitResult(claudeResult.value)) {
    // The work goes to the branch FIRST, and the pointer to it second
    // (Issue #1670). Whatever happens next — a switch that fails, a park, a
    // host that dies while the window is shut — the run's progress and the
    // session that produced it are already durable.
    state.claudeOutput = claudeResult.value.output || supersededOutput;
    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    // A refused spawn (Issue #1669) ran no agent, so it produced nothing the
    // checkpoint taken moments earlier does not already hold — re-preserving
    // would add a note-only commit recording that nothing happened.
    const spawned = claudeResult.value.noEligibleCredential !== true;
    if (spawned || usageLimitWip === undefined) {
      usageLimitWip = await preserveRunWip({
        state,
        deps,
        issueNumber: ctx.issueNumber,
        repo: ctx.repo,
        // Zero output means no agent produced anything this phase — the
        // pre-spawn gate may have refused every spawn — so nothing in the
        // tree is its work, exactly as on the timeout path.
        inspectWorkingTree: state.claudeOutput.length > 0,
        buildMessage: (dirtyFiles) =>
          buildInterruptedWipCommitMessage({
            cause: "usage-limit",
            elapsedSeconds,
            dirtyFiles,
          }),
        handover: { cause: "usage-limit", elapsedSeconds },
      });
      await saveCheckpointState();
    }

    const park = describeUsageLimitPark(claudeResult.value, {
      credentialSwitches,
      runwaySeconds: executeTimeoutSeconds - elapsedSeconds,
    });
    if (park) {
      logger.warn(
        `Parking the work on '${state.branchName}': ${park} (Issue #1670)`,
        { issueNumber, credentialSwitches },
      );
      break;
    }

    credentialSwitches++;
    // The exhausted invocation established the CLI session, so the next one
    // must RESUME it: `buildSessionResumeFlags` emits `--resume` only once a
    // phase is recorded, and re-sending `--session-id` with an id already in
    // use is refused by the CLI (Issue #1580). Recorded before the pointer is
    // saved below, so a later claim reads the same advanced count.
    if (state.sessionResumeState) {
      state.sessionResumeState = recordPhaseCompletion(
        state.sessionResumeState,
      );
      await saveCheckpointState();
    }
    logger.warn(
      "Claude's subscription window ran out — the work is checkpointed on " +
        `'${state.branchName}'; re-invoking so the pre-spawn quota gate can ` +
        "place the same session on an eligible credential (Issue #1670)",
      { issueNumber, credentialSwitches },
    );
    // Cumulative (Issue #3756): the exhausted invocation's tokens were billed
    // and must be recorded before its result is replaced.
    recordClaudeRunStats(state, claudeResult.value);
    // Issue #2159: cumulative like the stats above — a credential switch
    // makes a second invocation whose queries belong to the same run.
    codegraph.record(claudeResult.value.runStats);
    graft.record(claudeResult.value.runStats);
    syncGraftFacts();
    supersededOutput = state.claudeOutput;
    // Inside the phase deadline: the switched-to invocation gets the budget
    // this phase has left, never a fresh hour on top of the one just spent.
    claudeResult = await invokeAgent(
      executeTimeoutSeconds - elapsedSeconds,
      remainingInvocationBudget(claudeResult.value),
    );
  }

  // Issue #2383: RTK's figure comes from its own store, not the run stats, so
  // it is read on every outcome — a run that failed still filtered output.
  // The result object on the phase state is the one this updates.
  await rtk.record();

  // Issue #4958: what the plugin did and cost, read from its own state after
  // every invocation (including a second-credential call) has finished, on
  // every outcome. It sums every home any attempt in this run used, so a
  // re-run of this body never drops an earlier attempt's figures. Eligible when the provider that serves the spawn is Claude,
  // resolved from the same selector `claude_runner.ts` resolves its provider
  // from (`provider.id === CLAUDE_PROVIDER_ID`).
  state.tokenEconomizerRun = await summariseTokenEconomizerRun({
    enabled: config.tokenEconomizer.enabled,
    eligible: deps.claude.rtkProviderId(effectiveAgentProvider, logger) ===
      CLAUDE_PROVIDER_ID,
    workDir: config.workDir,
    stateHomes: state.tokenEconomizerHomes ?? [],
    launches: state.tokenEconomizerLaunches ?? [],
    logger,
  });

  if (!claudeResult.ok) {
    // Issue #5029: a turn-cap stop and a refused split run were billed. Their
    // error carries the invocation's result, so it is recorded once here,
    // exactly as the success path below records its own; an error with no
    // result records nothing, so no figure is invented. The #1550 retry
    // re-enters this body, so a refused retry is recorded as its own entry.
    const billed = billedResultOfError(claudeResult.error);
    if (billed) {
      recordClaudeRunStats(state, billed);
      codegraph.record(billed.runStats);
      graft.record(billed.runStats);
      syncGraftFacts();
    }
    // Issues #4949 and #5048 release interrupted work the same way: the work
    // is preserved on the issue branch and the run is released as
    // interrupted — never a worker crash, and not retried by this branch.
    // Issue #5077 releases a host-disk park the same way under its own
    // category, and Issue #4815 a guest-memory stop as interrupted. Only the
    // category, the cause, the reason prefix, the detail and the log line
    // differ.
    const releaseInterrupted = (failure: InterruptedRunRelease) =>
      releaseInterruptedRun(ctx, state, deps, failure, saveCheckpointState);
    // Issue #4949: the Claude CLI stopped the invocation at its per-run turn
    // cap (error_max_turns). A policy stop, not a failure of the issue.
    if (claudeResult.error instanceof AgentTurnLimitError) {
      return releaseInterrupted({
        category: "interrupted",
        cause: "turn-limit",
        prefix: TURN_LIMIT_REASON_PREFIX,
        detail: "(error_max_turns) while the agent was still working",
        logMessage:
          "Claude stopped at its per-run turn limit; preserving the work (Issue #4949)",
        error: claudeResult.error,
      });
    }
    // Issue #5048: a split run ended with an executor sub-agent still
    // unfinished. The completion and PR refusal stands; the work is kept on
    // the branch rather than reported as a worker crash.
    if (claudeResult.error instanceof UnfinishedIssueExecutorError) {
      return releaseInterrupted({
        category: "interrupted",
        cause: "executor-unfinished",
        prefix: EXECUTOR_UNFINISHED_REASON_PREFIX,
        detail: "— an executor sub-agent had not returned a result",
        logMessage:
          "Claude stopped with executor work unfinished; preserving the work (Issue #5048)",
        error: claudeResult.error,
      });
    }
    // Issue #5077: the host-disk guard parked the agent in the execute phase
    // because the host disk was below its floor, before or during the agent
    // run. A protective stop, not an ERROR: the work is preserved on the issue
    // branch and the next claim resumes it.
    if (claudeResult.error instanceof HostDiskParkError) {
      return releaseInterrupted({
        category: "host_disk",
        cause: "host-disk-park",
        prefix: claudeResult.error.message,
        logMessage:
          "The host disk is below its floor; parking the agent and preserving the work for the next claim (Issue #5077)",
        agentStarted: claudeResult.error.agentStarted,
        error: claudeResult.error,
      });
    }
    // Issue #4815: the guest memory floor stopped the agent before the guest
    // ran out of memory. The work is preserved for the next claim.
    if (claudeResult.error instanceof GuestMemoryFloorError) {
      return releaseInterrupted({
        category: "interrupted",
        cause: "guest-memory-floor",
        prefix: claudeResult.error.message,
        logMessage:
          "Guest memory fell below its floor; stopping the agent and preserving the work for the next claim (Issue #4815)",
        agentStarted: true,
        error: claudeResult.error,
      });
    }
    return {
      category: "internal_error",
      status: "failure",
      reason: `Claude execution failed: ${claudeResult.error.message}`,
    };
  }

  // A refused spawn (Issue #1669) carries no output of its own, and the work
  // the exhausted invocation did is still this run's evidence — so it
  // survives the switch. Without a switch `supersededOutput` is empty and
  // this is the assignment it always was.
  state.claudeOutput = claudeResult.value.output || supersededOutput;

  // Issue #3756 — retain this invocation's model/token stats. A `work-on`
  // issue is auto-closed by its merged PR with no worker attached, so the
  // completion phase posts the issue's single cost/model comment at PR-raise
  // time using what is recorded here. Recording is cumulative: the #1550
  // infrastructure retry re-enters this body, and a billed invocation that
  // failed with a typed error is recorded in the failure branch above
  // (Issue #5029).
  recordClaudeRunStats(state, claudeResult.value);
  // Issue #2159: this invocation's `codegraph_explore` tally.
  codegraph.record(claudeResult.value.runStats);
  graft.record(claudeResult.value.runStats);
  syncGraftFacts();

  // Check for timeout (Issue #1188 — detailed failure messages)
  const termination = {
    timedOut: claudeResult.value.timedOut,
    timeoutReason: claudeResult.value.timeoutReason,
    scheduledRelease: claudeResult.value.scheduledRelease,
    terminated: claudeResult.value.terminated,
    killed: claudeResult.value.killed,
    externalSigterm: claudeResult.value.externalSigterm,
    rawExitCode: claudeResult.value.rawExitCode,
    watchdogLateSeconds: claudeResult.value.watchdogLateSeconds,
    killIncompleteSeconds: claudeResult.value.killIncompleteSeconds,
  };
  if (claudeResult.value.timedOut) {
    // A hard-cap release fires the same watchdog and exits with the same
    // status as a genuine timeout (Issue #424, parent #397). Only the runner
    // knows which happened, so read its flag rather than the exit status.
    const scheduled = claudeResult.value.finishDeadline
      ? "finish-deadline" as const
      : claudeResult.value.scheduledRelease;
    if (claudeResult.value.finishDeadline) {
      logger.warn(
        "Claude released on schedule — the finish deadline was reached " +
          "while the run was still progressing; preserving its work for the " +
          "next claim (Issue #4245)",
        { exitCode: claudeResult.value.exitCode },
      );
    } else if (scheduled) {
      logger.warn(
        "Claude released on schedule — the supervisor's run hard cap was " +
          "reached while the run was still progressing; preserving its work " +
          "for the next claim (Issue #424)",
        { exitCode: claudeResult.value.exitCode },
      );
    } else {
      logger.warn("Claude timed out", {
        exitCode: claudeResult.value.exitCode,
      });
    }

    // What the re-armable deadline did to this run (Issue #768), kept for the
    // claim-release comment: how many extensions were granted and why the
    // last check was refused.
    state.extensionTelemetry = claudeResult.value.extensions;

    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    const snippet = redactedTail(state.claudeOutput, 500);
    // WIP preservation runs FIRST, unconditionally (Issues #47, #218).
    //
    // Issue #47: "without creating changes" was misleading — a timed-out run
    // usually left uncommitted work in the tree (on #5 the agent was running
    // `deno test` on its own changes at the 38-minute kill), and on #5 that
    // work was simply discarded. One commit on the claim-locked issue branch,
    // pushed through the guarded chokepoint, UNCONDITIONALLY — unlike the
    // periodic #4170 checkpoints this does not wait for
    // `enable_session_resume`; that flag remains the opt-in half that
    // auto-resumes from the branch on re-claim.
    //
    // Issue #218: this used to sit BELOW the "a PR already exists → continue"
    // self-heal, so any PR for the issue — including a sibling host's, and
    // including an already-merged one — skipped preservation entirely. On
    // VibeCoder#185 that discarded 51 minutes of uncommitted work. The
    // existing-PR lookup now happens after the work is safe.
    const wip = await preserveRunWip({
      state,
      deps,
      issueNumber: ctx.issueNumber,
      repo: ctx.repo,
      // Zero output means the agent produced nothing, so nothing in the tree
      // is its work — leave the tree alone, as before.
      inspectWorkingTree: state.claudeOutput.length > 0,
      buildMessage: (dirtyFiles) =>
        buildInterruptedWipCommitMessage({
          cause: scheduled ? "scheduled-release" : "timed-out",
          elapsedSeconds,
          dirtyFiles,
        }),
      // The portable half of the handover (Issue #769): a note committed
      // beside the code, readable on any host by any provider.
      handover: {
        cause: scheduled ? "scheduled-release" : "timed-out",
        elapsedSeconds,
      },
      // Refresh the durable resume state so resume-on-reclaim (#4170) finds
      // the checkpoint when session resume is enabled.
      onPreserved: () => saveCheckpointState(),
    });
    const { dirtyFiles, wipCommits, wipNote } = wip;

    // Self-healing: check if a PR was already created (Issue #386), now that
    // the work is safe. An OPEN PR means work is in flight and continuing is
    // right; a MERGED/CLOSED one means this run has nothing left to raise
    // (Issue #218).
    const disposition = await classifyExistingPr(ctx, deps);
    // Issue #5726: the draft continuation PR a first timeout opens (#4146)
    // stays open on the resumed run, so this shortcut would otherwise turn
    // every repeat into "success" and the attempt tally would never record a
    // second timeout. A run the fleet did not stop whose branch fingerprint
    // equals the last recorded timeout's made no progress: it falls through
    // to the timeout failure, so the tally shows `[timeout A, timeout A]` and
    // the next claim decomposes. An unknown fingerprint (lookup failed, no
    // earlier timeout, git unreadable) keeps the shortcut.
    const runFingerprint = state.preservedWip?.workFingerprint ??
      state.workFingerprint;
    const repeatedTimeout = !scheduled && !selfHeal.lookupError &&
      !!runFingerprint &&
      runFingerprint === selfHeal.decision.latestFingerprint;
    // Issue #6281: an open PR on the branch must hold the bundled companions
    // whose work this run committed, whichever way the run goes on from here.
    const timedOutCompanions = (state.companionClaims ?? []).map((c) =>
      c.number
    );
    if (disposition.kind === "open" && timedOutCompanions.length > 0) {
      try {
        await holdCompanionsOnOpenPr({
          repo: ctx.repo,
          branchName: state.branchName,
          companions: timedOutCompanions,
          gh: (args) => deps.github.runGhCommand(args),
        });
      } catch (err) {
        logger.warn(
          "Could not name the bundled companions on the open PR (Issue #6281)",
          { error: err instanceof Error ? err.message : String(err) },
        );
      }
    }
    if (disposition.kind === "open" && !repeatedTimeout) {
      logger.info("PR already exists despite timeout, treating as success", {
        prUrl: disposition.prUrl,
        ...(wipNote ? { wip: wipNote } : {}),
      });
      return { status: "continue" };
    }
    if (disposition.kind === "open") {
      logger.info(
        "Open PR does not excuse a repeated no-progress timeout (Issue #5726)",
        { prUrl: disposition.prUrl, workFingerprint: runFingerprint },
      );
    }
    if (disposition.kind === "superseded") {
      return supersededResult("execute", disposition, wip, deps);
    }

    // Issue #4146: the job is not finished, so the work is shown as a DRAFT
    // `Part of #N` — never a closing PR, never a follow-up issue. The draft
    // does not hold the issue, so the next run resumes this branch and
    // finishes it. Only when the branch carries work: an empty draft says
    // nothing.
    if (wip.preserved || wipCommits > 0) {
      const draft = await ensureDraftContinuationPr({
        repo: ctx.repo,
        issueNumber: ctx.issueNumber,
        issueTitle: ctx.issueTitle,
        branchName: state.branchName,
        baseBranch: state.baseBranch,
        gh: (args) => deps.github.runGhCommand(args),
        // Issue #6281: the draft holds the bundled companions it carries.
        companions: timedOutCompanions,
      });
      if (draft.kind === "failed") {
        logger.warn(
          `Could not open the draft continuation PR — the work is still on ` +
            `'${state.branchName}' and the next run resumes it (Issue #4146): ` +
            draft.error,
        );
      } else {
        logger.info(
          "Draft continuation PR for the timed-out run (Issue #4146)",
          { prNumber: draft.prNumber, created: draft.kind === "created" },
        );
      }
    }

    // Issue #1550: When Claude times out with an empty output, classify the
    // failure as zero_output (infrastructure) so the infra-retry wrapper
    // fires. Pure timeouts with partial output remain in the generic
    // `timeout` category and are not retried.
    //
    // Every issue-work timeout now means the same thing — the run burned its
    // whole configured budget — because the cycle deadline no longer
    // truncates a claim (Issue #420), so there is no shortened-budget note to
    // add.
    //
    // A scheduled release says so instead (Issue #424): the run did not run
    // out of time on this issue, the fleet stopped it, and the wording must
    // not send a human off to split the issue into sub-issues.
    //
    // Either way the note names the branch the push targeted (Issue #770).
    // A scheduled release folds it into its own reason; a timeout appends it,
    // as before. `foldedNote` is what the reason already carries, so the
    // branch is never stated twice.
    const foldedNote = scheduled && wip.preserved ? wipNote : undefined;
    // A call storm is not the clock running out (Issue #2230): the guard
    // stopped the run inside its budget because it was polling rather than
    // working. Say that, and name the loop, rather than reporting a timeout
    // the run never reached. The wording still carries "timeout", so the
    // failure keeps its timeout classification — a stalled run is the issue's
    // to answer for, not infrastructure.
    const stalled = claudeResult.value.timeoutReason === "call-storm"
      ? claudeResult.value.stallReason ??
        "a call storm — tool calls without working-tree change"
      : undefined;
    const baseReason = (scheduled
      ? buildScheduledReleaseReason(scheduled, foldedNote)
      : stalled
      ? `Claude was stopped as stalled before its timeout — ${stalled}`
      : state.claudeOutput.length === 0
      ? `Claude timed out with zero output and made no changes`
      : dirtyFiles > 0
      ? `Claude timed out with uncommitted changes (${dirtyFiles} file${
        dirtyFiles === 1 ? "" : "s"
      })`
      : wipCommits > 0
      ? `Claude timed out with its work preserved on the branch`
      : `Claude timed out without creating changes`) +
      (wipNote && wipNote !== foldedNote ? ` — ${wipNote}` : "");
    const reason = formatDetailedFailureMessage(baseReason, {
      elapsedSeconds,
      timedOut: true,
      outputSize: state.claudeOutput.length,
      timeoutSeconds: executeTimeoutSeconds,
      clarityStatus: state.clarityStatus,
      lastOutputSnippet: snippet || undefined,
      // The evidence must survive (Issue #4202): which watchdog fired, and
      // what the process really exited with. Issue #4254 adds how late the
      // watchdog fired and whether the post-kill wait had to be abandoned.
      timeoutReason: claudeResult.value.timeoutReason,
      rawExitCode: claudeResult.value.rawExitCode,
      watchdogLateSeconds: claudeResult.value.watchdogLateSeconds,
      killIncompleteSeconds: claudeResult.value.killIncompleteSeconds,
    });
    return {
      category: scheduled
        ? "scheduled_release"
        : !stalled && state.claudeOutput.length === 0
        ? "zero_output"
        : "timeout",
      status: "failure",
      termination,
      classification: classifyRunFailure(
        scheduled
          ? "scheduled_release"
          : !stalled && state.claudeOutput.length === 0
          ? "zero_output"
          : "timeout",
        reason,
        true,
      ),
      reason,
    };
  }

  // A killed run (Issue #4202): SIGKILLed with no watchdog firing — the
  // usual culprit is the VM's out-of-memory killer. This used to be
  // remapped onto the timeout path, which asserted a false "timed out after
  // ${config.claudeTimeout}s" (observed live at 539 s of a 3600 s budget).
  // The SIGKILL wording classifies as `killed` — infrastructure — so the
  // bounded #1550 retry may run: transient memory pressure often passes.
  if (claudeResult.value.killed) {
    const memoryPressureAtKill = claudeResult.value.memoryPressureAtKill;
    state.lastKillMemoryPressure = memoryPressureAtKill;
    logger.warn("Claude was killed (SIGKILL, no watchdog)", {
      rawExitCode: claudeResult.value.rawExitCode,
      memoryPressure: memoryPressureAtKill
        ? describeMemoryPressure(memoryPressureAtKill)
        : "unprobed",
    });

    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    // Same ordering as the timeout path (Issue #218): the work is made safe
    // before anything can decide this run is finished with.
    const wip = await preserveRunWip({
      state,
      deps,
      issueNumber: ctx.issueNumber,
      repo: ctx.repo,
      inspectWorkingTree: state.claudeOutput.length > 0,
      buildMessage: (dirtyFiles) =>
        buildInterruptedWipCommitMessage({
          cause: "killed",
          elapsedSeconds,
          dirtyFiles,
        }),
      handover: { cause: "killed", elapsedSeconds },
      onPreserved: () => saveCheckpointState(),
    });

    // Self-healing: a kill late in the run may follow a pushed PR (#386);
    // a merged/closed one instead means the issue is already resolved (#218).
    const disposition = await classifyExistingPr(ctx, deps);
    if (disposition.kind === "open") {
      logger.info("PR already exists despite the kill, treating as success", {
        prUrl: disposition.prUrl,
        ...(wip.wipNote ? { wip: wip.wipNote } : {}),
      });
      return { status: "continue" };
    }
    if (disposition.kind === "superseded") {
      return supersededResult("execute", disposition, wip, deps);
    }

    // stderr is where a V8 heap abort or a CLI self-termination writes its
    // last words (Issue #4237) — surfaced beside the stdout tail so a killed
    // run carries every stream's evidence.
    const stderrTail = redactedTail(
      (claudeResult.value.stderr ?? "").trim(),
      400,
    );
    const snippet = joinRedacted(
      [redactedTail(state.claudeOutput, 500), stderrTail],
      "\n--- stderr ---\n",
    );
    const reason = formatDetailedFailureMessage(
      "Claude was killed (exit 137, SIGKILL)" +
        (wip.wipNote ? ` — ${wip.wipNote}` : " without creating changes"),
      {
        elapsedSeconds,
        outputSize: state.claudeOutput.length,
        clarityStatus: state.clarityStatus,
        lastOutputSnippet: snippet || undefined,
        rawExitCode: claudeResult.value.rawExitCode ?? 137,
        memoryPressureAtKill,
        killDiagnostics: claudeResult.value.killDiagnostics,
      },
    );
    return {
      category: "killed",
      status: "failure",
      termination,
      classification: classifyRunFailure("killed", reason, true),
      reason,
    };
  }

  // The worker's own shutdown ended the agent run (Issue #4369): the cycle is
  // over. That is a scheduled release, not a failure of the issue (Issue
  // #424, parent #397) — preserve the work, name the handover, and let the
  // next claim resume the branch. Without this arm the result fell through to
  // change detection, which ran the quality gate and the completion phase
  // over a half-done tree exactly as the external-SIGTERM path did before
  // Issue #46 fixed it.
  if (claudeResult.value.terminated) {
    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    logger.warn(
      "Claude was stopped by the worker's own shutdown — releasing the claim " +
        "on schedule with the work preserved (Issue #424)",
      { rawExitCode: claudeResult.value.rawExitCode },
    );
    const wip = await preserveRunWip({
      state,
      deps,
      issueNumber: ctx.issueNumber,
      repo: ctx.repo,
      inspectWorkingTree: state.claudeOutput.length > 0,
      buildMessage: (dirtyFiles) =>
        buildInterruptedWipCommitMessage({
          cause: "scheduled-release",
          elapsedSeconds,
          dirtyFiles,
        }),
      handover: { cause: "scheduled-release", elapsedSeconds },
      onPreserved: () => saveCheckpointState(),
    });
    // Same ordering as every other stop path (#218): the work is safe before
    // anything decides this run is finished with.
    const disposition = await classifyExistingPr(ctx, deps);
    if (disposition.kind === "open") {
      logger.info(
        "PR already exists despite the shutdown, treating as success",
        {
          prUrl: disposition.prUrl,
          ...(wip.wipNote ? { wip: wip.wipNote } : {}),
        },
      );
      return { status: "continue" };
    }
    if (disposition.kind === "superseded") {
      return supersededResult("execute", disposition, wip, deps);
    }
    // The note names the branch the push targeted (Issue #770); folding it
    // into the scheduled-release reason states that exactly once.
    const foldedNote = wip.preserved ? wip.wipNote : undefined;
    const reason = formatDetailedFailureMessage(
      buildScheduledReleaseReason("cycle-ended", foldedNote) +
        (wip.wipNote && wip.wipNote !== foldedNote ? ` — ${wip.wipNote}` : ""),
      {
        elapsedSeconds,
        outputSize: state.claudeOutput.length,
        clarityStatus: state.clarityStatus,
        lastOutputSnippet: redactedTail(state.claudeOutput, 500) ||
          undefined,
        rawExitCode: claudeResult.value.rawExitCode ?? 143,
      },
    );
    return {
      category: "scheduled_release",
      status: "failure",
      termination,
      classification: classifyRunFailure("scheduled_release", reason, true),
      reason,
    };
  }

  // Issue #46: a SIGTERM the worker never requested — an external kill (a tool
  // the agent ran, the CLI, the container, a stray signal). The old code let
  // this `terminated` result fall through to change detection and `continue`,
  // so quality-gate and completion ran over a half-done tree and failed for
  // the wrong reason ("no commits ahead"). Fail the phase with the kill as the
  // reason (which classifies as `killed` -> infrastructure, so the bounded
  // retry applies), after the same pushed-PR self-heal the SIGKILL path uses.
  if (claudeResult.value.externalSigterm) {
    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    // Preserve before classifying, as on the timeout and kill paths (#218).
    const wip = await preserveRunWip({
      state,
      deps,
      issueNumber: ctx.issueNumber,
      repo: ctx.repo,
      inspectWorkingTree: state.claudeOutput.length > 0,
      buildMessage: (dirtyFiles) =>
        buildInterruptedWipCommitMessage({
          cause: "external-sigterm",
          elapsedSeconds,
          dirtyFiles,
        }),
      handover: { cause: "external-sigterm", elapsedSeconds },
      onPreserved: () => saveCheckpointState(),
    });
    const disposition = await classifyExistingPr(ctx, deps);
    if (disposition.kind === "open") {
      logger.info(
        "PR already exists despite the external SIGTERM, treating as success",
        {
          prUrl: disposition.prUrl,
          ...(wip.wipNote ? { wip: wip.wipNote } : {}),
        },
      );
      return { status: "continue" };
    }
    if (disposition.kind === "superseded") {
      return supersededResult("execute", disposition, wip, deps);
    }
    const stderrTail = redactedTail(
      (claudeResult.value.stderr ?? "").trim(),
      400,
    );
    const snippet = joinRedacted(
      [redactedTail(state.claudeOutput, 500), stderrTail],
      "\n--- stderr ---\n",
    );
    logger.warn(
      "Claude killed by an external SIGTERM (not a worker-requested shutdown)",
      { rawExitCode: claudeResult.value.rawExitCode },
    );
    const reason = formatDetailedFailureMessage(
      "Claude was killed by an external SIGTERM (exit 143) — the worker did " +
        "not request this shutdown" + (wip.wipNote ? ` — ${wip.wipNote}` : ""),
      {
        elapsedSeconds,
        outputSize: state.claudeOutput.length,
        clarityStatus: state.clarityStatus,
        lastOutputSnippet: snippet || undefined,
        rawExitCode: claudeResult.value.rawExitCode ?? 143,
        killDiagnostics: claudeResult.value.killDiagnostics,
      },
    );
    return {
      category: "killed",
      status: "failure",
      termination,
      classification: classifyRunFailure("killed", reason, true),
      reason,
    };
  }

  // Check for auth errors (Issue #1188 — detailed failure messages).
  // Issue #45: an auth failure is the CLI's OWN signal — a non-zero exit whose
  // stderr or final error lines match — never the body of a successful
  // transcript. #36 (a redaction issue whose prose mentions "api key") exited
  // having raised a correct PR, yet the whole-transcript scan tripped and
  // recorded the success as an authentication failure. Read only the CLI's
  // error surface (stderr + the final output lines), and only for a non-zero
  // exit. Issue #5340: the provider's own classifier verdict (agentFailure)
  // counts as the CLI's own signal too, and its structured error lines name the
  // cause in the evidence snippet.
  const authSurface = [
    claudeResult.value.stderr ?? "",
    ...(claudeResult.value.agentOutput?.errors ?? []).map((e) =>
      `${e.code ?? ""} ${e.message}`.trim()
    ),
    claudeResult.value.output.trim().split("\n").slice(-15).join("\n"),
  ].join("\n");
  if (
    claudeResult.value.exitCode !== 0 &&
    (claudeResult.value.agentFailure?.category === "authentication" ||
      deps.claude.isClaudeAuthError(
        authSurface,
        typeof effectiveAgentProvider === "string"
          ? effectiveAgentProvider
          : effectiveAgentProvider?.id,
      ))
  ) {
    // Cross-check for evidence of success before blaming the credential: a run
    // that left commits ahead of base is a false positive on issue content,
    // not an auth failure — fall through so the good branch/PR is not
    // discarded and the claim is not released as "no PR raised" (Issue #45).
    if (await branchHasCommitsAhead(state, deps)) {
      logger.warn(
        "Auth-error pattern matched but the branch has commits ahead of " +
          "base — treating as a classifier false positive, not an " +
          "authentication failure",
        { branch: state.branchName },
      );
    } else {
      const elapsedSeconds = Math.round(
        (Date.now() - state.executeStartTime) / 1000,
      );
      // The evidence must survive (Issue #3234): during a live fleet auth
      // outage this branch discarded Claude's own words, leaving
      // "authentication error" indistinguishable from a usage-limit block.
      // Trim before the brand is minted: `.trim()` yields a plain string, and
      // re-wrapping it would run the whole rule set a second time over text
      // already masked.
      const authSnippet = redactedTail(authSurface.trim(), 500) ||
        redactedTail("(no output captured)", 500);
      const reason = formatDetailedFailureMessage(
        "Claude authentication error",
        {
          elapsedSeconds,
          clarityStatus: state.clarityStatus,
          lastOutputSnippet: authSnippet,
        },
      );
      return {
        category: "internal_error",
        status: "failure",

        reason,
      };
    }
  }

  // Rate/usage-limit give-up (Issue #4315): the runner reports exit 2 when
  // it stopped retrying — including the terminal subscription usage-limit
  // branch. This used to fall through to "no changes" (a silent
  // early_exit with no infrastructure retry and no cooldown class). Name
  // it so `detectFailureCategory` classifies it as rate_limit →
  // infrastructure: the issue is not blamed, and the durable signal the
  // runner wrote pauses the loop.
  if (claudeResult.value.exitCode === 2) {
    const limit = claudeResult.value.usageLimit;
    const heading = limit
      ? USAGE_LIMIT_HEADING
      : "Claude rate limit — retries exhausted";
    const elapsedSeconds = Math.round(
      (Date.now() - state.executeStartTime) / 1000,
    );
    // `state.claudeOutput`, not this result's own: after a credential switch
    // the final result may be a refused spawn carrying no output, and the
    // exhausted invocation's work is still the evidence (Issue #1670).
    const snippet = joinRedacted([
      redactedTail(state.claudeOutput, 300),
      redactedTail((claudeResult.value.stderr ?? "").trim(), 300),
    ], "\n--- stderr ---\n");
    // The window's reset is still worth naming; the "Agent work is paused
    // for Ns" sentence is not. This phase does not pause anything — it
    // checkpoints, re-invokes once behind the pre-spawn quota gate, then
    // parks — so asserting a pause here stated a policy the phase neither
    // owns nor can see (whether the loop waits on the durable signal is
    // #1669's business, in the runner).
    const resetNote = limit
      ? limit.resetEpochMs
        ? ` The window resets at ${new Date(limit.resetEpochMs).toISOString()}.`
        : " The message named no reset time."
      : "";
    // Where the work went (Issues #770/#1670), so the release comment names
    // the branch and the handover file rather than describing a loss.
    const wipNote = usageLimitWip?.wipNote;
    const reason = formatDetailedFailureMessage(
      heading + resetNote + (wipNote ? ` — ${wipNote}` : ""),
      {
        elapsedSeconds,
        clarityStatus: state.clarityStatus,
        lastOutputSnippet: snippet || undefined,
      },
    );
    logger.warn(heading, {
      exitCode: 2,
      resetEpochMs: limit?.resetEpochMs,
      credentialSwitches,
      ...(usageLimitWip?.preserved
        ? { preservedBranch: usageLimitWip.preserved.branch }
        : {}),
    });
    return {
      category: "rate_limit",
      status: "failure",

      reason,
    };
  }

  // Record session phase completion for resume support (Issue #1324).
  // Codex names its own thread (Issue #1699): capture it before advancing
  // the phase count so the next phase resumes *this* issue, never `--last`.
  if (state.sessionResumeState) {
    if (claudeResult.value.provider) {
      state.sessionResumeState = adoptProviderSession(
        state.sessionResumeState,
        {
          sessionId: claudeResult.value.agentOutput?.sessionId,
          providerId: claudeResult.value.provider,
        },
      );
    }
    state.sessionResumeState = recordPhaseCompletion(state.sessionResumeState);
    // Persist across process death (Issue #4170) so a re-claim can prime
    // `--resume` from the durable transcript.
    await saveResumeState(config.workDir, repo, issueNumber, {
      sessionId: state.sessionResumeState.sessionId,
      phaseCount: state.sessionResumeState.phaseCount,
      branch: state.branchName,
      ...(state.sessionResumeState.providerId
        ? { providerId: state.sessionResumeState.providerId }
        : {}),
      ...(state.sessionResumeState.credentialScope
        ? { credentialScope: state.sessionResumeState.credentialScope }
        : {}),
    });
    // Hand the conversation on to the stream's next issue (Issue #2333). A
    // no-op unless setup joined a stream, so an excluded run kind — or one
    // resuming its own checkpoint — writes no stream record. A run whose agent
    // failed hands nothing on (Issue #4116): its conversation is the one that
    // just broke, and the stream's next issue would resume straight into it.
    await handOnStreamSession({
      workDir: config.workDir,
      joined: !emptyRunFailureReason(claudeResult.value)
        ? state.streamSession
        : undefined,
      state: state.sessionResumeState,
      ...(claudeResult.value.provider
        ? { runProviderId: claudeResult.value.provider }
        : {}),
      logger,
      logFields: { repo, issueNumber },
    });
    // Record this host as the holder of the stream's conversation (Issue
    // #2336). The transcript the hand-on just wrote lives on this machine's
    // disk, so this machine should get the stream's next issue first. A blank
    // stream, a milestone with no tracking issue, or a `gh` failure records
    // nothing and is logged — affinity is an optimisation, never a lock.
    await recordStreamHolderForRun({
      joined: state.streamSession,
      ghCommandFn: deps.github.runGhCommand,
      trustedAuthors: resolveFleetAuthors(
        ctx.githubUser,
        config.allowedAuthors,
        config.fleetPrAuthors ?? [],
      ),
      log: (message) => logger.warn(message, { repo, issueNumber }),
      logInfo: (message) => logger.info(message, { repo, issueNumber }),
    });
  }

  // Detect changes — check for uncommitted changes or new commits. A branch
  // that changes only the run's own record files counts as no change (#5070).
  const diffResult = await deps.git.runGitCommand(
    ["diff", "--stat", "HEAD"],
    { cwd: state.repoPath },
  );

  // Issue #106: resolve the base to a ref this clone can actually compare
  // against. A milestone base is frequently present only as `origin/<base>`,
  // so a bare `<base>..HEAD` fails with exit 128 — and the old check inspected
  // only whether the command ran, never its exit code, so the failure read as
  // "no commits" and a run that had produced a merged PR was escalated as
  // analysis-only. Resolve loudly: on an unresolvable base, fall back to the
  // existing-PR backstop and otherwise surface the error, never "no changes".
  const baseRef = await resolveComparableBaseRef(
    deps.git.runGitCommand,
    state.baseBranch,
    { cwd: state.repoPath },
  );
  if (!baseRef.ok) {
    logger.warn("Could not resolve the base ref for change detection", {
      baseBranch: state.baseBranch,
      error: baseRef.error.message,
    });
    const existingPr = await deps.pr.findExistingPrForIssue(repo, issueNumber);
    if (existingPr.ok && existingPr.value) {
      logger.info(
        "PR already exists — treating the base-ref resolution failure as non-fatal",
      );
      return { status: "continue" };
    }
    return {
      category: "internal_error",
      status: "failure",

      reason:
        `change detection could not resolve base ref '${state.baseBranch}': ${baseRef.error.message}`,
    };
  }

  // Ensure enough history for the commit-range log on a shallow clone (Issue #1502)
  await ensureHistoryDepth([baseRef.value, "HEAD"], { cwd: state.repoPath });
  const logResult = await deps.git.runGitCommand(
    ["log", `${baseRef.value}..HEAD`, "--oneline"],
    { cwd: state.repoPath },
  );

  const hasUncommitted = diffResult.ok &&
    diffResult.value.stdout.trim().length > 0;
  // Issue #106: a non-zero git exit is an ERROR, never "no commits". Only a
  // command that ran AND exited 0 with empty output means the branch is level
  // with its base.
  const logOk = logResult.ok && logResult.value.code === 0;
  const hasNewCommits = logOk && logResult.value.stdout.trim().length > 0;

  // Issue #5070: a branch whose only changes are this run's own record files
  // (PR summary, PR response message) has no deliverable — treat it as empty.
  let recordOnly = false;
  if (logOk && (hasUncommitted || hasNewCommits)) {
    const changed = await readBranchChangedPaths(
      deps.git.runGitCommand,
      baseRef.value,
      { cwd: state.repoPath },
    );
    if (!changed.ok) {
      logger.warn(
        `Could not list the branch's changed paths: ${changed.error.message}`,
        { repo, issueNumber },
      );
    } else {
      recordOnly = changesOnlyRunRecords(changed.value, issueNumber);
      if (recordOnly) {
        logger.info(
          "Branch changes only the run's own record files — treated as no changes (Issue #5070)",
          { repo, issueNumber, paths: changed.value },
        );
      }
    }
  }

  if ((!hasUncommitted && !hasNewCommits) || recordOnly) {
    if (!logOk) {
      logger.warn("git log <base>..HEAD failed during change detection", {
        baseRef: baseRef.value,
        code: logResult.ok ? logResult.value.code : undefined,
        stderr: logResult.ok ? logResult.value.stderr.trim() : undefined,
      });
    }

    // Self-healing: check for remote commits (Issue #585)
    // A record-only branch skips this: the local branch already holds the
    // commits, and a pushed record commit would otherwise read as remote work.
    if (!recordOnly) {
      // Ensure enough history for the commit-range log on a shallow clone (Issue #1502)
      await ensureHistoryDepth(
        [baseRef.value, `origin/${state.branchName}`],
        { cwd: state.repoPath },
      );
      const remoteDiff = await deps.git.runGitCommand(
        ["log", `${baseRef.value}..origin/${state.branchName}`, "--oneline"],
        { cwd: state.repoPath },
      );
      const hasRemoteCommits = remoteDiff.ok && remoteDiff.value.code === 0 &&
        remoteDiff.value.stdout.trim().length > 0;

      if (hasRemoteCommits) {
        logger.info("Found remote commits despite no local changes");
        return { status: "continue" };
      }
    }

    // Self-healing: check if PR already exists (Issue #386)
    const existingPr = await deps.pr.findExistingPrForIssue(repo, issueNumber);
    if (existingPr.ok && existingPr.value) {
      logger.info("PR already exists despite no local changes");
      return { status: "continue" };
    }

    // A failed or unfinished agent with no recoverable work is interrupted,
    // even when its process exits zero. Both execution entry points share
    // this completion check (Issues #4116, #4147).
    const emptyFailure = emptyRunFailureReason(claudeResult.value);
    if (emptyFailure) {
      logger.warn(
        "Agent did not complete and changed nothing — a failed run, " +
          "retried, not analysis-only (Issue #4116)",
        { exitCode: claudeResult.value.exitCode, reason: emptyFailure },
      );
      // The session that failed is not resumed by the retry.
      if (state.sessionResumeState) {
        state.sessionResumeState = createSessionResumeState();
      }
      return {
        category: "interrupted",
        status: "failure",
        reason: formatDetailedFailureMessage(
          `Run interrupted before completing — the agent ${emptyFailure} without making any change${
            recordOnly ? " beyond its own run record" : ""
          }`,
          {
            elapsedSeconds: Math.round(
              (Date.now() - state.executeStartTime) / 1000,
            ),
            clarityStatus: state.clarityStatus,
            outputSize: state.claudeOutput.length,
            lastOutputSnippet: redactedTail(state.claudeOutput, 500) ||
              undefined,
          },
        ),
      };
    }

    // Issue #106: if the range comparison itself errored and nothing else
    // found work, the state is undetermined — surface it, never silently
    // conclude no_changes (which escalates to analysis-only).
    if (!logOk) {
      return {
        category: "internal_error",
        status: "failure",

        reason: `change detection failed: git log ${baseRef.value}..HEAD ` +
          (logResult.ok
            ? `exited ${logResult.value.code}: ${logResult.value.stderr.trim()}`
            : `could not run: ${logResult.error.message}`),
      };
    }

    return {
      category: "unknown",
      status: "early_exit",
      reason: "no_changes",
    };
  }

  return { status: "continue" };
}
