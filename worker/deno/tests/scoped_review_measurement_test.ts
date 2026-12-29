import { assertEquals, assertRejects } from "@std/assert";
import {
  buildScopedReviewMeasurement,
  type ReviewStudy,
} from "../lib/scoped_review_measurement.ts";
import {
  buildLifecycleEvent,
  readLifecycleLedger,
} from "../lib/lifecycle_ledger.ts";
import { recordLifecyclePrSnapshot } from "../lib/lifecycle_pr_observation.ts";
import { buildAssignmentIdMarker } from "../lib/pr_body.ts";
import type { PrRollup } from "../lib/check_runs_batch.ts";
import { validateEscapedRegressionRecord } from "../lib/escaped_regression.ts";
import { prCompletionReportCommand } from "../commands/pr_completion_report.ts";
import type { PrCompletionInput } from "../lib/pr_completion_report.ts";
import type { WorkerConfig } from "../types.ts";

function fixture(): PrCompletionInput {
  return {
    cohort: {
      start: "2026-12-01T00:00:00Z",
      end: "2026-12-28T00:00:00Z",
      observedAt: "2026-12-28T00:00:00Z",
    },
    prs: [1, 2, 3, 4].map((number) => ({
      repo: "org/public",
      number,
      createdAt: `2026-12-${
        number === 1 ? "20" : number === 2 ? "22" : number === 3 ? "25" : "27"
      }T00:00:00Z`,
      baseRef: "main",
      defaultBranch: "main",
      headRef: "work",
      headSha: "abc",
      state: "open" as const,
      mergedAt: null,
      actionsComplete: false,
    })),
    actions: [],
    ciRuns: [],
    blockers: [],
    regressions: [],
    deployments: [],
    expectedDeployment: {
      components: ["reviewer"],
      revision: "abc",
      policyFingerprint: "a".repeat(64),
      maxHeartbeatAgeHours: 24,
    },
  };
}
function study(): ReviewStudy {
  return {
    version: 1,
    publicRepos: ["org/public"],
    before: { start: "2026-12-20T00:00:00Z", end: "2026-12-22T00:00:00Z" },
    after: { start: "2026-12-25T00:00:00Z", end: "2026-12-27T00:00:00Z" },
    cutoff: "2026-12-28T00:00:00Z",
    prEvidence: [],
    adjudications: [],
    regression: null,
  };
}
Deno.test("study half-open windows retain transition and censored PRs", async () => {
  const r = await buildScopedReviewMeasurement(fixture(), study());
  assertEquals(
    r.rows.map((r) => [r.number, r.period, r.censored, r.mergeHours]),
    [
      [1, "before", true, null],
      [2, "transition", true, null],
      [3, "after", true, null],
    ],
  );
  assertEquals(r.exclusions.outsideWindows, 1);
  assertEquals(r.inference, "observational");
  assertEquals(r.rows[0]!.reviewer, null);
  assertEquals(r.rows[0]!.sendBacks, null);
  assertEquals(r.rows[0]!.avoidable, null);
});
Deno.test("study deduplicates log rounds; settlement requires independent evidence", async () => {
  const i = fixture(), s = study();
  const log = {
    at: "2026-12-20T01:00:00Z",
    repo: "org/public",
    number: 1,
    title: "t",
    url: "u",
    headSha: "abc",
    outcome: "changes_requested" as const,
    summary: "dismissed",
    findings: [{ file: "a.ts", line: 1, problem: "broken" }],
    testChangeNotes: [],
    removedTests: [],
  };
  // Dismissed on the timeline, so the send-back count comes from the logs.
  i.reviewStudyEvidence = {
    logs: [log, log],
    events: [],
    historyComplete: false,
    timeline: [{
      repo: "org/public",
      number: 1,
      complete: true,
      commits: [],
      reviews: [
        { id: "1", at: log.at, state: "DISMISSED", headSha: log.headSha },
      ],
    }],
  };
  let r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.sendBacks, 1);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "unresolved");
  assertEquals(r.rows[0]!.verifiedRebuttals, null);
  const id = r.rows[0]!.findings[0]!.id;
  s.adjudications = [{
    id,
    repo: "org/public",
    number: 1,
    at: "2026-12-21T00:00:00Z",
    defect: "d1",
    class: "invalid",
    settlement: "disproved",
    independent: false,
    evidence: ["source quote"],
  }];
  r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "unresolved");
  s.adjudications[0]!.independent = true;
  r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "disproved");
  s.adjudications[0]!.settlement = "blocked";
  r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.verifiedRebuttals, 0);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "blocked");
  s.adjudications[0]!.settlement = "fixed";
  r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "fixed");
});
Deno.test("study rejects invalid windows and a cutoff beyond observation", async () => {
  const s = study();
  s.after.start = s.before.start;
  await assertRejects(
    () => buildScopedReviewMeasurement(fixture(), s),
    Error,
    "windows",
  );
  const future = study();
  future.cutoff = "2027-01-01T00:00:00Z";
  await assertRejects(
    () => buildScopedReviewMeasurement(fixture(), future),
    Error,
    "cutoff",
  );
});
Deno.test("report command study mode omits private identities and raw text, legacy replay stays compatible", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const i = fixture();
    i.prs.push({ ...i.prs[0]!, repo: "secret/private", number: 999 });
    const s = study();
    s.prEvidence = [{
      repo: "org/public",
      number: 1,
      taskType: "secret/private#999",
      linesChanged: 9,
      reviewer: null,
      evidence: [],
    }];
    await Deno.writeTextFile(`${dir}/input.json`, JSON.stringify(i));
    await Deno.writeTextFile(`${dir}/study.json`, JSON.stringify(s));
    const result = await prCompletionReportCommand.execute({
      input: `${dir}/input.json`,
      study: `${dir}/study.json`,
    }, {} as WorkerConfig);
    assertEquals(result.success, true);
    assertEquals(result.message.includes("secret/private"), false);
    assertEquals(result.message.includes("999"), false);
    const report = JSON.parse(result.message);
    assertEquals(report.exclusions.nonPublic, 1);
    const legacy = await prCompletionReportCommand.execute({
      input: `${dir}/input.json`,
    }, {} as WorkerConfig);
    assertEquals(legacy.success, true);
    assertEquals(JSON.parse(legacy.message).cohort.prCount, 5);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("study uses regression-learning attribution, not merge or failed CI as a regression", async () => {
  const s = study();
  s.regression = {
    evidence: {
      start: s.before.start,
      end: s.cutoff,
      source: "test",
      historyComplete: false,
      privateRepos: [],
      staleIssues: null,
    },
    summaries: [],
    events: [],
    guidance: null,
  };
  const i = fixture();
  i.regressions = [{
    repo: "org/public",
    prNumber: 1,
    detectedAt: "2026-12-26T00:00:00Z",
    resolved: false,
    source: "post_merge_ci",
  }];
  const r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.regressions!.counts.escapedRegressions, 0);
  assertEquals(r.regressions!.attributedToCohort, 0);
});

