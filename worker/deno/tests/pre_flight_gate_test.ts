/**
 * Tests for the pre-flight enforcement gate (Issue #3577).
 *
 * The regression that matters is fail-open: a command that cannot be started
 * or that times out must BLOCK, never be reported as a pass. These tests
 * assert on the distinct `reason` string, not just the boolean, so a future
 * refactor that swallows a spawn error into "passed" fails here.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import {
  PRE_FLIGHT_DEFAULT_TIMEOUT_SECONDS,
  type PreFlightCommandResult,
  PreFlightGateError,
  type PreFlightRunner,
  runPreFlightGate,
  tokeniseCommand,
} from "../lib/pre_flight_gate.ts";
import { TIMEOUT_EXIT_CODE } from "../lib/git_timeout.ts";

/** Build a runner that records the commands it saw and returns scripted results. */
function scriptedRunner(
  results: Record<string, PreFlightCommandResult>,
): { runner: PreFlightRunner; calls: string[] } {
  const calls: string[] = [];
  const runner: PreFlightRunner = (command) => {
    calls.push(command);
    const result = results[command];
    if (!result) {
      throw new Error(`unexpected command in test: ${command}`);
    }
    return Promise.resolve(result);
  };
  return { runner, calls };
}

const ok = (): PreFlightCommandResult => ({
  started: true,
  code: 0,
  stdout: "",
  stderr: "",
});

Deno.test("runPreFlightGate - empty command list runs nothing and passes", async () => {
  let invoked = false;
  const runner: PreFlightRunner = () => {
    invoked = true;
    return Promise.resolve(ok());
  };

  const result = await runPreFlightGate([], { runner });

  assert(result.ok, "empty gate must pass");
  assertEquals(invoked, false, "no command should run when the list is empty");
});

Deno.test("runPreFlightGate - all commands exit 0 → passes", async () => {
  const { runner, calls } = scriptedRunner({
    "./a.sh": ok(),
    "./b.sh": ok(),
  });

  const result = await runPreFlightGate(["./a.sh", "./b.sh"], { runner });

  assert(result.ok, "gate should pass when every command exits 0");
  assertEquals(calls, ["./a.sh", "./b.sh"], "commands run in listed order");
});

Deno.test("runPreFlightGate - non-zero exit blocks with reason non-zero-exit", async () => {
  const { runner } = scriptedRunner({
    "./build.sh": {
      started: true,
      code: 2,
      stdout: "Compiling…",
      stderr: "error: cannot find symbol",
    },
  });

  const result = await runPreFlightGate(["./build.sh"], { runner });

  assert(!result.ok, "non-zero exit must block");
  if (!result.ok) {
    assert(result.error instanceof PreFlightGateError);
    assertEquals(result.error.reason, "non-zero-exit");
    assertEquals(result.error.exitCode, 2);
    // Captured output is surfaced so the fixer sees the real compiler error.
    assert(
      result.error.output.includes("cannot find symbol"),
      "failing command output must be surfaced",
    );
    assert(result.error.output.includes("Compiling"), "stdout captured too");
  }
});

Deno.test("runPreFlightGate - second command does NOT run after the first fails", async () => {
  const { runner, calls } = scriptedRunner({
    "./first.sh": { started: true, code: 1, stdout: "", stderr: "boom" },
    "./second.sh": ok(),
  });

  const result = await runPreFlightGate(["./first.sh", "./second.sh"], {
    runner,
  });

  assert(!result.ok, "first failure must abort the gate");
  assertEquals(calls, ["./first.sh"], "the second command must not run");
});

Deno.test("runPreFlightGate - unstartable command blocks with a DISTINCT reason, never a pass", async () => {
  // The command could not even be started (missing / not executable).
  const { runner } = scriptedRunner({
    "./missing.sh": {
      started: false,
      code: -1,
      stdout: "",
      stderr: "No such file or directory (os error 2)",
    },
  });

  const result = await runPreFlightGate(["./missing.sh"], { runner });

  assert(!result.ok, "'could not run the check' must be a block, never a pass");
  if (!result.ok) {
    assert(result.error instanceof PreFlightGateError);
    // Distinct reason — this is the fail-open regression guard.
    assertEquals(result.error.reason, "not-started");
    assert(
      result.error.reason !== "non-zero-exit",
      "unstartable must NOT be classified as a check failure",
    );
    assert(
      /could not be started/i.test(result.error.message),
      "message must be distinct from 'check failed'",
    );
  }
});

