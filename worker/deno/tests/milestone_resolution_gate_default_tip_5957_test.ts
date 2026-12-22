/**
 * A failing quality.sh is compared with the default branch tip (Issue #5957).
 *
 * A Node repository whose quality.sh fails at the same step on the default
 * branch tip (Cypress unable to install its binary on the host) used to refuse
 * every resolution forever. The gate now runs the script on the tip, in a
 * detached worktree, and accepts the resolution only when the tip fails the
 * same way. These tests build a real merge commit, so the worktree is real;
 * the task runner is a fake that answers by what it is asked to run and what
 * is checked out there.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { exactGateOutputLines } from "../lib/baseline_gate.ts";
import {
  decideSharedQualityFailure,
  removeTipWorktree,
} from "../lib/resolution_gate_default_tip.ts";
import {
  canRunAsUntrustedUser,
  UNTRUSTED_USER,
} from "../lib/untrusted_command_env.ts";
import {
  RESOLUTION_GATE_BUDGET_MS,
  type ResolutionTask,
  spawnTask,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import { runRepositoryCommand } from "../lib/untrusted_gate_spawn.ts";
import type { runWithTimeout } from "../lib/subprocess_timeout.ts";
import { makeAgentReachableTempDir } from "./support/gate_child_env.ts";
import { REDACTION_PLACEHOLDER } from "../lib/secret_redaction.ts";

type FakeRun = {
  code: number;
  output: string;
  timedOut?: boolean;
  accountUnavailable?: string;
  unrunnable?: true;
};

/** Runs git in a repository as the test identity. */
async function git(dir: string, ...args: string[]): Promise<string> {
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
  return new TextDecoder().decode(out.stdout).trim();
}

/**
 * A repository on `milestone` whose HEAD is a merge of `main` (Issue #5957).
 * `main` changed side.txt, so the merge's second parent is main's tip. With
 * `merged: false` no merge is made and HEAD is an ordinary commit.
 */
async function fixture(
  merged: boolean,
  qualityScript = "#!/bin/bash\nexit 0\n",
  dir?: string,
): Promise<string> {
  if (dir === undefined) {
    dir = await makeAgentReachableTempDir("issue-5957-gate-");
  } else {
    await Deno.mkdir(dir);
    await Deno.chmod(dir, 0o777);
  }
  await git(dir, "init", "-q", "-b", "milestone");
  await Deno.writeTextFile(`${dir}/quality.sh`, qualityScript);
  await Deno.writeTextFile(`${dir}/package.json`, "{}\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  await git(dir, "checkout", "-q", "-b", "main");
  await Deno.writeTextFile(`${dir}/side.txt`, "default");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "default side");
  await git(dir, "checkout", "-q", "milestone");
  if (merged) {
    await Deno.writeTextFile(`${dir}/mine.txt`, "mine\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", "mine");
    await git(dir, "merge", "-q", "--no-ff", "--no-edit", "main");
  }
  return dir;
}

/** The file's text, or `undefined` when the directory has no such file. */
async function readSide(dir: string): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(`${dir}/side.txt`);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return undefined;
    throw err;
  }
}

/** Whether a path exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/**
 * An emulator of quality.sh whose answer depends on the command and on what is
 * checked out (Issue #5957). Only `quality.sh` run as a script is quality.sh;
 * anything else fails as an unknown command. The resolved tree gets `merged`.
 * The default branch tip is the `HEAD^2` side: a directory whose side.txt reads
 * `default` and which holds no mine.txt. Only that gets `tip(dir)`. Any other
 * checkout passes, so the gate refuses it, and an acceptance test fails if the
 * wrong commit or command was used. `seenTipDirs` records the tip directories,
 * for the worktree-cleanup assertions only.
 */
function fakeRunner(
  repoDir: string,
  merged: FakeRun,
  tip: (dir: string) => FakeRun,
  seenTipDirs: string[] = [],
) {
  return async (task: ResolutionTask): Promise<FakeRun> => {
    if (
      task.kind !== "script" ||
      task.args.length !== 1 ||
      task.args[0] !== "quality.sh"
    ) {
      return {
        code: 127,
        output: `fake: unexpected command ${task.kind} ${task.args.join(" ")}`,
      };
    }
    if (task.dir === repoDir) return merged;
    seenTipDirs.push(task.dir);
    const side = await readSide(task.dir);
    const mine = await exists(`${task.dir}/mine.txt`);
    if (side === "default" && !mine) return tip(task.dir);
    return { code: 0, output: "✅ wrong commit checked out" };
  };
}

