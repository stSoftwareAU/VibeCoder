/**
 * Tests for failure_diagnosis.ts — context-aware failure categorisation
 * and diagnosis messaging (Issue #398, #909).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { sourceProseLines } from "../lib/doc_prose_scope.ts";
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  ADVISORY_TRACK_FAILURE_MARKER,
  ALERT_FEED_FAILURE_MARKER,
  BUMP_AGE_AUDIT_MARKER,
  CLONE_CORRUPT_MARKER,
  detectFailureCategory,
  extractKeyErrorLines,
  type FailureCategory,
  formatZeroOutputDiagnostics,
  getFailureCategoryDisplay,
  getFailureDiagnosis,
  getFailureDiagnosisOneliner,
  isInfrastructureFailure,
  normaliseFailureCategory,
  parseDiagnosticContext,
  SECURITY_FIX_GATE_MARKER,
  SUMMARY_RULE_GATE_MARKER,
} from "../lib/failure_diagnosis.ts";
import { classifyRunFailure } from "../lib/run_outcome_classifier.ts";

// ============================================================================
// detectFailureCategory
// ============================================================================

Deno.test("failure diagnosis - detects timeout from 'timed out'", () => {
  assertEquals(
    detectFailureCategory("Claude timed out after 3600s"),
    "timeout",
  );
});

Deno.test("failure diagnosis - detects timeout from 'timeout'", () => {
  assertEquals(detectFailureCategory("timeout exceeded"), "timeout");
});

Deno.test("failure diagnosis - detects zero_output within timeout context", () => {
  assertEquals(
    detectFailureCategory("timed out with zero output"),
    "zero_output",
  );
});

Deno.test("failure diagnosis - detects zero_output from 'No output captured'", () => {
  assertEquals(
    detectFailureCategory("No output captured from Claude"),
    "zero_output",
  );
});

Deno.test("failure diagnosis - detects rate_limit", () => {
  assertEquals(detectFailureCategory("API rate limit exceeded"), "rate_limit");
});

Deno.test("failure diagnosis - detects rate-limited variant", () => {
  assertEquals(detectFailureCategory("Claude was rate-limited"), "rate_limit");
});

Deno.test("failure diagnosis - an agent-API payment refusal is an account limit (Issue #2590)", () => {
  assertEquals(
    detectFailureCategory(
      'No code changes and no useful output from Claude\n\n```\nAPI Error: 402 {"type":"error","error":{"type":"billing_error"}}\n```',
    ),
    "rate_limit",
  );
  assertEquals(
    detectFailureCategory("Credit balance is too low"),
    "rate_limit",
  );
});

Deno.test("failure diagnosis - a 402 elsewhere in the text is not a payment refusal (Issue #2590)", () => {
  assertEquals(
    detectFailureCategory("Error: fixture expected 402 rows"),
    "internal_error",
  );
});

Deno.test("failure diagnosis - detects missing_tools from 'command not found'", () => {
  assertEquals(
    detectFailureCategory("npm: command not found"),
    "missing_tools",
  );
});

Deno.test("failure diagnosis - detects missing_tools from 'not installed'", () => {
  assertEquals(
    detectFailureCategory("node not installed or not in PATH"),
    "missing_tools",
  );
});

Deno.test("failure diagnosis - detects quality_check", () => {
  assertEquals(
    detectFailureCategory("Failed quality.sh checks"),
    "quality_check",
  );
});

Deno.test("failure diagnosis - detects quality_check from 'Quality checks'", () => {
  assertEquals(
    detectFailureCategory("Quality checks failed"),
    "quality_check",
  );
});

Deno.test("failure diagnosis - detects push_failure", () => {
  assertEquals(
    detectFailureCategory("Git push failed due to remote rejection"),
    "push_failure",
  );
});

Deno.test("failure diagnosis - detects evidence_missing", () => {
  assertEquals(
    detectFailureCategory("Missing screenshot evidence for UI changes"),
    "evidence_missing",
  );
});

Deno.test("failure diagnosis - detects no_changes", () => {
  assertEquals(
    detectFailureCategory("Completed without making any changes"),
    "no_changes",
  );
});

Deno.test("failure diagnosis - detects internal_error from 'Error:'", () => {
  assertEquals(
    detectFailureCategory("Error: EACCES permission denied"),
    "internal_error",
  );
});

Deno.test("failure diagnosis - detects internal_error from ENOENT", () => {
  assertEquals(detectFailureCategory("ENOENT: no such file"), "internal_error");
});

Deno.test("failure diagnosis - detects internal_error from SIGABRT", () => {
  assertEquals(
    detectFailureCategory("Process received SIGABRT"),
    "internal_error",
  );
});

Deno.test("failure diagnosis - returns unknown for unrecognised messages", () => {
  assertEquals(
    detectFailureCategory("Something unexpected happened"),
    "unknown",
  );
});

Deno.test("failure diagnosis - returns unknown for empty message", () => {
  assertEquals(detectFailureCategory(""), "unknown");
});

// ============================================================================
// isInfrastructureFailure
// ============================================================================

Deno.test("failure diagnosis - zero_output is infrastructure", () => {
  assertEquals(isInfrastructureFailure("zero_output"), true);
});

Deno.test("failure diagnosis - rate_limit is infrastructure", () => {
  assertEquals(isInfrastructureFailure("rate_limit"), true);
});

Deno.test("failure diagnosis - internal_error is infrastructure", () => {
  assertEquals(isInfrastructureFailure("internal_error"), true);
});

Deno.test("failure diagnosis - push_failure is infrastructure", () => {
  assertEquals(isInfrastructureFailure("push_failure"), true);
});

Deno.test("failure diagnosis - missing_tools is infrastructure", () => {
  assertEquals(isInfrastructureFailure("missing_tools"), true);
});

Deno.test("failure diagnosis - timeout is not infrastructure", () => {
  assertEquals(isInfrastructureFailure("timeout"), false);
});

Deno.test("failure diagnosis - quality_check is not infrastructure", () => {
  assertEquals(isInfrastructureFailure("quality_check"), false);
});

Deno.test("failure diagnosis - no_changes is not infrastructure", () => {
  assertEquals(isInfrastructureFailure("no_changes"), false);
});

Deno.test("failure diagnosis - unknown is not infrastructure", () => {
  assertEquals(isInfrastructureFailure("unknown"), false);
});

// ============================================================================
// getFailureCategoryDisplay
// ============================================================================

Deno.test("failure diagnosis - display for timeout", () => {
  assertEquals(getFailureCategoryDisplay("timeout"), "timeout");
});

Deno.test("failure diagnosis - display for rate_limit", () => {
  assertEquals(getFailureCategoryDisplay("rate_limit"), "rate-limit");
});

Deno.test("failure diagnosis - display for zero_output", () => {
  assertEquals(getFailureCategoryDisplay("zero_output"), "no-output");
});

Deno.test("failure diagnosis - display for quality_check", () => {
  assertEquals(getFailureCategoryDisplay("quality_check"), "quality-failure");
});

Deno.test("failure diagnosis - display for push_failure", () => {
  assertEquals(
    getFailureCategoryDisplay("push_failure"),
    "infrastructure-error",
  );
});

Deno.test("failure diagnosis - display for no_changes", () => {
  assertEquals(getFailureCategoryDisplay("no_changes"), "task-not-understood");
});

// ============================================================================
// getFailureDiagnosis
// ============================================================================

Deno.test("failure diagnosis - diagnosis for a genuine timeout still blames the budget and suggests splitting (Issue #424)", () => {
  const diagnosis = getFailureDiagnosis("timeout");
  assertEquals(diagnosis.includes("ran out of time"), true);
  assertEquals(diagnosis.includes("sub-issues"), true);
});

Deno.test("failure diagnosis - diagnosis for a scheduled release blames neither the issue nor the clock (Issue #424)", () => {
  const diagnosis = getFailureDiagnosis("scheduled_release");
  assertStringIncludes(diagnosis, "released on schedule");
  assertStringIncludes(diagnosis, "WIP preserved");
  assertStringIncludes(diagnosis, "resumes");
  // The whole point of the category: a handover must not read as the issue
  // defeating the agent, and must not tell a human to split it up.
  assertEquals(diagnosis.includes("ran out of time"), false);
  assertEquals(diagnosis.includes("sub-issues"), false);
});

Deno.test("failure diagnosis - diagnosis for rate_limit mentions transient", () => {
  const diagnosis = getFailureDiagnosis("rate_limit");
  assertEquals(diagnosis.includes("transient infrastructure issue"), true);
});

Deno.test("failure diagnosis - diagnosis for zero_output with diagnostics includes context", () => {
  const diagnosis = getFailureDiagnosis(
    "zero_output",
    "not_assessed",
    "health_check=passed;clarity=assessed_clear;elapsed_seconds=900",
  );
  assertEquals(diagnosis.includes("Health check: passed"), true);
  assertEquals(diagnosis.includes("Clarity assessment: CLEAR"), true);
  assertEquals(diagnosis.includes("900s"), true);
});

Deno.test("failure diagnosis - diagnosis for zero_output without diagnostics is generic", () => {
  const diagnosis = getFailureDiagnosis("zero_output");
  assertEquals(diagnosis.includes("transient infrastructure issue"), true);
});

Deno.test("failure diagnosis - diagnosis for no_changes with assessed clarity omits 'more detail'", () => {
  const diagnosis = getFailureDiagnosis("no_changes", "assessed_clear");
  assertEquals(diagnosis.includes("assessed as clear"), true);
  assertEquals(diagnosis.includes("may need more detail"), false);
});

Deno.test("failure diagnosis - diagnosis for no_changes without clarity suggests detail", () => {
  const diagnosis = getFailureDiagnosis("no_changes", "not_assessed");
  assertEquals(diagnosis.includes("may need more detail"), true);
});

Deno.test("failure diagnosis - diagnosis for unknown with clarity omits 'more detail'", () => {
  const diagnosis = getFailureDiagnosis("unknown", "skipped");
  assertEquals(diagnosis.includes("assessed as clear"), true);
});

// ============================================================================
// getFailureDiagnosisOneliner
// ============================================================================

Deno.test("failure diagnosis - oneliner for a genuine timeout (Issue #424)", () => {
  assertEquals(
    getFailureDiagnosisOneliner("timeout"),
    "Likely cause: Claude ran out of time.",
  );
});

Deno.test("failure diagnosis - oneliner for a scheduled release names the handover, not a fault (Issue #424)", () => {
  const oneliner = getFailureDiagnosisOneliner("scheduled_release");
  assertStringIncludes(oneliner, "WIP preserved");
  assertStringIncludes(oneliner, "resumes next cycle");
  assertEquals(oneliner.includes("ran out of time"), false);
  assertEquals(oneliner.includes("Likely cause"), false);
});

Deno.test("failure diagnosis - oneliner for no_changes with clarity", () => {
  const oneliner = getFailureDiagnosisOneliner("no_changes", "assessed_clear");
  assertEquals(oneliner.includes("assessed as clear"), true);
});

Deno.test("failure diagnosis - oneliner for unknown", () => {
  const oneliner = getFailureDiagnosisOneliner("unknown");
  assertEquals(
    oneliner.includes("could not be automatically determined"),
    true,
  );
});

// ============================================================================
// extractKeyErrorLines
// ============================================================================

Deno.test("failure diagnosis - extracts error lines from text", () => {
  const text = `Some info line
Error: something went wrong
Another info line
FAILED test_case
not ok 3 my test`;
  const lines = extractKeyErrorLines(text);
  assertEquals(lines.includes("Error: something went wrong"), true);
  assertEquals(lines.includes("FAILED test_case"), true);
  assertEquals(lines.includes("not ok 3"), true);
});

Deno.test("failure diagnosis - returns empty for no errors", () => {
  assertEquals(extractKeyErrorLines("All good here"), "");
});

Deno.test("failure diagnosis - returns empty for empty text", () => {
  assertEquals(extractKeyErrorLines(""), "");
});

Deno.test("failure diagnosis - limits to 10 error lines", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `Error: line ${i}`).join(
    "\n",
  );
  const result = extractKeyErrorLines(lines);
  assertEquals(result.split("\n").length, 10);
});

// ============================================================================
// parseDiagnosticContext
// ============================================================================

Deno.test("failure diagnosis - parses diagnostic context string", () => {
  const ctx = parseDiagnosticContext(
    "health_check=passed;clarity=assessed_clear;elapsed_seconds=900",
  );
  assertEquals(ctx.healthCheck, "passed");
  assertEquals(ctx.clarity, "assessed_clear");
  assertEquals(ctx.elapsedSeconds, "900");
});

Deno.test("failure diagnosis - parseDiagnosticContext handles empty string", () => {
  const ctx = parseDiagnosticContext("");
  assertEquals(ctx.healthCheck, undefined);
});

// ============================================================================
// formatZeroOutputDiagnostics
// ============================================================================

Deno.test("failure diagnosis - formats zero output diagnostics with all fields", () => {
  const formatted = formatZeroOutputDiagnostics(
    "health_check=passed;clarity=skipped;elapsed_seconds=120;no_output_timeout=90;claude_timeout=3600;retry_count=2;max_retries=3",
  );
  assertEquals(formatted.includes("Health check: passed"), true);
  assertEquals(formatted.includes("skipped (simple task)"), true);
  assertEquals(formatted.includes("120s"), true);
  assertEquals(formatted.includes("2/3 times"), true);
});

Deno.test("failure diagnosis - formatZeroOutputDiagnostics returns empty for empty input", () => {
  assertEquals(formatZeroOutputDiagnostics(""), "");
});

Deno.test("failure diagnosis - explains the extension history instead of the bare hard timeout (Issue #4298)", () => {
  const formatted = formatZeroOutputDiagnostics(
    "health_check=passed;clarity=skipped;elapsed_seconds=5640;" +
      "no_output_timeout=600;claude_timeout=3600;extensions_granted=4;" +
      "extended_seconds=2040;final_deadline_seconds=5640;" +
      "extension_refused=working tree unchanged despite tool activity 31s ago",
  );
  assertEquals(formatted.includes("extended 4× by 2040s"), true);
  assertEquals(formatted.includes("final deadline of 5640s"), true);
  assertEquals(
    formatted.includes(
      "last extension refused: working tree unchanged despite tool activity 31s ago",
    ),
    true,
  );
});

Deno.test("failure diagnosis - a refused first check is reported as no extension granted (Issue #4298)", () => {
  const formatted = formatZeroOutputDiagnostics(
    "health_check=passed;clarity=skipped;elapsed_seconds=3601;" +
      "no_output_timeout=600;claude_timeout=3600;extensions_granted=0;" +
      "extended_seconds=0;final_deadline_seconds=3600;" +
      "extension_refused=no tool activity recorded",
  );
  assertEquals(formatted.includes("no extension granted"), true);
  assertEquals(
    formatted.includes("last extension refused: no tool activity recorded"),
    true,
  );
});

Deno.test("failure diagnosis - without extension telemetry the runtime line is byte-identical (Issue #4298)", () => {
  const formatted = formatZeroOutputDiagnostics(
    "health_check=passed;clarity=skipped;elapsed_seconds=120;no_output_timeout=90;claude_timeout=3600",
  );
  assertEquals(
    formatted.includes(
      "Claude ran for 120s with zero output before being terminated " +
        "(no-output timeout: 90s, hard timeout: 3600s)",
    ),
    true,
  );
  assertEquals(formatted.includes("extension"), false);
});

// ---------------------------------------------------------------------------
// normaliseFailureCategory + exhaustiveness guard (Issue #2794)
// ---------------------------------------------------------------------------

Deno.test("normaliseFailureCategory - passes through every known category", () => {
  const known: FailureCategory[] = [
    "timeout",
    "rate_limit",
    "zero_output",
    "quality_check",
    "push_failure",
    "no_changes",
    "evidence_missing",
    "internal_error",
    "missing_tools",
    "unknown",
  ];
  for (const category of known) {
    assertEquals(normaliseFailureCategory(category), category);
  }
});

Deno.test("normaliseFailureCategory - maps an unrecognised string to unknown", () => {
  assertEquals(normaliseFailureCategory("not_a_category"), "unknown");
  assertEquals(normaliseFailureCategory(""), "unknown");
});

Deno.test("getFailureDiagnosis - unknown category still yields the graceful fallback", () => {
  const diagnosis = getFailureDiagnosis("unknown");
  assertEquals(
    diagnosis.includes("could not be automatically determined"),
    true,
  );
});

Deno.test("getFailureDiagnosis - throws via assertNever on an out-of-union category", () => {
  assertThrows(
    () => getFailureDiagnosis("bogus" as FailureCategory),
    Error,
    "Unreachable",
  );
});

Deno.test("getFailureDiagnosisOneliner - throws via assertNever on an out-of-union category", () => {
  assertThrows(
    () => getFailureDiagnosisOneliner("bogus" as FailureCategory),
    Error,
    "Unreachable",
  );
});

// ---------------------------------------------------------------------------
// The `killed` category (Issue #4202) — SIGKILL evidence preserved end-to-end
// ---------------------------------------------------------------------------

Deno.test("detectFailureCategory - a SIGKILL message is killed, not timeout (Issue #4202)", () => {
  assertEquals(
    detectFailureCategory(
      "Claude was killed (exit 137, SIGKILL — possible out-of-memory in the VM) without creating changes",
    ),
    "killed",
  );
});

Deno.test("isInfrastructureFailure - killed is infrastructure, so the retry wrapper fires (Issue #4202)", () => {
  assertEquals(isInfrastructureFailure("killed"), true);
});

Deno.test("normaliseFailureCategory - accepts killed (Issue #4202)", () => {
  assertEquals(normaliseFailureCategory("killed"), "killed");
});

Deno.test("getFailureCategoryDisplay - killed maps to its own display name (Issue #4202)", () => {
  assertEquals(getFailureCategoryDisplay("killed"), "killed");
});

Deno.test("getFailureDiagnosis - killed names the SIGKILL and the OOM suspicion (Issue #4202)", () => {
  const diagnosis = getFailureDiagnosis("killed");
  assertEquals(diagnosis.includes("SIGKILL"), true, diagnosis);
  assertEquals(diagnosis.toLowerCase().includes("memory"), true, diagnosis);
});

Deno.test("getFailureDiagnosisOneliner - killed has its own one-liner (Issue #4202)", () => {
  const oneliner = getFailureDiagnosisOneliner("killed");
  assertEquals(oneliner.length > 0, true);
  assertEquals(oneliner.toLowerCase().includes("killed"), true, oneliner);
});

Deno.test("detectFailureCategory - usage limit and capitalised rate limit are rate_limit → infrastructure (Issue #4315)", () => {
  assertEquals(
    detectFailureCategory("Claude usage limit reached (subscription window)"),
    "rate_limit",
  );
  assertEquals(
    detectFailureCategory("Rate limit — retries exhausted"),
    "rate_limit",
  );
  assertEquals(isInfrastructureFailure("rate_limit"), true);
});

// ---------------------------------------------------------------------------
// Issue #108 — the `interrupted` category (a run cut off before finishing)
// ---------------------------------------------------------------------------

Deno.test("detectFailureCategory - the interrupted marker classifies as interrupted", () => {
  assertEquals(
    detectFailureCategory(
      "Run interrupted before completing — the agent was still working",
    ),
    "interrupted",
  );
});

Deno.test("detectFailureCategory - a usage limit still wins over the interrupted marker", () => {
  // Order matters: an account cap must never be read as a mere interruption.
  assertEquals(
    detectFailureCategory(
      "Claude usage limit reached — interrupted before completing",
    ),
    "rate_limit",
  );
});

Deno.test("isInfrastructureFailure - interrupted is infrastructure (retried, not blamed)", () => {
  assertEquals(isInfrastructureFailure("interrupted"), true);
});

Deno.test("interrupted category - diagnosis, oneliner, display and validation all handle it", () => {
  assertEquals(normaliseFailureCategory("interrupted"), "interrupted");
  assertEquals(
    getFailureCategoryDisplay("interrupted"),
    "infrastructure-error",
  );
  assertStringIncludes(getFailureDiagnosis("interrupted"), "cut off before");
  assertStringIncludes(getFailureDiagnosisOneliner("interrupted"), "cut off");
});

// Issue #46 — an external SIGTERM is an environment kill (infrastructure).
Deno.test("detectFailureCategory - an external SIGTERM classifies as killed (Issue #46)", () => {
  assertEquals(
    detectFailureCategory(
      "Claude was killed by an external SIGTERM (exit 143) — the worker did " +
        "not request this shutdown",
    ),
    "killed",
  );
});

// ---------------------------------------------------------------------------
// VibeCoder#174 — the worker's own watchdog is a timeout, whatever signal it
// used to end the agent; only an EXTERNAL signal is a kill.
// ---------------------------------------------------------------------------

import {
  buildScheduledReleaseReason,
  DEADLINE_BOUND_TIMEOUT_MARKER,
  isTimeoutClassFailureReason,
  watchdogFiredIn,
} from "../lib/failure_diagnosis.ts";
import { formatDetailedFailureMessage } from "../lib/failure_message.ts";

const WATCHDOG_TIMEOUT_143 =
  "Claude timed out without creating changes\n\n### Diagnostics\n" +
  "- Elapsed: 800s\n- Output: partial (110 characters captured before timeout)\n" +
  "- Timeout: 795s\n- Watchdog: hard-timeout\n- Raw exit code: 143 (SIGTERM)";

Deno.test("detectFailureCategory - a watchdog timeout whose raw exit names SIGTERM is a timeout, not a kill (VibeCoder#174)", () => {
  assertEquals(watchdogFiredIn(WATCHDOG_TIMEOUT_143), true);
  assertEquals(detectFailureCategory(WATCHDOG_TIMEOUT_143), "timeout");
  assertEquals(
    isInfrastructureFailure(detectFailureCategory(WATCHDOG_TIMEOUT_143)),
    false,
  );
});

Deno.test("detectFailureCategory - a watchdog timeout escalated to SIGKILL is still a timeout (VibeCoder#174)", () => {
  const msg = WATCHDOG_TIMEOUT_143.replace("143 (SIGTERM)", "137 (SIGKILL)")
    .replace("hard-timeout", "no-output");
  assertEquals(detectFailureCategory(msg), "timeout");
});

Deno.test("detectFailureCategory - an external SIGTERM with no watchdog line stays killed (Issue #46, VibeCoder#174)", () => {
  const msg =
    "Claude was killed by an external SIGTERM (exit 143) — the worker did not " +
    "request this shutdown\n\n### Diagnostics\n- Elapsed: 120s\n- Raw exit code: 143 (SIGTERM)";
  assertEquals(watchdogFiredIn(msg), false);
  assertEquals(detectFailureCategory(msg), "killed");
});

Deno.test("isTimeoutClassFailureReason - a deadline-bound timeout is exempt from the escalating cooldown (VibeCoder#174)", () => {
  assertEquals(isTimeoutClassFailureReason(WATCHDOG_TIMEOUT_143), true);
  assertEquals(
    isTimeoutClassFailureReason(
      `Claude timed out ${DEADLINE_BOUND_TIMEOUT_MARKER} with its work preserved on the branch`,
    ),
    false,
  );
  assertEquals(isTimeoutClassFailureReason("Quality checks failed"), false);
});

// ---------------------------------------------------------------------------
// Issue #424 (parent #397) — a scheduled release is a handover, not a failure
// of the issue. The kill path names it in the reason; nothing downstream may
// infer "timeout" from the exit status the two share.
// ---------------------------------------------------------------------------

/** What the execute phase builds when the supervisor's cap stops a run. */
const HARD_CAP_RELEASE = formatDetailedFailureMessage(
  `${buildScheduledReleaseReason("hard-cap")} — WIP preserved: committed and ` +
    `pushed to 'issue-424' — the next claim resumes from that branch`,
  {
    elapsedSeconds: 10800,
    timedOut: true,
    outputSize: 91_000,
    timeoutSeconds: 3600,
    timeoutReason: "hard-timeout",
    rawExitCode: 143,
  },
);

