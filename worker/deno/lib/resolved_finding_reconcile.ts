/**
 * Close audit findings that a later scan shows are fixed (Issue #6567).
 *
 * An open issue is closed only when it is fleet-authored, its body starts with
 * a `<!-- finding-id: ID -->` marker under the caller's prefix, and the scan
 * neither reports nor failed to judge any of its ids. Closing is destructive,
 * so every doubt leaves the issue open. A failed or possibly incomplete issue
 * list throws: it must never read as "nothing to do".
 *
 * Uses Australian English throughout.
 */

import { AGENT_AUTHORED_MARKER } from "./agent_authored_comment.ts";
import {
  ALERT_DEDUP_JSON_FIELDS,
  type AlertDedupAuthorOptions,
  type AlertDedupRow,
  parseIssueViewCommentRows,
  resolveAlertDedupAuthors,
  selectFleetAuthoredComments,
  selectFleetAuthoredMatches,
} from "./alert_dedup_authors.ts";

/** Inputs for {@link reconcileResolvedFindings}. */
export interface ReconcileResolvedFindingsOptions
  extends AlertDedupAuthorOptions {
  repo: string;
  /** Id prefix only this native scanner writes, so nobody else's finding can be closed. */
  idPrefix: string;
  /** Ids the scan reports now, BEFORE any known-open or PR-coverage filtering. */
  currentIds: ReadonlySet<string>;
  /** True when this scan could not judge the id (its file was unreadable): the issue is kept. */
  isUnjudged: (findingId: string) => boolean;
  ghCommandFn: (args: string[]) => Promise<string>;
  log: (message: string) => void;
}

/** Issues closed, and those that could not be checked or closed. */
export interface ReconcileResolvedFindingsResult {
  closed: number[];
  failures: { number: number; reason: string }[];
  /**
   * Every `idPrefix` id still on an open fleet-authored finding issue, sorted,
   * so the caller does not file it again.
   */
  openIds: string[];
}

/** A list this long may be truncated, so it is refused (`gh` pages internally). */
const OPEN_ISSUE_LIMIT = 1000;

/** The marker that identifies a finding: only at the very start of the body. */
const LEADING_FINDING_ID_RE = /^<!--\s*finding-id:\s*([A-Za-z0-9-]+)\s*-->/i;

/** Every marker, for the further ids a merged ticket carries. */
const FINDING_ID_RE = /<!--\s*finding-id:\s*([A-Za-z0-9-]+)\s*-->/gi;

const UNVERIFIED_OUTCOME =
  "no issue is closed — an unverifiable finding-id marker must not drive a " +
  "destructive write";

