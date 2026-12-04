/**
 * Tests for self-healing recovery decisions (Issue #5726).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  branchCriteriaFromSummary,
  buildNarrowScopePromptNote,
  buildSelfHealPlanningReason,
  clarityRatesTooComplex,
  classifyAttemptText,
  decideSelfHealFromThread,
  decideSelfHealRecovery,
  loadSelfHealDecision,
  readAttemptsFromComments,
  remainingCriteriaFromSummary,
  type SelfHealDecision,
  type SelfHealInput,
} from "../lib/self_heal_recovery.ts";
import {
  describeAttemptOutcome,
  formatAttemptBlock,
  type ReleaseAttempt,
  renderHeartbeatBody,
} from "../lib/heartbeat_storage.ts";
import type { RunOutcome } from "../lib/run_outcome.ts";
import {
  buildPlanningHandoffMarker,
  MAX_PLANNING_REASON_LENGTH,
} from "../lib/planning_handoff.ts";

const FP1 = "0123456789ab";
const FP2 = "ba9876543210";
const timeout = (fp?: string): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: "no PR (`timeout`, phase `execute`)" + (fp ? ` work=${fp}` : ""),
});
const att = (text: string): ReleaseAttempt => ({ epoch: 0, host: "h", text });

const base: SelfHealInput = {
  attempts: [],
  analysisOnly: false,
  longJobLabels: [],
  planningHandoffAvailable: true,
  oversizedByClarity: false,
  branchCriteria: null,
};
const decide = (over: Partial<SelfHealInput>) =>
  decideSelfHealRecovery({ ...base, ...over });

Deno.test("classify: kinds, categories and fingerprints", () => {
  assertEquals(classifyAttemptText("no PR (`timeout`, phase `execute`)"), {
    kind: "timeout",
    category: "timeout",
  });
  assertEquals(
    classifyAttemptText(
      `no PR (\`scheduled-release\`, phase \`execute\`) work=${FP1}`,
    ),
    { kind: "released", category: "scheduled-release", fingerprint: FP1 },
  );
  assertEquals(
    classifyAttemptText("no PR (`rate-limit`, phase `execute`)").kind,
    "external",
  );
  assertEquals(
    classifyAttemptText("raised #12, blocked (`quality-failure`)").kind,
    "delivered",
  );
  assertEquals(classifyAttemptText("superseded by #9").kind, "delivered");
  assertEquals(classifyAttemptText("PR pending on `b`").kind, "delivered");
  assertEquals(
    classifyAttemptText("no PR expected (phase `setup`)").kind,
    "other",
  );
  assertEquals(classifyAttemptText("released").kind, "other");
  assertEquals(
    classifyAttemptText("no PR (`task-not-understood`)").kind,
    "other",
  );
});

Deno.test("productive timeout with WIP resumes", () => {
  const d = decide({ attempts: [timeout(FP1), timeout(FP2)] });
  assertEquals(d.action, "resume");
  assertEquals(d.noProgressRepeats, 0);
});

Deno.test("repeated no-progress timeout decomposes, or narrows without a hand-off", () => {
  const attempts = [timeout(FP1), timeout(FP1)];
  const d = decide({ attempts });
  assertEquals(d.action, "decompose");
  assertEquals(d.noProgressRepeats, 1);
  assertEquals(d.latestFingerprint, FP1);
  assertStringIncludes(
    d.evidence.join(" "),
    `2 consecutive timeouts left the work unchanged (work=${FP1})`,
  );
  assertEquals(
    decide({ attempts, planningHandoffAvailable: false }).action,
    "narrow-scope",
  );
});

Deno.test("a single timeout on a long-job issue resumes with the full runway", () => {
  assertEquals(
    decide({ attempts: [timeout()], longJobLabels: ["long-job"] }).action,
    "resume",
  );
  assert(decide({ longJobLabels: ["long-job"] }).action !== "decompose");
});

Deno.test("long-job label plus two fingerprint-less timeouts decomposes", () => {
  const d = decide({
    attempts: [timeout(), timeout()],
    longJobLabels: ["long-job"],
  });
  assertEquals(d.action, "decompose");
  assertStringIncludes(d.evidence.join(" "), "without demonstrated progress");
  assertEquals(
    decide({
      attempts: [timeout(), timeout()],
      longJobLabels: ["long-job"],
      planningHandoffAvailable: false,
    }).action,
    "narrow-scope",
  );
});

Deno.test("old-shape timeouts on a long-job issue count as no demonstrated progress (Issue #5726)", () => {
  // A tally written before fingerprints existed cannot carry the token, so
  // absence is read as no demonstrated progress under the size label.
  for (
    const attempts of [
      [timeout(), timeout()],
      [timeout(), timeout(FP1)],
      [timeout(FP1), timeout()],
    ]
  ) {
    assertEquals(
      decide({ attempts, longJobLabels: ["long-job"] }).action,
      "decompose",
    );
    // Without the size label the same tally never decomposes.
    assert(decide({ attempts }).action !== "decompose");
  }
});

Deno.test("productive timeouts resume even on a long-job-labelled issue", () => {
  const d = decide({
    attempts: [timeout(FP1), timeout(FP2)],
    longJobLabels: ["long-job"],
  });
  assertEquals(d.action, "resume");
});

Deno.test("analysis-only issue is never decomposed", () => {
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP1)], analysisOnly: true })
      .action,
    "proceed",
  );
});

Deno.test("external stall defers and is skipped between timeouts", () => {
  const rate = att("no PR (`rate-limit`, phase `execute`)");
  assertEquals(
    decide({ attempts: [timeout(FP1), rate] }).action,
    "defer-external",
  );
  assertEquals(
    decide({ attempts: [timeout(FP1), rate, timeout(FP1)] }).action,
    "decompose",
  );
});

Deno.test("an external stall that changed the work shows progress, so the earlier split no longer applies (Issue #5726)", () => {
  const killedB = att("no PR (`killed`, phase `execute`) work=" + FP2);
  const hostDiskA = att("no PR (`host-disk`, phase `execute`) work=" + FP1);
  const changed = decide({ attempts: [timeout(FP1), timeout(FP1), killedB] });
  assertEquals(changed.action, "defer-external");
  assertEquals(changed.latestFingerprint, FP2);
  assertEquals(changed.noProgressRepeats, 0);
  assertStringIncludes(changed.evidence.join(" "), "changed the work");
  const single = decide({ attempts: [timeout(FP1), killedB] });
  assertEquals(single.action, "defer-external");
  assertEquals(single.latestFingerprint, FP2);
  const unknown = decide({ attempts: [timeout(), timeout(), hostDiskA] });
  assertEquals(unknown.action, "narrow-scope");
  assertEquals(unknown.progressUnknown, true);
  assertEquals(unknown.latestFingerprint, FP1);
  // Control: the stall repeats the timeouts' fingerprint, so the split stands.
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP1), hostDiskA] }).action,
    "decompose",
  );
});

Deno.test("an external stall after unproductive timeouts keeps their recovery instead of re-sending the prompt (Issue #5726)", () => {
  const hostDisk = att("no PR (`host-disk`, phase `execute`) work=" + FP1);
  const hostDiskNoFp = att("no PR (`host-disk`, phase `execute`)");
  const rate = att("no PR (`rate-limit`, phase `execute`)");
  const same = decide({ attempts: [timeout(FP1), timeout(FP1), hostDisk] });
  assertEquals(same.action, "decompose");
  assertEquals(same.noProgressRepeats, 1);
  const text = same.evidence.join(" ");
  assertStringIncludes(text, "`host-disk`");
  assertStringIncludes(text, "did not cause");
  const unknown = decide({
    attempts: [timeout(), timeout(), hostDiskNoFp],
  });
  assertEquals(unknown.action, "narrow-scope");
  assertEquals(unknown.progressUnknown, true);
  assertEquals(
    decide({
      attempts: [timeout(FP1), timeout(FP1), rate, setupTimeout],
    }).action,
    "decompose",
  );
  // A single timeout then a stall defers but keeps the timeout's fingerprint.
  const single = decide({ attempts: [timeout(FP1), hostDisk] });
  assertEquals(single.action, "defer-external");
  assertEquals(single.latestFingerprint, FP1);
  assertEquals(single.noProgressRepeats, 0);
  assertEquals(
    decide({
      attempts: [
        timeout(FP1),
        timeout(FP1),
        att("no PR (`scheduled-release`, phase `execute`)"),
        hostDisk,
      ],
    }).action,
    "decompose",
  );
  // Controls: productive, a single timeout, and a delivered reset stay deferred.
  for (
    const attempts of [
      [timeout(FP1), timeout(FP2), hostDisk],
      [timeout(FP1), hostDisk],
      [timeout(FP1), timeout(FP1), att("raised #12"), hostDisk],
    ]
  ) {
    assertEquals(decide({ attempts }).action, "defer-external");
  }
});

Deno.test("old-shape attempts without a fingerprint never decompose", () => {
  assertEquals(
    decide({ attempts: [timeout(), timeout()] }).action,
    "narrow-scope",
  );
  assertEquals(decide({ attempts: [timeout()] }).action, "resume");
  assertEquals(
    decide({ attempts: [timeout(), timeout(FP1)] }).action,
    "narrow-scope",
  );
});

Deno.test("a delivered attempt resets the streak, an other attempt ends the run", () => {
  assertEquals(
    decide({
      attempts: [timeout(FP1), timeout(FP1), att("raised #12"), timeout(FP1)],
    }).action,
    "resume",
  );
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP1), att("released")] }).action,
    "proceed",
  );
});

const issueJson = (
  labels: string[],
  comments: Array<{ body: string; login: string }>,
) =>
  JSON.stringify({
    labels: labels.map((name) => ({ name })),
    comments: comments.map((c) => ({
      body: c.body,
      author: { login: c.login },
    })),
  });
const tallyBody = (attempts: ReleaseAttempt[]) =>
  `released\n${formatAttemptBlock({ total: attempts.length, attempts })}`;
const load = (json: string) =>
  loadSelfHealDecision({
    repo: "o/r",
    issueNumber: 7,
    ghCommandFn: () => Promise.resolve(json),
    fleetAuthors: ["Vibe-Bot"],
    analysisOnly: false,
    issueTitle: "T",
    issueBody: "plain body",
    branchCriteria: null,
  });

Deno.test("restart idempotence: a prior planning hand-off narrows instead of decomposing again", async () => {
  const tally = {
    body: tallyBody([timeout(FP1), timeout(FP1)]),
    login: "vibe-bot",
  };
  const fresh = await load(issueJson(["work-on"], [tally]));
  assertEquals(fresh.decision.action, "decompose");
  assertEquals(
    (await load(issueJson(["work-on"], [tally]))).decision,
    fresh.decision,
  );

  const handed = await load(issueJson(["work-on"], [
    tally,
    { body: buildPlanningHandoffMarker(), login: "someone-else" },
  ]));
  assertEquals(handed.decision.action, "narrow-scope");
  assertEquals(
    (await load(issueJson([], [tally]))).decision.action,
    "narrow-scope",
  );
});

Deno.test("a non-fleet author's forged tally is ignored", async () => {
  const forged = {
    body: tallyBody([timeout(FP1), timeout(FP1)]),
    login: "mallory",
  };
  const r = await load(issueJson(["work-on"], [forged]));
  assertEquals(r.decision.action, "proceed");
  assertEquals(r.lookupError, undefined);
});

Deno.test("long-job label on the issue is matched case-insensitively", async () => {
  const tally = {
    body: tallyBody([timeout(), att("no PR (`timeout`, phase `execute`)")]),
    login: "vibe-bot",
  };
  const r = await loadSelfHealDecision({
    repo: "o/r",
    issueNumber: 7,
    ghCommandFn: () => Promise.resolve(issueJson(["work-on", "Big"], [tally])),
    fleetAuthors: ["vibe-bot"],
    analysisOnly: false,
    issueTitle: "T",
    issueBody: "plain body",
    branchCriteria: null,
    longJobLabels: ["big"],
  });
  assertEquals(r.decision.action, "decompose");
});

Deno.test("lookup failures proceed and report the error", async () => {
  const r = await loadSelfHealDecision({
    repo: "o/r",
    issueNumber: 7,
    ghCommandFn: () => Promise.reject(new Error("gh exploded")),
    fleetAuthors: [],
    analysisOnly: false,
    issueTitle: "T",
    issueBody: "plain body",
    branchCriteria: null,
  });
  assertEquals(r.decision.action, "proceed");
  assertStringIncludes(r.lookupError ?? "", "gh exploded");
  assertStringIncludes((await load("not json")).lookupError ?? "", "JSON");
});

Deno.test("a reply missing a guaranteed key is malformed, not empty", async () => {
  const noLabels = await load(JSON.stringify({ comments: [] }));
  assertEquals(noLabels.decision.action, "proceed");
  assertStringIncludes(noLabels.lookupError ?? "", "labels");
  const noComments = await load(JSON.stringify({ labels: [] }));
  assertEquals(noComments.decision.action, "proceed");
  assertStringIncludes(noComments.lookupError ?? "", "comments");
  const nul = await load("null");
  assertEquals(nul.decision.action, "proceed");
  assert(nul.lookupError);
});

Deno.test("completion retains all criteria in the plan reason and prompt note", () => {
  const d = decide({ attempts: [timeout(FP1), timeout(FP1)] });
  const reason = buildSelfHealPlanningReason(d, "issue-7-fix", 0);
  assertStringIncludes(reason, "every original acceptance criterion");
  assertStringIncludes(reason, "issue-7-fix");
  assert(reason.length <= MAX_PLANNING_REASON_LENGTH);
  assert(
    buildSelfHealPlanningReason(d, "x".repeat(900), 0).length <=
      MAX_PLANNING_REASON_LENGTH,
  );
  const note = buildNarrowScopePromptNote(d, 7, { source: "", criteria: [] });
  assert(note.startsWith("\n\n## Recovery — "));
  assertStringIncludes(note, "Part of #7");
  assertStringIncludes(note, "every original acceptance criterion");
});

Deno.test("readAttemptsFromComments takes the last tally and falls back to single releases", () => {
  const first = tallyBody([timeout(FP1), timeout(FP1)]);
  const last = tallyBody([timeout(FP1), timeout(FP1), att("raised #3")]);
  assertEquals(readAttemptsFromComments([first, "chatter", last]).length, 3);
  const single =
    "⚠️ **Vibe Coder released this claim with no PR** — host `h1`, finished 10:05 UTC.\n";
  assertEquals(readAttemptsFromComments([single, "chatter", single]).length, 2);
  assertEquals(readAttemptsFromComments([]), []);
});

Deno.test("readAttemptsFromComments reads the fullest tally, not the newest (Issue #5726)", () => {
  // Real thread shape: the canonical comment holds the fuller tally and a
  // later fleet comment a shorter, stale one.
  const canonical = tallyBody([
    timeout(FP1),
    att("raised #3"),
    timeout(FP1),
  ]);
  const stale = tallyBody([timeout(FP2), timeout(FP2)]);
  const attempts = readAttemptsFromComments([canonical, "chatter", stale]);
  assertEquals(attempts.length, 3);
  // The canonical attempts drive the decision: the delivered PR resets the
  // streak, so one timeout resumes. The stale tally alone would decompose.
  assertEquals(decide({ attempts }).action, "resume");
  assertEquals(
    decide({ attempts: readAttemptsFromComments([stale]) }).action,
    "decompose",
  );
  // The reverse: a shorter stale tally never masks the canonical repeat.
  const repeat = tallyBody([timeout(FP1), timeout(FP1), timeout(FP1)]);
  const shorter = tallyBody([timeout(FP1), att("raised #3")]);
  assertEquals(
    decide({ attempts: readAttemptsFromComments([repeat, shorter]) }).action,
    "decompose",
  );
});

Deno.test("a tally the worker writes for two unchanged resumed timeouts decomposes (Issue #5726)", () => {
  const outcome: RunOutcome = {
    kind: "no_pr",
    category: "timeout",
    phase: "execute",
    elapsedSeconds: 3500,
    message: "Claude timed out",
    workFingerprint: FP1,
  };
  const text = describeAttemptOutcome(outcome);
  const attempts = readAttemptsFromComments([
    tallyBody([att(text), att(text)]),
  ]);
  assertEquals(attempts.map((a) => classifyAttemptText(a.text).fingerprint), [
    FP1,
    FP1,
  ]);
  assertEquals(decide({ attempts }).action, "decompose");
});

const released = (fp?: string): ReleaseAttempt =>
  att(
    "no PR (`scheduled-release`, phase `execute`)" + (fp ? ` work=${fp}` : ""),
  );
const killed = (fp?: string): ReleaseAttempt =>
  att("no PR (`killed`, phase `execute`)" + (fp ? ` work=${fp}` : ""));

Deno.test("a fleet-stopped run is never counted as a no-progress timeout (Issue #5726)", () => {
  // One real timeout, then the fleet stopped the resumed run: one timeout.
  assertEquals(
    decide({ attempts: [timeout(FP1), released(FP1)] }).action,
    "resume",
  );
  // Only fleet stops: no timeout at all.
  assertEquals(
    decide({ attempts: [released(FP1), released(FP1)] }).action,
    "proceed",
  );
  assertEquals(
    decide({ attempts: [killed(FP1), released(FP1), released(FP1)] }).action,
    "proceed",
  );
  // Long-job label: fleet stops never make up the two timeouts.
  assertEquals(
    decide({
      attempts: [timeout(), released(), released()],
      longJobLabels: ["long-job"],
    }).action,
    "resume",
  );
  // A fleet stop between two real unchanged timeouts neither counts nor breaks the run.
  assertEquals(
    decide({ attempts: [timeout(FP1), released(FP1), timeout(FP1)] }).action,
    "decompose",
  );
});

Deno.test("productive external stalls followed by fleet releases keep their progress (Issue #5726)", () => {
  for (
    const tail of [
      [released(FP2)],
      [released()],
      [released(FP2), released()],
    ]
  ) {
    const attempts = [timeout(FP1), timeout(FP1), killed(FP2), ...tail];
    const decision = decideSelfHealFromThread({
      comments: [{
        body: tallyBody(attempts),
        author: { login: "vibe-bot" },
      }],
      fleetAuthors: ["Vibe-Bot"],
      labels: ["work-on"],
      analysisOnly: false,
      issueTitle: "T",
      issueBody: "plain body",
      branchCriteria: null,
    });
    assertEquals(decision.action, "resume");
    assertEquals(decision.latestFingerprint, FP2);
    assertEquals(decision.noProgressRepeats, 0);
  }
  const unchanged = decide({
    attempts: [timeout(FP1), timeout(FP1), killed(FP1), released()],
  });
  assertEquals(unchanged.action, "decompose");
  assertEquals(unchanged.latestFingerprint, FP1);
  const releasedProgress = decide({
    attempts: [timeout(FP1), timeout(FP1), released(FP2), released()],
  });
  assertEquals(releasedProgress.action, "resume");
  assertEquals(releasedProgress.latestFingerprint, FP2);
});

Deno.test("decideSelfHealFromThread: decompose with the anchor, narrow-scope without", () => {
  const comments = [{
    body: tallyBody([timeout(FP1), timeout(FP1)]),
    author: { login: "vibe-bot" },
  }];
  const thread = {
    comments,
    fleetAuthors: ["Vibe-Bot"],
    analysisOnly: false,
    issueTitle: "T",
    issueBody: "plain body",
    branchCriteria: null,
  };
  assertEquals(
    decideSelfHealFromThread({ ...thread, labels: ["work-on"] }).action,
    "decompose",
  );
  assertEquals(
    decideSelfHealFromThread({ ...thread, labels: [] }).action,
    "narrow-scope",
  );
});

Deno.test("narrow-scope escalates after three unchanged timeouts with no hand-off (Issue #5726)", () => {
  const attempts = [timeout(FP1), timeout(FP1), timeout(FP1)];
  const d = decide({ attempts, planningHandoffAvailable: false });
  assertEquals(d.action, "narrow-scope");
  assertEquals(d.noProgressRepeats, 2);
  const note = buildNarrowScopePromptNote(d, 7, { source: "", criteria: [] });
  assertStringIncludes(note, "### Earlier narrowed runs changed nothing");
  assertStringIncludes(note, `work=${FP1}`);
  assertStringIncludes(note, "3 consecutive timeouts");
  assertStringIncludes(note, "Part of #7");
});

Deno.test("each further unchanged timeout gets a different narrowed recovery, ending in delivering what is committed (Issue #5726)", () => {
  const noteAfter = (n: number) => {
    const d = decide({
      attempts: Array.from({ length: n }, () => timeout(FP1)),
      planningHandoffAvailable: false,
    });
    assertEquals(d.action, "narrow-scope");
    assertEquals(d.noProgressRepeats, n - 1);
    return buildNarrowScopePromptNote(d, 7, { source: "", criteria: [] });
  };
  const [three, four, five, six, seven] = [3, 4, 5, 6, 7].map(noteAfter);
  const rung = (note: string) =>
    note.split("### Earlier narrowed runs changed nothing")[1]!
      .replace(/\d+ consecutive timeouts/, "");
  // Three unchanged timeouts: a strictly smaller slice.
  assertStringIncludes(three!, "strictly smaller slice");
  // Four: a different method, not the same prompt again.
  assertStringIncludes(four!, "change the method, not only the size");
  assertStringIncludes(four!, "write its failing test");
  // Five: a design choice is made and recorded; only an authority decision
  // goes to the owner, with concrete alternatives.
  assertStringIncludes(five!, "### Essential Design Decisions");
  assertStringIncludes(five!, "needs authority you do not have");
  assertStringIncludes(five!, "at least two concrete alternatives");
  assertStringIncludes(five!, "Part of #7");
  assert(!five!.includes("#N"));
  // Six: the owner-decision run changed nothing, so stop implementing and
  // deliver what is committed.
  assertStringIncludes(six!, "stop implementing");
  assertStringIncludes(six!, "Make no further code or test change");
  assertStringIncludes(six!, "Part of #7");
  assert(!six!.includes("#N"));
  assert(!six!.includes("needs authority you do not have"));
  const rungs = new Set([three, four, five, six].map((n) => rung(n!)));
  assertEquals(rungs.size, 4);
  // The deliver-what-is-committed rung is terminal: later runs repeat it.
  assertEquals(rung(seven!), rung(six!));
});

Deno.test("narrow-scope does not escalate after two unchanged timeouts (Issue #5726)", () => {
  const attempts = [timeout(FP1), timeout(FP1)];
  const d = decide({ attempts, planningHandoffAvailable: false });
  assertEquals(d.action, "narrow-scope");
  assertEquals(d.noProgressRepeats, 1);
  const note = buildNarrowScopePromptNote(d, 7, { source: "", criteria: [] });
  assert(!note.includes("### Earlier narrowed runs changed nothing"));
  assertStringIncludes(note, "Part of #7");
});

Deno.test("escalation names the missing fingerprint instead of a work code span (Issue #5726)", () => {
  // Three fingerprint-less timeouts never count as unchanged repeats, but their
  // progress is unknown, so the scope narrows (never decomposes).
  const d = decide({
    attempts: [timeout(), timeout(), timeout()],
    planningHandoffAvailable: false,
  });
  assertEquals(d.action, "narrow-scope");
  assertEquals(d.noProgressRepeats, 2);
  // A hand-built decision with repeats but no fingerprint names its absence.
  const note = buildNarrowScopePromptNote(
    { action: "narrow-scope", evidence: ["x"], noProgressRepeats: 2 },
    7,
    { source: "", criteria: [] },
  );
  assertStringIncludes(note, "### Earlier narrowed runs changed nothing");
  assertStringIncludes(note, "recorded no work fingerprint");
  assert(!note.includes("work="));
});

Deno.test("a worker quality-gate failure is a slow or failing check, not a no-progress timeout (Issue #5726)", () => {
  const outcome: RunOutcome = {
    kind: "no_pr",
    category: "quality_check",
    phase: "quality_gate",
    elapsedSeconds: 900,
    message: "gate failed",
    workFingerprint: FP1,
  };
  const gateText = describeAttemptOutcome(outcome);
  const gate = att(gateText);
  // The producer's text is an other stop, never a timeout.
  const classified = classifyAttemptText(gateText);
  assertEquals(classified.kind, "other");
  assertEquals(classified.category, "quality-failure");
  // A newest gate stop after one timeout is not a repeat: nothing decomposes.
  assertEquals(
    decide({ attempts: [timeout(FP1), gate], planningHandoffAvailable: true })
      .action,
    "proceed",
  );
  // The gate stop breaks the run of consecutive timeouts.
  const broken = decide({ attempts: [timeout(FP1), gate, timeout(FP1)] });
  assertEquals(broken.action, "resume");
  assertEquals(broken.noProgressRepeats, 0);
  // Control: two unchanged timeouts in a row still decompose.
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP1)] }).action,
    "decompose",
  );
});

const SUMMARY_5726 = `# Summary

## Acceptance Criteria

- met: The parser handles empty input (evidence: tests/parse_test.ts)
- partial: The report lists every host (evidence: report.ts; reason: only two hosts)
- missing: The dashboard shows the tally (reason: out of scope this run)
- unrequested: Added a logo (reason: scope creep)

## Other
`;

Deno.test("remainingCriteriaFromSummary returns only partial and missing texts in order (Issue #5726)", () => {
  assertEquals(remainingCriteriaFromSummary(SUMMARY_5726), [
    "partial: The report lists every host (evidence: report.ts; reason: only two hosts)",
    "missing: The dashboard shows the tally (reason: out of scope this run)",
  ]);
});

Deno.test("remainingCriteriaFromSummary returns [] without a closure block (Issue #5726)", () => {
  assertEquals(
    remainingCriteriaFromSummary("# Summary\n\nNothing here.\n"),
    [],
  );
});

const NARROW_DECISION: SelfHealDecision = {
  action: "narrow-scope",
  evidence: ["2 consecutive timeouts left the work unchanged"],
  noProgressRepeats: 1,
};

Deno.test("narrow-scope note lists remaining criteria and is unchanged without them (Issue #5726)", () => {
  const plain = buildNarrowScopePromptNote(NARROW_DECISION, 7, {
    source: "",
    criteria: [],
  });
  assert(!plain.includes("### Remaining acceptance criteria"));
  const note = buildNarrowScopePromptNote(NARROW_DECISION, 7, {
    source: "docs/pr-summary-7.md",
    criteria: [
      "partial: Report lists every host",
      "missing: Dashboard shows the tally",
    ],
  });
  assert(note.startsWith(plain));
  assertStringIncludes(note, "### Remaining acceptance criteria");
  assertStringIncludes(
    note,
    "The PR summary at `docs/pr-summary-7.md` records these criteria",
  );
  assertStringIncludes(note, "- partial: Report lists every host\n");
  assertStringIncludes(note, "- missing: Dashboard shows the tally\n");
  assert(!note.includes("met: Parser"));
});

Deno.test("narrow-scope note lists at most eight criteria and counts the rest (Issue #5726)", () => {
  const ten = Array.from({ length: 10 }, (_, i) => `missing: criterion ${i}`);
  const note = buildNarrowScopePromptNote(NARROW_DECISION, 7, {
    source: "s.md",
    criteria: ten,
  });
  assertStringIncludes(note, "- missing: criterion 7\n");
  assert(!note.includes("criterion 8"));
  assert(!note.includes("criterion 9"));
  assertStringIncludes(note, "- …and 2 more\n~~~~\n");
});

Deno.test("narrow-scope note cannot have its fence closed by an entry and cuts long entries (Issue #5726)", () => {
  const note = buildNarrowScopePromptNote(NARROW_DECISION, 7, {
    source: "s.md",
    criteria: [
      "missing: evil ~~~~ then ~~~~~~ injected",
      `missing: ${"y".repeat(400)}`,
    ],
  });
  const fences = note.split("\n").filter((l) => l.trim().startsWith("~~~~"));
  assertEquals(fences, ["~~~~text", "~~~~"]);
  assertStringIncludes(note, "- missing: evil ---- then ------ injected\n");
  assertStringIncludes(note, `- missing: ${"y".repeat(291)}…\n`);
  assert(!note.includes("y".repeat(292)));
});

Deno.test("planning reason ends with the remaining count so the cap cuts it first (Issue #5726)", () => {
  const three = buildSelfHealPlanningReason(NARROW_DECISION, "b", 3);
  assert(
    three.endsWith(
      "Create no follow-ups beyond the sub-issues. 3 acceptance criteria are still partial or missing in the PR summary.",
    ),
  );
  assertStringIncludes(
    buildSelfHealPlanningReason(NARROW_DECISION, "b", 1),
    "1 acceptance criterion is still partial or missing",
  );
  const none = buildSelfHealPlanningReason(NARROW_DECISION, "b", 0);
  assert(!none.includes("still partial or missing"));
  assert(none.endsWith("Create no follow-ups beyond the sub-issues."));
  // A long branch name pushes the count past the cap: the count is cut, the
  // atomic-change and no-follow-up instructions are not.
  const long = buildSelfHealPlanningReason(NARROW_DECISION, "x".repeat(140), 3);
  assertEquals(long.length, MAX_PLANNING_REASON_LENGTH);
  assertStringIncludes(long, "Create no follow-ups beyond the sub-issues.");
  assert(!long.includes("still partial or missing"));
});

Deno.test("remainingCriteriaFromSummary collapses a hostile whitespace run (Issue #5726)", () => {
  const summary = `## Acceptance Criteria\n\n- missing: a${
    " ".repeat(50_000)
  }x\n`;
  const out = remainingCriteriaFromSummary(summary);
  assertEquals(out.length, 1);
  assert(out[0]!.endsWith(" x"));
  assert(out[0]!.length < 100);
});

Deno.test("narrow-scope note neutralises a hostile tilde run (Issue #5726)", () => {
  const note = buildNarrowScopePromptNote(NARROW_DECISION, 7, {
    source: "s.md",
    criteria: [`missing: ${"~".repeat(50_000)}x`],
  });
  const fences = note.split("\n").filter((l) => l.trim().startsWith("~~~~"));
  assertEquals(fences, ["~~~~text", "~~~~"]);
  const listed = note.split("\n").filter((l) => l.startsWith("- missing:"));
  assertEquals(listed.length, 1);
  assert(!listed[0]!.includes("~~~"));
});

/** A timeout the producer writes, stopped in `phase` (Issue #5726). */
const timeoutOutcome = (phase: string, fp?: string): RunOutcome => ({
  kind: "no_pr",
  category: "timeout",
  phase,
  elapsedSeconds: 3600,
  message: "timed out",
  ...(fp ? { workFingerprint: fp } : {}),
});
const phaseTimeout = (phase: string, fp?: string): ReleaseAttempt =>
  att(describeAttemptOutcome(timeoutOutcome(phase, fp)));
