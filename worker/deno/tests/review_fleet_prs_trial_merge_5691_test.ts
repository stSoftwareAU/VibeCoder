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
import { git } from "./support/delivered_fix_fixture.ts";
import { makeTrialOrigin } from "./support/review_trial_origin.ts";
import { NO_HOST_GIT_CONFIG } from "./support/no_host_git_config.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const REPO = "o/r";

interface Origin {
  bare: string;
  featureSha: string;
  /** Directories the fake `gh repo clone` was asked to clone into. */
  cloneDirs: string[];
  runGh: (args: string[]) => Promise<string>;
}

/**
 * A bare origin with `main` (which delivered the cap fix after the branches
 * were cut), `feature` (an independent file) and `stale` (a consumer that
 * still uses the obsolete cap). The fake `gh repo clone` runs a real
 * `git clone`.
 */
async function withOrigin(run: (origin: Origin) => Promise<void>) {
  const origin = await makeTrialOrigin("main", undefined, { repo: REPO });
  try {
    await run({
      bare: origin.bare,
      featureSha: origin.tips.feature,
      cloneDirs: origin.cloneDirs,
      runGh: origin.gh((args) =>
        Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`))
      ),
    });
  } finally {
    await origin.dispose();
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
    assertEquals(result, {
      ok: false,
      detail: "PR head changed before trial",
      retryable: true,
    });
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
  await writeExecutableScript(
    `${bin}/git`,
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${subcommand} ] && ` +
      `{ echo "simulated ${subcommand} failure" >&2; exit 2; }; done\n` +
      `exec "${realGit}" "$@"\n`,
  );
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
