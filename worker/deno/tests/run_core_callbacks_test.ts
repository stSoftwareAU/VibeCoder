/**
 * The scan loop's post-run callback dispatch (Issue #806, parent #796).
 *
 * Drives the real `runCoreLoop` through the injected deps and asserts what
 * the callback layer is handed: the outcome split, exactly-once per claim,
 * no callback for a skip, isolation between concurrent slots, and that a
 * callback fault never changes the run's own bookkeeping.
 *
 * A minimal RunCoreDeps mock is rebuilt locally, matching the convention in
 * the other run_core test files.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  createDefaultRunCoreConfig,
  type DiscoveredIssue,
  type RunCoreDeps,
  runCoreLoop,
} from "../lib/run_core.ts";
import { claimStaleOutcome, type RunOutcome } from "../lib/run_outcome.ts";
import type { TerminalIssueRun } from "../lib/run_callbacks.ts";

function createMockDeps(overrides?: Partial<RunCoreDeps>): RunCoreDeps {
  return {
    log: () => {},
    logError: () => {},
    logTiming: () => {},
    logWorkerSummary: () => {},
    checkPidFile: () => Promise.resolve({ canProceed: true, message: "OK" }),
    claimPidFile: () => Promise.resolve(),
    releasePidFile: () => Promise.resolve(),
    gitResetToOrigin: () => Promise.resolve({ ok: true, value: undefined }),
    setupLogging: () => Promise.resolve(),
    loadAndValidateConfig: () =>
      Promise.resolve({ ok: true, value: createDefaultRunCoreConfig() }),
    checkDependencies: () => Promise.resolve({ ok: true, value: undefined }),
    checkSoftwareUpdates: () => Promise.resolve(),
    checkDiskSpace: () => Promise.resolve({ ok: true, value: undefined }),
    rotateLogFiles: () => Promise.resolve(),
    cleanupStaleTempFiles: () => Promise.resolve(),
    recoverStuckIssues: () => Promise.resolve(),
    cleanupStaleBranches: () => Promise.resolve(),
    checkFeatureAvailability: () => Promise.resolve(),
    checkClaudeHealth: () =>
      Promise.resolve({ ok: true, value: { healthy: true } }),
    checkGhAuth: () => Promise.resolve({ ok: true, value: { valid: true } }),
    findAndProcessPrFeedback: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    findAndProcessSpellingFailure: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    findAndProcessCiFailure: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    updateOpenPrBranches: () => Promise.resolve({ ok: true, value: undefined }),
    nudgeStalledCi: () => Promise.resolve({ ok: true, value: undefined }),
    ensureAutoMerge: () => Promise.resolve({ ok: true, value: undefined }),
    cleanupMergedBranches: () =>
      Promise.resolve({ ok: true, value: undefined }),
    closeIssuesForMergedPrs: () =>
      Promise.resolve({ ok: true, value: undefined }),
    recoverAssignedWithClosedPr: () =>
      Promise.resolve({ ok: true, value: undefined }),
    syncMilestoneBranches: () =>
      Promise.resolve({ ok: true, value: undefined }),
    checkMilestoneCompletions: () =>
      Promise.resolve({ ok: true, value: undefined }),
    findAndProcessRefinement: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    findAndProcessGrillMe: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    findAndProcessQuestion: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    findAndProcessPlanning: () =>
      Promise.resolve({ ok: true, value: { processed: false } }),
    scanStaleWorkflowIssues: () =>
      Promise.resolve({ ok: true, value: undefined }),
    findNextIssue: () => Promise.resolve({ ok: true, value: null }),
    processIssue: () => Promise.resolve({ ok: true, value: { success: true } }),
    trackFailure: () => Promise.resolve(),
    resetFailures: () => Promise.resolve(),
    shouldExitOnFailures: () => Promise.resolve(false),
    recordIssueCooldown: () => Promise.resolve(),
    circuitBreakerReset: () => Promise.resolve(),
    circuitBreakerRecordZeroProgress: () => Promise.resolve(),
    circuitBreakerGetSleepInterval: () => Promise.resolve(30),
    isRateLimitActive: () => Promise.resolve(false),
    getRateLimitRemainingSeconds: () => Promise.resolve(0),
    getRateLimitReset: () =>
      Promise.resolve(Math.floor(Date.now() / 1000) + 3600),
    preflightGitHubRateLimit: () =>
      Promise.resolve({
        rateLimited: false,
        remainingSeconds: 0,
        message: "ok",
      }),
    resetRepoFailures: () => Promise.resolve(),
    recordRepoFailure: () => Promise.resolve(),
    recordRepoSuccess: () => Promise.resolve(),
    sendCrashNotification: () => Promise.resolve(),
    clearHeartbeat: () => Promise.resolve(),
    cleanupInProgressIssue: () => Promise.resolve(),
    setStatusIdle: () => Promise.resolve(),
    setStatusWorking: () => Promise.resolve(),
    setStatusSuccess: () => Promise.resolve(),
    setStatusFailure: () => Promise.resolve(),
    resetWindowTitle: () => {},
    addSignalListener: () => {},
    removeSignalListener: () => {},
    writeFaultToleranceSummary: () => Promise.resolve(),
    touchPidFile: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
    now: () => 0,
    ...overrides,
  };
}

function issue(repo: string, n: number): DiscoveredIssue {
  return { repo, issueNumber: n, issueTitle: `t${n}`, milestoneTitle: "" };
}

/** A queue of issues across distinct repos, honouring the exclusion set. */
function issueQueue(issues: DiscoveredIssue[]) {
  const pending = [...issues];
  return (options?: { excludeRepos?: ReadonlySet<string> }) => {
    const idx = pending.findIndex((i) => !options?.excludeRepos?.has(i.repo));
    if (idx < 0) return Promise.resolve({ ok: true as const, value: null });
    const [next] = pending.splice(idx, 1);
    return Promise.resolve({ ok: true as const, value: next! });
  };
}

