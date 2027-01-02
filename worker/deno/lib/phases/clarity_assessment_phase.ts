/**
 * Phase 2 — Clarity Assessment.
 *
 * Routes issues with special labels and runs the clarity heuristic. An
 * approved issue is never handed back to a human (Issue #4298): when the
 * heuristic finds it vague, the run proceeds and the agent states the
 * assumptions it made, as the issue prompt instructs. Single responsibility:
 * route the issue to the handler its labels name, or let Claude work on it.
 *
 * At intake (Issues #5971, #6334) a verification-only issue that carries
 * `Requires deployment of #N` is closed, or deferred a week at a time while open
 * issues wait on it, and one without that line in a milestone is removed from
 * it; the claim is released each way. Everything
 * else, a mixed issue included, is admitted unchanged. The intake runs after
 * the label routing and before the documentation bypass, so documentation
 * issues are checked too.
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
import { LABEL_DEFAULTS } from "../config_defaults.ts";
import {
  type MixedVerificationIntakeDeps,
  renderDependantHoldComment,
  renderEvidenceDetachComment,
  runMixedVerificationIntake,
  VERIFICATION_ONLY_HELD_MARKER,
} from "../mixed_verification_intake.ts";
import { bodyDeclaresDependency } from "../blocked_deferral.ts";
import { buildTimeDeferralLine } from "../time_deferral.ts";
import { issueCommentsContainMarker } from "../issue_comment_pages.ts";
import type { AlertDedupAuthorOptions } from "../alert_dedup_authors.ts";
import { upsertWorkerRecordLine } from "../worker_record_block.ts";
import type { GhCommandFn } from "../issue_routing_github.ts";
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

/** How long a held verification-only issue waits before its next check. */
const DEPENDANT_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

/** The most open issues read from this repository when looking for dependants. */
const LOCAL_DEPENDANT_LIMIT = 1000;

/** The most hits read from the search across the owner's other repositories. */
const REMOTE_DEPENDANT_LIMIT = 100;

