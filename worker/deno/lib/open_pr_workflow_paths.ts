/**
 * Which files do the fleet's open pull requests already change?
 *
 * Workflow sync and the unattended conformance audit read this before filing a
 * remediation ticket (Issue #6567), so work already in an open PR is not
 * requested again.
 */

import {
  type AlertDedupAuthorOptions,
  type AlertDedupRow,
  selectFleetAuthoredMatches,
} from "./alert_dedup_authors.ts";

/** `gh` returns at most this many files for each PR in a listing. */
const FILES_PER_PR_CAP = 100;

/** A list this long may be truncated, so it is refused. */
const OPEN_PR_LIMIT = 1000;

interface PrRow extends AlertDedupRow {
  files: { path: string }[];
  isCrossRepository: boolean;
}

/** One listing row, checked; throws rather than reading a gap as "no files". */
function parsePrRow(value: unknown): PrRow {
  const row = value as Partial<PrRow> | null;
  if (
    typeof row?.number !== "number" || !row.author ||
    !Array.isArray(row.files) ||
    typeof row.isCrossRepository !== "boolean" ||
    !row.files.every((file) => typeof file?.path === "string")
  ) {
    throw new Error(
      `gh pr list returned a row without number, author, files and isCrossRepository: ${
        JSON.stringify(value)?.slice(0, 200)
      }`,
    );
  }
  return row as PrRow;
}

/**
 * Map each file changed by an open fleet PR to the lowest such PR number.
 *
 * Only fleet-authored PRs from the repository itself count, so a stranger's PR
 * cannot silence a finding.
 *
 * @param repo - Repository in "owner/repo" format.
 * @param gh - Runs `gh` with the given arguments and returns stdout; throws on
 *   failure.
 * @throws When `gh` fails, its output is not the requested shape or the list
 *   may be incomplete.
 */
export async function openFleetPrPaths(
  repo: string,
  gh: (args: string[]) => Promise<string>,
  opts: AlertDedupAuthorOptions & { log: (m: string) => void },
): Promise<Map<string, number>> {
  const stdout = await gh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,body,author,files,isCrossRepository",
    "--limit",
    String(OPEN_PR_LIMIT),
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (cause) {
    throw new Error(`gh pr list returned malformed JSON for ${repo}`, {
      cause,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`gh pr list did not return an array for ${repo}`);
  }
  if (parsed.length >= OPEN_PR_LIMIT) {
    throw new Error(
      `${OPEN_PR_LIMIT} or more open pull requests, so the list may be ` +
        `incomplete for ${repo}`,
    );
  }
  const verified = await selectFleetAuthoredMatches(
    parsed.map(parsePrRow).filter((row) => row.isCrossRepository === false),
    `open-pr-paths ${repo}`,
    opts,
    opts.log,
    "the PR does not count as covering any file",
  );
  const paths = new Map<string, number>();
  for (const row of verified.sort((a, b) => a.number - b.number)) {
    if (row.files.length >= FILES_PER_PR_CAP) {
      opts.log(
        `[open-pr-paths] ${repo}: PR #${row.number} lists ` +
          `${row.files.length} files; gh caps the list, so it may be incomplete`,
      );
    }
    for (const { path } of row.files) {
      if (!paths.has(path)) paths.set(path, row.number);
    }
  }
  return paths;
}
