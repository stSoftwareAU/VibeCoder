/**
 * Bring a milestone branch level with the default branch **before** a child
 * issue branch is cut from it (Issue #1780).
 *
 * A child run used to cut its branch off whatever the milestone branch
 * happened to be, however far behind the default branch that was. Every such
 * child then carried the drift into its PR, and the drift was only merged down
 * later — by the periodic sweep, against N children at once. Sync before new
 * work: no branch is cut while its base is behind.
 *
 * The attempt is the ladder's, not a second ladder. It spends the same
 * per-branch conflict budget the periodic sweep spends
 * ([milestone_sync_streak.ts](./milestone_sync_streak.ts)), judges its failure
 * with the sweep's own `judgeSyncFailure`, and paces itself on the sweep's own
 * `conflictAttemptDue` — one ledger, one set of transitions, so a child run and
 * the sweep can never disagree about what a branch has spent.
 *
 * When the branch cannot be brought level the run **defers**: it exits before
 * any implementation agent is spent, leaves the issue open with its pickup
 * label untouched, and says why on the release comment. What stops every
 * other slot re-claiming the same milestone a cycle later is the ledger
 * itself — an attempt open on this host, or a budget already spent (the
 * selector reads both — see {@link milestonePacedUntil}).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Logger, Result, WorkerConfig } from "../types.ts";
import {
  type MilestoneSyncConflict,
  type MilestoneSyncOutcome,
  UNRESOLVED_SHA,
} from "./milestone_sync_conflict.ts";
import {
  isConflictEscalation,
  type MilestoneConflictEscalation,
} from "./milestone_conflict_triage.ts";
import {
  concludeGateRefusal,
  type GateRefusalConclusion,
} from "./milestone_gate_wedge.ts";
import { currentHost } from "./conflict_stage_timer.ts";
import { failedAttemptDetails } from "./milestone_fallback_flag.ts";
import {
  conflictAttemptDue,
  escalateRepeatedRefusal,
  escalateSyncConflict,
  type GhCommandFn,
  grantAgentRun,
  judgeSyncFailure,
  recordSuccess,
  type SyncBranchOptions,
} from "./milestone_branch_sync.ts";
import {
  clearGateRefusal,
  concludeConflictAttempt,
  gateWedgeTipsMoved,
  isConflictBudgetExhausted,
  isGateWedged,
  loadSyncStreaks,
  MILESTONE_CONFLICT_ATTEMPT_BUDGET,
  milestoneSyncStreakPath,
  openConflictAttempt,
  saveSyncStreaks,
  type SyncStreakEntry,
  syncStreakKey,
  type SyncStreaks,
} from "./milestone_sync_streak.ts";
import { createMilestoneBranchName } from "./git_branch.ts";
import { readLocalDefaultTip } from "./milestone_default_tip.ts";
import {
  countCommitsAhead,
  countCommitsAheadRepairingBrokenRef,
} from "./git_issue_branches.ts";
import { syncMilestoneBranchWithDefault } from "./git_pull.ts";
import {
  finishCargoBuildHold,
  type HeavyBuildAdmission,
  heavyBuildAdmission,
  newCargoBuildHold,
} from "./heavy_build_gate.ts";
import { bindMilestoneConflictAgent } from "./milestone_conflict_agent_binding.ts";
import { syncWithMergeOnlyBindings } from "./milestone_merge_only.ts";
import { runClaudeWithRetry } from "./claude_runner.ts";
import { type GitCommandOptions, runGitCommand } from "./git_timeout.ts";
import { assertSafeGitRef } from "./git_ref_args.ts";
import { bindLogger, logAt } from "./log_sink.ts";

/**
 * What is wrong, in the words the log line and the deferral reason share
 * (Issue #1780).
 */
export const MILESTONE_BEHIND = "milestone behind default branch";

/**
 * The reason a child run reports when its milestone base is not level
 * (Issue #1780). One string, so the phase, the release comment and the tests
 * cannot drift apart.
 */
export const MILESTONE_BEHIND_DEFER_REASON = `deferred: ${MILESTONE_BEHIND}`;

/** What the pre-cut sync concluded. */
export type MilestonePresyncStatus =
  /** The branch already carried every default-branch commit — nothing ran. */
  | "level"
  /** The default branch was merged down; the branch is level now. */
  | "synced"
  /** The branch is behind and could not be brought level this run. */
  | "deferred";

