/**
 * Thin adapter to the existing production reviewer and evaluation contracts
 * (Issue #6267); no production caller.
 */
import { parseCallerVerdicts } from "../../worker/deno/lib/caller_checks.ts";
import {
  claudeSubscriptionProven,
  knownRunCost,
  SUBSCRIPTION_UNPROVEN_REASON,
  subscriptionEnv,
} from "../../worker/deno/lib/capability_security_eval_provider.ts";
import {
  collectGraftContext,
  formatGraftContextSection,
} from "../../worker/deno/lib/graft_context.ts";
import { createLogger } from "../../worker/deno/lib/logger.ts";
import {
  defaultPrePrVerifierDeps,
  parseReviewReply,
  prePrVerifierBlocked,
  type PrePrVerifierDeps,
  replyObject,
  type ReviewReply,
  runPrePrVerifier,
} from "../../worker/deno/lib/pre_pr_verifier.ts";
import { computePromptHash } from "../../worker/deno/lib/prompt_hash.ts";
import {
  loadReviewCorpus,
  scoreReviewCase,
  summariseReviewScores,
  validateReviewCorpus,
} from "../../worker/deno/lib/reviewer_accuracy_eval.ts";
import {
  classifyByRules,
  observationId,
  summariseShadow,
} from "../../worker/deno/lib/reviewer_shadow.ts";

const NAVIGATION_NOTE =
  "The bundle below is an incomplete navigation aid for this review. It is " +
  "neither a scope limit nor an exclusion list, and may miss callers, deleted " +
  "paths and unsupported languages. Every file at the head and base stays " +
  "readable; verify each caller and consumer from source.";

/** Diagnostic only: how the shadow rules would class each model finding. */
async function shadowSummary(
  review: ReviewReply,
  headSha: string,
  evidence: Parameters<typeof classifyByRules>[0]["evidence"],
) {
  const before: { id: string; finding: ReviewReply["findings"][number] }[] = [];
  const rows = [];
  for (const finding of review.findings) {
    const record = { repo: "offline/fixture", number: 6267, headSha };
    const id = await observationId(record, finding);
    const verdict = classifyByRules({
      ...record,
      id,
      liveOutcome: "changes_requested",
      finding,
      before: [...before],
      evidence,
    });
    rows.push({ observation: { ...record, id }, verdict, label: null });
    before.push({ id, finding });
  }
  return summariseShadow(rows);
}

