/**
 * The PR base merge is refused, or repaired, when it restores a delivered fix
 * (Issue #5691).
 *
 * A merge whose every fast check passes still goes through the delivered-fix
 * guard before it is pushed. A regression spends a repair round exactly as a
 * failing check does, and the agent is given the guard's own evidence. A guard
 * that cannot run defers the push rather than passing it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import type { Logger, Result } from "../types.ts";
import type { MergeConflictAgentOutcome } from "../lib/merge_conflict_agent.ts";
import type { MergeConflictRepairContext } from "../lib/prompt_builder.ts";
import { DELIVERED_FIX_GUARD_COMMAND } from "../lib/delivered_fix_guard.ts";
import {
  type FastCheckGit,
  MERGE_FAST_CHECK_REPAIR_ROUNDS,
  type MergeFastChecksOutcome,
  type VerifyBeforePushOptions,
  verifyMergeBeforePush,
} from "../lib/merge_fast_checks.ts";
import {
  commit,
  git as fixtureGit,
  head,
  realGit,
  withTempDir,
  write,
} from "./support/delivered_fix_fixture.ts";

/** What the passing check ran. */
const PASSED_RAN = ["deno lint in /merge-tree/pkgs/app"];

/** A check that passes: every fast check is clean, so only the guard decides. */
const PASSED: MergeFastChecksOutcome = {
  status: "passed",
  ran: PASSED_RAN,
  leftToCi: [],
};

const AGENT_OK: Result<MergeConflictAgentOutcome> = {
  ok: true,
  value: { terminated: false },
};

function makeLogger(): Logger {
  const drop = () => {};
  return {
    info: drop,
    warn: drop,
    error: drop,
    debug: drop,
    security: drop,
    skipReason: drop,
    timing: drop,
    scanSummary: drop,
    workerSummary: drop,
  };
}

/**
 * A feature branch that has merged `main`, whose merge puts the base's
 * delivered cap back through another file. `featureFiles` is what the feature
 * adds: a file that copies the obsolete cap, or an unrelated one.
 */
async function mergedFeature(
  dir: string,
  featureFiles: Record<string, string>,
): Promise<string> {
  await fixtureGit(dir, ["init", "-q"]);
  await fixtureGit(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await write(dir, { "src/caps.ts": "export const SAFETY_CAP = 30_840;\n" });
  await commit(dir, "Seed the safety cap");
  await fixtureGit(dir, ["checkout", "-q", "-b", "feature"]);
  await write(dir, featureFiles);
  await commit(dir, "Add the feature");
  await fixtureGit(dir, ["checkout", "-q", "main"]);
  await write(dir, { "src/caps.ts": "export const SAFETY_CAP = 2_200;\n" });
  await commit(dir, "Cap the safety limit (Issue #1)");
  await fixtureGit(dir, [
    "update-ref",
    "refs/remotes/origin/main",
    await head(dir),
  ]);
  await fixtureGit(dir, ["checkout", "-q", "feature"]);
  const headBeforeMerge = await head(dir);
  await fixtureGit(dir, ["merge", "-q", "--no-edit", "main"]);
  return headBeforeMerge;
}

const OBSOLETE_FEATURE = {
  "src/replay.ts": "export const REPLAY_BUDGET = 30_840;\n",
};

/** Options for the real merged tree; the repair agent does what `repair` says. */
function realOptions(
  dir: string,
  headBeforeMerge: string,
  repair: () => Promise<void>,
  git: FastCheckGit = realGit(dir),
): { options: VerifyBeforePushOptions; repairs: MergeConflictRepairContext[] } {
  const repairs: MergeConflictRepairContext[] = [];
  return {
    repairs,
    options: {
      repoDir: dir,
      headBeforeMerge,
      baseBranch: "main",
      git,
      park: () => Promise.resolve(null),
      runChecks: () => Promise.resolve(PASSED),
      runRepairAgent: async (context) => {
        repairs.push(context);
        await repair();
        return AGENT_OK;
      },
      logger: makeLogger(),
    },
  };
}

Deno.test("verifyMergeBeforePush: the default delivered-fix guard reads the real merged tree and spends a repair round on a restored cap (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const headBeforeMerge = await mergedFeature(dir, OBSOLETE_FEATURE);
    const { options, repairs } = realOptions(dir, headBeforeMerge, async () => {
      await write(dir, {
        "src/replay.ts": "export const REPLAY_BUDGET = 2_200;\n",
      });
      await commit(dir, "Use the delivered cap");
    });

    assertEquals(await verifyMergeBeforePush(options), {
      kind: "passed",
      ran: PASSED_RAN,
      leftToCi: [],
      repairRounds: 1,
    });
    assertEquals(repairs.length, 1);
    const repair = repairs[0]!;
    assertEquals(repair.round, 1);
    assertEquals(repair.maxRounds, MERGE_FAST_CHECK_REPAIR_ROUNDS);
    assertEquals(repair.failingCommand, DELIVERED_FIX_GUARD_COMMAND);
    assertStringIncludes(repair.output, "Delivered-fix guard (Issue #5691)");
    assertStringIncludes(repair.output, "30840");
    assertStringIncludes(repair.output, "src/replay.ts");
    assertStringIncludes(repair.output, "export const REPLAY_BUDGET = 30_840;");
    assertEquals(repair.mergeStaged, false);
  });
});

