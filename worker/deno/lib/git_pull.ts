/**
 * Git pull operations with conflict detection (Issue #912).
 *
 * Provides functions for syncing feature branches with default branches,
 * syncing milestone branches, and pulling with conflict handling.
 *
 * Migrated from worker/shared/git_operations.sh.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Logger, Result } from "../types.ts";
import { runGitCommand, runGitCommandChecked } from "./git_timeout.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { cleanWorkingTree } from "./ignored_path_clean.ts";
import { spawnGh } from "./gh_spawn.ts";
import {
  isRuleViolationPush,
  raiseMilestoneSyncPr,
  syncPrLandingNote,
} from "./milestone_sync_pr.ts";
import { restoreClosedMilestoneRoute } from "./milestone_route_restore.ts";
import type { GitCommandOptions } from "./git_timeout.ts";
import { ensureDefaultBranchCurrent } from "./git_push.ts";
import {
  assertSafeGitRef,
  assertSafeRefComponent,
  buildCheckoutArgs,
  buildFetchArgs,
  buildFetchTrackingRefArgs,
  buildPushArgs,
} from "./git_ref_args.ts";
import { checkoutPrBranchAtRemoteHead } from "./pr_branch_checkout.ts";
import {
  assertAdoptedMergeIsSafe,
  describeGitFailure,
  type GitRunResult,
  readMergeCommitState,
} from "./milestone_merge_state.ts";
import { requireDiskSpaceForGitOperation } from "./disk_space.ts";
import { OPERATIONAL_DEFAULTS } from "./config_defaults.ts";
import { endHandlerLandingStep } from "./handler_watchdog.ts";
import { ensureHistoryDepth } from "./git_history.ts";
import { mergeWithUnshallowRetry } from "./git_merge_unshallow_retry.ts";
import {
  createConflictStageTimer,
  currentHost,
  formatStageTimings,
} from "./conflict_stage_timer.ts";
import {
  type MilestoneSyncOutcome,
  summariseGateRepair,
} from "./milestone_sync_conflict.ts";
import {
  describeRepairEscalation,
  runGateWithRepair,
  summariseRepairOutcome,
} from "./milestone_gate_repair.ts";
import {
  analyseConflictedFile,
  buildResolutionCommitMessage,
  describeDecisionRung,
  MilestoneConflictEscalation,
  planConflictResolution,
  SYNC_UNCHECKED_NOTE,
} from "./milestone_conflict_triage.ts";
import {
  climbConflictLadder,
  hasConflictMarkers,
  listUnmergedPaths,
  type MilestoneConflictAgentFn,
} from "./milestone_conflict_ladder.ts";
import {
  applyConflictPlan,
  readConflictedSides,
  readMergeBase,
  readTestEvidence,
  unionMergeConflictedFile,
} from "./milestone_conflict_git.ts";
import { verifyResolvedTree } from "./milestone_resolution_gate.ts";
import {
  checkMergedTree,
  isMergeGateFailure,
  MERGE_GATE_UNVERIFIED_CAUSES,
  mergeGateFailureCause,
  type MergeGateFailureError,
  mergeGateFailureError,
  type MergeGateFn,
  type MergeGateOutcome,
} from "./milestone_merge_gate.ts";
import {
  checkDeliveredFixes,
  DELIVERED_FIX_GUARD_COMMAND,
  deliveredFixGitFrom,
  type DeliveredFixGuardInput,
  describeDeliveredFixFindings,
  undoMergeThatRegressesDeliveredFixes,
  withDeliveredFixGuard,
} from "./delivered_fix_guard.ts";

/**
 * Describe a failed `git checkout` with git's own output (Issues #49, #335).
 *
 * A checkout failure that only says which branch failed cannot be acted on:
 * Issue #335 saw the same branch log 65 identical warnings across days with
 * no diagnosis in any of them. Git's output *is* the diagnosis — a missing
 * ref, a dirty tree, a lock file — so it travels with the error, stdout
 * included (Issue #1964).
 *
 * @param branchName - The branch that could not be checked out
 * @param result - The `runGitCommand` result for the failed checkout
 * @returns An error naming the branch and git's own failure
 */
function checkoutFailureError(
  branchName: string,
  result: GitRunResult,
): Error {
  return new Error(
    `Failed to checkout branch '${branchName}': ${
      describeGitFailure(result, { lines: 6, from: "head" })
    }`,
  );
}

/**
 * Sync a feature branch with the latest default branch (Issues #230, #2807).
 *
 * Merges the published default branch (`origin/<default>`) into the feature
 * branch — never a rebase — so a PR under review keeps its commits and the
 * review comments anchored to them. A conflicting merge is aborted and
 * reported as {@link prBranchConflictError}, the branch left exactly as it
 * was for the conflict ladder; nothing here pushes.
 *
 * @param branchName - The feature branch to sync
 * @param defaultBranch - The default branch to sync with
 * @param options - Git command options
 * @returns Result indicating success or failure
 */
export async function syncFeatureBranchWithDefault(
  branchName: string,
  defaultBranch: string,
  options: GitCommandOptions = {},
): Promise<Result<string>> {
  // Refuse an option-injecting ref before any git runs (Issue #12).
  try {
    assertSafeGitRef(branchName, "feature branch name");
    assertSafeRefComponent(defaultBranch, "default branch name");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
  // Pre-check disk space before fetch/merge (Issue #1174)
  if (options.cwd) {
    const spaceCheck = await requireDiskSpaceForGitOperation(
      options.cwd,
      `git fetch origin ${branchName}`,
      OPERATIONAL_DEFAULTS.minDiskSpaceMb,
    );
    if (!spaceCheck.ok) {
      return { ok: false, error: spaceCheck.error };
    }
  }

  // First, ensure the local default branch is current
  await ensureDefaultBranchCurrent(defaultBranch, options);

  // Check if we're already on the feature branch
  const currentBranchResult = await runGitCommand(
    ["rev-parse", "--abbrev-ref", "HEAD"],
    options,
  );
  const currentBranch = currentBranchResult.ok
    ? currentBranchResult.value.stdout.trim()
    : "";

  if (currentBranch !== branchName) {
    const checkoutResult = await runGitCommand(
      buildCheckoutArgs(branchName),
      options,
    );
    if (!checkoutResult.ok || checkoutResult.value.code !== 0) {
      // Surface git's own stderr (Issue #49): a dirty tree or a missing ref is
      // the whole diagnosis, and the old error discarded it.
      return {
        ok: false,
        error: checkoutFailureError(branchName, checkoutResult),
      };
    }
  }

  // Merge the published target (Issue #2807): the local default branch may
  // be held behind by another lane's worktree (Issue #394).
  const baseRef = await resolvePublishedBaseRef(defaultBranch, options);

  // Ensure enough history is present for range/merge ops on a shallow clone (Issue #1502)
  await ensureHistoryDepth(["HEAD", baseRef], options);

  // Check if a merge is needed
  const behindResult = await runGitCommand(
    ["rev-list", "--count", `HEAD..${baseRef}`],
    options,
  );
  const behindCount = behindResult.ok && behindResult.value.code === 0
    ? parseInt(behindResult.value.stdout.trim(), 10) || 0
    : 0;

  if (behindCount === 0) {
    return {
      ok: true,
      value:
        `Feature branch '${branchName}' is already up to date with '${defaultBranch}'`,
    };
  }

  const merged = await mergeBaseIntoBranch(
    branchName,
    defaultBranch,
    baseRef,
    options,
  );
  if (!merged.ok) {
    // The PR processors run on regardless, so the refusal is logged here.
    console.error(`[sync] ${merged.error.message}`);
    return merged;
  }
  return {
    ok: true,
    value:
      `Successfully synced '${branchName}' with '${defaultBranch}' (${behindCount} commit(s) merged in)`,
  };
}

/**
 * Push the synced milestone branch, falling back to a pull request when a
 * repository rule refuses the push (Issue #589).
 *
 * The gate that refuses the push is the same one that makes a PR into that
 * branch auto-mergeable (Issue #586), so the fallback lands the identical
 * merge unattended rather than failing the sync. A repository whose milestone
 * branches are ungated never reaches the fallback.
 *
 * A push that fails for anything other than a repository rule is a **failed
 * sync** (Issue #1964): it used to return an empty note, so the branch was
 * logged as synced, counted as synced and recorded against the tip it never
 * reached — which is the cadence guard then skipping it every cycle.
 *
 * @returns A note to append to the sync's outcome, empty on the ordinary path.
 */
async function pushSyncedMilestoneBranch(
  milestoneBranch: string,
  defaultBranch: string,
  options: GitCommandOptions,
  repo?: string,
): Promise<Result<string>> {
  const push = await runGitCommand(
    ["push", "origin", milestoneBranch],
    options,
  );
  if (push.ok && push.value.code === 0) return { ok: true, value: "" };

  // Git's own account of the refusal, stdout included (Issue #1964).
  const stderr = push.ok ? push.value.stderr : push.error.message;
  if (!isRuleViolationPush(stderr)) {
    return {
      ok: false,
      error: new Error(
        `Failed to push '${milestoneBranch}' to origin, so the merge is ` +
          `local only (Issue #1964): ${describeGitFailure(push)}`,
      ),
    };
  }

  if (!repo) {
    return {
      ok: true,
      value: `PUSH REFUSED by a repository rule and no repository was named, ` +
        `so no sync PR could be raised (Issue #589) — `,
    };
  }

  const gh = async (args: string[]): Promise<string> => {
    const result = await spawnGh(args);
    if (!result.success) {
      throw new Error(result.stderr.trim() || `gh exited ${result.code}`);
    }
    return result.stdout;
  };
  // Issue #4175: do not open a sync PR into a route that is still closed.
  // An open milestone is restored first (a fresh rollup when the branch has
  // something new to carry). A closed milestone, or one with no open work, is
  // left alone.
  const restored = await restoreClosedMilestoneRoute({
    repo,
    milestoneBranch,
    defaultBranch,
    ghCommandFn: gh,
  });
  if (restored.action === "failed") {
    return {
      ok: false,
      error: new Error(
        `sync PR not opened into '${milestoneBranch}': the route could not be restored (${restored.reason})`,
      ),
    };
  }
  // `waiting` has no open rollup either: the branch has nothing new to
  // carry, so a sync PR would sit on a closed route (the #4100 case). Skip it
  // until a rollup is open.
  if (restored.action === "merge-via-gate") {
    return {
      ok: true,
      value:
        `sync PR not opened into '${milestoneBranch}': the branch has nothing new to carry to ${defaultBranch}, so no rollup is open yet (Issue #4175) — `,
    };
  }
  if (restored.action === "left-closed" || restored.action === "waiting") {
    return {
      ok: true,
      value:
        `sync PR not opened into '${milestoneBranch}': ${restored.detail} (Issue #4175) — `,
    };
  }
  const raised = await raiseMilestoneSyncPr(
    repo,
    milestoneBranch,
    defaultBranch,
    {
      git: async (args) => {
        const result = await runGitCommand(args, options);
        return result.ok
          ? {
            code: result.value.code,
            stderr: result.value.stderr,
            stdout: result.value.stdout,
          }
          : { code: 1, stderr: result.error.message, stdout: "" };
      },
      gh,
    },
  );
  if (!raised.ok) {
    return {
      ok: true,
      value: `PUSH REFUSED by a repository rule and the sync PR could not be ` +
        `raised: ${raised.error.message} (Issue #589) — `,
    };
  }
  return {
    ok: true,
    value: syncPrLandingNote(raised.value),
  };
}

/**
 * Whether the remote milestone branch already contains the default tip —
 * a sibling host landed this sync while this one was resolving it
 * (Issue #2030).
 *
 * Read right before the gate and push: the pre-merge fetch cannot see a
 * sync that landed during the agent rung. When it has, the local merge is
 * discarded for the remote's, and the outcome is a success with no push —
 * the branch is synced, which is all the sync ever wanted. A read that
 * fails answers `false`: the push that follows is what then refuses a moved
 * branch, exactly as before.
 */
async function alreadySyncedElsewhere(
  milestoneBranch: string,
  defaultBranch: string,
  options: GitCommandOptions,
): Promise<boolean> {
  const fetched = await runGitCommand(
    buildFetchArgs("origin", milestoneBranch),
    options,
  );
  if (!fetched.ok || fetched.value.code !== 0) return false;
  // The tip this sync merged is the local default branch, kept current by
  // `ensureDefaultBranchCurrent`; a clone without a local one (a bare-origin
  // test fixture, a narrow checkout) falls back to the remote-tracking ref.
  const local = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", `${defaultBranch}^{commit}`],
    options,
  );
  const defaultRef = local.ok && local.value.code === 0
    ? defaultBranch
    : `refs/remotes/origin/${defaultBranch}`;
  const contains = await runGitCommand(
    [
      "merge-base",
      "--is-ancestor",
      defaultRef,
      `refs/remotes/origin/${milestoneBranch}`,
    ],
    options,
  );
  return contains.ok && contains.value.code === 0;
}

