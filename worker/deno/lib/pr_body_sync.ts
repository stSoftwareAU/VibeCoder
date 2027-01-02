/**
 * PR body refresh for a fix run (Issue #3089).
 *
 * The PR body is assembled once, at PR creation, from
 * `docs/archive/pr-summaries/pr-summary-<N>.md` (and a handful of other
 * sections — evidence, milestone, bump note, footer). A sync never files an
 * issue: a criterion still `partial` or `missing` is named on the PR at
 * completion instead (Issues #4146, #4234), so the degraded-run and
 * partial-delivery sections and the follow-up filing they carried (Issues
 * #3350, #3506, #3678) are gone.
 * Before Issue #3089, a review-fix run that
 * rewrote that summary file and pushed new commits never touched the PR body
 * again, so a reviewer reading the description kept seeing the original summary
 * while the diff underneath it changed.
 *
 * The shared assembler is used by completion and by refresh callers. Most
 * fix-run processors rebuild the body from the summary file and publish with
 * `gh pr edit` after a push, but only when the summary actually changed. The
 * babysitter also adopts a marker-less PR on its own worker branch. Staleness
 * is decided by a digest of the summary content the live body was built
 * from, recorded inside the body itself (see {@link PR_SUMMARY_DIGEST_PREFIX}).
 * Comparing that recorded digest against the summary at HEAD survives any
 * number of missed syncs — a human push, a run that ended on a path with no
 * sync call, or a processor that never called this module — unlike diffing
 * against a single pre-push SHA, which only catches a change made by *this*
 * run (Issue #3315). A body built before this change carries no digest
 * marker; for that legacy shape the before-push-SHA diff this module always
 * used is still how staleness is decided. It never touches a PR body the
 * worker did not originally author (no {@link WORKER_PR_MARKER_PREFIX}
 * marker), except a marker-less body on the run's own worker issue branch,
 * which is adopted (Issue #3804; see {@link syncPrBodyFromSummary}). It never
 * overwrites the body when the summary file was deleted — a missing file is
 * treated as "nothing to refresh", not as "blank the body".
 *
 * Issue #6564: when a merged child PR wrote the summary at the head, the body
 * is not rebuilt from it. The live body is kept, the child's summary is added
 * under a heading naming the child PR and the new digest is recorded (see
 * `stacked_child_summary.ts`).
 *
 * Issue #4712: an adopted body is built from the summary COMMITTED at the
 * pushed head, never from the working tree. A recovery turn can leave uncommitted
 * summary edits while HEAD is still the pushed head, and the body must describe
 * only what the branch holds. The caller passes that sha as
 * {@link SyncPrBodyInput.committedHeadSha}; publication is then skipped unless
 * `origin/<branchName>` is still that sha.
 *
 * The digest is of the summary alone (Issue #4234). A facts file beside the
 * summary is not part of the digest and is not rendered into the body.
 *
 * The feedback, CI, merge-conflict and agent-PR adoption paths call
 * {@link runPrBodySync}, which logs failures without failing their repair. The
 * fleet PR babysitter calls {@link syncPrBodyFromSummary} directly and
 * propagates a publication failure so it cannot dismiss a review while the
 * description remains stale. The Issue #3760 digest-reconcile pass compares
 * the live digest with the summary at the PR head and invokes this function
 * only when they differ, covering pushes that did not use those repair paths.
 *
 * The rebuilt body also carries over the hidden sub-agent tier marker (Issue
 * #3403) the live body carries, so a review-fix refresh keeps attributing
 * the PR to the tier of the issue run that opened it rather than silently
 * dropping the marker.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assignmentIdFromBody,
  buildAssignmentIdMarker,
  neutraliseAssignmentIdMarkers,
} from "./pr_body.ts";

import type { IssueSubAgentTier, Logger, Result } from "../types.ts";
import type { runGitCommand as runGitCommandType } from "./git_timeout.ts";
import {
  buildIdempotencyMarker,
  buildSubAgentTierMarker,
  ensurePrReferencesIssue,
  neutraliseSubAgentTierMarkers,
  subAgentTierFromBody,
  WORKER_PR_MARKER_PREFIX,
} from "./pr_body.ts";
import { buildWorkerFooter } from "./worker_identity.ts";
import {
  DRAFT_CONTINUATION_MARKER,
  opensWithDraftContinuationMarker,
} from "./draft_continuation_pr.ts";
import { issueNumberFromBranch } from "./issue_branch_candidates.ts";
import { loadCommittedPrSummary, loadPrSummary } from "./pr_summary_loader.ts";
import {
  findBranchEvidenceImages,
  formatBranchEvidenceSection,
} from "./screenshot_validation.ts";
import {
  convertEvidenceImagesToRawUrls,
  findScreenshotReferences,
} from "./pr_evidence.ts";
import { resolveImagePaths } from "./image_path_resolver.ts";
import {
  APPLIED_BUMP_NOTE_PREFIX,
  MILESTONE_CHILD_BUMP_NOTE,
} from "./bump_deps.ts";
import { escapeRegExp } from "./regexp_escape.ts";
import {
  buildMissingCriteriaPrNote,
  findMissingCriteria,
  hasCriteriaLessPartOf,
  neutraliseOtherIssueClosingKeywords,
  withholdIssueClose,
} from "./missing_criterion_close_guard.ts";
import {
  buildUnknownEvidenceSection,
  partitionUnmetCriteria,
} from "./mixed_verification_intake.ts";
import { GITHUB_ISSUE_BODY_MAX_CHARS } from "./idle_task_body_limit.ts";
import {
  extractBundlePrSection,
  narrowBundlePrSection,
} from "./issue_bundling.ts";
import {
  degradePrBodyToGitHubLimit,
  isGitHubBodyTooLongMessage,
  prSummaryFilePath,
} from "./pr_body_length.ts";
import {
  appendStackedChildSummary,
  findStackedChildPr,
} from "./stacked_child_summary.ts";

/** Relative path of the PR summary file inside a repo checkout. */
function prSummaryPath(issueNumber: number): string {
  return `docs/archive/pr-summaries/pr-summary-${issueNumber}.md`;
}

