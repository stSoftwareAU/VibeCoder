/**
 * Tests for issue_query.ts (Issue #910).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  type ClosedPR,
  createMilestoneBranchName,
  fetchAllClosedIssues,
  fetchAllIssues,
  fetchAllOpenPRs,
  fetchClosedIssuesByMilestone,
  fetchClosedIssuesByMilestoneNumber,
  fetchIssuesByLabel,
  fetchMergedPRsByIssueBranch,
  fetchMergedPRsByUser,
  fetchOpenIssuesByMilestone,
  fetchOpenMilestoneClosedCounts,
  fetchOpenPRsByUser,
  fetchOpenPRsForFleet,
  fetchRecentlyClosedPRsForFleet,
  getBlockingPRForIssue,
  isBlockedByRecentlyClosedPR,
  parseIssueListJson,
  parsePRListJson,
  SCAN_LABELLED_ISSUE_LIMIT,
  wasLabelAddedByAllowedAuthor,
} from "../lib/issue_query.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { TimelineCache } from "../lib/timeline_cache.ts";
import { classifyIssues } from "../lib/idle_detect_diagnostics.ts";
import { buildIdleDecisionCensus } from "../lib/idle_decision_census.ts";

// =============================================================================
// parseIssueListJson tests
// =============================================================================

Deno.test("issue_query - parseIssueListJson parses valid JSON", () => {
  const json = JSON.stringify([
    {
      number: 1,
      title: "Fix bug",
      url: "https://github.com/owner/repo/issues/1",
      assignees: [{ login: "user1" }],
      labels: [{ name: "bug" }],
      createdAt: "2024-01-01T00:00:00Z",
      author: { login: "alice" },
      milestone: { title: "v1.0" },
    },
  ]);
  const result = parseIssueListJson(json);
  assertEquals(result.length, 1);
  assertEquals(result[0]?.number, 1);
  assertEquals(result[0]?.title, "Fix bug");
  assertEquals(result[0]?.assignees, ["user1"]);
  assertEquals(result[0]?.labels, ["bug"]);
  assertEquals(result[0]?.author, "alice");
  assertEquals(result[0]?.milestone, "v1.0");
});

Deno.test("issue_query - parseIssueListJson handles null milestone", () => {
  const json = JSON.stringify([
    {
      number: 1,
      title: "No milestone",
      url: "",
      assignees: [],
      labels: [],
      createdAt: "2024-01-01T00:00:00Z",
      author: { login: "bob" },
      milestone: null,
    },
  ]);
  const result = parseIssueListJson(json);
  assertEquals(result[0]?.milestone, "");
});

for (const input of ["not json", "", "{}", "null", "42"]) {
  Deno.test(`parseIssueListJson rejects invalid list ${JSON.stringify(input)}`, () => {
    assertThrows(() => parseIssueListJson(input), Error);
  });
}

const GOOD_ROW_4110 = {
  number: 1,
  title: "Good row",
  url: "https://github.com/org/repo/issues/1",
  assignees: [{ login: "user1" }],
  labels: [{ name: "bug" }],
  createdAt: "2024-01-01T00:00:00Z",
  author: { login: "alice" },
  milestone: { title: "v1.0" },
};

/** Good row #1, plus row #2 built from GOOD_ROW_4110 with `patch` applied. */
function listWithBadRow4110(patch: Record<string, unknown>): string {
  return JSON.stringify([
    GOOD_ROW_4110,
    { ...GOOD_ROW_4110, number: 2, title: "Bad row", ...patch },
  ]);
}

for (
  const [field, value] of [
    ["assignees", [null]],
    ["assignees", {}],
    ["labels", "bug"],
    ["labels", [{ name: 5 }]],
    ["milestone", "v1"],
    ["milestone", { title: 42 }],
    ["author", "alice"],
    ["author", {}],
    ["number", "2"],
    ["title", null],
  ] as const
) {
  Deno.test(`parseIssueListJson rejects malformed ${field}: ${JSON.stringify(value)}`, () => {
    assertThrows(
      () => parseIssueListJson(listWithBadRow4110({ [field]: value })),
      Error,
      field,
    );
  });
}

Deno.test("parseIssueListJson rejects non-object rows", () => {
  for (const row of [null, [], 4, "bad"]) {
    assertThrows(
      () => parseIssueListJson(JSON.stringify([GOOD_ROW_4110, row])),
      Error,
      "row",
    );
  }
});

Deno.test("issue_query - parseIssueListJson defaults absent author, assignees, labels and null milestone (Issue #4110)", () => {
  const json = JSON.stringify([
    { number: 1, title: "Bare row", milestone: null },
  ]);
  const result = parseIssueListJson(json);
  assertEquals(result.length, 1);
  assertEquals(result[0]?.author, "");
  assertEquals(result[0]?.assignees, []);
  assertEquals(result[0]?.labels, []);
  assertEquals(result[0]?.milestone, "");
});

// -----------------------------------------------------------------------
// subIssuesSummary (Issue #3314)
// -----------------------------------------------------------------------

function issueJson(subIssuesSummary: unknown): string {
  return JSON.stringify([
    {
      number: 1,
      title: "Parent issue",
      url: "",
      assignees: [],
      labels: [],
      createdAt: "2024-01-01T00:00:00Z",
      author: { login: "alice" },
      milestone: null,
      subIssuesSummary,
    },
  ]);
}

Deno.test("issue_query - parseIssueListJson keeps a valid subIssuesSummary, dropping percentCompleted", () => {
  const result = parseIssueListJson(
    issueJson({ total: 4, completed: 0, percentCompleted: 0 }),
  );
  assertEquals(result[0]?.subIssuesSummary, { total: 4, completed: 0 });
});

Deno.test("issue_query - parseIssueListJson drops a non-numeric subIssuesSummary", () => {
  const result = parseIssueListJson(issueJson({ total: "4", completed: 0 }));
  assertEquals(result[0]?.subIssuesSummary, undefined);
});

Deno.test("issue_query - parseIssueListJson drops a null subIssuesSummary", () => {
  const result = parseIssueListJson(issueJson(null));
  assertEquals(result[0]?.subIssuesSummary, undefined);
});

Deno.test("issue_query - parseIssueListJson drops a negative subIssuesSummary", () => {
  const result = parseIssueListJson(issueJson({ total: -1, completed: 0 }));
  assertEquals(result[0]?.subIssuesSummary, undefined);
});

Deno.test("issue_query - parseIssueListJson leaves subIssuesSummary absent when the raw field is absent", () => {
  const json = JSON.stringify([
    {
      number: 1,
      title: "No sub-issues field",
      url: "",
      assignees: [],
      labels: [],
      createdAt: "2024-01-01T00:00:00Z",
      author: { login: "alice" },
      milestone: null,
    },
  ]);
  const result = parseIssueListJson(json);
  assertEquals(result[0]?.subIssuesSummary, undefined);
});

// =============================================================================
// parsePRListJson tests
// =============================================================================

Deno.test("issue_query - parsePRListJson parses valid JSON", () => {
  const json = JSON.stringify([
    {
      number: 10,
      title: "Fix PR",
      baseRefName: "main",
      headRefName: "fix-branch",
    },
  ]);
  const result = parsePRListJson(json);
  assertEquals(result.length, 1);
  assertEquals(result[0]?.number, 10);
  assertEquals(result[0]?.baseRefName, "main");
  assertEquals(result[0]?.headRefName, "fix-branch");
});

// Issue #1264: a destructive consumer decides ownership from these two
// fields, so an absent or malformed one must stay `undefined` ("unknown")
// rather than becoming a value that could pass a comparison.
Deno.test("issue_query - parsePRListJson reads the ownership fields (Issue #1264)", () => {
  const json = JSON.stringify([
    {
      number: 11,
      title: "Fleet PR",
      baseRefName: "main",
      headRefName: "issue-11-fix",
      author: { login: "vibe-bot" },
      headRepositoryOwner: { login: "owner" },
      isCrossRepository: false,
    },
  ]);
  const result = parsePRListJson(json);
  assertEquals(result[0]?.author, "vibe-bot");
  assertEquals(result[0]?.headRepositoryOwner, "owner");
  assertEquals(result[0]?.isCrossRepository, false);
});

Deno.test("issue_query - parsePRListJson leaves malformed ownership fields unset (Issue #1264)", () => {
  const json = JSON.stringify([
    {
      number: 12,
      title: "No ownership",
      baseRefName: "main",
      headRefName: "issue-12-fix",
    },
    {
      number: 13,
      title: "Blank and wrongly shaped",
      baseRefName: "main",
      headRefName: "issue-13-fix",
      author: { login: "" },
      headRepositoryOwner: "owner",
      isCrossRepository: "false",
    },
  ]);
  const result = parsePRListJson(json);
  assertEquals(result.length, 2);
  assertEquals(result[0]?.author, undefined);
  assertEquals(result[0]?.headRepositoryOwner, undefined);
  assertEquals(result[0]?.isCrossRepository, undefined);
  assertEquals(result[1]?.author, undefined);
  assertEquals(result[1]?.headRepositoryOwner, undefined);
  assertEquals(result[1]?.isCrossRepository, undefined);
});

// =============================================================================
// createMilestoneBranchName tests
// =============================================================================

Deno.test("issue_query - createMilestoneBranchName normalises title", () => {
  assertEquals(createMilestoneBranchName("v1.0"), "milestone/v1-0");
  assertEquals(
    createMilestoneBranchName("Release 2.0"),
    "milestone/release-2-0",
  );
  assertEquals(
    createMilestoneBranchName("My Feature!"),
    "milestone/my-feature",
  );
});

