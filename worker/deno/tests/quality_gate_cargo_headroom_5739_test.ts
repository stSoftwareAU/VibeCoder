/**
 * A completion-phase cargo-headroom park must not throw away finished work
 * (Issue #5739).
 *
 * GRQ-25, 2026-12-02, GRQ-AutoTrader#7718: the pre-push gate passed and the
 * PR-summary recovery committed and pushed, then the summary recovery re-ran
 * the quality gate. `parkInFlightBuild` refused it: 46.9 GB free, a 46.0 GB
 * floor plus 25.0 GB headroom, 18.1 GB of the checkout's own cache, 20.0 GB of
 * recent sibling caches and 0.1 GB pruned. The host was above its floor, the
 * park said "cargo builds wait for CI", and the gate still turned it into an
 * `internal_error` failure: no PR, and the host went red as `disk-full`.
 *
 * These tests pin the three halves of the fix:
 *
 * - above the floor, a cargo-headroom park lets the quality gate run, with the
 *   cargo builds recorded as deferred to CI, and the PR is raised;
 * - below the floor, the park releases the run as `host_disk` through the
 *   protective-stop path that keeps the work on the issue branch;
 * - the budget skips cargo above the floor even after a partial prune.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  CARGO_BUILD_SKIPPED_FOR_MERGE,
  deferralSkipsCargoForMerge,
  enableInFlightHostDiskGate,
  enforceEphemeralCargoBudget,
  type EphemeralRootDeps,
  type EphemeralTargetDir,
  type HeavyBuildDiskReading,
  HostDiskParkError,
  parkInFlightBuild,
  registerHeavyBuildDiskProbe,
} from "../lib/heavy_build_gate.ts";
import { cargoTargetDirForCheckout } from "../lib/ephemeral_build_cache.ts";
import { recoverFromSummaryRuleBlock } from "../lib/summary_rule_gate_retry.ts";
import { workOnIssueQualityGate } from "../lib/phases/quality_gate_remediation_phase.ts";
import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../lib/issue_worker_types.ts";
import { createMockDeps, type WorkerDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { CheckResult } from "../lib/quality_helpers.ts";
import type { Result } from "../types.ts";
import { deriveRunOutcome } from "../lib/run_outcome.ts";
import { renderRunOutcomeClause } from "../lib/heartbeat_storage.ts";

const GB = 1_073_741_824;
const ROOT = "/var/tmp/vibe-cargo-target";
const CHECKOUT = "/home/vibe/auto-issue-work/GRQ-AutoTrader";
const NOW = Date.parse("2026-12-02T17:21:03Z");
const ISSUE = 7718;
const BRANCH = "issue-7718-summary";

/** A host-disk reading with the GRQ-25 floor and a refused trim. */
function reading(freeGb: number): HeavyBuildDiskReading {
  const low = freeGb < 46;
  return {
    status: {
      level: low ? "low" : "ok",
      availableBytes: freeGb * GB,
      totalBytes: 460 * GB,
      source: "launch-baseline",
      detail: `${freeGb.toFixed(1)} GB free, floor 46.0 GB${
        low ? " — below the floor" : ""
      }`,
    },
    floorBytes: 46 * GB,
    trimRefused: true,
  };
}

/** An in-memory ephemeral root, so no test touches a real cargo cache. */
function fakeRoot(dirs: EphemeralTargetDir[]) {
  const live = new Map(dirs.map((d) => [d.path, d]));
  const removed: string[] = [];
  const deps: EphemeralRootDeps = {
    listTargetDirs: () => Promise.resolve([...live.values()]),
    removeDir: (path: string) => {
      live.delete(path);
      removed.push(path);
      return Promise.resolve();
    },
    nowMs: () => NOW,
  };
  return { removed, deps };
}

// ---------------------------------------------------------------------------
// The budget: a partial prune above the floor still skips cargo
// ---------------------------------------------------------------------------

Deno.test("Issue #5739 - enforceEphemeralCargoBudget skips cargo above the floor even after a partial prune", async () => {
  const root = fakeRoot([
    {
      path: `${ROOT}/idle-aaaa`,
      bytes: 0.1 * GB,
      lastWriteMs: NOW - 7_200_000,
    },
  ]);
  // 50 GB free, floor 46, headroom 25: 21 GB short; the 0.1 GB prune is not enough.
  const verdict = await enforceEphemeralCargoBudget({
    checkoutPath: CHECKOUT,
    hostFreeBytes: 50 * GB,
    floorBytes: 46 * GB,
    headroomBytes: 25 * GB,
    root: ROOT,
  }, root.deps);
  assertEquals(root.removed, [`${ROOT}/idle-aaaa`], "the idle dir is pruned");
  assertEquals(verdict.prunedBytes, 0.1 * GB);
  assertEquals(verdict.proceed, false, "a real build is still not started");
  assertEquals(verdict.skipCargoBuild, true, verdict.detail);
  assertEquals(deferralSkipsCargoForMerge(verdict.detail), true);
});

