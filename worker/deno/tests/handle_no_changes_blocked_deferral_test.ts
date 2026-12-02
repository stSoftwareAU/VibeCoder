/**
 * Regression tests for the blocked-run deferral in the no-changes phase
 * (Issue #222).
 *
 * NEAT-AI-Backpropagation#94: the run correctly found the work blocked on
 * NEAT-AI-core#560, and the handler described that answer as
 * "analysis-only / recommendation-only", escalated it to `needs-human`, and
 * the agent closed the issue as `not planned`. Blocked-shaped output must
 * instead **defer**: issue left open, dependency recorded, no `needs-human`,
 * no closure, and a release comment saying `deferred: depends on owner/repo#N`.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { workOnIssueHandleNoChanges } from "../lib/phases/handle_no_changes_phase.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type {
  IssueContext,
  PhaseResult,
  PhaseState,
} from "../lib/issue_worker_types.ts";
import { UNFINISHED_RETRY_HEADING } from "../lib/unfinished_issue_retry.ts";
import type { GitHubClient, GitHubComment, GitHubIssue } from "../types.ts";
import { extractDependencyReferencesDetailed } from "../lib/issue_dependencies.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import { detectRunInterrupted } from "../lib/claude_executor.ts";
import { detectDescribedCodeChange } from "../lib/described_code_change.ts";
import {
  buildDeferralMarker,
  hasPriorDeferral,
  MAX_UNRECORDED_DEFERRALS,
} from "../lib/blocked_deferral.ts";
import {
  buildImplementationCommentContext,
  IMPLEMENTATION_COMMENT_LIMITS,
} from "../lib/implementation_comments.ts";

const REPO = "stSoftwareAU/NEAT-AI-Backpropagation";
const ISSUE = 94;
const DEP = "stSoftwareAU/NEAT-AI-core#560";

/** The blocked answer the real run produced, in its own shape. */
const BLOCKED_OUTPUT =
  `## Blocked: \`neat_core::creature_validate\` has no rule bodies

\`creature_validate\` in NEAT-AI-core \`Develop\` returns an unconditional
failure until the rule bodies land, so every trained creature would be
rejected. No code change is possible here yet.

Depends on ${DEP}
`;

interface StubCalls {
  addLabel: string[];
  removeLabel: string[];
  postComment: string[];
  editIssue: Array<{ title?: string; body?: string }>;
  closeIssue: number;
  unassignIssue: number;
}

function makeCalls(): StubCalls {
  return {
    addLabel: [],
    removeLabel: [],
    postComment: [],
    editIssue: [],
    closeIssue: 0,
    unassignIssue: 0,
  };
}

/**
 * The approved-issue invariant (Issue #4227): a run that ends with no PR is a
 * `no_changes` failure to retry, never `needs-human`, with exactly one
 * not-finished comment for the next run.
 */
function assertRetried(result: PhaseResult, calls: StubCalls): void {
  assertEquals(result.status, "failure");
  assertEquals((result as { category: string }).category, "no_changes");
  assert(
    !calls.addLabel.includes("needs-human"),
    "an approved issue must never get needs-human",
  );
  assert(
    !calls.removeLabel.includes("work-on") &&
      !calls.removeLabel.includes("top-priority"),
    "the approval and its tier stay on the issue",
  );
  assertEquals(
    calls.postComment.filter((c) => c.startsWith(UNFINISHED_RETRY_HEADING))
      .length,
    1,
    "exactly one not-finished comment",
  );
}

/** A body whose worker record already declares the dependency (the gate holds). */
const RECORDED_BODY = `Original body.\n\nDepends on ${DEP}`;

/** A prior deferral comment carrying the loop-guard marker. */
const PRIOR_DEFERRAL = `## Deferred — blocked on ${DEP}\n\n…\n\n${
  buildDeferralMarker(DEP)
}`;

/**
 * A repeat deferral (Issue #4227): retried on the failure ladder, never
 * deferred again, never closed and never handed to a human.
 */
function assertRepeatRetried(result: PhaseResult, calls: StubCalls): void {
  assertRetried(result, calls);
  assertEquals(calls.closeIssue, 0);
  // No second dependency line, and no second deferral comment.
  assertEquals(calls.editIssue.length, 0);
  assert(
    !calls.postComment.some((c) => c.includes("## Deferred")),
    "a repeat deferral must not post another deferral comment",
  );
}

