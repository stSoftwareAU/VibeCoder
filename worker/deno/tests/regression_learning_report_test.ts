/** Tests the regression learning report and its CLI (Issue #5695). */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  appendLifecycleEvent,
  buildLifecycleEvent,
  type LifecycleEvent,
} from "../lib/lifecycle_ledger.ts";
import type {
  EscapedRegressionParse,
  EscapedRegressionRecord,
} from "../lib/escaped_regression.ts";
import {
  buildRegressionLearningReport,
  type RegressionLearningEvidence,
} from "../lib/regression_learning_report.ts";
import { regressionLearningReportCli } from "../lib/regression_learning_report_cli.ts";
import type { LedgerRecord } from "../../../.claude/skills/review-fleet-prs/scripts/guidance.ts";

const WINDOW = {
  start: "2026-10-01T00:00:00.000Z",
  end: "2026-10-31T00:00:00.000Z",
};
const NONE = { tests: null, review: null, merge: null };
const BASE: EscapedRegressionRecord = {
  repo: "org/repo",
  contractKey: "stale-claim",
  contract: "Closed issues are not claimed again",
  classification: "regression",
  scope: "confirmed",
  introducedBy: "org/repo#4100",
  attributionGap: null,
  detectedBy: "org/repo#5200",
  missed: {
    tests: "no test covered closed issues",
    review: "review checked the diff only",
    merge: "merge gate ran before the regression test",
  },
  pattern: "state-trust",
  prevention: "Cover closed issues in the claim regression test",
  confirmedAt: "2026-10-05T00:00:00Z",
};

function evidence(
  overrides: Partial<RegressionLearningEvidence> = {},
): RegressionLearningEvidence {
  return {
    ...WINDOW,
    source: "synthetic fixture, not deployed fleet evidence",
    historyComplete: true,
    privateRepos: [],
    staleIssues: null,
    ...overrides,
  };
}

function record(
  changes: Partial<EscapedRegressionRecord> = {},
): EscapedRegressionParse {
  return { kind: "record", record: { ...BASE, ...changes } };
}

function summary(
  fixIssue: number,
  parse: EscapedRegressionParse,
  dir = "a",
): { path: string; fixIssue: number; parse: EscapedRegressionParse } {
  return { path: `${dir}/pr-summary-${fixIssue}.md`, fixIssue, parse };
}

function assignmentId(issueNumber: number): string {
  return `11111111-1111-4111-8111-${String(issueNumber).padStart(12, "0")}`;
}

/**
 * One fix's lifecycle: a manager call (cost 2), a CI follow-on (cost 4) that
 * carries no issue number, a failed review gate and a merge.
 */
function fixEvents(
  issueNumber: number,
  prNumber: number,
  repo = "org/repo",
): LifecycleEvent[] {
  const base = {
    assignmentId: assignmentId(issueNumber),
    host: "host-1",
    repo,
  };
  return [
    buildLifecycleEvent({
      kind: "assignment",
      ...base,
      runId: "run-1",
      issueNumber,
      recordedAt: "2026-10-02T00:00:00.000Z",
      assignedAt: "2026-10-02T00:00:00.000Z",
      cohort: "control",
      reused: false,
      treatment: { roles: [{ role: "manager", provider: "claude" }] },
    }),
    buildLifecycleEvent({
      kind: "invocation",
      ...base,
      runId: "run-1",
      issueNumber,
      role: "manager",
      provider: "claude",
      attempt: 1,
      result: "success",
      usage: "known",
      pricing: "known",
      estimatedApiEquivalentUsd: 2,
      recordedAt: "2026-10-02T00:00:01.000Z",
    }),
    buildLifecycleEvent({
      kind: "follow_on",
      ...base,
      runId: "fix-1",
      followOn: "ci_fix",
      prNumber,
      attempt: 1,
      usage: "known",
      pricing: "known",
      estimatedApiEquivalentUsd: 4,
      recordedAt: "2026-10-02T00:00:02.000Z",
    }),
    buildLifecycleEvent({
      kind: "gate",
      ...base,
      runId: "run-1",
      issueNumber,
      gate: "review",
      result: "fail",
      attempt: 1,
      prNumber,
      recordedAt: "2026-10-02T00:00:03.000Z",
    }),
    buildLifecycleEvent({
      kind: "outcome",
      ...base,
      runId: "run-1",
      issueNumber,
      outcome: "merged",
      prNumber,
      recordedAt: "2026-10-02T00:00:04.000Z",
    }),
  ];
}

