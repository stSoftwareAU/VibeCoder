/**
 * `filterNewWorkEligible` and the backtesting routing label (Issue #5946).
 *
 * A custom-label issue that also carries `backtesting` belongs to the
 * backtesting fleet, so this fleet's custom-label route must not claim it,
 * and must say why rather than reporting a generic `filtered-out`.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals } from "@std/assert";
import {
  buildNewWorkGateContext,
  filterNewWorkEligible,
} from "../lib/new_work_eligibility.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { FilterableIssue } from "../lib/issue_filter.ts";

const REPO = "owner/repo";
const LABEL = "deploy-review";

function makeIssue(number: number, labels: string[]): FilterableIssue {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    assignees: [],
    labels,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    author: "alice",
    milestone: "",
    body: "",
  };
}

/** A fake `gh` for a repository with no PRs and empty timelines. */
function gh(args: string[]): Promise<string> {
  if (args[0] === "api" && args[1] === "graphql") {
    return Promise.reject(new Error("GraphQL unavailable in this fake"));
  }
  if (args[0] === "issue" && args[1] === "view") {
    return Promise.resolve(JSON.stringify({ labels: [] }));
  }
  return Promise.resolve("[]");
}

Deno.test("filterNewWorkEligible - a custom-label issue also carrying backtesting is refused and noted backtesting-routed (Issue #5946)", async () => {
  const config = {
    ...buildDefaultWorkerConfig(),
    repos: [REPO],
    allowedAuthors: ["alice"],
    fleetPrAuthors: ["bot"],
  };
  const cacheDir = await Deno.makeTempDir({ prefix: "new-work-backtesting-" });
  try {
    const ctx = await buildNewWorkGateContext(REPO, config, {
      githubUser: "bot",
      ghCommandFn: gh,
      cache: new IssueCache(cacheDir, 600),
    }, gh);

    const verdict = await filterNewWorkEligible(
      [makeIssue(7, [LABEL, "backtesting"]), makeIssue(8, [LABEL])],
      LABEL,
      ctx,
    );

    // The plain control is eligible; the routed one is not.
    assertEquals(verdict.eligible.map((i) => i.number), [8]);
    assertEquals(verdict.blocked.length, 1);
    assertEquals(verdict.blocked[0]?.issueNumber, 7);
    assertEquals(verdict.blocked[0]?.reason, "backtesting-routed");
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
  }
});
