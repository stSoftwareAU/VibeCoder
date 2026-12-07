/**
 * Tests for pr_issue_linking.ts — PR-to-issue linking (Issue #915).
 *
 * Uses Australian English throughout.
 */

import { assertEquals } from "@std/assert";
import { alwaysLanded } from "./fixtures/merge_landing_stub.ts";
import {
  closeDuplicatePrs,
  closeIssuesForMergedPrs,
  findClosedUnmergedPrForBranch,
  findExistingPrForBranch,
  findExistingPrForIssue,
  linkPrToIssue,
  postIssueLinkWithRetry,
  prTitleMatchesIssue,
  reopenPr,
  updatePrLabels,
  verifyIssueLinkComment,
} from "../lib/pr_issue_linking.ts";
import { IssueCache } from "../lib/issue_cache.ts";

// --- linkPrToIssue ---

Deno.test("pr_issue_linking - linkPrToIssue posts comment on issue", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await linkPrToIssue(
    "owner/repo",
    42,
    "https://github.com/owner/repo/pull/1",
    fn,
  );
  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]![0], "issue");
  assertEquals(calls[0]![1], "comment");
  assertEquals(calls[0]![2], "42");
});

Deno.test("pr_issue_linking - linkPrToIssue returns error on failure", async () => {
  const fn = async (): Promise<string> => {
    throw new Error("API failure");
  };
  const result = await linkPrToIssue(
    "owner/repo",
    42,
    "https://example.com/pull/1",
    fn,
  );
  assertEquals(result.ok, false);
});

Deno.test("pr_issue_linking - linkPrToIssue rejects non-URL prUrl (error message)", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  // Pass an error message instead of a URL — must not post a comment
  const result = await linkPrToIssue(
    "owner/repo",
    42,
    "No open PRs found in owner/repo",
    fn,
  );
  assertEquals(result.ok, false);
  assertEquals(calls.length, 0); // Must NOT post any comment
});

Deno.test("pr_issue_linking - linkPrToIssue rejects empty prUrl", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await linkPrToIssue("owner/repo", 42, "", fn);
  assertEquals(result.ok, false);
  assertEquals(calls.length, 0);
});

// --- verifyIssueLinkComment ---

Deno.test("pr_issue_linking - verifyIssueLinkComment returns true when comment exists", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      "Pull request https://github.com/owner/repo/pull/1 has been created",
    ]);
  };
  const result = await verifyIssueLinkComment(
    "owner/repo",
    42,
    "https://github.com/owner/repo/pull/1",
    fn,
  );
  assertEquals(result, true);
});

Deno.test("pr_issue_linking - verifyIssueLinkComment returns false when no matching comment", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify(["Some unrelated comment"]);
  };
  const result = await verifyIssueLinkComment(
    "owner/repo",
    42,
    "https://github.com/owner/repo/pull/1",
    fn,
  );
  assertEquals(result, false);
});

// --- postIssueLinkWithRetry ---

Deno.test("pr_issue_linking - postIssueLinkWithRetry succeeds on first try", async () => {
  let callCount = 0;
  const fn = async (args: string[]): Promise<string> => {
    callCount++;
    // verifyIssueLinkComment call returns no match
    if (args[0] === "api") return "[]";
    // linkPrToIssue call succeeds
    return "";
  };
  const result = await postIssueLinkWithRetry(
    "owner/repo",
    42,
    "https://example.com/pull/1",
    3,
    fn,
  );
  assertEquals(result.ok, true);
});

Deno.test("pr_issue_linking - postIssueLinkWithRetry skips when comment already exists", async () => {
  let linkCalls = 0;
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return '["Pull request https://example.com/pull/1 has been created"]';
    }
    linkCalls++;
    return "";
  };
  const result = await postIssueLinkWithRetry(
    "owner/repo",
    42,
    "https://example.com/pull/1",
    3,
    fn,
  );
  assertEquals(result.ok, true);
  assertEquals(linkCalls, 0); // Should not have attempted to post
});

// --- findExistingPrForBranch ---

Deno.test("pr_issue_linking - findExistingPrForBranch returns URL when PR exists", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return "https://github.com/owner/repo/pull/42\n";
  };
  const result = await findExistingPrForBranch("owner/repo", "fix-branch", fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/42");
  }
});

Deno.test("pr_issue_linking - findExistingPrForBranch returns error when no PR", async () => {
  const fn = async (_args: string[]): Promise<string> => "\n";
  const result = await findExistingPrForBranch("owner/repo", "nonexistent", fn);
  assertEquals(result.ok, false);
});

Deno.test("pr_issue_linking - findExistingPrForBranch returns error for empty branch", async () => {
  const fn = async (_args: string[]): Promise<string> => "";
  const result = await findExistingPrForBranch("owner/repo", "", fn);
  assertEquals(result.ok, false);
});

// --- findClosedUnmergedPrForBranch (Issue #3152) ---

Deno.test("pr_issue_linking - findClosedUnmergedPrForBranch returns closed-unmerged PR URL", async () => {
  const fn = async (_args: string[]): Promise<string> =>
    JSON.stringify([
      {
        number: 7,
        title: "Fix (#1)",
        mergedAt: null,
        closedAt: "2026-07-01T00:00:00Z",
      },
    ]);
  const result = await findClosedUnmergedPrForBranch(
    "owner/repo",
    "issue-1-fix",
    fn,
  );
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/7");
  }
});

Deno.test("pr_issue_linking - findClosedUnmergedPrForBranch skips merged PRs", async () => {
  const fn = async (_args: string[]): Promise<string> =>
    JSON.stringify([
      {
        number: 5,
        title: "Fix (#1)",
        mergedAt: "2026-07-01T00:00:00Z",
        closedAt: "2026-07-01T00:00:00Z",
      },
    ]);
  const result = await findClosedUnmergedPrForBranch(
    "owner/repo",
    "issue-1-fix",
    fn,
  );
  assertEquals(result.ok, false);
});