/** The pre-cut sync's verdict. */
export interface MilestonePresyncResult {
  status: MilestonePresyncStatus;
  /** Commits the default branch carried that the milestone branch did not. */
  behindBy?: number;
  /** One line for the log and the release comment. */
  detail: string;
  /**
   * The milestone tip the child branch will be cut from, after a successful
   * sync. Absent when it could not be read — the branch is still cut from
   * `origin/<milestone>`, this is the record of which commit that was.
   */
  baseSha?: string;
  /** Git's reason when the behind-count could not be read at all (Issue #2824); absent when it was measured. */
  unmeasured?: string;
}

/** The branch and clone the pre-cut sync is asked about. */
export interface MilestonePresyncRequest {
  /** Repository in `owner/repo` form — the ledger key's first half. */
  repo: string;
  milestoneBranch: string;
  defaultBranch: string;
  /**
   * The conflict ledger file. Absent keeps no ledger: nothing is paced and
   * nothing is charged, which is only ever right for a caller that has no
   * work directory.
   */
  streakPath?: string;
  /** What this attempt may spend on the ladder's agent rung. */
  grant: SyncBranchOptions;
  /** Conclusion time; defaults to now. */
  nowMs?: number;
}

/** The git and merge work, injected so a test needs neither model nor clone. */
export interface MilestonePresyncDeps {
  /** Commits `origin/<default>` carries that the milestone branch does not. */
  countBehind: () => Promise<Result<number>>;
  /** The default branch's tip, as the ledger records it. */
  defaultTipSha: () => Promise<Result<string>>;
  /** One merge-down attempt, granted what the caller allowed. */
  syncBranch: (
    grant: SyncBranchOptions,
  ) => Promise<Result<MilestoneSyncOutcome>>;
  /** The milestone tip a child branch would be cut from right now. */
  milestoneTipSha: () => Promise<Result<string>>;
  /**
   * Report a merge that landed but whose conflicts the worker resolved
   * itself, returning true only when the report went out (Issue #1558).
   *
   * Absent, the conflict is still said out loud in the log — a resolution
   * nobody chose must never pass in silence — but nothing is posted.
   */
  reportConflict?: (conflict: MilestoneSyncConflict) => Promise<boolean>;
  /**
   * Count a gate refusal and, once it repeats, file the worker diagnostic
   * (Issue #2388). Bound to `concludeGateRefusal`; absent leaves the refusal
   * in the log only, which is only ever right for a caller with no `gh`.
   */
  reportGateWedge?: (
    entry: SyncStreakEntry,
    conflict: MilestoneConflictEscalation & { gateFailure: string },
    defaultSha: string | undefined,
  ) => Promise<GateRefusalConclusion>;
  /**
   * May the merge run its build, or must it wait for host disk or land without
   * it (Issue #3178, Issue #4326)? The merge is verified by the repository's own
   * build and test, and below the host floor that build is what tips the host
   * over. `defer` waits; `merge-only` lands the merge without the build, with
   * the reason carried as `SyncBranchOptions.mergeOnly`; `build` proceeds.
   * Absent: nothing is gated.
   */
  heavyBuildAdmission?: () => Promise<HeavyBuildAdmission>;
  log: (message: string) => void;
}

/**
 * Why a milestone's branch ledger paces it, or undefined when it does not
 * (Issues #1780, #2305).
 *
 * Read by the issue selector so a paced milestone's issues are skipped before
 * a claim is made: claiming a child only to defer it would comment on an issue
 * on every scan cycle. A local file read — no API call.
 *
 * Three states pace the children, and nothing else does:
 *
 * - **An attempt is open on this host.** The merge is in progress in the
 *   shared clone; a child claimed now would queue behind it and defer.
 * - **The resolution gate is wedged** (Issue #2388). The gate has refused the
 *   same resolution, with the same verdict, from the same default tip, more
 *   than once. A gate refusal is `not-charged`, so the budget can never
 *   conclude it; without this the identical resolution is rebuilt and refused
 *   for every issue of the milestone, every hour, for ever. The hold lifts
 *   the moment either side's tip moves — that is a different merge.
 * - **The conflict budget is spent.** The branch belongs to the roll-back
 *   rather than to another merge, so no child can be cut from it until the
 *   roll-back — or a landed sync — resets the ledger.
 *
 * The cooldown that used to pace it is gone (Issue #2305), so a branch with
 * one charged failure and budget left releases its children at once: the next
 * cycle's sync is what tries again, and until then a child run's own pre-cut
 * sync will do it.
 *
 * @param streaks - The loaded ledger
 * @param repo - Repository in `owner/repo` form
 * @param milestoneTitle - The issue's milestone title, as GitHub reports it
 * @returns A short reason the milestone is paced, or undefined when it is not
 */
