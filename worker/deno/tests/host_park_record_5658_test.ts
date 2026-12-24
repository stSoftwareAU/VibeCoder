/**
 * A host parked on its disk floor reports the park to the cycle hook (Issue
 * #5658, building on the park rule of Issue #5241).
 *
 * The park record is exercised as a real file in a temp directory, the clock
 * is injected, and the cycle hook is a real shell script. Expected values are
 * literals, never computed by the code under test.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import type { HostDiskStatus } from "../lib/host_disk.ts";
import {
  describeHostPark,
  type HostParkDiskFacts,
  hostParkDiskFacts,
  hostParkForCycle,
  type HostParkRecord,
  readHostParkRecord,
  recordHostParkOutcome,
} from "../lib/host_park_record.ts";
import { buildCycleCallbackContext } from "../lib/run_callback_context.ts";
import type { CallbacksConfig } from "../lib/run_callbacks_config.ts";
import {
  buildCycleCallbackDocument,
  buildCycleCallbackEnv,
  type CycleCallbackContext,
  invokeCycleCallback,
  type TerminalScanCycle,
} from "../lib/run_callbacks.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

/** Bytes in one GiB, as `host_disk.ts` defines it. */
const GIB = 1_073_741_824;

/** 2026-11-29T01:00:00.000Z, the moment the host first parked. */
const T0 = Date.parse("2026-11-29T01:00:00.000Z");

/** Ten minutes after the first park. */
const T1 = Date.parse("2026-11-29T01:10:00.000Z");

const PARKED_MESSAGE =
  "parked: host disk below floor (52.5 GB free, needs 71.0 GB)";

/** A host_disk park, as a failed run without a PR reports it (Issue #5241). */
const HOST_DISK_PARK = {
  result: "failure" as const,
  outcome: { kind: "no_pr" as const, category: "host_disk" as const },
};

/** A quota park: a deliberate wait, but not a host-disk park. */
const RATE_LIMIT_PARK = {
  result: "failure" as const,
  outcome: { kind: "no_pr" as const, category: "rate_limit" as const },
};

/** A non-park failure: a real failure that must clear any park record. */
const QUALITY_FAILURE = {
  result: "failure" as const,
  outcome: { kind: "no_pr" as const, category: "quality_check" as const },
};

const SUCCESS = { result: "success" as const };

/** Fail the test on any warning the code under test should not emit. */
function unexpectedWarning(message: string): never {
  throw new Error(`unexpected warning: ${message}`);
}