// Issue #2900: the milestone branch name used for PR-blocking must match the
// branch actually created for the feature PR. The branch creator
// (git_branch.ts) caps the slug at 50 characters and strips any trailing
// hyphen; issue_query must apply the identical rule, otherwise a milestone
// whose normalised title exceeds 50 characters computes a different (longer)
// branch name here than the PR actually targets — so the milestone PR is never
// recognised as blocking and the work stream is no longer serialised.
Deno.test("issue_query - createMilestoneBranchName caps long title slug at 50 chars (Issue #2900)", () => {
  const longTitle =
    "Cross-Platform Migration v2 — Phase 3 Rollout and Stabilisation";
  const branch = createMilestoneBranchName(longTitle);
  // milestone/ prefix (10) + 50-char slug.
  const slug = branch.replace(/^milestone\//, "");
  assertEquals(
    slug.length <= 50,
    true,
    `slug too long: ${slug} (${slug.length})`,
  );
  assertEquals(
    branch.endsWith("-"),
    false,
    "branch must not end with a hyphen",
  );
  assertEquals(
    branch,
    "milestone/cross-platform-migration-v2-phase-3-rollout-and-st",
  );
});

Deno.test("issue_query - createMilestoneBranchName matches git_branch implementation (Issue #2900)", async () => {
  const { createMilestoneBranchName: fromGitBranch } = await import(
    "../lib/git_branch.ts"
  );
  for (
    const title of [
      "v1.0",
      "Release 2.0",
      "My Feature!",
      "OIDC Authentication and Single Sign-On Integration Programme",
      "Cross-Platform Migration v2 — Phase 3 Rollout and Stabilisation",
    ]
  ) {
    assertEquals(createMilestoneBranchName(title), fromGitBranch(title), title);
  }
});

// =============================================================================
// getBlockingPRForIssue tests
// =============================================================================

/**
 * No push-capable set supplied: nothing can be classified, so every PR
 * keeps blocking (the documented fail-safe). The branch-matching tests
 * below use it so they exercise branch logic only.
 */
const UNCLASSIFIABLE: readonly string[] = [];

/** A push-capable fleet set: the host login plus one sibling. */
const FLEET = ["bot", "stsvcbot"];

Deno.test("issue_query - getBlockingPRForIssue returns null for empty PRs", () => {
  assertEquals(getBlockingPRForIssue([], "", UNCLASSIFIABLE, 1), null);
  assertEquals(getBlockingPRForIssue([], "v1.0", UNCLASSIFIABLE), null);
});

Deno.test("issue_query - getBlockingPRForIssue blocks milestone issue by same milestone PR", () => {
  const prs = [
    {
      number: 1,
      title: "Fix",
      baseRefName: "milestone/v1-0",
      headRefName: "fix-v1",
    },
    {
      number: 2,
      title: "Main fix",
      baseRefName: "main",
      headRefName: "fix-main",
    },
  ];
  const result = getBlockingPRForIssue(prs, "v1.0", UNCLASSIFIABLE);
  assertEquals(result?.number, 1);
});

Deno.test("issue_query - getBlockingPRForIssue does not block milestone issue by default branch PR", () => {
  const prs = [
    {
      number: 2,
      title: "Main fix",
      baseRefName: "main",
      headRefName: "fix-main",
    },
  ];
  assertEquals(getBlockingPRForIssue(prs, "v1.0", UNCLASSIFIABLE), null);
});

// Issue #2900: a long-titled milestone's open PR targets the 50-char-capped
// milestone branch. Blocking detection must use the same capped name so the
// PR is recognised and the milestone work stream stays serialised (one PR at
// a time) rather than the worker opening a second PR against the default branch.
Deno.test("issue_query - getBlockingPRForIssue blocks long-titled milestone issue by its capped milestone PR (Issue #2900)", () => {
  const milestoneTitle =
    "Cross-Platform Migration v2 — Phase 3 Rollout and Stabilisation";
  const cappedBranch =
    "milestone/cross-platform-migration-v2-phase-3-rollout-and-st";
  const prs = [
    {
      number: 7,
      title: "Feature",
      baseRefName: cappedBranch,
      headRefName: "issue-7-feature",
    },
  ];
  const result = getBlockingPRForIssue(prs, milestoneTitle, UNCLASSIFIABLE);
  assertEquals(result?.number, 7);
});

Deno.test("issue_query - getBlockingPRForIssue blocks non-milestone issue by non-milestone PR", () => {
  const prs = [
    { number: 1, title: "Fix", baseRefName: "main", headRefName: "fix-branch" },
  ];
  const result = getBlockingPRForIssue(prs, "", UNCLASSIFIABLE, 1);
  assertEquals(result?.number, 1);
});

Deno.test("issue_query - getBlockingPRForIssue excludes milestone-merge PRs for non-milestone issues", () => {
  const prs = [
    {
      number: 1,
      title: "Merge milestone",
      baseRefName: "main",
      headRefName: "milestone/v1-0",
    },
  ];
  assertEquals(getBlockingPRForIssue(prs, "", UNCLASSIFIABLE, 1), null);
});

Deno.test("issue_query - getBlockingPRForIssue excludes merge-milestone PRs for non-milestone issues", () => {
  const prs = [
    {
      number: 1,
      title: "Merge",
      baseRefName: "main",
      headRefName: "issue-42-merge-milestone-v1-to-main",
    },
  ];
  assertEquals(getBlockingPRForIssue(prs, "", UNCLASSIFIABLE, 1), null);
});

// ---------------------------------------------------------------------------
// Issue #4133: a human's open PR never blocks issue pickup
// ---------------------------------------------------------------------------

/** An ordinary open PR against the default branch, by `author`. */
function prBy(number: number, author: string) {
  return {
    number,
    title: `Work by ${author}`,
    baseRefName: "main",
    headRefName: `branch-${number}`,
    author,
  };
}

Deno.test("issue_query - getBlockingPRForIssue ignores a human-authored PR (Issue #4133)", () => {
  // `maintainer` is a trusted human: fetched by the fleet-owned guard set, but
  // never push-capable. Their PR is theirs to manage, so it must not park
  // the repo's queue.
  assertEquals(
    getBlockingPRForIssue([prBy(4036, "maintainer")], "", FLEET, 1),
    null,
  );
});

Deno.test("issue_query - getBlockingPRForIssue still blocks on a fleet PR (Issue #4133)", () => {
  assertEquals(
    getBlockingPRForIssue([prBy(500, "stsvcbot")], "", FLEET, 1)?.number,
    500,
  );
  // GitHub logins are case-insensitive.
  assertEquals(
    getBlockingPRForIssue([prBy(501, "BOT")], "", FLEET, 1)?.number,
    501,
  );
});

Deno.test("issue_query - getBlockingPRForIssue skips past a human PR to a fleet PR (Issue #4133)", () => {
  const prs = [prBy(4036, "maintainer"), prBy(4037, "bot")];
  assertEquals(getBlockingPRForIssue(prs, "", FLEET, 1)?.number, 4037);
});

Deno.test("issue_query - getBlockingPRForIssue ignores a human PR on the milestone lane too (Issue #4133)", () => {
  const humanMilestonePr = {
    number: 900,
    title: "Human milestone work",
    baseRefName: "milestone/v1-0",
    headRefName: "human-v1",
    author: "maintainer",
  };
  const fleetMilestonePr = { ...humanMilestonePr, number: 901, author: "bot" };
  assertEquals(getBlockingPRForIssue([humanMilestonePr], "v1.0", FLEET), null);
  assertEquals(
    getBlockingPRForIssue([fleetMilestonePr], "v1.0", FLEET)?.number,
    901,
  );
});

Deno.test("issue_query - getBlockingPRForIssue blocks on an unstamped author (Issue #4133)", () => {
  // A pre-#4024 cache entry carries no author. Authorship cannot be
  // confirmed, so the fail-safe keeps the one-PR-at-a-time rule rather
  // than guessing the PR away.
  const unstamped = {
    number: 600,
    title: "Unstamped",
    baseRefName: "main",
    headRefName: "unstamped",
  };
  assertEquals(getBlockingPRForIssue([unstamped], "", FLEET, 1)?.number, 600);
  assertEquals(
    getBlockingPRForIssue([{ ...unstamped, author: "  " }], "", FLEET, 1)
      ?.number,
    600,
  );
});

Deno.test("issue_query - getBlockingPRForIssue blocks when the fleet set is unresolved (Issue #4133)", () => {
  // An empty push-capable set classifies nothing — fail safe, not open.
  assertEquals(
    getBlockingPRForIssue([prBy(700, "maintainer")], "", UNCLASSIFIABLE, 1)
      ?.number,
    700,
  );
});

// =============================================================================
// wasLabelAddedByAllowedAuthor tests
// =============================================================================

Deno.test("issue_query - wasLabelAddedByAllowedAuthor returns true when allowed", async () => {
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return JSON.stringify([
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "alice" },
        },
      ]);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice"],
    mockGh,
  );
  assertEquals(result, true);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor returns false for non-allowed", async () => {
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return JSON.stringify([
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "mallory" },
        },
      ]);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice"],
    mockGh,
  );
  assertEquals(result, false);
});

// Fleet worker-login discovery-label trust exclusion (Issue #3416)
// ---------------------------------------------------------------------------

Deno.test("issue_query - work-on added by a fleet worker login is untrusted (Issue #3416)", async () => {
  // In a multi-account fleet, the worker's own login (and siblings) must
  // appear in allowedAuthors for PR-dedup (#3138). A reserved discovery label
  // a worker applied directly (bypassing the addLabelToIssue allowlist) must
  // still be stripped — the gate must exclude fleet worker logins.
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return JSON.stringify([
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "Vibecoderbot" }, // fleet worker, in allowedAuthors
        },
      ]);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice", "Vibecoderbot"], // human + fleet worker (fleet requirement)
    mockGh,
    undefined,
    ["Vibecoderbot", "stsvcbot"], // fleet worker logins
  );
  assertEquals(result, false);
});

Deno.test("issue_query - top-priority added by a genuine human stays trusted with fleet exclusion (Issue #3416)", async () => {
  // The fleet-worker exclusion must not distrust genuine humans in
  // allowedAuthors — only fleet worker logins are excluded.
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      return JSON.stringify([
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" }, // human, not a fleet worker
        },
      ]);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    2,
    "top-priority",
    ["alice", "Vibecoderbot"],
    mockGh,
    undefined,
    ["Vibecoderbot", "stsvcbot"],
  );
  assertEquals(result, true);
});

Deno.test("issue_query - fleet exclusion also applies on the cached timeline path (Issue #3416)", async () => {
  // The cache-hit short-circuit must apply the same fleet-worker exclusion as
  // the API path, otherwise a cached complete timeline would honour a
  // worker-applied discovery label.
  const cache = new TimelineCache(300, await Deno.makeTempDir());
  await cache.write(
    "owner/repo",
    3,
    [
      {
        event: "labeled",
        label: { name: "work-on" },
        actor: { login: "stsvcbot" }, // this host's own worker login
      },
    ],
    true, // complete — eligible for the cache-hit short-circuit
  );
  let apiCalled = false;
  const mockGh = async (_args: string[]): Promise<string> => {
    apiCalled = true;
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    3,
    "work-on",
    ["alice", "stsvcbot"],
    mockGh,
    cache,
    ["stsvcbot", "Vibecoderbot"],
  );
  assertEquals(result, false);
  assertEquals(apiCalled, false); // resolved from the cache, not the API
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor requests an untruncated timeline window (Issue #3089)", async () => {
  // Simulate a heavily-labelled issue: the genuine most-recent `work-on` add
  // is by an untrusted actor (mallory) and only appears once the full window
  // is fetched. The truncated default page would show only the stale trusted
  // add (alice). The gate must request per_page=100 so it sees mallory's add
  // and rejects the reserved label.
  let requestedPath = "";
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      requestedPath = args[1] ?? "";
      const truncatedWindow = [
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "alice" },
        },
      ];
      const fullWindow = [
        ...truncatedWindow,
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "mallory" },
        },
      ];
      const events = requestedPath.includes("per_page=100")
        ? fullWindow
        : truncatedWindow;
      return JSON.stringify(events);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice"],
    mockGh,
  );
  assertStringIncludes(requestedPath, "per_page=100");
  // mallory's re-add is the true most-recent labelled event → reject.
  assertEquals(result, false);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor paginates past 100 events to find the true most-recent add (Issue #3200)", async () => {
  // A >100-event issue: page 1 (oldest-first, full 100 events) carries a stale
  // trusted `work-on` add by alice; page 2 carries the genuine most-recent add
  // by an untrusted actor (mallory). A single-page fallback would stop at page 1
  // and honour the stale trusted add. Paginating to exhaustion must surface
  // mallory's re-add and reject the reserved label.
  const requestedPages: string[] = [];
  const page1: unknown[] = Array.from({ length: 99 }, () => ({
    event: "commented",
  }));
  page1.push({
    event: "labeled",
    label: { name: "work-on" },
    actor: { login: "alice" },
  });
  const page2 = [
    {
      event: "labeled",
      label: { name: "work-on" },
      actor: { login: "mallory" },
    },
  ];
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      const path = args[1] ?? "";
      requestedPages.push(path);
      if (path.includes("page=2")) return JSON.stringify(page2);
      return JSON.stringify(page1);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice"],
    mockGh,
  );
  // A full first page must trigger a second fetch.
  assertEquals(requestedPages.some((p) => p.includes("page=2")), true);
  // mallory's re-add on page 2 is the true most-recent labelled event → reject.
  assertEquals(result, false);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor stops paginating on a short page (Issue #3200)", async () => {
  // A short (<100) first page is the last page — no second fetch should occur.
  const requestedPages: string[] = [];
  const mockGh = async (args: string[]): Promise<string> => {
    if (args[0] === "api") {
      requestedPages.push(args[1] ?? "");
      return JSON.stringify([
        {
          event: "labeled",
          label: { name: "work-on" },
          actor: { login: "alice" },
        },
      ]);
    }
    return "[]";
  };
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    1,
    "work-on",
    ["alice"],
    mockGh,
  );
  assertEquals(result, true);
  assertEquals(requestedPages.length, 1);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor propagates API failure", async () => {
  const mockGh = async (_args: string[]): Promise<string> => {
    throw new Error("API failure");
  };
  await assertRejects(
    () =>
      wasLabelAddedByAllowedAuthor(
        "owner/repo",
        1,
        "work-on",
        ["alice"],
        mockGh,
      ),
    Error,
    "API failure",
  );
});

