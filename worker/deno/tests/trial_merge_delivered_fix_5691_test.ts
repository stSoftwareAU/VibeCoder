/**
 * `trialMergeDeliveredFixCheck` trial-merges a PR's base into its head in a
 * real clone and checks the result with the delivered-fix guard, without
 * pushing and without leaving the merge checked out (Issue #5691).
 *
 * These tests build a bare origin and a clone with real git histories, so
 * what is asserted is what git leaves behind: HEAD, the local branch ref and
 * the branch on origin.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestoneHistory,
  CAP_FIX_STEP,
  FEATURE_ONLY_STEP,
  git,
  head,
  REPLAY_STEP,
  withTempDir,
} from "./support/delivered_fix_fixture.ts";
import { NO_HOST_GIT_CONFIG } from "./support/no_host_git_config.ts";
import { trialMergeDeliveredFixCheck } from "../lib/git_pull.ts";

const MILESTONE = "milestone/replay";
const FEATURE_BRANCH = "issue-7-replay";
const LOCAL_BRANCH_REF = `refs/heads/${FEATURE_BRANCH}`;

/**
 * Builds the history in `<dir>/work` with the head branch renamed to
 * `FEATURE_BRANCH`, and a bare `<dir>/origin.git` holding `main` and that
 * branch. Returns both paths and the branch tip before any trial.
 */
async function prepareFeaturePrWithOrigin(
  dir: string,
  steps: Parameters<typeof buildMilestoneHistory>[1],
): Promise<{ work: string; origin: string; sinceRef: string }> {
  const work = `${dir}/work`;
  const origin = `${dir}/origin.git`;
  await Deno.mkdir(work);
  await Deno.mkdir(origin);
  const sinceRef = await buildMilestoneHistory(work, steps);
  await git(work, ["branch", "-m", MILESTONE, FEATURE_BRANCH]);
  await git(work, ["config", "user.name", "t"]);
  await git(work, ["config", "user.email", "t@example.com"]);
  await git(work, ["config", "core.hooksPath", "/dev/null"]);
  await git(origin, ["init", "-q", "--bare"]);
  await git(work, ["remote", "add", "origin", origin]);
  await git(work, ["push", "-q", "origin", "main", FEATURE_BRANCH]);
  return { work, origin, sinceRef };
}

async function refSha(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, ["rev-parse", ref])).trim();
}

Deno.test("trialMergeDeliveredFixCheck refuses a branch that copies the obsolete budget back through another file, and pushes nothing", async () => {
  await withTempDir(async (dir) => {
    const { work, origin, sinceRef } = await prepareFeaturePrWithOrigin(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
    ]);
    const originMain = await refSha(origin, "refs/heads/main");

    const result = await trialMergeDeliveredFixCheck(FEATURE_BRANCH, "main", {
      cwd: work,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(!result.ok, "a trial restoring the obsolete cap must be refused");
    assertStringIncludes(result.detail, "Delivered-fix guard");
    assertStringIncludes(result.detail, "30840");
    assertStringIncludes(result.detail, "src/replay.ts");
    assertEquals(result.ok ? undefined : result.conflicted, undefined);
    assertEquals(await head(work), sinceRef);
    assertEquals(await refSha(work, LOCAL_BRANCH_REF), sinceRef);
    assertEquals(
      await refSha(origin, `refs/heads/${FEATURE_BRANCH}`),
      sinceRef,
    );
    assertEquals(await refSha(origin, "refs/heads/main"), originMain);
  });
});

Deno.test("trialMergeDeliveredFixCheck clears an independent feature branch, pushes nothing and leaves HEAD at the pre-trial commit", async () => {
  await withTempDir(async (dir) => {
    const { work, origin, sinceRef } = await prepareFeaturePrWithOrigin(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);

    const result = await trialMergeDeliveredFixCheck(FEATURE_BRANCH, "main", {
      cwd: work,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(
      result.ok,
      "an independent feature clears the trial: " +
        (result.ok ? "" : result.detail),
    );
    assertEquals(await head(work), sinceRef);
    assertEquals(await refSha(work, LOCAL_BRANCH_REF), sinceRef);
    assertEquals(
      await refSha(origin, `refs/heads/${FEATURE_BRANCH}`),
      sinceRef,
    );
    const status = await git(work, ["status", "--porcelain"]);
    assertEquals(status.trim(), "", "the working tree is back at the tip");
  });
});

Deno.test("trialMergeDeliveredFixCheck refuses an option-shaped branch name before any git runs", async () => {
  await withTempDir(async (dir) => {
    const { work, sinceRef } = await prepareFeaturePrWithOrigin(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);
    const reflogBefore = await git(work, ["reflog", "show", "HEAD"]);

    const result = await trialMergeDeliveredFixCheck(
      "--upload-pack=x",
      "main",
      { cwd: work, env: NO_HOST_GIT_CONFIG },
    );

    assert(!result.ok, "an option-shaped branch name is refused");
    assertStringIncludes(result.detail, "Refusing to run git");
    assertStringIncludes(result.detail, "--upload-pack=x");
    assertEquals(await head(work), sinceRef);
    assertEquals(await git(work, ["reflog", "show", "HEAD"]), reflogBefore);
  });
});

Deno.test("trialMergeDeliveredFixCheck reports a conflicting merge as conflicted and leaves HEAD at the pre-trial commit with no merge in progress", async () => {
  await withTempDir(async (dir) => {
    const { work } = await prepareFeaturePrWithOrigin(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);
    // Both sides change the same new file differently.
    const sides: [string, string][] = [
      [FEATURE_BRANCH, "head\n"],
      ["main", "base\n"],
    ];
    for (const [branch, text] of sides) {
      await git(work, ["checkout", "-q", branch]);
      await Deno.writeTextFile(`${work}/clash.txt`, text);
      await git(work, ["add", "clash.txt"]);
      await git(work, ["commit", "-q", "-m", `clash on ${branch}`]);
    }
    await git(work, ["push", "-q", "origin", "main", FEATURE_BRANCH]);
    const featureTip = await refSha(work, LOCAL_BRANCH_REF);

    const result = await trialMergeDeliveredFixCheck(FEATURE_BRANCH, "main", {
      cwd: work,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(!result.ok, "a conflicting trial merge must be refused");
    assertStringIncludes(result.detail, "conflicted");
    assertEquals(result.ok ? undefined : result.conflicted, true);
    assertEquals(await head(work), featureTip);
    const mergeHead = await new Deno.Command("git", {
      args: ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
      cwd: work,
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(mergeHead.code, 1, "no merge is left in progress");
  });
});
