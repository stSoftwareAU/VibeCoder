/**
 * Milestone open-children gate (Issue #3909).
 *
 * Merging a milestone summary PR is the irreversible step of the milestone
 * flow: `stSoftwareAU/VibeCoder` has `delete_branch_on_merge: true`, so the
 * merge deletes the milestone branch, and GitHub auto-closes every PR based on
 * it. Milestone 53 lost in-flight child PR #3901 exactly that way.
 *
 * A completeness check made when the summary PR is *created* is not enough —
 * children can appear (or simply remain) in the window between creation and
 * merge. This module re-reads GitHub's authoritative open-children set
 * immediately before the worker merges the summary PR, and before the
 * completion path closes the tracking issue or the GitHub milestone.
 *
 * "Open children" deliberately spans both shapes that the incident involved:
 *   1. open non-tracking issues assigned to the milestone, and
 *   2. open PRs whose *base* is the milestone branch — the in-flight child PRs
 *      the branch deletion would auto-close, which are typically not assigned
 *      to the milestone at all.
 *
 * Reads are uncached on purpose (time-of-check/time-of-use): the whole point
 * is to see state as it is at merge time, not as an earlier scan cached it.
 *
 * Follows the `idle_task_merge_gate.ts` precedent: pure decision function,
 * injected `gh` runner, no side effects until the caller asks for them.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import type { Result } from "../types.ts";
import {
  type AlertDedupAuthorOptions,
  parseAuthoredCommentRows,
  resolveAlertDedupAuthors,
  selectFleetAuthoredComments,
} from "./alert_dedup_authors.ts";
import {
  abandonAndRestart,
  type AbandonRestartDeps,
  type AbandonRestartOutcome,
  type AbandonRestartRequest,
} from "./conflict_abandon_restart.ts";
import { disarmAutoMerge } from "./auto_merge_disarm.ts";
import { isMilestoneBranch } from "./milestone_branch_names.ts";
import { createMilestoneBranchName } from "./git_branch.ts";
import {
  type MilestoneTrackerVerification,
  partitionMilestoneTrackers,
} from "./milestone_tracker_identity.ts";
import { isMilestoneSyncBranch } from "./milestone_sync_pr.ts";
import { parseJsonArrayPages } from "./json_array_pages.ts";
import { inertCodeSpan } from "./ci_human_gate_comment.ts";
import { scrubUntrustedText } from "./prompt_delimiter.ts";
import { getRepoDefaultBranch } from "./shell_helpers.ts";
// Issue #3014: layer the declared-dependency hold onto this gate.
import {
  describePendingDependency,
  findPendingMilestoneDependencies,
  PENDING_DEPENDENCIES_BLOCK_MARKER,
  type PendingDependency,
  renderPendingDependenciesBlockComment,
} from "./milestone_dependency_hold.ts";
import { logAt } from "./log_sink.ts";

// ---------------------------------------------------------------------------
// Types and constants
// ---------------------------------------------------------------------------

/** Injectable `gh` command runner. */
export type GhCommandFn = (args: string[]) => Promise<string>;

/** An open child of a milestone that blocks finalisation. */
export interface OpenMilestoneChild {
  /** Issue or PR number. */
  number: number;
  /** Issue or PR title. */
  title: string;
  /** Which shape of child this is. */
  kind: "issue" | "pr";
}

/**
 * Hidden marker on the explanatory comment. Its presence is what makes the
 * block comment idempotent — repeated scan cycles must not spam the PR.
 */
export const OPEN_CHILDREN_BLOCK_MARKER =
  "<!-- milestone-open-children-merge-block -->";

/** Repo must be exactly `owner/repo` before it reaches an API path. */
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Conservative branch-name allowlist for values interpolated into gh args. */
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;

export { isMilestoneBranch };

// ---------------------------------------------------------------------------
// Authoritative open-children read
// ---------------------------------------------------------------------------

/** Options for {@link fetchOpenMilestoneChildren}. */
export interface OpenChildrenOptions {
  /** Repository in `owner/repo` form. */
  repo: string;
  /** GitHub milestone number (the API id, not the title). */
  milestoneNumber: number;
  /** Milestone branch — open PRs based on it count as children. */
  milestoneBranch?: string;
  /** PR numbers to exclude (e.g. the summary PR being merged). */
  excludePrNumbers?: readonly number[];
  /**
   * Fleet-identity inputs for the tracking-issue check (Issue #1246). The
   * tracker exclusion below is what lets a merge through, so it is decided
   * from authenticated evidence rather than the child's title.
   */
  verification?: MilestoneTrackerVerification;
  ghCommandFn: GhCommandFn;
}

interface RawIssue {
  number: number;
  title: string;
  pull_request?: unknown;
  /** Issue body — carries the tracking-issue marker (Issue #1246). */
  body?: string;
  /** REST names the issue's opener `user`, not `author` (Issue #1246). */
  user?: { login?: string };
}

/**
 * Read the milestone's open children straight from GitHub — no cache.
 *
 * Milestone-tracking issues (`Merge milestone '…' to …`) are excluded: the
 * tracker lives inside the milestone it tracks, so counting it would make
 * every milestone permanently incomplete (the Issue #3214 deadlock).
 *
 * @returns The open children, or an error when the state could not be read.
 */
