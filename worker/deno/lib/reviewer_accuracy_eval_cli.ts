/** Model-free self-test, or an explicit subscription review replay (Issue #5847). */
import { evaluateBriefPair } from "./reviewer_brief_pair.ts";
import { parseArgs } from "node:util";
import { dirname, resolve } from "node:path";
import { invokeCapabilityModel } from "./capability_security_eval_provider.ts";
import { DEFAULT_CLAUDE_REVIEW_MODEL } from "./config_defaults.ts";
import { atomicWrite } from "./file_utils.ts";
import { installConsoleRedaction } from "./console_redaction.ts";
import {
  evaluateReviewerAccuracy,
  type ReviewerAccuracyDeps,
  type ReviewSplit,
  selfTestReviewerAccuracy,
} from "./reviewer_accuracy_eval.ts";

/** Run one CLI invocation and return its exit code; refusals throw. */
export async function runReviewerAccuracyCli(
  args: string[],
  deps: Pick<ReviewerAccuracyDeps, "invoke">,
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      "old-brief": { type: "string" },
      "new-brief": { type: "string" },
      "max-calls-per-arm": { type: "string", default: "16" },
      "budget-ms-per-arm": { type: "string", default: "300000" },
      live: { type: "boolean", default: false },
      model: { type: "string", default: DEFAULT_CLAUDE_REVIEW_MODEL },
      effort: { type: "string", default: "high" },
      "timeout-ms": { type: "string", default: "300000" },
      samples: { type: "string", default: "1" },
      split: { type: "string", default: "development" },
      out: { type: "string" },
    },
  });
  const root = decodeURIComponent(
    new URL("../../../", import.meta.url).pathname,
  );
  if ((values["old-brief"] || values["new-brief"]) && !values.live) {
    throw new Error("paired briefs require --live");
  }
  if (values["new-brief"] && !values["old-brief"]) {
    throw new Error("--new-brief requires --old-brief");
  }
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
    return 0;
  } else if (values["old-brief"]) {
    const result = await evaluateBriefPair({
      root,
      model: values.model,
      effort: values.effort,
      oldBrief: await Deno.readTextFile(values["old-brief"]),
      newBrief: await Deno.readTextFile(
        values["new-brief"] ?? `${root}/prompts/pr_review_brief/prompt.md`,
      ),
      maxCallsPerArm: Number(values["max-calls-per-arm"]),
      budgetMsPerArm: Number(values["budget-ms-per-arm"]),
      timeoutMs: Number(values["timeout-ms"]),
    }, { invoke: deps.invoke, onProgress: save });
    await save(result);
    console.log(`reviewer-accuracy: paired ${result.status}; wrote ${out}`);
    return result.status === "completed" ? 0 : 2;
  } else {
    const result = await evaluateReviewerAccuracy({
      root,
      model: values.model,
      effort: values.effort,
      timeoutMs: Number(values["timeout-ms"]),
      samples: Number(values.samples),
      split: values.split as ReviewSplit | "all",
    }, { invoke: deps.invoke, onProgress: save });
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
      return 2;
    }
    return 0;
  }
}

if (import.meta.main) {
  installConsoleRedaction();
  Deno.exitCode = await runReviewerAccuracyCli(Deno.args, {
    invoke: invokeCapabilityModel,
  });
}