/** The worktrees git knows of, once the tip's worktree has been removed. */
async function assertTipWorktreeRemoved(repoDir: string, tipDir: string) {
  await assertRejects(() => Deno.stat(tipDir), Deno.errors.NotFound);
  const list = await git(repoDir, "worktree", "list", "--porcelain");
  assertEquals(
    list.split("\n").filter((line) => line.startsWith("worktree ")).length,
    1,
  );
}

/** The Cypress failure both runs print, with the directory it names. */
const cypressDiagnostic = (dir: string) =>
  `Error: No version of Cypress is installed in ${dir}/.cypress-cache/15.21.2/Cypress`;

/** A run's output: lines joined, as a gate prints them. */
const lines = (...parts: string[]) => parts.join("\n");

/**
 * Runs a check with two private directories standing in for the resolved tree
 * and the default branch tip, removed afterwards (Issue #5957). The shared temp
 * directory is never named, so no stray directory can change `realPathSync`.
 */
async function withTrees(
  check: (mergedDir: string, tipDir: string) => void | Promise<void>,
) {
  const mergedDir = await Deno.makeTempDir({ prefix: "issue-5957-" });
  const tipDir = await Deno.makeTempDir({ prefix: "issue-5957-" });
  try {
    await check(mergedDir, tipDir);
  } finally {
    await Deno.remove(mergedDir, { recursive: true });
    await Deno.remove(tipDir, { recursive: true });
  }
}

/**
 * Verify a merged fixture whose quality.sh prints `merged` on the resolved
 * tree and `tip(dir)` on the default branch tip, both exiting 1.
 */
async function verifyShared(
  merged: (dir: string) => string,
  tip: (dir: string) => string,
) {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: merged(repoDir) },
        (dir) => ({ code: 1, output: tip(dir) }),
        seenTipDirs,
      ),
    );
    const tipSha = (await git(repoDir, "rev-parse", "main")).slice(0, 12);
    if (seenTipDirs[0] !== undefined) {
      await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]);
    }
    return { outcome, tipSha, seenTipDirs };
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

Deno.test("verifyResolvedTree - a quality.sh failure the default branch tip also has is accepted and left to CI (Issue #5957)", async () => {
  const both = (dir: string) =>
    lines(
      "✅ ESLint passed",
      cypressDiagnostic(dir),
      "❌ Cypress install failed",
    );
  const { outcome, tipSha } = await verifyShared(both, both);
  assertEquals(outcome.status, "passed");
  const left = outcome.suiteLeftToCi ?? "";
  assertStringIncludes(left, "❌ Cypress install failed");
  assertStringIncludes(left, tipSha);
  assertStringIncludes(left, "did not complete here");
  assertEquals(left.includes("(Issue #4422)"), false);
  assertStringIncludes(outcome.detail, "✅ ESLint passed");
  assertStringIncludes(outcome.detail, "did not complete here");
  assertEquals(/quality\.sh in \S+ passed/.test(outcome.detail), false);
  assertStringIncludes(
    outcome.detail,
    "the ✅ steps ./quality.sh reported before it failed are the whole verification",
  );
  assertEquals(
    outcome.detail.includes("./quality.sh is the whole verification"),
    false,
  );
});

Deno.test("verifyResolvedTree - the same ❌ label with a failure line the tip lacks is refused, and accepted without it (Issue #5957)", async () => {
  const tip = (_dir: string) =>
    lines("✅ ESLint passed", "FAIL existing.test.js", "❌ Tests failed");
  const refused = await verifyShared(
    (_dir) =>
      lines(
        "✅ ESLint passed",
        "FAIL existing.test.js",
        "FAIL dropped-behaviour.test.js",
        "❌ Tests failed",
      ),
    tip,
  );
  assertEquals(refused.outcome.status, "failed");
  assertEquals(refused.outcome.cause, "tree-check-failed");
  assertStringIncludes(
    refused.outcome.detail,
    "the resolved tree reports 'FAIL dropped-behaviour.test.js', which the default branch tip does not",
  );
  const control = await verifyShared(tip, tip);
  assertEquals(control.outcome.status, "passed");
});