/** Adopt the remote's already-synced branch in place of the local merge. */
async function adoptRemoteSync(
  milestoneBranch: string,
  defaultBranch: string,
  options: GitCommandOptions,
): Promise<Result<MilestoneSyncOutcome>> {
  const reset = await runGitCommand(
    ["reset", "--hard", `refs/remotes/origin/${milestoneBranch}`],
    options,
  );
  if (!reset.ok || reset.value.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `'${milestoneBranch}' was synced with '${defaultBranch}' by another ` +
          `host meanwhile, but the local merge could not be replaced by it: ${
            describeGitFailure(reset)
          } (Issue #2030)`,
      ),
    };
  }
  return {
    ok: true,
    value: {
      message: `ALREADY SYNCED by another host while this one was resolving ` +
        `— local merge discarded, remote '${milestoneBranch}' adopted, ` +
        `nothing pushed (Issue #2030)`,
    },
  };
}

/**
 * Type-check the merged tree, then push it — or refuse (Issue #974).
 *
 * Git reporting no conflict says only that both sides were internally
 * consistent; three merges that passed that bar deleted live wiring and were
 * pushed unchecked, because `milestone/*` has no required checks to catch the
 * result downstream. So the merge commit is judged before it is published: it
 * is pushed when the repository's own type check passes, and reset away with
 * a typed refusal when it does not.
 *
 * @param preMergeSha - Where the branch stood before the merge, so a rejected
 *   merge can be undone exactly
 * @returns The note to append to the sync outcome, or the gate's refusal
 */
async function gateThenPushMilestoneBranch(
  milestoneBranch: string,
  defaultBranch: string,
  options: GitCommandOptions,
  repo: string | undefined,
  mergeGate: MergeGateFn,
  preMergeSha: string,
  recordingFailure?: Error,
): Promise<Result<string>> {
  const outcome = await mergeGate(options.cwd ?? ".");

  if (outcome.status === "failed" || recordingFailure) {
    // The caller refuses to merge at all without a pre-merge SHA, so there is
    // always one to roll back to here.
    let resetNote = "";
    const reset = await runGitCommand(
      ["reset", "--hard", preMergeSha],
      options,
    );
    if (!reset.ok || reset.value.code !== 0) {
      // stdout counts as much as stderr here (Issue #1964).
      resetNote = ` — and the local merge could NOT be reset to ` +
        `${preMergeSha}: ${describeGitFailure(reset)}`;
    }
    const error = recordingFailure ??
      mergeGateFailureError(milestoneBranch, defaultBranch, outcome);
    error.message += resetNote;
    return { ok: false, error };
  }

  const pushNote = await pushSyncedMilestoneBranch(
    milestoneBranch,
    defaultBranch,
    options,
    repo,
  );
  // A push that did not happen is not a sync (Issue #1964).
  if (!pushNote.ok) return pushNote;
  // Say when nothing verified the tree, rather than let an unchecked push
  // read exactly like a checked one.
  // A passed tree with a check left to CI (a Deno task that could not fetch
  // its remote modules, Issue #4422, or a quality.sh step the default branch
  // tip fails identically, Issue #5957) is pushed, but that check did not
  // complete: the note says so, and the detail already carries any cargo note.
  // The labels are SYNC_UNCHECKED_NOTE's, which the resolution commit message
  // names one by one (Issue #4441).
  const n = SYNC_UNCHECKED_NOTE;
  const gateNote = outcome.status === "skipped"
    ? `${n.ungated}: ${outcome.detail} (Issue #974) — `
    : outcome.checkLeftToCi
    ? `${n.checkLeftToCi}: ${outcome.detail} (Issue #4441) — `
    : outcome.suiteLeftToCi
    ? `${n.suiteLeftToCi}: ${outcome.detail} (Issues #4422, #5957) — `
    : outcome.cargoSkipped
    ? `${n.cargoSkipped}: ${outcome.detail} (Issue #4326) — `
    : "";
  return { ok: true, value: `${gateNote}${pushNote.value}` };
}

/** Resolve a ref to its commit SHA; empty string when it cannot be read. */
async function readRef(
  ref: string,
  options: GitCommandOptions,
): Promise<string> {
  const result = await runGitCommand(["rev-parse", ref], options);
  return result.ok && result.value.code === 0 ? result.value.stdout.trim() : "";
}

/**
 * Sync a milestone branch with the default branch (Issue #422, #605).
 *
 * Uses merge (not rebase) to preserve milestone commit history. The merge is
 * type-checked before it is pushed (Issue #974) — see
 * {@link gateThenPushMilestoneBranch}.
 *
 * A merge that conflicts is triaged rather than resolved towards the default
 * branch on sight (Issue #1559). Where an automatic rule can decide the
 * conflict — the same fix landed twice, or one side keeps every line of the
 * other — the decision is applied, recorded on the merge commit, verified
 * against the repository's own check, manifest check and unit suite, and only
 * then pushed. A merge-only sync (Issue #4326) of a cargo-only tree pushes it
 * unverified with the `UNGATED:` note instead, leaving the cargo build to the
 * milestone PR's CI. A Deno-only tree and a mixed tree keep their Deno checks
 * and suites and are rolled back when red. A mixed tree whose Deno half
 * passed carries a `CARGO SKIPPED:` note, so the report does not claim the
 * cargo half passed. A resolved tree whose Deno task could not fetch its
 * remote modules (Issue #4422) carries a `TESTS LEFT TO CI:` note naming that
 * task (or a `CHECK LEFT TO CI:` note whose detail names it, when the type
 * check was left to CI too), so the report does not claim it passed. A resolved tree whose Issue
 * #974 type check could not fetch its remote modules carries a
 * `CHECK LEFT TO CI:` note (Issue #4441) for the same reason.
 *
 * What the triage cannot decide climbs the rest of the ladder the PR pass
 * climbs (Issue #1777): the deterministic dependency rules, then the
 * resolution agent, each over the paths still left. Only a file every rung
 * leaves undecided aborts the merge, and the refusal then carries both sides
 * prepared for a human, naming the rung that failed. Either way the conflict
 * travels back with the outcome (Issue #1558): the files that collided, the
 * commit each side stood at, and the rung that settled each file.
 *
 * Before any of that, the local default branch ref is both refreshed AND
 * positively verified against `origin/<defaultBranch>` (Issue #2896):
 * `ensureDefaultBranchCurrent()` ignores the result of its own `branch -f` /
 * `reset --hard`, so its success does not prove the ref actually moved — a
 * stale ref (e.g. because another worktree holds the branch, Issue #394)
 * would otherwise be merged in silently. The shallow-clone deepen
 * (`ensureHistoryDepth()`) is checked the same way: a deepen that could not
 * reach the merge base is refused loudly rather than left to surface later as
 * an opaque "unrelated histories" merge failure. Should the merge itself
 * still refuse with "unrelated histories" on a shallow clone, it is
 * unshallowed and retried exactly once — see
 * {@link mergeWithUnshallowRetry} — before falling through to the ordinary
 * conflict / non-conflict handling below.
 *
 * A clean or resolved merge is also checked against the fixes the default
 * branch delivered since the milestone branch's merge base with it (Issue
 * #5691), so a restored obsolete value is repaired rather than pushed.
 *
 * @param milestoneBranch - The milestone branch name
 * @param defaultBranch - The default branch to sync from
 * @param options - Git command options
 * @returns Result carrying the summary, and the conflict when there was one
 */
