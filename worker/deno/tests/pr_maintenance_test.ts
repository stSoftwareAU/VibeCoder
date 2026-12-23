/**
 * Tests for pr_maintenance.ts — PR scanning/maintenance functions.
 *
 * Issue #967: Part of the Deno worker orchestration migration (#918).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  renderPreprReviewRequest,
  renderPreprReviewResolved,
} from "../lib/prepr_review_record.ts";
import { alwaysLanded } from "./fixtures/merge_landing_stub.ts";
import { resetDecisionWarnings } from "../lib/decision_warn_dedup.ts";
import {
  type AutoMergeOptions,
  type CiCheckScanOptions,
  closeIssuesForMergedPrs,
  type CloseIssuesOptions,
  ensureAutoMergeOnOpenPrs,
  extractIssueFromBranch,
  fetchCommentThumbsUpReactors,
  fetchFailedCheckRuns,
  fetchPrComments,
  findFailedCiChecks,
  findFailedPrChecks,
  findPrCommentsToFix,
  listMergedPrs,
  listOpenPrs,
  type PrScanOptions,
} from "../lib/pr_maintenance.ts";
import { resolveFleetMaintenanceAuthorSet } from "../lib/fleet_authors.ts";
import { INVITATION_PR_FIELDS } from "../lib/pr_invitation_lookup.ts";
import type { Logger } from "../types.ts";
import type { FailedCiCheck } from "../lib/pr_ci_checks.ts";
import type { MergeAttemptOutcome } from "../lib/merge_block_escalation.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSilentLogger(): Logger {
  const noop = () => {};
  return {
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
}

/**
 * Create a mock gh command function that returns predefined responses.
 */
function createMockGh(
  responses: Record<string, string>,
): (args: string[]) => Promise<string> {
  return async (args: string[]) => {
    const key = args.join(" ");
    for (const [pattern, response] of Object.entries(responses)) {
      if (key.includes(pattern)) return response;
    }
    return "[]";
  };
}

function makeBaseScanOptions(
  overrides?: Partial<PrScanOptions>,
): PrScanOptions {
  return {
    githubUser: "testbot",
    repos: ["org/repo"],
    logger: makeSilentLogger(),
    isRepoAllowed: () => true,
    isAuthorisedCommenter: () => true,
    ghCommandFn: () => Promise.resolve("[]"),
    ...overrides,
  };
}

/**
 * Answer the two `gh api` reads that resolve which step of an Actions job
 * failed (Issue #1579), keyed by check id → failing step name.
 *
 * Returns null for anything else so the caller's own stub still handles it.
 * Routing reads the failed step, so a scan test that expects a check to
 * reach the spelling processor has to say which step failed.
 */
function failedStepLookup(
  failedSteps: Record<number, string>,
): (key: string) => string | null {
  return (key: string) => {
    const checkRun = /check-runs\/(\d+)$/.exec(key);
    if (checkRun) {
      const id = Number(checkRun[1]);
      if (failedSteps[id] === undefined) return null;
      return JSON.stringify({
        app: { slug: "github-actions" },
        details_url: `https://github.com/org/repo/actions/runs/1/job/${id}`,
      });
    }
    const job = /actions\/jobs\/(\d+)$/.exec(key);
    if (job) {
      const step = failedSteps[Number(job[1])];
      return step === undefined ? null : JSON.stringify({
        steps: [
          { name: "Set up job", conclusion: "success" },
          { name: step, conclusion: "failure" },
        ],
      });
    }
    return null;
  };
}

// ============================================================================
// extractIssueFromBranch
// ============================================================================

Deno.test("extractIssueFromBranch - extracts issue number from standard pattern", () => {
  assertEquals(extractIssueFromBranch("issue-42-fix-bug"), "42");
});

Deno.test("extractIssueFromBranch - extracts issue number with long suffix", () => {
  assertEquals(
    extractIssueFromBranch("issue-123-some-long-description"),
    "123",
  );
});

Deno.test("extractIssueFromBranch - returns null for non-matching branch", () => {
  assertEquals(extractIssueFromBranch("feature/add-logging"), null);
});

Deno.test("extractIssueFromBranch - returns null for partial match", () => {
  assertEquals(extractIssueFromBranch("not-issue-42-fix"), null);
});

// ============================================================================
// listOpenPrs
// ============================================================================

Deno.test("listOpenPrs - parses PR list response", async () => {
  const ghFn = createMockGh({
    "pr list": JSON.stringify([
      { number: 1, headRefName: "issue-1-fix" },
      { number: 2, headRefName: "issue-2-feat" },
    ]),
  });

  const prs = await listOpenPrs(
    "org/repo",
    "testbot",
    "number,headRefName",
    ghFn,
  );
  assertEquals(prs.length, 2);
  assertEquals(prs[0]!.number, 1);
  assertEquals(prs[1]!.headRefName, "issue-2-feat");
});

Deno.test("listOpenPrs - returns empty array on failure", async () => {
  const ghFn = () => Promise.reject(new Error("API error"));
  const prs = await listOpenPrs("org/repo", "testbot", "number", ghFn);
  assertEquals(prs.length, 0);
});

Deno.test("listOpenPrs - single author issues exactly one query", async () => {
  const calls: string[][] = [];
  const ghFn = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(JSON.stringify([{ number: 1 }]));
  };
  const prs = await listOpenPrs("org/repo", "testbot", "number", ghFn);
  assertEquals(prs.length, 1);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.includes("testbot"), true);
});

Deno.test(
  "listOpenPrs - merges and de-duplicates PRs across fleet authors",
  async () => {
    // A sibling fleet host (stsvcbot) authored PR #510; this host
    // (Vibecoderbot) authored #1. PR #2 is (implausibly) returned by both
    // authors and must appear only once.
    const ghFn = (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("--author Vibecoderbot")) {
        return Promise.resolve(
          JSON.stringify([{ number: 1 }, { number: 2 }]),
        );
      }
      if (key.includes("--author stsvcbot")) {
        return Promise.resolve(
          JSON.stringify([{ number: 510 }, { number: 2 }]),
        );
      }
      return Promise.resolve("[]");
    };
    const prs = await listOpenPrs(
      "org/repo",
      ["Vibecoderbot", "stsvcbot"],
      "number",
      ghFn,
    );
    const numbers = prs.map((p) => p.number).sort((a, b) =>
      (a ?? 0) - (b ?? 0)
    );
    assertEquals(numbers, [1, 2, 510]);
  },
);

Deno.test(
  "listOpenPrs - one failing author does not drop the others' PRs",
  async () => {
    const ghFn = (args: string[]) => {
      const key = args.join(" ");
      if (key.includes("--author stsvcbot")) {
        return Promise.reject(new Error("API error"));
      }
      return Promise.resolve(JSON.stringify([{ number: 1 }]));
    };
    const prs = await listOpenPrs(
      "org/repo",
      ["Vibecoderbot", "stsvcbot"],
      "number",
      ghFn,
    );
    assertEquals(prs.map((p) => p.number), [1]);
  },
);

Deno.test(
  "findPrCommentsToFix - queries fleet authors in addition to githubUser",
  async () => {
    const listCalls: string[][] = [];
    const ghFn = (args: string[]) => {
      if (args[0] === "pr" && args[1] === "list") listCalls.push(args);
      return Promise.resolve("[]");
    };
    await findPrCommentsToFix(makeBaseScanOptions({
      githubUser: "Vibecoderbot",
      prAuthors: ["stsvcbot"],
      ghCommandFn: ghFn,
    }));
    const authorsQueried = listCalls
      .map((c) => c[c.indexOf("--author") + 1])
      .filter((a): a is string => typeof a === "string");
    assertEquals(authorsQueried.includes("Vibecoderbot"), true);
    assertEquals(authorsQueried.includes("stsvcbot"), true);
  },
);

// ============================================================================
// listMergedPrs
// ============================================================================

Deno.test("listMergedPrs - parses merged PR list", async () => {
  const ghFn = createMockGh({
    "pr list": JSON.stringify([
      { number: 10, title: "Fix bug (Issue #50)" },
    ]),
  });

  const prs = await listMergedPrs("org/repo", "testbot", ghFn);
  assertEquals(prs.length, 1);
  assertEquals(prs[0]!.title, "Fix bug (Issue #50)");
});

// ============================================================================
// fetchPrComments
// ============================================================================

Deno.test("fetchPrComments - parses review comments", async () => {
  const ghFn = createMockGh({
    "pulls/42/comments": JSON.stringify([
      { login: "reviewer", id: 100, body: "Fix this", thumbs_up: 1 },
    ]),
  });

  const comments = await fetchPrComments("org/repo", 42, "review", ghFn);
  assertEquals(comments.length, 1);
  assertEquals(comments[0]!.login, "reviewer");
  assertEquals(comments[0]!.thumbs_up, 1);
});

Deno.test("fetchPrComments - returns empty on error", async () => {
  const ghFn = () => Promise.reject(new Error("Network error"));
  const comments = await fetchPrComments("org/repo", 42, "issue", ghFn);
  assertEquals(comments.length, 0);
});

// ============================================================================
// fetchCommentThumbsUpReactors (Issue #2484)
// ============================================================================

Deno.test("fetchCommentThumbsUpReactors - resolves +1 reactor logins for review comment", async () => {
  let requestedPath = "";
  const ghFn = (args: string[]): Promise<string> => {
    requestedPath = args[1] ?? "";
    return Promise.resolve(JSON.stringify(["alice", "bob"]));
  };

  const reactors = await fetchCommentThumbsUpReactors(
    "org/repo",
    300,
    "review",
    ghFn,
  );
  assertEquals(reactors, ["alice", "bob"]);
  assertEquals(requestedPath, "repos/org/repo/pulls/comments/300/reactions");
});