export async function fetchOpenMilestoneChildren(
  options: OpenChildrenOptions,
): Promise<Result<OpenMilestoneChild[]>> {
  const { repo, milestoneNumber, milestoneBranch, ghCommandFn } = options;

  if (!REPO_PATTERN.test(repo)) {
    return { ok: false, error: new Error(`Invalid repo: ${repo}`) };
  }
  if (!Number.isInteger(milestoneNumber) || milestoneNumber <= 0) {
    return {
      ok: false,
      error: new Error(`Invalid milestone number: ${milestoneNumber}`),
    };
  }
  if (milestoneBranch !== undefined && !BRANCH_PATTERN.test(milestoneBranch)) {
    return {
      ok: false,
      error: new Error(`Invalid milestone branch: ${milestoneBranch}`),
    };
  }

  const excluded = new Set(options.excludePrNumbers ?? []);
  const children = new Map<number, OpenMilestoneChild>();

  // 1. Open issues (and milestone-assigned PRs) attached to the milestone.
  try {
    const raw = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/issues?milestone=${milestoneNumber}&state=open&per_page=100`,
    ]);
    // Issue #1246: excluding a child here is what allows the merge that
    // deletes the milestone branch, so only a tracker carrying the
    // tracking-issue body marker and opened by a fleet account is excluded.
    // A tracking-shaped child that cannot be verified keeps blocking.
    const { others } = await partitionMilestoneTrackers(
      parseIssueArray(raw).map((item) => ({
        number: item.number,
        title: item.title,
        body: item.body ?? "",
        author: (item as { author?: string }).author ?? "",
        pull_request: item.pull_request,
      })),
      `merge gate for milestone #${milestoneNumber} in ${repo}`,
      {
        ...options.verification,
        unverifiedOutcome:
          "the candidate keeps blocking the summary-PR merge, so the " +
          "milestone branch is not deleted",
      },
    );
    for (const item of others) {
      if (excluded.has(item.number)) continue;
      children.set(item.number, {
        number: item.number,
        title: item.title,
        kind: item.pull_request ? "pr" : "issue",
      });
    }
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `Failed to read open children of milestone #${milestoneNumber} in ` +
          `${repo}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }

  // 2. Open PRs targeting the milestone branch. These are the in-flight
  //    children a branch deletion auto-closes, and they are usually not
  //    assigned to the milestone — so query them separately.
  if (milestoneBranch !== undefined) {
    try {
      const raw = await ghCommandFn([
        "pr",
        "list",
        "--repo",
        repo,
        "--base",
        milestoneBranch,
        "--state",
        "open",
        "--json",
        "number,title",
        "--limit",
        "100",
      ]);
      for (const item of parseIssueArray(raw)) {
        if (excluded.has(item.number)) continue;
        children.set(item.number, {
          number: item.number,
          title: item.title,
          kind: "pr",
        });
      }
    } catch (err) {
      return {
        ok: false,
        error: new Error(
          `Failed to read open PRs targeting ${milestoneBranch} in ${repo}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        ),
      };
    }
  }

  return {
    ok: true,
    value: [...children.values()].sort((a, b) => a.number - b.number),
  };
}

/**
 * Parse a `gh` JSON array response into issue-shaped records.
 *
 * `gh api --paginate` concatenates pages as separate top-level JSON arrays
 * with no guaranteed separator, so pages are parsed with a string-aware scan
 * rather than a `][`-boundary regex (Issue #2895). A malformed payload
 * throws — an unreadable response must never be reported as "no children".
 */
