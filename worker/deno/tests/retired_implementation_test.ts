import { selectCodingGuidelinesLayer } from "../lib/coding_guidelines_overlay.ts";
import { assert, assertEquals } from "@std/assert";
import {
  buildCiFixPrompt,
  buildIssuePrompt,
  buildMergeConflictPrompt,
  buildPrFeedbackPrompt,
} from "../lib/prompt_builder.ts";
import {
  assertPins,
  flat,
  readRepoDoc,
  section,
} from "./support/markdown_docs.ts";

const prompts = new URL("../../../prompts/", import.meta.url);
const read = (name: string) => readRepoDoc(`prompts/${name}/prompt.md`);

Deno.test("Issue #5776: replacement rule survives every shared guidelines layer", async () => {
  const template = await read("coding_guidelines");
  for (const layer of ["core", "commit", "code"] as const) {
    const result = selectCodingGuidelinesLayer(template, layer);
    if (!result.ok) throw new Error(String(result.error));
    assertPins(section(result.value, "General Coding Principles"), [
      "the old implementation is no longer present",
    ]);
  }
});

Deno.test("Issue #5776: a compatibility exception records its dependency and retirement condition", async () => {
  for (
    const [doc, heading] of [
      ["CODING-STANDARDS.md", "Coding Principles"],
      ["prompts/coding_guidelines/prompt.md", "General Coding Principles"],
    ] as const
  ) {
    assertPins(section(await readRepoDoc(doc), heading), [
      "Record what depends on it and the condition that retires it",
    ]);
  }
});

Deno.test("Issue #5776: shared review covers retained code and protects current contracts", async () => {
  const brief = section(
    await readRepoDoc("prompts/pr_review_brief/prompt.md"),
    "Review Mode",
  );
  assertPins(brief, [
    "even if unreachable",
    "current compatibility requirements",
    "tests or fixtures that still assert the superseded behaviour",
  ]);
});

Deno.test("Issue #5776: issue, CI/review repair and milestone builders deliver the same replacement intent", async () => {
  const promptsDir = prompts.pathname;
  const expected = flat(
    section(await read("coding_guidelines"), "General Coding Principles"),
  );
  for (const provider of ["claude", "codex", "gemini"]) {
    const common = {
      repo: "owner/repo",
      promptsDir,
      agentIdentity: { provider },
    };
    const issue = {
      ...common,
      issueNumber: "5776",
      issueTitle: "Replace the calculation",
      issueBody: "Use the current contract",
      issueLabels: "work-on",
      qualityInstructions: "Run the repository gate",
    };
    const builds = [
      await buildIssuePrompt(issue),
      await buildIssuePrompt({
        ...issue,
        milestoneBranch: "milestone/current-intent",
      }),
      await buildCiFixPrompt({
        ...common,
        prNumber: "7",
        checkName: "test",
        annotationDetails: "wrong calculation",
        annotations: [],
      }),
      await buildPrFeedbackPrompt({
        ...common,
        prNumber: "7",
        commentBody: "Remove the retired implementation",
      }),
      await buildMergeConflictPrompt({
        ...common,
        target: { kind: "branch", intoBranch: "milestone/current-intent" },
        baseBranch: "main",
        conflictedFiles: ["balance.ts"],
      }),
    ];
    for (const built of builds) {
      assert(built.ok);
      assertEquals(
        flat(section(built.value.systemPrompt, "General Coding Principles")),
        expected,
      );
    }
  }
});
