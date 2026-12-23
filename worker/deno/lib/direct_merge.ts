/**
 * Direct merge module for PRs targeting unprotected branches.
 *
 * Provides a fallback merge strategy when GitHub's native auto-merge
 * cannot be enabled (e.g., milestone branches without branch protection).
 *
 * Issue #926
 */

import type { Result } from "../types.ts";
import { runGhCommand } from "./github.ts";
import { resolveBaseMergeQueued } from "./merge_queue_runtime.ts";
import {
  ACTIONS_APP_SLUG,
  fetchCheckRunsBatch,
  rollupToCheckRunsResponse,
  rollupToCombinedStatusResponse,
} from "./check_runs_batch.ts";
import { fetchPRBranchStateBatch } from "./pr_branch_state.ts";
import {
  decideMilestoneBaseMerge,
  readCompareBehindBy,
} from "./milestone_children_gate.ts";
import {
  forkSyncDowngradeWarning,
  isMergeCommitNotAllowed,
  isMilestoneSyncBranch,
  mergeMethodFlagForHead,
} from "./milestone_sync_pr.ts";
import { isMilestoneFixBranch } from "./milestone_branch_names.ts";
import {
  milestoneFixMergeCommitRefusal,
  milestoneFixMergeMethod,
} from "./milestone_fix_pr.ts";
import {
  approvalCoversHead,
  type ApprovedDefaultBranchPolicy,
  fetchPrReviews,
  latestApprovedCommits,
  outstandingChangeRequests,
  type PrReview,
} from "./default_branch_approval.ts";

export type { ApprovedDefaultBranchPolicy, PrReview };

// =============================================================================
// Types
// =============================================================================

/**
 * Aggregate CI status for a PR.
 *
 * `no_checks` is distinct from `passed` (Issue #3705): a head commit with no
 * check runs *and* no commit statuses has not been verified by anything, so
 * the direct-merge path — which bypasses branch protection — must treat it as
 * unverified rather than green.
 */
export type CiStatus = "passed" | "pending" | "failed" | "no_checks";

/** Result from checkCiStatus. */
export interface CiStatusResult {
  status: CiStatus;
  /**
   * Head commit SHA the checks were read for (Issue #3946).
   *
   * The merge is pinned to this SHA via `gh pr merge --match-head-commit`, so
   * a push landing between the check read and the merge call cannot be
   * squash-merged on checks that never evaluated it. Absent only when the
   * head could not be resolved.
   */
  headSha?: string;
}

/**
 * Reason a pre-merge gate refused to merge (Issue #2582).
 *
 * - `checks_pending` — required CI checks have not finished.
 * - `checks_failed`  — at least one required CI check failed.
 * - `behind_target`  — the feature branch is behind its target, so its CI
 *   results no longer reflect the merged state.
 * - `no_checks`      — the head commit has no check runs and no commit
 *   statuses, so nothing has verified it (Issue #3705).
 * - `head_moved`     — the PR head advanced between the check read and the
 *   merge call, so GitHub refused the SHA-pinned merge (Issue #3946).
 */
export type MergeBlockedReason =
  | "checks_pending"
  | "checks_failed"
  | "behind_target"
  | "no_checks"
  | "head_moved"
  | "head_too_recent"
  /**
   * The PR targets a default branch on which the worker can read no required
   * checks (unprotected, or protection only inferred from a policy refusal)
   * and carries no approving review from outside the fleet that covers the
   * gated head commit (approved on it, or carried over from an earlier commit
   * whose PR change is unchanged) (Issues #1082, #5693), so the human review
   * the blast-radius guard (Issue #2416) demands is absent. A deliberate hold,
   * not a fault: the PR is left open and re-evaluated next scan.
   */
  | "default_branch_unapproved"
  /**
   * A direct merge, whatever its base, held because a reviewer's latest review
   * requests changes. An approval, fresh or carried over, does not outrank it.
   * A deliberate hold, not a fault: re-read next scan (Issue #5693).
   */
  | "changes_requested"
  | "milestone_rollup_merged"
  /**
   * The milestone's route to the default branch could not be *read*
   * (Issue #477) — a transient deferral, not a refusal.
   */
  | "milestone_route_unreadable"
  /**
   * The base requires a merge queue (Issue #4424). The queue, not the worker,
   * lands the PR: it tests the PR against its future head, which a direct
   * merge would bypass. A deliberate hold, not a fault.
   */
  | "merge_queue";

/**
 * A head commit younger than this is not merged (Issue #4375). After a
 * push GitHub creates check suites asynchronously; for a few seconds the
 * head can carry no check runs at all (or only the ones that raced ahead)
 * and a "green" read is not evidence — observed live when #4363 merged
 * 20 s after a maintenance force-push while `validate` was still running,
 * putting a type error onto the milestone branch.
 */
export const MIN_HEAD_AGE_SECONDS = 180;

/** A direct-merge refusal because an answer could not be read, retried next scan. */
export class MergeStateUnreadableError extends Error {}

/** Result from directMergePr. */
export interface MergeResult {
  merged: boolean;
  /**
   * When `merged` is false, the gate reason the merge was deferred. Absent
   * when the merge succeeded.
   */
  blocked?: MergeBlockedReason;
}

/** Outcome of the pre-merge backstop gate (Issue #2582). */
export interface PreMergeGateOutcome {
  /** True when CI is green and the branch is current — safe to merge. */
  allowed: boolean;
  /** When `allowed` is false, why the merge is blocked. */
  reason?: MergeBlockedReason;
  /** For `milestone_rollup_merged`: what closed the route (Issue #4396). */
  detail?: string;
  /**
   * Head commit SHA the gate evaluated its checks against (Issue #3946).
   * Required when `allowed` is true — {@link directMergePr} pins the merge to
   * it and refuses to merge without it.
   */
  headSha?: string;
  /**
   * Head branch of the PR, read by the gate anyway (Issue #1048). It decides
   * the merge method: a milestone sync must land as a merge commit so the
   * default branch becomes a genuine ancestor of the milestone branch.
   */
  headRefName?: string;
  /**
   * Whether the head branch lives in **this** repository rather than a fork
   * (Issue #1249, finding 10). Only a same-repository head makes the branch
   * name evidence of who created it, so only it may select the merge-commit
   * deviation; absent reads as "not established" and squashes.
   */
  headIsSameRepository?: boolean;
  /** Base branch of the PR; decides whether a `milestone-fix/**` head needs a merge commit (Issue #3596). */
  baseRefName?: string;
}

