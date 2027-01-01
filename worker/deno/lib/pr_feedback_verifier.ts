/** Independent verification of a review-fix round's committed head (#3784). */
import {
  buildSyncedPrBodyCandidate,
  type SyncPrBodyInput,
} from "./pr_body_sync.ts";
import { runGitCommand } from "./git_timeout.ts";
import type { Logger, Result } from "../types.ts";
import { prResponseMessagePath } from "./pr_branch_preparation.ts";
import {
  earlierFindingGaps,
  extractEarlierFindings,
  verifiedEarlierDisproofs,
} from "./earlier_findings.ts";
import { neutraliseAgentMarkers } from "./agent_marker_neutralisation.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  buildPrePrVerifierGateComment,
  defaultPrePrVerifierDeps,
  prePrVerifierBlocked,
  type PrePrVerifierDeps,
  runPrePrVerifier,
} from "./pre_pr_verifier.ts";

export interface FeedbackVerifierInput extends
  Pick<
    SyncPrBodyInput,
    "branchName" | "workerName" | "githubUser" | "runId"
  > {
  repo: string;
  prNumber: number;
  repoPath: string;
  commentBody: string;
  timeoutSeconds: number;
  logger: Logger;
  /** A no-push rebuttal still needs a conclusive independent verdict. */
  settlementOnly?: boolean;
  agentReply?: string;
}

export type FeedbackVerificationResult = Result<void> & {
  settlementVerified?: boolean;
  /** Why the verifier could not run, when it was not checked (Issue #6315). */
  notCheckedReason?: string;
  /** An earlier finding is still true but waits on something else (Issue #6108). */
  findingBlocked?: boolean;
  evidenceReply?: string;
  revisions?: { headSha: string; baseSha: string };
};
export interface FeedbackVerifierDeps {
  runGh: (args: string[]) => Promise<string>;
  ask: PrePrVerifierDeps["ask"];
  verify?: typeof runPrePrVerifier;
  runGitCommand?: typeof runGitCommand;
  buildCandidate?: typeof buildSyncedPrBodyCandidate;
}

/**
 * Incomplete evidence (a blocked verdict) holds the review open. An unavailable
 * verifier (could not run) is logged and does not block: it never means fixed,
 * the fix can be pushed but its review stays outstanding for independent review.
 * A no-change rebuttal requires a conclusive verdict. Mirrors the
 * new-PR path in `phases/completion_phase.ts` (Issue #3395; Issue #4509).
 */
