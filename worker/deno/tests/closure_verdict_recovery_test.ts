/**
 * The render step of the summary-rule recovery (Issue #2242).
 *
 * `completion_phase_closure_render_test.ts` drives the whole phase; this drives
 * `renderClosureBlocksFromVerdict` directly, so the paths that ask nothing —
 * an issue with no criteria, a summary the agent wrote correctly — and the
 * paths that cannot ask at all are each covered by their own case.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { renderClosureBlocksFromVerdict } from "../lib/closure_verdict_recovery.ts";
import { validateIndependentReview } from "../lib/independent_review_gate.ts";
import { findMissingCriteria } from "../lib/missing_criterion_close_guard.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  CLOSURE_VERDICT_CLOSE,
  CLOSURE_VERDICT_OPEN,
} from "../lib/closure_verdict.ts";

const REPO = "stSoftwareAU/VibeCoder";
const ISSUE = 2242;

const CRITERIA = ["the block is rendered", "the block passes both gates"];

const ISSUE_WITH_CRITERIA = `## Problem

Prose instead of the block.

## Acceptance Criteria

${CRITERIA.map((c) => `- [ ] ${c}`).join("\n")}
`;

const PROSE_SUMMARY = `## Summary

Did the work. Closes #${ISSUE}.
`;

const GOOD_SUMMARY = `## Summary

Did the work. Closes #${ISSUE}.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — the block is rendered — evidence: \`lib/closure_verdict.ts\` — reviewer: met
- **met** — the block passes both gates — evidence: \`tests/closure_verdict_test.ts\` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Australian English, TDD
`;

function verdictReply(covered: number): string {
  return [
    CLOSURE_VERDICT_OPEN,
    JSON.stringify({
      criteria: CRITERIA.slice(0, covered).map((criterion) => ({
        criterion,
        status: "met",
        evidence: "worker/deno/tests/closure_verdict_test.ts",
      })),
      standards: [{ status: "clean", finding: "Australian English, TDD" }],
    }),
    CLOSURE_VERDICT_CLOSE,
  ].join("\n");
}

/** A verdict whose second criterion is `missing`, with its reason. */
function verdictWithMissingReply(): string {
  return [
    CLOSURE_VERDICT_OPEN,
    JSON.stringify({
      criteria: [
        {
          criterion: CRITERIA[0],
          status: "met",
          evidence: "worker/deno/tests/closure_verdict_test.ts",
        },
        {
          criterion: CRITERIA[1],
          status: "missing",
          reason: "not attempted",
        },
      ],
      standards: [{ status: "clean", finding: "Australian English, TDD" }],
    }),
    CLOSURE_VERDICT_CLOSE,
  ].join("\n");
}

/** A closing keyword for #ISSUE, as GitHub reads it (Issue #4472). */
const CLOSING_KEYWORD_2242_RE =
  /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#2242\b/i;

interface Case {
  issueBody: string;
  /** Summary written to the canonical path; omitted, no summary file exists. */
  summary?: string;
  /** The reply every verdict question gets. */
  reply?: string;
  /** Make every model invocation fail to launch. */
  invocationFails?: boolean;
}

