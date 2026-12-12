/**
 * Direct lookup of dependency numbers the issue listings omit (Issue #4327).
 *
 * Issues and pull requests share numbers. A merged or closed pull request
 * is a landed dependency and must not be warned about. A number that does
 * not exist is still warned about, once per cycle.
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  buildMilestoneDependencyGraph,
  raiseDeadlockPartialRollups,
} from "../lib/milestone_deadlock_rollup.ts";
import { collectDeployedPrerequisites } from "../lib/dependency_landed.ts";
import { partialRollupMarker } from "../lib/milestone_partial_rollup.ts";

const REPO = "owner/repo";

interface Logged {
  message: string;
  level?: string;
}

function openIssue(number: number, body: string, milestone = "Crates API") {
  return {
    number,
    title: `Issue #${number}`,
    assignees: [],
    labels: [],
    createdAt: "2024-01-01T00:00:00Z",
    milestone: { title: milestone },
    author: { login: "alice" },
    url: `https://github.com/${REPO}/issues/${number}`,
    body,
  };
}

function captureLog(): {
  log: (message: string, level?: string) => void;
  lines: Logged[];
} {
  const lines: Logged[] = [];
  return {
    lines,
    log(message: string, level?: string) {
      lines.push(level === undefined ? { message } : { message, level });
    },
  };
}

function scriptedGh(
  open: unknown[],
  closed: unknown[],
  onLookup: (number: number) => Promise<string>,
): { gh: (args: string[]) => Promise<string>; calls: string[][] } {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list" && args.includes("open")) {
      return Promise.resolve(JSON.stringify(open));
    }
    if (args[0] === "issue" && args[1] === "list" && args.includes("closed")) {
      return Promise.resolve(JSON.stringify(closed));
    }
    if (args[0] === "api") {
      const path = args[1] ?? "";
      const prefix = `repos/${REPO}/issues/`;
      if (!path.startsWith(prefix)) {
        return Promise.reject(new Error(`unexpected api path ${path}`));
      }
      return onLookup(Number(path.slice(prefix.length)));
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls };
}

function apiCalls(calls: string[][]): string[][] {
  return calls.filter((args) => args[0] === "api");
}

Deno.test("buildMilestoneDependencyGraph - a merged or closed pull request missing from the listings is landed, with no warning", async () => {
  const { gh, calls } = scriptedGh(
    [
      openIssue(1, "Depends on #4106"),
      openIssue(2, "Depends on #4107"),
    ],
    [],
    (number) => {
      if (number === 4106) {
        return Promise.resolve(JSON.stringify({
          number: 4106,
          state: "closed",
          milestone: { title: "Web src" },
          pull_request: { merged_at: "2026-01-02T00:00:00Z" },
        }));
      }
      if (number === 4107) {
        return Promise.resolve(JSON.stringify({
          number: 4107,
          state: "closed",
          milestone: { title: "Web src" },
          pull_request: { merged_at: null },
        }));
      }
      return Promise.reject(new Error(`unexpected lookup #${number}`));
    },
  );
  const { log, lines } = captureLog();

  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["Crates API", "Web src"],
    gh,
    log,
  );

  assertEquals(
    graph.openIssues.map((issue) => issue.dependsOn),
    [[4106], [4107]],
  );
  assertEquals(graph.landedDependencies, [4106, 4107]);
  assertEquals(graph.closedDependencies, []);
  assertEquals(lines, []);
  assertEquals(apiCalls(calls), [
    ["api", `repos/${REPO}/issues/4106`],
    ["api", `repos/${REPO}/issues/4107`],
  ]);
});

Deno.test("buildMilestoneDependencyGraph - a number that does not exist is warned about once per cycle", async () => {
  const { gh } = scriptedGh(
    [
      openIssue(1, "Depends on #4106"),
      openIssue(2, "Depends on #9999"),
    ],
    [],
    () => Promise.reject(new Error("gh: Not Found (HTTP 404)")),
  );
  const { log, lines } = captureLog();
  const expected = {
    message: "milestone deadlock detection could not resolve #4106, #9999 in " +
      "owner/repo — not in the open listing, the recent closed listing, " +
      "or a direct issue lookup",
    level: "warn",
  };

  await buildMilestoneDependencyGraph(REPO, ["Crates API"], gh, log);
  await buildMilestoneDependencyGraph(REPO, ["Crates API"], gh, log);

  assertEquals(lines, [expected, expected]);
  assertEquals(lines[0]?.message.includes("WARNING:"), false);
  assertEquals(lines[0]?.message.includes("ERROR:"), false);
});

Deno.test("buildMilestoneDependencyGraph - a closed issue missing from the recent listing keeps its milestone", async () => {
  const { gh, calls } = scriptedGh(
    [openIssue(1, "Depends on #50")],
    [],
    (number) => {
      assertEquals(number, 50);
      return Promise.resolve(JSON.stringify({
        number: 50,
        state: "closed",
        milestone: { title: "Web src" },
      }));
    },
  );
  const { log, lines } = captureLog();

  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["Web src"],
    gh,
    log,
  );

  assertEquals(graph.closedDependencies, [{
    number: 50,
    milestone: "Web src",
  }]);
  assertEquals(graph.landedDependencies, []);
  assertEquals(lines, []);
  assertEquals(apiCalls(calls), [["api", `repos/${REPO}/issues/50`]]);
});

Deno.test("buildMilestoneDependencyGraph - an open pull request is resolved and not warned about", async () => {
  const { gh } = scriptedGh(
    [openIssue(1, "Depends on #4106")],
    [],
    () =>
      Promise.resolve(JSON.stringify({
        number: 4106,
        state: "open",
        milestone: null,
        pull_request: { merged_at: null },
      })),
  );
  const { log, lines } = captureLog();

  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["Crates API"],
    gh,
    log,
  );

  assertEquals(graph.landedDependencies, []);
  assertEquals(graph.closedDependencies, []);
  assertEquals(lines, []);
});

Deno.test("buildMilestoneDependencyGraph - a closed listing hit is not looked up again", async () => {
  const { gh, calls } = scriptedGh(
    [openIssue(1, "Depends on #50")],
    [{
      number: 50,
      title: "Closed",
      milestone: { title: "Web src" },
      updatedAt: "2024-01-01T00:00:00Z",
    }],
    () => Promise.reject(new Error("direct lookup should not run")),
  );
  const { log, lines } = captureLog();

  const graph = await buildMilestoneDependencyGraph(
    REPO,
    ["Web src"],
    gh,
    log,
  );

  assertEquals(graph.closedDependencies, [{
    number: 50,
    milestone: "Web src",
  }]);
  assertEquals(graph.landedDependencies, []);
  assertEquals(lines, []);
  assertEquals(apiCalls(calls), []);
});

Deno.test("buildMilestoneDependencyGraph - a direct lookup failure that is not a missing number fails loud", async () => {
  const { gh } = scriptedGh(
    [openIssue(1, "Depends on #4106")],
    [],
    () => Promise.reject(new Error("gh: API rate limit exceeded (HTTP 403)")),
  );
  const { log } = captureLog();

  const error = await assertRejects(
    () => buildMilestoneDependencyGraph(REPO, ["Crates API"], gh, log),
    Error,
    "#4106",
  );
  assertStringIncludes(error.message, "API rate limit exceeded");
});

Deno.test("buildMilestoneDependencyGraph - a direct lookup with no milestone field fails loud", async () => {
  const { gh } = scriptedGh(
    [openIssue(1, "Depends on #4106")],
    [],
    () => Promise.resolve(JSON.stringify({ number: 4106, state: "closed" })),
  );
  const { log } = captureLog();

  const error = await assertRejects(
    () => buildMilestoneDependencyGraph(REPO, ["Crates API"], gh, log),
    Error,
    "milestone",
  );
  assertStringIncludes(error.message, "#4106");
});

Deno.test("buildMilestoneDependencyGraph - a direct lookup that is not JSON fails loud", async () => {
  const { gh } = scriptedGh(
    [openIssue(1, "Depends on #4106")],
    [],
    () => Promise.resolve("not-json"),
  );
  const { log } = captureLog();

  await assertRejects(
    () => buildMilestoneDependencyGraph(REPO, ["Crates API"], gh, log),
    Error,
    "invalid JSON",
  );
});

Deno.test("buildMilestoneDependencyGraph - a deployment prerequisite is read and resolved through the closed listing (Issue #5725)", async () => {
  const { gh } = scriptedGh(
    [openIssue(20, "Requires deployment of #10", "M")],
    [{
      number: 10,
      title: "Closed",
      milestone: { title: "M" },
      updatedAt: "2024-01-01T00:00:00Z",
    }],
    () => Promise.reject(new Error("direct lookup should not run")),
  );
  const { log, lines } = captureLog();

  const graph = await buildMilestoneDependencyGraph(REPO, ["M"], gh, log);

  assertEquals(graph.openIssues, [{
    number: 20,
    milestone: "M",
    dependsOn: [],
    requiresDeploymentOf: [10],
    labels: [],
    externalDependsOn: [],
  }]);
  assertEquals(graph.closedDependencies, [{ number: 10, milestone: "M" }]);
  assertEquals(graph.landedDependencies, []);
  assertEquals(lines, []);
});

/** A fake `gh` for one same-milestone deployment deadlock: V=20 in "M"
 * requires deployment of closed #10 in "M", and "M" has a milestone branch
 * with no partial rollup yet. It models the partial rollup's ref, compare,
 * PR list, PR create, auto-merge arming, and the verification issue's state. */
