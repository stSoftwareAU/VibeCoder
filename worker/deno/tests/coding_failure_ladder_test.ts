/**
 * Tests for the terminal coding-run failure ladder (Issue #1949).
 *
 * The ordinary coding path used to record a flat 600 s cooldown for every
 * failure and never touch the `failed-once` → `failed` ladder, so a run that
 * failed in 40 seconds was re-claimed every cycle for ever. These tests pin
 * both directions: a non-transient failure enters the ladder, a transient
 * infrastructure failure does not.
 */

import { assertEquals } from "@std/assert";
import {
  applyCodingFailureLadder,
  classifyCodingFailure,
  isSetupFault,
  planCodingFailure,
} from "../lib/coding_failure_ladder.ts";
import {
  buildScheduledReleaseReason,
  CLONE_CORRUPT_MARKER,
  DEADLINE_BOUND_TIMEOUT_MARKER,
  SECURITY_FIX_GATE_MARKER,
  SUMMARY_RULE_GATE_MARKER,
} from "../lib/failure_diagnosis.ts";
import type { HandleFailureOptions } from "../lib/label_types.ts";
import { REPO_ADMIN_REFUSED } from "../lib/run_outcome_classifier.ts";

// ---------------------------------------------------------------------------
// classifyCodingFailure
// ---------------------------------------------------------------------------

Deno.test("classifyCodingFailure - a fast quality-gate failure enters the ladder", () => {
  const decision = classifyCodingFailure(
    "Quality checks failed: ./quality.sh exited 1 (deno lint)",
  );
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "non_transient");
});

Deno.test("classifyCodingFailure - no changes and no useful output enters the ladder", () => {
  const decision = classifyCodingFailure(
    "No code changes and no useful output from Claude",
  );
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "non_transient");
});

Deno.test("classifyCodingFailure - a budget-burning timeout keeps the timeout kind", () => {
  const decision = classifyCodingFailure(
    "Claude timed out after 3600s with no changes",
  );
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "timeout");
});

Deno.test("classifyCodingFailure - a usage limit is transient", () => {
  const decision = classifyCodingFailure(
    "Claude usage limit reached mid-run (subscription window) — no changes",
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.cooldownKind, undefined);
  assertEquals(decision.failureClass, "usage-limit");
});

Deno.test("classifyCodingFailure - an interrupted run is transient", () => {
  const decision = classifyCodingFailure(
    "Run interrupted before completing — the agent was still working (no changes yet)",
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.failureClass, "interrupted");
});

Deno.test("classifyCodingFailure - a scheduled release is transient", () => {
  const decision = classifyCodingFailure(
    buildScheduledReleaseReason("cycle-ended"),
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.failureClass, "scheduled-release");
});

Deno.test("classifyCodingFailure - a deadline-bound timeout is transient (VibeCoder#174)", () => {
  const decision = classifyCodingFailure(
    `Claude timed out after 900s ${DEADLINE_BOUND_TIMEOUT_MARKER} — WIP preserved`,
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.cooldownKind, undefined);
});

Deno.test("classifyCodingFailure - an out-of-credit account state is transient", () => {
  const decision = classifyCodingFailure(
    "The agent stopped: your credit balance is too low to continue",
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.failureClass, "out-of-credit");
});

Deno.test("classifyCodingFailure - a damaged shared clone is transient, never the ladder (Issue #2884)", () => {
  const decision = classifyCodingFailure(
    `Failed to create feature branch: ${CLONE_CORRUPT_MARKER} — fatal: bad object refs/heads/x`,
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.category, "clone_corrupt");
  assertEquals(decision.failureClass, "clone-corrupt");
});

Deno.test("classifyCodingFailure - an empty reason enters the ladder (fail loud)", () => {
  const decision = classifyCodingFailure("");
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "non_transient");
});

// ---------------------------------------------------------------------------
// applyCodingFailureLadder
// ---------------------------------------------------------------------------

function recordingHandler() {
  const calls: HandleFailureOptions[] = [];
  const handleIssueFailure = (options: HandleFailureOptions) => {
    calls.push(options);
    return Promise.resolve({
      ok: true as const,
      value: {
        markedAsFailed: false,
        markedAsFailedOnce: true,
        failureCategory: "unknown" as const,
        isInfrastructure: false,
      },
    });
  };
  return { calls, handleIssueFailure };
}