Deno.test("each classification is counted once and attribution gaps are counted (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record()),
      summary(
        5002,
        record({
          classification: "pre-existing",
          contractKey: "label-drift",
          missed: NONE,
        }),
      ),
      summary(
        5003,
        record({
          classification: "authorised-behaviour",
          contractKey: "retry-budget",
          missed: NONE,
        }),
      ),
      summary(
        5004,
        record({
          contractKey: "webhook-retry",
          introducedBy: null,
          attributionGap: "no commit in the window touched the webhook path",
          scope: "owner-audit",
          missed: {
            tests: "no test covered webhook retries",
            review: null,
            merge: "merge gate ran before the regression test",
          },
        }),
      ),
    ],
    events: fixEvents(5001, 7001),
    guidance: null,
  });
  assertEquals(report.counts, {
    records: 4,
    escapedRegressions: 2,
    preExisting: 1,
    authorisedBehaviour: 1,
    unknownAttribution: 1,
    ownerAudits: 1,
    missedBy: { tests: 2, review: 1, merge: 2 },
    duplicatesIgnored: 0,
    invalidRecords: 0,
    outOfWindow: 0,
  });
  assertEquals(report.incidents.map((row) => row.kind), [
    "escaped-regression",
    "pre-existing",
    "authorised-behaviour",
    "escaped-regression",
  ]);
});

Deno.test("the same record in two summaries is counted once (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record(), "a"),
      summary(5001, record(), "b"),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.records, 2);
  assertEquals(report.counts.duplicatesIgnored, 1);
  assertEquals(report.counts.escapedRegressions, 1);
  assertEquals(report.incidents.length, 1);
});

Deno.test("a ledger event supplied by two host ledgers is costed once (Issue #5695)", async () => {
  const once = fixEvents(5001, 7001);
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5001, record())],
    events: [...once, ...once],
    guidance: null,
  });
  assertEquals(report.incidents[0]!.cost.spend!.estimatedApiEquivalentUsd, 6);
  assertEquals(report.incidents[0]!.cost.followOns, { ci_fix: 1 });
  assertEquals(report.incidents[0]!.cost.invocations, 1);
  assertEquals(report.incidents[0]!.cost.failedGates, 1);
  assertEquals(report.incidents[0]!.fixPrs, [7001]);
  assertEquals(report.cost.spend.estimatedApiEquivalentUsd, 6);
  assertEquals(report.cost.followOns, { ci_fix: 1 });
  assertEquals(report.cost.invocations, 1);
  assertEquals(report.cost.failedGates, 1);
});

Deno.test("repeated fixes need two distinct fix issues for one contract (Issue #5695)", async () => {
  const repeated = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record({ contractKey: "stale-claim" })),
      summary(5002, record({ contractKey: "stale-claim" })),
      summary(5003, record({ contractKey: "label-drift" })),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(repeated.repeatedFixes, [{
    repo: "org/repo",
    contractKey: "stale-claim",
    fixIssues: [5001, 5002],
  }]);
  const sameFix = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record({ contractKey: "stale-claim" }), "a"),
      summary(5001, record({ contractKey: "stale-claim" }), "b"),
      summary(5001, record({ contractKey: "label-drift" }), "c"),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(sameFix.repeatedFixes, []);
  assertEquals(sameFix.counts.duplicatesIgnored, 1);
});

Deno.test("a systemic pattern needs two distinct fix issues (Issue #5695)", async () => {
  const oneFix = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record({ contractKey: "stale-claim" })),
      summary(5001, record({ contractKey: "label-drift" })),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(oneFix.systemicPatterns, []);
  const twoFixes = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [
      summary(5001, record({ contractKey: "stale-claim" })),
      summary(5001, record({ contractKey: "label-drift" })),
      summary(5002, record({ contractKey: "retry-budget" })),
      summary(
        5003,
        record({
          classification: "pre-existing",
          contractKey: "queue-order",
          missed: NONE,
        }),
      ),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(twoFixes.systemicPatterns, [{
    pattern: "state-trust",
    incidents: 2,
    evidence: ["org/repo#5001", "org/repo#5002"],
    guidance: null,
  }]);
});

