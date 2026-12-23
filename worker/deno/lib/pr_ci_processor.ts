import { AgentTurnLimitError } from "./claude_turn_limit.ts";
/**
 * PR CI fix processor (Issue #967).
 *
 * Handles fixing CI/integration test failures on PRs by decoding check
 * annotations, building a CI fix prompt, running Claude to diagnose and
 * fix the issue, committing changes, pushing, and tracking retry counts.
 *
 * Migrated from work_on_ci_failure() in issue_worker.sh.
 *
 * Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { isProviderUnavailableFailure } from "./agent_output.ts";
import type {
  CiProviderConfig,
  Logger,
  RepoConfig,
  Result,
  TokenEconomizerConfig,
} from "../types.ts";
import { tokenEconomizerSpawnOptions } from "./token_economizer_plugin.ts";
import { browserGranted } from "./browser_grant.ts";
import type { WorkerDeps } from "./issue_worker_wiring.ts";
import { buildCiFixPrompt, type CiFixPromptOptions } from "./prompt_builder.ts";
import { RED_DEFAULT_BRANCH_REPAIR_PREFIX } from "./red_default_branch_repair.ts";
import { loadRepoContextContent } from "./repo_context_reader.ts";
import type { CodegraphContextResult } from "./codegraph_context.ts";
import { type CodegraphRun, prepareCodegraphRun } from "./codegraph_run.ts";
import {
  type RtkOutputResult,
  type RtkRun,
  settingsJsonOption,
} from "./rtk_output.ts";
import { bindGraftRun, type GraftRun } from "./graft_run.ts";
import {
  collectGraftContext,
  describeGraftContext,
  type GraftContextCollector,
  type GraftContextResult,
  type GraftContextSlot,
  graftQueryForPr,
  withGraftContext,
} from "./graft_context.ts";
import {
  assessRepairDelta,
  dismissStaleApprovalsWithRetry,
  failedClosedAssessment,
  readPushedHead,
} from "./repair_delta_review.ts";
import { prTitleForGraftQuery } from "./pr_title_read.ts";
import {
  getCiCheckRetryCount,
  recordCiCheckRetry,
  releaseCiCheckRetry,
} from "./pr_ci_checks.ts";
import {
  type CheckAnnotation,
  decodeAnnotations,
} from "./pr_spelling_processor.ts";
import {
  DEFAULT_CLAUDE_MODEL,
  OPERATIONAL_DEFAULTS,
} from "./config_defaults.ts";
import { recordCiFixRun } from "./fleet_telemetry.ts";
import { estimatePhaseRunUsd } from "./phase_run_usd.ts";
import { postPrRoundRunStats } from "./phase_run_stats.ts";
import { fetchPrSubAgentTier } from "./pr_sub_agent_tier.ts";
import type { RunStats } from "./run_stats.ts";
import {
  type HeartbeatHandle,
  startHeartbeat,
  stopHeartbeat,
} from "./heartbeat.ts";
import {
  acquireBranchUpdateLock,
  type BranchLockRenewalHandle,
  releaseBranchUpdateLock,
  startBranchUpdateLockRenewal,
} from "./pr_branch_lock.ts";
import {
  buildRetryPrompt,
  type QualityGateParams,
  type QualityGateRunResult,
  runQualityGateCheck,
} from "./quality_gate_phase.ts";
import { assessGatedHead } from "./gated_head_guard.ts";
import {
  detachLaneWorktreeHead,
  laneWorktreeHoldingBranch,
} from "./lane_worktree.ts";
import {
  findOpenMilestoneFixPr,
  milestoneFixBranchFor,
  raiseMilestoneFixPr,
} from "./milestone_fix_pr.ts";
import {
  preparePrBranch,
  readPrResponseMessage,
} from "./pr_branch_preparation.ts";
import {
  classifyCiFailure,
  dependencyAgeSignalLines,
  readDeclaredDependencyAge,
} from "./ci_failure_classifier.ts";
import {
  baseDependencyChangeCheck,
  findOpenDependencyIncident,
  parseDependencyAgeEligibility,
  parseDependencyAgeVerdict,
  prDependencyInputsFingerprint,
  readBaseHeadSha,
  recordDependencyIncident,
} from "./dependency_incident_ledger.ts";
import {
  buildRewriteCommitMessage,
  rebuildBranchHistory,
} from "./branch_history_rewrite.ts";
import {
  formatVerifiedPushSuffix,
  type PushVerification,
  verifyPushLanded,
} from "./push_claim_verification.ts";
import { resolveCiCheckStateDir } from "./ci_check_state_dir.ts";
import { assertSafeGitRef } from "./git_ref_args.ts";
import { runPrBodySync, syncPrBodyFromSummary } from "./pr_body_sync.ts";
import { getRunId } from "./run_id.ts";
import {
  computeFailureSignature,
  consumesAutoFixAttempt,
  DEFAULT_MAX_AUTO_FIX_ATTEMPTS,
  hasReachedAutoFixCap,
} from "./auto_fix_attempt_tracker.ts";
import {
  buildCiFixAttemptMarker,
  buildCiFixDeferralMarker,
  buildCiHumanGateMarker,
  type CiFixAttemptOutcome,
  type CiFixAttemptRecord,
  countAttempts,
  countUnverifiedBaseHolds,
  findDeferral,
  findHumanGate,
  findNoChangeComment,
  type FleetCiFixMarkers,
  restampHumanGateMarker,
} from "./ci_fix_attempt_markers.ts";
import {
  type BaseBranchCheckEvidence,
  readBaseBranchCheck,
  readCheckIdentity,
} from "./ci_base_branch_check.ts";
import { compareBaseFailure } from "./ci_base_failure_signature.ts";
import {
  ADVISORY_ID_PATTERN,
  isDependencyAuditCheck,
} from "./dependency_audit_check.ts";
import { buildHumanGateComment } from "./ci_human_gate_comment.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  type BlockedDependency,
  detectBlockedOutcome,
  formatDependencyRef,
} from "./blocked_outcome.ts";
import {
  appendAttemptToComment,
  isBlockerOpen,
  parseBlockerRef,
  type PrCiFixMarkerState,
  readPrCiFixMarkers,
} from "./ci_fix_pr_markers.ts";
import {
  buildCiNoChangesResponse,
  formatClassifierTrailer,
  PR_ESCALATION_NEXT_STEP,
} from "./pr_no_changes_response.ts";
import { escalateToHuman } from "./needs_human_escalation.ts";
import { rerunFailedJobsOfCheck } from "./ci_infrastructure_rerun.ts";
import { nudgeCi } from "./pr_ci_nudge.ts";
import { requestFreshCiAfterRerunRefusal } from "./ci_rerun_fresh_ci.ts";
import { replyToComment as postPrComment } from "./pr_comments.ts";
import {
  buildCiRerunFallbackMarker,
  isCiRerunFallbackRecordedAt,
} from "./ci_fix_attempt_markers.ts";
import { isMergeQueueCheckId } from "./merge_queue_check_id.ts";
import { parseCheckSuiteId } from "./github_actions_log_fetcher.ts";
import {
  abandonAndRestart,
  type AbandonRestartDeps,
  type AbandonRestartOutcome,
  type AbandonRestartRequest,
} from "./conflict_abandon_restart.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import { guardPrStillOpen, prLiveSkipReason } from "./pr_live_state.ts";
import { createGhEscalationClient } from "./gh_escalation_client.ts";
import { stripReservedLabelsFromModelFollowUp } from "./escape_hatch_label_strip.ts";
import { loadMonitoredReposBestEffort } from "./monitored_repos_allowlist.ts";
import { getCiProviders, getRepoConfig } from "./repo_config.ts";
import {
  prBaseCompareRef,
  prBaseForSync,
  REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
  resolvePreFlightSpec,
  unstageStateAndAssertSafe,
} from "./git_push.ts";
import { repairBaseForPublication } from "./repair_base_merge_4943.ts";
import { mdSafe } from "./mutation_gate.ts";
import { PrePushGateInfrastructureError } from "./pre_push_gate.ts";
import {
  countGateInfraReleases,
  GATE_INFRA_RELEASE_CAP,
  gateInfraReleaseMarker,
} from "./gate_infra_release.ts";
import { classifyHeadExtension } from "./git_push_recovery.ts";
import { formatBeforeGate } from "./repo_formatters.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import {
  formatPrFailureActionsExcerpt,
  type PrFailureActionResult,
  runPrFailureActions,
} from "./pr_failure_actions.ts";
import type { FailedCiCheck } from "./pr_ci_checks.ts";
import { readWorkflowFiles } from "./workflow_scan_common.ts";
import {
  buildJobNeedsMap,
  isDownstreamOfRedJob,
} from "./workflow_job_needs.ts";
import type { FetchFn } from "./ci_fetch_types.ts";
import type { fetchGithubActionsLogExcerpt } from "./github_actions_log_fetcher.ts";
import {
  type CiFailureContext,
  resolveCiLogProvider,
} from "./ci_log_provider.ts";
import {
  type CiLogAccessDiagnosis,
  classifyCiLogAccessError,
} from "./ci_log_access.ts";

// Re-export shared annotation types for convenience
export type { CheckAnnotation };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Input for the CI fix processor. */
export interface CiFixInput {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Head branch name. */
  branchName: string;
  /** GitHub check run ID. */
  checkRunId: string;
  /** Name of the failed CI check. */
  checkName: string;
  /** Base64-encoded annotations JSON. */
  encodedAnnotations: string;
  /**
   * The pull request's base branch (Issue #1880).
   *
   * The agent may report the failure as pre-existing on the base by ending
   * its `.pr_response_message` with a `Depends on owner/repo#N` line. That
   * claim is only honoured when this branch's own latest run of the same
   * check is red, so an absent base ref means the claim cannot be verified
   * and the ordinary no-changes path runs.
   */
  baseRef?: string;
  /**
   * Optional check `target_url` / `details_url` (Issue #1893). Handed to
   * the CI log provider so it can locate the build it describes. Optional
   * because not all CI sources populate it, and the dispatcher is gated on
   * the repo's `ciProviders` configuration anyway.
   */
  targetUrl?: string;
  /**
   * Every check name failing on the same head, as the scan saw them
   * (Issue #1878).
   *
   * The scan filters aggregator checks against the host's clone, which
   * sits on the default branch; this list lets the processor repeat that
   * decision against the branch it actually checked out. Absent means
   * "unknown" and nothing is filtered here.
   */
  siblingFailedCheckNames?: string[];
}

/** Result of CI fix processing. */
export interface CiFixResult {
  /** Whether processing completed successfully. */
  processed: boolean;
  /** Whether code changes were made and pushed. */
  changesPushed: boolean;
  /** Number of annotations addressed. */
  annotationCount: number;
  /** Current retry count after this attempt. */
  retryCount: number;
  /** Human-readable summary. */
  summary: string;
  /**
   * What the Graft repo-context collection did this run (Issue #2103, part of
   * #2060) — `off` on a host that has not opted in.
   *
   * Present only on a run that reached the collection: a lost PR lock, an
   * exhausted retry budget or a spent auto-fix cap all return before a
   * prompt is built. Never carries the bundle itself.
   */
  graftContext?: GraftContextResult;
  /**
   * What this run's CodeGraph step produced (Issue #2160, part of #2145).
   *
   * Present on every **successful** outcome reached after the index step —
   * `off` on a host whose switch is down, `unsupported` on a Gemini-routed
   * run, and `ok` or `failed` otherwise, carrying `queries` summed across the
   * fix attempt and the post-quality retry. A run that returns an error has no
   * result object to carry it; the one status line is logged either way, which
   * is where the trial reads a failed run's figure from.
   */
  codegraphContext?: CodegraphContextResult;
  /**
   * What this run's RTK output filter did (Issue #2384, part of #2328).
   *
   * Present on every **successful** outcome reached after the preparation,
   * for the same reason as {@link codegraphContext}. `savedTokens` covers the
   * fix attempt and the post-quality retry together: both are measured from
   * the one baseline the preparation took.
   */
  rtkOutput?: RtkOutputResult;
}