Deno.test("study uses cutoff timeline and different sized controls without inventing finding labels", async () => {
  const i = fixture(), s = study();
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    sizes: [{ repo: "org/public", number: 1, linesChanged: 101 }],
    timeline: [{
      repo: "org/public",
      number: 1,
      complete: true,
      commits: [{ sha: "a", at: "2026-12-20T00:00:00Z" }],
      reviews: [
        { id: "77", at: "2026-12-20T01:00:00Z", state: "CHANGES_REQUESTED" },
        { id: "77", at: "2026-12-20T01:00:00Z", state: "CHANGES_REQUESTED" },
        { id: "78", at: "2026-12-29T01:00:00Z", state: "APPROVED" },
      ],
    }],
  };
  const r = await buildScopedReviewMeasurement(i, s);
  assertEquals([
    r.rows[0]!.size,
    r.rows[0]!.sendBacks,
    r.rows[0]!.reviewRounds,
    r.rows[0]!.observedCommits,
  ], ["medium", 1, 1, 1]);
  assertEquals(r.rows[0]!.findingCoverage, "unknown");
  assertEquals(r.rows[0]!.cleanControl, null);
  assertEquals(r.strata[0]!.sentBack.denominator, 1);
});

Deno.test("study attributes confirmed escaped regressions only to their recorded introducing PR", async () => {
  for (
    const [repo, introducedBy] of [
      ["org/public", "org/public#1"],
      ["org/public", "ORG/PUBLIC#1"],
      ["ORG/PUBLIC", "org/public#1"],
    ]
  ) {
    const s = study();
    const record = validateEscapedRegressionRecord({
      repo: "org/public",
      contractKey: "safe-read",
      contract: "Read remains confined",
      classification: "regression",
      scope: "confirmed",
      introducedBy,
      attributionGap: null,
      detectedBy: "org/public#55",
      missed: { tests: "missing case", review: "missed boundary", merge: null },
      pattern: null,
      prevention: "exercise boundary",
      confirmedAt: "2026-12-26T00:00:00Z",
    });
    s.regression = {
      evidence: {
        start: s.before.start,
        end: s.cutoff,
        source: "test",
        historyComplete: false,
        privateRepos: [],
        staleIssues: null,
      },
      summaries: [{
        path: "public.md",
        fixIssue: 55,
        parse: { kind: "record", record },
      }],
      events: [],
      guidance: null,
    };
    const i = fixture();
    Object.assign(i.prs[0]!, {
      repo,
      state: "merged",
      mergedAt: "2026-12-21T00:00:00Z",
      closedAt: "2026-12-21T00:00:00Z",
    });
    const r = await buildScopedReviewMeasurement(i, s);
    assertEquals(r.regressions!.attributedToCohort, 1);
    assertEquals(r.rows.map((r) => r.recordedEscapes), [1, null, null]);
  }
});

Deno.test("study reviewer metadata accepts recorded pins and rejects hostile or incomplete identifiers", async () => {
  const valid = {
    model: "claude-fable-5-2",
    effort: "high",
    revision: "a".repeat(40),
    brief: "b".repeat(64),
  };
  for (
    const change of [
      {},
      { revision: "a".repeat(100_000) + "!" },
      { brief: "b".repeat(100_000) + "!" },
      { model: "claude-opus-" + "5".repeat(100_000) + "!" },
      { effort: "secret/private" },
    ]
  ) {
    const s = study();
    s.prEvidence = [{
      repo: "org/public",
      number: 1,
      taskType: "bug",
      linesChanged: 100,
      reviewer: { ...valid, ...change },
      evidence: ["recorded attempt"],
    }];
    const r = await buildScopedReviewMeasurement(fixture(), s);
    assertEquals(
      r.rows[0]!.reviewer,
      Object.keys(change).length ? null : valid,
    );
    assertEquals(r.rows[0]!.size, "small");
  }
});

Deno.test("study does not turn a dismissed review into evidence of no send-back", async () => {
  const i = fixture();
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    timeline: [{
      repo: "org/public",
      number: 1,
      complete: true,
      commits: [],
      reviews: [{ id: "1", at: "2026-12-20T01:00:00Z", state: "DISMISSED" }],
    }],
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.rows[0]!.dismissedReviews, 1);
  assertEquals(r.rows[0]!.sendBacks, null);
  assertEquals(r.rows[0]!.verifiedRebuttals, null);
  assertEquals(r.strata[0]!.sentBack.denominator, 0);
});

Deno.test("study deduplicates recorded lifecycle work and admits only evidenced actual waste before cutoff", async () => {
  const i = fixture(), s = study();
  const base = {
    issueNumber: 1,
    assignmentId: "3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e01",
    runId: "run-1",
    host: "host-a",
    repo: "org/public",
    recordedAt: "2026-12-20T02:00:00Z",
  };
  const opened = buildLifecycleEvent({
    ...base,
    kind: "gate",
    gate: "quality",
    result: "pass",
    attempt: Date.parse(base.recordedAt),
    prNumber: 1,
  });
  const work = buildLifecycleEvent({
    ...base,
    kind: "invocation",
    role: "executor",
    attempt: 1,
    provider: "claude",
    result: "success",
    durationSeconds: 3600,
    usage: "known",
    pricing: "known",
    estimatedApiEquivalentUsd: 2,
  });
  const repair = buildLifecycleEvent({
    ...base,
    kind: "follow_on",
    followOn: "repair_pr",
    attempt: 1,
    prNumber: 1,
  });
  const ci = buildLifecycleEvent({
    ...base,
    kind: "follow_on",
    followOn: "ci_fix",
    attempt: 1,
    prNumber: 1,
  });
  const retry = buildLifecycleEvent({
    ...base,
    kind: "follow_on",
    followOn: "retry",
    attempt: 1,
    prNumber: 1,
    usage: "known",
    pricing: "known",
    estimatedApiEquivalentUsd: 3,
  });
  i.ciRuns = [{
    repo: "org/public",
    prNumber: 1,
    runId: "1",
    kind: "workflow_run",
    durationMinutes: 1,
    startedAt: base.recordedAt,
    completedAt: base.recordedAt,
    outcome: "failure",
  }, {
    repo: "org/public",
    prNumber: 1,
    runId: "2",
    kind: "workflow_run",
    durationMinutes: 1,
    startedAt: base.recordedAt,
    completedAt: base.recordedAt,
    outcome: "success",
  }];
  i.blockers = [{
    repo: "org/public",
    prNumber: 1,
    blocker: "infrastructure",
    startedAt: base.recordedAt,
    endedAt: null,
  }];
  i.reviewStudyEvidence = {
    logs: [],
    events: [opened, work, work, repair, ci, retry],
    historyComplete: false,
  };
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    avoidable: {
      at: "2026-12-21T00:00:00Z",
      independent: true,
      evidence: ["timeline + adjudication"],
      commits: 1,
      reviews: 2,
      ciRuns: 3,
    },
  }];
  const r = await buildScopedReviewMeasurement(i, s);
  assertEquals([
    r.rows[0]!.greenHours,
    r.rows[0]!.invocationHours,
    r.rows[0]!.apiEquivalentUsd,
  ], [2, 1, 5]);
  assertEquals(r.rows[0]!.costPartial, true);
  assertEquals(r.rows[0]!.avoidable, { commits: 1, reviews: 2, ciRuns: 3 });
  assertEquals([
    r.rows[0]!.followUpFixes,
    r.rows[0]!.workflowRuns,
    r.rows[0]!.ciFailureSignals,
    r.rows[0]!.infrastructureFailures,
  ], [1, 2, 1, 1]);
  assertEquals(r.rows[0]!.followOns, {
    retry: 1,
    ci_fix: 1,
    pr_feedback: 0,
    merge_conflict: 0,
    repair_pr: 1,
  });
  s.prEvidence[0]!.avoidable!.at = "2026-12-29T00:00:00Z";
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).rows[0]!.avoidable,
    null,
  );
  s.prEvidence[0]!.avoidable!.at = "2026-12-21T00:00:00Z";
  s.prEvidence[0]!.avoidable!.independent = false;
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).rows[0]!.avoidable,
    null,
  );
});

