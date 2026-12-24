/**
 * Call-site tests for the production callers of requestReadyBranchUpdate
 * (Issue #4943). Each test drives one caller through its real entry point and
 * asserts the `source=` token on the `[base-refresh]` decision line, so that
 * reverting or changing that caller's source argument turns the test red. The
 * Issue #5691 tests drive the same callers with a PR that overlaps a delivered
 * fix and assert the opposite: no `[base-refresh]` line, no `update-branch`
 * PUT, and a `branch refresh held` message.
 *
 * Not covered here: merge_block_escalation.ts's default updater. It reads the
 * fleet identity from CONFIG_PATH and GITHUB_USER, and handleMergeAttempt
 * offers no seam for author or config options, so a test would have to mutate
 * Deno.env (see tests/parallel_safety_cap_test.ts, Issue #880).
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { strictRefreshFixture } from "./support/strict_refresh_fixture.ts";
import {
  AUTHOR,
  BASE,
  FakeFleet,
  headOf,
  movedHeadOf,
  readyPr,
  REPO,
} from "./support/base_refresh_fleet.ts";
import {
  updateBranch,
  updateBranchOnce,
} from "../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";
import {
  FAILED_FILE,
  readMemory,
} from "../../../.claude/skills/review-fleet-prs/scripts/upkeep_memory.ts";
import { fix } from "../commands/fleet_pr_babysitter.ts";
import {
  BRANCH_FILES,
  DELIVERED_FILES,
  makeTrialOrigin,
  type TrialBranch,
  type TrialOrigin,
} from "./support/review_trial_origin.ts";
import { BASE_REFRESH_COUNTERS_FILE } from "../lib/repair_base_merge_4943.ts";

/** Run `fn` and return the `[base-refresh]` lines it wrote to console.warn. */
async function captureBaseRefreshLines<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
  const original = console.warn;
  const lines: string[] = [];
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const value = await fn();
    return {
      value,
      lines: lines.filter((line) => line.startsWith("[base-refresh]")),
    };
  } finally {
    console.warn = original;
  }
}

/**
 * The default ownership path waits 3 s for GitHub's eventual consistency
 * (pr_branch_lock.ts) and retries with backoff. The fixture is consistent by
 * construction, so those waits only cost wall-clock time, and two of them
 * would push this file past the unit-test budget (Issue #2642). Run timers at
 * zero delay for the duration of `fn`, then restore them.
 */
async function withInstantTimers<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.setTimeout;
  // The ownership waits are `setTimeout(resolve, ms)` of a few seconds. A real
  // git call's timeout guard (60 s or more, Issue #619) must stay real, or the
  // trial merge would time out at once.
  globalThis.setTimeout = ((handler: () => void, ms?: number) =>
    original(
      handler,
      ms !== undefined && ms >= 30_000 ? ms : 0,
    )) as typeof setTimeout;
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = original;
  }
}

// review-fleet-prs/scripts/branch_update.ts: updateBranch
// (source "review-fleet-prs").
Deno.test("review-fleet-prs branch update logs source=review-fleet-prs", async () => {
  const fleet = strictRefreshFixture();
  const auditDir = await Deno.makeTempDir({ prefix: "base_refresh_4943_" });
  try {
    const { value, lines } = await withInstantTimers(() =>
      captureBaseRefreshLines(() =>
        updateBranch(
          {
            repo: "owner/repo",
            number: 10,
            headSha: fleet.head,
            baseRefName: "main",
          },
          fleet.gh,
          { fleetAuthors: ["VibeCoderST"] },
          undefined,
          { auditDir, runId: "base-refresh-4943-test" },
        )
      )
    );
    assertEquals(lines.length, 1);
    assertStringIncludes(
      lines[0]!,
      "[base-refresh] source=review-fleet-prs outcome=refresh-requested repo=owner/repo pr=#10 ",
    );
    assertEquals(value, { updated: true });
  } finally {
    await Deno.remove(auditDir, { recursive: true });
  }
});

/** A strict-base fleet whose PR 10 is the head of `branch` in a real origin. */
async function fleetOnOrigin(
  origin: TrialOrigin,
  branch: TrialBranch,
  compare: { delivered: string[]; branch: string[] },
) {
  return strictRefreshFixture("owner/repo", "main", "VibeCoderST", {
    head: origin.tips[branch],
    headRefName: branch,
    compare,
    baseSha: origin.baseTip,
  });
}

