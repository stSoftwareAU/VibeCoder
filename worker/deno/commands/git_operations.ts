/**
 * Git operations command for the Vibe Coder worker (Issue #912).
 *
 * Unified command for all git operations, callable from shell via the Deno CLI (`deno run mod.ts <command>`).
 * Replaces worker/shared/git_operations.sh and worker/shared/git_timeout.sh.
 *
 * Sub-operations (--operation):
 *   - create-branch-name: Create a sanitised branch name from an issue title
 *   - create-milestone-branch-name: Create a sanitised milestone branch name
 *   - is-protected-branch: Check if a branch is protected from force-push
 *   - create-feature-branch: Create a feature branch from a base branch
 *   - ensure-milestone-branch: Ensure a milestone branch exists on remote
 *   - recover-git-state: Recover from broken git states (detached HEAD, etc.)
 *   - setup-repo: Clone or update a repository for work
 *   - sync-feature-branch: Sync a feature branch with the default branch
 *   - sync-milestone-branch: Sync a milestone branch with the default branch
 *   - ensure-default-branch-current: Fetch and update local default branch
 *   - push-unpushed-commits: Push any local commits not yet on remote
 *   - detect-push-rejection: Check if push output indicates rejection
 *   - detect-existing-pr: Extract PR URL from gh error output
 *   - find-open-pr: Find an open PR for a branch
 *   - recover-existing-pr: Recover gracefully when a PR already exists
 *   - recover-push-rejection: Fetch, merge, and retry a plain push
 *   - resolve-rebase-conflicts: Resolve merge conflicts during rebase
 *   - validate-repo-state: Pre-Claude repository state validation
 *   - update-pr-branch: Update a PR branch to be current with its base
 *   - ensure-pr-mergeable: Check PR mergeability and resolve conflicts
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Command, CommandResult, Result, WorkerConfig } from "../types.ts";
import {
  createBranchName,
  createFeatureBranchFromBase,
  createMilestoneBranchName,
  ensureMilestoneBranchExists,
  isProtectedBranch,
} from "../lib/git_branch.ts";
import { recoverGitState } from "../lib/git_state_recovery.ts";
import {
  detectExistingPr,
  detectPushRejection,
  ensureDefaultBranchCurrent,
  findOpenPrForBranch,
  pushUnpushedCommits,
  recoverExistingPr,
} from "../lib/git_push.ts";
import { recoverFromPushRejection } from "../lib/git_push_recovery.ts";
import { resolveRebaseConflicts } from "../lib/git_conflict_resolution.ts";
import { validateRepoState } from "../lib/git_repo_validation.ts";
import {
  ensurePrMergeable,
  syncFeatureBranchWithDefault,
  syncMilestoneBranchWithDefault,
  updatePrBranch,
} from "../lib/git_pull.ts";
import { type GitCommandOptions, runGitCommand } from "../lib/git_timeout.ts";
import {
  checkCloneOwnership,
  discardBrokenClone,
  probeCorruptClone,
} from "../lib/broken_clone.ts";
import { clearAbandonedIndexLock } from "../lib/lane_worktree.ts";
import {
  isCloneCorruption,
  recoverCorruptClone,
} from "../lib/corrupt_clone_recovery.ts";
import { cleanWorkingTree } from "../lib/ignored_path_clean.ts";
import {
  assertSafeRefComponent,
  buildCheckoutArgs,
} from "../lib/git_ref_args.ts";
import { requireDiskSpaceForGitOperation } from "../lib/disk_space.ts";
import { OPERATIONAL_DEFAULTS } from "../lib/config_defaults.ts";
import { getSessionStorePath, restoreSession } from "../lib/session_manager.ts";
import {
  compactSession,
  measureSessionSize,
} from "../lib/session_compaction.ts";
import { isLocalDefaultBranchUpToDate } from "../lib/remote_sha_cache.ts";
import { ensureAllBranchesFetchRefspec } from "../lib/git_fetch_refspec.ts";
import { spawnGh } from "../lib/gh_spawn.ts";

/** Helper to convert unknown to number. */
function toNumber(value: unknown, fallback: number): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const n = parseInt(value, 10);
    return isNaN(n) ? fallback : n;
  }
  return fallback;
}