export async function syncMilestoneBranchWithDefault(
  ...args: Parameters<typeof syncMilestoneBranchWithDefaultBody>
): Promise<Result<MilestoneSyncOutcome>> {
  try {
    return await syncMilestoneBranchWithDefaultBody(...args);
  } finally {
    // The conflict agent marks commit/push as still landing (Issue #4173).
    // Clear it here so a later wedge in this same handler is not treated as
    // that landing. A no-op when no step was begun.
    endHandlerLandingStep();
  }
}

async function syncMilestoneBranchWithDefaultBody(
  milestoneBranch: string,
  defaultBranch: string,
  options: GitCommandOptions = {},
  /**
   * `owner/repo`, needed only to raise a sync PR when a repository rule
   * refuses the push (Issue #589). Absent keeps the previous behaviour and
   * says so in the outcome rather than failing silently.
   */
  repo?: string,
  /**
   * The gate the merged tree must pass before it is pushed (Issue #974).
   * Defaults to the repository's own type check; tests inject a verdict.
   */
  mergeGate: MergeGateFn = checkMergedTree,
  /**
   * The gate a merge whose conflicts the worker resolved itself must pass
   * (Issue #1559). Stricter than the type check above, because choosing a
   * side compiles perfectly and still drops the other side's behaviour — so
   * the repository's own check, manifest check and unit suite all run.
   *
   * A caller that injected its own `mergeGate` gets that gate here too: a
   * sync whose verification is stubbed stays stubbed on both paths.
   */
  resolutionGate: MergeGateFn = mergeGate === checkMergedTree
    ? verifyResolvedTree
    : mergeGate,
  /**
   * The resolution agent, the ladder's last rung before a human
   * (Issue #1777). Injected so a test needs no model, and so a caller that
   * cannot run one simply stops after the dependency rules rather than
   * pretending the conflict was decided.
   */
  agentFn?: MilestoneConflictAgentFn,
  /** Logger for the ladder's diagnostics; absent logs nothing. */
  logger?: Logger,
  /**
   * The clock the stage timings are measured against (Issue #2308). Injected
   * so a test can assert which stage a run's seconds landed in without ever
   * reading a wall clock.
   */
  nowMsFn: () => number = () => Date.now(),
): Promise<Result<MilestoneSyncOutcome>> {
  // Refuse an option-injecting ref before any git runs (Issue #12). The
  // default branch used to be repo-derived (setupRepo read it from
  // `.vibe_default_branch` inside the clone, Issue #1269; it now lives in
  // `.git/vibe/default_branch`, Issue #1652) and reaches
  // `git merge <defaultBranch>` below as a bare positional, which the ref-argv
  // gate does not cover — so it is checked here, as the feature-branch sync
  // already does.
  try {
    assertSafeGitRef(milestoneBranch, "milestone branch name");
    assertSafeRefComponent(defaultBranch, "default branch name");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }

  // Pre-check disk space before pull/merge (Issue #1174)
  if (options.cwd) {
    const spaceCheck = await requireDiskSpaceForGitOperation(
      options.cwd,
      `git pull origin ${milestoneBranch}`,
      OPERATIONAL_DEFAULTS.minDiskSpaceMb,
    );
    if (!spaceCheck.ok) {
      return { ok: false, error: spaceCheck.error };
    }
  }

  // Ensure the local default branch is current (Issue #2896). A stale local
  // ref merged into the milestone branch silently carries whatever commit
  // happened to be sitting there — possibly days behind origin, and possibly
  // even an ancestor the milestone branch cannot find a merge base for in a
  // shallow clone, which git then refuses as "unrelated histories" further
  // down. `ensureDefaultBranchCurrent` itself ignores the result of its own
  // `git branch -f` / `reset --hard` (Issue #394: `branch -f` is refused when
  // another worktree holds the branch), so its ok:true is not proof the ref
  // actually moved — hence the positive check below, not just the `!ok` one.
  const defaultCurrent = await ensureDefaultBranchCurrent(
    defaultBranch,
    options,
  );
  if (!defaultCurrent.ok) {
    return {
      ok: false,
      error: new Error(
        `Refusing to merge '${defaultBranch}' into '${milestoneBranch}': ` +
          `the local '${defaultBranch}' could not be made current with ` +
          `origin, so the merge would carry a stale ref (Issue #2896): ${defaultCurrent.error.message}`,
      ),
    };
  }
  const localDefaultSha = await readRef(defaultBranch, options);
  const originDefaultSha = await readRef(`origin/${defaultBranch}`, options);
  if (
    !localDefaultSha || !originDefaultSha ||
    localDefaultSha !== originDefaultSha
  ) {
    return {
      ok: false,
      error: new Error(
        `Refusing to merge '${defaultBranch}' into '${milestoneBranch}': ` +
          `the local '${defaultBranch}' ref could not be moved to match ` +
          `origin (local ${
            localDefaultSha ? localDefaultSha.slice(0, 7) : "<unreadable>"
          }` +
          ` vs origin ${
            originDefaultSha ? originDefaultSha.slice(0, 7) : "<unreadable>"
          }), so the merge would carry a stale ref (Issue #2896)`,
      ),
    };
  }

  // What the sync discarded on its way in, reported with its outcome
  // (Issue #568). Empty on the ordinary path.
  let dirtyNote = "";

  // Check out the milestone branch
  const currentBranchResult = await runGitCommand(
    ["rev-parse", "--abbrev-ref", "HEAD"],
    options,
  );
  const currentBranch = currentBranchResult.ok
    ? currentBranchResult.value.stdout.trim()
    : "";

  if (currentBranch !== milestoneBranch) {
    // Issue #1517: shallow clones (`--depth=1 --no-single-branch`) only carry
    // remote-tracking refs for branches present at clone time. Fetch the
    // milestone branch first so DWIM checkout can create a local tracking
    // branch from `origin/<milestoneBranch>` when the branch was created
    // remotely after the clone.
    await runGitCommand(["fetch", "origin", milestoneBranch], options);

    // Issue #568: the shared `${WORK_DIR}/<repo>` clone is scratch, not a
    // workspace anyone's work survives in — a timed-out claim or an
    // abandoned pass routinely leaves it dirty, and `git checkout` then
    // refuses ("Your local changes to the following files would be
    // overwritten"). The sync recorded `sync_failed` and moved on, so the
    // milestone branch drifted behind the default line until a human noticed
    // — which is exactly the drift that produces the conflicting child PRs
    // the merge-conflict lane then spends agent time on.
    //
    // Discarding here is safe BECAUSE the clone is shared scratch: every
    // caller re-derives what it needs, and the repository lease (Issue #213)
    // is what stops an issue slot's real work being in this tree at the same
    // time. What is discarded is named, so a surprise is diagnosable rather
    // than silent.
    const dirty = await runGitCommand(["status", "--porcelain"], options);
    if (dirty.ok && dirty.value.code === 0 && dirty.value.stdout.trim()) {
      const files = dirty.value.stdout.trim().split("\n");
      await runGitCommand(["reset", "--hard"], options);
      // Ignored executable paths go with it (Issue #1443). A failure is
      // named in the note this function returns, so the sync's own record
      // carries it rather than it being dropped here.
      const cleaned = await cleanWorkingTree(options);
      if (!cleaned.ok) {
        console.error(`[sync] ${cleaned.error.message}`);
      }
      dirtyNote = `SELF-HEALING: discarded ${files.length} uncommitted ` +
        `change(s) in the shared clone before checkout (${
          // Porcelain v1 is a two-character status field, then the path.
          files.slice(0, 3).map((line) => line.slice(2).trim()).join(", ")}${
          files.length > 3 ? `, +${files.length - 3} more` : ""
        })${cleaned.ok ? "" : " — " + cleaned.error.message} — `;
    }

    const checkoutResult = await runGitCommand(
      ["checkout", milestoneBranch],
      options,
    );
    if (!checkoutResult.ok || checkoutResult.value.code !== 0) {
      // Surface git's own output (Issue #49): "error: Your local changes to
      // the following files would be overwritten by checkout: …" — usually a
      // dirty tree a timed-out claim left on this shared clone — is the whole
      // diagnosis, and the old error discarded it. stdout counts too
      // (Issue #1964), so a stdout-only refusal is never logged as silence.
      return {
        ok: false,
        error: new Error(
          `Failed to checkout milestone branch '${milestoneBranch}': ${
            describeGitFailure(checkoutResult, { lines: 6, from: "head" })
          }`,
        ),
      };
    }
  }

  // Take the remote milestone branch without ever manufacturing a local merge
  // commit (Issue #4002). A plain `git pull` merges whenever local and remote
  // have diverged; a repository rule forbidding merge commits then rejects the
  // push, and the branch stays unpushable until a human intervenes. The remote
  // is authoritative for a milestone branch, so fast-forward where possible and
  // reset to the remote ref otherwise.
  let selfHealNote = dirtyNote;
  await runGitCommand(["fetch", "origin", milestoneBranch], options);
  const remoteRefResult = await runGitCommand(
    [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${milestoneBranch}`,
    ],
    options,
  );

  if (remoteRefResult.ok && remoteRefResult.value.code === 0) {
    const fastForwardResult = await runGitCommand(
      ["merge", "--ff-only", `origin/${milestoneBranch}`],
      options,
    );

    if (!fastForwardResult.ok || fastForwardResult.value.code !== 0) {
      const resetResult = await runGitCommandChecked(
        ["reset", "--hard", `origin/${milestoneBranch}`],
        options,
      );
      if (!resetResult.ok) {
        return {
          ok: false,
          error: new Error(
            `Failed to reset diverged milestone branch '${milestoneBranch}' to 'origin/${milestoneBranch}': ${resetResult.error.message}`,
          ),
        };
      }
      selfHealNote =
        `SELF-HEALING: reset '${milestoneBranch}' to 'origin/${milestoneBranch}' ` +
        `(diverged local commits discarded) — `;
    }
  }

  // Where this sync's minutes go (Issue #2308). The deepen, the ladder's two
  // rungs, the verification gate and the push are each timed into it, and the
  // rendered line rides out with the conflict on the sync report.
  const timer = createConflictStageTimer(nowMsFn);

  /**
   * Log this sync's stage timings and render them for the report comment
   * (Issue #2308).
   *
   * Called from every exit below, not only the one that pushed: a sync that
   * spent twenty minutes and then refused is exactly the attempt a reader
   * needs the breakdown for, and an exit that logged nothing would hide it.
   * One call site feeds both sinks, so the log record and the comment can
   * never claim different breakdowns.
   *
   * @returns The rendered line, ready to append to a sync report comment
   */
  const recordTimings = (): string => {
    const host = currentHost();
    const stageTimings = timer.report();
    logger?.info("Milestone sync stage timings", {
      milestoneBranch,
      defaultBranch,
      host,
      timings: stageTimings,
    });
    return formatStageTimings(stageTimings, host);
  };

  // Repairs run inside verification, but their cost belongs to the agent stage.
  const timedRepairAgent: MilestoneConflictAgentFn | undefined = agentFn
    ? async (request) => {
      timer.stop();
      timer.start("agent");
      try {
        return await agentFn(request);
      } finally {
        timer.stop();
        timer.start("gate");
      }
    }
    : undefined;

  // Ensure enough history for range/merge ops on a shallow clone (Issue
  // #1502). A failure here is NOT a free pass to merge anyway (Issue #2896):
  // without a common ancestor locally, `git merge` refuses as "unrelated
  // histories" even though a merge base exists on the remote, and that
  // refusal used to be reported as the permanent non-conflict failure further
  // down rather than named for what it is here.
  timer.start("deepen");
  const deepened = await ensureHistoryDepth(["HEAD", defaultBranch], options);
  timer.stop();
  if (!deepened.ok) {
    return {
      ok: false,
      error: new Error(
        `Refusing to merge '${defaultBranch}' into '${milestoneBranch}': ` +
          `the shallow clone could not be deepened to their merge base, so ` +
          `git would refuse the merge as unrelated histories ` +
          `(Issue #2896): ${deepened.error.message}`,
      ),
    };
  }

  // Check if merge is needed
  const behindResult = await runGitCommand(
    ["rev-list", "--count", `HEAD..${defaultBranch}`],
    options,
  );
  const behindCount = behindResult.ok && behindResult.value.code === 0
    ? parseInt(behindResult.value.stdout.trim(), 10) || 0
    : 0;

  if (behindCount === 0) {
    return {
      ok: true,
      value: {
        message:
          `${selfHealNote}Milestone branch '${milestoneBranch}' is already up to date with '${defaultBranch}'`,
      },
    };
  }

  // Where the branch stands before any merge, so the gate can undo one
  // exactly when the merged tree does not compile (Issue #974). Read it
  // BEFORE merging: without it a refused merge cannot be rolled back, so the
  // honest move is to refuse to start rather than to discover it afterwards.
  const preMergeShaResult = await runGitCommand(["rev-parse", "HEAD"], options);
  const preMergeSha = preMergeShaResult.ok &&
      preMergeShaResult.value.code === 0
    ? preMergeShaResult.value.stdout.trim()
    : "";
  if (!preMergeSha) {
    return {
      ok: false,
      error: new Error(
        `Refusing to merge '${defaultBranch}' into '${milestoneBranch}': ` +
          `its pre-merge HEAD could not be read, so a merge the gate rejects ` +
          `could not be rolled back (Issue #974): ${
            describeGitFailure(preMergeShaResult)
          }`,
      ),
    };
  }

  // Issue #5691: a clean or resolved merge can restore behaviour a delivered
  // fix replaced. The guard fails the gate with evidence, so the repair rung
  // reconciles it; an overlapping branch is revalidated with the stricter gate.
  const deliveredFixInput: DeliveredFixGuardInput = {
    git: deliveredFixGitFor(options),
    sinceRef: preMergeSha,
    baseRef: await readRef(defaultBranch, options),
  };

  // Merge default into milestone (preserve commit history). A refusal naming
  // "unrelated histories" is retried once after unshallowing when the clone
  // is shallow (Issue #2896) — see {@link mergeWithUnshallowRetry} — because
  // that refusal on a shallow clone usually means the merge base exists on
  // the remote but was never fetched, not that the histories are genuinely
  // unrelated.
  const mergeResult = await mergeWithUnshallowRetry(defaultBranch, options);

  if (mergeResult.ok && mergeResult.value.code === 0) {
    if (await alreadySyncedElsewhere(milestoneBranch, defaultBranch, options)) {
      return await adoptRemoteSync(milestoneBranch, defaultBranch, options);
    }
    timer.start("gate");
    const firstGate = await withDeliveredFixGuard(
      mergeGate,
      deliveredFixInput,
      resolutionGate,
    )(options.cwd ?? ".");
    const defaultSha = await readRef(defaultBranch, options);
    const mergeSha = await readRef("HEAD", options);
    // A clean textual merge can still break a contract across files. Reuse
    // the resolution repair before the push path discards that tree (#5530).
    // A fast-forward has no local merge commit to amend; leave it refused
    // rather than rewriting the default branch's commit.
    const verified = firstGate.status === "failed" &&
        !(firstGate.cause &&
          MERGE_GATE_UNVERIFIED_CAUSES.has(firstGate.cause)) &&
        defaultSha && mergeSha && mergeSha !== defaultSha
      ? await runGateWithRepair({
        firstGate,
        gate: () =>
          withDeliveredFixGuard(resolutionGate, deliveredFixInput)(
            options.cwd ?? ".",
          ),
        agentFn: timedRepairAgent,
        options,
        milestoneBranch,
        defaultBranch,
        preMergeSha,
        defaultRef: defaultSha,
        resolutionMessage: `Merge '${defaultBranch}' into '${milestoneBranch}'`,
        logger,
      })
      : { gate: firstGate, firstGate };
    timer.stop();
    timer.start("push");
    const gated = await gateThenPushMilestoneBranch(
      milestoneBranch,
      defaultBranch,
      options,
      repo,
      () => Promise.resolve(verified.gate),
      preMergeSha,
      verified.amendFailure ? new Error(verified.amendFailure) : undefined,
    );
    timer.stop();
    const timings = recordTimings();
    if (!gated.ok) {
      // A refused clean merge carries its timings and repair account too
      // (Issue #5595), so the ledger and the merge-fallback flag keep them.
      if (isMergeGateFailure(gated.error)) {
        const refusal = gated.error as MergeGateFailureError;
        refusal.timings = timings;
        if (verified.repair) {
          refusal.repairOutcome = summariseRepairOutcome(verified.repair);
        }
      }
      if (verified.repair) {
        gated.error.message += `\n\n${
          describeRepairEscalation(verified.firstGate, verified.repair)
        }`;
      }
      return gated;
    }
    const repair = verified.repair;
    return {
      ok: true,
      value: {
        message:
          `${selfHealNote}${gated.value}Successfully merged '${defaultBranch}' into '${milestoneBranch}' (${behindCount} commit(s) integrated)${
            repair?.status === "repaired"
              ? ` — ${summariseGateRepair(repair.record)}`
              : ""
          }`,
      },
    };
  }

  // Merge conflict. Both sides are read straight out of the conflicted index
  // — once the merge is aborted git no longer holds them, and a conflict
  // nobody can describe is a conflict nobody reconciles (Issues #1558,
  // #1559).
  // A listing git could not produce reads as "no conflicted files", which the
  // branch below reports as the non-conflict failure it is, quoting git's own
  // merge stderr — so the failure is diagnosed there rather than swallowed.
  const listed = await listUnmergedPaths(options);
  const conflictedFiles = listed.ok ? listed.value : [];
  const defaultSha = await readRef(defaultBranch, options);

  if (conflictedFiles.length === 0) {
    await runGitCommand(["merge", "--abort"], options);
    // Honest failure (Issue #4260): a merge that fails with ZERO conflicted
    // files failed for a non-conflict reason (unrelated histories, shallow
    // history, dirty tree, vanished remote…). This used to return ok:true and
    // be logged as "Synced …" — FLEET milestone/4064 sat 5 commits behind
    // Develop for days while every cycle said 0 failed. Surface git's own
    // output — stdout as well as stderr (Issue #1964) — so the real reason is
    // in the log.
    return {
      ok: false,
      error: new Error(
        `Merge of '${defaultBranch}' into '${milestoneBranch}' failed ` +
          `with no conflicted files — a non-conflict failure ` +
          `(Issue #4260): ${describeGitFailure(mergeResult)}`,
      ),
    };
  }

  const mergeBase = await readMergeBase(preMergeSha, defaultBranch, options);
  const readSides = await readConflictedSides(
    conflictedFiles,
    mergeBase,
    defaultBranch,
    defaultSha || defaultBranch,
    preMergeSha,
    options,
  );
  if (!readSides.ok) {
    await runGitCommand(["merge", "--abort"], options);
    return readSides;
  }
  const sides = readSides.value;
  const plan = planConflictResolution(
    sides,
    await readTestEvidence(
      mergeBase,
      defaultSha || defaultBranch,
      preMergeSha,
      options,
    ),
  );

  // A conflicted test file whose sides do not contain one another is merged
  // as a union — both sides' hunks kept — rather than escalated on sight
  // (Issue #1559). A union that would lose a case, or that git could not
  // produce, becomes an escalation for that file instead.
  const decided = new Map(plan.decisions.map((d) => [d.path, d]));
  for (const file of sides) {
    const decision = decided.get(file.path);
    if (decision?.action !== "union") continue;
    // An append-only ledger reads the default branch's entry first (Issue
    // #1768); a test-file union keeps the branch's own cases first as before.
    const failure = await unionMergeConflictedFile(
      file,
      options,
      decision.case === "both-inserted" ? "default-first" : "milestone-first",
    );
    if (failure) {
      decision.action = "escalate";
      decision.reason = `${decision.reason} — and ${failure}`;
    }
  }
  // The ladder (Issue #1777): what the triage could not decide goes to the
  // deterministic dependency rules, and what those defer goes to the
  // resolution agent — the same two rungs the PR pass climbs, over the same
  // clone. Only a file every rung leaves undecided reaches a human.
  const triaged = plan.decisions.filter((d) => d.action !== "escalate");
  // Take the triage's sides NOW, before the ladder climbs (Issue #2006). The
  // agent rung stages the whole working tree once the agent is done — a
  // resolution that extracts a helper leaves a new file the merge commit
  // must carry — and `git add -A` does not stop at the paths the agent was
  // asked about. A triaged path still unmerged at that point was staged
  // with git's marker-laden working copy and its merge stages were gone, so
  // its side could no longer be taken and the whole resolution — eleven
  // minutes of agent work included — was refused as "the merge stages of
  // conflicted file 'Cargo.lock' could not be read". With the sides already
  // staged the agent sees them as decided, and staging the tree changes
  // nothing about them.
  const sidesTaken = await applyConflictPlan(
    {
      ...plan,
      resolved: triaged,
      escalations: plan.decisions.filter((d) => d.action === "escalate"),
    },
    sides,
    defaultBranch,
    milestoneBranch,
    options,
  );
  if (!sidesTaken.ok) {
    await runGitCommand(["merge", "--abort"], options);
    return sidesTaken;
  }
  const ladder = await climbConflictLadder({
    escalations: plan.decisions.filter((d) => d.action === "escalate"),
    options,
    milestoneBranch,
    defaultBranch,
    agentFn,
    timer,
    logger,
  });
  const resolved = [...triaged, ...ladder.resolved];
  const escalations = ladder.escalations;
  /** Every settled file by path, carrying the rung that settled it. */
  const settled = new Map(resolved.map((d) => [d.path, d]));

  // Case 3 (Issue #1559): no automatic rule can choose between the two sides,
  // so nothing is pushed and the branch is left exactly as it was. The
  // analysis travels with the refusal — both sides' exports, both sides' test
  // names and the difference between them — because that preparation is most
  // of the hour the reader would otherwise spend.
  if (escalations.length > 0) {
    await runGitCommand(["merge", "--abort"], options);
    const escalated = new Map(escalations.map((d) => [d.path, d]));
    const analyses = sides
      .filter((side) => escalated.has(side.path))
      .map((side) =>
        analyseConflictedFile(side, escalated.get(side.path)!.reason)
      );
    // An escalation is an attempt too (Issue #2308) — the rungs that reached
    // it cost the same minutes, and the log says where they went. The line
    // travels with the refusal as well (Issue #2311): the `merge-fallback`
    // flag reports what each spent run cost.
    const escalationTimings = recordTimings();
    return {
      ok: false,
      error: new MilestoneConflictEscalation(
        `Refusing to resolve the merge of '${defaultBranch}' into ` +
          `'${milestoneBranch}': ${escalations.length} of ` +
          `${conflictedFiles.length} conflicted file(s) need a human — ` +
          `every rung of the ladder left them undecided (Issues #1559, ` +
          `#1777) — ${
            escalations.map((d) => `${d.path}: ${d.reason}`).join("; ")
          }`,
        analyses,
        resolved,
        defaultSha,
        undefined,
        preMergeSha,
        escalationTimings,
        undefined,
        ladder.declineCause,
      ),
    };
  }

  // Who writes the merge commit is read from git, not assumed (Issue #1964).
  // The agent rung works in this very clone, and an agent that committed the
  // merge itself leaves nothing for `git commit -m …`: git exits 1 saying
  // "nothing to commit, working tree clean" on stdout, and the sync used to
  // read that as a failure, abort and throw a good resolution away every
  // cycle until a human took the branch. Read BEFORE the plan is applied,
  // because taking a side needs the conflicted index the commit cleared.
  const mergeState = await readMergeCommitState({
    preMergeSha,
    defaultSha,
    options,
  });

  /**
   * Refuse the resolution, optionally putting the branch back where it stood.
   *
   * A state nobody could read restores nothing: discarding work on a check
   * that did not run is the one direction that cannot be undone.
   */
  const refuseResolution = async (
    detail: string,
    restore: boolean,
  ): Promise<Result<MilestoneSyncOutcome>> => {
    let note = "";
    if (restore) {
      const reset = await runGitCommand(
        ["reset", "--hard", preMergeSha],
        options,
      );
      note = reset.ok && reset.value.code === 0
        ? ` — the branch was reset to ${preMergeSha}`
        : ` — and the branch could NOT be reset to ${preMergeSha}: ${
          describeGitFailure(reset)
        }`;
    }
    // A refusal costs the same minutes a push does (Issue #2308), so it
    // accounts for them the same way.
    recordTimings();
    return {
      ok: false,
      error: new Error(
        `Refusing to commit the resolution of '${defaultBranch}' into ` +
          `'${milestoneBranch}' (Issue #1964): ${detail}${note}`,
      ),
    };
  };

  if (mergeState.kind === "unknown") {
    return await refuseResolution(mergeState.detail, false);
  }
  if (mergeState.kind === "no-merge") {
    return await refuseResolution(mergeState.detail, true);
  }
  if (mergeState.kind === "already-committed") {
    // Every side the triage chose was staged before any rung ran (Issue
    // #2006), so a rung that committed the merge committed those sides too;
    // the adopted commit is judged on its safety alone.
    // The index gate saw nothing to inspect, so the commit's own changes are
    // held to it here rather than adopted unchecked (Issue #1758).
    const safe = await assertAdoptedMergeIsSafe({
      preMergeSha,
      defaultSha,
      options,
    });
    if (!safe.ok) {
      return await refuseResolution(
        `the merge commit was written by another rung and ${safe.error.message}`,
        true,
      );
    }
  }

  // The triage's sides were taken before the ladder climbed (Issue #2006);
  // what remains is to prove no rung left anything unmerged.

  // The tree must be fully resolved — by the triage, the rules, the agent or
  // all three (Issue #1777). A path still unmerged, or a file still carrying
  // conflict markers, is a half-resolution: it compiles nowhere and must
  // never be committed as a merge. Both guards run over every conflicted
  // path, so a rung that reported success while leaving a mess is caught
  // here rather than pushed.
  const unresolved = await listUnmergedPaths(options);
  if (!unresolved.ok) {
    await runGitCommand(["merge", "--abort"], options);
    return {
      ok: false,
      error: new Error(
        `Refusing to commit the resolution of '${defaultBranch}' into ` +
          `'${milestoneBranch}': ${unresolved.error.message} (Issue #1777)`,
      ),
    };
  }
  if (unresolved.value.length > 0) {
    await runGitCommand(["merge", "--abort"], options);
    return {
      ok: false,
      error: new Error(
        `Refusing to commit the resolution of '${defaultBranch}' into ` +
          `'${milestoneBranch}': ${unresolved.value.length} path(s) are ` +
          `still ` +
          `unmerged (Issue #1777): ${unresolved.value.join(", ")}`,
      ),
    };
  }
  const markers = await hasConflictMarkers(conflictedFiles, options);
  if (!markers.ok) {
    await runGitCommand(["merge", "--abort"], options);
    return {
      ok: false,
      error: new Error(
        `Refusing to commit the resolution of '${defaultBranch}' into ` +
          `'${milestoneBranch}': ${markers.error.message} (Issue #1777)`,
      ),
    };
  }
  if (markers.value) {
    await runGitCommand(["merge", "--abort"], options);
    return {
      ok: false,
      error: new Error(
        `Refusing to commit the resolution of '${defaultBranch}' into ` +
          `'${milestoneBranch}': the working tree still contains conflict ` +
          `markers (Issue #1777)`,
      ),
    };
  }

  const resolutionMessage = buildResolutionCommitMessage({
    defaultBranch,
    milestoneBranch,
    plan: { ...plan, resolved, escalations },
  });

  // An already-committed merge keeps its commit and takes the sync's message,
  // so the record of which rung settled each file is the same either way.
  const alreadyCommitted = mergeState.kind === "already-committed";
  const commitResult = alreadyCommitted
    ? await runGitCommand(
      ["commit", "--amend", "-m", resolutionMessage],
      options,
    )
    : await runGitCommand(["commit", "-m", resolutionMessage], options);
  if (!commitResult.ok || commitResult.value.code !== 0) {
    // Honest failure (Issue #4260), with git's stdout as well as its stderr
    // (Issue #1964) — `git commit` explains itself on stdout. Either way the
    // branch goes back where it stood: an un-reworded merge left behind would
    // be pushed next cycle with no record of which rung settled what.
    if (alreadyCommitted) {
      return await refuseResolution(
        `its commit could not be re-worded: ${
          describeGitFailure(commitResult)
        }`,
        true,
      );
    }
    await runGitCommand(["merge", "--abort"], options);
    return {
      ok: false,
      error: new Error(
        `Failed to commit the conflict resolution for '${milestoneBranch}' ` +
          `(Issues #4260, #1964): ${describeGitFailure(commitResult)}`,
      ),
    };
  }

  // Issue #2030: the agent rung takes minutes; a sibling may have landed
  // this very sync meanwhile. Its result is the branch's now, not ours.
  if (await alreadySyncedElsewhere(milestoneBranch, defaultBranch, options)) {
    return await adoptRemoteSync(milestoneBranch, defaultBranch, options);
  }
  // A resolution the worker chose is verified the way a human's would be
  // (Issue #1559): the repository's own check, its manifest check and its
  // unit suite. A tree that defines none of them verified nothing, so
  // `skipped` refuses the push rather than reading as a pass — except a
  // merge-only gate's `skipped` marked `landUnverified` (Issue #4326), which is
  // pushed with the `UNGATED:` note.
  const runResolutionGate = (): Promise<MergeGateOutcome> =>
    withDeliveredFixGuard(resolutionGate, deliveredFixInput)(
      options.cwd ?? ".",
    );

  // Issue #1965: a gate failure after a resolution is usually a semantic
  // conflict git never reported — the default branch changed an interface
  // this branch implements where no hunk overlapped. It goes back to the
  // agent rung with the compiler's own output, not straight to a human, and
  // a repair that works is folded into the merge commit.
  // Issue #2308: a repair round runs the resolution agent from *inside* the
  // verification, and that run is usually the largest single block of the
  // sync. Its minutes belong to `agent`, not to `gate` — otherwise the line
  // attributes the time to the wrong stage, which is the one thing it exists
  // to get right. The gate's own slices either side of the repair accumulate.
  timer.start("gate");
  const verified = await runGateWithRepair({
    gate: runResolutionGate,
    ...(timedRepairAgent ? { agentFn: timedRepairAgent } : {}),
    options,
    milestoneBranch,
    defaultBranch,
    preMergeSha,
    defaultRef: defaultSha || defaultBranch,
    resolutionMessage,
    conflictedFiles,
    ...(logger ? { logger } : {}),
  });
  timer.stop();
  if (verified.amendFailure) {
    return await refuseResolution(verified.amendFailure, true);
  }
  const { gate: finalGate, firstGate, repair } = verified;

  timer.start("push");
  const gatedResolved = await gateThenPushMilestoneBranch(
    milestoneBranch,
    defaultBranch,
    options,
    repo,
    () => Promise.resolve(finalGate),
    preMergeSha,
  );
  timer.stop();
  if (!gatedResolved.ok) {
    // The resolution was made and the verification refused it. The reader
    // gets both halves (Issue #1559) — what the gate said, and the two sides
    // that produced it — rather than the wall of compiler output that made
    // #1542 nearly useless for deciding anything. The branch was already
    // reset by the gate, so nothing was pushed.
    // Both gate outputs travel with the escalation (Issue #1965): the
    // refusal above carries the last one, and the note carries the first,
    // so a reader can tell a repair that helped nothing from one that made
    // it worse — or see that no repair was attempted, and why.
    const gateFailure = repair
      ? `${gatedResolved.error.message}\n\n${
        describeRepairEscalation(firstGate, repair)
      }`
      : gatedResolved.error.message;
    // A gate that refused still spent the minutes (Issue #2308), and the
    // refusal carries them (Issue #2311).
    const gateTimings = recordTimings();
    return {
      ok: false,
      error: new MilestoneConflictEscalation(
        gateFailure,
        // The rung that actually settled each file, not the triage's
        // pre-ladder verdict on it: a file the rules or the agent decided
        // would otherwise be presented as one nothing could decide.
        sides.map((side) =>
          analyseConflictedFile(
            side,
            settled.get(side.path)?.reason ?? "resolved automatically",
          )
        ),
        resolved,
        defaultSha,
        gateFailure,
        preMergeSha,
        gateTimings,
        mergeGateFailureCause(gatedResolved.error),
      ),
    };
  }

  // Each file names the rung that settled it (Issue #1777), so the log line
  // says which of triage, rules or agent did the work.
  const summary = resolved
    .map((d) =>
      `${d.path} (${
        describeDecisionRung(d, {
          ours: milestoneBranch,
          theirs: defaultBranch,
        })
      })`
    )
    .join(", ");
  // A resolution the gate refused and the agent rung then repaired says so
  // wherever it is read (Issue #1965).
  const repaired = repair?.status === "repaired" ? repair.record : undefined;
  // Where the sync's minutes went (Issue #2308).
  const timings = recordTimings();
  // The merge commit this resolution produced (Issue #2998), so a later
  // report can confirm it actually landed rather than trusting this push.
  const mergeSha = await readRef("HEAD", options);
  return {
    ok: true,
    value: {
      message:
        `${selfHealNote}${gatedResolved.value}Issues #1559, #1777: resolved ${resolved.length} conflict(s) automatically — ${summary}${
          repaired ? ` — ${summariseGateRepair(repaired)}` : ""
        }`,
      conflict: {
        files: conflictedFiles,
        milestoneSha: preMergeSha,
        defaultSha,
        resolution: "auto",
        ...(finalGate.status === "skipped"
          ? { unverified: true }
          : finalGate.cargoSkipped
          ? { cargoSkipped: true }
          : {}),
        ...(finalGate.suiteLeftToCi
          ? { suiteLeftToCi: finalGate.suiteLeftToCi }
          : {}),
        ...(finalGate.checkLeftToCi
          ? { checkLeftToCi: finalGate.checkLeftToCi }
          : {}),
        decisions: resolved,
        ...(repaired ? { repair: repaired } : {}),
        // Issue #2306: the agent names each judgement call file by file in
        // its reply, and this comment is where that record surfaces on the
        // milestone path.
        ...(ladder.agentReply ? { agentReply: ladder.agentReply } : {}),
        timings,
        ...(mergeSha ? { mergeSha } : {}),
      },
    },
  };
}

