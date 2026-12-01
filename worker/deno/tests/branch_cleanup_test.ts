/**
 * Tests for branch_cleanup.ts — Stale branch cleanup (Issue #468, #912).
 *
 * Uses injectable gh command function for testability.
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  cleanupMergedPrBranches,
  cleanupOrphanedLocalBranches,
  cleanupStaleRemoteBranches,
  findOpenPrNumber,
} from "../lib/branch_cleanup.ts";
import { branchCleanupCommand } from "../commands/branch_cleanup.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { mergedSweepWatermarkPath } from "../lib/merged_sweep_watermark.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a mock gh command function. */
function createMockGh(responses: Record<string, string | Error> = {}) {
  const calls: string[][] = [];

  const ghCommandFn = async (args: string[]): Promise<string> => {
    calls.push(args);
    const argsStr = args.join(" ");

    for (const [pattern, response] of Object.entries(responses)) {
      if (argsStr.includes(pattern)) {
        if (response instanceof Error) throw response;
        return response;
      }
    }

    return mergedHeadLookup(argsStr);
  };

  return { ghCommandFn, calls };
}

/**
 * The head commit every fixture's merged PR and live branch share, so a
 * branch the sweeps reach is still exactly what its PR merged (the
 * reused-name guard, GRQ-AutoTrader#6387). Tests of that guard override it.
 */
const MERGED_SHA = "a".repeat(40);

/** A `git/ref/heads/<branch>` response whose tip is {@link MERGED_SHA}. */
function refJson(branch: string, sha = MERGED_SHA): string {
  return JSON.stringify({
    ref: `refs/heads/${branch}`,
    object: { sha },
  });
}

/**
 * Default answers for the reused-name guard's two reads when a test names
 * neither: the branch tip and the merged PR's head are the same commit.
 */
function mergedHeadLookup(argsStr: string): string {
  const ref = argsStr.match(/^api repos\/\S+\/git\/ref\/heads\/(\S+)$/);
  if (ref) return refJson(ref[1]!);
  if (/^api repos\/\S+\/pulls\/\d+$/.test(argsStr)) {
    return JSON.stringify({ head: { sha: MERGED_SHA } });
  }
  return "";
}

// ---------------------------------------------------------------------------
// cleanupMergedPrBranches
// ---------------------------------------------------------------------------

Deno.test("branch cleanup - cleanupMergedPrBranches returns zero counts for empty repos", async () => {
  const result = await cleanupMergedPrBranches([], "testuser");
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 0);
  }
});

