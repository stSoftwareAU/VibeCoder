import {
  createDefaultRunCoreConfig,
  type RunCoreDeps,
} from "../../lib/run_core.ts";

/** Create a mock RunCoreDeps for testing. */
export function createMockRunCoreDeps(
  overrides?: Partial<RunCoreDeps>,
): RunCoreDeps {
  const callLog: string[] = [];

  return {
    log: (_msg: string) => {},
    logError: (_msg: string) => {},
    logTiming: (_op: string, _dur: number) => {},
    logWorkerSummary: (_processed: number, _dur: number) => {},

    // PID management
    checkPidFile: () => Promise.resolve({ canProceed: true, message: "OK" }),
    claimPidFile: () => Promise.resolve(),
    releasePidFile: () => Promise.resolve(),

    // Initialisation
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

    // Health checks
    checkClaudeHealth: () =>
      Promise.resolve({ ok: true, value: { healthy: true } }),
    checkGhAuth: () => Promise.resolve({ ok: true, value: { valid: true } }),

    // Priority handlers
    findAndProcessPrFeedback: () => {
      callLog.push("pr-feedback");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessSpellingFailure: () => {
      callLog.push("spelling");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessCiFailure: () => {
      callLog.push("ci-failure");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    updateOpenPrBranches: () => {
      callLog.push("update-branches");
      return Promise.resolve({ ok: true, value: undefined });
    },
    nudgeStalledCi: () => {
      callLog.push("nudge-ci");
      return Promise.resolve({ ok: true, value: undefined });
    },
    ensureAutoMerge: () => {
      callLog.push("auto-merge");
      return Promise.resolve({ ok: true, value: undefined });
    },
    cleanupMergedBranches: () => {
      callLog.push("cleanup-merged");
      return Promise.resolve({ ok: true, value: undefined });
    },
    closeIssuesForMergedPrs: () => {
      callLog.push("close-issues");
      return Promise.resolve({ ok: true, value: undefined });
    },
    recoverAssignedWithClosedPr: () => {
      callLog.push("recover-assigned");
      return Promise.resolve({ ok: true, value: undefined });
    },
    syncMilestoneBranches: () => {
      callLog.push("milestone-sync");
      return Promise.resolve({ ok: true, value: undefined });
    },
    checkMilestoneCompletions: () => {
      callLog.push("milestones");
      return Promise.resolve({ ok: true, value: undefined });
    },
    findAndProcessRefinement: () => {
      callLog.push("refinement");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessGrillMe: () => {
      callLog.push("grill-me");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessQuestion: () => {
      callLog.push("question");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },
    findAndProcessPlanning: () => {
      callLog.push("planning");
      return Promise.resolve({ ok: true, value: { processed: false } });
    },

    // Stale workflow detection (Priority 1.9)
    scanStaleWorkflowIssues: (_opts) => {
      callLog.push("stale-workflow");
      return Promise.resolve({ ok: true, value: undefined });
    },

    // Issue scanning (Priority 2)
    findNextIssue: () => Promise.resolve({ ok: true, value: null }),
    processIssue: () => Promise.resolve({ ok: true, value: { success: true } }),

    // Failure tracking
    trackFailure: () => Promise.resolve(),
    resetFailures: () => Promise.resolve(),
    shouldExitOnFailures: () => Promise.resolve(false),
    recordIssueCooldown: () => Promise.resolve(),

    // Circuit breaker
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

    // Repo failure tracking
    resetRepoFailures: () => Promise.resolve(),
    recordRepoFailure: () => Promise.resolve(),
    recordRepoSuccess: () => Promise.resolve(),

    // Crash handling
    sendCrashNotification: () => Promise.resolve(),
    clearHeartbeat: () => Promise.resolve(),
    cleanupInProgressIssue: () => Promise.resolve(),

    // Status
    setStatusIdle: () => Promise.resolve(),
    setStatusWorking: () => Promise.resolve(),
    setStatusSuccess: () => Promise.resolve(),
    setStatusFailure: () => Promise.resolve(),
    resetWindowTitle: () => {},

    // Signal handling
    addSignalListener: () => {},
    removeSignalListener: () => {},

    // Fault tolerance observability
    writeFaultToleranceSummary: () => Promise.resolve(),

    // Misc
    touchPidFile: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
    now: () => Date.now(),

    // Expose call log for testing
    _callLog: callLog,

    ...overrides,
  };
}