Deno.test("detectFailureCategory - a hard-cap release is a scheduled release, never a timeout (Issue #424)", () => {
  // The message legitimately carries every timeout signal — the watchdog
  // line, "Timeout: 3600s", a SIGTERM exit — so only the marker can tell the
  // two apart, and it must outrank all of them.
  assertStringIncludes(HARD_CAP_RELEASE, "Watchdog: hard-timeout");
  assertStringIncludes(HARD_CAP_RELEASE, "Timeout: 3600s");
  assertEquals(detectFailureCategory(HARD_CAP_RELEASE), "scheduled_release");
  assertEquals(
    getFailureCategoryDisplay("scheduled_release"),
    "scheduled-release",
  );
});

Deno.test("detectFailureCategory - a cycle-ended release is a scheduled release (Issue #424)", () => {
  const reason = buildScheduledReleaseReason("cycle-ended");
  assertStringIncludes(reason, "cycle ended");
  assertStringIncludes(reason, "WIP preserved, resumes next cycle");
  assertEquals(detectFailureCategory(reason), "scheduled_release");
});

Deno.test("scheduled release - is not retried in-process and never escalates the cooldown (Issue #424)", () => {
  // Not infrastructure: the in-process retry exists to re-run a transient
  // blip, and a run with no runway left has nowhere to retry into.
  assertEquals(isInfrastructureFailure("scheduled_release"), false);
  assertEquals(isTimeoutClassFailureReason(HARD_CAP_RELEASE), false);
});