Deno.test("study shadow projection publishes paired scores without ids, quotes or private observations", async () => {
  const s = study();
  const publicRow = {
    observation: {
      id: "secret/private#999",
      repo: "org/public",
      number: 1,
      headSha: "abc",
    },
    verdict: { class: "unsupported" as const, reason: "secret/private#999" },
    label: {
      class: "unsupported" as const,
      severity: "none" as const,
      evidence: ["secret/private#999"],
    },
  };
  s.shadow = [publicRow, {
    ...publicRow,
    observation: {
      ...publicRow.observation,
      repo: "secret/private",
      id: "another",
    },
  }];
  const r = await buildScopedReviewMeasurement(fixture(), s);
  assertEquals(r.shadow!.findings, 1);
  assertEquals(r.shadow!.baseline.falseBlocks.value, 1);
  assertEquals(r.shadow!.candidate.falseBlocks.value, 0);
  assertEquals(r.shadow!.measuredSavings, null);
  assertEquals(JSON.stringify(r).includes("secret/private"), false);
});

Deno.test("study censors later merges and includes a merge exactly at the cutoff", async () => {
  const i = fixture();
  i.cohort.observedAt = "2026-12-30T00:00:00Z";
  Object.assign(i.prs[0]!, {
    state: "merged",
    mergedAt: "2026-12-28T00:00:00Z",
    closedAt: "2026-12-28T00:00:00Z",
  });
  Object.assign(i.prs[1]!, {
    state: "closed",
    closedAt: "2026-12-23T00:00:00Z",
  });
  Object.assign(i.prs[2]!, {
    state: "merged",
    mergedAt: "2026-12-29T00:00:00Z",
    closedAt: "2026-12-29T00:00:00Z",
  });
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(
    r.rows.map((r) => [r.number, r.censored, r.mergeHours, r.postMergeHours]),
    [[1, false, 192, 0], [2, false, null, null], [3, true, null, null]],
  );
  assertEquals(r.strata.map((s) => s.openCensored), [0, 0, 1]);
});

Deno.test("study counts CI activity at start but failures only once completed by cutoff", async () => {
  const i = fixture(), s = study();
  const run = {
    repo: "org/public",
    prNumber: 1,
    runId: "1",
    kind: "workflow_run" as const,
    durationMinutes: 60,
    startedAt: "2026-12-27T23:00:00Z",
    outcome: "failure",
  };
  for (const completedAt of [null, "2026-12-28T00:00:01Z"]) {
    i.ciRuns = [{ ...run, completedAt }];
    const r = await buildScopedReviewMeasurement(i, s);
    assertEquals(r.rows[0]!.workflowRuns, 1);
    assertEquals(r.rows[0]!.ciFailureSignals, null);
  }
  i.ciRuns = [{ ...run, completedAt: s.cutoff }];
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).rows[0]!.ciFailureSignals,
    1,
  );
  i.ciRuns = [{ ...run, completedAt: s.cutoff, outcome: "success" }];
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).rows[0]!.ciFailureSignals,
    0,
  );
  i.ciRuns = [{ ...run, completedAt: s.cutoff, outcome: null }];
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).rows[0]!.ciFailureSignals,
    null,
  );
});

function qualityRollup(
  rollupState: string,
  status: string,
  conclusion: string | null,
): PrRollup {
  return {
    headSha: "abc",
    rollupState,
    checkRuns: [{ databaseId: 1, name: "quality", status, conclusion }],
    statusContexts: [],
    checkSuites: [],
  };
}
const failing = qualityRollup("FAILURE", "completed", "failure");
const running = qualityRollup("PENDING", "in_progress", null);
const passing = qualityRollup("SUCCESS", "completed", "success");