Deno.test("verifyResolvedTree - only the same long ❌ line and no diagnostic is refused (Issue #5957)", async () => {
  const same = (_dir: string) =>
    lines("✅ ESLint passed", "❌ Jest unit tests failed after 175s");
  const { outcome } = await verifyShared(same, same);
  assertEquals(outcome.status, "failed");
  assertEquals(outcome.cause, "tree-check-failed");
  assertStringIncludes(
    outcome.detail,
    "the resolved tree's output names no failure diagnostic beyond its ❌ step line, so the failure cannot be matched to the default branch tip's",
  );
});

Deno.test("verifyResolvedTree - a ✅ step the tip passes and the tree did not reach is refused (Issue #5957)", async () => {
  const { outcome } = await verifyShared(
    (dir) =>
      lines(
        "✅ ESLint passed",
        cypressDiagnostic(dir),
        "❌ Cypress install failed",
      ),
    (dir) =>
      lines(
        "✅ ESLint passed",
        "✅ Jest passed",
        cypressDiagnostic(dir),
        "❌ Cypress install failed",
      ),
  );
  assertEquals(outcome.status, "failed");
  assertEquals(outcome.cause, "tree-check-failed");
  assertStringIncludes(
    outcome.detail,
    "the default branch tip passes '✅ Jest passed', which the resolved tree did not reach or pass",
  );
});

Deno.test("verifyResolvedTree - no ✅ step on the tree is refused (Issue #5957)", async () => {
  const same = (dir: string) =>
    lines(cypressDiagnostic(dir), "❌ Cypress install failed");
  const { outcome } = await verifyShared(same, same);
  assertEquals(outcome.status, "failed");
  assertEquals(outcome.cause, "tree-check-failed");
  assertStringIncludes(
    outcome.detail,
    "no ✅ step passed on the resolved tree before the shared failure, so nothing verified the resolution",
  );
});

Deno.test("verifyResolvedTree - a ✅ step differing only in digits is still accepted (Issue #5957)", async () => {
  const diag = (dir: string) => cypressDiagnostic(dir);
  const { outcome } = await verifyShared(
    (dir) =>
      lines(
        "✅ Jest passed (130 tests)",
        diag(dir),
        "❌ Cypress install failed",
      ),
    (dir) =>
      lines(
        "✅ Jest passed (120 tests)",
        diag(dir),
        "❌ Cypress install failed",
      ),
  );
  assertEquals(outcome.status, "passed");
  assertStringIncludes(outcome.detail, "✅ Jest passed (130 tests)");
});