const M_BRANCH = "milestone/m";
const M_TIP = "abcdef1234567890abcdef1234567890abcdef12";
const M_SNAPSHOT = "partial-rollup/m-abcdef1";
const M_PR_URL = `https://github.com/${REPO}/pull/500`;

interface FakeRollupPr {
  number: number;
  headRefName: string;
  body: string;
  state: "OPEN" | "MERGED";
  armed: boolean;
  author: { login: string };
}

function deploymentGh(): {
  gh: (args: string[]) => Promise<string>;
  prs: FakeRollupPr[];
  delivery: { merged: boolean; deployed: boolean };
  advanceTip: () => void;
  verification: { state: "OPEN" | "CLOSED"; body: string; milestone: string };
  armCreatedPr: (url: string, snapshot: string) => Promise<void>;
} {
  const verification: {
    state: "OPEN" | "CLOSED";
    body: string;
    milestone: string;
  } = {
    state: "OPEN",
    body: "Requires deployment of #10",
    milestone: "M",
  };
  const prs: FakeRollupPr[] = [];
  const delivery = { merged: false, deployed: false };
  const refs = new Map<string, string>([[M_BRANCH, M_TIP]]);
  const gh = (args: string[]): Promise<string> => {
    const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
    if (args[0] === "issue" && args[1] === "list" && args.includes("open")) {
      return Promise.resolve(
        JSON.stringify(
          verification.state === "OPEN"
            ? [
              openIssue(20, verification.body, verification.milestone),
              openIssue(30, "", verification.milestone),
            ]
            : [],
        ),
      );
    }
    if (args[0] === "issue" && args[2] === "20") {
      if (args[1] === "close") verification.state = "CLOSED";
      if (args[1] === "edit" && args.includes("--body")) {
        verification.body = flag("--body");
      }
      if (args[1] === "edit" && args.includes("--milestone")) {
        verification.milestone = flag("--milestone");
      }
      return Promise.resolve("");
    }
    if (args[0] === "issue" && args[1] === "list" && args.includes("closed")) {
      return Promise.resolve(JSON.stringify([{
        number: 10,
        title: "Closed",
        milestone: { title: "M" },
        updatedAt: "2024-01-01T00:00:00Z",
      }]));
    }
    if (args[0] === "pr" && args[1] === "list") {
      const state = flag("--state").toUpperCase();
      const marker = partialRollupMarker("M");
      return Promise.resolve(JSON.stringify(
        prs.filter((pr) => pr.state === state && pr.body.includes(marker)),
      ));
    }
    if (args[0] === "pr" && args[1] === "create") {
      const number = 500 + prs.length;
      prs.push({
        number,
        headRefName: flag("--head"),
        body: flag("--body"),
        state: "OPEN",
        armed: false,
        author: { login: "bot" },
      });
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
                nodes: [{
                  merged: true,
                  mergeCommit: { oid: M_TIP },
                }],
              },
            },
          },
        },
      }));
    }
    if (args[0] === "api" && path === `repos/${REPO}`) {
      return Promise.resolve("main");
    }
    if (args[0] === "api" && path === `repos/${REPO}/issues/10`) {
      return Promise.resolve("closed");
    }
    if (args[0] === "api" && path.includes("/deployments?")) {
      return Promise.resolve(JSON.stringify(
        delivery.deployed
          ? [{
            id: 1,
            sha: M_TIP,
            environment: "production",
            production_environment: true,
          }]
          : [],
      ));
    }
    if (args[0] === "api" && path.includes("/deployments/1/statuses")) {
      return Promise.resolve(JSON.stringify([{ state: "success" }]));
    }
    if (args[0] === "api" && path.includes("/git/ref/heads/")) {
      const sha = refs.get(path.split("/git/ref/heads/")[1] ?? "");
      return sha
        ? Promise.resolve(`${sha}\n`)
        : Promise.reject(new Error("Not Found (HTTP 404)"));
    }
    if (args[0] === "api" && path.includes("/compare/")) {
      if (args.includes(".status")) {
        return Promise.resolve(delivery.merged ? "behind" : "ahead");
      }
      return Promise.resolve(
        JSON.stringify({ behind_by: 0, ahead_by: 3, files: 5 }),
      );
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
  return {
    gh,
    prs,
    delivery,
    advanceTip: () => {
      refs.set(M_BRANCH, "1234567890abcdef1234567890abcdef12345678");
    },
    verification,
    armCreatedPr: (url, snapshot) => {
      const pr = prs.find((pr) =>
        url === `https://github.com/${REPO}/pull/${pr.number}` &&
        snapshot === pr.headRefName
      );
      if (!pr) return Promise.reject(new Error("PR does not exist"));
      pr.armed = true;
      return Promise.resolve();
    },
  };
}