Deno.test("branch cleanup - GraphQL Forbidden stops the sweep and preserves the watermark", async () => {
  const dir = await Deno.makeTempDir({ prefix: "branch_cleanup_forbidden_" });
  const watermarkPath = mergedSweepWatermarkPath(dir);
  const original = JSON.stringify({
    version: 2,
    repos: { "org/first": { processed: [41] } },
  });
  await Deno.writeTextFile(watermarkPath, original);
  const calls: string[][] = [];
  const levels: string[] = [];
  const forbidden = 'Post "https://api.github.com/graphql": Forbidden';

  try {
    const result = await cleanupMergedPrBranches(
      ["org/first", "org/next"],
      "vibe-bot",
      {
        watermarkPath,
        logger: {
          warn: (message) => levels.push(`warn:${message}`),
          info: (message) => levels.push(`info:${message}`),
        },
        ghCommandFn: async (args) => {
          calls.push(args);
          throw new Error(forbidden);
        },
      },
    );

    assertEquals(result.ok, true);
    assertEquals(calls.length, 1);
    assertEquals(levels.length, 1);
    assertEquals(levels[0]?.startsWith("info:"), true);
    assertEquals(await Deno.readTextFile(watermarkPath), original);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("branch cleanup - primary quota refusal also stops later repositories", async () => {
  const calls: string[][] = [];
  const levels: string[] = [];
  const result = await cleanupMergedPrBranches(
    ["org/first", "org/next"],
    "vibe-bot",
    {
      logger: {
        warn: (message) => levels.push(`warn:${message}`),
        info: (message) => levels.push(`info:${message}`),
      },
      ghCommandFn: async (args) => {
        calls.push(args);
        throw new Error("GraphQL: API rate limit already exceeded");
      },
    },
  );

  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  assertEquals(levels.length, 1);
  assertEquals(levels[0]?.startsWith("info:"), true);
});

Deno.test("branch cleanup - a REST branch-list secondary refusal stops the repository sweep", async () => {
  const calls: string[][] = [];
  const levels: string[] = [];
  const forbidden = "You have exceeded a secondary rate limit";
  const result = await cleanupStaleRemoteBranches(
    ["org/first", "org/next"],
    "vibe-bot",
    {
      logger: {
        warn: (message) => levels.push(`warn:${message}`),
        info: (message) => levels.push(`info:${message}`),
      },
      ghCommandFn: async (args) => {
        calls.push(args);
        throw new Error(forbidden);
      },
    },
  );

  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  assertEquals(levels.length, 1);
  assertEquals(levels[0]?.startsWith("info:"), true);
});

for (const cached of [false, true]) {
  const stages = [
    ...(cached ? ["merged prefetch"] : []),
    "head safety query",
    "base safety query",
    "merged branch lookup",
    "branch tip read",
    "merged head read",
    "branch deletion",
  ];
  // The reused-name guard's two REST reads (GRQ-AutoTrader#6387) refuse
  // after the branch was counted as skipped.
  const guardStages = ["branch tip read", "merged head read"];
  for (const stage of stages) {
    Deno.test(`branch cleanup - stale ${cached ? "cached" : "uncached"} ${stage} refusal stops later branches and repos`, async () => {
      const dir = await Deno.makeTempDir({ prefix: "stale_cleanup_limit_" });
      const calls: string[][] = [];
      const afterRefusal: string[][] = [];
      const info: string[] = [];
      const warnings: string[] = [];
      let refused = false;
      const refusal = stage === "branch deletion" || guardStages.includes(stage)
        ? "You have exceeded a secondary rate limit"
        : 'Post "https://api.github.com/graphql": Forbidden';
      try {
        const result = await cleanupStaleRemoteBranches(
          ["org/first", "org/next"],
          "vibe-bot",
          {
            workDir: dir,
            cache: cached ? new IssueCache(`${dir}/cache`) : undefined,
            logger: {
              info: (message) => {
                info.push(message);
              },
              warn: (message) => {
                warnings.push(message);
              },
            },
            ghCommandFn: (args) => {
              calls.push([...args]);
              if (refused) afterRefusal.push([...args]);
              let currentStage: string;
              let response: string;
              if (args[0] === "api" && args[1]?.endsWith("/branches")) {
                return Promise.resolve("issue-1-fix\nissue-2-later\n");
              } else if (args.includes("--author")) {
                currentStage = "merged prefetch";
                response = "[]";
              } else if (args.includes("open")) {
                currentStage = args.includes("--head")
                  ? "head safety query"
                  : "base safety query";
                response = "";
              } else if (args.includes("merged")) {
                currentStage = "merged branch lookup";
                response = cached
                  ? JSON.stringify([{
                    number: 42,
                    title: "Fix",
                    headRefName: "issue-1-fix",
                  }])
                  : "42";
              } else if (args.includes("DELETE")) {
                currentStage = "branch deletion";
                response = "";
              } else if (args[1]?.includes("/git/ref/heads/")) {
                currentStage = "branch tip read";
                response = mergedHeadLookup(args.join(" "));
              } else if (/\/pulls\/\d+$/.test(args[1] ?? "")) {
                currentStage = "merged head read";
                response = mergedHeadLookup(args.join(" "));
              } else {
                throw new Error(`Unexpected test request: ${args.join(" ")}`);
              }
              if (currentStage === stage && !refused) {
                refused = true;
                return Promise.reject(new Error(refusal));
              }
              return Promise.resolve(response);
            },
          },
        );
        assertEquals(
          refused,
          true,
          "the fixture must reach the intended refusal stage",
        );
        assertEquals(afterRefusal, [], "no request may follow the refusal");
        assertEquals(
          calls.some((args) =>
            args.some((arg) =>
              arg.includes("org/next") || arg.includes("issue-2-later")
            )
          ),
          false,
        );
        assertEquals(result, {
          ok: true,
          value: {
            deletedCount: 0,
            skippedCount:
              stage.includes("safety") || guardStages.includes(stage) ? 1 : 0,
          },
        });
        assertEquals(warnings, []);
        assertEquals(info.length, 1);
        assertStringIncludes(info[0]!, refusal);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}

/** Journal entries written under `workDir`, parsed. */
async function readSelfHealJournal(
  workDir: string,
): Promise<
  Array<{ module: string; action: string; result: string; reason: string }>
> {
  const text = await Deno.readTextFile(`${workDir}/logs/self-heal.jsonl`);
  return text.trim().split("\n").map((line) => JSON.parse(line));
}

const secondaryLimit = "You have exceeded a secondary rate limit";
const graphqlForbidden = 'Post "https://api.github.com/graphql": Forbidden';

for (
  const stage of [
    "ref probe",
    "safety query",
    "branch tip read",
    "merged head read",
    "branch deletion",
  ]
) {
  Deno.test(`branch cleanup - merged sweep keeps the ok summary for a branch deleted before a later ${stage} refusal`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "merged_cleanup_flush_" });
    const calls: string[][] = [];
    const afterRefusal: string[][] = [];
    // The first ref read per branch is the cheap probe; the second is the
    // reused-name guard's tip read (GRQ-AutoTrader#6387).
    const probed = new Set<string>();
    let refused = false;
    try {
      const result = await cleanupMergedPrBranches(
        ["org/first", "org/next"],
        "vibe-bot",
        {
          workDir: dir,
          logger: { warn: () => {}, info: () => {} },
          ghCommandFn: (args) => {
            calls.push([...args]);
            if (refused) afterRefusal.push([...args]);
            const joined = args.join(" ");
            const later = joined.includes("issue-2-later");
            const refuse = (message: string) => {
              refused = true;
              return Promise.reject(new Error(message));
            };
            if (joined.includes("--state merged")) {
              return Promise.resolve(JSON.stringify([
                { number: 1, title: "One", headRefName: "issue-1-fix" },
                { number: 2, title: "Two", headRefName: "issue-2-later" },
              ]));
            }
            if (joined.includes("git/ref/heads/")) {
              const read = probed.has(joined) ? "branch tip read" : "ref probe";
              probed.add(joined);
              if (later && stage === read) {
                return refuse(
                  read === "ref probe" ? graphqlForbidden : secondaryLimit,
                );
              }
              return Promise.resolve(
                refJson(later ? "issue-2-later" : "issue-1-fix"),
              );
            }
            if (joined.endsWith("/pulls/2") && stage === "merged head read") {
              return refuse(secondaryLimit);
            }
            if (joined.includes("--state open")) {
              return later && stage === "safety query"
                ? refuse(graphqlForbidden)
                : Promise.resolve("");
            }
            if (joined.includes("-X DELETE")) {
              return later && stage === "branch deletion"
                ? refuse(secondaryLimit)
                : Promise.resolve("");
            }
            const lookup = mergedHeadLookup(joined);
            if (lookup) return Promise.resolve(lookup);
            throw new Error(`Unexpected test request: ${joined}`);
          },
        },
      );

      assertEquals(refused, true, "the fixture must reach the refusal");
      assertEquals(
        afterRefusal.length,
        0,
        "no request may follow the refusal",
      );
      assertEquals(
        calls.some((args) => args.some((arg) => arg.includes("org/next"))),
        false,
      );
      assertEquals(result.ok, true);
      if (result.ok) assertEquals(result.value.deletedCount, 1);
      const ok = (await readSelfHealJournal(dir)).filter((e) =>
        e.result === "ok"
      );
      assertEquals(ok.length, 1);
      assertEquals(ok[0]?.module, "branch_cleanup");
      assertEquals(ok[0]?.action, "merged_branch_delete");
      assertStringIncludes(ok[0]!.reason, "org/first: deleted 1 merged-PR");
      assertStringIncludes(ok[0]!.reason, "issue-1-fix");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (
  const [stage, cached] of [
    ["safety query", false],
    ["merged lookup", false],
    ["merged lookup", true],
    ["branch tip read", false],
    ["branch tip read", true],
    ["merged head read", false],
    ["merged head read", true],
    ["branch deletion", false],
  ] as const
) {
  Deno.test(
    `branch cleanup - stale ${
      cached ? "cached" : "uncached"
    } sweep keeps the ok summary for a branch deleted before a later ${stage} refusal`,
    async () => {
      const dir = await Deno.makeTempDir({ prefix: "stale_cleanup_flush_" });
      const calls: string[][] = [];
      const afterRefusal: string[][] = [];
      let refused = false;
      try {
        const result = await cleanupStaleRemoteBranches(
          ["org/first", "org/next"],
          "vibe-bot",
          {
            workDir: dir,
            cache: cached ? new IssueCache(`${dir}/cache`) : undefined,
            logger: { warn: () => {}, info: () => {} },
            ghCommandFn: (args) => {
              calls.push([...args]);
              if (refused) afterRefusal.push([...args]);
              const joined = args.join(" ");
              const later = joined.includes("issue-2-later");
              const refuse = (message: string) => {
                refused = true;
                return Promise.reject(new Error(message));
              };
              if (args[0] === "api" && args[1]?.endsWith("/branches")) {
                return Promise.resolve("issue-1-fix\nissue-2-later\n");
              }
              if (args.includes("open")) {
                return later && stage === "safety query"
                  ? refuse(graphqlForbidden)
                  : Promise.resolve("");
              }
              if (args.includes("--author")) return Promise.resolve("[]");
              if (args.includes("merged")) {
                if (later && stage === "merged lookup") {
                  return refuse(graphqlForbidden);
                }
                // The later branch's merged PR is #43, so the guard's head
                // read for it is told apart from the first branch's.
                const number = later ? 43 : 42;
                return Promise.resolve(
                  cached
                    ? JSON.stringify([{
                      number,
                      title: "Fix",
                      headRefName: later ? "issue-2-later" : "issue-1-fix",
                    }])
                    : `${number}`,
                );
              }
              if (joined.includes("git/ref/heads/")) {
                return later && stage === "branch tip read"
                  ? refuse(secondaryLimit)
                  : Promise.resolve(mergedHeadLookup(joined));
              }
              if (joined.endsWith("/pulls/43")) {
                return stage === "merged head read"
                  ? refuse(secondaryLimit)
                  : Promise.resolve(mergedHeadLookup(joined));
              }
              if (args.includes("DELETE")) {
                return later && stage === "branch deletion"
                  ? refuse(secondaryLimit)
                  : Promise.resolve("");
              }
              const lookup = mergedHeadLookup(joined);
              if (lookup) return Promise.resolve(lookup);
              throw new Error(`Unexpected test request: ${joined}`);
            },
          },
        );

        assertEquals(refused, true, "the fixture must reach the refusal");
        assertEquals(
          afterRefusal.length,
          0,
          "no request may follow the refusal",
        );
        assertEquals(
          calls.some((args) => args.some((arg) => arg.includes("org/next"))),
          false,
        );
        assertEquals(result.ok, true);
        if (result.ok) assertEquals(result.value.deletedCount, 1);
        const ok = (await readSelfHealJournal(dir)).filter((e) =>
          e.result === "ok"
        );
        assertEquals(ok.length, 1);
        assertEquals(ok[0]?.module, "branch_cleanup");
        assertEquals(ok[0]?.action, "stale_remote_delete");
        assertStringIncludes(ok[0]!.reason, "org/first: deleted 1 stale");
        assertStringIncludes(ok[0]!.reason, "issue-1-fix");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}

Deno.test("branch cleanup - cleanupMergedPrBranches deletes merged branches", async () => {
  // Issue #1787: cleanupMergedPrBranches now reads through
  // `fetchMergedPRsByUser`, which expects JSON output from
  // `gh pr list --json number,title,headRefName`.
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      { number: 1, title: "Fix issue 1", headRefName: "issue-1-fix" },
      { number: 2, title: "Update issue 2", headRefName: "issue-2-update" },
    ]),
    // findOpenPrNumber without cache uses the legacy
    // `--jq ".[0].number"` path; `null` represents the no-PR case.
    "--state open": "",
    "git/ref/heads/issue-1": refJson("issue-1-fix"),
    "git/ref/heads/issue-2": refJson("issue-2-update"),
    "-X DELETE": "", // Successful deletion
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 2);
    assertEquals(result.value.skippedCount, 0);
  }

  // Verify deletion was called
  const deleteCalls = calls.filter((c) => c.join(" ").includes("-X DELETE"));
  assertEquals(deleteCalls.length, 2);
});

Deno.test("branch cleanup - cleanupMergedPrBranches skips branches with open PRs", async () => {
  const { ghCommandFn } = createMockGh({
    // Issue #1787: merged-PR fetch is now JSON-shaped.
    "--state merged": JSON.stringify([
      { number: 1, title: "Fix issue 1", headRefName: "issue-1-fix" },
    ]),
    // findOpenPrNumber without cache still uses the legacy
    // `--jq ".[0].number"` path that returns a bare number.
    "--state open": "42",
    "git/ref/heads/": refJson("issue-1-fix"),
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});

Deno.test("branch cleanup - cleanupMergedPrBranches handles gh errors gracefully", async () => {
  const { ghCommandFn } = createMockGh({
    "--state merged": new Error("API rate limit exceeded"),
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 0);
  }
});

Deno.test("branch cleanup - cleanupMergedPrBranches never deletes a milestone branch", async () => {
  // Issue #3913: a milestone summary PR's head branch is the long-lived
  // `milestone/<slug>` collection branch. GitHub's delete_branch_on_merge
  // already removes it when the summary PR merges, so the only way this scan
  // can still see it is when the branch was recreated for the milestone's
  // remaining open children — deleting it there strands those children and
  // auto-closes any child PR based on it.
  const milestoneBranch = "milestone/3872-security-scan-overflow";
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      { number: 3896, title: "Milestone: #3872", headRefName: milestoneBranch },
    ]),
    "--state open": "",
    "git/ref/heads/": refJson(milestoneBranch),
    "-X DELETE": "",
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }

  const deleteCalls = calls.filter((c) => c.join(" ").includes("-X DELETE"));
  assertEquals(deleteCalls.length, 0);
});

Deno.test("branch cleanup - cleanupMergedPrBranches still deletes issue branches alongside a protected one", async () => {
  // Issue #3913: the milestone guard must skip only the protected branch —
  // ordinary `issue-*` branches in the same batch are still cleaned up.
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      { number: 1, title: "Fix issue 1", headRefName: "issue-1-fix" },
      { number: 2, title: "Milestone: #3872", headRefName: "milestone/3872-x" },
    ]),
    "--state open": "",
    "git/ref/heads/": refJson("issue-1-fix"),
    "-X DELETE": "",
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 1);
    assertEquals(result.value.skippedCount, 1);
  }

  const deleteCalls = calls.filter((c) => c.join(" ").includes("-X DELETE"));
  assertEquals(deleteCalls.length, 1);
  assertEquals(deleteCalls[0]?.join(" ").includes("issue-1-fix"), true);
});

Deno.test("branch cleanup - cleanupMergedPrBranches keeps a branch an open PR is based on", async () => {
  // Issue #3931: deleting a branch that open PRs are stacked on makes GitHub
  // close them — that is how PR #3928 died when milestone/3872-… vanished.
  // The head-only guard (Issue #386) never saw it.
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      { number: 1, title: "Fix issue 1", headRefName: "issue-1-fix" },
    ]),
    // Ordered before the generic "--state open" key so the base query wins.
    "--base issue-1-fix": "3928",
    "--state open": "",
    "git/ref/heads/": refJson("issue-1-fix"),
    "-X DELETE": "",
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
  assertEquals(
    calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
    0,
  );
});

