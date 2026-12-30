/**
 * A Deno unit suite that fails only where the default branch tip fails too is
 * not the resolution's failure (Issue #6358).
 *
 * A monitored repository's unit tests began to need a native library that its
 * CI builds in a setup step the merge gate does not repeat. Every host without
 * the library failed the suite on every resolved tree, so each resolution was
 * refused, three cycles in a row, and the milestone climbed to its roll-back.
 * The gate now runs the failing tests on the default branch tip and accepts
 * the failure only when the tip fails each of them with the same error.
 *
 * Each test builds a real merge commit and really spawns the project's
 * `test:unit` task, so the worktree, the failure list and the `--filter` are
 * real. The default branch side (`HEAD^2`) has no `mine.txt`; the resolved
 * tree has one.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type ResolutionTaskRunner,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import {
  decideSharedUnitSuiteFailure,
  failedTopLevelTests,
  isSingleDenoTestCommand,
} from "../lib/resolution_gate_default_tip.ts";

/** Runs git in a repository as the test identity. */
async function git(dir: string, ...args: string[]): Promise<void> {
  const out = await new Deno.Command("git", {
    args: [
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
}

/** Whether the resolved tree's own file is in the working directory. */
const MINE = `const mine = (() => {
  try {
    Deno.statSync("mine.txt");
    return true;
  } catch {
    return false;
  }
})();
`;

/** How a fixture repository is laid out. */
interface FixtureOptions {
  /** The unit suite, written as `a_test.ts` on both sides after {@link MINE}. */
  testFile: string;
  /** The `test:unit` command; a plain dot-reporter run of the project by default. */
  unitTask?: string;
  /** Further files of the project, the same on both sides. */
  files?: Record<string, string>;
  /** Further manifest tasks. */
  tasks?: Record<string, string>;
  /** The project's directory under the clone; the clone's root by default. */
  subdir?: string;
  /** A pull_request workflow, written to `.github/workflows/ci.yml`. */
  workflow?: string;
}

/** The default unit suite: every test file of the project, one plain run. */
const UNIT_TASK =
  "deno test --no-check --no-prompt --reporter=dot --allow-read --allow-write";

/**
 * A repository on `milestone` whose HEAD merges `main`, with the same project
 * on both sides. Only the resolved tree has `mine.txt`, at the project's root.
 */
async function fixture(root: string, opts: FixtureOptions): Promise<string> {
  const dir = `${root}/clone`;
  const project = opts.subdir ? `${dir}/${opts.subdir}` : dir;
  await Deno.mkdir(project, { recursive: true });
  await git(dir, "init", "-q", "-b", "milestone");
  await Deno.writeTextFile(
    `${project}/deno.json`,
    JSON.stringify({
      tasks: { ...opts.tasks, "test:unit": opts.unitTask ?? UNIT_TASK },
    }),
  );
  await Deno.writeTextFile(`${project}/a_test.ts`, MINE + opts.testFile);
  for (const [name, text] of Object.entries(opts.files ?? {})) {
    await Deno.writeTextFile(`${project}/${name}`, text);
  }
  if (opts.workflow !== undefined) {
    await Deno.mkdir(`${dir}/.github/workflows`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.github/workflows/ci.yml`, opts.workflow);
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  await git(dir, "checkout", "-q", "-b", "main");
  await Deno.writeTextFile(`${dir}/side.txt`, "default\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "default side");
  await git(dir, "checkout", "-q", "milestone");
  await Deno.writeTextFile(`${project}/mine.txt`, "mine\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "mine");
  await git(dir, "merge", "-q", "--no-ff", "--no-edit", "main");
  return dir;
}

/** Really runs each task in its own directory. */
const realRunner: ResolutionTaskRunner = async (task) => {
  const out = await new Deno.Command(Deno.execPath(), {
    args: task.args,
    cwd: task.dir,
    env: { NO_COLOR: "1" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder();
  return {
    code: out.code,
    output: text.decode(out.stdout) + text.decode(out.stderr),
  };
};

/** Verify the fixture's merge; `runner` wraps the real one where given. */
async function gateOver(
  opts: FixtureOptions,
  runner: (dir: string) => ResolutionTaskRunner = () => realRunner,
) {
  const root = await Deno.makeTempDir({ prefix: "vibe_6358_" });
  try {
    const dir = await fixture(root, opts);
    const verdict = await verifyResolvedTree(
      dir,
      runner(dir),
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    // The tip worktree is removed whatever the verdict.
    const left = [...Deno.readDirSync(root)].map((entry) => entry.name);
    return { verdict, left };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** Fails on both sides, as a test whose native library is missing does. */
const NEEDS_LIBRARY = `
Deno.test("steady", () => {});
Deno.test("needs the library", () => {
  Deno.statSync("/nonexistent-6358/libneeded.so");
});
`;

/** Fails only on the resolved tree. */
const BROKEN_BY_MERGE = `
Deno.test("broken by the merge", () => {
  if (mine) throw new Error("the resolution broke this");
});
`;

/** Asserts the resolution was refused as the tree's own failure. */
function assertRefused(verdict: { status: string; cause?: string }): void {
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "tree-check-failed");
}

Deno.test("verifyResolvedTree - a unit test the default branch tip fails the same way is left to CI, not refused (Issue #6358)", async () => {
  const { verdict, left } = await gateOver({ testFile: NEEDS_LIBRARY });
  assertEquals(verdict.status, "passed", verdict.detail);
  assertStringIncludes(verdict.detail, "needs the library => ./a_test.ts");
  assertStringIncludes(verdict.detail, "the default branch tip ");
  assertStringIncludes(verdict.suiteLeftToCi ?? "", "Issue #6358");
  assertEquals(left, ["clone"]);
});

Deno.test("verifyResolvedTree - a shared failure in a nested Deno project is compared in the same directory of the tip (Issue #6358)", async () => {
  const { verdict, left } = await gateOver({
    testFile: NEEDS_LIBRARY,
    subdir: "worker/deno",
  });
  assertEquals(verdict.status, "passed", verdict.detail);
  assertStringIncludes(verdict.suiteLeftToCi ?? "", "needs the library");
  assertEquals(left, ["clone"]);
});

Deno.test("verifyResolvedTree - a unit test that passes on the default branch tip is still the resolution's failure (Issue #6358)", async () => {
  const { verdict } = await gateOver({ testFile: BROKEN_BY_MERGE });
  assertRefused(verdict);
  assertStringIncludes(verdict.output, "the resolution broke this");
});

Deno.test("verifyResolvedTree - a unit test that fails differently on the default branch tip is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: `
Deno.test("steady", () => {});
Deno.test("fails either way", () => {
  throw new Error(mine ? "the resolution's way" : "the tip's way");
});
`,
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - the same error with a different cause on the default branch tip is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: `
Deno.test("steady", () => {});
Deno.test("loads the library", () => {
  throw new Error("could not load the library", {
    cause: new Error(mine ? "the merge broke the loader" : "the library is missing"),
  });
});
`,
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - one more failing test than the default branch tip has is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: NEEDS_LIBRARY + BROKEN_BY_MERGE,
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a merge-only failure in a .tsx test file is not hidden by a shared .ts one (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: NEEDS_LIBRARY,
    files: {
      "b_test.tsx": `let mine = false;
try {
  Deno.statSync("mine.txt");
  mine = true;
} catch { /* the tip */ }
Deno.test("broken in tsx", () => {
  if (mine) throw new Error("the resolution broke this");
});
`,
    },
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a shared failure in a .tsx test file is compared too (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: 'Deno.test("steady", () => {});\n',
    files: {
      "b_test.tsx": `Deno.test("needs the library in tsx", () => {
  Deno.statSync("/nonexistent-6358/libneeded.so");
});
`,
    },
  });
  assertEquals(verdict.status, "passed", verdict.detail);
  assertStringIncludes(verdict.detail, "./b_test.tsx");
});

Deno.test("verifyResolvedTree - a shared failure with no test passing on the tree is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: `
Deno.test("needs the library", () => {
  Deno.statSync("/nonexistent-6358/libneeded.so");
});
`,
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a fail-fast unit task is refused, as its later tests never ran (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: NEEDS_LIBRARY,
    unitTask: `${UNIT_TASK} --fail-fast`,
  });
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a unit task that chains a second suite is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: NEEDS_LIBRARY,
    unitTask: `${UNIT_TASK} a_test.ts && ${UNIT_TASK} other/`,
  });
  assertRefused(verdict);
});

/** A warm-up that generates a file the suite reads, broken by the merge. */
const GENERATE = `try {
  Deno.statSync("mine.txt");
} catch {
  Deno.writeTextFileSync("gen.txt", "generated");
}
`;

Deno.test("verifyResolvedTree - CI's warm-up runs on the default branch tip before the comparison (Issue #6358)", async () => {
  const { verdict } = await gateOver({
    testFile: `
Deno.test("steady", () => {});
Deno.test("reads the generated file", () => {
  Deno.readTextFileSync("gen.txt");
});
`,
    files: { "generate.ts": GENERATE, ".gitignore": "gen.txt\n" },
    tasks: {
      "warm": "deno run --no-check --allow-read --allow-write generate.ts",
    },
    workflow: `on: pull_request
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - run: deno task warm
      - run: deno task test:unit
`,
  });
  // Without the warm-up the tip would fail the same way and accept it.
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a tip run that times out leaves the refusal as it was (Issue #6358)", async () => {
  const { verdict } = await gateOver(
    { testFile: NEEDS_LIBRARY },
    (dir) => (task) =>
      task.dir === dir ? realRunner(task) : Promise.resolve({
        code: 124,
        output: "timed out",
        timedOut: true,
      }),
  );
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a run whose serial pass was skipped is refused (Issue #6358)", async () => {
  const { verdict } = await gateOver(
    { testFile: NEEDS_LIBRARY },
    (dir) => async (task) => {
      const run = await realRunner(task);
      return task.dir === dir && run.code !== 0
        ? { ...run, output: `${run.output}\n=== parallel pass: FAILED in 1s` }
        : run;
    },
  );
  assertRefused(verdict);
});

Deno.test("verifyResolvedTree - a refusal names a tip worktree that could not be removed (Issue #6358)", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe_6358_cleanup_" });
  const tipDirs: string[] = [];
  try {
    const dir = await fixture(root, { testFile: BROKEN_BY_MERGE });
    // The tip run leaves a directory nobody but its owner may empty, and the
    // tip passes, so the gate refuses with the worktree still there.
    const runner: ResolutionTaskRunner = async (task) => {
      const run = await realRunner(task);
      if (task.dir !== dir) {
        tipDirs.push(task.dir);
        Deno.mkdirSync(`${task.dir}/locked`);
        Deno.writeTextFileSync(`${task.dir}/locked/file`, "x");
        Deno.chmodSync(`${task.dir}/locked`, 0o555);
      }
      return run;
    };
    const verdict = await verifyResolvedTree(
      dir,
      runner,
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    assertRefused(verdict);
    assertStringIncludes(verdict.detail, ".vibe-default-tip-*");
    for (const tipDir of tipDirs) {
      assertEquals(verdict.detail.includes(tipDir), false);
    }
  } finally {
    for (const tipDir of tipDirs) {
      try {
        await Deno.chmod(`${tipDir}/locked`, 0o755);
      } catch { /* already removed */ }
    }
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a tree that is not a merge commit is refused as before (Issue #6358)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe_6358_plain_" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({ tasks: { "test:unit": UNIT_TASK } }),
    );
    await Deno.writeTextFile(`${dir}/a_test.ts`, MINE + NEEDS_LIBRARY);
    const verdict = await verifyResolvedTree(
      dir,
      realRunner,
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    assertRefused(verdict);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Deno's report of one shared and one passing test, as `--reporter=dot` prints it. */
function report(dir: string, error: string, extra = ""): string {
  return [
    "",
    " ERRORS ",
    "",
    "needs the library => ./a_test.ts:9:6",
    `error: ${error}`,
    `    at file://${dir}/a_test.ts:10:8`,
    "",
    " FAILURES ",
    "",
    "needs the library => ./a_test.ts:9:6",
    "",
    "FAILED | 1 passed | 1 failed (5ms)",
    extra,
  ].join("\n");
}

Deno.test("decideSharedUnitSuiteFailure - the tree directory is masked, so an error naming it matches the tip's (Issue #6358)", () => {
  const decision = decideSharedUnitSuiteFailure(
    {
      output: report("/w/clone", "NotFound: /w/clone/target/lib.so"),
      dir: "/w/clone",
    },
    {
      code: 1,
      output: report("/w/tip-x", "NotFound: /w/tip-x/target/lib.so"),
      dir: "/w/tip-x",
    },
  );
  assertEquals(decision, {
    accepted: true,
    failing: ["needs the library => ./a_test.ts"],
  });
});

Deno.test("decideSharedUnitSuiteFailure - a module that failed outside a test on the resolved tree is refused (Issue #6358)", () => {
  const decision = decideSharedUnitSuiteFailure(
    {
      output: report("/w/clone", "x", "./b_test.ts (uncaught error)"),
      dir: "/w/clone",
    },
    { code: 1, output: report("/w/clone", "x"), dir: "/w/clone" },
  );
  assertEquals(decision.accepted, false);
  assert(!decision.accepted);
  assertStringIncludes(decision.reason, "the resolved tree's run");
  assertStringIncludes(decision.reason, "outside any test");
});

Deno.test("decideSharedUnitSuiteFailure - a module that failed outside a test on the tip is refused (Issue #6358)", () => {
  const decision = decideSharedUnitSuiteFailure(
    { output: report("/w/clone", "x"), dir: "/w/clone" },
    {
      code: 1,
      output: report("/w/clone", "x", "./b_test.ts (uncaught error)"),
      dir: "/w/clone",
    },
  );
  assert(!decision.accepted);
  assertStringIncludes(decision.reason, "the default branch tip's run");
  assertStringIncludes(decision.reason, "outside any test");
});

Deno.test("decideSharedUnitSuiteFailure - a summary that counts more failures than the list names is refused (Issue #6358)", () => {
  const output = report("/w/clone", "x").replace("| 1 failed", "| 2 failed");
  const decision = decideSharedUnitSuiteFailure(
    { output, dir: "/w/clone" },
    { code: 1, output, dir: "/w/clone" },
  );
  assert(!decision.accepted);
  assertStringIncludes(decision.reason, "where the summary counts 2");
});

Deno.test("failedTopLevelTests - a failed step is filtered by its test, in any test file extension (Issue #6358)", () => {
  assertEquals(
    failedTopLevelTests(
      " FAILURES \n\nouter ... inner => ./a_test.ts:3:6\nother => ./b_test.tsx:1:6\n\nFAILED | 0 passed | 2 failed (1 step) (3ms)\n",
    ),
    ["outer", "other"],
  );
});

Deno.test("isSingleDenoTestCommand - only one plain deno test run qualifies (Issue #6358)", () => {
  assertEquals(
    isSingleDenoTestCommand(
      'A=1 B="$HOME/logs" deno test --allow-read test/unit/**/*.ts',
      false,
    ),
    true,
  );
  assertEquals(isSingleDenoTestCommand("deno test --fail-fast", false), false);
  assertEquals(
    isSingleDenoTestCommand("deno test a && deno test b", false),
    false,
  );
  assertEquals(isSingleDenoTestCommand("deno test; echo", false), false);
  assertEquals(isSingleDenoTestCommand("deno run x.ts", false), false);
  assertEquals(isSingleDenoTestCommand("deno test", true), false);
});