export function milestonePacedUntil(
  streaks: SyncStreaks,
  repo: string,
  milestoneTitle: string,
): string | undefined {
  if (!milestoneTitle) return undefined;
  const branch = createMilestoneBranchName(milestoneTitle);
  const entry = streaks[syncStreakKey(repo, branch)];
  if (!entry) return undefined;
  if (entry.attemptOpenedAt !== undefined) {
    return `a conflict attempt opened at ${entry.attemptOpenedAt} is still ` +
      `open on this host`;
  }
  if (isGateWedged(entry)) {
    const wedge = entry.gateRefusal!;
    return `the resolution gate has refused the same resolution ` +
      `${wedge.count} times (${wedge.reason}) — the milestone waits for ` +
      `either branch tip to move`;
  }
  if (isConflictBudgetExhausted(entry)) {
    return `the conflict budget is spent (${entry.conflictAttempts ?? 0} of ` +
      `${MILESTONE_CONFLICT_ATTEMPT_BUDGET} concluded failures)`;
  }
  return undefined;
}

/**
 * The issues whose milestone the claim scan paces (`milestone-behind`) —
 * Issue #3464.
 *
 * Reads the ledger through {@link milestonePacedUntil}, the very function the
 * scan's `applyMilestonePacing` gate calls, so the idle-decision census
 * models exactly the issues the scan refuses. An issue with no milestone is
 * never paced.
 *
 * @param streaks - The loaded ledger
 * @param repo - Repository in `owner/repo` form
 * @param issues - The repository's issues, each with its milestone title
 *   ("" for none)
 * @returns The numbers of the issues whose milestone is paced
 */
export function pacedMilestoneIssueNumbers(
  streaks: SyncStreaks,
  repo: string,
  issues: ReadonlyArray<{ number: number; milestone: string }>,
): Set<number> {
  return new Set(
    issues
      .filter((i) =>
        milestonePacedUntil(streaks, repo, i.milestone) !== undefined
      )
      .map((i) => i.number),
  );
}

/** `deferred: …` with the reason appended, so every deferral reads the same. */
function deferral(
  detail: string,
  behindBy?: number,
): MilestonePresyncResult {
  const behindNote = behindBy === undefined ? "" : ` (${behindBy} commits)`;
  return {
    status: "deferred",
    ...(behindBy === undefined ? {} : { behindBy }),
    detail: `${MILESTONE_BEHIND_DEFER_REASON}${behindNote} — ${detail}`,
  };
}

/**
 * Bring the milestone branch level with the default branch, or defer.
 *
 * Cheap on the ordinary path: a branch that already carries the default tip
 * costs one fetch of the default branch (which is what makes the comparison
 * truthful) and one `rev-list --count`, and touches the ledger not at all.
 *
 * @param request - The branch, the clone's ledger and this attempt's grant
 * @param deps - The git and merge work, injected
 * @returns `level`, `synced`, or `deferred` with the reason
 */