Deno.test("verifyResolvedTree - a quality.sh failure the default branch tip passes is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ ESLint failed" },
        () => ({ code: 0, output: "" }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "failed (exit 1)");
    assertStringIncludes(outcome.detail, "the default branch tip passes");
    assertEquals(outcome.cause, "tree-check-failed");
    assertStringIncludes(outcome.output, "❌ ESLint failed");
    await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]!);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a failing step the default branch tip lacks is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        {
          code: 1,
          output:
            `❌ Cypress failed: no binary in ${repoDir}/.cypress-cache\n❌ ESLint failed: 3 errors`,
        },
        (dir) => ({
          code: 1,
          output: `❌ Cypress failed: no binary in ${dir}/.cypress-cache`,
        }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "❌ ESLint failed: 3 errors");
    assertEquals(outcome.cause, "tree-check-failed");
    await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]!);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a failure with no failing-step line is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "FAIL src/app.test.tsx" },
        () => ({ code: 1, output: "FAIL src/app.test.tsx" }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "no ❌ failing-step line to compare");
    await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]!);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - exit codes that differ are refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 2, output: "❌ Cypress failed" }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "the default branch tip exits 2 where the resolved tree exits 1",
    );
    await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]!);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - HEAD that is not a merge commit is refused without a tip run (Issue #5957)", async () => {
  const repoDir = await fixture(false);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 0, output: "" }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "HEAD is not a merge commit, so the default branch tip could not be found",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a timed-out quality.sh on the tree keeps its timeout cause (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 124, output: "x", timedOut: true },
        () => ({ code: 0, output: "" }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertEquals(outcome.cause, "check-timed-out");
    assertEquals(outcome.detail.includes("default branch tip"), false);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a quality.sh that times out on the default branch tip is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 124, output: "", timedOut: true }),
        seenTipDirs,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "quality.sh timed out on the default branch tip",
    );
    assertEquals(outcome.cause, "tree-check-failed");
    await assertTipWorktreeRemoved(repoDir, seenTipDirs[0]!);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a budget spent before the tip run is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  // The deadline and the quality.sh step read 0; the clock is past the budget
  // from the read taken after the resolved tree's run.
  let reads = 0;
  const now = () => {
    reads += 1;
    return reads <= 2 ? 0 : RESOLUTION_GATE_BUDGET_MS + 1;
  };
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 1, output: "❌ Cypress failed" }),
        seenTipDirs,
      ),
      undefined,
      now,
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "no budget left to run quality.sh on the default branch tip",
    );
    assertEquals(outcome.cause, "tree-check-failed");
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("decideSharedQualityFailure - a tip that passes refuses with the literal reason (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: "❌ A failed", dir: mergedDir },
        { code: 0, output: "", dir: tipDir },
      ),
      {
        accepted: false,
        reason:
          "the default branch tip passes quality.sh, so the resolution introduced the failure",
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - exit codes that differ refuse with the literal reason (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: "❌ A failed", dir: mergedDir },
        { code: 2, output: "❌ A failed", dir: tipDir },
      ),
      {
        accepted: false,
        reason:
          "the default branch tip exits 2 where the resolved tree exits 1, so the failures differ",
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - no failing-step line refuses with the literal reason (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: "FAIL app.test.tsx", dir: mergedDir },
        { code: 1, output: "FAIL app.test.tsx", dir: tipDir },
      ),
      { accepted: false, reason: "no ❌ failing-step line to compare" },
    );
  });
});

Deno.test("decideSharedQualityFailure - a failing step the tip lacks refuses and is named (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        {
          code: 1,
          output:
            "✅ A passed\nError: Cypress not installed\n❌ Cypress failed\n❌ ESLint failed",
          dir: mergedDir,
        },
        {
          code: 1,
          output:
            "✅ A passed\nError: Cypress not installed\n❌ Cypress failed",
          dir: tipDir,
        },
      ),
      {
        accepted: false,
        reason:
          "the resolved tree fails at '❌ ESLint failed', which the default branch tip does not",
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - a diagnostic the tip lacks refuses and is named (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        {
          code: 1,
          output:
            "✅ A passed\nFAIL a.test.js\nFAIL b.test.js\n❌ Tests failed",
          dir: mergedDir,
        },
        {
          code: 1,
          output: "✅ A passed\nFAIL a.test.js\n❌ Tests failed",
          dir: tipDir,
        },
      ),
      {
        accepted: false,
        reason:
          "the resolved tree reports 'FAIL b.test.js', which the default branch tip does not",
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - the same steps in two directories are accepted with the lines as printed (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    assertEquals(
      decideSharedQualityFailure(
        {
          code: 1,
          output:
            `✅ Jest passed (130 tests)\nError: Cypress not found in ${mergedDir}/.cypress-cache\n❌ Cypress failed: no binary in ${mergedDir}/.cypress-cache`,
          dir: mergedDir,
        },
        {
          code: 1,
          output:
            `✅ Jest passed (120 tests)\nError: Cypress not found in ${tipDir}/.cypress-cache\n❌ Cypress failed: no binary in ${tipDir}/.cypress-cache`,
          dir: tipDir,
        },
      ),
      {
        accepted: true,
        failing: ["❌ Cypress failed: no binary in <tree>/.cypress-cache"],
        passed: ["✅ Jest passed (130 tests)"],
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - the real path of a symlinked tree is masked too (Issue #5957)", async () => {
  const real = await makeAgentReachableTempDir("issue-5957-real-");
  const link = `${real}-link`;
  try {
    await Deno.symlink(real, link);
    const run = (dir: string) =>
      `✅ A passed\nError: not found in ${dir}/app\n❌ Failed in ${dir}/app`;
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: run(real), dir: link },
        { code: 1, output: run(link), dir: link },
      ),
      {
        accepted: true,
        failing: ["❌ Failed in <tree>/app"],
        passed: ["✅ A passed"],
      },
    );
  } finally {
    await Deno.remove(link);
    await Deno.remove(real, { recursive: true });
  }
});

Deno.test("decideSharedQualityFailure - a very long line of one character is refused for no diagnostic (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const hostile = `${"a".repeat(100_000)}!`;
    const output = `✅ A passed\n${hostile}\n❌ Tests failed`;
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output, dir: mergedDir },
        { code: 1, output, dir: tipDir },
      ),
      {
        accepted: false,
        reason:
          "the resolved tree's output names no failure diagnostic beyond its ❌ step line, so the failure cannot be matched to the default branch tip's",
      },
    );
  });
});

