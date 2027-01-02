/**
 * The restart recorder's outcome events are the host program's to write
 * (Issue #6589, part of #6581).
 *
 * The worker's other modules still write the same log through
 * `emitSelfHealEvent`, so these tests hold the two writers to one format:
 *
 *   - a line the program writes is, byte for byte, the line
 *     `emitSelfHealEvent` writes for the same event, and
 *     `summariseSelfHealEvents` reads it back as that event;
 *   - an events log that cannot be written is reported on stderr, and the
 *     recorder still answers with its backoff.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  recordContainerRestartOutcome,
  STATE_FILENAME,
} from "../lib/container_restart_backoff.ts";
import {
  emitSelfHealEvent,
  eventsLogPath,
  summariseSelfHealEvents,
} from "../lib/self_heal_events.ts";

const CRASH_CONFIG = {
  workerName: "test",
  cooldownSeconds: 3600,
  logTailMaxBytes: 4096,
  stateDir: "/nonexistent-self-heal-rust-test",
};

Deno.test("a recovery event the program writes is the line emitSelfHealEvent writes", async () => {
  const rustDir = await Deno.makeTempDir({ prefix: "self_heal_rust_" });
  const tsDir = await Deno.makeTempDir({ prefix: "self_heal_ts_" });
  try {
    await Deno.writeTextFile(
      `${rustDir}/${STATE_FILENAME}`,
      JSON.stringify({
        consecutiveFailures: 2,
        lastPhase: "image_build",
        lastExitStatus: 1,
        lastUpdated: 1700000000,
        streakStartedAt: 1699999000,
      }),
    );
    const outcome = await recordContainerRestartOutcome({
      workDir: rustDir,
      exitStatus: 0,
      crashConfig: CRASH_CONFIG,
      nowSeconds: 1700000100,
    });
    assertEquals(outcome.recovered, true);

    const written = await Deno.readTextFile(eventsLogPath(rustDir));
    const lines = written.split("\n").filter((line) => line !== "");
    assertEquals(lines.length, 1, written);
    const timestamp = JSON.parse(lines[0] ?? "{}").timestamp as string;
    assert(!Number.isNaN(Date.parse(timestamp)), timestamp);

    const event = {
      module: "container_restart",
      action: "recovered",
      reason: "launcher succeeded after 2 consecutive failures — " +
        "container environment reconstructed",
      result: "ok" as const,
      details: { previousFailures: 2, previousPhase: "image_build" },
    };
    await emitSelfHealEvent({ ...event, timestamp }, { workDir: tsDir });
    assertEquals(written, await Deno.readTextFile(eventsLogPath(tsDir)));

    const summary = await summariseSelfHealEvents({
      workDir: rustDir,
      now: () => new Date(Date.parse(timestamp) + 1000),
    });
    assertEquals(summary.malformedLines, 0);
    assertEquals(summary.recent, [{ timestamp, ...event }]);
  } finally {
    await Deno.remove(rustDir, { recursive: true });
    await Deno.remove(tsDir, { recursive: true });
  }
});

Deno.test("an events log that cannot be written is reported and the recorder still backs off", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "self_heal_unwritable_" });
  try {
    // A file where the logs directory belongs: no event can be appended.
    await Deno.writeTextFile(`${workDir}/logs`, "not a directory");
    const warnings: string[] = [];
    const outcome = await recordContainerRestartOutcome({
      workDir,
      exitStatus: 1,
      crashConfig: CRASH_CONFIG,
      nowSeconds: 1700000400,
      warn: (message) => warnings.push(message),
    });
    assertEquals(outcome.consecutiveFailures, 1);
    assertEquals(outcome.backoffSeconds, 60);
    assertEquals(warnings.length, 1, warnings.join("\n"));
    assert(
      (warnings[0] ?? "").startsWith(
        "[self-heal] cannot record the container_restart restart_backoff " +
          `event in ${workDir}/logs/self-heal.jsonl: `,
      ),
      warnings[0],
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});