export async function presyncMilestoneBranch(
  request: MilestonePresyncRequest,
  deps: MilestonePresyncDeps,
): Promise<MilestonePresyncResult> {
  const { repo, milestoneBranch, defaultBranch, streakPath, grant } = request;
  const nowMs = request.nowMs ?? Date.now();

  // The default tip FIRST, because reading it is what fetches it. Counting
  // against a stale `origin/<default>` would answer "level" for a branch that
  // is behind — the very defect this gate exists to stop — so the order is
  // load-bearing, not incidental.
  const tip = await deps.defaultTipSha();
  if (!tip.ok) {
    logAt(
      deps.log,
      "warn",
      `Could not read the tip of '${defaultBranch}' for ` +
        `'${milestoneBranch}' (${tip.error.message}) — the ledger paces this ` +
        `branch on its deferral alone (Issue #1780)`,
    );
  }
  const defaultSha = tip.ok ? tip.value : undefined;

  const behind = await deps.countBehind();
  if (!behind.ok) {
    // Never the permissive direction: a base nobody could measure is a base no
    // child branch is cut from. The wording does not claim the branch IS
    // behind — that is the one thing this case could not establish.
    return {
      ...deferral(
        `how far '${milestoneBranch}' stands from '${defaultBranch}' could ` +
          `not be read (${behind.error.message}), so no branch is cut from ` +
          `an unverified base`,
      ),
      unmeasured: (behind.error.message.split("\n")[0] ?? "").trim(),
    };
  }
  if (behind.value === 0) {
    return {
      status: "level",
      behindBy: 0,
      detail: `'${milestoneBranch}' already carries every commit on ` +
        `'${defaultBranch}'`,
    };
  }

  const behindBy = behind.value;

  // Issue #3178: below the host floor the merge's verification build is the
  // one thing that must not run. Checked before the ledger, so a deferral
  // charges and paces nothing. Issue #4326: over the ephemeral cargo budget
  // cargo builds wait for CI while Deno checks remain; the reason travels with it.
  let mergeOnly: string | undefined;
  if (deps.heavyBuildAdmission) {
    const admission = await deps.heavyBuildAdmission();
    if (admission.mode === "defer") {
      return deferral(admission.reason, behindBy);
    }
    if (admission.mode === "merge-only") {
      mergeOnly = admission.reason;
      deps.log(
        `[HOST_DISK_BUDGET] Milestone sync for '${milestoneBranch}' in ${repo} ` +
          `uses cargo-only build deferral; Deno projects keep their normal checks: ` +
          `${admission.reason}`,
      );
    }
  }

  const streaks: SyncStreaks = streakPath
    ? await loadSyncStreaks(streakPath)
    : {};
  const key = syncStreakKey(repo, milestoneBranch);
  let entry: SyncStreakEntry = streaks[key] ?? { count: 0, escalated: false };

  /**
   * Persist the ledger, reporting a refused write once, here.
   *
   * A marker that never reaches disk is a marker the next run never sees, so
   * the failure is never swallowed — but it is also never fatal: bringing the
   * branch level is idempotent, useful work, and what a refused write costs is
   * the *pacing*, which is what the message names.
   *
   * @param what - The transition being recorded, for the warning
   * @param writeEntry - False when the caller has already written the map
   *   itself (the shared success transition does)
   */
  const persist = async (what: string, writeEntry = true): Promise<void> => {
    if (!streakPath) return;
    if (writeEntry) streaks[key] = entry;
    try {
      await saveSyncStreaks(streakPath, streaks);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logAt(
        deps.log,
        "warn",
        `The milestone sync ledger at ${streakPath} could not be ` +
          `written while recording ${what} for '${milestoneBranch}' ` +
          `(${message}) — this attempt cannot be charged or paced ` +
          `(Issue #1780)`,
      );
    }
  };

  // An attempt still open — the one thing `conflictAttemptDue` reads since
  // Issue #2305 — judged nothing: the run died before the conflict was
  // decided. It concludes `disrupted`, charged nothing, exactly as the sweep
  // concludes one (Issues #395, #1693, #1778), and the branch is then due.
  if (!conflictAttemptDue(entry)) {
    entry = concludeConflictAttempt(
      entry,
      "disrupted",
      "the run ended before the conflict was judged",
      defaultSha,
      nowMs,
    );
    deps.log(
      `Milestone '${milestoneBranch}' in ${repo}: the previous conflict ` +
        `attempt never concluded — recorded as disrupted and not charged ` +
        `(Issue #1780)`,
    );
  }

  // Issue #2388: a gate that has already refused this exact resolution twice
  // will refuse it again — the inputs have not changed. Rebuilding it costs a
  // full merge and a full verification run per issue of the milestone, so the
  // branch waits for one of the two tips to move instead. Reading the
  // milestone tip is one `rev-parse`, and only on the behind-and-wedged path.
  if (isGateWedged(entry)) {
    const wedge = entry.gateRefusal;
    const tip = await deps.milestoneTipSha();
    if (!tip.ok) {
      logAt(
        deps.log,
        "warn",
        `'${milestoneBranch}' in ${repo} is held back by a wedged ` +
          `resolution gate and its tip could not be read ` +
          `(${tip.error.message}) — the hold stands until a tip is readable ` +
          `and has moved (Issue #2388)`,
      );
    }
    const moved = gateWedgeTipsMoved(entry, {
      ...(defaultSha ? { defaultSha } : {}),
      ...(tip.ok ? { milestoneSha: tip.value } : {}),
    });
    if (!moved) {
      // Persist before returning, exactly as every other exit does: the
      // `disrupted` conclusion recorded above cleared an attempt marker, and
      // a marker left on disk would have the next cycle report "an attempt is
      // still open" instead of the wedge — the wrong reason on the very
      // release comment Issue #2388 set out to make truthful.
      await persist("the wedged gate refusal");
      return deferral(
        `the resolution gate refused the same resolution ${wedge.count} ` +
          `times and neither '${defaultBranch}' nor '${milestoneBranch}' has ` +
          `moved since, so rebuilding it would change nothing: ${wedge.reason}`,
        behindBy,
      );
    }
    // A moved tip is a different merge: the ladder is due another attempt.
    entry = clearGateRefusal(entry);
    await persist("the lifted gate wedge");
  }

  if (isConflictBudgetExhausted(entry)) {
    await persist("the spent budget");
    return deferral(
      `the conflict budget is spent (${entry.conflictAttempts ?? 0} of ` +
        `${MILESTONE_CONFLICT_ATTEMPT_BUDGET} concluded failures), so ` +
        `'${milestoneBranch}' belongs to the roll-back rather than to another ` +
        `merge`,
      behindBy,
    );
  }

  // Opening charges nothing; it is the marker a kill leaves behind. On disk
  // before the merge starts, or it cannot record the kill it exists for.
  entry = openConflictAttempt(entry, nowMs);
  await persist("the attempt marker");

  // Issue #4326: a merge-only attempt is granted the disk-budget reason, so the
  // sync defers cargo builds but retains Deno checks. The judgement below reads
  // the original grant.
  const sync = await deps.syncBranch(
    mergeOnly !== undefined ? { ...grant, mergeOnly } : grant,
  );

  if (sync.ok) {
    // The merge landed, but a merge that CONFLICTED landed on a resolution
    // nobody chose (Issue #1558). Once per conflicting default-branch commit,
    // exactly as the sweep reports it — and loudly in the log either way, so a
    // run with no reporter wired still cannot pass it in silence.
    const conflict = sync.value.conflict;
    let reportedSha = entry.conflictEscalatedSha;
    if (conflict) {
      const conflictKey = conflict.defaultSha || UNRESOLVED_SHA;
      logAt(
        deps.log,
        "warn",
        `The pre-cut sync of '${milestoneBranch}' in ${repo} ` +
          `resolved a conflict itself before landing: ` +
          `${conflict.files.join(", ")} (Issue #1780)`,
      );
      if (reportedSha !== conflictKey && deps.reportConflict) {
        // Only a report that went out is remembered; one that failed must be
        // retried rather than marked done.
        if (await deps.reportConflict(conflict)) reportedSha = conflictKey;
      }
    }
    // What a landed sync does to the ledger is `recordSuccess` — the sweep's
    // own transition, called here rather than restated: it refills the budget,
    // drops the open marker and the deferral, ends the failure streak with its
    // escalation flags, and records the tip the branch now carries so the
    // sweep's cadence gate agrees with this run.
    streaks[key] = entry;
    recordSuccess(streaks, key, defaultSha, reportedSha);
    await persist("the landed sync", false);
    const base = await deps.milestoneTipSha();
    if (!base.ok) {
      logAt(
        deps.log,
        "warn",
        `'${milestoneBranch}' synced but its new tip could not be ` +
          `read (${base.error.message}) — the branch is still cut from ` +
          `origin/${milestoneBranch} (Issue #1780)`,
      );
    }
    return {
      status: "synced",
      behindBy,
      detail: `merged '${defaultBranch}' into '${milestoneBranch}' before ` +
        `cutting the issue branch (${behindBy} commit(s) behind): ` +
        sync.value.message,
      ...(base.ok ? { baseSha: base.value } : {}),
    };
  }

  // The sweep's own judgement, so a child run and the sweep charge the same
  // failures. Only a conflict every rung the attempt was granted left
  // undecided is the branch's to answer for.
  // A refusal that has repeated to the ceiling climbs to the roll-back
  // (Issue #4328), exactly as the sweep's verdict does.
  const verdict = escalateRepeatedRefusal(
    judgeSyncFailure(sync.error, grant.agentAllowed),
    entry.refusedCycles ?? 0,
    undefined,
    entry.refusalReasons,
  );
  const conflict = isConflictEscalation(sync.error) ? sync.error : undefined;
  // The same record the sweep writes (Issue #2311): a run charged here is a
  // run the `merge-fallback` flag reports, so it carries its host, its stage
  // timings and what it made of the conflict. A clean-merge gate refusal
  // carries its timings and repair outcome too (Issue #5595).
  entry = concludeConflictAttempt(
    entry,
    verdict.outcome,
    verdict.reason,
    conflict?.defaultSha ?? defaultSha,
    nowMs,
    {
      host: currentHost(),
      ...failedAttemptDetails(sync.error),
      refusal: verdict.refusal === true,
      exhaust: verdict.exhaust === true,
    },
  );
  // Issue #2388: a gate refusal concludes `not-charged`, so the budget never
  // spends it. Counting the refusal is what lets an unchangeable refusal
  // conclude, and a refusal that has repeated files the worker diagnostic —
  // through the sweep's own `concludeGateRefusal`, so the two paths key and
  // report it identically. The child run does it as well as the sweep
  // because the sweep does not reach every milestone every cycle, and a
  // wedge nobody filed is a gate nobody fixes.
  if (conflict?.gateFailure !== undefined && deps.reportGateWedge) {
    entry = (await deps.reportGateWedge(
      entry,
      conflict as typeof conflict & { gateFailure: string },
      defaultSha,
    )).entry;
  }
  await persist(`the ${verdict.outcome} conclusion`);
  if (verdict.outcome === "failed") {
    const attempts = entry.conflictAttempts ?? 0;
    logAt(
      deps.log,
      "warn",
      `Milestone branch '${milestoneBranch}' in ${repo}: conflict ` +
        `attempt ${attempts} of ${MILESTONE_CONFLICT_ATTEMPT_BUDGET} failed ` +
        // A merge-gate refusal the check made on the tree is charged with no
        // rung (Issue #4304). A tree the gate could not verify is not charged
        // at all (Issue #4847).
        (verdict.rung ? `at rung ${verdict.rung}` : `(${verdict.reason})`) +
        (isConflictBudgetExhausted(entry)
          ? " — the budget is now spent and the branch belongs to the roll-back"
          : "") +
        ` (Issue #1780)`,
    );
    return deferral(
      `conflict attempt ${attempts} of ${MILESTONE_CONFLICT_ATTEMPT_BUDGET} ` +
        `failed${verdict.rung ? ` at rung ${verdict.rung}` : ""}: ` +
        verdict.reason,
      behindBy,
    );
  }
  return deferral(
    `the merge did not land and the branch was not charged for it: ` +
      `${verdict.reason}`,
    behindBy,
  );
}

