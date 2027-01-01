/**
 * PR maintenance and scanning functions (Issue #967).
 *
 * Provides the scanning/maintenance operations that run at high priority
 * in the main worker loop:
 * - findPrCommentsToFix — scan for actionable PR comments
 * - findFailedPrChecks — scan for spelling check failures
 * - findFailedCiChecks — scan for CI failures (with retry limits; holds
 *   inherited default-branch failures of PRs for one repair, Issue #5437)
 * - updateOpenPrBranches — keep PR branches current with base
 * - ensureAutoMergeOnOpenPrs — enable auto-merge where missing
 * - closeIssuesForMergedPrs — close issues for merged PRs
 *
 * Migrated from the scanning/orchestration functions in issue_worker.sh.
 *
 * Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { awaitingApprovalFromBody } from "./fleet_review_hold.ts";
import type { Logger, Result } from "../types.ts";
import { disarmStaleArming } from "./pr_auto_merge.ts";
import { bindLogger } from "./log_sink.ts";
import type { CheckAnnotation } from "./pr_spelling_processor.ts";
import { recordLifecyclePrFromGithub } from "./lifecycle_pr_observation.ts";
import type { PrRollup } from "./check_runs_batch.ts";
import { recordPrRejection } from "./fleet_telemetry.ts";
import { PRE_PR_VERIFIER_HOLD_MARKER } from "./standing_violation_routing.ts";
import { hasVisibleText } from "./visible_comment_text.ts";
import {
  isBabysitterAttemptRecord,
  isBabysitterHandoff,
  isBabysitterSplitOutComment,
} from "./babysitter_retry_state.ts";
import {
  commentCarriesOpenPreprReview,
  preprReviewIsOpen,
} from "./prepr_review_record.ts";
import { fetchPrSubAgentTier } from "./pr_sub_agent_tier.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import { ensureIssueClosedIfPrMerged } from "./issue_lifecycle.ts";
import {
  assignmentIdFromBody,
  extractIssueNumberFromPrTitle,
} from "./pr_body.ts";
import { verifyMergeLanded } from "./merge_landing.ts";
import { shouldWarnDecision } from "./decision_warn_dedup.ts";
import { isBotAuthorForMaintenance } from "./trust_exclusions.ts";
import {
  findRollbackAfterMerge,
  type RollbackRecord,
  rollbackSkipReason,
} from "./milestone_rollback_marker.ts";
import {
  type CommentType,
  fetchCommentReactors,
  type PrCommentToFix,
} from "./pr_comments.ts";
import type { FailedCiCheck } from "./pr_ci_checks.ts";
import {
  encodeBase64,
  getCiCheckRetryCount,
  resolveCheckFixRoute,
} from "./pr_ci_checks.ts";
import { mergeQueueCheckId } from "./merge_queue_check_id.ts";
import {
  errorText,
  FULL_COMMIT_SHA_PATTERN,
  readMergeBaseSha,
} from "./default_branch_ancestry.ts";
import { commitAncestryOnDefault } from "./default_branch_ancestry.ts";
import {
  ensureRedDefaultBranchRepairPr,
  findGreenFixPr,
  isRedDefaultBranchRepairPr,
  postRedDefaultBranchStatusComment,
  type RedDefaultBranchRepair,
  type RepairPrCandidate,
  withdrawSupersededFixStatuses,
} from "./red_default_branch_repair.ts";
import {
  describeQueueRemoval,
  MERGE_QUEUE_CHECK_NAME,
  type QueueRemoval,
  readQueueRemoval,
} from "./merge_queue_removal.ts";
import { resolveBaseMergeQueued } from "./merge_queue_runtime.ts";
import {
  fetchFailedCheckRunsBatch,
  STARTUP_FAILURE_CONCLUSION,
  startupFailedSuiteEntry,
} from "./check_runs_batch.ts";
import {
  isFleetAuthor,
  resolveFleetMaintenanceAuthorSet,
} from "./fleet_authors.ts";
import {
  fetchPrHeadCommit,
  type HeadCommitInfo,
  isSupersededByFleetPush,
  parsePrReviewPages,
  PR_REVIEWS_JQ,
  type PrReview,
  selectOutstandingReviews,
} from "./pr_feedback_supersede.ts";
// Re-exported so callers and tests can reason about the scan's supersession
// decision without reaching past the module that makes it (Issue #211).
export {
  FLEET_PUSH_COOL_OFF_MS,
  isSupersededByFleetPush,
} from "./pr_feedback_supersede.ts";
import { hasLivePrReviewClaim } from "./claim_pr_comment.ts";
import { listInvitedHumanPrs } from "./pr_invitation_lookup.ts";
import { listBotPrs } from "./pr_bot_lookup.ts";
import { resolveCiCheckStateDir } from "./ci_check_state_dir.ts";
import { isHumanGateParkedAt } from "./ci_fix_attempt_markers.ts";
import { findParkedChecks } from "./ci_fix_pr_markers.ts";
import { repoCheckoutPath } from "./repo_checkout_path.ts";
import { readWorkflowFiles } from "./workflow_scan_common.ts";
import {
  classifyRedChecks,
  readRunJobsOfCheck,
  RED_CHECK_CONCLUSIONS,
  rerunFailedJobsOfCheck,
  rerunInfrastructureChecks,
} from "./ci_infrastructure_rerun.ts";
import { requestFreshCiAfterRerunRefusal } from "./ci_rerun_fresh_ci.ts";
import {
  buildJobNeedsMap,
  isDownstreamOfRedJob,
  type JobNeedsMap,
} from "./workflow_job_needs.ts";
import { parseJsonArrayPages } from "./json_array_pages.ts";
import {
  dropDraftByDesignFailures,
  dropSkippedRunFailures,
} from "./draft_ci_by_design.ts";
import type { IssueCache } from "./issue_cache.ts";
import { fetchAllIssues } from "./issue_query.ts";
import type { FilterableIssue } from "./issue_filter.ts";
import { isMilestoneSyncBranch } from "./milestone_sync_pr.ts";
import {
  handleMergeAttempt,
  type HandleMergeAttemptOptions,
  type MergeAttemptHandling,
  type MergeAttemptOutcome,
} from "./merge_block_escalation.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A PR listing entry from the GitHub API. */
export interface PrEntry {
  number: number;
  headRefName: string;
  /**
   * Whether the PR is a draft — work in progress (owner, 2026-10-23). A
   * draft's CI jobs are deliberately skipped, so the CI scan drops its
   * by-design red checks (`gate`, or a check whose needs were all skipped);
   * a job that ran and failed on a draft still reaches the fixer (#4951).
   */
  isDraft?: boolean;
  headRefOid?: string;
  body?: string;
  createdAt?: string;
  reviewDecision?: string;
  baseRefName?: string;
  /**
   * The base branch's tip sha, when the listing asked for it — the maintenance
   * superset does (Issue #2312). It is what tells a parked merge-conflict PR
   * "the base has moved, this is a different merge now", so it has to ride the
   * listing every scan already makes rather than cost a call per parked PR.
   */
  baseRefOid?: string;
  autoMergeRequest?: { mergeMethod: string } | null;
  title?: string;
  /**
   * Author, when the listing asked for it — the superset listing always does
   * (Issue #1109).
   */
  author?: { login?: string } | null;
  /**
   * True when the head branch lives in a fork (Issue #1846). Set only when
   * the listing asked for it; unset means "unknown", which a consumer that
   * pushes to the head branch must treat as "not ours".
   */
  isCrossRepository?: boolean;
  /**
   * `MERGEABLE` / `CONFLICTING` / `UNKNOWN`, when the listing asked for it —
   * the maintenance superset (`PR_MAINTENANCE_LIST_FIELDS`) always does.
   */
  mergeable?: string;
  /**
   * Merge time, when the listing asked for it — {@link listMergedPrs} does,
   * so the roll-back check can tell a marker posted after the merge from one
   * posted before it (Issue #1770).
   */
  mergedAt?: string | null;
  /**
   * Labels, when the listing asked for them — the maintenance superset does,
   * so the conflict scan can clear a stale `merge-conflict` label without a
   * read per mergeable PR (Issue #2728).
   */
  labels?: Array<{ name?: string }>;
}

/** Comment entry from the GitHub API. */
export interface CommentEntry {
  login: string;
  id: number;
  body: string;
  thumbs_up: number;
  /**
   * Count of `eyes` reactions — the worker's processed marker. A count alone
   * settles nothing (Issue #1249, finding 5): the reactor is resolved before
   * the comment is skipped.
   */
  eyes?: number;
  /** ISO 8601 creation time — used for fleet-push supersession (Issue #211). */
  created_at?: string;
}

/** Check run entry from the GitHub API. */
export interface CheckRunEntry {
  id: number;
  /** Synthetic startup entries carry their suite identity separately from jobs. */
  checkSuiteId?: number;
  name: string;
  status: string;
  conclusion: string;
  /** Startup failures have no check-run endpoint; carry their run details here. */
  annotations?: CheckAnnotation[];
}

/** Options for PR scanning functions. */
export interface PrScanOptions {
  /** GitHub username to filter PRs by. */
  githubUser: string;
  /**
   * Restrict the scan to this one PR number (Issue #2802) — the stall-repair
   * pass reruns a lane on the stalled PR, not on whichever PR is next.
   */
  onlyPrNumber?: number;
  /** Repositories to scan. */
  repos: string[];
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Function to check if a repo is in the allowlist. */
  isRepoAllowed: (repo: string) => boolean;
  /** Function to check if a commenter is authorised. */
  isAuthorisedCommenter: (author: string) => boolean;
  /** Function to run gh commands (injectable for testing). */
  ghCommandFn: (args: string[]) => Promise<string>;
  /**
   * Shared TTL cache (Issue #4303). When present, the per-repo×author
   * open-PR listing is fetched once with the field superset
   * {@link PR_MAINTENANCE_LIST_FIELDS} and served to every scan from the
   * cache — the scans used to issue four to six identical listings per
   * repo per cycle.
   *
   * Also serves the bot-PR door (Issue #1848): `listBotPrs` reads the
   * repo's one un-filtered listing (`prs_open_all`), so admitting bot PRs
   * costs no extra API call on a cycle that already fetched it.
   */
  cache?: IssueCache;
  /** Function to shuffle repos for fairness. */
  shuffleRepos?: (repos: string[]) => string[];
  /**
   * GitHub bot accounts whose **PR review comments** (line-level) are
   * auto-trusted as actionable without a thumbs-up reaction or
   * `authorisedCommenters` membership (Issue #1857).
   *
   * Only applies to `commentType === "review"`. Top-level issue comments
   * from these bots are still gated by thumbs-up / authorisation,
   * because top-level comments are the higher-injection-risk surface.
   */
  trustedReviewBots?: string[];
  /**
   * Additional GitHub logins of **sibling fleet hosts** whose open PRs
   * this host should also maintain (PR feedback + CI fixes).
   *
   * The fleet runs across machines, each authenticated as a different
   * GitHub account (e.g. `Vibecoderbot` on one host, `stsvcbot` on
   * another). PR maintenance is otherwise scoped per-host by author, so a
   * milestone PR raised by a sibling host that is busy elsewhere or down
   * would never get its blocking CI failure fixed by any peer. Listing the
   * sibling logins here lets every host rescue any fleet-authored PR.
   *
   * The host's own `githubUser` is always included implicitly; default
   * `[]` preserves the prior single-author behaviour exactly. Cross-fleet
   * pickup is collision-tolerant: concurrent PR-feedback handling already
   * de-duplicates via the shared `eyes` reaction, and a duplicated CI-fix
   * push is rejected by git as a non-fast-forward (the loser simply
   * retries), bounded by the existing per-check retry cap.
   */
  prAuthors?: string[];
  /**
   * Trusted authors (`allowed_authors`) — humans trusted to *instruct* the
   * worker, **not** authors whose PRs the scans maintain (Issue #4076).
   *
   * The scans resolve their author set through
   * `resolveFleetMaintenanceAuthorSet`, which deliberately excludes this
   * list: every scan claims, pushes to, comments on, or merges the PRs it
   * finds, and #4023 briefly widened them to `allowed_authors` so the
   * worker adopted a human's PR uninvited (TitlePage/tp-web-react#2312,
   * Issue #4074). The #4023 case — a human's red PR blocking a `work-on`
   * issue — is handled by nudging and escalating that PR, never by taking
   * it over.
   *
   * The field is retained for the explicit-invitation path (Issue #4077),
   * which consults it to admit a human PR the author has handed over.
   */
  allowedAuthors?: string[];
}

/** Options for auto-merge scanning. */
export interface AutoMergeOptions extends PrScanOptions {
  /** Directory for cumulative branch-refresh counters. */
  baseRefreshCounterDir?: string;
  /** Function to get per-repo config values. */
  getRepoConfig: (repo: string, key: string) => string;
  /**
   * Function to enable auto-merge on a PR. `headRefName` is passed through
   * when known so the milestone open-children gate (Issue #3909) does not
   * need its own lookup.
   */
  enableAutoMergeFn: (
    repo: string,
    prNumber: number,
    headRefName?: string,
  ) => Promise<{ result: string; message: string; deferral?: string }>;
  /**
   * Function to attempt direct merge as fallback. Returns the outcome so
   * the scan can act on it loudly (Issue #3584) — a swallowed failure is
   * what leaves a green fix PR sitting open in silence.
   */
  directMergeFn?: (
    repo: string,
    prNumber: number,
  ) => Promise<MergeAttemptOutcome>;
  /**
   * Handler for a merge attempt's outcome (Issue #3584). Defaults to
   * {@link handleMergeAttempt}, which updates a stale branch and retries
   * a PR that cannot be landed next cycle (Issue #4304). Injectable for
   * testing.
   */
  handleMergeAttemptFn?: (
    options: HandleMergeAttemptOptions,
  ) => Promise<MergeAttemptHandling>;
  /** Needs-screenshot label name. */
  needsScreenshotLabel?: string;
  /**
   * Optional iteration-scoped issue cache (Issue #1808). When provided,
   * the per-PR `gh issue view --json labels` lookup is replaced with a
   * one-shot `fetchAllIssues` read so N PRs collapse to one network
   * call. Closed issues (absent from the open list) yield `false` for
   * the label check — the same behaviour as the per-issue path.
   */
  cache?: IssueCache;
  /**
   * Close the issue a just-merged PR resolves (Issue #2502). GitHub honours
   * `Closes #N` only on a merge into the default branch, so a PR the sweep
   * merges into a milestone branch leaves its issue open — claimable by a
   * sibling host, and invisible to milestone completion — until a later
   * sweep notices. Called in the same pass as the merge. Defaults to
   * {@link ensureIssueClosedIfPrMerged}, which re-reads the PR state, so an
   * attempt that only armed native auto-merge closes nothing.
   */
  closeIssueIfMergedFn?: (
    repo: string,
    issueNumber: number,
    prNumber: number,
  ) => Promise<void>;
}

/** Options for closing issues on merged PRs. */
export interface CloseIssuesOptions extends PrScanOptions {
  /** Function to extract issue number from PR title. */
  extractIssueNumber: (title: string) => string | null;
  /**
   * Merge-landing check (Issue #4396): an issue is closed only when its
   * merged PR's change actually reached the default branch (or a milestone
   * branch whose route there is still open). Defaults to
   * {@link verifyMergeLanded}; tests inject.
   */
  verifyMergeLandedFn?: typeof verifyMergeLanded;
  /**
   * Optional iteration-scoped issue cache (Issue #1808). When provided,
   * the per-PR `gh issue view --json state` lookup is replaced with a
   * one-shot `fetchAllIssues` read — issues present in the open list
   * are treated as `OPEN`, anything else as already-closed. After any
   * closure the cached `issues_all` payload is invalidated so
   * subsequent reads in the same iteration see fresh state.
   */
  cache?: IssueCache;
  /**
   * Fleet logins whose milestone roll-back marker counts (Issue #1770). A
   * child reopened because a roll-back reverted its merged PR must not be
   * closed again — its PR stays `merged` for ever. Empty or omitted means
   * no marker can be attributed, so none is trusted and the close proceeds.
   */
  fleetAuthors?: string[];
}

/** Result of an auto-merge scan. */
export interface AutoMergeResult {
  enabledCount: number;
  skippedCount: number;
  failedCount: number;
}

/** Result of a close-issues scan. */
export interface CloseIssuesResult {
  closedCount: number;
}

