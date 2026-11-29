/**
 * Feedback scan: the fleet PR babysitter's handoff comment is never
 * actionable (Issue #5662).
 *
 * The babysitter raises a handoff when it stops making progress on an
 * incident. The handoff is a top-level comment whose first line is a
 * `needs-human-escalation` dedup marker and whose second line is the
 * `vibe-babysitter-handoff` marker. The worker must not spend a pr_feedback
 * run on it, so an outstanding CHANGES_REQUESTED review is still reached. A
 * human posting the same text, a marker quoted away from the header, and any
 * later ordinary comment stay actionable.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  findPrCommentsToFix,
  type PrScanOptions,
} from "../lib/pr_maintenance.ts";
import {
  type BabysitterRetryRecord,
  isBabysitterHandoff,
} from "../lib/babysitter_retry_state.ts";
import { escalateStuckRepair } from "../commands/fleet_pr_babysitter.ts";
import type { EscalationRequest } from "../commands/fleet_pr_babysitter.ts";
import type { Logger } from "../types.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";

const REPO = "org/repo";
const PR_NUMBER = 5662;
const BRANCH = "issue-5662-fix";
const HEAD_SHA = "sha5662";
const GITHUB_USER = "vibe-bot";
const APP_AUTHOR = "fleet-pr-babysitter[bot]";
const FLEET_ACCOUNT = "fleet-peer";
const OBSERVED_HEAD = "90e4bd9aa7ac24ff2a4e66959fb2191f280b6e68";

// The real handoff observed on VibeCoder#5657, as a literal. The inner fence
// is a real ``` text fence, so the literal is built from a JS string array.
const HANDOFF_LINE_1 =
  "<!-- needs-human-escalation: babysitter-handoff:c24c1f03e3aaa9a1:90e4bd9aa7ac24ff2a4e66959fb2191f280b6e68 -->";
const HANDOFF_LINE_2 = "<!-- vibe-babysitter-handoff -->";
const HANDOFF = [
  HANDOFF_LINE_1,
  HANDOFF_LINE_2,
  "",
  "Babysitter made no progress after 4 consecutive substantive attempts. This incident is paused until the head or review changes.",
  "Untrusted diagnostic evidence:",
  "```text",
  "2026-11-29T06:33:52.097Z head 90e4bd9aa7ac: agent made no changes",
  "```",
].join("\n");
const VISIBLE_REQUEST = "Please fix the lint error.";

interface CapturedLogger {
  logger: Logger;
  infoMessages: string[];
}

function makeCapturingLogger(): CapturedLogger {
  const noop = () => {};
  const infoMessages: string[] = [];
  const logger: Logger = {
    info: (message: string) => {
      infoMessages.push(message);
    },
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
  return { logger, infoMessages };
}

/**
 * Mock `gh`: the PR list, an empty review-comment list, the supplied
 * top-level comments on the issue-comments endpoint (read with `--jq`), and
 * the supplied reviews on the `pulls/<n>/reviews` endpoint.
 */
function makeMockGh(
  issueCommentsJson: string,
  reviewsJson = "[]",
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
    if (key.includes(`pulls/${PR_NUMBER}/comments`)) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("[]");
  };
}

function scanOptions(
  issueCommentsJson: string,
  logger: Logger,
  overrides: Partial<PrScanOptions> = {},
  reviewsJson = "[]",
): PrScanOptions {
  return {
    githubUser: GITHUB_USER,
    repos: [REPO],
    logger,
    isRepoAllowed: () => true,
    // The App and the fleet account are authorised commenters, so
    // authorisation alone would make the handoff actionable without the
    // #5662 skip.
    isAuthorisedCommenter: (author) =>
      author === APP_AUTHOR || author === FLEET_ACCOUNT || author === "alice",
    ghCommandFn: makeMockGh(issueCommentsJson, reviewsJson),
    ...overrides,
  };
}

function issueComment(login: string, id: number, body: string): unknown {
  return { login, id, body, thumbs_up: 0, eyes: 0 };
}

