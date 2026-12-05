/**
 * Agreement between the two copies of the cycle-release rule (Issue #5725).
 *
 * `releasedCycleMembers` owns the rule. Work selection
 * (`collectWorkOnCandidates`) and the milestone deadlock scan
 * (`orderingReleasable`, fed by `buildMilestoneDependencyGraph`) each derive
 * the blockers they pass to it in their own way. Both sides here are fed the
 * same fixture array, and the test fails if they release different members:
 *   - a pure two-issue `work-on` loop releases the lowest member (#10) on both
 *     sides;
 *   - the same loop where #10 also awaits the deployment of an open issue (#12)
 *     releases nothing on either side;
 *   - in a loop of two rings, a refused (`needs-human`) member is not a node on
 *     either side, so a wait on it is an off-cycle blocker: a refused
 *     non-lowest member holds the lowest member back, and a refused lowest
 *     member leaves the next member released.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals } from "@std/assert";
import { collectWorkOnCandidates } from "../lib/collect_work_on_candidates.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  createIssueFetcher,
  type FindIssuesOptions,
} from "../lib/issue_finder_common.ts";
import {
  type FilterableIssue,
  refusedLabelNames,
} from "../lib/issue_filter.ts";
import { orderingReleasable } from "../lib/milestone_deadlock_recovery.ts";
import { buildMilestoneDependencyGraph } from "../lib/milestone_deadlock_rollup.ts";
import type { WorkerConfig } from "../types.ts";

const REPO = "owner/repo";

/** One issue as both sides read it. Every issue here is open. */
interface Fixture {
  number: number;
  body: string;
  labels: string[];
}

/** Scenario fixtures. Each array is the only source for both sides. */
const PURE_LOOP: Fixture[] = [
  { number: 10, body: "Depends on #11", labels: ["work-on"] },
  { number: 11, body: "Depends on #10", labels: ["work-on"] },
];

const DEPLOYMENT_HELD_LOOP: Fixture[] = [
  {
    number: 10,
    body: "Depends on #11\nRequires deployment of #12",
    labels: ["work-on"],
  },
  { number: 11, body: "Depends on #10", labels: ["work-on"] },
  { number: 12, body: "Open prerequisite", labels: [] },
];

/** #10 waits on #11 and #12; #12 is refused, so it holds #10 back. */
const REFUSED_NON_LOWEST_LOOP: Fixture[] = [
  { number: 10, body: "Depends on #11\nDepends on #12", labels: ["work-on"] },
  { number: 11, body: "Depends on #10", labels: ["work-on"] },
  {
    number: 12,
    body: "Depends on #10",
    labels: ["work-on", "needs-human"],
  },
];

/** The rings #10 > #11 > #12 > #10 and #11 <-> #12, with #10 refused. */
const REFUSED_LOWEST_LOOP: Fixture[] = [
  {
    number: 10,
    body: "Depends on #11",
    labels: ["work-on", "needs-human"],
  },
  { number: 11, body: "Depends on #12", labels: ["work-on"] },
  { number: 12, body: "Depends on #11\nDepends on #10", labels: ["work-on"] },
];

function sortNumeric(xs: number[]): number[] {
  return [...xs].sort((a, b) => a - b);
}

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  return {
    ...buildDefaultWorkerConfig(),
    fleetPrSlots: 1,
    repos: [REPO],
    allowedAuthors: ["alice"],
    workOnLabel: "work-on",
    failedLabel: "failed",
    failedOnceLabel: "failed-once",
    refineIssueLabel: "refine-issue",
    planningLabel: "planning",
    questionLabel: "question",
    needsRevisionLabel: "needs-revision",
    needsHumanLabel: "needs-human",
    shuffleRepos: false,
    workDir: Deno.makeTempDirSync({ prefix: "cycle-release-agreement-" }),
    ...overrides,
  };
}

function toFilterable(f: Fixture): FilterableIssue {
  return {
    number: f.number,
    title: `Issue #${f.number}`,
    url: `https://github.com/${REPO}/issues/${f.number}`,
    assignees: [],
    labels: f.labels,
    createdAt: "2024-06-01T00:00:00Z",
    author: "alice",
    milestone: "",
    body: f.body,
  };
}

/** The `gh issue list` row the milestone graph builder reads. */
function listRow(f: Fixture): Record<string, unknown> {
  return {
    number: f.number,
    title: `Issue #${f.number}`,
    url: `https://github.com/${REPO}/issues/${f.number}`,
    assignees: [],
    labels: f.labels.map((name) => ({ name })),
    createdAt: "2024-06-01T00:00:00Z",
    updatedAt: "2024-06-01T00:00:00Z",
    author: { login: "alice" },
    milestone: null,
    body: f.body,
  };
}

/** Fake `gh` serving the work-selection reads for the fixtures. */
function collectGh(fixtures: Fixture[]): (args: string[]) => Promise<string> {
  const byNumber = new Map(fixtures.map((f) => [f.number, f]));
  const timeline = ["work-on", "needs-human", "human-review"].map((name) => ({
    event: "labeled",
    label: { name },
    actor: { login: "alice" },
    created_at: "2024-05-01T00:00:00Z",
  }));
  return (args: string[]) => {
    const command = args.join(" ");
    if (args[0] === "issue" && args[1] === "list") {
      return Promise.resolve(JSON.stringify(fixtures.map(listRow)));
    }
    const viewNum = args[0] === "issue" && args[1] === "view"
      ? parseInt(args[2] ?? "", 10)
      : NaN;
    if (!Number.isNaN(viewNum)) {
      const body = byNumber.get(viewNum)?.body ?? "";
      if (command.includes("--json body")) {
        return Promise.resolve(JSON.stringify({ body }));
      }
      if (command.includes("number,state,title")) {
        return Promise.resolve(
          JSON.stringify({ number: viewNum, state: "OPEN", title: "" }),
        );
      }
      if (command.includes("title,body")) {
        return Promise.resolve(
          JSON.stringify({ title: `Issue #${viewNum}`, body }),
        );
      }
    }
    if (command.includes("/sub_issues")) return Promise.resolve("[]");
    if (command.includes("timeline") || command.includes("timelineItems")) {
      return Promise.resolve(JSON.stringify(timeline));
    }
    return Promise.resolve("[]");
  };
}

