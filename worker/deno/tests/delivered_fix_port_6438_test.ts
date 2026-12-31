/**
 * The delivered-fix guard lets a language port through (Issue #6438).
 *
 * A branch that moves a job from TypeScript to Rust deletes the TypeScript by
 * design. When the base has since fixed that TypeScript, every deleted line of
 * the fix used to be a `drops-delivered-line` finding, so the merge could never
 * be pushed (PR #6362). The guard now excuses those drops only when the branch
 * itself retired the file before the merge, carries code of another file type,
 * and the result keeps the fix's own tests exactly as the base tip has them.
 * Every other drop is still refused.
 *
 * These tests build real git histories, so the verdict is what git leaves.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  commit,
  git,
  head,
  realGit,
  withTempDir,
  write,
} from "./support/delivered_fix_fixture.ts";
import {
  checkDeliveredFixes,
  type DeliveredFixGuardOutcome,
  withDeliveredFixGuard,
} from "../lib/delivered_fix_guard.ts";
import type { MergeGateOutcome } from "../lib/milestone_merge_gate.ts";

const SWEEPER = "lib/sweeper.ts";
const FIX_TEST = "tests/sweep_roots_6360_test.ts";
const PORT = "src/sweep.rs";

const SWEEPER_SEED = `export interface SweepResult {
  removed: number;
}

export function sweep(root: string): SweepResult {
  const removed = removeStale(root);
  return { removed };
}
`;

/** The delivered fix: sweep the agent-state root as well (cf. #6360). */
const SWEEPER_FIXED = `export interface SweepResult {
  removed: number;
}

export function sweep(root: string): SweepResult {
  const removed = removeStale(root);
  const agentRemoved = removeStale(agentStateRoot(root));
  return { removed: removed + agentRemoved };
}
`;

/** The branch's port leaves only the shared type in TypeScript. */
const SWEEPER_PORTED = `export interface SweepResult {
  removed: number;
}
`;

const FIX_TEST_TEXT = `import { assertEquals } from "@std/assert";

Deno.test("the sweep also clears the agent-state root", async () => {
  assertEquals(await runSweepBinary(["--both-roots"]), "removed 2");
});
`;

const PORT_TEXT = `pub fn sweep(root: &Path) -> usize {
    store_roots(root).iter().map(|r| remove_stale(r)).sum()
}
`;

interface PortHistory {
  /** The branch's pre-merge head, the guard's `sinceRef`. */
  sinceRef: string;
}

interface PortOptions {
  /** What the branch does before the merge; the default retires and ports. */
  branchFiles?: Record<string, string>;
  /** Files the branch deletes before the merge. */
  branchDeletes?: string[];
  /** Whether the delivered fix carries its test. */
  fixHasTest?: boolean;
  /** Extra files the fix delivers, beside the sweeper. */
  extraFixFiles?: Record<string, string>;
  /** Extra seed files. */
  extraSeed?: Record<string, string>;
  /** The base's commits, in order; the default is the one fix commit. */
  baseCommits?: Array<Record<string, string>>;
}

/**
 * Seeds `main`, makes the branch, delivers the fix on `main`, then merges
 * `main` into the branch. A conflict is left for the caller to resolve; the
 * caller writes the result into the working tree.
 */
async function buildPort(
  dir: string,
  options: PortOptions = {},
): Promise<PortHistory> {
  await git(dir, ["init", "-q"]);
  await git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await write(dir, { [SWEEPER]: SWEEPER_SEED, ...options.extraSeed });
  await commit(dir, "Seed the sweeper");
  await git(dir, ["checkout", "-q", "-b", "port"]);
  await write(
    dir,
    options.branchFiles ?? { [SWEEPER]: SWEEPER_PORTED, [PORT]: PORT_TEXT },
  );
  for (const path of options.branchDeletes ?? []) {
    await git(dir, ["rm", "-q", path]);
  }
  await commit(dir, "Move the sweep to Rust (Issue #6236)");
  const sinceRef = await head(dir);

  await git(dir, ["checkout", "-q", "main"]);
  const baseCommits = options.baseCommits ?? [{
    [SWEEPER]: SWEEPER_FIXED,
    ...(options.fixHasTest === false ? {} : { [FIX_TEST]: FIX_TEST_TEXT }),
    ...options.extraFixFiles,
  }];
  for (const [index, files] of baseCommits.entries()) {
    await write(dir, files);
    await commit(dir, `Base change ${index + 1} (Issue #6360)`);
  }

  await git(dir, ["checkout", "-q", "port"]);
  // A conflict is expected when both sides changed the sweeper.
  await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "merge",
      "-q",
      "--no-edit",
      "main",
    ],
    cwd: dir,
    stdout: "null",
    stderr: "null",
  }).output();
  return { sinceRef };
}

