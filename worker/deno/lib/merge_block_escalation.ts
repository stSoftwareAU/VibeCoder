/**
 * Loud handling of a worker fix PR that will not land (Issue #3584).
 *
 * The auto-fix loop is only hands-off if a green fix PR actually merges.
 * Before this module the worker's merge path swallowed every failure —
 * `catch { /* non-fatal *\/ }` — so a fix PR blocked by a protection rule,
 * a conflict or a stale base sat open in silence, which is precisely the
 * failure mode the epic exists to eliminate.
 *
 * This module turns a merge attempt's outcome into exactly one of four
 * dispositions, so the behaviour is deterministic rather than incidental:
 *
 * - `landed`        — merged, or native auto-merge is armed. Nothing to do.
 * - `await_checks`  — CI is pending or red. The PR is *not* green, so the
 *                     merge gate correctly refused; the CI-fix loop owns
 *                     it (and its own 3-attempt cap escalates — #3582).
 * - `update_branch` — the branch is behind its base, so its green CI no
 *                     longer reflects the merged state. Update the branch
 *                     and let the checks re-run rather than merging stale
 *                     or giving up.
 * - `retry`         — the PR is green but will not merge, or nothing has
 *                     verified its head. Ask GitHub to update the branch
 *                     (fresh checks against the current base; a conflict
 *                     surfaces for the merge-conflict ladder), log a warning
 *                     and try again next cycle. Never a `needs-human` label
 *                     or a "merge it manually" comment (Issue #4304): every
 *                     PR merges once it is approved and green, and the
 *                     worker keeps working it until it does.
 *
 * Only the worker's own PRs reach here: the auto-merge scan lists PRs by
 * the worker's login, so human-authored PRs are untouched.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import type { Logger, Result } from "../types.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  DeliveredFixRefreshHeld,
  requestDeliveredFixCheckedRefresh,
} from "./delivered_fix_refresh.ts";

/** Injectable gh command runner. */
type GhFn = (args: string[]) => Promise<string>;

/** What happened when the worker tried to land a PR. */
export type MergeAttemptOutcome =
  /**
   * Merged, or native auto-merge armed — the PR will land unattended.
   * `merged` is true only when the PR merged in this attempt (Issue #2502):
   * that is the moment its linked issue is closed, because GitHub honours
   * `Closes #N` on the default branch alone and a milestone-branch merge
   * closes nothing by itself.
   */
  | { kind: "landed"; merged?: boolean }
  /** Required checks have not finished. */
  | { kind: "checks_pending" }
  /** At least one required check failed. */
  | { kind: "checks_failed" }
  /** The branch is behind its base, so its CI result is stale. */
  | { kind: "behind_target" }
  /** The head commit has no checks at all, so nothing verified it (#3705). */
  | { kind: "no_checks" }
  /**
   * The PR head advanced between the check read and the SHA-pinned merge, so
   * GitHub refused the merge (#3946). A benign race, not a fault.
   */
  | { kind: "head_moved" }
  /**
   * The head commit was pushed moments ago and its checks may not exist yet
   * (Issue #4375). Deferred until it settles — a benign wait, not a fault.
   */
  | { kind: "head_too_recent" }
  /**
   * The PR's base is a milestone branch whose route to the default branch
   * has closed (Issue #4396). The auto-merge path retargets the PR at the
   * default branch and comments; a deferral until the next scan, not a
   * fault.
   */
  | { kind: "milestone_rollup_merged" }
  /**
   * The milestone's route to the default branch, or the PR's base, could not
   * be *read* (Issue #477) — a rate limit, a network blip. Nothing is known, so
   * nothing is done: the PR is left exactly as it is and re-read next
   * scan. Never a fault, and never grounds to escalate: escalating here
   * would hand a healthy PR to a human because GitHub was busy.
   */
  | { kind: "milestone_route_unreadable" }
  /**
   * The PR's base is a milestone branch that is behind the default branch
   * (Issue #1779). A deliberate hold, not a fault: the every-cycle
   * milestone sync brings the branch level and the next scan merges. No
   * comment and no label — escalating here would hand a healthy child to a
   * human for waiting on a sync that is already scheduled.
   */
  | { kind: "milestone_base_behind" }
  /**
   * The PR targets a default branch on which the worker can read no required
   * checks (unprotected, or protection only inferred from a policy refusal)
   * and carries no approving review from outside the fleet (Issue #1082). A
   * deliberate hold, not a fault: the review may still arrive, and escalating
   * would hand a healthy PR to a human for doing exactly what the guard asked.
   */
  | { kind: "default_branch_unapproved" }
  /**
   * A reviewer's latest review on the PR requests changes (Issue #5693). A
   * deliberate hold, not a fault: the review flow answers it, and escalating
   * would hand a healthy PR to a human.
   */
  | { kind: "changes_requested" }
  /**
   * The PR's default-branch base requires a merge queue (Issue #4424). The
   * queue, not the worker, lands the PR, so the direct merge is withheld — a
   * deliberate hold, not a fault, and nothing to escalate.
   */
  | { kind: "merge_queue" }
  /**
   * A milestone summary PR whose milestone still has open children (#3909).
   * Deliberately deferred, not a fault — the gate has already explained
   * itself on the PR, and the merge is retried once the children close.
   */
  | { kind: "milestone_children_open" }
  /**
   * A milestone summary PR whose members declare a dependency that has not
   * merged yet (Issue #3014). Deliberately deferred, not a fault — the gate
   * has already explained itself on the PR, and the merge is retried once
   * the dependency lands.
   */
  | { kind: "milestone_dependencies_pending" }
  /**
   * A milestone sync PR GitHub retargeted onto the default branch, which the
   * arming chokepoint closed rather than merged (Issue #1967). The PR no
   * longer exists as an open PR, so there is nothing to wait for and nothing
   * to escalate.
   */
  | { kind: "sync_pr_retired" }
  /** The PR is green but the merge itself was refused. */
  | { kind: "merge_error"; message: string };

