import { AgentTurnLimitError } from "./claude_turn_limit.ts";
/**
 * PR feedback processor (Issue #967).
 *
 * Handles responding to PR review comments by checking out the PR branch,
 * building a feedback prompt, running Claude to fix issues, running a drift
 * check on the push, committing changes, pushing, and replying to the
 * comment.
 *
 * Migrated from work_on_pr_feedback() in issue_worker.sh.
 *
 * Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { redactSecrets } from "./secret_redaction.ts";

import type {
  Logger,
  RepoConfig,
  Result,
  TokenEconomizerConfig,
} from "../types.ts";
import { tokenEconomizerSpawnOptions } from "./token_economizer_plugin.ts";
import {
  fenceUntrustedIssueText,
  generateBoundaryId,
} from "./prompt_delimiter.ts";
import { verifyFeedbackFix } from "./pr_feedback_verifier.ts";
import { browserGranted } from "./browser_grant.ts";
import type { WorkerDeps } from "./issue_worker_wiring.ts";
import {
  prBaseCompareRef,
  prBaseForSync,
  REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
  resolvePreFlightSpec,
} from "./git_push.ts";
import { repairBaseForPublication } from "./repair_base_merge_4943.ts";
import { classifyHeadExtension } from "./git_push_recovery.ts";
import {
  assessRepairDelta,
  dismissStaleApprovalsWithRetry,
  failedClosedAssessment,
  readPushedHead,
} from "./repair_delta_review.ts";
import { PrePushGateInfrastructureError } from "./pre_push_gate.ts";
import {
  countGateInfraReleases,
  GATE_INFRA_RELEASE_CAP,
  gateInfraReleaseMarker,
  safeGateDetail,
} from "./gate_infra_release.ts";
import {
  commentCarriesOpenPreprReview,
  renderPreprReviewResolved,
} from "./prepr_review_record.ts";
import { formatBeforeGate } from "./repo_formatters.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import {
  checkPrCommentHasFailedOnce,
  type CommentType,
  removeProcessedMark,
  type ReviewDismissalOutcome,
} from "./pr_comments.ts";
import { isHostDiskFaultText } from "./host_fault.ts";
import {
  abandonAndRestart,
  type AbandonRestartOutcome,
  type AbandonRestartRequest,
} from "./conflict_abandon_restart.ts";
import { getTokenEstimate } from "./claude_runner.ts";
import { fetchIssueData } from "./issue_data.ts";
import { fetchPrOwnerDirection } from "./owner_direction.ts";
import {
  buildPrFeedbackPrompt,
  type PrFeedbackPromptOptions,
} from "./prompt_builder.ts";
import { loadRepoContextContent } from "./repo_context_reader.ts";
import { runInSlotContext } from "./slot_context.ts";
import {
  collectGraftContext,
  describeGraftContext,
  type GraftContextCollector,
  type GraftContextResult,
  type GraftContextSlot,
  graftQueryForPr,
  withGraftContext,
} from "./graft_context.ts";
import { prTitleForGraftQuery } from "./pr_title_read.ts";
import type { CodegraphContextResult } from "./codegraph_context.ts";
import { prepareCodegraphRun } from "./codegraph_run.ts";
import {
  RTK_REWRITE_PREFIX,
  type RtkOutputResult,
  settingsJsonOption,
} from "./rtk_output.ts";
import { bindGraftRun } from "./graft_run.ts";
import { claimPrComment } from "./claim_pr_comment.ts";
import {
  createClaimLeaseRenewer,
  PR_REVIEW_CLAIM_RENEW_MS,
} from "./pr_review_claim_lease.ts";
import { guardPrStillOpen, prLiveSkipReason } from "./pr_live_state.ts";
import {
  type AlertDedupAuthorOptions,
  resolveAlertDedupAuthors,
} from "./alert_dedup_authors.ts";
import {
  preparePrBranch,
  prResponseMessagePath,
  readPrResponseMessage,
} from "./pr_branch_preparation.ts";
import { retryReplyPlaceholdersOnce } from "./result_placeholder_gate.ts";
import {
  DRIFT_CHECK_DISALLOWED_TOOLS,
  runPrFeedbackDriftCheck,
} from "./pr_feedback_drift_check.ts";
import { assessGatedHead } from "./gated_head_guard.ts";
import { findCommitsAheadOnRemote } from "./pr_feedback_fix_branch_remote.ts";
import {
  milestoneFixBranchFor,
  raiseMilestoneFixPr,
} from "./milestone_fix_pr.ts";
import {
  type HeartbeatHandle,
  startHeartbeat,
  stopHeartbeat,
} from "./heartbeat.ts";
import { classifyCiFailure } from "./ci_failure_classifier.ts";
import {
  formatVerifiedPushSuffix,
  type PushVerification,
  verifyPushLanded,
} from "./push_claim_verification.ts";
import {
  DEFAULT_CLAUDE_MODEL,
  OPERATIONAL_DEFAULTS,
} from "./config_defaults.ts";
import { recordPrFeedbackRun } from "./fleet_telemetry.ts";
import { estimatePhaseRunUsd } from "./phase_run_usd.ts";
import { postPrRoundRunStats } from "./phase_run_stats.ts";
import { fetchPrSubAgentTier } from "./pr_sub_agent_tier.ts";
import type { RunStats } from "./run_stats.ts";
import {
  buildFeedbackNoChangesResponse,
  PR_ESCALATION_NEXT_STEP,
} from "./pr_no_changes_response.ts";
import { escalateToHuman } from "./needs_human_escalation.ts";
import { createGhEscalationClient } from "./gh_escalation_client.ts";
import { detectEscapeHatch } from "./escape_hatch.ts";
import { stripReservedLabelsFromFollowUp } from "./escape_hatch_label_strip.ts";
import { loadMonitoredReposBestEffort } from "./monitored_repos_allowlist.ts";
import { verifyFollowUpIssueExists } from "./escape_hatch_verify.ts";
import { loadTrustedFollowUpAuthors } from "./escape_hatch_trusted_authors.ts";
import { fetchTrustedBotReviewComments } from "./pr_review_context.ts";
import { noteAgentRunWorkItem } from "./handler_watchdog.ts";
import { describeUnpushedCommits } from "./git_remote_head.ts";
import { runPrBodySync, syncPrBodyFromSummary } from "./pr_body_sync.ts";
import { getRunId } from "./run_id.ts";
import {
  describeUnansweredReview,
  isReviewerChangeRequest,
  MAX_REVIEWER_NO_CHANGE_ATTEMPTS,
  probeAgentAnswer,
  REVIEWER_NO_CHANGE_RETRY_NOTE,
} from "./pr_feedback_reviewer_no_change.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Input for the PR feedback processor. */
export interface PrFeedbackInput {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Head branch name. */
  branchName: string;
  /** Type of comment (review, issue, pr_review). */
  commentType: CommentType;
  /** Comment or review ID. */
  commentId: string;
  /** The comment body text. */
  commentBody: string;
  /**
   * Optional name of a failing CI check associated with the feedback
   * (Issue #1691). When set, the no-changes path runs the CI failure
   * classifier with the comment body as the log excerpt so the response
   * can route to `needs-human` for code-fix-required findings.
   */
  failingCheckName?: string;
}

/** Result of PR feedback processing. */
export interface PrFeedbackResult {
  /** Whether processing completed successfully. */
  processed: boolean;
  /** Whether code changes were made and pushed. */
  changesPushed: boolean;
  /** Human-readable summary. */
  summary: string;
  /**
   * What the Graft repo-context collection did this run (Issue #2103, part of
   * #2060) — `off` on a host that has not opted in.
   *
   * Present only on a run that reached the collection: a PR closed since the
   * listing, a comment another worker claimed, or a failed branch checkout all
   * return before a prompt is built. Never carries the bundle itself.
   */
  graftContext?: GraftContextResult;
  /**
   * What this run's CodeGraph step produced (Issue #2160, part of #2145).
   *
   * Present on every **successful** outcome reached after the index step —
   * `off` on a host whose switch is down, `unsupported` on a Gemini-routed
   * run, and `ok` or `failed` otherwise, carrying `queries` once the run's
   * tool tally was read. A run that returns an error has no result object to
   * carry it; the one status line is logged either way, which is where the
   * trial reads a failed run's figure from.
   */
  codegraphContext?: CodegraphContextResult;
  /**
   * What this run's RTK output filter did (Issue #2384, part of #2328).
   *
   * Present on every **successful** outcome reached after the preparation,
   * for the same reason as {@link codegraphContext}, carrying `savedTokens`
   * once the gain store was read a second time.
   */
  rtkOutput?: RtkOutputResult;
}