/** Options for CI check scanning with retry limits. */
export interface CiCheckScanOptions extends PrScanOptions {
  /** Maximum retries per check failure (default: 3). */
  maxRetries?: number;
  /**
   * Work-volume root the default {@link stateDir} is resolved inside
   * (Issue #966), and the parent of the per-repo clones the scan reads
   * workflow YAML from for aggregator detection (Issue #1878).
   *
   * When `stateDir` is given it decides only the latter; omitted
   * entirely, `resolveCiCheckStateDir` falls back to `WORK_DIR` then
   * `$HOME/auto-issue-work` as it always has, and no aggregator
   * filtering happens.
   */
  workDir?: string;
  /**
   * State directory for retry tracking. Defaults to
   * {@link resolveCiCheckStateDir} of {@link workDir} — an absolute path
   * inside the work directory, never relative to the process cwd
   * (Issue #552).
   */
  stateDir?: string;
  /** Function to get a repo's default branch. */
  getDefaultBranch?: (repo: string) => Promise<string>;
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * List open PRs for one or more authors in a repo.
 *
 * A single author string issues exactly one `gh pr list --author <user>`
 * call (the original behaviour). An array of fleet logins issues one call
 * per author and merges the results, de-duplicating by PR number, so a
 * host can also maintain PRs raised by sibling fleet hosts (see
 * {@link PrScanOptions.prAuthors}). A failure for one author is swallowed
 * so the others' PRs are still returned.
 *
 * @param repo - Repository in "owner/repo" format
 * @param author - GitHub username, or a list of fleet usernames
 * @param fields - JSON fields to request
 * @param ghCommandFn - Function to run gh commands
 * @returns Parsed PR entries (de-duplicated by number across authors)
 */
/**
 * The field superset one cached listing serves every Priority-1.x scan
 * with (Issue #4303). Each scan used to issue its own `gh pr list` per
 * repo×author with only the fields it needed — four to six identical
 * listings per cycle whose sole difference was `--json`. Fetching the
 * union once lets the shared cache serve them all; extra fields are
 * harmless to callers, which read only what they use.
 */
export const PR_MAINTENANCE_LIST_FIELDS =
  "number,title,headRefName,headRefOid,baseRefName,baseRefOid,autoMergeRequest,createdAt,updatedAt,author,mergeable,labels,body,reviewDecision,isDraft";

/**
 * Explicit page size for the cached superset listing (Issue #4303). The
 * uncached legacy path kept gh's default; the shared listing serves scans
 * (ci-nudge) that previously asked for up to 50, so it must not be
 * narrower than any consumer's old view.
 */
export const PR_MAINTENANCE_LIST_LIMIT = 100;

// Cached listings are useful for maintenance, but cannot timestamp new facts.
const lifecycleListingObservedAt = new WeakMap<PrEntry, string | null>();

export async function listOpenPrs(
  repo: string,
  author: string | string[],
  fields: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  cache?: IssueCache,
): Promise<PrEntry[]> {
  const authors = (typeof author === "string" ? [author] : author)
    .filter((a) => a !== "");
  const seen = new Set<number>();
  const merged: PrEntry[] = [];
  for (const a of authors) {
    try {
      let parsed: unknown;
      const cacheKey = `prs_maint_${a}`;
      const cached = cache ? await cache.read<PrEntry[]>(repo, cacheKey) : null;
      // Issue #5047: a label-less entry written by the old prefetch cannot
      // answer a caller that needs labels (the needs-human hold), so it is
      // a miss and re-listed live.
      const wantsLabels = fields.split(",").includes("labels");
      const servedFromCache = cached !== null &&
        !(wantsLabels && Array.isArray(cached) &&
          cached.some((entry) => !Array.isArray(entry?.labels)));
      if (servedFromCache) {
        parsed = cached;
      } else {
        const output = await ghCommandFn([
          "pr",
          "list",
          "--repo",
          repo,
          "--state",
          "open",
          "--author",
          a,
          "--json",
          // With a cache, fetch the superset so this one listing serves
          // every scan this cycle (Issue #4303); without one, request
          // exactly what the caller asked for, as before.
          cache ? PR_MAINTENANCE_LIST_FIELDS : fields,
          ...(cache ? ["--limit", String(PR_MAINTENANCE_LIST_LIMIT)] : []),
        ]);
        parsed = JSON.parse(output);
        if (cache && Array.isArray(parsed)) {
          await cache.write(repo, cacheKey, parsed);
        }
      }
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed as PrEntry[]) {
        if (typeof entry?.number === "number") {
          if (seen.has(entry.number)) continue;
          seen.add(entry.number);
        }
        lifecycleListingObservedAt.set(
          entry,
          servedFromCache ? null : new Date().toISOString(),
        );
        merged.push(entry);
      }
    } catch {
      // Swallow this author's failure; continue with the remaining authors.
    }
  }
  return merged;
}

/**
 * List every open PR this scan may act on in `repo` (Issues #4077, #1848).
 *
 * Three sources, in order:
 *
 * 1. the **maintenance set** — PRs authored by accounts the fleet operates
 *    (`resolveFleetMaintenanceAuthorSet`, Issue #4076); plus
 * 2. any human-authored PR whose author has **explicitly invited** the
 *    worker, by applying the invite label or @mentioning the fleet
 *    (`listInvitedHumanPrs`). Each admission is logged with its cause; plus
 * 3. every **bot-authored** PR whose head branch lives in this repository
 *    (`listBotPrs`, Issue #1846) — a dependency bump from `dependabot[bot]`
 *    or `renovate[bot]` is nobody's PR to maintain otherwise, so its red
 *    quality check sat unattended. Fork-headed bot PRs are excluded (the
 *    worker cannot push a fix to a fork), and there is no per-repo opt-out
 *    key: `skip_auto_merge` still governs the merge step alone.
 *
 * An uninvited human PR appears in none of the three, which is the #4074
 * default. The invitation is re-evaluated on every scan, so dropping the
 * label removes the PR again on the next pass — no sticky state.
 *
 * This is the single admission point: every scan that calls it — PR
 * feedback, spelling, CI fix and auto-merge — sees the same set, so a
 * source added here reaches all of them at once.
 *
 * @param repo - Repository in "owner/repo" format
 * @param scanAuthors - The resolved push-capable maintenance author set
 * @param fields - JSON fields the scan needs
 * @param options - The scan options (author configuration + gh runner)
 * @returns Fleet-authored PRs, then invited human PRs, then bot PRs,
 *   de-duplicated by number so a PR in more than one source appears once
 */
export async function listActionablePrs(
  repo: string,
  scanAuthors: string[],
  fields: string,
  options: PrScanOptions,
): Promise<PrEntry[]> {
  const { githubUser, ghCommandFn, logger, prAuthors, allowedAuthors } =
    options;
  // Owner rule 2026-11-01: a needs-human PR waits on a person, so no lane
  // that lists through here works it. The label is read with every listing.
  if (!fields.split(",").includes("labels")) fields = `${fields},labels`;
  const prs = await listOpenPrs(
    repo,
    scanAuthors,
    fields,
    ghCommandFn,
    options.cache,
  );
  const invited = await listInvitedHumanPrs<PrEntry>({
    repo,
    githubUser,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
    fields,
    ghCommandFn,
    log: (message) => logger.info(message),
    cache: options.cache,
  });
  const bots = await listBotPrs({
    repo,
    githubUser,
    fleetPrAuthors: prAuthors,
    ghCommandFn,
    log: (message) => logger.info(message),
    cache: options.cache,
  });
  const seen = new Set(prs.map((pr) => pr.number));
  for (const pr of [...invited, ...bots]) {
    if (seen.has(pr.number)) continue;
    seen.add(pr.number);
    prs.push(pr);
  }
  const only = options.onlyPrNumber;
  const held = prs.filter((pr) =>
    pr.labels?.some((l) => l.name?.toLowerCase() === "needs-human")
  );
  for (const pr of held) {
    logger.skipReason(
      "needs-human",
      `${repo}#${pr.number}: labelled needs-human — it waits on a person, so ` +
        "no lane works it until the label is removed",
    );
  }
  const actionable = prs.filter((pr) => !held.includes(pr));
  return only === undefined
    ? actionable
    : actionable.filter((pr) => pr.number === only);
}

/**
 * List merged PRs for a user in a repo.
 *
 * @param repo - Repository in "owner/repo" format
 * @param githubUser - GitHub username
 * @param ghCommandFn - Function to run gh commands
 * @returns Parsed PR entries
 */
export async function listMergedPrs(
  repo: string,
  githubUser: string,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<PrEntry[]> {
  try {
    const output = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "merged",
      "--author",
      githubUser,
      "--json",
      "number,title,mergedAt",
    ]);
    const parsed: unknown = JSON.parse(output);
    if (!Array.isArray(parsed)) return [];
    return parsed as PrEntry[];
  } catch {
    return [];
  }
}

/**
 * Fetch comments of a specific type for a PR.
 *
 * Every comment is returned, carrying its `eyes` count (Issue #1249,
 * finding 5). The count used to be a server-side filter — `select(.reactions
 * .eyes == 0)` — so a single 👀 from any account, with no repository
 * permission at all, dropped a comment from the actionable scan for good.
 * The reaction is the worker's own processed marker, so the *reactor* is what
 * settles it; {@link findActionableComment} resolves that only for the
 * comments it would otherwise act on, which keeps the extra API call rare.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - PR number
 * @param commentType - Type of comments to fetch
 * @param ghCommandFn - Function to run gh commands
 * @returns Array of comment entries
 */
export async function fetchPrComments(
  repo: string,
  prNumber: number,
  commentType: "review" | "issue",
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<CommentEntry[]> {
  const apiPath = commentType === "review"
    ? `repos/${repo}/pulls/${prNumber}/comments`
    : `repos/${repo}/issues/${prNumber}/comments`;

  try {
    // `--paginate` is required. A busy pull request's change-request record
    // sits past the first page of thirty, and the feedback pass must still
    // see it (Issue #4236).
    const output = await ghCommandFn([
      "api",
      "--paginate",
      apiPath,
      "--jq",
      '[.[] | {login: .user.login, id: .id, body: .body, thumbs_up: (.reactions["+1"] // 0), eyes: (.reactions.eyes // 0), created_at: .created_at}]',
    ]);
    const parsed = parseCommentPages(output);
    return parsed ?? [];
  } catch {
    return [];
  }
}

/**
 * Flatten what `gh api --paginate --jq` prints: one JSON array per line.
 * A single page is one array. A page that is not JSON is unreadable, and
 * the caller treats that as no comments for this scan.
 */
function parseCommentPages(output: string): CommentEntry[] | null {
  const comments: CommentEntry[] = [];
  const trimmed = output.trim();
  if (trimmed === "") return [];
  for (const line of trimmed.split("\n")) {
    const piece = line.trim();
    if (piece === "") continue;
    let page: unknown;
    try {
      page = JSON.parse(piece);
    } catch {
      return null;
    }
    if (!Array.isArray(page)) return null;
    comments.push(...(page as CommentEntry[]));
  }
  return comments;
}

/**
 * Fetch the logins of users who left a `+1` (thumbs-up) reaction on a
 * comment (Issue #2484).
 *
 * The list/issue comment endpoints expose only the **total** reaction
 * count, not who reacted, so a bare count cannot establish trust — any
 * untrusted user can self-react on their own comment. This helper hits
 * the per-comment reactions endpoint to resolve the actual reactor
 * logins so the caller can require an authorised reactor.
 *
 * @param repo - Repository in "owner/repo" format
 * @param commentId - Comment ID
 * @param commentType - Whether this is a line-level review comment or a
 *   top-level issue comment (selects the reactions endpoint)
 * @param ghCommandFn - Function to run gh commands
 * @returns Logins of users who reacted with `+1` (empty on error)
 */
export async function fetchCommentThumbsUpReactors(
  repo: string,
  commentId: number,
  commentType: "review" | "issue",
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<string[]> {
  const apiPath = commentType === "review"
    ? `repos/${repo}/pulls/comments/${commentId}/reactions`
    : `repos/${repo}/issues/comments/${commentId}/reactions`;

  try {
    const output = await ghCommandFn([
      "api",
      apiPath,
      "--jq",
      '[.[] | select(.content == "+1") | .user.login]',
    ]);
    const parsed: unknown = JSON.parse(output);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

/** Say at INFO why a CHANGES_REQUESTED review is not actioned (Issue #2697). */
function logReviewSkip(
  logger: Logger,
  repo: string,
  prNumber: number,
  reviewId: number,
  reason: string,
): void {
  logger.info(
    `Skipping CHANGES_REQUESTED review ${reviewId} on ${repo}#${prNumber} — ${reason}`,
  );
}

/**
 * The one owner of "which CHANGES_REQUESTED review the feedback scan actions"
 * (Issue #5697). The merge-conflict drain's review hold calls it too, so the
 * two never disagree about whether a change request is still outstanding.
 *
 * Returns why the review is not actioned, or `null` when it is actionable:
 * - `"own-review"` — the host's own review.
 * - `"unauthorised"` — the reviewer is neither an authorised commenter nor a
 *   trusted review bot (Issue #185, Issue #1857).
 * - `"empty-body"` — authorised, but it carries no body to act on.
 *
 * @param review - The outstanding review to judge
 * @param ctx - The host login, the commenter check and the trusted bots
 * @returns The skip reason, or `null` when the review is actionable
 */
export function changeRequestSkipReason(
  review: PrReview,
  ctx: {
    githubUser: string;
    isAuthorisedCommenter: (login: string) => boolean;
    trustedReviewBots: readonly string[];
  },
): "own-review" | "unauthorised" | "empty-body" | "awaiting-approval" | null {
  if (review.login === ctx.githubUser) return "own-review";
  if (
    !ctx.isAuthorisedCommenter(review.login) &&
    !ctx.trustedReviewBots.includes(review.login)
  ) {
    return "unauthorised";
  }
  if (!review.body.trim()) return "empty-body";
  // Issue #6316: every finding waits on a trusted person's approval of the
  // linked issue, which no push clears. Honoured only from a login accepted
  // above, so the review scan starts no run and the conflict drain does not
  // hold a conflict for a review repair that will never come.
  if (awaitingApprovalFromBody(review.body) !== null) {
    return "awaiting-approval";
  }
  return null;
}

/**
 * Fetch every submitted review on a PR, whatever its state (Issue #2697).
 *
 * All states are read so a reviewer's later review can supersede an earlier
 * change request; every page is read so a long-lived PR's newest reviews are
 * not cut off. An unreadable list is warned about loudly and treated as
 * "nothing to action" for this scan only.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - PR number
 * @param ghCommandFn - Function to run gh commands
 * @param logger - Where a failed read is reported
 * @returns Every review, in GitHub's list order
 */
export async function fetchPrReviews(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
): Promise<PrReview[]> {
  try {
    const output = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
      "--jq",
      PR_REVIEWS_JQ,
    ]);
    return parsePrReviewPages(output);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `Could not read reviews on ${repo}#${prNumber} — skipping its ` +
        `CHANGES_REQUESTED reviews this scan: ${message}`,
    );
    return [];
  }
}

/** Conclusion names are internal constants only — never interpolated raw into jq. */
const JQ_CONCLUSION_PATTERN = /^[a-z_]+$/;

/**
 * Reject a conclusion that would not be safe in the jq filter.
 *
 * @throws Error when a conclusion does not match {@link JQ_CONCLUSION_PATTERN}
 */
function assertCheckRunConclusions(conclusions: readonly string[]): void {
  for (const conclusion of conclusions) {
    if (!JQ_CONCLUSION_PATTERN.test(conclusion)) {
      throw new Error(
        `Invalid check-run conclusion for jq filter: ${conclusion}`,
      );
    }
  }
}

/**
 * Fetch failed check runs for a branch, failing loudly (Issue #5437).
 *
 * The strict twin of {@link fetchFailedCheckRuns}: the same request and
 * parse, but a `gh` or parse failure is thrown rather than read as "no failed
 * checks". A caller that must tell "green" from "could not read" uses this one.
 *
 * @param repo - Repository in "owner/repo" format
 * @param branchName - Branch or commit to check
 * @param ghCommandFn - Function to run gh commands
 * @param conclusions - Conclusions to keep (default `["failure"]`)
 * @returns Array of failed check run entries
 * @throws Error when a conclusion is invalid, or the `gh` call or its output
 *   cannot be read
 */
export async function fetchFailedCheckRunsStrict(
  repo: string,
  branchName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  conclusions: readonly string[] = ["failure"],
): Promise<CheckRunEntry[]> {
  assertCheckRunConclusions(conclusions);
  const select = conclusions
    .map((conclusion) => `.conclusion == "${conclusion}"`)
    .join(" or ");
  const output = await ghCommandFn([
    "api",
    `repos/${repo}/commits/${branchName}/check-runs?per_page=100`,
    "--paginate",
    "--jq",
    `.check_runs | [.[] | select(${select}) | {id: .id, name: .name, status: .status, conclusion: .conclusion}]`,
  ]);
  return parseJsonArrayPages(output) as CheckRunEntry[];
}

/**
 * How long a check run may have been running and still hold the repair for a
 * human fix PR (Issue #5437). A run started longer ago than this, or with no
 * usable start time, does not hold it: a queued run that never starts must not
 * hold the repair forever.
 */
export const RUNNING_FIX_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * The completed conclusions that do not count as a failed check for the fix
 * wait (Issue #5437). Any other completed conclusion does.
 */
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "neutral",
  "skipped",
]);

