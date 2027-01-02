/**
 * Probe run in its own process by `managed_handed_token_6566_test.ts`: apply
 * the handed token, then launch a stub agent (Issue #6566).
 */

import { applyServiceAccountEnv } from "../../lib/service_account_env.ts";
import { runClaudeWithTimeout } from "../../lib/claude_runner.ts";

const { config, binary, cwd } = JSON.parse(Deno.args[0]!);
applyServiceAccountEnv(config, undefined, undefined, { handedToken: true });
// The stamp has done its work; provider isolation is not under test.
Deno.env.delete("VIBE_IMAGE_AGENT_PROVIDERS");
const run = await runClaudeWithTimeout({
  prompt: "synthetic",
  cwd,
  workDir: cwd,
  timeoutSeconds: 60,
  agentBinaryPath: binary,
});
console.log("RESULT" + JSON.stringify(run.ok ? "" : run.error.message));