Deno.test("decideSharedQualityFailure - a 50,000-digit step line with a long run of spaces returns with the result (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const hostile = "✅ " + "1".repeat(50_000) + " ".repeat(50_000) + "x";
    const output = lines(hostile, "Error: boom", "❌ Tests failed");
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output, dir: mergedDir },
        { code: 1, output, dir: tipDir },
      ).accepted,
      true,
    );
  });
});

Deno.test("exactGateOutputLines - a long run of spaces collapses and only the ⏱ line is dropped (Issue #5957)", () => {
  assertEquals(
    exactGateOutputLines(
      "a" + " ".repeat(100_000) + "b\n⏱ 3s\n\x1b[31m  x  \x1b[0m",
    ),
    ["a b", "x"],
  );
});

Deno.test("decideSharedQualityFailure - output after a failing step is compared up to the next step mark (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const run = (received: string) =>
      lines(
        "✅ Lint passed",
        "FAIL a.test",
        "❌ Tests failed",
        `Received: ${received}`,
        "✅ Build passed",
      );
    const refused = decideSharedQualityFailure(
      { code: 1, output: run("40"), dir: mergedDir },
      { code: 1, output: run("41"), dir: tipDir },
    );
    assertEquals(refused.accepted, false);
    if (refused.accepted) return;
    assertStringIncludes(refused.reason, "Received: 40");
    const control = decideSharedQualityFailure(
      { code: 1, output: run("41"), dir: mergedDir },
      { code: 1, output: run("41"), dir: tipDir },
    );
    assertEquals(control, {
      accepted: true,
      failing: ["❌ Tests failed"],
      passed: ["✅ Lint passed", "✅ Build passed"],
    });
  });
});

Deno.test("decideSharedQualityFailure - a step mark inside a failing step's output is not a passed step (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const run = (failed: string) =>
      lines(
        "✅ Lint passed",
        "Error: boom",
        `Tests: ✅ 10 passed, ${failed} failed`,
        "❌ Tests failed",
      );
    const refused = decideSharedQualityFailure(
      { code: 1, output: run("2"), dir: mergedDir },
      { code: 1, output: run("3"), dir: tipDir },
    );
    assertEquals(refused.accepted, false);
    if (refused.accepted) return;
    assertStringIncludes(refused.reason, "Tests: ✅ 10 passed, 2 failed");
    const control = decideSharedQualityFailure(
      { code: 1, output: run("2"), dir: mergedDir },
      { code: 1, output: run("2"), dir: tipDir },
    );
    assertEquals(control.accepted, true);
  });
});

/** The Cypress run a clone's declared token makes succeed as far as the shared failure. */
function tokenAwareRunner(declaredFor: (dir: string) => boolean) {
  const spawn: typeof runWithTimeout = async (_exe, _args, options) => {
    const cwd = options?.cwd ?? "";
    const stdout = options?.env?.NPM_TOKEN === "declared"
      ? lines(
        "✅ ESLint passed",
        cypressDiagnostic(cwd),
        "❌ Cypress install failed",
      )
      : lines("npm error code E401 Unauthorized", "❌ npm install failed");
    return {
      ok: true,
      value: { success: false, code: 1, stdout, stderr: "", timedOut: false },
    };
  };
  const credentials = (dir: string) => {
    const declared: Record<string, string> = declaredFor(dir)
      ? { NPM_TOKEN: "declared" }
      : {};
    return Promise.resolve(declared);
  };
  return (task: ResolutionTask) =>
    spawnTask(
      task,
      (exe, args, options) =>
        runRepositoryCommand(exe, args, options, {
          spawn,
          drop: async (cmd) => [...cmd],
          source: { PATH: "/usr/bin", HOME: "/h" },
          trimRefused: false,
          credentials,
        }),
    );
}