export async function verifyFeedbackFix(
  input: FeedbackVerifierInput,
  deps: FeedbackVerifierDeps,
): Promise<FeedbackVerificationResult> {
  try {
    const read = await readPrMetadata(input, deps.runGh);
    if (!read.ok) {
      // Issue #6536: the PR could not be read at all, so the verifier never
      // ran. That is no verdict on the fix: report it as not checked, so it
      // takes the bounded #6315/#6339 path instead of a recovery session on
      // findings that do not exist.
      const reason = `the PR metadata could not be read: ${read.reason}`;
      input.logger.warn(
        "Review-fix verifier not checked — PR metadata unreadable (Issue #6536)",
        { repo: input.repo, prNumber: input.prNumber, reason },
      );
      return notChecked(input, reason);
    }
    const pr = JSON.parse(read.text);
    if (
      typeof pr.baseRefName !== "string" || !pr.baseRefName ||
      typeof pr.title !== "string" || typeof pr.body !== "string" ||
      typeof pr.headRefName !== "string" || !pr.headRefName
    ) {
      throw new Error("PR metadata is incomplete");
    }
    let summaryContent = pr.body;
    try {
      const candidate =
        await (deps.buildCandidate ?? buildSyncedPrBodyCandidate)(
          { ...input, beforeSha: undefined },
          {
            logger: input.logger,
            runGitCommand: deps.runGitCommand ?? runGitCommand,
            runGhCommand: deps.runGh,
          },
          pr,
        );
      if (!candidate.ok) throw candidate.error;
      if (candidate.value.kind === "candidate") {
        summaryContent = candidate.value.body;
      } else {
        input.logger.info("Review-fix verifier retains the live PR body", {
          prNumber: input.prNumber,
          reason: candidate.value.reason,
        });
      }
    } catch (error) {
      throw new Error(
        `Cannot build review-fix body for PR #${input.prNumber} on ${input.branchName}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    let response = input.agentReply ?? "";
    try {
      if (input.agentReply === undefined) {
        response = await Deno.readTextFile(
          prResponseMessagePath(input.repoPath),
        );
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const result = await (deps.verify ?? runPrePrVerifier)({
      repo: input.repo,
      issueNumber: input.prNumber,
      issueTitle: pr.title,
      issueBody:
        `${summaryContent}\n\nAgent reply (untrusted evidence to verify independently):\n${response}`,
      repoPath: input.repoPath,
      baseRef: `origin/${pr.baseRefName}`,
      summaryPath: "docs/archive/pr-summaries/feedback-verifier-pr-body.md",
      summaryContent,
      changedFiles: null,
      previousFindings: extractEarlierFindings(input.commentBody),
      timeoutSeconds: input.timeoutSeconds,
      logger: input.logger,
    }, { ...defaultPrePrVerifierDeps, ask: deps.ask });
    if (result.status === "not_checked") {
      input.logger.warn(
        "Review-fix verifier not checked — not read as clean, does not block or charge (Issues #4509, #6315)",
        { repo: input.repo, prNumber: input.prNumber, reason: result.reason },
      );
      return notChecked(input, result.reason);
    }
    input.logger.info("Review-fix verifier verdicts", {
      repo: input.repo,
      prNumber: input.prNumber,
      earlierFindings: result.review.earlierFindings ?? [],
      findings: result.review.findings.length,
    });
    const previous = extractEarlierFindings(input.commentBody);
    const verdicts = result.review.earlierFindings ?? [];
    const git = deps.runGitCommand ?? runGitCommand;
    const disproved = result.revisions === undefined
      ? new Set<number>()
      : await verifiedEarlierDisproofs(previous, verdicts, {
        ...result.revisions,
        readSource: async (sha, file) => {
          const r = await git(["show", `${sha}:${file}`], {
            cwd: input.repoPath,
          });
          return r.ok && r.value.code === 0 ? r.value.stdout : null;
        },
      });
    const gaps = earlierFindingGaps(previous, verdicts, disproved);
    const additionalGaps = gaps.filter((gap) =>
      !result.review.findings.some((finding) =>
        finding.file === gap.file && finding.line === gap.line &&
        finding.problem === gap.problem
      )
    );
    if (prePrVerifierBlocked(result) || gaps.length > 0) {
      return {
        ok: false,
        error: new Error(
          buildPrePrVerifierGateComment({
            ...result.review,
            findings: [...result.review.findings, ...additionalGaps],
          }),
        ),
      };
    }
    const evidenceReply = verdicts.filter((v) => disproved.has(v.index)).map((
      v,
    ) =>
      `Finding ${v.index} independently disproved: ${v.note.trim()} (head ${
        v.evidence!.headSha
      }, base ${v.evidence!.baseSha}; contract: ${
        v.evidence!.contract.file
      }; sources: ${v.evidence!.sources.map((s) => s.file).join(", ")}).`
    ).join("\n");
    return {
      ok: true,
      value: undefined,
      settlementVerified: true,
      ...(verdicts.some((v) => v.verdict === "blocked")
        ? { findingBlocked: true }
        : {}),
      ...(evidenceReply
        ? {
          evidenceReply:
            neutraliseAgentMarkers(redactSecrets(evidenceReply)).text,
          revisions: result.revisions,
        }
        : {}),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * A verifier that could not run. Issue #6339: the reason travels with the
 * settlement failure too, so the caller can tell an outage from a verdict once
 * the fix is pushed.
 */
function notChecked(
  input: Pick<FeedbackVerifierInput, "settlementOnly">,
  reason: string,
): FeedbackVerificationResult {
  return input.settlementOnly
    ? {
      ok: false,
      error: new Error(
        `Independent rebuttal verification was not checked: ${reason}`,
      ),
      notCheckedReason: reason,
    }
    : {
      ok: true,
      value: undefined,
      settlementVerified: false,
      notCheckedReason: reason,
    };
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * The PR's `baseRefName,headRefName,headRefOid,title,body,files`, as `gh pr view --json`
 * gives them. Issue #6536: `gh pr view` spends the GraphQL quota, so when it
 * fails the same fields are read over REST, which has its own quota and which
 * the primary-quota latch lets through (`isQuotaExemptGhCall`). Only a `gh`
 * call that fails is reported as unreadable; text that `gh` did return is
 * left for the caller to validate, so malformed metadata still fails closed.
 */
async function readPrMetadata(
  input: Pick<FeedbackVerifierInput, "repo" | "prNumber" | "logger">,
  runGh: FeedbackVerifierDeps["runGh"],
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let graphqlError: string;
  try {
    return {
      ok: true,
      text: await runGh([
        "pr",
        "view",
        String(input.prNumber),
        "--repo",
        input.repo,
        "--json",
        "baseRefName,headRefName,headRefOid,title,body,files",
      ]),
    };
  } catch (error) {
    graphqlError = errorText(error);
  }
  input.logger.warn(
    "Review-fix verifier: gh pr view failed, reading the PR over REST (Issue #6536)",
    { repo: input.repo, prNumber: input.prNumber, error: graphqlError },
  );
  const pull = `repos/${input.repo}/pulls/${input.prNumber}`;
  let metaText: string;
  let listed: string;
  try {
    metaText = await runGh([
      "api",
      pull,
      "--jq",
      '{baseRefName: .base.ref, headRefName: .head.ref, headRefOid: .head.sha, title: .title, body: (.body // "")}',
    ]);
    // One JSON string per line, so a path holding a newline stays whole.
    listed = await runGh([
      "api",
      `${pull}/files?per_page=100`,
      "--paginate",
      "--jq",
      ".[] | .filename | @json",
    ]);
  } catch (error) {
    return {
      ok: false,
      reason: `gh pr view failed (${graphqlError}); the REST read failed too (${
        errorText(error)
      })`,
    };
  }
  // Parse errors are not caught here: malformed text fails closed.
  const files = listed.split("\n").filter((line) => line.trim() !== "")
    .map((line) => {
      const path: unknown = JSON.parse(line);
      if (typeof path !== "string") {
        throw new Error("the REST file list is malformed");
      }
      return { path };
    });
  return {
    ok: true,
    text: JSON.stringify({ ...JSON.parse(metaText), files }),
  };
}