function parseIssueArray(raw: string): RawIssue[] {
  const out: RawIssue[] = [];
  for (const item of parseJsonArrayPages(raw)) {
    const record = item as RawIssue | null | undefined;
    if (typeof record?.number === "number") {
      out.push(
        {
          number: record.number,
          title: typeof record.title === "string" ? record.title : "",
          pull_request: record.pull_request,
          body: typeof record.body === "string" ? record.body : "",
          author: typeof record.user?.login === "string"
            ? record.user.login
            : "",
        } as RawIssue & { body: string; author: string },
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Summary-PR merge decision
// ---------------------------------------------------------------------------

/** The gate's decision for a candidate auto-merge. */
export type SummaryPrMergeDecision =
  | {
    decision: "allow";
    reason:
      | "not-milestone-pr"
      | "head-unknown"
      | "milestone-not-found"
      | "no-open-children";
  }
  | {
    decision: "block";
    reason: "open-children";
    milestoneNumber: number;
    milestoneTitle: string;
    milestoneBranch: string;
    children: OpenMilestoneChild[];
  }
  | {
    decision: "block";
    reason: "lookup-failed";
    /** Which read failed, so the PR comment names the right unreadable state. */
    stage: "open-children" | "declared-dependencies";
    milestoneNumber: number;
    milestoneTitle: string;
    milestoneBranch: string;
    message: string;
  }
  | {
    /** A member issue declares a dependency that has not landed yet (Issue #3014). */
    decision: "block";
    reason: "pending-dependencies";
    milestoneNumber: number;
    milestoneTitle: string;
    milestoneBranch: string;
    dependencies: PendingDependency[];
  };

/** Options for {@link decideSummaryPrMerge}. */
export interface SummaryPrMergeGateOptions {
  /** Repository in `owner/repo` form. */
  repo: string;
  /** The PR the worker is about to auto-merge. */
  prNumber: number;
  /** Head branch, when the caller already knows it (saves a lookup). */
  headRefName?: string;
  /** Fleet-identity inputs for the tracking-issue check (Issue #1246). */
  verification?: MilestoneTrackerVerification;
  ghCommandFn: GhCommandFn;
}

interface RawMilestone {
  number: number;
  title: string;
}

/**
 * Decide whether the worker may auto-merge this PR.
 *
 * Cheap by design: a PR whose head is not a `milestone/*` branch is allowed
 * after at most one lookup, so the gate costs nothing on ordinary fix PRs.
 *
 * Failure handling is deliberately asymmetric. While the PR is still
 * *unidentified* (head ref or milestone list unreadable) the gate allows the
 * merge — blocking every PR on a transient `gh` hiccup would be worse than the
 * risk it removes. Once the PR is known to be a milestone summary PR, any
 * failure to read the children blocks: the merge is irreversible, so an
 * unverifiable state is not a licence to proceed.
 *
 * Once the open-children set is empty, the gate also checks every member
 * issue's declared "Depends on #N" references (Issue #3014) — a milestone can
 * have zero open children yet still assemble a sub-issue whose declared
 * dependency has not actually landed on the target branch.
 */
export async function decideSummaryPrMerge(
  options: SummaryPrMergeGateOptions,
): Promise<SummaryPrMergeDecision> {
  const { repo, prNumber, ghCommandFn } = options;

  const headRefName = options.headRefName ??
    await resolveHeadRef(repo, prNumber, ghCommandFn);
  if (headRefName === null) {
    return { decision: "allow", reason: "head-unknown" };
  }
  if (!isMilestoneBranch(headRefName)) {
    return { decision: "allow", reason: "not-milestone-pr" };
  }

  const milestone = await findMilestoneForBranch(
    repo,
    headRefName,
    ghCommandFn,
  );
  if (milestone === null) {
    return { decision: "allow", reason: "milestone-not-found" };
  }

  const childrenResult = await fetchOpenMilestoneChildren({
    repo,
    milestoneNumber: milestone.number,
    milestoneBranch: headRefName,
    excludePrNumbers: [prNumber],
    ...(options.verification !== undefined
      ? { verification: options.verification }
      : {}),
    ghCommandFn,
  });
  if (!childrenResult.ok) {
    return {
      decision: "block",
      reason: "lookup-failed",
      stage: "open-children",
      milestoneNumber: milestone.number,
      milestoneTitle: milestone.title,
      milestoneBranch: headRefName,
      message: childrenResult.error.message,
    };
  }
  if (childrenResult.value.length > 0) {
    return {
      decision: "block",
      reason: "open-children",
      milestoneNumber: milestone.number,
      milestoneTitle: milestone.title,
      milestoneBranch: headRefName,
      children: childrenResult.value,
    };
  }

  // Issue #3014: no open children, but a member issue may still declare a
  // dependency that has not landed on the target branch.
  const dependenciesResult = await findPendingMilestoneDependencies({
    repo,
    milestoneNumber: milestone.number,
    ghCommandFn,
  });
  if (!dependenciesResult.ok) {
    return {
      decision: "block",
      reason: "lookup-failed",
      stage: "declared-dependencies",
      milestoneNumber: milestone.number,
      milestoneTitle: milestone.title,
      milestoneBranch: headRefName,
      message: dependenciesResult.error.message,
    };
  }
  if (dependenciesResult.value.length > 0) {
    return {
      decision: "block",
      reason: "pending-dependencies",
      milestoneNumber: milestone.number,
      milestoneTitle: milestone.title,
      milestoneBranch: headRefName,
      dependencies: dependenciesResult.value,
    };
  }

  return { decision: "allow", reason: "no-open-children" };
}

/** Read a PR's head branch. Returns null when it cannot be determined. */
async function resolveHeadRef(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn,
): Promise<string | null> {
  if (!REPO_PATTERN.test(repo)) return null;
  try {
    const raw = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "headRefName",
    ]);
    const parsed = JSON.parse(raw) as { headRefName?: unknown };
    return typeof parsed.headRefName === "string" && parsed.headRefName !== ""
      ? parsed.headRefName
      : null;
  } catch {
    return null;
  }
}

/**
 * Find the open milestone whose branch name is `branch`.
 *
 * The mapping is the same one that created the branch
 * ({@link createMilestoneBranchName}), so no extra metadata is needed.
 */
async function findMilestoneForBranch(
  repo: string,
  branch: string,
  ghCommandFn: GhCommandFn,
): Promise<RawMilestone | null> {
  try {
    const raw = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/milestones?state=open&per_page=100`,
    ]);
    const milestones = parseIssueArray(raw) as unknown as RawMilestone[];
    for (const milestone of milestones) {
      if (typeof milestone.title !== "string") continue;
      if (createMilestoneBranchName(milestone.title) === branch) {
        return { number: milestone.number, title: milestone.title };
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Explanatory comment
// ---------------------------------------------------------------------------

/**
 * Render the comment posted on a summary PR whose merge was blocked.
 *
 * Exported so tests can assert against it directly.
 */
export function renderOpenChildrenBlockComment(
  milestoneTitle: string,
  children: readonly OpenMilestoneChild[],
): string {
  // Child titles are attacker-writable GitHub text quoted into a public
  // comment the worker signs, so they are scrubbed before interpolation
  // (Issue #1249, finding 8) — an unscrubbed `<!-- … -->` marker in a title
  // lands in this body and is read back as a genuine marker on a later scan.
  const list = children
    .map((child) =>
      `- #${child.number} (${child.kind}): ${scrubUntrustedText(child.title)}`
    )
    .join("\n");
  return [
    OPEN_CHILDREN_BLOCK_MARKER,
    `## Auto-merge blocked — milestone '${
      scrubUntrustedText(milestoneTitle)
    }' still has open children`,
    "",
    "Merging this PR deletes the milestone branch (`delete_branch_on_merge` " +
    "is on for this repository), and deleting a base branch auto-closes " +
    "every PR based on it. The following children are still open, so the " +
    "worker has not merged this PR (Issue #3909):",
    "",
    list,
    "",
    "This PR has been left open. Close or merge the children above and the " +
    "worker will merge it on a later scan — or merge it by hand if you have " +
    "decided the milestone is finished.",
  ].join("\n");
}

/** Options for {@link postOpenChildrenBlockComment}. */
export interface BlockCommentOptions {
  repo: string;
  prNumber: number;
  milestoneTitle: string;
  children: readonly OpenMilestoneChild[];
  ghCommandFn: GhCommandFn;
  log: (message: string) => void;
  /** Fleet identity inputs for the marker author check (Issue #1249). */
  authorOptions?: AlertDedupAuthorOptions;
}

/**
 * Whether the **fleet** has already left `marker` on this PR (Issue #1249,
 * finding 3).
 *
 * Both explanatory comments on this path are deduplicated by their marker, and
 * a PR thread is open to anybody, so a stranger quoting the marker suppressed
 * the public explanation of why a merge was refused or a base rewritten. The
 * gate itself still ran — what went missing was the reason, which is the part
 * a human reads. Only the comment author is authenticated, so the read carries
 * `.user.login` and every match is filtered through
 * {@link selectFleetAuthoredComments}.
 *
 * Fail direction is **towards posting**: an unreadable thread or an
 * unresolvable fleet identity means no match can be attributed, so the comment
 * goes out. A duplicate explanation is noise a reader scrolls past; a missing
 * one is a silent refusal.
 *
 * @returns true when a fleet-authored comment already carries the marker.
 */
export async function hasFleetAuthoredMarker(
  repo: string,
  prNumber: number,
  marker: string,
  ghCommandFn: GhCommandFn,
  authorOptions: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<boolean> {
  const raw = await ghCommandFn([
    "api",
    "--paginate",
    `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    "--jq",
    "[.[] | {author: .user.login, body: .body}]",
  ]);

  // An unparseable payload yields no rows, which cannot establish that the
  // marker is present — the comment goes out.
  const rows = parseAuthoredCommentRows(raw, "body")
    .filter((row) => row.value.includes(marker));

  const fleetRows = await selectFleetAuthoredComments(
    rows,
    `milestone gate marker ${marker} on ${repo}#${prNumber}`,
    authorOptions,
    log,
    "the explanatory comment is posted — a marker anyone can quote must not " +
      "suppress the reason a merge was refused",
  );
  return fleetRows.length > 0;
}

/**
 * Whether the blocked summary PR carries the gate's explanation (Issue #2479).
 *
 * `posted` and `already-present` both mean the reason is readable on the PR;
 * `unconfirmed` means it is not — the thread could not be read, or the post
 * failed — so a caller must not treat the block as explained.
 */
export type OpenChildrenCommentOutcome =
  | "posted"
  | "already-present"
  | "unconfirmed";

/**
 * Post the explanatory comment on the blocked summary PR — exactly once.
 *
 * Idempotency comes from {@link OPEN_CHILDREN_BLOCK_MARKER}: the existing
 * comments are read first and nothing is posted when the marker is already
 * there, so a repeating scan cycle does not spam the thread. When the existing
 * comments cannot be read, nothing is posted (a duplicate comment every cycle
 * would be worse than none) and the failure is logged.
 *
 * @returns which of the three states the PR thread ended in
 */
export async function postOpenChildrenBlockComment(
  options: BlockCommentOptions,
): Promise<OpenChildrenCommentOutcome> {
  const body = renderOpenChildrenBlockComment(
    options.milestoneTitle,
    options.children,
  );
  return await postMarkerDedupedBlockComment(
    options,
    OPEN_CHILDREN_BLOCK_MARKER,
    body,
    "milestone open-children",
    "Issue #3909",
  );
}

/**
 * Shared idempotent comment poster (Issue #3014): read the thread for a
 * fleet-authored `marker`, post `body` only when it is absent. Factored out
 * of {@link postOpenChildrenBlockComment} so the declared-dependency hold's
 * comment can reuse the same de-duplication behaviour.
 */
async function postMarkerDedupedBlockComment(
  options: {
    repo: string;
    prNumber: number;
    ghCommandFn: GhCommandFn;
    log: (message: string) => void;
    authorOptions?: AlertDedupAuthorOptions;
  },
  marker: string,
  body: string,
  description: string,
  issueRef: string,
): Promise<OpenChildrenCommentOutcome> {
  const { repo, prNumber, ghCommandFn, log } = options;

  let alreadyPosted: boolean;
  try {
    alreadyPosted = await hasFleetAuthoredMarker(
      repo,
      prNumber,
      marker,
      ghCommandFn,
      options.authorOptions ?? {},
      log,
    );
  } catch (err) {
    logAt(
      log,
      "warn",
      `could not read comments on ${repo}#${prNumber} to de-duplicate ` +
        `the ${description} block comment: ` +
        `${err instanceof Error ? err.message : String(err)} (${issueRef})`,
    );
    return "unconfirmed";
  }

  if (alreadyPosted) {
    return "already-present";
  }

  try {
    await ghCommandFn([
      "pr",
      "comment",
      String(prNumber),
      "--repo",
      repo,
      "--body",
      body,
    ]);
    return "posted";
  } catch (err) {
    logAt(
      log,
      "warn",
      `failed to post the ${description} block comment on ` +
        `${repo}#${prNumber}: ` +
        `${err instanceof Error ? err.message : String(err)} (${issueRef})`,
    );
    return "unconfirmed";
  }
}

/** Options for {@link postPendingDependenciesBlockComment}. */
export interface PendingDependenciesCommentOptions {
  repo: string;
  prNumber: number;
  milestoneTitle: string;
  dependencies: readonly PendingDependency[];
  ghCommandFn: GhCommandFn;
  log: (message: string) => void;
  /** Fleet identity inputs for the marker author check (Issue #1249). */
  authorOptions?: AlertDedupAuthorOptions;
}

/**
 * Post the declared-dependency explanatory comment on the held summary PR —
 * exactly once, deduplicated by {@link PENDING_DEPENDENCIES_BLOCK_MARKER}
 * (Issue #3014). Mirrors {@link postOpenChildrenBlockComment}.
 *
 * @returns which of the three states the PR thread ended in
 */
export async function postPendingDependenciesBlockComment(
  options: PendingDependenciesCommentOptions,
): Promise<OpenChildrenCommentOutcome> {
  const body = renderPendingDependenciesBlockComment(
    options.milestoneTitle,
    [...options.dependencies],
  );
  return await postMarkerDedupedBlockComment(
    options,
    PENDING_DEPENDENCIES_BLOCK_MARKER,
    body,
    "milestone pending-dependencies",
    "Issue #3014",
  );
}

/**
 * Render the log line for a blocked merge (scope item 3). Waiting on open
 * children is the normal state of a summary PR, so it carries no level
 * prefix; the caller logs it once, at INFO (Issue #4063).
 */
export function renderBlockWarning(
  repo: string,
  prNumber: number,
  milestoneNumber: number,
  milestoneTitle: string,
  children: readonly OpenMilestoneChild[],
): string {
  const numbers = children.map((c) => `#${c.number}`).join(", ");
  return `refusing to auto-merge milestone summary PR ${repo}#${prNumber} ` +
    `for milestone #${milestoneNumber} '${milestoneTitle}' — ` +
    `${children.length} open child/children remain: ${numbers} (Issue #3909)`;
}

/**
 * Render the log line for a merge blocked on pending dependencies (Issue
 * #3014). A normal wait: no level prefix, logged once at INFO (Issue #4063).
 */
export function renderPendingDependenciesWarning(
  repo: string,
  prNumber: number,
  milestoneNumber: number,
  milestoneTitle: string,
  dependencies: readonly PendingDependency[],
): string {
  const descriptions = dependencies.map((dep) => describePendingDependency(dep))
    .join("; ");
  return `refusing to auto-merge milestone summary PR ${repo}#${prNumber} ` +
    `for milestone #${milestoneNumber} '${
      scrubUntrustedText(milestoneTitle)
    }' — declared dependencies are not merged yet: ${descriptions} (Issue #3014)`;
}

// ---------------------------------------------------------------------------
// Milestone BASE gate (Issue #4396): the mirror image of the summary-PR gate
// ---------------------------------------------------------------------------

/**
 * Decision for merging a PR whose BASE is a milestone branch.
 *
 * Observed live: seven fixes (#3366, #3369, #3371, …) merged into
 * `milestone/clean-up` eleven days after that milestone's rollup PR #3125
 * had merged into Develop. The branch's only route to the default branch had
 * closed; the work evaporated with the branch, and every issue auto-closed
 * as COMPLETED because a PR really had merged. Merging into a milestone
 * branch whose rollup has merged, or whose milestone is closed, is refused
 * here — loud, naming the rollup PR — so the caller holds the PR on its base
 * and never retargets it (Issue #3433). An open milestone that still has
 * open work is not that case: a fresh rollup is the route, and an open
 * rollup supersedes the merged one (Issue #4175).
 *
 * Failure policy mirrors {@link decideSummaryPrMerge}: a base that is not
 * a milestone branch is allowed without a lookup; a milestone base that
 * cannot be verified (rollup or milestone lookup failed) BLOCKS — the cost
 * of a false block is a retry next scan, the cost of a false allow is lost
 * work.
 */
export type MilestoneBaseMergeDecision =
  | {
    decision: "allow";
    reason: "not-milestone-base" | "base-unknown" | "route-open";
  }
  | {
    /**
     * The route could not be *read* (Issue #477). Not evidence of
     * anything: leave the PR exactly as it is and look again next scan.
     *
     * This used to be a `block`, which then retargeted the PR at the default
     * branch. A GitHub rate limit — certain to happen across an
     * unattended weekend — therefore refused every milestone child, and
     * any whose retarget succeeded was moved onto the review-gated
     * default branch to wait for a human who was not there. "I could not
     * read it" must never be actioned as "the route has closed".
     */
    decision: "defer";
    /**
     * `lookup-failed` — the route could not be read.
     * `milestone-behind` — the route is open but the milestone branch is
     * behind the default branch (Issue #1779), so a child merged now would
     * land on a stale tip. The next cycle's milestone sync clears it.
     */
    reason: "lookup-failed";
    milestoneBranch: string;
    detail: string;
  }
  | {
    /**
     * The route is open, but the milestone branch is behind the default
     * branch (Issue #1779), so a child merged now would land on a stale
     * tip. Nothing is done to the PR; the next cycle's milestone sync — or
     * a roll-back — clears it and the next sweep merges.
     */
    decision: "defer";
    reason: "milestone-behind";
    milestoneBranch: string;
    detail: string;
    /** Commits the milestone branch is behind the default branch. */
    behindBy: number;
  }
  | {
    /**
     * A rollup has merged and no open rollup has replaced it, but the
     * milestone still has open work (Issue #4175). This gate does not merge
     * the child. The arming path lands it through the ordinary merge checks
     * and opens the rollup only once that merge has landed. Not a hold:
     * nothing is disarmed or retargeted.
     */
    decision: "defer";
    reason: "route-waiting";
    milestoneBranch: string;
    detail: string;
  }
  | {
    decision: "block";
    reason: "rollup-merged" | "milestone-closed";
    milestoneBranch: string;
    rollupPrNumber?: number;
    milestoneNumber?: number;
    milestoneTitle?: string;
    detail: string;
  };

/** Options for {@link decideMilestoneBaseMerge}. */
export interface MilestoneBaseMergeGateOptions {
  repo: string;
  prNumber: number;
  /** The PR's base, when the caller already has it (saves a `pr view`). */
  baseRefName?: string;
  /**
   * The PR's head, when the caller already has it (saves a `pr view`).
   * Read only by the synced-base check, to exempt the milestone sync PR
   * (Issue #1779) — every production caller already passes it.
   */
  headRefName?: string;
  ghCommandFn: GhCommandFn;
  /**
   * Also require the milestone branch to be level with the default branch
   * (Issue #1779). Set by the pre-merge callers — arming or merging a child
   * onto a stale milestone tip is what this gate prevents.
   *
   * Left unset by the post-merge landing check (`merge_landing.ts`), which
   * asks a different question: that PR has already merged, and how far the
   * branch has drifted since says nothing about whether its work landed.
   */
  requireSyncedBase?: boolean;
  /** Default branch, when the caller already has it (saves a lookup). */
  defaultBranch?: string;
  /** Default-branch lookup seam — tests inject. */
  getDefaultBranchFn?: (repo: string) => Promise<Result<string>>;
  /** Clock seam for the compare memo TTL — tests inject. */
  nowMs?: () => number;
}

/**
 * How long one milestone-vs-default compare is reused (Issue #1779).
 *
 * Long enough that the N children of one milestone in a single priority 1.65
 * sweep cost one API call, short enough that the next cycle's milestone sync
 * (Issue #1776) is seen rather than a stale "behind" holding the children
 * for the life of the process.
 */
export const MILESTONE_BEHIND_MEMO_TTL_MS = 60_000;

interface BehindMemoEntry {
  readonly readAtMs: number;
  readonly reading: BehindReading;
}

/** How far a branch is behind its base, or why that could not be read. */
export type BehindReading =
  | { ok: true; behindBy: number }
  | { ok: false; detail: string };

const behindMemo = new Map<string, BehindMemoEntry>();

/** Clear the milestone-behind compare memo (tests). */
export function _resetMilestoneBehindMemo(): void {
  behindMemo.clear();
}

/**
 * Drop the cached compare for one milestone branch (Issue #2005).
 *
 * An in-cycle sync that just landed would otherwise be hidden by the 60 s
 * memo, and the re-arm would still see the stale "behind" reading.
 */
export function invalidateMilestoneBehindMemoForBranch(
  repo: string,
  milestoneBranch: string,
): void {
  const prefix = `${repo}#`;
  const suffix = `...${milestoneBranch}`;
  for (const key of behindMemo.keys()) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      behindMemo.delete(key);
    }
  }
}

/**
 * Commits `head` is behind `base`, read without any cache (Issue #3596).
 *
 * Never throws: an unreadable or empty answer comes back as `ok: false`.
 */
export async function readCompareBehindBy(
  repo: string,
  base: string,
  head: string,
  ghCommandFn: GhCommandFn,
): Promise<BehindReading> {
  try {
    const raw = await ghCommandFn([
      "api",
      `repos/${repo}/compare/${base}...${head}`,
      "--jq",
      ".behind_by",
    ]);
    // `Number("")` is 0, so an empty answer must be rejected BEFORE the
    // conversion: read as "level with the default branch" it would arm the
    // very merge this gate exists to refuse.
    const text = raw.trim();
    const behindBy = text.length > 0 ? Number(text) : Number.NaN;
    return Number.isFinite(behindBy) ? { ok: true, behindBy } : {
      ok: false,
      detail: `compare ${base}...${head} returned no behind_by`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `could not compare ${base}...${head}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/**
 * Commits `milestoneBranch` is behind `defaultBranch`, memoised per
 * (repo, default branch, milestone branch) for {@link MILESTONE_BEHIND_MEMO_TTL_MS}.
 *
 * Orientation matters and has been got wrong here before (Issue #470): in
 * `compare/{base}...{head}` the response describes the HEAD relative to the
 * base, so the milestone branch must be the head for `behind_by` to mean
 * "behind the default branch". Written the other way round the call still
 * succeeds and returns the ahead count instead — every healthy milestone
 * branch would then read as behind.
 */
async function readMilestoneBehindBy(
  repo: string,
  milestoneBranch: string,
  defaultBranch: string,
  ghCommandFn: GhCommandFn,
  nowMs: () => number,
): Promise<BehindReading> {
  const key = `${repo}#${defaultBranch}...${milestoneBranch}`;
  const now = nowMs();
  const memo = behindMemo.get(key);
  if (memo && now - memo.readAtMs < MILESTONE_BEHIND_MEMO_TTL_MS) {
    return memo.reading;
  }
  const reading = await readCompareBehindBy(
    repo,
    defaultBranch,
    milestoneBranch,
    ghCommandFn,
  );
  behindMemo.set(key, { readAtMs: now, reading });
  return reading;
}

/**
 * `defer/milestone-behind` when the milestone branch is behind the default
 * branch, `defer/lookup-failed` when the comparison cannot be read, and
 * `null` when the branch is level and the merge may proceed (Issue #1779).
 */
async function deferWhenMilestoneBehind(
  options: MilestoneBaseMergeGateOptions,
  milestoneBranch: string,
): Promise<Extract<MilestoneBaseMergeDecision, { decision: "defer" }> | null> {
  const { repo, prNumber, ghCommandFn } = options;

  // The milestone sync PR is the thing that *clears* "behind": its base is
  // the milestone branch and its head is `sync/milestone-*`. Deferring it
  // for the very state it exists to fix would deadlock the milestone — the
  // sync could never land, so the branch could never catch up, so no child
  // could ever merge. It is exempt, and costs no compare call.
  const headRefName = options.headRefName ??
    await resolveHeadRef(repo, prNumber, ghCommandFn);
  if (headRefName === null) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch,
      detail:
        `could not read the head branch of ${repo}#${prNumber}, so the sync PR ` +
        `could not be told from a child`,
    };
  }
  if (isMilestoneSyncBranch(headRefName)) return null;

  let defaultBranch = options.defaultBranch;
  if (!defaultBranch) {
    const resolved = await (options.getDefaultBranchFn ??
      ((r: string) => getRepoDefaultBranch(r, ghCommandFn)))(repo);
    if (!resolved.ok) {
      return {
        decision: "defer",
        reason: "lookup-failed",
        milestoneBranch,
        detail:
          `could not resolve the default branch of ${repo}: ${resolved.error.message}`,
      };
    }
    defaultBranch = resolved.value;
  }
  if (!BRANCH_PATTERN.test(defaultBranch)) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch,
      detail: `default branch "${defaultBranch}" failed the argument allowlist`,
    };
  }
  const reading = await readMilestoneBehindBy(
    repo,
    milestoneBranch,
    defaultBranch,
    ghCommandFn,
    options.nowMs ?? Date.now,
  );
  if (!reading.ok) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch,
      detail: reading.detail,
    };
  }
  if (reading.behindBy <= 0) return null;
  return {
    decision: "defer",
    reason: "milestone-behind",
    milestoneBranch,
    behindBy: reading.behindBy,
    detail: `${milestoneBranch} is ${reading.behindBy} commit${
      reading.behindBy === 1 ? "" : "s"
    } behind ${defaultBranch}`,
  };
}