/** Resolves the merge with the port's sweeper and stages everything. */
async function resolveWithPort(
  dir: string,
  sweeper: string | null = SWEEPER_PORTED,
): Promise<void> {
  if (sweeper === null) {
    await git(dir, ["rm", "-q", "--ignore-unmatch", SWEEPER]);
  } else {
    await write(dir, { [SWEEPER]: sweeper });
    await git(dir, ["add", SWEEPER]);
  }
}

async function guard(
  dir: string,
  sinceRef: string,
): Promise<DeliveredFixGuardOutcome> {
  return await checkDeliveredFixes({
    git: realGit(dir),
    sinceRef,
    baseRef: "main",
  });
}

function droppedPaths(outcome: DeliveredFixGuardOutcome): string[] {
  assertEquals(
    outcome.status,
    "regressed",
    `guard outcome: ${JSON.stringify(outcome)}`,
  );
  if (outcome.status !== "regressed") return [];
  return [
    ...new Set(
      outcome.findings
        .filter((f) => f.kind === "drops-delivered-line")
        .map((f) => f.path),
    ),
  ];
}

Deno.test("a port that keeps the fix's test unchanged is clear and names the port", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir);
    await resolveWithPort(dir);

    const outcome = await guard(dir, sinceRef);
    assertEquals(
      outcome.status,
      "clear",
      `guard outcome: ${JSON.stringify(outcome)}`,
    );
    if (outcome.status !== "clear") return;
    assertEquals(outcome.ports, [{
      fixPath: SWEEPER,
      portedTo: [PORT],
      keptTests: [FIX_TEST],
    }]);
    // The branch still overlaps the fix, so the gate is run again.
    assert(outcome.overlaps.some((o) => o.fixPath === SWEEPER));
  });
});

Deno.test("a port that deletes the fixed file outright is clear when the fix's test is kept", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir, {
      branchFiles: { [PORT]: PORT_TEXT },
      branchDeletes: [SWEEPER],
    });
    await resolveWithPort(dir, null);

    const outcome = await guard(dir, sinceRef);
    assertEquals(
      outcome.status,
      "clear",
      `guard outcome: ${JSON.stringify(outcome)}`,
    );
  });
});

Deno.test("a port that deletes the fix's test is still refused", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir);
    await resolveWithPort(dir);
    await git(dir, ["rm", "-q", "-f", FIX_TEST]);

    const outcome = await guard(dir, sinceRef);
    // The deleted test is a drop of its own, beside the sweeper's.
    assertEquals(droppedPaths(outcome), [SWEEPER, FIX_TEST]);
    assertEquals(outcome.status === "regressed" && outcome.ports, undefined);
  });
});