Deno.test("an unknown introducing change is counted and listed as a gap (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(
      5005,
      record({
        contractKey: "webhook-retry",
        introducedBy: null,
        attributionGap: "no commit in the window touched the claim path",
      }),
    )],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.unknownAttribution, 1);
  assert(
    report.evidenceGaps.includes(
      "introducing change unknown for org/repo#5005: no commit in the window touched the claim path",
    ),
  );
});

Deno.test("an unobserved fix PR and an absent ledger leave cost null, not zero (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5006, record({ contractKey: "retry-budget" }))],
    events: [],
    guidance: null,
  });
  assert(
    report.evidenceGaps.includes(
      "fix PR not observed in the supplied ledgers for org/repo#5006",
    ),
  );
  assert(
    report.evidenceGaps.includes(
      "no agent invocation or follow-on recorded for org/repo#5006; repair/CI/agent cost unmeasured",
    ),
  );
  assertEquals(report.incidents[0]!.cost.spend, null);
  assertEquals(report.cost.spend.estimatedApiEquivalentUsd, null);
  assertEquals(report.cost.spend.partial, true);
});

Deno.test("stale issues are unknown when not supplied and counted once in the window (Issue #5695)", async () => {
  const unknown = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [],
    events: [],
    guidance: null,
  });
  assertEquals(unknown.staleIssuesCaught, null);
  assert(
    unknown.evidenceGaps.includes(
      "stale issues caught pre-implementation were not supplied; the lifecycle ledger does not record them",
    ),
  );
  const counted = await buildRegressionLearningReport({
    evidence: evidence({
      staleIssues: [
        {
          repo: "org/repo",
          issueNumber: 6001,
          closedAt: "2026-10-03T00:00:00Z",
        },
        {
          repo: "org/repo",
          issueNumber: 6001,
          closedAt: "2026-10-03T00:00:00Z",
        },
        {
          repo: "ORG/repo",
          issueNumber: 6001,
          closedAt: "2026-10-03T00:00:00Z",
        },
        {
          repo: "org/repo",
          issueNumber: 6002,
          closedAt: "2026-09-01T00:00:00Z",
        },
        {
          repo: "org/repo",
          issueNumber: 6003,
          closedAt: "2026-10-30T00:00:00Z",
        },
      ],
    }),
    summaries: [],
    events: [],
    guidance: null,
  });
  assertEquals(counted.staleIssuesCaught, 2);
});

Deno.test("a record confirmed outside the window is ignored (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5007, record({ confirmedAt: "2026-09-30T23:59:59Z" }))],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.outOfWindow, 1);
  assertEquals(report.counts.escapedRegressions, 0);
  assertEquals(report.incidents, []);
});

Deno.test("an invalid record is counted and its gap names the path and reason (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5008, {
      kind: "invalid",
      reason: "the ## Escaped Regression JSON is not valid JSON",
    })],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.invalidRecords, 1);
  assertEquals(report.counts.records, 0);
  assert(
    report.evidenceGaps.includes(
      "invalid escaped regression record in a/pr-summary-5008.md: the ## Escaped Regression JSON is not valid JSON",
    ),
  );
});

Deno.test("an invalid observation window is refused (Issue #5695)", async () => {
  await assertRejects(
    () =>
      buildRegressionLearningReport({
        evidence: evidence({ start: WINDOW.end, end: WINDOW.start }),
        summaries: [],
        events: [],
        guidance: null,
      }),
    Error,
    "window",
  );
  await assertRejects(
    () =>
      buildRegressionLearningReport({
        evidence: evidence({ start: "not a time" }),
        summaries: [],
        events: [],
        guidance: null,
      }),
    Error,
    "window",
  );
});