/** A minimal `GitHubComment`, for feeding `getIssueComments` stubs. */
function comment(id: number, author: string, body: string): GitHubComment {
  return {
    id,
    author,
    body,
    createdAt: "",
    reactions: { thumbsUp: 0, eyes: 0, confused: 0 },
  };
}

/** Optional override returning a specific dependency issue for #560. */
interface DependencyOverride {
  author: string;
  createdAt: string;
  state?: "OPEN" | "CLOSED";
}

function makeClient(
  calls: StubCalls,
  body = "Original body.",
  comments: GitHubComment[] = [],
  dependencyOverride?: DependencyOverride,
  dependencyLookup: "ok" | "throw" = "ok",
): GitHubClient {
  const issue: GitHubIssue = {
    number: ISSUE,
    title: "Validate every trained creature before returning it",
    body,
    labels: ["work-on"],
    author: "human",
    assignees: ["testbot"],
    createdAt: "",
    updatedAt: "",
  };
  return {
    getIssue: (_repo, number) => {
      if (number === ISSUE) return Promise.resolve(issue);
      if (dependencyLookup === "throw") {
        return Promise.reject(new Error("gh: not found"));
      }
      const dep: GitHubIssue = {
        number,
        title: "Dependency issue",
        body: "",
        labels: [],
        author: dependencyOverride?.author ?? "human",
        assignees: [],
        createdAt: dependencyOverride?.createdAt ?? "",
        updatedAt: "",
        ...(dependencyOverride?.state
          ? { state: dependencyOverride.state }
          : {}),
      };
      return Promise.resolve(dep);
    },
    getIssueComments: () => Promise.resolve(comments),
    addLabel: (_r, _i, label) => {
      calls.addLabel.push(label);
      return Promise.resolve();
    },
    removeLabel: (_r, _i, label) => {
      calls.removeLabel.push(label);
      return Promise.resolve();
    },
    postComment: (_r, _i, b) => {
      calls.postComment.push(b);
      return Promise.resolve(undefined);
    },
    editIssue: (_r, _i, updates) => {
      calls.editIssue.push(updates);
      return Promise.resolve();
    },
    assignIssue: () => Promise.resolve(),
    unassignIssue: () => {
      calls.unassignIssue++;
      return Promise.resolve();
    },
    closeIssue: () => {
      calls.closeIssue++;
      return Promise.resolve();
    },
  };
}

function makeContext(overrides?: Partial<IssueContext>): IssueContext {
  return {
    repo: REPO,
    issueNumber: ISSUE,
    issueTitle: "Validate every trained creature before returning it",
    issueBody: "Use `neat_core::creature_validate` on every trained creature.",
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "testbot",
    config: buildDefaultWorkerConfig(),
    ...overrides,
  };
}

function makeState(claudeOutput: string): PhaseState {
  return {
    branchName: "issue-94-validate",
    baseBranch: "Develop",
    defaultBranch: "Develop",
    repoPath: "/tmp/test-repo",
    clarityStatus: "not_assessed",
    claudeOutput,
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
}

Deno.test(
  "handle_no_changes_phase - blocked output defers instead of closing or escalating",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: { createClient: () => makeClient(calls) },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      `deferred: depends on ${DEP}`,
    );

    // The issue is never closed, and never handed to a human.
    assertEquals(calls.closeIssue, 0);
    assertEquals(calls.addLabel, []);
    // The discovery label is left in place — no `work-on` strip.
    assertEquals(calls.removeLabel, []);

    // The dependency is recorded in the form the dependency gate reads.
    assertEquals(calls.editIssue.length, 1);
    const newBody = calls.editIssue[0]?.body ?? "";
    assertStringIncludes(newBody, `Depends on ${DEP}`);
    const refs = extractDependencyReferencesDetailed(newBody);
    assertEquals(refs.length, 1);
    assertEquals(refs[0]?.repo, "stSoftwareAU/NEAT-AI-core");
    assertEquals(refs[0]?.number, 560);

    // One comment: the deferral, quoting the run's own reason — NOT the
    // "looks analysis-only / recommendation-only" hand-off text.
    assertEquals(calls.postComment.length, 1);
    assertStringIncludes(calls.postComment[0]!, "Deferred");
    assertStringIncludes(calls.postComment[0]!, "creature_validate");
    assert(
      !calls.postComment[0]!.includes("analysis-only"),
      "a blocked run must not be described as analysis-only",
    );
    // The comment carries the loop-guard marker naming the dependency.
    assertStringIncludes(calls.postComment[0]!, buildDeferralMarker(DEP));

    // Claim released, with the outcome the release comment states.
    assertEquals(calls.unassignIssue, 1);
    const outcome = (result as { outcome?: { kind: string; summary?: string } })
      .outcome;
    assertEquals(outcome?.kind, "no_pr_expected");
    assertEquals(outcome?.summary, `deferred: depends on ${DEP}`);
  },
);