/** Dependencies specific to the CI fix processor. */
export interface CiProcessorDeps {
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Worker deps for cross-cutting concerns. */
  deps: WorkerDeps;
  /** Working directory — the target repo checkout. */
  workDir?: string;
  /**
   * The `WORK_DIR` root where heartbeat, marker and milestone state files
   * live — never a clone (Issue #1662).
   *
   * Kept separate from {@link CiProcessorDeps.workDir}, which is the clone
   * every git and agent `cwd` uses. It cannot be derived from the clone's
   * parent: a lane worktree sits at `<workRoot>/worktrees/<lane>/<repo>`, so
   * `dirname` names the lane, not the root.
   */
  workRoot: string;
  /**
   * The `token_economizer` block for this host (Issue #4956). Absent, the CI-fix
   * agent is spawned with no plugin, as every host was before. Set by the
   * production callers from `config.tokenEconomizer`.
   */
  tokenEconomizer?: TokenEconomizerConfig;
  /**
   * Directory the base-refresh decision counters are persisted to
   * (`base_refresh_counters.json`): the production callers pass `WORK_DIR`.
   * Unset (as in tests), a publication-time decision is counted in memory only,
   * so no test writes into a shared directory (PR #5059 review).
   */
  baseRefreshCounterDir?: string;
  /** Quality instructions for the prompt. */
  qualityInstructions?: string;
  /** Custom repo-specific instructions. */
  customInstructions?: string;
  /**
   * Whether to index the checkout with CodeGraph and offer the agent that
   * index (Issue #2160, part of #2145, default: false).
   *
   * Threaded from `config.codegraphContext.enabled` by the production wiring.
   * Off, the run spawns nothing and its prompt and MCP configuration are
   * byte-identical to a run from before the trial existed.
   */
  codegraphContextEnabled?: boolean;
  /**
   * Whether to condense the run's Bash output with RTK (Issue #2384, part of
   * #2328, default: false).
   *
   * Threaded from `config.rtkOutput.enabled` by the same production wiring
   * site that supplies {@link codegraphContextEnabled}. Off, the run spawns
   * nothing and its argv and prompt are byte-identical to a run from before
   * the trial existed.
   */
  rtkOutputEnabled?: boolean;
  /** Claude timeout in seconds. */
  claudeTimeout?: number;
  /**
   * Silence watchdog: kill Claude if stdout has been idle for this many
   * seconds (Issue #1825). Distinct from the hard `claudeTimeout`.
   */
  claudeNoOutputTimeout?: number;
  /** Maximum rate limit retries. */
  maxRateLimitRetries?: number;
  /** Maximum CI fix retries before giving up (default: 3). */
  maxCiRetries?: number;
  /**
   * Maximum auto-fix attempts per stable failure signature before the
   * worker abandons the PR and redoes its issue (Issues #3582, #4304,
   * default: 3).
   * Distinct from `maxCiRetries`, which keys on the check-run id and so
   * resets on every push.
   */
  maxAutoFixAttempts?: number;
  /**
   * Abandon-and-restart override (tests); defaults to
   * {@link abandonAndRestart}. Run when the auto-fix cap binds (Issue #4304).
   */
  abandonPr?: (
    request: AbandonRestartRequest,
    deps: AbandonRestartDeps,
  ) => Promise<AbandonRestartOutcome>;
  /** Clock for deterministic dependency eligibility checks. */
  now?: () => number;
  /**
   * State directory for CI retry tracking. Defaults to
   * {@link resolveCiCheckStateDir} — an absolute path inside the work
   * directory, never relative to the process cwd (Issue #552).
   *
   * It holds the **check-run retry counter only**. The auto-fix attempt
   * tally moved onto the pull request in Issue #1879, so nothing here is
   * read or written for the cap.
   */
  stateDir?: string;
  /**
   * Logins whose CI-fix markers on the pull request count as the fleet's
   * own record (Issue #1879) — this host's `github_user` plus the sibling
   * `fleet_pr_authors` / `service_accounts` the scans already resolve.
   *
   * A marker is a claim about what the fleet did and only a comment's
   * *author* is authenticated, so a login outside this set is ignored.
   * Left empty the tally cannot be attributed at all: the cap does not
   * bind and the shortfall is logged as an error rather than passing for a
   * fresh budget.
   */
  fleetLogins?: readonly string[];
  /** Claude model override. */
  claudeModel?: string;
  /** Function to run gh commands (injectable for testing). */
  ghCommandFn?: (args: string[]) => Promise<string>;
  /**
   * Unique worker identity used for the cross-host PR lock (Issue #3754).
   * When unset the lock is skipped and a warning is logged — two hosts can
   * then fix the same PR concurrently, so production always sets it.
   */
  workerId?: string;
  /** Injectable lock acquisition (Issue #3754). Defaults to {@link acquireBranchUpdateLock}. */
  acquireLockFn?: typeof acquireBranchUpdateLock;
  /** Injectable lock release (Issue #3754). Defaults to {@link releaseBranchUpdateLock}. */
  releaseLockFn?: typeof releaseBranchUpdateLock;
  /** Injectable renewal scheduler (Issue #3754). Defaults to {@link startBranchUpdateLockRenewal}. */
  startLockRenewalFn?: typeof startBranchUpdateLockRenewal;
  /** Lock renewal interval override in milliseconds (Issue #3754, tests). */
  lockRenewalIntervalMs?: number;
  /**
   * Repo-specific config: the quality gate's Docker image, `quality_command`
   * and `skip_quality_check` (Issue #1456).
   */
  repoConfigs?: Record<string, RepoConfig>;
  /** Function to run the quality gate (injectable for testing — Issue #1456). */
  qualityGateFn?: (params: QualityGateParams) => Promise<QualityGateRunResult>;
  /**
   * Override the remote push verification (Issue #579). Injected by tests so
   * the "a failed push produces no success claim" regression can be exercised
   * without a repository; production leaves it undefined.
   */
  verifyPushFn?: (
    branchName: string,
    options?: { cwd?: string },
  ) => Promise<PushVerification>;
  /**
   * Injectable PR failure action dispatcher (Issue #1893). Defaults to
   * {@link runPrFailureActions}. Tests inject a fake so no provider makes
   * a real HTTP call.
   */
  prFailureActionsFn?: typeof runPrFailureActions;
  /**
   * Injectable fetch passed through to the PR failure action dispatcher
   * (Issue #1893). Defaults to `globalThis.fetch` inside the dispatcher.
   */
  prFailureActionsFetchFn?: FetchFn;
  /**
   * Injectable built-in GitHub Actions log provider (Issue #3580).
   * Defaults to {@link fetchGithubActionsLogExcerpt}. Tests inject a
   * fake so no live GitHub API call is made.
   */
  actionsLogFn?: typeof fetchGithubActionsLogExcerpt;
  /**
   * Prompts directory the CI-fix template is read from (Issue #1024).
   *
   * Left unset in production, where `getPromptsDir()` resolves it from the
   * launcher's environment. A test names its own checkout's `prompts/` here
   * instead of deleting `PROMPTS_DIR`/`VIBE_BASE_DIR` from the process every
   * other parallel worker shares.
   */
  promptsDir?: string;
  /**
   * Whether this host collects a Graft repo-context bundle (Issue #2103,
   * part of #2060, default: false).
   *
   * Threaded from `config.graftContext.enabled` by the dispatchers, which
   * read it through `isGraftContextEnabled()`. Off, the collector returns
   * `off` without spawning anything, so a host that never opted in behaves
   * exactly as it does today.
   */
  graftContextEnabled?: boolean;
  /**
   * Collect the Graft repo-context bundle (Issue #2103). Optional —
   * {@link collectGraftContext} is used when omitted, and it spawns nothing
   * while the host switch is off.
   */
  collectGraftContext?: GraftContextCollector;
  /**
   * Override the PR body refresh after a successful push (Issue #3089).
   * Injected by tests; production leaves it undefined and gets
   * {@link syncPrBodyFromSummary}.
   */
  syncPrBodyFn?: typeof syncPrBodyFromSummary;
  /**
   * Configured worker name, used in the refreshed PR body's footer
   * (Issue #3089). Omitted → empty string.
   */
  workerName?: string;
  /**
   * The run's resolved worker GitHub login, used as the refreshed PR body's
   * footer fallback (Issue #3089). Omitted → falls back to `GITHUB_USER`.
   */
  githubUser?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Default hard timeout for the CI fix phase (Issue #1824).
 * Re-exported from OPERATIONAL_DEFAULTS so there is one source of truth.
 */
const DEFAULT_CLAUDE_TIMEOUT = OPERATIONAL_DEFAULTS.ciFixTimeout;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
/** Default silence watchdog (Issue #1825) — mirrors OPERATIONAL_DEFAULTS.claudeNoOutputTimeout. */
const DEFAULT_CLAUDE_NO_OUTPUT_TIMEOUT =
  OPERATIONAL_DEFAULTS.claudeNoOutputTimeout;
const DEFAULT_MAX_CI_RETRIES = 3;

// Issue #580 introduced the resolver here; Issue #552 moved it into its own
// module so `pr_maintenance` can share it without importing this one. Both
// names stay exported from here for the callers that already import them.
export {
  CI_CHECK_STATE_DIR_NAME,
  resolveCiCheckStateDir,
} from "./ci_check_state_dir.ts";

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Maximum number of CI annotations rendered into the fix prompt (Issue #3648).
 *
 * Annotation text is CI-controlled and unbounded — a single failing check can
 * emit thousands of them. Its sibling excerpt paths already cap themselves
 * (`MAX_PR_FAILURE_ACTION_EXCERPT_BYTES` at 16 KiB, `DEFAULT_MAX_LOG_BYTES` at
 * 64 KiB); this closes the same gap for annotations.
 */
export const MAX_CI_ANNOTATIONS = 50;

/** Maximum total bytes of rendered annotation lines (Issue #3648). */
export const MAX_CI_ANNOTATION_BYTES = 16 * 1024;

/**
 * Format CI failure annotations with a CI-specific prefix.
 *
 * Bounded by both {@link MAX_CI_ANNOTATIONS} and
 * {@link MAX_CI_ANNOTATION_BYTES}; anything dropped is reported explicitly so
 * a truncated list never reads as the complete set (Issue #3648).
 *
 * @param annotations - Parsed annotation objects
 * @returns Formatted CI failure details string
 */
export function formatCiAnnotations(annotations: CheckAnnotation[]): string {
  if (annotations.length === 0) {
    return "No specific annotations were available. Please check the CI logs and run the failing check locally to identify the issue.";
  }

  const encoder = new TextEncoder();
  let details = "The following CI failure details were detected:\n\n";
  let usedBytes = 0;
  let rendered = 0;

  for (const annotation of annotations.slice(0, MAX_CI_ANNOTATIONS)) {
    const line =
      `- **${annotation.path}:${annotation.start_line}**: ${annotation.message}\n`;
    const lineBytes = encoder.encode(line).length;
    if (usedBytes + lineBytes > MAX_CI_ANNOTATION_BYTES) break;
    details += line;
    usedBytes += lineBytes;
    rendered++;
  }

  // A single oversized annotation must still yield something actionable —
  // render its head rather than an empty list.
  const first = annotations[0];
  if (rendered === 0 && first !== undefined) {
    const head = `- **${first.path}:${first.start_line}**: ${first.message}`
      .slice(0, MAX_CI_ANNOTATION_BYTES);
    details += `${head}…\n`;
    rendered = 1;
  }

  const omitted = annotations.length - rendered;
  if (omitted > 0) {
    details +=
      `\n_${omitted} further annotation(s) omitted (cap: ${MAX_CI_ANNOTATIONS} annotations / ${MAX_CI_ANNOTATION_BYTES} bytes). Run the failing check locally to see the full list._\n`;
  }
  return details;
}

/**
 * Collect the Graft repo-context bundle for one CI-fix run (Issue #2103).
 *
 * The query is the PR title plus the failing-check text the processor already
 * resolved — the check name, its annotations, and the CI log excerpt when one
 * was fetched. The title costs one `gh pr view`, so it is read **only** on an
 * enabled host; a host with the switch off makes no extra API call and the
 * collector short-circuits to `off` without spawning anything. A title that
 * cannot be read is warned about and dropped, because a degraded query beats
 * no bundle at all.
 *
 * @param input - The CI fix input, for the repo, PR number and check name
 * @param processorDeps - Processor dependencies (switch, seams, logger)
 * @param failure - The failing-check text already assembled for the prompt
 * @returns The collection outcome — never throws
 */
async function collectGraftForCiFix(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  failure: { annotationDetails: string; logExcerpt?: string },
): Promise<GraftContextResult> {
  const { repo, prNumber, checkName } = input;
  const { logger, deps } = processorDeps;
  const enabled = processorDeps.graftContextEnabled ?? false;
  const collect = processorDeps.collectGraftContext ?? collectGraftContext;

  const repoDir = processorDeps.workDir;
  if (enabled && (repoDir === undefined || repoDir.length === 0)) {
    // An enabled host with no checkout to graph is a fault, not an "off" run:
    // reporting it as `off` would hide it among the hosts that never opted in.
    logger.warn(
      "[GRAFT_UNAVAILABLE] no checkout directory supplied to the CI fix processor",
      { repo, prNumber, checkName },
    );
    return { status: "failed", enabled: true };
  }

  const prTitle = enabled
    ? await prTitleForGraftQuery({
      repo,
      prNumber,
      gh: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      logger,
    })
    : undefined;

  const failureText = [
    checkName,
    failure.annotationDetails,
    failure.logExcerpt,
  ].filter((part): part is string => part !== undefined && part.trim() !== "")
    .join("\n\n");

  return await collect({
    // `workDir` already is the checkout, with the PR head branch on it
    // (Issue #1673) — never `${workDir}/${repo}`. Only the disabled path can
    // reach here without one, and it short-circuits before reading it.
    repoDir: repoDir ?? "",
    query: graftQueryForPr(prTitle, failureText),
    enabled,
    logger,
  });
}

// ---------------------------------------------------------------------------
// Main processor
// ---------------------------------------------------------------------------

/**
 * Text carrying the failing check's name, made safe to interpolate into a
 * body the fleet account authors (Issue #2260).
 *
 * On a `pull_request`-triggered workflow the job name is derived from the head
 * ref, so a fork chooses it. Every comment this module posts is authored by the
 * fleet account, and the fleet-wide CI-fix record (Issue #1879) is gated on the
 * *comment's* author rather than on where inside the body a marker came from —
 * so a check name carrying `<!-- vibe-ci-fix-attempt … -->` would be read back
 * as the fleet's own claim, exactly as a forged marker in the agent's message
 * would have been before Issue #2236.
 *
 * Neutralised by construction, never by marker name: the shared
 * {@link neutraliseAgentMarkers} helper defuses every HTML-comment delimiter,
 * so a marker added years from now is covered too. The name stays visible in
 * the comment — defused, not deleted — and the attempt is logged rather than
 * swallowed.
 *
 * The check name the worker's own marker carries is **not** taken from here:
 * `buildCiFixAttemptMarker` sanitises it for an attribute value itself.
 *
 * @param text - The raw name, or prose carrying it.
 * @param logger - Logger the neutralisation is reported through.
 * @returns The text with every comment delimiter made inert.
 */
function inertCheckName(text: string, logger: Logger): string {
  const result = neutraliseAgentMarkers(text);
  if (result.neutralised > 0) {
    logger.security(
      "CHECK_NAME_MARKER_NEUTRALISED",
      `Neutralised ${result.neutralised} HTML-comment delimiter(s) carried by ` +
        `the failing check's name, so it cannot forge a fleet marker in a ` +
        `comment body (names seen: ${result.names.join(", ") || "none"})`,
    );
  }
  return result.text;
}

/**
 * Process a CI check failure on a PR, holding the cross-host PR lock
 * (Issue #3754).
 *
 * The lock is **PR-level, not per-check**: two hosts picking different
 * failing checks on the same branch would still push to that branch
 * concurrently, so the whole PR is claimed for the duration of a fix.
 * It is the same `BRANCH_UPDATE_LOCK` used by the PR branch-update path,
 * so a CI fix and a branch rebase can never run against one branch at once.
 *
 * A loser returns early before any heartbeat, Claude run or push, and backs
 * off so the next scan can retry. The lock is released on every exit path —
 * success, failure and throw — and a crashed holder is freed by the TTL via
 * `cleanStaleBranchUpdateLocks`.
 *
 * @param input - CI fix input data
 * @param processorDeps - Processor dependencies
 * @returns Result containing the processing outcome
 */
export async function processCiFailure(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
): Promise<Result<CiFixResult>> {
  const { repo, prNumber, checkName } = input;
  const { logger, deps, workerId } = processorDeps;
  const ghFn = processorDeps.ghCommandFn ?? deps.github.runGhCommand;

  // Issue #1774: the PR was selected from a listing up to 10 minutes old, and
  // the very next step posts the lock comment. Re-read the live state first,
  // so a PR closed since the listing costs one `pr view` rather than a lock, a
  // comment, an agent run and a push. An unreadable state skips this cycle —
  // no retry is recorded and no attempt is charged, so the next scan retries.
  const liveState = await guardPrStillOpen({
    repo,
    prNumber,
    pass: "CI fix",
    gh: ghFn,
    logger,
  });
  if (!liveState.open) {
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: 0,
        retryCount: 0,
        summary: `PR #${prNumber} (${checkName}) — ${
          prLiveSkipReason(liveState)
        }`,
      },
    };
  }

  // Filled once the run reaches the collection (Issue #2103); a lost lock, an
  // exhausted retry budget or an escalation returns before a prompt is built
  // and leaves it unset.
  const graftSlot: GraftContextSlot = {};

  if (workerId === undefined || workerId.length === 0) {
    logger.warn(
      "pr_ci_lock=skipped reason=no-worker-id — CI fix is running unguarded",
      { repo, prNumber, checkName },
    );
    return withGraftContext(
      await _processCiFailureLocked(
        input,
        processorDeps,
        graftSlot,
      ),
      graftSlot,
    );
  }

  // Visible line under the hidden marker — a marker-only body renders as a
  // blank PR comment (Issue #1659). The check name is fork-chosen, so it is
  // defused before it reaches this fleet-authored body (Issue #2260).
  const lockNote =
    `Locked PR #${prNumber} for a CI fix (\`${
      inertCheckName(checkName, logger)
    }\`) by worker ` +
    `\`${workerId}\` — Issue #3754.`;

  const acquireLock = processorDeps.acquireLockFn ?? acquireBranchUpdateLock;
  const lockResult = await acquireLock({
    repo,
    prNumber,
    workerId,
    ghCommandFn: ghFn,
    note: lockNote,
  });

  if (!lockResult.ok || !lockResult.value.acquired) {
    const winner = lockResult.ok
      ? lockResult.value.winnerId ?? "unknown"
      : "unknown";
    logger.info(`pr_ci_lock=lost winner=${winner}`, {
      repo,
      prNumber,
      checkName,
      ...(lockResult.ok ? {} : { error: lockResult.error.message }),
    });
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: 0,
        retryCount: 0,
        summary:
          `PR locked by \`${winner}\` — skipped the CI fix for PR #${prNumber} (${checkName})`,
      },
    };
  }

  const lockCommentId = lockResult.value.lockCommentId;
  logger.info(`pr_ci_lock=held worker=${workerId}`, {
    repo,
    prNumber,
    checkName,
    lockCommentId,
  });

  // A CI fix can run for `ciFixTimeout` (30 min by default), far longer
  // than the 5-minute lock TTL, so the lock is refreshed while we work.
  let renewal: BranchLockRenewalHandle | undefined;
  if (lockCommentId !== undefined) {
    const startRenewal = processorDeps.startLockRenewalFn ??
      startBranchUpdateLockRenewal;
    renewal = startRenewal({
      repo,
      lockCommentId,
      workerId,
      ghCommandFn: ghFn,
      note: lockNote,
      ...(processorDeps.lockRenewalIntervalMs !== undefined
        ? { intervalMs: processorDeps.lockRenewalIntervalMs }
        : {}),
      onError: (message: string) =>
        logger.error(`pr_ci_lock=renew-failed ${message}`, { repo, prNumber }),
    });
  }

  try {
    return withGraftContext(
      await _processCiFailureLocked(
        input,
        processorDeps,
        graftSlot,
      ),
      graftSlot,
    );
  } finally {
    renewal?.stop();
    if (lockCommentId !== undefined) {
      const release = processorDeps.releaseLockFn ?? releaseBranchUpdateLock;
      await release({ repo, prNumber, lockCommentId, ghCommandFn: ghFn });
    }
  }
}

/**
 * CI fix work performed while the PR lock is held (Issue #3754).
 *
 * Everything from the retry-count check onwards lives here so the caller
 * can wrap it in acquire/release without duplicating the early returns.
 *
 * @param input - CI fix input data
 * @param processorDeps - Processor dependencies
 * @param graftSlot - Filled once the run reaches the graft collection
 * @returns Result containing the processing outcome
 */
async function _processCiFailureLocked(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  graftSlot: GraftContextSlot,
): Promise<Result<CiFixResult>> {
  const { repo, prNumber, checkRunId, checkName } = input;
  const {
    logger,
    deps,
    maxCiRetries = DEFAULT_MAX_CI_RETRIES,
    // Issue #552: absolute, inside the writable work directory — never
    // relative to a cwd that is read-only in container mode.
    stateDir = resolveCiCheckStateDir(),
    ghCommandFn,
  } = processorDeps;

  const ghFn = ghCommandFn ?? deps.github.runGhCommand;

  logger.info("Processing CI failure", {
    repo,
    prNumber,
    checkName,
    checkRunId,
  });

  // Check retry count before proceeding
  const currentRetries = await getCiCheckRetryCount(stateDir, repo, checkRunId);
  // Startup suites have no replacement job id after a rerun. Let them reach
  // the fleet-wide marker cap below, even when their local job budget is spent.
  // Issue #4424: so does a merge-queue removal. Nothing is re-run for it, so no
  // fresh id with a fresh budget ever follows; stopping here would strand the
  // PR unarmed. Each pass leaves an attempt marker and the cap abandons it.
  if (
    currentRetries >= maxCiRetries && parseCheckSuiteId(checkRunId) === null &&
    !isMergeQueueCheckId(checkRunId)
  ) {
    logger.warn("CI check has exceeded max retries", {
      repo,
      prNumber,
      checkName,
      retries: currentRetries,
      maxRetries: maxCiRetries,
    });

    // Issue #4304: no "manual intervention is required" comment. The worker
    // attempts the rerun; GitHub's permanent refusal is remembered so a
    // fresh check run or another attempt can still reach the lane. The
    // fleet-wide auto-fix cap bounds the repair loop.
    const rerunMarkerState = await readPrCiFixMarkers({
      repo,
      prNumber,
      getComments: (targetRepo, targetNumber) =>
        deps.github.createClient(logger).getIssueComments(
          targetRepo,
          targetNumber,
        ),
      fleetLogins: processorDeps.fleetLogins ?? [],
      logger,
    });
    if (!rerunMarkerState.capEnforced) {
      logger.error(
        `Cannot re-run exhausted CI check ${repo}#${prNumber} — permanent ` +
          `rerun-refusal state cannot be evaluated (Issue #4497)`,
        { repo, prNumber, checkRunId },
      );
    } else {
      const exhaustedRerun = await rerunFailedJobsOfCheck({
        repo,
        prNumber,
        checkId: checkRunId,
        fleetMarkers: rerunMarkerState.markers,
        ghCommandFn: ghFn,
        logger,
      });
      if (
        exhaustedRerun.outcome === "permanent-refusal" ||
        exhaustedRerun.outcome === "already-refused"
      ) {
        // Issue #4497: a refused run never yields new CI, so ask for fresh CI
        // with one guarded empty commit (deduplicated per repo and head).
        let headSha: string | undefined;
        try {
          headSha = (await ghFn([
            "api",
            `repos/${repo}/pulls/${prNumber}`,
            "--jq",
            ".head.sha",
          ])).trim();
        } catch (error) {
          logger.error(
            `Could not read the head of ${repo}#${prNumber} for the ` +
              `fresh-CI fallback: ${
                error instanceof Error ? error.message : String(error)
              } (Issue #4497)`,
            { repo, prNumber, checkRunId },
          );
        }
        await requestFreshCiAfterRerunRefusal({
          repo,
          prNumber,
          branchName: input.branchName,
          headSha,
          fleetMarkers: rerunMarkerState.markers,
          ghCommandFn: ghFn,
          logger,
        });
      }
    }

    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: 0,
        retryCount: currentRetries,
        summary:
          `CI check '${checkName}' exceeded max retries (${currentRetries}/${maxCiRetries})`,
      },
    };
  }

  // The attempt this run will be. It is *recorded* only once the PR branch is
  // checked out (Issue #1677, in `_processCiWithHeartbeat`): a checkout the
  // clone refused — the branch held by another lane's worktree, or gone from
  // origin — is not an attempt at the fix, and counting it burnt all three
  // retries on NEAT-AI-Ockham#184 without the agent ever running.
  const newRetryCount = currentRetries + 1;

  // Issue #1679/#2907: a head under a ruleset that refuses direct pushes can
  // never receive this pass's commits directly. Rather than standing down
  // forever, the fix is pushed to a `milestone-fix/**` side branch and
  // delivered into the gated branch via a pull request (mirroring the
  // milestone-sync precedent, Issue #589). Only one such fix PR is kept open
  // per milestone PR at a time, so a gated head with one already in flight
  // stands down without spending a retry — checked before the heartbeat, the
  // claim comment and `recordCiCheckRetry`.
  const gateAssessment = await assessGatedHead(repo, input.branchName, ghFn);
  let fixBranch: string | undefined;
  if (gateAssessment.gated) {
    const openFixPr = await findOpenMilestoneFixPr(
      repo,
      input.branchName,
      prNumber,
      {
        gh: ghFn,
        ...(processorDeps.fleetLogins
          ? { fleetAuthors: processorDeps.fleetLogins }
          : {}),
      },
    );
    if (!openFixPr.ok) {
      logger.error(
        "Could not check for an open milestone-fix pull request — standing " +
          "down rather than risking a duplicate (Issue #2907)",
        {
          repo,
          prNumber,
          branchName: input.branchName,
          error: openFixPr.error.message,
        },
      );
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          annotationCount: 0,
          retryCount: currentRetries,
          summary:
            `Could not check for an open milestone-fix PR for '${input.branchName}': ${openFixPr.error.message}`,
        },
      };
    }
    if (openFixPr.value !== null) {
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          annotationCount: 0,
          retryCount: currentRetries,
          summary:
            `fix PR #${openFixPr.value.number} already in flight for '${input.branchName}' (no retry spent)`,
        },
      };
    }
    // The discriminator includes `checkRunId` (PR #2909 review): the retry
    // count alone restarts at 1 for every new check run, so a fix PR closed
    // unmerged (a human rejecting a bad fix) left `origin/…-ci-1` in place —
    // the next check run's `checkout -B` on that same name diverges from it,
    // the plain push is rejected, and `recoverFromPushRejection`'s merge-based
    // recovery (deliberately never forced, Issue #2808) resurrects the
    // rejected commits into a fresh, auto-merge-armed fix PR. Folding the
    // check run id in makes every attempt's branch name unique *per host* —
    // `newRetryCount` is a per-host counter, so a second fleet host working
    // the same still-failing check run can still compute this exact name.
    // The checkout site below closes that gap by deleting any stale remote
    // branch under this name before it can be diverged from.
    fixBranch = milestoneFixBranchFor(
      input.branchName,
      prNumber,
      `ci-${checkRunId}-${newRetryCount}`,
    );
  }

  // Start periodic heartbeat to prevent false crash detection (Issue #1204).
  // The initial record is awaited (Issue #1888); on failure return early so
  // the next worker iteration can re-attempt the CI fix.
  const heartbeatStart = await startHeartbeat({
    repo,
    issueNumber: prNumber,
    // A PR, not an issue (Issue #391) — see pr_merge_conflict_processor.
    kind: "pr",
    // Issue #1662: the work root, never the clone — `.heartbeat_*` and
    // `.heartbeat-marker_*` written into the clone dirty its tree and stay
    // invisible to stuck recovery and the prune liveness check, which both
    // read the root. `stopHeartbeat` reuses these options, so the final
    // `clearHeartbeat` follows.
    workDir: processorDeps.workRoot,
    recordFn: deps.crashHandling.recordHeartbeat,
    clearFn: deps.crashHandling.clearHeartbeat,
  });
  if (!heartbeatStart.ok) {
    return {
      ok: false,
      error: new Error(
        `Failed to start heartbeat for PR ${repo}#${prNumber}: ${heartbeatStart.error.message}`,
      ),
    };
  }
  const heartbeatHandle: HeartbeatHandle = heartbeatStart.value;

  // Issue #3753: make the claim visible inside the heartbeat comment itself.
  // `recordCiMilestone` defuses the fork-chosen check name this text carries
  // before it reaches that fleet-authored comment (Issue #2260).
  await recordCiMilestone(
    processorDeps,
    input,
    `Claimed PR #${prNumber} (CI check \`${checkName}\` failing)`,
  );

  // The body returns from a dozen places; the CodeGraph outcome is attached
  // here instead, so every successful one carries it (Issue #2160).
  // The RTK outcome rides the same carrier (Issue #2384).
  const carrier: CiRunCarrier = { lifecycleAttempt: currentRetries + 1 };
  try {
    const result = await _processCiWithHeartbeat(
      input,
      processorDeps,
      newRetryCount,
      graftSlot,
      carrier,
      fixBranch,
    );
    await recordCiMilestone(
      processorDeps,
      input,
      result.ok
        ? `Released — ${result.value.summary}`
        : `Released — gave up: ${result.error.message}`,
    );
    return result.ok && (carrier.codegraphContext || carrier.rtkOutput)
      ? {
        ok: true,
        value: {
          ...result.value,
          ...(carrier.codegraphContext
            ? { codegraphContext: carrier.codegraphContext }
            : {}),
          ...(carrier.rtkOutput ? { rtkOutput: carrier.rtkOutput } : {}),
        },
      }
      : result;
  } finally {
    await stopHeartbeat(heartbeatHandle);
    await recordCiFixTierRun(input, processorDeps, carrier);
    await postCiFixRunStats(input, processorDeps, carrier, graftSlot);
  }
}

