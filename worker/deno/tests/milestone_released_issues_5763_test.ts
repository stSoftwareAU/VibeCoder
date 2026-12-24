/**
 * The claim gate, the idle census, the idle audit and the idle-task filer's
 * startable gate agree on closed same-repo dependencies (Issues #5763, #6139).
 *
 * Every case runs all of them over one stub `gh`, with a literal expected
 * verdict.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  buildIdleDecisionCensus,
  type CensusIssue,
  type RepoCensusInput,
} from "../lib/idle_decision_census.ts";
import {
  auditClaimableState,
  classifyIssues,
} from "../lib/idle_detect_diagnostics.ts";
import {
  createIssueFetcher,
  createOpenMilestoneLookup,
  isDependencyBlocked,
} from "../lib/issue_finder_common.ts";
import { collectMilestoneReleasedIssues } from "../lib/milestone_released_issues.ts";
import { anyRepoHasUnblockedRealWork } from "../lib/repo_busy_for_idle_task.ts";

const REPO = "org/released-dep-fixture";
const OPEN_MILESTONES: ReadonlySet<string> = new Set(["M", "Other"]);
const LANDED_SHA = "3333333333333333333333333333333333333333";
const VIEW_FAILURE = "HTTP 502 reading the prerequisite";

/** What the stub `gh` says about one prerequisite. */
interface Dep {
  milestone?: string;
  state?: "OPEN" | "CLOSED";
  landed?: boolean;
  unreadable?: boolean;
  /** Also appears in the open-issue listing. */
  listed?: boolean;
}

interface Case {
  name: string;
  deps: Record<number, Dep>;
  held: boolean;
}

function candidate(body: string): CensusIssue {
  return {
    number: 20,
    labels: ["work-on"],
    assignees: [],
    milestone: "M",
    body,
  };
}

/** The open-issue listing: the candidate plus any listed prerequisite. */
function listing(body: string, deps: Record<number, Dep>): CensusIssue[] {
  return [
    candidate(body),
    ...Object.entries(deps).filter(([, d]) => d.listed).map(([n]) => ({
      number: Number(n),
      labels: [],
      assignees: [],
      milestone: "M",
      body: "",
    })),
  ];
}

function bodyFor(deps: Record<number, Dep>): string {
  return Object.keys(deps).map((n) => `Depends on #${n}`).join("\n");
}

/** Stub `gh`; an unexpected command rejects, naming it. */
function makeGh(
  body: string,
  deps: Record<number, Dep>,
  calls: string[] = [],
) {
  let graphqlDep: Dep | undefined;
  return (args: string[]): Promise<string> => {
    const command = args.join(" ");
    calls.push(command);
    const reply = (value: unknown) => Promise.resolve(JSON.stringify(value));
    if (command.includes("milestones?state=open")) {
      return reply(
        [...OPEN_MILESTONES].map((title) => ({ title, closed_issues: 1 })),
      );
    }
    if (args[0] === "issue" && args[1] === "list") {
      return reply(
        listing(body, deps).map((i) => ({
          ...i,
          title: `Issue ${i.number}`,
          labels: i.labels.map((name) => ({ name })),
          milestone: { title: i.milestone },
        })),
      );
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args[2] === "20") return reply({ title: "Dependant", body });
      const dep = deps[Number(args[2])];
      if (dep?.unreadable) return Promise.reject(new Error(VIEW_FAILURE));
      if (dep) {
        return reply({
          number: Number(args[2]),
          state: dep.state ?? "CLOSED",
          title: "Prerequisite",
          milestone: dep.milestone ? { title: dep.milestone } : null,
        });
      }
    }
    if (command.includes("sub_issues")) return Promise.resolve("[]");
    if (command.includes(".default_branch")) return Promise.resolve("main");
    if (command.includes("closedByPullRequestsReferences")) {
      const number = args.find((a) => a.startsWith("number="))!.slice(7);
      graphqlDep = deps[Number(number)];
      return reply({
        data: {
          repository: {
            issue: {
              milestone: { title: graphqlDep?.milestone },
              closedByPullRequestsReferences: {
                nodes: [{ merged: true, mergeCommit: { oid: LANDED_SHA } }],
              },
            },
          },
        },
      });
    }
    if (command.includes("/compare/")) {
      return Promise.resolve(graphqlDep?.landed ? "behind" : "diverged");
    }
    if (args[0] === "pr" && args[1] === "list") return Promise.resolve("[]");
    return Promise.reject(new Error(`unexpected gh command: ${command}`));
  };
}

