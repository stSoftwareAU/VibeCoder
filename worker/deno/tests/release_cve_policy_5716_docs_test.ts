/**
 * Doc-drift tests for Issue #5716: the organisation-wide release-gating and
 * upstream-CVE policy has one canonical section (CODING-STANDARDS.md) and
 * several restatements. Every pin is scoped to the section it belongs to
 * (CODING-STANDARDS.md, "Documentation-drift tests", condition 1).
 *
 * Australian English spelling used throughout (behaviour, recognised, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  assertPins,
  flat,
  flatWholeFile,
  readRepoDoc,
  section,
} from "./support/markdown_docs.ts";

const CANONICAL_TITLE = "Release Gating and Upstream CVEs";
const ANCHOR = "release-gating-and-upstream-cves-organisation-wide";
const TOO_YOUNG =
  "A patched release too young for the repository's configured minimum dependency age is not a suitable fix.";
const TWINNED_PREFIX = "When the advisory has no suitable fix";

/** GitHub's heading slug: lower-case, punctuation dropped, spaces to hyphens. */
function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

Deno.test("Issue #5716 - CODING-STANDARDS section is anchored by its heading", async () => {
  const doc = await readRepoDoc("CODING-STANDARDS.md");
  const heading = doc.split("\n").find((line) =>
    line.startsWith("## ") && line.includes(CANONICAL_TITLE)
  );
  assert(heading !== undefined, `no "## ${CANONICAL_TITLE}" heading`);
  assertEquals(githubSlug(heading.slice(3)), ANCHOR);
});

Deno.test("Issue #5716 - CODING-STANDARDS section states the outcomes, the too-young rule and the timeframe status", async () => {
  const doc = await readRepoDoc("CODING-STANDARDS.md");
  assertPins(section(doc, CANONICAL_TITLE), [
    "Affected, suitable fix available",
    "Affected, no suitable fix",
    "Not affected or verified fixed",
    "Unknown, incomplete or failed scan",
    "fails validation",
    "no post-merge quality re-gate",
    TOO_YOUNG,
    "not in force",
  ]);
});

/**
 * Every document that restates the policy, with the section each restatement
 * lives in. The restatement must name the canonical anchor and the too-young
 * rule, so a reader who lands on it is sent to the source of truth and sees
 * the same exclusion.
 */
const RESTATEMENTS: readonly [string, string][] = [
  ["prompts/coding_guidelines/prompt.md", "Dependency Bumps and Supply Chain"],
  ["prompts/ci_fix/prompt.md", "Dependency audit failures"],
  ["prompts/pr_review_brief/prompt.md", "Review Mode"],
  ["prompts/github_actions_audit/prompt.md", "checks 42–45"],
  ["docs/security-advisory-triage.md", "Emergency dependency override"],
];

for (const [relative, title] of RESTATEMENTS) {
  Deno.test(`Issue #5716 - ${relative} restates the policy in "${title}"`, async () => {
    const doc = await readRepoDoc(relative);
    const text = flat(section(doc, title));
    assertStringIncludes(text, ANCHOR);
    assertStringIncludes(text, "is not a suitable fix");
  });
}

Deno.test("Issue #5716 - the superseded 'applied regardless of its publish age' wording is absent from the policy documents", async () => {
  const superseded = "applied regardless of its publish age";
  for (
    const relative of [
      "prompts/ci_fix/prompt.md",
      "docs/security-advisory-triage.md",
      "CODING-STANDARDS.md",
      "prompts/coding_guidelines/prompt.md",
    ]
  ) {
    const text = flatWholeFile(await readRepoDoc(relative));
    assert(
      !text.includes(superseded),
      `${relative} still says "${superseded}", which the no-bypass rule forbids`,
    );
  }
});

/**
 * The CI-fix sentence that points a no-suitable-fix advisory at the canonical
 * section, taken from one named section of one document. Extracted by its
 * stable prefix and cut at the anchor's closing backtick, then
 * whitespace-flattened so line wrapping does not count as a difference.
 */
function twinnedSentence(doc: string, title: string): string {
  const flatDoc = flat(section(doc, title));
  const start = flatDoc.indexOf(TWINNED_PREFIX);
  assert(start >= 0, `no sentence starting "${TWINNED_PREFIX}"`);
  const end = flatDoc.indexOf(`${ANCHOR}\`.`, start);
  assert(end >= 0, "the sentence does not end on the canonical anchor");
  return flatDoc.slice(start, end + ANCHOR.length + 2);
}

Deno.test("Issue #5716 - the no-suitable-fix sentence is byte-identical in CODING-STANDARDS and the guidelines prompt", async () => {
  const standards = twinnedSentence(
    await readRepoDoc("CODING-STANDARDS.md"),
    "PR Summary and Evidence",
  );
  const guidelines = twinnedSentence(
    await readRepoDoc("prompts/coding_guidelines/prompt.md"),
    "Blocked on another issue",
  );
  assertEquals(guidelines, standards);
  assertStringIncludes(
    standards,
    "a patched release too young for the repository's configured minimum dependency age is not a suitable fix",
  );
});
