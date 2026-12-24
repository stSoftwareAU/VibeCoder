/**
 * An intermittent unit suite is not charged to a milestone (Issue #5969).
 *
 * The gate runs against a real temporary Deno project and really spawns its
 * `test:unit` task, so the failing names, the filter and the count are Deno's.
 *
 * Australian English spelling used throughout.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { MERGE_GATE_UNVERIFIED_CAUSES } from "../lib/milestone_merge_gate.ts";
import {
  type ResolutionTaskRunner,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import {
  failedDenoTests,
  MAX_RECHECKED_TESTS,
  recheckPassed,
} from "../lib/unit_suite_recheck.ts";

/** Really runs the task, and records each argument list. */
function realRunner(): { runner: ResolutionTaskRunner; runs: string[][] } {
  const runs: string[][] = [];
  return {
    runs,
    runner: async (task) => {
      runs.push(task.args);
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
  const dir = await Deno.makeTempDir({ prefix: "vibe_5969_" });
  try {
    await Deno.writeTextFile(
      `${dir}/deno.json`,
      JSON.stringify({
        tasks: {
          "test:unit":
            "deno test --no-check --no-prompt --reporter=dot --allow-read --allow-write a_test.ts",
        },
      }),
    );
    await Deno.writeTextFile(`${dir}/a_test.ts`, testFile);
    const { runner, runs } = realRunner();
    const verdict = await verifyResolvedTree(
      dir,
      runner,
      () => Promise.resolve({ status: "passed", detail: "types", output: "" }),
      () => 0,
      () => Promise.resolve(false),
    );
    return { verdict, runs };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Fails on its first run in a directory and passes on every later one. */
const FLAKY = `
Deno.test("steady", () => {});
Deno.test("a (tricky) name | 100%", async (t) => {
  await t.step("inner", () => {
    try {
      Deno.statSync("ran");
    } catch {
      Deno.writeTextFileSync("ran", "");
      throw new Error("first run");
    }
  });
});
`;

Deno.test("verifyResolvedTree - a test that fails then passes on the same tree leaves it unverified, not judged bad (Issue #5969)", async () => {
  const { verdict, runs } = await gateOver(FLAKY);
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "check-intermittent");
  assertEquals(MERGE_GATE_UNVERIFIED_CAUSES.has("check-intermittent"), true);
  assertStringIncludes(verdict.detail, "'a (tricky) name | 100%'");
  assertStringIncludes(verdict.output, "first run");
  assertEquals(runs.length, 2);
});

Deno.test("verifyResolvedTree - a test that fails again is still the tree's failure (Issue #5969)", async () => {
  const { verdict } = await gateOver(
    'Deno.test("broken", () => { throw new Error("always"); });\n',
  );
  assertEquals(verdict.status, "failed");
  assertEquals(verdict.cause, "tree-check-failed");
});

Deno.test("verifyResolvedTree - a test file that does not load is refused without a second run (Issue #5969)", async () => {
  const { verdict, runs } = await gateOver('throw new Error("no load");\n');
  assertEquals(verdict.cause, "tree-check-failed");
  assertEquals(runs.length, 1);
});

/** Deno's closing list for `count` failing tests. */
function failures(count: number): string {
  const lines = Array.from(
    { length: count },
    (_, i) => `test ${i} => ./a_test.ts:${i + 1}:6`,
  );
  return `\n FAILURES \n\n${
    lines.join("\n")
  }\n\nFAILED | 0 passed | ${count} failed (7ms)\n`;
}

Deno.test("failedDenoTests - names failures up to the limit and none past it (Issue #5969)", () => {
  assertEquals(
    failedDenoTests(failures(MAX_RECHECKED_TESTS))?.length,
    MAX_RECHECKED_TESTS,
  );
  assertEquals(failedDenoTests(failures(MAX_RECHECKED_TESTS + 1)), undefined);
  assertEquals(failedDenoTests("error: Test failed\n"), undefined);
});

Deno.test("recheckPassed - a filter that matched fewer tests than failed is not a pass (Issue #5969)", () => {
  const run = (passed: number, code = 0) => ({
    code,
    output: `ok | ${passed} passed | 0 failed | 9 filtered out (7ms)`,
  });
  assertEquals(recheckPassed(run(2), ["a", "b"]), true);
  assertEquals(recheckPassed(run(1), ["a", "b"]), false);
  assertEquals(recheckPassed(run(2, 1), ["a", "b"]), false);
});
