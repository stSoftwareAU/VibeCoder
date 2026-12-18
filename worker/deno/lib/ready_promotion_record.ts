/**
 * Durable "ready promotion" record for draft continuation PRs (Issue #5996).
 *
 * What: a fleet-authored PR comment, written when issue completion finished
 * but `gh pr ready` failed (rate limit, auth, network, ...). The first line is
 * a machine-readable marker; the rest is prose for humans.
 *
 * Why: such a PR keeps a body that opens with the draft-continuation marker,
 * so the orphaned-draft self-heal treats it as an intentional hold and it
 * stays a draft forever. The record lives on the PR itself, so the sweep can
 * read it on any machine, back off between attempts, stop after a bounded
 * number of attempts, and refuse to promote a head the record does not cover.
 *
 * All GitHub traffic here is REST only (GraphQL may be the exhausted
 * resource), and every exported async function fails closed without throwing.
 */

import { isFleetAuthor } from "./fleet_authors.ts";
import { redactGhBodyText } from "./gh_body_redaction.ts";
import { errText } from "./draft_continuation_pr.ts";
import { classifyGitHubError, GitHubErrorCategory } from "./github_errors.ts";
import { isSecondaryRateLimitMessage } from "./secondary_rate_limit.ts";

/** Prefix every promotion-record marker line starts with. */
export const READY_PROMOTION_MARKER_PREFIX = "<!-- vibe-ready-promotion ";

/** Failed ready attempts after which the sweep stops retrying. */
export const MAX_PROMOTION_ATTEMPTS = 6;

/**
 * Coarse classification of why a ready attempt failed (`gh pr ready`, or the
 * review-decision read before it).
 */
export type ReadyFailureCause = "rate-limit" | "auth" | "network" | "other";

/** Lifecycle state of a promotion record. */
export type PromotionStatus = "pending" | "promoted" | "exhausted";

/** The machine-readable content of a promotion record. */
export interface PromotionRecord {
  prNumber: number;
  /** 40-hex lowercase head SHA completion finished on. */
  head: string;
  status: PromotionStatus;
  /** Failed ready attempts so far (>= 1). */
  attempts: number;
  /** ISO-8601 time of the first failure. */
  since: string;
  /** ISO-8601 time before which no retry is made. */
  nextAfter: string;
  cause: ReadyFailureCause;
}

const HEAD_RE = /^[0-9a-f]{40}$/;
const MARKER_RE =
  /^<!-- vibe-ready-promotion pr="([^"]*)" head="([^"]*)" status="([^"]*)" attempts="([^"]*)" since="([^"]*)" next-after="([^"]*)" cause="([^"]*)" -->$/;
const BASE_DELAY_MS = 30 * 60 * 1000;
const MAX_DELAY_MS = 6 * 60 * 60 * 1000;
const CAUSE_LINE_MAX = 200;

/**
 * Classifies a ready-attempt error (`gh pr ready` or the review-decision read
 * before it) and extracts one safe line naming the cause.
 *
 * The cause line is redacted, stripped of backticks and angle brackets (so no
 * HTML comment can form), whitespace-collapsed and capped, because it is
 * tool-derived text that ends up in a public comment.
 */