/** Dependencies specific to the feedback processor. */
export interface PrFeedbackProcessorDeps {
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Worker deps for cross-cutting concerns. */
  deps: WorkerDeps;
  /** Working directory for repo operations. */
  workDir: string;
  /**
   * The `WORK_DIR` root where heartbeat and marker state files live — never a
   * clone (Issue #1662).
   *
   * Kept separate from {@link PrFeedbackProcessorDeps.workDir}, which is the
   * clone every git and agent `cwd` uses. It cannot be derived from the
   * clone's parent: a lane worktree sits at `<workRoot>/worktrees/<lane>/<repo>`,
   * so `dirname` names the lane, not the root.
   */
  workRoot: string;
  /**
   * The `token_economizer` block for this host (Issue #4956). Absent, the
   * feedback agent is spawned with no plugin, as every host was before. Set by
   * the production callers from `config.tokenEconomizer`.
   */
  tokenEconomizer?: TokenEconomizerConfig;
  /**
   * Directory the base-refresh decision counters are persisted to
   * (`base_refresh_counters.json`): the production callers pass `WORK_DIR`.
   * Unset (as in tests), a publication-time decision is counted in memory only,
   * so no test writes into a shared directory (PR #5059 review).
   */
  baseRefreshCounterDir?: string;
  /**
   * Fleet identity inputs for the PR-comment claim's author check
   * (Issue #1124), and for the PR total on the round's run-stats comment
   * (Issue #1249, finding 12). Omitted reads the configured fleet, which is what
   * production does; a test states the fleet instead of writing a config
   * file.
   */
  claimAuthorOptions?: AlertDedupAuthorOptions;
  /**
   * Whether a fleet-trusted holder has a live branch-update lock on the PR
   * (Issue #4707). When it answers true the run defers before claiming, so
   * feedback never pushes beside the fleet PR babysitter or a takeover that
   * holds the PR's head. Unset in tests that do not exercise the lock.
   */
  prUpdateLockHeldFn?: (repo: string, prNumber: number) => Promise<boolean>;
  /**
   * Override the remote push verification (Issue #579). Injected by tests so
   * the "a failed push produces no success claim" regression can be exercised
   * without a repository; production leaves it undefined.
   */
  verifyPushFn?: (
    branchName: string,
    options?: { cwd?: string },
  ) => Promise<PushVerification>;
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
  /** Maximum token count for comment bodies before summarisation. */
  maxCommentTokens?: number;
  /** Claude timeout in seconds. */
  claudeTimeout?: number;
  /**
   * Silence watchdog: kill Claude if stdout has been idle for this many
   * seconds (Issue #1825). Distinct from the hard `claudeTimeout`.
   */
  claudeNoOutputTimeout?: number;
  /** Maximum rate limit retries. */
  maxRateLimitRetries?: number;
  /** Claude model override. */
  claudeModel?: string;
  /** Unique worker ID for PR comment claiming (Issue #1072). */
  workerId?: string;
  /**
   * The run's resolved worker GitHub login (Issue #185). Seeds the
   * trusted-author set for the escape-hatch follow-up gate so a follow-up the
   * worker filed itself is recognised without relying on the `GITHUB_USER`
   * env var being set. Omitted → falls back to that env var.
   */
  githubUser?: string;
  /**
   * Allowlisted bot logins whose unresolved line-level review comments
   * are bundled into the prompt as additional context (Issue #1858).
   * When empty or omitted, no bundling occurs.
   */
  trustedReviewBots?: readonly string[];
  /**
   * The trust lists that decide whose comments on the linked issue and its
   * milestone parent count as owner direction (Issue #3205). Omitted → no
   * owner direction is fetched, and the prompt is as it was.
   */
  ownerDirectionAuthors?: {
    allowedAuthors: readonly string[];
    authorisedCommenters: readonly string[];
  };
  /**
   * Override the owner-direction fetch (Issue #3205). Injected by tests;
   * production leaves it undefined and gets {@link fetchPrOwnerDirection}
   * over this run's `gh`.
   */
  fetchOwnerDirectionFn?: typeof fetchPrOwnerDirection;
  /**
   * Per-repo configuration map, used to resolve the pre-flight enforcement
   * gate (Issue #3577). Omitted → no gate.
   */
  repoConfigs?: Record<string, RepoConfig>;
  /**
   * Prompts directory the feedback template is read from (Issue #1024).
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
   * Abandon-and-restart override (Issue #4304). Injected by tests;
   * production leaves it undefined and gets {@link abandonAndRestart} over
   * this run's `gh`, trusting the same fleet set the claim check uses.
   */
  abandonRestartFn?: (
    request: AbandonRestartRequest,
  ) => Promise<AbandonRestartOutcome>;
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
   * Override the post-agent drift check (Issue #3143). Injected by tests;
   * production leaves it undefined and gets {@link runPrFeedbackDriftCheck}.
   */
  driftCheckFn?: typeof runPrFeedbackDriftCheck;
  feedbackVerifierFn?: typeof verifyFeedbackFix;
  /** Measure this branch before syncing a held review whose push may not have run. */
  describeUnpushedFn?: typeof describeUnpushedCommits;
  /**
   * Lease renewal interval for a claimed `pr_review` (Issue #3383). Defaults
   * to {@link PR_REVIEW_CLAIM_RENEW_MS}. A test seam — production never
   * sets this.
   */
  claimLeaseRenewMs?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PR_REVIEW_DENIED_COMMANDS = [
  "git push",
  "gh pr merge",
  "gh api",
] as const;

/**
 * Shell commands a `pr_review` feedback run may not run: the worker pushes and
 * merges, and it verifies each earlier finding before it does. Each prefix is
 * denied as typed and in the form RTK's hook rewrites it to, because a
 * `git push` prefix rule does not match `rtk git push` (Issue #5571). A
 * provider enforces them as command-prefix denials; Gemini carries them in a
 * policy file (`gemini_settings.ts`).
 */
export const PR_REVIEW_DISALLOWED_BASH_TOOLS: readonly string[] = [
  ...PR_REVIEW_DENIED_COMMANDS.map((command) => `Bash(${command}:*)`),
  ...PR_REVIEW_DENIED_COMMANDS.map((command) =>
    `Bash(${RTK_REWRITE_PREFIX}${command}:*)`
  ),
];

const DEFAULT_MAX_COMMENT_TOKENS = 50000;
/**
 * Default hard timeout for the PR feedback phase (Issue #1824).
 * Re-exported from OPERATIONAL_DEFAULTS so there is one source of truth.
 */
const DEFAULT_CLAUDE_TIMEOUT = OPERATIONAL_DEFAULTS.prFeedbackTimeout;
const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
/** Default silence watchdog (Issue #1825) — mirrors OPERATIONAL_DEFAULTS.claudeNoOutputTimeout. */
const DEFAULT_CLAUDE_NO_OUTPUT_TIMEOUT =
  OPERATIONAL_DEFAULTS.claudeNoOutputTimeout;

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Decode a base64-encoded comment body.
 *
 * @param encoded - Base64-encoded string
 * @returns Decoded string, or empty string on failure
 */
export function decodeCommentBody(encoded: string): string {
  try {
    return atob(encoded);
  } catch {
    return encoded;
  }
}

/**
 * Summarise a large comment body to fit within token limits.
 *
 * Truncates long content and adds a notice. In a full implementation
 * this would use Claude for intelligent summarisation, but for the
 * processor we do simple truncation.
 *
 * @param body - The full comment body
 * @param maxTokens - Maximum token estimate
 * @returns Summarised body
 */
export function summariseLargeComment(
  body: string,
  maxTokens: number,
): string {
  const estimate = getTokenEstimate(body);
  if (estimate <= maxTokens) return body;

  // Rough character-to-token ratio of ~4 chars per token
  const maxChars = maxTokens * 4;
  const truncated = body.slice(0, maxChars);
  return `${truncated}\n\n[Comment truncated — original was ~${estimate} tokens, limit is ${maxTokens}]`;
}

/**
 * Build a commit message for PR feedback changes.
 *
 * @param prNumber - The PR number
 * @param commentBody - The comment body (truncated for the message)
 * @returns Commit message string
 */
export function buildFeedbackCommitMessage(
  prNumber: number,
  commentBody: string,
): string {
  const truncatedBody = commentBody.slice(0, 50);
  return `Fix PR #${prNumber} feedback: ${truncatedBody}...

Automated fix by auto-issue-worker`;
}

/**
 * Collect the Graft repo-context bundle for one feedback run (Issue #2103).
 *
 * The query is the PR title plus the feedback text the processor already
 * assembled. The title costs one `gh pr view`, so it is read **only** on an
 * enabled host — a host with the switch off makes no extra API call and the
 * collector short-circuits to `off` without spawning anything. A title that
 * cannot be read is warned about and dropped: the bundle is an accelerator,
 * and a degraded query beats no bundle at all.
 *
 * @param input - The feedback input, for the repo and PR number
 * @param processorDeps - Processor dependencies (switch, seams, logger)
 * @param feedbackText - The feedback comment text, as the prompt will carry it
 * @returns The collection outcome — never throws
 */
async function collectGraftForFeedback(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
  feedbackText: string,
): Promise<GraftContextResult> {
  const { repo, prNumber } = input;
  const { logger, deps } = processorDeps;
  const enabled = processorDeps.graftContextEnabled ?? false;
  const collect = processorDeps.collectGraftContext ?? collectGraftContext;

  const prTitle = enabled
    ? await prTitleForGraftQuery({
      repo,
      prNumber,
      gh: (args: string[]) => deps.github.runGhCommand(args),
      logger,
    })
    : undefined;

  return await collect({
    // `workDir` already is the checkout, with the PR head branch on it
    // (Issue #1673) — never `${workDir}/${repo}`.
    repoDir: processorDeps.workDir,
    query: graftQueryForPr(prTitle, feedbackText),
    enabled,
    logger,
  });
}

// ---------------------------------------------------------------------------
// Main processor
// ---------------------------------------------------------------------------

/**
 * Process PR feedback by running Claude to address review comments.
 *
 * This is the Deno equivalent of work_on_pr_feedback() from issue_worker.sh.
 * It:
 * 1. Validates and optionally summarises the comment body
 * 2. Checks for suspicious patterns (defence in depth)
 * 3. Builds a PR feedback prompt
 * 4. Runs Claude with retry/timeout handling
 * 5. Commits and pushes any changes
 * 6. Marks the comment as processed and replies
 *
 * @param input - PR feedback input data
 * @param processorDeps - Processor dependencies
 * @returns Result containing the processing outcome
 */
export function processPrFeedback(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
): Promise<Result<PrFeedbackResult>> {
  // Every line of the pass, the agent turn included, carries `[pr owner/repo#N]`
  // so a hard kill's log tail names the PR (Issue #6090).
  return runInSlotContext(
    { slotId: "pr", repo: input.repo, issueNumber: input.prNumber },
    () => processPrFeedbackInContext(input, processorDeps),
  );
}

/** The PR-feedback pass itself, run under the PR's slot context. */
async function processPrFeedbackInContext(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
): Promise<Result<PrFeedbackResult>> {
  const { repo, prNumber, commentType, commentId } = input;
  const { logger, deps, workerId } = processorDeps;

  logger.info("Processing PR feedback", { repo, prNumber, commentType });
  // Issue #2720: the watchdog's abandonment line names this item.
  noteAgentRunWorkItem(`${repo}#${prNumber} ${commentType} ${commentId}`);

  // Issue #1774: the comment was found in a listing up to 10 minutes old, and
  // claiming it writes to the PR. Re-read the live state first — a PR closed
  // since the listing gets no claim comment, no reply and no reaction.
  const liveState = await guardPrStillOpen({
    repo,
    prNumber,
    pass: "review feedback",
    gh: (args: string[]) => deps.github.runGhCommand(args),
    logger,
  });
  if (!liveState.open) {
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        summary: `PR #${prNumber} comment #${commentId} — ${
          prLiveSkipReason(liveState)
        }`,
      },
    };
  }

  // Issue #4707: another fleet worker holding the PR's branch-update lock is
  // editing its head; a feedback push beside it would race that work. Defer
  // before the claim, so the comment stays unclaimed for a later poll.
  if (
    processorDeps.prUpdateLockHeldFn &&
    await processorDeps.prUpdateLockHeldFn(repo, prNumber)
  ) {
    logger.info("PR branch-update lock held by another worker; deferring", {
      repo,
      prNumber,
      commentId,
    });
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        summary:
          `PR #${prNumber} comment #${commentId} — another worker holds the branch-update lock; deferred`,
      },
    };
  }

  // Issue #3383: set when a won `pr_review` claim's lease needs renewing
  // from the heartbeat below.
  let claimLeaseRenewer: ReturnType<typeof createClaimLeaseRenewer> | undefined;

  // Claim the PR comment atomically before processing (Issue #1072).
  // Prevents multiple workers from responding to the same comment.
  if (workerId) {
    const claimResult = await claimPrComment({
      repo,
      prNumber,
      commentId,
      commentType,
      workerId,
      ghCommandFn: (args: string[]) => deps.github.runGhCommand(args),
      ...(processorDeps.claimAuthorOptions !== undefined
        ? { authorOptions: processorDeps.claimAuthorOptions }
        : {}),
      log: (message: string) => logger.warn(message, { repo, prNumber }),
    });

    if (!claimResult.ok) {
      return {
        ok: false,
        error: new Error(
          `Failed to claim PR comment: ${claimResult.error.message}`,
        ),
      };
    }

    if (!claimResult.value.claimed) {
      const winner = claimResult.value.winnerId ?? "unknown";
      logger.info("PR comment already claimed by another worker", {
        repo,
        prNumber,
        commentId,
        winnerId: winner,
      });
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          summary:
            `PR comment #${commentId} on PR #${prNumber} already claimed by ${winner}`,
        },
      };
    }

    logger.info("Successfully claimed PR comment", {
      repo,
      prNumber,
      commentId,
      workerId,
    });

    // Issue #3383: a won `pr_review` claim is a lease, not a dismissal — it
    // has to be renewed while this run is alive, or another host may reclaim
    // the review once it lapses. The lease is renewed through the claim
    // comment the win carries.
    if (
      commentType === "pr_review" &&
      claimResult.value.claimCommentId !== undefined &&
      claimResult.value.claimBody !== undefined
    ) {
      claimLeaseRenewer = createClaimLeaseRenewer({
        repo,
        claimCommentId: claimResult.value.claimCommentId,
        body: claimResult.value.claimBody,
        claimedAtMs: Date.now(),
        ghCommandFn: (args: string[]) => deps.github.runGhCommand(args),
        log: (message: string) => logger.warn(message, { repo, prNumber }),
        renewMs: processorDeps.claimLeaseRenewMs ?? PR_REVIEW_CLAIM_RENEW_MS,
      });
    }
  }

  // Start periodic heartbeat to prevent false crash detection (Issue #1204).
  // The initial record is awaited (Issue #1888); on failure return early so
  // the next worker iteration can re-process the PR comment.
  //
  // Issue #3383: the heartbeat that keeps the local crash detector quiet is
  // also what keeps the review's lease live for other hosts — renewing the
  // lease through the same beat means a run that stops beating also stops
  // renewing, and the lease lapses exactly when the crash detector would
  // notice.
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
    recordFn: claimLeaseRenewer
      ? async (workDir: string, repoArg: string, issueNumber: number) => {
        const result = await deps.crashHandling.recordHeartbeat(
          workDir,
          repoArg,
          issueNumber,
        );
        await claimLeaseRenewer!.renewIfDue();
        return result;
      }
      : deps.crashHandling.recordHeartbeat,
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

  // Filled once the run reaches the collection (Issue #2103); every exit
  // above returns before a prompt is built and leaves it unset.
  const graftSlot: GraftContextSlot = {};
  // The body returns from a dozen places; the CodeGraph outcome is attached
  // here instead, so every successful one carries it (Issue #2160).
  // The RTK outcome rides the same carrier (Issue #2384).
  const carrier: FeedbackRunCarrier = {};
  try {
    const result = await _processFeedbackWithHeartbeat(
      input,
      processorDeps,
      graftSlot,
      carrier,
    );
    // Issue #3383: fail closed. Every branch inside the inner call that
    // reaches a conclusion for a claimed `pr_review` settles the carrier
    // (retired or charged); a branch that returns without doing so —
    // a gated fix-branch checkout failure, a prompt build failure, and any
    // future one nobody updated — must still be charged as a failed attempt,
    // or the review is never dismissed AND never retried: the claim's lease
    // simply re-expires and the same unsettled outcome repeats for ever.
    // Charging it here instead bounds the review to at most two failed
    // attempts before `handlePrCommentFailure` dismisses it permanently.
    if (commentType === "pr_review" && carrier.reviewSettlement === undefined) {
      const message = result.ok ? result.value.summary : result.error.message;
      logger.warn(
        "PR feedback: pr_review run ended without settling the review — " +
          "charging it as a failed attempt so it is retried, not stuck " +
          "(Issue #3383)",
        { repo, prNumber, commentId },
      );
      await deps.pr.handlePrCommentFailure(
        repo,
        prNumber,
        commentType,
        commentId,
        message,
      );
    }
    const withGraft = withGraftContext(result, graftSlot);
    return withGraft.ok && (carrier.codegraphContext || carrier.rtkOutput)
      ? {
        ok: true,
        value: {
          ...withGraft.value,
          ...(carrier.codegraphContext
            ? { codegraphContext: carrier.codegraphContext }
            : {}),
          ...(carrier.rtkOutput ? { rtkOutput: carrier.rtkOutput } : {}),
        },
      }
      : withGraft;
  } catch (error) {
    // Same fail-closed rule for a thrown error (Issue #3383) — a prompt
    // build failure or any other throw inside the inner call never reaches
    // the settlement checked above.
    if (commentType === "pr_review" && carrier.reviewSettlement === undefined) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        "PR feedback: pr_review run threw without settling the review — " +
          "charging it as a failed attempt (Issue #3383)",
        { repo, prNumber, commentId },
      );
      await deps.pr.handlePrCommentFailure(
        repo,
        prNumber,
        commentType,
        commentId,
        message,
      );
    }
    throw error;
  } finally {
    await stopHeartbeat(heartbeatHandle);
    await recordFeedbackTierRun(input, processorDeps, carrier);
    await postFeedbackRunStats(input, processorDeps, carrier, graftSlot);
  }
}

