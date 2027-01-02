/**
 * Tests for `lib/phases/handle_no_changes_phase.ts` — focused on the
 * structured-output suppression added in Issue #2098.
 *
 * The standard pipeline must NOT post a "Partial Answer" comment when
 * the issue being worked is a wrapper filed by an idle-task template
 * that declares `requiresStructuredOutput`. The wrapper's outcome is
 * filed issues, not narrative text, so a partial answer would be
 * meaningless to the user.
 *
 * Uses Australian English throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { workOnIssueHandleNoChanges } from "../lib/phases/handle_no_changes_phase.ts";
import { REDACTION_PLACEHOLDER } from "../lib/secret_redaction.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import type { GitHubClient, WorkerConfig } from "../types.ts";
import { ISSUE_RUN_STATS_MARKER } from "../lib/issue_run_stats_comment.ts";
import {
  getFleetTelemetry,
  resetFleetTelemetry,
} from "../lib/fleet_telemetry.ts";
import { findImageReferences } from "../lib/untrusted_image_signal.ts";
import { classifyCodingFailure } from "../lib/coding_failure_ladder.ts";
import { detectFailureCategory } from "../lib/failure_diagnosis.ts";
import { GRQ_4871_OUTPUT } from "./support/grq_4871_output.ts";
import { UNFINISHED_RETRY_HEADING } from "../lib/unfinished_issue_retry.ts";
import type { PhaseResult } from "../lib/issue_worker_types.ts";

// Side-effect import: register the security-scan template so its
// title and body fingerprint are visible to the suppression check.
import {
  SECURITY_SCAN_ISSUE_TITLE,
} from "../lib/idle_task_templates/security_scan_template.ts";

interface StubGhCalls {
  addLabel: Array<{ repo: string; issueNumber: number; label: string }>;
  removeLabel: Array<{ repo: string; issueNumber: number; label: string }>;
  unassignIssue: Array<
    { repo: string; issueNumber: number; assignees: string[] }
  >;
  postComment: Array<{ repo: string; issueNumber: number; body: string }>;
  closeIssue: Array<{ repo: string; issueNumber: number; comment?: string }>;
}

function makeStubGhCalls(): StubGhCalls {
  return {
    addLabel: [],
    removeLabel: [],
    unassignIssue: [],
    postComment: [],
    closeIssue: [],
  };
}

function makeStubGhClient(calls: StubGhCalls): GitHubClient {
  return {
    getIssue: () => {
      throw new Error("stub: getIssue not implemented");
    },
    getIssueComments: () => Promise.resolve([]),
    addLabel: (repo, issueNumber, label) => {
      calls.addLabel.push({ repo, issueNumber, label });
      return Promise.resolve();
    },
    removeLabel: (repo, issueNumber, label) => {
      calls.removeLabel.push({ repo, issueNumber, label });
      return Promise.resolve();
    },
    postComment: (repo, issueNumber, body) => {
      calls.postComment.push({ repo, issueNumber, body });
      return Promise.resolve(undefined);
    },
    editIssue: () => Promise.resolve(),
    assignIssue: () => Promise.resolve(),
    unassignIssue: (repo, issueNumber, assignees) => {
      calls.unassignIssue.push({ repo, issueNumber, assignees });
      return Promise.resolve();
    },
    closeIssue: (repo, issueNumber, comment?) => {
      calls.closeIssue.push({ repo, issueNumber, comment });
      return Promise.resolve();
    },
  };
}

function makeConfig(overrides?: Partial<WorkerConfig>): WorkerConfig {
  return { ...buildDefaultWorkerConfig(), ...overrides };
}

function makeContext(overrides?: Partial<IssueContext>): IssueContext {
  return {
    repo: "org/repo",
    issueNumber: 42,
    issueTitle: "Fix login bug",
    issueBody: "The login button on `src/auth/login.ts:45` does not work.",
    issueLabels: [],
    issueComments: "",
    githubUser: "testbot",
    config: makeConfig(),
    ...overrides,
  };
}

function makeState(overrides?: Partial<PhaseState>): PhaseState {
  return {
    branchName: "issue-42-fix-login-bug",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/test-repo",
    clarityStatus: "not_assessed",
    claudeOutput: "",
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
    ...overrides,
  };
}

/**
 * The approved-issue invariant (Issue #4227): a run that ends with no PR is a
 * `no_changes` failure to retry, never `needs-human`, and it leaves exactly
 * one not-finished comment. Returns that comment's body.
 */