Deno.test("pr_issue_linking - findClosedUnmergedPrForBranch picks most recent when several", async () => {
  const fn = async (_args: string[]): Promise<string> =>
    JSON.stringify([
      {
        number: 3,
        title: "Fix (#1)",
        mergedAt: null,
        closedAt: "2026-06-01T00:00:00Z",
      },
      {
        number: 9,
        title: "Fix (#1)",
        mergedAt: null,
        closedAt: "2026-06-30T00:00:00Z",
      },
    ]);
  const result = await findClosedUnmergedPrForBranch(
    "owner/repo",
    "issue-1-fix",
    fn,
  );
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/9");
  }
});

Deno.test("pr_issue_linking - findClosedUnmergedPrForBranch returns error for empty branch", async () => {
  let called = false;
  const fn = async (_args: string[]): Promise<string> => {
    called = true;
    return "[]";
  };
  const result = await findClosedUnmergedPrForBranch("owner/repo", "", fn);
  assertEquals(result.ok, false);
  assertEquals(called, false);
});

Deno.test("pr_issue_linking - findClosedUnmergedPrForBranch returns error when none", async () => {
  const fn = async (_args: string[]): Promise<string> => "[]";
  const result = await findClosedUnmergedPrForBranch(
    "owner/repo",
    "issue-1-fix",
    fn,
  );
  assertEquals(result.ok, false);
});

// --- reopenPr (Issue #3152) ---

Deno.test("pr_issue_linking - reopenPr runs gh pr reopen", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await reopenPr("owner/repo", 7, fn);
  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.slice(0, 3), ["pr", "reopen", "7"]);
  assertEquals(calls[0]!.includes("owner/repo"), true);
});

Deno.test("pr_issue_linking - reopenPr rejects invalid PR number", async () => {
  let called = false;
  const fn = async (_args: string[]): Promise<string> => {
    called = true;
    return "";
  };
  const result = await reopenPr("owner/repo", 0, fn);
  assertEquals(result.ok, false);
  assertEquals(called, false);
});

Deno.test("pr_issue_linking - reopenPr surfaces gh failure as error", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    throw new Error("cannot reopen a merged pull request");
  };
  const result = await reopenPr("owner/repo", 5, fn);
  assertEquals(result.ok, false);
});

// --- findExistingPrForIssue ---

Deno.test("pr_issue_linking - findExistingPrForIssue finds by title pattern", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 1,
        title: "Fix: Bug fix (#42)",
        body: "",
        url: "https://github.com/owner/repo/pull/1",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/1");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds human-style '(Issue #N)' title", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 7,
        title: "Escape literal Liquid tags in pr-summary docs (Issue #1574)",
        body: "",
        url: "https://github.com/owner/repo/pull/7",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 1574, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/7");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds lowercase 'issue #N' title", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 8,
        title: "Some fix (issue #99)",
        body: "",
        url: "https://github.com/owner/repo/pull/8",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 99, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/8");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue does NOT match digit-prefix variants", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 9,
        title: "Cross-issue ref (#142)",
        body: "",
        url: "https://github.com/owner/repo/pull/9",
      },
    ]);
  };
  // Looking for #42 — must not match (#142)
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, false);
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds bracket-style '[#N]' title (Issue #106)", async () => {
  // PR GRQ-validation#844 was titled "[#836] …"; the paren-only pattern missed
  // it, so the existing-PR backstop failed to recognise the completed run.
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 844,
        title: "[#836] Forward the native memory budget to the Rust cache",
        body: "",
        url: "https://github.com/owner/repo/pull/844",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 836, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/844");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds '[Issue #N]' bracket title (Issue #106)", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 10,
        title: "Some fix [Issue #77]",
        body: "",
        url: "https://github.com/owner/repo/pull/10",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 77, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/10");
  }
});

Deno.test("pr_issue_linking - the bracket pattern still rejects digit-prefix variants (Issue #106)", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 11,
        title: "Cross ref [#142]",
        body: "",
        url: "https://github.com/owner/repo/pull/11",
      },
    ]);
  };
  // Looking for #42 — must not match [#142]
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, false);
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds by body marker", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 2,
        title: "Different title",
        body: "Some text <!-- vibe-worker-issue-42 --> more text",
        url: "https://github.com/owner/repo/pull/2",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/2");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue finds merged PR for issue", async () => {
  const fn = async (args: string[]): Promise<string> => {
    const stateIdx = args.indexOf("--state");
    const state = stateIdx >= 0 ? args[stateIdx + 1] : "open";
    if (state === "open") {
      return "[]";
    }
    if (state === "merged") {
      return JSON.stringify([
        {
          number: 99,
          title: "Fix: Already done (#42)",
          body: "",
          url: "https://github.com/owner/repo/pull/99",
        },
      ]);
    }
    return "[]";
  };
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, true);
  // The observable outcome is the selected merged-PR URL. We deliberately
  // do NOT assert the number of gh calls (Issue #2690): that would pin the
  // implementation to issuing two separate state-scoped queries. Folding
  // `--state open` and `--state merged` into a single `--state all` fetch
  // would return the identical URL and must keep passing. The sibling
  // "prefers open PR over merged" test already pins the WHAT — which PR is
  // selected — without constraining how many queries are issued.
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/99");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue prefers open PR over merged", async () => {
  const fn = async (args: string[]): Promise<string> => {
    const stateIdx = args.indexOf("--state");
    const state = stateIdx >= 0 ? args[stateIdx + 1] : "open";
    if (state === "open") {
      return JSON.stringify([
        {
          number: 10,
          title: "Fix: Open PR (#42)",
          body: "",
          url: "https://github.com/owner/repo/pull/10",
        },
      ]);
    }
    if (state === "merged") {
      return JSON.stringify([
        {
          number: 5,
          title: "Fix: Merged PR (#42)",
          body: "",
          url: "https://github.com/owner/repo/pull/5",
        },
      ]);
    }
    return "[]";
  };
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, true);
  if (result.ok) {
    assertEquals(result.value, "https://github.com/owner/repo/pull/10");
  }
});

Deno.test("pr_issue_linking - findExistingPrForIssue does not match partial issue numbers", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    return JSON.stringify([
      {
        number: 1,
        title: "Fix (#421)",
        body: "vibe-worker-issue-421",
        url: "https://example.com/pull/1",
      },
    ]);
  };
  const result = await findExistingPrForIssue("owner/repo", 42, fn);
  assertEquals(result.ok, false);
});

