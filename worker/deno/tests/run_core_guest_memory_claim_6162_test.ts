/**
 * No issue is claimed on a guest that is short of memory (Issue #6162).
 *
 * Drives the real `runCoreLoop`: the check runs before every claim in the
 * serial loop and the slot pool, waits for recovery, and ends the run when
 * memory stays low with nothing else running.
 *
 * A minimal RunCoreDeps mock is rebuilt locally, matching the convention in
 * the other run_core test files.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  createDefaultRunCoreConfig,
  type DiscoveredIssue,
  type RunCoreDeps,
  runCoreLoop,
} from "../lib/run_core.ts";
import { InFlightRepoRegistry } from "../lib/in_flight_repos.ts";
import { waitUntil } from "./support/rendezvous.ts";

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

type Status = { level: "ok" | "low" | "unknown"; detail: string };

/** The incident's figures. */
const LOW: Status = {
  level: "low",
  detail: "high (522 MiB of 7.9 GiB available)",
};
const OK: Status = { level: "ok", detail: "ok (7.5 GiB of 7.9 GiB available)" };
const HOLDERS = "largest processes: pid=42 rss=900 MiB deno test";
const END_LINE = "claiming no more issues and ending the run";

function issue(n: number): DiscoveredIssue {
  return {
    repo: `o/r${n}`,
    issueNumber: n,
    issueTitle: `t${n}`,
    milestoneTitle: "",
  };
}

/** Everything a case observes, over a clock that advances on every sleep. */
function harness(issueCount: number) {
  let now = 0;
  const pending = Array.from({ length: issueCount }, (_, i) => issue(i + 1));
  const seen = {
    claimed: [] as number[],
    logs: [] as string[],
    warnings: [] as string[],
    errors: [] as string[],
    endReasons: [] as string[],
    sleeps: [] as number[],
    handlers: {} as Record<string, () => void>,
  };
  const deps: Partial<RunCoreDeps> = {
    now: () => now,
    sleep: (ms?: number) => {
      seen.sleeps.push(ms ?? 30_000);
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    log: (m) => seen.logs.push(m),
    logWarn: (m) => seen.warnings.push(m),
    logError: (m) => seen.errors.push(m),
    addSignalListener: (signal, handler) => {
      seen.handlers[signal] = handler;
    },
    runCycleCallback: (cycle) => {
      seen.endReasons.push(cycle.endReason);
      return Promise.resolve();
    },
    findNextIssue: () =>
      Promise.resolve({ ok: true, value: pending.shift() ?? null }),
    processIssue: (next) => {
      seen.claimed.push(next.issueNumber);
      return Promise.resolve({ ok: true, value: { success: true } });
    },
    describeGuestMemoryHolders: () => Promise.resolve(HOLDERS),
  };
  return { seen, deps };
}

function run(deps: Partial<RunCoreDeps>, maxConcurrentIssues = 1) {
  return runCoreLoop(
    { ...createDefaultRunCoreConfig(), maxConcurrentIssues },
    createMockDeps(deps),
  );
}

const hostFaults = (reasons: string[]) =>
  reasons.filter((reason) => reason === "host_fault").length;

for (const slots of [1, 2]) {
  Deno.test(`guest memory low: ${slots} slot(s) claim nothing and end the run for a fresh container (Issue #6162)`, async () => {
    const { seen, deps } = harness(3);
    const result = await run({
      ...deps,
      inFlightRepos: new InFlightRepoRegistry(),
      checkGuestMemory: () => Promise.resolve(LOW),
    }, slots);

    assertEquals(seen.claimed, []);
    assertEquals(hostFaults(seen.endReasons), 1, seen.endReasons.join());
    assertStringIncludes(result.exitReason, "Guest memory");
    assertEquals(result.exitedOnFailures, false);
    assertEquals(result.plannedShutdown, true);
    assert(!seen.logs.some((l) => l.includes("Run duration complete")));
    const ending = seen.warnings.filter((l) => l.includes(END_LINE));
    assertEquals(ending.length, 1, seen.warnings.join("\n"));
    assertStringIncludes(ending[0]!, "[GUEST_MEMORY_LOW]");
    assert(seen.warnings.some((l) => l.includes(HOLDERS)));
  });
}

Deno.test("guest memory low after the first issue: the second is not claimed (Issue #6162)", async () => {
  const { seen, deps } = harness(2);
  await run({
    ...deps,
    checkGuestMemory: () =>
      Promise.resolve(seen.claimed.length === 0 ? OK : LOW),
  });
  assertEquals(seen.claimed, [1]);
  assertEquals(hostFaults(seen.endReasons), 1);
});

Deno.test("guest memory recovers during the wait: the issue is claimed (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  let checks = 0;
  await run({
    ...deps,
    checkGuestMemory: () => Promise.resolve(++checks <= 2 ? LOW : OK),
  });
  assertEquals(seen.claimed, [1]);
  assert(
    seen.logs.some((l) =>
      l.includes("[GUEST_MEMORY_LOW]") && l.includes("recovered")
    ),
    seen.logs.join("\n"),
  );
  assertEquals(hostFaults(seen.endReasons), 0);
});