// =============================================================================
// fetchAllOpenPRs (Issue #1787)
// =============================================================================

async function makeTempCache(): Promise<
  { cache: IssueCache; cleanup: () => Promise<void> }
> {
  const dir = await Deno.makeTempDir({ prefix: "issue-cache-test-" });
  const cache = new IssueCache(dir);
  return {
    cache,
    cleanup: () => Deno.remove(dir, { recursive: true }).catch(() => undefined),
  };
}

Deno.test("issue_query - fetchAllOpenPRs - cache miss fetches and parses JSON", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const mockGh = async (args: string[]): Promise<string> => {
      calls.push(args);
      return JSON.stringify([
        {
          number: 5,
          title: "PR five",
          baseRefName: "main",
          headRefName: "issue-5",
          body: "vibe-worker-issue-5 body",
          url: "https://github.com/o/r/pull/5",
        },
      ]);
    };
    const prs = await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    assertEquals(prs.length, 1);
    assertEquals(prs[0]?.number, 5);
    assertEquals(prs[0]?.headRefName, "issue-5");
    assertEquals(prs[0]?.body, "vibe-worker-issue-5 body");
    assertEquals(calls.length, 1);
  } finally {
    await cleanup();
  }
});

// Issue #2409: the merge-conflict stall watchdog gates its per-repository
// label listing on this cached listing, so the listing has to carry labels.
Deno.test("issue_query - fetchAllOpenPRs - asks for labels and carries them on each row (Issue #2409)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const mockGh = (args: string[]): Promise<string> => {
      calls.push(args);
      return Promise.resolve(JSON.stringify([
        {
          number: 5,
          title: "labelled",
          baseRefName: "main",
          headRefName: "issue-5",
          body: "",
          url: "",
          labels: [{ name: "merge-conflict" }, { name: "enhancement" }],
        },
        // A row `gh` returned with no labels field at all, and one with junk.
        { number: 6, title: "bare", baseRefName: "main", headRefName: "h" },
        {
          number: 7,
          title: "junk",
          baseRefName: "main",
          headRefName: "h",
          labels: [{ name: 3 }, "x", null],
        },
      ]));
    };
    const prs = await fetchAllOpenPRs("o/r", cache, 50, mockGh);

    const fields = calls[0]?.[calls[0].indexOf("--json") + 1] ?? "";
    assert(fields.split(",").includes("labels"), `fields: ${fields}`);
    assertEquals(prs[0]?.labels, ["merge-conflict", "enhancement"]);
    assertEquals(prs[1]?.labels, []);
    assertEquals(prs[2]?.labels, []);

    // And they survive the cache round-trip the watchdog actually reads.
    const again = await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    assertEquals(calls.length, 1);
    assertEquals(again[0]?.labels, ["merge-conflict", "enhancement"]);
  } finally {
    await cleanup();
  }
});