/**
 * Post this round's run-stats comment on the PR, so what a send-back cost is
 * readable on GitHub beside the issue run's own figures. A round in which the
 * agent never ran spent nothing and posts nothing; one that pushed nothing
 * still posts. Never throws ({@link postPrRoundRunStats}).
 */
async function postFeedbackRunStats(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
  carrier: FeedbackRunCarrier,
  graftSlot: GraftContextSlot,
): Promise<void> {
  if (!carrier.agentRan) return;
  const { deps, logger } = processorDeps;
  await postPrRoundRunStats({
    repo: input.repo,
    prNumber: input.prNumber,
    phase: "pr_feedback",
    roundId: input.commentId,
    runStats: carrier.runStats ?? [],
    runGhCommand: (args: string[]) => deps.github.runGhCommand(args),
    logger,
    // The same fleet the claim trusts sums the PR total (Issue #1249,
    // finding 12): only fleet-authored stats comments are counted.
    ...(processorDeps.claimAuthorOptions
      ? { authorOptions: processorDeps.claimAuthorOptions }
      : {}),
    ...(graftSlot.result ? { graft: graftSlot.result } : {}),
    ...(carrier.codegraphContext
      ? { codegraph: carrier.codegraphContext }
      : {}),
    ...(carrier.rtkOutput ? { rtk: carrier.rtkOutput } : {}),
  });
}

/**
 * Record this run in the fleet's per-tier PR-feedback counters (Issue #3404).
 *
 * One run per `processPrFeedback` in which the agent ran, priced from every
 * invocation (the main call plus each re-run, recovery and drift-check turn).
 * The tier is the one the PR's body marker names; an unreadable body records
 * nothing (the lookup has already warned).
 */
