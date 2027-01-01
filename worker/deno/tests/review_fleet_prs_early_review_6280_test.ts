/**
 * Early review while CI runs (Issue #6280).
 *
 * The gate reports a PR whose checks are still running (none red) once per
 * head, marked `ciPending`, so the reviewer reads it while CI runs. post.ts
 * then waits for CI at that same head: it posts only on green, and throws the
 * review away when CI goes red or the head moves.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  type CheckSuiteNode,
  pass,
  type SearchPr,
  skipReason,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { GhError } from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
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

/** A live answer whose Cursor suite's app the reviewer may not read. */
const forbiddenApp =
  (path: unknown[], live: ReturnType<typeof livePr>) =>
  async (args: string[]): Promise<string> => {
    const body = JSON.parse(await live.gh(args));
    throw new GhError(
      "gh api graphql: the `cursor` organization has an IP allow list enabled",
      JSON.stringify({ ...body, errors: [{ type: "FORBIDDEN", path }] }),
    );
  };
const APP_PATH = [
  "repository",
  "pullRequest",
  "commits",
  "nodes",
  0,
  "commit",
  "checkSuites",
  "nodes",
  1,
  "app",
];
const cursorSuite = {
  ...suite("QUEUED", null),
  app: null,
  checkRuns: { totalCount: 0 },
} as CheckSuiteNode;

Deno.test("waitForCi: a check suite whose app cannot be read does not end the review", async () => {
  const live = livePr([pending, {
    head: "head1",
    rollup: "SUCCESS",
    suites: [suite("COMPLETED", "SUCCESS"), cursorSuite],
  }]);
  const result = await waitForCi(
    reviewed,
    forbiddenApp(APP_PATH, live),
    live.opts,
  );
  assertEquals(result.state, "green");
});

Deno.test("waitForCi: an unreadable app never hides red CI, and any other refusal still fails", async () => {
  const red = livePr([{
    head: "head1",
    rollup: "FAILURE",
    suites: [suite("COMPLETED", "FAILURE"), cursorSuite],
  }]);
  assertEquals(
    (await waitForCi(reviewed, forbiddenApp(APP_PATH, red), red.opts)).state,
    "red",
  );
  const other = livePr([pending]);
  await assertRejects(
    () =>
      waitForCi(
        reviewed,
        forbiddenApp(["repository", "pullRequest"], other),
        other.opts,
      ),
    GhError,
  );
});

// ---- post.ts end to end (PR #6286 review) ---------------------------------
//
// Runs post.ts as a subprocess with a fake `gh` on PATH. The fake answers the
// CI query from ci.json, `pr view` with the same head, and records every call.

