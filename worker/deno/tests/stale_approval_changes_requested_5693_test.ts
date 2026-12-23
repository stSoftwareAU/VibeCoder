/**
 * A reviewer's outstanding request for changes outranks any approval, fresh or
 * carried over, for the worker's direct merge, whatever its base (Issue #5693).
 *
 * The regression fixture is stSoftwareAU/GRQ-AutoTraderBackTesting#621: an
 * unprotected default branch `Develop`; a human approval on an earlier commit
 * carried over a clean base sync, then the fleet reviewer requested changes on
 * the exact current head, and the worker merged anyway because nothing read
 * the change request.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { directMergePr, type PreMergeGateFn } from "../lib/direct_merge.ts";
import {
  latestApprovedCommits,
  outstandingChangeRequests,
} from "../lib/default_branch_approval.ts";
import type { PrReview } from "../lib/default_branch_approval.ts";
import { blockedReason } from "../commands/merge_if_checks_passed.ts";
import {
  _resetBaseProtectionMemo,
  AutoMergeResult,
  enableAutoMerge,
} from "../lib/pr_auto_merge.ts";

const REPO = "stSoftwareAU/GRQ-AutoTraderBackTesting";
const PR = 621;
const BASE = "Develop";
const pad = (prefix: string) => prefix.padEnd(40, "0");
const SHA_1 = pad("1c5ec97b45");
const SHA_2 = pad("f072964ccd");
const SHA_APPROVED = pad("9ebd82e3d6");
const SHA_HEAD = pad("f33ffd6a1f");
const FLEET = ["stsoftware-pr-reviewer", "VibeCoderST", "stservice"];

const gateFor = (baseRefName: string): PreMergeGateFn => () =>
  Promise.resolve({
    ok: true,
    value: { allowed: true, headSha: SHA_HEAD, baseRefName },
  });
const gate = gateFor(BASE);

interface RawReview {
  login: string;
  state: string;
  at: string;
  oid: string;
}

const raw = (r: RawReview) => ({
  author: { login: r.login },
  state: r.state,
  submittedAt: r.at,
  commit: { oid: r.oid },
});

const DISMISSED_1: RawReview = {
  login: "stsoftware-pr-reviewer",
  state: "DISMISSED",
  at: "2026-12-06T01:25:38Z",
  oid: SHA_1,
};
const DISMISSED_2: RawReview = {
  login: "stsoftware-pr-reviewer",
  state: "DISMISSED",
  at: "2026-12-06T02:08:15Z",
  oid: SHA_2,
};
const APPROVAL: RawReview = {
  login: "nleck",
  state: "APPROVED",
  at: "2026-12-06T02:29:20Z",
  oid: SHA_APPROVED,
};
const CHANGES: RawReview = {
  login: "stsoftware-pr-reviewer",
  state: "CHANGES_REQUESTED",
  at: "2026-12-06T03:24:09Z",
  oid: SHA_HEAD,
};

const FILE = { filename: "src/a.ts", status: "modified", sha: "blob1" };

/**
 * A fake gh over real gh-shaped answers. `reads` yields the reviews JSON for
 * each successive `--json reviews` read (the last one repeats; an Error throws
 * and a string is the raw output). `base` is the PR's base branch; the
 * repository's default branch is always {@link BASE}.
 */
function fakeGh(
  calls: string[][],
  reads: Array<RawReview[] | string | Error>,
  base: string = BASE,
): (args: string[]) => Promise<string> {
  let read = 0;
  return (args) => {
    calls.push(args);
    const joined = args.join(" ");
    if (joined.includes("--json baseRefName")) return Promise.resolve(base);
    if (joined.includes("--json reviews")) {
      const next = reads[Math.min(read++, reads.length - 1)]!;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(
        typeof next === "string" ? next : JSON.stringify(next.map(raw)),
      );
    }
    if (joined.includes("/compare/")) {
      const [left, right] = args[1]!.split("/compare/")[1]!.split("...");
      if (args[3] === ".behind_by") return Promise.resolve("0");
      if (left === "base1") {
        // Base movement between the two merge bases touches no PR file.
        return Promise.resolve(JSON.stringify({
          mb: "base1",
          files: [{ filename: "docs/other.md", status: "modified", sha: "z" }],
          n: 1,
        }));
      }
      return Promise.resolve(JSON.stringify({
        mb: right === SHA_HEAD ? "base2" : "base1",
        files: [FILE],
        n: 1,
      }));
    }
    if (joined.startsWith("api repos/")) return Promise.resolve(BASE);
    if (joined.includes("pr merge")) return Promise.resolve("merged");
    return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
  };
}

const merged = (calls: string[][]) =>
  calls.some((c) => c.join(" ").includes("pr merge"));

const run = (calls: string[][], reads: Array<RawReview[] | string | Error>) =>
  directMergePr(REPO, PR, fakeGh(calls, reads), gate, {
    approvedDefaultBranch: { fleetAuthors: FLEET },
  });