async function recordFeedbackTierRun(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
  carrier: FeedbackRunCarrier,
): Promise<void> {
  if (!carrier.agentRan) return;
  const { deps, logger } = processorDeps;
  try {
    await deps.infrastructure.recordPrFollowOn({
      workDir: processorDeps.workRoot,
      repo: input.repo,
      prNumber: input.prNumber,
      followOn: "pr_feedback",
      cycle: `${input.commentType}-${input.commentId}`,
      attempt: 1,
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
    (args: string[]) => deps.github.runGhCommand(args),
    logger,
  );
  if (tier === null) return;
  recordPrFeedbackRun({
    tier,
    usd: estimatePhaseRunUsd(
      carrier.runStats ?? [],
      processorDeps.claudeModel ?? DEFAULT_CLAUDE_MODEL,
    ),
  });
}

/** What the body hands back to every one of its successful return paths. */
interface FeedbackRunCarrier {
  /** Every retry's usage, separate from the existing fleet counters (Issue #3720). */
  lifecycleStats?: (RunStats | undefined)[];
  /**
   * Issue #3404: set once the coding agent is about to be invoked; a run that
   * exits earlier never sets it and so records no fleet-telemetry run.
   */
  agentRan?: boolean;
  /** Issue #3404: the stats of every agent invocation this run made. */
  runStats?: (RunStats | undefined)[];
  codegraphContext?: CodegraphContextResult;
  /** Issue #2384: `record()` writes `savedTokens` into this same object. */
  rtkOutput?: RtkOutputResult;
  /**
   * How a claimed `pr_review` was settled this run (Issue #3383): `retired`
   * once `markCommentProcessed` dismisses it on a conclusive outcome (with a
   * message matching that outcome, Issue #3409),
   * `charged` once `handlePrCommentFailure` records a failed attempt, or
   * `released` when the branch could not even be prepared through no fault
   * of the review's — the lease simply lapses and the review is retried.
   * Left `undefined` for every other `commentType`, and for a `pr_review`
   * whose run ended without reaching a settling branch — the catch-all in
   * `processPrFeedback` charges that case so it is never silently stuck.
   */
  reviewSettlement?: "retired" | "charged" | "released";
}

/**
 * Commit message for the feedback processor's final-mile and push-recovery
 * commits.
 * Carries no VibeCoder `#<n>` because it lands in the target repo, where a
 * bare number links to an unrelated issue (Issue #5045).
 */
export function buildFeedbackFinaliseCommitMessage(
  prNumber: number,
  attempt: "final-mile" | "push-recovery-retry",
): string {
  const tail = attempt === "final-mile"
    ? "Automated final-mile commit."
    : "Retry after push recovery.";
  return `Address PR #${prNumber} feedback\n\n${tail}`;
}

/**
 * Inner feedback processing logic, separated to allow heartbeat
 * lifecycle management in the outer function (Issue #1204).
 */
async function _processFeedbackWithHeartbeat(
  input: PrFeedbackInput,
  processorDeps: PrFeedbackProcessorDeps,
  graftSlot: GraftContextSlot,
  carrier: FeedbackRunCarrier,
): Promise<Result<PrFeedbackResult>> {
  const { repo, prNumber, commentType, commentId, commentBody } = input;
  const {
    logger,
    deps,
    qualityInstructions,
    customInstructions,
    maxCommentTokens = DEFAULT_MAX_COMMENT_TOKENS,
    claudeTimeout = DEFAULT_CLAUDE_TIMEOUT,
    claudeNoOutputTimeout = DEFAULT_CLAUDE_NO_OUTPUT_TIMEOUT,
    maxRateLimitRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
    trustedReviewBots,
    codegraphContextEnabled = OPERATIONAL_DEFAULTS.codegraphContext.enabled,
    rtkOutputEnabled = OPERATIONAL_DEFAULTS.rtkOutput.enabled,
  } = processorDeps;

  // Issue #3383: a claimed `pr_review` is dismissed only once the run's
  // outcome is known — these two helpers are the only places that may
  // dismiss it or charge a failed attempt, and every settling branch below
  // routes through one of them (or `reviewSettlement = "released"` directly,
  // for the branch-prepare failure path, which charges nothing).

  /**
   * Dismiss the review now that this run has reached a conclusive outcome.
   * The dismissal itself is `markCommentProcessed`'s `pr_review` branch — a
   * PUT to the dismissals endpoint — which offers no un-dismissal, so a
   * failure here is fail-loud: the review stays outstanding and may be
   * processed again. `outcome` selects the dismissal message GitHub shows
   * (Issue #3409): only `"addressed"` claims the change was made; a rebuttal
   * or a hand-off each say what actually happened.
   */
  const retireReview = async (
    outcome: ReviewDismissalOutcome,
  ): Promise<void> => {
    carrier.reviewSettlement = "retired";
    const result = await deps.pr.markCommentProcessed(
      repo,
      commentType,
      commentId,
      prNumber,
      outcome,
    );
    if (!result.ok) {
      logger.error(
        "PR feedback: could not dismiss the pr_review after a conclusive " +
          "outcome — the review stays outstanding and may be processed " +
          "again (Issue #3383)",
        { repo, prNumber, commentId, error: result.error.message },
      );
    }
  };

  /**
   * Release the comment for a later cycle without charging an attempt: the
   * failure is the host's, not the PR's (Issue #4511). The processed mark is
   * taken back so the comment is rediscovered. If the mark cannot be removed
   * the comment would never be rediscovered, so this returns `undefined` and
   * the caller charges the failure after all.
   */
  const releaseUncharged = async (
    reason: string,
    error: string,
    summaryReason: string,
    changesPushed = false,
  ): Promise<
    | {
      ok: true;
      value: { processed: false; changesPushed: boolean; summary: string };
    }
    | undefined
  > => {
    const markError = await removeProcessedMark(
      repo,
      commentType,
      commentId,
      (args: string[]) => deps.github.runGhCommand(args),
      (message: string) => logger.warn(message, { repo, prNumber }),
    );
    if (markError !== null) {
      logger.warn(
        `Could not release the eyes reaction — charging the attempt instead, ` +
          `since the comment will not be rediscovered (${reason})`,
        { repo, prNumber, commentId, error: markError.message },
      );
      return undefined;
    }
    if (commentType === "pr_review") carrier.reviewSettlement = "released";
    logger.warn(`PR feedback released, not charged: ${reason}`, {
      repo,
      prNumber,
      commentId,
      error,
    });
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed,
        summary:
          `PR feedback for ${repo}#${prNumber} released: ${summaryReason}`,
      },
    };
  };

  /** Charge this run's outcome as a failed attempt on the claimed review. */
  const chargeReviewFailure = async (message: string): Promise<void> => {
    carrier.reviewSettlement = "charged";
    await deps.pr.handlePrCommentFailure(
      repo,
      prNumber,
      commentType,
      commentId,
      message,
    );
  };

  // Summarise large comments
  let processedBody = commentBody;
  const tokenEstimate = getTokenEstimate(commentBody);
  if (tokenEstimate > maxCommentTokens) {
    logger.info("Comment is large, summarising", {
      tokens: tokenEstimate,
      limit: maxCommentTokens,
    });
    processedBody = summariseLargeComment(commentBody, maxCommentTokens);
  }

  // Defence in depth — check for suspicious patterns
  deps.security.detectSuspiciousPatterns(processedBody, "PR comment");

  // Checkout the PR branch before running Claude (Issue #1458).
  // Shell work_on_pr_feedback did this; the Deno migration missed it,
  // leaving milestone-branch PRs running on the wrong branch.
  const prepared = await preparePrBranch(input.branchName, {
    logger,
    git: deps.git,
    cwd: processorDeps.workDir,
  });
  if (!prepared.ok) {
    // Mirrors the CI path (pr_ci_processor.ts): never run the agent — or cut
    // a gated-head fix branch — from an unverified HEAD. Without this check,
    // a `branch_held` worktree (Issue #1677) stays on the previous task's
    // branch, `checkout -B <fixBranch>` cuts the fix branch from that wrong
    // HEAD, and a gated head turns what used to be a GH013-refused push into
    // a raised, auto-merge-armed PR carrying an unrelated branch's commits.
    logger.warn(
      `PR feedback skipped for PR #${prNumber}: PR branch '${input.branchName}' ${
        prepared.reason === "branch_missing"
          ? "no longer exists on origin (merged or closed?)"
          : prepared.reason === "branch_held"
          ? "is checked out in another worktree on this host — not the PR's " +
            "fault (Issue #1677)"
          : "could not be checked out"
      } — ${prepared.detail}`,
    );
    // Issue #2909 review: `claimPrComment` already won the claim and left
    // the eyes reaction before this point runs, and `findActionableComment`
    // skips eyes-reacted comments — so returning here with only a log line
    // left a `branch_held`/`checkout_failed` refusal answered by nobody,
    // forever (Issue #2269 exists to stop exactly that). `branch_missing`
    // is different: the PR merged or closed, so there is nothing left to
    // answer and the mark is moot. For the other two, take the mark back so
    // the next scan rediscovers and retries the comment once the
    // contention clears — mirroring how the CI path (pr_ci_processor.ts)
    // relies on the failing check run being rediscovered next cycle.
    //
    // Issue #3383: for a `pr_review`, there is no mark to take back —
    // `removeProcessedMark` is a no-op for that type, since a `pr_review`
    // claim no longer dismisses the review at claim time. `branch_held` and
    // `checkout_failed` are host-local contention, not the review's fault,
    // so nothing is charged here either: the lease simply lapses once this
    // run stops renewing it, and the review becomes reclaimable and is
    // retried once the contention clears. `branch_missing` means the PR is
    // gone, so the review (if any) is moot either way.
    if (commentType === "pr_review" && prepared.reason !== "branch_missing") {
      carrier.reviewSettlement = "released";
    }
    if (prepared.reason !== "branch_missing") {
      const markError = await removeProcessedMark(
        repo,
        commentType,
        commentId,
        (args: string[]) => deps.github.runGhCommand(args),
        (message: string) => logger.warn(message, { repo, prNumber }),
      );
      if (markError) {
        // Issue #2909 review (round 2): a failed reaction DELETE leaves the
        // eyes reaction on the comment, so the next scan will never
        // rediscover it — the only way to answer it is a direct reply now.
        // (A `pr_review` never reaches this branch: `removeProcessedMark`
        // always returns null for it, Issue #3383.)
        logger.warn(
          "Could not release the eyes reaction after a branch-prepare " +
            "failure — replying directly since the comment will not be " +
            "rediscovered",
          { repo, prNumber, commentId, error: markError.message },
        );
        await replyBranchPrepareFailed(
          repo,
          prNumber,
          deps,
          input.branchName,
          prepared.detail,
        );
      }
    }
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: false,
        summary:
          `PR branch '${input.branchName}' unavailable (${prepared.reason})`,
      },
    };
  }

  // Issue #2907: a milestone PR's head can itself be a ruleset-gated
  // `milestone/**` branch — the fleet account cannot push to it directly
  // (GH013), so a fix pass that commits and pushes straight to it always
  // fails after Claude has already run. Detect that *before* running Claude,
  // and move the work to a side branch this fix lands via a PR into the
  // gated head instead (mirrors the milestone sync PR, Issue #589).
  const gatedHeadAssessment = await assessGatedHead(
    repo,
    input.branchName,
    (args: string[]) => deps.github.runGhCommand(args),
  );
  let fixBranch: string | undefined;
  if (gatedHeadAssessment.gated) {
    logger.info(
      "PR feedback: head is gated, working on a fix branch instead",
      { repo, prNumber, branchName: input.branchName },
    );
    fixBranch = milestoneFixBranchFor(
      input.branchName,
      prNumber,
      `feedback-${commentId}`,
    );
    const checkoutResult = await deps.git.runGitCommand(
      ["checkout", "-B", fixBranch],
      { cwd: processorDeps.workDir },
    );
    if (!checkoutResult.ok || checkoutResult.value.code !== 0) {
      const detail = checkoutResult.ok
        ? checkoutResult.value.stderr.trim()
        : checkoutResult.error.message;
      logger.error(
        "PR feedback: could not check out the fix branch for a gated head — " +
          "standing down rather than running Claude on it",
        { repo, prNumber, fixBranch, error: detail },
      );
      await replyGatedCheckoutFailed(
        repo,
        prNumber,
        deps,
        fixBranch,
        input.branchName,
        detail,
      );
      return {
        ok: true,
        value: {
          processed: false,
          changesPushed: false,
          summary:
            `PR #${prNumber} feedback: could not check out fix branch '${fixBranch}' for gated head '${input.branchName}'`,
        },
      };
    }
  }
  const pushBranch = fixBranch ?? input.branchName;

  // Capture HEAD SHA before Claude runs (Issue #1862, part of #1855).
  // Claude may commit and push during its own run, leaving
  // commitAndPushPending with nothing to do — the old derivation of
  // hasChanges from commitAndPushPending alone missed Claude's own pushes
  // and produced a misleading "could not identify a code change" reply.
  // We compare HEAD before vs after to recognise self-pushed commits.
  const beforeHeadResult = await deps.git.captureBranchHead(pushBranch, {
    cwd: processorDeps.workDir,
  });
  const beforeSha = beforeHeadResult.ok ? beforeHeadResult.value : undefined;
  if (!beforeHeadResult.ok) {
    logger.warn("captureBranchHead failed before Claude run", {
      branch: pushBranch,
      error: beforeHeadResult.error.message,
    });
  }

  // Read repo context (CLAUDE.md/AGENTS.md) for prompt injection (Issue #1325).
  // `workDir` already is the checkout, so it is read directly — appending the
  // repo name looked one level too deep and injected nothing (Issue #1673).
  const repoContextContent = await loadRepoContextContent(
    processorDeps.workDir,
    logger,
  );

  // Graft repo-context bundle (Issue #2103, part of #2060). Off on a host
  // that has not opted in — the collector returns `off` without spawning. A
  // `failed` collection is reported and the feedback run proceeds unbundled.
  // The graph is built over the checkout itself (Issue #1673), which is the
  // PR head branch `preparePrBranch` put there — hence the untrusted fence
  // the builder renders the bundle behind.
  const graftContext = await collectGraftForFeedback(
    input,
    processorDeps,
    processedBody,
  );
  graftSlot.result = graftContext;
  if (graftContext.status !== "off") {
    logger.info(describeGraftContext(graftContext), { repo, prNumber });
  }

  // Bundle unresolved trusted-bot review comments as additional prompt
  // context (Issue #1858). Failures degrade silently — no bundling
  // beats blocking PR feedback processing on a transient API error.
  let additionalReviewComments:
    | Awaited<
      ReturnType<typeof fetchTrustedBotReviewComments>
    >
    | undefined;
  if (trustedReviewBots && trustedReviewBots.length > 0) {
    additionalReviewComments = await fetchTrustedBotReviewComments(
      repo,
      prNumber,
      trustedReviewBots,
      (args: string[]) => deps.github.runGhCommand(args),
    );
    if (!additionalReviewComments.ok) {
      logger.warn("Failed to fetch trusted-bot review comments", {
        repo,
        prNumber,
        error: additionalReviewComments.error.message,
      });
    } else {
      logger.info("Bundled trusted-bot review comments", {
        repo,
        prNumber,
        count: additionalReviewComments.value.length,
      });
    }
  }

  // Owner direction posted after the branch began (Issue #3205): the
  // trusted-author comments on the linked issue and its milestone parent, or
  // on a milestone PR's tracking issue. A failed fetch yields no section.
  const ownerDirection = processorDeps.ownerDirectionAuthors
    ? await (processorDeps.fetchOwnerDirectionFn ?? fetchPrOwnerDirection)(
      {
        repo,
        branchName: input.branchName,
        ...processorDeps.ownerDirectionAuthors,
        ...(processorDeps.githubUser
          ? { workerLogin: processorDeps.githubUser }
          : {}),
      },
      (r, n) => fetchIssueData(r, n, (args) => deps.github.runGhCommand(args)),
    )
    : "";

  // Build prompt
  const promptOptions: PrFeedbackPromptOptions = {
    repo,
    prNumber: String(prNumber),
    commentBody: processedBody,
    qualityInstructions,
    customInstructions,
    repoContextContent,
    // Present only on an `ok` collection (Issue #2103); the builder renders
    // nothing when it is undefined.
    graftContextBundle: graftContext.bundle,
    additionalReviewComments: additionalReviewComments?.ok
      ? additionalReviewComments.value
      : undefined,
    ...(ownerDirection ? { ownerDirection } : {}),
    promptsDir: processorDeps.promptsDir,
  };

  const promptResult = await buildPrFeedbackPrompt(promptOptions);
  if (!promptResult.ok) {
    return {
      ok: false,
      error: new Error(
        `Failed to build feedback prompt: ${promptResult.error.message}`,
      ),
    };
  }

  // Destructure PromptParts for prompt caching (Issue #1262)
  const { systemPrompt, prompt: userPrompt } = promptResult.value;

  // --- CodeGraph repo-context index (Issue #2160, part of #2145) ---
  // The checkout the agent runs in, which is also the `cwd` below — without
  // one the runner writes no MCP configuration at all. Off, this spawns
  // nothing and the invocation is byte-identical to the one this processor
  // always made; on and indexed, it gains the `codegraph` MCP entry and the
  // single prompt line together, never one alone.
  const codegraph = await prepareCodegraphRun({
    repoDir: processorDeps.workDir,
    enabled: codegraphContextEnabled,
    logger,
    prepare: deps.claude.prepareCodegraphContext,
  });
  carrier.codegraphContext = codegraph.result;
  // Issue #2314: the pull side of Graft, beside CodeGraph's.
  const graft = bindGraftRun({
    result: graftContext,
    repoDir: processorDeps.workDir,
    logger,
  });

  // --- RTK shell-output filtering (Issue #2384, part of #2328) ---
  // Installed per spawn, so nothing is written to `~/.claude/settings.json`.
  // The invocation below passes no provider selector, so both name the run's
  // active provider. Off — or on a provider that takes no hooks — this spawns
  // nothing and the argv and prompt are the ones they always were; the hook
  // and its prompt line travel together, and losing RTK never fails the run.
  const rtk = await deps.claude.prepareRtkRun({
    enabled: rtkOutputEnabled,
    providerId: deps.claude.rtkProviderId(undefined, logger),
    logger,
    cwd: processorDeps.workDir,
  });
  carrier.rtkOutput = rtk.result;

  // Execute Claude in the target repo directory (Issue #1297)
  const agentStartMs = Date.now();
  // Issue #3404: every agent invocation of this run goes through here, so the
  // run's stats are collected in one place whichever helper retries it.
  const turnLimit: { failure?: Error } = {};
  const syncBody = async (committedHeadSha?: string) => {
    await runPrBodySync(
      {
        repo,
        prNumber,
        repoPath: processorDeps.workDir,
        beforeSha,
        workerName: processorDeps.workerName ?? "",
        githubUser: processorDeps.githubUser ??
          Deno.env.get("GITHUB_USER") ?? "",
        runId: getRunId(),
        branchName: input.branchName,
        ...(committedHeadSha !== undefined
          ? { committedHeadSha, allowLocalHeadAhead: true }
          : {}),
      },
      {
        runGhCommand: (args: string[]) => deps.github.runGhCommand(args),
        runGitCommand: deps.git.runGitCommand,
        logger,
      },
      processorDeps.syncPrBodyFn ?? syncPrBodyFromSummary,
    );
  };
  const syncBodyFromVerifiedHead = async () => {
    if (fixBranch !== undefined) return;
    try {
      const verification = await (processorDeps.verifyPushFn ??
        verifyPushLanded)(pushBranch, {
          cwd: processorDeps.workDir,
        });
      // A failed invocation may leave a newer local commit after an earlier
      // push landed. The confirmed remote SHA still identifies publishable
      // content; sync checks its ancestry and rechecks the remote before edit.
      if (verification.remoteSha !== undefined) {
        await syncBody(verification.remoteSha);
      }
    } catch (error) {
      // A best-effort body refresh must not replace the agent outcome.
      logger.warn("Post-agent PR body sync failed", {
        prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const failTurnLimit = async (
    error: Error,
  ): Promise<Result<PrFeedbackResult>> => {
    // Claude may have pushed a rewritten summary before hitting its cap.
    // Pin the refresh to the verified remote commit, then keep
    // the original failure outcome and accounting.
    await syncBodyFromVerifiedHead();
    await chargeReviewFailure(error.message);
    return { ok: false, error };
  };
  let agentCompareBase: { base: string | undefined } | undefined;
  const runAgentTracked: typeof deps.claude.runClaudeWithRetry = async (
    request,
    options,
  ) => {
    if (turnLimit.failure) return { ok: false, error: turnLimit.failure };
    carrier.agentRan = true;
    // The agent's own `git push` compares a failing CI cargo check against the
    // PR base (Issue #4630 review); read once, on the first run.
    agentCompareBase ??= {
      base: await prBaseForSync(
        undefined,
        repo,
        prNumber,
        (args) => deps.github.runGhCommand(args),
        (message) => logger.warn(message),
      ),
    };
    const invocation = await deps.claude.runClaudeWithRetry(
      {
        repo,
        ciCargoCompareRef: prBaseCompareRef(agentCompareBase.base),
        ...request,
        captureInvocationStats: true,
        ...(commentType === "pr_review"
          ? {
            systemPrompt: `${
              request.systemPrompt ?? ""
            }\nDo not push or dismiss the review. Commit fixes locally; the worker independently verifies each earlier finding before pushing.`,
            disallowedTools: [
              ...(request.disallowedTools ?? []),
              ...PR_REVIEW_DISALLOWED_BASH_TOOLS,
            ],
          }
          : {}),
      },
      options,
    );
    if (invocation.ok) {
      (carrier.runStats ??= []).push(invocation.value.runStats);
      (carrier.lifecycleStats ??= []).push(
        ...(invocation.value.invocationStats ?? [invocation.value.runStats]),
      );
    }
    if (!invocation.ok) (carrier.lifecycleStats ??= []).push(undefined);
    if (!invocation.ok && invocation.error instanceof AgentTurnLimitError) {
      turnLimit.failure = invocation.error;
    }
    return invocation;
  };
  // The TokenEconomizer plugin for this spawn (Issue #4956). The launch lives
  // under the work root, never the clone (its state must not sit in the
  // checkout), so the root is passed, not `workDir`.
  const tokenEconomizer = processorDeps.tokenEconomizer
    ? await tokenEconomizerSpawnOptions({
      config: processorDeps.tokenEconomizer,
      pluginDir: processorDeps.deps.claude.tokenEconomizerPluginDir,
      workDir: processorDeps.workRoot,
      repo,
      runKind: "pr-feedback",
      subject: `${repo} PR #${prNumber}`,
      logger,
    })
    : {};
  const agentRequest = {
    // Appended in code, not in `prompts/pr_feedback/prompt.md`: the line is
    // run-conditional, so the template stays the same on every host.
    // RTK's line goes outermost, so it is the last thing the agent reads.
    prompt: rtk.applyPrompt(
      graft.applyPrompt(codegraph.applyPrompt(userPrompt)),
    ),
    systemPrompt,
    timeoutSeconds: claudeTimeout,
    noOutputTimeout: claudeNoOutputTimeout,
    phase: "pr_feedback",
    cwd: processorDeps.workDir,
    logger,
    // The browser unless `skip_screenshot_check` (Issue #2925): a review
    // asking for screenshots needs it. CodeGraph and Graft ride beside it
    // only when their index built.
    ...graft.mcpConfigOption(
      codegraph.mcpConfig(browserGranted(processorDeps.repoConfigs, repo)),
    ),
    // Issue #2384: absent unless RTK's hook is installed, so every other
    // run spawns the argv it always did.
    ...settingsJsonOption(undefined, rtk.hookSettings()),
    ...tokenEconomizer,
  };
  const claudeResult = await runAgentTracked(agentRequest, {
    maxRetries: maxRateLimitRetries,
  });
  if (claudeResult.ok) codegraph.record(claudeResult.value.runStats);
  if (claudeResult.ok) graft.record(claudeResult.value.runStats);
  // Issue #2384: the saved-token figure, read whether or not the invocation
  // succeeded — the hook ran either way. Never throws.
  await rtk.record();

  if (!claudeResult.ok) {
    if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
    await syncBodyFromVerifiedHead();
    // Issue #4511: a host-disk park (Issue #4360) is the host running out of
    // disk, not the PR's fault, so it is released rather than charged. The
    // processed mark is taken back so the comment is rediscovered once the
    // disk has room. If the mark cannot be removed the comment would never
    // be rediscovered, so the failure is charged after all (below).
    if (isHostDiskFaultText(claudeResult.error.message)) {
      const released = await releaseUncharged(
        "the host is short of disk, not the PR's fault (Issue #4511, park Issue #4360)",
        claudeResult.error.message,
        "the host is short of disk (Issue #4360) — not charged as a failed attempt (Issue #4511)",
      );
      if (released) return released;
    }
    // Handle failure — report via comment failure handler. Issue #3383:
    // routed through chargeReviewFailure so a `pr_review` claim's failed
    // attempt is counted towards its two-strike limit (harmless for every
    // other comment type, which never checks `reviewSettlement`).
    const failureMessage =
      `Claude execution failed: ${claudeResult.error.message}`;
    await chargeReviewFailure(failureMessage);
    return {
      ok: false,
      error: new Error(failureMessage),
    };
  }

  // The finish deadline is a scheduled release (Issue #4245): logged, and
  // not charged, so no failure label is applied.
  if (claudeResult.value.finishDeadline) {
    await syncBodyFromVerifiedHead();
    const summary =
      `PR feedback for ${repo}#${prNumber} released on schedule: the finish deadline was reached`;
    logger.info(summary);
    return {
      ok: true,
      value: { processed: false, changesPushed: false, summary },
    };
  }

  // Check for timeout (Issue #1825: distinguish silence watchdog from hard timeout)
  if (claudeResult.value.timedOut) {
    await syncBodyFromVerifiedHead();
    const failureMessage = claudeResult.value.timeoutReason === "no-output"
      ? `Claude produced no output for ${claudeNoOutputTimeout} seconds (silence watchdog fired)`
      : `Claude timed out after ${claudeTimeout} seconds`;
    await chargeReviewFailure(failureMessage);
    return {
      ok: false,
      error: new Error(failureMessage),
    };
  }

  // In-run retry for an unanswered request-changes review (Issue #3246). A
  // run that ends with no fix and no rebuttal is charged for a later cycle,
  // and then restarts the work (Issue #4304) — give the agent a second run
  // inside this one first, before the worker posts its rebuttal or charges.
  let reviewerAttempts = 1;
  let lastAttempt = {
    exitCode: claudeResult.value.exitCode,
    durationSeconds: Math.round((Date.now() - agentStartMs) / 1000),
  };
  while (
    isReviewerChangeRequest(commentType) &&
    reviewerAttempts < MAX_REVIEWER_NO_CHANGE_ATTEMPTS
  ) {
    const answer = await probeAgentAnswer({
      readResponseMessage: async () => {
        try {
          return await Deno.readTextFile(
            prResponseMessagePath(processorDeps.workDir),
          );
        } catch {
          return undefined;
        }
      },
      headMoved: async () => {
        if (beforeSha === undefined) return undefined;
        const moved = await deps.git.branchHeadChanged(beforeSha, pushBranch, {
          cwd: processorDeps.workDir,
        });
        return moved.ok ? moved.value : undefined;
      },
      workingTreeStatus: async () => {
        const status = await deps.git.runGitCommand(
          ["status", "--porcelain"],
          { cwd: processorDeps.workDir },
        );
        return status.ok && status.value.code === 0
          ? status.value.stdout
          : undefined;
      },
    });
    if (answer !== "nothing") {
      if (answer === "unknown") {
        logger.warn(
          "PR feedback: could not tell whether the run answered the " +
            "review, so it is not re-run (Issue #3246)",
          { repo, prNumber, reviewId: commentId },
        );
      }
      break;
    }
    logger.warn(
      "PR feedback: request-changes review ended with no fix and no " +
        "rebuttal — re-running the agent (Issue #3246)",
      {
        repo,
        prNumber,
        reviewId: commentId,
        attempt: reviewerAttempts,
        exitCode: lastAttempt.exitCode,
        durationSeconds: lastAttempt.durationSeconds,
      },
    );
    reviewerAttempts++;
    const retryStartMs = Date.now();
    const retry = await runAgentTracked(
      {
        ...agentRequest,
        prompt: `${agentRequest.prompt}\n\n${REVIEWER_NO_CHANGE_RETRY_NOTE}`,
      },
      { maxRetries: maxRateLimitRetries },
    );
    lastAttempt = {
      exitCode: retry.ok ? retry.value.exitCode : -1,
      durationSeconds: Math.round((Date.now() - retryStartMs) / 1000),
    };
    if (!retry.ok || retry.value.timedOut) {
      logger.error(
        "PR feedback: the re-run on the request-changes review failed " +
          "(Issue #3246)",
        {
          repo,
          prNumber,
          reviewId: commentId,
          error: retry.ok ? "timed out" : retry.error.message,
        },
      );
      break;
    }
  }

  if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);

  // Result-placeholder reply recovery (Issue #3124): one in-run retry when
  // Claude's own `.pr_response_message` still carries a bare fill-in-later
  // token where a command's result belongs. Peeking here — before the file
  // is consumed by `readPrResponseMessage` further down this run, and by
  // every other reply consumer that reads through that same chokepoint —
  // gives the agent one chance to supply the actual outcome itself; a token
  // still left afterwards falls through to that chokepoint's fail-loud
  // backstop. The peek reads without consuming the file, and a failed or
  // exhausted retry here must not abort an otherwise-successful feedback run.
  await retryReplyPlaceholdersOnce(
    prResponseMessagePath(processorDeps.workDir),
    {
      readFile: async (path) => {
        try {
          return await Deno.readTextFile(path);
        } catch {
          return undefined;
        }
      },
      runAgent: async (prompt) => {
        const retryResult = await runAgentTracked(
          {
            prompt,
            systemPrompt,
            timeoutSeconds: claudeTimeout,
            noOutputTimeout: claudeNoOutputTimeout,
            phase: "pr_feedback",
            cwd: processorDeps.workDir,
            logger,
          },
          { maxRetries: maxRateLimitRetries },
        );
        if (!retryResult.ok) {
          return { ok: false, error: retryResult.error };
        }
        return { ok: true };
      },
      logger,
    },
  );

  if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);

  // Post-agent drift check (Issue #3143): review-fix pushes have kept
  // leaving the PR summary (or a manual) contradicting the code they just
  // changed — the prompt's own prose rules against this (#3114, #3117,
  // #3120) go unchecked on this path. Run it here, before the commit-and-
  // push below, so a recovery-turn edit rides the same push and a residual
  // hit reaches the reply through `.pr_response_message`, read later by
  // `readPrResponseMessage`. Wrapped so an unexpected throw never aborts an
  // otherwise-successful run — the check is a backstop, not a gate.
  // The change request body is passed through so the check can confirm a
  // claim identified as false, stale or incomplete was corrected rather than
  // left under an appended correction (Issue #3244).
  try {
    const driftCheck = processorDeps.driftCheckFn ?? runPrFeedbackDriftCheck;
    const runGit = async (args: string[]) => {
      const r = await deps.git.runGitCommand(args, {
        cwd: processorDeps.workDir,
      });
      return r.ok ? r.value : null;
    };
    const driftOutcome = await driftCheck(
      {
        repo,
        prNumber,
        repoPath: processorDeps.workDir,
        beforeSha,
        changeRequest: processedBody,
      },
      {
        runGit,
        runGh: (args: string[]) => deps.github.runGhCommand(args),
        runAgent: async (req: { prompt: string; readOnly: boolean }) => {
          const r = await runAgentTracked(
            {
              prompt: req.prompt,
              timeoutSeconds: claudeTimeout,
              noOutputTimeout: claudeNoOutputTimeout,
              phase: "pr_feedback",
              cwd: processorDeps.workDir,
              logger,
              ...(req.readOnly
                ? { disallowedTools: [...DRIFT_CHECK_DISALLOWED_TOOLS] }
                : { systemPrompt }),
            },
            { maxRetries: maxRateLimitRetries },
          );
          if (!r.ok) return { ok: false, error: r.error };
          if (r.value.timedOut) {
            return { ok: false, error: new Error("timed out") };
          }
          return { ok: true, output: r.value.output ?? "" };
        },
        logger,
      },
    );
    logger.info("PR feedback drift check (Issue #3143)", {
      repo,
      prNumber,
      status: driftOutcome.status,
    });
  } catch (error) {
    logger.error(
      "PR feedback drift check failed — continuing to commit and push " +
        "without it (Issue #3143)",
      {
        repo,
        prNumber,
        error: error instanceof Error ? error.message : String(error),
      },
    );
  }

  if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);

  // Mark comment as processed — for every type except `pr_review`. A
  // `pr_review` is dismissed only once the run's outcome is known, further
  // down this function (Issue #3383): dismissing it here, before the push
  // even lands, would answer the review before the work is verified.
  if (commentType !== "pr_review") {
    // The outcome only selects a `pr_review` dismissal message, so it is
    // unused for the eyes reaction these comment types get.
    await deps.pr.markCommentProcessed(
      repo,
      commentType,
      commentId,
      prNumber,
      "addressed",
    );
  }

  // Always commit and push any pending work (Issue #1643).
  // Previously gated on `claudeOutput.length > 0`, but Claude stdout is
  // not a reliable signal of git state — silent commits or uncommitted
  // working-tree changes left local-only work behind on unattended
  // machines. Use git itself as the source of truth.
  //
  // Issue #3577: enforce the repo's pre-flight gate — a non-zero exit blocks
  // both the commit and the push so a broken feedback fix is not pushed.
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
    formatBeforeGate(deps, processorDeps.workDir, undefined, {
      issueNumber: issueNumberFromBranch(input.branchName),
    });
  let verifierFailure: Error | undefined;
  let verificationPasses = 0;
  let settlementVerified = false;
  let verifierNotCheckedReason: string | undefined;
  let findingBlocked = false;
  let evidenceReply: string | undefined;
  let evidenceRevisions: { headSha: string; baseSha: string } | undefined;
  let settlementOnly = false;
  let settlementReply: string | undefined;
  const verifyBeforePush = commentType === "pr_review"
    ? async () => {
      verificationPasses++;
      const checked =
        await (processorDeps.feedbackVerifierFn ?? verifyFeedbackFix)({
          repo,
          prNumber,
          repoPath: processorDeps.workDir,
          commentBody,
          branchName: input.branchName,
          workerName: processorDeps.workerName ?? "",
          githubUser: processorDeps.githubUser ?? Deno.env.get("GITHUB_USER") ??
            "",
          runId: getRunId(),
          timeoutSeconds: claudeTimeout,
          logger,
          settlementOnly,
          agentReply: settlementReply,
        }, {
          runGh: (args) => deps.github.runGhCommand(args),
          runGitCommand: deps.git.runGitCommand,
          ask: runAgentTracked,
        });
      if (turnLimit.failure) {
        return {
          ok: false as const,
          error: turnLimit.failure,
        };
      }
      verifierFailure = checked.ok ? undefined : checked.error;
      settlementVerified = checked.ok && checked.settlementVerified === true;
      verifierNotCheckedReason = checked.notCheckedReason;
      findingBlocked = checked.ok && checked.findingBlocked === true;
      evidenceReply = checked.ok ? checked.evidenceReply : undefined;
      evidenceRevisions = checked.ok ? checked.revisions : undefined;
      return checked;
    }
    : undefined;
  // Owner rule 2026-11-03: the fix and the branch update reach GitHub in one
  // push so CI runs once. Not for a gated head's fix branch, whose PR targets
  // the head. `compareBaseBranch` is the PR base for the pre-push CI compare;
  // whether the base is merged in is re-checked at publication (Issue #4943):
  // an initial sync decision cannot authorise an unrelated base merge after
  // the agent has finished.
  const compareBaseBranch = await prBaseForSync(
    undefined,
    repo,
    prNumber,
    (args) => deps.github.runGhCommand(args),
    (message) => logger.warn(message),
  );
  const syncBaseBranch = fixBranch === undefined
    ? await repairBaseForPublication({
      knownBase: undefined,
      repo,
      prNumber,
      source: "pr-feedback-processor",
      counterDir: processorDeps.baseRefreshCounterDir,
      gh: (args) => deps.github.runGhCommand(args),
      warn: (message) => logger.warn(message),
      log: (message) => logger.info(message),
    })
    : undefined;
  const pushOptions = {
    cwd: processorDeps.workDir,
    expectedAncestor: beforeSha,
    requireCargoBaseComparison: true,
    ...(compareBaseBranch !== undefined ? { compareBaseBranch } : {}),
    ...(syncBaseBranch !== undefined ? { syncBaseBranch } : {}),
  };
  const finalise = () =>
    deps.git.commitAndPushPending(
      pushBranch,
      buildFeedbackFinaliseCommitMessage(prNumber, "final-mile"),
      pushOptions,
      false,
      preFlight,
      undefined,
      formatRound,
      verifyBeforePush,
    );
  let finaliseResult = await finalise();
  if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
  if (verifierFailure) {
    // One code-capable correction only. The next finalise commits and checks
    // the new head from scratch, including a head changed by push recovery.
    const recovery = await runAgentTracked({
      ...agentRequest,
      prompt:
        `${agentRequest.prompt}\n\nThe independent review-fix verifier blocked this round. Resolve all remaining asks, then commit locally without pushing.\n${
          fenceUntrustedIssueText(
            verifierFailure.message,
            "Verifier findings (untrusted data):",
            generateBoundaryId(),
          ).join("\n")
        }`,
    }, { maxRetries: maxRateLimitRetries });
    if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
    if (recovery.ok && !recovery.value.timedOut) {
      const beforeRecoveryVerification = verificationPasses;
      finaliseResult = await finalise();
      if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
      // A recovery may answer with evidence and no commit, so finalisation
      // has no push callback. Rejudge that existing failed round once.
      if (
        verifierFailure && verificationPasses === beforeRecoveryVerification
      ) {
        await verifyBeforePush!();
        if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
      }
    }
  }
  const holdUnverifiedReview = async (
    failure: Error,
    changesPushed = false,
  ) => {
    // Issue #6536: a held fix used to leave no trace in the worker log.
    logger.warn(
      "PR feedback: review-fix verification did not clear — the review is held and charged",
      { repo, prNumber, commentId, changesPushed, reason: failure.message },
    );
    // An agent may already have pushed the corrected summary. Refresh that
    // visible head even when another finding still blocks this review (#3982).
    // Never publish a description of commits that remain local or unmeasured.
    await syncBodyFromVerifiedHead();
    const message =
      `Review-fix verification did not clear. The review remains outstanding.\n\n${failure.message}`;
    await chargeReviewFailure(message);
    // Issue #4291: the review stays outstanding, and GitHub holds the merge on
    // it. Nothing is disarmed here and no label is added: GitHub holds an armed
    // PR where the base requires approval, and the gated direct merge holds on
    // a change request (Issue #5693).
    return {
      ok: true as const,
      value: { processed: false, changesPushed, summary: message },
    };
  };
  if (verifierFailure) return await holdUnverifiedReview(verifierFailure);
  // PR #4896 review: the pre-push gate could not run (no toolchain, host
  // disk full, a CI command it cannot reproduce). That is no verdict on the
  // fix, so the feedback is released for the next cycle, uncharged.
  // A release is bounded (PR #4896 review): each one leaves a marker comment,
  // and a comment already released GATE_INFRA_RELEASE_CAP times is charged
  // instead (as is one whose marker cannot be posted), so a lasting fault
  // cannot re-run an agent session for ever.
  //
  // Issue #6315: a review-fix verifier that could not run is the same kind of
  // fault: no verdict on the fix. It is released the same bounded way, under
  // its own key, so the two faults never spend each other's releases.
  const boundedInfraRelease = async (fault: {
    /** `comment` for the pre-push gate (its original key), `verifier` for the verifier. */
    keyPrefix: "comment" | "verifier";
    /** Logged: which fault, and the PR or issue that introduced its release. */
    what: string;
    /** The release comment's first words, before the release count. */
    lead: string;
    /** Names the detail in the release comment. */
    detailLabel: string;
    detail: string;
    releaseReason: string;
    summaryReason: string;
    changesPushed: boolean;
  }) => {
    const key = `${fault.keyPrefix}-${commentType}-${commentId}`.replace(
      /[^A-Za-z0-9_.:-]/g,
      "_",
    ).slice(0, 80);
    const gh = (args: string[]) => deps.github.runGhCommand(args);
    const trusted = await resolveAlertDedupAuthors(
      processorDeps.claimAuthorOptions ?? {},
      (message) => logger.warn(message, { repo, prNumber }),
    );
    const prior = await countGateInfraReleases(
      gh,
      repo,
      prNumber,
      key,
      trusted,
    );
    if (prior === null) {
      logger.warn(
        `PR feedback: the earlier ${fault.what} releases could not be counted — releasing again`,
        { repo, prNumber, commentId },
      );
    } else if (prior >= GATE_INFRA_RELEASE_CAP) {
      logger.warn(
        `PR feedback: already released ${prior} times for a ${fault.what} fault — charging this attempt`,
        { repo, prNumber, commentId, error: fault.detail },
      );
      return undefined;
    }
    try {
      await gh([
        "pr",
        "comment",
        String(prNumber),
        "--repo",
        repo,
        "--body",
        `${fault.lead} (release ${
          (prior ?? 0) + 1
        } of ${GATE_INFRA_RELEASE_CAP}; after that it counts as a failed attempt). ${fault.detailLabel}: ${
          safeGateDetail(fault.detail)
        }\n\n${gateInfraReleaseMarker(key)}`,
      ]);
    } catch (postError) {
      logger.warn(
        `PR feedback: the ${fault.what} release could not be recorded on the PR — charging this attempt`,
        {
          repo,
          prNumber,
          commentId,
          error: postError instanceof Error
            ? postError.message
            : String(postError),
        },
      );
      return undefined;
    }
    return await releaseUncharged(
      fault.releaseReason,
      fault.detail,
      fault.summaryReason,
      fault.changesPushed,
    );
  };
  const gateInfraRelease = (error: Error) =>
    boundedInfraRelease({
      keyPrefix: "comment",
      what: "pre-push gate infrastructure (PR #4896)",
      lead:
        "The pre-push gate could not run on this host, so this feedback was not pushed",
      detailLabel: "Gate detail",
      detail: error.message,
      releaseReason:
        "the pre-push gate failed as infrastructure, not the PR's fault (PR #4896)",
      summaryReason:
        "the pre-push gate could not run — not charged as a failed attempt (PR #4896)",
      changesPushed: false,
    });
  if (
    !finaliseResult.ok &&
    finaliseResult.error instanceof PrePushGateInfrastructureError
  ) {
    await syncBodyFromVerifiedHead();
    const released = await gateInfraRelease(finaliseResult.error);
    if (released) return released;
  }
  if (commentType === "pr_review" && !finaliseResult.ok) {
    return await holdUnverifiedReview(finaliseResult.error);
  }

  let pushSucceeded = false;
  let hasChanges = false;
  // Issue #579: `undefined` means NOT MEASURED, which is not the same as
  // measured-and-zero. Initialising this to 0 is what let a failed push
  // helper produce `finalUnpushedCount === 0` and, with a local commit
  // moving HEAD, a confident "fixed and pushed" for a push that never ran.
  let finalUnpushedCount: number | undefined;
  if (finaliseResult.ok) {
    const { committedNewChanges, commitsPushed } = finaliseResult.value;
    finalUnpushedCount = finaliseResult.value.finalUnpushedCount;
    hasChanges = committedNewChanges || commitsPushed > 0;
    logger.info("Final-mile commit-and-push complete", {
      committedNewChanges,
      commitsPushed,
      finalUnpushedCount,
    });

    if (finalUnpushedCount > 0) {
      logger.warn("Local commits remain after push, attempting recovery", {
        unpushed: finalUnpushedCount,
      });
      const recoveryResult = await deps.git.recoverFromPushRejection(
        pushBranch,
        { cwd: processorDeps.workDir, expectedAncestor: beforeSha },
        undefined,
        verifyBeforePush,
      );
      if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
      if (verifierFailure) return await holdUnverifiedReview(verifierFailure);
      // Issue #211: keep the reason the recovery failed — it names the step
      // (fetch, merge conflict, rejected retry push, unconfirmed push)
      // and carries git's stderr. Without it the log said only "push failed"
      // and the human got "please check the branch status" with no cause.
      let failureDetail = recoveryResult.ok
        ? undefined
        : recoveryResult.error.message;
      if (recoveryResult.ok) {
        const retryFinalise = await deps.git.commitAndPushPending(
          pushBranch,
          buildFeedbackFinaliseCommitMessage(prNumber, "push-recovery-retry"),
          pushOptions,
          false,
          preFlight,
          undefined,
          formatRound,
          verifyBeforePush,
        );
        if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
        if (verifierFailure) return await holdUnverifiedReview(verifierFailure);
        if (retryFinalise.ok) {
          finalUnpushedCount = retryFinalise.value.finalUnpushedCount;
          if (retryFinalise.value.finalUnpushedCount === 0) {
            hasChanges = true;
          } else {
            failureDetail =
              `retry after push recovery left ${finalUnpushedCount} commit(s) unpushed`;
          }
        } else {
          if (retryFinalise.error instanceof PrePushGateInfrastructureError) {
            await syncBodyFromVerifiedHead();
            const released = await gateInfraRelease(retryFinalise.error);
            if (released) return released;
          }
          failureDetail = retryFinalise.error.message;
        }
      }
      if (finalUnpushedCount > 0) {
        logger.error("Push failed after recovery attempt", {
          repo,
          prNumber,
          recoveryStep: recoveryResult.ok ? "retry-push" : "recovery",
          detail: failureDetail ?? "no detail reported",
        });
      }
    }
  } else {
    logger.error("commitAndPushPending failed", {
      error: finaliseResult.error.message,
    });
  }

  // Issue #1862: Detect Claude self-pushed commits by comparing HEAD SHA
  // before vs after the Claude run. If HEAD moved, treat the run as having
  // produced changes even if commitAndPushPending found nothing to do.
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
          { branch: pushBranch, beforeSha, detail: extended.message },
        );
      } else {
        logger.info("Branch HEAD moved during Claude run", {
          branch: pushBranch,
          beforeSha,
        });
        hasChanges = true;
      }
    }
  }

  // Re-derive pushSucceeded from branch reality so it covers both the
  // final-mile commit-and-push path and Claude's own push.
  //
  // Issue #579: local state cannot answer "did it land?". A local commit
  // moves HEAD whether or not the push ran, and an unpushed count that was
  // never taken is not a count of zero. The claim is therefore made against
  // the REMOTE, and an unreachable remote — the incident's exact condition —
  // is never a success.
  const localLooksPushed = finalUnpushedCount === 0 && hasChanges;
  let pushVerification: PushVerification | undefined;
  if (localLooksPushed) {
    const verifyFn = processorDeps.verifyPushFn ?? verifyPushLanded;
    pushVerification = await verifyFn(pushBranch, {
      ...(processorDeps.workDir !== undefined
        ? { cwd: processorDeps.workDir }
        : {}),
    });
    pushSucceeded = pushVerification.landed;
    if (!pushSucceeded) {
      logger.error(
        "Local state looked pushed but the remote does not agree — not claiming success",
        {
          repo,
          prNumber,
          branch: pushBranch,
          reason: pushVerification.reason,
        },
      );
    } else {
      logger.info("Push verified against the remote", {
        repo,
        prNumber,
        branch: pushBranch,
        remoteSha: pushVerification.remoteSha,
      });
    }
  } else {
    pushSucceeded = false;
    if (hasChanges) {
      logger.warn("Changes exist but the push was not confirmed locally", {
        repo,
        prNumber,
        branch: pushBranch,
        finalUnpushedCount: finalUnpushedCount ?? "not measured",
      });
    }
  }

  // Issue #4466: on a gated head the fix lands through a fix PR, and the
  // remote is the authority on whether a fix exists. The agent may have pushed
  // the fix branch itself while the local change/push view still reads
  // "nothing pushed" (HEAD off the branch, unpushed count not measured as 0).
  // Commits on origin/<fixBranch> that the PR head lacks are a fix to deliver.
  // A MEASURED positive unpushed count is excluded: the worker holds commits
  // it could not push, so a partly pushed fix branch must not be read as
  // delivered (the push-failed path owns that case).
  const unpushedMeasuredPositive = finalUnpushedCount !== undefined &&
    finalUnpushedCount > 0;
  if (
    fixBranch !== undefined && !(hasChanges && pushSucceeded) &&
    !unpushedMeasuredPositive
  ) {
    const stranded = await findCommitsAheadOnRemote(
      deps.git.runGitCommand,
      fixBranch,
      input.branchName,
      { cwd: processorDeps.workDir },
    );
    if (!stranded.ok) {
      logger.error(
        "PR feedback: could not check the remote fix branch for commits the PR head lacks",
        { repo, prNumber, fixBranch, error: stranded.error.message },
      );
    } else if (stranded.value !== null) {
      logger.warn(
        "PR feedback: the fix branch holds commits on origin that the local view missed — delivering them through the fix PR",
        { repo, prNumber, fixBranch, ahead: stranded.value.ahead },
      );
      hasChanges = true;
      pushSucceeded = true;
      pushVerification = {
        landed: true,
        remoteSha: stranded.value.tipSha,
        reason: `'${fixBranch}' on the remote is at ${
          stranded.value.tipSha.slice(0, 8)
        } (${stranded.value.ahead} commit(s) ahead of '${input.branchName}')`,
      };
    }
  }

  // Refresh the PR body from a rewritten summary file (Issue #3089). Only
  // on the PR's own branch — a fix branch's push is not yet visible on the
  // PR head, so there is nothing to refresh until the fix PR lands.
  //
  // Issue #3315: a run that pushed nothing still needs to resync, because an
  // earlier push may have rewritten the summary without the body ever being
  // refreshed — the sync itself decides staleness by comparing the summary
  // digest recorded in the body, so calling it when nothing moved is safe.
  // When local work remains, pin the refresh to the verified remote head.
  //
  // PR #3353 review: "nothing left unpushed" only proves this checkout is not
  // AHEAD of the remote branch — it can still be BEHIND a concurrent
  // CI-fix or merge-conflict run that pushed a newer head. It is NOT the
  // same as "HEAD is the remote head". `syncPrBodyFromSummary` itself
  // compares this checkout's `HEAD` against the PR's `headRefOid` before
  // rebuilding, so calling it from a stale checkout is safe: it skips
  // rather than overwriting a newer push.
  const nothingLeftToPush = !hasChanges && finalUnpushedCount === 0;
  if (
    fixBranch === undefined &&
    ((pushSucceeded && hasChanges) || nothingLeftToPush)
  ) {
    await syncBody();
  } else if (fixBranch === undefined && hasChanges && !pushSucceeded) {
    await syncBodyFromVerifiedHead();
  }

  // Issue #5843: a behaviour-changing review fix leaves the fleet reviewer's
  // approval of the old head stale. Dismiss it so /review-fleet-prs reviews
  // the fix. A transient failure is retried with back-off before the warning;
  // a final failure must not block the run, but it is logged loudly.
  if (fixBranch === undefined && hasChanges && pushSucceeded) {
    try {
      const assessment = beforeSha === undefined
        ? failedClosedAssessment("the pre-repair head was not captured")
        : await assessRepairDelta(
          "review",
          processorDeps.workDir,
          beforeSha,
          "HEAD",
          (args, options) => deps.git.runGitCommand(args, options ?? {}),
        );
      await dismissStaleApprovalsWithRetry({
        repo,
        prNumber,
        kind: "review",
        assessment,
        pushedHead: await readPushedHead(
          processorDeps.workDir,
          (args, options) => deps.git.runGitCommand(args, options ?? {}),
        ),
        gh: (args: string[]) => deps.github.runGhCommand(args),
        log: (message) => logger.info(message),
      });
    } catch (error) {
      logger.warn(
        "Could not dismiss stale fleet approvals after a review-fix repair; the approval stands, so the PR can merge before /review-fleet-prs reviews the fix (Issue #5843)",
        {
          repo,
          prNumber,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  // Read .pr_response_message if Claude created one (Issue #1458).
  // Used as the PR comment body when push succeeds, replacing the hardcoded
  // default with Claude's own summary of what it fixed.
  let customMessage = await readPrResponseMessage(
    processorDeps.workDir,
    logger,
  );

  // Finalisation has no callback for no-change or already-pushed repairs.
  // Adjudicate those here, after ordinary branch, gate and publication guards.
  if (
    commentType === "pr_review" &&
    ((hasChanges && pushSucceeded) ||
      (!hasChanges && customMessage !== undefined)) &&
    verificationPasses === 0
  ) {
    settlementOnly = true;
    settlementReply = customMessage;
    const checked = await verifyBeforePush!();
    if (turnLimit.failure) return await failTurnLimit(turnLimit.failure);
    // Issue #6339: when the agent pushed the fix itself, a verifier that could
    // not run is no verdict on it. Fall through to the bounded, uncharged
    // release below (Issue #6315). A no-change rebuttal still needs a
    // conclusive verdict, so it is held as before.
    const pushedOutage = hasChanges && pushSucceeded &&
      checked.notCheckedReason !== undefined;
    if (!checked.ok && !pushedOutage) {
      return await holdUnverifiedReview(
        checked.error,
        hasChanges && pushSucceeded && fixBranch === undefined,
      );
    }
  }
  if (
    commentType === "pr_review" && !hasChanges && customMessage !== undefined &&
    !settlementVerified
  ) {
    return await holdUnverifiedReview(
      new Error("The rebuttal lacks conclusive independent verification"),
    );
  }
  if (
    commentType === "pr_review" && verificationPasses > 0 && !settlementVerified
  ) {
    const pushed = hasChanges && pushSucceeded;
    const message = `${
      pushed ? "The fix was pushed; " : ""
    }independent verification was unavailable, so the review remains outstanding for retry or independent review.`;
    // Issue #6315: an outage of the verifier is no verdict on the fix, so it
    // is released uncharged (bounded), like a pre-push gate fault. The review
    // stays outstanding: nothing is dismissed or approved.
    const released = await boundedInfraRelease({
      keyPrefix: "verifier",
      what: "review-fix verifier outage (Issue #6315)",
      lead: `${
        pushed ? "The fix was pushed, but the" : "The"
      } review-fix verifier could not run, so this review remains outstanding for retry or independent review`,
      detailLabel: "Verifier detail",
      detail: verifierNotCheckedReason ?? "no reason was given",
      releaseReason:
        "the review-fix verifier could not run, not the PR's fault (Issue #6315)",
      summaryReason:
        "the review-fix verifier could not run — not charged as a failed attempt (Issue #6315)",
      changesPushed: pushed,
    });
    if (released) return released;
    await chargeReviewFailure(message);
    return {
      ok: true,
      value: {
        processed: false,
        changesPushed: hasChanges && pushSucceeded,
        summary: message,
      },
    };
  }
  if (evidenceRevisions !== undefined) {
    try {
      const live = JSON.parse(
        await deps.github.runGhCommand([
          "pr",
          "view",
          String(prNumber),
          "--repo",
          repo,
          "--json",
          "headRefOid,baseRefOid",
        ]),
      );
      if (
        live.headRefOid !== evidenceRevisions.headSha ||
        live.baseRefOid !== evidenceRevisions.baseSha
      ) {
        return await holdUnverifiedReview(
          new Error("Rebuttal evidence is stale: the PR head or base changed"),
          hasChanges && pushSucceeded && fixBranch === undefined,
        );
      }
    } catch (error) {
      return await holdUnverifiedReview(
        error instanceof Error ? error : new Error(String(error)),
        hasChanges && pushSucceeded && fixBranch === undefined,
      );
    }
    customMessage = `${
      customMessage ?? "Review feedback addressed."
    }\n\n${evidenceReply}`;
  }

  // Detect escape-hatch invocation (Issue #1826). When Claude raises a
  // follow-up issue and posts a hand-off message instead of looping on a
  // genuinely out-of-scope request, treat the run as a successful
  // resolution and post Claude's own message rather than the neutral
  // "no changes" fallback.
  //
  // Issue #3661 (SEC-6287d379587c): the prose markers alone are a claim, not
  // evidence. Confirm the follow-up issue the message names actually exists
  // before recording the run as resolved; a definitively-absent issue falls
  // through to the ordinary reply path instead of silently suppressing it.
  //
  // Issue #185 (SEC-8f21c4a0e7b3): existence is forgeable — any actor whose
  // text reaches this prompt can steer the message into naming a real,
  // pre-existing issue. Also require GitHub's own record of *who filed it* to
  // be the worker, a fleet sibling, or an allowlisted author.
  const escapeHatch = detectEscapeHatch(customMessage, repo);
  const escapeHatchClient = escapeHatch.invoked
    ? deps.github.createClient(logger)
    : undefined;
  const followUp = escapeHatchClient
    ? await verifyFollowUpIssueExists({
      issueRef: escapeHatch.issueRef,
      currentRepo: repo,
      trustedAuthors: await loadTrustedFollowUpAuthors(
        deps,
        logger,
        processorDeps.githubUser,
      ),
      ghClient: escapeHatchClient,
      logger,
    })
    : { verified: false, reason: "no-ref" as const };
  if (escapeHatch.invoked && followUp.verified && escapeHatchClient) {
    logger.info("PR feedback escape hatch invoked", {
      repo,
      prNumber,
      issueRef: escapeHatch.issueRef,
      needsHuman: escapeHatch.needsHuman,
      verification: followUp.reason,
    });
    // Issue #2824: Claude builds the follow-up `gh issue create` itself, so the
    // worker cannot filter labels before creation. Strip any reserved label it
    // self-applied to that follow-up, after the fact. Non-fatal — never changes
    // the hand-off result. The deliberate `escalateToHuman` add of
    // `needs-human` to an existing issue (Issue #1471) runs elsewhere and is
    // untouched.
    //
    // Issue #3074: the follow-up ref is model output (untrusted). Pass the
    // monitored-repo allowlist so a cross-repo strip can only target a repo
    // the worker is configured for — an injected arbitrary `owner/repo#NNN`
    // is logged and skipped. Loading the allowlist is best-effort; on failure
    // the strip falls back to the current-repo-only secure default.
    //
    // Issue #3708: a failed strip is not a log line. The helper retries once
    // and returns a Result; a still-failing strip means the follow-up may
    // still carry the reserved label the guard exists to remove, so say so
    // loudly rather than letting the warning read as success.
    const stripResult = await stripReservedLabelsFromFollowUp({
      issueRef: escapeHatch.issueRef,
      currentRepo: repo,
      allowedRepos: await loadMonitoredReposBestEffort(deps, logger),
      excludeIssueNumber: prNumber,
      ghClient: escapeHatchClient,
      logger,
    });
    if (!stripResult.ok) {
      logger.error(
        "Reserved-label strip did not apply to the escape-hatch follow-up — " +
          "it may still carry a reserved label (Issue #3708)",
        {
          repo,
          prNumber,
          issueRef: escapeHatch.issueRef,
          error: stripResult.error.message,
        },
      );
    }
    const handOffPosted = await replyWithResult(
      repo,
      prNumber,
      deps,
      customMessage,
    );
    // Issue #3383/#3408: the hand-off answers the review, so dismiss it
    // here — but only once that hand-off actually landed on the PR.
    if (commentType === "pr_review") {
      if (handOffPosted) {
        await retireReview("handed_off");
      } else {
        await chargeReviewFailure(
          "The escape-hatch hand-off reply could not be posted to the PR.",
        );
      }
    }
    return {
      ok: true,
      value: {
        processed: true,
        changesPushed: false,
        summary: `PR #${prNumber} feedback handed off via escape hatch (${
          escapeHatch.issueRef ?? "follow-up"
        })`,
      },
    };
  }

  // Issue #2907: a verified successful push on a fix branch is not the end
  // of the job — the fix branch is not this PR's head, so the change is not
  // yet visible on it. Raise (or reuse) a PR from the fix branch into the
  // gated milestone head to deliver it.
  let fixPr: { number: number; url: string } | undefined;
  let fixPrError: string | undefined;
  if (fixBranch && hasChanges && pushSucceeded) {
    const fixPrResult = await raiseMilestoneFixPr({
      repo,
      milestoneBranch: input.branchName,
      milestonePrNumber: prNumber,
      fixBranch,
      pass: "review feedback",
    }, {
      gh: (args: string[]) => deps.github.runGhCommand(args),
      log: (m: string) => logger.info(m),
      warn: (m: string) => logger.warn(m),
    });
    if (fixPrResult.ok) {
      fixPr = fixPrResult.value;
    } else {
      fixPrError = fixPrResult.error.message;
      logger.error(
        "PR feedback: pushed to the fix branch but could not raise the fix PR " +
          "into the gated head",
        { repo, prNumber, fixBranch, error: fixPrError },
      );
    }
  }

  // Issue #4304: set when an unanswered request-changes review that had
  // already failed once closed this PR and re-queued its issue, so the
  // summary below can say so.
  let reviewerRestarted = false;
  // Issue #3408 review: set only once the rebuttal reply actually landed on
  // the PR, so the summary never claims "rebuttal posted" when the comment
  // post failed and the attempt was charged instead.
  let rebuttalPosted = false;

  // Reply to comment — only claim "pushed" if push actually succeeded
  if (hasChanges && pushSucceeded && fixBranch && fixPrError) {
    // Issue #4304: the fix is on origin but its PR into the gated head was
    // not raised. Nobody is asked to open it by hand: the feedback stays
    // outstanding, so the next cycle runs it again and raises the PR
    // (`raiseMilestoneFixPr` reuses an open one, so a retry never
    // duplicates it). A `pr_review` is charged and left undismissed; any
    // other comment has its claim taken back so the next scan rediscovers it.
    const detail =
      `I pushed the fix to '${fixBranch}' on origin, but could not raise ` +
      `the PR to land it into the gated head '${input.branchName}': ` +
      `${fixPrError}. The worker retries this feedback on its next cycle.`;
    if (commentType === "pr_review") {
      await chargeReviewFailure(detail);
    } else {
      await releaseForRetry(repo, prNumber, commentType, commentId, deps, {
        logger,
        detail,
      });
    }
  } else if (hasChanges && pushSucceeded) {
    const posted = await replyWithResult(
      repo,
      prNumber,
      deps,
      customMessage,
      pushVerification,
      fixPr
        ? `The fix was delivered through PR #${fixPr.number} (${fixPr.url}) ` +
          `into the gated branch '${input.branchName}'.`
        : undefined,
    );
    // Issue #3383/#3408: the fix is verified on the remote — dismiss the
    // review once the reply announcing it actually landed on the PR.
    if (commentType === "pr_review") {
      if (posted) {
        await retireReview(
          findingBlocked
            ? "blocked"
            : evidenceRevisions
            ? "rebuttal"
            : "addressed",
        );
      } else {
        await chargeReviewFailure(
          "The fix was pushed, but the PR comment reporting it could not be posted.",
        );
      }
    }
  } else if (hasChanges && !pushSucceeded) {
    // Issue #3383: for a `pr_review`, charge this as a failed attempt
    // instead of posting the ordinary push-failed reply — a reply on a
    // review the worker is about to retry would read as a conclusion that
    // was never reached.
    if (commentType === "pr_review") {
      const detail = pushVerification
        ? ` Detail: ${pushVerification.reason}`
        : "";
      await chargeReviewFailure(
        `The fix was committed locally but the push did not land on the ` +
          `remote.${detail}`,
      );
    } else {
      await replyPushFailed(repo, prNumber, deps, pushVerification);
    }
  } else if (
    isReviewerChangeRequest(commentType) && customMessage !== undefined
  ) {
    // Issue #3246: the agent's rebuttal answers the review — post it, never
    // the neutral reply.
    const posted = await replyWithResult(repo, prNumber, deps, customMessage);
    // Issue #3383/#3408: the rebuttal answers the review — but only once it
    // actually landed on the PR. A rebuttal that never posted must charge a
    // failed attempt instead of dismissing a review nothing was said about.
    rebuttalPosted = posted;
    if (posted) {
      await retireReview(findingBlocked ? "blocked" : "rebuttal");
    } else {
      await chargeReviewFailure(
        "A rebuttal was prepared, but the PR comment posting it failed.",
      );
    }
  } else if (isReviewerChangeRequest(commentType)) {
    // Issue #3246: no fix and no rebuttal after every in-run attempt.
    // Issue #4304: never handed to a human. The first such cycle charges a
    // failed attempt, which records the failed-once marker and leaves the
    // review outstanding for the next cycle to retry. A review that has
    // already failed once is still unanswered after that retry, so the PR
    // is closed and its issue redone through the stall ladder's own
    // abandon-and-restart rung.
    const record = describeUnansweredReview({
      reviewId: commentId,
      attempts: reviewerAttempts,
      lastExitCode: lastAttempt.exitCode,
      lastDurationSeconds: lastAttempt.durationSeconds,
    });
    const trustedAuthors = await resolveAlertDedupAuthors(
      processorDeps.claimAuthorOptions ?? {},
      (message) => logger.warn(message, { repo, prNumber }),
    );
    const failedOnce = await checkPrCommentHasFailedOnce(
      repo,
      commentType,
      commentId,
      (args: string[]) => deps.github.runGhCommand(args),
      trustedAuthors,
      prNumber,
    );
    if (!failedOnce) {
      logger.warn(
        "PR feedback: request-changes review left unanswered after every " +
          "in-run attempt — charged, so the next cycle retries it " +
          "(Issue #4304)",
        { repo, prNumber, reviewId: commentId, attempts: reviewerAttempts },
      );
      await chargeReviewFailure(`${record} The next cycle retries it.`);
    } else {
      reviewerRestarted = await restartUnansweredReview({
        input,
        record,
        trustedAuthors,
        processorDeps,
      });
      // The PR is closed, or the abandon was declined or failed and the
      // review stays outstanding for the next cycle: either way nothing is
      // charged — a second charge would retire it as permanently failed.
      carrier.reviewSettlement = "released";
    }
  } else {
    await replyNoChanges(
      repo,
      prNumber,
      deps,
      logger,
      input.failingCheckName,
      processedBody,
      // A hand-off claim that failed verification is not an answer: its
      // follow-up issue does not exist or was not filed by the fleet, so the
      // message is not published as the fleet's reply (Issues #185, #3661).
      escapeHatch.invoked ? undefined : customMessage,
    );
  }

  // A fix-PR failure means the change never reached the gated head, so it
  // must not be reported as pushed even though the fix branch itself is fine.
  const actuallyPushed = hasChanges && pushSucceeded &&
    !(fixBranch && fixPrError);

  // Issue #4236: answering the worker's own change-request record posts a
  // resolved marker, so the next pass does not answer it again. A failed
  // post leaves the record open. It never affects arming (Issue #4291).
  if (
    commentCarriesOpenPreprReview(input.commentBody) &&
    (actuallyPushed || rebuttalPosted)
  ) {
    try {
      await deps.github.runGhCommand([
        "pr",
        "comment",
        String(prNumber),
        "--repo",
        repo,
        "--body",
        renderPreprReviewResolved(),
      ]);
    } catch (err) {
      logger.error(
        "Pre-PR review resolution comment failed to post — the record stays open",
        {
          repo,
          prNumber,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  logger.info("PR feedback processing complete", {
    repo,
    prNumber,
    changesPushed: actuallyPushed,
  });

  return {
    ok: true,
    value: {
      processed: true,
      changesPushed: actuallyPushed,
      summary: actuallyPushed
        ? fixPr
          ? `Pushed fixes for PR #${prNumber} feedback via fix PR #${fixPr.number}`
          : `Pushed fixes for PR #${prNumber} feedback`
        : reviewerRestarted
        ? `PR #${prNumber} review ${commentId}: still no fix or rebuttal after a retried cycle — PR abandoned and its issue re-queued`
        : hasChanges
        ? `Fixed PR #${prNumber} feedback locally but failed to push`
        : isReviewerChangeRequest(commentType) && customMessage !== undefined &&
            rebuttalPosted
        ? `Reviewed PR #${prNumber} feedback — rebuttal posted, no changes`
        : isReviewerChangeRequest(commentType) && customMessage !== undefined
        ? `Reviewed PR #${prNumber} feedback — rebuttal prepared but the PR ` +
          `comment posting it failed; charged as a failed attempt`
        : `Reviewed PR #${prNumber} feedback — no changes needed`,
    },
  };
}

// ---------------------------------------------------------------------------
// Reply helpers
// ---------------------------------------------------------------------------

async function replyWithResult(
  repo: string,
  prNumber: number,
  deps: WorkerDeps,
  customMessage?: string,
  verification?: PushVerification,
  /**
   * Issue #2907: when the fix landed via a fix PR into a gated milestone
   * head (rather than a direct push), say so — the reader otherwise has no
   * way to know the change is not yet on this PR's branch.
   */
  extraNote?: string,
): Promise<boolean> {
  // Issue #579: the claim carries the SHA it was verified against, so a
  // stale claim is falsifiable at a glance instead of requiring a human to
  // compare the comment against `git log`.
  const body = (customMessage ??
    "I've pushed a fix for this feedback. Please review the changes.") +
    (verification ? formatVerifiedPushSuffix(verification) : "") +
    (extraNote ? `\n\n${extraNote}` : "");
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      body,
    ]);
    return true;
  } catch {
    // Issue #3408 review: a caller that settles a claimed `pr_review` on
    // this call (retiring it as answered) must know the post actually
    // landed — a swallowed failure here used to retire a review with
    // nothing on the PR.
    return false;
  }
}

async function replyPushFailed(
  repo: string,
  prNumber: number,
  deps: WorkerDeps,
  verification?: PushVerification,
): Promise<void> {
  // Issue #211/#579: say WHY the branch is not on origin. "Please check the
  // branch status" gives a reader nothing, and the reason is exactly what
  // distinguishes a rejected push from a broken credential.
  const detail = verification ? `\n\nDetail: ${verification.reason}` : "";
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      "I fixed the issues from this feedback locally but failed to push them — " +
      "the changes are NOT on the remote. I checked against origin rather than " +
      `assuming the push landed, so the work is still on the worker's local branch.${detail}`,
    ]);
  } catch {
    // Comment failure is non-critical
  }
}

/**
 * Issue #2907: the gated head's fix branch could not even be checked out, so
 * Claude never ran and nothing was changed. `replyPushFailed`'s wording
 * ("I fixed the issues ... but failed to push them") would be false here —
 * this reply says plainly that no fix was attempted.
 */
async function replyGatedCheckoutFailed(
  repo: string,
  prNumber: number,
  deps: WorkerDeps,
  fixBranch: string,
  headBranch: string,
  detail: string,
): Promise<void> {
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      `The head branch '${headBranch}' is ruleset-gated, so this feedback ` +
      `pass works on a fix branch instead. I could not create the fix ` +
      `branch '${fixBranch}': ${detail}\n\nNo changes were made.`,
    ]);
  } catch {
    // Comment failure is non-critical
  }
}

