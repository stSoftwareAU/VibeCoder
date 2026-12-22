/**
 * A merge-only `skipped` resolution verdict lands unverified (Issue #4326).
 *
 * `judgeResolutionVerdict` turns a `skipped` verdict into a refusal, because a
 * resolution nothing verified is not a resolution (Issue #1559). A merge-only
 * gate marks its verdict `landUnverified`, and only that verdict is let through.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { judgeResolutionVerdict } from "../lib/milestone_gate_repair.ts";
import { checkMergedTree } from "../lib/milestone_merge_gate.ts";
import { verifyResolvedTree } from "../lib/milestone_resolution_gate.ts";
import { buildConflictEscalationComment } from "../lib/milestone_sync_conflict.ts";

Deno.test("judgeResolutionVerdict - a skipped verdict is a refusal (Issue #1559)", () => {
  const verdict = judgeResolutionVerdict({
    status: "skipped",
    detail: "nothing to run",
    output: "",
  });
  assertEquals(verdict.status, "failed");
  assertStringIncludes(verdict.detail, "cannot be verified");
});

Deno.test("judgeResolutionVerdict - a skipped verdict marked landUnverified passes through unchanged (Issue #4326)", () => {
  const skipped = {
    status: "skipped" as const,
    detail: "left to the repository's CI",
    output: "",
    landUnverified: true,
  };
  assertEquals(judgeResolutionVerdict(skipped), skipped);
});

Deno.test("judgeResolutionVerdict - landUnverified does not soften a failure (Issue #4326)", () => {
  const failed = {
    status: "failed" as const,
    detail: "the check refused the tree",
    output: "",
    landUnverified: true,
  };
  assertEquals(judgeResolutionVerdict(failed).status, "failed");
});

Deno.test("buildConflictEscalationComment - an unverified auto resolution says the tree was not checked, a verified one says it was (Issue #4326)", () => {
  const base = {
    repo: "org/repo",
    milestoneBranch: "milestone/4326",
    defaultBranch: "main",
    tips: [],
    landing: { kind: "tip" as const, branch: "milestone/4326", sha: "bbb" },
  };
  const conflict = {
    files: ["scan.ts"],
    milestoneSha: "aaa",
    defaultSha: "bbb",
    resolution: "auto" as const,
    decisions: [],
  };

  const verified = buildConflictEscalationComment({ ...base, conflict });
  assertStringIncludes(verified, "passed the repository's own check");
  assertEquals(verified.includes("NOT checked"), false);

  const unverified = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, unverified: true },
  });
  assertStringIncludes(unverified, "NOT checked before it landed");
  assertStringIncludes(unverified, "milestone PR's CI builds it");
  assertEquals(unverified.includes("passed the repository's own check"), false);

  const partial = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, cargoSkipped: true },
  });
  assertStringIncludes(partial, "does not claim the cargo half passed");
  assertStringIncludes(
    partial,
    "The checks that ran passed before the merge landed",
  );
  assertStringIncludes(
    partial,
    "a cargo check or cargo test timed out or could not reach the crate registry",
  );
  assertEquals(partial.includes("Deno checks passed"), false);
  assertEquals(partial.includes("passed the repository's own check"), false);
  assertEquals(partial.includes("NOT checked before it landed"), false);
});

Deno.test("buildConflictEscalationComment - a Deno task left to CI says it did not run and does not claim it passed (Issue #4422)", () => {
  const base = {
    repo: "org/repo",
    milestoneBranch: "milestone/4422",
    defaultBranch: "main",
    tips: [],
    landing: { kind: "tip" as const, branch: "milestone/4422", sha: "bbb" },
  };
  const conflict = {
    files: ["web/main_test.ts"],
    milestoneSha: "aaa",
    defaultSha: "bbb",
    resolution: "auto" as const,
    decisions: [],
  };
  const left =
    "deno task test in /w/web could not fetch its remote modules (0: error sending request for url (https://esm.sh/x))";

  const passed = buildConflictEscalationComment({ ...base, conflict });
  assertStringIncludes(passed, "passed the repository's own check");
  assertEquals(passed.includes("did NOT complete"), false);

  const leftToCi = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, suiteLeftToCi: left },
  });
  assertStringIncludes(leftToCi, "The checks that ran passed, but");
  assertStringIncludes(leftToCi, left);
  assertStringIncludes(leftToCi, "did NOT complete");
  assertStringIncludes(
    leftToCi,
    "does not claim it passed (Issues #4422, #5957)",
  );
  assertStringIncludes(leftToCi, "milestone PR's CI runs it");
  assertEquals(leftToCi.includes("passed the repository's own check"), false);
  assertEquals(leftToCi.includes("Cargo did not complete either"), false);

  const withCargo = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, suiteLeftToCi: left, cargoSkipped: true },
  });
  assertStringIncludes(withCargo, "did NOT complete");
  assertStringIncludes(
    withCargo,
    "Cargo did not complete either (Issues #4326, #4786)",
  );
  assertEquals(withCargo.includes("passed the repository's own check"), false);

  const sharedFailure = buildConflictEscalationComment({
    ...base,
    conflict: {
      ...conflict,
      suiteLeftToCi:
        "quality.sh failed at 'lint' exactly as the default branch tip does (Issue #5957)",
    },
  });
  assertStringIncludes(sharedFailure, "quality.sh failed at 'lint'");
  assertStringIncludes(sharedFailure, "did NOT complete on this host");
  assertEquals(sharedFailure.includes("module host"), false);
});

Deno.test("buildConflictEscalationComment - a type check left to CI says it did not run and does not claim it passed (Issue #4441)", () => {
  const base = {
    repo: "org/repo",
    milestoneBranch: "milestone/4441",
    defaultBranch: "main",
    tips: [],
    landing: { kind: "tip" as const, branch: "milestone/4441", sha: "bbb" },
  };
  const conflict = {
    files: ["web/main_test.ts"],
    milestoneSha: "aaa",
    defaultSha: "bbb",
    resolution: "auto" as const,
    decisions: [],
  };
  const left =
    "deno task check in /w/web could not fetch its remote modules (0: error sending request for url (https://esm.sh/x))";
  const suite =
    "deno task test in /w/web could not fetch its remote modules (0: error sending request for url (https://esm.sh/y))";

  const checkLeft = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, checkLeftToCi: left },
  });
  assertStringIncludes(checkLeft, "did NOT run");
  assertStringIncludes(checkLeft, "does not claim it passed (Issue #4441)");
  assertStringIncludes(checkLeft, left);
  assertStringIncludes(checkLeft, "milestone PR's CI runs it");
  assertEquals(
    checkLeft.includes("The merged tree passed the repository's own check"),
    false,
  );
  assertEquals(checkLeft.includes("The same applies to"), false);

  const both = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, checkLeftToCi: left, suiteLeftToCi: suite },
  });
  assertStringIncludes(both, "does not claim it passed (Issue #4441)");
  assertEquals(both.includes("The same applies to"), false);
  assertStringIncludes(
    both,
    `${suite}: that check did NOT complete on this host either`,
  );
  assertEquals(
    both.includes("The merged tree passed the repository's own check"),
    false,
  );

  const withCargo = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, checkLeftToCi: left, cargoSkipped: true },
  });
  assertStringIncludes(
    withCargo,
    "Cargo did not complete either (Issues #4326, #4786)",
  );
});

Deno.test("buildConflictEscalationComment - a shared quality.sh failure left to CI names the step and says it did not complete here (Issue #5957)", () => {
  const base = {
    repo: "org/repo",
    milestoneBranch: "milestone/5957",
    defaultBranch: "main",
    tips: [],
    landing: { kind: "tip" as const, branch: "milestone/5957", sha: "bbb" },
  };
  const conflict = {
    files: ["web/main_test.ts"],
    milestoneSha: "aaa",
    defaultSha: "bbb",
    resolution: "auto" as const,
    decisions: [],
  };
  const left =
    "deno task check in /w/web could not fetch its remote modules (0: error sending request for url (https://esm.sh/x))";
  const suite =
    "./quality.sh in /x verified the steps it reported passing ('✅ ESLint passed'); it failed (exit 1) at '❌ Cypress install failed', which the default branch tip abc123 fails identically, so that step and every step after it did not complete here — left to the milestone PR's CI (Issue #5957)";

  const both = buildConflictEscalationComment({
    ...base,
    conflict: { ...conflict, checkLeftToCi: left, suiteLeftToCi: suite },
  });
  assertStringIncludes(
    both,
    `${suite}: that check did NOT complete on this host either`,
  );
  assertStringIncludes(both, "does not claim it passed (Issue #4441)");
  assertEquals(both.includes("The same applies to"), false);
});

Deno.test("judgeResolutionVerdict - a cargo-only tree stopped by an unreachable registry is refused end to end (Issue #4786)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${dir}/Cargo.toml`,
      '[package]\nname = "demo"\nversion = "0.1.0"\n',
    );
    const gap = [
      "error: failed to get `serde` as a dependency of package `demo v0.1.0`",
      "Caused by:",
      "  failed to query replaced source registry `crates-io`",
      "  Updating crates.io index",
      "warning: spurious network error (3 tries remaining): " +
      "[6] Could not resolve host: index.crates.io",
      "error: unable to update registry `crates-io`",
      "Caused by:",
      "  failed to fetch `https://index.crates.io/config.json`",
      "  [6] Could not resolve host: index.crates.io",
    ].join("\n");
    const verdict = await verifyResolvedTree(
      dir,
      () => Promise.resolve({ code: 0, output: "" }),
      (d) =>
        checkMergedTree(
          d,
          () => Promise.resolve({ code: 101, output: gap }),
          () => Promise.resolve(false),
        ),
      () => 0,
      () => Promise.resolve(false),
    );
    const judged = judgeResolutionVerdict(verdict);
    assertEquals(judged.status, "failed", judged.detail);
    assertEquals(judged.landUnverified, undefined);
    assertStringIncludes(
      judged.detail,
      "cannot be verified is not a resolution",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
