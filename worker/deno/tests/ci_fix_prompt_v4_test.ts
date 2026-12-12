/**
 * Tests for prompts/ci_fix/v4.md (Issue #1692).
 *
 * v4 surfaces the failure classification (Issue #1690) in the prompt and
 * forces Claude to write `.pr_response_message` even when no code change is
 * applied. The renderer substitutes `{{FAILURE_CLASSIFICATION}}` from a real
 * `classifyCiFailure()` call.
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildCiFixPrompt,
  formatCiFailureClassification,
  RED_DEFAULT_BRANCH_REPAIR_NOTE,
} from "../lib/prompt_builder.ts";
import type { CiAnnotation } from "../lib/ci_failure_classifier.ts";
import {
  buildMilestone,
  CAP_FIX_STEP,
  git,
  REPLAY_STEP,
  withTempDir,
} from "./support/delivered_fix_fixture.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

Deno.test("ci_fix v4 - renderer substitutes FAILURE_CLASSIFICATION for semgrep", async () => {
  const annotations: CiAnnotation[] = [
    {
      message: "Blocking code rules fired",
      title: "semgrep finding",
      path: "src/foo.ts",
    },
  ];
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "42",
    checkName: "semgrep",
    annotationDetails: "semgrep finding in src/foo.ts",
    annotations,
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (result.ok) {
    // Classification should be embedded in the rendered prompt.
    assertStringIncludes(result.value.prompt, "code-fix-required");
    assertStringIncludes(result.value.prompt, "semgrep");
    // Matched signals should be surfaced.
    assertStringIncludes(result.value.prompt, "check:semgrep");
    // The placeholder must be substituted, not retained verbatim.
    assertEquals(
      result.value.prompt.includes("{{FAILURE_CLASSIFICATION}}"),
      false,
    );
  }
});

Deno.test("ci_fix v4 - renderer substitutes FAILURE_CLASSIFICATION for timing", async () => {
  const annotations: CiAnnotation[] = [
    { message: "test timed out after 60s", title: "timeout", path: "" },
  ];
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "43",
    checkName: "test",
    annotationDetails: "test timed out",
    annotations,
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (result.ok) {
    assertStringIncludes(result.value.prompt, "timing");
    assertStringIncludes(result.value.prompt, "timed out");
  }
});

Deno.test("ci_fix v4 - renderer falls back to unknown when no annotations", async () => {
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "44",
    checkName: "build",
    annotationDetails: "no specific annotations",
    annotations: [],
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (result.ok) {
    assertStringIncludes(result.value.prompt, "unknown");
  }
});

Deno.test("formatCiFailureClassification - a history-rewrite failure tells the run not to rewrite (Issue #630)", () => {
  const block = formatCiFailureClassification({
    category: "history-rewrite-required",
    reason: "secret scan 'gitleaks' judges the commit range",
    signals: ["check:gitleaks"],
  });

  // Fix the content, commit normally — the worker does the rebuild, under
  // guards a coding run cannot check for itself.
  assertStringIncludes(block, "commit it normally");
  assertStringIncludes(block, "Do NOT run");
  assertStringIncludes(block, "--amend");
  // And never echo the value it just removed.
  assertStringIncludes(block, "Never");
  assertStringIncludes(block, "variable or file name");
});

Deno.test("formatCiFailureClassification - other categories carry no rebuild instruction", () => {
  const block = formatCiFailureClassification({
    category: "code-fix-required",
    reason: "semgrep finding",
    signals: ["check:semgrep"],
  });
  assertEquals(block.includes("Do NOT run"), false);
});

// --- Issue #1847: an advisory-clearing bump is exempt from the 24h floor ---

// --- Issue #2467: the supply-chain-gate inventory remedy is mechanical ---

/** Render the CI-fix prompt for a failing `supply-chain-gate` check. */
async function renderInventoryStaleFailure(
  annotations: CiAnnotation[] = [
    {
      message:
        "[inventory-stale] dependency inventory is stale — run supply-chain-gate --write-inventory and commit the result",
      title: "supply-chain-gate",
      path: "docs/audits/dependency-inventory.md",
    },
  ],
): Promise<string> {
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "45",
    checkName: "supply-chain-gate",
    annotationDetails: "inventory-stale in docs/audits/dependency-inventory.md",
    annotations,
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (!result.ok) throw new Error("ci_fix prompt failed to build");
  return result.value.prompt;
}

