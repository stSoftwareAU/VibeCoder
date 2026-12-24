/**
 * Production wiring for released closed dependencies (Issue #5763).
 *
 * The idle census and audit must apply the claim gate's cross-milestone rule
 * to a closed same-repo `Depends on #N`, not merely ask whether some other
 * milestone is open. Drives the real `createProductionRunCoreDeps`, as
 * `idle_census_sub_issues_wiring_3314_test.ts` does.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";

const REPO = "org/released-dep-fixture";
const WORKER_USER = "worker-bot";
const TRUSTED = "alice";
const LANDED_SHA = "3333333333333333333333333333333333333333";

/** Every field the fixture's one open issue could carry. */
const FIXTURE_FIELDS: Record<string, unknown> = {
  number: 20,
  title: "Dependant work",
  labels: [{ name: "work-on" }],
  assignees: [],
  milestone: { title: "M" },
  body: "Depends on #10",
  subIssuesSummary: { total: 0, completed: 0 },
};

/** A stub for one closed prerequisite (#10) in `depMilestone`. */
function makeGh(depMilestone: string, compareStatus: string) {
  return (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (args[0] === "issue" && args[1] === "list") {
      const requested = new Set(
        (args[args.indexOf("--json") + 1] ?? "").split(","),
      );
      const row: Record<string, unknown> = {};
      for (const field of Object.keys(FIXTURE_FIELDS)) {
        if (requested.has(field)) row[field] = FIXTURE_FIELDS[field];
      }
      return Promise.resolve(JSON.stringify([row]));
    }
    if (command.includes(`repos/${REPO}/milestones?state=open`)) {
      return Promise.resolve(JSON.stringify([
        { title: "M", closed_issues: 1 },
        { title: "Other", closed_issues: 1 },
      ]));
    }
    if (args[0] === "issue" && args[1] === "view" && args[2] === "10") {
      return Promise.resolve(JSON.stringify({
        number: 10,
        state: "CLOSED",
        title: "Prerequisite",
        milestone: { title: depMilestone },
      }));
    }
    if (
      command.includes(`repos/${REPO}`) && command.includes(".default_branch")
    ) {
      return Promise.resolve("main");
    }
    if (
      args[0] === "api" && args[1] === "graphql" &&
      command.includes("closedByPullRequestsReferences")
    ) {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            issue: {
              milestone: { title: depMilestone },
              closedByPullRequestsReferences: {
                nodes: [{ merged: true, mergeCommit: { oid: LANDED_SHA } }],
              },
            },
          },
        },
      }));
    }
    if (command.includes("/compare/") && command.includes(".status")) {
      return Promise.resolve(compareStatus);
    }
    if (
      args[0] === "api" && /\/issues\/(\d+)\/timeline/.test(args[1] ?? "")
    ) {
      return Promise.resolve(JSON.stringify([{
        id: 1,
        event: "labeled",
        label: { name: "work-on" },
        actor: { login: TRUSTED },
        created_at: "2026-01-01T00:00:00Z",
      }]));
    }
    return Promise.resolve("[]");
  };
}

/** Run the audit then the census and return their lines for the repo. */
async function idleLines(
  depMilestone: string,
  compareStatus: string,
): Promise<{ audit: string; census: string }> {
  const workDir = await Deno.makeTempDir({ prefix: "idle-released-dep-" });
  try {
    const lines: string[] = [];
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: WORKER_USER,
      logger: createLogger({ write: (line: string) => lines.push(line) }),
      config: { ...buildDefaultWorkerConfig(), repos: [REPO], workDir },
      resolveTrustedAuthors: () =>
        Promise.resolve({
          ok: true,
          byRepo: new Map([[
            REPO,
            { allowedAuthors: [TRUSTED], authorisedCommenters: [TRUSTED] },
          ]]),
        }),
      idleDetectGhCommandFn: makeGh(depMilestone, compareStatus),
    });
    assertEquals((await deps.refreshTrustedAuthors!()).ok, true);
    await deps.runIdleDetectAudit!({
      tick: 1,
      scanFoundClaimable: false,
      scanExcludedRepos: [],
    });
    await deps.runIdleDecisionCensus!({
      decisionPoint: "filing",
      claimScanCompleted: true,
      claimedRepos: [],
      scanExcludedRepos: [],
    });
    const find = (tag: string) => {
      const line = lines.find((l) =>
        l.includes(tag) && l.includes(`repo=${REPO}`)
      );
      assert(line !== undefined, `no ${tag} line for the repo`);
      return line;
    };
    return { audit: find("[idle-detect]"), census: find("[idle-census]") };
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
}

function assertClaimable(lines: { audit: string; census: string }): void {
  assert(lines.audit.includes("claimable=1"), lines.audit);
  assert(lines.census.includes("dependency_blocked=0"), lines.census);
  assert(lines.census.includes("work_on=1"), lines.census);
}

Deno.test(
  "production deps - a closed dependency in the candidate's milestone is claimable (Issue #5763)",
  async () => {
    assertClaimable(await idleLines("M", "diverged"));
  },
);

Deno.test(
  "production deps - a landed dependency in another open milestone is claimable (Issue #5763)",
  async () => {
    assertClaimable(await idleLines("Other", "behind"));
  },
);

Deno.test(
  "production deps - an unlanded dependency in another open milestone stays held (Issue #5763)",
  async () => {
    const lines = await idleLines("Other", "diverged");
    assert(lines.audit.includes("claimable=0"), lines.audit);
    assert(lines.audit.includes("reason=dependency_blocked"), lines.audit);
    assert(lines.census.includes("dependency_blocked=1"), lines.census);
    assert(lines.census.includes("work_on=0"), lines.census);
  },
);