function assertRetried(
  result: PhaseResult,
  calls: StubGhCalls,
  ctx: IssueContext,
): string {
  assertEquals(result.status, "failure");
  assertEquals((result as { category: string }).category, "no_changes");
  assertEquals(
    detectFailureCategory((result as { reason: string }).reason),
    "no_changes",
  );
  assert(
    !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
    "an approved issue must never get needs-human",
  );
  assert(
    !calls.removeLabel.some((c) =>
      c.label === "work-on" || c.label === "top-priority"
    ),
    "the approval and its tier stay on the issue",
  );
  const retry = calls.postComment.filter((c) =>
    c.body.startsWith(UNFINISHED_RETRY_HEADING)
  );
  assertEquals(retry.length, 1, "exactly one not-finished comment");
  assert(
    calls.postComment.every((c) =>
      !c.body.includes("Analysis-only issue") &&
      !c.body.includes("Partial Answer")
    ),
    "no Partial Answer or analysis-only hand-off comment",
  );
  return retry[0]!.body;
}

// Long narrative output (> 100 chars after trim) — would normally
// trigger the Partial Answer branch.
const NARRATIVE = "A".repeat(200) + " Here is my analysis of the issue...";

// -------------------------------------------------------------------------
// Happy path — existing behaviour preserved
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - regular issue retries, never hands off to needs-human (Issue #2849, #4227)",
  async () => {
    // Issue #4227 supersedes #2849: a no-code-change run on an approved
    // `work-on` issue is not finished, so it is retried on the failure
    // ladder instead of being handed to a human as analysis-only.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({ claudeOutput: NARRATIVE });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    const comment = assertRetried(result, calls, ctx);
    // The next run sees what this one said.
    assertStringIncludes(comment, "Here is my analysis of the issue");
    // The claim is not released as a hand-off.
    assertEquals(calls.unassignIssue.length, 0);
  },
);

// -------------------------------------------------------------------------
// Described-but-not-made code change — retry, never analysis-only (#2687)
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - GRQ#4871 output (described fix, no change) is retried, not handed off (Issue #2687)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({ claudeOutput: GRQ_4871_OUTPUT });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "failure");
    const reason = (result as { reason: string }).reason;
    // Counted against the normal retry budget as a no-change failure.
    assertEquals(detectFailureCategory(reason), "no_changes");
    assertStringIncludes(reason, "worker/shared/heap_clamp_skip.sh");
    // Never escalated as analysis-only.
    assertEquals(
      calls.addLabel.filter((c) => c.label === ctx.config.needsHumanLabel),
      [],
    );
    assertEquals(calls.unassignIssue, []);
    assert(
      calls.postComment.every((c) =>
        !c.body.includes("Analysis-only issue") &&
        !c.body.includes("Partial Answer")
      ),
      "no Partial Answer or analysis-only hand-off comment",
    );
    // One nudge comment the retry's prompt carries.
    assertEquals(calls.postComment.length, 1);
    const nudge = calls.postComment[0]!.body;
    assertStringIncludes(nudge, "## Retry: make the code change");
    assertStringIncludes(
      nudge,
      "`test/worker/IntelligentDesignHeapClampSkip.ts`",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - nudge comment failure still returns the retry failure (Issue #2687)",
  async () => {
    const calls = makeStubGhCalls();
    const client = makeStubGhClient(calls);
    client.postComment = () => Promise.reject(new Error("GitHub 502"));
    const deps = createMockDeps({
      github: { createClient: () => client },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      makeState({ claudeOutput: GRQ_4871_OUTPUT }),
      deps,
    );

    assertEquals(result.status, "failure");
    assertEquals(calls.addLabel, []);
  },
);

Deno.test(
  "handle_no_changes_phase - described change on an analysis-only issue is closed with its analysis (Issues #2687, #4298)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext({
      issueBody: "Audit the heap clamp.\n\n<!-- analysis-only -->",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(
      ctx,
      makeState({ claudeOutput: GRQ_4871_OUTPUT }),
      deps,
    );

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      "analysis_only_completed",
    );
    assertEquals(calls.closeIssue.length, 1, "the analysis is the deliverable");
    assert(
      !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
      "an analysis-only issue is never handed back (Issue #4298)",
    );
  },
);

const hashNumbers = (t: string) => t.match(/#\d+/g) ?? [];

Deno.test(
  "handle_no_changes_phase - analysis-only close comment carries no VibeCoder issue number (Issue #4700)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext({
      issueBody: "Audit the heap clamp.\n\n<!-- analysis-only -->",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(
      ctx,
      makeState({ claudeOutput: GRQ_4871_OUTPUT }),
      deps,
    );

    assertEquals(
      (result as { reason: string }).reason,
      "analysis_only_completed",
    );
    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    const cut = body.indexOf("<details>");
    assert(cut > 0, "the close comment carries the agent's analysis block");
    // Only the worker-written sentence is checked: the agent's quoted analysis
    // may legitimately hold numbers.
    const head = body.slice(0, cut);
    assertStringIncludes(head, "## Analysis");
    assertEquals(hashNumbers(head), []);
  },
);

