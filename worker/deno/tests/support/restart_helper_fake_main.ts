/**
 * A stand-in for `mod.ts container-restart-helper` (Issue #6675), started by
 * the host program's `record` step: `restart_helper_fake_main.ts <dir> --step
 * <step>`.
 *
 * Each request is appended to `<dir>/calls.jsonl`. The answer is the first
 * entry queued in `<dir>/<step>.json`, or, with nothing queued, the real
 * helper's answer. A queued `{ "exit": n }` exits with `n` instead.
 */

import { answerRestartHelper } from "../../commands/container_restart_helper.ts";

const [dir, flag, step] = Deno.args;
if (!dir || flag !== "--step" || !step) {
  console.error("usage: restart_helper_fake_main.ts <dir> --step <step>");
  Deno.exit(2);
}
const request = JSON.parse(await new Response(Deno.stdin.readable).text());
await Deno.writeTextFile(
  `${dir}/calls.jsonl`,
  `${JSON.stringify({ step, request })}\n`,
  { append: true },
);

let answer: unknown;
const queued = `${dir}/${step}.json`;
try {
  const queue = JSON.parse(await Deno.readTextFile(queued)) as unknown[];
  if (queue.length > 0) {
    answer = queue.shift();
    await Deno.writeTextFile(queued, JSON.stringify(queue));
  }
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
answer ??= await answerRestartHelper(step, request);
const exit = (answer as { exit?: unknown }).exit;
if (typeof exit === "number") Deno.exit(exit);
console.log(JSON.stringify(answer));