/** A scratch work directory, removed afterwards. */
async function withWorkDir(
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-host-park-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** The park record file, by its literal name, in `dir`. */
function recordPath(dir: string): string {
  return `${dir}/host-park-record.json`;
}

/** Whether a path exists, distinguishing NotFound from any other fault. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** A scratch directory for the shell hook and its evidence files. */
async function withHookDir(
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-host-park-hook-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Write an executable POSIX shell hook and return its absolute path. */
async function writeHook(
  dir: string,
  name: string,
  body: string[],
): Promise<string> {
  const path = `${dir}/${name}`;
  await writeExecutableScript(path, `#!/bin/sh\n${body.join("\n")}\n`);
  return path;
}

/** A cycle context with no park, plus any overrides. */
function cycleContext(
  overrides: Partial<CycleCallbackContext> = {},
): CycleCallbackContext {
  return {
    runId: "vibe-abc-123456",
    host: "worker-1",
    startedAt: "2026-11-29T01:00:00.000Z",
    finishedAt: "2026-11-29T01:05:00.000Z",
    durationSeconds: 300,
    issuesScanned: 4,
    claimsAttempted: 1,
    claimsTaken: 0,
    endReason: "no_eligible_work",
    fleetSummary: {
      claims: 0,
      successes: 0,
      failures: 0,
      skips: 0,
      idleSeconds: 30,
      occupiedSeconds: 0,
      rateLimitedSeconds: 0,
      tokenBlockedSeconds: 0,
    },
    ...overrides,
  };
}

Deno.test("host park - describes a host_disk park with free and needed bytes (Issue #5658)", () => {
  const record: HostParkRecord = {
    schemaVersion: 1,
    category: "host_disk",
    sinceEpochMs: T0,
    freeBytes: 52.5 * GIB,
    neededBytes: 71 * GIB,
  };
  assertEquals(describeHostPark(record, T0 + 90_000), {
    category: "host_disk",
    since: "2026-11-29T01:00:00.000Z",
    parkedSeconds: 90,
    message: PARKED_MESSAGE,
  });
});

Deno.test("host park - describes a park with only free bytes known (Issue #5658)", () => {
  const record: HostParkRecord = {
    schemaVersion: 1,
    category: "host_disk",
    sinceEpochMs: T0,
    freeBytes: 52.5 * GIB,
  };
  assertEquals(
    describeHostPark(record, T0).message,
    "parked: host disk below floor (52.5 GB free)",
  );
});

Deno.test("host park - describes a park with no numbers and never negative seconds (Issue #5658)", () => {
  const record: HostParkRecord = {
    schemaVersion: 1,
    category: "host_disk",
    sinceEpochMs: T0,
  };
  assertEquals(describeHostPark(record, T0 - 5_000), {
    category: "host_disk",
    since: "2026-11-29T01:00:00.000Z",
    parkedSeconds: 0,
    message: "parked: host disk below floor",
  });
});

Deno.test("host park - a host_disk park creates the record and keeps its first-seen time (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const deps = { logWarn: unexpectedWarning };
    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    }, { ...deps, now: () => T0 });
    assertEquals(await readHostParkRecord(dir, deps), {
      schemaVersion: 1,
      category: "host_disk",
      sinceEpochMs: T0,
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    });

    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 50 * GIB,
      neededBytes: 71 * GIB,
    }, { ...deps, now: () => T1 });
    assertEquals(await readHostParkRecord(dir, deps), {
      schemaVersion: 1,
      category: "host_disk",
      sinceEpochMs: T0,
      freeBytes: 50 * GIB,
      neededBytes: 71 * GIB,
    });
  });
});

Deno.test("host park - a rate_limit park leaves a host_disk record unchanged (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const deps = { logWarn: unexpectedWarning };
    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    }, { ...deps, now: () => T0 });
    const before = await readHostParkRecord(dir, deps);

    await recordHostParkOutcome(dir, RATE_LIMIT_PARK, {
      freeBytes: 1 * GIB,
      neededBytes: 2 * GIB,
    }, { ...deps, now: () => T1 });
    assertEquals(await readHostParkRecord(dir, deps), before);
  });
});

Deno.test("host park - a successful run clears the park record (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const deps = { logWarn: unexpectedWarning, now: () => T0 };
    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    }, deps);
    assert(await fileExists(recordPath(dir)));

    await recordHostParkOutcome(dir, SUCCESS, {}, deps);
    assertEquals(await fileExists(recordPath(dir)), false);
  });
});

Deno.test("host park - a non-park failure clears the park record (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const deps = { logWarn: unexpectedWarning, now: () => T0 };
    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    }, deps);
    assert(await fileExists(recordPath(dir)));

    await recordHostParkOutcome(dir, QUALITY_FAILURE, {}, deps);
    assertEquals(await fileExists(recordPath(dir)), false);
  });
});

Deno.test("host park - hostParkForCycle reports a park the disk has not recovered from (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(
      recordPath(dir),
      JSON.stringify({
        schemaVersion: 1,
        category: "host_disk",
        sinceEpochMs: T0,
        freeBytes: 52.5 * GIB,
        neededBytes: 71 * GIB,
      }),
    );
    const logs: string[] = [];
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 52.5 * GIB },
      {
        now: () => T0 + 90_000,
        log: (message) => logs.push(message),
        logWarn: unexpectedWarning,
      },
    );
    assertEquals(fact, {
      category: "host_disk",
      since: "2026-11-29T01:00:00.000Z",
      parkedSeconds: 90,
      message: PARKED_MESSAGE,
    });
    assertEquals(logs.length, 0);
  });
});

