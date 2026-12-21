/**
 * Issue #3735: one registry, `WORKER_GATE_MARKERS`, decides the category of a
 * raw worker gate refusal before free-text heuristics. Declared source causes
 * remain authoritative. Each registered gate is exercised against hostile quotations of tool, agent and issue text.
 * The tests iterate the registry, so a new gate is covered by construction.
 *
 * Uses Australian English spelling (behaviour, recognised, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  classifyCodingFailure,
  planCodingFailure,
} from "../lib/coding_failure_ladder.ts";
import {
  DEADLINE_BOUND_TIMEOUT_MARKER,
  detectFailureCategory,
  type FailureCategory,
  getFailureCategoryDisplay,
  isWorkerGateCategory,
  isWorkerGateFailureRecord,
  PRE_PUSH_LOOKUP_FAILED_MARKER,
  SCHEDULED_RELEASE_MARKER,
  WORKER_GATE_MARKERS,
  workerGateCategoryOf,
} from "../lib/failure_diagnosis.ts";
// Read through the namespace so this file still loads against a
// `failure_diagnosis.ts` without the marker, and the #5879 tests fail by name
// there rather than the whole file failing to link.
import * as failureDiagnosis from "../lib/failure_diagnosis.ts";
import { detectHostFault } from "../lib/host_fault.ts";
import {
  releaseHostFaultFailureLabels,
  resetHostFaultReleaseSweepsForTest,
} from "../lib/host_fault_release.ts";
import { markIssueAsFailedOnce } from "../lib/label_failure.ts";
import { shouldRetryInfrastructureFailure } from "../lib/infra_retry.ts";
import { refusalIsMostRecentFailure } from "../lib/milestone_branch_refusal_release.ts";
import { classifyRunFailure } from "../lib/run_outcome_classifier.ts";
import type { PhaseState } from "../lib/issue_worker_types.ts";
import type { Logger } from "../types.ts";

/** A repeat failure's record (Issue #4158 replaced the old second-failure path). */
const markRepeatFailure: typeof markIssueAsFailedOnce = (options, deps) =>
  markIssueAsFailedOnce({ ...options, repeat: true }, deps);

const REPO = "stSoftwareAU/GRQ-FX-validation";
const FLEET_AUTHOR = "VibeCoderST";
const FLEET = { fleetAuthors: [FLEET_AUTHOR] };
const ISSUE = 7;

/** Text a rate-limit comment in a diff hunk would carry. */
const RATE_LIMIT_QUOTE = "// back off when the exchange rate limit is hit";
/** Text a test runner prints when a check times out. */
const TIMEOUT_QUOTE = "the check timed out";
/** Text a signal-killed child process leaves behind. */
const SIGKILL_QUOTE = "terminated by SIGKILL";
/** Text a shell prints when a tool is missing. */
const COMMAND_NOT_FOUND_QUOTE = "deno: command not found";
/** Text a full disk writes. */
const ENOSPC_QUOTE = "ENOSPC: no space left on device";
/** A catch-all `Error:` line in quoted output. */
const ERROR_QUOTE = "Error: boom";
/** A quoted `TypeError:` line in agent-written test text. */
const TYPE_ERROR_QUOTE = "TypeError: x";
/** git's own wording for a damaged clone (CLONE_CORRUPT_PATTERNS). */
const BROKEN_REF_QUOTE = "fatal: ignoring broken ref refs/heads/x";
/** A quoted line of the cycle-deadline handover. */
const DEADLINE_QUOTE = `the run timed out ${DEADLINE_BOUND_TIMEOUT_MARKER}`;
/** A quoted scheduled-release marker. */
const SCHEDULED_QUOTE = SCHEDULED_RELEASE_MARKER;
/** The milestone-branch refusal the repository's ruleset returns (Issue #2220). */
const GH013_REFUSAL = [
  "remote: error: GH013: Repository rule violations found for refs/heads/milestone/scan-20260910.",
  "remote: - 5 of 6 required status checks are expected.",
  "! [remote rejected] origin/Develop -> milestone/scan-20260910 (push declined due to repository rule violations)",
].join("\n");