/** Error name for a PR branch left untouched because its changes conflict (Issue #4373). */
export const PR_BRANCH_CONFLICT_ERROR = "PrBranchConflict";

/**
 * A PR branch whose changes collide with its base (Issue #4373). The worker
 * never resolves such a conflict by picking a side — that either discards
 * the PR's work (upstream wins) or reverts base-branch work (PR wins),
 * silently, under a commit that still carries the PR's message; observed
 * live when #4372 lost its whole claude_runner.ts change to a maintenance
 * rebase. The branch is left exactly as it was for a real merge (the
 * PR-feedback agent or a human).
 */
export function prBranchConflictError(
  branchName: string,
  baseBranch: string,
  how: string,
): Error {
  const err = new Error(
    `PR branch '${branchName}' conflicts with '${baseBranch}' (${how}) — left untouched: the worker does not resolve conflicts by picking a side (Issue #4373); resolve with a real merge`,
  );
  err.name = PR_BRANCH_CONFLICT_ERROR;
  return err;
}

/** Whether an error is the left-untouched conflict outcome (Issue #4373). */
export function isPrBranchConflictError(err: unknown): boolean {
  return err instanceof Error && err.name === PR_BRANCH_CONFLICT_ERROR;
}

/**
 * The ref a PR should be judged and rebased against (Issue #394).
 *
 * `refs/remotes/origin/<base>` when the clone has it — the base as published,
 * which is what GitHub compared the PR with — falling back to the local
 * branch name when there is no tracking ref (a base that exists only locally,
 * as in several unit fixtures).
 *
 * The local base ref cannot be relied on here: it is shared with every other
 * lane on the host, and git refuses to move a branch another worktree has
 * checked out, so `ensureDefaultBranchCurrent` can legitimately leave it
 * behind the remote.
 *
 * @param baseBranch - The PR's base branch name
 * @param options - Git command options (cwd selects the clone or worktree)
 * @returns The ref to use for comparison, rebase and merge
 */
