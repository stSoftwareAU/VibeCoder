/**
 * PR branch update decision logic (Issue #1122).
 *
 * Determines which open PRs need their branches updated by checking
 * how far behind the base branch they are and whether they have
 * merge conflicts. Production callers send plain behind updates through the
 * shared strict-base readiness and ownership policy (Issue #4613). A PR
 * behind a GitHub merge queue is not updated for being behind (Issue #4424),
 * but conflict repair remains separate.
 *
 * Issue #1281: Integrates distributed locking to prevent concurrent
 * workers from updating the same PR branch simultaneously.
 *
 * Migrated from update_open_pr_branches() in worker/issue_worker.sh.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { isPrBranchConflictError } from "./git_pull.ts";
import {
  classifyCloneContention,
  describeCloneContention,
} from "./clone_contention.ts";
import { recordFaultEvent } from "./fault_tolerance_counters.ts";
import type { Logger, Result } from "../types.ts";
import type { BranchUpdateLockResult } from "./pr_branch_lock.ts";
import {
  acquireBranchUpdateLock,
  releaseBranchUpdateLock,
} from "./pr_branch_lock.ts";
import { WORKER_PR_MARKER_PREFIX } from "./pr_body.ts";
import { isBotAuthorForMaintenance } from "./trust_exclusions.ts";
import { isFleetAuthor } from "./fleet_authors.ts";
import { sanitiseLogField } from "./issue_finder_logger.ts";
import {
  checkPrBranchUpdateSuppression,
  clearPrBranchUpdateFailure,
  recordPrBranchUpdateFailure,
} from "./pr_branch_update_failure_streak.ts";
import {
  logBaseRefreshDecision,
  persistBaseRefreshCounter,
} from "./repair_base_merge_4943.ts";
import {
  type DeliveredFixOverlap,
  describeDeliveredFixOverlap,
} from "./delivered_fix_overlap.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Reason a PR branch needs updating. */
export type UpdateReason = "behind" | "conflicting";

/** A PR that needs its branch updated. */
export interface PrBranchUpdateAction {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Feature branch name. */
  branchName: string;
  /** Base branch the PR targets. */
  baseBranch: string;
  /** How many commits behind the base branch. */
  behindBy: number;
  /** Why the branch needs updating. */
  reason: UpdateReason;
}

/** Summary of a PR branch update scan. */
export interface PrBranchUpdateScanResult {
  /** PRs that need updating. */
  actions: PrBranchUpdateAction[];
  /** Number of PRs already up-to-date. */
  skippedCount: number;
  /** Number of PRs that failed to check. */
  failedCount: number;
}

/** PR listing entry for branch update checks. */
export interface PrBranchEntry {
  number: number;
  headRefName: string;
  baseRefName: string;
}

/** Detail of a single PR branch update execution. */
export interface PrBranchUpdateDetail {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Feature branch name. */
  branchName: string;
  /**
   * Whether the update succeeded, failed, conflicted, had nothing left to do
   * because the PR merged or closed mid-cycle (Issue #386), or could not run
   * because another lane held this host's clone (Issue #394).
   */
  status: "updated" | "failed" | "conflict" | "merged" | "contended";
  /** Human-readable description of the outcome. */
  message: string;
}

/**
 * A PR's live state at the moment of action (Issue #386).
 *
 * `UNKNOWN` means the lookup was unavailable or failed — never "fine to
 * skip". The update proceeds and any failure stays loud.
 */
export type PrLiveState = "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";

/**
 * GitHub's live verdict on whether a PR's head merges into its base
 * (Issue #2307).
 *
 * `UNKNOWN` is GitHub's own answer while it recomputes the merge, and it is
 * also what an unreadable or unrecognised value reads as — never "mergeable"
 * and never "conflicting", because a guess in either direction is a write to
 * a PR nobody checked.
 */
export type PrLiveMergeable = "CONFLICTING" | "MERGEABLE" | "UNKNOWN";

/** One `gh pr view --json state,mergeable,…` payload, parsed (Issue #2307). */
export interface PrLiveFields {
  /** The PR's live state. */
  state: PrLiveState;
  /** GitHub's live mergeable verdict. */
  mergeable: PrLiveMergeable;
  /**
   * True when `autoMergeRequest` is non-null — the PR has auto-merge armed
   * (Issue #2462). False when the field is absent: absent knowledge never
   * arms a write.
   */
  armed: boolean;
  /**
   * True when `mergeStateStatus` is `BEHIND` — the head has fallen behind
   * its base (Issue #2462). False for every other status and for an absent
   * field, so a shape the parser cannot see never triggers a branch update.
   */
  behind: boolean;
  /**
   * Present, and true, only when `reviewDecision` is `CHANGES_REQUESTED`
   * (Issue #2702). A PR in that state cannot merge, and updating its branch
   * only moves the head underneath the review. Absent for every other
   * decision and for an absent field, so unknown never blocks an update.
   */
  changesRequested?: true;
  /** The current head still needs a required approval. */
  reviewRequired?: true;
}

/**
 * Parse one `gh pr view --json state,mergeable,autoMergeRequest,mergeStateStatus,reviewDecision`
 * payload (Issue #2307; Issue #2462 added the two auto-merge fields and
 * Issue #2702 `reviewDecision`).
 *
 * A bare state string — what the fetcher asked for with `--jq .state` before
 * this issue, and what a `gh` stub still answers — reads as that state with
 * an unknown `mergeable` and neither `armed` nor `behind`, so neither reader
 * breaks on the older shape. Anything that is neither reads as `UNKNOWN` on
 * all fields: an unparseable payload never resolves to "open and mergeable".
 */
export function parsePrLiveFields(raw: string): PrLiveFields {
  const text = raw.trim();
  if (!text.startsWith("{")) {
    return {
      state: classifyState(text),
      mergeable: "UNKNOWN",
      armed: false,
      behind: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      state: "UNKNOWN",
      mergeable: "UNKNOWN",
      armed: false,
      behind: false,
    };
  }
  const fields = parsed as Record<string, unknown>;
  return {
    state: classifyState(
      typeof fields.state === "string" ? fields.state : "",
    ),
    mergeable: classifyMergeable(
      typeof fields.mergeable === "string" ? fields.mergeable : "",
    ),
    armed: fields.autoMergeRequest !== undefined &&
      fields.autoMergeRequest !== null,
    behind: fields.mergeStateStatus === "BEHIND",
    ...(fields.reviewDecision === "CHANGES_REQUESTED"
      ? { changesRequested: true as const }
      : {}),
    ...(fields.reviewDecision === "REVIEW_REQUIRED"
      ? { reviewRequired: true as const }
      : {}),
  };
}

/** Map one state string onto {@link PrLiveState}; anything else is unknown. */
function classifyState(raw: string): PrLiveState {
  const state = raw.trim().toUpperCase();
  if (state === "OPEN" || state === "MERGED" || state === "CLOSED") {
    return state;
  }
  return "UNKNOWN";
}

/** Map one mergeable string onto {@link PrLiveMergeable}. */
function classifyMergeable(raw: string): PrLiveMergeable {
  const mergeable = raw.trim().toUpperCase();
  return mergeable === "CONFLICTING" || mergeable === "MERGEABLE"
    ? mergeable
    : "UNKNOWN";
}

/**
 * Map a raw `gh pr view` payload onto {@link PrLiveState}.
 *
 * Accepts both shapes {@link parsePrLiveFields} does — the `state,mergeable`
 * object and the bare state string.
 */
export function classifyPrLiveState(raw: string): PrLiveState {
  return parsePrLiveFields(raw).state;
}