Deno.test("Issue #5739 - enforceEphemeralCargoBudget below the floor does not skip cargo after a partial prune", async () => {
  const root = fakeRoot([
    {
      path: `${ROOT}/idle-aaaa`,
      bytes: 0.1 * GB,
      lastWriteMs: NOW - 7_200_000,
    },
  ]);
  const verdict = await enforceEphemeralCargoBudget({
    checkoutPath: CHECKOUT,
    hostFreeBytes: 40 * GB,
    floorBytes: 46 * GB,
    headroomBytes: 25 * GB,
    root: ROOT,
  }, root.deps);
  assertEquals(verdict.proceed, false);
  assertEquals(verdict.skipCargoBuild, false);
  assertEquals(deferralSkipsCargoForMerge(verdict.detail), false);
});

// ---------------------------------------------------------------------------
// The quality gate inside the summary-rule recovery
// ---------------------------------------------------------------------------

interface Harness {
  ctx: IssueContext;
  state: PhaseState;
  deps: WorkerDeps;
  qualityRuns: () => number;
  wipCommits: string[];
  removed: string[];
}

/**
 * The GRQ-25 checkout: a cargo project with 18.1 GB of its own cache, 20.0 GB
 * of a sibling's build in progress and 0.1 GB idle. The park runs the real
 * `parkInFlightBuild` against the registered probe; only the filesystem
 * under the ephemeral root is faked.
 */
async function harness(
  checkout: string,
  overrides: { qualityPasses?: boolean; fixAgentError?: Error } = {},
): Promise<Harness> {
  await Deno.writeTextFile(
    `${checkout}/Cargo.toml`,
    '[package]\nname = "fixture"\n',
  );
  const root = fakeRoot([
    {
      path: cargoTargetDirForCheckout(checkout),
      bytes: 18.1 * GB,
      lastWriteMs: NOW - 3_600_000,
    },
    { path: `${ROOT}/sibling-busy`, bytes: 20 * GB, lastWriteMs: NOW - 60_000 },
    {
      path: `${ROOT}/sibling-idle`,
      bytes: 0.1 * GB,
      lastWriteMs: NOW - 7_200_000,
    },
  ]);
  const config = buildDefaultWorkerConfig();
  config.infraRetryBackoffMs = 0;
  config.workDir = checkout;
  const ctx: IssueContext = {
    repo: "stSoftwareAU/GRQ-AutoTrader",
    issueNumber: ISSUE,
    issueTitle: "Finished work",
    issueBody: "",
    issueLabels: [],
    issueComments: "",
    githubUser: "testbot",
    config,
  };
  const state: PhaseState = {
    branchName: BRANCH,
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: checkout,
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
    baselineFailedChecks: [],
    executeStartHeadSha: "a".repeat(40),
    summaryRuleBlocks: [{
      reason: "PR summary incomplete",
      comment: "Add the acceptance criteria block.",
    }],
  };
  let runs = 0;
  const wipCommits: string[] = [];
  const passes = overrides.qualityPasses ?? true;
  const deps = createMockDeps(
    {
      quality: {
        parkBuild: (cwd: string) => parkInFlightBuild(cwd, root.deps),
        runQualityGate: () => {
          runs++;
          return Promise.resolve({
            ok: true as const,
            value: {
              checks: [{
                name: "markdownlint",
                status: passes ? "PASSED" : "FAILED",
              }] as CheckResult[],
              summary: { text: passes ? "passed" : "failed", passed: passes },
              passed: passes,
              output: passes ? "" : "markdownlint failed",
            },
          });
        },
        collectDiffableGateFindings: () => Promise.resolve([]),
      },
      git: {
        runGitCommand: (
          args: string[],
        ): Promise<
          Result<{ code: number; stdout: string; stderr: string }>
        > => {
          const ok = (stdout: string) =>
            Promise.resolve({
              ok: true as const,
              value: { code: 0, stdout, stderr: "" },
            });
          if (args[0] === "status") return ok(" M src/lib.rs\n");
          if (args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
            return ok(`${BRANCH}\n`);
          }
          if (args[0] === "rev-list") return ok("2\n");
          return ok("");
        },
        commitAndPushPending: (_branch: string, message: string) => {
          wipCommits.push(message);
          return Promise.resolve({
            ok: true as const,
            value: {
              committedNewChanges: true,
              commitsPushed: 1,
              finalUnpushedCount: 0,
              finalUnpushedSource: "remote-head" as const,
            },
          });
        },
      },
      ...(overrides.fixAgentError
        ? {
          claude: {
            runClaudeWithRetry: () =>
              Promise.resolve({
                ok: false as const,
                error: overrides.fixAgentError!,
              }),
          },
        }
        : {}),
    } as Parameters<typeof createMockDeps>[0],
  );
  return {
    ctx,
    state,
    deps,
    qualityRuns: () => runs,
    wipCommits,
    removed: root.removed,
  };
}