Deno.test("a port that edits the fix's test is still refused", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir);
    await resolveWithPort(dir);
    await write(dir, {
      [FIX_TEST]: FIX_TEST_TEXT.replace("removed 2", "removed 1"),
    });

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a fix with no test of its own gives a port no evidence, so the drop is refused", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir, { fixHasTest: false });
    await resolveWithPort(dir);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("deleting the delivered lines with no code of another type is refused", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir, {
      branchFiles: { [SWEEPER]: SWEEPER_PORTED },
    });
    await resolveWithPort(dir);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a port whose new code the merge resolution removed is refused", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir);
    await resolveWithPort(dir);
    await git(dir, ["rm", "-q", "-f", PORT]);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a branch that never retired the fixed file cannot excuse the resolution's drop", async () => {
  await withTempDir(async (dir) => {
    // The branch adds Rust elsewhere but leaves the sweeper alone; the merge
    // resolution is what deletes the fix.
    const { sinceRef } = await buildPort(dir, {
      branchFiles: { [PORT]: PORT_TEXT },
    });
    await resolveWithPort(dir);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a port excuses only its own file: a drop in another fixed file is still refused", async () => {
  await withTempDir(async (dir) => {
    const otherSeed = "export function other(): number {\n  return 1;\n}\n";
    const otherFixed =
      'export function other(): number {\n  if (offline()) throw new Error("offline");\n  return 1;\n}\n';
    const { sinceRef } = await buildPort(dir, {
      extraSeed: { "lib/other.ts": otherSeed },
      extraFixFiles: {
        "lib/other.ts": otherFixed,
        "tests/other_test.ts":
          'Deno.test("other refuses offline", () => {});\n',
      },
    });
    await resolveWithPort(dir);
    await write(dir, { "lib/other.ts": otherSeed });
    await git(dir, ["add", "lib/other.ts"]);

    const outcome = await guard(dir, sinceRef);
    assertEquals(droppedPaths(outcome), ["lib/other.ts"]);
    assert(outcome.status === "regressed");
    assertEquals(outcome.ports?.map((p) => p.fixPath), [SWEEPER]);
  });
});

Deno.test("the gate wrapper passes a port and still revalidates it", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir);
    await resolveWithPort(dir);
    const passed: MergeGateOutcome = {
      status: "passed",
      detail: "tests passed",
      output: "",
    };
    const failed: MergeGateOutcome = {
      status: "failed",
      cause: "tree-check-failed",
      detail: "sweep_roots_6360_test failed",
      output: "removed 1",
    };
    let revalidations = 0;
    const gated = withDeliveredFixGuard(
      () => Promise.resolve(passed),
      { git: realGit(dir), sinceRef, baseRef: "main" },
      () => {
        revalidations += 1;
        return Promise.resolve(failed);
      },
    );

    const verdict = await gated(dir);
    // The port lost the behaviour in this run, and the kept test says so.
    assertEquals(revalidations, 1);
    assertEquals(verdict.status, "failed");
    assert(verdict.status === "failed");
    assertEquals(
      verdict.detail,
      "revalidated because the branch overlaps a delivered fix: sweep_roots_6360_test failed",
    );
  });
});

Deno.test("an untested fix is refused even when a later commit to the same file has a test", async () => {
  await withTempDir(async (dir) => {
    const labelled = SWEEPER_FIXED.replace(
      "  removed: number;\n",
      "  removed: number;\n  label: string;\n",
    );
    const { sinceRef } = await buildPort(dir, {
      baseCommits: [
        { [SWEEPER]: SWEEPER_FIXED },
        {
          [SWEEPER]: labelled,
          "tests/label_test.ts":
            'Deno.test("the result has a label", () => {});\n',
        },
      ],
    });
    await resolveWithPort(dir);

    const outcome = await guard(dir, sinceRef);
    assertEquals(droppedPaths(outcome), [SWEEPER]);
    assert(outcome.status === "regressed");
    assert(
      outcome.findings.some((f) =>
        f.evidence === "const agentRemoved = removeStale(agentStateRoot(root));"
      ),
      JSON.stringify(outcome.findings),
    );
  });
});

