/**
 * Tests for the concurrent issue-slot pool (Issue #4177, part of #4168).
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
  liveSlotRunCount,
  type RunCoreConfig,
  type RunCoreDeps,
  runCoreLoop,
  SLOT_PR_FEEDBACK_RESCAN_MS,
} from "../lib/run_core.ts";
import { acquireMaintenanceRepoLease } from "../lib/maintenance_lane.ts";
import { InFlightRepoRegistry } from "../lib/in_flight_repos.ts";
import { reportRunDeadline } from "../lib/slot_context.ts";
import {
  _resetWriteRepoAllowlistSinks,
  _setWriteRepoAllowlistSinks,
  currentWriteRepoAllowlistContext,
  enforceGhWriteAllowlist,
  isWriteRepoAllowed,
  listAllowedWriteRepos,
  pinWriteRepo,
  resetWriteRepoAllowlist,
  seedWriteRepoAllowlist,
  unpinWriteRepo,
  WriteRepoBlockedError,
} from "../lib/write_repo_allowlist.ts";
import type { DiagnosticSummary } from "../lib/issue_finder_logger.ts";
import type { InFlightClaim } from "../lib/work_stream.ts";
import { createRendezvous, waitUntil } from "./support/rendezvous.ts";
import { resetRunTimelineForTests } from "../lib/run_timeline.ts";
import { startWipCheckpoints } from "../lib/wip_checkpoint.ts";
import { resumeIssueBranch } from "../lib/issue_branch_resume.ts";
import {
  claimedIssueGuard,
  resetClaimedIssueGuard,
  seedClaimedIssueGuard,
} from "../lib/claimed_issue_guard.ts";
import { agentRunTargetRepository } from "../lib/agent_run_target.ts";
import { prepareGhGuardShim } from "../lib/gh_guard_shim.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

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

/** What the pool hands a scan, as `run_core.ts` builds it. */
interface ScanOptions {
  excludeRepos?: ReadonlySet<string>;
  inFlightClaims?: readonly InFlightClaim[];
}

/**
 * Model what the production scan refuses, so a mock cannot pass a slot work
 * `findOldestIssue` would never have offered (Issue #1091).
 *
 * Two refusals, and only two: a repository leased wholesale by the
 * maintenance lane, and an issue in a work stream a slot on this host already
 * holds — the latter because the host's claims are overlaid onto the scan's
 * issue list, so `isMilestoneOccupied` refuses that stream. Every other
 * stream of that repository stays claimable, which is the whole change.
 */
function visibleToScan(i: DiscoveredIssue, options?: ScanOptions): boolean {
  if (options?.excludeRepos?.has(i.repo)) return false;
  return !(options?.inFlightClaims ?? []).some((claim) =>
    claim.repo === i.repo && claim.milestone === i.milestoneTitle
  );
}

/** A queue of issues, honouring what the production scan would refuse. */
function issueQueue(issues: DiscoveredIssue[]) {
  const pending = [...issues];
  return (options?: ScanOptions) => {
    const idx = pending.findIndex((i) => visibleToScan(i, options));
    if (idx < 0) return Promise.resolve({ ok: true as const, value: null });
    const [next] = pending.splice(idx, 1);
    return Promise.resolve({ ok: true as const, value: next! });
  };
}

function issue(repo: string, n: number): DiscoveredIssue {
  return { repo, issueNumber: n, issueTitle: `t${n}`, milestoneTitle: "" };
}

/** Run one cycle: the loop ends when the clock passes the deadline. */
async function runOneCycle(
  deps: RunCoreDeps,
  maxConcurrentIssues: number,
  overrides: Partial<RunCoreConfig> = {},
) {
  const config = {
    ...createDefaultRunCoreConfig(),
    maxConcurrentIssues,
    ...overrides,
  };
  await runCoreLoop(config, deps);
}

for (const slots of [1, 3]) {
  Deno.test(`completion mode: ${slots} issue slot(s) dispatch repair before new implementation`, async () => {
    let now = 0, repaired = false, scans = 0;
    const deps = createMockDeps({
      now: () => now,
      sleep: async (ms) => {
        now += ms ?? 30_000;
      },
      processCompletionWork: async () => {
        if (repaired) return { ok: true, value: { processed: false } };
        repaired = true;
        return { ok: true, value: { processed: true } };
      },
      findNextIssue: async () => {
        assertEquals(repaired, true);
        scans++;
        return { ok: true, value: null };
      },
    });
    await runOneCycle(deps, slots);
    assertEquals(repaired, true);
    assert(scans > 0);
  });
}

Deno.test("slot pool - maxConcurrentIssues 1: high-water mark 1 and today's serial sequence (Issue #4177)", async () => {
  let inFlight = 0, high = 0;
  const calls: string[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/a", 1),
      issue("o/b", 2),
      issue("o/c", 3),
    ]),
    processIssue: async (i) => {
      inFlight++;
      high = Math.max(high, inFlight);
      calls.push(`start ${i.repo}`);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      now += config.runDurationSeconds * 400; // each takes 40% of the cycle
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 1);
  assertEquals(high, 1);
  assert(calls.length >= 1);
});

Deno.test("slot pool - maxConcurrentIssues 3 with three repos: three processIssue calls in flight at once (Issue #4177)", async () => {
  let inFlight = 0, high = 0;
  const seen: string[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  // Each run holds its slot until all three are in flight (Issue #1098). A
  // fixed sleep let the first slot finish before the third had started under
  // the gate's own parallel suite, and reported the pool as broken.
  const allThree = createRendezvous(3);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/a", 1),
      issue("o/b", 2),
      issue("o/c", 3),
    ]),
    processIssue: async (i) => {
      inFlight++;
      high = Math.max(high, inFlight);
      seen.push(i.repo);
      await allThree.arrive();
      inFlight--;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(high, 3, `expected 3 concurrent, saw ${high}`);
  assertEquals(new Set(seen).size, 3, "three distinct repos");
});

Deno.test("slot pool - the exclusion set keeps two slots out of the same repo (Issue #4176/#4177)", async () => {
  const seenRepos: string[] = [];
  const inFlightByRepo = new Map<string, number>();
  let clash = false;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    // Two issues in the SAME repo, one in another: at most one slot may be
    // in o/a at any moment.
    findNextIssue: issueQueue([
      issue("o/a", 1),
      issue("o/a", 2),
      issue("o/b", 3),
    ]),
    processIssue: async (i) => {
      const n = (inFlightByRepo.get(i.repo) ?? 0) + 1;
      inFlightByRepo.set(i.repo, n);
      if (n > 1) clash = true;
      seenRepos.push(i.repo);
      await new Promise((r) => setTimeout(r, 15));
      inFlightByRepo.set(i.repo, n - 1);
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(clash, false, "two slots must never share a repo");
});

Deno.test("slot pool - deadline reached mid-run: no slot starts a new claim (Issue #4177)", async () => {
  let finds = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  const many = Array.from({ length: 12 }, (_, i) => issue(`o/r${i}`, i));
  const inner = issueQueue(many);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: (o) => {
      finds++;
      return inner(o);
    },
    processIssue: async () => {
      await new Promise((r) => setTimeout(r, 5));
      now = cycleMs + 1; // the first completions push past the deadline
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 3);
  const findsAtDeadline = finds;
  // The 3 initial claims plus at most nothing after: once past the
  // deadline no slot calls findNextIssue again.
  assert(findsAtDeadline <= 3, `finds after deadline: ${findsAtDeadline}`);
});

Deno.test("slot pool - shouldExitOnFailures true in one slot: pool drains, exitOuterLoop, in-flight claims released (Issue #4177)", async () => {
  const released: string[] = [];
  let processed = 0;
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    processIssue: async () => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true, value: { success: false } };
    },
    shouldExitOnFailures: () => Promise.resolve(true),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
  });
  await runOneCycle(deps, 3);
  // Three slots start three issues; the exit verdict drains the pool — no
  // further claims beyond the initial ones.
  assert(processed <= 3, `processed ${processed}`);
  assertEquals(released.length, processed, "every in-flight claim released");
});

Deno.test("slot pool - a slot that throws does not kill siblings and does not leak its claim (Issue #4177)", async () => {
  const released: string[] = [];
  const done: string[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/a", 1),
      issue("o/b", 2),
      issue("o/c", 3),
    ]),
    processIssue: async (i) => {
      await new Promise((r) => setTimeout(r, 5));
      if (i.repo === "o/b") throw new Error("boom in slot");
      done.push(i.repo);
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(done.sort(), ["o/a", "o/c"], "siblings finished");
  assert(released.includes("o/b#2"), "the thrown slot's claim was released");
});

Deno.test("slot pool - every terminal path releases the claim exactly once: success / skip / failure / throw (Issue #4178)", async () => {
  const releases = new Map<string, number>();
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/success", 1),
      issue("o/skip", 2),
      issue("o/failure", 3),
      issue("o/throw", 4),
    ]),
    processIssue: async (i) => {
      await new Promise((r) => setTimeout(r, 5));
      switch (i.repo) {
        case "o/success":
          now += config.runDurationSeconds * 400;
          return { ok: true, value: { success: true } };
        case "o/skip":
          return { ok: true, value: { success: false, skipped: true } };
        case "o/failure":
          return { ok: true, value: { success: false } };
        default:
          throw new Error("boom");
      }
    },
    releaseClaim: (repo, n) => {
      const k = `${repo}#${n}`;
      releases.set(k, (releases.get(k) ?? 0) + 1);
      return Promise.resolve();
    },
  });
  await runOneCycle(deps, 4);
  for (const k of ["o/success#1", "o/skip#2", "o/failure#3", "o/throw#4"]) {
    assertEquals(
      releases.get(k),
      1,
      `${k} released exactly once, got ${releases.get(k)}`,
    );
  }
});

Deno.test(
  "slot pool - a slot that never held the claim releases nothing (Issue #1139)",
  async () => {
    // A stand-down on a wrapper a sibling host holds. Under the fleet's
    // shared GitHub login an unassign here strips the holder's claim, so the
    // slot must release nothing at all — while a sibling's ordinary skip on
    // the same cycle still releases as usual.
    const releases: string[] = [];
    let now = 0;
    const deps = createMockDeps({
      now: () => now,
      sleep: (ms?: number) => {
        now += ms ?? 30_000;
        return Promise.resolve();
      },
      findNextIssue: issueQueue([issue("o/held", 1), issue("o/skip", 2)]),
      processIssue: (i) =>
        Promise.resolve(
          i.repo === "o/held"
            ? {
              ok: true as const,
              value: { success: false, skipped: true, claimNotHeld: true },
            }
            : { ok: true as const, value: { success: false, skipped: true } },
        ),
      releaseClaim: (repo, n) => {
        releases.push(`${repo}#${n}`);
        return Promise.resolve();
      },
    });
    await runOneCycle(deps, 2);
    assertEquals(releases, ["o/skip#2"]);
  },
);

Deno.test("slot pool - the pool calls the slot-aware sweep with the live holds, never the whole-process sweep (Issue #4178)", async () => {
  let wholeProcessSweeps = 0;
  const liveSets: number[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async () => {
      await new Promise((r) => setTimeout(r, 10));
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
    sweepLeakedHeartbeats: () => {
      wholeProcessSweeps++;
      return Promise.resolve();
    },
    sweepLeakedHeartbeatsExcept: (live) => {
      liveSets.push(live.length);
      return Promise.resolve();
    },
  });
  await runOneCycle(deps, 2);
  assertEquals(
    wholeProcessSweeps,
    0,
    "the pool must never stop every heartbeat",
  );
  assert(
    liveSets.length >= 2 && liveSets.every((n) => n >= 1),
    `live sets: ${liveSets}`,
  );
});

