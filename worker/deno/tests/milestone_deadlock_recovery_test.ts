/**
 * Recovery for deadlocks a partial rollup cannot clear (Issue #5725): the
 * first-line marker, the cycle detector, the detach precondition, and the
 * whole path through `raiseDeadlockPartialRollups` with a stateful fake `gh`.
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { refusedLabelNames } from "../lib/issue_filter.ts";
import {
  blockerFingerprint,
  canDetachVerification,
  cycleCanonical,
  deadlockCanonical,
  detectDeploymentCycles,
  detectOrderedCycles,
  isDetachCandidate,
  orderedCycleCanonical,
  orderingReleasable,
  parseRecoveryMarker,
  postRecoveryComment,
  recoveryMarker,
  type StalledCycle,
} from "../lib/milestone_deadlock_recovery.ts";
import type {
  MilestoneDeadlock,
  MilestoneDependencyGraph,
} from "../lib/milestone_deadlock.ts";
import {
  buildMilestoneDependencyGraph,
  MAX_CROSS_REPO_STATE_READS,
  raiseDeadlockPartialRollups,
} from "../lib/milestone_deadlock_rollup.ts";
import { partialRollupMarker } from "../lib/milestone_partial_rollup.ts";

const REPO = "owner/repo";
const M_BRANCH = "milestone/m";
const M_TIP = "abcdef1234567890abcdef1234567890abcdef12";

const deadlock: MilestoneDeadlock = {
  milestone: "M",
  heldIssue: 20,
  closedDependency: 10,
  blockingOpenIssues: [20],
  kind: "deployment",
};

function graphOf(
  openIssues: MilestoneDependencyGraph["openIssues"],
): MilestoneDependencyGraph {
  return {
    openIssues,
    closedDependencies: [{ number: 10, milestone: "M" }],
    openMilestones: new Set(["M"]),
  };
}

const loneGraph = graphOf([
  { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [10] },
]);

Deno.test("blockerFingerprint - 12 hex characters, stable, and sensitive to the blocker", async () => {
  const a = await blockerFingerprint(deadlockCanonical(deadlock));
  assertMatch(a, /^[0-9a-f]{12}$/);
  assertEquals(a, await blockerFingerprint(deadlockCanonical(deadlock)));
  assertEquals(
    a === await blockerFingerprint(
      deadlockCanonical({ ...deadlock, blockingOpenIssues: [20, 21] }),
    ),
    false,
  );
  assertEquals(
    a === await blockerFingerprint(
      deadlockCanonical({ ...deadlock, milestone: "N" }),
    ),
    false,
  );
});

Deno.test("parseRecoveryMarker - only the first line counts", () => {
  const fp = "0123456789ab";
  const marker = recoveryMarker(fp, "detach");
  assertEquals(parseRecoveryMarker(`${marker}\nbody`), {
    fingerprint: fp,
    action: "detach",
  });
  assertEquals(parseRecoveryMarker(`${marker}\r\nbody`)?.action, "detach");
  assertEquals(parseRecoveryMarker(`intro\n${marker}`), undefined);
  assertEquals(parseRecoveryMarker(`\`${marker}\``), undefined);
  assertEquals(parseRecoveryMarker(`  ${marker}`), undefined);
  assertEquals(
    parseRecoveryMarker(
      `<!-- vibe-deadlock-recovery fingerprint="0123456789a" action="detach" -->`,
    ),
    undefined,
  );
  assertEquals(
    parseRecoveryMarker(
      `<!-- vibe-deadlock-recovery${" ".repeat(50_000)}fingerprint="${fp}" ` +
        `action="detach" -->`,
    ),
    undefined,
  );
});

Deno.test("detectDeploymentCycles - finds loops with a deployment edge only", () => {
  const cycle = detectDeploymentCycles(
    graphOf([
      {
        number: 20,
        milestone: null,
        dependsOn: [],
        requiresDeploymentOf: [21],
      },
      { number: 21, milestone: null, dependsOn: [20] },
    ]),
    REFUSED_LABELS,
  );
  assertEquals(cycle, [{
    members: [20, 21],
    edges: [
      { from: 20, to: 21, kind: "deployment" },
      { from: 21, to: 20, kind: "depends-on" },
    ],
  }]);

  assertEquals(
    detectDeploymentCycles(
      graphOf([
        { number: 30, milestone: null, dependsOn: [31] },
        { number: 31, milestone: null, dependsOn: [30] },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  assertEquals(
    detectDeploymentCycles(
      graphOf([
        {
          number: 40,
          milestone: null,
          dependsOn: [],
          requiresDeploymentOf: [41],
        },
        { number: 41, milestone: null, dependsOn: [] },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  const three = detectDeploymentCycles(
    graphOf([
      { number: 50, milestone: null, dependsOn: [51] },
      {
        number: 51,
        milestone: null,
        dependsOn: [],
        requiresDeploymentOf: [52],
      },
      { number: 52, milestone: null, dependsOn: [50] },
    ]),
    REFUSED_LABELS,
  );
  assertEquals(three.map((c) => c.members), [[50, 51, 52]]);
  assertEquals(three[0]!.edges.length, 3);
  // An edge to a closed (non-open) issue is ignored.
  assertEquals(
    detectDeploymentCycles(
      graphOf([
        {
          number: 60,
          milestone: null,
          dependsOn: [10],
          requiresDeploymentOf: [10],
        },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  assertStringIncludes(cycleCanonical(cycle[0]!), "cycle|#20>#21:deployment");
});

Deno.test("detectDeploymentCycles - a loop the ordering rule can still move is not stalled (Issue #5725)", () => {
  // #340 is the lowest member of the `Depends on` cycle #340 <-> #341 and has
  // no deployment prerequisite, so work selection releases it.
  const movable = graphOf([
    { number: 340, milestone: null, dependsOn: [341] },
    {
      number: 341,
      milestone: null,
      dependsOn: [340],
      requiresDeploymentOf: [342],
    },
    { number: 342, milestone: null, dependsOn: [341] },
  ]);
  assertEquals([...orderingReleasable(movable, REFUSED_LABELS)], [340]);
  assertEquals(detectDeploymentCycles(movable, REFUSED_LABELS), []);

  // When the lowest member itself waits on a deployment, ordering cannot
  // release it, so the loop is stalled.
  const held = graphOf([
    {
      number: 340,
      milestone: null,
      dependsOn: [341],
      requiresDeploymentOf: [342],
    },
    { number: 341, milestone: null, dependsOn: [340] },
    { number: 342, milestone: null, dependsOn: [340] },
  ]);
  assertEquals([...orderingReleasable(held, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(held, REFUSED_LABELS).map((c) => c.members),
    [[
      340,
      341,
      342,
    ]],
  );

  // A lowest member that also waits on an open issue off the cycle is a real
  // wait, so it is not released either.
  const offCycle = graphOf([
    { number: 340, milestone: null, dependsOn: [341, 399] },
    {
      number: 341,
      milestone: null,
      dependsOn: [340],
      requiresDeploymentOf: [342],
    },
    { number: 342, milestone: null, dependsOn: [341] },
    { number: 399, milestone: null, dependsOn: [] },
  ]);
  assertEquals([...orderingReleasable(offCycle, REFUSED_LABELS)], []);
  assertEquals(detectDeploymentCycles(offCycle, REFUSED_LABELS).length, 1);
});

Deno.test("isDetachCandidate - lone held issue in the deadlocked milestone only", () => {
  assertEquals(isDetachCandidate(deadlock, loneGraph), true);
  assertEquals(
    isDetachCandidate(
      deadlock,
      graphOf([
        ...loneGraph.openIssues,
        { number: 30, milestone: "M", dependsOn: [] },
      ]),
    ),
    false,
  );
  assertEquals(
    isDetachCandidate({ ...deadlock, kind: "cross-milestone" }, loneGraph),
    false,
  );
});

Deno.test("canDetachVerification - lone held issue only, and only once per blocker", () => {
  const fp = "0123456789ab";
  assertEquals(canDetachVerification(deadlock, loneGraph, [], fp), true);
  assertEquals(
    canDetachVerification(
      deadlock,
      graphOf([
        ...loneGraph.openIssues,
        { number: 30, milestone: "M", dependsOn: [] },
      ]),
      [],
      fp,
    ),
    false,
  );
  assertEquals(
    canDetachVerification(
      { ...deadlock, kind: "cross-milestone" },
      loneGraph,
      [],
      fp,
    ),
    false,
  );
  assertEquals(
    canDetachVerification(
      deadlock,
      graphOf([{
        number: 20,
        milestone: "Other",
        dependsOn: [],
        requiresDeploymentOf: [10],
      }]),
      [],
      fp,
    ),
    false,
  );
  assertEquals(
    canDetachVerification(deadlock, loneGraph, [
      { fingerprint: fp, action: "detach" },
    ], fp),
    false,
  );
  assertEquals(
    canDetachVerification(deadlock, loneGraph, [
      { fingerprint: "ffffffffffff", action: "detach" },
    ], fp),
    true,
  );
});

// ---- Stateful fake gh ------------------------------------------------------

interface FakeIssue {
  number: number;
  body: string;
  milestone: string | null;
  state: "OPEN" | "CLOSED";
  comments: { author: string; body: string; id?: number }[];
  /** Label names on the issue; absent means none. */
  labels?: string[];
  author?: string;
}