const GRQ = [DISMISSED_1, DISMISSED_2, APPROVAL];

Deno.test("GRQ #621: a carried-over approval does not outrank the fleet reviewer's change request", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [[...GRQ, CHANGES]]);
  assert(result.ok, "a hold is a typed deferral, not an error");
  assertEquals(result.value, { merged: false, blocked: "changes_requested" });
  assertEquals(merged(calls), false);
});

Deno.test("GRQ #621 control: without the change request the carried-over approval merges, pinned to the head", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [GRQ]);
  assert(result.ok);
  assertEquals(result.value.merged, true);
  const mergeCall = calls.find((c) => c.join(" ").includes("pr merge"))!;
  assertEquals(mergeCall.slice(-2), ["--match-head-commit", SHA_HEAD]);
});

Deno.test("GRQ #621 race: a change request landing while the gate runs holds the merge", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [GRQ, [...GRQ, CHANGES]]);
  assert(result.ok);
  assertEquals(result.value, { merged: false, blocked: "changes_requested" });
  assertEquals(merged(calls), false);
});

Deno.test("GRQ #621 race: an approval dismissed while the gate runs no longer authorises the merge", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [
    GRQ,
    [DISMISSED_1, DISMISSED_2, { ...APPROVAL, state: "DISMISSED" }],
  ]);
  assert(result.ok);
  assertEquals(result.value, {
    merged: false,
    blocked: "default_branch_unapproved",
  });
  assertEquals(merged(calls), false);
});

Deno.test("a non-fleet human's change request holds the merge too", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [[
    ...GRQ,
    { ...CHANGES, login: "alice" },
  ]]);
  assert(result.ok);
  assertEquals(result.value.blocked, "changes_requested");
  assertEquals(merged(calls), false);
});

Deno.test("a reviewer who later approved is not held", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [[
    ...GRQ,
    CHANGES,
    {
      ...CHANGES,
      state: "APPROVED",
      at: "2026-12-06T03:40:00Z",
      login: "nleck",
    },
    // The fleet reviewer's own later approval clears its request too.
    { ...CHANGES, state: "APPROVED", at: "2026-12-06T03:41:00Z" },
  ]]);
  assert(result.ok);
  assertEquals(result.value.merged, true);
  assert(merged(calls));
});

Deno.test("a change request later dismissed is not held", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [[
    ...GRQ,
    CHANGES,
    { ...CHANGES, state: "DISMISSED", at: "2026-12-06T03:50:00Z" },
  ]]);
  assert(result.ok);
  assertEquals(result.value.merged, true);
  assert(merged(calls));
});

Deno.test("a comment after the change request does not clear it", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [[
    ...GRQ,
    CHANGES,
    { ...CHANGES, state: "COMMENTED", at: "2026-12-06T03:50:00Z" },
  ]]);
  assert(result.ok);
  assertEquals(result.value.blocked, "changes_requested");
  assertEquals(merged(calls), false);
});

Deno.test("non-strict route: a change request holds the merge; an empty list merges", async () => {
  const held: string[][] = [];
  const blocked = await directMergePr(
    REPO,
    PR,
    fakeGh(held, [[CHANGES]]),
    gate,
    { baseEnforcesRequiredChecks: true },
  );
  assert(blocked.ok);
  assertEquals(blocked.value, { merged: false, blocked: "changes_requested" });
  assertEquals(merged(held), false);

  const control: string[][] = [];
  const ok = await directMergePr(
    REPO,
    PR,
    fakeGh(control, [[]]),
    gate,
    { baseEnforcesRequiredChecks: true },
  );
  assert(ok.ok);
  assertEquals(ok.value.merged, true);
  assert(merged(control));
});

Deno.test("reviews unreadable after the gate fail closed", async () => {
  const calls: string[][] = [];
  const result = await run(calls, [GRQ, new Error("HTTP 502: Bad Gateway")]);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(
      result.error.message,
      "could not be re-read after the gate",
    );
    assertStringIncludes(result.error.message, "HTTP 502");
  }
  assertEquals(merged(calls), false);
});

Deno.test("non-strict route: reviews unreadable after the gate fail closed", async () => {
  const calls: string[][] = [];
  const result = await directMergePr(
    REPO,
    PR,
    fakeGh(calls, [new Error("HTTP 502: Bad Gateway")]),
    gate,
    { baseEnforcesRequiredChecks: true },
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(
      result.error.message,
      "could not be re-read after the gate",
    );
    assertStringIncludes(result.error.message, "HTTP 502");
  }
  assertEquals(merged(calls), false);
});