// --- closeDuplicatePrs ---

/**
 * Render a `gh pr list --json …,author,headRepositoryOwner,isCrossRepository`
 * payload for the branch under test (Issue #1264).
 *
 * `headRef` mirrors the `--head` the caller queried, and a PR whose head
 * owner differs from the repo owner is reported as cross-repository, the
 * way the API does.
 */
function prListJson(
  headRef: string,
  prs: Array<{ number: number; author: string; headOwner?: string }>,
): string {
  return JSON.stringify(
    prs.map((pr) => ({
      number: pr.number,
      title: `PR ${pr.number}`,
      baseRefName: "main",
      headRefName: headRef,
      author: { login: pr.author },
      headRepositoryOwner: { login: pr.headOwner ?? "owner" },
      isCrossRepository: (pr.headOwner ?? "owner") !== "owner",
    })),
  );
}

Deno.test("pr_issue_linking - closeDuplicatePrs returns 0 for invalid keepPrUrl (error message)", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("fix-branch", [{ number: 10, author: "vibe-bot" }]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  // Pass an error message instead of a URL — this is the bug from Issue #921
  const count = await closeDuplicatePrs(
    "owner/repo",
    "fix-branch",
    "No open PR found for issue #921",
    fn,
  );
  assertEquals(count, 0);
  assertEquals(closedPrs.length, 0); // Must NOT close any PRs
});

Deno.test("pr_issue_linking - closeDuplicatePrs returns 0 for non-URL keepPrUrl", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("fix-branch", [{ number: 5, author: "vibe-bot" }]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "fix-branch",
    "No open PRs found in owner/repo",
    fn,
  );
  assertEquals(count, 0);
  assertEquals(closedPrs.length, 0);
});

Deno.test("pr_issue_linking - closeDuplicatePrs closes duplicates and keeps specified PR", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("fix-branch", [
        { number: 10, author: "vibe-bot" },
        { number: 42, author: "vibe-bot" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "fix-branch",
    "https://github.com/owner/repo/pull/42",
    fn,
    { allowedAuthors: ["vibe-bot"], dryRun: false, log: () => {} },
  );
  assertEquals(count, 1);
  assertEquals(closedPrs.includes("10"), true);
  assertEquals(closedPrs.includes("42"), false);
});

// --- closeDuplicatePrs — ownership gate (Issue #1264) ---

Deno.test("pr_issue_linking - closeDuplicatePrs never closes an outsider's PR on the same branch", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "api") return "vibe-bot\n";
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("issue-42-fix", [
        { number: 42, author: "vibe-bot" },
        { number: 43, author: "vibe-bot" },
        { number: 99, author: "outsider" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    { dryRun: false, log: () => {} },
  );
  assertEquals(closedPrs, ["43"]);
  assertEquals(count, 1);
});

Deno.test("pr_issue_linking - closeDuplicatePrs skips a fork PR that shares the branch name", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("issue-42-fix", [
        { number: 42, author: "vibe-bot" },
        { number: 77, author: "vibe-bot", headOwner: "forker" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    { allowedAuthors: ["vibe-bot"], dryRun: false, log: () => {} },
  );
  assertEquals(closedPrs, []);
  assertEquals(count, 0);
});

Deno.test("pr_issue_linking - closeDuplicatePrs closes a fleet sibling's duplicate", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("issue-42-fix", [
        { number: 42, author: "vibe-bot" },
        { number: 43, author: "Sibling-Host" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    {
      allowedAuthors: ["vibe-bot", "sibling-host"],
      dryRun: false,
      log: () => {},
    },
  );
  assertEquals(closedPrs, ["43"]);
  assertEquals(count, 1);
});

Deno.test("pr_issue_linking - closeDuplicatePrs is report-only by default", async () => {
  const closedPrs: string[] = [];
  const logged: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("issue-42-fix", [
        { number: 42, author: "vibe-bot" },
        { number: 43, author: "vibe-bot" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    { allowedAuthors: ["vibe-bot"], log: (m) => logged.push(m) },
  );
  assertEquals(closedPrs, []);
  assertEquals(count, 1);
  assertEquals(logged.some((m) => m.includes("dry run")), true);
});

Deno.test("pr_issue_linking - closeDuplicatePrs closes nothing when the acting login is unresolvable", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "api") throw new Error("gh api user failed");
    if (args[0] === "pr" && args[1] === "list") {
      return prListJson("issue-42-fix", [
        { number: 42, author: "vibe-bot" },
        { number: 43, author: "vibe-bot" },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    { dryRun: false, log: () => {} },
  );
  assertEquals(closedPrs, []);
  assertEquals(count, 0);
});

Deno.test("pr_issue_linking - closeDuplicatePrs skips a candidate with no author (stale cache shape)", async () => {
  const closedPrs: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return JSON.stringify([
        {
          number: 42,
          title: "Keep",
          baseRefName: "main",
          headRefName: "issue-42-fix",
        },
        {
          number: 43,
          title: "Dup",
          baseRefName: "main",
          headRefName: "issue-42-fix",
        },
      ]);
    }
    if (args[0] === "pr" && args[1] === "close") {
      closedPrs.push(args[2]!);
    }
    return "";
  };
  const count = await closeDuplicatePrs(
    "owner/repo",
    "issue-42-fix",
    "https://github.com/owner/repo/pull/42",
    fn,
    { allowedAuthors: ["vibe-bot"], dryRun: false, log: () => {} },
  );
  assertEquals(closedPrs, []);
  assertEquals(count, 0);
});

Deno.test("pr_issue_linking - closeDuplicatePrs returns 0 for empty branch", async () => {
  const fn = async (_args: string[]): Promise<string> => "";
  const count = await closeDuplicatePrs(
    "owner/repo",
    "",
    "https://example.com/pull/1",
    fn,
  );
  assertEquals(count, 0);
});

// --- closeIssuesForMergedPrs ---

// Issue #1787: closeIssuesForMergedPrs now reads through
// `fetchMergedPRsByUser`, so the mocked `pr list` response must be the
// JSON shape `[{ number, title, headRefName }, ...]`.
const MOCK_MERGED_PRS = JSON.stringify([
  {
    number: 1,
    title: "Fix: Bug (#42)",
    headRefName: "issue-42",
    mergedAt: "2026-01-02T00:00:00Z",
  },
]);

Deno.test("pr_issue_linking - closeIssuesForMergedPrs closes open issues", async () => {
  const closedIssues: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return MOCK_MERGED_PRS;
    }
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      closedIssues.push(args[2]!);
    }
    return "";
  };
  const count = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    { verifyMergeLandedFn: alwaysLanded },
  );
  assertEquals(count, 1);
  assertEquals(closedIssues[0], "42");
});