/**
 * The check runs of a commit that bear on waiting for a human fix PR (Issue
 * #5437), read with one `gh` call. `failed` names the checks completed without
 * a `success`, `neutral` or `skipped` conclusion, so `failure`, `timed_out`,
 * `cancelled`, `action_required` and `startup_failure` all count. `running`
 * names the checks not yet completed whose `started_at` parses and lies within
 * {@link RUNNING_FIX_WAIT_MS} of `now`.
 *
 * @throws Error when the call or its rows cannot be read, naming the field
 */
export async function fetchCheckRunStates(
  repo: string,
  sha: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  now: number = Date.now(),
): Promise<{ failed: Set<string>; running: Set<string> }> {
  const rows = parseJsonArrayPages(
    await ghCommandFn([
      "api",
      `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
      "--paginate",
      "--jq",
      ".check_runs | [.[] | {name: .name, status: .status, conclusion: .conclusion, started_at: .started_at}]",
    ]),
  );
  const failed = new Set<string>();
  const running = new Set<string>();
  for (const row of rows) {
    const fields =
      (typeof row === "object" && row !== null ? row : {}) as Record<
        string,
        unknown
      >;
    if (typeof fields.name !== "string") {
      throw new Error(
        `a check run on ${sha} has no name: ${JSON.stringify(row)}`,
      );
    }
    if (typeof fields.status !== "string") {
      throw new Error(`check run "${fields.name}" on ${sha} has no status`);
    }
    if (
      fields.status === "completed" &&
      !(typeof fields.conclusion === "string" &&
        PASSING_CONCLUSIONS.has(fields.conclusion))
    ) {
      failed.add(fields.name);
    }
    const started = typeof fields.started_at === "string"
      ? Date.parse(fields.started_at)
      : Number.NaN;
    if (
      fields.status !== "completed" &&
      Number.isFinite(started) &&
      Math.abs(now - started) <= RUNNING_FIX_WAIT_MS
    ) {
      running.add(fields.name);
    }
  }
  return { failed, running };
}

/**
 * Fetch failed check runs for a branch.
 *
 * A `gh` or parse failure reads as no failed checks here. A caller that must
 * not mistake an unreadable head for a green one uses
 * {@link fetchFailedCheckRunsStrict}, which throws instead.
 *
 * @param repo - Repository in "owner/repo" format
 * @param branchName - Branch to check
 * @param ghCommandFn - Function to run gh commands
 * @param conclusions - Conclusions to keep (default `["failure"]`; Issue
 *   #2914 passes `["failure", "cancelled"]` from the CI-fix scan so a
 *   cancelled check is not invisible to it). Every entry must match
 *   `/^[a-z_]+$/` — these are internal constants, never user input.
 * @returns Array of failed check run entries
 */
export async function fetchFailedCheckRuns(
  repo: string,
  branchName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  conclusions: readonly string[] = ["failure"],
): Promise<CheckRunEntry[]> {
  assertCheckRunConclusions(conclusions);
  try {
    return await fetchFailedCheckRunsStrict(
      repo,
      branchName,
      ghCommandFn,
      conclusions,
    );
  } catch {
    return [];
  }
}

/**
 * Fetch the startup-failed GitHub Actions suites on a branch's head commit
 * (Issue #4347) — the REST twin of `rollupToStartupFailedSuites`. Such a suite
 * carries no check run, so {@link fetchFailedCheckRuns} cannot see it; it is
 * returned as a synthetic entry keyed by the suite id.
 */
/**
 * The workflow run GitHub recorded for a check suite, via
 * `actions/runs?check_suite_id=` (Issue #4347). A missing or unreadable run
 * leaves the CI-fix candidate with a stable generic name.
 */
async function workflowRunForSuite(
  repo: string,
  suiteId: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<
  { name: string | null; path: string | null; htmlUrl: string | null }
> {
  const empty = { name: null, path: null, htmlUrl: null };
  try {
    const output = await ghCommandFn([
      "api",
      `repos/${repo}/actions/runs?check_suite_id=${suiteId}`,
      "--jq",
      ".workflow_runs[0] // {} | {name, path, html_url}",
    ]);
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return empty;
    }
    const run = parsed as {
      name?: unknown;
      path?: unknown;
      html_url?: unknown;
    };
    return {
      name: typeof run.name === "string" ? run.name : null,
      path: typeof run.path === "string" ? run.path : null,
      htmlUrl: typeof run.html_url === "string" ? run.html_url : null,
    };
  } catch {
    return empty;
  }
}

export async function fetchStartupFailedSuites(
  repo: string,
  branchName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<CheckRunEntry[]> {
  try {
    const output = await ghCommandFn([
      "api",
      `repos/${repo}/commits/${branchName}/check-suites?per_page=100`,
      "--jq",
      `[.check_suites[] | select(.app.slug == "github-actions" and .status == "completed" and .conclusion == "${STARTUP_FAILURE_CONCLUSION}" and .latest_check_runs_count == 0) | .id]`,
    ]);
    const parsed: unknown = JSON.parse(output);
    if (!Array.isArray(parsed)) return [];
    const ids = parsed.filter((id): id is number => typeof id === "number");
    const entries: CheckRunEntry[] = [];
    for (const id of ids) {
      const workflow = await workflowRunForSuite(repo, id, ghCommandFn);
      entries.push(startupFailedSuiteEntry(id, workflow));
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Build a per-PR failed-check-runs lookup for a repo (Issue #1806).
 *
 * Tries one batched GraphQL `statusCheckRollup` call covering every PR
 * in the list. On success returns a fast in-memory lookup. On any
 * GraphQL failure returns a lookup that falls back to the per-PR REST
 * helper (`fetchFailedCheckRuns`), preserving the original behaviour.
 *
 * Collapses N→ceil(N/25) GraphQL calls instead of 2N REST calls during
 * the PR maintenance scan.
 *
 * @param conclusions - Conclusions to keep (default `["failure"]`; Issue
 *   #2914 passes `["failure", "cancelled"]` from the CI-fix scan), passed
 *   through to both the batched and the REST-fallback path.
 * @param includeStartupFailedSuites - Also return the head commit's
 *   startup-failed Actions suites, which carry no check run (Issue #4347);
 *   only the CI-fix scan sets it.
 */
export async function buildFailedCheckRunsLookup(
  repo: string,
  prs: PrEntry[],
  ghCommandFn: (args: string[]) => Promise<string>,
  conclusions: readonly string[] = ["failure"],
  observe?: (prNumber: number, rollup: PrRollup) => Promise<void>,
  includeStartupFailedSuites = false,
): Promise<(pr: PrEntry) => Promise<CheckRunEntry[]>> {
  const prNumbers = prs.map((p) => p.number);
  const batch = await fetchFailedCheckRunsBatch(
    repo,
    prNumbers,
    ghCommandFn,
    conclusions,
    observe,
    includeStartupFailedSuites,
  );
  if (batch !== null) {
    return (pr) => Promise.resolve(batch.get(pr.number) ?? []);
  }
  // GraphQL failed — fall back to per-PR REST path
  return async (pr) => [
    ...await fetchFailedCheckRuns(
      repo,
      pr.headRefName,
      ghCommandFn,
      conclusions,
    ),
    ...(includeStartupFailedSuites
      ? await fetchStartupFailedSuites(repo, pr.headRefName, ghCommandFn)
      : []),
  ];
}

/**
 * Fetch annotations for a check run.
 *
 * @param repo - Repository in "owner/repo" format
 * @param checkId - Check run ID
 * @param ghCommandFn - Function to run gh commands
 * @returns JSON string of annotations
 */
export async function fetchCheckAnnotations(
  repo: string,
  checkId: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<string> {
  try {
    return await ghCommandFn([
      "api",
      `repos/${repo}/check-runs/${checkId}/annotations`,
      "--jq",
      "[.[] | {path: .path, start_line: .start_line, message: .message}]",
    ]);
  } catch {
    return "[]";
  }
}

/**
 * Extract an issue number from a worker branch name (`issue-{num}[-slug]`).
 *
 * Delegates to {@link issueNumberFromBranch} (Issue #1113) so the repository
 * has one branch-shape parser rather than two that can disagree — that one
 * cross-checks against `belongsToIssue`, so `issue-1160-…` is issue 1160 and
 * never 116.
 *
 * @param branchName - The branch name
 * @returns Issue number string, or null if no match
 */
export function extractIssueFromBranch(branchName: string): string | null {
  const issueNumber = issueNumberFromBranch(branchName);
  return issueNumber === null ? null : String(issueNumber);
}

// ---------------------------------------------------------------------------
// findPrCommentsToFix
// ---------------------------------------------------------------------------

/**
 * Scan all open PRs for comments that need to be addressed.
 *
 * Checks, per PR and in this order: inline review comments, people's top-level
 * comments, PR reviews with CHANGES_REQUESTED state, then GitHub Apps'
 * top-level comments (Issue #5672). Filters by authorisation (authorised commenter
 * or thumbs-up reaction) and skips already-processed comments (eyes reaction).
 *
 * @param options - Scan options
 * @returns Result containing the first actionable comment, or null
 */
export async function findPrCommentsToFix(
  options: PrScanOptions,
): Promise<Result<PrCommentToFix | null>> {
  const {
    githubUser,
    repos,
    logger,
    isRepoAllowed,
    isAuthorisedCommenter,
    ghCommandFn,
    shuffleRepos,
    trustedReviewBots = [],
    prAuthors,
    allowedAuthors,
  } = options;

  const scanAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
  });
  const orderedRepos = shuffleRepos ? shuffleRepos([...repos]) : [...repos];

  for (const repo of orderedRepos) {
    if (!isRepoAllowed(repo)) {
      logger.security(
        "REPO_NOT_ALLOWED",
        `Skipping repository '${repo}' — not in configured allowlist`,
      );
      continue;
    }

    const prs = await listActionablePrs(
      repo,
      scanAuthors,
      "number,headRefName,headRefOid",
      options,
    );

    for (const pr of prs) {
      const { number: prNumber, headRefName: branchName, headRefOid } = pr;

      // Issue #211: a comment a sibling fleet host has already answered with a
      // push is not actionable. The head commit is fetched at most once per PR,
      // and only after a comment has passed the authorisation checks.
      let headCommit: HeadCommitInfo | null | undefined;
      const supersededByFleetPush = async (
        commentCreatedAt?: string,
      ): Promise<boolean> => {
        if (!headRefOid) return false;
        if (headCommit === undefined) {
          headCommit = await fetchPrHeadCommit(repo, headRefOid, ghCommandFn);
        }
        return isSupersededByFleetPush({
          commentCreatedAt,
          headCommit,
          fleetAuthors: scanAuthors,
        });
      };
      const logSuperseded = (commentId: string, commentType: string): void => {
        logger.info("Skipping PR comment superseded by a fleet push", {
          repo,
          prNumber,
          commentId,
          commentType,
          headSha: headRefOid,
          pushedAt: headCommit?.committedAt ?? undefined,
        });
      };

      // Check review comments (inline)
      const reviewComment = await findActionableComment(
        repo,
        prNumber,
        "review",
        githubUser,
        isAuthorisedCommenter,
        ghCommandFn,
        logger,
        trustedReviewBots,
        scanAuthors,
      );
      if (reviewComment) {
        if (await supersededByFleetPush(reviewComment.commentCreatedAt)) {
          logSuperseded(reviewComment.commentId, "review");
        } else {
          return {
            ok: true,
            value: {
              ...reviewComment,
              branchName,
            },
          };
        }
      }

      // Issue #5672: a GitHub App's top-level comment (for example a passing
      // Dependency Review summary) must not take the run slot ahead of an open
      // change request, so the Apps' pass runs after the review loop below. A
      // person's comment keeps its place ahead of the review.
      const issueComments = await fetchPrComments(
        repo,
        prNumber,
        "issue",
        ghCommandFn,
      );
      const scanIssueComments = async (
        authors: "people" | "apps",
      ): Promise<Result<PrCommentToFix> | null> => {
        const comment = await findActionableComment(
          repo,
          prNumber,
          "issue",
          githubUser,
          isAuthorisedCommenter,
          ghCommandFn,
          logger,
          trustedReviewBots,
          scanAuthors,
          { authors, comments: issueComments },
        );
        if (!comment) return null;
        if (await supersededByFleetPush(comment.commentCreatedAt)) {
          logSuperseded(comment.commentId, "issue");
          return null;
        }
        return { ok: true, value: { ...comment, branchName } };
      };

      // Check issue comments written by people
      const peopleComment = await scanIssueComments("people");
      if (peopleComment) return peopleComment;

      // Check PR reviews (CHANGES_REQUESTED). A reviewer's latest review
      // decides; a moved head does not retire it (Issue #2697). A
      // CHANGES_REQUESTED review is never superseded by a fleet commit (Issue
      // #4510): a CI-fix pass pushes single-parent fleet commits yet never
      // answers a review, so only dismissal (Issue #3383) and a live claim
      // lease retire or hold it.
      const reviews = await fetchPrReviews(
        repo,
        prNumber,
        ghCommandFn,
        logger,
      );
      const { outstanding, skipped } = selectOutstandingReviews(reviews);
      for (const { review, reason } of skipped) {
        logReviewSkip(logger, repo, prNumber, review.id, reason);
      }
      for (const review of outstanding) {
        // Issue #185 (SEC-8f21c4a0e7b3) and Issue #1857 (trusted review bots)
        // stay enforced inside changeRequestSkipReason (Issue #5697).
        const skip = changeRequestSkipReason(review, {
          githubUser,
          isAuthorisedCommenter,
          trustedReviewBots,
        });
        if (skip === "own-review") {
          logReviewSkip(
            logger,
            repo,
            prNumber,
            review.id,
            "the host's own review",
          );
          continue;
        }

        // Issue #185 (SEC-8f21c4a0e7b3): a CHANGES_REQUESTED body goes
        // straight into the feedback prompt, so it must pass the same
        // authorisation check as a PR comment. Without it, any reviewer —
        // allowlisted or not — could steer the run's own hand-off message.
        // Trusted review bots (Issue #1857) stay actionable on this path too,
        // exactly as they do for review comments.
        if (skip === "unauthorised") {
          logger.security(
            "UNAUTHORISED_REVIEW_SKIPPED",
            `Skipping CHANGES_REQUESTED review on ${repo}#${prNumber} from ` +
              `'${review.login}' — not an authorised commenter`,
          );
          continue;
        }

        // Issue #3404: an authorised CHANGES_REQUESTED review is a rejection of this PR's tier.
        await recordPrRejection({
          repo,
          prNumber,
          reviewId: review.id,
          submittedAt: review.submitted_at,
          resolveTier: () =>
            fetchPrSubAgentTier(repo, prNumber, ghCommandFn, logger),
        });

        if (skip === "empty-body") {
          logReviewSkip(
            logger,
            repo,
            prNumber,
            review.id,
            "it has no body to act on",
          );
          continue;
        }

        if (skip === "awaiting-approval") {
          logReviewSkip(
            logger,
            repo,
            prNumber,
            review.id,
            `it waits only on a trusted person's approval of ${
              (awaitingApprovalFromBody(review.body) ?? []).map((i) =>
                `${i.repo}#${i.number}`
              ).join(", ")
            }; no run starts and no attempt is spent (Issue #6316)`,
          );
          continue;
        }

        // A pr_review claim is a lease, not a dismissal (Issue #3383): the
        // review stays CHANGES_REQUESTED while a run works on it, so a live
        // lease — not a dismissal — is what keeps other hosts off it. A
        // lapsed lease (a run that died or went silent) makes the review
        // actionable again.
        if (
          await hasLivePrReviewClaim({
            repo,
            prNumber,
            reviewId: String(review.id),
            ghCommandFn,
            trustedAuthors: scanAuthors,
            nowMs: Date.now(),
            log: (m) => logger.warn(m),
          })
        ) {
          logReviewSkip(
            logger,
            repo,
            prNumber,
            review.id,
            "a fleet host holds a live claim on it (Issue #3383)",
          );
          continue;
        }

        const encodedBody = encodeBase64(review.body);
        return {
          ok: true,
          value: {
            repo,
            prNumber,
            branchName,
            commentType: "pr_review" as CommentType,
            commentId: String(review.id),
            encodedBody,
          },
        };
      }

      // Check issue comments written by GitHub Apps (Issue #5672)
      const appComment = await scanIssueComments("apps");
      if (appComment) return appComment;
    }
  }

  return { ok: true, value: null };
}