/** Operator overrides for the pre-merge gate (Issue #3705). */
export interface PreMergeGateOptions {
  /**
   * Explicit operator override permitting a merge when the head commit has
   * no check runs and no commit statuses. Defaults to `false` — the gate
   * fails closed, because "nothing ran" is not "everything passed".
   */
  allowNoChecks?: boolean;
  /**
   * Minimum age of the head commit before a merge is considered
   * (Issue #4375). Defaults to {@link MIN_HEAD_AGE_SECONDS}; 0 disables.
   */
  minHeadAgeSeconds?: number;
  /** Clock (epoch ms) for the head-age check — injectable for tests. */
  nowMs?: () => number;
  /**
   * Fetch the head commit's identity and age (tests). Defaults to a
   * `gh pr view --json headRefOid,commits` read; a lookup failure logs and
   * does not block on its own (CI status remains the fail-closed gate).
   */
  fetchHeadRecency?: (
    repo: string,
    prNumber: number,
    ghCommandFn: GhCommandFn,
  ) => Promise<HeadRecency | null>;
  /**
   * Milestone-base gate (Issue #4396): refuse to merge into a milestone
   * branch whose rollup PR has already merged or whose milestone is closed
   * — the branch's route to the default branch has closed and the work
   * would be orphaned. Defaults to {@link decideMilestoneBaseMerge}.
   */
  decideMilestoneBaseFn?: typeof decideMilestoneBaseMerge;
}

/** The PR head's identity and when its latest commit was made (Issue #4375). */
export interface HeadRecency {
  headSha: string;
  /** Epoch ms of the head commit's committedDate; null when unknown. */
  committedAtMs: number | null;
}

/** Default head-recency read (Issue #4375): one `gh pr view` round trip. */
export async function fetchHeadRecency(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
): Promise<HeadRecency | null> {
  try {
    const raw = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "headRefOid,commits",
      "--jq",
      "{headSha: .headRefOid, committedDate: (.commits[-1].committedDate // null)}",
    ]);
    const parsed = JSON.parse(raw) as {
      headSha?: string;
      committedDate?: string | null;
    };
    if (!parsed.headSha) return null;
    const ms = parsed.committedDate ? Date.parse(parsed.committedDate) : NaN;
    return {
      headSha: parsed.headSha,
      committedAtMs: Number.isFinite(ms) ? ms : null,
    };
  } catch {
    return null;
  }
}

/**
 * Options accepted by {@link directMergePr} — the gate's own overrides plus
 * the approved-default-branch policy (Issue #1082).
 */
export interface DirectMergeOptions extends PreMergeGateOptions {
  /**
   * Permit a default-branch target when the PR carries an approving review
   * from outside the fleet that covers the gated head commit (approved on it,
   * or carried over from an earlier commit whose PR change is unchanged;
   * Issue #5693). Absent (the default) keeps the Issue #2416
   * refusal exactly as it was for every other call site.
   */
  approvedDefaultBranch?: ApprovedDefaultBranchPolicy;
  /**
   * Set only by `enableAutoMerge` after reading the base's effective rules:
   * they require status checks (not strict, no merge queue), which GitHub
   * enforces on this non-admin merge, so a default-branch target meets the
   * Issue #2416 guard's "branch protection" condition without an outside
   * approval. The gate, `--match-head-commit` and the final base recheck still
   * apply (Issue #5693).
   */
  baseEnforcesRequiredChecks?: boolean;
  /**
   * Merge method for an ordinary head (default squash). Milestone-sync and
   * milestone-fix heads keep their own rule (Issue #5693).
   */
  mergeMethod?: "--squash" | "--merge" | "--rebase";
  /**
   * Whether the PR's base requires a merge queue (Issue #4424). Defaults to
   * {@link resolveBaseMergeQueued} through the passed gh runner. `null` is
   * "not queued", so a failed lookup proceeds as before.
   */
  isBaseMergeQueuedFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: GhCommandFn,
  ) => Promise<boolean | null>;
}

/** Injectable pre-merge gate function type (enables testing). */
export type PreMergeGateFn = (
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn,
  options?: PreMergeGateOptions,
) => Promise<Result<PreMergeGateOutcome>>;

/** GitHub check run from the API. */
export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

/** GitHub check suite on a commit (REST `commits/{sha}/check-suites` shape). */
export interface CheckSuite {
  /** The suite's id; absent when the source did not carry one. */
  id?: number;
  /** The app's slug, e.g. "github-actions"; null when the app is unknown. */
  app_slug: string | null;
  status: string;
  conclusion: string | null;
  /**
   * Check runs this suite created (`latest_check_runs_count` on REST,
   * `checkRuns.totalCount` on GraphQL). A completed suite with runs is judged
   * through the latest-run filter, so only a count of zero is a suite failure
   * (Issue #4347).
   */
  check_run_count: number;
}

/** GitHub check-runs API response shape. */
export interface CheckRunsResponse {
  total_count: number;
  check_runs: CheckRun[];
  /**
   * The head commit's check suites (REST `commits/{sha}/check-suites`). Every
   * production producer sets it — the GraphQL adapter and the REST fallback.
   * Absent means "not read", not "no suites": the suite rule in
   * {@link determineCiStatus} then has nothing to act on (Issue #4347).
   */
  check_suites?: CheckSuite[];
}

/** GitHub commit status entry. */
export interface CommitStatus {
  id: number;
  state: string;
  context: string;
  description: string;
}

/** GitHub combined status API response shape. */
export interface CombinedStatusResponse {
  state: string;
  statuses: CommitStatus[];
}

/** Injectable function type for running gh commands (enables testing). */
export type GhCommandFn = (args: string[]) => Promise<string>;

/**
 * One page of the check-runs REST read, as `--jq` prints it.
 *
 * `gh api --paginate` applies `--jq` to each page, so the payload is one
 * JSON object per line rather than a single document.
 */
const CHECK_RUNS_PAGE_JQ =
  "{total_count, check_runs: [.check_runs[] | {id, name, status, conclusion}]}";

/**
 * Merge every check-runs page from a paginated REST read (Issue #4370).
 *
 * A missing page, a page that does not parse, pages that disagree on
 * `total_count`, or a merged run count other than `total_count` throws.
 * The caller treats that as a failed lookup and does not judge CI from the
 * runs it happened to see.
 */