Deno.test("verifyResolvedTree - the default branch tip's quality.sh gets the resolved tree's declared credentials (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  try {
    // Like production's source: a repository is named only by a directory in
    // its own clone, so the tip's worktree beside the clone declares nothing
    // of its own. Only the forwarded credentialDir gives the tip the token.
    const outcome = await verifyResolvedTree(
      repoDir,
      tokenAwareRunner((dir) =>
        dir === repoDir || dir.startsWith(`${repoDir}/`)
      ),
    );
    assertEquals(outcome.status, "passed");
    assertStringIncludes(
      outcome.suiteLeftToCi ?? "",
      "❌ Cypress install failed",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - credentials declared for no run leave both runs at the install failure and refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      tokenAwareRunner(() => false),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "no ✅ step passed on the resolved tree before the shared failure",
    );
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - changed assertion detail in a shared failing step is refused (Issue #5957)", async () => {
  const tip = (_dir: string) =>
    lines(
      "old build asset hash",
      "✅ Build passed",
      "FAIL existing.test.js",
      "Expected: 42",
      "Received: 41",
      "❌ Tests failed",
    );
  const merged = (_dir: string) =>
    lines(
      "new build asset hash",
      "✅ Build passed",
      "FAIL existing.test.js",
      "Expected: 42",
      "Received: 40",
      "❌ Tests failed",
    );
  const refused = await verifyShared(merged, tip);
  assertEquals(refused.outcome.status, "failed");
  assertStringIncludes(refused.outcome.detail, "Received: 40");
  const sameFailure = await verifyShared(
    (dir) => tip(dir).replace("old build asset hash", "new build asset hash"),
    tip,
  );
  assertEquals(sameFailure.outcome.status, "passed");
});

Deno.test("decideSharedQualityFailure - new detail after the failure marker is refused (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const tip = "✅ Build passed\nFAIL existing.test.js\n❌ Tests failed";
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: tip + "\nReceived: 40", dir: mergedDir },
        { code: 1, output: tip, dir: tipDir },
      ),
      {
        accepted: false,
        reason:
          "the resolved tree's failing-step output includes 'Received: 40', which the default branch tip does not",
      },
    );
    const control = decideSharedQualityFailure(
      { code: 1, output: tip + "\nReceived: 40", dir: mergedDir },
      { code: 1, output: tip + "\nReceived: 40", dir: tipDir },
    );
    assertEquals(control.accepted, true);
  });
});

Deno.test("decideSharedQualityFailure - numeric step identifiers are not interchangeable (Issue #5957)", async () => {
  await withTrees((mergedDir, tipDir) => {
    const suffix = "\nFAIL existing.test.js\n❌ Tests failed";
    assertEquals(
      decideSharedQualityFailure(
        { code: 1, output: "✅ Suite 2 passed" + suffix, dir: mergedDir },
        { code: 1, output: "✅ Suite 1 passed" + suffix, dir: tipDir },
      ),
      {
        accepted: false,
        reason:
          "the default branch tip passes '✅ Suite 1 passed', which the resolved tree did not reach or pass",
      },
    );
    const control = decideSharedQualityFailure(
      { code: 1, output: "✅ Suite 1 passed" + suffix, dir: mergedDir },
      { code: 1, output: "✅ Suite 1 passed" + suffix, dir: tipDir },
    );
    assertEquals(control.accepted, true);
  });
});

Deno.test("verifyResolvedTree - a changed quoted duration in a shared failing step is refused, and the same value accepted (Issue #5957)", async () => {
  const run = (received: string) => (_dir: string) =>
    lines(
      "✅ Build passed",
      "FAIL duration.test.js",
      'Expected: "1s"',
      `Received: "${received}"`,
      "❌ Tests failed",
    );
  const refused = await verifyShared(run("3s"), run("2s"));
  assertEquals(refused.outcome.status, "failed");
  assertEquals(refused.outcome.cause, "tree-check-failed");
  assertStringIncludes(refused.outcome.detail, 'Received: "3s"');
  const control = await verifyShared(run("2s"), run("2s"));
  assertEquals(control.outcome.status, "passed");
});