/** Push one authorised empty commit when GitHub permanently refuses a rerun. */
async function pushFreshCiAfterRerunRefusal(opts: {
  input: CiFixInput;
  processorDeps: CiProcessorDeps;
  markers: PrCiFixMarkerState["markers"];
  headSha: string | undefined;
  gated: boolean;
}): Promise<void> {
  const { input, processorDeps, markers, headSha, gated } = opts;
  const { deps, logger } = processorDeps;
  const { repo, prNumber, branchName } = input;
  if (gated || processorDeps.workDir === undefined) {
    logger.error(
      `Fresh-CI fallback for ${repo}#${prNumber} is not authorised on ` +
        `this checkout (gated head or missing worktree) (Issue #4497)`,
      { repo, prNumber, branchName, gated },
    );
    return;
  }
  if (headSha === undefined || !/^[0-9a-f]{40}$/i.test(headSha)) {
    logger.error(
      `Fresh-CI fallback for ${repo}#${prNumber} has no verified starting ` +
        `head (Issue #4497)`,
      { repo, prNumber, branchName },
    );
    return;
  }
  if (!markers.fleetResolved) {
    logger.error(
      `Fresh-CI fallback for ${repo}#${prNumber} cannot be deduplicated ` +
        `because the fleet marker state is unresolved (Issue #4497)`,
      { repo, prNumber, branchName, headSha },
    );
    return;
  }
  if (isCiRerunFallbackRecordedAt(markers, repo, headSha)) {
    logger.info(
      `Fresh-CI fallback for ${repo}#${prNumber} was already attempted ` +
        `on ${headSha}; skipping a duplicate push (Issue #4497)`,
      { repo, prNumber, branchName, headSha },
    );
    return;
  }

  const currentHead = await deps.git.captureBranchHead(branchName, {
    cwd: processorDeps.workDir,
  });
  if (!currentHead.ok || currentHead.value !== headSha) {
    logger.error(
      `Fresh-CI fallback for ${repo}#${prNumber} stood down because ` +
        `branch ${branchName} moved since the CI-fix checkout`,
      {
        repo,
        prNumber,
        branchName,
        expectedHead: headSha,
        actualHead: currentHead.ok ? currentHead.value : undefined,
        error: currentHead.ok ? undefined : currentHead.error.message,
      },
    );
    return;
  }

  // Record before pushing: a rejected push is still one attempt for this head.
  const marker = buildCiRerunFallbackMarker({ repo, head: headSha });
  const markerPost = await postPrComment(
    repo,
    prNumber,
    marker,
    processorDeps.ghCommandFn ?? deps.github.runGhCommand,
  );
  if (!markerPost.ok) {
    logger.error(
      `Could not persist the fresh-CI fallback marker for ${repo}#${prNumber}: ` +
        `${markerPost.error.message} — no empty commit was pushed (Issue #4497)`,
      { repo, prNumber, branchName, headSha },
    );
    return;
  }

  const nudge = await nudgeCi({
    repo,
    prNumber,
    headBranch: branchName,
    headSha,
    status: "none",
    ghCommandFn: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
    gitCommandFn: async (args) => {
      const result = await deps.git.runGitCommand(args, {
        cwd: processorDeps.workDir,
      });
      if (!result.ok) throw result.error;
      return result.value.stdout;
    },
  });
  if (!nudge.ok) {
    logger.error(
      `Fresh-CI fallback failed for ${repo}#${prNumber}: ${nudge.error.message}`,
      { repo, prNumber, branchName, headSha, error: nudge.error.message },
    );
    return;
  }
  const verify = await (processorDeps.verifyPushFn ?? verifyPushLanded)(
    branchName,
    { cwd: processorDeps.workDir },
  );
  if (!verify.landed) {
    logger.error(
      `Fresh-CI fallback push could not be verified for ${repo}#${prNumber}: ${verify.reason}`,
      { repo, prNumber, branchName, headSha, error: verify.reason },
    );
    return;
  }
  logger.info(
    `Pushed an empty commit to ${repo}@${branchName} after workflow run ` +
      `refusal; ${nudge.value.description} (Issue #4497)`,
    { repo, prNumber, branchName, headSha },
  );
}

/**
 * Post this round's run-stats comment on the PR, so what a CI fix cost is
 * readable on GitHub beside the issue run's own figures. A round in which the
 * agent never ran spent nothing and posts nothing; one that pushed nothing
 * still posts. Never throws ({@link postPrRoundRunStats}).
 */
async function postCiFixRunStats(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  carrier: CiRunCarrier,
  graftSlot: GraftContextSlot,
): Promise<void> {
  if (!carrier.agentRan) return;
  const { deps, logger } = processorDeps;
  const fleet = processorDeps.fleetLogins ?? [];
  await postPrRoundRunStats({
    repo: input.repo,
    prNumber: input.prNumber,
    phase: "ci_fix",
    roundId: input.checkRunId,
    runStats: carrier.runStats ?? [],
    runGhCommand: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
    logger,
    // The fleet the attempt tally trusts also sums the PR total (Issue #1249,
    // finding 12); unresolved, the configured fleet is read instead.
    ...(fleet.length > 0 ? { authorOptions: { fleetAuthors: fleet } } : {}),
    ...(graftSlot.result ? { graft: graftSlot.result } : {}),
    ...(carrier.codegraphContext
      ? { codegraph: carrier.codegraphContext }
      : {}),
    ...(carrier.rtkOutput ? { rtk: carrier.rtkOutput } : {}),
  });
}

/**
 * Record this run in the fleet's per-tier CI-fix counters (Issue #3404).
 *
 * One run per `processCiFailure` in which the agent ran, priced from every
 * invocation (the main call and the post-quality retry). The tier is the one
 * the PR's body marker names; an unreadable body records nothing (the lookup
 * has already warned).
 */
async function recordCiFixTierRun(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  carrier: CiRunCarrier,
): Promise<void> {
  if (!carrier.agentRan) return;
  const { deps, logger } = processorDeps;
  try {
    await deps.infrastructure.recordPrFollowOn({
      workDir: processorDeps.workRoot,
      repo: input.repo,
      prNumber: input.prNumber,
      followOn: "ci_fix",
      cycle: String(input.checkRunId),
      attempt: carrier.lifecycleAttempt ?? 1,
      runStats: carrier.lifecycleStats ?? [],
    });
  } catch (error) {
    logger.error(
      `Lifecycle follow-on recording failed for ${input.repo}#${input.prNumber}: ${
        redactSecrets(error instanceof Error ? error.message : String(error))
      }`,
    );
  }
  const tier = await fetchPrSubAgentTier(
    input.repo,
    input.prNumber,
    processorDeps.ghCommandFn ?? deps.github.runGhCommand,
    logger,
  );
  if (tier === null) return;
  recordCiFixRun({
    tier,
    usd: estimatePhaseRunUsd(
      carrier.runStats ?? [],
      processorDeps.claudeModel ?? DEFAULT_CLAUDE_MODEL,
    ),
  });
}

/**
 * Append one line to the heartbeat progress log (Issue #3753).
 *
 * Best-effort by construction: the storage layer already swallows its own
 * failures, and a throw here is logged rather than allowed to abort the CI
 * fix it is merely describing.
 *
 * The progress log is rendered into the fleet-authored heartbeat comment, and
 * every milestone this module records names the failing check — directly or
 * through a run summary. Issue #2260: that name is fork-chosen, so the text is
 * defused here, at the one chokepoint every milestone passes through, rather
 * than at each caller.
 */
