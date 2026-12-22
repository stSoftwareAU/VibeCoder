/**
 * Documentation-drift pins for Issue #5896: every copy of the review-scope
 * rules (merge the issue, split out what is found on the way) gives the same
 * answer. Section-scoped; the review brief has one heading, so its numbered
 * items and paragraphs are sliced from that section by their opening text.
 */

import { assert } from "@std/assert";
import { getLabelByName } from "../setup/label_definitions.ts";
import {
  type DocSection,
  excerpt,
  flat,
  flatWholeFile,
  readRepoDoc,
  section,
} from "./support/markdown_docs.ts";

const BRIEF = section(
  await readRepoDoc("prompts/pr_review_brief/prompt.md"),
  "Review Mode",
);
const FEEDBACK_DOC = await readRepoDoc("prompts/pr_feedback/prompt.md");
const FEEDBACK = section(
  FEEDBACK_DOC,
  "Decide, Never Hand Back",
);

Deno.test("feedback conflict resolution preserves newer trusted owner contracts", () => {
  const conflict = flat(section(FEEDBACK_DOC, "Conflict Resolution"));
  for (
    const phrase of [
      "trusted current approved requirements",
      "Revalidate an older issue against newer trusted owner intent and contracts",
      "never authorises reverting a newer contract",
    ]
  ) assert(conflict.includes(phrase), phrase);
});
const GUIDELINES_DOC = await readRepoDoc("prompts/coding_guidelines/prompt.md");
const SKILL = await readRepoDoc(".claude/skills/review-fleet-prs/SKILL.md");
const SKILL_REVIEW = section(SKILL, "1. Review");
const SKILL_POST = section(SKILL, "2. Post");
const IDLE = getLabelByName("idle-task")!.name;
const DESIGN = section(
  await readRepoDoc("DESIGN-PRINCIPLES.md"),
  "Unmet acceptance criteria are named, never a follow-up issue",
);

/** Text of `text` from `start` up to (excluding) `end`; fails if either is missing. */
function between(text: DocSection, start: string, end: string): string {
  const from = text.indexOf(start);
  assert(from >= 0, `brief has no "${start}"`);
  const to = text.indexOf(end, from + start.length);
  assert(to > from, `brief has no "${end}" after "${start}"`);
  return flat(excerpt(text, from, to)).toLowerCase();
}

function has(text: string, phrase: string, where: string) {
  assert(
    text.toLowerCase().includes(phrase.toLowerCase()),
    `${where} must contain "${phrase}"`,
  );
}

Deno.test("review brief step 10 files discovered work as idle-task and does not block", () => {
  const step10 = between(
    BRIEF,
    "\n10. Work found",
    "\nOnly report **blocking**",
  );
  has(step10, IDLE, "prompts/pr_review_brief/prompt.md step 10");
  has(step10, "does not block", "prompts/pr_review_brief/prompt.md step 10");
  assert(
    !flat(BRIEF).toLowerCase().includes(
      "when in doubt, it is a finding",
    ),
    "prompts/pr_review_brief/prompt.md must not say 'when in doubt, it is a finding'",
  );
});

Deno.test("review brief blocking paragraph limits blocking to the diff and named cases", () => {
  const para = between(
    BRIEF,
    "Only report **blocking** findings.",
    "\n\nBefore returning a blocking finding",
  );
  has(
    para,
    "fails a case a criterion explicitly names",
    "brief blocking paragraph",
  );
  has(para, "otherwise approve", "brief blocking paragraph");
});

Deno.test("review brief earlierFindings paragraph judges the original ask and honours split-out", () => {
  const para = between(
    BRIEF,
    "For each numbered earlier finding",
    "Use `[]` when there are no earlier findings.",
  );
  has(para, "original ask", "brief earlierFindings paragraph");
  has(para, "split out", "brief earlierFindings paragraph");
});

Deno.test("review brief step 8 keeps Part of #N and never demands the rest", () => {
  const step8 = between(BRIEF, "\n8. Closure entries", "\n9. For Dependabot");
  has(step8, "part of #n", "brief step 8");
  has(step8, "never a demand to build the rest", "brief step 8");
});

Deno.test("pr_feedback 'Decide, Never Hand Back' splits discovered work out as idle-task", () => {
  const text = flat(FEEDBACK).toLowerCase();
  for (
    const p of [
      "split out",
      `--label ${IDLE}`,
      "remainder of this issue's own criteria",
    ]
  ) has(text, p, "prompts/pr_feedback/prompt.md 'Decide, Never Hand Back'");
});

Deno.test("coding guidelines name idle-task in Stay in scope and Human Escalation", () => {
  const working = section(GUIDELINES_DOC, "Working Style");
  const bullet = flat(working).split("- **").find((b) =>
    b.startsWith("Stay in scope.")
  );
  assert(
    bullet,
    "coding_guidelines 'Working Style' has no Stay in scope bullet",
  );
  has(bullet, IDLE, "coding_guidelines 'Stay in scope' bullet");
  has(
    flat(section(GUIDELINES_DOC, "Human Escalation")),
    IDLE,
    "coding_guidelines 'Human Escalation' section",
  );
});

Deno.test("review-fleet-prs SKILL.md carries the original-ask and idle-task rules", () => {
  const skill = flatWholeFile(SKILL).toLowerCase();
  has(flat(SKILL_REVIEW), "original ask", "SKILL.md '1. Review'");
  has(
    flat(SKILL_POST),
    `\`${IDLE}\``,
    "SKILL.md '2. Post' unrelatedIssues bullet",
  );
  for (
    const gone of [
      "when in doubt, it is a finding",
      "these follow-ups carry no label",
    ]
  ) {
    assert(!skill.includes(gone), `SKILL.md must not contain "${gone}"`);
  }
});

Deno.test("DESIGN-PRINCIPLES unmet-criteria section carries the split-out rules", () => {
  const text = flat(DESIGN).toLowerCase();
  for (const p of ["split out", IDLE, "original ask"]) {
    has(text, p, "DESIGN-PRINCIPLES.md 'Unmet acceptance criteria…'");
  }
});

Deno.test("pr-feedback operator doc edge-case bullet allows split out, not a remainder follow-up", async () => {
  const exceptions = flat(
    section(
      await readRepoDoc("docs/workflows/pr-feedback.md"),
      "Decision points and exceptions",
    ),
  );
  const bullet = exceptions.split("- **").find((b) =>
    b.startsWith("Out-of-scope PR feedback:")
  );
  assert(
    bullet,
    "docs/workflows/pr-feedback.md 'Decision points and exceptions' has no Out-of-scope PR feedback bullet",
  );
  const where =
    "docs/workflows/pr-feedback.md 'Out-of-scope PR feedback' bullet";
  for (const p of ["split", IDLE, "Split out to #N", "remainder"]) {
    has(bullet, p, where);
  }
  assert(
    !bullet.toLowerCase().includes("never a hand-back or a follow-up issue"),
    `${where} must not forbid every follow-up issue`,
  );
});