/** Events exactly as the production lifecycle writer stores them. */
async function observedEvents(
  observations: Array<
    { at: string; rollup: PrRollup; reviewDecision?: string }
  >,
) {
  const dir = await Deno.makeTempDir();
  try {
    const ledgerPath = `${dir}/ledger.jsonl`;
    for (const o of observations) {
      await recordLifecyclePrSnapshot({
        ledgerPath,
        host: "host-a",
        repo: "org/public",
        prNumber: 1,
        observedAt: o.at,
        rollup: o.rollup,
        snapshot: {
          body: `Closes #1\n${
            buildAssignmentIdMarker("3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e01")
          }`,
          headRefName: "issue-1",
          headRefOid: "abc",
          state: "OPEN",
          createdAt: "2026-12-20T00:00:00Z",
          closedAt: null,
          mergedAt: null,
          reviewDecision: o.reviewDecision ?? "",
        },
      });
    }
    return await readLifecycleLedger(ledgerPath);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("study time to green comes from the first passing quality gate the lifecycle writer records by the cutoff", async () => {
  const greenHours = async (
    events: Awaited<ReturnType<typeof observedEvents>>,
    observedAt = "2026-12-28T00:00:00Z",
  ) => {
    const i = fixture();
    i.cohort.observedAt = observedAt;
    i.reviewStudyEvidence = { logs: [], events, historyComplete: false };
    return (await buildScopedReviewMeasurement(i, study())).rows[0]!.greenHours;
  };
  const notGreen = [
    { at: "2026-12-20T01:00:00Z", rollup: failing },
    { at: "2026-12-20T02:00:00Z", rollup: running },
  ];

  const recovered = await observedEvents([
    ...notGreen,
    { at: "2026-12-20T03:00:00Z", rollup: passing },
    { at: "2026-12-20T05:00:00Z", rollup: passing },
  ]);
  assertEquals(
    recovered.flatMap((e) =>
      e.kind === "gate" && e.gate === "quality" ? [e.result] : []
    ),
    ["fail", "skipped", "pass", "pass"],
  );
  assertEquals(await greenHours(recovered), 3);

  assertEquals(await greenHours(await observedEvents(notGreen)), null);

  const atCutoff = await observedEvents([
    { at: "2026-12-28T00:00:00Z", rollup: passing },
  ]);
  assertEquals(await greenHours(atCutoff), 192);

  const afterCutoff = await observedEvents([
    { at: "2026-12-28T00:00:01Z", rollup: passing },
  ]);
  assertEquals(
    await greenHours(afterCutoff, "2026-12-30T00:00:00Z"),
    null,
  );

  const reviewOnly = await observedEvents([{
    at: "2026-12-20T01:00:00Z",
    rollup: failing,
    reviewDecision: "APPROVED",
  }]);
  assertEquals(
    reviewOnly.some((e) =>
      e.kind === "gate" && e.gate === "review" && e.result === "pass"
    ),
    true,
  );
  assertEquals(await greenHours(reviewOnly), null);
});

/** One logged review of PR 1 in the fixture. */
function review(over: Record<string, unknown> = {}) {
  return {
    at: "2026-12-20T01:00:00Z",
    repo: "org/public",
    number: 1,
    title: "t",
    url: "u",
    headSha: "abc",
    outcome: "changes_requested" as "changes_requested" | "approved" | "held",
    summary: "s",
    findings: [{ file: "a.ts", line: 1, problem: "broken" }],
    testChangeNotes: [],
    removedTests: [],
    ...over,
  };
}
const STATES = {
  changes_requested: "CHANGES_REQUESTED",
  approved: "APPROVED",
  held: "COMMENTED",
};
/** The logs, with a complete timeline showing the same reviews. */
function logged(...logs: ReturnType<typeof review>[]): PrCompletionInput {
  const i = fixture();
  const timeline = [...Map.groupBy(logs, (l) => l.number)].map((
    [number, own],
  ) => ({
    repo: "org/public",
    number,
    complete: true,
    commits: [],
    reviews: [
      ...new Map(own.map((l) => [`${l.headSha}:${l.at}`, l])).entries(),
    ].map(([id, l]) => ({
      id,
      at: l.at,
      state: STATES[l.outcome],
      headSha: l.headSha,
    })),
  }));
  i.reviewStudyEvidence = {
    logs,
    events: [],
    historyComplete: false,
    timeline,
  };
  return i;
}
async function firstRow(i: PrCompletionInput, s: ReviewStudy) {
  return (await buildScopedReviewMeasurement(i, s)).rows[0]!;
}
function adjudication(
  id: string,
  over: Partial<ReviewStudy["adjudications"][number]> = {},
): ReviewStudy["adjudications"][number] {
  return {
    id,
    repo: "org/public",
    number: 1,
    at: "2026-12-21T00:00:00Z",
    defect: "d1",
    class: "invalid",
    settlement: "disproved",
    independent: true,
    evidence: ["source quote"],
    ...over,
  };
}
const NONE = {
  introduced: 0,
  exposed: 0,
  "unrelated-debt": 0,
  invalid: 0,
  duplicate: 0,
  "out-of-scope": 0,
  unknown: 0,
};

Deno.test("study reports unadjudicated findings as unknown, not zero", async () => {
  const i = logged(review({
    findings: [
      { file: "a.ts", line: 1, problem: "broken" },
      { file: "b.ts", line: 2, problem: "also broken" },
    ],
  }));
  const s = study();
  const ids = (await firstRow(i, s)).findings.map((f) => f.id);
  assertEquals(ids.length, 2);
  const unknowns = async () => {
    const r = await firstRow(i, s);
    return [r.verifiedRebuttals, r.distinctDefects, r.distinctFindings];
  };

  s.adjudications = [adjudication(ids[0]!)];
  assertEquals(await unknowns(), [null, null, null]);

  for (
    const bad of [
      { independent: false },
      { evidence: [] },
      { at: "2026-12-29T00:00:00Z" },
      { class: "fine" as "invalid" },
      { settlement: "done" as "fixed" },
    ]
  ) {
    s.adjudications = [
      adjudication(ids[0]!),
      adjudication(ids[1]!, { defect: "d2", ...bad }),
    ];
    assertEquals(await unknowns(), [null, null, null], JSON.stringify(bad));
  }

  s.adjudications = [
    adjudication(ids[0]!),
    adjudication(ids[1]!, { defect: "d2" }),
  ];
  assertEquals(await unknowns(), [2, 0, { ...NONE, invalid: 2 }]);
});

Deno.test("study counts a defect seen at two heads once and publishes no label", async () => {
  const i = logged(
    review(),
    review({ at: "2026-12-20T02:00:00Z", headSha: "def" }),
  );
  const s = study();
  const ids = (await firstRow(i, s)).findings.map((f) => f.id);
  assertEquals(ids.length, 2);
  const counts = async () => {
    const r = await firstRow(i, s);
    return [
      r.classes.invalid,
      r.distinctFindings?.invalid,
      r.verifiedRebuttals,
      r.distinctDefects,
    ];
  };

  s.adjudications = ids.map((id) => adjudication(id));
  assertEquals(await counts(), [2, 1, 1, 0]);

  // A blank label falls back to the finding id.
  s.adjudications = ids.map((id) => adjudication(id, { defect: " " }));
  assertEquals(await counts(), [2, 2, 2, 0]);

  s.adjudications = ids.map((id) =>
    adjudication(id, {
      defect: "private-label",
      class: "introduced",
      settlement: "fixed",
    })
  );
  assertEquals(await counts(), [0, 0, 0, 1]);
  assertEquals(
    JSON.stringify(await buildScopedReviewMeasurement(i, s))
      .includes("private-label"),
    false,
  );
});

Deno.test("study calls a PR a clean control only on independent evidence", async () => {
  const approved = review({ outcome: "approved", findings: [] });
  const evidence = {
    at: "2026-12-27T00:00:00Z",
    independent: true,
    evidence: ["independent re-read"],
  };
  const s = study();
  const clean = async (
    i: PrCompletionInput,
    cleanControl?: typeof evidence,
  ) => {
    s.prEvidence = [{
      repo: "org/public",
      number: 1,
      taskType: "bug",
      linesChanged: 1,
      reviewer: null,
      evidence: ["source"],
      cleanControl,
    }];
    return (await firstRow(i, s)).cleanControl;
  };

  assertEquals(await clean(logged(approved)), null);
  assertEquals(await clean(logged(approved), evidence), true);
  for (
    const change of [
      { independent: false },
      { evidence: [] },
      { at: "2026-12-28T00:00:01Z" },
    ]
  ) {
    assertEquals(
      await clean(logged(approved), { ...evidence, ...change }),
      null,
      JSON.stringify(change),
    );
  }
  assertEquals(await clean(fixture(), evidence), null);
  // Unadjudicated, or what it found was lost: unknown.
  assertEquals(await clean(logged(review()), evidence), null);
  assertEquals(
    await clean(logged(review({ findings: [] })), evidence),
    null,
  );

  s.regression = {
    evidence: {
      start: s.before.start,
      end: s.cutoff,
      source: "test",
      historyComplete: false,
      privateRepos: [],
      staleIssues: null,
    },
    summaries: [{
      path: "public.md",
      fixIssue: 55,
      parse: {
        kind: "record",
        record: validateEscapedRegressionRecord({
          repo: "org/public",
          contractKey: "safe-read",
          contract: "Read remains confined",
          classification: "regression",
          scope: "confirmed",
          introducedBy: "org/public#1",
          attributionGap: null,
          detectedBy: "org/public#55",
          missed: { tests: "a case", review: "a boundary", merge: null },
          pattern: null,
          prevention: "exercise boundary",
          confirmedAt: "2026-12-26T00:00:00Z",
        }),
      },
    }],
    events: [],
    guidance: null,
  };
  assertEquals(await clean(logged(approved), evidence), false);
});

Deno.test("study leaves a clean control unknown when a change request is seen only on the timeline", async () => {
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  const clean = async (
    at: string,
    { state = "CHANGES_REQUESTED", headSha, record }: {
      state?: string;
      headSha?: string;
      record?: ReturnType<typeof review>;
    } = {},
  ) => {
    const i = logged(
      record ?? review({ outcome: "approved", findings: [] }),
    );
    i.reviewStudyEvidence!.timeline = [{
      repo: "org/public",
      number: 1,
      complete: true,
      commits: [],
      reviews: [{ id: "1", at, state, headSha }],
    }];
    return (await firstRow(i, s)).cleanControl;
  };

  // The logs miss what the change request found.
  assertEquals(await clean("2026-12-20T02:00:00Z"), null);
  // After the cutoff it is not counted.
  assertEquals(await clean("2026-12-28T00:00:01Z"), true);
  // A head the logs never saw leaves it unknown, up to the cutoff.
  const unseen = { state: "APPROVED", headSha: "zzz" };
  assertEquals(await clean("2026-12-20T02:00:00Z", unseen), null);
  assertEquals(await clean("2026-12-28T00:00:01Z", unseen), true);

  // Logged, with its finding adjudicated invalid: a wrong send-back.
  const record = review();
  const id = (await firstRow(logged(record), s)).findings[0]!.id;
  s.adjudications = [adjudication(id, { class: "invalid" })];
  assertEquals(await clean("2026-12-20T02:00:00Z", { record }), true);
});

Deno.test("study totals each period with known counts and unsummed medians", async () => {
  const i = fixture();
  const pr = (number: number, createdAt: string, hours: number | null) => ({
    ...i.prs[0]!,
    number,
    createdAt,
    ...(hours === null ? {} : {
      state: "merged" as const,
      mergedAt: new Date(Date.parse(createdAt) + hours * 3_600_000)
        .toISOString(),
    }),
  });
  i.prs = [
    pr(1, "2026-12-20T00:00:00Z", 10),
    pr(2, "2026-12-20T00:00:00Z", 1),
    pr(3, "2026-12-21T00:00:00Z", 2),
    pr(4, "2026-12-22T00:00:00Z", null),
    pr(5, "2026-12-25T00:00:00Z", 6),
    pr(6, "2026-12-26T00:00:00Z", 4),
  ];
  const timeline = (number: number, reviews: number) => ({
    repo: "org/public",
    number,
    complete: true,
    commits: [{ sha: `sha${number}`, at: "2026-12-20T00:00:00Z" }],
    reviews: Array.from({ length: reviews }, (_, n) => ({
      id: `${number}-${n}`,
      at: "2026-12-26T12:00:00Z",
      state: "CHANGES_REQUESTED",
    })),
  });
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    timeline: [timeline(1, 2), timeline(2, 1)],
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.periods.map((p) => [p.period, p.prs, p.merged]), [
    ["before", 3, 3],
    ["transition", 1, 0],
    ["after", 2, 2],
  ]);
  assertEquals(r.periods.map((p) => p.mergeHours), [
    { known: 3, median: 2, min: 1, max: 10 },
    { known: 0, median: null, min: null, max: null },
    { known: 2, median: 5, min: 4, max: 6 },
  ]);
  const [before, transition] = r.periods;
  assertEquals(before!.reviewRounds, { known: 2, total: 3 });
  assertEquals(before!.changeRequestRounds, { known: 2, total: 3 });
  assertEquals(before!.observedCommits, { known: 2, total: 2 });
  assertEquals(transition!.reviewRounds, { known: 0, total: null });
  for (
    const field of [
      "workflowRuns",
      "ciFailureSignals",
      "infrastructureFailures",
      "followUpFixes",
      "distinctDefects",
      "verifiedRebuttals",
      "recordedEscapes",
      "cleanControls",
    ] as const
  ) assertEquals(before![field], { known: 0, total: null }, field);
  for (
    const field of [
      "greenHours",
      "invocationHours",
      "apiEquivalentUsd",
    ] as const
  ) {
    assertEquals(
      before![field],
      { known: 0, median: null, min: null, max: null },
      field,
    );
  }
  assertEquals(before!.postMergeHours.known, 3);
  assertEquals(
    r.strata.find((s) => s.period === "before")!.mergeHours,
    { known: 3, median: 2, min: 1, max: 10 },
  );

  const empty = fixture();
  empty.prs = [];
  assertEquals(
    (await buildScopedReviewMeasurement(empty, study())).periods.map((p) => [
      p.period,
      p.prs,
    ]),
    [["before", 0], ["transition", 0], ["after", 0]],
  );
});

Deno.test("study totals count recorded escapes and only true clean controls", async () => {
  const i = logged(
    review({ outcome: "approved", findings: [] }),
    review({ number: 2, outcome: "changes_requested", findings: [] }),
  );
  i.prs[1]!.createdAt = "2026-12-20T00:00:00Z";
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  s.regression = {
    evidence: {
      start: s.before.start,
      end: s.cutoff,
      source: "test",
      historyComplete: false,
      privateRepos: [],
      staleIssues: null,
    },
    summaries: [],
    events: [],
    guidance: null,
  };
  const before = (await buildScopedReviewMeasurement(i, s)).periods[0]!;
  assertEquals(before.cleanControls, { known: 1, total: 1 });
  assertEquals(before.recordedEscapes, { known: 0, total: null });
  // PR 2 requested changes and recorded no finding, so it is unknown.
  assertEquals(before.verifiedRebuttals, { known: 1, total: 0 });
  s.regression.evidence.historyComplete = true;
  assertEquals(
    (await buildScopedReviewMeasurement(i, s)).periods[0]!.recordedEscapes,
    { known: 2, total: 0 },
  );
  // A PR judged not clean is known, but not totalled.
  const found = logged(
    review({ outcome: "approved", findings: [] }),
    review({ number: 2 }),
  );
  found.prs[1]!.createdAt = "2026-12-20T00:00:00Z";
  const id =
    (await buildScopedReviewMeasurement(found, s)).rows[1]!.findings[0]!.id;
  s.adjudications = [
    adjudication(id, { number: 2, class: "introduced", settlement: "fixed" }),
  ];
  assertEquals(
    (await buildScopedReviewMeasurement(found, s)).periods[0]!.cleanControls,
    { known: 2, total: 1 },
  );
});

Deno.test("study lists reviewer heartbeats by the cutoff without hosts or a rollout claim", async () => {
  const i = fixture();
  const beat = {
    component: "reviewer",
    hostId: "private-host",
    revision: "a".repeat(40),
    observedAt: "2026-12-27T00:00:00Z",
  };
  i.deployments = [
    beat,
    { ...beat, observedAt: "2026-12-28T00:00:01Z" },
    { ...beat, revision: "not-a-revision" },
    { ...beat, revision: undefined },
    { ...beat, component: "worker" },
  ];
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.coverage.reviewerHeartbeats, [{
    revision: "a".repeat(40),
    observedAt: "2026-12-27T00:00:00Z",
  }]);
  assertEquals(r.coverage.rollout, "unknown");
  assertEquals(
    r.limitations.includes(
      "A reviewer heartbeat shows the revision running at that instant, not when it rolled out.",
    ),
    true,
  );
  assertEquals(JSON.stringify(r).includes("private-host"), false);
});

