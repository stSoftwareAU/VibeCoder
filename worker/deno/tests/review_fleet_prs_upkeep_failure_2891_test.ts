/**
 * A failing Dependabot upkeep action (e.g. `gh pr merge` refused by GitHub)
 * used to throw out of `pass()`, so no fleet PR was ever reviewed and every
 * later pass failed again on the same PR (Issue #2891). A failure is now
 * reported in `upkeep` and not retried at the same head commit.
 */
import { assertEquals } from "@std/assert";
import {
  pass,
  REVIEW_MARKER,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { _resetBaseProtectionMemo } from "../lib/pr_auto_merge.ts";
import { HOLD_POLICY_VERSION } from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";

const REVIEWER = "nleck";

const commits = {
  nodes: [{
    commit: {
      statusCheckRollup: { state: "SUCCESS" },
      checkSuites: { nodes: [] },
    },
  }],
};

function dependabotPr(headRefOid = "dep-head") {
  return {
    number: 30,
    title: "chore: bump x",
    url: "https://github.com/acme/app/pull/30",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    headRefOid,
    baseRefName: "main",
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
      autoMergeAllowed: true,
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
    },
    author: { login: "dependabot" },
    commits,
    reviews: {
      nodes: [{
        author: { login: REVIEWER },
        state: "APPROVED",
        body: "",
        commit: { oid: headRefOid },
      }],
    },
  };
}

function fleetPr() {
  return {
    number: 41,
    title: "feat: add widget",
    url: "https://github.com/acme/app/pull/41",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    headRefOid: "fleet-head",
    baseRefName: "main",
    repository: {
      nameWithOwner: "acme/app",
      defaultBranchRef: { name: "main" },
      autoMergeAllowed: true,
      squashMergeAllowed: true,
      mergeCommitAllowed: true,
    },
    author: { login: "VibeCoderST" },
    commits,
    reviews: { nodes: [] },
  };
}

function searchResult(depPr: ReturnType<typeof dependabotPr>) {
  return JSON.stringify({
    data: {
      search: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [depPr, fleetPr()],
      },
    },
  });
}

const FLEET = new Set(["VibeCoderST"]);
const REPOS = new Set(["acme/app"]);