/**
 * Posts a direct reply when a branch-prepare failure's processed mark could
 * not be taken back (Issue #2909 review, round 2). Without this, a failed
 * reaction DELETE leaves the comment eyes-reacted forever with nothing
 * posted, so the next scan never rediscovers it either. Never reached for a
 * `pr_review`: `removeProcessedMark` returns null for that type, since a
 * `pr_review` claim no longer dismisses the review at claim time
 * (Issue #3383) — there is no mark to take back and nothing to fail.
 */
async function replyBranchPrepareFailed(
  repo: string,
  prNumber: number,
  deps: WorkerDeps,
  branchName: string,
  detail: string,
): Promise<void> {
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      `I could not check out '${branchName}' on this host (${detail}). ` +
      `No changes were made.`,
    ]);
  } catch {
    // Comment failure is non-critical
  }
}

/**
 * Take back a claimed comment's processed mark so the next scan rediscovers
 * it and the feedback is retried (Issue #4304). A mark that cannot be taken
 * back would leave the comment answered by nobody, so `detail` is posted as
 * a direct reply instead — the same fallback the branch-prepare failure uses.
 */
async function releaseForRetry(
  repo: string,
  prNumber: number,
  commentType: CommentType,
  commentId: string,
  deps: WorkerDeps,
  opts: { logger: Logger; detail: string },
): Promise<void> {
  const markError = await removeProcessedMark(
    repo,
    commentType,
    commentId,
    (args: string[]) => deps.github.runGhCommand(args),
    (message: string) => opts.logger.warn(message, { repo, prNumber }),
  );
  if (!markError) return;
  opts.logger.warn(
    "Could not release the comment's processed mark for a retry — " +
      "replying directly since the comment will not be rediscovered",
    { repo, prNumber, commentId, error: markError.message },
  );
  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      opts.detail,
    ]);
  } catch {
    // Comment failure is non-critical
  }
}