/**
 * Build the argument list for the primary shallow `gh repo clone` invocation
 * used by `setupRepo()` (Issue #1503).
 *
 * The worker clones each target repo shallow (only the tip of each branch) to
 * save disk and network. `--no-single-branch` is essential: it instructs git
 * to keep remote-tracking refs for every branch so feature/milestone branches
 * remain accessible via `origin/<branch>`. History-dependent operations (e.g.,
 * commit-range logs, merges, rebases) deepen on demand via
 * `ensureHistoryDepth()` from `lib/git_history.ts`.
 *
 * The leading `--` separates gh-level flags from flags forwarded to
 * `git clone` by the gh CLI.
 */
export function buildShallowCloneArgs(
  repo: string,
  repoPath: string,
): string[] {
  return [
    "repo",
    "clone",
    repo,
    repoPath,
    "--",
    "--depth=1",
    "--no-single-branch",
  ];
}

/** The only git environment keys a caller may pass (Issue #5371). */
const SHIELD_ENV_KEYS: readonly string[] = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
];

/** Why a caller's `env` is refused, or undefined when it is an allowed shield env. */
function refuseShieldEnv(value: unknown): string | undefined {
  const isPlainObject = typeof value === "object" && value !== null &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
  if (!isPlainObject) {
    return `Refused env: expected an object with only ${
      SHIELD_ENV_KEYS.join(", ")
    } keys`;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (!SHIELD_ENV_KEYS.includes(key)) {
      return `Refused env key '${key}': only ${
        SHIELD_ENV_KEYS.join(", ")
      } may be passed`;
    }
    if (typeof val !== "string") {
      return `Refused env key '${key}': its value must be a string`;
    }
  }
  return undefined;
}

