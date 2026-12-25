/**
 * Phase 2 — Clarity Assessment.
 *
 * Routes issues with special labels and runs the clarity heuristic. An
 * approved issue is never handed back to a human (Issue #4298): when the
 * heuristic finds it vague, the run proceeds and the agent states the
 * assumptions it made, as the issue prompt instructs. Single responsibility:
 * route the issue to the handler its labels name, or let Claude work on it.
 *
 * At intake, an issue whose acceptance criteria mix executable criteria with
 * post-release verification criteria is split (Issue #5971): the verification
 * criteria move to a filed evidence successor, and the claim is released so the
 * next cycle implements the code-only issue. The split runs after the label
 * routing and before the documentation bypass, so documentation issues are
 * checked too.
 *
 * Extracted from worker/deno/lib/issue_worker.ts (Issue #1527).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../issue_worker_types.ts";
import type { WorkerDeps } from "../issue_worker_wiring.ts";
import { analyseIssueClarity } from "../../commands/assess_clarity.ts";
import { ROUTE_ISSUE_VIBECODER_REPO } from "../../commands/route_issue.ts";
import { LABEL_DEFAULTS } from "../config_defaults.ts";
import {
  type MixedVerificationIntakeDeps,
  renderEvidenceDetachComment,
  runMixedVerificationIntake,
} from "../mixed_verification_intake.ts";
import {
  type AlertDedupAuthorOptions,
  parseIssueViewCommentRows,
  selectFleetAuthoredComments,
} from "../alert_dedup_authors.ts";
import type { GhCommandFn } from "../issue_routing_github.ts";
import type { RoutingDecision } from "../issue_routing_classifier.ts";
import type { AttestationOptions } from "../self_diagnostic_attestation.ts";
import { MIXED_VERIFICATION_REJECTED_MARKER } from "../failure_diagnosis.ts";
import { classifyRunFailure } from "../run_outcome_classifier.ts";

/**
 * Release the worker's claim on an issue so a different priority handler
 * can pick it up on the next cycle. Without this, a clarity early-exit
 * leaves the issue assigned with a CLAIM_LOCK comment, no heartbeat, and
 * the heartbeat-recovery sweep only unassigns after 30 minutes — causing
 * the issue to loop through priority 2 every cycle (observed on FLEET#1626,
 * private-repo-17#1085).
 */