Deno.test("ci_fix - an inventory-stale supply-chain-gate failure is fixed by regenerating the inventory (Issue #2467)", async () => {
  const prompt = (await renderInventoryStaleFailure()).toLowerCase();

  // The remedy: regenerate and commit, never hand-edit.
  assertStringIncludes(prompt, "supply-chain gate failures");
  assertStringIncludes(prompt, "--write-inventory");
  assertStringIncludes(prompt, "do not hand-edit");
  // Any other supply-chain finding is a real posture issue, never a suppress.
  assertStringIncludes(prompt, "never disable");
});

Deno.test("ci_fix - an action-pin-comment-drift finding is fixed by deleting the stale leading comment (Issue #5673)", async () => {
  const prompt = (await renderInventoryStaleFailure([
    {
      message:
        "[action-pin-comment-drift] leading comment names peter-evans/create-pull-request@v8.1.1 but the trailing comment says v8.1.3",
      title: "supply-chain-gate",
      path: ".github/workflows/cargo-upgrade.yml",
    },
  ])).toLowerCase();

  assertStringIncludes(prompt, "action-pin-comment-drift");
  // The stale leading comment is deleted; the trailing one is Dependabot's.
  assertStringIncludes(prompt, "delete the leading comment");
  // The bumped SHA is checked against the trailing comment's release.
  assertStringIncludes(prompt, "gh api repos/");
});

/** Render the CI-fix prompt for a failing `deno audit` check. */
async function renderAuditFailure(): Promise<string> {
  const annotations: CiAnnotation[] = [
    {
      message: "GHSA-xxxx-yyyy-zzzz: prototype pollution in left-pad",
      title: "deno audit",
      path: "deno.lock",
    },
  ];
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "45",
    checkName: "deno audit",
    annotationDetails: "GHSA-xxxx-yyyy-zzzz reported by deno audit",
    annotations,
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (!result.ok) throw new Error("ci_fix prompt failed to build");
  return result.value.prompt;
}

Deno.test("ci_fix - dependency age selects an eligible graph rather than a waiting period (Issue #5751)", async () => {
  const prompt = await renderAuditFailure();
  for (
    const phrase of [
      "Minimum age selects the version, not a waiting period for an unrelated PR",
      "newest compatible, verified, non-yanked release outside",
      "including every changed transitive dependency",
      "retaining the previous compliant graph or reverting an optional refresh",
      "For an age-gate failure on a routine bump",
      "For a routine bump, do not use an unverified pin, lower the age, alter exclusions, or add an automatic age exemption",
      "Adopting a routine release inside the window still requires explicit maintainer authorisation",
    ]
  ) {
    assertStringIncludes(prompt, phrase);
  }
  assertEquals(prompt.includes("--minimum-dependency-age=0"), false);
});

Deno.test("ci_fix - actionable advisory repair uses eligible versions and verifies every lockfile (Issues #5751 and #5717)", async () => {
  const prompt = await renderAuditFailure();
  for (
    const phrase of [
      "deno audit",
      "cargo audit",
      "GHSA-",
      "RUSTSEC-",
      "fix it in this PR when a suitable eligible fix is due under policy",
      "direct bump",
      "deno.json",
      "package.json",
      "override",
      "deno.lock",
      "Cargo.toml",
      "parent crate",
      "red-capable command",
      "rerun the audit and age gate before pushing",
      "VIBE_BUMP_QUARANTINE_HOURS",
      "minimumDependencyAge",
      "git diff -- '*Cargo.lock' '*deno.lock'",
      "so this reads every lockfile at any depth",
    ]
  ) {
    assertStringIncludes(prompt, phrase);
  }
  assertEquals(
    prompt.includes("read `git diff -- Cargo.lock deno.lock`"),
    false,
  );
  assertEquals(/\{\{[A-Z_]+\}\}/.test(prompt), false);
});

Deno.test("ci_fix - a security fix is adopted at once, not held by the quarantine", async () => {
  const prompt = await renderAuditFailure();
  for (
    const phrase of [
      "it never holds back a security fix",
      "A security fix is adopted at once.",
      "names as its fixed version is not held by the minimum age",
      "A yank alone is not an advisory",
      "its config is never edited: if Deno's resolver refuses a fix that is still inside the window, make no dependency change",
      "Do not edit the repository's `minimumDependencyAge` config or its `exclude` globs to pass the check",
      "never a yanked release",
      "A security fix needs no exception.",
    ]
  ) {
    assertStringIncludes(prompt, phrase);
  }
  assertEquals(prompt.includes("including a patch that is too young"), false);
});