Deno.test("applyCodingFailureLadder - a non-transient failure marks the issue failed-once", async () => {
  const { calls, handleIssueFailure } = recordingHandler();

  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason: "Quality checks failed: ./quality.sh exited 1",
    failurePhase: "quality_gate",
  }, { handleIssueFailure });

  assertEquals(outcome.decision.disposition, "ladder");
  assertEquals(outcome.ladder?.markedAsFailedOnce, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]?.repo, "owner/repo");
  assertEquals(calls[0]?.issueNumber, 42);
  // The phase travels in the diagnostic context so the comment says where.
  assertEquals(calls[0]?.diagnosticContext?.includes("quality_gate"), true);
});

Deno.test("applyCodingFailureLadder - a rate-limited run never touches the ladder", async () => {
  const { calls, handleIssueFailure } = recordingHandler();

  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason:
      "Claude usage limit reached mid-run (subscription window) — no changes",
  }, { handleIssueFailure });

  assertEquals(outcome.decision.disposition, "transient");
  assertEquals(outcome.ladder, undefined);
  assertEquals(calls.length, 0);
});

Deno.test("applyCodingFailureLadder - a damaged shared clone never touches the ladder (Issue #2884)", async () => {
  const { calls, handleIssueFailure } = recordingHandler();

  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason:
      `Failed to create feature branch: ${CLONE_CORRUPT_MARKER} — fatal: bad object refs/heads/x`,
  }, { handleIssueFailure });

  assertEquals(outcome.decision.disposition, "transient");
  assertEquals(outcome.ladder, undefined);
  // No failed-once/failed label is ever applied for a host fault.
  assertEquals(calls.length, 0);
});

Deno.test("applyCodingFailureLadder - a ladder failure is surfaced, not swallowed", async () => {
  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason: "Quality checks failed",
  }, {
    handleIssueFailure: () => Promise.reject(new Error("gh exploded")),
  });

  assertEquals(outcome.decision.disposition, "ladder");
  assertEquals(outcome.ladder, undefined);
  assertEquals(outcome.error?.message, "gh exploded");
});

Deno.test("applyCodingFailureLadder - a Result error from the handler is surfaced", async () => {
  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason: "Quality checks failed",
  }, {
    handleIssueFailure: () =>
      Promise.resolve({
        ok: false as const,
        error: new Error("label refused"),
      }),
  });

  assertEquals(outcome.ladder, undefined);
  assertEquals(outcome.error?.message, "label refused");
});

Deno.test("applyCodingFailureLadder - the configured label names are passed through", async () => {
  const { calls, handleIssueFailure } = recordingHandler();

  await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 7,
    githubUser: "vibe-bot",
    failureReason: "Push failed: protected branch",
    labels: {
      failedLabel: "blocked",
      failedOnceLabel: "blocked-once",
      needsHumanLabel: "needs-human",
      planningLabel: "planning",
      questionLabel: "question",
    },
  }, { handleIssueFailure });

  assertEquals(calls[0]?.labels?.failedLabel, "blocked");
  assertEquals(calls[0]?.labels?.failedOnceLabel, "blocked-once");
});

Deno.test("applyCodingFailureLadder #4461 - a refused repository-admin setting calls the handler once, as category unknown", async () => {
  const { calls, handleIssueFailure } = recordingHandler();

  const outcome = await applyCodingFailureLadder({
    repo: "owner/repo",
    issueNumber: 42,
    githubUser: "vibe-bot",
    failureReason:
      "Repository-admin finding not applied: could not apply BP-REPO-RULESET-NO-REVIEW: HTTP 403",
    category: "unknown",
    classification: REPO_ADMIN_REFUSED,
    failurePhase: "admin_only_repair",
  }, { handleIssueFailure });

  assertEquals(outcome.decision.disposition, "ladder");
  assertEquals(outcome.ladder?.markedAsFailedOnce, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]?.category, "unknown");
});