Deno.test("host park - hostParkForCycle clears the record once the disk has recovered (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(
      recordPath(dir),
      JSON.stringify({
        schemaVersion: 1,
        category: "host_disk",
        sinceEpochMs: T0,
        freeBytes: 52.5 * GIB,
        neededBytes: 71 * GIB,
      }),
    );
    const logs: string[] = [];
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 72 * GIB },
      {
        now: () => T0 + 90_000,
        log: (message) => logs.push(message),
        logWarn: unexpectedWarning,
      },
    );
    assertEquals(fact, undefined);
    assertEquals(await fileExists(recordPath(dir)), false);
    assertEquals(logs.length, 1);
  });
});

Deno.test("host park - a failed clear after recovery is warned about and not reported as cleared (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(
      recordPath(dir),
      JSON.stringify({
        schemaVersion: 1,
        category: "host_disk",
        sinceEpochMs: T0,
        freeBytes: 52.5 * GIB,
        neededBytes: 71 * GIB,
      }),
    );
    const warnings: string[] = [];
    const logs: string[] = [];
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 72 * GIB },
      {
        now: () => T0 + 90_000,
        log: (message) => logs.push(message),
        logWarn: (message) => warnings.push(message),
        remove: () =>
          Promise.reject(new Deno.errors.PermissionDenied("denied")),
      },
    );
    assertEquals(fact, undefined);
    assertEquals(warnings.length, 1);
    assert(warnings[0]?.includes("could not be cleared"));
    assert(warnings[0]?.includes("denied"));
    assertEquals(logs.some((m) => m.includes("host park cleared")), false);
  });
});

Deno.test("host park - a record without neededBytes is not cleared by any free reading (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(
      recordPath(dir),
      JSON.stringify({
        schemaVersion: 1,
        category: "host_disk",
        sinceEpochMs: T0,
        freeBytes: 52.5 * GIB,
      }),
    );
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 100 * GIB },
      {
        now: () => T0 + 90_000,
        logWarn: unexpectedWarning,
      },
    );
    assertEquals(fact?.message, "parked: host disk below floor (52.5 GB free)");
    assert(await fileExists(recordPath(dir)));
  });
});

Deno.test("host park - hostParkForCycle reports nothing when no record exists (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 52.5 * GIB },
      { now: () => T0, logWarn: unexpectedWarning },
    );
    assertEquals(fact, undefined);
  });
});

Deno.test("host park - malformed JSON is warned about, read as no record, and overwritten by a park (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(recordPath(dir), "{not json");
    const warnings: string[] = [];
    const deps = {
      logWarn: (message: string) => warnings.push(message),
      now: () => T1,
    };
    assertEquals(await readHostParkRecord(dir, deps), null);
    assertEquals(warnings.length, 1);
    assert(warnings.some((w) => w.includes("host-park-record.json")));

    await recordHostParkOutcome(dir, HOST_DISK_PARK, {
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    }, deps);
    assertEquals(await readHostParkRecord(dir, deps), {
      schemaVersion: 1,
      category: "host_disk",
      sinceEpochMs: T1,
      freeBytes: 52.5 * GIB,
      neededBytes: 71 * GIB,
    });
  });
});

Deno.test("host park - a schemaVersion 2 record is warned about and read as no record (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    await Deno.writeTextFile(
      recordPath(dir),
      JSON.stringify({
        schemaVersion: 2,
        category: "host_disk",
        sinceEpochMs: T0,
      }),
    );
    const warnings: string[] = [];
    const fact = await readHostParkRecord(dir, {
      logWarn: (message) => warnings.push(message),
    });
    assertEquals(fact, null);
    assertEquals(warnings.length, 1);
    assert(warnings.some((w) => w.includes("host-park-record.json")));
  });
});

