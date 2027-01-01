/**
 * The restart backoff's decision and state half is the host program's
 * (Issue #6580, part of #6371).
 *
 * These tests ask the real program, through the TypeScript that reaches it:
 *
 *   - the defaults TypeScript still names (the command's flags, the
 *     escalation's attempt cap, the supervisor's deadline statuses) are the
 *     ones the program decides with;
 *   - a state file the TypeScript wrote before the update is read without
 *     losing its failure streak or its queued escalation, and the next
 *     outcome carries both on;
 *   - a corrupt state file is reported, and the backoff still comes from the
 *     failure it records rather than a silent reset;
 *   - a recorder that cannot start the program fails loud, naming
 *     `container-restart-backoff`, and prints no interval a supervisor could
 *     mistake for a real one.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  CONTAINER_RESTART_DEFAULTS,
  CONTAINER_START_EXIT_CODES,
  ESCALATION_MAX_ATTEMPTS,
  loadContainerRestartState,
  recordContainerRestartOutcome,
  STATE_FILENAME,
  SUPERVISOR_DEADLINE_EXIT_CODES,
} from "../lib/container_restart_backoff.ts";
import { askRestartProgram } from "../lib/container_restart_program.ts";

/** A state file as the TypeScript recorder wrote it: mid-streak, one escalation delivered and a retry queued. */
const TYPESCRIPT_STATE = `{
  "consecutiveFailures": 4,
  "lastPhase": "image_build",
  "lastExitStatus": 1,
  "lastUpdated": 1700000300,
  "streakStartedAt": 1700000000,
  "escalation": {
    "phase": "image_build",
    "streakStartedAt": 1700000000,
    "delivered": 1,
    "lastNotifiedAt": 1700000100,
    "lastAttemptAt": 1700000200,
    "pending": {
      "attempts": 2,
      "lastReason": "hook_timeout",
      "firstAttemptedAt": 1700000150,
      "reported": false
    }
  }
}`;

const CRASH_CONFIG = {
  workerName: "test",
  cooldownSeconds: 3600,
  logTailMaxBytes: 4096,
  stateDir: "/nonexistent-restart-program-test",
};

Deno.test("the defaults TypeScript names are the ones the program decides with", async () => {
  assertEquals(await askRestartProgram("defaults", {}), {
    config: { ...CONTAINER_RESTART_DEFAULTS },
    escalationMaxAttempts: ESCALATION_MAX_ATTEMPTS,
    supervisorDeadlineExitCodes: [...SUPERVISOR_DEADLINE_EXIT_CODES],
    containerStartExitCodes: [...CONTAINER_START_EXIT_CODES],
    renotifyScheduleSeconds: [0, 3600, 86400],
  });
});

Deno.test("a state file the TypeScript wrote keeps its streak and its queued escalation across the update", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "restart_program_state_" });
  try {
    await Deno.writeTextFile(`${workDir}/${STATE_FILENAME}`, TYPESCRIPT_STATE);
    const warnings: string[] = [];
    assertEquals(
      await loadContainerRestartState(workDir, (m) => warnings.push(m)),
      JSON.parse(TYPESCRIPT_STATE),
    );
    assertEquals(warnings, []);

    // The next failure of the same phase is the fifth of the same streak, and
    // the refused escalation is retried rather than reported afresh.
    const outcome = await recordContainerRestartOutcome({
      workDir,
      exitStatus: 1,
      phaseMarker: "image_build",
      crashConfig: CRASH_CONFIG,
      now: () => 1700000400,
      send: () =>
        Promise.resolve({
          ok: true,
          value: { notified: false, reason: "rate_limited" },
        }),
    });
    assertEquals(outcome.consecutiveFailures, 5);
    assertEquals(outcome.backoffSeconds, 960);
    assertEquals(outcome.escalationPendingAttempts, 3);
    const saved = JSON.parse(
      await Deno.readTextFile(`${workDir}/${STATE_FILENAME}`),
    );
    assertEquals(saved.streakStartedAt, 1700000000);
    assertEquals(saved.escalation.delivered, 1);
    assertEquals(saved.escalation.pending.attempts, 3);
    assertEquals(saved.escalation.pending.firstAttemptedAt, 1700000150);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("a corrupt state file is reported and the failure still backs off", async () => {
  const workDir = await Deno.makeTempDir({
    prefix: "restart_program_corrupt_",
  });
  try {
    const path = `${workDir}/${STATE_FILENAME}`;
    await Deno.writeTextFile(path, "{ half written");
    const warnings: string[] = [];
    const outcome = await recordContainerRestartOutcome({
      workDir,
      exitStatus: 1,
      crashConfig: CRASH_CONFIG,
      now: () => 1700000400,
      warn: (m) => warnings.push(m),
    });
    assertEquals(warnings, [
      `[STATE_LOAD_FAILURE] container-restart state at ${path} could not be ` +
      "loaded (not valid JSON: it stops at line 1, column 3) — falling back " +
      "to empty state, so every recorded entry has been discarded.",
    ]);
    assertEquals(outcome.consecutiveFailures, 1);
    assertEquals(outcome.backoffSeconds, 60);
    assertEquals(
      JSON.parse(await Deno.readTextFile(path)).consecutiveFailures,
      1,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("a recorder that cannot start the program fails loud and prints no interval", async () => {
  // A Deno with no vibecoder on its PATH and none installed under its state
  // directory: the supervisor must see a failed recorder, not a backoff.
  const root = await Deno.makeTempDir({ prefix: "restart_program_missing_" });
  try {
    // mod.ts loads a worker configuration before any command.
    await Deno.writeTextFile(
      `${root}/worker.json`,
      JSON.stringify({ repos: ["org/repo"], service_accounts: ["testbot"] }),
    );
    const deno = Deno.execPath();
    const output = await new Deno.Command(deno, {
      args: [
        "run",
        "--frozen",
        `--lock=${new URL("../deno.lock", import.meta.url).pathname}`,
        "--allow-env",
        "--allow-read",
        "--allow-write",
        "--allow-run",
        "--allow-net",
        "--allow-sys=hostname",
        new URL("../mod.ts", import.meta.url).pathname,
        "container-restart-backoff",
        "--exit-status",
        "1",
        "--work-dir",
        root,
        "--log-dir",
        root,
        "--state-dir",
        root,
      ],
      cwd: root,
      clearEnv: true,
      env: {
        PATH: deno.slice(0, deno.lastIndexOf("/")),
        HOME: root,
        VIBE_STATE_DIR: root,
        CONFIG_FILE: `${root}/worker.json`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(output.stdout);
    const stderr = new TextDecoder().decode(output.stderr);
    assertEquals(output.code, 1, stderr);
    assertEquals(stdout.trim().match(/^\d+$/m), null, stdout);
    assertStringIncludes(stderr, "container-restart-backoff");
    assertStringIncludes(stderr, "could not run vibecoder");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