Deno.test("normaliseFailureCategory - accepts scheduled_release (Issue #424)", () => {
  assertEquals(
    normaliseFailureCategory("scheduled_release"),
    "scheduled_release",
  );
});

// ============================================================================
// workflow_gate — a gate the worker itself applied (Issue #2044)
// ============================================================================

Deno.test("detectFailureCategory - the changed-workflow gate's refusal is workflow_gate, not unknown (Issue #2044)", () => {
  const reason =
    "Workflow files changed by this run did not pass the GitHub Actions " +
    "file checks, so PR #2100 (https://github.com/o/r/pull/2100) cannot " +
    "merge until the finding below is fixed on it (Issue #1859).\n\n" +
    "Findings:\n- [BP-SHA-PIN-actions-checkout] .github/workflows/ci.yml:18 " +
    "— Pin third-party action to a 40-char commit SHA";
  assertEquals(detectFailureCategory(reason), "workflow_gate");
});

Deno.test("detectFailureCategory - a timeout that merely quotes the gate keeps its own category (Issue #2044, #249)", () => {
  // The agent's quoted output reaches the failure message, and an agent
  // writing ABOUT this gate must not turn its timeout into a gate block.
  const reason = "Claude timed out after 3600s\nWatchdog: hard-timeout\n" +
    "<details>\n<summary>Last output from Claude</summary>\n" +
    "I checked that workflow files changed by this run did not pass the " +
    "GitHub Actions file checks.\n</details>";
  assertEquals(detectFailureCategory(reason), "timeout");
});

