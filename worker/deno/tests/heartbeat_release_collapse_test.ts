/**
 * Tests for collapsing repeated release comments into one (Issue #4327,
 * part of #4291).
 *
 * Root cause of #4174's four comments (see the PR description): every
 * claim posts its own CLAIM_LOCK comment and `seedMarkerStateForOwnComment`
 * points the local marker state at it, so each release PATCHed a fresh
 * comment and the released one from the previous attempt (kept with
 * `released: true` by #3751) was never revived. The tests here drive that
 * exact sequence — state seeded to a new comment per claim — through a fake
 * `ghFn` that records every POST / PATCH / DELETE.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  appendAttempt,
  clearHeartbeat,
  formatAttemptBlock,
  MAX_ATTEMPTS,
  mergeAttemptTallies,
  parseAttemptBlock,
  parseHeartbeatMarker,
  parseReleaseAttemptFromBody,
  publishOrRefreshMarker,
  releaseClaim,
  renderHeartbeatBody,
  renderSupersededReleaseBody,
  scanHeartbeatMarkers,
  seedMarkerState,
} from "../lib/heartbeat_storage.ts";
import {
  isHeartbeatOnlyBody,
  sweepHeartbeatComments,
} from "../lib/heartbeat_sweep.ts";
import { readAttemptsFromComments } from "../lib/self_heal_recovery.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";

const HOST_A = "vibe-coder-27384-27d69915-f749-4e3b-9eeb-fda5310a8543";
const HOST_B = "vibe-coder-50110-27d69915-f749-4e3b-9eeb-fda5310a8543";
const TIMEOUT: RunOutcome = {
  kind: "no_pr",
  category: "timeout",
  phase: "execute",
  elapsedSeconds: 58 * 60,
  message: "Claude timed out after 3480s",
};

/** A fake GitHub: comments on one issue, recording every write. */
function fakeIssue(
  initial: {
    id: number;
    body: string;
    author?: string;
    updatedAt?: string;
  }[] = [],
) {
  const comments: {
    id: number;
    body: string;
    author: string;
    updatedAt?: string;
  }[] = initial.map((c) => ({ author: "Vibecoderbot", ...c }));
  const failingPatches = new Set<number>();
  const rec = { posts: 0, patches: [] as number[], deletes: 0, lists: 0 };
  let failListing = false;
  const ghFn = (args: string[]): Promise<string> => {
    if (
      args[0] === "api" && args[1]?.split("?")[0]?.endsWith("/comments") &&
      args.includes("--jq") && !args.includes("-X")
    ) {
      rec.lists++;
      if (failListing) return Promise.reject(new Error("HTTP 502"));
      // As GitHub: 30 comments a page, or per_page, and one page unless asked
      // for all of them, printed as one array per page.
      const size = Number(/per_page=(\d+)/.exec(args[1]!)?.[1] ?? 30);
      const pages: string[] = [];
      for (let at = 0; at === 0 || at < comments.length; at += size) {
        pages.push(JSON.stringify(
          comments.slice(at, at + size).map((c) => ({
            id: c.id,
            body: c.body,
            author: c.author,
            updated_at: c.updatedAt ?? null,
          })),
        ));
        if (!args.includes("--paginate")) break;
      }
      return Promise.resolve(pages.join("\n"));
    }
    if (args[0] === "api" && args.includes("PATCH")) {
      const id = parseInt(args[1]!.split("/").pop()!, 10);
      const body = args[args.indexOf("-f") + 1]!.replace(/^body=/, "");
      // The production `runGh` returns "" on failure.
      if (failingPatches.has(id)) return Promise.resolve("");
      const c = comments.find((x) => x.id === id);
      if (c) c.body = body;
      rec.patches.push(id);
      return Promise.resolve(JSON.stringify(id));
    }
    if (args[0] === "api" && args.includes("POST")) {
      rec.posts++;
      return Promise.resolve(JSON.stringify({ id: 999 }));
    }
    if (args[0] === "api" && args.includes("DELETE")) {
      rec.deletes++;
      return Promise.resolve("");
    }
    return Promise.resolve("");
  };
  return {
    ghFn,
    rec,
    comments,
    setFailListing: (v: boolean) => {
      failListing = v;
    },
    failPatchOf: (id: number) => {
      failingPatches.add(id);
    },
  };
}

/** The claim path's effect: a fresh CLAIM_LOCK+heartbeat comment, state seeded to it. */
async function claim(
  gh: ReturnType<typeof fakeIssue>,
  dir: string,
  machineId: string,
  commentId: number,
  epoch: number,
) {
  gh.comments.push({
    id: commentId,
    author: "Vibecoderbot",
    body: `<!-- CLAIM_LOCK:w-${commentId} --> Claimed by \`w-${commentId}\`\n` +
      renderHeartbeatBody({ machineId, epoch }, () => epoch),
  });
  await seedMarkerState(dir, "stSoftwareAU/VibeCoder", 4174, {
    commentId,
    lastRefresh: epoch,
    claimPrefix: `<!-- CLAIM_LOCK:w-${commentId} -->`,
  });
}

