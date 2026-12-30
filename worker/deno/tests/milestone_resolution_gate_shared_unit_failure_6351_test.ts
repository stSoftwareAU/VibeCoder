/**
 * A Deno unit suite that fails only where the default branch tip fails too is
 * not the resolution's failure (Issue #6351).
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

/**
 * A repository on `milestone` whose HEAD merges `main`, with `testFile` as
 * the unit suite on both sides.
 */
async function fixture(root: string, testFile: string): Promise<string> {
  const dir = `${root}/clone`;
  await Deno.mkdir(dir);
  await git(dir, "init", "-q", "-b", "milestone");
  await Deno.writeTextFile(
    `${dir}/deno.json`,
    JSON.stringify({
      tasks: {
        "test:unit":
          "deno test --no-check --no-prompt --reporter=dot --allow-read a_test.ts",
      },
    }),
  );
  await Deno.writeTextFile(`${dir}/a_test.ts`, MINE + testFile);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  await git(dir, "checkout", "-q", "-b", "main");
  await Deno.writeTextFile(`${dir}/side.txt`, "default\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "default side");
  await git(dir, "checkout", "-q", "milestone");
  await Deno.writeTextFile(`${dir}/mine.txt`, "mine\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "mine");
  await git(dir, "merge", "-q", "--no-ff", "--no-edit", "main");
  return dir;
}

/** Really runs each task, and records where and with what it ran. */
function realRunner(): {
  runner: ResolutionTaskRunner;
  runs: { dir: string; args: string[] }[];
} {
  const runs: { dir: string; args: string[] }[] = [];
  return {
    runs,
    runner: async (task) => {
      runs.push({ dir: task.dir, args: task.args });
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
    },
  };
}

async function gateOver(testFile: string) {
  const root = await Deno.makeTempDir({ prefix: "vibe_6351_" });
  try {
    const dir = await fixture(root, testFile);
    const { runner, runs } = realRunner();
    const verdict = await verifyResolvedTree(
      dir,
      runner,
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    // The tip worktree is removed whatever the verdict.
    const left = [...Deno.readDirSync(root)].map((entry) => entry.name);
    return { verdict, runs, dir, left };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** Fails on both sides, as a test whose native library is missing does. */
const NEEDS_LIBRARY = `
Deno.test("steady", () => {});
Deno.test("needs the library", () => {
  Deno.statSync("/nonexistent-6351/libneeded.so");
});
`;

Deno.test("verifyResolvedTree - a unit test the default branch tip fails the same way is left to CI, not refused (Issue #6351)", async () => {
  const { verdict, runs, dir, left } = await gateOver(NEEDS_LIBRARY);
  assertEquals(verdict.status, "passed", verdict.detail);
  assertStringIncludes(verdict.detail, "Issue #6351");
  assertStringIncludes(verdict.detail, "needs the library => ./a_test.ts");
  assertStringIncludes(verdict.suiteLeftToCi ?? "", "Issue #6351");
  // The tree's run, its Issue #5969 re-run, then just the failing test on the
  // tip, in a worktree of its own.
  assertEquals(runs.length, 3);
  assertEquals(runs[0]!.dir, dir);
  assertEquals(runs[1]!.dir, dir);
  assert(runs[2]!.dir !== dir);
  assertEquals(runs[2]!.args.slice(-2), [
    "--filter",
    "/^(?:needs the library)$/",
  ]);
  assertEquals(left, ["clone"]);
});

Deno.test("verifyResolvedTree - a unit test that passes on the default branch tip is still the resolution's failure (Issue #6351)", async () => {
  const { verdict, runs } = await gateOver(`
Deno.test("broken by the merge", () => {
  if (mine) throw new Error("the resolution broke this");
});
`);
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "tree-check-failed");
  assertStringIncludes(verdict.output, "the resolution broke this");
  assertEquals(runs.length, 3);
});

Deno.test("verifyResolvedTree - a unit test that fails differently on the default branch tip is refused (Issue #6351)", async () => {
  const { verdict } = await gateOver(`
Deno.test("fails either way", () => {
  throw new Error(mine ? "the resolution's way" : "the tip's way");
});
`);
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "tree-check-failed");
});

Deno.test("verifyResolvedTree - one more failing test than the default branch tip has is refused (Issue #6351)", async () => {
  const { verdict } = await gateOver(
    NEEDS_LIBRARY + `
Deno.test("broken by the merge", () => {
  if (mine) throw new Error("the resolution broke this");
});
`,
  );
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "tree-check-failed");
});

Deno.test("verifyResolvedTree - a tree that is not a merge commit is refused as before (Issue #6351)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe_6351_plain_" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({
        tasks: {
          "test:unit":
            "deno test --no-check --no-prompt --reporter=dot --allow-read a_test.ts",
        },
      }),
    );
    await Deno.writeTextFile(`${dir}/a_test.ts`, MINE + NEEDS_LIBRARY);
    const { runner } = realRunner();
    const verdict = await verifyResolvedTree(
      dir,
      runner,
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    assertEquals(verdict.status, "failed");
    assertEquals(verdict.cause, "tree-check-failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Deno's report of one failed test, with its error and stack. */
function report(dir: string, error: string): string {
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
  ].join("\n");
}

Deno.test("decideSharedUnitSuiteFailure - the tree directory is masked, so an error naming it matches the tip's (Issue #6351)", () => {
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

Deno.test("decideSharedUnitSuiteFailure - a module that failed outside any test is refused (Issue #6351)", () => {
  const output = `${report("/w/clone", "x")}\n./b_test.ts (uncaught error)`;
  const decision = decideSharedUnitSuiteFailure(
    { output, dir: "/w/clone" },
    { code: 1, output, dir: "/w/clone" },
  );
  assertEquals(decision.accepted, false);
});

Deno.test("failedTopLevelTests - a failed step is filtered by its test (Issue #6351)", () => {
  assertEquals(
    failedTopLevelTests(
      " FAILURES \n\nouter ... inner => ./a_test.ts:3:6\nother => ./b_test.ts:1:6\n",
    ),
    ["outer", "other"],
  );
});