const gateTimeout = (fp?: string) => phaseTimeout("quality_gate", fp);
const setupTimeout = phaseTimeout("setup");

Deno.test("a timeout is classified by the phase it stopped in (Issue #5726)", () => {
  assertEquals(
    classifyAttemptText(
      describeAttemptOutcome(timeoutOutcome("quality_gate", FP1)),
    ),
    {
      kind: "slow-check",
      category: "timeout",
      phase: "quality_gate",
      fingerprint: FP1,
    },
  );
  assertEquals(
    classifyAttemptText(
      describeAttemptOutcome(timeoutOutcome("quality_fix", FP1)),
    ),
    {
      kind: "slow-check",
      category: "timeout",
      phase: "quality_fix",
      fingerprint: FP1,
    },
  );
  assertEquals(
    classifyAttemptText(describeAttemptOutcome(timeoutOutcome("setup"))),
    { kind: "external", category: "timeout", phase: "setup" },
  );
  // Control: an execute-phase timeout keeps the no-progress classification.
  assertEquals(
    classifyAttemptText(describeAttemptOutcome(timeoutOutcome("execute", FP1))),
    { kind: "timeout", category: "timeout", fingerprint: FP1 },
  );
});

Deno.test("a check-phase timeout resumes unless its fingerprint repeats (Issue #5726)", () => {
  // Changed work: resume, the slow check is not a no-progress run.
  const resumed = decide({ attempts: [timeout(FP1), gateTimeout(FP2)] });
  assertEquals(resumed.action, "resume");
  assertStringIncludes(resumed.evidence.join(" "), "quality_gate");
  assertEquals(resumed.noProgressRepeats, 0);
  // Unchanged work across an execute and a check timeout is a repeat.
  const repeated = decide({ attempts: [timeout(FP1), gateTimeout(FP1)] });
  assertEquals(repeated.action, "decompose");
  assertEquals(repeated.noProgressRepeats, 1);
  const gates = [gateTimeout(FP1), gateTimeout(FP1)];
  assertEquals(decide({ attempts: gates }).action, "decompose");
  assertEquals(
    decide({ attempts: gates, planningHandoffAvailable: false }).action,
    "narrow-scope",
  );
  assertEquals(
    decide({ attempts: [gateTimeout(FP1), gateTimeout(FP1), gateTimeout(FP1)] })
      .noProgressRepeats,
    2,
  );
  // Control: two unchanged execute timeouts in a row still decompose.
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP1)] }).action,
    "decompose",
  );
  // Fingerprint-less check and execute timeouts: one execute timeout resumes.
  assertEquals(
    decide({ attempts: [gateTimeout(), timeout()] }).action,
    "resume",
  );
  assertEquals(
    decide({
      attempts: [gateTimeout(), timeout()],
      longJobLabels: ["size/xl"],
    }).action,
    "resume",
  );
  // Long-job label: a check-phase timeout is not a demonstrated no-progress run.
  assertEquals(
    decide({ attempts: [timeout(), gateTimeout()], longJobLabels: ["size/xl"] })
      .action,
    "resume",
  );
  assertEquals(
    decide({ attempts: [timeout(), timeout()], longJobLabels: ["size/xl"] })
      .action,
    "decompose",
  );
});