/** The action the worker takes for a merge outcome. */
export type MergeDisposition =
  | "landed"
  | "await_checks"
  | "update_branch"
  | "retry";

/** What {@link handleMergeAttempt} actually did. */
export interface MergeAttemptHandling {
  /** The disposition the outcome was classified as. */
  disposition: MergeDisposition;
  /** True when a branch update was successfully requested. */
  branchUpdateRequested: boolean;
}

/** Options for {@link handleMergeAttempt}. */
export interface HandleMergeAttemptOptions {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Outcome of the merge attempt. */
  outcome: MergeAttemptOutcome;
  /** Logger for diagnostic output. */
  logger: Logger;
  /** gh command runner used for the update-branch call. */
  ghFn: GhFn;
  /** Directory for cumulative base-refresh counters in standalone callers. */
  counterDir?: string;
  /** Injectable branch updater (defaults to {@link requestBranchUpdate}). */
  updateBranchFn?: (repo: string, prNumber: number) => Promise<Result<void>>;
}

/** Repo must be exactly `owner/repo` before it reaches an API path. */
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/**
 * Classify a merge outcome into the action the worker should take.
 *
 * Pure — no side effects — so the policy is testable on its own.
 *
 * @param outcome - Outcome of the merge attempt
 * @returns The disposition for that outcome
 */
export function classifyMergeAttempt(
  outcome: MergeAttemptOutcome,
): MergeDisposition {
  switch (outcome.kind) {
    case "landed":
      return "landed";
    case "checks_pending":
    case "checks_failed":
      // Not green — the merge gate is doing its job. The CI-fix loop owns
      // a red check, and it escalates on its own attempt cap (#3582).
      return "await_checks";
    case "milestone_children_open":
      // The milestone is genuinely unfinished (#3909). Wait for the children
      // rather than escalating a PR that is behaving correctly.
      return "await_checks";
    case "milestone_dependencies_pending":
      // A declared dependency has not merged yet (#3014). Wait for it
      // rather than escalating a PR that is behaving correctly.
      return "await_checks";
    case "head_moved":
      // New commits landed on the head, so fresh checks are on their way.
      // Wait for them rather than escalating a PR that is simply moving
      // (Issue #3946).
      return "await_checks";
    case "head_too_recent":
      // The head was pushed moments ago; its check suites are still being
      // created (Issue #4375). Wait for the next scan.
      return "await_checks";
    case "milestone_rollup_merged":
      // The base's route to the default branch has closed; the auto-merge
      // path retargets the PR and explains itself (Issue #4396). The next
      // scan merges it onto the default branch.
      return "await_checks";
    case "milestone_route_unreadable":
      // The route or base could not be read (Issues #477, #5693). Wait; a
      // transient GitHub failure must not escalate a healthy PR.
      return "await_checks";
    case "milestone_base_behind":
      // The milestone branch is behind the default branch (Issue #1779).
      // The sync clears it every cycle; waiting is the whole design.
      return "await_checks";
    case "sync_pr_retired":
      // The PR was closed by the arming chokepoint (Issue #1967). Nothing
      // further to do, and nothing a human needs to see.
      return "await_checks";
    case "default_branch_unapproved":
      // The guard is holding the PR for a review (Issue #1082). The
      // blocking-PR stall watchdog reports the repo if the hold lasts.
      return "await_checks";
    case "changes_requested":
      // A reviewer's request for changes is outstanding (Issue #5693); the
      // review flow answers it and the next scan re-reads it.
      return "await_checks";
    case "merge_queue":
      // The base's merge queue lands the PR (Issue #4424). Nothing for the
      // worker to do, and nothing a human needs to see.
      return "await_checks";
    case "behind_target":
      return "update_branch";
    case "no_checks":
      // Nothing verified this head, so it is never merged as it stands
      // (Issue #3705). A branch update gives the checks a fresh head to run
      // on, and the next cycle tries again (Issue #4304).
      return "retry";
    case "merge_error":
      // Green but refused. Retried every cycle, never handed to a human
      // (Issue #4304).
      return "retry";
  }
}

