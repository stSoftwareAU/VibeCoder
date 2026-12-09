/**
 * The delivered-fix guard (Issue #5691).
 *
 * A milestone branch that merges the base branch can pull a delivered fix back
 * to an obsolete value with no conflict at all: a clean merge in another file,
 * or a stale test that still expects the old number, is enough. These tests
 * build real git histories and run the guard against them, so the behaviour
 * under test is what git leaves behind. The gate wrapper is driven with stub
 * gates, since only the guard's verdict varies between the cases.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestone,
  CAP_FIX_STEP,
  CAP_FIXED,
  CAP_SEED,
  CAP_SEED_FILES,
  CAPS_TEST_SEED,
  FEATURE_ONLY_STEP,
  git,
  GOOD_REPLAY_FILES,
  realGit,
  REPLAY_FILES,
  REPLAY_STEP,
  withTempDir,
  write,
} from "./support/delivered_fix_fixture.ts";
import {
  checkDeliveredFixes,
  DELIVERED_FIX_GUARD_COMMAND,
  type DeliveredFixFinding,
  type DeliveredFixGit,
  type DeliveredFixGuardOutcome,
  describeDeliveredFixFindings,
  undoMergeThatRegressesDeliveredFixes,
  withDeliveredFixGuard,
} from "../lib/delivered_fix_guard.ts";
import type {
  MergeGateFn,
  MergeGateOutcome,
} from "../lib/milestone_merge_gate.ts";

/** A runner whose `merge-base` fails the way git does on an unknown ref. */
function gitWithFailingMergeBase(cwd: string): DeliveredFixGit {
  const real = realGit(cwd);
  return (args) =>
    args[0] === "merge-base"
      ? Promise.resolve({
        code: 128,
        stdout: "",
        stderr: "fatal: Not a valid object name nope\n",
      })
      : real(args);
}

type Status = DeliveredFixGuardOutcome["status"];

/** Asserts the outcome's status and narrows it, so its fields can be read. */
function expectStatus<S extends Status>(
  outcome: DeliveredFixGuardOutcome,
  status: S,
): Extract<DeliveredFixGuardOutcome, { status: S }> {
  assertEquals(
    outcome.status,
    status,
    `guard outcome: ${JSON.stringify(outcome)}`,
  );
  return outcome as Extract<DeliveredFixGuardOutcome, { status: S }>;
}

function findingOf(
  findings: readonly DeliveredFixFinding[],
  kind: DeliveredFixFinding["kind"],
  path: string,
): DeliveredFixFinding {
  const found = findings.find((f) => f.kind === kind && f.path === path);
  assert(
    found !== undefined,
    `no ${kind} finding on ${path}: ${JSON.stringify(findings)}`,
  );
  return found;
}

const PASSED: MergeGateOutcome = {
  status: "passed",
  detail: "type check passed",
  output: "",
};

/** A stub gate that counts its calls, so a test can see whether it ran. */
function stubGate(outcome: MergeGateOutcome): {
  gate: MergeGateFn;
  calls: () => number;
} {
  let count = 0;
  return {
    gate: () => {
      count += 1;
      return Promise.resolve(outcome);
    },
    calls: () => count,
  };
}

Deno.test("a stale milestone after a delivered cap restores the obsolete value and its test", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );

    assertEquals(outcome.deliveredFiles, 2);
    const replay = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/replay.ts",
    );
    assertEquals(replay.value, "30840");
    assertEquals(replay.fixPath, "src/caps.ts");
    assertStringIncludes(
      replay.fixCommits[0] ?? "",
      "Cap the safety limit (Issue #1)",
    );

    const staleTest = findingOf(
      outcome.findings,
      "stale-test-expectation",
      "src/replay_test.ts",
    );
    assertEquals(staleTest.value, "30840");
    assert(
      outcome.overlaps.some((o) =>
        o.reason === "obsolete-value" && o.via === "src/replay.ts"
      ),
    );
  });
});

Deno.test("a bad repair that restores the delivered cap stays regressed with a dropped line", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await Deno.writeTextFile(`${dir}/src/caps.ts`, CAP_SEED);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    findingOf(outcome.findings, "restores-obsolete-value", "src/caps.ts");
    const dropped = findingOf(
      outcome.findings,
      "drops-delivered-line",
      "src/caps.ts",
    );
    assertEquals(dropped.evidence, "export const SAFETY_CAP = 2_200;");
  });
});

Deno.test("a reconciliation that rewrites a delivered line into new code is clear", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: true,
          subject: "Pick the main impl (Issue #4)",
          files: { "lib/rival.ts": "const impl = 'main';\n" },
        },
      ],
      { ...CAP_SEED_FILES, "lib/rival.ts": "const impl = 'seed';\n" },
    );
    await Deno.writeTextFile(`${dir}/lib/rival.ts`, "const impl = both();\n");

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assert(
      !outcome.overlaps.some((o) => o.reason === "obsolete-value"),
    );
  });
});

Deno.test("a pure deletion of a delivered non-numeric line is regressed with a dropped line", async () => {
  await withTempDir(async (dir) => {
    const guard = 'if (amount > cap) throw new Error("over cap");';
    const sinceRef = await buildMilestone(
      dir,
      [{
        onMain: true,
        subject: "Guard the amount (Issue #5)",
        files: { "lib/check.ts": `const cap = limit();\n${guard}\nrun();\n` },
      }],
      { ...CAP_SEED_FILES, "lib/check.ts": "const cap = limit();\nrun();\n" },
    );
    await Deno.writeTextFile(
      `${dir}/lib/check.ts`,
      "const cap = limit();\nrun();\n",
    );

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const dropped = findingOf(
      outcome.findings,
      "drops-delivered-line",
      "lib/check.ts",
    );
    assertEquals(dropped.evidence, guard);
  });
});

/**
 * Runs the guard over a merged tree whose `path` the branch then rewrote to
 * `result`: `main` delivered `fixed` over `seed`, and the branch never touched
 * the file before the merge.
 */
async function guardRewrittenFile(
  seed: string,
  fixed: string,
  result: string,
): Promise<DeliveredFixGuardOutcome> {
  const path = "lib/launch.ts";
  let outcome: DeliveredFixGuardOutcome | undefined;
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [{
        onMain: true,
        subject: "Deliver the binding (Issue #5)",
        files: { [path]: fixed },
      }],
      { ...CAP_SEED_FILES, [path]: seed },
    );
    await Deno.writeTextFile(`${dir}/${path}`, result);
    outcome = await checkDeliveredFixes({
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    });
  });
  return outcome!;
}