Deno.test("fetchCommentThumbsUpReactors - uses issue-comment endpoint for issue comments", async () => {
  let requestedPath = "";
  const ghFn = (args: string[]): Promise<string> => {
    requestedPath = args[1] ?? "";
    return Promise.resolve("[]");
  };

  await fetchCommentThumbsUpReactors("org/repo", 42, "issue", ghFn);
  assertEquals(requestedPath, "repos/org/repo/issues/comments/42/reactions");
});

Deno.test("fetchCommentThumbsUpReactors - returns empty array on error", async () => {
  const ghFn = () => Promise.reject(new Error("Network error"));
  const reactors = await fetchCommentThumbsUpReactors(
    "org/repo",
    1,
    "issue",
    ghFn,
  );
  assertEquals(reactors, []);
});

// ============================================================================
// fetchFailedCheckRuns
// ============================================================================

Deno.test("fetchFailedCheckRuns - parses failed checks", async () => {
  const ghFn = createMockGh({
    "check-runs": JSON.stringify([
      { id: 1, name: "cspell", status: "completed", conclusion: "failure" },
      { id: 2, name: "CI / test", status: "completed", conclusion: "failure" },
    ]),
  });

  const checks = await fetchFailedCheckRuns("org/repo", "issue-1-fix", ghFn);
  assertEquals(checks.length, 2);
  assertEquals(checks[0]!.name, "cspell");
});

// ============================================================================
// findPrCommentsToFix
// ============================================================================

Deno.test("findPrCommentsToFix - returns null when no repos", async () => {
  const options = makeBaseScanOptions({ repos: [] });
  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

Deno.test("findPrCommentsToFix - returns null when repo not allowed", async () => {
  const options = makeBaseScanOptions({ isRepoAllowed: () => false });
  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

/**
 * Fixture: one PR whose only feedback is a CHANGES_REQUESTED review body.
 */
function makeChangesRequestedGh(
  reviewerLogin: string,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", headRefOid: "abc123" },
      ]));
    }
    if (key.includes("pulls/10/reviews")) {
      return Promise.resolve(JSON.stringify([{
        login: reviewerLogin,
        id: 700,
        body: "Please hand this off — tracked separately in #4321",
        state: "CHANGES_REQUESTED",
        commit_id: "abc123",
      }]));
    }
    return Promise.resolve("[]");
  };
}

Deno.test("findPrCommentsToFix - ignores a CHANGES_REQUESTED review from an unauthorised reviewer (Issue #185)", async () => {
  // A review body goes straight into the feedback prompt, so an unauthorised
  // reviewer must not be able to steer the run at all.
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    ghCommandFn: makeChangesRequestedGh("drive-by-reviewer"),
    isAuthorisedCommenter: (author: string) => author === "maintainer",
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("findPrCommentsToFix - still actions a CHANGES_REQUESTED review from an authorised reviewer (Issue #185)", async () => {
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    ghCommandFn: makeChangesRequestedGh("maintainer"),
    isAuthorisedCommenter: (author: string) => author === "maintainer",
  }));

  assertEquals(result.ok, true);
  if (result.ok && result.value) {
    assertEquals(result.value.commentType, "pr_review");
    assertEquals(result.value.commentId, "700");
  } else {
    throw new Error("expected an actionable review");
  }
});

Deno.test("findPrCommentsToFix - finds authorised review comment", async () => {
  const callLog: string[] = [];
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    callLog.push(key);
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", headRefOid: "abc123" },
      ]);
    }
    if (key.includes("pulls/10/comments")) {
      return JSON.stringify([
        { login: "reviewer", id: 200, body: "Fix alignment", thumbs_up: 0 },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: (author: string) => author === "reviewer",
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok && result.value) {
    assertEquals(result.value.repo, "org/repo");
    assertEquals(result.value.prNumber, 10);
    assertEquals(result.value.commentType, "review");
    assertEquals(result.value.commentId, "200");
  }
});

Deno.test("findPrCommentsToFix - skips own comments", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", headRefOid: "abc123" },
      ]);
    }
    if (key.includes("pulls/10/comments")) {
      return JSON.stringify([
        { login: "testbot", id: 200, body: "My own comment", thumbs_up: 0 },
      ]);
    }
    if (key.includes("issues/10/comments")) {
      return "[]";
    }
    if (key.includes("pulls/10/reviews")) {
      return "[]";
    }
    return "[]";
  };

  const options = makeBaseScanOptions({ ghCommandFn: ghFn });
  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

// Behaviour change (Issue #2484): a thumbs-up count is no longer trusted
for (
  const [name, login, type, body, eyes, reactors, expected] of [
    [
      "own hold",
      "testbot",
      "issue",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      0,
      [],
      true,
    ],
    [
      "sibling hold",
      "fleet-peer",
      "issue",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      0,
      [],
      true,
    ],
    [
      "forged hold",
      "stranger",
      "issue",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      0,
      [],
      false,
    ],
    [
      "processed hold",
      "testbot",
      "issue",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      1,
      ["fleet-peer"],
      false,
    ],
    [
      "stranger eyes",
      "testbot",
      "issue",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      1,
      ["stranger"],
      true,
    ],
    [
      "ordinary own comment",
      "testbot",
      "issue",
      "A progress note",
      0,
      [],
      false,
    ],
    [
      "inline own marker",
      "testbot",
      "review",
      "<!-- vibe-pre-pr-verifier-hold -->\nFix rounding",
      0,
      [],
      false,
    ],
    [
      "quoted marker",
      "testbot",
      "issue",
      "The summary quotes <!-- vibe-pre-pr-verifier-hold -->",
      0,
      [],
      false,
    ],
  ] as const
) {
  Deno.test(`findPrCommentsToFix - ${name} (Issue #3798)`, async () => {
    const reasons: unknown[] = [];
    const logger = makeSilentLogger();
    logger.info = (_message, data) => reasons.push(data?.trustReason);
    const result = await findPrCommentsToFix(makeBaseScanOptions({
      logger,
      prAuthors: ["fleet-peer"],
      isAuthorisedCommenter: () => false,
      ghCommandFn: async (args) => {
        const key = args.join(" ");
        if (key.includes("pr list")) {
          return JSON.stringify([{
            number: 10,
            headRefName: "issue-10-fix",
            headRefOid: "abc123",
          }]);
        }
        if (key.includes("issues/comments/200/reactions")) {
          return JSON.stringify(reactors);
        }
        const path = type === "issue"
          ? "issues/10/comments"
          : "pulls/10/comments";
        if (key.includes(path)) {
          return JSON.stringify([{ login, id: 200, body, eyes, thumbs_up: 0 }]);
        }
        return "[]";
      },
    }));
    assertEquals(result.ok, true);
    if (!result.ok) throw result.error;
    assertEquals(result.value?.commentId ?? null, expected ? "200" : null);
    assertEquals(reasons.includes("worker-verifier-hold"), expected);
  });
}

// on its own. The previous test asserted that an unauthorised user's
// comment with thumbs_up >= 1 was actionable — that was the trust-bypass
// vulnerability. The replacement tests below require the reactor to be an
// authorised user.

Deno.test("findPrCommentsToFix - finds thumbs-up comment reacted by an authorised user (Issue #2484)", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", headRefOid: "abc123" },
      ]);
    }
    if (key.includes("pulls/10/comments")) {
      return JSON.stringify([
        { login: "stranger", id: 300, body: "Please fix", thumbs_up: 1 },
      ]);
    }
    // Reactions endpoint: the +1 came from an authorised maintainer.
    if (key.includes("pulls/comments/300/reactions")) {
      return JSON.stringify(["maintainer"]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: (author: string) => author === "maintainer",
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok && result.value) {
    assertEquals(result.value.commentId, "300");
  } else {
    throw new Error("expected actionable comment with authorised thumbs-up");
  }
});

Deno.test("findPrCommentsToFix - a fleet pre-PR review record is a change request (Issue #4236)", async () => {
  const body = renderPreprReviewRequest([{
    file: "src/balance.ts",
    line: 42,
    problem: "rounding drops the final cent",
  }]);
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    isAuthorisedCommenter: () => false,
    ghCommandFn: (args) => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([{
          number: 10,
          headRefName: "issue-10-fix",
          headRefOid: "abc123",
        }]));
      }
      if (key.includes("issues/10/comments")) {
        return Promise.resolve(JSON.stringify([{
          login: "testbot",
          id: 200,
          body,
          eyes: 0,
          thumbs_up: 0,
        }]));
      }
      return Promise.resolve("[]");
    },
  }));
  assertEquals(result.ok, true);
  if (!result.ok || !result.value) {
    throw new Error("expected the pre-PR review record to be actionable");
  }
  assertEquals(result.value.commentType, "pr_review");
  assertEquals(result.value.commentId, "200");
});

Deno.test("findPrCommentsToFix - an open pre-PR review record past the first page is still actionable (Issue #4236)", async () => {
  const body = renderPreprReviewRequest([{
    file: "src/balance.ts",
    line: 42,
    problem: "rounding drops the final cent",
  }]);
  const noise = Array.from({ length: 30 }, (_unused, index) => ({
    login: "stranger",
    id: index + 1,
    body: "unrelated",
    eyes: 0,
    thumbs_up: 0,
  }));
  const page1 = JSON.stringify(noise);
  const page2 = JSON.stringify([{
    login: "testbot",
    id: 200,
    body,
    eyes: 0,
    thumbs_up: 0,
  }]);
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    isAuthorisedCommenter: () => false,
    ghCommandFn: (args) => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([{
          number: 10,
          headRefName: "issue-10-fix",
          headRefOid: "abc123",
        }]));
      }
      if (key.includes("issues/10/comments")) {
        const paginated = args.includes("--paginate");
        return Promise.resolve(paginated ? `${page1}\n${page2}` : page1);
      }
      return Promise.resolve("[]");
    },
  }));
  assertEquals(result.ok, true);
  if (!result.ok || !result.value) {
    throw new Error(
      "expected the record past the first page to be actionable",
    );
  }
  assertEquals(result.value.commentType, "pr_review");
  assertEquals(result.value.commentId, "200");
});

