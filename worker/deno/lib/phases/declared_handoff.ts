/**
 * Declared-outcome hand-off detection, shared by the no-changes phase and
 * the declared-handoff phase (Issue #3088).
 *
 * `work-on` runs can declare structured outcomes in their final
 * message instead of (or alongside) a code change: a `## Blocked:` dependency
 * deferral (Issue #222), a `vibe-defer-until` time deferral (Issue #2873), or
 * a `<!-- vibe-needs-planning reason="…" -->` planning hand-off (Issue
 * #2688). A no-change run may also declare a wait on a required check (Issue
 * #6334, `required_check_wait.ts`). Historically the first three were detected
 * only in `workOnIssueHandleNoChanges`, which runs solely when the execute phase
 * early-exits with reason `"no_changes"` — so a run that committed code AND
 * emitted one of these signals sailed straight through `bump_deps` →
 * `quality_gate` → `completion`, raising a PR with `Closes #N` and closing
 * the very issue the agent asked to defer or hand off to planning
 * (Issue #3088).
 *
 * {@link handOffDeclaredOutcome} extracts the detect-and-apply blocks
 * so both phases share one definition of "what counts as a declared
 * hand-off" and "was it actually applied". `workOnIssueHandleNoChanges` keeps
 * using it exactly as before (falling through to its own not-finished
 * handling when no result was produced: retried as not finished, Issue
 * #4227, or closed with its analysis when the issue is marked analysis-only,
 * Issue #4298); the new
 * `workOnIssueDeclaredHandoff` phase (declared_handoff_phase.ts) uses it to
 * catch the same signals on a run that also produced a code change.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import type { GitHubIssue } from "../../types.ts";
import { buildDeclaredHandoffWipCommitMessage } from "../wip_checkpoint.ts";
import {
  isFleetAuthor,
  resolveFleetMaintenanceAuthorSet,
} from "../fleet_authors.ts";
import { retryUnfinishedIssue } from "../unfinished_issue_retry.ts";
import { redactedTail } from "../redacted_text.ts";
import {
  type BlockedOutcome,
  detectBlockedOutcome,
  formatDependencyRef,
} from "../blocked_outcome.ts";
import {
  bodyDeclaresDependency,
  buildDeferralSummary,
  countFleetDeferralsOnThread,
  deferBlockedIssue,
  MAX_UNRECORDED_DEFERRALS,
} from "../blocked_deferral.ts";
import {
  buildDeferralExhaustedComment,
  countPriorTimeDeferrals,
  deferIssueUntil,
  detectTimeDeferral,
  MAX_TIME_DEFERRALS,
} from "../time_deferral.ts";
import {
  detectPlanningHandoff,
  handOffToPlanning,
  hasPlanningRequestMarker,
  hasPriorPlanningHandoffOnThread,
} from "../planning_handoff.ts";
import { gatePlanningHandoff } from "../image_conclusion_gate.ts";
import { PLANNING_HANDOFF_ANCHOR } from "../planning_handoff_trust.ts";
import { redactSecrets } from "../secret_redaction.ts";
import { readRequiredCheckNames } from "../required_branch_checks_4613.ts";
import {
  detectRequiredCheckWait,
  holdForRequiredCheck,
} from "../required_check_wait.ts";
import {
  isWorkflowScopePushRefusal,
  workflowScopePushRefusalMessage,
} from "../workflow_scope.ts";

/**
 * Take the publishable tail of Claude's stdout for a public issue comment.
 *
 * Issue #3636: both no-changes branches embed this tail verbatim in a
 * world-readable comment. The child process inherits `GH_TOKEN` and its
 * Anthropic credentials, and a prompt-injected run can put them in its final
 * summary — which is exactly the text this tail captures. Route it through
 * the `redactSecrets()` chokepoint first, mirroring `label_failure.ts`.
 *
 * Redaction runs *before* the slice: slicing first can cut a credential
 * across the 3000-character boundary, leaving a fragment no rule matches.
 */
export function publishableSnippet(claudeOutput: string): string {
  return redactSecrets(claudeOutput).slice(-3000);
}

/**
 * Push the run's branch before a committed hand-off (Issue #3088).
 *
 * The execute checkpoint only pushes when session resume is on, and a failed
 * checkpoint push does not stop the run. Deferring after that names a branch
 * the next claim cannot see, and `checkout -B` from base then discards the
 * local commits. The hand-off is applied only once this push leaves nothing
 * unpushed. A failure posts no comment.
 */
