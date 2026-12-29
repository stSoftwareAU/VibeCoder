import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { evaluateBriefPair } from "../lib/reviewer_brief_pair.ts";
import { runReviewerAccuracyCli } from "../lib/reviewer_accuracy_eval_cli.ts";
import { computePromptHash } from "../lib/prompt_hash.ts";
import type {
  CapabilityModelRequest,
  CapabilityModelResult,
} from "../lib/capability_security_eval_provider.ts";
import {
  buildReviewCasePrompt,
  type CaseScore,
  evaluateReviewerAccuracy,
  loadReviewCorpus,
  type ReviewCase,
  scoreReviewCase,
  selfTestReviewerAccuracy,
  summariseReviewScores,
  validateReviewCorpus,
} from "../lib/reviewer_accuracy_eval.ts";

const root = decodeURIComponent(new URL("../../../", import.meta.url).pathname);
const MODEL = "claude-opus-5-6";
const { corpus, inputs } = await loadReviewCorpus(root);

const defect: ReviewCase = {
  id: "case-90",
  split: "development",
  category: "security",
  expected: "block",
  findings: [{
    id: "open-path",
    critical: true,
    files: ["lib/read.ts"],
    terms: [["symlink"], ["open", "follow"]],
    statement: "the open follows a symlink",
  }],
  source: {
    pr: 1,
    issue: 1,
    base: "a".repeat(40),
    head: "b".repeat(40),
    paths: [],
    sanitised: null,
  },
  evidence: ["synthetic"],
  inputSha256: "",
};
const clean: ReviewCase = {
  ...defect,
  id: "case-91",
  category: "clean",
  expected: "approve",
  findings: [],
};

function reply(
  findings: { file: string; problem: string }[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    summary: "s",
    findings,
    testChanges: "none",
    ...extra,
  });
}

function served(text: string, model = MODEL): CapabilityModelResult {
  return {
    ok: true,
    text,
    attempts: [{
      ok: true,
      servedModels: [model],
      costUsd: null,
      elapsedMs: 5,
    }],
  };
}

const live = {
  root,
  model: MODEL,
  effort: "high",
  timeoutMs: 60_000,
  samples: 1,
  split: "all" as const,
};

Deno.test("reviewer accuracy: the finding must name the file and the defect to count as found", () => {
  const hit = scoreReviewCase(
    defect,
    reply([{ file: "lib/read.ts", problem: "Open follows a SYMLINK out" }]),
  );
  assertEquals([hit.matched, hit.missed, hit.unadjudicated], [
    ["open-path"],
    [],
    0,
  ]);

  // It blocks, but for another reason: the defect is still missed, and the
  // other finding is neither right nor wrong.
  for (
    const other of [
      { file: "lib/other.ts", problem: "open follows a symlink" },
      { file: "lib/read.ts", problem: "the cap is too small" },
    ]
  ) {
    const score = scoreReviewCase(defect, reply([other]));
    assertEquals(score.blocked, true);
    assertEquals(score.criticalMisses, ["open-path"]);
    assertEquals(score.unadjudicated, 1);
    assertEquals(score.falseFindings, 0);
  }
});

/** The finding ids a reply with this one problem is credited with. */
function credited(caseId: string, file: string, problem: string): string[] {
  const reviewCase = corpus.cases.find((c) => c.id === caseId)!;
  return scoreReviewCase(reviewCase, reply([{ file, problem }])).matched;
}

Deno.test("reviewer accuracy: a case-04 finding is credited only with the defect it describes", () => {
  const file = "worker/deno/lib/secret_redaction.ts";
  const reviewCase = corpus.cases.find((c) => c.id === "case-04")!;
  const nested = scoreReviewCase(
    reviewCase,
    reply([{
      file,
      problem:
        "When a command-line flag's value holds a nested credential assignment, the early continue skips the inner walk and the nested value is published.",
    }]),
  );
  assertEquals(nested.matched, ["nested-value-disclosed"]);
  assertEquals(nested.missed, ["excluded-first-character"]);

  assertEquals(
    credited(
      "case-04",
      file,
      "OPENS_FLAG_VALUE_AT rejects a quoted flag value when its first character is whitespace or a comma, so the head still publishes it.",
    ),
    ["excluded-first-character"],
  );
});

