/**
 * Early review while CI runs (Issue #6280).
 *
 * The gate reports a PR whose checks are still running (none red) once per
 * head, marked `ciPending`, so the reviewer reads it while CI runs. post.ts
 * then waits for CI at that same head: it posts only on green, and throws the
 * review away when CI goes red or the head moves.
 */
import { assertEquals } from "@std/assert";
import {
  type CheckSuiteNode,
  pass,
  type SearchPr,
  skipReason,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { waitForCi } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";

const GA = "github-actions";

const suite = (
  status: string,
  conclusion: string | null,
): CheckSuiteNode => ({
  app: { slug: GA },
  status,
  conclusion,
  checkRuns: { totalCount: 1 },
});

const commit = (rollup: string | null, suites: CheckSuiteNode[]) => ({
  statusCheckRollup: rollup === null ? null : { state: rollup },
  checkSuites: { nodes: suites },
});

const searchPr = (
  rollup: string | null,
  suites: CheckSuiteNode[],
  headRefOid = "head1",
): SearchPr => ({
  number: 6280,
  title: "t",
  url: "https://github.com/o/r/pull/6280",
  isDraft: false,
  mergeable: "MERGEABLE",
  headRefOid,
  baseRefName: "main",
  repository: { nameWithOwner: "o/r", defaultBranchRef: { name: "main" } },
  author: { login: "stservice" },
  commits: { nodes: [{ commit: commit(rollup, suites) }] },
  reviews: { nodes: [] },
});

const running = () => searchPr("PENDING", [suite("IN_PROGRESS", null)]);

const noop = () => Promise.resolve(false);

Deno.test("skipReason (#6280): running checks are let through only for an early review", async () => {
  assertEquals(await skipReason(running(), "nleck"), "waiting-ci");
  assertEquals(
    await skipReason(running(), "nleck", noop, () => false, () => null, {
      earlyReview: true,
    }),
    null,
  );
  // No check reported yet is still running CI, not green.
  assertEquals(
    await skipReason(
      searchPr(null, []),
      "nleck",
      noop,
      () => false,
      () => null,
      { earlyReview: true },
    ),
    null,
  );
});

Deno.test("skipReason (#6280): red CI is never reviewed early, even while other checks run", async () => {
  const redWhileRunning = searchPr("FAILURE", [suite("IN_PROGRESS", null)]);
  assertEquals(
    await skipReason(redWhileRunning, "nleck", noop, () => false, () => null, {
      earlyReview: true,
    }),
    "ci-failed",
  );
  const startupFailure = searchPr("PENDING", [{
    app: { slug: GA },
    status: "COMPLETED",
    conclusion: "STARTUP_FAILURE",
    checkRuns: { totalCount: 0 },
  }]);
  assertEquals(
    await skipReason(startupFailure, "nleck", noop, () => false, () => null, {
      earlyReview: true,
    }),
    "ci-failed",
  );
});

// A gh stand-in for one gate pass over the given PR.
function gateGh(pr: SearchPr) {
  return (args: string[]): Promise<string> => {
    if (args[1]?.endsWith("/comments") || args[1]?.endsWith("/files")) {
      return Promise.resolve("[]");
    }
    if (args[1]?.includes("/contents/")) {
      return Promise.reject(new Error("HTTP 404: Not Found"));
    }
    if (args.includes("Accept: application/vnd.github.diff")) {
      return Promise.resolve("");
    }
    return Promise.resolve(JSON.stringify({
      data: {
        search: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [pr],
        },
      },
    }));
  };
}

Deno.test("pass (#6280): a running PR is reported early once per head, then waits for green", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const run = (pr: SearchPr, earlyReview = true) =>
      pass(new Set(["o/r"]), new Set(["stservice"]), "nleck", {
        dir,
        gh: gateGh(pr),
        earlyReview,
      });

    const first = await run(running());
    assertEquals(first.ready.map((r) => [r.number, r.ciPending]), [[
      6280,
      true,
    ]]);

    // The same head again, its review not posted: no second early review.
    const second = await run(running());
    assertEquals(second.ready, []);
    assertEquals(second.skipped, { "waiting-ci": 1 });

    // Once CI is green at that head it is reviewed as before, without the flag.
    const green = await run(
      searchPr("SUCCESS", [suite("COMPLETED", "SUCCESS")]),
    );
    assertEquals(green.ready.map((r) => [r.number, r.ciPending]), [[
      6280,
      undefined,
    ]]);

    // A new head gets its own early review.
    const pushed = await run(
      searchPr("PENDING", [suite("QUEUED", null)], "head2"),
    );
    assertEquals(pushed.ready.map((r) => r.headSha), ["head2"]);
    assertEquals(pushed.ready[0]?.ciPending, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pass (#6280): without early review a running PR waits, as before", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const result = await pass(
      new Set(["o/r"]),
      new Set(["stservice"]),
      "nleck",
      {
        dir,
        gh: gateGh(running()),
      },
    );
    assertEquals(result.ready, []);
    assertEquals(result.skipped, { "waiting-ci": 1 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// A live PR that answers each poll with the next state in `states`, holding
// the last one, on a fake clock that each sleep advances.
function livePr(
  states: {
    head: string;
    state?: string;
    rollup: string | null;
    suites: CheckSuiteNode[];
  }[],
) {
  let clock = 0;
  let polls = 0;
  const gh = (args: string[]): Promise<string> => {
    if (args[0] !== "api" || args[1] !== "graphql") {
      return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
    }
    const s = states[Math.min(polls++, states.length - 1)]!;
    return Promise.resolve(JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 6280,
            state: s.state ?? "OPEN",
            headRefOid: s.head,
            commits: { nodes: [{ commit: commit(s.rollup, s.suites) }] },
          },
        },
      },
    }));
  };
  return {
    gh,
    polls: () => polls,
    opts: {
      waitSeconds: 300,
      pollSeconds: 30,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
    },
  };
}

const reviewed = { repo: "o/r", number: 6280, headSha: "head1" };
const pending = {
  head: "head1",
  rollup: "PENDING",
  suites: [suite("IN_PROGRESS", null)],
};

Deno.test("waitForCi (#6280): posts once CI goes green at the reviewed head", async () => {
  const live = livePr([
    pending,
    pending,
    {
      head: "head1",
      rollup: "SUCCESS",
      suites: [suite("COMPLETED", "SUCCESS")],
    },
  ]);
  const result = await waitForCi(reviewed, live.gh, live.opts);
  assertEquals(result, { state: "green", waitedSeconds: 60 });
});

Deno.test("waitForCi (#6280): red CI throws the review away at once", async () => {
  const live = livePr([
    pending,
    {
      head: "head1",
      rollup: "FAILURE",
      suites: [suite("COMPLETED", "FAILURE")],
    },
  ]);
  const result = await waitForCi(reviewed, live.gh, live.opts);
  assertEquals(result.state, "red");
  assertEquals(live.polls(), 2);
});

Deno.test("waitForCi (#6280): a moved head throws the review away, even with green CI", async () => {
  const live = livePr([
    {
      head: "head2",
      rollup: "SUCCESS",
      suites: [suite("COMPLETED", "SUCCESS")],
    },
  ]);
  const result = await waitForCi(reviewed, live.gh, live.opts);
  assertEquals(result.state, "moved");
});

Deno.test("waitForCi (#6280): CI still running after the wait is pending, never green", async () => {
  const live = livePr([pending]);
  const result = await waitForCi(reviewed, live.gh, live.opts);
  assertEquals(result.state, "pending");
  assertEquals(result.waitedSeconds <= 300, true);
});