Deno.test("ci_fix - no eligible advisory fix is tracked without bypass or repeated repair (Issues #5751 and #5717)", async () => {
  const prompt = await renderAuditFailure();
  for (
    const phrase of [
      "If no suitable fix exists (no patched release, or only an incompatible one)",
      "recheck when eligibility changes",
      "do not block solely on that advisory",
      "Unknown or failed scans are not no-fix findings",
      "never merge red",
      "Do not churn pins, repeatedly run AI repair or rerun an unchanged failing check",
    ]
  ) {
    assertStringIncludes(prompt, phrase);
  }
});

Deno.test("buildCiFixPrompt - a repair PR for a red default branch is told not to defer to its base, and an ordinary PR is not (Issue #5437)", async () => {
  const base = {
    repo: "owner/repo",
    prNumber: "44",
    checkName: "gitleaks / gitleaks",
    annotationDetails: "leak in docs/x.md",
    annotations: [],
    promptsDir: PROMPTS_DIR,
  };
  const repair = await buildCiFixPrompt({
    ...base,
    repairsDefaultBranch: true,
  });
  const ordinary = await buildCiFixPrompt(base);
  assertEquals(repair.ok && ordinary.ok, true);
  if (repair.ok && ordinary.ok) {
    assertStringIncludes(repair.value.prompt, RED_DEFAULT_BRANCH_REPAIR_NOTE);
    assertEquals(
      ordinary.value.prompt.includes(RED_DEFAULT_BRANCH_REPAIR_NOTE),
      false,
    );
  }
});

Deno.test("ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691)", async () => {
  const result = await buildCiFixPrompt({
    repo: "owner/repo",
    prNumber: "46",
    checkName: "test",
    annotationDetails: "assertion expects the old value",
    annotations: [],
    promptsDir: PROMPTS_DIR,
  });
  assertEquals(result.ok, true);
  if (!result.ok) throw new Error("ci_fix prompt failed to build");
  assertStringIncludes(
    result.value.prompt,
    "a failing test expects a value or behaviour contradicted by a delivered fix on the current trusted base, including when that base is already an ancestor of the PR head",
  );
  assertStringIncludes(
    result.value.prompt,
    "never restore the obsolete value or revert the delivered fix to make an old test pass",
  );
  assertStringIncludes(
    result.value.prompt,
    "An empty compare is not evidence that the stale expectation is approved.",
  );
  assertEquals(
    result.value.prompt.includes("{{DELIVERED_FIX_REPAIR_RULE}}"),
    false,
  );
});

Deno.test("ci_fix - an already-synchronised branch still checks stale expectations against the trusted base (Issue #5691)", async () => {
  await withTempDir(async (dir) => {
    await buildMilestone(dir, [REPLAY_STEP, CAP_FIX_STEP]);
    assertEquals(await git(dir, ["diff", "HEAD...main"]), "");
    const stale = await git(dir, ["show", "HEAD:src/replay_test.ts"]);
    const current = await git(dir, ["show", "main:src/caps_test.ts"]);
    assertStringIncludes(stale, "30_840");
    assertStringIncludes(current, "2_200");
    const result = await buildCiFixPrompt({
      repo: "owner/repo",
      prNumber: "46",
      checkName: "test",
      annotationDetails: "Stale expectation: " + stale + "\nCurrent base: " +
        current,
      annotations: [],
      promptsDir: PROMPTS_DIR,
    });
    assertEquals(result.ok, true);
    if (!result.ok) throw new Error("ci_fix prompt failed to build");
    for (
      const phrase of [
        "including when that base is already an ancestor of the PR head",
        "a later change only supersedes a delivered fix once it is approved onto the base branch",
        "a deliberate new contract change requires explicit trusted authorisation and independent review",
        "Always read the failing expectation and relevant implementation/tests at the current trusted base",
        "contents/<path>?ref=<base-branch>",
        "commits?sha=<base-branch>&path=<path>",
        "An empty compare is not evidence that the stale expectation is approved.",
        "unless the governing issue explicitly authorises a new contract change",
      ]
    ) {
      assertStringIncludes(result.value.prompt, phrase);
    }
  });
});
