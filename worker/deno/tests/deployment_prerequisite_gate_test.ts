/**
 * Tests for the deployment-prerequisite claim gate (Issue #5725).
 *
 * A verification-only issue may declare `Requires deployment of #N`: #N's code
 * must be on the default branch before the verification can run. A closed #N
 * in the candidate's own milestone is still held until its code has landed,
 * because the code may exist only on the milestone branch.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import { createDependencyLandedLookup } from "../lib/dependency_landed.ts";
import type { IssueFetcher, IssueState } from "../lib/issue_dependencies.ts";
import {
  createOpenMilestoneLookup,
  type DependencyBlocker,
  describeDependencyBlockers,
  isDependencyBlocked,
  type MilestoneScope,
} from "../lib/issue_finder_common.ts";
import { partialRollupMarker } from "../lib/milestone_partial_rollup.ts";

const REPO = "stSoftwareAU/VibeCoder";
const CANDIDATE = 5725;

/** One row of the fetcher's fixed dependency table. */
interface StateRow {
  state: "OPEN" | "CLOSED";
  milestone?: string | null;
}

/** Fetcher over a fixed `repo#number → state/milestone` table. */
function makeFetcher(
  body: string,
  states: Record<string, StateRow>,
): IssueFetcher {
  return {
    getIssueBody: () => Promise.resolve(body),
    getSubIssues: () => Promise.resolve([]),
    getIssueState: (repo: string, issueNumber: number) => {
      const key = `${repo}#${issueNumber}`;
      const row = states[key];
      if (!row) return Promise.reject(new Error(`no such issue: ${key}`));
      const value: IssueState = {
        number: issueNumber,
        state: row.state,
        title: key,
        ...(row.milestone === undefined ? {} : { milestone: row.milestone }),
      };
      return Promise.resolve(value);
    },
  };
}

/**
 * A milestone scope over a fixed open-milestone set. `landed` answers the
 * dependency-landed lookup; it defaults to "not landed".
 */
function makeScope(
  candidateMilestone: string,
  openMilestones: string[],
  landed: () => Promise<boolean> = () => Promise.resolve(false),
  deployed: () => Promise<boolean> = () => Promise.resolve(false),
): MilestoneScope {
  return {
    candidateMilestone,
    isMilestoneOpen: (title: string) =>
      Promise.resolve(openMilestones.includes(title)),
    isDependencyLanded: landed,
    isDependencyDeployed: deployed,
  };
}

// ---------------------------------------------------------------------------
// The same-milestone deployment deadlock
// ---------------------------------------------------------------------------

Deno.test("a closed prerequisite in the candidate's own open milestone is held until deployed", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  const blockers: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", ["M"]),
      blockers,
    ),
    true,
  );
  assertEquals(blockers, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    heldByMilestone: "M",
    deploymentPending: true,
  }]);
  assertEquals(
    describeDependencyBlockers(REPO, blockers),
    "held: #10 is closed but not yet deployed to the default branch (milestone 'M' is still open)",
  );
});

Deno.test("a landed prerequisite waits for deployment evidence and releases on success", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  for (const deployed of [false, true]) {
    assertEquals(
      await isDependencyBlocked(
        REPO,
        CANDIDATE,
        fetcher,
        undefined,
        makeScope(
          "M",
          ["M"],
          () => Promise.resolve(true),
          () => Promise.resolve(deployed),
        ),
      ),
      !deployed,
    );
  }
});

Deno.test("a plain same-milestone dependency is still satisfied on close", async () => {
  const fetcher = makeFetcher(
    "Depends on #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", ["M"]),
    ),
    false,
  );
});

Deno.test("a closed milestone is not deployment evidence", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", []),
    ),
    true,
  );
});

Deno.test("an open deployment prerequisite is blocked and named as not resolved", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "OPEN", milestone: "M" } },
  );
  const blockers: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", ["M"]),
      blockers,
    ),
    true,
  );
  assertEquals(blockers, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    deploymentPending: true,
  }]);
  assertEquals(
    describeDependencyBlockers(REPO, blockers),
    "requires deployment of #10, which is not resolved",
  );
});