/**
 * Build the `getPrState` dependency from a `gh` runner (Issue #386).
 *
 * Kept here so both wiring sites (the `pr-maintenance` command and the main
 * loop's production deps) ask the same question the same way — and so the
 * claim-point reader in `pr_live_state.ts` asks it with exactly this argv.
 *
 * Issue #2307: `mergeable` rides along with `state`, because the
 * merge-conflict drain must know a PR is *still* conflicting before it spends
 * a clone and an agent on it. Issue #2462 added `autoMergeRequest` and
 * `mergeStateStatus` to the same round trip, so the auto-merge sweep can see
 * an armed PR whose head has fallen behind without a second `gh` call.
 * Issue #2702 added `reviewDecision`, so the same read tells the sweep not to
 * update a PR a reviewer has blocked. One round trip answers all five.
 */
export function makeGhPrStateFetcher(
  ghFn: (args: string[]) => Promise<string>,
): (repo: string, prNumber: number) => Promise<string> {
  return (repo: string, prNumber: number) =>
    ghFn([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      PR_LIVE_STATE_JSON_FIELDS,
    ]);
}

/**
 * The `--json` field list this read asks for, as one value (Issue #2307).
 *
 * Exported so the predicate that recognises this read matches this exact
 * field list rather than "any `pr view` mentioning state" — five other
 * lookups ask for `state,mergedAt`, `state,headRefName` and friends, and a
 * fixture that answered those with a state payload would be answering
 * questions nobody asked it.
 */
export const PR_LIVE_STATE_JSON_FIELDS =
  "state,mergeable,autoMergeRequest,mergeStateStatus,reviewDecision";

/** Overall result of executing PR branch updates (Issue #1233). */
export interface PrBranchUpdateExecutionResult {
  /** Number of PRs successfully updated. */
  updatedCount: number;
  /** Number of PRs that failed to update. */
  failedCount: number;
  /**
   * PRs whose changes collide with the base and were left untouched
   * (Issue #4373) — they need a real merge, not a side-pick.
   */
  conflictCount?: number;
  /**
   * PRs that merged or closed between the scan and the push (Issue #386).
   * Nothing failed and nothing was left to do, so these are counted apart
   * from `failedCount` — a real push rejection must stay distinguishable
   * from a mid-cycle merge.
   */
  mergedCount?: number;
  /** Number of PRs skipped because another worker holds the lock (Issue #1281). */
  lockedCount: number;
  /**
   * PRs left alone because another lane on this host held the clone
   * (Issue #394) — a branch it had checked out, a git lock, unpushed commits
   * it has not published yet. Nothing about the PR failed, so these are
   * counted apart from `failedCount` and retried next cycle.
   */
  contendedCount?: number;
  /**
   * PRs skipped because their branch has already been escalated after
   * repeated failures (Issue #335) — retrying them every cycle changed
   * nothing but the log volume.
   */
  suppressedCount?: number;
  /** Per-PR update details. */
  details: PrBranchUpdateDetail[];
}

/** Injectable dependencies for executing PR branch updates (Issue #1233). */
export interface PrBranchExecutionDeps {
  /** Working directory where repos are cloned. */
  workDir: string;
  /** Lane name used to attribute local conflict-repair merges. */
  baseRefreshSource?: string;
  /**
   * Directory the base-refresh decision counters are persisted to: the
   * production callers pass `WORK_DIR`. Unset (as in tests), a decision is
   * counted in memory only, so no test writes a counters file (PR #5059 review).
   */
  baseRefreshCounterDir?: string;
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Set up a repository (clone/update). Returns repo path on success. */
  setupRepo: (repo: string, workDir: string) => Promise<Result<string>>;
  /** Get a repo's default branch. */
  getDefaultBranch: (repo: string) => Promise<string>;
  /** Execute git operations for a single PR branch update. */
  performBranchUpdate: (params: {
    repoPath: string;
    branchName: string;
    baseBranch: string;
    defaultBranch: string;
    /** Why the branch needs updating (Issue #1313). */
    reason: UpdateReason;
  }) => Promise<Result<string>>;
  /**
   * Unique worker identifier for distributed locking (Issue #1281).
   * When set, enables distributed lock acquisition before each branch
   * update to prevent concurrent workers from updating the same PR.
   */
  workerId?: string;
  /**
   * Acquire a distributed lock for a PR branch update (Issue #1281).
   * Injected for testability. Defaults to acquireBranchUpdateLock.
   */
  acquireLock?: (options: {
    repo: string;
    prNumber: number;
    workerId: string;
    note?: string;
    sleepFn?: (ms: number) => Promise<void>;
    ghCommandFn?: (args: string[]) => Promise<string>;
    nowFn?: () => number;
  }) => Promise<Result<BranchUpdateLockResult>>;
  /**
   * Release a distributed lock for a PR branch update (Issue #1281).
   * Injected for testability. Defaults to releaseBranchUpdateLock.
   */
  releaseLock?: (options: {
    repo: string;
    prNumber: number;
    lockCommentId: number;
    ghCommandFn?: (args: string[]) => Promise<string>;
  }) => Promise<Result<void>>;
  /**
   * Per-`(repo, branch)` failure-streak tracking (Issue #335). Omit it and
   * the pass behaves exactly as before — every failure is retried next cycle.
   */
  failureStreak?: PrBranchFailureStreakDeps;
  /**
   * Live PR-state lookup, returning a raw `gh` state string (Issue #386).
   *
   * Called immediately before the push, and again when the update fails, so
   * a PR that merged inside the scan→push window is reported as a no-op
   * instead of a push failure. Omit it and the pass behaves exactly as
   * before — every failure is counted and warned about.
   */
  getPrState?: (repo: string, prNumber: number) => Promise<string>;
  /** Shared ready-refresh path for behind-only updates (Issue #4613). */
  requestReadyRefresh?: (
    repo: string,
    prNumber: number,
    baseBranch: string,
  ) => Promise<Result<void>>;
  /**
   * Delivered-fix overlap check for behind-only updates (Issue #5691).
   *
   * GitHub's update-branch merge happens server-side, where the delivered-fix
   * guard never sees it. When this is set, a behind PR that is not independent
   * of what the base delivered (its files overlap, it shares code or tests with
   * the delivered change under different file names, or the overlap could not
   * be checked) must pass {@link trialMergeDeliveredFixCheck} before
   * `requestReadyRefresh` runs; an independent PR goes straight to the
   * refresh. Omit it and every behind PR takes the GitHub refresh exactly as
   * before.
   */
  deliveredFixOverlap?: (
    repo: string,
    baseBranch: string,
    headBranch: string,
  ) => Promise<DeliveredFixOverlap>;
  /**
   * Local, no-push trial merge checked by the delivered-fix guard
   * (Issue #5691).
   *
   * Runs in the repository `setupRepo` prepared, for a behind PR that
   * is not independent of a delivered fix (overlap, shared code or tests, or
   * an incomplete check). `ok` lets the GitHub refresh run with all its
   * gates; otherwise the PR is held this cycle with `detail` as the
   * evidence. Omit it and such a PR is refreshed unchecked, with a warning.
   *
   * A verdict flagged `conflicted` is a conflict, not a finding: it is
   * reported as one and handed to the merge-conflict pass rather than counted
   * as a failure (Issue #5867).
   */
  trialMergeDeliveredFixCheck?: (params: {
    repoPath: string;
    branchName: string;
    baseBranch: string;
    /** Branch to check back out once the trial is done. */
    defaultBranch: string;
  }) => Promise<
    { ok: true } | { ok: false; detail: string; conflicted?: true }
  >;
}