function census(issues: CensusIssue[], extra: Partial<RepoCensusInput> = {}) {
  const entry = buildIdleDecisionCensus({
    decisionPoint: "filing",
    workerUser: "worker",
    repos: [{
      repo: REPO,
      monitored: true,
      scannedThisCycle: true,
      nice: 0,
      issues,
      openMilestones: OPEN_MILESTONES,
      ...extra,
    }],
  }).perRepo[0];
  assert(entry);
  return entry;
}

function classify(
  issues: CensusIssue[],
  released: ReadonlySet<number>,
  deployedPrerequisites?: ReadonlySet<number>,
) {
  const verdict = classifyIssues(
    issues.map((i) => ({ ...i, labels: [...i.labels], body: i.body })),
    {
      workerUser: "worker",
      repo: REPO,
      openIssueNumbers: new Set(issues.map((i) => i.number)),
      openMilestones: OPEN_MILESTONES,
      milestoneReleasedIssues: released,
      deployedPrerequisites,
    },
  ).find((v) => v.number === 20);
  assert(verdict);
  return verdict;
}

const CASES: Case[] = [
  {
    name: "closed in the candidate's milestone",
    deps: { 10: { milestone: "M" } },
    held: false,
  },
  { name: "closed with no milestone", deps: { 10: {} }, held: false },
  {
    name: "closed in a milestone that is not open",
    deps: { 10: { milestone: "Closed one" } },
    held: false,
  },
  {
    name: "landed, in another open milestone",
    deps: { 10: { milestone: "Other", landed: true } },
    held: false,
  },
  {
    name: "not landed, in another open milestone",
    deps: { 10: { milestone: "Other" } },
    held: true,
  },
  {
    name: "open though missing from the listing",
    deps: { 10: { state: "OPEN" } },
    held: true,
  },
  { name: "unreadable", deps: { 10: { unreadable: true } }, held: true },
  {
    name: "one released, one held",
    deps: { 10: { milestone: "M" }, 11: { milestone: "Other" } },
    held: true,
  },
  {
    name: "open and listed",
    deps: { 10: { state: "OPEN", listed: true } },
    held: true,
  },
];