// ---------------------------------------------------------------------------
// Host faults are the host's, not the issue's (Issue #1949)
// ---------------------------------------------------------------------------

Deno.test("classifyCodingFailure #4461 - a repo_config category without the repo-config class is not record-only", () => {
  const decision = classifyCodingFailure(
    "Repository rule blocked the push",
    "repo_config",
    {
      fixability: "not_code_fixable",
      failureClass: "agent-outcome",
      rationale: "Not a repo-config class.",
    },
  );
  assertEquals(decision.category, "repo_config");
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "non_transient");
});

Deno.test("classifyCodingFailure - a full disk is the host's fault, not the issue's", () => {
  const decision = classifyCodingFailure(
    "Claude failed: No space left on device while writing the worktree",
  );
  assertEquals(decision.failureClass, "disk-full");
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.cooldownKind, undefined);
});

Deno.test("classifyCodingFailure - an OOM kill is the host's fault, not the issue's", () => {
  const decision = classifyCodingFailure(
    "Claude was killed by signal SIGKILL — out of memory (exit 137)",
  );
  assertEquals(decision.failureClass, "oom");
  assertEquals(decision.disposition, "transient");
});

Deno.test("classifyCodingFailure - a missing tool is the host's fault, not the issue's", () => {
  const decision = classifyCodingFailure(
    "git: command not found — not available in the worker environment",
  );
  assertEquals(decision.failureClass, "missing-tools");
  assertEquals(decision.disposition, "transient");
});

// ---------------------------------------------------------------------------
// planCodingFailure — what the main loop owes a finished run
// ---------------------------------------------------------------------------

Deno.test("planCodingFailure - a successful run owes nothing", () => {
  const plan = planCodingFailure({
    success: true,
    expectedSkip: false,
    reason: "",
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
  assertEquals(plan.decision, undefined);
});

Deno.test("planCodingFailure - a declared skip is not a failure (Issue #175)", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: true,
    reason: "Quality checks failed: ./quality.sh exited 1",
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
});

Deno.test("planCodingFailure - a skip that names a cooldown gets it without stepping the failure ladder (Issue #5989)", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: true,
    skipCooldownKind: "non_transient",
    reason: "still blocked, unchanged since recorded",
  });
  assertEquals(plan, { applyLadder: false, cooldownKind: "non_transient" });
});

Deno.test("planCodingFailure - a non-transient failure steps the ladder and the cooldown", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    reason: "No code changes and no useful output from Claude",
  });
  assertEquals(plan.applyLadder, true);
  assertEquals(plan.cooldownKind, "non_transient");
});

Deno.test("planCodingFailure - an infra tool-missing failure recorded as criteria-unmet does not cool the issue (Issue #4362)", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    category: "criteria_unmet",
    reason: "the run did not meet every acceptance criterion",
    transcript: [
      { type: "function_call", name: "shell", status: "completed" },
      {
        type: "error",
        message:
          "Code Mode is unavailable because failed to spawn code-mode host /usr/local/bin/codex-code-mode-host: host executable was not found.",
      },
    ],
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
  assertEquals(plan.decision?.disposition, "transient");
  assertEquals(plan.decision?.failureClass, "tool-runtime");
});

Deno.test("planCodingFailure - a transient failure steps neither", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    reason: "Claude usage limit reached (subscription window)",
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
});

Deno.test("planCodingFailure - a phase that already stepped the ladder is not stepped twice", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    reason: "Quality checks failed: ./quality.sh exited 1 (deno lint)",
    ladderApplied: true,
  });
  assertEquals(plan.applyLadder, false);
  // The attempt still counts: the phase judged it worth a ladder step.
  assertEquals(plan.cooldownKind, "non_transient");
});

Deno.test("planCodingFailure - an applied ladder counts the attempt even when the final reason reads transient", () => {
  // The quality gate stepped the ladder, then the retry was rate-limited —
  // the attempt was still consumed, so the cooldown must not fall back to
  // the flat base.
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    reason: "Claude usage limit reached (subscription window)",
    ladderApplied: true,
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, "non_transient");
});