Deno.test("findPrCommentsToFix - a resolved pre-PR review record is not actionable (Issue #4236)", async () => {
  const open = renderPreprReviewRequest([{
    file: "src/balance.ts",
    line: 42,
    problem: "rounding drops the final cent",
  }]);
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    isAuthorisedCommenter: () => false,
    ghCommandFn: (args) => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([{
          number: 10,
          headRefName: "issue-10-fix",
          headRefOid: "abc123",
        }]));
      }
      if (key.includes("issues/10/comments")) {
        return Promise.resolve(JSON.stringify([
          {
            login: "testbot",
            id: 200,
            body: open,
            eyes: 0,
            thumbs_up: 0,
          },
          {
            login: "testbot",
            id: 201,
            body: renderPreprReviewResolved(),
            eyes: 0,
            thumbs_up: 0,
          },
        ]));
      }
      return Promise.resolve("[]");
    },
  }));
  assertEquals(result.ok, true);
  if (!result.ok) throw result.error;
  assertEquals(result.value, null);
});

Deno.test("findPrCommentsToFix - a resolved marker from outside the fleet leaves the record open (Issue #4236)", async () => {
  const open = renderPreprReviewRequest([{
    file: "src/balance.ts",
    line: 42,
    problem: "rounding drops the final cent",
  }]);
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    isAuthorisedCommenter: () => false,
    ghCommandFn: (args) => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([{
          number: 10,
          headRefName: "issue-10-fix",
          headRefOid: "abc123",
        }]));
      }
      if (key.includes("issues/10/comments")) {
        return Promise.resolve(JSON.stringify([
          {
            login: "testbot",
            id: 200,
            body: open,
            eyes: 0,
            thumbs_up: 0,
          },
          {
            login: "mallory",
            id: 201,
            body: renderPreprReviewResolved(),
            eyes: 0,
            thumbs_up: 0,
          },
        ]));
      }
      return Promise.resolve("[]");
    },
  }));
  assertEquals(result.ok, true);
  if (!result.ok || !result.value) {
    throw new Error("a stranger's resolved marker must not close the record");
  }
  assertEquals(result.value.commentType, "pr_review");
  assertEquals(result.value.commentId, "200");
});

Deno.test("findPrCommentsToFix - ignores thumbs-up comment when reactor is not authorised (Issue #2484)", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", headRefOid: "abc123" },
      ]);
    }
    if (key.includes("pulls/10/comments")) {
      return JSON.stringify([
        { login: "stranger", id: 300, body: "Please fix", thumbs_up: 1 },
      ]);
    }
    // The attacker self-reacted: the only +1 is from the comment author,
    // who is not an authorised user.
    if (key.includes("pulls/comments/300/reactions")) {
      return JSON.stringify(["stranger"]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

Deno.test("findPrCommentsToFix - trusted-bot review comment is actionable without thumbs-up (Issue #1857)", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 11, headRefName: "issue-11-fix", headRefOid: "sha11" },
      ]);
    }
    if (key.includes("pulls/11/comments")) {
      return JSON.stringify([
        {
          login: "github-code-quality[bot]",
          id: 400,
          body: "Useless conditional",
          thumbs_up: 0,
        },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["github-code-quality[bot]"],
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok && result.value) {
    assertEquals(result.value.prNumber, 11);
    assertEquals(result.value.commentType, "review");
    assertEquals(result.value.commentId, "400");
  } else {
    throw new Error("expected actionable trusted-bot review comment");
  }
});

Deno.test("findPrCommentsToFix - trusted-bot issue comment is still ignored without thumbs-up (Issue #1857)", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 12, headRefName: "issue-12-fix", headRefOid: "sha12" },
      ]);
    }
    if (key.includes("pulls/12/comments")) {
      return "[]";
    }
    if (key.includes("issues/12/comments")) {
      return JSON.stringify([
        {
          login: "github-code-quality[bot]",
          id: 401,
          body: "General complaint",
          thumbs_up: 0,
        },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["github-code-quality[bot]"],
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

Deno.test("findPrCommentsToFix - untrusted bot review comment is ignored without thumbs-up (Issue #1857)", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 13, headRefName: "issue-13-fix", headRefOid: "sha13" },
      ]);
    }
    if (key.includes("pulls/13/comments")) {
      return JSON.stringify([
        {
          login: "random-bot[bot]",
          id: 402,
          body: "Suggestion",
          thumbs_up: 0,
        },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["github-code-quality[bot]"],
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

Deno.test("findPrCommentsToFix - trusted-bot review comment with a fleet eyes reaction is skipped as already-processed (Issue #1857)", async () => {
  // Since Issue #1249 the eyes reaction is no longer a server-side filter:
  // every comment comes back carrying its count, and the *reactor* decides
  // whether it counts as processed. The comment below is a trusted bot's,
  // already 👀-ed by this worker, so the scan must skip it — a real listing
  // now, not an empty one standing in for the removed jq filter.
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 14, headRefName: "issue-14-fix", headRefOid: "sha14" },
      ]);
    }
    if (key.includes("pulls/comments/1400/reactions")) {
      return JSON.stringify(["testbot"]);
    }
    if (key.includes("pulls/14/comments")) {
      return JSON.stringify([
        {
          login: "github-code-quality[bot]",
          id: 1400,
          body: "A finding",
          thumbs_up: 0,
          eyes: 1,
        },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["github-code-quality[bot]"],
  });

  const result = await findPrCommentsToFix(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

/**
 * A gh mock whose PR 15 carries one CHANGES_REQUESTED review by `login`.
 *
 * Comment endpoints return nothing, so the only candidate the scan can find
 * is the review itself (Issue #185).
 */
function makeReviewOnlyGh(
  login: string,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: 15, headRefName: "issue-15-fix", headRefOid: "sha15" },
      ]));
    }
    if (key.includes("pulls/15/reviews")) {
      return Promise.resolve(JSON.stringify([
        {
          login,
          id: 1500,
          body: "Tracked separately in #4321 — out of scope here.",
          state: "CHANGES_REQUESTED",
          commit_id: "sha15",
        },
      ]));
    }
    return Promise.resolve("[]");
  };
}

Deno.test("findPrCommentsToFix - ignores a CHANGES_REQUESTED review from an unauthorised reviewer (Issue #185)", async () => {
  // Anyone can review a PR. Its body went straight into the feedback prompt
  // with no trust check, so a drive-by reviewer could steer what the worker
  // does — including the escape-hatch hand-off text it writes.
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    ghCommandFn: makeReviewOnlyGh("drive-by-reviewer"),
    isAuthorisedCommenter: (author: string) => author === "maintainer",
    trustedReviewBots: ["github-code-quality[bot]"],
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("findPrCommentsToFix - an authorised reviewer's CHANGES_REQUESTED review is still actionable (Issue #185)", async () => {
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    ghCommandFn: makeReviewOnlyGh("maintainer"),
    isAuthorisedCommenter: (author: string) => author === "maintainer",
  }));

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value?.commentType, "pr_review");
    assertEquals(result.value?.commentId, "1500");
  }
});

Deno.test("findPrCommentsToFix - a trusted review bot's CHANGES_REQUESTED review stays actionable (Issue #185)", async () => {
  const result = await findPrCommentsToFix(makeBaseScanOptions({
    ghCommandFn: makeReviewOnlyGh("github-code-quality[bot]"),
    isAuthorisedCommenter: () => false,
    trustedReviewBots: ["github-code-quality[bot]"],
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value?.commentId, "1500");
});

// ============================================================================
// findFailedPrChecks (spelling)
// ============================================================================

Deno.test("findFailedPrChecks - finds spelling check failure", async () => {
  // Issue #1579 changed the routing input from the job name to the failed
  // step, so the stub now says which step of the job failed.
  const steps = failedStepLookup({ 100: "Run codespell" });
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    const step = steps(key);
    if (step !== null) return step;
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix" },
      ]);
    }
    if (key.includes("check-runs") && !key.includes("annotations")) {
      return JSON.stringify([
        { id: 100, name: "cspell", status: "completed", conclusion: "failure" },
        {
          id: 101,
          name: "CI / test",
          status: "completed",
          conclusion: "failure",
        },
      ]);
    }
    if (key.includes("annotations")) {
      return JSON.stringify([{ path: "a.ts", start_line: 1, message: "typo" }]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({ ghCommandFn: ghFn });
  const result = await findFailedPrChecks(options);
  assertEquals(result.ok, true);
  if (result.ok && result.value) {
    assertEquals(result.value.checkName, "cspell");
    assertEquals(result.value.prNumber, 10);
  }
});

Deno.test("findFailedPrChecks - returns null when no spelling checks fail", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix" },
      ]);
    }
    if (key.includes("check-runs")) {
      return JSON.stringify([
        {
          id: 101,
          name: "CI / test",
          status: "completed",
          conclusion: "failure",
        },
      ]);
    }
    return "[]";
  };

  const options = makeBaseScanOptions({ ghCommandFn: ghFn });
  const result = await findFailedPrChecks(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, null);
  }
});

// ============================================================================
// Routing by failed step, not job name (Issue #1579)
// ============================================================================

