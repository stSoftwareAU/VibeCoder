/**
 * PR merge-conflict resolution processor (Issue #84).
 *
 * **Merge conflicts are the worker's to resolve — never a person's.** A
 * conflicting PR is handled here end to end (replay onto the current base,
 * the deterministic rules, the resolution agent on the residue, retried
 * across cycles). No outcome of this processor may label a PR or issue
 * `needs-human` for a conflict or ask a human to merge; a path that does is
 * a bug (Issues #2214, #2226).
 *
 * This is the handler Issue #4373 deferred to and nobody implemented. The
 * branch updater refuses to side-pick a conflict — correctly, after a rebase
 * silently destroyed a PR's own changes — and hands the PR off to "the
 * PR-feedback agent or a human". PR feedback needs a review comment, CI fix
 * needs a failing check, and a CONFLICTING PR has neither, so the hand-off
 * had no receiver and PRs sat conflicting indefinitely.
 *
 * The contract this processor implements is exactly #4373's:
 *
 * - Perform a **real merge** of the base into the PR branch. Both sides'
 *   changes survive wherever both can stand — never a side-pick. Where they
 *   genuinely contradict, the agent judges and names the call file by file on
 *   the PR (Issue #2306); issue intent (Issue #1114) is the one judgement with
 *   written evidence behind it, cited where both sides' issues are known and
 *   one explicitly supersedes the other. The mechanical guards below apply
 *   either way.
 * - Before the push, check the merged tree deterministically (Issue #4616):
 *   the fast checks for the paths the merge touched run in the clone, a
 *   failing check gets bounded repair rounds from the agent, and a check that
 *   still fails, a check that cannot be run, and a budget spent before the
 *   checks finish all refuse the push so nothing lands. Only checks whose
 *   remote modules are unreachable, or whose toolchain is older than the
 *   repository needs, are left to CI and named on the PR. CI on the pushed
 *   merge stays the full gate (Issue #2306): a conflicting PR has had none at
 *   all, so that is often the first time its tests meet current base code.
 * - Push without force, so every commit on the PR survives.
 * - Comment on the PR describing what was merged.
 *
 * The pass is bounded, and every attempt ends visibly (Issue #395): the
 * attempt is recorded on the PR *before* the merge runs, and each outcome —
 * merged or failed — posts its own conclusion marker. An attempt that opened
 * and never concluded was disrupted rather than judged, so it does not spend
 * the budget; the next attempt says so loudly on the PR. The final
 * *concluded* failure hands the PR to abandon-and-redo (Issue #1115) instead
 * of retrying forever — never to a human (Issue #3032).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { resolveRepoCredentials } from "./repo_credentials.ts";
import type { Logger, RepoConfig, Result } from "../types.ts";
import type { WorkerDeps } from "./issue_worker_wiring.ts";
import {
  createMergeConflictReplyReader,
  runMergeConflictAgent,
} from "./merge_conflict_agent.ts";
import { protectiveStopOf } from "./protective_stop.ts";
import { endHandlerLandingStep } from "./handler_watchdog.ts";
import { redactSecrets } from "./secret_redaction.ts";
import type { RunStats } from "./run_stats.ts";
import { isMilestoneHead } from "./gated_head_guard.ts";
import {
  type ConflictTakeoverDeps,
  type ConflictTakeoverOutcome,
  type ConflictTakeoverPr,
  runConflictTakeover,
} from "./conflict_takeover.ts";
import { assertNever } from "./assert_never.ts";
import { isRuleViolationPush } from "./milestone_sync_pr.ts";
import { preparePrBranch } from "./pr_branch_preparation.ts";
import {
  type HeartbeatHandle,
  startHeartbeat,
  stopHeartbeat,
} from "./heartbeat.ts";
import {
  acquireBranchUpdateLock,
  type BranchLockRenewalHandle,
  releaseBranchUpdateLock,
  startBranchUpdateLockRenewal,
} from "./pr_branch_lock.ts";
import {
  assertPushTargetAllowed,
  prBaseCompareRef,
  resolveRepairPreFlightSpec,
} from "./git_push.ts";
import { buildPushArgs } from "./git_ref_args.ts";
import { appendRunIdTrailer, getRunId } from "./run_id.ts";
import { runPrBodySync, syncPrBodyFromSummary } from "./pr_body_sync.ts";
import {
  classifyRepairDelta,
  dismissStaleApprovalsWithRetry,
  readPushedHead,
} from "./repair_delta_review.ts";
import { fetchIssueCommentPages } from "./issue_comment_pages.ts";
import { partitionConflictComments } from "./conflict_marker_trust.ts";
import {
  decideLadderRung,
  type LadderDecision,
  parseLadderState,
} from "./conflict_verdict_ladder.ts";
import {
  commentsAfterConflictPark,
  CONFLICT_RESOLUTION_BUDGET,
  conflictAttemptMarker,
  conflictFailedMarker,
  type ConflictLadderRung,
  conflictNudgeMarker,
  conflictResolvedMarker,
  conflictRungFailedMarker,
  isConflictHeadSha,
  readResolutionAttempts,
  spentConflictAttempts,
} from "./merge_conflict_markers.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import { ensureHistoryDepth } from "./git_history.ts";
import {
  type ConflictStageTimer,
  createConflictStageTimer,
  currentHost,
  formatStageTimings,
} from "./conflict_stage_timer.ts";
import { BOTH_INSERTED_RULE_NAME } from "./both_inserted_conflict_rule.ts";
import { verifyMergeBeforePush } from "./merge_fast_checks.ts";
import {
  applyDependencyConflictRules,
  type DependencyRuleApplier,
  type ResolvedConflictFile,
} from "./dependency_conflict_apply.ts";
import type { DependencyDecision } from "./dependency_conflict_decisions.ts";
import {
  type ConflictIssueContext,
  gatherConflictIssueContext,
} from "./conflict_issue_context.ts";
import {
  buildConsultedIssuesSection,
  buildIntentOverrideSection,
  parseIntentOverrides,
} from "./conflict_intent_audit.ts";
import {
  abandonAndRestart,
  type AbandonRestartOutcome,
  type AbandonRestartRequest,
  describeExhaustedRoute,
  exhaustedEscalationRoute,
  requeueLabelName,
} from "./conflict_abandon_restart.ts";
import {
  abandonAndRebuildMilestone,
  describeMilestoneRebuild,
  type MilestoneRebuildOutcome,
  type MilestoneRebuilt,
} from "./conflict_milestone_rebuild.ts";
import {
  clearMergeConflictLabel,
  DEFAULT_MAX_DISRUPTED_ATTEMPTS,
  hasExhaustedConflictAttempts,
  isConflictAttemptDue,
  recordConflictDecision,
} from "./pr_merge_conflict_scan.ts";
import { isFleetAuthor } from "./fleet_authors.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The conflicting PR to resolve. */
export interface MergeConflictInput {
  /** Repository in `owner/repo` format. */
  repo: string;
  /** PR number. */
  prNumber: number;
  /** Head branch name. */
  branchName: string;
  /** Base branch the PR targets. */
  baseBranch: string;
  /** Attempts that reached a conclusion — what spends the budget. */
  attemptCount: number;
  /**
   * Attempts disrupted before they concluded (Issue #395). Surfaced on the
   * PR so a silent stall cannot masquerade as a quiet queue.
   */
  disruptedCount?: number;
}

/** Outcome of one conflict-resolution attempt. */
export interface MergeConflictResult {
  /** Whether the attempt ran (false when the PR was locked or gone). */
  processed: boolean;
  /** Whether a merge was pushed to the PR branch. */
  merged: boolean;
  /** Whether the attempt escalated the PR to a human. */
  escalated: boolean;
  /** Human-readable summary. */
  summary: string;
  /**
   * Explicitly `false` when this pass opened an attempt and then withdrew it:
   * the watchdog SIGTERMed the agent because the cycle ended (Issue #1693), a
   * repository ruleset refused the push (Issue #1772), the provider refused
   * the agent run (Issue #2613), the pre-push gate was deferred, or a
   * protective stop ended the agent (Issue #5626). None is the PR's fault, so
   * the attempt marker is deleted and the PR's budget is untouched. Absent everywhere else — those paths either concluded their
   * attempt or never opened one.
   */
  attemptCharged?: boolean;
  /**
   * Explicitly `true` when the withdrawal happened because **the run itself**
   * was ending (Issue #1693), the provider refused the agent run (Issue
   * #2613), the pre-push gate was deferred, or a protective stop ended it
   * (Issue #5626: the guest-memory floor or the host-disk park) — the
   * withdrawals the drain must stop on. Taking the next PR would open an attempt marker and withdraw it
   * again, or start an agent into the same low memory or full disk. Kept apart
   * from {@link MergeConflictResult.attemptCharged}
   * (Issue #1772): a ruleset refusal is also uncharged, but it says nothing
   * about the run's remaining time, so the drain carries on to the next PR.
   */
  runEnded?: boolean;
  /**
   * The stale-verdict ladder rung this pass ran (Issues #2272, #2278, #2280,
   * #2842).
   *
   * Set only when GitHub's `CONFLICTING` verdict turned out to be stale — the
   * base was already an ancestor of the PR head — so no merge was attempted
   * and no attempt was opened. Both rungs are reachable.
   */
  rung?: "nudge" | "abandon";
}