// Issue #4951: the CI-fix scan's draft rule reads `isDraft` off this listing.
Deno.test("issue_query - fetchAllOpenPRs - carries isDraft only when gh reported a boolean (Issue #4951)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const row = { baseRefName: "main", headRefName: "h", title: "t" };
    const mockGh = (args: string[]): Promise<string> => {
      calls.push(args);
      return Promise.resolve(JSON.stringify([
        { ...row, number: 1, isDraft: true },
        { ...row, number: 2, isDraft: false },
        { ...row, number: 3 },
        { ...row, number: 4, isDraft: "yes" },
      ]));
    };
    const prs = await fetchAllOpenPRs("o/r", cache, 50, mockGh);

    const fields = calls[0]?.[calls[0].indexOf("--json") + 1] ?? "";
    assert(fields.split(",").includes("isDraft"), `fields: ${fields}`);
    assertEquals(prs.map((pr) => pr.isDraft), [
      true,
      false,
      undefined,
      undefined,
    ]);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs - cache hit avoids gh call", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let callCount = 0;
    const mockGh = async (_args: string[]): Promise<string> => {
      callCount++;
      return JSON.stringify([
        {
          number: 7,
          title: "T",
          baseRefName: "main",
          headRefName: "h",
          body: "",
          url: "",
        },
      ]);
    };
    await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    assertEquals(callCount, 1, "second call should be served from cache");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs - cache invalidation forces refetch", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let callCount = 0;
    const mockGh = async (_args: string[]): Promise<string> => {
      callCount++;
      return "[]";
    };
    await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    await cache.invalidate("o/r", "prs_open_all");
    await fetchAllOpenPRs("o/r", cache, 50, mockGh);
    assertEquals(callCount, 2, "post-invalidate read must hit network");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs - rejects invalid JSON (Issue #4257)", async () => {
  // Contract changed by Issue #4257: unparseable output used to read as
  // "no open PRs" — the answer that marks a branch deletion safe. It is
  // now a thrown failure and nothing is cached.
  const { cache, cleanup } = await makeTempCache();
  try {
    const mockGh = (_args: string[]): Promise<string> =>
      Promise.resolve("not json");
    await assertRejects(
      () => fetchAllOpenPRs("o/r", cache, 50, mockGh),
      Error,
      "4257",
    );
    assertEquals(await cache.read("o/r", "prs_open_all"), null);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs - requests the bot-lookup fields (Issue #1846)", async () => {
  const calls: string[][] = [];
  const mockGh = (args: string[]): Promise<string> => {
    calls.push(args);
    return Promise.resolve("[]");
  };
  await fetchAllOpenPRs("o/r", undefined, 50, mockGh);

  const list = calls[0]!;
  const fields = list[list.indexOf("--json") + 1]!.split(",");
  // The pre-#1846 fields the PR-link and branch-cleanup helpers read.
  for (
    const field of [
      "number",
      "title",
      "baseRefName",
      "headRefName",
      "body",
      "url",
    ]
  ) {
    assert(fields.includes(field), `missing ${field}`);
  }
  // The fields the bot-PR lookup decides admission on.
  for (
    const field of [
      "author",
      "isCrossRepository",
      "headRefOid",
      "autoMergeRequest",
      "mergeable",
    ]
  ) {
    assert(fields.includes(field), `missing ${field}`);
  }
});

Deno.test("issue_query - fetchAllOpenPRs - carries author and head ownership (Issue #1846)", async () => {
  const mockGh = (_args: string[]): Promise<string> =>
    Promise.resolve(JSON.stringify([
      {
        number: 9,
        title: "chore(deps): bump std",
        baseRefName: "main",
        headRefName: "dependabot/deno/std",
        body: "",
        url: "",
        author: { login: "dependabot[bot]" },
        isCrossRepository: false,
        headRefOid: "abc123",
        autoMergeRequest: { mergeMethod: "SQUASH" },
        mergeable: "MERGEABLE",
      },
      // A pre-#1846 shape: no author, no ownership — both stay unset so a
      // consumer reads them as "unknown" rather than as a false negative.
      {
        number: 10,
        title: "T",
        baseRefName: "main",
        headRefName: "h",
        body: "",
        url: "",
      },
    ]));

  const prs = await fetchAllOpenPRs("o/r", undefined, 50, mockGh);
  assertEquals(prs[0]?.authorLogin, "dependabot[bot]");
  assertEquals(prs[0]?.isCrossRepository, false);
  assertEquals(prs[0]?.headRefOid, "abc123");
  assertEquals(prs[0]?.autoMergeRequest, { mergeMethod: "SQUASH" });
  assertEquals(prs[0]?.mergeable, "MERGEABLE");
  assertEquals(prs[1]?.authorLogin, undefined);
  assertEquals(prs[1]?.isCrossRepository, undefined);
  assertEquals(prs[1]?.autoMergeRequest, undefined);
});

Deno.test("issue_query - fetchAllOpenPRs - re-spells a GitHub App author as <slug>[bot] (Issue #4719)", async () => {
  const row = (number: number, author: unknown) => ({
    number,
    title: "T",
    baseRefName: "main",
    headRefName: "h",
    body: "",
    url: "",
    author,
  });
  const mockGh = (_args: string[]): Promise<string> =>
    Promise.resolve(JSON.stringify([
      // gh's real App shape: `app/<slug>` with is_bot true.
      row(41, { is_bot: true, login: "app/dependabot" }),
      // Not a bot: the login is recorded exactly as reported.
      row(42, { is_bot: false, login: "app/dependabot" }),
      // No is_bot flag at all: left unchanged.
      row(43, { login: "app/dependabot" }),
    ]));

  const prs = await fetchAllOpenPRs("o/r", undefined, 50, mockGh);
  assertEquals(prs[0]?.authorLogin, "dependabot[bot]");
  assertEquals(prs[1]?.authorLogin, "app/dependabot");
  assertEquals(prs[2]?.authorLogin, "app/dependabot");
});

Deno.test("issue_query - fetchAllOpenPRs - rejects a non-array payload (Issue #1846)", async () => {
  // `{"message":"Not Found"}` is valid JSON, so the #4257 parse guard passes
  // it. Returning [] would let a failed call read as "this repo has no open
  // PRs" — the exact masquerade #4257 removed for the other shapes.
  const { cache, cleanup } = await makeTempCache();
  try {
    const mockGh = (_args: string[]): Promise<string> =>
      Promise.resolve('{"message":"Not Found"}');
    await assertRejects(
      () => fetchAllOpenPRs("o/r", cache, 50, mockGh),
      Error,
      "not a JSON array",
    );
    assertEquals(await cache.read("o/r", "prs_open_all"), null);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs - works without cache", async () => {
  const mockGh = async (_args: string[]): Promise<string> =>
    JSON.stringify([
      {
        number: 1,
        title: "T",
        baseRefName: "main",
        headRefName: "h",
        body: "",
        url: "",
      },
    ]);
  const prs = await fetchAllOpenPRs("o/r", undefined, 50, mockGh);
  assertEquals(prs.length, 1);
});

// =============================================================================
// fetchOpenPRsForFleet (Issue #3100)
// =============================================================================

/** Build a mock gh returning per-author PR lists keyed by --author value. */
function mockGhByAuthor(
  byAuthor: Record<string, Array<{ number: number; baseRefName: string }>>,
): { fn: (args: string[]) => Promise<string>; authors: string[] } {
  const authors: string[] = [];
  const fn = (args: string[]): Promise<string> => {
    const idx = args.indexOf("--author");
    const author = idx >= 0 ? args[idx + 1] ?? "" : "";
    authors.push(author);
    const prs = (byAuthor[author] ?? []).map((p) => ({
      number: p.number,
      title: `PR ${p.number}`,
      baseRefName: p.baseRefName,
      headRefName: `issue-${p.number}`,
    }));
    return Promise.resolve(JSON.stringify(prs));
  };
  return { fn, authors };
}

Deno.test("issue_query - fetchOpenPRsForFleet - unions PRs across fleet accounts", async () => {
  const { fn } = mockGhByAuthor({
    Vibecoderbot: [{ number: 10, baseRefName: "main" }],
    stsvcbot: [{ number: 20, baseRefName: "milestone/x" }],
  });
  const prs = await fetchOpenPRsForFleet(
    "o/r",
    ["Vibecoderbot", "stsvcbot"],
    undefined,
    fn,
  );
  assertEquals(prs.map((p) => p.number).sort((a, b) => a - b), [10, 20]);
});

Deno.test("issue_query - fetchOpenPRsForFleet - de-duplicates by PR number", async () => {
  // The same PR could be reported for two authors if config lists duplicates
  // or gh attributes oddly; the union must collapse it.
  const { fn } = mockGhByAuthor({
    alice: [{ number: 7, baseRefName: "main" }],
    bob: [{ number: 7, baseRefName: "main" }, {
      number: 8,
      baseRefName: "main",
    }],
  });
  const prs = await fetchOpenPRsForFleet(
    "o/r",
    ["alice", "bob"],
    undefined,
    fn,
  );
  assertEquals(prs.map((p) => p.number).sort((a, b) => a - b), [7, 8]);
});

Deno.test("issue_query - fetchOpenPRsForFleet - skips blank authors and dedups author list", async () => {
  const { fn, authors } = mockGhByAuthor({
    alice: [{ number: 1, baseRefName: "main" }],
  });
  await fetchOpenPRsForFleet(
    "o/r",
    ["alice", "alice", "", "  "],
    undefined,
    fn,
  );
  // Only one distinct, non-blank author → exactly one gh call for "alice".
  assertEquals(authors, ["alice"]);
});

Deno.test("issue_query - fetchOpenPRsForFleet - empty author list yields no PRs and no calls", async () => {
  let calls = 0;
  const fn = (_args: string[]): Promise<string> => {
    calls++;
    return Promise.resolve("[]");
  };
  const prs = await fetchOpenPRsForFleet("o/r", [], undefined, fn);
  assertEquals(prs, []);
  assertEquals(calls, 0);
});

Deno.test("issue_query - fetchOpenPRsForFleet - forceRefresh bypasses a stale cache entry (Issue #3150)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // Seed the per-user cache with an empty (stale) result, as the
    // discovery-time guard would.
    await cache.write("o/r", "prs_alice", []);

    let callCount = 0;
    const fn = (_args: string[]): Promise<string> => {
      callCount++;
      // Live: a PR has since been opened.
      return Promise.resolve(
        JSON.stringify([
          {
            number: 99,
            title: "PR 99",
            baseRefName: "main",
            headRefName: "issue-99",
          },
        ]),
      );
    };

    // Without forceRefresh the stale empty cache hides the live PR.
    const stale = await fetchOpenPRsForFleet("o/r", ["alice"], cache, fn);
    assertEquals(stale, []);
    assertEquals(callCount, 0, "cached read must not hit the network");

    // With forceRefresh the live PR is seen despite the stale cache.
    const fresh = await fetchOpenPRsForFleet(
      "o/r",
      ["alice"],
      cache,
      fn,
      undefined,
      true,
    );
    assertEquals(fresh.map((p) => p.number), [99]);
    assertEquals(callCount, 1, "forceRefresh must hit the network");

    // The refreshed result overwrites the cache for later reads.
    const afterRefresh = await fetchOpenPRsForFleet(
      "o/r",
      ["alice"],
      cache,
      fn,
    );
    assertEquals(afterRefresh.map((p) => p.number), [99]);
    assertEquals(callCount, 1, "post-refresh read must be served from cache");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchOpenPRsForFleet - requireLabels re-lists a label-less cache entry (Issue #6122)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const old = {
      number: 7,
      title: "PR 7",
      baseRefName: "main",
      headRefName: "issue-7",
    };
    await cache.write("o/r", "prs_alice", [old]);
    // Each live answer differs from the cache and from the one before.
    let liveTitle = "live first";
    const fn = (_args: string[]): Promise<string> => {
      const title = liveTitle;
      liveTitle = "live second";
      return Promise.resolve(
        JSON.stringify([
          { ...old, title, labels: [{ name: "needs-human" }] },
        ]),
      );
    };
    const read = (requireLabels: boolean) =>
      fetchOpenPRsForFleet(
        "o/r",
        ["alice"],
        cache,
        fn,
        undefined,
        false,
        requireLabels,
      );

    const stale = (await read(false))[0];
    assertEquals(stale?.title, "PR 7", "the default is served the old entry");
    assertEquals(stale?.labels, undefined);

    const relisted = (await read(true))[0];
    assertEquals(relisted?.title, "live first", "requireLabels re-lists live");
    assertEquals(relisted?.labels, [{ name: "needs-human" }]);

    const served = (await read(true))[0];
    assertEquals(served?.title, "live first", "served the rewritten entry");
    assertEquals(served?.labels, [{ name: "needs-human" }]);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchOpenPRsForFleet - requireLabels serves an empty cached listing (Issue #6122)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    await cache.write("o/r", "prs_alice", []);
    // Live holds a PR, so `[]` can only have come from the cache.
    const prs = await fetchOpenPRsForFleet(
      "o/r",
      ["alice"],
      cache,
      () => Promise.resolve(JSON.stringify([{ number: 99, labels: [] }])),
      undefined,
      false,
      true,
    );
    assertEquals(prs, []);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - parsePRListJson leaves labels unset unless every one is readable (Issue #6122)", () => {
  const prs = parsePRListJson(JSON.stringify([
    { number: 1, labels: [{ id: "a", name: "needs-human" }, { id: "b" }] },
    { number: 2 },
    { number: 3, labels: "needs-human" },
    { number: 4, labels: [{ id: "a", name: "needs-human" }] },
  ]));
  assertEquals(prs.map((pr) => pr.labels), [
    undefined,
    undefined,
    undefined,
    [{ name: "needs-human" }],
  ]);
});

Deno.test("issue_query - fetchOpenPRsByUser - requireLabels refuses a live row without labels (Issue #6122)", async () => {
  const row = { number: 7, title: "PR 7" };
  const list = (rows: unknown[], requireLabels: boolean) =>
    fetchOpenPRsByUser(
      "o/r",
      "alice",
      undefined,
      () => Promise.resolve(JSON.stringify(rows)),
      false,
      requireLabels,
    );

  const error = await assertRejects(() => list([row], true), Error);
  assert(error.message.includes("o/r"), error.message);
  assert(error.message.includes("#7"), error.message);
  assert(error.message.includes("`labels`"), error.message);
  assertEquals((await list([{ ...row, labels: [] }], true))[0]?.labels, []);
  assertEquals((await list([row], false))[0]?.number, 7);
});

// =============================================================================
// fetchRecentlyClosedPRsForFleet (Issue #3151)
// =============================================================================

/**
 * Build a mock gh returning per-author closed-PR lists (with merge state)
 * keyed by the `--author` value, mirroring `gh pr list --state closed`.
 */
function mockClosedGhByAuthor(
  byAuthor: Record<
    string,
    Array<{
      number: number;
      title: string;
      mergedAt: string | null;
      closedAt: string | null;
      body?: string;
    }>
  >,
): { fn: (args: string[]) => Promise<string>; authors: string[] } {
  const authors: string[] = [];
  const fn = (args: string[]): Promise<string> => {
    const idx = args.indexOf("--author");
    const author = idx >= 0 ? args[idx + 1] ?? "" : "";
    authors.push(author);
    return Promise.resolve(JSON.stringify(byAuthor[author] ?? []));
  };
  return { fn, authors };
}

/** ISO timestamp `secondsAgo` before now. */
function isoAgo(secondsAgo: number): string {
  return new Date(Date.now() - secondsAgo * 1000).toISOString();
}

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - merged PR by sibling is a permanent block (past cooldown)", async () => {
  // Sibling account merged a PR long before the cooldown window. It must
  // still block re-pickup permanently (Failure Mode B, Issue #3136).
  const { fn } = mockClosedGhByAuthor({
    self: [],
    sibling: [{
      number: 680,
      title: "Fix thing (#678)",
      mergedAt: isoAgo(7200), // 2h ago, well past the 1h cooldown
      closedAt: isoAgo(7200),
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["self", "sibling"],
    3600,
    undefined,
    fn,
  );
  assertEquals(prs.length, 1);
  assertEquals(prs[0]?.number, 680);
  assertEquals(prs[0]?.merged, true);
  // Reusing isBlockedByRecentlyClosedPR semantics, the source issue is blocked.
  assertEquals(isBlockedByRecentlyClosedPR(prs, 678)?.number, 680);
});

Deno.test("issue_query - a merged fleet PR still blocks an issue whose earlier attempt was closed-unmerged and expired (Issue #3151 fleet-wide)", async () => {
  // Realistic fleet shape for one issue #678: account A's first attempt (PR
  // #679) was closed-unmerged long ago (past the cooldown → would be a retry
  // path on its own), then account B's PR #680 merged. The merged PR must win
  // and block re-pickup permanently even though the expired attempt alone
  // would not.
  const { fn } = mockClosedGhByAuthor({
    "account-a": [{
      number: 679,
      title: "Fix validation (#678)",
      mergedAt: null,
      closedAt: isoAgo(7200), // expired closed-unmerged
    }],
    "account-b": [{
      number: 680,
      title: "Fix validation (#678)",
      mergedAt: isoAgo(9000), // merged, past cooldown
      closedAt: isoAgo(9000),
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["account-a", "account-b"],
    3600,
    undefined,
    fn,
  );
  // The expired closed-unmerged #679 is dropped; the merged #680 remains and
  // blocks issue #678 permanently.
  assertEquals(prs.some((p) => p.number === 679), false);
  const block = isBlockedByRecentlyClosedPR(prs, 678);
  assertEquals(block?.number, 680);
  assertEquals(block?.merged, true);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - closed-unmerged past cooldown is NOT blocked (retry path)", async () => {
  const { fn } = mockClosedGhByAuthor({
    self: [{
      number: 90,
      title: "Attempt (#88)",
      mergedAt: null,
      closedAt: isoAgo(7200), // past the 1h cooldown → retry allowed
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["self"],
    3600,
    undefined,
    fn,
  );
  assertEquals(prs, []);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - closed-unmerged within cooldown is blocked but marked not merged", async () => {
  const { fn } = mockClosedGhByAuthor({
    self: [{
      number: 91,
      title: "Attempt (#89)",
      mergedAt: null,
      closedAt: isoAgo(60), // within the 1h cooldown
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["self"],
    3600,
    undefined,
    fn,
  );
  assertEquals(prs.length, 1);
  assertEquals(prs[0]?.number, 91);
  assertEquals(prs[0]?.merged, false);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - merged classification wins over closed-unmerged for same PR number", async () => {
  // The same PR number reported for two accounts, once merged once not; the
  // union must classify it merged (permanent skip).
  const { fn } = mockClosedGhByAuthor({
    alice: [{
      number: 5,
      title: "Fix (#4)",
      mergedAt: null,
      closedAt: isoAgo(30),
    }],
    bob: [{
      number: 5,
      title: "Fix (#4)",
      mergedAt: isoAgo(9000),
      closedAt: isoAgo(9000),
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["alice", "bob"],
    3600,
    undefined,
    fn,
  );
  assertEquals(prs.length, 1);
  assertEquals(prs[0]?.merged, true);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - skips blank/duplicate authors and empty list makes no calls", async () => {
  const { fn, authors } = mockClosedGhByAuthor({
    alice: [],
  });
  await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["alice", "alice", "", "  "],
    3600,
    undefined,
    fn,
  );
  assertEquals(authors, ["alice"]);

  let calls = 0;
  const countFn = (_args: string[]): Promise<string> => {
    calls++;
    return Promise.resolve("[]");
  };
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    [],
    3600,
    undefined,
    countFn,
  );
  assertEquals(prs, []);
  assertEquals(calls, 0);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - matches (#N), Issue #N and trailing #N without partial matches", () => {
  const prs: ClosedPR[] = [
    { number: 1, title: "Fix bug (#42)", closedAt: "", merged: true },
    { number: 2, title: "Resolve Issue #43", closedAt: "", merged: false },
    { number: 3, title: "Cleanup #44", closedAt: "", merged: false },
  ];
  assertEquals(isBlockedByRecentlyClosedPR(prs, 42)?.number, 1);
  assertEquals(isBlockedByRecentlyClosedPR(prs, 43)?.number, 2);
  assertEquals(isBlockedByRecentlyClosedPR(prs, 44)?.number, 3);
  // #44 must not spuriously match issue #4 (word-boundary guard).
  assertEquals(isBlockedByRecentlyClosedPR(prs, 4), null);
});

// -----------------------------------------------------------------------
// Merged PRs need positive identification (Issue #4478)
// -----------------------------------------------------------------------

/** A merged PR whose title only mentions issue #2463 as a bare `#N`. */
const CHUNK_FILED_2463 =
  "Chunk 13d-2: record the env readers outside src/config in the chunk-13 ledger, file #2463, add the 13d ledger test";

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a merged PR's bare #N mention does not block the issue it mentions (Issue #4478)", () => {
  const prs: ClosedPR[] = [
    {
      number: 2480,
      title: CHUNK_FILED_2463,
      closedAt: "",
      merged: true,
      closingRefs: [2271],
    },
  ];
  assertEquals(isBlockedByRecentlyClosedPR(prs, 2463), null);
  // Control: the same merged PR still blocks the issue its body closes.
  assertEquals(isBlockedByRecentlyClosedPR(prs, 2271)?.number, 2480);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a merged PR blocks on a positive reference to the issue (Issue #4478)", () => {
  const prs: ClosedPR[] = [
    {
      number: 2481,
      title: CHUNK_FILED_2463,
      closedAt: "",
      merged: true,
      closingRefs: [2463],
    },
    {
      number: 2482,
      title:
        "Chunk 13d-2: record the env readers outside src/config in the chunk-13 ledger (Issue #2463)",
      closedAt: "",
      merged: true,
    },
    {
      number: 2483,
      title:
        "Chunk 13d-2: record the env readers outside src/config in the chunk-13 ledger [#2463]",
      closedAt: "",
      merged: true,
    },
    {
      number: 2484,
      title:
        "Chunk 13d-2: record the env readers outside src/config in the chunk-13 ledger (#2463)",
      closedAt: "",
      merged: true,
    },
  ];
  for (const pr of prs) {
    assertEquals(
      isBlockedByRecentlyClosedPR([pr], 2463)?.number,
      pr.number,
      pr.title,
    );
  }
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - merged bare 'Cleanup #44' does not block (Issue #4478)", () => {
  const merged: ClosedPR = {
    number: 3,
    title: "Cleanup #44",
    closedAt: "",
    merged: true,
  };
  assertEquals(isBlockedByRecentlyClosedPR([merged], 44), null);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - closed-unmerged bare 'Cleanup #44' still blocks, cooldown unchanged (Issue #4478)", () => {
  const unmerged: ClosedPR = {
    number: 3,
    title: "Cleanup #44",
    closedAt: "",
    merged: false,
  };
  assertEquals(isBlockedByRecentlyClosedPR([unmerged], 44)?.number, 3);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a PR with merged omitted and a bare title still blocks (Issue #4478)", () => {
  const omitted: ClosedPR = {
    number: 3,
    title: "Cleanup #44",
    closedAt: "",
  };
  assertEquals(isBlockedByRecentlyClosedPR([omitted], 44)?.number, 3);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a merged PR whose closingRefs name the issue blocks it without a title mention (Issue #4478)", () => {
  const prs: ClosedPR[] = [
    {
      number: 5,
      title: "Refactor the ledger writer",
      closedAt: "",
      merged: true,
      closingRefs: [2463],
    },
  ];
  assertEquals(isBlockedByRecentlyClosedPR(prs, 2463)?.number, 5);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - an earlier merged bare mention does not mask a later merged PR that names the issue (Issue #4478)", () => {
  const prs: ClosedPR[] = [
    { number: 10, title: CHUNK_FILED_2463, closedAt: "", merged: true },
    {
      number: 11,
      title:
        "Chunk 13d-2: record the env readers outside src/config in the chunk-13 ledger (Issue #2463)",
      closedAt: "",
      merged: true,
    },
  ];
  assertEquals(isBlockedByRecentlyClosedPR(prs, 2463)?.number, 11);
});

// -----------------------------------------------------------------------
// A merged `Part of #N` PR leaves its issue to resume (Issue #3177)
// -----------------------------------------------------------------------
//
// A run with an unmet criterion raises `Part of #N` and no closing keyword,
// and the closers leave the issue open "and queued to finish the unmet
// criteria". The fleet PR's title still says `(Issue #N)`, so the title
// match made the merge permanent: in a private fleet repository ~20 such
// issues stayed open and were refused as `merged-pr-permanent` for good.

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a merged Part-of PR does not block the issue it continues (Issue #3177)", () => {
  const partOf: ClosedPR = {
    number: 71,
    title: "Reconcile the ledger (Issue #70)",
    closedAt: "",
    merged: true,
    closingRefs: [],
    partOfRefs: [70],
  };
  assertEquals(isBlockedByRecentlyClosedPR([partOf], 70), null);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a closing keyword still wins over Part of (Issue #3177)", () => {
  const both: ClosedPR = {
    number: 71,
    title: "Reconcile the ledger (Issue #70)",
    closedAt: "",
    merged: true,
    closingRefs: [70],
    partOfRefs: [70],
  };
  assertEquals(isBlockedByRecentlyClosedPR([both], 70)?.number, 71);
});

Deno.test("issue_query - isBlockedByRecentlyClosedPR - a closed-unmerged Part-of PR keeps its cooldown (Issue #3177)", () => {
  const unmerged: ClosedPR = {
    number: 71,
    title: "Reconcile the ledger (Issue #70)",
    closedAt: "",
    merged: false,
    partOfRefs: [70],
  };
  assertEquals(isBlockedByRecentlyClosedPR([unmerged], 70)?.number, 71);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - a merged Part-of body leaves the issue claimable, a Closes body does not (Issue #3177)", async () => {
  const { fn } = mockClosedGhByAuthor({
    self: [
      {
        number: 71,
        title: "Reconcile the ledger (Issue #70)",
        mergedAt: isoAgo(7200),
        closedAt: isoAgo(7200),
        body: "## Not closing #70\n\nPart of #70",
      },
      {
        number: 81,
        title: "Add a policy knob (Issue #80)",
        mergedAt: isoAgo(7200),
        closedAt: isoAgo(7200),
        body: "Closes #80",
      },
    ],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["self"],
    3600,
    undefined,
    fn,
  );
  assertEquals(isBlockedByRecentlyClosedPR(prs, 70), null);
  assertEquals(isBlockedByRecentlyClosedPR(prs, 80)?.number, 81);
});

Deno.test("issue_query - fetchRecentlyClosedPRsForFleet - a merged Closes PR whose closure block marks a criterion partial leaves the issue claimable (Issue #3177)", async () => {
  // A private fleet repository's milestone sub-issue: its PR said `Closes
  // #N` and merged into the milestone with one criterion `partial`. The closer logged "left queued
  // for completion" and kept the issue open, so the scan must not refuse it;
  // four sub-issues depend on it and the whole milestone stalled behind it.
  const { fn } = mockClosedGhByAuthor({
    self: [{
      number: 91,
      title: "Separate the benchmarks (Issue #90)",
      mergedAt: isoAgo(7200),
      closedAt: isoAgo(7200),
      body: [
        "Closes #90",
        "",
        "## Acceptance Criteria",
        "",
        "- **met** — Benchmarks are separated.",
        "- **partial** — Targeted tests and repository quality checks pass.",
      ].join("\n"),
    }],
  });
  const prs = await fetchRecentlyClosedPRsForFleet(
    "o/r",
    ["self"],
    3600,
    undefined,
    fn,
  );
  assertEquals(isBlockedByRecentlyClosedPR(prs, 90), null);
});

// =============================================================================
// fetchMergedPRsByUser (Issue #1787)
// =============================================================================

Deno.test("issue_query - fetchMergedPRsByUser - cache miss fetches and parses JSON", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const mockGh = async (args: string[]): Promise<string> => {
      calls.push(args);
      return JSON.stringify([
        { number: 11, title: "Fix (#42)", headRefName: "issue-42" },
      ]);
    };
    const prs = await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(prs.length, 1);
    assertEquals(prs[0]?.number, 11);
    assertEquals(prs[0]?.headRefName, "issue-42");
    // Issue #2409: the listing also notes this author's open PRs (one cheap,
    // cached lookup), so it is the *merged* listing that is counted.
    const merged = calls.filter((c) => c.includes("merged"));
    assertEquals(merged.length, 1);
    // Verify --author flag was included.
    const sent = merged[0]!.join(" ");
    assertEquals(sent.includes("--author bot"), true);
    assertEquals(sent.includes("--state merged"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - reads the body's closing references, and caches those, not the body (Issue #1528)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const mockGh = async (args: string[]): Promise<string> => {
      calls.push(args);
      return JSON.stringify([
        {
          number: 1509,
          title:
            "🟡 close-duplicate-prs picks its victims by head-branch name alone",
          headRefName: "issue-1264",
          mergedAt: "2026-09-07T11:00:00Z",
          body:
            "## Summary\n\nCloses #1264\n\nAlso touches #1270 without closing it.",
        },
        { number: 2, title: "no body", headRefName: "b" },
      ]);
    };
    const prs = await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(prs[0]?.closingRefs, [1264]);
    assertEquals(prs[1]?.closingRefs, []);
    assertEquals(
      calls.find((c) => c.includes("merged"))!.join(" ").includes(
        "mergedAt,body",
      ),
      true,
    );
    // The cached entry carries the references and nothing of the prose. Since
    // Issue #2409 the rows sit under `prs`, beside the open PRs seen.
    const cached = await cache.read<
      { prs: Array<Record<string, unknown>> }
    >("o/r", "prs_merged_bot");
    assertEquals(cached?.prs[0]?.closingRefs, [1264]);
    assertEquals(cached?.prs[0]?.body, undefined);
    assertEquals(JSON.stringify(cached).includes("Closes"), false);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - reads the sub-agent tier from the body marker, defaulting to sonnet (Issue #3404)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const mockGh = async (_args: string[]): Promise<string> =>
      JSON.stringify([
        {
          number: 1,
          title: "marked",
          headRefName: "issue-1",
          mergedAt: "2026-09-07T11:00:00Z",
          body: 'Summary\n\n<!-- vibe-sub-agent-tier tier="haiku" -->',
        },
        {
          number: 2,
          title: "unmarked",
          headRefName: "issue-2",
          mergedAt: "2026-09-07T11:00:00Z",
          body: "Summary only",
        },
        { number: 3, title: "no body", headRefName: "issue-3" },
      ]);
    const prs = await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(prs[0]?.subAgentTier, "haiku");
    assertEquals(prs[1]?.subAgentTier, "sonnet");
    assertEquals(prs[2]?.subAgentTier, "sonnet");
    // The cached entry keeps the tier but none of the body text.
    const cached = await cache.read<
      { prs: Array<Record<string, unknown>> }
    >("o/r", "prs_merged_bot");
    assertEquals(cached?.prs[0]?.subAgentTier, "haiku");
    assertEquals(cached?.prs[1]?.subAgentTier, "sonnet");
    assertEquals(cached?.prs[0]?.body, undefined);
    assertEquals(JSON.stringify(cached).includes("Summary"), false);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - serves an old-shape cache entry without a tier (Issue #3404)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // Written before the tier was collected: a bare array, no subAgentTier.
    await cache.write("o/r", "prs_merged_bot", [
      {
        number: 7,
        title: "old",
        headRefName: "issue-7",
        mergedAt: "2026-09-07T11:00:00Z",
        closingRefs: [7],
      },
    ]);
    let fetches = 0;
    const mockGh = async (_args: string[]): Promise<string> => {
      fetches++;
      return "[]";
    };
    const prs = await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(prs.length, 1);
    assertEquals(prs[0]?.number, 7);
    assertEquals(prs[0]?.subAgentTier, undefined);
    assertEquals(fetches, 0, "an old-shape entry needs no refetch");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - cache hit avoids gh call", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let callCount = 0;
    const mockGh = async (args: string[]): Promise<string> => {
      // Issue #2409: count the merged listing, not the open-set lookup.
      if (args.includes("merged")) callCount++;
      return JSON.stringify([
        { number: 1, title: "T", headRefName: "h" },
      ]);
    };
    await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(callCount, 1, "second call must use cache");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - cache invalidation forces refetch", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let callCount = 0;
    const mockGh = async (args: string[]): Promise<string> => {
      // Issue #2409: count the merged listing, not the open-set lookup.
      if (args.includes("merged")) callCount++;
      return "[]";
    };
    await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    await cache.invalidate("o/r", "prs_merged_bot");
    await fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh);
    assertEquals(callCount, 2);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchMergedPRsByUser - rejects invalid JSON (Issue #4257)", async () => {
  // Contract changed by Issue #4257: a failed call must surface as a
  // failure, never as "this user has no merged PRs here".
  const { cache, cleanup } = await makeTempCache();
  try {
    const mockGh = (_args: string[]): Promise<string> =>
      Promise.resolve("broken");
    await assertRejects(
      () => fetchMergedPRsByUser("o/r", "bot", cache, 30, mockGh),
      Error,
      "4257",
    );
    assertEquals(await cache.read("o/r", "prs_merged_bot"), null);
  } finally {
    await cleanup();
  }
});

// =============================================================================
// Never cache a failure as an empty list (Issue #4257)
// =============================================================================

Deno.test("issue_query - fetchAllIssues rejects empty gh output and leaves the cache untouched (Issue #4257)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // runGh-style failure: gh failed, the wrapper returned "".
    await assertRejects(
      () => fetchAllIssues("org/repo", cache, 100, () => Promise.resolve("")),
      Error,
      "4257",
    );
    assertEquals(
      await cache.read("org/repo", "issues_all"),
      null,
      "a failed list call must not poison issues_all",
    );

    // A subsequent good call populates the cache normally.
    const issues = await fetchAllIssues(
      "org/repo",
      cache,
      100,
      () =>
        Promise.resolve(JSON.stringify([{ number: 9, title: "Real issue" }])),
    );
    assertEquals(issues.length, 1);
    // Issue #1486: the payload now carries the `--limit` it was fetched
    // with, so a caller asking for a wider listing is never served a
    // narrower cached one.
    const cached = await cache.read<
      { limit: number; issues: unknown[]; rawCount: number }
    >(
      "org/repo",
      "issues_all",
    );
    assertEquals(cached?.limit, 100);
    assertEquals(cached?.issues.length, 1);
    assertEquals(cached?.rawCount, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllIssues rejects unparseable gh output without caching (Issue #4257)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    await assertRejects(
      () =>
        fetchAllIssues("org/repo", cache, 100, () => Promise.resolve("{oops")),
      Error,
      "4257",
    );
    assertEquals(await cache.read("org/repo", "issues_all"), null);
  } finally {
    await cleanup();
  }
});

// =============================================================================
// Malformed rows and non-array roots in fetchAllIssues (Issue #4110)
// =============================================================================

Deno.test("issue_query - fetchAllIssues rejects a non-array JSON root without caching (Issue #4110)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    await assertRejects(
      () => fetchAllIssues("org/repo", cache, 100, () => Promise.resolve("{}")),
      Error,
      "4110",
    );
    assertEquals(
      await cache.read("org/repo", "issues_all"),
      null,
      "a non-array root must not poison issues_all",
    );
  } finally {
    await cleanup();
  }
});

Deno.test("issue lists reject malformed rows without caching and retry successfully (Issue #4124)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    for (
      const [fetcher, key] of [[fetchAllIssues, "issues_all"], [
        fetchAllClosedIssues,
        "issues_closed_all",
      ]] as const
    ) {
      await assertRejects(
        () =>
          fetcher(
            "org/repo",
            cache,
            100,
            () =>
              Promise.resolve(listWithBadRow4110({ milestone: { title: 42 } })),
          ),
        Error,
        "milestone",
      );
      assertEquals(await cache.read("org/repo", key), null);
      const issues = await fetcher(
        "org/repo",
        cache,
        100,
        () => Promise.resolve(JSON.stringify([GOOD_ROW_4110])),
      );
      assertEquals(issues.map((issue) => issue.number), [1]);
    }
    await assertRejects(
      () =>
        fetchOpenIssuesByMilestone(
          "org/milestone",
          "v1",
          cache,
          () => Promise.resolve(listWithBadRow4110({ assignees: [null] })),
        ),
      Error,
      "assignees",
    );
    await assertRejects(
      () =>
        fetchIssuesByLabel(
          "org/label",
          "bug",
          cache,
          50,
          () => Promise.resolve(listWithBadRow4110({ labels: "bug" })),
        ),
      Error,
      "labels",
    );
  } finally {
    await cleanup();
  }
});

// =============================================================================
// gh < 2.94.0 rejects `subIssuesSummary` (Issue #3318)
// =============================================================================

Deno.test("issue_query - fetchAllIssues retries without subIssuesSummary when gh rejects it (Issue #3318)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const issues = await fetchAllIssues(
      "org/repo",
      cache,
      100,
      (args) => {
        calls++;
        const fields = args[args.indexOf("--json") + 1] ?? "";
        if (fields.includes("subIssuesSummary")) {
          // The exact message cli/cli's query_builder.go emits for a field
          // unknown to the running gh version (confirmed against gh 2.93.0,
          // which predates `subIssuesSummary`).
          return Promise.reject(
            new Error(
              'Unknown JSON field: "subIssuesSummary"\nAvailable fields:\n  number\n  title',
            ),
          );
        }
        return Promise.resolve(
          JSON.stringify([{ number: 9, title: "Pre-2.94 gh" }]),
        );
      },
    );
    assertEquals(calls, 2, "must retry once without the unsupported field");
    assertEquals(issues.length, 1);
    assertEquals(issues[0]?.number, 9);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllIssues surfaces the retry's own error when the fallback also fails (Issue #3318)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    await assertRejects(
      () =>
        fetchAllIssues("org/repo", cache, 100, (args) => {
          calls++;
          const fields = args[args.indexOf("--json") + 1] ?? "";
          if (fields.includes("subIssuesSummary")) {
            return Promise.reject(
              new Error('Unknown JSON field: "subIssuesSummary"'),
            );
          }
          return Promise.reject(new Error("gh: network unreachable"));
        }),
      Error,
      "network unreachable",
    );
    assertEquals(calls, 2, "must have attempted the retry before failing");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllIssues does not retry a genuine gh failure (Issue #3318)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    await assertRejects(
      () =>
        fetchAllIssues("org/repo", cache, 100, () => {
          calls++;
          return Promise.reject(new Error("gh: rate limit exceeded"));
        }),
      Error,
      "rate limit",
    );
    assertEquals(calls, 1, "an unrelated gh failure must not be retried");
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllIssues caches a genuine empty list (Issue #4257)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const issues = await fetchAllIssues(
      "org/repo",
      cache,
      100,
      () => Promise.resolve("[]"),
    );
    assertEquals(issues, []);
    // Issue #1486: stored as `{ limit, issues }` rather than a bare array.
    assertEquals(
      await cache.read("org/repo", "issues_all"),
      { limit: 100, issues: [], rawCount: 0 },
      "an empty successful list is a real answer and belongs in the cache",
    );
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - a 100-limit cache entry does not serve a 200-limit caller (Issue #1486)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // A full 100-issue listing: it may have been truncated at its limit.
    const hundred = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
    }));
    const limits: string[] = [];
    const gh = (args: string[]) => {
      const limit = args[args.indexOf("--limit") + 1] ?? "";
      limits.push(limit);
      const count = Number(limit);
      return Promise.resolve(
        JSON.stringify(
          Array.from({ length: Math.min(count, 150) }, (_, i) => ({
            number: i + 1,
            title: `Issue ${i + 1}`,
          })),
        ),
      );
    };

    const first = await fetchAllIssues(
      "org/repo",
      cache,
      100,
      () => Promise.resolve(JSON.stringify(hundred)),
    );
    assertEquals(first.length, 100);

    // The 200-limit caller must not be handed the narrower listing.
    const second = await fetchAllIssues("org/repo", cache, 200, gh);
    assertEquals(limits, ["200"]);
    assertEquals(second.length, 150);

    // ...and the wider entry now serves the 100-limit caller with no call.
    const third = await fetchAllIssues("org/repo", cache, 100, () => {
      throw new Error("must be served from the cache");
    });
    assertEquals(third.length, 150);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - a malformed truncated listing is rejected and refetched (Issue #4124)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // A malformed row must not produce a cached 99-of-100 snapshot.
    const rows: Record<string, unknown>[] = [{ title: "no number" }];
    for (let i = 1; i < 100; i++) rows.push({ number: i, title: `Issue ${i}` });
    await assertRejects(
      () =>
        fetchAllIssues(
          "org/repo",
          cache,
          100,
          () => Promise.resolve(JSON.stringify(rows)),
        ),
      Error,
      "number",
    );
    assertEquals(await cache.read("org/repo", "issues_all"), null);

    let widerCall = 0;
    const second = await fetchAllIssues("org/repo", cache, 200, () => {
      widerCall++;
      return Promise.resolve(JSON.stringify([{ number: 1, title: "Wide" }]));
    });
    assertEquals(widerCall, 1, "the wider caller must refetch, not be served");
    assertEquals(second.length, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - a short listing serves any limit (Issue #1486)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // Fewer issues than the limit proves the listing was exhaustive, so a
    // wider caller can be served without a refetch.
    await fetchAllIssues(
      "org/repo",
      cache,
      100,
      () => Promise.resolve(JSON.stringify([{ number: 1, title: "Only one" }])),
    );

    const wider = await fetchAllIssues("org/repo", cache, 200, () => {
      throw new Error("a complete listing must be served from the cache");
    });
    assertEquals(wider.length, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - a legacy bare-array cache entry is still readable (Issue #1486)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // Entries written before #1486 hold the array itself.
    await cache.write("org/repo", "issues_all", [
      { number: 4, title: "Legacy", labels: [], assignees: [] },
    ]);
    const issues = await fetchAllIssues("org/repo", cache, 100, () => {
      throw new Error("a legacy entry must still be served");
    });
    assertEquals(issues.length, 1);
    assertEquals(issues[0]?.number, 4);
  } finally {
    await cleanup();
  }
});

Deno.test(
  "issue_query - a pre-#3314 issues_all entry (no subIssuesSummary field) is served, and the census/audit treat it as not sub-issue-blocked (Issue #3318)",
  async () => {
    const { cache, cleanup } = await makeTempCache();
    try {
      // Simulates a row written by the release before #3314 — the field is
      // absent from the object entirely, not merely `undefined`, matching
      // what the file-backed cache actually held pre-deploy.
      const oldShapeIssue = {
        number: 2503,
        title: "Parent with open sub-issues",
        url: "https://github.com/org/repo/issues/2503",
        author: "someone",
        assignees: [],
        labels: ["work-on"],
        createdAt: "2024-01-01T00:00:00Z",
        milestone: "",
      };
      await cache.write("org/repo", "issues_all", {
        limit: 100,
        issues: [oldShapeIssue],
      });

      const issues = await fetchAllIssues("org/repo", cache, 100, () => {
        throw new Error("a pre-#3314 entry must be served, not refetched");
      });
      assertEquals(issues, [oldShapeIssue]);
      assert(
        !("subIssuesSummary" in issues[0]!),
        "the old-shape row must carry no subIssuesSummary field at all",
      );

      // CODING-STANDARDS.md "Changing the Shape of Persisted Data": the key
      // (`issues_all`) is kept, and both production readers of the new field
      // already treat its absence as "not blocked" — the pre-#3314 reading —
      // for up to the cache's 600s TTL after a deploy.
      const verdicts = classifyIssues(issues, { workerUser: "vibebot" });
      assertEquals(verdicts[0]?.claimable, true);

      const census = buildIdleDecisionCensus({
        decisionPoint: "filing",
        workerUser: "vibebot",
        repos: [{
          repo: "org/repo",
          monitored: true,
          scannedThisCycle: true,
          nice: 0,
          issues,
        }],
      });
      assertEquals(census.perRepo[0]?.unblocked.workOn, 1);
      assertEquals(census.perRepo[0]?.dependencyBlocked, 0);
    } finally {
      await cleanup();
    }
  },
);

Deno.test("issue_query - fetchMergedPRsByUser rejects empty gh output instead of caching [] (Issue #4257)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // The old code turned "" into JSON.parse("[]") and cached an empty
    // list — branch cleanup and close-issues then saw a repo with no
    // merged PRs for the 10-minute TTL.
    await assertRejects(
      () =>
        fetchMergedPRsByUser(
          "org/repo",
          "testuser",
          cache,
          30,
          () => Promise.resolve(""),
        ),
      Error,
      "4257",
    );
    assertEquals(await cache.read("org/repo", "prs_merged_testuser"), null);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchAllOpenPRs rejects empty gh output instead of caching [] (Issue #4257)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // "No open PRs" is what marks a branch deletion safe — a failed call
    // must never masquerade as that answer.
    await assertRejects(
      () => fetchAllOpenPRs("org/repo", cache, 50, () => Promise.resolve("")),
      Error,
      "4257",
    );
    assertEquals(await cache.read("org/repo", "prs_open_all"), null);
  } finally {
    await cleanup();
  }
});

Deno.test("fetchAllClosedIssues rejects failures without caching (Issue #4124)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    for (const output of ["", "not json", "{}", "null"]) {
      await assertRejects(
        () =>
          fetchAllClosedIssues(
            "org/repo",
            cache,
            500,
            () => Promise.resolve(output),
          ),
        Error,
      );
      assertEquals(await cache.read("org/repo", "issues_closed_all"), null);
    }
    await assertRejects(
      () =>
        fetchAllClosedIssues(
          "org/repo",
          cache,
          500,
          () => Promise.reject(new Error("network failure")),
        ),
      Error,
      "network failure",
    );
    assertEquals(await cache.read("org/repo", "issues_closed_all"), null);
    assertEquals(
      await fetchAllClosedIssues(
        "org/repo",
        cache,
        500,
        () => Promise.resolve("[]"),
      ),
      [],
    );
    assertEquals(await cache.read("org/repo", "issues_closed_all"), []);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestone carries updatedAt and still reads an old-shape cache entry (PR #3640 review)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let jsonFields = "";
    const fresh = await fetchClosedIssuesByMilestone(
      "org/repo",
      "v1",
      cache,
      (args) => {
        jsonFields = args[args.indexOf("--json") + 1] ?? "";
        return Promise.resolve(JSON.stringify([{
          number: 1,
          title: "A",
          milestone: { title: "v1" },
          updatedAt: "2026-10-05T00:00:00Z",
        }, {
          // An empty timestamp is no timestamp: it must not key a cache.
          number: 3,
          title: "C",
          milestone: { title: "v1" },
          updatedAt: "",
        }]));
      },
    );
    assertEquals(fresh, [{
      number: 1,
      title: "A",
      updatedAt: "2026-10-05T00:00:00Z",
    }, { number: 3, title: "C" }]);
    assertEquals(jsonFields, "number,title,milestone,updatedAt");

    // Seed an entry written before `updatedAt` existed: it is served as it is,
    // with no updatedAt invented for it.
    await cache.write("org/repo", "issues_closed_all", [
      { number: 2, title: "B", milestone: "v1" },
    ]);
    const old = await fetchClosedIssuesByMilestone(
      "org/repo",
      "v1",
      cache,
      () => Promise.reject(new Error("must be served from cache")),
    );
    assertEquals(old, [{ number: 2, title: "B" }]);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber reads one page by number and maps updated_at (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const calls: string[][] = [];
    const issues = await fetchClosedIssuesByMilestoneNumber(
      "org/repo",
      7,
      cache,
      (args) => {
        calls.push(args);
        return Promise.resolve(JSON.stringify([
          { number: 1, title: "A", updated_at: "2026-10-05T00:00:00Z" },
          // An empty timestamp is no timestamp: it must not be invented.
          { number: 2, title: "B", updated_at: "" },
        ]));
      },
    );
    assertEquals(issues, [
      { number: 1, title: "A", updatedAt: "2026-10-05T00:00:00Z" },
      { number: 2, title: "B" },
    ]);
    assertEquals(calls, [[
      "api",
      "repos/org/repo/issues?milestone=7&state=closed&per_page=100",
      "--paginate",
      "--jq",
      '[.[] | select(has("pull_request") | not) | {number, title, updated_at}]',
    ]]);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber concatenates pages in order (Issue #3662)", async () => {
  const issues = await fetchClosedIssuesByMilestoneNumber(
    "org/repo",
    7,
    undefined,
    () =>
      Promise.resolve(
        '[{"number":1,"title":"A"}]\n' +
          '[{"number":2,"title":"B"},{"number":3,"title":"C"}]\n',
      ),
  );
  assertEquals(issues, [
    { number: 1, title: "A" },
    { number: 2, title: "B" },
    { number: 3, title: "C" },
  ]);
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber skips a page entry with no numeric number (Issue #3662)", async () => {
  const issues = await fetchClosedIssuesByMilestoneNumber(
    "org/repo",
    7,
    undefined,
    () =>
      Promise.resolve(
        '[null,{"title":"no number"},{"number":"5","title":"string number"},' +
          '{"number":6,"title":"F"}]\n',
      ),
  );
  assertEquals(issues, [{ number: 6, title: "F" }]);
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber blank output throws and is not cached (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const fake = (): Promise<string> => {
      calls++;
      return Promise.resolve(
        calls === 1 ? "" : JSON.stringify([{ number: 4, title: "D" }]),
      );
    };
    await assertRejects(
      () => fetchClosedIssuesByMilestoneNumber("org/repo", 7, cache, fake),
      Error,
      "4257",
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_7"),
      null,
      "blank output must not be cached as no closed issues",
    );

    // The failure was not cached, so the next call re-reads and succeeds.
    const issues = await fetchClosedIssuesByMilestoneNumber(
      "org/repo",
      7,
      cache,
      fake,
    );
    assertEquals(issues, [{ number: 4, title: "D" }]);
    assertEquals(calls, 2);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber propagates a gh failure and does not cache it (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const fake = (): Promise<string> => {
      calls++;
      return calls === 1
        ? Promise.reject(new Error("rate limited"))
        : Promise.resolve("[]");
    };
    await assertRejects(
      () => fetchClosedIssuesByMilestoneNumber("org/repo", 7, cache, fake),
      Error,
      "rate limited",
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_7"),
      null,
      "a failed call must not poison issues_closed_milestone_7",
    );
    assertEquals(
      await fetchClosedIssuesByMilestoneNumber("org/repo", 7, cache, fake),
      [],
    );
    assertEquals(calls, 2);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber throws on a malformed page and does not cache it (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    await assertRejects(
      () =>
        fetchClosedIssuesByMilestoneNumber(
          "org/repo",
          7,
          cache,
          () => Promise.resolve('[{"number":1,"title":"A"}]\n[{"number":2,'),
        ),
      Error,
      "not valid JSON",
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_7"),
      null,
    );
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber throws on a page that is not an array (Issue #3662)", async () => {
  await assertRejects(
    () =>
      fetchClosedIssuesByMilestoneNumber(
        "org/repo",
        7,
        undefined,
        () => Promise.resolve('{"number":1,"title":"A"}'),
      ),
    Error,
    "not a JSON array",
  );
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber rejects a non-positive-integer number before calling gh (Issue #3662)", async () => {
  for (const bad of [0, -1, 1.5, NaN]) {
    let calls = 0;
    await assertRejects(
      () =>
        fetchClosedIssuesByMilestoneNumber(
          "org/repo",
          bad,
          undefined,
          () => {
            calls++;
            return Promise.resolve("[]");
          },
        ),
      Error,
      "positive integer",
    );
    assertEquals(calls, 0, `gh must not be called for milestone ${bad}`);
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber serves a second call from cache (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const fake = (): Promise<string> => {
      calls++;
      return Promise.resolve(JSON.stringify([{ number: 1, title: "A" }]));
    };
    const first = await fetchClosedIssuesByMilestoneNumber(
      "org/repo",
      7,
      cache,
      fake,
    );
    const second = await fetchClosedIssuesByMilestoneNumber(
      "org/repo",
      7,
      cache,
      fake,
    );
    assertEquals(second, first);
    assertEquals(calls, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber keys the cache per milestone (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const fake = (args: string[]): Promise<string> => {
      calls++;
      return Promise.resolve(
        (args[1] ?? "").includes("milestone=1&")
          ? JSON.stringify([{ number: 10, title: "one" }])
          : JSON.stringify([{ number: 20, title: "two" }]),
      );
    };
    assertEquals(
      await fetchClosedIssuesByMilestoneNumber("org/repo", 1, cache, fake),
      [{ number: 10, title: "one" }],
    );
    assertEquals(
      await fetchClosedIssuesByMilestoneNumber("org/repo", 2, cache, fake),
      [{ number: 20, title: "two" }],
    );
    assertEquals(
      calls,
      2,
      "milestone 2 must not be served milestone 1's entry",
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_1"),
      [{ number: 10, title: "one" }],
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_2"),
      [{ number: 20, title: "two" }],
    );
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchClosedIssuesByMilestoneNumber caches [] as a valid empty result (Issue #3662)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const fake = (): Promise<string> => {
      calls++;
      return Promise.resolve("[]");
    };
    assertEquals(
      await fetchClosedIssuesByMilestoneNumber("org/repo", 7, cache, fake),
      [],
    );
    assertEquals(
      await cache.read("org/repo", "issues_closed_milestone_7"),
      [],
    );
    assertEquals(
      await fetchClosedIssuesByMilestoneNumber(
        "org/repo",
        7,
        cache,
        () => Promise.reject(new Error("must be served from cache")),
      ),
      [],
    );
    assertEquals(calls, 1);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - #3662 regression: a milestone outside the repo-wide batch is read by number", async () => {
  // The repo-wide `issue list --state closed` batch holds only the newest
  // closed issues, none of them in milestone "v1". The milestone's own closed
  // issues sit beyond that batch, so only the number-based REST read finds them.
  const fakeGh = (args: string[]): Promise<string> => {
    if (args[0] === "issue") {
      return Promise.resolve(JSON.stringify([{
        number: 900,
        title: "Newest",
        milestone: { title: "v9" },
        updatedAt: "2026-10-10T00:00:00Z",
      }]));
    }
    if (
      args[0] === "api" &&
      args[1] === "repos/org/repo/issues?milestone=1&state=closed&per_page=100"
    ) {
      return Promise.resolve(JSON.stringify([{
        number: 3,
        title: "Old",
        updated_at: "2025-01-01T00:00:00Z",
      }]));
    }
    return Promise.reject(new Error(`unexpected gh call: ${args.join(" ")}`));
  };

  assertEquals(
    await fetchClosedIssuesByMilestone("org/repo", "v1", undefined, fakeGh),
    [],
  );
  assertEquals(
    await fetchClosedIssuesByMilestoneNumber(
      "org/repo",
      1,
      undefined,
      fakeGh,
    ),
    [{ number: 3, title: "Old", updatedAt: "2025-01-01T00:00:00Z" }],
  );
});

Deno.test("issue_query - fetchOpenMilestoneClosedCounts maps title to closed_issues (Issue #2009)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const mockGh = (args: string[]): Promise<string> => {
      assert(args.includes("api"));
      assert(
        args.some((arg) => arg.includes("repos/org/repo/milestones")),
      );
      return Promise.resolve(JSON.stringify([
        { title: "Almost done", open_issues: 1, closed_issues: 4 },
        { title: "Brand new", open_issues: 3, closed_issues: 0 },
        { title: "Missing closed", open_issues: 2 },
      ]));
    };
    const counts = await fetchOpenMilestoneClosedCounts(
      "org/repo",
      cache,
      mockGh,
    );
    assertEquals(counts.get("Almost done"), 4);
    assertEquals(counts.get("Brand new"), 0);
    assertEquals(counts.get("Missing closed"), 0);
    assertEquals(
      await cache.read("org/repo", "milestones_open_counts") !== null,
      true,
    );
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchOpenMilestoneClosedCounts serves the cache (Issue #2009)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    let calls = 0;
    const mockGh = (): Promise<string> => {
      calls++;
      return Promise.resolve(JSON.stringify([
        { title: "Almost done", closed_issues: 2 },
      ]));
    };
    await fetchOpenMilestoneClosedCounts("org/repo", cache, mockGh);
    const again = await fetchOpenMilestoneClosedCounts(
      "org/repo",
      cache,
      mockGh,
    );
    assertEquals(calls, 1);
    assertEquals(again.get("Almost done"), 2);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchOpenMilestoneClosedCounts rejects empty gh output (Issue #2009)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    await assertRejects(
      () =>
        fetchOpenMilestoneClosedCounts(
          "org/repo",
          cache,
          () => Promise.resolve(""),
        ),
      Error,
      "4257",
    );
    assertEquals(await cache.read("org/repo", "milestones_open_counts"), null);
  } finally {
    await cleanup();
  }
});

Deno.test("parsePRListJson - carries isDraft through when the listing asked for it (Issue #1800)", () => {
  const prs = parsePRListJson(JSON.stringify([
    {
      number: 1794,
      title: "draft",
      baseRefName: "m",
      headRefName: "s",
      isDraft: true,
    },
    {
      number: 1792,
      title: "ready",
      baseRefName: "main",
      headRefName: "i",
      isDraft: false,
    },
    {
      number: 1700,
      title: "older cache shape",
      baseRefName: "main",
      headRefName: "j",
    },
  ]));
  assertEquals(prs.map((p) => p.isDraft), [true, false, undefined]);
});

// =============================================================================
// Issue #2688: planning pickup trusts the worker's own work-on hand-off
// =============================================================================

function handoffGh(
  events: Array<[string, string, string]>,
): (args: string[]) => Promise<string> {
  return (_args: string[]) =>
    Promise.resolve(JSON.stringify(
      events.map(([event, name, login]) => ({
        event,
        label: { name },
        actor: { login },
      })),
    ));
}

Deno.test("issue_query - wasLabelAddedByAllowedAuthor trusts a worker planning hand-off (Issue #2688)", async () => {
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    2688,
    "planning",
    ["alice", "stsvcbot"],
    handoffGh([
      ["labeled", "work-on", "alice"],
      ["labeled", "planning", "stsvcbot"],
    ]),
    undefined,
    ["stsvcbot"],
  );
  assertEquals(result, true);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor strips worker planning after work-on is removed (Issue #2688)", async () => {
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    2688,
    "planning",
    ["alice", "stsvcbot"],
    handoffGh([
      ["labeled", "work-on", "alice"],
      ["labeled", "planning", "stsvcbot"],
      ["unlabeled", "work-on", "alice"],
    ]),
    undefined,
    ["stsvcbot"],
  );
  assertEquals(result, false);
});

Deno.test("issue_query - wasLabelAddedByAllowedAuthor never trusts a worker-applied work-on (Issue #2688)", async () => {
  const result = await wasLabelAddedByAllowedAuthor(
    "owner/repo",
    2688,
    "work-on",
    ["alice", "stsvcbot"],
    handoffGh([
      ["labeled", "planning", "alice"],
      ["labeled", "work-on", "stsvcbot"],
    ]),
    undefined,
    ["stsvcbot"],
  );
  assertEquals(result, false);
});

// =============================================================================
// The claim scan's labelled-issue window (Issue #4464)
// =============================================================================

Deno.test("issue_query - fetchIssuesByLabel at SCAN_LABELLED_ISSUE_LIMIT returns all 120 labelled issues from a cold cache (Issue #4464)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    // 120 labelled issues, newest-first as `gh issue list` returns them.
    const listing = Array.from({ length: 120 }, (_, i) => ({
      number: 120 - i,
      title: `Issue ${120 - i}`,
      labels: [{ name: "work-on" }],
    }));
    const limits: string[] = [];
    const gh = (args: string[]) => {
      const limit = args[args.indexOf("--limit") + 1] ?? "";
      limits.push(limit);
      return Promise.resolve(
        JSON.stringify(listing.slice(0, Number(limit))),
      );
    };

    const issues = await fetchIssuesByLabel(
      "org/repo",
      "work-on",
      cache,
      SCAN_LABELLED_ISSUE_LIMIT,
      gh,
    );

    assertEquals(issues.length, 120);
    // The scan's window is the listing's width, so the call asks for 200.
    assertEquals(limits, ["200"]);
  } finally {
    await cleanup();
  }
});

Deno.test("issue_query - fetchIssuesByLabel with the default limit still returns 50 and requests --limit 100 (Issue #4464)", async () => {
  const { cache, cleanup } = await makeTempCache();
  try {
    const listing = Array.from({ length: 120 }, (_, i) => ({
      number: 120 - i,
      title: `Issue ${120 - i}`,
      labels: [{ name: "work-on" }],
    }));
    const limits: string[] = [];
    const gh = (args: string[]) => {
      const limit = args[args.indexOf("--limit") + 1] ?? "";
      limits.push(limit);
      return Promise.resolve(
        JSON.stringify(listing.slice(0, Number(limit))),
      );
    };

    // `undefined` takes the default limit of 50, as the other callers do.
    const issues = await fetchIssuesByLabel(
      "org/repo",
      "work-on",
      cache,
      undefined,
      gh,
    );

    assertEquals(issues.length, 50);
    assertEquals(limits, ["100"]);
  } finally {
    await cleanup();
  }
});

Deno.test("fetchMergedPRsByIssueBranch - requests merged issue heads and returns validated delivery metadata", async () => {
  const calls: string[][] = [];
  const result = await fetchMergedPRsByIssueBranch("owner/repo", 42, (args) => {
    calls.push(args);
    return Promise.resolve(JSON.stringify([{
      number: 7,
      title: "Custom title",
      baseRefName: "milestone/work",
      headRefName: "issue-42-fix",
      mergedAt: "2026-10-21T00:00:00Z",
      closedAt: "2026-10-21T00:00:00Z",
      author: { login: "agent" },
      isCrossRepository: false,
    }]));
  });
  assertEquals(calls, [[
    "pr",
    "list",
    "--repo",
    "owner/repo",
    "--state",
    "merged",
    "--search",
    "head:issue-42",
    "--json",
    "number,title,baseRefName,headRefName,mergedAt,closedAt,author,isCrossRepository",
    "--limit",
    "1000",
  ]]);
  assertEquals(result, [{
    number: 7,
    title: "Custom title",
    baseRefName: "milestone/work",
    headRefName: "issue-42-fix",
    mergedAt: "2026-10-21T00:00:00Z",
    closedAt: "2026-10-21T00:00:00Z",
    author: "agent",
    isCrossRepository: false,
  }]);
});

Deno.test("fetchMergedPRsByIssueBranch - distinguishes unreadable searches from empty results", async () => {
  assertEquals(
    await fetchMergedPRsByIssueBranch("owner/repo", 42, () => {
      throw new Error("HTTP 502: Bad Gateway");
    }),
    null,
  );
  for (const response of ["invalid JSON", "{}", "null", "42"]) {
    assertEquals(
      await fetchMergedPRsByIssueBranch(
        "owner/repo",
        42,
        () => Promise.resolve(response),
      ),
      null,
      response,
    );
  }
  assertEquals(
    await fetchMergedPRsByIssueBranch(
      "owner/repo",
      42,
      () => Promise.resolve("[]"),
    ),
    [],
  );
});

Deno.test("fetchMergedPRsByIssueBranch - rejects malformed rows without claiming a delivery", async () => {
  const valid = {
    number: 7,
    headRefName: "issue-42-fix",
    mergedAt: "2026-10-21T00:00:00Z",
    isCrossRepository: false,
  };
  const result = await fetchMergedPRsByIssueBranch(
    "owner/repo",
    42,
    () =>
      Promise.resolve(JSON.stringify([
        null,
        42,
        {},
        { ...valid, number: "7" },
        { ...valid, isCrossRepository: true },
        { ...valid, isCrossRepository: undefined },
        { ...valid, headRefName: "issue-420-fix" },
        { ...valid, headRefName: "sync/milestone/work" },
        { ...valid, headRefName: null },
        { ...valid, mergedAt: null },
        { ...valid, mergedAt: "" },
      ])),
  );
  assertEquals(result, []);
});