Deno.test("removing a delivered local binding together with its consumer is a reconciliation, not a drop", async () => {
  const seed = "function start(deps: Deps) {\n  const session = begin();\n" +
    "  run(session);\n}\n";
  const fixed = "function start(deps: Deps) {\n" +
    '  const home = (deps.env ?? Deno.env.get)("HOME");\n' +
    "  const session = begin();\n  run(session, home);\n}\n";
  const replaced =
    "function start(deps: Deps) {\n  const session = begin();\n" +
    "  launchInContainer(session);\n}\n";
  expectStatus(await guardRewrittenFile(seed, fixed, replaced), "clear");
});

Deno.test("dropping a delivered local binding while its consumer stays is still a dropped line", async () => {
  const seed = "function start(deps: Deps) {\n  const session = begin();\n" +
    "  run(session);\n}\n";
  const fixed = "function start(deps: Deps) {\n" +
    '  const home = (deps.env ?? Deno.env.get)("HOME");\n' +
    "  const session = begin();\n  run(session, home);\n}\n";
  const dropped = "function start(deps: Deps) {\n  const session = begin();\n" +
    "  run(session, home);\n}\n";
  const outcome = expectStatus(
    await guardRewrittenFile(seed, fixed, dropped),
    "regressed",
  );
  assertEquals(
    findingOf(outcome.findings, "drops-delivered-line", "lib/launch.ts")
      .evidence,
    'const home = (deps.env ?? Deno.env.get)("HOME");',
  );
});

Deno.test("removing a delivered import when its call is replaced is a reconciliation, not a drop", async () => {
  const seed = 'import { begin } from "./begin.ts";\n\n' +
    "export function start(job: Job) {\n  if (check(job)) return;\n" +
    "  begin(job);\n}\n";
  const fixed = 'import { begin } from "./begin.ts";\n' +
    'import { deferralSkips } from "./defer.ts";\n\n' +
    "export function start(job: Job) {\n  if (deferralSkips(job)) return;\n" +
    "  begin(job);\n}\n";
  const replaced = 'import { begin } from "./begin.ts";\n\n' +
    "export function start(job: Job) {\n" +
    '  if (job.mode === "defer") return;\n  begin(job);\n}\n';
  expectStatus(await guardRewrittenFile(seed, fixed, replaced), "clear");
});

Deno.test("dropping a delivered import while its call stays is still a dropped line", async () => {
  const seed = 'import { begin } from "./begin.ts";\n\n' +
    "export function start(job: Job) {\n  if (check(job)) return;\n" +
    "  begin(job);\n}\n";
  const fixed = 'import { begin } from "./begin.ts";\n' +
    'import { deferralSkips } from "./defer.ts";\n\n' +
    "export function start(job: Job) {\n  if (deferralSkips(job)) return;\n" +
    "  begin(job);\n}\n";
  const dropped = 'import { begin } from "./begin.ts";\n\n' +
    "export function start(job: Job) {\n  if (deferralSkips(job)) return;\n" +
    "  begin(job);\n}\n";
  const outcome = expectStatus(
    await guardRewrittenFile(seed, fixed, dropped),
    "regressed",
  );
  assertEquals(
    findingOf(outcome.findings, "drops-delivered-line", "lib/launch.ts")
      .evidence,
    'import { deferralSkips } from "./defer.ts";',
  );
});

Deno.test("removing a delivered constant together with the loop that read it is a reconciliation, not a drop", async () => {
  const seed = 'const PROMPTS = ["pr_feedback", "legacy"] as const;\n\n' +
    "for (const name of PROMPTS) {\n  check(name);\n}\n\nexport const DONE = 1;\n";
  const fixed = 'const PROMPTS = ["pr_feedback"] as const;\n\n' +
    "for (const name of PROMPTS) {\n  check(name);\n}\n\nexport const DONE = 1;\n";
  const removed = "export const DONE = 1;\n";
  expectStatus(await guardRewrittenFile(seed, fixed, removed), "clear");
});

Deno.test("a restore of a pre-fix non-numeric line is a dropped line", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [{
        onMain: true,
        subject: "Guard the mode (Issue #6)",
        files: { "lib/mode.ts": 'const mode = "guarded";\n' },
      }],
      { ...CAP_SEED_FILES, "lib/mode.ts": 'const mode = "strict";\n' },
    );
    await Deno.writeTextFile(`${dir}/lib/mode.ts`, 'const mode = "strict";\n');

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const dropped = findingOf(
      outcome.findings,
      "drops-delivered-line",
      "lib/mode.ts",
    );
    assertEquals(dropped.evidence, 'const mode = "guarded";');
  });
});

Deno.test("a good repair clears the guard, and the branch is reported as affected", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await git(dir, ["checkout", "-q", "--", "src/caps.ts"]);
    await write(dir, GOOD_REPLAY_FILES);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assert(outcome.overlaps.length > 0);
    assert(
      outcome.overlaps.some((o) =>
        o.reason === "dependency" && o.via === "src/replay.ts"
      ),
    );
    assertEquals(
      await Deno.readTextFile(`${dir}/src/caps.ts`),
      CAP_FIXED,
    );
    assertEquals(
      await Deno.readTextFile(`${dir}/src/feature.ts`),
      "export const FEATURE_ENABLED = true;\n",
    );
  });
});

Deno.test("a clean merge restoring the obsolete value through another file is regressed", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the order limit",
        files: {
          "src/orders.ts": `export function checkOrder(amount: number): void {
  if (amount > 30840) throw new Error("over budget");
}
`,
        },
      },
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const orders = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/orders.ts",
    );
    assertEquals(orders.value, "30840");
  });
});

Deno.test("a non-ASCII path is parsed, so a branch restating the delivered value is regressed", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Add the order limit",
          files: { "src/orders.ts": "export const ORDER_CAP = 30_840;\n" },
        },
        {
          onMain: true,
          subject: "Cap the naive limit (Issue #3)",
          files: { "src/naïve.ts": "export const NAIVE_CAP = 2_200;\n" },
        },
      ],
      { "src/naïve.ts": "export const NAIVE_CAP = 30_840;\n" },
    );

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(outcome.deliveredFiles, 1);
    const orders = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/orders.ts",
    );
    assertEquals(orders.value, "30840");
    assertEquals(orders.fixPath, "src/naïve.ts");
  });
});

Deno.test("an independent branch is clear with no overlaps", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals(outcome.deliveredFiles, 2);
    assertEquals(outcome.overlaps, []);
  });
});

