/**
 * No-progress breaker: a finding carried forward review after review stops
 * the babysitter instead of looping (GRQ-AutoTrader PR #8394).
 */
import { assertEquals, assertRejects } from "@std/assert";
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

/** A change-request review carrying `findings`. */
function rv(
  findings: string[],
  state = "CHANGES_REQUESTED",
  commit = "abc123",
) {
  return { state, body: review(findings), commit_id: commit };
}

Deno.test("an original finding alone never counts as persistent", () => {
  assertEquals(persistentEarlierFindings([rv([ORIGINAL])]), []);
});

Deno.test("one carried review is not yet persistent", () => {
  assertEquals(
    persistentEarlierFindings([
      rv([ORIGINAL]),
      rv([gapFor(ORIGINAL, "partly")]),
    ]),
    [],
  );
});

Deno.test("a finding the latest two reviews carry is persistent", () => {
  const stuck = persistentEarlierFindings([
    rv([ORIGINAL, OTHER]),
    rv([gapFor(ORIGINAL, "partly"), gapFor(OTHER, "not fixed")]),
    rv([gapFor(ORIGINAL, "not fixed")]),
    { state: "COMMENTED", body: "owner note, not a decision" },
  ]);
  assertEquals(PERSISTENT_FINDING_REVIEWS, 2);
  assertEquals(stuck.length, 1);
  assertEquals(stuck[0]!.includes("OrdersMarginRecovery.tsx:58"), true);
});

Deno.test("a finding fixed after two carries no longer holds a new round", () => {
  assertEquals(
    persistentEarlierFindings([
      rv([ORIGINAL]),
      rv([gapFor(ORIGINAL, "partly")]),
      rv([gapFor(ORIGINAL, "partly")]),
      rv([OTHER]),
    ]),
    [],
  );
});

Deno.test("an interrupted streak starts again", () => {
  assertEquals(
    persistentEarlierFindings([
      rv([ORIGINAL]),
      rv([gapFor(ORIGINAL, "partly")]),
      rv([], "APPROVED"),
      rv([gapFor(ORIGINAL, "partly")]),
    ]),
    [],
  );
});

Deno.test("a gap repeated inside one review counts once", () => {
  const gap = gapFor(ORIGINAL, "partly");
  assertEquals(persistentEarlierFindings([rv([gap, gap])]), []);
});

/**
 * A stateful GitHub boundary for one PR: it serves reviews and comments,
 * rejects any route but this PR's, and applies label and comment writes.
 */
function fakePr(repo: string, number: number, reviews: unknown[]) {
  const state = { labels: [] as string[], comments: [] as string[] };
  const base = `repos/${repo}`;
  const gh = (args: string[]) => {
    const route = args[1]!;
    const field = (name: string) =>
      args[args.indexOf("--field") + 1]!.slice(name.length + 1);
    if (route === `${base}/pulls/${number}/reviews`) {
      return Promise.resolve(JSON.stringify([reviews]));
    }
    if (route === `${base}/issues/${number}/comments`) {
      if (args.includes("POST")) {
        state.comments.push(field("body"));
        return Promise.resolve("{}");
      }
      return Promise.resolve(
        JSON.stringify([state.comments.map((body) => ({ body }))]),
      );
    }
    if (route === `${base}/issues/${number}/labels` && args.includes("POST")) {
      state.labels.push(field("labels[]"));
      return Promise.resolve("{}");
    }
    return Promise.reject(new Error(`unexpected route ${route}`));
  };
  return { gh, state };
}

const STUCK_REVIEWS = [
  rv([ORIGINAL], "CHANGES_REQUESTED", "old111"),
  rv([gapFor(ORIGINAL, "partly")], "CHANGES_REQUESTED", "old222"),
  rv([gapFor(ORIGINAL, "partly")], "CHANGES_REQUESTED", "abc123"),
];

Deno.test("a stuck PR ends up labelled needs-human with one explanation", async () => {
  const { gh, state } = fakePr("o/r", 8394, STUCK_REVIEWS);
  assertEquals(await holdPersistentFindings("o/r", 8394, "abc123", gh), true);
  assertEquals(state.labels, ["needs-human"]);
  assertEquals(state.comments.length, 1);
  assertEquals(
    state.comments[0]!.includes(
      `${PERSISTENT_FINDING_HOLD_MARKER} head=abc123`,
    ),
    true,
  );
  assertEquals(
    state.comments[0]!.includes("OrdersMarginRecovery.tsx:58"),
    true,
  );
});