/** Fake `gh` serving the open and closed listings the graph builder reads. */
function graphGh(fixtures: Fixture[]): (args: string[]) => Promise<string> {
  return (args: string[]) => {
    if (args[0] === "issue" && args[1] === "list" && args.includes("open")) {
      return Promise.resolve(JSON.stringify(fixtures.map(listRow)));
    }
    if (args[0] === "issue" && args[1] === "list" && args.includes("closed")) {
      return Promise.resolve("[]");
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
}

/** Members work selection releases from the cycle (its candidates). */
async function releasedByCollect(
  fixtures: Fixture[],
  suppliedConfig?: WorkerConfig,
): Promise<number[]> {
  const config = suppliedConfig ?? makeConfig();
  const gh = collectGh(fixtures);
  const cacheDir = Deno.makeTempDirSync({
    prefix: "cycle-release-agreement-cache-",
  });
  const cache = new IssueCache(cacheDir, 600);
  const options: FindIssuesOptions = {
    githubUser: "bot",
    ghCommandFn: gh,
    cache,
  };
  try {
    const result = await collectWorkOnCandidates(
      REPO,
      config,
      options,
      [],
      fixtures.map(toFilterable),
      createIssueFetcher(gh),
      [],
    );
    return sortNumeric(result.candidates.map((c) => c.number));
  } finally {
    Deno.removeSync(cacheDir, { recursive: true });
    if (!suppliedConfig) Deno.removeSync(config.workDir, { recursive: true });
  }
}

/** Members the milestone deadlock scan releases from the cycle. */
async function releasedByOrdering(
  fixtures: Fixture[],
  suppliedConfig?: WorkerConfig,
): Promise<number[]> {
  const config = suppliedConfig ?? makeConfig();
  try {
    return await orderedFor(fixtures, config);
  } finally {
    if (!suppliedConfig) Deno.removeSync(config.workDir, { recursive: true });
  }
}

async function orderedFor(
  fixtures: Fixture[],
  config: WorkerConfig,
): Promise<number[]> {
  const graph = await buildMilestoneDependencyGraph(
    REPO,
    [],
    graphGh(fixtures),
    () => {},
  );
  return sortNumeric([...orderingReleasable(graph, refusedLabelNames(config))]);
}

Deno.test(
  "cycle release agreement - a pure two-issue loop releases the lowest member on both sides (Issue #5725)",
  async () => {
    const collected = await releasedByCollect(PURE_LOOP);
    const ordered = await releasedByOrdering(PURE_LOOP);

    assertEquals(collected, [10]);
    assertEquals(ordered, [10]);
    assertEquals(ordered, collected, "both copies release the same member");
  },
);

Deno.test(
  "cycle release agreement - a loop member held by an open deployment prerequisite is released by neither side (Issue #5725)",
  async () => {
    const collected = await releasedByCollect(DEPLOYMENT_HELD_LOOP);
    const ordered = await releasedByOrdering(DEPLOYMENT_HELD_LOOP);

    assertEquals(collected, []);
    assertEquals(ordered, []);
    assertEquals(ordered, collected, "both copies release the same member");
  },
);

Deno.test(
  "cycle release agreement - a refused non-lowest member of a two-ring loop holds the lowest member back on both sides (Issue #5725)",
  async () => {
    const collected = await releasedByCollect(REFUSED_NON_LOWEST_LOOP);
    const ordered = await releasedByOrdering(REFUSED_NON_LOWEST_LOOP);

    assertEquals(collected, []);
    assertEquals(ordered, []);
    assertEquals(ordered, collected, "both copies release the same member");
  },
);

Deno.test(
  "cycle release agreement - a refused lowest member of a two-ring loop leaves the next member released on both sides (Issue #5725)",
  async () => {
    const collected = await releasedByCollect(REFUSED_LOWEST_LOOP);
    const ordered = await releasedByOrdering(REFUSED_LOWEST_LOOP);

    assertEquals(collected, [11]);
    assertEquals(ordered, [11]);
    assertEquals(ordered, collected, "both copies release the same member");
  },
);

Deno.test(
  "cycle release agreement - a renamed human hand-back label on a non-lowest member holds the lowest member back on both sides (Issue #5725)",
  async () => {
    const config = makeConfig({ needsHumanLabel: "human-review" });
    const loop: Fixture[] = [
      {
        number: 10,
        body: "Depends on #11\nDepends on #12",
        labels: ["work-on"],
      },
      { number: 11, body: "Depends on #10", labels: ["work-on"] },
      {
        number: 12,
        body: "Depends on #10",
        labels: ["work-on", "human-review"],
      },
    ];
    try {
      const collected = await releasedByCollect(loop, config);
      const ordered = await releasedByOrdering(loop, config);

      assertEquals(collected, []);
      assertEquals(ordered, []);
      assertEquals(ordered, collected, "both copies release the same member");
    } finally {
      Deno.removeSync(config.workDir, { recursive: true });
    }
  },
);