async function resolvePublishedBaseRef(
  baseBranch: string,
  options: GitCommandOptions,
): Promise<string> {
  const trackingRef = `refs/remotes/origin/${baseBranch}`;
  const resolved = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", trackingRef],
    options,
  );
  return resolved.ok && resolved.value.code === 0 ? trackingRef : baseBranch;
}

/** The delivered-fix guard's git, run with this module's command options. */
function deliveredFixGitFor(options: GitCommandOptions) {
  return deliveredFixGitFrom((args, extra) =>
    runGitCommand(args, { ...options, ...extra })
  );
}

/**
 * Merge `baseRef` into the checked-out branch, never picking a side
 * (Issues #4373, #2807).
 *
 * A conflicting merge is aborted and returned as {@link prBranchConflictError}
 * so the conflict ladder takes over with the branch exactly as it was. Any
 * other merge failure is a failure carrying git's own output. A merge that
 * lands cleanly but restores behaviour the base delivered (Issue #5691) is
 * undone back to the tip read before it and fails with the evidence; that is
 * not a conflict, so it is not a {@link prBranchConflictError}.
 *
 * @param branchName - The checked-out branch being updated
 * @param baseBranch - The base branch's name, for the operator-facing verdict
 * @param baseRef - The ref actually merged in
 * @param options - Git command options
 * @returns Success once the merge commit (or fast-forward) is in place
 */