async function recordCiMilestone(
  processorDeps: CiProcessorDeps,
  input: CiFixInput,
  text: string,
): Promise<void> {
  try {
    await processorDeps.deps.crashHandling.recordMilestone(
      // Issue #1662: the milestone log sits beside the heartbeat, in the work
      // root — not in the clone.
      processorDeps.workRoot,
      input.repo,
      input.prNumber,
      inertCheckName(text, processorDeps.logger),
    );
  } catch (err) {
    processorDeps.logger.warn("Failed to record heartbeat milestone", {
      repo: input.repo,
      prNumber: input.prNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Is this check an aggregator whose needed job is also red on this head
 * (Issue #1878)?
 *
 * Re-runs the scan's decision against the **checked-out** branch, whose
 * `.github/workflows` is the head's own topology rather than the default
 * branch's. Returns `false` — diagnose normally — whenever the question
 * cannot be answered: no sibling list from the scan, no work directory,
 * or workflow YAML that will not read.
 */
async function _isDownstreamAggregator(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
): Promise<boolean> {
  const siblings = input.siblingFailedCheckNames;
  if (siblings === undefined || siblings.length === 0) return false;
  const workDir = processorDeps.workDir;
  if (workDir === undefined || workDir.length === 0) return false;

  try {
    const map = buildJobNeedsMap(await readWorkflowFiles(workDir));
    return isDownstreamOfRedJob(input.checkName, siblings, map);
  } catch (error: unknown) {
    processorDeps.logger.warn(
      "Could not read workflow YAML for aggregator detection",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return false;
  }
}

/** What the body hands back to every one of its successful return paths. */
interface CiRunCarrier {
  /** Every retry's usage, separate from the existing fleet counters (Issue #3720). */
  lifecycleStats?: (RunStats | undefined)[];
  /** Durable retry number for this check or review cycle (Issue #3720). */
  lifecycleAttempt?: number;
  codegraphContext?: CodegraphContextResult;
  /** Issue #2384: `record()` writes `savedTokens` into this same object. */
  rtkOutput?: RtkOutputResult;
  /**
   * Issue #3404: set once the coding agent is about to be invoked; a run that
   * exits earlier (PR closed, deferral, cap reached…) never sets it and so
   * records no fleet-telemetry run.
   */
  agentRan?: boolean;
  /** Issue #3404: the stats of every agent invocation this run made. */
  runStats?: (RunStats | undefined)[];
}

/**
 * Commit message for the CI processor's final-mile and push-recovery commits.
 * Carries no VibeCoder `#<n>` because it lands in the target repo, where a
 * bare number links to an unrelated issue (Issue #5045).
 */
export function buildCiFixCommitMessage(
  checkName: string,
  prNumber: number,
  attempt: "final-mile" | "push-recovery-retry",
): string {
  const tail = attempt === "final-mile"
    ? "Automated final-mile commit"
    : "Retry after push recovery";
  return `Fix CI failure: ${checkName}\n\n${tail} for PR #${prNumber}.`;
}

/**
 * Inner CI fix processing logic, separated to allow heartbeat
 * lifecycle management in the outer function (Issue #1204).
 */
async function _processCiWithHeartbeat(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  newRetryCount: number,
  graftSlot: GraftContextSlot,
  carrier: CiRunCarrier,
  /** Set only when the PR head is gated (Issue #2907) — the local branch the
   * fix is checked out and pushed to, delivered via `raiseMilestoneFixPr`. */
  fixBranch?: string,
): Promise<Result<CiFixResult>> {
  const { repo, prNumber, checkRunId, checkName, encodedAnnotations } = input;
  const {
    logger,
    deps,
    qualityInstructions,
    customInstructions,
    claudeTimeout = DEFAULT_CLAUDE_TIMEOUT,
    claudeNoOutputTimeout = DEFAULT_CLAUDE_NO_OUTPUT_TIMEOUT,
    maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
    maxCiRetries = DEFAULT_MAX_CI_RETRIES,
    maxAutoFixAttempts = DEFAULT_MAX_AUTO_FIX_ATTEMPTS,
    stateDir = resolveCiCheckStateDir(),
    codegraphContextEnabled = OPERATIONAL_DEFAULTS.codegraphContext.enabled,
    rtkOutputEnabled = OPERATIONAL_DEFAULTS.rtkOutput.enabled,
  } = processorDeps;

  // Issue #2260: `checkName` stays raw for the lookups that must match what
  // GitHub reported — the classifier, the failure signature, the base-branch
  // check read and the marker builder's own sanitiser. Prose the fleet
  // account posts uses this inert rendering instead, so a fork-chosen name
  // can neither open nor close a marker in a body the fleet authors.
  const safeCheckName = inertCheckName(checkName, logger);

  // Decode and format annotations
  const annotations = decodeAnnotations(encodedAnnotations);
  const annotationDetails = formatCiAnnotations(annotations);

  logger.info("Decoded CI annotations", {
    count: annotations.length,
    retryCount: newRetryCount,
  });

  // Checkout the PR branch before running Claude (Issue #1455).
  // Shell work_on_ci_failure did this; the Deno migration missed it, which
  // left milestone-branch PRs running on the wrong branch.
  const prepared = await preparePrBranch(input.branchName, {
    logger,
    git: deps.git,
    cwd: processorDeps.workDir,
  });
  if (!prepared.ok) {
    // Issue #4376: never run the agent on the wrong branch. A missing ref
    // means the PR merged/closed after it was listed — skip it. A branch
    // another worktree on this host still holds (Issue #1677) is contention:
    // the PR is not at fault and no retry is spent, so the pass tries again
    // next cycle with its budget intact.
    logger.warn(
      `CI fix skipped for PR #${prNumber}: PR branch '${input.branchName}' ${
        prepared.reason === "branch_missing"
          ? "no longer exists on origin (merged or closed?)"
          : prepared.reason === "branch_held"
          ? "is checked out in another worktree on this host — not the PR's " +
            "fault, retried next cycle without spending a retry (Issue #1677)"
          : "could not be checked out"
      } — ${prepared.detail}`,
    );
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: 0,
        retryCount: newRetryCount - 1,
        summary:
          `PR branch '${input.branchName}' unavailable (${prepared.reason})`,
      },
    };
  }

  // Issue #2907: the PR head is gated — check out the milestone-fix side
  // branch instead of committing on the (unpushable) PR head directly.
  // Checked *before* `recordCiCheckRetry` (PR #2909 review): the branch name
  // is deterministic per attempt (`milestone-fix/<leaf>/pr-N-ci-<n>`), and
  // lane worktrees share one clone's branches (Issue #1677), so a lane still
  // parked on this exact name from an earlier run is contention, not a fix
  // failure — it must not burn a retry either. This mirrors the
  // `branch_held` repair `preparePrBranch` makes for the PR branch itself,
  // reusing the same lane-worktree detach logic. A checkout failure that is
  // not contention is still fail-loud: the working tree is left on whatever
  // branch it was on, so the agent must not run.
  if (fixBranch !== undefined) {
    // PR #2909 review: `newRetryCount` comes from a per-host file
    // (`getCiCheckRetryCount`, `.ci_check_state` under each host's own work
    // directory), so a second fleet host working this same still-failing
    // check run computes the identical discriminator and therefore the
    // identical fix-branch name. `findOpenMilestoneFixPr` above only proved
    // no PR is currently open under this *prefix* — it says nothing about
    // whether this exact name still exists on origin from an earlier
    // attempt whose fix PR a human closed unmerged. Left in place, a plain
    // `checkout -B` here would diverge from that stale history, the
    // subsequent push would be rejected, and the ordinary push-rejection
    // recovery merges rejected commits straight back into a fresh
    // auto-merge-armed PR — unattended. Since no open PR uses this name
    // (checked above), any remote branch under it is abandoned and safe to
    // delete before it can be diverged from.
    assertSafeGitRef(fixBranch, "milestone-fix branch");
    const staleRemote = await deps.git.runGitCommand(
      [
        "ls-remote",
        "--exit-code",
        "--heads",
        "--end-of-options",
        "origin",
        fixBranch,
      ],
      { cwd: processorDeps.workDir },
    );
    // `ls-remote --exit-code` documents exit 2 as "no matching refs" — the
    // only outcome that means the branch is genuinely absent. Every other
    // outcome (a transport error in `ok: false`, or a non-zero/non-2 exit
    // such as 128 on a transient network/auth failure) must not be read as
    // absence: silently falling through to `checkout -B` here is exactly the
    // unattended merge-back path this guard exists to close (PR #2909
    // review). Mirrors `findResumableIssueBranch`
    // (git_issue_branch_resume.ts), which also fails loud on `!ok` and any
    // non-zero exit rather than assuming absence.
    if (
      !staleRemote.ok ||
      (staleRemote.value.code !== 0 && staleRemote.value.code !== 2)
    ) {
      const err = staleRemote.ok
        ? staleRemote.value.stderr.trim()
        : staleRemote.error.message;
      logger.error(
        "Could not determine whether a stale milestone-fix branch exists " +
          "on origin — standing down rather than risk cutting a fix " +
          "branch that diverges from history ls-remote failed to reveal " +
          "(Issue #2909)",
        { repo, prNumber, fixBranch, error: err },
      );
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          annotationCount: 0,
          retryCount: newRetryCount - 1,
          summary:
            `could not check for a stale milestone-fix branch '${fixBranch}' — ${err}`,
        },
      };
    }
    if (staleRemote.value.code === 0) {
      const deleted = await deps.git.runGitCommand(
        ["push", "--delete", "--end-of-options", "origin", fixBranch],
        { cwd: processorDeps.workDir },
      );
      if (!deleted.ok || deleted.value.code !== 0) {
        const err = deleted.ok
          ? deleted.value.stderr.trim()
          : deleted.error.message;
        logger.error(
          "Could not delete a stale milestone-fix branch left by a closed " +
            "fix PR — standing down rather than risk merging its rejected " +
            "commits back into a fresh fix (Issue #2909)",
          { repo, prNumber, fixBranch, error: err },
        );
        return {
          ok: true,
          value: {
            processed: false,
            changesPushed: false,
            annotationCount: 0,
            retryCount: newRetryCount - 1,
            summary:
              `stale milestone-fix branch '${fixBranch}' could not be removed — ${err}`,
          },
        };
      }
      logger.warn(
        "Deleted a stale milestone-fix branch left by a closed-unmerged fix PR",
        { repo, prNumber, fixBranch },
      );
    }
    let fixCheckout = await deps.git.runGitCommand(
      ["checkout", "-B", fixBranch],
      { cwd: processorDeps.workDir },
    );
    if (!fixCheckout.ok || fixCheckout.value.code !== 0) {
      const err = fixCheckout.ok
        ? fixCheckout.value.stderr.trim()
        : fixCheckout.error.message;
      const heldBy = laneWorktreeHoldingBranch(err);
      if (heldBy !== undefined) {
        const released = await detachLaneWorktreeHead(
          heldBy,
          deps.git.runGitCommand,
        );
        logger.warn(
          "milestone-fix branch is held by a lane worktree on this host",
          { repo, prNumber, fixBranch, heldBy, released },
        );
        if (released) {
          fixCheckout = await deps.git.runGitCommand(
            ["checkout", "-B", fixBranch],
            { cwd: processorDeps.workDir },
          );
        }
      }
    }
    if (!fixCheckout.ok || fixCheckout.value.code !== 0) {
      const err = fixCheckout.ok
        ? fixCheckout.value.stderr.trim()
        : fixCheckout.error.message;
      logger.error(
        "Could not check out the milestone-fix branch — the fix cannot be " +
          "delivered this run (Issue #2907)",
        { repo, prNumber, fixBranch, error: err },
      );
      // Not recorded above, so newRetryCount - 1 (== currentRetries) is the
      // true count — this attempt cost nothing (PR #2909 review).
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          annotationCount: 0,
          retryCount: newRetryCount - 1,
          summary:
            `milestone-fix branch '${fixBranch}' could not be checked out — ${err}`,
        },
      };
    }
  }

  // The branch is the PR's: this is a real attempt, so it counts against
  // `maxCiRetries` (Issue #1677 — see `_processCiFailureLocked`).
  await recordCiCheckRetry(stateDir, repo, checkRunId);

  const pushBranch = fixBranch ?? input.branchName;

  // Issue #1878: repeat the scan's aggregator decision against the branch
  // that was actually checked out. The scan reads the host's clone, which
  // sits on the default branch, so a head that added or renamed the
  // aggregator is only caught here. The retry above stands: a check the
  // scan could not filter must not be re-selected on every cycle for ever.
  if (await _isDownstreamAggregator(input, processorDeps)) {
    logger.info(
      `CI fix skipped for PR #${prNumber}: check '${checkName}' needs a job ` +
        `that is also failing on this head — it has no failure of its own ` +
        `(Issue #1878)`,
      { repo, prNumber, checkName, checkRunId },
    );
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: 0,
        retryCount: newRetryCount,
        summary:
          `Check '${checkName}' is downstream of another failing check on ` +
          `PR #${prNumber} — skipped`,
      },
    };
  }

  // Capture pre-Claude HEAD so we can detect commits Claude pushes itself
  // (Issue #1863). The final-mile commitAndPushPending only sees uncommitted
  // work, so a Claude self-push leaves hasChanges=false and the worker posts
  // a misleading "no changes" reply. branchHeadChanged is the authoritative
  // signal.
  const beforeShaResult = await deps.git.captureBranchHead(pushBranch, {
    cwd: processorDeps.workDir,
  });
  const beforeSha = beforeShaResult.ok ? beforeShaResult.value : undefined;
  if (!beforeShaResult.ok) {
    logger.warn("Failed to capture pre-Claude HEAD SHA", {
      branchName: pushBranch,
      error: beforeShaResult.error.message,
    });
  }

  // Read repo context (CLAUDE.md/AGENTS.md) for prompt injection (Issue #1325).
  // `workDir` already is the checkout, so it is read directly — appending the
  // repo name looked one level too deep and injected nothing (Issue #1673).
  const repoContextContent = await loadRepoContextContent(
    processorDeps.workDir,
    logger,
  );

  // Resolve a CI log excerpt: configured per-repo actions first
  // (Issue #1893), falling back to the built-in GitHub Actions provider
  // (Issue #3580). All failures are tolerated — a CI log outage must not
  // stall the fix flow. Issue #4304: that includes a provider refusing the
  // worker's credentials (401/403/404), which used to stop the run with
  // `needs-human`; it is logged and the fix proceeds on the Actions log and
  // the check's annotations.
  const ciLogOutcome = await _resolveCiLogExcerpt(input, processorDeps);
  const prFailureActionsExcerpt = ciLogOutcome.excerpt;

  // Auto-fix attempt cap (Issue #3582). The signature is composed of
  // durable parts only, so three attempted fixes on one underlying failure
  // count 1, 2, 3 even though every push mints a fresh check-run id. It is
  // logged on every attempt so the sequence is auditable in the worker log.
  const classifierAnnotations = annotations.map((a) => ({
    message: a.message,
    path: a.path,
  }));
  // The failure as the classifier, the signature and the base-branch
  // deferral's audit check (Issue #3141) all read it.
  const failureText = `${annotationDetails}\n${prFailureActionsExcerpt}`;
  const classified = classifyCiFailure(
    checkName,
    classifierAnnotations,
    failureText,
  );
  // One owner of the verdict format (Issue #5751): the log's own verdict, or
  // else an open incident an earlier agent run recorded for this dependency.
  // A dated resolver error alone does not prove that retaining an eligible
  // graph or rolling back an optional bump is impossible, so without either
  // the failure is diagnosed.
  // The stand-down needs only a dated, alternatives-exhausted verdict; a
  // package name and version are required only to record an incident.
  const logEligibility = classified.category === "dependency-age"
    ? parseDependencyAgeEligibility(classified.ageDetail)
    : null;
  // Issue #5751: the base the failing run is judged against is read before
  // any agent run, so a recorded verdict never claims a later base.
  const ageBaseSha = classified.category === "dependency-age"
    ? await readBaseHeadSha(
      processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      repo,
      input.baseRef,
    )
    : undefined;
  const agePrInputs = ageBaseSha === undefined
    ? undefined
    : await prDependencyInputsFingerprint(
      processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      repo,
      ageBaseSha,
      beforeSha,
    );
  const openIncident =
    classified.category === "dependency-age" && logEligibility === null &&
      ageBaseSha !== undefined && input.baseRef !== undefined &&
      agePrInputs !== undefined
      ? await findOpenDependencyIncident(
        stateDir,
        repo,
        dependencyAgeSignalLines(failureText).join("\n"),
        (processorDeps.now ?? Date.now)(),
        logger,
        baseDependencyChangeCheck(
          processorDeps.ghCommandFn ?? deps.github.runGhCommand,
          repo,
          input.baseRef,
        ),
        input.baseRef,
        agePrInputs,
      )
      : null;
  const eligibility = logEligibility ?? openIncident?.eligibleAt;
  const eligibilityMs = eligibility === undefined
    ? NaN
    : Date.parse(eligibility);
  const failureClassification = classified.category === "dependency-age" &&
      !Number.isFinite(eligibilityMs)
    ? { ...classified, category: "code-fix-required" as const }
    : classified;
  const signature = computeFailureSignature({
    repo,
    locus: { kind: "pr", number: prNumber },
    checkName,
    logExcerpt: failureText,
    ...(processorDeps.workDir !== undefined
      ? { workspaceRoot: processorDeps.workDir }
      : {}),
  });
  // Issue #1879: the tally is the pull request's own fleet-authored markers,
  // read once here and reused for the cap, the dedup and the escalation's
  // own comment scan. Every host reads the same record, so three attempts
  // are three across the fleet rather than three per host.
  const markerState = await readPrCiFixMarkers({
    repo,
    prNumber,
    // Pull requests share the issue-comments endpoint.
    getComments: (targetRepo, targetNumber) =>
      deps.github.createClient(logger).getIssueComments(
        targetRepo,
        targetNumber,
      ),
    fleetLogins: processorDeps.fleetLogins ?? [],
    logger,
  });
  if (markerState.readFailed) {
    // The tally is unknown, and `ci_fix_attempt_markers.ts` is explicit that
    // an unknown tally is "cannot decide", not "go ahead": running the agent
    // here would spend an attempt nothing could count. A read failure is
    // transient, so standing down costs one cycle and the next scan retries.
    logger.warn(
      "CI fix stood down: the pull request's CI-fix markers could not be " +
        "read, so the fleet-wide attempt cap cannot be evaluated " +
        "(Issue #1879)",
      { repo, prNumber, checkName, signature },
    );
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount,
        summary:
          `PR #${prNumber} (${checkName}) — the CI-fix attempt markers could ` +
          `not be read; stood down rather than spending an uncounted attempt`,
      },
    };
  }

  // Issue #2727: a check that declared a human step is parked with one
  // comment — no attempt, no agent — before the cap reads the tally, so a
  // gate can never exhaust it. Owner rule 2026-11-01: the PR is also
  // labelled `needs-human`, and every lane stops working it until a person
  // removes the label.
  if (failureClassification.category === "human-gate") {
    const gate = await _parkHumanGate({
      repo,
      prNumber,
      checkName,
      safeCheckName,
      humanStep: failureClassification.humanStep,
      head: beforeSha,
      markerState,
      deps,
      logger,
    });
    if (gate.processed) {
      await _holdHumanGatedPr(repo, prNumber, checkName, deps, logger);
    }
    return {
      ok: true,
      value: {
        processed: gate.processed,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount,
        summary: `PR #${prNumber} (${checkName}) — ${gate.summary}`,
      },
    };
  }

  // Only a dated age-only verdict warrants a timed stand-down. Once due,
  // request fresh CI; polling the same completed log cannot recheck a registry.
  if (failureClassification.category === "dependency-age") {
    if ((processorDeps.now ?? Date.now)() >= eligibilityMs) {
      const rerun = await rerunFailedJobsOfCheck({
        repo,
        prNumber,
        checkId: checkRunId,
        fleetMarkers: markerState.markers,
        ghCommandFn: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
        logger,
      });
      if (
        rerun.outcome === "permanent-refusal" ||
        rerun.outcome === "already-refused"
      ) {
        await pushFreshCiAfterRerunRefusal({
          input,
          processorDeps,
          markers: markerState.markers,
          headSha: beforeSha,
          gated: fixBranch !== undefined,
        });
      }
      return {
        ok: true,
        value: {
          processed: rerun.outcome === "rerun",
          changesPushed: false,
          annotationCount: annotations.length,
          retryCount: newRetryCount,
          summary:
            `PR #${prNumber} (${checkName}) — eligibility reached; fresh CI: ${rerun.outcome}`,
        },
      };
    }
    await releaseCiCheckRetry(stateDir, repo, checkRunId);
    logger.info(
      "CI fix stood down: every candidate release is inside the configured " +
        "minimum release age (Issue #5751)",
      {
        repo,
        prNumber,
        checkName,
        signature,
        eligibility,
        ...(openIncident !== null
          ? {
            incidentDependency: openIncident.dependency,
            incidentVersion: openIncident.version,
            incidentFirstPr: openIncident.firstPr,
          }
          : {}),
      },
    );
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount - 1,
        summary:
          `PR #${prNumber} (${checkName}) — every candidate release is inside ` +
          `the configured minimum release age; no CI-fix attempt spent`,
      },
    };
  }

  const priorAttempts = markerState.markers.attempts.get(signature) ?? [];
  const attemptCount = countAttempts(markerState.markers, signature);
  logger.info("Auto-fix failure signature", {
    repo,
    prNumber,
    checkName,
    signature,
    priorAttempts: attemptCount,
    capEnforced: markerState.capEnforced,
    maxAutoFixAttempts,
    category: failureClassification.category,
  });

  if (hasReachedAutoFixCap(attemptCount, maxAutoFixAttempts)) {
    // Issue #4304: the budget is spent on one failure, so the PR is closed
    // and its issue redone from the base branch through the stall-repair
    // rung — never handed to a human. Every attempt's diagnosis stays on
    // this PR's thread, which the abandon comment links.
    logger.warn(
      "Auto-fix attempt cap reached — abandoning the PR and redoing its " +
        "issue (Issue #4304)",
      {
        repo,
        prNumber,
        checkName,
        signature,
        attempts: attemptCount,
        maxAutoFixAttempts,
      },
    );
    const abandon = processorDeps.abandonPr ?? abandonAndRestart;
    const outcome = await abandon(
      {
        repo,
        prNumber,
        branchName: input.branchName,
        baseBranch: input.baseRef ?? "the base branch",
        reason: {
          kind: "stalled",
          detail: `has a failing \`${safeCheckName}\` check that ` +
            `${maxAutoFixAttempts} automatic fix attempts did not clear ` +
            `(failure signature \`${signature}\`)`,
          tried: "ci-fix-cap",
        },
      },
      {
        gh: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
        trustedAuthors: processorDeps.fleetLogins ?? [],
        logger,
      },
    );
    if (outcome.outcome !== "abandoned") {
      // Left open; the next scan reaches the cap again and retries.
      logger.warn(
        "Auto-fix cap: the abandon did not complete — the next scan " +
          "retries it (Issue #4304)",
        {
          repo,
          prNumber,
          outcome: outcome.outcome,
          ...(outcome.outcome === "declined"
            ? { reason: outcome.reason.kind }
            : outcome.outcome === "failed"
            ? { step: outcome.step, error: outcome.message }
            : {}),
        },
      );
    }

    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount,
        summary:
          `Auto-fix cap reached for PR #${prNumber} (${checkName}, signature ${signature}) — ${
            outcome.outcome === "abandoned"
              ? `abandoned and issue #${outcome.issueNumber} re-queued`
              : `abandon ${outcome.outcome}; retried next scan`
          }`,
      },
    };
  }

  // Issue #4304: there is no "already answered on this head" short-circuit.
  // A no-change run re-runs the failing check; Issue #4497 records a
  // permanent GitHub refusal and pushes one empty commit for fresh CI.
  const priorNoChange = findNoChangeComment(markerState.markers, signature);

  await recordCiMilestone(
    processorDeps,
    input,
    `Diagnosing \`${safeCheckName}\` (${failureClassification.category}) — ` +
      `fix attempt ${attemptCount + 1} of ${maxAutoFixAttempts}`,
  );

  // Graft repo-context bundle (Issue #2103, part of #2060). Off on a host
  // that has not opted in — the collector returns `off` without spawning. A
  // `failed` collection is reported and the fix proceeds unbundled.
  //
  // Collected here rather than beside `loadRepoContextContent` above: every
  // stand-down between the two — the auto-fix cap, an unreadable marker
  // tally, a parked human gate — returns without building a
  // prompt, and a 300-second graph build spent on a run that never prompts is
  // pure waste. The graph is built over the checkout itself (Issue #1673),
  // which is the PR head branch, hence the untrusted fence around the bundle.
  const graftContext = await collectGraftForCiFix(input, processorDeps, {
    annotationDetails,
    logExcerpt: prFailureActionsExcerpt,
  });
  graftSlot.result = graftContext;
  if (graftContext.status !== "off") {
    logger.info(describeGraftContext(graftContext), { repo, prNumber });
  }

  // Build prompt — pass raw annotations so v4+ templates can surface the
  // failure classification (Issue #1692).
  const promptOptions: CiFixPromptOptions = {
    repo,
    prNumber: String(prNumber),
    checkName,
    annotationDetails,
    qualityInstructions,
    customInstructions,
    repoContextContent,
    // Present only on an `ok` collection (Issue #2103); the builder renders
    // nothing when it is undefined.
    graftContextBundle: graftContext.bundle,
    annotations: annotations.map((a) => ({
      message: a.message,
      path: a.path,
    })),
    prFailureActions: prFailureActionsExcerpt,
    // Issue #5437: the repair PR for a red default branch fixes the base.
    repairsDefaultBranch: input.branchName.startsWith(
      RED_DEFAULT_BRANCH_REPAIR_PREFIX,
    ),
    promptsDir: processorDeps.promptsDir,
  };

  const promptResult = await buildCiFixPrompt(promptOptions);
  if (!promptResult.ok) {
    return {
      ok: false,
      error: new Error(
        `Failed to build CI fix prompt: ${promptResult.error.message}`,
      ),
    };
  }

  // Destructure PromptParts for prompt caching (Issue #1262)
  const { systemPrompt, prompt: userPrompt } = promptResult.value;

  // The PR's base, read before the agent runs: its own `git push` compares a
  // failing CI cargo check against it (Issue #4630 review), and the final-mile
  // push below reuses it. Owner rule 2026-11-03: that push also merges the
  // base in, so the fix and the branch update reach GitHub in one push and CI
  // runs once. Not for a gated head's fix branch, whose PR targets the head.
  const compareBaseBranch = await prBaseForSync(
    input.baseRef,
    repo,
    prNumber,
    (args) => deps.github.runGhCommand(args),
    (message) => logger.warn(message),
  );
  const ciCargoCompareRef = prBaseCompareRef(compareBaseBranch);

  // --- CodeGraph repo-context index (Issue #2160, part of #2145) ---
  // The checkout the agent runs in, which is also the `cwd` below — without
  // one the runner writes no MCP configuration at all, so an unnamed clone is
  // recorded as `failed` rather than handed half the pair. Off, this spawns
  // nothing and the invocation is byte-identical to the one this processor
  // always made. Prepared once: the post-quality retry below reuses this run
  // rather than indexing the same checkout a second time.
  const codegraph = await prepareCodegraphRun({
    repoDir: processorDeps.workDir,
    enabled: codegraphContextEnabled,
    logger,
    prepare: deps.claude.prepareCodegraphContext,
  });
  carrier.codegraphContext = codegraph.result;
  // Issue #2314: the pull side of Graft, beside CodeGraph's, on the first
  // invocation and the post-quality retry alike.
  const graft = bindGraftRun({
    result: graftContext,
    repoDir: processorDeps.workDir,
    logger,
  });

  // --- RTK shell-output filtering (Issue #2384, part of #2328) ---
  // Installed per spawn, so nothing is written to `~/.claude/settings.json`.
  // Neither invocation below passes a provider selector, so all three name
  // the run's active provider. Unlike the CodeGraph pair above, the hook rides
  // on the command line and needs no checkout, so an unnamed `workDir` is
  // simply left out of the probes rather than recorded as a failure. Prepared
  // once: the post-quality retry carries this same run, so its saving is
  // measured from the same baseline.
  const rtk = await deps.claude.prepareRtkRun({
    enabled: rtkOutputEnabled,
    providerId: deps.claude.rtkProviderId(undefined, logger),
    logger,
    ...(processorDeps.workDir === undefined
      ? {}
      : { cwd: processorDeps.workDir }),
  });
  carrier.rtkOutput = rtk.result;

  // Issue #3404: from here the agent runs, so this run is telemetry-worthy.
  carrier.agentRan = true;
  const runStatsSink: (RunStats | undefined)[] = carrier.runStats ??= [];

  // The TokenEconomizer plugin for this CI-fix spawn (Issue #4956). The launch
  // lives under the work root, never the clone, so the root is passed.
  const tokenEconomizer = processorDeps.tokenEconomizer
    ? await tokenEconomizerSpawnOptions({
      config: processorDeps.tokenEconomizer,
      pluginDir: processorDeps.deps.claude.tokenEconomizerPluginDir,
      workDir: processorDeps.workRoot,
      repo,
      runKind: "ci-fix",
      subject: `${repo} PR #${prNumber}`,
      logger,
    })
    : {};
  // Execute Claude in the target repo directory (Issue #1297)
  const claudeResult = await deps.claude.runClaudeWithRetry(
    {
      // Appended in code, not in `prompts/ci_fix/prompt.md`: the line is
      // run-conditional, so the template stays the same on every host.
      // RTK's line goes outermost, so it is the last thing the agent reads.
      prompt: rtk.applyPrompt(
        graft.applyPrompt(codegraph.applyPrompt(userPrompt)),
      ),
      systemPrompt,
      timeoutSeconds: claudeTimeout,
      noOutputTimeout: claudeNoOutputTimeout,
      phase: "ci_fix",
      captureInvocationStats: true,
      repo,
      cwd: processorDeps.workDir,
      logger,
      ciCargoCompareRef,
      // The browser unless `skip_screenshot_check` (Issue #2925). CodeGraph
      // and Graft ride beside it only when their index built.
      ...graft.mcpConfigOption(
        codegraph.mcpConfig(browserGranted(processorDeps.repoConfigs, repo)),
      ),
      // Issue #2384: absent unless RTK's hook is installed, so every other
      // run spawns the argv it always did.
      ...settingsJsonOption(undefined, rtk.hookSettings()),
      ...tokenEconomizer,
    },
    {
      maxRetries: maxRateLimitRetries,
    },
  );
  if (claudeResult.ok) runStatsSink.push(claudeResult.value.runStats);
  const lifecycleStatsSink = carrier.lifecycleStats ??= [];
  lifecycleStatsSink.push(
    ...(claudeResult.ok
      ? claudeResult.value.invocationStats ?? [claudeResult.value.runStats]
      : [undefined]),
  );
  if (claudeResult.ok) codegraph.record(claudeResult.value.runStats);
  if (claudeResult.ok) graft.record(claudeResult.value.runStats);
  // Issue #2384: the saved-token figure, read whether or not the invocation
  // succeeded — the hook ran either way. Never throws.
  await rtk.record();

  if (!claudeResult.ok) {
    const failureMessage =
      `Failed to fix CI failure (${safeCheckName}): Claude execution failed — ${claudeResult.error.message}`;
    await replyToComment(repo, prNumber, failureMessage, deps);
    return {
      ok: false,
      error: new Error(failureMessage),
    };
  }

  // The finish deadline is a scheduled release (Issue #4245): logged, and
  // no failure comment is posted, so no failure label is applied.
  if (claudeResult.value.finishDeadline) {
    const summary =
      `CI fix for ${repo}#${prNumber} released on schedule: the finish deadline was reached`;
    logger.info(summary);
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount,
        summary,
      },
    };
  }

  // Check for timeout (Issue #1825: distinguish silence watchdog from hard timeout)
  if (claudeResult.value.timedOut) {
    const failureMessage = claudeResult.value.timeoutReason === "no-output"
      ? `Failed to fix CI failure (**${safeCheckName}**): Claude produced no output for ${claudeNoOutputTimeout} seconds (silence watchdog fired)`
      : `Failed to fix CI failure (**${safeCheckName}**): Claude timed out after ${claudeTimeout} seconds`;
    await replyToComment(repo, prNumber, failureMessage, deps);
    return {
      ok: false,
      error: new Error(failureMessage),
    };
  }

  // Issue #4038: the provider refused to serve (model refused, quota spent,
  // credential rejected, outage), so the agent never looked at the failure.
  // An empty working tree here is not "no change required": record no
  // attempt marker, post nothing and escalate nothing — the next scan
  // retries. GRQ-AutoTrader#3811 went to needs-human on attempt 1 of 3 after
  // Codex refused `gpt-5` in five seconds.
  const agentFailure = claudeResult.value.agentFailure;
  if (
    claudeResult.value.exitCode !== 0 &&
    isProviderUnavailableFailure(agentFailure)
  ) {
    logger.warn(
      "CI-fix run skipped: provider unavailable — no attempt recorded",
      { repo, prNumber, checkName, category: agentFailure!.category },
    );
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        annotationCount: annotations.length,
        retryCount: newRetryCount,
        summary: `PR #${prNumber} (${checkName}) — provider unavailable ` +
          `(${agentFailure!.category}); no attempt recorded, retried next scan`,
      },
    };
  }

  // Post-Claude quality check (Issue #1456).
  // Mirrors shell work_on_ci_failure: if Claude left uncommitted changes,
  // run quality.sh, give Claude a retry on fixable failures, and commit the
  // remaining changes so they are pushed as part of the CI fix.
  const postQualityResult = await _runPostClaudeQualityCheck(
    input,
    processorDeps,
    codegraph,
    graft,
    rtk,
    runStatsSink,
    lifecycleStatsSink,
    ciCargoCompareRef,
  );

  if (postQualityResult.turnLimitFailure) {
    await replyToComment(
      repo,
      prNumber,
      postQualityResult.turnLimitFailure.message,
      deps,
    );
    return { ok: false, error: postQualityResult.turnLimitFailure };
  }

  // Always commit and push any pending work (Issue #1643).
  // Previously this was gated on `claudeOutput.length > 0`, but Claude
  // stdout is not a reliable signal of git state — silent commits or
  // uncommitted working-tree changes were leaving local-only work behind
  // on unattended machines. Use git itself as the source of truth.
  //
  // Issue #3577: enforce the repo's pre-flight gate at the automated-commit
  // chokepoint — a non-zero exit blocks both this commit and the push so a
  // known-broken CI "fix" is never pushed back into the expensive build.
  // Issue #4630: a repo with no pre-flight commands still gets CI's cargo checks
  // (the ShellCheck policy of #4631 runs in every gate).
  const preFlight = resolvePreFlightSpec(processorDeps.repoConfigs, repo) ??
    REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT;
  // The repo's own formatters run between the commit and the gate (follow-up
  // to #3806): a formatting-only miss in this round is fixed and committed
  // rather than failing the push or reaching CI. Same files the gate checks
  // (the unpushed commits). Agent-authored Markdown stays unformatted; the
  // worker's archive notes are formatted afterwards. Never fatal.
  // The commit cites the issue the PR branch names.
  const formatRound = () =>
    formatBeforeGate(deps, processorDeps.workDir ?? Deno.cwd(), undefined, {
      issueNumber: issueNumberFromBranch(input.branchName),
    });
  // Re-check the repair policy at publication: an initial sync decision
  // cannot authorise an unrelated base merge after the agent has finished.
  const syncBaseBranch = fixBranch === undefined
    ? await repairBaseForPublication({
      knownBase: input.baseRef,
      repo,
      prNumber,
      source: "pr-ci-processor",
      counterDir: processorDeps.baseRefreshCounterDir,
      gh: (args) => deps.github.runGhCommand(args),
      warn: (message) => logger.warn(message),
      log: (message) => logger.info(message),
      failedCheck: { id: checkRunId, name: checkName },
    })
    : undefined;
  const pushOptions = {
    cwd: processorDeps.workDir,
    expectedAncestor: beforeSha,
    requireCargoBaseComparison: true,
    ...(compareBaseBranch !== undefined ? { compareBaseBranch } : {}),
    ...(syncBaseBranch !== undefined ? { syncBaseBranch } : {}),
  };
  const finaliseResult = await deps.git.commitAndPushPending(
    pushBranch,
    buildCiFixCommitMessage(checkName, prNumber, "final-mile"),
    pushOptions,
    false,
    preFlight,
    undefined,
    formatRound,
  );

  let pushSucceeded = false;
  let hasChanges = postQualityResult.committedChanges;
  // Issue #579: `undefined` means NOT MEASURED, which is not the same as
  // measured-and-zero. Initialised to 0, a failed commit-and-push left this
  // at 0, and a local commit moving HEAD then produced `pushSucceeded = true`
  // for a push that never ran — the shape of the PR #549 incident.
  let finalUnpushedAfterPush: number | undefined;
  // Issue #211: why the branch is still not on origin — the failing recovery
  // step and git's own words. Reaches both the log and the PR comment, so a
  // human never gets a bare "please check the branch status" again.
  let pushFailureDetail = "";
  // PR #4896 review: the pre-push gate could not run (no toolchain, host disk
  // full, a CI command it cannot reproduce). That is no verdict on the fix,
  // so no attempt is charged and the PR is told the gate could not run.
  let gateInfraFault: string | undefined;
  if (finaliseResult.ok) {
    const { committedNewChanges, commitsPushed, finalUnpushedCount } =
      finaliseResult.value;
    hasChanges = hasChanges || committedNewChanges || commitsPushed > 0;
    finalUnpushedAfterPush = finalUnpushedCount;
    pushSucceeded = finalUnpushedCount === 0 && hasChanges;
    logger.info("Final-mile commit-and-push complete", {
      committedNewChanges,
      commitsPushed,
      finalUnpushedCount,
    });

    // If push left commits unpushed, attempt rejection recovery and retry.
    if (finalUnpushedCount > 0) {
      logger.warn("Local commits remain after push, attempting recovery", {
        unpushed: finalUnpushedCount,
      });
      const recoveryResult = await deps.git.recoverFromPushRejection(
        pushBranch,
        { cwd: processorDeps.workDir, expectedAncestor: beforeSha },
      );
      // Issue #211: keep the reason the recovery failed — it names the step
      // (fetch, merge conflict, rejected retry push, unconfirmed push)
      // and carries git's stderr. Without it the log said only "push failed".
      let failureDetail = recoveryResult.ok
        ? undefined
        : recoveryResult.error.message;
      if (recoveryResult.ok) {
        const retryFinalise = await deps.git.commitAndPushPending(
          pushBranch,
          buildCiFixCommitMessage(checkName, prNumber, "push-recovery-retry"),
          pushOptions,
          false,
          preFlight,
          undefined,
          formatRound,
        );
        if (retryFinalise.ok && retryFinalise.value.finalUnpushedCount === 0) {
          hasChanges = true;
          pushSucceeded = true;
          finalUnpushedAfterPush = 0;
        } else {
          failureDetail = retryFinalise.ok
            ? `retry after push recovery left ${retryFinalise.value.finalUnpushedCount} commit(s) unpushed`
            : retryFinalise.error.message;
          if (
            !retryFinalise.ok &&
            retryFinalise.error instanceof PrePushGateInfrastructureError
          ) {
            gateInfraFault = retryFinalise.error.message;
          }
        }
      }
      if (!pushSucceeded) {
        pushFailureDetail = failureDetail ?? "no detail reported";
        logger.error("Push failed after recovery attempt", {
          repo,
          prNumber,
          unpushed: finalUnpushedCount,
          recoveryStep: recoveryResult.ok ? "retry-push" : "recovery",
          recoveryError: pushFailureDetail,
        });
      }
    }
  } else {
    pushFailureDetail = finaliseResult.error.message;
    if (finaliseResult.error instanceof PrePushGateInfrastructureError) {
      gateInfraFault = finaliseResult.error.message;
    }
    logger.error("commitAndPushPending failed", {
      error: finaliseResult.error.message,
    });
  }

  // Issue #1863: detect commits Claude pushed itself during its run.
  // commitAndPushPending only sees uncommitted work, so a clean self-push
  // leaves hasChanges=false. Compare the post-run HEAD against the SHA we
  // captured before Claude ran. branchHeadChanged degrades safely on read
  // failure (returns false), so this never fabricates a change signal.
  if (beforeSha !== undefined) {
    const movedResult = await deps.git.branchHeadChanged(
      beforeSha,
      pushBranch,
      { cwd: processorDeps.workDir },
    );
    if (movedResult.ok && movedResult.value) {
      const extended = await classifyHeadExtension(beforeSha, {
        cwd: processorDeps.workDir,
      });
      if (extended.status === "unrelated") {
        logger.info(
          "Branch HEAD moved off the starting head during the run; not treating it as this pass's work",
          { branchName: pushBranch, beforeSha, detail: extended.message },
        );
      } else {
        logger.info("Branch HEAD moved during Claude run", {
          branchName: pushBranch,
          beforeSha,
        });
        hasChanges = true;
        // A moved HEAD proves a commit exists locally. It proves nothing about
        // the remote — which is the whole of Issue #579 — so this only
        // re-opens the question, and the verification below answers it.
        pushSucceeded = finalUnpushedAfterPush === 0;
      }
    }
  }

  // Issue #579: confirm against the REMOTE before any of this is claimed. An
  // unpushed count that was never taken is not a count of zero, and a local
  // commit moves HEAD whether or not the push ran. When the remote cannot be
  // reached — the incident's exact condition, a broken git credential — the
  // answer is "no evidence it landed", never success.
  //
  // This runs BEFORE the history rebuild below, which is gated on
  // `pushSucceeded`: rebuilding and force-pushing a branch whose ordinary
  // push never landed would be rewriting history on the strength of a claim
  // that has just been shown to be false.
  let pushVerification: PushVerification | undefined;
  const verifyFn = processorDeps.verifyPushFn ?? verifyPushLanded;
  if (hasChanges && pushSucceeded) {
    pushVerification = await verifyFn(pushBranch, {
      ...(processorDeps.workDir !== undefined
        ? { cwd: processorDeps.workDir }
        : {}),
    });
    pushSucceeded = pushVerification.landed;
    if (!pushSucceeded) {
      pushFailureDetail = pushVerification.reason;
      logger.error(
        "Local state looked pushed but the remote does not agree — not claiming success",
        {
          repo,
          prNumber,
          branchName: pushBranch,
          reason: pushVerification.reason,
        },
      );
    } else {
      logger.info("Push verified against the remote", {
        repo,
        prNumber,
        branchName: pushBranch,
        remoteSha: pushVerification.remoteSha,
      });
    }
  }

  // Issue #630: a secret scanner judges the COMMIT RANGE, not the working
  // tree. The content is corrected and pushed by now, and the check would
  // still fail on the original commit's diff — so the branch is collapsed to
  // a single commit and force-pushed with a lease. `git var` resolves the
  // author identity in this checkout; unresolved identity or another commit
  // author refuses the rewrite. Without this the fix loop
  // re-commits the same correction until the attempt cap and ends at
  // `needs-human`, a wedge caused entirely by the wrong model of the check.
  let historyRewritten = false;
  if (
    failureClassification.category === "history-rewrite-required" &&
    hasChanges && pushSucceeded
  ) {
    // One rebuild per underlying failure. A finding that survives a rebuild
    // is not in this branch, so rebuilding again would be the same wrong
    // answer given twice — escalate with the evidence instead.
    // Issue #1879: a marker records the outcome, not the category, so the
    // closest available reading of "a rebuild has already been tried" is
    // "a previous attempt at this same signature pushed something". That is
    // deliberately broader than the category test it replaces — an ordinary
    // pushed fix also counts — and the guard errs towards not rebuilding
    // twice, which is the safe direction for a force-push.
    const alreadyRebuilt = priorAttempts.some(
      (attempt) => attempt.outcome === "pushed",
    );
    if (alreadyRebuilt) {
      logger.warn(
        "Secret finding survived a history rebuild — it is in the base branch",
        { repo, prNumber, checkName, branchName: pushBranch },
      );
    } else {
      const defaultBranchResult = await deps.git.getRepoDefaultBranch(
        repo,
        processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      );
      if (!defaultBranchResult.ok) {
        logger.warn("Could not resolve the base branch for a history rebuild", {
          repo,
          prNumber,
          error: defaultBranchResult.error.message,
        });
      } else {
        const gitOptions = processorDeps.workDir !== undefined
          ? { cwd: processorDeps.workDir }
          : {};
        // `git var` applies author environment overrides and repository/global
        // config in the same checkout where the rebuilt commit will be made.
        const authorIdentity = await deps.git.runGitCommand(
          ["var", "GIT_AUTHOR_IDENT"],
          gitOptions,
        );
        const identityOutput = authorIdentity.ok &&
            authorIdentity.value.code === 0
          ? authorIdentity.value.stdout.trim()
          : "";
        const authorEmail = identityOutput.match(
          /<([^<>\s]+@[^<>\s]+)> \d+ [+-]\d{4}$/,
        )?.[1];
        if (!authorEmail) {
          const detail = authorIdentity.ok
            ? authorIdentity.value.stderr.trim() ||
              "Git returned no usable author identity"
            : authorIdentity.error.message;
          logger.warn(
            "History rebuild refused: worker author identity could not be resolved",
            {
              repo,
              prNumber,
              branchName: pushBranch,
              error: detail,
            },
          );
        } else {
          const rebuild = await rebuildBranchHistory({
            branchName: pushBranch,
            baseBranch: defaultBranchResult.value,
            commitMessage: buildRewriteCommitMessage(checkName, prNumber),
            ownedAuthorEmails: [authorEmail],
            ...(processorDeps.workDir !== undefined
              ? { cwd: processorDeps.workDir }
              : {}),
          }, {
            runGitCommand: (args, options) =>
              deps.git.runGitCommand(args, options ?? {}),
            logger,
          });
          if (rebuild.ok) {
            historyRewritten = true;
            logger.info("Rebuilt branch history to clear a secret finding", {
              repo,
              prNumber,
              checkName,
              collapsedCommits: rebuild.value.collapsedCommits,
            });
            // The rebuild force-pushed a NEW commit, so the SHA verified above
            // is now stale. Re-verify rather than report it: naming a commit
            // that is no longer the branch head is precisely the false claim
            // Issue #579 exists to prevent, and a rebuild is the one path that
            // makes an honest verification go stale.
            pushVerification = await verifyFn(pushBranch, {
              ...(processorDeps.workDir !== undefined
                ? { cwd: processorDeps.workDir }
                : {}),
            });
            pushSucceeded = pushVerification.landed;
            if (!pushSucceeded) {
              pushFailureDetail = pushVerification.reason;
              logger.error(
                "History was rebuilt but the remote does not show it — not claiming success",
                {
                  repo,
                  prNumber,
                  branchName: pushBranch,
                  reason: pushVerification.reason,
                },
              );
            }
          } else {
            // The corrected content is already pushed, so the PR is no worse
            // than before — it will simply fail the same check again. Say why
            // rather than letting the next cycle rediscover it.
            logger.warn("History rebuild refused or failed", {
              repo,
              prNumber,
              checkName,
              branchName: pushBranch,
              error: rebuild.error.message,
            });
          }
        }
      }
    }
  }

  // Re-enable auto-merge after pushing fix. Only meaningful when the push
  // landed on the milestone PR's own head (Issue #2907): a fix branch push
  // never touches `input.branchName`, so re-arming auto-merge here would be
  // arming it against a head that did not change. The fix PR's own
  // auto-merge is armed separately, inside `raiseMilestoneFixPr`.
  // Issue #4291: PRs do not merge until they have a review approval and CI
  // is green, and GitHub enforces both, so no label, review or finding
  // withholds the re-arm.
  if (hasChanges && pushSucceeded && fixBranch === undefined) {
    // Refresh the PR body from a rewritten summary file (Issue #3089),
    // before auto-merge is re-armed — a failed sync must never block it.
    const syncFn = processorDeps.syncPrBodyFn ?? syncPrBodyFromSummary;
    await runPrBodySync(
      {
        repo,
        prNumber,
        repoPath: processorDeps.workDir ?? "",
        beforeSha,
        workerName: processorDeps.workerName ?? "",
        githubUser: processorDeps.githubUser ??
          Deno.env.get("GITHUB_USER") ?? "",
        runId: getRunId(),
        branchName: input.branchName,
      },
      {
        runGhCommand: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
        runGitCommand: deps.git.runGitCommand,
        logger,
      },
      syncFn,
    );

    // Issue #5843: a behaviour-bearing repair leaves the fleet reviewer's
    // approval of the old head stale, and the ruleset keeps it. Dismiss it so
    // the reviewer reviews the repair. A transient failure is retried with
    // back-off before the warning; a final failure must not block the re-arm
    // below, but it is logged loudly.
    // SIMPLE-ON-PURPOSE: a CI fix that merged the base counts the base's changes, so classifies behavioural — upgrade when the processor records the merged base apart from the fix
    try {
      const assessment = beforeSha === undefined
        ? failedClosedAssessment("the pre-repair head was not captured")
        : await assessRepairDelta(
          "ci",
          processorDeps.workDir ?? "",
          beforeSha,
          "HEAD",
          (args, options) => deps.git.runGitCommand(args, options ?? {}),
        );
      await dismissStaleApprovalsWithRetry({
        repo,
        prNumber,
        kind: "ci",
        assessment,
        pushedHead: await readPushedHead(
          processorDeps.workDir ?? "",
          (args, options) => deps.git.runGitCommand(args, options ?? {}),
        ),
        gh: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
        log: (message) => logger.info(message),
      });
    } catch (error) {
      logger.warn(
        "Could not dismiss stale fleet approvals after a CI repair; the approval stands, so the PR can merge before /review-fleet-prs reviews the repair (Issue #5843)",
        {
          repo,
          prNumber,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }

    const fleet = [...(processorDeps.fleetLogins ?? [])];
    const login = (processorDeps.githubUser ??
      Deno.env.get("GITHUB_USER") ?? "").trim();
    if (
      login !== "" &&
      !fleet.some((name) => name.toLowerCase() === login.toLowerCase())
    ) {
      fleet.push(login);
    }
    try {
      // Issue #3909: pass the head branch so the milestone open-children
      // gate needs no extra lookup. The fleet set lets the gated direct
      // merge tell a genuine review from a sibling account's (Issue #1082).
      await deps.pr.enableAutoMerge({
        repo,
        prNumber,
        headRefName: input.branchName,
        ...(fleet.length > 0 ? { fleetAuthors: fleet } : {}),
      });
    } catch {
      logger.warn("Could not re-enable auto-merge", { repo, prNumber });
    }
  }

  let actuallyPushed = hasChanges && pushSucceeded;

  // Issue #2907: on a fix branch, deliver the pushed commits into the
  // gated milestone branch via a pull request — this PR's own head was
  // never written to directly. Failure here is loud: the push landed on
  // the fix branch but nothing carries it into the milestone branch, so the
  // fix is treated the same as a failed push (`changesPushed: false`).
  let milestoneFixPr: { number: number; url: string } | undefined;
  let milestoneFixPrError: string | undefined;
  if (actuallyPushed && fixBranch !== undefined) {
    const raised = await raiseMilestoneFixPr({
      repo,
      milestoneBranch: input.branchName,
      milestonePrNumber: prNumber,
      fixBranch,
      pass: "CI fix",
    }, {
      gh: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      log: (message: string) => logger.info(message),
      warn: (message: string) => logger.warn(message),
    });
    if (raised.ok) {
      milestoneFixPr = raised.value;
    } else {
      milestoneFixPrError = raised.error.message;
      actuallyPushed = false;
      logger.error(
        "Could not raise a milestone-fix pull request for the pushed fix " +
          "(Issue #2907)",
        { repo, prNumber, fixBranch, error: milestoneFixPrError },
      );
    }
  }

  // Issue #3753: record the push (with its short SHA) so an observer can see
  // the fix land without reading the worker log.
  if (actuallyPushed) {
    const afterShaResult = await deps.git.captureBranchHead(pushBranch, {
      cwd: processorDeps.workDir,
    });
    const shortSha = afterShaResult.ok
      ? afterShaResult.value.substring(0, 7)
      : "unknown";
    await recordCiMilestone(
      processorDeps,
      input,
      `Fix pushed (\`${shortSha}\`) — waiting on CI re-run`,
    );
  } else if (hasChanges) {
    await recordCiMilestone(
      processorDeps,
      input,
      `Fix made locally but the push failed for \`${checkName}\``,
    );
  } else {
    await recordCiMilestone(
      processorDeps,
      input,
      `No code changes produced for \`${checkName}\``,
    );
  }

  // Read .pr_response_message if Claude created one (Issue #1455).
  // Used as the PR comment body when push succeeds, replacing the hardcoded
  // default with Claude's own summary of what it fixed.
  const customMessage = await readPrResponseMessage(
    processorDeps.workDir,
    logger,
  );

  // Issue #3708 (SEC-6403af1e8b72): the CI-fix prompt carries the same escape
  // hatch as PR feedback, so this path can also end with a follow-up issue
  // Claude created — and labelled — itself. Run the same post-hoc reserved-label
  // strip here; it is a no-op when no hand-off is detected. A failed strip is
  // logged loudly (the guard did not apply) but never changes the CI outcome.
  const followUpStrip = await stripReservedLabelsFromModelFollowUp({
    message: customMessage,
    currentRepo: repo,
    loadAllowedRepos: () => loadMonitoredReposBestEffort(deps, logger),
    excludeIssueNumber: prNumber,
    ghClient: deps.github.createClient(logger),
    logger,
  });
  if (!followUpStrip.ok) {
    logger.error(
      "Reserved-label strip did not apply to the CI-fix follow-up — it may " +
        "still carry a reserved label (Issue #3708)",
      { repo, prNumber, error: followUpStrip.error.message },
    );
  }

  // A gate-infrastructure release is bounded (PR #4896 review): the reply below
  // carries a marker, and a signature already released GATE_INFRA_RELEASE_CAP
  // times is charged like any other failed attempt, so a lasting gate fault
  // cannot re-run a full fix session on every cycle without end.
  const gateInfraKey = `ci-${signature}`.replace(/[^A-Za-z0-9_.:-]/g, "_")
    .slice(0, 80);
  let gateInfraMarker = "";
  if (gateInfraFault !== undefined && !actuallyPushed) {
    const prior = await countGateInfraReleases(
      (args) => deps.github.runGhCommand(args),
      repo,
      prNumber,
      gateInfraKey,
      processorDeps.fleetLogins ?? [],
    );
    if (prior !== null && prior >= GATE_INFRA_RELEASE_CAP) {
      logger.warn(
        `CI fix already released ${prior} times for a pre-push gate infrastructure fault — charging this attempt (PR #4896)`,
        { repo, prNumber, error: gateInfraFault },
      );
      gateInfraFault = undefined;
    } else {
      if (prior === null) {
        logger.warn(
          "The earlier gate-infrastructure releases could not be counted — releasing again (PR #4896)",
          { repo, prNumber },
        );
      }
      gateInfraMarker = `\n\n${gateInfraReleaseMarker(gateInfraKey)}`;
    }
  }

  // Issue #1879: every comment this run posts carries the marker the next
  // host counts. An `infrastructure` blip is deliberately not charged, so it
  // writes no marker (see `consumesAutoFixAttempt`). `no-change` is the
  // honest outcome whenever nothing reached the pull request — a fix made
  // locally but never pushed left the head exactly as the last run found it.
  const attemptMarker = _buildAttemptMarker({
    charge: gateInfraFault === undefined &&
      consumesAutoFixAttempt(failureClassification.category),
    signature,
    checkName,
    head: beforeSha,
    attempt: attemptCount + 1,
    outcome: actuallyPushed ? "pushed" : "no-change",
    repo,
    prNumber,
    logger,
  });
  const markerSuffix = attemptMarker === undefined
    ? ""
    : `\n\n${attemptMarker}`;

  // Reply with outcome — only claim "pushed" if push actually succeeded
  if (gateInfraFault !== undefined && !actuallyPushed) {
    logger.warn(
      "CI fix not pushed and not charged: the pre-push gate failed as " +
        "infrastructure, not the PR's fault (PR #4896)",
      { repo, prNumber, error: gateInfraFault },
    );
    await replyToComment(
      repo,
      prNumber,
      `I made a fix for the CI failure (**${safeCheckName}**), but the pre-push gate could not run on this host, so nothing was pushed. ` +
        `This is a host fault, not a verdict on the fix, and it does not count as a fix attempt; the worker tries again on a later cycle.\n\n` +
        // Gate output is untrusted text: no backticks, line breaks or angle
        // brackets (a `<!-- vibe-… -->` marker must never be forged), bounded.
        `Gate detail: ${
          mdSafe(gateInfraFault).replace(/[<>]/g, "").slice(0, 300)
        }${gateInfraMarker}${markerSuffix}`,
      deps,
    );
  } else if (hasChanges && pushSucceeded && actuallyPushed) {
    const base = customMessage ??
      `I've pushed a fix for the CI failure (**${safeCheckName}**). Please review the changes.`;
    // Issue #630: a force-push that silently rewrote the branch would be an
    // unpleasant surprise for anyone with it checked out. Say so, and say why.
    const rebuilt = historyRewritten
      ? `${base}\n\n**The branch history was rebuilt.** \`${safeCheckName}\` scans every commit ` +
        `in the branch, not the working tree, so correcting the content in a further commit ` +
        `would have left the finding in the earlier commit's diff and the check would have ` +
        `failed again. The branch is now a single commit and was force-pushed with a lease. ` +
        `If you have it checked out, re-fetch rather than pulling.`
      : base;
    // Issue #2907: a fix on a gated head landed on a `milestone-fix/**`
    // branch, not the PR's own head — say so, and name the pull request
    // that carries it into the milestone branch.
    const withFixPr = milestoneFixPr
      ? `${rebuilt}\n\nThis PR's head is under a ruleset that refuses direct pushes, ` +
        `so the fix was delivered via #${milestoneFixPr.number}.`
      : rebuilt;
    // Issue #579: carry the SHA the claim was verified against, so a stale
    // claim is falsifiable at a glance rather than by a human comparing the
    // comment against `git log`.
    const body = withFixPr +
      (pushVerification ? formatVerifiedPushSuffix(pushVerification) : "") +
      markerSuffix;
    await replyToComment(repo, prNumber, body, deps);
  } else if (hasChanges && !actuallyPushed) {
    // Issue #211: carry the failing recovery step and git's stderr into the
    // comment — "check the branch status" alone gives a human nothing to act on.
    // Issue #2907: a fix branch push that landed but whose milestone-fix PR
    // could not be raised is reported as its own failure, not folded into
    // the generic "failed to push" wording — the branch push itself
    // succeeded, only delivery into the milestone branch did not.
    const detail = milestoneFixPrError !== undefined
      ? `\n\nThe fix was pushed to \`${fixBranch}\`, but the pull request ` +
        `into \`${input.branchName}\` could not be raised: ${milestoneFixPrError}`
      : pushFailureDetail
      ? `\n\nPush recovery detail: ${pushFailureDetail}`
      : "";
    // Always its own comment: a push that failed is news, and folding it
    // into an unrelated "no change required" comment would bury it. The
    // marker still says `no-change` — nothing reached the pull request.
    await replyToComment(
      repo,
      prNumber,
      `I fixed the CI failure (**${safeCheckName}**) locally but failed to push the changes. Please check the branch status.${detail}${markerSuffix}`,
      deps,
    );
  } else {
    // Issue #1691: replace dismissive "transient or infrastructure" fallback
    // with a classifier-aware response. Issue #4304: no category but a secret
    // already in the base branch's history hands the PR to a reviewer.
    const classification = classifyCiFailure(
      checkName,
      annotations.map((a) => ({
        message: a.message,
        path: a.path,
      })),
      claudeResult.value.output,
    );
    const response = buildCiNoChangesResponse(safeCheckName, classification);
    // Issue #5751: the agent's own dated, alternatives-exhausted verdict on
    // a dependency-age failure is stored so later pull requests stand down.
    // Only the agent's message is read, never the raw transcript.
    if (
      classified.category === "dependency-age" && customMessage !== undefined
    ) {
      const verdict = parseDependencyAgeVerdict(
        readDeclaredDependencyAge(customMessage),
      );
      if (
        verdict !== null && ageBaseSha !== undefined &&
        input.baseRef !== undefined && agePrInputs !== undefined
      ) {
        try {
          const outcome = await recordDependencyIncident(
            stateDir,
            repo,
            verdict,
            prNumber,
            dependencyAgeSignalLines(failureText).join("\n"),
            (processorDeps.now ?? Date.now)(),
            logger,
            ageBaseSha,
            input.baseRef,
            agePrInputs,
          );
          logger.info(
            `Dependency age incident ${outcome} (Issue #5751)`,
            {
              repo,
              prNumber,
              dependency: verdict.dependency,
              version: verdict.version,
              eligibleAt: verdict.eligibleAt,
            },
          );
        } catch (error) {
          logger.warn(
            "Dependency age incident could not be recorded (Issue #5751)",
            {
              repo,
              prNumber,
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }
    }
    // Issue #1876: the CI-fix prompt promises the agent's `.pr_response_message`
    // is posted verbatim, and on this path it was being discarded for the stock
    // text — a reviewer read "could not determine a fix" where the agent had
    // explained the failure sits in the base branch. Prefer the agent's own
    // words, keeping the classifier trailer so the categorisation is still
    // visible; fall back to the stock body only when it wrote nothing.
    const verbatimBody = customMessage === undefined
      ? undefined
      : `${customMessage}${formatClassifierTrailer(classification)}`;

    // Issue #1880 / Issue #4680: the agent may report the failure as
    // pre-existing on the base branch, ending its message with a `Depends on
    // owner/repo#N` line. The claim is checked against the base branch's own
    // latest run of this same check (same workflow, on the branch head), and
    // a red run is only accepted when its log carries this pull request's own
    // failure, not merely a red conclusion (Issue #4680).
    // A red base whose log shows this failure is a deferral: the diagnosis is
    // posted once, no `needs-human` is applied and no attempt is charged,
    // because nothing on this pull request could have fixed it. A green base
    // refutes the claim and takes the ordinary charged path. A red base whose
    // log shows some other failure is not verified as this one, so it takes the
    // ordinary charged path too, with no hold. A red base whose log cannot be
    // read or compared, and a claim that cannot be verified at all (no matching
    // run, a stale run, an unreadable API), is held as `unverified`: the
    // diagnosis is posted with a `base-unverified` hold marker that charges no
    // attempt, bounded by MAX_UNVERIFIED_BASE_HOLDS per failure.
    const deferral = await _resolveBaseBranchDeferral({
      customMessage,
      repo,
      prNumber,
      baseRef: input.baseRef,
      checkRunId,
      branchName: input.branchName,
      checkName,
      failureText,
      signature,
      markers: markerState.markers,
      ghCommandFn: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
      ...(processorDeps.actionsLogFn !== undefined
        ? { actionsLogFn: processorDeps.actionsLogFn }
        : {}),
      logger,
    });

    if (deferral.kind === "already-deferred") {
      // The scanner should have skipped this pull request while the blocker
      // is open (Issue #1849 refreshes it once the blocker lands), so being
      // here at all is worth saying out loud — but a second copy of the same
      // diagnosis is not.
      logger.warn(
        "CI fix already deferred to a blocking issue for this failure — " +
          "posting nothing (Issue #1880)",
        { repo, prNumber, checkName, signature, dependsOn: deferral.ref },
      );
      return {
        ok: true,
        value: {
          processed: true,
          changesPushed: false,
          annotationCount: annotations.length,
          retryCount: newRetryCount,
          summary: `deferred: depends on ${deferral.ref}`,
        },
      };
    }

    if (deferral.kind === "defer") {
      logger.info(
        "CI fix deferred: the same check is red on the base branch " +
          "(Issue #1880)",
        {
          repo,
          prNumber,
          checkName,
          signature,
          baseRef: input.baseRef,
          dependsOn: deferral.ref,
        },
      );
      const posted = await replyToComment(
        repo,
        prNumber,
        // The agent's own words, the classifier trailer that keeps the
        // categorisation visible, and the marker the next host reads.
        `${verbatimBody ?? response.body}\n\n${deferral.marker}`,
        deps,
      );
      if (!posted) {
        // The comment IS the deferral record: without it no marker reaches
        // the pull request, every later scan re-runs the agent, and claiming
        // a deferral here would be a success no evidence supports.
        logger.error(
          "The CI-fix deferral comment could not be posted, so the deferral " +
            "was not recorded — reporting the run as unprocessed so the " +
            "next scan retries (Issue #1880)",
          { repo, prNumber, checkName, signature, dependsOn: deferral.ref },
        );
        return {
          ok: true,
          value: {
            processed: false,
            changesPushed: false,
            annotationCount: annotations.length,
            retryCount: newRetryCount,
            summary:
              `PR #${prNumber} (${checkName}) — the base-branch deferral to ` +
              `${deferral.ref} could not be posted; nothing was recorded`,
          },
        };
      }
      return {
        ok: true,
        value: {
          processed: true,
          changesPushed: false,
          annotationCount: annotations.length,
          retryCount: newRetryCount,
          summary: `deferred: depends on ${deferral.ref}`,
        },
      };
    }

    if (deferral.kind === "unverified") {
      // Issue #4680: the hold marker is the record the next scan counts, so it
      // must exist before the comment says the claim is held. It is built from
      // the head this run read, and it charges no attempt: the fleet-wide cap
      // is untouched, and the hold bound lives in _resolveBaseBranchDeferral.
      const holdMarker = _buildAttemptMarker({
        charge: true,
        signature,
        checkName,
        head: beforeSha,
        attempt: attemptCount + 1,
        outcome: "base-unverified",
        repo,
        prNumber,
        logger,
      });
      // Without a marker the hold could not be recorded, so it is not posted:
      // _buildAttemptMarker has already named why, and the ordinary path below
      // takes the claim instead.
      if (holdMarker !== undefined) {
        logger.warn(
          "CI-fix base-branch claim could not be verified — holding the " +
            "failure without charging an attempt (Issue #4680)",
          {
            repo,
            prNumber,
            checkName,
            signature,
            baseRef: input.baseRef,
            state: deferral.state,
            reason: deferral.reason,
            dependsOn: deferral.ref,
          },
        );
        const posted = await replyToComment(
          repo,
          prNumber,
          `${verbatimBody ?? response.body}\n\n` +
            `${_unverifiedBaseParagraph(deferral)}\n\n${holdMarker}`,
          deps,
        );
        if (!posted) {
          logger.error(
            "The base-branch hold comment could not be posted, so the hold " +
              "was not recorded — reporting the run as unprocessed so the " +
              "next scan retries (Issue #4680)",
            { repo, prNumber, checkName, signature, dependsOn: deferral.ref },
          );
          return {
            ok: true,
            value: {
              processed: false,
              changesPushed: false,
              annotationCount: annotations.length,
              retryCount: newRetryCount,
              summary:
                `PR #${prNumber} (${checkName}) — the base-branch hold on ` +
                `${deferral.ref} could not be posted; nothing was recorded`,
            },
          };
        }
        return {
          ok: true,
          value: {
            processed: true,
            changesPushed: false,
            annotationCount: annotations.length,
            retryCount: newRetryCount,
            summary:
              `base-branch claim unverified (${deferral.state}) — no fix ` +
              "attempt charged",
          },
        };
      }
    }

    // A repeat "no change required" for the same failure appends **this
    // run's own words** and its marker to the comment already carrying the
    // diagnosis, rather than posting a second copy — one CI-fix comment per
    // failure signature per pull request, fleet-wide. The new head can
    // genuinely produce a different reading, so the agent's message is
    // carried over rather than assumed unchanged (Issue #1876).
    const editedInPlace = attemptMarker !== undefined &&
        priorNoChange !== undefined
      ? await _appendAttemptInPlace({
        repo,
        prNumber,
        record: priorNoChange,
        markerState,
        marker: attemptMarker,
        attempt: attemptCount + 1,
        head: beforeSha,
        diagnosis: verbatimBody ?? response.reason ?? response.body,
        processorDeps,
      })
      : false;

    if (editedInPlace) {
      // The explanation is the comment just edited, so nothing is posted.
      // No label is applied here either: `needs-human` belongs to the
      // `escalateToHuman` chokepoint (Issue #2202), which the run that first
      // posted this diagnosis already went through when it escalated at all
      // — only a secret in the base branch's history does (Issue #4304).
      logger.info(
        "CI-fix reply appended to the existing comment — no second copy, " +
          "no second escalation (Issue #1879)",
        { repo, prNumber, checkName, signature },
      );
    } else if (response.addNeedsHuman) {
      // Issue #2211: route via the shared escalateToHuman helper so the
      // `needs-human` label and the explanation comment are applied
      // atomically through a single chokepoint. Since Issue #4304 only the
      // history-rewrite arm reaches here: a secret already in the base
      // branch's history needs a credential rotation, a kept hard stop.
      const escalationGhFn = processorDeps.ghCommandFn ??
        deps.github.runGhCommand;
      await escalateToHuman({
        ghClient: createGhEscalationClient(escalationGhFn),
        repo,
        target: { kind: "pr", number: prNumber },
        needsHumanLabel: "needs-human",
        heading: "CI failure needs human attention",
        reason: (verbatimBody ?? response.reason ?? response.body) +
          markerSuffix,
        // The nextStep is the worker's own instruction to the reviewer, not
        // the agent's report — the history-rewrite arm's "rotate the
        // credential" guidance must survive an agent message replacing the
        // reason.
        nextStep: response.nextStep ?? PR_ESCALATION_NEXT_STEP,
        // Issue #4304: stall repair lifts every other `needs-human`; this
        // marker is how it recognises the credential rotation it must not.
        dedupKey: `history-rewrite:${signature}`,
        ensureLabelColour: "d4c5f9",
        ensureLabelDescription:
          "Worker could not produce a fix; human review required",
        deps: { github: { ensureLabelExists: deps.github.ensureLabelExists } },
        logger,
      });
    } else {
      await replyToComment(
        repo,
        prNumber,
        (verbatimBody ?? response.body) + markerSuffix,
        deps,
      );
    }

    // Issue #4304: the worker re-runs the failing check itself rather than
    // asking a reviewer to. A repeat failure comes back as a fresh check run,
    // so the next scan retries from this diagnosis, and the fleet-wide
    // attempt cap above — which abandons and redoes the issue — bounds it.
    // The one escalation left (a secret already in the base branch's
    // history) is not something a re-run can clear.
    // Issue #4424: a merge-queue removal has no check run to re-run.
    if (!response.addNeedsHuman && !isMergeQueueCheckId(checkRunId)) {
      const rerunResult = await rerunFailedJobsOfCheck({
        repo,
        prNumber,
        checkId: checkRunId,
        fleetMarkers: markerState.markers,
        ghCommandFn: processorDeps.ghCommandFn ?? deps.github.runGhCommand,
        logger,
      });
      if (
        rerunResult.outcome === "permanent-refusal" ||
        rerunResult.outcome === "already-refused"
      ) {
        await pushFreshCiAfterRerunRefusal({
          input,
          processorDeps,
          markers: markerState.markers,
          headSha: beforeSha,
          gated: fixBranch !== undefined,
        });
      }
    }
  }

  // The attempt is recorded by the marker the comment above carries — there
  // is no host-local file to write (Issue #1879).
  const autoFixAttemptCount = attemptMarker === undefined
    ? attemptCount
    : attemptCount + 1;

  logger.info("CI fix processing complete", {
    repo,
    prNumber,
    changesPushed: actuallyPushed,
    annotationCount: annotations.length,
    retryCount: newRetryCount,
    signature,
    autoFixAttempt: autoFixAttemptCount,
    maxAutoFixAttempts,
  });

  return {
    ok: true,
    value: {
      processed: true,
      changesPushed: actuallyPushed,
      annotationCount: annotations.length,
      retryCount: newRetryCount,
      summary: actuallyPushed
        ? milestoneFixPr
          ? `Pushed CI fix for PR #${prNumber} (${checkName}, attempt ${newRetryCount}/${maxCiRetries}) via fix PR #${milestoneFixPr.number}`
          : `Pushed CI fix for PR #${prNumber} (${checkName}, attempt ${newRetryCount}/${maxCiRetries})`
        : milestoneFixPrError !== undefined
        ? `Fixed CI failure for PR #${prNumber} (${checkName}) but could not raise the milestone-fix PR: ${milestoneFixPrError}`
        : hasChanges
        ? `Fixed CI failure for PR #${prNumber} (${checkName}) but failed to push`
        : `Reviewed CI failure for PR #${prNumber} (${checkName}) — no changes needed`,
    },
  };
}

// ---------------------------------------------------------------------------
// Fleet-wide attempt markers (Issue #1879)
// ---------------------------------------------------------------------------

/**
 * Build the marker recording this attempt, or explain why there is none.
 *
 * Two reasons produce no marker, and they are not the same thing:
 * an `infrastructure` failure is deliberately **not charged** (a runner blip
 * says nothing about the worker's ability to fix the code), while an
 * unreadable head SHA is a **fault** — the attempt really happened and will
 * go uncounted — so it is logged as an error rather than passed over.
 */
function _buildAttemptMarker(opts: {
  charge: boolean;
  signature: string;
  checkName: string;
  head: string | undefined;
  attempt: number;
  outcome: CiFixAttemptOutcome;
  repo: string;
  prNumber: number;
  logger: Logger;
}): string | undefined {
  if (!opts.charge) return undefined;
  if (opts.head === undefined) {
    opts.logger.error(
      "The PR head SHA could not be read, so this CI-fix attempt records no " +
        "marker and does not count against the fleet-wide cap (Issue #1879)",
      { repo: opts.repo, prNumber: opts.prNumber, signature: opts.signature },
    );
    return undefined;
  }
  try {
    return buildCiFixAttemptMarker({
      signature: opts.signature,
      checkName: opts.checkName,
      head: opts.head,
      attempt: opts.attempt,
      outcome: opts.outcome,
    });
  } catch (error: unknown) {
    opts.logger.error(
      "Could not build the CI-fix attempt marker — this attempt does not " +
        "count against the fleet-wide cap (Issue #1879)",
      {
        repo: opts.repo,
        prNumber: opts.prNumber,
        signature: opts.signature,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return undefined;
  }
}

/**
 * Append this attempt to the comment that already carries the diagnosis.
 *
 * @returns `true` when the edit landed — the caller then posts nothing.
 *   `false` when it could not, so the diagnosis is posted as a fresh comment
 *   rather than lost.
 */
async function _appendAttemptInPlace(opts: {
  repo: string;
  prNumber: number;
  record: CiFixAttemptRecord;
  markerState: PrCiFixMarkerState;
  marker: string;
  attempt: number;
  head: string | undefined;
  /** This run's own reading of the failure, carried over verbatim. */
  diagnosis: string;
  processorDeps: CiProcessorDeps;
}): Promise<boolean> {
  const { logger, deps } = opts.processorDeps;
  const original = opts.markerState.comments.find(
    (comment) => comment.id === opts.record.commentId,
  );
  if (original === undefined) {
    logger.warn(
      "The existing CI-fix comment could not be re-read — posting a fresh " +
        "comment instead (Issue #1879)",
      {
        repo: opts.repo,
        prNumber: opts.prNumber,
        commentId: opts.record.commentId,
      },
    );
    return false;
  }

  const where = opts.head === undefined
    ? "a new head"
    : `\`${opts.head.slice(0, 7)}\``;
  const note = `---\n\n**Attempt ${opts.attempt} — ${where}:** the same ` +
    `failure, no change pushed.\n\n${opts.diagnosis.trim()}`;
  const client = deps.github.createClient(logger);
  if (typeof client.updateComment !== "function") {
    logger.error(
      "This GitHub client cannot edit comments, so the repeat CI-fix " +
        "diagnosis is posted as a fresh comment (Issue #1879)",
      { repo: opts.repo, prNumber: opts.prNumber },
    );
    return false;
  }
  try {
    await client.updateComment(
      opts.repo,
      opts.record.commentId,
      appendAttemptToComment(original.body, note, opts.marker),
    );
    logger.info(
      "Appended the CI-fix attempt to the existing comment (Issue #1879)",
      {
        repo: opts.repo,
        prNumber: opts.prNumber,
        commentId: opts.record.commentId,
        attempt: opts.attempt,
      },
    );
    return true;
  } catch (error: unknown) {
    logger.error(
      "Could not append the CI-fix attempt to the existing comment — " +
        "posting a fresh comment instead (Issue #1879)",
      {
        repo: opts.repo,
        prNumber: opts.prNumber,
        commentId: opts.record.commentId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Post-Claude quality check (Issue #1456)
// ---------------------------------------------------------------------------

/** Result of the post-Claude quality check phase. */
interface PostClaudeQualityResult {
  /** A capped retry must not publish its partial work. */
  turnLimitFailure?: Error;
  /** Whether a new commit was created during the quality phase. */
  committedChanges: boolean;
}

/**
 * Run the post-Claude quality check (Issue #1456).
 *
 * Mirrors the shell `work_on_ci_failure` behaviour:
 * 1. Check for uncommitted changes via `git status --porcelain`. If none,
 *    return immediately.
 * 2. Run the repository's configured quality command (`quality_command`,
 *    default `./quality.sh`) via {@link runQualityGateCheck}, in the PR
 *    checkout, to verify the fix. `skip_quality_check` skips this step.
 * 3. On a fixable failure, give Claude a single retry with the failure output.
 * 4. Stage and commit any remaining uncommitted changes so the push step
 *    includes them. Worker-owned state files (e.g. `.pr_response_message`) are
 *    unstaged and the pre-commit safety gate runs before the commit (Issue
 *    #4394).
 *
 * Errors here are logged but do not abort the CI fix — the push logic that
 * follows will surface any real problems.
 */
async function _runPostClaudeQualityCheck(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
  codegraph: CodegraphRun,
  /** The run's Graft tools (Issue #2314), handed to the retry as well. */
  graft: GraftRun,
  /** The run's RTK hook (Issue #2384), handed to the retry as well. */
  rtk: RtkRun,
  /** Issue #3404: collects the retry's stats for the run's USD figure. */
  runStatsSink: (RunStats | undefined)[],
  lifecycleStatsSink: (RunStats | undefined)[],
  /** The ref the retry's own pushes compare a CI cargo failure against. */
  ciCargoCompareRef: string,
): Promise<PostClaudeQualityResult> {
  const {
    logger,
    deps,
    workDir,
    claudeTimeout = DEFAULT_CLAUDE_TIMEOUT,
    claudeNoOutputTimeout = DEFAULT_CLAUDE_NO_OUTPUT_TIMEOUT,
    maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
    repoConfigs,
    qualityGateFn,
  } = processorDeps;
  const cwd = workDir;

  // Step 1: Detect uncommitted changes
  const statusResult = await deps.git.runGitCommand(
    ["status", "--porcelain"],
    { cwd },
  );
  if (!statusResult.ok || statusResult.value.code !== 0) {
    const err = statusResult.ok
      ? statusResult.value.stderr.trim()
      : statusResult.error.message;
    logger.warn("Failed to check git status for post-Claude quality check", {
      error: err,
    });
    return { committedChanges: false };
  }
  if (statusResult.value.stdout.trim().length === 0) {
    logger.debug(
      "No uncommitted changes after Claude — skipping post-Claude quality check",
    );
    return { committedChanges: false };
  }

  logger.info("Running post-Claude quality check on uncommitted changes", {
    repo: input.repo,
    prNumber: input.prNumber,
  });

  // Step 2: Run quality gate (native or Docker via quality_gate_phase)
  const qualityFn = qualityGateFn ?? runQualityGateCheck;
  const qualityCommand =
    getRepoConfig(repoConfigs, input.repo, "qualityCommand") || "./quality.sh";
  let qualityResult: QualityGateRunResult;
  if (getRepoConfig(repoConfigs, input.repo, "skipQualityCheck") === "true") {
    logger.info(
      "skip_quality_check is set — skipping post-Claude quality check",
      { repo: input.repo, prNumber: input.prNumber },
    );
    qualityResult = { action: "skipped", qualityOutput: "" };
  } else {
    try {
      qualityResult = await qualityFn({
        repo: input.repo,
        qualityScript: qualityCommand,
        repoConfigs,
        cwd,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        "Quality gate threw during post-Claude check — continuing to commit",
        {
          error: message,
        },
      );
      qualityResult = { action: "passed", qualityOutput: "" };
    }
  }

  // Step 3: If fixable, give Claude one more attempt
  if (qualityResult.action === "failed_fixable") {
    logger.warn(
      "Post-Claude quality check failed — giving Claude a second attempt",
      {
        repo: input.repo,
        prNumber: input.prNumber,
      },
    );
    const retryPrompt = qualityResult.retryPrompt ??
      buildRetryPrompt(
        qualityResult.qualityOutput,
        100,
        undefined,
        qualityCommand,
      );
    // The same TokenEconomizer launch as the first attempt (Issue #4956): the
    // retry is the CI-fix agent's own second spawn, in the same checkout.
    const tokenEconomizer = processorDeps.tokenEconomizer
      ? await tokenEconomizerSpawnOptions({
        config: processorDeps.tokenEconomizer,
        pluginDir: processorDeps.deps.claude.tokenEconomizerPluginDir,
        workDir: processorDeps.workRoot,
        repo: input.repo,
        runKind: "ci-fix",
        subject: `${input.repo} PR #${input.prNumber}`,
        logger,
      })
      : {};
    const retryResult = await deps.claude.runClaudeWithRetry(
      {
        // The same index the first attempt was handed (Issue #2160) — it is
        // the same checkout, and re-indexing it would spend the budget twice.
        // The same RTK hook too (Issue #2384): the retry is its own spawn,
        // and a spawn without `--settings` would run unfiltered.
        prompt: rtk.applyPrompt(
          graft.applyPrompt(codegraph.applyPrompt(retryPrompt)),
        ),
        timeoutSeconds: claudeTimeout,
        noOutputTimeout: claudeNoOutputTimeout,
        phase: "ci_fix",
        captureInvocationStats: true,
        repo: input.repo,
        cwd,
        logger,
        ciCargoCompareRef,
        ...graft.mcpConfigOption(
          codegraph.mcpConfig(browserGranted(repoConfigs, input.repo)),
        ),
        ...settingsJsonOption(undefined, rtk.hookSettings()),
        ...tokenEconomizer,
      },
      { maxRetries: maxRateLimitRetries },
    );
    if (retryResult.ok) runStatsSink.push(retryResult.value.runStats);
    lifecycleStatsSink.push(
      ...(retryResult.ok
        ? retryResult.value.invocationStats ?? [retryResult.value.runStats]
        : [undefined]),
    );
    if (retryResult.ok) codegraph.record(retryResult.value.runStats);
    if (retryResult.ok) graft.record(retryResult.value.runStats);
    // Re-read against the first baseline, so the figure covers both spawns.
    await rtk.record();
    if (!retryResult.ok && retryResult.error instanceof AgentTurnLimitError) {
      return { committedChanges: false, turnLimitFailure: retryResult.error };
    }
    if (!retryResult.ok) {
      logger.warn(
        "Claude quality retry failed — committing any remaining changes anyway",
        {
          error: retryResult.error.message,
        },
      );
    }
  } else if (
    qualityResult.action !== "passed" && qualityResult.action !== "skipped"
  ) {
    logger.warn("Post-Claude quality check reported non-fixable failure", {
      action: qualityResult.action,
    });
  }

  // Step 4: Commit any remaining changes
  const recheckResult = await deps.git.runGitCommand(
    ["status", "--porcelain"],
    { cwd },
  );
  if (!recheckResult.ok || recheckResult.value.code !== 0) {
    return { committedChanges: false };
  }
  if (recheckResult.value.stdout.trim().length === 0) {
    return { committedChanges: false };
  }

  const addResult = await deps.git.runGitCommand(["add", "-A"], { cwd });
  if (!addResult.ok || addResult.value.code !== 0) {
    const err = addResult.ok
      ? addResult.value.stderr.trim()
      : addResult.error.message;
    logger.warn("Failed to stage remaining post-Claude changes", {
      error: err,
    });
    return { committedChanges: false };
  }

  // Issue #4394: worker-owned state files must not reach the commit, and the
  // pre-commit safety gate must still see what is staged. On failure the
  // working tree is left alone — `.pr_response_message` must stay on disk for
  // `readPrResponseMessage`, which reads it after the push.
  const stateResult = await unstageStateAndAssertSafe({ cwd });
  if (!stateResult.ok) {
    logger.warn(
      "Failed to unstage worker state / safety gate for post-Claude changes",
      { error: stateResult.error.message },
    );
    return { committedChanges: false };
  }
  if (stateResult.value.remainingStaged === 0) {
    logger.debug(
      "Only worker-owned state files changed after Claude — nothing to commit",
    );
    return { committedChanges: false };
  }

  const commitMessage =
    `Fix CI failure: ${input.checkName}\n\nAutomated post-quality commit for PR #${input.prNumber}.`;
  const commitResult = await deps.git.runGitCommand(
    ["commit", "-m", commitMessage],
    { cwd },
  );
  if (!commitResult.ok || commitResult.value.code !== 0) {
    const err = commitResult.ok
      ? commitResult.value.stderr.trim()
      : commitResult.error.message;
    logger.warn("Failed to commit remaining post-Claude changes", {
      error: err,
    });
    return { committedChanges: false };
  }

  logger.info("Committed post-Claude quality changes", {
    repo: input.repo,
    prNumber: input.prNumber,
  });
  return { committedChanges: true };
}

// ---------------------------------------------------------------------------
// PR failure action integration (Issue #1893)
// ---------------------------------------------------------------------------

/** A resolved CI log excerpt. */
interface CiLogExcerptOutcome {
  /** Rendered Markdown excerpt, or `""` when none could be fetched. */
  excerpt: string;
}

/**
 * Resolve the CI log excerpt fed into the `{{PR_FAILURE_ACTIONS}}` prompt
 * slot (Issues #3580, #3579).
 *
 * A repo's configured CI providers win when they produce an excerpt;
 * otherwise the registry's fall-back — the built-in GitHub Actions
 * provider — runs, so every repo gets real job logs with zero
 * configuration. The chosen provider id is always logged, making a silent
 * fall-through to annotation-only diagnosis visible in the worker log.
 *
 * A configured provider's credentials or target failure (401/403/404) is
 * logged with its remediation and falls through to the built-in provider
 * like any other failure (Issue #4304) — the fix proceeds on whatever
 * evidence remains, never parked for a human to fix the credentials.
 */
async function _resolveCiLogExcerpt(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
): Promise<CiLogExcerptOutcome> {
  const { logger } = processorDeps;

  // Issue #4424: a merge-queue removal has no Actions job or check run behind
  // its synthetic id, so no log provider is asked for one (it would 404).
  if (isMergeQueueCheckId(input.checkRunId)) return { excerpt: "" };

  const configured = await _runConfiguredPrFailureActions(
    input,
    processorDeps,
  );
  if (configured.excerpt !== "") {
    logger.info("CI log provider selected", {
      repo: input.repo,
      prNumber: input.prNumber,
      provider: "pr-failure-actions",
    });
    return configured;
  }

  const ctx: CiFailureContext = {
    repo: input.repo,
    prNumber: input.prNumber,
    checkName: input.checkName,
    checkRunId: input.checkRunId,
    ...(input.targetUrl !== undefined ? { targetUrl: input.targetUrl } : {}),
    ghFn: processorDeps.ghCommandFn ?? processorDeps.deps.github.runGhCommand,
    ...(processorDeps.actionsLogFn !== undefined
      ? { actionsLogFn: processorDeps.actionsLogFn }
      : {}),
  };
  const provider = resolveCiLogProvider(ctx);

  let outcome;
  try {
    outcome = await provider.fetchLog(ctx);
  } catch (err) {
    // Providers capture their own failures, so this catch handles only
    // programmer errors. Log loudly and continue without an excerpt.
    logger.warn("CI log provider threw — no CI log excerpt", {
      repo: input.repo,
      prNumber: input.prNumber,
      provider: provider.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { excerpt: "" };
  }

  if (outcome.ok && outcome.value.logText !== "") {
    logger.info("CI log provider selected", {
      repo: input.repo,
      prNumber: input.prNumber,
      provider: provider.id,
      jobId: outcome.value.buildId,
      excerptBytes: outcome.value.logText.length,
    });
    return {
      excerpt: formatPrFailureActionsExcerpt([
        { providerId: provider.id, ok: true, excerpt: outcome.value },
      ]),
    };
  }

  logger.warn("No CI log provider produced an excerpt", {
    repo: input.repo,
    prNumber: input.prNumber,
    checkName: input.checkName,
    provider: provider.id,
    reason: outcome.ok ? "provider returned an empty excerpt" : outcome.error,
  });

  // The registry fall-back only ever reaches the built-in GitHub Actions
  // provider — a configured provider is tried first, above — and `gh` auth
  // failures are surfaced elsewhere, so nothing here is an access failure.
  return { excerpt: "" };
}

/**
 * Run the per-repo CI providers (if any) and return the rendered
 * Markdown excerpt for substitution into the ci_fix v6 prompt.
 *
 * Tolerant of every failure mode:
 * - Returns `""` when the repo configures no CI providers.
 * - Returns `""` when `getCiProviders` throws on malformed config
 *   (logged at warn level so the operator can see the parse error).
 * - Returns `""` when the dispatcher returns errors for every provider
 *   (also logged at warn level).
 * - Never throws — the CI fix flow continues with the unchanged prompt.
 */
async function _runConfiguredPrFailureActions(
  input: CiFixInput,
  processorDeps: CiProcessorDeps,
): Promise<CiLogExcerptOutcome> {
  const { logger, repoConfigs, prFailureActionsFn, prFailureActionsFetchFn } =
    processorDeps;

  let providers;
  try {
    providers = getCiProviders(repoConfigs, input.repo);
  } catch (err) {
    logger.warn(
      "Failed to load CI provider config — continuing without dispatcher",
      {
        repo: input.repo,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { excerpt: "" };
  }

  if (providers.length === 0) {
    return { excerpt: "" };
  }

  // Synthesise a single FailedCiCheck describing the check we are
  // currently fixing. Each provider matches it against its configured
  // `checkNamePattern` to locate the upstream build.
  const failedCheck: FailedCiCheck = {
    repo: input.repo,
    prNumber: input.prNumber,
    branchName: input.branchName,
    checkId: input.checkRunId,
    checkName: input.checkName,
    encodedAnnotations: input.encodedAnnotations,
    ...(input.targetUrl !== undefined ? { targetUrl: input.targetUrl } : {}),
  };

  const dispatcher = prFailureActionsFn ?? runPrFailureActions;
  let results: PrFailureActionResult[];
  try {
    results = await dispatcher({
      repo: input.repo,
      prNumber: input.prNumber,
      failedChecks: [failedCheck],
      providers,
      ghFn: processorDeps.ghCommandFn ?? processorDeps.deps.github.runGhCommand,
      ...(processorDeps.actionsLogFn !== undefined
        ? { actionsLogFn: processorDeps.actionsLogFn }
        : {}),
      ...(prFailureActionsFetchFn !== undefined
        ? { fetchFn: prFailureActionsFetchFn }
        : {}),
      logger,
    });
  } catch (err) {
    // The dispatcher captures action-level failures internally so this
    // catch handles only programmer errors. Log and continue.
    logger.warn(
      "PR failure action dispatcher threw — continuing without excerpt",
      {
        repo: input.repo,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return { excerpt: "" };
  }

  const successes = results.filter((r) => r.ok);
  if (successes.length === 0) {
    // A credentials or job-path failure is named in the log with its
    // remediation so the operator can act on it (Issue #3583), but the fix
    // is not stopped for it: the built-in Actions provider and the check's
    // annotations are still evidence to fix from (Issue #4304).
    const accessDiagnosis = _classifyAccessFailures(results, providers);
    logger.warn(
      "All configured PR failure actions errored — proceeding with unchanged CI fix prompt",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        attempted: results.length,
        ...(accessDiagnosis
          ? {
            accessStatus: accessDiagnosis.status,
            accessSummary: accessDiagnosis.summary,
            remediation: accessDiagnosis.remediation,
          }
          : {}),
      },
    );
    return { excerpt: "" };
  }

  return { excerpt: formatPrFailureActionsExcerpt(results) };
}

/**
 * Find the first credentials or target failure among the failed provider
 * results (Issue #3583, de-vendored by Issue #986).
 *
 * Applies to **every** configured provider rather than one named vendor:
 * the HTTP status a provider reports means the same thing whoever it came
 * from, and core has no business knowing which providers exist. Returns
 * `undefined` when every failure is something else — a malformed response,
 * a 5xx, an unmatched check — so those keep the existing tolerant
 * "continue without an excerpt" behaviour.
 */
function _classifyAccessFailures(
  results: readonly PrFailureActionResult[],
  providers: readonly CiProviderConfig[],
): CiLogAccessDiagnosis | undefined {
  for (const result of results) {
    if (result.ok) continue;
    const target = providers.find((p) => p.provider === result.providerId)
      ?.jobPath ?? "the configured target";
    const diagnosis = classifyCiLogAccessError(
      result.error,
      result.providerId,
      target,
    );
    if (diagnosis) return diagnosis;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reply helper
// ---------------------------------------------------------------------------

async function replyToComment(
  repo: string,
  prNumber: number,
  message: string,
  deps: WorkerDeps,
): Promise<boolean> {
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      message,
    ]);
    return true;
  } catch {
    // Comment failure is non-critical to the fix itself — the code change is
    // already pushed. A caller whose **record** is the comment (the
    // base-branch deferral, Issue #1880) must not read this as success, so
    // the outcome is returned rather than swallowed.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Human gate (Issue #2727)
// ---------------------------------------------------------------------------

/** Inputs for {@link _parkHumanGate}. */
interface HumanGateOptions {
  repo: string;
  prNumber: number;
  /** Raw check name — the marker builder sanitises it itself. */
  checkName: string;
  /** Inert check name for the comment prose (Issue #2260). */
  safeCheckName: string;
  /** The step the classifier extracted, already neutralised and bounded. */
  humanStep: string | undefined;
  /** The head the gate was confirmed on; `undefined` when unreadable. */
  head: string | undefined;
  /** The pull request's markers, read successfully by the caller. */
  markerState: PrCiFixMarkerState;
  deps: WorkerDeps;
  logger: Logger;
}

/** Label a human-gated PR `needs-human`, the hands-off label (owner rule 2026-11-01). */
const HUMAN_GATE_HOLD_LABEL = "needs-human";

/**
 * Hold a human-gated PR for a person: label it `needs-human`, which every
 * lane (conflict, CI fix, review feedback, branch updates, the babysitter)
 * reads as hands off. Re-asserted on every pass, so a label removed while the
 * gate still fails comes back. A failure is logged loudly; the gate comment
 * is still the record, and the next pass retries the label.
 */
async function _holdHumanGatedPr(
  repo: string,
  prNumber: number,
  checkName: string,
  deps: WorkerDeps,
  logger: Logger,
): Promise<void> {
  try {
    await deps.github.ensureLabelExists(
      repo,
      HUMAN_GATE_HOLD_LABEL,
      "d4c5f9",
      "Waiting on a person; the fleet leaves this alone",
    );
    await deps.github.createClient(logger).addLabel(
      repo,
      prNumber,
      HUMAN_GATE_HOLD_LABEL,
    );
  } catch (error: unknown) {
    logger.error(
      "Could not label the human-gated PR needs-human, so other lanes may " +
        "still work it until the next pass retries",
      {
        repo,
        prNumber,
        checkName,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }
}

/**
 * Park a human-gate check: post its one comment, or — when the fleet already
 * has — re-stamp that comment's marker with this head (PR #2762), so the
 * scanner parks the check on this head and no other.
 *
 * `processed` is true only when the gate is positively recorded on the pull
 * request — a marker already there, or the comment just posted. Every other
 * outcome is logged as an error and returns `processed: false`, so the next
 * scan retries rather than recording a silent success.
 */
async function _parkHumanGate(
  options: HumanGateOptions,
): Promise<{ processed: boolean; summary: string }> {
  const { repo, prNumber, checkName, head, markerState, logger } = options;

  const announced = findHumanGate(markerState.markers, checkName);
  if (announced !== undefined && announced.head === head) {
    logger.info(
      "CI check is a human gate the fleet has already announced on this " +
        "head — posting nothing (Issue #2727)",
      { repo, prNumber, checkName },
    );
    return { processed: true, summary: "human gate already announced" };
  }
  if (announced !== undefined) {
    return await _restampHumanGate(options, announced.commentId);
  }

  if (!markerState.markers.fleetResolved) {
    // Without attribution no gate marker can be read back, so posting would
    // repeat the comment on every pass. The readPrCiFixMarkers error already
    // names the configuration that restores it.
    logger.error(
      "Human-gate check not announced: the fleet login set is empty, so the " +
        "one-comment rule cannot be held (Issue #2727)",
      { repo, prNumber, checkName },
    );
    return {
      processed: false,
      summary: "human gate not announced — fleet identity unresolved",
    };
  }

  let marker: string;
  try {
    marker = buildCiHumanGateMarker({ checkName, head });
  } catch (error: unknown) {
    logger.error(
      "Could not build the human-gate marker, so the gate comment was not " +
        "posted (Issue #2727)",
      {
        repo,
        prNumber,
        checkName,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return {
      processed: false,
      summary: "human gate not announced — marker could not be built",
    };
  }

  const body = buildHumanGateComment({
    safeCheckName: options.safeCheckName,
    // The classifier always sets a non-empty step for this category.
    humanStep: options.humanStep ?? "(the check named no step)",
    marker,
  });
  // A new outbound sink redacts its own text (SECURITY.md).
  if (
    !await replyToComment(repo, prNumber, redactSecrets(body), options.deps)
  ) {
    // The comment IS the record: without it the next pass must try again.
    logger.error(
      "The human-gate comment could not be posted, so the gate was not " +
        "recorded — reporting the run as unprocessed so the next scan " +
        "retries (Issue #2727)",
      { repo, prNumber, checkName },
    );
    return {
      processed: false,
      summary: "human-gate comment could not be posted; nothing was recorded",
    };
  }

  logger.info("Human-gate check announced once (Issue #2727)", {
    repo,
    prNumber,
    checkName,
  });
  return { processed: true, summary: "human gate announced" };
}

/**
 * Move an existing gate comment's marker to this head, editing it in place so
 * the pull request still carries one gate comment (PR #2762).
 *
 * Every failure returns `processed: false` and is logged as an error: the
 * scanner then re-selects the check next cycle rather than trusting a marker
 * from a head the gate was never confirmed on.
 */
async function _restampHumanGate(
  options: HumanGateOptions,
  commentId: number,
): Promise<{ processed: boolean; summary: string }> {
  const { repo, prNumber, checkName, head, markerState, deps, logger } =
    options;
  const fail = (message: string, error?: unknown) => {
    logger.error(message, {
      repo,
      prNumber,
      checkName,
      commentId,
      ...(error === undefined ? {} : {
        error: error instanceof Error ? error.message : String(error),
      }),
    });
    return {
      processed: false,
      summary: "human gate still shut; its marker could not move to this head",
    };
  };

  if (head === undefined) {
    return fail(
      "Human gate already announced, but the PR head SHA could not be read, " +
        "so its marker was not moved to this head (PR #2762)",
    );
  }
  const original = markerState.comments.find((c) => c.id === commentId);
  if (original === undefined) {
    return fail(
      "Human gate already announced, but its comment could not be re-read, " +
        "so its marker was not moved to this head (PR #2762)",
    );
  }
  const client = deps.github.createClient(logger);
  if (typeof client.updateComment !== "function") {
    return fail(
      "This GitHub client cannot edit comments, so the human-gate marker " +
        "was not moved to this head (PR #2762)",
    );
  }
  try {
    const marker = buildCiHumanGateMarker({ checkName, head });
    await client.updateComment(
      repo,
      commentId,
      restampHumanGateMarker(original.body, marker),
    );
  } catch (error: unknown) {
    return fail(
      "Could not move the human-gate marker to this head (PR #2762)",
      error,
    );
  }
  logger.info(
    "Human gate still shut on a new head — marker re-stamped in place, no " +
      "new comment (PR #2762)",
    { repo, prNumber, checkName, commentId },
  );
  return { processed: true, summary: "human gate re-confirmed on this head" };
}

// ---------------------------------------------------------------------------
// Base-branch deferral (Issue #1880)
// ---------------------------------------------------------------------------

/** What {@link _resolveBaseBranchDeferral} decided. */
type BaseBranchDeferral =
  /** Not a deferral — run the ordinary no-changes path (and charge it). */
  | { kind: "none" }
  /** Verified red base: post the diagnosis once with `marker`, charge nothing. */
  | { kind: "defer"; ref: string; marker: string }
  /** The fleet already deferred this failure — post nothing. */
  | { kind: "already-deferred"; ref: string }
  /**
   * The base-branch claim could not be verified (Issue #4680): the base has no
   * run of this check from the same workflow, its run is stale, or it could
   * not be read; or the base run is red but its log could not be read or
   * compared with this pull request's failure. Post the diagnosis with a hold
   * marker; charge no attempt and record no deferral. Unknown, not a pass.
   */
  | {
    kind: "unverified";
    state: "no-run" | "stale" | "unavailable";
    ref: string;
    reason: string;
  };

/**
 * How many times one failure may be held as an unverified base-branch claim
 * (Issue #4680). A hold charges no attempt, so this count is the only bound on
 * it; once reached, the failure takes the ordinary charged path.
 */
const MAX_UNVERIFIED_BASE_HOLDS = 2;

/** Inputs for {@link _resolveBaseBranchDeferral}. */
interface BaseBranchDeferralOptions {
  /** The agent's `.pr_response_message`, or `undefined` when it wrote none. */
  customMessage: string | undefined;
  /** Repository in `owner/repo` form. */
  repo: string;
  /** Pull request number. */
  prNumber: number;
  /** The pull request's base branch, when the scan carried one. */
  baseRef: string | undefined;
  /** The failing check run's id, from which its identity is read (Issue #4680). */
  checkRunId: string;
  /**
   * The pull request's head branch. A repair PR for a red default branch is
   * never deferred to its base (Issue #5437).
   */
  branchName: string;
  /** Name of the failing check. */
  checkName: string;
  /** The failure's annotations and log excerpt (Issue #3141). */
  failureText: string;
  /** Failure signature the markers are keyed by. */
  signature: string;
  /** Fleet-authored markers already on the pull request. */
  markers: FleetCiFixMarkers;
  /** Runs a `gh` command. */
  ghCommandFn: (args: string[]) => Promise<string>;
  /**
   * Injectable Actions log provider for the base run's log (Issue #4680).
   * Defaults to {@link fetchGithubActionsLogExcerpt}. Tests inject a fake so
   * no live GitHub API call is made.
   */
  actionsLogFn?: typeof fetchGithubActionsLogExcerpt;
  /** Logger — every refusal to defer names its reason. */
  logger: Logger;
}

/**
 * Decide what a no-changes run's base-branch claim comes to (Issue #1880,
 * re-verified under Issue #4680).
 *
 * The agent's `Depends on owner/repo#N` line is checked against the base
 * branch's own latest run of the **same check from the same workflow**, read
 * through {@link readBaseBranchCheck}. The evidence sorts the claim four ways:
 *
 * - **Verified red** — the base's run failed **and** its log carries this
 *   every comparable pull request failure line (read through {@link compareBaseFailure}):
 *   a deferral, granted only with no prior deferral on an open blocker to
 *   consult. It costs no attempt and no `needs-human`.
 * - **Red for another reason** — the base's run failed but its log carries
 *   fewer than all comparable pull request failure lines, so the claim is not verified as
 *   this failure: the ordinary charged path runs, with no hold.
 * - **Verified green** — the base's run passed: the claim is refuted and the
 *   ordinary charged path runs. A green base is the one reading that proves
 *   the failure is this pull request's.
 * - **Unverified** — no run of this check from the same workflow (a PR-only
 *   check), a run for a commit other than the base head (stale), an unreadable
 *   API or identity, or a red run whose log cannot be read or compared: the
 *   claim is held, charging no attempt. A hold is bounded by
 *   {@link MAX_UNVERIFIED_BASE_HOLDS} per failure; past the bound the ordinary
 *   charged path runs, so the fleet-wide cap still ends the loop.
 *
 * Every other reading (no declaration, no base ref, a dependency-audit check,
 * a marker that would not build) returns `none` and charges an attempt, so an
 * unverifiable claim never parks a pull request for ever. A dependency-audit
 * check is never deferred or held at all (Issue #3141): the pull request can
 * bump the vulnerable package itself. A repair pull request for a red default
 * branch (head branch `fix/red-default-branch-*`) also returns `none`, because
 * it exists to fix the base's failure (Issue #5437).
 *
 * @param options - The agent's message, the failure, and the `gh` runner.
 * @returns What the caller should do.
 */
async function _resolveBaseBranchDeferral(
  options: BaseBranchDeferralOptions,
): Promise<BaseBranchDeferral> {
  const {
    customMessage,
    repo,
    prNumber,
    baseRef,
    checkRunId,
    branchName,
    checkName,
    failureText,
    signature,
    markers,
    ghCommandFn,
    actionsLogFn,
    logger,
  } = options;

  if (customMessage === undefined) return { kind: "none" };

  // The pull request is the "self" here, so a `Depends on #<this PR>` line
  // cannot make the pull request its own blocker.
  const blocked = detectBlockedOutcome(customMessage, {
    repo,
    issueNumber: prNumber,
  });
  if (blocked === undefined) return { kind: "none" };

  // A bare `#N` names an issue in the pull request's own repo; the marker and
  // the dependency gate both want the full `owner/repo#N` form.
  const dependency: BlockedDependency = {
    repo: blocked.dependency.repo ?? repo,
    number: blocked.dependency.number,
  };
  const ref = formatDependencyRef(dependency);

  // Issue #3141: refused before the base branch or any prior deferral is
  // consulted. A deferral charges no attempt and pages no human, so an
  // unfixed advisory deferred here could park every open pull request
  // unseen; the ordinary path charges the attempt and the cap escalates it.
  if (isDependencyAuditCheck(checkName, failureText)) {
    const advisory = ADVISORY_ID_PATTERN.exec(failureText)?.[0];
    logger.warn(
      `CI-fix agent declared \`Depends on ${ref}\` for check ` +
        `\`${checkName}\`${advisory ? ` (advisory ${advisory})` : ""}, but ` +
        "a dependency-audit check is never deferred — running the ordinary " +
        "no-changes path (Issue #3141)",
      { repo, prNumber, checkName, advisory, refusedDependsOn: ref },
    );
    return { kind: "none" };
  }

  // Issue #5437: a repair PR exists to fix the red default branch itself, so
  // "red on the base branch too" is the failure it must fix, not a reason to
  // defer it.
  if (branchName.startsWith(RED_DEFAULT_BRANCH_REPAIR_PREFIX)) {
    logger.warn(
      `CI-fix agent declared \`Depends on ${ref}\` for check ` +
        `\`${checkName}\` on the repair PR for a red default branch, but a ` +
        "repair PR is never deferred to its base — running the ordinary " +
        "no-changes path (Issue #5437)",
      { repo, prNumber, checkName, refusedDependsOn: ref },
    );
    return { kind: "none" };
  }

  if (baseRef === undefined || baseRef.trim().length === 0) {
    logger.warn(
      "CI-fix agent declared a base-branch dependency but the scan carried " +
        "no base branch, so the claim could not be verified — running the " +
        "ordinary no-changes path (Issue #1880)",
      { repo, prNumber, checkName, dependsOn: ref },
    );
    return { kind: "none" };
  }

  // Issue #4680: the failing check's identity is read first, so the base branch
  // is asked about this check's own workflow, never a same-named check from
  // another one. An identity that cannot be read is evidence it could not
  // verify, not a verdict on the base.
  const identity = await readCheckIdentity({
    repo,
    checkRunId,
    checkName,
    ghCommandFn,
  });
  const evidence: BaseBranchCheckEvidence = identity.ok
    ? await readBaseBranchCheck({
      repo,
      branch: baseRef,
      failing: identity.value,
      ghCommandFn,
    })
    : {
      state: "unavailable",
      reason: "the failing check's identity could not be read: " +
        identity.error.message,
    };

  if (evidence.state === "unavailable") {
    // Never read as "the base is green": the read failed, which is a fault to
    // surface rather than a verdict to act on.
    logger.error(
      "Could not read the base branch's checks, so a declared base-branch " +
        "failure could not be verified — holding the claim unverified " +
        "(Issue #4680)",
      {
        repo,
        prNumber,
        checkName,
        baseRef,
        dependsOn: ref,
        error: evidence.reason,
      },
    );
  }

  if (evidence.state === "green") {
    // A verified green base refutes the claim: the failure is this pull
    // request's own, so it takes the ordinary charged path.
    logger.info(
      "CI-fix agent declared a base-branch failure but the base branch's " +
        "latest run of this check passed — a verified green base refutes the " +
        "claim, running the ordinary no-changes path (Issue #4680)",
      {
        repo,
        prNumber,
        checkName,
        baseRef,
        dependsOn: ref,
        baseRunId: evidence.runId,
        baseSha: evidence.sha,
      },
    );
    return { kind: "none" };
  }

  if (
    evidence.state === "no-run" || evidence.state === "stale" ||
    evidence.state === "unavailable"
  ) {
    const reason = evidence.state === "no-run"
      ? "the base branch has no completed run of this check from the same " +
        "workflow"
      : evidence.state === "stale"
      ? `the latest run of this check on the base branch is for ` +
        `${evidence.evidenceSha}, not the base head ${evidence.baseSha}`
      : evidence.reason;
    return _holdOrChargeUnverified(options, {
      ref,
      state: evidence.state,
      reason,
    });
  }

  const prior = findDeferral(markers, signature);
  if (prior !== undefined) {
    // Loop guard, mirroring `hasPriorDeferral` in `blocked_deferral.ts`: a
    // deferral holds only while **its own** blocker is open. The question is
    // therefore asked of `prior.dependsOn`, not of the reference this run
    // declared — a prior deferral on a closed blocker did not hold, and
    // deferring again (on the same issue or on a fresh one) would park the
    // pull request for ever with no comment, no attempt and no human. The
    // ordinary path runs instead and the attempt cap escalates it.
    const stillOpen = await _blockerStillOpen({
      ref: prior.dependsOn,
      ghCommandFn,
      repo,
      prNumber,
      logger,
    });
    if (stillOpen === false) {
      logger.warn(
        "The blocking issue this failure was already deferred to is closed " +
          "and the failure is still here — not deferring a second time " +
          "(Issue #1880)",
        {
          repo,
          prNumber,
          checkName,
          signature,
          priorDependsOn: prior.dependsOn,
          dependsOn: ref,
        },
      );
      return { kind: "none" };
    }
    // An unreadable blocker state is already an error in the log; the
    // ordinary path is the loud outcome, so take it rather than parking the
    // pull request on a reading that never arrived.
    if (stillOpen === undefined) return { kind: "none" };
    return { kind: "already-deferred", ref: prior.dependsOn };
  }

  // Issue #4680: a red conclusion is not yet this failure. The base run's log
  // must carry every comparable pull request failure line; if any is missing,
  // the claim is not verified as this failure.
  if (evidence.state === "red") {
    const comparison = await compareBaseFailure({
      repo,
      checkName,
      baseCheckRunId: evidence.runId,
      failureText,
      ghFn: ghCommandFn,
      ...(actionsLogFn !== undefined ? { actionsLogFn } : {}),
    });
    if (comparison.state === "different") {
      logger.info(
        "CI-fix agent declared a base-branch failure and the base branch's " +
          "latest run of this check is red, but its log shows a different " +
          "failure — the claim is not verified as this failure, running the " +
          "ordinary no-changes path (Issue #4680)",
        {
          repo,
          prNumber,
          checkName,
          baseRef,
          dependsOn: ref,
          baseRunId: evidence.runId,
          baseSha: evidence.sha,
        },
      );
      return { kind: "none" };
    }
    if (comparison.state === "unreadable") {
      logger.error(
        "Could not compare the base branch's red run with this pull request's " +
          "failure, so a declared base-branch failure could not be verified — " +
          "holding the claim unverified (Issue #4680)",
        {
          repo,
          prNumber,
          checkName,
          baseRef,
          dependsOn: ref,
          baseRunId: evidence.runId,
          error: comparison.reason,
        },
      );
      return _holdOrChargeUnverified(options, {
        ref,
        state: "unavailable",
        reason: "the red base run's failure could not be compared with this " +
          "pull request's: " + comparison.reason,
      });
    }
    logger.info(
      "CI-fix base-branch failure matches this pull request's failure — the " +
        "base branch's latest run of this check is red for the same reason " +
        "(Issue #4680)",
      {
        repo,
        prNumber,
        checkName,
        baseRef,
        dependsOn: ref,
        baseRunId: evidence.runId,
        matched: comparison.matched.slice(0, 200),
      },
    );
  }

  let marker: string;
  try {
    marker = buildCiFixDeferralMarker({ signature, checkName, dependsOn: ref });
  } catch (error: unknown) {
    // The marker is what the next host reads; without it a deferral would be
    // invisible and repeated on every scan, so an unbuildable marker refuses
    // the deferral rather than posting an unrecorded one.
    logger.error(
      "Could not build the CI-fix deferral marker — running the ordinary " +
        "no-changes path (Issue #1880)",
      {
        repo,
        prNumber,
        checkName,
        dependsOn: ref,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return { kind: "none" };
  }

  return { kind: "defer", ref, marker };
}

/**
 * The hold decision for an unverified base-branch claim (Issue #4680), shared
 * by every unverified reading: no run, a stale run, an unreadable base, and a
 * red base whose log cannot be read or compared. A hold charges no attempt, so
 * only the hold count bounds it.
 *
 * @param options - The deferral's inputs: the markers, the signature and logger.
 * @param held - The claim's reference, the base state and why it is unverified.
 * @returns `unverified` to hold the claim, or `none` for the ordinary path.
 */
function _holdOrChargeUnverified(
  options: BaseBranchDeferralOptions,
  held: {
    ref: string;
    state: "no-run" | "stale" | "unavailable";
    reason: string;
  },
): BaseBranchDeferral {
  const { repo, prNumber, checkName, signature, markers, logger } = options;
  const { ref, state, reason } = held;
  // Without a fleet-resolved tally the hold count is unknowable, and an
  // unbounded hold would repeat on every scan — the ordinary path is the loud
  // outcome.
  if (!markers.fleetResolved) {
    logger.warn(
      "CI-fix base-branch claim could not be verified and the fleet is " +
        "unresolved, so holds cannot be counted — running the ordinary " +
        "no-changes path (Issue #4680)",
      { repo, prNumber, checkName, signature, dependsOn: ref, reason },
    );
    return { kind: "none" };
  }
  const holds = countUnverifiedBaseHolds(markers, signature);
  if (holds >= MAX_UNVERIFIED_BASE_HOLDS) {
    logger.warn(
      "CI-fix base-branch claim is still unverified after " +
        `${holds} holds — running the ordinary charged path, so the ` +
        "attempt cap bounds it (Issue #4680)",
      {
        repo,
        prNumber,
        checkName,
        signature,
        dependsOn: ref,
        state,
        reason,
        holds,
      },
    );
    return { kind: "none" };
  }
  return { kind: "unverified", state, ref, reason };
}

/**
 * The worker's own paragraph saying a base-branch claim was held, not decided
 * (Issue #4680). It follows the agent's diagnosis in the hold comment.
 *
 * @param held - The unverified outcome the hold records.
 * @returns The paragraph, with the reason's comment delimiters defused.
 */
function _unverifiedBaseParagraph(
  held: Extract<BaseBranchDeferral, { kind: "unverified" }>,
): string {
  const reason = neutraliseAgentMarkers(held.reason).text;
  return `The agent reported this failure as pre-existing on the base branch ` +
    `(\`Depends on ${held.ref}\`), but that base-branch claim could not be ` +
    `verified: the base branch's check state is \`${held.state}\` — ` +
    `${reason}. No deferral is recorded, nothing has been deleted, the check ` +
    `has not been marked as passed, and no fix attempt has been charged. A ` +
    `later scan decides the claim again; after ${MAX_UNVERIFIED_BASE_HOLDS} ` +
    `such holds the failure takes the ordinary path, which charges an attempt.`;
}

/**
 * Is the blocking issue still open?
 *
 * @returns `true` when open, `false` when closed, and `undefined` when the
 *   lookup failed — which is reported as an error and never guessed at.
 */
async function _blockerStillOpen(opts: {
  /** The blocker, in the `owner/repo#N` form the marker records. */
  ref: string;
  ghCommandFn: (args: string[]) => Promise<string>;
  repo: string;
  prNumber: number;
  logger: Logger;
}): Promise<boolean | undefined> {
  const { ref, ghCommandFn, repo, prNumber, logger } = opts;
  const blocker = parseBlockerRef(ref);
  if (blocker === null) {
    // `parseCiFixDeferralMarkers` validates the shape, so this is a defect
    // rather than data — it is named, and the caller takes the loud path.
    logger.error(
      "A recorded CI-fix deferral names a dependency that is not in " +
        "`owner/repo#N` form — running the ordinary no-changes path " +
        "(Issue #1880)",
      { repo, prNumber, dependsOn: ref },
    );
    return undefined;
  }
  try {
    // No iteration cache is consulted (see `isBlockerOpen`): a blocker that
    // closed moments ago must read as closed here, not as whatever an
    // earlier scan cached. The same read serves the scanner (Issue #1881).
    return await isBlockerOpen(blocker, ghCommandFn);
  } catch (error: unknown) {
    logger.error(
      "Could not read the state of the issue a prior CI-fix deferral names " +
        "— running the ordinary no-changes path (Issue #1880)",
      {
        repo,
        prNumber,
        dependsOn: ref,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return undefined;
  }
}
