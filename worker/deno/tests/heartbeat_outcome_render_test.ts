/**
 * Tests for rendering the run outcome in the claim-release comment (Issue
 * #4326, part of #4291).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  describeAttemptOutcome,
  formatDuration,
  OUTCOME_BLOCK_MAX_LENGTH,
  OUTCOME_DETAIL_MAX_LENGTH,
  OUTCOME_HOST_DISK_DETAIL_MAX_LENGTH,
  parseHeartbeatMarker,
  parseReleaseAttemptFromBody,
  releaseReasonLine,
  renderHeartbeatBody,
  renderRunOutcomeClause,
} from "../lib/heartbeat_storage.ts";
import { isHeartbeatOnlyBody } from "../lib/heartbeat_sweep.ts";
import {
  getFailureCategoryDisplay,
  getFailureDiagnosisOneliner,
} from "../lib/failure_diagnosis.ts";
import {
  type HeavyBuildDiskReading,
  inFlightParkReason,
  judgeHostDiskForBuild,
} from "../lib/heavy_build_gate.ts";
import { type RunOutcome, withRunOutcomeNotes } from "../lib/run_outcome.ts";
import {
  DIAGNOSTICS_HEADING,
  formatDetailedFailureMessage,
} from "../lib/failure_message.ts";
import { redactedTail } from "../lib/redacted_text.ts";

const NOW = 1_700_000_000; // 2023-11-14 22:13:20 UTC
const nowFn = () => NOW;
const MACHINE = "vibe-coder-27384-0f8e2a1b-1c2d-4e3f-8a9b-0c1d2e3f4a5b";
const HOST = "vibe-coder-27384";

const CASES: { name: string; outcome: RunOutcome | undefined }[] = [
  {
    name: "pr",
    outcome: {
      kind: "pr",
      prUrl: "https://github.com/stSoftwareAU/VibeCoder/pull/4277",
      prNumber: 4277,
    },
  },
  {
    name: "no_pr",
    outcome: {
      kind: "no_pr",
      category: "timeout",
      phase: "execute",
      elapsedSeconds: 58 * 60 + 12,
      message: "Claude timed out after 3492s of a 3600s budget",
    },
  },
  {
    name: "no_pr_expected",
    outcome: {
      kind: "no_pr_expected",
      phase: "handle_no_changes",
      summary: "no changes needed — question answered on the thread",
    },
  },
  { name: "absent", outcome: undefined },
  {
    // Issue #218 — the issue was resolved by another PR mid-run.
    name: "superseded",
    outcome: {
      kind: "superseded",
      phase: "execute",
      prUrl: "https://github.com/stSoftwareAU/VibeCoder/pull/215",
      prNumber: 215,
      prState: "MERGED",
      wipNote:
        "WIP preserved: committed and pushed to 'issue-185-forgeable' (Issue #47)",
    },
  },
  {
    // Issue #1951 — finished work whose PR a content-creation throttle
    // refused; the PR is parked, not lost.
    name: "pr_deferred",
    outcome: {
      kind: "pr_deferred",
      phase: "completion",
      branch: "issue-1951-secondary-limit",
      base: "milestone/completed-work-is-not-a-failure",
      reason:
        "HTTP 403: You have exceeded a secondary rate limit and have been temporarily blocked from content creation.",
    },
  },
];

function render(outcome: RunOutcome | undefined): string {
  return renderHeartbeatBody({
    machineId: MACHINE,
    host: HOST,
    epoch: 0,
    released: true,
    ...(outcome ? { outcome } : {}),
  }, nowFn);
}

Deno.test("outcome render - table: every shape keeps the marker line first, parses cleared, and is heartbeat-only for the sweep (Issue #4326)", () => {
  for (const c of CASES) {
    const body = render(c.outcome);
    assert(
      body.startsWith(
        `<!-- VIBE_CODER_HEARTBEAT:${MACHINE}:0 --> <!-- cleared: claim released by machine ${MACHINE} -->\n\n`,
      ),
      `${c.name}: marker line first: ${body}`,
    );
    const parsed = parseHeartbeatMarker(body);
    assertEquals(parsed?.cleared, true, `${c.name}: cleared`);
    assertEquals(parsed?.epoch, 0, `${c.name}: epoch 0`);
    assertEquals(
      isHeartbeatOnlyBody(body),
      true,
      `${c.name}: heartbeat-only for the sweep: ${body}`,
    );
    // Human prose added below is still detected as prose.
    assertEquals(
      isHeartbeatOnlyBody(`${body}\n\nPlease leave this open — reviewing.`),
      false,
      `${c.name}: prose is never swept`,
    );
  }
});

Deno.test("outcome render - absent outcome is byte-identical to today's release text (Issue #4326)", () => {
  assertEquals(
    render(undefined),
    `<!-- VIBE_CODER_HEARTBEAT:${MACHINE}:0 --> <!-- cleared: claim released by machine ${MACHINE} -->\n\n` +
      "✅ **Vibe Coder released this claim** — host `vibe-coder-27384`, finished 22:13 UTC.",
  );
});

Deno.test("outcome render - pr: ✅ line carries the PR number and a clickable URL (Issue #4326)", () => {
  const body = render(CASES[0]!.outcome);
  assertStringIncludes(
    body,
    "✅ **Vibe Coder released this claim** — host `vibe-coder-27384`, finished 22:13 UTC. Raised #4277 — https://github.com/stSoftwareAU/VibeCoder/pull/4277",
  );
  assert(!body.includes("⚠️"));
});

Deno.test("outcome render - no_pr: ⚠️ line, failure class from getFailureCategoryDisplay, dying phase, elapsed via formatDuration, one-liner from getFailureDiagnosisOneliner (Issue #4326)", () => {
  const outcome = CASES[1]!.outcome!;
  assert(outcome.kind === "no_pr");
  const body = render(outcome);
  assertStringIncludes(
    body,
    "⚠️ **Vibe Coder released this claim with no PR** — host `vibe-coder-27384`, finished 22:13 UTC.\n",
  );
  assertStringIncludes(
    body,
    `**Outcome:** no PR raised — \`${
      getFailureCategoryDisplay(outcome.category)
    }\`.`,
  );
  assertStringIncludes(
    body,
    `**Diagnosis:** died in phase \`execute\` after ${
      formatDuration(outcome.elapsedSeconds)
    }. ${getFailureDiagnosisOneliner(outcome.category)}`,
  );
  assertStringIncludes(body, "after 58 min.");
  assertStringIncludes(body, "**Detail:** Claude timed out after 3492s");
});

Deno.test("outcome render - no_pr_expected: ✅ line with the summary and an explicit no-PR-expected clause, never ⚠️ (Issue #4326)", () => {
  const body = render(CASES[2]!.outcome);
  assertStringIncludes(
    body,
    "✅ **Vibe Coder released this claim** — host `vibe-coder-27384`, finished 22:13 UTC. no changes needed — question answered on the thread (no PR expected for this phase.)",
  );
  assert(!body.includes("⚠️"));
  assert(!body.includes("**Outcome:**"));
});

Deno.test("outcome render - long failure messages are truncated with an ellipsis and HTML-comment delimiters are neutralised (Issue #4326)", () => {
  const long = "x".repeat(5000) + " --> <!-- VIBE_CODER_HEARTBEAT:evil:1 -->";
  const outcome: RunOutcome = {
    kind: "no_pr",
    category: "internal_error",
    phase: "quality_gate",
    elapsedSeconds: 7200,
    message: long,
  };
  const clause = renderRunOutcomeClause(outcome);
  assert(clause.length <= OUTCOME_BLOCK_MAX_LENGTH, `clause ${clause.length}`);
  assert(clause.includes("…"), "truncated with an ellipsis");
  assert(!clause.includes("-->") && !clause.includes("<!--"), clause);
  const body = render(outcome);
  assertEquals(parseHeartbeatMarker(body)?.cleared, true);
  assertEquals(parseHeartbeatMarker(body)?.machineId, MACHINE);
  assertEquals(isHeartbeatOnlyBody(body), true);
  assertStringIncludes(clause, "after 2 h.");
});

Deno.test("outcome render - the progress log still follows the outcome, as today (Issue #4326)", () => {
  const body = renderHeartbeatBody({
    machineId: MACHINE,
    host: HOST,
    epoch: 0,
    released: true,
    outcome: CASES[0]!.outcome,
    milestones: [{ epoch: NOW - 600, text: "phase execute started" }],
  }, nowFn);
  assert(body.indexOf("Raised #4277") < body.indexOf("**Progress**"));
  assertEquals(isHeartbeatOnlyBody(body), true);
});

Deno.test("outcome render - formatDuration phrases (Issue #4326)", () => {
  assertEquals(formatDuration(5), "under 1 min");
  assertEquals(formatDuration(59), "under 1 min");
  assertEquals(formatDuration(60), "1 min");
  assertEquals(formatDuration(3599), "59 min");
  assertEquals(formatDuration(3600), "1 h");
  assertEquals(formatDuration(90000), "1 d");
  assertEquals(formatDuration(-3), "under 1 min");
});

Deno.test("outcome render - superseded: ✅ line naming the merged PR and the preserved WIP, never ⚠️ (Issue #218)", () => {
  const outcome = CASES[4]!.outcome!;
  const body = render(outcome);
  assertStringIncludes(body, "✅ **Vibe Coder released this claim**");
  assertStringIncludes(
    body,
    "Superseded by merged #215 — https://github.com/stSoftwareAU/VibeCoder/pull/215 (this run raised no PR).",
  );
  // The preserved branch is named so the work this run did do is findable.
  assertStringIncludes(body, "issue-185-forgeable");
  // A superseded run is not a failure: no warning banner, no failure block.
  assert(!body.includes("⚠️"));
  assert(!body.includes("**Outcome:** no PR raised"));
});

Deno.test("outcome render - a superseded attempt is tallied by the PR that resolved it (Issue #218)", () => {
  assertEquals(
    describeAttemptOutcome(CASES[4]!.outcome),
    "superseded by #215",
  );
});

// ---------------------------------------------------------------------------
// Outcome notes (Issue #210)
// ---------------------------------------------------------------------------

Deno.test("outcome render - a bogus follow-up reference is stated on a run that raised a PR (Issue #210)", () => {
  const body = render(
    withRunOutcomeNotes(CASES[0]!.outcome!, [
      "follow-up reference #3952 not found in this repo",
    ]),
  );
  assertStringIncludes(body, "Raised #4277");
  assertStringIncludes(
    body,
    "**Note:** follow-up reference #3952 not found in this repo",
  );
});

Deno.test("outcome render - notes ride a failure block too, and are flattened and bounded (Issue #210)", () => {
  const body = render(
    withRunOutcomeNotes(CASES[1]!.outcome!, [
      `follow-up reference #1 not found\nin this repo ${"x".repeat(400)}`,
    ]),
  );
  assertStringIncludes(body, "**Outcome:** no PR raised");
  assertStringIncludes(
    body,
    "**Note:** follow-up reference #1 not found in this repo",
  );
  const note = body.split("**Note:** ")[1] ?? "";
  assert(
    note.length <= OUTCOME_DETAIL_MAX_LENGTH + 1,
    `the note must stay bounded, got ${note.length} chars`,
  );
});

Deno.test("outcome render - an outcome with no notes renders exactly as before (Issue #210)", () => {
  for (const c of CASES) {
    assertEquals(
      render(withRunOutcomeNotes(c.outcome ?? CASES[0]!.outcome!, ["  "])),
      render(c.outcome ?? CASES[0]!.outcome!),
      `${c.name}: a blank note must change nothing`,
    );
  }
});

Deno.test("outcome render - pr_deferred: the release says the PR is pending and names the branch (Issue #1951)", () => {
  const deferred = CASES.find((c) => c.name === "pr_deferred")!.outcome!;
  const body = render(deferred);
  // Never the ⚠️ no-PR shape: nothing about this run failed.
  assertStringIncludes(body, "✅ **Vibe Coder released this claim**");
  assertStringIncludes(body, "PR pending");
  assertStringIncludes(body, "issue-1951-secondary-limit");
  assertStringIncludes(body, "milestone/completed-work-is-not-a-failure");
  assertStringIncludes(body, "secondary");
  assertEquals(
    describeAttemptOutcome(deferred),
    "PR pending on `issue-1951-secondary-limit`",
  );
});

Deno.test("outcome render - a PR a later step blocked renders both halves and reads back the same (Issue #2044)", () => {
  const outcome: RunOutcome = {
    kind: "pr",
    prUrl: "https://github.com/stSoftwareAU/VibeCoder/pull/2100",
    prNumber: 2100,
    blocked: {
      phase: "completion",
      category: "workflow_gate",
      reason:
        "Workflow files changed by this run did not pass the GitHub Actions file checks",
    },
  };
  const body = render(outcome);

  // A PR exists, so the line is the ✅ delivered one, not "with no PR".
  assertStringIncludes(body, "✅ **Vibe Coder released this claim**");
  assert(!body.includes("with no PR"), body);
  assertStringIncludes(body, "Raised #2100");
  assertStringIncludes(body, "then blocked in phase `completion`");
  assertStringIncludes(body, "`workflow-gate`");
  assertEquals(isHeartbeatOnlyBody(body), true);

  // The reconstruction a later attempt tallies from keeps both halves.
  assertEquals(
    parseReleaseAttemptFromBody(body)?.text,
    "raised #2100, blocked (`workflow-gate`)",
  );
  assertEquals(
    describeAttemptOutcome(outcome),
    "raised #2100, blocked (`workflow-gate`)",
  );
});

Deno.test("outcome render - a blocked PR block stays bounded (Issue #2044)", () => {
  const clause = renderRunOutcomeClause({
    kind: "pr",
    prUrl: "https://github.com/stSoftwareAU/VibeCoder/pull/2100",
    prNumber: 2100,
    blocked: {
      phase: "completion",
      category: "workflow_gate",
      reason: "y".repeat(6000),
    },
  });
  assert(clause.length <= OUTCOME_BLOCK_MAX_LENGTH, `clause ${clause.length}`);
  assert(clause.includes("…"), "truncated with an ellipsis");
});

// ---------------------------------------------------------------------------
// Host-disk park detail (Issue #5797)
// ---------------------------------------------------------------------------

/** The host-disk monitor's reading while the host is below its floor. */
const LOW_HOST_DISK: HeavyBuildDiskReading = {
  status: {
    level: "low",
    availableBytes: 38.5e9,
    totalBytes: 460.4e9,
    source: "launch-baseline",
    detail:
      "host (estimated from the launcher's reading 0 min ago) 38.5 GB free (8.4%) of 460.4 GB, floor 46.0 GB — below the floor — ephemeral cargo root refresh in progress (last measured 0.0 GB 25 min ago; growth since then is not measured yet) on the container's own layer; its growth since the launcher's reading is not in this estimate (Issue #5105)",
  },
  floorBytes: 46.0e9,
  trimRefused: false,
};