function raiseOptions(
  gh: (args: string[]) => Promise<string>,
  log: (message: string, level?: string) => void,
  armCreatedPr: ReturnType<typeof deploymentGh>["armCreatedPr"],
) {
  return {
    refusedLabels: [
      "needs-revision",
      "refine-issue",
      "planning",
      "question",
      "needs-human",
    ],
    monitoredRepos: [REPO],
    repo: REPO,
    defaultBranch: "main",
    openMilestones: ["M"],
    ghCommandFn: gh,
    log,
    authorOptions: { fleetAuthors: ["bot"] },
    armCreatedPr,
    readDeliveredIssues: () => Promise.resolve([]),
  };
}

function assertPersistedDeploymentRollup(
  fake: ReturnType<typeof deploymentGh>,
): void {
  assertEquals(
    fake.prs.map(({ number, headRefName, state, armed }) => ({
      number,
      headRefName,
      state,
      armed,
    })),
    [{
      number: 500,
      headRefName: M_SNAPSHOT,
      state: "OPEN",
      armed: true,
    }],
  );
  assertStringIncludes(fake.prs[0]!.body, partialRollupMarker("M"));
  assertEquals(fake.verification, {
    state: "OPEN",
    body: "Requires deployment of #10",
    milestone: "M",
  });
}