Deno.test("verifyResolvedTree - only ⏱ timing lines are dropped from the failing-step comparison (Issue #5957)", async () => {
  const withLine = (line: string) => (dir: string) =>
    lines(
      "✅ ESLint passed",
      cypressDiagnostic(dir),
      line,
      "❌ Cypress install failed",
    );
  const timing = await verifyShared(
    withLine("⏱ Cypress took 31s"),
    withLine("⏱ Cypress took 12s"),
  );
  assertEquals(timing.outcome.status, "passed");
  const retry = await verifyShared(
    withLine("Retrying download (31s)"),
    withLine("Retrying download (12s)"),
  );
  assertEquals(retry.outcome.status, "failed");
  assertStringIncludes(retry.outcome.detail, "Retrying download (31s)");
});

Deno.test("decideSharedQualityFailure - a secret that differs is refused without printing it (Issue #5957)", async () => {
  const run = (token: string) =>
    lines(
      "✅ ESLint passed",
      "Error: request rejected",
      `Received: "ghp_${token}"`,
      "❌ Tests failed",
    );
  const tipToken = "A".repeat(36);
  const mergedToken = "B".repeat(36);
  const mergedDir = await makeAgentReachableTempDir("issue-5957-merged-");
  const tipDir = await makeAgentReachableTempDir("issue-5957-tip-");
  try {
    const refused = decideSharedQualityFailure(
      { code: 1, output: run(mergedToken), dir: mergedDir },
      { code: 1, output: run(tipToken), dir: tipDir },
    );
    assertEquals(refused.accepted, false);
    if (refused.accepted) return;
    assertEquals(refused.reason.includes(mergedToken), false);
    assertStringIncludes(refused.reason, REDACTION_PLACEHOLDER);
    const control = decideSharedQualityFailure(
      { code: 1, output: run(tipToken), dir: mergedDir },
      { code: 1, output: run(tipToken), dir: tipDir },
    );
    assertEquals(control.accepted, true);
  } finally {
    await Deno.remove(mergedDir, { recursive: true });
    await Deno.remove(tipDir, { recursive: true });
  }
});

/**
 * A quality.sh shaped like a Node repository's: its install writes a directory
 * into the checkout, one step passes, and the Cypress step fails on this host,
 * the same on the resolved tree and on the default branch tip.
 */
const INSTALLING_QUALITY_SCRIPT = [
  "#!/bin/bash",
  "mkdir -p node_modules/pkg/lib",
  "echo 'module.exports = 1;' > node_modules/pkg/lib/index.js",
  "echo '✅ ESLint passed'",
  "echo 'Error: No version of Cypress is installed'",
  "echo '❌ Cypress install failed'",
  "exit 1",
  "",
].join("\n");

Deno.test("verifyResolvedTree - the tip worktree is removed after quality.sh wrote a directory as the agent account (Issue #5957)", async () => {
  // Skipped where this host cannot drop to the agent account.
  if (!await canRunAsUntrustedUser()) return;
  // A work root marked setgid and sticky, as container/entrypoint.sh marks
  // VIBE_WORK_ROOT, with the clone and so the tip worktree inside it.
  const root = await makeAgentReachableTempDir("issue-5957-root-");
  await Deno.chmod(root, 0o3777);
  const repoDir = await fixture(
    true,
    INSTALLING_QUALITY_SCRIPT,
    `${root}/clone`,
  );
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      (task) => spawnTask(task),
    );
    assertEquals(outcome.status, "passed", outcome.detail);
    assertStringIncludes(
      outcome.suiteLeftToCi ?? "",
      "❌ Cypress install failed",
    );
    // The install ran as the agent account on both sides.
    assertEquals(
      (await Deno.stat(`${repoDir}/node_modules/pkg`)).uid,
      Number(await idOf(UNTRUSTED_USER)),
    );
    assertEquals(outcome.detail.includes("could not remove"), false);
    const left: string[] = [];
    for await (const entry of Deno.readDir(root)) left.push(entry.name);
    assertEquals(left, ["clone"]);
    const list = await git(repoDir, "worktree", "list", "--porcelain");
    assertEquals(
      list.split("\n").filter((line) => line.startsWith("worktree ")).length,
      1,
    );
  } finally {
    // What the agent account wrote (the clone's node_modules, and any tip
    // worktree left behind) is removed as that account first.
    await new Deno.Command("sudo", {
      args: ["-n", "-u", UNTRUSTED_USER, "--", "rm", "-rf", "--", root],
      stdout: "null",
      stderr: "null",
    }).output();
    await Deno.remove(root, { recursive: true });
  }
});