Deno.test("a setup-phase timeout is an external stall, skipped between timeouts (Issue #5726)", () => {
  const deferred = decide({ attempts: [timeout(FP1), setupTimeout] });
  assertEquals(deferred.action, "defer-external");
  assertStringIncludes(deferred.evidence.join(" "), "phase `setup`");
  assert(!deferred.evidence.join(" ").includes("cooldown paces"));
  assertStringIncludes(deferred.evidence.join(" "), "no cooldown");
  // Skipped like other external stalls: it neither breaks nor adds to the run.
  const between = decide({
    attempts: [timeout(FP1), setupTimeout, timeout(FP1)],
  });
  assertEquals(between.action, "decompose");
  assertEquals(between.noProgressRepeats, 1);
});

const TOO_COMPLEX_BODY = `## Acceptance Criteria\n\n${
  Array.from({ length: 12 }, (_, i) => `- [ ] Deliver part ${i + 1}`).join("\n")
}\n`;
const PLAIN_BODY = "Fix the typo in the README heading.";
const threadFor = (
  body: string,
  attempts: ReleaseAttempt[],
  labels: string[] = ["work-on"],
) => ({
  labels,
  comments: [{
    body: tallyBody(attempts),
    author: { login: "vibe-bot" },
  }],
  fleetAuthors: ["vibe-bot"],
  analysisOnly: false,
  issueTitle: "Big job",
  issueBody: body,
  branchCriteria: null,
});

