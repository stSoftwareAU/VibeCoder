/** Model-free self-test, or an explicit subscription review replay (Issue #5847). */
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { invokeCapabilityModel } from "./capability_security_eval_provider.ts";
import { DEFAULT_CLAUDE_REVIEW_MODEL } from "./config_defaults.ts";
import { atomicWrite } from "./file_utils.ts";
import {
  evaluateReviewerAccuracy,
  type ReviewSplit,
  selfTestReviewerAccuracy,
} from "./reviewer_accuracy_eval.ts";

const { values } = parseArgs({
  args: Deno.args,
  options: {
    live: { type: "boolean", default: false },
    model: { type: "string", default: DEFAULT_CLAUDE_REVIEW_MODEL },
    effort: { type: "string", default: "high" },
    "timeout-ms": { type: "string", default: "300000" },
    samples: { type: "string", default: "1" },
    split: { type: "string", default: "development" },
    out: { type: "string" },
  },
});
const root = decodeURIComponent(new URL("../../../", import.meta.url).pathname);
if (values.live && !values.out) {
  throw new Error(
    "--live requires --out, so no recorded result is overwritten",
  );
}
const out = resolve(
  values.out ?? `${root}/evals/reviewer_accuracy/self-test.json`,
);
await Deno.mkdir(dirname(out), { recursive: true });
async function save(artefact: unknown): Promise<void> {
  const written = await atomicWrite({
    targetFile: out,
    content: JSON.stringify(artefact, null, 2) + "\n",
    mode: 0o644,
  });
  if (!written.ok) throw written.error;
}

if (!values.live) {
  const result = await selfTestReviewerAccuracy(root);
  await save(result);
  console.log(
    `reviewer-accuracy: self-test only, no model ran; ${result.cases} cases; wrote ${out}`,
  );
} else {
  const result = await evaluateReviewerAccuracy({
    root,
    model: values.model,
    effort: values.effort,
    timeoutMs: Number(values["timeout-ms"]),
    samples: Number(values.samples),
    split: values.split as ReviewSplit | "all",
  }, { invoke: invokeCapabilityModel, onProgress: save });
  await save(result);
  const { scored, unknown } = result.summary.all;
  console.log(
    `reviewer-accuracy: ${result.status}; ${scored} scored, ${unknown} unknown; wrote ${out}`,
  );
  if (result.status !== "completed") {
    for (
      const reason of new Set(
        result.reviews.flatMap((r) => r.score.reason ?? []),
      )
    ) console.error(reason);
    Deno.exitCode = 2;
  }
}