/** A complete timeline of PR 1 holding these reviews. */
function onTimeline(
  i: PrCompletionInput,
  ...reviews: Array<{ state: string; headSha?: string }>
): PrCompletionInput {
  i.reviewStudyEvidence!.timeline = [{
    repo: "org/public",
    number: 1,
    complete: true,
    commits: [],
    reviews: reviews.map((r, n) => ({
      id: `${n}`,
      at: "2026-12-20T03:00:00Z",
      ...r,
    })),
  }];
  return i;
}
const approval = (over: Record<string, unknown> = {}) =>
  review({
    at: "2026-12-20T02:00:00Z",
    headSha: "def",
    outcome: "approved",
    findings: [],
    ...over,
  });

Deno.test("study counts send-backs from logs only when they cover every timeline review", async () => {
  const sendBacks = async (...logs: ReturnType<typeof review>[]) =>
    (await firstRow(
      onTimeline(
        logged(...logs),
        { state: "CHANGES_REQUESTED", headSha: "abc" },
        { state: "DISMISSED", headSha: "def" },
      ),
      study(),
    )).sendBacks;

  assertEquals(await sendBacks(approval()), null);
  assertEquals(await sendBacks(review(), approval()), 1);
  // A hold posts a comment-only review, so its round accounts for one.
  assertEquals(await sendBacks(review(), approval({ outcome: "held" })), 1);
  // Enough rounds, but none on the second reviewed head.
  assertEquals(
    await sendBacks(review(), approval({ headSha: "abc" })),
    null,
  );

  // A truncated timeline cannot rule out reviews it did not show.
  const onSeen = async (complete: boolean) => {
    const i = onTimeline(logged(review()), {
      state: "CHANGES_REQUESTED",
      headSha: "abc",
    });
    i.reviewStudyEvidence!.timeline![0]!.complete = complete;
    const s = study();
    s.adjudications = (await firstRow(i, s)).findings.map((f) =>
      adjudication(f.id)
    );
    const r = await firstRow(i, s);
    return [r.sendBacks, r.verifiedRebuttals];
  };
  assertEquals(await onSeen(false), [null, null]);
  assertEquals(await onSeen(true), [1, 1]);
});