Deno.test("clarity too_complex plus two fingerprint-less timeouts decomposes; a plain body narrows (Issue #5726)", () => {
  assertEquals(clarityRatesTooComplex("Big job", TOO_COMPLEX_BODY, []), true);
  assertEquals(clarityRatesTooComplex("Typo", PLAIN_BODY, []), false);
  const attempts = [timeout(), timeout()];
  const d = decideSelfHealFromThread(threadFor(TOO_COMPLEX_BODY, attempts));
  assertEquals(d.action, "decompose");
  assertStringIncludes(d.evidence.join(" "), "too_complex");
  assertEquals(
    decideSelfHealFromThread(threadFor(PLAIN_BODY, attempts)).action,
    "narrow-scope",
  );
});

Deno.test("clarity too_complex alone never splits: one timeout resumes, none proceeds (Issue #5726)", () => {
  assertEquals(
    decideSelfHealFromThread({
      ...threadFor(TOO_COMPLEX_BODY, []),
      // The first release on a thread renders no tally block.
      comments: [{
        body: renderHeartbeatBody({
          machineId: "vibe-coder-1-0f8e2a1b",
          host: "h",
          epoch: 0,
          released: true,
          outcome: timeoutOutcome("execute"),
        }, () => 1_700_000_000),
        author: { login: "vibe-bot" },
      }],
    }).action,
    "resume",
  );
  assertEquals(
    decideSelfHealFromThread(threadFor(TOO_COMPLEX_BODY, [])).action,
    "proceed",
  );
});