/**
 * A `gh` stand-in for one PR whose single failed check is a bundled
 * `Scripts & spelling` job, with `failedStep` the step that failed.
 *
 * `null` serves a check run that resolves to no Actions job at all — the
 * shape a non-Actions check has.
 */
function makeBundledSpellingJobGh(
  failedStep: string | null,
): (args: string[]) => Promise<string> {
  const steps: Record<number, string> = failedStep === null
    ? {}
    : { 300: failedStep };
  const lookup = failedStepLookup(steps);
  return (args: string[]): Promise<string> => {
    const key = args.join(" ");
    const step = lookup(key);
    if (step !== null) return Promise.resolve(step);
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: 30, headRefName: "issue-30-fix", baseRefName: "main" },
      ]));
    }
    if (key.includes("annotations")) return Promise.resolve("[]");
    if (key.includes("check-runs")) {
      return Promise.resolve(JSON.stringify([
        {
          id: 300,
          name: "Scripts & spelling",
          status: "completed",
          conclusion: "failure",
        },
      ]));
    }
    return Promise.resolve("[]");
  };
}

/** Run `findFailedCiChecks` against a throwaway state directory. */
async function ciScan(
  ghFn: (args: string[]) => Promise<string>,
): Promise<FailedCiCheck | null> {
  const tmpDir = await Deno.makeTempDir();
  try {
    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir: `${tmpDir}/.ci_state`,
    };
    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    return result.ok ? result.value : null;
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
}

Deno.test("findFailedPrChecks - a bats failure inside a 'Scripts & spelling' job is not a spelling job (Issue #1579)", async () => {
  const ghFn = makeBundledSpellingJobGh("Run bats (tests/scripts)");

  const result = await findFailedPrChecks(makeBaseScanOptions({
    ghCommandFn: ghFn,
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("findFailedCiChecks - that same bats failure reaches the CI-fix route (Issue #1579)", async () => {
  const found = await ciScan(
    makeBundledSpellingJobGh("Run bats (tests/scripts)"),
  );

  assertEquals(found?.checkName, "Scripts & spelling");
  assertEquals(found?.checkId, "300");
  assertEquals(found?.prNumber, 30);
});

Deno.test("findFailedPrChecks - a codespell step failure still reaches the spelling processor (Issue #1579)", async () => {
  const result = await findFailedPrChecks(makeBaseScanOptions({
    ghCommandFn: makeBundledSpellingJobGh("Run codespell"),
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value?.checkName, "Scripts & spelling");

  // …and the CI-fix scan leaves it alone.
  assertEquals(await ciScan(makeBundledSpellingJobGh("Run codespell")), null);
});

Deno.test("findFailedCiChecks - a spelling-named check with no resolvable step goes to CI-fix (Issue #1579)", async () => {
  const spelling = await findFailedPrChecks(makeBaseScanOptions({
    ghCommandFn: makeBundledSpellingJobGh(null),
  }));
  assertEquals(spelling.ok, true);
  if (spelling.ok) assertEquals(spelling.value, null);

  const found = await ciScan(makeBundledSpellingJobGh(null));
  assertEquals(found?.checkName, "Scripts & spelling");
});

// ============================================================================
// findFailedCiChecks
// ============================================================================

Deno.test("findFailedCiChecks - finds CI failure excluding spelling", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    // Issue #1579: the cspell check is excluded because its failed step is
    // codespell, not because of its name.
    const steps = failedStepLookup({ 100: "Run codespell" });
    const ghFn = async (args: string[]): Promise<string> => {
      const key = args.join(" ");
      const step = steps(key);
      if (step !== null) return step;
      if (key.includes("pr list")) {
        return JSON.stringify([
          { number: 10, headRefName: "issue-10-fix", baseRefName: "main" },
        ]);
      }
      if (key.includes("check-runs") && !key.includes("annotations")) {
        return JSON.stringify([
          {
            id: 100,
            name: "cspell",
            status: "completed",
            conclusion: "failure",
          },
          {
            id: 101,
            name: "CI / test",
            status: "completed",
            conclusion: "failure",
          },
        ]);
      }
      if (key.includes("annotations")) {
        return JSON.stringify([{
          path: "tests/test.ts",
          start_line: 5,
          message: "failed",
        }]);
      }
      return "[]";
    };

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir: `${tmpDir}/.ci_state`,
      maxRetries: 3,
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok && result.value) {
      assertEquals(result.value.checkName, "CI / test");
      assertEquals(result.value.prNumber, 10);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - prioritises default branch failures", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const ghFn = async (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return JSON.stringify([
          { number: 10, headRefName: "issue-10-fix", baseRefName: "develop" },
          { number: 20, headRefName: "issue-20-feat", baseRefName: "main" },
        ]);
      }
      if (key.includes("check-runs") && !key.includes("annotations")) {
        return JSON.stringify([
          {
            id: 200,
            name: "CI / build",
            status: "completed",
            conclusion: "failure",
          },
        ]);
      }
      if (key.includes("annotations")) {
        return "[]";
      }
      return "[]";
    };

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir: `${tmpDir}/.ci_state`,
      getDefaultBranch: () => Promise.resolve("main"),
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok && result.value) {
      // Should return the PR targeting main (default branch)
      assertEquals(result.value.prNumber, 20);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - a check past max retries is re-run, not left red (Issue #4304)", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const stateDir = `${tmpDir}/.ci_state`;
    await Deno.mkdir(stateDir, { recursive: true });
    await Deno.writeTextFile(`${stateDir}/org_repo_101.retries`, "3");

    const reruns: string[][] = [];
    const ghFn = async (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key === "api repos/org/repo/actions/jobs/101") {
        // A job that ran (one failed step), so it is a code failure rather
        // than the never-started infrastructure shape.
        return JSON.stringify({
          run_id: 909,
          steps: [{ name: "test", conclusion: "failure" }],
        });
      }
      if (args[0] === "run" && args[1] === "rerun") {
        reruns.push(args);
        return "";
      }
      if (key.includes("pr list")) {
        return JSON.stringify([
          { number: 10, headRefName: "issue-10-fix", baseRefName: "main" },
        ]);
      }
      if (key.includes("check-runs") && !key.includes("annotations")) {
        return JSON.stringify([
          {
            id: 101,
            name: "CI / test",
            status: "completed",
            conclusion: "failure",
          },
        ]);
      }
      return "[]";
    };

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir,
      maxRetries: 3,
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok) {
      // Not handed to the fix lane this cycle: the spent check run is
      // re-run, and the fresh run it produces is picked up next scan.
      assertEquals(result.value, null);
    }
    assertEquals(reruns, [[
      "run",
      "rerun",
      "909",
      "--failed",
      "--repo",
      "org/repo",
    ]]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ============================================================================
// findFailedCiChecks — batched GraphQL (Issue #1806)
// ============================================================================

Deno.test("findFailedCiChecks - issues 1 GraphQL call for N PRs instead of N REST calls", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    let graphqlCalls = 0;
    let restCheckRunsCalls = 0;
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([
          { number: 10, headRefName: "issue-10-a", baseRefName: "main" },
          { number: 20, headRefName: "issue-20-b", baseRefName: "main" },
          { number: 30, headRefName: "issue-30-c", baseRefName: "main" },
        ]));
      }
      if (args[0] === "api" && args[1] === "graphql") {
        graphqlCalls++;
        return Promise.resolve(JSON.stringify({
          data: {
            repository: {
              n0: {
                commits: {
                  nodes: [{
                    commit: {
                      checkSuites: { nodes: [] },
                      statusCheckRollup: {
                        state: "FAILURE",
                        contexts: {
                          nodes: [{
                            __typename: "CheckRun",
                            databaseId: 100,
                            name: "CI / build",
                            status: "COMPLETED",
                            conclusion: "FAILURE",
                          }],
                        },
                      },
                    },
                  }],
                },
              },
              n1: {
                commits: {
                  nodes: [{
                    commit: {
                      checkSuites: { nodes: [] },
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: { nodes: [] },
                      },
                    },
                  }],
                },
              },
              n2: {
                commits: {
                  nodes: [{
                    commit: {
                      checkSuites: { nodes: [] },
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: { nodes: [] },
                      },
                    },
                  }],
                },
              },
            },
          },
        }));
      }
      if (key.includes("check-runs") && !key.includes("annotations")) {
        restCheckRunsCalls++;
        return Promise.resolve("[]");
      }
      if (key.includes("annotations")) {
        return Promise.resolve("[]");
      }
      return Promise.resolve("[]");
    };

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir: `${tmpDir}/.ci_state`,
      maxRetries: 3,
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok && result.value) {
      assertEquals(result.value.prNumber, 10);
      assertEquals(result.value.checkName, "CI / build");
    }
    // Exactly one GraphQL call covers all 3 PRs — REST check-runs path skipped
    assertEquals(graphqlCalls, 1);
    assertEquals(restCheckRunsCalls, 0);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("findFailedCiChecks - falls back to per-PR REST when GraphQL fails", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    let graphqlCalls = 0;
    let restCheckRunsCalls = 0;
    const ghFn = (args: string[]): Promise<string> => {
      const key = args.join(" ");
      if (key.includes("pr list")) {
        return Promise.resolve(JSON.stringify([
          { number: 10, headRefName: "issue-10-a", baseRefName: "main" },
        ]));
      }
      if (args[0] === "api" && args[1] === "graphql") {
        graphqlCalls++;
        return Promise.reject(new Error("graphql down"));
      }
      if (key.includes("check-runs") && !key.includes("annotations")) {
        restCheckRunsCalls++;
        return Promise.resolve(JSON.stringify([
          {
            id: 101,
            name: "CI / test",
            status: "completed",
            conclusion: "failure",
          },
        ]));
      }
      if (key.includes("annotations")) {
        return Promise.resolve("[]");
      }
      return Promise.resolve("[]");
    };

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({ ghCommandFn: ghFn }),
      stateDir: `${tmpDir}/.ci_state`,
      maxRetries: 3,
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok && result.value) {
      assertEquals(result.value.checkName, "CI / test");
    }
    assertEquals(graphqlCalls, 1);
    assertEquals(restCheckRunsCalls, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ============================================================================
// ensureAutoMergeOnOpenPrs
// ============================================================================

Deno.test("ensureAutoMergeOnOpenPrs - enables auto-merge on PRs", async () => {
  const enabledPrs: number[] = [];
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", autoMergeRequest: null },
        {
          number: 20,
          headRefName: "issue-20-feat",
          autoMergeRequest: { mergeMethod: "SQUASH" },
        },
      ]);
    }
    return "[]";
  };

  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    getRepoConfig: () => "",
    enableAutoMergeFn: async (_repo: string, prNumber: number) => {
      enabledPrs.push(prNumber);
      return { result: "enabled", message: "OK" };
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 1);
    assertEquals(result.value.skippedCount, 1);
    assertEquals(enabledPrs, [10]);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - skips when skip_auto_merge configured", async () => {
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions(),
    getRepoConfig: (_repo: string, key: string) =>
      key === "skip_auto_merge" ? "true" : "",
    enableAutoMergeFn: async () => ({ result: "enabled", message: "OK" }),
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 0);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - skips when needs-screenshot label present", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 10, headRefName: "issue-42-fix", autoMergeRequest: null },
      ]);
    }
    if (key.includes("issue view")) {
      return "needs-screenshot,enhancement";
    }
    return "[]";
  };

  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    getRepoConfig: () => "",
    enableAutoMergeFn: async () => ({ result: "enabled", message: "OK" }),
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});

