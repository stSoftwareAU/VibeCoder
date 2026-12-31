/**
 * Tests for the pre-push gate's `deno test` baseline and outage handling
 * (Issue #4930, PR #5034 review).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  BASELINE_WORKTREE_DIR,
  type DenoTestBaseline,
  denoTestFailureKeys,
  denoTestFailureSummary,
  hasUncaughtError,
  isDenoFetchFailure,
  judgeDenoTestCheck,
  judgeDenoTestFailure,
  runUnitTestWarmups,
  serialPassSkipped,
  unitTestCommand,
  worktreeBaseline,
} from "../lib/deno_test_baseline.ts";
import {
  PreFlightGateError,
  type PreFlightRunner,
  runPreFlightGate,
} from "../lib/pre_flight_gate.ts";
import { unitTestTimeBudget } from "../lib/unit_test_time_budget.ts";
import { defaultPrePushGit } from "../lib/pre_push_gate.ts";

// Output shape observed from `deno test` 2.x (ERRORS then FAILURES sections).
const OBSERVED = `running 3 tests from ./a_test.ts
boom one ... FAILED (403µs)
nested ...
  inner ... FAILED (0ms)

 ERRORS 

boom one => ./a_test.ts:1:6
error: Error: x

nested ... inner => ./a_test.ts:3:44
error: Error: y

 FAILURES 

boom one => ./a_test.ts:1:6
nested ... inner => ./a_test.ts:3:44

FAILED | 1 passed | 2 failed (1 step) (4ms)
`;

function failure(
  output: string,
  reason: PreFlightGateError["reason"] = "non-zero-exit",
): PreFlightGateError {
  return new PreFlightGateError({
    reason,
    command: "deno task test:unit",
    exitCode: 1,
    output,
    message: `blocked: ${output.slice(0, 20)}`,
  });
}

const command = (files: string[]) => unitTestCommand(files);

Deno.test("denoTestFailureKeys: names failed tests and steps, ignoring line and colour", () => {
  assertEquals(
    [...denoTestFailureKeys(OBSERVED)].sort(),
    ["boom one => ./a_test.ts", "nested ... inner => ./a_test.ts"],
  );
  assertEquals(
    [...denoTestFailureKeys("\x1b[31mboom one => ./a_test.ts:9:6\x1b[0m\n")],
    ["boom one => ./a_test.ts"],
  );
  assertEquals(denoTestFailureKeys("error: boom\n").size, 0);
});

Deno.test("isDenoFetchFailure: observed fetch errors are outages, a 404 and a named failure are not", () => {
  for (
    const line of [
      "error: JSR package manifest for '@std/path' failed to load. Import 'http://127.0.0.1:9/@std/path/meta.json' failed.",
      "error: Import 'https://127.0.0.1:9/x.ts' failed.",
      'error: Failed loading http://127.0.0.1:9/left-pad for package "left-pad"',
      "    0: error sending request for url (https://x/y): client error (Connect)",
      "error: Failed caching npm package 'x@1'",
      "error: unexpected 503 Service Unavailable",
    ]
  ) {
    assert(isDenoFetchFailure(`Download x\n${line}\n`), line);
  }
  assertEquals(
    isDenoFetchFailure("error: JSR package not found: @std/nonexistent-zzz\n"),
    false,
  );
  assertEquals(
    isDenoFetchFailure(
      "error sending request for url (https://x)\n" + OBSERVED,
    ),
    false,
    "a named failed test is a test verdict",
  );
  // A long run that no pattern matches stays linear and unmatched.
  assertEquals(isDenoFetchFailure("e".repeat(200_000) + "\n"), false);
});

Deno.test("judgeDenoTestFailure: an outage and a missing deno are infrastructure", async () => {
  const outage = await judgeDenoTestFailure(
    failure(
      "error: JSR package manifest for '@std/path' failed to load. Import 'x' failed.\n",
    ),
    null,
    command,
  );
  assertEquals(outage.kind, "infrastructure");
  assertStringIncludes(
    (outage as { message: string }).message,
    "JSR package manifest",
  );
  const missing = await judgeDenoTestFailure(
    failure("deno: command not found", "not-started"),
    null,
    command,
  );
  assertEquals(missing.kind, "infrastructure");
  // A timeout is a verdict: a hung test is the branch's to fix.
  const timeout = await judgeDenoTestFailure(
    failure("", "timeout"),
    null,
    command,
  );
  assertEquals(timeout.kind, "verdict");
});

const baseline = (
  output: string | null,
  ranFiles = ["./a_test.ts"],
): DenoTestBaseline => ({
  runAtBase: () =>
    Promise.resolve({
      ranFiles,
      error: output === null ? null : failure(output),
    }),
});

Deno.test("judgeDenoTestFailure: base-only needs every failed test red at the base", async () => {
  const same = await judgeDenoTestFailure(
    failure(OBSERVED),
    baseline(OBSERVED),
    command,
  );
  assertEquals(same.kind, "base-only");

  // The base passes: the branch broke it.
  assertEquals(
    (await judgeDenoTestFailure(failure(OBSERVED), baseline(null), command))
      .kind,
    "verdict",
  );
  // The base fails only one of the two tests.
  assertEquals(
    (await judgeDenoTestFailure(
      failure(OBSERVED),
      baseline("boom one => ./a_test.ts:1:6\n"),
      command,
    )).kind,
    "verdict",
  );
  // The file does not exist at the base.
  assertEquals(
    (await judgeDenoTestFailure(
      failure(OBSERVED),
      baseline(OBSERVED, []),
      command,
    )).kind,
    "verdict",
  );
  // No baseline, an unavailable baseline, and output naming no test.
  assertEquals(
    (await judgeDenoTestFailure(failure(OBSERVED), null, command)).kind,
    "verdict",
  );
  assertEquals(
    (await judgeDenoTestFailure(
      failure(OBSERVED),
      { runAtBase: () => Promise.resolve(null) },
      command,
    )).kind,
    "verdict",
  );
  assertEquals(
    (await judgeDenoTestFailure(failure("boom"), baseline("boom"), command))
      .kind,
    "verdict",
  );
  // A test path that is not a plain relative .ts path is never re-run, even
  // when the base would report it ran and failed the same way. Control: the
  // same shape with a plain path is base-only, so only the path decides.
  assertEquals(
    (await judgeDenoTestFailure(
      failure("x => ./ok_test.ts:1:1\n"),
      baseline("x => ./ok_test.ts:1:1\n", ["./ok_test.ts"]),
      command,
    )).kind,
    "base-only",
  );
  assertEquals(
    (await judgeDenoTestFailure(
      failure("x => ./../evil_test.ts:1:1\n"),
      baseline("x => ./../evil_test.ts:1:1\n", ["./../evil_test.ts"]),
      command,
    )).kind,
    "verdict",
  );
});

Deno.test("unitTestCommand: quotes each path and refuses one it cannot quote", () => {
  assertEquals(
    unitTestCommand(["./tests/a_test.ts", "tests/b_test.ts"]),
    "deno task test:unit 'tests/a_test.ts' 'tests/b_test.ts'",
  );
  assertEquals(unitTestCommand([`tests/a'"_test.ts`]), null);
});

Deno.test("judgeDenoTestFailure: a timeout is never an outage or a base-only failure", async () => {
  // A timeout whose output carries a fetch error is still the branch's to fix.
  const fetchOnTimeout = await judgeDenoTestFailure(
    failure(
      "error: JSR package manifest for '@std/path' failed to load. Import 'x' failed.\n",
      "timeout",
    ),
    null,
    command,
  );
  assertEquals(fetchOnTimeout.kind, "verdict");
  // A timeout that names tests red at the base is not waved through: control,
  // the same output as a plain failure is base-only.
  const redAtBase: DenoTestBaseline = {
    runAtBase: () =>
      Promise.resolve({
        ranFiles: ["./a_test.ts"],
        error: failure(OBSERVED),
      }),
  };
  assertEquals(
    (await judgeDenoTestFailure(failure(OBSERVED), redAtBase, command)).kind,
    "base-only",
  );
  assertEquals(
    (await judgeDenoTestFailure(
      failure(OBSERVED, "timeout"),
      redAtBase,
      command,
    )).kind,
    "verdict",
  );
});

// Output shape observed from `deno test` 2.9: a named failure beside a module
// that failed outside any test (a missing named export).
const WITH_UNCAUGHT = `${OBSERVED.split("\nFAILED |")[0]}
./b_test.ts (uncaught error)
error: SyntaxError: The requested module './a_test.ts' does not provide an export named 'nothing'
This error was not caught from a test and caused the test runner to fail on the referenced module.

 FAILURES 

boom one => ./a_test.ts:1:6
./b_test.ts (uncaught error)

FAILED | 1 passed | 3 failed (1 step) (4ms)
`;

const redAtBase: DenoTestBaseline = {
  runAtBase: () =>
    Promise.resolve({
      ranFiles: ["./a_test.ts", "./b_test.ts"],
      error: failure(OBSERVED),
    }),
};

Deno.test("hasUncaughtError: both uncaught-error forms count, a named failure and a long run do not", () => {
  assert(hasUncaughtError(WITH_UNCAUGHT));
  assert(hasUncaughtError("Uncaught error from ./c_test.ts FAILED\n"));
  assert(hasUncaughtError("\x1b[31m./tests/x_test.ts (uncaught error)\x1b[0m"));
  assertEquals(hasUncaughtError(OBSERVED), false);
  // A long run of the shared character, then a character the pattern rejects.
  assertEquals(hasUncaughtError("./" + "a".repeat(200_000) + " x\n"), false);
  assertEquals(
    hasUncaughtError("Uncaught error from " + "a ".repeat(100_000) + "\n"),
    false,
  );
});

Deno.test("judgeDenoTestFailure: a module that failed outside a test blocks even when every named failure is red at the base", async () => {
  // Control: the named failures alone are base-only.
  assertEquals(
    (await judgeDenoTestFailure(failure(OBSERVED), redAtBase, command)).kind,
    "base-only",
  );
  // The same named failures plus a new uncaught-error file are not.
  const mixed = await judgeDenoTestFailure(
    failure(WITH_UNCAUGHT),
    redAtBase,
    command,
  );
  assertEquals(mixed.kind, "verdict");
});

const PARALLEL_FAILED = `=== deno test: parallel pass — the parallel-safe files
boom one => ./a_test.ts:1:6
nested ... inner => ./a_test.ts:3:44
=== parallel pass: FAILED in 3.2s
`;

Deno.test("serialPassSkipped: only a failed parallel pass with no serial result skipped it", () => {
  assert(serialPassSkipped(PARALLEL_FAILED));
  assertEquals(
    serialPassSkipped(
      PARALLEL_FAILED +
        "=== deno test: serial pass — x\n=== serial pass: FAILED in 1s\n",
    ),
    false,
  );
  assertEquals(
    serialPassSkipped(
      "=== parallel pass: PASSED in 3s\n=== serial pass: FAILED in 1s\n",
    ),
    false,
  );
  // A runner that prints no pass lines is not ours to judge.
  assertEquals(serialPassSkipped(OBSERVED), false);
});

Deno.test("judgeDenoTestCheck: a base-only parallel failure still runs the serial pass the runner skipped", async () => {
  const parallelOutput = OBSERVED + PARALLEL_FAILED;
  const check = (
    serial: (command: string) => ReturnType<typeof serialOutcome>,
    output = parallelOutput,
  ) =>
    judgeDenoTestCheck({
      error: failure(output),
      command: "deno task test:unit",
      baseline: redAtBase,
      baseCommand: command,
      changedFiles: [],
      run: (cmd) => Promise.resolve(serial(cmd)),
    });
  const serialOutcome = (output: string | null) =>
    output === null
      ? { ok: true as const, value: undefined }
      : { ok: false as const, error: failure(output) };
  // Answers the serial command; any other command fails a test the base does
  // not, so running the wrong one changes the outcome.
  const onlySerial = (output: string | null) => (cmd: string) =>
    cmd.endsWith(" --serial-only")
      ? serialOutcome(output)
      : serialOutcome("wrong command => ./w_test.ts:1:1\n");

  // The serial pass passes: the base-only warning stands.
  assertEquals((await check(onlySerial(null))).kind, "base-only");
  // The serial pass fails a test the base does not: the push is blocked.
  const broken = await check(
    onlySerial(
      "serial one => ./c_test.ts:2:6\n=== serial pass: FAILED in 1s\n",
    ),
  );
  assertEquals(broken.kind, "verdict");
  assertStringIncludes((broken as { message: string }).message, "serial one");
  // The serial pass fails only on a test red at the base: both are warned.
  const both = await check(
    onlySerial("boom one => ./a_test.ts:1:6\n=== serial pass: FAILED in 1s\n"),
  );
  assertEquals(both.kind, "base-only");
  assertStringIncludes(
    (both as { warning: string }).warning,
    "boom one => ./a_test.ts",
  );
  // The serial pass cannot start: not a pass.
  const lost = await judgeDenoTestCheck({
    error: failure(parallelOutput),
    command: "deno task test:unit",
    baseline: redAtBase,
    baseCommand: command,
    changedFiles: [],
    run: () =>
      Promise.resolve({
        ok: false as const,
        error: failure("deno: command not found", "not-started"),
      }),
  });
  assertEquals(lost.kind, "infrastructure");
  // A run that did reach its serial pass is not run again.
  const reached = await judgeDenoTestCheck({
    error: failure(
      OBSERVED + PARALLEL_FAILED +
        "=== deno test: serial pass — x\n=== serial pass: FAILED in 1s\n",
    ),
    command: "deno task test:unit",
    baseline: redAtBase,
    baseCommand: command,
    changedFiles: [],
    // Running the serial pass again would fail a test the base does not.
    run: () => Promise.resolve(serialOutcome("rerun => ./w_test.ts:1:1\n")),
  });
  assertEquals(reached.kind, "base-only");
  // A verdict on the first run is returned without running anything else.
  const fresh = await judgeDenoTestCheck({
    error: failure("new one => ./z_test.ts:1:1\n" + PARALLEL_FAILED),
    command: "deno task test:unit",
    baseline: redAtBase,
    baseCommand: command,
    changedFiles: [],
    run: () => Promise.resolve(serialOutcome(null)),
  });
  assertEquals(fresh.kind, "verdict");
});

// ---- worktreeBaseline against a real git repository -------------------------

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: { ...NO_HOST_GIT_CONFIG },
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

/**
 * A repository whose fork commit holds `a_test.ts` at the top and under
 * `worker/deno`, each beside a marker file (`fork`, and `fork-nested` under
 * `worker/deno`), and whose head commit changes the markers to `head` and
 * `head-nested` and adds `gone_test.ts` in both places.
 */
