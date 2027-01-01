/** The repair resume's Claude run names the offenders' repository (#6566). */

import { assertEquals } from "@std/assert";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createLogger } from "../lib/logger.ts";
import { buildRepairResumeRunClaude } from "../lib/run_core_production_deps.ts";

Deno.test("repair resume: the run's options name the repository (Issue #6566)", async () => {
  const repos: (string | undefined)[] = [];
  const runClaude = buildRepairResumeRunClaude(
    {
      runClaudeWithRetry: (options) => {
        repos.push(options.repo);
        return Promise.resolve({ ok: false, error: new Error("stop here") });
      },
    },
    buildDefaultWorkerConfig(),
    createLogger(),
  );
  await runClaude("draft", "o/first");
  await runClaude("draft", "p/second");
  assertEquals(repos, ["o/first", "p/second"]);
});