export function classifyReadyFailure(
  errorText: string,
): { cause: ReadyFailureCause; causeLine: string } {
  const lines = (errorText ?? "").split(/\r?\n/).filter((l) =>
    l.trim().length > 0
  );
  if (lines.length === 0) {
    return { cause: "other", causeLine: "(no error text)" };
  }
  const causeOf = (text: string): ReadyFailureCause => {
    if (isSecondaryRateLimitMessage(text)) return "rate-limit";
    switch (classifyGitHubError(text).category) {
      case GitHubErrorCategory.RateLimit:
        return "rate-limit";
      case GitHubErrorCategory.Network:
        return "network";
      case GitHubErrorCategory.Authentication:
      case GitHubErrorCategory.Permission:
        return "auth";
      default:
        return "other";
    }
  };
  const cause = causeOf(errorText);
  const chosen =
    (cause === "other" ? undefined : lines.find((l) => causeOf(l) === cause)) ??
      lines[0] ?? "";
  const causeLine = redactGhBodyText(chosen)
    .replace(/`/g, "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CAUSE_LINE_MAX);
  return { cause, causeLine: causeLine || "(no error text)" };
}

/** ISO time of the next permitted retry: 30 min * 2^(attempts-1), max 6 hours. */
export function nextRetryAfter(attempts: number, now: Date): string {
  const exp = Math.min(Math.max(attempts - 1, 0), 10);
  const delay = Math.min(BASE_DELAY_MS * 2 ** exp, MAX_DELAY_MS);
  return new Date(now.getTime() + delay).toISOString();
}

/**
 * Builds the comment body: the marker as the first line, then prose.
 * Only worker-generated values go in the marker; `causeLine` appears only in
 * prose inside a code span. The optional `failedStep` (Issue #5996) is a
 * worker-written constant naming the step that failed when it was not
 * `gh pr ready` itself; it appears only in prose, never in the marker, and
 * when omitted the output is unchanged.
 */
export function buildPromotionRecordBody(
  record: PromotionRecord,
  causeLine: string,
  issueNumber: number | null,
  failedStep?: string,
): string {
  const marker =
    `${READY_PROMOTION_MARKER_PREFIX}pr="${record.prNumber}" head="${record.head}" ` +
    `status="${record.status}" attempts="${record.attempts}" since="${record.since}" ` +
    `next-after="${record.nextAfter}" cause="${record.cause}" -->`;
  const heading = record.status === "promoted"
    ? "promoted"
    : record.status === "exhausted"
    ? "stopped"
    : "pending";
  let next: string;
  if (record.status === "promoted") {
    next = "None; auto-merge is armed once ready-for-review CI has started.";
  } else if (record.status === "exhausted") {
    next = `The sweep has stopped retrying after ${record.attempts} attempts.` +
      (issueNumber !== null
        ? ` The next completion run for issue #${issueNumber} retries it.`
        : "");
  } else {
    next =
      `The auto-merge sweep on any worker retries marking it ready after ${record.nextAfter} ` +
      `if the head is still \`${record.head}\`, the PR is still a draft and the issue has no live claim, ` +
      "and arms auto-merge only once ready-for-review CI has started on that head.";
  }
  return [
    marker,
    `## Ready-for-review promotion ${heading}`,
    "",
    ...(record.status === "promoted"
      ? [
        `The sweep marked the PR ready on head \`${record.head}\` after ${record.attempts} failed attempt(s) ` +
        `(first failure ${record.since}, last cause ${record.cause}). ` +
        "Auto-merge is armed only once ready-for-review CI has started on that head. " +
        "The PR body (with its `Part of #N` / `Closes #N`) is left unchanged.",
      ]
      : [
        failedStep === undefined
          ? `Completion finished on head \`${record.head}\` but \`gh pr ready\` failed (${record.cause}): \`${causeLine}\``
          : `Completion finished on head \`${record.head}\`, but the last ready attempt failed at ${failedStep} (${record.cause}): \`${causeLine}\``,
        "",
        "The PR is still a draft, so its substantive CI has not run and auto-merge is not armed. " +
        "The issue is not claimed complete by this comment, and the PR body (with its `Part of #N` / `Closes #N`) is left unchanged.",
      ]),
    "",
    `Attempts: ${record.attempts} of ${MAX_PROMOTION_ATTEMPTS}. First failure: ${record.since}.`,
    "",
    `Next action: ${next}`,
    "",
  ].join("\n");
}

/**
 * Parses a promotion record from a comment body. Only the first line counts,
 * so a quoted marker mid-body or in a code span is not a record. Malformed
 * input returns null.
 */