function makeFake(issues: FakeIssue[]) {
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  let nextCommentId = 1;
  for (const i of issues) {
    for (const c of i.comments) c.id ??= nextCommentId++;
  }
  const prs: { number: number; headRefName: string; body: string }[] = [];
  const refs = new Map<string, string>([[M_BRANCH, M_TIP]]);
  const state = {
    failComments: false,
    // Error message the `--remove-milestone` edit rejects with, when set.
    failDetachEdit: undefined as string | undefined,
    // Error message the detach `issue comment` rejects with, when set.
    failDetachComment: undefined as string | undefined,
    // Raw stdout for the comment listing, replacing the paged JSON.
    commentsRaw: undefined as string | undefined,
    // Comments per page, as `gh api --paginate` pages through the thread.
    commentPageSize: 100,
    // When set, posting a comment waits until
    // this many have arrived, so both concurrent scans read the same state
    // before either one writes.
    commentBarrier: 0,
    // Open issues the per-milestone listing returns beyond the fake's own.
    extraMilestoneOpen: [] as number[],
    repoListingMilestones: new Map<number, string>(),
    milestoneListingRaw: undefined as string | undefined,
    // The one production deployment the fake reports (id 42), with its latest
    // status; unset means no production deployment.
    productionDeployment: undefined as
      | { sha: string; status: string }
      | undefined,
    // Compare statuses by endpoint path, for the `--jq .status` ancestry checks.
    compareStatus: new Map<string, string>(),
    // Answers for `gh api <path> --jq .state` on other repositories: the
    // state string, or an Error to reject with (Issue #5725).
    externalStates: new Map<string, string | Error>(),
  };
  const waiting: (() => void)[] = [];
  const gh = async (args: string[]): Promise<string> => {
    const write = args[0] === "issue" && args[1] === "comment";
    if (write && state.commentBarrier) {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length >= state.commentBarrier) {
          waiting.splice(0).forEach((release) => release());
        }
      });
    }
    return ghSync(args);
  };
  const ghSync = (args: string[]): Promise<string> => {
    const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
    if (
      args[0] === "issue" && args[1] === "list" &&
      args.includes("--milestone") &&
      args.includes("open")
    ) {
      if (state.milestoneListingRaw !== undefined) {
        return Promise.resolve(state.milestoneListingRaw);
      }
      const milestone = flag("--milestone");
      const own = [...byNumber.values()]
        .filter((i) => i.state === "OPEN" && i.milestone === milestone)
        .map((i) => i.number);
      return Promise.resolve(
        JSON.stringify(
          [...own, ...state.extraMilestoneOpen].map((number) => ({ number })),
        ),
      );
    }
    if (args[0] === "issue" && args[1] === "list" && args.includes("open")) {
      return Promise.resolve(JSON.stringify(
        [...byNumber.values()].filter((i) => i.state === "OPEN").map((i) => ({
          number: i.number,
          title: `Issue #${i.number}`,
          assignees: [],
          labels: (i.labels ?? []).map((name) => ({ name })),
          createdAt: "2024-01-01T00:00:00Z",
          milestone:
            (state.repoListingMilestones.get(i.number) ?? i.milestone) === null
              ? null
              : {
                title: state.repoListingMilestones.get(i.number) ?? i.milestone,
              },
          author: { login: i.author ?? "alice" },
          url: `https://github.com/${REPO}/issues/${i.number}`,
          body: i.body,
        })),
      ));
    }
    if (args[0] === "issue" && args[1] === "list" && args.includes("closed")) {
      return Promise.resolve(JSON.stringify([{
        number: 10,
        title: "Closed",
        milestone: { title: "M" },
        updatedAt: "2024-01-01T00:00:00Z",
      }]));
    }
    if (args[0] === "issue" && (args[1] === "edit" || args[1] === "comment")) {
      const issue = byNumber.get(Number(args[2]));
      if (!issue) return Promise.reject(new Error("no such issue"));
      if (args[1] === "edit" && args.includes("--remove-milestone")) {
        if (state.failDetachEdit !== undefined) {
          return Promise.reject(new Error(state.failDetachEdit));
        }
        issue.milestone = null;
        return Promise.resolve("");
      }
      if (args[1] === "comment") {
        if (state.failDetachComment !== undefined) {
          return Promise.reject(new Error(state.failDetachComment));
        }
        const id = nextCommentId++;
        issue.comments.push({ author: "bot", body: flag("--body"), id });
        return Promise.resolve(
          `https://github.com/${REPO}/issues/${issue.number}#issuecomment-${id}\n`,
        );
      }
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "DELETE") {
      const id = Number(/comments\/(\d+)$/.exec(args[3] ?? "")?.[1]);
      for (const issue of byNumber.values()) {
        const at = issue.comments.findIndex((c) => c.id === id);
        if (at !== -1) issue.comments.splice(at, 1);
      }
      return Promise.resolve("");
    }
    if (args[0] === "api" && args.includes("--paginate")) {
      const m = /issues\/(\d+)\/comments/.exec(args[1] ?? "");
      if (state.failComments) {
        return Promise.reject(new Error("gh: HTTP 502 comments unavailable"));
      }
      if (state.commentsRaw !== undefined) {
        return Promise.resolve(state.commentsRaw);
      }
      const issue = byNumber.get(Number(m?.[1]));
      const all = (issue?.comments ?? []).map((c) => ({
        id: c.id,
        body: c.body,
        created_at: "2024-01-01T00:00:00Z",
        updated_at: null,
        author: c.author,
      }));
      // `gh api --paginate --jq` applies the filter to each page in turn and
      // prints one JSON array per page, one per line.
      const pages: string[] = [];
      for (let i = 0; i < Math.max(all.length, 1); i += state.commentPageSize) {
        pages.push(JSON.stringify(
          all.slice(i, i + state.commentPageSize).filter((c) =>
            c.body.includes("vibe-deadlock-recovery")
          ),
        ));
      }
      return Promise.resolve(pages.join("\n"));
    }
    if (args[0] === "pr" && args[1] === "list") {
      const marker = partialRollupMarker("M");
      return Promise.resolve(JSON.stringify(
        prs.filter((pr) =>
          pr.body.includes(marker) && flag("--state") === "open"
        )
          .map((pr) => ({ ...pr, state: "OPEN", author: { login: "bot" } })),
      ));
    }
    if (args[0] === "pr" && args[1] === "create") {
      const number = 500 + prs.length;
      prs.push({ number, headRefName: flag("--head"), body: flag("--body") });
      return Promise.resolve(`https://github.com/${REPO}/pull/${number}\n`);
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
      const ref = (args[args.indexOf("-f") + 1] ?? "").replace(
        "ref=refs/heads/",
        "",
      );
      const sha = (args[args.lastIndexOf("-f") + 1] ?? "").replace("sha=", "");
      if (refs.has(ref)) {
        return Promise.reject(new Error("Reference already exists (HTTP 422)"));
      }
      refs.set(ref, sha);
      return Promise.resolve("{}");
    }
    const path = args[1] ?? "";
    if (args[0] === "api" && path === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            issue: {
              milestone: { title: "M" },
              closedByPullRequestsReferences: {
                nodes: [{ merged: true, mergeCommit: { oid: M_TIP } }],
              },
            },
          },
        },
      }));
    }
    if (args[0] === "api" && state.externalStates.has(path)) {
      const answer = state.externalStates.get(path)!;
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve(answer);
    }
    if (args[0] === "api" && path === `repos/${REPO}`) {
      return Promise.resolve("main");
    }
    if (args[0] === "api" && path === `repos/${REPO}/issues/10`) {
      return Promise.resolve("closed");
    }
    if (args[0] === "api" && path.includes("/deployments?")) {
      const d = state.productionDeployment;
      return Promise.resolve(JSON.stringify(
        d
          ? [{
            id: 42,
            sha: d.sha,
            environment: "production",
            production_environment: true,
          }]
          : [],
      ));
    }
    if (
      args[0] === "api" &&
      path === `repos/${REPO}/deployments/42/statuses?per_page=1`
    ) {
      return Promise.resolve(JSON.stringify([{
        state: state.productionDeployment?.status ?? "pending",
      }]));
    }
    if (
      args[0] === "api" && path.includes("/compare/") &&
      args.includes(".status") && state.compareStatus.has(path)
    ) {
      return Promise.resolve(state.compareStatus.get(path)!);
    }
    if (args[0] === "api" && path.includes("/git/ref/heads/")) {
      const sha = refs.get(path.split("/git/ref/heads/")[1] ?? "");
      return sha
        ? Promise.resolve(`${sha}\n`)
        : Promise.reject(new Error("Not Found (HTTP 404)"));
    }
    if (args[0] === "api" && path.includes("/compare/")) {
      if (args.includes(".status")) return Promise.resolve("ahead");
      return Promise.resolve(
        JSON.stringify({ behind_by: 0, ahead_by: 3, files: 5 }),
      );
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
  return { gh, prs, byNumber, state };
}