async function makeForkRepo(): Promise<{ repo: string; fork: string }> {
  const repo = await Deno.makeTempDir({ prefix: "vibe_baseline_repo_" });
  await sh(repo, "init", "-q", "-b", "main");
  await sh(repo, "config", "user.email", "t@example.com");
  await sh(repo, "config", "user.name", "t");
  await sh(repo, "config", "commit.gpgsign", "false");
  await Deno.mkdir(`${repo}/worker/deno`, { recursive: true });
  for (const dir of [repo, `${repo}/worker/deno`]) {
    await Deno.writeTextFile(`${dir}/a_test.ts`, "export {};\n");
    await Deno.writeTextFile(
      `${dir}/marker.txt`,
      dir === repo ? "fork\n" : "fork-nested\n",
    );
  }
  await sh(repo, "add", "-A");
  await sh(repo, "commit", "-qm", "fork");
  const fork = await sh(repo, "rev-parse", "HEAD");
  for (const dir of [repo, `${repo}/worker/deno`]) {
    await Deno.writeTextFile(
      `${dir}/marker.txt`,
      dir === repo ? "head\n" : "head-nested\n",
    );
    await Deno.writeTextFile(`${dir}/gone_test.ts`, "export {};\n");
  }
  await sh(repo, "add", "-A");
  await sh(repo, "commit", "-qm", "head");
  return { repo, fork };
}