/** Dependencies for {@link processMergeConflict}. */
export interface MergeConflictProcessorDeps {
  /** Logger for diagnostic output. */
  logger: Logger;
  /** Worker deps for cross-cutting concerns. */
  deps: WorkerDeps;
  /** Working directory — the target repo checkout. */
  workDir: string;
  /** Test seam: back-off sleep between stale-approval dismissal retries (Issue #5843); unset uses the real back-off. */
  staleApprovalSleep?: (ms: number) => Promise<void>;
  /**
   * The `WORK_DIR` root where heartbeat and marker state files live — never a
   * clone (Issue #1660).
   *
   * Kept separate from {@link MergeConflictProcessorDeps.workDir}, which is the
   * clone every git and agent `cwd` uses. It cannot be derived from the clone's
   * parent: a lane worktree sits at `<workRoot>/worktrees/<lane>/<repo>`, so
   * `dirname` names the lane, not the root.
   */
  workRoot: string;
  /** Custom repo-specific instructions. */
  customInstructions?: string;
  /** Claude hard timeout in seconds. */
  claudeTimeout?: number;
  /** Silence watchdog in seconds (Issue #1825). */
  claudeNoOutputTimeout?: number;
  /** Maximum rate-limit retries. */
  maxRateLimitRetries?: number;
  /** Unique worker identity for the cross-host PR lock. */
  workerId?: string;
  /** Attempts allowed before the PR goes to abandon-and-redo (default 3, shared across passes). */
  maxAttempts?: number;
  /** Per-repo config, used to resolve the pre-flight push gate. */
  repoConfigs?: Record<string, RepoConfig>;
  /** Override the prompts directory (tests). */
  promptsDir?: string;
  /** Injectable lock acquisition. Defaults to {@link acquireBranchUpdateLock}. */
  acquireLockFn?: typeof acquireBranchUpdateLock;
  /** Injectable lock release. Defaults to {@link releaseBranchUpdateLock}. */
  releaseLockFn?: typeof releaseBranchUpdateLock;
  /**
   * Injectable lock renewal. Defaults to
   * {@link startBranchUpdateLockRenewal}.
   */
  startLockRenewalFn?: typeof startBranchUpdateLockRenewal;
  /** Renewal interval in milliseconds (tests). */
  lockRenewalIntervalMs?: number;
  /**
   * Injectable deterministic dependency-rule pass (Issue #466). Defaults to
   * {@link applyDependencyConflictRules}.
   */
  applyDependencyRulesFn?: DependencyRuleApplier;
  /**
   * Injectable originating-issue gather (Issue #1114). Defaults to
   * {@link gatherConflictIssueContext}.
   */
  gatherIssueContextFn?: typeof gatherConflictIssueContext;
  /**
   * Injectable abandon-and-restart rung (Issue #1115) — what the final
   * concluded failure tries once the attempt budget is spent. Defaults to
   * {@link abandonAndRestart}.
   */
  abandonRestartFn?: (
    request: AbandonRestartRequest,
  ) => Promise<AbandonRestartOutcome>;
  /**
   * Injectable milestone-redo rung (Issue #3035) — the route the abandon
   * rung takes for a `milestone/**` head instead of {@link abandonRestartFn}.
   * Defaults to {@link abandonAndRebuildMilestone}.
   */
  milestoneRebuildFn?: (
    request: AbandonRestartRequest,
  ) => Promise<MilestoneRebuildOutcome>;
  /**
   * Fleet logins whose marker comments count (Issue #1247), passed through to
   * the abandon rung.
   *
   * Left empty, a restart claim on the originating issue cannot be
   * attributed, so the rung declines and the conflict rests at this head,
   * recorded on the PR — loud and non-destructive, never a silent close and
   * never a human asked (Issue #3032).
   */
  trustedAuthors?: readonly string[];
  /**
   * The host named on every stage-timings line (Issue #2308). Defaults to
   * {@link currentHost}; tests inject a fixed name.
   */
  hostFn?: () => string;
  /**
   * The clock the stage timings are measured against (Issue #2308). Defaults
   * to `Date.now`; tests inject a counter so an assertion on a stage's
   * seconds never reads a wall clock.
   */
  nowMsFn?: () => number;
  /**
   * Override the PR body refresh after a successful push (Issue #3089).
   * Injected by tests; production leaves it undefined and gets
   * {@link syncPrBodyFromSummary}.
   */
  syncPrBodyFn?: typeof syncPrBodyFromSummary;
  /**
   * Configured worker name, used in the refreshed PR body's footer
   * (Issue #3089). Omitted → empty string.
   */
  workerName?: string;
  /**
   * The run's resolved worker GitHub login, used as the refreshed PR body's
   * footer fallback (Issue #3089). Omitted → falls back to `GITHUB_USER`.
   */
  githubUser?: string;
  /**
   * The two resolvers the conflict takeover needs for a `milestone/**` head
   * (Issue #3031). Production binds them in `run_core_production_deps.ts`.
   * Absent on a milestone head is a configuration error, reported loudly.
   */
  takeoverResolvers?: Pick<
    ConflictTakeoverDeps,
    "resolveViaLadder" | "resolveOnFixBranch"
  >;
  /** The takeover run. Defaults to {@link runConflictTakeover}; tests inject it. */
  takeoverFn?: (
    pr: ConflictTakeoverPr,
    deps: ConflictTakeoverDeps,
  ) => Promise<ConflictTakeoverOutcome>;
  /**
   * Handler deadline, handed to the takeover so a cycle that cannot cover an
   * agent run declines with no marker (Issue #3031).
   */
  deadlineEpochMs?: number;
  /**
   * Injectable pre-push verification (Issue #4616), run on the merged tree
   * before anything is pushed. Defaults to {@link verifyMergeBeforePush};
   * tests inject it. The milestone takeover does not use it.
   */
  verifyMergeBeforePushFn?: typeof verifyMergeBeforePush;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

/** Minimal git runner surface this processor needs. */
type GitRunner = WorkerDeps["git"]["runGitCommand"];

interface GitOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a git command, folding a spawn failure into a non-zero exit so no
 * caller can mistake "could not run git" for "git said nothing was wrong"
 * (fail loud — Issue #3234).
 */
async function git(
  run: GitRunner,
  args: string[],
  cwd: string,
): Promise<GitOutcome> {
  const result = await run(args, { cwd });
  if (!result.ok) {
    return { code: 1, stdout: "", stderr: result.error.message };
  }
  return result.value;
}

/**
 * Log this attempt's stage timings and render them for the PR comment
 * (Issue #2308).
 *
 * One call site produces both sinks, so the comment and the structured log
 * record can never disagree about what the attempt spent where.
 *
 * @param input - The PR the attempt ran against
 * @param processorDeps - Logger and the host seam
 * @param timer - The attempt's timer
 * @returns The rendered timings line, ready to append to a conclusion comment
 */
function recordStageTimings(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  timer: ConflictStageTimer,
): string {
  const host = (processorDeps.hostFn ?? currentHost)();
  const timings = timer.report();
  processorDeps.logger.info("Merge-conflict stage timings", {
    repo: input.repo,
    prNumber: input.prNumber,
    host,
    timings,
  });
  return formatStageTimings(timings, host);
}

/** Paths git still reports as unmerged. */
export function parseUnmergedPaths(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim()).filter((line) =>
    line.length > 0
  );
}

/**
 * Whether the resolution left conflict markers in the files it resolved.
 *
 * Scoped to `paths` — the files this merge actually conflicted in — and never
 * the whole tree (Issue #584). A tree-wide grep fails on any repository that
 * legitimately contains marker-shaped lines: GRQ carries
 * `docs/JSON_Merge_Conflict_Prevention.md`, a document *about* merge
 * conflicts, whose worked example opens `<<<<<<< Updated upstream`. Every
 * conflict in that repository was therefore rejected after a correct
 * resolution — the deterministic lock rules resolved `deno.lock`, and the
 * guard then aborted the merge over a documentation file nothing had touched.
 *
 * `git grep` exits 1 when nothing matches, so a zero exit with output is
 * the only "markers remain" signal. An empty `paths` means nothing was
 * resolved, so there is nothing to check.
 */
async function hasConflictMarkers(
  run: GitRunner,
  cwd: string,
  paths: readonly string[],
): Promise<boolean> {
  if (paths.length === 0) return false;
  const result = await git(run, [
    "grep",
    "-l",
    "-I",
    "-E",
    "^(<<<<<<<|>>>>>>>) ",
    "--",
    ...paths,
  ], cwd);
  return result.code === 0 && result.stdout.trim().length > 0;
}

/**
 * The sha `rev-parse` reports for a revision, or `null` when it reports none.
 *
 * A failure is logged at warn rather than thrown: every caller here uses the
 * sha to *detect* a fault (a merge that moved nothing, a nudge that committed
 * nothing), and an unreadable HEAD is not itself that fault. It is never
 * silent — a caller that cannot compare says so and declines the check.
 */
async function readSha(
  run: GitRunner,
  cwd: string,
  revision: string,
  logger: Logger,
  repo: string,
): Promise<string | null> {
  const result = await git(run, ["rev-parse", revision], cwd);
  const sha = result.stdout.trim().toLowerCase();
  if (result.code !== 0 || !isConflictHeadSha(sha)) {
    logger.warn(
      "Could not read a git object name for the merge-conflict pass",
      {
        repo,
        revision,
        detail: result.stderr.trim() || result.stdout.trim(),
      },
    );
    return null;
  }
  return sha;
}

/** The sha `HEAD` points at, or `null` when it cannot be read. */
function readHeadSha(
  run: GitRunner,
  cwd: string,
  logger: Logger,
  repo: string,
): Promise<string | null> {
  return readSha(run, cwd, "HEAD", logger, repo);
}

/** Abort an in-progress merge, leaving the branch exactly as its author had it. */
async function abortMerge(run: GitRunner, cwd: string): Promise<void> {
  await git(run, ["merge", "--abort"], cwd);
}

/**
 * Abort any merge in progress, then restore the local branch to the tip this
 * attempt started from (Issue #4616).
 *
 * Used when the pre-push verification refuses or is cut short, so the merge
 * commit a clean merge left locally, or a repair commit the agent made, is not
 * kept on the branch. `merge --abort` cannot remove a clean merge's commit,
 * since no merge is in progress by then.
 *
 * What is destroyed is only the commits made after `headBeforeMerge` in this
 * attempt. That tip is where the attempt began, so nothing before it is
 * dropped. Those commits were never pushed and nothing outside this attempt
 * refers to them. origin's copy of the branch is never written, and the next
 * attempt checks the branch out at origin's tip anyway (preparePrBranch). The
 * reset is skipped when HEAD already sits at `headBeforeMerge`.
 *
 * @param run - The git runner
 * @param cwd - The clone the attempt runs in
 * @param headBeforeMerge - The tip the attempt started from
 * @param logger - Logger for an unreadable HEAD
 * @param repo - Repository, for the log record
 * @returns The reason the local branch could not be restored, or `undefined`
 */
async function discardLocalMerge(
  run: GitRunner,
  cwd: string,
  headBeforeMerge: string,
  logger: Logger,
  repo: string,
): Promise<string | undefined> {
  await abortMerge(run, cwd);
  const head = await readHeadSha(run, cwd, logger, repo);
  if (head === headBeforeMerge) return undefined;
  const reset = await git(
    run,
    ["reset", "--hard", headBeforeMerge],
    cwd,
  );
  if (reset.code === 0) return undefined;
  const detail = reset.stderr.trim() || reset.stdout.trim() ||
    `git exited ${reset.code}`;
  return `could not restore the local branch to ${headBeforeMerge}: ${detail}`;
}

// ---------------------------------------------------------------------------
// Comment helpers
// ---------------------------------------------------------------------------

/**
 * Body of the comment that records an attempt before it runs.
 *
 * When earlier attempts were disrupted rather than judged, the comment says
 * so (Issue #395) — the silence on GRQ#4408/#4409 after "attempt 1 of 2" is
 * exactly the state this makes visible.
 */
export function buildAttemptComment(
  attemptNumber: number,
  maxAttempts: number,
  baseBranch: string,
  headSha: string,
  disruptedCount: number = 0,
): string {
  const lines = [
    conflictAttemptMarker(attemptNumber, "ladder", headSha),
    `🔀 **Merge-conflict resolution — attempt ${attemptNumber} of ${maxAttempts}**`,
    "",
    `This PR conflicts with \`${baseBranch}\`, so no CI can run on it. The ` +
    "worker is merging the base branch in for real — both sides' changes " +
    "survive wherever both can stand, and each judgement call is named file " +
    "by file in the conclusion comment. Before it pushes, the worker runs the " +
    "fast checks on the packages the merge touched (Issue #4616); CI on the " +
    "pushed merge is the full gate (Issue #2306).",
  ];

  if (disruptedCount > 0) {
    lines.push(
      "",
      `⚠️ **${disruptedCount} earlier attempt(s) were disrupted** — they ` +
        "opened an attempt and never reported a conclusion, so the conflict " +
        "was never judged. A disrupted attempt does not spend the " +
        `${maxAttempts}-attempt budget; after ` +
        `${DEFAULT_MAX_DISRUPTED_ATTEMPTS} disruptions this PR is handed to ` +
        "a human instead.",
    );
  }

  return lines.join("\n");
}

/**
 * One dependency decision, in a form a reviewer can audit without the diff.
 *
 * The rules pick the higher published version per dependency key — a
 * documented carve-out from the never-side-pick contract — so the comment
 * states both sides' specifiers and which one is now in the tree.
 */
export function describeDependencyDecision(
  decision: DependencyDecision,
  baseBranch: string,
  branchName: string,
): string {
  const name = decision.key === null ? "a line" : `\`${decision.key}\``;
  const { ours, theirs, kept } = decision;

  if (kept === null) {
    return `  - ${name}: dropped (\`${branchName}\`: ${
      ours ?? "absent"
    }, \`${baseBranch}\`: ${theirs ?? "absent"})`;
  }
  if (ours === null) {
    return `  - ${name}: \`${kept}\` — added by \`${baseBranch}\``;
  }
  if (theirs === null) {
    return `  - ${name}: \`${kept}\` — kept from \`${branchName}\`, which ` +
      `\`${baseBranch}\` does not carry`;
  }
  if (kept === theirs) {
    return `  - ${name}: \`${ours}\` → \`${kept}\` (taken from \`${baseBranch}\`)`;
  }
  return `  - ${name}: \`${kept}\` kept from \`${branchName}\` ` +
    `(\`${baseBranch}\` had \`${theirs}\`)`;
}

/**
 * The section naming what the deterministic rules resolved (Issue #466).
 *
 * Empty when the rules resolved nothing, so a conflict the agent handled alone
 * produces exactly the comment it produced before.
 */
export function buildRuleResolutionSection(
  ruleResolved: readonly ResolvedConflictFile[],
  baseBranch: string,
  branchName: string,
): string[] {
  if (ruleResolved.length === 0) return [];

  const lines = [
    "",
    "**Resolved by deterministic rule — no AI decision was involved for " +
    "these files:**",
    "",
  ];
  for (const file of ruleResolved) {
    if (file.kind === "lock") {
      lines.push(
        `- \`${file.path}\` — never text-merged; regenerated from the merged ` +
          `manifest with \`${file.resolvedBy}\``,
      );
      continue;
    }
    if (file.resolvedBy === BOTH_INSERTED_RULE_NAME) {
      // Not a dependency decision at all (Issue #1768): both sides only added
      // to this file, so the per-dependency wording below would describe a
      // pick that was never made.
      lines.push(
        `- \`${file.path}\` (rule \`${file.resolvedBy}\`) — both sides only ` +
          `added to this file, so both additions were kept, ` +
          `\`${baseBranch}\`'s first`,
      );
      continue;
    }
    lines.push(`- \`${file.path}\` (rule \`${file.resolvedBy}\`)`);
    if (file.decisionsUnattributed) {
      lines.push(
        "  - the per-dependency decisions could not be attributed — review " +
          "this file in the diff",
      );
      continue;
    }
    if (file.decisions.length === 0) {
      lines.push("  - both sides agreed on every dependency in the conflict");
      continue;
    }
    for (const decision of file.decisions) {
      lines.push(describeDependencyDecision(decision, baseBranch, branchName));
    }
  }
  if (
    ruleResolved.some((file) => file.resolvedBy !== BOTH_INSERTED_RULE_NAME)
  ) {
    lines.push(
      "",
      "Per dependency key the higher published version wins and every other " +
        "entry from both sides survives, so nothing either branch changed was " +
        "dropped. Audit the picks above rather than in the diff.",
    );
  }
  return lines;
}

/**
 * Body of the comment posted when the merge lands.
 *
 * The agent's own reply is carried verbatim, so the `Judgement:` line it wrote
 * for each conflicted file lands on the PR (Issue #2306). When it settled a
 * conflict on issue intent (Issue #1114) the comment names each override —
 * both issue numbers, the file, and what was superseded — and flags any the
 * worker's own issue context cannot corroborate as an unverified judgement.
 * That flag replaced a refusal: aborting such a merge cost the attempt and
 * left the PR conflicting, which helped nobody.
 *
 * The local-checks section names what the pre-push verification ran on the
 * merged tree, what it left to CI, and any repair rounds (Issue #4616). It is
 * omitted when nothing ran and nothing was left to CI.
 *
 * The stage timings ride at the bottom (Issue #2308), so the twenty minutes
 * an attempt took are accounted for on the attempt's own conclusion.
 */
export function buildResolvedComment(
  baseBranch: string,
  branchName: string,
  headSha: string,
  detail?: string,
  ruleResolved: readonly ResolvedConflictFile[] = [],
  issueContext?: ConflictIssueContext | null,
  timings?: string,
  localChecks?: {
    ran: readonly string[];
    leftToCi: readonly string[];
    repairRounds: number;
  },
): string {
  const body = detail && detail.trim().length > 0
    ? detail.trim()
    : `Merged \`${baseBranch}\` into \`${branchName}\` and pushed the result.`;
  return [
    `${
      conflictResolvedMarker("ladder", headSha)
    }\n✅ **Merge conflict resolved**`,
    "",
    body,
    ...buildIntentOverrideSection(parseIntentOverrides(detail), issueContext),
    ...buildRuleResolutionSection(ruleResolved, baseBranch, branchName),
    ...buildLocalChecksSection(localChecks),
    ...buildStageTimingSection(timings),
  ].join("\n");
}

/**
 * The "Local checks before push" section of the resolved comment (Issue
 * #4616).
 *
 * The check labels and the reasons a check was left to CI come from the
 * repository's own tooling output, so they are rendered inert (Issue #2260).
 *
 * @param checks - What the pre-push verification ran, left and repaired
 * @returns The lines to append, or none when nothing ran and nothing was left
 */
function buildLocalChecksSection(
  checks:
    | {
      ran: readonly string[];
      leftToCi: readonly string[];
      repairRounds: number;
    }
    | undefined,
): string[] {
  if (checks === undefined) return [];
  if (checks.ran.length === 0 && checks.leftToCi.length === 0) return [];

  const inert = (text: string): string => neutraliseAgentMarkers(text).text;
  const lines = ["", "**Local checks before push:**", ""];
  if (checks.ran.length > 0) {
    lines.push(
      "Ran on the merged tree:",
      ...checks.ran.map((label) => `- ${inert(label)}`),
    );
  }
  if (checks.leftToCi.length > 0) {
    if (checks.ran.length > 0) lines.push("");
    lines.push(
      "Left to CI:",
      ...checks.leftToCi.map((reason) => `- ${inert(reason)}`),
    );
  }
  if (checks.repairRounds > 0) {
    lines.push(
      "",
      `Repair rounds the agent spent on failing checks: ${checks.repairRounds}.`,
    );
  }
  return lines;
}

/**
 * The stage-timings block both PR conclusion comments carry (Issue #2308).
 *
 * @param timings - The rendered line, or undefined when nothing was timed
 * @returns The lines to append, or none at all
 */
function buildStageTimingSection(timings?: string): string[] {
  if (!timings || timings.trim().length === 0) return [];
  return ["", timings.trim()];
}

/**
 * Body of the comment posted when an attempt is judged and fails (Issue
 * #395).
 *
 * This is the conclusion that turns an opened attempt into a spent one. Its
 * absence is what makes a disrupted attempt detectable on a later scan, so it
 * must be posted for every judged failure — including the last one, which is
 * also what the attempt budget is counted against when it goes to
 * abandon-and-redo (Issue #3032).
 */
export function buildFailedComment(
  attemptNumber: number,
  maxAttempts: number,
  baseBranch: string,
  headSha: string,
  failureDetail: string,
  conflictedFiles: readonly string[],
  timings?: string,
): string {
  const files = conflictedFiles.length > 0
    ? ["", "Conflicted files:", ...conflictedFiles.map((f) => `- \`${f}\``)]
    : [];
  return [
    conflictFailedMarker(attemptNumber, "ladder", headSha),
    `❌ **Merge-conflict resolution — attempt ${attemptNumber} of ${maxAttempts} failed**`,
    "",
    `Merging \`${baseBranch}\` in did not produce a mergeable branch: ` +
    `${failureDetail}`,
    ...files,
    "",
    "The branch was left exactly as its author pushed it — the worker never " +
    "side-picks a conflict (Issue #4373), so no change has been lost.",
    ...buildStageTimingSection(timings),
  ].join("\n");
}

/**
 * Message of the empty commit the nudge rung pushes (Issues #2272, #2278).
 *
 * It names the base sha the ancestry check found, so a reader can verify the
 * claim from the commit alone, and carries the `Vibe-Coder-Run-Id` trailer the
 * pre-commit gate requires of every worker-authored commit.
 */
export function buildNudgeCommitMessage(
  baseBranch: string,
  baseSha: string,
  runId: string,
): string {
  return appendRunIdTrailer(
    [
      "chore: nudge GitHub to recompute this PR's merge status (Issue #2272)",
      "",
      `GitHub reports this PR as CONFLICTING, but \`origin/${baseBranch}\` ` +
      `(${baseSha}) is already an ancestor of the PR head — the base's ` +
      "changes are all present and there is nothing left to merge, so the " +
      "verdict is stale.",
      "",
      "This commit is empty. It changes no file; it only moves the head so " +
      "GitHub recomputes mergeability. Safe to ignore.",
    ].join("\n"),
    runId,
  );
}

/**
 * Body of the comment the nudge rung posts (Issues #2272, #2278).
 *
 * Carries {@link conflictNudgeMarker} for the **new** head, which is what
 * bounds the rung to one nudge per head: the next scan reads that marker back
 * and climbs to the abandon rung instead of nudging again.
 */
export function buildNudgeComment(
  baseBranch: string,
  baseSha: string,
  previousHead: string,
  newHead: string,
): string {
  return [
    conflictNudgeMarker(newHead),
    "🔁 **Stale merge verdict — nudged GitHub to recompute it**",
    "",
    `GitHub reports this PR as \`CONFLICTING\`, but \`origin/${baseBranch}\` ` +
    `(\`${baseSha}\`) is **already an ancestor** of the head this PR was at ` +
    `(\`${previousHead}\`). The base's changes are all present, so there is ` +
    "nothing for the resolver to merge — the verdict is stale, not the branch.",
    "",
    "So instead of merging, the worker pushed one **empty commit** — no file " +
    "changes, no `--force`, every existing commit intact — to move the head " +
    `to \`${newHead}\`, which is what makes GitHub recompute the verdict.`,
    "",
    "No resolution attempt was opened or spent on this (Issue #2272).",
  ].join("\n");
}

/**
 * Body of the comment posted when a ladder rung ran at a head and did not
 * finish (Issues #2279, #2280).
 *
 * Carries {@link conflictRungFailedMarker} for the head it failed at, which is
 * what lets the next scan climb past the rung rather than retry it for ever.
 */
export function buildRungFailedComment(
  rung: ConflictLadderRung,
  head: string,
  reason: string,
  branchNote?: string,
): string {
  const where = branchNote ??
    `The branch is at \`${head}\` — the head GitHub judged — so nothing on ` +
      "it has been changed or lost.";
  // `abandon` is the ladder's last rung, so there is nothing above it to climb
  // to: the next scan waits at this head until the head or the base moves,
  // which restarts the ladder at a real merge attempt (Issue #2280).
  const next = rung === "abandon"
    ? `The ladder has no rung above this one, so the next scan waits at ` +
      `\`${head}\` rather than repeating it — a later push, or a base that ` +
      "moves, starts the ladder again at a real merge attempt."
    : "The next scan climbs to the following rung rather than repeating this " +
      "one.";
  return [
    conflictRungFailedMarker(rung, head),
    // The marker keeps the `rebase` id so markers already on threads still
    // read back; the heading names what the rung does now (Issue #2806).
    `⚠️ **Stale merge verdict — the \`${
      rung === "rebase" ? "merge" : rung
    }\` rung did not complete**`,
    "",
    // The reason quotes git's own output, and a fork chooses its branch name
    // — so a marker-shaped string can reach this body. Render it inert
    // (Issue #2260): a forged rung marker here would be read back as the
    // fleet's own ladder memory.
    neutraliseAgentMarkers(reason).text,
    "",
    `${where} ${next}`,
    "",
    "No resolution attempt was opened or spent on this (Issue #2272).",
  ].join("\n");
}

/**
 * The comment id GitHub's own URL names, or `null` when it names none.
 *
 * `gh pr comment` prints the new comment's URL, which ends
 * `#issuecomment-<id>`. That id is what lets the attempt comment be amended
 * later with the issues consulted (Issue #1114) instead of being followed by a
 * second comment.
 */
export function parseCommentId(output: string | undefined): number | null {
  const match = /#issuecomment-(\d+)/.exec(output ?? "");
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function postPrComment(
  deps: WorkerDeps,
  repo: string,
  prNumber: number,
  body: string,
): Promise<number | null> {
  const output = await deps.github.runGhCommand([
    "pr",
    "comment",
    String(prNumber),
    "--repo",
    repo,
    "--body",
    body,
  ]);
  return parseCommentId(output);
}

/**
 * Record on the attempt which issues were consulted (Issue #1114).
 *
 * The attempt comment is posted *before* the merge starts — that ordering is
 * what makes a disrupted attempt detectable (Issue #395) — and the conflicted
 * paths are not known until after it. The consulted issues are therefore
 * appended to that same comment once the gather has run and before the agent
 * is asked anything, so the record survives a resolution that then fails: a
 * reader can tell "consulted and still contradictory" from "never looked".
 *
 * When the comment cannot be amended the section is posted on its own rather
 * than dropped — the audit record must exist either way.
 */
async function recordConsultedIssues(
  processorDeps: MergeConflictProcessorDeps,
  repo: string,
  prNumber: number,
  attemptCommentId: number | null,
  attemptBody: string,
  issueContext: ConflictIssueContext | null,
): Promise<void> {
  const { deps, logger } = processorDeps;
  const section = buildConsultedIssuesSection(issueContext);

  if (attemptCommentId !== null) {
    try {
      await deps.github.runGhCommand([
        "api",
        "-X",
        "PATCH",
        `repos/${repo}/issues/comments/${attemptCommentId}`,
        "-f",
        `body=${[attemptBody, "", ...section].join("\n")}`,
      ]);
      return;
    } catch (err) {
      logger.warn(
        "Could not amend the merge-conflict attempt comment — posting the " +
          "issues consulted separately",
        {
          repo,
          prNumber,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  try {
    await postPrComment(deps, repo, prNumber, section.join("\n"));
  } catch (err) {
    logger.error("Failed to record the issues consulted for the conflict", {
      repo,
      prNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Record the cost of one conflict-fix agent run (Issue #4153).
 *
 * `cycle` is the head the attempt opened against, so a replay of the same
 * unresolved conflict and the same attempt writes one event. A ledger fault
 * is logged and does not fail the resolution: the cost record is not the
 * merge.
 */
async function recordConflictFollowOn(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  cycle: string,
  attempt: number,
  runStats: readonly (RunStats | undefined)[],
): Promise<void> {
  const { repo, prNumber } = input;
  try {
    await processorDeps.deps.infrastructure.recordPrFollowOn({
      workDir: processorDeps.workRoot,
      repo,
      prNumber,
      followOn: "merge_conflict",
      cycle,
      attempt,
      runStats,
    });
  } catch (error) {
    processorDeps.logger.error(
      `Lifecycle follow-on recording failed for ${repo}#${prNumber}: ${
        redactSecrets(error instanceof Error ? error.message : String(error))
      }`,
    );
  }
}

// ---------------------------------------------------------------------------
// Processor
// ---------------------------------------------------------------------------

/**
 * Resolve one conflicting PR by merging its base branch in for real.
 *
 * The merged tree is checked before anything is pushed (Issue #4616): a
 * refused check posts a failed attempt and pushes nothing. Milestone heads
 * are routed to {@link takeOverMilestoneConflict} first and are not covered
 * by that check, which that path does not share.
 *
 * @param input - The conflicting PR, from the merge-conflict scan.
 * @param processorDeps - Processor dependencies.
 * @returns The attempt outcome. An `ok: false` result means the attempt
 *   itself failed loudly (git or agent error), not that the conflict was
 *   simply too hard — that case returns `ok: true` with `merged: false`.
 */
export async function processMergeConflict(
  ...args: Parameters<typeof resolveTrackedMergeConflict>
): Promise<Result<MergeConflictResult>> {
  try {
    return await resolveTrackedMergeConflict(...args);
  } finally {
    // The conflict agent marks commit/push as still landing (Issue #4173).
    // Clear it when the attempt returns so a later wedge in this same
    // handler is not treated as that landing. A no-op when no step was begun.
    endHandlerLandingStep();
  }
}

async function resolveTrackedMergeConflict(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber } = input;
  const { logger, workerId } = processorDeps;
  const acquireLock = processorDeps.acquireLockFn ?? acquireBranchUpdateLock;
  const releaseLock = processorDeps.releaseLockFn ?? releaseBranchUpdateLock;

  logger.info("Resolving PR merge conflict", {
    repo,
    prNumber,
    baseBranch: input.baseBranch,
    attemptCount: input.attemptCount,
  });

  // Issue #3031: a `milestone/**` head is resolved through the conflict
  // takeover in this same cycle — a `milestone-fix/**` PR into the milestone
  // branch, or the open one reused — never a stand-down. The takeover takes
  // the cross-host lock and spends from the shared budget itself, so it runs
  // before this pass's own lock, heartbeat and attempt marker.
  if (isMilestoneHead(input.branchName)) {
    return await takeOverMilestoneConflict(input, processorDeps);
  }

  let lockCommentId: number | undefined;
  if (workerId) {
    const lock = await acquireLock({ repo, prNumber, workerId });
    if (!lock.ok || !lock.value.acquired) {
      const winner = lock.ok ? lock.value.winnerId ?? "unknown" : "unknown";
      // The same closed taxonomy the scan and the drain record against, so
      // "another host has it" is a queryable reason rather than prose only
      // (Issue #1109).
      recordConflictDecision(logger, {
        repo,
        prNumber,
        outcome: "skipped",
        reason: { kind: "lock-held", lockHolder: winner },
      });
      return {
        ok: true,
        value: {
          processed: false,
          merged: false,
          escalated: false,
          summary: `PR #${prNumber} locked by ${winner}`,
        },
      };
    }
    lockCommentId = lock.value.lockCommentId;
  } else {
    logger.warn(
      "No workerId configured — resolving the conflict without a cross-host lock",
      { repo, prNumber },
    );
  }

  const heartbeatStart = await startHeartbeat({
    repo,
    issueNumber: prNumber,
    // A PR, not an issue (Issue #391): the kind keys this heartbeat apart
    // from an issue of the same number, and matches the maintenance hold the
    // sweep's live set reports.
    kind: "pr",
    // Issue #1660: the work root, never the clone — `.heartbeat_*` and
    // `.heartbeat-marker_*` written into the clone dirty its tree and stay
    // invisible to stuck recovery and the prune liveness check, which both
    // read the root. `stopHeartbeat` reuses these options, so the final
    // `clearHeartbeat` follows.
    workDir: processorDeps.workRoot,
    recordFn: processorDeps.deps.crashHandling.recordHeartbeat,
    clearFn: processorDeps.deps.crashHandling.clearHeartbeat,
  });
  const heartbeatHandle: HeartbeatHandle | undefined = heartbeatStart.ok
    ? heartbeatStart.value
    : undefined;
  if (!heartbeatStart.ok) {
    logger.warn("Failed to start heartbeat for merge-conflict resolution", {
      repo,
      prNumber,
      error: heartbeatStart.error.message,
    });
  }

  // The lock TTL is five minutes; a resolution runs for as long as the agent
  // takes (Issue #395). Without renewal a second host cleans this lock as
  // stale and starts a competing attempt on the same branch — which races
  // this one's push and leaves this attempt looking disrupted.
  let renewal: BranchLockRenewalHandle | undefined;
  if (lockCommentId !== undefined && workerId) {
    const startRenewal = processorDeps.startLockRenewalFn ??
      startBranchUpdateLockRenewal;
    renewal = startRenewal({
      repo,
      lockCommentId,
      workerId,
      ghCommandFn: processorDeps.deps.github.runGhCommand,
      note: `🔀 Resolving this PR's merge conflict (worker \`${workerId}\`).`,
      ...(processorDeps.lockRenewalIntervalMs !== undefined
        ? { intervalMs: processorDeps.lockRenewalIntervalMs }
        : {}),
      onError: (message: string) =>
        logger.error(`merge_conflict_lock=renew-failed ${message}`, {
          repo,
          prNumber,
        }),
    });
  }

  try {
    let resolutionInput = input;
    if (lockCommentId !== undefined) {
      const fresh = await freshAttemptUnderLock(input, processorDeps);
      if (fresh.kind === "stand-down") {
        return {
          ok: true,
          value: {
            processed: false,
            merged: false,
            escalated: false,
            summary: fresh.summary,
          },
        };
      }
      resolutionInput = { ...input, attemptCount: fresh.attemptCount };
    }
    return await resolveConflict(resolutionInput, processorDeps);
  } finally {
    renewal?.stop();
    if (heartbeatHandle) await stopHeartbeat(heartbeatHandle);
    if (lockCommentId !== undefined) {
      await releaseLock({ repo, prNumber, lockCommentId });
    }
  }
}

/**
 * Resolve a conflicted `milestone/**` PR through the conflict takeover
 * (Issue #3031).
 *
 * The takeover opens at most one `milestone-fix/**` PR per milestone PR — an
 * open one is reused — stands down only while another host holds a live PR
 * lock, and records a failed run as one failed attempt against
 * {@link CONFLICT_RESOLUTION_BUDGET}. No stand-down comment is posted.
 */
async function takeOverMilestoneConflict(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber } = input;
  const { logger, workerId } = processorDeps;
  const gh = processorDeps.deps.github.runGhCommand;
  const resolvers = processorDeps.takeoverResolvers;
  if (resolvers === undefined) {
    return {
      ok: false,
      error: new Error(
        `processMergeConflict: ${repo}#${prNumber} has a milestone head ` +
          `'${input.branchName}' but no takeoverResolvers were injected — ` +
          "refusing to silently skip the milestone-fix takeover",
      ),
    };
  }

  const summary = (text: string): string =>
    `PR #${prNumber} milestone head '${input.branchName}': ${text}`;

  let outcome: ConflictTakeoverOutcome;
  try {
    const view = JSON.parse(
      await gh([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "headRefOid",
      ]),
    ) as { headRefOid?: unknown };
    if (typeof view.headRefOid !== "string") {
      throw new Error("`gh pr view` returned no head sha");
    }
    const takeover = processorDeps.takeoverFn ?? runConflictTakeover;
    outcome = await takeover(
      {
        repo,
        number: prNumber,
        headRefName: input.branchName,
        baseRefName: input.baseBranch,
        headSha: view.headRefOid,
      },
      {
        gh,
        trustedAuthors: [...(processorDeps.trustedAuthors ?? [])],
        logger,
        ...resolvers,
        ...(workerId !== undefined ? { workerId } : {}),
        ...(processorDeps.acquireLockFn
          ? { acquireLockFn: processorDeps.acquireLockFn }
          : {}),
        ...(processorDeps.releaseLockFn
          ? { releaseLockFn: processorDeps.releaseLockFn }
          : {}),
        ...(processorDeps.startLockRenewalFn
          ? { startLockRenewalFn: processorDeps.startLockRenewalFn }
          : {}),
        ...(processorDeps.deadlineEpochMs !== undefined
          ? { deadlineEpochMs: processorDeps.deadlineEpochMs }
          : {}),
        // The same injected clock the stage timings read (Issue #3036), so
        // the takeover's due-ness check and this pass agree on "now".
        ...(processorDeps.nowMsFn !== undefined
          ? { nowMs: processorDeps.nowMsFn() }
          : {}),
      },
    );
  } catch (error) {
    return {
      ok: false,
      error: new Error(
        `Milestone-fix takeover failed for ${repo}#${prNumber}: ` +
          (error instanceof Error ? error.message : String(error)),
        { cause: error },
      ),
    };
  }

  const notRun = (text: string): Result<MergeConflictResult> => ({
    ok: true,
    value: {
      processed: false,
      merged: false,
      escalated: false,
      summary: summary(text),
    },
  });

  switch (outcome.kind) {
    case "lock-held": {
      const age = outcome.lockAgeSeconds !== undefined
        ? `${outcome.lockAgeSeconds}s`
        : "unknown";
      logger.info(
        `Milestone-fix takeover skipped for PR #${prNumber}: host ` +
          `${outcome.holder} holds a live lock (lock age ${age})`,
        {
          repo,
          prNumber,
          lockHolder: outcome.holder,
          ...(outcome.lockAgeSeconds !== undefined
            ? { lockAgeSeconds: outcome.lockAgeSeconds }
            : {}),
        },
      );
      recordConflictDecision(logger, {
        repo,
        prNumber,
        outcome: "skipped",
        reason: { kind: "lock-held", lockHolder: outcome.holder },
      });
      return notRun(`locked by ${outcome.holder} (lock age ${age})`);
    }
    case "fix-pr-reused":
      return notRun(
        `open fix PR #${outcome.fixPr.number} reused — no second fix PR opened`,
      );
    case "declined-budget":
      // Issue #3036: a spent budget is where the milestone redo starts. The
      // branch is rebuilt from its base tip with its merged sub-PRs replayed;
      // this pass is the one with a clone to do it in.
      return await rebuildSpentMilestone(input, processorDeps, summary);
    case "declined-time":
      return notRun("the cycle's time left cannot cover a takeover agent");
    case "no-longer-due":
      return notRun("the attempt tally changed under the lock — not due");
    case "fix-pr-raised":
      return {
        ok: true,
        value: {
          processed: true,
          merged: false,
          escalated: false,
          summary: summary(`fix PR ${outcome.fixPr.url} raised`),
        },
      };
    case "resolved":
      return {
        ok: true,
        value: {
          processed: true,
          merged: true,
          escalated: false,
          summary: summary("resolved by the takeover"),
        },
      };
    case "failed":
      return {
        ok: true,
        value: {
          processed: true,
          merged: false,
          escalated: false,
          summary: summary(`takeover failed — ${outcome.detail}`),
        },
      };
    case "disrupted":
      return {
        ok: true,
        value: {
          processed: true,
          merged: false,
          escalated: false,
          summary: summary(`takeover cut short — ${outcome.detail}`),
          attemptCharged: false,
          runEnded: true,
        },
      };
    default:
      return assertNever(outcome);
  }
}

/**
 * Rebuild a `milestone/**` head whose shared budget is spent (Issue #3036).
 *
 * The milestone's abandon-and-redo: {@link runAbandonRestart} routes a
 * milestone head to {@link abandonAndRebuildMilestone}, which never closes the
 * milestone PR. A failed rebuild is reported and left for the next pass — no
 * human is asked (Issue #3032).
 */
async function rebuildSpentMilestone(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  summary: (text: string) => string,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber } = input;
  const { logger } = processorDeps;
  const rebuild = await runAbandonRestart(input, processorDeps);
  if (rebuild.outcome === "milestone-rebuilt") {
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        attemptCharged: false,
        rung: "abandon",
        summary: summary(
          `shared budget spent — ${describeMilestoneRebuild(rebuild)}`,
        ),
      },
    };
  }
  const detail = rebuild.outcome === "failed"
    ? `failed at ${rebuild.step}: ${rebuild.message}`
    : `ended ${rebuild.outcome}`;
  logger.warn(
    `Milestone rebuild for PR #${prNumber} ${detail} — left for the next pass`,
    { repo, prNumber },
  );
  return {
    ok: true,
    value: {
      processed: true,
      merged: false,
      escalated: false,
      attemptCharged: false,
      rung: "abandon",
      summary: summary(`shared budget spent — milestone rebuild ${detail}`),
    },
  };
}

/**
 * Re-read the attempt thread once this pass holds the PR lock (Issue #2965).
 *
 * The scan's due-ness is from before the lock. A takeover can post its
 * failure in that gap and release, and this pass would then spend a second
 * attempt in the same window. Standing down posts no marker.
 */
async function freshAttemptUnderLock(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<
  | { kind: "proceed"; attemptCount: number }
  | { kind: "stand-down"; summary: string }
> {
  const { repo, prNumber } = input;
  const { logger } = processorDeps;
  const gh = processorDeps.deps.github.runGhCommand;
  const trusted = processorDeps.trustedAuthors ?? [];
  let comments: unknown[];
  let headSha: string | undefined;
  try {
    comments = await fetchIssueCommentPages(repo, prNumber, gh);
    const view = JSON.parse(
      await gh([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "headRefOid",
      ]),
    ) as { headRefOid?: unknown };
    headSha = typeof view.headRefOid === "string" ? view.headRefOid : undefined;
  } catch (error) {
    logger.warn(
      "Merge-conflict resolution: could not re-read the attempt thread " +
        "under the lock — spending nothing",
      {
        repo,
        prNumber,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return {
      kind: "stand-down",
      summary: `PR #${prNumber} attempt thread could not be re-read under ` +
        "the lock — no attempt spent",
    };
  }

  // The scan starts a fresh budget after a park once the base has moved
  // (Issue #2312). Counting the whole thread here would always find that
  // spent budget and stand the retry down.
  const trustedComments = partitionConflictComments(comments, trusted).trusted;
  const attempts = readResolutionAttempts(
    commentsAfterConflictPark(trustedComments),
    (login) => isFleetAuthor(login, [...trusted]),
  );
  const now = processorDeps.nowMsFn?.() ?? Date.now();
  const budget = processorDeps.maxAttempts ?? CONFLICT_RESOLUTION_BUDGET;
  if (
    hasExhaustedConflictAttempts(attempts, budget) ||
    !isConflictAttemptDue(attempts, headSha, now)
  ) {
    logger.info(
      "Merge-conflict resolution: the attempt is no longer due once the " +
        "lock is held — spending nothing",
      { repo, prNumber },
    );
    return {
      kind: "stand-down",
      summary: `PR #${prNumber} is no longer due once the lock is held — ` +
        "no attempt spent",
    };
  }
  return { kind: "proceed", attemptCount: spentConflictAttempts(attempts) };
}

/**
 * Commit message for the merge that resolves a PR's conflict (Issue #84).
 * Carries no VibeCoder `#<n>` because it lands in the target repo, where a
 * bare number links to an unrelated issue (Issue #5045).
 */
export function buildConflictMergeCommitMessage(
  baseBranch: string,
  branchName: string,
): string {
  return `Merge ${baseBranch} into ${branchName}\n\nResolved the PR's merge conflict without side-picking.`;
}

/**
 * Merge the base into the PR branch, check the result, and push it (Issues
 * #84, #4616).
 *
 * The order is fixed, and each step guards the next: the merge; the
 * unmerged-path and conflict-marker guards on a conflicted merge; the
 * pre-push verification (Issue #4616), which runs for a clean merge too; then
 * the push. A refusal or a cut-short verification ends the attempt before the
 * push, so nothing unverified reaches origin.
 *
 * The milestone takeover is not part of this flow: a `milestone/**` head is
 * routed to {@link takeOverMilestoneConflict} before this runs, and that path
 * has its own gate (Issue #3031) that this pre-push check does not replace.
 */
async function resolveConflict(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber, branchName, baseBranch } = input;
  const {
    logger,
    deps,
    workDir,
    maxAttempts = CONFLICT_RESOLUTION_BUDGET,
  } = processorDeps;
  const run = deps.git.runGitCommand;
  const attemptNumber = input.attemptCount + 1;
  // Where this attempt's minutes go (Issue #2308). Started here so every
  // conclusion below — resolved or failed — can account for the whole pass.
  const timer = createConflictStageTimer(processorDeps.nowMsFn);

  // Check out the PR branch. A branch that no longer exists on origin means
  // the PR closed or merged since the scan listed it — nothing to do.
  const prepared = await preparePrBranch(branchName, {
    logger,
    git: deps.git,
    cwd: workDir,
  });
  if (!prepared.ok) {
    return {
      ok: true,
      value: {
        processed: false,
        merged: false,
        escalated: false,
        summary:
          `PR #${prNumber} branch '${branchName}' unusable: ${prepared.reason}`,
      },
    };
  }

  timer.start("deepen");
  const fetchBase = await git(run, ["fetch", "origin", baseBranch], workDir);
  if (fetchBase.code !== 0) {
    timer.stop();
    return {
      ok: false,
      error: new Error(
        `Failed to fetch base branch '${baseBranch}' for PR #${prNumber}: ${fetchBase.stderr.trim()}`,
      ),
    };
  }

  // Issue #1458: monitored repos are `--depth=1` clones, and a merge on a
  // shallow clone whose tips have diverged fails with "refusing to merge
  // unrelated histories" — GitHub can see the ancestor; the clone cannot.
  // Deepen until the merge base is present (a no-op on a full clone) BEFORE
  // the attempt is opened, so a clone problem does not open an attempt that
  // then has to be withdrawn. A branch with no common ancestor even in full
  // history — a re-initialised or rewritten branch — is not a conflict the
  // agent failed to resolve, but it is still recorded as a failed attempt
  // (Issue #3032): retried, then abandoned-and-redone once the budget is
  // spent, never escalated to a human.
  const depth = await ensureHistoryDepth([`origin/${baseBranch}`, "HEAD"], {
    cwd: workDir,
    gitRunner: run,
  });
  timer.stop();
  if (!depth.ok) {
    return await failNoCommonAncestor(
      input,
      processorDeps,
      depth.error.message,
      attemptNumber,
      timer,
    );
  }

  // Issue #2278: GitHub's `CONFLICTING` verdict can be stale. When the base is
  // already an ancestor of the PR head there is nothing left to merge, and the
  // merge below would exit 0 with "Already up to date", push nothing, and fall
  // through to the resolved marker and the label clear — which resets the
  // attempt budget and leaves GitHub's verdict exactly as it was. That loop ran
  // for days on NEAT-AI-Lamarck#239. Ask git first, in the same slot as the
  // deepen step above: **before** the attempt comment, so nothing is spent and
  // no comment has to be withdrawn.
  const staleVerdict = await git(
    run,
    ["merge-base", "--is-ancestor", `origin/${baseBranch}`, "HEAD"],
    workDir,
  );
  if (staleVerdict.code === 0) {
    return await runStaleVerdictLadder(input, processorDeps);
  }

  // The head the merge starts from, for the invariant guard below. An
  // unreadable HEAD would make that guard fail open — the resolved path would
  // be reachable again for a merge that moved nothing — so refuse here, still
  // before the attempt is opened, where refusing costs the PR nothing.
  const headBeforeMerge = await readHeadSha(run, workDir, logger, repo);
  if (headBeforeMerge === null) {
    return {
      ok: false,
      error: new Error(
        `Refusing to merge into PR #${prNumber}: \`git rev-parse HEAD\` in ` +
          `the clone reported no usable object name, so a merge that moves ` +
          `nothing could not be told from one that lands (Issue #2278)`,
      ),
    };
  }

  // Record the attempt before merging anything (Issue #84): the marker is
  // what a later scan reads to tell "this attempt was disrupted" from "no
  // attempt has run". It opens the attempt; only a conclusion posted below
  // spends it (Issue #395).
  const attemptBody = buildAttemptComment(
    attemptNumber,
    maxAttempts,
    baseBranch,
    headBeforeMerge,
    input.disruptedCount ?? 0,
  );
  let attemptCommentId: number | null = null;
  try {
    attemptCommentId = await postPrComment(deps, repo, prNumber, attemptBody);
  } catch (err) {
    // Without the marker the attempt is unbounded, so refuse to start.
    return {
      ok: false,
      error: new Error(
        `Failed to record merge-conflict attempt on PR #${prNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
    };
  }

  const merge = await git(
    run,
    ["merge", `origin/${baseBranch}`, "--no-edit"],
    workDir,
  );

  // Issue #2278: the pre-check above established that the base is *not* an
  // ancestor of HEAD, so a successful merge must move HEAD — by a merge commit
  // or a fast-forward. A zero exit that leaves HEAD where it was is the
  // "Already up to date" no-op the stale route exists to catch, arriving on a
  // route that has just ruled it out. Fail loud rather than posting a resolved
  // marker for a merge that pushed nothing.
  if (merge.code === 0) {
    const headAfterMerge = await readHeadSha(run, workDir, logger, repo);
    if (headAfterMerge === headBeforeMerge) {
      // The attempt marker is open and this is the worker's fault, not the
      // PR's — withdraw it so a broken invariant cannot spend the disruption
      // budget and escalate somebody else's PR.
      await deleteAttemptMarker(
        deps,
        repo,
        attemptCommentId,
        logger,
        "the merge succeeded without moving HEAD (Issue #2278)",
      );
      return {
        ok: false,
        error: new Error(
          `Invariant violated on PR #${prNumber}: 'origin/${baseBranch}' was ` +
            `not an ancestor of '${branchName}' before the merge, yet ` +
            `\`git merge\` succeeded without moving HEAD (still ` +
            `${headBeforeMerge}). Nothing was merged, so nothing may be ` +
            `reported as resolved (Issue #2278).`,
        ),
      };
    }
  }

  let conflictedFiles: string[] = [];
  /** What the deterministic rules resolved, named on the resolved comment. */
  let ruleResolved: readonly ResolvedConflictFile[] = [];
  /** Whether the AI fallback was asked for anything at all. */
  let agentRan = false;
  /** The originating issues behind both sides, when the agent is involved. */
  let issueContext: ConflictIssueContext | null = null;

  // The reply file is consumed on read so a stale reply cannot be reused, and
  // this attempt reads it in up to two places — the ancestor failure and the
  // resolved comment. Read it once (Issue #1767).
  const agentReply = createMergeConflictReplyReader(workDir, logger);
  if (merge.code !== 0) {
    const unmerged = await git(
      run,
      ["diff", "--name-only", "--diff-filter=U"],
      workDir,
    );
    conflictedFiles = parseUnmergedPaths(unmerged.stdout);

    if (conflictedFiles.length === 0) {
      // The merge failed for a reason that is not a content conflict (a
      // dirty tree, a missing ref). Leave the branch untouched.
      await abortMerge(run, workDir);
      // Belt and braces for Issue #1458: should git still refuse after the
      // deepen step, name the refusal for what it is rather than spend an
      // attempt on a generic "did not conflict but failed".
      if (/refusing to merge unrelated histories/i.test(merge.stderr)) {
        // The attempt marker opened above stays — this failure concludes it,
        // rather than withdrawing it (Issue #3032).
        return await failNoCommonAncestor(
          input,
          processorDeps,
          merge.stderr.trim(),
          attemptNumber,
          timer,
        );
      }
      return await failAttempt(
        input,
        processorDeps,
        [],
        `git merge did not conflict but failed: ${
          merge.stderr.trim() || merge.stdout.trim()
        }`,
        attemptNumber,
        timer,
        headBeforeMerge,
      );
    }

    // Try the deterministic dependency rules first (Issue #466). A version
    // bump on both sides is the one conflict shape the agent's contract
    // forbids it from deciding, and it needs no judgement: the higher
    // published version wins per key. Whatever the rules cannot decide is
    // still the agent's — narrowed to those paths so it is not asked to
    // re-reason about files that are already staged and resolved.
    const applyRules = processorDeps.applyDependencyRulesFn ??
      applyDependencyConflictRules;
    timer.start("rules");
    const ruleReport = await applyRules({
      workingDir: workDir,
      conflictedFiles,
      git: (args) => git(run, [...args], workDir),
      logger,
    });
    timer.stop();
    const deferredFiles = ruleReport.deferred.map((file) => file.path);
    if (ruleReport.resolved.length > 0) {
      logger.info("Deterministic dependency rules resolved conflicted files", {
        repo,
        prNumber,
        ruleResolved: ruleReport.resolved.map((file) => file.path),
        deferred: ruleReport.deferred.map((file) =>
          `${file.path}: ${file.reason}`
        ),
      });
    }

    if (deferredFiles.length > 0) {
      logger.info("Merge conflicted — handing the resolution to the agent", {
        repo,
        prNumber,
        conflictedFiles: deferredFiles,
      });

      // What were the two sides trying to do? (Issue #1114) Gathered only for
      // the paths actually going to the agent — the rule-resolved files cost
      // no judgement, so they cost no lookups either — and recorded on the
      // attempt before the agent is asked anything.
      timer.start("issue-context");
      issueContext = await gatherIssueContext(
        input,
        processorDeps,
        deferredFiles,
      );
      timer.stop();
      await recordConsultedIssues(
        processorDeps,
        repo,
        prNumber,
        attemptCommentId,
        attemptBody,
        issueContext,
      );

      agentRan = true;
      timer.start("agent");
      // The head the attempt opened against. A retry of the same unresolved
      // conflict sees the same head, so the ledger dedupes a replay of this
      // attempt and keeps a later attempt as its own cost (Issue #4153).
      let conflictRunStats: readonly (RunStats | undefined)[] | undefined;
      const agentOutcome = await runMergeConflictAgent({
        repo,
        target: { kind: "pr", prNumber },
        baseBranch,
        conflictedFiles: deferredFiles,
        issueContext,
        workDir,
        promptsDir: processorDeps.promptsDir,
        customInstructions: processorDeps.customInstructions,
        timeouts: {
          claudeTimeout: processorDeps.claudeTimeout,
          claudeNoOutputTimeout: processorDeps.claudeNoOutputTimeout,
          maxRateLimitRetries: processorDeps.maxRateLimitRetries,
        },
        logger,
        ciCargoCompareRef: prBaseCompareRef(baseBranch),
        runAgent: deps.claude.runClaudeWithRetry,
        onRunStats: (stats) => {
          conflictRunStats = stats;
        },
      });
      timer.stop();
      if (conflictRunStats !== undefined) {
        await recordConflictFollowOn(
          input,
          processorDeps,
          headBeforeMerge,
          attemptNumber,
          conflictRunStats,
        );
      }
      if (!agentOutcome.ok) {
        await abortMerge(run, workDir);
        // Issue #5626: a protective stop is no verdict on the PR, and the next
        // PR's agent would start into the same low memory or full disk.
        const protectiveStop = protectiveStopOf(agentOutcome.error);
        if (protectiveStop !== undefined) {
          return await withdrawCutShortAttempt(
            input,
            processorDeps,
            attemptCommentId,
            conflictedFiles,
            attemptNumber,
            timer,
            cutShortByProtectiveStop(protectiveStop.message),
          );
        }
        return await failAttempt(
          input,
          processorDeps,
          conflictedFiles,
          agentOutcome.error.message,
          attemptNumber,
          timer,
          headBeforeMerge,
        );
      }
      const { terminated, providerUnavailable, finishDeadline } =
        agentOutcome.value;
      if (
        terminated || providerUnavailable !== undefined ||
        finishDeadline === true
      ) {
        await abortMerge(run, workDir);
        return await withdrawCutShortAttempt(
          input,
          processorDeps,
          attemptCommentId,
          conflictedFiles,
          attemptNumber,
          timer,
          providerUnavailable === undefined
            ? CUT_SHORT_BY_RUN_END
            : cutShortByProvider(providerUnavailable),
        );
      }
    } else {
      logger.info(
        "Merge conflict resolved by deterministic rules — no agent run",
        { repo, prNumber, conflictedFiles },
      );
    }

    ruleResolved = ruleReport.resolved;

    // The tree must be fully resolved — by the rules, the agent, or both.
    // Unmerged paths or leftover conflict markers mean it is not, so abort
    // rather than pushing a broken merge. These guards run over the whole
    // tree, so they cover the rule-resolved files too.
    const stillUnmerged = parseUnmergedPaths(
      (await git(run, ["diff", "--name-only", "--diff-filter=U"], workDir))
        .stdout,
    );
    if (stillUnmerged.length > 0) {
      await abortMerge(run, workDir);
      return await failAttempt(
        input,
        processorDeps,
        conflictedFiles,
        `${
          agentRan ? "the agent" : "the deterministic rules"
        } left ${stillUnmerged.length} path(s) unmerged: ${
          stillUnmerged.join(", ")
        }`,
        attemptNumber,
        timer,
        headBeforeMerge,
      );
    }
    if (await hasConflictMarkers(run, workDir, conflictedFiles)) {
      await abortMerge(run, workDir);
      return await failAttempt(
        input,
        processorDeps,
        conflictedFiles,
        "the working tree still contains conflict markers",
        attemptNumber,
        timer,
        headBeforeMerge,
      );
    }
  }

  // Issue #4616: check the merged tree before anything is pushed. This runs
  // for a conflicted merge and for a clean one alike — a merge with no
  // conflict can still bring in breakage — and after the unmerged-path and
  // conflict-marker guards above, so it only ever sees a fully resolved tree.
  // A failing check gets bounded repair rounds from the agent; a refusal
  // discards the local merge and fails the attempt, so nothing reaches origin.
  const replies: string[] = [];
  const resolutionReply = await agentReply();
  if (resolutionReply) replies.push(resolutionReply);
  const credentials = await resolveRepoCredentials(
    repo,
    processorDeps.repoConfigs?.[repo]?.qualityCredentials,
  );
  timer.start("gate");
  // Issue #5626: a protective stop that ends a repair round reaches the
  // verifier as a failed run, which it reports as a refusal. Kept here so the
  // refusal below is withdrawn as a cut-short attempt instead of charged.
  let repairProtectiveStop: Error | undefined;
  const verification = await (processorDeps.verifyMergeBeforePushFn ??
    verifyMergeBeforePush)({
      repoCredentialEnv: credentials.ok ? credentials.value.env : {},
      ...(credentials.ok
        ? {}
        : { park: () => Promise.resolve(credentials.error.message) }),
      repoDir: workDir,
      headBeforeMerge,
      baseBranch,
      git: (args) => git(run, [...args], workDir),
      logger,
      runRepairAgent: async (repair) => {
        let repairRunStats: readonly (RunStats | undefined)[] | undefined;
        const repairOutcome = await runMergeConflictAgent({
          repo,
          target: { kind: "pr", prNumber },
          baseBranch,
          conflictedFiles: [],
          issueContext,
          workDir,
          promptsDir: processorDeps.promptsDir,
          customInstructions: processorDeps.customInstructions,
          timeouts: {
            claudeTimeout: processorDeps.claudeTimeout,
            claudeNoOutputTimeout: processorDeps.claudeNoOutputTimeout,
            maxRateLimitRetries: processorDeps.maxRateLimitRetries,
          },
          logger,
          ciCargoCompareRef: prBaseCompareRef(baseBranch),
          runAgent: deps.claude.runClaudeWithRetry,
          repair,
          onRunStats: (stats) => {
            repairRunStats = stats;
          },
        });
        // Each repair round is its own cost. The first agent run owns the
        // head key, so a round is keyed on its own number to keep it from
        // collapsing into that run's ledger event.
        if (repairRunStats !== undefined) {
          await recordConflictFollowOn(
            input,
            processorDeps,
            `${headBeforeMerge}:repair-${repair.round}`,
            attemptNumber,
            repairRunStats,
          );
        }
        const repairReply = await createMergeConflictReplyReader(
          workDir,
          logger,
        )();
        if (repairReply) replies.push(repairReply);
        if (!repairOutcome.ok) {
          repairProtectiveStop = protectiveStopOf(repairOutcome.error);
        }
        return repairOutcome;
      },
    });
  timer.stop();
  if (verification.kind === "refused" && repairProtectiveStop === undefined) {
    // Nothing here is pushed. The local branch goes back to the tip the
    // attempt started from, so the merge commit (or repair commit) is not kept
    // locally either. A failed restore is reported in the failure detail.
    const localReset = await discardLocalMerge(
      run,
      workDir,
      headBeforeMerge,
      logger,
      repo,
    );
    return await failAttempt(
      input,
      processorDeps,
      conflictedFiles,
      [verification.detail, ...replies, localReset].filter(Boolean).join(
        "\n\n",
      ),
      attemptNumber,
      timer,
      headBeforeMerge,
    );
  }
  // A gate the worker cut short is withdrawn, not judged. That covers a repair
  // round stopped by the guest-memory floor or the host-disk park, which the
  // verifier reports as a refusal (Issue #5626): the next PR's agent would
  // start into the same low memory or full disk.
  if (verification.kind !== "passed") {
    const gateCutShort: CutShortCause = verification.kind === "refused"
      ? cutShortByProtectiveStop(repairProtectiveStop?.message ?? "")
      : verification.kind === "deferred"
      ? { markerReason: verification.detail, phrase: verification.detail }
      : verification.outcome.providerUnavailable === undefined
      ? CUT_SHORT_BY_RUN_END
      : cutShortByProvider(verification.outcome.providerUnavailable);
    const localReset = await discardLocalMerge(
      run,
      workDir,
      headBeforeMerge,
      logger,
      repo,
    );
    if (localReset !== undefined) {
      // A withdrawn attempt posts no conclusion, so the failed restore is
      // logged here instead. The next attempt still checks the branch out at
      // origin's tip.
      logger.error(
        "Merge-conflict attempt withdrawn, but the local branch could not be restored",
        { repo, prNumber, detail: localReset },
      );
    }
    return await withdrawCutShortAttempt(
      input,
      processorDeps,
      attemptCommentId,
      conflictedFiles,
      attemptNumber,
      timer,
      gateCutShort,
    );
  }

  // Commit whatever the merge left staged and push, now that the checks above
  // have passed (Issue #4616). No force: the merge commit fast-forwards the
  // remote branch, so every PR commit survives.
  const preFlight = resolveRepairPreFlightSpec(processorDeps.repoConfigs, repo);
  timer.start("push");
  const finalise = await deps.git.commitAndPushPending(
    branchName,
    buildConflictMergeCommitMessage(baseBranch, branchName),
    // The merged tree contains the base, so a CI cargo failure or a failing
    // unit test the base already has is no verdict on this repair (Issue #4630
    // review, PR #5034 review).
    {
      cwd: workDir,
      compareBaseBranch: baseBranch,
      requireCargoBaseComparison: true,
    },
    false,
    preFlight,
  );
  timer.stop();
  if (!finalise.ok) {
    // A ruleset refusing the push is a configuration fact, not a resolution
    // the agent got wrong (Issue #1772) — it recurs identically every run, so
    // charging it would burn the PR's budget on something no retry can fix.
    if (isRuleViolationPush(finalise.error.message)) {
      return await withdrawRulesetRefusedAttempt(
        input,
        processorDeps,
        attemptCommentId,
        attemptNumber,
        finalise.error.message,
      );
    }
    return await failAttempt(
      input,
      processorDeps,
      conflictedFiles,
      `commit/push failed: ${finalise.error.message}`,
      attemptNumber,
      timer,
      headBeforeMerge,
    );
  }
  if (finalise.value.finalUnpushedCount > 0) {
    // Issue #211: `detail=5 commit(s) could not be pushed` with no git output
    // told an operator nothing. Ask git what the remote would say — a dry-run
    // push has no side effects and names the rejection reason.
    const dryRun = await git(
      run,
      ["push", "--dry-run", "--end-of-options", "origin", branchName],
      workDir,
    );
    const pushOutput = dryRun.stderr + dryRun.stdout;
    const gitDetail = pushOutput.trim().split("\n")
      .slice(-3).join(" | ");
    // Same refusal, reported by the dry run rather than by the push itself.
    if (isRuleViolationPush(pushOutput)) {
      return await withdrawRulesetRefusedAttempt(
        input,
        processorDeps,
        attemptCommentId,
        attemptNumber,
        gitDetail,
      );
    }
    return await failAttempt(
      input,
      processorDeps,
      conflictedFiles,
      `${finalise.value.finalUnpushedCount} commit(s) could not be pushed: ${
        gitDetail || "git reported no output"
      }`,
      attemptNumber,
      timer,
      headBeforeMerge,
    );
  }

  // The merge only counts when the base is genuinely an ancestor of the
  // branch tip — that is what "the base's changes survived" means, and it
  // also catches an agent that aborted the merge and escalated instead.
  const ancestor = await git(
    run,
    ["merge-base", "--is-ancestor", `origin/${baseBranch}`, "HEAD"],
    workDir,
  );
  if (ancestor.code !== 0) {
    const detail = replies.join("\n\n");
    return await failAttempt(
      input,
      processorDeps,
      conflictedFiles,
      detail && detail.trim().length > 0
        ? detail.trim()
        : `'${baseBranch}' is still not merged into '${branchName}'`,
      attemptNumber,
      timer,
      headBeforeMerge,
    );
  }

  // Refresh the PR body from a rewritten summary file (Issue #3089), now
  // that the merge is verified on the PR's own branch. A failed sync must
  // never fail an otherwise-resolved conflict.
  const syncFn = processorDeps.syncPrBodyFn ?? syncPrBodyFromSummary;
  await runPrBodySync(
    {
      repo,
      prNumber,
      repoPath: workDir,
      beforeSha: headBeforeMerge ?? undefined,
      workerName: processorDeps.workerName ?? "",
      githubUser: processorDeps.githubUser ??
        Deno.env.get("GITHUB_USER") ?? "",
      runId: getRunId(),
      branchName,
    },
    {
      runGhCommand: deps.github.runGhCommand,
      runGitCommand: run,
      logger,
    },
    syncFn,
  );

  // Issue #5843: a resolved conflict decides which side's behaviour survives,
  // and so does an agent repair of a failing check on the merged tree, so the
  // fleet reviewer's approval of the old head no longer covers the pushed
  // merge. Only a clean merge nobody edited keeps its approval. The repair of
  // a clean merge fails closed as behavioural. A transient failure is retried
  // with back-off before the warning; a final failure is logged loudly but
  // does not fail the resolution.
  const repairedCleanMerge = merge.code === 0 &&
    verification.repairRounds > 0;
  if (merge.code !== 0 || repairedCleanMerge) {
    try {
      await dismissStaleApprovalsWithRetry({
        repo,
        prNumber,
        kind: "conflict",
        assessment: merge.code !== 0 ? classifyRepairDelta("conflict", []) : {
          risk: "behavioural",
          reason:
            "the agent edited the merged tree to repair failing local checks",
        },
        pushedHead: await readPushedHead(workDir, run),
        gh: deps.github.runGhCommand,
        log: (message) => logger.info(message),
        sleep: processorDeps.staleApprovalSleep,
      });
    } catch (error) {
      logger.warn(
        "Could not dismiss stale fleet approvals after a conflict repair; the approval stands, so the PR can merge before /review-fleet-prs reviews the resolution (Issue #5843)",
        {
          repo,
          prNumber,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  const detail = replies.join("\n\n");
  try {
    await postPrComment(
      deps,
      repo,
      prNumber,
      buildResolvedComment(
        baseBranch,
        branchName,
        headBeforeMerge,
        detail,
        ruleResolved,
        issueContext,
        recordStageTimings(input, processorDeps, timer),
        verification,
      ),
    );
  } catch (err) {
    logger.warn("Failed to post merge-resolved comment", {
      repo,
      prNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    await clearMergeConflictLabel(repo, prNumber, deps.github.runGhCommand);
  } catch (err) {
    logger.warn("Failed to clear the merge-conflict label", {
      repo,
      prNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  logger.info("Merge conflict resolved and pushed", {
    repo,
    prNumber,
    conflictedFiles,
    ruleResolved: ruleResolved.map((file) => file.path),
    agentRan,
  });

  const ruleNote = ruleResolved.length === 0
    ? ""
    : ` (${ruleResolved.length} by deterministic rule${
      agentRan ? "" : ", no AI call"
    })`;
  return {
    ok: true,
    value: {
      processed: true,
      merged: true,
      escalated: false,
      summary: conflictedFiles.length === 0
        ? `Merged ${baseBranch} into PR #${prNumber} cleanly`
        : `Merged ${baseBranch} into PR #${prNumber}, resolving ${conflictedFiles.length} conflicted file(s)${ruleNote}`,
    },
  };
}

/**
 * Run the stale-verdict ladder instead of a merge (Issues #2272, #2278).
 *
 * Reached only when `git merge-base --is-ancestor origin/BASE HEAD` exits 0
 * while GitHub still calls the PR `CONFLICTING`: the base is already in, so
 * there is no merge to attempt and no attempt has been opened. **No path here
 * posts a resolved, attempt or failed marker, and none adds a label** — the
 * conflict is unresolved until GitHub says otherwise, and claiming otherwise
 * is the loop this route replaces.
 *
 * The head sha and the verdict are read together from one `gh pr view`: the
 * scan's projection carries neither, and a rung decided on a head from one
 * moment and a verdict from another is a rung run at the wrong head.
 */
async function runStaleVerdictLadder(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber, branchName, baseBranch } = input;
  const { logger, deps } = processorDeps;
  const gh = deps.github.runGhCommand;

  // The ladder's memory is the fleet's own marker comments, and with no fleet
  // identity configured `partitionConflictComments` can attribute none of them
  // (`conflict_marker_trust.ts`). Every rung would then read as un-run for
  // ever, so the nudge would repeat at each new head instead of climbing —
  // the very loop this route exists to break. Decline, as the abandon rung
  // does, rather than proceed on a thread nobody can read.
  const trustedAuthors = processorDeps.trustedAuthors ?? [];
  if (trustedAuthors.length === 0) {
    logger.warn(
      `Stale merge verdict on PR #${prNumber} — no fleet identity is ` +
        `configured, so the ladder's own markers cannot be attributed and no ` +
        `rung may run`,
      { repo, prNumber, branchName },
    );
    return {
      ok: true,
      value: {
        processed: false,
        merged: false,
        escalated: false,
        attemptCharged: false,
        summary: `PR #${prNumber}: GitHub's merge verdict is stale, but no ` +
          `trusted author is configured to read the ladder's markers — no ` +
          `rung run, no attempt spent`,
      },
    };
  }

  let currentHead: string;
  let mergeable: string;
  try {
    // `headRefOid` and `mergeable` are the only facts a rung is decided on.
    const raw = await gh([
      "pr",
      "view",
      String(prNumber),
      "--repo",
      repo,
      "--json",
      "headRefOid,mergeable",
    ]);
    const parsed = JSON.parse(raw.trim() || "{}") as {
      headRefOid?: unknown;
      mergeable?: unknown;
    };
    if (
      typeof parsed.headRefOid !== "string" ||
      typeof parsed.mergeable !== "string"
    ) {
      throw new Error("gh reported no headRefOid/mergeable pair");
    }
    currentHead = parsed.headRefOid;
    mergeable = parsed.mergeable;
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `Failed to read the head sha and merge verdict for PR #${prNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
    };
  }

  let decision: LadderDecision;
  try {
    const thread = await fetchIssueCommentPages(repo, prNumber, gh);
    const trust = partitionConflictComments(thread, trustedAuthors);
    if (trust.unattributable > 0) {
      // Never silent: an unattributable rung marker is discarded, so a rung
      // that already ran can read as un-run and repeat. The nudge is
      // non-destructive, so repeating it is the safe direction — but the
      // reason a rung repeated must be visible.
      logger.warn(
        "Some merge-conflict comments could not be attributed — their ladder " +
          "markers were discarded",
        { repo, prNumber, unattributable: trust.unattributable },
      );
    }
    decision = decideLadderRung({
      state: parseLadderState(trust.trusted, { logger }),
      currentHead,
      mergeable,
    });
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `Failed to decide a stale-verdict ladder rung for PR #${prNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
    };
  }

  logger.info("GitHub's merge verdict is stale — running the ladder", {
    repo,
    prNumber,
    branchName,
    baseBranch,
    currentHead,
    mergeable,
    rung: decision.kind,
  });

  switch (decision.kind) {
    case "not-conflicting": {
      // GitHub has caught up on its own. Drop the label and leave the thread
      // alone — nothing was merged here, so nothing may claim to have been.
      try {
        await clearMergeConflictLabel(repo, prNumber, gh);
      } catch (err) {
        return {
          ok: false,
          error: new Error(
            `Failed to clear the merge-conflict label on PR #${prNumber} ` +
              `after GitHub reported it mergeable again: ${
                err instanceof Error ? err.message : String(err)
              }`,
          ),
        };
      }
      return {
        ok: true,
        value: {
          processed: true,
          merged: false,
          escalated: false,
          attemptCharged: false,
          summary: `PR #${prNumber} is mergeable again — cleared the ` +
            `merge-conflict label, no attempt spent`,
        },
      };
    }

    case "nudge":
      return await runNudgeRung(input, processorDeps, currentHead);

    case "wait":
      logger.warn(
        `Stale merge verdict on PR #${prNumber} — no ladder rung run`,
        { repo, prNumber, currentHead, mergeable, reason: decision.reason },
      );
      return {
        ok: true,
        value: {
          processed: false,
          merged: false,
          escalated: false,
          attemptCharged: false,
          summary: `PR #${prNumber}: GitHub's merge verdict is stale but no ` +
            `ladder rung can run (${decision.reason}) — no attempt spent`,
        },
      };

    case "abandon":
      return await runAbandonRung(input, processorDeps, currentHead);

    default:
      // A `LadderDecision` variant added without a branch above is a compile
      // error here, so a new rung can never fall through unhandled.
      return assertNever(decision);
  }
}

/**
 * Rung 1 — push one empty commit so GitHub recomputes mergeability.
 *
 * Non-destructive by construction: `--allow-empty` changes no file, and the
 * push carries no lease and no force, so every commit the PR already had
 * survives. The comment names the **new** head, which is what stops the next
 * scan nudging the same head twice.
 *
 * Every step is checked and every failure is loud: a commit that did not move
 * HEAD, or a push that did not land, must not be reported as a nudge — the
 * marker would then name a sha nobody can see and the ladder would skip a rung.
 */
async function runNudgeRung(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  previousHead: string,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber, branchName, baseBranch } = input;
  const { logger, deps, workDir } = processorDeps;
  const run = deps.git.runGitCommand;

  // The default branch is read-only for the worker (Issue #2584), and a PR
  // head that *is* the default branch would otherwise be pushed to here.
  const guard = await assertPushTargetAllowed(branchName, { cwd: workDir });
  if (!guard.ok) {
    return {
      ok: false,
      error: new Error(
        `Refusing to nudge PR #${prNumber}: ${guard.error.message}`,
      ),
    };
  }

  // The ancestry was checked against the clone's HEAD, but the ladder is keyed
  // on the head GitHub reports. When the two differ the clone is not at the PR
  // head (`preparePrBranch` resets the branch onto the fetched tip, but not
  // when the fetch fails) and the comment would then evidence a claim about a
  // commit nobody checked. Refuse instead.
  const localHead = await readHeadSha(run, workDir, logger, repo);
  const ghHead = previousHead.trim().toLowerCase();
  if (localHead === null || localHead !== ghHead) {
    return {
      ok: false,
      error: new Error(
        `Refusing to nudge PR #${prNumber}: the clone is at ` +
          `${localHead ?? "an unreadable head"} but GitHub reports the PR ` +
          `head as ${ghHead}, so the ancestry the nudge would claim was not ` +
          `checked at that commit`,
      ),
    };
  }

  const baseSha = await readSha(
    run,
    workDir,
    `origin/${baseBranch}`,
    logger,
    repo,
  );
  if (baseSha === null) {
    return {
      ok: false,
      error: new Error(
        `Cannot nudge PR #${prNumber}: 'origin/${baseBranch}' has no readable ` +
          `object name, so the ancestry the nudge claims cannot be evidenced`,
      ),
    };
  }

  // The commit message and the PR comment both promise an empty commit. A
  // staged change left by an earlier step would ride into it and make both
  // statements false, so check rather than assume: `git diff --cached
  // --quiet` exits 0 only when the index matches HEAD.
  const staged = await git(run, ["diff", "--cached", "--quiet"], workDir);
  if (staged.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `Refusing to nudge PR #${prNumber}: the index is not clean, so ` +
          `\`git commit --allow-empty\` would not produce the empty commit ` +
          `the nudge comment promises`,
      ),
    };
  }

  const commit = await git(
    run,
    [
      "commit",
      "--allow-empty",
      "-m",
      buildNudgeCommitMessage(baseBranch, baseSha, getRunId()),
    ],
    workDir,
  );
  if (commit.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `Failed to create the nudge commit on PR #${prNumber}: ${
          commit.stderr.trim() || commit.stdout.trim()
        }`,
      ),
    };
  }

  const newHead = await readHeadSha(run, workDir, logger, repo);
  if (newHead === null || newHead === ghHead) {
    return {
      ok: false,
      error: new Error(
        `The nudge commit on PR #${prNumber} did not move HEAD (still ` +
          `${newHead ?? "unreadable"}) — nothing was pushed and no nudge ` +
          `marker was posted`,
      ),
    };
  }

  // No lease, no force: the new head is a descendant of the old one, so a
  // plain push fast-forwards the remote branch and loses nothing.
  const push = await git(
    run,
    buildPushArgs("origin", branchName),
    workDir,
  );
  if (push.code !== 0) {
    return {
      ok: false,
      error: new Error(
        `Failed to push the nudge commit for PR #${prNumber}: ${
          push.stderr.trim() || push.stdout.trim()
        }`,
      ),
    };
  }

  try {
    await postPrComment(
      deps,
      repo,
      prNumber,
      buildNudgeComment(baseBranch, baseSha, ghHead, newHead),
    );
  } catch (err) {
    // The marker IS the bound. The push has already moved the head, so an
    // unrecorded nudge leaves the next scan looking at a new, unmarked head:
    // it would nudge again, and again, never climbing to the abandon rung. That
    // is the loop this ladder exists to break, so fail loud here rather than
    // returning a nudge nobody can see (the stall watchdog, Issue #569, is the
    // backstop for a PR that then stays CONFLICTING).
    return {
      ok: false,
      error: new Error(
        `Pushed the nudge commit for PR #${prNumber} (head is now ` +
          `${newHead}) but could not post its marker, so the ladder has no ` +
          `record of this rung: ${
            err instanceof Error ? err.message : String(err)
          }`,
      ),
    };
  }

  logger.info("Nudged a stale merge verdict", {
    repo,
    prNumber,
    branchName,
    baseBranch,
    baseSha,
    previousHead: ghHead,
    newHead,
  });

  return {
    ok: true,
    value: {
      processed: true,
      merged: false,
      escalated: false,
      attemptCharged: false,
      rung: "nudge",
      summary: `PR #${prNumber}: 'origin/${baseBranch}' (${baseSha}) is ` +
        `already an ancestor of the head — pushed an empty commit ` +
        `(${newHead}) so GitHub recomputes the verdict, no attempt spent`,
    },
  };
}

/**
 * Run the abandon rung, through its injected seam or for real.
 *
 * One call site's shape for both callers of it — the spent attempt budget
 * (Issue #1115) and the exhausted stale-verdict ladder (Issue #2280) — so the
 * two can never drift into asking the rung for different things. Both callers
 * reach here only after the 3-failed-attempts guard (or the stale-verdict
 * ladder's own climb) has already passed — this function does not re-check it.
 *
 * A `milestone/**` head takes a different route (Issue #3035): the unit that
 * needs redoing is the whole collection branch, not one issue, so this calls
 * {@link abandonAndRebuildMilestone} instead of the single-issue rung. Every
 * other head keeps the existing {@link abandonAndRestart} path exactly.
 *
 * No thread is passed: the rung fetches its own, and fails loud if it cannot.
 * "No failure comment survives" must never be published because a read failed.
 */
export function runAbandonRestart(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
): Promise<AbandonRestartOutcome | MilestoneRebuilt> {
  const { logger, deps } = processorDeps;

  if (isMilestoneHead(input.branchName)) {
    const milestoneRung = processorDeps.milestoneRebuildFn ??
      ((request: AbandonRestartRequest) =>
        abandonAndRebuildMilestone(request, {
          gh: deps.github.runGhCommand,
          git: (args: string[]) =>
            git(deps.git.runGitCommand, args, processorDeps.workDir),
          logger,
        }));
    return milestoneRung({
      repo: input.repo,
      prNumber: input.prNumber,
      branchName: input.branchName,
      baseBranch: input.baseBranch,
    });
  }

  const rung = processorDeps.abandonRestartFn ??
    ((request: AbandonRestartRequest) =>
      abandonAndRestart(request, {
        gh: deps.github.runGhCommand,
        logger,
        trustedAuthors: processorDeps.trustedAuthors ?? [],
      }));
  return rung({
    repo: input.repo,
    prNumber: input.prNumber,
    branchName: input.branchName,
    baseBranch: input.baseBranch,
  });
}

/**
 * Rung 2 — abandon the PR and re-queue its originating issue (Issue #2280).
 *
 * The ladder's last rung, reached when GitHub still says `CONFLICTING` at the
 * head the nudge produced, at a legacy merge-or-rebase marker's head, or when
 * a legacy rebase rung-failed marker names this head (a rung retired by
 * Issue #2842 — see `conflict_verdict_ladder.ts`). The rung itself is
 * `conflict_abandon_restart.ts`: it closes the PR — never force-pushes it —
 * and re-queues the issue on the pickup label it already carried
 * (Issue #2277).
 *
 * **No route here applies `needs-human`**, to the PR or to its issue. The
 * budget-spent caller leaves the PR open on a declined or failed abandon too
 * (Issue #3032) — there the PR has failed two real merges and has nowhere
 * left to go, but still no human is asked. Here nothing has been spent and
 * nothing is broken — the verdict is merely stale — so a declined or failed
 * rung records itself and stops at this head. The stall
 * watchdog (`merge_conflict_stall_watchdog.ts`, Issue #569) is the backstop,
 * and a later head or base move restarts the ladder at a real merge attempt.
 */
async function runAbandonRung(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  currentHead: string,
): Promise<Result<MergeConflictResult>> {
  const { repo, prNumber, branchName } = input;
  const { logger, deps } = processorDeps;

  const abandon = await runAbandonRestart(input, processorDeps);

  if (abandon.outcome === "milestone-rebuilt") {
    const requeuedText = abandon.requeued.length === 0
      ? "none"
      : abandon.requeued.map((r) => `#${r.issueNumber}`).join(", ");
    logger.info(
      `GitHub's merge verdict stayed stale through the whole ladder on ` +
        `PR #${prNumber} — rebuilt the ${abandon.milestoneBranch} milestone ` +
        `branch from ${abandon.baseBranch} instead of abandoning a single ` +
        "issue",
      {
        repo,
        prNumber,
        branchName,
        currentHead,
        milestoneBranch: abandon.milestoneBranch,
        requeued: requeuedText,
      },
    );
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        attemptCharged: false,
        rung: "abandon",
        summary: `PR #${prNumber}: GitHub's merge verdict stayed stale ` +
          `through the whole ladder — rebuilt ${abandon.milestoneBranch} ` +
          `from ${abandon.baseBranch} and replayed ` +
          `${abandon.replayed.length} sub-PR(s); re-queued sub-issue(s) ` +
          `${requeuedText}, no attempt spent`,
      },
    };
  }

  if (abandon.outcome === "abandoned") {
    const label = requeueLabelName(abandon.label);
    logger.warn(
      `GitHub's merge verdict stayed stale through the whole ladder on ` +
        `PR #${prNumber} — closed it and re-queued issue ` +
        `#${abandon.issueNumber} (\`${label}\`)`,
      {
        repo,
        prNumber,
        branchName,
        currentHead,
        issueNumber: abandon.issueNumber,
        label,
      },
    );
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        attemptCharged: false,
        rung: "abandon",
        summary: `PR #${prNumber}: GitHub's merge verdict stayed stale ` +
          `through the whole ladder — abandoned the PR and re-queued issue ` +
          `#${abandon.issueNumber} (\`${label}\`), no attempt spent`,
      },
    };
  }

  // Declined or failed. The marker IS the bound, exactly as it is for the
  // rungs below: without it the next scan re-decides `abandon` at this head
  // and asks a rung that has already declined, for ever.
  const route = exhaustedEscalationRoute(abandon);
  const reason = describeExhaustedRoute(route).join("\n\n");
  // What the note may claim depends on how far the rung got. A decline changed
  // nothing by construction; a *failure* may have closed the PR already and
  // stopped at a later step, so claiming "nothing was closed" there would
  // publish a state nobody checked — and contradict the reason above it.
  const branchNote = route.kind === "abandon-failed"
    ? `The restart stopped at the \`${route.step}\` step, so part of it may ` +
      "already have happened — check this PR and its issue before relying on " +
      "either."
    : `Nothing was closed and nothing on the branch was changed — the PR is ` +
      `still open at \`${currentHead}\`.`;
  try {
    await postPrComment(
      deps,
      repo,
      prNumber,
      buildRungFailedComment("abandon", currentHead, reason, branchNote),
    );
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `The abandon rung on PR #${prNumber} did not complete ` +
          `(${route.kind}) and its marker could not be posted, so the ladder ` +
          `has no record of it: ${
            err instanceof Error ? err.message : String(err)
          }`,
      ),
    };
  }

  logger.warn(
    `The abandon rung on PR #${prNumber} did not complete — the ` +
      `stale-verdict ladder rests at this head`,
    { repo, prNumber, branchName, currentHead, route: route.kind },
  );

  return {
    ok: true,
    value: {
      processed: false,
      merged: false,
      escalated: false,
      attemptCharged: false,
      rung: "abandon",
      summary: `PR #${prNumber}: the abandon rung did not complete ` +
        `(${route.kind}) at ${currentHead} — recorded on the PR, no attempt ` +
        `spent and no label added`,
    },
  };
}

/**
 * Gather the originating issues behind both sides of the conflict.
 *
 * Degrades to `null` — today's behaviour, with the attempt comment saying no
 * originating issues were found — rather than failing the attempt: the gather
 * is extra evidence, and a conflict is still resolvable under the unchanged
 * both-sides-survive contract without it. The failure is logged, never
 * swallowed silently.
 */
async function gatherIssueContext(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  conflictedPaths: readonly string[],
): Promise<ConflictIssueContext | null> {
  const { logger, deps, workDir } = processorDeps;
  const gather = processorDeps.gatherIssueContextFn ??
    gatherConflictIssueContext;
  try {
    return await gather({
      repo: input.repo,
      prNumber: input.prNumber,
      prBranch: input.branchName,
      baseBranch: input.baseBranch,
      conflictedPaths,
      cwd: workDir,
    }, {
      git: deps.git.runGitCommand,
      gh: deps.github.runGhCommand,
    });
  } catch (err) {
    logger.warn(
      "Could not gather the originating issues for the conflict — resolving " +
        "under the unchanged both-sides-survive contract",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return null;
  }
}

/**
 * Withdraw an attempt marker opened before the attempt turned out not to be
 * one the PR should pay for — a clone fault (Issue #1458), or a run that
 * ended under the agent (Issue #1693).
 * * A marker that cannot be withdrawn is left and said out loud, `why` and all,
 * so the cause is never misattributed: the PR then reads as *disrupted* on
 * the next scan, which is retried rather than judged, and that bound holds.
 *
 * @param why - What withdrew it, named in the warning if the delete fails.
 */
async function deleteAttemptMarker(
  deps: WorkerDeps,
  repo: string,
  commentId: number | null,
  logger: Logger,
  why: string,
): Promise<void> {
  if (commentId === null) {
    // `gh pr comment` printed no comment URL, so the marker on the PR cannot
    // be addressed. Never silent: the attempt would otherwise be left open
    // with nothing saying why (Issue #1693).
    logger.warn(
      "Could not withdraw the attempt marker — no comment id was reported " +
        "when it was posted",
      { repo, why },
    );
    return;
  }
  try {
    await deps.github.runGhCommand([
      "api",
      "-X",
      "DELETE",
      `repos/${repo}/issues/comments/${commentId}`,
    ]);
  } catch (err) {
    logger.warn("Could not withdraw the attempt marker", {
      repo,
      commentId,
      why,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The branch and its base share no common ancestor even in full history
 * (Issue #1458) — a re-initialised branch, a force-pushed rewrite, or a clone
 * the worker cannot repair. That is not a conflict the agent failed to
 * resolve, but Issue #3032 forbids escalating it to a human too: it is
 * recorded as a failed attempt instead, so it is retried and, once the
 * attempt budget is spent, handed to abandon-and-redo like any other
 * exhausted conflict.
 */
async function failNoCommonAncestor(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  detail: string,
  attemptNumber: number,
  timer: ConflictStageTimer,
): Promise<Result<MergeConflictResult>> {
  const { logger } = processorDeps;
  const { repo, prNumber, branchName, baseBranch } = input;

  logger.warn(
    "Merge-conflict resolution needs a common ancestor the clone cannot produce",
    { repo, prNumber, branchName, baseBranch, detail },
  );

  const headSha = await readHeadSha(
    processorDeps.deps.git.runGitCommand,
    processorDeps.workDir,
    logger,
    repo,
  );
  if (headSha === null) {
    return {
      ok: false,
      error: new Error(
        `Cannot record the no-common-ancestor failure for PR #${prNumber}: ` +
          "the current head SHA could not be read",
      ),
    };
  }

  return await failAttempt(
    input,
    processorDeps,
    [],
    `no-common-ancestor: '${branchName}' and 'origin/${baseBranch}' share ` +
      `no common ancestor even in full history (Issue #1458); git said: ` +
      `${detail.split("\n")[0]?.trim() ?? detail}`,
    attemptNumber,
    timer,
    headSha,
  );
}

/**
 * Withdraw an attempt whose push a repository ruleset refused (Issue #1772).
 *
 * GH013 is not a resolution the agent got wrong — the merge itself succeeded,
 * and the same refusal arrives on every run for as long as the rule stands.
 * Charging it spent the PR's shared resolution budget on a push that could never
 * land and escalated a conflict nobody had failed to resolve. So this posts no
 * `CONFLICT_FAILED_MARKER` and deletes the attempt marker instead: the next
 * scan counts neither a concluded attempt nor an open one.
 *
 * A marker that cannot be deleted is left and said out loud by
 * {@link deleteAttemptMarker} — the PR then reads as disrupted, which is
 * retried rather than judged, and that bound still holds.
 */
async function withdrawRulesetRefusedAttempt(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  attemptCommentId: number | null,
  attemptNumber: number,
  detail: string,
): Promise<Result<MergeConflictResult>> {
  const { logger, deps } = processorDeps;
  const { repo, prNumber, branchName } = input;

  await deleteAttemptMarker(
    deps,
    repo,
    attemptCommentId,
    logger,
    "the push was refused by a repository ruleset (Issue #1772)",
  );

  logger.warn(
    "Merge-conflict resolution not charged: push rejected by ruleset",
    {
      repo,
      prNumber,
      branchName,
      attempt: attemptNumber,
      attemptCharged: false,
      detail,
    },
  );

  return {
    ok: true,
    value: {
      processed: false,
      merged: false,
      escalated: false,
      attemptCharged: false,
      summary: `Merge-conflict resolution on PR #${prNumber} was not ` +
        `charged: push rejected by ruleset — ${detail}`,
    },
  };
}

/** Why an attempt was cut short, as the log and the summary word it. */
interface CutShortCause {
  /** Recorded against the withdrawn marker. */
  markerReason: string;
  /** Completes "cut short by …" in the log line and the summary. */
  phrase: string;
}

const CUT_SHORT_BY_RUN_END: CutShortCause = {
  markerReason: "the run ended under the agent (Issue #1693)",
  phrase: "the run ending",
};

function cutShortByProvider(detail: string): CutShortCause {
  return {
    markerReason: "the agent provider was unavailable (Issue #2613)",
    phrase: `the agent provider being unavailable (${detail})`,
  };
}

/** The guest-memory floor or host-disk park stopped the agent (Issue #5626). */
function cutShortByProtectiveStop(detail: string): CutShortCause {
  return {
    markerReason:
      "the worker stopped the agent to protect the guest's memory or the host's disk (Issue #5626)",
    phrase: `a protective stop (${detail})`,
  };
}

/**
 * Withdraw an attempt the worker itself cut short (Issue #1693).
 *
 * The maintenance-lane watchdog SIGTERMs the agent when the handler is
 * abandoned at the cycle deadline. The tree it leaves is half-resolved, and
 * reading that as "the agent left N path(s) unmerged" charged the kill to the
 * PR. The kill is the worker's decision, so this spends nothing — the same
 * principle the pass already applies to markers the fleet did not author.
 *
 * The attempt marker is deleted, so the next scan sees neither a concluded
 * attempt (which would spend the shared resolution budget) nor an open one (which
 * would spend the three-disruption budget). A marker that cannot be deleted
 * is left and said out loud: the PR then reads as disrupted on the next scan,
 * which is retried rather than judged, and that bound still holds.
 *
 * A provider that refused the agent run (a 402, an auth failure, an exhausted
 * 429/5xx) is withdrawn the same way: the conflict was never looked at, and
 * every later PR in the drain would hit the same wall (Issue #2613).
 *
 * A protective stop (Issue #5626: the guest-memory floor or the host-disk park)
 * is withdrawn the same way, and the drain stops on it too: the next PR's agent
 * would start into the same low memory or full disk.
 */
async function withdrawCutShortAttempt(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  attemptCommentId: number | null,
  conflictedFiles: readonly string[],
  attemptNumber: number,
  timer: ConflictStageTimer,
  cause: CutShortCause,
): Promise<Result<MergeConflictResult>> {
  const { logger, deps } = processorDeps;
  const { repo, prNumber } = input;

  // An attempt the run ended under the agent is precisely the twenty-minute
  // pass the timings exist to explain (Issue #2308). It concludes on no
  // comment — the marker is deleted and the attempt withdrawn — so the log is
  // the only place its breakdown can land, and it lands there.
  recordStageTimings(input, processorDeps, timer);

  await deleteAttemptMarker(
    deps,
    repo,
    attemptCommentId,
    logger,
    cause.markerReason,
  );

  logger.warn(
    `Merge-conflict resolution cut short by ${cause.phrase} — no attempt ` +
      "spent, the PR will be retried at the same attempt number",
    {
      repo,
      prNumber,
      attempt: attemptNumber,
      conflictedFiles,
      attemptCharged: false,
    },
  );

  return {
    ok: true,
    value: {
      // Nothing concluded, so the pass did no work on this PR: the attempt is
      // withdrawn, not judged.
      processed: false,
      merged: false,
      escalated: false,
      attemptCharged: false,
      runEnded: true,
      summary:
        `Merge-conflict resolution on PR #${prNumber} was cut short by ` +
        `${cause.phrase} — the attempt was withdrawn, not spent`,
    },
  };
}

/**
 * Record a failed attempt, running abandon-and-redo when the budget is spent.
 *
 * The failure is always posted on the PR (Issue #395): it is the conclusion
 * that spends this attempt, and without it the attempt is indistinguishable
 * from one a dying worker abandoned. The branch is left exactly as its author
 * pushed it — the caller has already aborted any in-progress merge. No path
 * through here ever labels the PR `needs-human` (Issue #3032) — a spent
 * budget goes to {@link runAbandonRestart}, and a declined or failed abandon
 * leaves the PR open rather than escalating it.
 */
async function failAttempt(
  input: MergeConflictInput,
  processorDeps: MergeConflictProcessorDeps,
  conflictedFiles: readonly string[],
  failureDetail: string,
  attemptNumber: number,
  timer: ConflictStageTimer,
  headSha: string,
): Promise<Result<MergeConflictResult>> {
  const { logger, deps } = processorDeps;
  const maxAttempts = processorDeps.maxAttempts ??
    CONFLICT_RESOLUTION_BUDGET;
  const { repo, prNumber } = input;

  logger.warn("Merge-conflict attempt failed", {
    repo,
    prNumber,
    attempt: attemptNumber,
    maxAttempts,
    detail: failureDetail,
  });

  try {
    await postPrComment(
      deps,
      repo,
      prNumber,
      buildFailedComment(
        attemptNumber,
        maxAttempts,
        input.baseBranch,
        headSha,
        failureDetail,
        conflictedFiles,
        recordStageTimings(input, processorDeps, timer),
      ),
    );
  } catch (err) {
    // Below the cap the attempt then reads as disrupted on the next scan and
    // is retried — the safe direction, and bounded by the disruption budget.
    // At the cap the abandon rung runs next, and it re-reads this thread: a
    // missing conclusion means it quotes one failure instead of two, and if
    // `gh` is down for its calls too it stops at a named step. Say so either
    // way rather than swallowing this.
    logger.error("Failed to post the merge-conflict failure conclusion", {
      repo,
      prNumber,
      attempt: attemptNumber,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (attemptNumber < maxAttempts) {
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        summary:
          `Merge-conflict attempt ${attemptNumber}/${maxAttempts} on PR #${prNumber} failed: ${failureDetail}`,
      },
    };
  }

  // Issue #1115: a human is not the next rung any more. The budget is spent,
  // so the branch has defeated two real merges — usually cheaper to redo than
  // to reconcile, and redoing it needs nobody. A declined or failed abandon
  // still ends without a person: the branches below leave the PR open and
  // unlabelled and log which route was taken.
  const abandon = await runAbandonRestart(input, processorDeps);

  if (abandon.outcome === "milestone-rebuilt") {
    const requeuedText = abandon.requeued.length === 0
      ? "none"
      : abandon.requeued.map((r) => `#${r.issueNumber}`).join(", ");
    logger.info(
      `Merge-conflict attempts exhausted on PR #${prNumber} — rebuilt the ` +
        `${abandon.milestoneBranch} milestone branch from ` +
        `${abandon.baseBranch} instead of abandoning a single issue`,
      {
        repo,
        prNumber,
        milestoneBranch: abandon.milestoneBranch,
        requeued: requeuedText,
        maxAttempts,
      },
    );
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        summary: `Merge-conflict attempts exhausted on PR #${prNumber} — ` +
          `rebuilt ${abandon.milestoneBranch} from ${abandon.baseBranch} ` +
          `and replayed ${abandon.replayed.length} sub-PR(s); re-queued ` +
          `sub-issue(s) ${requeuedText}`,
      },
    };
  }

  if (abandon.outcome === "abandoned") {
    // Issue #2277: the issue keeps the pickup label it already carried, or
    // gains `idle-task`. Either way it is re-queued without a human.
    const label = requeueLabelName(abandon.label);
    logger.warn(
      `Merge-conflict attempts exhausted on PR #${prNumber} — closed it and ` +
        `re-queued issue #${abandon.issueNumber} (\`${label}\`)`,
      { repo, prNumber, issueNumber: abandon.issueNumber, label, maxAttempts },
    );
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        summary:
          `Merge-conflict attempts exhausted on PR #${prNumber} — abandoned ` +
          `it and re-queued issue #${abandon.issueNumber} (\`${label}\`)`,
      },
    };
  }

  // Issue #3033: the rung declines `already-restarted` only when a restart
  // claim on the issue names *this* PR — an earlier abandon of it started and
  // did not finish, and closing it twice is not a retry. Nobody is asked and
  // nothing is parked: the PR is left open and unlabelled, the scan's own
  // budget-spent WARN names the route on its next pass, and the stall
  // watchdog (Issue #569) is the backstop for a claim nobody ever reads back.
  if (
    abandon.outcome === "declined" &&
    abandon.reason.kind === "already-restarted"
  ) {
    logger.warn(
      `Merge-conflict attempts exhausted on PR #${prNumber} and a restart ` +
        `claim on issue #${abandon.reason.issueNumber} names this PR — an ` +
        "earlier abandon of it did not finish, so it is left open, no human " +
        "asked",
      {
        repo,
        prNumber,
        issueNumber: abandon.reason.issueNumber,
        restartCount: abandon.reason.restartCount,
        samePr: abandon.reason.samePr,
        maxAttempts,
      },
    );
    return {
      ok: true,
      value: {
        processed: true,
        merged: false,
        escalated: false,
        summary: `Merge-conflict attempts exhausted on PR #${prNumber} — ` +
          `a restart claim on issue #${abandon.reason.issueNumber} names ` +
          "this PR, so it is left open and the scan's budget-spent WARN " +
          "names the route",
      },
    };
  }

  // Issue #3032: a declined or failed abandon still never escalates to a
  // human. The budget is spent and abandon-and-redo did not run, so the PR
  // is left exactly where it is — open, unlabelled — and the scan's own
  // retry/park logic picks it up again. Loud in the log, since nothing is
  // posted to the PR naming this outcome.
  const route = exhaustedEscalationRoute(abandon);
  logger.warn(
    `Merge-conflict attempts exhausted on PR #${prNumber} and ` +
      `abandon-and-redo did not run (${route.kind}) — left open, no label ` +
      "added and no human asked",
    {
      repo,
      prNumber,
      maxAttempts,
      failureDetail,
      route: route.kind,
      reason: describeExhaustedRoute(route).join(" "),
    },
  );

  return {
    ok: true,
    value: {
      processed: true,
      merged: false,
      escalated: false,
      summary: `Merge-conflict attempts exhausted on PR #${prNumber} — ` +
        `abandon-and-redo did not run (${route.kind}) — left open, no label ` +
        "added and no human asked",
    },
  };
}
