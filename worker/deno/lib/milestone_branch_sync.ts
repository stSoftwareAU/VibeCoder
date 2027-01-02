/**
 * Periodic milestone branch sync with default branch (Issue #1238).
 *
 * Proactively merges the default branch into active milestone branches
 * to reduce drift and avoid merge conflicts on the final summary PR.
 *
 * **Merge conflicts are the worker's to resolve — never a person's.** The
 * fleet tries to avoid them; when one occurs, this module handles it end to
 * end: the triage rules, the resolution agent, the attempt budget across
 * cycles (Issue #1778), the roll-back of the offending PRs when the budget is
 * spent (Issue #1781), and the one `merge-fallback` flag issue that roll-back
 * files (Issue #2311). No outcome here reopens a planning issue, applies
 * `needs-human`, or asks anyone to do anything (Issues #2214, #2226, #2311):
 * every comment the sync posts is a record of what the ladder did and will do
 * next. A path that hands a conflict to a human is a bug. The streak
 * escalation that survives answers a **non-conflict** failure — a fetch, a
 * push, an ordinary git error — and never a conflict.
 *
 * Every open milestone whose branch exists is swept on every cycle in which
 * the default-branch tip moved (Issue #1776): the cadence is one comparison
 * between the tip git reports and the tip the branch was last successfully
 * synced against. There is no cooldown and no closed-issue gate — a milestone
 * that has completed nothing still drifts. The sync is best-effort — failures
 * are logged but do not block other work.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import { createMilestoneBranchName } from "./git_branch.ts";
import type { HeavyBuildAdmission } from "./heavy_build_gate.ts";
import { isIdleTaskMilestone } from "./idle_task_merge_gate.ts";
import {
  type AlertDedupAuthorOptions,
  parseIssueViewCommentRows,
  selectFleetAuthoredComments,
} from "./alert_dedup_authors.ts";
import type { RepoLease } from "./maintenance_lane.ts";
import type { SyncClaim } from "./milestone_sync_claim.ts";
import { validateGitHubMilestonesJson } from "./validation.ts";
import {
  describeMergeGateCause,
  isIntermittentGateReason,
  isMergeGateCause,
  isMergeGateFailure,
  MERGE_GATE_UNVERIFIED_CAUSES,
  mergeGateFailureCause,
  type MergeGateOutcome,
} from "./milestone_merge_gate.ts";
import { parseJsonArrayPages } from "./json_array_pages.ts";
import {
  describeConflictDeclineCause,
  isConflictDeclineCause,
} from "./conflict_decline_cause.ts";
import {
  buildConflictEscalationComment,
  describeBranchTips,
  describeSyncLanding,
  type MilestoneSyncConflict,
  type MilestoneSyncOutcome,
  resolveBranchTips,
  UNRESOLVED_SHA,
} from "./milestone_sync_conflict.ts";
import {
  confirmSyncLanding,
  describeUnconfirmedLanding,
  type LandingCheck,
} from "./milestone_sync_landing.ts";
import {
  type MilestoneHeadPr,
  readMilestoneHeadPr,
  recordSyncAttemptOnPr,
} from "./milestone_sync_pr_budget.ts";
import { findOpenMilestoneFixPr } from "./milestone_fix_pr.ts";
import { DEFAULT_LOCK_TTL_SECONDS } from "./pr_branch_lock.ts";
import {
  CONFLICT_RESOLUTION_BUDGET,
  hasExhaustedConflictAttempts,
  isConflictAttemptDue as isPrConflictAttemptDue,
  spentConflictAttempts,
} from "./pr_merge_conflict_scan.ts";
import {
  isConflictEscalation,
  type MilestoneConflictEscalation,
} from "./milestone_conflict_triage.ts";
import {
  abandonAndRebuildMilestone,
  type MilestoneRebuildOutcome,
} from "./conflict_milestone_rebuild.ts";
import { createLogger } from "./logger.ts";
import {
  conflictEscalationMarkerPrefix,
  hasConflictEscalationComment,
} from "./milestone_conflict_dedup.ts";
import { concludeGateRefusal } from "./milestone_gate_wedge.ts";
import { pastRunTarget } from "./run_timeline.ts";
import {
  DEFAULT_CONFLICT_ATTEMPT_OVERHEAD_MS,
  DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT,
} from "./merge_conflict_drain.ts";
import {
  AGENT_PROVIDER_UNAVAILABLE,
  AGENT_RUN_ENDED_BY_WORKER,
  AGENT_STOPPED_BY_HOST,
} from "./milestone_conflict_ladder.ts";
import { isRuleViolationPush } from "./milestone_sync_pr.ts";
import {
  type MilestoneEscalationTarget,
  resolveMilestoneEscalationTarget,
} from "./milestone_escalation_target.ts";
import { closeResolvedSyncDiagnostics } from "./milestone_sync_diagnostic_closeout.ts";
import { closeLandedMilestoneSyncPrs } from "./milestone_sync_pr_retirement.ts";
import {
  clearGateRefusal,
  clearSyncCursor,
  concludeConflictAttempt,
  type ConflictAttemptOutcome,
  gateWedgeTipsMoved,
  isConflictAttemptDue,
  isConflictBudgetExhausted,
  isGateWedged,
  loadSyncCursor,
  loadSyncStreaks,
  MILESTONE_CONFLICT_ATTEMPT_BUDGET,
  MILESTONE_REFUSAL_CEILING,
  MILESTONE_SYNC_ESCALATION_THRESHOLD,
  openConflictAttempt,
  recordDefaultSha,
  recordSyncFailure,
  resetConflictLedgerOnSuccess,
  saveSyncCursor,
  saveSyncStreaks,
  type SyncStreakEntry,
  syncStreakKey,
  type SyncStreaks,
  trackingIssueFromMilestoneTitle,
} from "./milestone_sync_streak.ts";
import {
  type AgentAttemptAnnouncement,
  announceAgentAttempt,
} from "./milestone_sync_announcement.ts";
import { currentHost } from "./conflict_stage_timer.ts";
import {
  fileMergeFallbackIssue,
  type MergeFallbackFiling,
  type MergeFallbackOutcome,
} from "./merge_fallback_issue.ts";
import {
  failedAttemptDetails,
  type FallbackContext,
  fileFallbackFlag,
  readBehindSince,
} from "./milestone_fallback_flag.ts";
import { ensureLabelExists } from "./label_operations.ts";
import { executeRollback, type RollbackOutcome } from "./milestone_rollback.ts";
import {
  escalateRollbackFailure,
  requeueRolledBackChildren,
} from "./milestone_rollback_requeue.ts";
import { logAt } from "./log_sink.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Function signature for running gh CLI commands. */
export type GhCommandFn = (args: string[]) => Promise<string>;

/**
 * Function signature for resolving a repository's default branch.
 *
 * Issue #1509: Routed through `getRepoDefaultBranch` so the persistent
 * 7-day cache is shared with the rest of the worker.
 */
export type DefaultBranchFn = (repo: string) => Promise<Result<string>>;

/**
 * Function signature for syncing a milestone branch with the default branch.
 *
 * The outcome carries the conflict when the merge had one (Issue #1558), so
 * a resolution that favoured the default branch is escalated the same day
 * rather than discovered at rollup time.
 */
export type SyncBranchFn = (
  repo: string,
  milestoneBranch: string,
  defaultBranch: string,
  options: SyncBranchOptions,
) => Promise<Result<MilestoneSyncOutcome>>;

/** What the cycle allows one sync attempt to do (Issue #1778). */
export interface SyncBranchOptions {
  /**
   * Whether this attempt may climb the ladder's agent rung.
   *
   * False when too little of the handler's budget remains to cover a whole
   * agent run. A sync given `false` climbs the triage and the deterministic
   * rules and stops there.
   *
   * Issue #2309 removed the second reason it used to be false — a per-cycle
   * latch that spent the rung on the first branch to hold it. Every behind
   * branch is offered the rung now, and only the budget floor refuses one.
   */
  agentAllowed: boolean;
  /**
   * Called once when the attempt **actually enters** the agent rung
   * (Issue #2309).
   *
   * The grant alone cannot say whether the agent ran: a merge the
   * deterministic rules settle is offered the rung and never climbs it. The
   * rung's own binding calls this, so the announcement describes an attempt
   * that is genuinely running rather than one that was merely allowed.
   */
  onAgentRungEntered?: () => Promise<void> | void;
  /**
   * Seconds the agent may run, sized to the budget that is actually left
   * (Issue #1693).
   *
   * Absent means "keep the configured timeout" — the pass stated no deadline
   * or no agent timeout, so there is nothing to shrink it to. Present, it is
   * never more than the handler has: an agent promised more time than the
   * cycle holds is an agent the watchdog kills mid-edit, and that kill is the
   * shape this whole bound exists to stop repeating.
   */
  agentTimeoutSeconds?: number;
  /**
   * Set when the host disk budget cannot afford cargo builds this cycle
   * (Issue #4326). The value is the reason. Deno checks remain required
   * (see milestone_merge_only.ts).
   */
  mergeOnly?: string;
}

/** What a branch that has spent its conflict budget is handed to. */
export interface MilestoneRollbackRequest {
  /** Repository in `owner/repo` form. */
  repo: string;
  /** The milestone branch that cannot be merged into. */
  milestoneBranch: string;
  /** The default branch it conflicts with. */
  defaultBranch: string;
  /** Concluded conflict failures the branch has spent. */
  attempts: number;
  /** The last attempt's reason, so the hand-off says what it tripped on. */
  reason: string;
  /** Milestone title, so the re-queue notice can find the parent issue. */
  milestoneTitle: string;
  /** GitHub milestone number, for the oldest-child fallback. */
  milestoneNumber: number;
  /** Paths the last conflict named, when they are known. */
  conflictingPaths?: string[];
  /** Child PRs a previous roll-back already reverted. */
  alreadyReverted?: number[];
}

/**
 * Hand a branch whose conflict budget is exhausted to the roll-back
 * (Issue #1778).
 *
 * A branch that has spent every automatic attempt is rolled back, not
 * escalated: the merged children that touch the conflicting files are
 * reverted until the default branch merges cleanly (Issue #1771). Injected,
 * because the sync pass owns *when* that happens and the roll-back owns
 * *how* — and until the wiring lands the default says so in the log rather
 * than posting anything.
 */
export type MilestoneRollbackFn = (
  request: MilestoneRollbackRequest,
) => Promise<RollbackOutcome | void>;

/**
 * Git runner the wired roll-back uses in the repo's clone
 * (Issue #1781). `args` are the git arguments after the binary.
 */
