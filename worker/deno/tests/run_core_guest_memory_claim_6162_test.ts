/**
 * No issue is claimed on a guest that is short of memory (Issue #6162).
 *
 * Drives the real `runCoreLoop`: the check runs before every claim in the
 * serial loop, the slot pool and the priority ladder's issue passes, waits for
 * recovery, and ends the run when memory stays low with nothing else running.
 *
 * A minimal RunCoreDeps mock is rebuilt locally, matching the convention in
 * the other run_core test files.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildPriorityDispatchTable,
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
const LOW_MARKER = "[GUEST_MEMORY_LOW]";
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
    /** True from the ladder's last pass to its first serial pass next cycle. */
    scanning: false,
    handlers: {} as Record<string, () => void>,
  };
  const deps: Partial<RunCoreDeps> = {
    now: () => now,
    sleep: (ms?: number) => {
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
    updateOpenPrBranches: () => {
      seen.scanning = false;
      return Promise.resolve({ ok: true, value: undefined });
    },
    scanStaleWorkflowIssues: () => {
      seen.scanning = true;
      return Promise.resolve({ ok: true, value: undefined });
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
      // Low from the scan on, so the scan's own check is what holds the claim.
      checkGuestMemory: () => Promise.resolve(seen.scanning ? LOW : OK),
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
      Promise.resolve(seen.scanning && seen.claimed.length > 0 ? LOW : OK),
  });
  assertEquals(seen.claimed, [1]);
  assertEquals(hostFaults(seen.endReasons), 1);
});

Deno.test("guest memory recovers during the wait: the issue is claimed (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  let checks = 0;
  await run({
    ...deps,
    checkGuestMemory: () =>
      Promise.resolve(seen.scanning && ++checks <= 2 ? LOW : OK),
  });
  assertEquals(seen.claimed, [1]);
  assert(
    seen.logs.some((l) => l.includes(LOW_MARKER) && l.includes("recovered")),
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
        if (seen.scanning) checks++;
        return Promise.resolve(status);
      },
    });
    assertEquals(seen.claimed, [1]);
    assert(checks > 0, "the check must run before a claim");
    // Every wait logs the marker. A sleep's length proves nothing: the pause
    // between cycles is random and can be 5 s too.
    assert(
      ![...seen.warnings, ...seen.logs].some((l) => l.includes(LOW_MARKER)),
      seen.warnings.join("\n"),
    );
  });
}