Deno.test("host park - hostParkDiskFacts needs the floor when low and floor plus headroom otherwise (Issue #5658)", () => {
  const floorBytesFor = (totalBytes: number): number => {
    if (totalBytes !== 500 * GIB) throw new Error(`total ${totalBytes}`);
    return 46 * GIB;
  };
  const low: HostDiskStatus = {
    level: "low",
    availableBytes: 40 * GIB,
    totalBytes: 500 * GIB,
    source: "native-df",
    detail: "below floor",
  };
  const ok: HostDiskStatus = {
    level: "ok",
    availableBytes: 60 * GIB,
    totalBytes: 500 * GIB,
    source: "native-df",
    detail: "above floor",
  };
  const unknownTotal: HostDiskStatus = {
    level: "unknown",
    availableBytes: 60 * GIB,
    source: "launch-baseline",
    detail: "no total",
  };
  const expectedLow: HostParkDiskFacts = {
    freeBytes: 40 * GIB,
    neededBytes: 46 * GIB,
  };
  const expectedOk: HostParkDiskFacts = {
    freeBytes: 60 * GIB,
    neededBytes: 71 * GIB,
  };
  assertEquals(hostParkDiskFacts(low, floorBytesFor), expectedLow);
  assertEquals(hostParkDiskFacts(ok, floorBytesFor), expectedOk);
  assertEquals(hostParkDiskFacts(unknownTotal, floorBytesFor), {
    freeBytes: 60 * GIB,
  });
});

Deno.test("host park - the cycle hook receives the park as VIBECODER_HOST_PARK_* and hostPark (Issue #5658)", async () => {
  await withHookDir(async (dir) => {
    const hook = await writeHook(dir, "cycle.sh", [
      `printf '%s' "$VIBECODER_HOST_PARK_CATEGORY" > "${dir}/category.txt"`,
      `printf '%s' "$VIBECODER_HOST_PARK_SINCE" > "${dir}/since.txt"`,
      `printf '%s' "$VIBECODER_HOST_PARKED_SECONDS" > "${dir}/seconds.txt"`,
      `printf '%s' "$VIBECODER_HOST_PARK_MESSAGE" > "${dir}/message.txt"`,
      `cp "$VIBECODER_CALLBACK_CONTEXT" "${dir}/context.json"`,
    ]);
    const callbacks: CallbacksConfig = { cycle: hook, timeoutSeconds: 30 };
    const context = cycleContext({
      hostPark: {
        category: "host_disk",
        since: "2026-11-29T01:00:00.000Z",
        parkedSeconds: 90,
        message: PARKED_MESSAGE,
      },
    });
    const invocations = await invokeCycleCallback({
      callbacks,
      context,
      log: () => {},
      logError: () => {},
      readEnv: (name) => (name === "PATH" ? "/usr/bin:/bin" : undefined),
    });
    assertEquals(invocations.length, 1);
    assertEquals(
      await Deno.readTextFile(`${dir}/category.txt`),
      "host_disk",
    );
    assertEquals(
      await Deno.readTextFile(`${dir}/since.txt`),
      "2026-11-29T01:00:00.000Z",
    );
    assertEquals(await Deno.readTextFile(`${dir}/seconds.txt`), "90");
    assertEquals(await Deno.readTextFile(`${dir}/message.txt`), PARKED_MESSAGE);
    const document = JSON.parse(
      await Deno.readTextFile(`${dir}/context.json`),
    ) as { hostPark?: { message: string } };
    assertEquals(document.hostPark?.message, PARKED_MESSAGE);
  });
});

Deno.test("host park - with no park the cycle hook gets no VIBECODER_HOST_PARK_* variable and no hostPark key (Issue #5658)", async () => {
  await withHookDir(async (dir) => {
    const hook = await writeHook(dir, "cycle.sh", [
      `printf '%s' "\${VIBECODER_HOST_PARK_MESSAGE-unset}" > "${dir}/message.txt"`,
      `cp "$VIBECODER_CALLBACK_CONTEXT" "${dir}/context.json"`,
    ]);
    const callbacks: CallbacksConfig = { cycle: hook, timeoutSeconds: 30 };
    await invokeCycleCallback({
      callbacks,
      context: cycleContext(),
      log: () => {},
      logError: () => {},
      readEnv: (name) => (name === "PATH" ? "/usr/bin:/bin" : undefined),
    });
    assertEquals(await Deno.readTextFile(`${dir}/message.txt`), "unset");
    const document = JSON.parse(
      await Deno.readTextFile(`${dir}/context.json`),
    ) as Record<string, unknown>;
    assertEquals("hostPark" in document, false);
    assertEquals(
      buildCycleCallbackDocument(cycleContext()).hostPark,
      undefined,
    );
    const env = buildCycleCallbackEnv(cycleContext(), "", () => undefined);
    assertEquals(
      Object.keys(env).filter((name) => name.startsWith("VIBECODER_HOST_PARK")),
      [],
    );
  });
});