for (const testCase of CASES) {
  Deno.test(`#5763 gate, census and audit agree - ${testCase.name}`, async () => {
    const { deps, held } = testCase;
    const body = bodyFor(deps);
    const gh = makeGh(body, deps);
    const issues = listing(body, deps);
    const log: string[] = [];

    const openStateMap = new Map(
      issues.map((i) => [i.number, "OPEN" as const]),
    );
    assertEquals(
      await isDependencyBlocked(
        REPO,
        20,
        createIssueFetcher(gh),
        openStateMap,
        {
          candidateMilestone: "M",
          isMilestoneOpen: createOpenMilestoneLookup(REPO, undefined, gh),
        },
      ),
      held,
    );

    const released = await collectMilestoneReleasedIssues(
      REPO,
      issues,
      OPEN_MILESTONES,
      gh,
      { log: (line) => log.push(line) },
    );
    const entry = census(issues, { milestoneReleasedIssues: released });
    assertEquals(entry.dependencyBlocked, held ? 1 : 0);
    assertEquals(entry.unblocked.workOn, held ? 0 : 1);

    const verdict = classify(issues, released);
    assertEquals(verdict.claimable, !held);
    assertEquals(verdict.excludedBy, held ? "dependency_blocked" : undefined);

    const audit = await auditClaimableState({
      repos: [REPO],
      workerUser: "worker",
      tick: 1,
      scanFoundClaimable: false,
      ghCommandFn: gh,
      openMilestonesFn: () => Promise.resolve(OPEN_MILESTONES),
      log: () => {},
    });
    assertEquals(audit.perRepo[0]?.claimable, held ? 0 : 1);

    // Issue #6139: the idle-task filer's startable gate.
    const startable = (
      openMilestonesFn: () => Promise<ReadonlySet<string>>,
    ) =>
      anyRepoHasUnblockedRealWork({
        repos: [REPO],
        workerUser: "worker",
        ghCommandFn: gh,
        openMilestonesFn,
        logFn: () => {},
      });
    assertEquals(
      await startable(() => Promise.resolve(OPEN_MILESTONES)),
      !held,
    );
    // An unreadable milestone list costs the hold, not the answer.
    if (!Object.values(deps).some((d) => d.listed)) {
      assertEquals(
        await startable(() => Promise.reject(new Error("rate limited"))),
        true,
      );
    }

    if (Object.values(deps).some((d) => d.unreadable)) {
      assert(log.some((l) => l.includes(VIEW_FAILURE)), log.join("\n"));
    }
  });
}

Deno.test("#5763 release evidence does not lift a deployment hold", async () => {
  const deps = { 10: { milestone: "M" } };
  const body = "Depends on #10\nRequires deployment of #10";
  const issues = listing(body, deps);
  const released = await collectMilestoneReleasedIssues(
    REPO,
    issues,
    OPEN_MILESTONES,
    makeGh(body, deps),
  );

  const deployed = new Set([10]);
  const delivered = census(issues, {
    milestoneReleasedIssues: released,
    deployedPrerequisites: deployed,
  });
  assertEquals(delivered.dependencyBlocked, 0);
  assertEquals(delivered.unblocked.workOn, 1);
  assertEquals(classify(issues, released, deployed).claimable, true);

  const pending = census(issues, { milestoneReleasedIssues: released });
  assertEquals(pending.dependencyBlocked, 1);
  assertEquals(pending.unblocked.workOn, 0);
  assertEquals(
    classify(issues, released).excludedBy,
    "dependency_blocked",
  );
});

Deno.test("#5763 a released work-on issue suppresses tier 3", () => {
  const issues: CensusIssue[] = [
    candidate("Depends on #11"),
    { number: 12, labels: ["low-priority"], assignees: [], milestone: "" },
  ];

  const released = census(issues, { milestoneReleasedIssues: new Set([20]) });
  assertEquals(released.lowPrioritySuppressed, 1);

  const held = census(issues);
  assertEquals(held.lowPrioritySuppressed, 0);
});

Deno.test("#5763 a cross-repo ref beside a released one stays blocked", () => {
  const entry = census(
    [candidate("Depends on #10\nDepends on org/other#7")],
    { milestoneReleasedIssues: new Set([20]) },
  );
  assertEquals(entry.dependencyBlocked, 1);
  assertEquals(entry.unblocked.workOn, 0);
});

Deno.test("#5763 no other open milestone means no lookup", async () => {
  const calls: string[] = [];
  const released = await collectMilestoneReleasedIssues(
    REPO,
    [candidate("Depends on #10")],
    new Set(["M"]),
    makeGh("", {}, calls),
  );
  assertEquals(released.size, 0);
  assertEquals(calls, []);
});

Deno.test("#5763 two dependants of one released dependency are both released", async () => {
  const released = await collectMilestoneReleasedIssues(
    REPO,
    [
      candidate("Depends on #10"),
      { ...candidate("Depends on #10"), number: 21 },
    ],
    OPEN_MILESTONES,
    makeGh("", { 10: { milestone: "M" } }),
  );
  assertEquals([...released], [20, 21]);
});