Deno.test("verifyMergeBeforePush: a merge that restores no delivered fix is passed with no repair round (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const headBeforeMerge = await mergedFeature(dir, {
      "src/other.ts": "export const OTHER = 'unrelated';\n",
    });
    const { options, repairs } = realOptions(dir, headBeforeMerge, () => {
      throw new Error("no repair is wanted");
    });

    assertEquals(await verifyMergeBeforePush(options), {
      kind: "passed",
      ran: PASSED_RAN,
      leftToCi: [],
      repairRounds: 0,
    });
    assertEquals(repairs.length, 0);
  });
});

Deno.test("verifyMergeBeforePush: a restored cap the repair leaves in place is refused after the repair rounds, with its evidence (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const headBeforeMerge = await mergedFeature(dir, OBSOLETE_FEATURE);
    const { options, repairs } = realOptions(
      dir,
      headBeforeMerge,
      () => Promise.resolve(),
    );

    const result = await verifyMergeBeforePush(options);
    assertEquals(result.kind, "refused");
    if (result.kind !== "refused") return;
    assertStringIncludes(
      result.detail,
      `${DELIVERED_FIX_GUARD_COMMAND} still fails after ${MERGE_FAST_CHECK_REPAIR_ROUNDS} repair round(s)`,
    );
    assertStringIncludes(result.detail, "Delivered-fix guard (Issue #5691)");
    assertStringIncludes(result.detail, "src/replay.ts");
    assertEquals(repairs.length, MERGE_FAST_CHECK_REPAIR_ROUNDS);
  });
});

Deno.test("verifyMergeBeforePush: a guard that cannot read the merge-base defers the push, and no repair is spent (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const headBeforeMerge = await mergedFeature(dir, OBSOLETE_FEATURE);
    const real = realGit(dir);
    const { options, repairs } = realOptions(
      dir,
      headBeforeMerge,
      () => {
        throw new Error("no repair is wanted");
      },
      (args) =>
        args[0] === "merge-base"
          ? Promise.resolve({ code: 128, stdout: "", stderr: "boom" })
          : real(args),
    );

    const result = await verifyMergeBeforePush(options);
    assertEquals(result.kind, "deferred");
    if (result.kind !== "deferred") return;
    assertStringIncludes(
      result.detail,
      `${DELIVERED_FIX_GUARD_COMMAND} could not run: git merge-base failed: boom`,
    );
    assertEquals(repairs.length, 0);
  });
});