Deno.test("a closed prerequisite with no milestone still requires deployment evidence", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: null } },
  );
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", ["M"]),
    ),
    true,
  );
});

Deno.test("an open-milestone lookup that rejects fails safe — blocked", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  const blockers: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      {
        candidateMilestone: "M",
        isMilestoneOpen: () => Promise.reject(new Error("gh api failed")),
      },
      blockers,
    ),
    true,
  );
  assertEquals(blockers, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    heldByMilestone: "M",
    deploymentPending: true,
  }]);
});

Deno.test("without a milestone scope a closed deployment prerequisite stays blocked", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  assertEquals(await isDependencyBlocked(REPO, CANDIDATE, fetcher), true);
});

Deno.test("a deployment prerequisite whose state lookup throws fails safe — blocked", async () => {
  const fetcher = makeFetcher("Requires deployment of #10", {});
  const blockers: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope("M", ["M"]),
      blockers,
    ),
    true,
  );
  assertEquals(blockers, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    deploymentPending: true,
  }]);
});

Deno.test("an open deployment prerequisite is held as not resolved even when the milestone lookup fails", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "OPEN", milestone: "M" } },
  );
  const blockers: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      {
        candidateMilestone: "M",
        isMilestoneOpen: () => Promise.reject(new Error("gh api failed")),
      },
      blockers,
    ),
    true,
  );
  // An open prerequisite is held on its state alone, so a broken milestone
  // listing never turns it into a milestone hold.
  assertEquals(blockers, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    deploymentPending: true,
  }]);
  assertEquals(
    describeDependencyBlockers(REPO, blockers),
    "requires deployment of #10, which is not resolved",
  );
});

Deno.test("a deployment lookup that rejects keeps the prerequisite held", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      makeScope(
        "M",
        ["M"],
        () => Promise.resolve(true),
        () => Promise.reject(new Error("gh api failed")),
      ),
    ),
    true,
  );
});

// ---------------------------------------------------------------------------
// The live shape: a prerequisite merged into its milestone branch
// ---------------------------------------------------------------------------

const LIVE_MILESTONE = "Stale human handoff wording";
const LIVE_BRANCH = "milestone/stale-human-handoff-wording";
const LIVE_MERGED_SHA = "1111111111111111111111111111111111111a11";
const LIVE_ROLLUP_SHA = "2222222222222222222222222222222222222b22";
const LIVE_DEPLOYED_SHA = "3333333333333333333333333333333333333c33";
const FLEET_LOGIN = "bot";

/**
 * A fake `gh` shaped like the live data: #10 is closed in the open milestone
 * with no closing reference, and its PR merged into the milestone branch. The
 * merged partial rollup appears only once `state.rollupMerged` is set.
 */