/**
 * A runner that answers by the marker file in the checkout it was asked to run
 * in: `codeFor(marker)` is its exit code. `cwds` collects the checkouts, only
 * to look for leftovers afterwards.
 */
function markerRunner(
  codeFor: (marker: string) => number,
  cwds: string[] = [],
): PreFlightRunner {
  return async (_command, options) => {
    cwds.push(options.cwd ?? "");
    const marker = (await Deno.readTextFile(`${options.cwd}/marker.txt`))
      .trim();
    return {
      started: true,
      code: codeFor(marker),
      stdout: `boom one => ./a_test.ts:1:6\nmarker=${marker}\n`,
      stderr: "",
    };
  };
}

async function onlyMainWorktree(repo: string): Promise<boolean> {
  return (await sh(repo, "worktree", "list")).split("\n").length === 1;
}

/** Checkouts still under the repository's baseline worktree directory. */
async function leftoverCheckouts(repo: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (
      const entry of Deno.readDir(`${repo}/.git/${BASELINE_WORKTREE_DIR}`)
    ) names.push(entry.name);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return names;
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

Deno.test("worktreeBaseline: a nested root runs only the files present at the fork, in a checkout of the fork", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: "worker/deno",
      forkSha: fork,
      git: defaultPrePushGit,
      // Red only in the nested root's checkout of the fork.
      runner: markerRunner((marker) => marker === "fork-nested" ? 1 : 0),
    }).runAtBase(command, ["./a_test.ts", "./gone_test.ts"]);

    assert(result !== null && "ranFiles" in result, "the base ran");
    assertEquals(result?.ranFiles, ["./a_test.ts"]);
    assertEquals(result?.error?.reason, "non-zero-exit");
    // The marker shows the base command ran at the fork, in the nested root.
    assertStringIncludes(result?.error?.output ?? "", "marker=fork-nested");
    assert(await onlyMainWorktree(repo), "the throwaway worktree is removed");
    assertEquals(await leftoverCheckouts(repo), []);
    // The head checkout is untouched.
    assertEquals(
      (await Deno.readTextFile(`${repo}/worker/deno/marker.txt`)).trim(),
      "head-nested",
    );
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: the top-level root runs in the tree itself; a passing base has no error", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    // Passes only in the top-level checkout of the fork.
    const result = await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: fork,
      git: defaultPrePushGit,
      runner: markerRunner((marker) => marker === "fork" ? 0 : 1),
    }).runAtBase(command, ["./a_test.ts"]);

    assertEquals(result, { ranFiles: ["./a_test.ts"], error: null });
    assert(await onlyMainWorktree(repo));
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a fork that holds none of the files runs nothing", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    // Any run would be red, so a run would show as an error.
    const result = await worktreeBaseline({
      cwd: repo,
      root: "worker/deno",
      forkSha: fork,
      git: defaultPrePushGit,
      runner: markerRunner(() => 1),
    }).runAtBase(command, ["./gone_test.ts"]);

    assertEquals(result, { ranFiles: [], error: null });
    assert(await onlyMainWorktree(repo));
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a fork that cannot be checked out is unavailable and leaves nothing behind", async () => {
  const { repo } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: "0".repeat(40),
      git: defaultPrePushGit,
      runner: markerRunner(() => 1),
    }).runAtBase(command, ["./a_test.ts"]);

    assertEquals(result, null);
    assert(await onlyMainWorktree(repo));
    assertEquals(await leftoverCheckouts(repo), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a git lookup that fails is unavailable, but the worktree is still removed", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: fork,
      // The real git, except that listing the fork's files fails.
      git: (args, cwd) =>
        args[0] === "ls-tree"
          ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal" })
          : defaultPrePushGit(args, cwd),
      runner: markerRunner(() => 1),
    }).runAtBase(command, ["./a_test.ts"]);

    assertEquals(result, null);
    assert(await onlyMainWorktree(repo));
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a command that cannot be built is unavailable and runs nothing", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: fork,
      git: defaultPrePushGit,
      runner: markerRunner(() => 1),
    }).runAtBase(() => null, ["./a_test.ts"]);

    assertEquals(result, null);
    assert(await onlyMainWorktree(repo));
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: the checkout the run used is removed after the run", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const cwds: string[] = [];
    await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: fork,
      git: defaultPrePushGit,
      runner: markerRunner(() => 1, cwds),
    }).runAtBase(command, ["./a_test.ts"]);

    // The checkout the run used is gone, and git no longer lists it.
    assertEquals(cwds.length > 0, true, "the run reached a checkout");
    assertEquals(await exists(cwds[0]!), false);
    assert(await onlyMainWorktree(repo));
    assertEquals(await leftoverCheckouts(repo), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

/** The fetch failure a unit run gives in a checkout whose module cache is cold. */
const COLD_CACHE =
  "error: Import 'https://jsr.io/@std/assert/meta.json' failed.\n    0: error sending request for url (https://jsr.io/@std/assert/meta.json)\n";

/**
 * A stateful stand-in for CI's warm-up tasks (Issue #5897), keyed by checkout.
 * `deno task warm` fills a checkout's cache; `deno task warm2` completes it,
 * and fails in a checkout `warm` has not filled; `deno task test:unit …` fails
 * with {@link COLD_CACHE} until both have run there. `failWarm` makes
 * `deno task warm` fail with that stderr instead. Every call gets no env, as
 * CI's step env is not copied.
 */
function cacheFake(failWarm?: string) {
  const filled = new Map<string, Set<string>>();
  const stage = (cwd: string) => filled.get(cwd) ?? new Set<string>();
  const envs: Array<Record<string, string> | undefined> = [];
  const runner: PreFlightRunner = (command, options) => {
    const cwd = options.cwd ?? "";
    envs.push(options.env);
    const done = stage(cwd);
    const answer = (code: number, stderr = "") =>
      Promise.resolve({ started: true, code, stdout: "", stderr });
    if (command === "deno task warm") {
      if (failWarm !== undefined) return answer(1, failWarm);
      filled.set(cwd, done.add("warm"));
      return answer(0);
    }
    if (command === "deno task warm2") {
      if (!done.has("warm")) return answer(1, "error: warm2 needs warm first");
      filled.set(cwd, done.add("warm2"));
      return answer(0);
    }
    if (command.startsWith("deno task test:unit")) {
      return done.has("warm") && done.has("warm2")
        ? answer(0)
        : answer(1, COLD_CACHE);
    }
    return answer(0);
  };
  const unitRun = (cwd: string) =>
    runPreFlightGate([command(["./a_test.ts"])!], { cwd, runner });
  return { runner, envs, unitRun };
}

Deno.test("runUnitTestWarmups: the tasks run in order in the given checkout and leave its unit run passing; without them it fails cold", async () => {
  const warm = cacheFake();
  assertEquals(
    await runUnitTestWarmups(["warm", "warm2"], {
      cwd: "/some/checkout",
      runner: warm.runner,
    }),
    null,
  );
  assert((await warm.unitRun("/some/checkout")).ok, "warm checkout passes");
  // Another checkout was not warmed, so its unit run fails cold.
  const other = await warm.unitRun("/other/checkout");
  assert(!other.ok);
  assertStringIncludes(other.error.output, "meta.json");
  // CI's step env is never passed.
  assertEquals(warm.envs.every((env) => env === undefined), true);

  // Cold control: no warm-ups, so the same unit run fails.
  const cold = cacheFake();
  assertEquals(
    await runUnitTestWarmups([], {
      cwd: "/some/checkout",
      runner: cold.runner,
    }),
    null,
  );
  assert(!(await cold.unitRun("/some/checkout")).ok, "a cold run fails");

  // Order matters: warm2 before warm fails, so the list is run as given.
  const reversed = cacheFake();
  assertStringIncludes(
    (await runUnitTestWarmups(["warm2", "warm"], {
      cwd: "/some/checkout",
      runner: reversed.runner,
    })) ?? "",
    "deno task warm2, the warm-up step CI runs before the unit tests, failed",
  );
});

Deno.test("runUnitTestWarmups: a failing task names it, quotes its cause line, and stops the list", async () => {
  const fake = cacheFake("error: boom\nmore detail");
  const result = await runUnitTestWarmups(["warm", "warm2"], {
    cwd: "/some/checkout",
    runner: fake.runner,
  });

  assertStringIncludes(
    result ?? "",
    "deno task warm, the warm-up step CI runs before the unit tests, failed",
  );
  assertStringIncludes(result ?? "", "error: boom");
  assertStringIncludes(result ?? "", "this is not a pass");
  // The checkout stays cold: nothing after the failure prepared it.
  assert(!(await fake.unitRun("/some/checkout")).ok);
});

Deno.test("runUnitTestWarmups: a task that cannot be started is infrastructure with its cause", async () => {
  const result = await runUnitTestWarmups(["warm"], {
    cwd: "/some/checkout",
    runner: () =>
      Promise.resolve({
        started: false,
        code: -1,
        stdout: "",
        stderr: "No such file or directory (os error 2)",
      }),
  });

  assertStringIncludes(
    result ?? "",
    "deno task warm, the warm-up step CI runs before the unit tests, failed",
  );
  assertStringIncludes(
    result ?? "",
    "No such file or directory (os error 2)",
  );
});

Deno.test("runUnitTestWarmups: an invalid task name runs nothing and is not a pass", async () => {
  const fake = cacheFake();
  const result = await runUnitTestWarmups(["warm; rm"], {
    cwd: "/some/checkout",
    runner: fake.runner,
  });

  assertStringIncludes(result ?? "", "warm; rm");
  assertStringIncludes(result ?? "", "cannot be run");
  assertStringIncludes(result ?? "", "this is not a pass");
  assertEquals(fake.envs, []);
});

Deno.test("worktreeBaseline: warm-ups prepare the fork checkout's root, so its re-run passes there; without them it fails cold (Issue #5897)", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const run = (warmups: string[]) => {
      const fake = cacheFake();
      return worktreeBaseline({
        cwd: repo,
        root: "worker/deno",
        forkSha: fork,
        git: defaultPrePushGit,
        warmups,
        runner: fake.runner,
      }).runAtBase(command, ["./a_test.ts"]);
    };

    assertEquals(await run(["warm", "warm2"]), {
      ranFiles: ["./a_test.ts"],
      error: null,
    });
    // Cold control: the same re-run without the warm-ups fails at the fork.
    const cold = await run([]);
    assert(cold !== null && "ranFiles" in cold, "the base ran");
    assertStringIncludes(cold.error?.output ?? "", "meta.json");
    assert(await onlyMainWorktree(repo));
    assertEquals(await leftoverCheckouts(repo), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a failing warm-up at the fork is infrastructure and leaves nothing behind", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: ".",
      forkSha: fork,
      git: defaultPrePushGit,
      warmups: ["warm"],
      runner: cacheFake("error: boom").runner,
    }).runAtBase(command, ["./a_test.ts"]);

    assert(
      result !== null && "infrastructure" in result,
      "a failing warm-up is an infrastructure outcome",
    );
    assert(
      result.infrastructure.startsWith(`at the fork ${fork.slice(0, 12)}: `),
      result.infrastructure,
    );
    assertStringIncludes(result.infrastructure, "error: boom");
    assert(await onlyMainWorktree(repo));
    assertEquals(await leftoverCheckouts(repo), []);
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("worktreeBaseline: a fork that holds none of the files runs nothing, so a failing warm-up cannot fail it (Issue #5897)", async () => {
  const { repo, fork } = await makeForkRepo();
  try {
    const result = await worktreeBaseline({
      cwd: repo,
      root: "worker/deno",
      forkSha: fork,
      git: defaultPrePushGit,
      warmups: ["warm"],
      runner: cacheFake("error: boom").runner,
    }).runAtBase(command, ["./gone_test.ts"]);

    assertEquals(result, { ranFiles: [], error: null });
    assert(await onlyMainWorktree(repo));
  } finally {
    await Deno.remove(repo, { recursive: true });
  }
});

Deno.test("judgeDenoTestFailure: a baseline that reports infrastructure yields infrastructure, not a verdict (Issue #5897)", async () => {
  const baseline: DenoTestBaseline = {
    runAtBase: () => Promise.resolve({ infrastructure: "X" }),
  };
  assertEquals(
    await judgeDenoTestFailure(failure(OBSERVED), baseline, command),
    { kind: "infrastructure", message: "X" },
  );
});

// The budget lines the runner prints after a failed pass (Issue #4930).
const BUDGET_FAIL_LINE =
  "FAIL: every test in ./tests/slow_test.ts (2, 3.00s) is over the 1.00s unit-test budget — find what the mocks miss";

/** Judge a failed parallel run whose serial rerun (if any) is `serial`. */
function judgeWithSerial(
  output: string,
  serial: string | null = null,
  changedFiles: readonly string[] = ["tests/slow_test.ts"],
) {
  const calls: string[] = [];
  const outcome = judgeDenoTestCheck({
    error: failure(output),
    command: "deno task test:unit",
    baseline: redAtBase,
    baseCommand: command,
    changedFiles,
    run: (cmd) => {
      calls.push(cmd);
      return Promise.resolve(
        serial === null
          ? { ok: true as const, value: undefined }
          : { ok: false as const, error: failure(serial) },
      );
    },
  });
  return { outcome, calls };
}

Deno.test("judgeDenoTestCheck: a FAIL time budget line in the output blocks a base-only downgrade (Issue #4930)", async () => {
  // Control: the same failed parallel pass without the budget line is base-only.
  assertEquals(
    (await judgeWithSerial(OBSERVED + PARALLEL_FAILED).outcome).kind,
    "base-only",
  );
  // The budget failed over the failed pass: a verdict, and the serial rerun is
  // not run at all.
  const blocked = judgeWithSerial(
    OBSERVED + PARALLEL_FAILED + BUDGET_FAIL_LINE + "\n",
  );
  const verdict = await blocked.outcome;
  assertEquals(verdict.kind, "verdict");
  assertStringIncludes(
    (verdict as { message: string }).message,
    BUDGET_FAIL_LINE,
  );
  assertEquals(blocked.calls, []);
});

Deno.test("judgeDenoTestCheck: a TIME BUDGET NOT CHECKED line blocks a base-only downgrade (Issue #4930)", async () => {
  const unchecked = judgeWithSerial(
    OBSERVED + PARALLEL_FAILED +
      "TIME BUDGET NOT CHECKED: the unit pass wrote no JUnit report at /tmp/x.xml\n",
  );
  assertEquals((await unchecked.outcome).kind, "verdict");
  assertEquals(unchecked.calls, []);
});

Deno.test("judgeDenoTestCheck: a FAIL budget line in the serial rerun blocks its base-only downgrade (Issue #4930)", async () => {
  const rerun = judgeWithSerial(
    OBSERVED + PARALLEL_FAILED,
    "boom one => ./a_test.ts:1:6\n=== serial pass: FAILED in 1s\n" +
      BUDGET_FAIL_LINE + "\n",
  );
  const verdict = await rerun.outcome;
  assertEquals(verdict.kind, "verdict");
  assertStringIncludes(
    (verdict as { message: string }).message,
    BUDGET_FAIL_LINE,
  );
  // The serial rerun did run: its output is what blocks.
  assertEquals(rerun.calls, ["deno task test:unit --serial-only"]);
});

Deno.test("judgeDenoTestCheck: a NOT ENFORCED line (git guard shim) does not block a base-only downgrade (Issue #4930)", async () => {
  const waived = await judgeWithSerial(
    OBSERVED + PARALLEL_FAILED +
      "NOT ENFORCED: every test in tests/slow_test.ts (2, 3.00s) is over the 1.00s unit-test budget — the git guard shim is on PATH\n",
  ).outcome;
  assertEquals(waived.kind, "base-only");
});

Deno.test("judgeDenoTestCheck: a budget phrase mid-line does not block a base-only downgrade (Issue #4930)", async () => {
  const midLine = await judgeWithSerial(
    OBSERVED + PARALLEL_FAILED +
      "console.log: x " + BUDGET_FAIL_LINE + "\n",
  ).outcome;
  assertEquals(midLine.kind, "base-only");
});

Deno.test("denoTestFailureSummary: names each failed test once, with line and column (Issue #5113)", () => {
  const output = [
    "running 12 tests from ./tests/a_test.ts",
    "adds ... FAILED (1ms)",
    " ERRORS ",
    "",
    "adds => ./tests/a_test.ts:3:6",
    "error: AssertionError: Values are not equal",
    "    at assertEquals (https://jsr.io/@std/assert/assert_equals.ts:1:1)",
    "",
    " FAILURES ",
    "",
    "adds => ./tests/a_test.ts:3:6",
    "subtracts => ./tests/b_test.ts:9:6",
    "./tests/b_test.ts (uncaught error)",
    "",
    "FAILED | 10 passed | 2 failed (1s)",
    "",
    "error: Test failed",
  ].join("\n");
  assertEquals(
    denoTestFailureSummary(output),
    "Failed tests (3):\n" +
      "- adds => ./tests/a_test.ts:3:6\n" +
      "- subtracts => ./tests/b_test.ts:9:6\n" +
      "- ./tests/b_test.ts (uncaught error)",
  );
});

Deno.test("denoTestFailureSummary: passing output names nothing (Issue #5113)", () => {
  assertEquals(denoTestFailureSummary("ok | 3 passed | 0 failed (1s)"), null);
});

Deno.test("denoTestFailureSummary: caps at 20 entries and counts the rest (Issue #5113)", () => {
  const output = Array.from(
    { length: 25 },
    (_, i) => `t${i} => ./tests/f${i}_test.ts:1:1`,
  ).join("\n");
  const lines = denoTestFailureSummary(output)!.split("\n");
  assertEquals(lines[0], "Failed tests (25):");
  assertEquals(lines.length, 22);
  assertEquals(lines[20], "- t19 => ./tests/f19_test.ts:1:1");
  assertEquals(lines[21], "- … and 5 more");
});

/** A budget failure line for `file`, as the runner's own producer prints it. */
function budgetLine(file: string): string {
  return unitTestTimeBudget([{ file, name: "slow", ms: 1500 }], {
    integrationFiles: [],
    keepFiles: new Map(),
  }).failures[0]!;
}

/** The runner's output shape when every test passed. */
const GREEN = "ok | 5 passed | 0 failed (1s)\n" +
  "=== parallel pass: PASSED in 1s\n" +
  "ok | 1 passed | 0 failed (1s)\n" +
  "=== serial pass: PASSED in 1s\n";

const SLOW_LINE = budgetLine("tests/slow_test.ts");

/** Judge a run that needs no serial rerun. */
async function judgeOutput(
  output: string,
  changedFiles: readonly string[],
  reason: PreFlightGateError["reason"] = "non-zero-exit",
) {
  return await judgeDenoTestCheck({
    error: failure(output, reason),
    command: "deno task test:unit",
    baseline: redAtBase,
    baseCommand: command,
    changedFiles,
    run: () => Promise.reject(new Error("no serial rerun is expected")),
  });
}

Deno.test("judgeDenoTestCheck: a budget failure only for a file the push does not change is budget-only (Issue #6234)", async () => {
  const outcome = await judgeOutput(GREEN + SLOW_LINE + "\n", ["lib/foo.ts"]);
  assertEquals(outcome.kind, "budget-only");
  assertStringIncludes((outcome as { warning: string }).warning, SLOW_LINE);
});

Deno.test("judgeDenoTestCheck: a budget failure for a file the push changes blocks (Issue #6234)", async () => {
  const outcome = await judgeOutput(GREEN + SLOW_LINE + "\n", [
    "./tests/slow_test.ts",
  ]);
  assertEquals(outcome.kind, "verdict");
  assertEquals(
    (outcome as { message: string }).message,
    failure(GREEN + SLOW_LINE + "\n").message,
  );
});

Deno.test("judgeDenoTestCheck: one changed file among two slow files blocks (Issue #6234)", async () => {
  const outcome = await judgeOutput(
    GREEN + SLOW_LINE + "\n" + budgetLine("tests/other_test.ts") + "\n",
    ["tests/other_test.ts"],
  );
  assertEquals(outcome.kind, "verdict");
});

Deno.test("judgeDenoTestCheck: a passing test printing an outage phrase does not make a budget-only run an outage (Issue #6234)", async () => {
  const output = GREEN + "503 Service Unavailable\n" + SLOW_LINE + "\n";
  assertEquals((await judgeOutput(output, [])).kind, "budget-only");
  assertEquals(
    (await judgeOutput(output, ["tests/slow_test.ts"])).kind,
    "verdict",
  );
});

Deno.test("judgeDenoTestCheck: a test not red at the fork blocks beside an unchanged slow file (Issue #6234)", async () => {
  const output = OBSERVED + "=== parallel pass: PASSED in 1s\n" +
    "=== serial pass: FAILED in 1s\n" + SLOW_LINE + "\n";
  // Control: every failing test is red at the fork.
  const atBase = await judgeOutput(output, []);
  assertEquals(atBase.kind, "base-only");
  const warning = (atBase as { warning: string }).warning;
  assertStringIncludes(warning, "boom one => ./a_test.ts");
  assertStringIncludes(warning, SLOW_LINE);
  const fresh = await judgeOutput(
    "fresh one => ./a_test.ts:9:6\n" + output,
    [],
  );
  assertEquals(fresh.kind, "verdict");
});

Deno.test("judgeDenoTestCheck: a green serial rerun with a slow file keeps both warnings, or blocks when the push changes the file (Issue #6234)", async () => {
  const serial = "ok | 1 passed | 0 failed (1s)\n" +
    "=== serial pass: PASSED in 1s\n" + SLOW_LINE + "\n";
  const unchanged = await judgeWithSerial(
    OBSERVED + PARALLEL_FAILED,
    serial,
    [],
  ).outcome;
  assertEquals(unchanged.kind, "base-only");
  const warning = (unchanged as { warning: string }).warning;
  assertStringIncludes(warning, "boom one => ./a_test.ts");
  assertStringIncludes(warning, SLOW_LINE);
  const changed = await judgeWithSerial(OBSERVED + PARALLEL_FAILED, serial)
    .outcome;
  assertEquals(changed.kind, "verdict");
});

Deno.test("judgeDenoTestCheck: anything but a clean budget-only run beside an unchanged slow file blocks (Issue #6234)", async () => {
  const cases: [string, string, PreFlightGateError["reason"]?][] = [
    [
      "a failed pass naming no test",
      "=== parallel pass: FAILED in 1s\n=== serial pass: PASSED in 1s\n" +
      SLOW_LINE,
    ],
    [
      "an uncaught error",
      GREEN + "./b_test.ts (uncaught error)\n" + SLOW_LINE,
    ],
    [
      "an unchecked budget",
      GREEN + "TIME BUDGET NOT CHECKED: no report\n" + SLOW_LINE,
    ],
    ["a timeout", GREEN + SLOW_LINE, "timeout"],
    [
      "an unreadable failure line",
      GREEN + "FAIL: every test in tests/slow_test.ts is slow\n" + SLOW_LINE,
    ],
    ["no pass result lines", "ok | 5 passed | 0 failed (1s)\n" + SLOW_LINE],
    ["no failure line", GREEN],
  ];
  for (const [name, output, reason] of cases) {
    const outcome = await judgeOutput(output + "\n", [], reason);
    assertEquals(outcome.kind, "verdict", name);
  }
});

Deno.test("baseline path allowlist accepts non-unit names and rejects a long invalid path", async () => {
  const prefix = "./" + "segment/".repeat(150);
  for (
    const [suffix, expected] of [["Contract.ts", "base-only"], [
      "Contract!.ts",
      "verdict",
    ]] as const
  ) {
    const file = prefix + suffix;
    const output = `contract => ${file}:1:1\n`;
    const outcome = await judgeDenoTestFailure(
      failure(output),
      baseline(output, [file]),
      command,
    );
    assertEquals(outcome.kind, expected);
  }
});

// Output observed from `deno test` 2.9 for failures in four test module
// extensions (Issue #6357).
const MIXED_EXTENSIONS = ` FAILURES 

a => ./a_test.ts:1:6
b => ./b_test.tsx:1:6
c => ./c_test.mts:1:6
d => ./d_test.js:1:6

FAILED | 0 passed | 4 failed (181ms)
`;

Deno.test("denoTestFailureKeys: names failures in every test module extension (Issue #6357)", () => {
  assertEquals([...denoTestFailureKeys(MIXED_EXTENSIONS)].sort(), [
    "a => ./a_test.ts",
    "b => ./b_test.tsx",
    "c => ./c_test.mts",
    "d => ./d_test.js",
  ]);
});

Deno.test("judgeDenoTestFailure: a new .tsx failure beside a base-only .ts failure blocks (Issue #6357)", async () => {
  const head = `a => ./a_test.ts:1:6
b => ./b_test.tsx:1:6

FAILED | 0 passed | 2 failed (5ms)
`;
  const atBase = "a => ./a_test.ts:1:6\n\nFAILED | 0 passed | 1 failed (5ms)\n";
  assertEquals(
    (await judgeDenoTestFailure(
      failure(head),
      baseline(atBase, ["./a_test.ts", "./b_test.tsx"]),
      command,
    )).kind,
    "verdict",
  );
  // Control: the .tsx failure red at the base too is base-only.
  assertEquals(
    (await judgeDenoTestFailure(
      failure(head),
      baseline(head, ["./a_test.ts", "./b_test.tsx"]),
      command,
    )).kind,
    "base-only",
  );
});

Deno.test("judgeDenoTestFailure: a summary counting more failures than the output names blocks (Issue #6357)", async () => {
  // One failure line the parser cannot read (a file deno names oddly).
  const head = `a => ./a_test.ts:1:6
b => ./b_test.unknown:1:6

FAILED | 0 passed | 2 failed (5ms)
`;
  assertEquals(
    (await judgeDenoTestFailure(failure(head), baseline(head), command)).kind,
    "verdict",
  );
  // A test whose two steps fail is one failed test with two keys: base-only.
  assertEquals(
    (await judgeDenoTestFailure(
      failure(OBSERVED),
      baseline(OBSERVED),
      command,
    )).kind,
    "base-only",
  );
  // Two failed steps of one base-only test do not stand in for an unread
  // failure: deno counts two tests, the keys name one.
  const stepsAndUnread = `s ... one => ./a_test.ts:2:9
s ... two => ./a_test.ts:3:9
b => ./my b_test.ts:1:6

FAILED | 0 passed | 2 failed (2 steps) (5ms)
`;
  assertEquals(
    (await judgeDenoTestFailure(
      failure(stepsAndUnread),
      baseline(stepsAndUnread),
      command,
    )).kind,
    "verdict",
  );
  const twoSteps = `s ... one => ./a_test.ts:2:9
s ... two => ./a_test.ts:3:9

FAILED | 0 passed | 1 failed (2 steps) (5ms)
`;
  assertEquals(
    (await judgeDenoTestFailure(
      failure(twoSteps),
      baseline(twoSteps),
      command,
    )).kind,
    "base-only",
  );
});