Deno.test("study leaves finding counts unknown when the logs miss a review or its findings", async () => {
  const s = study();
  const counts = async (i: PrCompletionInput) => {
    s.adjudications = [];
    s.adjudications = (await firstRow(i, s)).findings.map((f) =>
      adjudication(f.id)
    );
    const r = await firstRow(i, s);
    return [r.distinctFindings, r.distinctDefects, r.verifiedRebuttals];
  };
  const known = [{ ...NONE, invalid: 1 }, 0, 1];
  const reviews = [
    { state: "CHANGES_REQUESTED", headSha: "abc" },
    { state: "APPROVED", headSha: "def" },
  ];

  assertEquals(
    await counts(onTimeline(logged(review()), ...reviews)),
    [null, null, null],
  );
  assertEquals(
    await counts(onTimeline(logged(review(), approval()), ...reviews)),
    known,
  );
  assertEquals(
    await counts(
      logged(review(), approval({ outcome: "changes_requested" })),
    ),
    [null, null, null],
  );
  assertEquals(await counts(logged(review(), approval())), known);
});

Deno.test("study calls no PR a clean control when the logs miss a timeline review", async () => {
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  const clean = async (...heads: string[]) =>
    (await firstRow(
      onTimeline(
        logged(approval()),
        ...heads.map((headSha) => ({ state: "APPROVED", headSha })),
      ),
      s,
    )).cleanControl;

  assertEquals(await clean("def"), true);
  assertEquals(await clean("def", "def"), null);
  assertEquals(await clean("abc"), null);
});

Deno.test("study treats an absent repair PR record as unknown, not zero", async () => {
  const i = fixture();
  i.reviewStudyEvidence = {
    logs: [],
    historyComplete: false,
    events: [buildLifecycleEvent({
      issueNumber: 1,
      assignmentId: "3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e01",
      runId: "run-1",
      host: "host-a",
      repo: "org/public",
      recordedAt: "2026-12-20T02:00:00Z",
      kind: "follow_on",
      followOn: "ci_fix",
      attempt: 1,
      prNumber: 1,
    })],
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.rows[0]!.followUpFixes, null);
  assertEquals(r.rows[0]!.followOns, {
    retry: 0,
    ci_fix: 1,
    pr_feedback: 0,
    merge_conflict: 0,
    repair_pr: null,
  });
  assertEquals(
    r.limitations.includes(
      "The worker does not yet record follow-up repair PRs, so none recorded is unknown, not zero.",
    ),
    true,
  );
});

Deno.test("study knows a zero escape count only from complete regression history", async () => {
  const s = study();
  const escapes = async (historyComplete: boolean) => {
    s.regression = {
      evidence: {
        start: s.before.start,
        end: s.cutoff,
        source: "test",
        historyComplete,
        privateRepos: [],
        staleIssues: null,
      },
      summaries: [],
      events: [],
      guidance: null,
    };
    return (await buildScopedReviewMeasurement(fixture(), s)).rows.map((r) =>
      r.recordedEscapes
    );
  };

  assertEquals(await escapes(false), [null, null, null]);
  assertEquals(await escapes(true), [0, 0, 0]);
});

Deno.test("study gives no CI counts for a PR with incomplete CI history", async () => {
  const i = fixture();
  i.ciRuns = [1, 2].map((prNumber) => ({
    repo: "org/public",
    prNumber,
    runId: `${prNumber}`,
    kind: "workflow_run" as const,
    durationMinutes: 1,
    startedAt: "2026-12-26T00:00:00Z",
    completedAt: "2026-12-26T00:01:00Z",
    outcome: "success",
  }));
  i.ciIncompletePrs = [{ repo: "ORG/PUBLIC", prNumber: 1 }];
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(
    r.rows.slice(0, 2).map((r) => [r.workflowRuns, r.ciFailureSignals]),
    [[null, null], [1, 0]],
  );
});

Deno.test("study totals distinct findings by class and avoidable work over known PRs", async () => {
  const i = logged(review());
  i.prs[1]!.createdAt = "2026-12-20T00:00:00Z";
  const s = study();
  const id = (await firstRow(i, s)).findings[0]!.id;
  s.adjudications = [adjudication(id)];
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    avoidable: {
      at: "2026-12-21T00:00:00Z",
      independent: true,
      evidence: ["timeline"],
      commits: 1,
      reviews: 2,
      ciRuns: 3,
    },
  }];
  const r = await buildScopedReviewMeasurement(i, s);
  const [before, transition] = r.periods;
  assertEquals(before!.prs, 2);
  const zero = { known: 1, total: 0 };
  assertEquals(before!.distinctFindings, {
    introduced: zero,
    exposed: zero,
    "unrelated-debt": zero,
    invalid: { known: 1, total: 1 },
    duplicate: zero,
    "out-of-scope": zero,
    unknown: zero,
  });
  assertEquals(before!.avoidable, {
    commits: { known: 1, total: 1 },
    reviews: { known: 1, total: 2 },
    ciRuns: { known: 1, total: 3 },
  });
  const none = { known: 0, total: null };
  assertEquals(transition!.distinctFindings.invalid, none);
  assertEquals(transition!.avoidable, {
    commits: none,
    reviews: none,
    ciRuns: none,
  });
});

Deno.test("study records reverts by the cutoff without calling them escaped regressions", async () => {
  const measure = async (source: "revert" | "post_merge_ci", at: string) => {
    const i = fixture();
    i.cohort.observedAt = "2026-12-30T00:00:00Z";
    i.regressions = [{
      repo: "org/public",
      prNumber: 1,
      detectedAt: at,
      resolved: true,
      source,
    }];
    const r = await buildScopedReviewMeasurement(i, study());
    return [
      r.rows[0]!.recordedReverts,
      r.rows[0]!.recordedEscapes,
      r.periods[0]!.recordedReverts,
      r.strata[0]!.recordedReverts,
    ];
  };
  const none = [null, null, { known: 0, total: null }, {
    known: 0,
    total: null,
  }];
  assertEquals(await measure("revert", "2026-12-28T00:00:00Z"), [
    1,
    null,
    { known: 1, total: 1 },
    { known: 1, total: 1 },
  ]);
  assertEquals(await measure("revert", "2026-12-28T00:00:01Z"), none);
  assertEquals(await measure("post_merge_ci", "2026-12-26T00:00:00Z"), none);
  const r = await buildScopedReviewMeasurement(fixture(), study());
  assertEquals(
    r.limitations.includes(
      "A recorded revert is not a confirmed regression, and none recorded is unknown, not zero.",
    ),
    true,
  );
});