Deno.test("workflow_gate category - diagnosis, oneliner, display and validation all handle it (Issue #2044)", () => {
  assertEquals(normaliseFailureCategory("workflow_gate"), "workflow_gate");
  assertEquals(getFailureCategoryDisplay("workflow_gate"), "workflow-gate");
  assertStringIncludes(getFailureDiagnosis("workflow_gate"), "needs a human");
  assert(
    !getFailureDiagnosis("workflow_gate").includes("best-practice-ignore"),
    "the gate honours no suppression marker, so its diagnosis must not offer one (Issue #3683)",
  );
  assertStringIncludes(
    getFailureDiagnosisOneliner("workflow_gate"),
    "changed-workflow file checks",
  );
  // A defect in the change, not the environment: never retried as transient.
  assertEquals(isInfrastructureFailure("workflow_gate"), false);
});

Deno.test("detectFailureCategory - a damaged shared clone is clone_corrupt (Issue #2884)", () => {
  const reason = "Failed to create feature branch: " + CLONE_CORRUPT_MARKER +
    " — fatal: bad object refs/heads/x";
  assertEquals(detectFailureCategory(reason), "clone_corrupt");
});

Deno.test("clone_corrupt category - diagnosis, oneliner, display and validation all handle it (Issue #2884)", () => {
  assertEquals(normaliseFailureCategory("clone_corrupt"), "clone_corrupt");
  assertEquals(getFailureCategoryDisplay("clone_corrupt"), "clone-corrupt");
  assertStringIncludes(
    getFailureDiagnosis("clone_corrupt"),
    "shared clone",
  );
  assertStringIncludes(
    getFailureDiagnosisOneliner("clone_corrupt"),
    "shared clone",
  );
  // A host fault, not the issue's: an in-process retry hits the same damaged
  // clone, so it is never treated as infrastructure to retry in-process.
  assertEquals(isInfrastructureFailure("clone_corrupt"), false);
});

