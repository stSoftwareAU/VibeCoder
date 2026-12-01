/**
 * The intent revalidation record in the main-loop execute phase (Issue #5690).
 *
 * The phase must forward `ctx.intentRevalidation` to the real prompt builder,
 * so the record reaches the agent inside the `<intent_revalidation>` fence, and
 * a context that carries none must leave that section out of the prompt.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertStringIncludes } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildIssuePrompt } from "../lib/prompt_builder.ts";
import { workOnIssueExecuteClaude } from "../lib/phases/execute_phase.ts";
import type { RunClaudeOptions } from "../lib/claude_runner.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

/**
 * The opening line of the rendered section. The issue template also names the
 * bare tag in prose (`prompts/issue/prompt.md`), so only the block the builder
 * renders on its own lines counts as the section being present.
 */
const SECTION_OPEN = "\n<intent_revalidation>\n";

/**
 * Run the phase with the real prompt builder and return every user prompt the
 * agent was launched with.
 */
async function runPhase(
  intentRevalidation: string | undefined,
): Promise<string | undefined> {
  const repoPath = await Deno.makeTempDir({
    prefix: "intent-revalidation-5690-",
  });
  try {
    const ctx: IssueContext = {
      repo: "org/repo",
      issueNumber: 5690,
      issueTitle: "Revalidate approved issue intent",
      issueBody: "Do the thing.",
      issueLabels: ["enhancement"],
      issueComments: "",
      githubUser: "testbot",
      config: buildDefaultWorkerConfig(),
      ...(intentRevalidation ? { intentRevalidation } : {}),
    };
    const state: PhaseState = {
      branchName: "issue-5690-intent-revalidation",
      baseBranch: "main",
      defaultBranch: "main",
      repoPath,
      clarityStatus: "assessed_clear",
      claudeOutput: "",
      executeStartTime: Date.now(),
      baselineQualityPassed: true,
      baselineQualityOutput: "",
    };
    const prompts: string[] = [];

    const deps = createMockDeps({
      claude: {
        runClaudeWithRetry: (options: RunClaudeOptions) => {
          prompts.push(options.prompt);
          return Promise.resolve({
            ok: true,
            value: { output: "done", exitCode: 0, timedOut: false },
          });
        },
      },
      pr: {
        findExistingPrForIssue: (() =>
          Promise.resolve({ ok: true, value: null })) as never,
      },
      infrastructure: {
        // The real builder, pointed at the repository's prompt templates.
        buildPrompt: (options) =>
          buildIssuePrompt({ ...options, promptsDir: PROMPTS_DIR }),
      },
    });

    await workOnIssueExecuteClaude(ctx, state, deps);
    // Undefined unless the agent was launched exactly once.
    return prompts.length === 1 ? prompts[0] : undefined;
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("execute_phase - the intent revalidation record reaches the prompt (Issue #5690)", async () => {
  const record = "Intent revalidation: review — reviewed main@0123456789ab";
  const prompt = await runPhase(record);
  assert(prompt !== undefined, "the agent must be launched exactly once");
  assertStringIncludes(prompt, SECTION_OPEN);
  assertStringIncludes(prompt, record);
});

Deno.test("execute_phase - no intent revalidation record leaves the section out of the prompt (Issue #5690)", async () => {
  const prompt = await runPhase(undefined);
  assert(prompt !== undefined, "the agent must be launched exactly once");
  assert(
    !prompt.includes(SECTION_OPEN),
    "a context without a record must not carry the intent revalidation section",
  );
});