function makeLiveGh(state: { rollupMerged: boolean; deploymentState: string }) {
  return (args: string[]): Promise<string> => {
    const url = args[1] ?? "";
    if (
      args[0] === "api" &&
      url === `repos/${REPO}/milestones?state=open&per_page=100`
    ) {
      return Promise.resolve(
        JSON.stringify([{ title: LIVE_MILESTONE, closed_issues: 1 }]),
      );
    }
    if (args[0] === "api" && url === `repos/${REPO}` && args.includes("--jq")) {
      return Promise.resolve("main\n");
    }
    if (url === `repos/${REPO}/deployments?environment=production&per_page=1`) {
      return Promise.resolve(JSON.stringify(
        state.rollupMerged
          ? [{
            id: 42,
            sha: LIVE_DEPLOYED_SHA,
            environment: "production",
            production_environment: true,
          }]
          : [],
      ));
    }
    if (url === `repos/${REPO}/deployments/42/statuses?per_page=1`) {
      return Promise.resolve(
        JSON.stringify([{ state: state.deploymentState }]),
      );
    }
    if (url === `repos/${REPO}/compare/main...${LIVE_DEPLOYED_SHA}`) {
      return Promise.resolve("behind");
    }
    if (
      url === `repos/${REPO}/compare/${LIVE_DEPLOYED_SHA}...${LIVE_MERGED_SHA}`
    ) {
      return Promise.resolve("diverged");
    }
    if (
      url ===
        `repos/${REPO}/compare/${LIVE_DEPLOYED_SHA}...${LIVE_DEPLOYED_SHA}`
    ) {
      return Promise.resolve("identical");
    }
    if (url.startsWith(`repos/${REPO}/pulls?state=closed&base=main&head=`)) {
      return Promise.resolve("[]");
    }
    if (args[0] === "api" && url === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            issue: {
              milestone: { title: LIVE_MILESTONE },
              closedByPullRequestsReferences: { nodes: [] },
            },
          },
        },
      }));
    }
    if (
      args[0] === "api" &&
      url ===
        `repos/${REPO}/pulls?state=closed&base=${
          encodeURIComponent(LIVE_BRANCH)
        }&per_page=100`
    ) {
      return Promise.resolve(JSON.stringify([{
        number: 5527,
        head: { ref: "issue-10-stale-human-handoff-wording" },
        merged_at: "2026-11-24T15:18:11Z",
        merge_commit_sha: LIVE_MERGED_SHA,
      }]));
    }
    if (
      args[0] === "api" &&
      url === `repos/${REPO}/compare/main...${LIVE_MERGED_SHA}`
    ) {
      return Promise.resolve("diverged\n");
    }
    if (
      args[0] === "api" &&
      url === `repos/${REPO}/compare/${LIVE_ROLLUP_SHA}...${LIVE_MERGED_SHA}`
    ) {
      return Promise.resolve("behind\n");
    }
    if (args[0] === "pr" && args[1] === "list") {
      const merged = args[args.indexOf("--state") + 1] === "merged";
      return Promise.resolve(JSON.stringify(
        merged && state.rollupMerged
          ? [{
            number: 900,
            headRefName: "partial-rollup/stale-human-handoff-wording-abc1234",
            headRefOid: LIVE_ROLLUP_SHA,
            mergeCommit: { oid: LIVE_DEPLOYED_SHA },
            body: partialRollupMarker(LIVE_MILESTONE),
            author: { login: FLEET_LOGIN },
          }]
          : [],
      ));
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };
}

Deno.test("a partial rollup must be successfully deployed before verification is claimable", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: LIVE_MILESTONE } },
  );
  const state = { rollupMerged: false, deploymentState: "pending" };
  const gh = makeLiveGh(state);
  // The real lookup is built per check: its landed answer is memoised per
  // instance, so the released check must not reuse the held one.
  // Same factory production attaches in `createOpenMilestoneLookup`, with the
  // fleet authors stated instead of read from the host config (the
  // `fleetAuthors` seam on AlertDedupAuthorOptions).
  const scope = () => ({
    candidateMilestone: LIVE_MILESTONE,
    isMilestoneOpen: createOpenMilestoneLookup(REPO, undefined, gh),
    isDependencyLanded: createDependencyLandedLookup(REPO, undefined, gh, {
      rollupLookup: { authorOptions: { fleetAuthors: [FLEET_LOGIN] } },
    }),
    isDependencyDeployed: createDependencyLandedLookup(REPO, undefined, gh, {
      requireDeployment: true,
      rollupLookup: { authorOptions: { fleetAuthors: [FLEET_LOGIN] } },
    }),
  });
  const held: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      scope(),
      held,
    ),
    true,
  );
  assertEquals(held, [{
    repo: REPO,
    number: 10,
    kind: "depends-on",
    heldByMilestone: LIVE_MILESTONE,
    deploymentPending: true,
  }]);

  state.rollupMerged = true;
  for (
    const deploymentState of [
      "pending",
      "failure",
      "queued",
      "in_progress",
      "waiting",
    ]
  ) {
    state.deploymentState = deploymentState;
    assertEquals(
      await isDependencyBlocked(
        REPO,
        CANDIDATE,
        fetcher,
        undefined,
        scope(),
      ),
      true,
    );
  }
  state.deploymentState = "success";
  const released: DependencyBlocker[] = [];
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      scope(),
      released,
    ),
    false,
  );
  assertEquals(released, []);
});