/** Each quotation on its own, as a hostile tool, agent or issue text. */
const HOSTILE_QUOTES: readonly string[] = [
  RATE_LIMIT_QUOTE,
  TIMEOUT_QUOTE,
  SIGKILL_QUOTE,
  COMMAND_NOT_FOUND_QUOTE,
  ENOSPC_QUOTE,
  ERROR_QUOTE,
  TYPE_ERROR_QUOTE,
  BROKEN_REF_QUOTE,
  DEADLINE_QUOTE,
  SCHEDULED_QUOTE,
  GH013_REFUSAL,
];

/** Every quotation at once, so one reason carries all of them. */
const COMBINED_QUOTE = HOSTILE_QUOTES.join("\n");

/** Every case the per-gate tests run: each quotation alone, then combined. */
const QUOTES_UNDER_TEST: readonly string[] = [
  ...HOSTILE_QUOTES,
  COMBINED_QUOTE,
];

const noop = () => {};
const logger: Logger = {
  info: noop,
  warn: noop,
  error: noop,
  debug: noop,
  security: noop,
  skipReason: noop,
  timing: noop,
  scanSummary: noop,
  workerSummary: noop,
};

const state = (): PhaseState => ({
  branchName: "issue-7-test",
  baseBranch: "main",
  defaultBranch: "main",
  repoPath: "/tmp/test-repo",
  clarityStatus: "not_assessed",
  claudeOutput: "",
  executeStartTime: 0,
  baselineQualityPassed: true,
  baselineQualityOutput: "",
});

/**
 * In-memory repository for the host-fault release sweep: one failed-once issue
 * whose comments are `comments`. Removing a label is recorded in `labels`.
 */
function fakeRepo(comments: readonly string[]) {
  const labels = new Set(["failed-once"]);
  const fn = (args: string[]): Promise<string> => {
    if (args[1] === "list") {
      const label = args[args.indexOf("--label") + 1] ?? "";
      const matching = labels.has(label)
        ? [{ number: ISSUE, labels: [...labels].map((name) => ({ name })) }]
        : [];
      return Promise.resolve(JSON.stringify(matching));
    }
    if (args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        comments: comments.map((body) => ({
          body,
          author: { login: FLEET_AUTHOR },
        })),
      }));
    }
    if (args[1] === "edit") {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--remove-label") labels.delete(args[i + 1] ?? "");
      }
    }
    return Promise.resolve("");
  };
  return { fn, labels };
}

/** Whether the host-fault release sweep releases the label for `body`. */
async function hostFaultSweepReleases(body: string): Promise<boolean> {
  resetHostFaultReleaseSweepsForTest();
  const repo = fakeRepo([body]);
  const outcome = await releaseHostFaultFailureLabels({
    repo: REPO,
    ghCommandFn: repo.fn,
    authorOptions: FLEET,
  });
  return outcome.released.includes(ISSUE);
}

/**
 * The comment bodies the real label writers post for `reason`: the first
 * attempt (`markIssueAsFailedOnce`) and the second (`markRepeatFailure`).
 */
async function postedBodies(
  reason: string,
  category?: FailureCategory,
): Promise<string[]> {
  const bodies: string[] = [];
  const ghCommandFn = (args: string[]): Promise<string> => {
    if (args[1] === "comment") {
      bodies.push(args[args.indexOf("--body") + 1] ?? "");
    }
    return Promise.resolve("");
  };
  const options = {
    repo: REPO,
    issueNumber: ISSUE,
    githubUser: FLEET_AUTHOR,
    failureMessage: reason,
    category,
  };
  await markIssueAsFailedOnce(options, { ghCommandFn });
  await markRepeatFailure(options, { ghCommandFn });
  return bodies;
}