Deno.test("host park - buildCycleCallbackContext carries hostPark only when given (Issue #5658)", () => {
  const cycle: TerminalScanCycle = {
    startedAtEpochMs: T0,
    finishedAtEpochMs: T0 + 300_000,
    issuesScanned: 4,
    claimsAttempted: 1,
    claimsTaken: 0,
    endReason: "no_eligible_work",
    fleetSummary: {
      claims: 0,
      successes: 0,
      failures: 0,
      skips: 0,
      idleSeconds: 30,
      occupiedSeconds: 0,
      rateLimitedSeconds: 0,
      tokenBlockedSeconds: 0,
    },
  };
  const identity = { runId: "vibe-abc-123456", host: "worker-1" };
  const without = buildCycleCallbackContext(cycle, identity);
  assertEquals("hostPark" in without, false);

  const fact = {
    category: "host_disk" as const,
    since: "2026-11-29T01:00:00.000Z",
    parkedSeconds: 90,
    message: PARKED_MESSAGE,
  };
  const withPark = buildCycleCallbackContext(cycle, identity, fact);
  assertEquals(withPark.hostPark, fact);
});

Deno.test("host park - a held host with no record writes one and reports it, keeping its first-seen time (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const facts = { freeBytes: 30 * GIB, neededBytes: 46 * GIB };
    const first = await hostParkForCycle(
      dir,
      facts,
      { now: () => T0, logWarn: unexpectedWarning },
      true,
    );
    assertEquals(first, {
      category: "host_disk",
      since: "2026-11-29T01:00:00.000Z",
      parkedSeconds: 0,
      message: "parked: host disk below floor (30.0 GB free, needs 46.0 GB)",
    });
    assertEquals(await readHostParkRecord(dir), {
      schemaVersion: 1,
      category: "host_disk",
      sinceEpochMs: T0,
      freeBytes: 30 * GIB,
      neededBytes: 46 * GIB,
    });

    // A later held cycle keeps `since` and refreshes the facts.
    const later = await hostParkForCycle(
      dir,
      { freeBytes: 31 * GIB, neededBytes: 46 * GIB },
      { now: () => T1, logWarn: unexpectedWarning },
      true,
    );
    assertEquals(later?.since, "2026-11-29T01:00:00.000Z");
    assertEquals(later?.parkedSeconds, 600);
    assertEquals(
      later?.message,
      "parked: host disk below floor (31.0 GB free, needs 46.0 GB)",
    );
  });
});

Deno.test("host park - a held host reports the park even when the record cannot be written (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const warnings: string[] = [];
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 30 * GIB, neededBytes: 46 * GIB },
      {
        now: () => T0,
        logWarn: (message) => warnings.push(message),
        write: () => Promise.reject(new Error("disk is read-only")),
      },
      true,
    );
    assertEquals(
      fact?.message,
      "parked: host disk below floor (30.0 GB free, needs 46.0 GB)",
    );
    assertEquals(warnings.length, 1);
    assert(warnings[0]!.includes("disk is read-only"));
    assertEquals(await fileExists(recordPath(dir)), false);
  });
});

Deno.test("host park - a host that is not held and has no record reports nothing, however low the disk reads (Issue #5658)", async () => {
  await withWorkDir(async (dir) => {
    const fact = await hostParkForCycle(
      dir,
      { freeBytes: 30 * GIB, neededBytes: 46 * GIB },
      { now: () => T0, logWarn: unexpectedWarning },
      false,
    );
    assertEquals(fact, undefined);
    assertEquals(await fileExists(recordPath(dir)), false);
  });
});