/**
 * Marker prefix recording the SHA-256 digest of the summary content a PR
 * body was assembled from (Issue #3315). Followed by 64 lowercase hex
 * characters and `" -->`.
 */
export const PR_SUMMARY_DIGEST_PREFIX = '<!-- vibe-pr-summary sha256="';

/** Lowercase hex SHA-256 digest of `summaryContent`, encoded as UTF-8. */
export async function prSummaryDigest(summaryContent: string): Promise<string> {
  const bytes = new TextEncoder().encode(summaryContent);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The HTML-comment marker recording `digest` inside a PR body. */
export function buildSummaryDigestMarker(digest: string): string {
  return `${PR_SUMMARY_DIGEST_PREFIX}${digest}" -->`;
}

/**
 * The digest a PR body's marker records, or undefined when the body carries
 * none.
 *
 * Reads the LAST occurrence: the summary content opening the body may quote
 * an earlier sync's marker verbatim, and the real marker for this body
 * always follows the footer. Uses a fixed-width `{64}` quantifier rather
 * than a greedy/backtracking one.
 */
export function summaryDigestFromBody(body: string): string | undefined {
  const pattern = new RegExp(
    `${
      PR_SUMMARY_DIGEST_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }([0-9a-f]{64})" -->`,
    "g",
  );
  let last: string | undefined;
  for (const match of body.matchAll(pattern)) {
    last = match[1];
  }
  return last;
}

/**
 * Build the PR body text the same way PR creation does.
 *
 * Mirrors the assembly order in `completion_phase.ts`: summary (or the
 * fallback when it is empty — run through {@link neutraliseSubAgentTierMarkers}
 * either way, Issue #3403; then through {@link neutraliseOtherIssueClosingKeywords},
 * so a closing keyword quoted in the summary for any other issue cannot close
 * it on merge, Issue #4783), the already-formatted extra sections
 * (evidence, milestone, bump note — concatenated by the caller in creation
 * order), the worker footer, the idempotency marker, the summary-digest
 * marker (Issue #3315) recording `input.summaryDigest` so a later sync can
 * tell whether the summary has moved on without needing a pre-push SHA, then
 * — when `input.subAgentTier` is defined — the sub-agent tier marker (Issue
 * #3403). The result is run through `ensureReferences` last, exactly as PR
 * creation runs it through `ensurePrReferencesIssue`, unless a closure hold applies.
 *
 * Issue #3177: a summary whose `## Acceptance Criteria` block marks any
 * criterion `partial` or `missing` does not close the issue. Its closing keywords for the
 * issue become `Part of #N`, a `## Not closing #N` section names the unmet
 * criteria, and `ensureReferences` is skipped so no `Closes #N` is appended.
 * Unmet entries that are only unknown evidence (Issue #6334) do not withhold
 * the close; they are listed under `## External results not verified`.
 * With no parsed closure entries, a prose `Part of #N` also skips the append;
 * existing closing phrases remain. All-met entries still allow the append.
 */
export function assemblePrBody(input: {
  summaryContent: string;
  issueNumber: number;
  /** Trusted identity, required to reconcile qualified references. */
  issueIdentity?: import("./missing_criterion_close_guard.ts").IssueIdentity;
  extraSections: string;
  footer: string;
  /** SHA-256 digest (hex) of `summaryContent`, recorded in the body (Issue #3315). */
  summaryDigest: string;
  /**
   * The sub-agent tier the issue run that is assembling this body resolved
   * (Issue #3403). `undefined` only for a legacy PR body that never carried
   * one — every other caller must state the tier it ran with.
   */
  subAgentTier: IssueSubAgentTier | undefined;
  /** Worker-owned issue assignment, preserved on body refresh (Issue #3720). */
  assignmentId?: string;
  ensureReferences?: (body: string, issueNumber: number) => string;
}): string {
  const ensureReferences = input.ensureReferences ?? ensurePrReferencesIssue;
  // Issue #3403: neutralise any marker the summary quotes verbatim before it
  // is embedded, so a summary documenting the feature can never be read back
  // as a second, real tier marker.
  // Issue #4783: a closing keyword the summary quotes for any other issue is
  // neutralised before embedding, so GitHub does not close that issue on merge.
  const summaryContent = neutraliseOtherIssueClosingKeywords(
    neutraliseSubAgentTierMarkers(input.summaryContent),
    input.issueNumber,
    input.issueIdentity,
  );
  let body = summaryContent
    ? summaryContent + "\n\n"
    : `## Summary\n\nCloses #${input.issueNumber}.\n\n`;
  // Read from the neutralised summary: the notes quote the unmet criteria
  // verbatim, and a quoted "close #N" for another issue must not survive
  // into the body (Issue #4783). The status is unchanged by neutralising.
  const { owed, unknown } = partitionUnmetCriteria(
    findMissingCriteria(summaryContent),
  );
  const withholdClose = owed.length > 0;
  if (withholdClose) {
    body += buildMissingCriteriaPrNote(
      input.issueNumber,
      owed,
      input.issueIdentity &&
        input.issueIdentity.prRepo.toLowerCase() !==
          input.issueIdentity.issueRepo.toLowerCase()
        ? input.issueIdentity.issueRepo
        : undefined,
    ) + "\n";
  }
  // Issue #6334: results nobody here can observe are listed, never accepted.
  if (unknown.length > 0) body += buildUnknownEvidenceSection(unknown) + "\n";
  body += input.extraSections;
  body += input.footer;
  // A local issue marker would identify the wrong issue for a cross-repo PR.
  const crossRepo = input.issueIdentity !== undefined &&
    input.issueIdentity.prRepo.toLowerCase() !==
      input.issueIdentity.issueRepo.toLowerCase();
  if (!crossRepo) body += buildIdempotencyMarker(input.issueNumber);
  body += "\n" + buildSummaryDigestMarker(input.summaryDigest);
  if (input.subAgentTier !== undefined) {
    body += "\n" + buildSubAgentTierMarker(input.subAgentTier);
  }
  body = neutraliseAssignmentIdMarkers(body);
  if (input.assignmentId !== undefined) {
    body += "\n" + buildAssignmentIdMarker(input.assignmentId);
  }
  if (withholdClose) {
    return withholdIssueClose(body, input.issueNumber, input.issueIdentity);
  }
  // Local reference insertion cannot identify a foreign governing issue.
  if (crossRepo) return body;
  if (hasCriteriaLessPartOf(summaryContent, input.issueNumber)) return body;
  return ensureReferences(body, input.issueNumber);
}

/**
 * resolveImagePaths + raw-URL conversion at `headSha`, with the same
 * logging completion_phase does.
 *
 * `headSha` undefined (HEAD could not be resolved) skips the raw-URL
 * conversion step and logs the same warning completion_phase logs today —
 * the relative paths are left as-is rather than risk resolving against the
 * wrong commit.
 */
export async function finalisePrBodyImages(
  body: string,
  opts: {
    repoPath: string;
    githubRepo: string;
    headSha: string | undefined;
    committedFiles?: string[];
  },
  logger: Logger,
): Promise<string> {
  const committedFiles = opts.committedFiles;
  const imageResolution = await resolveImagePaths(
    body,
    opts.repoPath,
    committedFiles === undefined
      ? undefined
      : { listFilesFn: () => Promise.resolve(committedFiles) },
  );
  let result = imageResolution.body;
  for (const rewrite of imageResolution.rewrites) {
    logger.info("Repaired evidence image path", {
      from: rewrite.from,
      to: rewrite.to,
    });
  }
  for (const warning of imageResolution.warnings) {
    logger.warn("Could not resolve evidence image path", {
      path: warning.path,
      reason: warning.reason,
    });
  }

  if (opts.headSha) {
    const conversion = await convertEvidenceImagesToRawUrls(result, {
      repoPath: opts.repoPath,
      githubRepo: opts.githubRepo,
      commitSha: opts.headSha,
      ...(committedFiles === undefined ? {} : {
        fileExistsFn: (_root: string, path: string) =>
          Promise.resolve(committedFiles.includes(path)),
      }),
    });
    result = conversion.content;
    for (const converted of conversion.conversions) {
      logger.info("Converted evidence image to raw URL", {
        from: converted.from,
        to: converted.to,
      });
    }
  } else {
    logger.warn(
      "Could not resolve HEAD SHA — evidence images left as relative paths",
    );
  }

  return result;
}

/** Inputs for {@link syncPrBodyFromSummary}. */
export interface SyncPrBodyInput {
  /** `owner/repo`. */
  repo: string;
  /** PR number to refresh. */
  prNumber: number;
  /** Checkout of the PR head, after the push. */
  repoPath: string;
  /**
   * Branch head before this fix run, or undefined when it could not be
   * resolved. Only used when the live body carries no summary-digest marker
   * (Issue #3315) — a legacy body built before that marker existed. When the
   * body carries a digest marker, staleness is decided by comparing that
   * recorded digest against the summary at HEAD, and this field is ignored.
   */
  beforeSha: string | undefined;
  /** Configured worker name (may be empty). */
  workerName: string;
  /** GitHub username used as the footer fallback. */
  githubUser: string;
  /** Canonical run id for this worker invocation. */
  runId?: string;
  /**
   * The branch this run works on. A PR whose head is this branch, whose name
   * is a worker issue branch, and whose body lacks the worker marker is
   * adopted (Issue #3804).
   */
  branchName: string;
  /**
   * When true, only adopt a marker-less PR; a body that already carries the
   * worker marker is left to the fix runs' sync (skipped with reason "worker
   * marker present"). Used by the completion phase.
   */
  adoptOnly?: boolean;
  /**
   * Issue #4712: the pushed head the body must describe. When set, the summary
   * is read from that commit (`loadCommittedPrSummary`), never the working
   * tree, and publication is skipped unless `origin/<branchName>` is still that
   * sha. The check is a fresh `git ls-remote` made just before `gh pr edit`.
   * Unset keeps the working-tree read that the fix-run callers (feedback, CI,
   * merge-conflict, reconcile) rely on.
   */
  committedHeadSha?: string;
  /**
   * Feedback failure exits may leave local commits after an earlier push.
   * With a pinned committedHeadSha, allow HEAD to be its descendant; only
   * the pinned summary is published, after rechecking the remote. Adoption
   * and other callers keep the default requirement that HEAD equals it.
   */
  allowLocalHeadAhead?: boolean;
}

/** Collaborators {@link syncPrBodyFromSummary} needs — all injectable for testing. */
export interface SyncPrBodyDeps {
  /** Runs a `gh` command; throws on a non-zero exit. */
  runGhCommand: (args: string[]) => Promise<string>;
  /** Runs a `git` command. */
  runGitCommand: typeof runGitCommandType;
  logger: Logger;
}

/** Outcome of a sync attempt. */
export type SyncPrBodyOutcome =
  | { status: "updated"; issueNumber: number }
  | { status: "skipped"; reason: string };

/** The `gh pr view --json body,files,headRefOid,headRefName` shape this module reads. */
interface PrViewJson {
  body: string;
  files: Array<{ path: string }>;
  /** The PR's current head SHA on the remote, used to detect a stale checkout. */
  headRefOid: string;
  /** The PR's head branch name (Issue #3804: marker-less adoption). */
  headRefName: string;
}

/**
 * The worker-issue number a PR body's marker names, or undefined if absent.
 *
 * Reads the LAST valid occurrence, consistent with {@link
 * summaryDigestFromBody}: the summary content opening the body may quote an
 * earlier sync's marker verbatim (or a non-numeric placeholder such as
 * `vibe-worker-issue-N`), and the real marker for this body always follows
 * the footer. An invalid occurrence (non-numeric, or overflowing a safe
 * integer) is skipped rather than stopping the search — the body's own
 * marker can still be found after it (PR #3353 review).
 */
export function issueNumberFromMarker(body: string): number | undefined {
  const pattern = new RegExp(
    `${
      WORKER_PR_MARKER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }(\\d+) -->`,
    "g",
  );
  let last: number | undefined;
  for (const match of body.matchAll(pattern)) {
    const issueNumber = Number(match[1]);
    if (Number.isSafeInteger(issueNumber)) last = issueNumber;
  }
  return last;
}

/** The `## Milestone` paragraph from an existing PR body, carried over verbatim. */
function extractMilestoneSection(body: string): string {
  const match = body.match(/\n## Milestone\n[^\n]*\n/);
  return match ? match[0] : "";
}

/**
 * The bump note from an existing PR body, carried over verbatim: the
 * bump-skip note (Issue #1775) or the applied-bump note (Issue #4570).
 *
 * The applied note is read only at the position the worker writes it: a line
 * opening with `APPLIED_BUMP_NOTE_PREFIX`, preceded by a newline and followed
 * by a newline and the footer rule. A summary that quotes the prefix
 * mid-line, or at a line start without the footer rule after it, is not
 * carried over. The last such match wins.
 */
function extractBumpNotes(body: string): string {
  if (body.includes(MILESTONE_CHILD_BUMP_NOTE)) {
    return `\n${MILESTONE_CHILD_BUMP_NOTE}\n`;
  }
  const appliedNote = new RegExp(
    `\n${escapeRegExp(APPLIED_BUMP_NOTE_PREFIX)}[^\n]*\n(?=\n---\n)`,
    "g",
  );
  let last = "";
  for (const match of body.matchAll(appliedNote)) last = match[0];
  return last;
}

/** Metadata shared by candidate verification and publication. */
export type PrBodyCandidateView = Pick<
  PrViewJson,
  "body" | "files" | "headRefName" | "headRefOid"
>;

export type SyncedPrBodyCandidate =
  | {
    kind: "candidate";
    body: string;
    issueNumber: number;
    adopting: boolean;
    /** The merged child PR whose summary was appended (Issue #6564). */
    stackedChildPr?: number;
  }
  | { kind: "ineligible"; reason: string };

/**
 * Build the description for the checkout without publishing or uploading images.
 * Verification always rebuilds; publication retains its existing staleness checks.
 * Both paths share ownership, adoption, facts rendering and body assembly (#3982).
 * A body that opens with the draft-continuation marker keeps it (Issue #4952).
 * When a merged child PR wrote the summary at the head, the candidate is the
 * live body with that summary appended, not a rebuild (Issue #6564).
 */
export async function buildSyncedPrBodyCandidate(
  input: SyncPrBodyInput,
  deps: Pick<SyncPrBodyDeps, "logger" | "runGitCommand" | "runGhCommand">,
  view: PrBodyCandidateView,
  skipUnchanged = false,
): Promise<Result<SyncedPrBodyCandidate>> {
  const { logger } = deps;
  let issueNumber = issueNumberFromMarker(view.body ?? "");
  if (issueNumber !== undefined && input.adoptOnly) {
    return {
      ok: true,
      value: { kind: "ineligible", reason: "worker marker present" },
    };
  }

  // Issue #3804: an agent that raised its own PR with `gh pr create` wrote a
  // marker-less body. Adopt it when its head is this run's own worker branch.
  let adopting = false;
  if (issueNumber === undefined) {
    const branchIssue = view.headRefName === input.branchName
      ? issueNumberFromBranch(input.branchName)
      : null;
    if (branchIssue === null) {
      return {
        ok: true,
        value: { kind: "ineligible", reason: "no worker marker" },
      };
    }
    issueNumber = branchIssue;
    adopting = true;
    logger.info(
      "Adopting an agent-raised PR body on the run's own branch (Issue #3804)",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        branch: input.branchName,
        issueNumber,
      },
    );
  }

  // The draft was never built from the summary, so an adopted body has no
  // digest to compare and no before-push SHA to diff against: always rebuild.
  const recordedDigest = adopting
    ? undefined
    : summaryDigestFromBody(view.body ?? "");

  if (skipUnchanged && recordedDigest === undefined && !adopting) {
    // Legacy body, built before the summary-digest marker existed (Issue
    // #3315): fall back to the original before-push-SHA diff.
    if (!input.beforeSha) {
      logger.warn(
        "No before-push SHA available — skipping PR body sync (Issue #3089)",
      );
      return {
        ok: true,
        value: { kind: "ineligible", reason: "no before-push sha" },
      };
    }

    const summaryRelPath = prSummaryPath(issueNumber);
    const diffResult = await deps.runGitCommand(
      [
        "diff",
        "--name-only",
        input.beforeSha,
        input.committedHeadSha ?? "HEAD",
        "--",
        summaryRelPath,
      ],
      { cwd: input.repoPath },
    );
    if (!diffResult.ok) {
      return {
        ok: false,
        error: new Error(
          `Failed to diff ${summaryRelPath}: ${diffResult.error.message}`,
        ),
      };
    }
    if (diffResult.value.stdout.trim().length === 0) {
      return {
        ok: true,
        value: { kind: "ineligible", reason: "summary unchanged" },
      };
    }
  }

  // Issue #4712: a body for a committed head is built from the summary as that
  // commit holds it. The working tree can carry uncommitted recovery edits that
  // are not on the branch, so it is never read on this path. A failed read is
  // returned as an error and never falls back to the working tree.
  const committedHeadSha = input.committedHeadSha;
  const summaryResult = committedHeadSha !== undefined
    ? await loadCommittedPrSummary(
      input.repoPath,
      issueNumber,
      committedHeadSha,
      deps.runGitCommand,
    )
    : await loadPrSummary(input.repoPath, issueNumber);
  if (!summaryResult.ok) {
    return { ok: false, error: summaryResult.error };
  }
  if (summaryResult.value.source === "not_found") {
    return {
      ok: true,
      value: {
        kind: "ineligible",
        reason: committedHeadSha !== undefined
          ? "summary not committed at the pushed head"
          : "summary file deleted",
      },
    };
  }

  const changedFiles = (view.files ?? []).map((f) => f.path);
  const summaryContent = summaryResult.value.content;
  // Must equal the digest completion_phase records at PR creation.
  const currentDigest = await prSummaryDigest(summaryContent);

  if (
    skipUnchanged && recordedDigest !== undefined &&
    recordedDigest === currentDigest
  ) {
    return {
      ok: true,
      value: { kind: "ineligible", reason: "summary unchanged" },
    };
  }

  let stackedChildPr: number | undefined;
  if (!adopting) {
    const child = await findStackedChildPr({
      repo: input.repo,
      prNumber: input.prNumber,
      headRefName: view.headRefName,
      headRefOid: view.headRefOid,
      issueNumber,
      summaryContent,
    }, deps.runGhCommand);
    if (!child.ok) {
      logger.warn(
        "Could not tell which PR wrote the summary at the head — leaving the PR body unchanged (Issue #6564)",
        {
          repo: input.repo,
          prNumber: input.prNumber,
          headRefOid: view.headRefOid,
          reason: child.error.message,
        },
      );
      // The babysitter treats this unknown skip reason as a failure, so it
      // dismisses no review; the verifier retains the live body.
      return {
        ok: true,
        value: {
          kind: "ineligible",
          reason: "summary author could not be read",
        },
      };
    }
    stackedChildPr = child.value;
  }

  let extraSections = "";
  const branchEvidence = findBranchEvidenceImages(changedFiles);
  // A child's section is added to the live body, which may already show it.
  const evidenceText = stackedChildPr === undefined
    ? summaryContent
    : `${view.body}\n${summaryContent}`;
  if (
    branchEvidence.length > 0 &&
    findScreenshotReferences(evidenceText).length === 0
  ) {
    extraSections += formatBranchEvidenceSection(branchEvidence);
  }

  if (stackedChildPr !== undefined) {
    let body = appendStackedChildSummary({
      liveBody: view.body,
      childPr: stackedChildPr,
      childSummary: summaryContent,
      childSummaryPath: summaryResult.value.source,
      evidenceSection: extraSections,
      bumpNotes: extractBumpNotes(view.body),
      issueNumber,
      repo: input.repo,
    });
    if (body !== view.body || recordedDigest !== currentDigest) {
      // Readers take the last marker, and the child summary may quote one.
      if (recordedDigest !== undefined) {
        const old = buildSummaryDigestMarker(recordedDigest);
        const at = body.lastIndexOf(old);
        const from = body[at - 1] === "\n" ? at - 1 : at;
        body = body.slice(0, from) + body.slice(at + old.length);
      }
      body += `\n${buildSummaryDigestMarker(currentDigest)}`;
    }
    return {
      ok: true,
      value: {
        kind: "candidate",
        body,
        issueNumber,
        adopting,
        stackedChildPr,
      },
    };
  }
  extraSections += extractMilestoneSection(view.body ?? "");
  // Issue #6281: a bundled PR's section is carried over, before the bump
  // notes, in the order PR creation writes them. A companion whose own
  // closure block in the refreshed summary is no longer all met loses its
  // `Closes` line; nothing is ever widened.
  extraSections += narrowBundlePrSection(
    extractBundlePrSection(view.body ?? ""),
    summaryContent,
  );
  extraSections += extractBumpNotes(view.body ?? "");

  const footer = buildWorkerFooter({
    workerName: input.workerName,
    githubUser: input.githubUser,
    runId: input.runId,
  });

  // Issue #3403: carry over the tier marker the PR was created with, so a
  // review-fix refresh never drops the attribution a later outcome needs.
  // A legacy body with no marker (never carried a tier) gets none added.
  const assembled = assemblePrBody({
    summaryContent,
    issueNumber,
    issueIdentity: { prRepo: input.repo, issueRepo: input.repo },
    extraSections,
    footer,
    summaryDigest: currentDigest,
    subAgentTier: subAgentTierFromBody(view.body ?? ""),
    assignmentId: assignmentIdFromBody(view.body ?? ""),
  });
  // Issue #4952: a draft held by its leading marker stays held. The orphaned
  // draft self-heal reads that marker, so a rebuild that dropped it (a
  // merge-conflict repair, a completion exit) would let the sweep publish and
  // arm unfinished work.
  const body = opensWithDraftContinuationMarker(view.body ?? "")
    ? `${DRAFT_CONTINUATION_MARKER}\n\n${assembled}`
    : assembled;

  return {
    ok: true,
    value: { kind: "candidate", body, issueNumber, adopting },
  };
}

/**
 * Issue #4712: the last check before a committed-head body is published.
 *
 * Returns the reason to skip, or undefined to proceed. The checkout must still
 * be at `input.committedHeadSha` (or its descendant when explicitly allowed),
 * and `origin/<branchName>` must still point at it. A failed or unreadable
 * `ls-remote` is not treated as proof, so it skips.
 * Only called when `input.committedHeadSha` is set.
 */
async function committedHeadSkipReason(
  input: SyncPrBodyInput,
  deps: SyncPrBodyDeps,
  localHeadSha: string,
): Promise<string | undefined> {
  const committedHeadSha = input.committedHeadSha ?? "";
  if (localHeadSha !== committedHeadSha) {
    if (!input.allowLocalHeadAhead) {
      return "checkout moved off the committed head";
    }
    const ancestor = await deps.runGitCommand(
      ["merge-base", "--is-ancestor", committedHeadSha, localHeadSha],
      { cwd: input.repoPath },
    );
    if (!ancestor.ok || ancestor.value.code !== 0) {
      return "checkout does not extend the committed head";
    }
  }
  const remote = await deps.runGitCommand(
    ["ls-remote", "origin", `refs/heads/${input.branchName}`],
    { cwd: input.repoPath },
  );
  if (!remote.ok || remote.value.code !== 0) {
    deps.logger.warn(
      "Could not verify the pushed head before publishing the PR body (Issue #4712)",
      { repo: input.repo, prNumber: input.prNumber },
    );
    return "pushed head could not be verified";
  }
  const pushed = remote.value.stdout.trim().split(/\s+/)[0] ?? "";
  if (pushed !== committedHeadSha) {
    deps.logger.warn(
      "The pushed head moved since the PR body was built — skipping the body publish (Issue #4712)",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        committedHeadSha,
        remoteHead: pushed,
      },
    );
    return "pushed head moved";
  }
  return undefined;
}

