/**
 * Delivered-fix check for clone-free branch refreshes (Issue #5691).
 *
 * GitHub's `update-branch` merges the base server-side, so the delivered-fix
 * guard never sees it. The branch-update loop trial-merges locally before it
 * refreshes an overlapping PR; the lanes that have no clone (merge-block
 * escalation, stall repair, the auto-merge sweep, the fleet PR babysitter)
 * cannot. They ask through this module instead: an independent PR is
 * refreshed exactly as before, and an overlapping or uncheckable PR is held
 * for the branch-update loop, whose trial merge is the only path that may
 * refresh it. It fails closed: a PR that cannot be read or checked is never
 * refreshed unchecked.
 */
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import {
  describeDeliveredFixOverlap,
  fetchDeliveredFixOverlap,
} from "./delivered_fix_overlap.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  requestReadyBranchUpdate,
  validBranchUpdateTarget,
} from "./required_branch_checks_4613.ts";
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
  /** Head the caller read, passed on so a moved head is refused. */
  expectedHead?: string;
  /** Sleep for the refresh's ownership wait, passed on unchanged. */
  sleepFn?: (ms: number) => Promise<void>;
  authorOptions?: AlertDedupAuthorOptions;
  /** Lane asking for the refresh, for the base-refresh diagnostics. */
  source: string;
  counterDir?: string;
  /** Optional local trial for a PR outside the branch-update loop's set. */
  trialMerge?: (head: string, base: string) => Promise<
    { ok: true } | { ok: false; detail: string }
  >;
}

const HOLD_SUFFIX = "only a local trial merge, " +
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
  if (!validBranchUpdateTarget(repo, prNumber)) {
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
      const missing = [
        typeof baseRefName === "string" && baseRefName !== ""
          ? []
          : ["baseRefName"],
        typeof headRefName === "string" && headRefName !== ""
          ? []
          : ["headRefName"],
      ].flat().join(", ");
      return held(
        prNumber,
        "could not be checked against delivered fixes (its branch name was " +
          `not returned: ${missing} missing or empty)`,
      );
    }
    const overlap = await fetchDeliveredFixOverlap(
      repo,
      baseRefName,
      headRefName,
      gh,
    );
    const why = describeDeliveredFixOverlap(overlap);
    if (why !== undefined) {
      if (!options.trialMerge) {
        return held(prNumber, `(${headRefName}) ${why}`);
      }
      const trial = await options.trialMerge(headRefName, baseRefName);
      if (!trial.ok) {
        return held(
          prNumber,
          `(${headRefName}) ${why}: ${redactSecrets(trial.detail)}`,
        );
      }
    }
    // `expectedBase` goes through unchanged: the refresh refuses a PR whose
    // base is no longer the expected one.
    return await requestReadyBranchUpdate(
      repo,
      prNumber,
      gh,
      expectedBase,
      options.expectedHead,
      options.sleepFn,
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
