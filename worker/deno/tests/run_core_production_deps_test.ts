/**
 * Tests for run_core_production_deps.ts — production dependency wiring.
 *
 * Issue #1124: Wire Deno run_core.ts as primary executor.
 *
 * These tests verify that the production dependency factory correctly
 * wires all RunCoreDeps methods to their library implementations.
 * Since many methods call external services, these tests focus on
 * structure and configuration rather than end-to-end behaviour.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@std/assert";
import {
  createProductionRunCoreDeps,
  type ProductionDepsOptions,
} from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import {
  _resetDerivedAuthorsCache,
  resolveDerivedAuthors,
} from "../lib/derived_authors.ts";
import {
  rateLimitSignalPath,
  writeRateLimitSignal,
} from "../lib/rate_limit_signal.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { isHeartbeatRunning } from "../lib/heartbeat.ts";
import { captureContentSnapshot } from "../lib/content_approval_tracker.ts";
import { resolveContentApprovalStateDir } from "../lib/content_approval_state_dir.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { WorkerConfig } from "../types.ts";
import { setRunProviderOverride } from "../lib/agent_provider.ts";
import { healthCacheFilePath } from "../lib/health_check_cache.ts";
import { envFrom } from "./support/env_lookup.ts";
import { type FakeClock, fakeClock } from "./support/fake_clock.ts";
import {
  runRepositoryCommand,
  setGateCredentialSource,
} from "../lib/untrusted_gate_spawn.ts";
import { cacheDirUserSuffix } from "../lib/private_cache_dir.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";
import {
  appendAttempt,
  describeAttemptOutcome,
  renderHeartbeatBody,
  seedMarkerState,
} from "../lib/heartbeat_storage.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";
import { TOKEN_SCOPE_PARKED_MARKER } from "../lib/token_scope_fleet_bound.ts";
import {
  createWriteRepoAllowlistContext,
  seedWriteRepoAllowlist,
  withWriteRepoAllowlistContext,
} from "../lib/write_repo_allowlist.ts";

/** Where the repo failure counters land under a given temporary root. */
function repoFailureFilePath(tmpDir: string): string {
  return `${tmpDir}/vibe-repo-failures-${cacheDirUserSuffix()}/failures-${Deno.pid}`;
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** No-op logger for tests — avoids opening file handles. */
const testLogger = createLogger({ write: () => {} });

/** Drive the production sleep's timer boundary without a wall-clock wait. */
async function withSleepClock(
  action: (clock: FakeClock) => Promise<void>,
): Promise<void> {
  const clock = fakeClock();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  try {
    globalThis.setTimeout = ((handler: () => void, ms?: number) =>
      clock.setTimeout(handler, ms ?? 0)) as unknown as typeof setTimeout;
    globalThis.clearTimeout = (handle) =>
      clock.clearTimeout(handle === undefined ? undefined : Number(handle));
    await action(clock);
  } finally {
    // Release sleepers even if a regression leaves an assertion failing.
    await clock.advance(300_000);
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

/**
 * Create test options for the production deps factory.
 *
 * The config is named rather than loaded (Issue #1098). Left to the factory,
 * it comes from `CONFIG_PATH` — so with the operator's own config in the
 * environment these tests resolved trusted authors against the real monitored
 * repositories, making live `gh` calls from a unit test and failing whenever
 * one of them did.
 */
function createTestOptions(
  overrides?: Partial<ProductionDepsOptions>,
): ProductionDepsOptions {
  return {
    repoDir: "/tmp/test-repo",
    workDir: "/tmp/test-work",
    githubUser: "test-user",
    logger: testLogger,
    config: buildDefaultWorkerConfig(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// createProductionRunCoreDeps — structure tests
// ---------------------------------------------------------------------------

Deno.test("createProductionRunCoreDeps - returns deps and config", async () => {
  const options = createTestOptions();
  const { deps, config } = await createProductionRunCoreDeps(options);

  assertExists(deps);
  assertExists(config);
  assertEquals(typeof config.runDurationSeconds, "number");
  assertEquals(typeof config.sleepInterval, "number");
  assertEquals(typeof config.maxConsecutiveFailures, "number");
  assertEquals(typeof config.rateLimitBackoff, "number");
});

Deno.test("createProductionRunCoreDeps - all deps methods are functions", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  // Logging
  assertEquals(typeof deps.log, "function");
  assertEquals(typeof deps.logError, "function");
  assertEquals(typeof deps.logTiming, "function");
  assertEquals(typeof deps.logWorkerSummary, "function");

  // PID management
  assertEquals(typeof deps.checkPidFile, "function");
  assertEquals(typeof deps.claimPidFile, "function");
  assertEquals(typeof deps.releasePidFile, "function");

  // Initialisation
  assertEquals(typeof deps.gitResetToOrigin, "function");
  assertEquals(typeof deps.setupLogging, "function");
  assertEquals(typeof deps.loadAndValidateConfig, "function");
  assertEquals(typeof deps.checkDependencies, "function");
  assertEquals(typeof deps.checkSoftwareUpdates, "function");
  assertEquals(typeof deps.checkDiskSpace, "function");
  assertEquals(typeof deps.rotateLogFiles, "function");
  assertEquals(typeof deps.cleanupStaleTempFiles, "function");
  assertEquals(typeof deps.recoverStuckIssues, "function");
  assertEquals(typeof deps.cleanupStaleBranches, "function");
  assertEquals(typeof deps.checkFeatureAvailability, "function");

  // Health checks
  assertEquals(typeof deps.checkClaudeHealth, "function");
  assertEquals(typeof deps.checkGhAuth, "function");

  // Priority handlers
  assertEquals(typeof deps.findAndProcessPrFeedback, "function");
  assertEquals(typeof deps.findAndProcessSpellingFailure, "function");
  assertEquals(typeof deps.findAndProcessCiFailure, "function");
  assertEquals(typeof deps.updateOpenPrBranches, "function");
  assertEquals(typeof deps.ensureAutoMerge, "function");
  assertEquals(typeof deps.cleanupMergedBranches, "function");
  assertEquals(typeof deps.closeIssuesForMergedPrs, "function");
  assertEquals(typeof deps.recoverAssignedWithClosedPr, "function");
  assertEquals(typeof deps.checkMilestoneCompletions, "function");
  assertEquals(typeof deps.findAndProcessRefinement, "function");
  // Issue #1619: grill-me is wired between refinement and planning.
  assertEquals(typeof deps.findAndProcessGrillMe, "function");
  assertEquals(typeof deps.findAndProcessQuestion, "function");
  assertEquals(typeof deps.findAndProcessPlanning, "function");
  assertEquals(typeof deps.findNextIssue, "function");
  assertEquals(typeof deps.processIssue, "function");

  // Failure tracking
  assertEquals(typeof deps.trackFailure, "function");
  assertEquals(typeof deps.resetFailures, "function");
  assertEquals(typeof deps.shouldExitOnFailures, "function");
  assertEquals(typeof deps.recordIssueCooldown, "function");

  // Circuit breaker
  assertEquals(typeof deps.circuitBreakerReset, "function");
  assertEquals(typeof deps.circuitBreakerRecordZeroProgress, "function");
  assertEquals(typeof deps.circuitBreakerGetSleepInterval, "function");
  assertEquals(typeof deps.isRateLimitActive, "function");

  // Repo failure tracking
  assertEquals(typeof deps.resetRepoFailures, "function");
  assertEquals(typeof deps.recordRepoFailure, "function");
  assertEquals(typeof deps.recordRepoSuccess, "function");

  // Crash handling
  assertEquals(typeof deps.sendCrashNotification, "function");
  assertEquals(typeof deps.clearHeartbeat, "function");
  assertEquals(typeof deps.cleanupInProgressIssue, "function");

  // Status
  assertEquals(typeof deps.setStatusIdle, "function");
  assertEquals(typeof deps.setStatusWorking, "function");
  assertEquals(typeof deps.setStatusSuccess, "function");
  assertEquals(typeof deps.setStatusFailure, "function");
  assertEquals(typeof deps.resetWindowTitle, "function");

  // Signal handling
  assertEquals(typeof deps.addSignalListener, "function");
  assertEquals(typeof deps.removeSignalListener, "function");

  // Misc
  assertEquals(typeof deps.touchPidFile, "function");
  assertEquals(typeof deps.sleep, "function");
  assertEquals(typeof deps.now, "function");

  // Issue #253: per-cycle trusted-author refresh is wired in production.
  assertEquals(typeof deps.refreshTrustedAuthors, "function");
});

for (const commentType of ["review", "issue", "pr_review"] as const) {
  Deno.test(`run-core ${commentType} feedback callback records its push guarantee (Issue #4876)`, async () => {
    let qualityInstructions = "";
    const { deps, cleanup } = await createProductionRunCoreDeps(
      createTestOptions({
        config: buildDefaultWorkerConfig({
          repos: ["org/repo"],
          prFeedbackTimeout: 600,
          claudeTimeout: 3600,
        }),
        findPrCommentsToFix: () =>
          Promise.resolve({
            ok: true,
            value: {
              repo: "org/repo",
              prNumber: 42,
              branchName: "issue-42-fix",
              commentType,
              commentId: "comment-1",
              encodedBody: btoa("Please fix the issue"),
            },
          }),
        setupRepoFn: () =>
          Promise.resolve({ success: true, message: "/tmp/test-repo" }),
        runGitCommandFn: () =>
          Promise.resolve({
            ok: true,
            value: { code: 0, stdout: "", stderr: "" },
          }),
        processPrFeedbackFn: (_input, processorDeps) => {
          qualityInstructions = processorDeps.qualityInstructions ?? "";
          return Promise.resolve({ ok: false, error: new Error("captured") });
        },
      }),
    );
    try {
      await deps.findAndProcessPrFeedback();
      assertStringIncludes(
        qualityInstructions,
        "Do NOT run ./quality.sh in this run",
      );
      assertStringIncludes(qualityInstructions, "600s");
      assertEquals(
        qualityInstructions.includes("The worker runs its fix verifier"),
        commentType === "pr_review",
      );
      assertEquals(
        qualityInstructions.includes("The worker does not run a fix verifier"),
        commentType !== "pr_review",
      );
      assertEquals(qualityInstructions.includes("runs no checks"), false);
      assertStringIncludes(
        qualityInstructions,
        "does not run the full gate before this push",
      );
      assertEquals(
        qualityInstructions.includes(
          "worker runs the gate again before the PR is raised",
        ),
        false,
      );
    } finally {
      cleanup();
    }
  });
}

Deno.test("run-core spelling fix callback passes budgeted quality and custom instructions (Issue #4907)", async () => {
  let qualityInstructions = "";
  let customInstructions = "";
  let claudeTimeout: number | undefined;
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions({
      config: buildDefaultWorkerConfig({
        repos: ["org/repo"],
        claudeTimeout: 2400,
        ciFixTimeout: 1200,
        repoConfig: {
          "org/repo": {
            qualityCommand: "make verify-distinct",
            customInstructions: "Distinctive spelling instruction text",
          },
        },
      }),
      findFailedPrChecks: () =>
        Promise.resolve({
          ok: true,
          value: {
            repo: "org/repo",
            prNumber: 42,
            branchName: "issue-42-fix",
            checkId: "check-1",
            checkName: "spelling",
            encodedAnnotations: btoa("[]"),
          },
        }),
      setupRepoFn: () =>
        Promise.resolve({ success: true, message: "/tmp/test-repo" }),
      runGitCommandFn: () =>
        Promise.resolve({
          ok: true,
          value: { code: 0, stdout: "", stderr: "" },
        }),
      processSpellingFailure: (_input, processorDeps) => {
        qualityInstructions = processorDeps.qualityInstructions ?? "";
        customInstructions = processorDeps.customInstructions ?? "";
        claudeTimeout = processorDeps.claudeTimeout;
        return Promise.resolve({ ok: false, error: new Error("captured") });
      },
    }),
  );
  try {
    await deps.findAndProcessSpellingFailure();
    assert(qualityInstructions.length > 0);
    assertStringIncludes(qualityInstructions, "make verify-distinct");
    // The spelling path budgets against claudeTimeout (2400s), not ciFixTimeout.
    assertStringIncludes(qualityInstructions, "2400s");
    assertEquals(claudeTimeout, 2400);
    assertEquals(qualityInstructions.includes("1200s"), false);
    assertStringIncludes(
      qualityInstructions,
      "does not run the full gate before this push",
    );
    assertEquals(
      qualityInstructions.includes("attempts the full gate"),
      false,
    );
    assertStringIncludes(
      customInstructions,
      "Distinctive spelling instruction text",
    );
  } finally {
    cleanup();
  }
});

Deno.test("run-core CI fix callback passes the CI budget and ci-fix push guarantee (Issue #4907)", async () => {
  let qualityInstructions = "";
  let customInstructions = "";
  let claudeTimeout: number | undefined;
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions({
      config: buildDefaultWorkerConfig({
        repos: ["org/repo"],
        claudeTimeout: 3600,
        ciFixTimeout: 1200,
        repoConfig: {
          "org/repo": {
            qualityCommand: "make verify-distinct",
            customInstructions: "Distinctive CI instruction text",
          },
        },
      }),
      findFailedCiChecks: () =>
        Promise.resolve({
          ok: true,
          value: {
            repo: "org/repo",
            prNumber: 42,
            branchName: "issue-42-fix",
            checkId: "check-1",
            checkName: "build",
            encodedAnnotations: btoa("[]"),
          },
        }),
      setupRepoFn: () =>
        Promise.resolve({ success: true, message: "/tmp/test-repo" }),
      runGitCommandFn: () =>
        Promise.resolve({
          ok: true,
          value: { code: 0, stdout: "", stderr: "" },
        }),
      processCiFailure: (_input, processorDeps) => {
        qualityInstructions = processorDeps.qualityInstructions ?? "";
        customInstructions = processorDeps.customInstructions ?? "";
        claudeTimeout = processorDeps.claudeTimeout;
        return Promise.resolve({ ok: false, error: new Error("captured") });
      },
    }),
  );
  try {
    await deps.findAndProcessCiFailure();
    assert(qualityInstructions.length > 0);
    assertStringIncludes(qualityInstructions, "make verify-distinct");
    // The CI path budgets against ciFixTimeout (1200s), not claudeTimeout.
    assertStringIncludes(qualityInstructions, "1200s");
    assertEquals(qualityInstructions.includes("3600s"), false);
    assertEquals(claudeTimeout, 1200);
    assertStringIncludes(
      qualityInstructions,
      "The worker attempts the full gate if Claude leaves uncommitted changes",
    );
    assertEquals(
      qualityInstructions.includes(
        "does not run the full gate before this push",
      ),
      false,
    );
    assertStringIncludes(
      customInstructions,
      "Distinctive CI instruction text",
    );
  } finally {
    cleanup();
  }
});

Deno.test("run-core custom PR prompt callback records the agent pre-push guarantee (Issue #4876)", async () => {
  const mapping = {
    label: "custom-pr",
    promptPath: "/tmp/custom-pr.md",
    targetPhase: "pr" as const,
  };
  const candidate = {
    repo: "org/repo",
    prNumber: 42,
    headRefName: "issue-42-fix",
    title: "Fix issue",
    url: "https://github.com/org/repo/pull/42",
    isDraft: false,
    author: "contributor",
    updatedAt: "2026-01-01T00:00:00Z",
    mapping,
  };
  let qualityInstructions = "";
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions({
      config: buildDefaultWorkerConfig({
        repos: ["org/repo"],
        prFeedbackTimeout: 600,
        claudeTimeout: 3600,
        customLabelPrompts: [mapping],
      }),
      dispatchCustomLabelPrPromptsFn: async (dispatchDeps) => {
        await dispatchDeps.buildPrompt(candidate);
        return { processed: true };
      },
      buildCustomPrPromptFn: (promptOptions) => {
        qualityInstructions = promptOptions.qualityInstructions ?? "";
        return Promise.resolve({
          ok: false,
          error: new Error("captured"),
        });
      },
    }),
  );
  try {
    await deps.findAndProcessCustomLabelPrPrompts?.();
    assertStringIncludes(
      qualityInstructions,
      "Do NOT run ./quality.sh in this run",
    );
    assertStringIncludes(qualityInstructions, "600s");
    assertStringIncludes(
      qualityInstructions,
      "agent pre-push hook runs changed-file checks",
    );
    assertEquals(
      qualityInstructions.includes(
        "worker runs the gate again before the PR is raised",
      ),
      false,
    );
  } finally {
    cleanup();
  }
});

Deno.test(
  "createProductionRunCoreDeps - static trust refresh succeeds and does not throw",
  async () => {
    // The resolver is stubbed through the seam the factory publishes for
    // exactly this: production shells out to `gh`, and a wiring test whose
    // verdict came from a real GitHub call would report the host rather than
    // the code — which is what it did under the gate, where the ambient
    // CONFIG_PATH the suite scrubs is what made it pass locally.
    const options = createTestOptions({
      resolveTrustedAuthors: () =>
        Promise.resolve({
          ok: true as const,
          byRepo: new Map([[
            "org/a",
            { allowedAuthors: ["alice"], authorisedCommenters: ["alice"] },
          ]]),
        }),
    });
    const { deps } = await createProductionRunCoreDeps(options);
    const outcome = await deps.refreshTrustedAuthors!();
    assertEquals(outcome.ok, true, JSON.stringify(outcome));
  },
);

Deno.test(
  "createProductionRunCoreDeps - another consumer's cycle 1 is not served to this factory's first refresh (Issue #1098)",
  async () => {
    // The resolver caches one result per `cycleId` in module state. A factory
    // that counted cycles from 1 shared that key with every other consumer in
    // the process, so whoever resolved first decided the answer — under the
    // gate's parallel pass this test file inherited a cached *failure* from a
    // file that had run before it in the same worker, and the refresh above
    // failed without making a call.
    const poisoned = await resolveDerivedAuthors(
      {
        repos: [],
        serviceAccounts: [],
        fleetPrAuthors: [],
        // No fleet login at all, so the resolve refuses — the cheapest
        // failure the resolver has, and no `gh` call is made for it.
        githubUser: "",
        knownInputLogins: [],
      },
      { cycleId: 1, log: () => {} },
    );
    assertEquals(poisoned.ok, false, "the poisoning resolve must have failed");

    try {
      const { deps } = await createProductionRunCoreDeps(createTestOptions());
      const outcome = await deps.refreshTrustedAuthors!();
      assertEquals(outcome.ok, true, JSON.stringify(outcome));
    } finally {
      // Leave no poisoned entry behind for the next file in this worker —
      // the fault this test covers, in the direction this test creates it.
      _resetDerivedAuthorsCache();
    }
  },
);

Deno.test("createProductionRunCoreDeps - config has sensible defaults", async () => {
  const options = createTestOptions();
  const { config } = await createProductionRunCoreDeps(options);

  assertEquals(config.runDurationSeconds > 0, true);
  assertEquals(config.sleepInterval > 0, true);
  assertEquals(config.maxConsecutiveFailures > 0, true);
  assertEquals(config.rateLimitBackoff > 0, true);
});

Deno.test("createProductionRunCoreDeps - enable_session_resume reaches the loop's config (Issue #2335)", async () => {
  // The pool's host-local blank-stream lock is gated on this flag, so the
  // operator's `.config.json` value has to actually arrive in RunCoreConfig —
  // nothing else in the loop can read `WorkerConfig`.
  const off = await createProductionRunCoreDeps(createTestOptions({
    config: { ...buildDefaultWorkerConfig(), enableSessionResume: false },
  }));
  assertEquals(off.config.enableSessionResume, false);

  const on = await createProductionRunCoreDeps(createTestOptions({
    config: { ...buildDefaultWorkerConfig(), enableSessionResume: true },
  }));
  assertEquals(on.config.enableSessionResume, true);
});

Deno.test("createProductionRunCoreDeps - run finish and kill-after reach the loop's config (Issue #4242)", async () => {
  // The run timeline logs these two values, so the operator's `.config.json`
  // has to arrive in RunCoreConfig with the same numbers, not the defaults.
  const { config } = await createProductionRunCoreDeps(createTestOptions({
    config: {
      ...buildDefaultWorkerConfig(),
      runFinishSeconds: 9000,
      claudeKillAfter: 45,
    },
  }));
  assertEquals(config.runFinishSeconds, 9000);
  assertEquals(config.claudeKillAfterSeconds, 45);
});

Deno.test("createProductionRunCoreDeps - run finish falls back to 2 h when the config omits it (Issue #4242)", async () => {
  const omitted: Partial<WorkerConfig> = { ...buildDefaultWorkerConfig() };
  delete omitted.runFinishSeconds;
  const { config } = await createProductionRunCoreDeps(createTestOptions({
    config: omitted as WorkerConfig,
  }));
  assertEquals(config.runFinishSeconds, 7200);
});

Deno.test("createProductionRunCoreDeps - deps.env is the injected environment reader (Issue #4242)", async () => {
  const injected = (name: string): string | undefined =>
    name === "X" ? "injected-value" : undefined;
  const { deps } = await createProductionRunCoreDeps(createTestOptions({
    env: injected,
  }));
  assert(deps.env === injected);
  assertEquals(deps.env?.("X"), "injected-value");
});

Deno.test("createProductionRunCoreDeps - PID check returns canProceed true", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  const result = await deps.checkPidFile();
  assertEquals(result.canProceed, true);
});

Deno.test("createProductionRunCoreDeps - now returns current timestamp", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  const before = Date.now();
  const now = deps.now();
  const after = Date.now();

  assertEquals(now >= before, true);
  assertEquals(now <= after, true);
});

