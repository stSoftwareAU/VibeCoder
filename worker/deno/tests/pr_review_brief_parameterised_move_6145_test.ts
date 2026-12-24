/**
 * Doc-drift test for Issue #6145: step 5 of the review brief must match what
 * `compareFile` credits. Only a statement moved with its text unchanged is
 * credited to another changed test file, so the brief must ask for a
 * `replaced` entry when a test moves into a helper that parameterises it.
 */

import { assertStringIncludes } from "@std/assert";
import { flat, readRepoDoc, section } from "./support/markdown_docs.ts";

Deno.test("Issue #6145 - review brief asks for a replaced entry when a test moves into a parameterised helper", async () => {
  const doc = await readRepoDoc("prompts/pr_review_brief/prompt.md");
  const text = flat(section(doc, "Review Mode"));
  assertStringIncludes(
    text,
    "re-wrapping a statement, or moving it with its text unchanged (whitespace and commas aside), is not a loss, but commenting it out is.",
  );
  assertStringIncludes(
    text,
    "A test moved into a shared helper with its names or values turned into parameters is reported as a loss: give it a `replaced` entry whose `replacement` coverage names the helper.",
  );
});