Deno.test("a branch that kept the fixed code and only edited unrelated files cannot excuse the drop", async () => {
  await withTempDir(async (dir) => {
    const helper =
      "\nexport function unusedHelper(): void {\n  legacyCleanup();\n}\n";
    const { sinceRef } = await buildPort(dir, {
      extraSeed: {
        [SWEEPER]: SWEEPER_SEED + helper,
        "setup.sh": "#!/bin/sh\necho setting up\n",
      },
      // The branch deletes only the dead helper and edits a script.
      branchFiles: {
        [SWEEPER]: SWEEPER_SEED,
        "setup.sh": "#!/bin/sh\necho setting up the host\n",
      },
      baseCommits: [{
        [SWEEPER]: SWEEPER_FIXED + helper,
        [FIX_TEST]: FIX_TEST_TEXT,
      }],
    });
    // The resolution keeps the pre-fix sweep() and the fix's test.
    await resolveWithPort(dir, SWEEPER_SEED);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a fix's regression case dropped from a test file the branch thinned is refused", async () => {
  await withTempDir(async (dir) => {
    const sweeperTest = "tests/sweeper_test.ts";
    const oldCase =
      'Deno.test("an old case", () => {\n  legacyAssertion();\n});\n';
    const keptCase =
      'Deno.test("a kept case", () => {\n  keptAssertion();\n});\n';
    const newCase =
      'Deno.test("the agent-state root is swept", () => {\n  assertBothRootsSwept();\n});\n';
    const { sinceRef } = await buildPort(dir, {
      extraSeed: {
        [sweeperTest]: keptCase + oldCase,
        "tests/other_test.ts": 'Deno.test("other", () => {});\n',
      },
      branchFiles: { [sweeperTest]: keptCase, [PORT]: PORT_TEXT },
      baseCommits: [{
        [SWEEPER]: SWEEPER_FIXED,
        [sweeperTest]: keptCase + oldCase + newCase,
        "tests/other_test.ts": 'Deno.test("other, renamed", () => {});\n',
      }],
    });
    // The result keeps the source fix and the other test, but not the new case.
    await write(dir, { [sweeperTest]: keptCase });
    await git(dir, ["add", sweeperTest]);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [sweeperTest]);
  });
});

Deno.test("code moved unchanged to another file of the same language is not a port", async () => {
  await withTempDir(async (dir) => {
    const core = SWEEPER_SEED.replace(
      /^export interface SweepResult \{\n {2}removed: number;\n\}\n\n/,
      'import type { SweepResult } from "./sweeper.ts";\n\n',
    );
    const { sinceRef } = await buildPort(dir, {
      extraSeed: { "setup.sh": "#!/bin/sh\necho setting up\n" },
      // The branch splits the module: sweep() moves to lib/sweep_core.ts.
      branchFiles: {
        [SWEEPER]:
          `export { sweep } from "./sweep_core.ts";\n${SWEEPER_PORTED}`,
        "lib/sweep_core.ts": core,
        "setup.sh": "#!/bin/sh\necho setting up the host\n",
      },
    });
    await resolveWithPort(
      dir,
      `export { sweep } from "./sweep_core.ts";\n${SWEEPER_PORTED}`,
    );

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a configuration edit beside the deletion is not ported code", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir, {
      extraSeed: { "Cargo.toml": '[package]\nversion = "0.2.0"\n' },
      branchFiles: {
        [SWEEPER]: SWEEPER_PORTED,
        "Cargo.toml": '[package]\nversion = "0.2.1"\n',
      },
    });
    await resolveWithPort(dir);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("a sibling extension of the same language is not another language", async () => {
  await withTempDir(async (dir) => {
    const { sinceRef } = await buildPort(dir, {
      extraSeed: { "web/App.tsx": "export const App = () => null;\n" },
      branchFiles: {
        [SWEEPER]: SWEEPER_PORTED,
        "web/App.tsx": "export const App = () => <main />;\n",
      },
    });
    await resolveWithPort(dir);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [SWEEPER]);
  });
});

Deno.test("an extensionless script is never excused as a port", async () => {
  await withTempDir(async (dir) => {
    const hook = "hooks/pre-commit";
    const hookSeed = "#!/bin/bash\nset -euo pipefail\nrun_lint_checks\n";
    const hookFixed =
      "#!/bin/bash\nset -euo pipefail\nrun_lint_checks\nrefuse_secret_files\n";
    const { sinceRef } = await buildPort(dir, {
      extraSeed: { [hook]: hookSeed, "quality.sh": "#!/bin/sh\necho ok\n" },
      branchDeletes: [hook],
      branchFiles: { "quality.sh": "#!/bin/sh\necho checks ok\n" },
      baseCommits: [{
        [hook]: hookFixed,
        "tests/hooks_pre_commit_test.ts":
          'Deno.test("the hook refuses secret files", () => {});\n',
      }],
    });
    await git(dir, ["rm", "-q", "--ignore-unmatch", hook]);

    assertEquals(droppedPaths(await guard(dir, sinceRef)), [hook]);
  });
});