Deno.test("an approved replacement on the base supersedes the earlier fix", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      REPLAY_STEP,
      CAP_FIX_STEP,
      {
        onMain: true,
        subject: "Restore the replay budget (Issue #2)",
        files: { "src/caps.ts": CAP_SEED, "src/caps_test.ts": CAPS_TEST_SEED },
      },
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals(outcome.deliveredFiles, 0);
  });
});

Deno.test("a priority subject and a later author date do not authorise restoring a delivered fix", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      CAP_FIX_STEP,
      {
        onMain: false,
        subject: "Top-priority: restore the replay budget",
        date: "2026-06-01T09:00:00Z",
        files: REPLAY_FILES,
      },
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    findingOf(outcome.findings, "restores-obsolete-value", "src/replay.ts");
  });
});

Deno.test("no fixes delivered is clear with zero delivered files", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals(outcome.deliveredFiles, 0);
    assertEquals(outcome.overlaps, []);
  });
});

Deno.test("a failed merge-base is unverified and names git's first stderr line", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: gitWithFailingMergeBase(dir),
        sinceRef,
        baseRef: "main",
      }),
      "unverified",
    );
    assertStringIncludes(outcome.detail, "merge-base");
    assertStringIncludes(outcome.detail, "Not a valid object name");
  });
});

Deno.test("an empty or option-shaped ref is refused without running git", async () => {
  const calls: string[][] = [];
  const recording: DeliveredFixGit = (args) => {
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };

  for (const sinceRef of ["--output=x", ""]) {
    const outcome = expectStatus(
      await checkDeliveredFixes({ git: recording, sinceRef, baseRef: "main" }),
      "unverified",
    );
    assert(outcome.detail.length > 0);
  }
  const optionBase = expectStatus(
    await checkDeliveredFixes({
      git: recording,
      sinceRef: "main",
      baseRef: "--output=x",
    }),
    "unverified",
  );
  assert(optionBase.detail.length > 0);
  assertEquals(calls, []);
});

Deno.test("withDeliveredFixGuard fails a regressed tree with the evidence and the gate output", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    const gate = stubGate(PASSED);
    const guarded = withDeliveredFixGuard(gate.gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    });

    const verdict = await guarded(dir);
    assertEquals(verdict.status, "failed");
    assertEquals(verdict.cause, "tree-check-failed");
    assertStringIncludes(verdict.detail, DELIVERED_FIX_GUARD_COMMAND);
    assertStringIncludes(verdict.output, "restores-obsolete-value");
    assertStringIncludes(
      verdict.output,
      "export const REPLAY_BUDGET = 30_840;",
    );
    assertEquals(verdict.toolchainGap, undefined);
    assertEquals(gate.calls(), 1);

    const failingGate = stubGate({
      status: "failed",
      detail: "type check failed",
      output: "gate says no",
      cause: "tree-check-failed",
    });
    const both = await withDeliveredFixGuard(failingGate.gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertStringIncludes(both.output, "restores-obsolete-value");
    assertStringIncludes(both.output, "\n\ngate says no");
  });
});

Deno.test("a passing revalidation of an affected branch keeps the gate's verdict, not the revalidation's", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await git(dir, ["checkout", "-q", "--", "src/caps.ts"]);
    await write(dir, GOOD_REPLAY_FILES);

    const gate = stubGate(PASSED);
    const revalidate = stubGate({
      ...PASSED,
      detail: "revalidated",
      output: "revalidation tail",
    });
    const verdict = await withDeliveredFixGuard(
      gate.gate,
      { git: realGit(dir), sinceRef, baseRef: "main" },
      revalidate.gate,
    )(dir);

    assertEquals(verdict, PASSED);
  });
});

Deno.test("a failing revalidation of an affected branch is returned with the overlap prefix", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await git(dir, ["checkout", "-q", "--", "src/caps.ts"]);
    await write(dir, GOOD_REPLAY_FILES);

    const revalidate = stubGate({
      status: "failed",
      detail: "the revalidation check failed",
      output: "revalidation tail",
      cause: "tree-check-failed",
    });
    const verdict = await withDeliveredFixGuard(
      stubGate(PASSED).gate,
      { git: realGit(dir), sinceRef, baseRef: "main" },
      revalidate.gate,
    )(dir);

    assertEquals(verdict.status, "failed");
    assertEquals(
      verdict.detail,
      "revalidated because the branch overlaps a delivered fix: the revalidation check failed",
    );
    assertEquals(verdict.output, "revalidation tail");
    assertEquals(revalidate.calls(), 1);
  });
});

Deno.test("a branch that does not overlap a delivered fix is never revalidated", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      FEATURE_ONLY_STEP,
      CAP_FIX_STEP,
    ]);
    // A failing revalidation would turn the verdict into a failure if it ran,
    // so the passing verdict proves it was skipped as well as the call count.
    const revalidate = stubGate({
      status: "failed",
      detail: "revalidated",
      output: "revalidation tail",
      cause: "tree-check-failed",
    });

    const verdict = await withDeliveredFixGuard(
      stubGate(PASSED).gate,
      { git: realGit(dir), sinceRef, baseRef: "main" },
      revalidate.gate,
    )(dir);

    assertEquals(verdict, PASSED);
    assertEquals(revalidate.calls(), 0);
  });
});

Deno.test("an unverified guard fails the tree as check-could-not-run", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    const gate = stubGate(PASSED);

    const verdict = await withDeliveredFixGuard(gate.gate, {
      git: gitWithFailingMergeBase(dir),
      sinceRef,
      baseRef: "main",
    })(dir);

    assertEquals(verdict.status, "failed");
    assertEquals(verdict.cause, "check-could-not-run");
    assertStringIncludes(
      verdict.detail,
      `${DELIVERED_FIX_GUARD_COMMAND} could not run:`,
    );
    assertStringIncludes(verdict.detail, "Not a valid object name");
    assertEquals(verdict.output, "");
    assertEquals(gate.calls(), 1);
  });
});

Deno.test("a failed gate on a clear tree is returned unchanged without revalidation", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await git(dir, ["checkout", "-q", "--", "src/caps.ts"]);
    await write(dir, GOOD_REPLAY_FILES);

    const gateFailure: MergeGateOutcome = {
      status: "failed",
      detail: "the repository's check failed",
      output: "gate tail",
      cause: "tree-check-failed",
    };
    // Were it run, a failing revalidation would replace the gate's own failure.
    const revalidate = stubGate({
      status: "failed",
      detail: "revalidated",
      output: "revalidation tail",
      cause: "tree-check-failed",
    });
    const verdict = await withDeliveredFixGuard(
      stubGate(gateFailure).gate,
      { git: realGit(dir), sinceRef, baseRef: "main" },
      revalidate.gate,
    )(dir);

    assertEquals(verdict, gateFailure);
    assertEquals(revalidate.calls(), 0);
  });
});