Deno.test("guest memory check that throws: reported, and the issue is still claimed (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  await run({
    ...deps,
    checkGuestMemory: () =>
      seen.scanning
        ? Promise.reject(new Error("probe broke"))
        : Promise.resolve(OK),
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
  let lowReads = 0;
  await run({
    ...deps,
    sleep: (ms) => {
      if (lowReads > 0) seen.handlers["SIGTERM"]?.();
      return sleep(ms);
    },
    checkGuestMemory: () => {
      if (!seen.scanning) return Promise.resolve(OK);
      lowReads++;
      return Promise.resolve(LOW);
    },
  });
  assertEquals(seen.claimed, []);
  assertEquals(hostFaults(seen.endReasons), 0, seen.endReasons.join());
  assertEquals(lowReads, 1, "the wait must end at the signal");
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
      if (!seen.scanning || ++checks === 1) return OK;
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

/** The ladder's issue passes, each claiming one issue when dispatched. */
const ISSUE_PASSES = {
  "Issue Refinement": "findAndProcessRefinement",
  "Grill-Me Clarification": "findAndProcessGrillMe",
  "Quorum Plan-Off": "findAndProcessQuorum",
  "Planning Mode": "findAndProcessPlanning",
  "Failure-Detection Repair Resume": "resumeFailureDetectionRepairs",
  "Question Answering": "findAndProcessQuestion",
  "Custom Label Prompts": "findAndProcessCustomLabelPrompts",
} as const;

/** Agent passes that work on a pull request; low memory does not hold them. */
const PR_PASSES = {
  "PR Feedback": "findAndProcessPrFeedback",
  "Spelling Fix": "findAndProcessSpellingFailure",
  "CI Fix": "findAndProcessCiFailure",
  "Resolve PR Merge Conflicts": "findAndProcessMergeConflict",
  "Custom Label PR Prompts": "findAndProcessCustomLabelPrPrompts",
} as const;

/** Deps that record, by name, every pass the ladder or the lane dispatches. */
function recordPasses(dispatched: string[]): Partial<RunCoreDeps> {
  return Object.fromEntries(
    Object.entries({ ...ISSUE_PASSES, ...PR_PASSES }).map(([name, dep]) => [
      dep,
      () => {
        dispatched.push(name);
        return Promise.resolve({ ok: true, value: { processed: false } });
      },
    ]),
  );
}

for (const slots of [1, 2]) {
  Deno.test(`guest memory low before the ladder: no issue pass is dispatched with ${slots} slot(s), and the run ends (Issue #6162)`, async () => {
    const { seen, deps } = harness(1);
    const dispatched: string[] = [];
    let reads = 0;
    const result = await run({
      ...deps,
      ...recordPasses(dispatched),
      inFlightRepos: new InFlightRepoRegistry(),
      checkGuestMemory: () => {
        reads++;
        return Promise.resolve(LOW);
      },
    }, slots);

    // Pull-request passes still run, once: the run ends after this cycle.
    assertEquals(dispatched.toSorted(), Object.keys(PR_PASSES).toSorted());
    assertEquals(seen.claimed, []);
    assertEquals(reads, 13, "one 60 s wait, not one for each pass");
    assertEquals(seen.endReasons, ["host_fault"]);
    assertStringIncludes(result.exitReason, "Guest memory");
    assertEquals(
      seen.warnings.filter((l) => l.includes(END_LINE)).length,
      1,
      seen.warnings.join("\n"),
    );
  });
}

Deno.test("guest memory low after the first issue pass: the later ones are not dispatched (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  const dispatched: string[] = [];
  await run({
    ...deps,
    ...recordPasses(dispatched),
    checkGuestMemory: () =>
      Promise.resolve(dispatched.includes("Issue Refinement") ? LOW : OK),
  });
  assertEquals(
    dispatched.filter((name) => name in ISSUE_PASSES),
    ["Issue Refinement"],
  );
  assertEquals(seen.claimed, []);
  assertEquals(hostFaults(seen.endReasons), 1);
});

Deno.test("guest memory recovers before the ladder: every issue pass is dispatched (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  const dispatched: string[] = [];
  let reads = 0;
  await run({
    ...deps,
    ...recordPasses(dispatched),
    checkGuestMemory: () => Promise.resolve(++reads <= 2 ? LOW : OK),
  });
  for (const name of Object.keys(ISSUE_PASSES)) {
    assert(dispatched.includes(name), `${name} was not dispatched`);
  }
  assertEquals(seen.claimed, [1]);
  assertEquals(hostFaults(seen.endReasons), 0);
});

Deno.test("guest memory wait before the ladder interrupted by SIGTERM: no issue pass and no host fault (Issue #6162)", async () => {
  const { seen, deps } = harness(1);
  const sleep = deps.sleep!;
  const dispatched: string[] = [];
  let reads = 0;
  await run({
    ...deps,
    ...recordPasses(dispatched),
    sleep: (ms) => {
      if (reads > 0) seen.handlers["SIGTERM"]?.();
      return sleep(ms);
    },
    checkGuestMemory: () => {
      reads++;
      return Promise.resolve(LOW);
    },
  });
  assertEquals(dispatched.filter((name) => name in ISSUE_PASSES), []);
  assertEquals(seen.claimed, []);
  assertEquals(reads, 1, "the wait must end at the signal");
  assertEquals(hostFaults(seen.endReasons), 0, seen.endReasons.join());
});

Deno.test("guest memory: every agent-backed ladder pass is a known issue or pull-request pass (Issue #6162)", () => {
  const table = buildPriorityDispatchTable(createMockDeps(recordPasses([])));
  // Agent-backed passes on pull requests or milestone branches, whose deps
  // this file does not record.
  const branchPasses = ["Blocking PR Stall Repair", "Milestone Branch Sync"];
  assertEquals(
    table.filter((h) => h.claimsIssue).map((h) => h.name),
    Object.keys(ISSUE_PASSES),
  );
  assertEquals(
    table.filter((h) => h.agentBacked && !h.claimsIssue).map((h) => h.name)
      .toSorted(),
    [...Object.keys(PR_PASSES), ...branchPasses].toSorted(),
  );
  // The maintenance lane does not check guest memory.
  assertEquals(table.filter((h) => h.claimsIssue && h.maintenanceLane), []);
});
