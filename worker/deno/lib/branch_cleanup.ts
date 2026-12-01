/**
 * Stale branch cleanup after PR merge (Issue #468, #912).
 *
 * Provides three cleanup mechanisms:
 * 1. cleanupMergedPrBranches — Delete branches for merged PRs (runs each loop)
 * 2. cleanupOrphanedLocalBranches — Remove local branches with gone remotes (startup)
 * 3. cleanupStaleRemoteBranches — Delete remote branches for merged/closed PRs (once per session)
 *
 * Every remote deletion goes through `assessRemoteBranchDeletion`
 * (Issue #3931), which refuses protected branches, branches an open PR uses as
 * head (Issue #386) or base, and any branch whose state could not be read.
 *
 * Migrated from worker/shared/branch_cleanup.sh.
 *
 * Uses Australian English throughout (colour, behaviour, organisation, etc.).
 */

import type { Logger, Result } from "../types.ts";
import { runGitCommand } from "./git_timeout.ts";
import type { GitCommandOptions } from "./git_timeout.ts";
import { buildBranchDeleteArgs } from "./git_branch_args.ts";
import {
  assessBranchStillAtMergedHead,
  assessRemoteBranchDeletion,
} from "./remote_branch_delete.ts";
import type { IssueCache } from "./issue_cache.ts";
import { fetchMergedPRsByUser, fetchPRsByBranch } from "./issue_query.ts";
import {
  isProcessed,
  loadProcessedSweepState,
  markProcessed,
  type ProcessedSweepState,
  pruneToWindow,
  saveProcessedSweepState,
} from "./merged_sweep_watermark.ts";
import { classifyGitHubError, GitHubErrorCategory } from "./github_errors.ts";
import {
  observedLifecycleTerminalPrs,
  recordLifecyclePrFromGithub,
} from "./lifecycle_pr_observation.ts";
import { recordMergedPr } from "./fleet_telemetry.ts";
import { defaultLogger } from "./logger.ts";
import { emitSelfHealEventAuto } from "./self_heal_events.ts";
import { runGhOrThrow } from "./gh_spawn.ts";
import { isPrimaryRateLimitMessage } from "./primary_quota_latch.ts";
import { isSecondaryOnlyRateLimitMessage } from "./secondary_rate_limit.ts";

/** Result of a cleanup operation. */
export interface CleanupResult {
  deletedCount: number;
  skippedCount: number;
  /**
   * Branches whose remote ref had already gone (Issue #4255) — skipped by
   * the cheap REST probe before any GraphQL assessment ran. Only the
   * merged-PR sweep populates this.
   */
  skippedMissingCount?: number;
  /**
   * Branches that reached the two-call open-PR safety assessment — the
   * GraphQL spend the #4255 fixes exist to minimise. Only the merged-PR
   * sweep populates this.
   */
  assessedCount?: number;
  /**
   * Why local branch maintenance did not run at all (Issue #514) — set when
   * the repository could not be written, and unset on every real sweep.
   * Callers report it instead of a clean pass they never made.
   */
  skippedReason?: string;
}

/** Options for gh command injection (testing). */
export interface CleanupOptions {
  /** Injected gh command function (for testing). */
  ghCommandFn?: (args: string[]) => Promise<string>;
  /**
   * Optional issue cache (Issue #1787). When provided, branch-cleanup
   * helpers route their `gh pr list` calls through `fetchAllOpenPRs` /
   * `fetchMergedPRsByUser` so repeated reads in one iteration share a
   * single network round-trip.
   */
  cache?: IssueCache;
  /**
   * Path of the per-repo processed-set file (Issue #4255, #2832). When set,
   * merged PRs already in the persisted processed set are skipped entirely,
   * whatever order they merged in. Unset (tests, ad hoc callers): every PR
   * in the window is considered, as before.
   */
  watermarkPath?: string;
  /** Where sweep faults are reported (Issue #2832). Defaults to the worker logger. */
  logger?: Pick<Logger, "warn"> & Partial<Pick<Logger, "info">>;
  /**
   * Work-volume root the self-heal events of this sweep are written under
   * (Issue #966): `${workDir}/logs/self-heal.jsonl`.
   *
   * Omitted in production, where the sink the run driver wired once at
   * entry (`setSelfHealEventsWorkDir`) supplies it. Passing it is how a
   * caller — a test above all — keeps its events in its own directory
   * without touching process-wide state; passing nothing emits exactly
   * what it did before (Issue #4250: an unwired sink emits nothing at all,
   * never a fallback to the environment).
   */
  workDir?: string;
}

