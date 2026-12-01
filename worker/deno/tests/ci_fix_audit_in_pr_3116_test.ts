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
      "is fixed in this PR even when the same advisory is red on the base branch",
      "Never end the reply with `Depends on owner/repo#N` for it",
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
      "upgraded to a patched release",
      "the dependency edge that pulls the vulnerable package in was removed or replaced",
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
      "Only when no edge can be upgraded, removed or replaced",
      "replace it with a maintained alternative, or vendor the part of it the code uses",
      "Never add `needs-human` for an audit",
      "naming the advisory ID",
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
      "Every open PR that is red on the same advisory fixes it itself; none waits for another",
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
      "This deferral does not apply to a dependency-audit check",
      "Dependency audit failures",
      "When the same check fails on the **base branch**",
      "Depends on owner/repo#N",
      "Search before you file",
      "Every other check already red on the base branch defers as below",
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
      "That CI-fix deferral never covers a dependency-audit check",
      "a CI-fix run fixes it in the PR",
      "Dependency audit failures",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
  const exceptionIndex = text.indexOf("A CI-fix run is the exception");
  const carveOutIndex = text.indexOf(
    "That CI-fix deferral never covers a dependency-audit check",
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
      // #3141 has landed: the worker refuses the Depends-on deferral for an
      // audit check (_resolveBaseBranchDeferral), so the doc states that.
      "stSoftwareAU/VibeCoder#3141",
      "refuses a `Depends on` deferral for a dependency-audit check",
      // The canonical policy for a too-young fix and the no-suitable-fix path.
      "release-gating-and-upstream-cves-organisation-wide",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
}

Deno.test("Issue #5716 - ci_fix Dependency audit failures section records a no-suitable-fix advisory on its one tracking issue", async () => {
  const doc = await readRepoDoc("prompts/ci_fix/prompt.md");
  const text = flat(section(doc, "Dependency audit failures"));
  for (
    const phrase of [
      "When no suitable fix exists, make no bump",
      "Do not end the reply with `Depends on`",
      "Record the advisory on its one tracking issue",
      "the earliest eligibility or recheck time (the publication time plus the repository's minimum dependency age)",
      "reassess it on later runs, update that same issue",
      "first-seen date",
      "disclosure date",
      "fix-available date",
      "explicit remediation deadline",
      "one issue per advisory",
      "the reason",
      "the candidate version",
      "its publication time",
      "the earliest eligibility or recheck time",
      "compatibility or mitigation notes",
      "promote it when a suitable fix appears",
      "naming the advisory ID, the tracking issue and the earliest eligibility time",
      "still counts this as a failed fix attempt until the advisory lifecycle lands in the worker (stSoftwareAU/VibeCoder#5716)",
      "Never add `needs-human` for an audit",
      "A patched release too young for the repository's configured minimum dependency age is not a suitable fix.",
      "release-gating-and-upstream-cves-organisation-wide",
    ]
  ) {
    assertStringIncludes(text, phrase);
  }
});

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
