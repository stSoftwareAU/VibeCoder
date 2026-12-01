/**
 * The intent revalidation record in the main-loop execute phase (Issue #5690).
 *
 * The phase must forward `ctx.intentRevalidation` to the prompt builder, and
 * leave the option unset when the context carries none.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assertEquals } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { workOnIssueExecuteClaude } from "../lib/phases/execute_phase.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";

/** Run the phase and return the `intentRevalidation` option buildPrompt saw. */
async function runPhase(
  intentRevalidation: string | undefined,
): Promise<(string | undefined)[]> {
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
    repoPath: "/tmp/intent-revalidation-5690-repo",
    clarityStatus: "assessed_clear",
    claudeOutput: "",
    executeStartTime: Date.now(),
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
  const seen: (string | undefined)[] = [];

  const deps = createMockDeps({
    claude: {
      runClaudeWithRetry: (() =>
        Promise.resolve({
          ok: true,
          value: { output: "done", exitCode: 0, timedOut: false },
        })) as never,
    },
    pr: {
      findExistingPrForIssue: (() =>
        Promise.resolve({ ok: true, value: null })) as never,
    },
    infrastructure: {
      buildPrompt: ((options: { intentRevalidation?: string }) => {
        seen.push(options.intentRevalidation);
        return Promise.resolve({
          ok: true,
          value: { systemPrompt: "mock system", prompt: "mock prompt" },
        });
      }) as never,
    },
  });

  await workOnIssueExecuteClaude(ctx, state, deps);
  return seen;
}

Deno.test("execute_phase - the intent revalidation record reaches the prompt (Issue #5690)", async () => {
  const record = "Intent revalidation: review — reviewed main@0123456789ab";
  assertEquals(await runPhase(record), [record]);
});

Deno.test("execute_phase - no intent revalidation record leaves the option unset (Issue #5690)", async () => {
  assertEquals(await runPhase(undefined), [undefined]);
});