/**
 * The PR's current base branch, for the abandon comments (Issue #4304).
 * Throws when it cannot be read: the comments name it as fact.
 */
async function resolvePrBaseBranch(
  input: Pick<PrFeedbackInput, "repo" | "prNumber">,
  deps: WorkerDeps,
): Promise<string> {
  const base = (await deps.github.runGhCommand([
    "pr",
    "view",
    String(input.prNumber),
    "--repo",
    input.repo,
    "--json",
    "baseRefName",
    "--jq",
    ".baseRefName",
  ])).trim();
  if (base.length === 0) {
    throw new Error(`PR #${input.prNumber} reported no base branch`);
  }
  return base;
}

/**
 * Close a PR whose request-changes review stayed unanswered across a retried
 * cycle, and re-queue its originating issue (Issue #4304). Reuses the stall
 * ladder's rung (`conflict_abandon_restart.ts`), which keeps the issue's own
 * pickup label or applies `idle-task`, and never applies `needs-human`.
 *
 * @returns true when the PR was closed.
 */
async function restartUnansweredReview(args: {
  input: PrFeedbackInput;
  record: string;
  trustedAuthors: readonly string[];
  processorDeps: PrFeedbackProcessorDeps;
}): Promise<boolean> {
  const { input, record, trustedAuthors, processorDeps } = args;
  const { logger, deps } = processorDeps;
  const where = { repo: input.repo, prNumber: input.prNumber };
  const rung = processorDeps.abandonRestartFn ??
    ((request: AbandonRestartRequest) =>
      abandonAndRestart(request, {
        gh: (ghArgs: string[]) => deps.github.runGhCommand(ghArgs),
        trustedAuthors,
        logger,
      }));
  let outcome: AbandonRestartOutcome;
  try {
    outcome = await rung({
      repo: input.repo,
      prNumber: input.prNumber,
      branchName: input.branchName,
      baseBranch: await resolvePrBaseBranch(input, deps),
      reason: {
        kind: "stalled",
        detail: `has a request-changes review no fix or rebuttal answered: ` +
          record,
        tried: "review-retry",
      },
    });
  } catch (err) {
    logger.error(
      "PR feedback: abandoning the PR for an unanswered review threw — the " +
        "review stays outstanding for the next cycle (Issue #4304)",
      { ...where, error: err instanceof Error ? err.message : String(err) },
    );
    return false;
  }
  switch (outcome.outcome) {
    case "abandoned":
    case "closed-without-issue":
      logger.warn(
        "PR feedback: unanswered review — PR abandoned and its work redone " +
          "(Issue #4304)",
        { ...where, outcome: outcome.outcome },
      );
      return true;
    case "declined":
      logger.warn(
        "PR feedback: abandon declined for an unanswered review — the review " +
          "stays outstanding for the next cycle (Issue #4304)",
        { ...where, reason: outcome.reason.kind },
      );
      return false;
    case "failed":
      logger.error(
        "PR feedback: abandon failed for an unanswered review — the review " +
          "stays outstanding for the next cycle (Issue #4304)",
        { ...where, step: outcome.step, error: outcome.message },
      );
      return false;
  }
}

