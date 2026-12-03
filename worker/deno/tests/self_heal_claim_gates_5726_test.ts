/**
 * Self-heal against the existing dependency gate (Issue #5726).
 *
 * The self-heal decision adds no scheduler of its own. The existing
 * `isDependencyBlocked` gate reads only dependencies and children, never the
 * run history, so an issue whose history alone would decompose stays blocked
 * while a dependency is open, and a decomposed parent stays blocked while any
 * child is open and becomes claimable once every child closes.
 *
 * Australian English throughout (behaviour, organisation).
 */

import { assertEquals } from "@std/assert";
import {
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";
import type { IssueFetcher, IssueState } from "../lib/issue_dependencies.ts";
import { isDependencyBlocked } from "../lib/issue_finder_common.ts";
import { decideSelfHealFromThread } from "../lib/self_heal_recovery.ts";

const REPO = "stSoftwareAU/VibeCoder";
const FLEET = ["vibe-coder-bot"];
const FP1 = "0123456789ab";
const unchangedTally = `released\n${
  formatAttemptBlock({
    total: 2,
    attempts: [FP1, FP1].map((fp): ReleaseAttempt => ({
      epoch: 0,
      host: "h",
      text: `no PR (\`timeout\`, phase \`execute\`) work=${fp}`,
    })),
  })
}`;
const tallyComment = { body: unchangedTally, author: { login: FLEET[0] } };

/** Fetcher over a fixed body, child list and `repo#n → state` table. */
function fetcher(options: {
  body?: string;
  children?: number[];
  states?: Record<string, "OPEN" | "CLOSED">;
}): IssueFetcher {
  return {
    getIssueBody: () => Promise.resolve(options.body ?? "Do the big thing."),
    getSubIssues: () =>
      Promise.resolve(
        (options.children ?? []).map((number) => ({ repo: REPO, number })),
      ),
    getIssueState: (repo: string, issueNumber: number) => {
      const key = `${repo}#${issueNumber}`;
      const state = options.states?.[key];
      if (!state) return Promise.reject(new Error(`no such issue: ${key}`));
      const value: IssueState = { number: issueNumber, state, title: key };
      return Promise.resolve(value);
    },
  };
}

Deno.test("self-heal #5726 - the dependency gate blocks an issue whose history alone would decompose", async () => {
  // The run history alone would decompose this issue …
  assertEquals(
    decideSelfHealFromThread({
      labels: ["work-on"],
      comments: [tallyComment],
      fleetAuthors: FLEET,
      analysisOnly: false,
      issueTitle: "T",
      issueBody: "plain body",
      branchCriteria: null,
    }).action,
    "decompose",
  );
  // … but its open dependency keeps it unclaimable, so no run starts.
  assertEquals(
    await isDependencyBlocked(
      REPO,
      5726,
      fetcher({
        body: "Do the big thing.\n\nDepends on #5725\n",
        states: { [`${REPO}#5725`]: "OPEN" },
      }),
    ),
    true,
  );
  // Control: the same issue is claimable once the dependency closes.
  assertEquals(
    await isDependencyBlocked(
      REPO,
      5726,
      fetcher({
        body: "Do the big thing.\n\nDepends on #5725\n",
        states: { [`${REPO}#5725`]: "CLOSED" },
      }),
    ),
    false,
  );
});

Deno.test("self-heal #5726 - a decomposed parent is blocked while a child is open and claimable once all close", async () => {
  const states: Record<string, "OPEN" | "CLOSED"> = {
    [`${REPO}#9001`]: "OPEN",
    [`${REPO}#9002`]: "CLOSED",
  };
  // While a child is open the parent is blocked, so it is not re-claimed.
  assertEquals(
    await isDependencyBlocked(
      REPO,
      5726,
      fetcher({ children: [9001, 9002], states }),
    ),
    true,
  );
  // Every child closed: the parent is claimable again.
  states[`${REPO}#9001`] = "CLOSED";
  assertEquals(
    await isDependencyBlocked(
      REPO,
      5726,
      fetcher({ children: [9001, 9002], states }),
    ),
    false,
  );
});