/** Long enough that the preserved-WIP line is wide (Issue #5797). */
const LONG_BRANCH =
  "issue-5797-prevent-recurrent-mid-cycle-host-disk-parks-by-adm-redo-2";

/** The park message, built by the real in-flight producers. */
function hostDiskParkMessage(): string {
  const message = inFlightParkReason(judgeHostDiskForBuild(LOW_HOST_DISK));
  assert(message !== null, "a low host-disk reading must park the build");
  return message;
}

function parkOutcome(
  category: "host_disk" | "timeout",
  message: string,
): RunOutcome {
  return {
    kind: "no_pr",
    category,
    phase: "execute",
    elapsedSeconds: 25 * 60,
    message,
    preservedWip: { branch: LONG_BRANCH },
  };
}

const ATTRIBUTION_TAIL = "growth since then is not measured yet";
const PARK_NOTE = "Parked as infrastructure (Issue #4360).";

Deno.test("outcome render - host-disk park: the no_pr clause keeps the growth attribution and the park note (Issue #5797)", () => {
  const clause = renderRunOutcomeClause(
    parkOutcome("host_disk", hostDiskParkMessage()),
  );
  assertStringIncludes(clause, ATTRIBUTION_TAIL);
  assertStringIncludes(clause, PARK_NOTE);
});