Deno.test("study counts a held round as a timeline review, not as a defect", async () => {
  const held = review({ outcome: "held", findings: [] });
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  const row = await firstRow(
    onTimeline(logged(held), { state: "COMMENTED", headSha: "abc" }),
    s,
  );
  assertEquals(
    [row.distinctFindings, row.distinctDefects, row.verifiedRebuttals],
    [NONE, 0, 0],
  );
  assertEquals(row.cleanControl, null);
  assertEquals(
    (await firstRow(logged(held, approval()), s)).cleanControl,
    true,
  );
  const found = logged(held, review());
  assertEquals((await firstRow(found, s)).cleanControl, null);
  const id = (await firstRow(found, s)).findings[0]!.id;
  s.adjudications = [
    adjudication(id, { class: "introduced", settlement: "fixed" }),
  ];
  assertEquals((await firstRow(found, s)).cleanControl, false);
});

Deno.test("study counts review rounds only from a complete timeline", async () => {
  const rounds = async (complete: boolean) => {
    const i = onTimeline(logged(review()), {
      state: "CHANGES_REQUESTED",
      headSha: "abc",
    });
    i.reviewStudyEvidence!.timeline![0]!.complete = complete;
    return (await firstRow(i, study())).reviewRounds;
  };
  assertEquals(await rounds(false), null);
  assertEquals(await rounds(true), 1);
});

Deno.test("study knows dismissed reviews only as far as the timeline shows them", async () => {
  const dismissed = async (complete: boolean, state: string) => {
    const i = onTimeline(logged(), { state });
    i.reviewStudyEvidence!.timeline![0]!.complete = complete;
    return (await firstRow(i, study())).dismissedReviews;
  };
  assertEquals((await firstRow(fixture(), study())).dismissedReviews, null);
  assertEquals(await dismissed(true, "APPROVED"), 0);
  assertEquals(await dismissed(false, "APPROVED"), null);
  assertEquals(await dismissed(false, "DISMISSED"), 1);
});

Deno.test("study knows no zero escape count while a confirmed escape is unattributed", async () => {
  const s = study();
  const record = validateEscapedRegressionRecord({
    repo: "org/public",
    contractKey: "safe-read",
    contract: "Read remains confined",
    classification: "regression",
    scope: "confirmed",
    introducedBy: null,
    attributionGap: "history was squashed",
    detectedBy: "org/public#55",
    missed: { tests: "a case", review: "a boundary", merge: null },
    pattern: null,
    prevention: "exercise boundary",
    confirmedAt: "2026-12-26T00:00:00Z",
  });
  s.regression = {
    evidence: {
      start: s.before.start,
      end: s.cutoff,
      source: "test",
      historyComplete: true,
      privateRepos: [],
      staleIssues: null,
    },
    summaries: [{
      path: "public.md",
      fixIssue: 55,
      parse: { kind: "record", record },
    }],
    events: [],
    guidance: null,
  };
  const r = await buildScopedReviewMeasurement(fixture(), s);
  assertEquals(r.regressions!.counts.escapedRegressions, 1);
  assertEquals(r.rows.map((r) => r.recordedEscapes), [null, null, null]);
});

Deno.test("study counts in-period reviews from the timeline before the period ended", async () => {
  const i = fixture();
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    timeline: [{
      repo: "org/public",
      number: 1,
      complete: true,
      commits: [],
      reviews: [
        { id: "1", at: "2026-12-21T23:59:59.999Z", state: "APPROVED" },
        { id: "2", at: "2026-12-22T00:00:00Z", state: "CHANGES_REQUESTED" },
      ],
    }],
  };
  const r = await buildScopedReviewMeasurement(i, study());
  const row = r.rows[0]!;
  assertEquals([row.reviewRounds, row.sendBacks], [2, 1]);
  assertEquals(row.inPeriod, { reviewRounds: 1, sendBacks: 0 });
  assertEquals(r.periods[0]!.inPeriod, {
    reviewRounds: { known: 1, total: 1 },
    changeRequestRounds: { known: 1, total: 0 },
    prsSentBack: { known: 1, total: 0 },
  });
  const none = { known: 0, total: null };
  assertEquals(r.periods[1]!.inPeriod, {
    reviewRounds: none,
    changeRequestRounds: none,
    prsSentBack: none,
  });
  assertEquals(
    r.limitations.includes(
      "PR creation selects the period, but reviews run to the cutoff; `inPeriod` counts only reviews made before the period ended.",
    ),
    true,
  );
});

Deno.test("study ends each period's in-period window at its own exclusive end", async () => {
  const i = fixture();
  const ends = [
    "2026-12-22T00:00:00Z",
    "2026-12-25T00:00:00Z",
    "2026-12-27T00:00:00Z",
  ];
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    timeline: ends.map((end, n) => ({
      repo: "org/public",
      number: n + 1,
      complete: true,
      commits: [],
      reviews: [
        new Date(Date.parse(end) - 1).toISOString(),
        end,
      ].map((at, id) => ({ id: `${id}`, at, state: "CHANGES_REQUESTED" })),
    })),
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(
    r.rows.map((row) => [row.sendBacks, row.inPeriod]),
    ends.map(() => [2, { reviewRounds: 1, sendBacks: 1 }]),
  );
  assertEquals(
    r.periods.map((p) => p.inPeriod.prsSentBack),
    ends.map(() => ({ known: 1, total: 1 })),
  );
});

Deno.test("study counts in-period reviews from covering logs", async () => {
  const row = await firstRow(
    logged(
      approval({ at: "2026-12-21T23:59:59.999Z" }),
      review({ at: "2026-12-22T00:00:00Z" }),
    ),
    study(),
  );
  assertEquals([row.reviewRounds, row.sendBacks], [2, 1]);
  assertEquals(row.inPeriod, { reviewRounds: 1, sendBacks: 0 });
});

Deno.test("study leaves in-period counts unknown with the whole counts", async () => {
  const unknown = await firstRow(fixture(), study());
  assertEquals(unknown.inPeriod, { reviewRounds: null, sendBacks: null });
  // A dismissal hides the send-backs, not the rounds.
  const dismissed = await firstRow(
    onTimeline(logged(), { state: "DISMISSED" }),
    study(),
  );
  assertEquals(dismissed.inPeriod, { reviewRounds: 1, sendBacks: null });
});

Deno.test("study keeps a clean control through a change request whose finding is disproved", async () => {
  const s = study();
  const i = logged(review());
  const id = (await firstRow(i, s)).findings[0]!.id;
  const meta = {
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
  };
  const cleanControl = {
    at: "2026-12-27T00:00:00Z",
    independent: true,
    evidence: ["independent re-read"],
  };
  s.prEvidence = [{ ...meta, cleanControl }];
  s.adjudications = [adjudication(id)];
  const row = await firstRow(i, s);
  assertEquals([row.cleanControl, row.sendBacks], [true, 1]);
  s.adjudications = [adjudication(id, { class: "unknown" })];
  assertEquals((await firstRow(i, s)).cleanControl, null);
  for (const found of ["introduced", "exposed"] as const) {
    s.adjudications = [adjudication(id, { class: found, settlement: "fixed" })];
    assertEquals((await firstRow(i, s)).cleanControl, false, found);
  }
  s.adjudications = [adjudication(id)];
  s.prEvidence = [meta];
  assertEquals((await firstRow(i, s)).cleanControl, null);
});

Deno.test("study counts timed out and action required runs as CI failures", async () => {
  const i = fixture();
  i.ciRuns = ["timed_out", "action_required", "cancelled", "success"].map(
    (outcome) => ({
      repo: "org/public",
      prNumber: 1,
      runId: outcome,
      kind: "workflow_run" as const,
      durationMinutes: 1,
      startedAt: "2026-12-26T00:00:00Z",
      completedAt: "2026-12-26T00:01:00Z",
      outcome,
    }),
  );
  assertEquals((await firstRow(i, study())).ciFailureSignals, 2);
});