function mergeCheckRunPages(raw: string): CheckRunsResponse {
  const pages: CheckRunsResponse[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    pages.push(readCheckRunsPage(trimmed));
  }
  const first = pages[0];
  if (first === undefined) {
    throw new Error("check-runs lookup returned no pages");
  }
  const total = first.total_count;
  for (const page of pages) {
    if (page.total_count !== total) {
      throw new Error(
        `check-runs pages disagree on total_count (${page.total_count} vs ${total})`,
      );
    }
  }
  const check_runs = pages.flatMap((page) => page.check_runs);
  if (check_runs.length !== total) {
    throw new Error(
      `check-runs pagination incomplete: read ${check_runs.length} of ${total}`,
    );
  }
  return { total_count: total, check_runs };
}

/** Parse one check-runs page. Throws when the page cannot be trusted. */
function readCheckRunsPage(line: string): CheckRunsResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`check-runs page was not JSON: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("check-runs page was not a check-runs object");
  }
  const page = parsed as Record<string, unknown>;
  if (typeof page.total_count !== "number") {
    throw new Error("check-runs page has no numeric total_count");
  }
  if (!Array.isArray(page.check_runs)) {
    throw new Error("check-runs page has no check_runs array");
  }
  for (const run of page.check_runs) {
    if (typeof run !== "object" || run === null) {
      throw new Error("check-runs page contained a non-object run");
    }
  }
  return {
    total_count: page.total_count,
    check_runs: page.check_runs as CheckRun[],
  };
}

// =============================================================================
// checkCiStatus
// =============================================================================

/**
 * Query the GitHub API for the PR's check runs, commit statuses and check
 * suites (Issue #4347).
 *
 * Returns a Result indicating whether all checks have passed, are still
 * pending, or have failed. When the GraphQL rollup cannot be read, the REST
 * fallback requests every check run (`per_page=100`, `--paginate`). A page
 * set that cannot be completed is a lookup failure, not a green verdict.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - Pull request number
 * @param ghCommandFn - Injectable gh command runner (defaults to runGhCommand)
 * @returns Result with CiStatusResult
 */
export async function checkCiStatus(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
): Promise<Result<CiStatusResult>> {
  // Try GraphQL statusCheckRollup first (single round-trip — Issue #1806).
  // Falls back to the legacy REST pair on any GraphQL failure.
  const batch = await fetchCheckRunsBatch(repo, [prNumber], ghCommandFn);
  if (batch.ok) {
    const rollup = batch.rollups.get(prNumber);
    if (rollup) {
      const checkRuns = rollupToCheckRunsResponse(rollup);
      const combinedStatus = rollupToCombinedStatusResponse(rollup);
      const status = determineCiStatus(
        checkRuns,
        combinedStatus,
        rollup.rollupState,
      );
      return {
        ok: true,
        value: rollup.headSha
          ? { status, headSha: rollup.headSha }
          : { status },
      };
    }
  }

  // Fallback: REST check-runs, status and check-suites, keyed by head SHA.
  // Issue #4370: the unpaginated call returns 30 runs, and `total_count`
  // only says whether any exist, so a failed run past page one read as passed.
  let prJson: string;
  try {
    prJson = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "headRefOid",
    ]);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch PR #${prNumber} from ${repo}: ${message}`,
      ),
    };
  }

  let headSha: string;
  try {
    const parsed = JSON.parse(prJson) as { headRefOid: string };
    headSha = parsed.headRefOid;
    if (!headSha) {
      return { ok: false, error: new Error(`PR #${prNumber} has no head SHA`) };
    }
  } catch {
    return {
      ok: false,
      error: new Error(`Failed to parse PR data for #${prNumber}`),
    };
  }

  let checkRunsJson: string;
  let combinedStatusJson: string;
  let checkSuitesJson: string;
  try {
    checkRunsJson = await ghCommandFn([
      "api",
      `repos/${repo}/commits/${headSha}/check-runs?per_page=100`,
      "--paginate",
      "--jq",
      CHECK_RUNS_PAGE_JQ,
    ]);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch check runs for PR #${prNumber}: ${message}`,
      ),
    };
  }

  try {
    combinedStatusJson = await ghCommandFn([
      "api",
      `repos/${repo}/commits/${headSha}/status`,
    ]);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch commit status for PR #${prNumber}: ${message}`,
      ),
    };
  }

  try {
    checkSuitesJson = await ghCommandFn([
      "api",
      `repos/${repo}/commits/${headSha}/check-suites?per_page=100`,
      "--jq",
      "{check_suites: [.check_suites[] | {app_slug: .app.slug, status, conclusion, check_run_count: (.latest_check_runs_count // -1)}]}",
    ]);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch check suites for PR #${prNumber}: ${message}`,
      ),
    };
  }

  let checkRuns: CheckRunsResponse;
  try {
    checkRuns = mergeCheckRunPages(checkRunsJson);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to read every check run for PR #${prNumber}: ${message}`,
      ),
    };
  }

  let combinedStatus: CombinedStatusResponse;
  try {
    combinedStatus = JSON.parse(combinedStatusJson) as CombinedStatusResponse;
  } catch {
    return {
      ok: false,
      error: new Error(`Failed to parse CI status for PR #${prNumber}`),
    };
  }

  // A suite that created no check run is seen only here, so an unreadable
  // suite list is an error — never read as "no suites" (Issue #4347).
  let checkSuites: unknown;
  try {
    checkSuites = (JSON.parse(checkSuitesJson) as { check_suites?: unknown })
      .check_suites;
  } catch {
    checkSuites = undefined;
  }
  if (!Array.isArray(checkSuites)) {
    return {
      ok: false,
      error: new Error(`Failed to parse check suites for PR #${prNumber}`),
    };
  }
  checkRuns.check_suites = checkSuites as CheckSuite[];

  const status = determineCiStatus(checkRuns, combinedStatus);
  return { ok: true, value: { status, headSha } };
}

/**
 * Check-run and check-suite conclusions that count as passing (Issue #3945).
 *
 * This is an **allowlist**: only these conclusions let a merge through.
 * `skipped` and `neutral` are included by explicit policy — a check that
 * deliberately did not apply is not a failure. Every other completed
 * conclusion (`failure`, `cancelled`, `timed_out`, `action_required`,
 * `startup_failure`, `stale`, and any value GitHub adds in future) fails
 * closed.
 */
