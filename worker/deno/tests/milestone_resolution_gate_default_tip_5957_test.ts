/**
 * A failing quality.sh is compared with the default branch tip (Issue #5957).
 *
 * A Node repository whose quality.sh fails at the same step on the default
 * branch tip (Cypress unable to install its binary on the host) used to refuse
 * every resolution forever. The gate now runs the script on the tip, in a
 * detached worktree, and accepts the resolution only when the tip fails the
 * same way. These tests build a real merge commit, so the worktree is real;
 * the task runner is a fake that answers by directory.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  decideSharedQualityFailure,
  failingStepLines,
} from "../lib/resolution_gate_default_tip.ts";
import {
  RESOLUTION_GATE_BUDGET_MS,
  type ResolutionTask,
  spawnTask,
  verifyResolvedTree,
} from "../lib/milestone_resolution_gate.ts";
import { runRepositoryCommand } from "../lib/untrusted_gate_spawn.ts";
import type { runWithTimeout } from "../lib/subprocess_timeout.ts";
import { makeAgentReachableTempDir } from "./support/gate_child_env.ts";

type FakeRun = {
  code: number;
  output: string;
  timedOut?: boolean;
  accountUnavailable?: string;
  unrunnable?: true;
};

/** What the fake runner saw when it ran the default branch tip. */
interface TipRun {
  dir: string;
  sideTxt: string;
  kind: string;
  args: string[];
}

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
async function fixture(merged: boolean): Promise<string> {
  const dir = await makeAgentReachableTempDir("issue-5957-gate-");
  await git(dir, "init", "-q", "-b", "milestone");
  await Deno.writeTextFile(`${dir}/quality.sh`, "#!/bin/bash\nexit 0\n");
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

/**
 * Answers by directory: the resolved tree gets `merged`; any other directory
 * is the default branch tip, which gets `tip(dir)` and is recorded.
 */
function fakeRunner(
  repoDir: string,
  merged: FakeRun,
  tip: (dir: string) => FakeRun,
  calls: ResolutionTask[],
  tipRuns: TipRun[],
) {
  return async (task: ResolutionTask): Promise<FakeRun> => {
    calls.push(task);
    if (task.dir === repoDir) return merged;
    tipRuns.push({
      dir: task.dir,
      sideTxt: await Deno.readTextFile(`${task.dir}/side.txt`),
      kind: task.kind,
      args: task.args,
    });
    return tip(task.dir);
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

Deno.test("verifyResolvedTree - a quality.sh failure the default branch tip also has is accepted (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        {
          code: 1,
          output:
            `✅ ESLint passed\n❌ Cypress failed: no binary in ${repoDir}/.cypress-cache`,
        },
        (dir) => ({
          code: 1,
          output: `❌ Cypress failed: no binary in ${dir}/.cypress-cache`,
        }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "passed");
    const tipSha = (await git(repoDir, "rev-parse", "main")).slice(0, 12);
    assertStringIncludes(outcome.detail, tipSha);
    assertStringIncludes(outcome.detail, "❌ Cypress failed");
    assertStringIncludes(outcome.detail, "Issue #5957");
    assertEquals(/quality\.sh in \S+ passed/.test(outcome.detail), false);
    assertEquals(outcome.detail.startsWith("./quality.sh in "), true);
    assertEquals(tipRuns.length, 1);
    assertEquals(tipRuns[0]?.sideTxt, "default");
    assertEquals(tipRuns[0]?.kind, "script");
    assertEquals(tipRuns[0]?.args, ["quality.sh"]);
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a quality.sh failure the default branch tip passes is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ ESLint failed" },
        () => ({ code: 0, output: "" }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "failed (exit 1)");
    assertStringIncludes(outcome.detail, "the default branch tip passes");
    assertEquals(outcome.cause, "tree-check-failed");
    assertStringIncludes(outcome.output, "❌ ESLint failed");
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a failing step the default branch tip lacks is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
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
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "❌ ESLint failed: 3 errors");
    assertEquals(outcome.cause, "tree-check-failed");
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a failure with no failing-step line is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "FAIL src/app.test.tsx" },
        () => ({ code: 1, output: "FAIL src/app.test.tsx" }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(outcome.detail, "no ❌ failing-step line to compare");
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - exit codes that differ are refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 2, output: "❌ Cypress failed" }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "the default branch tip exits 2 where the resolved tree exits 1",
    );
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - HEAD that is not a merge commit is refused without a tip run (Issue #5957)", async () => {
  const repoDir = await fixture(false);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 0, output: "" }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "HEAD is not a merge commit, so the default branch tip could not be found",
    );
    assertEquals(calls.length, 1);
    assertEquals(tipRuns.length, 0);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a timed-out quality.sh on the tree keeps its timeout cause (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 124, output: "x", timedOut: true },
        () => ({ code: 0, output: "" }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertEquals(outcome.cause, "check-timed-out");
    assertEquals(calls.length, 1);
    assertEquals(tipRuns.length, 0);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a quality.sh that times out on the default branch tip is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      fakeRunner(
        repoDir,
        { code: 1, output: "❌ Cypress failed" },
        () => ({ code: 124, output: "", timedOut: true }),
        calls,
        tipRuns,
      ),
    );
    assertEquals(outcome.status, "failed");
    assertStringIncludes(
      outcome.detail,
      "quality.sh timed out on the default branch tip",
    );
    assertEquals(outcome.cause, "tree-check-failed");
    await assertTipWorktreeRemoved(repoDir, tipRuns[0]!.dir);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("verifyResolvedTree - a budget spent before the tip run is refused (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const calls: ResolutionTask[] = [];
  const tipRuns: TipRun[] = [];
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
        calls,
        tipRuns,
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
    assertEquals(calls.length, 1);
    assertEquals(tipRuns.length, 0);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("failingStepLines - masks the tree path and keeps only failing-step lines once (Issue #5957)", () => {
  const output = [
    "✅ ESLint passed",
    "❌ Cypress failed: no binary in /tmp/issue-5957-absent/.cypress-cache",
    "❌ Cypress failed: no binary in /tmp/issue-5957-absent/.cypress-cache",
    "❌ Tests failed after 175s",
  ].join("\n");
  assertEquals(failingStepLines(output, "/tmp/issue-5957-absent"), [
    "❌ Cypress failed: no binary in <tree>/.cypress-cache",
    "❌ Tests failed after <duration>",
  ]);
});

Deno.test("failingStepLines - masks the real path of a symlinked tree too (Issue #5957)", async () => {
  const real = await makeAgentReachableTempDir("issue-5957-real-");
  const link = `${real}-link`;
  try {
    await Deno.symlink(real, link);
    assertEquals(
      failingStepLines(`❌ Failed in ${real}/app`, link),
      ["❌ Failed in <tree>/app"],
    );
    assertEquals(
      failingStepLines(`❌ Failed in ${link}/app`, link),
      ["❌ Failed in <tree>/app"],
    );
  } finally {
    await Deno.remove(link);
    await Deno.remove(real, { recursive: true });
  }
});

Deno.test("decideSharedQualityFailure - a tip that passes refuses with the literal reason (Issue #5957)", () => {
  assertEquals(
    decideSharedQualityFailure(
      { code: 1, output: "❌ A failed", dir: "/tmp/m" },
      { code: 0, output: "", dir: "/tmp/t" },
    ),
    {
      accepted: false,
      reason:
        "the default branch tip passes quality.sh, so the resolution introduced the failure",
    },
  );
});

Deno.test("decideSharedQualityFailure - exit codes that differ refuse with the literal reason (Issue #5957)", () => {
  assertEquals(
    decideSharedQualityFailure(
      { code: 1, output: "❌ A failed", dir: "/tmp/m" },
      { code: 2, output: "❌ A failed", dir: "/tmp/t" },
    ),
    {
      accepted: false,
      reason:
        "the default branch tip exits 2 where the resolved tree exits 1, so the failures differ",
    },
  );
});

Deno.test("decideSharedQualityFailure - no failing-step line refuses with the literal reason (Issue #5957)", () => {
  assertEquals(
    decideSharedQualityFailure(
      { code: 1, output: "FAIL app.test.tsx", dir: "/tmp/m" },
      { code: 1, output: "FAIL app.test.tsx", dir: "/tmp/t" },
    ),
    { accepted: false, reason: "no ❌ failing-step line to compare" },
  );
});

Deno.test("decideSharedQualityFailure - a line the tip lacks refuses and is named (Issue #5957)", () => {
  assertEquals(
    decideSharedQualityFailure(
      {
        code: 1,
        output:
          "❌ Cypress failed: no binary in /tmp/m/.cypress-cache\n❌ ESLint failed",
        dir: "/tmp/m",
      },
      {
        code: 1,
        output: "❌ Cypress failed: no binary in /tmp/t/.cypress-cache",
        dir: "/tmp/t",
      },
    ),
    {
      accepted: false,
      reason:
        "the resolved tree fails at '❌ ESLint failed', which the default branch tip does not",
    },
  );
});

Deno.test("decideSharedQualityFailure - the same failing steps in two directories are accepted (Issue #5957)", () => {
  assertEquals(
    decideSharedQualityFailure(
      {
        code: 1,
        output: "❌ Cypress failed: no binary in /tmp/m/.cypress-cache",
        dir: "/tmp/m",
      },
      {
        code: 1,
        output: "❌ Cypress failed: no binary in /tmp/t/.cypress-cache",
        dir: "/tmp/t",
      },
    ),
    {
      accepted: true,
      lines: ["❌ Cypress failed: no binary in <tree>/.cypress-cache"],
    },
  );
});

Deno.test("verifyResolvedTree - the default branch tip's quality.sh gets the resolved tree's declared credentials (Issue #5957)", async () => {
  const repoDir = await fixture(true);
  const looked: string[] = [];
  const spawned: { cwd: string; token: string | undefined }[] = [];
  // Like production's source: a repository is named only by a directory in
  // its own clone, so the tip's worktree beside the clone declares nothing.
  const credentials = (dir: string) => {
    looked.push(dir);
    const declared: Record<string, string> =
      dir === repoDir || dir.startsWith(`${repoDir}/`)
        ? { NPM_TOKEN: "declared" }
        : {};
    return Promise.resolve(declared);
  };
  const spawn: typeof runWithTimeout = async (_exe, _args, options) => {
    const cwd = options?.cwd ?? "";
    spawned.push({ cwd, token: options?.env?.NPM_TOKEN });
    return {
      ok: true,
      value: {
        success: false,
        code: 1,
        stdout: `❌ Cypress failed: no binary in ${cwd}/.cypress-cache`,
        stderr: "",
        timedOut: false,
      },
    };
  };
  try {
    const outcome = await verifyResolvedTree(
      repoDir,
      (task) =>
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
        ),
    );
    assertEquals(outcome.status, "passed");
    assertEquals(spawned.length, 2);
    assertEquals(spawned[0]?.cwd, repoDir);
    assertEquals(spawned[1]?.cwd === repoDir, false);
    // Both runs ask for, and get, the resolved clone's credentials.
    assertEquals(looked, [repoDir, repoDir]);
    assertEquals(spawned.map((run) => run.token), ["declared", "declared"]);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});
