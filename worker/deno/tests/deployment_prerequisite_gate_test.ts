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
import type { IssueFetcher, IssueState } from "../lib/issue_dependencies.ts";
import {
  type DependencyBlocker,
  describeDependencyBlockers,
  isDependencyBlocked,
  type MilestoneScope,
} from "../lib/issue_finder_common.ts";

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
): MilestoneScope {
  return {
    candidateMilestone,
    isMilestoneOpen: (title: string) =>
      Promise.resolve(openMilestones.includes(title)),
    isDependencyLanded: landed,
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

Deno.test("the same prerequisite is released once its code has landed on the default branch", async () => {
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
      makeScope("M", ["M"], () => Promise.resolve(true)),
    ),
    false,
  );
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

Deno.test("a deployment prerequisite whose milestone has closed is satisfied", async () => {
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
    false,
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

Deno.test("a closed deployment prerequisite with no milestone is satisfied", async () => {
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
    false,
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

Deno.test("without a milestone scope a closed deployment prerequisite is satisfied", async () => {
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "CLOSED", milestone: "M" } },
  );
  assertEquals(await isDependencyBlocked(REPO, CANDIDATE, fetcher), false);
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

Deno.test("the open-milestone lookup is not called for a deployment prerequisite that is open", async () => {
  const lookups: string[] = [];
  const fetcher = makeFetcher(
    "Requires deployment of #10",
    { [`${REPO}#10`]: { state: "OPEN", milestone: "M" } },
  );
  assertEquals(
    await isDependencyBlocked(
      REPO,
      CANDIDATE,
      fetcher,
      undefined,
      {
        candidateMilestone: "M",
        isMilestoneOpen: (title: string) => {
          lookups.push(title);
          return true;
        },
      },
    ),
    true,
  );
  assertEquals(lookups, []);
});

Deno.test("a landed lookup that rejects keeps the prerequisite held", async () => {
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
      makeScope("M", ["M"], () => Promise.reject(new Error("gh api failed"))),
    ),
    true,
  );
});