/**
 * Refresh a PR's body from its (possibly rewritten) summary file.
 *
 * A review-fix run rewrites `docs/archive/pr-summaries/pr-summary-<N>.md`
 * and pushes new commits, but the PR itself keeps the body PR creation
 * wrote. This re-runs the same assembly PR creation does — or, when a merged
 * child PR wrote the summary, appends it to the live body (Issue #6564) — and
 * pushes the result with `gh pr edit`, but only when all of the following hold:
 *
 * - the PR carries the worker's own marker (never overwrite a body the
 *   worker did not author), or — Issue #3804 — its body is marker-less but
 *   its head is the run's own worker issue branch (`issue-<N>[-slug]`, equal
 *   to `input.branchName`). That body is adopted: rebuilt with the marker,
 *   digest and withheld close, skipping the digest and legacy staleness tests
 *   below. `adoptOnly` limits the call to that adoption, so a body already
 *   carrying the marker is skipped with "worker marker present" rather than
 *   refreshed;
 * - the summary file was not deleted (a deleted summary means "nothing to
 *   refresh", not "blank the body"). When `input.committedHeadSha` is set
 *   (adoption, Issue #4712) the summary is read from that commit instead, and a
 *   commit with no summary is skipped as "summary not committed at the pushed
 *   head". The working tree is not read on that path;
 * - the summary actually changed (the digest is of the summary alone,
 *   Issue #4234):
 *   - when the live body carries a summary-digest marker (Issue #3315), that
 *     recorded digest differs from the digest of the summary at HEAD; or
 *   - for a legacy body with no digest marker, a before-push SHA is
 *     available and `git diff` shows the summary file changed since it;
 * - which PR wrote the summary at the head could be read (not asked for an
 *   adopted body); otherwise the body is left unchanged (Issue #6564);
 * - this checkout's `HEAD` matches the PR's remote `headRefOid`, or
 *   `headRefOid` is an ancestor of `HEAD` (PR #3353 review, round 2) — a
 *   caller that only measured "nothing left unpushed" has not shown this
 *   checkout is current, only that it is not ahead, so a concurrent run that
 *   pushed a newer head must not be overwritten by a rebuild from this
 *   (older) checkout's summary. `headRefOid` being an ancestor rather than
 *   equal means GitHub's API has not yet caught up with this run's own
 *   verified push — not that someone else pushed — so that case still
 *   proceeds; and
 * - the freshly assembled body actually differs from what is live; and
 * - when `input.committedHeadSha` is set (Issue #4712), the checkout is still at
 *   that sha (or extends it when `allowLocalHeadAhead` is set), and
 *   `git ls-remote` still reports `origin/<branchName>` at it, checked just
 *   before `gh pr edit`. Otherwise the call is skipped and the
 *   live body is left untouched.
 *
 * When the live body carries no leading section and the rebuilt summary newly
 * marks a criterion `partial` or `missing`, the parent issue's follow-up is
 * filed or reused first (Issue #3678). The sync fails rather than rebuild a
 * body whose gap is recorded nowhere.
 */