// Assert settlement at the public sleep boundary; timer requests are incidental.
for (const delay of [50, undefined]) {
  Deno.test(`createProductionRunCoreDeps - sleep resolves at ${delay ?? "the default 30000"}ms`, async () => {
    const { deps, cleanup } = await createProductionRunCoreDeps(
      createTestOptions(),
    );
    try {
      await withSleepClock(async (clock) => {
        let settled = false;
        const sleeping = deps.sleep(delay).then(() => {
          settled = true;
        });
        await clock.advance((delay ?? 30000) - 1);
        assertEquals(settled, false);
        await clock.advance(1);
        assertEquals(settled, true);
        await sleeping;
      });
    } finally {
      cleanup();
    }
  });
}

Deno.test("createProductionRunCoreDeps - already-aborted sleep resolves without time advancing (Issue #5544)", async () => {
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions(),
  );
  try {
    await withSleepClock(async (clock) => {
      let settled = false;
      void deps.sleep(300_000, AbortSignal.abort()).then(() => {
        settled = true;
      });
      await clock.advance(0);
      assertEquals(settled, true);
    });
  } finally {
    cleanup();
  }
});

Deno.test("createProductionRunCoreDeps - cancellation resolves an admitted sleep while an unaborted control waits (Issue #5544)", async () => {
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions(),
  );
  try {
    await withSleepClock(async (clock) => {
      const controller = new AbortController();
      let cancelledSettled = false;
      let controlSettled = false;
      void deps.sleep(100, controller.signal).then(() => {
        cancelledSettled = true;
      });
      void deps.sleep(100).then(() => {
        controlSettled = true;
      });
      await clock.advance(1);
      assertEquals(cancelledSettled, false);
      assertEquals(controlSettled, false);
      controller.abort();
      await clock.advance(0);
      assertEquals(cancelledSettled, true);
      assertEquals(controlSettled, false);
      await clock.advance(98);
      assertEquals(controlSettled, false);
      await clock.advance(1);
      assertEquals(controlSettled, true);
    });
  } finally {
    cleanup();
  }
});

