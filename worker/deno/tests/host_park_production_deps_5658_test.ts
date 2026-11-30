/**
 * The production wiring of the host-disk park record (Issue #5658, building on
 * Issue #5241).
 *
 * `createProductionRunCoreDeps` records a host-disk park when a run parks,
 * clears it when the run ends any other way, and reports the park to the
 * `cycle` hook as `hostPark`. Each case drives the production
 * `runIssueCallbacks` and `runCycleCallback` against real hook scripts, and
 * reads back what the hooks were given.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertFalse } from "@std/assert";
import { join } from "node:path";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { HostDiskMonitor } from "../lib/host_disk.ts";
import { HOST_PARK_RECORD_FILE } from "../lib/host_park_record.ts";
import { createLogger } from "../lib/logger.ts";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import type { TerminalIssueRun } from "../lib/run_callbacks.ts";

const GIB = 1024 ** 3;
/** A 460 GiB volume: ten per cent of it is 46 GiB, the floor the tests state. */
const TOTAL = 460 * GIB;
const REPO = "org/repo";
/** Free space that is above the floor but below the 71 GiB a park needs. */
const FREE = 52.5 * GIB;

type Production = Awaited<ReturnType<typeof createProductionRunCoreDeps>>;

interface Harness {
  workDir: string;
  /** Written by the cycle hook: the JSON context it was handed. */
  cycleContext: string;
  /** Written by the cycle hook: its environment, one `NAME=value` per line. */
  cycleEnv: string;
  /** Written by the failure hook when it runs at all. */
  failureMarker: string;
}

const PARKED: TerminalIssueRun = {
  repo: REPO,
  issueNumber: 5658,
  result: "failure",
  startedAtEpochMs: 1,
  finishedAtEpochMs: 2,
  outcome: {
    kind: "no_pr",
    category: "host_disk",
    phase: "execute",
    elapsedSeconds: 1,
    message: "host disk below floor",
  },
};

const SUCCESS: TerminalIssueRun = {
  repo: REPO,
  issueNumber: 5658,
  result: "success",
  startedAtEpochMs: 1,
  finishedAtEpochMs: 2,
};

const CYCLE = {
  startedAtEpochMs: 1,
  finishedAtEpochMs: 2,
  issuesScanned: 0,
  claimsAttempted: 0,
  claimsTaken: 0,
  endReason: "no_eligible_work" as const,
  fleetSummary: {
    claims: 0,
    successes: 0,
    failures: 0,
    skips: 0,
    idleSeconds: 0,
    occupiedSeconds: 0,
    rateLimitedSeconds: 0,
    tokenBlockedSeconds: 0,
  },
};

/** A real monitor whose status is the given free bytes against the floor. */
async function hostDiskAt(
  root: string,
  availableBytes: number,
): Promise<HostDiskMonitor> {
  const monitor = new HostDiskMonitor({
    workDir: root,
    env: () => undefined,
    probe: () =>
      Promise.resolve({
        availableBytes,
        usedBytes: TOTAL - availableBytes,
        totalBytes: TOTAL,
      }),
    floors: { hostDiskLowFloorGb: 46 },
    // No launcher reading: the reading file is absent, not the host's own.
    refreshFile: join(root, "no-host-disk-refresh.json"),
    log: () => {},
  });
  await monitor.check({ force: true });
  return monitor;
}

/** Write an executable `/bin/sh` hook and return its path. */
async function writeHook(
  root: string,
  name: string,
  body: string,
): Promise<string> {
  const path = join(root, name);
  await Deno.writeTextFile(path, `#!/bin/sh\n${body}\n`);
  await Deno.chmod(path, 0o755);
  return path;
}

/**
 * Build the production deps for a host at `availableBytes` free.
 *
 * With `cycleHook`, the cycle and failure hooks are configured; without it,
 * only `always` is, so no park can reach a cycle hook.
 */
