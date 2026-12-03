/**
 * Parity revalidation against the real merged tree (Issue #5691).
 *
 * The base branch lowered the approved safety cap from 30_840 to 2_200. The
 * replay milestone copied the old budget into its own consumer and test, so
 * merging the base leaves stale expectations behind. When the guard finds the
 * branch overlaps the delivered fix, the gate is run again. Here that
 * revalidation is a real parity check: it imports the merged tree's own
 * modules and requires the replay budget to equal the delivered cap, so the
 * verdict comes from the code git left behind, not from a stub.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestone,
  CAP_FIX_STEP,
  GOOD_REPLAY_FILES,
  realGit,
  REPLAY_STEP,
  withTempDir,
  write,
} from "./support/delivered_fix_fixture.ts";
import { withDeliveredFixGuard } from "../lib/delivered_fix_guard.ts";
import type {
  MergeGateFn,
  MergeGateOutcome,
} from "../lib/milestone_merge_gate.ts";

const TYPE_CHECK_PASSED: MergeGateOutcome = {
  status: "passed",
  detail: "type check passed",
  output: "",
};

/**
 * Imports the tree's cap and replay modules and compares the two values. Each
 * test uses its own temporary directory, so no module is served from cache.
 */
function parityGate(): { gate: MergeGateFn; calls: () => number } {
  let count = 0;
  return {
    gate: async (repoDir) => {
      count += 1;
      const caps = await import(`file://${repoDir}/src/caps.ts`);
      const replay = await import(`file://${repoDir}/src/replay.ts`);
      const cap = caps.SAFETY_CAP;
      const budget = replay.REPLAY_BUDGET;
      return budget === cap
        ? { status: "passed", detail: "replay parity holds", output: "" }
        : {
          status: "failed",
          cause: "tree-check-failed",
          detail: "replay parity check failed",
          output: `REPLAY_BUDGET ${budget} != SAFETY_CAP ${cap}`,
        };
    },
    calls: () => count,
  };
}

/** The stale replay test, reconciled to the delivered cap. */
const RECONCILED_REPLAY_TEST = GOOD_REPLAY_FILES["src/replay_test.ts"];

Deno.test("a repair that clears the guard but breaks replay parity is failed by the real revalidation (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await write(dir, {
      "src/replay.ts": `import { SAFETY_CAP } from "./caps.ts";

export const REPLAY_BUDGET = SAFETY_CAP - 200;
`,
      "src/replay_test.ts": RECONCILED_REPLAY_TEST.replace("2_200", "2_000"),
    });

    const parity = parityGate();
    const verdict = await withDeliveredFixGuard(
      () => Promise.resolve(TYPE_CHECK_PASSED),
      { git: realGit(dir), sinceRef, baseRef: "main" },
      parity.gate,
    )(dir);

    assertEquals(parity.calls(), 1);
    assertEquals(verdict.status, "failed");
    assertStringIncludes(
      verdict.detail,
      "revalidated because the branch overlaps a delivered fix: replay parity check failed",
    );
    assertStringIncludes(
      verdict.output,
      "REPLAY_BUDGET 2000 != SAFETY_CAP 2200",
    );
  });
});

Deno.test("a repair that reads the delivered cap passes the real revalidation (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await write(dir, {
      "src/replay.ts": `import { SAFETY_CAP } from "./caps.ts";

export const REPLAY_BUDGET = SAFETY_CAP;
`,
      "src/replay_test.ts": RECONCILED_REPLAY_TEST,
    });

    const parity = parityGate();
    const verdict = await withDeliveredFixGuard(
      () => Promise.resolve(TYPE_CHECK_PASSED),
      { git: realGit(dir), sinceRef, baseRef: "main" },
      parity.gate,
    )(dir);

    assertEquals(parity.calls(), 1);
    assertEquals(verdict, TYPE_CHECK_PASSED);
  });
});