Deno.test("branch cleanup - cleanupMergedPrBranches keeps the branch when the safety query fails", async () => {
  // Issue #3931/#3234: an unreadable check is not permission to delete.
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      { number: 1, title: "Fix issue 1", headRefName: "issue-1-fix" },
    ]),
    "--state open": new Error("API rate limit exceeded"),
    "git/ref/heads/": refJson("issue-1-fix"),
    "-X DELETE": "",
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
  assertEquals(
    calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// cleanupOrphanedLocalBranches
// ---------------------------------------------------------------------------

Deno.test("branch cleanup - cleanupOrphanedLocalBranches handles non-git directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "non-git-test-" });
  try {
    const result = await cleanupOrphanedLocalBranches("main", { cwd: dir });
    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value.deletedCount, 0);
    }
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// cleanupStaleRemoteBranches
// ---------------------------------------------------------------------------

Deno.test("branch cleanup - cleanupStaleRemoteBranches returns zero for empty repos", async () => {
  const result = await cleanupStaleRemoteBranches([], "testuser");
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 0);
  }
});

Deno.test("branch cleanup - cleanupStaleRemoteBranches deletes branches for merged PRs", async () => {
  const { ghCommandFn } = createMockGh({
    "repos/org/repo/branches": "issue-1-fix\nissue-2-update\n",
    "--state open": "", // No open PRs
    "--state merged": "42", // Merged PR exists
    "-X DELETE": "", // Successful deletion
  });

  const result = await cleanupStaleRemoteBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 2);
    assertEquals(result.value.skippedCount, 0);
  }
});

Deno.test("branch cleanup - cleanupStaleRemoteBranches journals one ok summary when the sweep finishes without a stop", async () => {
  await withSandboxedWorkDir(async (workDir) => {
    const { ghCommandFn } = createMockGh({
      "repos/org/repo/branches": "issue-1-fix\nissue-2-update\n",
      "--state open": "",
      "--state merged": "42",
      "-X DELETE": "",
    });

    const result = await cleanupStaleRemoteBranches(
      ["org/repo"],
      "testuser",
      { ghCommandFn, workDir },
    );

    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.deletedCount, 2);
    const ok = (await readSelfHealJournal(workDir)).filter((e) =>
      e.result === "ok"
    );
    assertEquals(ok.length, 1);
    assertEquals(ok[0]?.module, "branch_cleanup");
    assertEquals(ok[0]?.action, "stale_remote_delete");
    assertStringIncludes(ok[0]!.reason, "org/repo: deleted 2 stale remote");
  });
});

Deno.test("branch cleanup - cleanupStaleRemoteBranches skips branches with open PRs", async () => {
  const { ghCommandFn } = createMockGh({
    "repos/org/repo/branches": "issue-1-fix\n",
    "--state open": "42", // Open PR exists
  });

  const result = await cleanupStaleRemoteBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});

