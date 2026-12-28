import { assertEquals, assertRejects } from "@std/assert";
import {
  buildScopedReviewMeasurement,
  type ReviewStudy,
} from "../lib/scoped_review_measurement.ts";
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
  i.reviewStudyEvidence = {logs:[],events:[],historyComplete:false,
    sizes:[{repo:"org/public",number:1,linesChanged:101}],
    timeline:[{repo:"org/public",number:1,complete:true,commits:[{sha:"a",at:"2026-12-20T00:00:00Z"}],reviews:[{id:"77",at:"2026-12-20T01:00:00Z",state:"CHANGES_REQUESTED"},{id:"77",at:"2026-12-20T01:00:00Z",state:"CHANGES_REQUESTED"},{id:"78",at:"2026-12-29T01:00:00Z",state:"APPROVED"}]}]};
  const r = await buildScopedReviewMeasurement(i,s);
  assertEquals([r.rows[0]!.size,r.rows[0]!.sendBacks,r.rows[0]!.reviewRounds,r.rows[0]!.observedCommits], ["medium",1,1,1]);
  assertEquals(r.rows[0]!.findingCoverage,"unknown");
  assertEquals(r.rows[0]!.cleanControl,false);
  assertEquals(r.strata[0]!.sentBack.denominator,1);
});
