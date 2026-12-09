/**
 * No-progress breaker: a finding carried forward review after review stops
 * the babysitter instead of looping (GRQ-AutoTrader PR #8394).
 */
import { assertEquals } from "@std/assert";
import {
  earlierFindingGaps,
  parseEarlierVerdicts,
  PERSISTENT_FINDING_REVIEWS,
  persistentEarlierFindings,
} from "../lib/earlier_findings.ts";
import {
  holdPersistentFindings,
  PERSISTENT_FINDING_HOLD_MARKER,
} from "../commands/fleet_pr_babysitter.ts";

const ORIGINAL =
  "**`web/src/components/OrdersMarginRecovery.tsx:58`**: The change does not do what #8308 asks for the Orders screen.\n\n**Fix:** Deliver the remaining Orders scope.";
const OTHER =
  "**`web/tests/orders_margin_recovery_test.tsx:189`**: Counts are not tied to their rows.\n\n**Fix:** Use distinct digits.";

/** A review body as the reviewer posts it: findings, then a summary. */
function review(findings: string[]): string {
  return [...findings, "Summary paragraph.\n\n_Automated review._"].join(
    "\n\n",
  );
}

/** The posted text of the gap a review carries for `original`. */
function gapFor(original: string, verdict: "partly" | "not fixed"): string {
  const [gap] = earlierFindingGaps([original], [{
    index: 1,
    verdict,
    note: "still missing",
  }]);
  return `**\`${gap!.file}\`**: ${gap!.problem}\n\n**Fix:** ${gap!.fix}`;
}

Deno.test("an original finding alone never counts as persistent", () => {
  assertEquals(persistentEarlierFindings([review([ORIGINAL])]), []);
});

Deno.test("one carried review is not yet persistent", () => {
  assertEquals(
    persistentEarlierFindings([
      review([ORIGINAL]),
      review([gapFor(ORIGINAL, "partly")]),
    ]),
    [],
  );
});

Deno.test("a finding carried in two reviews is persistent", () => {
  const stuck = persistentEarlierFindings([
    review([ORIGINAL, OTHER]),
    review([gapFor(ORIGINAL, "partly"), gapFor(OTHER, "not fixed")]),
    review([gapFor(ORIGINAL, "not fixed")]),
    null,
  ]);
  assertEquals(PERSISTENT_FINDING_REVIEWS, 2);
  assertEquals(stuck.length, 1);
  assertEquals(stuck[0]!.includes("OrdersMarginRecovery.tsx:58"), true);
});

Deno.test("a gap repeated inside one review counts once", () => {
  const gap = gapFor(ORIGINAL, "partly");
  assertEquals(persistentEarlierFindings([review([gap, gap])]), []);
});

/** A fake `gh` that records writes and serves reviews and comments. */
function fakeGh(reviews: unknown[], comments: unknown[] = []) {
  const writes: string[][] = [];
  const gh = (args: string[]) => {
    if (args.includes("POST")) {
      writes.push(args);
      return Promise.resolve("{}");
    }
    if (args[1]!.endsWith("/reviews")) {
      return Promise.resolve(JSON.stringify([reviews]));
    }
    return Promise.resolve(JSON.stringify([comments]));
  };
  return { gh, writes };
}

const STUCK_REVIEWS = [
  {
    id: 1,
    state: "CHANGES_REQUESTED",
    user: { login: "bot" },
    body: review([ORIGINAL]),
  },
  {
    id: 2,
    state: "CHANGES_REQUESTED",
    user: { login: "bot" },
    body: review([gapFor(ORIGINAL, "partly")]),
  },
  {
    id: 3,
    state: "CHANGES_REQUESTED",
    user: { login: "bot" },
    body: review([gapFor(ORIGINAL, "partly")]),
  },
];

Deno.test("a stuck PR is labelled needs-human and told why once", async () => {
  const { gh, writes } = fakeGh(STUCK_REVIEWS);
  assertEquals(await holdPersistentFindings("o/r", 8394, "abc123", gh), true);
  assertEquals(writes.length, 2);
  assertEquals(writes[0]!.includes("labels[]=needs-human"), true);
  const body = writes[1]!.find((a) => a.startsWith("body="))!;
  assertEquals(
    body.includes(`${PERSISTENT_FINDING_HOLD_MARKER} head=abc123`),
    true,
  );
  assertEquals(body.includes("OrdersMarginRecovery.tsx:58"), true);
});

Deno.test("a PR still making progress is not held", async () => {
  const { gh, writes } = fakeGh(STUCK_REVIEWS.slice(0, 2));
  assertEquals(await holdPersistentFindings("o/r", 1, "abc123", gh), false);
  assertEquals(writes.length, 0);
});

Deno.test("a hold a person released on this head allows one more round", async () => {
  const { gh, writes } = fakeGh(STUCK_REVIEWS, [{
    body: `${PERSISTENT_FINDING_HOLD_MARKER} head=abc123 -->`,
  }]);
  assertEquals(await holdPersistentFindings("o/r", 1, "abc123", gh), false);
  assertEquals(writes.length, 0);
});

Deno.test("a blocked verdict is recorded and never becomes a gap", () => {
  assertEquals(
    earlierFindingGaps([ORIGINAL], [{
      index: 1,
      verdict: "blocked",
      note: "waits on stSoftwareAU/GRQ-AutoTrader#8311's recovery plan",
    }]),
    [],
  );
  assertEquals(
    earlierFindingGaps([ORIGINAL], [{ index: 1, verdict: "partly", note: "x" }])
      .length,
    1,
  );
});

Deno.test("the blocked verdict parses", () => {
  assertEquals(
    parseEarlierVerdicts([{ index: 1, verdict: "blocked", note: "#8311" }]),
    [{ index: 1, verdict: "blocked", note: "#8311" }],
  );
});