async function runPost(
  rollup: string,
  suites: CheckSuiteNode[],
  opts: {
    unrelated: boolean;
    extraArgs?: string[];
    /** GraphQL errors, with which real gh prints the body and exits 1. */
    errors?: unknown[];
  },
) {
  const tmp = await Deno.makeTempDir({ prefix: "post-6280-" });
  const bin = `${tmp}/bin`;
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    `${tmp}/ci.json`,
    JSON.stringify({
      ...(opts.errors ? { errors: opts.errors } : {}),
      data: {
        repository: {
          pullRequest: {
            number: 7,
            state: "OPEN",
            headRefOid: "head-7",
            commits: { nodes: [{ commit: commit(rollup, suites) }] },
          },
        },
      },
    }),
  );
  await writeExecutableScript(
    `${bin}/gh`,
    `#!/bin/sh
echo "$1 $2" >> "${tmp}/calls"
if [ "$1 $2" = "api graphql" ]; then
  cat "${tmp}/ci.json"
  ${opts.errors ? "exit 1" : ":"}
elif [ "$1 $2" = "pr view" ]; then
  echo '{"headRefOid":"head-7","state":"OPEN","mergeStateStatus":"CLEAN","isDraft":false,"mergeable":"MERGEABLE"}'
elif [ "$1 $2" = "pr review" ]; then
  echo "$@" > "${tmp}/review_args"
fi
`,
  );
  const input = `${tmp}/input.json`;
  await Deno.writeTextFile(
    input,
    JSON.stringify({
      pr: {
        repo: "acme/app",
        number: 7,
        title: "PR 7",
        url: "https://github.com/acme/app/pull/7",
        headSha: "head-7",
        baseRef: "main",
        kind: "fleet",
        testChanges: { removed: [], edited: [] },
        checklistState: { problem: null, expected: [] },
        previousFindings: [],
        ciPending: true,
      },
      review: {
        summary: "Looks right.",
        findings: [],
        testChanges: "none",
        unrelatedIssues: opts.unrelated
          ? [{
            title: "An unrelated defect on the base branch",
            file: "lib/guard.ts",
            line: 3,
            body: "Defect.",
          }]
          : [],
      },
    }),
  );
  await Deno.writeTextFile(`${tmp}/test-policy.json`, "{}");
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-all",
      new URL(
        "../../../.claude/skills/review-fleet-prs/scripts/post.ts",
        import.meta.url,
      ).pathname,
      `--input=${input}`,
      `--state-dir=${tmp}/state`,
      `--config=${tmp}/test-policy.json`,
      ...(opts.extraArgs ?? []),
    ],
    env: { PATH: `${bin}:${Deno.env.get("PATH")}`, HOME: tmp },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const read = (f: string) => Deno.readTextFile(`${tmp}/${f}`).catch(() => "");
  const result = {
    code: out.code,
    stderr: new TextDecoder().decode(out.stderr),
    stdout: JSON.parse(new TextDecoder().decode(out.stdout).trim() || "{}"),
    calls: await read("calls"),
    reviewArgs: await read("review_args"),
    early: (await read("state/early-review.jsonl")).trim().split("\n")
      .filter((l) => l !== "").map((l) => JSON.parse(l)),
  };
  await Deno.remove(tmp, { recursive: true });
  return result;
}

Deno.test("post.ts end to end (#6280): red CI discards an early review, files and posts nothing", async () => {
  const r = await runPost("FAILURE", [suite("COMPLETED", "FAILURE")], {
    unrelated: true,
  });
  assertEquals(r.code, 0, r.stderr);
  assertEquals(r.stdout.posted, false);
  assertEquals(r.stdout.discarded, true);
  // Only the CI query ran: no issue search or create, no review.
  assertEquals(r.calls.trim().split("\n"), ["api graphql"]);
  assertEquals(r.reviewArgs, "");
  assertEquals(r.early.map((e) => [e.result, e.headSha]), [[
    "discarded",
    "head-7",
  ]]);
});

Deno.test("post.ts end to end (#6280): CI still running exits 4 with nothing filed or posted", async () => {
  const r = await runPost("PENDING", [suite("IN_PROGRESS", null)], {
    unrelated: true,
    extraArgs: ["--ci-wait=0"],
  });
  assertEquals(r.code, 4, r.stderr);
  assertEquals(r.stdout.posted, false);
  assertEquals(r.stdout.ciPending, true);
  assertEquals(r.calls.trim().split("\n"), ["api graphql"]);
  assertEquals(r.reviewArgs, "");
  assertEquals(r.early.map((e) => e.result), ["ci-pending"]);
});

Deno.test("post.ts end to end (#6280): green CI at the reviewed head posts the approval", async () => {
  const r = await runPost("SUCCESS", [suite("COMPLETED", "SUCCESS")], {
    unrelated: false,
  });
  assert(r.code === 0, r.stderr);
  assertEquals(r.stdout.posted, true, JSON.stringify(r.stdout));
  assertEquals(r.stdout.outcome, "approved");
  assertStringIncludes(r.reviewArgs, "--approve");
  assertEquals(r.early.map((e) => [e.result, e.outcome]), [[
    "posted",
    "approved",
  ]]);
});

Deno.test("post.ts end to end: an approval posts although the Cursor suite's app cannot be read", async () => {
  const r = await runPost("SUCCESS", [
    suite("COMPLETED", "SUCCESS"),
    cursorSuite,
  ], {
    unrelated: false,
    errors: [{ type: "FORBIDDEN", path: APP_PATH }],
  });
  assertEquals(r.code, 0, r.stderr);
  assertEquals(r.reviewArgs.includes("--approve"), true);
});