Deno.test(
  "handle_no_changes_phase - a deployment prerequisite is recorded even when the body already says Depends on #N (Issue #5725)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Verify the fix.\n\nDepends on #20"),
      },
    });

    const output = `## Blocked: the fix is closed but not deployed

The change in #20 has not reached the default branch, so it cannot be
verified here yet.

Requires deployment of #20
`;
    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      makeState(output),
      deps,
    );

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      "deferred: requires deployment of #20",
    );
    const outcome = (result as { outcome?: { kind: string; summary?: string } })
      .outcome;
    assertEquals(outcome?.summary, "deferred: requires deployment of #20");

    assertEquals(calls.editIssue.length, 1);
    const newBody = calls.editIssue[0]?.body ?? "";
    assertEquals(extractDeploymentPrerequisites(newBody), [20]);

    assertEquals(calls.postComment.length, 1);
    assertStringIncludes(calls.postComment[0]!, "Requires deployment of #20");
    assertStringIncludes(calls.postComment[0]!, "reaches the default branch");

    assertEquals(calls.closeIssue, 0);
    assertEquals(calls.addLabel, []);
  },
);

Deno.test(
  "handle_no_changes_phase - a blocked run is never treated as already complete",
  async () => {
    // The completion indicators ("no changes needed") appear in plenty of
    // blocked answers; the deferral must win, because closing is the one
    // outcome the next scan cannot undo.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: { createClient: () => makeClient(calls) },
    });

    const output = `## Blocked: upstream validation is unimplemented

No changes needed here until the rule bodies land.

Depends on ${DEP}
`;
    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      makeState(output),
      deps,
    );

    assertEquals(result.status, "early_exit");
    assertEquals(calls.closeIssue, 0);
    assertEquals(
      (result as { reason: string }).reason,
      `deferred: depends on ${DEP}`,
    );
  },
);