/** Default gh command runner — routed through the shared chokepoint. */
export async function defaultGhCommand(args: string[]): Promise<string> {
  return await runGhOrThrow(args);
}

/**
 * Check if an open PR exists for a branch (Issue #386).
 *
 * Issue #1796: When `cache` is provided, route through `fetchPRsByBranch`
 * so per-branch checks share an iteration-scoped cache keyed by
 * (branch, state).
 *
 * @param repo - Repository in "owner/repo" format
 * @param branchName - Branch to check
 * @param ghFn - Injected gh command function
 * @param cache - Optional issue cache (Issue #1787)
 * @returns The PR number if an open PR exists, or null
 */
export async function findOpenPrNumber(
  repo: string,
  branchName: string,
  ghFn: (args: string[]) => Promise<string>,
  cache?: IssueCache,
): Promise<string | null> {
  if (cache) {
    const prs = await fetchPRsByBranch(repo, branchName, "open", cache, ghFn);
    return prs.length > 0 && prs[0] ? String(prs[0].number) : null;
  }

  try {
    const output = await ghFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--head",
      branchName,
      "--json",
      "number",
      "--jq",
      ".[0].number",
    ]);
    const prNumber = output.trim();
    return prNumber || null;
  } catch {
    return null;
  }
}

/**
 * Delete feature branches after their PRs are merged (Issue #468).
 *
 * Scans configured repositories for PRs authored by the given user that have been
 * merged. For each merged PR, deletes the head branch both remotely and locally
 * if no open PR exists on that branch.
 *
 * @param repos - List of repositories in "owner/repo" format
 * @param githubUser - The GitHub username whose merged PRs to check
 * @param cleanupOptions - Options with injected dependencies
 * @param gitOptions - Git command options
 * @returns Result with cleanup counts
 */