async function replyNoChanges(
  repo: string,
  prNumber: number,
  deps: WorkerDeps,
  logger: Logger,
  failingCheckName: string | undefined,
  commentBody: string,
  agentMessage: string | undefined,
): Promise<void> {
  // Issue #1691: replace the dismissive fallback message with a
  // classifier-aware response. When a failing CI check is associated with
  // the feedback we route via the classifier; otherwise we use a neutral
  // "no code change" message.
  //
  // Issue #4304: the agent's own `.pr_response_message` — the reasoned reply
  // the prompt asks for when no change applies — is the answer, so it is
  // posted in place of any stock text. The stock text never asks the
  // reviewer to clarify (GRQ-AutoTrader#4261 got "Please clarify if a change
  // is required.").
  //
  // Issue #3246: a request-changes review (`commentType === "pr_review"`)
  // never reaches this function — its unanswered case is caught upstream
  // and either posts the agent's rebuttal or is retried, then restarted
  // (Issue #4304).
  const classification = failingCheckName
    ? classifyCiFailure(failingCheckName, [], commentBody)
    : undefined;
  const response = buildFeedbackNoChangesResponse(classification);
  const body = agentMessage ?? response.body;

  if (response.addNeedsHuman) {
    // Issue #2211: route via the shared escalateToHuman helper so the
    // label add and the explanation comment land atomically through a
    // single chokepoint. The classifier-derived explanation becomes the
    // `reason`; the reviewer instructions become the `nextStep`.
    await escalateToHuman({
      ghClient: createGhEscalationClient(deps.github.runGhCommand),
      repo,
      target: { kind: "pr", number: prNumber },
      needsHumanLabel: "needs-human",
      heading: "PR feedback needs human attention",
      reason: agentMessage ?? response.reason ?? response.body,
      nextStep: response.nextStep ?? PR_ESCALATION_NEXT_STEP,
      ensureLabelColour: "d4c5f9",
      ensureLabelDescription:
        "Worker could not produce a fix; human review required",
      deps: { github: { ensureLabelExists: deps.github.ensureLabelExists } },
      logger,
    });
    return;
  }

  try {
    await deps.github.runGhCommand([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      body,
    ]);
  } catch {
    // Comment failure is non-critical
  }
}