async function scan(
  comments: unknown[],
  overrides: Partial<PrScanOptions> = {},
  reviews: unknown[] = [],
) {
  const { logger, infoMessages } = makeCapturingLogger();
  const result = await findPrCommentsToFix(
    scanOptions(
      JSON.stringify(comments),
      logger,
      overrides,
      JSON.stringify(reviews),
    ),
  );
  assert(result.ok, "scan should succeed");
  return { value: result.value, infoMessages };
}

/** A CHANGES_REQUESTED review from an authorised reviewer on the head. */
const CHANGES_REQUESTED = {
  login: "alice",
  id: 700,
  body: "Please rename the helper.",
  state: "CHANGES_REQUESTED",
  submitted_at: "2026-09-01T00:00:00Z",
  commit_id: HEAD_SHA,
};

function tracked(
  failureIdentity: string,
  over: Partial<BabysitterRetryRecord> = {},
): BabysitterRetryRecord {
  return {
    version: 2,
    repo: REPO,
    prNumber: PR_NUMBER,
    failureIdentity,
    observedHead: OBSERVED_HEAD,
    blockerClass: "unknown",
    lastOutcome: "no-change",
    attempts: { infrastructure: 0, substantive: 4 },
    nextEligibleAt: null,
    nextAction: "wait",
    pushedHead: null,
    reconciliation: "repair-needed",
    evidence: [
      `2026-11-29T06:33:52.097Z head ${
        OBSERVED_HEAD.slice(0, 12)
      }: agent made no changes`,
    ],
    ...over,
  };
}

/**
 * Drive the real producer, `escalateStuckRepair`, with a fake `gh` that has
 * no existing handoff, and return the body it would POST.
 */
async function producedBody(failureIdentity: string): Promise<string> {
  let posted = "";
  const request: EscalationRequest = {
    repo: REPO,
    prNumber: PR_NUMBER,
    failureIdentity,
    record: tracked(failureIdentity),
    authors: [APP_AUTHOR],
    gh: (args) => {
      if (args.includes("POST")) {
        posted = args[args.indexOf("--field") + 1]!.slice("body=".length);
        return Promise.resolve('{"id":1}');
      }
      return Promise.resolve(JSON.stringify([[]]));
    },
  };
  await escalateStuckRepair(request);
  assert(posted.length > 0, `no handoff posted for ${failureIdentity}`);
  return posted;
}

Deno.test("the observed handoff from the babysitter App is not returned (Issue #5662)", async () => {
  const { value, infoMessages } = await scan([
    issueComment(APP_AUTHOR, 501, HANDOFF),
  ]);
  assertEquals(value, null);
  const skips = infoMessages.filter((message) =>
    message.includes("babysitter's handoff")
  );
  assertEquals(skips.length, 1);
  assert(
    skips[0]!.includes("Skipping PR comment 501 on org/repo#5662"),
    `unexpected skip message: ${skips[0]}`,
  );
});

Deno.test("producer output for failed CI and review changes is not returned (Issue #5662)", async () => {
  for (const failureIdentity of ["failed CI", "requested review changes:123"]) {
    const body = await producedBody(failureIdentity);
    assertStringIncludes(body, "vibe-babysitter-handoff");
    const { value } = await scan([issueComment(APP_AUTHOR, 502, body)]);
    assertEquals(value, null, `producer output for "${failureIdentity}"`);
  }
});

Deno.test("a handoff from a fleet account is not returned (Issue #5662)", async () => {
  const { value } = await scan([
    issueComment(FLEET_ACCOUNT, 503, HANDOFF),
  ], { prAuthors: [FLEET_ACCOUNT] });
  assertEquals(value, null);
});

Deno.test("handoff plus an outstanding CHANGES_REQUESTED review: the review is returned (Issue #5662)", async () => {
  const { value } = await scan(
    [issueComment(APP_AUTHOR, 504, HANDOFF)],
    {},
    [CHANGES_REQUESTED],
  );
  assert(value !== null, "expected the CHANGES_REQUESTED review");
  assertEquals(value.commentType, "pr_review");
  assertEquals(value.commentId, "700");
});

