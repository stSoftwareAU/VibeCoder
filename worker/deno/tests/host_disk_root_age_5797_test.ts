/**
 * The ephemeral cargo root's refresh names the age of the last completed
 * measurement (Issue #5797).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  HOST_DISK_AVAIL_ENV,
  HOST_DISK_TOTAL_ENV,
  HostDiskMonitor,
} from "../lib/host_disk.ts";

const GIB = 1_073_741_824;

function monitorWith(options: {
  usedBytes: () => number;
  now: () => number;
  measure: () => Promise<number | null>;
  avail?: number;
}) {
  return new HostDiskMonitor({
    workDir: "/work",
    env: (n) =>
      n === HOST_DISK_AVAIL_ENV
        ? String(options.avail ?? 60 * GIB)
        : n === HOST_DISK_TOTAL_ENV
        ? String(460 * GIB)
        : undefined,
    probe: () =>
      Promise.resolve({
        availableBytes: 0,
        usedBytes: options.usedBytes(),
        totalBytes: 504 * GIB,
      }),
    now: options.now,
    measureEphemeralCargoRoot: options.measure,
  });
}

Deno.test("Issue #5797 - the refresh names the age of the last completed root figure", async () => {
  let usedBytes = 30 * GIB;
  let rootBytes = 0;
  let t = 0;
  const m = monitorWith({
    usedBytes: () => usedBytes,
    now: () => t,
    measure: () => Promise.resolve(rootBytes),
  });
  // Cycle start: the root has just been released, and the report records 0.
  m.recordEphemeralCargoRootBytes(0);
  assertEquals((await m.check()).level, "ok");

  // Ten minutes later builds have grown the root and the volume past the floor.
  rootBytes = 38.5 * GIB;
  usedBytes = 85 * GIB;
  t = 10 * 60_000;
  const low = await m.check();
  assertEquals(low.level, "low");
  assertStringIncludes(
    low.detail,
    "ephemeral cargo root refresh in progress (last measured 0.0 GB 10m 0s ago; growth since then is not measured yet)",
  );

  const refreshed = await m.check({ force: true });
  assertEquals(refreshed.level, "low");
  assertStringIncludes(refreshed.detail, "ephemeral cargo root 38.5 GB");
  assertEquals(refreshed.detail.includes("refresh in progress"), false);
});

Deno.test("Issue #5797 - an unmeasured root reads no completed measurement, with no age", async () => {
  const m = monitorWith({
    usedBytes: () => 0,
    now: () => 0,
    measure: () => Promise.resolve(38.5 * GIB),
    avail: 5 * GIB,
  });
  // Never recorded: the first low check starts a refresh with no figure held.
  const low = await m.check({ force: true });
  assertEquals(low.level, "low");
  assertStringIncludes(
    low.detail,
    "ephemeral cargo root refresh in progress (no completed measurement)",
  );
  assertEquals(/ ago\b/.test(low.detail), false);
  assertEquals(low.detail.includes("last measured"), false);
});

Deno.test("Issue #5797 - a failed refresh reports unknown, not the age of an old figure", async () => {
  let usedBytes = 30 * GIB;
  let t = 0;
  const m = monitorWith({
    usedBytes: () => usedBytes,
    now: () => t,
    measure: () => Promise.reject(new Error("du failed")),
  });
  m.recordEphemeralCargoRootBytes(9 * GIB);
  assertEquals((await m.check()).level, "ok");

  // The volume grows past the floor; the refresh fails.
  usedBytes = 140 * GIB;
  t = 10 * 60_000;
  assertEquals((await m.check({ force: true })).level, "low");

  const failed = await m.check({ force: true });
  assertEquals(failed.level, "low");
  assertStringIncludes(
    failed.detail,
    "ephemeral cargo root unknown on the container's own layer: du failed",
  );
  assertEquals(failed.detail.includes("last measured"), false);
  assertEquals(/ ago\b/.test(failed.detail), false);
});