Deno.test("slot pool - the live set handed to the sweep names a live maintenance hold, so its heartbeat is never swept (Issue #391)", async () => {
  const registry = new InFlightRepoRegistry();
  // The maintenance lane is mid-run on a PR in its own repository.
  registry.tryAcquire("o/grq", 4408, "m1", { maintenance: true });
  const liveSets: string[][] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    inFlightRepos: registry,
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async () => {
      await new Promise((r) => setTimeout(r, 10));
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
    sweepLeakedHeartbeatsExcept: (live) => {
      liveSets.push(
        live.map((l) => `${l.repo}#${l.issueNumber}:${l.kind ?? "issue"}`),
      );
      return Promise.resolve();
    },
  });
  await runOneCycle(deps, 2);
  assert(liveSets.length >= 1, "the pool swept at least once");
  assert(
    liveSets.every((set) => set.includes("o/grq#4408:pr")),
    `every sweep must protect the maintenance hold: ${
      JSON.stringify(liveSets)
    }`,
  );
});

// ============================================================================
// Host-wide guards across slots (Issue #4180)
// ============================================================================

Deno.test("slot pool - spend ceiling reached during slot A's run: slot B's next claim is refused, the pool drains and the cycle ends on the ceiling (Issue #4180)", async () => {
  let ceilingHit = false;
  let processed = 0;
  let now = 0;
  const errors: string[] = [];
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => {
      errors.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    checkSpendCeiling: () =>
      Promise.resolve(
        ceilingHit
          ? { exceeded: true, message: "Daily spend $50.00 ≥ ceiling $50.00" }
          : { exceeded: false },
      ),
    processIssue: async () => {
      processed++;
      // The first run to finish trips the ceiling; siblings mid-run finish.
      await new Promise((r) => setTimeout(r, 5));
      ceilingHit = true;
      // A failed run keeps the slot looking for more — which the guard
      // must now refuse.
      return { ok: true, value: { success: false } };
    },
  });
  const result = await runCoreLoop({ ...config, maxConcurrentIssues: 3 }, deps);
  assert(
    processed <= 3,
    `processed ${processed} — a slot claimed past the ceiling`,
  );
  assertEquals(result.exitReason, "Daily spend ceiling reached");
  assertEquals(
    errors.filter((m) => m.startsWith("[SPEND_CEILING]")).length,
    1,
    "the ceiling is reported once, not once per slot",
  );
});

Deno.test("slot pool - rate-limit signal active between claims: no slot claims again this cycle (Issue #4180)", async () => {
  let limited = false;
  let processed = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    isRateLimitActive: () => Promise.resolve(limited),
    processIssue: async () => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      limited = true;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 3);
  assert(
    processed <= 3,
    `processed ${processed} — a slot claimed under an active rate limit`,
  );
});

Deno.test("slot pool - a primary rate limit thrown in one slot drains the pool and reaches the cycle's pause path; siblings' claims are released (Issue #4180)", async () => {
  const released: string[] = [];
  const logs: string[] = [];
  let processed = 0;
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    processIssue: async (i) => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      if (i.issueNumber === 0) {
        throw new Error("API rate limit exceeded for user ID 1");
      }
      return { ok: true, value: { success: false } };
    },
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    getRateLimitReset: () => {
      // The pause path consulted the reset epoch: that IS the serial
      // loop's behaviour, now reached from the pool.
      logs.push("getRateLimitReset consulted");
      // Far enough that the run duration expires while pausing.
      return Promise.resolve(Math.floor(now / 1000) + 3600);
    },
  });
  await runOneCycle(deps, 3);
  assert(
    processed <= 3,
    `processed ${processed} — a slot claimed after the rate limit`,
  );
  assert(
    logs.includes("getRateLimitReset consulted"),
    `pool did not surface the rate limit to the cycle pause path; logs: ${
      logs.join(" | ")
    }`,
  );
  assert(
    released.some((r) => r === "o/r0#0"),
    "the throwing slot released its claim",
  );
});

// ============================================================================
// Secondary (burst) cool-down at the pre-claim guard (Issue #5743)
// ============================================================================

/**
 * A rate-limit signal armed by the first completed claim, lasting
 * `signalSeconds`, with the account's GraphQL balance as `quotaRemaining`.
 * Returns the deps plus counters the tests read.
 */
function signalAfterFirstClaim(
  signalSeconds: number,
  quotaRemaining: number,
  issues = 6,
) {
  const logs: string[] = [];
  let processed = 0;
  let now = 0;
  let signalUntilMs = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: issues }, (_, i) => issue(`o/r${i}`, i)),
    ),
    isRateLimitActive: () => Promise.resolve(now < signalUntilMs),
    getRateLimitRemainingSeconds: () =>
      Promise.resolve(Math.max(0, Math.ceil((signalUntilMs - now) / 1000))),
    getRateLimitBlockKind: () => Promise.resolve("github"),
    readGraphqlQuota: () =>
      Promise.resolve({
        limit: 5000,
        remaining: quotaRemaining,
        reset: Math.floor(now / 1000) + 1800,
      }),
    processIssue: async () => {
      const first = ++processed === 1;
      await new Promise((r) => setTimeout(r, 5));
      if (first) signalUntilMs = now + signalSeconds * 1000;
      now += 1_000;
      // A failure, so no settle sleep (Issue #178) outlasts the signal.
      return { ok: true, value: { success: false } };
    },
  });
  return { deps, logs, processed: () => processed };
}

Deno.test("slot pool - a secondary cool-down 60 s away with runway left: the slot waits it out and claims; the pool does not drain (Issue #5743)", async () => {
  const { deps, logs, processed } = signalAfterFirstClaim(60, 4900);
  await runOneCycle(deps, 2);
  assertEquals(
    processed(),
    6,
    `every queued issue is claimed after the cool-down; logs: ${
      logs.join(" | ")
    }`,
  );
  assert(
    !logs.some((m) => m.includes("draining the pool")),
    `a burst cool-down drained the pool; logs: ${logs.join(" | ")}`,
  );
  assert(
    logs.some((m) => m.includes("secondary (burst) cool-down")),
    `the wait is not named in the log; logs: ${logs.join(" | ")}`,
  );
});

Deno.test("slot pool - the primary quota latched past the cycle deadline still drains the pool (Issue #5743)", async () => {
  const config = createDefaultRunCoreConfig();
  const { deps, logs, processed } = signalAfterFirstClaim(
    config.runDurationSeconds * 2,
    0,
  );
  await runOneCycle(deps, 2);
  assert(
    processed() <= 2,
    `processed ${processed()} — claimed after the quota ran out; logs: ${
      logs.join(" | ")
    }`,
  );
  assert(
    logs.some((m) => m.includes("draining the pool")),
    `the pool did not drain; logs: ${logs.join(" | ")}`,
  );
});

Deno.test("slot pool - a spent hourly quota drains the pool even when its reset falls inside the cycle (Issue #5743)", async () => {
  const { deps, logs } = signalAfterFirstClaim(600, 0);
  await runOneCycle(deps, 2);
  assert(
    logs.some((m) => m.includes("draining the pool")),
    `the pool did not drain; logs: ${logs.join(" | ")}`,
  );
  assert(
    !logs.some((m) => m.includes("secondary (burst) cool-down")),
    "a spent quota is not waited out in the slot",
  );
});

Deno.test("slot pool - a cool-down whose reset is beyond the cycle's runway drains the pool (Issue #5743)", async () => {
  const config = createDefaultRunCoreConfig();
  const { deps, logs, processed } = signalAfterFirstClaim(
    config.runDurationSeconds * 2,
    4900,
  );
  await runOneCycle(deps, 2);
  assert(
    processed() <= 2,
    `processed ${processed()} — a slot waited past the deadline; logs: ${
      logs.join(" | ")
    }`,
  );
  assert(
    logs.some((m) => m.includes("draining the pool")),
    `the pool did not drain; logs: ${logs.join(" | ")}`,
  );
});

// ============================================================================
// Memory-pressure slot ceiling (Issue #4179)
// ============================================================================

Deno.test("slot pool - simulated high pressure with maxConcurrentIssues 4: fewer than 4 slots start; the ceiling never exceeds configured (Issue #4179)", async () => {
  let inFlight = 0, high = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const asked: number[] = [];
  // The ceiling's two slots meet before either finishes (Issue #1098), so the
  // high-water mark is the pool's answer rather than the host's speed.
  const bothSlots = createRendezvous(2);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 6 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    slotCeiling: {
      effectiveSlots: (configured) => {
        asked.push(configured);
        // A reading that "would imply 6 slots" — the pool clamps to
        // configured on its side too.
        return Promise.resolve(2);
      },
    },
    processIssue: async () => {
      inFlight++;
      high = Math.max(high, inFlight);
      await bothSlots.arrive();
      inFlight--;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 4);
  assertEquals(
    high,
    2,
    `expected at most 2 concurrent under pressure, saw ${high}`,
  );
  assert(
    asked.every((c) => c === 4),
    "the governor is asked with the configured count",
  );
});

Deno.test("slot pool - a ceiling above configured is clamped: configured 2 stays 2 (Issue #4179)", async () => {
  let inFlight = 0, high = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  // Both configured slots meet before either finishes (Issue #1098).
  const bothSlots = createRendezvous(2);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 6 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    slotCeiling: { effectiveSlots: () => Promise.resolve(6) },
    processIssue: async () => {
      inFlight++;
      high = Math.max(high, inFlight);
      await bothSlots.arrive();
      inFlight--;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 2);
  assertEquals(high, 2);
});

Deno.test("slot pool - pressure spike while 3 slots run: 0 cancellations, 0 new starts (Issue #4179)", async () => {
  let ceiling = 3;
  let inFlight = 0, high = 0, started = 0, completed = 0;
  let postSpikeInFlight = 0, postSpikeHigh = 0;
  let now = 0;
  // The spike must land while all three pre-spike runs are still in flight,
  // so they meet before any of them may finish (Issue #1098).
  const allThree = createRendezvous(3);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    slotCeiling: { effectiveSlots: () => Promise.resolve(ceiling) },
    processIssue: async () => {
      started++;
      inFlight++;
      high = Math.max(high, inFlight);
      const postSpike = started > 3;
      if (postSpike) {
        postSpikeInFlight++;
        postSpikeHigh = Math.max(postSpikeHigh, postSpikeInFlight);
      }
      if (!postSpike) {
        // Spike lands while all three are mid-run.
        await allThree.arrive();
        ceiling = 1;
      }
      // A window for a sibling the ceiling failed to stop to be seen
      // overlapping this run. This one proves an absence, so it stays a
      // plain wait: a slow host widens the window and can only make the
      // overlap easier to catch, never harder.
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      if (postSpike) postSpikeInFlight--;
      completed++;
      // A failed run keeps the slot looking — which the ceiling must stop.
      return { ok: true, value: { success: false } };
    },
    // Keep the loop from finding "no work" for other reasons.
    shouldExitOnFailures: () => Promise.resolve(false),
  });
  await runOneCycle(deps, 3);
  assertEquals(high, 3, "three ran concurrently before the spike");
  assertEquals(completed, started, "no run was cancelled by the spike");
  // After the spike only slot s1 may claim again; s2/s3 stop before their
  // next claim, so nothing started after the spike ever overlaps.
  assertEquals(postSpikeHigh, 1, `post-spike concurrency ${postSpikeHigh}`);
});