Deno.test(
  "handle_no_changes_phase - a second deferral on the same dependency retries instead of deferring again (Issue #4227)",
  async () => {
    // The gate did not hold (the dependency closed and the run still reports
    // itself blocked), so deferring again would spin a fresh agent run every
    // scan. The repeat is retried on the failure ladder, whose cooldown is
    // the loop guard (Issue #4227) — and is still never closed. The body
    // declares the dependency, so the earlier deferral did reach the gate.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, RECORDED_BODY, [
            comment(1, "testbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertRepeatRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - a deferral marker pasted by a non-fleet commenter does not stop the deferral (Issue #5684)",
  async () => {
    // Anyone who can comment can paste the hidden marker. Only the fleet's
    // own deferrals count, so this is a first deferral, not a repeat.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, RECORDED_BODY, [
            comment(1, "outsider", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertEquals(result.status, "early_exit");
    assertEquals(
      (result as { reason: string }).reason,
      `deferred: depends on ${DEP}`,
    );
    assert(
      !calls.addLabel.includes("needs-human"),
      "an outsider's marker must never park the issue",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - a sibling fleet account's deferral counts as a repeat (Issue #5684)",
  async () => {
    // A fleet runs several accounts: a deferral posted by a sibling listed in
    // fleet_pr_authors is the fleet's own record.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, RECORDED_BODY, [
            comment(1, "siblingbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({
        issueComments: "",
        config: {
          ...buildDefaultWorkerConfig(),
          fleetPrAuthors: ["SiblingBot"],
        },
      }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertRepeatRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - a deferral whose dependency never reached the body is deferred again (Issue #5684)",
  async () => {
    // GRQ-AutoTrader#5636: the first deferral's body edit failed under an
    // exhausted GraphQL quota and only the visibility label landed, so the
    // gate had nothing to hold on and the next scan claimed the issue again.
    // That is not a loop — the deferral is retried.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [
            comment(1, "testbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertEquals(
      (result as { reason: string }).reason,
      `deferred: depends on ${DEP}`,
    );
    assertEquals(calls.editIssue.length, 1);
    assertStringIncludes(calls.editIssue[0]?.body ?? "", `Depends on ${DEP}`);
    assert(!calls.addLabel.includes("needs-human"));
  },
);

Deno.test(
  "handle_no_changes_phase - unrecorded deferrals stop at the cap and take the failure ladder (Issue #5684)",
  async () => {
    // A body edit that keeps failing must not buy an agent run every scan.
    const calls = makeCalls();
    const thread = Array.from(
      { length: MAX_UNRECORDED_DEFERRALS },
      (_, i) => comment(i + 1, "testbot", PRIOR_DEFERRAL),
    );
    const deps = createMockDeps({
      github: {
        createClient: () => makeClient(calls, "Original body.", thread),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertRepeatRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - a blocked answer that reads as unfinished is never classed interrupted (Issue #5684)",
  async () => {
    // GRQ-AutoTrader#5636 run vibe-mx3ncl7q: a finished blocked answer whose
    // heading's "not finished" trips detectRunInterrupted's guess (its closing
    // "Not done:" line no longer does, since Issue #5707). The repeat is not
    // deferred again, so the run must take the failure ladder — never
    // `interrupted`, which retries at once and reports the host as faulty —
    // and must not be nudged to implement the code it cites.
    const output =
      `## Blocked: retiring the setting is not finished — on hold until the backtest re-run finishes

I made no code changes. The owner asked to hold this until the study is
re-run; the setting is still read in \`crates/policy/src/trim.rs:86-98\`.

Not done: no deprecation, schema change, policy migration or parity replay. With no diff, I ran no tests or quality gate and opened no PR.

Depends on ${DEP}
`;
    assert(detectRunInterrupted(output), "the fixture must trip the guess");
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, RECORDED_BODY, [
            comment(1, "testbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(output),
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.closeIssue, 0);
  },
);

Deno.test(
  "handle_no_changes_phase - a blocked repeat on an analysis-only issue is retried, never closed (Issue #5684)",
  async () => {
    // An analysis-only issue is closed with its analysis (#4298), but a
    // blocked answer is not an analysis: the work is on hold, so the repeat
    // takes the failure ladder and the issue stays open.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, `<!-- analysis-only -->\n\n${RECORDED_BODY}`, [
            comment(1, "testbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({
        issueComments: "",
        issueBody: "<!-- analysis-only -->\n\nReport on the creature rules.",
      }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertRepeatRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - a blocked repeat that names the code it would change is not nudged to change it (Issue #5684)",
  async () => {
    // A blocked answer cites the code it would change once the dependency
    // closes. Telling the next run to "make the code change" would push it
    // past a block the owner put in place.
    const output =
      `## Blocked: \`neat_core::creature_validate\` has no rule bodies

Once ${DEP} closes, update \`src/train/validate.rs\` to call it.

Depends on ${DEP}
`;
    assert(
      detectDescribedCodeChange(output).described,
      "the fixture must read as a described code change",
    );
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, RECORDED_BODY, [
            comment(1, "testbot", PRIOR_DEFERRAL),
          ]),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(output),
      deps,
    );

    assertRepeatRetried(result, calls);
    assert(
      !calls.postComment.some((c) =>
        c.includes("## Retry: make the code change")
      ),
      "a blocked answer must not be nudged to implement the held work",
    );
  },
);

Deno.test(
  "handle_no_changes_phase - Issue #2936: a prior deferral dropped by the " +
    "prompt budget is still found on the full thread",
  async () => {
    // Thread: one old fleet deferral comment, then enough human traffic to
    // blow the implementation prompt's comment budget and drop the marker
    // from the blob the phase used to check.
    const priorComment = comment(
      1,
      "testbot",
      `## Deferred — blocked on ${DEP}\n\n…\n\n${buildDeferralMarker(DEP)}`,
    );
    const flood: GitHubComment[] = [];
    for (let i = 0; i < IMPLEMENTATION_COMMENT_LIMITS.maxComments + 5; i++) {
      flood.push(comment(100 + i, "human", `Just checking in, #${i}`));
    }
    const thread = [priorComment, ...flood];

    const budgeted = buildImplementationCommentContext(
      thread.map((c) => ({ author: c.author, body: c.body })),
      {
        allowedAuthors: ["human"],
        authorisedCommenters: [],
        workerLogin: "testbot",
      },
    );
    // Prove the budget dropped the marker — the bug this test regresses.
    assert(!hasPriorDeferral(budgeted.issueComments, DEP));

    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () => makeClient(calls, RECORDED_BODY, thread),
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: budgeted.issueComments }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );

    assertRepeatRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - falls back to the budgeted comments when the " +
    "full thread cannot be read",
  async () => {
    const priorComment = `## Deferred — blocked on ${DEP}\n\n…\n\n${
      buildDeferralMarker(DEP)
    }`;
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () => {
          const client = makeClient(calls, RECORDED_BODY);
          return {
            ...client,
            getIssueComments: () => Promise.reject(new Error("boom")),
          };
        },
      },
    });

    // The fallback blob still carries the marker, so the repeat is caught.
    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: priorComment }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );
    assertRetried(result, calls);
  },
);

Deno.test(
  "handle_no_changes_phase - defers when the thread read fails and the " +
    "fallback blob is empty",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () => {
          const client = makeClient(calls);
          return {
            ...client,
            getIssueComments: () => Promise.reject(new Error("boom")),
          };
        },
      },
    });

    const result = await workOnIssueHandleNoChanges(
      makeContext({ issueComments: "" }),
      makeState(BLOCKED_OUTPUT),
      deps,
    );
    assertEquals(
      (result as { reason: string }).reason,
      `deferred: depends on ${DEP}`,
    );
  },
);

Deno.test(
  "handle_no_changes_phase - non-blocked no-change output still retries (Issue #4227)",
  async () => {
    // The deferral must not swallow the ordinary approved-issue outcome.
    const calls = makeCalls();
    const deps = createMockDeps({
      github: { createClient: () => makeClient(calls) },
    });

    const output = "A".repeat(200) +
      " Here is my analysis: nothing here is blocked by anything.";
    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      makeState(output),
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.editIssue.length, 0);
  },
);

// Issue #3146: a no-changes run that names a dependency this run's own fleet
// filed must not defer — that would park the issue on a dependency nothing
// picks up. The approved issue is retried instead (Issue #4227).
Deno.test(
  "handle_no_changes_phase - a self-filed dependency retries instead of deferring (Issue #3146, #4227)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "testbot",
            createdAt: "2026-10-03T10:05:00Z",
            state: "OPEN",
          }),
      },
    });
    const state = makeState(BLOCKED_OUTPUT);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.closeIssue, 0);
    assert(
      !calls.editIssue.some((e) => (e.body ?? "").includes("Depends on")),
      "a self-filed dependency must not be recorded as a real deferral",
    );
  },
);