for (
  const status of [OK, { level: "unknown", detail: "unknown" } as Status]
) {
  Deno.test(`guest memory ${status.level}: the issue is claimed without a wait (Issue #6162)`, async () => {
    const { seen, deps } = harness(1);
    let checks = 0;
    await run({
      ...deps,
      checkGuestMemory: () => {
        checks++;
        return Promise.resolve(status);
      },
    });
    assertEquals(seen.claimed, [1]);
    assert(checks > 0, "the check must run before a claim");
    assert(!seen.sleeps.includes(5_000));
  });
}

Deno.test("guest memory check that throws: reported, and the issue is still claimed (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  await run({
    ...deps,
    checkGuestMemory: () => Promise.reject(new Error("probe broke")),
  });
  assertEquals(seen.claimed, [1]);
  assert(
    seen.errors.some((l) => l.includes("probe broke")),
    seen.errors.join("\n"),
  );
});

Deno.test("guest memory wait interrupted by SIGTERM: no claim and no host fault (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  const sleep = deps.sleep!;
  await run({
    ...deps,
    sleep: (ms) => {
      if (ms === 5_000) seen.handlers["SIGTERM"]?.();
      return sleep(ms);
    },
    checkGuestMemory: () => Promise.resolve(LOW),
  });
  assertEquals(seen.claimed, []);
  assertEquals(hostFaults(seen.endReasons), 0, seen.endReasons.join());
  assertEquals(seen.sleeps.filter((ms) => ms === 5_000).length, 1);
});

Deno.test("guest memory low while a sibling runs: the slot waits and the pool is not drained (Issue #6162)", async () => {
  const { seen, deps } = harness(2);
  const sleep = deps.sleep!;
  let checks = 0, lowReads = 0;
  let firstRunning = false, firstDone = false, claimedWhileLow = false;
  await run({
    ...deps,
    inFlightRepos: new InFlightRepoRegistry(),
    // Yield a macrotask, so a waiting slot never starves its sibling.
    sleep: async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await sleep(ms);
    },
    // The first slot claims on a healthy guest; every later reading is taken
    // once that run holds its repository, and is low until it finishes.
    checkGuestMemory: async () => {
      if (++checks === 1) return OK;
      await waitUntil("the first run to start", () => firstRunning);
      if (firstDone) return OK;
      lowReads++;
      return LOW;
    },
    processIssue: async (next) => {
      if (next.issueNumber === 1) {
        seen.claimed.push(1);
        firstRunning = true;
        // Outlast a whole 60 s wait (13 readings) before finishing.
        await waitUntil("15 low readings", () => lowReads >= 15);
        firstDone = true;
      } else {
        claimedWhileLow = !firstDone;
        seen.claimed.push(next.issueNumber);
      }
      return { ok: true, value: { success: true } };
    },
  }, 2);

  assert(lowReads >= 15, `only ${lowReads} low readings`);
  assertEquals(seen.claimed, [1, 2]);
  assertEquals(claimedWhileLow, false);
  assert(!seen.warnings.some((l) => l.includes(END_LINE)));
  assertEquals(hostFaults(seen.endReasons), 0);
});