Deno.test("slot pool - a slot ceiling that throws → configured count runs (Issue #4179)", async () => {
  let inFlight = 0, high = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  // All three configured slots meet before any of them finishes (Issue #1098).
  const allThree = createRendezvous(3);
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 6 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    slotCeiling: { effectiveSlots: () => Promise.reject(new Error("boom")) },
    processIssue: async () => {
      inFlight++;
      high = Math.max(high, inFlight);
      await allThree.arrive();
      inFlight--;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(high, 3);
});

// ============================================================================
// Slot-attributed lines and aggregate status (Issue #4181)
// ============================================================================

Deno.test("slot pool - every pool line for a claim carries [sN repo#issue]; slot A finishing leaves slot B's status intact (Issue #4181)", async () => {
  const logs: string[] = [];
  const status: string[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  let finished = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    setStatusWorking: (d) => {
      status.push(`working:${d}`);
      return Promise.resolve();
    },
    setStatusSuccess: () => {
      status.push("success");
      return Promise.resolve();
    },
    setStatusIdle: () => {
      status.push("idle");
      return Promise.resolve();
    },
    processIssue: async (i) => {
      // A finishes well before B.
      await new Promise((r) => setTimeout(r, i.repo === "o/a" ? 5 : 40));
      finished++;
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  // PR scans off: the test needs its slots to move in step (Issue #6205).
  await runOneCycle(deps, 2, { prScanningEnabled: false });
  assertEquals(finished, 2);

  // Attribution: every claim-scoped line names its slot and work item.
  const claimLines = logs.filter((l) =>
    /Processing issue|Successfully processed/.test(l)
  );
  assertEquals(claimLines.length, 4, logs.join("\n"));
  const groups = new Set(
    claimLines.map((l) =>
      /^\[(s\d+ [^\]]+)\]/.exec(l)?.[1] ?? `UNATTRIBUTED: ${l}`
    ),
  );
  assertEquals([...groups].sort(), ["s1 o/a#1", "s2 o/b#2"]);

  // Status: while both run the line shows both; when A finishes the line
  // still reports B, and only B's finish settles to success.
  assert(
    status.some((s) => s === "working:s1 o/a#1 | s2 o/b#2"),
    status.join(" ; "),
  );
  const afterA = status.indexOf("working:o/b#2");
  assert(afterA >= 0, `A's finish did not re-render B: ${status.join(" ; ")}`);
  assert(
    !status.slice(0, afterA + 1).includes("success"),
    `status settled while B was still working: ${status.join(" ; ")}`,
  );
  assertEquals(status.filter((s) => s === "success").length, 1);
});

// ============================================================================
// Shutdown / deadline / drain across slots (Issue #4182)
// ============================================================================

Deno.test("slot pool - deadline with 3 slots of staggered durations: all three complete (none truncated), 3 releases, no new claims (Issue #4182)", async () => {
  const released: string[] = [];
  let started = 0, completed = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    processIssue: async (i) => {
      started++;
      // Slot ages differ: 5 ms, 25 ms, 60 ms. The deadline passes while
      // the slowest is still running.
      await new Promise((r) => setTimeout(r, 5 + i.issueNumber * 25));
      // Each slot finishes after the target but before the two-hour finish.
      // The same elapsed interval is not charged once per concurrent slot.
      now = Math.max(now, config.runDurationSeconds * 1000 + 1);
      completed++;
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(started, 3, "no slot claimed again past the deadline");
  assertEquals(completed, 3, "every slot completed — none truncated");
  assertEquals(released.length, 3);
});

Deno.test("slot pool - SIGTERM mid-run: no new claims, in-flight slots finish, every claim released (Issue #4182)", async () => {
  const released: string[] = [];
  const handlers: Record<string, () => void> = {};
  let started = 0, completed = 0;
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    processIssue: async () => {
      started++;
      await new Promise((r) => setTimeout(r, 10));
      // The signal lands while all three are mid-run.
      handlers["SIGTERM"]?.();
      await new Promise((r) => setTimeout(r, 10));
      completed++;
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 3);
  assertEquals(started, 3, "a slot claimed after SIGTERM");
  assertEquals(completed, 3, "in-flight slots were allowed to finish");
  assertEquals(released.sort(), ["o/r0#0", "o/r1#1", "o/r2#2"]);
});

Deno.test("slot pool - a slot that hangs past the shutdown grace is abandoned and its claim is still released (Issue #4182)", async () => {
  const released: string[] = [];
  const errors: string[] = [];
  const handlers: Record<string, () => void> = {};
  let now = 0;
  let clock: ReturnType<typeof setInterval> | undefined;
  let hangResolve: (() => void) | undefined;
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => {
      errors.push(m);
    },
    slotDrainGraceSeconds: 30,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    findNextIssue: issueQueue([issue("o/fast", 1), issue("o/hang", 2)]),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    processIssue: async (i) => {
      if (i.repo === "o/fast") {
        await new Promise((r) => setTimeout(r, 5));
        handlers["SIGTERM"]?.();
        // Let the grace elapse on the injected clock while o/hang hangs:
        // keep advancing so the watcher's first observation of the
        // shutdown (real-timer cadence) is followed by ≥ 30 s more.
        clock = setInterval(() => {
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
  await runOneCycle(deps, 2);
  if (clock !== undefined) clearInterval(clock);
  assert(
    released.includes("o/hang#2"),
    `hung slot's claim not released: ${released}`,
  );
  assert(released.includes("o/fast#1"));
  assert(
    errors.some((e) =>
      e.includes("Shutdown grace elapsed") && e.includes("o/hang#2")
    ),
    errors.join("\n"),
  );
  hangResolve?.(); // let the abandoned promise settle so nothing dangles
  await new Promise((r) => setTimeout(r, 5));
});

// ============================================================================
// Run outcome reaches the claim release (Issue #4325, part of #4291)
// ============================================================================

Deno.test("run outcome - success and failure releases pass the run's outcome; a skip-after-claim release passes none (Issue #4325)", async () => {
  const released: { key: string; outcome: unknown }[] = [];
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const prOutcome = {
    kind: "pr" as const,
    prUrl: "https://github.com/o/a/pull/1",
    prNumber: 1,
  };
  const failOutcome = {
    kind: "no_pr" as const,
    category: "timeout" as const,
    phase: "execute",
    elapsedSeconds: 3600,
    message: "Claude timed out after 3600s",
  };
  const runAt = async (concurrency: number) => {
    released.length = 0;
    now = 0;
    const deps = createMockDeps({
      now: () => now,
      sleep: (ms?: number) => {
        now += ms ?? 30_000;
        return Promise.resolve();
      },
      findNextIssue: issueQueue([
        issue("o/a", 1),
        issue("o/b", 2),
        issue("o/c", 3),
      ]),
      releaseClaim: (repo, n, outcome) => {
        released.push({ key: `${repo}#${n}`, outcome });
        return Promise.resolve();
      },
      processIssue: (i) => {
        if (i.repo === "o/a") {
          now += config.runDurationSeconds * 400;
          return Promise.resolve({
            ok: true,
            value: { success: true, outcome: prOutcome },
          });
        }
        if (i.repo === "o/b") {
          return Promise.resolve({
            ok: true,
            value: { success: false, skipped: true },
          });
        }
        return Promise.resolve({
          ok: true,
          value: { success: false, outcome: failOutcome },
        });
      },
    });
    await runOneCycle(deps, concurrency);
  };
  for (const concurrency of [1, 3]) {
    await runAt(concurrency);
    const byKey = new Map(released.map((r) => [r.key, r.outcome]));
    assertEquals(byKey.get("o/a#1"), prOutcome, `c=${concurrency} success`);
    assertEquals(byKey.get("o/c#3"), failOutcome, `c=${concurrency} failure`);
    assert(byKey.has("o/b#2"), `c=${concurrency} skip released`);
    assertEquals(
      byKey.get("o/b#2"),
      undefined,
      `c=${concurrency} skip must carry no outcome`,
    );
  }
});

// ============================================================================
// A progress-extended run is in-flight to the drain path (Issue #4297)
// ============================================================================

Deno.test("slot pool - a run extended past its original budget is drained as in-flight, named with its extension count, and released exactly once (Issue #4297)", async () => {
  const released: string[] = [];
  const logs: string[] = [];
  const handlers: Record<string, () => void> = {};
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    findNextIssue: issueQueue([issue("o/long", 7)]),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    processIssue: async () => {
      // What the execute phase does: publish the deadline at run start,
      // then again on every progress extension (Issue #4297).
      reportRunDeadline({ deadlineMs: now + 3600_000, extensionsGranted: 0 });
      reportRunDeadline({ deadlineMs: now + 4500_000, extensionsGranted: 1 });
      reportRunDeadline({ deadlineMs: now + 5400_000, extensionsGranted: 2 });
      // The run is now past the hour the drain path was written against.
      now += 3900_000;
      handlers["SIGTERM"]?.();
      // Long enough for the drain watcher (50 ms real-timer cadence) to
      // observe the shutdown while this run is still in flight.
      await new Promise((r) => setTimeout(r, 150));
      return { ok: true, value: { success: true } };
    },
  });

  await runOneCycle(deps, 2);

  const drainLine = logs.find((l) => l.includes("Shutdown requested"));
  assert(drainLine !== undefined, `no drain line logged: ${logs.join("\n")}`);
  assert(
    drainLine.includes("draining 1 in-flight slot(s)"),
    `the extended run must count as in-flight: ${drainLine}`,
  );
  assert(
    drainLine.includes("o/long#7") && drainLine.includes("extended 2×"),
    `the drain line must name the extended run: ${drainLine}`,
  );
  assertEquals(
    released,
    ["o/long#7"],
    "the extended run's slot must be released exactly once",
  );
  assert(
    !logs.some((l) => l.includes("Shutdown grace elapsed")),
    "an extended run must be drained, not abandoned",
  );
});

// ============================================================================
// A slot keeps claiming after a success (Issue #178)
// ============================================================================

Deno.test("slot pool - a success is followed by the normal sleep and another claim in the SAME slot, not a pool drain (Issue #178)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  /** Ordered trace of everything the slot did, so the sleep's position is checked too. */
  const events: string[] = [];
  const logs: string[] = [];
  // The sibling slot is given work of its own rather than left to idle
  // (Issue #1098). An idle slot re-scans and sleeps the same interval, and
  // those sleeps land in this shared trace in whatever order the host's
  // scheduler produced — the assertion below then measured the scheduler
  // rather than the pool, and failed on a pool that was pacing correctly.
  const unclaimed = [issue("o/a", 1), issue("o/a", 2), issue("o/busy", 9)];
  let processedA = 0;
  let poolEntries = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
      if (m.includes("Issue scan pool:")) poolEntries++;
    },
    // The pool is entered with two configured slots, but the memory-pressure
    // ceiling starts one (Issue #990). With a sibling running, this trace was
    // not the trace of one slot: the idle slot's own rescan sleeps landed
    // between this slot's settle sleep and its next claim, in an order the
    // event loop decided, so the assertion below failed on a loaded host. The
    // sibling could not be attributed either — sleeps happen outside the slot
    // context — and, once the first slot releases its hold, the sibling may
    // legitimately take the second issue, so two slots could never prove the
    // property this test is named for. One slot in the pool proves it exactly:
    // the claim that follows the settle sleep is the same slot's or there is
    // no second claim at all.
    slotCeiling: { effectiveSlots: () => Promise.resolve(1) },
    sleep: (ms?: number) => {
      events.push(`sleep:${ms ?? 0}`);
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    // Both `o/a` issues live in one repo, so only one slot can ever hold it:
    // the second claim can only come from the slot that just succeeded. An
    // issue stays findable until it is actually processed, as in production
    // — a slot that loses the acquire race must not consume it.
    findNextIssue: (options) =>
      Promise.resolve({
        ok: true,
        value: unclaimed.find((i) => visibleToScan(i, options)) ?? null,
      }),
    processIssue: async (i) => {
      unclaimed.splice(unclaimed.indexOf(i), 1);
      if (i.repo === "o/busy") {
        // The sibling holds its slot — and so stays out of the trace —
        // until the slot under test has taken both its claims. Bounded, so
        // a regression fails the assertions below instead of hanging.
        await waitUntil("both o/a claims", () => processedA >= 2);
        return { ok: true, value: { success: true } };
      }
      events.push(`process:${i.repo}#${i.issueNumber}`);
      processedA++;
      // End the cycle once both are done so the outer loop cannot supply
      // the second claim from a fresh pool.
      if (processedA >= 2) now = cycleMs + 1;
      return { ok: true, value: { success: true } };
    },
  });

  await runOneCycle(deps, 2);

  // The sibling slot finds nothing to claim — one repo, one holder — so it
  // sleeps the same normal interval, and where its sleeps land in this shared
  // trace is scheduling, not behaviour. What must hold is the shape between
  // the two claims: the slot that succeeded sleeps the normal interval and
  // claims again, so nothing but that interval may separate them.
  const first = events.indexOf("process:o/a#1");
  const second = events.indexOf("process:o/a#2");
  const trace = `trace: ${events.join(", ")}`;
  assert(first >= 0, `the first issue must be processed — ${trace}`);
  assert(second > first, `the slot must claim again — ${trace}`);
  const between = events.slice(first + 1, second);
  assert(
    between.length > 0 &&
      between.every((event) =>
        event === `sleep:${config.sleepInterval * 1000}`
      ),
    `only the normal sleep may separate the two claims — ${trace}`,
  );
  // The same slot took both claims, from the line the pool attributes to it.
  const slotFor = (n: number) =>
    logs.find((l) => l.includes(`Processing issue o/a#${n}`))
      ?.match(/^\[(s\d+) /)?.[1];
  assert(
    slotFor(1) !== undefined,
    `no attributed claim line for o/a#1: ${logs.join("\n")}`,
  );
  assertEquals(
    slotFor(2),
    slotFor(1),
    "the second claim must come from the slot that just succeeded",
  );
  assertEquals(
    poolEntries,
    1,
    "both claims must come from one pool invocation — the slot must not drain after its first success",
  );
});

Deno.test("slot pool - two slots, one long execute: the other slot completes issue after issue throughout (Issue #178)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  const shortDone: number[] = [];
  let longFinished = false;
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/long", 1),
      issue("o/short", 2),
      issue("o/short", 3),
      issue("o/short", 4),
      issue("o/short", 5),
    ]),
    processIssue: async (i) => {
      if (i.repo === "o/long") {
        // One long execute holding its slot while the sibling works.
        // Bounded so a regression fails the assertion instead of hanging.
        for (let tick = 0; tick < 500 && shortDone.length < 4; tick++) {
          await new Promise((r) => setTimeout(r, 1));
        }
        longFinished = true;
        now = cycleMs + 1; // the long run's return ends the cycle
        return { ok: true, value: { success: true } };
      }
      await new Promise((r) => setTimeout(r, 1));
      shortDone.push(i.issueNumber);
      return { ok: true, value: { success: true } };
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(
    shortDone,
    [2, 3, 4, 5],
    "the free slot must keep claiming for the whole of the sibling's long execute",
  );
  assert(longFinished, "the long execute must run to completion");
});

/** A scan that considered work and skipped all of it (Issue #219). */
function emptyScanSummary(
  skippedByReason: DiagnosticSummary["skippedByReason"],
  totalConsidered: number,
): DiagnosticSummary {
  return {
    totalConsidered,
    totalEligible: 0,
    skippedByReason,
    claimRaceWins: 0,
    claimRaceLosses: 0,
  };
}

Deno.test("slot pool - a slot that finds nothing while a sibling works states why and re-scans instead of retiring (Issue #219)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  const logs: string[] = [];
  let emptyScans = 0;
  let lateProcessed = false;
  const available: DiscoveredIssue[] = [issue("o/long", 1)];
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: (options) => {
      const found = available.find((i) => visibleToScan(i, options)) ?? null;
      if (found === null) {
        emptyScans++;
        options?.onScanSummary?.(
          emptyScanSummary({ cooldown: 8, "repo-busy": 4 }, 12),
        );
        // Eligible work reappears a couple of scans later — the state the
        // #219 log shows while the second slot sat silent for an hour.
        if (emptyScans === 3) available.push(issue("o/late", 2));
      }
      return Promise.resolve({ ok: true as const, value: found });
    },
    processIssue: async (i) => {
      if (i.repo === "o/long") {
        // Hold this slot until the idle sibling has claimed the late issue.
        // Bounded so a regression fails the assertion instead of hanging.
        for (let tick = 0; tick < 2000 && !lateProcessed; tick++) {
          await new Promise((r) => setTimeout(r, 1));
        }
        now = cycleMs + 1; // the long run's return ends the cycle
        return { ok: true, value: { success: true } };
      }
      available.splice(available.findIndex((x) => x.repo === i.repo), 1);
      lateProcessed = true;
      return { ok: true, value: { success: true } };
    },
  });

  await runOneCycle(deps, 2);

  assert(
    lateProcessed,
    "a slot that finds nothing must re-scan and claim the work that appears next, not retire",
  );
  const idleLines = logs.filter((m) => m.includes("no eligible work:"));
  assert(
    idleLines.length > 0,
    `an empty scan must log its reason: ${logs.join(" | ")}`,
  );
  assertStringIncludes(idleLines[0]!, "considered=12 eligible=0 skipped=12");
  assertStringIncludes(idleLines[0]!, "top-skips=cooldown=8,repo-busy=4");
  assertStringIncludes(
    idleLines[0]!,
    `re-scanning in ${config.sleepInterval}s`,
  );
});