export async function pushCommittedBranchForHandoff(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<PhaseResult | undefined> {
  const dirtyFiles = await uncommittedFileCount(state, deps);
  const pushed = await deps.git.commitAndPushPending(
    state.branchName,
    buildDeclaredHandoffWipCommitMessage({ dirtyFiles }),
    { cwd: state.repoPath },
  );
  const stillUnpushed = pushed.ok && pushed.value.finalUnpushedCount > 0;
  if (!pushed.ok || stillUnpushed) {
    const detail = pushed.ok
      ? `${pushed.value.finalUnpushedCount} commit(s) still unpushed`
      : pushed.error.message;
    // The branch stays in the log only. The reason is what the failure
    // ladder classifies, and it must not claim a branch the push never
    // published.
    deps.logger.warn(
      "Declared hand-off not applied — the committed branch could not be pushed",
      { branch: state.branchName, error: detail },
    );
    // A workflow-scope refusal is the host's token, not a retryable push.
    // Completion reports it the same way (Issue #1952).
    if (!pushed.ok && isWorkflowScopePushRefusal(pushed.error.message)) {
      return {
        category: "token_scope",
        status: "failure",
        reason: workflowScopePushRefusalMessage(pushed.error.message),
      };
    }
    return {
      category: "push_failure",
      status: "failure",
      // "Git push failed" is the phrase detectFailureCategory reads as
      // push_failure, so the infra retry treats this like completion's push.
      reason:
        `Git push failed before the declared hand-off, so no hand-off was applied: ${detail}`,
    };
  }
  return undefined;
}

/**
 * How many paths `git status --porcelain` reports, for the hand-off commit
 * subject. A status that cannot be read counts as none: the subject still
 * carries the `wip:` prefix, and the push itself reports a real failure.
 */
async function uncommittedFileCount(
  state: PhaseState,
  deps: WorkerDeps,
): Promise<number> {
  const status = await deps.git.runGitCommand(
    ["status", "--porcelain"],
    { cwd: state.repoPath },
  );
  if (!status.ok || status.value.code !== 0) return 0;
  return status.value.stdout.split("\n").filter((line) =>
    line.trim().length > 0
  )
    .length;
}

/**
 * Result of {@link handOffDeclaredOutcome}.
 */
export interface DeclaredOutcomeHandoff {
  /**
   * Set when a deferral or a planning hand-off was actually applied, or when
   * exhausted time deferrals retried the issue as not finished (Issue
   * #4227). Callers should return this
   * unchanged as their own {@link PhaseResult}.
   */
  result?: PhaseResult;
  /**
   * The blocked-dependency detection, win or lose — callers need it for
   * their own "never treat a blocked run as already resolved" exclusion
   * (Issue #222) even when no result was produced here (e.g. a repeat
   * deferral).
   */
  blocked?: BlockedOutcome;
  /**
   * True when a structured hand-off signal was detected (a blocked outcome,
   * a *valid* time-deferral marker, or a planning request) but no
   * {@link result} was produced because a guard fell through — a repeat
   * deferral/hand-off already on the thread, a planning request missing the
   * `PLANNING_HANDOFF_ANCHOR` label, the planning image gate withholding it,
   * or the planning hand-off itself failing to apply. Callers use this to
   * decide whether a run that committed code but declared one of these
   * signals still needs retrying as not finished (Issue #4227), rather than
   * being allowed straight through to completion (Issue #3088).
   */
  declared: boolean;
  /**
   * True when the blocked match was excluded because the dependency was
   * filed by this fleet during the current run (Issue #3146). Only set
   * alongside `blocked` on the no-changes trigger — the committed path
   * clears `blocked` instead (via its own `blockedNotOpen` exclusion) and
   * already retries through `declared`. The no-changes caller must act on
   * this detection directly rather than falling through to its
   * described-code-change retry or short-output failure: both return a
   * `failure`, and on the very next run the same
   * follow-up falls outside the run-scoped self-filed window, so the issue
   * defers onto a follow-up nothing picks up (Issue #3146 review).
   */
  selfFiledDependency?: boolean;
}

/**
 * The declared dependency's issue, or `undefined` when it cannot be read.
 * A committed run defers only while that issue is still open.
 */
async function readDeclaredDependency(
  deps: WorkerDeps,
  repo: string,
  blocked: BlockedOutcome,
): Promise<GitHubIssue | undefined> {
  const dep = blocked.dependency;
  const depRepo = dep.repo ?? repo;
  try {
    return await deps.github.createClient(deps.logger).getIssue(
      depRepo,
      dep.number,
    );
  } catch (err) {
    deps.logger.warn(
      "Could not read the dependency's state",
      {
        repo,
        dependency: formatDependencyRef(dep),
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return undefined;
  }
}

/**
 * True only when a read shows `check` is not required on the default branch.
 * Already required, or unreadable, means there is nothing to hold for.
 */
async function isStillNotRequired(
  deps: WorkerDeps,
  repo: string,
  check: string,
): Promise<boolean> {
  try {
    const required = await readRequiredCheckNames(
      repo,
      deps.github.runGhCommand,
    );
    if (!required.includes(check)) return true;
    deps.logger.warn(
      "Required-check wait not honoured — the check is already required",
      { repo, check },
    );
  } catch (err) {
    deps.logger.warn(
      "Required-check wait not honoured — the required checks could not be read",
      { repo, check, error: err instanceof Error ? err.message : String(err) },
    );
  }
  return false;
}

/**
 * Whether the dependency was filed by this fleet during the current run.
 *
 * The decision is the issue record, not the run's prose: the author is this
 * host's login or another fleet author, and `createdAt` is at or after the
 * whole run started (`runStartTime`). A later execute attempt resets
 * `executeStartTime` and must not move that start. Depending on that issue
 * after a commit is not a real
 * deferral — the follow-up has no pickup label — so the run stays declared
 * and the issue is retried as not finished (Issues #3088, #4227).
 */
function dependencyFiledDuringThisRun(
  issue: GitHubIssue,
  fleetAuthors: readonly string[],
  runStartTime: number,
): boolean {
  if (!isFleetAuthor(issue.author, [...fleetAuthors])) return false;
  const createdMs = Date.parse(issue.createdAt);
  return Number.isFinite(createdMs) && createdMs >= runStartTime;
}

/**
 * Detect and, where possible, apply the declared-outcome signals a
 * `work-on` run's final message can carry: a `## Blocked:` dependency
 * deferral, a `vibe-defer-until` time deferral, a
 * `vibe-awaiting-required-check` wait, and a `vibe-needs-planning` hand-off.
 *
 * The required-check wait (Issue #6334) is honoured only on the `no_changes`
 * trigger. A committed run raises a PR, whose closure entry carries the hold.
 * See {@link DeclaredOutcomeHandoff} for the result shape.
 */
export async function handOffDeclaredOutcome(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  trigger: "no_changes" | "declared_handoff" = "no_changes",
): Promise<DeclaredOutcomeHandoff> {
  const { repo, issueNumber, githubUser, config } = ctx;
  const logger = deps.logger;
  const claudeOutput = state.claudeOutput;

  // Issue #222 — a run that reported itself blocked on another issue is a
  // DEFERRAL, and it is checked first: its output routinely contains phrases
  // the completion indicators below match ("no changes needed until #560
  // lands"), and closing a live task is the one outcome that cannot be undone
  // by the next scan. The issue stays open with its discovery label, records
  // `Depends on owner/repo#N`, and the dependency gate skips it until the
  // dependency closes.
  // The committed path (`declared_handoff`) only defers the documented
  // shape: a `## Blocked:` heading whose `Depends on` / `Blocked by` line
  // names a dependency that is still open. A passing mention or a heading
  // with no declaration line still continues. A dependency that is closed,
  // merged, missing a state, or unreadable does not defer, but the run stays
  // declared and the issue is retried as not finished instead of raising a PR
  // (Issues #3088, #4227).
  // A dependency this fleet filed during the run does not defer on either
  // path: that would park a human-only decision on an issue nothing picks
  // up. The issue record decides that, not wording in the output
  // (Issue #3146). The no-changes path does not consult open/closed state.
  const committed = trigger === "declared_handoff";
  // What a signal the worker cannot honour falls through to (Issue #4227):
  // never a human hand-off.
  const fallThrough = committed
    ? "retrying the issue as not finished"
    : "falling through to the no-changes handling";
  let blocked = detectBlockedOutcome(
    claudeOutput,
    { repo, issueNumber },
    committed ? { declaredHeadingOnly: true } : undefined,
  );
  const fleetAuthors = resolveFleetMaintenanceAuthorSet({
    githubUser,
    fleetPrAuthors: config.fleetPrAuthors ?? [],
    serviceAccounts: config.serviceAccounts ?? [],
  });
  let blockedNotOpen = false;
  let selfFiledDependency = false;
  if (blocked && committed) {
    const dependency = await readDeclaredDependency(deps, repo, blocked);
    const open = dependency?.state === "OPEN";
    const filedDuringRun = dependency !== undefined &&
      dependencyFiledDuringThisRun(
        dependency,
        fleetAuthors,
        state.runStartTime ?? state.executeStartTime,
      );
    if (filedDuringRun && open) {
      logger.info(
        "Committed run depends on an issue this run filed — not deferring, " +
          "retrying the issue as not finished",
        {
          repo,
          issueNumber,
          dependency: formatDependencyRef(blocked.dependency),
        },
      );
      blockedNotOpen = true;
      blocked = undefined;
    } else if (!open) {
      logger.info(
        "Committed run names a dependency that is not open — not deferring, " +
          "retrying the issue as not finished",
        {
          repo,
          issueNumber,
          dependency: formatDependencyRef(blocked.dependency),
        },
      );
      blockedNotOpen = true;
      blocked = undefined;
    }
  } else if (blocked) {
    // Issue #3146: keep `blocked` set so the already-resolved exclusion
    // below still holds, but skip only the deferral, as a repeat deferral
    // does, so the caller retries the issue instead (Issue #4227).
    const dependency = await readDeclaredDependency(deps, repo, blocked);
    const filedDuringRun = dependency !== undefined &&
      dependencyFiledDuringThisRun(
        dependency,
        fleetAuthors,
        state.runStartTime ?? state.executeStartTime,
      );
    if (filedDuringRun) {
      logger.info(
        "No-changes run depends on an issue this run filed — not deferring " +
          "onto it",
        {
          repo,
          issueNumber,
          dependency: formatDependencyRef(blocked.dependency),
        },
      );
      selfFiledDependency = true;
    }
  }
  // Loop guard: a deferral holds only while the dependency gate skips the
  // issue. Back here on the *same* dependency means it did not hold, and
  // deferring again would spin a fresh agent run on every scan. Reads the full
  // comment thread rather than the budgeted prompt blob, which drops the
  // marker on a busy issue (Issue #2936).
  //
  // Issue #5684: the gate can only hold on a dependency the issue body
  // declares. When an earlier deferral's body edit failed (an exhausted
  // GraphQL quota left only the visibility label), the gate never had the line,
  // so coming back is not a loop — the deferral is retried, up to
  // MAX_UNRECORDED_DEFERRALS times. A real repeat is not deferred again: the
  // committed path retries the issue as not finished, and the no-changes path
  // takes the failure ladder and its cooldown (Issue #4227) — never a human.
  // Only fleet-posted markers count: a marker anyone can paste must never stop
  // a legitimate deferral.
  const blockedClient = blocked ? deps.github.createClient(logger) : undefined;
  const blockedRef = blocked ? formatDependencyRef(blocked.dependency) : "";
  const priorDeferrals = blocked
    ? await countFleetDeferralsOnThread({
      ghClient: blockedClient!,
      repo,
      issueNumber,
      ref: blockedRef,
      fallbackComments: ctx.issueComments,
      fleetAuthors,
      logger,
    })
    : 0;
  let repeatDeferral = priorDeferrals > 0;
  let recordedInBody = true;
  if (blocked && repeatDeferral) {
    try {
      const current = await blockedClient!.getIssue(repo, issueNumber);
      recordedInBody = bodyDeclaresDependency(current.body ?? "", blocked);
    } catch (err) {
      // Unreadable: assume the gate had the line, which keeps the loop guard
      // — never an unbounded re-deferral on a guess.
      logger.warn(
        "Could not read the issue body for the deferral loop guard — " +
          "treating the earlier deferral as recorded",
        {
          repo,
          issueNumber,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
    if (!recordedInBody && priorDeferrals < MAX_UNRECORDED_DEFERRALS) {
      logger.warn(
        "An earlier deferral never reached the issue body, so the dependency " +
          "gate had nothing to hold — deferring again (Issue #5684)",
        { repo, issueNumber, dependency: blockedRef, priorDeferrals },
      );
      repeatDeferral = false;
    }
  }
  if (blocked && repeatDeferral) {
    logger.warn(
      "Blocked on a dependency already deferred — not deferring again, " +
        fallThrough,
      { repo, issueNumber, dependency: blockedRef },
    );
  }
  if (blocked && !repeatDeferral && !selfFiledDependency) {
    if (committed) {
      const failed = await pushCommittedBranchForHandoff(state, deps);
      if (failed) return { blocked, declared: true, result: failed };
    }
    const result = await deferBlockedIssue({
      ghClient: blockedClient!,
      repo,
      issueNumber,
      githubUser,
      blocked,
      outputSnippet: publishableSnippet(claudeOutput),
      logger,
      deps: { ensureLabelExists: deps.github.ensureLabelExists },
      ...(committed ? { committedBranch: state.branchName } : {}),
    });
    logger.info("Blocked on a dependency — deferred instead of closing", {
      repo,
      issueNumber,
      dependency: result.ref,
      recorded: result.recorded,
    });
    return {
      blocked,
      declared: true,
      result: {
        category: "unknown",
        status: "early_exit",
        reason: buildDeferralSummary(blocked.dependency),
        expectedSkip: true,
        outcome: result.outcome,
      },
    };
  }

  // Issue #2873 — a run that reports the data it needs to analyse does not
  // exist *yet* (rather than the issue being blocked on another issue, or
  // genuinely needing a human decision) asks to be parked until a future
  // time via a `vibe-defer-until` marker. This is checked here, after the
  // blocked-dependency deferral above (which takes priority when both
  // appear) and before the planning hand-off below. An invalid marker falls
  // through (on the committed path the issue is retried as not finished), and
  // an exhausted deferral budget retries the issue as not finished (Issue
  // #4227).
  const timeDeferral = blocked ? undefined : detectTimeDeferral(
    claudeOutput,
    Date.now(),
  );
  if (timeDeferral?.kind === "invalid") {
    logger.warn(
      committed
        ? "Time-deferral marker present but invalid — " +
          "retrying the issue as not finished"
        : "Time-deferral marker present but invalid — falling through to " +
          "normal handling",
      { repo, issueNumber, why: timeDeferral.why },
    );
  } else if (timeDeferral?.kind === "valid") {
    const ghClient = deps.github.createClient(logger);
    const history = await countPriorTimeDeferrals({
      ghClient,
      repo,
      issueNumber,
      // Fleet-wide, not this host alone (Issue #2933 review): a sibling
      // host's park comments must count too, or the bound becomes
      // MAX_TIME_DEFERRALS per login rather than per issue.
      fleetAuthors,
      fallbackComments: ctx.issueComments,
      logger,
    });
    if (history.length < MAX_TIME_DEFERRALS) {
      if (committed) {
        const failed = await pushCommittedBranchForHandoff(state, deps);
        if (failed) return { blocked, declared: true, result: failed };
      }
      const result = await deferIssueUntil({
        ghClient,
        repo,
        issueNumber,
        githubUser,
        request: timeDeferral.request,
        priorCount: history.length,
        logger,
        ...(committed ? { committedBranch: state.branchName } : {}),
      });
      logger.info(
        "Data not there yet — deferred until the requested time instead of " +
          "escalating",
        {
          repo,
          issueNumber,
          until: timeDeferral.request.until,
          recorded: result.recorded,
        },
      );
      return {
        blocked,
        declared: true,
        result: {
          category: "unknown",
          status: "early_exit",
          reason: `deferred: until ${timeDeferral.request.until}`,
          expectedSkip: true,
          outcome: result.outcome,
        },
      };
    }

    logger.warn(
      "Time-deferral limit reached — retrying the approved issue instead of " +
        "deferring again (Issue #4227)",
      { repo, issueNumber, priorCount: history.length },
    );
    if (committed) {
      const failed = await pushCommittedBranchForHandoff(state, deps);
      if (failed) return { blocked, declared: true, result: failed };
    }
    try {
      await ghClient.postComment(
        repo,
        issueNumber,
        buildDeferralExhaustedComment(history, timeDeferral.request),
      );
    } catch (err) {
      logger.error("Failed to post the deferral-exhausted comment", {
        repo,
        issueNumber,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Issue #4227: the approved issue is retried on the failure ladder,
    // whose cooldown spaces the attempts out; never `needs-human`.
    const result = await retryUnfinishedIssue({
      ghClient,
      repo,
      issueNumber,
      why: `its data was still not there after ${history.length} deferrals`,
      agentOutput: claudeOutput,
      diagnostics: {
        clarityStatus: state.clarityStatus,
        outputSize: claudeOutput.length,
        lastOutputSnippet: redactedTail(claudeOutput, 500) || undefined,
      },
      logger,
    });
    return { blocked, declared: true, result };
  }

  // Issue #6334 — nothing left but a required check only an administrator can
  // configure. Honoured only when a read shows it is not yet required.
  const checkWait = committed || blocked
    ? undefined
    : detectRequiredCheckWait(claudeOutput);
  if (checkWait?.kind === "invalid") {
    logger.warn(
      "Required-check wait marker present but invalid — falling through to " +
        "normal handling",
      { repo, issueNumber, why: checkWait.why },
    );
  } else if (
    checkWait?.kind === "valid" &&
    await isStillNotRequired(deps, repo, checkWait.request.check)
  ) {
    const held = await holdForRequiredCheck({
      ghClient: deps.github.createClient(logger),
      repo,
      issueNumber,
      githubUser,
      request: checkWait.request,
      logger,
    });
    if (held) {
      return {
        blocked,
        declared: true,
        result: {
          category: "unknown",
          status: "early_exit",
          reason:
            `deferred: awaiting required check \`${checkWait.request.check}\``,
          expectedSkip: true,
          outcome: held.outcome,
        },
      };
    }
  }

  // Issue #2688 — a run that judged the issue too large for one PR asks for
  // decomposition. The worker applies `planning` itself (audited, and trusted
  // only while the human `work-on` add anchors it). A repeat request, or a
  // hand-off that fails, falls through to the not-finished handling below
  // (Issue #4227).
  const planningRequest = blocked ? undefined : detectPlanningHandoff(
    claudeOutput,
  );
  // Label security trusts the worker's `planning` only while a human
  // `work-on` add anchors it, so on any other pickup tier the label would be
  // flagged and ignored — fall through instead.
  const planningImageGate = gatePlanningHandoff(ctx.untrustedImages);
  // Issue #2942: read the loop guard off the full comment thread, not the
  // budgeted prompt blob, which drops the marker on a busy issue.
  const planningClient = planningRequest
    ? deps.github.createClient(logger)
    : undefined;
  const repeatPlanning = planningRequest !== undefined &&
    await hasPriorPlanningHandoffOnThread({
      ghClient: planningClient!,
      repo,
      issueNumber,
      fallbackComments: ctx.issueComments,
      logger,
    });
  if (planningRequest && repeatPlanning) {
    logger.warn(
      "Planning requested again after an earlier hand-off — not handing off " +
        `to planning, ${fallThrough}`,
      { repo, issueNumber },
    );
  } else if (
    planningRequest && !ctx.issueLabels.includes(PLANNING_HANDOFF_ANCHOR)
  ) {
    logger.warn(
      `Planning requested on an issue without \`${PLANNING_HANDOFF_ANCHOR}\` ` +
        "— the hand-off is trusted only on that anchor, so not handing off " +
        `to planning, ${fallThrough}`,
      { repo, issueNumber, labels: ctx.issueLabels.join(",") },
    );
  } else if (planningRequest && planningImageGate.withheld) {
    logger.warn(planningImageGate.auditMessage ?? "", {
      repo,
      issueNumber,
      untrustedImages: planningImageGate.imageCount,
    });
  } else if (planningRequest) {
    if (committed) {
      const failed = await pushCommittedBranchForHandoff(state, deps);
      if (failed) return { blocked, declared: true, result: failed };
    }
    const handoff = await handOffToPlanning({
      ghClient: planningClient!,
      repo,
      issueNumber,
      githubUser,
      reason: planningRequest.reason,
      outputSnippet: publishableSnippet(claudeOutput),
      logger,
      ...(committed ? { committedBranch: state.branchName } : {}),
      deps: { ensureLabelExists: deps.github.ensureLabelExists },
    });
    if (handoff.applied) {
      logger.info("Too large for one PR — handed off to planning", {
        repo,
        issueNumber,
      });
      return {
        blocked,
        declared: true,
        result: {
          category: "unknown",
          status: "early_exit",
          reason: "handed off to planning",
          expectedSkip: true,
          outcome: handoff.outcome,
        },
      };
    }
  }

  // A valid time deferral never reaches here — every `kind === "valid"`
  // branch above returns. An invalid marker, and a planning marker with no
  // usable reason, still count: on the committed path those must be retried
  // rather than raise a PR (Issues #3088, #4227). The no-changes caller
  // ignores `declared` and keeps its own fall-through.
  const planningMarker = !blocked && hasPlanningRequestMarker(claudeOutput);
  const declared = blocked !== undefined || planningRequest !== undefined ||
    timeDeferral?.kind === "invalid" || planningMarker || blockedNotOpen;

  return { blocked, declared, selfFiledDependency };
}
