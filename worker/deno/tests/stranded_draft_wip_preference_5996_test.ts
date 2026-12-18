/**
 * Stranded draft continuations are finished before more work starts
 * (Issue #5996).
 *
 * Pins the existing admission gate for Issue #5996's "prefer finishing them
 * over starting more work when WIP capacity is full". When the default-branch
 * fleet PR cap (Issue #2663) is full, a new issue is held, while an issue
 * whose own fleet DRAFT continuation is stranded stays claimable (Issue #4146)
 * so its completion run can record the ready promotion. A human's open PR
 * never defers an issue (Issue #4133).
 *
 * Expected green on the current code.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import { getBlockingPRForIssue, type OpenPR } from "../lib/issue_query.ts";

const FLEET = ["VibeCoderST"];

function pr(over: Partial<OpenPR>): OpenPR {
  return {
    number: 1,
    title: "WIP",
    baseRefName: "main",
    headRefName: "issue-1-slug",
    author: "VibeCoderST",
    isDraft: false,
    ...over,
  } as OpenPR;
}

function draft8797(over: Partial<OpenPR> = {}): OpenPR {
  return pr({
    number: 8801,
    title: "Finish the thing (Issue #8797)",
    headRefName: "issue-8797-slug",
    isDraft: true,
    ...over,
  });
}

const READY_8755: OpenPR = pr({
  number: 8760,
  title: "Another thing (Issue #8755)",
  headRefName: "issue-8755-slug",
  isDraft: false,
});

Deno.test("#5996 - at a full cap a new issue is held, the stranded draft's issue is claimable, a ready PR's issue is held", () => {
  const prs = [draft8797(), READY_8755];

  const fresh = getBlockingPRForIssue(prs, "", FLEET, 2, 9000);
  assertEquals(fresh !== null, true);
  assertEquals(fresh?.fleetPrCap, { open: 2, cap: 2 });

  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 2, 8797), null);

  const ready = getBlockingPRForIssue(prs, "", FLEET, 2, 8755);
  assertEquals(ready !== null, true);
  assertEquals(ready?.number, 8760);
});

Deno.test("#5996 - negative control: a non-draft PR for 8797 holds issue 8797", () => {
  const prs = [draft8797({ isDraft: false }), READY_8755];
  const held = getBlockingPRForIssue(prs, "", FLEET, 2, 8797);
  assertEquals(held !== null, true);
  assertEquals(held?.number, 8801);
});

Deno.test("#5996 - boundary: a lone stranded draft at cap 1 holds a new issue but not its own", () => {
  const prs = [draft8797()];

  const fresh = getBlockingPRForIssue(prs, "", FLEET, 1, 9000);
  assertEquals(fresh !== null, true);
  assertEquals(fresh?.fleetPrCap, { open: 1, cap: 1 });

  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 1, 8797), null);
});

Deno.test("#5996 - a human-authored draft never holds a new issue", () => {
  const prs = [draft8797({ author: "some-human" })];
  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 1, 9000), null);
});