interface RawRollupPr {
  number?: unknown;
  state?: unknown;
  baseRefName?: unknown;
  mergedAt?: unknown;
}

async function resolveBaseRef(
  repo: string,
  prNumber: number,
  ghCommandFn: GhCommandFn,
): Promise<string | null> {
  if (!REPO_PATTERN.test(repo)) return null;
  try {
    const raw = await ghCommandFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "baseRefName",
    ]);
    const parsed = JSON.parse(raw) as { baseRefName?: unknown };
    return typeof parsed.baseRefName === "string" && parsed.baseRefName !== ""
      ? parsed.baseRefName
      : null;
  } catch {
    return null;
  }
}

/**
 * The route to the default branch is open. Merging may still have to wait:
 * a pre-merge caller also requires the milestone branch to be level with the
 * default branch (Issue #1779).
 */
async function routeOpenDecision(
  options: MilestoneBaseMergeGateOptions,
  milestoneBranch: string,
): Promise<MilestoneBaseMergeDecision> {
  if (options.requireSyncedBase !== true) {
    return { decision: "allow", reason: "route-open" };
  }
  return await deferWhenMilestoneBehind(options, milestoneBranch) ??
    { decision: "allow", reason: "route-open" };
}

/**
 * Whether a merged rollup still closes the route (Issue #4175).
 *
 * An open milestone with open work does not: the historical rollup is not the
 * route any more, and the caller opens a fresh one when the branch has
 * something new to carry. A closed milestone, or one with no open work, stays
 * closed.
 * An unreadable milestone or child list is not evidence either way.
 */
