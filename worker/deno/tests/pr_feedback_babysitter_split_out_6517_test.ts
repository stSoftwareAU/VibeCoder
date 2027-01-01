/**
 * Feedback scan: the fleet PR babysitter's split-out comment is never
 * actionable (Issue #6517).
 *
 * After a review repair files out-of-scope findings as their own issues
 * (#5896), the babysitter links them on the PR. That comment records work
 * already routed elsewhere, so the worker must not claim it as PR feedback.
 * The comment opens with the `vibe-babysitter-split-out` marker. The same
 * body from a person, a person's comment that uses the words "Split out to",
 * and a later ordinary comment all stay actionable.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  BABYSITTER_SPLIT_OUT_MARKER,
  buildBabysitterSplitOutCommentBody,
  isBabysitterSplitOutComment,
} from "../lib/babysitter_retry_state.ts";
import { splitOutLinkLines } from "../lib/babysitter_split_out.ts";
import {
  APP_AUTHOR,
  FLEET_ACCOUNT,
  issueComment,
  scanSplitOut,
} from "./support/split_out_scan.ts";

const LINKS = splitOutLinkLines([
  { issue: 9001, title: "Compare dependency exposure by edge identity" },
  { issue: 9002, title: "Cover the second URL parser" },
]);
const SPLIT_OUT = buildBabysitterSplitOutCommentBody(LINKS);
const VISIBLE_REQUEST = "Please fix the lint error.";

Deno.test("a split-out comment from the babysitter App is not returned (Issue #6517)", async () => {
  const { value, infoMessages } = await scanSplitOut([
    issueComment(APP_AUTHOR, 801, SPLIT_OUT),
  ]);
  assertEquals(value, null);
  const skips = infoMessages.filter((m) =>
    m.includes("babysitter's split-out record")
  );
  assertEquals(skips.length, 1);
  assert(skips[0]!.includes("Skipping PR comment 801 on org/repo#6517"));
});

Deno.test("a split-out comment from a fleet account is not returned (Issue #6517)", async () => {
  const { value } = await scanSplitOut([
    issueComment(FLEET_ACCOUNT, 802, SPLIT_OUT),
  ], { prAuthors: [FLEET_ACCOUNT] });
  assertEquals(value, null);
});

Deno.test("the same split-out body from an authorised person is returned (Issue #6517)", async () => {
  const { value } = await scanSplitOut([issueComment("alice", 803, SPLIT_OUT)]);
  assert(value !== null, "expected the person's comment");
  assertEquals(value.commentId, "803");
});

Deno.test("split-out then an authorised person's ordinary comment: the ordinary comment is returned (Issue #6517)", async () => {
  const { value } = await scanSplitOut([
    issueComment(APP_AUTHOR, 804, SPLIT_OUT),
    issueComment("alice", 805, VISIBLE_REQUEST),
  ]);
  assert(value !== null, "expected the ordinary comment");
  assertEquals(value.commentId, "805");
  assertEquals(value.commentAuthor, "alice");
});

Deno.test("an App comment with the split-out words but no marker is still returned (Issue #6517)", async () => {
  const cases: Record<string, string> = {
    "links without the marker": LINKS,
    "marker after the first line": `Note.\n${SPLIT_OUT}`,
    "marker in a code span": `\`${BABYSITTER_SPLIT_OUT_MARKER}\`\n${LINKS}`,
    "text after the marker on its line":
      `${BABYSITTER_SPLIT_OUT_MARKER} please re-check\n${LINKS}`,
  };
  let id = 900;
  for (const [name, body] of Object.entries(cases)) {
    const { value } = await scanSplitOut([
      issueComment(APP_AUTHOR, ++id, body),
    ]);
    assert(value !== null, `case "${name}" should be returned`);
    assertEquals(value.commentId, String(id), `case "${name}"`);
  }
});

Deno.test("isBabysitterSplitOutComment: accepts the posted body and rejects look-alikes (Issue #6517)", () => {
  assert(isBabysitterSplitOutComment(SPLIT_OUT));
  assert(isBabysitterSplitOutComment(SPLIT_OUT.replaceAll("\n", "\r\n")));
  assert(isBabysitterSplitOutComment(`${SPLIT_OUT}\n`));
  // The visible links are kept whole after the marker line.
  assertEquals(SPLIT_OUT, `${BABYSITTER_SPLIT_OUT_MARKER}\n${LINKS}`);
  assertEquals(isBabysitterSplitOutComment(LINKS), false);
  assertEquals(
    isBabysitterSplitOutComment(` ${BABYSITTER_SPLIT_OUT_MARKER}\n${LINKS}`),
    false,
  );
  const hostile = `<!-- vibe-babysitter-split-out ${" ".repeat(100_000)}`;
  assertEquals(isBabysitterSplitOutComment(hostile), false);
});
