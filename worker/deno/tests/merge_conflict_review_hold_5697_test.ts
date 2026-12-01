/**
 * Issue #5697: the merge-conflict drain holds a conflicting PR whose live head
 * still carries an unanswered CHANGES_REQUESTED review, so the review repair
 * answers it in one push. These cases pin the hold decision and the one owner
 * of "which change request is actionable".
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  type ConflictReviewHold,
  type ConflictReviewHoldDeps,
  readConflictReviewHold,
} from "../lib/merge_conflict_review_hold.ts";
import {
  BABYSITTER_HANDOFF_MARKER,
  babysitterHandoffKey,
} from "../lib/babysitter_retry_state.ts";
import { buildDedupMarker } from "../lib/needs_human_escalation.ts";
import { changeRequestSkipReason } from "../lib/pr_maintenance.ts";
import type { PrReview } from "../lib/pr_feedback_supersede.ts";
import type { Logger } from "../types.ts";

const REPO = "owner/repo";
const PR = 7;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const SIG = "sig5697";
const HOST = "vibe-host";
const BOT = "review-bot[bot]";
const AUTHORISED = new Set(["alice", "bob"]);

interface FakeOptions {
  /** The live head read; an Error makes the read throw. */
  head?: string | Error;
  /** The PR's label names, read with the head. */
  labels?: string[];
  /** The submitted reviews; an Error makes the read throw. */
  reviews?: PrReview[];
  /** Comment bodies on the PR; an Error makes the read throw. */
  comments?: string[] | Error;
}

interface Captured {
  logger: Logger;
  infos: string[];
  warns: string[];
}

function makeCapturingLogger(): Captured {
  const infos: string[] = [];
  const warns: string[] = [];
  const noop = () => {};
  return {
    infos,
    warns,
    logger: {
      info: (msg: string) => infos.push(msg),
      warn: (msg: string) => warns.push(msg),
      error: noop,
      debug: noop,
      security: noop,
      skipReason: noop,
      timing: noop,
      scanSummary: noop,
      workerSummary: noop,
    },
  };
}

