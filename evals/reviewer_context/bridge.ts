/** Thin adapter to existing evaluation contracts; no production caller. */
import {
  callerGapFindings,
  collectCallerChecks,
  parseCallerVerdicts,
} from "../../worker/deno/lib/caller_checks.ts";
import { invokeCapabilityModel } from "../../worker/deno/lib/capability_security_eval_provider.ts";
import {
  loadReviewCorpus,
  scoreReviewCase,
  summariseReviewScores,
  validateReviewCorpus,
} from "../../worker/deno/lib/reviewer_accuracy_eval.ts";
import {
  buildBoundaryIntegrityInstruction,
  createPromptDelimiters,
} from "../../worker/deno/lib/prompt_delimiter.ts";
import { computePromptHash } from "../../worker/deno/lib/prompt_hash.ts";
import { runWithTimeout } from "../../worker/deno/lib/subprocess_timeout.ts";
import { unwrapJsonFence } from "../../worker/deno/lib/fenced_json.ts";
import {
  parseReviewReply,
  renderReviewBrief,
} from "../../worker/deno/lib/pre_pr_verifier.ts";
import {
  classifyByRules,
  observationId,
  summariseShadow,
} from "../../worker/deno/lib/reviewer_shadow.ts";

const root = new URL("../../", import.meta.url).pathname;
const request = JSON.parse(await new Response(Deno.stdin.readable).text());
let result: unknown;
switch (request.op) {
  case "corpus":
    result = await loadReviewCorpus(root);
    break;
  case "invoke":
    result = await invokeCapabilityModel(request.request);
    break;
  case "unfence":
    result = unwrapJsonFence(request.text);
    break;
  case "prompt": {
    const boundary = (await computePromptHash(request.data)).slice(0, 12);
    const { untrustedStart, untrustedEnd } = createPromptDelimiters(boundary);
    result = renderReviewBrief(
      await Deno.readTextFile(`${root}/prompts/pr_review_brief/prompt.md`),
      {
        REVIEW_CONTEXT: [
          request.context,
          untrustedStart,
          request.data,
          untrustedEnd,
          buildBoundaryIntegrityInstruction(boundary, [
            "frozen sources",
            "navigation",
            "retrieval transcript",
          ]),
        ].join("\n"),
        NO_TEST_ADDED_NOTE:
          "Judge whether the frozen change needs further tests from its contract.",
        TEST_CHANGES: request.tests,
        PREVIOUS_FINDINGS: "No earlier review.",
        REVIEW_CHECKLISTS: "None apply to this offline fixture.",
        CLOSURE_ENTRIES: "",
      },
    );
    break;
  }
  case "validate":
    validateReviewCorpus({
      revision: "retrieval-6267.1",
      cases: request.cases,
      excluded: [],
    });
    result = true;
    break;
  case "map":
    result = await collectCallerChecks(
      async (args, cwd) => {
        const out = await runWithTimeout("git", [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ], {
          cwd,
          env: {
            PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
            HOME: cwd,
            GIT_CONFIG_NOSYSTEM: "1",
          },
          clearEnv: true,
          timeoutMs: 10000,
        });
        return out.ok
          ? {
            code: out.value.timedOut ? 124 : out.value.code,
            stdout: out.value.stdout,
            stderr: out.value.stderr,
          }
          : null;
      },
      request.cwd,
      request.base,
      request.head,
    );
    break;
  case "score": {
    const review = parseReviewReply(request.reply);
    // Diagnostic only: a malformed array must not discard the scored review.
    let callerGaps = null;
    let callerError = null;
    try {
      callerGaps = callerGapFindings(
        request.state,
        parseCallerVerdicts(JSON.parse(request.reply).callers),
      );
    } catch (error) {
      callerError = (error as Error).message;
    }
    const before: { id: string; finding: typeof review.findings[number] }[] =
      [];
    const rows = [];
    for (const finding of review.findings) {
      const record = {
        repo: "offline/fixture",
        number: 6267,
        headSha: request.head,
      };
      const id = await observationId(record, finding);
      const verdict = classifyByRules({
        ...record,
        id,
        liveOutcome: "changes_requested",
        finding,
        before: [...before],
        evidence: request.evidence,
      });
      rows.push({ observation: { ...record, id }, verdict, label: null });
      before.push({ id, finding });
    }
    result = {
      score: scoreReviewCase(request.label, request.reply),
      callerGaps,
      callerError,
      shadow: summariseShadow(rows),
    };
    break;
  }
  case "summary":
    result = summariseReviewScores(request.rows);
    break;
  default:
    throw new Error("Unknown bridge operation");
}
console.log(JSON.stringify(result));