Deno.test("handoff then an authorised person's ordinary comment: the ordinary comment is returned (Issue #5662)", async () => {
  const { value } = await scan([
    issueComment(APP_AUTHOR, 505, HANDOFF),
    issueComment("alice", 506, VISIBLE_REQUEST),
  ]);
  assert(value !== null, "expected the ordinary comment");
  assertEquals(value.commentId, "506");
  assertEquals(value.commentAuthor, "alice");
});

Deno.test("the same handoff body from an authorised human is returned (Issue #5662)", async () => {
  const { value } = await scan([issueComment("alice", 507, HANDOFF)]);
  assert(value !== null, "expected the human's comment");
  assertEquals(value.commentId, "507");
});

Deno.test("handoff markers away from the anchored header from an App are still returned (Issue #5662)", async () => {
  const cases: Record<string, string> = {
    "marker quoted in leading prose":
      `Please re-run the check; the last handoff was:\n\n${HANDOFF}`,
    "header lines in a code span":
      `\`${HANDOFF_LINE_1}\`\n\`${HANDOFF_LINE_2}\`\n\nBabysitter note.`,
    "marker lines only inside the evidence block":
      `Agent note:\n\`\`\`text\n${HANDOFF_LINE_1}\n${HANDOFF_LINE_2}\n\`\`\``,
    "header lines swapped":
      `${HANDOFF_LINE_2}\n${HANDOFF_LINE_1}\n\nBabysitter note.`,
  };
  let id = 600;
  for (const [name, body] of Object.entries(cases)) {
    const { value } = await scan([issueComment(APP_AUTHOR, ++id, body)]);
    assert(value !== null, `case "${name}" should be returned`);
    assertEquals(value.commentId, String(id), `case "${name}"`);
  }
});

Deno.test("isBabysitterHandoff: accepts the handoff and rejects look-alikes (Issue #5662)", async () => {
  assert(isBabysitterHandoff(HANDOFF), "observed #5657 literal");
  assert(
    isBabysitterHandoff(HANDOFF.replaceAll("\n", "\r\n")),
    "CRLF line endings",
  );
  assert(isBabysitterHandoff(`${HANDOFF}\n`), "trailing newline");
  assert(
    isBabysitterHandoff(await producedBody("failed CI")),
    "auto-fix-cap producer output",
  );
  assert(
    isBabysitterHandoff(await producedBody("requested review changes:123")),
    "babysitter-handoff producer output",
  );

  const rejected: Record<string, string> = {
    "marker line only": `${HANDOFF_LINE_2}\n\nBabysitter note.`,
    "dedup line only": `${HANDOFF_LINE_1}\n\nBabysitter note.`,
    "wrong dedup key prefix":
      `<!-- needs-human-escalation: other:x -->\n${HANDOFF_LINE_2}`,
    "unknown key kind":
      `<!-- needs-human-escalation: merge-conflict-:x -->\n${HANDOFF_LINE_2}`,
    "text before the dedup line": `Note ${HANDOFF_LINE_1}\n${HANDOFF_LINE_2}`,
    "text after the dedup line": `${HANDOFF_LINE_1} extra\n${HANDOFF_LINE_2}`,
    "close inside the dedup line":
      `<!-- needs-human-escalation: auto-fix-cap:a --> b -->\n${HANDOFF_LINE_2}`,
    "text before the marker line": `${HANDOFF_LINE_1}\nx${HANDOFF_LINE_2}`,
    "text after the marker line": `${HANDOFF_LINE_1}\n${HANDOFF_LINE_2} x`,
  };
  for (const [name, body] of Object.entries(rejected)) {
    assertEquals(isBabysitterHandoff(body), false, name);
  }

  const hostile = `<!-- needs-human-escalation: ${" ".repeat(100_000)}`;
  assertEquals(isBabysitterHandoff(hostile), false, "unclosed hostile input");
  const hostileSecondLine = `${HANDOFF_LINE_1}\n<!-- vibe-babysitter-handoff ${
    " ".repeat(100_000)
  }`;
  assertEquals(
    isBabysitterHandoff(hostileSecondLine),
    false,
    "unclosed hostile second line",
  );
});