// ---------------------------------------------------------------------------
// summary_incomplete (Issue #3431)
// ---------------------------------------------------------------------------

/** The gates' refusal text from Issue #3431: four clauses, quoting a Rust path. */
const ISSUE_3431_MESSAGE =
  "Independent Spec/Standards review not reported in the PR summary: `violation` finding is neither fixed nor filed — a breach in a line this diff adds or changes is fixed in this diff, never left standing; write `reason: fixed in this diff` — for a breach in a line this diff adds or changes, or `reason: pre-existing, filed #<n>` — only for a breach in unchanged context, linking the follow-up issue the run filed: \"**violation** — Tests: 'Every branch has a test, including the degenerate one'. No test reads EvaluationReport::evaluation / RunSummary, and none triggers AppError::EvaluationSummaryUnavailable or the new AccountEquityUnavailable path in evaluate . — evidence: `crates/app/src/handler.rs:602-626` — reason: not fixed. The breach is on lines this diff adds, so it must be fixed in this diff before the PR is raised.\"; " +
  'Removed test assertions not accounted for in the PR summary\'s Test Plan: 98 assertion(s) removed from existing tests are not named in the Test Plan: crates/api/tests/control.rs: assert_eq!(response.status(), 409, "{path} halted nothing to lift");; ' +
  "Branch outcomes not recorded in the PR summary: the `Branch outcomes:` entry for `crates/app/src/handler.rs:608` admits no test reaches its outcome — add a test that goes red when the outcome is flipped, or remove the branch; " +
  "PR summary describes named code wrongly: The issue's own change is `git diff origin/Develop...HEAD`: 8 files.";