// A fleet-authored dependency filed before the run started is a real block.
Deno.test(
  "handle_no_changes_phase - a fleet-authored dependency created before this run still defers (Issue #3146)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "testbot",
            createdAt: "2020-01-01T00:00:00Z",
            state: "OPEN",
          }),
      },
    });
    const state = makeState(BLOCKED_OUTPUT);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertEquals(result.status, "early_exit");
    assert(
      (result as { reason: string }).reason.startsWith("deferred: depends on"),
      (result as { reason: string }).reason,
    );
  },
);

// A dependency that cannot be read must still defer on the no-changes path —
// unreadable is not evidence of a self-filed follow-up.
Deno.test(
  "handle_no_changes_phase - an unreadable dependency still defers (Issue #3146)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], undefined, "throw"),
      },
    });
    const state = makeState(BLOCKED_OUTPUT);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertEquals(result.status, "early_exit");
    assert(
      (result as { reason: string }).reason.startsWith("deferred: depends on"),
      (result as { reason: string }).reason,
    );
  },
);

// A non-fleet author (even with a recent `createdAt`) is a real dependency.
Deno.test(
  "handle_no_changes_phase - a non-fleet-authored dependency still defers (Issue #3146)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "human",
            createdAt: "2026-10-03T10:05:00Z",
            state: "OPEN",
          }),
      },
    });
    const state = makeState(BLOCKED_OUTPUT);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertEquals(result.status, "early_exit");
    assert(
      (result as { reason: string }).reason.startsWith("deferred: depends on"),
      (result as { reason: string }).reason,
    );
  },
);