/**
 * Ask GitHub to merge the base branch into the PR branch.
 *
 * Uses the `update-branch` REST endpoint, so the checks re-run against the
 * merged state — the worker never merges a stale green result, and never
 * silently gives up on a PR that is only behind.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - PR number
 * @param ghFn - gh command runner
 * @returns Result — an error when the update was refused
 */
export async function requestBranchUpdate(
  repo: string,
  prNumber: number,
  ghFn: GhFn,
  expectedHeadSha?: string,
): Promise<Result<void>> {
  if (!REPO_PATTERN.test(repo)) {
    return {
      ok: false,
      error: new Error(`Invalid repo for branch update: ${repo}`),
    };
  }
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return {
      ok: false,
      error: new Error(`Invalid PR number for branch update: ${prNumber}`),
    };
  }
  if (
    expectedHeadSha !== undefined && !/^[a-f0-9]{40}$/i.test(expectedHeadSha)
  ) {
    return {
      ok: false,
      error: new Error("Invalid expected head SHA for branch update"),
    };
  }

  try {
    await ghFn([
      "api",
      "--method",
      "PUT",
      `repos/${repo}/pulls/${prNumber}/update-branch`,
      ...(expectedHeadSha
        ? ["-f", `expected_head_sha=${expectedHeadSha}`]
        : []),
    ]);
    return { ok: true, value: undefined };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(
        `Failed to update branch for PR #${prNumber} in ${repo}: ${message}`,
      ),
    };
  }
}

/**
 * Act on a merge attempt's outcome — the loud half of the merge path.
 *
 * Never returns quietly on a fault: a green PR that will not merge, or a
 * stale-base PR whose guarded refresh is refused or fails, is logged as a
 * warning and retried next cycle. Nothing is
 * handed to a human — no comment, no `needs-human` label (Issue #4304).
 *
 * @param options - Merge attempt context
 * @returns What was done for this PR
 */
export async function handleMergeAttempt(
  options: HandleMergeAttemptOptions,
): Promise<MergeAttemptHandling> {
  const { repo, prNumber, outcome, logger, ghFn } = options;
  const disposition = classifyMergeAttempt(outcome);

  if (disposition === "landed") {
    return { disposition, branchUpdateRequested: false };
  }

  if (disposition === "await_checks") {
    logger.info(
      outcome.kind === "milestone_children_open"
        ? "Merge deferred — milestone still has open children (Issue #3909)"
        : outcome.kind === "milestone_dependencies_pending"
        ? "Merge deferred — milestone has unmerged declared dependencies (Issue #3014)"
        : outcome.kind === "head_moved"
        ? "Merge deferred — the head moved after its checks were read (Issue #3946)"
        : outcome.kind === "milestone_route_unreadable"
        ? "Merge deferred — the PR's base or milestone route could not be read (Issues #477, #5693)"
        : outcome.kind === "changes_requested"
        ? "Merge deferred — a reviewer's latest review requests changes (Issue #5693)"
        : "Merge deferred — PR is not green",
      { repo, prNumber, reason: outcome.kind },
    );
    return { disposition, branchUpdateRequested: false };
  }

  const updateBranchFn = options.updateBranchFn ??
    ((r: string, n: number) =>
      requestDeliveredFixCheckedRefresh({
        repo: r,
        prNumber: n,
        gh: ghFn,
        source: "merge-block-escalation",
        counterDir: options.counterDir,
      }));

  if (disposition === "update_branch") {
    const update = await updateBranchFn(repo, prNumber);
    if (update.ok) {
      logger.info(
        "PR is behind its base — branch updated, checks will re-run",
        { repo, prNumber },
      );
      return { disposition, branchUpdateRequested: true };
    }
    // The branch cannot be brought up to date automatically. Loud, and
    // retried next cycle; a conflict is the merge-conflict ladder's, which
    // finds the PR by its mergeable state (Issue #4304).
    // Issue #5691: a refresh held for the delivered-fix guard is a decision,
    // not a failure of the update.
    const problem = update.error instanceof DeliveredFixRefreshHeld
      ? "its branch refresh is held"
      : "the branch update failed";
    logger.warn(
      `PR #${prNumber} is behind its base and ${problem}: ` +
        `${redactSecrets(update.error.message)} — retrying next cycle ` +
        `(Issue #4304)`,
      { repo, prNumber },
    );
    return { disposition: "retry", branchUpdateRequested: false };
  }

  const detail = outcome.kind === "merge_error"
    ? redactSecrets(outcome.message)
    : outcome.kind === "no_checks"
    ? "this PR has no check runs and no commit statuses, so nothing has " +
      "verified its head commit (Issue #3705)"
    : outcome.kind;
  // Self-heal before the next try: bring the branch level with its base so
  // its checks run again on the merged state. An up-to-date branch refuses
  // the update, which costs nothing (Issue #4304).
  const update = await updateBranchFn(repo, prNumber);
  logger.warn(
    `PR #${prNumber} did not merge: ${detail} — ` +
      (update.ok ? "branch update requested; " : "") +
      "retrying next cycle (Issue #4304)",
    { repo, prNumber, reason: outcome.kind },
  );
  return { disposition, branchUpdateRequested: update.ok };
}