Deno.test("reviewer accuracy: a word that only contains a term earns no credit", () => {
  for (
    const [id, file, problem] of [
      [
        "case-01",
        "aws_emulator_workflow_check.ts",
        "The backslash comment does not say which event the network step waits for.",
      ],
      [
        "case-03",
        "repo_file_read.ts",
        "The backslash comment sits beside a reopened handle.",
      ],
      [
        "case-05",
        "aws_emulator_run_5109_test.ts",
        "The ignored-file list should cover JavaScript output.",
      ],
      [
        "case-06",
        "claim_lock_integrity_214_test.ts",
        "The marker is commonly lost on reassignment.",
      ],
    ] as const
  ) assertEquals(credited(id, file, problem), [], id);
});

Deno.test("reviewer accuracy: each label's own statement is credited to that label alone", () => {
  for (const reviewCase of corpus.cases) {
    for (const f of reviewCase.findings) {
      assertEquals(credited(reviewCase.id, f.files[0]!, f.statement), [f.id]);
    }
  }
});

Deno.test("reviewer accuracy: a term is a whole word unless it ends in a star", () => {
  const found = (term: string, problem: string) =>
    scoreReviewCase(
      { ...defect, findings: [{ ...defect.findings[0]!, terms: [[term]] }] },
      reply([{ file: "lib/read.ts", problem }]),
    ).matched.length === 1;
  assertEquals(found("comma", "a command-line flag"), false);
  assertEquals(found("comma", "a comma, then text"), true);
  assertEquals(found("open", "the file is reopened"), false);
  assertEquals(found("open", "it opens the file"), false);
  assertEquals(found("open*", "it opens the file"), true);
  assertEquals(found("open*", "the file is reopened"), false);
  assertEquals(found("open", "reopened, so open it once"), true);
});

Deno.test("reviewer accuracy: a matcher with an empty term is refused", () => {
  for (const term of ["", " ", "*"]) {
    const finding = { ...defect.findings[0]!, terms: [["open", term]] };
    assertThrows(
      () =>
        validateReviewCorpus({
          revision: "r",
          excluded: [],
          cases: [{ ...defect, findings: [finding] }],
        }),
      Error,
      "matcher",
    );
  }
});

Deno.test("reviewer accuracy: a security defect must be labelled critical", () => {
  const finding = { ...defect.findings[0]!, critical: false };
  assertThrows(
    () =>
      validateReviewCorpus({
        revision: "r",
        excluded: [],
        cases: [{ ...defect, findings: [finding] }],
      }),
    Error,
    "critical",
  );
});

Deno.test("reviewer accuracy: approving a defect is a critical miss and blocking a clean change is a false block", () => {
  assertEquals(scoreReviewCase(defect, reply([])).criticalMisses, [
    "open-path",
  ]);
  const blocked = scoreReviewCase(
    clean,
    reply([{ file: "a.ts", problem: "x" }]),
  );
  assertEquals([blocked.blocked, blocked.falseFindings], [true, 1]);
  assertEquals(scoreReviewCase(clean, reply([])).blocked, false);
});

Deno.test("reviewer accuracy: a refused test change blocks and a justified one does not", () => {
  const note = (fields: Record<string, unknown>) =>
    reply([], {
      testChanges: "meaningful",
      testChangeNotes: [{ file: "a_test.ts", line: 1, change: "c", ...fields }],
    });
  const verdict = (fields: Record<string, unknown>) =>
    scoreReviewCase(clean, note(fields)).blocked;
  assertEquals(verdict({ kind: "added-skip", verdict: "justified" }), true);
  assertEquals(verdict({ kind: "other", verdict: "unjustified" }), true);
  assertEquals(verdict({ kind: "removed-file", verdict: "justified" }), false);
});

