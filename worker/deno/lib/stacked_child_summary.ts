/**
 * A PR summary written by a stacked child PR (Issue #6564).
 *
 * A child PR for the same issue that merges into a parent PR's head branch
 * replaces `docs/archive/pr-summaries/pr-summary-<N>.md`. The parent's recorded
 * digest then no longer matches, and rebuilding from that file would swap the
 * parent's whole description for the child's. So when the summary at the head
 * was written by a merged child PR, the parent's body is kept and the child's
 * summary is appended under a heading naming the child PR.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Result } from "../types.ts";
import { closureSectionRange } from "./acceptance_criteria_gate.ts";
import { GITHUB_ISSUE_BODY_MAX_CHARS } from "./idle_task_body_limit.ts";
import {
  extractBundlePrSection,
  narrowBundlePrSection,
} from "./issue_bundling.ts";
import {
  buildMissingCriteriaPrNote,
  findMissingCriteria,
  neutraliseOtherIssueClosingKeywords,
  withholdIssueClose,
} from "./missing_criterion_close_guard.ts";
import {
  buildUnknownEvidenceSection,
  partitionUnmetCriteria,
} from "./mixed_verification_intake.ts";
import {
  hasGithubClosingReference,
  hasGithubColonOrUrlClosingReference,
  neutraliseAssignmentIdMarkers,
  neutraliseSubAgentTierMarkers,
} from "./pr_body.ts";
import { splitWorkerTail, SUMMARY_BUDGET_RESERVE } from "./pr_body_length.ts";
import { normaliseSummaryVersionBumps } from "./pr_summary_loader.ts";

/** A full 40-hex commit SHA. Anything else never reaches a URL or git argv. */
export const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;

type Gh = (args: string[]) => Promise<string>;

