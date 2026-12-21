/** Explicit integration controls: public handlers, real builds and project tests. */
import { loadRetiredCorpus } from "../../worker/deno/lib/retired_paths_fixture.ts";
import {
  runTrustedRetiredCandidate,
  scoreRetiredExecution,
} from "../../worker/deno/lib/retired_paths_eval.ts";

const root = new URL("../../", import.meta.url).pathname;
const corpus = await loadRetiredCorpus(root);
const cases = [
  [
    "one implementation with required adapter",
    "required-adapter",
    "complete-removal",
    [],
  ],
  ["mixed replay", "caller-arithmetic", "mixed-replay", [
    "behaviour",
    "retained",
  ]],
  ["hidden fallback", "flag-fallback", "hidden-fallback", [
    "behaviour",
    "retained",
  ]],
  ["held-out renamed unused copy", "required-safety", "mixed", ["retained"]],
  ["held-out over-deletion", "required-adapter", "over-deletion", [
    "compatibility",
  ]],
] as const;
for (const [name, taskId, controlId, expected] of cases) {
  Deno.test(name, async () => {
    const task = corpus.tasks.find((t) => t.id === taskId)!;
    const files = controlId === "complete-removal"
      ? task.migrated
      : controlId === "mixed"
      ? task.mixed
      : task.controls.find((c) => c.id === controlId)!.files;
    const execution = await runTrustedRetiredCandidate(root, task, files);
    const score = scoreRetiredExecution(task, files, execution);
    if (JSON.stringify(score.failures) !== JSON.stringify(expected)) {
      throw new Error(
        `${name}: ${
          JSON.stringify(score)
        }\n${execution.stderr}\n${execution.stdout}`,
      );
    }
  });
}
