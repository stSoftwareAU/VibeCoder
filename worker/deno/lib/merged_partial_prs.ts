/**
 * The merged pull requests that delivered only part of an issue (Issue #6204).
 *
 * A run that leaves a criterion unmet raises its PR as `Part of #N`, and the
 * merge leaves the issue open for another run. Each further run pays for a
 * claim, a setup, a CI pass and a review, and starts from the whole issue
 * again. Two such merges are evidence that the issue is more than one PR of
 * work, so the self-heal recovery (`self_heal_recovery.ts`) hands the rest to
 * planning. This module finds the merges and what they left undone.
 *
 * Only fleet-authored PRs count: anyone may write `Part of #N` in a PR.
 * Milestone rollups (full and partial) do not: they carry `Part of #N` for an
 * open issue whose child PR merged into the milestone branch (Issue #6404),
 * which is that same child's work again, not another partial delivery.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  bodyNamesIssueOnlyAsPartOf,
  findMissingCriteria,
} from "./missing_criterion_close_guard.ts";
import { parseClosureEntries } from "./acceptance_criteria_gate.ts";
import { isMilestoneBranch } from "./milestone_branch_names.ts";
import { PARTIAL_ROLLUP_BRANCH_PREFIX } from "./milestone_partial_rollup.ts";

/** Merged partial PRs after which the rest of an issue goes to planning. */
export const MERGED_PARTIAL_PR_LIMIT = 2;

/** Most PRs one lookup reads; an issue nears this only when badly stuck. */
const LOOKUP_LIMIT = 50;

/** What the fleet has merged for one issue, and what is left of it. */
export interface MergedPartials {
  /** The merged partial PRs, oldest first. */
  prNumbers: number[];
  /** Criteria still `partial` or `missing`, as the newest record states them. */
  remaining: string[];
}

/** The lookup's answer, or why it could not be read. */
export type MergedPartialsLookup =
  | { ok: true; partials: MergedPartials }
  | { ok: false; error: string };

/** One row of the `gh pr list` reply. */
interface MergedPrRow {
  number: number;
  body: string;
  mergedAt: string;
  author: { login: string };
  /** Head branch; absent in older replies, which are then never rollups. */
  headRefName?: string;
}

/** Whether a merged PR is a milestone rollup, full or partial (Issue #6404). */
function isRollupHead(headRefName: string | undefined): boolean {
  return headRefName !== undefined &&
    (isMilestoneBranch(headRefName) ||
      headRefName.startsWith(PARTIAL_ROLLUP_BRANCH_PREFIX));
}

function isMergedPrRow(value: unknown): value is MergedPrRow {
  const row = value as Partial<MergedPrRow> | null;
  return typeof row === "object" && row !== null &&
    typeof row.number === "number" && typeof row.body === "string" &&
    typeof row.mergedAt === "string" && typeof row.author?.login === "string" &&
    (row.headRefName === undefined || typeof row.headRefName === "string");
}

/**
 * Find the merged fleet PRs that name an issue only as `Part of #N`.
 *
 * What is left comes from `checkoutSummary` when it assesses any criterion:
 * the branch being resumed may be ahead of the last merge. Otherwise it comes
 * from the newest merged PR's own closure block.
 *
 * @param options.fleetAuthors - Logins whose PRs count.
 * @param options.checkoutSummary - The PR summary in the checkout, if any.
 * @returns The merges, or the reason they could not be read. Never throws.
 */
export async function findMergedPartials(options: {
  repo: string;
  issueNumber: number;
  ghCommandFn: (args: string[]) => Promise<string>;
  fleetAuthors: readonly string[];
  checkoutSummary?: string;
}): Promise<MergedPartialsLookup> {
  const { repo, issueNumber } = options;
  let rows: unknown;
  try {
    rows = JSON.parse(
      await options.ghCommandFn([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "merged",
        "--search",
        `"Part of #${issueNumber}" in:body sort:created-desc`,
        "--json",
        "number,body,mergedAt,author,headRefName",
        "--limit",
        String(LOOKUP_LIMIT),
      ]),
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (!Array.isArray(rows) || !rows.every(isMergedPrRow)) {
    return { ok: false, error: "`gh pr list` reply is malformed" };
  }

  const fleet = new Set(
    options.fleetAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean),
  );
  const partials = rows
    .filter((pr) =>
      fleet.has(pr.author.login.trim().toLowerCase()) &&
      !isRollupHead(pr.headRefName) &&
      bodyNamesIssueOnlyAsPartOf(pr.body, issueNumber)
    )
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));

  const summary = options.checkoutSummary ?? "";
  const assessed = parseClosureEntries(summary).some((e) =>
    e.status !== "unrequested"
  );
  const record = assessed ? summary : partials.at(-1)?.body ?? "";
  return {
    ok: true,
    partials: {
      prNumbers: partials.map((pr) => pr.number),
      remaining: findMissingCriteria(record).map((c) =>
        c.replace(/\s+/g, " ").trim()
      ),
    },
  };
}