// Issue #1528: a PR whose title names no issue but whose body says
// `Closes #N`, merged into a milestone branch, closes N — with a comment
// that says which branch the fix lives on.
const MILESTONE_LANDING = () =>
  Promise.resolve({
    landed: true as const,
    via: "milestone-route-open" as const,
    mergeCommit: "f00dcafe",
    baseRefName: "milestone/fix-scan-issues-20260906",
  });

Deno.test("pr_issue_linking - closeIssuesForMergedPrs closes the issues a PR body names, on a milestone branch, naming the branch (Issue #1528)", async () => {
  const closes: Array<{ issue: string; comment: string }> = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return JSON.stringify([{
        number: 1509,
        title:
          "🟡 close-duplicate-prs picks its victims by head-branch name alone",
        headRefName: "issue-1264",
        mergedAt: "2026-09-07T11:00:00Z",
        body: "Closes #1264\nFixes #1270",
      }]);
    }
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        labels: [],
        createdAt: "2026-09-05T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      closes.push({
        issue: args[2]!,
        comment: args[args.indexOf("--comment") + 1] ?? "",
      });
    }
    return "";
  };
  const count = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    { verifyMergeLandedFn: MILESTONE_LANDING },
  );
  assertEquals(count, 2);
  assertEquals(closes.map((c) => c.issue), ["1264", "1270"]);
  assertEquals(
    closes[0]!.comment.includes("PR #1509"),
    true,
    closes[0]!.comment,
  );
  assertEquals(
    closes[0]!.comment.includes("milestone/fix-scan-issues-20260906"),
    true,
    closes[0]!.comment,
  );
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs on the default branch keeps the plain comment (Issue #1528)", async () => {
  const comments: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") return MOCK_MERGED_PRS;
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      comments.push(args[args.indexOf("--comment") + 1] ?? "");
    }
    return "";
  };
  await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    {
      verifyMergeLandedFn: alwaysLanded,
    },
  );
  assertEquals(comments, ["Closed automatically — PR #1 has been merged."]);
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs skips closed issues", async () => {
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return MOCK_MERGED_PRS;
    }
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({ state: "CLOSED", labels: [] });
    }
    return "";
  };
  const count = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    { verifyMergeLandedFn: alwaysLanded },
  );
  assertEquals(count, 0);
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs skips planning issues (Issue #1193)", async () => {
  const closedIssues: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return MOCK_MERGED_PRS;
    }
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        labels: [{ name: "planning" }],
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      closedIssues.push(args[2]!);
    }
    return "";
  };
  const count = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    { verifyMergeLandedFn: alwaysLanded },
  );
  assertEquals(count, 0);
  assertEquals(closedIssues.length, 0);
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs closes non-planning issues normally (Issue #1193)", async () => {
  const closedIssues: string[] = [];
  const fn = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return MOCK_MERGED_PRS;
    }
    if (args[0] === "issue" && args[1] === "view") {
      return JSON.stringify({
        state: "OPEN",
        labels: [{ name: "enhancement" }],
        createdAt: "2026-01-01T00:00:00Z",
      });
    }
    if (args[0] === "issue" && args[1] === "close") {
      closedIssues.push(args[2]!);
    }
    return "";
  };
  const count = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    fn,
    "planning",
    undefined,
    { verifyMergeLandedFn: alwaysLanded },
  );
  assertEquals(count, 1);
  assertEquals(closedIssues[0], "42");
});

// --- updatePrLabels (Issue #1189) ---

Deno.test("pr_issue_linking - updatePrLabels adds labels to PR", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await updatePrLabels(
    "owner/repo",
    5,
    ["bug", "priority-high"],
    fn,
  );
  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0]![0], "pr");
  assertEquals(calls[0]![1], "edit");
  assertEquals(calls[0]![2], "5");
  assertEquals(calls[0]!.includes("--add-label"), true);
  assertEquals(calls[0]!.includes("bug"), true);
  assertEquals(calls[0]!.includes("priority-high"), true);
});

Deno.test("pr_issue_linking - updatePrLabels returns ok for empty labels", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await updatePrLabels("owner/repo", 5, [], fn);
  assertEquals(result.ok, true);
  assertEquals(calls.length, 0, "Should not call gh for empty labels");
});

Deno.test("pr_issue_linking - updatePrLabels handles API errors gracefully", async () => {
  const fn = async (_args: string[]): Promise<string> => {
    throw new Error("API rate limit exceeded");
  };
  const result = await updatePrLabels("owner/repo", 5, ["bug"], fn);
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(
      result.error.message.includes("Failed to update labels"),
      true,
    );
  }
});

// --- updatePrLabels workflow-label filtering (Issue #1711) ---

Deno.test("pr_issue_linking - updatePrLabels drops workflow labels (Issue #1711)", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  // Mix workflow labels with content labels — only content labels should reach gh.
  const result = await updatePrLabels(
    "owner/repo",
    5,
    ["work-on", "top-priority", "planning", "bug", "priority-high"],
    fn,
  );
  assertEquals(result.ok, true);
  assertEquals(calls.length, 1);
  const args = calls[0]!;
  assertEquals(
    args.includes("bug"),
    true,
    "content label 'bug' should be applied",
  );
  assertEquals(
    args.includes("priority-high"),
    true,
    "content label 'priority-high' should be applied",
  );
  assertEquals(
    args.includes("work-on"),
    false,
    "workflow label 'work-on' must not reach the PR",
  );
  assertEquals(
    args.includes("top-priority"),
    false,
    "workflow label 'top-priority' must not reach the PR",
  );
  assertEquals(
    args.includes("planning"),
    false,
    "workflow label 'planning' must not reach the PR",
  );
});

