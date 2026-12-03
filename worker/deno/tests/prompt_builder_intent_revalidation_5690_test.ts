/**
 * Issue #5690: the issue prompt carries the worker's per-claim intent
 * revalidation record, fenced as untrusted data and named among the
 * untrusted blocks, with the classification instruction outside the fence.
 */
import { assert, assertStringIncludes } from "@std/assert";
import { buildIssuePrompt } from "../lib/prompt_builder.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

const ISSUE_BASE = {
  repo: "owner/repo",
  issueNumber: "5690",
  issueTitle: "Revalidate intent",
  issueBody: "Change lib/example.ts.",
  issueLabels: "",
  qualityInstructions: "",
  promptsDir: PROMPTS_DIR,
};

const RECORD =
  "Intent revalidation: review — reviewed main@0123456789ab …\n- `main@0123456789ab` Tighten intent (#5700) — touches `INTENT.md`";

Deno.test("buildIssuePrompt - carries the intent revalidation record, fenced and named untrusted (#5690)", async () => {
  const built = await buildIssuePrompt({
    ...ISSUE_BASE,
    intentRevalidation: RECORD,
  });
  assert(built.ok);
  const prompt = built.value.prompt;
  const open = prompt.indexOf("<intent_revalidation>");
  const close = prompt.indexOf("</intent_revalidation>");
  assert(open >= 0 && close > open, "intent_revalidation block missing");
  const block = prompt.slice(open, close);
  assertStringIncludes(block, "Unresolved contradiction");
  // An owner-cited commit's direction is the agent's to read, never a blanket
  // "proceed over it".
  assertStringIncludes(
    block,
    "when it says the commit supersedes or replaces the issue (or part of it), treat that part as superseded; when it authorises the issue's change over the commit, proceed over it; when it is unclear, treat it as an unresolved contradiction.",
  );
  assert(!block.includes("so the work proceeds over it"));
  // The record's first line carries the reviewed branch heads; this sentence
  // is what puts them and the classification into the PR evidence, and it is
  // worker-authored, so it sits outside the fenced record.
  const copyRule =
    "Copy the record's first line and your classification into the PR summary's `### Undiscoverable Facts`.";
  assertStringIncludes(block, copyRule);
  assert(block.indexOf(copyRule) < block.indexOf(RECORD));
  // The worker's checkout is shallow: the API, not local git history.
  assertStringIncludes(block, "gh api");
  assertStringIncludes(
    block,
    "Anything the record marks INCOMPLETE or NOT checked is not a clearance: check it yourself with the `gh api` command given.",
  );
  assert(!block.includes("git show"), "must not send the agent to git show");
  const instruction = block.indexOf("Unresolved contradiction");
  const record = block.indexOf(RECORD);
  assert(record > instruction, "record must follow the instruction");
  assertStringIncludes(prompt, "the intent revalidation record");
});

Deno.test("buildIssuePrompt - no intent revalidation renders no section (#5690)", async () => {
  for (const intentRevalidation of [undefined, "", "  \n"]) {
    const built = await buildIssuePrompt({
      ...ISSUE_BASE,
      ...(intentRevalidation === undefined ? {} : { intentRevalidation }),
    });
    assert(built.ok);
    assert(!built.value.prompt.includes("</intent_revalidation>"));
    assert(!built.value.prompt.includes("the intent revalidation record"));
  }
});