Deno.test("a second pass on the same head after release posts nothing more", async () => {
  const { gh, state } = fakePr("o/r", 8394, STUCK_REVIEWS);
  await holdPersistentFindings("o/r", 8394, "abc123", gh);
  // A person removes the label; the next pass must allow one repair round.
  state.labels = [];
  assertEquals(await holdPersistentFindings("o/r", 8394, "abc123", gh), false);
  assertEquals(state.labels, []);
  assertEquals(state.comments.length, 1);
});

Deno.test("a push after a hold waits for the new head's review", async () => {
  const reviews: unknown[] = [
    rv([ORIGINAL], "CHANGES_REQUESTED", "a0"),
    rv([gapFor(ORIGINAL, "partly")], "CHANGES_REQUESTED", "a1"),
    rv([gapFor(ORIGINAL, "partly")], "CHANGES_REQUESTED", "aaa"),
  ];
  const { gh, state } = fakePr("o/r", 6024, reviews);
  assertEquals(await holdPersistentFindings("o/r", 6024, "aaa", gh), true);
  assertEquals(state.labels, ["needs-human"]);
  assertEquals(state.comments.length, 1);
  // A person releases the hold, then the worker pushes a fix to head bbb.
  state.labels = [];
  assertEquals(await holdPersistentFindings("o/r", 6024, "bbb", gh), false);
  assertEquals(state.labels, []);
  assertEquals(state.comments.length, 1);
  // A plain comment is not a review decision.
  reviews.push({ state: "COMMENTED", body: "owner note", commit_id: "bbb" });
  assertEquals(await holdPersistentFindings("o/r", 6024, "bbb", gh), false);
  assertEquals(state.labels, []);
  assertEquals(state.comments.length, 1);
  // A review of bbb that still carries the finding holds it again.
  reviews.push(rv([gapFor(ORIGINAL, "not fixed")], "CHANGES_REQUESTED", "bbb"));
  assertEquals(await holdPersistentFindings("o/r", 6024, "bbb", gh), true);
  assertEquals(state.labels, ["needs-human"]);
  assertEquals(state.comments.length, 2);
  assertEquals(
    state.comments[1]!.includes(`${PERSISTENT_FINDING_HOLD_MARKER} head=bbb`),
    true,
  );
});

Deno.test("a stale review never holds a head it did not judge", async () => {
  const stale = STUCK_REVIEWS.map((r, i) =>
    i === 2 ? { ...r, commit_id: "aaa" } : r
  );
  const { gh, state } = fakePr("o/r", 6024, stale);
  assertEquals(await holdPersistentFindings("o/r", 6024, "bbb", gh), false);
  assertEquals(state, { labels: [], comments: [] });
});

Deno.test("a decision review without commit_id is rejected", async () => {
  const [first, second, last] = STUCK_REVIEWS;
  const { commit_id: _omitted, ...bare } = last!;
  const { gh, state } = fakePr("o/r", 6024, [first, second, bare]);
  const error = await assertRejects(() =>
    holdPersistentFindings("o/r", 6024, "abc123", gh)
  );
  assertEquals((error as Error).message.includes("commit_id"), true);
  assertEquals(state, { labels: [], comments: [] });
});

Deno.test("a PR still making progress is not held", async () => {
  const { gh, state } = fakePr("o/r", 1, STUCK_REVIEWS.slice(0, 2));
  assertEquals(await holdPersistentFindings("o/r", 1, "abc123", gh), false);
  assertEquals(state, { labels: [], comments: [] });
});

Deno.test("a failed label write surfaces as an error", async () => {
  const { gh } = fakePr("o/r", 1, STUCK_REVIEWS);
  const failing = (args: string[]) =>
    args[1]!.endsWith("/labels")
      ? Promise.reject(new Error("HTTP 502"))
      : gh(args);
  let error: unknown;
  try {
    await holdPersistentFindings("o/r", 1, "abc123", failing);
  } catch (e) {
    error = e;
  }
  assertEquals((error as Error).message, "HTTP 502");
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
