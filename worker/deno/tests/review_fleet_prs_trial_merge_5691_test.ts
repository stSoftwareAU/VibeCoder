/**
 * `trialMergeInTempClone` (review-fleet-prs) trial-merges a PR head into its
 * base in a throwaway clone and runs the delivered-fix guard on the result
 * (Issue #5691). These tests use real git against a local bare "origin", with
 * no network. The fake `gh repo clone` runs a real `git clone`, and the test
 * never sets an identity in the clone: production must, or the trial's merge
 * commit would depend on the host's global git config.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { trialMergeInTempClone } from "../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";
import { commit, git, head, write } from "./support/delivered_fix_fixture.ts";
import { NO_HOST_GIT_CONFIG } from "./support/no_host_git_config.ts";

const REPO = "o/r";

interface Origin {
  root: string;
  bare: string;
  featureSha: string;
  /** Directories the fake `gh repo clone` was asked to clone into. */
  cloneDirs: string[];
  runGh: (args: string[]) => Promise<string>;
}

/**
 * A bare origin with `main` (which delivered the cap fix after the branches
 * were cut), `feature` (an independent file) and `stale` (a consumer that
 * still uses the obsolete cap).
 */
async function makeOrigin(root: string): Promise<Origin> {
  const work = `${root}/work`;
  const bare = `${root}/origin.git`;
  await Deno.mkdir(work);
  await Deno.mkdir(bare);
  await git(work, ["init", "-q"]);
  await git(work, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(work, ["config", "user.name", "t"]);
  await git(work, ["config", "user.email", "t@example.com"]);
  await write(work, {
    "src/budget.ts": "export const CAP = 30_840;\n",
    "src/budget_test.ts":
      'import { assertEquals } from "@std/assert";\nimport { CAP } from "./budget.ts";\n\nassertEquals(CAP, 30_840);\n',
  });
  await commit(work, "Seed the cap");
  await git(work, ["checkout", "-q", "-b", "feature"]);
  await write(work, { "src/independent.ts": "export const OTHER = true;\n" });
  await commit(work, "Add an independent file");
  const featureSha = await head(work);
  await git(work, ["checkout", "-q", "-b", "stale", "main"]);
  await write(work, {
    "src/replay.ts": "export const REPLAY_BUDGET = 30_840;\n",
    "src/replay_test.ts":
      'import { assertEquals } from "@std/assert";\nimport { REPLAY_BUDGET } from "./replay.ts";\n\nassertEquals(REPLAY_BUDGET, 30_840);\n',
  });
  await commit(work, "Add the replay budget");
  await git(work, ["checkout", "-q", "main"]);
  await write(work, {
    "src/budget.ts": "export const CAP = 2_200;\n",
    "src/budget_test.ts":
      'import { assertEquals } from "@std/assert";\nimport { CAP } from "./budget.ts";\n\nassertEquals(CAP, 2_200);\n',
  });
  await commit(work, "Deliver the cap fix (Issue #1)");
  await git(bare, ["init", "-q", "--bare"]);
  await git(work, ["remote", "add", "origin", bare]);
  await git(work, ["push", "-q", "origin", "main", "feature", "stale"]);

  const cloneDirs: string[] = [];
  const runGh = async (args: string[]): Promise<string> => {
    if (args[0] === "repo" && args[1] === "clone" && args[2] === REPO) {
      const dir = args[3]!;
      cloneDirs.push(dir);
      const out = await new Deno.Command("git", {
        args: ["clone", "--no-checkout", "--quiet", bare, dir],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: NO_HOST_GIT_CONFIG,
      }).output();
      if (out.code !== 0) {
        throw new Error(new TextDecoder().decode(out.stderr));
      }
      return "";
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { root, bare, featureSha, cloneDirs, runGh };
}

async function withOrigin(run: (origin: Origin) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: "trial-merge-5691-" });
  try {
    await run(await makeOrigin(root));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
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

async function tipOf(bare: string, branch: string): Promise<string> {
  return (await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim();
}

Deno.test("trialMergeInTempClone clears an independent branch without a host git identity, and removes its clone", async () => {
  await withOrigin(async (origin) => {
    const result = await trialMergeInTempClone(
      REPO,
      "feature",
      "main",
      origin.featureSha,
      origin.runGh,
      NO_HOST_GIT_CONFIG,
    );
    assertEquals(result, { ok: true });
    assertEquals(origin.cloneDirs.length, 1);
    assertEquals(await exists(origin.cloneDirs[0]!), false);
  });
});

Deno.test("trialMergeInTempClone refuses a branch that restores a delivered fix's obsolete value", async () => {
  await withOrigin(async (origin) => {
    const result = await trialMergeInTempClone(
      REPO,
      "stale",
      "main",
      await tipOf(origin.bare, "stale"),
      origin.runGh,
      NO_HOST_GIT_CONFIG,
    );
    assert(!result.ok, "a branch restoring the obsolete cap must be refused");
    assertStringIncludes(result.detail, "Delivered-fix guard");
    assertStringIncludes(result.detail, "30840");
    assertStringIncludes(result.detail, "src/replay.ts");
    assertEquals(result.retryable, undefined, "a refusal is not retryable");
    assertEquals(await exists(origin.cloneDirs[0]!), false);
  });
});

Deno.test("trialMergeInTempClone refuses a head that moved since the review", async () => {
  await withOrigin(async (origin) => {
    const result = await trialMergeInTempClone(
      REPO,
      "feature",
      "main",
      "c".repeat(40),
      origin.runGh,
      NO_HOST_GIT_CONFIG,
    );
    assertEquals(result, { ok: false, detail: "PR head changed before trial" });
  });
});

Deno.test("trialMergeInTempClone reports a clone failure as a trial that could not run", async () => {
  const result = await trialMergeInTempClone(
    REPO,
    "feature",
    "main",
    "a".repeat(40),
    () => Promise.reject(new Error("clone refused: network down")),
    NO_HOST_GIT_CONFIG,
  );
  assert(!result.ok);
  assert(
    result.detail.startsWith("trial merge could not run — clone failed:"),
    result.detail,
  );
  assertStringIncludes(result.detail, "clone refused: network down");
  assertEquals(result.retryable, true);
});

/**
 * A directory holding a `git` that fails one subcommand and runs the real git
 * for every other, so a test can break one step of the trial.
 */
async function gitFailingOn(subcommand: string): Promise<string> {
  const out = await new Deno.Command("sh", {
    args: ["-c", "command -v git"],
    stdout: "piped",
  }).output();
  const realGit = new TextDecoder().decode(out.stdout).trim();
  const bin = await Deno.makeTempDir({ prefix: "trial-merge-5691-bin-" });
  await Deno.writeTextFile(
    `${bin}/git`,
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${subcommand} ] && ` +
      `{ echo "simulated ${subcommand} failure" >&2; exit 2; }; done\n` +
      `exec "${realGit}" "$@"\n`,
  );
  await Deno.chmod(`${bin}/git`, 0o755);
  return bin;
}

Deno.test("trialMergeInTempClone marks a delivered-fix guard that could not run as retryable", async () => {
  await withOrigin(async (origin) => {
    const bin = await gitFailingOn("grep");
    try {
      const result = await trialMergeInTempClone(
        REPO,
        "stale",
        "main",
        await tipOf(origin.bare, "stale"),
        origin.runGh,
        {
          ...NO_HOST_GIT_CONFIG,
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        },
      );
      assert(!result.ok);
      assertStringIncludes(result.detail, "could not run");
      assertStringIncludes(result.detail, "simulated grep failure");
      assertEquals(result.retryable, true);
    } finally {
      await Deno.remove(bin, { recursive: true });
    }
  });
});

Deno.test("trialMergeInTempClone marks a merge that failed without conflicting as retryable", async () => {
  await withOrigin(async (origin) => {
    const bin = await gitFailingOn("merge");
    try {
      const result = await trialMergeInTempClone(
        REPO,
        "feature",
        "main",
        origin.featureSha,
        origin.runGh,
        {
          ...NO_HOST_GIT_CONFIG,
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        },
      );
      assert(!result.ok);
      assertStringIncludes(
        result.detail,
        "trial merge of main into feature failed:",
      );
      assertEquals(result.retryable, true);
    } finally {
      await Deno.remove(bin, { recursive: true });
    }
  });
});