Deno.test("createProductionRunCoreDeps - loadAndValidateConfig returns ok", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  const result = await deps.loadAndValidateConfig();
  // Will return ok with default config since test config path won't exist
  assertEquals(typeof result.ok, "boolean");
});

Deno.test("createProductionRunCoreDeps - gitResetToOrigin returns ok", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  const result = await deps.gitResetToOrigin();
  assertEquals(result.ok, true);
});

Deno.test("createProductionRunCoreDeps - status methods resolve without error", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  await deps.setStatusIdle();
  await deps.setStatusWorking("test");
  await deps.setStatusSuccess();
  await deps.setStatusFailure();
  deps.resetWindowTitle();
});

Deno.test("createProductionRunCoreDeps - checkDependencies returns ok", async () => {
  const options = createTestOptions();
  const { deps } = await createProductionRunCoreDeps(options);

  const result = await deps.checkDependencies();
  assertEquals(result.ok, true);
});

// ---------------------------------------------------------------------------
// ProductionDepsOptions — type tests
// ---------------------------------------------------------------------------

Deno.test("createProductionRunCoreDeps - accepts custom logger", async () => {
  const logs: string[] = [];
  const options = createTestOptions({
    logger: {
      info: (msg: string) => {
        logs.push(msg);
      },
      error: (_msg: string) => {},
      debug: (_msg: string) => {},
      warn: (_msg: string) => {},
      security: (_event: string, _details: string) => {},
      skipReason: (_code: string, _details: string) => {},
      timing: (_op: string, _dur: number) => {},
      scanSummary: () => {},
      workerSummary: (_processed: number, _dur: number) => {},
    },
  });

  const { deps } = await createProductionRunCoreDeps(options);
  assertEquals(
    logs.some((msg) => msg.startsWith("[quota] provider fallback pinned")),
    true,
  );
  const before = logs.length;
  deps.log("test message");
  assertEquals(logs.length, before + 1);
  assertEquals(logs[before], "test message");
});