Deno.test("a hostile long digit run and a repeated thousands literal are scanned to a verdict", async () => {
  await withTempDir(async (dir) => {
    const hostile = [
      `${"9".repeat(50_000)}x`,
      "1_000".repeat(20_000),
      `* ${"1".repeat(50_000)}x`,
      `*${" ".repeat(50_000)}x`,
      "export const LIMIT = 30_840;",
      `const cap = ${"a".repeat(300)} 30_840;`,
    ].join("\n") + "\n";
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the hostile fixture",
        files: { "src/hostile.ts": hostile },
      },
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const hostileFindings = outcome.findings.filter((f) =>
      f.path === "src/hostile.ts"
    );
    assertEquals(hostileFindings.length, 2);
    assert(hostileFindings.every((f) => f.value === "30840"));
    const long = hostileFindings.find((f) => f.evidence.endsWith("…"));
    assert(long !== undefined);
    assertEquals(long.evidence.length, 161);
  });
});

Deno.test("every regressed finding is kept, and the gate names the true total", async () => {
  await withTempDir(async (dir) => {
    const bulk = Array.from(
      { length: 25 },
      (_, i) => `export const LIMIT_${i} = 30_840;`,
    ).join("\n") + "\n";
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the bulk limits",
        files: { "src/bulk.ts": bulk },
      },
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(outcome.findings.length, 25);

    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "failed");
    assertStringIncludes(verdict.detail, "25 finding(s)");
    const printed = verdict.output.split("\n").filter((line) =>
      line.startsWith("- restores-obsolete-value")
    );
    assertEquals(printed.length, 20);
    assertStringIncludes(verdict.output, "\n- and 5 more\n");
  });
});

Deno.test("describeDeliveredFixFindings lays out each finding and the closing instruction", () => {
  const commit = "0123456789ab Cap the safety limit (Issue #1)";
  const findings: DeliveredFixFinding[] = [
    {
      kind: "restores-obsolete-value",
      path: "src/replay.ts",
      fixPath: "src/caps.ts",
      evidence: "export const REPLAY_BUDGET = 30_840;",
      value: "30840",
      fixCommits: [commit],
    },
    {
      kind: "drops-delivered-line",
      path: "src/caps.ts",
      fixPath: "src/caps.ts",
      evidence: "export const SAFETY_CAP = 2_200;",
      fixCommits: [commit, "fedcba987654 Tune the limit"],
    },
  ];

  const lines = describeDeliveredFixFindings(findings).split("\n");
  assertEquals(
    lines[0],
    "Delivered-fix guard (Issue #5691): 2 finding(s) — this branch restores behaviour the base branch has already replaced or duplicates a line it delivered.",
  );
  assertEquals(
    lines[1],
    `- restores-obsolete-value: src/replay.ts carries "export const REPLAY_BUDGET = 30_840;" (obsolete value 30840) — delivered by ${commit} in src/caps.ts`,
  );
  assertEquals(
    lines[2],
    `- drops-delivered-line: src/caps.ts carries "export const SAFETY_CAP = 2_200;" — delivered by ${commit}; fedcba987654 Tune the limit in src/caps.ts`,
  );
  assertEquals(
    lines[3],
    "Reconcile this branch's stale tests and consumers to the delivered behaviour; never restore the obsolete value to make an old test pass; where a declaration is duplicated, keep one copy.",
  );

  const many = Array.from(
    { length: 25 },
    (_, i): DeliveredFixFinding => ({
      ...findings[0]!,
      path: `src/file${i}.ts`,
    }),
  );
  const manyLines = describeDeliveredFixFindings(many).split("\n");
  assertEquals(manyLines.length, 23);
  assertEquals(manyLines[21], "- and 5 more");
  assertEquals(
    manyLines.filter((line) => line.startsWith("- restores-obsolete-value"))
      .length,
    20,
  );
});

const REGRESSED_STUB: DeliveredFixGuardOutcome = {
  status: "regressed",
  deliveredFiles: 1,
  overlaps: [],
  findings: [],
};

Deno.test("a merge with a pre-merge sha that is not a full sha is reported as not undone, and nothing is reset", async () => {
  const calls: string[][] = [];
  const outcome = await undoMergeThatRegressesDeliveredFixes({
    git: (args) => {
      calls.push(args);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    preMergeSha: "abc",
    baseRef: "origin/main",
    check: () => Promise.resolve(REGRESSED_STUB),
  });

  assert(!outcome.ok);
  assertStringIncludes(outcome.detail, "could not be undone");
  assertEquals(calls.some((c) => c[0] === "reset"), false);
});

Deno.test("a reset git refuses is reported with git's own first stderr line", async () => {
  const calls: string[][] = [];
  const outcome = await undoMergeThatRegressesDeliveredFixes({
    git: (args) => {
      calls.push(args);
      return Promise.resolve(
        args[0] === "reset"
          ? {
            code: 128,
            stdout: "",
            stderr: "error: Entry 'x' not uptodate. Cannot merge.\nfatal: more",
          }
          : { code: 0, stdout: "", stderr: "" },
      );
    },
    preMergeSha: "a".repeat(40),
    baseRef: "origin/main",
    check: () => Promise.resolve(REGRESSED_STUB),
  });

  assert(!outcome.ok);
  assertStringIncludes(outcome.detail, "could not be undone");
  assertStringIncludes(
    outcome.detail,
    "error: Entry 'x' not uptodate. Cannot merge.",
  );
  assert(!outcome.detail.includes("fatal: more"));
  assertEquals(calls.filter((c) => c[0] === "reset").length, 1);
});

Deno.test("an unrelated test carrying a short value the fix removed is clear", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Test the HTTP client",
          files: {
            "src/http_test.ts": "assertEquals(response.status, 502);\n",
          },
        },
        {
          onMain: true,
          subject: "Retry on 503 (Issue #4)",
          files: { "src/gateway.ts": "export const RETRY_STATUS = 503;\n" },
        },
      ],
      {
        ...CAP_SEED_FILES,
        "src/gateway.ts": "export const RETRY_STATUS = 502;\n",
      },
    );

    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("a short value re-added under the removed line's name is regressed", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Add the proxy",
          files: { "src/proxy.ts": "export const RETRY_STATUS = 502;\n" },
        },
        {
          onMain: true,
          subject: "Retry on 503 (Issue #4)",
          files: { "src/gateway.ts": "export const RETRY_STATUS = 503;\n" },
        },
      ],
      {
        ...CAP_SEED_FILES,
        "src/gateway.ts": "export const RETRY_STATUS = 502;\n",
      },
    );

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const proxy = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/proxy.ts",
    );
    assertEquals(proxy.value, "502");
    assertEquals(proxy.fixPath, "src/gateway.ts");
  });
});