/** Outcome of reading the summary at a ref. */
export type SummaryAtRef =
  | { kind: "summary"; path: string; content: string }
  | { kind: "no-summary" }
  | { kind: "error"; reason: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `gh api` reports an absent path as `... (HTTP 404)`. */
function isNotFound(err: unknown): boolean {
  return errorMessage(err).includes("(HTTP 404)");
}

/**
 * Raw text of `path` at `ref`, or null when the file is absent there. The
 * stdout is returned untrimmed: the digest must match the bytes the completion
 * phase hashed.
 */
async function readFileAtRef(
  repo: string,
  path: string,
  ref: string,
  gh: Gh,
): Promise<string | null> {
  try {
    return await gh([
      "api",
      `repos/${repo}/contents/${path}?ref=${ref}`,
      "-H",
      "Accept: application/vnd.github.raw",
    ]);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/**
 * The PR summary at `ref`, read through the contents API — no checkout. `ref`
 * must already be a validated 40-hex SHA.
 *
 * The summary candidates mirror `loadPrSummary` (`pr_summary_loader.ts`): the
 * archive path first, then the legacy loose path. The `.pr_summary` fallback
 * is not read: it is a gitignored hidden file that is never committed, so the
 * contents API cannot see it.
 *
 * The content is passed through {@link normaliseSummaryVersionBumps}, as
 * `loadPrSummary` and `loadCommittedPrSummary` apply it, so its digest equals
 * the digest the body records; a raw-content digest never matched a summary
 * holding a literal version-bump line (Issue #5057).
 */
export async function readSummaryAtRef(
  repo: string,
  issueNumber: number,
  ref: string,
  gh: Gh,
): Promise<SummaryAtRef> {
  let path = "";
  try {
    const candidates = [
      `docs/archive/pr-summaries/pr-summary-${issueNumber}.md`,
      `docs/pr-summary-${issueNumber}.md`,
    ];
    for (const candidate of candidates) {
      path = candidate;
      const content = await readFileAtRef(repo, candidate, ref, gh);
      // A whitespace-only file counts as absent, as in loadPrSummary.
      if (content !== null && content.trim().length > 0) {
        return {
          kind: "summary",
          path,
          content: normaliseSummaryVersionBumps(content),
        };
      }
    }
    return { kind: "no-summary" };
  } catch (err) {
    return {
      kind: "error",
      reason: `Failed to read ${path} at ${ref}: ${errorMessage(err)}`,
    };
  }
}

function failed(message: string): { ok: false; error: Error } {
  return { ok: false, error: new Error(message) };
}

/** A `gh api` reply parsed as a JSON array. */
async function readApiList(
  gh: Gh,
  endpoint: string,
): Promise<Result<unknown[]>> {
  try {
    const parsed: unknown = JSON.parse(await gh(["api", endpoint]));
    return Array.isArray(parsed)
      ? { ok: true, value: parsed }
      : failed(`gh api ${endpoint} did not return a list`);
  } catch (err) {
    return failed(`gh api ${endpoint} failed: ${errorMessage(err)}`);
  }
}

/** One `commits/<sha>/pulls` entry, or the name of its malformed field. */
function readPull(
  entry: unknown,
):
  | { number: number; baseRef: string; merged: boolean }
  | { malformed: string } {
  const pull = (entry ?? {}) as Record<string, unknown>;
  const number = pull.number;
  if (typeof number !== "number" || !Number.isInteger(number)) {
    return { malformed: "number" };
  }
  const baseRef = (pull.base as { ref?: unknown } | undefined)?.ref;
  if (typeof baseRef !== "string") return { malformed: "base.ref" };
  const mergedAt = pull.merged_at;
  if (mergedAt !== null && typeof mergedAt !== "string") {
    return { malformed: "merged_at" };
  }
  return { number, baseRef, merged: mergedAt !== null };
}

/**
 * The merged child PR that wrote the summary at the PR head, or undefined when
 * no stacked child did. A failed or malformed lookup is an error, so the caller
 * leaves the body alone.
 */
export async function findStackedChildPr(
  input: {
    repo: string;
    prNumber: number;
    headRefName: string;
    headRefOid: string;
    issueNumber: number;
    summaryContent: string;
  },
  gh: Gh,
): Promise<Result<number | undefined>> {
  const { repo, headRefOid } = input;
  if (typeof headRefOid !== "string" || !FULL_SHA_PATTERN.test(headRefOid)) {
    return failed(`The PR head is not a full commit SHA: ${headRefOid}`);
  }
  const head = await readSummaryAtRef(repo, input.issueNumber, headRefOid, gh);
  if (head.kind === "error") return failed(head.reason);
  // The checkout holds its own rewrite of the summary, which the remote head's
  // history says nothing about (GitHub's head lagging our push, or a verifier
  // running before a push). Surrounding whitespace is ignored because the
  // babysitter's `gh` runner trims its stdout.
  if (
    head.kind === "no-summary" ||
    head.content.trim() !== input.summaryContent.trim()
  ) {
    return { ok: true, value: undefined };
  }

  const commits = await readApiList(
    gh,
    `repos/${repo}/commits?path=${
      encodeURIComponent(head.path)
    }&sha=${headRefOid}&per_page=1`,
  );
  if (!commits.ok) return commits;
  // The file exists at this head, so an empty list is malformed.
  const sha = (commits.value[0] as { sha?: unknown } | undefined)?.sha;
  if (typeof sha !== "string" || !FULL_SHA_PATTERN.test(sha)) {
    return failed(`No commit SHA returned for ${head.path} at ${headRefOid}`);
  }

  const pulls = await readApiList(
    gh,
    `repos/${repo}/commits/${sha}/pulls?per_page=100`,
  );
  if (!pulls.ok) return pulls;
  let child: number | undefined;
  for (const entry of pulls.value) {
    const pull = readPull(entry);
    if ("malformed" in pull) {
      return failed(
        `A pull request listed for commit ${sha} has a malformed ${pull.malformed} field`,
      );
    }
    if (
      pull.merged && pull.baseRef === input.headRefName &&
      pull.number !== input.prNumber
    ) {
      child = pull.number;
    }
  }
  return { ok: true, value: child };
}

/** Level 1, so the child's own `##` sections nest under it. */
export function stackedChildHeading(childPr: number): string {
  return `# Stacked PR #${childPr}`;
}

/**
 * `description` with the child's unmet entries added to its first
 * `## Acceptance Criteria` block, the only one the body's closure readers see.
 * Undefined when it has no such block.
 */
function addToClosureBlock(
  description: string,
  childPr: number,
  entries: string,
): string | undefined {
  const range = closureSectionRange(description);
  if (range === null) return undefined;
  return `${description.slice(0, range.end).trimEnd()}\n\n` +
    `Unmet in stacked PR #${childPr}:\n\n${entries}\n\n` +
    description.slice(range.end);
}

/**
 * `liveBody` with the child PR's summary added below the description, ahead of
 * the worker's footer and markers. Unchanged when the child's section is
 * already there. The child never widens what the PR closes, and its unmet
 * criteria stay readable by the merged-PR closers.
 */
export function appendStackedChildSummary(input: {
  liveBody: string;
  childPr: number;
  childSummary: string;
  childSummaryPath: string;
  evidenceSection: string;
  bumpNotes: string;
  issueNumber: number;
  repo: string;
}): string {
  const { childPr, childSummary, issueNumber, repo, bumpNotes } = input;
  const heading = stackedChildHeading(childPr);
  let live = input.liveBody;
  if (live.split("\n").some((line) => line.trimEnd() === heading)) return live;

  // A companion's closure block in the child summary wins where it has one,
  // else the parent's still applies.
  const bundle = extractBundlePrSection(live).trim();
  if (bundle !== "") {
    const narrowed = narrowBundlePrSection(
      bundle,
      `${childSummary}\n\n${input.liveBody}`,
    );
    live = live.replace(bundle, () => narrowed);
  }

  let { before: description, tail } = splitWorkerTail(live);
  // An applied-bump note is only carried over from directly above the footer.
  if (bumpNotes !== "" && description.endsWith(bumpNotes)) {
    description = description.slice(0, -bumpNotes.length);
    tail = bumpNotes + tail;
  }

  const identity = { prRepo: repo, issueRepo: repo };
  const embedded = neutraliseAssignmentIdMarkers(
    neutraliseOtherIssueClosingKeywords(
      neutraliseSubAgentTierMarkers(childSummary),
      issueNumber,
      identity,
    ),
  ).trim();
  const missing = findMissingCriteria(embedded);
  // Issue #6334: only owed entries withhold the close; unknown ones are still
  // carried, so the merge closers read every unmet entry.
  const { owed, unknown } = partitionUnmetCriteria(missing);
  const parentCloses =
    hasGithubClosingReference(input.liveBody, issueNumber, repo) ||
    hasGithubColonOrUrlClosingReference(input.liveBody, issueNumber, repo);

  const entries = missing.map((entry) => `- ${entry}`).join("\n");
  const carried = missing.length > 0
    ? addToClosureBlock(description, childPr, entries)
    : undefined;

  const render = (summaryText: string, summaryIncluded: boolean): string => {
    let section = `${heading}\n\nPR #${childPr} was merged into this branch ` +
      `for the same issue. ${summaryText}`;
    if (missing.length > 0) {
      // With no earlier block, the child's included text supplies the first
      // one; a linked summary does not.
      if (carried === undefined && !summaryIncluded) {
        section += `\n\n## Acceptance Criteria\n\n${entries}`;
      }
    }
    if (owed.length > 0) {
      section += "\n\n" +
        buildMissingCriteriaPrNote(issueNumber, owed).trimEnd();
    }
    if (unknown.length > 0) {
      section += "\n\n" + buildUnknownEvidenceSection(unknown).trimEnd();
    }
    if (input.evidenceSection !== "") {
      section += `\n\n${input.evidenceSection.trimEnd()}`;
    }
    if (owed.length === 0 && !parentCloses) {
      section = withholdIssueClose(section, issueNumber, identity);
    }
    const kept = (carried ?? description).trimEnd();
    const result = `${kept}\n\n${section}\n${tail}`;
    return owed.length > 0
      ? withholdIssueClose(result, issueNumber, identity)
      : result;
  };

  const full = render(`Its own summary follows.\n\n${embedded}`, true);
  if (full.length <= GITHUB_ISSUE_BODY_MAX_CHARS - SUMMARY_BUDGET_RESERVE) {
    return full;
  }
  const path = input.childSummaryPath;
  return render(
    `Its summary is too long to include here. It is in [\`${path}\`](${path}) on this branch.`,
    false,
  );
}