export const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/**
 * Whether a check suite is a completed GitHub Actions suite whose conclusion
 * is not on the passing allowlist and which created no check run (Issue
 * #4347). A workflow that fails at startup, such as one whose `uses:` action
 * the Actions policy rejects, is recorded that way. A suite that did create
 * runs is already judged through the check-run rollup, which keeps only the
 * latest run of each name, so an earlier failed or cancelled run of the same
 * workflow must not fail the commit again. Unfinished suites do not count as
 * failures; determineCiStatus checks them for pending CI separately. Suites
 * from other apps do not count. Status and conclusion are compared case-folded
 * so this agrees with the review gate's copy.
 */
export function isFailedActionsSuite(suite: CheckSuite): boolean {
  const conclusion = suite.conclusion?.toLowerCase() ?? null;
  return suite.app_slug === ACTIONS_APP_SLUG &&
    suite.status.toLowerCase() === "completed" &&
    conclusion !== null &&
    !PASSING_CONCLUSIONS.has(conclusion) &&
    suite.check_run_count === 0;
}

/** Commit-status states that count as passing (Issue #3945). */
const PASSING_STATUS_STATES = new Set(["success"]);

/** Commit-status states that mean "not finished yet" (Issue #3945). */
const PENDING_STATUS_STATES = new Set(["pending", "expected"]);

/** Severity ordering — the worst of two verdicts wins. */
const SEVERITY: Record<"passed" | "pending" | "failed", number> = {
  passed: 0,
  pending: 1,
  failed: 2,
};

/**
 * Map GitHub's aggregate `statusCheckRollup.state` onto a CI verdict.
 *
 * Allowlisted the same way as individual conclusions: only `SUCCESS` passes,
 * `PENDING`/`EXPECTED` are still running, and everything else — `FAILURE`,
 * `ERROR`, or a future enum value — fails closed.
 */
function rollupStateToCiStatus(
  state: string,
): "passed" | "pending" | "failed" {
  const normalised = state.trim().toLowerCase();
  if (PASSING_STATUS_STATES.has(normalised)) return "passed";
  if (PENDING_STATUS_STATES.has(normalised)) return "pending";
  return "failed";
}

/**
 * Determine the aggregate CI status from check runs and combined status.
 *
 * Logic:
 * - If a completed GitHub Actions check suite created no check run and has a
 *   conclusion off the passing allowlist → failed (Issue #4347).
 * - If no check runs, commit statuses or unfinished Actions suites exist →
 *   no_checks (unverified).
 * - If any check run's conclusion is not on the passing allowlist → failed.
 * - If the combined status state is not `success`/`pending` → failed.
 * - If any check run is not completed → pending.
 * - If combined status state is pending and has statuses → pending.
 * - If GitHub's own rollup state is supplied, the worse of the two verdicts
 *   wins (Issue #3945).
 * - An unfinished GitHub Actions suite raises an otherwise passed verdict to
 *   pending, regardless of its check-run count.
 * - Otherwise → passed.
 *
 * @param checkRuns - Check runs for the head commit
 * @param combinedStatus - Combined commit status for the head commit
 * @param rollupState - GitHub's aggregate `statusCheckRollup.state`, when the
 *   GraphQL path supplied one; `null` on the REST fallback path
 */
export function determineCiStatus(
  checkRuns: CheckRunsResponse,
  combinedStatus: CombinedStatusResponse,
  rollupState: string | null = null,
): CiStatus {
  const hasCheckRuns = checkRuns.total_count > 0;
  const hasCommitStatuses = combinedStatus.statuses.length > 0;

  // A zero-run GitHub Actions suite fails the commit whatever else is present
  // (Issue #4347). A suite that has runs is left to the check-run rule.
  if ((checkRuns.check_suites ?? []).some(isFailedActionsSuite)) {
    return "failed";
  }

  // No checks at all — nothing verified this commit, so it is not "passed"
  // (Issue #3705). The caller decides whether an operator override applies.
  const hasPendingActionsSuite = (checkRuns.check_suites ?? []).some((suite) =>
    suite.app_slug === ACTIONS_APP_SLUG &&
    suite.status.toLowerCase() !== "completed"
  );
  if (!hasCheckRuns && !hasCommitStatuses && !hasPendingActionsSuite) {
    return "no_checks";
  }

  let detail = determineDetailStatus(
    checkRuns,
    combinedStatus,
    hasCommitStatuses,
  );

  // Fold in GitHub's own aggregate verdict when the GraphQL path supplied one.
  // The worse verdict wins, so a red rollup can never be masked by check runs
  // that individually look green (Issue #3945).
  if (rollupState !== null && rollupState !== "") {
    const fromRollup = rollupStateToCiStatus(rollupState);
    if (SEVERITY[fromRollup] > SEVERITY[detail]) detail = fromRollup;
  }
  // Suite status covers workflows before their first job and reruns whose
  // earlier check runs still make the rollup green. Failures retain priority.
  return detail === "passed" && hasPendingActionsSuite ? "pending" : detail;
}

/** Per-check verdict, before GitHub's aggregate rollup state is folded in. */
function determineDetailStatus(
  checkRuns: CheckRunsResponse,
  combinedStatus: CombinedStatusResponse,
  hasCommitStatuses: boolean,
): "passed" | "pending" | "failed" {
  // Any completed check run whose conclusion is not allowlisted is a failure.
  const hasFailedCheckRun = checkRuns.check_runs.some(
    (run) =>
      run.conclusion !== null && !PASSING_CONCLUSIONS.has(run.conclusion),
  );
  if (hasFailedCheckRun) {
    return "failed";
  }

  // Combined status: anything that is neither passing nor pending is a
  // failure — including "failure", "error", and any future state.
  const statusState = combinedStatus.state;
  if (
    !PASSING_STATUS_STATES.has(statusState) &&
    !PENDING_STATUS_STATES.has(statusState)
  ) {
    return "failed";
  }

  // Check for pending check runs
  const hasPendingCheckRun = checkRuns.check_runs.some(
    (run) => run.status !== "completed",
  );
  if (hasPendingCheckRun) {
    return "pending";
  }

  // Check for pending commit statuses
  if (PENDING_STATUS_STATES.has(statusState) && hasCommitStatuses) {
    return "pending";
  }

  return "passed";
}

// =============================================================================
// prTargetsDefaultBranch — blast-radius guard (Issue #2416)
// =============================================================================