async function mergeBaseIntoBranch(
  branchName: string,
  baseBranch: string,
  baseRef: string,
  options: GitCommandOptions,
): Promise<Result<void>> {
  const tip = await runGitCommand(
    ["rev-parse", "--verify", "HEAD^{commit}"],
    options,
  );
  const preMergeSha = tip.ok && tip.value.code === 0
    ? tip.value.stdout.trim()
    : "";
  if (preMergeSha === "") {
    return {
      ok: false,
      error: new Error(
        `Could not read the tip of '${branchName}' before merging '${baseRef}' into it`,
      ),
    };
  }

  const mergeResult = await runGitCommand(
    ["merge", "--no-edit", "--end-of-options", baseRef],
    options,
  );
  if (mergeResult.ok && mergeResult.value.code === 0) {
    const kept = await undoMergeThatRegressesDeliveredFixes({
      git: deliveredFixGitFor(options),
      preMergeSha,
      baseRef,
    });
    if (!kept.ok) {
      return {
        ok: false,
        error: new Error(
          `Merging '${baseRef}' into '${branchName}' was undone: ${kept.detail}`,
        ),
      };
    }
    return { ok: true, value: undefined };
  }

  const unmerged = await listUnmergedPaths(options);
  // Abort only a merge git actually started, and fail loud when the abort
  // itself fails: a half-merged tree is not "left exactly as it was".
  const merging = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    options,
  );
  if (merging.ok && merging.value.code === 0) {
    const aborted = await runGitCommand(["merge", "--abort"], options);
    if (!aborted.ok || aborted.value.code !== 0) {
      return {
        ok: false,
        error: new Error(
          `Merging '${baseRef}' into '${branchName}' failed and ` +
            `'git merge --abort' failed too: ${
              describeGitFailure(aborted, { lines: 6, from: "head" })
            }`,
        ),
      };
    }
  }
  if (unmerged.ok && unmerged.value.length > 0) {
    return {
      ok: false,
      error: prBranchConflictError(branchName, baseBranch, "merge"),
    };
  }
  return {
    ok: false,
    error: new Error(
      `Failed to merge '${baseRef}' into '${branchName}': ${
        describeGitFailure(mergeResult, { lines: 6, from: "head" })
      }`,
    ),
  };
}

