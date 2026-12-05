/**
 * Runs the reviewer's production trial merge (Issue #5691) as a subprocess,
 * under the Deno permissions `run.sh` gives `gate.ts` and `post.ts`. The
 * trial's `gh repo clone` goes through gate.ts's own `runWithTimeout` runner, so the test puts
 * a `gh` shim on PATH. Prints one JSON line per branch:
 * `deno run <permissions> review_trial_under_permissions.ts <base> <branch>=<sha>...`.
 */
import { trialMergeInTempClone } from "../../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";
import { runWithTimeout } from "../../../../.claude/skills/review-fleet-prs/scripts/gate.ts";

/**
 * The runner gate.ts hands the trial: its own exported `runWithTimeout`
 * bound to `gh` with gate.ts's 120 s `GH_TIMEOUT_MS` (not exported).
 */
const runGh = (args: string[]) => runWithTimeout("gh", args, 120_000);

const [base, ...pairs] = Deno.args;
for (const pair of pairs) {
  const [branch, sha] = pair.split("=");
  console.log(
    JSON.stringify(
      await trialMergeInTempClone("o/r", branch!, base!, sha!, runGh),
    ),
  );
}