export function parsePromotionRecord(body: string): PromotionRecord | null {
  if (typeof body !== "string") return null;
  const trimmed = body.trimStart();
  if (!trimmed.startsWith(READY_PROMOTION_MARKER_PREFIX)) return null;
  const nl = trimmed.indexOf("\n");
  const first = (nl === -1 ? trimmed : trimmed.slice(0, nl)).trimEnd();
  const m = MARKER_RE.exec(first);
  if (!m) return null;
  const f = m.slice(1).map((v) => v ?? "");
  const pr = f[0] ?? "";
  const head = f[1] ?? "";
  const status = f[2] ?? "";
  const att = f[3] ?? "";
  const since = f[4] ?? "";
  const nextAfter = f[5] ?? "";
  const cause = f[6] ?? "";
  if (!/^[1-9][0-9]{0,9}$/.test(pr) || !/^[1-9][0-9]{0,4}$/.test(att)) {
    return null;
  }
  if (!HEAD_RE.test(head)) return null;
  if (status !== "pending" && status !== "promoted" && status !== "exhausted") {
    return null;
  }
  if (
    cause !== "rate-limit" && cause !== "auth" && cause !== "network" &&
    cause !== "other"
  ) return null;
  if (Number.isNaN(Date.parse(since)) || Number.isNaN(Date.parse(nextAfter))) {
    return null;
  }
  return {
    prNumber: Number(pr),
    head,
    status,
    attempts: Number(att),
    since,
    nextAfter,
    cause,
  };
}

/** What the sweep should do with a PR that has a promotion record. */
export type PromotionDecision =
  | { action: "promote" }
  | { action: "wait"; until: string }
  | { action: "stale-head"; recordHead: string; liveHead: string }
  | { action: "exhausted" }
  | { action: "done" };

/** Decides the sweep action for a record against the live head and clock. */
export function decidePromotion(
  record: PromotionRecord,
  liveHead: string,
  now: Date,
): PromotionDecision {
  if (record.status === "promoted") return { action: "done" };
  if (
    record.status === "exhausted" || record.attempts >= MAX_PROMOTION_ATTEMPTS
  ) {
    return { action: "exhausted" };
  }
  if (liveHead !== record.head) {
    return { action: "stale-head", recordHead: record.head, liveHead };
  }
  if (now.getTime() < Date.parse(record.nextAfter)) {
    return { action: "wait", until: record.nextAfter };
  }
  return { action: "promote" };
}

type Gh = (args: string[]) => Promise<string>;

/**
 * Reads the newest fleet-authored promotion record on a PR (one REST call).
 * Returns null when there is none and "unreadable" when the read fails, so a
 * failed read is never mistaken for "no record".
 */
export async function readLatestPromotionRecord(args: {
  repo: string;
  prNumber: number;
  gh: Gh;
  fleetAuthors: readonly string[];
}): Promise<
  { record: PromotionRecord; commentId: number } | null | "unreadable"
> {
  let out: string;
  try {
    out = await args.gh([
      "api",
      "--paginate",
      `repos/${args.repo}/issues/${args.prNumber}/comments?per_page=100`,
      "--jq",
      ".[] | {id, login: .user.login, body}",
    ]);
  } catch {
    return "unreadable";
  }
  const authors = [...args.fleetAuthors];
  let best: { record: PromotionRecord; commentId: number } | null = null;
  for (const line of out.split("\n")) {
    if (line.trim().length === 0) continue;
    let c: { id?: unknown; login?: unknown; body?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      return "unreadable";
    }
    if (c === null || typeof c !== "object") return "unreadable";
    if (typeof c.id !== "number" || typeof c.body !== "string") continue;
    if (typeof c.login !== "string" || !isFleetAuthor(c.login, authors)) {
      continue;
    }
    const record = parsePromotionRecord(c.body);
    if (!record || record.prNumber !== args.prNumber) continue;
    if (best === null || c.id > best.commentId) {
      best = { record, commentId: c.id };
    }
  }
  return best;
}

