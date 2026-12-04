/**
 * Delivered-fix check for clone-free branch refreshes (Issue #5691).
 *
 * GitHub's `update-branch` merges the base server-side, so the delivered-fix
 * guard never sees it. The branch-update loop trial-merges locally before it
 * refreshes an overlapping PR; the lanes that have no clone (merge-block
 * escalation, stall repair, the auto-merge sweep) cannot. They ask through
 * this module instead: an independent PR is refreshed exactly as before, and
 * an overlapping or uncheckable PR is held for the branch-update loop, whose
 * trial merge is the only path that may refresh it. It fails closed: a PR
 * that cannot be read or checked is never refreshed unchecked.
 */
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import {
  type DeliveredFixOverlap,
  describeDeliveredFixOverlap,
  fetchDeliveredFixOverlap,
} from "./delivered_fix_overlap.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { requestReadyBranchUpdate } from "./required_branch_checks_4613.ts";
import type { Result } from "../types.ts";

/** A refresh was withheld because the PR may regress a delivered fix. */
export class DeliveredFixRefreshHeld extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveredFixRefreshHeld";
  }
}

export interface DeliveredFixCheckedRefreshOptions {
  repo: string;
  prNumber: number;
  gh: (args: string[]) => Promise<string>;
  /** Base the caller expects the PR to target, passed on to the refresh. */
  expectedBase?: string;
  authorOptions?: AlertDedupAuthorOptions;
  /** Lane asking for the refresh, for the base-refresh diagnostics. */
  source: string;
  counterDir?: string;
  /** Overlap check (defaults to the compare-API check). */
  overlapFn?: (
    repo: string,
    baseBranch: string,
    headBranch: string,
    gh: (args: string[]) => Promise<string>,
  ) => Promise<DeliveredFixOverlap>;
}

const HOLD_SUFFIX = "only the branch-update loop's local trial merge, " +
  "checked by the delivered-fix guard, may refresh it";

function held(prNumber: number, what: string): Result<void> {
  return {
    ok: false,
    error: new DeliveredFixRefreshHeld(
      `branch refresh held (Issue #5691): PR #${prNumber} ${what} — ` +
        HOLD_SUFFIX,
    ),
  };
}

/**
 * Request a GitHub branch refresh only when the PR is independent of the
 * fixes the base delivered. Never throws.
 */
export async function requestDeliveredFixCheckedRefresh(
  options: DeliveredFixCheckedRefreshOptions,
): Promise<Result<void>> {
  const { repo, prNumber, gh, expectedBase } = options;
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(prNumber) ||
    prNumber <= 0
  ) {
    return {
      ok: false,
      error: new Error("Invalid repository or PR number for branch update"),
    };
  }
  try {
    let baseRefName: unknown;
    let headRefName: unknown;
    try {
      const pr = JSON.parse(
        await gh([
          "pr",
          "view",
          String(prNumber),
          "--repo",
          repo,
          "--json",
          "baseRefName,headRefName",
        ]),
      ) as { baseRefName?: unknown; headRefName?: unknown } | null;
      baseRefName = pr?.baseRefName;
      headRefName = pr?.headRefName;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return held(
        prNumber,
        `could not be read to check it against delivered fixes (${
          redactSecrets(message.split("\n")[0] ?? "")
        })`,
      );
    }
    if (
      typeof baseRefName !== "string" || baseRefName === "" ||
      typeof headRefName !== "string" || headRefName === ""
    ) {
      return held(
        prNumber,
        "could not be checked against delivered fixes (its base or head " +
          "branch name was not returned)",
      );
    }
    if (expectedBase !== undefined && expectedBase !== baseRefName) {
      return {
        ok: false,
        error: new Error("PR base or head changed before branch update"),
      };
    }
    const overlap = await (options.overlapFn ?? fetchDeliveredFixOverlap)(
      repo,
      baseRefName,
      headRefName,
      gh,
    );
    const why = describeDeliveredFixOverlap(overlap);
    if (why !== undefined) {
      return held(prNumber, `(${headRefName}) ${why}`);
    }
    // `expectedBase` goes through unchanged: the refresh then re-reads the
    // base exactly as it did before this check existed.
    return await requestReadyBranchUpdate(
      repo,
      prNumber,
      gh,
      expectedBase,
      undefined,
      undefined,
      options.authorOptions,
      options.source,
      options.counterDir,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new Error(redactSecrets(message)),
    };
  }
}