/** What the issue run knows about itself when it asks for the pre-cut sync. */
export interface IssueRunPresyncArgs {
  repo: string;
  /** The milestone's title, as the conflict report names it. */
  milestoneTitle: string;
  milestoneBranch: string;
  defaultBranch: string;
  /**
   * The clone the merge runs in — the shared `${workDir}/<repo>` clone the
   * sweep uses, never a lane worktree. A worktree parked on the milestone
   * branch is a branch every other lane and the sweep are then refused.
   */
  cwd: string;
  /** The conflict ledger's directory — `config.workDir`. */
  workDir: string;
  config: WorkerConfig;
  logger: Logger;
  /** Environment for the sync's git calls (Issue #5371); absent inherits the process's. */
  env?: Record<string, string>;
  /** The cycle's watchdog deadline, when the run has one (Issue #1778). */
  cycleDeadlineEpochMs?: number;
  /** Injected for tests; production passes the real implementations. */
  countCommitsAheadFn?: typeof countCommitsAhead;
  /**
   * The host-disk gate on the merge's verification build (Issue #3178,
   * Issue #4326). Defaults to `heavyBuildAdmission` against `cwd`.
   */
  heavyBuildAdmissionFn?: () => Promise<HeavyBuildAdmission>;
  syncMilestoneBranchFn?: typeof syncMilestoneBranchWithDefault;
  runAgentFn?: typeof runClaudeWithRetry;
  runGitCommandFn?: typeof runGitCommand;
  /**
   * `gh` runner for the conflict report (Issue #1558). Absent leaves the
   * conflict in the log only.
   */
  ghCommandFn?: GhCommandFn;
  nowMs?: number;
}

