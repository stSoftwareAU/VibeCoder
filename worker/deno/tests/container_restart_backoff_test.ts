/**
 * Tests for the container restart backoff and GitHub escalation (Issue #4072).
 *
 * The supervisor treats the container as disposable: a crashed container is
 * recovered by re-invoking the launcher. These tests pin the self-healing
 * behaviour that stops that recovery becoming a restart storm and stops a
 * permanently broken host disappearing into a local log:
 *
 *   - backoff grows across consecutive failures and resets after a success;
 *   - each recovery lands in the `self-heal-summary` output;
 *   - escalation fires at the consecutive-failure threshold and is then
 *     rate-limited by the existing crash-notification cooldown;
 *   - the failure phase (runtime detection, image build, container start,
 *     worker run) is carried into the escalation message, with a failed image
 *     build escalating earlier than a failed worker run;
 *   - `loop.sh` actually asks for the backoff and sleeps it;
 *   - a quota pause is recorded as the scheduled outcome it is, on a fixed
 *     re-probe cadence, and never as a failure (Issue #342);
 *   - a run stopped by a signal is recorded as a stop: counted neither up nor
 *     down, escalating nothing, while the supervisor's own deadline kill stays
 *     a failure (Issue #1072);
 *   - a launch stopped because this host's one worker is already running is
 *     the design invariant of Issue #26 holding, not a fault: the streak
 *     resets, the wait is the base cadence, and nothing escalates however
 *     many times the scheduler fires (Issue #1056).
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildContainerEscalationParams,
  classifyLauncherOutcome,
  computeBackoffSeconds,
  computeQuotaPauseSleepSeconds,
  CONTAINER_RESTART_DEFAULTS,
  type ContainerRestartConfig,
  type ContainerRestartOutcome,
  describeFailurePhase,
  escalationThresholdFor,
  loadContainerRestartState,
  recordContainerRestartOutcome,
  resolveContainerRestartConfig,
  resolveFailurePhase,
  resolveInFlightIssue,
  SUPERVISOR_DEADLINE_EXIT_CODES,
} from "../lib/container_restart_backoff.ts";
import { ANOTHER_WORKER_RUNNING_EXIT } from "../commands/container_reap.ts";
import {
  consumeQuotaPauseMarker,
  QUOTA_PAUSE_EXIT_STATUS,
  type QuotaPauseMarker,
  writeQuotaPauseMarker,
} from "../lib/quota_pause.ts";
import {
  consumeLaunchTerminationMarker,
  type LaunchTerminationMarker,
  launchTerminationMarkerPath,
  writeLaunchTerminationMarker,
} from "../lib/launcher_termination.ts";
import {
  containerRestartBackoffCommand,
  resolveQuotaPauseSleepSeconds,
} from "../commands/container_restart_backoff.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  buildCrashMessage,
  type CrashNotificationConfig,
  type CrashNotificationParams,
} from "../lib/crash_notification.ts";
import { summariseSelfHealEvents } from "../lib/self_heal_events.ts";
import { EXTENSION_START_ABORT_EXIT_STATUS } from "../lib/container_extension_start.ts";
import { ROOT_FS_FAULT_EXIT_STATUS } from "../lib/root_filesystem_fault.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import { explainExitStatus } from "../lib/launcher_failure_evidence.ts";
import {
  type FakeRestartHelper,
  fakeRestartHelper,
} from "./support/restart_helper.ts";
import { EGRESS_SELFCHECK_EXIT_STATUS } from "../lib/egress_selfcheck.ts";

const TEST_FILE_PATH = new URL(import.meta.url).pathname;
const REPO_ROOT = TEST_FILE_PATH.replace(/\/worker\/deno\/tests\/[^/]+$/, "");
const join = (...parts: string[]): string => parts.join("/");

/** An escalation the program sent through the crash channel. */
interface RecordedEscalation {
  config: CrashNotificationConfig;
  params: CrashNotificationParams;
}

interface Harness {
  workDir: string;
  crashConfig: CrashNotificationConfig;
  /** The helper the program asks; its crash channel always delivers. */
  fake: FakeRestartHelper;
  escalations: RecordedEscalation[];
  cleanup: () => Promise<void>;
}

async function setupHarness(): Promise<Harness> {
  const workDir = await Deno.makeTempDir({ prefix: "vibe_restart_backoff_" });
  return {
    workDir,
    fake: fakeRestartHelper(workDir),
    crashConfig: {
      workerName: "test-worker",
      cooldownSeconds: 600,
      logTailMaxBytes: 50000,
      stateDir: join(workDir, "state"),
    },
    escalations: [],
    cleanup: async () => {
      try {
        await Deno.remove(workDir, { recursive: true });
      } catch { /* best-effort */ }
    },
  };
}

/** Short-cycle config so tests do not depend on production defaults. */
const FAST_CONFIG: Partial<ContainerRestartConfig> = {
  baseSleepSeconds: 10,
  maxBackoffSeconds: 100,
  escalationThreshold: 3,
  imageBuildEscalationThreshold: 2,
  quotaPauseSleepSeconds: 50,
};

/** Record one launcher outcome against a harness, capturing escalations. */
async function record(
  harness: Harness,
  exitStatus: number,
  phaseMarker: string | null,
  overrides: Partial<ContainerRestartConfig> = FAST_CONFIG,
  quotaPause: QuotaPauseMarker | null = null,
  terminated: LaunchTerminationMarker | null = null,
) {
  // An issue in flight whose comment posts, and no cooldown, so every
  // escalation the program sends is seen.
  await harness.fake.queue("issue-comment", [{ delivered: true }]);
  const before = (await harness.fake.calls("issue-comment")).length;
  const outcome = await recordContainerRestartOutcome({
    workDir: harness.workDir,
    exitStatus,
    phaseMarker,
    quotaPause,
    terminated,
    config: overrides,
    crashConfig: { ...harness.crashConfig, cooldownSeconds: 0 },
    repo: "acme/app",
    issueNumber: 12,
    helper: harness.fake.helper,
  });
  for (
    const call of (await harness.fake.calls("issue-comment")).slice(before)
  ) {
    harness.escalations.push({
      config: call.request.config as CrashNotificationConfig,
      params: call.request.params as CrashNotificationParams,
    });
  }
  return outcome;
}

/** The harness's helper, with the pool answering `budget` once. */
async function answering(
  fake: FakeRestartHelper,
  budget: boolean,
): Promise<FakeRestartHelper["helper"]> {
  await fake.queue("pool-budget", [{ anotherTokenHasBudget: budget }]);
  return fake.helper;
}

// ---------------------------------------------------------------------------
// One worker per host is not a failure (Issues #26, #1056)
// ---------------------------------------------------------------------------

Deno.test("classifyLauncherOutcome - one worker per host is a by-design stop, not a crash (Issue #1056)", async () => {
  assertEquals(
    await classifyLauncherOutcome(ANOTHER_WORKER_RUNNING_EXIT),
    "another_worker_running",
  );
  // Only that status. The neighbouring ones stay exactly what they were, so
  // the new class cannot swallow a real fault.
  assertEquals(await classifyLauncherOutcome(1), "failure");
  assertEquals(await classifyLauncherOutcome(3), "failure");
  assertEquals(await classifyLauncherOutcome(5), "failure");
  // A clean run is still a clean run, and a declared pause still wins.
  assertEquals(await classifyLauncherOutcome(0), "success");
  assertEquals(
    await classifyLauncherOutcome(ANOTHER_WORKER_RUNNING_EXIT, quotaMarker()),
    "quota_pause",
  );
});