function capture() {
  const lines: { message: string; level?: string }[] = [];
  return {
    lines,
    log: (message: string, level?: string) =>
      lines.push(level === undefined ? { message } : { message, level }),
  };
}

/** The default refused label names, as the production config yields them. */
const REFUSED_LABELS = refusedLabelNames({
  needsRevisionLabel: "needs-revision",
  refineIssueLabel: "refine-issue",
  planningLabel: "planning",
  questionLabel: "question",
  needsHumanLabel: "needs-human",
});

function options(
  gh: (args: string[]) => Promise<string>,
  log: (m: string, level?: string) => void,
) {
  return {
    refusedLabels: REFUSED_LABELS,
    monitoredRepos: [REPO, "other/repo"],
    trustedAuthors: ["alice"],
    repo: REPO,
    defaultBranch: "main",
    openMilestones: ["M"],
    ghCommandFn: gh,
    log,
    authorOptions: { fleetAuthors: ["bot"] },
    armCreatedPr: () => Promise.resolve(),
    readDeliveredIssues: () => Promise.resolve([]),
  };
}

const VERIFY_BODY =
  "Requires deployment of #10\n\n## Acceptance criteria\n- measured in production";

/** Observable state of every issue: milestone, body, state, comment heads. */
function snapshot(fake: ReturnType<typeof makeFake>) {
  return [...fake.byNumber.values()].map((i) => ({
    number: i.number,
    milestone: i.milestone,
    body: i.body,
    state: i.state,
    comments: i.comments.map((c) => ({
      author: c.author,
      firstLine: c.body.split("\n")[0],
    })),
  }));
}

Deno.test("raiseDeadlockPartialRollups - a lone verification issue is detached, not rolled up, and a restart changes nothing (Issue #5725)", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: VERIFY_BODY,
      milestone: "M",
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const v = fake.byNumber.get(20)!;
  assertEquals(v.milestone, null);
  assertEquals(v.state, "OPEN");
  assertEquals(v.body, VERIFY_BODY);
  assertEquals(v.comments.length, 1);
  assertMatch(
    v.comments[0]!.body.split("\n")[0]!,
    /^<!-- vibe-deadlock-recovery fingerprint="[0-9a-f]{12}" action="detach" -->$/,
  );
  assertEquals(fake.prs.length, 0);
  assertEquals(
    lines.some((l) => l.message.startsWith("Detached #20 from milestone 'M'")),
    true,
  );

  // Restart: the milestone no longer holds V, so nothing further happens.
  const before = snapshot(fake);
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(snapshot(fake), before);
  assertEquals(v.comments.length, 1);
  assertEquals(fake.prs.length, 0);

  v.milestone = "M";
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(v.milestone, "M");
  assertEquals(v.comments.length, 1);
  assertEquals(fake.prs.length, 1);
});

Deno.test("raiseDeadlockPartialRollups - a recorded detach for the same blocker falls back to the rollup", async () => {
  const fp = await blockerFingerprint(deadlockCanonical(deadlock));
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [{ author: "bot", body: recoveryMarker(fp, "detach") + "\nx" }],
  }]);
  const { log } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.prs.length, 1);
  assertEquals(fake.byNumber.get(20)!.milestone, "M");
  assertEquals(fake.byNumber.get(20)!.comments.length, 1);
  assertEquals(fake.byNumber.get(20)!.body, VERIFY_BODY);
  assertEquals(fake.byNumber.get(20)!.state, "OPEN");
});

Deno.test("raiseDeadlockPartialRollups - a marker quoted by an untrusted author does not stop the detach", async () => {
  const fp = await blockerFingerprint(deadlockCanonical(deadlock));
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [{ author: "mallory", body: recoveryMarker(fp, "detach") }],
  }]);
  const { log } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.milestone, null);
  assertEquals(fake.byNumber.get(20)!.comments.length, 2);
  assertEquals(fake.prs.length, 0);
});

Deno.test("raiseDeadlockPartialRollups - a deployment loop gets one owner question and nothing is changed", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: "Requires deployment of #21",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 21,
      body: "Depends on #20",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const asked = fake.byNumber.get(20)!;
  assertEquals(asked.comments.length, 1);
  assertMatch(
    asked.comments[0]!.body.split("\n")[0]!,
    /action="owner-question" -->$/,
  );
  assertStringIncludes(
    asked.comments[0]!.body,
    "#20 requires deployment of #21",
  );
  assertEquals(fake.byNumber.get(21)!.comments.length, 0);
  assertEquals(
    lines.some((l) =>
      l.level === "warn" &&
      l.message.includes("asked one owner question on #20")
    ),
    true,
  );

  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(asked.comments.length, 1);
  assertEquals(
    lines.some((l) => l.message.includes("already asked")),
    true,
  );

  // A different loop is a different blocker, so it is asked about afresh.
  fake.byNumber.get(21)!.body = "Depends on #20\nRequires deployment of #20";
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(asked.comments.length, 2);

  assertEquals(fake.byNumber.get(20)!.milestone, null);
  assertEquals(fake.byNumber.get(21)!.milestone, null);
  assertEquals(fake.byNumber.get(21)!.comments, []);
  assertEquals(fake.byNumber.get(20)!.body, "Requires deployment of #21");
  assertEquals(fake.byNumber.get(20)!.state, "OPEN");
  assertEquals(fake.prs.length, 0);
});

Deno.test("raiseDeadlockPartialRollups - no owner question while ordering can still release a loop member (Issue #5725)", async () => {
  const fake = makeFake([
    {
      number: 340,
      body: "Depends on #341",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 341,
      body: "Depends on #340\nRequires deployment of #342",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 342,
      body: "Depends on #341",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  for (const n of [340, 341, 342]) {
    assertEquals(fake.byNumber.get(n)!.comments, []);
  }
  assertEquals(
    lines.some((l) => l.message.includes("owner question")),
    false,
  );
  assertEquals(fake.prs.length, 0);
});

Deno.test("raiseDeadlockPartialRollups - an unreadable comment thread is logged and posts nothing, and the scan completes", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: "Requires deployment of #21",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 21,
      body: "Depends on #20",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  fake.state.failComments = true;
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.comments, []);
  assertEquals(fake.byNumber.get(21)!.comments, []);
  const warn = lines.find((l) =>
    l.level === "warn" &&
    l.message.includes("could not handle the deployment loop")
  );
  assertStringIncludes(warn?.message ?? "", "comments unavailable");
});

Deno.test("raiseDeadlockPartialRollups - the authoritative per-milestone listing vetoes a detach when another issue is open (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  // The repo-wide listing (capped) shows #20 alone; the milestone has #31 too.
  fake.state.extraMilestoneOpen = [31];
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.milestone, "M");
  assertEquals(fake.byNumber.get(20)!.comments.length, 0);
  assertEquals(fake.prs.length, 1);
  const line = lines.find((l) => l.message.startsWith("Not detaching #20"));
  assertStringIncludes(line?.message ?? "", "open issue(s) #31");
  assertStringIncludes(line?.message ?? "", "'M'");
});