/**
 * One pre-cut sync at a time per repository, within this process
 * (Issue #1780).
 *
 * `syncMilestoneBranchWithDefault` opens with `reset --hard` + `clean -fd` +
 * `checkout` in the shared `${WORK_DIR}/<repo>` clone. Since Issue #923 two
 * lanes can work one repository, so without this two child runs could reset
 * the tree under each other's merge — each losing the other's in-flight
 * resolution and both deferring for nothing. Serialising them costs a wait and
 * removes that whole class.
 *
 * It is an in-process chain, not a lease: it makes the runs this process
 * starts orderly. The periodic sweep's own merge in the same clone is outside
 * it, exactly as it was before this change.
 */
const repoPresyncChain = new Map<string, Promise<unknown>>();

/** Run `fn` after any pre-cut sync this process already has in `repo`. */
function serialisedPerRepo<T>(
  repo: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = repoPresyncChain.get(repo) ?? Promise.resolve();
  // A previous failure must not poison the chain — it is a queue, not a
  // dependency.
  const run = previous.catch(() => undefined).then(fn);
  repoPresyncChain.set(repo, run.catch(() => undefined));
  return run;
}

/** Read one ref's commit in a clone, naming what went wrong. */
async function readRefSha(
  ref: string,
  options: GitCommandOptions,
  gitFn: typeof runGitCommand,
): Promise<Result<string>> {
  // `git rev-parse` prints `--end-of-options` back as a rev, so the guard is
  // the explicit ref check rather than the separator every other argv uses.
  assertSafeGitRef(ref, "milestone tip ref");
  const parsed = await gitFn(["rev-parse", ref], options);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `git rev-parse ${ref} exited ${parsed.value.code}: ` +
          (parsed.value.stderr.trim() || "no stderr"),
      ),
    };
  }
  const sha = parsed.value.stdout.trim();
  // A blank or non-commit answer is a read that did not happen, not a tip.
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return {
      ok: false,
      error: new Error(`git rev-parse ${ref} gave a non-SHA: '${sha}'`),
    };
  }
  return { ok: true, value: sha };
}