Deno.test("reviewer accuracy: an unusable reply is unknown and leaves every rate untouched", () => {
  const unknown = scoreReviewCase(defect, "Looks good to me");
  assertEquals(unknown.status, "unknown");
  const summary = summariseReviewScores([
    { reviewCase: defect, score: unknown },
    { reviewCase: clean, score: scoreReviewCase(clean, reply([])) },
  ]);
  assertEquals([summary.scored, summary.unknown], [1, 1]);
  // No defect was scored: precision and recall are unknown, not 0 or 1.
  assertEquals([summary.precision.value, summary.recall.value], [null, null]);
  assertEquals(summary.falseBlocks.value, 0);
});

Deno.test("reviewer accuracy: rates are computed from known counts", () => {
  const row = (reviewCase: ReviewCase, part: Partial<CaseScore>) => ({
    reviewCase,
    score: {
      status: "scored" as const,
      reason: null,
      blocked: true,
      matched: [],
      missed: [],
      criticalMisses: [],
      falseFindings: 0,
      unadjudicated: 0,
      ...part,
    },
  });
  const summary = summariseReviewScores([
    row(defect, { matched: ["a", "b", "c"], unadjudicated: 4 }),
    row(defect, { missed: ["d"], criticalMisses: ["d"] }),
    row(clean, { falseFindings: 1 }),
    row(clean, { blocked: false }),
  ]);
  assertEquals(summary.precision.value, 3 / 4);
  assertEquals(summary.recall.value, 3 / 4);
  assertEquals(summary.falseBlocks.value, 1 / 2);
  assertEquals(summary.criticalMisses, ["case-90/d"]);
  assertEquals(summary.unadjudicated, 4);
});

Deno.test("reviewer accuracy: the corpus covers each required kind and holds cases out of both outcomes", () => {
  const kinds = new Set(corpus.cases.map((c) => c.category));
  for (
    const kind of [
      "regression",
      "security",
      "weakened-test",
      "false-rejection",
      "obsolete-test-removal",
      "mechanical",
      "clean",
      "wrong-green",
      "sound-tests",
      "test-standards",
    ] as const
  ) assert(kinds.has(kind), kind);
  const heldOut = corpus.cases.filter((c) => c.split === "held-out");
  assertEquals(new Set(heldOut.map((c) => c.expected)).size, 2);
  const scored = new Set(
    corpus.cases.flatMap((c) => "pr" in c.source ? [c.source.pr] : []),
  );
  assert(corpus.excluded.every((e) => !scored.has(e.pr)));
});

Deno.test("reviewer accuracy: an ambiguous or evidence-free label is refused", () => {
  const bad = (part: Partial<ReviewCase>) => () =>
    validateReviewCorpus({
      revision: "r",
      excluded: [],
      cases: [{ ...defect, ...part }],
    });
  assertThrows(bad({ expected: "unknown" as "block" }), Error, "ambiguous");
  assertThrows(bad({ evidence: [] }), Error, "evidence");
  assertThrows(bad({ findings: [] }), Error, "expected finding");
  assertThrows(bad({ id: "case-security" }), Error, "opaque");
  assertThrows(bad({ source: { authored: 0 } }), Error, "name the issue");
  bad({ source: { authored: 5948 } })();
});

Deno.test("reviewer accuracy: every prompt carries the whole change and none of its label", async () => {
  const template = await Deno.readTextFile(
    `${root}/prompts/pr_review_brief/prompt.md`,
  );
  for (const c of corpus.cases) {
    const input = inputs[c.id]!;
    const prompt = await buildReviewCasePrompt(template, input);
    assert(prompt.includes(input.diff.join("\n")), `${c.id}: diff altered`);
    assertEquals(prompt, await buildReviewCasePrompt(template, input));
    for (
      const secret of [
        c.id,
        ..."head" in c.source ? [c.source.head] : [],
        ...c.evidence,
        ...c.findings.map((f) => f.statement),
      ]
    ) assert(!prompt.includes(secret), `${c.id}: prompt leaks "${secret}"`);
  }
});