Deno.test("planCodingFailure - a setup-phase failure is released unlabelled, no attempt consumed (Issue #2954)", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    phase: "setup",
    reason: "No code changes and no useful output from Claude",
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
});

Deno.test("planCodingFailure - the same reason without a setup phase steps the ladder", () => {
  const withoutPhase = planCodingFailure({
    success: false,
    expectedSkip: false,
    reason: "No code changes and no useful output from Claude",
  });
  assertEquals(withoutPhase.applyLadder, true);
  assertEquals(withoutPhase.cooldownKind, "non_transient");

  const executePhase = planCodingFailure({
    success: false,
    expectedSkip: false,
    phase: "execute",
    reason: "No code changes and no useful output from Claude",
  });
  assertEquals(executePhase.applyLadder, true);
  assertEquals(executePhase.cooldownKind, "non_transient");
});

Deno.test("planCodingFailure - a host-fault reason is a setup fault even at the execute phase (Issue #2954)", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    phase: "execute",
    reason: "fatal: bad object refs/heads/main",
  });
  assertEquals(plan.applyLadder, false);
  assertEquals(plan.cooldownKind, undefined);
});

Deno.test("planCodingFailure - a record-only milestone-branch refusal in setup keeps its comment (Issue #2220)", () => {
  // The exact reason the setup phase returns for a milestone-branch
  // refusal (Issue #2220) — copied literally from `SETUP_REASON` in
  // tests/milestone_branch_refusal_release_test.ts.
  const GH013 = [
    "remote: error: GH013: Repository rule violations found for refs/heads/milestone/scan-20260910.",
    "remote: - 5 of 6 required status checks are expected.",
    "! [remote rejected] origin/Develop -> milestone/scan-20260910",
  ].join("\n");
  const SETUP_REASON =
    "Failed to ensure milestone branch 'milestone/scan-20260910' for " +
    `milestone 'Scan 20260910': Failed to push milestone branch ` +
    `milestone/scan-20260910 to origin from Develop: ${GH013}`;

  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    phase: "setup",
    reason: SETUP_REASON,
  });
  assertEquals(plan.applyLadder, true, "the comment is written from there");
  assertEquals(plan.cooldownKind, undefined, "no escalating cooldown");
  assertEquals(plan.decision?.disposition, "record-only");
});

Deno.test("planCodingFailure #4461 - a refused repository-admin setting in admin_only_repair steps the ladder and its cooldown", () => {
  const plan = planCodingFailure({
    success: false,
    expectedSkip: false,
    phase: "admin_only_repair",
    reason:
      "Repository-admin finding not applied: could not apply BP-REPO-RULESET-NO-REVIEW: HTTP 403",
    category: "unknown",
    classification: REPO_ADMIN_REFUSED,
  });
  assertEquals(plan.applyLadder, true);
  assertEquals(plan.cooldownKind, "non_transient");
  assertEquals(plan.decision?.disposition, "ladder");
});

// ---------------------------------------------------------------------------
// isSetupFault
// ---------------------------------------------------------------------------

Deno.test("isSetupFault - a setup-phase run is a setup fault", () => {
  assertEquals(isSetupFault({ phase: "setup", reason: "anything" }), true);
});

Deno.test("isSetupFault - a host-fault reason is a setup fault regardless of phase", () => {
  assertEquals(
    isSetupFault({
      phase: "execute",
      reason: "fatal: bad object refs/heads/main",
    }),
    true,
  );
});