/** Collects every terminal run the loop reports to the callback layer. */
function recorder() {
  const runs: TerminalIssueRun[] = [];
  return {
    runs,
    runIssueCallbacks: (run: TerminalIssueRun) => {
      runs.push(run);
      return Promise.resolve();
    },
  };
}

function key(run: TerminalIssueRun): string {
  return `${run.repo}#${run.issueNumber}:${run.result}`;
}

async function runCycle(
  deps: RunCoreDeps,
  maxConcurrentIssues = 1,
): Promise<void> {
  await runCoreLoop(
    { ...createDefaultRunCoreConfig(), maxConcurrentIssues },
    deps,
  );
}

/** A clock that advances on every sleep so one cycle terminates. */
function clock(config = createDefaultRunCoreConfig()) {
  let now = 0;
  return {
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    burnCycle: () => {
      now += config.runDurationSeconds * 400;
    },
  };
}

Deno.test("run_core callbacks - a successful run reports a success terminal run", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assertEquals(runs.map(key), ["o/a#1:success"]);
});

Deno.test("run_core callbacks - a failed run reports a failure terminal run", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: false } });
    },
  });

  await runCycle(deps);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
});

Deno.test("run_core callbacks - a skipped issue reports no terminal run", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: { success: false, skipped: true },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs, []);
});

Deno.test("run_core callbacks - a claim reports exactly one terminal run", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assertEquals(runs.length, 1);
});

Deno.test("run_core callbacks - an exception after the claim takes the failure path once", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      throw new Error("the run exploded after the claim");
    },
  });

  // The pool owns the slot-level catch, so the thrown run is released and
  // reported there rather than escaping the cycle.
  await runCycle(deps, 2);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
});

Deno.test("run_core callbacks - the terminal run carries the run's token telemetry", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: {
          success: true,
          telemetry: {
            inputTokens: 10,
            outputTokens: 4,
            estimatedCostUsd: 0.5,
          },
        },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.telemetry, {
    inputTokens: 10,
    outputTokens: 4,
    estimatedCostUsd: 0.5,
  });
});