/**
 * Determine whether a PR targets the repository's default branch.
 *
 * Direct merge (`gh pr merge --squash` without `--auto`, or `--merge` for a
 * milestone sync — Issue #1048) bypasses branch
 * protection and human review, so it must never reach the default branch of a
 * monitored repo. It is only safe for milestone (and other non-default)
 * branches, whose merge into the default branch goes through a separate,
 * human-reviewed PR. This helper lets {@link directMergePr} refuse a
 * default-branch target — capping what a hijacked run can push to the branch
 * that ships.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - Pull request number
 * @param ghCommandFn - Injectable gh command runner (defaults to runGhCommand)
 * @returns Result with `true` when the PR targets the default branch
 */
export async function prTargetsDefaultBranch(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
): Promise<Result<boolean>> {
  let baseBranch: string;
  try {
    baseBranch = (await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "baseRefName",
      "--jq",
      ".baseRefName",
    ])).trim();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch base branch for PR #${prNumber} in ${repo}: ${message}`,
      ),
    };
  }
  if (!baseBranch) {
    return {
      ok: false,
      error: new Error(`PR #${prNumber} in ${repo} has no base branch`),
    };
  }

  let defaultBranch: string;
  try {
    defaultBranch = (await ghCommandFn([
      "api",
      `repos/${repo}`,
      "--jq",
      ".default_branch",
    ])).trim();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch default branch for ${repo}: ${message}`,
      ),
    };
  }
  if (!defaultBranch) {
    return {
      ok: false,
      error: new Error(`Could not determine default branch for ${repo}`),
    };
  }

  return { ok: true, value: baseBranch === defaultBranch };
}

// =============================================================================
// enforcePreMergeRequirements — pre-merge backstop gate (Issue #2582)
// =============================================================================

/** Injectable branch-state fetcher type (enables testing). */
type FetchBranchStateFn = typeof fetchPRBranchStateBatch;

/**
 * Pre-merge backstop gate: confirm a PR is safe to direct-merge.
 *
 * The direct-merge path bypasses GitHub branch protection, so the worker
 * enforces its own backstop (Issue #2582, part of #2561) immediately before
 * merging. The gate re-fetches the live state at merge time — never reusing a
 * value cached at PR-creation time — and refuses to merge unless:
 *
 *   1. CI status is `passed` (not `pending`, `failed`, or `no_checks`); and
 *   2. the feature branch is not behind its target (`behindBy === 0`), so a
 *      stale green CI result computed against an older base is never trusted.
 *
 * On success the outcome carries `headSha` — the exact commit the checks were
 * read for — so {@link directMergePr} can pin the merge to it (Issue #3946).
 *
 * Zero checks is *not* success (Issue #3705): a head commit with no check runs
 * and no commit statuses is unverified, and the gate refuses it unless the
 * operator passes an explicit `allowNoChecks` override. Even under that
 * override the branch-freshness requirement still applies.
 *
 * A blocked outcome is returned as `{ ok: true, value: { allowed: false,
 * reason } }` — it is an expected, recoverable state, not an error. Genuine
 * lookup failures (CI fetch, branch-state fetch) return `{ ok: false, error }`
 * so the caller fails closed and retries on the next maintenance scan.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - Pull request number
 * @param ghCommandFn - Injectable gh command runner (defaults to runGhCommand)
 * @param options - Operator overrides (see {@link PreMergeGateOptions})
 * @param checkCiStatusFn - Injectable CI status checker (enables testing)
 * @param fetchBranchStateFn - Injectable branch-state fetcher (enables testing)
 * @returns Result with the gate outcome
 */
export async function enforcePreMergeRequirements(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
  options: PreMergeGateOptions = {},
  checkCiStatusFn: typeof checkCiStatus = checkCiStatus,
  fetchBranchStateFn: FetchBranchStateFn = fetchPRBranchStateBatch,
): Promise<Result<PreMergeGateOutcome>> {
  // 1. Re-fetch CI status at merge time.
  const ci = await checkCiStatusFn(repo, prNumber, ghCommandFn);
  if (!ci.ok) {
    return { ok: false, error: ci.error };
  }
  if (ci.value.status === "pending") {
    return { ok: true, value: { allowed: false, reason: "checks_pending" } };
  }
  if (ci.value.status === "failed") {
    return { ok: true, value: { allowed: false, reason: "checks_failed" } };
  }
  // Nothing verified this commit — fail closed unless explicitly overridden.
  if (ci.value.status === "no_checks" && options.allowNoChecks !== true) {
    return { ok: true, value: { allowed: false, reason: "no_checks" } };
  }

  // 2. Re-fetch fresh branch state so a stale green CI result is never trusted.
  //    Both refs come back in one read: the ahead/behind comparison has to be
  //    oriented base-to-head, so the head ref is not optional (Issue #470).
  let baseRefName: string;
  let headRefName: string;
  let headIsSameRepository: boolean | undefined;
  try {
    const raw = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      // `isCrossRepository` says whether the head lives in a fork, which is
      // what makes the head branch *name* trustworthy as a policy signal
      // (Issue #1249, finding 10).
      "baseRefName,headRefName,isCrossRepository",
    ]);
    const parsed = JSON.parse(raw) as {
      baseRefName?: unknown;
      headRefName?: unknown;
      isCrossRepository?: unknown;
    };
    baseRefName = typeof parsed.baseRefName === "string"
      ? parsed.baseRefName.trim()
      : "";
    headRefName = typeof parsed.headRefName === "string"
      ? parsed.headRefName.trim()
      : "";
    // Absent or non-boolean is reported as unknown (undefined), not as a fork:
    // directMergePr refuses an unknown milestone-fix head (Issue #3596), and
    // the sync path reads it as `?? false`, the squash default.
    headIsSameRepository = typeof parsed.isCrossRepository === "boolean"
      ? parsed.isCrossRepository === false
      : undefined;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to fetch base branch for PR #${prNumber} in ${repo}: ${message}`,
      ),
    };
  }
  if (!baseRefName) {
    return {
      ok: false,
      error: new Error(`PR #${prNumber} in ${repo} has no base branch`),
    };
  }
  if (!headRefName) {
    return {
      ok: false,
      error: new Error(
        `PR #${prNumber} in ${repo} has no head branch, so its ahead/behind ` +
          `comparison cannot be oriented (Issue #470)`,
      ),
    };
  }

  // 2b. Never merge into a milestone branch whose route to the default
  //     branch has closed (Issue #4396): seven fixes merged into
  //     milestone/clean-up eleven days after its rollup PR #3125 had merged
  //     and evaporated with the branch while their issues closed COMPLETED.
  //     A non-milestone base costs nothing here.
  const routeGate = await (options.decideMilestoneBaseFn ??
    decideMilestoneBaseMerge)({
      repo,
      prNumber,
      baseRefName,
      ghCommandFn,
    });
  // Issue #477: an unreadable route defers like any other transient gate
  // failure; only positive evidence refuses the merge outright.
  if (routeGate.decision === "defer") {
    return {
      ok: true,
      value: {
        allowed: false,
        reason: "milestone_route_unreadable",
        detail: routeGate.detail,
      },
    };
  }
  if (routeGate.decision === "block") {
    return {
      ok: true,
      value: {
        allowed: false,
        reason: "milestone_rollup_merged",
        detail: routeGate.detail,
      },
    };
  }

  const batch = await fetchBranchStateFn(
    repo,
    [{ number: prNumber, baseRefName, headRefName }],
    ghCommandFn,
  );
  if (!batch.ok) {
    return { ok: false, error: batch.error };
  }
  const state = batch.states.get(prNumber);
  if (!state) {
    return {
      ok: false,
      error: new Error(
        `No branch state returned for PR #${prNumber} in ${repo}`,
      ),
    };
  }
  if (state.behindBy > 0) {
    return { ok: true, value: { allowed: false, reason: "behind_target" } };
  }

  // 3. The head must be settled (Issue #4375): a commit pushed moments ago
  //    may not have its check suites yet, and a head that moved since the
  //    CI read was not the one those checks ran on.
  const minHeadAge = options.minHeadAgeSeconds ?? MIN_HEAD_AGE_SECONDS;
  const recency = await (options.fetchHeadRecency ?? fetchHeadRecency)(
    repo,
    prNumber,
    ghCommandFn,
  );
  if (recency) {
    if (ci.value.headSha && recency.headSha !== ci.value.headSha) {
      return { ok: true, value: { allowed: false, reason: "head_moved" } };
    }
    const now = (options.nowMs ?? Date.now)();
    if (
      minHeadAge > 0 && recency.committedAtMs !== null &&
      now - recency.committedAtMs < minHeadAge * 1000
    ) {
      return {
        ok: true,
        value: { allowed: false, reason: "head_too_recent" },
      };
    }
  }

  // Report the SHA the checks were read for so the merge can be pinned to it
  // (Issue #3946).
  const headSha = ci.value.headSha ?? recency?.headSha;
  return {
    ok: true,
    // The key is omitted, not set to undefined, when same-repository is unknown.
    value: {
      allowed: true,
      ...(headSha ? { headSha } : {}),
      headRefName,
      ...(headIsSameRepository === undefined ? {} : { headIsSameRepository }),
      baseRefName,
    },
  };
}

