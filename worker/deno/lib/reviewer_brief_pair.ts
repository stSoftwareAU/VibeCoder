/** Paired text-only replay; delegates scoring, corpus loading and subscription execution. */
import {
  evaluateReviewerAccuracy,
  type ReviewerAccuracyDeps,
} from "./reviewer_accuracy_eval.ts";

const MODE = "paired-held-out-text-only";

/** Identical held-out inputs, model, effort and per-arm execution caps. */
export async function evaluateBriefPair(options: {
  root: string;
  model: string;
  effort: string;
  oldBrief: string;
  newBrief: string;
  maxCallsPerArm: number;
  budgetMsPerArm: number;
  timeoutMs: number;
}, deps: ReviewerAccuracyDeps) {
  const common = {
    root: options.root,
    model: options.model,
    effort: options.effort,
    samples: 1,
    split: "held-out" as const,
    maxCalls: options.maxCallsPerArm,
    budgetMs: options.budgetMsPerArm,
    timeoutMs: options.timeoutMs,
  };
  // Both arms save to one place, so each save must carry both.
  const { onProgress } = deps;
  const armDeps = (
    wrap: (partial: unknown) => { before: unknown; after: unknown },
  ): ReviewerAccuracyDeps => ({
    ...deps,
    onProgress: onProgress &&
      ((partial) =>
        onProgress({ mode: MODE, status: "partial", ...wrap(partial) })),
  });
  const before = await evaluateReviewerAccuracy(
    { ...common, briefTemplate: options.oldBrief },
    armDeps((partial) => ({ before: partial, after: null })),
  );
  const after = await evaluateReviewerAccuracy(
    { ...common, briefTemplate: options.newBrief },
    armDeps((partial) => ({ before, after: partial })),
  );
  const pairs = before.reviews.map((old) => {
    const next = after.reviews.find((r) =>
      r.case === old.case && r.sample === old.sample
    );
    const served = (r: typeof old | undefined) =>
      r?.invocation?.attempts.at(-1)?.servedModels ?? [];
    const oldModels = served(old), newModels = served(next);
    const comparable = before.corpusSha256 === after.corpusSha256 &&
      old.score.status !== "unknown" && next?.score.status !== "unknown" &&
      oldModels.length === 1 && newModels.length === 1 &&
      oldModels[0] === newModels[0];
    return {
      case: old.case,
      comparable,
      before: old.score,
      after: next?.score ?? null,
    };
  });
  return {
    mode: MODE,
    status: pairs.every((p) => p.comparable) ? "completed" : "unknown",
    before,
    after,
    pairs,
    limitations:
      "Fixed old-then-new order, one sample per case; text-only subscription replay is separate from live fleet review. No shadow filter savings are measured.",
  };
}
