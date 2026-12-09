/**
 * Doc-drift test for Issue #3140: a red dependency audit is fixed in the
 * CI-fix PR rather than deferred to the base-branch "depends on" escape,
 * and the carve-out is scoped to the CI-fix exception rather than stated as
 * a general rule.
 */

import { assert, assertStringIncludes } from "@std/assert";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

Deno.test("Issue #3140 - ci_fix Dependency audit failures section covers the base-branch carve-out", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Dependency audit failures"));
  for (
    const phrase of [
      "fix it in this PR when a suitable eligible fix is due under policy, even if the base is red",
      "Never end an actionable repair with `Depends on owner/repo#N`",
      "`deno audit`, `cargo audit`, or any check whose log reports a `GHSA-` or `RUSTSEC-` advisory",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

Deno.test("Issue #3140 - ci_fix Dependency audit failures section covers what counts as fixed and the ignore ban", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Dependency audit failures"));
  for (
    const phrase of [
      "tested removal/replacement of the vulnerable edge",
      "Check compatibility, publication age and all resolved versions",
      "An `--ignore` flag or allow-list entry never counts as fixed, and neither does editing the audit workflow or the audit command",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

Deno.test("Issue #4304 - ci_fix Dependency audit failures section replaces or vendors, never needs-human", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Dependency audit failures"));
  for (
    const phrase of [
      "If no suitable fix exists (no patched release, or only an incompatible one)",
      "Consider a maintained alternative or tested removal",
      "Never add `needs-human` merely for an advisory with no eligible fix",
      "track the advisory ID and its eligibility evidence",
      "An unchanged advisory with no suitable fix is not a repair for this PR: it is passed as a tracked risk, so make no dependency change",
      "reply naming the advisory ID, the dependency and version, and why no suitable fix exists",
      "do not retry repairs",
      "Newly introduced or worsened exposure still fails",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
  assert(
    !text.includes("add `needs-human` to the PR"),
    "the audit section must not hand the PR to a human",
  );
});

Deno.test("Issue #3140 - ci_fix Dependency audit failures section covers the tracking issue and several-PRs rule", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Dependency audit failures"));
  for (
    const phrase of [
      "--state open",
      "descriptive labels only",
      "`Fixes #N`",
      "the same-repo form",
      "the fixing commit message",
      "docs/archive/pr-summaries/pr-summary-<issue>.md",
      "A PR comment does not close the issue",
      "The worker's merged-PR sweep reads the pull request body only",
      "only a same-repo `#N`",
      "`Fixes owner/repo#N` is not",
      "even if the base is red or another PR carries the fix",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

Deno.test("Issue #3140 - ci_fix Base-branch failures section excludes dependency audits but keeps the other deferral", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Base-branch failures"));
  for (
    const phrase of [
      "Not for an actionable dependency audit.",
      "Dependency audit failures",
      "When the same check fails on the **base branch**",
      "Depends on owner/repo#N",
      "Search before you file",
      "Every other check already red on the base branch defers as below",
      "never excuses a dependency-audit finding with a suitable fix due under policy, even when the base branch is red",
      "is passed as a tracked risk and is not repaired or retried",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

/**
 * Both documents repeat the same CI-fix carve-out: the exception that lets a
 * CI-fix run defer to `Depends on owner/repo#N` never covers a dependency
 * audit. Shared so the two call sites cannot drift apart. Scoped to the
 * named section — a whole-file check would stay green if the carve-out were
 * moved into an unrelated section (CODING-STANDARDS.md, "Documentation-drift
 * tests", condition 1).
 */
async function assertCiFixAuditScoping(
  relative: string,
  title: string,
): Promise<void> {
  const doc = await readRepoDoc(relative);
  const text = flat(section(doc, title));
  for (
    const phrase of [
      "A CI-fix run is the exception",
      "deferral never excuses a dependency-audit finding with a suitable fix due under policy",
      "even when the base branch is red",
      "track",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
  const exceptionIndex = text.indexOf("A CI-fix run is the exception");
  const carveOutIndex = text.indexOf(
    "deferral never excuses a dependency-audit finding with a suitable fix due under policy",
  );
  assert(
    carveOutIndex > exceptionIndex,
    "the dependency-audit carve-out must come after the CI-fix exception it scopes",
  );
  assert(
    carveOutIndex - exceptionIndex < 600,
    "the dependency-audit carve-out must sit inside the CI-fix exception, not read as a general rule",
  );
}

Deno.test("Issue #3140 - coding_guidelines prompt scopes the audit carve-out inside the CI-fix exception", async () => {
  await assertCiFixAuditScoping(
    "prompts/coding_guidelines/prompt.md",
    "Blocked on another issue",
  );
});

Deno.test("Issue #3140 - CODING-STANDARDS scopes the audit carve-out inside the CI-fix exception", async () => {
  await assertCiFixAuditScoping(
    "CODING-STANDARDS.md",
    "PR Summary and Evidence",
  );
});

/**
 * Wording the CI-fix manual and the prompt index share for the last resort.
 * Issue #4304 replaced the `needs-human` hand-off with replacing or vendoring
 * the dependency, so the shared phrase names that instead.
 */
const SHARED_ESCALATION =
  "the dependency replaced or vendored, never handed to a human";

/**
 * The operator manual and the prompt index must name the same exception the
 * prompt does, and point at the section that states it. Scoped to the named
 * section for the same reason as `assertCiFixAuditScoping` above.
 * `escalation` is the document's own wording for the last resort.
 */
async function assertAuditExceptionLinked(
  relative: string,
  title: string,
  escalation: string = SHARED_ESCALATION,
): Promise<void> {
  const doc = await readRepoDoc(relative);
  const text = flat(section(doc, title));
  for (
    const phrase of [
      "fixed in the PR even when the base is red",
      "never deferred",
      escalation,
      "only when no edge can be upgraded, removed or replaced",
      "prompts/ci_fix/prompt.md#dependency-audit-failures",
      // The claim is scoped to what the prompt instructs, not a worker
      // guarantee — #3141 (still open) is what would make it one.
      "stSoftwareAU/VibeCoder#3141",
      "does not enforce this exception",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
}

Deno.test("Issue #3140 - CI-fix manual states the audit exception and links the prompt", async () => {
  await assertAuditExceptionLinked(
    "docs/workflows/ci-fix.md",
    "Decision points and exceptions",
  );
});

Deno.test("Issue #3140 - prompt index states the audit exception and links the prompt", async () => {
  await assertAuditExceptionLinked("docs/PROMPTS.md", "Prompt types and goals");
});

Deno.test("Issue #3140 - advisory-triage manual states the audit exception and links the prompt", async () => {
  await assertAuditExceptionLinked(
    "docs/security-advisory-triage.md",
    "Emergency dependency override",
    "it never adds `needs-human`",
  );
});
