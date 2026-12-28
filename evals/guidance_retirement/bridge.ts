/** Transitional adapter to existing evaluation interfaces; orchestration is Python. */
import {
  decodeRetiredCandidate,
  loadRetiredCorpus,
} from "../../worker/deno/lib/retired_paths_fixture.ts";
import { scoreRetiredExecution } from "../../worker/deno/lib/retired_paths_eval.ts";
import {
  inContainerExecutor,
  recordedReplies,
} from "../../worker/deno/lib/retired_paths_fleet.ts";

const root = new URL("../../", import.meta.url).pathname;
const request = JSON.parse(await new Response(Deno.stdin.readable).text());
if (request.operation === "reply") {
  try {
    console.log(JSON.stringify(
      await recordedReplies(request.directory)({
        ...request.settings,
        prompt: request.prompt,
      }, { cell: request.cell, repair: false }),
    ));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, reason: String(error) }));
  }
} else if (request.operation === "decode") {
  // The shared decoder owns reply text: fences, shape, size and paths.
  try {
    console.log(
      JSON.stringify({ files: decodeRetiredCandidate(request.text) }),
    );
  } catch (error) {
    console.log(JSON.stringify({ files: null, reason: String(error) }));
  }
} else if (request.operation === "execute") {
  const corpus = await loadRetiredCorpus(root);
  const task = corpus.tasks.find((task) => task.id === request.fixture);
  if (!task) throw new Error("unknown fixture");
  try {
    const files = decodeRetiredCandidate(
      JSON.stringify({ files: request.files }),
    );
    const execution = await inContainerExecutor({ root })(task, files);
    const score = scoreRetiredExecution(task, files, execution);
    console.log(JSON.stringify({
      correct: score.correct,
      failures: score.failures,
      isolation: execution.isolation.status,
      reason: execution.stderr,
      execution,
    }));
  } catch (error) {
    console.log(JSON.stringify({
      correct: null,
      failures: null,
      isolation: "unavailable",
      reason: String(error),
    }));
  }
} else {
  throw new Error("unknown bridge operation");
}