Deno.test("run_core callbacks - the terminal run carries what the run's Graft collection did (Issue #2104)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: {
          success: true,
          graftContext: {
            status: "ok" as const,
            enabled: true,
            buildSeconds: 12.5,
            bundleChars: 4096,
            nodeCount: 820,
            callEdgeCount: 1204,
          },
        },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.graft, {
    status: "ok",
    enabled: true,
    buildSeconds: 12.5,
    bundleChars: 4096,
    nodeCount: 820,
    callEdgeCount: 1204,
  });
});

Deno.test("run_core callbacks - a run that reported no Graft collection carries none (Issue #2104)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assert(runs.length === 1, "one terminal run was reported");
  assert(!("graft" in runs[0]!), "graft is omitted, not invented");
});

Deno.test("run_core callbacks - the terminal run carries the mode the dispatch matched (Issue #2100)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: { success: true, mode: "idle-task" },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.mode, "idle-task");
});

Deno.test("run_core callbacks - a run whose dispatch named no mode reports none (Issue #2100)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assert(runs.length === 1, "one terminal run was reported");
  assert(!("mode" in runs[0]!), "mode is omitted, not emitted empty");
});

Deno.test("run_core callbacks - the terminal run bounds the wall clock of the claim", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  const run = runs[0]!;
  assert(
    run.finishedAtEpochMs > run.startedAtEpochMs,
    `expected the run to span time, got ${run.startedAtEpochMs}..${run.finishedAtEpochMs}`,
  );
});

Deno.test("run_core callbacks - a callback fault never changes the run's outcome", async () => {
  const time = clock();
  let successes = 0;
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks: () => Promise.reject(new Error("hook layer exploded")),
    recordRepoSuccess: () => {
      successes++;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  // The loop completes and the success is still recorded.
  await runCycle(deps);

  assertEquals(successes, 1);
});

Deno.test("run_core callbacks - concurrent slots report isolated terminal runs", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const results: Record<string, boolean> = { "o/a": true, "o/b": false };
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async (i) => {
      await new Promise((r) => setTimeout(r, 10));
      time.burnCycle();
      return { ok: true, value: { success: results[i.repo] ?? false } };
    },
  });

  await runCycle(deps, 2);

  assertEquals(
    new Set(runs.map(key)),
    new Set(["o/a#1:success", "o/b#2:failure"]),
  );
  assertEquals(runs.length, 2);
});

Deno.test("run_core callbacks - a deps wiring without the hook still runs the loop", async () => {
  const time = clock();
  let processed = 0;
  const deps = createMockDeps({
    ...time,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      processed++;
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assertEquals(processed, 1);
});

Deno.test("run_core callbacks - a throw after the run reported does not repeat the callbacks", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  let firstFailure = true;
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: false } });
    },
    // Thrown *after* runSlotIssue released and reported the failed run, so
    // the slot catch reaches the dispatch a second time for the same claim.
    sleep: (ms?: number) => {
      if (firstFailure) {
        firstFailure = false;
        throw new Error("settle sleep exploded after the release");
      }
      return time.sleep(ms);
    },
  });

  await runCycle(deps, 2);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
});

Deno.test("run_core callbacks - a serial-loop throw reports the failed run before it propagates", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      throw new Error("the serial run exploded after the claim");
    },
  });

  // One slot is the serial loop, which has no slot-level catch: its own
  // `catch` around processIssue is the only thing that reports the thrown
  // run before the throw unwinds to the cycle's fatal handler (Issue #796 —
  // a `main` sync merge deleted that catch twice, and no test held it).
  await runCycle(deps, 1);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
});

Deno.test("run_core callbacks - the exit-threshold branch reports the failed run before unwinding", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: false } });
    },
    // The failure threshold trips, so the serial loop returns before it
    // reaches the release that normally carries the dispatch.
    shouldExitOnFailures: () => Promise.resolve(true),
  });

  await runCycle(deps, 1);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
});

Deno.test("run_core callbacks - a throw before the run starts reports nothing", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    // Thrown inside runSlotIssue *before* processIssue is entered: the
    // claim never ran, so it is an unclaimed cycle, not a failed run.
    setStatusWorking: () => {
      throw new Error("status write exploded before the run started");
    },
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps, 2);

  assertEquals(runs, []);
});