async function release(
  gh: ReturnType<typeof fakeIssue>,
  dir: string,
  machineId: string,
  epoch: number,
  outcome: RunOutcome | undefined = TIMEOUT,
) {
  await clearHeartbeat(
    dir,
    "stSoftwareAU/VibeCoder",
    4174,
    { machineId, ghFn: gh.ghFn, allowedAuthors: ["Vibecoderbot", "stsvcbot"] },
    () => epoch,
    outcome,
  );
}

const T = (h: number, m: number) => h * 3600 + m * 60;

Deno.test("release collapse - #4174 regression: two same-host no-PR releases → one release comment carrying attempts 2, the second claim comment reduced to a pointer; 0 POSTs, 0 DELETEs (Issue #4327)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-" });
  try {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 5311376184, T(3, 18));
    await release(gh, dir, HOST_A, T(3, 26));
    await claim(gh, dir, HOST_A, 5311535541, T(3, 48));
    await release(gh, dir, HOST_A, T(3, 55));

    const first = gh.comments.find((c) => c.id === 5311376184)!;
    const second = gh.comments.find((c) => c.id === 5311535541)!;
    assertStringIncludes(first.body, "**Attempts on this issue:** 2");
    assertStringIncludes(
      first.body,
      "- 03:26 `vibe-coder-27384` — no PR (`timeout`, phase `execute`)",
    );
    assertStringIncludes(
      first.body,
      "- 03:55 `vibe-coder-27384` — no PR (`timeout`, phase `execute`)",
    );
    // The current outcome stays plainly visible above the tally.
    assertStringIncludes(
      first.body,
      "⚠️ **Vibe Coder released this claim with no PR** — host `vibe-coder-27384`, finished 03:55 UTC.",
    );
    assertStringIncludes(
      second.body,
      "collapsed into the release summary above",
    );
    assertEquals(parseHeartbeatMarker(second.body)?.cleared, true);
    assertEquals(
      isHeartbeatOnlyBody(second.body),
      true,
      "pointer is swept later",
    );
    const releaseComments = gh.comments.filter((c) =>
      c.body.includes("**Attempts on this issue:**") ||
      (c.body.includes("released this claim") &&
        !c.body.includes("collapsed into"))
    );
    assertEquals(
      releaseComments.length,
      1,
      "exactly one comment carries the release",
    );
    assertEquals(gh.rec.posts, 0);
    assertEquals(gh.rec.deletes, 0, "collapse never deletes");
    assertEquals(
      gh.rec.patches.length,
      3,
      "release 1: PATCH A; release 2: PATCH A + pointer B",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release collapse - across two hosts: the second host starts from empty local state and reconstructs the tally from the adopted comment body (Issue #4327)", async () => {
  const dirA = await Deno.makeTempDir({ prefix: "collapse-a-" });
  const dirB = await Deno.makeTempDir({ prefix: "collapse-b-" });
  try {
    const gh = fakeIssue();
    await claim(gh, dirA, HOST_A, 100, T(3, 18));
    await release(gh, dirA, HOST_A, T(3, 26));
    await claim(gh, dirA, HOST_A, 200, T(3, 48));
    await release(gh, dirA, HOST_A, T(3, 55));
    // Host B: different work dir, different machine id.
    await claim(gh, dirB, HOST_B, 300, T(4, 46));
    await release(gh, dirB, HOST_B, T(4, 53));
    await claim(gh, dirB, HOST_B, 400, T(5, 20));
    await release(gh, dirB, HOST_B, T(5, 28));

    const canonical = gh.comments.find((c) => c.id === 100)!;
    assertStringIncludes(canonical.body, "**Attempts on this issue:** 4");
    assertStringIncludes(
      canonical.body,
      "- 04:53 `vibe-coder-50110` — no PR (`timeout`, phase `execute`)",
    );
    assertStringIncludes(
      canonical.body,
      "- 05:28 `vibe-coder-50110` — no PR (`timeout`, phase `execute`)",
    );
    assertStringIncludes(
      canonical.body,
      "host `vibe-coder-50110`, finished 05:28 UTC.",
    );
    for (const id of [200, 300, 400]) {
      const c = gh.comments.find((x) => x.id === id)!;
      assertStringIncludes(c.body, "collapsed into the release summary above");
    }
    assertEquals(gh.rec.posts, 0);
    assertEquals(gh.rec.deletes, 0);
  } finally {
    await Deno.remove(dirA, { recursive: true });
    await Deno.remove(dirB, { recursive: true });
  }
});