Deno.test("branch cleanup - cleanupStaleRemoteBranches keeps a branch a stacked PR is based on", async () => {
  // Issue #3931: an `issue-*` branch can be the base of a stacked child PR
  // just as a milestone branch can — deleting it closes that PR.
  const { ghCommandFn, calls } = createMockGh({
    "repos/org/repo/branches": "issue-1-fix\n",
    "--base issue-1-fix": "77",
    "--state open": "",
    "--state merged": "42",
    "-X DELETE": "",
  });

  const result = await cleanupStaleRemoteBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
  assertEquals(
    calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// Issue #1787: cache-routed paths
// ---------------------------------------------------------------------------

async function makeTempCache(): Promise<
  { cache: IssueCache; cleanup: () => Promise<void> }
> {
  const dir = await Deno.makeTempDir({ prefix: "branch-cache-" });
  const cache = new IssueCache(dir);
  return {
    cache,
    cleanup: () => Deno.remove(dir, { recursive: true }).catch(() => undefined),
  };
}

Deno.test("branch cleanup - findOpenPrNumber routes through cache when provided", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const ghFn = async (args: string[]): Promise<string> => {
      calls.push(args);
      return JSON.stringify([
        {
          number: 99,
          title: "Open",
          baseRefName: "main",
          headRefName: "issue-99",
          body: "",
          url: "https://github.com/o/r/pull/99",
        },
      ]);
    };
    const first = await findOpenPrNumber("o/r", "issue-99", ghFn, cache);
    const second = await findOpenPrNumber("o/r", "issue-99", ghFn, cache);
    assertEquals(first, "99");
    assertEquals(second, "99");
    // Only one network call — second is served from cache.
    assertEquals(calls.length, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("branch cleanup - findOpenPrNumber returns null when no head match in cache", async () => {
  // Issue #1796: refactored to use `fetchPRsByBranch` — gh applies the
  // `--head` filter server-side, so the realistic mock for "no PR for
  // this branch" is an empty list rather than a non-matching PR.
  const { cache, cleanup } = await makeTempCache();
  try {
    const ghFn = async (_args: string[]): Promise<string> => "[]";
    const result = await findOpenPrNumber("o/r", "issue-99", ghFn, cache);
    assertEquals(result, null);
  } finally {
    await cleanup();
  }
});

Deno.test("branch cleanup - cleanupMergedPrBranches with cache reuses fetchMergedPRsByUser cache", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let mergedListCalls = 0;
    const ghFn = async (args: string[]): Promise<string> => {
      const argsStr = args.join(" ");
      if (argsStr.includes("--state merged") && argsStr.includes("--author")) {
        mergedListCalls++;
        return JSON.stringify([
          { number: 1, title: "Fix", headRefName: "issue-1" },
        ]);
      }
      if (argsStr.includes("--state open")) return JSON.stringify([]); // cache-routed
      if (argsStr.includes("git/ref/heads")) {
        return JSON.stringify({ ref: "refs/heads/issue-1" });
      }
      if (argsStr.includes("-X DELETE")) return "";
      return "";
    };

    // First invocation populates the cache.
    await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: ghFn,
      cache,
    });
    // Second invocation reuses the cached merged-PR list.
    await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: ghFn,
      cache,
    });

    assertEquals(
      mergedListCalls,
      1,
      "merged-PR list should be cached across invocations",
    );
  } finally {
    await cleanup();
  }
});

// ---------------------------------------------------------------------------
// GraphQL-budget fixes (Issue #4255): ref probe first, sweep watermark
// ---------------------------------------------------------------------------

/**
 * Run a test body against a throwaway work directory, which the sweep is
 * told about through `CleanupOptions.workDir` so `emitSelfHealEventAuto`
 * cannot forge events into the production self-heal log (Issue #4250).
 *
 * The directory used to be set on the process as `WORK_DIR`, which raced
 * every other worker sharing it — and, since #4250 made the sink explicit,
 * sandboxed nothing at all: the emitter stopped reading the environment,
 * so the variable this helper set was no longer consulted by anything.
 * Passing the directory is both parallel-safe and an actual sandbox
 * (Issue #966).
 */
async function withSandboxedWorkDir(
  body: (tempDir: string) => Promise<void>,
): Promise<void> {
  const tempDir = await Deno.makeTempDir();
  try {
    await body(tempDir);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
}

Deno.test("branch cleanup - a missing branch is skipped before any open-PR assessment (Issue #4255)", async () => {
  await withSandboxedWorkDir(async (workDir) => {
    // The ref probe 404s: the branch was deleted on an earlier cycle. The
    // two-GraphQL-call assessment must never run for it.
    const { ghCommandFn, calls } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 7, title: "Fix issue 7", headRefName: "issue-7-fix" },
      ]),
      "git/ref/heads/issue-7-fix": new Error("HTTP 404: Not Found"),
    });

    const result = await cleanupMergedPrBranches(
      ["org/repo"],
      "testuser",
      { ghCommandFn, workDir },
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value.deletedCount, 0);
      assertEquals(result.value.skippedCount, 0);
      assertEquals(result.value.skippedMissingCount, 1);
      assertEquals(result.value.assessedCount, 0);
    }
    const assessmentCalls = calls.filter((c) =>
      c.join(" ").includes("--state open")
    );
    assertEquals(
      assessmentCalls.length,
      0,
      "no GraphQL open-PR assessment may run for a branch that is already gone",
    );
  });
});

Deno.test("branch cleanup - the ref probe runs before the assessment for a live branch (Issue #4255)", async () => {
  await withSandboxedWorkDir(async (workDir) => {
    const { ghCommandFn, calls } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 8, title: "Fix issue 8", headRefName: "issue-8-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-8-fix": refJson("issue-8-fix"),
      "-X DELETE": "",
    });

    const result = await cleanupMergedPrBranches(
      ["org/repo"],
      "testuser",
      { ghCommandFn, workDir },
    );

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value.deletedCount, 1);
      assertEquals(result.value.assessedCount, 1);
      assertEquals(result.value.skippedMissingCount, 0);
    }
    const probeIndex = calls.findIndex((c) =>
      c.join(" ").includes("git/ref/heads/issue-8-fix")
    );
    const assessIndex = calls.findIndex((c) =>
      c.join(" ").includes("--state open")
    );
    assert(probeIndex >= 0 && assessIndex >= 0, "both calls must happen");
    assert(
      probeIndex < assessIndex,
      "the cheap REST existence probe must precede the GraphQL assessment",
    );
  });
});

Deno.test("branch cleanup - the sweep's self-heal events land in the injected work dir (Issue #966)", async () => {
  const { setSelfHealEventsWorkDir } = await import(
    "../lib/self_heal_events.ts"
  );
  await withSandboxedWorkDir(async (workDir) => {
    // Unwired sink: without the option the sweep emits nothing at all
    // (Issue #4250), so anything that appears under `workDir` got there
    // through the parameter and through nothing else.
    setSelfHealEventsWorkDir(undefined);
    try {
      const { ghCommandFn } = createMockGh({
        "--state merged": JSON.stringify([
          { number: 9, title: "Fix issue 9", headRefName: "issue-9-fix" },
        ]),
        "--state open": "",
        "git/ref/heads/issue-9-fix": refJson("issue-9-fix"),
        "-X DELETE": "",
      });
      const result = await cleanupMergedPrBranches(
        ["org/repo"],
        "testuser",
        { ghCommandFn, workDir },
      );
      assertEquals(result.ok, true);

      const log = await Deno.readTextFile(`${workDir}/logs/self-heal.jsonl`);
      assertStringIncludes(log, "merged_branch_delete");
      assertStringIncludes(log, "issue-9-fix");
    } finally {
      setSelfHealEventsWorkDir(undefined);
    }
  });

  // And with no directory passed and no sink wired, the same sweep writes
  // nowhere — the guarantee #4250 bought, which the parameter must not
  // quietly undo.
  await withSandboxedWorkDir(async (workDir) => {
    setSelfHealEventsWorkDir(undefined);
    const { ghCommandFn } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 9, title: "Fix issue 9", headRefName: "issue-9-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-9-fix": refJson("issue-9-fix"),
      "-X DELETE": "",
    });
    const result = await cleanupMergedPrBranches(
      ["org/repo"],
      "testuser",
      { ghCommandFn },
    );
    assertEquals(result.ok, true);
    assertEquals([...Deno.readDirSync(workDir)], []);
  });
});