Deno.test("raiseDeadlockPartialRollups - a held issue missing from the per-milestone listing is neither detached nor rolled up (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  // The repo-wide listing still shows #20 in M, but a concurrent scan has
  // already moved it, so the authoritative listing is empty.
  fake.byNumber.get(20)!.milestone = "Next";
  fake.state.repoListingMilestones.set(20, "M");
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.comments, []);
  assertEquals(fake.prs.length, 0);
  assertEquals(fake.byNumber.get(20)!.milestone, "Next");
  assertEquals(fake.byNumber.get(20)!.state, "OPEN");
  assertEquals(fake.byNumber.get(20)!.body, VERIFY_BODY);
  const line = lines.find((l) => l.message.includes("is no longer in 'M'"));
  assertStringIncludes(line?.message ?? "", "#20");
  assertStringIncludes(line?.message ?? "", "another scan or a person");
});

Deno.test("raiseDeadlockPartialRollups - an unparseable per-milestone listing detaches nothing, and the scan completes (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  fake.state.milestoneListingRaw = "not json";
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const warn = lines.find((l) =>
    l.level === "warn" &&
    l.message.startsWith("could not check whether #20 can be detached")
  );
  assertStringIncludes(warn?.message ?? "", "'M'");
  assertStringIncludes(
    warn?.message ?? "",
    "could not parse the open issues of milestone 'M'",
  );
  assertEquals(fake.byNumber.get(20)!.milestone, "M");
  assertEquals(fake.byNumber.get(20)!.comments, []);
  // The partial rollup is the fallback.
  assertEquals(fake.prs.length, 1);
});

Deno.test("raiseDeadlockPartialRollups - a detach marker on the second comment page is still found, so the rollup applies (Issue #5725)", async () => {
  const fp = await blockerFingerprint(deadlockCanonical(deadlock));
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [
      { author: "bot", body: "first" },
      { author: "bot", body: "second" },
      { author: "bot", body: recoveryMarker(fp, "detach") + "\nx" },
    ],
  }]);
  fake.state.commentPageSize = 2;
  const { log } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.milestone, "M");
  assertEquals(fake.byNumber.get(20)!.comments.length, 3);
  assertEquals(fake.prs.length, 1);
});

Deno.test("raiseDeadlockPartialRollups - a non-JSON comment payload is logged with its cause and posts nothing", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: "Requires deployment of #21",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 21,
      body: "Depends on #20",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  fake.state.commentsRaw = "<html>502 Bad Gateway</html>";
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(20)!.comments, []);
  assertEquals(fake.byNumber.get(21)!.comments, []);
  const warn = lines.find((l) =>
    l.level === "warn" &&
    l.message.includes("could not handle the deployment loop")
  );
  assertStringIncludes(warn?.message ?? "", "JSON");
});

Deno.test("raiseDeadlockPartialRollups - a deployment loop is asked about even when no milestone is open (Issue #5725)", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: "Requires deployment of #21",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 21,
      body: "Depends on #20",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log } = capture();
  await raiseDeadlockPartialRollups({
    ...options(fake.gh, log),
    openMilestones: [],
  });

  assertEquals(fake.byNumber.get(20)!.comments.length, 1);
  assertMatch(
    fake.byNumber.get(20)!.comments[0]!.body.split("\n")[0]!,
    /action="owner-question" -->$/,
  );
  assertEquals(fake.byNumber.get(21)!.comments, []);
});

Deno.test("raiseDeadlockPartialRollups - a failed detach edit falls back to the partial rollup without a misleading rollup error (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  fake.state.failDetachEdit = "HTTP 502 Bad Gateway";
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const v = fake.byNumber.get(20)!;
  assertEquals(v.milestone, "M");
  assertEquals(v.comments.length, 1);
  assertMatch(v.comments[0]!.body, /action="detach"/);
  assertEquals(fake.prs.length, 1);
  const warn = lines.find((l) =>
    l.level === "warn" && l.message.includes("could not detach #20")
  );
  assertStringIncludes(warn?.message ?? "", "HTTP 502 Bad Gateway");
  assertStringIncludes(warn?.message ?? "", "raising the partial rollup");
  assertEquals(
    lines.some((l) => l.message.includes("could not raise a partial rollup")),
    false,
  );

  fake.state.failDetachEdit = undefined;
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(v.milestone, "M");
  assertEquals(v.comments.length, 1);
  assertEquals(fake.prs.length, 1);
});

Deno.test("raiseDeadlockPartialRollups - a failed intent write preserves the assignment and a later detach survives restart and re-attachment (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  fake.state.failDetachComment = "HTTP 403 rate limit";
  const { log } = capture();
  const v = fake.byNumber.get(20)!;
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(v.milestone, "M");
  assertEquals(v.comments, []);
  assertEquals(fake.prs.length, 1);

  fake.state.failDetachComment = undefined;
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(v.milestone, null);
  assertEquals(v.comments.length, 1);
  const recorded = snapshot(fake);
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(snapshot(fake), recorded);

  v.milestone = "M";
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(v.milestone, "M");
  assertEquals(v.comments.length, 1);
  assertEquals(v.body, VERIFY_BODY);
  assertEquals(v.state, "OPEN");
  assertEquals(fake.prs.length, 1);
});

// ---- Concurrent scans (Issue #5725) ----------------------------------------