Deno.test("declared verifier quality records remain protected alongside registry gates in both release sweeps (Issues #3735 and #3738)", async () => {
  for (const quote of [BROKEN_REF_QUOTE, GH013_REFUSAL]) {
    const reason = `Verifier found a defect; quoted fixture:\n${quote}`;
    for (const body of await postedBodies(reason, "quality_check")) {
      assert(body.includes("**Category:** `quality-failure`"));
      assert(!body.includes("**Source:** quality gate"));
      assertEquals(isWorkerGateFailureRecord(body), false);
      if (quote === BROKEN_REF_QUOTE) {
        assertEquals(detectHostFault(body), "clone-corrupt");
      }
      assertEquals(refusalIsMostRecentFailure([body]), false);
      assertEquals(await hostFaultSweepReleases(body), false);
    }
  }
  // The headed-record contract also covers records without the current
  // writer's follow-up advice (which itself mentions quality checks).
  const headedRecord = "## Automated Processing Failed (First Attempt)\n\n" +
    "**Category:** `quality-failure`\n\n### Error Output\n" + GH013_REFUSAL;
  assertEquals(detectFailureCategory(headedRecord), "repo_config");
  assertEquals(refusalIsMostRecentFailure([headedRecord]), false);
});

Deno.test("declared source causes outrank quoted registry markers (Issues #3735 and #3738)", () => {
  for (const entry of WORKER_GATE_MARKERS) {
    const reason = `${entry.marker}: ${ENOSPC_QUOTE}`;
    assertEquals(
      classifyCodingFailure(reason, "push_failure").category,
      "push_failure",
    );
    assertEquals(
      classifyCodingFailure(reason, "push_failure").disposition,
      "transient",
    );
    assertEquals(detectHostFault(reason, "clone_corrupt"), "clone-corrupt");
    assertEquals(detectHostFault(reason, "quality_check"), null);
  }
});

/** A failure record the worker did not mark: the `unknown` category line. */
function unmarkedRecord(quote: string): string {
  return `## Automated Processing Failed (First Attempt)\n\n` +
    `**Category:** \`unknown\`\n\n### Error Output\n> ${quote}\n`;
}

for (const entry of WORKER_GATE_MARKERS) {
  Deno.test(`worker gate ${entry.category} - hostile quotes cannot change its category, disposition, host-fault or retry verdict (Issue #3735)`, async () => {
    for (const quote of QUOTES_UNDER_TEST) {
      const reason = `${entry.marker}: ${quote}`;
      assertEquals(detectFailureCategory(reason), entry.category, quote);
      assertEquals(
        classifyRunFailure(entry.category, reason, false).failureClass,
        "agent-outcome",
        quote,
      );
      const decision = classifyCodingFailure(reason);
      assertEquals(decision.disposition, "ladder", quote);
      assertEquals(decision.category, entry.category, quote);
      assertEquals(decision.cooldownKind, "non_transient", quote);
      assertEquals(detectHostFault(reason), null, quote);
      assertEquals(
        await shouldRetryInfrastructureFailure(
          "completion",
          reason,
          state(),
          logger,
          { backoffMs: 0 },
        ),
        false,
        quote,
      );
    }
  });

  Deno.test(`worker gate ${entry.category} - the posted failure record is a worker gate record the label sweeps leave alone (Issue #3735)`, async () => {
    for (const quote of QUOTES_UNDER_TEST) {
      const bodies = await postedBodies(`${entry.marker}: ${quote}`);
      assertEquals(bodies.length, 2, quote);
      for (const body of bodies) {
        assert(isWorkerGateFailureRecord(body), quote);
        assertEquals(refusalIsMostRecentFailure([body]), false, quote);
        assertEquals(await hostFaultSweepReleases(body), false, quote);
      }
    }
  });
}

Deno.test("worker gate markers (Issue #3735) - the quotations are hostile when unmarked, so the marker is what protects them", async () => {
  // The same quotation with no gate marker is read as the failure it names.
  assertEquals(
    classifyCodingFailure(RATE_LIMIT_QUOTE).disposition,
    "transient",
  );
  assertEquals(detectFailureCategory(SIGKILL_QUOTE), "killed");
  assertEquals(detectHostFault(ENOSPC_QUOTE), "disk-full");
  assertEquals(detectHostFault(BROKEN_REF_QUOTE), "clone-corrupt");
  assertEquals(
    await hostFaultSweepReleases(unmarkedRecord(BROKEN_REF_QUOTE)),
    true,
  );
  assertEquals(detectFailureCategory(GH013_REFUSAL), "repo_config");
  assertEquals(
    refusalIsMostRecentFailure([unmarkedRecord(GH013_REFUSAL)]),
    true,
  );
  // And no quotation on its own is a registered gate category.
  for (const quote of HOSTILE_QUOTES) {
    assertEquals(
      isWorkerGateCategory(detectFailureCategory(quote)),
      false,
      quote,
    );
  }
});

