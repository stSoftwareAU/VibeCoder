/**
 * The guest-memory claim gate (Issue #6162): which readings are "low", which
 * processes are named, and how long a claim waits.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  awaitGuestMemoryForClaim,
  describeLargestProcesses,
  type GuestMemoryClaimStatus,
  readGuestMemoryClaimStatus,
} from "../lib/guest_memory_claim_gate.ts";
import { probeHostMemoryPressure } from "../lib/memory_pressure.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** A status read from a Linux probe over the given figures. */
function status(total: number, available: number) {
  return readGuestMemoryClaimStatus(() =>
    probeHostMemoryPressure({
      os: "linux",
      systemMemoryInfo: () => ({ total, available }),
    })
  );
}

Deno.test("claim status: the incident's 522 MiB of 7.9 GiB is low (Issue #6162)", async () => {
  assertEquals(await status(7.9 * GIB, 522 * MIB), {
    level: "low",
    detail: "high (522 MiB of 7.9 GiB available)",
  });
});

Deno.test("claim status: ample memory, and exactly 10% available, are ok (Issue #6162)", async () => {
  assertEquals((await status(7.9 * GIB, 7.5 * GIB)).level, "ok");
  assertEquals((await status(10 * GIB, GIB)).level, "ok");
});

Deno.test("claim status: a reading without figures never reads low (Issue #6162)", async () => {
  for (const level of ["high", "unknown"] as const) {
    assertEquals(
      await readGuestMemoryClaimStatus(() => Promise.resolve({ level })),
      { level: "unknown", detail: level },
    );
  }
});

Deno.test("largest processes: the top three by resident size (Issue #6162)", async () => {
  const table = [
    "    PID    PPID   RSS     ELAPSED COMMAND",
    "      1       0  2048    01:02:03 /sbin/init",
    "     10       1 921600      10:00 deno test --parallel",
    "     11       1 1048576     09:00 node claude",
    "     12       1 512000      00:30 cargo build",
  ].join("\n");
  assertEquals(
    await describeLargestProcesses(() => Promise.resolve(table)),
    "largest processes: pid=11 rss=1024 MiB node claude; " +
      "pid=10 rss=900 MiB deno test --parallel; " +
      "pid=12 rss=500 MiB cargo build",
  );
});

Deno.test("largest processes: a failed or empty process table says so (Issue #6162)", async () => {
  assertEquals(
    await describeLargestProcesses(() =>
      Promise.reject(new Error("ps timed out after 10000ms"))
    ),
    "the process table could not be read: ps timed out after 10000ms",
  );
  assertEquals(
    await describeLargestProcesses(() => Promise.resolve("")),
    "the process table was empty",
  );
});

/** Run the wait against a reading that stays low. */
async function waitOnLow(shouldStop: () => boolean) {
  const sleeps: number[] = [];
  const warnings: string[] = [];
  const low: GuestMemoryClaimStatus = { level: "low", detail: "high" };
  const verdict = await awaitGuestMemoryForClaim({
    check: () => Promise.resolve(low),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    shouldStop,
    info: () => {},
    warn: (m) => warnings.push(m),
  });
  return { verdict, sleeps, warnings };
}

Deno.test("claim wait: twelve 5 s re-reads, then low (Issue #6162)", async () => {
  const { verdict, sleeps, warnings } = await waitOnLow(() => false);
  assertEquals(verdict, "low");
  assertEquals(sleeps, Array(12).fill(5_000));
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0]!, "waiting up to 60s");
});

Deno.test("claim wait: a stop request ends it without sleeping (Issue #6162)", async () => {
  const { verdict, sleeps } = await waitOnLow(() => true);
  assertEquals(verdict, "stopped");
  assertEquals(sleeps, []);
});