/**
 * One in-cycle sync attempt per (repo, milestone branch) until
 * {@link resetMilestoneArmSyncMemo} (Issue #2005).
 *
 * Completion, the priority 1.65 sweep and the post-scan sweep all ask the
 * same question — "can this milestone be brought level so a child can
 * arm?" — and must share one attempt. Two children of one milestone in
 * one cycle must not climb the ladder twice.
 */
const armSyncMemo = new Map<string, Promise<MilestonePresyncResult>>();

/** Memo key for {@link presyncMilestoneOnceForArming}. */
export function milestoneArmSyncKey(
  repo: string,
  milestoneBranch: string,
): string {
  return `${repo.toLowerCase()}#${milestoneBranch}`;
}

/** Drop the in-cycle arming-sync memo. Called at each main-loop iteration. */
export function resetMilestoneArmSyncMemo(): void {
  armSyncMemo.clear();
}

/**
 * The pre-cut sync, once per milestone per cycle (Issue #2005).
 *
 * Concurrent callers share the in-flight promise so two PRs on the same
 * branch cannot start two merges.
 */
export function presyncMilestoneOnceForArming(
  args: IssueRunPresyncArgs,
): Promise<MilestonePresyncResult> {
  const key = milestoneArmSyncKey(args.repo, args.milestoneBranch);
  const existing = armSyncMemo.get(key);
  if (existing) return existing;
  const pending = presyncMilestoneBranchForIssueRun(args);
  armSyncMemo.set(key, pending);
  return pending;
}

/**
 * Bind the in-cycle arming sync to one issue run or sweep (Issue #2005).
 *
 * The milestone branch comes from the gate at call time, so a recovered
 * PR whose base moved still syncs the branch it is actually on.
 */
