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
import { CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS } from "../lib/deno_minimum_dependency_age.ts";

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

// --- Issue #5751: minimum release age is enforced at version selection ---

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

/** Phrases of the removed automatic bypass: none may survive in the prompt. */
const REMOVED_BYPASS = [
  "--minimum-dependency-age=0",
  "regardless of its publish age",
  "Apply the zero age",
  "keeps the 24h floor",
  "**That advisory-clearing bump is applied regardless of the fixed version's publish age.**",
];

Deno.test("ci_fix - minimum release age is a selection rule with no automatic bypass (Issue #5751)", async () => {
  const prompt = await renderAuditFailure();
  const lower = prompt.toLowerCase();

  // The audits covered.
  assertStringIncludes(lower, "dependency audit failures");
  assertStringIncludes(lower, "deno audit");
  assertStringIncludes(lower, "cargo audit");
  assertStringIncludes(lower, "ghsa");
  assertStringIncludes(lower, "rustsec");
  assertStringIncludes(
    prompt,
    "goes to the newest release outside the repository's minimum-age window that clears the advisory",
  );
  assertStringIncludes(
    prompt,
    "Minimum release age is a version-selection rule (Issue #5751)",
  );

  // The old bypass is gone.
  for (const phrase of REMOVED_BYPASS) {
    assertEquals(
      prompt.includes(phrase),
      false,
      `the removed bypass phrase remains: ${phrase}`,
    );
  }

  // Never a config edit, never a lower age.
  assertStringIncludes(
    prompt,
    "Never pass `--minimum-dependency-age` with an age below the configured one",
  );
  assertStringIncludes(
    prompt,
    "never edit the repository's `minimumDependencyAge` config",
  );
  assertStringIncludes(
    prompt,
    "its `exclude` globs or a `minimumReleaseAge` rule",
  );
});

Deno.test("ci_fix - the window is the configured age and a yanked release is never taken (Issue #5751)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(prompt, "`minimumDependencyAge` in `deno.json`");
  assertStringIncludes(prompt, "`minimumReleaseAge` in `renovate.json`");
  assertStringIncludes(
    prompt,
    "`VIBE_BUMP_QUARANTINE_HOURS` for `bump-deps.sh`",
  );
  assertStringIncludes(
    prompt,
    `a longer configured age is never shortened to ${CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS}h`,
  );
  assertStringIncludes(prompt, "Never take a yanked release.");
  assertStringIncludes(
    prompt,
    "look for an eligible compatible parent version and check the whole resolved graph",
  );
});

Deno.test("ci_fix - when every fixed release is inside the window, make no dependency change (Issue #5751)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "When every release that clears the advisory is still inside the window, make no dependency change.",
  );
  assertStringIncludes(
    prompt,
    "An immature patch alone is not an emergency authorisation",
  );
  assertStringIncludes(prompt, "this run never grants it");
  assertStringIncludes(
    prompt,
    "Do not remove, replace or vendor the dependency itself only because its fixed release is too young",
  );
  // The reply names when the release becomes eligible.
  assertStringIncludes(prompt, "that release's publish time");
  assertStringIncludes(prompt, "its earliest eligibility");
  // The no-edge fallback points at the in-window case.
  assertStringIncludes(
    prompt,
    'follow "When every release that clears the advisory is still inside the window" below instead.',
  );
  // The base-branch rule agrees with it.
  assertStringIncludes(
    prompt,
    'The one case with no fix to make is an advisory whose every fixed release is still inside the minimum-age window: that run makes no change and replies as "When every release that clears the advisory is still inside the window" below says',
  );
  assertStringIncludes(prompt, "it is not a `Depends on` deferral either");
  assertStringIncludes(prompt, "there is no fixing commit to carry");
  assertStringIncludes(
    prompt,
    'as "Still track a base-branch failure" above describes',
  );
});

Deno.test("ci_fix - the audit exemption names all three override mechanisms (Issue #1847)", async () => {
  const prompt = (await renderAuditFailure()).toLowerCase();

  // Direct bump; npm override for a transitive `deno.lock` entry; Cargo
  // `[patch]` or parent-crate bump for a transitive crate.
  assertStringIncludes(prompt, "direct bump");
  assertStringIncludes(prompt, "deno.json` or `package.json`");
  assertStringIncludes(prompt, "override");
  assertStringIncludes(prompt, "deno.lock");
  assertStringIncludes(prompt, "cargo.toml` `[patch]`");
  assertStringIncludes(prompt, "parent crate");

  // The reproduction loop is the audit command itself.
  assertStringIncludes(prompt, "red-capable command");
  assertStringIncludes(prompt, "watch it go green before you push");
});

Deno.test("ci_fix - every other bump in the run keeps the same window (Issue #5751)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "Any other bump you make in the same run keeps the same window",
  );
  assertStringIncludes(prompt, "VIBE_BUMP_QUARANTINE_HOURS");
  assertStringIncludes(
    prompt,
    "Do not sweep unrelated dependencies forward while you are in the manifest",
  );

  // No template placeholder survives rendering.
  assertEquals(
    /\{\{[A-Z_]+\}\}/.test(prompt),
    false,
    "an unsubstituted {{PLACEHOLDER}} remains in the rendered prompt",
  );
});

Deno.test("ci_fix - the window covers every version a parent bump moves, read from any-depth lockfiles (Issue #4437)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "Every other version the change moves in the lockfile, including the crates a parent bump pulls in, must be outside the window too",
  );
  assertStringIncludes(prompt, "cargo update -p <crate> --precise <version>");
  assertStringIncludes(
    prompt,
    "do not let `cargo update` or a bare `deno outdated --update` default to the newest",
  );
  // PR #4450 review: a bare `Cargo.lock deno.lock` pathspec matches only the
  // root lockfiles, so a nested one (worker/deno/deno.lock, fuzz/Cargo.lock)
  // showed no moved version to hold. The wildcard pathspec reads every depth.
  assertStringIncludes(
    prompt,
    "run `git diff -- '*Cargo.lock' '*deno.lock'` from the repository root after the update",
  );
  assertStringIncludes(
    prompt,
    "so this reads every lockfile at any depth",
  );
  assertEquals(
    prompt.includes("read `git diff -- Cargo.lock deno.lock`"),
    false,
    "the root-only lockfile diff misses a nested lockfile",
  );
  // A moved version the fix requires with no eligible release means no
  // eligible graph clears the advisory yet.
  assertStringIncludes(
    prompt,
    "means no eligible graph clears the advisory yet: treat it as the case below",
  );
  assertEquals(
    prompt.includes("or by editing the manifest and lockfile directly"),
    false,
  );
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
