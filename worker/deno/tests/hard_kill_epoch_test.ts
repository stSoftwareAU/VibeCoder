/**
 * Tests for the hard-kill epoch check the launcher parity test uses (Issue
 * #6116).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertThrows } from "@std/assert";
import { assertHardKillEpoch } from "./support/hard_kill_epoch.ts";

const epoch = (seconds: number) => [`VIBE_HARD_KILL_AT_EPOCH=${seconds}`];

Deno.test("assertHardKillEpoch - a slow launch passes with the epoch it took at its start", () => {
  // Ten minutes long, and the plan read the clock in the first second.
  const slow = { beforeMs: 1_000_400, afterMs: 1_600_400 };
  assertHardKillEpoch("run.ps1", epoch(1_000 + 11_400), slow);
  assertHardKillEpoch("run.ps1", epoch(1_601 + 11_400), slow);
});

Deno.test("assertHardKillEpoch - a value from outside the launch fails", () => {
  const launch = { beforeMs: 1_000_400, afterMs: 1_002_400 };
  for (const wrong of [999, 1_004]) {
    assertThrows(
      () => assertHardKillEpoch("run.sh", epoch(wrong + 11_400), launch),
      Error,
      "is not the launch time plus 11400 s (12400..12403)",
    );
  }
});

Deno.test("assertHardKillEpoch - a missing or non-numeric value fails", () => {
  const launch = { beforeMs: 0, afterMs: 1_000 };
  assertThrows(
    () => assertHardKillEpoch("run.sh", [], launch),
    Error,
    "must pass the watchdog's hard-kill instant",
  );
  assertThrows(
    () =>
      assertHardKillEpoch("run.sh", ["VIBE_HARD_KILL_AT_EPOCH=soon"], launch),
    Error,
    "is not the launch time",
  );
});