// ---------------------------------------------------------------------------
// checkClaudeHealth — the failure reason reaches the loop (Issue #3180)
// ---------------------------------------------------------------------------

Deno.test("checkClaudeHealth - an unhealthy probe carries its message to the loop (Issue #3180)", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "health_reason_test_" });
  try {
    const options = createTestOptions({
      workDir: tmpDir,
      agentHealthCheck: () =>
        Promise.resolve({
          healthy: false,
          exitCode: 1,
          message: "Health check error: Read-only file system (os error 30)",
        }),
    });
    const { deps } = await createProductionRunCoreDeps(options);

    const health = await deps.checkClaudeHealth();

    assertEquals(health, {
      ok: true,
      value: {
        healthy: false,
        exitCode: 1,
        message: "Health check error: Read-only file system (os error 30)",
      },
    });
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

function healthCachePresent(dir: string, checkType: string): boolean {
  try {
    Deno.statSync(healthCacheFilePath(dir, checkType));
    return true;
  } catch {
    return false;
  }
}

Deno.test("recheckAgentAuth - an auth failure clears the active provider cache (Issue #4267)", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "health_cache_codex_" });
  setRunProviderOverride("codex");
  let probes = 0;
  const probedIds: Array<string | undefined> = [];
  try {
    const options = createTestOptions({
      workDir: tmpDir,
      agentHealthCheck: (_timeout, _logger, provider) => {
        probes++;
        probedIds.push(
          provider === undefined
            ? undefined
            : typeof provider === "string"
            ? provider
            : provider.id,
        );
        if (probes === 1) {
          return Promise.resolve({
            healthy: true,
            exitCode: 0,
            message: "ok",
          });
        }
        return Promise.resolve({
          healthy: false,
          exitCode: 2,
          message: "codex requires login",
        });
      },
    });
    const { deps } = await createProductionRunCoreDeps(options);

    const first = await deps.checkClaudeHealth();
    assertEquals(first.ok, true);
    if (first.ok) assertEquals(first.value.healthy, true);
    assertEquals(healthCachePresent(tmpDir, "codex"), true);
    assertEquals(probes, 1);

    const recheck = await deps.recheckAgentAuth!();
    assertEquals(recheck.authFailed, true);
    assertEquals(probedIds[1], "codex");
    assertEquals(
      healthCachePresent(tmpDir, "codex"),
      false,
      "clearing the claude key leaves the codex entry that the next cycle trusts",
    );

    const beforeNextGate = probes;
    const second = await deps.checkClaudeHealth();
    assertEquals(
      probes,
      beforeNextGate + 1,
      "the next health gate must probe again",
    );
    assertEquals(second.ok, true);
    if (second.ok) assertEquals(second.value.healthy, false);
  } finally {
    setRunProviderOverride(undefined);
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// isRateLimitActive — integration tests (Issue #1181)
// ---------------------------------------------------------------------------

Deno.test("isRateLimitActive - returns true when rate limit signal is active", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "rate_limit_test_" });
  try {
    const result = await writeRateLimitSignal(tmpDir, 300);
    assertEquals(result.ok, true);

    const options = createTestOptions({ workDir: tmpDir });
    const { deps } = await createProductionRunCoreDeps(options);

    const active = await deps.isRateLimitActive();
    assertEquals(active, true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("isRateLimitActive - returns false when signal has expired", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "rate_limit_test_" });
  try {
    // Write a signal that expired in the past
    const expiredData = {
      timestamp: Math.floor(Date.now() / 1000) - 600,
      waitSeconds: 60,
    };
    await Deno.writeTextFile(
      rateLimitSignalPath(tmpDir),
      JSON.stringify(expiredData),
    );

    const options = createTestOptions({ workDir: tmpDir });
    const { deps } = await createProductionRunCoreDeps(options);

    const active = await deps.isRateLimitActive();
    assertEquals(active, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("isRateLimitActive - returns false when no signal file exists", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "rate_limit_test_" });
  try {
    const options = createTestOptions({ workDir: tmpDir });
    const { deps } = await createProductionRunCoreDeps(options);

    const active = await deps.isRateLimitActive();
    assertEquals(active, false);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// updateOpenPrBranches — wiring tests (Issue #1280)
// ---------------------------------------------------------------------------

Deno.test("updateOpenPrBranches - calls scanPrBranchUpdates with empty repos and returns ok", async () => {
  // With no repos configured, the wired-up scanPrBranchUpdates returns early
  // with 0 actions. The stub would also return ok, but this test validates
  // the real scan logic is invoked by checking the log output.
  const logs: string[] = [];
  const emptyConfig = buildDefaultWorkerConfig({ repos: [] });
  const options = createTestOptions({
    config: emptyConfig,
    logger: {
      info: (msg: string) => {
        logs.push(msg);
      },
      error: () => {},
      debug: () => {},
      warn: () => {},
      security: () => {},
      skipReason: () => {},
      timing: () => {},
      scanSummary: () => {},
      workerSummary: () => {},
    },
  });

  const { deps, cleanup } = await createProductionRunCoreDeps(options);
  try {
    const result = await deps.updateOpenPrBranches();
    assertEquals(result.ok, true);

    // The real scanPrBranchUpdates logs "No repositories configured" when repos
    // is empty, which the old stub never did. This confirms the wiring works.
    const hasNoReposLog = logs.some(
      (msg) => msg.includes("No repositories configured"),
    );
    assertEquals(
      hasNoReposLog,
      true,
      `Expected log about no repositories from scanPrBranchUpdates, got: ${
        JSON.stringify(logs)
      }`,
    );
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Label-dispatch handlers — behaviour through findAndProcessByLabel (Issue #2565)
// ---------------------------------------------------------------------------

// The four label-dispatch handlers (refinement, grill-me, planning, question)
// share the now-typed `findAndProcessByLabel` helper. With an empty repos
// config, `findIssuesByLabel` short-circuits to found:false without any
// network call, so each handler returns { ok: true, value: { processed:
// false } }. This exercises the real helper path and confirms the generic
// typing change preserves behaviour.
Deno.test("findAndProcess label handlers - return processed false with no repos", async () => {
  const emptyConfig = buildDefaultWorkerConfig({ repos: [] });
  const options = createTestOptions({ config: emptyConfig });
  const { deps, cleanup } = await createProductionRunCoreDeps(options);
  try {
    for (
      const handler of [
        deps.findAndProcessRefinement,
        deps.findAndProcessGrillMe,
        deps.findAndProcessPlanning,
        deps.findAndProcessQuestion,
      ]
    ) {
      const result = await handler();
      assertEquals(result.ok, true);
      if (result.ok) {
        assertEquals(result.value.processed, false);
      }
    }
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Production logger file I/O — integration test (Issue #1179)
// ---------------------------------------------------------------------------

Deno.test("createProductionRunCoreDeps - default logger writes to worker log file", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "prod_logger_test_" });
  const logsDir = `${tmpDir}/logs`;
  await Deno.mkdir(logsDir, { recursive: true });

  try {
    // Create production deps WITHOUT a custom logger so the default
    // file-writing logger is used.
    //
    // Issue #967: the home root is handed in rather than exported. It names a
    // throwaway directory that appears in no real environment, so a factory
    // that read `Deno.env.get("HOME")` would write to the operator's own
    // `~/logs` and fail the assertion below.
    const options: ProductionDepsOptions = {
      repoDir: tmpDir,
      workDir: tmpDir,
      githubUser: "test-user",
      env: envFrom({ HOME: tmpDir }),
      // No logger override — exercises the production file-writing path
    };

    const { deps, cleanup } = await createProductionRunCoreDeps(options);
    try {
      deps.log("integration test message for issue 1179");

      // Read the worker log file and verify the message was written
      const workerLogPath = `${logsDir}/worker.log`;
      const logContents = await Deno.readTextFile(workerLogPath);
      assertEquals(
        logContents.includes("integration test message for issue 1179"),
        true,
        `Expected worker.log to contain the test message but got: ${logContents}`,
      );
    } finally {
      // Close the file handle to avoid Deno leak detection failures
      cleanup();
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Repo failure tracking — awaited file I/O (Issue #2793)
// ---------------------------------------------------------------------------
//
// The repo failure-tracker deps perform real read-modify-write file I/O. They
// must return a promise the loop can await, so overlapping writes cannot
// clobber each other (lost-update race) and a write failure is not silently
// swallowed by a floating promise. The failure file lives inside a
// per-account directory under TMPDIR (Issue #1242 — the fixed
// `${TMPDIR}/vibe-repo-failures-<pid>` was one path for every account on the
// host), so handing the factory a TMPDIR of our own lets us observe the
// persisted state directly.
//
// Issue #967: that root is a parameter, not an export. Each case names a
// throwaway directory that appears in no real environment, so a factory that
// read `Deno.env.get("TMPDIR")` would write to the host's own temporary
// directory and the read-back below would find nothing.

Deno.test("repo failure deps - recordRepoFailure returns an awaitable that persists the write", async () => {
  const tmpDir = await Deno.makeTempDir();
  const failureFile = repoFailureFilePath(tmpDir);
  try {
    const { deps } = await createProductionRunCoreDeps(
      createTestOptions({ env: envFrom({ TMPDIR: tmpDir }) }),
    );

    // The method must return an awaitable (Promise) — a floating promise that
    // returned `undefined` would defeat the `await` at the call site.
    const pending = deps.recordRepoFailure("org/repo", 42);
    assertEquals(pending instanceof Promise, true);
    await pending;

    const contents = await Deno.readTextFile(failureFile);
    assertEquals(contents.includes("org/repo|42"), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("repo failure deps - sequential awaited writes do not clobber (no lost update)", async () => {
  const tmpDir = await Deno.makeTempDir();
  const failureFile = repoFailureFilePath(tmpDir);
  try {
    const { deps } = await createProductionRunCoreDeps(
      createTestOptions({ env: envFrom({ TMPDIR: tmpDir }) }),
    );

    // Awaiting each write serialises the read-modify-write cycles, so every
    // distinct failing issue is retained rather than races overwriting peers.
    await deps.recordRepoFailure("org/repo", 1);
    await deps.recordRepoFailure("org/repo", 2);
    await deps.recordRepoFailure("org/repo", 3);

    const contents = await Deno.readTextFile(failureFile);
    const line = contents.split("\n").find((l) => l.startsWith("org/repo|"));
    assertExists(line);
    const recorded = new Set(
      (line.split("|")[1] ?? "").split(",").map((n) => n.trim()),
    );
    assertEquals(recorded.has("1"), true);
    assertEquals(recorded.has("2"), true);
    assertEquals(recorded.has("3"), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("repo failure deps - recordRepoSuccess and resetRepoFailures clear persisted state", async () => {
  const tmpDir = await Deno.makeTempDir();
  const failureFile = repoFailureFilePath(tmpDir);
  try {
    const { deps } = await createProductionRunCoreDeps(
      createTestOptions({ env: envFrom({ TMPDIR: tmpDir }) }),
    );

    await deps.recordRepoFailure("org/one", 1);
    await deps.recordRepoFailure("org/two", 2);

    // recordRepoSuccess clears only the named repo.
    assertEquals((deps.recordRepoSuccess("org/one")) instanceof Promise, true);
    await deps.recordRepoSuccess("org/one");
    let contents = await Deno.readTextFile(failureFile);
    assertEquals(contents.includes("org/one"), false);
    assertEquals(contents.includes("org/two"), true);

    // resetRepoFailures clears everything.
    assertEquals((deps.resetRepoFailures()) instanceof Promise, true);
    await deps.resetRepoFailures();
    contents = await Deno.readTextFile(failureFile);
    assertEquals(contents.trim(), "");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("production coding dispatch defers actual heartbeat publication through its final landed decision (Issue #3977)", async () => {
  for (const dirty of [false, true]) {
    const root = await Deno.makeTempDir();
    const repo = "org/repo";
    const title = "Fix login bug";
    const body = "Fix the handler in src/auth.ts";
    const branch = "issue-42-exact-implementation";
    const head = "a".repeat(40);
    const config = {
      ...buildDefaultWorkerConfig(),
      workDir: `${root}/work`,
      allowedAuthors: ["test-user"],
      infraRetryBackoffMs: 0,
    };
    let merged = false;
    let clears = 0;
    let executions = 0;
    let charges = 0;
    const worker = createMockDeps({
      git: {
        setupRepo: () => Promise.resolve({ ok: true, value: root }),
        createBranchName: () => branch,
        createFeatureBranchFromBase: () =>
          Promise.resolve({ ok: true, value: branch }),
        runGitCommand: (args: string[]) =>
          Promise.resolve({
            ok: true,
            value: {
              code: 0,
              stdout: args[0] === "rev-parse"
                ? head
                : args[0] === "status" && dirty
                ? "?? remaining.ts"
                : "",
              stderr: "",
            },
          }),
      },
      claude: {
        runClaudeWithRetry: () => {
          executions++;
          merged = true;
          return Promise.resolve({
            ok: true,
            value: {
              exitCode: 1,
              output: "Implementation failed: behaviour incomplete",
              timedOut: false,
            },
          });
        },
      },
      github: {
        runGhCommand: (args: string[]) =>
          Promise.resolve(
            args[0] === "issue"
              ? JSON.stringify({
                number: 42,
                title,
                body,
                author: { login: "test-user" },
                labels: [{ name: "work-on" }],
                comments: [],
                state: "OPEN",
              })
              : args[0] === "pr" && args[1] === "list"
              ? JSON.stringify(
                merged
                  ? [{
                    number: 99,
                    title: "Fix login bug (#42)",
                    state: "MERGED",
                    mergedAt: "2026-10-18T01:44:24Z",
                    url: `https://github.com/${repo}/pull/99`,
                    headRefName: branch,
                    headRefOid: head,
                    headRepository: { name: "repo" },
                    headRepositoryOwner: { login: "org" },
                    baseRefName: "main",
                    mergeCommit: { oid: "b".repeat(40) },
                    body:
                      "Closes #42\n\nThe exact implementation is delivered.",
                  }]
                  : [],
              )
              : "behind",
          ),
        handleIssueFailure: () => {
          charges++;
          return Promise.resolve({
            ok: true,
            value: {
              markedAsFailed: false,
              markedAsFailedOnce: true,
              failureCategory: "unknown",
              isInfrastructure: false,
            },
          });
        },
      },
      crashHandling: {
        clearHeartbeat: () => {
          clears++;
          return Promise.resolve({ ok: true, value: undefined });
        },
      },
    });
    const crashPorts = { ...worker.crashHandling };
    const snapshot = await captureContentSnapshot(
      resolveContentApprovalStateDir(config.workDir),
      repo,
      42,
      title,
      body,
      "test-user",
      Math.floor(Date.now() / 1000),
    );
    assertEquals(snapshot.ok, true);
    const production = await createProductionRunCoreDeps(
      createTestOptions({
        repoDir: root,
        workDir: config.workDir,
        config,
        workerDeps: worker,
        env: envFrom({ HOME: root }),
      }),
    );
    Object.assign(worker.crashHandling, crashPorts);
    try {
      const observation = await Promise.allSettled([
        production.deps.processIssue({
          repo,
          issueNumber: 42,
          issueTitle: title,
          milestoneTitle: "",
        }),
      ]);
      assertEquals(
        observation[0]!.status,
        "fulfilled",
        "valid terminal outcomes do not throw",
      );
      assert(observation[0]!.status === "fulfilled");
      const result = observation[0]!.value;
      assertEquals(result.ok, true);
      if (!result.ok) throw result.error;
      // A non-zero exit that committed nothing is a crashed run, retried once
      // in-process on a fresh session (Issue #4116). Change detection reads
      // tracked changes and commits, so an untracked file does not count.
      assertEquals(executions, 2);
      assertEquals(result.value.success, false);
      assertEquals(result.value.skipped, !dirty);
      assertEquals(result.value.outcome?.kind === "claim_stale", !dirty);
      // A crashed run is an infrastructure failure: released for a retry,
      // never charged to the issue's failure ladder (Issue #4116).
      assertEquals(charges, 0);
      assertEquals(
        clears,
        0,
        "the production caller publishes no provisional failure or duplicate landed tally",
      );
      assertEquals(isHeartbeatRunning(repo, 42), false);
    } finally {
      production.cleanup();
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("production final release checks workflow scope against the durable published tally (Issue #3977)", () =>
  withWriteRepoAllowlistContext(createWriteRepoAllowlistContext(), async () => {
    seedWriteRepoAllowlist("org/repo");
    for (
      const variant of [
        "token",
        "failed-marker",
        "quality",
        "no-outcome",
        "stale",
      ]
    ) {
      const root = await Deno.makeTempDir();
      const repo = "org/repo";
      const token: RunOutcome = {
        kind: "no_pr",
        category: "token_scope",
        phase: "completion",
        elapsedSeconds: 10,
        message: "Cannot push: the token lacks the workflow scope",
      };
      const oldAttempt = {
        epoch: 100,
        host: "old-host",
        text: describeAttemptOutcome(token),
      };
      const tally = appendAttempt(appendAttempt(null, oldAttempt), {
        ...oldAttempt,
        epoch: 200,
      });
      let durableBody = renderHeartbeatBody({
        machineId: "old-install",
        epoch: 0,
        released: true,
        outcome: token,
        attempts: tally,
      });
      const operations: string[] = [];
      const logs: string[] = [];
      let parked = 0;
      _setGhSpawnRunner((args) => {
        let stdout = "";
        if (args[0] === "api" && args.includes("PATCH")) {
          operations.push("marker-write");
          if (variant === "failed-marker") {
            return Promise.resolve({
              code: 1,
              success: false,
              stdout: "",
              stderr: "simulated marker write failure",
            });
          }
          if (args[1]?.endsWith("/1")) {
            durableBody = args.find((arg) => arg.startsWith("body="))!.slice(5);
          }
          stdout = "1";
        } else if (
          args[0] === "api" && args[1]?.split("?")[0]?.endsWith("/comments")
        ) {
          stdout = JSON.stringify([{
            id: 1,
            body: durableBody,
            author: "test-user",
          }]);
        } else if (args[0] === "issue" && args[1] === "view") {
          operations.push("tally-read");
          stdout = JSON.stringify({
            title: "Fix the handler",
            body: "Existing work",
            labels: [],
            author: { login: "test-user" },
            comments: [{ body: durableBody, author: { login: "test-user" } }],
          });
        } else if (
          args[0] === "issue" && args[1] === "comment" &&
          args.some((arg) => arg.includes(TOKEN_SCOPE_PARKED_MARKER))
        ) {
          operations.push("park");
          parked++;
        }
        return Promise.resolve({ code: 0, success: true, stdout, stderr: "" });
      });
      const production = await createProductionRunCoreDeps(createTestOptions({
        workDir: root,
        repoDir: root,
        config: {
          ...buildDefaultWorkerConfig(),
          workDir: root,
          repos: [repo],
          allowedAuthors: ["test-user"],
        },
        env: envFrom({ HOME: root }),
        logger: createLogger({
          write: (line) => {
            logs.push(line);
          },
        }),
      }));
      try {
        await seedMarkerState(root, repo, 42, {
          commentId: 2,
          lastRefresh: 300,
        });
        const outcome: RunOutcome | undefined = variant === "no-outcome"
          ? undefined
          : variant === "stale"
          ? {
            kind: "claim_stale",
            phase: "completion",
            reason: "work_already_merged",
            detail: "Already landed",
          }
          : variant === "quality"
          ? { ...token, category: "quality_check" }
          : token;
        await production.deps.releaseClaim!(repo, 42, outcome);
        assertEquals(parked, variant === "token" ? 1 : 0, variant);
        const checks = logs.filter((line) =>
          line.includes("Workflow-scope refusal recorded")
        );
        assertEquals(
          checks.length,
          variant === "token" || variant === "failed-marker" ? 1 : 0,
          variant,
        );
        if (variant === "token") {
          assertEquals(
            operations.indexOf("marker-write") <
              operations.indexOf("tally-read"),
            true,
          );
          assertEquals(
            operations.indexOf("tally-read") < operations.indexOf("park"),
            true,
          );
        }
      } finally {
        production.cleanup();
        _resetGhSpawnRunner();
        await Deno.remove(root, { recursive: true });
      }
    }
  }));

Deno.test("production forwards genuine failures and only exact landed skip outcomes (Issue #3977)", async () => {
  const failure: RunOutcome = {
    kind: "no_pr",
    category: "quality_check",
    phase: "completion",
    elapsedSeconds: 1,
    message: "quality.sh: 2 tests failed",
  };
  const landed: RunOutcome = {
    kind: "claim_stale",
    phase: "completion",
    reason: "work_already_merged",
    detail: "Exact work landed",
  };
  const controls: Array<
    { skipped: boolean; outcome?: RunOutcome; expected?: RunOutcome }
  > = [
    { skipped: false, outcome: failure, expected: failure },
    { skipped: true, outcome: landed, expected: landed },
    { skipped: true },
    { skipped: true, outcome: { ...landed, reason: "issue_closed" } },
    {
      skipped: true,
      outcome: {
        kind: "pr_deferred",
        phase: "completion",
        branch: "issue-42-work",
        base: "main",
        reason: "work_already_merged",
      },
    },
  ];
  for (const row of controls) {
    const root = await Deno.makeTempDir();
    const repo = "org/repo", title = "Fix login bug", body = "Fix src/auth.ts";
    const config = {
      ...buildDefaultWorkerConfig(),
      workDir: root,
      allowedAuthors: ["test-user"],
    };
    const snapshot = await captureContentSnapshot(
      resolveContentApprovalStateDir(root),
      repo,
      42,
      title,
      body,
      "test-user",
      Math.floor(Date.now() / 1000),
    );
    assertEquals(snapshot.ok, true);
    const worker = createMockDeps({
      github: {
        runGhCommand: () =>
          Promise.resolve(
            JSON.stringify({
              title,
              body,
              author: { login: "test-user" },
              labels: [{ name: "work-on" }],
              comments: [],
              state: "OPEN",
            }),
          ),
      },
    });
    const production = await createProductionRunCoreDeps(createTestOptions({
      repoDir: root,
      workDir: root,
      config,
      workerDeps: worker,
      env: envFrom({ HOME: root }),
      workOnIssue: () =>
        Promise.resolve({
          success: false,
          category: "quality_check" as const,
          expectedSkip: row.skipped,
          phase: "completion",
          reason: "quality.sh: 2 tests failed",
          timings: {},
          outcome: row.outcome,
        }),
    }));
    try {
      const observation = await Promise.allSettled([
        production.deps.processIssue({
          repo,
          issueNumber: 42,
          issueTitle: title,
          milestoneTitle: "",
        }),
      ]);
      assertEquals(
        observation[0]!.status,
        "fulfilled",
        "valid terminal outcomes do not throw",
      );
      assert(observation[0]!.status === "fulfilled");
      const result = observation[0]!.value;
      assertEquals(result.ok, true);
      assert(result.ok);
      assertEquals(result.value.skipped, row.skipped);
      assertEquals(result.value.outcome, row.expected);
    } finally {
      production.cleanup();
      await Deno.remove(root, { recursive: true });
    }
  }
});

/**
 * Run `printenv` as a milestone gate would, in `cwd`, with the credential
 * source the production wiring registered. Returns the names it saw plus the
 * refusal message when the source failed.
 */
async function gateSees(
  cwd: string,
): Promise<{ stdout: string; error?: string }> {
  const result = await runRepositoryCommand(
    "printenv",
    [],
    { cwd, timeoutMs: 10_000 },
    { drop: (cmd) => Promise.resolve([...cmd]) },
  );
  if (!result.ok) return { stdout: "", error: result.error.message };
  return { stdout: result.value.stdout };
}

Deno.test("createProductionRunCoreDeps - gates get the credentials their own repository declared (Issue #4659)", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "vibe_4659_work_" });
  const outside = await Deno.makeTempDir({ prefix: "vibe_4659_outside_" });
  try {
    for (const dir of ["alpha/sub", "beta", "gamma", "dupe", "failing"]) {
      await Deno.mkdir(`${workDir}/${dir}`, { recursive: true });
    }
    await Deno.mkdir(`${outside}/alpha`);
    const mint = (value: string) => ({
      qualityCredentials: { mint: `printf 'MINTED_4659=${value}\n'` },
    });
    const config = buildDefaultWorkerConfig();
    config.repoConfig = {
      "org/alpha": mint("alpha"),
      "org/beta": mint("beta"),
      "org/dupe": mint("one"),
      "other/dupe": mint("two"),
      "org/failing": { qualityCredentials: { mint: "exit 3" } },
    };
    const { cleanup } = await createProductionRunCoreDeps(
      createTestOptions({ workDir: `${workDir}/`, config }),
    );
    try {
      // A project nested in the clone takes its repository's credential.
      const nested = await gateSees(`${workDir}/alpha/sub`);
      assert(nested.stdout.includes("MINTED_4659=alpha\n"), nested.stdout);
      // Each repository gets its own, not another's.
      const beta = await gateSees(`${workDir}/beta`);
      assert(beta.stdout.includes("MINTED_4659=beta\n"), beta.stdout);
      assert(!beta.stdout.includes("MINTED_4659=alpha"));
      // A directory outside the work directory declared nothing.
      const elsewhere = await gateSees(`${outside}/alpha`);
      assertEquals(elsewhere.error, undefined);
      assert(!elsewhere.stdout.includes("MINTED_4659"), elsewhere.stdout);
      // A repository no config names declares nothing.
      const unknown = await gateSees(`${workDir}/gamma`);
      assertEquals(unknown.error, undefined);
      assert(!unknown.stdout.includes("MINTED_4659"), unknown.stdout);
      // Two repositories sharing a name cannot be told apart: neither is used.
      const dupe = await gateSees(`${workDir}/dupe`);
      assertEquals(dupe.error, undefined);
      assert(!dupe.stdout.includes("MINTED_4659"), dupe.stdout);
      // A mint that fails stops the command rather than running it without.
      const failing = await gateSees(`${workDir}/failing`);
      assert(
        failing.error?.includes("Minting credentials for org/failing failed"),
        String(failing.error),
      );
      assertEquals(failing.stdout, "");
    } finally {
      cleanup();
    }
  } finally {
    setGateCredentialSource(undefined);
    await Deno.remove(workDir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("review 4896: production custom PR agent receives the actual PR base or unknown sentinel", async () => {
  const mapping = {
    label: "custom-pr",
    promptPath: "/tmp/custom-pr.md",
    targetPhase: "pr" as const,
  };
  const seen: Array<string | undefined> = [];
  const worker = createMockDeps({
    claude: {
      runClaudeWithRetry: (options) => {
        seen.push(options.ciCargoCompareRef);
        return Promise.resolve({
          ok: true,
          value: { exitCode: 0, output: "done", timedOut: false },
        });
      },
    },
  });
  const { deps, cleanup } = await createProductionRunCoreDeps(
    createTestOptions({
      config: buildDefaultWorkerConfig({
        repos: ["org/repo"],
        customLabelPrompts: [mapping],
      }),
      workerDeps: worker,
      dispatchCustomLabelPrPromptsFn: async (dispatchDeps) => {
        for (const baseRefName of ["release/2", undefined]) {
          const candidate = {
            repo: "org/repo",
            prNumber: 42,
            headRefName: "fix",
            baseRefName,
            title: "Fix",
            url: "https://github.com/org/repo/pull/42",
            isDraft: false,
            author: "contributor",
            updatedAt: "2026-01-01T00:00:00Z",
            mapping,
          };
          await dispatchDeps.runAgent(candidate, {
            prompt: "fix",
            systemPrompt: "test",
          });
        }
        return { processed: true };
      },
    }),
  );
  try {
    await deps.findAndProcessCustomLabelPrPrompts?.();
    assertEquals(seen, ["origin/release/2", ""]);
  } finally {
    cleanup();
  }
});

for (const serviced of [true, false]) {
  Deno.test(`run-core PR feedback reports processed=${serviced} when the processor says so (Issue #6205)`, async () => {
    const { deps, cleanup } = await createProductionRunCoreDeps(
      createTestOptions({
        config: buildDefaultWorkerConfig({ repos: ["org/repo"] }),
        findPrCommentsToFix: () =>
          Promise.resolve({
            ok: true,
            value: {
              repo: "org/repo",
              prNumber: 42,
              branchName: "issue-42-fix",
              commentType: "pr_review" as const,
              commentId: "1",
              encodedBody: btoa("Please fix the issue"),
            },
          }),
        setupRepoFn: () =>
          Promise.resolve({ success: true, message: "/tmp/test-repo" }),
        runGitCommandFn: () =>
          Promise.resolve({
            ok: true,
            value: { code: 0, stdout: "", stderr: "" },
          }),
        // A deferral is a successful result that serviced nothing.
        processPrFeedbackFn: () =>
          Promise.resolve({
            ok: true,
            value: { processed: serviced, changesPushed: false, summary: "" },
          }),
      }),
    );
    try {
      assertEquals(await deps.findAndProcessPrFeedback(), {
        ok: true,
        value: { processed: serviced },
      });
    } finally {
      cleanup();
    }
  });
}