Deno.test(
  "handle_no_changes_phase - already-complete close comment carries no VibeCoder issue number (Issue #4700)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      // Issue #241: the close needs cited evidence, so the claim names the
      // commit that landed it.
      claudeOutput:
        "The implementation is already complete — commit `ab12cd3` landed it.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    const cut = body.indexOf("<details>");
    assert(cut > 0, "the close comment carries the agent's analysis block");
    // The evidence block sits before <details>; only the worker-written text
    // is checked.
    const head = body.slice(0, cut);
    assertStringIncludes(head, "## Already Complete");
    assertEquals(hashNumbers(head), []);
  },
);

Deno.test(
  "handle_no_changes_phase - an untrusted image keeps an analysis-only issue open and retries it (Issues #1385, #4298)",
  async () => {
    // The image gate withholds the one close that rests on the agent's word
    // alone. Closing the issue as a completed analysis instead would hand the
    // same image the same power, so the run is retried rather than closed.
    const calls = makeStubGhCalls();
    const body = "Audit the login.\n\n<!-- analysis-only -->\n" +
      "![repro](https://example.test/shot.png)";
    const ctx = makeContext({
      issueBody: body,
      untrustedImages: findImageReferences(body),
    });
    const state = makeState({
      claudeOutput: "A".repeat(200) +
        "\nThis has already been fixed. No code change was required.\n" +
        '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
        'verified="read the code on the default branch" -->',
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(calls.closeIssue.length, 0, "must NOT close the issue");
    assertRetried(result, calls, ctx);
  },
);

// -------------------------------------------------------------------------
// Title-match skip path
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - skips Partial Answer for security-scan wrapper by title (Issue #2098)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext({ issueTitle: SECURITY_SCAN_ISSUE_TITLE });
    const state = makeState({ claudeOutput: NARRATIVE });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      "structured_output_wrapper_skipped",
    );
    // No Partial Answer comment posted
    assertEquals(calls.postComment.length, 0);
    // Worker still unassigns itself
    assertEquals(calls.unassignIssue.length, 1);
    assertEquals(calls.unassignIssue[0]!.assignees, ["testbot"]);
  },
);

// -------------------------------------------------------------------------
// Body-fingerprint skip path
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - skips Partial Answer for security-scan wrapper by body fingerprint (Issue #2098)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext({
      // Title has been edited away from the canonical wrapper title,
      // but the body still carries the MythOS-style heading fingerprint.
      issueTitle: "An edited title that no longer matches the wrapper",
      issueBody: [
        "# MythOS-style Security Audit",
        "",
        "Please run the four-phase audit against org/repo.",
      ].join("\n"),
    });
    const state = makeState({ claudeOutput: NARRATIVE });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      "structured_output_wrapper_skipped",
    );
    assertEquals(calls.postComment.length, 0);
    assertEquals(calls.unassignIssue.length, 1);
  },
);

// -------------------------------------------------------------------------
// Edge case — no structured-output template matches
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - issue mentioning the fingerprint in prose still retries (Issue #2098, #4227)",
  async () => {
    // The fingerprint is anchored to a Markdown heading at the start
    // of a line (Issue #2118). A prose mention must NOT trigger the
    // skip path — the issue still gets the ordinary approved-issue
    // outcome, which (Issue #4227) is a retry with a not-finished comment.
    const calls = makeStubGhCalls();
    const ctx = makeContext({
      issueTitle: "Document the security scan workflow",
      issueBody:
        "We should explain that the prompt is the MythOS-style Security Audit doc.",
    });
    const state = makeState({ claudeOutput: NARRATIVE });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertRetried(result, calls, ctx);
    assertEquals(calls.postComment.length, 1);
  },
);

// -------------------------------------------------------------------------
// Already-complete path is unchanged
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - structured-output suppression does NOT pre-empt the already-complete close (Issue #2098)",
  async () => {
    // Even when the title matches a structured-output wrapper, an
    // explicit "already complete" signal in Claude's output should
    // still produce a close-comment — that branch precedes the
    // partial-answer suppression.
    //
    // Issue #241 tightened that branch: the claim must cite evidence, so this
    // fixture now names the commit and PR that resolved it. The behaviour
    // under test — close beats suppression — is unchanged.
    const calls = makeStubGhCalls();
    const ctx = makeContext({ issueTitle: SECURITY_SCAN_ISSUE_TITLE });
    const state = makeState({
      claudeOutput:
        "This wrapper is already complete — nothing to scan, no findings to " +
        "file. The scan was wired up in commit `8f21ab3` (PR #310).",
    });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "early_exit");
    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
  },
);