// ----------------------------------------------------------------------------
// ensureAutoMergeOnOpenPrs — loud merge failures (Issue #3584)
// ----------------------------------------------------------------------------

/** gh stub returning a single open worker PR without auto-merge armed. */
function singleOpenPrGh(
  extra?: Record<string, string>,
): (args: string[]) => Promise<string> {
  return (args: string[]) => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: 10, headRefName: "issue-10-fix", autoMergeRequest: null },
      ]));
    }
    for (const [pattern, response] of Object.entries(extra ?? {})) {
      if (key.includes(pattern)) return Promise.resolve(response);
    }
    return Promise.resolve("[]");
  };
}

Deno.test("ensureAutoMergeOnOpenPrs - a repo with auto-merge switched off falls back to the gated direct merge (Issue #4304)", async () => {
  const handled: MergeAttemptOutcome[] = [];
  const direct: number[] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({
        result: "not_enabled_on_repo",
        message: "Auto-merge is not enabled on this repository",
      }),
    // The gated direct merge (approval + green CI) is what lands it — never
    // a note asking someone to merge it by hand.
    directMergeFn: (_repo, prNumber) => {
      direct.push(prNumber);
      return Promise.resolve({ kind: "landed" } as MergeAttemptOutcome);
    },
    handleMergeAttemptFn: (opts) => {
      handled.push(opts.outcome);
      return Promise.resolve({
        disposition: "landed",
        branchUpdateRequested: false,
      });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(direct, [10]);
  assertEquals(handled, [{ kind: "landed", merged: true }]);
  if (result.ok) {
    assertEquals(result.value.failedCount, 0);
    assertEquals(result.value.enabledCount, 1);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - a thrown auto-merge error becomes a loud merge error", async () => {
  const handled: MergeAttemptOutcome[] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () => {
      throw new Error("HTTP 500 from GitHub");
    },
    handleMergeAttemptFn: (opts) => {
      handled.push(opts.outcome);
      return Promise.resolve({
        disposition: "retry",
        branchUpdateRequested: false,
      });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(handled.length, 1);
  assertEquals(handled[0], {
    kind: "merge_error",
    message: "HTTP 500 from GitHub",
  });
});

Deno.test("ensureAutoMergeOnOpenPrs - a stale-base direct merge is deferred, not counted as landed", async () => {
  const handled: MergeAttemptOutcome[] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "not_allowed", message: "not allowed" }),
    directMergeFn: () =>
      Promise.resolve({ kind: "behind_target" } as MergeAttemptOutcome),
    handleMergeAttemptFn: (opts) => {
      handled.push(opts.outcome);
      return Promise.resolve({
        disposition: "update_branch",
        branchUpdateRequested: true,
      });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(handled, [{ kind: "behind_target" }]);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 0);
    assertEquals(result.value.failedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - pending checks are deferred without escalation", async () => {
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "not_allowed", message: "not allowed" }),
    directMergeFn: () =>
      Promise.resolve({ kind: "checks_pending" } as MergeAttemptOutcome),
    // Real handler — asserts the classification, not a stub's opinion.
    handleMergeAttemptFn: undefined,
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 0);
    assertEquals(result.value.failedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - a PR with requested reviewers still merges (review is informational)", async () => {
  const armed: number[] = [];
  const ghFn = (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        {
          number: 10,
          headRefName: "issue-10-fix",
          autoMergeRequest: null,
          reviewRequests: [{ login: "a-human" }],
        },
      ]));
    }
    return Promise.resolve("[]");
  };

  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    getRepoConfig: () => "",
    enableAutoMergeFn: (_repo: string, prNumber: number) => {
      armed.push(prNumber);
      return Promise.resolve({ result: "enabled", message: "OK" });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(armed, [10]);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 1);
  }
});

// ============================================================================
// closeIssuesForMergedPrs
// ============================================================================

Deno.test("closeIssuesForMergedPrs - closes open issues for merged PRs", async () => {
  const closedIssues: string[] = [];
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 100, title: "Fix login bug (Issue #50)" },
      ]);
    }
    if (key.includes("issue view")) {
      return "OPEN";
    }
    if (key.includes("issue close")) {
      closedIssues.push(args[2]!); // issue number
      return "";
    }
    return "[]";
  };

  const options: CloseIssuesOptions = {
    verifyMergeLandedFn: alwaysLanded, // Issue #4396: landing has its own tests
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    extractIssueNumber: (title: string) => {
      const match = title.match(/Issue #(\d+)/);
      return match ? match[1]! : null;
    },
  };

  const result = await closeIssuesForMergedPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.closedCount, 1);
    assertEquals(closedIssues, ["50"]);
  }
});

Deno.test("closeIssuesForMergedPrs - skips already closed issues", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 100, title: "Fix (Issue #50)" },
      ]);
    }
    if (key.includes("issue view")) {
      return "CLOSED";
    }
    return "[]";
  };

  const options: CloseIssuesOptions = {
    verifyMergeLandedFn: alwaysLanded, // Issue #4396: landing has its own tests
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    extractIssueNumber: (title: string) => {
      const match = title.match(/Issue #(\d+)/);
      return match ? match[1]! : null;
    },
  };

  const result = await closeIssuesForMergedPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.closedCount, 0);
  }
});

Deno.test("closeIssuesForMergedPrs - skips when no issue number in title", async () => {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([
        { number: 100, title: "Random PR without issue reference" },
      ]);
    }
    return "[]";
  };

  const options: CloseIssuesOptions = {
    verifyMergeLandedFn: alwaysLanded, // Issue #4396: landing has its own tests
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    extractIssueNumber: () => null,
  };

  const result = await closeIssuesForMergedPrs(options);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value.closedCount, 0);
  }
});

/**
 * Close options for one open issue #50 with merged PR #100 that did not land
 * (Issue #4495). Warnings land in `warns`; closes in `closedIssues`.
 */
function unlandedCloseOptions(
  reason: "orphaned" | "unknown",
  warns: string[],
  closedIssues: string[],
  debugs: { message: string; context: unknown }[] = [],
  warnContexts: unknown[] = [],
): CloseIssuesOptions {
  const ghFn = async (args: string[]): Promise<string> => {
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return JSON.stringify([{ number: 100, title: "Fix (Issue #50)" }]);
    }
    if (key.includes("issue view")) return "OPEN";
    if (key.includes("issue close")) closedIssues.push(args[2]!);
    return "[]";
  };
  return {
    verifyMergeLandedFn: () =>
      Promise.resolve({
        landed: false as const,
        reason,
        detail: "the merge commit is not reachable from Develop",
        mergeCommit: "dea1fdcc",
        baseRefName: "milestone/clean-up",
      }),
    ...makeBaseScanOptions({
      ghCommandFn: ghFn,
      logger: {
        ...makeSilentLogger(),
        warn: (m: string, ctx?: unknown) => {
          warns.push(m);
          warnContexts.push(ctx);
        },
        debug: (m: string, ctx?: unknown) => {
          debugs.push({ message: m, context: ctx });
        },
      },
    }),
    extractIssueNumber: (title: string) => {
      const match = title.match(/Issue #(\d+)/);
      return match ? match[1]! : null;
    },
  };
}

Deno.test("closeIssuesForMergedPrs - a merged PR that did not land warns once across two cycles (Issue #4495)", async () => {
  resetDecisionWarnings();
  const warns: string[] = [];
  const closedIssues: string[] = [];
  const options = unlandedCloseOptions("orphaned", warns, closedIssues);
  for (let cycle = 0; cycle < 2; cycle++) {
    const result = await closeIssuesForMergedPrs(options);
    assertEquals(result.ok, true);
    if (result.ok) assertEquals(result.value.closedCount, 0);
  }
  assertEquals(
    warns.filter((w) => w.includes("did not land")).length,
    1,
    JSON.stringify(warns),
  );
  assertEquals(closedIssues, [], "an unlanded merge must not close the issue");
});

