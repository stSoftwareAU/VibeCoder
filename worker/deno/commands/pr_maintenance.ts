/**
 * PR maintenance command (Issue #967, #1119, #1120).
 *
 * Command wrapper for the PR maintenance library.
 * Exposes PR scanning and maintenance operations as a Deno command,
 * including find-pr-comments-to-fix, find-failed-pr-checks, and
 * find-failed-ci-checks for shell delegation.
 *
 * Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { resolveActingGithubUser } from "../lib/acting_github_user.ts";
import { resolveFleetMaintenanceAuthorSet } from "../lib/fleet_authors.ts";
import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";
import {
  assertSafeGitRef,
  buildCheckoutArgs,
  buildFetchArgs,
} from "../lib/git_ref_args.ts";
import {
  ensureAutoMergeOnOpenPrs,
  extractIssueFromBranch,
  findFailedCiChecks,
  findFailedPrChecks,
  findPrCommentsToFix,
} from "../lib/pr_maintenance.ts";
import { resolveCiCheckStateDir } from "../lib/ci_check_state_dir.ts";
import {
  executePrBranchUpdates,
  isWorkerPr,
  makeGhPrStateFetcher,
  type PrBranchEntry,
  type PrBranchStateEntry,
  scanPrBranchUpdates,
} from "../lib/pr_branch_update.ts";
import { fetchPRBranchStateBatch } from "../lib/pr_branch_state.ts";
import {
  formatPrCommentToFix,
  type PrCommentToFix,
} from "../lib/pr_comments.ts";
import { type FailedCiCheck, formatFailedCheck } from "../lib/pr_ci_checks.ts";
import { createLogger } from "../lib/logger.ts";
import { runGhCommand } from "../lib/github.ts";
import { isAuthorisedCommenter } from "../lib/security.ts";
import { isRepoAllowed } from "../lib/config_validator.ts";
import { shuffleArray } from "../lib/array_utils.ts";
import { getRepoDefaultBranch } from "../lib/shell_helpers.ts";
import { enableAutoMerge } from "../lib/pr_auto_merge.ts";
import { directMergePr } from "../lib/direct_merge.ts";
import { getRepoConfig } from "../lib/repo_config.ts";
import { setupRepo } from "./git_operations.ts";
import {
  trialMergeDeliveredFixCheck,
  updatePrBranch,
} from "../lib/git_pull.ts";
import { runGitCommand } from "../lib/git_timeout.ts";
import { getWorkerUniqueId } from "../lib/worker_identity.ts";
import { resolveRunId } from "../lib/audit_journal.ts";
import { prBranchFailureStatePath } from "../lib/pr_branch_update_failure_streak.ts";
import { makeIsMergeQueueBase } from "../lib/merge_queue_runtime.ts";
import { requestReadyBranchUpdate } from "../lib/required_branch_checks_4613.ts";
import { fetchDeliveredFixOverlap } from "../lib/delivered_fix_overlap.ts";

// Re-export library functions for external use
export {
  extractIssueFromBranch,
  findFailedCiChecks,
  findFailedPrChecks,
  findPrCommentsToFix,
};
export { ensureAutoMergeOnOpenPrs } from "../lib/pr_maintenance.ts";
export {
  executePrBranchUpdates,
  scanPrBranchUpdates,
} from "../lib/pr_branch_update.ts";

/**
 * Parse repos argument from command args or config.
 */
function parseRepos(
  args: Record<string, unknown>,
  config: WorkerConfig,
): string[] {
  if (Array.isArray(args["repos"])) {
    return (args["repos"] as unknown[]).map(String);
  }
  if (typeof args["repos"] === "string") {
    try {
      return JSON.parse(args["repos"] as string) as string[];
    } catch {
      return (args["repos"] as string).split(",").map((r) => r.trim()).filter(
        Boolean,
      );
    }
  }
  return config.repos ?? [];
}

/**
 * The command, plus the environment seam it reads its identity through
 * (Issue #965).
 *
 * Declared as a widening of {@link Command} — the extra parameter is
 * optional and defaults to the process environment, so the registry and
 * `mod.ts` see the interface they always did.
 */
export interface PrMaintenanceCommand extends Command {
  execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
    env?: EnvLookup,
  ): Promise<CommandResult<PrCommentToFix | FailedCiCheck | null>>;
}