interface Candidate extends AlertDedupRow {
  /** The id on the body's first line. */
  findingId: string;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Marks an issue this module has closed, so a reopening is respected. */
const reconciledMarker = (findingId: string): string =>
  `<!-- vibe-finding-reconciled id="${findingId}" -->`;

function closingComment(findingId: string): string {
  return [
    "Closing automatically: the scheduled GitHub Actions audit re-read the " +
    "default branch and no longer reports this finding.",
    "",
    "If you reopen this issue, that is respected: it will not be closed " +
    "automatically again.",
    "",
    reconciledMarker(findingId),
    AGENT_AUTHORED_MARKER,
  ].join("\n");
}

async function listOpenIssues(
  opts: ReconcileResolvedFindingsOptions,
): Promise<(AlertDedupRow & { body: string })[]> {
  let entries: unknown;
  try {
    entries = JSON.parse(
      await opts.ghCommandFn([
        "issue",
        "list",
        "--repo",
        opts.repo,
        "--state",
        "open",
        "--json",
        ALERT_DEDUP_JSON_FIELDS,
        "--limit",
        String(OPEN_ISSUE_LIMIT),
      ]),
    );
    if (
      !Array.isArray(entries) ||
      !entries.every((e) =>
        typeof e?.number === "number" && typeof e.body === "string"
      )
    ) {
      throw new Error("gh returned a malformed issue list");
    }
    if (entries.length >= OPEN_ISSUE_LIMIT) {
      throw new Error(
        `${OPEN_ISSUE_LIMIT} or more open issues, so the list may be incomplete`,
      );
    }
  } catch (error) {
    throw new Error(
      `Could not list open issues in ${opts.repo}: ${reasonOf(error)}`,
      { cause: error },
    );
  }
  return entries;
}

/** Every id under the prefix that the issue body carries. */
function findingIds(body: string, idPrefix: string): string[] {
  return [...body.matchAll(FINDING_ID_RE)]
    .map((match) => match[1]!)
    .filter((id) => id.startsWith(idPrefix));
}

/** Is every id the issue carries neither reported nor unjudged? */
function isResolved(
  body: string,
  opts: ReconcileResolvedFindingsOptions,
): boolean {
  return findingIds(body, opts.idPrefix)
    .every((id) => !opts.currentIds.has(id) && !opts.isUnjudged(id));
}

/** Whether a fleet comment shows this module already closed the issue once. */
async function wasReconciled(
  candidate: Candidate,
  authors: AlertDedupAuthorOptions,
  opts: ReconcileResolvedFindingsOptions,
): Promise<boolean> {
  const view = JSON.parse(
    await opts.ghCommandFn([
      "issue",
      "view",
      String(candidate.number),
      "--repo",
      opts.repo,
      "--json",
      "comments",
    ]),
  );
  if (!Array.isArray(view?.comments)) {
    throw new Error("gh returned no comments list");
  }
  // Only the tail closingComment writes; a quoted marker is not our close.
  const tail = `${reconciledMarker(candidate.findingId)}\n` +
    AGENT_AUTHORED_MARKER;
  const marked = parseIssueViewCommentRows(view.comments).filter((comment) =>
    comment.body.replaceAll("\r\n", "\n").trimEnd().endsWith(tail)
  );
  return (await selectFleetAuthoredComments(
    marked,
    `finding-reconcile ${opts.repo} #${candidate.number}`,
    authors,
    opts.log,
    UNVERIFIED_OUTCOME,
  )).length > 0;
}

/**
 * Close the open findings under `idPrefix` that the latest scan resolved.
 *
 * @throws when `idPrefix` is empty or the open issues cannot be listed in full.
 */
export async function reconcileResolvedFindings(
  opts: ReconcileResolvedFindingsOptions,
): Promise<ReconcileResolvedFindingsResult> {
  // An empty prefix would put every scanner's findings up for closing.
  if (opts.idPrefix === "") throw new Error("idPrefix must not be empty");
  const result: ReconcileResolvedFindingsResult = {
    closed: [],
    failures: [],
    openIds: [],
  };
  const marked: Candidate[] = [];
  for (const issue of await listOpenIssues(opts)) {
    const findingId = LEADING_FINDING_ID_RE.exec(issue.body)?.[1];
    if (findingId?.startsWith(opts.idPrefix)) {
      marked.push({ ...issue, findingId });
    }
  }
  if (marked.length === 0) return result;

  // Resolved once, so the issue and comment checks cannot disagree.
  const authors = {
    fleetAuthors: await resolveAlertDedupAuthors(opts, opts.log),
  };
  const trusted = await selectFleetAuthoredMatches(
    marked,
    `finding-reconcile ${opts.repo}`,
    authors,
    opts.log,
    UNVERIFIED_OUTCOME,
  );

  for (const candidate of trusted.sort((a, b) => a.number - b.number)) {
    const { number, findingId, body } = candidate;
    if (!isResolved(body!, opts)) continue;
    try {
      if (await wasReconciled(candidate, authors, opts)) {
        opts.log(
          `[finding-reconcile] ${opts.repo} #${number}: reopened after an ` +
            `earlier automatic close — left open.`,
        );
        continue;
      }
      await opts.ghCommandFn([
        "issue",
        "close",
        String(number),
        "--repo",
        opts.repo,
        "--comment",
        closingComment(findingId),
      ]);
      result.closed.push(number);
    } catch (error) {
      result.failures.push({ number, reason: reasonOf(error) });
    }
  }
  const closed = new Set(result.closed);
  result.openIds = [
    ...new Set(
      trusted.filter((issue) => !closed.has(issue.number))
        .flatMap((issue) => findingIds(issue.body!, opts.idPrefix)),
    ),
  ].sort();
  return result;
}
