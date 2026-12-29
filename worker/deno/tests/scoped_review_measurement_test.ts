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
  i.reviewStudyEvidence = {
    logs: [log, log],
    events: [],
    historyComplete: false,
  };
  let r = await buildScopedReviewMeasurement(i, s);
  assertEquals(r.rows[0]!.sendBacks, 1);
  assertEquals(r.rows[0]!.findings[0]!.settlement, "unresolved");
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
    assertEquals(r.rows.map((r) => r.recordedEscapes), [1, 0, 0]);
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