Deno.test("isSetupFault - an ordinary execute failure is not a setup fault", () => {
  assertEquals(
    isSetupFault({
      phase: "execute",
      reason: "No code changes and no useful output from Claude",
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// PR-summary gate refusals (Issue #3431; PR #3440 review)
// ---------------------------------------------------------------------------

// Each quotation would trip a free-text check on the raw reason: the
// scheduled-release marker, the deadline-bound marker, a host-fault pattern
// and the timeout-class pattern.
const GATE_REFUSAL_QUOTES: ReadonlyArray<readonly [string, string]> = [
  [
    "ENOSPC",
    "removed assertion: assertEquals(err, 'ENOSPC: no space left on device')",
  ],
  ["a clone failure", "removed assertion: Failed to clone o/r: "],
  ["the cycle deadline", `removed assertion: ${DEADLINE_BOUND_TIMEOUT_MARKER}`],
  ["timeout", "the request timeout path raises TypeError"],
  [
    "a scheduled release",
    "no test for `Released on schedule: the cycle ended`",
  ],
];

for (const [name, quoted] of GATE_REFUSAL_QUOTES) {
  Deno.test(`classifyCodingFailure / planCodingFailure - a marked gate refusal quoting ${name} earns a normal attempt (PR #3440 review)`, () => {
    const reason = `${SUMMARY_RULE_GATE_MARKER}: violation — ${quoted}`;
    const decision = classifyCodingFailure(reason);
    assertEquals(decision.disposition, "ladder");
    assertEquals(decision.category, "summary_incomplete");
    assertEquals(decision.cooldownKind, "non_transient");
    assertEquals(isSetupFault({ phase: "completion", reason }), false);
    const plan = planCodingFailure({
      success: false,
      expectedSkip: false,
      phase: "completion",
      reason,
    });
    assertEquals(plan.applyLadder, true);
    assertEquals(plan.cooldownKind, "non_transient");
  });
}

Deno.test("isSetupFault - the same quotation without the gate marker is still a host fault (PR #3440 review)", () => {
  assertEquals(
    isSetupFault({
      phase: "completion",
      reason: "removed assertion: ENOSPC: no space left on device",
    }),
    true,
  );
});

Deno.test("classifyCodingFailure - a marked security-fix gate refusal quoting a timeout and the cycle deadline earns a normal attempt (Issue #3454)", () => {
  const reason = `${SECURITY_FIX_GATE_MARKER}: PR creation blocked: ` +
    `Deno.test("times out at the cycle deadline with timeout", ...) ${DEADLINE_BOUND_TIMEOUT_MARKER}`;
  const decision = classifyCodingFailure(reason);
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.cooldownKind, "non_transient");
  assertEquals(decision.category, "security_fix_gate");
});

Deno.test("declared failure causes outrank quoted deadline and timeout wording (Issue #3738)", () => {
  const reason = "quoted " + DEADLINE_BOUND_TIMEOUT_MARKER + "; timed out";
  const defect = classifyCodingFailure(reason, "quality_check");
  assertEquals(defect.disposition, "ladder");
  assertEquals(defect.cooldownKind, "non_transient");
  assertEquals(
    classifyCodingFailure("quoted timeout", "quality_check").cooldownKind,
    "non_transient",
  );
  const execution = classifyCodingFailure("plain wrapper", "timeout");
  assertEquals(execution.disposition, "ladder");
  assertEquals(execution.cooldownKind, "timeout");
  assertEquals(
    classifyCodingFailure("plain wrapper", "push_failure").disposition,
    "transient",
  );
  assertEquals(classifyCodingFailure(reason).disposition, "transient");
});

Deno.test("classifyCodingFailure #4461 - a refused repository-admin setting enters the failed-once ladder, not record-only", () => {
  // REPO_ADMIN_REFUSED carries `repo-config`, but its category is `unknown`
  // (Issue #4461), so it takes the normal ladder and its escalating cooldown.
  const decision = classifyCodingFailure(
    "Repository-admin finding not applied: could not apply BP-REPO-RULESET-NO-REVIEW: HTTP 403",
    "unknown",
    REPO_ADMIN_REFUSED,
  );
  assertEquals(decision.disposition, "ladder");
  assertEquals(decision.failureClass, "repo-config");
  assertEquals(decision.cooldownKind, "non_transient");
});

Deno.test("classifyCodingFailure #4442 - an unmapped or hardener-fault repository-admin repair stays transient", () => {
  // No REPO_ADMIN_REFUSED classification and category internal_error: a worker
  // defect, not a declared refusal, so it stays transient (Issue #4442).
  const decision = classifyCodingFailure(
    "Repository-admin finding not applied: could not apply BP-REPO-RULESET-NO-REVIEW: HTTP 403",
    "internal_error",
  );
  assertEquals(decision.disposition, "transient");
  assertEquals(decision.cooldownKind, undefined);
});