for (
  const [what, output] of [
    ["empty output", ""],
    ["not JSON", "oops"],
    ["null", "null"],
    ["a non-array", "{}"],
    ["a non-object row", "[null]"],
    ["a row with no author", '[{"state":"CHANGES_REQUESTED"}]'],
    ["a row with no state", '[{"author":{"login":"amy"}}]'],
    [
      "a row with an unknown state",
      '[{"author":{"login":"amy"},"state":"OTHER"}]',
    ],
  ] as const
) {
  Deno.test(`non-strict route: a malformed review list (${what}) refuses the merge`, async () => {
    const calls: string[][] = [];
    const result = await directMergePr(
      REPO,
      PR,
      fakeGh(calls, [output]),
      gate,
      { baseEnforcesRequiredChecks: true },
    );
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(
        result.error.message,
        "could not be re-read after the gate",
      );
    }
    assertEquals(merged(calls), false);
  });
}

for (const base of ["milestone/x", "release/1"]) {
  // No options, as commands/pr_maintenance.ts calls it.
  const runOn = (
    calls: string[][],
    reads: Array<RawReview[] | string | Error>,
  ) => directMergePr(REPO, PR, fakeGh(calls, reads, base), gateFor(base));

  Deno.test(`base ${base}: a change request on the head holds the merge`, async () => {
    const calls: string[][] = [];
    const result = await runOn(calls, [[CHANGES]]);
    assert(result.ok);
    assertEquals(result.value, { merged: false, blocked: "changes_requested" });
    assertEquals(merged(calls), false);
  });

  Deno.test(`base ${base} control: an empty review list merges, pinned to the head, with no approval`, async () => {
    const calls: string[][] = [];
    const result = await runOn(calls, [[]]);
    assert(result.ok);
    assertEquals(result.value.merged, true);
    const mergeCall = calls.find((c) => c.join(" ").includes("pr merge"))!;
    assertEquals(mergeCall.slice(-2), ["--match-head-commit", SHA_HEAD]);
  });

  Deno.test(`base ${base} control: a change request the reviewer replaced with an approval merges`, async () => {
    const calls: string[][] = [];
    const result = await runOn(calls, [[
      CHANGES,
      { ...CHANGES, state: "APPROVED", at: "2026-12-06T03:41:00Z" },
    ]]);
    assert(result.ok);
    assertEquals(result.value.merged, true);
    assert(merged(calls));
  });

  Deno.test(`base ${base}: an unreadable review list refuses the merge`, async () => {
    const calls: string[][] = [];
    const result = await runOn(calls, [new Error("HTTP 502: Bad Gateway")]);
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertStringIncludes(
        result.error.message,
        "could not be re-read after the gate",
      );
      assertStringIncludes(result.error.message, "HTTP 502");
    }
    assertEquals(merged(calls), false);
  });
}

Deno.test("outstandingChangeRequests lists sorted logins, fleet included", () => {
  const reviews: PrReview[] = [
    {
      author: "Zed",
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-06T03:00:00Z",
    },
    {
      author: "stsoftware-pr-reviewer",
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-06T03:00:00Z",
    },
    {
      author: "amy",
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-06T03:00:00Z",
    },
    {
      author: "bob",
      state: "CHANGES_REQUESTED",
      submittedAt: "2026-12-06T03:00:00Z",
    },
    { author: "bob", state: "APPROVED", submittedAt: "2026-12-06T04:00:00Z" },
  ];
  assertEquals(outstandingChangeRequests(reviews), [
    "amy",
    "stsoftware-pr-reviewer",
    "zed",
  ]);
});

Deno.test("an undated change request holds, whichever side of a dated approval it is listed", () => {
  const approved: PrReview = {
    author: "amy",
    state: "APPROVED",
    submittedAt: "2026-12-06T04:00:00Z",
    commitOid: SHA_HEAD,
  };
  const undated: PrReview = { author: "amy", state: "CHANGES_REQUESTED" };
  for (const reviews of [[approved, undated], [undated, approved]]) {
    assertEquals(outstandingChangeRequests(reviews), ["amy"]);
    assertEquals(latestApprovedCommits(reviews, FLEET), []);
  }
});

Deno.test("enableAutoMerge defers a changes_requested hold and says why", async () => {
  _resetBaseProtectionMemo();
  const outcome = await enableAutoMerge({
    repo: REPO,
    prNumber: PR,
    baseRefName: BASE,
    fleetAuthors: FLEET,
    ghCommandFn: (args: string[]) => {
      const joined = args.join(" ");
      if (joined.includes("/comments")) return Promise.resolve("[]");
      if (joined.includes("pr view")) return Promise.resolve("{}");
      if (joined.startsWith("api repos/")) return Promise.resolve("");
      return Promise.reject(new Error(`Unexpected gh command: ${joined}`));
    },
    isBaseProtectedFn: () => Promise.resolve(false),
    log: () => {},
    directMergeFn: () =>
      Promise.resolve({
        ok: true,
        value: { merged: false, blocked: "changes_requested" },
      }),
  });
  assertEquals(outcome.result, AutoMergeResult.Deferred);
  assertStringIncludes(outcome.message, "requests changes");
});

Deno.test("blockedReason maps changes_requested", () => {
  assertEquals(blockedReason("changes_requested"), "changes_requested");
});
