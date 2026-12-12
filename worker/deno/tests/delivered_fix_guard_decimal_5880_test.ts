/**
 * The delivered-fix guard reads a decimal as one value (Issue #5880).
 *
 * A decimal such as `331.67` is the value `331.67`, not the integer `331`. The
 * guard must neither refuse a branch that carries a different decimal (a false
 * refusal) nor miss a branch that restores the obsolete one (a missed
 * regression). These tests build real git histories and run the guard against
 * them, as the 5691 suite does. The gate wrapper is driven with stub gates.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestone,
  realGit,
  withTempDir,
} from "./support/delivered_fix_fixture.ts";
import {
  checkDeliveredFixes,
  type DeliveredFixFinding,
  type DeliveredFixGuardOutcome,
  withDeliveredFixGuard,
} from "../lib/delivered_fix_guard.ts";
import type {
  MergeGateFn,
  MergeGateOutcome,
} from "../lib/milestone_merge_gate.ts";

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

/** The gate verdict the guard wrapper gives the milestone, over a passing gate. */
function gateVerdict(dir: string, sinceRef: string): Promise<MergeGateOutcome> {
  return withDeliveredFixGuard(stubGate(PASSED).gate, {
    git: realGit(dir),
    sinceRef,
    baseRef: "main",
  })(dir);
}

/**
 * Seeds `main`, delivers the base fix on `main`, then adds the branch's own
 * files on the milestone and merges `main` in. Returns the pre-merge head.
 */
function replay(
  dir: string,
  seed: Record<string, string>,
  baseFiles: Record<string, string>,
  branchFiles: Record<string, string>,
): Promise<string> {
  return buildMilestone(
    dir,
    [
      { onMain: true, subject: "Deliver the fix", files: baseFiles },
      { onMain: false, subject: "Add the branch work", files: branchFiles },
    ],
    seed,
  );
}

/** Appended to a line so a hostile tail sits beside the value (Issue #5880). */
const HOSTILE_TAIL = ` // ${"1".repeat(20000)}.${"2".repeat(20000)}x`;

Deno.test("a branch's different decimal is not refused in TypeScript (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": "export const FEE_RATE = 331.67;\n" },
      { "src/rates.ts": "export const FEE_RATE = 340.10;\n" },
      { "src/other.ts": "const FEE_RATE = 331.20;\n" },
    );
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals((await gateVerdict(dir, sinceRef)).status, "passed");
  });
});

Deno.test("a branch's different decimal is not refused in YAML (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "fixtures/a.yaml": "open: 331.67\n" },
      { "fixtures/a.yaml": "open: 340.10\n" },
      { "fixtures/b.yaml": "open: 331.20\n" },
    );
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals((await gateVerdict(dir, sinceRef)).status, "passed");
  });
});

Deno.test("a restored decimal is reported with its whole value (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": "export const FEE_RATE = 331.67;\n" },
      { "src/rates.ts": "export const FEE_RATE = 331.25;\n" },
      { "src/other.ts": "const FEE_RATE = 331.67; // copy\n" },
    );
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const finding = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/other.ts",
    );
    assertEquals(finding.value, "331.67");
    assertEquals(finding.fixPath, "src/rates.ts");

    const verdict = await gateVerdict(dir, sinceRef);
    assertEquals(verdict.status, "failed");
    assertStringIncludes(verdict.output, "restores-obsolete-value");
  });
});

Deno.test("trailing zeros in a fraction do not make a different value (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "fixtures/a.yaml": "open: 331.67\n" },
      { "fixtures/a.yaml": "open: 340.10\n" },
      { "fixtures/b.yaml": "open: 331.670\n" },
    );
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const finding = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "fixtures/b.yaml",
    );
    assertEquals(finding.value, "331.67");
  });
});

Deno.test("a non-distinctive decimal is tied to its fix by name (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": "export const FEE_RATE = 500.5;\n" },
      { "src/rates.ts": "export const FEE_RATE = 600.5;\n" },
      { "src/other.ts": "let FEE_RATE = 500.5;\n" },
    );
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const finding = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/other.ts",
    );
    assertEquals(finding.value, "500.5");
  });
});

Deno.test("a non-distinctive decimal under another name is not refused (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": "export const FEE_RATE = 500.5;\n" },
      { "src/rates.ts": "export const FEE_RATE = 600.5;\n" },
      { "src/other.ts": "let OTHER_RATE = 500.5;\n" },
    );
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals((await gateVerdict(dir, sinceRef)).status, "passed");
  });
});

Deno.test("a dotted version or address is not the value of its first part (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": "export const FEE_RATE = 331.67;\n" },
      { "src/rates.ts": "export const FEE_RATE = 340.10;\n" },
      { "src/net.ts": 'export const ADDR = "331.67.1.1";\n' },
    );
    expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "clear",
    );
    assertEquals((await gateVerdict(dir, sinceRef)).status, "passed");
  });
});

Deno.test("a hostile decimal line returns without backtracking (Issue #5880)", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await replay(
      dir,
      { "src/rates.ts": `export const FEE_RATE = 500.5;${HOSTILE_TAIL}\n` },
      { "src/rates.ts": "export const FEE_RATE = 600.5;\n" },
      { "src/other.ts": `let FEE_RATE = 500.5;${HOSTILE_TAIL}\n` },
    );
    const outcome = expectStatus(
      await checkDeliveredFixes({
        git: realGit(dir),
        sinceRef,
        baseRef: "main",
      }),
      "regressed",
    );
    const finding = findingOf(
      outcome.findings,
      "restores-obsolete-value",
      "src/other.ts",
    );
    assertEquals(finding.value, "500.5");
  });
});