Deno.test("raiseDeadlockPartialRollups - two concurrent scans leave exactly one owner question and delete only a scan's own comment", async () => {
  const fake = makeFake([
    {
      number: 20,
      body: "Requires deployment of #21",
      milestone: null,
      state: "OPEN",
      comments: [{ author: "alice", body: "Operator note" }],
    },
    {
      number: 21,
      body: "Depends on #20",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log } = capture();
  fake.state.commentBarrier = 2;
  await Promise.all([
    raiseDeadlockPartialRollups(options(fake.gh, log)),
    raiseDeadlockPartialRollups(options(fake.gh, log)),
  ]);

  const asked = fake.byNumber.get(20)!;
  assertEquals(
    asked.comments.map((
      c,
    ) => [c.author, parseRecoveryMarker(c.body)?.action ?? c.body]),
    [
      ["alice", "Operator note"],
      ["bot", "owner-question"],
    ],
  );
});

Deno.test("raiseDeadlockPartialRollups - two concurrent scans detach a lone issue once and leave one detach comment", async () => {
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  const { log } = capture();
  fake.state.commentBarrier = 2;
  await Promise.all([
    raiseDeadlockPartialRollups(options(fake.gh, log)),
    raiseDeadlockPartialRollups(options(fake.gh, log)),
  ]);

  const v = fake.byNumber.get(20)!;
  assertEquals(v.milestone, null);
  assertEquals(v.body, VERIFY_BODY);
  assertEquals(v.comments.length, 1);
  assertMatch(v.comments[0]!.body.split("\n")[0]!, /action="detach"/);
  assertEquals(fake.prs.length, 0);
});

Deno.test("postRecoveryComment - an earlier marker by an untrusted author is not a prior record and is not deleted", async () => {
  const fp = await blockerFingerprint(deadlockCanonical(deadlock));
  const fake = makeFake([{
    number: 20,
    body: VERIFY_BODY,
    milestone: "M",
    state: "OPEN",
    comments: [{ author: "mallory", body: recoveryMarker(fp, "detach") }],
  }]);
  const { log } = capture();
  await postRecoveryComment(
    REPO,
    20,
    recoveryMarker(fp, "detach") + "\nx",
    fp,
    "detach",
    fake.gh,
    { fleetAuthors: ["bot"] },
    log,
  );
  assertEquals(fake.byNumber.get(20)!.comments.map((c) => c.author), [
    "mallory",
    "bot",
  ]);
});

// ---- Ordering rule shared with work selection (Issue #5725) ----------------

Deno.test("orderingReleasable - a closed deployment prerequisite not yet deployed holds the lowest member (Issue #5725)", () => {
  // #340 is the lowest member of the `Depends on` loop #340 <-> #341 and would
  // be released, but it requires deployment of #10, which is closed and not in
  // production evidence. #341 waits on #342 through a deployment edge, so the
  // loop is a deployment loop.
  const undeployed = graphOf([
    {
      number: 340,
      milestone: null,
      dependsOn: [341],
      requiresDeploymentOf: [10],
    },
    {
      number: 341,
      milestone: null,
      dependsOn: [340],
      requiresDeploymentOf: [342],
    },
    { number: 342, milestone: null, dependsOn: [341] },
  ]);
  assertEquals([...orderingReleasable(undeployed, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(undeployed, REFUSED_LABELS).map((c) => c.members),
    [[340, 341, 342]],
  );

  // Positive control: the same prerequisite in production evidence releases it.
  const deployed = { ...undeployed, deployedDependencies: [10] };
  assertEquals([...orderingReleasable(deployed, REFUSED_LABELS)], [340]);
  assertEquals(detectDeploymentCycles(deployed, REFUSED_LABELS), []);
});

Deno.test("orderingReleasable - a lowest member carrying a blocking label is not released (Issue #5725)", () => {
  const withLabels = (labels: string[]) =>
    graphOf([
      { number: 340, milestone: null, dependsOn: [341], labels },
      {
        number: 341,
        milestone: null,
        dependsOn: [340],
        requiresDeploymentOf: [342],
      },
      { number: 342, milestone: null, dependsOn: [341] },
    ]);
  const refused = withLabels(["needs-human"]);
  assertEquals([...orderingReleasable(refused, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(refused, REFUSED_LABELS).map((c) => c.members),
    [[340, 341, 342]],
  );

  // Positive control: a label work selection does not refuse releases it.
  assertEquals([...orderingReleasable(withLabels(["bug"]), REFUSED_LABELS)], [
    340,
  ]);
  assertEquals(detectDeploymentCycles(withLabels(["bug"]), REFUSED_LABELS), []);
});

Deno.test("orderingReleasable - a refused non-lowest member is left out of the graph, so a wait on it is an off-cycle blocker (Issue #5725)", () => {
  const withLabels = (labels: string[]) =>
    graphOf([
      { number: 340, milestone: null, dependsOn: [341, 342] },
      {
        number: 341,
        milestone: null,
        dependsOn: [340],
        requiresDeploymentOf: [342],
      },
      { number: 342, milestone: null, dependsOn: [340], labels },
    ]);
  const refused = withLabels(["needs-human"]);
  assertEquals([...orderingReleasable(refused, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(refused, REFUSED_LABELS).map((c) => c.members),
    [[340, 341, 342]],
  );

  // Positive control: a label work selection does not refuse keeps the node.
  assertEquals([...orderingReleasable(withLabels(["bug"]), REFUSED_LABELS)], [
    340,
  ]);
  assertEquals(detectDeploymentCycles(withLabels(["bug"]), REFUSED_LABELS), []);
});

Deno.test("orderingReleasable - a backtesting-routed member is left out of the graph the way needs-human is (Issue #5946)", () => {
  // The refused list is the one the production callers pass, so this pins
  // that the milestone scan inherits the backtesting refusal.
  const lowest = (labels: string[]) =>
    graphOf([
      { number: 340, milestone: null, dependsOn: [341], labels },
      {
        number: 341,
        milestone: null,
        dependsOn: [340],
        requiresDeploymentOf: [342],
      },
      { number: 342, milestone: null, dependsOn: [341] },
    ]);
  const routed = lowest(["backtesting"]);
  assertEquals([...orderingReleasable(routed, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(routed, REFUSED_LABELS).map((c) => c.members),
    [[340, 341, 342]],
  );
  // Control: the same issue without the label is released.
  assertEquals([...orderingReleasable(lowest(["bug"]), REFUSED_LABELS)], [340]);
  assertEquals(detectDeploymentCycles(lowest(["bug"]), REFUSED_LABELS), []);

  const nonLowest = (labels: string[]) =>
    graphOf([
      { number: 340, milestone: null, dependsOn: [341, 342] },
      {
        number: 341,
        milestone: null,
        dependsOn: [340],
        requiresDeploymentOf: [342],
      },
      { number: 342, milestone: null, dependsOn: [340], labels },
    ]);
  const routedMember = nonLowest(["backtesting"]);
  assertEquals([...orderingReleasable(routedMember, REFUSED_LABELS)], []);
  assertEquals(
    detectDeploymentCycles(routedMember, REFUSED_LABELS).map((c) => c.members),
    [[340, 341, 342]],
  );
  assertEquals(
    [...orderingReleasable(nonLowest(["bug"]), REFUSED_LABELS)],
    [340],
  );
});

Deno.test("orderingReleasable - a lowest member with a cross-repo dependency is not released (Issue #5725)", () => {
  const withExternal = (externalDependsOn: string[]) =>
    graphOf([
      { number: 340, milestone: null, dependsOn: [341], externalDependsOn },
      {
        number: 341,
        milestone: null,
        dependsOn: [340],
        requiresDeploymentOf: [342],
      },
      { number: 342, milestone: null, dependsOn: [341] },
    ]);
  // The scan does not read other repositories, so an unknown cross-repo
  // dependency is treated as blocking.
  const blocked = withExternal(["other/repo#7"]);
  assertEquals([...orderingReleasable(blocked, REFUSED_LABELS)], []);
  assertEquals(detectDeploymentCycles(blocked, REFUSED_LABELS).length, 1);

  // Positive control: without the cross-repo reference the member is released.
  assertEquals([...orderingReleasable(withExternal([]), REFUSED_LABELS)], [
    340,
  ]);
  assertEquals(detectDeploymentCycles(withExternal([]), REFUSED_LABELS), []);
});

Deno.test("detectOrderedCycles - a pure Depends on loop is released at its lowest member (Issue #4298)", () => {
  assertEquals(
    detectOrderedCycles(
      graphOf([
        { number: 30, milestone: null, dependsOn: [31] },
        { number: 31, milestone: null, dependsOn: [30] },
      ]),
      REFUSED_LABELS,
    ),
    [{
      members: [30, 31],
      edges: [
        { from: 30, to: 31, kind: "depends-on" },
        { from: 31, to: 30, kind: "depends-on" },
      ],
      released: 30,
    }],
  );
});

Deno.test("detectOrderedCycles - deployment loops, acyclic chains and held loops are not ordered (Issue #5725)", () => {
  // A deployment loop is left to detectDeploymentCycles.
  assertEquals(
    detectOrderedCycles(
      graphOf([
        { number: 340, milestone: null, dependsOn: [341] },
        {
          number: 341,
          milestone: null,
          dependsOn: [340],
          requiresDeploymentOf: [342],
        },
        { number: 342, milestone: null, dependsOn: [341] },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  // An acyclic chain has no loop at all.
  assertEquals(
    detectOrderedCycles(
      graphOf([
        { number: 30, milestone: null, dependsOn: [31] },
        { number: 31, milestone: null, dependsOn: [] },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  // The lowest member #350 waits on open #399 off the loop, so it is not
  // released. The ordering rule releases neither #351 nor #352 either, because
  // their cycle paths start at #350, so no member is released.
  assertEquals(
    detectOrderedCycles(
      graphOf([
        { number: 350, milestone: null, dependsOn: [351, 399] },
        { number: 351, milestone: null, dependsOn: [352] },
        { number: 352, milestone: null, dependsOn: [350] },
        { number: 399, milestone: null, dependsOn: [] },
      ]),
      REFUSED_LABELS,
    ),
    [],
  );
  // Positive control: without the off-loop wait, #350 is released.
  assertEquals(
    detectOrderedCycles(
      graphOf([
        { number: 350, milestone: null, dependsOn: [351] },
        { number: 351, milestone: null, dependsOn: [352] },
        { number: 352, milestone: null, dependsOn: [350] },
      ]),
      REFUSED_LABELS,
    ).map((c) => c.released),
    [350],
  );
});

Deno.test("orderingReleasable - a Depends on loop member held by a closed dependency in another open milestone is not released (Issue #2173)", () => {
  // #10 and #11 form a pure Depends on loop in milestone A. #10 also depends on
  // closed #5 in milestone B, which is still open and has not landed, so work
  // selection holds #10 and the ordering rule must not release it.
  const crossGraph = (
    overrides: Partial<MilestoneDependencyGraph> = {},
  ): MilestoneDependencyGraph => ({
    openIssues: [
      { number: 10, milestone: "A", dependsOn: [11, 5] },
      { number: 11, milestone: "A", dependsOn: [10] },
    ],
    closedDependencies: [{ number: 5, milestone: "B" }],
    openMilestones: new Set(["A", "B"]),
    ...overrides,
  });
  assertEquals([...orderingReleasable(crossGraph(), REFUSED_LABELS)], []);
  assertEquals(detectOrderedCycles(crossGraph(), REFUSED_LABELS), []);

  // Positive controls: each of these lifts the hold, so #10 is released.
  // A landed dependency does not hold.
  const landed = crossGraph({ landedDependencies: [5] });
  assertEquals([...orderingReleasable(landed, REFUSED_LABELS)], [10]);
  assertEquals(
    detectOrderedCycles(landed, REFUSED_LABELS).map((c) => c.released),
    [10],
  );
  // A milestone that is not open does not hold.
  const closedMilestone = crossGraph({ openMilestones: new Set(["A"]) });
  assertEquals([...orderingReleasable(closedMilestone, REFUSED_LABELS)], [10]);
  assertEquals(
    detectOrderedCycles(closedMilestone, REFUSED_LABELS).map((c) => c.released),
    [
      10,
    ],
  );
  // A dependency in the dependant's own milestone does not hold.
  const sameMilestone = crossGraph({
    closedDependencies: [{ number: 5, milestone: "A" }],
  });
  assertEquals([...orderingReleasable(sameMilestone, REFUSED_LABELS)], [10]);
  assertEquals(
    detectOrderedCycles(sameMilestone, REFUSED_LABELS).map((c) => c.released),
    [
      10,
    ],
  );
});

// ---- Graph built with the deployed-prerequisite lookup (Issue #5725) -------

Deno.test("buildMilestoneDependencyGraph - carries labels and cross-repo refs, and reports deployed prerequisites from the lookup (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: "Requires deployment of #10\nDepends on other/repo#7",
    milestone: "M",
    state: "OPEN",
    comments: [],
    labels: ["needs-human"],
  }]);
  const { log } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["M"],
    fake.gh,
    log,
    undefined,
    undefined,
    (n) => Promise.resolve(n === 10),
  );

  const issue = graph.openIssues[0]!;
  assertEquals(issue.labels, ["needs-human"]);
  assertEquals(issue.externalDependsOn, ["other/repo#7"]);
  assertEquals(issue.dependsOn, []);
  assertEquals(graph.closedDependencies, [{ number: 10, milestone: "M" }]);
  assertEquals(graph.deployedDependencies, [10]);
});

Deno.test("buildMilestoneDependencyGraph - a deployment lookup that throws leaves the prerequisite out and logs a warning (Issue #5725)", async () => {
  const fake = makeFake([{
    number: 20,
    body: "Requires deployment of #10",
    milestone: "M",
    state: "OPEN",
    comments: [],
  }]);
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["M"],
    fake.gh,
    log,
    undefined,
    undefined,
    () => Promise.reject(new Error("HTTP 502 Bad Gateway")),
  );

  assertEquals(graph.deployedDependencies, []);
  const warn = lines.find((l) =>
    l.level === "warn" && l.message.includes("#10")
  );
  assertStringIncludes(warn?.message ?? "", "HTTP 502 Bad Gateway");
});

// ---- Pure `Depends on` loops get one cycle-order record (Issue #5725) ------

/** The pure two-member loop #60 <-> #61, fresh on every call. */
function pureLoopIssues(): FakeIssue[] {
  return [
    {
      number: 60,
      body: "Depends on #61",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 61,
      body: "Depends on #60",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ];
}

const PURE_LOOP: StalledCycle = {
  members: [60, 61],
  edges: [
    { from: 60, to: 61, kind: "depends-on" },
    { from: 61, to: 60, kind: "depends-on" },
  ],
};

Deno.test("raiseDeadlockPartialRollups - a pure Depends on loop gets one cycle-order record on its lowest member, and a restart adds nothing (Issue #5725)", async () => {
  const fake = makeFake(pureLoopIssues());
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const lowest = fake.byNumber.get(60)!;
  assertEquals(lowest.comments.length, 1);
  const body = lowest.comments[0]!.body;
  assertMatch(
    body.split("\n")[0]!,
    /^<!-- vibe-deadlock-recovery fingerprint="[0-9a-f]{12}" action="cycle-order" -->$/,
  );
  assertStringIncludes(body, "- #60 depends on #61");
  assertStringIncludes(body, "- #61 depends on #60");
  assertEquals([...new Set(body.match(/#\d+/g))].sort(), ["#60", "#61"]);
  assertStringIncludes(
    body,
    "#60 is the member to work first: the other members wait on it as ordinary dependencies",
  );
  assertStringIncludes(
    body,
    "Work selection picks it up only when it is otherwise claimable (for example, it carries a pickup label and is unassigned).",
  );
  assertEquals(fake.byNumber.get(61)!.comments, []);
  for (const n of [60, 61]) {
    const issue = fake.byNumber.get(n)!;
    assertEquals([issue.milestone, issue.body, issue.state], [
      null,
      `Depends on #${n === 60 ? 61 : 60}`,
      "OPEN",
    ]);
  }
  assertEquals(fake.prs.length, 0);
  assertEquals(
    lines.some((l) =>
      l.message.startsWith("Recorded the ordering of the loop <#60, #61>") &&
      l.message.includes("the ordering rule puts #60 first")
    ),
    true,
  );

  const recorded = snapshot(fake);
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(snapshot(fake), recorded);
  assertEquals(
    lines.some((l) =>
      l.message.includes("Ordering of the loop <#60, #61>") &&
      l.message.includes("already recorded")
    ),
    true,
  );
});

Deno.test("raiseDeadlockPartialRollups - an unreadable comment thread is logged for a pure Depends on loop and posts nothing (Issue #5725)", async () => {
  const fake = makeFake(pureLoopIssues());
  fake.state.failComments = true;
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(60)!.comments, []);
  assertEquals(fake.byNumber.get(61)!.comments, []);
  const warn = lines.find((l) =>
    l.level === "warn" &&
    l.message.includes("could not record the ordering of the loop <#60, #61>")
  );
  assertStringIncludes(warn?.message ?? "", "comments unavailable");
});

Deno.test("raiseDeadlockPartialRollups - a non-JSON comment payload is logged for a pure Depends on loop and posts nothing (Issue #5725)", async () => {
  const fake = makeFake(pureLoopIssues());
  fake.state.commentsRaw = "<html>502 Bad Gateway</html>";
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  assertEquals(fake.byNumber.get(60)!.comments, []);
  assertEquals(fake.byNumber.get(61)!.comments, []);
  const warn = lines.find((l) =>
    l.level === "warn" &&
    l.message.includes("could not record the ordering of the loop <#60, #61>")
  );
  assertStringIncludes(warn?.message ?? "", "JSON");
});

Deno.test("raiseDeadlockPartialRollups - a changed released member writes the new record on the same lowest member, and an unchanged scan adds nothing (Issue #5725)", async () => {
  // #60 -> #61 -> #62 -> #60 and #61 <-> #62: one loop of two rings. While #60
  // carries a refused label it is not a graph node, so #61 is the released
  // member; once the label goes, #60 is the lowest member and is released.
  const fake = makeFake([
    {
      number: 60,
      body: "Depends on #61",
      milestone: null,
      state: "OPEN",
      comments: [],
      labels: ["needs-human"],
    },
    {
      number: 61,
      body: "Depends on #62",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 62,
      body: "Depends on #61\nDepends on #60",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ]);
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const lowest = fake.byNumber.get(60)!;
  assertEquals(lowest.comments.length, 1);
  assertStringIncludes(
    lowest.comments[0]!.body,
    "#61 is the member to work first",
  );
  assertEquals(fake.byNumber.get(61)!.comments, []);
  assertEquals(fake.byNumber.get(62)!.comments, []);
  assertEquals(
    lines.some((l) =>
      l.message.includes("the ordering rule puts #61 first, recorded on #60")
    ),
    true,
  );

  // The released member changes while the loop does not.
  lowest.labels = [];
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(lowest.comments.length, 2);
  assertStringIncludes(
    lowest.comments[1]!.body,
    "#60 is the member to work first",
  );
  assertEquals(fake.byNumber.get(61)!.comments, []);
  assertEquals(fake.byNumber.get(62)!.comments, []);

  const recorded = snapshot(fake);
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(snapshot(fake), recorded);
});

Deno.test("raiseDeadlockPartialRollups - two concurrent scans settle to one cycle-order record (Issue #5725)", async () => {
  const fake = makeFake(pureLoopIssues());
  fake.state.commentBarrier = 2;
  const { log } = capture();
  await Promise.all([
    raiseDeadlockPartialRollups(options(fake.gh, log)),
    raiseDeadlockPartialRollups(options(fake.gh, log)),
  ]);

  const lowest = fake.byNumber.get(60)!;
  assertEquals(lowest.comments.length, 1);
  assertMatch(lowest.comments[0]!.body.split("\n")[0]!, /action="cycle-order"/);
  assertEquals(fake.byNumber.get(61)!.comments, []);
});

Deno.test("raiseDeadlockPartialRollups - a changed loop writes a new cycle-order record and keeps the old one (Issue #5725)", async () => {
  const fake = makeFake(pureLoopIssues());
  const { log } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));
  assertEquals(fake.byNumber.get(60)!.comments.length, 1);

  // Grow the loop: #61 now waits on #62, which waits on #60.
  fake.byNumber.get(61)!.body = "Depends on #62";
  fake.byNumber.set(62, {
    number: 62,
    body: "Depends on #60",
    milestone: null,
    state: "OPEN",
    comments: [],
  });
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const records = fake.byNumber.get(60)!.comments.map((c) =>
    parseRecoveryMarker(c.body)
  );
  assertEquals(records.map((r) => r?.action), [
    "cycle-order",
    "cycle-order",
  ]);
  assertEquals(records[0]?.fingerprint === records[1]?.fingerprint, false);
  assertEquals(fake.byNumber.get(61)!.comments, []);
  assertEquals(fake.byNumber.get(62)!.comments, []);
});

Deno.test("raiseDeadlockPartialRollups - a cycle-order marker quoted by an untrusted author does not suppress the record (Issue #5725)", async () => {
  const fp = await blockerFingerprint(
    orderedCycleCanonical({ ...PURE_LOOP, released: 60 }),
  );
  const issues = pureLoopIssues();
  issues[0]!.comments.push({
    author: "mallory",
    body: recoveryMarker(fp, "cycle-order"),
  });
  const fake = makeFake(issues);
  const { log } = capture();
  await raiseDeadlockPartialRollups(options(fake.gh, log));

  const lowest = fake.byNumber.get(60)!;
  assertEquals(lowest.comments.map((c) => c.author), ["mallory", "bot"]);
  assertEquals(
    parseRecoveryMarker(lowest.comments[1]!.body)?.action,
    "cycle-order",
  );
});

// ---- Deployment loops whose lowest member has a closed prerequisite (Issue #5725)

const DEPLOYED_SHA = "5555555555555555555555555555555555555e55";

/**
 * The loop #30 <-> #40: #30 and #40 depend on each other (so the ordering rule
 * can release #30), #40 also requires deployment of open #30, and the lowest
 * member #30 requires deployment of the closed prerequisite #10.
 */
function deploymentLoopIssues(): FakeIssue[] {
  return [
    {
      number: 30,
      body: "Depends on #40\n\nRequires deployment of #10",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 40,
      body: "Depends on #30\n\nRequires deployment of #30",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ];
}

Deno.test("raiseDeadlockPartialRollups - a deployment loop whose lowest member awaits production deployment posts no owner question (Issue #5725)", async () => {
  const fake = makeFake(deploymentLoopIssues());
  const { log } = capture();
  await raiseDeadlockPartialRollups({
    ...options(fake.gh, log),
    openMilestones: [],
  });

  assertEquals(fake.byNumber.get(30)!.comments, []);
  assertEquals(fake.byNumber.get(40)!.comments, []);
});

Deno.test("raiseDeadlockPartialRollups - a deployment loop whose lowest member's prerequisite is in a successful production deployment gets no owner question (Issue #5725)", async () => {
  const fake = makeFake(deploymentLoopIssues());
  fake.state.productionDeployment = { sha: DEPLOYED_SHA, status: "success" };
  fake.state.compareStatus.set(
    `repos/${REPO}/compare/main...${DEPLOYED_SHA}`,
    "behind",
  );
  fake.state.compareStatus.set(
    `repos/${REPO}/compare/${DEPLOYED_SHA}...${M_TIP}`,
    "behind",
  );
  const { log } = capture();
  await raiseDeadlockPartialRollups({
    ...options(fake.gh, log),
    openMilestones: [],
  });

  assertEquals(fake.byNumber.get(30)!.comments, []);
  assertEquals(fake.byNumber.get(40)!.comments, []);
});

// ---- Cross-repo dependency state (Issue #5725) -----------------------------

function externalRefIssue(body: string): FakeIssue {
  return {
    number: 20,
    body,
    milestone: null,
    state: "OPEN",
    comments: [],
  };
}

Deno.test("buildMilestoneDependencyGraph - a closed cross-repo dependency is dropped, an open one kept, and each ref is read once (Issue #5725)", async () => {
  const fake = makeFake([
    externalRefIssue("Depends on other/repo#7\nDepends on other/repo#8"),
    {
      ...externalRefIssue("Depends on other/repo#7"),
      number: 21,
    },
  ]);
  fake.state.externalStates.set("repos/other/repo/issues/7", "closed");
  fake.state.externalStates.set("repos/other/repo/issues/8", "open");
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    [],
    async (args) => {
      const answer = await fake.gh(args);
      if (args[1] === "repos/other/repo/issues/7") {
        fake.state.externalStates.set(args[1], "open");
      }
      return answer;
    },
    log,
    undefined,
    undefined,
    undefined,
    ["other/repo"],
    ["alice"],
  );

  assertEquals(graph.openIssues.map((i) => i.externalDependsOn), [
    ["other/repo#8"],
    [],
  ]);
  assertEquals(lines.filter((l) => l.level === "warn"), []);
});

Deno.test("buildMilestoneDependencyGraph - an unreadable cross-repo dependency is kept and warned about with its cause (Issue #5725)", async () => {
  const fake = makeFake([externalRefIssue("Depends on other/repo#9")]);
  fake.state.externalStates.set(
    "repos/other/repo/issues/9",
    new Error("gh: HTTP 403 forbidden"),
  );
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    [],
    fake.gh,
    log,
    undefined,
    undefined,
    undefined,
    ["other/repo"],
    ["alice"],
  );

  assertEquals(graph.openIssues[0]!.externalDependsOn, ["other/repo#9"]);
  const warns = lines.filter((l) => l.level === "warn");
  assertEquals(warns.length, 1);
  assertStringIncludes(warns[0]!.message, "other/repo#9");
  assertStringIncludes(warns[0]!.message, "HTTP 403 forbidden");
});

Deno.test("buildMilestoneDependencyGraph - no cross-repo lookup is made when no issue has a cross-repo dependency (Issue #5725)", async () => {
  const fake = makeFake([externalRefIssue("Depends on #20")]);
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(REPO, [], fake.gh, log);
  assertEquals(graph.openIssues[0]!.externalDependsOn, []);
  assertEquals(graph.openIssues[0]!.dependsOn, [20]);
  assertEquals(lines.filter((l) => l.level === "warn"), []);
});

Deno.test("buildMilestoneDependencyGraph - a cross-repo dependency on an unmonitored repository is kept without a read, and a monitored one is still read (Issue #5725)", async () => {
  const fake = makeFake([
    externalRefIssue(
      "Depends on stranger/repo#5\nDepends on other/repo#7",
    ),
  ]);
  fake.state.externalStates.set("repos/stranger/repo/issues/5", "closed");
  fake.state.externalStates.set("repos/other/repo/issues/7", "closed");
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    [],
    fake.gh,
    log,
    undefined,
    undefined,
    undefined,
    [REPO, "other/repo"],
    ["alice"],
  );

  assertEquals(graph.openIssues[0]!.externalDependsOn, ["stranger/repo#5"]);
  assertEquals(lines.filter((l) => l.level === "warn"), []);
});

Deno.test("buildMilestoneDependencyGraph - cross-repo state reads stop at the per-pass cap, and the rest stay blocking with one warn line (Issue #5725)", async () => {
  const total = MAX_CROSS_REPO_STATE_READS + 2;
  const refs = Array.from({ length: total }, (_, i) => i + 1);
  const fake = makeFake([
    externalRefIssue(refs.map((n) => `Depends on other/repo#${n}`).join("\n")),
  ]);
  for (const n of refs) {
    fake.state.externalStates.set(`repos/other/repo/issues/${n}`, "closed");
  }
  const { log, lines } = capture();
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    [],
    fake.gh,
    log,
    undefined,
    undefined,
    undefined,
    ["other/repo"],
    ["alice"],
  );

  assertEquals(graph.openIssues[0]!.externalDependsOn, [
    `other/repo#${total - 1}`,
    `other/repo#${total}`,
  ]);
  const warns = lines.filter((l) => l.level === "warn");
  assertEquals(warns.length, 1);
  assertStringIncludes(
    warns[0]!.message,
    `other/repo#${total - 1}, other/repo#${total}`,
  );
});

function externalLoopIssues(): FakeIssue[] {
  return [
    {
      number: 30,
      body: "Depends on #40\nDepends on other/repo#7",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 40,
      body: "Depends on #30\n\nRequires deployment of #30",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ];
}

Deno.test("raiseDeadlockPartialRollups - a deployment loop waits without an owner question for an open cross-repo issue (Issue #5725)", async () => {
  const closed = makeFake(externalLoopIssues());
  closed.state.externalStates.set("repos/other/repo/issues/7", "closed");
  const closedLog = capture();
  await raiseDeadlockPartialRollups({
    ...options(closed.gh, closedLog.log),
    openMilestones: [],
  });
  assertEquals(closed.byNumber.get(30)!.comments, []);
  assertEquals(closed.byNumber.get(40)!.comments, []);

  const open = makeFake(externalLoopIssues());
  open.state.externalStates.set("repos/other/repo/issues/7", "open");
  const openLog = capture();
  await raiseDeadlockPartialRollups({
    ...options(open.gh, openLog.log),
    openMilestones: [],
  });
  assertEquals(open.byNumber.get(30)!.comments, []);
  assertEquals(open.byNumber.get(40)!.comments, []);
});

function strangerLoopIssues(): FakeIssue[] {
  return externalLoopIssues().map((issue) => ({
    ...issue,
    body: issue.body.replace("other/repo#7", "stranger/repo#7"),
  }));
}

Deno.test("raiseDeadlockPartialRollups - an unmonitored cross-repo dependency is never read, and the comments are the same whether it is open or closed (Issue #5725)", async () => {
  const posted: string[][] = [];
  for (const state of ["open", "closed"]) {
    const fake = makeFake(strangerLoopIssues());
    fake.state.externalStates.set("repos/stranger/repo/issues/7", state);
    const { log, lines } = capture();
    await raiseDeadlockPartialRollups({
      ...options(fake.gh, log),
      openMilestones: [],
    });
    assertEquals(lines.filter((l) => l.level === "warn"), []);
    posted.push(
      [30, 40].flatMap((n) =>
        fake.byNumber.get(n)!.comments.map((c) => `#${n} ${c.body}`)
      ),
    );
  }
  assertEquals(posted[0], posted[1]);
  assertEquals(posted[0], []);
});

// ---- Refused labels reach the scan (Issue #5725) ---------------------------

Deno.test("raiseDeadlockPartialRollups - the configured refused labels decide which loop member is ordered first (Issue #5725)", async () => {
  const issues = (): FakeIssue[] => [
    {
      number: 60,
      body: "Depends on #61",
      milestone: null,
      state: "OPEN",
      comments: [],
      labels: ["on-hold"],
    },
    {
      number: 61,
      body: "Depends on #62",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
    {
      number: 62,
      body: "Depends on #61\nDepends on #60",
      milestone: null,
      state: "OPEN",
      comments: [],
    },
  ];

  const refused = makeFake(issues());
  await raiseDeadlockPartialRollups({
    ...options(refused.gh, capture().log),
    refusedLabels: ["on-hold"],
  });
  // The record sits on the loop's lowest member and names the released one.
  const refusedRecord = refused.byNumber.get(60)!.comments;
  assertEquals(refusedRecord.length, 1);
  assertStringIncludes(
    refusedRecord[0]!.body,
    "#61 is the member to work first",
  );

  const control = makeFake(issues());
  await raiseDeadlockPartialRollups({
    ...options(control.gh, capture().log),
    refusedLabels: [],
  });
  const controlRecord = control.byNumber.get(60)!.comments;
  assertEquals(controlRecord.length, 1);
  assertStringIncludes(
    controlRecord[0]!.body,
    "#60 is the member to work first",
  );
});

Deno.test("untrusted issue references cannot use monitored repository state to change recovery comments", async () => {
  for (
    const state of ["open", "closed", new Error("private lookup forbidden")]
  ) {
    const issues = externalLoopIssues();
    issues[0]!.author = "mallory";
    const fake = makeFake(issues);
    fake.state.externalStates.set("repos/other/repo/issues/7", state);
    const { log, lines } = capture();
    await raiseDeadlockPartialRollups({
      ...options(fake.gh, log),
      openMilestones: [],
    });
    assertEquals(fake.byNumber.get(30)!.comments, []);
    assertEquals(fake.byNumber.get(40)!.comments, []);
    assertEquals(lines.filter((l) => l.level === "warn"), []);
  }
});

Deno.test("failed deployment evidence lookup does not ask the owner to remove a prerequisite", async () => {
  const fake = makeFake(deploymentLoopIssues());
  const { log } = capture();
  await raiseDeadlockPartialRollups({
    ...options(
      (args) =>
        args[0] === "api" && args[1]?.includes("/deployments?")
          ? Promise.reject(new Error("HTTP 502"))
          : fake.gh(args),
      log,
    ),
    openMilestones: [],
  });
  assertEquals(fake.byNumber.get(30)!.comments, []);
  assertEquals(fake.byNumber.get(40)!.comments, []);
});

Deno.test("raiseDeadlockPartialRollups waits without an owner question when a trusted external reference is unreadable", async () => {
  const fake = makeFake(externalLoopIssues());
  fake.state.externalStates.set(
    "repos/other/repo/issues/7",
    new Error("HTTP 502"),
  );
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups({
    ...options(fake.gh, log),
    openMilestones: [],
  });
  assertEquals(fake.byNumber.get(30)!.comments, []);
  assertEquals(fake.byNumber.get(40)!.comments, []);
  assert(lines.some((l) => l.message.includes("HTTP 502")));
  assert(lines.some((l) => l.message.includes("rechecking next scan")));
});

Deno.test("raiseDeadlockPartialRollups waits without an owner question for a reference beyond the read cap", async () => {
  const issues = externalLoopIssues();
  const refs = Array.from(
    { length: MAX_CROSS_REPO_STATE_READS + 1 },
    (_, i) => i + 1,
  );
  issues[0]!.body = [
    "Depends on #40",
    ...refs.map((n) => `Depends on other/repo#${n}`),
  ].join("\n");
  const fake = makeFake(issues);
  for (const n of refs) {
    fake.state.externalStates.set(`repos/other/repo/issues/${n}`, "closed");
  }
  const { log, lines } = capture();
  await raiseDeadlockPartialRollups({
    ...options(fake.gh, log),
    openMilestones: [],
  });
  assertEquals(fake.byNumber.get(30)!.comments, []);
  assertEquals(fake.byNumber.get(40)!.comments, []);
  assert(
    lines.some((l) =>
      l.message.includes("blocking without a read") &&
      l.message.includes(`other/repo#${refs.at(-1)}`)
    ),
  );
  assert(lines.some((l) => l.message.includes("rechecking next scan")));
});