Deno.test("an all-met branch narrows instead of splitting repeated unchanged timeouts (Issue #5726)", () => {
  const attempts = [timeout(FP1), timeout(FP1)];
  const branchCriteria = { assessed: 3, remaining: 0 };
  for (const planningHandoffAvailable of [true, false]) {
    const d = decide({ attempts, planningHandoffAvailable, branchCriteria });
    assertEquals(d.action, "narrow-scope");
    assertEquals(d.noProgressRepeats, 1);
    assertEquals(d.latestFingerprint, FP1);
    assertStringIncludes(
      d.evidence.join(" "),
      "all 3 assessed acceptance criteria met",
    );
    assertStringIncludes(
      d.evidence.join(" "),
      "consecutive timeouts left the work unchanged",
    );
  }
  // Controls.
  for (
    const bc of [
      { assessed: 3, remaining: 1 },
      null,
      { assessed: 0, remaining: 0 },
    ]
  ) {
    assertEquals(
      decide({ attempts, branchCriteria: bc }).action,
      "decompose",
    );
  }
});

Deno.test("an all-met branch also narrows in place of the size-signal split (Issue #5726)", () => {
  const d = decide({
    attempts: [timeout(), timeout()],
    longJobLabels: ["long-job"],
    branchCriteria: { assessed: 2, remaining: 0 },
  });
  assertEquals(d.action, "narrow-scope");
  assertStringIncludes(
    d.evidence.join(" "),
    "all 2 assessed acceptance criteria met",
  );
});