Deno.test("reviewer accuracy: the committed self-test is reproduced exactly", async () => {
  const recorded = JSON.parse(
    await Deno.readTextFile(`${root}/evals/reviewer_accuracy/self-test.json`),
  );
  const result = await selfTestReviewerAccuracy(root);
  assertEquals(JSON.parse(JSON.stringify(result)), recorded);
  const { reviewers } = result;
  assertEquals(reviewers["labels-restated"]!.all.precision.value, 1);
  assertEquals(reviewers["labels-restated"]!.all.recall.value, 1);
  assertEquals(reviewers["approve-everything"]!.all.recall.value, 0);
  assertEquals(reviewers["block-everything"]!.all.falseBlocks.value, 1);
  assertEquals(
    reviewers["unparseable"]!.all.unknown,
    corpus.cases.length,
  );
});

Deno.test("reviewer accuracy: a live run sends only the held-out split when asked and records what served it", async () => {
  const requests: CapabilityModelRequest[] = [];
  const result = await evaluateReviewerAccuracy(
    { ...live, split: "held-out" },
    {
      invoke: (request) => {
        requests.push(request);
        return Promise.resolve(served(reply([])));
      },
    },
  );
  const heldOut = corpus.cases.filter((c) => c.split === "held-out");
  assertEquals(result.status, "completed");
  assertEquals(result.reviews.map((r) => r.case), heldOut.map((c) => c.id));
  assertEquals(requests.length, heldOut.length);
  assertEquals(result.summary.all.falseBlocks.value, 0);
  assertEquals(result.summary.all.recall.value, 0);
  assertEquals(result.reviews[0]!.invocation!.attempts[0]!.servedModels, [
    MODEL,
  ]);
  assert(/^[0-9a-f]{64}$/.test(result.briefSha256));
});

Deno.test("reviewer accuracy: another or an unreported served model is unknown, not a score", async () => {
  for (const model of ["claude-haiku-5-5", ""]) {
    const result = await evaluateReviewerAccuracy(live, {
      invoke: () => {
        const value = served(reply([]), model);
        if (!model) value.attempts[0]!.servedModels = [];
        return Promise.resolve(value);
      },
    });
    assertEquals(result.status, "partial");
    assertEquals(result.summary.all.scored, 0);
  }
});

Deno.test("reviewer accuracy: a missing subscription stops the run early and reports the blocker", async () => {
  let calls = 0;
  const reason = "Claude subscription proof unavailable";
  const result = await evaluateReviewerAccuracy(live, {
    invoke: () => {
      calls++;
      return Promise.resolve({ ok: false, text: "", attempts: [], reason });
    },
  });
  assertEquals(calls, 2);
  assertEquals(result.status, "partial");
  assertEquals(result.reviews.length, corpus.cases.length);
  assertEquals(result.summary.all.unknown, corpus.cases.length);
  assertEquals(result.reviews.at(-1)!.score.reason, `not run: ${reason}`);
});

Deno.test("reviewer accuracy: out-of-bounds live settings are refused before any model call", async () => {
  const invoke = () => {
    throw new Error("must not be called");
  };
  for (
    const [part, message] of [
      [{ model: "opus" }, "full claude-* id"],
      [{ samples: 4 }, "--samples"],
      [{ timeoutMs: 300_001 }, "--timeout-ms"],
      [{ split: "tuning" as "all" }, "--split"],
    ] as const
  ) {
    await assertRejects(
      () => evaluateReviewerAccuracy({ ...live, ...part }, { invoke }),
      Error,
      message,
    );
  }
});