Deno.test("a private repository is pseudonymised and its numbers and text are withheld (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret-tool"] }),
    summaries: [
      summary(
        90417,
        record({
          repo: "Acme/Secret-Tool",
          contractKey: "vault-rotation",
          contract: "Vault token rotation skips revoked keys",
          introducedBy: "Acme/Secret-Tool#90415",
          detectedBy: "Acme/Secret-Tool#90418",
          prevention: "Pin the rotation regression in CI",
        }),
      ),
      summary(
        5010,
        record({
          prevention: "Also cover Acme/Secret-Tool#90417 in the claim test",
        }),
      ),
    ],
    events: fixEvents(90417, 7090, "Acme/Secret-Tool"),
    guidance: null,
  });
  const text = JSON.stringify(report).toLowerCase();
  for (
    const withheld of [
      "secret-tool",
      "acme",
      "90415",
      "90417",
      "90418",
      "7090",
      "vault token rotation",
      "pin the rotation",
    ]
  ) {
    assertEquals(text.includes(withheld), false, withheld);
  }
  assert(text.includes("private:"));
  const secret = report.incidents.find((row) => row.fixIssue === null)!;
  assert(/^private:[0-9a-f]{12}$/.test(secret.repo));
  assertEquals(secret.fixPrs, null);
  assertEquals(secret.introducedBy, null);
  assertEquals(secret.detectedBy, null);
  assertEquals(secret.contract, "[private repository]");
  assertEquals(secret.prevention, "[private repository]");
  assertEquals(secret.missed.tests, "[private repository]");
  const public_ = report.incidents.find((row) => row.fixIssue === 5010)!;
  assertEquals(public_.repo, "org/repo");
  assertEquals(public_.introducedBy, "org/repo#4100");
  assertEquals(public_.detectedBy, "org/repo#5200");
});

/** An assignment and a merged outcome only: no invocation or follow-on carries cost. */
function assignedAndMerged(
  issueNumber: number,
  prNumber: number,
): LifecycleEvent[] {
  const base = {
    assignmentId: assignmentId(issueNumber),
    host: "host-1",
    repo: "org/repo",
  };
  return [
    buildLifecycleEvent({
      kind: "assignment",
      ...base,
      runId: "run-1",
      issueNumber,
      recordedAt: "2026-10-02T00:00:00.000Z",
      assignedAt: "2026-10-02T00:00:00.000Z",
      cohort: "control",
      reused: false,
      treatment: { roles: [{ role: "manager", provider: "claude" }] },
    }),
    buildLifecycleEvent({
      kind: "outcome",
      ...base,
      runId: "run-1",
      issueNumber,
      outcome: "merged",
      prNumber,
      recordedAt: "2026-10-02T00:00:04.000Z",
    }),
  ];
}

Deno.test("a fix with no invocation or follow-on has null spend and a gap, not zero (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5020, record({ contractKey: "gate-only" }))],
    events: assignedAndMerged(5020, 7020),
    guidance: null,
  });
  assertEquals(report.incidents[0]!.cost.spend, null);
  assertEquals(report.incidents[0]!.fixPrs, [7020]);
  assert(
    report.evidenceGaps.includes(
      "no agent invocation or follow-on recorded for org/repo#5020; repair/CI/agent cost unmeasured",
    ),
  );
});

Deno.test("a fix with one invocation has non-null spend and no cost gap (Issue #5695)", async () => {
  const invocation = buildLifecycleEvent({
    kind: "invocation",
    assignmentId: assignmentId(5021),
    host: "host-1",
    repo: "org/repo",
    runId: "run-1",
    issueNumber: 5021,
    role: "manager",
    provider: "claude",
    attempt: 1,
    result: "success",
    usage: "known",
    pricing: "known",
    estimatedApiEquivalentUsd: 2,
    recordedAt: "2026-10-02T00:00:01.000Z",
  });
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5021, record({ contractKey: "gate-only" }))],
    events: [...assignedAndMerged(5021, 7021), invocation],
    guidance: null,
  });
  assert(report.incidents[0]!.cost.spend !== null);
  assertEquals(report.incidents[0]!.cost.spend!.estimatedApiEquivalentUsd, 2);
  assertEquals(report.incidents[0]!.fixPrs, [7021]);
  assertEquals(
    report.evidenceGaps.some((gap) =>
      gap.includes("repair/CI/agent cost unmeasured")
    ),
    false,
  );
});

Deno.test("a long private mention is scrubbed without losing the trailing text (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret"] }),
    summaries: [
      summary(
        5030,
        record({
          contract: "acme/secret#" + "9".repeat(50_000) + "x",
          prevention: "Also check ACME/SECRET in the claim test",
        }),
      ),
    ],
    events: [],
    guidance: null,
  });
  const row = report.incidents[0]!;
  assert(!row.contract.includes("99"), row.contract);
  assert(row.contract.includes("private:"));
  assert(row.contract.endsWith("x"));
  assertEquals(row.prevention.toLowerCase().includes("acme/secret"), false);
});

