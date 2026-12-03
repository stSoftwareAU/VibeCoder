/**
 * Tests for the pr-maintenance command operations (Issue #1119).
 *
 * CLI-specific tests only — unit tests for extractIssueFromBranch and other
 * PR maintenance logic live in pr_maintenance_test.ts. Deduplicated as part
 * of Issue #1307.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import { prMaintenanceCommand } from "../commands/pr_maintenance.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  _resetGhSpawnRunner,
  _setGhSpawnRunner,
  type GhSpawnRunner,
} from "../lib/gh_spawn.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { clearPrimaryQuotaLatch } from "../lib/primary_quota_latch.ts";
import type { WorkerConfig } from "../types.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import { requestReadyBranchUpdate } from "../lib/required_branch_checks_4613.ts";
import { strictRefreshFixture } from "./support/strict_refresh_fixture.ts";

/**
 * Every test here runs offline, on a clean GraphQL quota latch.
 *
 * Tests that install no fake `gh` used to reach real GitHub (90 s a run). On
 * a fleet host GitHub was rate-limiting, one of them latched the
 * process-wide quota, and every later fake-runner test in the file was
 * short-circuited before its fake was asked — so the pre-push unit-test gate
 * refused every VibeCoder push from that host. A test that wants `gh` installs
 * its own runner, which replaces this one for its body.
 */
const offlineGh: GhSpawnRunner = () =>
  Promise.resolve({
    code: 1,
    success: false,
    stdout: "",
    stderr: "gh is offline in this test",
  });

function ghTest(name: string, fn: () => Promise<void> | void): void {
  Deno.test(name, async () => {
    clearPrimaryQuotaLatch();
    _setGhSpawnRunner(offlineGh);
    try {
      await fn();
    } finally {
      _resetGhSpawnRunner();
      clearPrimaryQuotaLatch();
    }
  });
}

function makeConfig(overrides?: Partial<WorkerConfig>): WorkerConfig {
  return { ...buildDefaultWorkerConfig(), ...overrides };
}

/** Keep argument/empty-scan tests off the host's GitHub quota and state. */
async function executeWithoutOpenPrs(
  args: Record<string, unknown>,
  config: WorkerConfig,
) {
  _setGhSpawnRunner(async (ghArgs) => {
    if (ghArgs[0] === "pr" && ghArgs[1] === "list") {
      return { code: 0, success: true, stdout: "[]", stderr: "" };
    }
    if (
      ghArgs[0] === "api" && /^repos\/org\/repo[12]?$/.test(ghArgs[1] ?? "")
    ) {
      return { code: 0, success: true, stdout: "main", stderr: "" };
    }
    throw new Error(`Unexpected empty-scan gh call: ${ghArgs.join(" ")}`);
  });
  try {
    return await prMaintenanceCommand.execute(args, config);
  } finally {
    _resetGhSpawnRunner();
  }
}

// ============================================================================
// find-pr-comments-to-fix argument validation
// ============================================================================

ghTest(
  "pr-maintenance command - find-pr-comments-to-fix rejects missing github-user",
  async () => {
    const config = makeConfig({ repos: ["org/repo"] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "find-pr-comments-to-fix",
      },
      config,
      emptyEnv,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("Missing required"), true);
  },
);

ghTest(
  "pr-maintenance command - find-pr-comments-to-fix rejects empty repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "find-pr-comments-to-fix",
        "github-user": "testbot",
        repos: [],
      },
      config,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("No repositories"), true);
  },
);

ghTest(
  "pr-maintenance command - find-pr-comments-to-fix parses comma-separated repos",
  async () => {
    // Empty PR listings let the command exercise parsing without live API calls.
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "find-pr-comments-to-fix",
        "github-user": "testbot",
        repos: "org/repo1,org/repo2",
      },
      config,
    );
    // It should attempt to process (not reject with validation error).
    assertEquals(
      !result.message.includes("Missing required") &&
        !result.message.includes("No repositories"),
      true,
    );
  },
);

// ============================================================================
// find-failed-pr-checks argument validation (Issue #1120)
// ============================================================================

ghTest(
  "pr-maintenance command - find-failed-pr-checks rejects missing github-user",
  async () => {
    const config = makeConfig({ repos: ["org/repo"] });
    const result = await prMaintenanceCommand.execute(
      { operation: "find-failed-pr-checks" },
      config,
      emptyEnv,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("Missing required"), true);
  },
);