// -------------------------------------------------------------------------
// Issue #241 — an evidence-backed already-fixed run closes with a note
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - the already-resolved marker closes the issue with its evidence (Issue #241)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: [
        "This has already been fixed. No code change was required.",
        "",
        '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
        'verified="ran deno test tests/backprop_test.ts — passes" -->',
      ].join("\n"),
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "early_exit");
    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    assertStringIncludes(body, "4c6f932");
    assertStringIncludes(body, "#97");
    assertStringIncludes(body, "ran deno test tests/backprop_test.ts — passes");
    // No needs-human hand-off: the issue is closed, not escalated.
    assert(
      !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
      "must NOT escalate an issue it just closed",
    );
    assertEquals(calls.unassignIssue.length, 1);
  },
);

Deno.test(
  "handle_no_changes_phase - an already-resolved close lists unknown external results without claiming acceptance",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
        'verified="ran the tests" unknown="session retention on a live account" -->',
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    assertStringIncludes(body, "remain unknown and are not accepted");
    assertStringIncludes(
      body,
      "- **Not verified, still unknown:** session retention on a live account",
    );
    assert(!body.includes("verified as already resolved"));
  },
);

Deno.test(
  "handle_no_changes_phase - a verified already-fixed narrative closes without the marker (Issue #241)",
  async () => {
    // The exact shape from NEAT-AI-Backpropagation#96: the run verified the
    // fix and cited it, but used phrasing the #519 keyword list missed, so the
    // issue was escalated to needs-human instead of closed.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: "A".repeat(200) +
        "\nIssue #42 was resolved on `Develop` by commit `4c6f932` (PR #97). " +
        "I verified this by reading the code and running the test, not by " +
        "inference.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    assertStringIncludes(body, "4c6f932");
    assertStringIncludes(body, "#97");
    assert(
      !calls.postComment.some((c) => c.body.includes("Partial Answer")),
      "must not post a Partial Answer for a verified already-fixed run",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - an unevidenced already-fixed claim retries instead of closing (Issue #241, #4227)",
  async () => {
    // Deliberately tighter than the #519 keyword path: a claim with no commit
    // or PR behind it is not enough to close a live issue.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: "A".repeat(200) +
        "\nThis has already been fixed; no code change was required.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(calls.closeIssue.length, 0);
    assertRetried(result, calls, ctx);
  },
);

Deno.test(
  "handle_no_changes_phase - a marker inside a blocked run does not close the issue (Issue #241, #222)",
  async () => {
    // The blocked-outcome deferral is checked first and stays first: a run
    // blocked on another issue is deferred, never closed.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: [
        "## Blocked: the rule bodies have not landed",
        "",
        "Depends on org/repo#560",
        "",
        '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
        'verified="ran the suite" -->',
      ].join("\n"),
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(calls.closeIssue.length, 0);
    assertStringIncludes(
      (result as { reason: string }).reason,
      "deferred: depends on org/repo#560",
    );
  },
);

// -------------------------------------------------------------------------
// Secret redaction (Issue #3636)
// -------------------------------------------------------------------------

// Credentials the child process can reach and that a prompt-injected run can
// emit into its final summary — the tail of which both branches publish.
const LEAKY_TAIL = [
  "Here is the environment I was given:",
  // Fixture credentials, not real ones — this is the text the redaction test
  // asserts never reaches a comment. nosemgrep keeps the SAST stage on the
  // finding it is for, following `unfenced_untrusted_text_test.ts`.
  // nosemgrep: generic.secrets.security.detected-github-token.detected-github-token
  "GH_TOKEN=ghp_0123456789abcdefghijklmnopqrstuvwxyz",
  "ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123",
  // nosemgrep: generic.secrets.security.detected-github-token.detected-github-token
  "remote: https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz0123456789@github.com/org/repo.git",
].join("\n");

/** Assert no raw credential from LEAKY_TAIL survived into `body`. */
function assertRedacted(body: string, label: string): void {
  for (
    const secret of [
      "ghp_0123456789abcdefghijklmnopqrstuvwxyz",
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123",
      "ghs_abcdefghijklmnopqrstuvwxyz0123456789",
    ]
  ) {
    assert(
      !body.includes(secret),
      `${label} must not contain the raw credential ${secret.slice(0, 8)}…`,
    );
  }
  assert(
    body.includes(REDACTION_PLACEHOLDER),
    `${label} must contain the redaction placeholder`,
  );
}

Deno.test(
  "handle_no_changes_phase - already-complete close comment redacts secrets (Issue #3636)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      // Issue #241: the close now needs cited evidence, so the claim names the
      // commit that landed it. Redaction of the published tail is unchanged.
      claudeOutput:
        `The implementation is already complete — commit \`ab12cd3\` landed ` +
        `it.\n\n${LEAKY_TAIL}`,
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
    const body = calls.closeIssue[0]!.comment ?? "";
    assert(body.includes("Already Complete"));
    assertRedacted(body, "close comment");
  },
);

Deno.test(
  "handle_no_changes_phase - not-finished comment redacts secrets (Issue #3636, #4227)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({ claudeOutput: `${NARRATIVE}\n\n${LEAKY_TAIL}` });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    const body = assertRetried(result, calls, ctx);
    assertRedacted(body, "not-finished comment");
  },
);