export function bindIssueRunBehindSync(
  args: Omit<IssueRunPresyncArgs, "milestoneBranch" | "milestoneTitle"> & {
    milestoneTitle?: string;
  },
): (info: {
  milestoneBranch: string;
  behindBy: number;
}) => Promise<MilestonePresyncResult> {
  return (info) =>
    presyncMilestoneOnceForArming({
      ...args,
      milestoneTitle: args.milestoneTitle && args.milestoneTitle.length > 0
        ? args.milestoneTitle
        : info.milestoneBranch.replace(/^milestone\//, ""),
      milestoneBranch: info.milestoneBranch,
    });
}

/**
 * The pre-cut sync as an issue run performs it (Issue #1780).
 *
 * Binds {@link presyncMilestoneBranch} to real git, the run's conflict ledger
 * and — while the run's own deadline covers a whole run — the ladder's
 * resolution agent. The agent rung matters here: only an attempt that climbed
 * the whole ladder may charge the branch's budget, and the charge is what
 * paces every other slot off this milestone.
 *
 * @param args - The branch, the clone and the run's bounds
 * @returns `level`, `synced`, or `deferred` with the reason
 */
export async function presyncMilestoneBranchForIssueRun(
  args: IssueRunPresyncArgs,
): Promise<MilestonePresyncResult> {
  const {
    repo,
    milestoneTitle,
    milestoneBranch,
    defaultBranch,
    cwd,
    workDir,
    config,
    logger,
  } = args;
  const countBehindFn = args.countCommitsAheadFn ?? countCommitsAhead;
  const syncFn = args.syncMilestoneBranchFn ?? syncMilestoneBranchWithDefault;
  const runAgent = args.runAgentFn ?? runClaudeWithRetry;
  const gitFn = args.runGitCommandFn ?? runGitCommand;
  const ghFn = args.ghCommandFn;
  const nowMs = args.nowMs ?? Date.now();
  // Issue #5371: every git call the sync makes carries the caller's env.
  const gitOptions: GitCommandOptions = {
    cwd,
    ...(args.env ? { env: args.env } : {}),
  };

  // The same grant the sweep computes (Issue #1778): the rung is offered only
  // while the run's deadline covers a whole agent run, and the timeout handed
  // out is never more time than the run actually holds.
  const grant = grantAgentRun({
    nowMs,
    ...(args.cycleDeadlineEpochMs !== undefined
      ? { deadlineEpochMs: args.cycleDeadlineEpochMs }
      : {}),
    agentTimeoutMs: config.claudeTimeout * 1000,
  });

  // Issue #5797: the merge's build holds its headroom under this sync's own hold,
  // released on every path below, including a throw.
  const buildHold = newCargoBuildHold(cwd);
  // One at a time per repository: the merge below resets and checks out the
  // shared clone, and two lanes can hold one repository since Issue #923.
  try {
    return await serialisedPerRepo(repo, () =>
      presyncMilestoneBranch({
        repo,
        milestoneBranch,
        defaultBranch,
        streakPath: milestoneSyncStreakPath(workDir),
        grant,
        nowMs,
      }, {
        // Issue #2824: a broken remote-tracking ref left over from a crash or a
        // racing fetch must not defer this run for ever — repair it in place and
        // retry the count once before giving up on it.
        countBehind: () =>
          countCommitsAheadRepairingBrokenRef(
            `origin/${milestoneBranch}`,
            `origin/${defaultBranch}`,
            gitOptions,
            {
              countFn: countBehindFn,
              gitFn,
              log: (message: string) => logger.warn(message),
            },
          ),
        defaultTipSha: () => readLocalDefaultTip(defaultBranch, cwd),
        heavyBuildAdmission: args.heavyBuildAdmissionFn ??
          // Issue #5797: the merge's build holds its headroom until the sync ends.
          (() => heavyBuildAdmission(cwd, undefined, { hold: buildHold })),
        milestoneTipSha: () =>
          readRefSha(`origin/${milestoneBranch}`, gitOptions, gitFn),
        ...(ghFn
          ? {
            reportConflict: (conflict: MilestoneSyncConflict) =>
              escalateSyncConflict(
                repo,
                {
                  milestoneTitle,
                  // The report needs no milestone number: it comments where the
                  // sweep's own report goes, keyed on the branch.
                  milestoneNumber: 0,
                  milestoneBranch,
                  defaultBranch,
                },
                conflict,
                ghFn,
                bindLogger(logger),
              ).then((report) => report.posted),
            reportGateWedge: (entry, conflict, tipSha) =>
              concludeGateRefusal(
                entry,
                { repo, milestoneTitle, milestoneBranch, defaultBranch },
                conflict,
                tipSha,
                nowMs,
                { ghCommandFn: ghFn, log: bindLogger(logger) },
              ),
          }
          : {}),
        syncBranch: (syncGrant) => {
          // The ladder's last rung, bound exactly as the sweep binds it. It is
          // both the real agent a merge-only attempt falls back to for a tree
          // without a cargo build (Issue #4326) and the agent of an attempt that
          // is not merge-only.
          const agentFn = bindMilestoneConflictAgent({
            repo,
            grant: syncGrant,
            config,
            logger,
            runAgent,
          });
          // Issue #4326: a merge-only attempt swaps in the gates and agent that
          // land the merge without the repository's build for a cargo tree.
          return syncWithMergeOnlyBindings({
            syncFn,
            milestoneBranch,
            defaultBranch,
            options: gitOptions,
            repo,
            mergeOnly: syncGrant.mergeOnly,
            agentFn,
            logger,
          });
        },
        log: bindLogger(logger),
      }));
  } finally {
    // Issue #5797: the merge's build is over on every path, including a throw.
    await finishCargoBuildHold(buildHold, (level, line) => logger[level](line));
  }
}