/** The production effects of the mixed-verification intake (Issue #5971). */
export function buildProductionIntakeDeps(
  ctx: IssueContext,
  ghCommandFn?: GhCommandFn,
  nowMs: () => number = Date.now,
  authorOptions: AlertDedupAuthorOptions = {},
): MixedVerificationIntakeDeps {
  const { repo, issueNumber } = ctx;
  const gh = async (args: string[]): Promise<string> => {
    const { runGhCommand } = await import("../github.ts");
    return await (ghCommandFn ?? runGhCommand)(args);
  };
  return {
    findOpenDependants: async () => {
      const found: unknown = JSON.parse(
        await gh([
          "issue",
          "list",
          "--repo",
          repo,
          "--state",
          "open",
          "--json",
          "number,body",
          "--limit",
          String(LOCAL_DEPENDANT_LIMIT),
        ]),
      );
      if (!Array.isArray(found)) {
        throw new Error("gh issue list did not return a list");
      }
      // Both spellings of this repository, in both forms the gate reads.
      const forms = [undefined, repo].flatMap((from) =>
        [undefined, true as const].map((deployment) => ({
          dependency: { number: issueNumber, repo: from, deployment },
          dependencies: [],
          reason: "",
        }))
      );
      const local = found.flatMap((issue) => {
        if (
          typeof issue?.number !== "number" || typeof issue.body !== "string"
        ) {
          throw new Error("gh issue list returned a malformed issue");
        }
        return issue.number !== issueNumber &&
            forms.some((form) => bodyDeclaresDependency(issue.body, form))
          ? [`#${issue.number}`]
          : [];
      });
      // The gate also honours `Depends on owner/repo#N` from other repositories.
      const remote: unknown = JSON.parse(
        await gh([
          "search",
          "issues",
          `"${repo}#${issueNumber}"`,
          "--match",
          "body",
          "--owner",
          repo.split("/")[0]!,
          "--state",
          "open",
          "--limit",
          String(REMOTE_DEPENDANT_LIMIT),
          "--json",
          "number,body,repository",
        ]),
      );
      if (!Array.isArray(remote)) {
        throw new Error("gh search issues did not return a list");
      }
      const qualified = {
        dependency: { number: issueNumber, repo },
        dependencies: [],
        reason: "",
      };
      const dependants = local.concat(remote.flatMap((issue) => {
        const from: unknown = issue?.repository?.nameWithOwner;
        if (
          typeof issue?.number !== "number" ||
          typeof issue.body !== "string" || typeof from !== "string"
        ) {
          throw new Error("gh search issues returned a malformed issue");
        }
        return from.toLowerCase() !== repo.toLowerCase() &&
            bodyDeclaresDependency(issue.body, qualified)
          ? [`${from}#${issue.number}`]
          : [];
      }));
      // A full listing may have cut a dependant off: neither close nor release.
      if (
        dependants.length === 0 &&
        (found.length >= LOCAL_DEPENDANT_LIMIT ||
          remote.length >= REMOTE_DEPENDANT_LIMIT)
      ) {
        throw new Error(
          "the dependant listing is full, so a waiting issue may be missing",
        );
      }
      return dependants;
    },
    holdForDependants: async (dependants) => {
      const view = JSON.parse(
        await gh([
          "issue",
          "view",
          String(issueNumber),
          "--repo",
          repo,
          "--json",
          "body",
        ]),
      );
      if (typeof view?.body !== "string") {
        throw new Error("gh issue view returned no body");
      }
      await gh([
        "issue",
        "edit",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        upsertWorkerRecordLine(
          view.body,
          buildTimeDeferralLine(
            new Date(nowMs() + DEPENDANT_RECHECK_MS).toISOString()
              .replace(/\.\d{3}Z$/, "Z"),
          ),
          { replaces: /^Deferred until / },
        ),
      ]);
      const commented = await issueCommentsContainMarker(
        repo,
        issueNumber,
        VERIFICATION_ONLY_HELD_MARKER,
        gh,
        authorOptions,
      );
      if (commented) return;
      await gh([
        "issue",
        "comment",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        renderDependantHoldComment(dependants),
      ]);
    },
    closeVerificationOnly: async (comment) => {
      await gh([
        "issue",
        "close",
        String(issueNumber),
        "--repo",
        repo,
        "--reason",
        "not planned",
        "--comment",
        comment,
      ]);
    },
    detachFromMilestone: async (milestone) => {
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
  };
}

export async function workOnIssueClarityPhase(
  ctx: IssueContext,
  state: PhaseState,
  deps: WorkerDeps,
  intakeDeps: MixedVerificationIntakeDeps = buildProductionIntakeDeps(
    ctx,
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

  // Mixed verification intake (Issues #5971, #6334): runs before the
  // documentation bypass, so documentation issues are checked too. A
  // verification-only issue is closed, deferred for its dependants or removed
  // from its milestone and the claim is released; a mixed issue is admitted
  // unchanged. A failed close, hold or removal fails the run.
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
  if (intake.kind === "closed") {
    logger.info(
      "Verification-only issue closed with its results unknown (Issue #6334)",
      { repo, issueNumber, prerequisites: intake.prerequisites },
    );
    await releaseClaimForRouting(ctx, deps, "verification_only_closed");
    return {
      category: "unknown",
      status: "early_exit",
      reason: `verification_only_closed: delivered code tracked by ${
        intake.prerequisites.map((n) => `#${n}`).join(", ")
      }`,
    };
  }
  if (intake.kind === "held") {
    logger.info(
      "Verification-only issue held open for its dependants (Issue #6334)",
      { repo, issueNumber, dependants: intake.dependants },
    );
    await releaseClaimForRouting(ctx, deps, "verification_only_held");
    return {
      category: "unknown",
      status: "early_exit",
      reason: `verification_only_held: ${
        intake.dependants.join(", ")
      } waits on this issue`,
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