async function mergedRollupChildRoute(
  options: MilestoneBaseMergeGateOptions,
  milestoneBranch: string,
): Promise<
  | { kind: "open-work" }
  | { kind: "closed" }
  | { kind: "unreadable"; detail: string }
> {
  const { repo, ghCommandFn } = options;
  let milestones: Array<
    { number?: unknown; title?: unknown; state?: unknown }
  >;
  try {
    const raw = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/milestones?state=all&per_page=100`,
    ]);
    milestones = [];
    for (const item of parseJsonArrayPages(raw)) {
      if (item && typeof item === "object") {
        milestones.push(
          item as { number?: unknown; title?: unknown; state?: unknown },
        );
      }
    }
  } catch (err) {
    return {
      kind: "unreadable",
      detail: `could not read milestones: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  const milestone = milestones.find((item) =>
    typeof item.title === "string" &&
    createMilestoneBranchName(item.title) === milestoneBranch
  );
  if (!milestone || milestone.state !== "open") return { kind: "closed" };
  if (typeof milestone.number !== "number") {
    return {
      kind: "unreadable",
      detail: `milestone "${milestone.title}" has no number`,
    };
  }
  const children = await fetchOpenMilestoneChildren({
    repo,
    milestoneNumber: milestone.number,
    milestoneBranch,
    ghCommandFn,
  });
  if (!children.ok) {
    return { kind: "unreadable", detail: children.error.message };
  }
  return children.value.length > 0 ? { kind: "open-work" } : { kind: "closed" };
}

/** An open pull request from the milestone branch to a non-milestone base. */
function isOpenRouteRollup(pr: RawRollupPr): boolean {
  return typeof pr.state === "string" && pr.state.toUpperCase() === "OPEN" &&
    typeof pr.number === "number" &&
    (typeof pr.baseRefName !== "string" || !isMilestoneBranch(pr.baseRefName));
}

/** Refuse a merge into a milestone branch whose route to the default branch has closed. */
export async function decideMilestoneBaseMerge(
  options: MilestoneBaseMergeGateOptions,
): Promise<MilestoneBaseMergeDecision> {
  const { repo, prNumber, ghCommandFn } = options;
  const base = options.baseRefName ??
    await resolveBaseRef(repo, prNumber, ghCommandFn);
  if (base === null) return { decision: "allow", reason: "base-unknown" };
  if (!isMilestoneBranch(base)) {
    return { decision: "allow", reason: "not-milestone-base" };
  }
  if (!REPO_PATTERN.test(repo) || !BRANCH_PATTERN.test(base)) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch: base,
      detail: "repo or branch name failed the argument allowlist",
    };
  }

  // 1. Has a rollup PR (head = the milestone branch) already merged?
  let rollups: RawRollupPr[];
  try {
    const raw = await ghCommandFn([
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      base,
      "--state",
      "all",
      "--json",
      "number,state,baseRefName,mergedAt",
      "--limit",
      "50",
    ]);
    const parsed = JSON.parse(raw);
    rollups = Array.isArray(parsed) ? parsed as RawRollupPr[] : [];
  } catch (err) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch: base,
      detail: `could not list rollup PRs for ${base}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  const merged = rollups.find((pr) =>
    typeof pr.state === "string" && pr.state.toUpperCase() === "MERGED"
  );
  // An open rollup is the route, even after an older one merged (Issue
  // #4175). A merged rollup with no open successor still closes the route.
  // Open work does not make it safe to merge: the child stays unarmed until
  // a rollup is open, so the issue cannot close on a branch with no route.
  if (
    !rollups.some(isOpenRouteRollup) && merged &&
    typeof merged.number === "number"
  ) {
    const childRoute = await mergedRollupChildRoute(options, base);
    if (childRoute.kind === "unreadable") {
      return {
        decision: "defer",
        reason: "lookup-failed",
        milestoneBranch: base,
        detail: childRoute.detail,
      };
    }
    if (childRoute.kind !== "open-work") {
      return {
        decision: "block",
        reason: "rollup-merged",
        milestoneBranch: base,
        rollupPrNumber: merged.number,
        detail: `rollup PR #${merged.number} (${base} → ${
          typeof merged.baseRefName === "string" ? merged.baseRefName : "?"
        }) merged${
          typeof merged.mergedAt === "string" ? ` at ${merged.mergedAt}` : ""
        }`,
      };
    }
    return {
      decision: "defer",
      reason: "route-waiting",
      milestoneBranch: base,
      detail:
        `rollup PR #${merged.number} has merged and ${base} has no open rollup, so the child stays unarmed until a rollup is open`,
    };
  }

  // 2. Is the milestone itself closed? (A closed milestone has no route
  //    either, whether or not its rollup PR is on record.)
  try {
    const raw = await ghCommandFn([
      "api",
      "--paginate",
      `repos/${repo}/milestones?state=all&per_page=100`,
    ]);
    // parseIssueArray keeps number/title only; the milestone STATE is the
    // point here, so parse the paginated arrays the same way and keep it.
    const milestones: Array<
      { number?: unknown; title?: unknown; state?: unknown }
    > = [];
    for (const item of parseJsonArrayPages(raw)) {
      if (item && typeof item === "object") {
        milestones.push(
          item as { number?: unknown; title?: unknown; state?: unknown },
        );
      }
    }
    for (const milestone of milestones) {
      if (typeof milestone.title !== "string") continue;
      if (createMilestoneBranchName(milestone.title) !== base) continue;
      if (milestone.state === "closed") {
        return {
          decision: "block",
          reason: "milestone-closed",
          milestoneBranch: base,
          ...(typeof milestone.number === "number"
            ? { milestoneNumber: milestone.number }
            : {}),
          milestoneTitle: milestone.title,
          detail: `milestone "${milestone.title}" is closed`,
        };
      }
      return await routeOpenDecision(options, base);
    }
  } catch (err) {
    return {
      decision: "defer",
      reason: "lookup-failed",
      milestoneBranch: base,
      detail: `could not read milestones: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  // No milestone matches the branch and no rollup merged: an orphan branch
  // by another route, but the merge itself is not what loses the work.
  return await routeOpenDecision(options, base);
}

// ---------------------------------------------------------------------------
// Close an orphan-bound PR and redo its work (Issue #4396 gate, Issue #4304)
// ---------------------------------------------------------------------------

/** Options for {@link abandonOrphanBoundPr}. */
export interface AbandonOrphanBoundPrOptions {
  repo: string;
  prNumber: number;
  /** The PR's head branch; read from GitHub when the caller has none. */
  headRefName?: string;
  gate: Extract<MilestoneBaseMergeDecision, { decision: "block" }>;
  ghCommandFn: GhCommandFn;
  log: (message: string) => void;
  /** Fleet identity the abandon reads restart claims against (Issue #1247). */
  authorOptions?: AlertDedupAuthorOptions;
  /** Abandon override (tests); defaults to {@link abandonAndRestart}. */
  abandon?: (
    request: AbandonRestartRequest,
    deps: AbandonRestartDeps,
  ) => Promise<AbandonRestartOutcome>;
}

/**
 * Why the PR cannot land where it is, as a clause completing "This PR …". It
 * is posted in the target repo, so it carries no VibeCoder issue reference —
 * GitHub would autolink a bare `#N` to an unrelated issue there (Issue #3501).
 *
 * A closed milestone is named by title and linked by URL, never as `#N`:
 * GitHub would autolink that to an unrelated issue or PR (Issue #3673).
 */
export function describeClosedRoute(
  gate: Extract<MilestoneBaseMergeDecision, { decision: "block" }>,
  repo: string,
): string {
  const milestoneName = gate.milestoneTitle
    ? gate.milestoneNumber
      ? `[${
        inertCodeSpan(gate.milestoneTitle)
      }](https://github.com/${repo}/milestone/${gate.milestoneNumber})`
      : inertCodeSpan(gate.milestoneTitle)
    : "";
  const why = gate.reason === "rollup-merged"
    ? `its rollup PR #${gate.rollupPrNumber} has already merged`
    : gate.reason === "milestone-closed"
    ? `its milestone${milestoneName ? ` ${milestoneName}` : ""} is closed`
    : `its state could not be verified (${gate.detail})`;
  return `targets \`${gate.milestoneBranch}\`, which has no route to the ` +
    `default branch any more — ${why} — so merging there would orphan the work`;
}

/**
 * A PR whose milestone branch has no route to the default branch is never
 * merged there and never moved to the default branch (a PR off a milestone
 * branch would carry the milestone's work there without its final review).
 * Nor is it left on hold for a human (Issue #4304): auto-merge is disarmed,
 * then the PR is closed and its originating issue redone through
 * `abandonAndRestart`, so the work comes back against the current base. Only
 * a gate carrying positive evidence — a merged rollup, or a closed milestone —
 * reaches here; an unreadable route defers instead (Issue #477). Never throws:
 * an abandon that does not happen is logged and tried again next scan.
 */
export async function abandonOrphanBoundPr(
  options: AbandonOrphanBoundPrOptions,
): Promise<void> {
  const { repo, prNumber, gate, ghCommandFn, log } = options;
  logAt(
    log,
    "warn",
    `refusing to merge ${repo}#${prNumber} into ${gate.milestoneBranch}: ${gate.detail} ` +
      "— auto-merge disarmed; closing it and redoing its issue (Issue #4304)",
  );
  await disarmAutoMerge(repo, prNumber, ghCommandFn, log);
  try {
    const branchName = options.headRefName ||
      (await ghCommandFn([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "headRefName",
        "--jq",
        ".headRefName",
      ])).trim();
    if (!branchName) throw new Error("its head branch could not be read");
    const trustedAuthors = await resolveAlertDedupAuthors(
      options.authorOptions ?? {},
      log,
    );
    const outcome = await (options.abandon ?? abandonAndRestart)(
      {
        repo,
        prNumber,
        branchName,
        baseBranch: gate.milestoneBranch,
        reason: {
          kind: "stalled",
          detail: describeClosedRoute(gate, repo),
          tried: "route-closed-hold",
        },
      },
      { gh: ghCommandFn, trustedAuthors },
    );
    if (outcome.outcome === "declined" || outcome.outcome === "failed") {
      logAt(
        log,
        "warn",
        `could not abandon ${repo}#${prNumber} (${
          outcome.outcome === "declined" ? outcome.reason.kind : outcome.step
        }) — retried next scan (Issue #4304)`,
      );
    }
  } catch (err) {
    logAt(
      log,
      "warn",
      `could not abandon ${repo}#${prNumber}: ${
        err instanceof Error ? err.message : String(err)
      } — retried next scan (Issue #4304)`,
    );
  }
}