Deno.test("study rejects an unsupported version", async () => {
  await assertRejects(
    () =>
      buildScopedReviewMeasurement(fixture(), {
        ...study(),
        version: 2 as 1,
      }),
    Error,
    "unsupported study version",
  );
});

Deno.test("study rejects a snapshot that does not cover its windows", async () => {
  for (
    const change of [
      { start: "2026-12-20T00:00:01Z" },
      { end: "2026-12-26T23:59:59Z" },
    ]
  ) {
    const i = fixture();
    Object.assign(i.cohort, change);
    await assertRejects(
      () => buildScopedReviewMeasurement(i, study()),
      Error,
      "snapshot must cover study windows",
    );
  }
  const covering = fixture();
  Object.assign(covering.cohort, {
    start: "2026-12-20T00:00:00Z",
    end: "2026-12-27T00:00:00Z",
  });
  const r = await buildScopedReviewMeasurement(covering, study());
  assertEquals(r.rows.length, 3);
});

Deno.test("study counts a repeated PR once, whatever the repo's case", async () => {
  const i = fixture();
  i.prs.push({ ...i.prs[0]!, repo: "ORG/Public" });
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.rows.map((row) => row.number), [1, 2, 3]);
  assertEquals(r.exclusions.duplicatePrs, 1);
});

Deno.test("study knows nothing from logs without a timeline", async () => {
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  const i = logged(review({ outcome: "approved", findings: [] }));
  delete i.reviewStudyEvidence!.timeline;
  const r = await firstRow(i, s);
  assertEquals(
    [
      r.reviewRounds,
      r.sendBacks,
      r.distinctDefects,
      r.verifiedRebuttals,
      r.cleanControl,
    ],
    [null, null, null, null, null],
  );
});

Deno.test("study knows no zero escape count with a commit attribution or an unreadable record", async () => {
  const s = study();
  s.prEvidence = [{
    repo: "org/public",
    number: 1,
    taskType: "bug",
    linesChanged: 1,
    reviewer: null,
    evidence: ["source"],
    cleanControl: {
      at: "2026-12-27T00:00:00Z",
      independent: true,
      evidence: ["independent re-read"],
    },
  }];
  const i = logged(review({ outcome: "approved", findings: [] }));
  const measure = async (
    summaries: NonNullable<ReviewStudy["regression"]>["summaries"],
  ) => {
    s.regression = {
      evidence: {
        start: s.before.start,
        end: s.cutoff,
        source: "test",
        historyComplete: true,
        privateRepos: [],
        staleIssues: null,
      },
      summaries,
      events: [],
      guidance: null,
    };
    const r = await buildScopedReviewMeasurement(i, s);
    return [
      r.rows.map((row) => row.recordedEscapes),
      r.rows[0]!.cleanControl,
    ];
  };
  const unknown = [[null, null, null], true];
  assertEquals(await measure([]), [[0, 0, 0], true]);
  const record = validateEscapedRegressionRecord({
    repo: "org/public",
    contractKey: "safe-read",
    contract: "Read remains confined",
    classification: "regression",
    scope: "confirmed",
    introducedBy: "commit:abc1234",
    attributionGap: null,
    detectedBy: "org/public#55",
    missed: { tests: "a case", review: "a boundary", merge: null },
    pattern: null,
    prevention: "exercise boundary",
    confirmedAt: "2026-12-26T00:00:00Z",
  });
  assertEquals(
    await measure([{
      path: "public.md",
      fixIssue: 55,
      parse: { kind: "record", record },
    }]),
    unknown,
  );
  assertEquals(
    await measure([{
      path: "broken.md",
      fixIssue: 56,
      parse: { kind: "invalid", reason: "bad JSON" },
    }]),
    unknown,
  );
});

Deno.test("study treats a disproved introduced or exposed finding as unadjudicated", async () => {
  const i = logged(review());
  const s = study();
  const id = (await firstRow(i, s)).findings[0]!.id;
  const judged = async (cls: "introduced" | "exposed" | "invalid") => {
    s.adjudications = [adjudication(id, { class: cls })];
    const r = await firstRow(i, s);
    return [r.findings[0]!.class, r.findings[0]!.settlement, r.distinctDefects];
  };
  const unsupported: Awaited<ReturnType<typeof judged>> = [
    "unknown",
    "unresolved",
    null,
  ];
  assertEquals(await judged("introduced"), unsupported);
  assertEquals(await judged("exposed"), unsupported);
  assertEquals(await judged("invalid"), ["invalid", "disproved", 0]);
});

Deno.test("study refuses a cutoff before the after window ends", async () => {
  const s = study();
  s.cutoff = "2026-12-26T00:00:00Z";
  await assertRejects(
    () => buildScopedReviewMeasurement(fixture(), s),
    Error,
    "study cutoff must cover windows and not exceed observation",
  );
});

Deno.test("study validates shadow labels on public rows only", async () => {
  const s = study();
  const row = (repo: string) => ({
    observation: { id: "one", repo, number: 1, headSha: "abc" },
    verdict: { class: "unsupported" as const, reason: "r" },
    label: {
      class: "unsupported" as const,
      severity: "critical" as const,
      evidence: ["e"],
    },
  });
  s.shadow = [row("org/public")];
  await assertRejects(
    () => buildScopedReviewMeasurement(fixture(), s),
    Error,
    "shadow label one: only a material finding has a severity",
  );
  s.shadow = [row("secret/private")];
  const r = await buildScopedReviewMeasurement(fixture(), s);
  assertEquals(r.shadow!.findings, 0);
});

Deno.test("study totals fleet periods over fleet-authored PRs only", async () => {
  const i = fixture();
  i.prs[1]!.createdAt = "2026-12-20T00:00:00Z";
  const entry = (number: number, fleetAuthored: boolean | null) => ({
    repo: "org/public",
    number,
    linesChanged: 1,
    fleetAuthored,
  });
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    sizes: [entry(1, true), entry(2, false), entry(3, null)],
    timeline: [1, 2].map((number) => ({
      repo: "org/public",
      number,
      complete: true,
      commits: [],
      reviews: [{
        id: `${number}`,
        at: "2026-12-20T01:00:00Z",
        state: number === 1 ? "CHANGES_REQUESTED" : "APPROVED",
      }],
    })),
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.rows.map((row) => row.fleetAuthored), [true, false, null]);
  assertEquals(r.coverage.fleetAuthorKnown, 2);
  const before = (p: typeof r.periods) => [
    p[0]!.prs,
    p[0]!.sentBack.numerator,
    p[0]!.sentBack.denominator,
  ];
  assertEquals(before(r.periods), [2, 1, 2]);
  assertEquals(before(r.fleetPeriods!), [1, 1, 1]);
  assertEquals(r.fleetPeriods!.map((p) => [p.period, p.prs]), [
    ["before", 1],
    ["transition", 0],
    ["after", 0],
  ]);
});

Deno.test("study replays a snapshot without author flags as unknown", async () => {
  const i = fixture();
  i.reviewStudyEvidence = {
    logs: [],
    events: [],
    historyComplete: false,
    sizes: [{ repo: "org/public", number: 1, linesChanged: 1 }],
  };
  const r = await buildScopedReviewMeasurement(i, study());
  assertEquals(r.rows.map((row) => row.fleetAuthored), [null, null, null]);
  assertEquals(r.fleetPeriods, null);
  assertEquals(r.coverage.fleetAuthorKnown, 0);
});