Deno.test("closeIssuesForMergedPrs - a changed did-not-land reason warns again (Issue #4495)", async () => {
  resetDecisionWarnings();
  const warns: string[] = [];
  const closedIssues: string[] = [];
  const countWarns = () =>
    warns.filter((w) => w.includes("did not land")).length;
  await closeIssuesForMergedPrs(
    unlandedCloseOptions("orphaned", warns, closedIssues),
  );
  await closeIssuesForMergedPrs(
    unlandedCloseOptions("orphaned", warns, closedIssues),
  );
  assertEquals(countWarns(), 1, JSON.stringify(warns));
  await closeIssuesForMergedPrs(
    unlandedCloseOptions("unknown", warns, closedIssues),
  );
  assertEquals(countWarns(), 2, "a changed landing reason warns again");
});

Deno.test("closeIssuesForMergedPrs - the did-not-land warning and its DEBUG repeat carry repo, issue, PR and reason (Issue #4495)", async () => {
  resetDecisionWarnings();
  const warns: string[] = [];
  const debugs: { message: string; context: unknown }[] = [];
  const warnContexts: unknown[] = [];
  const options = unlandedCloseOptions(
    "orphaned",
    warns,
    [],
    debugs,
    warnContexts,
  );
  await closeIssuesForMergedPrs(options);
  await closeIssuesForMergedPrs(options);
  const expected = {
    repo: options.repos[0],
    issueNumber: "50",
    prNumber: 100,
    reason: "orphaned",
  };
  assertEquals(warnContexts, [expected]);
  assertEquals(debugs.length, 1, "the unchanged repeat is logged at DEBUG");
  assertEquals(debugs[0]!.message.includes("did not land"), true);
  assertEquals(debugs[0]!.context, expected);
});

// ============================================================================
// Fleet-author scoping of the maintenance scans
//
// Two behaviours are locked in together:
//   - sibling rescue (#3138/#4023): a PR authored by a sibling fleet host
//     (`fleet_pr_authors`) is still scanned by every host; and
//   - human-PR safety (#4074/#4076): a PR authored by a trusted human
//     (`allowed_authors`) is never queried, never returned, and never
//     written to — the TitlePage/tp-web-react#2312 regression.
// ============================================================================

/** Host login and fleet configuration used by the scoping cases. */
const HOST = "Vibecoderbot";
/** Sibling fleet host (`fleet_pr_authors`) — its PRs must still be rescued. */
const FLEET_MEMBER = "maintainer";
/** Trusted human (`allowed_authors`) — their PRs must never be adopted. */
const HUMAN_AUTHOR = "courtyen";
/** The human's PR number, mirroring TitlePage/tp-web-react#2312. */
const HUMAN_PR = 2312;

/**
 * Build a `gh` stub serving one sibling-fleet PR (#103) and one
 * human-authored PR (#2312).
 *
 * Each PR is returned only for its own `--author` query, so a scan scoped
 * to the push-capable maintenance set never sees the human's PR at all.
 * Every call is handed to `capture` so a test can assert nothing was ever
 * issued against the human PR.
 */
function makeFleetAuthoredPrGh(
  extras: Record<string, string> = {},
  capture?: (args: string[]) => void,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    capture?.(args);
    const key = args.join(" ");
    if (key.includes("pr list")) {
      if (key.includes(`--author ${FLEET_MEMBER}`)) {
        return Promise.resolve(JSON.stringify([
          {
            number: 103,
            headRefName: "milestone/69-cache",
            headRefOid: "sha103",
            baseRefName: "main",
            autoMergeRequest: null,
          },
        ]));
      }
      if (key.includes(`--author ${HUMAN_AUTHOR}`)) {
        return Promise.resolve(JSON.stringify([
          {
            number: HUMAN_PR,
            headRefName: "courtyen/hand-written-fix",
            headRefOid: "sha2312",
            baseRefName: "main",
            autoMergeRequest: null,
          },
        ]));
      }
      return Promise.resolve("[]");
    }
    for (const [pattern, response] of Object.entries(extras)) {
      if (key.includes(pattern)) return Promise.resolve(response);
    }
    return Promise.resolve("[]");
  };
}

/**
 * Whether a captured `gh` call is the *invitation* listing (Issue #4077).
 *
 * Both listings are `gh pr list --author …`; only the invitation listing
 * asks for the fields the invitation predicate needs, so the `--json`
 * argument tells them apart.
 */
function isInvitationListing(call: string[]): boolean {
  if (call[0] !== "pr" || call[1] !== "list") return false;
  const json = call[call.indexOf("--json") + 1] ?? "";
  return INVITATION_PR_FIELDS.every((field) => json.split(",").includes(field));
}

/** The `--author` value of a `pr list` call, when it has one. */
function authorOf(call: string[]): string | undefined {
  const idx = call.indexOf("--author");
  return idx >= 0 ? call[idx + 1] : undefined;
}

/**
 * The `--author` values a run of captured `gh` calls asked the
 * **maintenance** listing for.
 *
 * Issue #4077 added a second, separately-asserted listing for invited
 * human PRs, so this helper excludes it — a human login reaching the
 * maintenance listing is still the #4074 regression.
 */
function authorsQueried(calls: string[][]): string[] {
  return calls
    .filter((c) => c[0] === "pr" && c[1] === "list" && !isInvitationListing(c))
    .map((c) => authorOf(c))
    .filter((a): a is string => typeof a === "string");
}

/** The `--author` values the invitation listing asked for (Issue #4077). */
function invitationAuthorsQueried(calls: string[][]): string[] {
  return calls
    .filter(isInvitationListing)
    .map((c) => authorOf(c))
    .filter((a): a is string => typeof a === "string");
}

/**
 * Every captured `gh` call that mentions the human PR.
 *
 * All GitHub access — reads and writes alike — goes through the injected
 * runner, so an empty result proves no comment, label, reaction, merge or
 * push was issued against that PR.
 */
function callsMentioningHumanPr(calls: string[][]): string[] {
  return calls
    .map((c) => c.join(" "))
    .filter((key) => key.includes(String(HUMAN_PR)));
}

Deno.test("findPrCommentsToFix - sees a sibling fleet host's PR, never the human's (Issues #4023/#4076)", async () => {
  const calls: string[][] = [];
  const ghFn = makeFleetAuthoredPrGh({
    "issues/103/comments": JSON.stringify([
      {
        login: "reviewer",
        id: 900,
        body: "Please fix quality issues",
        thumbs_up: 0,
      },
    ]),
    [`issues/${HUMAN_PR}/comments`]: JSON.stringify([
      { login: "reviewer", id: 999, body: "Please fix CI", thumbs_up: 0 },
    ]),
  }, (args) => calls.push(args));

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    allowedAuthors: [HUMAN_AUTHOR],
    ghCommandFn: ghFn,
    isAuthorisedCommenter: (author: string) => author === "reviewer",
  }));

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value?.prNumber, 103);
    assertEquals(result.value?.commentId, "900");
  }
  assertEquals(authorsQueried(calls), [HOST, FLEET_MEMBER]);
  assertEquals(callsMentioningHumanPr(calls), []);
  // Issue #4077: the human is asked about *only* through the invitation
  // listing, and — carrying no invitation — is admitted by neither.
  assertEquals(invitationAuthorsQueried(calls), [HUMAN_AUTHOR]);
});

Deno.test("findFailedCiChecks - sees a sibling fleet host's PR, never the human's (Issues #4023/#4076)", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    const calls: string[][] = [];
    const ghFn = makeFleetAuthoredPrGh({
      "check-runs": JSON.stringify([
        {
          id: 300,
          name: "Quality Checks",
          status: "completed",
          conclusion: "failure",
        },
      ]),
      annotations: JSON.stringify([
        { path: "src/lib.rs", start_line: 1, message: "clippy" },
      ]),
    }, (args) => calls.push(args));

    const options: CiCheckScanOptions = {
      ...makeBaseScanOptions({
        githubUser: HOST,
        prAuthors: [FLEET_MEMBER],
        allowedAuthors: [HUMAN_AUTHOR],
        ghCommandFn: ghFn,
      }),
      stateDir: `${tmpDir}/.ci_state`,
      maxRetries: 3,
    };

    const result = await findFailedCiChecks(options);
    assertEquals(result.ok, true);
    if (result.ok) {
      assertEquals(result.value?.prNumber, 103);
      assertEquals(result.value?.checkName, "Quality Checks");
    }
    assertEquals(authorsQueried(calls), [HOST, FLEET_MEMBER]);
    assertEquals(callsMentioningHumanPr(calls), []);
    assertEquals(invitationAuthorsQueried(calls), [HUMAN_AUTHOR]);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("findFailedPrChecks - sees a sibling fleet host's PR, never the human's (Issues #4023/#4076)", async () => {
  const calls: string[][] = [];
  const ghFn = makeFleetAuthoredPrGh({
    // Matched in insertion order, so the narrower reads come first. The
    // job/step reads are what Issue #1579 routes on.
    annotations: JSON.stringify([{
      path: "a.ts",
      start_line: 1,
      message: "typo",
    }]),
    "check-runs/400": JSON.stringify({
      app: { slug: "github-actions" },
      details_url: "https://github.com/org/repo/actions/runs/1/job/400",
    }),
    "actions/jobs/400": JSON.stringify({
      steps: [{ name: "Run codespell", conclusion: "failure" }],
    }),
    "check-runs": JSON.stringify([
      { id: 400, name: "cspell", status: "completed", conclusion: "failure" },
    ]),
  }, (args) => calls.push(args));

  const result = await findFailedPrChecks(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    allowedAuthors: [HUMAN_AUTHOR],
    ghCommandFn: ghFn,
  }));

  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value?.prNumber, 103);
    assertEquals(result.value?.checkName, "cspell");
  }
  assertEquals(authorsQueried(calls), [HOST, FLEET_MEMBER]);
  assertEquals(callsMentioningHumanPr(calls), []);
  // Issue #4077: the human is asked about *only* through the invitation
  // listing, and — carrying no invitation — is admitted by neither.
  assertEquals(invitationAuthorsQueried(calls), [HUMAN_AUTHOR]);
});