/**
 * Wiring for the per-branch failure streak (Issue #335).
 *
 * Only `gh` is injected; the streak state itself is real, so tests exercise
 * the same counting, escalation and suppression the worker runs.
 */
export interface PrBranchFailureStreakDeps {
  /** Streak state file — see `prBranchFailureStatePath()`. */
  statePath: string;
  /** Identifies this cycle; repeats within it do not count twice. */
  cycleId: string;
  /** gh runner used to file the escalation issue. */
  ghFn: (args: string[]) => Promise<string>;
  /** Consecutive failing cycles before escalating (default 3). */
  threshold?: number;
  /** Cycles an escalated branch is skipped before one re-probe (default 10). */
  retryAfterSkips?: number;
}

/**
 * Pre-fetched per-PR branch state (Issue #1807). When the batch
 * helper succeeds it returns one of these per PR; missing entries
 * cause the scanner to fall back to per-PR REST.
 */
export interface PrBranchStateEntry {
  /** Commits the head is behind the base. */
  behindBy: number;
  /** GitHub mergeable state ("MERGEABLE" / "CONFLICTING" / etc.). */
  mergeable: string;
  /**
   * GitHub review decision, when the batch read it (Issue #2702). A PR at
   * `CHANGES_REQUESTED` is never updated. The per-PR REST fallback does not
   * read it, so an outage there updates as before.
   */
  reviewDecision?: string;
}