ghTest(
  "pr-maintenance command - find-failed-pr-checks rejects empty repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "find-failed-pr-checks",
        "github-user": "testbot",
        repos: [],
      },
      config,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("No repositories"), true);
  },
);

// ============================================================================
// find-failed-ci-checks argument validation (Issue #1120)
// ============================================================================

ghTest(
  "pr-maintenance command - find-failed-ci-checks rejects missing github-user",
  async () => {
    const config = makeConfig({ repos: ["org/repo"] });
    const result = await prMaintenanceCommand.execute(
      { operation: "find-failed-ci-checks" },
      config,
      emptyEnv,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("Missing required"), true);
  },
);

ghTest(
  "pr-maintenance command - find-failed-ci-checks rejects empty repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "find-failed-ci-checks",
        "github-user": "testbot",
        repos: [],
      },
      config,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("No repositories"), true);
  },
);

ghTest(
  "pr-maintenance command - find-failed-ci-checks parses comma-separated repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "find-failed-ci-checks",
        "github-user": "testbot",
        repos: "org/repo1,org/repo2",
      },
      config,
    );
    // Should attempt to process (not reject with validation error)
    assertEquals(
      !result.message.includes("Missing required") &&
        !result.message.includes("No repositories"),
      true,
    );
  },
);

// ============================================================================
// ensure-auto-merge-on-open-prs argument validation (Issue #1234)
// ============================================================================

ghTest(
  "pr-maintenance command - ensure-auto-merge-on-open-prs rejects missing github-user",
  async () => {
    const config = makeConfig({ repos: ["org/repo"] });
    const result = await prMaintenanceCommand.execute(
      { operation: "ensure-auto-merge-on-open-prs" },
      config,
      emptyEnv,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("Missing required"), true);
  },
);

ghTest(
  "pr-maintenance command - ensure-auto-merge-on-open-prs rejects empty repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "ensure-auto-merge-on-open-prs",
        "github-user": "testbot",
        repos: [],
      },
      config,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("No repositories"), true);
  },
);

ghTest(
  "pr-maintenance command - ensure-auto-merge-on-open-prs returns scan result message",
  async () => {
    // The empty listing returns success with counts.
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "ensure-auto-merge-on-open-prs",
        "github-user": "testbot",
        repos: "org/repo1",
      },
      config,
    );
    // Should succeed with zero counts — no PRs found.
    assertEquals(result.success, true);
    assertEquals(result.message.includes("enabled="), true);
    assertEquals(result.message.includes("skipped="), true);
    assertEquals(result.message.includes("failed="), true);
  },
);

ghTest(
  "pr-maintenance command - ensure-auto-merge-on-open-prs parses comma-separated repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "ensure-auto-merge-on-open-prs",
        "github-user": "testbot",
        repos: "org/repo1,org/repo2",
      },
      config,
    );
    // Should attempt to process (not reject with validation error)
    assertEquals(
      !result.message.includes("Missing required") &&
        !result.message.includes("No repositories"),
      true,
    );
  },
);

// ============================================================================
// update-open-pr-branches argument validation (Issue #1233)
// ============================================================================

ghTest(
  "pr-maintenance command - update-open-pr-branches rejects missing github-user",
  async () => {
    const config = makeConfig({ repos: ["org/repo"] });
    const result = await prMaintenanceCommand.execute(
      { operation: "update-open-pr-branches" },
      config,
      emptyEnv,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("Missing required"), true);
  },
);

ghTest(
  "pr-maintenance command - update-open-pr-branches rejects empty repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await prMaintenanceCommand.execute(
      {
        operation: "update-open-pr-branches",
        "github-user": "testbot",
        repos: [],
      },
      config,
    );
    assertEquals(result.success, false);
    assertEquals(result.message.includes("No repositories"), true);
  },
);

ghTest(
  "pr-maintenance command - update-open-pr-branches returns structured summary",
  async () => {
    // The empty listing returns success with counts.
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "update-open-pr-branches",
        "github-user": "testbot",
        repos: "org/repo1",
        "work-dir": "/tmp/test-work",
      },
      config,
    );
    // Should succeed — scan finds no PRs, so 0 updated / 0 failed
    assertEquals(result.success, true);
    // Message should be human-readable summary (not pipe-delimited)
    assertEquals(result.message.includes("PR branch update complete"), true);
    assertEquals(result.message.includes("updated"), true);
    assertEquals(result.message.includes("failed"), true);
    // Should NOT contain pipe-delimited data
    assertEquals(result.message.includes("|"), false);
  },
);