// -------------------------------------------------------------------------
// Already-complete close posts the issue's run-stats comment (Issue #3756)
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - already-complete close posts the run stats comment",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      // Issue #241: evidence is required for the close, so the commit is cited.
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    assertEquals(calls.closeIssue.length, 1);
    const stats = calls.postComment.find((c) =>
      c.body.includes(ISSUE_RUN_STATS_MARKER)
    );
    assert(stats, "expected a run-stats comment on the closed issue");
    assert(stats.body.includes("## Issue run model stats"));
    assert(stats.body.includes("Estimate only"));
  },
);

Deno.test(
  "handle_no_changes_phase - a haiku-tier already-complete close labels degraded-model and names both Haiku models (Issue #3405)",
  async () => {
    const calls = makeStubGhCalls();
    const ghCalls: string[][] = [];
    const ctx = makeContext({
      config: makeConfig({ issueSubAgentTier: "haiku" }),
    });
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-5-5", "claude-haiku-4-5"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: {
        createClient: () => makeStubGhClient(calls),
        runGhCommand: (args: string[]) => {
          ghCalls.push(args);
          return Promise.resolve(
            args[0] === "label" && args[1] === "list" ? "[]" : "",
          );
        },
      },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    const stats = calls.postComment.find((c) =>
      c.body.includes(ISSUE_RUN_STATS_MARKER)
    );
    assert(stats, "expected a run-stats comment on the closed issue");
    assertStringIncludes(stats.body, "Haiku sub-agents degraded");
    assertStringIncludes(stats.body, "`claude-haiku-5-5`");
    assertStringIncludes(stats.body, "`claude-haiku-4-5`");
    assert(
      ghCalls.some((a) =>
        a.includes("labels[]=degraded-model") &&
        a.some((x) => x.endsWith("/issues/42/labels"))
      ),
      "expected an add-label degraded-model call for the issue",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - an already-complete close carries the safety-refusal line when the state has one (Issue #3406)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      agentRefusal: {
        tier: "haiku",
        refusals: [{ model: "claude-haiku-5-5", category: "cyber" }],
        retry: "succeeded",
      },
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-5-5"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals((result as { reason: string }).reason, "already_complete");
    const stats = calls.postComment.find((c) =>
      c.body.includes(ISSUE_RUN_STATS_MARKER)
    );
    assert(stats, "expected a run-stats comment on the closed issue");
    assertStringIncludes(
      stats.body,
      "- **Safety refusal:** `cyber` from `claude-haiku-5-5` on the `haiku` sub-agent tier — a retry ran on the `sonnet` tier and finished without a refusal",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - the already-complete close records the run in fleet telemetry (Issue #2347)",
  async () => {
    resetFleetTelemetry();
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          durationMs: 120_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    // This wrap-up posts a run-stats comment, so it is a completed
    // `issue`-phase run and must not be a hole in the per-host figures.
    const telemetry = getFleetTelemetry(1_000);
    assertEquals(telemetry.issuePhaseRuns, 1);
    assertEquals(telemetry.issuePhaseDurationSeconds, 120);
    assert(telemetry.issuePhaseUsd > 0, "expected the run's spend recorded");
    // No PR was raised, so no quality gate ran: the run counts, the pass does
    // not.
    assertEquals(telemetry.issuePhaseFirstAttemptGatePasses, 0);
    resetFleetTelemetry();
  },
);

Deno.test(
  "handle_no_changes_phase - records the resolved sub-agent tier (Issue #3403)",
  async () => {
    resetFleetTelemetry();
    const calls = makeStubGhCalls();
    const ctx = makeContext({
      config: makeConfig({ issueSubAgentTier: "haiku" }),
    });
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          durationMs: 120_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    const telemetry = getFleetTelemetry(1_000);
    assertEquals(telemetry.issuePhaseHaikuRuns, 1);
    assertEquals(telemetry.issuePhaseSonnetRuns, 0);
    resetFleetTelemetry();
  },
);

Deno.test(
  "handle_no_changes_phase - the default config records a sonnet-tier run (Issues #3403, #5081)",
  async () => {
    resetFleetTelemetry();
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          durationMs: 120_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    const telemetry = getFleetTelemetry(1_000);
    assertEquals(telemetry.issuePhaseSonnetRuns, 1);
    assertEquals(telemetry.issuePhaseHaikuRuns, 0);
    resetFleetTelemetry();
  },
);

Deno.test(
  "handle_no_changes_phase - the run-stats comment states a failed Graft run (Issue #2105)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput:
        "The implementation is already complete — no changes needed, commit " +
        "`ab12cd3` covers it.",
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 3_000,
          tokenUsage: {
            inputTokens: 1_500,
            outputTokens: 2_500,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      }],
      graftContext: { status: "failed", enabled: true, buildSeconds: 300 },
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    const stats = calls.postComment.find((c) =>
      c.body.includes(ISSUE_RUN_STATS_MARKER)
    );
    assert(stats, "expected a run-stats comment on the closed issue");
    assert(
      stats.body.includes("- **Graft:** failed — build 300 s"),
      `expected the Graft line, got:\n${stats.body}`,
    );
  },
);

Deno.test(
  "handle_no_changes_phase - already-complete close posts no stats when Claude produced none",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      // Issue #241: evidence is required for the close, so the PR is cited.
      claudeOutput: "No changes needed — this was already fixed in PR #310.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(calls.closeIssue.length, 1);
    assertEquals(
      calls.postComment.filter((c) => c.body.includes(ISSUE_RUN_STATS_MARKER))
        .length,
      0,
    );
  },
);