Deno.test("release collapse - cold host with no local state adopts the existing release comment on the release path (Issue #4327)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-cold-" });
  try {
    const gh = fakeIssue([{
      id: 50,
      body: renderHeartbeatBody({
        machineId: HOST_A,
        epoch: 0,
        released: true,
        outcome: TIMEOUT,
      }, () => T(3, 26)),
    }]);
    // No claim seeded here: state absent, as when the claim seed failed or
    // the work dir did not survive.
    await release(gh, dir, HOST_B, T(4, 53));
    const c = gh.comments.find((x) => x.id === 50)!;
    assertStringIncludes(c.body, "**Attempts on this issue:** 2");
    assertStringIncludes(
      c.body,
      "- 03:26 `vibe-coder-27384` — no PR (`timeout`, phase `execute`)",
    );
    assertStringIncludes(
      c.body,
      "- 04:53 `vibe-coder-50110` — no PR (`timeout`, phase `execute`)",
    );
    assertEquals(gh.rec.posts, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release collapse - the attempt list is capped with older entries collapsed into '+N earlier'; render→parse→render round-trips (Issue #4327)", () => {
  let tally = null as ReturnType<typeof appendAttempt> | null;
  for (let i = 0; i < MAX_ATTEMPTS + 3; i++) {
    tally = appendAttempt(tally, {
      epoch: T(1, i),
      host: "h",
      text: `no PR (\`timeout\`, phase \`execute\`)`,
    });
  }
  const block = formatAttemptBlock(tally!);
  assertStringIncludes(
    block,
    `**Attempts on this issue:** ${MAX_ATTEMPTS + 3}`,
  );
  assertStringIncludes(block, "- +3 earlier");
  assertEquals(
    block.split("\n").filter((l) => /^- \d{2}:\d{2} /.test(l)).length,
    MAX_ATTEMPTS,
  );
  const parsed = parseAttemptBlock(
    `prefix\n${block}\n\n**Progress**\n- 01:00 x`,
  );
  assertEquals(parsed?.total, MAX_ATTEMPTS + 3);
  assertEquals(parsed?.attempts.length, MAX_ATTEMPTS);
  assertEquals(
    formatAttemptBlock(parsed!),
    block,
    "render → parse → render is stable",
  );
  // A single attempt renders nothing (today's text unchanged).
  assertEquals(
    formatAttemptBlock({
      total: 1,
      attempts: [{ epoch: 0, host: "h", text: "released" }],
    }),
    "",
  );
  assertEquals(parseAttemptBlock("no block here"), null);
});

Deno.test("release collapse - parseReleaseAttemptFromBody reconstructs the first (block-less) release: pr / no_pr / no_pr_expected / bare (Issue #4327)", () => {
  const at = () => T(3, 26);
  const pr = renderHeartbeatBody({
    machineId: HOST_A,
    epoch: 0,
    released: true,
    outcome: { kind: "pr", prUrl: "u", prNumber: 12 },
  }, at);
  assertEquals(parseReleaseAttemptFromBody(pr), {
    epoch: T(3, 26),
    host: "vibe-coder-27384",
    text: "raised #12",
  });
  const nopr = renderHeartbeatBody({
    machineId: HOST_A,
    epoch: 0,
    released: true,
    outcome: TIMEOUT,
  }, at);
  assertEquals(
    parseReleaseAttemptFromBody(nopr)?.text,
    "no PR (`timeout`, phase `execute`)",
  );
  const expected = renderHeartbeatBody({
    machineId: HOST_A,
    epoch: 0,
    released: true,
    outcome: {
      kind: "no_pr_expected",
      phase: "planning",
      summary: "round posted",
    },
  }, at);
  assertEquals(parseReleaseAttemptFromBody(expected)?.text, "no PR expected");
  const bare = renderHeartbeatBody({
    machineId: HOST_A,
    epoch: 0,
    released: true,
  }, at);
  assertEquals(parseReleaseAttemptFromBody(bare)?.text, "released");
  assertEquals(
    parseReleaseAttemptFromBody(
      renderHeartbeatBody({ machineId: HOST_A, epoch: 5 }),
    ),
    null,
  );
});

Deno.test("release collapse - a body carrying an attempt block still parses cleared and is heartbeat-only for the sweep; a PR release stays visible above the tally (Issue #4327)", () => {
  const body = renderHeartbeatBody({
    machineId: HOST_A,
    epoch: 0,
    released: true,
    outcome: {
      kind: "pr",
      prUrl: "https://github.com/o/r/pull/9",
      prNumber: 9,
    },
    attempts: {
      total: 13,
      attempts: [
        {
          epoch: T(3, 26),
          host: "vibe-coder-27384",
          text: "no PR (`timeout`, phase `execute`)",
        },
        { epoch: T(5, 28), host: "vibe-coder-50110", text: "raised #9" },
      ],
    },
    milestones: [{ epoch: T(5, 0), text: "phase execute started" }],
  }, () => T(5, 28));
  assertEquals(parseHeartbeatMarker(body)?.cleared, true);
  assertEquals(isHeartbeatOnlyBody(body), true, body);
  assertEquals(isHeartbeatOnlyBody(body + "\n\nkeep this open please"), false);
  assert(
    body.indexOf("Raised #9") < body.indexOf("**Attempts on this issue:** 13"),
  );
  assertStringIncludes(body, "- +11 earlier");
  assert(
    body.indexOf("**Attempts on this issue:**") < body.indexOf("**Progress**"),
  );
});

Deno.test("release collapse - listing failure or no fleet comment degrades to today's behaviour and never throws (Issue #4327)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-fail-" });
  try {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 700, T(3, 18));
    gh.setFailListing(true);
    await release(gh, dir, HOST_A, T(3, 26));
    const own = gh.comments.find((c) => c.id === 700)!;
    assertStringIncludes(
      own.body,
      "⚠️ **Vibe Coder released this claim with no PR** — host `vibe-coder-27384`, finished 03:26 UTC.",
    );
    assert(!own.body.includes("**Attempts on this issue:**"));
    assertEquals(gh.rec.patches, [700]);
    // No local state AND listing fails: nothing to PATCH, nothing thrown.
    const cold = await Deno.makeTempDir({ prefix: "collapse-cold-fail-" });
    try {
      const gh2 = fakeIssue();
      gh2.setFailListing(true);
      const result = await releaseClaim(cold, "stSoftwareAU/VibeCoder", 4174, {
        githubUser: "vibe-bot",
        ghFn: gh2.ghFn,
        markerOptions: { machineId: HOST_B, ghFn: gh2.ghFn },
        outcome: TIMEOUT,
      });
      assert(result.ok);
      assertEquals(gh2.rec.patches.length, 0);
      assertEquals(gh2.rec.posts, 0);
    } finally {
      await Deno.remove(cold, { recursive: true });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// The newest release comment says why (Issue #2388)
// ---------------------------------------------------------------------------

Deno.test("renderSupersededReleaseBody - the pointer repeats this release's reason, not just 'above' (Issue #2388)", () => {
  const reason = "⚠️ **Vibe Coder released this claim with no PR** — " +
    "deferred: milestone behind default branch (155 commits) — the merge " +
    "gate refused the resolution";
  const body = renderSupersededReleaseBody(HOST_A, reason);

  // The reason a reader landing on the newest comment actually needs.
  assertStringIncludes(body, "the merge gate refused the resolution");
  // Still the heartbeat layer's own text, so the sweep still owns it.
  assertStringIncludes(body, "collapsed into the release summary above");
  assertEquals(parseHeartbeatMarker(body)?.cleared, true);
  assertEquals(isHeartbeatOnlyBody(body), true);

  // No reason to report: exactly the old single line, with nothing dangling.
  const bare = renderSupersededReleaseBody(HOST_A);
  assertStringIncludes(
    bare,
    "✅ **Vibe Coder released this claim** — full history collapsed into " +
      "the release summary above.",
  );
});

Deno.test("clearHeartbeat - the superseded comment carries the deferral reason of this very release (Issue #2388)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "issue-2388-release-" });
  try {
    const deferred: RunOutcome = {
      kind: "no_pr_expected",
      phase: "setup",
      summary: "deferred: milestone behind default branch (155 commits) — " +
        "the merge gate refused the resolution",
    };
    const gh = fakeIssue();
    // Two claims on one host: the first release is the canonical comment, and
    // the second claim's own comment is reduced to the pointer.
    await claim(gh, dir, HOST_A, 100, T(3, 0));
    await release(gh, dir, HOST_A, T(3, 26), deferred);
    await claim(gh, dir, HOST_A, 200, T(3, 40));
    await release(gh, dir, HOST_A, T(3, 55), deferred);

    const pointer = gh.comments.find((c) => c.id === 200)!;
    assertStringIncludes(pointer.body, "the merge gate refused the resolution");
    assertStringIncludes(
      pointer.body,
      "collapsed into the release summary above",
    );
    assertEquals(parseHeartbeatMarker(pointer.body)?.cleared, true);
    assertEquals(isHeartbeatOnlyBody(pointer.body), true);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Tallies on other fleet comments are merged (Issue #5734)
// ---------------------------------------------------------------------------

const HOST_DISK_TEXT = "no PR (`host-disk`, phase `execute`)";
const TIMEOUT_TEXT = "no PR (`timeout`, phase `execute`)";
const POINTER_TEXT = "collapsed into the release summary above";
const MIDNIGHT = Date.parse("2026-11-25T00:00:00Z") / 1000;

/** A released comment carrying a tally of `[epoch, host, text]` attempts. */
function tallyBody(
  machineId: string,
  finished: number,
  attempts: [number, string, string][],
): string {
  return renderHeartbeatBody({
    machineId,
    epoch: 0,
    released: true,
    outcome: TIMEOUT,
    attempts: {
      total: attempts.length,
      attempts: attempts.map(([epoch, host, text]) => ({ epoch, host, text })),
    },
  }, () => finished);
}

/** The listed tally lines of a body, as `HH:MM host text`. */
function attemptLines(body: string): string[] {
  return [...body.matchAll(/^- (\d{2}:\d{2}|--:--) `([^`]*)` — (.*)$/gm)].map(
    (m) => `${m[1]} ${m[2]} ${m[3]}`,
  );
}

function bodyOf(gh: ReturnType<typeof fakeIssue>, id: number): string {
  return gh.comments.find((c) => c.id === id)!.body;
}

/** Canonical 100 without a tally, comment 200 with one. */
function divergedThread() {
  return fakeIssue([
    { id: 100, body: renderSupersededReleaseBody(HOST_A) },
    {
      id: 200,
      body: tallyBody(HOST_A, T(9, 31), [
        [T(8, 20), "vibe-coder-27384", HOST_DISK_TEXT],
        [T(9, 31), "vibe-coder-27384", TIMEOUT_TEXT],
      ]),
    },
  ]);
}

const MERGED_LINES = [
  `08:20 vibe-coder-27384 ${HOST_DISK_TEXT}`,
  `09:31 vibe-coder-27384 ${TIMEOUT_TEXT}`,
  `12:42 vibe-coder-50110 ${TIMEOUT_TEXT}`,
];

/** Host B claims comment 300 on the thread and releases it at 12:42. */
async function claimAndReleaseB(
  gh: ReturnType<typeof fakeIssue>,
  dir: string,
) {
  await claim(gh, dir, HOST_B, 300, T(12, 0));
  await release(gh, dir, HOST_B, T(12, 42));
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "collapse-5734-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("release collapse - a tally on a later comment is merged into a canonical one without a tally (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = divergedThread();
    await claimAndReleaseB(gh, dir);

    const canonical = bodyOf(gh, 100);
    assertEquals(parseAttemptBlock(canonical)?.total, 3);
    assertEquals(attemptLines(canonical), MERGED_LINES);
    assert(!canonical.includes("--:--"), canonical);

    const reduced = bodyOf(gh, 200);
    assertStringIncludes(reduced, POINTER_TEXT);
    assertEquals(parseHeartbeatMarker(reduced)?.cleared, true);
    assertEquals(isHeartbeatOnlyBody(reduced), true);
    assertStringIncludes(reduced, TIMEOUT_TEXT);
    assertEquals(parseAttemptBlock(reduced), null);

    const bodies = gh.comments.map((c) => c.body);
    assertEquals(bodies.filter((b) => parseAttemptBlock(b)).length, 1);
    assertEquals(
      readAttemptsFromComments(bodies).map((a) => a.text),
      [HOST_DISK_TEXT, TIMEOUT_TEXT, TIMEOUT_TEXT],
    );
  }));

Deno.test("release collapse - an already-diverged thread (two tallies, as on #5371) is merged in clock order (Issue #5734)", () =>
  withDir(async (dir) => {
    const id = (host: string) => `${host}-27d69915-f749-4e3b-9eeb-fda5310a8543`;
    const gh = fakeIssue([
      {
        id: 7123226769,
        updatedAt: "2026-11-24T14:53:43Z",
        body: tallyBody(id("vibe-coder-57801"), T(14, 53), [
          [0, "vibe-coder-70601", "released"],
          [T(12, 42), "vibe-coder-80024", HOST_DISK_TEXT],
          [
            T(14, 53),
            "vibe-coder-57801",
            "no PR (`unknown`, phase `completion`)",
          ],
        ]),
      },
      {
        id: 7125802634,
        updatedAt: "2026-11-24T09:39:53Z",
        body: tallyBody(id("vibe-coder-70601"), T(9, 31), [
          [0, "vibe-coder-70601", "released"],
          [T(9, 31), "vibe-coder-70601", TIMEOUT_TEXT],
        ]),
      },
    ]);
    const now = Date.parse("2026-11-24T16:05:10Z") / 1000;
    await claim(gh, dir, HOST_B, 7140000000, now - 600);
    await release(gh, dir, HOST_B, now);

    const canonical = bodyOf(gh, 7123226769);
    assertEquals(parseAttemptBlock(canonical)?.total, 5);
    assertEquals(attemptLines(canonical), [
      "--:-- vibe-coder-70601 released",
      `09:31 vibe-coder-70601 ${TIMEOUT_TEXT}`,
      `12:42 vibe-coder-80024 ${HOST_DISK_TEXT}`,
      "14:53 vibe-coder-57801 no PR (`unknown`, phase `completion`)",
      `16:05 vibe-coder-50110 ${TIMEOUT_TEXT}`,
    ]);
    for (const other of [7125802634, 7140000000]) {
      assertStringIncludes(bodyOf(gh, other), POINTER_TEXT);
      assertEquals(parseAttemptBlock(bodyOf(gh, other)), null);
    }
  }));

Deno.test("release collapse - tallies spanning midnight merge in time order (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = fakeIssue([
      {
        id: 100,
        updatedAt: "2026-11-25T00:10:30Z",
        body: tallyBody(HOST_A, T(0, 10), [
          [T(22, 0), "h", "a"],
          [T(0, 10), "h", "b"],
        ]),
      },
      {
        id: 200,
        updatedAt: "2026-11-24T23:50:20Z",
        body: tallyBody(HOST_A, T(23, 50), [
          [T(21, 0), "h", "c"],
          [T(23, 50), "h", "d"],
        ]),
      },
    ]);
    const now = Date.parse("2026-11-25T01:00:00Z") / 1000;
    await claim(gh, dir, HOST_B, 300, now - 600);
    await release(gh, dir, HOST_B, now);

    assertEquals(attemptLines(bodyOf(gh, 100)), [
      "21:00 h c",
      "22:00 h a",
      "23:50 h d",
      "00:10 h b",
      `01:00 vibe-coder-50110 ${TIMEOUT_TEXT}`,
    ]);
  }));

Deno.test("release collapse - a failed canonical PATCH leaves the other tally in place (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = divergedThread();
    const before = bodyOf(gh, 200);
    gh.failPatchOf(100);
    await claimAndReleaseB(gh, dir);

    assertEquals(bodyOf(gh, 200), before);
    assertEquals(parseHeartbeatMarker(bodyOf(gh, 300))?.cleared, true);
  }));

Deno.test("release collapse - a block-less release on another comment is counted and left as it is (Issue #5734)", () =>
  withDir(async (dir) => {
    const single = (finished: number) =>
      renderHeartbeatBody({
        machineId: HOST_A,
        epoch: 0,
        released: true,
        outcome: TIMEOUT,
      }, () => finished);
    const gh = fakeIssue([
      { id: 100, body: single(T(8, 20)) },
      { id: 200, body: single(T(9, 31)) },
    ]);
    const before = bodyOf(gh, 200);
    await claimAndReleaseB(gh, dir);

    assertEquals(attemptLines(bodyOf(gh, 100)), [
      `08:20 vibe-coder-27384 ${TIMEOUT_TEXT}`,
      `09:31 vibe-coder-27384 ${TIMEOUT_TEXT}`,
      `12:42 vibe-coder-50110 ${TIMEOUT_TEXT}`,
    ]);
    assertEquals(bodyOf(gh, 200), before);
  }));

Deno.test("release collapse - a second clear of one release stays on the canonical comment (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 100, T(3, 18));
    await release(gh, dir, HOST_A, T(3, 26));
    await claim(gh, dir, HOST_A, 200, T(3, 48));
    await release(gh, dir, HOST_A, T(3, 55));
    await release(gh, dir, HOST_A, T(3, 55), {
      kind: "pr",
      prUrl: "u",
      prNumber: 12,
    });

    const canonical = bodyOf(gh, 100);
    assertEquals(parseAttemptBlock(canonical)?.total, 2);
    assertEquals(attemptLines(canonical), [
      `03:26 vibe-coder-27384 ${TIMEOUT_TEXT}`,
      "03:55 vibe-coder-27384 raised #12",
    ]);
    assertStringIncludes(bodyOf(gh, 200), POINTER_TEXT);
    assertEquals(parseAttemptBlock(bodyOf(gh, 200)), null);
  }));

Deno.test("release collapse - a cold host releasing a live claim invents no earlier attempt (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = fakeIssue([{
      id: 100,
      body: renderHeartbeatBody(
        { machineId: HOST_A, epoch: T(3, 0) },
        () => T(3, 0),
      ),
    }]);
    await release(gh, dir, HOST_B, T(3, 26));

    assertEquals(parseHeartbeatMarker(bodyOf(gh, 100))?.cleared, true);
    assert(!bodyOf(gh, 100).includes("Attempts on this issue"));
  }));

Deno.test("release collapse - strangers' and live comments are neither read into the tally nor changed (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = divergedThread();
    gh.comments.push(
      {
        id: 150,
        author: "stranger",
        body: tallyBody(
          HOST_A,
          T(7, 0),
          Array.from({ length: 9 }, (_, i) => [T(7, i), "h", "forged"]),
        ),
      },
      {
        id: 250,
        author: "stsvcbot",
        body: renderHeartbeatBody(
          { machineId: HOST_A, epoch: T(10, 0) },
          () => T(10, 0),
        ),
      },
    );
    const stranger = bodyOf(gh, 150);
    const live = bodyOf(gh, 250);
    await claimAndReleaseB(gh, dir);

    assertEquals(bodyOf(gh, 150), stranger);
    assertEquals(bodyOf(gh, 250), live);
    assert(!bodyOf(gh, 100).includes("forged"));
    assertEquals(parseAttemptBlock(bodyOf(gh, 100))?.total, 3);
  }));

Deno.test("release collapse - without an author allow-list other comments are not reduced (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = divergedThread();
    const before = bodyOf(gh, 200);
    await claim(gh, dir, HOST_B, 300, T(12, 0));
    await clearHeartbeat(
      dir,
      "stSoftwareAU/VibeCoder",
      4174,
      { machineId: HOST_B, ghFn: gh.ghFn },
      () => T(12, 42),
      TIMEOUT,
    );

    assertEquals(parseAttemptBlock(bodyOf(gh, 100))?.total, 3);
    assertEquals(bodyOf(gh, 200), before);
  }));

for (const failing of [true, false]) {
  Deno.test(
    `release collapse - own released comment holding the tally, canonical PATCH ${
      failing ? "failing keeps it" : "succeeding moves it"
    } (Issue #5734)`,
    () =>
      withDir(async (dir) => {
        const gh = fakeIssue();
        await claim(gh, dir, HOST_A, 200, T(2, 50));
        await release(gh, dir, HOST_A, T(3, 0));
        await claim(gh, dir, HOST_A, 250, T(3, 10));
        await release(gh, dir, HOST_A, T(3, 20));
        assertEquals(parseAttemptBlock(bodyOf(gh, 200))?.total, 2);
        gh.comments.unshift({
          id: 100,
          author: "Vibecoderbot",
          body: renderSupersededReleaseBody(HOST_B),
        });
        if (failing) gh.failPatchOf(100);
        await release(gh, dir, HOST_A, T(3, 40), {
          kind: "pr",
          prUrl: "u",
          prNumber: 12,
        });

        if (failing) {
          assertEquals(parseAttemptBlock(bodyOf(gh, 200))?.total, 2);
        } else {
          assertEquals(attemptLines(bodyOf(gh, 100)), [
            `03:00 vibe-coder-27384 ${TIMEOUT_TEXT}`,
            `03:20 vibe-coder-27384 ${TIMEOUT_TEXT}`,
            "03:40 vibe-coder-27384 raised #12",
          ]);
          assertStringIncludes(bodyOf(gh, 200), POINTER_TEXT);
          assertEquals(parseAttemptBlock(bodyOf(gh, 200)), null);
        }
      }),
  );
}

Deno.test("mergeAttemptTallies - no sources → null (Issue #5734)", () => {
  assertEquals(mergeAttemptTallies([]), null);
});

Deno.test("mergeAttemptTallies - a tally whose lines could not be read keeps its total (Issue #5734)", () => {
  const tally = parseAttemptBlock(
    "**Attempts on this issue:** 4\n- unreadable",
  )!;
  assertEquals(mergeAttemptTallies([{ tally, asOf: T(1, 0) }]), {
    total: 4,
    attempts: [],
  });
});

/** Attempts 1..n on host `h`, at 01:01, 01:02, ... */
const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    epoch: T(1, from + i),
    host: "h",
    text: `attempt ${from + i}`,
  }));

Deno.test("mergeAttemptTallies - a stale tally's evicted attempts are not counted twice (Issue #5734)", () => {
  const merged = mergeAttemptTallies([
    { tally: { total: 13, attempts: numbered(4, 13) }, asOf: T(1, 13) },
    { tally: { total: 5, attempts: numbered(1, 5) }, asOf: T(1, 5) },
  ]);
  assertEquals(merged, { total: 13, attempts: numbered(4, 13) });
  assertEquals(merged?.attempts.length, MAX_ATTEMPTS);
});

Deno.test("mergeAttemptTallies - disjoint tallies add up (Issue #5734)", () => {
  const merged = mergeAttemptTallies([
    { tally: { total: 2, attempts: numbered(3, 4) }, asOf: T(1, 4) },
    { tally: { total: 2, attempts: numbered(1, 2) }, asOf: T(1, 2) },
  ]);
  assertEquals(merged, { total: 4, attempts: numbered(1, 4) });
});

Deno.test("mergeAttemptTallies - one attempt keeps the informative text in either source order (Issue #5734)", () => {
  const source = (text: string) => ({
    tally: { total: 1, attempts: [{ epoch: T(9, 31), host: "h", text }] },
    asOf: T(9, 31),
  });
  const bare = source("released");
  const informative = source(TIMEOUT_TEXT);
  for (const sources of [[bare, informative], [informative, bare]]) {
    const merged = mergeAttemptTallies(sources);
    assertEquals(merged?.total, 1);
    assertEquals(merged?.attempts.map((a) => a.text), [TIMEOUT_TEXT]);
  }
});

Deno.test("release collapse - a parsed 00:00 attempt renders as 00:00, and --:-- stays unknown (Issue #5734)", () => {
  const block = formatAttemptBlock({
    total: 3,
    attempts: [
      { epoch: 0, host: "h", text: "released" },
      { epoch: MIDNIGHT, host: "h", text: "a" },
      { epoch: MIDNIGHT + 60, host: "h", text: "b" },
    ],
  });
  const parsed = parseAttemptBlock(block)!;
  assertEquals(formatAttemptBlock(parsed), block);
  assertEquals(attemptLines(block), [
    "--:-- h released",
    "00:00 h a",
    "00:01 h b",
  ]);
  assertEquals(parsed.attempts[0]!.epoch, 0);
});

Deno.test("mergeAttemptTallies - a 00:00 attempt matches its rendered-and-parsed copy (Issue #5734)", () => {
  const tally = {
    total: 2,
    attempts: [
      { epoch: MIDNIGHT - 3600, host: "h", text: "a" },
      { epoch: MIDNIGHT + 5, host: "h", text: "b" },
    ],
  };
  const full = { tally, asOf: MIDNIGHT + 5 };
  const copy = {
    tally: parseAttemptBlock(formatAttemptBlock(tally))!,
    asOf: MIDNIGHT + 5,
  };
  for (const sources of [[full, copy], [copy, full]]) {
    const merged = mergeAttemptTallies(sources)!;
    assertEquals(merged.total, 2);
    assertEquals(attemptLines(formatAttemptBlock(merged)), [
      "23:00 h a",
      "00:00 h b",
    ]);
  }
});

Deno.test("release collapse - a 00:00 release cleared twice is one attempt (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 100, MIDNIGHT - 7200);
    await release(gh, dir, HOST_A, MIDNIGHT - 3600);
    await claim(gh, dir, HOST_A, 200, MIDNIGHT - 1800);
    await release(gh, dir, HOST_A, MIDNIGHT + 5);
    await release(gh, dir, HOST_A, MIDNIGHT + 20, {
      kind: "pr",
      prUrl: "u",
      prNumber: 12,
    });

    assertEquals(parseAttemptBlock(bodyOf(gh, 100))?.total, 2);
    assertEquals(attemptLines(bodyOf(gh, 100)), [
      `23:00 vibe-coder-27384 ${TIMEOUT_TEXT}`,
      "00:00 vibe-coder-27384 raised #12",
    ]);
  }));

