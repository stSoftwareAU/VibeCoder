/** Shared owner-hold contract and review-comment markers written by the fleet reviewer (Issue #4658). */

export const REVIEW_MARKER = "Automated review by /review-fleet-prs";

/** The reviewer's visible run-footer line starts with this (review_cost.ts). */
export const RUN_FOOTER_PREFIX = "_Review run: ";
/** The name of the hidden run marker that follows the visible footer. */
export const RUN_MARKER = "vibe-review-run";

/** Version 2 holds only product-contract questions or explicit repo overrides. */
export const HOLD_POLICY_VERSION = 2;
export const HOLD_POLICY_MARKER_PREFIX = "<!-- vibe-hold-policy v=";
const HOLD_POLICY_LINE = /^<!-- vibe-hold-policy v=(\d{1,4}) -->$/;

export const OWNER_CONTRACT_HOLD =
  "Held for owner review: the intended product contract behind these test changes is unclear.";
export const OWNER_POLICY_HOLD =
  "Held for owner review: this repository holds every meaningful test change for the owner (pr_reviewer_test_hold_repos).";

/**
 * Marks a change request whose every finding waits only on a trusted person's
 * approval of the linked issues (Issue #6316). No push clears such a review,
 * so the worker's repair lanes start no session on it, and the gate reviews
 * the same head again once an issue is approved.
 */
export const AWAITING_APPROVAL_MARKER_PREFIX =
  "<!-- vibe-awaiting-approval issues=";
const AWAITING_APPROVAL_LINE =
  /^<!-- vibe-awaiting-approval issues=([A-Za-z0-9_.\/#,-]{1,2000}) -->$/;
const APPROVAL_ISSUE_REF =
  /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/;

/** A linked issue that waits on a trusted person's approval. */
export interface ApprovalIssueRef {
  repo: string;
  number: number;
}

/** The marker line for a review that waits only on these issues' approval. */
export function awaitingApprovalMarker(
  issues: readonly ApprovalIssueRef[],
): string {
  const refs = issues.map((i) => `${i.repo}#${i.number}`);
  if (refs.length === 0 || !refs.every((r) => APPROVAL_ISSUE_REF.test(r))) {
    throw new Error(`awaiting-approval issues are not allowed: ${refs}`);
  }
  return `${AWAITING_APPROVAL_MARKER_PREFIX}${refs.join(",")} -->`;
}

/**
 * The issues a reviewer's change request waits on, when it waits on nothing
 * else (Issue #6316), or null. Only a body with the reviewer's own marker line
 * counts, and only a whole-line marker whose every issue reads; callers still
 * decide whose reviews they accept.
 */
export function awaitingApprovalFromBody(
  body: string | null | undefined,
): ApprovalIssueRef[] | null {
  const lines = (body ?? "").split(/\r?\n/);
  if (!lines.includes(`_${REVIEW_MARKER}._`)) return null;
  let found: string | undefined;
  for (const line of lines) {
    const match = AWAITING_APPROVAL_LINE.exec(line.trim());
    if (match) found = match[1];
  }
  if (found === undefined) return null;
  const out: ApprovalIssueRef[] = [];
  for (const ref of found.split(",")) {
    const match = APPROVAL_ISSUE_REF.exec(ref);
    if (!match) return null;
    out.push({ repo: match[1]!, number: Number(match[2]) });
  }
  return out;
}

export function holdPolicyMarker(version = HOLD_POLICY_VERSION): string {
  return `${HOLD_POLICY_MARKER_PREFIX}${version} -->`;
}

/** True when the body carries the reviewer's own `_<marker>._` line. */
export function hasReviewMarkerLine(body: string): boolean {
  return body.split(/\r?\n/).includes(`_${REVIEW_MARKER}._`);
}

/** Last whole-line policy marker; an absent marker is a legacy version 1 hold. */
export function holdPolicyFromBody(body: string | undefined): number {
  let version = 1;
  for (const line of (body ?? "").split("\n")) {
    const match = HOLD_POLICY_LINE.exec(line.trim());
    if (match) version = Number(match[1]);
  }
  return version;
}

/** Body semantics only: callers must independently verify its action provenance. */
export function ownerHoldFromBody(body: string): {
  reason: "product-contract" | "repository-policy";
  detail: string;
} | null {
  if (holdPolicyFromBody(body) !== HOLD_POLICY_VERSION) return null;
  const lines = body.split(/\r?\n/);
  if (!lines.includes(`_${REVIEW_MARKER}._`)) return null;
  if (lines[0] === OWNER_POLICY_HOLD) {
    return { reason: "repository-policy", detail: OWNER_POLICY_HOLD };
  }
  if (lines[0] !== OWNER_CONTRACT_HOLD) return null;
  const questions: string[] = [];
  for (const line of lines.slice(1)) {
    if (!line.startsWith("- ")) break;
    const question = line.slice(2).trim();
    if (question) questions.push(question);
  }
  return questions.length > 0
    ? { reason: "product-contract", detail: questions.join("; ") }
    : null;
}