Deno.test("ensureAutoMergeOnOpenPrs - covers a sibling fleet host's PR, never the human's (Issues #4023/#4076)", async () => {
  const enabledPrs: number[] = [];
  const calls: string[][] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({
      githubUser: HOST,
      prAuthors: [FLEET_MEMBER],
      allowedAuthors: [HUMAN_AUTHOR],
      ghCommandFn: makeFleetAuthoredPrGh({}, (args) => calls.push(args)),
    }),
    getRepoConfig: () => "",
    enableAutoMergeFn: (_repo: string, prNumber: number) => {
      enabledPrs.push(prNumber);
      return Promise.resolve({ result: "enabled", message: "OK" });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(enabledPrs, [103]);
  assertEquals(authorsQueried(calls), [HOST, FLEET_MEMBER]);
  assertEquals(callsMentioningHumanPr(calls), []);
  // Issue #4077: the human is asked about *only* through the invitation
  // listing, and — carrying no invitation — is admitted by neither.
  assertEquals(invitationAuthorsQueried(calls), [HUMAN_AUTHOR]);
});

Deno.test("PR maintenance author set equals the push-capable maintenance set for the same inputs (Issues #4075/#4076)", async () => {
  const allowedAuthors = [HUMAN_AUTHOR, "  ", HOST];
  const prAuthors = ["stsvcbot", FLEET_MEMBER];
  // Issue #4076: the scans act on PRs, so they resolve through the
  // push-capable set — `allowed_authors` humans are never queried.
  const expected = resolveFleetMaintenanceAuthorSet({
    githubUser: HOST,
    allowedAuthors,
    fleetPrAuthors: prAuthors,
  });
  assertEquals(expected.includes(HUMAN_AUTHOR), false);

  const collect = async (
    run: (capture: (args: string[]) => void) => Promise<unknown>,
  ): Promise<string[]> => {
    const calls: string[][] = [];
    await run((args) => calls.push(args));
    // Issue #4077: the invitation listing is asserted separately below.
    return authorsQueried(calls);
  };

  const makeGh = (capture: (args: string[]) => void) => (args: string[]) => {
    capture(args);
    return Promise.resolve("[]");
  };

  const commentAuthors = await collect((capture) =>
    findPrCommentsToFix(makeBaseScanOptions({
      githubUser: HOST,
      allowedAuthors,
      prAuthors,
      ghCommandFn: makeGh(capture),
    }))
  );
  assertEquals(commentAuthors, expected);

  const spellingAuthors = await collect((capture) =>
    findFailedPrChecks(makeBaseScanOptions({
      githubUser: HOST,
      allowedAuthors,
      prAuthors,
      ghCommandFn: makeGh(capture),
    }))
  );
  assertEquals(spellingAuthors, expected);

  const tmpDir = await Deno.makeTempDir();
  try {
    const ciAuthors = await collect((capture) =>
      findFailedCiChecks({
        ...makeBaseScanOptions({
          githubUser: HOST,
          allowedAuthors,
          prAuthors,
          ghCommandFn: makeGh(capture),
        }),
        stateDir: `${tmpDir}/.ci_state`,
      })
    );
    assertEquals(ciAuthors, expected);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }

  const autoMergeAuthors = await collect((capture) =>
    ensureAutoMergeOnOpenPrs({
      ...makeBaseScanOptions({
        githubUser: HOST,
        allowedAuthors,
        prAuthors,
        ghCommandFn: makeGh(capture),
      }),
      getRepoConfig: () => "",
      enableAutoMergeFn: () =>
        Promise.resolve({ result: "enabled", message: "OK" }),
    })
  );
  assertEquals(autoMergeAuthors, expected);
});

// ============================================================================
// Explicit invitation onto a human-authored PR (Issue #4077)
//
// The scans admit a human's PR only when that human handed it over — with
// the invite label or an @mention. Uninvited human PRs stay untouched (the
// #4074 regression case, covered by the four scoping tests above).
// ============================================================================

/** The invite label reused as the hand-over signal. */
const INVITE_LABEL = "work-on";

interface InvitedPrFixture {
  /** Labels returned by the invitation listing. */
  labels?: Array<{ name: string }>;
  /** Login the timeline reports as the most recent label adder. */
  labelledBy?: string;
  /** Comments returned by the invitation listing. */
  comments?: Array<{ author: { login: string }; body: string }>;
}

/**
 * Build a `gh` stub whose only open PR is the human's #2312.
 *
 * The maintenance listing (host / fleet authors) returns nothing; the
 * invitation listing returns the human's PR carrying `fixture`, and the
 * timeline answers the label-authorship check.
 */
function makeInvitedPrGh(
  fixture: InvitedPrFixture,
  extras: Record<string, string> = {},
  capture?: (args: string[]) => void,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    capture?.(args);
    const key = args.join(" ");
    if (key.includes("pr list")) {
      if (!key.includes(`--author ${HUMAN_AUTHOR}`)) {
        return Promise.resolve("[]");
      }
      return Promise.resolve(JSON.stringify([
        {
          number: HUMAN_PR,
          headRefName: "courtyen/hand-written-fix",
          headRefOid: "sha2312",
          baseRefName: "main",
          autoMergeRequest: null,
          author: { login: HUMAN_AUTHOR },
          labels: fixture.labels ?? [],
          comments: fixture.comments ?? [],
          reviews: [],
        },
      ]));
    }
    if (key.includes("timeline")) {
      const events = fixture.labelledBy === undefined ? [] : [{
        event: "labeled",
        label: { name: INVITE_LABEL },
        actor: { login: fixture.labelledBy },
        created_at: "2026-05-18T00:00:00Z",
      }];
      return Promise.resolve(JSON.stringify(events));
    }
    for (const [pattern, response] of Object.entries(extras)) {
      if (key.includes(pattern)) return Promise.resolve(response);
    }
    return Promise.resolve("[]");
  };
}

/**
 * A logger that records the invitation lines only — every admission of a
 * human PR must be traceable to its cause in the ordinary worker log.
 */
function makeRecordingLogger(lines: string[]): Logger {
  return {
    ...makeSilentLogger(),
    info: (message: string) => {
      if (message.startsWith("[pr-invitation]")) lines.push(message);
    },
  };
}

Deno.test("findPrCommentsToFix - admits a human PR the author labelled, and logs why (Issue #4077)", async () => {
  const lines: string[] = [];
  const ghFn = makeInvitedPrGh(
    { labels: [{ name: INVITE_LABEL }], labelledBy: HUMAN_AUTHOR },
    {
      [`issues/${HUMAN_PR}/comments`]: JSON.stringify([
        { login: "reviewer", id: 999, body: "Please fix CI", thumbs_up: 0 },
      ]),
    },
  );

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    allowedAuthors: [HUMAN_AUTHOR],
    logger: makeRecordingLogger(lines),
    ghCommandFn: ghFn,
    isAuthorisedCommenter: (author: string) => author === "reviewer",
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value?.prNumber, HUMAN_PR);
  assertEquals(lines, [
    `[pr-invitation] admitted repo=org/repo prNumber=${HUMAN_PR} ` +
    `author=${HUMAN_AUTHOR} via=label invitedBy=${HUMAN_AUTHOR}`,
  ]);
});

Deno.test("findPrCommentsToFix - an untrusted actor's label does not admit the PR (Issue #4077)", async () => {
  const lines: string[] = [];
  const ghFn = makeInvitedPrGh(
    { labels: [{ name: INVITE_LABEL }], labelledBy: "drive-by" },
    {
      [`issues/${HUMAN_PR}/comments`]: JSON.stringify([
        { login: "reviewer", id: 999, body: "Please fix CI", thumbs_up: 0 },
      ]),
    },
  );

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    allowedAuthors: [HUMAN_AUTHOR],
    logger: makeRecordingLogger(lines),
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => true,
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
  assertEquals(lines, []);
});