Deno.test("release collapse - a block-less 00:00 release keeps its time when merged (Issue #5734)", () =>
  withDir(async (dir) => {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 100, MIDNIGHT - 1800);
    await release(gh, dir, HOST_A, MIDNIGHT + 5);
    await claim(gh, dir, HOST_B, 200, MIDNIGHT + 600);
    await release(gh, dir, HOST_B, MIDNIGHT + 1200);

    assertEquals(parseAttemptBlock(bodyOf(gh, 100))?.total, 2);
    assertEquals(attemptLines(bodyOf(gh, 100)), [
      `00:00 vibe-coder-27384 ${TIMEOUT_TEXT}`,
      `00:20 vibe-coder-50110 ${TIMEOUT_TEXT}`,
    ]);
  }));

// ---------------------------------------------------------------------------
// Long threads (Issue #6125) and tallies across a revive (Issue #6126)
// ---------------------------------------------------------------------------

const REPO = "stSoftwareAU/VibeCoder";
const FLEET = ["Vibecoderbot", "stsvcbot"];

/** Ordinary comments that push whatever follows them past the first page. */
function chatter(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    body: `comment ${i + 1}`,
    author: "someone",
  }));
}

/** A released comment carrying a tally of three attempts. */
function releasedWithThree(machineId: string, id: number) {
  return {
    id,
    body: renderHeartbeatBody({
      machineId,
      epoch: 0,
      released: true,
      attempts: {
        total: 3,
        attempts: [T(1, 0), T(2, 0), T(3, 0)].map((epoch) => ({
          epoch,
          host: "vibe-coder-27384",
          text: "released",
        })),
      },
    }, () => T(3, 0)),
  };
}

