/**
 * Fleet-push supersession for PR feedback (Issue #211).
 *
 * The fleet maintains the same PR from several hosts. In the incident a human
 * asked for the quality issues to be fixed at 04:49, a sibling host pushed
 * exactly that fix at 04:55, and this host claimed the 04:49 comment at 04:57 —
 * burning an agent run on work already done and ending with a "please check the
 * branch status" comment to the human.
 *
 * A comment is superseded when the PR's head commit was pushed by a fleet
 * account **after** the comment was written: whatever the comment asked for was
 * addressed by that push, or will be re-raised against the new head. Anything
 * unknown — no timestamp, no head commit, an unparseable date — is *not*
 * superseded, so feedback is never silently dropped.
 *
 * The deferral is a de-duplication window, never a veto: once the fleet push is
 * older than {@link FLEET_PUSH_COOL_OFF_MS} the comment becomes actionable
 * again. Without that expiry a single fleet push would suppress a human's
 * comment on that head for as long as the head stood — the comment would starve
 * rather than be re-evaluated.
 *
 * A CHANGES_REQUESTED review is never superseded by a fleet commit (Issue
 * #4510): a CI-fix pass pushes single-parent fleet commits yet never answers a
 * review, so only dismissal (the processed marker, Issue #3383), the reviewer's
 * own later review (Issue #2697) and a live claim lease retire or hold it. The
 * head moving, or any fleet commit landing, proves nothing.
 *
 * A reviewer's own later review supersedes their earlier change request too
 * (Issue #2697): {@link selectOutstandingReviews} reads every page of reviews
 * and keeps only each reviewer's latest, so an APPROVED or DISMISSED review
 * after a CHANGES_REQUESTED one retires it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

/** How long a fleet push defers feedback on the same PR (15 minutes). */
export const FLEET_PUSH_COOL_OFF_MS = 15 * 60 * 1000;

/**
 * Who made a commit and when — everything the supersession rule reads
 * (Issue #211).
 */
export interface CommitProvenance {
  /** GitHub login that authored the commit, when GitHub resolved one. */
  authorLogin: string | null;
  /** GitHub login that committed it, when GitHub resolved one. */
  committerLogin: string | null;
  /** ISO 8601 timestamp of the commit. */
  committedAt: string | null;
}

/** The PR head commit, as far as the comment scan can see it. */
export interface HeadCommitInfo extends CommitProvenance {
  /** Head commit SHA. */
  sha: string;
}

/** Inputs to the supersession decision. */
export interface SupersedeCheck {
  /** ISO 8601 creation time of the comment being considered. */
  commentCreatedAt?: string | null;
  /** The PR's head commit, or null when it could not be read. */
  headCommit?: HeadCommitInfo | null;
  /** Fleet logins whose pushes count as the fleet answering the comment. */
  fleetAuthors: readonly string[];
  /** Now, in epoch milliseconds. Defaults to the current time. */
  now?: number;
  /** Override the cool-off window; defaults to {@link FLEET_PUSH_COOL_OFF_MS}. */
  coolOffMs?: number;
}

/**
 * Whether a fleet push has already superseded this comment (Issue #211).
 *
 * @param check - Comment timestamp, head commit, the fleet login set, and the
 *   optional clock and cool-off window
 * @returns True only when a fleet account pushed the head commit after the
 *   comment was written and within the cool-off window; false whenever the
 *   answer is not knowable.
 */
export function isSupersededByFleetPush(check: SupersedeCheck): boolean {
  const head = check.headCommit;
  if (!head) return false;
  if (!isFleetAnswerAfter(head, check.commentCreatedAt, check.fleetAuthors)) {
    return false;
  }

  // The deferral expires: an older push must not suppress the comment forever.
  // `isFleetAnswerAfter` has already parsed this timestamp successfully.
  const pushTime = parseTimestamp(head.committedAt) ?? 0;
  const now = check.now ?? Date.now();
  const coolOffMs = check.coolOffMs ?? FLEET_PUSH_COOL_OFF_MS;
  return now - pushTime < coolOffMs;
}

/**
 * Whether this commit is the fleet answering feedback written at `since`
 * (Issue #211).
 *
 * The rule {@link isSupersededByFleetPush} applies to the head commit. True
 * only when the commit:
 *   - landed strictly after `since`;
 *   - was authored or committed by a fleet login; and
 *   - was not made by a bot (`github-actions[bot]` formatting or version
 *     bumps).
 *
 * Anything unknown — no timestamp, an unparseable date, an empty fleet set —
 * is false. A CHANGES_REQUESTED review never reaches this rule (Issue #4510).
 */
