/**
 * Review hold for the merge-conflict drain and stall watchdog (Issue #5697,
 * #5720).
 *
 * A merge-only push moves the PR head under an open CHANGES_REQUESTED review.
 * That reruns CI and gets the reviewer to look again at findings nobody has
 * fixed. The review repair merges the base itself, so it answers the change
 * request in one push. This module tells the drain, and the stall watchdog
 * (Issue #5720), when a conflicting PR still carries an unanswered change
 * request at its live head, so each leaves it for the review repair. Each
 * consults it only when GitHub reports CHANGES_REQUESTED.
 *
 * The babysitter's pause is read only at its anchored position: the hand-off
 * dedup marker must be the first line and `BABYSITTER_HANDOFF_MARKER` the
 * second. A marker quoted mid-body is prose, so it does not release the hold.
 *
 * Reads only. Nothing is written here; the drain decides what to do with the
 * answer.
 */

import type { Logger } from "../types.ts";
import { changeRequestSkipReason, fetchPrReviews } from "./pr_maintenance.ts";
import {
  type PrReview,
  selectOutstandingReviews,
} from "./pr_feedback_supersede.ts";
import {
  BABYSITTER_HANDOFF_KEY_PREFIX,
  babysitterHandoffKey,
} from "./babysitter_retry_state.ts";
import type { ConflictReviewHold } from "./merge_conflict_drain.ts";

export type { ConflictReviewHold };

/** Everything {@link readConflictReviewHold} needs from the drain. */
export interface ConflictReviewHoldDeps {
  githubUser: string;
  isAuthorisedCommenter: (login: string) => boolean;
  trustedReviewBots: readonly string[];
  gh: (args: string[]) => Promise<string>;
  logger: Logger;
}

/** A full 40-character commit SHA, in either case. */
const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** The label that parks a PR for a person; no review repair works it. */
const NEEDS_HUMAN_LABEL = "needs-human";

/** The PR's live head SHA and its label names, from one read. */
interface LivePr {
  head: string;
  labels: string[];
}

/**
 * Read the PR's live head SHA and labels in one call. Returns `null` when
 * either cannot be read, so the drain resolves the conflict as it did before
 * Issue #5697.
 */
async function readLivePr(
  repo: string,
  prNumber: number,
  deps: ConflictReviewHoldDeps,
): Promise<LivePr | null> {
  let parsed: unknown;
  try {
    const output = await deps.gh([
      "api",
      `repos/${repo}/pulls/${prNumber}`,
      "--jq",
      "{sha: .head.sha, labels: [.labels[].name]}",
    ]);
    parsed = JSON.parse(output);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.logger.warn(
      `Could not read the head of ${repo}#${prNumber} for the conflict ` +
        `review hold — resolving the conflict as before: ${message}`,
    );
    return null;
  }
  const record = (typeof parsed === "object" && parsed !== null)
    ? parsed as { sha?: unknown; labels?: unknown }
    : {};
  const head = typeof record.sha === "string" ? record.sha.trim() : "";
  const labels = Array.isArray(record.labels) &&
      record.labels.every((label) => typeof label === "string")
    ? record.labels as string[]
    : null;
  if (!HEAD_SHA_PATTERN.test(head) || labels === null) {
    deps.logger.warn(
      `Head or labels of ${repo}#${prNumber} are malformed for the conflict ` +
        `review hold — resolving the conflict as before: ${
          JSON.stringify(parsed).slice(0, 80)
        }`,
    );
    return null;
  }
  return { head, labels };
}

/**
 * Did the babysitter pause its repair at this head? Reads the PR comments and
 * looks for its non-CI hand-off dedup marker for `head`.
 *
 * The comment author is deliberately not checked: a forged marker can only
 * restore the drain's pre-#5697 behaviour.
 *
 * @returns `"paused"`, `"open"` when no marker matches, or `"unreadable"`
 */
