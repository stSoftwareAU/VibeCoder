/**
 * The configurable run target and the caps derived from it (Issue #6206).
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import { readRunCapSeconds, runCapCommand } from "../commands/run_cap.ts";
import {
  anchorClaimCapToFinish,
  resolveClaimRunwayFloor,
} from "../lib/claim_runway.ts";
import { loadConfig } from "../lib/config.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { WATCHDOG_MARGIN_SECONDS } from "../lib/container_watchdog.ts";
import { createRunOverheadClock } from "../lib/run_overhead.ts";
import {
  resetRunTimelineForTests,
  resolveRunTimeline,
  setRunTimeline,
} from "../lib/run_timeline.ts";
import {
  assertCapPastTarget,
  MAX_RUN_TARGET_SECONDS,
  resolveRunWindow,
} from "../lib/run_window.ts";

const REPO_ROOT = new URL("../../..", import.meta.url).pathname;
const THREE_HOURS = 3 * 3600;

/** Run `fn` with a config file holding `data`, then remove it. */
async function withConfig(
  data: unknown,
  fn: (path: string, home: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "run-window-" });
  try {
    const path = `${home}/config.json`;
    await Deno.writeTextFile(
      path,
      typeof data === "string" ? data : JSON.stringify(data),
    );
    await fn(path, home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

const REPO_KEYS = { allowed_authors: ["testuser"], repos: ["org/repo1"] };

Deno.test("run window - the defaults are one, two and three hours", () => {
  assertEquals(resolveRunWindow({}), {
    targetSeconds: 3600,
    finishSeconds: 7200,
    maxSeconds: 10800,
  });
});

Deno.test("run window - a three-hour target moves the finish and the cap with it", () => {
  assertEquals(resolveRunWindow({ run_target_seconds: THREE_HOURS }), {
    targetSeconds: THREE_HOURS,
    finishSeconds: THREE_HOURS + 3600,
    maxSeconds: THREE_HOURS + 7200,
  });
});

Deno.test("run window - a short target keeps the three-hour cap", () => {
  assertEquals(resolveRunWindow({ run_target_seconds: 1800 }), {
    targetSeconds: 1800,
    finishSeconds: 5400,
    maxSeconds: 10800,
  });
});

Deno.test("run window - a stated finish wins, and the cap follows it", () => {
  assertEquals(
    resolveRunWindow({
      run_target_seconds: THREE_HOURS,
      run_finish_seconds: THREE_HOURS + 1800.5,
    }).maxSeconds,
    THREE_HOURS + 1801 + 3600,
  );
});

for (
  const [stated, message] of [
    [{ run_target_seconds: 0 }, "run_target_seconds must be more than 0"],
    [{ run_target_seconds: -1 }, "run_target_seconds must be more than 0"],
    [
      { run_target_seconds: MAX_RUN_TARGET_SECONDS + 1 },
      "at most 43200 (12 hours)",
    ],
    [{ run_target_seconds: Infinity }, "must be a finite number"],
    [{ run_target_seconds: "3h" }, "must be a finite number"],
    [
      { run_target_seconds: THREE_HOURS, run_finish_seconds: 7200 },
      "run_finish_seconds must be greater than the run duration target (10800), got 7200",
    ],
  ] as [Record<string, unknown>, string][]
) {
  Deno.test(`run window - ${JSON.stringify(stated)} is refused: ${message}`, () => {
    const error = assertThrows(() => resolveRunWindow(stated), Error);
    assertStringIncludes(error.message, message);
  });
}

Deno.test("run window - only a stated target is refused for a cap that would kill it first", () => {
  const window = resolveRunWindow({ run_target_seconds: THREE_HOURS });
  const error = assertThrows(
    () => assertCapPastTarget(window, true, "10800"),
    Error,
  );
  assertStringIncludes(error.message, "restart loop.sh");
  // `0` is "disabled", absent is "no supervisor", and an unstated target is a
  // host that has always run this way.
  assertCapPastTarget(window, true, "0");
  assertCapPastTarget(window, true, undefined);
  assertCapPastTarget(window, true, "10801");
  assertCapPastTarget(window, false, "1800");
});

Deno.test("config - run_target_seconds defaults to one hour and loads when stated", async () => {
  await withConfig(REPO_KEYS, async (path) => {
    assertEquals((await loadConfig(path)).runTargetSeconds, 3600);
  });
  await withConfig(
    { ...REPO_KEYS, run_target_seconds: THREE_HOURS },
    async (path) => {
      const config = await loadConfig(path);
      assertEquals(config.runTargetSeconds, THREE_HOURS);
      assertEquals(config.runFinishSeconds, THREE_HOURS + 3600);
    },
  );
});

Deno.test("config - a finish at or before a stated target fails the load", async () => {
  await withConfig(
    { ...REPO_KEYS, run_target_seconds: 7200, run_finish_seconds: 7200 },
    async (path) => {
      const error = await assertRejects(() => loadConfig(path), Error);
      assertStringIncludes(error.message, "run_finish_seconds must be greater");
    },
  );
});

Deno.test("run-cap - prints the derived cap and carries no data", async () => {
  await withConfig({ run_target_seconds: THREE_HOURS }, async (path) => {
    assertEquals(
      await runCapCommand.execute(
        { config: path },
        buildDefaultWorkerConfig(),
      ),
      { success: true, message: "18000" },
    );
  });
});

Deno.test("run-cap - a missing file is the default; a broken one throws without quoting it", async () => {
  await withConfig('{ "imgbb_api_key": hidden', async (path, home) => {
    assertEquals(await readRunCapSeconds(`${home}/absent.json`), 10800);
    const error = await assertRejects(() => readRunCapSeconds(path), Error);
    assertStringIncludes(error.message, "is not valid JSON");
    assertEquals(error.message.includes("hidden"), false);
  });
  await withConfig("[]", async (path) => {
    await assertRejects(
      () => readRunCapSeconds(path),
      Error,
      "is not a JSON object",
    );
  });
});

Deno.test("launch plan - the watchdog clears the supervisor's cap for a three-hour target", async () => {
  await withConfig({ run_target_seconds: THREE_HOURS }, async (path, home) => {
    const planEpochSeconds = 1_900_000_000;
    const vars: Record<string, string> = {
      HOME: home,
      CONFIG_PATH: path,
      VIBE_CREDENTIAL_DIR: `${home}/credentials`,
    };
    for (const sub of ["gh", "claude", "codex", "deepseek"]) {
      await Deno.mkdir(`${home}/credentials/${sub}`, { recursive: true });
    }
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-test", {
      env: (name) => vars[name],
      now: () => planEpochSeconds * 1000,
      probe: (candidate) =>
        Promise.resolve({
          available: true,
          path: `/usr/bin/${candidate.executable}`,
        }),
    });
    assertEquals(
      plan.runArgs.filter((arg) => arg.startsWith("VIBE_HARD_KILL_AT_EPOCH=")),
      [
        `VIBE_HARD_KILL_AT_EPOCH=${
          planEpochSeconds + await readRunCapSeconds(path) +
          WATCHDOG_MARGIN_SECONDS
        }`,
      ],
    );
  });
});