Deno.test("runPreFlightGate - timeout blocks with reason timeout", async () => {
  const { runner } = scriptedRunner({
    "./slow.sh": {
      started: true,
      code: TIMEOUT_EXIT_CODE,
      stdout: "",
      stderr: "timed out",
      timedOut: true,
    },
  });

  const result = await runPreFlightGate(["./slow.sh"], {
    runner,
    timeoutSeconds: 5,
  });

  assert(!result.ok, "a timeout must block");
  if (!result.ok) {
    assert(result.error instanceof PreFlightGateError);
    assertEquals(result.error.reason, "timeout");
    assert(
      /timed out/i.test(result.error.message),
      "message states the timeout",
    );
  }
});

Deno.test("runPreFlightGate - default timeout is generous for long builds", () => {
  // These builds legitimately take many minutes — 30 minutes by default.
  assertEquals(PRE_FLIGHT_DEFAULT_TIMEOUT_SECONDS, 1800);
});

Deno.test("tokeniseCommand - splits program and args, honours quotes", () => {
  assertEquals(tokeniseCommand("./pre-flight.sh"), ["./pre-flight.sh"]);
  assertEquals(tokeniseCommand("mvn -q compile"), ["mvn", "-q", "compile"]);
  assertEquals(
    tokeniseCommand(`sh -c "echo hi there"`),
    ["sh", "-c", "echo hi there"],
  );
  assertEquals(tokeniseCommand("   "), []);
});

// --- Real subprocess: genuinely missing binary is classified not-started ---

Deno.test("runPreFlightGate - real missing binary is not-started (fail loud)", async () => {
  const result = await runPreFlightGate(
    ["./definitely-not-a-real-command-3577"],
    { timeoutSeconds: 30 },
  );

  assert(!result.ok, "a genuinely missing command must block");
  if (!result.ok) {
    assert(result.error instanceof PreFlightGateError);
    assertEquals(
      result.error.reason,
      "not-started",
      "a missing binary must be 'not-started', never a silent pass",
    );
  }
});

Deno.test("runPreFlightGate - real non-zero exit is non-zero-exit", async () => {
  const result = await runPreFlightGate(["false"], { timeoutSeconds: 30 });

  assert(!result.ok, "a command exiting non-zero must block");
  if (!result.ok) {
    assert(result.error instanceof PreFlightGateError);
    assertEquals(result.error.reason, "non-zero-exit");
  }
});

Deno.test("runPreFlightGate - real success passes", async () => {
  const result = await runPreFlightGate(["true"], { timeoutSeconds: 30 });
  assert(result.ok, "a command exiting 0 must pass");
});

const manyFiles = (n: number) =>
  Array.from({ length: n }, (_, i) => `'tests/f${i}_test.ts'`).join(" ");

const failing = (stderr = "boom"): PreFlightCommandResult => ({
  started: true,
  code: 1,
  stdout: "",
  stderr,
});

async function blockFor(
  command: string,
  extra: Partial<Parameters<typeof runPreFlightGate>[1]> = {},
): Promise<PreFlightGateError> {
  const { runner } = scriptedRunner({ [command]: failing() });
  const result = await runPreFlightGate([command], { runner, ...extra });
  assert(!result.ok);
  return result.error;
}

Deno.test("runPreFlightGate - a command quoting 400 files is named by a file count (Issue #5113)", async () => {
  const command = `deno task test:unit ${manyFiles(400)}`;
  const error = await blockFor(command);
  assertStringIncludes(
    error.message,
    "command `deno task test:unit (400 files)`",
  );
  assertFalse(error.message.includes("tests/f399_test.ts"));
  assertEquals(error.command, command);
});

Deno.test("runPreFlightGate - trailing flags stay after the file count (Issue #5113)", async () => {
  const command = `deno task test:unit ${manyFiles(400)} --serial-only`;
  const error = await blockFor(command);
  assertStringIncludes(
    error.message,
    "command `deno task test:unit (400 files) --serial-only`",
  );
  assertEquals(error.command, command);
});

Deno.test("runPreFlightGate - a short command stays verbatim (Issue #5113)", async () => {
  const command = "deno fmt --check --permit-no-files src/big.ts";
  const error = await blockFor(command);
  assertStringIncludes(error.message, `command \`${command}\``);
});

Deno.test("runPreFlightGate - summariseFailure text goes before the output, null adds nothing (Issue #5113)", async () => {
  const command = "deno task test:unit";
  const withSummary = await blockFor(command, {
    summariseFailure: () => "SUMMARY-TEXT",
  });
  const s = withSummary.message.indexOf("\n\nSUMMARY-TEXT");
  assert(s > 0);
  assert(s < withSummary.message.indexOf("\n\nboom"));
  const without = await blockFor(command, { summariseFailure: () => null });
  assertEquals(
    without.message.endsWith("blocked.\n\nboom"),
    true,
  );
  assertFalse(without.message.includes("SUMMARY"));
});