/**
 * Records a failed ready attempt: creates the record or bumps its attempts.
 * `failedStep` (Issue #5996, worker-written, optional) names a step other than
 * `gh pr ready` that failed, so the comment never misreports the cause.
 * REST only; never throws.
 */
export async function recordFailedPromotion(args: {
  repo: string;
  prNumber: number;
  head: string | null;
  errorText: string;
  issueNumber: number | null;
  gh: Gh;
  fleetAuthors: readonly string[];
  now: Date;
  failedStep?: string;
}): Promise<
  { ok: true; record: PromotionRecord } | { ok: false; error: string }
> {
  try {
    let head = args.head;
    if (head === null || !HEAD_RE.test(head)) {
      head = (await args.gh([
        "api",
        `repos/${args.repo}/pulls/${args.prNumber}`,
        "--jq",
        ".head.sha",
      ])).trim().toLowerCase();
      if (!HEAD_RE.test(head)) {
        return { ok: false, error: "could not determine a valid head SHA" };
      }
    }
    const existing = await readLatestPromotionRecord(args);
    if (existing === "unreadable") {
      return { ok: false, error: "existing promotion record is unreadable" };
    }
    const { cause, causeLine } = classifyReadyFailure(args.errorText);
    const sameHead = existing !== null && existing.record.head === head &&
      existing.record.status !== "promoted";
    // An exhausted record is only met by completion: start a new bounded
    // cycle but keep the original `since` so the age stays honest.
    const restarted = sameHead && existing.record.status === "exhausted";
    const continuing = sameHead;
    const attempts = continuing && !restarted
      ? existing.record.attempts + 1
      : 1;
    const record: PromotionRecord = {
      prNumber: args.prNumber,
      head,
      status: attempts >= MAX_PROMOTION_ATTEMPTS ? "exhausted" : "pending",
      attempts,
      since: continuing ? existing.record.since : args.now.toISOString(),
      nextAfter: nextRetryAfter(attempts, args.now),
      cause,
    };
    const body = buildPromotionRecordBody(
      record,
      causeLine,
      args.issueNumber,
      args.failedStep,
    );
    if (continuing) {
      await args.gh([
        "api",
        "-X",
        "PATCH",
        `repos/${args.repo}/issues/comments/${existing.commentId}`,
        "-f",
        `body=${body}`,
      ]);
    } else {
      await args.gh([
        "api",
        "-X",
        "POST",
        `repos/${args.repo}/issues/${args.prNumber}/comments`,
        "-f",
        `body=${body}`,
      ]);
    }
    return { ok: true, record };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** Rewrites the record comment as "promoted". REST only; never throws. */
export async function markPromotionDone(args: {
  repo: string;
  commentId: number;
  record: PromotionRecord;
  gh: Gh;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const body = buildPromotionRecordBody(
      { ...args.record, status: "promoted" },
      "(promoted)",
      null,
    );
    await args.gh([
      "api",
      "-X",
      "PATCH",
      `repos/${args.repo}/issues/comments/${args.commentId}`,
      "-f",
      `body=${body}`,
    ]);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

/** Self-heal event fields (minus timestamp) describing a record's state. */
export function promotionTelemetry(
  record: PromotionRecord,
  now: Date,
  nextAction: string,
): {
  module: string;
  action: string;
  reason: string;
  result: "ok" | "failed" | "skipped";
  details: Record<string, unknown>;
} {
  const ageMs = now.getTime() - Date.parse(record.since);
  return {
    module: "draft_promotion",
    action: "ready_retry",
    reason:
      `PR #${record.prNumber} ready promotion ${record.status} (${record.cause})`,
    result: record.status === "promoted" ? "ok" : "failed",
    details: {
      prNumber: record.prNumber,
      head: record.head,
      attempts: record.attempts,
      since: record.since,
      ageHours: Math.round(ageMs / 3_600_000 * 10) / 10,
      cause: record.cause,
      nextAfter: record.nextAfter,
      nextAction,
    },
  };
}