Deno.test("pr_issue_linking - updatePrLabels skips gh when only workflow labels supplied (Issue #1711)", async () => {
  const calls: string[][] = [];
  const fn = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "";
  };
  const result = await updatePrLabels(
    "owner/repo",
    5,
    ["work-on", "help wanted", "needs-human", "claude", "top-priority"],
    fn,
  );
  assertEquals(result.ok, true);
  assertEquals(
    calls.length,
    0,
    "no gh call should be made when every label is a workflow label",
  );
});

// =============================================================================
// Issue #1787: cache-routed paths
// =============================================================================

async function makeTempCache(): Promise<
  { cache: IssueCache; cleanup: () => Promise<void> }
> {
  const dir = await Deno.makeTempDir({ prefix: "pr-link-cache-" });
  const cache = new IssueCache(dir);
  return {
    cache,
    cleanup: () => Deno.remove(dir, { recursive: true }).catch(() => undefined),
  };
}

Deno.test("pr_issue_linking - findExistingPrForBranch hits cache on second call", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let callCount = 0;
    const fn = async (_args: string[]): Promise<string> => {
      callCount++;
      return JSON.stringify([
        {
          number: 1,
          title: "Fix",
          baseRefName: "main",
          headRefName: "fix-branch",
          body: "",
          url: "https://github.com/o/r/pull/1",
        },
      ]);
    };
    const a = await findExistingPrForBranch("o/r", "fix-branch", fn, cache);
    const b = await findExistingPrForBranch("o/r", "fix-branch", fn, cache);
    assertEquals(a.ok, true);
    assertEquals(b.ok, true);
    assertEquals(callCount, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("pr_issue_linking - findExistingPrForBranch returns error when cache has no head match", async () => {
  // Issue #1796: refactored to use `fetchPRsByBranch`, which delegates
  // the `--head` filter to gh server-side. The mock now returns an
  // empty list to simulate "no PR for this branch" — the previous
  // fixture, which returned a PR with a non-matching headRefName, no
  // longer makes sense for the narrow per-branch helper.
  const { cache, cleanup } = await makeTempCache();
  try {
    const fn = async (_args: string[]): Promise<string> => "[]";
    const result = await findExistingPrForBranch(
      "o/r",
      "fix-branch",
      fn,
      cache,
    );
    assertEquals(result.ok, false);
  } finally {
    await cleanup();
  }
});

Deno.test("pr_issue_linking - closeDuplicatePrs invalidates cache after closing", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const fn = async (args: string[]): Promise<string> => {
      calls.push(args);
      const argsStr = args.join(" ");
      // fetchAllOpenPRs lookup
      if (args[0] === "pr" && args[1] === "list") {
        return JSON.stringify([
          {
            number: 100,
            title: "Keep",
            baseRefName: "main",
            headRefName: "fix-branch",
            author: { login: "vibe-bot" },
            headRepositoryOwner: { login: "o" },
            isCrossRepository: false,
          },
          {
            number: 101,
            title: "Dup",
            baseRefName: "main",
            headRefName: "fix-branch",
            author: { login: "vibe-bot" },
            headRepositoryOwner: { login: "o" },
            isCrossRepository: false,
          },
        ]);
      }
      // pr close
      if (argsStr.startsWith("pr close")) return "";
      return "";
    };

    const closed = await closeDuplicatePrs(
      "o/r",
      "fix-branch",
      "https://github.com/o/r/pull/100",
      fn,
      { cache, allowedAuthors: ["vibe-bot"], dryRun: false, log: () => {} },
    );
    assertEquals(closed, 1);

    // Issue #1796: cache key migrated from the broad `prs_open_all`
    // to the narrow `prs_branch_open_<branch>`. Verify the per-branch
    // entry was invalidated after the close.
    const cached = await cache.read<unknown[]>(
      "o/r",
      "prs_branch_open_fix-branch",
    );
    assertEquals(cached, null);
  } finally {
    await cleanup();
  }
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs invalidates issues_all on closure", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // Pre-populate the issues_all cache to verify invalidation.
    await cache.write("o/r", "issues_all", [{ number: 1 }]);

    const fn = async (args: string[]): Promise<string> => {
      if (args[0] === "pr" && args[1] === "list") {
        return JSON.stringify([
          {
            number: 5,
            title: "Fix (#42)",
            headRefName: "issue-42",
            mergedAt: "2026-01-02T00:00:00Z",
          },
        ]);
      }
      if (args[0] === "issue" && args[1] === "view") {
        return JSON.stringify({
          state: "OPEN",
          labels: [],
          createdAt: "2026-01-01T00:00:00Z",
        });
      }
      // issue close
      return "";
    };

    const count = await closeIssuesForMergedPrs(
      ["o/r"],
      "bot",
      fn,
      "planning",
      cache,
      { verifyMergeLandedFn: alwaysLanded },
    );
    assertEquals(count, 1);

    const cached = await cache.read<unknown>("o/r", "issues_all");
    assertEquals(
      cached,
      null,
      "issues_all cache must be invalidated after closure",
    );
  } finally {
    await cleanup();
  }
});

Deno.test("pr_issue_linking - closeIssuesForMergedPrs reuses prs_merged cache across repos", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let mergedListCalls = 0;
    const fn = async (args: string[]): Promise<string> => {
      if (args[0] === "pr" && args[1] === "list") {
        // Issue #2409: the merged listing also notes the author's open PRs —
        // one cheap, cached lookup — so count the listing this test is about.
        if (args.includes("merged")) mergedListCalls++;
        return JSON.stringify([]);
      }
      return "";
    };
    await closeIssuesForMergedPrs(["o/r"], "bot", fn, "planning", cache, {
      verifyMergeLandedFn: alwaysLanded,
    });
    await closeIssuesForMergedPrs(["o/r"], "bot", fn, "planning", cache, {
      verifyMergeLandedFn: alwaysLanded,
    });
    assertEquals(
      mergedListCalls,
      1,
      "second invocation should be served from cache",
    );
  } finally {
    await cleanup();
  }
});

