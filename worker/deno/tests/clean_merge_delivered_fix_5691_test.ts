/**
 * The clean-merge seams refuse a merge that restores a delivered fix
 * (Issue #5691).
 *
 * A merge of the base that lands with no conflict can still copy an obsolete
 * value back in through another file. These tests build real git histories in
 * temp repos and drive `mergeOntoBase`, `syncFeatureBranchWithDefault` and
 * `runDeclinedRebasePass` over them, so what is asserted is what git leaves
 * behind: the branch tip, and whether the base is an ancestor of it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestoneHistory,
  CAP_FIX_STEP,
  CAP_FIXED,
  CAP_SEED,
  CAPS_TEST_SEED,
  commit,
  FEATURE_ONLY_STEP,
  git,
  GOOD_REPLAY_FILES,
  head,
  REPLAY_STEP,
  withTempDir,
  write,
} from "./support/delivered_fix_fixture.ts";
import {
  NO_HOST_GIT_CONFIG,
  runShieldedGit,
} from "./support/no_host_git_config.ts";
import { mergeOntoBase } from "../lib/pr_raise_sync.ts";
import {
  ensurePrMergeable,
  syncFeatureBranchWithDefault,
} from "../lib/git_pull.ts";
import {
  buildRebasePassPrompt,
  runDeclinedRebasePass,
} from "../lib/branch_conflict_pass.ts";
import {
  checkDeliveredFixes,
  DELIVERED_FIX_GUARD_COMMAND,
  DELIVERED_FIX_REPAIR_RULE,
  type DeliveredFixGuardInput,
  type DeliveredFixGuardOutcome,
  describeDeliveredFixFindings,
} from "../lib/delivered_fix_guard.ts";

const BRANCH = "milestone/replay";

/** Identity and hooks for the merges production makes with its own argv. */
async function configureRepo(dir: string): Promise<void> {
  await git(dir, ["config", "user.name", "t"]);
  await git(dir, ["config", "user.email", "t@example.com"]);
  await git(dir, ["config", "core.hooksPath", "/dev/null"]);
}

/** Whether `ancestor` is an ancestor of HEAD, read from git's exit code. */
async function isAncestorOfHead(
  dir: string,
  ancestor: string,
): Promise<boolean> {
  const result = await runShieldedGit(
    ["merge-base", "--is-ancestor", ancestor, "HEAD"],
    { cwd: dir },
  );
  assert(result.ok, "git merge-base could not run");
  return result.value.code === 0;
}

Deno.test("mergeOntoBase undoes a clean merge that copies the obsolete budget back, and names the evidence", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestoneHistory(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
    ]);
    await configureRepo(dir);

    const result = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
    });

    assert(!result.ok, "a merge restoring the obsolete cap must not be kept");
    assertStringIncludes(result.error.message, "30840");
    assertStringIncludes(result.error.message, "src/replay.ts");
    assertStringIncludes(result.error.message, "was undone");
    assertEquals(await head(dir), sinceRef);
    assertEquals(await isAncestorOfHead(dir, "main"), false);
  });
});

Deno.test("mergeOntoBase keeps a merge of an independent feature, and the feature survives", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestoneHistory(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);
    await configureRepo(dir);

    const result = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
    });

    assert(result.ok, "an independent feature merges");
    assert((await head(dir)) !== sinceRef, "a merge commit was made");
    assertEquals(await isAncestorOfHead(dir, "main"), true);
    assertEquals(await isAncestorOfHead(dir, sinceRef), true);
    assertEquals(
      await Deno.readTextFile(`${dir}/src/feature.ts`),
      "export const FEATURE_ENABLED = true;\n",
    );
    assertEquals(await Deno.readTextFile(`${dir}/src/caps.ts`), CAP_FIXED);
  });
});

Deno.test("mergeOntoBase keeps a merge when the base later restored the value in an approved replacement", async () => {
  await withTempDir(async (dir) => {
    await buildMilestoneHistory(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
      {
        onMain: true,
        subject: "Restore the replay budget (Issue #2)",
        files: { "src/caps.ts": CAP_SEED, "src/caps_test.ts": CAPS_TEST_SEED },
      },
    ]);
    await configureRepo(dir);

    const result = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
    });

    assert(result.ok, "the approved replacement supersedes the earlier fix");
    assertEquals(await isAncestorOfHead(dir, "main"), true);
    assertEquals(await Deno.readTextFile(`${dir}/src/caps.ts`), CAP_SEED);
  });
});