Deno.test("run_core callbacks - an idle cycle fires the cycle heartbeat (Issue #1955)", async () => {
  const cycles: Array<{ endReason: string; claimsTaken: number }> = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    findNextIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: null });
    },
    runCycleCallback: (cycle) => {
      cycles.push({
        endReason: cycle.endReason,
        claimsTaken: cycle.claimsTaken,
      });
      return Promise.resolve();
    },
  });

  await runCycle(deps, 1);

  assert(cycles.length >= 1, `expected a cycle callback, got ${cycles.length}`);
  assertEquals(cycles[0]!.endReason, "no_eligible_work");
  assertEquals(cycles[0]!.claimsTaken, 0);
});

Deno.test("a host-wide provider usage pause is reported before waiting", async () => {
  const events: string[] = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    isRateLimitActive: () => Promise.resolve(true),
    getRateLimitBlockKind: () => Promise.resolve("usage"),
    getRateLimitRemainingSeconds: () => Promise.resolve(0),
    sleep: () => {
      events.push("sleep");
      time.burnCycle();
      return Promise.resolve();
    },
    runCycleCallback: (cycle) => {
      events.push(cycle.providerAvailability ?? "unknown");
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(events.slice(0, 2), ["unavailable", "sleep"]);
});

Deno.test("an exhausted provider with no healthy fallback is reported before retrying", async () => {
  const events: string[] = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    checkClaudeHealth: () =>
      Promise.resolve({ ok: true, value: { healthy: false, exitCode: 3 } }),
    sleep: () => {
      events.push("sleep");
      time.burnCycle();
      return Promise.resolve();
    },
    runCycleCallback: (cycle) => {
      events.push(cycle.providerAvailability ?? "unknown");
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(events.slice(0, 2), ["unavailable", "sleep"]);
});

Deno.test("a pinned provider can report recovery after its health check", async () => {
  const cycles: Array<string | undefined> = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    findNextIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: null });
    },
    runCycleCallback: (cycle) => {
      cycles.push(cycle.providerAvailability);
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(cycles[0], "available");
});

Deno.test("cycle callback reports an exhausted provider pool even during a GitHub pause", async () => {
  const cycles: Array<string | undefined> = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    isRateLimitActive: () => Promise.resolve(true),
    getRateLimitRemainingSeconds: () => Promise.resolve(0),
    providerAvailability: () => "unavailable",
    sleep: () => {
      time.burnCycle();
      return Promise.resolve();
    },
    runCycleCallback: (cycle) => {
      cycles.push(cycle.providerAvailability);
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(cycles[0], "unavailable");
});

Deno.test("a candidate does not claim recovery during a GitHub pause before its health check", async () => {
  const cycles: Array<string | undefined> = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    isRateLimitActive: () => Promise.resolve(true),
    getRateLimitRemainingSeconds: () => Promise.resolve(0),
    providerAvailability: () => "candidate:codex",
    sleep: () => {
      time.burnCycle();
      return Promise.resolve();
    },
    runCycleCallback: (cycle) => {
      cycles.push(cycle.providerAvailability);
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(cycles[0], undefined);
});

Deno.test("cycle callback reports a candidate available only after a health check", async () => {
  const cycles: Array<string | undefined> = [];
  const time = clock();
  const deps = createMockDeps({
    ...time,
    providerAvailability: () => "candidate:codex",
    findNextIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: null });
    },
    runCycleCallback: (cycle) => {
      cycles.push(cycle.providerAvailability);
      return Promise.resolve();
    },
  });
  await runCycle(deps, 1);
  assertEquals(cycles[0], "available");
});

Deno.test("run_core callbacks - the terminal run carries the run's CodeGraph figures (Issue #2162)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: {
          success: true,
          codegraph: {
            enabled: true,
            status: "ok" as const,
            indexSeconds: 22,
            nodeCount: 1_000,
            relationshipCount: 3_000,
            queries: 2,
          },
        },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.codegraph, {
    enabled: true,
    status: "ok",
    indexSeconds: 22,
    nodeCount: 1_000,
    relationshipCount: 3_000,
    queries: 2,
  });
});

Deno.test("run_core callbacks - a run that reported no CodeGraph step carries none (Issue #2162)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.codegraph, undefined);
});

