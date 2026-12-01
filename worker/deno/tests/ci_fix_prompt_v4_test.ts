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
import { readRepoDoc, section } from "./support/markdown_docs.ts";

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

// --- Issue #1847 / #4471 / #4437 / #5716: the advisory-clearing bump and the minimum dependency age ---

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

Deno.test("ci_fix - an advisory-clearing bump is not exempt from the minimum dependency age (Issue #5716)", async () => {
  const prompt = (await renderAuditFailure()).toLowerCase();

  // The audits it applies to.
  assertStringIncludes(prompt, "dependency audit failures");
  assertStringIncludes(prompt, "deno audit");
  assertStringIncludes(prompt, "cargo audit");
  assertStringIncludes(prompt, "ghsa");
  assertStringIncludes(prompt, "rustsec");

  // The zero-age flag exists only for the maintainer-authorised override
  // (asserted below); the repository's age config is never edited.
  assertStringIncludes(prompt, "--minimum-dependency-age=0");
  assertStringIncludes(prompt, "edit the repository's");
  assertStringIncludes(prompt, "minimumdependencyage` config or its `exclude`");

  // The too-young rule and the no-suitable-fix path exist only in the new
  // "Dependency audit failures" wording, not in the superseded paragraph.
  assertStringIncludes(
    prompt,
    "a patched release too young for the repository's configured minimum dependency age is not a suitable fix.",
  );
  assertStringIncludes(prompt, "when no suitable fix exists, make no bump");
  assertStringIncludes(prompt, "only when a trusted maintainer");
});

Deno.test("ci_fix - an older release outside the window is preferred to a newer in-window one (Issue #4471)", async () => {
  const prompt = await renderAuditFailure();

  // Choosing an aged release over a newer one still inside the minimum age
  // survives the retirement of the publish-age exemption.
  assertStringIncludes(prompt, "a choice, not a necessity");
  assertStringIncludes(
    prompt,
    "when an older release outside the window already clears the same advisory",
  );
  // The old unconditional sentence must not survive.
  assertEquals(
    prompt.includes(
      "**That advisory-clearing bump is applied regardless of the fixed version's publish age.**",
    ),
    false,
    "the unconditional advisory-clearing bump sentence remains in the prompt",
  );
});

Deno.test("ci_fix - a too-young patched release is no suitable fix, and a zero age needs maintainer authorisation (Issue #5716)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "A patched release too young for the repository's configured minimum dependency age is not a suitable fix.",
  );
  assertStringIncludes(prompt, "there is **no suitable fix**");
  assertStringIncludes(
    prompt,
    "only when a trusted maintainer (an `allowed_authors` member) has commented on the PR or on the advisory's tracking issue authorising the emergency override for that advisory and that one package",
  );
});

Deno.test("ci_fix - no zero age appears outside a maintainer-authorised paragraph (Issue #5716)", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const audit = section(doc, "Dependency audit failures");

  // The retired publish-age exemption must be gone from the section.
  assertEquals(
    audit.includes("applied regardless of its publish age"),
    false,
    "the retired publish-age exemption remains in the audit section",
  );
  // The zero-age flag is present (the override exists), and every paragraph
  // that names it also names the maintainer authorisation.
  assertStringIncludes(audit, "--minimum-dependency-age=0 <pkg>");
  for (const paragraph of audit.split(/\n\s*\n/)) {
    if (paragraph.includes("--minimum-dependency-age=0")) {
      assertStringIncludes(
        paragraph,
        "maintainer",
        "a zero age appears outside the maintainer-authorised case",
      );
    }
  }
});

Deno.test("ci_fix - the audit fix names all three override mechanisms (Issue #1847)", async () => {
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

Deno.test("ci_fix - every other version the run moves keeps the minimum dependency age (Issue #1847)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "Every other version the change moves in the lockfile, including the crates a parent bump pulls in, keeps the repository's minimum dependency age",
  );
  assertStringIncludes(prompt, "VIBE_BUMP_QUARANTINE_HOURS");

  // No template placeholder survives rendering.
  assertEquals(
    /\{\{[A-Z_]+\}\}/.test(prompt),
    false,
    "an unsubstituted {{PLACEHOLDER}} remains in the rendered prompt",
  );
});

Deno.test("ci_fix - the zero age covers the advisory-clearing version only, not the crates a parent bump pulls in (Issue #4437)", async () => {
  const prompt = await renderAuditFailure();

  assertStringIncludes(
    prompt,
    "Apply the zero age to the advisory-clearing version only",
  );
  assertStringIncludes(prompt, "cargo update -p <parent> --precise <version>");
  assertStringIncludes(
    prompt,
    "including the crates a parent bump pulls in, keeps the repository's minimum dependency age",
  );
  assertStringIncludes(prompt, "cargo update -p <crate> --precise <version>");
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
  // Holding a moved version back is allowed only when an older release
  // satisfies the advisory-clearing version's requirement.
  assertStringIncludes(
    prompt,
    "Hold a version back only when an older release satisfies what the advisory-clearing version requires",
  );
  // A required version with no release outside the window is no suitable fix
  // (Issue #5716). It is no longer taken at its oldest release, which the
  // retired carve-out did.
  assertStringIncludes(
    prompt,
    "a version it requires that has no release outside the window meeting that requirement",
  );
  assertStringIncludes(prompt, "there is **no suitable fix**");
  // The old sentence let "edit the manifest and lockfile directly" stand as
  // the whole mechanism for the exemption.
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