Deno.test("mergeOntoBase fails closed and undoes the merge when the guard could not run", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestoneHistory(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);
    await configureRepo(dir);

    const result = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
      checkDeliveredFixes: () =>
        Promise.resolve({ status: "unverified", detail: "git exploded" }),
    });

    assert(!result.ok, "an unchecked merge is not kept");
    assertStringIncludes(result.error.message, "could not run");
    assertStringIncludes(result.error.message, "git exploded");
    assertEquals(await head(dir), sinceRef);
    assertEquals(await isAncestorOfHead(dir, "main"), false);
  });
});

Deno.test("mergeOntoBase refuses to merge when the tip of the branch cannot be read", async () => {
  const calls: string[][] = [];
  const result = await mergeOntoBase({
    branch: BRANCH,
    baseRef: "origin/main",
    runGit: (args) => {
      calls.push(args);
      const code = args[0] === "rev-parse" ? 128 : 0;
      return Promise.resolve({
        ok: true as const,
        value: { code, stdout: "", stderr: "fatal: no HEAD" },
      });
    },
  });

  assert(!result.ok);
  assertStringIncludes(
    result.error.message,
    `could not read the tip of '${BRANCH}' before merging`,
  );
  assertEquals(calls.some((c) => c[0] === "merge"), false);
});

Deno.test("syncFeatureBranchWithDefault undoes a clean merge that restores the obsolete budget", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestoneHistory(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
    ]);
    await configureRepo(dir);

    const result = await syncFeatureBranchWithDefault(BRANCH, "main", {
      cwd: dir,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(!result.ok, "the merge restoring the obsolete cap must fail");
    assertStringIncludes(result.error.message, "was undone");
    assertStringIncludes(result.error.message, "30840");
    assertStringIncludes(result.error.message, "src/replay.ts");
    assert(
      !result.error.message.includes("conflicts with"),
      "a delivered-fix refusal is not reported as a conflict",
    );
    assertEquals(await head(dir), sinceRef);
    assertEquals(await isAncestorOfHead(dir, "main"), false);
  });
});

/**
 * Builds the history in `<dir>/work` with the head branch renamed to the
 * feature branch `FEATURE_BRANCH`, and a bare `<dir>/origin.git` holding
 * `main` and that branch. Returns both paths and the pre-merge tip.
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
  await git(work, ["branch", "-m", BRANCH, FEATURE_BRANCH]);
  await configureRepo(work);
  await git(origin, ["init", "-q", "--bare"]);
  await git(work, ["remote", "add", "origin", origin]);
  await git(work, ["push", "-q", "origin", "main", FEATURE_BRANCH]);
  return { work, origin, sinceRef };
}

const FEATURE_BRANCH = "issue-7-replay";
const ORIGIN_BRANCH_REF = `refs/heads/${FEATURE_BRANCH}`;

Deno.test("ensurePrMergeable undoes a feature PR's pre-merge clean merge that restores the obsolete budget through another file", async () => {
  await withTempDir(async (dir) => {
    const { work, origin, sinceRef } = await prepareFeaturePrWithOrigin(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
    ]);

    const result = await ensurePrMergeable("o/r", 1, FEATURE_BRANCH, "main", {
      cwd: work,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(!result.ok, "the merge restoring the obsolete cap must fail");
    assertStringIncludes(result.error.message, "was undone");
    assertStringIncludes(result.error.message, "30840");
    assertStringIncludes(result.error.message, "src/replay.ts");
    assert(
      !result.error.message.includes("conflicts with"),
      "a delivered-fix refusal is not reported as a conflict",
    );
    assertEquals(await head(work), sinceRef);
    assertEquals(await isAncestorOfHead(work, "main"), false);
    assertEquals(
      (await git(origin, ["rev-parse", ORIGIN_BRANCH_REF])).trim(),
      sinceRef,
    );
  });
});

Deno.test("ensurePrMergeable merges and pushes a feature PR that overlaps no delivered fix", async () => {
  await withTempDir(async (dir) => {
    const { work, origin, sinceRef } = await prepareFeaturePrWithOrigin(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);

    const result = await ensurePrMergeable("o/r", 1, FEATURE_BRANCH, "main", {
      cwd: work,
      env: NO_HOST_GIT_CONFIG,
    });

    assert(
      result.ok,
      "an independent feature PR merges: " +
        (result.ok ? "" : result.error.message),
    );
    const merged = await head(work);
    assertEquals(await isAncestorOfHead(work, "main"), true);
    const pushed = (await git(origin, ["rev-parse", ORIGIN_BRANCH_REF])).trim();
    assertEquals(pushed, merged);
    assert(pushed !== sinceRef, "the merge was pushed");
    assertEquals(
      await Deno.readTextFile(`${work}/src/feature.ts`),
      "export const FEATURE_ENABLED = true;\n",
    );
    assertEquals(await Deno.readTextFile(`${work}/src/caps.ts`), CAP_FIXED);
  });
});

/** The pre-attempt tip, with `origin/main` set to the base the pass merges. */
async function prepareRebasePass(dir: string): Promise<string> {
  const tip = await buildMilestoneHistory(dir, [REPLAY_STEP, CAP_FIX_STEP]);
  await configureRepo(dir);
  await git(dir, ["update-ref", "refs/remotes/origin/main", "main"]);
  return tip;
}