// A self-filed dependency must still exclude the "already resolved" close —
// blocked-shaped output never reads as already resolved (Issue #222), and
// that exclusion must hold here too.
Deno.test(
  "handle_no_changes_phase - a self-filed dependency is never treated as already complete (Issue #3146)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "testbot",
            createdAt: "2026-10-03T10:05:00Z",
            state: "OPEN",
          }),
      },
    });
    // The section also carries evidence — a cited commit and a "was already
    // fixed in" claim — that would read as evidence-backed already-resolved
    // (and close the issue) if the blocked exclusion did not hold here.
    const output = `## Blocked: upstream validation is unimplemented

This was already fixed in commit abc1234, but the follow-up work is still
blocked.

Depends on ${DEP}
`;
    const state = makeState(output);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.closeIssue, 0);
  },
);

// Issue #3146 (review of PR #3159): a self-filed blocked run whose output
// also names a file to change must still take the self-filed path on this
// run, never defer onto the follow-up. Issue #4227: that path retries the
// approved issue rather than handing it to a human.
Deno.test(
  "handle_no_changes_phase - a self-filed dependency retries even when the " +
    "output also describes a code change (Issue #3146, #4227)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "testbot",
            createdAt: "2026-10-03T10:05:00Z",
            state: "OPEN",
          }),
      },
    });
    const output = `## Blocked: needs a product decision

This needs a human product decision before any fix can land. Once that is
decided, update \`src/validate.rs\` to apply the new rule.

Depends on ${DEP}
`;
    const state = makeState(output);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.closeIssue, 0);
    assert(
      !calls.editIssue.some((e) => (e.body ?? "").includes("Depends on")),
      "a self-filed dependency must not be recorded as a real deferral",
    );
  },
);

// Issue #3146 (review of PR #3159): detectRunInterrupted matches ordinary
// blocked wording such as "not finished". That check used to run before the
// self-filed path and return a plain failure, so the next run deferred onto
// the follow-up. The self-filed path still wins (Issue #4227: as a retry).
Deno.test(
  "handle_no_changes_phase - a self-filed dependency retries even when " +
    "the blocked text reads as interrupted (Issue #3146, #4227)",
  async () => {
    const calls = makeCalls();
    const deps = createMockDeps({
      github: {
        createClient: () =>
          makeClient(calls, "Original body.", [], {
            author: "testbot",
            createdAt: "2026-10-03T10:05:00Z",
            state: "OPEN",
          }),
      },
    });
    const output = `## Blocked: needs a product decision

The upstream rule set is not finished. I filed stSoftwareAU/NEAT-AI-core#560.

Depends on ${DEP}
`;
    const state = makeState(output);
    state.runStartTime = Date.parse("2026-10-03T10:00:00Z");

    const result = await workOnIssueHandleNoChanges(
      makeContext(),
      state,
      deps,
    );

    assertRetried(result, calls);
    assertEquals(calls.closeIssue, 0);
    assert(
      !calls.editIssue.some((e) => (e.body ?? "").includes("Depends on")),
      "a self-filed dependency must not be recorded as a real deferral",
    );
  },
);

Deno.test("hasPriorDeferral matches only the same dependency", () => {
  const comments = `Some chatter\n\n${buildDeferralMarker(DEP)}\n`;
  assert(hasPriorDeferral(comments, DEP));
  // Case-insensitive: the reference is rendered from the agent's own text.
  assert(hasPriorDeferral(comments, DEP.toUpperCase()));
  // A deferral on a different dependency is a fresh block, not a repeat.
  assert(!hasPriorDeferral(comments, "stSoftwareAU/NEAT-AI-core#561"));
  assert(!hasPriorDeferral("", DEP));
});