/** Beat without a claim comment of our own, as a keep-alive does. */
async function beat(
  gh: ReturnType<typeof fakeIssue>,
  dir: string,
  machineId: string,
  epoch: number,
) {
  const result = await publishOrRefreshMarker(
    dir,
    REPO,
    4174,
    { machineId, ghFn: gh.ghFn, allowedAuthors: FLEET },
    () => epoch,
  );
  assert(result.ok, "the beat must publish");
}

Deno.test("release collapse - a tally past the first page of comments is extended (Issue #6125)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-pages-" });
  try {
    const gh = fakeIssue([...chatter(130), releasedWithThree(HOST_A, 131)]);
    await claim(gh, dir, HOST_B, 200, T(4, 0));
    await release(gh, dir, HOST_B, T(4, 30));

    const canonical = gh.comments.find((c) => c.id === 131)!;
    assertStringIncludes(canonical.body, "**Attempts on this issue:** 4");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("heartbeat markers - the scan and the sweep see a marker past the first page (Issue #6125)", async () => {
  const gh = fakeIssue([...chatter(130), releasedWithThree(HOST_A, 131)]);

  const markers = await scanHeartbeatMarkers(REPO, 4174, gh.ghFn, FLEET);
  assertEquals(markers.map((m) => m.machineId), [HOST_A]);

  const swept = await sweepHeartbeatComments(REPO, 4174, gh.ghFn, {
    allowedAuthors: FLEET,
    dryRun: true,
  });
  assertEquals(swept.scanned, 1);
});

Deno.test("release collapse - reviving this host's released comment keeps its tally (Issue #6126)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-revive-" });
  try {
    const gh = fakeIssue();
    await claim(gh, dir, HOST_A, 100, T(3, 0));
    await release(gh, dir, HOST_A, T(3, 10));
    await claim(gh, dir, HOST_A, 200, T(3, 20));
    await release(gh, dir, HOST_A, T(3, 30));

    await beat(gh, dir, HOST_A, T(4, 0));
    const canonical = gh.comments.find((c) => c.id === 100)!;
    assertEquals(parseHeartbeatMarker(canonical.body)?.cleared, false);
    // A second beat past the refresh window must not lose it either.
    await beat(gh, dir, HOST_A, T(4, 30));
    await release(gh, dir, HOST_A, T(5, 0));

    assertStringIncludes(canonical.body, "**Attempts on this issue:** 3");
    assertStringIncludes(canonical.body, "- 03:10 `vibe-coder-27384`");
    assertEquals(gh.rec.posts, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release collapse - adopting a released comment on a host with no state keeps its tally (Issue #6126)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-adopt-" });
  try {
    const gh = fakeIssue([releasedWithThree(HOST_A, 50)]);
    await beat(gh, dir, HOST_B, T(4, 0));
    const adopted = gh.comments.find((c) => c.id === 50)!;
    assertEquals(parseHeartbeatMarker(adopted.body)?.machineId, HOST_B);
    await release(gh, dir, HOST_B, T(4, 30));

    assertStringIncludes(adopted.body, "**Attempts on this issue:** 4");
    assertStringIncludes(adopted.body, "- 04:30 `vibe-coder-50110`");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release collapse - adopting a first release without a tally counts it as one attempt (Issue #6126)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "collapse-adopt-one-" });
  try {
    const gh = fakeIssue([{
      id: 50,
      body: renderHeartbeatBody(
        { machineId: HOST_A, epoch: 0, released: true, outcome: TIMEOUT },
        () => T(3, 0),
      ),
    }]);
    await beat(gh, dir, HOST_B, T(4, 0));
    await release(gh, dir, HOST_B, T(4, 30));

    const adopted = gh.comments.find((c) => c.id === 50)!;
    assertStringIncludes(adopted.body, "**Attempts on this issue:** 2");
    assertStringIncludes(adopted.body, "- 03:00 `vibe-coder-27384`");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