export async function cleanupMergedPrBranches(
  repos: string[],
  githubUser: string,
  cleanupOptions: CleanupOptions = {},
  gitOptions: GitCommandOptions = {},
): Promise<Result<CleanupResult>> {
  const ghFn = cleanupOptions.ghCommandFn ?? defaultGhCommand;
  let deletedCount = 0;
  let skippedCount = 0;
  let skippedMissingCount = 0;
  let assessedCount = 0;

  if (repos.length === 0) {
    return {
      ok: true,
      value: {
        deletedCount: 0,
        skippedCount: 0,
        skippedMissingCount: 0,
        assessedCount: 0,
      },
    };
  }

  // Processed set (Issue #4255, #2832): a merged PR whose branch was
  // deleted, or was already gone, is recorded by number and skipped on later
  // cycles without any network traffic. Membership, not a high-water mark,
  // so a PR merged out of number order is still swept. An unsafe skip, an
  // inconclusive probe or a failed delete is left unrecorded and retried.
  const logger = cleanupOptions.logger ?? defaultLogger;
  const watermarkPath = cleanupOptions.watermarkPath;
  let state: ProcessedSweepState | undefined = watermarkPath
    ? await loadProcessedSweepState(watermarkPath, logger)
    : undefined;
  let stateDirty = false;
  let observedTerminalPrs = new Set<string>();
  if (cleanupOptions.workDir) {
    try {
      observedTerminalPrs = await observedLifecycleTerminalPrs(
        cleanupOptions.workDir,
      );
    } catch (error) {
      defaultLogger.error(
        `Lifecycle terminal ledger read failed: ${errorMessage(error)}`,
      );
    }
  }

  reposLoop: for (const repo of repos) {
    // List merged PRs authored by this user, extracting head branch names.
    // Issue #1787: route through `fetchMergedPRsByUser` so this scan
    // shares the iteration-scoped `prs_merged_${user}` cache.
    // Unprocessed merged-PR numbers carrying each candidate branch.
    const candidates = new Map<string, number[]>();
    const windowNumbers: number[] = [];
    try {
      const merged = await fetchMergedPRsByUser(
        repo,
        githubUser,
        cleanupOptions.cache,
        30,
        ghFn,
      );
      for (const pr of merged) {
        if (
          cleanupOptions.workDir && pr.lifecycleAssignmentId !== null &&
          !observedTerminalPrs.has(`${repo}#${pr.number}:merged`)
        ) {
          await recordLifecyclePrFromGithub({
            workDir: cleanupOptions.workDir,
            repo,
            prNumber: pr.number,
          }, ghFn);
        }
        // Issue #3404: count the merge by tier before any skip below.
        if (pr.subAgentTier !== undefined) {
          recordMergedPr({
            repo,
            number: pr.number,
            mergedAt: pr.mergedAt,
            tier: pr.subAgentTier,
          });
        }
        windowNumbers.push(pr.number);
        if (!pr.headRefName) continue;
        if (state && isProcessed(state, repo, pr.number)) continue;
        const prs = candidates.get(pr.headRefName) ?? [];
        prs.push(pr.number);
        candidates.set(pr.headRefName, prs);
      }
    } catch (error) {
      // No window to prune against — leave this repo's state untouched.
      const message = errorMessage(error);
      if (isCleanupRateLimit(message)) {
        logCleanupRateLimit(
          logger,
          `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
            `${repo} and later repos unchanged: ${message}`,
        );
        break reposLoop;
      }
      logger.warn(
        `[branch-cleanup] ${repo}: merged-PR fetch failed; state unchanged: ` +
          message,
      );
      continue reposLoop;
    }

    // PRs whose branch is now deleted or already gone.
    const handled: number[] = [];
    const mergedDeletedNames: string[] = [];
    // One per-repo success summary (Issue #4306), also flushed before a
    // rate-limit stop so deletions already made stay on the journal.
    const flushMergedSummary = async () => {
      if (mergedDeletedNames.length === 0) return;
      await emitSelfHealEventAuto({
        module: "branch_cleanup",
        action: "merged_branch_delete",
        reason: `${repo}: deleted ${mergedDeletedNames.length} merged-PR ` +
          `branch(es): ${summariseBranches(mergedDeletedNames)}`,
        result: "ok",
      }, cleanupOptions.workDir);
    };

    for (const [branchName, prNumbers] of candidates) {
      // Cheap check first (Issue #4255): almost every branch in the
      // window was deleted the first time it was seen, so probe the ref
      // (one REST call, 404 = already gone) before spending the
      // two-GraphQL-call open-PR assessment on it.
      try {
        await ghFn(["api", `repos/${repo}/git/ref/heads/${branchName}`]);
      } catch (error) {
        if (isRefGone(error)) {
          skippedMissingCount++;
          handled.push(...prNumbers);
        } else {
          const message = errorMessage(error);
          if (isCleanupRateLimit(message)) {
            logCleanupRateLimit(
              logger,
              `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
                `${repo} and later repos unchanged: ${message}`,
            );
            await flushMergedSummary();
            break reposLoop;
          }
          logger.warn(
            `[branch-cleanup] ${repo}: could not probe branch ${branchName}; ` +
              `retrying next sweep: ${message}`,
          );
        }
        continue;
      }

      // Single safety chokepoint (Issue #3931): refuses protected branches
      // (Issue #422, #3913), branches an open PR still uses as its head
      // (Issue #386), branches an open PR is *based* on — deleting one makes
      // GitHub close that PR — and any branch whose state could not be read.
      assessedCount++;
      const assessment = await assessRemoteBranchDeletion(
        repo,
        branchName,
        ghFn,
      );
      if (!assessment.safe) {
        skippedCount++;
        if (isCleanupRateLimit(assessment.reason)) {
          logCleanupRateLimit(
            logger,
            `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
              `${repo} and later repos unchanged: ${assessment.reason}`,
          );
          await flushMergedSummary();
          break reposLoop;
        }
        await emitSelfHealEventAuto({
          module: "branch_cleanup",
          action: "merged_branch_delete",
          reason: `${repo} branch ${branchName} not deleted: ` +
            assessment.reason,
          result: "skipped",
        }, cleanupOptions.workDir);
        continue;
      }

      // A merged PR on the name does not make the branch merged: a later run
      // of the same issue reuses it (GRQ-AutoTrader#6387).
      const current = await assessBranchStillAtMergedHead(
        repo,
        branchName,
        prNumbers,
        ghFn,
      );
      if (!current.safe) {
        skippedCount++;
        if (isCleanupRateLimit(current.reason)) {
          logCleanupRateLimit(
            logger,
            `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
              `${repo} and later repos unchanged: ${current.reason}`,
          );
          await flushMergedSummary();
          break reposLoop;
        }
        await emitSelfHealEventAuto({
          module: "branch_cleanup",
          action: "merged_branch_delete",
          reason: `${repo} branch ${branchName} not deleted: ` +
            current.reason,
          result: "skipped",
        }, cleanupOptions.workDir);
        continue;
      }

      // Delete remote branch via GitHub API (Issue #517)
      let apiDeleted = false;
      try {
        await ghFn([
          "api",
          "-X",
          "DELETE",
          `repos/${repo}/git/refs/heads/${branchName}`,
        ]);
        deletedCount++;
        apiDeleted = true;
        handled.push(...prNumbers);
      } catch (error) {
        if (isRefGone(error)) {
          // Gone between the probe and the delete — the goal is met.
          skippedMissingCount++;
          handled.push(...prNumbers);
          continue;
        }
        if (isCleanupRateLimit(errorMessage(error))) {
          logCleanupRateLimit(
            logger,
            `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
              `${repo} and later repos unchanged: ${errorMessage(error)}`,
          );
          await flushMergedSummary();
          break reposLoop;
        }
        logger.warn(
          `[branch-cleanup] ${repo}: failed to delete branch ${branchName}; ` +
            `retrying next sweep: ${errorMessage(error)}`,
        );
      }

      // Delete local branch (safe delete — won't delete unmerged). Best
      // effort by design: the deletion that counts is the API one above.
      // With no `gitOptions.cwd` this lands in the worker's own checkout,
      // where the branch of a monitored repo does not exist anyway — so the
      // read-only mount (Issue #514) changes nothing here.
      await runGitCommand(buildBranchDeleteArgs(branchName), gitOptions);

      // Successes aggregate into one per-repo summary event below
      // (Issue #4306); failures stay per-item — they are the signal.
      if (apiDeleted) {
        mergedDeletedNames.push(branchName);
      } else {
        await emitSelfHealEventAuto({
          module: "branch_cleanup",
          action: "merged_branch_delete",
          reason: `${repo} branch ${branchName} (PR merged)`,
          result: "failed",
        }, cleanupOptions.workDir);
      }
    }

    await flushMergedSummary();

    if (state) {
      const before = state.repos[repo]?.processed ?? [];
      let next = pruneToWindow(state, repo, windowNumbers);
      for (const n of handled) next = markProcessed(next, repo, n);
      const after = next.repos[repo]?.processed ?? [];
      if (!sameNumbers(before, after)) {
        state = next;
        stateDirty = true;
      }
    }
  }

  if (watermarkPath && state && stateDirty) {
    try {
      await saveProcessedSweepState(watermarkPath, state);
    } catch (error) {
      // Never fail the cleanup over it — the next sweep re-probes the window.
      logger.warn(
        `[branch-cleanup] could not save processed set to ${watermarkPath}: ` +
          errorMessage(error),
      );
    }
  }

  return {
    ok: true,
    value: { deletedCount, skippedCount, skippedMissingCount, assessedCount },
  };
}

/** A 404, or GitHub's 422 "Reference does not exist": the ref is already gone. */
function isRefGone(error: unknown): boolean {
  const message = errorMessage(error);
  return classifyGitHubError(message).category ===
      GitHubErrorCategory.NotFound ||
    /reference does not exist/i.test(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCleanupRateLimit(message: string): boolean {
  return isPrimaryRateLimitMessage(message) ||
    isSecondaryOnlyRateLimitMessage(message, isPrimaryRateLimitMessage);
}

function logCleanupRateLimit(
  logger: CleanupOptions["logger"],
  message: string,
): void {
  (logger?.info ?? defaultLogger.info.bind(defaultLogger))(message);
}

/** Order-insensitive equality of two processed-number lists. */
function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((n) => set.has(n));
}

/**
 * Remove local branches whose remote tracking branch is gone (Issue #468).
 *
 * After git fetch --prune, scans local branches for those whose upstream remote
 * branch no longer exists.
 *
 * @param defaultBranch - The default branch name — never deleted
 * @param options - Git command options
 * @returns Result with count of deleted branches
 */
/** Compress a branch list for a one-line summary event (Issue #4306). */
function summariseBranches(names: string[]): string {
  const MAX_NAMED = 5;
  const shown = names.slice(0, MAX_NAMED).join(", ");
  return names.length > MAX_NAMED
    ? `${shown}, +${names.length - MAX_NAMED} more`
    : shown;
}

/**
 * A gone-upstream branch whose tip is older than this is force-deleted
 * (Issue #228). Squash merges leave the local branch "unmerged" from git's
 * point of view, so `branch -d` refused it every cycle and the clones
 * accumulated 50+ dead branches. A week with no upstream and no new
 * commits is abandoned work by any measure; younger unmerged branches are
 * left for the next pass in case the remote deletion was a mistake.
 */
export const ORPHANED_BRANCH_FORCE_DELETE_AGE_DAYS = 7;

/**
 * Why local branch maintenance cannot run here, or `undefined` when it can
 * (Issue #514).
 *
 * The startup sweep is invoked with no explicit `cwd`, so inside the container
 * it targets the process working directory — the worker's own checkout, now
 * mounted read-only at `/workspace`. Every write git needs there (`FETCH_HEAD`,
 * a ref lock, the delete itself) is refused, and those results were discarded:
 * the sweep reported a clean pass it never made. Probing the git directory
 * first turns that silent no-op into a named skip, and leaves a writable
 * checkout — a host run, or any managed clone — sweeping exactly as before.
 *
 * @param options - Git command options; `cwd` selects the repository
 * @returns A human-readable reason, or `undefined` when maintenance may run
 */
export async function localBranchMaintenanceBlocker(
  options: GitCommandOptions = {},
): Promise<string | undefined> {
  const where = options.cwd ?? Deno.cwd();
  const gitDir = await runGitCommand(
    ["rev-parse", "--absolute-git-dir"],
    options,
  );
  if (!gitDir.ok || gitDir.value.code !== 0) {
    return `${where} is not a git repository`;
  }

  // Writability is only knowable by writing: a read-only bind mount refuses
  // the create, which is precisely the answer being asked for.
  const dir = gitDir.value.stdout.trim();
  const probe = `${dir}/.vibe-branch-cleanup-probe`;
  try {
    await Deno.writeTextFile(probe, "");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return `${dir} is not writable (${detail}) — the worker checkout is ` +
      `mounted read-only, so local branch maintenance belongs on the host`;
  }
  await Deno.remove(probe);
  return undefined;
}

export async function cleanupOrphanedLocalBranches(
  defaultBranch: string,
  options: GitCommandOptions = {},
  policy: { forceDeleteAgeDays?: number; nowFn?: () => number } = {},
): Promise<Result<CleanupResult>> {
  // Nothing below can succeed on a repository git cannot write, and every
  // failure it would hit is one this function discards (Issue #514).
  const blocker = await localBranchMaintenanceBlocker(options);
  if (blocker) {
    return {
      ok: true,
      value: { deletedCount: 0, skippedCount: 0, skippedReason: blocker },
    };
  }

  let deletedCount = 0;
  let skippedCount = 0;
  const forceAgeSeconds = (policy.forceDeleteAgeDays ??
    ORPHANED_BRANCH_FORCE_DELETE_AGE_DAYS) * 86400;
  const now = (policy.nowFn ?? (() => Math.floor(Date.now() / 1000)))();

  // Prune remote tracking references first
  await runGitCommand(["fetch", "--prune"], options);

  // Find local branches whose remote tracking branch is gone
  const branchResult = await runGitCommand(["branch", "-vv"], options);
  if (!branchResult.ok || branchResult.value.code !== 0) {
    return { ok: true, value: { deletedCount: 0, skippedCount: 0 } };
  }

  const lines = branchResult.value.stdout.split("\n");
  const deletedNames: string[] = [];
  for (const line of lines) {
    if (!line || !line.includes(": gone]")) continue;

    // Extract the branch name. `git branch -vv` prefixes the current
    // branch with `*` and a branch checked out in a linked worktree with
    // `+` (Issue #4306) — the old `[* ]` class left the `+` in place, so
    // the "branch" became a literal `+` and a phantom
    // `orphaned_local_delete` event fired every cycle.
    const branchName = line.replace(/^[*+ ]+/, "").split(/\s+/)[0];
    if (!branchName) continue;

    // Never delete the default branch
    if (branchName === defaultBranch) continue;

    // Count and report only real deletions (Issue #4306): the delete can
    // fail — branch checked out in a worktree, or unmerged — and the old
    // unconditional "ok" event both hid the failure and inflated the
    // count.
    const deleteResult = await runGitCommand(
      buildBranchDeleteArgs(branchName),
      options,
    );
    if (deleteResult.ok && deleteResult.value.code === 0) {
      deletedCount++;
      deletedNames.push(branchName);
      continue;
    }
    // `-d` refused — an unmerged tip, which is what a squash-merged branch
    // looks like locally (Issue #228). Force it only once the tip is old
    // enough to be abandoned by any measure.
    const tipResult = await runGitCommand(
      ["log", "-1", "--format=%ct", branchName, "--"],
      options,
    );
    const tipEpoch = tipResult.ok && tipResult.value.code === 0
      ? Number(tipResult.value.stdout.trim())
      : NaN;
    if (!Number.isFinite(tipEpoch) || now - tipEpoch < forceAgeSeconds) {
      skippedCount++;
      continue;
    }
    const forced = await runGitCommand(
      buildBranchDeleteArgs(branchName, true),
      options,
    );
    if (!forced.ok || forced.value.code !== 0) {
      skippedCount++;
      continue;
    }
    deletedCount++;
    deletedNames.push(
      `${branchName} (forced, tip ${
        Math.floor((now - tipEpoch) / 86400)
      }d old)`,
    );
  }

  // One summary event per invocation, not one per branch (Issue #4306):
  // the per-branch form produced ~20k routine journal lines in ten days,
  // drowning the escalations the journal exists to surface.
  if (deletedNames.length > 0) {
    await emitSelfHealEventAuto({
      module: "branch_cleanup",
      action: "orphaned_local_delete",
      reason: `deleted ${deletedNames.length} local branch(es) with gone ` +
        `remotes: ${summariseBranches(deletedNames)}`,
      result: "ok",
    });
  }

  return { ok: true, value: { deletedCount, skippedCount } };
}

/**
 * Delete remote branches for merged/closed PRs (Issue #468).
 *
 * Scans remote branches matching the worker's naming pattern (issue-*) and checks
 * whether the corresponding PR is merged or closed.
 *
 * @param repos - List of repositories in "owner/repo" format
 * @param githubUser - The GitHub username whose branches to check
 * @param cleanupOptions - Options with injected dependencies
 * @returns Result with cleanup counts
 */
export async function cleanupStaleRemoteBranches(
  repos: string[],
  githubUser: string,
  cleanupOptions: CleanupOptions = {},
): Promise<Result<CleanupResult>> {
  const ghFn = cleanupOptions.ghCommandFn ?? defaultGhCommand;
  let deletedCount = 0;
  let skippedCount = 0;

  if (repos.length === 0) {
    return { ok: true, value: { deletedCount: 0, skippedCount: 0 } };
  }

  staleRepos: for (const repo of repos) {
    // List remote branches matching issue-* pattern
    let remoteBranches: string[];
    try {
      const output = await ghFn([
        "api",
        `repos/${repo}/branches`,
        "--paginate",
        "--jq",
        '.[].name | select(startswith("issue-"))',
      ]);
      remoteBranches = output.trim().split("\n").filter((b) =>
        b && !b.startsWith("Warning:")
      );
    } catch (error) {
      const message = errorMessage(error);
      if (isCleanupRateLimit(message)) {
        logCleanupRateLimit(
          cleanupOptions.logger,
          `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
            `${repo} and later repos unchanged: ${message}`,
        );
        break staleRepos;
      }
      continue;
    }

    // Issue #1787: prefetch merged PRs by the worker once per repo so
    // the per-branch lookup below collapses into local list filtering.
    // The original `--head branch` query did not filter by author, but
    // worker-named `issue-*` branches are produced and merged by the
    // worker in normal flow, so the worker-author cache covers the
    // realistic cases. Falls back to the per-branch query when the
    // cache is absent or the branch is missing from the worker's
    // merged-PR list (preserving the old behaviour for human-merged
    // edge cases).
    // Every merged PR per name: an issue that needs several PRs reuses its
    // branch name, and the reused-name guard must see them all (PR #5705).
    let mergedByBranch: Map<string, number[]> | null = null;
    if (cleanupOptions.cache) {
      try {
        const merged = await fetchMergedPRsByUser(
          repo,
          githubUser,
          cleanupOptions.cache,
          50,
          ghFn,
        );
        mergedByBranch = new Map();
        for (const pr of merged) {
          const numbers = mergedByBranch.get(pr.headRefName) ?? [];
          numbers.push(pr.number);
          mergedByBranch.set(pr.headRefName, numbers);
        }
      } catch (error) {
        const message = errorMessage(error);
        if (isCleanupRateLimit(message)) {
          logCleanupRateLimit(
            cleanupOptions.logger,
            `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
              `${repo} and later repos unchanged: ${message}`,
          );
          break staleRepos;
        }
        mergedByBranch = null;
      }
    }

    const staleDeletedNames: string[] = [];
    // One per-repo success summary (Issue #4306), also flushed before a
    // rate-limit stop so deletions already made stay on the journal.
    const flushStaleSummary = async () => {
      if (staleDeletedNames.length === 0) return;
      await emitSelfHealEventAuto({
        module: "branch_cleanup",
        action: "stale_remote_delete",
        reason: `${repo}: deleted ${staleDeletedNames.length} stale remote ` +
          `branch(es): ${summariseBranches(staleDeletedNames)}`,
        result: "ok",
      }, cleanupOptions.workDir);
    };
    for (const branchName of remoteBranches) {
      if (!branchName) continue;

      // Same chokepoint as the merged-PR scan (Issue #3931): an `issue-*`
      // branch can still be the base of a stacked child PR, and deleting it
      // would make GitHub close that PR.
      const assessment = await assessRemoteBranchDeletion(
        repo,
        branchName,
        ghFn,
      );
      if (!assessment.safe) {
        skippedCount++;
        if (isCleanupRateLimit(assessment.reason)) {
          logCleanupRateLimit(
            cleanupOptions.logger,
            `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
              `${repo} and later repos unchanged: ${assessment.reason}`,
          );
          await flushStaleSummary();
          break staleRepos;
        }
        await emitSelfHealEventAuto({
          module: "branch_cleanup",
          action: "stale_remote_delete",
          reason: `${repo} branch ${branchName} not deleted: ` +
            assessment.reason,
          result: "skipped",
        }, cleanupOptions.workDir);
        continue;
      }

      // Check if there is a merged PR for this branch
      let mergedPrs: number[] = [];
      const cachedNums = mergedByBranch?.get(branchName);
      if (cachedNums !== undefined) {
        mergedPrs = cachedNums;
      } else if (cleanupOptions.cache) {
        // Issue #1796: per-branch lookup routes through `fetchPRsByBranch`
        // so even the human-merged edge case shares the iteration cache.
        let merged: Awaited<ReturnType<typeof fetchPRsByBranch>>;
        try {
          merged = await fetchPRsByBranch(
            repo,
            branchName,
            "merged",
            cleanupOptions.cache,
            ghFn,
            { throwOnError: true },
          );
        } catch (error) {
          const message = errorMessage(error);
          if (isCleanupRateLimit(message)) {
            logCleanupRateLimit(
              cleanupOptions.logger,
              `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
                `${repo} and later repos unchanged: ${message}`,
            );
            await flushStaleSummary();
            break staleRepos;
          }
          // Any other lookup failure leaves the branch for the next sweep,
          // as the uncached path does.
          continue;
        }
        mergedPrs = merged.map((pr) => pr.number);
      } else {
        try {
          const output = await ghFn([
            "pr",
            "list",
            "--repo",
            repo,
            "--state",
            "merged",
            "--head",
            branchName,
            "--json",
            "number",
            "--jq",
            ".[].number",
          ]);
          mergedPrs = output.split("\n").map((line) => line.trim())
            .filter((line) => /^\d+$/.test(line)).map(Number);
        } catch (error) {
          const message = errorMessage(error);
          if (isCleanupRateLimit(message)) {
            logCleanupRateLimit(
              cleanupOptions.logger,
              `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
                `${repo} and later repos unchanged: ${message}`,
            );
            await flushStaleSummary();
            break staleRepos;
          }
          continue;
        }
      }

      if (mergedPrs.length > 0) {
        // A merged PR on the name does not make the branch merged: a later
        // run of the same issue reuses it, and deleting it mid-run fails that
        // run's PR creation (GRQ-AutoTrader#6387).
        const current = await assessBranchStillAtMergedHead(
          repo,
          branchName,
          mergedPrs,
          ghFn,
        );
        if (!current.safe) {
          skippedCount++;
          if (isCleanupRateLimit(current.reason)) {
            logCleanupRateLimit(
              cleanupOptions.logger,
              `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
                `${repo} and later repos unchanged: ${current.reason}`,
            );
            await flushStaleSummary();
            break staleRepos;
          }
          await emitSelfHealEventAuto({
            module: "branch_cleanup",
            action: "stale_remote_delete",
            reason: `${repo} branch ${branchName} not deleted: ` +
              current.reason,
            result: "skipped",
          }, cleanupOptions.workDir);
          continue;
        }
        let apiDeleted = false;
        try {
          await ghFn([
            "api",
            "-X",
            "DELETE",
            `repos/${repo}/git/refs/heads/${branchName}`,
          ]);
          deletedCount++;
          apiDeleted = true;
        } catch (error) {
          const message = errorMessage(error);
          if (isCleanupRateLimit(message)) {
            logCleanupRateLimit(
              cleanupOptions.logger,
              `[branch-cleanup] rate-limit cool-down; stopping sweep with ` +
                `${repo} and later repos unchanged: ${message}`,
            );
            await flushStaleSummary();
            break staleRepos;
          }
          // Log failure but continue
        }
        // Successes aggregate into one per-repo summary (Issue #4306);
        // failures stay per-item.
        if (apiDeleted) {
          staleDeletedNames.push(branchName);
        } else {
          await emitSelfHealEventAuto({
            module: "branch_cleanup",
            action: "stale_remote_delete",
            reason: `${repo} branch ${branchName} (merged PR #${
              mergedPrs.join(", #")
            })`,
            result: "failed",
          }, cleanupOptions.workDir);
        }
      }
    }

    await flushStaleSummary();
  }

  return { ok: true, value: { deletedCount, skippedCount } };
}