Deno.test("a value the fix removed only from a comment is not reported", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Add the other budget",
          files: { "src/other.ts": "export const OTHER_BUDGET = 30_840;\n" },
        },
        {
          onMain: true,
          subject: "Drop a stale note (Issue #5)",
          files: { "src/notes.ts": "export const NOTES = 1;\n" },
        },
      ],
      {
        ...CAP_SEED_FILES,
        "src/notes.ts":
          "// The old budget was 30_840.\nexport const NOTES = 1;\n",
      },
    );

    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("deleting unrelated code that shares a line with a delivered addition is clear", async () => {
  const total = (name: string) =>
    `export function ${name}(lines: number[]) {\n  return { ok: true, value: sum(lines) };\n}\n`;
  const header = 'import { sum } from "./sum.ts";\n';
  const footer = "\nexport const ORDERS_VERSION = 1;\n";
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Remove the legacy total",
          files: { "src/orders.ts": `${header}${footer}` },
        },
        {
          onMain: true,
          subject: "Add the capped total (Issue #6)",
          files: {
            "src/orders.ts": `${header}${total("legacyTotal")}${footer}\n${
              total("cappedTotal")
            }`,
          },
        },
      ],
      {
        ...CAP_SEED_FILES,
        "src/orders.ts": `${header}${total("legacyTotal")}${footer}`,
      },
    );

    const merged = await Deno.readTextFile(`${dir}/src/orders.ts`);
    assert(merged.includes("cappedTotal"));
    assert(!merged.includes("legacyTotal"));
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("unrelated calls sharing a removed short value do not imply a contract", async () => {
  for (
    const [before, after, independent] of [
      [
        "assertEquals(state.recorded.map((r) => r.prNumber), [101]);",
        "assertEquals(state.recorded.map((r) => r.prNumber), [102]);",
        'assertEquals(lines[0], "log line 101");',
      ],
      [
        "const url = `repos/${repo}/pulls/${prNumber}/commits?per_page=100`;",
        "const url = `repos/${repo}/pulls/${prNumber}/commits?per_page=200`;",
        "const record = { prNumber: 100 };",
      ],
      [
        'const text = "9".repeat(50_000);',
        'const text = "9".repeat(60_000);',
        'const text = "1".repeat(50_000);',
      ],
    ]
  ) {
    await withTempDir(async (dir) => {
      const sinceRef = await buildMilestone(
        dir,
        [
          {
            onMain: false,
            subject: "Independent test",
            files: { "src/independent_test.ts": independent + "\n" },
          },
          {
            onMain: true,
            subject: "Deliver a fix",
            files: { "src/fix.ts": after + "\n" },
          },
        ],
        { ...CAP_SEED_FILES, "src/fix.ts": before + "\n" },
      );
      expectStatus(
        await checkDeliveredFixes({
          git: realGit(dir),
          sinceRef,
          baseRef: "main",
        }),
        "clear",
      );
    });
  }
});

Deno.test("typed constants keep the contract name across files", async () => {
  for (
    const [extension, declaration, proxyDeclaration] of [
      [
        "ts",
        "export const RETRY_STATUS: number = ",
        "const RETRY_STATUS: number = ",
      ],
      ["rs", "pub const RETRY_STATUS: u16 = ", "const RETRY_STATUS: u16 = "],
    ] as const
  ) {
    await withTempDir(async (dir) => {
      const gateway = `src/gateway.${extension}`;
      const proxy = `src/proxy.${extension}`;
      const sinceRef = await buildMilestone(
        dir,
        [
          {
            onMain: false,
            subject: "Add the proxy",
            // Not the text the base removed: only the bound name can match.
            files: {
              [proxy]: proxyDeclaration + "502; // copy\n",
            },
          },
          {
            onMain: true,
            subject: "Retry on 503 (Issue #4)",
            files: { [gateway]: declaration + "503;\n" },
          },
        ],
        { ...CAP_SEED_FILES, [gateway]: declaration + "502;\n" },
      );
      const outcome = expectStatus(
        await checkDeliveredFixes({
          git: realGit(dir),
          sinceRef,
          baseRef: "main",
        }),
        "regressed",
      );
      assertEquals(
        findingOf(outcome.findings, "restores-obsolete-value", proxy).fixPath,
        gateway,
      );
    });
  }
});

Deno.test("code beginning with comment-like prefixes remains protected", async () => {
  const cases = [
    {
      path: "scripts/replay.sh",
      seed: "curl \\\n  --max-time 30840 \\\n  example.com\n",
      fixed: "curl \\\n  --max-time 2200 \\\n  example.com\n",
      kind: "restores-obsolete-value" as const,
    },
    {
      path: "src/budget.ts",
      seed: "class Budget {\n  #budget = 30_840;\n}\n",
      fixed: "class Budget {\n  #budget = 2_200;\n}\n",
      kind: "restores-obsolete-value" as const,
    },
    {
      path: "src/config.rs",
      seed: "struct Config {}\n",
      fixed: "#[serde(deny_unknown_fields)]\nstruct Config {}\n",
      kind: "drops-delivered-line" as const,
    },
    {
      path: "src/lib.rs",
      seed: "struct Guard {}\n",
      fixed: "#![forbid(unsafe_code)]\nstruct Guard {}\n",
      kind: "drops-delivered-line" as const,
    },
    {
      path: "src/limits.rs",
      seed: '#![recursion_limit = "30840"]\nstruct Limits {}\n',
      fixed: '#![recursion_limit = "2200"]\nstruct Limits {}\n',
      kind: "restores-obsolete-value" as const,
    },
    {
      path: "src/total.ts",
      seed: "const total = base\n  * 30_840;\n",
      fixed: "const total = base\n  * 2_200;\n",
      kind: "restores-obsolete-value" as const,
    },
  ];
  for (const { path, seed, fixed, kind } of cases) {
    await withTempDir(async (dir) => {
      const sinceRef = await buildMilestone(
        dir,
        [{
          onMain: true,
          subject: "Deliver protection (Issue #5)",
          files: { [path]: fixed },
        }],
        { ...CAP_SEED_FILES, [path]: seed },
      );
      await Deno.writeTextFile(`${dir}/${path}`, seed);
      const outcome = expectStatus(
        await checkDeliveredFixes({
          git: realGit(dir),
          sinceRef,
          baseRef: "main",
        }),
        "regressed",
      );
      findingOf(outcome.findings, kind, path);
    });
  }
});

