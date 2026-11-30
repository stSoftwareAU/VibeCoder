/**
 * Feedback scan: a GitHub App's top-level comment does not take the run slot
 * ahead of an open change request (Issue #5672).
 *
 * `github-actions[bot]` is an authorised commenter by default, so the passing
 * `actions/dependency-review-action` summary comment was returned as feedback
 * before the fleet reviewer's outstanding CHANGES_REQUESTED review, and a
 * pr_feedback run was spent on a comment with nothing to fix. The scan order is
 * now: inline review comments, people's top-level comments, CHANGES_REQUESTED
 * reviews, then GitHub Apps' top-level comments. A person's comment keeps its
 * place ahead of the review, and with no actionable review the App's comment is
 * still returned.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  findPrCommentsToFix,
  type PrScanOptions,
} from "../lib/pr_maintenance.ts";
import type { Logger } from "../types.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";

const REPO = "org/repo";
const PR_NUMBER = 5672;
const BRANCH = "issue-5672-fix";
const HEAD_SHA = "sha5672";
const GITHUB_USER = "vibe-bot";
const APP_AUTHOR = "github-actions[bot]";
const PERSON = "alice";
// A person whose login starts with a bot-name prefix (`^cursor`), which
// `isBotLogin` reads as a bot but GitHub does not (Issue #1872).
const BOT_PREFIXED_PERSON = "cursorjoe";
const REVIEWER = "fleet-reviewer";

// The real passing summary observed on stSoftwareAU/NEAT-AI-core#825.
const DEPENDENCY_REVIEW_BODY =
  "<h1>Dependency Review</h1>\n✅ No vulnerabilities or license issues or OpenSSF Scorecard issues found.<h2>Scanned Files</h2>\nNone\n\n<!-- dependency-review-pr-comment-marker -->";

function makeLogger(): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

/** Mock `gh` serving one PR, its top-level comments and its reviews. */
function makeMockGh(
  issueCommentsJson: string,
  reviewsJson: string,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: PR_NUMBER, headRefName: BRANCH, headRefOid: HEAD_SHA },
      ]));
    }
    if (
      key.includes(`issues/${PR_NUMBER}/comments`) && args.includes("--jq")
    ) {
      return Promise.resolve(issueCommentsJson);
    }
    if (key.includes(`pulls/${PR_NUMBER}/reviews`)) {
      return Promise.resolve(reviewsJson);
    }
    return Promise.resolve("[]");
  };
}

function issueComment(login: string, id: number, body: string): unknown {
  return { login, id, body, thumbs_up: 0, eyes: 0 };
}

function review(login: string, id: number, body: string): unknown {
  return {
    id,
    login,
    state: "CHANGES_REQUESTED",
    body,
    submitted_at: "2026-09-01T00:00:00Z",
    commit_id: HEAD_SHA,
  };
}

async function scan(comments: unknown[], reviews: unknown[]) {
  const options: PrScanOptions = {
    githubUser: GITHUB_USER,
    repos: [REPO],
    logger: makeLogger(),
    isRepoAllowed: () => true,
    isAuthorisedCommenter: (author) =>
      author === APP_AUTHOR || author === PERSON ||
      author === BOT_PREFIXED_PERSON || author === REVIEWER,
    ghCommandFn: makeMockGh(
      JSON.stringify(comments),
      JSON.stringify(reviews),
    ),
  };
  const result = await findPrCommentsToFix(options);
  assert(result.ok, "scan should succeed");
  return result.value;
}

const OPEN_REVIEW = review(REVIEWER, 800, "Finding 1: the helper is wrong.");

Deno.test("a passing App comment does not outrank an open change request (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(APP_AUTHOR, 501, DEPENDENCY_REVIEW_BODY)],
    [OPEN_REVIEW],
  );
  assert(value !== null, "expected the CHANGES_REQUESTED review");
  assertEquals(value.commentType, "pr_review");
  assertEquals(value.commentId, "800");
});

Deno.test("an App comment with no reviews is still returned (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(APP_AUTHOR, 502, DEPENDENCY_REVIEW_BODY)],
    [],
  );
  assert(value !== null, "expected the App comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "502");
});

Deno.test("a person's comment keeps its place ahead of the review (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(PERSON, 503, "Please also rename the helper.")],
    [OPEN_REVIEW],
  );
  assert(value !== null, "expected the person's comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "503");
});

Deno.test("an App comment listed before a person's comment: the person's is returned (Issue #5672)", async () => {
  const value = await scan(
    [
      issueComment(APP_AUTHOR, 504, DEPENDENCY_REVIEW_BODY),
      issueComment(PERSON, 505, "Please also rename the helper."),
    ],
    [OPEN_REVIEW],
  );
  assert(value !== null, "expected the person's comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "505");
});

Deno.test("a review from an unauthorised login is not actionable, so the App comment is returned (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(APP_AUTHOR, 506, DEPENDENCY_REVIEW_BODY)],
    [review("stranger", 801, "Finding 1: the helper is wrong.")],
  );
  assert(value !== null, "expected the App comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "506");
});

Deno.test("an authorised review with an empty body is not actionable, so the App comment is returned (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(APP_AUTHOR, 507, DEPENDENCY_REVIEW_BODY)],
    [review(REVIEWER, 802, "")],
  );
  assert(value !== null, "expected the App comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "507");
});

Deno.test("a person whose login starts with a bot prefix keeps their place ahead of the review (Issue #5672)", async () => {
  const value = await scan(
    [issueComment(BOT_PREFIXED_PERSON, 508, "Please also rename the helper.")],
    [OPEN_REVIEW],
  );
  assert(value !== null, "expected the person's comment");
  assertEquals(value.commentType, "issue");
  assertEquals(value.commentId, "508");
});