async function render(testCase: Case) {
  const repoPath = await Deno.makeTempDir();
  const summaryPath =
    `${repoPath}/docs/archive/pr-summaries/pr-summary-${ISSUE}.md`;
  if (testCase.summary !== undefined) {
    await Deno.mkdir(`${repoPath}/docs/archive/pr-summaries`, {
      recursive: true,
    });
    await Deno.writeTextFile(summaryPath, testCase.summary);
  }

  const config = buildDefaultWorkerConfig();
  const ctx: IssueContext = {
    repo: REPO,
    issueNumber: ISSUE,
    issueTitle: "Render the closure block",
    issueBody: testCase.issueBody,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "testbot",
    config,
  };
  const state: PhaseState = {
    branchName: `issue-${ISSUE}-render`,
    baseBranch: "main",
    defaultBranch: "main",
    repoPath,
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };

  let calls = 0;
  const prompts: string[] = [];
  const deps = createMockDeps({
    claude: {
      runClaudeWithRetry: (prompt) => {
        prompts.push(prompt.prompt);
        calls++;
        if (testCase.invocationFails) {
          return Promise.resolve({
            ok: false as const,
            error: new Error("rate limited"),
          });
        }
        return Promise.resolve({
          ok: true as const,
          value: {
            exitCode: 0,
            output: testCase.reply ?? "no verdict here",
            timedOut: false,
          },
        });
      },
    },
  });

  try {
    const outcome = await renderClosureBlocksFromVerdict(ctx, state, deps);
    let summary: string | null = null;
    try {
      summary = await Deno.readTextFile(summaryPath);
    } catch {
      summary = null;
    }
    return { outcome, calls, summary, prompts };
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
}

Deno.test("closure render - an issue stating no criteria asks nothing", async () => {
  const { outcome, calls } = await render({
    issueBody: "## Problem\n\nNo criteria here.\n",
    summary: PROSE_SUMMARY,
  });

  assertEquals(outcome.kind, "not-applicable");
  assertEquals(outcome.valid, true);
  assertEquals(calls, 0, "no model invocation");
});

Deno.test("closure render - a summary that already satisfies both gates asks nothing", async () => {
  const { outcome, calls, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: GOOD_SUMMARY,
  });

  assertEquals(outcome.kind, "already-valid");
  assertEquals(outcome.valid, true);
  assertEquals(calls, 0, "the agent's own block is still the happy path");
  assertEquals(summary, GOOD_SUMMARY, "the summary is untouched");
});

Deno.test("closure render - a full verdict is rendered into the summary", async () => {
  const { outcome, calls, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: PROSE_SUMMARY,
    reply: verdictReply(CRITERIA.length),
  });

  assertEquals(outcome.kind, "rendered");
  assertEquals(outcome.valid, true);
  assertEquals(calls, 1, "one question, no re-ask");
  assertStringIncludes(summary ?? "", "## Acceptance Criteria");
  assertStringIncludes(summary ?? "", "Closes #2242");
});

Deno.test("closure render - with no summary file the worker writes the canonical one", async () => {
  const { outcome, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    reply: verdictReply(CRITERIA.length),
  });

  assertEquals(outcome.kind, "rendered");
  assertEquals(outcome.valid, true);
  // The minimal body the completion phase would otherwise invent, plus blocks.
  assertStringIncludes(summary ?? "", `Closes #${ISSUE}.`);
  assertStringIncludes(summary ?? "", "## Standards Review");
});

Deno.test("closure render - a model invocation that cannot be launched changes nothing", async () => {
  const { outcome, calls, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: PROSE_SUMMARY,
    invocationFails: true,
  });

  assertEquals(outcome.kind, "unavailable");
  assertEquals(outcome.valid, false);
  assertEquals(calls, 2, "asked twice, then the block stands");
  assertEquals(summary, PROSE_SUMMARY, "nothing was invented");
});

Deno.test("closure render - a short verdict is rendered as it stands and stays invalid", async () => {
  const { outcome, calls, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: PROSE_SUMMARY,
    reply: verdictReply(1),
  });

  assertEquals(outcome.kind, "rendered");
  assertEquals(outcome.valid, false, "the gate still blocks on the shortfall");
  assertEquals(calls, 2, "asked once more, then rendered");
  assertStringIncludes(summary ?? "", "## Acceptance Criteria");
  assertStringIncludes(outcome.detail, "does not satisfy both gates");
});

Deno.test("closure render - a missing criterion turns the summary's Closes #N into Part of #N (Issue #4472)", async () => {
  const { outcome, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: PROSE_SUMMARY,
    reply: verdictWithMissingReply(),
  });

  assertEquals(outcome.kind, "rendered");
  assertStringIncludes(summary ?? "", `Part of #${ISSUE}`);
  assertEquals(CLOSING_KEYWORD_2242_RE.test(summary ?? ""), false);
  assertEquals(
    findMissingCriteria(summary ?? "").length,
    1,
    "the missing entry is still in the summary",
  );
});