Deno.test("detectFailureCategory - the marked #3431 refusal is summary_incomplete and an agent outcome, not a worker crash", () => {
  const message = `${SUMMARY_RULE_GATE_MARKER}: ${ISSUE_3431_MESSAGE}`;
  assertEquals(detectFailureCategory(message), "summary_incomplete");
  const got = classifyRunFailure("summary_incomplete", message, false);
  assertEquals(got.fixability, "not_code_fixable");
  assertEquals(got.failureClass, "agent-outcome");
});

/** Quoted agent text a marked refusal can carry, each tripping an earlier free-text rule. */
const QUOTED_TRAPS: Array<[string, string]> = [
  [
    "timeout + TypeError",
    "the request timeout path raises TypeError: fetch failed",
  ],
  [
    "a scheduled-release phrase",
    'assertStringIncludes(reason, "Released on schedule:");',
  ],
  ["rate limit", "a broker rate limit back-off is not tested"],
  ["usage limit", "the usage limit banner is not tested"],
  ["SIGTERM", "no test covers the SIGTERM handler"],
  ["SIGKILL", "no test covers the SIGKILL fallback"],
  ["interrupted", "the run was interrupted before completing the loop"],
];

for (const [name, quoted] of QUOTED_TRAPS) {
  Deno.test(`detectFailureCategory - a marked refusal quoting ${name} is still summary_incomplete (PR #3440 review)`, () => {
    const message = `${SUMMARY_RULE_GATE_MARKER}: violation — ${quoted}`;
    // The same quotation without the marker keeps its free-text category, so
    // the marker (not the wording) is what decides.
    assertEquals(
      detectFailureCategory(message.replace(SUMMARY_RULE_GATE_MARKER, "x")) ===
        "summary_incomplete",
      false,
    );
    assertEquals(detectFailureCategory(message), "summary_incomplete");
    const got = classifyRunFailure(
      detectFailureCategory(message),
      message,
      false,
    );
    assertEquals(got.fixability, "not_code_fixable");
    assertEquals(got.failureClass, "agent-outcome");
  });
}