Deno.test("runDeclinedRebasePass restores the branch when the agent's repair puts the obsolete cap back", async () => {
  await withTempDir(async (dir) => {
    const tip = await prepareRebasePass(dir);

    const outcome = await runDeclinedRebasePass({
      branch: BRANCH,
      baseBranch: "main",
      detail: "'milestone/replay' is 1 commit(s) behind 'origin/main'",
      runGit: runShieldedGit,
      cwd: dir,
      runAgentFn: async () => {
        await git(dir, ["merge", "-q", "--no-edit", "origin/main"]);
        await write(dir, { "src/caps.ts": CAP_SEED });
        await commit(dir, "Put the cap back");
        return { ok: true as const, value: {} };
      },
    });

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(outcome.detail, "30840");
    assertStringIncludes(outcome.detail, "restored behaviour 'origin/main'");
    assertEquals(await head(dir), tip);
    assertEquals(await isAncestorOfHead(dir, "main"), false);
    assertStringIncludes(
      outcome.comment,
      "restores behaviour the base delivered, so it was left undone",
    );
    assert(
      !outcome.comment.includes("merge-conflict ladder"),
      "the ladder never picks up a delivered-fix finding",
    );
  });
});

Deno.test("runDeclinedRebasePass resolves when the agent reconciles the stale file to the delivered cap, and runs the guard", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const guardCalls: DeliveredFixGuardOutcome["status"][] = [];

    const outcome = await runDeclinedRebasePass({
      branch: BRANCH,
      baseBranch: "main",
      detail: "'milestone/replay' is 1 commit(s) behind 'origin/main'",
      runGit: runShieldedGit,
      cwd: dir,
      checkDeliveredFixes: async (input: DeliveredFixGuardInput) => {
        const verdict = await checkDeliveredFixes(input);
        guardCalls.push(verdict.status);
        return verdict;
      },
      runAgentFn: async () => {
        await git(dir, ["merge", "-q", "--no-edit", "origin/main"]);
        await write(dir, GOOD_REPLAY_FILES);
        await commit(dir, "Reconcile the replay budget to the delivered cap");
        return { ok: true as const, value: {} };
      },
    });

    assertEquals(outcome.kind, "resolved");
    assertEquals(guardCalls, ["clear"]);
    assertEquals(await Deno.readTextFile(`${dir}/src/caps.ts`), CAP_FIXED);
    assertEquals(await isAncestorOfHead(dir, "main"), true);
  });
});