/** Injectable dependencies for PR branch update scanning. */
export interface PrBranchUpdateDeps {
  /** Repositories to scan. */
  repos: readonly string[];
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Check if a repo is in the allowlist. */
  isRepoAllowed: (repo: string) => boolean;
  /** Get a repo's default branch. */
  getDefaultBranch: (repo: string) => Promise<string>;
  /** List open worker PRs for a repo (identified by body marker). */
  listPrs: (repo: string) => Promise<PrBranchEntry[]>;
  /** Get how many commits a branch is behind its base. */
  getBehindBy: (
    repo: string,
    baseBranch: string,
    headBranch: string,
  ) => Promise<number>;
  /** Check if a PR has merge conflicts (returns "CONFLICTING" or other). */
  getMergeableStatus: (repo: string, prNumber: number) => Promise<string>;
  /**
   * Optional batched branch-state fetcher (Issue #1807).
   *
   * Called once per repo with the full PR list. If it returns a non-null
   * map, the scanner uses it instead of calling `getBehindBy` /
   * `getMergeableStatus` per PR. Returning `null` (e.g. on GraphQL
   * outage) signals the scanner to fall back to the per-PR REST pair.
   *
   * For N PRs in one repo this turns 2N REST calls into 1 GraphQL call.
   */
  fetchBranchStateBatch?: (
    repo: string,
    prs: readonly PrBranchEntry[],
  ) => Promise<Map<number, PrBranchStateEntry> | null>;
  /**
   * Whether a base branch is behind a GitHub merge queue (Issue #4424). On a
   * queued base the queue tests each PR against its real future head, so a
   * PR is not updated merely for being behind; a conflict still is. Asked
   * once per repo and base per scan. A `false` answer keeps today's rules.
   */
  isMergeQueueBase: (repo: string, baseBranch: string) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Conflict warning suppression (Issue #84)
// ---------------------------------------------------------------------------

/**
 * PRs already warned about this process, keyed `repo#number`.
 *
 * The "needs a real merge" warning used to fire on every ~2.5-minute pass
 * for as long as the PR stayed conflicting — six hours of identical log
 * lines in the observed case. The queue is now visible as the
 * `merge-conflict` label the conflict pass applies, so the log line only
 * needs to fire once per PR.
 */
const warnedConflicts = new Set<string>();

/**
 * Whether the conflict warning for this PR has yet to be emitted.
 *
 * Returns true exactly once per PR per process; subsequent calls for the
 * same PR return false.
 */
export function shouldWarnPrConflictOnce(
  repo: string,
  prNumber: number,
): boolean {
  const key = `${repo}#${prNumber}`;
  if (warnedConflicts.has(key)) return false;
  warnedConflicts.add(key);
  return true;
}

/** Clear the warned-PR set. Exported for tests. */
export function resetPrConflictWarnings(): void {
  warnedConflicts.clear();
}

// ---------------------------------------------------------------------------
// Worker PR identification
// ---------------------------------------------------------------------------

/** The branch-name shape a worker-created PR uses: `issue-<n>-…`. */
const WORKER_PR_BRANCH_RE = /^issue-\d+-/;

/** True when `ref` is safe to hand git as a positional (no leading dash). */
function isSafeGitRef(ref: string | undefined): boolean {
  return ref !== undefined && ref !== "" && !ref.startsWith("-");
}

/**
 * Check whether a PR was created by the worker.
 *
 * Two signals: the branch-name shape (`issue-<n>-…`), which the worker
 * controls, and the body marker ({@link WORKER_PR_MARKER_PREFIX}), a fixed
 * public HTML comment any PR author can paste into their own body. The
 * marker is a legitimate fallback for worker PRs on other branch shapes
 * (milestone PRs, older PRs), but on its own it is spoofable (Issue #12): an
 * outside PR could carry the marker to be treated as worker-owned and route
 * its attacker-controlled head branch into the maintenance git commands.
 *
 * So the marker path additionally requires the head branch to be a safe git
 * ref (no leading dash — the argument-injection shape). The git commands are
 * independently hardened (`git_ref_args.ts`); this keeps a spoofed PR from
 * even being *selected* for maintenance. The `issue-<n>-` shape already
 * excludes a dash-leading name, so it needs no extra check.
 */
export function isWorkerPr(
  body: string | undefined,
  branchName?: string,
): boolean {
  if (branchName && WORKER_PR_BRANCH_RE.test(branchName)) return true;
  if (body && body.includes(WORKER_PR_MARKER_PREFIX)) {
    return isSafeGitRef(branchName);
  }
  return false;
}

/**
 * Whether a PR is a bot's PR the worker has already pushed a commit to
 * (Issue #1849).
 *
 * Dependabot and Renovate stop rebasing a PR the moment a foreign commit
 * lands on it, so a bot PR the worker fixed is never brought up to date by
 * its own bot again — it drifts behind its base until the merge gate skips
 * it as "branch not fresh". The worker therefore does the update itself, and
 * this predicate is how the branch-update scan recognises those PRs.
 *
 * The worker must never ask the bot to do it instead: `@dependabot rebase`
 * (and every equivalent bot command) recreates the branch from scratch and
 * **discards the worker's commits**, undoing the fix that was just pushed.
 *
 * Three conditions, all required:
 *
 * - `author` is a bot login ({@link isBotAuthorForMaintenance}).
 * - `isCrossRepository` is exactly `false` — the head branch lives in the
 *   target repo, so the worker can push to it. Unknown ownership
 *   (`undefined`) fails closed, matching `pr_bot_lookup.ts`.
 * - `commitAuthorLogins` contains `githubUser` (case-insensitively, via
 *   {@link isFleetAuthor}) — this host actually pushed a commit onto the PR.
 *
 * The host's own login is excluded as an *author*: a fleet account is often
 * a GitHub App whose login ends in `[bot]`, and its PRs stay on the
 * {@link isWorkerPr} route rather than being selected twice.
 */
export function isHostPushedBotPr(
  author: string | undefined,
  isCrossRepository: boolean | undefined,
  commitAuthorLogins: readonly string[] | undefined,
  githubUser: string,
): boolean {
  if (!isBotPrCandidate(author, isCrossRepository, githubUser)) return false;
  if (!Array.isArray(commitAuthorLogins)) return false;
  const host = (githubUser ?? "").trim();
  return commitAuthorLogins.some((commitAuthor) =>
    isFleetAuthor(commitAuthor, [host])
  );
}

/**
 * The half of {@link isHostPushedBotPr} that needs no commit lookup.
 *
 * The selector screens on this before paying for `gh pr view --json commits`,
 * so the two never disagree about which PRs are worth the call: one rule,
 * asked twice.
 */
function isBotPrCandidate(
  author: string | undefined,
  isCrossRepository: boolean | undefined,
  githubUser: string,
): boolean {
  const login = (author ?? "").trim();
  if (login === "" || !isBotAuthorForMaintenance(login)) return false;
  // Unknown head ownership fails closed, matching `pr_bot_lookup.ts`.
  if (isCrossRepository !== false) return false;
  const host = (githubUser ?? "").trim();
  if (host === "") return false;
  // The fleet's own PRs are already selected by `isWorkerPr`.
  return !isFleetAuthor(login, [host]);
}

/**
 * Fetch the login of every commit author on a PR (Issue #1849).
 *
 * Throws — never returns an empty list — when `gh` fails or answers with
 * anything but a JSON array. An unreadable answer is not "no host commits":
 * the caller excludes the PR and logs the failure rather than silently
 * treating it as a bot PR nobody has touched.
 */
export async function fetchPrCommitAuthorLogins(
  repo: string,
  prNumber: number,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<string[]> {
  const output = await ghCommandFn([
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "commits",
    "--jq",
    "[.commits[].authors[].login]",
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch (err) {
    throw new Error(
      `commit author lookup for ${repo}#${prNumber} returned unparseable ` +
        `output: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `commit author lookup for ${repo}#${prNumber} did not return a JSON ` +
        `array`,
    );
  }
  return parsed.filter((login): login is string => typeof login === "string");
}

/** One open-PR listing entry the branch-update scan decides on. */
export interface BranchUpdateCandidate {
  number: number;
  headRefName: string;
  baseRefName: string;
  /** PR body — carries the worker marker on worker PRs. */
  body?: string;
  /** PR author login, when the listing reported it (Issue #1846). */
  authorLogin?: string;
  /** Whether the head branch lives in a fork (Issue #1846). */
  isCrossRepository?: boolean;
}

/** Inputs for {@link selectBranchUpdatePrs}. */
export interface SelectBranchUpdatePrsOptions {
  /** Repository in "owner/repo" format. */
  repo: string;
  /** The repo's un-filtered open-PR listing. */
  prs: readonly BranchUpdateCandidate[];
  /** This host's GitHub login. */
  githubUser: string;
  /**
   * Fleet PR authors and service accounts the lanes without a clone refresh
   * PRs for (Issue #5691). A same-repository PR from one of them is selected
   * even with no worker marker or `issue-<n>-` branch, so a PR those lanes
   * hold for the delivered-fix check always has this loop's trial merge to
   * refresh it. Omitted, only the two original doors apply.
   */
  fleetAuthors?: readonly string[];
  /**
   * Commit-author lookup, issued **only** for bot-authored same-repository
   * PRs so a non-bot PR costs no extra API call. Rejects on failure.
   */
  fetchCommitAuthorLogins: (
    repo: string,
    prNumber: number,
  ) => Promise<string[]>;
  /** Sink for lookup failures — an excluded PR is never silently dropped. */
  log: (message: string) => void;
}

/**
 * Select the open PRs whose branches the scan should keep current
 * (Issue #1849).
 *
 * Three doors: the worker's own PRs ({@link isWorkerPr}, by body marker or
 * `issue-<n>-` branch), same-repository PRs from a fleet author or service
 * account (Issue #5691), and bot PRs this host has pushed a commit to
 * ({@link isHostPushedBotPr}). Only the third door needs the per-PR commit
 * lookup, and it is issued only after the cheap bot/same-repo checks pass.
 */
export async function selectBranchUpdatePrs(
  options: SelectBranchUpdatePrsOptions,
): Promise<PrBranchEntry[]> {
  const { repo, prs, githubUser, fetchCommitAuthorLogins, log } = options;
  const host = (githubUser ?? "").trim();
  const fleetAuthors = [...(options.fleetAuthors ?? [])];
  const selected: PrBranchEntry[] = [];

  for (const pr of prs) {
    const entry: PrBranchEntry = {
      number: pr.number,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
    };
    // Worker PRs are identified by body marker (not author) so identity
    // changes don't orphan existing PRs.
    if (isWorkerPr(pr.body, pr.headRefName)) {
      selected.push(entry);
      continue;
    }

    // Issue #5691: the clone-free lanes hold an overlapping PR for this
    // loop's trial merge, so a same-repository PR from a fleet author or
    // service account is theirs to refresh even with no worker marker. A
    // fork head (or unknown ownership) and an unsafe ref stay out.
    if (
      pr.isCrossRepository === false &&
      isFleetAuthor(pr.authorLogin, fleetAuthors) &&
      isSafeGitRef(pr.headRefName)
    ) {
      selected.push(entry);
      continue;
    }

    // Cheap checks first: a non-bot, fork-headed or unattributable PR never
    // costs a commit lookup, and neither does one with no host to match.
    const login = (pr.authorLogin ?? "").trim();
    if (!isBotPrCandidate(login, pr.isCrossRepository, host)) continue;
    // The same argument-injection guard the marker route applies (Issue #12):
    // a dash-leading head ref never reaches the maintenance git commands.
    if (!isSafeGitRef(pr.headRefName)) continue;

    let commitAuthorLogins: string[];
    try {
      commitAuthorLogins = await fetchCommitAuthorLogins(repo, pr.number);
    } catch (err) {
      log(
        `[branch-update] excluded repo=${repo} prNumber=${pr.number} ` +
          `author=${sanitiseLogField(login)} reason=commit-lookup-failed ` +
          `error=${
            sanitiseLogField(err instanceof Error ? err.message : String(err))
          }`,
      );
      continue;
    }

    if (
      isHostPushedBotPr(login, pr.isCrossRepository, commitAuthorLogins, host)
    ) {
      selected.push(entry);
    }
  }

  return selected;
}

// ---------------------------------------------------------------------------
// Core decision logic
// ---------------------------------------------------------------------------

/**
 * Determine the update action for a single PR.
 *
 * Returns an action if the PR needs updating, or null if it can be skipped.
 *
 * Decision rules:
 * 1. If behind_by > 0 and the base is not behind a merge queue → needs update
 *    (reason: "behind")
 * 2. If mergeable == "CONFLICTING" → needs update (reason: "conflicting"),
 *    carrying the real behind_by. A conflict is updated even on a queued base
 *    (Issue #4424), because the queue cannot land a conflicting PR.
 * 3. Otherwise → skip (already current and no conflicts, or behind a queue
 *    that will test the PR against its future head — Issue #4424)
 */
export function decidePrUpdateAction(
  repo: string,
  pr: PrBranchEntry,
  baseBranch: string,
  behindBy: number,
  mergeableStatus: string,
  mergeQueued: boolean,
): PrBranchUpdateAction | null {
  if (behindBy > 0 && !mergeQueued) {
    return {
      repo,
      prNumber: pr.number,
      branchName: pr.headRefName,
      baseBranch,
      behindBy,
      reason: "behind",
    };
  }

  if (mergeableStatus === "CONFLICTING") {
    return {
      repo,
      prNumber: pr.number,
      branchName: pr.headRefName,
      baseBranch,
      behindBy,
      reason: "conflicting",
    };
  }

  return null;
}

/**
 * Whether a base is behind a merge queue, read once per repo and base per
 * scan (Issue #4424). A lookup that throws is treated as "not queued" — today's
 * behaviour — but never silently: it is logged at WARNING naming the repo, the
 * base and the cause, so a broken dep is seen rather than hidden.
 */
async function isQueuedBaseForScan(
  deps: PrBranchUpdateDeps,
  cache: Map<string, boolean>,
  repo: string,
  baseBranch: string,
): Promise<boolean> {
  const key = `${repo}#${baseBranch}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  let queued: boolean;
  try {
    queued = await deps.isMergeQueueBase(repo, baseBranch);
  } catch (err) {
    deps.logger.warn(
      `Merge-queue lookup for ${repo} base ${baseBranch} threw — treating the base as not queued (Issue #4424): ${
        sanitiseLogField(err instanceof Error ? err.message : String(err))
      }`,
      { repo, baseBranch },
    );
    queued = false;
  }
  cache.set(key, queued);
  return queued;
}

/**
 * Scan open PRs across all repos and determine which need updating.
 *
 * This is the decision logic only — it does not perform git operations.
 * The caller (shell or Deno orchestrator) is responsible for acting
 * on the returned actions.
 *
 * @param deps - Injectable dependencies for scanning
 * @returns Result containing scan results with actions to take
 */
export async function scanPrBranchUpdates(
  deps: PrBranchUpdateDeps,
): Promise<Result<PrBranchUpdateScanResult>> {
  const actions: PrBranchUpdateAction[] = [];
  let skippedCount = 0;
  let failedCount = 0;
  // Issue #4424: one merge-queue question per repo and base for the scan.
  const queuedBases = new Map<string, boolean>();

  if (deps.repos.length === 0) {
    deps.logger.info("No repositories configured — skipping PR branch updates");
    return { ok: true, value: { actions, skippedCount, failedCount } };
  }

  for (const repo of deps.repos) {
    if (!deps.isRepoAllowed(repo)) {
      continue;
    }

    let defaultBranch: string;
    try {
      defaultBranch = await deps.getDefaultBranch(repo);
    } catch {
      defaultBranch = "main"; // allow-hardcoded-branch — fallback after dynamic detection
    }

    let prs: PrBranchEntry[];
    try {
      prs = await deps.listPrs(repo);
    } catch {
      deps.logger.warn("Failed to list PRs for repo", { repo });
      continue;
    }

    // Issue #1807: batch fetch ahead/behind/mergeable for every PR via
    // GraphQL. On success, the map below short-circuits the per-PR REST
    // pair below; on failure (or when no batch fetcher is wired) we fall
    // through to the existing getBehindBy / getMergeableStatus path.
    let batchState: Map<number, PrBranchStateEntry> | null = null;
    if (deps.fetchBranchStateBatch && prs.length > 0) {
      try {
        batchState = await deps.fetchBranchStateBatch(repo, prs);
      } catch {
        batchState = null;
      }
    }

    for (const pr of prs) {
      const baseBranch = pr.baseRefName || defaultBranch;

      let behindBy: number;
      let mergeableStatus = "";

      const cached = batchState?.get(pr.number);
      // Issue #2702: a PR a reviewer has blocked cannot merge, so updating
      // it unblocks nothing — and the update is what moved GRQ#5032's head
      // underneath the owner's review. Behind or conflicting, it waits.
      if (cached?.reviewDecision === "CHANGES_REQUESTED") {
        skippedCount++;
        deps.logger.info(
          `PR #${pr.number} (${pr.headRefName}) has CHANGES_REQUESTED — ` +
            `no branch update until the review is answered (Issue #2702)`,
          { repo, prNumber: pr.number },
        );
        continue;
      }
      // Issue #4424: a PR behind a merge queue is not updated for being
      // behind; the queue tests it against its future head.
      const mergeQueued = await isQueuedBaseForScan(
        deps,
        queuedBases,
        repo,
        baseBranch,
      );
      if (cached) {
        behindBy = cached.behindBy;
        mergeableStatus = cached.mergeable;
      } else {
        try {
          behindBy = await deps.getBehindBy(repo, baseBranch, pr.headRefName);
        } catch (err) {
          // Issue #231: a PR that cannot even be compared must be named —
          // a bare counter hid which one failed every hour.
          failedCount++;
          deps.logger.warn(
            `PR #${pr.number} (${pr.headRefName}) ahead/behind lookup against ${baseBranch} failed — skipped this pass: ${
              err instanceof Error ? err.message : String(err)
            }`,
            { repo, prNumber: pr.number },
          );
          continue;
        }

        // Only check mergeable status when branch appears current — or, on a
        // queued base, when it is behind, since a conflict still needs a
        // merge (Issue #4424).
        if (behindBy === 0 || mergeQueued) {
          try {
            mergeableStatus = await deps.getMergeableStatus(repo, pr.number);
          } catch {
            // If we cannot determine mergeability, skip this PR
            skippedCount++;
            continue;
          }
        }
      }

      const action = decidePrUpdateAction(
        repo,
        pr,
        baseBranch,
        behindBy,
        mergeableStatus,
        mergeQueued,
      );

      if (action) {
        deps.logger.info(
          action.reason === "behind"
            ? `PR #${pr.number} (${pr.headRefName}) is ${behindBy} commit(s) behind ${baseBranch} — needs update`
            : `PR #${pr.number} (${pr.headRefName}) has merge conflicts — needs resolution`,
          { repo, prNumber: pr.number, reason: action.reason },
        );
        actions.push(action);
      } else {
        skippedCount++;
        if (mergeQueued && behindBy > 0) {
          deps.logger.info(
            `PR #${pr.number} (${pr.headRefName}) is ${behindBy} commit(s) behind ${baseBranch}, ` +
              `which is behind a GitHub merge queue — no branch update; the queue tests it against its future head (Issue #4424)`,
            { repo, prNumber: pr.number },
          );
        }
      }
    }
  }

  deps.logger.info("PR branch update scan complete", {
    actionsCount: actions.length,
    skippedCount,
    failedCount,
  });

  return { ok: true, value: { actions, skippedCount, failedCount } };
}

// ---------------------------------------------------------------------------
// Execution — Issue #1233
// ---------------------------------------------------------------------------

/**
 * Read a PR's live state, or `UNKNOWN` when it cannot be established
 * (Issue #386).
 *
 * A lookup that fails is warned about and returns `UNKNOWN`, which never
 * excuses anything: the caller proceeds with the update and still counts a
 * genuine failure as a failure.
 */
async function resolvePrLiveState(
  deps: PrBranchExecutionDeps,
  action: PrBranchUpdateAction,
): Promise<PrLiveState> {
  if (!deps.getPrState) return "UNKNOWN";
  try {
    return classifyPrLiveState(
      await deps.getPrState(action.repo, action.prNumber),
    );
  } catch (err) {
    deps.logger.warn(
      `PR #${action.prNumber} (${action.branchName}) state lookup failed — ` +
        `proceeding with the branch update: ${
          err instanceof Error ? err.message : String(err)
        }`,
      { repo: action.repo, prNumber: action.prNumber },
    );
    return "UNKNOWN";
  }
}

/**
 * Run the Issue #5691 trial merge for a behind PR that overlaps a delivered
 * fix, returning why it must be held, or undefined when the refresh may run.
 *
 * A repository setup that lost a race with another lane (Issue #394) is
 * reported as contention; any other setup failure, a conflicting trial merge
 * or a delivered-fix finding holds the PR. A conflicting trial is flagged
 * `conflicted` (Issue #5867) so the caller hands it to the merge-conflict pass
 * rather than counting it as a failure. Never throws.
 */
async function trialMergeHold(
  deps: PrBranchExecutionDeps,
  action: PrBranchUpdateAction,
): Promise<
  { contended: boolean; detail: string; conflicted?: boolean } | undefined
> {
  const trial = deps.trialMergeDeliveredFixCheck;
  if (!trial) return undefined;
  const setup = await deps.setupRepo(action.repo, deps.workDir);
  if (!setup.ok) {
    const contention = classifyCloneContention(setup.error);
    return contention
      ? {
        contended: true,
        detail: `trial merge could not run — ${
          describeCloneContention(contention)
        }`,
      }
      : {
        contended: false,
        detail:
          `trial merge could not run — repository setup: ${setup.error.message}`,
      };
  }
  let defaultBranch: string;
  try {
    defaultBranch = await deps.getDefaultBranch(action.repo);
  } catch {
    defaultBranch = "main"; // allow-hardcoded-branch — fallback after dynamic detection
  }
  try {
    const verdict = await trial({
      repoPath: setup.value,
      branchName: action.branchName,
      baseBranch: action.baseBranch,
      defaultBranch,
    });
    return verdict.ok ? undefined : {
      contended: false,
      detail: verdict.detail,
      ...(verdict.conflicted ? { conflicted: true } : {}),
    };
  } catch (err) {
    return {
      contended: false,
      detail: `trial merge could not run: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/**
 * Issue #335: count this branch's consecutive failing cycles, and at the
 * threshold file one issue naming the PR, the count and the error. A no-op
 * when no streak tracking is wired.
 */
async function recordBranchFailureStreak(
  streak: PrBranchFailureStreakDeps | undefined,
  deps: PrBranchExecutionDeps,
  action: PrBranchUpdateAction,
  error: string,
): Promise<void> {
  if (!streak) return;
  const decision = await recordPrBranchUpdateFailure({
    statePath: streak.statePath,
    cycleId: streak.cycleId,
    threshold: streak.threshold,
    ghFn: streak.ghFn,
    report: {
      repo: action.repo,
      prNumber: action.prNumber,
      branch: action.branchName,
      baseBranch: action.baseBranch,
      error,
    },
    log: (message: string) => deps.logger.warn(message),
  });
  if (decision.action === "filed") {
    deps.logger.warn(
      `PR #${action.prNumber} (${action.branchName}) branch update has ` +
        `failed on ${decision.count} consecutive cycles — escalated as ` +
        `#${decision.issueNumber}; the branch is now skipped until it ` +
        `updates cleanly (Issue #335)`,
      { repo: action.repo, prNumber: action.prNumber },
    );
  }
}

/** True when the PR is finished, so its branch update has nothing left to do. */
function isFinishedPrState(state: PrLiveState): boolean {
  return state === "MERGED" || state === "CLOSED";
}

/**
 * Execute PR branch updates for the given actions.
 *
 * For each action: set up the repo, perform the branch update (fetch,
 * checkout, rebase, force-push), and restore the default branch.
 *
 * Issue #1281: When workerId is provided, acquires a distributed lock
 * before each update and releases it afterwards. PRs that are locked
 * by another worker are skipped.
 *
 * Issue #386: the scan decides from a snapshot and the push happens up to a
 * minute later, so a PR can merge inside that window and `--force-with-lease`
 * then refuses the push with `(stale info)` — the lease working, not a
 * failure. When `getPrState` is wired, the PR's freshness is re-checked
 * immediately before the push and again after a failed update; a PR that has
 * merged or closed is counted as `mergedCount` at INFO. Every rejection
 * against a PR that is *still open* stays a `failedCount` WARNING.
 *
 * This replaces the shell-based git orchestration that previously parsed
 * pipe-delimited output from the scan phase.
 *
 * @param actions - PR branch update actions from scanPrBranchUpdates()
 * @param deps - Injectable dependencies for execution
 * @returns Result containing execution summary with per-PR details
 */
export async function executePrBranchUpdates(
  actions: PrBranchUpdateAction[],
  deps: PrBranchExecutionDeps,
): Promise<Result<PrBranchUpdateExecutionResult>> {
  let updatedCount = 0;
  let failedCount = 0;
  let conflictCount = 0;
  let lockedCount = 0;
  let contendedCount = 0;
  let suppressedCount = 0;
  let mergedCount = 0;
  const details: PrBranchUpdateDetail[] = [];

  const doAcquireLock = deps.acquireLock ?? acquireBranchUpdateLock;
  const doReleaseLock = deps.releaseLock ?? releaseBranchUpdateLock;
  const streak = deps.failureStreak;

  for (const action of actions) {
    // Issue #409: a PR that has merged or closed is settled before anything
    // else is considered — including the suppression check below. Suppression
    // short-circuits the loop, so a branch whose streak had already escalated
    // never reached the finished-PR check that Issue #386 added, and its
    // streak could never clear: no update will ever succeed on a merged PR,
    // and success was the only thing that cleared it. The escalation issue
    // then stayed open for ever describing work nobody could do — #409 is
    // exactly that, filed against PR #405's branch, which had merged.
    if (streak) {
      const settledState = await resolvePrLiveState(deps, action);
      if (isFinishedPrState(settledState)) {
        mergedCount++;
        const verb = settledState === "MERGED" ? "merged" : "closed";
        deps.logger.info(
          `PR #${action.prNumber} (${action.branchName}) is ${verb} — ` +
            `clearing its branch-update failure streak (Issue #409)`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        await clearPrBranchUpdateFailure(
          streak.statePath,
          action.repo,
          action.branchName,
          (message: string) => deps.logger.warn(message),
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "merged",
          message: `PR ${verb}; failure streak cleared`,
        });
        continue;
      }
    }

    // Issue #335: a branch that has already been escalated after repeated
    // failures is skipped rather than retried — 65 identical warnings for one
    // branch is the state this replaces. It is re-probed periodically, so a
    // branch that is fixed recovers without anyone touching the worker.
    if (streak) {
      const suppression = await checkPrBranchUpdateSuppression({
        statePath: streak.statePath,
        repo: action.repo,
        branch: action.branchName,
        cycleId: streak.cycleId,
        retryAfterSkips: streak.retryAfterSkips,
        log: (message: string) => deps.logger.warn(message),
      });
      if (suppression.suppressed) {
        suppressedCount++;
        deps.logger.info(
          `PR #${action.prNumber} (${action.branchName}) branch update skipped — ` +
            `${suppression.count} consecutive failures already escalated${
              suppression.issueNumber ? ` as #${suppression.issueNumber}` : ""
            } (Issue #335)`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "failed",
          message: `Skipped: ${suppression.count} consecutive failures ` +
            `escalated${
              suppression.issueNumber ? ` as #${suppression.issueNumber}` : ""
            }`,
        });
        continue;
      }
    }

    // Log what we're about to do
    if (action.reason === "behind") {
      deps.logger.info(
        `PR #${action.prNumber} (${action.branchName}) is ${action.behindBy} commit(s) behind ${action.baseBranch} — checking refresh eligibility...`,
        { repo: action.repo, prNumber: action.prNumber },
      );
    } else {
      deps.logger.info(
        `PR #${action.prNumber} (${action.branchName}) has merge conflicts — resolving...`,
        { repo: action.repo, prNumber: action.prNumber },
      );
    }

    // Issue #1281: Acquire distributed lock if workerId is configured
    let lockCommentId: number | undefined;
    if (deps.workerId) {
      const lockResult = await doAcquireLock({
        repo: action.repo,
        prNumber: action.prNumber,
        workerId: deps.workerId,
        // A marker-only body renders as a blank PR comment (Issue #1659),
        // and this path posted one on every cycle (Issue #2265).
        note:
          `⏫ Updating this PR's branch from \`${action.baseBranch}\` (worker ` +
          `\`${deps.workerId}\`).`,
      });

      if (!lockResult.ok || !lockResult.value.acquired) {
        const winnerId = lockResult.ok ? lockResult.value.winnerId : undefined;
        lockedCount++;
        deps.logger.info(
          `PR #${action.prNumber} (${action.branchName}) is locked by another worker${
            winnerId ? ` (${winnerId})` : ""
          } — skipping`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "failed",
          message: `Skipped: branch locked by another worker${
            winnerId ? ` (${winnerId})` : ""
          }`,
        });
        continue;
      }

      lockCommentId = lockResult.value.lockCommentId;
    }

    // Issue #386: freshness re-check at the point of action, as Issue #352
    // taught the claim path to do. The scan read this PR as behind up to a
    // minute ago; if it has merged since, the push would be refused by the
    // lease and reported as a failure it never was. Checked before the clone
    // so a finished PR costs no repository setup either.
    const preState = await resolvePrLiveState(deps, action);
    if (isFinishedPrState(preState)) {
      mergedCount++;
      const verb = preState === "MERGED" ? "merged" : "closed";
      deps.logger.info(
        `PR #${action.prNumber} (${action.branchName}) ${verb} between the ` +
          `scan and the push — nothing to do (Issue #386)`,
        { repo: action.repo, prNumber: action.prNumber },
      );
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "merged",
        message: `PR ${verb} before the branch update ran — no update needed`,
      });
      if (lockCommentId !== undefined) {
        await doReleaseLock({
          repo: action.repo,
          prNumber: action.prNumber,
          lockCommentId,
        });
      }
      continue;
    }

    // Issue #5691: GitHub's update-branch merge is server-side and never
    // passes the delivered-fix guard. A PR that overlaps a fix the base
    // delivered, shares code with it under different file names, or whose
    // overlap could not be checked keeps the GitHub refresh and every gate of
    // it, but first a local, no-push trial merge must clear the delivered-fix
    // guard. A refused trial holds the PR with the evidence; the next cycle
    // retries it. Only an independent PR (one side changed nothing the guard
    // reads) goes straight to the refresh.
    if (
      action.reason === "behind" && deps.requestReadyRefresh &&
      deps.deliveredFixOverlap
    ) {
      const overlap = await deps.deliveredFixOverlap(
        action.repo,
        action.baseBranch,
        action.branchName,
      );
      const why = describeDeliveredFixOverlap(overlap);
      if (why !== undefined) {
        const trialLine = `PR #${action.prNumber} (${action.branchName}) ` +
          `${why} — trial-merging locally before the refresh (Issue #5691)`;
        const trialContext = {
          repo: action.repo,
          prNumber: action.prNumber,
        };
        if (overlap.status !== "unknown") {
          deps.logger.info(trialLine, trialContext);
        } else {
          deps.logger.warn(trialLine, trialContext);
        }
        if (deps.trialMergeDeliveredFixCheck) {
          const held = await trialMergeHold(deps, action);
          if (held !== undefined) {
            const heldLine = `PR #${action.prNumber} (${action.branchName}) ` +
              `${why} — branch refresh held (Issue #5691): ${held.detail}`;
            if (held.contended) {
              // Issue #394: contention says nothing about the PR — INFO, and
              // never counted as a failure.
              contendedCount++;
              deps.logger.info(heldLine, {
                repo: action.repo,
                prNumber: action.prNumber,
              });
            } else if (held.conflicted) {
              // Issue #5867: a conflicting trial is an ordinary update
              // conflict — counted and warned like one, never a failure.
              conflictCount++;
              if (shouldWarnPrConflictOnce(action.repo, action.prNumber)) {
                deps.logger.warn(
                  `PR #${action.prNumber} (${action.branchName}) trial merge conflicts with ${action.baseBranch} — left untouched, needs a real merge; handed to the merge-conflict pass (Issue #4373, Issue #84, Issue #5867): ${held.detail}`,
                  { repo: action.repo, prNumber: action.prNumber },
                );
              }
              // A conflict is not a failure, so a streak recorded for this
              // branch is cleared (Issue #5867).
              if (streak) {
                await clearPrBranchUpdateFailure(
                  streak.statePath,
                  action.repo,
                  action.branchName,
                  (message: string) => deps.logger.warn(message),
                );
              }
            } else {
              failedCount++;
              deps.logger.warn(heldLine, {
                repo: action.repo,
                prNumber: action.prNumber,
              });
              recordFaultEvent(
                "catch_block_warning",
                `pr-branch-update held ${action.repo}#${action.prNumber}: ${held.detail}`,
              );
              await recordBranchFailureStreak(
                streak,
                deps,
                action,
                `Held: ${held.detail}`,
              );
            }
            details.push({
              repo: action.repo,
              prNumber: action.prNumber,
              branchName: action.branchName,
              status: held.contended
                ? "contended"
                : held.conflicted
                ? "conflict"
                : "failed",
              message: `Held: ${held.detail}`,
            });
            if (lockCommentId !== undefined) {
              await doReleaseLock({
                repo: action.repo,
                prNumber: action.prNumber,
                lockCommentId,
              });
            }
            continue;
          }
          deps.logger.info(
            `PR #${action.prNumber} (${action.branchName}) trial merge ` +
              `cleared the delivered-fix guard — requesting the refresh ` +
              `(Issue #5691)`,
            { repo: action.repo, prNumber: action.prNumber },
          );
        } else {
          deps.logger.warn(
            `PR #${action.prNumber} (${action.branchName}) ${why} — no trial ` +
              `merge is wired, so the refresh runs unchecked by the ` +
              `delivered-fix guard (Issue #5691)`,
            { repo: action.repo, prNumber: action.prNumber },
          );
        }
      }
    }

    // A plain behind update is not conflict repair. Route it through the
    // shared ready-check and per-base owner; actual conflicts keep the local
    // repair path below as the explicit exception.
    if (action.reason === "behind" && deps.requestReadyRefresh) {
      // The shared policy takes its own per-base lock on the repository's
      // oldest PR, which can be this very PR. Release this PR's lock first
      // so the policy never contends with the lane that called it.
      if (lockCommentId !== undefined) {
        await doReleaseLock({
          repo: action.repo,
          prNumber: action.prNumber,
          lockCommentId,
        });
      }
      const update = await deps.requestReadyRefresh(
        action.repo,
        action.prNumber,
        action.baseBranch,
      );
      if (update.ok) {
        updatedCount++;
        // Issue #335: one success ends the streak, as on the local path.
        if (streak) {
          await clearPrBranchUpdateFailure(
            streak.statePath,
            action.repo,
            action.branchName,
            (message: string) => deps.logger.warn(message),
          );
        }
        deps.logger.info(
          `PR #${action.prNumber} branch refresh requested under the shared ready policy`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "updated",
          message: "GitHub branch refresh requested",
        });
      } else {
        deps.logger.info(
          `PR #${action.prNumber} branch refresh skipped: ${update.error.message}`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "contended",
          message: `Refresh skipped: ${update.error.message}`,
        });
      }
      continue;
    }

    // Set up the repository
    const setupResult = await deps.setupRepo(action.repo, deps.workDir);
    if (!setupResult.ok) {
      // Issue #394: a setup that lost a race with another lane — a held git
      // lock, a worktree that could not be positioned — says nothing about
      // the PR. Named as contention and retried, never counted as a failure.
      const setupContention = classifyCloneContention(setupResult.error);
      if (setupContention) {
        contendedCount++;
        deps.logger.info(
          `PR #${action.prNumber} (${action.branchName}) branch update ` +
            `deferred — ${describeCloneContention(setupContention)}`,
          { repo: action.repo, prNumber: action.prNumber },
        );
        details.push({
          repo: action.repo,
          prNumber: action.prNumber,
          branchName: action.branchName,
          status: "contended",
          message: describeCloneContention(setupContention),
        });
        if (lockCommentId !== undefined) {
          await doReleaseLock({
            repo: action.repo,
            prNumber: action.prNumber,
            lockCommentId,
          });
        }
        continue;
      }
      failedCount++;
      // Issue #231: name the PR and the reason — the summary line only
      // carried the count, so a PR failing every pass was invisible.
      deps.logger.warn(
        `PR #${action.prNumber} (${action.branchName}) branch update failed — repository setup: ${setupResult.error.message}`,
        { repo: action.repo, prNumber: action.prNumber },
      );
      recordFaultEvent(
        "catch_block_warning",
        `pr-branch-update setup failed ${action.repo}#${action.prNumber}: ${setupResult.error.message}`,
      );
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "failed",
        message: `Setup failed: ${setupResult.error.message}`,
      });
      // Release lock on failure
      if (lockCommentId !== undefined) {
        await doReleaseLock({
          repo: action.repo,
          prNumber: action.prNumber,
          lockCommentId,
        });
      }
      continue;
    }

    const repoPath = setupResult.value;

    // Get the default branch for cleanup after update
    let defaultBranch: string;
    try {
      defaultBranch = await deps.getDefaultBranch(action.repo);
    } catch {
      defaultBranch = "main"; // allow-hardcoded-branch — fallback after dynamic detection
    }

    // Perform the branch update (fetch, checkout, rebase, push, restore)
    // Issue #1313: Pass the reason so the update function can handle
    // "conflicting" PRs that are not behind (behindBy == 0).
    const updateResult = await deps.performBranchUpdate({
      repoPath,
      branchName: action.branchName,
      baseBranch: action.baseBranch,
      defaultBranch,
      reason: action.reason,
    });

    // Issue #386: the PR can also merge while the update itself is in flight,
    // which is what the observed `(stale info)` rejection was — the lease
    // refusing a push nobody needed any more. Only asked for on failure, so a
    // clean pass costs no extra API call.
    const postState = updateResult.ok
      ? "UNKNOWN"
      : await resolvePrLiveState(deps, action);

    if (action.reason === "conflicting") {
      const source = deps.baseRefreshSource ?? "branch-update-loop";
      const finished = !updateResult.ok && isFinishedPrState(postState);
      const outcome = updateResult.ok
        ? "base-merge-allowed"
        : finished
        ? "refresh-skipped"
        : "base-merge-failed";
      const reason = updateResult.ok
        ? "genuine conflict repaired through local base merge"
        : finished
        ? `PR ${postState.toLowerCase()} during conflict repair`
        : `genuine conflict repair failed: ${updateResult.error.message}`;
      logBaseRefreshDecision({
        source,
        outcome,
        repo: action.repo,
        prNumber: action.prNumber,
        base: action.baseBranch,
        reason,
      });
      await persistBaseRefreshCounter(deps.baseRefreshCounterDir, {
        source,
        outcome,
      });
    }

    if (updateResult.ok) {
      updatedCount++;
      // Issue #335: one success ends the streak — the next failure starts
      // counting from one, so a transient failure never escalates.
      if (streak) {
        await clearPrBranchUpdateFailure(
          streak.statePath,
          action.repo,
          action.branchName,
          (message: string) => deps.logger.warn(message),
        );
      }
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "updated",
        message: updateResult.value,
      });
    } else if (isFinishedPrState(postState)) {
      // Issue #386: nothing failed. The PR finished while the update ran, so
      // the rejection (or the conflict against a base that has since taken
      // this PR's commits) describes work that no longer exists. INFO, and
      // counted apart from failedCount / conflictCount so a genuine push
      // failure is still the only thing that shows up as one.
      mergedCount++;
      const verb = postState === "MERGED" ? "merged" : "closed";
      deps.logger.info(
        `PR #${action.prNumber} (${action.branchName}) ${verb} while its ` +
          `branch update was in flight — nothing to do (Issue #386)`,
        { repo: action.repo, prNumber: action.prNumber },
      );
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "merged",
        message: `PR ${verb} mid-update — no-op; git reported: ` +
          updateResult.error.message,
      });
    } else if (
      !isPrBranchConflictError(updateResult.error) &&
      classifyCloneContention(updateResult.error) !== null
    ) {
      // Issue #394: another lane on this host moved the clone under the
      // operation — a branch it holds checked out, a git lock, unpushed
      // commits origin has never seen. `pathspec … did not match any file(s)
      // known to git` reads as "your branch is gone" and sends an operator to
      // GitHub to look for a branch that is sitting right there, so the line
      // says what actually happened. Nothing about the PR failed: it is left
      // exactly as it is, counted apart from `failedCount`, kept out of the
      // failure streak, and retried next cycle.
      const contention = classifyCloneContention(updateResult.error)!;
      contendedCount++;
      const explanation = describeCloneContention(contention);
      deps.logger.info(
        `PR #${action.prNumber} (${action.branchName}) branch update against ` +
          `${action.baseBranch} deferred — ${explanation}`,
        { repo: action.repo, prNumber: action.prNumber },
      );
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "contended",
        message: explanation,
      });
    } else if (isPrBranchConflictError(updateResult.error)) {
      // Issue #4373: the PR's changes collide with the base and the worker
      // will not pick a side. Distinct status and a loud line — this PR
      // needs a real merge, and it stays exactly as its author left it
      // until then.
      //
      // Issue #84: the hand-off now has a receiver — the Priority 1.61
      // conflict-resolution pass, which labels the PR `merge-conflict` and
      // merges the base in for real. The warning fires once per PR rather
      // than on every pass, because the label is the visible queue.
      conflictCount++;
      if (shouldWarnPrConflictOnce(action.repo, action.prNumber)) {
        deps.logger.warn(
          `PR #${action.prNumber} (${action.branchName}) conflicts with ${action.baseBranch} — left untouched, needs a real merge; handed to the merge-conflict pass (Issue #4373, Issue #84)`,
          { repo: action.repo, prNumber: action.prNumber },
        );
      }
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "conflict",
        message: updateResult.error.message,
      });
    } else {
      failedCount++;
      // Issue #231: see above — every failure names its PR and cause.
      deps.logger.warn(
        `PR #${action.prNumber} (${action.branchName}) branch update against ${action.baseBranch} failed: ${updateResult.error.message}`,
        { repo: action.repo, prNumber: action.prNumber },
      );
      recordFaultEvent(
        "catch_block_warning",
        `pr-branch-update failed ${action.repo}#${action.prNumber}: ${updateResult.error.message}`,
      );
      await recordBranchFailureStreak(
        streak,
        deps,
        action,
        updateResult.error.message,
      );
      details.push({
        repo: action.repo,
        prNumber: action.prNumber,
        branchName: action.branchName,
        status: "failed",
        message: updateResult.error.message,
      });
    }

    // Release lock after update (success or failure)
    if (lockCommentId !== undefined) {
      await doReleaseLock({
        repo: action.repo,
        prNumber: action.prNumber,
        lockCommentId,
      });
    }
  }

  deps.logger.info("PR branch update execution complete", {
    updatedCount,
    failedCount,
    conflictCount,
    lockedCount,
    suppressedCount,
    mergedCount,
    contendedCount,
  });

  return {
    ok: true,
    value: {
      updatedCount,
      failedCount,
      conflictCount,
      lockedCount,
      suppressedCount,
      mergedCount,
      contendedCount,
      details,
    },
  };
}