Deno.test("slot pool - a slot that finds nothing with no sibling running retires with a stated reason (Issue #219)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  let scans = 0;
  const logs: string[] = [];
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: (options) => {
      scans++;
      options?.onScanSummary?.(emptyScanSummary({ cooldown: 7 }, 7));
      // Both slots have scanned once — end the cycle so the assertion sees
      // exactly one pool's worth of exits.
      if (scans >= 2) now = cycleMs + 1;
      return Promise.resolve({ ok: true as const, value: null });
    },
  });

  await runOneCycle(deps, 2);

  const stops = logs.filter((m) => m.includes("stop reason=no-work"));
  assertEquals(
    stops.length,
    2,
    `every slot must state why it stopped: ${logs.join(" | ")}`,
  );
  assertStringIncludes(
    stops[0]!,
    "no eligible work: considered=7 eligible=0 skipped=7 top-skips=cooldown=7",
  );
});

Deno.test("slot pool - a stop line with eligible work never claims there was none (Issue #1573)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  let scans = 0;
  const logs: string[] = [];
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: (options) => {
      scans++;
      // Three issues passed the per-issue filter; none was claimable
      // because sibling slots hold their streams (the #1573 line).
      options?.onScanSummary?.({
        totalConsidered: 36,
        totalEligible: 3,
        skippedByReason: {
          "needs-human": 16,
          "milestone-occupied": 12,
          "filtered-out": 3,
        },
        claimRaceWins: 0,
        claimRaceLosses: 0,
      });
      if (scans >= 2) now = cycleMs + 1;
      return Promise.resolve({ ok: true as const, value: null });
    },
  });

  await runOneCycle(deps, 2);

  const stops = logs.filter((m) => m.includes("stop reason=no-work"));
  assert(
    stops.length > 0,
    `every slot must state why it stopped: ${logs.join(" | ")}`,
  );
  for (const stop of stops) {
    assertEquals(
      stop.includes("no eligible work"),
      false,
      `a stop line reporting eligible=3 must not also say "no eligible work": ${stop}`,
    );
  }
  assertStringIncludes(stops[0]!, "3 eligible, none claimable");
  assertStringIncludes(stops[0]!, "considered=36 eligible=3 skipped=31");
});

Deno.test("slot pool - a slot waits out a lane lease that hid a repository, then claims its issue (Issue #4823)", async () => {
  const registry = new InFlightRepoRegistry();
  registry.tryAcquire("o/leased", 4129, "m1", { maintenance: true });
  const config = createDefaultRunCoreConfig();
  let now = 0;
  const logs: string[] = [];
  const claimed: number[] = [];
  const queue = issueQueue([issue("o/leased", 7)]);
  let scans = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    inFlightRepos: registry,
    findNextIssue: (options) => {
      const found = queue(options);
      // The lane finishes only after both slots' scans found nothing.
      if (++scans === 2) registry.releaseRepoLease("o/leased");
      return found;
    },
    processIssue: (i) => {
      claimed.push(i.issueNumber);
      now += config.runDurationSeconds * 1000 + 1;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(claimed, [7], `logs: ${logs.join(" | ")}`);
  assertStringIncludes(
    logs.join(" | "),
    "while the maintenance lane holds 1 repo(s)",
  );
});

Deno.test("slot pool - with no lane lease an empty scan still retires the slot at once (Issue #213)", async () => {
  const cycleMs = createDefaultRunCoreConfig().runDurationSeconds * 1000;
  let now = 0;
  let scans = 0;
  const logs: string[] = [];
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    inFlightRepos: new InFlightRepoRegistry(),
    findNextIssue: () => {
      // Ends the cycle after this pool, so only one pool's scans are counted.
      if (++scans >= 2) now = cycleMs + 1;
      return Promise.resolve({ ok: true as const, value: null });
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(scans, 2, "one scan per slot, none repeated");
  assertEquals(
    logs.filter((m) => m.includes("stop reason=no-work")).length,
    2,
  );
});

// Live incident (#2403/#2404): every eligible issue was refused in the claim
// path by stream affinity, the issue went on cooldown, and the next scan found
// "10 eligible, none claimable" — blaming needs-human and pr-blocked.
Deno.test("slot pool - the no-work line names the claim refusal that actually emptied the scan (Issue #2404)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  let scans = 0;
  const logs: string[] = [];
  const offered = [
    issue("org/repo", 2346),
    issue("org/other", 2347),
  ];
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: (options) => {
      const next = offered[scans++];
      if (next) {
        return Promise.resolve({
          ok: true as const,
          value: next as DiscoveredIssue | null,
        });
      }
      options?.onScanSummary?.({
        totalConsidered: 45,
        totalEligible: 10,
        skippedByReason: { "needs-human": 13, "pr-blocked": 13 },
        claimRaceWins: 0,
        claimRaceLosses: 0,
      });
      if (scans >= 6) now = cycleMs + 1;
      return Promise.resolve({ ok: true as const, value: null });
    },
    // The setup phase was refused the claim: a skip, nothing held.
    processIssue: () =>
      Promise.resolve({
        ok: true as const,
        value: {
          success: false,
          skipped: true,
          claimNotHeld: true,
          claimRefusal: "stream_affinity",
        },
      }),
  });

  await runOneCycle(deps, 2);

  const stops = logs.filter((m) => m.includes("stop reason=no-work"));
  assert(
    stops.length > 0,
    `the slot must say why it stopped: ${logs.join(" | ")}`,
  );
  assertStringIncludes(stops[0]!, "claim-refusals=stream_affinity=2");
});