Deno.test("branch cleanup - the sweep watermark suppresses per-branch calls on the next cycle (Issue #4255)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const responses = {
      "--state merged": JSON.stringify([
        { number: 5, title: "Fix issue 5", headRefName: "issue-5-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-5-fix": refJson("issue-5-fix"),
      "-X DELETE": "",
    };

    const first = createMockGh(responses);
    const r1 = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: first.ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });
    assertEquals(r1.ok, true);
    if (r1.ok) assertEquals(r1.value.deletedCount, 1);

    // Same 30-PR window next cycle: everything is at or below the
    // watermark, so the only call is the merged-PR list itself.
    const second = createMockGh(responses);
    const r2 = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: second.ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });
    assertEquals(r2.ok, true);
    if (r2.ok) {
      assertEquals(r2.value.deletedCount, 0);
      assertEquals(r2.value.skippedMissingCount, 0);
      assertEquals(r2.value.assessedCount, 0);
    }
    assertEquals(
      second.calls.length,
      1,
      "the second cycle must issue only the merged-PR list call",
    );
  });
});

/** Collect warnings so a test can assert the sweep failed loud. */
function recordingWarn(): {
  warnings: string[];
  logger: { warn(m: string): void };
} {
  const warnings: string[] = [];
  return { warnings, logger: { warn: (m: string) => warnings.push(m) } };
}

/** `org/repo`'s processed set in a v2 state file; `[]` when never saved. */
async function processedFor(path: string): Promise<number[]> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  const state = JSON.parse(text);
  assertEquals(state.version, 2, "the sweep must persist the v2 processed set");
  return state.repos["org/repo"]?.processed ?? [];
}

Deno.test("branch cleanup - an unsafe skip is left unprocessed so the branch is revisited (Issue #4255, #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const responses = {
      "--state merged": JSON.stringify([
        { number: 10, title: "Fix issue 10", headRefName: "issue-10-fix" },
        { number: 12, title: "Fix issue 12", headRefName: "issue-12-fix" },
      ]),
      // issue-10-fix is still the head of open PR 42 — unsafe to delete.
      "--head issue-10-fix": "42",
      "--state open": "",
      "git/ref/heads/issue-10-fix": refJson("issue-10-fix"),
      "git/ref/heads/issue-12-fix": refJson("issue-12-fix"),
      "-X DELETE": "",
    };

    const first = createMockGh(responses);
    const r1 = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: first.ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });
    assertEquals(r1.ok, true);
    if (r1.ok) {
      assertEquals(r1.value.deletedCount, 1);
      assertEquals(r1.value.skippedCount, 1);
    }

    assertEquals(
      await processedFor(watermarkPath),
      [12],
      "only the deleted branch's PR is processed; the unsafe one is reconsidered",
    );
  });
});

Deno.test("branch cleanup - a corrupt watermark file is treated as empty (Issue #4255)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    await Deno.writeTextFile(watermarkPath, "{not json");

    const { ghCommandFn } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 3, title: "Fix issue 3", headRefName: "issue-3-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-3-fix": refJson("issue-3-fix"),
      "-X DELETE": "",
    });
    const { warnings, logger } = recordingWarn();
    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
      logger,
    });
    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.deletedCount, 1);

    assertEquals(
      await processedFor(watermarkPath),
      [3],
      "the sweep must recover and re-persist",
    );
    assert(warnings.some((w) => w.includes("not valid JSON")));
  });
});

// ---------------------------------------------------------------------------
// Processed-set store (Issue #2832): merge-order independent
// ---------------------------------------------------------------------------

Deno.test("branch cleanup - a PR merged out of order is still swept when a higher one is processed (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    await Deno.writeTextFile(
      watermarkPath,
      JSON.stringify({
        version: 2,
        repos: { "org/repo": { processed: [200] } },
      }),
    );
    const { ghCommandFn, calls } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 200, title: "Fix issue 200", headRefName: "issue-200-fix" },
        { number: 150, title: "Fix issue 150", headRefName: "issue-150-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-150-fix": refJson("issue-150-fix"),
      "-X DELETE": "",
    });

    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });

    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.deletedCount, 1);
    const joined = calls.map((c) => c.join(" "));
    assert(
      joined.includes(
        "api -X DELETE repos/org/repo/git/refs/heads/issue-150-fix",
      ),
      "PR 150's branch must be deleted although PR 200 is already processed",
    );
    assert(
      !joined.some((c) => c.includes("issue-200-fix")),
      "the processed PR 200 must not be probed again",
    );
    assertEquals(await processedFor(watermarkPath), [150, 200]);
  });
});

Deno.test("branch cleanup - an already-gone branch is marked processed (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const { ghCommandFn } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 21, title: "Fix issue 21", headRefName: "issue-21-fix" },
        { number: 22, title: "Fix issue 22", headRefName: "issue-22-fix" },
      ]),
      "--state open": "",
      // 21: the probe already 404s.
      "git/ref/heads/issue-21-fix": new Error("gh: Not Found (HTTP 404)"),
      // 22: gone between the probe and the delete — GitHub answers 422.
      "git/ref/heads/issue-22-fix": refJson("issue-22-fix"),
      "-X DELETE": new Error(
        "gh: Reference does not exist (HTTP 422)",
      ),
    });

    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });

    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value.deletedCount, 0);
      assertEquals(result.value.skippedMissingCount, 2);
    }
    assertEquals(await processedFor(watermarkPath), [21, 22]);
  });
});

Deno.test("branch cleanup - a failed delete is logged, left unprocessed and retried next sweep (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const responses = {
      "--state merged": JSON.stringify([
        { number: 31, title: "Fix issue 31", headRefName: "issue-31-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-31-fix": refJson("issue-31-fix"),
      "-X DELETE": new Error("gh: Server Error (HTTP 502)"),
    };
    const { warnings, logger } = recordingWarn();

    const first = createMockGh(responses);
    await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: first.ghCommandFn,
      watermarkPath,
      workDir: tempDir,
      logger,
    });
    assertEquals(await processedFor(watermarkPath), []);
    assert(
      warnings.some((w) =>
        w.includes("issue-31-fix") && w.includes("HTTP 502")
      ),
      `the failed delete must be logged, got: ${JSON.stringify(warnings)}`,
    );

    const second = createMockGh(responses);
    await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn: second.ghCommandFn,
      watermarkPath,
      workDir: tempDir,
      logger,
    });
    assert(
      second.calls.some((c) => c.join(" ").includes("-X DELETE")),
      "the next sweep must retry the delete",
    );
  });
});

Deno.test("branch cleanup - an inconclusive ref probe is logged and left unprocessed (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const { ghCommandFn, calls } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 41, title: "Fix issue 41", headRefName: "issue-41-fix" },
      ]),
      "git/ref/heads/issue-41-fix": new Error("gh: Server Error (HTTP 503)"),
    });
    const { warnings, logger } = recordingWarn();

    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
      logger,
    });

    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.skippedMissingCount, 0);
    assert(!calls.some((c) => c.join(" ").includes("-X DELETE")));
    assertEquals(await processedFor(watermarkPath), []);
    assert(warnings.some((w) => w.includes("issue-41-fix")));
  });
});

Deno.test("branch cleanup - a failed merged-PR fetch leaves the state file unchanged (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    const before = JSON.stringify(
      { version: 2, repos: { "org/repo": { processed: [5, 6] } } },
    );
    await Deno.writeTextFile(watermarkPath, before);
    const { ghCommandFn } = createMockGh({
      "--state merged": new Error("gh: Server Error (HTTP 500)"),
    });
    const { warnings, logger } = recordingWarn();

    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
      logger,
    });

    assertEquals(result.ok, true);
    assertEquals(await Deno.readTextFile(watermarkPath), before);
    assert(
      warnings.some((w) => w.includes("org/repo") && w.includes("HTTP 500")),
      `the failed fetch must be logged, got: ${JSON.stringify(warnings)}`,
    );
  });
});