Deno.test("classifyRunFailure - a marked refusal quoting ENOSPC / out-of-credit / a secondary limit stays agent-outcome (PR #3440 review)", () => {
  for (
    const quoted of [
      "removed assertion: assertEquals(err, 'ENOSPC: no space left on device')",
      "Credit balance is too low to run",
      "secondary rate limit exceeded for content creation",
    ]
  ) {
    const message = `${SUMMARY_RULE_GATE_MARKER}: ${quoted}`;
    assertEquals(detectFailureCategory(message), "summary_incomplete");
    const got = classifyRunFailure("summary_incomplete", message, false);
    assertEquals(got.fixability, "not_code_fixable");
    assertEquals(got.failureClass, "agent-outcome");
  }
});

Deno.test("detectFailureCategory - a Rust AppError:: path is not an Error: line, but real Error: lines still are (Issue #3431)", () => {
  assertEquals(
    detectFailureCategory(ISSUE_3431_MESSAGE) === "internal_error",
    false,
  );
  assertEquals(
    detectFailureCategory("TypeError: boom\n    at foo"),
    "internal_error",
  );
  assertEquals(detectFailureCategory("Error: something"), "internal_error");
});

Deno.test("detectFailureCategory - the summary marker cannot mask a timeout or a kill (Issue #3431, #249 lesson)", () => {
  assertEquals(
    detectFailureCategory(
      `Claude timed out after 3600s: ${SUMMARY_RULE_GATE_MARKER}`,
    ),
    "timeout",
  );
  assertEquals(
    detectFailureCategory(
      `Claude was killed (exit 137, SIGKILL — possible out-of-memory in the VM) without creating changes: ${SUMMARY_RULE_GATE_MARKER}`,
    ),
    "killed",
  );
});

Deno.test("summary_incomplete category - display, diagnosis, oneliner and validation handle it (Issue #3431)", () => {
  assertEquals(
    getFailureCategoryDisplay("summary_incomplete"),
    "summary-incomplete",
  );
  for (
    const text of [
      getFailureDiagnosis("summary_incomplete"),
      getFailureDiagnosisOneliner("summary_incomplete"),
    ]
  ) {
    assertStringIncludes(text, "PR summary");
    assertEquals(text.toLowerCase().includes("screenshot"), false);
  }
  assertEquals(
    normaliseFailureCategory("summary_incomplete"),
    "summary_incomplete",
  );
  assertEquals(isInfrastructureFailure("summary_incomplete"), false);
});

// ============================================================================
// security_fix_gate (Issue #3454)
// ============================================================================

const QUOTED_3454 =
  'PR creation blocked: the test Deno.test("rejects a forged token with TypeError: invalid signature after timeout", ...) was removed; ' +
  'Deno.test("survives SIGTERM and rate limit handling", ...) too; ENOSPC: no space left on device';

Deno.test("detectFailureCategory - a marked security-fix gate refusal quoting TypeError and timeout is security_fix_gate (Issue #3454)", () => {
  const message = `${SECURITY_FIX_GATE_MARKER}: ${QUOTED_3454}`;
  assertEquals(detectFailureCategory(message), "security_fix_gate");
  assertEquals(
    detectFailureCategory(
      `${SECURITY_FIX_GATE_MARKER}: Deno.test("rejects a forged token with TypeError: invalid signature after timeout", ...)`,
    ),
    "security_fix_gate",
  );
  assertEquals(
    detectFailureCategory(
      `${SECURITY_FIX_GATE_MARKER}: Deno.test("handles SIGTERM", ...) and Deno.test("rate limit", ...)`,
    ),
    "security_fix_gate",
  );
});