Deno.test("a private mention followed by digits and a letter drops the digits (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret"] }),
    summaries: [
      summary(5031, record({ contract: "see acme/secret#4521z next" })),
    ],
    events: [],
    guidance: null,
  });
  const contract = report.incidents[0]!.contract;
  assert(/^see private:[0-9a-f]{12}z next$/.test(contract), contract);
});

Deno.test("two private fixes on one contract are a repeated fix with no issue numbers (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret-tool"] }),
    summaries: [
      summary(
        90417,
        record({
          repo: "Acme/Secret-Tool",
          contractKey: "vault-rotation",
          introducedBy: "Acme/Secret-Tool#90415",
        }),
      ),
      summary(
        90418,
        record({
          repo: "Acme/Secret-Tool",
          contractKey: "vault-rotation",
          introducedBy: "Acme/Secret-Tool#90415",
        }),
      ),
    ],
    events: [],
    guidance: null,
  });
  assertEquals(report.repeatedFixes.length, 1);
  const [repeated] = report.repeatedFixes;
  assert(repeated!.repo.startsWith("private:"));
  assert(repeated!.contractKey.startsWith("private:"));
  assertEquals(repeated!.fixIssues, null);
  const serialised = JSON.stringify(report).toLowerCase();
  assertEquals(serialised.includes("secret-tool"), false);
  assertEquals(serialised.includes("90417"), false);
  assertEquals(serialised.includes("90418"), false);
});

Deno.test("a private regression with unknown attribution withholds the attribution gap (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret-tool"] }),
    summaries: [
      summary(
        90420,
        record({
          repo: "Acme/Secret-Tool",
          contractKey: "vault-rotation",
          introducedBy: null,
          attributionGap: "a secret attribution reason",
        }),
      ),
    ],
    events: [],
    guidance: null,
  });
  assert(
    report.evidenceGaps.some((gap) =>
      gap.startsWith("introducing change unknown for private:") &&
      gap.endsWith(": [private repository]")
    ),
    JSON.stringify(report.evidenceGaps),
  );
  assertEquals(
    JSON.stringify(report).includes("a secret attribution reason"),
    false,
  );
});

Deno.test("an invalid record in a private repository's summary names no path (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["acme/secret-tool"] }),
    summaries: [summary(5008, {
      kind: "invalid",
      reason: "the ## Escaped Regression JSON is not valid JSON",
    })],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.invalidRecords, 1);
  assert(
    report.evidenceGaps.includes(
      "invalid escaped regression record in an unattributed summary: the ## Escaped Regression JSON is not valid JSON",
    ),
  );
  const serialised = JSON.stringify(report);
  assertEquals(serialised.includes("pr-summary-5008"), false);
  assertEquals(serialised.includes("5008"), false);
});

Deno.test("a record confirmed after the window is counted as out of window (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5009, record({ confirmedAt: "2026-11-01T00:00:00Z" }))],
    events: [],
    guidance: null,
  });
  assertEquals(report.counts.outOfWindow, 1);
  assertEquals(report.counts.escapedRegressions, 0);
  assertEquals(report.incidents, []);
});

Deno.test("an incomplete ledger history adds the lower-bound gap (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ historyComplete: false }),
    summaries: [],
    events: [],
    guidance: null,
  });
  assertEquals(report.historyComplete, false);
  assert(
    report.evidenceGaps.includes(
      "Ledger history/host coverage is incomplete; cost is a lower bound.",
    ),
  );
});

