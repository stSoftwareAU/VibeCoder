/**
 * PR auto-merge management for the Vibe Coder worker (Issue #915).
 *
 * Handles enabling auto-merge on PRs, with retry logic for transient
 * failures and fallback to direct-merge for unprotected branches.
 *
 * Replaces the auto-merge functions from worker/shared/pr_manager.sh.
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Logger, Result } from "../types.ts";
import { runGhOrThrow } from "./gh_spawn.ts";
import { PRIMARY_QUOTA_SKIP_PREFIX } from "./primary_quota_latch.ts";
import {
  directMergePr,
  type MergeBlockedReason,
  MergeStateUnreadableError,
} from "./direct_merge.ts";
import { disarmAutoMerge } from "./auto_merge_disarm.ts";
import { isMilestoneFixBranch } from "./milestone_branch_names.ts";
import { pastRunTarget } from "./run_timeline.ts";
import {
  milestoneFixMergeCommitRefusal,
  milestoneFixMergeMethod,
} from "./milestone_fix_pr.ts";
import {
  abandonOrphanBoundPr,
  type AbandonOrphanBoundPrOptions,
  decideMilestoneBaseMerge,
  decideSummaryPrMerge,
  invalidateMilestoneBehindMemoForBranch,
  isMilestoneBranch,
  postOpenChildrenBlockComment,
  // Issue #3014: declared-dependency hold alongside the open-children gate.
  postPendingDependenciesBlockComment,
  renderBlockWarning,
  renderPendingDependenciesWarning,
  type SummaryPrMergeDecision,
} from "./milestone_children_gate.ts";
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import {
  openRollupForLandedChild,
  restoreClosedMilestoneRoute,
} from "./milestone_route_restore.ts";
import { getRepoDefaultBranch } from "./shell_helpers.ts";
import {
  forkSyncDowngradeWarning,
  isMergeCommitNotAllowed,
  isMilestoneSyncBranch,
  mergeMethodFlagForHead,
  squashedSyncWarning,
} from "./milestone_sync_pr.ts";
import {
  closeRetargetedSyncPr,
  isRetargetedSyncPr,
} from "./milestone_sync_pr_retirement.ts";
import { scrubUntrustedText } from "./prompt_delimiter.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { normaliseLogin } from "./identity_guard.ts";
import { normaliseGhAppLogin } from "./trust_exclusions.ts";
import { logAt, type LogSink } from "./log_sink.ts";
import { type QueueRemoval, readQueueRemoval } from "./merge_queue_removal.ts";
import { resolveBaseMergeQueued } from "./merge_queue_runtime.ts";
import { readStrictBasePolicy } from "./required_branch_checks_4613.ts";

/** Auto-merge enablement result codes. */
export enum AutoMergeResult {
  /** Auto-merge enabled successfully */
  Enabled = "enabled",
  /**
   * Auto-merge not enabled on the repository (not an error). The gated direct
   * merge takes over and this is what it returns while it defers
   * (Issue #4304).
   */
  NotEnabledOnRepo = "not_enabled_on_repo",
  /** Auto-merge not allowed for this PR (branch not protected) — needs fallback */
  NotAllowed = "not_allowed",
  /** Failed after retries */
  Failed = "failed",
  /** Skipped because auto-merge is disabled in config */
  Skipped = "skipped",
  /**
   * The PR is a draft, so GitHub refuses to arm auto-merge on it
   * (Issue #1800). Not a failure: the author asked for eyes. The sweep
   * skips drafts before arming; this is the result when the arming call
   * itself meets one (at creation, or from a listing that predates the
   * `isDraft` field).
   */
  Draft = "draft",
  /**
   * Refused: this is a milestone summary PR and the milestone still has open
   * children (Issue #3909). Merging would delete the milestone branch and
   * auto-close those children's PRs, so the merge is not attempted. The PR is
   * left open for a human to merge deliberately if they choose.
   */
  BlockedOpenChildren = "blocked_open_children",
  /**
   * Refused: this is a milestone summary PR and a member issue declares a
   * dependency that has not landed on the target branch yet (Issue #3014).
   */
  BlockedPendingDependencies = "blocked_pending_dependencies",
  /**
   * The base branch has no required checks, or required checks that are not
   * strict (Issue #5693), so GitHub's `--auto` would merge immediately or land
   * a head behind the base (Issue #4375). The PR was routed through the
   * gated, SHA-pinned direct merge instead and the gate deferred it — CI
   * pending/failed, no checks yet, behind, or a head pushed moments ago.
   */
  Deferred = "deferred",
  /**
   * The base branch has no required checks, or required checks that are not
   * strict (Issue #5693), and the gated direct merge landed the PR
   * (Issue #4375).
   */
  MergedDirectly = "merged_directly",
  /**
   * Refused to merge into a milestone branch whose route closed (rollup PR
   * merged and the milestone is closed or has no open work). Auto-merge is
   * disarmed and the PR is never retargeted (Issue #4396 gate, Issue #3433);
   * it is closed and its originating issue redone, never left on hold for a
   * human (Issue #4304). An open milestone with open work is given a fresh
   * rollup instead (Issue #4175).
   */
  HeldRouteClosed = "held_route_closed",
  /**
   * The PR's base no longer matches where the fleet opened it — a
   * `milestone-fix/**` head on a non-milestone base, or a PR moved onto the
   * default branch after it was opened — so it is never armed or merged
   * there and its auto-merge is disarmed (Issue #3433). It is moved back onto
   * the base it was opened against, or closed and its issue redone
   * (Issue #4304).
   */
  HeldBaseRetargeted = "held_base_retargeted",
  /**
   * The PR's head is a `sync/milestone-*` branch and its base is the
   * **default** branch, so GitHub retargeted it there when its milestone
   * branch was deleted (Issue #1967). A sync PR merges the default branch
   * *into* a milestone branch; against the default branch its diff reverts
   * the milestone's work. It was closed, never merged.
   */
  ClosedRetargetedSync = "closed_retargeted_sync",
  /**
   * The PR was armed and behind, so the sweep asked GitHub to update its
   * branch through the `update-branch` REST endpoint instead of re-arming
   * (Issue #2462). The merge attempt itself is next sweep's business.
   */
  BranchUpdateRequested = "branch_update_requested",
}

/**
 * Outcomes that mean the worker did what it set out to do. Everything else
 * is a refusal or a failure and is logged at warning level (Issue #470).
 */
const SUCCESSFUL_OUTCOMES: ReadonlySet<AutoMergeResult> = new Set([
  AutoMergeResult.Enabled,
  AutoMergeResult.MergedDirectly,
  AutoMergeResult.BranchUpdateRequested,
  AutoMergeResult.Skipped,
  // Issue #1800: a draft is the author's choice, not a fault of the worker's
  // — logged at info so a long-lived draft is not a warning per cycle.
  AutoMergeResult.Draft,
  // Issue #4063: a milestone summary PR waiting on its open children or on
  // a declared dependency is the normal state, not a degradation.
  AutoMergeResult.BlockedOpenChildren,
  AutoMergeResult.BlockedPendingDependencies,
]);

/**
 * Record what an auto-merge attempt actually did (Issue #470).
 *
 * The priority 1.65 sweep used to discard {@link EnableAutoMergeResult}
 * entirely. When an inverted ahead/behind comparison made the pre-merge
 * gate refuse *every* PR in the fleet with `behind_target`, the only trace
 * was the priority's name and a duration: milestone children stopped
 * merging, their issues stopped closing, no milestone ever completed, and
 * the log said nothing at all. A gate is allowed to refuse a merge; it is
 * not allowed to refuse silently.
 *
 * @param logger - Sink for the line
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - PR the attempt was for
 * @param outcome - What {@link enableAutoMerge} returned
 */
export function logAutoMergeOutcome(
  logger: Pick<Logger, "info" | "warn">,
  repo: string,
  prNumber: number,
  outcome: EnableAutoMergeResult,
): void {
  const context = { repo, prNumber, result: outcome.result };
  const line = `Auto-merge ${outcome.result}: ${outcome.message}`;
  if (SUCCESSFUL_OUTCOMES.has(outcome.result)) {
    logger.info(line, context);
    return;
  }
  logger.warn(line, context);
}

