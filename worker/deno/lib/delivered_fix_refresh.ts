/**
 * Delivered-fix check for clone-free branch refreshes (Issue #5691).
 *
 * GitHub's `update-branch` merges the base server-side, so the delivered-fix
 * guard never sees it. The branch-update loop trial-merges locally before it
 * refreshes an overlapping PR; the lanes that have no clone (merge-block
 * escalation, stall repair, the auto-merge sweep, the fleet PR babysitter)
 * ask through this module instead: an independent PR is refreshed exactly as
 * before, and an overlapping or uncheckable PR is held for the branch-update
 * loop, whose trial merge is the default path that may refresh it. A caller
 * may supply its own trial and run it itself (the babysitter for
 * operator-scoped PRs, for each overlapping or uncheckable PR; the reviewer
 * whenever the base delivered code or tests, since a file-name overlap check
 * cannot see a clean merge that restores an obsolete value through a
 * differently named file); only a clearing trial at the checked head permits
 * the refresh. It fails closed: a PR that cannot be read or checked is never
 * refreshed unchecked.
 */
import type { AlertDedupAuthorOptions } from "./alert_dedup_authors.ts";
import {
  describeDeliveredFixOverlap,
  fetchDeliveredFixChanges,
  fetchDeliveredFixOverlap,
} from "./delivered_fix_overlap.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  requestReadyBranchUpdate,
  validBranchUpdateTarget,
} from "./required_branch_checks_4613.ts";
import type { Result } from "../types.ts";

/**
 * A refresh was withheld because the PR may regress a delivered fix.
 * `retryable` is true when the check could not run (the PR could not be read,
 * or the trial merge could not run), so the same head may pass on a later
 * attempt; it is false when the check refused this head.
 */
export class DeliveredFixRefreshHeld extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = "DeliveredFixRefreshHeld";
  }
}

export interface DeliveredFixCheckedRefreshOptions {
  repo: string;
  prNumber: number;
  gh: (args: string[]) => Promise<string>;
  /** Base the caller expects; the refresh always pins the checked base name. */
  expectedBase?: string;
  /**
   * Head the caller read. The check always pins the refresh to the head SHA it
   * examined; a caller expectation that differs from it is refused as a moved
   * head, so this is an additional check, not a replacement.
   */
  expectedHead?: string;
  /** Sleep for the refresh's ownership wait, passed on unchanged. */
  sleepFn?: (ms: number) => Promise<void>;
  authorOptions?: AlertDedupAuthorOptions;
  /** Lane asking for the refresh, for the base-refresh diagnostics. */
  source: string;
  counterDir?: string;
  /**
   * Optional local trial for a PR outside the branch-update loop's set. It is
   * given the head branch name and the head SHA the delivered-fix check
   * examined; a trial that resolves the branch must confirm it is at that SHA,
   * because the refresh is pinned to it.
   */
  trialMerge?: (head: string, base: string, headSha: string) => Promise<
    { ok: true } | { ok: false; detail: string; retryable?: true }
  >;
  /**
   * Run `trialMerge` whenever the base delivered code or tests (or the list
   * could not be read) instead of only for a PR the file-name overlap check
   * flags, and skip that check. Without it, a PR the check calls independent
   * is refreshed with no trial.
   */
  trialWhenBaseDelivered?: boolean;
}

const COMMIT_SHA = /^[0-9a-f]{40}$/i;

const HOLD_SUFFIX = "only a local trial merge, " +
  "checked by the delivered-fix guard, may refresh it";