Deno.test("slot pool - a slot that loses the acquire race drops that repo's cached issue list before re-scanning (Issue #219)", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  const invalidated: string[] = [];
  // One issue in one repo: the slot that loses the acquire race must clear
  // the repo's cached list so its next scan is not served the same ranking.
  const unclaimed = [issue("o/a", 1)];
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    invalidateRepoIssueCache: (repo: string) => {
      invalidated.push(repo);
      return Promise.resolve();
    },
    findNextIssue: (options) =>
      Promise.resolve({
        ok: true,
        value: unclaimed.find((i) => visibleToScan(i, options)) ?? null,
      }),
    processIssue: (i) => {
      unclaimed.splice(unclaimed.indexOf(i), 1);
      now = cycleMs + 1; // one claim is enough; end the cycle
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  // Session resume is turned off deliberately (Issue #2339 made `true` the
  // shipped default): with it on, this blank-stream issue is refused earlier
  // by the #2335 host-local lock, which excludes the issue from the sibling's
  // next scan instead of reaching the registry race #219 is about.
  // PR scans off: the test needs its slots to move in step (Issue #6205).
  await runOneCycle(deps, 2, {
    enableSessionResume: false,
    prScanningEnabled: false,
  });

  assertEquals(
    invalidated[0],
    "o/a",
    "the slot that lost the race must invalidate the winner's cached issue list",
  );
});

// ============================================================================
// Host disk guard (Issue #226)
// ============================================================================

Deno.test("slot pool - host disk drops low during slot A's run: no slot claims again, the pool drains, running work finishes (Issue #226)", async () => {
  let low = false;
  let processed = 0;
  let now = 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => {
      errors.push(m);
    },
    logWarn: (m) => {
      warnings.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    checkHostDisk: () =>
      Promise.resolve(
        low
          ? {
            level: "low" as const,
            detail:
              "18.0 GB free (3.9%) of 460.0 GB, floor 46.0 GB — below the floor",
          }
          : { level: "ok" as const, detail: "200 GB free" },
      ),
    processIssue: async () => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      // The host fills while the first run is in flight.
      low = true;
      return { ok: true, value: { success: false } };
    },
  });
  await runCoreLoop({ ...config, maxConcurrentIssues: 3 }, deps);
  assert(
    processed <= 3,
    `processed ${processed} — a slot claimed with the host disk low`,
  );
  assertEquals(
    warnings.filter((m) => m.startsWith("[HOST_DISK_LOW]")).length,
    1,
    "the low disk is reported once, not once per slot",
  );
});

// ============================================================================
// Disposable-tier reclaim before the disk gate (Issue #242)
// ============================================================================

Deno.test("host disk low - the disposable tier is reclaimed first, and a healed host keeps claiming (Issue #242)", async () => {
  let now = 0;
  let reclaims = 0;
  let processed = 0;
  const logs: string[] = [];
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    log: (m) => logs.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    checkHostDisk: () =>
      Promise.resolve({
        level: "low" as const,
        detail: "18.0 GB free (3.9%) of 460.0 GB — below the floor",
      }),
    reclaimDiskSpace: () => {
      reclaims++;
      return Promise.resolve({
        bytesReclaimed: 11_811_160_064,
        detail: "side/data 4.2 GB in 3 dirs — host disk now ok",
        healed: true,
      });
    },
    processIssue: () => {
      processed++;
      now += config.runDurationSeconds * 400;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 1);

  assert(reclaims >= 1, "the reclaim must run before the gate stops claiming");
  assertEquals(processed, 1, "a healed host claims normally");
  assert(
    logs.some((m) => m.includes("reclaimed") && m.includes("Issue #242")),
    logs.join("\n"),
  );
});

Deno.test("host disk low - a reclaim that frees nothing still stops the cycle claiming (Issue #242)", async () => {
  let now = 0;
  let processed = 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => errors.push(m),
    logWarn: (m) => warnings.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    checkHostDisk: () =>
      Promise.resolve({
        level: "low" as const,
        detail: "18.0 GB free — below the floor",
      }),
    reclaimDiskSpace: () =>
      Promise.resolve({
        bytesReclaimed: 0,
        detail: "nothing disposable remains",
        healed: false,
      }),
    processIssue: () => {
      processed++;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 1);

  assertEquals(processed, 0, "a host still short must claim nothing");
  assertEquals(
    warnings.filter((m) => m.startsWith("[HOST_DISK_LOW]")).length,
    1,
    "the low disk is reported once per cycle",
  );
});

Deno.test("host disk low - a reclaim that throws is loud and the disk gate still holds (Issue #242)", async () => {
  let now = 0;
  let processed = 0;
  const errors: string[] = [];
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => errors.push(m),
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    checkHostDisk: () =>
      Promise.resolve({
        level: "low" as const,
        detail: "18.0 GB free — below the floor",
      }),
    reclaimDiskSpace: () => Promise.reject(new Error("du timed out")),
    processIssue: () => {
      processed++;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 1);

  assertEquals(processed, 0);
  assert(
    errors.some((m) =>
      m.includes("reclaim failed") && m.includes("du timed out")
    ),
    errors.join("\n"),
  );
});

Deno.test("slot pool - a work-volume fault surfaced during slot A's run stops every further claim (Issue #229)", async () => {
  let faulted = false;
  let processed = 0;
  let now = 0;
  const errors: string[] = [];
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    logError: (m) => {
      errors.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue(
      Array.from({ length: 9 }, (_, i) => issue(`o/r${i}`, i)),
    ),
    checkWorkVolumeFault: () =>
      faulted
        ? {
          faulted: true,
          detail: "fatal: Structure needs cleaning (git fetch)",
        }
        : { faulted: false, detail: "" },
    processIssue: async () => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      faulted = true;
      return { ok: true, value: { success: false } };
    },
  });
  await runCoreLoop({ ...config, maxConcurrentIssues: 3 }, deps);
  assert(
    processed <= 3,
    `processed ${processed} — a slot claimed on a faulted volume`,
  );
  assertEquals(
    errors.filter((m) => m.startsWith("[WORK_VOLUME_FAULT]")).length,
    1,
  );
});

/**
 * Per-claim write-repo allowlist wiring (Issue #183).
 *
 * `withWriteRepoAllowlistContext` existed (Issue #4175) but nothing in
 * production called it, so every slot fell through to the process-wide
 * default context and the claim that seeded second clobbered its sibling's
 * allowlist. These tests drive the real pool and let each claim seed the
 * allowlist exactly as `issue_worker.ts` does.
 */

/** Silence the security log and the audit journal for a test body. */
function withSilentAllowlistSinks(): void {
  _setWriteRepoAllowlistSinks({
    record: () => Promise.resolve({ ok: true, value: undefined as never }),
    log: () => undefined,
  });
}

/** Wait (bounded) until every concurrent claim has reached the barrier. */
async function awaitClaims(count: () => number, want: number): Promise<void> {
  for (let n = 0; n < 500 && count() < want; n++) {
    await new Promise((r) => setTimeout(r, 1));
  }
}