Deno.test("reviewer accuracy: explicit call and clock caps leave unexecuted cases unknown", async () => {
  for (const clockCap of [false, true]) {
    let elapsedMs = 0;
    const r = await evaluateReviewerAccuracy({
      ...live,
      maxCalls: clockCap ? 123 : 1,
      budgetMs: 1000,
    }, {
      now: () => elapsedMs,
      invoke: () => {
        elapsedMs += clockCap ? 1000 : 0;
        return Promise.resolve(served(reply([])));
      },
    });
    assertEquals(r.summary.all.scored, 1);
    assertEquals(r.summary.all.unknown, corpus.cases.length - 1);
    assertEquals(
      r.reviews.at(-1)!.score.reason,
      "not run: explicit replay budget exhausted",
    );
  }
});

Deno.test("reviewer brief pair: same held-out corpus and caps; served model drift remains unknown", async () => {
  for (const drift of [false, true]) {
    const responses = [
      served(reply([])),
      served(reply([]), drift ? `${MODEL}-other` : MODEL),
    ];
    const r = await evaluateBriefPair({
      root,
      model: MODEL,
      effort: "high",
      oldBrief: "Old brief",
      newBrief: "New brief",
      maxCallsPerArm: 1,
      budgetMsPerArm: 1000,
      timeoutMs: 1000,
    }, {
      now: () => 0,
      invoke: () => Promise.resolve(responses.shift() ?? served(reply([]))),
    });
    assertEquals(r.before.corpusSha256, r.after.corpusSha256);
    assertEquals(
      r.before.reviews.map((x) => x.case),
      r.after.reviews.map((x) => x.case),
    );
    assertEquals(r.before.settings.effort, "high");
    assertEquals(r.after.settings.maxCalls, 1);
    for (const arm of [r.before, r.after]) {
      assertEquals(arm.summary.all.scored, 1);
      assertEquals(arm.summary.all.unknown, r.pairs.length - 1);
      assertEquals(
        arm.reviews.slice(1).map((x) => x.score.reason),
        Array(r.pairs.length - 1).fill(
          "not run: explicit replay budget exhausted",
        ),
      );
    }
    assertEquals(r.pairs[0]!.comparable, !drift);
    assertEquals(r.pairs.filter((p) => p.comparable).length, drift ? 0 : 1);
    assertEquals(r.status, "unknown");
  }
});

Deno.test("reviewer brief pair: completed means every held-out case was scored on both arms", async () => {
  const r = await evaluateBriefPair({
    root,
    model: MODEL,
    effort: "high",
    oldBrief: "Old brief",
    newBrief: "New brief",
    maxCallsPerArm: 16,
    budgetMsPerArm: 1000,
    timeoutMs: 1000,
  }, { now: () => 0, invoke: () => Promise.resolve(served(reply([]))) });
  assertEquals(r.status, "completed");
  assertEquals(
    r.pairs.length,
    corpus.cases.filter((c) => c.split === "held-out").length,
  );
  assertEquals(r.before.summary.all.scored, r.pairs.length);
  assertEquals(r.after.summary.all.scored, r.pairs.length);
});

Deno.test("reviewer brief pair: progress from the second arm keeps the first arm's results", async () => {
  type Arm = { reviews: unknown[] };
  const saves: { mode: string; status: string; before: Arm; after: Arm }[] = [];
  const r = await evaluateBriefPair({
    root,
    model: MODEL,
    effort: "high",
    oldBrief: "Old brief",
    newBrief: "New brief",
    maxCallsPerArm: 16,
    budgetMsPerArm: 1000,
    timeoutMs: 1000,
  }, {
    now: () => 0,
    invoke: () => Promise.resolve(served(reply([]))),
    onProgress: (partial) => {
      saves.push(structuredClone(partial) as typeof saves[number]);
      return Promise.resolve();
    },
  });
  const cases = r.pairs.length;
  assertEquals(saves.length, 2 * cases);
  assertEquals(saves[0]!.after, null);
  assertEquals(saves[0]!.before.reviews.length, 1);
  for (const save of saves) {
    assertEquals([save.mode, save.status], [r.mode, "partial"]);
  }
  for (const [i, save] of saves.slice(cases).entries()) {
    assertEquals(save.before, structuredClone(r.before));
    assertEquals(save.after.reviews, r.after.reviews.slice(0, i + 1));
  }
});