Deno.test("branchCriteriaFromSummary counts assessed and remaining entries (Issue #5726)", () => {
  const summary = `# Summary

## Acceptance Criteria

- **met** \u2014 first \u2014 evidence: \`x\` \u2014 reviewer: met
- **partial** \u2014 second \u2014 evidence: \`y\` \u2014 reason: half
- **missing** \u2014 third \u2014 reason: not done
- **unrequested** \u2014 fourth \u2014 reason: extra
`;
  assertEquals(branchCriteriaFromSummary(summary), {
    assessed: 3,
    remaining: 2,
    summary,
  });
  assertEquals(branchCriteriaFromSummary("no block"), {
    assessed: 0,
    remaining: 0,
    summary: "no block",
  });
});

Deno.test("fingerprint-less repeated slow checks split instead of resuming forever (Issue #5726)", () => {
  const two = decide({ attempts: [gateTimeout(), gateTimeout()] });
  assertEquals(two.action, "decompose");
  assertStringIncludes(
    two.evidence.join(" "),
    "2 consecutive check-phase timeouts",
  );
  const narrowed = decide({
    attempts: [gateTimeout(), gateTimeout()],
    planningHandoffAvailable: false,
  });
  assertEquals(narrowed.action, "narrow-scope");
  assertEquals(
    decide({ attempts: [gateTimeout(), gateTimeout(), gateTimeout()] })
      .noProgressRepeats,
    2,
  );
  // Controls: demonstrated progress, and a single slow check, resume.
  assertEquals(
    decide({ attempts: [gateTimeout(FP1), gateTimeout(FP2)] }).action,
    "resume",
  );
  assertEquals(decide({ attempts: [gateTimeout()] }).action, "resume");
  // All-met still narrows through the split.
  const allMet = decide({
    attempts: [gateTimeout(), gateTimeout()],
    branchCriteria: { assessed: 2, remaining: 0 },
  });
  assertEquals(allMet.action, "narrow-scope");
  assertEquals(allMet.closingOnly, true);
});