// --- closeIssuesForMergedPrs reconcile watermark (Issue #4256) ---

/** Call-recording gh mock for the watermark tests. */
function createRecordingGh(handlers: {
  prs: string;
  view?: (issueNumber: string) => string | Error;
}) {
  const calls: string[][] = [];
  const closed: string[] = [];
  const fn = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(handlers.prs);
    }
    if (args[0] === "issue" && args[1] === "view") {
      const answer = handlers.view?.(args[2]!) ??
        JSON.stringify({
          state: "OPEN",
          labels: [],
          createdAt: "2026-01-01T00:00:00Z",
        });
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer);
    }
    if (args[0] === "issue" && args[1] === "close") {
      closed.push(args[2]!);
    }
    return Promise.resolve("");
  };
  return { fn, calls, closed };
}

/**
 * `owner/repo`'s processed PR numbers in the v2 state file (Issue #2831). No
 * file yet means nothing was processed — the sweep only writes on a change.
 */
async function processedFor(path: string): Promise<number[]> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return [];
    throw err;
  }
  const state = JSON.parse(text);
  assertEquals(state.version, 2);
  return state.repos["owner/repo"]?.processed ?? [];
}

Deno.test("merged reconciliation bounds work and retries the remainder", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/state.json`;
    const prs = JSON.stringify([5, 6, 7].map((number) => ({
      number,
      title: `Fix (#${number + 40})`,
      headRefName: `issue-${number}`,
      mergedAt: "2026-01-02T00:00:00Z",
    })));
    const first = createRecordingGh({
      prs,
      view: () => JSON.stringify({ state: "CLOSED", labels: [] }),
    });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot",
      first.fn,
      "planning",
      undefined,
      { watermarkPath, maxPullRequests: 1, rotation: 0 },
    );
    assertEquals(
      first.calls.filter((c) => c[0] === "issue" && c[1] === "view").length,
      1,
    );
    assertEquals(await processedFor(watermarkPath), [5]);
    const next = createRecordingGh({
      prs,
      view: () => JSON.stringify({ state: "CLOSED", labels: [] }),
    });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot",
      next.fn,
      "planning",
      undefined,
      { watermarkPath, maxPullRequests: 1, rotation: 0 },
    );
    assertEquals(await processedFor(watermarkPath), [5, 6]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("merged reconciliation rotates past a repeatedly held-back PR", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${dir}/state.json`;
    const prs = JSON.stringify([5, 6].map((number) => ({
      number,
      title: `Fix (#${number + 40})`,
      headRefName: `issue-${number}`,
      mergedAt: "2026-01-02T00:00:00Z",
    })));
    const makeGh = () =>
      createRecordingGh({
        prs,
        view: (issue) =>
          issue === "45"
            ? new Error("temporary failure")
            : JSON.stringify({ state: "CLOSED", labels: [] }),
      });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot",
      makeGh().fn,
      "planning",
      undefined,
      {
        watermarkPath,
        maxPullRequests: 1,
        rotation: 0,
        logger: { warn: () => {} },
      },
    );
    assertEquals(await processedFor(watermarkPath), []);
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot",
      makeGh().fn,
      "planning",
      undefined,
      {
        watermarkPath,
        maxPullRequests: 1,
        rotation: 1,
        logger: { warn: () => {} },
      },
    );
    assertEquals(await processedFor(watermarkPath), [6]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("merged reconciliation does not mark unfinished work when its GitHub call budget runs out", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/state.json`;
    const prs = JSON.stringify([{
      number: 5,
      title: "Fix (#42)",
      headRefName: "issue-42",
      mergedAt: "2026-01-02T00:00:00Z",
    }]);
    const gh = createRecordingGh({ prs });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot",
      gh.fn,
      "planning",
      undefined,
      { watermarkPath, maxGhCalls: 1 },
    );
    assertEquals(gh.calls.length, 1);
    assertEquals(await processedFor(watermarkPath), []);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - the reconcile watermark suppresses issue views on the next cycle (Issue #4256)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const prs = JSON.stringify([
      {
        number: 5,
        title: "Fix: Bug (#42)",
        headRefName: "issue-42",
        mergedAt: "2026-01-02T00:00:00Z",
      },
    ]);

    const first = createRecordingGh({ prs });
    const c1 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      first.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c1, 1);
    assertEquals(first.closed, ["42"]);

    // Same 30-PR window next cycle: PR 5 is at the watermark, so the
    // only call is the merged-PR list itself — no issue views.
    const second = createRecordingGh({ prs });
    const c2 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      second.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c2, 0);
    const viewCalls = second.calls.filter((c) =>
      c[0] === "issue" && c[1] === "view"
    );
    assertEquals(
      viewCalls.length,
      0,
      "already-reconciled PRs must not be re-viewed",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a failed issue view leaves the PR unprocessed for retry (Issues #4256, #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const prs = JSON.stringify([
      {
        number: 7,
        title: "Fix: Bug (#77)",
        headRefName: "issue-77",
        mergedAt: "2026-01-02T00:00:00Z",
      },
    ]);

    const failing = createRecordingGh({
      prs,
      view: () => new Error("GraphQL: API rate limit already exceeded"),
    });
    const c1 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      failing.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c1, 0);
    assertEquals(
      await processedFor(watermarkPath),
      [],
      "a failed reconciliation must not be marked processed",
    );

    // Next cycle the view succeeds and the issue is closed.
    const good = createRecordingGh({ prs });
    const c2 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      good.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c2, 1);
    assertEquals(good.closed, ["77"]);
    assertEquals(await processedFor(watermarkPath), [7]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a merged PR naming an issue that does not exist is finished, not retried for ever (Issue #5075)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const prs = JSON.stringify([
      {
        number: 5020,
        title: "Fix: Bug (#77)",
        headRefName: "issue-77",
        mergedAt: "2026-01-02T00:00:00Z",
        body: "Closes #5394",
      },
    ]);
    const open = JSON.stringify({
      state: "OPEN",
      labels: [],
      createdAt: "2026-01-01T00:00:00Z",
    });
    const view = (n: string): string | Error =>
      n === "5394"
        ? new Error(
          "gh command failed (exit 1): GraphQL: Could not resolve to an issue or pull request with the number of 5394. (repository.issue)",
        )
        : open;
    const logs: Array<{ message: string; level?: "info" | "warn" | "error" }> =
      [];
    const warns: string[] = [];
    const options = {
      verifyMergeLandedFn: alwaysLanded,
      watermarkPath,
      logFn: (message: string, level?: "info" | "warn" | "error") => {
        logs.push({ message, level });
      },
      logger: {
        warn: (m: string) => {
          warns.push(m);
        },
      },
    };

    const first = createRecordingGh({ prs, view });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      first.fn,
      "planning",
      undefined,
      options,
    );
    assertEquals(first.closed, ["77"]);
    assertEquals(await processedFor(watermarkPath), [5020]);
    assertEquals(warns, []);
    assertEquals(logs.length, 1);
    assertEquals(logs[0]!.level, "info");
    for (
      const part of [
        "#5394",
        "PR #5020",
        "Could not resolve to an issue or pull request",
      ]
    ) {
      assertEquals(
        logs[0]!.message.includes(part),
        true,
        `log should mention ${part}: ${logs[0]!.message}`,
      );
    }

    const second = createRecordingGh({ prs, view });
    await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      second.fn,
      "planning",
      undefined,
      options,
    );
    assertEquals(second.closed, [], "no further issue is closed");
    assertEquals(await processedFor(watermarkPath), [5020]);
    assertEquals(logs.length, 1, "logged once only");
    assertEquals(warns, []);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a transient failure on an issue view is still held back (Issue #5075)", async () => {
  const messages = [
    "gh command failed (exit 1): HTTP 502: Bad Gateway (https://api.github.com/graphql)",
    "gh command failed (exit 1): GraphQL: API rate limit already exceeded for user ID 1.",
    'gh command failed (exit 1): Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: i/o timeout',
  ];
  for (const message of messages) {
    const tempDir = await Deno.makeTempDir();
    try {
      const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
      const prs = JSON.stringify([
        {
          number: 5020,
          title: "Fix: Bug (#77)",
          headRefName: "issue-77",
          mergedAt: "2026-01-02T00:00:00Z",
          body: "Closes #5394",
        },
      ]);
      const logs: Array<
        { message: string; level?: "info" | "warn" | "error" }
      > = [];
      const warns: string[] = [];
      const open = JSON.stringify({
        state: "OPEN",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
      });
      const gh = createRecordingGh({
        prs,
        view: (n) => n === "5394" ? new Error(message) : open,
      });
      await closeIssuesForMergedPrs(
        ["owner/repo"],
        "bot-user",
        gh.fn,
        "planning",
        undefined,
        {
          verifyMergeLandedFn: alwaysLanded,
          watermarkPath,
          logFn: (m: string, level?: "info" | "warn" | "error") => {
            logs.push({ message: m, level });
          },
          logger: {
            warn: (m: string) => {
              warns.push(m);
            },
          },
        },
      );
      assertEquals(await processedFor(watermarkPath), []);
      assertEquals(gh.closed, ["77"]);
      assertEquals(warns.length, 1);
      assertEquals(warns[0]!.includes("held back for retry"), true);
      assertEquals(
        warns[0]!.includes(message.replace("gh command failed (exit 1): ", "")),
        true,
        warns[0],
      );
      assertEquals(
        logs.some((l) => l.level === "info" && l.message.includes("#5394")),
        false,
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  }
});

Deno.test("pr_issue_linking - a planning-label skip leaves the PR unprocessed (Issues #4256, #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const prs = JSON.stringify([
      {
        number: 9,
        title: "Plan: Feature (#90)",
        headRefName: "issue-90",
        mergedAt: "2026-01-02T00:00:00Z",
      },
    ]);

    const planning = createRecordingGh({
      prs,
      view: () =>
        JSON.stringify({
          state: "OPEN",
          labels: [{ name: "planning" }],
          createdAt: "2026-01-01T00:00:00Z",
        }),
    });
    const c1 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      planning.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c1, 0);
    assertEquals(
      await processedFor(watermarkPath),
      [],
      "a planning issue stays deliberately open — keep re-checking it " +
        "until the label comes off or the issue closes",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- closeIssuesForMergedPrs processed-set store (Issue #2831) ---

/** A merged PR fixing `issue`, as the `gh pr list` listing returns it. */
function mergedPr(number: number, issue: number) {
  return {
    number,
    title: `Fix: Bug (#${issue})`,
    headRefName: `issue-${issue}`,
    mergedAt: "2026-01-02T00:00:00Z",
  };
}

/** Records warnings so a test can assert a failure was logged, not swallowed. */
function recordingWarn() {
  const warnings: string[] = [];
  return { warnings, logger: { warn: (m: string) => warnings.push(m) } };
}

Deno.test("pr_issue_linking - a lower-numbered PR merged after a processed higher one still closes its issue (Issue #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    await Deno.writeTextFile(
      watermarkPath,
      JSON.stringify({
        version: 2,
        repos: { "owner/repo": { processed: [200] } },
      }),
    );
    const gh = createRecordingGh({
      prs: JSON.stringify([mergedPr(150, 15), mergedPr(200, 20)]),
    });
    const closed = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      gh.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(closed, 1);
    assertEquals(gh.closed, ["15"]);
    const views = gh.calls.filter((c) => c[0] === "issue" && c[1] === "view");
    assertEquals(views.map((c) => c[2]), ["15"], "PR 200 is not re-examined");
    assertEquals(await processedFor(watermarkPath), [150, 200]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a legacy v1 watermark file re-examines the whole window once (Issue #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    // v1 said everything up to 300 was done — the out-of-order bug's shape.
    await Deno.writeTextFile(
      watermarkPath,
      JSON.stringify({ "owner/repo": 300 }),
    );
    const prs = JSON.stringify([mergedPr(100, 10), mergedPr(200, 20)]);
    const first = createRecordingGh({
      prs,
      // Issue 20 was closed long ago: closing it again must stay a no-op.
      view: (issue) =>
        JSON.stringify({
          state: issue === "20" ? "CLOSED" : "OPEN",
          labels: [],
          createdAt: "2026-01-01T00:00:00Z",
        }),
    });
    const c1 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      first.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c1, 1);
    assertEquals(first.closed, ["10"]);
    assertEquals(await processedFor(watermarkPath), [100, 200]);

    const second = createRecordingGh({ prs });
    const c2 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      second.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c2, 0);
    assertEquals(
      second.calls.filter((c) => c[0] === "issue").length,
      0,
      "the catch-up examines each PR once, then marks it",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a failed merged-PR fetch leaves the state file byte-identical and is logged (Issue #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const original = JSON.stringify({
      version: 2,
      repos: {
        "owner/repo": { processed: [1, 2, 3] },
        "owner/other": { processed: [9] },
      },
    });
    await Deno.writeTextFile(watermarkPath, original);
    const fn = (args: string[]): Promise<string> =>
      args[0] === "pr" && args[1] === "list"
        ? Promise.reject(new Error("GraphQL: API rate limit already exceeded"))
        : Promise.resolve("");
    const { warnings, logger } = recordingWarn();
    const closed = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath, logger },
    );
    assertEquals(closed, 0);
    assertEquals(await Deno.readTextFile(watermarkPath), original);
    assertEquals(warnings.length, 1);
    assertEquals(warnings[0]!.includes("owner/repo"), true);
    assertEquals(warnings[0]!.includes("API rate limit"), true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a PR whose issue close failed is not marked and is retried next sweep (Issue #2831)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const prs = JSON.stringify([mergedPr(40, 44), mergedPr(41, 45)]);
    const good = createRecordingGh({ prs });
    const failingClose = (args: string[]): Promise<string> =>
      args[0] === "issue" && args[1] === "close" && args[2] === "44"
        ? Promise.reject(new Error("HTTP 502"))
        : good.fn(args);
    const c1 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      failingClose,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c1, 1);
    assertEquals(good.closed, ["45"]);
    assertEquals(await processedFor(watermarkPath), [41]);

    const retry = createRecordingGh({ prs });
    const c2 = await closeIssuesForMergedPrs(
      ["owner/repo"],
      "bot-user",
      retry.fn,
      "planning",
      undefined,
      { verifyMergeLandedFn: alwaysLanded, watermarkPath },
    );
    assertEquals(c2, 1);
    assertEquals(retry.closed, ["44"]);
    assertEquals(await processedFor(watermarkPath), [40, 41]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("pr_issue_linking - a failed per-issue close is logged once naming the repo, issue and PR (Issue #2902)", async () => {
  const prs = JSON.stringify([mergedPr(40, 44)]);
  const good = createRecordingGh({ prs });
  const failingClose = (args: string[]): Promise<string> =>
    args[0] === "issue" && args[1] === "close" && args[2] === "44"
      ? Promise.reject(new Error("HTTP 502"))
      : good.fn(args);
  const { warnings, logger } = recordingWarn();
  const closed = await closeIssuesForMergedPrs(
    ["owner/repo"],
    "bot-user",
    failingClose,
    "planning",
    undefined,
    { verifyMergeLandedFn: alwaysLanded, logger },
  );
  assertEquals(closed, 0);
  assertEquals(warnings.length, 1);
  assertEquals(warnings[0]!.includes("owner/repo"), true);
  assertEquals(warnings[0]!.includes("#44"), true);
  assertEquals(warnings[0]!.includes("#40"), true);
  assertEquals(warnings[0]!.includes("HTTP 502"), true);
});

Deno.test("pr_issue_linking - prTitleMatchesIssue accepts paren and bracket styles, rejects prefixes (Issue #106)", () => {
  // Accepted delimiter styles.
  for (
    const title of [
      "Fix (#42)",
      "Fix (Issue #42)",
      "Fix (issue #42)",
      "[#42] Fix",
      "[Issue #42] Fix",
      "[issue #42] Fix",
    ]
  ) {
    assertEquals(prTitleMatchesIssue(title, 42), true, title);
  }
  // Digit-prefix / suffix variants must NOT match (closing delimiter guards it).
  for (
    const title of ["Ref (#142)", "Ref [#142]", "Ref (#420)", "Ref [#420]"]
  ) {
    assertEquals(prTitleMatchesIssue(title, 42), false, title);
  }
});

// ---------------------------------------------------------------------------
// Fork-headed PRs are not evidence (Issue #1124)
// ---------------------------------------------------------------------------

Deno.test("pr_issue_linking - findExistingPrForIssue ignores a fork-headed PR", async () => {
  // A PR title and body are text anybody may write on a public repository.
  // Reading a stranger's PR as "already handled" starves the issue, so the
  // uncached path drops fork-headed rows just as the cached path does.
  const lines: string[] = [];
  const fn = (_args: string[]): Promise<string> =>
    Promise.resolve(JSON.stringify([
      {
        number: 99,
        title: "Fix: Bug fix (#42)",
        body: "",
        url: "https://github.com/owner/repo/pull/99",
        author: { login: "drive-by-account" },
        isCrossRepository: true,
      },
    ]));
  const result = await findExistingPrForIssue(
    "owner/repo",
    42,
    fn,
    undefined,
    undefined,
    (message) => lines.push(message),
  );
  assertEquals(result.ok, false);
  assertEquals(lines.length, 3);
  assertEquals(lines[0]?.includes("drive-by-account"), true);
});

Deno.test("pr_issue_linking - findExistingPrForIssue asks who opened each PR", async () => {
  const calls: string[][] = [];
  const fn = (args: string[]): Promise<string> => {
    calls.push(args);
    return Promise.resolve("[]");
  };
  await findExistingPrForIssue(
    "owner/repo",
    42,
    fn,
    undefined,
    undefined,
    () => {},
  );
  const json = calls[0]![calls[0]!.indexOf("--json") + 1] ?? "";
  assertEquals(json.split(",").includes("author"), true);
  assertEquals(json.split(",").includes("isCrossRepository"), true);
});