Deno.test("closure render - with no summary file a missing criterion writes Part of #N (Issue #4472)", async () => {
  const { outcome, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    reply: verdictWithMissingReply(),
  });

  assertEquals(outcome.kind, "rendered");
  assertStringIncludes(summary ?? "", `Part of #${ISSUE}.`);
  assertEquals(CLOSING_KEYWORD_2242_RE.test(summary ?? ""), false);
});

Deno.test("closure render - an all-met verdict restores Closes #N over a Part of #N summary (Issue #4472)", async () => {
  const { outcome, summary } = await render({
    issueBody: ISSUE_WITH_CRITERIA,
    summary: `## Summary\n\nDid the work. Part of #${ISSUE}.\n`,
    reply: verdictReply(CRITERIA.length),
  });

  assertEquals(outcome.kind, "rendered");
  assertStringIncludes(summary ?? "", `Closes #${ISSUE}`);
  assertEquals(
    (summary ?? "").includes(`Part of #${ISSUE}`),
    false,
    "the withheld close is restored",
  );
});

Deno.test("closure render - a keyword for a different issue is left untouched (Issue #4472)", async () => {
  const cases: Array<{ summary: string; reply: string; keep: string }> = [
    {
      summary: "## Summary\n\nDid the work. Closes #9999.\n",
      reply: verdictWithMissingReply(),
      keep: "Closes #9999.",
    },
    {
      summary: "## Summary\n\nDid the work. Closes #9999.\n",
      reply: verdictReply(CRITERIA.length),
      keep: "Closes #9999.",
    },
    {
      summary: "## Summary\n\nDid the work. Part of #9999.\n",
      reply: verdictWithMissingReply(),
      keep: "Part of #9999.",
    },
    {
      summary: "## Summary\n\nDid the work. Part of #9999.\n",
      reply: verdictReply(CRITERIA.length),
      keep: "Part of #9999.",
    },
  ];
  for (const testCase of cases) {
    const { summary } = await render({
      issueBody: ISSUE_WITH_CRITERIA,
      summary: testCase.summary,
      reply: testCase.reply,
    });
    assertStringIncludes(summary ?? "", testCase.keep);
  }
});

Deno.test("closure verdict recovery - unresolved own-line findings survive rendering and still fail independent review", async () => {
  for (
    const reason of [
      "not fixed — extract the duplicated rule into one shared helper",
      "fixed in this diff",
    ]
  ) {
    const reply = [
      CLOSURE_VERDICT_OPEN,
      JSON.stringify({
        criteria: CRITERIA.map((criterion) => ({
          criterion,
          status: "met",
          evidence: "worker/deno/lib/closure_verdict.ts",
        })),
        standards: [{
          status: "violation",
          finding: "Duplicated business rule",
          evidence: "worker/deno/lib/closure_verdict.ts:42",
          reason,
        }],
      }),
      CLOSURE_VERDICT_CLOSE,
    ].join("\n");
    const result = await render({
      issueBody: ISSUE_WITH_CRITERIA,
      summary: PROSE_SUMMARY,
      reply,
    });
    assertEquals(result.outcome.kind, "rendered");
    const fixed = reason === "fixed in this diff";
    assertStringIncludes(result.summary!, `reason: ${reason}`);
    const review = validateIndependentReview({
      issueBody: ISSUE_WITH_CRITERIA,
      prSummaryContent: result.summary!,
    });
    assertEquals(result.outcome.valid, fixed);
    assertEquals(review.valid, fixed);
    if (!fixed) {
      assertStringIncludes(
        result.prompts[1]!,
        "If the breach remains unfixed, keep a reason saying it is not fixed and name the required fix",
      );
      assertStringIncludes(
        result.prompts[1]!,
        "Use `fixed in this diff` only for a breach already fixed on the branch",
      );
      assertEquals(
        result.prompts[1]!.includes("diff, never left standing; write"),
        false,
      );
      assertEquals(review.problems.length, 1);
      assertStringIncludes(review.problems[0]!, "neither fixed nor filed");
      assertStringIncludes(
        review.problems[0]!,
        "extract the duplicated rule into one shared helper",
      );
    } else {
      assertEquals(review.problems, []);
    }
  }
});