Deno.test("the all-met narrow-scope decision is closing-only; other splits are not (Issue #5726)", () => {
  const attempts = [timeout(FP1), timeout(FP1)];
  const met = decide({
    attempts,
    branchCriteria: { assessed: 3, remaining: 0 },
  });
  assertEquals(met.closingOnly, true);
  const split = decide({
    attempts,
    branchCriteria: { assessed: 3, remaining: 1 },
  });
  assertEquals(split.action, "decompose");
  assert(!("closingOnly" in split));
  assert(
    !("closingOnly" in decide({ attempts, planningHandoffAvailable: false })),
  );
});

Deno.test("the closing-only note drops the slice paragraph and its escalation avoids the rungs (Issue #5726)", () => {
  const none = { source: "", criteria: [] };
  const closing: SelfHealDecision = {
    action: "narrow-scope",
    evidence: ["2 consecutive timeouts left the work unchanged"],
    noProgressRepeats: 1,
    closingOnly: true,
  };
  const note = buildNarrowScopePromptNote(closing, 7, none);
  assert(!note.includes("smallest independently testable"));
  assertStringIncludes(note, "no new feature work remains");
  assertStringIncludes(note, "write `Part of #7` instead of `Closes #7`");
  const esc = buildNarrowScopePromptNote(
    { ...closing, noProgressRepeats: 2 },
    7,
    none,
  );
  assertStringIncludes(esc, "3 consecutive timeouts");
  assertStringIncludes(esc, "the earlier closing-only run did not finish");
  assert(!esc.includes("previous slice was still too large"));
  assertStringIncludes(esc, "Earlier closing-only runs changed nothing");
  assert(!esc.includes("strictly smaller slice"));
  assert(!esc.includes("change the method"));
  assert(!esc.includes("Several different narrowed recoveries"));
  // Control: a non-closing decision keeps the slice paragraph.
  assertStringIncludes(
    buildNarrowScopePromptNote(NARROW_DECISION, 7, none),
    "smallest independently testable",
  );
});

Deno.test("the escalation note states only what the evidence shows (Issue #5726)", () => {
  const none = { source: "", criteria: [] };
  const bare = decide({
    attempts: [gateTimeout(), gateTimeout(), gateTimeout()],
    planningHandoffAvailable: false,
  });
  assertEquals(bare.action, "narrow-scope");
  const bareNote = buildNarrowScopePromptNote(bare, 7, none);
  assertStringIncludes(
    bareNote,
    "3 consecutive timeouts recorded no work fingerprint",
  );
  assert(!bareNote.includes("ended on the same work"));
  const fp = decide({
    attempts: [timeout(FP1), timeout(FP1), timeout(FP1)],
    planningHandoffAvailable: false,
  });
  assertEquals(fp.action, "narrow-scope");
  const fpNote = buildNarrowScopePromptNote(fp, 7, none);
  assertStringIncludes(fpNote, "ended on the same work");
  assertStringIncludes(fpNote, "previous slice was still too large");
});

Deno.test("the size-rule evidence counts execute-phase timeouts only (Issue #5726)", () => {
  const d = decide({
    attempts: [timeout(), timeout()],
    longJobLabels: ["long-job"],
  });
  assertStringIncludes(
    d.evidence.join(" "),
    "2 execute-phase timeouts without demonstrated progress",
  );
});