function held(
  prNumber: number,
  what: string,
  retryable = false,
): Result<void> {
  return {
    ok: false,
    error: new DeliveredFixRefreshHeld(
      `branch refresh held (Issue #5691): PR #${prNumber} ${what} — ` +
        HOLD_SUFFIX,
      retryable,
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
    let headRefOid: unknown;
    try {
      const pr = JSON.parse(
        await gh([
          "pr",
          "view",
          String(prNumber),
          "--repo",
          repo,
          "--json",
          "baseRefName,headRefName,headRefOid",
        ]),
      ) as {
        baseRefName?: unknown;
        headRefName?: unknown;
        headRefOid?: unknown;
      } | null;
      baseRefName = pr?.baseRefName;
      headRefName = pr?.headRefName;
      headRefOid = pr?.headRefOid;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return held(
        prNumber,
        `could not be read to check it against delivered fixes (${
          redactSecrets(message.split("\n")[0] ?? "")
        })`,
        true,
      );
    }
    if (
      typeof baseRefName !== "string" || baseRefName === "" ||
      typeof headRefName !== "string" || headRefName === "" ||
      typeof headRefOid !== "string" || !COMMIT_SHA.test(headRefOid)
    ) {
      const missing = [
        typeof baseRefName === "string" && baseRefName !== ""
          ? []
          : ["baseRefName"],
        typeof headRefName === "string" && headRefName !== ""
          ? []
          : ["headRefName"],
        typeof headRefOid === "string" && COMMIT_SHA.test(headRefOid)
          ? []
          : ["headRefOid"],
      ].flat().join(", ");
      return held(
        prNumber,
        "could not be checked against delivered fixes (its branch name or " +
          `head commit was not returned: ${missing} missing or empty)`,
        true,
      );
    }
    if (
      (expectedBase !== undefined && expectedBase !== baseRefName) ||
      (options.expectedHead !== undefined &&
        options.expectedHead !== headRefOid)
    ) {
      return {
        ok: false,
        error: new Error("PR base or head changed before branch update"),
      };
    }
    // A caller with a clone that sets `trialWhenBaseDelivered` trials whenever
    // the base delivered code or tests: the file-name overlap check cannot see
    // a clean merge that restores an obsolete value through a differently
    // named consumer, so it never clears a PR a trial could check. Only a base
    // that delivered nothing the guard reads skips the trial.
    if (options.trialMerge && options.trialWhenBaseDelivered === true) {
      const delivered = await fetchDeliveredFixChanges(
        repo,
        baseRefName,
        headRefOid,
        gh,
      );
      if (delivered.status !== "none") {
        const why = delivered.status === "delivered"
          ? `the base delivered changes it cannot rule out (${
            delivered.files.slice(0, 5).join(", ")
          }${
            delivered.files.length > 5
              ? ` and ${delivered.files.length - 5} more`
              : ""
          })`
          : `could not be checked against delivered fixes (${delivered.detail})`;
        const trial = await options.trialMerge(
          headRefName,
          baseRefName,
          headRefOid,
        );
        if (!trial.ok) {
          return held(
            prNumber,
            `(${headRefName}) ${why}: ${redactSecrets(trial.detail)}`,
            trial.retryable === true,
          );
        }
      }
    } else {
      // Compare the immutable head commit, never the mutable branch name, so a
      // push after this read cannot swap in a head the check never examined.
      const overlap = await fetchDeliveredFixOverlap(
        repo,
        baseRefName,
        headRefOid,
        gh,
      );
      const why = describeDeliveredFixOverlap(overlap);
      if (why !== undefined) {
        if (!options.trialMerge) {
          return held(prNumber, `(${headRefName}) ${why}`);
        }
        const trial = await options.trialMerge(
          headRefName,
          baseRefName,
          headRefOid,
        );
        if (!trial.ok) {
          return held(
            prNumber,
            `(${headRefName}) ${why}: ${redactSecrets(trial.detail)}`,
            trial.retryable === true,
          );
        }
      }
    }
    // Pin both checked refs, even when the caller supplied no expectations.
    // A retarget or push must be checked again before requesting a refresh.
    return await requestReadyBranchUpdate(
      repo,
      prNumber,
      gh,
      baseRefName,
      headRefOid,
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