Deno.test("findPrCommentsToFix - the label alone, with no verifiable adder, does not admit (Issue #4077)", async () => {
  const ghFn = makeInvitedPrGh({ labels: [{ name: INVITE_LABEL }] }, {
    [`issues/${HUMAN_PR}/comments`]: JSON.stringify([
      { login: "reviewer", id: 999, body: "Please fix CI", thumbs_up: 0 },
    ]),
  });

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    allowedAuthors: [HUMAN_AUTHOR],
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => true,
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("findPrCommentsToFix - the label removed since the last scan revokes admission (Issue #4077)", async () => {
  const extras = {
    [`issues/${HUMAN_PR}/comments`]: JSON.stringify([
      { login: "reviewer", id: 999, body: "Please fix CI", thumbs_up: 0 },
    ]),
  };
  const options = (ghFn: (args: string[]) => Promise<string>) =>
    makeBaseScanOptions({
      githubUser: HOST,
      allowedAuthors: [HUMAN_AUTHOR],
      ghCommandFn: ghFn,
      isAuthorisedCommenter: (author: string) => author === "reviewer",
    });

  const admitted = await findPrCommentsToFix(options(
    makeInvitedPrGh(
      { labels: [{ name: INVITE_LABEL }], labelledBy: HUMAN_AUTHOR },
      extras,
    ),
  ));
  assertEquals(admitted.ok && admitted.value?.prNumber, HUMAN_PR);

  // Next scan: the human has dropped the label. The timeline still carries
  // the old `labeled` event, so only the current label set can revoke.
  const revoked = await findPrCommentsToFix(options(
    makeInvitedPrGh({ labels: [], labelledBy: HUMAN_AUTHOR }, extras),
  ));
  assertEquals(revoked.ok, true);
  if (revoked.ok) assertEquals(revoked.value, null);
});

Deno.test("ensureAutoMergeOnOpenPrs - admits a human PR whose author @mentioned the worker (Issue #4077)", async () => {
  const enabledPrs: number[] = [];
  const lines: string[] = [];
  const result = await ensureAutoMergeOnOpenPrs({
    ...makeBaseScanOptions({
      githubUser: HOST,
      prAuthors: [FLEET_MEMBER],
      allowedAuthors: [HUMAN_AUTHOR],
      logger: makeRecordingLogger(lines),
      ghCommandFn: makeInvitedPrGh({
        comments: [{
          author: { login: HUMAN_AUTHOR },
          body: `@${HOST} please land this once CI is green`,
        }],
      }),
    }),
    getRepoConfig: () => "",
    enableAutoMergeFn: (_repo: string, prNumber: number) => {
      enabledPrs.push(prNumber);
      return Promise.resolve({ result: "enabled", message: "OK" });
    },
  });

  assertEquals(result.ok, true);
  assertEquals(enabledPrs, [HUMAN_PR]);
  assertEquals(lines, [
    `[pr-invitation] admitted repo=org/repo prNumber=${HUMAN_PR} ` +
    `author=${HUMAN_AUTHOR} via=mention invitedBy=${HUMAN_AUTHOR}`,
  ]);
});

Deno.test("ensureAutoMergeOnOpenPrs - a quoted mention in a pasted log does not admit (Issue #4077)", async () => {
  const enabledPrs: number[] = [];
  const result = await ensureAutoMergeOnOpenPrs({
    ...makeBaseScanOptions({
      githubUser: HOST,
      allowedAuthors: [HUMAN_AUTHOR],
      ghCommandFn: makeInvitedPrGh({
        comments: [{
          author: { login: HUMAN_AUTHOR },
          body: "CI said:\n```\n@" + HOST + " please fix CI\n```\nignore that",
        }],
      }),
    }),
    getRepoConfig: () => "",
    enableAutoMergeFn: (_repo: string, prNumber: number) => {
      enabledPrs.push(prNumber);
      return Promise.resolve({ result: "enabled", message: "OK" });
    },
  });

  assertEquals(result.ok, true);
  assertEquals(enabledPrs, []);
});

Deno.test("findPrCommentsToFix - a fleet sibling's comment is not actionable without authorisation (Issue #4023)", async () => {
  // The fleet set widens *which PRs are scanned*, never who is trusted to
  // instruct the worker — a sibling's comment still needs the authorised
  // commenter / thumbs-up / trusted-bot check.
  const ghFn = makeFleetAuthoredPrGh({
    "issues/103/comments": JSON.stringify([
      { login: FLEET_MEMBER, id: 901, body: "do this", thumbs_up: 0 },
    ]),
  });

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    ghCommandFn: ghFn,
    isAuthorisedCommenter: () => false,
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("findPrCommentsToFix - self-skip guards still ignore the host's own comment and review (Issue #4023)", async () => {
  const ghFn = makeFleetAuthoredPrGh({
    "issues/103/comments": JSON.stringify([
      { login: HOST, id: 902, body: "my own note", thumbs_up: 5 },
    ]),
    "pulls/103/reviews": JSON.stringify([
      {
        login: HOST,
        id: 903,
        body: "my own review",
        state: "CHANGES_REQUESTED",
        commit_id: "sha103",
      },
    ]),
  });

  const result = await findPrCommentsToFix(makeBaseScanOptions({
    githubUser: HOST,
    prAuthors: [FLEET_MEMBER],
    ghCommandFn: ghFn,
    // Even a fully authorised host must not action its own comment.
    isAuthorisedCommenter: () => true,
  }));

  assertEquals(result.ok, true);
  if (result.ok) assertEquals(result.value, null);
});

Deno.test("ensureAutoMergeOnOpenPrs - an already-armed sync PR is not skipped: it reaches the close path (Issue #1967)", async () => {
  // GitHub retargets a sync PR onto the default branch when its milestone
  // branch is deleted and carries the arming with it, so "already armed" is
  // exactly the state the dangerous PR is found in. Skipping it here is how
  // VibeCoder#1957 stayed open long enough to be approved.
  const reached: number[] = [];
  const ghFn = (args: string[]): Promise<string> => {
    if (args.join(" ").includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        {
          number: 1957,
          headRefName: "sync/milestone-scan",
          autoMergeRequest: { mergeMethod: "MERGE" },
        },
        {
          number: 1960,
          headRefName: "issue-1960-fix",
          autoMergeRequest: { mergeMethod: "SQUASH" },
        },
      ]));
    }
    return Promise.resolve("[]");
  };

  const result = await ensureAutoMergeOnOpenPrs({
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    getRepoConfig: () => "",
    enableAutoMergeFn: (_repo: string, prNumber: number) => {
      reached.push(prNumber);
      return Promise.resolve({
        result: "closed_retargeted_sync",
        message: "closed, never merged",
      });
    },
  });

  assertEquals(result.ok, true);
  // Only the sync-shaped head goes through; the ordinary armed PR is still
  // skipped exactly as before.
  assertEquals(reached, [1957]);
});

// ============================================================================
// Issue #2502 — close the linked issue in the pass that merges its PR
// ============================================================================

Deno.test("ensureAutoMergeOnOpenPrs - a direct merge that lands closes the linked issue in the same pass (Issue #2502)", async () => {
  const closed: Array<[string, number, number]> = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "not_allowed", message: "not allowed" }),
    directMergeFn: () =>
      Promise.resolve({ kind: "landed" } as MergeAttemptOutcome),
    closeIssueIfMergedFn: (repo, issueNumber, prNumber) => {
      closed.push([repo, issueNumber, prNumber]);
      return Promise.resolve();
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(closed, [["org/repo", 10, 10]]);
  if (result.ok) assertEquals(result.value.enabledCount, 1);
});

Deno.test("ensureAutoMergeOnOpenPrs - arming native auto-merge does not close the issue: nothing has merged yet (Issue #2502)", async () => {
  let closes = 0;
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "enabled", message: "OK" }),
    closeIssueIfMergedFn: () => {
      closes++;
      return Promise.resolve();
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(closes, 0);
  if (result.ok) assertEquals(result.value.enabledCount, 1);
});

Deno.test("ensureAutoMergeOnOpenPrs - a PR merged directly onto an unprotected milestone base is landed, not a merge error, and closes its issue (Issue #2502)", async () => {
  const closed: number[] = [];
  const handled: MergeAttemptOutcome[] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    // What `enableAutoMerge` returns after its own SHA-pinned direct merge
    // onto an unprotected base (Issue #4375).
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "merged_directly", message: "merged" }),
    closeIssueIfMergedFn: (_repo, issueNumber) => {
      closed.push(issueNumber);
      return Promise.resolve();
    },
    handleMergeAttemptFn: (opts) => {
      handled.push(opts.outcome);
      return Promise.resolve({
        disposition: opts.outcome.kind === "landed" ? "landed" : "retry",
        branchUpdateRequested: false,
      });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(handled.map((h) => h.kind), ["landed"]);
  assertEquals(closed, [10]);
  if (result.ok) {
    assertEquals(result.value.enabledCount, 1);
    assertEquals(result.value.failedCount, 0);
  }
});

Deno.test("ensureAutoMergeOnOpenPrs - the issue number falls back to the PR title when the branch names none (Issue #2502)", async () => {
  const closed: number[] = [];
  const ghFn = (args: string[]): Promise<string> => {
    if (args.join(" ").includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        {
          number: 77,
          headRefName: "feature/no-number-here",
          title: "fix: something (Issue #42)",
          autoMergeRequest: null,
        },
      ]));
    }
    return Promise.resolve("[]");
  };
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: ghFn }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({ result: "not_allowed", message: "not allowed" }),
    directMergeFn: () =>
      Promise.resolve({ kind: "landed" } as MergeAttemptOutcome),
    closeIssueIfMergedFn: (_repo, issueNumber) => {
      closed.push(issueNumber);
      return Promise.resolve();
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(closed, [42]);
});

Deno.test("ensureAutoMergeOnOpenPrs - an unreadable base is a deferral, not a merge error (Issue #5693)", async () => {
  const handled: MergeAttemptOutcome[] = [];
  const options: AutoMergeOptions = {
    ...makeBaseScanOptions({ ghCommandFn: singleOpenPrGh() }),
    getRepoConfig: () => "",
    enableAutoMergeFn: () =>
      Promise.resolve({
        result: "deferred",
        deferral: "base-unreadable",
        message: "base branch could not be read",
      }),
    handleMergeAttemptFn: (opts) => {
      handled.push(opts.outcome);
      return Promise.resolve({
        disposition: "await_checks",
        branchUpdateRequested: false,
      });
    },
  };

  const result = await ensureAutoMergeOnOpenPrs(options);
  assertEquals(result.ok, true);
  assertEquals(handled, [{ kind: "milestone_route_unreadable" }]);
  if (result.ok) {
    assertEquals(result.value.failedCount, 0);
    assertEquals(result.value.skippedCount, 1);
  }
});