function isFleetAnswerAfter(
  commit: CommitProvenance,
  since: string | null | undefined,
  fleetAuthors: readonly string[],
): boolean {
  const sinceTime = parseTimestamp(since);
  if (sinceTime === null) return false;

  const commitTime = parseTimestamp(commit.committedAt);
  if (commitTime === null || commitTime <= sinceTime) return false;

  const candidates = [commit.authorLogin, commit.committerLogin]
    .filter((login): login is string => typeof login === "string")
    .map((login) => login.trim().toLowerCase());
  if (candidates.some((login) => login.endsWith("[bot]"))) return false;

  const fleet = new Set(
    fleetAuthors.map((login) => login.trim().toLowerCase()).filter((
      login,
    ) => login.length > 0),
  );
  return candidates.some((login) => fleet.has(login));
}

/** One PR review as the `--jq` projection {@link PR_REVIEWS_JQ} shapes it. */
export interface PrReview {
  /** Reviewer login. */
  login: string;
  /** GitHub's review id — the `commentId` a `pr_review` is claimed under. */
  id: number;
  /** Review body; `""` when the reviewer left none. */
  body: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED` or `PENDING`. */
  state: string;
  /** ISO 8601 submission time; `null` for a `PENDING` draft. */
  submitted_at?: string | null;
  /** The commit the review was left on — informational only. */
  commit_id?: string | null;
}

/** A `CHANGES_REQUESTED` review the scan will not act on, and why. */
export interface SkippedReview {
  review: PrReview;
  reason: string;
}

/** What {@link selectOutstandingReviews} decided. */
export interface OutstandingReviewSelection {
  /** Latest review per reviewer whose state is `CHANGES_REQUESTED`. */
  outstanding: PrReview[];
  /** Every other `CHANGES_REQUESTED` review, with the reason it is skipped. */
  skipped: SkippedReview[];
}

/**
 * The `--jq` projection the scan requests: every submitted review, whatever
 * its state, so a later review can supersede an earlier change request.
 * Reviews by a deleted account (`user: null`) are dropped — they have no
 * login to authorise.
 */
export const PR_REVIEWS_JQ = "[.[] | select(.user != null) | " +
  '{login: .user.login, id: .id, body: (.body // ""), state: .state, ' +
  "submitted_at: .submitted_at, commit_id: .commit_id}]";

/** Is this row shaped like a {@link PrReview}? */
function isPrReview(row: unknown): row is PrReview {
  if (typeof row !== "object" || row === null) return false;
  const r = row as Record<string, unknown>;
  return typeof r.login === "string" && typeof r.id === "number" &&
    typeof r.body === "string" && typeof r.state === "string";
}

/**
 * Flatten what `gh api --paginate --jq '[…]'` prints for the review list.
 *
 * `--paginate` applies the filter per page, so the payload is one JSON array
 * per line. A malformed line or row throws: an unreadable review list must
 * surface as a failure, never pass as "no reviews".
 *
 * @param payload - Raw stdout from the paginated review read
 * @returns Every review across every page, in page order
 */
export function parsePrReviewPages(payload: string): PrReview[] {
  const reviews: PrReview[] = [];
  for (const line of payload.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const page: unknown = JSON.parse(trimmed);
    if (!Array.isArray(page)) {
      throw new Error("review page is not a JSON array");
    }
    for (const row of page) {
      if (!isPrReview(row)) {
        throw new Error(`malformed review row: ${JSON.stringify(row)}`);
      }
      reviews.push(row);
    }
  }
  return reviews;
}

/** The fields the "latest decisive review" rule reads. */
export interface ReviewVerdict {
  login: string;
  state: string;
  submitted_at?: string | null;
}

/**
 * Each reviewer's latest decisive review, keyed by lower-case login. The one
 * owner of that rule: PR feedback, the merge-conflict hold and the direct
 * merge's approval and change-request checks all use it (Issues #2697, #5693).
 *
 * A `PENDING` review is an unsubmitted draft. A `COMMENTED` review never
 * clears a verdict — GitHub keeps `reviewDecision` at `CHANGES_REQUESTED`
 * after a Comment review — so only `APPROVED`, `DISMISSED` or a newer
 * `CHANGES_REQUESTED` replaces a request.
 *
 * The latest is the one with the greatest `submitted_at`; on a tie, or when
 * neither is dated, the later list position wins. When only one of the two is
 * dated their order is unknown, so an approval never replaces, and is always
 * replaced by, the other verdict (fail closed).
 */
export function latestDecisiveReviews<T extends ReviewVerdict>(
  reviews: readonly T[],
): Map<string, T> {
  const latestByReviewer = new Map<string, T>();
  for (const review of reviews) {
    if (review.state === "PENDING" || review.state === "COMMENTED") continue;
    const key = review.login.toLowerCase();
    const current = latestByReviewer.get(key);
    if (current) {
      const currentMs = parseTimestamp(current.submitted_at);
      const reviewMs = parseTimestamp(review.submitted_at);
      const isOlder = currentMs !== null && reviewMs !== null
        ? reviewMs < currentMs
        : currentMs !== reviewMs && review.state === "APPROVED";
      if (isOlder) continue;
    }
    latestByReviewer.set(key, review);
  }
  return latestByReviewer;
}

/**
 * Pick each reviewer's latest review and keep those still requesting changes
 * (Issue #2697).
 *
 * A moved head proves nothing — a branch update runs before PR feedback, and a
 * rebase or merge-from-base answers no review — so a CHANGES_REQUESTED review
 * stays outstanding until it is dismissed (the worker's processed marker for
 * `pr_review`) or its reviewer submits a newer review. One entry per reviewer,
 * so a re-review never queues a duplicate. What is left is judged by the
 * processed marker (dismissal) and the claim lease in findPrCommentsToFix; a
 * fleet commit never retires it (Issue #4510).
 *
 * "Latest" is decided by {@link latestDecisiveReviews}. A dismissed change
 * request carries state `DISMISSED`, so it is never outstanding.
 *
 * @param reviews - Every review on the PR, in the order GitHub listed them
 * @returns The outstanding reviews, plus each skipped change request and why
 */
export function selectOutstandingReviews(
  reviews: readonly PrReview[],
): OutstandingReviewSelection {
  const latestByReviewer = latestDecisiveReviews(reviews);

  const outstanding: PrReview[] = [];
  const skipped: SkippedReview[] = [];
  for (const review of reviews) {
    if (review.state !== "CHANGES_REQUESTED") continue;
    const latest = latestByReviewer.get(review.login.toLowerCase());
    if (latest === review) {
      outstanding.push(review);
    } else if (latest) {
      skipped.push({
        review,
        reason: `superseded by ${review.login}'s later ${latest.state} ` +
          `review ${latest.id}`,
      });
    }
  }
  return { outstanding, skipped };
}