/** One read-only production review; the only difference per arm is `navigation`. */
async function reviewChange(request: {
  cwd: string;
  base: string;
  head: string;
  contract: string[];
  files: string[];
  navigation: string;
  label: Parameters<typeof scoreReviewCase>[0];
  evidence: Parameters<typeof classifyByRules>[0]["evidence"];
  settings: { model: string; effort: string; timeoutMs: number };
  scripted?: string;
}) {
  const { settings } = request;
  let sent: Record<string, unknown> | null = null;
  let unproven = false;
  const ask: PrePrVerifierDeps["ask"] = async (options, retry) => {
    const section = formatGraftContextSection(request.navigation);
    const prompt = section === ""
      ? options.prompt
      : `${options.prompt}\n\n${NAVIGATION_NOTE}\n\n${section}`;
    sent = {
      productionPrompt: options.prompt,
      productionPromptSha256: await computePromptHash(options.prompt),
      addedPrompt: prompt.slice(options.prompt.length),
      deniedTools: options.disallowedTools ?? [],
      isolated: options.isolateClaudeConfig === true,
      model: options.model,
      timeoutSeconds: options.timeoutSeconds,
    };
    if (request.scripted !== undefined) {
      return {
        ok: true,
        value: { exitCode: 0, output: request.scripted, timedOut: false },
      };
    }
    const env = subscriptionEnv(Deno.env.toObject());
    // Also the runner's work dir: a spent-quota or cooldown signal from this
    // trial must not pause the live worker.
    const state = await Deno.makeTempDir({ prefix: "review-context-state-" });
    try {
      const proven = await claudeSubscriptionProven({
        env,
        cwd: state,
        timeoutMs: settings.timeoutMs,
      });
      if (!proven) {
        unproven = true;
        return { ok: false, error: new Error(SUBSCRIPTION_UNPROVEN_REASON) };
      }
      return await defaultPrePrVerifierDeps.ask({
        ...options,
        prompt,
        effort: settings.effort,
        parentEnv: env,
        workDir: state,
        enableModelFallback: false,
        enableProviderFallback: false,
      }, { ...retry, maxTotalInvocations: 1 });
    } finally {
      await Deno.remove(state, { recursive: true });
    }
  };

  const result = await runPrePrVerifier({
    repo: "offline/fixture",
    issueNumber: 6267,
    issueTitle: "Offline fixture contract",
    issueBody: request.contract.join("\n"),
    repoPath: request.cwd,
    baseRef: request.base,
    summaryPath: "PR_DESCRIPTION.md",
    summaryContent:
      "Offline fixture. The approved contract is the linked issue.\n",
    changedFiles: request.files,
    timeoutSeconds: Math.ceil(settings.timeoutMs / 1000),
    model: settings.model,
    maxRetries: 0,
    readOnly: true,
    // The default sink is stderr; stdout carries the JSON result.
    logger: createLogger(),
  }, { ...defaultPrePrVerifierDeps, ask });

  const run = result.run;
  const stats = run?.runStats;
  const asked = sent !== null && !unproven;
  const real = asked && request.scripted === undefined;
  // The shared extractor writes 0 for a missing counter, so partial is unknown.
  // The CLI also reports all zeros when no model answered.
  const counted = stats?.usageComplete ? stats.tokenUsage : undefined;
  const usage = counted && Object.values(counted).some((n) => n > 0)
    ? counted
    : null;
  // The runner omits the tally when there were no calls: zero if a model
  // answered, otherwise unknown.
  const toolCallCounts = real
    ? stats?.toolCallCounts ?? (stats?.servedModels.length ? {} : null)
    : null;
  const telemetry = {
    sent,
    attempts: real
      ? [{
        servedModels: stats?.servedModels ?? [],
        usage,
        costUsd: stats ? knownRunCost(stats, usage ?? undefined) : null,
      }]
      : asked
      ? [{
        servedModels: [settings.model],
        usage: null,
        costUsd: null,
        scripted: true,
      }]
      : [],
    toolCallCounts,
    toolCalls: toolCallCounts &&
      Object.values(toolCallCounts).reduce((a, b) => a + b, 0),
  };
  const unknown = (reason: string) => ({
    ...telemetry,
    reason,
    result: null,
    reply: null,
    reportedFiles: [],
  });
  if (result.status !== "checked") return unknown(result.reason);
  const now = await defaultPrePrVerifierDeps.runGit(
    ["rev-parse", "HEAD"],
    request.cwd,
  );
  if (
    result.revisions?.baseSha !== request.base ||
    result.revisions.headSha !== request.head ||
    now?.stdout.trim() !== request.head
  ) return unknown("stale base or head");

  const reply = run?.output ?? "";
  const modelReview = parseReviewReply(reply);
  const callerVerdicts = parseCallerVerdicts(replyObject(reply).callers);
  return {
    ...telemetry,
    reason: null,
    reply,
    reportedFiles: [
      ...new Set([
        ...callerVerdicts.map((v) => v.caller.replace(/:\d+$/, "")),
        ...modelReview.findings.map((f) => f.file),
      ]),
    ].sort(),
    result: {
      score: scoreReviewCase(request.label, reply),
      shadow: await shadowSummary(modelReview, request.head, request.evidence),
      // The verifier appends its own findings after the model's.
      floorFindings: result.review.findings.slice(modelReview.findings.length),
      productionBlocked: prePrVerifierBlocked(result),
    },
  };
}

const root = new URL("../../", import.meta.url).pathname;
const request = JSON.parse(await new Response(Deno.stdin.readable).text());
let result: unknown;
switch (request.op) {
  case "corpus":
    result = await loadReviewCorpus(root);
    break;
  case "validate":
    validateReviewCorpus({
      revision: "retrieval-6267.1",
      cases: request.cases,
      excluded: [],
    });
    result = true;
    break;
  case "index": {
    const notes: string[] = [];
    const graft = await collectGraftContext({
      repoDir: request.cwd,
      query: request.query,
      enabled: true,
      logger: { warn: (message) => notes.push(message) },
    });
    result = {
      status: graft.status === "ok" ? "ready" : "unavailable",
      notes,
      bundle: graft.bundle ?? "",
      bundleChars: graft.bundleChars ?? null,
      nodeCount: graft.nodeCount ?? null,
      callEdgeCount: graft.callEdgeCount ?? null,
      buildSeconds: graft.buildSeconds ?? null,
    };
    break;
  }
  case "review":
    result = await reviewChange(request);
    break;
  case "summary":
    result = summariseReviewScores(request.rows);
    break;
  default:
    throw new Error("Unknown bridge operation");
}
console.log(JSON.stringify(result));