Deno.test("detectFailureCategory - the security-fix gate marker must be a prefix, not merely included (Issue #3454)", () => {
  assertEquals(
    detectFailureCategory(
      `Claude timed out after 3600s: ${SECURITY_FIX_GATE_MARKER}`,
    ),
    "timeout",
  );
  assertEquals(
    detectFailureCategory(QUOTED_3454) === "security_fix_gate",
    false,
  );
});

Deno.test("security_fix_gate category - display, diagnosis, oneliner and validation handle it (Issue #3454)", () => {
  assertEquals(
    getFailureCategoryDisplay("security_fix_gate"),
    "security-fix-gate",
  );
  for (
    const text of [
      getFailureDiagnosis("security_fix_gate"),
      getFailureDiagnosisOneliner("security_fix_gate"),
    ]
  ) {
    assertStringIncludes(text.toLowerCase(), "security-fix gate");
  }
  assertEquals(
    normaliseFailureCategory("security_fix_gate"),
    "security_fix_gate",
  );
  assertEquals(isInfrastructureFailure("security_fix_gate"), false);
});

/** Reuse the existing lexer so quoted prose cannot create or hide result objects. */
function resultLiteralReclassifies(source: string): boolean {
  const rawLines = source.split("\n");
  const lexed = sourceProseLines(source, "phase.ts");
  if (lexed.unterminatedFrom >= 0) return true;
  const code = lexed.lines.map((line, index) =>
    // The shared mask retains quote delimiters and character offsets. Restore
    // only this property name, including computed ["category"] keys.
    line.code.replace(/(["']) *\1/g, (masked, _quote, offset: number) => {
      const literal = rawLines[index]!.slice(offset, offset + masked.length);
      return literal === '"category"' || literal === "'category'"
        ? "category"
        : masked;
    })
  ).join("\n");
  const tokens = code.match(/[A-Za-z_$][\w$]*|=>|[{}()[\]:,=?>]/g) ?? [];
  const frames: Array<{ object: boolean; category: boolean; call: boolean }> =
    [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "{") {
      frames.push({
        object: ["=", "(", ":", "return", "[", ",", "?", ">"].includes(
          tokens[i - 1] ?? "",
        ),
        category: false,
        call: false,
      });
    } else if (token === "}") {
      const frame = frames.pop();
      if (frame?.object && frame.category && frame.call) return true;
    } else if (
      token === "category" &&
      (tokens[i + 1] === ":" || tokens[i + 1] === "]" && tokens[i + 2] === ":")
    ) {
      const frame = frames.at(-1);
      if (frame?.object) frame.category = true;
    } else if (token === "detectFailureCategory" && tokens[i + 1] === "(") {
      for (const frame of frames) if (frame.object) frame.call = true;
    }
  }
  return false;
}

Deno.test("phase failure result literals declare causes instead of deriving them from prose (Issue #3738)", async () => {
  for (
    const source of [
      'return {status:"failure",category:detectFailureCategory(reason),reason}',
      'return {phaseResult:{status:"failure",category: detectFailureCategory(reason)}}',
      'const result: PhaseResult = {status:"failure",category:detectFailureCategory(reason),reason}; return result;',
      'return ({status:"failure",category:detectFailureCategory(reason),reason});',
      'return {status:"failure",["category"]:detectFailureCategory(reason),reason};',
      'return <PhaseResult>{status:"failure",category:detectFailureCategory(reason),reason};',
      'return {reason:"a; b",category:detectFailureCategory(reason),status:"failure"};',
      'return {status:"failure",category:`${detectFailureCategory(reason)}`};',
    ]
  ) assert(resultLiteralReclassifies(source), source);
  for (
    const source of [
      'return {status:"failure",category:"push_failure",reason}',
      "// return {category:detectFailureCategory(reason)}",
      '/* return {category:detectFailureCategory(reason)} */ return {category:"unknown"};',
      "const example = `return {category:detectFailureCategory(reason)}`;",
      'return {category:"unknown",reason:"detectFailureCategory(reason)"};',
      'return {category:"unknown",reason:/detectFailureCategory\\(/};',
      'return {category:"unknown",reason:ok && /detectFailureCategory()/.source};',
      'const category: FailureCategory = "unknown"; isInfrastructureFailure(detectFailureCategory(output));',
    ]
  ) assert(!resultLiteralReclassifies(source), source);
  const root = new URL("../lib/phases/", import.meta.url);
  for await (const entry of Deno.readDir(root)) {
    if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
    assert(
      !resultLiteralReclassifies(
        await Deno.readTextFile(new URL(entry.name, root)),
      ),
      entry.name + " reclassifies a worker-written result",
    );
  }
});

Deno.test("optional refresh reasons classify by the worker marker before quoted registry text", () => {
  for (
    const cause of [
      "rate limit exceeded",
      "timeout",
      "Error: connection refused",
    ]
  ) {
    for (
      const marker of [
        BUMP_AGE_AUDIT_MARKER,
        ALERT_FEED_FAILURE_MARKER,
        ADVISORY_TRACK_FAILURE_MARKER,
      ]
    ) {
      assertEquals(
        detectFailureCategory(`${marker} ${cause}`),
        "security_fix_gate",
      );
    }
  }
});
