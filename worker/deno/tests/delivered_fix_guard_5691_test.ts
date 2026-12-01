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
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import {
  checkDeliveredFixes,
  DELIVERED_FIX_GUARD_COMMAND,
  type DeliveredFixFinding,
  type DeliveredFixGit,
  type DeliveredFixGuardOutcome,
  describeDeliveredFixFindings,
  withDeliveredFixGuard,
} from "../lib/delivered_fix_guard.ts";
import type {
  MergeGateFn,
  MergeGateOutcome,
} from "../lib/milestone_merge_gate.ts";

const decoder = new TextDecoder();
const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

/** The real git runner the guard is handed, shielded from host config and hooks. */
function realGit(cwd: string): DeliveredFixGit {
  return async (args) => {
    const out = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, ...args],
      cwd,
      stdout: "piped",
      stderr: "piped",
      env: NO_HOST_GIT_CONFIG,
    }).output();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  };
}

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

/** Fixture git: throws on failure, so a broken fixture cannot pass silently. */
async function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...IDENTITY, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: { ...NO_HOST_GIT_CONFIG, ...env },
  }).output();
  if (out.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${decoder.decode(out.stderr)}`,
    );
  }
  return decoder.decode(out.stdout);
}

async function head(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

async function write(
  cwd: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = `${cwd}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(full, content);
  }
}

async function commit(
  cwd: string,
  subject: string,
  date?: string,
): Promise<void> {
  await git(cwd, ["add", "-A"]);
  const dates: Record<string, string> = date === undefined
    ? {}
    : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  await git(cwd, ["commit", "-q", "-m", subject], dates);
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "delivered-fix-5691-" });
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** One commit on either `main` or the milestone branch, applied in order. */
interface Step {
  onMain: boolean;
  subject: string;
  files: Record<string, string>;
  date?: string;
}

const CAP_SEED = "export const SAFETY_CAP = 30_840;\n";
const CAP_FIXED = "export const SAFETY_CAP = 2_200;\n";
const CAPS_TEST_SEED = `import { assertEquals } from "@std/assert";
import { SAFETY_CAP } from "./caps.ts";

assertEquals(SAFETY_CAP, 30_840);
`;
const CAPS_TEST_FIXED = CAPS_TEST_SEED.replace("30_840", "2_200");

const CAP_SEED_FILES: Record<string, string> = {
  "src/caps.ts": CAP_SEED,
  "src/caps_test.ts": CAPS_TEST_SEED,
};

/** The fix the base branch delivers: the cap drops to 2_200, test and all. */
const CAP_FIX_STEP: Step = {
  onMain: true,
  subject: "Cap the safety limit (Issue #1)",
  date: "2026-01-10T09:00:00Z",
  files: { "src/caps.ts": CAP_FIXED, "src/caps_test.ts": CAPS_TEST_FIXED },
};

/** The milestone's replay budget, copied from the obsolete cap. */
const REPLAY_FILES: Record<string, string> = {
  "src/replay.ts": "export const REPLAY_BUDGET = 30_840;\n",
  "src/replay_test.ts": `import { assertEquals } from "@std/assert";
import { REPLAY_BUDGET } from "./replay.ts";

assertEquals(REPLAY_BUDGET, 30_840);
`,
  "src/feature.ts": "export const FEATURE_ENABLED = true;\n",
};

const REPLAY_STEP: Step = {
  onMain: false,
  subject: "Add the replay milestone",
  files: REPLAY_FILES,
};

/** A repair that reads the delivered cap instead of restoring the old number. */
const GOOD_REPLAY_FILES: Record<string, string> = {
  "src/replay.ts": `import { SAFETY_CAP } from "./caps.ts";

export const REPLAY_BUDGET = SAFETY_CAP;
`,
  "src/replay_test.ts": `import { assertEquals } from "@std/assert";
import { REPLAY_BUDGET } from "./replay.ts";

assertEquals(REPLAY_BUDGET, 2_200);
`,
};

const FEATURE_ONLY_STEP: Step = {
  onMain: false,
  subject: "Add the feature flag",
  files: { "src/feature.ts": "export const FEATURE_ENABLED = true;\n" },
};

/**
 * Builds `main` with the cap seed, a milestone off it with `steps` applied in
 * order, then merges main into the milestone. Returns the milestone's pre-merge
 * head, which is the `sinceRef` the guard is given.
 */
async function buildMilestone(
  dir: string,
  steps: readonly Step[],
  seed: Record<string, string> = CAP_SEED_FILES,
): Promise<string> {
  await git(dir, ["init", "-q"]);
  await git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await write(dir, seed);
  await commit(dir, "Seed the safety cap");
  await git(dir, ["branch", "milestone/replay"]);
  for (const step of steps) {
    await git(dir, [
      "checkout",
      "-q",
      step.onMain ? "main" : "milestone/replay",
    ]);
    await write(dir, step.files);
    await commit(dir, step.subject, step.date);
  }
  await git(dir, ["checkout", "-q", "milestone/replay"]);
  const sinceRef = await head(dir);
  await git(dir, ["merge", "-q", "--no-edit", "main"]);
  return sinceRef;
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

Deno.test("an affected clear tree is revalidated once, and a passing revalidation keeps the gate verdict", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    await git(dir, ["checkout", "-q", "--", "src/caps.ts"]);
    await write(dir, GOOD_REPLAY_FILES);

    const gate = stubGate(PASSED);
    const revalidate = stubGate({ ...PASSED, detail: "revalidated" });
    const verdict = await withDeliveredFixGuard(
      gate.gate,
      { git: realGit(dir), sinceRef, baseRef: "main" },
      revalidate.gate,
    )(dir);

    assertEquals(verdict, PASSED);
    assertEquals(gate.calls(), 1);
    assertEquals(revalidate.calls(), 1);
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
    const revalidate = stubGate({ ...PASSED, detail: "revalidated" });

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
    const revalidate = stubGate(PASSED);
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
    "Delivered-fix guard (Issue #5691): 2 finding(s) — this branch restores behaviour the base branch has already replaced.",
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
    "Reconcile this branch's stale tests and consumers to the delivered behaviour; never restore the obsolete value to make an old test pass.",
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