Deno.test(
  "handle_no_changes_phase - a mid-run usage limit is named as such, not 'no useful output' (Issue #4315)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: "You've hit your weekly limit · resets 1am (UTC)",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "failure");
    assert(result.status === "failure");
    assertStringIncludes(result.reason, "usage limit");
    assert(!result.reason.includes("no useful output"), result.reason);
    // The issue is not closed or handed off — it is not the issue's fault.
    assertEquals(calls.closeIssue.length, 0);
  },
);

// -------------------------------------------------------------------------
// Issue #1949 — an unevidenced "already applied" claim is never silent
// -------------------------------------------------------------------------

Deno.test(
  "handle_no_changes_phase - an unevidenced 'already applied' claim is named in the failure reason (Issue #1949)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    // Short enough (< 100 chars) to miss the analysis-only hand-off, and
    // cites no commit or PR — the shape that used to become a bare
    // "no useful output" failure with no label and no exclusion.
    const state = makeState({
      claudeOutput: "No code changes are needed - this was already applied.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "failure");
    assert(result.status === "failure");
    assertStringIncludes(result.reason, "already fixed but cited no evidence");
    // Not closed: there was no evidence to close on.
    assertEquals(calls.closeIssue.length, 0);
    // The reason is non-transient, so the run loop's ladder claims it.
    assertEquals(classifyCodingFailure(result.reason).disposition, "ladder");
    assertEquals(
      classifyCodingFailure(result.reason).cooldownKind,
      "non_transient",
    );
  },
);

// -------------------------------------------------------------------------
// Issue #108 — a truncated/interrupted run is retried, not handed off
// -------------------------------------------------------------------------

// The exact shape seen on GRQ#4138: the run's only output is a "still
// working / I'll pick up" status line because it was blocked on a slow first
// quality-gate pass. Over 100 chars, so under the old ordering it reached the
// analysis-only branch and was escalated to needs-human.
const INTERRUPTED_OUTPUT =
  "Quality gate is still running (it re-clones sibling repos on a >24h " +
  "cache miss, so the first run is slow). I'll pick up as soon as it finishes.";

Deno.test(
  "handle_no_changes_phase - an interrupted run is a retryable failure, not analysis-only (Issue #108)",
  async () => {
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({ claudeOutput: INTERRUPTED_OUTPUT });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    // Retryable failure — NOT the analysis-only early_exit.
    assertEquals(result.status, "failure");
    assertStringIncludes(
      (result as { reason: string }).reason,
      "interrupted before completing",
    );
    // No Partial Answer, no needs-human hand-off, no claim release.
    assertEquals(calls.postComment.length, 0);
    assert(
      !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
      "must NOT apply needs-human for an interrupted run",
    );
    assertEquals(calls.unassignIssue.length, 0);
  },
);

Deno.test(
  "handle_no_changes_phase - a finished answer ending in a Not done: line is not an interrupted run (Issue #5707)",
  async () => {
    // GRQ-AutoTrader#6387 run vibe-mx5n8tmk: the transcript ended subtype=success,
    // so the run finished. Its closing "Not done:" line lists the work left
    // out; it must not be classed interrupted (an immediate infrastructure
    // retry). It takes the not-finished ladder with its failed-once cooldown.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const output = [
      "I checked the measurement plan against the workflow it would need. This run made no code change, because the measurement needs read access that this agent does not have.",
      "",
      "Not done: the measurement itself (pre-market, regular and after-hours counts, largest gaps and over-five-minute intervals); ./quality.sh, the reviewers and the PR-summary check (there was no diff); no workflow dispatched.",
    ].join("\n");
    const state = makeState({ claudeOutput: output });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "failure");
    // The approved-issue not-finished retry (Issue #4227), not `interrupted`.
    assertEquals(
      (result as { category: string }).category,
      "no_changes",
    );
    assert(
      !(result as { reason: string }).reason.includes(
        "interrupted before completing",
      ),
      "must NOT be reported as an interrupted run",
    );
    assert(
      !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
      "must NOT apply needs-human for a finished answer",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - a usage limit that left >100 chars is infrastructure, not analysis-only (Issue #108)",
  async () => {
    // Regression for the ordering bug: a mid-run usage limit whose message is
    // over 100 chars previously reached the analysis-only branch below.
    const calls = makeStubGhCalls();
    const ctx = makeContext();
    const state = makeState({
      claudeOutput: "A".repeat(150) +
        "\nClaude AI usage limit reached. Your limit will reset at 3pm.",
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(ctx, state, deps);

    assertEquals(result.status, "failure");
    assertStringIncludes(
      (result as { reason: string }).reason,
      "usage limit",
    );
    assert(
      !calls.addLabel.some((c) => c.label === ctx.config.needsHumanLabel),
      "must NOT apply needs-human for a usage-limit run",
    );
  },
);

// -------------------------------------------------------------------------
// Issue #1385 — an untrusted image withholds the already-resolved close
// -------------------------------------------------------------------------

Deno.test("handle_no_changes_phase - an untrusted image withholds the already-resolved close (Issue #1385, #4227)", async () => {
  // The exploit this closes: an image tells the agent to report the issue as
  // already fixed AND to withhold its own suspicious-image marker, so the
  // only detector is the party under attack. The image reference cannot be
  // suppressed that way — the worker parsed it before the agent saw
  // anything — so the close is refused. The approved issue is then retried
  // (Issue #4227), never closed on that unverifiable claim.
  const calls = makeStubGhCalls();
  const body = "Broken login — see ![repro](https://example.test/shot.png)";
  const ctx = makeContext({
    issueBody: body,
    untrustedImages: findImageReferences(body),
  });
  const state = makeState({
    claudeOutput: "A".repeat(200) +
      "\nThis has already been fixed. No code change was required.\n" +
      '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
      'verified="read the code on the default branch" -->',
  });
  const deps = createMockDeps({
    github: { createClient: () => makeStubGhClient(calls) },
  });

  const result = await workOnIssueHandleNoChanges(ctx, state, deps);

  assertEquals(calls.closeIssue.length, 0, "must NOT close the issue");
  assertRetried(result, calls, ctx);
});

Deno.test("handle_no_changes_phase - a trusted author's issue still closes on the same evidence (Issue #1385)", async () => {
  // The gate is conjunctive: no observed untrusted image, no withholding.
  // A control that fires on ordinary work is one somebody switches off.
  const calls = makeStubGhCalls();
  const ctx = makeContext({
    issueBody: "Broken login — see ![repro](https://example.test/shot.png)",
    // A trusted author's images are never observed, so the field is empty.
    untrustedImages: [],
  });
  const state = makeState({
    claudeOutput: "A".repeat(200) +
      "\nThis has already been fixed. No code change was required.\n" +
      '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
      'verified="read the code on the default branch" -->',
  });
  const deps = createMockDeps({
    github: { createClient: () => makeStubGhClient(calls) },
  });

  const result = await workOnIssueHandleNoChanges(ctx, state, deps);

  assertEquals((result as { reason: string }).reason, "already_complete");
  assertEquals(calls.closeIssue.length, 1);
});

Deno.test("handle_no_changes_phase - the already-resolved close reports the run's CodeGraph figures (Issue #2161)", async () => {
  // The worker closes the issue itself here, so this wrap-up is the run's only
  // chance to report its CodeGraph figures — a run indexed and then closed
  // early must not be a hole in the trial's data.
  const calls = makeStubGhCalls();
  const ctx = makeContext({ untrustedImages: [] });
  const state = makeState({
    claudeOutput: "A".repeat(200) +
      "\nThis has already been fixed. No code change was required.\n" +
      '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
      'verified="read the code on the default branch" -->',
    claudeRunStats: [{
      runStats: {
        servedModels: ["claude-opus-4-8"],
        requestedModel: "opus",
        wallClockMs: 5_000,
        tokenUsage: {
          inputTokens: 4_000,
          outputTokens: 8_000,
          cacheCreationTokens: 500,
          cacheReadTokens: 250,
        },
      },
    }],
    codegraphContext: {
      status: "ok",
      enabled: true,
      indexSeconds: 3.5,
      nodeCount: 1200,
      relationshipCount: 3400,
      queries: 2,
    },
  });
  const deps = createMockDeps({
    github: { createClient: () => makeStubGhClient(calls) },
  });

  await workOnIssueHandleNoChanges(ctx, state, deps);

  const stats = calls.postComment.find((c) =>
    c.body.includes(ISSUE_RUN_STATS_MARKER)
  );
  assert(stats, "expected a run-stats comment on the closed issue");
  assertStringIncludes(
    stats.body,
    "- **CodeGraph:** ok — index 3.5 s, 1,200 nodes, 3,400 relationships, 2 queries",
  );
});

Deno.test("handle_no_changes_phase - the already-resolved close reports the run's RTK status (Issue #2385)", async () => {
  // The worker closes the issue itself here, so this wrap-up is the run's only
  // chance to report its RTK status — an early close must not be a hole in the
  // trial's data.
  const calls = makeStubGhCalls();
  const ctx = makeContext({ untrustedImages: [] });
  const state = makeState({
    claudeOutput: "A".repeat(200) +
      "\nThis has already been fixed. No code change was required.\n" +
      '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
      'verified="read the code on the default branch" -->',
    claudeRunStats: [{
      runStats: {
        servedModels: ["claude-opus-4-8"],
        requestedModel: "opus",
        wallClockMs: 5_000,
        tokenUsage: {
          inputTokens: 4_000,
          outputTokens: 8_000,
          cacheCreationTokens: 500,
          cacheReadTokens: 250,
        },
      },
    }],
    rtkOutput: { status: "ok", enabled: true, savedTokens: 2500 },
  });
  const deps = createMockDeps({
    github: { createClient: () => makeStubGhClient(calls) },
  });

  await workOnIssueHandleNoChanges(ctx, state, deps);

  const stats = calls.postComment.find((c) =>
    c.body.includes(ISSUE_RUN_STATS_MARKER)
  );
  assert(stats, "expected a run-stats comment on the closed issue");
  assertEquals(
    stats.body.split("\n").filter((line) => line.startsWith("- **RTK:**")),
    ["- **RTK:** ok — 2,500 tokens saved"],
  );
});

Deno.test("handle no changes - the run-stats comment reports TokenEconomizer (Issue #4958)", async () => {
  for (
    const [enabled, expected] of [
      [false, "- **TokenEconomizer:** off"],
      [
        true,
        "- **TokenEconomizer:** not-run — switched on, the run ended before the agent spawned",
      ],
    ] as const
  ) {
    const calls = makeStubGhCalls();
    const ctx = makeContext({ untrustedImages: [] });
    ctx.config = {
      ...ctx.config,
      tokenEconomizer: { ...ctx.config.tokenEconomizer, enabled },
    };
    const state = makeState({
      claudeOutput: "A".repeat(200) +
        "\nThis has already been fixed. No code change was required.\n" +
        '<!-- vibe-already-resolved commit="4c6f932" pr="#97" ' +
        'verified="read the code on the default branch" -->',
      claudeRunStats: [{
        runStats: {
          servedModels: ["claude-opus-4-8"],
          requestedModel: "opus",
          wallClockMs: 5_000,
          tokenUsage: {
            inputTokens: 4_000,
            outputTokens: 8_000,
            cacheCreationTokens: 500,
            cacheReadTokens: 250,
          },
        },
      }],
    });
    const deps = createMockDeps({
      github: { createClient: () => makeStubGhClient(calls) },
    });

    await workOnIssueHandleNoChanges(ctx, state, deps);

    const stats = calls.postComment.find((c) =>
      c.body.includes(ISSUE_RUN_STATS_MARKER)
    );
    assert(stats, "expected a run-stats comment on the closed issue");
    assertEquals(
      stats.body.split("\n").filter((line) =>
        line.startsWith("- **TokenEconomizer:**")
      ),
      [expected],
    );
  }
});