/**
 * Find the first actionable comment of a given type on a PR.
 *
 * A comment is actionable when any of the following is true:
 * - the author is in `authorisedCommenters`
 * - the comment has a thumbs-up reaction **from an authorised user**
 *   (Issue #2484) — a bare `+1` count is not trusted because any
 *   untrusted user can self-react on their own comment; the reactor's
 *   login is resolved and checked against `authorisedCommenters`
 * - the comment is a `review`-type comment **and** the author is in
 *   `trustedReviewBots` (Issue #1857). This third path applies only to
 *   line-level review comments.
 * - a top-level comment begins with the worker's verifier-hold marker and
 *   its author is in the push-capable fleet set (Issue #3798). This is the
 *   only exception to skipping this host's own comments; a fleet eyes
 *   reaction still marks it processed. Other top-level comments require
 *   an authorised thumbs-up or authorisation.
 * - a top-level comment with no visible text outside HTML comments is never
 *   actionable, whoever wrote it (Issue #4673).
 * - a top-level comment that is exactly the fleet PR babysitter's attempt
 *   record, from a fleet account or a GitHub App, is never actionable
 *   (Issue #5150).
 * - a top-level comment that opens with the fleet PR babysitter's handoff
 *   header, from a fleet account or a GitHub App, is never actionable
 *   (Issue #5662).
 * - when `pass` is given, only comments whose author is a person (`people`)
 *   or a GitHub App (`apps`) are considered, so the caller can scan the two
 *   on either side of the review loop (Issue #5672).
 */