ghTest(
  "pr-maintenance command - update-open-pr-branches parses comma-separated repos",
  async () => {
    const config = makeConfig({ repos: [] });
    const result = await executeWithoutOpenPrs(
      {
        operation: "update-open-pr-branches",
        "github-user": "testbot",
        repos: "org/repo1,org/repo2",
        "work-dir": "/tmp/test-work",
      },
      config,
    );
    // Should attempt to process (not reject with validation error)
    assertEquals(
      !result.message.includes("Missing required") &&
        !result.message.includes("No repositories"),
      true,
    );
  },
);

// ============================================================================
// update-open-pr-branches — merge-queue base (Issue #4424)
// ============================================================================

const MERGE_QUEUE_REPO = "org/repo";

/**
 * A fake `gh` for one open, behind-only worker PR (#42, three commits behind
 * `main`, mergeable). `rules` is the rule-type list the branch-rules endpoint
 * reports for `main`. Every call is recorded; anything unexpected fails.
 */
function fakeGhBehindOnlyPr(rules: string): {
  runner: GhSpawnRunner;
  calls: string[];
} {
  const calls: string[] = [];
  const runner: GhSpawnRunner = (args) => {
    const joined = args.join(" ");
    calls.push(joined);
    const ok = (stdout: string) =>
      Promise.resolve({ code: 0, success: true, stdout, stderr: "" });
    const fail = (stderr: string) =>
      Promise.resolve({ code: 1, success: false, stdout: "", stderr });
    if (args[0] === "pr" && args[1] === "list") {
      return ok(JSON.stringify([
        {
          number: 42,
          headRefName: "issue-42-fix-bug",
          baseRefName: "main",
          body: "",
        },
      ]));
    }
    if (args[0] === "pr" && args[1] === "view") return ok("MERGEABLE\n");
    if (
      args[0] === "api" &&
      args[1] === `repos/${MERGE_QUEUE_REPO}/compare/main...issue-42-fix-bug`
    ) {
      return ok("3\n");
    }
    if (
      args[0] === "api" &&
      args[1] === `repos/${MERGE_QUEUE_REPO}/rules/branches/main`
    ) {
      return ok(`${rules}\n`);
    }
    if (args[0] === "api" && args[1] === `repos/${MERGE_QUEUE_REPO}`) {
      return ok("main\n");
    }
    return fail(`unexpected gh call in test: ${joined}`);
  };
  return { runner, calls };
}

ghTest(
  "pr-maintenance command - update-open-pr-branches takes no action on a behind-only PR behind a merge queue (Issue #4424)",
  async () => {
    _resetMergeQueueMemo();
    const { runner, calls } = fakeGhBehindOnlyPr("pull_request,merge_queue");
    // A throwaway work dir: were the PR wrongly updated, the clone would land
    // here, never in the real WORK_DIR.
    const workDir = await Deno.makeTempDir({ prefix: "pr_maint_mq_" });
    _setGhSpawnRunner(runner);
    try {
      const config = makeConfig({ repos: [MERGE_QUEUE_REPO] });
      const result = await prMaintenanceCommand.execute(
        {
          operation: "update-open-pr-branches",
          "github-user": "testbot",
          repos: MERGE_QUEUE_REPO,
          "work-dir": workDir,
        },
        config,
      );
      // The branch-rules endpoint was consulted for the default branch...
      assertEquals(
        calls.some((c) => c.includes(`rules/branches/main`)),
        true,
        `expected a merge-queue rules read, got: ${JSON.stringify(calls)}`,
      );
      // ...and the behind-only PR was counted as already current, not updated.
      assertEquals(result.success, true);
      assertEquals(
        result.message,
        "PR branch update complete: 0 updated, 1 already current, 0 failed (Issue #379)",
      );
    } finally {
      _resetGhSpawnRunner();
      await Deno.remove(workDir, { recursive: true });
    }
  },
);

/** What the base delivered since the strict-base PR's merge base (Issue #5691). */
const DELIVERED_FILES = ["src/billing/cap.ts"];

/**
 * Run `update-open-pr-branches` over one strict-base behind PR whose fleet
 * comments are authored by `author`. With `seedOwner` the base is already
 * owned by that author, so a refresh that trusts `author` is suppressed and
 * one that does not trust it pushes again. Returns the `update-branch` PUT
 * count, seed included.
 *
 * The delivered-fix overlap check (Issue #5691) is answered from the compare
 * API: the base delivered {@link DELIVERED_FILES} and the branch changed
 * `branchFiles` (by default a disjoint file, so the PR is independent and
 * keeps the GitHub refresh). Each compare range asked for is appended to
 * `compares` when given.
 */