Deno.test("the regression learning CLI reads summaries and ledgers and refuses incomplete evidence (Issue #5695)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const summaries = `${root}/summaries`;
    await Deno.mkdir(summaries);
    const block = (value: unknown) =>
      [
        "# Fix PR summary",
        "",
        "## Escaped Regression",
        "",
        "```json",
        JSON.stringify(value, null, 2),
        "```",
        "",
      ].join("\n");
    await Deno.writeTextFile(`${summaries}/pr-summary-5001.md`, block(BASE));
    await Deno.writeTextFile(
      `${summaries}/notes.md`,
      "## Escaped Regression\n\nnot a summary name, so not read\n",
    );
    const ledger = `${root}/lifecycle_ledger_host-1.jsonl`;
    for (const event of fixEvents(5001, 7001)) {
      await appendLifecycleEvent(ledger, event);
    }
    const snapshot = `${root}/evidence.json`;
    await Deno.writeTextFile(snapshot, JSON.stringify(evidence()));

    const result = JSON.parse(
      await regressionLearningReportCli([
        "--evidence",
        snapshot,
        "--summaries",
        summaries,
        ledger,
      ]),
    );
    assertEquals(result.counts.escapedRegressions, 1);
    assertEquals(result.counts.invalidRecords, 0);
    assertEquals(result.incidents[0].fixIssue, 5001);
    assertEquals(result.incidents[0].cost.spend.estimatedApiEquivalentUsd, 6);
    assertEquals(result.cost.followOns, { ci_fix: 1 });

    const bare = JSON.parse(
      await regressionLearningReportCli([
        "--evidence",
        snapshot,
        "--summaries",
        summaries,
      ]),
    );
    assertEquals(bare.incidents[0].cost.spend, null);
    assertEquals(bare.cost.spend.estimatedApiEquivalentUsd, null);
    assert(
      bare.evidenceGaps.includes(
        "no agent invocation or follow-on recorded for org/repo#5001; repair/CI/agent cost unmeasured",
      ),
    );

    assert(
      (await regressionLearningReportCli(["--help"])).startsWith("Usage:"),
    );
    await assertRejects(
      () => regressionLearningReportCli(["--evidence", snapshot, ledger]),
      Error,
      "--summaries",
    );
    const { staleIssues: _omitted, ...withoutStale } = evidence();
    await Deno.writeTextFile(snapshot, JSON.stringify(withoutStale));
    await assertRejects(
      () =>
        regressionLearningReportCli([
          "--evidence",
          snapshot,
          "--summaries",
          summaries,
        ]),
      Error,
      "Evidence field staleIssues is required",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the regression learning CLI refuses an unknown option and an unparseable stale date (Issue #5695)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const summaries = `${root}/summaries`;
    await Deno.mkdir(summaries);
    const snapshot = `${root}/evidence.json`;
    await Deno.writeTextFile(snapshot, JSON.stringify(evidence()));
    await assertRejects(
      () =>
        regressionLearningReportCli([
          "--evidence",
          snapshot,
          "--summaries",
          summaries,
          "--bogus",
        ]),
      Error,
      "Unknown option --bogus",
    );
    await Deno.writeTextFile(
      snapshot,
      JSON.stringify(evidence({
        staleIssues: [
          { repo: "org/repo", issueNumber: 6001, closedAt: "not a date" },
        ],
      })),
    );
    await assertRejects(
      () =>
        regressionLearningReportCli([
          "--evidence",
          snapshot,
          "--summaries",
          summaries,
        ]),
      Error,
      "Evidence field staleIssues[0].closedAt must be a date that can be parsed",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the regression learning CLI refuses an option given with no value, naming it (Issue #5695)", async () => {
  await assertRejects(
    () =>
      regressionLearningReportCli([
        "--summaries",
        "/nonexistent-summaries",
        "--evidence",
      ]),
    Error,
    "--evidence needs a value; use --help for usage",
  );
  await assertRejects(
    () =>
      regressionLearningReportCli([
        "--evidence",
        "/nonexistent-evidence.json",
        "--summaries",
      ]),
    Error,
    "--summaries needs a value; use --help for usage",
  );
});

/** Two fix issues share the `state-trust` pattern, so it is a systemic pattern. */
function systemicSummaries(): Array<
  { path: string; fixIssue: number; parse: EscapedRegressionParse }
> {
  return [
    summary(5001, record()),
    summary(5002, record({ contractKey: "retry-budget" })),
  ];
}

Deno.test("a systemic pattern is matched to its tracked guidance and counts review hits per distinct PR in the window (Issue #5695)", async () => {
  const guidance: LedgerRecord[] = [
    {
      kind: "track",
      issue: 4000,
      pattern: "state-trust",
      at: "2026-09-01T00:00:00Z",
    },
    {
      kind: "track",
      issue: 4001,
      pattern: "label-drift",
      at: "2026-09-01T00:00:00Z",
    },
    {
      kind: "hit",
      pattern: "state-trust",
      pr: "acme/web#5",
      at: "2026-10-05T00:00:00Z",
    },
    {
      kind: "hit",
      pattern: "state-trust",
      pr: "acme/web#5",
      at: "2026-10-06T00:00:00Z",
    },
    {
      kind: "hit",
      pattern: "state-trust",
      pr: "acme/api#9",
      at: "2026-10-08T00:00:00Z",
    },
    {
      kind: "hit",
      pattern: "state-trust",
      pr: "acme/api#10",
      at: "2026-11-08T00:00:00Z",
    },
    {
      kind: "hit",
      pattern: "label-drift",
      pr: "acme/api#11",
      at: "2026-10-09T00:00:00Z",
    },
  ];
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: systemicSummaries(),
    events: [],
    guidance,
  });
  assertEquals(report.systemicPatterns.map((row) => row.pattern), [
    "state-trust",
  ]);
  assertEquals(report.systemicPatterns[0]!.guidance, {
    issues: [4000],
    retiredIssues: [],
    reviewHits: 2,
  });
});

Deno.test("an issue re-tracked to another pattern no longer counts for the old one (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: systemicSummaries(),
    events: [],
    guidance: [
      {
        kind: "track",
        issue: 4000,
        pattern: "state-trust",
        at: "2026-09-01T00:00:00Z",
      },
      {
        kind: "track",
        issue: 4000,
        pattern: "label-drift",
        at: "2026-09-10T00:00:00Z",
      },
    ],
  });
  assertEquals(report.systemicPatterns[0]!.guidance, {
    issues: [],
    retiredIssues: [],
    reviewHits: 0,
  });
  assertEquals(
    report.evidenceGaps.filter((gap) =>
      gap.startsWith("systemic pattern state-trust")
    ),
    [
      "systemic pattern state-trust has no tracked guidance issue; route it through review-fleet-prs step 3",
    ],
  );
});