Deno.test("runDeclinedRebasePass restores the branch when the guard could not run", async () => {
  await withTempDir(async (dir) => {
    const tip = await prepareRebasePass(dir);

    const outcome = await runDeclinedRebasePass({
      branch: BRANCH,
      baseBranch: "main",
      detail: "'milestone/replay' is 1 commit(s) behind 'origin/main'",
      runGit: runShieldedGit,
      cwd: dir,
      checkDeliveredFixes: () =>
        Promise.resolve({ status: "unverified", detail: "git exploded" }),
      runAgentFn: async () => {
        await git(dir, ["merge", "-q", "--no-edit", "origin/main"]);
        await write(dir, GOOD_REPLAY_FILES);
        await commit(dir, "Reconcile the replay budget");
        return { ok: true as const, value: {} };
      },
    });

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(outcome.detail, "could not be checked");
    assertStringIncludes(outcome.detail, "git exploded");
    assertEquals(await head(dir), tip);
  });
});

Deno.test("buildRebasePassPrompt carries the delivered-fix repair rule", () => {
  const prompt = buildRebasePassPrompt({
    branch: BRANCH,
    baseRef: "origin/main",
    detail: "declined",
  });
  assertStringIncludes(prompt, `- ${DELIVERED_FIX_REPAIR_RULE}`);
});

/** Runs the pass so the deadline hands it off before any agent runs. */
function handOffByDeadline(dir: string, detail: string) {
  const now = Date.now();
  return runDeclinedRebasePass({
    branch: BRANCH,
    baseBranch: "main",
    detail,
    runGit: runShieldedGit,
    cwd: dir,
    deadlineEpochMs: now,
    now: () => now,
    runAgentFn: () => {
      throw new Error("the agent must not run past the deadline");
    },
  });
}

Deno.test("a decline from a real mergeOntoBase refusal is handed off with the pre-merge gate line, not the ladder line", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const refused = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
    });
    assert(!refused.ok, "the merge restoring the obsolete cap is refused");

    const outcome = await handOffByDeadline(dir, refused.error.message);

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(outcome.detail, "none was attempted");
    assertStringIncludes(
      outcome.comment,
      "restores behaviour the base delivered, so it was left undone",
    );
    assert(!outcome.comment.includes("merge-conflict ladder"));
  });
});

Deno.test("a decline carrying the guard's description is handed off with the pre-merge gate line", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const outcome = await handOffByDeadline(
      dir,
      `merging 'origin/main' into '${BRANCH}' was undone: ${
        describeDeliveredFixFindings([])
      }`,
    );

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(
      outcome.comment,
      "restores behaviour the base delivered, so it was left undone",
    );
    assert(!outcome.comment.includes("merge-conflict ladder"));
  });
});

Deno.test("an ordinary conflict decline is handed off with the ladder line", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const outcome = await handOffByDeadline(
      dir,
      "merging 'origin/main' into 'milestone/replay' conflicts with it",
    );

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(
      outcome.comment,
      "The merge-conflict ladder owns this PR",
    );
    assert(!outcome.comment.includes("restores behaviour the base delivered"));
  });
});

Deno.test("a conflict decline that quotes the guard's name elsewhere keeps the ladder line", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const outcome = await handOffByDeadline(
      dir,
      `merging 'origin/main' into '${BRANCH}' conflicts with it: ` +
        `CONFLICT (content): Merge conflict in notes/${DELIVERED_FIX_GUARD_COMMAND}.md`,
    );

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(
      outcome.comment,
      "The merge-conflict ladder owns this PR",
    );
    assert(!outcome.comment.includes("restores behaviour the base delivered"));
  });
});

Deno.test("a could-not-run decline from the guard is handed off with the pre-merge gate line", async () => {
  await withTempDir(async (dir) => {
    await prepareRebasePass(dir);
    const outcome = await handOffByDeadline(
      dir,
      `merging 'origin/main' into '${BRANCH}' was undone: ` +
        `${DELIVERED_FIX_GUARD_COMMAND} could not run: git exploded`,
    );

    assertEquals(outcome.kind, "handed-off");
    if (outcome.kind !== "handed-off") return;
    assertStringIncludes(
      outcome.comment,
      "restores behaviour the base delivered, so it was left undone",
    );
    assert(!outcome.comment.includes("merge-conflict ladder"));
  });
});