// Issue #5691: the reviewer trial-merges a PR whenever its base delivered code,
// because the compare API's file names cannot show that a clean merge restores
// an obsolete value through a differently named consumer. Real git, a real
// origin, and the stateful GitHub fake are the only boundaries.
for (const branch of ["feature", "stale"] as const) {
  Deno.test(
    `review-fleet-prs branch update ${
      branch === "stale"
        ? "holds a cross-file replay of a delivered fix"
        : "refreshes an independent feature"
    } after its own trial merge (Issue #5691)`,
    async () => {
      const origin = await makeTrialOrigin();
      const auditDir = await Deno.makeTempDir({ prefix: "base_refresh_5691_" });
      try {
        const fleet = await fleetOnOrigin(origin, branch, {
          delivered: DELIVERED_FILES,
          branch: BRANCH_FILES[branch],
        });
        const value = await withInstantTimers(() =>
          updateBranch(
            {
              repo: "owner/repo",
              number: 10,
              headSha: fleet.head,
              baseRefName: "main",
            },
            origin.gh(fleet.gh),
            { fleetAuthors: ["VibeCoderST"] },
            undefined,
            { auditDir, runId: "base-refresh-5691-test" },
            undefined,
          )
        );
        const puts = fleet.calls.filter((c) => c.includes("--method"));
        if (branch === "feature") {
          assertEquals(value, { updated: true });
          assertEquals(puts.length, 1);
        } else {
          assert(!value.updated);
          assertEquals(value.held, true);
          assertEquals(value.retryable, undefined);
          assertStringIncludes(
            value.error,
            "branch refresh held (Issue #5691)",
          );
          assertStringIncludes(value.error, "Delivered-fix guard");
          assertEquals(puts, []);
        }
        assertEquals(origin.cloneDirs.length, 1);
        await assertRejects(
          () => Deno.stat(origin.cloneDirs[0]!),
          Deno.errors.NotFound,
        );
      } finally {
        await Deno.remove(auditDir, { recursive: true });
        await origin.dispose();
      }
    },
  );
}

Deno.test("review-fleet-prs branch update refreshes without a trial when its base delivered nothing the guard reads (Issue #5691)", async () => {
  const origin = await makeTrialOrigin();
  const auditDir = await Deno.makeTempDir({ prefix: "base_refresh_5691_" });
  try {
    const fleet = await fleetOnOrigin(origin, "stale", {
      delivered: ["docs/notes.md", "package-lock.json"],
      branch: BRANCH_FILES.stale,
    });
    const value = await withInstantTimers(() =>
      updateBranch(
        {
          repo: "owner/repo",
          number: 10,
          headSha: fleet.head,
          baseRefName: "main",
        },
        origin.gh(fleet.gh),
        { fleetAuthors: ["VibeCoderST"] },
        undefined,
        { auditDir, runId: "base-refresh-5691-docs" },
        undefined,
      )
    );
    assertEquals(value, { updated: true });
    assertEquals(origin.cloneDirs, []);
  } finally {
    await Deno.remove(auditDir, { recursive: true });
    await origin.dispose();
  }
});

/** A PR the babysitter sees as behind its base, with CI green. */
const BEHIND_PR = {
  state: "OPEN",
  number: 1,
  title: "fix",
  author: { login: "fleet" },
  headRefName: "feature",
  headRefOid: "abc",
  baseRefName: "main",
  isCrossRepository: false,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BEHIND",
  reviewDecision: null,
  statusCheckRollup: [{ conclusion: "SUCCESS" }],
};