// The ANSI lines below were copied from real deno 2.9.9 output under
// FORCE_COLOR=1 (Issue #5729).
const PASSED_DOT = "\x1b[0m\x1b[38;5;245m.\x1b[0m";
const IGNORED_DOT = "\x1b[0m\x1b[36m,\x1b[0m";
const FAILED_DOT = "\x1b[0m\x1b[1m\x1b[31m!\x1b[0m";
const taskEcho = (task: string, rest: string) =>
  `\x1b[0m\x1b[32mTask\x1b[0m \x1b[0m\x1b[36m${task}\x1b[0m ${rest}`;

/** The BLOCK error for one command's scripted result. */
async function blockedBy(
  command: string,
  result: Partial<PreFlightCommandResult>,
  extra: Partial<Parameters<typeof runPreFlightGate>[1]> = {},
): Promise<PreFlightGateError> {
  const { runner } = scriptedRunner({
    [command]: { ...failing(""), ...result },
  });
  const outcome = await runPreFlightGate([command], { runner, ...extra });
  assert(!outcome.ok);
  return outcome.error;
}

Deno.test("runPreFlightGate - a deno task block leaves out dot progress and the task echo (Issue #5729)", async () => {
  const command = `deno task test:unit ${manyFiles(400)}`;
  const failLine =
    "FAIL: every test in tests/f7_test.ts (2, 2.69s) is over the 1.00s unit-test budget";
  const heading = "=== deno test: parallel pass";
  const stdout = [
    heading,
    ...Array.from({ length: 50 }, () => PASSED_DOT),
    IGNORED_DOT,
    FAILED_DOT,
    "..,!....",
    ".\r",
    "=== parallel pass: PASSED in 312.4s",
    failLine,
  ].join("\n");
  const stderr = taskEcho(
    "test:unit",
    `deno run unit_test_runner.ts ${manyFiles(400)}`,
  );
  let summarised = "";
  const error = await blockedBy(command, { stdout, stderr }, {
    summariseFailure: (output) => {
      summarised = output;
      return null;
    },
  });
  assert(
    error.message.endsWith(
      `are blocked.\n\n${heading}\n=== parallel pass: PASSED in 312.4s\n${failLine}`,
    ),
  );
  for (const dot of [PASSED_DOT, IGNORED_DOT, FAILED_DOT]) {
    assertFalse(error.message.includes(dot));
  }
  assertFalse(error.message.includes("tests/f399_test.ts"));
  assertStringIncludes(error.output, PASSED_DOT);
  assertStringIncludes(error.output, "tests/f399_test.ts");
  assertEquals(summarised, error.output);
});

Deno.test("runPreFlightGate - lines that only look like progress or the echo are kept (Issue #5729)", async () => {
  const longRun = ".".repeat(100_000) + "x";
  const error = await blockedBy("deno task test:unit", {
    stdout: ["diff:", "    .", "... retrying", longRun].join("\n"),
    stderr: [
      taskEcho("test:unit", "deno run first"),
      "Task other failed",
      "Task test:unit second",
    ].join("\n"),
  });
  for (
    const kept of [
      "\n    .\n",
      "... retrying",
      longRun,
      "Task other failed",
      "Task test:unit second",
    ]
  ) {
    assertStringIncludes(error.message, kept);
  }
  assertFalse(error.message.includes("deno run first"));
});

Deno.test("runPreFlightGate - a non-deno command's output is shown whole (Issue #5729)", async () => {
  const error = await blockedBy("./check.sh", {
    stdout: "...",
    stderr: "Task test:unit x",
  });
  assert(error.message.endsWith("\n\n...\nTask test:unit x"));
});

Deno.test("runPreFlightGate - deno test drops dots but keeps a Task line (Issue #5729)", async () => {
  const error = await blockedBy("deno test", {
    stdout: "running\n.\ndone",
    stderr: "Task test failed",
  });
  assert(error.message.endsWith("\n\nrunning\ndone\nTask test failed"));
});

Deno.test("runPreFlightGate - timeout and not-started blocks show the filtered output (Issue #5729)", async () => {
  for (const flags of [{ timedOut: true }, { started: false, code: -1 }]) {
    const error = await blockedBy("deno task test:unit", {
      ...flags,
      stdout: `${PASSED_DOT}\nlast words`,
      stderr: taskEcho("test:unit", "deno run first"),
    });
    assert(error.message.endsWith("\n\nlast words"), error.message);
    assertStringIncludes(error.output, PASSED_DOT);
  }
});