Deno.test("retired guidance is listed as retired (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: systemicSummaries(),
    events: [],
    guidance: [
      {
        kind: "track",
        issue: 4000,
        pattern: "state-trust",
        at: "2026-09-01T00:00:00Z",
      },
      { kind: "retire", issue: 4000, by: 4100, at: "2026-10-15T00:00:00Z" },
    ],
  });
  assertEquals(report.systemicPatterns[0]!.guidance, {
    issues: [4000],
    retiredIssues: [4000],
    reviewHits: 0,
  });
});

Deno.test("an unsupplied guidance ledger records a gap and a supplied empty ledger records the unmatched pattern (Issue #5695)", async () => {
  const notSupplied =
    "review-learning guidance ledger was not supplied; systemic patterns are not matched to guidance issues";
  const unmatched =
    "systemic pattern state-trust has no tracked guidance issue; route it through review-fleet-prs step 3";
  const unsupplied = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: systemicSummaries(),
    events: [],
    guidance: null,
  });
  assertEquals(unsupplied.systemicPatterns[0]!.guidance, null);
  assert(unsupplied.evidenceGaps.includes(notSupplied));
  assertEquals(unsupplied.evidenceGaps.includes(unmatched), false);

  const supplied = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: systemicSummaries(),
    events: [],
    guidance: [],
  });
  assertEquals(supplied.systemicPatterns[0]!.guidance, {
    issues: [],
    retiredIssues: [],
    reviewHits: 0,
  });
  assertEquals(supplied.evidenceGaps.includes(notSupplied), false);
  assert(supplied.evidenceGaps.includes(unmatched));
});

Deno.test("no systemic pattern and no guidance ledger records no guidance gap (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence(),
    summaries: [summary(5001, record())],
    events: [],
    guidance: null,
  });
  assertEquals(report.systemicPatterns, []);
  assertEquals(
    report.evidenceGaps.some((gap) =>
      gap.includes("review-learning guidance ledger")
    ),
    false,
  );
});