Deno.test("workerGateCategoryOf - each registered marker maps to its category and a non-gate message maps to null (Issue #3735)", () => {
  for (const entry of WORKER_GATE_MARKERS) {
    assertEquals(workerGateCategoryOf(`${entry.marker}: x`), entry.category);
    assertEquals(workerGateCategoryOf(entry.marker), entry.category);
    assertEquals(isWorkerGateCategory(entry.category), true);
  }
  assertEquals(workerGateCategoryOf("Claude timed out after 3600s"), null);
});

Deno.test("isWorkerGateCategory - only the registered gate categories are gates (Issue #3735)", () => {
  for (
    const category of [
      "timeout",
      "push_failure",
      "scheduled_release",
      "repo_config",
      "unknown",
    ] as const
  ) {
    assertEquals(isWorkerGateCategory(category), false, category);
  }
});

Deno.test("WORKER_GATE_MARKERS - a marker only contained later in the message is not that gate (Issue #3735)", () => {
  for (const entry of WORKER_GATE_MARKERS) {
    const message = `Claude timed out after 3600s: ${entry.marker}`;
    assertEquals(workerGateCategoryOf(message), null, entry.category);
    assertEquals(detectFailureCategory(message), "timeout", entry.category);
  }
});

Deno.test("WORKER_GATE_MARKERS - the lookup-failed marker is deliberately not registered, as it is infrastructure (Issue #3735)", () => {
  assertEquals(workerGateCategoryOf(PRE_PUSH_LOOKUP_FAILED_MARKER), null);
  assertEquals(
    detectFailureCategory(`${PRE_PUSH_LOOKUP_FAILED_MARKER}: x`),
    "push_failure",
  );
});

const MINT_CAUSE =
  "could not mint a GitHub token scoped to o/r. Cause: GitHub returned 403: " +
  "You have exceeded a secondary rate limit; request timed out. TypeError: x";

const { AGENT_GH_TOKEN_MINT_FAILED_MARKER } = failureDiagnosis;

/** A transient cause (GitHub 5xx) and a permanent one (App not installed). */
const MINT_REFUSALS = (): readonly string[] => [
  `${AGENT_GH_TOKEN_MINT_FAILED_MARKER} ${MINT_CAUSE}`,
  `${AGENT_GH_TOKEN_MINT_FAILED_MARKER} could not mint a GitHub token ` +
  "scoped to o/r. Cause: GitHub returned 503: Service Unavailable",
  `${AGENT_GH_TOKEN_MINT_FAILED_MARKER} could not mint a GitHub token ` +
  "scoped to o/r. Cause: GitHub returned 422: There is at least one " +
  "repository that does not exist or is not accessible to the parent " +
  "installation.",
  // Issue #5879 review — production classifies the refusal behind the
  // orchestrator's prefixes, so those forms must classify identically.
  `Claude execution failed: ${AGENT_GH_TOKEN_MINT_FAILED_MARKER} ${MINT_CAUSE}`,
  `Claude execution failed: executor call failed after 1 attempt(s): ` +
  `${AGENT_GH_TOKEN_MINT_FAILED_MARKER} ${MINT_CAUSE}`,
];

Deno.test("AGENT_GH_TOKEN_MINT_FAILED_MARKER - a refused mint is internal_error, not the rate limit or timeout its quoted cause names (Issue #5879)", () => {
  assertEquals(workerGateCategoryOf(AGENT_GH_TOKEN_MINT_FAILED_MARKER), null);
  for (const reason of MINT_REFUSALS()) {
    assertEquals(detectFailureCategory(reason), "internal_error", reason);
  }
  // Control: the same quoted cause without the worker-written marker is
  // classified by the free-text rules.
  assertEquals(detectFailureCategory(MINT_CAUSE), "timeout");
});

