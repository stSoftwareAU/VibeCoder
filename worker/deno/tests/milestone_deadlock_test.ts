/**
 * Tests for the milestone dependency deadlock detector (Issues #2829 and
 * #5725).
 */

import { assertEquals } from "@std/assert";
import {
  crossMilestoneHeldDependencies,
  type DeadlockOpenIssue,
  detectMilestoneDeadlocks,
  type MilestoneDependencyGraph,
} from "../lib/milestone_deadlock.ts";

const WEB_SRC = "#1441 web src";
const CRATES_API = "#1441 crates api";

/** The GRQ-AutoTrader shape: #1459 is held by closed #1456 in "web src",
 * while web src's open #1461 needs #1460, which needs #1459. */
function autoTraderGraph(): MilestoneDependencyGraph {
  return {
    openIssues: [
      { number: 1459, milestone: CRATES_API, dependsOn: [1456] },
      { number: 1460, milestone: WEB_SRC, dependsOn: [1459] },
      { number: 1461, milestone: WEB_SRC, dependsOn: [1460] },
    ],
    closedDependencies: [{ number: 1456, milestone: WEB_SRC }],
    openMilestones: new Set([WEB_SRC, CRATES_API]),
  };
}

Deno.test("detectMilestoneDeadlocks - reports the GRQ-AutoTrader deadlock", () => {
  assertEquals(detectMilestoneDeadlocks(autoTraderGraph()), [
    {
      milestone: WEB_SRC,
      heldIssue: 1459,
      closedDependency: 1456,
      blockingOpenIssues: [1460, 1461],
      kind: "cross-milestone",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - follows a chain through another milestone", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: CRATES_API, dependsOn: [1456] },
    { number: 1460, milestone: "other", dependsOn: [1459] },
    { number: 1461, milestone: WEB_SRC, dependsOn: [1460] },
  ];
  graph.openMilestones = new Set([WEB_SRC, CRATES_API, "other"]);
  assertEquals(detectMilestoneDeadlocks(graph), [
    {
      milestone: WEB_SRC,
      heldIssue: 1459,
      closedDependency: 1456,
      blockingOpenIssues: [1461],
      kind: "cross-milestone",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - a held issue with no path back reports nothing", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: CRATES_API, dependsOn: [1456] },
    { number: 1460, milestone: WEB_SRC, dependsOn: [] },
    { number: 1461, milestone: WEB_SRC, dependsOn: [1460] },
  ];
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a dependant outside the dependency's milestone is not a deadlock", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: CRATES_API, dependsOn: [1456] },
    { number: 1460, milestone: CRATES_API, dependsOn: [1459] },
  ];
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - dependency cycles terminate without duplicate results", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: CRATES_API, dependsOn: [1456, 1461] },
    { number: 1460, milestone: WEB_SRC, dependsOn: [1459, 1461] },
    { number: 1461, milestone: WEB_SRC, dependsOn: [1460] },
  ];
  assertEquals(detectMilestoneDeadlocks(graph), [
    {
      milestone: WEB_SRC,
      heldIssue: 1459,
      closedDependency: 1456,
      blockingOpenIssues: [1460, 1461],
      kind: "cross-milestone",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - multiple held issues against one milestone yield one result", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: CRATES_API, dependsOn: [1456] },
    { number: 1462, milestone: CRATES_API, dependsOn: [1456, 1457] },
    { number: 1460, milestone: WEB_SRC, dependsOn: [1459, 1462] },
    { number: 1461, milestone: WEB_SRC, dependsOn: [1460] },
  ];
  graph.closedDependencies = [
    { number: 1456, milestone: WEB_SRC },
    { number: 1457, milestone: WEB_SRC },
  ];
  const results = detectMilestoneDeadlocks(graph);
  assertEquals(results.length, 1);
  assertEquals(results[0]?.milestone, WEB_SRC);
  // Deterministic: the lowest held issue and dependency are named.
  assertEquals(results[0]?.heldIssue, 1459);
  assertEquals(results[0]?.closedDependency, 1456);
});

Deno.test("detectMilestoneDeadlocks - reports each blocked milestone separately", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 1, milestone: "A", dependsOn: [10] },
      { number: 2, milestone: "B", dependsOn: [1] },
      { number: 3, milestone: "B", dependsOn: [20] },
      { number: 4, milestone: "C", dependsOn: [3] },
    ],
    closedDependencies: [
      { number: 10, milestone: "B" },
      { number: 20, milestone: "C" },
    ],
    openMilestones: new Set(["A", "B", "C"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), [
    {
      milestone: "B",
      heldIssue: 1,
      closedDependency: 10,
      blockingOpenIssues: [2],
      kind: "cross-milestone",
    },
    {
      milestone: "C",
      heldIssue: 3,
      closedDependency: 20,
      blockingOpenIssues: [4],
      kind: "cross-milestone",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - a dependency in a closed milestone is not held", () => {
  const graph = autoTraderGraph();
  graph.openMilestones = new Set([CRATES_API]);
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a dependency in the same milestone is not held", () => {
  const graph = autoTraderGraph();
  graph.openIssues = [
    { number: 1459, milestone: WEB_SRC, dependsOn: [1456] },
    { number: 1460, milestone: WEB_SRC, dependsOn: [1459] },
  ];
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a dependency with no milestone is not held", () => {
  const graph = autoTraderGraph();
  graph.closedDependencies = [{ number: 1456, milestone: null }];
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a landed dependency is not held", () => {
  const graph = autoTraderGraph();
  graph.landedDependencies = [1456];
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - an empty graph reports nothing", () => {
  assertEquals(
    detectMilestoneDeadlocks({
      openIssues: [],
      closedDependencies: [],
      openMilestones: new Set(),
    }),
    [],
  );
});

Deno.test("detectMilestoneDeadlocks - a deployment prerequisite in the dependant's own milestone is a deadlock (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [10] },
    ],
    closedDependencies: [{ number: 10, milestone: "M" }],
    openMilestones: new Set(["M"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), [
    {
      milestone: "M",
      heldIssue: 20,
      closedDependency: 10,
      blockingOpenIssues: [20],
      kind: "deployment",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - a same-milestone dependency is still not held (Issue #5725 control)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [{ number: 20, milestone: "M", dependsOn: [10] }],
    closedDependencies: [{ number: 10, milestone: "M" }],
    openMilestones: new Set(["M"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a deployment cycle through another open issue is found transitively (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 30, milestone: "A", dependsOn: [], requiresDeploymentOf: [11] },
      { number: 31, milestone: "B", dependsOn: [32] },
      { number: 32, milestone: "B", dependsOn: [30] },
    ],
    closedDependencies: [{ number: 11, milestone: "B" }],
    openMilestones: new Set(["A", "B"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), [
    {
      milestone: "B",
      heldIssue: 30,
      closedDependency: 11,
      blockingOpenIssues: [31, 32],
      kind: "deployment",
    },
  ]);
});

Deno.test("detectMilestoneDeadlocks - a deployment prerequisite with no milestone is not held (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [12] },
    ],
    closedDependencies: [{ number: 12, milestone: null }],
    openMilestones: new Set(["M"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a deployment prerequisite in another open milestone with no path back is not held (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [13] },
      { number: 21, milestone: "C", dependsOn: [] },
    ],
    closedDependencies: [{ number: 13, milestone: "C" }],
    openMilestones: new Set(["M", "C"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a landed deployment prerequisite is not held (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [10] },
    ],
    closedDependencies: [{ number: 10, milestone: "M" }],
    openMilestones: new Set(["M"]),
    landedDependencies: [10],
  };
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("detectMilestoneDeadlocks - a deployment prerequisite in a closed milestone is not held (Issue #5725)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [
      { number: 20, milestone: "M", dependsOn: [], requiresDeploymentOf: [10] },
    ],
    closedDependencies: [{ number: 10, milestone: "M" }],
    openMilestones: new Set(["Other"]),
  };
  assertEquals(detectMilestoneDeadlocks(graph), []);
});

Deno.test("crossMilestoneHeldDependencies - lists the closed dependencies that hold an issue, in dependsOn order (Issue #2173)", () => {
  const graph: MilestoneDependencyGraph = {
    openIssues: [],
    closedDependencies: [
      { number: 5, milestone: "B" },
      { number: 6, milestone: "A" },
      { number: 7, milestone: "C" },
      { number: 8, milestone: "B" },
      { number: 9, milestone: "B" },
    ],
    openMilestones: new Set(["A", "B"]),
    landedDependencies: [8],
  };
  // Positive: #9 and #5 are closed in open milestone B, differ from A and have
  // not landed, so they hold in dependsOn order; the repeated #9 appears once.
  // Negative: #6 shares the dependant's milestone, #7 sits in a closed milestone,
  // #8 has landed and #99 is not a closed dependency.
  const issue: DeadlockOpenIssue = {
    number: 10,
    milestone: "A",
    dependsOn: [9, 5, 6, 7, 8, 9, 99],
  };
  assertEquals(crossMilestoneHeldDependencies(graph, issue), [9, 5]);
  // An issue with no milestone compares against "", so #6 is held too.
  assertEquals(
    crossMilestoneHeldDependencies(graph, {
      number: 11,
      milestone: null,
      dependsOn: [9, 5, 6],
    }),
    [9, 5, 6],
  );
});