async function releaseClaimForRouting(
  ctx: IssueContext,
  deps: WorkerDeps,
  routingReason: string,
): Promise<void> {
  const { repo, issueNumber, githubUser } = ctx;
  try {
    const ghClient = deps.github.createClient(deps.logger);
    await ghClient.unassignIssue(repo, issueNumber, [githubUser]);
  } catch (err) {
    deps.logger.warn("Failed to release claim while routing", {
      repo,
      issueNumber,
      routingReason,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The production effects of the mixed-verification intake (Issue #5971).
 *
 * The successor is filed through `fileRoutedIssue`, the sanctioned routing
 * chokepoint, with no labels (a worker must never self-authorise a reserved
 * label) and no milestone. The filing is recorded in the audit chain when a
 * trusted person approved the parent, which is what lets the worker start the
 * successor after deployment (`collect_split_verification_candidates.ts`). `issue_routing_filing.ts` is loaded lazily, as
 * `github.ts` does, to keep the module cycle out of the static import graph.
 */
export function buildProductionIntakeDeps(
  ctx: IssueContext,
  deps: WorkerDeps,
  ghCommandFn?: GhCommandFn,
  authors?: AlertDedupAuthorOptions,
  attestation?: AttestationOptions,
): MixedVerificationIntakeDeps {
  const { repo, issueNumber, config } = ctx;
  const logger = deps.logger;
  const decision: RoutingDecision = {
    owner_repository: repo,
    subject_repository: repo,
    issue_kind: "diagnostic",
    reason:
      `post-release verification split from #${issueNumber} at intake (Issue #5971)`,
  };
  return {
    attestSuccessor: async (number, draft) => {
      const { composeRoutedIssueBody } = await import(
        "../issue_routing_filing.ts"
      );
      const { attestSplitVerification } = await import(
        "../collect_split_verification_candidates.ts"
      );
      const { runGhCommand } = await import("../github.ts");
      await attestSplitVerification(
        {
          repo,
          parentNumber: issueNumber,
          parentLabels: ctx.issueLabels,
          issueNumber: number,
          title: draft.title,
          body: composeRoutedIssueBody(draft, decision),
        },
        config,
        ctx.githubUser,
        ghCommandFn ?? runGhCommand,
        { log: (message) => logger.warn(message), ...attestation },
      );
    },
    fileSuccessor: async (draft) => {
      const { fileRoutedIssue } = await import(
        "../issue_routing_filing.ts"
      );
      const filed = await fileRoutedIssue(
        { title: draft.title, body: draft.body },
        {
          targetRepo: repo,
          context: {
            vibeCoderRepo: ROUTE_ISSUE_VIBECODER_REPO,
            productRepos: config.repos,
          },
          decision,
          logger,
          ghCommandFn,
          authors,
        },
      );
      return { action: filed.action, number: filed.number };
    },
    readIssueBody: async (number) => {
      const { runGhCommand } = await import("../github.ts");
      const output = await (ghCommandFn ?? runGhCommand)([
        "issue",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        "body",
      ]);
      const parsed = JSON.parse(output) as { body?: unknown } | null;
      if (typeof parsed?.body !== "string") {
        throw new Error(`gh issue view #${number} returned no "body" field`);
      }
      return parsed.body;
    },
    editIssueBody: async (body) => {
      const ghClient = deps.github.createClient(logger);
      await ghClient.editIssue(repo, issueNumber, { body });
    },
    detachFromMilestone: async (milestone) => {
      const { runGhCommand } = await import("../github.ts");
      const gh = ghCommandFn ?? runGhCommand;
      await gh([
        "issue",
        "edit",
        String(issueNumber),
        "--repo",
        repo,
        "--remove-milestone",
      ]);
      await gh([
        "issue",
        "comment",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        renderEvidenceDetachComment(milestone, "at intake"),
      ]);
    },
    askDecision: async (question) => {
      const { runGhCommand } = await import("../github.ts");
      const gh = ghCommandFn ?? runGhCommand;
      const output = await gh([
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        repo,
        "--json",
        "comments",
      ]);
      const parsed = JSON.parse(output) as { comments?: unknown } | null;
      if (!Array.isArray(parsed?.comments)) {
        throw new Error(
          `gh issue view #${issueNumber} returned no "comments" array`,
        );
      }
      const same = parseIssueViewCommentRows(parsed.comments).filter((row) =>
        row.body === question
      );
      const posted = await selectFleetAuthoredComments(
        same,
        "mixed verification split decision",
        authors ?? {},
        (m) => logger.warn(m),
        "so the question is posted again",
      );
      if (posted.length > 0) return;
      await gh([
        "issue",
        "comment",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        question,
      ]);
    },
  };
}

export async function workOnIssueClarityPhase(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  intakeDeps: MixedVerificationIntakeDeps = buildProductionIntakeDeps(
    ctx,
    deps,
  ),
): Promise<PhaseResult> {
  const {
    repo,
    issueNumber,
    issueLabels,
    issueBody,
    issueTitle,
    config,
  } = ctx;
  const logger = deps.logger;

  // Label routing — special labels cause early exit. The worker still holds
  // the claim at this point (setup phase claimed it), so we must unassign
  // before returning so the corresponding priority handler (refinement /
  // question / planning) can pick the issue up on the next cycle.
  if (issueLabels.includes(config.refineIssueLabel)) {
    logger.info("Issue has refine label, routing to refinement", {
      repo,
      issueNumber,
    });
    await releaseClaimForRouting(ctx, deps, "refine_label_routing");
    return {
      category: "unknown",
      status: "early_exit",
      reason: "refine_label_routing",
    };
  }
  if (issueLabels.includes(config.questionLabel)) {
    logger.info("Issue has question label, routing to question handler", {
      repo,
      issueNumber,
    });
    await releaseClaimForRouting(ctx, deps, "question_label_routing");
    return {
      category: "unknown",
      status: "early_exit",
      reason: "question_label_routing",
    };
  }
  if (issueLabels.includes(config.planningLabel)) {
    // The issue finder already excludes planning-labelled issues, so if we
    // got here the label was added between the find and the fetch (e.g. by
    // a previous churn escalation cycle). Remove it and proceed with
    // implementation rather than bouncing the issue indefinitely.
    // Issue #345, Issue #1215: Regression — the Deno migration lost the
    // actual label removal that the bash version performed.
    logger.info(
      "Planning label found after issue was selected for implementation — removing stale label and proceeding",
    );
    try {
      const ghClient = deps.github.createClient(logger);
      await ghClient.removeLabel(repo, issueNumber, config.planningLabel);
    } catch (err) {
      logger.warn("Failed to remove stale planning label (non-fatal)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Mixed verification intake (Issue #5971): an issue whose criteria mix code
  // with post-release verification is split before anything else runs. The
  // verification moves to an evidence successor and the claim is released, so
  // the next cycle re-reads the body and implements the code part. Runs before
  // the documentation bypass, so documentation issues are checked too. An issue
  // that is pure post-release verification and sits in a milestone is removed
  // from the milestone instead, so the milestone does not wait on its own
  // rollup; the claim is released and the issue runs outside it. An evidence
  // successor that does not carry what the split needs is a trusted decision:
  // the one choice was asked on the issue, the claim is released and no label
  // is added (the worker re-checks on its next claim). Every other refusal
  // fails the run.
  const intake = await runMixedVerificationIntake(
    { issueNumber, issueTitle, issueBody, milestone: ctx.milestoneTitle },
    intakeDeps,
  );
  if (intake.kind === "detached") {
    logger.info(
      "Post-release verification issue removed from its milestone (Issue #5971)",
      { repo, issueNumber, milestone: intake.milestone },
    );
    await releaseClaimForRouting(ctx, deps, "mixed_verification_detached");
    return {
      category: "unknown",
      status: "early_exit",
      reason:
        `mixed_verification_detached: removed from milestone '${intake.milestone}'`,
    };
  }
  if (intake.kind === "split") {
    logger.info(
      "Mixed verification criteria moved to an evidence successor (Issue #5971)",
      {
        repo,
        issueNumber,
        successor: intake.successor,
        action: intake.action,
      },
    );
    await releaseClaimForRouting(ctx, deps, "mixed_verification_split");
    return {
      category: "unknown",
      status: "early_exit",
      reason:
        `mixed_verification_split: verification moved to #${intake.successor}`,
    };
  }
  if (intake.kind === "decision_needed") {
    logger.info(
      "Mixed verification split needs a trusted decision; the one choice was asked on the issue (Issue #5971)",
      { repo, issueNumber, successor: intake.successor },
    );
    await releaseClaimForRouting(
      ctx,
      deps,
      "mixed_verification_decision_needed",
    );
    return {
      category: "unknown",
      status: "early_exit",
      reason:
        `mixed_verification_decision_needed: evidence successor #${intake.successor} needs a trusted choice`,
    };
  }
  if (intake.kind === "rejected") {
    logger.error("Mixed verification intake rejected the issue (Issue #5971)", {
      repo,
      issueNumber,
      cause: intake.cause,
    });
    await releaseClaimForRouting(ctx, deps, "mixed_verification_rejected");
    const reason = `${MIXED_VERIFICATION_REJECTED_MARKER} ${intake.cause}`;
    return {
      status: "failure",
      category: "internal_error",
      reason,
      classification: classifyRunFailure("internal_error", reason, true),
    };
  }

  // Documentation label bypass (Issue #1190): simple tasks skip clarity assessment
  const lowerLabels = issueLabels.map((l) => l.toLowerCase());
  if (lowerLabels.includes(LABEL_DEFAULTS.documentationLabel.toLowerCase())) {
    logger.info("Documentation label found, bypassing clarity assessment");
    state.clarityStatus = "skipped";
    return { status: "continue" };
  }

  // Scope alone does not identify missing information (Issue #4147). The
  // heuristic also counts clear numbered requirements as "too_complex";
  // leave decomposition to implementation instead of asking a human whether
  // to split an already-approved assignment. Genuine clarity questions remain.
  const clarity = analyseIssueClarity(issueTitle, issueBody, issueLabels);
  if (clarity.isClear || clarity.reason === "too_complex") {
    state.clarityStatus = "assessed_clear";
    logger.info("Issue is clear, proceeding with implementation");
    return { status: "continue" };
  }

  // Issue #4298: an approved issue is never handed back to a human. The
  // clarifying questions used to be posted with `needs-human` and the claim
  // released; the round cap then proceeded anyway after three rounds. The
  // first round now does what the cap did: proceed, with the agent stating
  // the assumptions it made in its PR summary (`prompts/issue/prompt.md`).
  logger.info(
    "Issue looks unclear — proceeding with stated assumptions (Issue #4298)",
    { repo, issueNumber, reason: clarity.reason, questions: clarity.questions },
  );
  state.clarityStatus = "skipped";
  return { status: "continue" };
}