/** The numeric uid of an account. */
async function idOf(account: string): Promise<string> {
  const out = await new Deno.Command("id", {
    args: ["-u", account],
    stdout: "piped",
    stderr: "null",
  }).output();
  return new TextDecoder().decode(out.stdout).trim();
}

Deno.test("verifyResolvedTree - a refusal with a tip cleanup failure has the same detail every run (Issue #5957, Issue #2388)", async () => {
  const repoDir = await fixture(true);
  const seenTipDirs: string[] = [];
  // The tip run leaves a directory nobody but its owner may empty, so the
  // worktree cannot be removed, and the tip passes, so the gate refuses.
  const runner = fakeRunner(
    repoDir,
    {
      code: 1,
      output: lines("✅ ESLint passed", "Error: x", "❌ Tests failed"),
    },
    (dir) => {
      Deno.mkdirSync(`${dir}/locked`);
      Deno.writeTextFileSync(`${dir}/locked/file`, "x");
      Deno.chmodSync(`${dir}/locked`, 0o555);
      return { code: 0, output: "✅ ESLint passed" };
    },
    seenTipDirs,
  );
  try {
    const first = await verifyResolvedTree(repoDir, runner);
    const second = await verifyResolvedTree(repoDir, runner);
    assertEquals(first.status, "failed");
    assertStringIncludes(
      first.detail,
      "the default branch tip passes quality.sh",
    );
    // The cleanup failure is reported, with the directory named by a fixed
    // token rather than its random name.
    assertStringIncludes(first.detail, ".vibe-default-tip-*");
    assertEquals(seenTipDirs.length, 2);
    for (const dir of seenTipDirs) {
      assertEquals(first.detail.includes(dir), false);
      assertEquals(second.detail.includes(dir), false);
    }
    // The repeated-refusal record compares this detail exactly.
    assertEquals(second.detail, first.detail);
  } finally {
    for (const dir of seenTipDirs) {
      if (!await exists(dir)) continue;
      await Deno.chmod(`${dir}/locked`, 0o755);
      await Deno.remove(dir, { recursive: true });
    }
    await git(repoDir, "worktree", "prune");
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("removeTipWorktree - what the worker is refused is removed as the agent account, then the rest as the worker (Issue #5957)", async () => {
  const repoDir = await fixture(false);
  const tmp = `${repoDir}-tip`;
  await Deno.mkdir(`${tmp}/node_modules`, { recursive: true });
  // Stands in for the host: the worker may remove the directory only once
  // the agent account has removed what it wrote.
  let agentWrote = true;
  const removal = (accountWorks: boolean) => ({
    remove: async (path: string) => {
      if (agentWrote) {
        throw new Deno.errors.PermissionDenied(`remove '${path}/node_modules'`);
      }
      await Deno.remove(path, { recursive: true });
    },
    removeAsAccount: (account: string, _path: string) => {
      if (!accountWorks || account !== UNTRUSTED_USER) {
        return Promise.reject(new Error("sudo: a password is required"));
      }
      agentWrote = false;
      return Promise.resolve();
    },
  });
  try {
    const failed = await removeTipWorktree(repoDir, tmp, false, removal(false));
    assertStringIncludes(failed ?? "", `could not remove ${tmp}`);
    assertStringIncludes(
      failed ?? "",
      `removing it as ${UNTRUSTED_USER} also failed: sudo: a password is required`,
    );
    assertEquals(await exists(tmp), true);
    assertEquals(
      await removeTipWorktree(repoDir, tmp, false, removal(true)),
      undefined,
    );
    assertEquals(await exists(tmp), false);
  } finally {
    if (await exists(tmp)) await Deno.remove(tmp, { recursive: true });
    await Deno.remove(repoDir, { recursive: true });
  }
});