/** Run `body` with the in-flight gate armed and `freeGb` on the probe. */
async function withProbe<T>(
  freeGb: number,
  body: () => Promise<T>,
): Promise<T> {
  registerHeavyBuildDiskProbe(() => Promise.resolve(reading(freeGb)));
  enableInFlightHostDiskGate(true);
  try {
    return await body();
  } finally {
    enableInFlightHostDiskGate(false);
    registerHeavyBuildDiskProbe(undefined);
  }
}

const RAISED: PhaseResult = { status: "continue" };

Deno.test("Issue #5739 - above the floor, a cargo-headroom park in the summary recovery's quality gate raises the PR with cargo deferred to CI", async () => {
  const checkout = await Deno.makeTempDir({ prefix: "qg-5739-" });
  try {
    const h = await harness(checkout);
    let completionReruns = 0;
    const result = await withProbe(46.9, () =>
      recoverFromSummaryRuleBlock(
        h.ctx,
        h.state,
        h.deps,
        { status: "failure", category: "quality_check", reason: "blocked" },
        () => {
          completionReruns++;
          return Promise.resolve(RAISED);
        },
      ));
    assertEquals(result, RAISED, "the completion re-run raises the PR");
    assertEquals(completionReruns, 1);
    assertEquals(h.qualityRuns(), 1, "the quality gate itself still ran");
    const cargo = h.state.qualityGateStages?.find((s) =>
      s.name === "cargo builds"
    );
    assert(cargo, "the deferred cargo builds are recorded as a stage");
    assertEquals(cargo.status, "SKIPPED");
    assertStringIncludes(cargo.reason ?? "", CARGO_BUILD_SKIPPED_FOR_MERGE);
    assertEquals(h.wipCommits.every((m) => !m.startsWith("wip:")), true);
  } finally {
    await Deno.remove(checkout, { recursive: true });
  }
});

Deno.test("Issue #5739 - below the floor, the summary recovery's quality gate releases the run as host_disk with the work preserved", async () => {
  const checkout = await Deno.makeTempDir({ prefix: "qg-5739-" });
  try {
    const h = await harness(checkout);
    let completionReruns = 0;
    const result = await withProbe(38.7, () =>
      recoverFromSummaryRuleBlock(
        h.ctx,
        h.state,
        h.deps,
        { status: "failure", category: "quality_check", reason: "blocked" },
        () => {
          completionReruns++;
          return Promise.resolve(RAISED);
        },
      ));
    assertEquals(completionReruns, 0, "no PR is raised onto a full disk");
    assertEquals(h.qualityRuns(), 0, "the gate does not run below the floor");
    assert(result.status === "failure");
    assertEquals(result.category, "host_disk");
    assertStringIncludes(result.reason, "Parked as infrastructure");
    assertStringIncludes(result.reason, "WIP preserved");
    // The release comment tells the operator where the work is.
    assertStringIncludes(
      renderRunOutcomeClause(deriveRunOutcome({
        success: false,
        phase: "completion",
        reason: result.reason,
        category: result.category,
        preservedWip: h.state.preservedWip,
      })),
      `branch \`${BRANCH}\` holds the work in progress`,
    );
    assert(
      h.wipCommits.some((m) => m.startsWith("wip:")),
      `the work is committed on the issue branch: ${h.wipCommits.join(" | ")}`,
    );
    assertEquals(h.removed, [], "nothing is pruned below the floor");
  } finally {
    await Deno.remove(checkout, { recursive: true });
  }
});

Deno.test("Issue #5739 - a quality-fix agent parked for the host disk releases the run as host_disk with the work preserved", async () => {
  const checkout = await Deno.makeTempDir({ prefix: "qg-5739-" });
  try {
    const stop = new HostDiskParkError(
      "host disk below its floor — floor 46.0 GB (Issue #3178) Parked as infrastructure (Issue #4360).",
      true,
    );
    const h = await harness(checkout, {
      qualityPasses: false,
      fixAgentError: stop,
    });
    // Above the floor and within budget for the gate itself; the fix agent's
    // own poll is what stops it.
    const result = await withProbe(
      120,
      () => workOnIssueQualityGate(h.ctx, h.state, h.deps),
    );
    assertEquals(h.qualityRuns(), 1);
    assert(result.status === "failure");
    assertEquals(result.category, "host_disk");
    assertStringIncludes(result.reason, "WIP preserved");
    assert(h.wipCommits.some((m) => m.startsWith("wip:")));
  } finally {
    await Deno.remove(checkout, { recursive: true });
  }
});