export const gitOperationsCommand: Command = {
  name: "git-operations",
  description:
    "Git operations: branch, push, pull, recovery, validation (Issue #912)",

  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult> {
    const operation = String(args["operation"] ?? "");
    const cwd = args["cwd"] ? String(args["cwd"]) : undefined;
    // Issue #5371: shuts out host git config; anything wider is refused, before any git runs.
    const envRefusal = args["env"] === undefined
      ? undefined
      : refuseShieldEnv(args["env"]);
    if (envRefusal) return { success: false, message: envRefusal };
    const env = args["env"] as Record<string, string> | undefined;
    const gitOptions: GitCommandOptions = {
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    };

    switch (operation) {
      case "create-branch-name": {
        const issueNumber = toNumber(args["issue-number"], 0);
        const issueTitle = String(args["issue-title"] ?? "");
        if (!issueNumber || !issueTitle) {
          return {
            success: false,
            message:
              "Missing required arguments: --issue-number, --issue-title",
          };
        }
        const name = createBranchName(issueNumber, issueTitle);
        return { success: true, message: name };
      }

      case "create-milestone-branch-name": {
        const milestoneTitle = String(args["milestone-title"] ?? "");
        if (!milestoneTitle) {
          return {
            success: false,
            message: "Missing required argument: --milestone-title",
          };
        }
        const name = createMilestoneBranchName(milestoneTitle);
        return { success: true, message: name };
      }

      case "is-protected-branch": {
        const branchName = String(args["branch-name"] ?? "");
        if (!branchName) {
          return {
            success: false,
            message: "Missing required argument: --branch-name",
          };
        }
        const isProtected = isProtectedBranch(branchName);
        return {
          success: true,
          message: isProtected ? "true" : "false",
          data: { protected: isProtected },
        };
      }

      case "create-feature-branch": {
        const branchName = String(args["branch-name"] ?? "");
        const baseBranch = String(args["base-branch"] ?? "");
        if (!branchName || !baseBranch) {
          return {
            success: false,
            message: "Missing required arguments: --branch-name, --base-branch",
          };
        }
        const result = await createFeatureBranchFromBase(
          branchName,
          baseBranch,
          gitOptions,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "ensure-milestone-branch": {
        const milestoneBranch = String(args["milestone-branch"] ?? "");
        const defaultBranch = String(args["default-branch"] ?? "");
        if (!milestoneBranch || !defaultBranch) {
          return {
            success: false,
            message:
              "Missing required arguments: --milestone-branch, --default-branch",
          };
        }
        // Issue #3910: this path must never fall back to the default
        // branch. A failure is reported as a failure, carrying the
        // underlying git stderr so the caller can name the cause.
        const result = await ensureMilestoneBranchExists(
          milestoneBranch,
          defaultBranch,
          gitOptions,
          ensureDefaultBranchCurrent,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "recover-git-state": {
        const defaultBranch = String(args["default-branch"] ?? "");
        if (!defaultBranch) {
          return {
            success: false,
            message: "Missing required argument: --default-branch",
          };
        }
        const result = await recoverGitState(defaultBranch, gitOptions);
        if (!result.ok) {
          return { success: false, message: result.error.message };
        }
        const { actions } = result.value;
        return {
          success: true,
          message: actions.length > 0
            ? actions.join("\n")
            : "No recovery needed",
          data: { actions },
        };
      }

      case "setup-repo": {
        const repo = String(args["repo"] ?? "");
        const workDir = String(args["work-dir"] ?? "");
        if (!repo || !workDir) {
          return {
            success: false,
            message: "Missing required arguments: --repo, --work-dir",
          };
        }
        return await setupRepo(repo, workDir);
      }

      case "sync-feature-branch": {
        const branchName = String(args["branch-name"] ?? "");
        const defaultBranch = String(args["default-branch"] ?? "");
        if (!branchName || !defaultBranch) {
          return {
            success: false,
            message:
              "Missing required arguments: --branch-name, --default-branch",
          };
        }
        const result = await syncFeatureBranchWithDefault(
          branchName,
          defaultBranch,
          gitOptions,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "sync-milestone-branch": {
        const milestoneBranch = String(args["milestone-branch"] ?? "");
        const defaultBranch = String(args["default-branch"] ?? "");
        if (!milestoneBranch || !defaultBranch) {
          return {
            success: false,
            message:
              "Missing required arguments: --milestone-branch, --default-branch",
          };
        }
        const result = await syncMilestoneBranchWithDefault(
          milestoneBranch,
          defaultBranch,
          gitOptions,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value.message : result.error.message,
        };
      }

      case "ensure-default-branch-current": {
        const defaultBranch = String(args["default-branch"] ?? "");
        if (!defaultBranch) {
          return {
            success: false,
            message: "Missing required argument: --default-branch",
          };
        }
        const result = await ensureDefaultBranchCurrent(
          defaultBranch,
          gitOptions,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "push-unpushed-commits": {
        const branchName = String(args["branch-name"] ?? "");
        if (!branchName) {
          return {
            success: false,
            message: "Missing required argument: --branch-name",
          };
        }
        const result = await pushUnpushedCommits(branchName, gitOptions);
        if (!result.ok) {
          return { success: false, message: result.error.message };
        }
        return {
          success: true,
          message: result.value > 0
            ? `Successfully pushed ${result.value} commit(s) to origin`
            : "No unpushed commits — branch is up to date with origin",
          data: { commitsPushed: result.value },
        };
      }

      case "detect-push-rejection": {
        const pushOutput = String(args["push-output"] ?? "");
        const rejected = detectPushRejection(pushOutput);
        return {
          success: true,
          message: rejected ? "true" : "false",
          data: { rejected },
        };
      }

      case "detect-existing-pr": {
        const errorOutput = String(args["error-output"] ?? "");
        const prUrl = detectExistingPr(errorOutput);
        return {
          success: true,
          message: prUrl ?? "",
          data: { prUrl },
        };
      }

      case "find-open-pr": {
        const repo = String(args["repo"] ?? "");
        const branchName = String(args["branch-name"] ?? "");
        if (!repo || !branchName) {
          return {
            success: false,
            message: "Missing required arguments: --repo, --branch-name",
          };
        }
        const result = await findOpenPrForBranch(repo, branchName);
        if (!result.ok) {
          return { success: false, message: result.error.message };
        }
        return {
          success: true,
          message: result.value ?? "",
          data: { prUrl: result.value },
        };
      }

      case "recover-existing-pr": {
        const repo = String(args["repo"] ?? "");
        const issueNumber = toNumber(args["issue-number"], 0);
        const prUrl = String(args["pr-url"] ?? "");
        const prBody = args["pr-body"] ? String(args["pr-body"]) : undefined;
        if (!repo || !issueNumber || !prUrl) {
          return {
            success: false,
            message:
              "Missing required arguments: --repo, --issue-number, --pr-url",
          };
        }
        const result = await recoverExistingPr(
          repo,
          issueNumber,
          prUrl,
          prBody,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "recover-push-rejection": {
        const branchName = String(args["branch-name"] ?? "");
        if (!branchName) {
          return {
            success: false,
            message: "Missing required argument: --branch-name",
          };
        }
        const result = await recoverFromPushRejection(branchName, gitOptions);
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "resolve-rebase-conflicts": {
        const result = await resolveRebaseConflicts(gitOptions);
        if (!result.ok) {
          return { success: false, message: result.error.message };
        }
        return {
          success: true,
          message:
            `Resolved ${result.value.filesResolved} file(s) in ${result.value.rounds} round(s)`,
          data: result.value,
        };
      }

      case "validate-repo-state": {
        const featureBranch = String(args["feature-branch"] ?? "");
        const baseBranch = String(args["base-branch"] ?? "");
        const attemptRecovery = args["attempt-recovery"] === true ||
          args["attempt-recovery"] === "true";
        if (!featureBranch || !baseBranch) {
          return {
            success: false,
            message:
              "Missing required arguments: --feature-branch, --base-branch",
          };
        }
        const result = await validateRepoState(
          featureBranch,
          baseBranch,
          attemptRecovery,
          gitOptions,
        );
        if (!result.ok) {
          return { success: false, message: result.error.message };
        }
        const { valid, actions, warnings, errorCode } = result.value;
        return {
          success: valid,
          message: valid
            ? "Repository state validation passed"
            : `Repository state validation failed (error code: ${errorCode})`,
          data: { valid, actions, warnings, errorCode },
        };
      }

      case "update-pr-branch": {
        const branchName = String(args["branch-name"] ?? "");
        const baseBranch = String(args["base-branch"] ?? "");
        if (!branchName || !baseBranch) {
          return {
            success: false,
            message: "Missing required arguments: --branch-name, --base-branch",
          };
        }
        const result = await updatePrBranch(branchName, baseBranch, gitOptions);
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      case "ensure-pr-mergeable": {
        const repo = String(args["repo"] ?? "");
        const prNumber = toNumber(args["pr-number"], 0);
        const branchName = String(args["branch-name"] ?? "");
        const baseBranch = String(args["base-branch"] ?? "");
        if (!repo || !prNumber || !branchName || !baseBranch) {
          return {
            success: false,
            message:
              "Missing required arguments: --repo, --pr-number, --branch-name, --base-branch",
          };
        }
        const result = await ensurePrMergeable(
          repo,
          prNumber,
          branchName,
          baseBranch,
          gitOptions,
        );
        return {
          success: result.ok,
          message: result.ok ? result.value : result.error.message,
        };
      }

      default:
        return {
          success: false,
          message:
            `Unknown git operation: '${operation}'. Use --operation with one of: create-branch-name, create-milestone-branch-name, is-protected-branch, create-feature-branch, ensure-milestone-branch, recover-git-state, setup-repo, sync-feature-branch, sync-milestone-branch, ensure-default-branch-current, push-unpushed-commits, detect-push-rejection, detect-existing-pr, find-open-pr, recover-existing-pr, recover-push-rejection, resolve-rebase-conflicts, validate-repo-state, update-pr-branch, ensure-pr-mergeable`,
        };
    }
  },
};

/**
 * Where a clone's default-branch cache lives (Issue #1652):
 * `<git common dir>/vibe/default_branch` — `.git/vibe/default_branch` in the
 * shared clone, and the same file for every lane worktree linked to it.
 *
 * It used to be `.vibe_default_branch` at the root of the working tree. A
 * file in the tree is a file the repository can commit (three monitored
 * repositories had) and a file `git add -A` stages, which is how the
 * merge-conflict pass's final-mile commit came to be refused by the
 * pre-commit safety gate on GRQ-AutoTrader#58 (Issue #1644). Inside the git
 * directory it can be neither committed nor staged, and — because the read
 * happens before `reset --hard` — a repository can no longer plant the value
 * the worker checks out (Issue #1269 stays closed by construction, and the
 * `assertSafeRefComponent` check stays as defence in depth).
 *
 * Resolved through git rather than assumed to be `${repoPath}/.git`, so a
 * lane worktree (whose `.git` is a file pointing at the clone) shares the
 * clone's cache instead of getting one of its own.
 *
 * @param repoPath - The clone or worktree
 * @returns The cache file's absolute path, or `null` when the git directory
 *   could not be resolved (not a repository, or git refused)
 */
export async function defaultBranchCachePath(
  repoPath: string,
): Promise<string | null> {
  const result = await runGitCommand(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: repoPath },
  );
  if (!result.ok || result.value.code !== 0) return null;
  const gitDir = result.value.stdout.trim();
  if (gitDir.length === 0) return null;
  return `${gitDir}/vibe/default_branch`;
}

/**
 * Read the cached default branch from the clone's git directory (Issue #1652).
 *
 * @returns The trimmed cached value, or `""` when there is no cache
 */
async function readDefaultBranchCache(repoPath: string): Promise<string> {
  const path = await defaultBranchCachePath(repoPath);
  if (path === null) return "";
  try {
    return (await Deno.readTextFile(path)).trim();
  } catch {
    return "";
  }
}

/**
 * Write the default branch into the clone's git directory (Issue #1652),
 * creating `vibe/` when absent. A write that fails is reported with the path
 * rather than swallowed: the next run would otherwise silently lose the
 * cache and nobody would know why.
 */
async function writeDefaultBranchCache(
  repoPath: string,
  defaultBranch: string,
): Promise<Result<void>> {
  const path = await defaultBranchCachePath(repoPath);
  if (path === null) {
    return {
      ok: false,
      error: new Error(
        `Could not resolve the git directory of ${repoPath} to store the ` +
          `default-branch cache (Issue #1652)`,
      ),
    };
  }
  try {
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(path, defaultBranch);
    return { ok: true, value: undefined };
  } catch (error) {
    return {
      ok: false,
      error: new Error(
        `Could not write the default-branch cache ${path}: ${
          error instanceof Error ? error.message : String(error)
        } (Issue #1652)`,
      ),
    };
  }
}

/**
 * Classify a `runGitCommand` outcome as clone corruption (Issue #2957).
 *
 * A failed reset/checkout/fetch during the reuse path can mean many things;
 * only the subset `isCloneCorruption` recognises (e.g. a bad object/ref) is
 * worth moving the clone aside for, so every other failure keeps today's
 * behaviour of being logged/ignored by its caller.
 *
 * @returns the combined git output when it is clone corruption, else `null`.
 */
function classifyGitCorruption(
  result: Result<{ code: number; stdout: string; stderr: string }>,
): string | null {
  if (!result.ok || result.value.code === 0) return null;
  const combined = `${result.value.stdout}\n${result.value.stderr}`;
  return isCloneCorruption(combined) ? combined : null;
}

/**
 * Setup a repository for work (clone or update).
 *
 * This operation orchestrates multiple git commands and side effects.
 *
 * @param repo - Repository in "owner/repo" format
 * @param workDir - Directory where repos are cloned
 * @returns CommandResult with the repo path
 */
export async function setupRepo(
  repo: string,
  workDir: string,
  ownershipCheck: (path: string) => Promise<string | null> =
    checkCloneOwnership,
  git: typeof runGitCommand = runGitCommand,
): Promise<CommandResult> {
  const repoName = repo.split("/").pop() ?? repo;
  const repoPath = `${workDir}/${repoName}`;

  // Defence in depth (Issue #2692): reject any slug whose derived path
  // would escape WORK_DIR before running destructive git commands. The
  // tightened REPO_SLUG_PATTERN already rejects `..`/dot-only segments at
  // the config/add-repo boundary, but setupRepo() is the choke-point that
  // runs `git reset --hard` / `git clean -fd`, so it re-asserts the
  // invariant rather than trusting upstream validation.
  if (
    repoName === "" || repoName === "." || repoName === ".." ||
    repoName.includes("/") || repoName.includes("\\")
  ) {
    return {
      success: false,
      message: `Refusing to set up repo with unsafe path segment ` +
        `"${repoName}" derived from slug "${repo}".`,
    };
  }

  const ownershipError = await ownershipCheck(repoPath);
  if (ownershipError) return { success: false, message: ownershipError };

  // A directory left by an interrupted clone holds no repository: every git
  // call in it dies at the filesystem boundary, wedging each run at setup.
  // Discard it so the clone below starts afresh (Issue #2848).
  const discarded = await discardBrokenClone(repoPath);
  if (!discarded.ok) {
    return { success: false, message: discarded.error.message };
  }

  // A clone whose `.git` directory is present but corrupt (e.g. a garbage
  // `.git/config` line) fails every git call before setup ever reaches the
  // reuse logic below. Move it aside and re-clone, at most once per repo per
  // 24 h per host (Issue #2957) — a healthy clone is never touched.
  let recoveryAside: string | null = null;
  let preProbe: string | null;
  try {
    preProbe = await probeCorruptClone(repoPath);
  } catch (error) {
    return { success: false, message: String(error) };
  }
  if (preProbe !== null) {
    const recovered = await recoverCorruptClone(
      repo,
      repoPath,
      workDir,
      preProbe,
    );
    if (!recovered.ok) {
      return { success: false, message: recovered.error.message };
    }
    recoveryAside = recovered.value;
  }

  // Check if repo directory exists
  try {
    const stat = await Deno.stat(repoPath);
    if (stat.isDirectory) {
      const reuseError = ownershipCheck === checkCloneOwnership
        ? await checkCloneOwnership(repoPath, undefined, undefined, true)
        : await ownershipCheck(repoPath);
      if (reuseError) return { success: false, message: reuseError };
      // An abandoned lock fails every reset and checkout below (Issue #6166).
      await clearAbandonedIndexLock(`${repoPath}/.git`);
      // Update existing repo
      const defaultBranchResult = await git(
        ["symbolic-ref", "refs/remotes/origin/HEAD"],
        { cwd: repoPath },
      );
      let defaultBranch = "main"; // allow-hardcoded-branch — fallback after git symbolic-ref
      if (defaultBranchResult.ok && defaultBranchResult.value.code === 0) {
        const ref = defaultBranchResult.value.stdout.trim();
        defaultBranch = ref.replace("refs/remotes/origin/", "");
      }

      // Read the cached default branch if available. It lives in the clone's
      // git directory (`.git/vibe/default_branch`, Issue #1652), never in the
      // working tree — so a repository cannot commit the value the worker
      // reads (Issue #1269) and `git add -A` cannot stage it (Issue #1644).
      // The value is still validated as a ref component before it can reach
      // `git checkout` as a positional: defence in depth costs one call.
      const cached = await readDefaultBranchCache(repoPath);
      if (cached) {
        try {
          assertSafeRefComponent(cached, "cached default branch");
          defaultBranch = cached;
        } catch (error) {
          // Ignore the bad cache rather than latch on it; `defaultBranch`
          // still holds the value `git symbolic-ref` derived above, and the
          // rewrite at the end of this setup replaces the file.
          console.error(
            `[setup-repo] SECURITY (Issue #1269): ignoring ` +
              `${await defaultBranchCachePath(repoPath)} — ` +
              `${error instanceof Error ? error.message : String(error)}. ` +
              `Falling back to '${defaultBranch}'.`,
          );
        }
      }

      // Recover from broken git states (Issue #467)
      await recoverGitState(defaultBranch, { cwd: repoPath });

      const resetHeadResult = await git(["reset", "--hard", "HEAD"], {
        cwd: repoPath,
      });
      // Issue #1443: the clean also erases the ignored directories that carry
      // executable content (`node_modules/`, `.venv/`, `target/`, …), so a
      // previous run cannot leave something behind for this one to execute.
      // Pure download caches are left warm — see `ignored_path_clean.ts`.
      // A clean that could not do that refuses the setup rather than handing
      // the run a tree whose executable content is last run's.
      const cleaned = await cleanWorkingTree({ cwd: repoPath });
      if (!cleaned.ok) {
        return { success: false, message: cleaned.error.message };
      }

      // Measure and compact session before restoring (Issue #1328)
      const sessionStorePath = getSessionStorePath(workDir, repo);
      const sizeResult = await measureSessionSize(sessionStorePath);
      if (sizeResult.ok && sizeResult.value > 0) {
        const maxSessionSize = OPERATIONAL_DEFAULTS.maxSessionSizeBytes;
        const maxSessionAge = OPERATIONAL_DEFAULTS.maxSessionAgeDays;
        if (sizeResult.value > maxSessionSize) {
          await compactSession(sessionStorePath, {
            maxSizeBytes: maxSessionSize,
            maxAgeDays: maxSessionAge,
          });
        }
      }

      // Restore per-repo Claude session state (Issue #1321, replaces Issue #384 blanket deletion)
      await restoreSession(repoPath, workDir, repo);

      const checkoutResult = await git(
        buildCheckoutArgs(defaultBranch),
        { cwd: repoPath },
      );

      // Repair a legacy single-branch clone (Issue #211). A clone made with a
      // bare `--depth=1` only ever tracks the default branch, so every
      // feature branch is invisible to `origin/<branch>` — which made a good
      // push look failed and a mergeable PR look conflicted. Re-fetch
      // immediately after a repair so the tracking refs actually materialise.
      const refspecRepair = await ensureAllBranchesFetchRefspec({
        cwd: repoPath,
      });
      if (!refspecRepair.ok) {
        console.warn(
          `[setup-repo] Could not check the fetch refspec for ${repo}: ${refspecRepair.error.message}`,
        );
      } else if (refspecRepair.value.repaired) {
        console.log(
          `[setup-repo] Repaired single-branch fetch refspec for ${repo} (Issue #211): was [${
            refspecRepair.value.before.join(", ")
          }]`,
        );
      }
      const refspecWasRepaired = refspecRepair.ok &&
        refspecRepair.value.repaired;

      // Fast-path: if `origin/<defaultBranch>` already matches the remote
      // tip, skip `git fetch origin` (Issue #1810). Most priority cycles on
      // most repos are no-op fetches; `git ls-remote refs/heads/<branch>`
      // is a single ~1 KB round-trip cached for 60 s. Failures fall through
      // to the original fetch path.
      const freshness = await isLocalDefaultBranchUpToDate(
        repoPath,
        defaultBranch,
      );
      let fetchResult:
        | Result<
          { code: number; stdout: string; stderr: string }
        >
        | null = null;
      if (freshness.upToDate && !refspecWasRepaired) {
        console.log(
          `[setup-repo] fast-path skip (Issue #1810): ${repo} ${freshness.reason} (remote-sha source: ${freshness.remoteShaSource})`,
        );
      } else {
        console.log(
          `[setup-repo] full fetch (Issue #1810): ${repo} ${
            refspecWasRepaired ? "fetch refspec repaired" : freshness.reason
          }`,
        );

        // Pre-check disk space before fetch (Issue #1174)
        const fetchSpaceCheck = await requireDiskSpaceForGitOperation(
          repoPath,
          "git fetch origin",
          OPERATIONAL_DEFAULTS.minDiskSpaceMb,
        );
        if (!fetchSpaceCheck.ok) {
          return { success: false, message: fetchSpaceCheck.error.message };
        }

        fetchResult = await git(["fetch", "origin"], {
          cwd: repoPath,
        });
      }

      // Always reset hard to origin/<defaultBranch> — purely local cleanup
      // that discards any uncommitted state from the previous iteration.
      const resetOriginResult = await git(
        ["reset", "--hard", `origin/${defaultBranch}`],
        { cwd: repoPath },
      );

      // Clone corruption (Issue #2957): a bad object/ref surfaces as a
      // non-zero exit from one of the commands above rather than from the
      // `git rev-parse --git-dir` probe run before this branch, since the
      // git directory itself still resolves. Only the subset of failures
      // `isCloneCorruption` recognises is treated this way — every other
      // failure keeps today's behaviour of being silently carried forward.
      const corruption = classifyGitCorruption(resetHeadResult) ??
        classifyGitCorruption(checkoutResult) ??
        (fetchResult ? classifyGitCorruption(fetchResult) : null) ??
        classifyGitCorruption(resetOriginResult);

      if (corruption !== null) {
        const recovered = await recoverCorruptClone(
          repo,
          repoPath,
          workDir,
          corruption,
        );
        if (!recovered.ok) {
          return { success: false, message: recovered.error.message };
        }
        recoveryAside = recovered.value;
        // The corrupt clone has been moved aside; fall through to the fresh
        // clone path below, which now finds repoPath absent.
      } else {
        // Store the default branch in the git directory (Issue #1652).
        const stored = await writeDefaultBranchCache(repoPath, defaultBranch);
        if (!stored.ok) {
          return { success: false, message: stored.error.message };
        }

        return {
          success: true,
          message: repoPath,
          data: { repoPath, defaultBranch },
        };
      }
    }
  } catch {
    // Directory doesn't exist — will clone below
  }

  // Pre-check disk space before clone (Issue #1174)
  const cloneSpaceCheck = await requireDiskSpaceForGitOperation(
    workDir,
    `gh repo clone ${repo}`,
    OPERATIONAL_DEFAULTS.minDiskSpaceMb,
  );
  if (!cloneSpaceCheck.ok) {
    return { success: false, message: cloneSpaceCheck.error.message };
  }

  // Clone the repository shallowly (--depth=1) while preserving remote-tracking
  // refs for every branch (--no-single-branch) so feature/milestone branches
  // remain accessible via origin/<branch>. History is deepened on demand by
  // ensureHistoryDepth() for commit-range/merge operations (Issue #1503).
  const cloneResult = await spawnGh(buildShallowCloneArgs(repo, repoPath));
  if (cloneResult.code !== 0) {
    // Issue #2957: name the aside path so a failed recovery re-clone is
    // distinguishable from an ordinary first clone, while keeping the
    // `CLONE_FAILED_PATTERN` prefix host-fault detection matches on.
    const message = recoveryAside !== null
      ? `Failed to clone ${repo}: ${cloneResult.stderr} (re-clone into ${repoPath} after moving the corrupt clone aside to ${recoveryAside})`
      : `Failed to clone ${repo}: ${cloneResult.stderr}`;
    return { success: false, message };
  }

  // A different account can create the destination while gh resolves the
  // repository. Never run git in the resulting clone until ownership is checked.
  const cloneOwnershipError = await ownershipCheck(repoPath);
  if (cloneOwnershipError) {
    try {
      const quarantine = await Deno.makeTempDir({
        dir: workDir,
        prefix: `.untrusted-${repoName}-`,
      });
      await Deno.rename(repoPath, `${quarantine}/${repoName}`);
      return {
        success: false,
        message: `${cloneOwnershipError}; moved clone to ${quarantine}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `${cloneOwnershipError}; could not quarantine clone: ${error}`,
      };
    }
  }

  // Sanity check: confirm remote refs are reachable after the shallow clone.
  // Non-fatal — a network glitch should not abort the setup since we already
  // have a working clone. Failure is logged for observability.
  const lsRemoteResult = await git(["ls-remote", "origin"], {
    cwd: repoPath,
  });
  if (!lsRemoteResult.ok || lsRemoteResult.value.code !== 0) {
    const detail = lsRemoteResult.ok
      ? lsRemoteResult.value.stderr.trim() ||
        `exit ${lsRemoteResult.value.code}`
      : lsRemoteResult.error.message;
    console.warn(
      `[setup-repo] Warning: git ls-remote origin failed after clone: ${detail}`,
    );
  }

  // Log the resulting clone size for observability (shallow vs full comparison).
  const sizeResult = await measureSessionSize(repoPath);
  if (sizeResult.ok) {
    const kib = Math.round(sizeResult.value / 1024);
    console.log(`[setup-repo] Shallow clone of ${repo} complete: ${kib} KiB`);
  }

  // Determine default branch
  const defaultBranchResult = await git(
    ["symbolic-ref", "refs/remotes/origin/HEAD"],
    { cwd: repoPath },
  );
  let defaultBranch = "main"; // allow-hardcoded-branch — fallback after git symbolic-ref
  if (defaultBranchResult.ok && defaultBranchResult.value.code === 0) {
    const ref = defaultBranchResult.value.stdout.trim();
    defaultBranch = ref.replace("refs/remotes/origin/", "");
  }

  // Store the default branch in the git directory (Issue #1652).
  const stored = await writeDefaultBranchCache(repoPath, defaultBranch);
  if (!stored.ok) {
    return { success: false, message: stored.error.message };
  }

  return {
    success: true,
    message: repoPath,
    data: { repoPath, defaultBranch },
  };
}