Deno.test("branch cleanup - a legacy v1 watermark file reads as empty so the window is caught up (Issue #2832)", async () => {
  await withSandboxedWorkDir(async (tempDir) => {
    const watermarkPath = `${tempDir}/merged_sweep_watermarks.json`;
    // v1 said "everything up to 300 is done" — which hid PR 150's branch.
    await Deno.writeTextFile(
      watermarkPath,
      JSON.stringify({ "org/repo": 300 }),
    );
    const { ghCommandFn } = createMockGh({
      "--state merged": JSON.stringify([
        { number: 150, title: "Fix issue 150", headRefName: "issue-150-fix" },
      ]),
      "--state open": "",
      "git/ref/heads/issue-150-fix": refJson("issue-150-fix"),
      "-X DELETE": "",
    });

    const result = await cleanupMergedPrBranches(["org/repo"], "testuser", {
      ghCommandFn,
      watermarkPath,
      workDir: tempDir,
    });

    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.deletedCount, 1);
    assertEquals(await processedFor(watermarkPath), [150]);
  });
});

// ---------------------------------------------------------------------------
// Worktree `+` marker parsing and event aggregation (Issue #4306)
// ---------------------------------------------------------------------------

async function runCleanupGit(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string }> {
  const cmd = new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: {
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...NO_HOST_GIT_CONFIG,
    },
  });
  const out = await cmd.output();
  return { code: out.code, stdout: new TextDecoder().decode(out.stdout) };
}