/**
 * Parse an ISO 8601 timestamp into epoch milliseconds.
 *
 * @param value - The timestamp, possibly missing or malformed
 * @returns Epoch milliseconds, or null when it cannot be parsed
 */
function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Fetch the PR head commit's author, committer and timestamp (Issue #211).
 *
 * Called only once a comment has already passed the authorisation checks, so
 * the extra API call is paid on the rare "we found something to do" path
 * rather than on every PR in every scan.
 *
 * @param repo - Repository in "owner/repo" format
 * @param sha - The PR head SHA
 * @param ghCommandFn - Function to run gh commands
 * @returns The head commit info, or null when it cannot be read
 */
export async function fetchPrHeadCommit(
  repo: string,
  sha: string,
  ghCommandFn: (args: string[]) => Promise<string>,
): Promise<HeadCommitInfo | null> {
  if (!sha) return null;
  try {
    const output = await ghCommandFn([
      "api",
      `repos/${repo}/commits/${sha}`,
      "--jq",
      "{sha: .sha, authorLogin: .author.login, committerLogin: .committer.login, committedAt: .commit.committer.date}",
    ]);
    const parsed: unknown = JSON.parse(output);
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    return {
      sha: typeof record["sha"] === "string" ? record["sha"] : sha,
      authorLogin: typeof record["authorLogin"] === "string"
        ? record["authorLogin"]
        : null,
      committerLogin: typeof record["committerLogin"] === "string"
        ? record["committerLogin"]
        : null,
      committedAt: typeof record["committedAt"] === "string"
        ? record["committedAt"]
        : null,
    };
  } catch {
    // Unreadable head commit — the caller treats this as "not superseded",
    // so genuine feedback is still claimed.
    return null;
  }
}