async function babysitterPausedAtHead(
  repo: string,
  prNumber: number,
  head: string,
  deps: ConflictReviewHoldDeps,
): Promise<"paused" | "open" | "unreadable"> {
  let bodies: unknown[][];
  try {
    const output = await deps.gh([
      "api",
      "--paginate",
      `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
      "--jq",
      "[.[] | .body]",
    ]);
    bodies = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const page: unknown = JSON.parse(line);
        if (!Array.isArray(page)) {
          throw new Error("comment page is not a JSON array");
        }
        return page;
      });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.logger.warn(
      `Could not read comments on ${repo}#${prNumber} for the conflict ` +
        `review hold — keeping the PR held for this pass: ${message}`,
    );
    return "unreadable";
  }

  // Matched on the header key at its anchored position, so a marker quoted in
  // prose does not count. The head is compared in lower case, so a head written
  // in upper case still matches. The comment author is not checked: a forged
  // marker only restores the pre-#5697 drain behaviour.
  // An `auto-fix-cap:` hand-off is not a pause and does not match here.
  const keyPrefix = `${BABYSITTER_HANDOFF_KEY_PREFIX}:`;
  const keySuffix = `:${head.toLowerCase()}`;
  for (const page of bodies) {
    for (const body of page) {
      if (typeof body !== "string") continue;
      const key = babysitterHandoffKey(body);
      if (key === null) continue;
      const text = key.toLowerCase();
      if (text.startsWith(keyPrefix) && text.endsWith(keySuffix)) {
        return "paused";
      }
    }
  }
  return "open";
}

/**
 * Should the merge-conflict drain or the stall watchdog leave this conflicting
 * PR alone because an unanswered change request sits on its live head (Issue
 * #5697, #5720)?
 *
 * Both callers consult it only when GitHub's reviewDecision is
 * CHANGES_REQUESTED. Held when a
 * reviewer's CHANGES_REQUESTED review that the feedback scan would action is
 * still on the live head. A review left on an older commit has been answered
 * and is waiting for a re-review, so it does not hold. Not held when the
 * babysitter has already paused its repair at this head (Issue #5697), and
 * not held for a PR labelled `needs-human`, which no review repair works.
 *
 * @param repo - Repository in "owner/repo" format
 * @param prNumber - PR number
 * @param deps - The host identity, the commenter check, the trusted bots, gh and a logger
 * @returns `held: true` with the head and the held review ids, or `held: false`
 */
export async function readConflictReviewHold(
  repo: string,
  prNumber: number,
  deps: ConflictReviewHoldDeps,
): Promise<ConflictReviewHold> {
  const live = await readLivePr(repo, prNumber, deps);
  if (live === null) return { held: false };
  const { head } = live;

  // A `needs-human` PR waits on a person: the feedback scan and the babysitter
  // both skip it, so no review repair will answer the change request. The scan
  // still queues one whose label came only from a CI-fix escalation (Issue
  // #2728), and holding that PR would leave its conflict with no lane at all.
  if (
    live.labels.some((label) => label.toLowerCase() === NEEDS_HUMAN_LABEL)
  ) {
    deps.logger.info(
      `${repo}#${prNumber} carries '${NEEDS_HUMAN_LABEL}', so no review ` +
        "repair will answer its change request; the conflict drain resolves " +
        "the conflict",
    );
    return { held: false };
  }

  const reviews: PrReview[] = await fetchPrReviews(
    repo,
    prNumber,
    deps.gh,
    deps.logger,
  );
  const { outstanding } = selectOutstandingReviews(reviews);
  const kept = outstanding.filter(
    (review) =>
      changeRequestSkipReason(review, deps) === null &&
      (review.commit_id ?? "").toLowerCase() === head.toLowerCase(),
  );
  if (kept.length === 0) return { held: false };

  // Babysitter pause fallback: its hand-off at this head means the repair
  // already gave up here, so the drain resolves the conflict as before. An
  // unreadable comment list stays held; the next pass re-reads it.
  if (await babysitterPausedAtHead(repo, prNumber, head, deps) === "paused") {
    deps.logger.info(
      `Babysitter paused its repair of ${repo}#${prNumber} at ${head}; ` +
        "the conflict drain resolves the conflict",
    );
    return { held: false };
  }

  return {
    held: true,
    headSha: head,
    reviewIds: kept.map((review) => review.id),
  };
}