Deno.test("branch cleanup - worktree '+' marker never becomes a branch name, and only real deletions are counted (Issue #4306)", async () => {
  const { setSelfHealEventsWorkDir } = await import(
    "../lib/self_heal_events.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_4306_" });
  const eventsDir = `${tmp}/events`;
  setSelfHealEventsWorkDir(eventsDir);
  try {
    // Bare origin plus a seeded clone.
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    await Deno.mkdir(origin, { recursive: true });
    await runCleanupGit(["init", "--bare", "-b", "main"], origin);
    await runCleanupGit(["clone", origin, clone], tmp);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);
    await runCleanupGit(["push", "origin", "main"], clone);

    // Two branches pushed then deleted on the remote: one plain, one
    // checked out in a linked worktree (shows as `+ name` in branch -vv).
    for (const b of ["feat-gone", "wt-gone"]) {
      await runCleanupGit(["branch", b, "main"], clone);
      await runCleanupGit(["push", "-u", "origin", b], clone);
    }
    await runCleanupGit(["worktree", "add", `${tmp}/wt`, "wt-gone"], clone);
    await runCleanupGit(["push", "origin", ":feat-gone"], clone);
    await runCleanupGit(["push", "origin", ":wt-gone"], clone);

    const result = await cleanupOrphanedLocalBranches("main", { cwd: clone });
    assert(result.ok);
    // Only the plain branch is deletable; the worktree-checked-out one
    // fails its delete and must not be counted.
    assertEquals(result.value.deletedCount, 1);

    const branches = (await runCleanupGit(["branch"], clone)).stdout;
    assert(!branches.includes("feat-gone"), branches);
    assert(branches.includes("wt-gone"), branches);

    // One aggregated event naming the real branch — never a literal `+`.
    const journal = await Deno.readTextFile(
      `${eventsDir}/logs/self-heal.jsonl`,
    );
    const events = journal.trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(events.length, 1);
    assertStringIncludes(events[0].reason, "deleted 1 local branch");
    assertStringIncludes(events[0].reason, "feat-gone");
    assert(!/branch \+/.test(journal), journal);
  } finally {
    setSelfHealEventsWorkDir(undefined);
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("branch cleanup - orphaned deletions aggregate to one summary event (Issue #4306)", async () => {
  const { setSelfHealEventsWorkDir } = await import(
    "../lib/self_heal_events.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_4306_" });
  const eventsDir = `${tmp}/events`;
  setSelfHealEventsWorkDir(eventsDir);
  try {
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    await Deno.mkdir(origin, { recursive: true });
    await runCleanupGit(["init", "--bare", "-b", "main"], origin);
    await runCleanupGit(["clone", origin, clone], tmp);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);
    await runCleanupGit(["push", "origin", "main"], clone);

    for (const b of ["gone-1", "gone-2", "gone-3"]) {
      await runCleanupGit(["branch", b, "main"], clone);
      await runCleanupGit(["push", "-u", "origin", b], clone);
      await runCleanupGit(["push", "origin", `:${b}`], clone);
    }

    const result = await cleanupOrphanedLocalBranches("main", { cwd: clone });
    assert(result.ok);
    assertEquals(result.value.deletedCount, 3);

    const journal = await Deno.readTextFile(
      `${eventsDir}/logs/self-heal.jsonl`,
    );
    const events = journal.trim().split("\n").map((l) => JSON.parse(l));
    // Three deletions, ONE event.
    assertEquals(events.length, 1);
    assertStringIncludes(events[0].reason, "deleted 3 local branch(es)");
  } finally {
    setSelfHealEventsWorkDir(undefined);
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("branch cleanup - a gone-upstream branch -d refuses is force-deleted once its tip is a week old, kept while young (Issue #228)", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_228_" });
  try {
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    await Deno.mkdir(origin, { recursive: true });
    await runCleanupGit(["init", "--bare", "-b", "main"], origin);
    await runCleanupGit(["clone", origin, clone], tmp);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);
    await runCleanupGit(["push", "origin", "main"], clone);

    // Two "squash-merged" branches: a commit main does not contain, upstream
    // deleted. One tip is 30 days old, the other is fresh.
    const makeGone = async (name: string, committedAt: string) => {
      await runCleanupGit(["checkout", "-b", name, "main"], clone);
      await Deno.writeTextFile(`${clone}/${name}.txt`, "y\n");
      await runCleanupGit(["add", `${name}.txt`], clone);
      // Inherit the environment (HOME, PATH): `env` replaces it wholesale, and
      // a bare git on CI exits 128. The identity comes from the `-c` flags.
      const commit = new Deno.Command("git", {
        args: [
          ...NO_HOST_HOOKS_ARGS,
          "-c",
          "user.name=branch-cleanup-test",
          "-c",
          "user.email=branch-cleanup-test@example.invalid",
          "commit",
          "-m",
          name,
        ],
        cwd: clone,
        env: {
          ...Deno.env.toObject(),
          ...NO_HOST_GIT_CONFIG,
          GIT_COMMITTER_DATE: committedAt,
          GIT_AUTHOR_DATE: committedAt,
        },
        stdout: "null",
        stderr: "piped",
      });
      const out = await commit.output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      await runCleanupGit(["push", "-u", "origin", name], clone);
      await runCleanupGit(["checkout", "main"], clone);
      await runCleanupGit(["push", "origin", `:${name}`], clone);
    };
    // Git's own `@<epoch>` date form: parsed identically by every git
    // version (an ISO string with fractional seconds is not).
    const nowEpoch = Math.floor(Date.now() / 1000);
    await makeGone("old-squashed", `@${nowEpoch - 30 * 86400}`);
    await makeGone("young-unmerged", `@${nowEpoch - 3600}`);

    const result = await cleanupOrphanedLocalBranches("main", { cwd: clone }, {
      forceDeleteAgeDays: 7,
      nowFn: () => nowEpoch,
    });
    assert(result.ok);
    const branches = (await runCleanupGit(["branch"], clone)).stdout;
    assertEquals(result.value.deletedCount, 1, branches);
    assertEquals(result.value.skippedCount, 1, branches);
    assert(!branches.includes("old-squashed"), branches);
    assert(branches.includes("young-unmerged"), branches);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Local branch maintenance on a read-only checkout (Issue #514)
// ---------------------------------------------------------------------------

/** Make a git directory immutable, and hand back the restore. */
async function freezeGitDir(clone: string): Promise<() => Promise<void>> {
  await new Deno.Command("chmod", { args: ["-R", "a-w", `${clone}/.git`] })
    .output();
  return async () => {
    await new Deno.Command("chmod", { args: ["-R", "u+w", `${clone}/.git`] })
      .output();
  };
}

Deno.test("branch cleanup - cleanupOrphanedLocalBranches names a checkout it cannot write instead of reporting a pass it never made (Issue #514)", async () => {
  // The startup sweep runs with no explicit cwd, so inside the container it
  // targets the worker's own checkout — mounted read-only at /workspace since
  // Issue #514. Every write git needs there (FETCH_HEAD, ref locks, the
  // delete itself) is refused, and the results were discarded: the sweep
  // reported a clean pass it never made.
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_514_" });
  let thaw: (() => Promise<void>) | undefined;
  try {
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    await Deno.mkdir(origin, { recursive: true });
    await runCleanupGit(["init", "--bare", "-b", "main"], origin);
    await runCleanupGit(["clone", origin, clone], tmp);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);
    await runCleanupGit(["push", "origin", "main"], clone);

    // A genuinely orphaned branch, with the gone-upstream marker already
    // recorded while the tree was still writable — so the only thing standing
    // between the sweep and a deletion is the read-only checkout.
    await runCleanupGit(["branch", "gone-1", "main"], clone);
    await runCleanupGit(["push", "-u", "origin", "gone-1"], clone);
    await runCleanupGit(["push", "origin", ":gone-1"], clone);
    await runCleanupGit(["fetch", "--prune"], clone);
    assertStringIncludes(
      (await runCleanupGit(["branch", "-vv"], clone)).stdout,
      ": gone]",
    );

    thaw = await freezeGitDir(clone);
    const result = await cleanupOrphanedLocalBranches("main", { cwd: clone });
    await thaw();
    thaw = undefined;

    assert(result.ok);
    assertEquals(result.value.deletedCount, 0);
    // Named, not swallowed: the caller can say why nothing was cleaned.
    const reason = result.value.skippedReason ?? "";
    assertStringIncludes(reason, "not writable");
    // And the sweep really did leave the tree alone.
    assertStringIncludes(
      (await runCleanupGit(["branch"], clone)).stdout,
      "gone-1",
    );
  } finally {
    if (thaw) await thaw();
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("branch cleanup - cleanupOrphanedLocalBranches still sweeps a writable checkout (Issue #514)", async () => {
  // The guard must not disarm the sweep everywhere else: on a host checkout,
  // or any managed clone, the orphaned branch is still deleted.
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_514_ok_" });
  try {
    const origin = `${tmp}/origin`;
    const clone = `${tmp}/clone`;
    await Deno.mkdir(origin, { recursive: true });
    await runCleanupGit(["init", "--bare", "-b", "main"], origin);
    await runCleanupGit(["clone", origin, clone], tmp);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);
    await runCleanupGit(["push", "origin", "main"], clone);
    await runCleanupGit(["branch", "gone-2", "main"], clone);
    await runCleanupGit(["push", "-u", "origin", "gone-2"], clone);
    await runCleanupGit(["push", "origin", ":gone-2"], clone);

    const result = await cleanupOrphanedLocalBranches("main", { cwd: clone });
    assert(result.ok);
    assertEquals(result.value.skippedReason, undefined);
    assertEquals(result.value.deletedCount, 1);
    assert(
      !(await runCleanupGit(["branch"], clone)).stdout.includes("gone-2"),
    );
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("branch cleanup - the cleanup-orphaned command reports the skip rather than 'no orphaned branches' (Issue #514)", async () => {
  // The housekeeping step reads this message. "No orphaned branches to clean
  // up" for a sweep that never ran is the silent failure Issue #514 closes.
  const tmp = await Deno.makeTempDir({ prefix: "branch_cleanup_514_cmd_" });
  let thaw: (() => Promise<void>) | undefined;
  try {
    const clone = `${tmp}/clone`;
    await Deno.mkdir(clone, { recursive: true });
    await runCleanupGit(["init", "-b", "main"], clone);
    await Deno.writeTextFile(`${clone}/f.txt`, "x\n");
    await runCleanupGit(["add", "f.txt"], clone);
    await runCleanupGit(["commit", "-m", "seed"], clone);

    thaw = await freezeGitDir(clone);
    const result = await branchCleanupCommand.execute({
      operation: "cleanup-orphaned",
      "default-branch": "main",
      cwd: clone,
    }, buildDefaultWorkerConfig());
    await thaw();
    thaw = undefined;

    assertEquals(result.success, true);
    assertStringIncludes(result.message, "skipped");
    assertStringIncludes(result.message, "not writable");
    assert(
      !result.message.includes("No orphaned branches"),
      result.message,
    );
  } finally {
    if (thaw) await thaw();
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("branch cleanup - stale cached merged lookup failure that is not a rate limit continues the sweep", async () => {
  const dir = await Deno.makeTempDir({ prefix: "stale_cleanup_502_" });
  const calls: string[][] = [];
  const warnings: string[] = [];
  let failed = false;
  try {
    const result = await cleanupStaleRemoteBranches(
      ["org/first", "org/next"],
      "vibe-bot",
      {
        workDir: dir,
        cache: new IssueCache(`${dir}/cache`),
        logger: { info: () => {}, warn: (message) => warnings.push(message) },
        ghCommandFn: (args) => {
          calls.push([...args]);
          if (args[0] === "api" && args[1]?.endsWith("/branches")) {
            return Promise.resolve("issue-1-fix\nissue-2-later\n");
          }
          if (args.includes("--author")) return Promise.resolve("[]");
          if (args.includes("open")) return Promise.resolve("");
          if (args.includes("merged")) {
            if (!failed) {
              failed = true;
              return Promise.reject(
                new Error(
                  "gh command failed (exit 1): HTTP 502: Bad Gateway",
                ),
              );
            }
            return Promise.resolve("[]");
          }
          if (args.includes("DELETE")) return Promise.resolve("");
          const lookup = mergedHeadLookup(args.join(" "));
          if (lookup) return Promise.resolve(lookup);
          throw new Error(`Unexpected test request: ${args.join(" ")}`);
        },
      },
    );

    assertEquals(failed, true, "the fixture must reach the lookup failure");
    assertEquals(result, {
      ok: true,
      value: { deletedCount: 0, skippedCount: 0 },
    });
    assertEquals(
      calls.some((args) => args.some((arg) => arg.includes("issue-2-later"))),
      true,
      "the next branch must still be looked up",
    );
    assertEquals(
      calls.some((args) => args.some((arg) => arg.includes("org/next"))),
      true,
      "the next repository must still be swept",
    );
    assertEquals(warnings, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// Each later stage of the merged-branch sweep stops every later branch and
// repository on a primary or secondary refusal (PR #4536 review).
for (
  const [kind, graphql, rest] of [
    [
      "secondary",
      'Post "https://api.github.com/graphql": Forbidden',
      "You have exceeded a secondary rate limit",
    ],
    [
      "primary",
      "GraphQL: API rate limit already exceeded",
      "API rate limit already exceeded for user ID 1",
    ],
  ] as const
) {
  for (
    const stage of [
      "ref probe",
      "head safety query",
      "base safety query",
      "branch tip read",
      "merged head read",
      "branch deletion",
    ]
  ) {
    const guardStage = stage === "branch tip read" ||
      stage === "merged head read";
    Deno.test(`branch cleanup - merged ${kind} ${stage} refusal stops later branches and repos`, async () => {
      const dir = await Deno.makeTempDir({ prefix: "merged_cleanup_limit_" });
      const watermarkPath = mergedSweepWatermarkPath(dir);
      const original = JSON.stringify({
        version: 2,
        repos: { "org/first": { processed: [41] } },
      });
      await Deno.writeTextFile(watermarkPath, original);
      const calls: string[][] = [];
      const afterRefusal: string[][] = [];
      const info: string[] = [];
      const warnings: string[] = [];
      let refused = false;
      const refusal = stage.includes("safety") ? graphql : rest;
      // The first ref read per branch is the cheap probe; the second is the
      // reused-name guard's tip read (GRQ-AutoTrader#6387).
      const probed = new Set<string>();
      try {
        const result = await cleanupMergedPrBranches(
          ["org/first", "org/next"],
          "vibe-bot",
          {
            workDir: dir,
            watermarkPath,
            logger: {
              info: (message) => info.push(message),
              warn: (message) => warnings.push(message),
            },
            ghCommandFn: (args) => {
              calls.push([...args]);
              if (refused) afterRefusal.push([...args]);
              let currentStage: string;
              let response: string;
              if (args.includes("--author")) {
                return Promise.resolve(JSON.stringify([
                  { number: 1, title: "Fix", headRefName: "issue-1-fix" },
                  { number: 2, title: "Later", headRefName: "issue-2-later" },
                ]));
              } else if (args.includes("DELETE")) {
                currentStage = "branch deletion";
                response = "";
              } else if (/\/pulls\/\d+$/.test(args[1] ?? "")) {
                currentStage = "merged head read";
                response = mergedHeadLookup(args.join(" "));
              } else if (args[0] === "api") {
                const ref = args[1] ?? "";
                currentStage = probed.has(ref)
                  ? "branch tip read"
                  : "ref probe";
                probed.add(ref);
                response = refJson("x");
              } else if (args.includes("open")) {
                currentStage = args.includes("--head")
                  ? "head safety query"
                  : "base safety query";
                response = "";
              } else {
                const lookup = mergedHeadLookup(args.join(" "));
                if (lookup) return Promise.resolve(lookup);
                throw new Error(`Unexpected test request: ${args.join(" ")}`);
              }
              if (currentStage === stage && !refused) {
                refused = true;
                return Promise.reject(new Error(refusal));
              }
              return Promise.resolve(response);
            },
          },
        );

        assertEquals(refused, true, "the fixture must reach the refusal");
        assertEquals(afterRefusal, [], "no request may follow the refusal");
        assertEquals(
          calls.some((args) =>
            args.some((arg) =>
              arg.includes("org/next") || arg.includes("issue-2-later")
            )
          ),
          false,
          "the next branch and repository must never be contacted",
        );
        assert(result.ok);
        assertEquals(result.value.deletedCount, 0);
        assertEquals(
          result.value.skippedCount,
          stage.includes("safety") || guardStage ? 1 : 0,
        );
        assertEquals(warnings, []);
        assertEquals(info.length, 1);
        assertStringIncludes(info[0]!, refusal);
        assertEquals(await Deno.readTextFile(watermarkPath), original);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Reused branch names (GRQ-AutoTrader#6387)
//
// An issue that needs several PRs reuses its `issue-N-…` branch name. GRQ-3's
// stale sweep found an old merged PR on that name and deleted the branch one
// minute after Mac-Ultra-M2's run pushed it, so that run's PR creation failed
// ("Head ref must be a branch") and the host was reported failed.
// ---------------------------------------------------------------------------

const LIVE_SHA = "b".repeat(40);

for (const cached of [false, true]) {
  Deno.test(`branch cleanup - stale ${cached ? "cached" : "uncached"} sweep keeps a reused branch that moved past its merged PR (GRQ-AutoTrader#6387)`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "stale_reused_" });
    try {
      const { ghCommandFn, calls } = createMockGh({
        "repos/org/repo/branches": "issue-6387-verify\n",
        "--state open": "",
        "--author": JSON.stringify([
          {
            number: 7478,
            title: "Part of #6387",
            headRefName: "issue-6387-verify",
          },
        ]),
        "--state merged": cached
          ? JSON.stringify([{ number: 7478, headRefName: "issue-6387-verify" }])
          : "7478",
        "git/ref/heads/issue-6387-verify": refJson(
          "issue-6387-verify",
          LIVE_SHA,
        ),
        "-X DELETE": "",
      });

      const result = await cleanupStaleRemoteBranches(
        ["org/repo"],
        "testuser",
        {
          ghCommandFn,
          workDir: dir,
          cache: cached ? new IssueCache(`${dir}/cache`) : undefined,
        },
      );

      assertEquals(result.ok, true);
      if (result.ok) {
        assertEquals(result.value.deletedCount, 0);
        assertEquals(result.value.skippedCount, 1);
      }
      assertEquals(
        calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
        0,
        "a branch holding a later run's commits must never be deleted",
      );
      const skipped = (await readSelfHealJournal(dir)).filter((e) =>
        e.result === "skipped"
      );
      assertStringIncludes(skipped[0]!.reason, "moved past merged PR #7478");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("branch cleanup - merged sweep keeps a reused branch that moved past its merged PR (GRQ-AutoTrader#6387)", async () => {
  const { ghCommandFn, calls } = createMockGh({
    "--state merged": JSON.stringify([
      {
        number: 7478,
        title: "Part of #6387",
        headRefName: "issue-6387-verify",
      },
    ]),
    "--state open": "",
    "git/ref/heads/": refJson("issue-6387-verify", LIVE_SHA),
    "-X DELETE": "",
  });

  const result = await cleanupMergedPrBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.deletedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
  assertEquals(
    calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
    0,
  );
});

Deno.test("branch cleanup - an unreadable merged-PR head keeps the branch (GRQ-AutoTrader#6387)", async () => {
  const { ghCommandFn, calls } = createMockGh({
    "repos/org/repo/branches": "issue-1-fix\n",
    "--state open": "",
    "--state merged": "42",
    "repos/org/repo/pulls/42": new Error("HTTP 502: Bad Gateway"),
    "-X DELETE": "",
  });

  const result = await cleanupStaleRemoteBranches(
    ["org/repo"],
    "testuser",
    { ghCommandFn },
  );

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value.deletedCount, 0);
  assertEquals(
    calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
    0,
    "an unreadable check is not permission to delete",
  );
});

// A name reused across several merged PRs (#6387 has five) must be compared
// against every one of them, not only the oldest or the first listed
// (PR #5705 review).
const OLD_SHA = "c".repeat(40);
for (
  const lookup of ["uncached", "cached prefetch", "cached per-branch"] as const
) {
  for (
    const [tip, deleted] of [[LIVE_SHA, true], ["d".repeat(40), false]] as const
  ) {
    Deno.test(`branch cleanup - stale ${lookup} sweep checks every merged PR on a reused name (tip ${deleted ? "at the newest head is deleted" : "at no head is kept"})`, async () => {
      const dir = await Deno.makeTempDir({ prefix: "stale_reused_many_" });
      const branch = "issue-6387-verify";
      // Newest first, as `sort:updated-desc` lists them.
      const newestFirst = [
        { number: 7478, title: "Part of #6387", headRefName: branch },
        { number: 7421, title: "Part of #6387", headRefName: branch },
      ];
      try {
        const { ghCommandFn, calls } = createMockGh({
          "repos/org/repo/branches": `${branch}\n`,
          "--state open": "",
          "--author": JSON.stringify(
            lookup === "cached prefetch" ? newestFirst : [],
          ),
          // The per-branch lookups list the older PR first, so taking only
          // the first answer would also miss the newest head.
          "--state merged": lookup === "uncached"
            ? "7421\n7478\n"
            : JSON.stringify([...newestFirst].reverse()),
          [`git/ref/heads/${branch}`]: refJson(branch, tip),
          "repos/org/repo/pulls/7478": JSON.stringify({
            head: { sha: LIVE_SHA },
          }),
          "repos/org/repo/pulls/7421": JSON.stringify({
            head: { sha: OLD_SHA },
          }),
          "-X DELETE": "",
        });

        const result = await cleanupStaleRemoteBranches(
          ["org/repo"],
          "testuser",
          {
            ghCommandFn,
            workDir: dir,
            cache: lookup === "uncached"
              ? undefined
              : new IssueCache(`${dir}/cache`),
          },
        );

        assertEquals(result, {
          ok: true,
          value: {
            deletedCount: deleted ? 1 : 0,
            skippedCount: deleted ? 0 : 1,
          },
        });
        assertEquals(
          calls.filter((c) => c.join(" ").includes("-X DELETE")).length,
          deleted ? 1 : 0,
        );
        if (!deleted) {
          const skipped = (await readSelfHealJournal(dir)).filter((e) =>
            e.result === "skipped"
          );
          assertStringIncludes(skipped[0]!.reason, "#7478");
          assertStringIncludes(skipped[0]!.reason, "#7421");
        }
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
  }
}