Deno.test("a private repository's review hit is counted and never printed (Issue #5695)", async () => {
  const report = await buildRegressionLearningReport({
    evidence: evidence({ privateRepos: ["example-org/private-service"] }),
    summaries: [
      summary(90001, record({ repo: "example-org/private-service" })),
      summary(
        90002,
        record({
          repo: "example-org/private-service",
          contractKey: "retry-budget",
        }),
      ),
    ],
    events: [],
    guidance: [
      {
        kind: "track",
        issue: 4000,
        pattern: "state-trust",
        at: "2026-09-01T00:00:00Z",
      },
      {
        kind: "hit",
        pattern: "state-trust",
        pr: "example-org/private-service#77",
        at: "2026-10-05T00:00:00Z",
      },
    ],
  });
  assertEquals(report.systemicPatterns[0]!.guidance, {
    issues: [4000],
    retiredIssues: [],
    reviewHits: 1,
  });
  const serialised = JSON.stringify(report);
  assertEquals(serialised.includes("private-service"), false);
  assertEquals(serialised.includes("#77"), false);
});

/** A fix-PR summary file body carrying one escaped-regression block. */
function summaryBlock(value: unknown): string {
  return [
    "# Fix PR summary",
    "",
    "## Escaped Regression",
    "",
    "```json",
    JSON.stringify(value, null, 2),
    "```",
    "",
  ].join("\n");
}

Deno.test("the regression learning CLI joins a --guidance file to the systemic pattern (Issue #5695)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const summaries = `${root}/summaries`;
    await Deno.mkdir(summaries);
    await Deno.writeTextFile(
      `${summaries}/pr-summary-5001.md`,
      summaryBlock(BASE),
    );
    await Deno.writeTextFile(
      `${summaries}/pr-summary-5002.md`,
      summaryBlock({ ...BASE, contractKey: "retry-budget" }),
    );
    const snapshot = `${root}/evidence.json`;
    await Deno.writeTextFile(snapshot, JSON.stringify(evidence()));
    const guidance = `${root}/guidance.jsonl`;
    await Deno.writeTextFile(
      guidance,
      `${
        JSON.stringify({
          kind: "track",
          issue: 4000,
          pattern: "state-trust",
          at: "2026-09-01T00:00:00Z",
        })
      }\n`,
    );

    const joined = JSON.parse(
      await regressionLearningReportCli([
        "--evidence",
        snapshot,
        "--summaries",
        summaries,
        "--guidance",
        guidance,
      ]),
    );
    assertEquals(joined.systemicPatterns[0].guidance, {
      issues: [4000],
      retiredIssues: [],
      reviewHits: 0,
    });

    const bare = JSON.parse(
      await regressionLearningReportCli([
        "--evidence",
        snapshot,
        "--summaries",
        summaries,
      ]),
    );
    assertEquals(bare.systemicPatterns[0].guidance, null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a malformed --guidance line is refused naming the file and the line (Issue #5695)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const summaries = `${root}/summaries`;
    await Deno.mkdir(summaries);
    const snapshot = `${root}/evidence.json`;
    await Deno.writeTextFile(snapshot, JSON.stringify(evidence()));
    const guidance = `${root}/guidance.jsonl`;
    await Deno.writeTextFile(
      guidance,
      `${
        JSON.stringify({
          kind: "track",
          issue: 4000,
          pattern: "state-trust",
          at: "2026-09-01T00:00:00Z",
        })
      }\nnot json\n`,
    );
    const args = [
      "--evidence",
      snapshot,
      "--summaries",
      summaries,
      "--guidance",
      guidance,
    ];
    await assertRejects(
      () => regressionLearningReportCli(args),
      Error,
      guidance,
    );
    await assertRejects(
      () => regressionLearningReportCli(args),
      Error,
      "line 2",
    );
    await assertRejects(
      () => regressionLearningReportCli(args),
      Error,
      "not valid JSON",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a missing --guidance file is refused, not read as an empty ledger (Issue #5695)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const summaries = `${root}/summaries`;
    await Deno.mkdir(summaries);
    const snapshot = `${root}/evidence.json`;
    await Deno.writeTextFile(snapshot, JSON.stringify(evidence()));
    await assertRejects(
      () =>
        regressionLearningReportCli([
          "--evidence",
          snapshot,
          "--summaries",
          summaries,
          "--guidance",
          `${root}/missing-guidance.jsonl`,
        ]),
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the regression learning CLI refuses --guidance with no value, naming it (Issue #5695)", async () => {
  await assertRejects(
    () =>
      regressionLearningReportCli([
        "--evidence",
        "/nonexistent-evidence.json",
        "--summaries",
        "/nonexistent-summaries",
        "--guidance",
      ]),
    Error,
    "--guidance needs a value; use --help for usage",
  );
});