Deno.test("raiseDeadlockPartialRollups - a same-milestone deployment deadlock raises one partial rollup for M (Issue #5725)", async () => {
  const fake = deploymentGh();
  const { log, lines } = captureLog();

  await raiseDeadlockPartialRollups(
    raiseOptions(fake.gh, log, fake.armCreatedPr),
  );

  assertPersistedDeploymentRollup(fake);
  assertEquals(lines, [
    {
      message:
        `Milestone deployment deadlock in ${REPO}: #20 requires deployment ` +
        "of #10, merged into 'M' but not yet on the default branch; 'M' " +
        "waits on open issue(s) #20 (Issue #5725)",
      level: "warn",
    },
    {
      message: `Partial rollup PR raised for 'M' in ${REPO}: ${M_PR_URL} ` +
        `(snapshot ${M_SNAPSHOT})`,
    },
  ]);
  assertStringIncludes(lines[0]?.message ?? "", `in ${REPO}: #20 requires`);
  assertStringIncludes(lines[0]?.message ?? "", "requires deployment of #10");
});

Deno.test("raiseDeadlockPartialRollups - a second scan with the PR already open creates nothing and never touches issue V (Issue #5725)", async () => {
  const fake = deploymentGh();
  const first = captureLog();
  const second = captureLog();

  await raiseDeadlockPartialRollups(
    raiseOptions(fake.gh, first.log, fake.armCreatedPr),
  );
  await raiseDeadlockPartialRollups(
    raiseOptions(fake.gh, second.log, fake.armCreatedPr),
  );

  assertPersistedDeploymentRollup(fake);
  assertEquals(second.lines, [
    {
      message:
        `Milestone deployment deadlock in ${REPO}: #20 requires deployment ` +
        "of #10, merged into 'M' but not yet on the default branch; 'M' " +
        "waits on open issue(s) #20 (Issue #5725)",
      level: "warn",
    },
    {
      message: `Partial rollup for 'M' in ${REPO} already open: PR #500 ` +
        `(snapshot ${M_SNAPSHOT})`,
    },
  ]);
});

Deno.test("raiseDeadlockPartialRollups - merged prerequisite never triggers another rollup while waiting for or after deployment", async () => {
  const fake = deploymentGh();
  const { log } = captureLog();
  const options = raiseOptions(fake.gh, log, fake.armCreatedPr);
  await raiseDeadlockPartialRollups(options);
  assertPersistedDeploymentRollup(fake);
  fake.prs[0]!.state = "MERGED";
  fake.delivery.merged = true;
  fake.advanceTip();
  const issues = [{ number: 20, body: fake.verification.body }];
  await raiseDeadlockPartialRollups(options);
  assertEquals(
    await collectDeployedPrerequisites(REPO, issues, fake.gh),
    new Set(),
  );
  assertEquals(fake.prs.map((pr) => pr.state), ["MERGED"]);
  fake.delivery.deployed = true;
  await raiseDeadlockPartialRollups(options);
  assertEquals(
    await collectDeployedPrerequisites(REPO, issues, fake.gh),
    new Set([10]),
  );
  assertEquals(fake.prs.map((pr) => pr.state), ["MERGED"]);
  assertEquals(fake.verification, {
    state: "OPEN",
    body: "Requires deployment of #10",
    milestone: "M",
  });
});