Deno.test("AGENT_GH_TOKEN_MINT_FAILED_MARKER - a refused mint is retried in-process and never recorded as a workflow-scope refusal (Issue #5879)", async () => {
  for (const reason of MINT_REFUSALS()) {
    const decision = classifyCodingFailure(reason);
    assertEquals(decision.category, "internal_error", reason);
    // `token-scope` is what records the 30-day per-host workflow-scope
    // refusal and feeds the fleet park (run_core_production_deps.ts).
    assert(decision.failureClass !== "token-scope", reason);
    // The quoted secondary rate limit cannot steer it to a laddered class.
    assertEquals(decision.failureClass, "worker-crash", reason);
    assertEquals(decision.disposition, "transient", reason);
    const plan = planCodingFailure({
      success: false,
      expectedSkip: false,
      reason,
    });
    assert(plan.decision?.failureClass !== "token-scope", reason);
    assertEquals(plan.applyLadder, false, reason);
    // A transient cause (5xx, timeout) gets the bounded in-process retry.
    const phaseState = state();
    assertEquals(
      await shouldRetryInfrastructureFailure(
        "execute",
        reason,
        phaseState,
        logger,
        { backoffMs: 0 },
      ),
      true,
      reason,
    );
    assertEquals(phaseState.infraRetryCounts?.execute, 1, reason);
  }
  // Control: a real workflow-scope refusal is still never retried in-process.
  assertEquals(
    await shouldRetryInfrastructureFailure(
      "completion",
      "x",
      state(),
      logger,
      { backoffMs: 0, category: "token_scope" },
    ),
    false,
  );
});

const { MIXED_VERIFICATION_REJECTED_MARKER } = failureDiagnosis;

Deno.test("Issue #5973: isolation refusal quotes cannot charge the coding ladder or select a different infrastructure cause", async () => {
  const marker = failureDiagnosis.PROVIDER_ISOLATION_FAILED_MARKER;
  for (const quote of QUOTES_UNDER_TEST) {
    for (
      const prefix of [
        "",
        "Claude execution failed: ",
        "Claude execution failed: executor call failed after 1 attempt(s): ",
      ]
    ) {
      const reason = `${prefix}${marker} ${quote}`;
      assertEquals(detectFailureCategory(reason), "internal_error");
      assertEquals(detectHostFault(reason), null);
      const decision = classifyCodingFailure(reason);
      assertEquals(decision.failureClass, "worker-crash");
      assertEquals(
        planCodingFailure({ success: false, expectedSkip: false, reason })
          .applyLadder,
        false,
      );
    }
  }
  assertEquals(
    await shouldRetryInfrastructureFailure(
      "execute",
      `${marker} Operation not permitted`,
      state(),
      logger,
      { backoffMs: 0 },
    ),
    true,
  );
  const matchesRefusal = failureDiagnosis.isProviderIsolationFailure;
  assertEquals(matchesRefusal(`quoted ${marker}`), false);
  assertEquals(
    matchesRefusal(
      `Claude execution failed: untrusted_role call failed after 1 attempt(s): ${marker}`,
    ),
    false,
  );
  assertEquals(
    matchesRefusal(
      `Claude execution failed: manager call failed after 1 attempt(s): ${marker}`,
    ),
    true,
  );
  assertEquals(
    matchesRefusal(
      `Claude execution failed: executor call failed after ${
        "1".repeat(100_000)
      } attempt(s): ${marker}`,
    ),
    false,
  );
});