/** A gh stub that answers by argv: the head read, the reviews read and the comments read. */
function fakeGh(options: FakeOptions): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path === `repos/${REPO}/pulls/${PR}`) {
      const head = options.head ?? HEAD;
      if (head instanceof Error) throw head;
      return `${JSON.stringify({ sha: head, labels: options.labels ?? [] })}\n`;
    }
    if (path.includes("/reviews?")) {
      return `${JSON.stringify(options.reviews ?? [])}\n`;
    }
    if (path.includes("/issues/")) {
      const comments = options.comments ?? [];
      if (comments instanceof Error) throw comments;
      return `${JSON.stringify(comments)}\n`;
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

function review(
  overrides: Partial<PrReview> & Pick<PrReview, "login" | "id">,
): PrReview {
  return {
    body: "Please handle the edge case.",
    state: "CHANGES_REQUESTED",
    submitted_at: "2026-11-01T10:00:00Z",
    commit_id: HEAD,
    ...overrides,
  };
}

async function run(options: FakeOptions): Promise<{
  result: ConflictReviewHold;
  infos: string[];
  warns: string[];
}> {
  const captured = makeCapturingLogger();
  const deps: ConflictReviewHoldDeps = {
    githubUser: HOST,
    isAuthorisedCommenter: (login: string) => AUTHORISED.has(login),
    trustedReviewBots: [BOT],
    gh: fakeGh(options),
    logger: captured.logger,
  };
  const result = await readConflictReviewHold(REPO, PR, deps);
  return { result, infos: captured.infos, warns: captured.warns };
}

/** The babysitter's hand-off dedup key for `head`, as the babysitter writes it. */
function handoffKey(head: string): string {
  return `babysitter-handoff:${SIG}:${head}`;
}

/** A babysitter hand-off comment body: the header on lines one and two. */
function handoffBody(head: string): string {
  return `${
    buildDedupMarker(handoffKey(head))
  }\n${BABYSITTER_HANDOFF_MARKER}\n\n` +
    "Babysitter made no progress...";
}

Deno.test("conflict review hold holds an authorised change request on the live head", async () => {
  const { result } = await run({
    reviews: [review({ login: "alice", id: 11 })],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [11] });
});

Deno.test("conflict review hold does not hold a needs-human PR, which no review repair works", async () => {
  const { result, infos } = await run({
    labels: ["merge-conflict", "needs-human"],
    reviews: [review({ login: "alice", id: 12 })],
  });
  assertEquals(result, { held: false });
  assertEquals(infos.length, 1);
  assertStringIncludes(infos[0] ?? "", "needs-human");
});

Deno.test("conflict review hold still holds a PR whose other labels do not park it", async () => {
  const { result } = await run({
    labels: ["merge-conflict"],
    reviews: [review({ login: "alice", id: 13 })],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [13] });
});

Deno.test("conflict review hold does not hold a change request left on an older commit", async () => {
  const { result } = await run({
    reviews: [review({ login: "alice", id: 12, commit_id: OLD })],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold does not hold an unauthorised reviewer's change request", async () => {
  const { result } = await run({
    reviews: [review({ login: "mallory", id: 13 })],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold holds a trusted review bot that is not an authorised commenter", async () => {
  const { result } = await run({
    reviews: [review({ login: BOT, id: 14 })],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [14] });
});

Deno.test("conflict review hold does not hold an empty-body change request", async () => {
  const { result } = await run({
    reviews: [review({ login: "alice", id: 15, body: "" })],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold does not hold the host's own change request", async () => {
  const { result } = await run({
    reviews: [review({ login: HOST, id: 16 })],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold does not hold a change request superseded by the reviewer's later approval", async () => {
  const { result } = await run({
    reviews: [
      review({ login: "alice", id: 21, submitted_at: "2026-11-01T10:00:00Z" }),
      review({
        login: "alice",
        id: 22,
        state: "APPROVED",
        body: "",
        submitted_at: "2026-11-01T11:00:00Z",
      }),
    ],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold does not hold a dismissed change request", async () => {
  const { result } = await run({
    reviews: [review({ login: "alice", id: 41, state: "DISMISSED" })],
  });
  assertEquals(result, { held: false });
});

Deno.test("conflict review hold holds only the reviewer whose change request is on the live head", async () => {
  const { result } = await run({
    reviews: [
      review({ login: "alice", id: 31, commit_id: HEAD }),
      review({ login: "bob", id: 32, commit_id: OLD }),
    ],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [31] });
});

Deno.test("conflict review hold does not hold when the babysitter paused its repair at this head", async () => {
  const { result, infos } = await run({
    reviews: [review({ login: "alice", id: 51 })],
    comments: [handoffBody(HEAD)],
  });
  assertEquals(result, { held: false });
  assertEquals(infos.length, 1);
  assertStringIncludes(infos[0] ?? "", "paused its repair");
});

Deno.test("conflict review hold still holds when the babysitter's hand-off is for a different head", async () => {
  const { result } = await run({
    reviews: [review({ login: "alice", id: 52 })],
    comments: [handoffBody(OLD)],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [52] });
});

Deno.test("conflict review hold still holds when the hand-off marker is quoted mid-body", async () => {
  const quoted = "Babysitter stalled, quoting its header:\n\n" +
    `${buildDedupMarker(handoffKey(HEAD))}\n${BABYSITTER_HANDOFF_MARKER}`;
  const { result } = await run({
    reviews: [review({ login: "alice", id: 53 })],
    comments: [quoted],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [53] });
});

Deno.test("conflict review hold still holds when the babysitter's auto-fix-cap hand-off is at this head", async () => {
  const capBody =
    `${
      buildDedupMarker(`auto-fix-cap:${SIG}:${HEAD}`)
    }\n${BABYSITTER_HANDOFF_MARKER}\n\n` +
    "Auto-fix cap reached.";
  const { result } = await run({
    reviews: [review({ login: "alice", id: 54 })],
    comments: [capBody],
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [54] });
});

Deno.test("babysitterHandoffKey returns the key for a real header and null for a quoted one", () => {
  assertEquals(babysitterHandoffKey(handoffBody(HEAD)), handoffKey(HEAD));
  const quoted = "Babysitter stalled, quoting its header:\n\n" +
    `${buildDedupMarker(handoffKey(HEAD))}\n${BABYSITTER_HANDOFF_MARKER}`;
  assertEquals(babysitterHandoffKey(quoted), null);
});

Deno.test("conflict review hold resolves the conflict and warns when the head read throws", async () => {
  const { result, warns } = await run({
    head: new Error("boom"),
    reviews: [review({ login: "alice", id: 61 })],
  });
  assertEquals(result, { held: false });
  assertEquals(warns.length, 1);
  assertStringIncludes(warns[0] ?? "", `${REPO}#${PR}`);
  assertStringIncludes(warns[0] ?? "", "boom");
});

Deno.test("conflict review hold resolves the conflict and warns when the head is not a commit SHA", async () => {
  const { result, warns } = await run({
    head: "not-a-sha",
    reviews: [review({ login: "alice", id: 62 })],
  });
  assertEquals(result, { held: false });
  assertEquals(warns.length, 1);
  assertStringIncludes(warns[0] ?? "", `${REPO}#${PR}`);
});

Deno.test("conflict review hold stays held and warns when the comments read throws", async () => {
  const { result, warns } = await run({
    reviews: [review({ login: "alice", id: 71 })],
    comments: new Error("comments down"),
  });
  assertEquals(result, { held: true, headSha: HEAD, reviewIds: [71] });
  assertEquals(warns.length, 1);
  assertStringIncludes(warns[0] ?? "", "comments down");
});

Deno.test("changeRequestSkipReason returns own-review for the host's own review", () => {
  const skip = changeRequestSkipReason(review({ login: HOST, id: 1 }), {
    githubUser: HOST,
    isAuthorisedCommenter: (login: string) => AUTHORISED.has(login),
    trustedReviewBots: [BOT],
  });
  assertEquals(skip, "own-review");
});

Deno.test("changeRequestSkipReason returns unauthorised for a reviewer who is neither authorised nor a trusted bot", () => {
  const skip = changeRequestSkipReason(review({ login: "mallory", id: 2 }), {
    githubUser: HOST,
    isAuthorisedCommenter: (login: string) => AUTHORISED.has(login),
    trustedReviewBots: [BOT],
  });
  assertEquals(skip, "unauthorised");
});

Deno.test("changeRequestSkipReason returns empty-body for an authorised review with no body", () => {
  const skip = changeRequestSkipReason(
    review({ login: "alice", id: 3, body: "   " }),
    {
      githubUser: HOST,
      isAuthorisedCommenter: (login: string) => AUTHORISED.has(login),
      trustedReviewBots: [BOT],
    },
  );
  assertEquals(skip, "empty-body");
});

Deno.test("changeRequestSkipReason returns null for an actionable review", () => {
  const skip = changeRequestSkipReason(review({ login: "alice", id: 4 }), {
    githubUser: HOST,
    isAuthorisedCommenter: (login: string) => AUTHORISED.has(login),
    trustedReviewBots: [BOT],
  });
  assertEquals(skip, null);
});