Deno.test("recordContainerRestartOutcome - a host whose worker is already running never escalates (Issue #1056)", async () => {
  const harness = await setupHarness();
  try {
    // The scheduler fires far more often than the escalation threshold, which
    // is exactly the live case: a long cycle under a short cron interval.
    const outcomes: ContainerRestartOutcome[] = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push(
        await record(harness, ANOTHER_WORKER_RUNNING_EXIT, "runtime_detection"),
      );
    }

    for (const outcome of outcomes) {
      assertEquals(outcome.kind, "another_worker_running");
      assertEquals(outcome.phase, null);
      assertEquals(outcome.consecutiveFailures, 0);
      assertEquals(outcome.escalated, false);
      assertEquals(outcome.recovered, false);
      // The base cadence, never a doubling ladder: waiting longer does not
      // make the running worker finish any sooner.
      assertEquals(outcome.backoffSeconds, FAST_CONFIG.baseSleepSeconds);
    }

    assertEquals(harness.escalations.length, 0);
    const state = await loadContainerRestartState(harness.workDir);
    assertEquals(state.consecutiveFailures, 0);
    assertEquals(state.lastPhase, null);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - the by-design stop clears a streak and is visible, without claiming a recovery (Issue #1056)", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, 17, "container_run");
    await record(harness, 17, "container_run");

    const stopped = await record(
      harness,
      ANOTHER_WORKER_RUNNING_EXIT,
      "runtime_detection",
    );
    assertEquals(stopped.consecutiveFailures, 0);
    assertEquals(stopped.recovered, false);

    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const actions = summary.recent.map((e) => e.action);
    assert(
      actions.includes("another_worker_running"),
      `the stop must be visible to operators, got: ${actions.join(", ")}`,
    );
    assertEquals(actions.includes("escalated"), false);
    assertEquals(actions.includes("recovered"), false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a genuine crash after a by-design stop still backs off (Issue #1056)", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, ANOTHER_WORKER_RUNNING_EXIT, "runtime_detection");

    // The change must not be satisfiable by never escalating: a real failure
    // on the next run counts from one and climbs as it always did.
    const crash = await record(harness, 1, "image_build");
    assertEquals(crash.kind, "failure");
    assertEquals(crash.phase, "image_build");
    assertEquals(crash.consecutiveFailures, 1);
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// A read-only root filesystem relaunches promptly (Issue #3179)
// ---------------------------------------------------------------------------

Deno.test("classifyLauncherOutcome - a root-filesystem fault is its own kind (Issue #3179)", async () => {
  assertEquals(
    await classifyLauncherOutcome(ROOT_FS_FAULT_EXIT_STATUS),
    "root_fs_fault",
  );
  // The neighbours are untouched, and a declared pause still wins.
  assertEquals(await classifyLauncherOutcome(73), "failure");
  assertEquals(
    await classifyLauncherOutcome(QUOTA_PAUSE_EXIT_STATUS),
    "quota_pause",
  );
  assertEquals(
    await classifyLauncherOutcome(ROOT_FS_FAULT_EXIT_STATUS, quotaMarker()),
    "quota_pause",
  );
});

Deno.test("recordContainerRestartOutcome - a root-filesystem fault relaunches at the base cadence, never the grown backoff (Issue #3179)", async () => {
  const harness = await setupHarness();
  try {
    // Two genuine crashes first, so an ordinary failure would now wait 40s.
    await record(harness, 17, "container_run");
    await record(harness, 17, "container_run");

    const outcome = await record(
      harness,
      ROOT_FS_FAULT_EXIT_STATUS,
      "container_run",
    );
    assertEquals(outcome.kind, "root_fs_fault");
    assertEquals(outcome.backoffSeconds, FAST_CONFIG.baseSleepSeconds);
    // Still a host fault on the streak, so a host that keeps faulting is
    // escalated to its operator rather than relaunched quietly for ever.
    assertEquals(outcome.phase, "worker_run");
    assertEquals(outcome.consecutiveFailures, 3);
    assertEquals(outcome.escalated, true);
    assertStringIncludes(
      harness.escalations[0]!.params.logTail,
      "root filesystem",
    );

    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const actions = summary.recent.map((e) => e.action);
    assert(
      actions.includes("root_fs_fault"),
      `the fault must be named in the self-heal log, got: ${
        actions.join(", ")
      }`,
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a single root-filesystem fault does not escalate (Issue #3179)", async () => {
  const harness = await setupHarness();
  try {
    const outcome = await record(
      harness,
      ROOT_FS_FAULT_EXIT_STATUS,
      "container_run",
    );
    assertEquals(outcome.consecutiveFailures, 1);
    assertEquals(outcome.escalated, false);
    assertEquals(harness.escalations.length, 0);
    // A clean run afterwards is a recovery: the fresh container healed it.
    const healed = await record(harness, 0, "container_run");
    assertEquals(healed.recovered, true);
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Phase resolution
// ---------------------------------------------------------------------------

Deno.test("resolveFailurePhase - names the phase the launcher reached", async () => {
  assertEquals(
    await resolveFailurePhase("runtime_detection", 1),
    "runtime_detection",
  );
  assertEquals(await resolveFailurePhase("image_build", 9), "image_build");
  // The runtime CLI's own "could not start" codes are a container start
  // failure, not a worker failure.
  assertEquals(
    await resolveFailurePhase("container_run", 125),
    "container_start",
  );
  assertEquals(
    await resolveFailurePhase("container_run", 127),
    "container_start",
  );
  // Anything else after the container started is the worker's own exit.
  assertEquals(await resolveFailurePhase("container_run", 17), "worker_run");
  // A missing or unreadable marker must not crash the supervisor.
  assertEquals(await resolveFailurePhase(null, 17), "worker_run");
  assertEquals(await resolveFailurePhase("  image_build\n", 1), "image_build");
  // A marker from a removed mode (Issue #4) is unrecognised, and an
  // unrecognised marker is attributed to the worker run - the phase that
  // owns the exit status.
  assertEquals(await resolveFailurePhase("native_run", 17), "worker_run");
  assertEquals(await resolveFailurePhase("seatbelt_run", 125), "worker_run");
});

Deno.test("resolveFailurePhase - volume preparation is its own phase (Issue #710)", async () => {
  // The launcher prepares the work volumes with runtime `volume create` and a
  // short-lived `run` of the ownership init - after the image exists and
  // before the worker container starts. Those failures used to carry the
  // `runtime_detection` marker, so a 125 from the init container was reported
  // as a runtime-detection failure while the same alert said the status came
  // from the runtime client. The two now agree.
  assertEquals(await resolveFailurePhase("volume_init", 125), "volume_init");
  assertEquals(await resolveFailurePhase("volume_init", 1), "volume_init");
  assertEquals(
    await describeFailurePhase("volume_init"),
    "work volume preparation",
  );
});

Deno.test("escalationThresholdFor - a failed image build escalates earlier", async () => {
  const config = { ...CONTAINER_RESTART_DEFAULTS };
  assert(
    await escalationThresholdFor("image_build", config) <
      await escalationThresholdFor("worker_run", config),
    "an unreconstructable environment must escalate before a worker crash",
  );
  assertEquals(
    await escalationThresholdFor("container_start", config),
    config.escalationThreshold,
  );
});

// ---------------------------------------------------------------------------
// Backoff growth
// ---------------------------------------------------------------------------

Deno.test("computeBackoffSeconds - grows exponentially and caps", async () => {
  const config = {
    ...CONTAINER_RESTART_DEFAULTS,
    baseSleepSeconds: 10,
    maxBackoffSeconds: 100,
  };
  assertEquals(await computeBackoffSeconds(0, config), 10);
  assertEquals(await computeBackoffSeconds(1, config), 10);
  assertEquals(await computeBackoffSeconds(2, config), 20);
  assertEquals(await computeBackoffSeconds(3, config), 40);
  assertEquals(await computeBackoffSeconds(4, config), 80);
  // Capped, and stays capped.
  assertEquals(await computeBackoffSeconds(5, config), 100);
  assertEquals(await computeBackoffSeconds(50, config), 100);
});

Deno.test("recordContainerRestartOutcome - consecutive failures back off, success resets", async () => {
  const harness = await setupHarness();
  try {
    const first = await record(harness, 17, "container_run");
    const second = await record(harness, 17, "container_run");
    const third = await record(harness, 17, "container_run");

    assertEquals(first.consecutiveFailures, 1);
    assertEquals(second.consecutiveFailures, 2);
    assertEquals(third.consecutiveFailures, 3);
    assert(
      second.backoffSeconds > first.backoffSeconds,
      `backoff must grow: ${first.backoffSeconds} -> ${second.backoffSeconds}`,
    );
    assert(
      third.backoffSeconds > second.backoffSeconds,
      `backoff must keep growing: ${second.backoffSeconds} -> ${third.backoffSeconds}`,
    );
    assertEquals(first.phase, "worker_run");

    // A successful run resets the counter and the backoff.
    const success = await record(harness, 0, "container_run");
    assertEquals(success.consecutiveFailures, 0);
    assertEquals(success.recovered, true);
    assertEquals(success.phase, null);
    assertEquals(success.backoffSeconds, FAST_CONFIG.baseSleepSeconds);

    // The reset is persisted, so the next failure starts from the base again.
    const afterReset = await record(harness, 17, "container_run");
    assertEquals(afterReset.consecutiveFailures, 1);
    assertEquals(afterReset.backoffSeconds, first.backoffSeconds);

    const state = await loadContainerRestartState(harness.workDir);
    assertEquals(state.consecutiveFailures, 1);
    assertEquals(state.lastPhase, "worker_run");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a clean run with no prior failure is not a recovery", async () => {
  const harness = await setupHarness();
  try {
    const outcome = await record(harness, 0, "container_run");
    assertEquals(outcome.recovered, false);
    assertEquals(outcome.consecutiveFailures, 0);
    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    assertEquals(summary.totalEvents, 0);
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Self-heal events
// ---------------------------------------------------------------------------

Deno.test("recordContainerRestartOutcome - recoveries appear in the self-heal summary", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, 91, "image_build");
    await record(harness, 0, "container_run");

    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const modules = summary.perModule.map((stat) => stat.module);
    assert(
      modules.includes("container_restart"),
      `expected a container_restart module in ${JSON.stringify(modules)}`,
    );

    const actions = summary.recent.map((event) => event.action);
    assert(
      actions.includes("restart_backoff"),
      `expected a restart_backoff event in ${JSON.stringify(actions)}`,
    );
    assert(
      actions.includes("recovered"),
      `expected a recovered event in ${JSON.stringify(actions)}`,
    );

    const backoffEvent = summary.recent.find((e) =>
      e.action === "restart_backoff"
    );
    assertEquals(backoffEvent?.details?.phase, "image_build");
    assertEquals(backoffEvent?.result, "ok");
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Escalation
// ---------------------------------------------------------------------------

Deno.test("recordContainerRestartOutcome - escalates at the threshold, not before", async () => {
  const harness = await setupHarness();
  try {
    const first = await record(harness, 17, "container_run");
    const second = await record(harness, 17, "container_run");
    assertEquals(first.escalated, false);
    assertEquals(second.escalated, false);
    assertEquals(harness.escalations.length, 0);

    const third = await record(harness, 17, "container_run");
    assertEquals(third.escalated, true);
    assertEquals(harness.escalations.length, 1);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a failed image build escalates earlier than a worker run", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, 91, "image_build");
    assertEquals(harness.escalations.length, 0);
    const second = await record(harness, 91, "image_build");
    assertEquals(second.phase, "image_build");
    assertEquals(second.escalated, true);
    assertEquals(harness.escalations.length, 1);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - escalation names the failure phase", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, 91, "image_build");
    await record(harness, 91, "image_build");

    assertEquals(harness.escalations.length, 1);
    const escalation = harness.escalations[0]!;
    assertStringIncludes(escalation.params.workStage, "image build");
    assertStringIncludes(escalation.params.logTail, "image_build");
    assertStringIncludes(escalation.params.logTail, "Consecutive");
    assertEquals(escalation.params.exitCode, 91);
    assertEquals(escalation.params.plannedShutdown, false);

    // The phase must survive into the message that reaches GitHub.
    const message = buildCrashMessage(harness.crashConfig, escalation.params);
    assertStringIncludes(message, "image build");
  } finally {
    await harness.cleanup();
  }
});

Deno.test("buildContainerEscalationParams - each phase is described in the message", async () => {
  const config: CrashNotificationConfig = {
    workerName: "test-worker",
    cooldownSeconds: 600,
    logTailMaxBytes: 50000,
    stateDir: "/tmp/does-not-matter",
  };
  const phases = [
    "runtime_detection",
    "image_build",
    "volume_init",
    "container_start",
    "worker_run",
  ] as const;

  for (const phase of phases) {
    const params = await buildContainerEscalationParams({
      phase,
      exitStatus: 42,
      consecutiveFailures: 3,
      backoffSeconds: 120,
      threshold: 3,
    });
    const message = buildCrashMessage(config, params);
    assertStringIncludes(message, await describeFailurePhase(phase));
    assertStringIncludes(message, phase);
  }
});

Deno.test("recordContainerRestartOutcome - a refused re-notification is queued, not dropped", async () => {
  const harness = await setupHarness();
  try {
    // The channel delivers the crossing and then refuses the due update:
    // its cooldown is longer than the hour to the re-notification. What
    // matters here is what the caller does with a refusal: queue it and
    // record it as skipped.
    let nowSeconds = 1_700_000_000;
    await harness.fake.queue("issue-comment", [{ delivered: true }]);
    const options = () => ({
      workDir: harness.workDir,
      phaseMarker: "container_run",
      config: FAST_CONFIG,
      crashConfig: { ...harness.crashConfig, cooldownSeconds: 7200 },
      repo: "acme/app",
      issueNumber: 12,
      nowSeconds,
      helper: harness.fake.helper,
    });

    await recordContainerRestartOutcome({ ...options(), exitStatus: 17 });
    await recordContainerRestartOutcome({ ...options(), exitStatus: 17 });
    const atThreshold = await recordContainerRestartOutcome({
      ...options(),
      exitStatus: 17,
    });
    assertEquals(atThreshold.escalated, true);

    // Issue #343 changed what the *next* failure means. It used to re-enter
    // the channel and be refused by the cooldown; now the streak has already
    // been reported, so nothing is attempted at all.
    const afterThreshold = await recordContainerRestartOutcome({
      ...options(),
      exitStatus: 17,
    });
    assertEquals(afterThreshold.escalated, false);
    assertEquals(afterThreshold.escalationReason, "suppressed_same_streak");

    // Once the re-notification falls due, the channel is entered again — and
    // refuses this one.
    nowSeconds += 3600;
    const reNotify = await recordContainerRestartOutcome({
      ...options(),
      exitStatus: 17,
    });
    assertEquals(reNotify.escalated, false);
    assertEquals(reNotify.escalationReason, "rate_limited");
    // Refused is not dropped: it is queued for the next cycle (Issue #343).
    assertEquals(reNotify.escalationPendingAttempts, 1);

    // The suppressed escalation is still visible to operators.
    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const escalations = summary.recent.filter((e) => e.action === "escalated");
    assert(
      escalations.some((e) => e.result === "skipped"),
      "a rate-limited escalation must be recorded as skipped",
    );
  } finally {
    await harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Quota pause (Issue #342)
// ---------------------------------------------------------------------------

/** A declaration a run would write on its way out of a quota-exhausted cycle. */
function quotaMarker(
  overrides: Partial<QuotaPauseMarker> = {},
): QuotaPauseMarker {
  return {
    declaredAtMs: Date.now(),
    reason: "Run duration expired",
    ...overrides,
  };
}

Deno.test("classifyLauncherOutcome - a declared pause is not a crash", async () => {
  assertEquals(await classifyLauncherOutcome(0, null), "success");
  assertEquals(await classifyLauncherOutcome(17, null), "failure");
  // The run says so in its exit status ...
  assertEquals(
    await classifyLauncherOutcome(QUOTA_PAUSE_EXIT_STATUS, null),
    "quota_pause",
  );
  // ... and in the marker, which is what survives a runtime that loses the
  // container's exit status and reports its own generic one instead.
  assertEquals(
    await classifyLauncherOutcome(255, quotaMarker()),
    "quota_pause",
  );
});

Deno.test("classifyLauncherOutcome - a crash while rate-limited is still a crash", async () => {
  // No marker: this invocation did not declare a pause, whatever an earlier
  // one did or how out-of-quota the host happens to be.
  assertEquals(await classifyLauncherOutcome(139, null), "failure");
  assertEquals(await classifyLauncherOutcome(91, null), "failure");
});

Deno.test("computeQuotaPauseSleepSeconds - a fixed cadence, clamped to a nearer reset", async () => {
  const config = await resolveContainerRestartConfig({
    baseSleepSeconds: 60,
    quotaPauseSleepSeconds: 3600,
  });
  const nowMs = 1_700_000_000_000;

  // No reset known: the configured cadence.
  assertEquals(await computeQuotaPauseSleepSeconds(null, config, nowMs), 3600);
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ declaredAtMs: nowMs }),
      config,
      nowMs,
    ),
    3600,
  );
  // A window two days out still re-probes on the cadence — the quota may be
  // extended before its stated reset.
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 2 * 24 * 3600_000 }),
      config,
      nowMs,
    ),
    3600,
  );
  // A window that reopens sooner is not slept past.
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 600_000 }),
      config,
      nowMs,
    ),
    600,
  );
  // ... but never below the base sleep, so it cannot become a hot loop.
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 1_000 }),
      config,
      nowMs,
    ),
    60,
  );
});

Deno.test("recordContainerRestartOutcome - a quota pause holds a fixed cadence instead of decaying", async () => {
  const harness = await setupHarness();
  try {
    const cadence = FAST_CONFIG.quotaPauseSleepSeconds;
    const first = await record(
      harness,
      QUOTA_PAUSE_EXIT_STATUS,
      "container_run",
    );
    const second = await record(
      harness,
      QUOTA_PAUSE_EXIT_STATUS,
      "container_run",
    );
    const fifth = await (async () => {
      let last = second;
      for (let i = 0; i < 3; i++) {
        last = await record(harness, QUOTA_PAUSE_EXIT_STATUS, "container_run");
      }
      return last;
    })();

    for (const outcome of [first, second, fifth]) {
      assertEquals(outcome.kind, "quota_pause");
      assertEquals(outcome.phase, null);
      assertEquals(outcome.consecutiveFailures, 0);
      assertEquals(outcome.escalated, false);
      // No exponential decay: the fifth pause waits exactly as long as the
      // first, which is the whole point of Issue #342.
      assertEquals(outcome.backoffSeconds, cadence);
    }

    // Nothing was recorded as a failure, so nothing can escalate.
    assertEquals(harness.escalations.length, 0);
    const state = await loadContainerRestartState(harness.workDir);
    assertEquals(state.consecutiveFailures, 0);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a quota pause clears the streak without claiming a recovery", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, 17, "container_run");
    await record(harness, 17, "container_run");

    const paused = await record(
      harness,
      QUOTA_PAUSE_EXIT_STATUS,
      "container_run",
    );
    assertEquals(paused.consecutiveFailures, 0);
    assertEquals(paused.recovered, false);

    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const actions = summary.recent.map((e) => e.action);
    assert(
      actions.includes("quota_pause"),
      `the pause must be visible to operators, got: ${actions.join(", ")}`,
    );
    // Nothing about the image is suspect, so no environment reconstruction is
    // announced and no escalation is sent.
    assertEquals(actions.includes("recovered"), false);
    assertEquals(actions.includes("escalated"), false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - the marker classifies a pause the exit status lost", async () => {
  const harness = await setupHarness();
  try {
    // The symptom from the field: a clean quota exit surfaced to the
    // supervisor as 255 and was counted as a crash.
    const paused = await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      quotaMarker({ reason: "Run duration expired" }),
    );
    assertEquals(paused.kind, "quota_pause");
    assertEquals(paused.consecutiveFailures, 0);
    assertEquals(paused.backoffSeconds, FAST_CONFIG.quotaPauseSleepSeconds);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a crash after a quota pause still backs off", async () => {
  const harness = await setupHarness();
  try {
    await record(harness, QUOTA_PAUSE_EXIT_STATUS, "container_run");

    // The next run genuinely dies while the host is still out of quota: it
    // declared nothing, so it is a failure and backs off exactly as before.
    const crash = await record(harness, 17, "container_run");
    assertEquals(crash.kind, "failure");
    assertEquals(crash.phase, "worker_run");
    assertEquals(crash.consecutiveFailures, 1);
    assertEquals(crash.backoffSeconds, FAST_CONFIG.baseSleepSeconds);

    const second = await record(harness, 17, "container_run");
    assert(
      second.backoffSeconds > crash.backoffSeconds,
      "a real crash streak must still grow its backoff",
    );
  } finally {
    await harness.cleanup();
  }
});

Deno.test({
  name:
    "container-restart-backoff command - consumes the marker and answers with the quota cadence",
  // No net: a quota pause escalates nothing, so the command must reach the
  // fixed cadence without ever opening the crash-notification channel.
  permissions: { read: true, write: true, env: true, run: true },
  async fn() {
    const harness = await setupHarness();
    const logDir = join(harness.workDir, "logs");
    try {
      await Deno.mkdir(logDir, { recursive: true });
      const written = await writeQuotaPauseMarker(logDir, quotaMarker());
      assert(written.ok, "the run must be able to declare its pause");

      const result = await containerRestartBackoffCommand.execute({
        "exit-status": 255,
        "work-dir": harness.workDir,
        "log-dir": logDir,
        "state-dir": join(harness.workDir, "state"),
        "base-sleep-seconds": 10,
        "quota-pause-sleep-seconds": 900,
      }, buildDefaultWorkerConfig());

      // The supervisor reads one integer off stdout — the fixed re-probe
      // cadence, not a grown backoff.
      assertEquals(result.success, true);
      assertEquals(result.message, "900");
      const outcome = result.data as ContainerRestartOutcome | undefined;
      assertEquals(outcome?.kind, "quota_pause");
      assertEquals(outcome?.consecutiveFailures, 0);

      // Consumed: the next outcome is judged on its own evidence.
      assertEquals(await consumeQuotaPauseMarker(logDir), null);
    } finally {
      await harness.cleanup();
    }
  },
});

Deno.test(
  "container-restart-backoff command - the quota cadence is operator-configurable by environment",
  () => {
    // Issue #956: driven through the command's env seam rather than by
    // exporting the variable onto the process, which races every other test
    // under `deno test --parallel`. `VIBE_QUOTA_PAUSE_SLEEP_SECONDS` is not
    // set on any host the suite runs on, so a resolver that ignored the
    // injected lookup would return the default and fail here.
    assertEquals(
      resolveQuotaPauseSleepSeconds(
        {},
        envFrom({ VIBE_QUOTA_PAUSE_SLEEP_SECONDS: "1800" }),
      ),
      1800,
    );
  },
);

Deno.test(
  "container-restart-backoff command - the quota cadence prefers the flag, then the environment, then the default (Issue #956)",
  () => {
    const env = envFrom({ VIBE_QUOTA_PAUSE_SLEEP_SECONDS: "1800" });
    // The flag the launcher passes wins over an operator's export.
    assertEquals(
      resolveQuotaPauseSleepSeconds({ "quota-pause-sleep-seconds": 600 }, env),
      600,
    );
    // Nothing anywhere: the documented cadence.
    assertEquals(
      resolveQuotaPauseSleepSeconds({}, emptyEnv),
      CONTAINER_RESTART_DEFAULTS.quotaPauseSleepSeconds,
    );
    // A junk export is not a cadence — it falls through, never to NaN.
    assertEquals(
      resolveQuotaPauseSleepSeconds(
        {},
        envFrom({ VIBE_QUOTA_PAUSE_SLEEP_SECONDS: "soon" }),
      ),
      CONTAINER_RESTART_DEFAULTS.quotaPauseSleepSeconds,
    );
  },
);

Deno.test({
  name:
    "container-restart-backoff command - the resolved cadence is what the supervisor is told to sleep (Issue #956)",
  permissions: { read: true, write: true, env: true, run: true },
  async fn() {
    // End to end, so the extracted resolver is provably the one `execute`
    // uses: the flag goes in, the printed integer comes back out.
    const harness = await setupHarness();
    const logDir = join(harness.workDir, "logs");
    try {
      await Deno.mkdir(logDir, { recursive: true });

      const result = await containerRestartBackoffCommand.execute({
        "exit-status": QUOTA_PAUSE_EXIT_STATUS,
        "work-dir": harness.workDir,
        "log-dir": logDir,
        "state-dir": join(harness.workDir, "state"),
        "quota-pause-sleep-seconds": 1800,
      }, buildDefaultWorkerConfig());

      assertEquals(result.message, "1800");
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// A run that was stopped, not one that failed (Issue #1072)
// ---------------------------------------------------------------------------
//
// `run.sh` forwards a termination signal to the runtime client and exits with
// that client's status — 255 on the fleet's macOS hosts. Issue #879 counted an
// operator's own `kill` towards the escalation streak and then advised looking
// at the container runtime, which for that run was a phantom; Issue #1072 is
// the same report from the same host. A signalled run declares itself, and the
// streak does not count it.

/** The declaration `run.sh` writes from its signal trap. */
function terminationMarker(
  overrides: Partial<LaunchTerminationMarker> = {},
): LaunchTerminationMarker {
  return { signal: "TERM", declaredAtMs: Date.now(), ...overrides };
}

Deno.test("classifyLauncherOutcome - a signalled run is not a crash (Issue #1072)", async () => {
  // The exact symptom: the runtime client's 255 with the launcher's own
  // declaration that it forwarded a signal.
  assertEquals(
    await classifyLauncherOutcome(255, null, false, terminationMarker()),
    "terminated",
  );
  // No declaration, same status: still a crash, exactly as before.
  assertEquals(
    await classifyLauncherOutcome(255, null, false, null),
    "failure",
  );
  // A run that reached the end is a success whatever arrived on the way out.
  assertEquals(
    await classifyLauncherOutcome(0, null, false, terminationMarker()),
    "success",
  );
  // The supervisor's own deadline kill is a fault the host must escalate for
  // (Issue #322), and it reaches run.sh as a SIGTERM like any other — so the
  // declaration must not launder it into a deliberate stop.
  for (const status of SUPERVISOR_DEADLINE_EXIT_CODES) {
    assertEquals(
      await classifyLauncherOutcome(status, null, false, terminationMarker()),
      "failure",
      `status ${status} is the supervisor ending an over-running cycle`,
    );
  }
});

Deno.test("recordContainerRestartOutcome - a signalled run does not climb the failure ladder (Issue #1072)", async () => {
  const harness = await setupHarness();
  try {
    const stopped = await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      null,
      terminationMarker(),
    );

    assertEquals(stopped.kind, "terminated");
    assertEquals(stopped.phase, null);
    assertEquals(stopped.consecutiveFailures, 0);
    assertEquals(stopped.escalated, false);
    assertEquals(stopped.recovered, false);
    // Ready for the next cycle at the base cadence: an operator who stopped a
    // run wants it back, not a doubling wait.
    assertEquals(stopped.backoffSeconds, FAST_CONFIG.baseSleepSeconds);
    assertEquals(harness.escalations.length, 0);

    // Three of them in a row still escalate nothing — the shape of the report
    // Issue #1072 filed.
    await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      null,
      terminationMarker(),
    );
    const third = await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      null,
      terminationMarker(),
    );
    assertEquals(third.consecutiveFailures, 0);
    assertEquals(harness.escalations.length, 0);

    const summary = await summariseSelfHealEvents({ workDir: harness.workDir });
    const actions = summary.recent.map((e) => e.action);
    assert(
      actions.includes("terminated"),
      `the stop must be visible to operators, got: ${actions.join(", ")}`,
    );
    assertEquals(actions.includes("restart_backoff"), false);
    assertEquals(actions.includes("escalated"), false);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a stop neither counts nor clears a real streak (Issue #1072)", async () => {
  const harness = await setupHarness();
  try {
    // Two genuine failures, then an operator stops the run to look at the host.
    await record(harness, 1, "container_run");
    const second = await record(harness, 1, "container_run");
    assertEquals(second.consecutiveFailures, 2);

    const stopped = await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      null,
      terminationMarker(),
    );
    assertEquals(stopped.kind, "terminated");
    assertEquals(stopped.consecutiveFailures, 2);

    // The fault is still there. It escalates on the third genuine failure, not
    // on a fourth: a deliberate stop must not reset the evidence either.
    const third = await record(harness, 1, "container_run");
    assertEquals(third.consecutiveFailures, 3);
    assertEquals(third.escalated, true);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - a crash after a stop is judged on its own evidence (Issue #1072)", async () => {
  const harness = await setupHarness();
  try {
    await record(
      harness,
      255,
      "container_run",
      FAST_CONFIG,
      null,
      terminationMarker(),
    );

    // The marker is consumed by the outcome it explains, so the next run's
    // failure carries none of it.
    const crash = await record(harness, 255, "container_run");
    assertEquals(crash.kind, "failure");
    assertEquals(crash.phase, "worker_run");
    assertEquals(crash.consecutiveFailures, 1);
  } finally {
    await harness.cleanup();
  }
});

Deno.test({
  name:
    "container-restart-backoff command - consumes the termination marker (Issue #1072)",
  // No net: a stopped run escalates nothing, so the command must answer
  // without ever opening the crash-notification channel.
  permissions: { read: true, write: true, env: true, run: true },
  async fn() {
    const harness = await setupHarness();
    const stateDir = join(harness.workDir, "state");
    try {
      await Deno.mkdir(stateDir, { recursive: true });
      const written = await writeLaunchTerminationMarker(
        stateDir,
        terminationMarker(),
      );
      assert(written.ok, "the launcher must be able to declare its stop");

      const result = await containerRestartBackoffCommand.execute({
        "exit-status": 255,
        "work-dir": harness.workDir,
        "state-dir": stateDir,
        "termination-file": launchTerminationMarkerPath(stateDir),
        "base-sleep-seconds": 10,
      }, buildDefaultWorkerConfig());

      assertEquals(result.success, true);
      assertEquals(result.message, "10");
      const outcome = result.data as ContainerRestartOutcome | undefined;
      assertEquals(outcome?.kind, "terminated");
      assertEquals(outcome?.consecutiveFailures, 0);

      // Consumed: the next outcome is judged on its own evidence.
      assertEquals(
        await consumeLaunchTerminationMarker(
          launchTerminationMarkerPath(stateDir),
        ),
        null,
      );
    } finally {
      await harness.cleanup();
    }
  },
});

// ---------------------------------------------------------------------------
// Escalation target
// ---------------------------------------------------------------------------

Deno.test("resolveInFlightIssue - reads the issue the crashed container was working on", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "vibe_restart_issue_" });
  try {
    assertEquals(await resolveInFlightIssue(workDir), null);

    await Deno.writeTextFile(
      join(workDir, ".heartbeat_stSoftwareAU_Vibe_Coder_4072"),
      "1700000000",
    );
    const found = await resolveInFlightIssue(workDir);
    assertEquals(found?.repo, "stSoftwareAU/Vibe_Coder");
    assertEquals(found?.issueNumber, 4072);
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// loop.sh wiring
// ---------------------------------------------------------------------------

Deno.test({
  name: "loop.sh - records the launcher exit status and sleeps the backoff",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_loop_backoff_" });
    try {
      await Deno.writeTextFile(
        join(tmpDir, "loop.sh"),
        await Deno.readTextFile(join(REPO_ROOT, "loop.sh")),
      );
      await Deno.chmod(join(tmpDir, "loop.sh"), 0o755);

      // A launcher that always fails in the image-build phase.
      await Deno.writeTextFile(
        join(tmpDir, "run.sh"),
        '#!/bin/bash\necho "run" >> invocations.log\nexit 91\n',
      );
      await Deno.chmod(join(tmpDir, "run.sh"), 0o755);

      // The worker entry point loop.sh calls must exist for it to be used.
      await Deno.mkdir(join(tmpDir, "worker", "deno"), { recursive: true });
      await Deno.writeTextFile(join(tmpDir, "worker", "deno", "mod.ts"), "");
      await Deno.writeTextFile(join(tmpDir, "worker", "deno", "deno.lock"), "");

      const binDir = join(tmpDir, "bin");
      await Deno.mkdir(binDir, { recursive: true });
      await Deno.writeTextFile(
        join(binDir, "git"),
        "#!/bin/bash\nexit 0\n",
      );
      await Deno.chmod(join(binDir, "git"), 0o755);
      // Stub `deno`: record the arguments and answer with a 1-second backoff.
      await Deno.writeTextFile(
        join(binDir, "deno"),
        `#!/bin/bash\nprintf '%s\\n' "$*" >> "${tmpDir}/deno-args.log"\necho 1\n`,
      );
      await Deno.chmod(join(binDir, "deno"), 0o755);

      const child = new Deno.Command("bash", {
        args: [join(tmpDir, "loop.sh")],
        cwd: tmpDir,
        env: {
          LOOP_SLEEP_SECONDS: "1",
          PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
          HOME: tmpDir,
        },
        stdout: "piped",
        stderr: "piped",
      }).spawn();

      try {
        await new Promise((resolve) => setTimeout(resolve, 3500));
        const args = await Deno.readTextFile(join(tmpDir, "deno-args.log"));
        assertStringIncludes(args, "container-restart-backoff");
        assertStringIncludes(args, "--exit-status 91");
        // The loop must keep supervising, not stop at the first failure.
        const invocations = await Deno.readTextFile(
          join(tmpDir, "invocations.log"),
        );
        assert(
          invocations.split("\n").filter((l) => l.trim()).length >= 2,
          "loop.sh must re-invoke the launcher after a failure",
        );
      } finally {
        try {
          child.kill("SIGKILL");
        } catch { /* already dead */ }
        await child.status;
        await child.stdout.cancel().catch(() => {});
        await child.stderr.cancel().catch(() => {});
      }
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "loop.sh - names a quota pause instead of reporting a crash",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_loop_quota_" });
    try {
      await Deno.writeTextFile(
        join(tmpDir, "loop.sh"),
        await Deno.readTextFile(join(REPO_ROOT, "loop.sh")),
      );
      await Deno.chmod(join(tmpDir, "loop.sh"), 0o755);

      // A launcher whose worker stopped because the host is out of quota.
      await Deno.writeTextFile(
        join(tmpDir, "run.sh"),
        `#!/bin/bash\nexit ${QUOTA_PAUSE_EXIT_STATUS}\n`,
      );
      await Deno.chmod(join(tmpDir, "run.sh"), 0o755);

      await Deno.mkdir(join(tmpDir, "worker", "deno"), { recursive: true });
      await Deno.writeTextFile(join(tmpDir, "worker", "deno", "mod.ts"), "");
      await Deno.writeTextFile(join(tmpDir, "worker", "deno", "deno.lock"), "");

      const binDir = join(tmpDir, "bin");
      await Deno.mkdir(binDir, { recursive: true });
      await Deno.writeTextFile(join(binDir, "git"), "#!/bin/bash\nexit 0\n");
      await Deno.chmod(join(binDir, "git"), 0o755);
      await Deno.writeTextFile(
        join(binDir, "deno"),
        `#!/bin/bash\nprintf '%s\\n' "$*" >> "${tmpDir}/deno-args.log"\necho 1\n`,
      );
      await Deno.chmod(join(binDir, "deno"), 0o755);

      // Issue #906: the loop's output goes to a file, not a pipe. `SIGKILL`
      // reaches `loop.sh` but not the descendants it spawned, and `loop.sh`
      // backs off with a `sleep` that inherits stdout — so awaiting
      // `child.output()` on a pipe waited for an EOF only that orphan could
      // give, turning a 2.5-second assertion into a 2m2s test. A file has no
      // reader to block, so the survivors are harmless.
      const logPath = join(tmpDir, "loop-output.log");
      const child = new Deno.Command("bash", {
        args: ["-c", `exec "${join(tmpDir, "loop.sh")}" > "${logPath}" 2>&1`],
        cwd: tmpDir,
        env: {
          LOOP_SLEEP_SECONDS: "1",
          PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
          HOME: tmpDir,
        },
        stdout: "null",
        stderr: "null",
      }).spawn();

      try {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        child.kill("SIGKILL");
        // Reap the leader so the process is not left a zombie; its exit
        // status is irrelevant, and no pipe is being drained.
        await child.status;
        const stdout = await Deno.readTextFile(logPath).catch(() => "");

        assertStringIncludes(stdout, "out of quota");
        assert(
          !stdout.includes("backing off and retrying"),
          `a scheduled pause must not be reported as a crash: ${stdout}`,
        );
        // The recorder still sees the outcome — it is what sets the cadence.
        assertStringIncludes(
          await Deno.readTextFile(join(tmpDir, "deno-args.log")),
          `--exit-status ${QUOTA_PAUSE_EXIT_STATUS}`,
        );
      } finally {
        try {
          child.kill("SIGKILL");
        } catch { /* already dead */ }
      }
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

/**
 * Run the real `run.sh` against a host with no worker configuration, so it
 * cannot get past the launch plan — the runtime-detection phase. No container
 * is built or started.
 */
async function runLauncherWithoutConfig(
  tmpDir: string,
  extraEnv: Record<string, string> = {},
): Promise<number> {
  const outcome = await new Deno.Command("bash", {
    args: [join(REPO_ROOT, "run.sh")],
    env: {
      HOME: tmpDir,
      WORK_DIR: tmpDir,
      CONFIG_PATH: join(tmpDir, "absent-config.json"),
      // This is the repository the test suite is running from, not a worker
      // checkout: the launcher's host-side update would git-reset it to the
      // default branch and discard the very work under test (Issue #512).
      VIBE_SKIP_CHECKOUT_UPDATE: "1",
      VIBE_LAUNCH_PHASE_FILE: join(tmpDir, "last-launch-phase"),
      VIBE_STATE_DIR: join(tmpDir, "state"),
      CRASH_NOTIFICATION_STATE_DIR: join(tmpDir, "state"),
      ...extraEnv,
    },
    stdout: "null",
    stderr: "null",
  }).output();
  return outcome.code;
}

Deno.test({
  name: "run.sh - records the launch phase it reached",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const tmpDir = await Deno.makeTempDir({ prefix: "vibe_run_phase_" });
    try {
      const code = await runLauncherWithoutConfig(tmpDir);
      assert(code !== 0, "a launcher with no configuration must fail loudly");
      const marker = await Deno.readTextFile(join(tmpDir, "last-launch-phase"));
      assertEquals(marker.trim(), "runtime_detection");
    } finally {
      await Deno.remove(tmpDir, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test({
  name: "run.sh - records its own outcome unless a supervisor is recording",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    // Scheduler path (cron/launchd/systemd/Task Scheduler): no supervising
    // process between runs, so the launcher must count the failure itself.
    const scheduled = await Deno.makeTempDir({ prefix: "vibe_run_record_" });
    // Supervisor path: loop.sh records the same outcome, so run.sh must not
    // count it a second time.
    const supervised = await Deno.makeTempDir({ prefix: "vibe_run_record_" });
    try {
      // A mismatched toolchain refuses installation before any launch command.
      const bin = join(scheduled, "bin");
      await Deno.mkdir(bin);
      const rustc = join(bin, "rustc");
      await Deno.writeTextFile(rustc, '#!/bin/sh\nprintf "rustc 0.0.0\\n"\n');
      await Deno.chmod(rustc, 0o755);
      const env = { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` };
      assertEquals(await runLauncherWithoutConfig(scheduled, env), 1);
      const state = await loadContainerRestartState(scheduled);
      assertEquals(state.consecutiveFailures, 1);
      assertEquals(state.lastPhase, "runtime_detection");

      await runLauncherWithoutConfig(supervised, {
        ...env,
        VIBE_SUPERVISOR_RECORDS_OUTCOME: "1",
      });
      const deferred = await loadContainerRestartState(supervised);
      assertEquals(deferred.consecutiveFailures, 0);
    } finally {
      await Deno.remove(scheduled, { recursive: true }).catch(() => {});
      await Deno.remove(supervised, { recursive: true }).catch(() => {});
    }
  },
});

// ===========================================================================
// Issue #633 — the alert must name the host and explain the status
// ===========================================================================

Deno.test("buildContainerEscalationParams - names the host it is about", async () => {
  // The real alert said "unknown-host". The host is knowable: the same run
  // writes `run mode: container host=GRQ-23` to its own log.
  const params = await buildContainerEscalationParams({
    phase: "worker_run",
    exitStatus: 255,
    consecutiveFailures: 3,
    backoffSeconds: 240,
    threshold: 3,
    hostId: "GRQ-23",
  });

  assertStringIncludes(params.logTail, "Host: GRQ-23");
});

Deno.test("buildContainerEscalationParams - says 255 did not come from the worker", async () => {
  const params = await buildContainerEscalationParams({
    phase: "worker_run",
    exitStatus: 255,
    consecutiveFailures: 3,
    backoffSeconds: 240,
    threshold: 3,
  });

  // One line that rules out half the search space.
  assertStringIncludes(params.logTail, "NOT one the worker produces");
  assertStringIncludes(params.logTail, "container runtime client");
});

Deno.test("buildContainerEscalationParams - a worker-produced status is not blamed on the runtime", async () => {
  const params = await buildContainerEscalationParams({
    phase: "worker_run",
    exitStatus: 1,
    consecutiveFailures: 3,
    backoffSeconds: 240,
    threshold: 3,
  });

  assertStringIncludes(params.logTail, "produces deliberately");
  assertEquals(params.logTail.includes("container runtime client"), false);
});

Deno.test("buildContainerEscalationParams - an absent host omits the line rather than guessing", async () => {
  // "Host: unknown" reads as a fact about the host. An absent line reads as
  // what it is: the launcher could not tell.
  const params = await buildContainerEscalationParams({
    phase: "worker_run",
    exitStatus: 255,
    consecutiveFailures: 3,
    backoffSeconds: 240,
    threshold: 3,
  });

  assertEquals(params.logTail.includes("Host:"), false);
});

// ---------------------------------------------------------------------------
// An aborted extension start (Issue #981, parent #933)
// ---------------------------------------------------------------------------

Deno.test("recordContainerRestartOutcome - an aborted extension start is a FAILED RUN, not an idle launch (Issue #981)", async () => {
  const harness = await setupHarness();
  try {
    // What the entrypoint reports when the deployment's start script did not
    // succeed: the container ran, the driver never did.
    const outcome = await record(
      harness,
      EXTENSION_START_ABORT_EXIT_STATUS,
      "container_run",
    );

    assertEquals(outcome.kind, "failure");
    // Not the runtime's container-start range: the container started and the
    // framework's own entrypoint ran, so the abort is the run's failure.
    assertEquals(outcome.phase, "worker_run");
    // The streak grows, so a host whose extension cannot start backs off and
    // eventually escalates instead of looping silently.
    assertEquals(outcome.consecutiveFailures, 1);
    assertEquals(outcome.recovered, false);
    assertEquals(outcome.backoffSeconds, FAST_CONFIG.baseSleepSeconds);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("buildContainerEscalationParams - the abort status is named, not blamed on the runtime (Issue #981)", async () => {
  const params = await buildContainerEscalationParams({
    phase: "worker_run",
    exitStatus: EXTENSION_START_ABORT_EXIT_STATUS,
    consecutiveFailures: 3,
    backoffSeconds: 240,
    threshold: 3,
  });

  assertStringIncludes(params.logTail, "extension start script");
  // The reader must not be sent to the container runtime client: this status
  // is the framework's own, exited deliberately.
  assertEquals(params.logTail.includes("NOT one the worker produces"), false);
});

Deno.test("computeQuotaPauseSleepSeconds - another subscription with budget takes the base cadence, not the hour", async () => {
  // Issue #919 follow-up. The pause belongs to the *token* that ran out, not
  // to the host: worker start ranks the pool and takes the most-remaining
  // token, so when a second subscription still has quota the only thing
  // keeping this host idle is this sleep. On 2026-09-06 a host slept 59
  // minutes for the spent token's window while its other subscription sat at
  // 99% of its five-hour budget.
  const config = await resolveContainerRestartConfig({
    baseSleepSeconds: 60,
    quotaPauseSleepSeconds: 3600,
  });
  const nowMs = 1_700_000_000_000;

  // No pool, or no other token with budget: unchanged, the full cadence.
  assertEquals(await computeQuotaPauseSleepSeconds(null, config, nowMs), 3600);
  assertEquals(
    await computeQuotaPauseSleepSeconds(null, config, nowMs, false),
    3600,
  );

  // Another subscription has budget: come round now and let worker start
  // re-rank. The spent token measures zero and ranks last.
  assertEquals(
    await computeQuotaPauseSleepSeconds(null, config, nowMs, true),
    60,
  );

  // It outranks a far reset...
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 2 * 24 * 3600_000 }),
      config,
      nowMs,
      true,
    ),
    60,
  );
  // ...and a near one, which would otherwise have been slept in full.
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 900_000 }),
      config,
      nowMs,
      true,
    ),
    60,
  );
});

Deno.test("computeQuotaPauseSleepSeconds - a run that ended only so the host reselects a credential restarts at the base cadence (Issue #5973)", async () => {
  // Issue #5973 review: a run whose held token is spent, while the launch-time
  // pool-state shows another label with budget, ends as a quota pause naming
  // the spent label. That pause is a request to reselect, not a wait for a
  // reset: the next launch plan re-probes the pool live, leaves the spent
  // label out, and either runs on another token, takes the fallback provider,
  // or ends in a real quota pause of its own. The host probe may disagree
  // (the other label is at 0-20% of its five-hour window, or was drained
  // since launch), and waiting the full hour on that disagreement is the
  // regression against the in-run rotation the base performed.
  const config = await resolveContainerRestartConfig({
    baseSleepSeconds: 60,
    quotaPauseSleepSeconds: 3600,
  });
  const nowMs = 1_700_000_000_000;
  const spent = quotaMarker({
    reason: "held credential exhausted",
    spentCredential: { label: "provider", resetEpochMs: nowMs + 3_600_000 },
  });

  assertEquals(
    await computeQuotaPauseSleepSeconds(spent, config, nowMs, false),
    60,
  );
  assertEquals(
    await computeQuotaPauseSleepSeconds(spent, config, nowMs, true),
    60,
  );

  // Control: a plain quota pause with nothing else to go to still waits the
  // full cadence, and a near reset still clamps it as before.
  assertEquals(
    await computeQuotaPauseSleepSeconds(quotaMarker(), config, nowMs, false),
    3600,
  );
  assertEquals(
    await computeQuotaPauseSleepSeconds(
      quotaMarker({ resetEpochMs: nowMs + 900_000 }),
      config,
      nowMs,
      false,
    ),
    900,
  );
});

Deno.test("recordContainerRestartOutcome - a reselection quota pause takes the base cadence even when the host probe finds no other token (Issue #5973)", async () => {
  const harness = await setupHarness();
  try {
    const base = {
      workDir: harness.workDir,
      phaseMarker: null,
      config: FAST_CONFIG,
      crashConfig: harness.crashConfig,
      exitStatus: QUOTA_PAUSE_EXIT_STATUS,
    };
    // The other label is below the host's restart floor, or was drained since
    // launch: the host probe answers false, yet the launch ended only so the
    // next plan reselects. The next plan's live re-probe decides; this sleep
    // must not.
    const reselect = await recordContainerRestartOutcome({
      ...base,
      quotaPause: quotaMarker({
        reason: "held credential exhausted",
        spentCredential: {
          label: "provider",
          resetEpochMs: Date.now() + 3_600_000,
        },
      }),
      helper: harness.fake.helper,
    });
    assertEquals(reselect.kind, "quota_pause");
    // The launch named its spent label, so the pool is not asked at all.
    assertEquals(await harness.fake.calls("pool-budget"), []);
    assertEquals(reselect.backoffSeconds, FAST_CONFIG.baseSleepSeconds);

    // Control: every other label is spent, so the run ended in an ordinary
    // quota pause naming no label, and the full pause stands.
    const ordinary = await recordContainerRestartOutcome({
      ...base,
      quotaPause: quotaMarker({ reason: "every provider is out of quota" }),
      helper: await answering(harness.fake, false),
    });
    assertEquals(ordinary.kind, "quota_pause");
    assertEquals(ordinary.backoffSeconds, FAST_CONFIG.quotaPauseSleepSeconds);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("recordContainerRestartOutcome - the pool is asked only on a quota pause, and a failing probe never shortens the wait", async () => {
  const harness = await setupHarness();
  try {
    const base = {
      workDir: harness.workDir,
      phaseMarker: null,
      config: FAST_CONFIG,
      crashConfig: harness.crashConfig,
    };

    // A healthy run never pays for the question.
    const ok = await recordContainerRestartOutcome({
      ...base,
      exitStatus: 0,
      helper: await answering(harness.fake, true),
    });
    assertEquals(ok.kind, "success");
    assertEquals(
      await harness.fake.calls("pool-budget"),
      [],
      "a healthy run asks nothing of the token pool",
    );

    // A quota pause with another subscription available: the base cadence, so
    // the loop comes round and worker start re-ranks the pool.
    const shortened = await recordContainerRestartOutcome({
      ...base,
      exitStatus: QUOTA_PAUSE_EXIT_STATUS,
      helper: await answering(harness.fake, true),
    });
    assertEquals(shortened.kind, "quota_pause");
    assertEquals(shortened.backoffSeconds, FAST_CONFIG.baseSleepSeconds);

    // The same pause with nothing else to go to: the full cadence, unchanged.
    const full = await recordContainerRestartOutcome({
      ...base,
      exitStatus: QUOTA_PAUSE_EXIT_STATUS,
      helper: await answering(harness.fake, false),
    });
    assertEquals(full.kind, "quota_pause");
    assertEquals(full.backoffSeconds, FAST_CONFIG.quotaPauseSleepSeconds);

    // A probe that fails answers false: an unshortened pause is what this
    // host has always done, and is never worse than spinning.
    await harness.fake.queue("pool-budget", [{ exit: 1 }]);
    const threw = await recordContainerRestartOutcome({
      ...base,
      exitStatus: QUOTA_PAUSE_EXIT_STATUS,
      helper: harness.fake.helper,
    });
    assertEquals(threw.kind, "quota_pause");
    assertEquals(threw.backoffSeconds, FAST_CONFIG.quotaPauseSleepSeconds);

    // A host that supplies no probe at all — every single-token host —
    // behaves byte-for-byte as before.
    const absent = await recordContainerRestartOutcome({
      ...base,
      exitStatus: QUOTA_PAUSE_EXIT_STATUS,
    });
    assertEquals(absent.backoffSeconds, FAST_CONFIG.quotaPauseSleepSeconds);
  } finally {
    await harness.cleanup();
  }
});

Deno.test("a failed egress self-check is classified beside the toolchain self-check (Issue #4048)", async () => {
  // The table the program explains a status with. Neighbouring statuses are
  // the worker's other deliberate exits; 90 must not be described as a
  // runtime-client failure.
  const explanation = await explainExitStatus(EGRESS_SELFCHECK_EXIT_STATUS);
  assertStringIncludes(explanation, "egress self-check");
  assertEquals(explanation.includes("container runtime client"), false);
});