Deno.test("outcome render - host-disk park: the superseded release pointer keeps the growth attribution (Issue #5797)", () => {
  const line = releaseReasonLine(
    parkOutcome("host_disk", hostDiskParkMessage()),
  );
  assertStringIncludes(line, ATTRIBUTION_TAIL);
  assertStringIncludes(line, PARK_NOTE);
});

Deno.test("outcome render - host-disk park: any other category keeps the 200-character detail bound (Issue #5797)", () => {
  const outcome = parkOutcome("timeout", hostDiskParkMessage());
  const clause = renderRunOutcomeClause(outcome);
  assert(!clause.includes(ATTRIBUTION_TAIL), clause);
  assert(clause.includes("…"), "truncated with an ellipsis");
  const line = releaseReasonLine(outcome);
  assert(!line.includes(ATTRIBUTION_TAIL), line);
  assert(line.includes("…"), "truncated with an ellipsis");
});

Deno.test("outcome render - host-disk park: the detail stays bounded by OUTCOME_HOST_DISK_DETAIL_MAX_LENGTH (Issue #5797)", () => {
  const marker = "MARKER-PAST-THE-HOST-DISK-BOUND";
  const message = `${hostDiskParkMessage()} ${
    "x".repeat(OUTCOME_HOST_DISK_DETAIL_MAX_LENGTH)
  } ${marker}`;
  const clause = renderRunOutcomeClause(parkOutcome("host_disk", message));
  assert(clause.includes("…"), "truncated with an ellipsis");
  assert(!clause.includes(marker), "text past the bound must not be rendered");
  const detail = clause.split("**Detail:** ")[1] ?? "";
  assert(
    detail.length <= OUTCOME_HOST_DISK_DETAIL_MAX_LENGTH,
    `detail ${detail.length} chars`,
  );
});

Deno.test("outcome render - host-disk park: the production-shaped message renders the park reason without its diagnostics appendix (Issue #5797)", () => {
  // Built as releaseInterruptedRun builds it: the park reason and WIP note,
  // then formatDetailedFailureMessage's diagnostics and last-output block.
  const snippet = "SNIPPET-FROM-THE-AGENT-LAST-OUTPUT";
  const message = formatDetailedFailureMessage(
    `${hostDiskParkMessage()} — Work preserved on \`${LONG_BRANCH}\`.`,
    { elapsedSeconds: 1500, lastOutputSnippet: redactedTail(snippet, 500) },
  );
  const outcome = parkOutcome("host_disk", message);
  const sinks: ReadonlyArray<readonly [string, string]> = [
    ["no_pr clause", renderRunOutcomeClause(outcome)],
    ["release pointer", releaseReasonLine(outcome)],
  ];
  for (const [sink, text] of sinks) {
    assertStringIncludes(text, ATTRIBUTION_TAIL, sink);
    assertStringIncludes(text, PARK_NOTE, sink);
    for (const leaked of [DIAGNOSTICS_HEADING, "details", "summary", snippet]) {
      assert(!text.includes(leaked), `${sink} leaked ${leaked}: ${text}`);
    }
  }
});