/** Options for enabling auto-merge. */
export interface EnableAutoMergeOptions {
  /**
   * Fleet identity inputs for the milestone-gate marker author checks
   * (Issue #1249, finding 3). Omitted reads the configured fleet, which is
   * what every production caller does.
   */
  authorOptions?: AlertDedupAuthorOptions;
  /**
   * Abandon override for a PR whose milestone route has closed (tests);
   * defaults to `abandonAndRestart` (Issue #4304).
   */
  abandonFn?: AbandonOrphanBoundPrOptions["abandon"];
  /** Repository in "owner/repo" format */
  repo: string;
  /** PR number */
  prNumber: number;
  /** Milestone-base gate seam (Issue #4396) — tests inject. */
  decideMilestoneBaseFn?: typeof decideMilestoneBaseMerge;
  /** Default-branch lookup seam (Issue #4396) — tests inject. */
  getDefaultBranchFn?: (repo: string) => Promise<Result<string>>;
  /** Maximum retry attempts (default: 3) */
  maxRetries?: number;
  /** Seconds between retries (default: 5) */
  retryDelay?: number;
  /** Whether auto-merge is disabled for this repo */
  skipAutoMerge?: boolean;
  /** Function to run gh commands (injectable for testing) */
  ghCommandFn?: (args: string[]) => Promise<string>;
  /** Function to post comments (injectable for testing) */
  commentFn?: (repo: string, prNumber: number, body: string) => Promise<void>;
  /**
   * Head branch of the PR, when the caller already knows it (Issue #3909).
   * Supplying it lets the milestone open-children gate skip its own lookup —
   * an ordinary fix PR then costs no extra `gh` call at all.
   */
  headRefName?: string;
  /** Logging function for the open-children gate. Defaults to `console.warn`. */
  log?: (message: string) => void;
  /**
   * Clock seam (epoch milliseconds) for the run-target start-gate on the
   * in-cycle milestone sync (Issue #4243). Defaults to `Date.now`; tests inject.
   */
  now?: () => number;
  /**
   * Whether the PR's base branch enforces required checks (Issue #4375).
   * Defaults to a rules lookup (`repos/{repo}/rules/branches/{base}`);
   * injectable for tests. `null` = unknown, treated as unprotected (the
   * safe direction: the gated merge, never a blind `--auto`).
   */
  isBaseProtectedFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: (args: string[]) => Promise<string>,
  ) => Promise<boolean | null>;
  /**
   * Whether the base's required status checks are strict, so a PR must be up
   * to date with the base to merge (Issue #5693). Defaults to
   * {@link readStrictBasePolicy}, the reader the branch-refresh lane uses, so
   * arming and refresh agree (a successful read is memoised per process);
   * injectable for tests. A thrown error (unknown) is logged with its cause and
   * treated as not strict: the safe direction, the gated direct merge. Also
   * asked of a base inferred protected from a policy refusal (Issue #1763).
   */
  isBaseStrictFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: (args: string[]) => Promise<string>,
  ) => Promise<boolean>;
  /**
   * Whether the PR's base is behind a merge queue (Issue #4424). Defaults to
   * {@link resolveBaseMergeQueued} (memoised); injectable for tests. `null`
   * is treated as not queued.
   */
  isBaseMergeQueuedFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: (args: string[]) => Promise<string>,
  ) => Promise<boolean | null>;
  /**
   * Gated, SHA-pinned direct merge used for a base with no required checks
   * (Issue #4375) or with required checks not known to be strict
   * (Issue #5693). Defaults to {@link directMergePr}.
   */
  directMergeFn?: typeof directMergePr;
  /** Base branch, when the caller already knows it (saves a lookup). */
  baseRefName?: string;
  /**
   * Merge method for an ordinary head, on native `--auto` and the gated direct
   * merge (default squash). Milestone-sync and milestone-fix heads keep their
   * own rule (Issue #5693).
   */
  mergeMethod?: "--squash" | "--merge" | "--rebase";
  /**
   * Fleet logins, so the gated direct merge can tell a genuine review from a
   * sibling fleet account's approval (Issue #1082). Supplying them arms the
   * approved-default-branch path on a base where the worker can read no
   * required checks — the only path that can land such a PR at all. Omitted,
   * the Issue #2416 refusal stands.
   */
  fleetAuthors?: readonly string[];
  /**
   * When the milestone base is behind the default branch, attempt one
   * in-cycle sync and re-ask the gate if it lands (Issue #2005). Absent — or
   * when the sync conflicts — the child is armed anyway (Issue #2460); only
   * the sync-reason comment is skipped when no hook was supplied. Once the
   * run target has passed the hook is not called at all when
   * {@link deferSyncPastRunTarget} is set (Issue #4243): the attempt is
   * deferred, and the periodic sync clears "behind" next cycle.
   */
  syncBehindMilestone?: (info: {
    milestoneBranch: string;
    behindBy: number;
  }) => Promise<{
    status: "level" | "synced" | "deferred";
    detail: string;
    /**
     * Set when how far the branch is behind could not be measured; git's
     * reason (the first line of its error) (Issue #2824).
     */
    unmeasured?: string;
  }>;
  /**
   * Set only by callers whose in-cycle sync would be a NEW unit of work — the
   * Priority 1.65 Auto-Merge sweep (Issue #4243). Once the run target has
   * passed, `true` defers that sync instead of calling
   * {@link syncBehindMilestone}, so nothing new starts after the 1 h target.
   * Absent or `false` leaves the hook called as before: the issue-run
   * completion phase leaves it off because its claim is already active, so
   * finishing that PR still syncs past the target.
   */
  deferSyncPastRunTarget?: boolean;
}

/** Marker on a PR comment that an in-cycle sync could not clear "behind". */
export const MILESTONE_BEHIND_SYNC_MARKER =
  "<!-- vibe-milestone-behind-sync -->";

/** PRs already told about a failed in-cycle sync this cycle. */
const postedBehindSyncReason = new Set<string>();

/** Drop the per-PR behind-sync comment registry. Tests and cycle start. */
export function resetBehindSyncComments(): void {
  postedBehindSyncReason.clear();
}

/** Marker on the creation-arming reason comment (Issue #2457). */
const ARMING_REASON_MARKER = "<!-- vibe-auto-merge-not-armed -->";

async function postBehindSyncReason(
  repo: string,
  prNumber: number,
  milestoneBranch: string,
  detail: string,
  willArm: boolean,
  commentFn: (repo: string, prNumber: number, body: string) => Promise<void>,
  log: (message: string) => void,
  unmeasured?: string,
): Promise<void> {
  const key = `${repo}#${prNumber}`;
  if (postedBehindSyncReason.has(key)) return;
  postedBehindSyncReason.add(key);
  // The outcome is settled before the comment is written, so the PR is never
  // told it was armed by a run that then held it (fail loud, never falsely
  // green).
  // Posted into the target repo, so the VibeCoder issue numbers (#2460, #2005)
  // live here, not in the text.
  const outcome = willArm
    ? "Auto-merge is armed anyway — the merge waits for the base's required " +
      "checks, and for the branch to be level only if the base requires that."
    : "Auto-merge is not armed: the base enforces no required status checks, " +
      "so nothing would hold the merge back until the branch is level.";
  // Issue #2824: a count that git could not run at all is not a "still
  // behind" — the reason is quoted verbatim, collapsed to one line and with
  // backticks stripped so it cannot break out of the code span.
  const secondLine = unmeasured
    ? `How far the milestone branch \`${milestoneBranch}\` is behind the ` +
      `default branch could not be measured during an in-cycle sync: git ` +
      `reported \`${
        unmeasured.replace(/\s+/g, " ").trim().replace(/`/g, "'")
      }\``
    : `The milestone branch \`${milestoneBranch}\` is still behind the ` +
      `default branch after an in-cycle sync: ${detail}`;
  const body = [
    MILESTONE_BEHIND_SYNC_MARKER,
    secondLine,
    "",
    `${outcome} The periodic milestone sync will retry; a conflicting sync ` +
    `is never side-picked.`,
  ].join("\n");
  try {
    await commentFn(repo, prNumber, body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAt(
      log,
      "warn",
      `could not post the in-cycle sync deferral on ${repo}#${prNumber}: ${message}`,
    );
  }
}

/**
 * Whether a creation-arming outcome warrants a warn log and a single reason
 * comment on the PR (Issue #2457).
 *
 * A genuine refusal to arm needs the comment: `Failed`, `NotAllowed`, and a
 * `Deferred` that nothing else has already explained. Everything else is
 * either the worker doing what it set out to do (`Enabled`, `Skipped`,
 * `MergedDirectly`) or already explained on the PR by the path that produced
 * it — `Draft` (author's choice), `NotEnabledOnRepo` (the gated direct
 * merge retries it next scan, Issue #4304),
 * `BlockedOpenChildren` (#3909), `HeldRouteClosed` and `HeldBaseRetargeted`
 * (#3433, each posts its own hold comment), `BlockedPendingDependencies` (#3014), a
 * `milestone-behind` outcome (the #2005 `postBehindSyncReason` already
 * explains it on the PR), and the #4375/#1082 gated direct-merge hold (the
 * deliberate "never `--auto`" path).
 */
export function autoMergeOutcomeNeedsComment(
  outcome: EnableAutoMergeResult,
): boolean {
  if (outcome.result === AutoMergeResult.Failed) return true;
  if (outcome.result === AutoMergeResult.NotAllowed) return true;
  if (outcome.result !== AutoMergeResult.Deferred) return false;
  // A deferral needs the comment unless the path that produced it already
  // holds deliberately: the #4375 gated direct merge, or a milestone-behind
  // outcome, whose reason #2005 has already posted.
  if (outcome.directMergeDeferred) return false;
  if (outcome.deferral === "milestone-behind") return false;
  return true;
}

/**
 * The reason the target repository is shown (Issue #4183).
 *
 * `outcome.message` keeps its `(Issue #N)` citation for the worker log. This
 * comment is posted on the target repository, which autolinks a bare `#N` to
 * its own issue or pull request, so a VibeCoder citation is removed here.
 * The pull request's own number stays: that `#N` is the target's PR.
 */
