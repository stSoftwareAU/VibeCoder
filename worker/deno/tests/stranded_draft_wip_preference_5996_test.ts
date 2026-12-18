/**
 * Stranded draft continuations and the default-branch cap (Issue #5996).
 *
 * Pins how `getBlockingPRForIssue` treats an issue's own fleet DRAFT
 * continuation:
 *
 * - An own fleet draft on the default-branch stream never holds its issue,
 *   and the fleet PR cap never holds it either — finishing the draft opens no
 *   new PR, so a stranded draft is preferred over new work even when other
 *   fleet PRs fill the cap. The draft still occupies a slot for every other
 *   issue, so a new issue is held at a full cap.
 * - An own non-draft fleet PR still holds its issue (Issue #2663).
 * - A human-authored draft earns nothing: it is not the fleet's work stream,
 *   so its issue is held by the cap like any other.
 * - A milestone issue is held by another fleet PR targeting its milestone
 *   branch, own draft or not.
 * - An own draft off the default-branch stream (on a `milestone/*` base) earns
 *   a non-milestone issue no cap exemption.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  createMilestoneBranchName,
  getBlockingPRForIssue,
  type OpenPR,
} from "../lib/issue_query.ts";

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

Deno.test("#5996 - while the stranded draft itself occupies a slot at a full cap, a new issue is held, the draft's issue is claimable, a ready PR's issue is held", () => {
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

Deno.test("#5996 - boundary: a lone stranded draft filling cap 1 holds a new issue but not its own", () => {
  const prs = [draft8797()];

  const fresh = getBlockingPRForIssue(prs, "", FLEET, 1, 9000);
  assertEquals(fresh !== null, true);
  assertEquals(fresh?.fleetPrCap, { open: 1, cap: 1 });

  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 1, 8797), null);
});

function othersFillingCap(): OpenPR[] {
  return [
    pr({
      number: 8760,
      title: "Thing (Issue #8755)",
      headRefName: "issue-8755-slug",
    }),
    pr({
      number: 8450,
      title: "Other (Issue #8446)",
      headRefName: "issue-8446-slug",
    }),
  ];
}

Deno.test("#5996 - when other fleet PRs fill the cap, the stranded draft's issue is still claimable and a new issue is held", () => {
  const prs = [...othersFillingCap(), draft8797()];

  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 2, 8797), null);

  // A new issue counts the draft too, so three PRs sit against the cap.
  const fresh = getBlockingPRForIssue(prs, "", FLEET, 2, 9000);
  assertEquals(fresh !== null, true);
  assertEquals(fresh?.fleetPrCap, { open: 3, cap: 2 });
});

Deno.test("#5996 - negative control: a human-authored draft for 8797 earns no exemption when other fleet PRs fill the cap", () => {
  const prs = [...othersFillingCap(), draft8797({ author: "some-human" })];

  const held = getBlockingPRForIssue(prs, "", FLEET, 2, 8797);
  assertEquals(held !== null, true);
  assertEquals(held?.fleetPrCap, { open: 2, cap: 2 });
});

Deno.test("#5996 - milestone control: an own fleet draft on the milestone branch does not lift a hold by another milestone PR", () => {
  const milestoneBranch = createMilestoneBranchName("M1");
  const prs = [
    pr({
      number: 8760,
      title: "Thing (Issue #8755)",
      headRefName: "issue-8755-slug",
      baseRefName: milestoneBranch,
    }),
    draft8797({ baseRefName: milestoneBranch }),
  ];

  const held = getBlockingPRForIssue(prs, "M1", FLEET, 2, 8797);
  assertEquals(held !== null, true);
  assertEquals(held?.number, 8760);
});

Deno.test("#5996 - an own fleet draft on a milestone base earns a non-milestone issue no cap exemption", () => {
  const prs = [
    ...othersFillingCap(),
    draft8797({ baseRefName: createMilestoneBranchName("M1") }),
  ];

  const held = getBlockingPRForIssue(prs, "", FLEET, 2, 8797);
  assertEquals(held !== null, true);
  assertEquals(held?.fleetPrCap, { open: 2, cap: 2 });
});

Deno.test("#5996 - a human-authored draft never holds a new issue", () => {
  const prs = [draft8797({ author: "some-human" })];
  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 1, 9000), null);
});