Deno.test("slot pool - two concurrent claims each seed their own write-repo allowlist (Issue #183)", async () => {
  withSilentAllowlistSinks();
  const allowedSeen = new Map<string, string[]>();
  const siblingRefused = new Map<string, boolean>();
  let seeded = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async (i) => {
      // What issue_worker.ts does on every claim.
      seedWriteRepoAllowlist(i.repo);
      seeded++;
      // Interleave: neither claim inspects its allowlist until the sibling
      // has seeded, which is exactly when a shared context clobbers.
      await awaitClaims(() => seeded, 2);
      allowedSeen.set(i.repo, listAllowedWriteRepos());
      const sibling = i.repo === "o/a" ? "o/b" : "o/a";
      let refused = false;
      try {
        await enforceGhWriteAllowlist([
          "issue",
          "comment",
          "1",
          "--repo",
          sibling,
          "--body",
          "x",
        ]);
      } catch (err) {
        refused = err instanceof WriteRepoBlockedError;
      }
      siblingRefused.set(i.repo, refused);
      resetWriteRepoAllowlist(); // issue_worker.ts's finally
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  try {
    await runOneCycle(deps, 2);
  } finally {
    _resetWriteRepoAllowlistSinks();
    resetWriteRepoAllowlist();
  }
  // Each claim sees ITS repo — the list the gh guard shim bakes into that
  // claim's agent — never the sibling's and never the union.
  assertEquals(allowedSeen.get("o/a"), ["o/a"]);
  assertEquals(allowedSeen.get("o/b"), ["o/b"]);
  assertEquals(siblingRefused.get("o/a"), true, "o/a may not write to o/b");
  assertEquals(siblingRefused.get("o/b"), true, "o/b may not write to o/a");
  // No claim seeded the process-wide default context.
  assertEquals(currentWriteRepoAllowlistContext().active, false);
  assertEquals(listAllowedWriteRepos(), []);
});

Deno.test("slot pool - a claim's heartbeat pin stays inside its own allowlist context (Issue #183/#3760)", async () => {
  withSilentAllowlistSinks();
  const pinVisibleToSibling = new Map<string, boolean>();
  const snapshot = new Map<string, string[]>();
  const ownRepoWritable = new Map<string, boolean>();
  let pinned = 0;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async (i) => {
      seedWriteRepoAllowlist(i.repo);
      pinWriteRepo(i.repo); // what startHeartbeat does
      pinned++;
      await awaitClaims(() => pinned, 2);
      const sibling = i.repo === "o/a" ? "o/b" : "o/a";
      pinVisibleToSibling.set(i.repo, isWriteRepoAllowed(sibling));
      // A reseed inside the claim clears `allowed`; the pin keeps the
      // claim's own repo writable for the heartbeat (Issue #3760).
      seedWriteRepoAllowlist("o/reseeded");
      ownRepoWritable.set(i.repo, isWriteRepoAllowed(i.repo));
      // What prepareGhGuardShim bakes for this claim's agent: the seeded
      // set only. Pins are worker-side by design, so a background writer's
      // repo never widens the agent's boundary.
      snapshot.set(i.repo, listAllowedWriteRepos());
      unpinWriteRepo(i.repo); // what stopHeartbeat does
      resetWriteRepoAllowlist();
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  try {
    await runOneCycle(deps, 2);
  } finally {
    _resetWriteRepoAllowlistSinks();
    resetWriteRepoAllowlist();
  }
  assertEquals(pinVisibleToSibling.get("o/a"), false, "o/b's pin leaked");
  assertEquals(pinVisibleToSibling.get("o/b"), false, "o/a's pin leaked");
  assertEquals(ownRepoWritable.get("o/a"), true, "o/a's pin was lost");
  assertEquals(ownRepoWritable.get("o/b"), true, "o/b's pin was lost");
  assertEquals(snapshot.get("o/a"), ["o/reseeded"]);
  assertEquals(snapshot.get("o/b"), ["o/reseeded"]);
});

Deno.test("slot pool - two concurrent claims each keep their own claimed-issue guard, shim and token target (Issue #5914)", async () => {
  withSilentAllowlistSinks();
  const stubDir = await Deno.makeTempDir({ prefix: "issue-5914-gh-stub-" });
  await writeExecutableScript(
    `${stubDir}/gh`,
    "#!/bin/bash\nprintf 'stub-gh-ok\\n'\n",
  );
  const guardSeen = new Map<string, string | undefined>();
  const targetSeen = new Map<string, string | undefined>();
  const shimStatus = new Map<string, string>();
  const shimHasOwnClaim = new Map<string, boolean>();
  const shimHasSiblingClaim = new Map<string, boolean>();
  const afterSiblingReset = new Map<string, string | undefined>();
  let seeded = 0;
  let aReset = false;
  let now = 0;
  const config = createDefaultRunCoreConfig();
  const deps = createMockDeps({
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: async (i) => {
      // What issue_worker.ts does on every claim.
      seedWriteRepoAllowlist(i.repo);
      seedClaimedIssueGuard(i.repo, i.issueNumber);
      seeded++;
      await awaitClaims(() => seeded, 2);
      const own = `${i.repo}#${i.issueNumber}`;
      const sibling = i.repo === "o/a" ? "o/b#2" : "o/a#1";
      const claim = claimedIssueGuard();
      guardSeen.set(
        i.repo,
        claim ? `${claim.repo}#${claim.issueNumber}` : undefined,
      );
      targetSeen.set(i.repo, agentRunTargetRepository());
      const outcome = await prepareGhGuardShim({
        ...Deno.env.toObject(),
        PATH: stubDir,
      });
      shimStatus.set(i.repo, outcome.status);
      if (outcome.status === "installed") {
        const wrapper = await Deno.readTextFile(outcome.shim.shimPath);
        shimHasOwnClaim.set(i.repo, wrapper.includes(own));
        shimHasSiblingClaim.set(i.repo, wrapper.includes(sibling));
        await outcome.shim.cleanup();
      }
      if (i.repo === "o/a") {
        resetClaimedIssueGuard(); // the first finisher's cleanup
        aReset = true;
      } else {
        for (let n = 0; n < 500 && !aReset; n++) {
          await new Promise((r) => setTimeout(r, 1));
        }
        const after = claimedIssueGuard();
        afterSiblingReset.set(
          i.repo,
          after ? `${after.repo}#${after.issueNumber}` : undefined,
        );
        resetClaimedIssueGuard();
      }
      resetWriteRepoAllowlist(); // issue_worker.ts's finally
      now += config.runDurationSeconds * 400;
      return { ok: true, value: { success: true } };
    },
  });
  try {
    await runOneCycle(deps, 2);
    // No claim seeded the process-wide default context.
    assertEquals(claimedIssueGuard(), undefined);
  } finally {
    _resetWriteRepoAllowlistSinks();
    resetWriteRepoAllowlist();
    resetClaimedIssueGuard();
    await Deno.remove(stubDir, { recursive: true });
  }
  // Each claim's guard, token target and shim are its own, never the sibling's.
  assertEquals(guardSeen.get("o/a"), "o/a#1");
  assertEquals(guardSeen.get("o/b"), "o/b#2");
  assertEquals(targetSeen.get("o/a"), "o/a");
  assertEquals(targetSeen.get("o/b"), "o/b");
  assertEquals(shimStatus.get("o/a"), "installed");
  assertEquals(shimStatus.get("o/b"), "installed");
  assertEquals(shimHasOwnClaim.get("o/a"), true, "o/a's shim lacks its claim");
  assertEquals(
    shimHasSiblingClaim.get("o/a"),
    false,
    "o/a's shim carries o/b's claim",
  );
  assertEquals(shimHasOwnClaim.get("o/b"), true, "o/b's shim lacks its claim");
  assertEquals(
    shimHasSiblingClaim.get("o/b"),
    false,
    "o/b's shim carries o/a's claim",
  );
  // o/a's reset must not clear o/b's claim.
  assertEquals(afterSiblingReset.get("o/b"), "o/b#2");
});

// ---------------------------------------------------------------------------
// Claim-runway floors, re-tuned for the untruncated regime (Issue #425)
// ---------------------------------------------------------------------------

Deno.test("slot pool #425 - a claim 20 minutes before the cycle deadline proceeds when the hard cap has hours left", async () => {
  // The acceptance case: a 3600 s execute budget is no longer truncated at the
  // cycle deadline (Issue #420), so 20 minutes of cycle runway with two hours
  // to the supervisor hard cap is a claim, not a deferral.
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  const twentyMinutesOut = cycleMs - 20 * 60 * 1000;
  let now = twentyMinutesOut;
  const claimed: number[] = [];
  const logs: string[] = [];

  const deps = createMockDeps({
    log: (m) => logs.push(m),
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    minClaimRunwaySeconds: 300,
    executeBudgetSeconds: 3600,
    claimHardCap: {
      ceilingMs: twentyMinutesOut + 2 * 3600 * 1000,
      windowSeconds: 10800,
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: (i) => {
      claimed.push(i.issueNumber);
      now = cycleMs + 1; // the claim carries the cycle past its deadline
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(claimed, [1], `the claim must be taken, got ${claimed}`);
  assert(
    !logs.some((m) => m.includes("stop reason=hard-cap")),
    `no slot may refuse this claim, got: ${logs.join(" | ")}`,
  );
});

Deno.test("slot pool #425 - zero hard-cap runway stops the slot with reason=hard-cap, and it is logged", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = cycleMs * 0.5;
  let claims = 0;
  const logs: string[] = [];

  const deps = createMockDeps({
    log: (m) => logs.push(m),
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    minClaimRunwaySeconds: 300,
    // The ceiling is already behind us: no runway at all, half a cycle early.
    claimHardCap: { ceilingMs: now - 60_000, windowSeconds: 10800 },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: () => {
      claims++;
      now = cycleMs + 1;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(claims, 0, "no claim may be taken past the hard-cap ceiling");
  const stop = logs.find((m) => m.includes("stop reason=hard-cap"));
  assert(
    stop !== undefined,
    `expected the stop line, got: ${logs.join(" | ")}`,
  );
  assertStringIncludes(stop!, "0s of runway left to the supervisor hard cap");
  assertStringIncludes(stop!, "300s claim floor");
});

Deno.test("slot pool #397 - past the cycle deadline the slot still stops with reason=deadline", async () => {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  let claims = 0;
  const logs: string[] = [];

  const deps = createMockDeps({
    log: (m) => logs.push(m),
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    minClaimRunwaySeconds: 300,
    // Hours of hard-cap runway: only the cycle deadline can stop this slot.
    claimHardCap: { ceilingMs: 3 * cycleMs, windowSeconds: 10800 },
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/b", 2)]),
    processIssue: () => {
      claims++;
      now = cycleMs + 1; // the first claim runs past the deadline
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 2);

  assert(claims >= 1, "the first claim is taken before the deadline");
  const stop = logs.find((m) => m.includes("stop reason=deadline"));
  assert(
    stop !== undefined,
    `expected the stop line, got: ${logs.join(" | ")}`,
  );
  assertStringIncludes(stop!, "reached the cycle deadline");
});

Deno.test("slot pool #425 - an issue with long-job evidence is claimed late in the cycle when the hard cap can host it", async () => {
  // The surviving justification for the #245 adaptive floor is the hard cap,
  // not the cycle deadline: with hours of cap runway the evidence no longer
  // defers anything.
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  const lateInCycle = cycleMs - 20 * 60 * 1000;
  let now = lateInCycle;
  const claimed: number[] = [];
  const logs: string[] = [];

  const deps = createMockDeps({
    log: (m) => logs.push(m),
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    minClaimRunwaySeconds: 300,
    executeBudgetSeconds: 3600,
    claimHardCap: {
      ceilingMs: lateInCycle + 2 * 3600 * 1000,
      windowSeconds: 10800,
    },
    gatherIssueClaimEvidence: () =>
      Promise.resolve({
        evidence: { preservedWip: true, previousExecuteTimeout: true },
      }),
    findNextIssue: issueQueue([issue("o/a", 222)]),
    processIssue: (i) => {
      claimed.push(i.issueNumber);
      now = cycleMs + 1;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 2);

  assertEquals(claimed, [222], `the long job must be claimed, got ${claimed}`);
  assert(
    !logs.some((m) => m.includes("adaptive floor")),
    `the adaptive floor must not defer here, got: ${logs.join(" | ")}`,
  );
});

Deno.test("slot pool #245/#425 - a long job is still deferred when the hard cap cannot host an execute", async () => {
  // The floor survives on its own justification: 900 s to the supervisor
  // ceiling genuinely cannot host a 3600 s execute, so the evidenced issue is
  // left and the slot takes the fresh candidate instead (the #219 rule).
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  let now = 0;
  const claimed: number[] = [];
  const logs: string[] = [];

  const deps = createMockDeps({
    log: (m) => logs.push(m),
    now: () => now,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    minClaimRunwaySeconds: 300,
    executeBudgetSeconds: 3600,
    claimHardCap: { ceilingMs: 900_000, windowSeconds: 10800 },
    gatherIssueClaimEvidence: (i) =>
      Promise.resolve({
        evidence: i.issueNumber === 222 ? { preservedWip: true } : {},
      }),
    findNextIssue: issueQueue([issue("o/a", 222), issue("o/b", 9)]),
    processIssue: (i) => {
      claimed.push(i.issueNumber);
      now = cycleMs + 1;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  });

  await runOneCycle(deps, 1);

  assert(
    !claimed.includes(222),
    `the long job must be deferred, got ${claimed}`,
  );
  assertEquals(
    claimed,
    [9],
    `the fresh candidate must be claimed, got ${claimed}`,
  );
  const skip = logs.find((m) => m.includes("adaptive floor"));
  assert(
    skip !== undefined,
    `expected the skip line, got: ${logs.join(" | ")}`,
  );
  assertStringIncludes(skip!, "hard-cap runway");
});

// ============================================================================
// A terminated agent's slot finishes its tail before the run ends (Issue #1815)
// ============================================================================

Deno.test("slot pool - a slot abandoned at the shutdown grace still finishes its release and callbacks before the run ends (Issue #1815)", async () => {
  // VibeCoder#1773: the run ended with a slot mid-agent; the agent was
  // terminated, the slot started its scheduled-release callbacks, and the
  // exit cleanup's descendant sweep killed them one second later. The
  // run-ending path must wait for the slot's tail.
  const events: string[] = [];
  const logs: string[] = [];
  const handlers: Record<string, () => void> = {};
  let now = 0;
  let clock: ReturnType<typeof setInterval> | undefined;
  let hangResolve: (() => void) | undefined;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    slotDrainGraceSeconds: 30,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      // The run-ending grace is the one wait that must give the tail a
      // moment of real time; every other sleep is the fake clock.
      return (ms ?? 0) >= 30_000
        ? new Promise<void>((r) => setTimeout(r, 200))
        : Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    // The run-ending termination (Issue #4369): here it "kills" the hung
    // agent, after which the slot runs its tail.
    terminateActiveAgentRuns: () => {
      events.push("agents terminated");
      hangResolve?.();
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/fast", 1), issue("o/hang", 2)]),
    processIssue: async (i) => {
      if (i.repo === "o/fast") {
        await new Promise((r) => setTimeout(r, 5));
        handlers["SIGTERM"]?.();
        clock = setInterval(() => {
          now += 31_000;
        }, 20);
        return { ok: true, value: { success: true } };
      }
      await new Promise<void>((r) => {
        hangResolve = r;
      });
      // The tail: what the release and the callbacks cost after the agent
      // is gone.
      await new Promise((r) => setTimeout(r, 30));
      events.push("tail done");
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 2);
  events.push("run returned");
  if (clock !== undefined) clearInterval(clock);

  assertEquals(events, ["agents terminated", "tail done", "run returned"]);
  assert(
    logs.some((l) =>
      l.includes("still finishing") && l.includes("Issue #1815")
    ),
    logs.filter((l) => l.includes("slot run")).join("\n"),
  );
  assertEquals(liveSlotRunCount(), 0);
});

Deno.test("slot pool - a slot abandoned at the shutdown grace whose tail outlives the grace is warned about, not logged as an error (Issue #5076)", async () => {
  // Pins: a tail that outlives the run-ending grace is reported at WARNING,
  // because the run carries on to its exit cleanup (Issue #5076).
  let tailDone = false;
  const warnings: string[] = [];
  const errorLines: string[] = [];
  const handlers: Record<string, () => void> = {};
  let now = 0;
  let clock: ReturnType<typeof setInterval> | undefined;
  let tailFinished!: () => void;
  const tailGate = new Promise<void>((r) => {
    tailFinished = r;
  });
  let hangResolve: (() => void) | undefined;
  const deps = createMockDeps({
    now: () => now,
    logWarn: (m) => {
      warnings.push(m);
    },
    logError: (m) => {
      errorLines.push(m);
    },
    slotDrainGraceSeconds: 30,
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      // The run-ending grace is the one wait that must give the tail a
      // moment of real time; every other sleep is the fake clock.
      return (ms ?? 0) >= 30_000
        ? new Promise<void>((r) => setTimeout(r, 200))
        : Promise.resolve();
    },
    addSignalListener: (signal, handler) => {
      handlers[signal] = handler;
    },
    // The run-ending termination (Issue #4369): here it "kills" the hung
    // agent, after which the slot runs its tail.
    terminateActiveAgentRuns: () => {
      hangResolve?.();
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/fast", 1), issue("o/hang", 2)]),
    processIssue: async (i) => {
      if (i.repo === "o/fast") {
        await new Promise((r) => setTimeout(r, 5));
        handlers["SIGTERM"]?.();
        clock = setInterval(() => {
          now += 31_000;
        }, 20);
        return { ok: true, value: { success: true } };
      }
      await new Promise<void>((r) => {
        hangResolve = r;
      });
      // The tail: what the release and the callbacks cost after the agent
      // is gone.
      await new Promise((r) => setTimeout(r, 600));
      tailDone = true;
      tailFinished();
      return { ok: true, value: { success: false } };
    },
  });
  await runOneCycle(deps, 2);
  // The run returned while the tail was still outstanding.
  const tailDoneAtReturn = tailDone;
  if (clock !== undefined) clearInterval(clock);

  // The tail outlives the 200ms grace, so the run returns first; await the
  // tail here so no timer or op leaks past the test.
  await tailGate;
  // Let the slot's own release run after its tail, then count it out.
  for (let i = 0; i < 100 && liveSlotRunCount() > 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assertEquals(tailDoneAtReturn, false);
  assertEquals(tailDone, true);
  assert(
    warnings.some((l) =>
      l.includes("still finishing after the") && l.includes("Issue #1815")
    ),
    warnings.join("\n"),
  );
  assert(
    !errorLines.some((l) => l.includes("still finishing after the")),
    errorLines.join("\n"),
  );
  assertEquals(liveSlotRunCount(), 0);
});

// ============================================================================
// The cycle that hits the quota still reports what it spent (Issue #1843)
// ============================================================================

Deno.test("slot pool - a cycle ending in the primary-rate-limit pause still logs its gh-call telemetry before the pause (Issue #1843)", async () => {
  const logs: string[] = [];
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/r0", 0), issue("o/r1", 1)]),
    processIssue: async (i) => {
      await new Promise((r) => setTimeout(r, 5));
      if (i.issueNumber === 0) {
        throw new Error("API rate limit exceeded for user ID 1");
      }
      return { ok: true, value: { success: false } };
    },
    getRateLimitReset: () => Promise.resolve(Math.floor(now / 1000) + 3600),
  });
  await runOneCycle(deps, 2);

  const pauseAt = logs.findIndex((l) =>
    l.startsWith("Primary rate limit hit mid-cycle")
  );
  const telemetryAt = logs.findIndex((l) => l.startsWith("gh-calls:"));
  assert(pauseAt >= 0, `no pause line: ${logs.join(" | ")}`);
  assert(telemetryAt >= 0, `no gh-calls line: ${logs.join(" | ")}`);
  assert(
    telemetryAt < pauseAt,
    "the cycle's telemetry is logged before the pause is announced",
  );
  assert(logs.some((l) => l.startsWith("gh-calls-by-priority:")));
  assert(logs.some((l) => l.startsWith("graphql-calls:")));
});

// ============================================================================
// A stale latch does not pause a run whose quota has reopened (Issue #1888)
// ============================================================================

Deno.test("slot pool - a rate-limit refusal with the GraphQL window reopened clears the latch and continues instead of pausing (Issue #1888)", async () => {
  const logs: string[] = [];
  let now = 0;
  let processed = 0;
  let resetConsulted = false;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([
      issue("o/r0", 0),
      issue("o/r1", 1),
      issue("o/r2", 2),
    ]),
    processIssue: async (i) => {
      processed++;
      await new Promise((r) => setTimeout(r, 5));
      if (i.issueNumber === 0) {
        throw new Error("API rate limit exceeded for user ID 1");
      }
      return { ok: true, value: { success: false } };
    },
    // The account holds a fresh window: the refusal was a boundary artefact.
    readGraphqlQuota: () =>
      Promise.resolve({ limit: 5000, remaining: 5000, reset: 3600 }),
    getRateLimitReset: () => {
      resetConsulted = true;
      return Promise.resolve(Math.floor(now / 1000) + 3600);
    },
  });
  await runOneCycle(deps, 2);

  assert(
    logs.some((l) => l.includes("GraphQL window has reopened")),
    `no reopened line: ${logs.join(" | ")}`,
  );
  assert(
    !logs.some((l) => l.startsWith("Primary rate limit hit mid-cycle")),
    "the run must not announce a pause it did not need",
  );
  assertEquals(resetConsulted, false, "no pause, so no reset lookup");
  // The loop went on to the remaining issues rather than exiting.
  assert(processed >= 3, `only ${processed} issue(s) processed`);
});

Deno.test("slot pool - a rate-limit refusal with the quota still spent pauses as before (Issue #1888)", async () => {
  const logs: string[] = [];
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    log: (m) => {
      logs.push(m);
    },
    sleep: (ms?: number) => {
      now += ms ?? 30_000;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/r0", 0), issue("o/r1", 1)]),
    processIssue: async (i) => {
      await new Promise((r) => setTimeout(r, 5));
      if (i.issueNumber === 0) {
        throw new Error("API rate limit exceeded for user ID 1");
      }
      return { ok: true, value: { success: false } };
    },
    readGraphqlQuota: () =>
      Promise.resolve({ limit: 5000, remaining: 0, reset: 3600 }),
    getRateLimitReset: () => Promise.resolve(Math.floor(now / 1000) + 3600),
  });
  await runOneCycle(deps, 2);
  assert(logs.some((l) => l.startsWith("Primary rate limit hit mid-cycle")));
  assert(!logs.some((l) => l.includes("GraphQL window has reopened")));
});

for (const slotCount of [1, 2]) {
  Deno.test(`slot count ${slotCount} - a claim that never settles does not hold the drain past the finish grace (Issue #4246)`, async () => {
    const start = 1_700_000_000_000;
    let now = start;
    const config = createDefaultRunCoreConfig();
    const finishMs = start + config.runFinishSeconds * 1000;
    const reserveMs = (config.claudeKillAfterSeconds + 120) * 1000;
    const drainAt = finishMs + reserveMs;
    const logs: string[] = [];
    const released: string[] = [];
    const callbacks: string[] = [];
    const cycles: string[] = [];
    const sleeps: number[] = [];
    let terminatedAt = 0;
    let clock: ReturnType<typeof setInterval> | undefined;
    let releaseHang: (() => void) | undefined;
    const hung = new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
    const deps = createMockDeps({
      now: () => now,
      log: (message: string) => logs.push(message),
      logError: (message: string) => logs.push(message),
      // Record every wait. The finish grace is the drain's bound; the
      // end-of-run tail must not add the default 300 s slot grace on top
      // (Issue #4246). A no-op sleep would hide that second wait.
      sleep: (ms?: number) => {
        sleeps.push(ms ?? 0);
        return Promise.resolve();
      },
      runCycleCallback: () => {
        cycles.push("heartbeat");
        return Promise.resolve();
      },
      runIssueCallbacks: (run) => {
        callbacks.push(run.result);
        return Promise.resolve();
      },
      terminateActiveAgentRuns: () => {
        terminatedAt = now;
        return Promise.resolve();
      },
      findNextIssue: issueQueue([issue("o/hang", 2)]),
      releaseClaim: (repo, n) => {
        released.push(`${repo}#${n}`);
        return Promise.resolve();
      },
      processIssue: () => {
        clock = setInterval(() => {
          now = now < finishMs ? finishMs : drainAt;
        }, 15);
        return hung.then(() => ({
          ok: true as const,
          value: { success: true },
        }));
      },
    });
    let guardTimer: ReturnType<typeof setTimeout> | undefined;
    const run = runCoreLoop(
      // PR scans off: the test needs its slots to move in step (Issue #6205).
      { ...config, maxConcurrentIssues: slotCount, prScanningEnabled: false },
      deps,
    );
    try {
      const result = await Promise.race([
        run,
        new Promise<never>((_resolve, reject) => {
          guardTimer = setTimeout(
            () =>
              reject(new Error("finish drain did not release the hung claim")),
            1500,
          );
        }),
      ]);
      assertEquals(
        logs.some((line) => line.includes("failed-once")),
        false,
      );
      assert(
        logs.some((line) =>
          line.includes("Run duration complete. Exiting for refresh.")
        ),
        logs.join("\n"),
      );
      assert(
        logs.some((line) =>
          line.includes("Abandoned at the finish deadline: o/hang#2")
        ),
        logs.join("\n"),
      );
      assert(terminatedAt > 0 && terminatedAt <= drainAt);
      assert(released.includes("o/hang#2"));
      assert(cycles.includes("heartbeat"));
      assert(callbacks.includes("success"));
      assertEquals(result.exitReason, "Run duration expired");
      // The default tail grace is 300 s. Once the finish grace has elapsed
      // that wait must be zero, so the exit is not one slot grace later.
      assert(
        logs.some((line) =>
          line.includes("still finishing — waiting up to 0s")
        ),
        logs.join("\n"),
      );
      assertEquals(
        sleeps.filter((ms) => ms >= 300_000),
        [],
        `tail wait held the exit past the finish grace: ${sleeps.join(",")}`,
      );
    } finally {
      if (guardTimer !== undefined) clearTimeout(guardTimer);
      if (clock !== undefined) clearInterval(clock);
      releaseHang?.();
      await hung.catch(() => {});
      await run.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      resetRunTimelineForTests();
    }
  });
}

Deno.test("slot pool - the finish deadline checkpoints, releases, and the next scan resumes the WIP branch (Issue #4246)", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  const config = createDefaultRunCoreConfig();
  const finishMs = start + config.runFinishSeconds * 1000;
  const logs: string[] = [];
  const released: string[] = [];
  const callbacks: string[] = [];
  const cycles: string[] = [];
  const pushes: string[] = [];
  let terminated = false;
  let clock: ReturnType<typeof setInterval> | undefined;
  const wipBranch = "issue-2-hang";
  const deps = createMockDeps({
    now: () => now,
    log: (message: string) => logs.push(message),
    logError: (message: string) => logs.push(message),
    sleep: (ms?: number) => {
      now += ms ?? config.runDurationSeconds * 1000;
      return Promise.resolve();
    },
    runCycleCallback: () => {
      cycles.push("heartbeat");
      return Promise.resolve();
    },
    runIssueCallbacks: (run) => {
      callbacks.push(`${run.repo}#${run.issueNumber}:${run.result}`);
      return Promise.resolve();
    },
    terminateActiveAgentRuns: () => {
      terminated = true;
      return Promise.resolve();
    },
    findNextIssue: issueQueue([issue("o/hang", 2)]),
    releaseClaim: (repo, n) => {
      released.push(`${repo}#${n}`);
      return Promise.resolve();
    },
    processIssue: async () => {
      clock = setInterval(() => {
        now = finishMs;
      }, 15);
      await new Promise<void>((resolve) => {
        const wait = setInterval(() => {
          if (terminated) {
            clearInterval(wait);
            resolve();
          }
        }, 10);
      });
      const handle = startWipCheckpoints({
        repoPath: "/repo",
        branchName: wipBranch,
        deps: {
          currentBranch: () => Promise.resolve(wipBranch),
          commitAndPush: (branch, message) => {
            pushes.push(`${branch} ${message}`);
            return Promise.resolve({
              ok: true,
              value: {
                committedNewChanges: true,
                commitsPushed: 1,
                finalUnpushedCount: 0,
                finalUnpushedSource: "remote-head",
              },
            });
          },
        },
      });
      try {
        await handle.runNow();
      } finally {
        handle.stop();
      }
      if (clock !== undefined) clearInterval(clock);
      return { ok: true, value: { success: true } };
    },
  });
  try {
    const first = await runCoreLoop(
      { ...config, maxConcurrentIssues: 2 },
      deps,
    );
    assert(
      logs.some((line) =>
        line.includes("Run duration complete. Exiting for refresh.")
      ),
      logs.join("\n"),
    );
    assertEquals(first.exitReason, "Run duration expired");
    assert(pushes.some((line) => line.startsWith(`${wipBranch} `)));
    assert(released.includes("o/hang#2"));
    assert(cycles.includes("heartbeat"));
    assert(callbacks.includes("o/hang#2:success"));
    assertEquals(logs.some((line) => line.includes("failed-once")), false);

    let resumed: string | null = null;
    const secondStart = finishMs + 10_000;
    now = secondStart;
    const second = createMockDeps({
      now: () => now,
      log: () => {},
      sleep: (ms?: number) => {
        now += ms ?? 2_000;
        return Promise.resolve();
      },
      findNextIssue: issueQueue([issue("o/hang", 2)]),
      releaseClaim: (repo, n) => {
        released.push(`again ${repo}#${n}`);
        return Promise.resolve();
      },
      processIssue: async () => {
        const outcome = await resumeIssueBranch({
          issueNumber: 2,
          baseBranch: "main",
          gitOptions: { cwd: "/repo" },
        }, {
          listRemoteIssueBranches: () =>
            Promise.resolve({
              ok: true,
              value: [{ branch: wipBranch, sha: "abc123" }],
            }),
          orderBranchesByRecency: (branches) => Promise.resolve([...branches]),
          countCommitsAhead: () => Promise.resolve({ ok: true, value: 1 }),
          resumeFeatureBranchFromRemote: () =>
            Promise.resolve({ ok: true, value: true }),
        });
        resumed = outcome.branch;
        now = secondStart + 2_000;
        return { ok: true, value: { success: true } };
      },
    });
    await runCoreLoop({
      ...config,
      maxConcurrentIssues: 1,
      runDurationSeconds: 1,
      runFinishSeconds: 2,
    }, second);
    assertEquals(resumed, wipBranch);
    assert(released.includes("again o/hang#2"));
  } finally {
    if (clock !== undefined) clearInterval(clock);
    resetRunTimelineForTests();
  }
});

// ---------------------------------------------------------------------------
// Issue #5544 — a slot that will not claim again skips the probe and back-off
// ---------------------------------------------------------------------------

const SLOT_PROBE_LATENCY_MS = 5_000;

/**
 * One slot of failing claims on a clock that advances only by the waits taken:
 * `sleep` adds its duration and the auth probe takes `SLOT_PROBE_LATENCY_MS`.
 * The second failure ends at `afterSecondFailure`; a third ends the cycle.
 */
function failureBackoffPool(afterSecondFailure: "past" | "inside") {
  const config = createDefaultRunCoreConfig();
  const cycleMs = config.runDurationSeconds * 1000;
  const backoffMs = config.sleepInterval * 1000;
  const claimStarts: number[] = [];
  const claimEnds: number[] = [];
  let now = 0;
  const deps = createMockDeps({
    now: () => now,
    slotCeiling: { effectiveSlots: () => Promise.resolve(1) },
    findNextIssue: issueQueue([
      issue("o/a", 1),
      issue("o/b", 2),
      issue("o/c", 3),
      issue("o/d", 4),
    ]),
    processIssue: () => {
      claimStarts.push(now);
      const n = claimStarts.length;
      if (n === 2) now = afterSecondFailure === "past" ? cycleMs + 1 : 1000;
      if (n >= 3) now = cycleMs + 1;
      claimEnds.push(now);
      return Promise.resolve({ ok: true, value: { success: false } });
    },
    sleep: (ms?: number) => {
      now += ms ?? 0;
      return Promise.resolve();
    },
    recheckAgentAuth: () => {
      now += SLOT_PROBE_LATENCY_MS;
      return Promise.resolve({ authFailed: false });
    },
  });
  return { deps, claimStarts, claimEnds, backoffMs, cycleMs, clock: () => now };
}

Deno.test("slot pool - a slot whose pool will not claim again spends no probe or back-off time (Issue #5544)", async () => {
  const { deps, claimStarts, cycleMs, clock } = failureBackoffPool("past");

  await runOneCycle(deps, 2);

  assertEquals(claimStarts.length, 2, "no claim after the deadline");
  assertEquals(
    clock(),
    cycleMs + 1,
    "no probe or back-off time may elapse once the deadline has passed",
  );
});

Deno.test("slot pool - a slot that will claim again waits the back-off before its next claim (Issue #5544)", async () => {
  const { deps, claimStarts, claimEnds, backoffMs } = failureBackoffPool(
    "inside",
  );

  await runOneCycle(deps, 2);

  assertEquals(claimStarts.length, 3, "the streak still reaches a third claim");
  const gapMs = (claimStarts[2] ?? NaN) - (claimEnds[1] ?? NaN);
  assert(
    gapMs >= backoffMs,
    `the third claim started ${gapMs}ms after the second ended; ` +
      `the back-off is ${backoffMs}ms`,
  );
});

// ============================================================================
// Change requests before new issues (Issue #6205)
// ============================================================================

/** A two-slot pool whose PR feedback pass services PRs through a real lease. */
function feedbackHarness(prs: string[]) {
  const config = createDefaultRunCoreConfig();
  const registry = new InFlightRepoRegistry();
  const state = { now: 0, scans: 0 };
  /** What the slots did, in order; the maintenance lane's work is left out. */
  const order: string[] = [];
  const waiting = [...prs];
  const deps = createMockDeps({
    now: () => state.now,
    sleep: (ms?: number) => {
      state.now += ms ?? 30_000;
      return Promise.resolve();
    },
    inFlightRepos: registry,
    findAndProcessPrFeedback: async () => {
      state.scans++;
      const repo = waiting[0];
      if (!repo) return { ok: true, value: { processed: false } };
      const lease = acquireMaintenanceRepoLease(repo, 77, { reserve: true });
      if (!lease) {
        order.push(`refused ${repo}`);
        return { ok: true, value: { processed: false } };
      }
      try {
        waiting.shift();
        const hold = registry.holds().find((h) => h.maintenance)!;
        order.push(`${hold.slotId === "m1" ? "lane" : "slot"} fixes ${repo}`);
        await new Promise((r) => setTimeout(r, 1));
        state.now += 120_000;
        return { ok: true, value: { processed: true } };
      } finally {
        lease.release();
      }
    },
  });
  return { config, registry, state, order, waiting, deps };
}

Deno.test("slot pool - a change request that arrives during a run is serviced before the slot's next issue (Issue #6205)", async () => {
  const h = feedbackHarness([]);
  const issues = issueQueue([issue("o/a", 1), issue("o/a", 2)]);
  await runOneCycle({
    ...h.deps,
    findNextIssue: issues,
    processIssue: async (i) => {
      h.order.push(`issue ${i.issueNumber}`);
      await new Promise((r) => setTimeout(r, 1));
      h.state.now += 10 * 60_000;
      // The reviewer asks for changes once the lane has had its turn.
      if (i.issueNumber === 1) h.waiting.push("o/pr");
      return { ok: true, value: { success: true } };
    },
  }, 2);
  assertEquals(h.order, ["issue 1", "slot fixes o/pr", "issue 2"]);
});

Deno.test("slot pool - a change request in a leased repository neither stops nor reserves against a slot's claim (Issue #6205)", async () => {
  const h = feedbackHarness(["o/busy"]);
  // A sibling's run holds the repository for the whole test.
  h.registry.tryAcquire("o/busy", 9, "s9", { milestone: "v1" });
  const reserved: number[] = [];
  await runOneCycle({
    ...h.deps,
    findNextIssue: issueQueue([issue("o/a", 1), issue("o/a", 2)]),
    processIssue: async (i) => {
      h.order.push(`issue ${i.issueNumber}`);
      await new Promise((r) => setTimeout(r, 1));
      h.state.now += 10 * 60_000;
      // The lane's own refusal reserved it; the slots' must not refresh that.
      h.registry.releaseReservation("o/busy", 77);
      reserved.push(h.registry.reservations().length);
      return { ok: true, value: { success: true } };
    },
  }, 2);
  assertEquals(h.order.filter((l) => l.startsWith("issue")), [
    "issue 1",
    "issue 2",
  ]);
  assert(h.order.filter((l) => l === "refused o/busy").length >= 2);
  assertEquals(h.registry.reservations(), []);
  assertEquals(reserved, [0, 0]);
});

Deno.test("slot pool - idle slots look for change requests at most once per rescan interval (Issue #6205)", async () => {
  const h = feedbackHarness([]);
  // Keep a repository held, so idle slots re-scan until the deadline.
  h.registry.tryAcquire("o/busy", 9, "s9");
  let issueScans = 0;
  await runOneCycle(
    {
      ...h.deps,
      findNextIssue: () => {
        issueScans++;
        return Promise.resolve({ ok: true, value: null });
      },
    },
    2,
    { sleepInterval: 30 },
  );
  const most = Math.ceil(
    h.config.runDurationSeconds * 1000 / SLOT_PR_FEEDBACK_RESCAN_MS,
  );
  assert(issueScans > most + 2, `only ${issueScans} issue scans`);
  // One more for the maintenance lane's own pass.
  assert(h.state.scans <= most + 1, `${h.state.scans} feedback scans`);
  assert(h.state.scans >= 3, `${h.state.scans} feedback scans`);
});

Deno.test("slot pool - a pass that reports work without running an agent does not spin the slot (Issue #6205)", async () => {
  const h = feedbackHarness([]);
  let scans = 0;
  const claimed: number[] = [];
  await runOneCycle({
    ...h.deps,
    findAndProcessPrFeedback: () => {
      scans++;
      return Promise.resolve({ ok: true, value: { processed: true } });
    },
    findNextIssue: issueQueue([issue("o/a", 1)]),
    processIssue: (i) => {
      claimed.push(i.issueNumber);
      h.state.now += h.config.runDurationSeconds * 1000;
      return Promise.resolve({ ok: true, value: { success: true } });
    },
  }, 2);
  assertEquals(claimed, [1]);
  assert(scans <= 3, `${scans} feedback scans`);
});

Deno.test("slot pool - with PR scanning off no slot looks for change requests (Issue #6205)", async () => {
  const h = feedbackHarness(["o/pr"]);
  await runOneCycle(
    { ...h.deps, findNextIssue: issueQueue([issue("o/a", 1)]) },
    2,
    { prScanningEnabled: false },
  );
  assertEquals(h.state.scans, 0);
});