Deno.test("current issue criteria must all be validly assessed before closing-only recovery (Issue #5726)", () => {
  const body = "## Acceptance Criteria\n- Alpha\n- Beta\n- Gamma\n";
  const attempts = [timeout(FP1), timeout(FP1), timeout(FP1)];
  const entry = (criterion: string) =>
    `- **met** — ${criterion} — evidence: a.ts`;
  const summary = (...entries: string[]) =>
    "## Acceptance Criteria\n" + entries.join("\n");
  for (
    const stale of [
      summary(entry("Alpha")),
      summary(entry("Alpha"), entry("Beta"), entry("Old scope")),
      summary(entry("Alpha"), entry("Alpha"), entry("Gamma")),
      summary(entry("Alpha"), entry("Beta"), "- **met** — Gamma"),
    ]
  ) {
    const branchCriteria = branchCriteriaFromSummary(stale);
    const d = decideSelfHealFromThread({
      ...threadFor(body, attempts),
      branchCriteria,
    });
    assertEquals(d.action, "decompose");
    assertEquals(d.closingOnly, undefined);
    const narrowed = decideSelfHealFromThread({
      ...threadFor(body, attempts, []),
      branchCriteria,
    });
    assertEquals(narrowed.action, "narrow-scope");
    assertEquals(narrowed.closingOnly, undefined);
    const note = buildNarrowScopePromptNote(narrowed, 7, {
      source: "",
      criteria: [],
    });
    assertStringIncludes(note, "strictly smaller slice");
    assert(!note.includes("no new feature work remains"));
  }
  const complete = decideSelfHealFromThread({
    ...threadFor(body, attempts),
    branchCriteria: branchCriteriaFromSummary(
      summary(entry("Alpha"), entry("Beta"), entry("Gamma")),
    ),
  });
  assertEquals(complete.closingOnly, true);
});

Deno.test("two execute-phase timeouts with unknown progress narrow instead of re-running the same prompt (Issue #5726)", () => {
  const d = decide({ attempts: [timeout(), timeout()] });
  assertEquals(d.action, "narrow-scope");
  assertEquals(d.progressUnknown, true);
  assertEquals(d.noProgressRepeats, 1);
  assertStringIncludes(d.evidence.join(" "), "without demonstrated progress");
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout()] }).action,
    "narrow-scope",
  );
  assertEquals(
    decide({ attempts: [timeout(), timeout(FP1)] }).action,
    "narrow-scope",
  );
  assertEquals(decide({ attempts: [timeout()] }).action, "resume");
  assertEquals(
    decide({ attempts: [timeout(FP1), timeout(FP2)] }).action,
    "resume",
  );
  const same = decide({ attempts: [timeout(FP1), timeout(FP1)] });
  assertEquals(same.action, "decompose");
  assertEquals(same.progressUnknown, undefined);
});

Deno.test("unknown-progress timeouts climb the rungs from the last pair that showed progress (Issue #5726)", () => {
  const empty = { source: "", criteria: [] };
  const one = decide({ attempts: [timeout(FP1), timeout(FP2), timeout()] });
  assertEquals(one.action, "narrow-scope");
  assertEquals(one.noProgressRepeats, 1);
  const oneNote = buildNarrowScopePromptNote(one, 7, empty);
  assert(!oneNote.includes("### Earlier narrowed runs changed nothing"));
  assert(!oneNote.includes("### Earlier timeouts showed no progress"));
  const four = decide({
    attempts: [timeout(), timeout(), timeout(), timeout()],
  });
  assertEquals(four.noProgressRepeats, 3);
  const note = buildNarrowScopePromptNote(four, 7, empty);
  assertStringIncludes(note, "### Earlier timeouts showed no progress");
  assert(!note.includes("### Earlier narrowed runs changed nothing"));
  assert(!note.includes("previous slice was still too large"));
  assertStringIncludes(note, "this run's slice must be smaller still.");
  assertStringIncludes(
    note,
    "did not record two different work fingerprints in a row",
  );
  assertStringIncludes(note, "change the method");
  assert(!note.includes("work="));
  const mixed = decide({ attempts: [timeout(), timeout(), timeout(FP1)] });
  assertEquals(mixed.action, "narrow-scope");
  const mixedNote = buildNarrowScopePromptNote(mixed, 7, empty);
  assert(!mixedNote.includes("ended on the same work"));
  assert(!mixedNote.includes("work="));
});

Deno.test("a check-phase timeout between execute timeouts does not hide their progress (Issue #5726)", () => {
  const empty = { source: "", criteria: [] };
  const qg = att("no PR (`timeout`, phase `quality_gate`)");
  assertEquals(
    decide({ attempts: [timeout(FP1), qg, timeout(FP2)] }).action,
    "resume",
  );
  // A size signal does not outrank that progress: it resumes, not splits.
  for (
    const sized of [
      { longJobLabels: ["long-job"] },
      { oversizedByClarity: true },
    ]
  ) {
    assertEquals(
      decide({ ...sized, attempts: [timeout(FP1), qg, timeout(FP2)] }).action,
      "resume",
    );
    assertEquals(
      decide({ ...sized, attempts: [timeout(FP1), qg, timeout(FP1)] }).action,
      "decompose",
    );
  }
  const a = decide({ attempts: [timeout(FP1), timeout(FP2), qg, timeout()] });
  assertEquals(a.action, "narrow-scope");
  assertEquals(a.noProgressRepeats, 1);
  const note = buildNarrowScopePromptNote(a, 7, empty);
  assert(!note.includes("### Earlier timeouts showed no progress"));
  assert(!note.includes("### Earlier narrowed runs changed nothing"));
  const b = decide({ attempts: [timeout(), qg, timeout()] });
  assertEquals(b.action, "narrow-scope");
  assertEquals(b.progressUnknown, true);
  const c = decide({ attempts: [timeout(FP1), qg, timeout(FP1)] });
  assertEquals(c.action, "narrow-scope");
  assert(
    c.evidence.join(" ").includes(
      "did not record two different work fingerprints",
    ),
  );
});

Deno.test("an all-met branch with unknown-progress timeouts narrows to the closing deliverables (Issue #5726)", () => {
  const d = decide({
    attempts: [timeout(), timeout()],
    branchCriteria: { assessed: 2, remaining: 0 } as SelfHealInput[
      "branchCriteria"
    ],
  });
  assertEquals(d.action, "narrow-scope");
  assertEquals(d.closingOnly, true);
});

Deno.test("a slow check stays a resume and a size signal still decomposes (Issue #5726)", () => {
  assertEquals(
    decide({
      attempts: [
        timeout(),
        att("no PR (`timeout`, phase `quality_gate`)"),
      ],
    }).action,
    "resume",
  );
  assertEquals(
    decide({
      attempts: [timeout(), timeout()],
      longJobLabels: ["long-job"],
    }).action,
    "decompose",
  );
});