Deno.test("claim floor - the window is measured from the run's real start, not an hour before its target", () => {
  try {
    setRunTimeline(resolveRunTimeline({
      startedMs: 0,
      runDurationSeconds: THREE_HOURS,
      runFinishSeconds: THREE_HOURS + 3600,
      env: () => undefined,
      killAfterSeconds: 30,
    }));
    const cap = anchorClaimCapToFinish(undefined, 30);
    assertEquals(cap?.windowSeconds, THREE_HOURS + 3600);
    assertEquals(
      resolveClaimRunwayFloor({ minClaimRunwaySeconds: 300, hardCap: cap })
        .floorSeconds,
      300,
    );
  } finally {
    resetRunTimelineForTests();
  }
});

Deno.test("run overhead - startup counts from the launch and is reported once", () => {
  const clock = createRunOverheadClock(
    1_900_000_060_000,
    (name) => name === "VIBE_RUN_STARTED_EPOCH" ? "1900000000" : undefined,
  );
  assertEquals(
    clock.claimStarted(1_900_000_300_000),
    "Run startup: 300s to the first claim (from launch, 60s of it before " +
      "the worker's main loop)",
  );
  assertEquals(clock.claimStarted(1_900_000_400_000), undefined);
  clock.claimEnded(1_900_000_500_000);
  assertStringIncludes(
    clock.describeShutdown(1_900_000_600_000),
    "1 claim(s) had not ended",
  );
  clock.claimEnded(1_900_000_450_000);
  assertEquals(
    clock.describeShutdown(1_900_000_600_000),
    "Run shutdown: 100s from the end of the last claim to worker exit",
  );
});

Deno.test("run overhead - an unknown launch time and a run with no claim both say so", () => {
  const clock = createRunOverheadClock(1000, () => undefined);
  assertEquals(
    clock.describeShutdown(61_000),
    "Run shutdown: no issue was claimed in 60s (from the worker's start; " +
      "the launch time is unknown)",
  );
});