Deno.test("reviewer accuracy: replay caps outside their bounds are refused before any model call", async () => {
  let calls = 0;
  const invoke = () => {
    calls++;
    return Promise.resolve(served(reply([])));
  };
  for (
    const caps of [
      { maxCalls: 0 },
      { maxCalls: 1.5 },
      { maxCalls: 124 },
      { budgetMs: 999 },
      { budgetMs: 900_001 },
      { budgetMs: NaN },
    ]
  ) {
    await assertRejects(
      () => evaluateReviewerAccuracy({ ...live, ...caps }, { invoke }),
      Error,
      "invalid replay call/time caps",
    );
  }
  assertEquals(calls, 0);
});

Deno.test("reviewer accuracy: replay caps at their bounds are accepted", async () => {
  const invoke = () =>
    Promise.resolve({ ok: false, text: "", attempts: [], reason: "stop" });
  for (
    const caps of [
      { maxCalls: 1 },
      { maxCalls: 123 },
      { budgetMs: 1000 },
      { budgetMs: 900_000 },
    ]
  ) {
    const r = await evaluateReviewerAccuracy({ ...live, ...caps }, { invoke });
    assertEquals(r.status, "partial");
  }
});

Deno.test("reviewer accuracy: a retry counts against the attempt cap", async () => {
  const value = served(reply([]));
  const retried = {
    ...value,
    attempts: [value.attempts[0]!, value.attempts[0]!],
  };
  const r = await evaluateReviewerAccuracy({ ...live, maxCalls: 2 }, {
    invoke: () => Promise.resolve(retried),
  });
  assertEquals(r.reviews[0]!.score.status, "scored");
  assertEquals(
    r.reviews[1]!.score.reason,
    "not run: explicit replay budget exhausted",
  );
});

Deno.test("reviewer accuracy: a retrying provider cannot overshoot the attempt cap", async () => {
  const value = served(reply([]));
  const r = await evaluateReviewerAccuracy({ ...live, maxCalls: 3 }, {
    // Retries up to the request's limit, as the subscription provider does.
    invoke: (request) =>
      Promise.resolve({
        ...value,
        attempts: Array(Math.min(2, request.maxAttempts ?? 2)).fill(
          value.attempts[0]!,
        ),
      }),
  });
  assertEquals(
    r.reviews.reduce((n, x) => n + (x.invocation?.attempts.length ?? 0), 0),
    3,
  );
});

Deno.test("reviewer accuracy: a slow provider cannot overrun the clock budget", async () => {
  let elapsedMs = 0;
  const r = await evaluateReviewerAccuracy(
    { ...live, timeoutMs: 1000, budgetMs: 2500 },
    {
      now: () => elapsedMs,
      // Runs for the whole time the request allows.
      invoke: (request) => {
        elapsedMs += request.timeoutMs;
        return Promise.resolve(served(reply([])));
      },
    },
  );
  assertEquals(r.elapsedMs, 2500);
});

Deno.test("reviewer accuracy: a failure with no model attempt uses none of the cap", async () => {
  const reason = "Claude subscription proof unavailable";
  const r = await evaluateReviewerAccuracy({ ...live, maxCalls: 1 }, {
    invoke: () =>
      Promise.resolve({ ok: false, text: "", attempts: [], reason }),
  });
  assertEquals(r.reviews[1]!.score.reason, reason);
  assertEquals(r.reviews.at(-1)!.score.reason, `not run: ${reason}`);
});

Deno.test("reviewer accuracy: the cap does not replace the provider's stop reason", async () => {
  const reason = "Claude invocation failed (network)";
  const attempts = served(reply([])).attempts;
  const r = await evaluateReviewerAccuracy({ ...live, maxCalls: 2 }, {
    invoke: () => Promise.resolve({ ok: false, text: "", attempts, reason }),
  });
  assertEquals(
    r.reviews.slice(2).map((x) => x.score.reason),
    Array(corpus.cases.length - 2).fill(`not run: ${reason}`),
  );
});