Deno.test("run_core callbacks - the terminal run carries the run's RTK outcome (Issue #2386)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: {
          success: true,
          rtk: { enabled: true, status: "ok" as const, savedTokens: 12_840 },
        },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.rtk, {
    enabled: true,
    status: "ok",
    savedTokens: 12_840,
  });
  // Carrying it disturbs nothing beside it.
  assertEquals(runs[0]?.codegraph, undefined);
});

for (
  const [label, value, expected] of [
    ["carries", { success: true, provider: "deepseek" }, "deepseek"],
    ["omits an absent", { success: true }, undefined],
  ] as const
) {
  Deno.test(`run_core callbacks - the terminal run ${label} provider (Issue #5163)`, async () => {
    const { runs, runIssueCallbacks } = recorder();
    const time = clock();
    const deps = createMockDeps({
      ...time,
      runIssueCallbacks,
      findNextIssue: issueQueue([issue("o/a", 1)]),
      processIssue: () => {
        time.burnCycle();
        return Promise.resolve({ ok: true, value });
      },
    });

    await runCycle(deps);

    assertEquals(runs[0]?.provider, expected);
  });
}

Deno.test("run_core callbacks - the exit-threshold branch carries the run's provider (Issue #5163)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: { success: false, provider: "deepseek" },
      });
    },
    // The threshold trips, so the dispatch comes from the exit branch, not
    // from the release.
    shouldExitOnFailures: () => Promise.resolve(true),
  });

  await runCycle(deps, 1);

  assertEquals(runs.map(key), ["o/a#1:failure"]);
  assertEquals(runs[0]?.provider, "deepseek");
});

Deno.test("run_core callbacks - the terminal run carries the run's TokenEconomizer stats (Issue #4958)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({
        ok: true,
        value: {
          success: true,
          tokenEconomizer: {
            enabled: true,
            status: "stopped" as const,
            persistence: "unavailable" as const,
            factsInjected: 4_958,
          },
        },
      });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.tokenEconomizer, {
    enabled: true,
    status: "stopped",
    persistence: "unavailable",
    factsInjected: 4_958,
  });
});

Deno.test("run_core callbacks - a run that reported no RTK outcome carries none (Issue #2386)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps);

  assertEquals(runs[0]?.rtk, undefined);
});

Deno.test("run_core releases already-landed outcomes without failure or throughput credit in both dispatch modes (Issue #3977)", async () => {
  for (const slots of [1, 2]) {
    for (const target of ["main", "milestone/remaining-integration"]) {
      const { runs, runIssueCallbacks } = recorder();
      const time = clock();
      const released: Array<RunOutcome | undefined> = [];
      let failures = 0;
      let successes = 0;
      const landed = claimStaleOutcome({
        phase: "completion",
        branch: "issue-1-exact-work",
        stale: {
          reason: "work_already_merged",
          detail: "already landed",
          prNumber: 99,
          prUrl: "https://github.com/o/a/pull/99",
          baseBranch: target,
          defaultBranch: "main",
          mergeCommit: "b".repeat(40),
        },
      });
      const deps = createMockDeps({
        ...time,
        runIssueCallbacks,
        findNextIssue: issueQueue([issue("o/a", 1)]),
        processIssue: () => {
          time.burnCycle();
          return Promise.resolve({
            ok: true,
            value: { success: false, skipped: true, outcome: landed },
          });
        },
        releaseClaim: (_repo, _issue, outcome) => {
          released.push(outcome);
          return Promise.resolve();
        },
        trackFailure: () => {
          failures++;
          return Promise.resolve();
        },
        recordRepoSuccess: () => {
          successes++;
          return Promise.resolve();
        },
      });
      await runCycle(deps, slots);
      assertEquals(released, [landed]);
      assertEquals(
        released[0]?.kind === "claim_stale" ? released[0].baseBranch : null,
        target,
      );
      assertEquals(
        released[0]?.kind === "claim_stale" ? released[0].defaultBranch : null,
        "main",
      );
      assertEquals(
        released[0]?.kind === "claim_stale" ? released[0].mergeCommit : null,
        "b".repeat(40),
      );
      assertEquals(
        runs,
        [],
        "a landed skip earns neither success nor failure callback credit",
      );
      assertEquals(failures, 0);
      assertEquals(successes, 0);
    }
  }
});