/** The pr-maintenance command. */
export const prMaintenanceCommand: PrMaintenanceCommand = {
  name: "pr-maintenance",
  description:
    "PR scanning and maintenance operations (Issue #967, #1119, #1120)",
  /**
   * @param args - The operation and its inputs.
   * @param config - The worker configuration.
   * @param env - Where the acting `GITHUB_USER` is read from when
   *   `--github-user` is absent (Issue #965). Defaults to the process
   *   environment, so shell callers are unchanged; a test states the
   *   identity instead of deleting the variable from the process.
   */
  async execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
    env: EnvLookup = processEnvLookup,
  ): Promise<CommandResult<PrCommentToFix | FailedCiCheck | null>> {
    const operation = String(args["operation"] ?? "");

    if (operation === "extract-issue-from-branch") {
      const branchName = String(args["branch-name"] ?? "");
      const issueNumber = extractIssueFromBranch(branchName);
      return {
        success: true,
        message: issueNumber ?? "",
      };
    }

    if (operation === "find-pr-comments-to-fix") {
      const githubUser = resolveActingGithubUser(args, env);
      const repos = parseRepos(args, config);

      if (!githubUser) {
        return {
          success: false,
          message: "Missing required argument: --github-user",
        };
      }

      if (repos.length === 0) {
        return {
          success: false,
          message: "No repositories configured",
        };
      }

      const logger = createLogger({
        debug: Deno.env.get("DEBUG") === "true",
      });

      const authorisedCommenters = config.authorisedCommenters ?? [];

      const result = await findPrCommentsToFix({
        githubUser,
        repos,
        logger,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: (author: string) =>
          isAuthorisedCommenter(author, authorisedCommenters),
        ghCommandFn: runGhCommand,
        shuffleRepos: shuffleArray,
        prAuthors: config.fleetPrAuthors ?? [],
        allowedAuthors: config.allowedAuthors ?? [],
      });

      if (!result.ok) {
        return { success: false, message: result.error.message };
      }

      if (!result.value) {
        return { success: false, message: "" };
      }

      return {
        success: true,
        message: formatPrCommentToFix(result.value),
        data: result.value,
      };
    }

    // --- find-failed-pr-checks (spelling check failures) — Issue #1120 ---
    if (operation === "find-failed-pr-checks") {
      const githubUser = resolveActingGithubUser(args, env);
      const repos = parseRepos(args, config);

      if (!githubUser) {
        return {
          success: false,
          message: "Missing required argument: --github-user",
        };
      }
      if (repos.length === 0) {
        return { success: false, message: "No repositories configured" };
      }

      const logger = createLogger({
        debug: Deno.env.get("DEBUG") === "true",
      });

      const result = await findFailedPrChecks({
        githubUser,
        repos,
        logger,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: () => true,
        ghCommandFn: runGhCommand,
        shuffleRepos: shuffleArray,
        prAuthors: config.fleetPrAuthors ?? [],
        allowedAuthors: config.allowedAuthors ?? [],
      });

      if (!result.ok) {
        return { success: false, message: result.error.message };
      }

      if (!result.value) {
        return { success: false, message: "" };
      }

      return {
        success: true,
        message: formatFailedCheck(result.value),
        data: result.value,
      };
    }

    // --- find-failed-ci-checks (non-spelling CI failures) — Issue #1120 ---
    if (operation === "find-failed-ci-checks") {
      const githubUser = resolveActingGithubUser(args, env);
      const repos = parseRepos(args, config);
      const maxRetries = Number(args["max-retries"] ?? 3);
      const stateDir = String(
        args["state-dir"] ?? Deno.env.get("CI_CHECK_STATE_DIR") ??
          resolveCiCheckStateDir(),
      );

      if (!githubUser) {
        return {
          success: false,
          message: "Missing required argument: --github-user",
        };
      }
      if (repos.length === 0) {
        return { success: false, message: "No repositories configured" };
      }

      const logger = createLogger({
        debug: Deno.env.get("DEBUG") === "true",
      });

      const result = await findFailedCiChecks({
        githubUser,
        repos,
        logger,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: () => true,
        ghCommandFn: runGhCommand,
        shuffleRepos: shuffleArray,
        maxRetries,
        stateDir,
        // Issue #1878: the parent of the per-repo clones, so this scan
        // drops aggregator checks exactly as the run loop's does. Empty
        // means no clone to read, and nothing is filtered.
        workDir: String(
          args["work-dir"] ?? config.workDir ?? Deno.env.get("WORK_DIR") ?? "",
        ),
        prAuthors: config.fleetPrAuthors ?? [],
        allowedAuthors: config.allowedAuthors ?? [],
        getDefaultBranch: async (repo: string) => {
          const branchResult = await getRepoDefaultBranch(repo);
          if (branchResult.ok) return branchResult.value;
          return "main";
        },
      });

      if (!result.ok) {
        return { success: false, message: result.error.message };
      }

      if (!result.value) {
        return { success: false, message: "" };
      }

      return {
        success: true,
        message: formatFailedCheck(result.value),
        data: result.value,
      };
    }

    // --- update-open-pr-branches (scan + execute) — Issue #1122, #1233 ---
    if (operation === "update-open-pr-branches") {
      const githubUser = resolveActingGithubUser(args, env);
      const repos = parseRepos(args, config);
      const workDir = String(
        args["work-dir"] ?? config.workDir ?? Deno.env.get("WORK_DIR") ?? "",
      );

      if (!githubUser) {
        return {
          success: false,
          message: "Missing required argument: --github-user",
        };
      }
      if (repos.length === 0) {
        return { success: false, message: "No repositories configured" };
      }

      const logger = createLogger({
        debug: Deno.env.get("DEBUG") === "true",
      });

      const getDefaultBranch = async (repo: string): Promise<string> => {
        const branchResult = await getRepoDefaultBranch(repo);
        if (branchResult.ok) return branchResult.value;
        return "main"; // allow-hardcoded-branch — fallback after dynamic detection
      };

      // Phase 1: Scan for PRs that need updating
      const scanResult = await scanPrBranchUpdates({
        repos,
        logger,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        getDefaultBranch,
        listPrs: async (repo: string): Promise<PrBranchEntry[]> => {
          try {
            const output = await runGhCommand([
              "pr",
              "list",
              "--repo",
              repo,
              "--state",
              "open",
              "--json",
              "number,headRefName,baseRefName,body",
              "--limit",
              "50",
            ]);
            const parsed: unknown = JSON.parse(output);
            if (!Array.isArray(parsed)) return [];
            return (parsed as Array<PrBranchEntry & { body?: string }>)
              .filter((pr) => isWorkerPr(pr.body, pr.headRefName))
              .map(({ number, headRefName, baseRefName }) => ({
                number,
                headRefName,
                baseRefName,
              }));
          } catch {
            return [];
          }
        },
        getBehindBy: async (
          repo: string,
          baseBranch: string,
          headBranch: string,
        ): Promise<number> => {
          const output = await runGhCommand([
            "api",
            `repos/${repo}/compare/${baseBranch}...${headBranch}`,
            "--jq",
            ".behind_by // 0",
          ]);
          return Number(output.trim()) || 0;
        },
        getMergeableStatus: async (
          repo: string,
          prNumber: number,
        ): Promise<string> => {
          const output = await runGhCommand([
            "pr",
            "view",
            String(prNumber),
            "--repo",
            repo,
            "--json",
            "mergeable",
            "--jq",
            ".mergeable",
          ]);
          return output.trim();
        },
        // Issue #4424: a base behind a merge queue is not updated for being
        // behind — the queue tests the PR against its future head.
        isMergeQueueBase: makeIsMergeQueueBase(runGhCommand),
        // Issue #1807: collapse 2N REST calls to one GraphQL call per
        // repo. On any failure return null so the scanner falls back
        // to the REST pair above.
        fetchBranchStateBatch: async (
          repo: string,
          prs: readonly PrBranchEntry[],
        ): Promise<Map<number, PrBranchStateEntry> | null> => {
          const result = await fetchPRBranchStateBatch(
            repo,
            prs.map((pr) => ({
              number: pr.number,
              baseRefName: pr.baseRefName || "main", // allow-hardcoded-branch — safe fallback
            })),
            runGhCommand,
          );
          if (!result.ok) {
            logger.debug(
              "PR branch-state batch fetch failed; falling back to REST",
              {
                repo,
                error: result.error.message,
              },
            );
            return null;
          }
          const out = new Map<number, PrBranchStateEntry>();
          for (const [num, state] of result.states) {
            out.set(num, {
              behindBy: state.behindBy,
              mergeable: state.mergeable,
              reviewDecision: state.reviewDecision,
            });
          }
          return out;
        },
      });

      if (!scanResult.ok) {
        return { success: false, message: scanResult.error.message };
      }

      const { actions, skippedCount: scanSkipped } = scanResult.value;

      if (actions.length === 0) {
        return {
          success: true,
          message:
            `PR branch update complete: 0 updated, ${scanSkipped} already current, 0 failed (Issue #379)`,
          data: {
            updatedCount: 0,
            skippedCount: scanSkipped,
            failedCount: 0,
            details: [],
          } as unknown as PrCommentToFix,
        };
      }

      // Phase 2: Execute updates (Issue #1233, #1281)
      const workerId = getWorkerUniqueId(config.workerName);
      const execResult = await executePrBranchUpdates(actions, {
        workDir,
        baseRefreshSource: "pr-maintenance",
        baseRefreshCounterDir: workDir,
        logger,
        workerId,
        // Issue #335: count consecutive failures per (repo, branch) so a
        // branch that can never be updated is escalated once instead of
        // retried at WARNING on every cycle.
        failureStreak: {
          statePath: prBranchFailureStatePath(workDir),
          cycleId: resolveRunId(),
          ghFn: (args: string[]) => runGhCommand(args),
        },
        // Issue #386: re-check the PR is still open at the point of the push,
        // so a PR that merged inside the scan→push window is a no-op rather
        // than a `(stale info)` push failure.
        getPrState: makeGhPrStateFetcher(runGhCommand),
        // Issue #4613: behind-only refreshes share the strict-base readiness
        // policy and persisted per-base owner across maintenance lanes.
        requestReadyRefresh: (repo, prNumber, base) =>
          requestReadyBranchUpdate(
            repo,
            prNumber,
            runGhCommand,
            base,
            undefined,
            undefined,
            {
              // The command's own loaded identity (host user, fleet authors,
              // service accounts), so `CONFIG_FILE`-only hosts need no re-read.
              fleetAuthors: resolveFleetMaintenanceAuthorSet({
                githubUser,
                fleetPrAuthors: config.fleetPrAuthors ?? [],
                serviceAccounts: config.serviceAccounts ?? [],
              }),
            },
            "pr-maintenance",
            workDir || undefined,
          ),
        // Issue #5691: a behind PR overlapping a fix the base delivered (or
        // uncheckable) must pass a local, no-push trial merge checked by the
        // delivered-fix guard before update-branch runs.
        deliveredFixOverlap: (repo, base, head) =>
          fetchDeliveredFixOverlap(repo, base, head, runGhCommand),
        trialMergeDeliveredFixCheck: async (
          { repoPath, branchName, baseBranch, defaultBranch },
        ) => {
          const verdict = await trialMergeDeliveredFixCheck(
            branchName,
            baseBranch,
            { cwd: repoPath },
          );
          // Restore the default branch regardless of the trial's outcome, as
          // performBranchUpdate does, so the clone is not left detached.
          await runGitCommand(buildCheckoutArgs(defaultBranch), {
            cwd: repoPath,
          });
          return verdict;
        },
        setupRepo: async (repo: string, wd: string) => {
          const cmdResult = await setupRepo(repo, wd);
          if (!cmdResult.success) {
            return { ok: false as const, error: new Error(cmdResult.message) };
          }
          return { ok: true as const, value: cmdResult.message };
        },
        getDefaultBranch,
        performBranchUpdate: async (params: {
          repoPath: string;
          branchName: string;
          baseBranch: string;
          defaultBranch: string;
        }) => {
          const gitOptions = { cwd: params.repoPath };

          // Refuse an option-injecting ref before any git runs (Issue #12):
          // the PR head branch is attacker-controlled and can begin with a
          // dash, which git would parse as an option, not a ref.
          try {
            assertSafeGitRef(params.branchName, "PR head branch name");
            assertSafeGitRef(params.baseBranch, "PR base branch name");
          } catch (err) {
            return {
              ok: false as const,
              error: err instanceof Error ? err : new Error(String(err)),
            };
          }

          const fetchBase = await runGitCommand(
            buildFetchArgs("origin", params.baseBranch),
            gitOptions,
          );
          if (!fetchBase.ok || fetchBase.value.code !== 0) {
            return {
              ok: false as const,
              error: new Error(
                `Failed to fetch base branch '${params.baseBranch}'`,
              ),
            };
          }

          // Update the PR branch (merge base in + plain push, Issue #2807). It checks the branch
          // out at its remote head itself (Issue #211), so this pass never
          // judges the PR by whatever the shared clone's local branch holds.
          const updateResult = await updatePrBranch(
            params.branchName,
            params.baseBranch,
            gitOptions,
          );

          // Restore default branch regardless of update outcome
          await runGitCommand(
            buildCheckoutArgs(params.defaultBranch),
            gitOptions,
          );

          return updateResult;
        },
      });

      if (!execResult.ok) {
        return { success: false, message: execResult.error.message };
      }

      const {
        updatedCount,
        failedCount,
        lockedCount,
        mergedCount = 0,
        contendedCount = 0,
        details,
      } = execResult.value;
      const totalSkipped = scanSkipped;

      const lockedSuffix = lockedCount > 0
        ? `, ${lockedCount} locked by another worker`
        : "";
      // Issue #386: a PR that merged mid-cycle is reported on its own, never
      // folded into "failed" — a real push failure has to stay visible.
      const mergedSuffix = mergedCount > 0
        ? `, ${mergedCount} merged mid-update`
        : "";
      // Issue #394: a PR left alone because another lane held this host's
      // clone is reported as deferred, never as failed.
      const contendedSuffix = contendedCount > 0
        ? `, ${contendedCount} deferred (clone held by another lane)`
        : "";
      return {
        success: true,
        message:
          `PR branch update complete: ${updatedCount} updated, ${totalSkipped} already current, ${failedCount} failed${lockedSuffix}${mergedSuffix}${contendedSuffix} (Issue #379)`,
        data: {
          updatedCount,
          skippedCount: totalSkipped,
          failedCount,
          lockedCount,
          mergedCount,
          contendedCount,
          details,
        } as unknown as PrCommentToFix,
      };
    }

    // --- ensure-auto-merge-on-open-prs — Issue #1234 ---
    if (operation === "ensure-auto-merge-on-open-prs") {
      const githubUser = resolveActingGithubUser(args, env);
      const repos = parseRepos(args, config);
      const needsScreenshotLabel = String(
        args["needs-screenshot-label"] ??
          Deno.env.get("NEEDS_SCREENSHOT_LABEL") ?? "needs-screenshot",
      );

      if (!githubUser) {
        return {
          success: false,
          message: "Missing required argument: --github-user",
        };
      }
      if (repos.length === 0) {
        return { success: false, message: "No repositories configured" };
      }

      const logger = createLogger({
        debug: Deno.env.get("DEBUG") === "true",
      });

      const repoConfigs = config.repoConfig;

      const result = await ensureAutoMergeOnOpenPrs({
        githubUser,
        baseRefreshCounterDir: config.workDir || undefined,
        repos,
        logger,
        isRepoAllowed: (repo: string) => isRepoAllowed(repos, repo),
        isAuthorisedCommenter: () => true,
        ghCommandFn: runGhCommand,
        prAuthors: config.fleetPrAuthors ?? [],
        allowedAuthors: config.allowedAuthors ?? [],
        getRepoConfig: (repo: string, key: string) =>
          getRepoConfig(repoConfigs, repo, key as "skipAutoMerge"),
        enableAutoMergeFn: async (
          repo: string,
          prNumber: number,
          headRefName?: string,
        ) => {
          const autoMergeResult = await enableAutoMerge({
            repo,
            prNumber,
            headRefName,
            ghCommandFn: runGhCommand,
            log: (message: string) => logger.warn(message),
            // Issue #1082: tells a genuine review from a sibling's approval.
            fleetAuthors: resolveFleetMaintenanceAuthorSet({
              githubUser,
              fleetPrAuthors: config.fleetPrAuthors ?? [],
              serviceAccounts: config.serviceAccounts ?? [],
            }),
          });
          return {
            result: autoMergeResult.result,
            message: autoMergeResult.message,
            deferral: autoMergeResult.deferral,
          };
        },
        directMergeFn: async (repo: string, prNumber: number) => {
          // The pre-merge backstop gate inside directMergePr re-checks CI
          // status and branch freshness (Issue #2582), so the redundant
          // pre-check here is removed. The outcome is returned so the scan
          // can update a stale branch or retry a blocked merge rather
          // than swallowing the failure (Issue #3584).
          const merge = await directMergePr(repo, prNumber, runGhCommand);
          if (!merge.ok) {
            return { kind: "merge_error", message: merge.error.message };
          }
          if (merge.value.merged) {
            return { kind: "landed" };
          }
          logger.info(
            `Deferring direct-merge of PR #${prNumber} in ${repo}: ${
              merge.value.blocked ?? "checks_pending"
            } (Issue #2582)`,
          );
          return { kind: merge.value.blocked ?? "checks_pending" };
        },
        needsScreenshotLabel,
      });

      if (!result.ok) {
        return { success: false, message: result.error.message };
      }

      const { enabledCount, skippedCount, failedCount } = result.value;
      return {
        success: true,
        message:
          `Auto-merge scan complete: enabled=${enabledCount} skipped=${skippedCount} failed=${failedCount}`,
        data: result.value as unknown as PrCommentToFix,
      };
    }

    return {
      success: false,
      message:
        `Unknown operation: ${operation}. Valid: extract-issue-from-branch, find-pr-comments-to-fix, find-failed-pr-checks, find-failed-ci-checks, update-open-pr-branches, ensure-auto-merge-on-open-prs`,
    };
  },
};
