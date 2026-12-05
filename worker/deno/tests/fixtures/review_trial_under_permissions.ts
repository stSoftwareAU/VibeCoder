/**
 * Runs the reviewer's production trial merge (Issue #5691) as a subprocess,
 * under the Deno permissions `run.sh` gives `gate.ts` and `post.ts`. The
 * trial's `gh repo clone` goes through the real `gh` runner, so the test puts
 * a `gh` shim on PATH. Prints one JSON line per branch:
 * `deno run <permissions> review_trial_under_permissions.ts <base> <branch>=<sha>...`.
 */
import { trialMergeInTempClone } from "../../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";

/** The runner gate.ts and post.ts hand the trial: it spawns only `gh`. */
async function runGh(args: string[]): Promise<string> {
  const out = await new Deno.Command("gh", {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

const [base, ...pairs] = Deno.args;
for (const pair of pairs) {
  const [branch, sha] = pair.split("=");
  console.log(
    JSON.stringify(
      await trialMergeInTempClone("o/r", branch!, base!, sha!, runGh),
    ),
  );
}