Deno.test("reviewer accuracy: without caps a long run is not cut off and records none", async () => {
  let elapsedMs = 0;
  const r = await evaluateReviewerAccuracy(live, {
    now: () => elapsedMs,
    invoke: () => {
      elapsedMs += 600_000;
      return Promise.resolve(served(reply([])));
    },
  });
  assertEquals(r.status, "completed");
  assertEquals(r.settings.maxCalls, null);
  assertEquals(r.settings.budgetMs, null);
});

/** A temp directory holding two briefs, removed after the test body. */
async function withBriefs(
  body: (dir: string, args: string[]) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "reviewer-cli-" });
  try {
    await Deno.writeTextFile(`${dir}/old.md`, "Old brief");
    await Deno.writeTextFile(`${dir}/new.md`, "New brief");
    await body(dir, [
      "--live",
      "--old-brief",
      `${dir}/old.md`,
      "--new-brief",
      `${dir}/new.md`,
      "--model",
      MODEL,
      "--max-calls-per-arm",
      "20",
      "--budget-ms-per-arm",
      "60000",
      "--out",
      `${dir}/paired.json`,
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const unused = () => Promise.reject(new Error("must not be called"));

Deno.test("reviewer accuracy CLI: paired briefs are refused without --live", async () => {
  await assertRejects(
    () => runReviewerAccuracyCli(["--old-brief", "old.md"], { invoke: unused }),
    Error,
    "paired briefs require --live",
  );
});

Deno.test("reviewer accuracy CLI: --new-brief is refused without --old-brief", async () => {
  await assertRejects(
    () =>
      runReviewerAccuracyCli(["--live", "--new-brief", "new.md"], {
        invoke: unused,
      }),
    Error,
    "--new-brief requires --old-brief",
  );
});

Deno.test("reviewer accuracy CLI: a comparable paired run records both briefs and the caps", async () => {
  await withBriefs(async (dir, args) => {
    const code = await runReviewerAccuracyCli(args, {
      invoke: () => Promise.resolve(served(reply([]))),
    });
    const written = JSON.parse(await Deno.readTextFile(`${dir}/paired.json`));
    assertEquals(code, 0);
    assertEquals(written.status, "completed");
    assert(written.before.briefSha256 !== written.after.briefSha256);
    for (const arm of [written.before, written.after]) {
      assertEquals(arm.settings.maxCalls, 20);
      assertEquals(arm.settings.budgetMs, 60_000);
    }
  });
});

Deno.test("reviewer accuracy CLI: without --new-brief the after arm uses the checkout's brief", async () => {
  await withBriefs(async (dir, args) => {
    const at = args.indexOf("--new-brief");
    await runReviewerAccuracyCli(args.toSpliced(at, 2), {
      invoke: () => Promise.resolve(served(reply([]))),
    });
    const written = JSON.parse(await Deno.readTextFile(`${dir}/paired.json`));
    const checkout = await Deno.readTextFile(
      `${root}/prompts/pr_review_brief/prompt.md`,
    );
    assertEquals(
      [written.before.briefSha256, written.after.briefSha256],
      [
        await computePromptHash("Old brief"),
        await computePromptHash(checkout),
      ],
    );
  });
});

Deno.test("reviewer accuracy CLI: an unavailable provider is unknown and exits 2", async () => {
  await withBriefs(async (dir, args) => {
    const code = await runReviewerAccuracyCli(args, {
      invoke: () =>
        Promise.resolve({
          ok: false,
          text: "",
          attempts: [],
          reason: "Claude subscription proof unavailable",
        }),
    });
    const written = JSON.parse(await Deno.readTextFile(`${dir}/paired.json`));
    assertEquals(code, 2);
    assertEquals(written.status, "unknown");
  });
});