async function strictRefreshPutCount(
  author: string,
  config: Partial<WorkerConfig>,
  seedOwner: boolean,
  branchFiles: string[] = ["src/feature/report.ts"],
  compares?: string[],
): Promise<number> {
  _resetMergeQueueMemo();
  const refresh = strictRefreshFixture(MERGE_QUEUE_REPO, "main", author);
  const runner: GhSpawnRunner = async (args) => {
    const ok = (stdout: string) => ({
      code: 0,
      success: true,
      stdout,
      stderr: "",
    });
    // Issue #5691: the delivered-fix overlap check's two compare calls.
    const compareFiles: Record<string, string[]> = {
      // head...base: what the base delivered since the merge base.
      [`repos/${MERGE_QUEUE_REPO}/compare/issue-42-fix-bug...main`]:
        DELIVERED_FILES,
      // base...head: the branch's own changes.
      [`repos/${MERGE_QUEUE_REPO}/compare/main...issue-42-fix-bug`]:
        branchFiles,
    };
    const comparePath = args[1] ?? "";
    if (
      args.length === 4 && args[0] === "api" && comparePath in compareFiles &&
      args[2] === "--jq" && args[3] === "[.files[]?.filename]"
    ) {
      compares?.push(comparePath.slice(comparePath.lastIndexOf("/") + 1));
      return ok(JSON.stringify(compareFiles[comparePath]));
    }
    if (args[0] === "pr" && args[1] === "list") {
      return ok(JSON.stringify([{
        number: 42,
        headRefName: "issue-42-fix-bug",
        baseRefName: "main",
        body: "",
      }]));
    }
    if (
      args[0] === "pr" && args[1] === "view" && args.includes("mergeable") &&
      args.includes("--jq")
    ) return ok("MERGEABLE\n");
    if (
      args[0] === "api" &&
      args[1] === `repos/${MERGE_QUEUE_REPO}/compare/main...issue-42-fix-bug`
    ) return ok("3\n");
    if (args[0] === "api" && args[1] === `repos/${MERGE_QUEUE_REPO}`) {
      return ok("main\n");
    }
    if (
      args[0] === "api" &&
      args[1] === `repos/${MERGE_QUEUE_REPO}/rules/branches/main` &&
      args.includes("--jq")
    ) return ok("pull_request,required_status_checks\n");
    try {
      return ok(await refresh.gh([...args]));
    } catch (error) {
      return {
        code: 1,
        success: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  };
  const countPuts = () =>
    refresh.calls.filter((c) => c.includes("--method") && c.includes("PUT"))
      .length;
  const workDir = await Deno.makeTempDir({ prefix: "pr_maint_strict_" });
  _setGhSpawnRunner(runner);
  try {
    if (seedOwner) {
      const seeded = await requestReadyBranchUpdate(
        MERGE_QUEUE_REPO,
        // Another PR on the same base: the owner is per base, per PR.
        10,
        refresh.gh,
        "main",
        refresh.head,
        async () => {},
        { fleetAuthors: [author] },
        "test-ready-updater",
      );
      assertEquals(seeded.ok, true, "the seeding refresh must succeed");
      assertEquals(countPuts(), 1, "the seed pushed once");
    }
    const result = await prMaintenanceCommand.execute(
      {
        operation: "update-open-pr-branches",
        "github-user": "testbot",
        repos: MERGE_QUEUE_REPO,
        "work-dir": workDir,
      },
      makeConfig({ repos: [MERGE_QUEUE_REPO], ...config }),
    );
    assertEquals(result.success, true);
    return countPuts();
  } finally {
    _resetGhSpawnRunner();
    await Deno.remove(workDir, { recursive: true });
  }
}

// A strict-base behind PR is refreshed using the command's loaded fleet
// identity, not a second read of CONFIG_PATH / .config.json (Issue #4613).
ghTest(
  "pr-maintenance command - update-open-pr-branches refreshes a strict-base PR with the loaded fleet identity (Issue #4613)",
  async () => {
    const compares: string[] = [];
    assertEquals(
      await strictRefreshPutCount(
        "VibeCoderST",
        {
          fleetPrAuthors: ["VibeCoderST"],
        },
        false,
        undefined,
        compares,
      ),
      1,
    );
    // Positive control (Issue #5691): the refresh above followed an overlap
    // check that asked for both sides, delivered (head...base) first.
    assertEquals(compares, [
      "issue-42-fix-bug...main",
      "main...issue-42-fix-bug",
    ]);
  },
);

// Each source of the command's fleet identity must reach the refresh: an
// existing owner authored by that login is only honoured (the refresh is
// suppressed) when the login is in the set, so dropping a source pushes again.
for (
  const [source, author, config] of ([
    ["--github-user", "testbot", {}],
    ["fleetPrAuthors", "fleet-author", { fleetPrAuthors: ["fleet-author"] }],
    ["serviceAccounts", "svc-account", { serviceAccounts: ["svc-account"] }],
  ] as Array<[string, string, Partial<WorkerConfig>]>)
) {
  ghTest(
    `pr-maintenance command - update-open-pr-branches honours a base owner from ${source} (Issue #4613)`,
    async () => {
      // Control: with no owner the same identity refreshes, so the suppression
      // below is the owner being honoured, not the refresh failing outright.
      assertEquals(await strictRefreshPutCount(author, config, false), 1);
      assertEquals(await strictRefreshPutCount(author, config, true), 1);
    },
  );
}

// A behind PR whose own files overlap a fix the base delivered is not handed
// to GitHub's update-branch, where the delivered-fix guard never sees the
// merge: it takes the guarded local merge instead (Issue #5691). The local
// merge's clone goes to the fake gh, which refuses it, so the update fails at
// setup inside the test's temp work dir — only the routing is asserted.
ghTest(
  "pr-maintenance command - update-open-pr-branches routes a PR overlapping a delivered fix away from update-branch (Issue #5691)",
  async () => {
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...data: unknown[]) => {
      logged.push(data.map(String).join(" "));
    };
    let puts: number;
    try {
      puts = await strictRefreshPutCount(
        "VibeCoderST",
        { fleetPrAuthors: ["VibeCoderST"] },
        false,
        ["src/billing/cap.ts", "tests/billing/cap_test.ts"],
      );
    } finally {
      console.error = originalError;
    }
    assertEquals(puts, 0);
    const overlapLine = logged.find((line) =>
      line.includes("overlaps a fix the base delivered")
    );
    assertEquals(
      overlapLine?.includes("src/billing/cap.ts"),
      true,
      `expected an overlap log naming src/billing/cap.ts, got: ${
        JSON.stringify(logged)
      }`,
    );
  },
);

// ============================================================================
// Unknown operation
// ============================================================================

ghTest("pr-maintenance command - unknown operation returns error", async () => {
  const config = makeConfig();
  const result = await prMaintenanceCommand.execute(
    { operation: "nonexistent" },
    config,
  );
  assertEquals(result.success, false);
  assertEquals(result.message.includes("Unknown operation"), true);
  assertEquals(result.message.includes("find-pr-comments-to-fix"), true);
  assertEquals(result.message.includes("find-failed-pr-checks"), true);
  assertEquals(result.message.includes("find-failed-ci-checks"), true);
  assertEquals(result.message.includes("ensure-auto-merge-on-open-prs"), true);
});

ghTest("pr-maintenance command - has correct name", () => {
  assertEquals(prMaintenanceCommand.name, "pr-maintenance");
});

// ============================================================================
// The GITHUB_USER seam (Issue #965)
//
// The acting login reaches the command as its third parameter, so the tests
// above state an empty environment instead of deleting `GITHUB_USER` from
// the process — a write that races every other test sharing the process.
//
// This test asserts the other direction with a login that exists in no real
// environment. Together the two directions pin the seam whichever way the
// host's own `GITHUB_USER` happens to be set: ignore the injected lookup and
// either the rejection above or the acceptance below goes red.
// ============================================================================

const USER_CHECKING_OPERATIONS = [
  "find-pr-comments-to-fix",
  "find-failed-pr-checks",
  "find-failed-ci-checks",
  "update-open-pr-branches",
  "ensure-auto-merge-on-open-prs",
] as const;

for (const operation of USER_CHECKING_OPERATIONS) {
  ghTest(
    `pr-maintenance command - ${operation} accepts the injected GITHUB_USER`,
    async () => {
      const config = makeConfig({ repos: [] });
      const result = await prMaintenanceCommand.execute(
        { operation },
        config,
        envFrom({ GITHUB_USER: "seam-only-bot" }),
      );
      // Past the identity check on the injected login, and stopped by the next
      // guard instead — no repositories to scan.
      assertEquals(result.success, false);
      assertEquals(result.message, "No repositories configured");
    },
  );
}