// =============================================================================
// directMergePr
// =============================================================================

/**
 * Merge the PR directly via `gh pr merge --squash` (without --auto), or
 * `--merge` when the head is a milestone sync branch (Issue #1048) or a
 * milestone-fix branch that merges the default branch (Issue #3596).
 *
 * Only call this when all checks have passed.
 *
 * Blast-radius guard (Issue #2416): refuses to merge a PR that targets the
 * repository's default branch. Direct merge bypasses review and branch
 * protection, so a default-branch PR must instead go through native
 * auto-merge (which respects branch protection) or a human merge. The guard
 * fails closed — if the target branch cannot be confirmed as non-default the
 * merge is refused and retried on the next maintenance scan, so a transient
 * lookup failure never silently pushes code to the default branch.
 *
 * Approved default branch (Issue #1082): when the caller supplies an
 * {@link ApprovedDefaultBranchPolicy} — only `enableAutoMerge` does, and only
 * for a base with no required checks, one whose protection is only inferred
 * because it could not be read, or (on the non-strict route below) required
 * checks that are not strict, where native auto-merge is unusable — a
 * default-branch PR carrying an approving review from outside the fleet
 * proceeds to the same gate as any other PR; that approval must cover the head
 * commit the gate validated — given at it, or at an earlier commit whose PR
 * change is unchanged and untouched by the base commits taken in since — so
 * one given before a repair push does not count (Issue #5693). Without that
 * approval it is a typed deferral (`blocked: "default_branch_unapproved"`), so
 * the PR is held and the hold is logged rather than retried as a failure
 * forever. When `enableAutoMerge` sets `baseEnforcesRequiredChecks` (required
 * checks that are not strict, Issue #5693), GitHub's own required checks stand
 * in for that approval (replacing the no-required-checks condition above): no
 * approval is required, and the gate, the SHA pin and the final freshness
 * recheck apply as usual.
 *
 * Requested changes (Issue #5693): every direct merge, whatever its base,
 * reads the reviews after the gate has passed and holds the PR
 * (`blocked: "changes_requested"`) while any reviewer's latest review requests
 * changes, whatever approval exists; an unreadable read fails closed. The
 * default-branch approval check then uses that fresh list. A non-default base
 * needs no approval.
 *
 * Merge queue (Issue #4424): a default branch whose effective rules include a
 * merge queue is landed by that queue, never by a direct merge. Such a PR is
 * a typed deferral (`blocked: "merge_queue"`) with no gate and no merge call.
 *
 * Pre-merge backstop (Issue #2582): before merging, {@link
 * enforcePreMergeRequirements} re-fetches CI status and branch freshness and
 * refuses to merge unless CI is green and the branch is current. A blocked
 * outcome returns `{ ok: true, value: { merged: false, blocked } }` (a typed,
 * non-throwing deferral); a behind branch leaves the PR open for the
 * branch-update maintenance cycle to rebase and re-evaluate. Because the gate
 * lives inside `directMergePr`, every direct-merge caller is protected by
 * construction.
 *
 * Unverified heads (Issue #3705): a PR whose head commit has no check runs and
 * no commit statuses is blocked with `no_checks` unless the caller passes the
 * explicit `allowNoChecks` operator override.
 *
 * SHA-pinned merge (Issue #3946): the merge names the exact commit the gate
 * read its checks for (`--match-head-commit`), closing the TOCTOU window
 * between the check read and the merge call. A head that moved inside that
 * window is a deferral (`blocked: "head_moved"`), not an error — the next
 * maintenance cycle re-reads the checks for the new head. A gate outcome with
 * no head SHA is refused outright, since an unpinnable merge cannot be tied to
 * the verdict that allowed it.
 *
 * Merge-result freshness (Issue #5693): `--match-head-commit` pins only the
 * head, so just before the merge the gated head SHA is compared with the base
 * once more. A head that no longer contains the base tip is a `behind_target`
 * deferral, and an unreadable comparison refuses the merge (fail closed).
 * GitHub's merge API takes no expected base, so this narrows the window to one
 * round trip rather than closing it.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - Pull request number
 * @param ghCommandFn - Injectable gh command runner (defaults to runGhCommand)
 * @param gateFn - Injectable pre-merge gate (defaults to enforcePreMergeRequirements)
 * @param options - Operator overrides passed through to the gate
 * @returns Result with MergeResult
 */