Deno.test("MIXED_VERIFICATION_REJECTED_MARKER - a rejected intake is internal_error, not the category its quoted cause names (Issue #5971)", () => {
  // Deliberately not registered: it is not an agent outcome.
  assertEquals(workerGateCategoryOf(MIXED_VERIFICATION_REJECTED_MARKER), null);
  for (const quote of QUOTES_UNDER_TEST) {
    const reason = `${MIXED_VERIFICATION_REJECTED_MARKER} ${quote}`;
    assertEquals(detectFailureCategory(reason), "internal_error", quote);
  }
  // The quoted rate limit and timeout do not steer the run classification.
  for (const quote of [RATE_LIMIT_QUOTE, TIMEOUT_QUOTE]) {
    const reason = `${MIXED_VERIFICATION_REJECTED_MARKER} ${quote}`;
    assertEquals(
      classifyRunFailure("internal_error", reason, true).failureClass,
      classifyRunFailure("internal_error", "x", true).failureClass,
      quote,
    );
  }
  // Quoted text that the message rules would otherwise read as a disk-full or
  // secondary rate limit still classifies as a worker-side refusal.
  const ENOSPC_QUOTE =
    'reused evidence successor #9 lacks "disk full: ENOSPC no space left on device"';
  const SECONDARY_QUOTE =
    'gh said "You have exceeded a secondary rate limit" for successor #9';
  for (const quote of [ENOSPC_QUOTE, SECONDARY_QUOTE]) {
    assertEquals(
      classifyRunFailure(
        "internal_error",
        `${MIXED_VERIFICATION_REJECTED_MARKER} ${quote}`,
        true,
      ).failureClass,
      "worker-crash",
      quote,
    );
  }
  // Control: without the marker the same text is read by the message rules.
  assertEquals(
    classifyRunFailure("internal_error", ENOSPC_QUOTE, true).failureClass,
    "disk-full",
  );
  // Control: the same quotation without the worker-written marker is read by
  // the free-text rules.
  assertEquals(detectFailureCategory(RATE_LIMIT_QUOTE), "rate_limit");
  assertEquals(detectFailureCategory(TIMEOUT_QUOTE), "timeout");
});

Deno.test("WORKER_GATE_MARKERS - markers and categories are distinct, and no marker is a prefix of another (Issue #3735)", () => {
  const markers = WORKER_GATE_MARKERS.map((entry) => entry.marker);
  const categories = WORKER_GATE_MARKERS.map((entry) => entry.category);
  assertEquals(new Set(markers).size, markers.length);
  assertEquals(new Set(categories).size, categories.length);
  for (const a of markers) {
    for (const b of markers) {
      if (a !== b) {
        assertEquals(b.startsWith(a), false, `${a} prefixes ${b}`);
      }
    }
  }
});

Deno.test("isWorkerGateFailureRecord - a non-gate record quoting a gate category line further down is not a gate record (Issue #3735)", () => {
  const body = "## Automated Processing Failed (First Attempt)\n\n" +
    "**Category:** `timeout`\n\n### Error Output\n" +
    "> **Category:** `pre-push-gate`";
  assertEquals(isWorkerGateFailureRecord(body), false);
});

Deno.test("isWorkerGateFailureRecord - a record whose head Category line is timeout is not a gate record (Issue #3735)", () => {
  const body =
    "## Automated Processing Failed (Second Attempt - Permanently Failed)\n\n" +
    "**Category:** `timeout`\n\n### Error Output\n> the check timed out";
  assertEquals(isWorkerGateFailureRecord(body), false);
});

Deno.test("isWorkerGateFailureRecord - a registered gate category in the head line is a gate record (Issue #3735)", () => {
  for (const entry of WORKER_GATE_MARKERS) {
    const body = `## Automated Processing Failed (First Attempt)\n\n` +
      `**Category:** \`${getFailureCategoryDisplay(entry.category)}\``;
    assertEquals(isWorkerGateFailureRecord(body), true, entry.category);
  }
});

Deno.test("isWorkerGateFailureRecord - a raw marked reason with no posted heading and Category head is not a gate record (Issue #3735)", () => {
  // The marker opens the raw reason, but nothing posts it as a failure record:
  // there is no `## …` heading and no `**Category:**` head line.
  const first = WORKER_GATE_MARKERS[0];
  assert(first !== undefined, "the registry has at least one gate");
  assertEquals(isWorkerGateFailureRecord(`${first.marker}: x`), false);
  assertEquals(isWorkerGateFailureRecord(""), false);
});