// commands/fleet_pr_babysitter.ts: fix()'s behind path (source
// "babysitter-behind", counterDir = deps.baseRefreshCounterDir, which only the
// production entry point sets; the test injects a temp dir).
Deno.test("babysitter behind path logs source=babysitter-behind and persists its tally in the state dir", async () => {
  const fleet = strictRefreshFixture();
  const stateDir = await Deno.makeTempDir({
    prefix: "base_refresh_4943_babysitter_",
  });
  const initial = { ...BEHIND_PR, headRefOid: fleet.head };
  let updated = false;
  const gh = async (args: string[]) => {
    if (
      args[0] === "pr" && args[1] === "view" &&
      args.at(-1)?.includes("statusCheckRollup")
    ) {
      return JSON.stringify({
        ...initial,
        headRefOid: updated ? "d".repeat(40) : fleet.head,
      });
    }
    if (args.includes("PUT")) updated = true;
    return await fleet.gh(args);
  };
  try {
    const { lines } = await captureBaseRefreshLines(() =>
      fix(
        "owner/repo",
        initial,
        ["VibeCoderST"],
        "VibeCoderST",
        { appId: "1", installationId: "1", privateKeyPath: "/unused" },
        "/unused",
        gh,
        async () => {},
        3,
        {
          armAutoMerge: async () => {},
          stateDir,
          baseRefreshCounterDir: stateDir,
        },
      )
    );
    assertEquals(updated, true);
    assertEquals(lines.length, 1);
    assertStringIncludes(
      lines[0]!,
      "[base-refresh] source=babysitter-behind outcome=refresh-requested repo=owner/repo pr=#1 base=main ",
    );
    const counters = JSON.parse(
      await Deno.readTextFile(`${stateDir}/${BASE_REFRESH_COUNTERS_FILE}`),
    ).counters;
    assertEquals(
      counters["baseRefresh.refresh-requested.babysitter-behind"],
      1,
    );
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

// Issue #5691: the same behind path holds a PR that overlaps a delivered fix
// instead of asking GitHub to merge the base past the delivered-fix guard (the
// test above is the independent control).
Deno.test("babysitter behind path holds an overlapping PR instead of refreshing it (Issue #5691)", async () => {
  const fleet = strictRefreshFixture("owner/repo", "main", "VibeCoderST", {
    overlap: true,
  });
  const stateDir = await Deno.makeTempDir({
    prefix: "base_refresh_5691_babysitter_",
  });
  const initial = {
    ...BEHIND_PR,
    author: { login: "VibeCoderST" },
    headRefOid: fleet.head,
  };
  let puts = 0;
  const gh = async (args: string[]) => {
    if (
      args[0] === "pr" && args[1] === "view" &&
      args.at(-1)?.includes("statusCheckRollup")
    ) {
      return JSON.stringify(initial);
    }
    if (args.includes("PUT")) puts++;
    return await fleet.gh(args);
  };
  const logged: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const { lines } = await captureBaseRefreshLines(() =>
      fix(
        "owner/repo",
        initial,
        ["VibeCoderST"],
        "VibeCoderST",
        { appId: "1", installationId: "1", privateKeyPath: "/unused" },
        "/unused",
        gh,
        async () => {},
        3,
        {
          armAutoMerge: async () => {},
          stateDir,
          baseRefreshCounterDir: stateDir,
        },
      )
    );
    assertEquals(puts, 0);
    assertEquals(lines, []);
    const held = logged.filter((line) =>
      line.includes("branch refresh held for the delivered-fix check")
    );
    assertEquals(held.length, 1);
    assertStringIncludes(held[0]!, "branch refresh held (Issue #5691)");
    assertStringIncludes(held[0]!, "lib/x.ts");
  } finally {
    console.log = originalLog;
    await Deno.remove(stateDir, { recursive: true });
  }
});

const LANE_REPO = "org/repo-a";
const LANE_WORKER = "worker-bot";

// lib/run_core_production_deps.ts: the merge-block-repair lane's syncBranch
// (source "merge-block-repair"), reached through the production stall pass as
// auto_merge_sweep_keeps_armed_test.ts reaches it.
Deno.test("production merge-block repair lane logs source=merge-block-repair", async () => {
  const refresh = strictRefreshFixture(LANE_REPO, "main", LANE_WORKER);
  const workDir = await Deno.makeTempDir({
    prefix: "base_refresh_4943_repair_",
  });
  try {
    let syncResult: { ok: true } | { ok: false; error: Error } | undefined;
    const { lines } = await withInstantTimers(() =>
      captureBaseRefreshLines(async () => {
        const { deps } = await createProductionRunCoreDeps({
          repoDir: workDir,
          workDir,
          githubUser: LANE_WORKER,
          logger: createLogger({ write: () => {} }),
          config: {
            ...buildDefaultWorkerConfig(),
            workDir,
            repos: [LANE_REPO],
            fleetPrAuthors: [LANE_WORKER],
          },
          stallRepairGhCommandFn: refresh.gh,
          stallRepairPassFn: async (options) => {
            const result = await options.repair.syncBranch({
              repo: LANE_REPO,
              prNumber: 11,
              headRefName: "feature",
              baseRefName: "main",
            });
            syncResult = result;
            return { ok: true, value: [] };
          },
        });
        assert((await deps.scanBlockingPrStalls!()).ok);
      })
    );
    assert(
      syncResult,
      "the stall pass must invoke its production sync callback",
    );
    assertEquals(syncResult.ok, true);
    assertEquals(lines.length, 1);
    assertStringIncludes(
      lines[0]!,
      "[base-refresh] source=merge-block-repair outcome=refresh-requested repo=org/repo-a pr=#11 base=main ",
    );
    // Issue #4943: the in-process lane persists its tally in the work
    // directory, so it survives the per-cycle reset of the in-memory counters.
    const persisted = JSON.parse(
      await Deno.readTextFile(`${workDir}/${BASE_REFRESH_COUNTERS_FILE}`),
    ) as { counters: Record<string, number> };
    assertEquals(
      persisted.counters["baseRefresh.refresh-requested.merge-block-repair"],
      1,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// Issue #5691: a PR that overlaps a delivered fix is held, not refreshed, by
// the stall-repair sync (the independent PR above is the positive control).
Deno.test("production merge-block repair lane holds an overlapping PR instead of refreshing it (Issue #5691)", async () => {
  const refresh = strictRefreshFixture(LANE_REPO, "main", LANE_WORKER, {
    overlap: true,
  });
  const workDir = await Deno.makeTempDir({
    prefix: "base_refresh_5691_repair_",
  });
  try {
    let syncResult: { ok: true } | { ok: false; error: Error } | undefined;
    const warnings: string[] = [];
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: LANE_WORKER,
      logger: createLogger({ write: () => {} }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: [LANE_REPO],
        fleetPrAuthors: [LANE_WORKER],
      },
      stallRepairGhCommandFn: refresh.gh,
      stallRepairPassFn: async (options) => {
        syncResult = await options.repair.syncBranch({
          repo: LANE_REPO,
          prNumber: 11,
          headRefName: "feature",
          baseRefName: "main",
        });
        if (!syncResult.ok) {
          warnings.push(syncResult.error.message);
        }
        return { ok: true, value: [] };
      },
    });
    assert((await deps.scanBlockingPrStalls!()).ok);
    assert(syncResult, "the stall pass must invoke its production sync");
    assertEquals(syncResult.ok, false);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "branch refresh held (Issue #5691)");
    assertEquals(
      refresh.calls.filter((args) => args.includes("PUT")).length,
      0,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// lib/run_core_production_deps.ts: the auto-merge sweep's updateBranchFn holds
// an overlapping armed PR that is behind its base.
Deno.test("production auto-merge sweep holds an overlapping behind PR instead of refreshing it (Issue #5691)", async () => {
  const refresh = strictRefreshFixture(LANE_REPO, "main", LANE_WORKER, {
    overlap: true,
  });
  const prNumber = 42;
  const live = {
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: refresh.head,
    mergeable: "MERGEABLE",
    autoMergeRequest: { enabledAt: "2026-01-01T00:00:00Z" },
    mergeStateStatus: "BEHIND",
    reviewDecision: "",
    labels: [],
  };
  const gh = (args: string[]): Promise<string> => {
    if (
      (args[0] === "api" && args[1] !== "graphql" &&
        !args[1]?.endsWith("/comments")) ||
      (args[0] === "issue" && args[1] === "comment")
    ) {
      if (args.some((arg) => arg.includes("BRANCH_REFRESH_REFUSAL"))) {
        return Promise.resolve("[]");
      }
      return refresh.gh(args);
    }
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([{
        number: prNumber,
        title: "A change",
        baseRefName: "main",
        headRefName: "feature",
        isDraft: false,
        labels: [],
      }]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify(live));
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.resolve(JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              headRefName: "feature",
              baseRefName: "main",
              autoMergeRequest: live.autoMergeRequest,
              timelineItems: { nodes: [] },
            },
          },
        },
      }));
    }
    if (args[0] === "api") return Promise.resolve("[]");
    return Promise.resolve("");
  };
  const logged: string[] = [];
  const workDir = await Deno.makeTempDir({
    prefix: "base_refresh_5691_sweep_",
  });
  try {
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: LANE_WORKER,
      logger: createLogger({ write: (line: string) => logged.push(line) }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: [LANE_REPO],
        allowedAuthors: [LANE_WORKER],
        fleetPrAuthors: [],
      },
      autoMergeGhCommandFn: gh,
    });
    assert((await deps.ensureAutoMerge!()).ok, "the sweep itself must succeed");
    assertEquals(
      refresh.calls.filter((args) => args.includes("PUT")).length,
      0,
    );
    assert(
      logged.some((line) => line.includes("branch refresh held (Issue #5691)")),
      `the sweep must record the hold: ${logged.join("\n")}`,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("operator-scoped behind PR refreshes only after its guarded local trial clears", async () => {
  for (const mode of ["overlap", "truncated", "regressed", "head-moved"]) {
    const fleet = strictRefreshFixture("owner/repo", "main", "VibeCoderST", {
      overlap: mode !== "truncated",
    });
    const stateDir = await Deno.makeTempDir({
      prefix: "base_refresh_5691_operator_",
    });
    const initial = {
      ...BEHIND_PR,
      author: { login: "operator-scoped-author" },
      headRefOid: fleet.head,
    };
    let updated = false;
    const gh = async (args: string[]) => {
      if (
        args[0] === "pr" && args[1] === "view" &&
        args.at(-1)?.includes("statusCheckRollup")
      ) {
        return JSON.stringify({
          ...initial,
          headRefOid: updated ? "d".repeat(40) : fleet.head,
        });
      }
      if (mode === "truncated" && args[1]?.includes("/compare/")) {
        return JSON.stringify(
          args[1].endsWith(`${fleet.head}...main`)
            ? Array.from({ length: 300 }, (_, i) => `lib/delivered-${i}.ts`)
            : ["lib/independent.ts"],
        );
      }
      if (args.includes("PUT")) updated = true;
      return await fleet.gh(args);
    };
    try {
      await fix(
        "owner/repo",
        initial,
        ["VibeCoderST"],
        "VibeCoderST",
        { appId: "1", installationId: "1", privateKeyPath: "/unused" },
        "/unused",
        gh,
        async () => {},
        3,
        {
          armAutoMerge: async () => {},
          stateDir,
          clone: async () => {},
          trialMergeDeliveredFixCheck: () =>
            Promise.resolve(
              mode === "regressed"
                ? { ok: false, detail: "delivered fix regressed" }
                : { ok: true },
            ),
          run: (_command, args) =>
            Promise.resolve(
              args.some((arg) => arg.startsWith("refs/remotes/origin/"))
                ? fleet.baseSha
                : mode === "head-moved"
                ? "e".repeat(40)
                : fleet.head,
            ),
        },
      );
      assertEquals(updated, mode === "overlap" || mode === "truncated");
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  }
});

Deno.test("production branch-update lane refreshes a plain service-account PR but not an unrelated author's PR", async () => {
  const fleet = new FakeFleet([readyPr(7), readyPr(8)]);
  const workDir = await Deno.makeTempDir({
    prefix: "branch_update_5691_production_",
  });
  const gh = (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([7, 8].map((number) => ({
        number,
        headRefName: `feature-${number}`,
        baseRefName: BASE,
        author: { login: number === 7 ? "stservice" : "unrelated-author" },
        isCrossRepository: false,
        body: "No worker marker",
      }))));
    }
    if (args[0] === "api" && args[1] === `repos/${REPO}`) {
      return Promise.resolve(BASE);
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return Promise.reject(new Error("batch unavailable"));
    }
    if (args.includes(".behind_by // 0")) return Promise.resolve("3");
    if (args.includes(".mergeable")) return Promise.resolve("MERGEABLE");
    return fleet.gh(args);
  };
  try {
    const { deps } = await createProductionRunCoreDeps({
      repoDir: workDir,
      workDir,
      githubUser: AUTHOR,
      logger: createLogger({ write: () => {} }),
      config: {
        ...buildDefaultWorkerConfig(),
        workDir,
        repos: [REPO],
        serviceAccounts: [AUTHOR, "stservice"],
        fleetPrAuthors: [],
      },
      branchUpdateGhCommandFn: gh,
    });
    const result = await withInstantTimers(() => deps.updateOpenPrBranches());
    assert(result.ok);
    assertEquals(fleet.prs.get(7)!.headRefOid, movedHeadOf(7));
    assertEquals(fleet.prs.get(8)!.headRefOid, headOf(8));
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// An unreadable PR is transient, so updateBranchOnce skips it without writing
// FAILED memory; an overlap hold is recorded at that head (the dependabot
// "held ... once per head" test covers the recorded side).
Deno.test("updateBranchOnce treats a PR read without its branch name as a retryable skip (Issue #5691)", async () => {
  const fleet = strictRefreshFixture();
  const dir = await Deno.makeTempDir({ prefix: "base_refresh_5691_skip_" });
  const calls: string[][] = [];
  try {
    const value = await withInstantTimers(() =>
      updateBranchOnce(
        {
          repo: "owner/repo",
          number: 10,
          headSha: fleet.head,
          baseRefName: "main",
        },
        dir,
        async (args) => {
          calls.push(args);
          const out = await fleet.gh(args);
          if (
            args[0] === "pr" && args[1] === "view" &&
            args.includes("baseRefName,headRefName,headRefOid")
          ) {
            const { headRefName: _omitted, ...rest } = JSON.parse(out);
            return JSON.stringify(rest);
          }
          return out;
        },
        { fleetAuthors: ["VibeCoderST"] },
        undefined,
        { auditDir: `${dir}/audit`, runId: "base-refresh-5691-skip" },
      )
    );
    assertEquals(value, undefined);
    assertEquals(calls.some((args) => args.includes("PUT")), false);
    assertEquals(
      calls.some((args) => args.includes("baseRefName,headRefName,headRefOid")),
      true,
    );
    assertEquals(await readMemory(dir, FAILED_FILE), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// A trial that could not run is skipped and retried at the same head; a trial
// that ran and refused the head is recorded at it (Issue #5691). Each cause is
// the real trial's: a clone the GitHub boundary refuses, a clean merge that
// restores the delivered cap, and a conflicting merge.
const onceArgs = (
  fleet: Awaited<ReturnType<typeof fleetOnOrigin>>,
  dir: string,
) => ({
  pr: {
    repo: "owner/repo",
    number: 10,
    headSha: fleet.head,
    baseRefName: "main",
  },
  audit: { auditDir: `${dir}/audit`, runId: "base-refresh-5691-trial" },
});

Deno.test("updateBranchOnce skips a head whose clone failed without recording it, and refreshes it on the next pass (Issue #5691)", async () => {
  const origin = await makeTrialOrigin();
  const dir = await Deno.makeTempDir({ prefix: "base_refresh_5691_trial_" });
  try {
    const fleet = await fleetOnOrigin(origin, "feature", {
      delivered: DELIVERED_FILES,
      branch: BRANCH_FILES.feature,
    });
    const { pr, audit } = onceArgs(fleet, dir);
    const offline = (args: string[]) =>
      args[0] === "repo" && args[1] === "clone"
        ? Promise.reject(new Error("clone refused: network down"))
        : fleet.gh(args);
    const first = await withInstantTimers(() =>
      updateBranchOnce(
        pr,
        dir,
        offline,
        { fleetAuthors: ["VibeCoderST"] },
        undefined,
        audit,
      )
    );
    // The default trial clones through the offline `gh`, which refuses.
    assertEquals(first, undefined);
    assertEquals(fleet.calls.some((c) => c.includes("--method")), false);
    assertEquals(await readMemory(dir, FAILED_FILE), {});
    const later = await withInstantTimers(() =>
      updateBranchOnce(
        pr,
        dir,
        origin.gh(fleet.gh),
        { fleetAuthors: ["VibeCoderST"] },
        undefined,
        audit,
      )
    );
    assertEquals(later, { updated: true });
    assertEquals(fleet.calls.filter((c) => c.includes("--method")).length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await origin.dispose();
  }
});

Deno.test("updateBranchOnce skips a head that moved before the delivered-fix read without recording it, then tries the same head again (Issue #5691)", async () => {
  const origin = await makeTrialOrigin();
  const dir = await Deno.makeTempDir({ prefix: "base_refresh_5691_moved_" });
  try {
    const fleet = await fleetOnOrigin(origin, "feature", {
      delivered: DELIVERED_FILES,
      branch: BRANCH_FILES.feature,
    });
    const { pr, audit } = onceArgs(fleet, dir);
    let moved = true;
    const gh = async (args: string[]) => {
      const out = await origin.gh(fleet.gh)(args);
      if (moved && args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({
          ...JSON.parse(out),
          headRefOid: "b".repeat(40),
        });
      }
      return out;
    };
    const run = () =>
      withInstantTimers(() =>
        updateBranchOnce(
          pr,
          dir,
          gh,
          { fleetAuthors: ["VibeCoderST"] },
          undefined,
          audit,
        )
      );
    assertEquals(await run(), undefined);
    assertEquals(fleet.calls.some((c) => c.includes("--method")), false);
    assertEquals(await readMemory(dir, FAILED_FILE), {});
    moved = false;
    assertEquals(await run(), { updated: true });
    assertEquals(fleet.calls.filter((c) => c.includes("--method")).length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await origin.dispose();
  }
});

for (const refused of ["stale", "conflict"] as const) {
  Deno.test(
    `updateBranchOnce records a head at which the trial ${
      refused === "stale" ? "found a restored delivered fix" : "conflicted"
    } and does not retry it (Issue #5691)`,
    async () => {
      const origin = await makeTrialOrigin();
      const dir = await Deno.makeTempDir({
        prefix: "base_refresh_5691_trial_",
      });
      try {
        const fleet = await fleetOnOrigin(origin, refused, {
          delivered: DELIVERED_FILES,
          branch: BRANCH_FILES[refused],
        });
        const { pr, audit } = onceArgs(fleet, dir);
        const run = () =>
          withInstantTimers(() =>
            updateBranchOnce(
              pr,
              dir,
              origin.gh(fleet.gh),
              { fleetAuthors: ["VibeCoderST"] },
              undefined,
              audit,
            )
          );
        const value = await run();
        assert(value !== undefined && !value.updated);
        assertEquals(value.held, true);
        assertStringIncludes(
          value.error,
          refused === "stale" ? "Delivered-fix guard" : "conflict",
        );
        assertEquals(fleet.calls.some((c) => c.includes("--method")), false);
        assertEquals(await readMemory(dir, FAILED_FILE), {
          "owner/repo#10 branch-update": fleet.head,
        });
        assertEquals(await run(), undefined);
        assertEquals(origin.cloneDirs.length, 1);
      } finally {
        await Deno.remove(dir, { recursive: true });
        await origin.dispose();
      }
    },
  );
}

Deno.test("Issue #5691: a non-strict base advance allows a same-head retry", async () => {
  const fleet = new FakeFleet([readyPr(10)]);
  fleet.strict = false;
  const dir = await Deno.makeTempDir();
  const pr = { repo: REPO, number: 10, headSha: headOf(10), baseRefName: BASE };
  const advanced = "e".repeat(40);
  let puts = 0;
  const run = () =>
    updateBranchOnce(
      pr,
      dir,
      (args) => {
        if (args.includes("PUT")) puts++;
        if (args[1]?.includes("/rules/branches/")) fleet.baseSha = advanced;
        return fleet.gh(args);
      },
      { fleetAuthors: [AUTHOR] },
      undefined,
      { auditDir: dir, runId: "base-retry" },
    );
  try {
    assertEquals(await run(), undefined);
    assertEquals(await readMemory(dir, FAILED_FILE), {});
    assertEquals(puts, 0);
    assertEquals((await run())?.updated, true);
    assertEquals(puts, 1);
    assertEquals(fleet.parents.get(movedHeadOf(10)), [pr.headSha, advanced]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
