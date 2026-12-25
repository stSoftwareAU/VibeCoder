/** Explicit fixture self-test or subscription-first comparison for #5776. */
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { atomicWrite } from "./file_utils.ts";
import {
  compareRetiredPaths,
  selfTestRetiredPaths,
} from "./retired_paths_eval.ts";
import { inContainerExecutor, recordedReplies } from "./retired_paths_fleet.ts";
import { invokeCapabilityModel } from "./capability_security_eval_provider.ts";

const { values } = parseArgs({
  args: Deno.args,
  options: {
    live: { type: "boolean", default: false },
    "in-container": { type: "boolean", default: false },
    "recorded-replies": { type: "string" },
    model: { type: "string" },
    effort: { type: "string", default: "low" },
    "timeout-ms": { type: "string", default: "60000" },
    seed: { type: "string", default: "5776" },
    out: { type: "string" },
  },
});
const replies = values["recorded-replies"];
if (values["in-container"] !== (replies !== undefined)) {
  throw new Error("--in-container and --recorded-replies go together");
}
if (values.live && replies !== undefined) {
  throw new Error("--live excludes --in-container and --recorded-replies");
}
const root = decodeURIComponent(new URL("../../../", import.meta.url).pathname);
const out = resolve(
  values.out ??
    `${root}/evals/retired_paths/${
      values.live || values["in-container"] ? "comparison" : "self-test"
    }.json`,
);
if ((values.live || replies !== undefined) && !values.model) {
  throw new Error(
    `${
      values.live ? "--live" : "--recorded-replies"
    } requires an explicit --model`,
  );
}
await Deno.mkdir(dirname(out), { recursive: true });
async function save(artefact: unknown): Promise<void> {
  const written = await atomicWrite({
    targetFile: out,
    content: JSON.stringify(artefact, null, 2) + "\n",
    mode: 0o644,
  });
  if (!written.ok) throw written.error;
}
const result = values.live || replies !== undefined
  ? await compareRetiredPaths({
    root,
    model: values.model!,
    effort: values.effort!,
    timeoutMs: Number(values["timeout-ms"]),
    seed: Number(values.seed),
  }, {
    onProgress: save,
    ...(replies === undefined
      ? {
        invoke: (request) => invokeCapabilityModel(request),
      }
      : {
        invoke: recordedReplies(resolve(replies)),
        recorded: true,
        execute: inContainerExecutor({ root }),
      }),
  })
  : await selfTestRetiredPaths(root);
await save(result);
if ("correct" in result) {
  console.log(
    `retired-paths: ${result.outcomes.length} controls; ${result.falsePositives} false positives; ${result.falseNegatives} false negatives; ${result.unknown} unknown; wrote ${out}`,
  );
  if (!result.correct) Deno.exitCode = 1;
} else {
  console.log(
    `retired-paths: ${result.status}; ${result.outcomes.length} matched cells; wrote ${out}`,
  );
  if (result.status !== "completed") {
    for (
      const reason of new Set(
        result.outcomes.flatMap((o) =>
          o.blocker
            ? [o.blocker]
            : o.attempts.flatMap((a) => a.reason ? [a.reason] : [])
        ),
      )
    ) console.error(reason);
    Deno.exitCode = 2;
  }
}