async function withProduction(
  cycleHook: boolean,
  availableBytes: number,
  body: (production: Production, harness: Harness) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "host-park-5658-" });
  try {
    const workDir = join(root, "work");
    await Deno.mkdir(workDir);
    const harness: Harness = {
      workDir,
      cycleContext: join(root, "cycle-context.json"),
      cycleEnv: join(root, "cycle-env.txt"),
      failureMarker: join(root, "failure-ran"),
    };
    const config = buildDefaultWorkerConfig({ workDir, repos: [] });
    config.callbacks = cycleHook
      ? {
        timeoutSeconds: 30,
        cycle: await writeHook(
          root,
          "cycle.sh",
          `cp "$VIBECODER_CALLBACK_CONTEXT" '${harness.cycleContext}'\n` +
            `env > '${harness.cycleEnv}'`,
        ),
        failure: await writeHook(
          root,
          "failure.sh",
          `printf ran > '${harness.failureMarker}'`,
        ),
      }
      : {
        timeoutSeconds: 30,
        always: await writeHook(root, "always.sh", "exit 0"),
      };
    const production = await createProductionRunCoreDeps({
      repoDir: root,
      workDir,
      githubUser: "test-user",
      config,
      env: (name) => (name === "HOME" ? root : undefined),
      logger: createLogger({ write: () => {} }),
      hostDisk: await hostDiskAt(root, availableBytes),
    });
    try {
      await body(production, harness);
    } finally {
      production.cleanup();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

/**
 * Fire the production `runCycleCallback` and return what the cycle hook saw.
 *
 * The hook's captures are removed first, so a hook that did not run fails
 * the read rather than passing on a stale capture.
 */
async function fireCycle(
  production: Production,
  harness: Harness,
): Promise<{ env: Record<string, string>; context: Record<string, unknown> }> {
  await removeIfPresent(harness.cycleContext);
  await removeIfPresent(harness.cycleEnv);
  await production.deps.runCycleCallback!(CYCLE);
  const env: Record<string, string> = {};
  for (const line of (await Deno.readTextFile(harness.cycleEnv)).split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  const context = JSON.parse(
    await Deno.readTextFile(harness.cycleContext),
  ) as Record<string, unknown>;
  return { env, context };
}

Deno.test("a parked run reaches the cycle hook as hostPark and not the failure hook (Issue #5658)", async () => {
  await withProduction(true, FREE, async (production, harness) => {
    await production.deps.runIssueCallbacks!(PARKED);
    // Positive control: the parked run did write the record the cycle reads.
    assert(
      await exists(join(harness.workDir, HOST_PARK_RECORD_FILE)),
      "a parked run must write the host park record",
    );
    // Issue #5241: a park is a wait, so the failure hook does not run.
    assertFalse(
      await exists(harness.failureMarker),
      "a parked run must not run the failure hook",
    );
    const { env, context } = await fireCycle(production, harness);
    assertEquals(
      env.VIBECODER_HOST_PARK_MESSAGE,
      "parked: host disk below floor (52.5 GB free, needs 71.0 GB)",
    );
    assert(
      context.hostPark !== undefined && context.hostPark !== null,
      "the cycle context must carry hostPark",
    );
    assertEquals(
      (context.hostPark as Record<string, unknown>).category,
      "host_disk",
    );
  });
});

Deno.test("a successful run after a park clears it, so the cycle hook gets no hostPark (Issue #5658)", async () => {
  await withProduction(true, FREE, async (production, harness) => {
    await production.deps.runIssueCallbacks!(PARKED);
    const parked = await fireCycle(production, harness);
    assert(
      parked.env.VIBECODER_HOST_PARK_MESSAGE !== undefined,
      "the park must reach the cycle hook before the run succeeds",
    );

    await production.deps.runIssueCallbacks!(SUCCESS);
    assertFalse(
      await exists(join(harness.workDir, HOST_PARK_RECORD_FILE)),
      "a successful run must clear the host park record",
    );
    const { env, context } = await fireCycle(production, harness);
    assertFalse(
      "VIBECODER_HOST_PARK_MESSAGE" in env,
      "the cycle hook must not be told of a park that has ended",
    );
    assertFalse(
      "hostPark" in context,
      "the cycle context must not carry hostPark after a successful run",
    );
  });
});

Deno.test("with no cycle hook configured, a parked run writes no host park record (Issue #5658)", async () => {
  await withProduction(false, FREE, async (production, harness) => {
    await production.deps.runIssueCallbacks!(PARKED);
    assertFalse(
      await exists(join(harness.workDir, HOST_PARK_RECORD_FILE)),
      "without a cycle hook there is no park record to write",
    );
  });
});
