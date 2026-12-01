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
import {
  DELIVERED_FIX_GUARD_COMMAND,
  type DeliveredFixFinding,
  type DeliveredFixGuardInput,
  type DeliveredFixGuardOutcome,
  describeDeliveredFixFindings,
} from "../lib/delivered_fix_guard.ts";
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

/** The base branch's delivered cap fix, which the merge has put back. */
const FINDING: DeliveredFixFinding = {
  kind: "restores-obsolete-value",
  path: "src/replay.ts",
  fixPath: "src/caps.ts",
  evidence: "export const REPLAY_BUDGET = 30_840;",
  value: "30840",
  fixCommits: ["0a1b2c3d4e5f Cap the safety limit (Issue #1)"],
};

const REGRESSED: DeliveredFixGuardOutcome = {
  status: "regressed",
  deliveredFiles: 1,
  overlaps: [],
  findings: [FINDING],
};

const CLEAR: DeliveredFixGuardOutcome = {
  status: "clear",
  deliveredFiles: 1,
  overlaps: [],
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

/** A replay consumer of the cap that still carries the obsolete value. */
const REPLAY_STALE = `import { SAFETY_CAP } from "./caps.ts";

export const REPLAY_BUDGET = Math.min(SAFETY_CAP, 30_840);
`;

/** A fake git answering the three commands the merge reads, and no others. */
function fakeGit(): FastCheckGit {
  return (args) => {
    if (args[0] === "diff") {
      return Promise.resolve({
        code: 0,
        stdout: "src/caps.ts\0src/replay.ts\0",
        stderr: "",
      });
    }
    if (args[0] === "rev-parse") {
      return Promise.resolve({ code: 1, stdout: "", stderr: "" });
    }
    if (args[0] === "log") {
      return Promise.resolve({
        code: 0,
        stdout: "Cap the safety limit (Issue #1)\n",
        stderr: "",
      });
    }
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

/**
 * Options whose guard answers from the input and from how many repair rounds
 * have run, so a test can make the guard follow the repair.
 */
function makeOptions(
  guard: (
    input: DeliveredFixGuardInput,
    repairRuns: number,
  ) => Promise<DeliveredFixGuardOutcome>,
) {
  const guardInputs: DeliveredFixGuardInput[] = [];
  const agentCalls: MergeConflictRepairContext[] = [];
  const options: VerifyBeforePushOptions = {
    repoDir: "/merge-tree",
    headBeforeMerge: "abc123",
    baseBranch: "main",
    mergedBaseSha: "def4560000000000000000000000000000000000",
    git: fakeGit(),
    park: () => Promise.resolve(null),
    runChecks: () => Promise.resolve(PASSED),
    checkDeliveredFixes: (input) => {
      guardInputs.push(input);
      return guard(input, agentCalls.length);
    },
    runRepairAgent: (repair) => {
      agentCalls.push(repair);
      return Promise.resolve(AGENT_OK);
    },
    logger: makeLogger(),
  };
  return { options, guardInputs, agentCalls };
}

Deno.test("verifyMergeBeforePush: a delivered fix restored by the merge spends one repair round, then passes (Issue #5691)", async () => {
  const h = makeOptions((_input, repairRuns) =>
    Promise.resolve(repairRuns === 0 ? REGRESSED : CLEAR)
  );
  assertEquals(await verifyMergeBeforePush(h.options), {
    kind: "passed",
    ran: PASSED_RAN,
    leftToCi: [],
    repairRounds: 1,
  });
  assertEquals(h.agentCalls.length, 1);
  const repair = h.agentCalls[0]!;
  assertEquals(repair.round, 1);
  assertEquals(repair.maxRounds, MERGE_FAST_CHECK_REPAIR_ROUNDS);
  assertEquals(repair.failingCommand, DELIVERED_FIX_GUARD_COMMAND);
  assertEquals(repair.output, describeDeliveredFixFindings([FINDING]));
  assertStringIncludes(repair.output, "Delivered-fix guard (Issue #5691)");
  assertStringIncludes(repair.output, "src/replay.ts");
  assertStringIncludes(repair.output, "export const REPLAY_BUDGET = 30_840;");
  assertEquals(repair.mergedCommitSubjects, [
    "Cap the safety limit (Issue #1)",
  ]);
  assertEquals(repair.mergeStaged, false);
  assertEquals(h.guardInputs.length, 2);
  for (const input of h.guardInputs) {
    assertEquals(input.sinceRef, "abc123");
    assertEquals(input.baseRef, "def4560000000000000000000000000000000000");
  }
});

Deno.test("verifyMergeBeforePush: a merge the guard clears is passed with no repair round (Issue #5691)", async () => {
  const h = makeOptions(() => Promise.resolve(CLEAR));
  assertEquals(await verifyMergeBeforePush(h.options), {
    kind: "passed",
    ran: PASSED_RAN,
    leftToCi: [],
    repairRounds: 0,
  });
  assertEquals(h.agentCalls.length, 0);
  assertEquals(h.guardInputs.length, 1);
});

Deno.test("verifyMergeBeforePush: a guard that stays regressed is refused after the repair rounds, with its evidence (Issue #5691)", async () => {
  const h = makeOptions(() => Promise.resolve(REGRESSED));
  const result = await verifyMergeBeforePush(h.options);
  assertEquals(result.kind, "refused");
  if (result.kind !== "refused") return;
  assertStringIncludes(
    result.detail,
    `${DELIVERED_FIX_GUARD_COMMAND} still fails after ${MERGE_FAST_CHECK_REPAIR_ROUNDS} repair round(s)`,
  );
  assertStringIncludes(result.detail, "Delivered-fix guard (Issue #5691)");
  assertStringIncludes(result.detail, "src/replay.ts");
  assertEquals(h.agentCalls.length, MERGE_FAST_CHECK_REPAIR_ROUNDS);
  assertEquals(h.guardInputs.length, MERGE_FAST_CHECK_REPAIR_ROUNDS + 1);
});

Deno.test("verifyMergeBeforePush: a guard that cannot run defers the push, and no repair is spent (Issue #5691)", async () => {
  const unverified: DeliveredFixGuardOutcome = {
    status: "unverified",
    detail: "git diff failed: boom",
  };
  const h = makeOptions(() => Promise.resolve(unverified));
  assertEquals(await verifyMergeBeforePush(h.options), {
    kind: "deferred",
    detail:
      `${DELIVERED_FIX_GUARD_COMMAND} could not run: git diff failed: boom`,
  });
  assertEquals(h.agentCalls.length, 0);
  assertEquals(h.guardInputs.length, 1);
});

Deno.test("verifyMergeBeforePush: the default delivered-fix guard reads the real merged tree and spends a repair round on a restored cap (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    await fixtureGit(dir, ["init", "-q"]);
    await fixtureGit(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await write(dir, { "src/caps.ts": "export const SAFETY_CAP = 30_840;\n" });
    await commit(dir, "Seed the safety cap");
    await fixtureGit(dir, ["checkout", "-q", "-b", "feature"]);
    await write(dir, {
      "src/replay.ts": REPLAY_STALE,
    });
    await commit(dir, "Add the replay budget");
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

    const agentCalls: MergeConflictRepairContext[] = [];
    const result = await verifyMergeBeforePush({
      repoDir: dir,
      headBeforeMerge,
      baseBranch: "main",
      mergedBaseSha: await head(dir, "origin/main"),
      git: realGit(dir),
      park: () => Promise.resolve(null),
      runChecks: () => Promise.resolve(PASSED),
      runRepairAgent: async (repair) => {
        agentCalls.push(repair);
        await write(dir, {
          "src/replay.ts": REPLAY_STALE.replace("30_840", "2_200"),
        });
        await commit(dir, "Use the delivered cap");
        return AGENT_OK;
      },
      logger: makeLogger(),
    });

    assertEquals(result, {
      kind: "passed",
      ran: PASSED_RAN,
      leftToCi: [],
      repairRounds: 1,
    });
    assertEquals(agentCalls.length, 1);
    const repair = agentCalls[0]!;
    assertEquals(repair.failingCommand, DELIVERED_FIX_GUARD_COMMAND);
    assertStringIncludes(repair.output, "30840");
    assertStringIncludes(repair.output, "src/replay.ts");
  });
});

Deno.test("verifyMergeBeforePush: the guard reads the base commit that was merged, not origin/<base> after it moves (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    await fixtureGit(dir, ["init", "-q"]);
    await fixtureGit(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await write(dir, { "src/caps.ts": "export const SAFETY_CAP = 30_840;\n" });
    await commit(dir, "Seed the safety cap");
    await fixtureGit(dir, ["checkout", "-q", "-b", "feature"]);
    await write(dir, { "src/feature.ts": "export const FEATURE = true;\n" });
    await commit(dir, "Add the feature");
    await fixtureGit(dir, ["checkout", "-q", "main"]);
    await write(dir, { "src/caps.ts": "export const SAFETY_CAP = 2_200;\n" });
    await commit(dir, "Cap the safety limit (Issue #1)");
    const merged = await head(dir);
    await fixtureGit(dir, ["update-ref", "refs/remotes/origin/main", merged]);
    await fixtureGit(dir, ["checkout", "-q", "feature"]);
    const headBeforeMerge = await head(dir);
    await fixtureGit(dir, ["merge", "-q", "--no-edit", "origin/main"]);

    // A fetch in the shared clone moves origin/main past the merged commit
    // while the merge is being verified.
    await fixtureGit(dir, ["checkout", "-q", "main"]);
    await write(dir, {
      "src/caps.ts":
        "export const SAFETY_CAP = 2_200;\nexport const SAFETY_FLOOR = 1_000;\n",
      "src/audit.ts": "export const AUDIT_RETENTION_DAYS = 400;\n",
    });
    await commit(dir, "Add the safety floor (Issue #2)");
    await fixtureGit(dir, [
      "update-ref",
      "refs/remotes/origin/main",
      await head(dir),
    ]);
    await fixtureGit(dir, ["checkout", "-q", "feature"]);

    const agentCalls: MergeConflictRepairContext[] = [];
    const result = await verifyMergeBeforePush({
      repoDir: dir,
      headBeforeMerge,
      baseBranch: "main",
      mergedBaseSha: merged,
      git: realGit(dir),
      park: () => Promise.resolve(null),
      runChecks: () => Promise.resolve(PASSED),
      runRepairAgent: (repair) => {
        agentCalls.push(repair);
        return Promise.resolve(AGENT_OK);
      },
      logger: makeLogger(),
    });

    assertEquals(result, {
      kind: "passed",
      ran: PASSED_RAN,
      leftToCi: [],
      repairRounds: 0,
    });
    assertEquals(agentCalls.length, 0);
  });
});