Deno.test("pass keeps a Dependabot re-cut awaiting-fix but reviews a fleet force-push (Issue #4723)", async () => {
  for (const login of ["app/dependabot", "VibeCoderST"]) {
    const dir = await Deno.makeTempDir();
    try {
      const pr = {
        ...fleetPr(),
        author: { login },
        headRefOid: "head",
        reviews: {
          nodes: [{
            author: { login: REVIEWER },
            state: "CHANGES_REQUESTED",
            body: "",
            commit: { oid: "X" },
          }],
        },
      };
      await Deno.writeTextFile(
        `${dir}/log.jsonl`,
        JSON.stringify({
          at: "2026-11-03T00:00:00Z",
          repo: "acme/app",
          number: pr.number,
          title: pr.title,
          url: pr.url,
          headSha: "X",
          outcome: "changes_requested",
          summary: "Fix a.ts",
          findings: [{ file: "a.ts", line: 1, problem: "Unfixed" }],
          testChangeNotes: [],
          removedTests: [],
        }) + "\n",
      );
      const files = [{
        filename: "a.ts",
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+unfixed",
      }];
      const gh = (args: string[]): Promise<string> => {
        const path = args[1] ?? "";
        if (args[0] === "api" && path === "graphql") {
          return Promise.resolve(JSON.stringify({
            data: {
              search: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [pr],
              },
            },
          }));
        }
        if (path.endsWith("compare/X...head")) {
          return Promise.resolve(JSON.stringify({ status: "diverged" }));
        }
        if (path.endsWith("compare/main...X")) {
          return Promise.resolve(JSON.stringify({ files }));
        }
        if (path.endsWith("compare/main...head")) {
          return Promise.resolve(JSON.stringify({
            files,
            total_commits: 1,
            commits: [{ author: { login: "dependabot[bot]" } }],
          }));
        }
        if (path.includes("/files") || path.endsWith("/comments")) {
          return Promise.resolve("[]");
        }
        if (
          path.includes("/contents/review-checklists.json") ||
          path.includes("/contents/INTENT.md")
        ) {
          throw new Error("gh: Not Found (HTTP 404)");
        }
        if (args.includes("Accept: application/vnd.github.diff")) {
          return Promise.resolve("");
        }
        throw new Error(`unexpected gh ${args.join(" ")}`);
      };
      const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
      const dependabot = login === "app/dependabot";
      assertEquals(
        result.skipped["awaiting-fix"] ?? 0,
        dependabot ? 1 : 0,
        login,
      );
      assertEquals(
        result.ready.map((ready) => ready.number),
        dependabot ? [] : [41],
        login,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

// The base's required checks are strict, so upkeep arms native auto-merge
// (Issue #5693).
function strictBase(args: string[]): string | undefined {
  if (args[1] === "repos/acme/app/rules/branches/main") {
    return "required_status_checks";
  }
  if (args[1] === "repos/acme/app/rules/branches/main?per_page=100") {
    return JSON.stringify([[{
      type: "required_status_checks",
      parameters: { strict_required_status_checks_policy: true },
    }]]);
  }
  if (args[1] === "repos/acme/app/branches/main") {
    return JSON.stringify({ protection: null });
  }
  return undefined;
}

// Records every call; `pr merge` throws the GitHub error the issue reports.
function makeGh(depPr: ReturnType<typeof dependabotPr>) {
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const base = strictBase(args);
    if (base !== undefined) return Promise.resolve(base);
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(searchResult(depPr));
    }
    if (args[0] === "pr" && args[1] === "merge") {
      throw new Error(
        "gh pr merge: GraphQL: Resource not accessible by integration " +
          "(mergePullRequest)\nsecond line",
      );
    }
    if (args[0] === "api" && args[1]?.includes("/files")) {
      return Promise.resolve("[]");
    }
    // These repos have no INTENT.md (Issue #5675).
    if (args[0] === "api" && args[1]?.includes("/contents/INTENT.md")) {
      return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
    }
    // No PR comments: gh prints an empty JSON list (Issue #4398).
    if (args[0] === "api" && args[1]?.endsWith("/comments")) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("");
  };
  return { gh, calls };
}

Deno.test("a failing Dependabot auto-merge is reported and does not stop the pass", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const depPr = dependabotPr();
    const { gh } = makeGh(depPr);
    const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
    assertEquals(result.ready.length, 1);
    assertEquals(result.ready[0]!.number, 41);
    assertEquals(result.upkeep, [
      "acme/app#30 auto-merge failed: Could not enable auto-merge on PR #30 " +
      "(attempt 1/1): gh pr merge: GraphQL: " +
      "Resource not accessible by integration (mergePullRequest)",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed auto-merge is not retried at the same head, but is retried once the head changes", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const depPr = dependabotPr();
    const { gh } = makeGh(depPr);
    await pass(REPOS, FLEET, REVIEWER, { gh, dir });

    const { gh: gh2, calls: calls2 } = makeGh(depPr);
    const second = await pass(REPOS, FLEET, REVIEWER, { gh: gh2, dir });
    assertEquals(
      calls2.some((c) => c[0] === "pr" && c[1] === "merge"),
      false,
    );
    assertEquals(second.upkeep, []);
    assertEquals(second.ready.length, 1);

    const newHeadPr = dependabotPr("dep-head-2");
    const { gh: gh3, calls: calls3 } = makeGh(newHeadPr);
    await pass(REPOS, FLEET, REVIEWER, { gh: gh3, dir });
    assertEquals(
      calls3.some((c) => c[0] === "pr" && c[1] === "merge"),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pass counts a dismissed logged change-request with an unchanged diff as awaiting-fix (Issue #3063)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const record = {
      at: "2026-10-02T00:00:00Z",
      repo: "acme/app",
      number: 41,
      title: "feat: add widget",
      url: "https://github.com/acme/app/pull/41",
      headSha: "X",
      outcome: "changes_requested",
      summary: "",
      findings: [],
      testChangeNotes: [],
      removedTests: [],
    };
    await Deno.writeTextFile(
      `${dir}/log.jsonl`,
      `${JSON.stringify(record)}\n`,
    );
    const ahead = JSON.stringify({
      status: "ahead",
      total_commits: 1,
      commits: [{ sha: "m1", parents: [{ sha: "p0" }, { sha: "p1" }] }],
    });
    const files = JSON.stringify({
      files: [{
        filename: "a.ts",
        status: "modified",
        patch: "@@ -1,3 +1,4 @@\n+x",
      }],
    });
    const pr = {
      ...fleetPr(),
      headRefOid: "head",
      reviews: {
        nodes: [{
          author: { login: REVIEWER },
          state: "DISMISSED",
          body: "",
          commit: { oid: "X" },
        }],
      },
    };
    const search = JSON.stringify({
      data: {
        search: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [pr],
        },
      },
    });
    const gh = (args: string[]): Promise<string> => {
      if (args[0] === "api" && args[1] === "graphql") {
        return Promise.resolve(search);
      }
      const path = args[1] ?? "";
      if (path.endsWith("compare/X...head")) return Promise.resolve(ahead);
      if (path.endsWith("compare/main...X")) return Promise.resolve(files);
      if (path.endsWith("compare/main...head")) return Promise.resolve(files);
      if (path.includes("/files")) return Promise.resolve("[]");
      // No PR comments: gh prints an empty JSON list (Issue #4398).
      if (path.endsWith("/comments")) return Promise.resolve("[]");
      throw new Error(`unexpected gh ${args.join(" ")}`);
    };
    const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
    assertEquals(result.skipped["awaiting-fix"], 1);
    assertEquals(result.ready, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pass binds the version exception to findings from this PR's exact sent-back head (Issue #3713)", async () => {
  const record = {
    at: "2026-10-14T00:00:00Z",
    repo: "acme/app",
    number: 41,
    title: "feat: add widget",
    url: "https://github.com/acme/app/pull/41",
    headSha: "X",
    outcome: "changes_requested",
    summary: "Fix the widget",
    findings: [{ file: "a.ts", line: 1, problem: "Unfixed" }],
    testChangeNotes: [],
    removedTests: [],
  };
  const wrongFinding = [{ file: "VERSION", line: 1, problem: "Wrong version" }];
  for (
    const [records, awaiting] of [
      [[record], true],
      [[], false],
      [[{ ...record, findings: wrongFinding }], false],
      [
        [record, { ...record, repo: "elsewhere/app", findings: wrongFinding }],
        true,
      ],
      [[record, { ...record, number: 42, findings: wrongFinding }], true],
      [[record, { ...record, headSha: "other", findings: wrongFinding }], true],
      [
        [record, { ...record, outcome: "approved", findings: wrongFinding }],
        true,
      ],
    ] as [typeof record[], boolean][]
  ) {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        `${dir}/log.jsonl`,
        records.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      const pr = {
        ...fleetPr(),
        headRefOid: "head",
        reviews: {
          nodes: [{
            author: { login: REVIEWER },
            state: "CHANGES_REQUESTED",
            body: "",
            commit: { oid: "X" },
          }],
        },
      };
      const gh = (args: string[]) => {
        if (args[0] === "api" && args[1] === "graphql") {
          return Promise.resolve(
            JSON.stringify({
              data: {
                search: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [pr],
                },
              },
            }),
          );
        }
        const path = args[1] ?? "";
        if (path.endsWith("compare/X...head")) {
          return Promise.resolve(
            JSON.stringify({
              status: "ahead",
              total_commits: 2,
              commits: [{
                sha: "merge",
                parents: [{ sha: "p0" }, { sha: "p1" }],
              }, { sha: "bump", parents: [{ sha: "merge" }] }],
            }),
          );
        }
        const files = (from: string, to: string) =>
          JSON.stringify({
            files: [{
              filename: "VERSION",
              status: "modified",
              patch: `@@ -1 +1 @@\n-${from}\n+${to}`,
            }],
          });
        if (path.endsWith("compare/main...X")) {
          return Promise.resolve(files("1.32.4", "1.32.5"));
        }
        if (path.endsWith("compare/main...head")) {
          return Promise.resolve(files("1.32.5", "1.32.6"));
        }
        if (path.includes("/files")) return Promise.resolve("[]");
        // No PR comments: gh prints an empty JSON list (Issue #4398).
        if (path.endsWith("/comments")) return Promise.resolve("[]");
        if (
          path.includes("/contents/review-checklists.json") ||
          path.includes("/contents/INTENT.md")
        ) {
          throw new Error("gh: Not Found (HTTP 404)");
        }
        if (args.includes("Accept: application/vnd.github.diff")) {
          return Promise.resolve("");
        }
        throw new Error(`unexpected gh ${args.join(" ")}`);
      };
      const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
      assertEquals(
        result.skipped["awaiting-fix"] ?? 0,
        awaiting ? 1 : 0,
        JSON.stringify(records),
      );
      assertEquals(result.ready.length, awaiting ? 0 : 1);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("pass skips a held PR with an unchanged own diff as awaiting-owner, only on a current-policy hold record (Issue #4643)", async () => {
  const heldRecord = {
    at: "2026-10-02T00:00:00Z",
    repo: "acme/app",
    number: 41,
    title: "feat: add widget",
    url: "https://github.com/acme/app/pull/41",
    headSha: "X",
    outcome: "held",
    summary: "",
    findings: [],
    testChangeNotes: [],
    removedTests: [],
    holdPolicy: HOLD_POLICY_VERSION,
  };
  const ahead = JSON.stringify({
    status: "ahead",
    total_commits: 1,
    commits: [{ sha: "m1", parents: [{ sha: "p0" }, { sha: "p1" }] }],
  });
  const files = JSON.stringify({
    files: [{
      filename: "a.ts",
      status: "modified",
      patch: "@@ -1,3 +1,4 @@\n+x",
    }],
  });
  // A marker-bearing COMMENTED review at the earlier commit X is the hold.
  const pr = {
    ...fleetPr(),
    headRefOid: "head",
    reviews: {
      nodes: [{
        author: { login: REVIEWER },
        state: "COMMENTED",
        body: `Held for owner review\n\n_${REVIEW_MARKER}._`,
        commit: { oid: "X" },
      }],
    },
  };
  const search = JSON.stringify({
    data: {
      search: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [pr],
      },
    },
  });
  const gh = (args: string[]): Promise<string> => {
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(search);
    }
    const path = args[1] ?? "";
    if (path.endsWith("compare/X...head")) return Promise.resolve(ahead);
    if (path.endsWith("compare/main...X")) return Promise.resolve(files);
    if (path.endsWith("compare/main...head")) return Promise.resolve(files);
    if (path.includes("/files")) return Promise.resolve("[]");
    if (path.endsWith("/comments")) return Promise.resolve("[]");
    if (
      path.includes("/contents/review-checklists.json") ||
      path.includes("/contents/INTENT.md")
    ) {
      throw new Error("gh: Not Found (HTTP 404)");
    }
    if (args.includes("Accept: application/vnd.github.diff")) {
      return Promise.resolve("");
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  for (
    const [records, awaiting] of [
      [[heldRecord], true],
      // No log record: the hold is reviewed afresh.
      [[], false],
      // A hold made under another policy version is reviewed afresh.
      [[{ ...heldRecord, holdPolicy: HOLD_POLICY_VERSION + 1 }], false],
      // A record for another commit, PR or repo is not this PR's hold.
      [[{ ...heldRecord, headSha: "other" }], false],
      [[{ ...heldRecord, number: 42 }], false],
      [[{ ...heldRecord, repo: "elsewhere/app" }], false],
    ] as const
  ) {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(
        `${dir}/log.jsonl`,
        records.map((r) => JSON.stringify(r)).join("\n") +
          (records.length ? "\n" : ""),
      );
      const result = await pass(REPOS, FLEET, REVIEWER, { gh, dir });
      assertEquals(result.skipped["awaiting-owner"] ?? 0, awaiting ? 1 : 0);
      assertEquals(result.ready.length, awaiting ? 0 : 1);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