Deno.test("a re-wrapped block comment is not a dropped delivered line", async () => {
  const seed = `/**
 * Gate order:
 *   1. format check
 *   2. deploy test are cheap.
 */
export const GATE = 1;
`;
  const fixed = `/**
 * Gate order:
 *   1. format check
 *   2. cargo deny check
 *   3. deploy test are cheap.
 */
export const GATE = 1;
`;
  const rewrapped = `/**
 * Gate order, re-wrapped:
 *   1. format check, then cargo deny check
 *   2. deploy test are cheap.
 */
export const GATE = 1;
`;
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [{
        onMain: true,
        subject: "Add the deny check (Issue #7)",
        files: { "src/gate.ts": fixed },
      }],
      { ...CAP_SEED_FILES, "src/gate.ts": seed },
    );
    await Deno.writeTextFile(`${dir}/src/gate.ts`, rewrapped);
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("delivered prose re-wrapped beside a pre-fix line is not dropped", async () => {
  const seed = "export const GUIDE = `\nalpha line stays here\n" +
    "old wording of the item\n`;\n";
  const fixed = "export const GUIDE = `\nalpha line stays here\n" +
    "cargo deny check runs before deploy\n`;\n";
  const rewrapped = "export const GUIDE = `\nalpha line stays here\n" +
    "cargo deny check runs\nbefore deploy\nold wording of the item\n`;\n";
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [{
        onMain: true,
        subject: "Reword the guide (Issue #8)",
        files: { "src/guide.ts": fixed },
      }],
      { ...CAP_SEED_FILES, "src/guide.ts": seed },
    );
    await Deno.writeTextFile(`${dir}/src/guide.ts`, rewrapped);
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("a generic member name does not tie an unrelated value to a fix", async () => {
  for (
    const [name, expected] of [
      ["response.status", "clear"],
      ["retryStatus", "regressed"],
    ] as const
  ) {
    await withTempDir(async (dir) => {
      const sinceRef = await buildMilestone(
        dir,
        [
          {
            onMain: false,
            subject: "Add an unrelated test",
            files: {
              "src/independent_test.ts": `assertEquals(${name}, 502);\n`,
            },
          },
          {
            onMain: true,
            subject: "Retry on 503 (Issue #4)",
            files: { "src/gateway.ts": `if (${name} === 503) retry();\n` },
          },
        ],
        {
          ...CAP_SEED_FILES,
          "src/gateway.ts": `if (${name} === 502) retry();\n`,
        },
      );
      const outcome = await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      });
      const status = expectStatus(outcome, expected);
      if (status.status === "regressed") {
        findingOf(
          status.findings,
          "stale-test-expectation",
          "src/independent_test.ts",
        );
      }
    });
  }
});