export type RollbackGitFn = (
  repo: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** What a milestone branch that has rolled back and still conflicts is rebuilt from (Issue #4328). */
export interface MilestoneRebuildRequest {
  /** Repository in `owner/repo` form. */
  repo: string;
  /** The milestone branch to rebuild. */
  milestoneBranch: string;
  /** The default branch it is rebuilt onto. */
  defaultBranch: string;
  /** Milestone title, so the notice can find the escalation target. */
  milestoneTitle: string;
  /** GitHub milestone number, for the escalation target's fallback. */
  milestoneNumber: number;
  /** The open milestone PR against the branch, when there is one. */
  headPrNumber?: number;
  /**
   * The sub-PRs an earlier roll-back reverted off the branch (PR #4344
   * review). The rebuild leaves them out: their issues are re-queued for a
   * redo, and replaying them would put the work back beside its redo.
   */
  revertedPrs?: readonly number[];
}

/**
 * The rung after the roll-back (Issue #4328): rebuild the milestone branch
 * from its base tip and replay its merged sub-PRs. Resolves with the rebuild's
 * outcome, or nothing when no rebuild is wired — the caller then falls through
 * to the roll-back.
 */
export type MilestoneRebuildFn = (
  request: MilestoneRebuildRequest,
) => Promise<MilestoneRebuildOutcome | void>;

/**
 * Function signature for checking whether a repository has been cloned
 * locally (Issue #1519). Milestone sync is a local-git operation; if the
 * repo has never been cloned in this environment, the sync must be
 * skipped rather than reported as a failure.
 */
export type LocalCloneExistsFn = (repo: string) => Promise<boolean>;

/**
 * Function signature for reading the default branch's tip as local git sees
 * it (Issue #1776).
 *
 * The cadence gate spends this instead of an API call: `git rev-parse` after
 * the fetch that makes the ref current. A failure carries the reason git gave
 * — the gate then logs it and syncs, rather than reading an unknown tip as
 * "unchanged".
 */
export type DefaultTipShaFn = (
  repo: string,
  defaultBranch: string,
) => Promise<Result<string>>;

/** An active milestone discovered from the GitHub API. */
export interface ActiveMilestone {
  /** The milestone title (e.g., "v1.0"). */
  milestoneTitle: string;
  /**
   * The GitHub milestone number (the API id, not the title). An escalation
   * with no parent planning issue reads the milestone's open children through
   * it (Issue #1769).
   */
  milestoneNumber: number;
  /** The derived milestone branch name (e.g., "milestone/v1-0"). */
  milestoneBranch: string;
  /** The repository's default branch (e.g., "main", "Develop"). */
  defaultBranch: string;
}

/** Dependencies for the milestone branch sync orchestration. */
export interface MilestoneBranchSyncDeps {
  /** Repositories to scan (owner/repo format). */
  repos: string[];
  /** Function to execute gh CLI commands. */
  ghCommandFn: GhCommandFn;
  /**
   * Function that resolves the default branch for a repository.
   *
   * Optional. If omitted, falls back to calling `ghCommandFn` directly
   * (uncached). Production callers should inject `getRepoDefaultBranch`
   * so the persistent default-branch cache is used (Issue #1509).
   */
  defaultBranchFn?: DefaultBranchFn;
  /** Function to sync a milestone branch with the default branch. */
  syncBranchFn: SyncBranchFn;
  /**
   * Optional reader for the default branch's local tip (Issue #1776). When
   * supplied, a milestone whose branch was last synced against this very tip
   * is skipped; when omitted, or when it cannot read the tip, every milestone
   * is synced.
   */
  defaultTipShaFn?: DefaultTipShaFn;
  /**
   * Optional check for whether the repo has a local clone (Issue #1519).
   * When supplied and it returns `false`, the repo is skipped with no
   * sync attempt — git commands against a non-existent working directory
   * would otherwise be reported as a sync failure.
   */
  localCloneExistsFn?: LocalCloneExistsFn;
  /** Logging function. */
  log: (message: string) => void;
  /**
   * Lease a repository's shared clone for the duration of its sync
   * (Issue #2030). `null` means an issue slot holds it and the repository
   * is deferred to the next cycle. Omitted means nothing runs concurrently.
   */
  leaseRepoFn?: (repo: string) => RepoLease | null;
  /**
   * Take the cross-host claim for a branch before syncing it (Issue #2030).
   * `held-elsewhere` skips the branch this cycle without opening an
   * attempt; `unknown` proceeds as if there were no claim. Omitted means
   * no claim is taken.
   */
  claimSyncFn?: (repo: string, milestoneBranch: string) => Promise<SyncClaim>;
  /** Release the claim once the sync concluded; best-effort. */
  releaseSyncClaimFn?: (repo: string, milestoneBranch: string) => Promise<void>;
  /**
   * Whether another host holds the cross-host PR lock (Issue #2965).
   *
   * True means the conflict takeover already owns this PR, so the sync
   * leaves it alone. Omitted: no lock is consulted. Production wires
   * {@link prUpdateLockIsHeld}, which ignores a lock the fleet did not post.
   */
  prUpdateLockHeldFn?: (repo: string, prNumber: number) => Promise<boolean>;
  /**
   * Take the same cross-host PR lock before merging an open milestone PR
   * (Issue #2965).
   *
   * The takeover becomes due at the same moment this pass does. Without the
   * lock, a takeover that starts while this merge is still running spends a
   * second attempt in the same window. `acquired: false` means another host
   * holds it and this pass spends nothing. Omitted: no lock is taken.
   */
  acquireHeadLockFn?: (
    repo: string,
    prNumber: number,
  ) => Promise<{ acquired: boolean; release: () => Promise<void> }>;
  /**
   * Optional self-heal event sink (Issue #4260). Production wires
   * `emitSelfHealEventAuto` so every failed sync leaves a forensic
   * record; when omitted (tests), nothing is written.
   */
  emitSelfHealEvent?: (event: {
    module: string;
    action: string;
    reason: string;
    result: "ok" | "skipped" | "failed";
  }) => Promise<boolean>;
  /**
   * Path of the sync cursor file (Issue #2215). When set, a pass that stops
   * early (out of budget, or past the run target, Issue #4243) records the
   * repository it stopped at, and the next pass starts there; a completed pass clears it. Unset: every pass starts
   * from the first repository.
   */
  cursorPath?: string;
  /**
   * Least handler budget (ms) a milestone sync is started with
   * (Issue #2215). Default {@link MIN_MS_PER_MILESTONE_SYNC}.
   */
  minMsPerMilestoneSync?: number;
  /**
   * Path of the per-branch failure-streak file (Issue #4260, proposal 2).
   * When set, a branch that fails to sync for
   * {@link MILESTONE_SYNC_ESCALATION_THRESHOLD} consecutive cycles gets a
   * single needs-human comment on its tracking issue, and a success clears
   * the streak. Unset (tests, ad hoc callers): no streak tracking.
   */
  streakPath?: string;
  /**
   * Fleet-identity inputs for the diagnostic close-out (Issue #1769). Omitted
   * (production) means "read the configured fleet identity"; a test states
   * the fleet instead of writing a config file.
   */
  dedupAuthors?: AlertDedupAuthorOptions;
  /**
   * How far one milestone branch is behind the default branch, in commits
   * (Issue #2309).
   *
   * Measured once per branch before a repository's pass, so the branches are
   * synced longest-behind first: the branch carrying the most drift is the
   * one most likely to conflict, and the one whose conflict is cheapest to
   * settle today rather than a week from now. Omitted (most tests, ad hoc
   * callers): the listing order stands and nothing is measured.
   */
  behindCountFn?: (
    repo: string,
    milestoneBranch: string,
    defaultBranch: string,
  ) => Promise<Result<number>>;
  /**
   * The host this sweep runs on, for the running-attempt announcement
   * (Issue #2309). Defaults to the worker's own {@link currentHost}.
   */
  hostFn?: () => string;
  /**
   * Ask whether a sync that would merge — and so run the repository's own
   * build and test to verify it — may run its build this cycle (Issue #3178,
   * Issue #4326). `defer`: the branch waits this cycle, with the reason in the
   * log. `merge-only`: cargo builds wait for CI, Deno checks remain, and the reason is
   * passed on as {@link SyncBranchOptions.mergeOnly}. `build`: proceed.
   * Omitted: nothing is gated. Production wires `heavyBuildAdmission` against
   * the repository's shared clone.
   */
  heavyBuildGateFn?: (repo: string) => Promise<HeavyBuildAdmission>;
  /**
   * Release the headroom {@link heavyBuildGateFn} held for a repository's pass
   * (Issue #5797). Called when the repository's pass ends, whatever the
   * outcome and whether or not a sync ran; must not throw.
   */
  releaseBuildHoldFn?: (repo: string) => void | Promise<void>;
  /**
   * Release the build artefacts a repository's pass left in the ephemeral
   * cargo root once the pass is over, rather than leaving them to the
   * relaunch (Issue #3178). Called only when a sync ran; best-effort.
   */
  releaseBuildArtefactsFn?: (repo: string) => Promise<void>;
  /**
   * Post the running-attempt announcement (Issue #2309). Defaults to
   * {@link announceAgentAttempt} through this pass's `ghCommandFn`.
   */
  announceAgentAttemptFn?: (
    announcement: AgentAttemptAnnouncement,
  ) => Promise<boolean>;
  /**
   * Watchdog deadline of the handler this sweep runs inside (Issue #1778).
   *
   * An agent rung is only offered while the budget left covers a whole agent
   * run plus the work around it. Omitted means the pass is unbounded, and the
   * rung is offered on its own merits.
   */
  deadlineEpochMs?: number;
  /**
   * The agent timeout one conflict resolution would be granted, in
   * milliseconds (Issue #1778). Defaults to the merge-conflict drain's own
   * floor, {@link DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT}.
   */
  agentTimeoutMs?: number;
  /**
   * Budget reserved for everything a resolution does outside the agent —
   * the fetch, the merge, the gates, the push. Defaults to
   * {@link DEFAULT_CONFLICT_ATTEMPT_OVERHEAD_MS}.
   */
  attemptOverheadMs?: number;
  /**
   * Agent time that must remain before an agent rung is started at all.
   * Defaults to the drain's own {@link DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT}.
   */
  minMsPerAgentAttempt?: number;
  /** Clock seam (epoch milliseconds); defaults to `Date.now`. */
  now?: () => number;
  /**
   * Where a branch that has spent its conflict budget is handed
   * (Issue #1778). Defaults to {@link executeRollback} when
   * {@link rollbackGitFn} is set, otherwise one log line.
   */
  rollbackFn?: MilestoneRollbackFn;
  /**
   * Git in the repo's clone, used by the default roll-back to run
   * {@link executeRollback} (Issue #1781). Omitted (most tests): the
   * default stays the "not yet available" log line.
   */
  rollbackGitFn?: RollbackGitFn;
  /**
   * Where a branch whose roll-back has already been spent, and which still
   * conflicts, is rebuilt (Issue #4328). Defaults to {@link
   * abandonAndRebuildMilestone} through {@link rollbackGitFn} and this pass's
   * `ghCommandFn`; with no git runner the default says so in the log and the
   * sweep falls through to the roll-back.
   */
  rebuildFn?: MilestoneRebuildFn;
  /**
   * The merge gate the default rebuild runs on the rebuilt tree in the repo's
   * clone before delivering it (PR #4344 review). Unset, the default rebuild
   * refuses to run — an unchecked rebuild could push the very tree the sync's
   * gate refused — and the sweep falls through to the roll-back.
   */
  rebuildGateFn?: (repo: string) => Promise<MergeGateOutcome>;
  /**
   * File (or append to) the one `merge-fallback` flag issue every fallback
   * leaves behind (Issues #2304, #2311; none for an unreproduced one, Issue
   * #6334). Defaults to
   * {@link fileMergeFallbackIssue} through this pass's `ghCommandFn`, so a
   * test that injects `gh` sees the real filing calls.
   */
  fileMergeFallbackFn?: (
    filing: MergeFallbackFiling,
  ) => Promise<Result<MergeFallbackOutcome>>;
  /**
   * Rebuild the milestone branch from the default branch plus the children
   * already merged into it (Issue #4328). Omitted: the rung is recorded and
   * the next cycle closes the milestone. A true result means the branch landed.
   */
  rebuildMilestoneFn?: (
    request: MilestoneRollbackRequest,
  ) => Promise<boolean>;
  /**
   * Close the milestone and requeue its open issues (Issue #4328). Omitted:
   * the pass does it through `ghCommandFn`. A true result means it retired.
   */
  closeMilestoneFn?: (
    request: MilestoneRollbackRequest,
  ) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// The conflict ledger's decisions, as pure functions (Issue #1778)
// ---------------------------------------------------------------------------

/** The ladder rung a conflict failure got as far as. */
export type ConflictLadderRung = "triage" | "rules" | "agent";

/** What the ledger records for one failed sync. */
export interface ConflictConclusion {
  /** How the attempt concluded; only `failed` spends the budget. */
  outcome: ConflictAttemptOutcome;
  /** One line naming what it tripped on. */
  reason: string;
  /** The rung that could not decide, when the failure was a conflict. */
  rung?: ConflictLadderRung;
  /**
   * Set on a not-charged conflict refusal — the merge gate refused the
   * resolution (Issue #4328). Counted against {@link MILESTONE_REFUSAL_CEILING}.
   * A cycle-budget deferral (Issue #4517) and a cargo-budget withhold (Issues
   * #4326, #4588) are not refusals and are not counted.
   */
  refusal?: true;
  /**
   * Set when a refusal has reached the ceiling and must climb to the roll-back
   * (Issue #4328). Only {@link escalateRepeatedRefusal} sets it.
   */
  exhaust?: true;
}

/**
 * The reason a climb quotes (Issue #6334). An intermittent latest verdict must
 * not hide a deterministic refusal earlier in the streak, which would file no
 * coding issue. A refusal with no recorded reason is not proven intermittent.
 */
function climbReason(
  latest: string,
  refusedBefore: number,
  ceiling: number,
  recorded: readonly string[],
): string {
  if (!isIntermittentGateReason(latest)) return latest;
  const deterministic = recorded.findLast((r) => !isIntermittentGateReason(r));
  if (deterministic !== undefined) return deterministic;
  return recorded.length < Math.min(refusedBefore, ceiling)
    ? MERGE_GATE_REFUSED_RESOLUTION
    : latest;
}

/**
 * Escalate a refusal that has repeated to the ceiling (Issue #4328).
 *
 * A refused conflict never spends the budget, so a branch refused every cycle
 * would be retried for ever. Once it has been refused `ceiling` cycles in a
 * row, this verdict becomes a charged failure marked for the roll-back. Any
 * other verdict, or a refusal below the ceiling, passes through unchanged. A
 * cycle-budget deferral carries no `refusal` (Issue #4517), so it never
 * reaches the ceiling and is returned unchanged.
 *
 * @param verdict - The verdict {@link judgeSyncFailure} reached
 * @param refusedBefore - Consecutive refusals already on the ledger
 * @param ceiling - Consecutive refusals tolerated before the climb
 * @param refusalReasons - The streak's recorded reasons; omitted reads as not
 *   recorded
 */
export function escalateRepeatedRefusal(
  verdict: ConflictConclusion,
  refusedBefore: number,
  ceiling: number = MILESTONE_REFUSAL_CEILING,
  refusalReasons: readonly string[] = [],
): ConflictConclusion {
  // A cargo-budget withhold never climbs: a full disk is the host's fault,
  // not the branch's, and rolling the branch back frees no disk. It waits for
  // the host like every other disk stop. Climbing here filed a
  // `merge-fallback` issue on every milestone of a host short of disk. The
  // withhold is not a refusal either (Issue #4588), so this early return is
  // defence in depth: the verdict carries no `refusal` to count in the first
  // place.
  if (verdict.reason === CARGO_BUDGET_AGENT_WITHHELD) return verdict;
  if (!verdict.refusal || refusedBefore < ceiling) return verdict;
  return {
    outcome: "failed",
    reason: `refused ${refusedBefore} cycles in a row (${
      climbReason(verdict.reason, refusedBefore, ceiling, refusalReasons)
    }) — climbing to the next rung`,
    ...(verdict.rung ? { rung: verdict.rung } : {}),
    exhaust: true,
  };
}

/**
 * Least handler budget a milestone sync is started with (Issue #2215): a
 * fetch, a merge, the merged tree's own check and a push. Below it the pass
 * stops cleanly, records where it stopped, and the next cycle resumes there
 * — instead of the watchdog abandoning the handler mid-merge with nothing
 * logged and the next pass starting over from the first repository.
 */
export const MIN_MS_PER_MILESTONE_SYNC = 3 * 60 * 1000;

/**
 * The repositories in pass order: from `startAt` round to the one before
 * it (Issue #2215). A start the list does not carry leaves the order as is.
 */
export function rotateReposFrom(
  repos: readonly string[],
  startAt: string | undefined,
): string[] {
  const index = startAt === undefined ? -1 : repos.indexOf(startAt);
  if (index <= 0) return [...repos];
  return [...repos.slice(index), ...repos.slice(0, index)];
}

/** One milestone branch and how far behind the default branch it is. */
export interface MeasuredMilestone {
  milestone: ActiveMilestone;
  /** Commits the default branch carries that the milestone branch does not. */
  behindBy?: number;
}

/**
 * A repository's milestone branches in pass order: longest behind first
 * (Issue #2309).
 *
 * The branch furthest behind is the one whose merge is largest, most likely
 * to conflict, and most expensive to leave — so it is the one that gets the
 * cycle's budget while there is budget to give. A branch whose count could
 * not be measured sorts as 0: an unmeasurable branch is usually one that no
 * longer exists on the remote, and the pass skips it a moment later anyway.
 *
 * Stable, so equal counts keep the listing order and the pass is
 * deterministic for a repository whose branches are all level.
 *
 * @param measured - The repository's milestones with their behind counts
 */
export function orderMilestonesByBehind(
  measured: readonly MeasuredMilestone[],
): ActiveMilestone[] {
  return [...measured]
    .sort((a, b) => (b.behindBy ?? 0) - (a.behindBy ?? 0))
    .map((entry) => entry.milestone);
}

/**
 * Measure a repository's milestone branches and order them longest-behind
 * first (Issue #2309).
 *
 * One `git rev-list --count` per branch, the same measurement
 * `milestone_presync.ts` makes — and only when there is an order to decide:
 * a repository with one milestone is handed straight back unmeasured, as is
 * a caller that injected no measurement.
 *
 * A branch the ledger already records against this default tip is level by
 * construction, so it is not measured at all: the cheap cadence path below
 * skips it a moment later, and an idle cycle must not pay a fetch per branch
 * to decide an order that will not be used.
 *
 * A count that cannot be read is said out loud and the branch sorts as level,
 * so it is still visited — ordering must never be the reason a branch is not
 * synced.
 */
async function orderRepoMilestones(
  repo: string,
  milestones: readonly ActiveMilestone[],
  behindCountFn: MilestoneBranchSyncDeps["behindCountFn"],
  atDefaultTip: (milestone: ActiveMilestone) => boolean,
  log: (message: string) => void,
): Promise<MeasuredMilestone[]> {
  if (!behindCountFn || milestones.length < 2) {
    return milestones.map((milestone) => ({ milestone }));
  }

  const measured: MeasuredMilestone[] = [];
  for (const milestone of milestones) {
    let behindBy: number | undefined;
    if (atDefaultTip(milestone)) {
      measured.push({ milestone, behindBy: 0 });
      continue;
    }
    /** Says what went wrong and that the order is the poorer for it. */
    const unmeasured = (reason: string): void =>
      logAt(
        log,
        "warn",
        `Could not measure how far '${milestone.milestoneBranch}' ` +
          `in ${repo} is behind '${milestone.defaultBranch}': ${reason} — it ` +
          `sorts as level in this cycle's order and is still synced ` +
          `(Issue #2309)`,
      );
    try {
      const count = await behindCountFn(
        repo,
        milestone.milestoneBranch,
        milestone.defaultBranch,
      );
      // The measurement reports a failure as a Result; the ref validation
      // inside a production `behindCountFn` throws, so both are handled.
      if (count.ok) behindBy = count.value;
      else unmeasured(count.error.message);
    } catch (err) {
      unmeasured(err instanceof Error ? err.message : String(err));
    }
    measured.push({
      milestone,
      ...(behindBy !== undefined ? { behindBy } : {}),
    });
  }

  const ordered = orderMilestonesByBehind(measured);
  const byBranch = new Map(
    measured.map((entry) => [entry.milestone.milestoneBranch, entry.behindBy]),
  );
  log(
    `Milestone sync order for ${repo}, longest behind first: ${
      ordered.map((m) => {
        const behind = byBranch.get(m.milestoneBranch);
        return `${m.milestoneBranch} (${
          behind === undefined ? "unknown" : behind
        } behind)`;
      }).join(", ")
    } (Issue #2309)`,
  );
  // The measurement travels with the order (Issue #2311): a fallback reports
  // how far behind the branch had fallen, and re-measuring it afterwards
  // would read the state the roll-back has already changed.
  return ordered.map((milestone) => {
    const behindBy = byBranch.get(milestone.milestoneBranch);
    return { milestone, ...(behindBy !== undefined ? { behindBy } : {}) };
  });
}

/**
 * What the cycle may grant one conflict resolution's agent rung
 * (Issue #1778).
 *
 * The merge-conflict drain's shape, spending the drain's own constants and
 * both halves of its rule (`merge_conflict_drain.ts`):
 *
 * - **A floor.** An agent run is not started at all unless the budget left,
 *   less what the resolution spends outside the agent, still covers
 *   {@link DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT}. Ten minutes was enough to
 *   *start* the resolution killed mid-edit on NEAT-AI-core#637 and never
 *   enough to finish it (Issue #1693).
 * - **A clamp.** What is granted is never more than that budget, so an agent
 *   that runs to its full grant still has room to conclude rather than being
 *   killed on the way there. Gating on the *configured* timeout instead would
 *   refuse the rung on every cycle a run's remaining budget is shorter than
 *   `claudeTimeout` — which is almost all of them — and silently disable the
 *   ladder's last rung.
 *
 * A pass with no deadline is unbounded: the rung is allowed and the agent
 * keeps its configured timeout.
 *
 * @param opts.deadlineEpochMs - The handler's watchdog deadline, when it has one
 * @param opts.nowMs - Current time in epoch milliseconds
 * @param opts.agentTimeoutMs - The agent timeout a resolution would otherwise get
 * @param opts.attemptOverheadMs - Budget the resolution spends outside the agent
 * @param opts.minMsPerAttempt - Agent time that must remain to start one at all
 */
export function grantAgentRun(opts: {
  deadlineEpochMs?: number;
  nowMs: number;
  agentTimeoutMs?: number;
  attemptOverheadMs?: number;
  minMsPerAttempt?: number;
}): SyncBranchOptions {
  if (opts.deadlineEpochMs === undefined) return { agentAllowed: true };
  const overhead = opts.attemptOverheadMs ??
    DEFAULT_CONFLICT_ATTEMPT_OVERHEAD_MS;
  const floor = opts.minMsPerAttempt ?? DEFAULT_MIN_MS_PER_CONFLICT_ATTEMPT;
  const attemptBudgetMs = opts.deadlineEpochMs - opts.nowMs - overhead;
  if (attemptBudgetMs < floor) return { agentAllowed: false };
  if (opts.agentTimeoutMs === undefined) return { agentAllowed: true };
  return {
    agentAllowed: true,
    // Never below a second: a nonsense bound must not become a nonsense
    // grant. The floor above already guarantees a sane value.
    agentTimeoutSeconds: Math.max(
      1,
      Math.floor(Math.min(opts.agentTimeoutMs, attemptBudgetMs) / 1000),
    ),
  };
}

/**
 * Whether another conflict-resolution attempt is due for this branch
 * (Issue #1778).
 *
 * The ledger's own rule ({@link isConflictAttemptDue}): due unless an attempt
 * is open on this host. A branch with no ledger entry has nothing open, so it
 * is due. There is no deferral to wait out since Issue #2305 — a charged
 * failure spends one of the branch's two attempts and the next is due at
 * once.
 *
 * @param entry - The branch's ledger entry, or undefined when it has none
 */
export function conflictAttemptDue(
  entry: SyncStreakEntry | undefined,
): boolean {
  return entry === undefined || isConflictAttemptDue(entry);
}

/**
 * The rung a conflict failure got as far as, read from the reasons the
 * escalation carries (Issue #1778).
 *
 * Each rung of the ladder writes its own prefix into the reason it leaves on
 * an undecided file, so the reasons are the record of how far the merge got —
 * there is no second field to keep in step with them.
 *
 * @param reasons - The escalated files' reasons, as the ladder wrote them
 */
export function failedConflictRung(
  reasons: readonly string[],
): ConflictLadderRung {
  if (reasons.some((reason) => reason.includes("agent:"))) return "agent";
  if (
    reasons.some((reason) =>
      reason.includes("no resolution agent was available")
    )
  ) {
    return "rules";
  }
  return "triage";
}

/**
 * Judge a failed sync against the branch's conflict budget (Issue #1778).
 *
 * Only a conflict every automatic rung reached and none could settle is the
 * branch's to answer for. A gate that refused the resolution, a merged tree
 * the gate could not verify (Issue #4847), a push a repository ruleset
 * declined, and an ordinary git failure are all conclusions the branch is not
 * charged for — each keeps whatever reporting it already had. A merged tree
 * the repository's own check actually rejects is charged (Issue #4304). So is a
 * conflict on a branch that was never offered the agent this cycle: charging
 * it would spend an attempt on a rung it never climbed.
 *
 * Two endings of an agent run are told apart (Issue #2305):
 *
 * - The agent ran out **its own** ceiling. That is a judged attempt — the
 *   rung was climbed and the conflict beat it — so it is charged `failed`
 *   like any other agent failure.
 * - The **worker** ended the run at the cycle deadline
 *   ({@link AGENT_RUN_ENDED_BY_WORKER}). Nothing about the conflict was
 *   decided, so it concludes `disrupted` and the branch keeps its budget.
 *
 * A provider that refused the run ({@link AGENT_PROVIDER_UNAVAILABLE} — a 402,
 * an auth failure, an exhausted 429/5xx) is `disrupted` too: the conflict was
 * never looked at, so no attempt is spent and no roll-back or merge-fallback
 * follows (Issue #2613). So is a run the host stopped for want of disk or
 * memory ({@link AGENT_STOPPED_BY_HOST}, Issue #6043).
 *
 * @param error - The failure the sync returned
 * @param agentAllowed - Whether this attempt was offered the agent rung
 */
/**
 * The conflict resolver declined the merge (Issue #4328).
 *
 * The wording is shared with a worker kill and a provider outage, so it is
 * not by itself a charge. {@link judgeSyncFailure} decides those first.
 */
export function isConflictResolverRefusal(error: Error): boolean {
  const message = error.message;
  return message.includes("Refusing to resolve the merge") &&
    message.includes("conflicted file");
}

/**
 * Ledger reason once a resolver refusal has been charged. The agent rung's
 * cause follows in parentheses when the refusal carried one (Issue #5806).
 */
export const CONFLICT_RESOLVER_DECLINED = "the conflict resolver declined";

/** Ledger reason once the merged tree fails the repository check. */
export const MERGE_GATE_REFUSED_TREE = "the merge gate refused the merged tree";

/**
 * Ledger reason when the gate refused a resolution the worker made. The gate's
 * cause follows in parentheses when the refusal carried one (Issue #5162); an
 * older escalation with no cause gives the bare reason.
 */
export const MERGE_GATE_REFUSED_RESOLUTION =
  "the merge gate refused the resolution";

/**
 * Ledger reason when the merge gate could not verify the merged tree (Issue
 * #4847). Verification was unavailable (a timed-out or unrunnable check, an
 * unreadable tree, a toolchain too old for the tree), so this is not a verdict
 * on the tree. It is not charged. The cause follows in parentheses.
 */
export const MERGE_GATE_UNVERIFIED_TREE =
  "the merge gate could not verify the merged tree";

/**
 * Whether a ledger reason records a merge-gate refusal (Issue #4847). A reason
 * written by an older worker carries the bare {@link MERGE_GATE_REFUSED_TREE};
 * a newer one adds the cause in parentheses. Both match. The unverified reason
 * does not: it is not a refusal.
 */
export function isMergeGateRefusedReason(reason: string): boolean {
  return reason === MERGE_GATE_REFUSED_TREE ||
    reason.startsWith(`${MERGE_GATE_REFUSED_TREE} (`);
}

/**
 * Whether a ledger reason records a resolver decline, bare (older workers) or
 * with its cause in parentheses (Issue #5806).
 */
export function isResolverDeclinedReason(reason: string): boolean {
  return reason === CONFLICT_RESOLVER_DECLINED ||
    reason.startsWith(`${CONFLICT_RESOLVER_DECLINED} (`);
}

/**
 * Ledger reason when a merge-only cycle withholds the agent because a cargo
 * build would not fit the host (Issue #4326). Never charged: the branch waits
 * for the host to recover, and {@link escalateRepeatedRefusal} never climbs it.
 * It is not a refusal, so it adds nothing to {@link SyncStreakEntry.refusedCycles}
 * and never pre-loads the refusal ceiling (Issue #4588).
 */
export const CARGO_BUDGET_AGENT_WITHHELD = "cargo budget withheld the agent";

/**
 * Ledger reason when a conflict is deferred because too little of the cycle
 * was left to offer the agent (Issue #4517). It waits for a cycle with the
 * runway. It is not a refusal, so it is never counted toward the roll-back,
 * and it adds nothing to {@link SyncStreakEntry.resolverDeclines}, which the
 * recovery ladder reads as prior declines (Issue #4587).
 */
export const AGENT_DEFERRED_CYCLE_BUDGET = "agent deferred: cycle budget";

/**
 * A charged refusal the recovery ladder owns (Issue #4328).
 *
 * A resolver decline and a merged-tree check failure climb the same rungs.
 * A worker kill, a provider outage, and a skipped agent do not.
 */
function climbsRecoveryLadder(reason: string): boolean {
  return isResolverDeclinedReason(reason) ||
    isMergeGateRefusedReason(reason) ||
    (reason.includes("Refusing to resolve the merge") &&
      reason.includes("conflicted file"));
}

/**
 * The ladder left the conflict undecided, and nothing says the agent was
 * killed or unavailable (Issue #4328).
 */
function isGenuineUndecidedConflict(error: Error): boolean {
  const message = error.message;
  return message.includes("every rung of the ladder left them undecided") ||
    isConflictResolverRefusal(error);
}

/** One rung of the resolver-refusal ladder (Issue #4328). */
export type ResolverRecoveryRung = "resolve" | "rollback" | "rebuild" | "close";

const RECOVERY_ROLLBACK = "recovery rung: rollback";
const RECOVERY_REBUILD = "recovery rung: rebuild";
const RECOVERY_CLOSE = "recovery rung: close";

/**
 * The rung a resolver refusal has reached after `priorRefusals` concluded
 * cycles (Issue #4328).
 *
 * The next cycle after a full budget of refusals is the roll-back. The cycle
 * after that rebuilds. The one after that closes the milestone. A branch
 * that has already been refused for several budgets goes straight to the
 * rung those refusals have earned, so it is not left behind for another budget.
 */
export function nextResolverRecoveryRung(
  priorRefusals: number,
  budget: number = MILESTONE_CONFLICT_ATTEMPT_BUDGET,
): ResolverRecoveryRung {
  if (priorRefusals < budget) return "resolve";
  if (priorRefusals < budget * 2) return "rollback";
  if (priorRefusals < budget * 3) return "rebuild";
  return "close";
}

/**
 * The recovery rung due before this cycle's merge, or null to resolve.
 *
 * A rung already taken advances: roll-back then rebuild, rebuild then close.
 * Close is not repeated.
 */
export function resolverRungDue(
  entry: SyncStreakEntry | undefined,
): Exclude<ResolverRecoveryRung, "resolve"> | null {
  const reason = entry?.lastAttempt?.reason;
  if (reason === undefined || entry === undefined) return null;
  if (reason === RECOVERY_CLOSE) return null;
  if (reason === RECOVERY_REBUILD) return "close";
  if (reason === RECOVERY_ROLLBACK) return "rebuild";
  if (!climbsRecoveryLadder(reason)) return null;
  const rung = nextResolverRecoveryRung(entry.resolverDeclines ?? 0);
  // A roll-back already spent on the branch hands off to the rebuild-first
  // path instead (Issue #4328, PR #4344).
  if (rung === "rollback" && isRollbackSpent(entry)) return null;
  return rung === "resolve" ? null : rung;
}

/**
 * A roll-back, landed or failed, has already been spent on this branch. The
 * rebuild rung follows it, so the ladder's roll-back rung is not taken again
 * (Issue #4328).
 */
function isRollbackSpent(entry: SyncStreakEntry): boolean {
  return (entry.rollbacks ?? 0) + (entry.rollbackFailures ?? 0) > 0;
}

export function judgeSyncFailure(
  error: Error,
  agentAllowed: boolean,
): ConflictConclusion {
  if (isConflictEscalation(error)) {
    if (error.gateFailure) {
      return {
        outcome: "not-charged",
        reason: isMergeGateCause(error.gateCause)
          ? `${MERGE_GATE_REFUSED_RESOLUTION} (${
            describeMergeGateCause(error.gateCause)
          })`
          : MERGE_GATE_REFUSED_RESOLUTION,
        refusal: true,
      };
    }
    const reasons = error.analyses.map((a) => a.reason);
    // A kill or an outage wears the same refusal text as an undecided
    // conflict. Neither looked at the conflict, so neither is charged
    // (Issue #4328).
    if (reasons.some((reason) => reason.includes(AGENT_RUN_ENDED_BY_WORKER))) {
      return {
        outcome: "disrupted",
        reason: "the run was ended by the worker before the agent finished",
        rung: "agent",
      };
    }
    const cargoWithheld = reasons.find((r) =>
      r.includes(CARGO_BUDGET_AGENT_WITHHELD)
    );
    if (cargoWithheld !== undefined) {
      // Issue #4588: a withhold waits for the host's disk. It is not a refusal
      // the merge gate made, so it adds nothing to `refusedCycles`.
      return {
        outcome: "not-charged",
        reason: CARGO_BUDGET_AGENT_WITHHELD,
        rung: "agent",
      };
    }
    const refused = reasons.find((r) =>
      r.includes(AGENT_PROVIDER_UNAVAILABLE) ||
      r.includes(AGENT_STOPPED_BY_HOST)
    );
    if (refused !== undefined) {
      return {
        outcome: "disrupted",
        reason: refused.replace(/^agent: /, ""),
        rung: "agent",
      };
    }
    const rung = failedConflictRung(reasons);
    if (!agentAllowed) {
      // Issue #4517: a deferral is not a refusal, so it is never counted
      // toward the ceiling and never climbs to the roll-back.
      return {
        outcome: "not-charged",
        reason: AGENT_DEFERRED_CYCLE_BUDGET,
        rung,
      };
    }
    if (isGenuineUndecidedConflict(error)) {
      return {
        outcome: "failed",
        reason: isConflictDeclineCause(error.declineCause)
          ? `${CONFLICT_RESOLVER_DECLINED} (${
            describeConflictDeclineCause(error.declineCause)
          })`
          : CONFLICT_RESOLVER_DECLINED,
        rung,
      };
    }
    return {
      outcome: "failed",
      reason: `conflict unresolved at rung ${rung}`,
      rung,
    };
  }
  // An unreadable merge stage, or any other non-escalation that uses the
  // resolver's refusal wording, is the ladder's to answer (Issue #4328).
  if (isConflictResolverRefusal(error)) {
    return {
      outcome: "failed",
      reason: CONFLICT_RESOLVER_DECLINED,
    };
  }
  if (isMergeGateFailure(error)) {
    // Issue #4304: a clean merge whose tree the repository's own check
    // refuses is a conflict git could not see. It is charged, so the budget,
    // the roll-back and the `merge-fallback` flag answer it, exactly as they
    // answer a textual conflict — it is never handed to a human.
    //
    // Issue #4847: only a check that ran and rejected the tree is a verdict on
    // it. A check that timed out, could not be run, could not read the tree or
    // needed a newer rustc was not verified, so it is not charged. It is
    // re-checked next cycle, and `escalateRepeatedRefusal` bounds the repeats.
    const cause = mergeGateFailureCause(error);
    if (cause === undefined) {
      return {
        outcome: "failed",
        reason: MERGE_GATE_REFUSED_TREE,
      };
    }
    if (MERGE_GATE_UNVERIFIED_CAUSES.has(cause)) {
      return {
        outcome: "not-charged",
        reason: `${MERGE_GATE_UNVERIFIED_TREE} (${
          describeMergeGateCause(cause)
        })`,
        refusal: true,
      };
    }
    return {
      outcome: "failed",
      reason: `${MERGE_GATE_REFUSED_TREE} (${describeMergeGateCause(cause)})`,
    };
  }
  if (isRuleViolationPush(error.message)) {
    return { outcome: "not-charged", reason: "push rejected by ruleset" };
  }
  const firstLine = error.message.split("\n")[0]!.trim();
  return {
    outcome: "not-charged",
    reason: `non-conflict git failure: ${firstLine}`,
  };
}

/**
 * The default hand-off for an exhausted budget (Issue #1778): one log line,
 * and nothing posted to anyone.
 *
 * The roll-back that belongs here is Issue #1771's, and it is wired by the
 * sub-issue that lands it. Until then the branch's state is loud in the log
 * rather than quietly reported as an ordinary failure — and it is still not
 * a `needs-human` label or a diagnostic issue, which is the whole point of
 * the budget.
 */
function isRollbackOutcome(
  value: RollbackOutcome | void,
): value is RollbackOutcome {
  return value !== undefined && typeof value === "object" &&
    typeof value.merged === "boolean" && Array.isArray(value.reverted);
}

/**
 * Apply a roll-back's GitHub half and update the ledger (Issues #1781,
 * #2311).
 *
 * Both outcomes file the one `merge-fallback` flag and link it from the
 * notice on the escalation target (an unreproduced fallback files none, Issue
 * #6334). `merged: true` then resets the budget,
 * increments `rollbacks`, records the reverted SHAs and re-queues the
 * children. `merged: false` posts the notice and leaves the ledger as it
 * stands — no `needs-human`, and the branch is offered its two runs again
 * once the default tip moves.
 */
async function applyRollbackOutcome(opts: {
  repo: string;
  milestone: ActiveMilestone;
  entry: SyncStreakEntry;
  outcome: RollbackOutcome;
  attempts: number;
  fallback: FallbackContext;
  /** The default-branch tip this cycle merged from, when it was read. */
  defaultSha?: string;
  fileMergeFallbackFn: (
    filing: MergeFallbackFiling,
  ) => Promise<Result<MergeFallbackOutcome>>;
  ghCommandFn: GhCommandFn;
  log: (message: string) => void;
  emitSelfHealEvent?: MilestoneBranchSyncDeps["emitSelfHealEvent"];
}): Promise<SyncStreakEntry> {
  const { repo, milestone, outcome, attempts, ghCommandFn, log } = opts;
  let entry = opts.entry;

  // Filed before anything is reset or re-queued: the flag reports the spent
  // budget, and `resetConflictLedgerOnSuccess` below drops it.
  const flagIssue = await fileFallbackFlag({
    repo,
    branch: {
      milestoneBranch: milestone.milestoneBranch,
      defaultBranch: milestone.defaultBranch,
    },
    // Both spent runs when the ledger carries them; the last one alone when an
    // older ledger file is all there is.
    runs: entry.failedAttempts ??
      (entry.lastAttempt ? [entry.lastAttempt] : []),
    outcome,
    fallback: opts.fallback,
    fileMergeFallbackFn: opts.fileMergeFallbackFn,
    log,
    ...(opts.emitSelfHealEvent
      ? { emitSelfHealEvent: opts.emitSelfHealEvent }
      : {}),
  });

  if (outcome.merged) {
    const nextRollbacks = (entry.rollbacks ?? 0) + 1;
    // Issue #4587: a landed roll-back is not a landed sync, and it never
    // touched the decline count, so the declines carry over the reset. The
    // rebuild rung after a spent roll-back depends on them.
    const declines = entry.resolverDeclines;
    entry = resetConflictLedgerOnSuccess(entry);
    entry.rollbacks = nextRollbacks;
    if (declines !== undefined) entry.resolverDeclines = declines;
    const prs = new Set(entry.revertedPrs ?? []);
    const shas = new Set(entry.revertedShas ?? []);
    for (const child of outcome.reverted) {
      prs.add(child.prNumber);
      if (child.sha) shas.add(child.sha);
    }
    entry.revertedPrs = [...prs];
    entry.revertedShas = [...shas];
    await requeueRolledBackChildren({
      repo,
      milestoneTitle: milestone.milestoneTitle,
      milestoneNumber: milestone.milestoneNumber,
      milestoneBranch: milestone.milestoneBranch,
      defaultBranch: milestone.defaultBranch,
      rollbacks: nextRollbacks,
      attempts,
      reverted: outcome.reverted,
      ...(flagIssue !== undefined ? { flagIssue } : {}),
      ghCommandFn,
      log,
    });
    await opts.emitSelfHealEvent?.({
      module: "milestone_branch_sync",
      action: "rolled_back",
      reason: `${repo} branch ${milestone.milestoneBranch}: reverted ` +
        `${outcome.reverted.map((c) => `#${c.prNumber}`).join(",") || "none"}`,
      result: "ok",
    }).catch(() => undefined);
    return entry;
  }

  // The notice goes out and the budget is left spent (Issue #2311):
  // `escalated` tracks the streak's needs-human comment, which this path no
  // longer posts. The tip this fallback answered for is recorded so a
  // default branch that moves past it re-arms the two runs.
  const answeredSha = opts.defaultSha ?? entry.lastAttempt?.defaultSha;
  if (answeredSha) entry.fallbackDefaultSha = answeredSha;
  // Issue #4328: a roll-back that could not merge is what the rebuild rung
  // answers for, so the failure is counted for the ladder.
  entry.rollbackFailures = (entry.rollbackFailures ?? 0) + 1;
  await escalateRollbackFailure({
    repo,
    milestoneTitle: milestone.milestoneTitle,
    milestoneNumber: milestone.milestoneNumber,
    milestoneBranch: milestone.milestoneBranch,
    defaultBranch: milestone.defaultBranch,
    reason: outcome.reason ?? "roll-back did not merge",
    ...(flagIssue !== undefined ? { flagIssue } : {}),
    ghCommandFn,
    log,
  });
  await opts.emitSelfHealEvent?.({
    module: "milestone_branch_sync",
    action: "rollback_failed",
    reason: `${repo} branch ${milestone.milestoneBranch}: ${
      outcome.reason ?? "roll-back did not merge"
    }`,
    result: "failed",
  }).catch(() => undefined);
  return entry;
}

/**
 * Issue numbers from a `gh api --paginate` listing (Issue #4328).
 *
 * `--paginate` concatenates one top-level JSON array per page. The shared
 * page scan reads every page; a `number` that is not a positive integer is
 * not an issue to clear.
 */
function openIssueNumbersFromPages(raw: string): number[] {
  return parseJsonArrayPages(raw).flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const number = (item as { number?: unknown }).number;
    return typeof number === "number" && Number.isSafeInteger(number) &&
        number > 0
      ? [number]
      : [];
  });
}

/**
 * Close the milestone and take its open issues off it so a later cycle can
 * claim them (Issue #4328).
 *
 * `--field milestone=null` sends JSON null. `--raw-field` would send the
 * string "null", which the issues API rejects with 422, and the milestone
 * would stay open.
 *
 * @returns True when the milestone was closed.
 */
async function retireMilestoneAndRequeue(
  repo: string,
  milestone: ActiveMilestone,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
): Promise<boolean> {
  try {
    const listed = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/issues?milestone=${milestone.milestoneNumber}` +
      `&state=open&per_page=100`,
    ]);
    const numbers = openIssueNumbersFromPages(listed);
    for (const number of numbers) {
      await ghCommandFn([
        "api",
        "--method",
        "PATCH",
        `repos/${repo}/issues/${number}`,
        "--field",
        "milestone=null",
      ]);
    }
    await ghCommandFn([
      "api",
      "--method",
      "PATCH",
      `repos/${repo}/milestones/${milestone.milestoneNumber}`,
      "-f",
      "state=closed",
    ]);
    log(
      `Closed milestone '${milestone.milestoneTitle}' in ${repo} and ` +
        `requeued ${numbers.length} open issue(s) (Issue #4328)`,
    );
    return true;
  } catch (err) {
    log(
      `Could not close milestone '${milestone.milestoneTitle}' in ${repo}: ` +
        `${err instanceof Error ? err.message : String(err)} (Issue #4328)`,
    );
    return false;
  }
}

function defaultRollbackFn(
  log: (message: string) => void,
  gitFn?: RollbackGitFn,
  ghCommandFn?: GhCommandFn,
): MilestoneRollbackFn {
  return async (request) => {
    if (gitFn === undefined) {
      logAt(
        log,
        "warn",
        `Milestone branch '${request.milestoneBranch}' in ` +
          `${request.repo}: budget exhausted: roll-back not yet available — ` +
          `${request.attempts} concluded conflict failure(s), last: ` +
          `${request.reason} (Issue #1778)`,
      );
      return;
    }
    try {
      await prepareRollbackWorktree(gitFn, request);
    } catch (err) {
      return {
        merged: false,
        reverted: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    const outcome = await executeRollback({
      repo: request.repo,
      milestoneBranch: request.milestoneBranch,
      defaultBranch: request.defaultBranch,
      git: (args) => gitFn(request.repo, args),
      gh: ghCommandFn ?? ((args) =>
        Promise.reject(
          new Error(`gh is not wired for roll-back: ${args.join(" ")}`),
        )),
      log,
      ...(request.conflictingPaths !== undefined
        ? { conflictingPaths: request.conflictingPaths }
        : {}),
      ...(request.alreadyReverted !== undefined
        ? { alreadyReverted: request.alreadyReverted }
        : {}),
    });
    if (!outcome.ok) {
      return {
        merged: false,
        reverted: [],
        reason: outcome.error.message,
      };
    }
    return outcome.value;
  };
}

/** Reset a leftover merge and check the milestone branch out. */
async function prepareRollbackWorktree(
  gitFn: RollbackGitFn,
  request: Pick<MilestoneRollbackRequest, "repo" | "milestoneBranch">,
): Promise<void> {
  await gitFn(request.repo, ["merge", "--abort"]);
  const checkoutArgs = [
    "checkout",
    "-B",
    request.milestoneBranch,
    `origin/${request.milestoneBranch}`,
  ];
  let checkout = await gitFn(request.repo, checkoutArgs);
  // Issue #4328: a prior merge can leave unmerged index entries with no
  // MERGE_HEAD, so `merge --abort` has nothing to abort and the checkout
  // refuses ("you need to resolve your current index first"). This clone is
  // the worker's own maintenance clone, left mid-merge by the sync it ran, so
  // a hard reset to HEAD is safe here. It touches no untracked file and moves
  // no ref; HEAD is unchanged. The checkout is then retried once.
  if (
    checkout.code !== 0 &&
    `${checkout.stderr}${checkout.stdout}`.includes(
      "resolve your current index",
    )
  ) {
    await gitFn(request.repo, ["reset", "--hard", "HEAD"]);
    checkout = await gitFn(request.repo, checkoutArgs);
  }
  if (checkout.code !== 0) {
    throw new Error(
      `Could not check out '${request.milestoneBranch}' for roll-back: ` +
        `${checkout.stderr || checkout.stdout} (Issue #1781)`,
    );
  }
}

/**
 * The default rebuild (Issue #4328): {@link abandonAndRebuildMilestone} in the
 * repo's clone. The notice goes to the milestone's escalation target, because
 * the branch may have no milestone PR to comment on.
 *
 * With no git runner, or no merge gate, it says so in the log and resolves
 * with nothing, so the sweep falls through to the roll-back exactly as it did
 * before this rung. The rebuilt tree goes through the gate before it is
 * delivered, and the sub-PRs an earlier roll-back reverted are not replayed
 * (PR #4344 review).
 */
function defaultRebuildFn(
  log: (message: string) => void,
  gitFn: RollbackGitFn | undefined,
  ghCommandFn: GhCommandFn,
  gateFn: ((repo: string) => Promise<MergeGateOutcome>) | undefined,
): MilestoneRebuildFn {
  return async (request) => {
    if (gitFn === undefined) {
      logAt(
        log,
        "warn",
        `Milestone branch '${request.milestoneBranch}' in ` +
          `${request.repo}: rebuild not available — no git runner is wired ` +
          `(Issue #4328)`,
      );
      return;
    }
    if (gateFn === undefined) {
      logAt(
        log,
        "warn",
        `Milestone branch '${request.milestoneBranch}' in ` +
          `${request.repo}: rebuild not available — no merge gate is wired, ` +
          `and a rebuild is never delivered unchecked (PR #4344 review)`,
      );
      return;
    }
    try {
      await prepareRollbackWorktree(gitFn, request);
    } catch (err) {
      return {
        outcome: "failed",
        step: "milestone-rebuild",
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const announce = async (body: string): Promise<void> => {
      try {
        const target = await resolveMilestoneEscalationTarget({
          repo: request.repo,
          milestone: {
            title: request.milestoneTitle,
            number: request.milestoneNumber,
          },
          ghCommandFn,
          log,
        });
        // No `alreadyEscalated` check is passed above, so the only target
        // without a destination is `none`.
        if (target.kind === "none") {
          log(
            `No open issue to carry a milestone rebuild for ` +
              `'${request.milestoneBranch}' in ${request.repo}: nowhere to ` +
              `post, so the rebuild stands in this log (Issue #4328).`,
          );
          return;
        }
        await ghCommandFn([
          "issue",
          "comment",
          String(target.issue),
          "--repo",
          request.repo,
          "--body",
          body,
        ]);
      } catch (err) {
        log(
          `Failed to announce a milestone rebuild for ` +
            `'${request.milestoneBranch}' in ${request.repo}: ${
              err instanceof Error ? err.message : String(err)
            } (Issue #4328).`,
        );
      }
    };
    return abandonAndRebuildMilestone(
      {
        repo: request.repo,
        prNumber: request.headPrNumber ?? 0,
        branchName: request.milestoneBranch,
        baseBranch: request.defaultBranch,
      },
      {
        gh: ghCommandFn,
        git: (args) => gitFn(request.repo, args),
        logger: createLogger({ write: log, host: "" }),
        announce,
        gate: () => gateFn(request.repo),
        ...(request.revertedPrs !== undefined
          ? { excludePrNumbers: request.revertedPrs }
          : {}),
      },
    );
  };
}

/**
 * Build a {@link DefaultBranchFn} that resolves via the injected
 * `ghCommandFn`. Used as a fallback for tests that stub only
 * `ghCommandFn`, and for the merge-method read in milestone_fix_pr.ts
 * (Issue #3596). Production wiring passes `getRepoDefaultBranch`
 * directly so the persistent cache is used (Issue #1509).
 */
export function makeGhDefaultBranchFn(ghFn: GhCommandFn): DefaultBranchFn {
  return async (repo: string): Promise<Result<string>> => {
    try {
      const out = await ghFn([
        "api",
        `repos/${repo}`,
        "--jq",
        ".default_branch",
      ]);
      const branch = out.trim();
      if (!branch) {
        return { ok: false, error: new Error(`empty response for ${repo}`) };
      }
      return { ok: true, value: branch };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: new Error(message) };
    }
  };
}

/** Result of the milestone branch sync orchestration. */
export interface MilestoneSyncResult {
  /** Number of milestone branches successfully synced. */
  synced: number;
  /** Number of milestone branches skipped (tip unchanged or branch missing). */
  skipped: number;
  /** Number of milestone branches that failed to sync. */
  failed: number;
}

/** A GitHub milestone from the API. */
interface GitHubMilestone {
  title: string;
  number: number;
}

// ---------------------------------------------------------------------------
// findActiveMilestoneBranches
// ---------------------------------------------------------------------------

/**
 * Find the milestones this repository's sync covers.
 *
 * Every OPEN milestone counts (Issue #1776) — the closed-issue query that
 * once decided whether work had "started" is gone. A milestone with nothing
 * closed yet still accumulates drift against a default branch taking ~27
 * commits a day, and it was exactly the milestone the old gate never swept.
 * Branch existence is checked by the caller, on the cycle it syncs.
 *
 * The one exclusion stays: an idle-task milestone never carries a branch
 * (Issue #2125).
 *
 * @param repo - Repository in "owner/repo" format
 * @param ghCommandFn - Function to execute gh CLI commands
 * @param defaultBranchFn - Optional cached default-branch resolver
 * @returns Result with list of open milestones; `ok: false` when the
 *   milestones call fails or returns a malformed response (Issue #2607)
 */
export async function findActiveMilestoneBranches(
  repo: string,
  ghCommandFn: GhCommandFn,
  defaultBranchFn?: DefaultBranchFn,
): Promise<Result<ActiveMilestone[]>> {
  try {
    // Resolve default branch via injected function (Issue #1509). When the
    // caller doesn't pass one — e.g., tests that only mock `ghCommandFn` —
    // fall back to a gh api call so legacy stubs continue to work.
    const resolver = defaultBranchFn ?? makeGhDefaultBranchFn(ghCommandFn);
    const branchResult = await resolver(repo);
    if (!branchResult.ok) {
      return {
        ok: false,
        error: new Error(`Could not determine default branch for ${repo}`),
      };
    }
    const defaultBranch = branchResult.value.trim();
    if (!defaultBranch) {
      return {
        ok: false,
        error: new Error(`Could not determine default branch for ${repo}`),
      };
    }

    // List open milestones — validate at the trust boundary (Issue #1532).
    let milestones: GitHubMilestone[];
    try {
      const output = await ghCommandFn([
        "api",
        `repos/${repo}/milestones`,
      ]);
      const parsed = JSON.parse(output);
      const validated = validateGitHubMilestonesJson(parsed);
      if (!validated.ok) {
        // Issue #2607: a malformed response is a fault, not "no milestones".
        const { field, message } = validated.error;
        return {
          ok: false,
          error: new Error(
            `Malformed milestones response for ${repo}: ${field}: ${message}`,
          ),
        };
      }
      milestones = validated.value;
    } catch (err) {
      // Issue #2607: an API or parse failure must surface — an empty list
      // here would silently skip every milestone's sync for the cycle.
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: new Error(`Could not list milestones for ${repo}: ${message}`),
      };
    }

    const activeMilestones: ActiveMilestone[] = [];

    for (const milestone of milestones) {
      // Issue #2125: idle-task milestones never carry a milestone
      // branch — the security-scan template files findings as
      // standalone issues. Skip them so the branch-existence check
      // does not burn an API call per iteration.
      if (isIdleTaskMilestone(milestone.title)) {
        continue;
      }

      activeMilestones.push({
        milestoneTitle: milestone.title,
        milestoneNumber: milestone.number,
        milestoneBranch: createMilestoneBranchName(milestone.title),
        defaultBranch,
      });
    }

    return { ok: true, value: activeMilestones };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: new Error(
        `Failed to find active milestones for ${repo}: ${message}`,
      ),
    };
  }
}

// ---------------------------------------------------------------------------
// shouldSyncMilestone
// ---------------------------------------------------------------------------

/**
 * Determine whether a milestone branch has anything to merge down
 * (Issue #1776).
 *
 * The question the old cooldown answered was "has enough time passed?", which
 * on a default branch taking ~27 commits a day meant a branch sat up to an
 * hour behind for no reason. The question now is the only one that matters:
 * has the default tip moved since the last **successful** sync of this
 * branch? A failure records nothing, so a failed sync is retried on the next
 * cycle rather than waited out.
 *
 * A tip git could not report is never read as "unchanged" — an unreadable
 * tip would otherwise silently park the branch for ever.
 *
 * Issue #2285: the milestone's own tip is the second question. A child PR
 * landing on the milestone moves it, and a sync PR raised before that
 * landing is then stale or conflicting; with only the default tip asked,
 * nothing refreshed it until the default branch happened to move. A moved
 * milestone tip now syncs too. When the milestone tip is unknown on either
 * side — the caller read none, or the ledger predates the tip being recorded
 * — the default-tip rule stands alone, exactly as before; the next success
 * records the tip and the milestone rule applies from then on.
 *
 * @param entry - The branch's ledger entry, or undefined when it has none
 * @param defaultSha - The default branch's tip now, or undefined if unknown
 * @param milestoneSha - The milestone branch's tip now, or undefined if unknown
 * @returns true if sync should proceed
 */
export function shouldSyncMilestone(
  entry: SyncStreakEntry | undefined,
  defaultSha: string | undefined,
  milestoneSha?: string,
): boolean {
  if (!defaultSha) return true;
  if (entry?.lastSyncedDefaultSha !== defaultSha) return true;
  if (
    milestoneSha === undefined || entry?.lastSyncedMilestoneSha === undefined
  ) {
    return false;
  }
  return entry.lastSyncedMilestoneSha !== milestoneSha;
}

/**
 * Read the default branch's tip for the cadence gate (Issue #1776).
 *
 * A tip that cannot be read is reported and returned as `undefined`, which
 * the gate treats as "sync it" — reading an unreadable tip as "unchanged"
 * would park every milestone branch silently, the failure mode this sweep
 * exists to prevent.
 */
async function readDefaultTip(
  repo: string,
  defaultBranch: string,
  defaultTipShaFn: DefaultTipShaFn | undefined,
  log: (message: string) => void,
): Promise<string | undefined> {
  if (!defaultTipShaFn) return undefined;
  let reason: string;
  try {
    const tip = await defaultTipShaFn(repo, defaultBranch);
    if (tip.ok) return tip.value;
    reason = tip.error.message;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  logAt(
    log,
    "warn",
    `Could not read the tip of '${defaultBranch}' in ${repo} ` +
      `(${reason}) — every milestone branch is synced this cycle ` +
      `(Issue #1776)`,
  );
  return undefined;
}

/**
 * Record a successful sync against the branch's ledger entry (Issue #1776).
 *
 * Exported so the child run's pre-cut sync concludes a landed merge through
 * this very function (Issue #1780) rather than a second, subtly different
 * transition: two writers of one ledger must agree about what success does.
 *
 * Success is the only thing that writes `lastSyncedDefaultSha`, so a failure
 * leaves the previous tip in place and the next cycle tries again. The
 * failure streak ends here (Issue #4260); the reported-conflict marker and
 * the synced tip are what survive it.
 *
 * @param reportedSha - A conflicting default-branch commit already reported,
 *   when there is one to remember.
 * @returns True when the ledger changed and needs persisting.
 */
export function recordSuccess(
  streaks: SyncStreaks,
  streakKey: string,
  defaultSha: string | undefined,
  reportedSha: string | undefined,
  milestoneSha?: string,
): boolean {
  const existing = streaks[streakKey];

  // What a success does to the conflict budget is the ledger's own rule
  // (Issue #1766): `resetConflictLedgerOnSuccess` zeroes the attempts and
  // drops the open marker and the deferral, while `rollbacks`, `lastAttempt`
  // and the last synced tip survive as history. Restating it here would be a
  // second definition of the same transition.
  const {
    gateEscalated: _gate,
    analysisEscalatedSha: _analysis,
    conflictEscalatedSha: _conflict,
    ...ledger
  } = resetConflictLedgerOnSuccess(existing ?? { count: 0, escalated: false });

  // The failure streak ends here too (Issue #4260), and the escalation flags
  // go with it — a branch that fails again later must be able to report it.
  // Only the reported-conflict marker is carried forward, by the caller.
  let next: SyncStreakEntry = {
    ...ledger,
    count: 0,
    escalated: false,
    ...(reportedSha ? { conflictEscalatedSha: reportedSha } : {}),
  };
  if (defaultSha) next = recordDefaultSha(next, defaultSha);
  if (milestoneSha) next = { ...next, lastSyncedMilestoneSha: milestoneSha };

  // An entry holding nothing but a zeroed streak says nothing worth keeping.
  const worthKeeping = Boolean(
    next.conflictEscalatedSha || next.lastSyncedDefaultSha ||
      next.lastSyncedMilestoneSha ||
      next.lastAttempt || next.rollbacks,
  );
  if (!worthKeeping) {
    if (!existing) return false;
    delete streaks[streakKey];
    return true;
  }
  streaks[streakKey] = next;
  return true;
}

// ---------------------------------------------------------------------------
// syncMilestoneBranches (main entry point)
// ---------------------------------------------------------------------------

/**
 * Scan configured repositories and sync active milestone branches with
 * the default branch.
 *
 * This is the main orchestration function, called from the run_core
 * priority dispatch at priority 1.72.
 *
 * For each repo:
 * 1. Read the default branch's tip once, from local git (Issue #1776)
 * 2. Find its open milestones
 * 3. Skip any whose branch was last synced against that very tip
 * 4. Verify the milestone branch exists on the remote
 * 5. Attempt to merge the default branch into the milestone branch
 * 6. On success: push and record the tip it synced against
 * 7. On failure: log a warning and record nothing (do not block other work)
 *
 * @param deps - Injected dependencies
 * @returns Result with sync summary
 */

/**
 * Whether the conflict takeover already owns this milestone PR (Issue #2965).
 *
 * The cross-host PR lock, the takeover's own fix PR, or a takeover attempt
 * that is still the newest marker and younger than the lock TTL. An older
 * open marker is stranded — the reader only closes the newest open attempt,
 * and a failed withdrawal leaves one open for good — so it must not skip
 * this PR for the rest of its life. A listing that cannot be read stands
 * down for this cycle: guessing that no takeover is running is how two
 * hosts spend the same attempt.
 */
function freshOpenTakeover(
  attempts: readonly {
    outcome: string;
    pass: string;
    atMs: number | undefined;
  }[],
  nowMs: number,
): boolean {
  const newest = attempts[attempts.length - 1];
  if (newest === undefined) return false;
  if (newest.outcome !== "open" || newest.pass !== "takeover") return false;
  if (newest.atMs === undefined) return false;
  return nowMs - newest.atMs < DEFAULT_LOCK_TTL_SECONDS * 1000;
}

async function takeoverOwnsHead(
  repo: string,
  milestoneBranch: string,
  headPr: MilestoneHeadPr,
  ghCommandFn: GhCommandFn,
  deps: MilestoneBranchSyncDeps,
  log: (message: string) => void,
  nowMs: number,
): Promise<boolean> {
  if (freshOpenTakeover(headPr.attempts, nowMs)) {
    return true;
  }
  if (deps.prUpdateLockHeldFn) {
    try {
      if (await deps.prUpdateLockHeldFn(repo, headPr.number)) return true;
    } catch (error) {
      logAt(
        log,
        "warn",
        `Could not read the PR lock for #${headPr.number} in ` +
          `${repo} — skipping the sync this cycle (Issue #2965): ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
      return true;
    }
  }
  const fleetAuthors = deps.dedupAuthors?.fleetAuthors;
  const openFix = await findOpenMilestoneFixPr(
    repo,
    milestoneBranch,
    headPr.number,
    {
      gh: ghCommandFn,
      log,
      ...(fleetAuthors ? { fleetAuthors } : {}),
    },
    "takeover-",
  );
  if (!openFix.ok) {
    logAt(
      log,
      "warn",
      `Could not list takeover fix PRs for #${headPr.number} in ` +
        `${repo} — skipping the sync this cycle (Issue #2965): ${openFix.error.message}`,
    );
    return true;
  }
  return openFix.value !== null;
}

export async function syncMilestoneBranches(
  deps: MilestoneBranchSyncDeps,
): Promise<Result<MilestoneSyncResult>> {
  const { repos, ghCommandFn, syncBranchFn, localCloneExistsFn, log } = deps;
  const defaultBranchFn = deps.defaultBranchFn ??
    makeGhDefaultBranchFn(ghCommandFn);
  let synced = 0;
  let skipped = 0;
  let failed = 0;

  if (repos.length === 0) {
    return { ok: true, value: { synced: 0, skipped: 0, failed: 0 } };
  }

  // Failure-streak escalation (Issue #4260, proposal 2): a branch that fails
  // to sync for MILESTONE_SYNC_ESCALATION_THRESHOLD consecutive cycles gets
  // one needs-human comment on its tracking issue; a success clears it.
  const streakPath = deps.streakPath;
  const streaks = streakPath ? await loadSyncStreaks(streakPath) : {};
  let streaksDirty = false;

  /**
   * Persist the ledger, best-effort (Issue #1778).
   *
   * Called mid-sweep as well as at the end: an attempt marker that is only
   * in memory when the run is killed is a marker the next cycle never sees,
   * and the attempt nobody judged would then be charged as a failure.
   */
  const persistStreaks = async (): Promise<void> => {
    if (!streakPath || !streaksDirty) return;
    try {
      await saveSyncStreaks(streakPath, streaks);
      streaksDirty = false;
    } catch (err) {
      // The sweep still runs — one repo's other milestones must not be lost
      // over a write — but the failure is said out loud rather than
      // swallowed: an open attempt marker that never reached disk is an
      // attempt the next cycle charges as a failure nobody judged.
      logAt(
        log,
        "warn",
        `Could not persist the milestone sync ledger to ` +
          `${streakPath}: ${
            err instanceof Error ? err.message : String(err)
          } — this cycle's attempt markers and conclusions are lost ` +
          `(Issue #1778)`,
      );
    }
  };

  const now = deps.now ?? (() => Date.now());
  const rollbackFn = deps.rollbackFn ??
    defaultRollbackFn(log, deps.rollbackGitFn, ghCommandFn);
  // The rung after the roll-back (Issue #4328).
  const rebuildFn = deps.rebuildFn ??
    defaultRebuildFn(
      log,
      deps.rollbackGitFn,
      ghCommandFn,
      deps.rebuildGateFn,
    );
  // The running-attempt announcement (Issue #2309). The host is read once —
  // it cannot change mid-pass — and every attempt announced by this pass is
  // remembered here as well as in the ledger, so a host with no ledger file
  // still announces one opened attempt once.
  const hostName = (deps.hostFn ?? currentHost)();
  // The `merge-fallback` flag filer (Issues #2304, #2311), wired to this
  // pass's `gh` so a test that injects one sees the filing it makes.
  const fileMergeFallbackFn = deps.fileMergeFallbackFn ??
    ((filing: MergeFallbackFiling) =>
      fileMergeFallbackIssue(filing, {
        gh: ghCommandFn,
        ensureLabelExists: (repo, labelName, colour, description) =>
          ensureLabelExists(repo, labelName, colour, description, {
            ghCommandFn,
          }),
        ...(deps.dedupAuthors ?? {}),
      }));

  /**
   * What the `merge-fallback` record needs about the conflict (Issue #4521):
   * the files still conflicted, how far behind the base the branch was and
   * since when. One builder for the roll-back reached from the ladder and
   * from the spent-budget hand-off, so neither can file `not recorded` for a
   * field the other fills.
   */
  const buildFallbackContext = async (
    repo: string,
    milestone: ActiveMilestone,
    entry: SyncStreakEntry,
    behindBy: number | undefined,
    conflictError: MilestoneConflictEscalation | undefined,
  ): Promise<FallbackContext> => {
    const conflictedFiles = conflictError
      ? [
        ...conflictError.analyses.map((a) => a.path),
        ...conflictError.resolved.map((d) => d.path),
      ]
      : [];
    // The pass measures only a repository with two or more milestone
    // branches, so a lone branch arrives here unmeasured: read it now, on
    // the rare fallback path, rather than file `not recorded` for it.
    const behind = behindBy ?? await measureBehind(repo, milestone);
    return {
      ...(conflictedFiles.length > 0 ? { conflictedFiles } : {}),
      ...(behind !== undefined ? { behindBy: behind } : {}),
      // A branch that never synced has no tip it was last level with; the
      // branch itself bounds the same compare (the first commit it lacks).
      ...(await readBehindSince(
        repo,
        entry.lastSyncedDefaultSha ?? milestone.milestoneBranch,
        milestone.defaultBranch,
        ghCommandFn,
        log,
      )),
    };
  };

  /** Commits the branch is behind the base, or undefined when unreadable. */
  const measureBehind = async (
    repo: string,
    milestone: ActiveMilestone,
  ): Promise<number | undefined> => {
    if (!deps.behindCountFn) return undefined;
    try {
      const count = await deps.behindCountFn(
        repo,
        milestone.milestoneBranch,
        milestone.defaultBranch,
      );
      if (count.ok) return count.value;
      logAt(
        log,
        "warn",
        `Could not measure how far '${milestone.milestoneBranch}' in ${repo} ` +
          `is behind '${milestone.defaultBranch}': ${count.error.message} — ` +
          `the merge-fallback record says not recorded (Issue #4521)`,
      );
    } catch (err) {
      logAt(
        log,
        "warn",
        `Could not measure how far '${milestone.milestoneBranch}' in ${repo} ` +
          `is behind '${milestone.defaultBranch}': ${
            err instanceof Error ? err.message : String(err)
          } — the merge-fallback record says not recorded (Issue #4521)`,
      );
    }
    return undefined;
  };

  /** Finish either rebuild route without carrying its old refusal streak. */
  const recordLandedRebuild = (entry: SyncStreakEntry): SyncStreakEntry => ({
    ...resetConflictLedgerOnSuccess(entry),
    count: 0,
    rebuilds: (entry.rebuilds ?? 0) + 1,
    lastAttempt: {
      at: new Date(now()).toISOString(),
      outcome: "not-charged",
      reason: RECOVERY_CLOSE,
    },
  });

  /**
   * Take one recovery rung for a resolver refusal (Issue #4328).
   *
   * A landed roll-back clears the ladder. A rebuild or close that lands
   * stops it. A rung that does not land records itself so the next cycle
   * takes the following rung, and a close that did not land is retried.
   */
  const applyResolverRecovery = async (
    rung: Exclude<ResolverRecoveryRung, "resolve">,
    repo: string,
    milestone: ActiveMilestone,
    entry: SyncStreakEntry,
    streakKey: string,
    streaks: SyncStreaks,
    markDirty: () => void,
    behindBy: number | undefined,
    conflictError: MilestoneConflictEscalation | undefined,
  ): Promise<SyncStreakEntry> => {
    const request: MilestoneRollbackRequest = {
      repo,
      milestoneBranch: milestone.milestoneBranch,
      defaultBranch: milestone.defaultBranch,
      attempts: entry.conflictAttempts ?? entry.count,
      reason: entry.lastAttempt?.reason ?? CONFLICT_RESOLVER_DECLINED,
      milestoneTitle: milestone.milestoneTitle,
      milestoneNumber: milestone.milestoneNumber,
    };
    let landed = false;
    let settled: Exclude<ResolverRecoveryRung, "resolve"> = rung;
    const closeMilestone = async (): Promise<boolean> => {
      log(
        `Milestone branch '${milestone.milestoneTitle}' in ${repo}: ` +
          `closing the milestone and requeuing its open issues (Issue #4328)`,
      );
      return deps.closeMilestoneFn
        ? await deps.closeMilestoneFn(request)
        : await retireMilestoneAndRequeue(repo, milestone, ghCommandFn, log);
    };
    if (rung === "rollback") {
      log(
        `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
          `the conflict resolver declined, so this cycle rolls the branch ` +
          `back (Issue #4328)`,
      );
      // Read before the roll-back: a merged one pushes the base tip onto the
      // branch, which leaves nothing behind to measure.
      const fallback = await buildFallbackContext(
        repo,
        milestone,
        entry,
        behindBy,
        conflictError,
      );
      const outcome = await rollbackFn(request);
      if (isRollbackOutcome(outcome)) {
        entry = await applyRollbackOutcome({
          repo,
          milestone,
          entry,
          outcome,
          attempts: request.attempts,
          fallback,
          ...(entry.lastSyncedDefaultSha !== undefined
            ? { defaultSha: entry.lastSyncedDefaultSha }
            : {}),
          fileMergeFallbackFn,
          ghCommandFn,
          log,
          emitSelfHealEvent: deps.emitSelfHealEvent,
        });
        landed = outcome.merged;
      }
    } else if (rung === "rebuild") {
      log(
        `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
          `rebuilding it from '${milestone.defaultBranch}' plus its merged ` +
          `children (Issue #4328)`,
      );
      if (deps.rebuildMilestoneFn) {
        landed = await deps.rebuildMilestoneFn(request);
      } else {
        // No injected rebuild: use the sweep's own (Issue #4328), which
        // gates the rebuilt tree and resolves with nothing when unwired.
        const rebuilt = await rebuildFn({
          repo,
          milestoneBranch: milestone.milestoneBranch,
          defaultBranch: milestone.defaultBranch,
          milestoneTitle: milestone.milestoneTitle,
          milestoneNumber: milestone.milestoneNumber,
          ...(entry.revertedPrs !== undefined
            ? { revertedPrs: entry.revertedPrs }
            : {}),
        });
        landed = rebuilt?.outcome === "milestone-rebuilt";
      }
      // No wired rebuild, or one that did not land, retires the milestone
      // in this cycle. Leaving it for the next cycle is how a check failure
      // stayed behind (Issue #4328).
      if (!landed) {
        log(
          `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
            `rebuild did not land, so this cycle closes the milestone and ` +
            `requeues its open issues (Issue #4328)`,
        );
        landed = await closeMilestone();
        settled = "close";
      }
    } else {
      landed = await closeMilestone();
    }

    if (landed && settled === "rebuild") entry = recordLandedRebuild(entry);

    const marker = landed && settled === "close"
      ? RECOVERY_CLOSE
      : landed && settled === "rollback"
      ? "roll-back landed"
      : landed && settled === "rebuild"
      ? RECOVERY_CLOSE
      : settled === "close"
      ? RECOVERY_REBUILD
      : settled === "rollback"
      ? RECOVERY_ROLLBACK
      : RECOVERY_REBUILD;
    const previous = entry.lastAttempt ?? {
      at: new Date(now()).toISOString(),
      outcome: "failed" as const,
      reason: CONFLICT_RESOLVER_DECLINED,
    };
    entry = { ...entry, lastAttempt: { ...previous, reason: marker } };
    streaks[streakKey] = entry;
    markDirty();
    return entry;
  };
  const announceFn = deps.announceAgentAttemptFn ??
    ((announcement: AgentAttemptAnnouncement) =>
      announceAgentAttempt(announcement, ghCommandFn, log));
  const announced = new Set<string>();

  /**
   * Hand a branch whose conflict budget is spent to the rest of the ladder
   * (Issues #1781, #4328): a rebuild when a roll-back was already spent on the
   * branch, then the roll-back. The one place both the same-cycle failure and
   * a budget spent elsewhere (the skip site) hand off, so they cannot drift.
   *
   * A rebuild that fails falls through to the roll-back, so a failing rebuild
   * never removes what the roll-back did before. The caller stores the
   * returned entry and persists it.
   */
  const handOffSpentBudget = async (opts: {
    repo: string;
    milestone: ActiveMilestone;
    entry: SyncStreakEntry;
    headPrNumber?: number;
    attempts: number;
    reason: string;
    conflictError?: MilestoneConflictEscalation;
    behindBy?: number;
    defaultSha?: string;
  }): Promise<SyncStreakEntry> => {
    const {
      repo,
      milestone,
      attempts,
      reason,
      conflictError,
      behindBy,
      defaultSha,
      headPrNumber,
    } = opts;
    const branch = milestone.milestoneBranch;
    let entry = opts.entry;

    if (isRollbackSpent(entry)) {
      const rebuilt = await rebuildFn({
        repo,
        milestoneBranch: branch,
        defaultBranch: milestone.defaultBranch,
        milestoneTitle: milestone.milestoneTitle,
        milestoneNumber: milestone.milestoneNumber,
        ...(headPrNumber !== undefined ? { headPrNumber } : {}),
        ...(entry.revertedPrs !== undefined
          ? { revertedPrs: entry.revertedPrs }
          : {}),
      });
      if (rebuilt && rebuilt.outcome === "milestone-rebuilt") {
        entry = recordLandedRebuild(entry);
        const replayed = rebuilt.replayed.length;
        const skipped = rebuilt.skipped.length;
        log(
          `Milestone branch '${branch}' in ${repo} rebuilt from its base ` +
            `tip: replayed ${replayed}, skipped ${skipped} (Issue #4328)`,
        );
        await deps.emitSelfHealEvent?.({
          module: "milestone_branch_sync",
          action: "rebuilt",
          reason:
            `${repo} branch ${branch}: replayed ${replayed}, skipped ${skipped}`,
          result: "ok",
        }).catch(() => undefined);
        return entry;
      }
      if (rebuilt && rebuilt.outcome === "failed") {
        logAt(
          log,
          "warn",
          `Milestone rebuild of '${branch}' in ${repo} failed at step ` +
            `${rebuilt.step}: ${rebuilt.message} — falling through to the ` +
            `roll-back (Issue #4328)`,
        );
        await deps.emitSelfHealEvent?.({
          module: "milestone_branch_sync",
          action: "rebuild_failed",
          reason: `${repo} branch ${branch}: ${rebuilt.message}`,
          result: "failed",
        }).catch(() => undefined);
      }
    }

    // Every automatic rung has been spent, so the branch is rolled back rather
    // than reported to anyone (Issue #1781).
    // Read before the roll-back, which leaves a merged branch level with the
    // base (Issue #4521).
    const fallback = await buildFallbackContext(
      repo,
      milestone,
      entry,
      behindBy,
      conflictError,
    );
    const outcome = await rollbackFn({
      repo,
      milestoneBranch: branch,
      defaultBranch: milestone.defaultBranch,
      attempts,
      reason,
      milestoneTitle: milestone.milestoneTitle,
      milestoneNumber: milestone.milestoneNumber,
      ...(conflictError
        ? {
          conflictingPaths: [
            ...conflictError.analyses.map((a) => a.path),
            ...conflictError.resolved.map((d) => d.path),
          ],
        }
        : {}),
      ...(entry.revertedPrs !== undefined
        ? { alreadyReverted: entry.revertedPrs }
        : {}),
    });
    if (!isRollbackOutcome(outcome)) return entry;
    return applyRollbackOutcome({
      repo,
      milestone,
      entry,
      outcome,
      attempts,
      fallback,
      ...(defaultSha !== undefined ? { defaultSha } : {}),
      fileMergeFallbackFn,
      ghCommandFn,
      log,
      emitSelfHealEvent: deps.emitSelfHealEvent,
    });
  };

  /**
   * Announce one running agent attempt, once (Issue #2309).
   *
   * Keyed on the ledger's `attemptOpenedAt`: the same opened attempt is
   * announced once, whether it is re-entered by a gate repair in this run or
   * read again by a later cycle. A post that failed is not recorded, so the
   * next opened attempt announces afresh; a post that could not even be tried
   * is said out loud rather than breaking the merge it describes.
   */
  const announceAgentRung = async (
    repo: string,
    milestone: ActiveMilestone,
    streakKey: string,
  ): Promise<void> => {
    try {
      const openedAt = streaks[streakKey]?.attemptOpenedAt ??
        new Date(now()).toISOString();
      const key = `${streakKey}|${openedAt}`;
      if (announced.has(key)) return;
      announced.add(key);
      if (streaks[streakKey]?.announcedAttemptAt === openedAt) return;
      log(
        `Milestone sync agent rung running for ` +
          `'${milestone.milestoneBranch}' in ${repo} on ${hostName}, attempt ` +
          `opened ${openedAt} (Issue #2309)`,
      );
      const posted = await announceFn({
        repo,
        milestoneTitle: milestone.milestoneTitle,
        milestoneNumber: milestone.milestoneNumber,
        milestoneBranch: milestone.milestoneBranch,
        defaultBranch: milestone.defaultBranch,
        host: hostName,
        startedAt: openedAt,
      });
      const entry = streaks[streakKey];
      if (!posted) return;
      if (streakPath && entry) {
        streaks[streakKey] = { ...entry, announcedAttemptAt: openedAt };
        streaksDirty = true;
        await persistStreaks();
        return;
      }
      // Nowhere durable to record it: this pass will not repeat it, but a
      // later cycle re-entering the same attempt has nothing to read.
      log(
        `The running sync attempt for '${milestone.milestoneBranch}' in ` +
          `${repo} was announced without a ledger entry to record it, so a ` +
          `later cycle may announce the same attempt again (Issue #2309)`,
      );
    } catch (err) {
      logAt(
        log,
        "warn",
        `Could not announce the running sync attempt for ` +
          `'${milestone.milestoneBranch}' in ${repo}: ${
            err instanceof Error ? err.message : String(err)
          } — the merge continues (Issue #2309)`,
      );
    }
  };
  // Issue #2215: resume where the previous pass stopped. Issue #4243: the stop
  // may have been the run target's rather than the budget's.
  const cursor = deps.cursorPath ? await loadSyncCursor(deps.cursorPath) : null;
  const orderedRepos = rotateReposFrom(repos, cursor?.repo);
  if (cursor && orderedRepos[0] === cursor.repo && repos[0] !== cursor.repo) {
    log(
      `Milestone sync resumes from ${cursor.repo}, where the previous pass ` +
        `stopped, out of budget or past the run target (Issue #2215, #4243)`,
    );
  }
  const minMsPerMilestone = deps.minMsPerMilestoneSync ??
    MIN_MS_PER_MILESTONE_SYNC;
  // Issue #2215: set when the pass stops early, so the cursor resumes there.
  // Issue #4243: a run-target stop uses the same mechanism. It carries no
  // branch when it fires before the repository's milestones are read.
  let stoppedAt: { repo: string; milestoneBranch?: string } | undefined;
  // Issue #4243: set when the stop is the run target's, which logs its own
  // line; the cursor is still saved, but the #2215 line is not repeated.
  let stoppedForTarget = false;

  for (const repo of orderedRepos) {
    // Issue #4243: nothing new starts once the run target has passed. This
    // gate sits before the clone check and the lease, so a refused repository
    // spends no clone, lease or API call. It runs only between repositories
    // and milestones, so a sync already under way is never interrupted.
    if (pastRunTarget(now())) {
      stoppedAt = { repo };
      stoppedForTarget = true;
      log(
        `Milestone sync stopped before the milestones of ${repo}: the run ` +
          `target has passed; no new sync attempt starts — resuming here ` +
          `next cycle (Issue #4243)`,
      );
      break;
    }
    // Issue #2030: the lane runs beside the issue pool, so the clone is
    // leased for the whole repository pass and given back whatever happens.
    let lease: RepoLease | null | undefined;
    // Issue #3178: set once a sync has run in this clone, so the pass
    // releases the build artefacts it left behind.
    let builtInClone = false;
    try {
      // Issue #1519: sync is a local-git operation. Skip repos that have
      // not been cloned in this environment — otherwise every git command
      // below fails and is mis-reported as a sync failure.
      if (localCloneExistsFn && !(await localCloneExistsFn(repo))) {
        log(`Skipping milestone sync for ${repo} — no local clone`);
        continue;
      }
      if (deps.leaseRepoFn) {
        lease = deps.leaseRepoFn(repo);
        if (lease === null) {
          log(
            `Skipping milestone sync for ${repo} this cycle — an issue slot ` +
              `holds its clone; deferred to the next cycle (Issue #2030)`,
          );
          skipped++;
          continue;
        }
      }

      const milestonesResult = await findActiveMilestoneBranches(
        repo,
        ghCommandFn,
        defaultBranchFn,
      );
      if (!milestonesResult.ok) {
        logAt(
          log,
          "warn",
          `Could not find active milestones for ${repo}: ${milestonesResult.error.message}`,
        );
        continue;
      }

      // The cadence signal, read once per repo (Issue #1776): the default
      // branch's tip as local git sees it. No API call — the repo's default
      // branch was resolved above from the 7-day cache, and the tip itself
      // comes from the fetch the sync needs anyway.
      const defaultSha = milestonesResult.value.length > 0
        ? await readDefaultTip(
          repo,
          milestonesResult.value[0]!.defaultBranch,
          deps.defaultTipShaFn,
          log,
        )
        : undefined;

      // Entries now outlive a success because they carry the synced tip
      // (Issue #1776), so a milestone that has since closed would leave its
      // entry behind for ever. This repo's listing is authoritative about
      // which of its branches are still open, so anything else it owns goes.
      if (streakPath) {
        const live = new Set(
          milestonesResult.value.map((m) =>
            syncStreakKey(repo, m.milestoneBranch)
          ),
        );
        for (const key of Object.keys(streaks)) {
          if (key.startsWith(`${repo}|`) && !live.has(key)) {
            delete streaks[key];
            streaksDirty = true;
          }
        }
      }

      // Issue #2309: longest behind first, measured against the tip the
      // fetch above made current. The order only decides who goes first —
      // every branch in the listing is still visited.
      const orderedMilestones = await orderRepoMilestones(
        repo,
        milestonesResult.value,
        deps.behindCountFn,
        // Already recorded against this tip: level, and not worth a fetch.
        (milestone) =>
          defaultSha !== undefined &&
          streaks[syncStreakKey(repo, milestone.milestoneBranch)]
              ?.lastSyncedDefaultSha === defaultSha,
        log,
      );

      for (const { milestone, behindBy } of orderedMilestones) {
        // Issue #4243: the start-gate for each milestone. It runs before the
        // branch probe, so a refused milestone spends no API call. It sits
        // between milestones only, so the sync that ran last was never cut.
        if (pastRunTarget(now())) {
          stoppedAt = { repo, milestoneBranch: milestone.milestoneBranch };
          stoppedForTarget = true;
          log(
            `Milestone sync stopped before '${milestone.milestoneBranch}' in ` +
              `${repo}: the run target has passed; no new sync attempt ` +
              `starts — resuming here next cycle (Issue #4243)`,
          );
          break;
        }
        const streakKey = syncStreakKey(repo, milestone.milestoneBranch);

        // Verify the milestone branch exists on the remote. An EMPTY
        // answer reads as missing too (Issue #4260): a runGh-style
        // ghCommandFn returns "" on failure instead of throwing, and the
        // deleted private-repo-21 milestone/69 branch was "synced" three
        // cycles running because its empty probe passed this check.
        // Issue #2285: the same probe reads the tip the cadence guard below
        // compares — a child PR landing moves it, and that is a reason to
        // sync again. It runs before the guard for that reason; it was after.
        let milestoneSha: string | undefined;
        try {
          const probe = await ghCommandFn([
            "api",
            `repos/${repo}/branches/${milestone.milestoneBranch}`,
            "--jq",
            ".commit.sha",
          ]);
          if (!probe.trim()) {
            throw new Error("empty branch-probe answer");
          }
          milestoneSha = probe.trim();
        } catch {
          log(
            `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — branch '${milestone.milestoneBranch}' does not exist on remote`,
          );
          skipped++;
          continue;
        }
        // Issue #2215: a sync that cannot finish inside what the handler has
        // left is not started — the pass stops here, the cursor records it,
        // and the next cycle picks up at this repository.
        if (
          deps.deadlineEpochMs !== undefined &&
          deps.deadlineEpochMs - now() < minMsPerMilestone
        ) {
          stoppedAt = { repo, milestoneBranch: milestone.milestoneBranch };
          log(
            `Milestone sync stopped before '${milestone.milestoneBranch}' in ` +
              `${repo}: ${
                Math.max(0, Math.round((deps.deadlineEpochMs - now()) / 1000))
              }s of handler budget left, under the ${
                Math.round(minMsPerMilestone / 1000)
              }s a sync needs — resuming here next cycle (Issue #2215)`,
          );
          break;
        }

        // Cadence guard (Issue #1776): the branch already carries this tip,
        // so there is nothing to merge down. Checked before the branch probe,
        // so an idle cycle spends no per-milestone API call — only the one
        // REST milestone listing the repo needed anyway.
        if (
          !shouldSyncMilestone(streaks[streakKey], defaultSha, milestoneSha)
        ) {
          log(
            `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
              `default tip unchanged (${defaultSha!.slice(0, 7)}) and ` +
              `milestone tip unchanged (${milestoneSha!.slice(0, 7)})`,
          );
          skipped++;
          continue;
        }

        // Issue #3178: a sync that merges runs the repository's own build
        // and test to verify the merge, and a repair round runs them again.
        // Below the host floor that build is what tips the host over, so the
        // branch waits — a deferral, not a failure, and charged nothing. A
        // branch measured level has nothing to merge and nothing to build.
        // Issue #4326: over the ephemeral cargo budget, cargo builds wait for
        // CI while Deno checks remain; the reason travels as `mergeOnly`.
        let mergeOnly: string | undefined;
        if (deps.heavyBuildGateFn && behindBy !== 0) {
          const admission = await deps.heavyBuildGateFn(repo);
          if (admission.mode === "defer") {
            log(
              `[HOST_DISK_LOW] Milestone sync for ` +
                `'${milestone.milestoneTitle}' in ${repo} deferred to a ` +
                `later cycle: ${admission.reason}`,
            );
            skipped++;
            continue;
          }
          if (admission.mode === "merge-only") {
            log(
              `[HOST_DISK_BUDGET] Milestone sync for ` +
                `'${milestone.milestoneTitle}' in ${repo}: cargo builds wait ` +
                `for CI; Deno projects keep their normal checks: ${admission.reason}`,
            );
            mergeOnly = admission.reason;
          }
        }

        // The open PR a milestone branch is the head of spends the shared
        // per-PR conflict-resolution budget rather than the local ledger
        // (Issue #2998): three resolution attempts per PR in total, not
        // three per pass. `null` means there is no open PR, or it could not
        // be read — the local ledger below is then the fallback, exactly as
        // it was before this change.
        const headPr = await readMilestoneHeadPr(
          repo,
          milestone.milestoneBranch,
          ghCommandFn,
          log,
          deps.dedupAuthors ?? {},
        );
        if (headPr && hasExhaustedConflictAttempts(headPr.attempts)) {
          logAt(
            log,
            "warn",
            `Skipping sync for '${milestone.milestoneTitle}' in ` +
              `${repo} — PR #${headPr.number} has spent ` +
              `${spentConflictAttempts(headPr.attempts)} of ` +
              `${CONFLICT_RESOLUTION_BUDGET} conflict-resolution attempts ` +
              `(Issue #2998)`,
          );
          skipped++;
          continue;
        }
        // Issue #2996: a failed attempt on the open PR leaves it to its
        // owner for the same 2-hour spacing the ladder uses. A retry a few
        // minutes later would spend the shared budget before the takeover
        // ever runs.
        if (
          headPr &&
          !isPrConflictAttemptDue(headPr.attempts, headPr.headSha, now())
        ) {
          log(
            `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
              `PR #${headPr.number} failed its last conflict attempt ` +
              `recently and its head has not moved, so the next attempt ` +
              `waits out the owner check (Issue #2996)`,
          );
          skipped++;
          continue;
        }

        // Issue #2965: the takeover and this sync share one head. An open
        // takeover attempt, its own fix PR, or the cross-host PR lock means
        // the takeover already owns the next attempt, so this pass spends
        // nothing beside it.
        if (
          headPr &&
          await takeoverOwnsHead(
            repo,
            milestone.milestoneBranch,
            headPr,
            ghCommandFn,
            deps,
            log,
            now(),
          )
        ) {
          log(
            `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
              `PR #${headPr.number} is already owned by a conflict takeover ` +
              `(Issue #2965)`,
          );
          skipped++;
          continue;
        }

        // --- The conflict ledger, before the merge (Issue #1778) --------
        // Every conclusion is charged, paced and recorded here, so a branch
        // that keeps conflicting spends a bounded budget instead of an
        // unbounded stream of retries and escalations.
        if (streakPath) {
          let entry = streaks[streakKey] ?? { count: 0, escalated: false };

          // An attempt still open — the one thing `conflictAttemptDue`
          // reads since Issue #2305 — judged nothing: the run died before
          // the conflict was decided. It concludes `disrupted` and is
          // charged nothing, exactly as an unconcluded PR attempt marker is
          // (Issues #395 and #1693), and the branch is then due again.
          if (!conflictAttemptDue(entry)) {
            entry = concludeConflictAttempt(
              entry,
              "disrupted",
              "the run ended before the conflict was judged",
              defaultSha,
              now(),
            );
            streaks[streakKey] = entry;
            streaksDirty = true;
            log(
              `Milestone sync for '${milestone.milestoneTitle}' in ${repo}: ` +
                `the previous conflict attempt never concluded — recorded ` +
                `as disrupted and not charged (Issue #1778)`,
            );
          }

          // A budget spent on a conflict whose roll-back could not merge is
          // re-armed when the default branch moves past the tip that
          // fallback answered for (Issue #2311). Nothing else re-arms it:
          // the roll-back is the last automatic step, so without this the
          // branch would sit out every remaining cycle for ever — and the
          // fallback asked no human to rescue it. New commits are a
          // different merge, so the branch is offered its two runs again and
          // the same `merge-fallback` flag collects whatever they find.
          if (
            isConflictBudgetExhausted(entry) &&
            defaultSha !== undefined &&
            entry.fallbackDefaultSha !== undefined &&
            entry.fallbackDefaultSha !== defaultSha &&
            resolverRungDue(entry) === null
          ) {
            log(
              `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
                `'${milestone.defaultBranch}' has moved to ` +
                `${defaultSha.slice(0, 7)} since the spent conflict budget, ` +
                `so the branch is offered ` +
                `${MILESTONE_CONFLICT_ATTEMPT_BUDGET} runs again ` +
                `(Issue #2311)`,
            );
            // Issue #4587: a re-arm is not a landed sync, and it never touched
            // the decline count, so the declines carry over the reset.
            const declines = entry.resolverDeclines;
            entry = resetConflictLedgerOnSuccess(entry);
            if (declines !== undefined) {
              entry = { ...entry, resolverDeclines: declines };
            }
            streaks[streakKey] = entry;
            streaksDirty = true;
          }

          // A gate that refused this exact resolution twice will refuse it a
          // third time: same conflict, same verdict, and neither tip has
          // moved, so the merge and the full verification run would be
          // rebuilt to reach the answer already on the ledger (Issue #2388).
          // A moved tip is a different merge and re-arms it here, which is
          // also what releases the milestone's issues to the claim scan.
          if (isGateWedged(entry)) {
            const wedge = entry.gateRefusal;
            const moved = gateWedgeTipsMoved(entry, {
              ...(defaultSha ? { defaultSha } : {}),
              ...(milestoneSha ? { milestoneSha } : {}),
            });
            if (!moved) {
              log(
                `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
                  `the resolution gate refused the same resolution ` +
                  `${wedge.count} times and neither tip has moved since: ` +
                  `${wedge.reason} (Issue #2388)`,
              );
              skipped++;
              continue;
            }
            entry = clearGateRefusal(entry);
            streaks[streakKey] = entry;
            streaksDirty = true;
          }

          // A resolver refusal that has already spent its resolve cycles takes
          // the next ladder rung this cycle, instead of merging again
          // (Issue #4328).
          const dueRung = resolverRungDue(entry);
          if (dueRung) {
            await applyResolverRecovery(
              dueRung,
              repo,
              milestone,
              entry,
              streakKey,
              streaks,
              () => {
                streaksDirty = true;
              },
              behindBy,
              undefined,
            );
            skipped++;
            continue;
          }

          // A branch past its budget belongs to the roll-back, not to another
          // merge: without this guard it keeps conflicting every cycle,
          // charging attempt 3, 4, 5… and re-entering the hand-off each time.
          // Only when there is no open PR (Issue #2998): a PR's own marker
          // budget is checked above and takes precedence over this local
          // ledger reading.
          if (!headPr && isConflictBudgetExhausted(entry)) {
            logAt(
              log,
              "warn",
              `Skipping sync for '${milestone.milestoneTitle}' in ` +
                `${repo} — the conflict budget is spent ` +
                `(${entry.conflictAttempts ?? 0} of ` +
                `${MILESTONE_CONFLICT_ATTEMPT_BUDGET} concluded failures), ` +
                `so '${milestone.milestoneBranch}' is the roll-back's now and ` +
                `no further attempt is made (Issue #1778)`,
            );
            // Issue #4328: a budget spent by another path (the child run's
            // pre-cut sync charges the same ledger) is handed off here, rather
            // than left for a roll-back that never runs. A roll-back that could
            // not merge keeps waiting for the default tip to move (Issue #2311).
            const rollbackWired = deps.rollbackFn !== undefined ||
              deps.rollbackGitFn !== undefined;
            if (rollbackWired && entry.fallbackDefaultSha === undefined) {
              entry = await handOffSpentBudget({
                repo,
                milestone,
                entry,
                attempts: entry.conflictAttempts ?? 0,
                reason: entry.lastAttempt?.reason ?? "conflict budget spent",
                ...(behindBy !== undefined ? { behindBy } : {}),
                ...(defaultSha !== undefined ? { defaultSha } : {}),
              });
              streaks[streakKey] = entry;
              streaksDirty = true;
              await persistStreaks();
            }
            skipped++;
            continue;
          }

          // Opening charges nothing; it is the marker a kill leaves behind.
          streaks[streakKey] = openConflictAttempt(entry, now());
          streaksDirty = true;
          // On disk before the merge, or the marker cannot survive the kill
          // it exists to record.
          await persistStreaks();
        }

        // Issue #2030: one host per branch. A sibling's fresh claim means
        // the sync is in hand elsewhere; this host neither opens an attempt
        // nor spends its rung on it. An unreadable claim proceeds as before.
        if (deps.claimSyncFn) {
          const claim = await deps.claimSyncFn(repo, milestone.milestoneBranch);
          if (claim.kind === "held-elsewhere") {
            log(
              `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
                `another host claimed '${milestone.milestoneBranch}' ` +
                `${Math.round(claim.ageMs / 60000)} min ago (${claim.ref}); ` +
                `deferred to the next cycle (Issue #2030)`,
            );
            if (streakPath && streaks[streakKey]?.attemptOpenedAt) {
              streaks[streakKey] = concludeConflictAttempt(
                streaks[streakKey]!,
                "disrupted",
                "another host holds the sync claim",
                defaultSha,
                now(),
              );
              streaksDirty = true;
            }
            skipped++;
            continue;
          }
          if (claim.kind === "unknown") {
            log(
              `Sync claim for '${milestone.milestoneBranch}' in ${repo} could ` +
                `not be taken or read — proceeding without one: ${claim.reason} ` +
                `(Issue #2030)`,
            );
          } else if (claim.tookOverStale) {
            log(
              `Took over a stale sync claim on '${milestone.milestoneBranch}' ` +
                `in ${repo} (${claim.ref}) (Issue #2030)`,
            );
          }
        }
        // Issue #2309: every behind branch is offered the rung. There is no
        // per-cycle latch — the floor below reads the deadline that is
        // actually left, so a second conflicting branch is refused only when
        // the budget genuinely cannot cover another run, and a refusal still
        // concludes `agent deferred: cycle budget` rather than a charged
        // failure, and that deferral is never counted toward the roll-back
        // (Issue #4517).
        const grant = grantAgentRun({
          nowMs: now(),
          ...(deps.deadlineEpochMs !== undefined
            ? { deadlineEpochMs: deps.deadlineEpochMs }
            : {}),
          ...(deps.agentTimeoutMs !== undefined
            ? { agentTimeoutMs: deps.agentTimeoutMs }
            : {}),
          ...(deps.attemptOverheadMs !== undefined
            ? { attemptOverheadMs: deps.attemptOverheadMs }
            : {}),
          ...(deps.minMsPerAgentAttempt !== undefined
            ? { minMsPerAttempt: deps.minMsPerAgentAttempt }
            : {}),
        });
        const agentAllowed = grant.agentAllowed;

        // Issue #2965: hold the cross-host PR lock from before the merge
        // until this pass has posted its attempt marker. Releasing at the
        // merge lets a takeover that already read the thread spend a second
        // attempt in the same window. A lock we cannot take means the
        // takeover already owns this head, so this pass spends nothing.
        let releaseHeadLock: (() => Promise<void>) | undefined;
        if (headPr && deps.acquireHeadLockFn) {
          let held: { acquired: boolean; release: () => Promise<void> };
          try {
            held = await deps.acquireHeadLockFn(repo, headPr.number);
          } catch (error) {
            logAt(
              log,
              "warn",
              `Could not take the PR lock for #${headPr.number} in ` +
                `${repo} — skipping the sync this cycle (Issue #2965): ${
                  error instanceof Error ? error.message : String(error)
                }`,
            );
            if (streakPath && streaks[streakKey]?.attemptOpenedAt) {
              streaks[streakKey] = concludeConflictAttempt(
                streaks[streakKey]!,
                "disrupted",
                "the PR lock could not be taken",
                defaultSha,
                now(),
              );
              streaksDirty = true;
            }
            if (deps.claimSyncFn && deps.releaseSyncClaimFn) {
              await deps.releaseSyncClaimFn(repo, milestone.milestoneBranch)
                .catch(() => undefined);
            }
            skipped++;
            continue;
          }
          if (!held.acquired) {
            log(
              `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
                `PR #${headPr.number} lock is held, so the takeover owns ` +
                `this attempt (Issue #2965)`,
            );
            if (streakPath && streaks[streakKey]?.attemptOpenedAt) {
              streaks[streakKey] = concludeConflictAttempt(
                streaks[streakKey]!,
                "disrupted",
                "another host holds the cross-host PR lock",
                defaultSha,
                now(),
              );
              streaksDirty = true;
            }
            if (deps.claimSyncFn && deps.releaseSyncClaimFn) {
              await deps.releaseSyncClaimFn(repo, milestone.milestoneBranch)
                .catch(() => undefined);
            }
            skipped++;
            continue;
          }
          releaseHeadLock = held.release;
          // The due-ness check above ran before the lock. A takeover can
          // post its marker in that gap. Re-read under the lock and stand
          // down when the attempt is no longer due (Issue #2965).
          const freshHead = await readMilestoneHeadPr(
            repo,
            milestone.milestoneBranch,
            ghCommandFn,
            log,
            deps.dedupAuthors ?? {},
          );
          const stillDue = freshHead !== null &&
            !hasExhaustedConflictAttempts(freshHead.attempts) &&
            isPrConflictAttemptDue(
              freshHead.attempts,
              freshHead.headSha,
              now(),
            );
          if (!stillDue) {
            log(
              `Skipping sync for '${milestone.milestoneTitle}' in ${repo} — ` +
                `PR #${headPr.number} is no longer due once the lock is ` +
                `held (Issue #2965)`,
            );
            await releaseHeadLock().catch(() => undefined);
            releaseHeadLock = undefined;
            if (deps.claimSyncFn && deps.releaseSyncClaimFn) {
              await deps.releaseSyncClaimFn(repo, milestone.milestoneBranch)
                .catch(() => undefined);
            }
            // The attempt was opened before the lock. Leaving it open paces
            // every issue in the milestone on this host until the PR is due
            // again (Issue #2965).
            if (streakPath && streaks[streakKey]?.attemptOpenedAt) {
              streaks[streakKey] = concludeConflictAttempt(
                streaks[streakKey]!,
                "disrupted",
                "no longer due once the PR lock was held",
                defaultSha,
                now(),
              );
              streaksDirty = true;
            }
            skipped++;
            continue;
          }
        }

        // Issue #2215: named before it starts, so a slow merge or check is
        // never a silent gap in the log.
        log(
          `Syncing milestone branch '${milestone.milestoneBranch}' in ${repo}` +
            `${agentAllowed ? " (agent rung offered)" : ""}`,
        );

        // Attempt sync
        let syncResult: Awaited<ReturnType<SyncBranchFn>>;
        // The lock stays held through the marker post below. `continue` and
        // a throw both run the finally, so every path releases it.
        try {
          try {
            builtInClone = true;
            syncResult = await syncBranchFn(
              repo,
              milestone.milestoneBranch,
              milestone.defaultBranch,
              // Issue #2309: an offered rung carries the announcement, which
              // the rung's own binding fires if and when it is entered.
              // Issue #4326: a merge-only sync carries the disk-budget reason,
              // so cargo builds wait for CI while Deno checks remain.
              {
                ...grant,
                ...(mergeOnly !== undefined ? { mergeOnly } : {}),
                ...(agentAllowed
                  ? {
                    onAgentRungEntered: () =>
                      announceAgentRung(repo, milestone, streakKey),
                  }
                  : {}),
              },
            );
          } finally {
            // The claim guards the sync, not the outcome: it is released on
            // every path out so a sibling can take the next attempt. The PR
            // lock is not released here — it stays until the attempt marker
            // below has been posted.
            if (deps.claimSyncFn && deps.releaseSyncClaimFn) {
              await deps.releaseSyncClaimFn(repo, milestone.milestoneBranch)
                .catch(() => undefined);
            }
          }

          if (syncResult.ok) {
            const conflict = syncResult.value.conflict;

            // A merge that conflicted says it landed, but `pushSyncedMilestoneBranch`
            // can report success for a push a repository rule then refused — so
            // the landing is confirmed BEFORE anything is counted as synced or
            // reported (Issue #2998). An unconfirmed landing is a failure, not
            // a success: nothing here defaults to trusting the push.
            let landing: LandingCheck | undefined;
            if (conflict) {
              landing = await confirmSyncLanding(
                repo,
                milestone.milestoneBranch,
                conflict.mergeSha,
                ghCommandFn,
                log,
              );
              if (landing.kind === "unconfirmed") {
                logAt(
                  log,
                  "warn",
                  describeUnconfirmedLanding(
                    repo,
                    milestone.milestoneBranch,
                    landing,
                  ),
                );
                failed++;
                // Issue #2998: every sync attempt with an open PR is charged to
                // the PR's shared tally, even when the landing itself could
                // not be confirmed.
                if (headPr) {
                  await recordSyncAttemptOnPr(
                    repo,
                    headPr,
                    "failed",
                    `the merge ${landing.expectedSha} could not be confirmed ` +
                      `on the milestone tip (observed ${landing.observedSha}): ` +
                      `${landing.reason}`,
                    ghCommandFn,
                    log,
                  );
                }
                if (streakPath) {
                  let entry = recordSyncFailure(streaks[streakKey]);
                  if (entry.attemptOpenedAt) {
                    entry = concludeConflictAttempt(
                      entry,
                      "not-charged",
                      "the merge's landing on the milestone tip could not be confirmed",
                      defaultSha,
                      now(),
                      { host: hostName },
                    );
                  }
                  streaks[streakKey] = entry;
                  streaksDirty = true;
                }
                continue;
              }
            }

            log(
              `Synced milestone branch '${milestone.milestoneBranch}' in ${repo}: ${syncResult.value.message}`,
            );
            synced++;

            // The branch has synced, so any diagnostic the old escalation path
            // filed for it is describing a condition that is over (Issue #1769).
            await closeResolvedSyncDiagnostics({
              repo,
              milestoneBranch: milestone.milestoneBranch,
              ghCommandFn,
              log,
              ...(deps.dedupAuthors ? { dedupAuthors: deps.dedupAuthors } : {}),
            });

            // Issue #1967: a sync that landed by direct push leaves the sync PR
            // from an earlier cycle open with an empty diff and auto-merge
            // still armed — which is what GitHub later retargets onto the
            // default branch. A PR raised by *this* cycle still carries its
            // merge, so an empty diff is what tells the two apart.
            await closeLandedMilestoneSyncPrs({
              repo,
              milestoneBranch: milestone.milestoneBranch,
              ghCommandFn,
              log,
            });

            // A merge that conflicted still landed, but the resolution favoured
            // the default branch and nobody chose it (Issue #1558). Report it
            // now, while the divergence is one day wide — once per conflicting
            // default-branch commit, so a branch that keeps conflicting against
            // the same commit is not reported every cycle.
            if (conflict && landing && landing.kind !== "unconfirmed") {
              // Narrowed explicitly: by construction `landing` is never
              // "unconfirmed" here (that path already `continue`d above), but
              // the discriminant is restated so this block's own type is a
              // confirmed {@link SyncLanding} rather than the wider check.
              const confirmedLanding = landing;
              // A conflict whose default-branch commit could not be read still
              // needs a dedup key, or the same report goes out every cycle.
              const conflictKey = conflict.defaultSha || UNRESOLVED_SHA;
              let reportedSha = streaks[streakKey]?.conflictEscalatedSha;
              if (reportedSha !== conflictKey) {
                const report = await escalateSyncConflict(
                  repo,
                  milestone,
                  conflict,
                  ghCommandFn,
                  log,
                  deps.dedupAuthors ?? {},
                  confirmedLanding,
                );
                // Only a report that went out is remembered: an escalation
                // that failed must be retried next cycle, not marked done.
                if (report.posted) reportedSha = conflictKey;
              }
              if (headPr) {
                await recordSyncAttemptOnPr(
                  repo,
                  headPr,
                  "resolved",
                  `merge ${describeSyncLanding(confirmedLanding)}`,
                  ghCommandFn,
                  log,
                  confirmedLanding.sha,
                );
              }
              if (
                streakPath &&
                recordSuccess(
                  streaks,
                  streakKey,
                  defaultSha,
                  reportedSha,
                  milestoneSha,
                )
              ) {
                streaksDirty = true;
              }
            } else if (
              streakPath &&
              recordSuccess(
                streaks,
                streakKey,
                defaultSha,
                undefined,
                milestoneSha,
              )
            ) {
              // A clean success ends the failure streak (Issue #4260) and
              // records the tip the branch now carries (Issue #1776).
              streaksDirty = true;
            }
          } else {
            logAt(
              log,
              "warn",
              `Failed to sync milestone branch '${milestone.milestoneBranch}' in ${repo}: ${syncResult.error.message}`,
            );
            failed++;
            // Forensic record (Issue #4260): a chronically diverging
            // milestone branch must be visible beyond the scrolling log.
            await deps.emitSelfHealEvent?.({
              module: "milestone_branch_sync",
              action: "sync_failed",
              reason:
                `${repo} branch ${milestone.milestoneBranch}: ${syncResult.error.message}`,
              result: "failed",
            }).catch(() => undefined);
            // Streak escalation (Issue #4260, proposal 2): count consecutive
            // failures and, at the threshold, post one needs-human comment on
            // the milestone's tracking issue.
            // A cycle-budget deferral is not a failed attempt, so it adds
            // nothing to `count`, and nothing to `resolverDeclines`, the figure
            // the resolver recovery ladder reads as prior declines (Issue #4517,
            // PR #4581 review; Issue #4587).
            const judged = judgeSyncFailure(syncResult.error, agentAllowed);
            let entry: SyncStreakEntry | undefined;
            if (streakPath) {
              if (judged.reason !== AGENT_DEFERRED_CYCLE_BUDGET) {
                streaks[streakKey] = recordSyncFailure(streaks[streakKey]);
              }
              entry = streaks[streakKey];
              streaksDirty = true;
            }

            const conflictError = isConflictEscalation(syncResult.error)
              ? syncResult.error
              : undefined;

            // A refusal that has repeated to the ceiling climbs to the
            // roll-back (Issue #4328). It is decided before anything reads
            // the verdict — including the log below, which on the ceiling
            // cycle must describe the escalated outcome, not the refusal it
            // started from (Issue #4847).
            const verdict = escalateRepeatedRefusal(
              judged,
              entry?.refusedCycles ?? 0,
              undefined,
              entry?.refusalReasons,
            );

            // Issue #2309: the refusal is said out loud where it actually cost
            // something — a branch that conflicted with no rung left to climb.
            // A branch that merged cleanly was refused nothing worth reporting,
            // which is why this is here and not beside the grant.
            if (judged.reason === AGENT_DEFERRED_CYCLE_BUDGET) {
              log(
                `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
                  `agent deferred: cycle budget — too little of the cycle was ` +
                  `left to cover a run, so this sync stopped after the rules ` +
                  `(Issue #2309). The deferral is not counted toward the ` +
                  `roll-back; the branch waits for a cycle with the runway ` +
                  `(Issue #4517)`,
              );
            } else if (
              judged.reason.startsWith(MERGE_GATE_UNVERIFIED_TREE) &&
              verdict.exhaust === true
            ) {
              // Issue #4847: an unverified tree that has repeated to the
              // ceiling is charged and handed off this cycle. The host run log
              // the merge-fallback issue points operators at must say that,
              // not "not charged, re-checked next cycle".
              log(
                `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
                  `the merge gate could not verify the merged tree for ` +
                  `${entry?.refusedCycles ?? 0} cycles in a row; the refusal ` +
                  `ceiling was reached, so this cycle is charged and goes to ` +
                  `the hand-off (Issue #4847)`,
              );
            } else if (judged.reason.startsWith(MERGE_GATE_UNVERIFIED_TREE)) {
              // Issue #4847: the check could not verify the tree, which says
              // nothing about the tree. The cause is in the reason.
              log(
                `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
                  `${judged.reason}; not charged, re-checked next cycle, and ` +
                  `counted toward the roll-back ceiling (Issue #4847)`,
              );
            } else if (!agentAllowed && conflictError?.gateFailure) {
              log(
                `Milestone branch '${milestone.milestoneBranch}' in ${repo}: ` +
                  `${judged.reason}; this refusal is ` +
                  `counted toward the roll-back (Issue #4328)`,
              );
            }

            // The PR's own shared budget is charged independently of the local
            // ledger (Issue #2998): a milestone branch with an open PR against
            // it must record the failure there, whether or not a streak file
            // is wired at all.
            if (headPr && conflictError && verdict.outcome === "failed") {
              await recordSyncAttemptOnPr(
                repo,
                headPr,
                "failed",
                verdict.reason,
                ghCommandFn,
                log,
              );
            }

            // Conclude the ledger attempt this failure ends (Issue #1778),
            // recording what the run cost and what it made of the conflict —
            // the `merge-fallback` flag reports both runs from these records
            // (Issue #2311). A clean-merge gate refusal carries its timings and
            // repair outcome too (Issue #5595).
            if (streakPath && entry) {
              entry = concludeConflictAttempt(
                entry,
                verdict.outcome,
                verdict.reason,
                conflictError ? conflictError.defaultSha : defaultSha,
                now(),
                {
                  host: hostName,
                  ...failedAttemptDetails(syncResult.error),
                  refusal: verdict.refusal === true,
                  exhaust: verdict.exhaust === true,
                },
              );
              streaks[streakKey] = entry;
              streaksDirty = true;
              if (verdict.outcome === "failed") {
                // Issue #4587: only a verdict that climbs the ladder is a
                // resolver decline. It is counted before the rung is read, so
                // `priorRefusals` is the declines that came before this one.
                const climbs = climbsRecoveryLadder(verdict.reason);
                if (climbs) {
                  entry = {
                    ...entry,
                    resolverDeclines: (entry.resolverDeclines ?? 0) + 1,
                  };
                  streaks[streakKey] = entry;
                  streaksDirty = true;
                }
                const priorRefusals = (entry.resolverDeclines ?? 1) - 1;
                const recoveryNow = climbs
                  ? nextResolverRecoveryRung(priorRefusals)
                  : "resolve";
                // A roll-back already spent on the branch is followed by the
                // rebuild, which the hand-off below runs first (Issue #4328).
                if (
                  recoveryNow !== "resolve" &&
                  !(recoveryNow === "rollback" && isRollbackSpent(entry))
                ) {
                  // Already refused for more than one budget. This cycle
                  // takes the rung those refusals have earned, so a branch
                  // that has been declined every cycle is not left behind
                  // for another budget (Issue #4328).
                  await applyResolverRecovery(
                    recoveryNow,
                    repo,
                    milestone,
                    entry,
                    streakKey,
                    streaks,
                    () => {
                      streaksDirty = true;
                    },
                    behindBy,
                    conflictError,
                  );
                } else {
                  // Issue #2998: a milestone branch with an open PR against it
                  // is exhausted by the PR's own shared tally, not the local
                  // ledger — the two must agree with what `recordSyncAttemptOnPr`
                  // just charged above.
                  const attempts = headPr
                    ? spentConflictAttempts(headPr.attempts) + 1
                    : entry.conflictAttempts ?? 0;
                  const exhausted = verdict.exhaust === true ||
                    (headPr
                      ? attempts >= CONFLICT_RESOLUTION_BUDGET
                      : isConflictBudgetExhausted(entry));
                  if (
                    exhausted && climbsRecoveryLadder(verdict.reason) &&
                    !isMergeGateRefusedReason(verdict.reason)
                  ) {
                    // A resolver decline waits one cycle (Issue #4328). A
                    // merged-tree check failure that fills the budget rolls
                    // back now, as any other exhausted conflict does
                    // (Issue #4304).
                    log(
                      `Milestone branch '${milestone.milestoneBranch}' in ` +
                        `${repo}: conflict resolver refusal ${attempts} of ` +
                        `${MILESTONE_CONFLICT_ATTEMPT_BUDGET}; the next cycle ` +
                        `takes the roll-back (Issue #4328)`,
                    );
                  } else if (exhausted) {
                    // Every automatic rung has been spent (Issue #1781). The
                    // hand-off runs the rebuild first when a roll-back is
                    // already spent on the branch (Issue #4328).
                    entry = await handOffSpentBudget({
                      repo,
                      milestone,
                      entry,
                      ...(headPr ? { headPrNumber: headPr.number } : {}),
                      attempts,
                      reason: verdict.reason,
                      ...(conflictError ? { conflictError } : {}),
                      ...(behindBy !== undefined ? { behindBy } : {}),
                      ...(defaultSha !== undefined ? { defaultSha } : {}),
                    });
                    streaks[streakKey] = entry;
                    streaksDirty = true;
                  } else {
                    // One line, and nothing posted: an automatic attempt still
                    // remains, so no human is asked about it yet.
                    logAt(
                      log,
                      "warn",
                      `Milestone branch '${milestone.milestoneBranch}' ` +
                        `in ${repo}: conflict attempt ${attempts} of ` +
                        `${MILESTONE_CONFLICT_ATTEMPT_BUDGET} failed ` +
                        // A merge-gate refusal has no rung (Issue #4304).
                        (verdict.rung
                          ? `at rung ${verdict.rung}`
                          : `(${verdict.reason})`) +
                        ` (Issue #1778)`,
                    );
                  }
                }
              }
            }

            if (conflictError?.gateFailure && entry) {
              // A gate refusal, not a conflict (Issue #1778): the resolution
              // was made and the verification refused it. The budget cannot
              // conclude it — `judgeSyncFailure` charges it nothing, on
              // purpose — so the ledger counts the refusal instead, and a
              // refusal that has repeated is reported as a **worker**
              // diagnostic rather than as a needs-human comment on a sibling
              // issue: the conflict was resolved, it is the gate that could
              // not verify it (Issue #2388). The counting, the keying and the
              // reporting are the pre-cut sync's too, so they live in one
              // place rather than twice over.
              const concluded = await concludeGateRefusal(
                entry,
                {
                  repo,
                  milestoneBranch: milestone.milestoneBranch,
                  defaultBranch: milestone.defaultBranch,
                  milestoneTitle: milestone.milestoneTitle,
                },
                conflictError as typeof conflictError & { gateFailure: string },
                defaultSha,
                now(),
                {
                  ghCommandFn,
                  log,
                  ...(deps.dedupAuthors
                    ? { dedupAuthors: deps.dedupAuthors }
                    : {}),
                },
              );
              entry = concluded.entry;
              streaks[streakKey] = entry;
              streaksDirty = true;
            } else if (conflictError) {
              // Nothing is posted for a conflict every rung left undecided
              // (Issue #1778): the ledger above records why the branch is
              // still behind, and the budget — not a human — decides when the
              // automatic attempts are over. The per-conflicting-commit
              // analysis escalation keyed on `analysisEscalatedSha` is gone:
              // it fired before any of the automatic attempts had been
              // spent, which is exactly the "needs-human while a rung remains"
              // this budget removes.
            } else if (isConflictResolverRefusal(syncResult.error)) {
              // The ladder owns a resolver refusal. Nothing is posted for a
              // human (Issue #4328).
            } else if (isMergeGateFailure(syncResult.error)) {
              // Issue #4304: a merged tree the repo's own check rejects is
              // charged to the conflict budget above (`judgeSyncFailure`), so
              // the roll-back and the `merge-fallback` flag answer it. A tree
              // the gate could not verify is not charged there (Issue #4847).
              // Nothing is posted for a human; the loud WARNING log above
              // stands.
            } else if (
              entry && !entry.escalated &&
              entry.count >= MILESTONE_SYNC_ESCALATION_THRESHOLD
            ) {
              // A non-conflict failure — a fetch, a push, an ordinary git
              // error — that has not cleared for long enough. Conflicts never
              // reach here: they are answered by the budget, the roll-back and
              // the `merge-fallback` flag, and the second-occurrence
              // escalation of Issue #1964 went with them (Issue #2311).
              const escalated = await escalateSyncFailure(
                repo,
                milestone,
                entry.count,
                syncResult.error.message,
                ghCommandFn,
                log,
              );
              if (escalated) {
                entry.escalated = true;
              }
            }
          }
        } finally {
          if (releaseHeadLock) {
            await releaseHeadLock().catch(() => undefined);
          }
        }
      }
      if (stoppedAt) break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logAt(
        log,
        "warn",
        `Milestone branch sync failed for ${repo}: ${message}`,
      );
    } finally {
      await deps.releaseBuildHoldFn?.(repo);
      if (builtInClone && deps.releaseBuildArtefactsFn) {
        await deps.releaseBuildArtefactsFn(repo).catch((err) =>
          logAt(
            log,
            "warn",
            `Could not release the build artefacts of ${repo}'s ` +
              `milestone sync: ${
                err instanceof Error ? err.message : String(err)
              } — they stay until the relaunch (Issue #3178)`,
          )
        );
      }
      lease?.release();
    }
    if (stoppedAt) break;
  }
  if (deps.cursorPath) {
    try {
      if (stoppedAt) {
        const unvisited = orderedRepos.length -
          orderedRepos.indexOf(stoppedAt.repo) - 1;
        await saveSyncCursor(deps.cursorPath, stoppedAt);
        // Issue #4243: a target stop has already logged one line, which says
        // the pass resumes there next cycle, so this #2215 line is skipped.
        // The cursor is saved either way. A #2215 budget stop still logs it.
        if (!stoppedForTarget) {
          log(
            `Milestone sync pass incomplete: stopped at ${stoppedAt.repo} with ` +
              `${unvisited} repositor${unvisited === 1 ? "y" : "ies"} not ` +
              `reached; the cursor resumes the next pass there (Issue #2215)`,
          );
        }
      } else if (cursor) {
        await clearSyncCursor(deps.cursorPath);
      }
    } catch (err) {
      logAt(
        log,
        "warn",
        `Could not record the milestone sync cursor: ${
          err instanceof Error ? err.message : String(err)
        } (Issue #2215)`,
      );
    }
  }

  if (synced > 0 || failed > 0) {
    log(
      `Milestone branch sync complete: ${synced} synced, ${skipped} skipped, ${failed} failed (Issue #1238)`,
    );
  }

  await persistStreaks();

  return { ok: true, value: { synced, skipped, failed } };
}

/** What {@link escalateSyncConflict} did, and where the landing it checked stood. */
export interface SyncConflictReport {
  /** Whether a report comment actually went out. */
  posted: boolean;
  /** The landing the merge was confirmed against, or why it could not be. */
  landing: LandingCheck;
}

/**
 * Report a sync merge that conflicted, once its landing is confirmed
 * (Issue #2998), on the cycle it conflicted (Issue #1558).
 *
 * The merge must be **confirmed** to have landed — on the milestone tip
 * itself, or held by an open sync PR — before anything is posted: a
 * repository rule can refuse the push `pushSyncedMilestoneBranch` believed
 * succeeded, and a report that says the merge landed when it did not tells
 * the reader to check a decision that does not exist yet. An unconfirmed
 * landing posts nothing and is logged loudly instead.
 *
 * Once confirmed, the resolution favoured the default branch, so the
 * branch's own version of every conflicting file was replaced by a decision
 * nobody made. Both sides' commits are named so the reader can see what
 * changed on each without reconstructing it days later.
 *
 * Best-effort, and `posted` is true only when the report went out, so the
 * caller remembers the commit it reported and does not repeat it every cycle.
 *
 * Exported so a child run's pre-cut sync reports a conflicted merge through
 * this very function (Issue #1780): a resolution that favoured the default
 * branch must be reported once, whichever pass made it.
 *
 * @param dedupAuthors - Fleet identity for the marker author checks
 *   (Issue #2231). Omitted (production) means "read the configured fleet
 *   identity"; a test states the fleet instead of writing a config file.
 */
export async function escalateSyncConflict(
  repo: string,
  milestone: ActiveMilestone,
  conflict: MilestoneSyncConflict,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
  dedupAuthors: AlertDedupAuthorOptions = {},
  /**
   * The landing already confirmed by the caller (Issue #2998). Supplied by
   * {@link syncMilestoneBranches}, which confirms the landing itself before
   * deciding what else to do with the conflict; omitted callers (the pre-cut
   * sync) have this function confirm it as before.
   */
  landing?: LandingCheck,
): Promise<SyncConflictReport> {
  const confirmed = landing ?? await confirmSyncLanding(
    repo,
    milestone.milestoneBranch,
    conflict.mergeSha,
    ghCommandFn,
    log,
  );
  if (confirmed.kind === "unconfirmed") {
    logAt(
      log,
      "warn",
      describeUnconfirmedLanding(repo, milestone.milestoneBranch, confirmed),
    );
    return { posted: false, landing: confirmed };
  }
  const landingConfirmed = confirmed;

  const tips = await resolveBranchTips(
    repo,
    [
      { branch: milestone.defaultBranch, sha: conflict.defaultSha },
      { branch: milestone.milestoneBranch, sha: conflict.milestoneSha },
    ],
    ghCommandFn,
    log,
  );

  const body = buildConflictEscalationComment({
    repo,
    milestoneBranch: milestone.milestoneBranch,
    defaultBranch: milestone.defaultBranch,
    conflict,
    tips,
    landing: landingConfirmed,
  });

  const what = `a conflicting milestone sync merge for ` +
    `'${milestone.milestoneBranch}' (Issue #1558)`;

  // A conflict the worker resolved itself is a report, not an escalation
  // (Issue #1559): with no tracking issue to report it on, the decisions are
  // on the merge commit and in the log. Only a resolution nobody could make
  // goes looking for a human's issue to land on.
  if (
    conflict.resolution === "auto" &&
    trackingIssueFromMilestoneTitle(milestone.milestoneTitle) === null
  ) {
    log(
      `Resolved ${what} in ${repo} automatically; the milestone has no ` +
        `tracking issue, so the reasoning is on the merge commit rather ` +
        `than in a comment.`,
    );
    return { posted: true, landing: landingConfirmed };
  }

  // Issue #2214: a conflict the worker resolved itself is a notice, not an
  // escalation. It used to travel the escalation path unchanged, which
  // reopened the closed planning issue, labelled it `needs-human` and led
  // with "needs a human" — on VibeCoder#2145, #2163 and NEAT-AI-Ockham#130
  // a success read as a hand-off. The notice now leaves a closed parent
  // closed, applies no label, and clears the `needs-human` an earlier sync
  // escalation of this very branch left behind.
  if (conflict.resolution === "auto") {
    const posted = await escalateToExistingIssue(
      repo,
      milestone,
      body,
      what,
      ghCommandFn,
      log,
      undefined,
      {
        addendum: (issue) =>
          clearEarlierSyncEscalation(
            repo,
            issue,
            milestone,
            ghCommandFn,
            log,
            dedupAuthors,
          ),
      },
    );
    return { posted, landing: landingConfirmed };
  }
  const posted = await escalateToExistingIssue(
    repo,
    milestone,
    body,
    what,
    ghCommandFn,
    log,
  );
  return { posted, landing: landingConfirmed };
}

/** What an unattributable sync-conflict marker costs, in this site's words. */
const UNVERIFIED_CLEAR_OUTCOME =
  "no comment counts as this pass's own escalation and the `needs-human` is " +
  "left alone. A label left standing is read by the next human; one removed " +
  "on evidence anybody can write is a human-attention signal erased";

/**
 * Clear the `needs-human` an earlier sync escalation of this branch applied
 * (Issue #2214), once the branch has synced.
 *
 * Only a label this pass itself put there is touched: the issue must carry
 * `needs-human` AND a sync-conflict marker for this milestone branch written
 * by a **fleet account** (Issue #2231). The marker is fixed, guessable text
 * and the branch it names is public on every milestone PR, so an unauthored
 * match let anyone who could comment strip a `needs-human` a person applied.
 * A `needs-human` a person applied, or another pass, is left alone. Nothing
 * is closed — a reopen is reverted by the reader, who can see from the notice
 * that the sync has cleared. Best-effort and fails **closed**: an unreadable
 * thread or an unresolved fleet identity leaves the label alone, and the
 * notice still goes out.
 *
 * @returns A line for the notice when the label was removed, else "".
 */
async function clearEarlierSyncEscalation(
  repo: string,
  issueNumber: number,
  milestone: ActiveMilestone,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
  dedupAuthors: AlertDedupAuthorOptions = {},
): Promise<string> {
  try {
    const raw = await ghCommandFn([
      "issue",
      "view",
      String(issueNumber),
      "--repo",
      repo,
      "--json",
      "labels,comments",
    ]);
    const parsed = JSON.parse(raw) as {
      labels?: { name?: unknown }[];
      comments?: unknown;
    };
    const labelled = (parsed.labels ?? []).some((l) =>
      l?.name === "needs-human"
    );
    if (!labelled) return "";
    // A payload with no `comments` array is an unread thread, not an empty
    // one: it is thrown into the catch below and logged, never taken as
    // "this pass did not escalate here".
    if (!Array.isArray(parsed.comments)) {
      throw new Error("gh issue view returned no `comments` array");
    }
    const prefix = conflictEscalationMarkerPrefix(milestone.milestoneBranch);
    const markers = parseIssueViewCommentRows(parsed.comments).filter((c) =>
      c.body.includes(prefix)
    );
    const fleetMarkers = await selectFleetAuthoredComments(
      markers,
      `milestone-sync-escalation-clear ${repo}#${issueNumber}`,
      dedupAuthors,
      log,
      UNVERIFIED_CLEAR_OUTCOME,
    );
    if (fleetMarkers.length === 0) return "";
    await ghCommandFn([
      "issue",
      "edit",
      String(issueNumber),
      "--repo",
      repo,
      "--remove-label",
      "needs-human",
    ]);
    log(
      `Removed needs-human from issue #${issueNumber} in ${repo}: the ` +
        `milestone sync escalation for '${milestone.milestoneBranch}' it ` +
        `carried has cleared (Issue #2214).`,
    );
    return `The \`needs-human\` an earlier sync escalation for ` +
      `\`${milestone.milestoneBranch}\` applied is cleared: the branch has ` +
      `synced. If that escalation is what reopened this issue, it can be ` +
      `closed again.`;
  } catch (err) {
    log(
      `Could not clear an earlier sync escalation on issue #${issueNumber} ` +
        `in ${repo}: ${
          err instanceof Error ? err.message : String(err)
        } (Issue #2214). The notice still goes out.`,
    );
    return "";
  }
}

/**
 * Post one escalation comment where a human will see it (Issue #1769).
 *
 * The destination is an issue that already exists — the milestone's parent
 * planning issue, reopened when planning has closed it, else its oldest open
 * child. Filing a fresh `needs-human` issue is no longer one of the outcomes:
 * that path produced one issue per branch and per conflicting commit, and
 * nothing ever closed them.
 *
 * A milestone with neither destination gets one log line and counts as
 * escalated, so the line is written once rather than every cycle. A comment
 * that could not be posted counts as NOT escalated, so it is retried.
 *
 * @param what - Names the escalation in the log lines.
 * @param dedupMarker - Hidden marker identifying this escalation, when the
 *   caller has one; a destination that already carries it is not commented on
 *   again, and is not reopened either (Issue #1786). Another host's streak
 *   file is invisible here, so the marker on the issue is the shared record.
 *   Fails open — an unreadable thread is reported again.
 * @param options.addendum - Text appended to the body once the destination
 *   is known — a success reports there what it cleared.
 * @returns True when the post went out, or had nowhere to go.
 */
async function escalateToExistingIssue(
  repo: string,
  milestone: ActiveMilestone,
  body: string,
  what: string,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
  dedupMarker?: string,
  options: {
    addendum?: (issue: number) => Promise<string>;
    /** Fleet identity for the marker author check (Issue #2231). */
    dedupAuthors?: AlertDedupAuthorOptions;
  } = {},
): Promise<boolean> {
  const target: MilestoneEscalationTarget =
    await resolveMilestoneEscalationTarget({
      repo,
      milestone: {
        title: milestone.milestoneTitle,
        number: milestone.milestoneNumber,
      },
      ghCommandFn,
      log,
      ...(dedupMarker !== undefined
        ? {
          alreadyEscalated: (issueNumber: number) =>
            hasConflictEscalationComment({
              repo,
              issueNumber,
              marker: dedupMarker,
              ghCommandFn,
              dedupAuthors: options.dedupAuthors ?? {},
              log,
            }),
        }
        : {}),
    });

  if (target.kind === "already-escalated") {
    log(
      `Skipped escalating ${what} in ${repo}: issue #${target.issue} already ` +
        `carries this conflict's analysis.`,
    );
    return true;
  }

  if (target.kind === "none") {
    log(
      `No open issue to carry ${what} in ${repo}: the milestone has no ` +
        `parent planning issue and no open children, so the failure stands ` +
        `in this log and no issue is filed for it (Issue #1769).`,
    );
    return true;
  }

  // Issue #2226: no preamble, no reopen, no label — the post is a record
  // for whoever reads the thread, and the ladder acts on it, not a person.
  const addendum = options.addendum ? await options.addendum(target.issue) : "";

  return await postEscalationComment(
    repo,
    target.issue,
    `${body}${addendum ? `\n\n${addendum}` : ""}`,
    ghCommandFn,
    log,
    what,
  );
}

/**
 * Post one escalation comment on an existing issue, best-effort.
 *
 * Shared by every milestone-sync escalation so there is one place that knows
 * how the comment is posted and how a failure to post it is reported. Returns
 * true only when the comment went out, so a caller marks its streak escalated
 * and does not repeat it every cycle.
 *
 * @param what - Names the escalation in both log lines
 */
async function postEscalationComment(
  repo: string,
  issueNumber: number,
  body: string,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
  what: string,
): Promise<boolean> {
  try {
    await ghCommandFn([
      "issue",
      "comment",
      String(issueNumber),
      "--repo",
      repo,
      "--body",
      body,
    ]);
    log(`Escalated ${what} in ${repo} to issue #${issueNumber}.`);
    return true;
  } catch (err) {
    log(
      `Failed to post the escalation for ${what} in ${repo}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Post one record comment on a chronically-failing milestone branch's
 * tracking issue (Issue #4260, proposal 2). It asks nobody to act
 * (Issue #4304): the worker retries the sync every cycle. Best-effort: returns true only
 * when the comment was posted, so the caller marks the streak escalated and
 * does not repeat it every cycle. The tracking issue is the number the
 * milestone title leads with; without one there is nowhere to escalate.
 *
 * Only a **non-conflict** failure reaches this (Issue #2311) — a fetch, a
 * push or an ordinary git error. A conflict is the ladder's, the budget's and
 * the `merge-fallback` flag's, and never a human's.
 */
async function escalateSyncFailure(
  repo: string,
  milestone: ActiveMilestone,
  failureCount: number,
  reason: string,
  ghCommandFn: GhCommandFn,
  log: (message: string) => void,
): Promise<boolean> {
  // Ahead/behind counts, best-effort via one REST compare (only on the rare
  // escalation, not per cycle). base...head reports how far head has diverged.
  let aheadBehind = "";
  try {
    const out = await ghCommandFn([
      "api",
      `repos/${repo}/compare/${milestone.defaultBranch}...${milestone.milestoneBranch}`,
      "--jq",
      '"\\(.ahead_by) ahead, \\(.behind_by) behind"',
    ]);
    if (out.trim()) {
      aheadBehind = ` (${out.trim()} vs ${milestone.defaultBranch})`;
    }
  } catch {
    // Compare is a nicety; the comment stands without it.
  }

  const tips = await resolveBranchTips(
    repo,
    [
      { branch: milestone.defaultBranch },
      { branch: milestone.milestoneBranch },
    ],
    ghCommandFn,
    log,
  );

  const body = `## Milestone branch sync keeps failing\n\n` +
    `\`${milestone.milestoneBranch}\` has failed to sync with ` +
    `\`${milestone.defaultBranch}\` for ${failureCount} consecutive cycles` +
    `${aheadBehind}.\n\n` +
    `Latest reason from git:\n\n> ${reason}\n\n` +
    `${describeBranchTips(tips)}\n\n` +
    `This is a record, not a request: the worker retries the sync every ` +
    `cycle, and once the branch syncs this note clears automatically ` +
    `(Issues #4260, #4304).`;

  const what =
    `stuck milestone sync for '${milestone.milestoneBranch}' after ` +
    `${failureCount} cycles (Issue #4260)`;

  return await escalateToExistingIssue(
    repo,
    milestone,
    body,
    what,
    ghCommandFn,
    log,
  );
}