/**
 * Update a PR branch to be current with its base branch
 * (Issues #379, #498, #2807).
 *
 * Merges the published base into the PR branch and pushes normally — never a
 * rebase, never a force-push — so a PR under review keeps its commits and its
 * review comments. A "conflicting" PR (Issue #1313) takes the same merge
 * whatever its behind count, since GitHub has already seen the divergence.
 *
 * @param branchName - The feature branch to update
 * @param baseBranch - The base branch to sync with
 * @param options - Git command options
 * @param reason - Why the branch needs updating ("behind" or "conflicting")
 * @returns Result indicating success or failure
 */
export async function updatePrBranch(
  branchName: string,
  baseBranch: string,
  options: GitCommandOptions = {},
  reason?: "behind" | "conflicting",
): Promise<Result<string>> {
  // Refuse an option-injecting ref before any git runs (Issue #12).
  try {
    assertSafeGitRef(branchName, "PR head branch name");
    assertSafeGitRef(baseBranch, "PR base branch name");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
  // Ensure the local base branch is current
  await ensureDefaultBranchCurrent(baseBranch, options);

  // Issue #394: the base ref this update is judged against is the *published*
  // one wherever it exists. `ensureDefaultBranchCurrent` cannot move a local
  // base branch that another lane's worktree has checked out — git refuses,
  // correctly — so trusting the local ref would merge a base that is
  // already behind and leave the PR reported as behind for ever.
  const baseRef = await resolvePublishedBaseRef(baseBranch, options);

  // Issue #211 / #394: position the branch at its remote head in one
  // mutating command. The old shape read `HEAD`, ran a bare
  // `git checkout <branch>`, and then fast-forwarded — three commands with
  // two windows in which a lane sharing this clone could delete or move the
  // branch, which is exactly how an open PR whose branch sits healthily on
  // origin was reported as `pathspec … did not match any file(s) known to
  // git` (PR #392). `checkoutPrBranchAtRemoteHead` fetches the tracking ref
  // explicitly and uses `checkout -B`, so a missing, stale or corrupt local
  // ref is overwritten rather than read — and it still refuses loudly, with
  // the typed ahead-of-remote error, when the local branch carries commits
  // origin has never seen: those are somebody's unpushed work and this pass
  // pushes whatever it produces.
  const alignResult = await checkoutPrBranchAtRemoteHead(branchName, options);
  if (!alignResult.ok) {
    return { ok: false, error: alignResult.error };
  }
  const alignNote = alignResult.value === "reset-to-remote"
    ? `positioned '${branchName}' on its remote head. `
    : "";

  // Ensure enough history for range detection on a shallow clone (Issue #1502)
  await ensureHistoryDepth(["HEAD", baseRef], options);

  // Check if an update is needed
  const behindResult = await runGitCommand(
    ["rev-list", "--count", `HEAD..${baseRef}`],
    options,
  );
  const behindCount = behindResult.ok && behindResult.value.code === 0
    ? parseInt(behindResult.value.stdout.trim(), 10) || 0
    : 0;

  // Return early when not behind and no conflict reason provided.
  if (reason !== "conflicting" && behindCount === 0) {
    return {
      ok: true,
      value: `${alignNote}PR branch '${branchName}' is already up to date ` +
        `with '${baseBranch}'`,
    };
  }

  const merged = await mergeBaseIntoBranch(
    branchName,
    baseBranch,
    baseRef,
    options,
  );
  if (!merged.ok) return merged;
  const pushed = await pushFeatureBranch(branchName, options);
  return pushed.ok
    ? { ok: true, value: `${alignNote}${pushed.value}` }
    : pushed;
}

/**
 * Trial-merge a PR's base into its head locally and check the result with the
 * delivered-fix guard, without pushing anything (Issue #5691).
 *
 * GitHub's update-branch merge is server-side, so the guard never sees it. A
 * behind PR that overlaps a fix the base delivered must first pass this
 * trial; only then may the GitHub refresh run.
 *
 * What it touches, and only that:
 * - HEAD of the given worktree (`options.cwd`), always detached: it checks
 *   out `origin/<branch>` detached, merges `origin/<base>` there, and always
 *   finishes with a detached checkout of the pre-merge commit, so no merge
 *   commit stays checked out. The trial merge commit is reachable only from
 *   the reflog.
 * - The index and working tree, which that final checkout resets to the
 *   pre-merge commit. Untracked files are left alone.
 * - `refs/remotes/origin/<branch>` and `refs/remotes/origin/<base>`, which it
 *   fetches.
 *
 * It never creates, moves or deletes a branch ref and never pushes.
 *
 * @param branchName - The PR head branch
 * @param baseBranch - The PR base branch
 * @param options - Git command options (cwd selects the lane worktree)
 * @returns ok when the merge is clean and the guard is clear; otherwise the
 *   reason the PR must be held
 */
export async function trialMergeDeliveredFixCheck(
  branchName: string,
  baseBranch: string,
  options: GitCommandOptions,
): Promise<
  { ok: true } | {
    ok: false;
    detail: string;
    retryable?: true;
    conflicted?: true;
  }
> {
  // Refuse an option-injecting ref before any git runs (Issue #12).
  let fetchBranch: string[];
  let fetchBase: string;
  let fetchBaseArgs: string[];
  try {
    assertSafeGitRef(branchName, "PR head branch name");
    assertSafeGitRef(baseBranch, "PR base branch name");
    fetchBranch = buildFetchTrackingRefArgs("origin", branchName);
    fetchBaseArgs = buildFetchTrackingRefArgs("origin", baseBranch);
    fetchBase = `refs/remotes/origin/${baseBranch}`;
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const branchRef = `refs/remotes/origin/${branchName}`;
  for (const args of [fetchBranch, fetchBaseArgs]) {
    const fetched = await runGitCommand(args, options);
    if (!fetched.ok || fetched.value.code !== 0) {
      return {
        ok: false,
        detail: `trial merge could not fetch ${args[args.length - 1]}: ${
          describeGitFailure(fetched, { lines: 6, from: "head" })
        }`,
        retryable: true,
      };
    }
  }

  const checkout = await runGitCommand(
    ["checkout", "--detach", branchRef],
    options,
  );
  if (!checkout.ok || checkout.value.code !== 0) {
    return {
      ok: false,
      detail: `trial merge could not check out ${branchRef}: ${
        describeGitFailure(checkout, { lines: 6, from: "head" })
      }`,
      retryable: true,
    };
  }
  const tip = await runGitCommand(
    ["rev-parse", "--verify", "HEAD^{commit}"],
    options,
  );
  const preMergeSha = tip.ok && tip.value.code === 0
    ? tip.value.stdout.trim()
    : "";
  if (preMergeSha === "") {
    return {
      ok: false,
      detail: `trial merge could not read the tip of ${branchRef}`,
      retryable: true,
    };
  }

  // Ensure enough history for the merge on a shallow clone, exactly as
  // updatePrBranch does (Issue #1502).
  const deepened = await ensureHistoryDepth(["HEAD", fetchBase], options);
  if (!deepened.ok) {
    return {
      ok: false,
      detail: `trial merge could not fetch enough history to merge ` +
        `${baseBranch} into ${branchName}: ${deepened.error.message}`,
      retryable: true,
    };
  }

  // `retryable` marks a trial that could not run (git failed, a merge that
  // failed without conflicting, a guard that could not run): the same head
  // may pass on a later attempt. A conflict or a delivered-fix finding is a
  // refusal of this head and carries no `retryable` flag. A conflict is
  // flagged `conflicted` so the branch-update loop can hand it to the
  // merge-conflict pass instead of counting it as a failure (Issue #5867).
  let verdict: {
    ok: true;
  } | {
    ok: false;
    detail: string;
    retryable?: true;
    conflicted?: true;
  };
  const merged = await runGitCommand(
    ["merge", "--no-edit", "--end-of-options", fetchBase],
    options,
  );
  if (!merged.ok || merged.value.code !== 0) {
    const unmerged = await listUnmergedPaths(options);
    const outcome = unmerged.ok && unmerged.value.length > 0
      ? "conflicted"
      : "failed";
    let abortNote = "";
    const merging = await runGitCommand(
      ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      options,
    );
    if (merging.ok && merging.value.code === 0) {
      const aborted = await runGitCommand(["merge", "--abort"], options);
      if (!aborted.ok || aborted.value.code !== 0) {
        abortNote = `; 'git merge --abort' failed too: ${
          describeGitFailure(aborted, { lines: 6, from: "head" })
        }`;
      }
    }
    verdict = {
      ok: false,
      detail: `trial merge of ${baseBranch} into ${branchName} ${outcome}: ${
        describeGitFailure(merged, { lines: 6, from: "head" })
      }${abortNote}`,
      ...(outcome === "failed" ? { retryable: true as const } : {}),
      ...(outcome === "conflicted" ? { conflicted: true as const } : {}),
    };
  } else {
    const guard = await checkDeliveredFixes({
      git: deliveredFixGitFor(options),
      sinceRef: preMergeSha,
      baseRef: fetchBase,
    });
    if (guard.status === "clear") {
      verdict = { ok: true };
    } else if (guard.status === "regressed") {
      verdict = {
        ok: false,
        detail: describeDeliveredFixFindings(guard.findings),
      };
    } else {
      verdict = {
        ok: false,
        detail: `${DELIVERED_FIX_GUARD_COMMAND} could not run: ${guard.detail}`,
        retryable: true,
      };
    }
  }

  // Never leave the trial merge commit checked out.
  const restored = await runGitCommand(
    ["checkout", "--detach", preMergeSha],
    options,
  );
  if (!restored.ok || restored.value.code !== 0) {
    const note = `could not restore the pre-trial commit ${preMergeSha}: ${
      describeGitFailure(restored, { lines: 6, from: "head" })
    }`;
    return verdict.ok
      ? { ok: false, detail: `trial merge ${note}`, retryable: true }
      : { ...verdict, detail: `${verdict.detail}\n(${note})` };
  }
  return verdict;
}

/**
 * Run the delivered-fix check on a trial merge in the clone at `options.cwd`,
 * then confirm the clone's HEAD is the reviewed head SHA (Issue #5691). A head
 * that moved, or a trial that could not run, is retryable.
 */
export async function trialMergeAtReviewedHead(
  head: string,
  base: string,
  headSha: string,
  options: {
    cwd: string;
    env?: Record<string, string>;
    /** Test seam; production passes nothing. */
    check?: typeof trialMergeDeliveredFixCheck;
    /** The caller's own git runner; defaults to runGitCommand. */
    readHead?: (cwd: string) => Promise<string>;
    /**
     * Base commit the delivered-fix check cleared. When given, the trial must
     * have merged exactly that commit as `origin/<base>`; a base that moved
     * since is retryable.
     */
    baseSha?: string;
    /** The caller's own read of `refs/remotes/origin/<base>` in `cwd`. */
    readBase?: (cwd: string) => Promise<string>;
  },
): Promise<{ ok: true } | { ok: false; detail: string; retryable?: true }> {
  const firstLine = (error: unknown): string =>
    redactSecrets(
      (error instanceof Error ? error.message : String(error)).split("\n")[0] ??
        "",
    );
  const { cwd, env } = options;
  const verdict = await (options.check ?? trialMergeDeliveredFixCheck)(
    head,
    base,
    { cwd, ...(env !== undefined ? { env } : {}) },
  );
  if (!verdict.ok) return verdict;
  if (options.baseSha !== undefined) {
    let baseTip: string;
    if (options.readBase) {
      baseTip = (await options.readBase(cwd)).trim();
    } else {
      const rev = await runGitCommand(
        ["rev-parse", "--verify", `refs/remotes/origin/${base}^{commit}`],
        { cwd, env },
      );
      if (!rev.ok || rev.value.code !== 0) {
        return {
          ok: false,
          detail: `trial merge could not run: rev-parse base ${
            firstLine(
              rev.ok
                ? rev.value.stderr || `exited ${rev.value.code}`
                : rev.error,
            )
          }`,
          retryable: true,
        };
      }
      baseTip = rev.value.stdout.trim();
    }
    if (baseTip.toLowerCase() !== options.baseSha.toLowerCase()) {
      return {
        ok: false,
        detail: "PR base changed before trial",
        retryable: true,
      };
    }
  }
  if (options.readHead) {
    const cloneHead = (await options.readHead(cwd)).trim();
    return cloneHead === headSha
      ? { ok: true }
      : { ok: false, detail: "PR head changed before trial", retryable: true };
  }
  const rev = await runGitCommand(
    ["rev-parse", "--verify", "HEAD^{commit}"],
    { cwd, env },
  );
  if (!rev.ok || rev.value.code !== 0) {
    return {
      ok: false,
      detail: `trial merge could not run: rev-parse ${
        firstLine(
          rev.ok ? rev.value.stderr || `exited ${rev.value.code}` : rev.error,
        )
      }`,
      retryable: true,
    };
  }
  return rev.value.stdout.trim() === headSha
    ? { ok: true }
    : { ok: false, detail: "PR head changed before trial", retryable: true };
}

/**
 * Push an updated feature branch with a plain, fast-forward push
 * (Issue #2807).
 *
 * Never forced: a merge only adds commits, so the push fast-forwards. A
 * rejection — somebody pushed meanwhile, or a branch rule refused it — is a
 * failure carrying git's stderr, and is never retried with force.
 *
 * @param branchName - The branch to push
 * @param options - Git command options
 * @returns Result indicating success
 */
async function pushFeatureBranch(
  branchName: string,
  options: GitCommandOptions = {},
): Promise<Result<string>> {
  const { isProtectedBranch } = await import("./git_branch.ts");

  if (isProtectedBranch(branchName)) {
    return {
      ok: false,
      error: new Error(
        `Cannot push a PR update to protected branch '${branchName}'`,
      ),
    };
  }

  // Issue #275: through the sanctioned builder, so the branch name is
  // validated and sits behind `--end-of-options`.
  const pushResult = await runGitCommand(
    buildPushArgs("origin", branchName),
    options,
  );

  if (!pushResult.ok || pushResult.value.code !== 0) {
    const errorMsg = pushResult.ok
      ? pushResult.value.stderr
      : pushResult.error.message;
    return {
      ok: false,
      error: new Error(
        `Failed to push updated branch '${branchName}' (plain push, not retried with force): ${errorMsg}`,
      ),
    };
  }

  return {
    ok: true,
    value: `Successfully pushed updated PR branch '${branchName}'`,
  };
}

/**
 * Ensure a PR is mergeable by merging its base in when behind
 * (Issues #482, #2807).
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - The PR number
 * @param branchName - The feature branch to check
 * @param baseBranch - The base branch the PR targets
 * @param options - Git command options
 * @returns Result indicating success
 */
export async function ensurePrMergeable(
  _repo: string,
  _prNumber: number,
  branchName: string,
  baseBranch: string,
  options: GitCommandOptions = {},
): Promise<Result<string>> {
  // Fetch the latest base branch
  const fetchResult = await runGitCommandChecked(
    ["fetch", "origin", baseBranch],
    options,
  );

  if (!fetchResult.ok) {
    return {
      ok: true,
      value: "Could not fetch base branch — skipping mergeability check",
    };
  }

  // Update local base branch ref
  const currentBranchResult = await runGitCommand(
    ["rev-parse", "--abbrev-ref", "HEAD"],
    options,
  );
  const currentBranch = currentBranchResult.ok
    ? currentBranchResult.value.stdout.trim()
    : "";

  if (currentBranch === baseBranch) {
    await runGitCommand(["reset", "--hard", `origin/${baseBranch}`], options);
  } else {
    await runGitCommand(
      ["branch", "-f", baseBranch, `origin/${baseBranch}`],
      options,
    );
  }

  // Ensure we are on the feature branch
  if (currentBranch !== branchName) {
    const checkoutResult = await runGitCommand(
      buildCheckoutArgs(branchName),
      options,
    );
    if (!checkoutResult.ok || checkoutResult.value.code !== 0) {
      return {
        ok: false,
        error: checkoutFailureError(branchName, checkoutResult),
      };
    }
  }

  // Ensure enough history for the range/merge on a shallow clone (Issue #1502)
  await ensureHistoryDepth(["HEAD", baseBranch], options);

  // Check if behind
  const behindResult = await runGitCommand(
    ["rev-list", "--count", `HEAD..${baseBranch}`],
    options,
  );
  const behindCount = behindResult.ok && behindResult.value.code === 0
    ? parseInt(behindResult.value.stdout.trim(), 10) || 0
    : 0;

  if (behindCount === 0) {
    return {
      ok: true,
      value:
        `PR branch '${branchName}' is up to date with '${baseBranch}' — no conflicts`,
    };
  }

  // Merge the base in (Issue #2807): a conflict is aborted and reported,
  // never side-picked and never recreated (Issue #386).
  const merged = await mergeBaseIntoBranch(
    branchName,
    baseBranch,
    baseBranch,
    options,
  );
  if (!merged.ok) return merged;
  return await pushFeatureBranch(branchName, options);
}