async function findActionableComment(
  repo: string,
  prNumber: number,
  commentType: "review" | "issue",
  githubUser: string,
  isAuthorisedCommenter: (author: string) => boolean,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
  trustedReviewBots: string[] = [],
  /**
   * The push-capable fleet set `resolveFleetMaintenanceAuthorSet` produced —
   * it already contains this host's own login, so no union is built here
   * (the fleet-author consistency guard forbids one).
   */
  fleetAuthors: readonly string[] = [],
  /**
   * Restricts the scan to people's or GitHub Apps' comments and supplies the
   * already-fetched comments, so they are read once per PR (Issue #5672).
   */
  pass?: { authors: "people" | "apps"; comments: CommentEntry[] },
): Promise<Omit<PrCommentToFix, "branchName"> | null> {
  const comments = pass?.comments ?? await fetchPrComments(
    repo,
    prNumber,
    commentType,
    ghCommandFn,
  );

  for (const comment of comments) {
    // Deferred to the other pass, not skipped (Issue #5672). Only what GitHub
    // attests (`[bot]` suffix or an exact known bot) counts as an App, so a
    // person such as `cursorjoe` keeps their place ahead of the review.
    if (
      pass &&
      isBotAuthorForMaintenance(comment.login ?? "") !==
        (pass.authors === "apps")
    ) {
      logger.debug(
        `PR comment ${comment.id} on ${repo}#${prNumber} belongs to the other scan pass (${pass.authors})`,
      );
      continue;
    }
    // Only a fleet-authored, leading hold marker opens this own-comment lane.
    // A quoted marker in agent text is not worker provenance (Issue #3696).
    const isVerifierHold = commentType === "issue" &&
      isFleetAuthor(comment.login, [...fleetAuthors]) &&
      comment.body.split(/\r?\n/, 1)[0] === PRE_PR_VERIFIER_HOLD_MARKER;
    // Issue #4236: the worker's own change-request record is the one other
    // own-comment the scan answers. A later resolved marker on the thread
    // means it has already been answered, so it is not actionable.
    const isPreprReview = commentType === "issue" &&
      isFleetAuthor(comment.login, [...fleetAuthors]) &&
      commentCarriesOpenPreprReview(comment.body) &&
      preprReviewIsOpen(
        comments
          .filter((entry) => isFleetAuthor(entry.login, [...fleetAuthors]))
          .map((entry) => entry.body),
      );
    if (comment.login === githubUser && !isVerifierHold && !isPreprReview) {
      continue;
    }
    // Issue #4673: a marker-only comment (for example a review round's
    // `vibe-review-claim`) has no body to act on. Skipped before any
    // reaction or authorisation lookup, so no API call is spent on it.
    if (commentType === "issue" && !hasVisibleText(comment.body)) {
      logger.info(
        `Skipping PR comment ${comment.id} on ${repo}#${prNumber} — it has no visible text to act on (a marker-only comment)`,
      );
      continue;
    }
    // Issue #5150: the babysitter's attempt record is bookkeeping for its own
    // retry tally, not feedback. Skipped before any reaction lookup. The
    // `[bot]` clause covers a host whose `fleet_pr_authors` does not list the
    // babysitter App: the setup only adds the App's login to the config of
    // the host that ran it.
    if (
      commentType === "issue" && isBabysitterAttemptRecord(comment.body) &&
      (isFleetAuthor(comment.login, [...fleetAuthors]) ||
        comment.login.endsWith("[bot]"))
    ) {
      logger.info(
        `Skipping PR comment ${comment.id} on ${repo}#${prNumber} — it is the fleet PR babysitter's attempt record, not feedback to act on`,
      );
      continue;
    }
    // Issue #5662: the babysitter's handoff pauses its own incident, so it is
    // not feedback. An outstanding CHANGES_REQUESTED review is still reached
    // on the review path, and red CI is the stall ladder's to act on.
    if (
      commentType === "issue" && isBabysitterHandoff(comment.body) &&
      (isFleetAuthor(comment.login, [...fleetAuthors]) ||
        comment.login.endsWith("[bot]"))
    ) {
      logger.info(
        `Skipping PR comment ${comment.id} on ${repo}#${prNumber} — it is the fleet PR babysitter's handoff, not feedback to act on`,
      );
      continue;
    }
    // Issue #6517: the babysitter's split-out comment links issues it already
    // filed for findings routed out of this PR, so it asks for nothing here.
    if (
      commentType === "issue" && isBabysitterSplitOutComment(comment.body) &&
      (isFleetAuthor(comment.login, [...fleetAuthors]) ||
        comment.login.endsWith("[bot]"))
    ) {
      logger.info(
        `Skipping PR comment ${comment.id} on ${repo}#${prNumber} — it is the fleet PR babysitter's split-out record, not feedback to act on`,
      );
      continue;
    }

    const isAuthorised = isAuthorisedCommenter(comment.login);
    const isTrustedReviewBot = commentType === "review" &&
      trustedReviewBots.includes(comment.login);

    // A bare `+1` count proves nothing — any untrusted user can react on
    // their own comment. Only treat thumbs-up as trust when at least one
    // reactor is an authorised user (Issue #2484). Resolve reactors only
    // when there is a count to check and the comment is not already
    // trusted by another path, to avoid a needless reactions API call.
    let hasAuthorisedThumbsUp = false;
    if (
      !isAuthorised && !isTrustedReviewBot && !isVerifierHold &&
      !isPreprReview &&
      (comment.thumbs_up ?? 0) > 0
    ) {
      const reactors = await fetchCommentThumbsUpReactors(
        repo,
        comment.id,
        commentType,
        ghCommandFn,
      );
      hasAuthorisedThumbsUp = reactors.some((login) =>
        isAuthorisedCommenter(login)
      );
    }

    if (
      isAuthorised || hasAuthorisedThumbsUp || isTrustedReviewBot ||
      isVerifierHold || isPreprReview
    ) {
      // The comment is actionable — unless the fleet has already processed
      // it. The `eyes` marker is the worker's own, so a count is not the
      // test: any account can add 👀 and would otherwise have removed this
      // comment from the scan permanently (Issue #1249, finding 5). Resolved
      // here, after the trust checks, so the extra call is paid only for a
      // comment the worker was about to act on.
      if ((comment.eyes ?? 0) > 0) {
        const eyesReactors = await fetchCommentReactors(
          repo,
          commentType,
          String(comment.id),
          "eyes",
          ghCommandFn,
        );
        // The marker is the *fleet's* own, so the fleet is what it is
        // checked against — `authorisedCommenters` is the trusted-input list,
        // a different question, and using it would stop host B honouring
        // host A's 👀 and break the cross-host de-duplication `prAuthors`
        // depends on (Issue #1249, finding 5).
        const processedByFleet = eyesReactors.some((login) =>
          isFleetAuthor(login, [...fleetAuthors])
        );
        if (processedByFleet) {
          logger.debug("Skipping comment already processed by the fleet", {
            repo,
            prNumber,
            author: comment.login,
            commentType,
          });
          continue;
        }
        logger.info("Ignoring an untrusted eyes reaction on a PR comment", {
          repo,
          prNumber,
          commentId: comment.id,
          commentType,
          reactors: eyesReactors.join(","),
        });
      }

      const trustReason = isPreprReview
        ? "worker-prepr-review"
        : isVerifierHold
        ? "worker-verifier-hold"
        : isAuthorised
        ? "authorised"
        : hasAuthorisedThumbsUp
        ? "thumbs-up"
        : "trusted-bot";
      logger.info("Found actionable PR comment", {
        repo,
        prNumber,
        author: comment.login,
        commentType,
        authorised: isAuthorised,
        trustReason,
      });

      const encodedBody = encodeBase64(comment.body);
      return {
        repo,
        prNumber,
        commentType: (isPreprReview ? "pr_review" : commentType) as CommentType,
        commentId: String(comment.id),
        encodedBody,
        commentAuthor: comment.login,
        commentCreatedAt: comment.created_at,
      };
    } else {
      logger.debug(
        "Ignoring comment without authorised commenter or thumbs-up",
        {
          repo,
          prNumber,
          author: comment.login,
          commentType,
        },
      );
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// findFailedPrChecks (spelling only)
// ---------------------------------------------------------------------------

/**
 * Scan open PRs for failed spelling checks.
 *
 * Returns the first spelling check failure found across all repos. A check
 * qualifies when the Actions *step* that failed is codespell, cspell or
 * typos — the job name alone is not enough (Issue #1579).
 *
 * @param options - Scan options
 * @returns Result containing the first failed spelling check, or null
 */
export async function findFailedPrChecks(
  options: PrScanOptions,
): Promise<Result<FailedCiCheck | null>> {
  const {
    githubUser,
    repos,
    logger,
    isRepoAllowed,
    ghCommandFn,
    shuffleRepos,
    prAuthors,
    allowedAuthors,
  } = options;

  const scanAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
  });
  const orderedRepos = shuffleRepos ? shuffleRepos([...repos]) : [...repos];

  for (const repo of orderedRepos) {
    if (!isRepoAllowed(repo)) continue;

    const prs = await listActionablePrs(
      repo,
      scanAuthors,
      "number,headRefName",
      options,
    );

    // Batch all check-run lookups for this repo into a single GraphQL
    // call (Issue #1806), with REST fallback handled internally.
    const getFailedChecks = await buildFailedCheckRunsLookup(
      repo,
      prs,
      ghCommandFn,
    );

    for (const pr of prs) {
      const { number: prNumber, headRefName: branchName } = pr;

      const failedChecks = await getFailedChecks(pr);

      for (const check of failedChecks) {
        if (check.checkSuiteId !== undefined) continue;
        // Route on the step that failed, not the job name (Issue #1579):
        // a `Scripts & spelling` job whose bats step failed is a CI-fix
        // job, and sending it here left the bats failure unfixed.
        const routing = await resolveCheckFixRoute({
          repo,
          checkId: String(check.id),
          checkName: check.name,
          ghCommandFn,
          logger,
        });
        if (routing.route !== "spelling") continue;

        logger.info("Found failed spelling check", {
          repo,
          prNumber,
          checkName: check.name,
          checkId: check.id,
        });

        const annotationsJson = await fetchCheckAnnotations(
          repo,
          check.id,
          ghCommandFn,
        );
        const encodedAnnotations = encodeBase64(annotationsJson);

        return {
          ok: true,
          value: {
            repo,
            prNumber,
            branchName,
            checkId: String(check.id),
            checkName: check.name,
            encodedAnnotations,
          },
        };
      }
    }
  }

  return { ok: true, value: null };
}

// ---------------------------------------------------------------------------
// findFailedCiChecks (non-spelling, with retry limits)
// ---------------------------------------------------------------------------

/**
 * Read a repo's job dependency graph from the host's existing clone
 * (Issue #1878).
 *
 * The scanner **never clones**: it reads `.github/workflows` out of the
 * checkout `setupRepo` already made at
 * {@link repoCheckoutPath}. No work directory, no clone directory, or a
 * clone with no workflows all yield `null` — the caller then filters
 * nothing and every failing check is scanned exactly as before.
 *
 * The clone sits on the repo's default branch, not the PR head, so the
 * topology is an approximation; the processor re-checks it against the
 * branch it actually checked out.
 *
 * The fleet PR babysitter reads the same topology through this function, so
 * both repair lanes judge a skipped-run failure on the same `needs:`
 * evidence (Issue #5966).
 */
export async function readJobNeedsFromClone(
  workDir: string | undefined,
  repo: string,
  logger: Logger,
): Promise<JobNeedsMap | null> {
  if (workDir === undefined || workDir.length === 0) return null;

  const checkout = repoCheckoutPath(workDir, repo);
  try {
    const stat = await Deno.stat(checkout);
    if (!stat.isDirectory) return null;
  } catch (error: unknown) {
    // No clone on this host is the ordinary case and stays quiet; anything
    // else (permissions, I/O) loses aggregator filtering, so it is named.
    if (!(error instanceof Deno.errors.NotFound)) {
      logger.warn("Could not stat the clone for aggregator detection", {
        repo,
        checkout,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return null;
  }

  try {
    const map = buildJobNeedsMap(await readWorkflowFiles(checkout));
    return map.size > 0 ? map : null;
  } catch (error: unknown) {
    // A clone we cannot read is not a reason to stop scanning CI
    // failures — but it is not silent either.
    logger.warn("Could not read workflow YAML for aggregator detection", {
      repo,
      checkout,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * The merge-queue removal that counts as a red check on a PR's current head
 * (Issue #4424), or `null`.
 *
 * Only a PR whose base is behind a merge queue is read, so an ordinary PR
 * costs no extra call. The base's queue state is asked once per repo and base
 * per scan. A failed read is logged with the PR it was for and treated as no
 * removal for this scan; it is never silent.
 */
async function readScanQueueRemoval(
  args: {
    repo: string;
    prNumber: number;
    baseRef: string | undefined;
    headSha: string | undefined;
    ghCommandFn: (args: string[]) => Promise<string>;
    logger: Logger;
    baseIsQueued: (baseRef: string) => Promise<boolean | null>;
  },
): Promise<QueueRemoval | null> {
  const { repo, prNumber, baseRef, headSha, ghCommandFn, logger } = args;
  if (baseRef === undefined || headSha === undefined || headSha === "") {
    return null;
  }
  if ((await args.baseIsQueued(baseRef)) !== true) return null;

  const read = await readQueueRemoval(repo, prNumber, ghCommandFn);
  if (!read.ok) {
    logger.warn(
      `${repo}#${prNumber}: could not read the merge queue removal on ` +
        `'${baseRef}' — not treated as a failed check this scan ` +
        `(Issue #4424): ${read.error.message}`,
      { repo, prNumber, baseRef, error: read.error.message },
    );
    return null;
  }
  return read.value;
}

/**
 * A PR held for one repair against the default branch (Issue #5437): a sync
 * PR, or a PR into the default branch whose check the tip and its merge base
 * are both red on.
 */
interface HeldPr {
  prNumber: number;
  /** The inherited checks held on it. */
  checkNames: string[];
  /** Whether it is a `sync/milestone-*` PR, which sets the status wording. */
  isSync: boolean;
  /**
   * The held failing check runs themselves, so a repair PR that does not
   * reproduce the failure (a check that scans only the PR's own commits, such
   * as gitleaks) can be handed this failure instead (Issue #5437).
   */
  checks: CheckRunEntry[];
}

/** What {@link repairHeldDefaultBranch} settled on (Issue #5437). */
interface HeldRepairOutcome {
  /** The adopted green fix PR, or `null` when none was adopted. */
  adoptedFixPr: number | null;
  /** The worker's repair PR, or `null` when none stands this scan. */
  repair: RedDefaultBranchRepair | null;
  /** The held checks red on the tip. */
  checkNames: string[];
}

/**
 * The default branch's state for one repo, read at most once per scan
 * (Issue #5437): its tip SHA, and the checks red on that tip. A `null` means
 * the read failed, which callers treat as "cannot tell".
 */
interface DefaultBranchState {
  tipSha(): Promise<string | null>;
  redTipCheckNames(): Promise<Set<string> | null>;
}

/** Build the once-per-scan default-branch reads for one repo (Issue #5437). */
function createDefaultBranchState(
  repo: string,
  defaultBranch: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
): DefaultBranchState {
  let tip: Promise<string | null> | undefined;
  let redTip: Promise<Set<string> | null> | undefined;
  const tipSha = (): Promise<string | null> => {
    tip ??= (async () => {
      try {
        const sha = (await ghCommandFn([
          "api",
          `repos/${repo}/commits/${defaultBranch}`,
          "--jq",
          ".sha",
        ])).trim();
        if (FULL_COMMIT_SHA_PATTERN.test(sha)) return sha;
        logger.warn(
          `${repo}: ${defaultBranch}'s tip is not a commit SHA ("${sha}") (Issue #5437)`,
        );
      } catch (error) {
        logger.warn(
          `${repo}: could not read ${defaultBranch}'s tip: ${
            errorText(error)
          } (Issue #5437)`,
        );
      }
      return null;
    })();
    return tip;
  };
  const redTipCheckNames = (): Promise<Set<string> | null> => {
    redTip ??= (async () => {
      const sha = await tipSha();
      if (sha === null) return null;
      try {
        const runs = await fetchFailedCheckRunsStrict(repo, sha, ghCommandFn);
        return new Set(runs.map((check) => check.name));
      } catch (error) {
        logger.warn(
          `${repo}: could not read the checks red on ${defaultBranch} at ${
            sha.slice(0, 12)
          }: ${errorText(error)} (Issue #5437)`,
        );
        return null;
      }
    })();
    return redTip;
  };
  return { tipSha, redTipCheckNames };
}

/**
 * The checks red on a non-sync PR's merge base with the default branch
 * (Issue #5437), or `null` when that cannot be read. The caller reads it only
 * for a check the tip is already red on, and a `null` leaves the PR on the
 * ordinary CI-fix path with a warning quoting the cause. `redOnBase` caches
 * one read per merge-base sha for the scan.
 */
async function readMergeBaseRedChecks(args: {
  repo: string;
  prNumber: number;
  defaultBranch: string;
  headSha: string;
  redOnBase: Map<string, Promise<Result<Set<string>>>>;
  ghCommandFn: (args: string[]) => Promise<string>;
  logger: Logger;
}): Promise<Set<string> | null> {
  const {
    repo,
    prNumber,
    defaultBranch,
    headSha,
    redOnBase,
    ghCommandFn,
    logger,
  } = args;
  const base = await readMergeBaseSha(
    repo,
    defaultBranch,
    headSha,
    ghCommandFn,
  );
  if ("cause" in base) {
    logger.warn(
      `${repo}#${prNumber}: cannot tell whether this PR branched from a commit ` +
        `that is also red on ${defaultBranch}: ${base.cause}; this PR gets its ` +
        `ordinary CI-fix target this scan (Issue #5437)`,
    );
    return null;
  }
  let red = redOnBase.get(base.sha);
  if (red === undefined) {
    red = fetchFailedCheckRunsStrict(repo, base.sha, ghCommandFn).then(
      (runs): Result<Set<string>> => ({
        ok: true,
        value: new Set(runs.map((check) => check.name)),
      }),
      (error: unknown): Result<Set<string>> => ({
        ok: false,
        error: error instanceof Error ? error : new Error(String(error)),
      }),
    );
    redOnBase.set(base.sha, red);
  }
  const read = await red;
  if (!read.ok) {
    logger.warn(
      `${repo}#${prNumber}: cannot read the checks red on ${defaultBranch}'s ` +
        `merge base ${base.sha.slice(0, 12)}: ${read.error.message}; this PR ` +
        `gets its ordinary CI-fix target this scan (Issue #5437)`,
    );
    return null;
  }
  return read.value;
}

/**
 * Fast-forward a held sync branch to the default branch's tip (Issue #5437).
 * `force=false` makes GitHub refuse anything that is not a fast-forward, so
 * no commit is lost; the caller has already shown the head is an ancestor.
 * A refusal is logged and leaves the PR held for the next scan.
 */
async function fastForwardHeldSyncBranch(
  repo: string,
  branchName: string,
  prNumber: number,
  tipSha: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
): Promise<void> {
  try {
    await ghCommandFn([
      "api",
      "-X",
      "PATCH",
      `repos/${repo}/git/refs/heads/${branchName}`,
      "-f",
      `sha=${tipSha}`,
      "-F",
      "force=false",
    ]);
    logger.info(
      `${repo}#${prNumber}: fast-forwarded ${branchName} to the default-branch tip ${
        tipSha.slice(0, 12)
      } so the held failure is re-run (Issue #5437)`,
    );
  } catch (error) {
    logger.warn(
      `${repo}#${prNumber}: could not fast-forward ${branchName} to ${
        tipSha.slice(0, 12)
      }: ${errorText(error)} (Issue #5437)`,
    );
  }
}

/**
 * Merge the default branch into a diverged sync branch, server-side, so the
 * sync PR picks up the default-branch repair (Issue #5437). It adds a merge
 * commit and destroys nothing. Only called once the tip is green on the PR's
 * candidate checks. A refusal (for example a conflict) is logged and the
 * milestone sync lane tries again on its next cycle.
 */
async function mergeDefaultBranchIntoSyncBranch(
  repo: string,
  branchName: string,
  prNumber: number,
  defaultBranch: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
): Promise<void> {
  try {
    await ghCommandFn([
      "api",
      "-X",
      "POST",
      `repos/${repo}/merges`,
      "-f",
      `base=${branchName}`,
      "-f",
      `head=${defaultBranch}`,
      "-f",
      `commit_message=Merge ${defaultBranch} into ${branchName} to pick up the default-branch repair (Issue #5437)`,
    ]);
    logger.info(
      `${repo}#${prNumber}: merged ${defaultBranch} into ${branchName} to pick up the default-branch repair; CI reruns on the new head (Issue #5437)`,
    );
  } catch (error) {
    logger.warn(
      `${repo}#${prNumber}: could not merge ${defaultBranch} into ${branchName}: ${
        errorText(error)
      }; the milestone sync lane retries on its next cycle (Issue #5437)`,
    );
  }
}

/**
 * Open or adopt the one repair PR for a red default branch, when a PR was
 * held for it (Issue #5437). The repair is for the tip, so it is only raised
 * when the tip is red on a held check: a held failure that the tip no longer
 * has (a repair has landed) needs no PR.
 *
 * Before a worker repair PR is opened or adopted, an open human fix PR against
 * the default branch is looked for: a human (not fleet or bot) PR whose title
 * or branch names a held check, or which references a held PR, and that is
 * green on every held check, or whose CI is still running with no held check
 * failed (Issue #5437), since a held check may not exist yet while CI is in
 * flight. A fleet-authored or bot PR is never the fix, green or running. When
 * one is found, the status is posted to it as a comment
 * and no repair PR is made, so the repair is not written a second time while
 * the human's fix runs. A running fix gets the pending wording. If the fix
 * search or the comment read fails, the worker repair PR path runs. Either way,
 * a fleet status still standing on any other open PR against the default
 * branch is then withdrawn, naming the fix now waited on, so one stands.
 *
 * @returns The adopted fix PR's number when one was adopted (the caller then
 *   keeps the worker's repair PR out of this scan's hand-offs), the worker's
 *   repair PR when one stands, and the held checks red on the tip.
 */
async function repairHeldDefaultBranch(input: {
  repo: string;
  defaultBranch: string;
  held: HeldPr[];
  state: DefaultBranchState;
  prs: readonly RepairPrCandidate[];
  scanAuthors: string[];
  ghCommandFn: (args: string[]) => Promise<string>;
  logger: Logger;
}): Promise<HeldRepairOutcome> {
  const none: HeldRepairOutcome = {
    adoptedFixPr: null,
    repair: null,
    checkNames: [],
  };
  const {
    repo,
    defaultBranch,
    held,
    state,
    prs,
    scanAuthors,
    ghCommandFn,
    logger,
  } = input;
  const tipSha = await state.tipSha();
  if (tipSha === null) {
    logger.warn(
      `${repo}: ${defaultBranch}'s tip could not be read, so the held PRs wait for the next scan (Issue #5437)`,
    );
    return none;
  }
  const redTip = await state.redTipCheckNames();
  if (redTip === null) {
    logger.warn(
      `${repo}: the checks red on ${defaultBranch} could not be read, so no repair PR is opened this scan (Issue #5437)`,
    );
    return none;
  }
  const heldNames = new Set(held.flatMap((entry) => entry.checkNames));
  const failing = [...heldNames].filter((name) => redTip.has(name));
  if (failing.length === 0) {
    logger.info(
      `${repo}: ${defaultBranch} at ${
        tipSha.slice(0, 12)
      } is not red on the held checks, so no repair PR is opened (Issue #5437)`,
    );
    return none;
  }
  const checkNames = failing.sort();
  const heldPrNumbers = held.map((entry) => entry.prNumber);
  const allHeldAreSync = held.every((entry) => entry.isSync);

  const fix = await findGreenFixPr({
    repo,
    defaultBranch,
    checkNames,
    heldPrNumbers,
    isSyncBranch: (headRefName) => isMilestoneSyncBranch(headRefName),
    readAncestry: (sha) =>
      commitAncestryOnDefault(repo, sha, defaultBranch, ghCommandFn),
    readSuccessfulCheckNames: async (sha) =>
      new Set(
        (await fetchFailedCheckRunsStrict(repo, sha, ghCommandFn, ["success"]))
          .map((check) => check.name),
      ),
    fleetLogins: scanAuthors,
    readCheckRunStates: (sha) => fetchCheckRunStates(repo, sha, ghCommandFn),
    ghCommandFn,
    logger,
  });
  // Issue #5437: once the fix is settled, a status left on any other PR (a
  // pending fix whose held check then failed) is withdrawn, so one stands.
  const withdrawOthers = (currentFixPr: number | null) =>
    withdrawSupersededFixStatuses({
      repo,
      defaultBranch,
      tipSha,
      checkNames,
      currentFixPr,
      isSyncBranch: (headRefName) => isMilestoneSyncBranch(headRefName),
      fleetLogins: scanAuthors,
      ghCommandFn,
      logger,
    });
  if (fix !== null) {
    const outcome = await postRedDefaultBranchStatusComment({
      repo,
      defaultBranch,
      tipSha,
      checkNames,
      heldPrNumbers,
      allHeldAreSync,
      prNumber: fix.number,
      pending: fix.pending,
      fleetLogins: scanAuthors,
      ghCommandFn,
      logger,
    });
    // Only an unreadable comment list falls through to the worker repair PR.
    if (outcome !== "read-failed") {
      await withdrawOthers(fix.number);
      return { adoptedFixPr: fix.number, repair: null, checkNames };
    }
  }

  const repair = await ensureRedDefaultBranchRepairPr({
    repo,
    defaultBranch,
    tipSha,
    checkNames,
    heldPrNumbers,
    allHeldAreSync,
    prs,
    ghCommandFn,
    logger,
  });
  await withdrawOthers(repair?.number ?? null);
  return { adoptedFixPr: null, repair, checkNames };
}

/**
 * Whether the repair PR still carries no fix for the held failure, so handing
 * it the held PR's failing check run is the only way the fix gets written
 * (Issue #5437).
 *
 * The repair PR starts as an empty commit on the tip, which changes no file.
 * Once the CI-fix agent pushes a fix, the repair branch changes files against
 * the default branch, and its green or still-running CI is the fix waiting to
 * merge, not a missed reproduction. Handing the old failure over again would
 * spend the retry budget on a fixed branch and then report the default branch
 * for a human. A held check still running on the repair head is left to
 * finish first. An unreadable compare or check-run read hands nothing over.
 */
async function repairStillAwaitsFix(input: {
  repo: string;
  defaultBranch: string;
  repair: RedDefaultBranchRepair;
  tipRedNames: readonly string[];
  ghCommandFn: (args: string[]) => Promise<string>;
  logger: Logger;
}): Promise<boolean> {
  const { repo, defaultBranch, repair, ghCommandFn, logger } = input;
  const at = `${repo}#${repair.number}`;
  try {
    const changed = Number(
      (await ghCommandFn([
        "api",
        `repos/${repo}/compare/${defaultBranch}...${repair.headRefName}`,
        "--jq",
        ".files | length",
      ])).trim(),
    );
    if (!Number.isInteger(changed)) {
      throw new Error("the compare read did not return a file count");
    }
    if (changed > 0) {
      logger.info(
        `Red default branch: repair PR ${at} already changes ${changed} file(s) against ${defaultBranch}, so the held failure is not handed to it again; it waits for its CI and merge (Issue #5437)`,
      );
      return false;
    }
    const pending = parseJsonArrayPages(
      await ghCommandFn([
        "api",
        `repos/${repo}/commits/${repair.headRefName}/check-runs?per_page=100`,
        "--paginate",
        "--jq",
        '.check_runs | [.[] | select(.status != "completed") | .name]',
      ]),
    );
    const running = input.tipRedNames.filter((name) => pending.includes(name));
    if (running.length > 0) {
      logger.info(
        `Red default branch: repair PR ${at} is still running ${
          running.join(", ")
        }, so the held failure is not handed to it this scan (Issue #5437)`,
      );
      return false;
    }
    return true;
  } catch (error) {
    logger.warn(
      `Red default branch: could not read whether repair PR ${at} carries a fix (${
        errorText(error)
      }); the held failure is not handed to it this scan (Issue #5437)`,
    );
    return false;
  }
}

/**
 * Hand the held failure to the CI-fix agent on the repair branch when the
 * repair PR does not reproduce it (Issue #5437).
 *
 * The repair PR starts as an empty commit on the red tip. A check that scans
 * only a pull request's own commits, such as gitleaks over
 * `base.sha..head.sha`, passes on it even though the default branch is red,
 * so its own check runs never put the failure in front of the CI-fix agent.
 * When the adopted repair PR has no failure of its own on a held check, the
 * lowest-numbered held PR's failing check run (its id, name and annotations)
 * is handed over as a failure of the repair PR, so the agent fixes the default
 * branch on the repair branch. A PR opened this scan is left to its own CI
 * first, and so is a repair PR that already carries a fix or whose held
 * checks are still running ({@link repairStillAwaitsFix}). Once that check
 * run's retry budget is spent the hand-over stops and the repair PR is
 * reported for a human, never left as a silent green PR.
 */
async function handHeldFailureToRepairPr(input: {
  repo: string;
  defaultBranch: string;
  repair: RedDefaultBranchRepair;
  held: readonly HeldPr[];
  tipRedNames: readonly string[];
  repairFailures: FailedCiCheck[];
  stateDir: string;
  maxRetries: number;
  ghCommandFn: (args: string[]) => Promise<string>;
  logger: Logger;
}): Promise<void> {
  const { repo, defaultBranch, repair, repairFailures, logger } = input;
  const tipRed = new Set(input.tipRedNames);
  const reproduced = repairFailures.some((failure) =>
    failure.repo === repo && failure.prNumber === repair.number &&
    tipRed.has(failure.checkName)
  );
  if (reproduced) return;
  if (!(await repairStillAwaitsFix(input))) return;
  const source = [...input.held]
    .sort((a, b) => a.prNumber - b.prNumber)
    .flatMap((entry) =>
      entry.checks
        .filter((check) => tipRed.has(check.name))
        .map((check) => ({ prNumber: entry.prNumber, check }))
    )[0];
  if (source === undefined) return;
  const { check } = source;
  const checkId = check.checkSuiteId === undefined
    ? String(check.id)
    : `suite-${check.checkSuiteId}`;
  const retryCount = await getCiCheckRetryCount(
    input.stateDir,
    repo,
    checkId,
  );
  if (retryCount >= input.maxRetries) {
    logger.warn(
      `Red default branch: repair PR ${repo}#${repair.number} does not reproduce ${check.name} (it may scan only the PR's own commits), and the hand-over of ${repo}#${source.prNumber}'s failing check run ${checkId} has spent its ${input.maxRetries} attempts; ${defaultBranch} needs a human to repair it (Issue #5437)`,
    );
    logger.skipReason(
      "red-default-branch-repair-needs-human",
      `${repo}#${repair.number}: ${check.name} is red on ${defaultBranch} but not on the repair PR, and the hand-over is spent (Issue #5437)`,
    );
    return;
  }
  const annotationsJson = check.annotations
    ? JSON.stringify(check.annotations)
    : await fetchCheckAnnotations(repo, check.id, input.ghCommandFn);
  logger.info(
    `Red default branch: repair PR ${repo}#${repair.number} does not reproduce ${check.name}, so ${repo}#${source.prNumber}'s failing check run ${checkId} is handed to the CI-fix agent on ${repair.headRefName} (Issue #5437)`,
  );
  repairFailures.push({
    repo,
    prNumber: repair.number,
    branchName: repair.headRefName,
    checkId,
    checkName: check.name,
    encodedAnnotations: encodeBase64(annotationsJson),
    baseRef: defaultBranch,
    siblingFailedCheckNames: [...input.tipRedNames],
  });
}

/**
 * Scan open PRs for failed CI checks (excluding genuine spelling failures
 * — see {@link findFailedPrChecks} and `resolveCheckFixRoute`).
 *
 * Prioritises failures on PRs targeting the default branch.
 * Respects retry limits — checks that exceeded max retries are skipped.
 *
 * Aggregator checks are dropped (Issue #1878): a job whose `needs:` —
 * read from the host's existing clone — includes another job that is
 * also red on the same head is downstream of that failure, not a
 * failure of its own. Without a clone nothing is filtered.
 *
 * Deferred checks are skipped (Issue #1881): a check the fleet has parked
 * on an issue through a `vibe-ci-fix-deferred` marker (#1880) is left
 * alone while that issue is open — nothing on the branch can fix it, on
 * this host or any other. The moment the issue closes the check is
 * returned as usual. Any failure to read the record leaves the check
 * *undeferred* and reported, never silently skipped.
 *
 * Inherited default-branch failures are held (Issue #5437): a
 * `sync/milestone-*` PR whose head is on the default branch, or whose failing
 * check is also red on the default branch's tip, is not handed to the CI-fix
 * agent. A PR into the default branch that is not a sync PR is held too when
 * its failing check is red on the tip and on the PR's merge base with the
 * default branch, so a check the PR's own base lacks is never inherited. Its
 * inherited checks are held for one
 * repair PR against the default branch, which is returned ahead of every other
 * default-branch failure. A held sync PR whose head is behind the tip is
 * fast-forwarded to it. A sync PR whose head is diverged from the tip is stale:
 * its failures are logged as `stale-sync-head` and never handed over. While the
 * tip is red on them it is held for the repair PR, and once the tip is green on
 * them the default branch is merged into the sync branch. A sync PR whose ancestry cannot be decided gets no CI-fix
 * target this scan. Before a repair PR is opened, an open human (not fleet or
 * bot) fix PR whose title or branch names a held check, or which references a
 * held PR, and that is green on every held check, or whose CI is still running
 * with no held check failed (Issue #5437), is adopted: the status is commented
 * on it.
 *
 * @param options - CI check scan options
 * @returns Result containing the highest priority failed check, or null
 */
export async function findFailedCiChecks(
  options: CiCheckScanOptions,
): Promise<Result<FailedCiCheck | null>> {
  const {
    githubUser,
    repos,
    logger,
    isRepoAllowed,
    ghCommandFn,
    shuffleRepos,
    maxRetries = 3,
    // Issue #966: the work directory is a parameter; `WORK_DIR` remains
    // only as its default, inside `resolveCiCheckStateDir`.
    workDir,
    // Issue #552: absolute, inside the writable work directory — the old
    // relative default resolved against a read-only cwd in container mode.
    stateDir = resolveCiCheckStateDir(workDir),
    getDefaultBranch,
    prAuthors,
    allowedAuthors,
  } = options;

  const scanAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
  });
  const orderedRepos = shuffleRepos ? shuffleRepos([...repos]) : [...repos];
  // Issue #5437: the repair PR for a red default branch is ahead of all else.
  const repairFailures: FailedCiCheck[] = [];
  const defaultBranchFailures: FailedCiCheck[] = [];
  const otherFailures: FailedCiCheck[] = [];
  // Issue #4424: each repo's base is asked whether it is queued once per scan.
  const queuedBases = new Map<string, boolean | null>();
  const queueStateOf = async (
    repo: string,
    baseRef: string,
  ): Promise<boolean | null> => {
    const key = `${repo}#${baseRef}`;
    if (!queuedBases.has(key)) {
      queuedBases.set(
        key,
        await resolveBaseMergeQueued(repo, baseRef, ghCommandFn),
      );
    }
    return queuedBases.get(key) ?? null;
  };

  for (const repo of orderedRepos) {
    if (!isRepoAllowed(repo)) continue;

    let defaultBranch = "main"; // allow-hardcoded-branch — fallback after dynamic detection
    if (getDefaultBranch) {
      try {
        defaultBranch = await getDefaultBranch(repo);
      } catch {
        // Fall back to "main"
      }
    }

    // Issue #5437: the default branch's tip and its red checks, read at most
    // once each for this repo, and the PRs held for one repair against it.
    const defaultBranchState = createDefaultBranchState(
      repo,
      defaultBranch,
      ghCommandFn,
      logger,
    );
    const held: HeldPr[] = [];
    // Issue #5437: the checks red on each merge base, read once per sha.
    const redOnMergeBase = new Map<string, Promise<Result<Set<string>>>>();

    // A draft is work in progress (owner, 2026-10-23): its checks are not
    // run, and its required `gate` fails on purpose. Those by-design failures
    // are dropped per PR below (Issues #4152, #4951); a job that ran and
    // failed on a draft is still a real failure.
    const prs = await listActionablePrs(
      repo,
      scanAuthors,
      // headRefOid pins a human-gate park to the head it was confirmed on.
      "number,headRefName,headRefOid,baseRefName,body,createdAt,reviewDecision,isDraft",
      options,
    );

    // Batch all check-run lookups for this repo into a single GraphQL
    // call (Issue #1806), with REST fallback handled internally. Reads
    // both `failure` and `cancelled` (Issue #2914) so a PR whose only
    // red checks are cancelled is not invisible to this scan.
    const getRedChecks = await buildFailedCheckRunsLookup(
      repo,
      prs,
      ghCommandFn,
      RED_CHECK_CONCLUSIONS,
      workDir
        ? (prNumber, rollup) => {
          const pr = prs.find((entry) => entry.number === prNumber)!;
          const observedAt = lifecycleListingObservedAt.get(pr);
          if (observedAt === null) return Promise.resolve();
          // Known markerless bodies (including dependency bots) need no read.
          if (typeof pr.body === "string" && !assignmentIdFromBody(pr.body)) {
            return Promise.resolve();
          }
          // Refresh incomplete listings and heads changed since the list read.
          const snapshot =
            typeof pr.body === "string" && pr.createdAt && pr.headRefOid &&
              typeof pr.reviewDecision === "string" &&
              pr.headRefOid === rollup.headSha
              ? {
                body: pr.body,
                createdAt: pr.createdAt,
                headRefOid: pr.headRefOid,
                headRefName: pr.headRefName,
                reviewDecision: pr.reviewDecision,
                state: "OPEN",
                closedAt: null,
                mergedAt: null,
              }
              : undefined;
          return recordLifecyclePrFromGithub(
            { workDir, repo, prNumber, rollup, snapshot, observedAt },
            ghCommandFn,
            logger,
          );
        }
        : undefined,
      true,
    );

    // Issue #1878: the `needs:` topology from the host's existing clone,
    // read once per repo. `null` when there is no clone to read.
    const jobNeeds = prs.length > 0
      ? await readJobNeedsFromClone(workDir, repo, logger)
      : null;

    for (const pr of prs) {
      const {
        number: prNumber,
        headRefName: branchName,
        baseRefName: baseRef,
      } = pr;

      const lookedUpRedChecks = await getRedChecks(pr);
      const afterDraftStage = pr.isDraft === true
        ? await dropDraftByDesignFailures(
          lookedUpRedChecks,
          jobNeeds,
          async () =>
            new Set(
              (await fetchFailedCheckRuns(
                repo,
                pr.headRefOid ?? branchName,
                ghCommandFn,
                ["skipped"],
              )).map((check) => check.name),
            ),
        )
        : lookedUpRedChecks;
      if (afterDraftStage.length < lookedUpRedChecks.length) {
        logger.skipReason(
          "draft-by-design-ci",
          `${repo}#${prNumber}: a draft's failing ${
            lookedUpRedChecks.filter((c) => !afterDraftStage.includes(c))
              .map((c) => c.name).join(", ")
          } cannot pass while its jobs are skipped; no CI-fix agent (Issue #4951)`,
        );
      }
      // Issue #5966: judge each failure by its own run, on any PR.
      const redChecks = await dropSkippedRunFailures(
        afterDraftStage,
        jobNeeds,
        (check) => readRunJobsOfCheck(repo, check.id, ghCommandFn),
      );
      if (redChecks.length < afterDraftStage.length) {
        logger.skipReason(
          "draft-state-run-ci",
          `${repo}#${prNumber}: failing ${
            afterDraftStage.filter((c) => !redChecks.includes(c))
              .map((c) => c.name).join(", ")
          } came from a run that skipped every job it needs (a draft-state run); a re-run replays the draft event and cannot pass, so no CI-fix agent and no re-run (Issue #5966)`,
        );
      }

      // Issue #2914: a cancelled check, or a failure whose Actions job
      // never started (zero steps), is infrastructure, not code — it is
      // re-run directly and never handed to the CI-fix agent.
      const classified = await classifyRedChecks({
        repo,
        checks: redChecks,
        ghCommandFn,
        logger,
        // Issue #2914 follow-up: lets an `if: always()` aggregator whose
        // redness is explained only by an infrastructure job be treated
        // as infrastructure too, instead of stranding both.
        jobNeeds,
      });
      const failedChecks = classified.code;
      // All red names, including infrastructure ones — so an aggregator
      // red only because a needed job was cancelled is still dropped,
      // and `siblingFailedCheckNames` carries the full picture.
      const failedCheckNames = redChecks.map((check) => check.name);

      // Issue #4424: a merge-queue removal at this head is a red check too.
      // It is read here and handled after the real checks, never classified.
      const queueRemoval = await readScanQueueRemoval({
        repo,
        prNumber,
        baseRef,
        headSha: pr.headRefOid,
        ghCommandFn,
        logger,
        baseIsQueued: (base) => queueStateOf(repo, base),
      });

      if (classified.infrastructure.length > 0) {
        logger.skipReason(
          "ci-cancelled",
          `${repo}#${prNumber}: ${
            classified.infrastructure.map((c) => `${c.name} (${c.reason})`)
              .join(", ")
          } — infrastructure, not code; no CI-fix agent (Issue #2914)`,
        );
      }

      // Issue #1878: an aggregator such as `CI Required Checks` is red
      // only because a job it needs is red. Diagnosing it earns a failure
      // signature and a stock comment for a job that ran none of the
      // repo's code, so it is dropped while its needed job is still here
      // to be fixed. Logged once per PR, listing every name dropped.
      const aggregators = jobNeeds === null ? new Set<string>() : new Set(
        failedCheckNames.filter((name) =>
          isDownstreamOfRedJob(name, failedCheckNames, jobNeeds)
        ),
      );
      if (aggregators.size > 0) {
        logger.skipReason(
          "aggregator-check",
          `${repo}#${prNumber}: ${
            [...aggregators].join(", ")
          } needs a job that is also failing on this head (Issue #1878)`,
        );
      }

      // Issue #1881: the checks a fleet-authored deferral marker has parked
      // on an issue that is still open. Issue #2744: the same read carries
      // the human gates the CI-fix lane parked (#2727). Issue #2919: the
      // same read also carries the fleet-wide infra-rerun markers an
      // infrastructure check's once-per-head bound now binds on, so it is
      // read whenever an infrastructure check is in play, not only when a
      // non-aggregator code failure is left to decide. Either way a green
      // or aggregator-only PR with no infrastructure check costs no comment
      // fetch. Every degraded read is logged inside and leaves the check
      // unparked — the scan never goes quiet on an error.
      const needsParkedRead = classified.infrastructure.length > 0 ||
        failedChecks.some((check) => !aggregators.has(check.name)) ||
        queueRemoval !== null;
      const parked = needsParkedRead
        ? await findParkedChecks({
          repo,
          prNumber,
          ghCommandFn,
          fleetLogins: scanAuthors,
          logger,
        })
        : undefined;

      if (classified.infrastructure.length > 0 && parked !== undefined) {
        await rerunInfrastructureChecks({
          repo,
          prNumber,
          headSha: pr.headRefOid,
          infrastructure: classified.infrastructure,
          codeRunIds: classified.codeRunIds,
          fleetMarkers: parked.markers,
          branchName,
          ghCommandFn,
          logger,
        });
      }
      const deferrals = parked?.deferrals ?? [];
      const deferredNames = new Set(deferrals.map((d) => d.checkName));
      if (deferrals.length > 0) {
        logger.skipReason(
          "ci-fix-deferred",
          `${repo}#${prNumber}: ${
            deferrals.map((d) => `${d.checkName} (depends on ${d.dependsOn})`)
              .join(", ")
          } deferred until the named issue closes (Issue #1881)`,
        );
      }
      // A gate only a human can approve is not a fix target: skipped at
      // info, before the retry cap, so it never reads as a stuck fix. Only
      // a marker naming this head parks it (PR #2762): a new head gets one
      // processor pass that re-reads the log, so a gate that cleared and a
      // later ordinary failure of the same check is fixed, not parked.
      const gatedNames = new Set(
        parked === undefined ? [] : failedChecks
          .filter((check) =>
            !aggregators.has(check.name) && !deferredNames.has(check.name) &&
            isHumanGateParkedAt(parked.markers, check.name, pr.headRefOid)
          )
          .map((check) => check.name),
      );
      if (gatedNames.size > 0) {
        logger.skipReason(
          "ci-human-gate",
          `${repo}#${prNumber}: ${
            [...gatedNames].join(", ")
          } parked for a human to approve (Issue #2744)`,
        );
      }

      // Issue #5437: a PR's failure that the default branch also has is held
      // for one repair against the default branch, never handed to the CI-fix
      // agent. A sync PR is judged by its head's ancestry; any other PR into
      // the default branch is judged by the checks red on the tip. Judged once
      // per PR, and only when it has a failure that would otherwise be pushed.
      const inherited = new Set<string>();
      const isSyncPr = isMilestoneSyncBranch(branchName);
      const candidateNames = failedChecks
        .map((check) => check.name)
        .filter((name) =>
          !aggregators.has(name) && !deferredNames.has(name) &&
          !gatedNames.has(name)
        );
      if (
        queueRemoval !== null && !deferredNames.has(MERGE_QUEUE_CHECK_NAME)
      ) {
        candidateNames.push(MERGE_QUEUE_CHECK_NAME);
      }
      if (isSyncPr) {
        if (candidateNames.length > 0) {
          const headSha = pr.headRefOid ?? "";
          const ancestry = await commitAncestryOnDefault(
            repo,
            headSha,
            defaultBranch,
            ghCommandFn,
          );
          if (ancestry.status === "unknown") {
            logger.warn(
              `${repo}#${prNumber}: cannot tell whether the sync head is on ${defaultBranch}: ${
                ancestry.cause ?? "no cause given"
              }; this sync PR gets no CI-fix target until the next scan (Issue #5437)`,
            );
            continue;
          }
          if (ancestry.status === "diverged") {
            // Issue #5437: the head lacks commits the default branch has since
            // gained, so its failures are stale. They are never handed to the
            // CI-fix agent: the milestone sync lane re-merges the default
            // branch on its next cycle. They are held for the repair PR only
            // when the tip is red on them.
            logger.skipReason(
              "stale-sync-head",
              `${repo}#${prNumber}: ${
                candidateNames.join(", ")
              } fail on a sync head that lacks commits ${defaultBranch} has since gained, so they are stale; the milestone sync lane re-merges ${defaultBranch} on its next cycle, no CI-fix target (Issue #5437)`,
            );
            // Issue #5437: the stale head is also refreshed now, but only once
            // the tip is green on this PR's checks, so the merge picks up a
            // repair that has landed rather than re-merging a red default.
            const tipRed = await defaultBranchState.redTipCheckNames();
            if (tipRed === null) {
              logger.warn(
                `${repo}#${prNumber}: cannot read the checks red on ${defaultBranch}, so the stale sync head is not refreshed this scan (Issue #5437)`,
              );
            } else {
              const redOnTip = candidateNames.filter((name) =>
                tipRed.has(name)
              );
              if (redOnTip.length > 0) {
                // Issue #5437: a red tip is still held, so one repair PR is
                // prompted and the status lists this PR. It gets no CI-fix
                // target, as the head is stale.
                logger.info(
                  `${repo}#${prNumber}: ${defaultBranch} is red on ${
                    redOnTip.join(", ")
                  }, so the stale sync head is not refreshed until ${defaultBranch} is green (Issue #5437)`,
                );
                held.push({
                  prNumber,
                  checkNames: redOnTip,
                  isSync: true,
                  checks: failedChecks.filter((check) =>
                    redOnTip.includes(check.name)
                  ),
                });
              } else {
                await mergeDefaultBranchIntoSyncBranch(
                  repo,
                  branchName,
                  prNumber,
                  defaultBranch,
                  ghCommandFn,
                  logger,
                );
              }
            }
            continue;
          }
          if (ancestry.status === "on-default") {
            // The head is the default branch's own commit, so every failure
            // on it is the default branch's.
            for (const name of candidateNames) inherited.add(name);
            const tipSha = await defaultBranchState.tipSha();
            if (tipSha !== null && tipSha !== headSha) {
              await fastForwardHeldSyncBranch(
                repo,
                branchName,
                prNumber,
                tipSha,
                ghCommandFn,
                logger,
              );
            }
          } else {
            // The head contains the default tip (a fresh merge of it): a
            // failure is inherited only when the tip is red on the same check.
            const redTip = await defaultBranchState.redTipCheckNames();
            if (redTip === null) {
              logger.warn(
                `${repo}#${prNumber}: cannot read the checks red on ${defaultBranch}, so this sync PR gets no CI-fix target until the next scan (Issue #5437)`,
              );
              continue;
            }
            for (const name of candidateNames) {
              if (redTip.has(name)) inherited.add(name);
            }
          }
        }
      } else if (
        baseRef === defaultBranch && candidateNames.length > 0 &&
        !isRedDefaultBranchRepairPr(pr, defaultBranch)
      ) {
        // Issue #5437: a PR into the default branch, not a sync PR, is held for
        // a check only when the tip AND the PR's merge base with the default
        // branch are both red on it. A PR cut from a green commit that breaks
        // the check itself is not held. The tip is read only for such a PR,
        // and the merge base only for a check the tip already has red.
        const redTip = await defaultBranchState.redTipCheckNames();
        if (redTip === null) {
          logger.warn(
            `${repo}#${prNumber}: cannot read the checks red on ${defaultBranch}, so this PR gets its ordinary CI-fix target this scan (Issue #5437)`,
          );
        } else {
          const onTip = candidateNames.filter((name) => redTip.has(name));
          if (onTip.length > 0) {
            const redBase = await readMergeBaseRedChecks({
              repo,
              prNumber,
              defaultBranch,
              headSha: pr.headRefOid ?? "",
              redOnBase: redOnMergeBase,
              ghCommandFn,
              logger,
            });
            if (redBase !== null) {
              for (const name of onTip) {
                if (redBase.has(name)) inherited.add(name);
              }
            }
          }
        }
      }
      if (inherited.size > 0) {
        const names = [...inherited];
        held.push({
          prNumber,
          checkNames: names,
          isSync: isSyncPr,
          checks: failedChecks.filter((check) => inherited.has(check.name)),
        });
        logger.skipReason(
          "inherited-red-default-branch",
          `${repo}#${prNumber}: ${
            names.join(", ")
          } also fail on ${defaultBranch} — held for one repair against ${defaultBranch} (Issue #5437)`,
        );
      }

      for (const check of failedChecks) {
        if (aggregators.has(check.name)) continue;
        if (deferredNames.has(check.name)) continue;
        if (gatedNames.has(check.name)) continue;
        if (inherited.has(check.name)) continue;

        // A suite has no job id to replace on rerun. Preserve its identity all
        // the way through the string-based worker handoff (Issue #4347).
        const checkId = check.checkSuiteId === undefined
          ? String(check.id)
          : `suite-${check.checkSuiteId}`;
        // Skip genuine spelling failures — handled by findFailedPrChecks.
        // The decision reads the failed *step*, so a non-spelling step
        // inside a spelling-named job stays on this route (Issue #1579).
        const routing = await resolveCheckFixRoute({
          repo,
          checkId,
          checkName: check.name,
          ghCommandFn,
          logger,
        });
        if (routing.route === "spelling") continue;

        // Check retry count
        const retryCount = await getCiCheckRetryCount(
          stateDir,
          repo,
          checkId,
        );
        // Startup suites retain their id across reruns, so a job-local cap
        // would strand them. The processor's fleet-wide attempt cap still
        // bounds repair and abandons/restarts the PR when it is spent.
        if (retryCount >= maxRetries && check.checkSuiteId === undefined) {
          // Issue #4304: attempt to re-run a spent check instead of leaving it
          // for a person. Issue #4497 remembers GitHub's permanent refusal.
          const rerunResult = await rerunFailedJobsOfCheck({
            repo,
            prNumber,
            checkId,
            fleetMarkers: parked?.markers ?? {
              attempts: new Map(),
              unverifiedBaseHolds: new Map(),
              deferrals: new Map(),
              humanGates: new Map(),
              infraReruns: new Map(),
              rerunRefusals: new Map(),
              rerunFallbacks: new Map(),
              fleetResolved: false,
              ignoredOutsideFleet: 0,
            },
            ghCommandFn,
            logger,
          });
          // A run already recorded as refused is skipped at info level (the
          // rerun helper logs it), so a permanent refusal is not re-warned on
          // every scan (Issue #4497).
          if (rerunResult.outcome !== "already-refused") {
            logger.warn("CI check exceeded max retries — attempted a re-run", {
              repo,
              prNumber,
              checkName: check.name,
              retries: retryCount,
              maxRetries,
              outcome: rerunResult.outcome,
            });
          }
          if (
            parked !== undefined &&
            (rerunResult.outcome === "permanent-refusal" ||
              rerunResult.outcome === "already-refused")
          ) {
            await requestFreshCiAfterRerunRefusal({
              repo,
              prNumber,
              branchName,
              headSha: pr.headRefOid,
              fleetMarkers: parked.markers,
              ghCommandFn,
              logger,
            });
          }
          continue;
        }

        logger.info("Found failed CI check", {
          repo,
          prNumber,
          checkName: check.name,
          checkId: check.id,
        });

        const annotationsJson = check.annotations
          ? JSON.stringify(check.annotations)
          : await fetchCheckAnnotations(repo, check.id, ghCommandFn);
        const encodedAnnotations = encodeBase64(annotationsJson);

        const failedCheck: FailedCiCheck = {
          repo,
          prNumber,
          branchName,
          checkId,
          checkName: check.name,
          encodedAnnotations,
          // Issue #1880: the base branch, so the processor can verify an
          // agent's claim that the failure is pre-existing on it.
          baseRef,
          // Issue #1878: the processor repeats the aggregator decision
          // against the branch it actually checks out.
          siblingFailedCheckNames: failedCheckNames,
        };

        // Prioritise the repair PR for a red default branch (Issue #5437),
        // then failures on PRs targeting the default branch
        if (isRedDefaultBranchRepairPr(pr, defaultBranch)) {
          repairFailures.push(failedCheck);
        } else if (baseRef === defaultBranch) {
          defaultBranchFailures.push(failedCheck);
        } else {
          otherFailures.push(failedCheck);
        }
      }

      // Issue #4424: a merge-queue removal at this head is a red check. It
      // takes the same parking, retry count and default-branch priority as a
      // real check, but it is never routed, annotated or re-run through
      // GitHub: no check run exists behind its synthetic id, so the fix
      // lane's processor is told the failure in the annotation and nothing
      // is looked up or re-run under that id.
      const headSha = pr.headRefOid ?? "";
      if (queueRemoval !== null && headSha !== "") {
        const checkId = mergeQueueCheckId(headSha);
        if (
          parked !== undefined &&
          isHumanGateParkedAt(parked.markers, MERGE_QUEUE_CHECK_NAME, headSha)
        ) {
          logger.skipReason(
            "ci-human-gate",
            `${repo}#${prNumber}: ${MERGE_QUEUE_CHECK_NAME} parked for a human to approve (Issue #4424)`,
          );
        } else if (
          !deferredNames.has(MERGE_QUEUE_CHECK_NAME) &&
          !inherited.has(MERGE_QUEUE_CHECK_NAME)
        ) {
          // The per-id retry budget is deliberately not applied: no check run
          // stands behind a queue removal, so nothing is re-run and no fresh
          // id (with a fresh budget) ever follows it. Dropping it at the budget
          // would leave the PR unarmed with nothing further done. Each pass
          // leaves an attempt marker instead, and the fleet-wide auto-fix cap
          // abandons the PR and redoes its issue when the removal outlives it;
          // a new head is a new id (Issue #4424).
          logger.info("Found failed CI check", {
            repo,
            prNumber,
            checkName: MERGE_QUEUE_CHECK_NAME,
            checkId,
          });
          const failedCheck: FailedCiCheck = {
            repo,
            prNumber,
            branchName,
            checkId,
            checkName: MERGE_QUEUE_CHECK_NAME,
            encodedAnnotations: encodeBase64(JSON.stringify([
              {
                path: "",
                start_line: 0,
                message: describeQueueRemoval(queueRemoval),
              },
            ])),
            baseRef,
            siblingFailedCheckNames: failedCheckNames,
          };
          if (isRedDefaultBranchRepairPr(pr, defaultBranch)) {
            repairFailures.push(failedCheck);
          } else if (baseRef === defaultBranch) {
            defaultBranchFailures.push(failedCheck);
          } else {
            otherFailures.push(failedCheck);
          }
        }
      }
    }

    // Issue #5437: once per repo, one repair PR for the default branch when
    // any PR was held for it: a sync PR, or a PR into the default branch.
    if (held.length > 0) {
      const { adoptedFixPr, repair, checkNames: tipRedNames } =
        await repairHeldDefaultBranch({
          repo,
          defaultBranch,
          held,
          state: defaultBranchState,
          prs,
          scanAuthors,
          ghCommandFn,
          logger,
        });
      // Issue #5437: a human fix PR is green on the held checks, or still
      // running with none failed, so this repo's worker repair PR is not handed
      // to the CI-fix agent too. That
      // would write the same fix twice. Filtered after the step, because the
      // repair PR's failures were collected in the PR loop above.
      if (adoptedFixPr !== null) {
        for (const failure of repairFailures) {
          if (failure.repo !== repo) continue;
          logger.skipReason(
            "red-default-branch-fix-adopted",
            `${repo}#${failure.prNumber}: ${repo}#${adoptedFixPr} is the fix for the held checks (green, or CI still running with none failed); the repair PR waits (Issue #5437)`,
          );
        }
        const kept = repairFailures.filter((failure) => failure.repo !== repo);
        repairFailures.splice(0, repairFailures.length, ...kept);
      } else if (repair !== null && !repair.opened) {
        await handHeldFailureToRepairPr({
          repo,
          defaultBranch,
          repair,
          held,
          tipRedNames,
          repairFailures,
          stateDir,
          maxRetries,
          ghCommandFn,
          logger,
        });
      }
    }
  }

  // Return highest priority failure: the repair PR for a red default branch
  // (Issue #5437), then any other failure on the default branch, then the rest.
  if (repairFailures.length > 0) {
    return { ok: true, value: repairFailures[0] ?? null };
  }
  if (defaultBranchFailures.length > 0) {
    return { ok: true, value: defaultBranchFailures[0] ?? null };
  }
  if (otherFailures.length > 0) {
    return { ok: true, value: otherFailures[0] ?? null };
  }

  return { ok: true, value: null };
}

// ---------------------------------------------------------------------------
// ensureAutoMergeOnOpenPrs
// ---------------------------------------------------------------------------

/**
 * Enable auto-merge on open PRs that don't have it enabled.
 *
 * Respects skip_auto_merge config and needs-screenshot label.
 *
 * Merge-path precedence is deterministic, not a race (Issue #3584):
 * inside `enableAutoMerge` a base with no required checks, or one not known
 * strict that has no merge queue and is not milestone/**, takes the gated direct
 * merge first; otherwise native auto-merge is tried first, with direct merge as
 * the fallback when it is *not allowed*. Native auto-merge is idempotent, so a
 * consuming repo's own `auto-merge.yml` arming the same PR converges on
 * the identical state rather than competing with the worker.
 *
 * Every outcome is then handled loudly by {@link handleMergeAttempt}: a
 * stale branch is updated so its checks re-run, and a PR that cannot be
 * landed is logged and retried next cycle — never handed to a human
 * (Issue #4304).
 *
 * The scan lists PRs the fleet itself authored (host login + `prAuthors`
 * — Issue #4076), so a PR from outside the fleet, including a trusted
 * human's, is never merged, commented on, or escalated by this path.
 *
 * @param options - Auto-merge scan options
 * @returns Result containing scan statistics
 */
export async function ensureAutoMergeOnOpenPrs(
  options: AutoMergeOptions,
): Promise<Result<AutoMergeResult>> {
  const {
    githubUser,
    repos,
    logger,
    isRepoAllowed,
    ghCommandFn,
    getRepoConfig,
    enableAutoMergeFn,
    directMergeFn,
    needsScreenshotLabel = "needs-screenshot",
    handleMergeAttemptFn = handleMergeAttempt,
    cache,
    prAuthors,
    allowedAuthors,
  } = options;
  const closeIssueIfMergedFn = options.closeIssueIfMergedFn ??
    ((repo: string, issueNumber: number, prNumber: number) =>
      closeIssueForMergedPr(
        repo,
        issueNumber,
        prNumber,
        githubUser,
        ghCommandFn,
        logger,
        cache,
      ));

  const scanAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
  });

  let enabledCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const repo of repos) {
    if (!isRepoAllowed(repo)) continue;

    const skipAutoMerge = getRepoConfig(repo, "skip_auto_merge");
    if (skipAutoMerge === "true") {
      logger.info("Auto-merge disabled for repo", { repo });
      continue;
    }

    const prs = await listActionablePrs(
      repo,
      scanAuthors,
      "number,title,headRefName,baseRefName,autoMergeRequest",
      options,
    );

    // Issue #1808: build a per-repo label lookup from the cached
    // open-issues list once. Per-PR `gh issue view --json labels`
    // calls disappear on the warm path; closed issues (absent from
    // this map) fall back to the per-issue helper, which mirrors the
    // pre-cache behaviour.
    const issueLabelsByNumber = await buildOpenIssueLabelsMap(
      repo,
      cache,
      ghCommandFn,
    );

    for (const pr of prs) {
      const { number: prNumber, headRefName: branchName } = pr;

      // Check if auto-merge already enabled.
      //
      // Issue #1967: a `sync/milestone-*` head is the exception. GitHub
      // retargets such a PR onto the default branch when its milestone
      // branch is deleted and **carries the arming with it**, so "already
      // armed" is precisely the state the retargeted sync PR is found in.
      // Skipping it here is how it stayed open long enough to be approved.
      // It goes through to `enableAutoMergeFn`, which closes it.
      //
      // Issue #5693: so is a fleet arming on a base that needs the gated
      // merge, once disarmed.
      if (
        pr.autoMergeRequest?.mergeMethod &&
        !isMilestoneSyncBranch(branchName) &&
        !await disarmStaleArming({
          repo,
          prNumber,
          baseRefName: pr.baseRefName ?? "",
          fleetAuthors: scanAuthors,
          ghCommandFn,
          log: bindLogger(logger),
        })
      ) {
        skippedCount++;
        continue;
      }

      // Check if linked issue has needs-screenshot label
      const linkedIssue = extractIssueFromBranch(branchName);
      if (linkedIssue) {
        const hasLabel = await checkIssueHasLabel(
          repo,
          linkedIssue,
          needsScreenshotLabel,
          ghCommandFn,
          issueLabelsByNumber,
        );
        if (hasLabel) {
          logger.info(
            "Skipping auto-merge — issue has needs-screenshot label",
            {
              repo,
              prNumber,
              issue: linkedIssue,
            },
          );
          skippedCount++;
          continue;
        }
      }

      logger.info("Enabling auto-merge", { repo, prNumber, branchName });

      const outcome = await attemptMerge(
        repo,
        prNumber,
        logger,
        enableAutoMergeFn,
        directMergeFn,
        branchName,
      );

      // Issue #3584: act on the outcome loudly — a stale branch is updated
      // so its checks re-run, and a PR that cannot be landed is logged and
      // retried next cycle (Issue #4304). Nothing is swallowed.
      const handling = await handleMergeAttemptFn({
        repo,
        prNumber,
        outcome,
        logger,
        ghFn: ghCommandFn,
        counterDir: options.baseRefreshCounterDir,
      });

      if (handling.disposition === "landed") {
        enabledCount++;
      } else if (handling.disposition === "retry") {
        failedCount++;
      } else {
        skippedCount++;
      }

      // Issue #2502: the PR merged in this attempt, so close its issue now
      // rather than leave it for a later sweep. The branch names the issue
      // for every worker-authored PR; the title is the fallback for the rest.
      if (outcome.kind === "landed" && outcome.merged) {
        const issueNumber = resolveMergedPrIssue(branchName, pr.title);
        if (issueNumber === null) {
          logger.info(
            "Merged PR names no issue in its branch or title — nothing to close (Issue #2502)",
            { repo, prNumber, branchName },
          );
        } else {
          await closeIssueIfMergedFn(repo, issueNumber, prNumber);
        }
      }
    }
  }

  logger.info("Auto-merge scan complete", {
    enabledCount,
    skippedCount,
    failedCount,
  });

  return {
    ok: true,
    value: { enabledCount, skippedCount, failedCount },
  };
}

/**
 * The issue a merged PR resolves: the branch name first (every
 * worker-authored branch carries it), then the PR title's trailing
 * `(Issue #N)` / `(#N)` (Issue #2502).
 */
function resolveMergedPrIssue(
  branchName: string,
  title: string | undefined,
): number | null {
  const fromBranch = issueNumberFromBranch(branchName);
  if (fromBranch !== null) return fromBranch;
  if (!title) return null;
  const fromTitle = extractIssueNumberFromPrTitle(title);
  return fromTitle.ok ? fromTitle.value : null;
}

/**
 * Close the issue a PR the sweep just merged resolves (Issue #2502).
 *
 * Delegates to {@link ensureIssueClosedIfPrMerged}, which re-reads the PR,
 * confirms the merge landed, closes with a comment, unassigns the worker and
 * posts the milestone progress note. Best-effort: a failure here is logged,
 * never thrown — the merged-PR close-out sweep remains the backstop.
 */
async function closeIssueForMergedPr(
  repo: string,
  issueNumber: number,
  prNumber: number,
  githubUser: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  logger: Logger,
  cache?: IssueCache,
): Promise<void> {
  const result = await ensureIssueClosedIfPrMerged(
    repo,
    issueNumber,
    prNumber,
    githubUser,
    { ghCommandFn, logger, ...(cache ? { cache } : {}) },
  );
  if (!result.ok) {
    logger.warn(
      "Could not close the issue after merging its PR — the merged-PR sweep will retry (Issue #2502)",
      { repo, issueNumber, prNumber, error: result.error.message },
    );
    return;
  }
  logger.info(
    result.value.closed
      ? "Closed the issue in the pass that merged its PR (Issue #2502)"
      : "Issue left open after its PR merged (Issue #2502)",
    { repo, issueNumber, prNumber, reason: result.value.reason },
  );
}

/**
 * Try to arrange for a PR to merge, and report what happened (Issue #3584).
 *
 * Precedence, inside `enableAutoMerge`: a base with no required checks, or one
 * not known strict that has no merge queue and is not milestone/**, takes the
 * gated direct merge first; otherwise native auto-merge,
 * with direct merge only when it is refused because the target branch is
 * unprotected or auto-merge is switched off (Issue #4304). Any other
 * result — including a thrown gh error — is a merge error, so the caller
 * retries it instead of counting a silent success.
 */
async function attemptMerge(
  repo: string,
  prNumber: number,
  logger: Logger,
  enableAutoMergeFn: AutoMergeOptions["enableAutoMergeFn"],
  directMergeFn: AutoMergeOptions["directMergeFn"],
  headRefName?: string,
): Promise<MergeAttemptOutcome> {
  try {
    const result = await enableAutoMergeFn(repo, prNumber, headRefName);

    // "skipped" means auto-merge is deliberately disabled for this repo —
    // a configured choice, not a fault.
    if (result.result === "enabled" || result.result === "skipped") {
      return { kind: "landed" };
    }

    // Issue #3909: a milestone summary PR whose milestone still has open
    // children is deliberately left open — the gate has already logged and
    // commented, so this is a deferral, never an escalation.
    if (result.result === "blocked_open_children") {
      return { kind: "milestone_children_open" };
    }

    // Issue #3014: a milestone summary PR whose members declare a dependency
    // that has not merged yet is deliberately left open — the gate has
    // already logged and commented, so this is a deferral, never an
    // escalation.
    if (result.result === "blocked_pending_dependencies") {
      return { kind: "milestone_dependencies_pending" };
    }

    // Issue #1779: a child whose milestone base is behind the default branch
    // and has no required checks to hold the merge is left as it is — the
    // arming chokepoint has already posted the sync reason, and the
    // every-cycle milestone sync clears the rest. A deferral, never an
    // escalation. (An armed behind child returns `enabled` above and lands
    // when the base's ruleset allows, which under the fleet-written
    // non-strict one can be while behind — Issue #2460.)
    if (result.deferral === "milestone-behind") {
      return { kind: "milestone_base_behind" };
    }

    // Issue #1967: the arming chokepoint closed a milestone sync PR GitHub
    // had retargeted onto the default branch. The PR is gone, so there is
    // nothing to escalate — and a base it could not compare is a hold, the
    // same shape as an unreadable milestone route.
    if (result.result === "closed_retargeted_sync") {
      return { kind: "sync_pr_retired" };
    }
    if (
      result.deferral === "sync-base-unreadable" ||
      result.deferral === "fix-base-unreadable" ||
      result.deferral === "base-unreadable"
    ) {
      return { kind: "milestone_route_unreadable" };
    }

    // Issue #2502: the arming chokepoint merged the PR itself — its
    // SHA-pinned direct merge onto an unprotected base (Issue #4375). That is
    // a landing, and until now it fell through to `merge_error`, so a PR that
    // had just merged was escalated as one that could not be.
    if (result.result === "merged_directly") {
      return { kind: "landed", merged: true };
    }

    // Issue #4304: a repository with auto-merge switched off takes the same
    // gated direct merge as an unprotected base — it lands once it is
    // approved and green, and nobody is asked to merge it by hand.
    if (
      (result.result === "not_allowed" ||
        result.result === "not_enabled_on_repo") && directMergeFn
    ) {
      // Issue #553: say WHY. GitHub's refusal was dropped here, so a PR that
      // merged directly looked like one where auto-merge had "randomly" not
      // been set. It is deterministic — GitHub refuses to arm auto-merge on a
      // PR nothing blocks — and the reason it gives is the whole diagnosis.
      logger.info(
        "Auto-merge not available — attempting direct merge fallback",
        {
          repo,
          prNumber,
          reason: result.message ?? "GitHub gave no reason",
        },
      );
      const direct = await directMergeFn(repo, prNumber);
      // The fallback only reports `landed` when it merged (Issue #2502).
      return direct.kind === "landed" ? { ...direct, merged: true } : direct;
    }

    return { kind: "merge_error", message: result.message };
  } catch (error: unknown) {
    return {
      kind: "merge_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Build a `Map<number, string[]>` of labels per open issue for a repo
 * (Issue #1808). Returns an empty map when no cache is supplied so
 * callers fall through to the per-issue helper.
 *
 * `fetchAllIssues` covers only open issues — closed issues are absent
 * from the map, and the label check returns `false` for them, which
 * matches the existing per-issue behaviour for issues that have lost
 * the label or been closed.
 */
async function buildOpenIssueLabelsMap(
  repo: string,
  cache: IssueCache | undefined,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<Map<number, string[]>> {
  const map = new Map<number, string[]>();
  if (!cache) return map;
  let issues: FilterableIssue[];
  try {
    issues = await fetchAllIssues(repo, cache, 200, ghCommandFn);
  } catch {
    return map;
  }
  for (const issue of issues) {
    map.set(issue.number, issue.labels);
  }
  return map;
}

/**
 * Resolve whether an issue is currently OPEN. Prefers the cached
 * open-state map; on a map miss falls back to the per-issue
 * `gh issue view --json state` call (Issue #1808).
 */
async function isIssueOpen(
  repo: string,
  issueNumber: string,
  openStateMap: Map<number, "OPEN"> | null,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<boolean> {
  if (openStateMap) {
    const num = Number(issueNumber);
    if (Number.isFinite(num)) {
      // Map covers all currently-open issues for this repo. Numbers
      // not in the map are already closed (or do not exist) — return
      // false without a network call.
      return openStateMap.has(num);
    }
  }
  const output = await ghCommandFn([
    "issue",
    "view",
    issueNumber,
    "--repo",
    repo,
    "--json",
    "state",
    "--jq",
    ".state",
  ]);
  return output.trim() === "OPEN";
}

/**
 * Build a `Map<number, "OPEN">` of open issues for a repo (Issue
 * #1808). Issues absent from the map are treated as already closed.
 */
async function buildOpenIssueStateMap(
  repo: string,
  cache: IssueCache | undefined,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<Map<number, "OPEN"> | null> {
  if (!cache) return null;
  let issues: FilterableIssue[];
  try {
    issues = await fetchAllIssues(repo, cache, 200, ghCommandFn);
  } catch {
    return null;
  }
  const map = new Map<number, "OPEN">();
  for (const issue of issues) {
    map.set(issue.number, "OPEN");
  }
  return map;
}

/**
 * Check if an issue has a specific label.
 *
 * When `labelsByNumber` is provided and contains the issue, the
 * lookup is a local map read — no network call. Issues absent from
 * the map fall through to the per-issue `gh issue view --json labels`
 * call (the historical behaviour).
 */
async function checkIssueHasLabel(
  repo: string,
  issueNumber: string,
  labelName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  labelsByNumber?: Map<number, string[]>,
): Promise<boolean> {
  if (labelsByNumber) {
    const num = Number(issueNumber);
    const labels = labelsByNumber.get(num);
    if (labels) {
      const lowered = labelName.toLowerCase();
      return labels.some((l) => l.toLowerCase() === lowered);
    }
    // Issue not in the open-issues map — treat as no label, mirroring
    // the pre-cache behaviour for closed issues (see Issue #1808).
    if (labelsByNumber.size > 0) return false;
  }
  try {
    const output = await ghCommandFn([
      "issue",
      "view",
      issueNumber,
      "--repo",
      repo,
      "--json",
      "labels",
      "--jq",
      '[.labels[].name] | join(",")',
    ]);
    return output.toLowerCase().includes(labelName.toLowerCase());
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// closeIssuesForMergedPrs
// ---------------------------------------------------------------------------

/**
 * Close issues whose PRs have been merged (self-healing).
 *
 * Scans merged PRs, extracts issue numbers from titles, and closes
 * any that are still open.
 *
 * @param options - Close issues options
 * @returns Result containing the number of issues closed
 */
export async function closeIssuesForMergedPrs(
  options: CloseIssuesOptions,
): Promise<Result<CloseIssuesResult>> {
  const {
    githubUser,
    repos,
    logger,
    isRepoAllowed,
    ghCommandFn,
    extractIssueNumber,
    cache,
  } = options;

  let closedCount = 0;

  for (const repo of repos) {
    if (!isRepoAllowed(repo)) continue;

    const mergedPrs = await listMergedPrs(repo, githubUser, ghCommandFn);

    // Issue #1808: build a per-repo open-state map once. Issues absent
    // from the map are treated as already closed, so per-PR
    // `gh issue view --json state` calls disappear on the warm path.
    const openStateMap = await buildOpenIssueStateMap(
      repo,
      cache,
      ghCommandFn,
    );

    let mutated = false;

    for (const pr of mergedPrs) {
      const { number: prNumber, title: prTitle } = pr;
      if (!prTitle) continue;

      const issueNumber = extractIssueNumber(prTitle);
      if (!issueNumber) continue;

      // Check if issue is still open
      try {
        const isOpen = await isIssueOpen(
          repo,
          issueNumber,
          openStateMap,
          ghCommandFn,
        );

        if (isOpen) {
          // A merged PR is not a landed change (Issue #4396) — orphaned
          // work stays open, loudly, instead of closing as COMPLETED.
          const landing = await (options.verifyMergeLandedFn ??
            verifyMergeLanded)(repo, prNumber, ghCommandFn);
          if (!landing.landed) {
            // Issue #4495: warn once per verdict (shared key with
            // ensureIssueClosedIfPrMerged); an unchanged repeat is DEBUG.
            const notLandedMessage =
              `Not closing issue #${issueNumber}: PR #${prNumber} merged but did not land — ${landing.detail} (Issue #4396)`;
            const notLandedContext = {
              repo,
              issueNumber,
              prNumber,
              reason: landing.reason,
            };
            if (
              shouldWarnDecision(
                `not-landed:${repo}#${issueNumber}:pr${prNumber}`,
                landing.reason,
              )
            ) {
              logger.warn(notLandedMessage, notLandedContext);
            } else {
              logger.debug(notLandedMessage, notLandedContext);
            }
            continue;
          }
          // Issue #1770: a milestone roll-back reverted this PR, so the
          // child was reopened and re-queued while its PR stayed `merged`.
          let rollback: RollbackRecord | undefined;
          try {
            rollback = await findRollbackAfterMerge(
              repo,
              Number(issueNumber),
              pr.mergedAt,
              options.fleetAuthors ?? [],
              ghCommandFn,
            );
          } catch (err) {
            // An unreadable thread cannot prove the issue was NOT rolled
            // back. Leave it open and name the cause — the outer catch
            // would report it as an indistinguishable processing failure.
            logger.warn(
              `Not closing issue #${issueNumber}: could not read the comment ` +
                `thread: ${
                  err instanceof Error ? err.message : String(err)
                } (Issue #1770)`,
              { repo, issueNumber, prNumber },
            );
            continue;
          }
          if (rollback) {
            logger.info(
              `Not closing issue #${issueNumber}: ${
                rollbackSkipReason(rollback)
              } (Issue #1770)`,
              { repo, issueNumber, prNumber },
            );
            continue;
          }

          logger.info("Closing issue for merged PR", {
            repo,
            issueNumber,
            prNumber,
          });

          await ghCommandFn([
            "issue",
            "close",
            issueNumber,
            "--repo",
            repo,
            "--comment",
            `Closed automatically — PR #${prNumber} has been merged.`,
          ]);

          closedCount++;
          mutated = true;
        }
      } catch {
        logger.warn("Failed to process issue for merged PR", {
          repo,
          issueNumber,
          prNumber,
        });
      }
    }

    // Issue #1808: closing issues invalidates the cached open-issue
    // list so subsequent reads in the same iteration reflect the
    // closure.
    if (mutated && cache) {
      await cache.invalidate(repo, "issues_all");
    }
  }

  if (closedCount > 0) {
    logger.info("Issue closure complete", { closedCount });
  }

  return { ok: true, value: { closedCount } };
}