Deno.test("an independent branch can merge a changed submodule pointer", async () => {
  await withTempDir(async (dir) => {
    await git(dir, ["init", "-q", "-b", "main"]);
    await write(dir, { "src/seed.ts": "export const seed = 1;\n" });
    await git(dir, ["add", "src/seed.ts"]);
    await git(dir, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${"1".repeat(40)},vendor/module`,
    ]);
    await git(dir, ["commit", "-qm", "Seed with a gitlink"]);
    await git(dir, ["checkout", "-qb", "feature"]);
    await write(dir, { "src/independent.ts": "export const feature = 1;\n" });
    await git(dir, ["add", "src/independent.ts"]);
    await git(dir, ["commit", "-qm", "Independent feature"]);
    const sinceRef = (await git(dir, ["rev-parse", "HEAD"])).trim();
    await git(dir, ["checkout", "-q", "main"]);
    await git(dir, [
      "update-index",
      "--cacheinfo",
      `160000,${"2".repeat(40)},vendor/module`,
    ]);
    await git(dir, ["commit", "-qm", "Bump submodule pointer"]);
    await git(dir, ["checkout", "-q", "feature"]);
    await git(dir, ["merge", "-q", "--no-edit", "main"]);
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals(outcome.deliveredFiles, 0);
  });
});

Deno.test("removing a delivered cap and one use cannot expose a shadowed obsolete cap", async () => {
  const seed = "const cap = 30_840;\nfunction budget() {\n" +
    "  const cap = legacyBudget();\n  report(cap);\n  return cap;\n}\n";
  const fixed = seed.replace("legacyBudget()", "2_200");
  const dropped = "const cap = 30_840;\nfunction budget() {\n" +
    "  return cap;\n}\n";
  const outcome = expectStatus(
    await guardRewrittenFile(seed, fixed, dropped),
    "regressed",
  );
  assertEquals(
    findingOf(outcome.findings, "drops-delivered-line", "lib/launch.ts")
      .evidence,
    "const cap = 2_200;",
  );
});

Deno.test("removing a validation initializer is not justified by deleting its last consumer", async () => {
  const seed = "function start(input: Input) {\n  begin(input);\n}\n";
  const fixed = "function start(input: Input) {\n" +
    "  const checked = validate(input);\n  report(checked);\n" +
    "  begin(input);\n}\n";
  const outcome = expectStatus(
    await guardRewrittenFile(seed, fixed, seed),
    "regressed",
  );
  assertEquals(
    findingOf(outcome.findings, "drops-delivered-line", "lib/launch.ts")
      .evidence,
    "const checked = validate(input);",
  );
});

Deno.test("a read-only local binding can disappear despite an unrelated same-name declaration", async () => {
  const unrelated = "function other() {\n  const home = elsewhere();\n" +
    "  return home;\n}\n";
  const seed = unrelated + "function start(deps: Deps) {\n" +
    "  const home = legacyHome();\n  begin();\n  report(home);\n}\n";
  const fixed = seed.replace(
    "legacyHome()",
    '(deps.env ?? Deno.env.get)("HOME")',
  );
  const result = unrelated + "function start(deps: Deps) {\n  begin();\n}\n";
  expectStatus(await guardRewrittenFile(seed, fixed, result), "clear");
});

Deno.test("a newly delivered report is not exempt merely because its binding disappears", async () => {
  const seed = "function start(deps: Deps) {\n  begin();\n}\n";
  const fixed = "function start(deps: Deps) {\n" +
    '  const home = (deps.env ?? Deno.env.get)("HOME");\n' +
    "  begin();\n  report(home);\n}\n";
  const outcome = expectStatus(
    await guardRewrittenFile(seed, fixed, seed),
    "regressed",
  );
  assertEquals(
    findingOf(outcome.findings, "drops-delivered-line", "lib/launch.ts")
      .evidence,
    "report(home);",
  );
});

Deno.test("a recorded data fixture carrying the obsolete value by coincidence is clear (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Record the market volumes",
        files: {
          "fixtures/recorded/volumes.json":
            '{\n  "2026-10-19": {"1. open": "331.67", "4. close": "319.1", "6. volume": "30840"}\n}\n',
          "fixtures/recorded/volumes.csv":
            "date,open,close,volume\n2026-10-19,331.67,319.1,30840\n",
        },
      },
      CAP_FIX_STEP,
    ]);

    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
  });
});

Deno.test("a JSON golden binding the obsolete value to the fix's name is still regressed (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the golden caps",
        files: {
          "fixtures/golden/caps.json": '{\n  "SAFETY_CAP": 30840\n}\n',
        },
      },
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const golden = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "fixtures/golden/caps.json",
    );
    assertEquals(golden.value, "30840");
  });
});

const WRAPPED_CAP_GOLDEN = '{\n  "SAFETY_CAP":\n    30840\n}\n';

Deno.test("a JSON golden wrapping the fix's name and the obsolete value across lines is still regressed (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the wrapped golden caps",
        files: { "fixtures/golden/caps.json": WRAPPED_CAP_GOLDEN },
      },
      CAP_FIX_STEP,
    ]);

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(
      findingOf(
        outcome.findings,
        "restores-obsolete-value",
        "fixtures/golden/caps.json",
      ).value,
      "30840",
    );
  });
});

Deno.test("the resolution gate fails a tree whose JSON golden wraps the fix's name and the obsolete value (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Add the wrapped golden caps",
        files: { "fixtures/golden/caps.json": WRAPPED_CAP_GOLDEN },
      },
      CAP_FIX_STEP,
    ]);

    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "failed");
  });
});

const UNSET_CAP_GOLDEN = '{\n  "SAFETY_CAP":\n    0\n}\n';
const UNSET_CAP_SEED = {
  ...CAP_SEED_FILES,
  "fixtures/golden/caps.json": UNSET_CAP_GOLDEN,
};
const SET_CAP_STEP = {
  onMain: false,
  subject: "Record the cap in the golden",
  files: { "fixtures/golden/caps.json": WRAPPED_CAP_GOLDEN },
};

Deno.test("a wrapped JSON golden whose unchanged key gets only the obsolete value is still regressed (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [SET_CAP_STEP, CAP_FIX_STEP],
      UNSET_CAP_SEED,
    );

    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(
      findingOf(
        outcome.findings,
        "restores-obsolete-value",
        "fixtures/golden/caps.json",
      ).value,
      "30840",
    );
  });
});

Deno.test("the resolution gate fails a tree whose unchanged JSON key gets only the obsolete value (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [SET_CAP_STEP, CAP_FIX_STEP],
      UNSET_CAP_SEED,
    );

    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "failed");
  });
});

Deno.test("a value changed under an unrelated unchanged JSON key is not regressed (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        {
          onMain: false,
          subject: "Record the volume",
          files: {
            "fixtures/recorded/v.json": '{\n  "volume":\n    30840\n}\n',
          },
        },
        CAP_FIX_STEP,
      ],
      {
        ...CAP_SEED_FILES,
        "fixtures/recorded/v.json": '{\n  "volume":\n    0\n}\n',
      },
    );

    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "passed");
  });
});

Deno.test("the resolution gate passes a tree whose only match is a coincidental data value (Issue #5851)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [
      {
        onMain: false,
        subject: "Record the market volumes",
        files: {
          "fixtures/recorded/volumes.json":
            '{\n  "2026-10-19": {"1. open": "331.67", "4. close": "319.1", "6. volume": "30840"}\n}\n',
          "fixtures/recorded/volumes.csv":
            "date,open,close,volume\n2026-10-19,331.67,319.1,30840\n",
        },
      },
      CAP_FIX_STEP,
    ]);

    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "passed");
  });
});

// ---------------------------------------------------------------------------
// Look-alikes of a wrapped binding (Issue #5851 review): an equal value bound
// to the fix's name elsewhere around the change never names an added value.
// Each case is run through the guard and the resolution gate wrapper.
// ---------------------------------------------------------------------------

/** The base's fix: the shared timeout changes from 5000 to 8000. */
const TIMEOUT_FIX_STEP = {
  onMain: true,
  subject: "Raise the shared timeout (Issue #2)",
  date: "2026-01-10T09:00:00Z",
  files: { "config/a.yaml": "timeout: 8000\n" },
};

const FILLER = Array.from({ length: 6 }, (_, i) => `key${i}: v${i}`);

/** A milestone history whose only match is a look-alike, run both ways. */
async function assertLookAlikeClear(
  steps: Parameters<typeof buildMilestone>[1],
  seed: Record<string, string>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, steps, seed);
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "passed");
  });
}

Deno.test("an added value beside an unchanged binding of the fix's name in another file is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      {
        onMain: false,
        subject: "Poll on the same interval",
        files: { "config/b.yaml": "name: b\ntimeout: 5000\ninterval: 5000\n" },
      },
      TIMEOUT_FIX_STEP,
    ],
    {
      "config/a.yaml": "timeout: 5000\n",
      "config/b.yaml": "name: b\ntimeout: 5000\n",
    },
  );
});

Deno.test("a TypeScript constant added beside an unchanged binding of the fix's name is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      {
        onMain: false,
        subject: "Poll on the same interval",
        files: {
          "src/poller.ts":
            "export const TIMEOUT_MS = 5000;\nexport const POLL_MS = 5000;\n",
        },
      },
      {
        onMain: true,
        subject: "Raise the shared timeout (Issue #2)",
        date: "2026-01-10T09:00:00Z",
        files: { "src/timeouts.ts": "export const TIMEOUT_MS = 8000;\n" },
      },
    ],
    {
      "src/timeouts.ts": "export const TIMEOUT_MS = 5000;\n",
      "src/poller.ts": "export const TIMEOUT_MS = 5000;\n",
    },
  );
});

Deno.test("an unchanged binding of the fix's name in the same merged window but further away is clear (Issue #5851 review)", async () => {
  const before = ["name: b", "timeout: 5000", ...FILLER, "tail: end"];
  // One unrelated edit three lines below the unchanged binding makes git merge
  // both changes into one window, so `interval` sits seven lines below it.
  const after = [
    "name: b",
    "timeout: 5000",
    ...FILLER.slice(0, 2),
    "key2: changed",
    ...FILLER.slice(3),
    "interval: 5000",
    "tail: end",
  ];
  await assertLookAlikeClear(
    [
      {
        onMain: false,
        subject: "Poll on the same interval",
        files: { "config/b.yaml": `${after.join("\n")}\n` },
      },
      TIMEOUT_FIX_STEP,
    ],
    {
      "config/a.yaml": "timeout: 5000\n",
      "config/b.yaml": `${before.join("\n")}\n`,
    },
  );
});

Deno.test("a recorded value added beside an unchanged JSON key of the fix's name is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      {
        onMain: false,
        subject: "Record the volume",
        files: {
          "fixtures/x.json":
            '{\n  "SAFETY_CAP": 30840,\n  "6. volume": "30840",\n  "other": 1\n}\n',
        },
      },
      CAP_FIX_STEP,
    ],
    {
      ...CAP_SEED_FILES,
      "fixtures/x.json": '{\n  "SAFETY_CAP": 30840,\n  "other": 1\n}\n',
    },
  );
});

/** The base re-records one file; the branch adds an equal value under the same key elsewhere. */
function rerecordedStep(path: string, after: string) {
  return {
    onMain: true,
    subject: "Re-record the fixture (Issue #2)",
    date: "2026-01-10T09:00:00Z",
    files: { [path]: after },
  };
}

const BRANCH_ADDS = (path: string, text: string) => ({
  onMain: false,
  subject: "Add a fixture",
  files: { [path]: text },
});

Deno.test("a recording row sharing an identifier key and short value with a re-recorded row in another .jsonl is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      BRANCH_ADDS(
        "fixtures/recorded/b.jsonl",
        '{"t":2,"volume":1200,"price":102}\n',
      ),
      rerecordedStep(
        "fixtures/recorded/a.jsonl",
        '{"t":1,"volume":1250,"price":321}\n',
      ),
    ],
    { "fixtures/recorded/a.jsonl": '{"t":1,"volume":1200,"price":319}\n' },
  );
});

Deno.test("a new .json fixture sharing a quoted key and short value with a changed line in another .json fixture is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      BRANCH_ADDS(
        "fixtures/orders/b.json",
        '{\n  "side": "buy",\n  "quantity": 500\n}\n',
      ),
      rerecordedStep(
        "fixtures/orders/a.json",
        '{\n  "side": "sell",\n  "quantity": 750,\n  "id": 1\n}\n',
      ),
    ],
    {
      "fixtures/orders/a.json":
        '{\n  "side": "sell",\n  "quantity": 500,\n  "id": 1\n}\n',
    },
  );
});

Deno.test("a decimal recording value sharing an identifier key with a re-recorded line in another .json is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      BRANCH_ADDS("fixtures/recorded/b.json", '{\n  "open": "331.20"\n}\n'),
      rerecordedStep(
        "fixtures/recorded/a.json",
        '{\n  "open": "340.10"\n}\n',
      ),
    ],
    { "fixtures/recorded/a.json": '{\n  "open": "331.67"\n}\n' },
  );
});

Deno.test("a quoted key naming the fix's source binding is still regressed in a .json file (Issue #5851 review)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(
      dir,
      [
        BRANCH_ADDS("fixtures/t.json", '{\n  "TIMEOUT_MS": 5000\n}\n'),
        {
          onMain: true,
          subject: "Raise the shared timeout (Issue #2)",
          date: "2026-01-10T09:00:00Z",
          files: { "src/timeouts.ts": "export const TIMEOUT_MS = 8000;\n" },
        },
      ],
      { "src/timeouts.ts": "export const TIMEOUT_MS = 5000;\n" },
    );
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(
      findingOf(outcome.findings, "restores-obsolete-value", "fixtures/t.json")
        .value,
      "5000",
    );
  });
});

Deno.test("a comment naming the old binding above a line binding another name is clear (Issue #5851 review)", async () => {
  await assertLookAlikeClear(
    [
      {
        onMain: false,
        subject: "Add the poller",
        files: {
          "src/poll.ts":
            "// TIMEOUT_MS = 5000 used to be shared; the poller has its own.\nexport const POLL_MS = 5000;\n",
        },
      },
      {
        onMain: true,
        subject: "Raise the shared timeout (Issue #2)",
        date: "2026-01-10T09:00:00Z",
        files: { "src/timeouts.ts": "export const TIMEOUT_MS = 8000;\n" },
      },
    ],
    { "src/timeouts.ts": "export const TIMEOUT_MS = 5000;\n" },
  );
});

/** A milestone history the guard refuses, run through the guard and the gate wrapper. */
async function assertWrappedRegressed(
  steps: Parameters<typeof buildMilestone>[1],
  seed: Record<string, string>,
  path: string,
): Promise<void> {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, steps, seed);
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    assertEquals(
      findingOf(outcome.findings, "restores-obsolete-value", path).value,
      "5000",
    );
    const verdict = await withDeliveredFixGuard(stubGate(PASSED).gate, {
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    })(dir);
    assertEquals(verdict.status, "failed");
  });
}

Deno.test("a TypeScript binding of the fix's name wrapped above the obsolete value is regressed (Issue #5851 review)", async () => {
  await assertWrappedRegressed(
    [
      BRANCH_ADDS(
        "src/poll.ts",
        "export const TIMEOUT_MS =\n  5000;\n",
      ),
      {
        onMain: true,
        subject: "Raise the shared timeout (Issue #2)",
        date: "2026-01-10T09:00:00Z",
        files: { "src/timeouts.ts": "export const TIMEOUT_MS = 8000;\n" },
      },
    ],
    { "src/timeouts.ts": "export const TIMEOUT_MS = 5000;\n" },
    "src/poll.ts",
  );
});

Deno.test("a YAML binding of the fix's name wrapped above the obsolete value is regressed (Issue #5851 review)", async () => {
  await assertWrappedRegressed(
    [BRANCH_ADDS("config/b.yaml", "timeout:\n  5000\n"), TIMEOUT_FIX_STEP],
    { "config/a.yaml": "timeout: 5000\n" },
    "config/b.yaml",
  );
});
