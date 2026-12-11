/**
 * The shared review brief's repair check (Issue #5843) is rendered for both
 * callers: the read-only fleet reviewer and the pre-PR verifier, which may run
 * tests in its disposable checkout. The check must take its access rule from
 * each caller's {{REVIEW_CONTEXT}}, never hard-code one caller's rule.
 */
import { assert, assertStringIncludes } from "@std/assert";
import { buildPrePrVerifierPrompt } from "../lib/pre_pr_verifier.ts";
import { flatWholeFile, readRepoDoc } from "./support/markdown_docs.ts";

const TEMPLATE = await readRepoDoc("prompts/pr_review_brief/prompt.md");

function verifierPrompt(readOnly: boolean): string {
  return flatWholeFile(buildPrePrVerifierPrompt({
    template: TEMPLATE,
    repo: "owner/repo",
    issueNumber: 5843,
    issueTitle: "Title",
    issueBody: "Body",
    checkoutPath: "/tmp/checkout",
    baseSha: "b".repeat(40),
    headSha: "h".repeat(40),
    summaryPath: "docs/archive/pr-summaries/pr-summary-5843.md",
    changedFiles: ["a.ts"],
    reviewChecklists: "",
    closureItems: [],
    callerChecks: { expected: [], notes: [] },
    ...(readOnly
      ? { readOnly: { diffPath: "/tmp/diff", basePath: "/tmp/base" } }
      : {}),
  }));
}

function repairCheck(prompt: string): string {
  const start = prompt.indexOf("A repair — a change pushed to fix failing CI");
  const end = prompt.indexOf("4. Check the tests against");
  assert(start >= 0 && end > start, "the repair check is not in the prompt");
  return prompt.slice(start, end);
}

Deno.test("the repair check defers its access rule to the caller's review context", () => {
  const check = repairCheck(flatWholeFile(TEMPLATE));
  assertStringIncludes(
    check,
    "only by the means your review context above allows",
  );
  assertStringIncludes(check, "run the focused test against this head");
  assertStringIncludes(check, "read the result of the CI run at this head");
  assertStringIncludes(check, "never claim that a test ran");
  // A missing test is a finding, not just a note in the summary.
  assertStringIncludes(
    check,
    "When no such test exists for a concrete risk, that is a finding asking for a minimal durable test",
  );
});

Deno.test("the verifier with a shell is not told never to run the change's code", () => {
  const prompt = verifierPrompt(false);
  // Its context lets it run a test in the disposable checkout …
  assertStringIncludes(prompt, "run the test suite or a single test file");
  const check = repairCheck(prompt);
  // … so the repair check must not forbid that unconditionally.
  assert(
    !check.includes("Never run the change's code yourself"),
    "the repair check forbids running code outright, contradicting the verifier's context",
  );
  assertStringIncludes(
    check,
    "where it lets you run a test in a disposable checkout",
  );
  // The only prohibition is scoped to the read-only case.
  assertStringIncludes(
    check,
    "where it leaves you read-only, read the result of the CI run at this head and never run the change's code",
  );
});

Deno.test("the read-only verifier keeps the read-only rule and the no-fabrication rule", () => {
  const prompt = verifierPrompt(true);
  assertStringIncludes(prompt, "You have no shell and cannot edit");
  const check = repairCheck(prompt);
  assertStringIncludes(check, "where it leaves you read-only");
  assertStringIncludes(check, "never run the change's code");
  assertStringIncludes(check, "never claim that a test ran");
});