Deno.test("run_core ordinary skips do not publish a landed outcome in either dispatch mode (Issue #3977)", async () => {
  const controls: Array<RunOutcome | undefined> = [
    undefined,
    {
      kind: "claim_stale",
      phase: "completion",
      reason: "issue_closed",
      detail: "Closed elsewhere",
    },
    {
      kind: "pr_deferred",
      phase: "completion",
      branch: "issue-1-work",
      base: "main",
      reason: "work_already_merged",
    },
  ];
  for (const slots of [1, 2]) {
    for (const outcome of controls) {
      const time = clock();
      const released: Array<RunOutcome | undefined> = [];
      const deps = createMockDeps({
        ...time,
        findNextIssue: issueQueue([issue("o/a", 1)]),
        processIssue: () => {
          time.burnCycle();
          return Promise.resolve({
            ok: true,
            value: { success: false, skipped: true, outcome },
          });
        },
        releaseClaim: (_repo, _issue, releasedOutcome) => {
          released.push(releasedOutcome);
          return Promise.resolve();
        },
      });
      await runCycle(deps, slots);
      assertEquals(released, [undefined]);
    }
  }
});

// ---------------------------------------------------------------------------
// A run that never reported is not a run that never invoked an agent
// (Issue #5296)
// ---------------------------------------------------------------------------

Deno.test("run_core callbacks - a serial-loop throw reports run_unreported, not agent_not_invoked (Issue #5296)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      throw new Error("the serial run exploded after the agent launched");
    },
  });

  await runCycle(deps, 1);

  assertEquals(runs.length, 1);
  assertEquals(runs[0]?.telemetryAbsentReason, "run_unreported");
  assert(!("telemetry" in runs[0]!));
});

Deno.test("run_core callbacks - a slot throw reports run_unreported, not agent_not_invoked (Issue #5296)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      throw new Error("the slot run exploded after the agent launched");
    },
  });

  await runCycle(deps, 2);

  assertEquals(runs.length, 1);
  assertEquals(runs[0]?.telemetryAbsentReason, "run_unreported");
  assert(!("telemetry" in runs[0]!));
});

Deno.test("run_core callbacks - a slot abandoned at the shutdown grace reports run_unreported (Issue #5296)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const handlers: Record<string, () => void> = {};
  let now = 0;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let hangResolve: (() => void) | undefined;
  const deps = createMockDeps({
    now: () => now,
    runIssueCallbacks,
    slotDrainGraceSeconds: 30,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    findNextIssue: issueQueue([issue("o/fast", 1), issue("o/hang", 2)]),
    processIssue: async (i) => {
      if (i.repo === "o/fast") {
        await new Promise((r) => setTimeout(r, 5));
        handlers["SIGTERM"]?.();
        clockTimer = setInterval(() => {
          now += 31_000;
        }, 20);
        return { ok: true, value: { success: true } };
      }
      await new Promise<void>((r) => {
        hangResolve = r;
      });
      return { ok: true, value: { success: true } };
    },
  });

  await runCycle(deps, 2);
  if (clockTimer !== undefined) clearInterval(clockTimer);

  const hung = runs.find((r) => r.repo === "o/hang");
  assert(hung, "the abandoned slot was not reported");
  assertEquals(hung.telemetryAbsentReason, "run_unreported");
  assert(!("telemetry" in hung));
  hangResolve?.();
  await new Promise((r) => setTimeout(r, 5));
});

Deno.test("run_core callbacks - an ordinary run that reported no usage still reports agent_not_invoked (Issue #5296)", async () => {
  const { runs, runIssueCallbacks } = recorder();
  const time = clock();
  const deps = createMockDeps({
    ...time,
    runIssueCallbacks,
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: () => {
      time.burnCycle();
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runCycle(deps, 1);

  assertEquals(runs.length, 1);
  assertEquals(runs[0]?.telemetryAbsentReason, "agent_not_invoked");
});