export async function directMergePr(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn = runGhCommand,
  gateFn: PreMergeGateFn = enforcePreMergeRequirements,
  options: DirectMergeOptions = {},
): Promise<Result<MergeResult>> {
  const guard = await prTargetsDefaultBranch(repo, prNumber, ghCommandFn);
  if (!guard.ok) {
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: could not confirm its target is not the default branch (${guard.error.message}). Direct merge is only permitted for non-default branches (Issue #2416).`,
      ),
    };
  }
  // Issue #5693: a base enforcing required checks stands in for the approval.
  const enforced = guard.value && options.baseEnforcesRequiredChecks === true;
  const policy = enforced ? undefined : options.approvedDefaultBranch;
  if (guard.value && !enforced) {
    if (!policy) {
      return {
        ok: false,
        error: new Error(
          `Refusing to direct-merge PR #${prNumber} in ${repo}: it targets the default branch. Default-branch PRs must merge via branch protection or a human review (Issue #2416).`,
        ),
      };
    }

    // Issue #1082: the guard asks for "branch protection or a human review".
    // The base has no usable protection (none, not strict, or inferred because
    // unreadable), so the review has to be real —
    // an approval from a login outside the fleet. Fail closed: an unreadable
    // review list is a refusal, never an implied approval.
    let reviews: PrReview[];
    try {
      reviews = await (policy.fetchReviewsFn ?? fetchPrReviews)(
        repo,
        prNumber,
        ghCommandFn,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: new MergeStateUnreadableError(
          `Refusing to direct-merge PR #${prNumber} in ${repo}: its reviews could not be read (${message}), so the approval the default-branch guard requires cannot be confirmed. Failing closed; will retry on the next maintenance scan (Issue #1082).`,
        ),
      };
    }

    if (latestApprovedCommits(reviews, policy.fleetAuthors).length === 0) {
      // A deliberate hold, not a fault — leave the PR open and say why.
      return {
        ok: true,
        value: { merged: false, blocked: "default_branch_unapproved" },
      };
    }
  }

  // Issue #4424: only the default branch can be queued, so the question is
  // asked only for a default-branch target. A queued base is landed by its
  // merge queue, which tests the PR against its future head; a direct merge
  // would bypass that, so it never reaches the gate or the merge call.
  if (guard.value) {
    let baseRefName: string;
    try {
      baseRefName = (await ghCommandFn([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "baseRefName",
        "--jq",
        ".baseRefName",
      ])).trim();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: new MergeStateUnreadableError(
          `Refusing to direct-merge PR #${prNumber} in ${repo}: its base branch could not be read to check for a merge queue (${message}). Failing closed; will retry on the next maintenance scan (Issue #4424).`,
        ),
      };
    }
    const queued = await (options.isBaseMergeQueuedFn ??
      resolveBaseMergeQueued)(repo, baseRefName, ghCommandFn);
    if (queued === true) {
      return { ok: true, value: { merged: false, blocked: "merge_queue" } };
    }
  }

  // Pre-merge backstop gate (Issue #2582): CI must be green and branch current.
  const gate = await gateFn(repo, prNumber, ghCommandFn, {
    allowNoChecks: options.allowNoChecks === true,
    ...(options.decideMilestoneBaseFn
      ? { decideMilestoneBaseFn: options.decideMilestoneBaseFn }
      : {}),
  });
  if (!gate.ok) {
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: pre-merge gate could not confirm CI/branch state (${gate.error.message}). Failing closed; will retry on the next maintenance scan (Issue #2582).`,
      ),
    };
  }
  if (!gate.value.allowed) {
    // Typed, non-throwing deferral — leave the PR open for the next cycle.
    return { ok: true, value: { merged: false, blocked: gate.value.reason } };
  }

  // The merge must name the exact commit the gate evaluated (Issue #3946).
  // Without it the gate's verdict is unattributable, so refuse loudly rather
  // than merging whatever the head happens to be now.
  const headSha = gate.value.headSha;
  if (!headSha) {
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: the pre-merge gate did not report the head SHA its checks were read for, so the merge cannot be pinned to it. Failing closed; will retry on the next maintenance scan (Issue #3946).`,
      ),
    };
  }

  // The freshness recheck below needs the base; refuse before anything relies
  // on it (Issue #5693).
  const freshnessBase = gate.value.baseRefName ?? "";
  if (!freshnessBase) {
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: the pre-merge gate did not report the base branch, so the head's freshness cannot be confirmed. Failing closed; will retry on the next maintenance scan (Issue #5693).`,
      ),
    };
  }

  // A reviewer's outstanding request for changes outranks any approval, fresh
  // or carried over, so the reviews are read now: any earlier read predates
  // the gate, which can take long enough for a review to land (Issue #5693).
  // Every base is checked, milestone and release branches included.
  let freshReviews: PrReview[];
  try {
    freshReviews = await (policy?.fetchReviewsFn ?? fetchPrReviews)(
      repo,
      prNumber,
      ghCommandFn,
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: its reviews could not be read after the gate (${message}), so a request for changes cannot be ruled out. Failing closed; will retry on the next maintenance scan (Issue #5693).`,
      ),
    };
  }
  if (outstandingChangeRequests(freshReviews).length > 0) {
    return {
      ok: true,
      value: { merged: false, blocked: "changes_requested" },
    };
  }

  // The approval must cover the gated head: given at that commit, or at an
  // earlier one whose PR change is unchanged and untouched by the base commits
  // taken in since (Issue #5693).
  if (guard.value && policy) {
    const covered = await approvalCoversHead(
      repo,
      freshnessBase,
      freshReviews,
      policy.fleetAuthors,
      headSha,
      ghCommandFn,
    );
    if (!covered.ok) {
      return {
        ok: false,
        error: new MergeStateUnreadableError(
          `Refusing to direct-merge PR #${prNumber} in ${repo}: could not confirm the approval still covers head ${headSha} (${covered.error.message}). Failing closed; will retry on the next maintenance scan (Issue #5693).`,
        ),
      };
    }
    if (!covered.value) {
      return {
        ok: true,
        value: { merged: false, blocked: "default_branch_unapproved" },
      };
    }
  }

  // A milestone-fix head whose same-repository evidence the gate could not read
  // is refused, not squashed as if it were a fork (Issue #3596).
  if (
    isMilestoneFixBranch(gate.value.headRefName ?? "") &&
    (gate.value.baseRefName ?? "").startsWith("milestone/") &&
    gate.value.headIsSameRepository === undefined
  ) {
    return {
      ok: false,
      error: new Error(
        `Refusing to direct-merge milestone fix PR #${prNumber} in ${repo}: whether its head lives in ${repo} could not be read. Failing closed so a default-branch merge is never squashed (Issue #3596).`,
      ),
    };
  }

  // A milestone sync lands as a merge commit so the default branch is a
  // genuine ancestor of the milestone branch (Issue #1048); every other PR
  // squashes as before. The deviation also needs a same-repository head
  // (Issue #1249, finding 10) — and when a sync-shaped head fails that check
  // the downgrade is announced, because a quietly squashed sync is the defect
  // #1048 exists to prevent.
  const headIsSameRepository = gate.value.headIsSameRepository ?? false;
  if (isMilestoneSyncBranch(gate.value.headRefName) && !headIsSameRepository) {
    console.warn(
      forkSyncDowngradeWarning(repo, prNumber, gate.value.headRefName ?? ""),
    );
  }

  const ordinaryHead = !isMilestoneSyncBranch(gate.value.headRefName) &&
    !isMilestoneFixBranch(gate.value.headRefName ?? "");
  let mergeMethod: NonNullable<DirectMergeOptions["mergeMethod"]> =
    ordinaryHead && options.mergeMethod
      ? options.mergeMethod
      : mergeMethodFlagForHead(gate.value.headRefName, headIsSameRepository);
  // A milestone-fix head that merges the default branch lands as a merge
  // commit (Issue #3596), read from the gated head SHA: the exact commit merged.
  // Unreadable, it fails closed rather than squashing.
  const fixShaped = isMilestoneFixBranch(gate.value.headRefName ?? "") &&
    headIsSameRepository &&
    (gate.value.baseRefName ?? "").startsWith("milestone/");
  if (fixShaped) {
    const method = await milestoneFixMergeMethod(
      repo,
      gate.value.baseRefName ?? "",
      headSha,
      ghCommandFn,
    );
    if (!method.ok) {
      return {
        ok: false,
        error: new MergeStateUnreadableError(
          `Refusing to direct-merge milestone fix PR #${prNumber} in ${repo}: ${method.error.message}. Failing closed so a default-branch merge is never squashed; will retry on the next maintenance scan (Issue #3596).`,
        ),
      };
    }
    mergeMethod = method.value;
  }

  // Final freshness recheck (Issue #5693). When the head is level with the base
  // tip the base is an ancestor of the head, so the squash or merge-commit
  // result has the same tree as the head CI validated (the commit SHA differs,
  // the tree does not). The merge API has no expected-base parameter, so this
  // narrows the window to one round trip rather than closing it.
  const freshness = await readCompareBehindBy(
    repo,
    freshnessBase,
    headSha,
    ghCommandFn,
  );
  if (!freshness.ok) {
    return {
      ok: false,
      error: new MergeStateUnreadableError(
        `Refusing to direct-merge PR #${prNumber} in ${repo}: could not confirm head ${headSha} still contains the tip of ${freshnessBase} (${freshness.detail}). Failing closed; will retry on the next maintenance scan (Issue #5693).`,
      ),
    };
  }
  if (freshness.behindBy > 0) {
    return { ok: true, value: { merged: false, blocked: "behind_target" } };
  }

  try {
    await ghCommandFn([
      "pr",
      "merge",
      String(prNumber),
      "--repo",
      repo,
      mergeMethod,
      // Pin the merge to the checked commit — GitHub refuses the merge if the
      // head moved after the checks were read (Issue #3946).
      "--match-head-commit",
      headSha,
    ]);
    return { ok: true, value: { merged: true } };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (isHeadMovedError(message)) {
      // The head advanced inside the check-to-merge window. That is an
      // expected race, not a fault: leave the PR open so the next maintenance
      // cycle re-reads the checks for the new head.
      return { ok: true, value: { merged: false, blocked: "head_moved" } };
    }
    // A milestone fix that cannot take a merge commit is refused, never
    // retried as a squash (Issue #3596).
    if (
      fixShaped && mergeMethod === "--merge" && isMergeCommitNotAllowed(message)
    ) {
      return {
        ok: false,
        error: new Error(
          milestoneFixMergeCommitRefusal(repo, prNumber, message),
        ),
      };
    }
    return {
      ok: false,
      error: new Error(
        `Failed to merge PR #${prNumber} in ${repo}: ${message}`,
      ),
    };
  }
}

/**
 * Recognise GitHub's "the head moved" refusal of a SHA-pinned merge.
 *
 * `gh pr merge --match-head-commit <sha>` forwards the SHA as the merge API's
 * expected head. When the PR head has advanced, GitHub refuses with one of
 * several wordings — "Head branch was modified…" (REST 409) or an expected-head
 * SHA mismatch (GraphQL `expectedHeadOid`). Matching the wording keeps a
 * genuine merge failure (protection rule, conflict) loud while the benign race
 * defers (Issue #3946).
 *
 * @param message - Error message from the failed `gh pr merge` call
 * @returns True when the refusal was caused by the head having moved
 */
export function isHeadMovedError(message: string): boolean {
  const text = message.toLowerCase();
  if (text.includes("head branch was modified")) return true;
  if (text.includes("head commit has changed")) return true;
  if (text.includes("expected head")) return true;
  // "Head sha did not match…" / "…didn't match current head ref."
  return text.includes("head") && text.includes("sha") &&
    text.includes("match");
}