function armingReasonForComment(message: string): string {
  const ownPr = new Set<string>();
  for (const match of message.matchAll(/\bPR #(\d+)\b/g)) {
    ownPr.add(match[1]!);
  }
  const withoutCitation = message.replace(/\s*\(Issue #\d+\)/g, "");
  return withoutCitation.replace(
    /#(\d+)\b/g,
    (full, digits: string) => ownPr.has(digits) ? full : digits,
  ).replace(/[ \t]{2,}/g, " ").trim();
}

/**
 * Build the comment body explaining why auto-merge was not armed at creation
 * (Issue #2457).
 *
 * The comment always says the Auto-Merge sweep retries, because it does: the
 * periodic sweep re-reads the PR every cycle and arms it the moment the
 * obstruction clears. A latched refusal names the latch's reset time instead,
 * because in-run retries are futile — every further `gh` call in the window
 * fails the same way. VibeCoder issue citations stay on `outcome.message`
 * for the log and are omitted from this comment (Issue #4183).
 */
export function buildArmingReasonComment(
  outcome: EnableAutoMergeResult,
): string {
  const retryLine = outcome.latched
    ? `The primary GitHub quota is exhausted, so no further auto-merge attempt ` +
      `was made in this run; the Auto-Merge sweep retries once the quota resets.`
    : `The Auto-Merge sweep retries.`;
  return [
    ARMING_REASON_MARKER,
    `Auto-merge was not armed on this PR: ${
      armingReasonForComment(outcome.message)
    }`,
    "",
    retryLine,
  ].join("\n");
}

/**
 * Marker on the comment explaining that a milestone summary PR was left
 * unarmed because its open-children or declared-dependency state could not
 * be read (Issues #2479, #3014).
 */
export const OPEN_CHILDREN_LOOKUP_MARKER =
  "<!-- vibe-open-children-lookup-failed -->";

/**
 * PRs already told their open-children count could not be read.
 *
 * Deliberately NOT cleared by `resetIterationCaches` the way
 * `postedBehindSyncReason` is: a lookup that stays broken is re-swept every
 * cycle, and the PR is owed one explanation, not one per cycle (Issue #2479).
 */
const postedOpenChildrenLookupReason = new Set<string>();

/** Drop the per-PR unreadable-count comment registry. Tests only. */
export function resetOpenChildrenLookupComments(): void {
  postedOpenChildrenLookupReason.clear();
}

/**
 * Tell a PR that its merge-block state could not be read, at most once per
 * failing stage.
 *
 * The key is recorded only after a successful post, so a post that failed is
 * retried on the next sweep rather than latched as "explained". `stage` names
 * which read actually failed — the open-children count or the declared
 * dependencies — and is part of the registry key so a later cycle's
 * different-stage failure on the same PR gets its own comment rather than
 * being latched out by an earlier stage's explanation (Issue #3024 review).
 *
 * @returns true when the PR carries the explanation, false when the post failed
 */
async function postOpenChildrenLookupReason(
  repo: string,
  prNumber: number,
  milestoneNumber: number,
  milestoneTitle: string,
  stage: "open-children" | "declared-dependencies",
  detail: string,
  commentFn: (repo: string, prNumber: number, body: string) => Promise<void>,
  log: (message: string) => void,
): Promise<boolean> {
  const key = `${repo}#${prNumber}:${stage}`;
  if (postedOpenChildrenLookupReason.has(key)) return true;
  // The title is attacker-writable and the detail is raw API text: redact any
  // secret the transport error carried, then neutralise marker-shaped content
  // so neither can forge a fleet marker in this body (Issues #1249, #2479).
  const safeTitle = scrubUntrustedText(milestoneTitle);
  // Posted into the target repo, which autolinks a bare `#N`: the milestone is
  // named by an inert code span and an explicit link, not `#<number>`.
  const codeTitle = safeTitle.replace(/`/g, "'");
  // The gate names the milestone as `milestone #N`, which autolinks in the target repo.
  const unlinkedDetail = detail.split(`milestone #${milestoneNumber}`).join(
    "this milestone",
  );
  const safeDetail = scrubUntrustedText(redactSecrets(unlinkedDetail));
  const subject = stage === "open-children"
    ? "the open-children count"
    : "the declared dependencies";
  const risk = stage === "open-children"
    ? "Merging a summary PR over unread children could close a milestone " +
      "that still has open work"
    : "Merging a summary PR over unread declared dependencies could land " +
      "it before a dependency it declares has actually merged";
  const body = [
    OPEN_CHILDREN_LOOKUP_MARKER,
    `Auto-merge is not armed: ${subject} for milestone ` +
    `\`${codeTitle}\` (https://github.com/${repo}/milestone/${milestoneNumber}) ` +
    `could not be read — ${safeDetail}`,
    "",
    // Provenance: the gate refusal this comment explains is Issue #3909.
    `${risk}, so the gate refuses. The Auto-Merge sweep ` +
    "retries every cycle and arms the PR once the failed read succeeds.",
  ].join("\n");
  try {
    await commentFn(repo, prNumber, body);
    postedOpenChildrenLookupReason.add(key);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAt(
      log,
      "warn",
      `could not post the unreadable ${subject} on ${repo}#${prNumber}: ${message}`,
    );
    return false;
  }
}

/** Result of enabling auto-merge. */
export interface EnableAutoMergeResult {
  /** Outcome of the attempt */
  result: AutoMergeResult;
  /** The merge was refused because an answer could not be read, not refused outright. */
  unreadable?: boolean;
  /** Human-readable message */
  message: string;
  /**
   * Why the outcome was held back, when the caller must treat it as a
   * deliberate hold rather than a merge error (Issue #1779).
   *
   * `milestone-behind` is now a log marker, not a hold: the base was behind
   * the default branch when the PR was armed (Issue #2460). An in-cycle sync
   * is offered first (Issue #2005) and a conflicting one posts its reason on
   * the PR, but the child is armed either way. The merge waits for the base's
   * required checks, and for a level branch only if the base requires that.
   *
   * `sync-base-unreadable` is the same kind of hold (Issues #1967, #3614): a
   * sync-shaped head whose base could not be read at all, or could not be
   * compared with the default branch, is neither armed nor escalated — it
   * is re-read next scan.
   *
   * `fix-base-unreadable` is the same hold for a `milestone-fix/**` head
   * whose base could not be read (Issue #3433): it may have been moved off
   * its milestone branch, so it is not armed until the base is read.
   *
   * `merge-queue-removed` (Issue #4424): the base is behind a merge queue and
   * the queue removed the PR at its current head (a failed group check or a
   * conflict). It is not armed and not merged. The CI-fix lane treats the
   * removal as a red check, and its push makes a new head, which re-enables
   * arming.
   *
   * `base-unreadable` (Issue #5693): the base branch could not be read, so
   * how it must be merged is unknown. The PR is neither armed nor merged and
   * is re-read next scan.
   */
  deferral?:
    | "milestone-behind"
    | "sync-base-unreadable"
    | "fix-base-unreadable"
    | "merge-queue-removed"
    | "base-unreadable";
  /**
   * The gate's reason when a `deferred` outcome comes from a gated direct
   * merge it blocked, so a caller can tell `behind_target` from a wait
   * (Issue #5693).
   */
  blocked?: MergeBlockedReason;
  /**
   * Whether a `deferred` outcome is the deliberate #4375/#1082 gated
   * direct-merge hold: an unprotected base has no required checks, or a base
   * whose required checks are not known to be strict (Issue #5693) cannot
   * safely take native `--auto`, so the worker held the PR instead of ever
   * calling `--auto`. That includes the holds after GitHub refuses such a
   * base's direct merge as policy-prohibited, or reports the PR blocked by
   * its policy. This is a chosen hold, not a refusal, so it needs no
   * arming-reason comment (Issue #2457).
   */
  directMergeDeferred?: boolean;
  /**
   * Whether the `gh pr merge --auto` refusal was the primary-quota latch
   * short-circuiting the call, rather than GitHub answering (Issue #2457).
   * A latched refusal is deliberately not retried in-run — every further
   * `gh` call in the window fails the same way, so the Auto-Merge sweep
   * retries after the reset the comment names.
   */
  latched?: boolean;
  /**
   * Whether a comment explaining this block is on the PR — set on both
   * `blocked_open_children` reasons (Issue #2479) and on
   * `blocked_pending_dependencies` (Issue #3014). `false` means the block was
   * announced nowhere but the log, so a caller that comments on unarmed PRs
   * must speak for it rather than assume the gate already did.
   */
  blockCommented?: boolean;
}

/**
 * Classify the output of a failed auto-merge attempt.
 *
 * @param output - The stderr/stdout from the gh command
 * @returns Classification of the failure
 */
export function classifyAutoMergeFailure(output: string): AutoMergeResult {
  const lower = output.toLowerCase();

  // "not allowed" / "not supported" without "not enabled" = branch not protected
  if (
    (lower.includes("not allowed") || lower.includes("not supported")) &&
    !lower.includes("is not enabled") &&
    !lower.includes("auto-merge is not enabled")
  ) {
    return AutoMergeResult.NotAllowed;
  }

  // Repository-level auto-merge not enabled — permanent, not an error
  if (
    lower.includes("is not enabled") ||
    lower.includes("auto-merge is not enabled")
  ) {
    return AutoMergeResult.NotEnabledOnRepo;
  }

  // Issue #1800: "GraphQL: Pull Request is still a draft (mergePullRequest)"
  // — the PR's author has not marked it ready. Not a failure to retry.
  if (lower.includes("still a draft") || lower.includes("is a draft")) {
    return AutoMergeResult.Draft;
  }

  // Transient errors worth retrying
  if (
    /http [5]\d{2}|timed? ?out|timeout|connection refused|rate limit|http 429|unexpected disconnect|broken pipe/i
      .test(output)
  ) {
    return AutoMergeResult.Failed;
  }

  return AutoMergeResult.Failed;
}

/**
 * Check whether an error looks transient (worth retrying).
 *
 * @param output - Error output from the gh command
 * @returns true if the error looks transient
 */
export function isTransientError(output: string): boolean {
  return /http [5]\d{2}|timed? ?out|timeout|connection refused|rate limit|http 429|unexpected disconnect|broken pipe/i
    .test(output);
}

/**
 * Base branch of a PR via `gh pr view`; empty string when unknown, with the
 * cause logged.
 */
async function fetchBaseRefName(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  log: LogSink,
): Promise<string> {
  let cause = "gh returned an empty base branch name";
  try {
    const base = (await ghCommandFn([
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
    if (base) return base;
  } catch (err) {
    cause = err instanceof Error ? err.message : String(err);
  }
  logAt(
    log,
    "warn",
    `Could not read the base branch of ${repo}#${prNumber}: ${
      redactSecrets(cause)
    }`,
  );
  return "";
}

/**
 * Whether the PR head lives in this repository, read as three states
 * (Issue #3596): `true`/`false` when GitHub answers, `null` when the read failed
 * or did not give a boolean. A milestone-fix head must not treat `null` as a
 * fork, so its caller fails closed on it.
 */
async function readHeadIsSameRepository(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<boolean | null> {
  try {
    const raw = (await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "isCrossRepository",
      "--jq",
      ".isCrossRepository",
    ])).trim();
    if (raw === "false") return true;
    if (raw === "true") return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether the PR's head branch lives in **this** repository (Issue #1249,
 * finding 10).
 *
 * Only a same-repository head is evidence about who created the branch —
 * pushing it needed write access here — so only it may select the
 * merge-commit deviation. An unreadable answer is `false`: the deviation is
 * refused rather than granted on a field that could not be read.
 */
async function fetchHeadIsSameRepository(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<boolean> {
  return (await readHeadIsSameRepository(repo, prNumber, ghCommandFn)) === true;
}

/**
 * Whether a branch enforces required status checks (Issue #4375), via the
 * effective-rules endpoint (covers rulesets and legacy protection). `null`
 * when the lookup fails — callers treat unknown as unprotected.
 */
export async function isBaseProtected(
  repo: string,
  baseRefName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<boolean | null> {
  try {
    const raw = await ghCommandFn([
      "api",
      `repos/${repo}/rules/branches/${encodeURIComponent(baseRefName)}`,
      "--jq",
      '[.[] | .type] | join(",")',
    ]);
    const types = raw.trim().split(",").filter((t) => t.length > 0);
    return types.includes("required_status_checks");
  } catch {
    return null;
  }
}

/** Per-process memo of successful (or refusal-inferred) base protection. */
const baseProtectionMemo = new Map<string, boolean>();

/** Per-process memo of successful base strictness reads (Issue #5693). */
const baseStrictnessMemo = new Map<string, boolean>();

/**
 * Bases whose protection was inferred from GitHub's policy refusal
 * (Issue #1763), not read from the rules endpoint. A refusal proves some
 * policy exists, not that it requires status checks (Issue #5693).
 */
const policyInferredBases = new Set<string>();

/**
 * Clear the base-protection, base-strictness and policy-inferred memos
 * (tests).
 */
export function _resetBaseProtectionMemo(): void {
  baseProtectionMemo.clear();
  baseStrictnessMemo.clear();
  policyInferredBases.clear();
}

/**
 * Read a base's protection through the memo. A failed read (`null`) is not
 * memoised, so the next call reads again (Issue #5693).
 *
 * Shared by the two callers that need the answer — the #2460 sync-reason
 * comment, which must state the arming outcome it is about to produce, and the
 * #4375 arming route itself. {@link enableAutoMerge} keeps the comment's answer
 * (`null` included) for the route, so the two cannot disagree within a call.
 */
async function resolveBaseProtection(
  repo: string,
  baseRefName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  isBaseProtectedFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: (args: string[]) => Promise<string>,
  ) => Promise<boolean | null>,
): Promise<boolean | null> {
  const memoKey = `${repo}#${baseRefName}`;
  const memoised = baseProtectionMemo.get(memoKey);
  if (memoised !== undefined) return memoised;
  const read = await (isBaseProtectedFn ?? isBaseProtected)(
    repo,
    baseRefName,
    ghCommandFn,
  );
  if (read !== null) baseProtectionMemo.set(memoKey, read);
  return read;
}

/**
 * Whether a base's required checks are strict, through the memo (Issue #5693).
 * A failed read is logged with its cause and answered `false`, the safe
 * direction (the gated direct merge), but never memoised: the refresh lane
 * re-reads the base, so a strict base remembered as not strict would leave a
 * behind PR unarmed and so refused a refresh.
 */
async function resolveBaseStrictness(
  repo: string,
  baseRefName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  isBaseStrictFn: EnableAutoMergeOptions["isBaseStrictFn"],
  log: LogSink,
): Promise<boolean> {
  const memoKey = `${repo}#${baseRefName}`;
  const memoised = baseStrictnessMemo.get(memoKey);
  if (memoised !== undefined) return memoised;
  try {
    const strict = isBaseStrictFn
      ? await isBaseStrictFn(repo, baseRefName, ghCommandFn)
      : (await readStrictBasePolicy(repo, baseRefName, ghCommandFn)).strict;
    baseStrictnessMemo.set(memoKey, strict);
    return strict;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAt(
      log,
      "warn",
      `Could not read whether required checks on '${baseRefName}' in ${repo} are strict (${
        redactSecrets(message)
      }); treating them as not strict for this attempt, so the PR takes the gated direct merge (Issue #5693)`,
    );
    return false;
  }
}

/**
 * Whether a base must take the gated direct merge rather than native `--auto`
 * (Issue #5693): with no merge queue and no strict required checks, `--auto`
 * can land a head behind the base. Both are asked whatever
 * {@link isBaseProtected} said, because that sees neither classic branch
 * protection nor a base whose only visible rule is a merge queue. A milestone
 * base with required checks stays on `--auto` (non-strict by design, Issue
 * #2623; validated at rollup); one without them is gated (Issue #4375).
 */
async function needsGatedMerge(
  repo: string,
  baseRefName: string,
  protectedBase: boolean | null,
  ghCommandFn: (args: string[]) => Promise<string>,
  options: Pick<
    EnableAutoMergeOptions,
    "isBaseMergeQueuedFn" | "isBaseStrictFn"
  >,
  log: LogSink,
): Promise<boolean> {
  if (isMilestoneBranch(baseRefName)) return protectedBase !== true;
  const queued = await resolveBaseMergeQueued(
    repo,
    baseRefName,
    ghCommandFn,
    options.isBaseMergeQueuedFn
      ? { isBaseMergeQueuedFn: options.isBaseMergeQueuedFn }
      : {},
  );
  if (queued === true) return false;
  return !await resolveBaseStrictness(
    repo,
    baseRefName,
    ghCommandFn,
    options.isBaseStrictFn,
    log,
  );
}

/** A login for comparison, `app/x` and `x[bot]` being the same App. */
const appLogin = (login: string) => normaliseLogin(normaliseGhAppLogin(login));

/**
 * Disarm an arming a fleet account made wherever {@link enableAutoMerge} would
 * take the gated direct merge (Issue #5693): an older worker armed it, or
 * GitHub retargeted the PR and carried the arming with it. A base not known
 * to be queued or strict is routed as it is there, so the arming comes
 * off: a later scan can re-arm, but a stale merge cannot be undone. Anyone
 * else's arming is left in place, as is one on a PR with no base name or whose
 * arming cannot be read. Never throws.
 *
 * @returns true only when the PR was disarmed.
 */
export async function disarmStaleArming(options: {
  repo: string;
  prNumber: number;
  baseRefName: string;
  fleetAuthors: readonly string[];
  ghCommandFn: (args: string[]) => Promise<string>;
  log: LogSink;
}): Promise<boolean> {
  const { repo, prNumber, baseRefName, ghCommandFn, log } = options;
  if (!baseRefName || isMilestoneBranch(baseRefName)) return false;
  try {
    const protection = await resolveBaseProtection(
      repo,
      baseRefName,
      ghCommandFn,
    );
    if (
      !await needsGatedMerge(
        repo,
        baseRefName,
        protection,
        ghCommandFn,
        {},
        log,
      )
    ) return false;

    const view = JSON.parse(
      await ghCommandFn([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "autoMergeRequest,baseRefName",
      ]),
    );
    if (!("autoMergeRequest" in view) || !("baseRefName" in view)) {
      throw new Error("the answer lacks autoMergeRequest or baseRefName");
    }
    if (!view.autoMergeRequest || view.baseRefName !== baseRefName) {
      return false;
    }
    const armedBy = String(view.autoMergeRequest.enabledBy?.login ?? "");
    const fleet = options.fleetAuthors.map(appLogin);
    if (!armedBy || !fleet.includes(appLogin(armedBy))) {
      logAt(
        log,
        "info",
        `Auto-merge on ${repo}#${prNumber} was armed by '${armedBy}', not a fleet account, so it is left armed (Issue #5693)`,
      );
      return false;
    }
    const disarmed = await disarmAutoMerge(
      repo,
      prNumber,
      ghCommandFn,
      (message) => logAt(log, "warn", redactSecrets(message)),
    );
    if (disarmed) {
      logAt(
        log,
        "info",
        `Disarmed auto-merge on ${repo}#${prNumber}: '${baseRefName}' needs the gated direct merge, or could not be shown not to (Issue #5693)`,
      );
    }
    return disarmed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAt(
      log,
      "warn",
      `Could not check the arming of ${repo}#${prNumber} (${
        redactSecrets(message)
      }); left as it is (Issue #5693)`,
    );
    return false;
  }
}

/**
 * Whether GitHub reports the PR `BLOCKED` by its base's policy, which is when
 * `gh` refuses a merge as policy-prohibited. A failed read is logged and
 * answered `false`: the direct merge's gate and GitHub's refusal then decide.
 */
async function isBlockedByBasePolicy(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
  log: LogSink,
): Promise<boolean> {
  try {
    const state = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "mergeStateStatus",
      "--jq",
      ".mergeStateStatus",
    ]);
    return state.trim() === "BLOCKED";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logAt(
      log,
      "warn",
      `Could not read mergeStateStatus of ${repo}#${prNumber} (${
        redactSecrets(message)
      }); attempting the gated direct merge (Issues #1763, #5693)`,
    );
    return false;
  }
}

/**
 * The merge-queue removal that holds arming on a queued base (Issue #4424),
 * or `null` when the PR may be armed.
 *
 * Only a queued base is read, so an unqueued base costs no extra call. A
 * removal holds the PR only when it applies to the head GitHub reports now
 * (see `queueRemovalAppliesToHead`). A read error is logged and arming
 * proceeds: a failed read must not hold a PR the queue never removed.
 */
async function mergeQueueRemovalHold(
  repo: string,
  prNumber: number,
  baseRefName: string,
  ghCommandFn: (args: string[]) => Promise<string>,
  log: (message: string) => void,
  isBaseMergeQueuedFn?: (
    repo: string,
    baseRefName: string,
    ghCommandFn: (args: string[]) => Promise<string>,
  ) => Promise<boolean | null>,
): Promise<QueueRemoval | null> {
  const queued = await resolveBaseMergeQueued(
    repo,
    baseRefName,
    ghCommandFn,
    isBaseMergeQueuedFn ? { isBaseMergeQueuedFn } : {},
  );
  if (queued !== true) return null;

  const read = await readQueueRemoval(repo, prNumber, ghCommandFn);
  if (!read.ok) {
    logAt(
      log,
      "warn",
      `Could not read the merge queue removal for ${repo}#${prNumber} on ` +
        `'${baseRefName}' — arming proceeds (Issue #4424): ${read.error.message}`,
    );
    return null;
  }
  return read.value;
}

/**
 * Recognise GitHub refusing a merge because a rule governs the base
 * (Issue #1763).
 *
 * `stSoftwareAU/GRQ-FX#58` is the shape: the effective-rules endpoint
 * returned `[]` for `Develop` and legacy protection was 404, so the base was
 * judged unprotected and the gated direct merge attempted — and GitHub
 * refused it with "the base branch policy prohibits the merge", the wording
 * of a rules refusal. An organisation-level ruleset needs `admin:org` to
 * list, so the fleet token cannot see every policy that binds a branch; the
 * refusal itself is the authority.
 *
 * @param message - Error message from the failed direct merge.
 * @returns True when the base is policy-protected whatever the rules
 *   endpoint showed.
 */
export function isBasePolicyRefusal(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("base branch policy prohibits the merge") ||
    lower.includes("repository rule violations") ||
    /\bgh013\b/.test(lower);
}

/**
 * Message logged once per base per process when GitHub enforced a policy the
 * rules endpoint did not show (Issue #1763). Exported so tests and log greps
 * share the wording.
 */
export function invisiblePolicyWarning(
  repo: string,
  baseRefName: string,
  refusal: string,
  held: boolean,
): string {
  const outcome = held
    ? "holding the PR, since its required checks are not known to be strict"
    : "arming GitHub auto-merge instead of retrying the direct merge";
  return `${repo} '${baseRefName}' is policy-protected but the ` +
    `effective-rules endpoint shows no rule the fleet token can read — ` +
    `an organisation ruleset (needs admin:org to list) or a repository ` +
    `setting; ${outcome} (Issue #1763): ${refusal}`;
}

/**
 * Enable auto squash merge on a PR (Issue #63, #430, #927).
 *
 * A milestone-fix PR whose head merges the default branch arms as a merge
 * commit, never a squash, and is not armed at all if its method cannot be read
 * (Issue #3596).
 *
 * Retries on transient failures (HTTP 5xx, network errors).
 *
 * @param options - Auto-merge options
 * @returns Result of the attempt
 */
/**
 * A waiting route is not a closed one (Issue #4175). The arming path is
 * about to land the child through the ordinary checks, so the pre-merge
 * gate must not treat that wait as a refusal. A closed milestone, or a
 * route that could not be read, is unchanged.
 */
async function allowWaitingMilestoneRoute(
  args: Parameters<typeof decideMilestoneBaseMerge>[0],
): ReturnType<typeof decideMilestoneBaseMerge> {
  const decision = await decideMilestoneBaseMerge(args);
  if (decision.decision === "defer" && decision.reason === "route-waiting") {
    return { decision: "allow", reason: "route-open" };
  }
  return decision;
}

/** Open the rollup once the child merge has landed. A deferral never calls this. */
async function rollupAfterChildLanded(
  repo: string,
  prNumber: number,
  milestoneBranch: string,
  plan: { defaultBranch: string; issueNumbers: readonly number[] },
  ghCommandFn: (args: string[]) => Promise<string>,
  log: (message: string) => void,
): Promise<EnableAutoMergeResult> {
  const rolled = await openRollupForLandedChild({
    repo,
    milestoneBranch,
    defaultBranch: plan.defaultBranch,
    childPrNumber: prNumber,
    issueNumbers: plan.issueNumbers,
    ghCommandFn,
    log,
  });
  if (rolled.action === "created") {
    return {
      result: AutoMergeResult.MergedDirectly,
      message:
        `PR #${prNumber} merged onto ${milestoneBranch} and a rollup was opened at ${rolled.prUrl} (Issue #4175)`,
    };
  }
  const reason = rolled.action === "land-failed" || rolled.action === "failed"
    ? rolled.reason
    : "the rollup was not opened after the child merged";
  return {
    result: AutoMergeResult.Failed,
    message: `PR #${prNumber} on ${milestoneBranch}: ${reason} (Issue #4175)`,
  };
}

/** True when GitHub has already merged the pull request. A failed read is not a merge. */
async function childMergeHasLanded(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<boolean> {
  try {
    const state = (await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "state",
      "--jq",
      ".state",
    ])).trim();
    return state === "MERGED";
  } catch {
    return false;
  }
}

export async function enableAutoMerge(
  options: EnableAutoMergeOptions,
): Promise<EnableAutoMergeResult> {
  const {
    repo,
    prNumber,
    maxRetries = 3,
    retryDelay = 5,
    skipAutoMerge = false,
  } = options;

  // Issue #3703: route the default runner through the shared `gh` chokepoint
  // so the PR merge is allowlist-checked and journalled.
  const ghCommandFn = options.ghCommandFn ??
    ((args: string[]): Promise<string> => runGhOrThrow(args));

  const commentFn = options.commentFn ??
    (async (r: string, pr: number, body: string): Promise<void> => {
      await ghCommandFn([
        "pr",
        "comment",
        String(pr),
        "--repo",
        r,
        "--body",
        body,
      ]);
    });

  if (skipAutoMerge) {
    return {
      result: AutoMergeResult.Skipped,
      message: `Auto-merge disabled for ${repo} (skip_auto_merge=true)`,
    };
  }

  // Issue #4291: PRs do not merge until they have a review approval and CI
  // is green, and GitHub enforces both, so nothing here withholds arming for
  // a review, a finding or a label. Only the routing holds below remain.

  // Issue #3909: the milestone summary PR is the irreversible step — merging
  // it deletes the milestone branch and GitHub auto-closes every PR based on
  // it. Re-read the milestone's open children here, immediately before the
  // merge, and refuse when any remain. Costs nothing for a non-milestone PR.
  const log = options.log ?? ((message: string) => console.warn(message));
  const gate = await decideSummaryPrMerge({
    repo,
    prNumber,
    headRefName: options.headRefName,
    ghCommandFn,
  });
  if (gate.decision === "block") {
    return await refuseMilestoneMerge(
      repo,
      prNumber,
      gate,
      ghCommandFn,
      commentFn,
      log,
      options.authorOptions,
    );
  }

  // Issue #4175: an open milestone whose rollup has merged gets a fresh rollup
  // from the milestone branch before the gate is asked, once that branch has
  // something new to carry, so a held child can be armed onto it. When it has
  // nothing new to carry, the child is merged by the ordinary path below —
  // gated direct merge on an unprotected base, auto-merge on a protected one —
  // and the rollup is opened only once that merge has landed. A milestone-fix
  // pull request is not moved onto the default branch (Issue #3433). A failed
  // restore is not armed and not held — the next scan reads it again.
  let landThroughGate:
    | { defaultBranch: string; issueNumbers: readonly number[] }
    | undefined;
  if (
    !options.decideMilestoneBaseFn && options.baseRefName &&
    isMilestoneBranch(options.baseRefName)
  ) {
    // A sync head is not the child whose work the rollup must carry. Landing
    // it here would open a route by merging the sync pull request.
    const landThisChild = options.headRefName === undefined ||
      !isMilestoneSyncBranch(options.headRefName);
    const restored = await restoreClosedMilestoneRoute({
      repo,
      milestoneBranch: options.baseRefName,
      ghCommandFn,
      log,
      ...(options.getDefaultBranchFn
        ? { getDefaultBranchFn: options.getDefaultBranchFn }
        : {}),
      ...(landThisChild ? { landChildPrNumber: prNumber } : {}),
    });
    if (restored.action === "failed") {
      return {
        result: AutoMergeResult.Deferred,
        message:
          `PR #${prNumber} left on ${options.baseRefName}: fresh rollup was not opened (${restored.reason}) — retrying next scan (Issue #4175)`,
      };
    }
    if (restored.action === "land-failed") {
      return {
        result: AutoMergeResult.Failed,
        message:
          `PR #${prNumber} on ${options.baseRefName}: ${restored.reason} (Issue #4175)`,
      };
    }
    if (
      restored.action === "created" && restored.landedChildPr === prNumber
    ) {
      return {
        result: AutoMergeResult.MergedDirectly,
        message:
          `PR #${prNumber} merged onto ${options.baseRefName} and a rollup was opened at ${restored.prUrl} (Issue #4175)`,
      };
    }
    if (restored.action === "merge-via-gate") {
      landThroughGate = {
        defaultBranch: restored.defaultBranch,
        issueNumbers: restored.issueNumbers,
      };
    } else if (restored.action === "waiting") {
      // A sync head, or any caller that did not ask to land the child.
      // Do not arm it onto a branch with no rollup.
      return {
        result: AutoMergeResult.Deferred,
        message:
          `PR #${prNumber} left on ${options.baseRefName}: ${restored.detail} — not armed (Issue #4175)`,
      };
    }
  }

  // Issue #4396: the mirror image — never merge INTO a milestone branch
  // whose route to the default branch has closed (rollup PR merged, or
  // milestone closed). Seven fixes were lost that way with their issues
  // reading COMPLETED. Refuse loud and hold the PR where it is: the fleet never
  // moves it to the default branch (Issue #3433). An open milestone is
  // armed onto its branch only once a rollup is open (Issue #4175).
  // Issue #1779: `requireSyncedBase` adds the second half — it reports a
  // milestone tip that is behind the default branch, which drives the
  // in-cycle sync below. Issue #2460: being behind no longer withholds
  // arming; withholding `--auto` only left the child unarmed. Fleet-written
  // milestone rulesets do not require a level branch, so such a child can land
  // behind once its checks pass. The compare is memoised per milestone, so the
  // N children of one milestone in a sweep cost one call, and a non-milestone
  // base costs none.
  let commentProtection:
    | { branch: string; value: boolean | null }
    | undefined;
  let routeGate = await (options.decideMilestoneBaseFn ??
    decideMilestoneBaseMerge)({
      repo,
      prNumber,
      baseRefName: options.baseRefName,
      // Issue #1779: lets the synced-base check exempt the milestone sync
      // PR — the one PR whose whole job is to clear "behind".
      ...(options.headRefName ? { headRefName: options.headRefName } : {}),
      ghCommandFn,
      // Issue #2460: kept `true` so a behind tip is still reported; the
      // report is now a sync trigger and a log marker, not a withhold.
      requireSyncedBase: true,
      ...(options.getDefaultBranchFn
        ? { getDefaultBranchFn: options.getDefaultBranchFn }
        : {}),
    });
  // Issue #477: an unreadable route is not a closed one. Leave the PR
  // untouched and look again next scan — a rate limit must never move a
  // healthy milestone child onto the review-gated default branch.
  //
  // Issue #2005: when the base is behind and the caller supplies a sync
  // hook, one in-cycle attempt runs first; a clean landing re-asks the gate.
  // A conflicting sync posts its reason on the PR and the child is armed
  // anyway (Issue #2460) — GitHub releases the merge when the base's ruleset
  // allows it (required checks; a level branch only if it requires one), and
  // the periodic sync levels the branch without any child being side-picked.
  if (
    routeGate.decision === "defer" &&
    routeGate.reason === "milestone-behind" &&
    options.syncBehindMilestone
  ) {
    let sync: {
      status: "level" | "synced" | "deferred";
      detail: string;
      unmeasured?: string;
    };
    // Issue #4243: when the sweep (a new unit of work) asks for it, no new sync
    // attempt starts once the run target has passed. The hook is not called;
    // the attempt is deferred as a non-landing sync, so the arming path below
    // runs unchanged and the PR is still armed.
    if (
      options.deferSyncPastRunTarget === true &&
      pastRunTarget((options.now ?? Date.now)())
    ) {
      log(
        `In-cycle milestone sync deferred for ${repo}#${prNumber}: the run ` +
          `target has passed; no new sync attempt starts, the periodic sync ` +
          `clears "behind" next cycle (Issue #4243)`,
      );
      sync = {
        status: "deferred",
        detail: "the run target has passed; deferred to the next cycle",
      };
    } else {
      try {
        sync = await options.syncBehindMilestone({
          milestoneBranch: routeGate.milestoneBranch,
          behindBy: routeGate.behindBy,
        });
      } catch (err) {
        const thrown = err instanceof Error ? err.message : String(err);
        logAt(
          log,
          "warn",
          `in-cycle milestone sync threw for ${repo}#${prNumber}: ${thrown}`,
        );
        sync = { status: "deferred", detail: thrown };
      }
    }
    if (sync.status === "level" || sync.status === "synced") {
      invalidateMilestoneBehindMemoForBranch(
        repo,
        routeGate.milestoneBranch,
      );
      routeGate = await (options.decideMilestoneBaseFn ??
        decideMilestoneBaseMerge)({
          repo,
          prNumber,
          baseRefName: options.baseRefName,
          ...(options.headRefName ? { headRefName: options.headRefName } : {}),
          ghCommandFn,
          requireSyncedBase: true,
          ...(options.getDefaultBranchFn
            ? { getDefaultBranchFn: options.getDefaultBranchFn }
            : {}),
        });
    } else {
      // The arming route below turns on whether the base enforces required
      // checks, so settle that first and tell the PR what actually happens.
      // The answer is kept for the arming route, `null` included: a failed
      // read is not memoised, and a second one could contradict the comment.
      const protectedBase = await resolveBaseProtection(
        repo,
        routeGate.milestoneBranch,
        ghCommandFn,
        options.isBaseProtectedFn,
      );
      commentProtection = {
        branch: routeGate.milestoneBranch,
        value: protectedBase,
      };
      await postBehindSyncReason(
        repo,
        prNumber,
        routeGate.milestoneBranch,
        sync.detail,
        protectedBase === true,
        commentFn,
        log,
        sync.unmeasured,
      );
    }
  }
  // Issue #2460: a behind base is recorded and carried onto the arming
  // outcome as `deferral`, then the arming loop runs as usual. It is not
  // logged here: the `log` seam is a warning sink, and arming a behind child
  // is now the expected path, not a degradation anyone must act on.
  let behindDeferral: "milestone-behind" | undefined;
  if (
    routeGate.decision === "defer" && routeGate.reason === "milestone-behind"
  ) {
    behindDeferral = "milestone-behind";
  } else if (
    routeGate.decision === "defer" && routeGate.reason === "route-waiting" &&
    !landThroughGate
  ) {
    return {
      result: AutoMergeResult.Deferred,
      message:
        `PR #${prNumber} left on ${routeGate.milestoneBranch}: ${routeGate.detail} — not armed, retried on the next scan (Issue #4175)`,
    };
  } else if (
    routeGate.decision === "defer" && routeGate.reason !== "route-waiting"
  ) {
    return {
      result: AutoMergeResult.Deferred,
      message:
        `PR #${prNumber} left on ${routeGate.milestoneBranch}: ${routeGate.detail} — retrying next scan (Issue #477)`,
    };
  }
  if (routeGate.decision === "block") {
    await abandonOrphanBoundPr({
      repo,
      prNumber,
      ...(options.headRefName ? { headRefName: options.headRefName } : {}),
      gate: routeGate,
      ghCommandFn,
      log,
      ...(options.authorOptions
        ? { authorOptions: options.authorOptions }
        : {}),
      ...(options.abandonFn ? { abandon: options.abandonFn } : {}),
    });
    return {
      result: AutoMergeResult.HeldRouteClosed,
      message:
        `PR #${prNumber} not merged into ${routeGate.milestoneBranch}: ${routeGate.detail} — not retargeted, auto-merge disarmed, closed and its issue redone (Issue #4304)`,
    };
  }

  const baseRefName = options.baseRefName ??
    (await fetchBaseRefName(repo, prNumber, ghCommandFn, log));

  // Issue #3433: a `milestone-fix/**` PR is raised into a milestone branch.
  // On any other base it has been moved (carrying the milestone's diff), so
  // it is never armed or merged there. A base that could not be read (an
  // empty `baseRefName`) might be such a move, so it is not armed either:
  // nothing is disarmed or merged, and the next pass reads it again.
  if (isMilestoneFixBranch(options.headRefName ?? "") && !baseRefName) {
    return {
      result: AutoMergeResult.Deferred,
      deferral: "fix-base-unreadable",
      message:
        `PR #${prNumber} has a milestone-fix head '${options.headRefName}' ` +
        `whose base could not be read — not armed, re-read next pass ` +
        `(Issue #3433)`,
    };
  }
  if (
    isMilestoneFixBranch(options.headRefName ?? "") && baseRefName &&
    !isMilestoneBranch(baseRefName)
  ) {
    await disarmAutoMerge(repo, prNumber, ghCommandFn, log);
    return {
      result: AutoMergeResult.HeldBaseRetargeted,
      message:
        `PR #${prNumber} has a milestone-fix head '${options.headRefName}' on base '${baseRefName}', not a milestone branch — not armed, not merged, auto-merge disarmed (Issue #3433)`,
    };
  }

  // Issue #3614: a sync head whose base could not be read (an empty
  // `baseRefName`, e.g. a failed `pr view`) might be the retargeted PR the
  // #1967 guard below closes, so it is not armed: nothing is disarmed,
  // closed or merged, and the next scan reads it again.
  if (isMilestoneSyncBranch(options.headRefName) && !baseRefName) {
    return {
      result: AutoMergeResult.Deferred,
      deferral: "sync-base-unreadable",
      message:
        `PR #${prNumber} has a milestone-sync head '${options.headRefName}' ` +
        `whose base could not be read — not armed, re-read next scan ` +
        `(Issue #3614)`,
    };
  }

  // Issue #5693: an unknown base cannot be routed, and a blind `--auto` could
  // merge at once or land a head behind it, so fail closed.
  if (!baseRefName) {
    return {
      result: AutoMergeResult.Deferred,
      deferral: "base-unreadable",
      message:
        `PR #${prNumber}: its base branch could not be read — neither armed ` +
        `nor merged, re-read next scan (Issue #5693)`,
    };
  }

  // Issue #1967: a milestone sync PR merges the default branch *into* a
  // milestone branch, so one whose base IS the default branch has had its
  // base deleted and been retargeted here by GitHub — approval and
  // auto-merge arming carried over, and a diff that reverts the milestone's
  // own work. VibeCoder#1957 reached `main` that way. This is the arming
  // chokepoint every path goes through, so the refusal sits here: closed,
  // never merged, with the reason posted on the PR.
  // A sync PR still on a `milestone/**` base is in exactly the state it was
  // raised in, so it needs no lookup at all — which is also what keeps the
  // healthy path free of an extra API call.
  if (
    isMilestoneSyncBranch(options.headRefName) &&
    !isMilestoneBranch(baseRefName)
  ) {
    const resolved = await (options.getDefaultBranchFn ??
      ((r: string) => getRepoDefaultBranch(r, ghCommandFn)))(repo);
    if (!resolved.ok) {
      // "I could not read it" is never actioned, and here it must not be
      // armed either: the one PR that must never merge into the default
      // branch is the one whose base could not be compared with it.
      return {
        result: AutoMergeResult.Deferred,
        deferral: "sync-base-unreadable",
        message:
          `PR #${prNumber} has a milestone-sync head '${options.headRefName}' ` +
          `on base '${baseRefName}', and ${repo}'s default branch could not ` +
          `be read (${resolved.error.message}) — not armed, re-read next ` +
          `scan (Issue #1967)`,
      };
    }
    if (
      isRetargetedSyncPr(
        {
          number: prNumber,
          headRefName: options.headRefName,
          baseRefName,
        },
        resolved.value,
      )
    ) {
      // A fork chooses its own branch names, so a sync-shaped head that is
      // not in this repository is a claim, not evidence (Issue #1249) — it
      // is somebody's own PR and is never closed. It is not armed either:
      // the read also returns false when it *failed*, and arming the one PR
      // that must never merge into the default branch because a `pr view`
      // blipped is the opposite of what this guard is for.
      if (!await fetchHeadIsSameRepository(repo, prNumber, ghCommandFn)) {
        log(
          forkSyncDowngradeWarning(repo, prNumber, options.headRefName ?? ""),
        );
        return {
          result: AutoMergeResult.Deferred,
          deferral: "sync-base-unreadable",
          message:
            `PR #${prNumber} has a milestone-sync head '${options.headRefName}' ` +
            `on the default branch '${resolved.value}', but its head could ` +
            `not be confirmed to live in ${repo} — neither closed nor armed ` +
            `(Issue #1967)`,
        };
      }
      const closed = await closeRetargetedSyncPr({
        repo,
        prNumber,
        headRefName: options.headRefName ?? "",
        defaultBranch: resolved.value,
        ghCommandFn,
        log,
      });
      return {
        result: closed
          ? AutoMergeResult.ClosedRetargetedSync
          : AutoMergeResult.Failed,
        message: closed
          ? `PR #${prNumber} closed, never merged: a milestone sync PR ` +
            `retargeted onto '${resolved.value}' (Issue #1967)`
          : `PR #${prNumber} is a milestone sync PR retargeted onto ` +
            `'${resolved.value}' and could NOT be closed — its auto-merge ` +
            `was disarmed but it is still open (Issue #1967)`,
      };
    }
  }

  // Issue #4424: a PR the merge queue removed at its current head is not
  // armed or merged on a queued base. The CI-fix lane is handed the removal
  // as a red check, and its push makes a new head, which re-enables arming.
  const removal = await mergeQueueRemovalHold(
    repo,
    prNumber,
    baseRefName,
    ghCommandFn,
    log,
    options.isBaseMergeQueuedFn,
  );
  if (removal !== null) {
    return {
      result: AutoMergeResult.Deferred,
      deferral: "merge-queue-removed",
      message:
        `PR #${prNumber} left on ${baseRefName}: removed from the merge queue at its current head (${removal.reason}, ${removal.removedAt}) — not armed. A new head, such as the CI-fix lane's push, re-enables arming (Issue #4424)`,
    };
  }

  // Issue #4375 (and #5693 for required checks that are not strict): on a base
  // with no required checks GitHub's `--auto` merges IMMEDIATELY, whatever CI
  // says — observed when milestone child PR #4363 merged 20 s after a
  // force-push with `validate` still running. Such a base gets the gated,
  // SHA-pinned direct merge instead: green, current, settled head, or deferred
  // until the next scan.
  const memoKey = `${repo}#${baseRefName}`;
  const protectedBase = commentProtection?.branch === baseRefName
    ? commentProtection.value
    : await resolveBaseProtection(
      repo,
      baseRefName,
      ghCommandFn,
      options.isBaseProtectedFn,
    );
  // Issue #5693: a base not known to be strict or queued takes the gated
  // merge, whose final recheck defers a behind head. Asked of an apparently
  // unprotected base too: its strict checks may be in classic protection.
  const gatedBase = await needsGatedMerge(
    repo,
    baseRefName,
    protectedBase,
    ghCommandFn,
    options,
    log,
  );
  const nonStrictBase = gatedBase && protectedBase === true;
  // Issues #1763 and #5693: protection inferred from a refusal.
  const inferredBase = policyInferredBases.has(memoKey);
  if (gatedBase) {
    const baseDescription = nonStrictBase
      ? `'${baseRefName}' (required checks not known to be strict, Issue #5693)`
      : `unprotected '${baseRefName}'`;
    const refusalHold = (refusal: string): EnableAutoMergeResult => ({
      result: AutoMergeResult.Deferred,
      directMergeDeferred: true,
      message:
        `PR #${prNumber} not armed on '${baseRefName}': GitHub refused the direct merge (${refusal}), and native auto-merge on a base whose required checks are not known to be strict can land a head behind the base, so it is held and re-read next scan (Issues #1763, #5693)`,
    });
    // Issue #2460: arming over a behind base relies on the base's required
    // checks holding the merge (a level branch only where the base requires
    // one). A base with no required checks — or one whose protection could
    // not be read, which is treated as unprotected throughout — has nothing
    // to hold it: `--auto` there merges immediately whatever CI says
    // (Issue #4375) and the gated direct merge only checks the head against
    // its own base, so either route would land the child on a stale tip, the
    // side-pick #1779 exists to prevent. Hold it for the next scan instead;
    // the periodic sync levels the branch, and `postBehindSyncReason` has
    // already told the PR it was held rather than armed.
    if (behindDeferral) {
      return {
        result: AutoMergeResult.Deferred,
        deferral: behindDeferral,
        message:
          `PR #${prNumber} held: base '${baseRefName}' is behind the default branch and enforces no required checks, so nothing would hold the merge until it is level (Issue #2460)`,
      };
    }

    // Issues #1763 and #5693: do not repeat a direct merge GitHub would
    // refuse again.
    if (
      nonStrictBase && inferredBase &&
      await isBlockedByBasePolicy(repo, prNumber, ghCommandFn, log)
    ) {
      return {
        result: AutoMergeResult.Deferred,
        directMergeDeferred: true,
        message:
          `PR #${prNumber} held on '${baseRefName}': GitHub reports it blocked by the base's policy, so no direct merge is attempted and it is re-read next scan (Issues #1763, #5693)`,
      };
    }

    // Issue #1082: on a base with no required checks the default-branch
    // guard has no alternative path to offer, so hand the gated merge the
    // fleet logins and let a genuine outside approval stand in for the
    // branch protection that is not there. Where the required checks were
    // read from GitHub and are not strict, `baseEnforcesRequiredChecks` tells
    // the gate GitHub enforces them, so no approval is required; the direct
    // merge still holds on a reviewer's request for changes (Issue #5693).
    // An inferred base never gets it: a refusal does not prove checks.
    const merge = await (options.directMergeFn ?? directMergePr)(
      repo,
      prNumber,
      ghCommandFn,
      undefined,
      {
        ...(options.fleetAuthors && options.fleetAuthors.length > 0
          ? {
            approvedDefaultBranch: { fleetAuthors: options.fleetAuthors },
          }
          : {}),
        ...(landThroughGate
          ? { decideMilestoneBaseFn: allowWaitingMilestoneRoute }
          : {}),
        ...(nonStrictBase && !inferredBase
          ? { baseEnforcesRequiredChecks: true }
          : {}),
        ...(options.mergeMethod ? { mergeMethod: options.mergeMethod } : {}),
      },
    );
    if (!merge.ok) {
      if (!isBasePolicyRefusal(merge.error.message)) {
        return {
          result: AutoMergeResult.Failed,
          ...(merge.error instanceof MergeStateUnreadableError
            ? { unreadable: true }
            : {}),
          message:
            `Gated direct merge of PR #${prNumber} onto ${baseDescription} failed: ${merge.error.message}`,
        };
      }
      // Issue #5693: already known protected, so hold rather than arm.
      if (nonStrictBase) return refusalHold(merge.error.message);
      // Issue #1763: GitHub's own refusal outranks the rules endpoint. A
      // base it calls policy-prohibited IS protected — by a rule the
      // token cannot list — so record that for the process and say so once.
      // It then routes as any protected base does (Issue #5693): arm
      // GitHub auto-merge only where that cannot land a behind head.
      baseProtectionMemo.set(memoKey, true);
      policyInferredBases.add(memoKey);
      const held = await needsGatedMerge(
        repo,
        baseRefName,
        true,
        ghCommandFn,
        options,
        log,
      );
      log(
        invisiblePolicyWarning(repo, baseRefName, merge.error.message, held),
      );
      if (held) return refusalHold(merge.error.message);
    } else if (merge.value.merged) {
      if (landThroughGate) {
        return await rollupAfterChildLanded(
          repo,
          prNumber,
          baseRefName,
          landThroughGate,
          ghCommandFn,
          log,
        );
      }
      return {
        result: AutoMergeResult.MergedDirectly,
        message:
          `PR #${prNumber} merged directly onto ${baseDescription} after the pre-merge gate (Issue #4375)`,
      };
    } else if (merge.value.blocked === "default_branch_unapproved") {
      return {
        result: AutoMergeResult.Deferred,
        directMergeDeferred: true,
        blocked: merge.value.blocked,
        message:
          `PR #${prNumber} held on default branch '${baseRefName}': no approving review from outside the fleet on its current head commit, and the base has no required checks the worker can read to enforce one (Issue #1082, #5693)`,
      };
    } else if (merge.value.blocked === "changes_requested") {
      return {
        result: AutoMergeResult.Deferred,
        directMergeDeferred: true,
        blocked: merge.value.blocked,
        message:
          `PR #${prNumber} held on '${baseRefName}': a reviewer's latest review requests changes, so no approval authorises the worker's merge; it is re-read next scan and stays held until that reviewer approves or the review is dismissed (Issue #5693)`,
      };
    } else if (merge.value.blocked === "merge_queue") {
      // Issue #4424: the base is behind a merge queue, which lands its PRs.
      // The direct merge refuses to bypass it, so the PR is left for it.
      return {
        result: AutoMergeResult.Deferred,
        directMergeDeferred: true,
        blocked: merge.value.blocked,
        message:
          `PR #${prNumber} left for the merge queue on '${baseRefName}': the base's merge queue lands its PRs, and the worker's direct merge never bypasses it (Issue #4424)`,
      };
    } else {
      return {
        result: AutoMergeResult.Deferred,
        directMergeDeferred: true,
        blocked: merge.value.blocked,
        message: `PR #${prNumber} not merged onto ${baseDescription}: ${
          merge.value.blocked ?? "gate deferred"
        } (Issue #4375)`,
      };
    }
  }

  // A milestone sync must land as a merge commit, not a squash (Issue #1048):
  // squashed, the default branch never becomes an ancestor of the milestone
  // branch and its deletions return as conflicts. A milestone-fix head that
  // merges the default branch must land as a merge commit too (Issue #3596).
  // Everything else squashes.
  //
  // The deviation also needs the head to live in this repository, which is
  // only asked when the name looks like a sync — one extra read on the rare
  // path, none on the ordinary one (Issue #1249, finding 10). A sync-shaped
  // head that fails that check is downgraded *loudly*: a quietly squashed
  // sync is the defect #1048 exists to prevent.
  const syncShaped = isMilestoneSyncBranch(options.headRefName);
  // A milestone-fix PR whose head merges the default branch follows the same
  // rule (Issue #3596): its method is read from the head's ancestry, and a
  // repository that refuses merge commits fails the arming rather than
  // squashing. A fork fix head keeps the squash default, with no compare calls.
  // The Issue #3433 guards above have already returned for a fix head on any
  // other base, so only a milestone base reaches here.
  const fixShaped = isMilestoneFixBranch(options.headRefName ?? "");
  // One read serves both: a fix head whose answer is unreadable is not armed
  // (Issue #3596), so it never reaches the squash default as a fork would.
  const sameRepoRead: boolean | null = syncShaped || fixShaped
    ? await readHeadIsSameRepository(repo, prNumber, ghCommandFn)
    : false;
  if (fixShaped && sameRepoRead === null) {
    return {
      result: AutoMergeResult.Failed,
      message:
        `Auto-merge not armed on milestone fix PR #${prNumber}: whether its head lives in ${repo} could not be read — not armed rather than risk squashing a default-branch merge; re-read next scan (Issue #3596)`,
    };
  }
  const headIsSameRepository = sameRepoRead === true;
  if (syncShaped && !headIsSameRepository) {
    log(
      forkSyncDowngradeWarning(repo, prNumber, options.headRefName ?? ""),
    );
  }
  let mergeMethod: NonNullable<EnableAutoMergeOptions["mergeMethod"]> =
    !syncShaped && !fixShaped && options.mergeMethod
      ? options.mergeMethod
      : mergeMethodFlagForHead(options.headRefName, headIsSameRepository);
  let fixNeedsMergeCommit = false;
  if (fixShaped && headIsSameRepository) {
    const method = await milestoneFixMergeMethod(
      repo,
      baseRefName,
      options.headRefName ?? "",
      ghCommandFn,
    );
    if (!method.ok) {
      return {
        result: AutoMergeResult.Failed,
        message:
          `Auto-merge not armed on milestone fix PR #${prNumber}: ${method.error.message} — not armed rather than risk squashing a default-branch merge; re-read next scan (Issue #3596)`,
      };
    }
    mergeMethod = method.value;
    fixNeedsMergeCommit = method.value === "--merge";
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await ghCommandFn([
        "pr",
        "merge",
        String(prNumber),
        "--repo",
        repo,
        "--auto",
        mergeMethod,
      ]);
      if (
        landThroughGate &&
        await childMergeHasLanded(repo, prNumber, ghCommandFn)
      ) {
        return await rollupAfterChildLanded(
          repo,
          prNumber,
          baseRefName,
          landThroughGate,
          ghCommandFn,
          log,
        );
      }
      return {
        result: AutoMergeResult.Enabled,
        // Issue #2460: kept for logging — the base was behind when armed.
        ...(behindDeferral ? { deferral: behindDeferral } : {}),
        message: `Auto ${
          mergeMethod === "--merge" ? "merge-commit" : mergeMethod.slice(2)
        } merge enabled on PR #${prNumber}`,
      };
    } catch (error: unknown) {
      const errorMsg = error instanceof Error ? error.message : String(error);

      // Issue #2457: a refusal that is really the primary-quota latch must
      // never be retried in-run — every further `gh` call in the window is
      // refused the same way before it even spawns. Surface it as a latched
      // failure so the caller names the reset and leaves the sweep to retry.
      if (errorMsg.includes(PRIMARY_QUOTA_SKIP_PREFIX)) {
        return {
          result: AutoMergeResult.Failed,
          latched: true,
          message:
            `Could not enable auto-merge on PR #${prNumber}: ${errorMsg}`,
        };
      }

      // A repository that forbids merge commits cannot take the sync as one
      // (Issue #1048). Downgrade to the squash it can take — loudly, naming
      // the setting — rather than leaving the branch to drift unsynced. The
      // check-resurrected-files gate is what catches the consequence.
      if (
        (syncShaped || fixShaped) && mergeMethod === "--merge" &&
        isMergeCommitNotAllowed(errorMsg)
      ) {
        // A milestone fix is refused, never squashed (Issue #3596).
        if (fixNeedsMergeCommit) {
          const refusal = milestoneFixMergeCommitRefusal(
            repo,
            prNumber,
            errorMsg,
          );
          logAt(log, "warn", `${refusal}`);
          return {
            result: AutoMergeResult.Failed,
            message: `Auto-merge not armed on PR #${prNumber}: ${refusal}`,
          };
        }
        log(squashedSyncWarning(repo, options.headRefName ?? "", errorMsg));
        mergeMethod = "--squash";
        continue;
      }

      const classification = classifyAutoMergeFailure(errorMsg);

      if (classification === AutoMergeResult.Draft) {
        return {
          result: AutoMergeResult.Draft,
          message:
            `Auto-merge not armed on PR #${prNumber}: it is a draft — GitHub ` +
            `arms nothing until it is marked ready for review (Issue #1800)`,
        };
      }

      if (classification === AutoMergeResult.NotAllowed) {
        return {
          result: AutoMergeResult.NotAllowed,
          message:
            `Auto-merge not allowed for PR #${prNumber} — target branch likely not protected (Issue #927)`,
        };
      }

      if (classification === AutoMergeResult.NotEnabledOnRepo) {
        // Issue #4304: a repository with auto-merge switched off is merged by
        // the worker itself, through the same gated, SHA-pinned direct merge
        // an unprotected base takes — once the PR is approved and green. It
        // is never handed to a human to "merge manually"; a gate that defers
        // is retried on the next scan.
        const merge = await (options.directMergeFn ?? directMergePr)(
          repo,
          prNumber,
          ghCommandFn,
          undefined,
          {
            ...(options.fleetAuthors && options.fleetAuthors.length > 0
              ? {
                approvedDefaultBranch: { fleetAuthors: options.fleetAuthors },
              }
              : {}),
            ...(options.mergeMethod
              ? { mergeMethod: options.mergeMethod }
              : {}),
          },
        );
        if (merge.ok && merge.value.merged) {
          return {
            result: AutoMergeResult.MergedDirectly,
            message:
              `PR #${prNumber} merged directly: auto-merge is not enabled on ${repo}, so the gated direct merge landed it (Issue #4304)`,
          };
        }
        // Issue #4424: a queued base is landed by its merge queue, which the
        // direct merge never bypasses, so the PR is left for the queue.
        if (merge.ok && merge.value.blocked === "merge_queue") {
          return {
            result: AutoMergeResult.NotEnabledOnRepo,
            blocked: merge.value.blocked,
            message:
              `Auto-merge is not enabled on ${repo} — PR #${prNumber} is on a base whose merge queue lands its PRs, and the worker's direct merge never bypasses it, so it is left for the merge queue (Issue #4424)`,
          };
        }
        return {
          result: AutoMergeResult.NotEnabledOnRepo,
          ...(merge.ok && merge.value.blocked
            ? { blocked: merge.value.blocked }
            : {}),
          ...(!merge.ok && merge.error instanceof MergeStateUnreadableError
            ? { unreadable: true }
            : {}),
          message:
            `Auto-merge is not enabled on ${repo} — PR #${prNumber} takes the gated direct merge, which did not merge it yet (${
              merge.ok
                ? merge.value.blocked ?? "gate deferred"
                : merge.error.message
            }); retried next scan (Issue #4304)`,
        };
      }

      // Transient error — retry if attempts remain
      if (isTransientError(errorMsg) && attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay * 1000));
        continue;
      }

      return {
        result: AutoMergeResult.Failed,
        message: `Could not enable auto-merge on PR #${prNumber} (attempt ${
          attempt + 1
        }/${maxRetries + 1}): ${errorMsg}`,
      };
    }
  }

  return {
    result: AutoMergeResult.Failed,
    message: `Could not enable auto-merge on PR #${prNumber} after ${
      maxRetries + 1
    } attempts`,
  };
}

/**
 * Refuse an auto-merge the milestone open-children gate, or the
 * declared-dependency hold, blocked (Issues #3909, #3014).
 *
 * Always loud: the warning names the milestone, the summary PR and either the
 * blocking children, the pending dependencies, or the lookup that failed. Every
 * block reason also explains itself on the PR exactly once — the open-children
 * gate and the pending-dependencies hold de-duplicate against their own
 * markers, the unreadable-state comment against its per-PR registry — so a
 * repeating scan cycle explains itself once and then stays quiet (Issue
 * #2479). `blockCommented` reports whether that explanation is actually on the
 * PR, so a caller that comments on unarmed PRs can speak for the block rather
 * than assume the gate already did. The PR is never closed — a human may still
 * choose to merge it by hand.
 */
async function refuseMilestoneMerge(
  repo: string,
  prNumber: number,
  gate: Extract<SummaryPrMergeDecision, { decision: "block" }>,
  ghCommandFn: (args: string[]) => Promise<string>,
  commentFn: (
    repo: string,
    prNumber: number,
    body: string,
  ) => Promise<void>,
  log: (message: string) => void,
  authorOptions?: AlertDedupAuthorOptions,
): Promise<EnableAutoMergeResult> {
  if (gate.reason === "lookup-failed") {
    const subject = gate.stage === "open-children"
      ? "open-children count"
      : "declared dependencies";
    const message =
      `refusing to auto-merge milestone summary PR ${repo}#${prNumber} ` +
      `for milestone #${gate.milestoneNumber} '${gate.milestoneTitle}' — its ` +
      `${subject} could not be read: ${gate.message} (Issue #3909)`;
    log(message);
    const blockCommented = await postOpenChildrenLookupReason(
      repo,
      prNumber,
      gate.milestoneNumber,
      gate.milestoneTitle,
      gate.stage,
      gate.message,
      commentFn,
      log,
    );
    return {
      result: AutoMergeResult.BlockedOpenChildren,
      message,
      blockCommented,
    };
  }

  if (gate.reason === "pending-dependencies") {
    const warning = renderPendingDependenciesWarning(
      repo,
      prNumber,
      gate.milestoneNumber,
      gate.milestoneTitle,
      gate.dependencies,
    );
    // Issue #4063: not logged here — the outcome message carries the line,
    // which `logAutoMergeOutcome` writes once at INFO.
    const outcome = await postPendingDependenciesBlockComment({
      repo,
      prNumber,
      milestoneTitle: gate.milestoneTitle,
      dependencies: gate.dependencies,
      ghCommandFn,
      log,
      ...(authorOptions ? { authorOptions } : {}),
    });
    return {
      result: AutoMergeResult.BlockedPendingDependencies,
      message: warning,
      blockCommented: outcome !== "unconfirmed",
    };
  }

  const warning = renderBlockWarning(
    repo,
    prNumber,
    gate.milestoneNumber,
    gate.milestoneTitle,
    gate.children,
  );
  // Issue #4063: not logged here — the outcome message carries the line,
  // which `logAutoMergeOutcome` writes once at INFO.
  const outcome = await postOpenChildrenBlockComment({
    repo,
    prNumber,
    milestoneTitle: gate.milestoneTitle,
    children: gate.children,
    ghCommandFn,
    log,
    ...(authorOptions ? { authorOptions } : {}),
  });
  return {
    result: AutoMergeResult.BlockedOpenChildren,
    message: warning,
    blockCommented: outcome !== "unconfirmed",
  };
}

/**
 * Finalise a PR by enabling auto-merge, with direct-merge fallback (Issue #480, #927).
 *
 * @param options - Auto-merge options
 * @param directMergeFn - Function to attempt direct merge as fallback
 * @returns Result with success status and message
 */
export async function finalisePr(
  options: EnableAutoMergeOptions,
  directMergeFn?: (repo: string, prNumber: number) => Promise<void>,
): Promise<Result<EnableAutoMergeResult, Error>> {
  const result = await enableAutoMerge(options);

  if (result.result === AutoMergeResult.NotAllowed && directMergeFn) {
    try {
      await directMergeFn(options.repo, options.prNumber);
      return {
        ok: true,
        value: {
          result: AutoMergeResult.MergedDirectly,
          message: `Direct merge attempted for PR #${options.prNumber}`,
        },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: true,
        value: {
          result: AutoMergeResult.Failed,
          message: `Auto-merge not available, direct merge also failed: ${msg}`,
        },
      };
    }
  }

  return { ok: true, value: result };
}