export async function syncPrBodyFromSummary(
  input: SyncPrBodyInput,
  deps: SyncPrBodyDeps,
): Promise<Result<SyncPrBodyOutcome>> {
  const { logger } = deps;

  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) {
    return {
      ok: false,
      error: new Error(`Invalid PR number: ${input.prNumber}`),
    };
  }

  // The CI processor passes workDir ?? "" — an empty path would make git
  // and the summary read run against the worker's own cwd.
  if (input.repoPath.trim().length === 0) {
    return {
      ok: false,
      error: new Error(
        `No checkout path for PR #${input.prNumber} — cannot read its summary file`,
      ),
    };
  }

  let view: PrViewJson;
  try {
    const raw = await deps.runGhCommand([
      "pr",
      "view",
      String(input.prNumber),
      "--repo",
      input.repo,
      "--json",
      "body,files,headRefOid,headRefName",
    ]);
    view = JSON.parse(raw) as PrViewJson;
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `Failed to read PR #${input.prNumber}: ${(err as Error).message}`,
      ),
    };
  }

  const candidate = await buildSyncedPrBodyCandidate(input, deps, view, true);
  if (!candidate.ok) return candidate;
  if (candidate.value.kind === "ineligible") {
    return {
      ok: true,
      value: { status: "skipped", reason: candidate.value.reason },
    };
  }
  const { issueNumber, adopting, stackedChildPr } = candidate.value;
  let body = candidate.value.body;

  // PR #3353 review: a caller that measured "nothing left unpushed" has only
  // shown this checkout is not AHEAD of the remote — it can still be
  // BEHIND. A concurrent CI-fix or merge-conflict run can push a newer head
  // (with its own, newer summary) while this checkout's HEAD is still the
  // one it started from. Confirm this checkout is actually the PR's current
  // remote head before rebuilding the body from its local summary file, so
  // a stale checkout never overwrites a newer sync with superseded content.
  const headShaResult = await deps.runGitCommand(
    ["rev-parse", "HEAD"],
    { cwd: input.repoPath },
  );
  if (!headShaResult.ok) {
    return {
      ok: false,
      error: new Error(
        `Failed to resolve local HEAD for PR #${input.prNumber}: ${headShaResult.error.message}`,
      ),
    };
  }
  const headSha = headShaResult.value.stdout.trim();
  if (headSha !== view.headRefOid) {
    // GitHub updates a PR's headRefOid asynchronously after a push (PR #3353
    // review, round 2): a caller that just pushed and verified it on the
    // remote (verifyPushLanded) can still see the PRE-push SHA here for a
    // short window. That is not the same case this check exists to catch —
    // a concurrent run that pushed something NEWER. Tell them apart by
    // ancestry: when the PR's reported head is an ancestor of this
    // checkout's HEAD, they are the same lineage and GitHub simply has not
    // caught up yet, so the sync may proceed. Only a head that is actually
    // behind or diverged — not an ancestor — means someone else pushed.
    const ancestorResult = await deps.runGitCommand(
      ["merge-base", "--is-ancestor", view.headRefOid, headSha],
      { cwd: input.repoPath },
    );
    const remoteHeadIsStaleCopyOfOurs = ancestorResult.ok &&
      ancestorResult.value.code === 0;
    if (!remoteHeadIsStaleCopyOfOurs) {
      logger.warn(
        "Checkout HEAD does not match the PR's remote head — skipping body sync to avoid overwriting a newer push (PR #3353 review)",
        {
          repo: input.repo,
          prNumber: input.prNumber,
          headSha,
          remoteHead: view.headRefOid,
        },
      );
      return {
        ok: true,
        value: { status: "skipped", reason: "checkout is not the PR head" },
      };
    }
    logger.info(
      "PR's reported head lags behind this checkout's own verified push — proceeding (PR #3353 review, round 2)",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        headSha,
        remoteHead: view.headRefOid,
      },
    );
  }

  let committedFiles: string[] | undefined;
  if (input.committedHeadSha !== undefined) {
    const tree = await deps.runGitCommand(
      ["ls-tree", "-r", "-z", "--name-only", input.committedHeadSha],
      { cwd: input.repoPath },
    );
    if (!tree.ok || tree.value.code !== 0) {
      return {
        ok: false,
        error: new Error(
          `Failed to list committed files for PR #${input.prNumber}: ${
            tree.ok ? tree.value.stderr : tree.error.message
          }`,
        ),
      };
    }
    committedFiles = tree.value.stdout.split("\0").filter(Boolean);
  }
  body = await finalisePrBodyImages(
    body,
    {
      repoPath: input.repoPath,
      githubRepo: input.repo,
      headSha: input.committedHeadSha ?? headSha,
      committedFiles,
    },
    logger,
  );

  // Issue #4359: `gh pr edit` rejects a body over the same limit as create.
  // The summarise turn runs in completion, which commits the rewritten
  // summary this edit then reads. A body that is still over the limit is
  // shortened and published — the edit is not failed for length.
  if (body.length > GITHUB_ISSUE_BODY_MAX_CHARS) {
    const shortened = degradePrBodyToGitHubLimit(body, {
      summaryPath: prSummaryFilePath(issueNumber),
      issueNumber,
    });
    logger.warn(
      "Pull request body is over GitHub's limit — publishing a mechanically " +
        "shortened body (Issue #4359)",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        issueNumber,
        originalLength: shortened.originalLength,
        publishedLength: shortened.body.length,
      },
    );
    body = shortened.body;
  }

  if (body.trim() === (view.body ?? "").trim()) {
    return {
      ok: true,
      value: { status: "skipped", reason: "body already current" },
    };
  }

  // Issue #4712: publish a committed-head body only while the pushed head is
  // still that commit. Checked here, after the last point that can change the
  // body, so the window before `gh pr edit` is as short as it can be.
  if (input.committedHeadSha !== undefined) {
    const skipReason = await committedHeadSkipReason(input, deps, headSha);
    if (skipReason !== undefined) {
      return { ok: true, value: { status: "skipped", reason: skipReason } };
    }
  }

  let tmpPath: string | undefined;
  try {
    tmpPath = await Deno.makeTempFile({
      prefix: "pr-body-sync-",
      suffix: ".md",
    });
    await Deno.writeTextFile(tmpPath, body);
    try {
      await deps.runGhCommand([
        "pr",
        "edit",
        String(input.prNumber),
        "--repo",
        input.repo,
        "--body-file",
        tmpPath,
      ]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A length rejection means the pre-check was not enough (GitHub counted
      // differently). Shorten once more and retry this edit. Any other gh
      // failure is returned to the caller.
      if (!isGitHubBodyTooLongMessage(message)) throw err;
      const tighter = Math.max(
        1,
        Math.min(body.length, GITHUB_ISSUE_BODY_MAX_CHARS) - 1,
      );
      body = degradePrBodyToGitHubLimit(body, {
        summaryPath: prSummaryFilePath(issueNumber),
        issueNumber,
        maxChars: tighter,
      }).body;
      logger.warn(
        "GitHub rejected the pull request body as too long — retrying the " +
          "edit with a shortened body (Issue #4359)",
        {
          repo: input.repo,
          prNumber: input.prNumber,
          publishedLength: body.length,
        },
      );
      await Deno.writeTextFile(tmpPath, body);
      await deps.runGhCommand([
        "pr",
        "edit",
        String(input.prNumber),
        "--repo",
        input.repo,
        "--body-file",
        tmpPath,
      ]);
    }
  } catch (err) {
    return {
      ok: false,
      error: new Error(
        `Failed to update PR #${input.prNumber} body: ${
          (err as Error).message
        }`,
      ),
    };
  } finally {
    if (tmpPath) {
      try {
        await Deno.remove(tmpPath);
      } catch (e) {
        logger.warn("Could not remove PR body temp file", {
          path: tmpPath,
          error: (e as Error).message,
        });
      }
    }
  }

  if (stackedChildPr !== undefined) {
    logger.info(
      "Added the stacked child PR's summary to the PR body (Issue #6564)",
      {
        repo: input.repo,
        prNumber: input.prNumber,
        issueNumber,
        stackedChildPr,
      },
    );
  } else {
    logger.info("Refreshed PR body from the rewritten summary (Issue #3089)", {
      repo: input.repo,
      prNumber: input.prNumber,
      issueNumber,
      adopted: adopting,
    });
  }
  return { ok: true, value: { status: "updated", issueNumber } };
}

/**
 * Call {@link syncPrBodyFromSummary} (or an injected stand-in) and log the
 * outcome, without ever failing the caller's run (Issue #3089).
 *
 * Shared by the feedback, CI, merge-conflict and agent-PR adoption paths and by
 * the Issue #3760 digest-reconcile pass in `pr_body_reconcile.ts`, which calls
 * the sync for a PR whose body digest differs from the summary at the PR head,
 * whoever pushed it, so none duplicates the "call, then log success or failure"
 * boilerplate. The fleet PR babysitter calls the sync directly because a
 * publication failure must block its review dismissal.
 */
export async function runPrBodySync(
  input: SyncPrBodyInput,
  deps: SyncPrBodyDeps,
  syncFn: typeof syncPrBodyFromSummary = syncPrBodyFromSummary,
): Promise<void> {
  const syncResult = await syncFn(input, deps);
  if (!syncResult.ok) {
    deps.logger.warn("PR body sync failed (Issue #3089)", {
      prNumber: input.prNumber,
      error: syncResult.error.message,
    });
  } else {
    deps.logger.info("PR body sync", {
      prNumber: input.prNumber,
      ...syncResult.value,
    });
  }
}
