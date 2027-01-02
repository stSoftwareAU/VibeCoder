/**
 * Tests for diagnose_issue.ts (Issue #1063).
 *
 * Uses mock gh command functions to test the diagnostic logic
 * without requiring real GitHub API access.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals, assertExists, assertRejects } from "@std/assert";
import {
  createDiagnosticIssueFetcher,
  diagnoseIssue,
  formatDiagnosticReport,
} from "../lib/diagnose_issue.ts";
import type { DiagnosticCheck } from "../lib/diagnose_issue.ts";
import { buildExternalActionHoldLine } from "../lib/external_action_hold.ts";
import { buildWorkerRecordBlock } from "../lib/worker_record_block.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { WorkerConfig } from "../types.ts";

/**
 * Find a check by name and assert it exists.
 */
function findCheck(checks: DiagnosticCheck[], name: string): DiagnosticCheck {
  const check = checks.find((c) => c.name === name);
  assertExists(check, `Expected check "${name}" to exist`);
  return check;
}

/**
 * Build a test config with common defaults.
 */
function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const base = buildDefaultWorkerConfig();
  return {
    ...base,
    repos: ["owner/repo"],
    issueLabels: ["help wanted", "claude"],
    allowedAuthors: ["alice"],
    workOnLabel: "work-on",
    failedLabel: "failed",
    failedOnceLabel: "failed-once",
    refineIssueLabel: "refine-issue",
    planningLabel: "planning",
    questionLabel: "question",
    needsRevisionLabel: "needs-revision",
    shuffleRepos: false,
    ...overrides,
  };
}

/**
 * Standard issue data for a well-formed open issue with a discovery label.
 */
function makeIssueViewData(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: "Test issue",
    url: "https://github.com/owner/repo/issues/42",
    assignees: [],
    labels: [{ name: "help wanted" }],
    createdAt: "2024-01-01T00:00:00Z",
    author: { login: "alice" },
    milestone: null,
    ...overrides,
  };
}

/**
 * Create a mock gh command function for diagnostic tests.
 */
function createMockGh(opts: {
  issueView?: Record<string, unknown>;
  allIssues?: Record<string, unknown>[];
  prs?: Record<string, unknown>[];
  timeline?: Record<string, unknown>[];
  issueBody?: string;
  failIssueView?: boolean;
  /**
   * When set, `prs` are only returned for this `--author` (Issue #4078),
   * so a test can control which fleet login the blocking PR is stamped
   * with.
   */
  prAuthor?: string;
  /**
   * Native sub-issue numbers in the same repo (Issue #3329), answered on
   * the `sub_issues` endpoint read.
   */
  subIssues?: number[];
}): (args: string[]) => Promise<string> {
  return async (args: string[]): Promise<string> => {
    const command = args.join(" ");

    // Single issue view
    if (command.includes("issue view")) {
      if (opts.failIssueView) {
        throw new Error("Issue not found");
      }
      if (command.includes("body")) {
        return JSON.stringify({ body: opts.issueBody ?? "" });
      }
      if (command.includes("state")) {
        return JSON.stringify({
          number: (opts.issueView as { number?: number })?.number ?? 42,
          state: "OPEN",
          title: "Test issue",
        });
      }
      if (command.includes("milestone") && !command.includes("title")) {
        return JSON.stringify({
          milestone: (opts.issueView as { milestone?: unknown })?.milestone ??
            null,
        });
      }
      return JSON.stringify(opts.issueView ?? makeIssueViewData());
    }

    // Issue list (all issues)
    if (command.includes("issue list")) {
      return JSON.stringify(
        opts.allIssues ?? [opts.issueView ?? makeIssueViewData()],
      );
    }

    // PR list
    if (command.includes("pr list")) {
      if (opts.prAuthor !== undefined) {
        const idx = args.indexOf("--author");
        const author = idx >= 0 ? args[idx + 1] : "";
        if (author !== opts.prAuthor) return "[]";
      }
      return JSON.stringify(opts.prs ?? []);
    }

    // Timeline
    if (command.includes("timeline")) {
      return JSON.stringify(opts.timeline ?? []);
    }

    // Native sub-issues read (Issue #3329): one JSON array line, gh's
    // real `--paginate --jq` shape.
    if (command.includes("api") && command.includes("/sub_issues")) {
      const numbers = opts.subIssues ?? [];
      return JSON.stringify(
        numbers.map((number) => ({
          number,
          repository_url: "https://api.github.com/repos/owner/repo",
        })),
      );
    }

    // API call for issue body (legacy getSubIssues shape, still used by
    // some fixtures that stub a plain `issues/<n>` read)
    if (command.includes("api") && command.includes("issues/")) {
      return JSON.stringify({ body: opts.issueBody ?? "" });
    }

    return "[]";
  };
}

// =============================================================================
// Issue not found
// =============================================================================

Deno.test("diagnose_issue - reports failure when issue cannot be fetched", async () => {
  const config = makeConfig();
  const mockGh = createMockGh({ failIssueView: true });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  assertEquals(report.wouldBePickedUp, false);
  assertEquals(report.checks.length, 1);
  assertEquals(report.checks[0]!.name, "issue-exists");
  assertEquals(report.checks[0]!.passed, false);
});

// =============================================================================
// All checks pass — eligible issue
// =============================================================================

Deno.test("diagnose_issue - all checks pass for a clean eligible issue", async () => {
  const config = makeConfig();
  const mockGh = createMockGh({
    issueView: makeIssueViewData(),
    allIssues: [makeIssueViewData()],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  assertEquals(report.wouldBePickedUp, true);
  assertEquals(report.issueTitle, "Test issue");
  // All checks should pass
  for (const check of report.checks) {
    assert(
      check.passed,
      `Check "${check.name}" should pass but got: ${check.detail}`,
    );
  }
});

// =============================================================================
// Repo not in configured list
// =============================================================================

Deno.test("diagnose_issue - fails repo-allowed when repo not in config", async () => {
  const config = makeConfig({ repos: ["other/repo"] });
  const mockGh = createMockGh({ issueView: makeIssueViewData() });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "repo-allowed");
  assertEquals(check.passed, false);
  assert(check.suggestion !== undefined);
});

// =============================================================================
// Repo deprioritised
// =============================================================================

Deno.test("diagnose_issue - fails when repo is deprioritised", async () => {
  const config = makeConfig();
  const mockGh = createMockGh({ issueView: makeIssueViewData() });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
    isRepoDeprioritised: () => true,
  });

  const check = findCheck(report.checks, "repo-not-deprioritised");
  assertEquals(check.passed, false);
});

// =============================================================================
// Missing discovery label
// =============================================================================

Deno.test("diagnose_issue - fails when issue has no discovery label", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({ labels: [{ name: "bug" }] });
  const mockGh = createMockGh({ issueView });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "has-discovery-label");
  assertEquals(check.passed, false);
  assertEquals(report.wouldBePickedUp, false);
});

// =============================================================================
// Issue is assigned
// =============================================================================

Deno.test("diagnose_issue - fails when issue is assigned", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    assignees: [{ login: "someone" }],
  });
  const mockGh = createMockGh({ issueView });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "not-assigned");
  assertEquals(check.passed, false);
  assert(check.detail.includes("someone"));
});

// =============================================================================
// Blocking labels
// =============================================================================

Deno.test("diagnose_issue - fails when issue has a blocking label", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    labels: [{ name: "help wanted" }, { name: "failed" }],
  });
  const mockGh = createMockGh({ issueView });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "no-blocking-labels");
  assertEquals(check.passed, false);
  assert(check.detail.includes("failed"));
});

Deno.test("diagnose_issue - fails when issue carries the backtesting routing label (Issue #5946)", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    labels: [{ name: "top-priority" }, { name: "backtesting" }],
  });
  const mockGh = createMockGh({ issueView });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "no-blocking-labels");
  assertEquals(check.passed, false);
  assert(check.detail.includes("backtesting"));
});

// =============================================================================
// Issue in cooldown
// =============================================================================

Deno.test("diagnose_issue - fails when issue is in cooldown", async () => {
  const config = makeConfig();
  const mockGh = createMockGh({ issueView: makeIssueViewData() });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
    isIssueInCooldown: () => true,
  });

  const check = findCheck(report.checks, "not-in-cooldown");
  assertEquals(check.passed, false);
});

// =============================================================================
// Dependency blocked
// =============================================================================

Deno.test("diagnose_issue - fails when issue has open dependency", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData();
  const mockGh = createMockGh({
    issueView,
    issueBody: "Depends on #99",
  });

  // Override to return OPEN state for dependency #99
  const ghFn = async (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (
      command.includes("issue view") && command.includes("state") &&
      command.includes("99")
    ) {
      return JSON.stringify({
        number: 99,
        state: "OPEN",
        title: "Blocking issue",
      });
    }
    return await mockGh(args);
  };

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: ghFn,
  });

  const check = findCheck(report.checks, "not-dependency-blocked");
  assertEquals(check.passed, false);
  assert(check.detail.includes("#99"));
});

/**
 * Drive `diagnose_issue` against a candidate whose dependency #99 is CLOSED in
 * `depMilestone`, with `openMilestones` the repo's open milestone titles
 * (Issue #2533).
 */
async function diagnoseCrossMilestoneDependency(opts: {
  candidateMilestone: string;
  depMilestone: string | null;
  openMilestones: string[];
}) {
  const mockGh = createMockGh({
    issueView: makeIssueViewData({
      milestone: { title: opts.candidateMilestone },
    }),
    issueBody: "Depends on #99",
  });

  const ghFn = async (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (command.includes("milestones?state=open")) {
      return JSON.stringify(
        opts.openMilestones.map((title) => ({ title, closed_issues: 1 })),
      );
    }
    if (
      command.includes("issue view") && command.includes("state") &&
      command.includes("99")
    ) {
      return JSON.stringify({
        number: 99,
        state: "CLOSED",
        title: "Dependency",
        milestone: opts.depMilestone ? { title: opts.depMilestone } : null,
      });
    }
    return await mockGh(args);
  };

  const report = await diagnoseIssue("owner/repo", 42, makeConfig(), {
    githubUser: "bot",
    ghCommandFn: ghFn,
  });
  return findCheck(report.checks, "not-dependency-blocked");
}

Deno.test(
  "diagnose_issue - names the open milestone holding a closed dependency (Issue #2533)",
  async () => {
    const check = await diagnoseCrossMilestoneDependency({
      candidateMilestone: "Milestone 34",
      depMilestone: "Automatic buying from the score sheet",
      openMilestones: ["Milestone 34", "Automatic buying from the score sheet"],
    });

    assertEquals(check.passed, false);
    assert(check.detail.includes("#99"));
    assert(check.detail.includes("Automatic buying from the score sheet"));
  },
);

Deno.test(
  "diagnose_issue - a closed dependency in the candidate's own milestone is not held (Issue #2533)",
  async () => {
    const check = await diagnoseCrossMilestoneDependency({
      candidateMilestone: "Milestone 34",
      depMilestone: "Milestone 34",
      openMilestones: ["Milestone 34"],
    });

    assertEquals(check.passed, true);
  },
);

Deno.test(
  "diagnose_issue - a closed dependency in a closed milestone is not held (Issue #2533)",
  async () => {
    const check = await diagnoseCrossMilestoneDependency({
      candidateMilestone: "Milestone 34",
      depMilestone: "Milestone 32",
      openMilestones: ["Milestone 34"],
    });

    assertEquals(check.passed, true);
  },
);

Deno.test(
  "diagnose_issue - an unreadable sub-issue list fails the dependency check closed (Issue #3329)",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({ issueView: makeIssueViewData() });
    const ghFn = async (args: string[]): Promise<string> => {
      const command = args.join(" ");
      if (command.includes("/sub_issues")) {
        throw new Error("gh: Not Found (HTTP 404)");
      }
      return await mockGh(args);
    };

    const report = await diagnoseIssue("owner/repo", 42, config, {
      githubUser: "bot",
      ghCommandFn: ghFn,
    });

    const check = findCheck(report.checks, "not-dependency-blocked");
    assertEquals(check.passed, false);
    assert(check.detail.includes("could not be read (treated as blocked)"));
    assert(check.suggestion?.includes("gh access"));
    assertEquals(report.wouldBePickedUp, false);
  },
);

Deno.test(
  "diagnose_issue - an open native sub-issue blocks the parent (Issue #3329)",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issueView: makeIssueViewData(),
      subIssues: [55],
    });
    const ghFn = async (args: string[]): Promise<string> => {
      const command = args.join(" ");
      if (
        command.includes("issue view") && command.includes("state") &&
        command.includes("55")
      ) {
        return JSON.stringify({
          number: 55,
          state: "OPEN",
          title: "Child issue",
        });
      }
      return await mockGh(args);
    };

    const report = await diagnoseIssue("owner/repo", 42, config, {
      githubUser: "bot",
      ghCommandFn: ghFn,
    });

    const check = findCheck(report.checks, "not-dependency-blocked");
    assertEquals(check.passed, false);
    assert(check.detail.includes("#55"));
    assertEquals(
      check.suggestion,
      "Close the open sub-issues first, or remove the parent/child relationship",
    );
  },
);

Deno.test(
  "diagnose_issue - a body checkbox without a native link does not block (Issue #3329)",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issueView: makeIssueViewData(),
      issueBody: "- [ ] #55",
      subIssues: [],
    });
    const ghFn = async (args: string[]): Promise<string> => {
      const command = args.join(" ");
      if (
        command.includes("issue view") && command.includes("state") &&
        command.includes("55")
      ) {
        return JSON.stringify({
          number: 55,
          state: "OPEN",
          title: "Not actually a child",
        });
      }
      return await mockGh(args);
    };

    const report = await diagnoseIssue("owner/repo", 42, config, {
      githubUser: "bot",
      ghCommandFn: ghFn,
    });

    const check = findCheck(report.checks, "not-dependency-blocked");
    assertEquals(check.passed, true);
  },
);

// =============================================================================
// Work-on label author check
// =============================================================================

Deno.test("diagnose_issue - fails work-on author check when label added by unauthorised user", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    labels: [{ name: "work-on" }],
  });
  const mockGh = createMockGh({
    issueView,
    timeline: [{
      event: "labeled",
      label: { name: "work-on" },
      actor: { login: "unauthorised-user" },
      created_at: "2024-01-01T00:00:00Z",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "work-on-author-allowed");
  assertEquals(check.passed, false);
});

Deno.test("diagnose_issue - passes work-on author check when label added by allowed author", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    labels: [{ name: "work-on" }],
  });
  const mockGh = createMockGh({
    issueView,
    timeline: [{
      event: "labeled",
      label: { name: "work-on" },
      actor: { login: "alice" },
      created_at: "2024-01-01T00:00:00Z",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "work-on-author-allowed");
  assertEquals(check.passed, true);
});

// =============================================================================
// Format report
// =============================================================================

Deno.test("diagnose_issue - formatDiagnosticReport includes PASS/FAIL markers", () => {
  const report = {
    repo: "owner/repo",
    issueNumber: 42,
    issueTitle: "Test issue",
    checks: [
      { name: "repo-allowed", passed: true, detail: "Repo is allowed" },
      {
        name: "not-assigned",
        passed: false,
        detail: "Issue is assigned to bob",
        suggestion: "Unassign the issue",
      },
    ],
    wouldBePickedUp: false,
  };

  const output = formatDiagnosticReport(report);
  assert(output.includes("[PASS] repo-allowed"));
  assert(output.includes("[FAIL] not-assigned"));
  assert(output.includes("→ Unassign the issue"));
  assert(output.includes("1/2 checks passed"));
  assert(output.includes("would NOT be picked up"));
});

Deno.test("diagnose_issue - formatDiagnosticReport shows positive verdict when all pass", () => {
  const report = {
    repo: "owner/repo",
    issueNumber: 42,
    issueTitle: "Test issue",
    checks: [
      { name: "repo-allowed", passed: true, detail: "Repo is allowed" },
    ],
    wouldBePickedUp: true,
  };

  const output = formatDiagnosticReport(report);
  assert(output.includes("WOULD be picked up"));
});

// =============================================================================
// PR blocking
// =============================================================================

Deno.test("diagnose_issue - fails when blocked by open PR", async () => {
  // One fleet PR per slot (Issue #2663): with a cap of one, a single open
  // fleet PR on the default branch fills the stream.
  const config = makeConfig({ fleetPrSlots: 1 });
  const issueView = makeIssueViewData();
  const mockGh = createMockGh({
    issueView,
    prs: [{
      number: 100,
      title: "Fix something",
      baseRefName: "main",
      headRefName: "fix-branch",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "no-blocking-pr");
  assertEquals(check.passed, false);
  assert(check.detail.includes("#100"));
});

Deno.test("diagnose_issue - a human-authored PR is not reported as blocking (Issue #4133)", async () => {
  // `alice` is a trusted human: her PR is hers to manage, so the guard
  // ignores it and the diagnostic must agree with the scan.
  const config = makeConfig({ fleetPrAuthors: ["stsvcbot"] });
  const mockGh = createMockGh({
    issueView: makeIssueViewData(),
    prAuthor: "alice",
    prs: [{
      number: 100,
      title: "Fix something",
      baseRefName: "main",
      headRefName: "fix-branch",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "no-blocking-pr");
  assertEquals(check.passed, true);
  assertEquals(check.detail, "No blocking PRs found");
});

Deno.test("diagnose_issue - a fleet-authored blocking PR is reported as blocking (Issue #4133)", async () => {
  // The issue's own fleet PR holds it whatever the slot cap (Issue #2663).
  const config = makeConfig({ fleetPrAuthors: ["stsvcbot"] });
  const mockGh = createMockGh({
    issueView: makeIssueViewData(),
    prAuthor: "stsvcbot",
    prs: [{
      number: 100,
      title: "Fix something (#42)",
      baseRefName: "main",
      headRefName: "fix-branch",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "no-blocking-pr");
  assertEquals(check.passed, false);
  assert(check.detail.includes("#100"));
});

Deno.test("diagnose_issue - one unrelated fleet PR below the slot cap does not block (Issue #2663)", async () => {
  const config = makeConfig({ fleetPrAuthors: ["stsvcbot"] });
  const mockGh = createMockGh({
    issueView: makeIssueViewData(),
    prAuthor: "stsvcbot",
    prs: [{
      number: 100,
      title: "Fix something else (#7)",
      baseRefName: "main",
      headRefName: "issue-7-fix",
    }],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  assertEquals(findCheck(report.checks, "no-blocking-pr").passed, true);
});

// =============================================================================
// Milestone occupancy
// =============================================================================

Deno.test("diagnose_issue - fails when milestone is occupied by worker", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    milestone: { title: "v2.0" },
    // `idle-task` waits for a busy stream (Issue #2530).
    labels: [{ name: "idle-task" }],
  });
  const mockGh = createMockGh({
    issueView,
    allIssues: [
      makeIssueViewData({ milestone: { title: "v2.0" } }),
      {
        ...makeIssueViewData({ milestone: { title: "v2.0" } }),
        number: 99,
        assignees: [{ login: "bot" }],
      },
    ],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "milestone-not-occupied");
  assertEquals(check.passed, false);
  assert(check.detail.includes("v2.0"));
});

Deno.test(
  "diagnose_issue - a stream-sharing tier is not reported as occupied (Issue #2533)",
  async () => {
    const config = makeConfig();
    for (const tier of ["help wanted", "work-on"]) {
      const mockGh = createMockGh({
        issueView: makeIssueViewData({
          milestone: { title: "v2.0" },
          labels: [{ name: tier }],
        }),
        allIssues: [
          {
            ...makeIssueViewData({ milestone: { title: "v2.0" } }),
            number: 99,
            assignees: [{ login: "bot" }],
          },
        ],
      });

      const report = await diagnoseIssue("owner/repo", 42, config, {
        githubUser: "bot",
        ghCommandFn: mockGh,
      });

      const check = findCheck(report.checks, "milestone-not-occupied");
      assertEquals(check.passed, true, `${tier} shares the busy stream`);
      assert(check.detail.includes("shares the stream"));
      assertEquals(check.suggestion, undefined);
    }
  },
);

Deno.test("diagnose_issue - passes when milestone has only human-assigned issues", async () => {
  const config = makeConfig();
  const issueView = makeIssueViewData({
    milestone: { title: "v2.0" },
  });
  const mockGh = createMockGh({
    issueView,
    allIssues: [
      makeIssueViewData({ milestone: { title: "v2.0" } }),
      {
        ...makeIssueViewData({ milestone: { title: "v2.0" } }),
        number: 99,
        assignees: [{ login: "human-dev" }],
      },
    ],
  });

  const report = await diagnoseIssue("owner/repo", 42, config, {
    githubUser: "bot",
    ghCommandFn: mockGh,
  });

  const check = findCheck(report.checks, "milestone-not-occupied");
  assertEquals(check.passed, true);
});

// Issue #2533: `commands/diagnose_repo.ts` now reads its dependencies through
// this same fetcher, so these cover the reads both commands share.
Deno.test("createDiagnosticIssueFetcher - reads the milestone title in the one issue view", async () => {
  const calls: string[][] = [];
  const fetcher = createDiagnosticIssueFetcher((args) => {
    calls.push(args);
    return Promise.resolve(JSON.stringify({
      number: 726,
      state: "CLOSED",
      title: "Score sheet parser",
      milestone: { title: "Automatic buying from the score sheet" },
    }));
  });

  const state = await fetcher.getIssueState("owner/repo", 726);

  assertEquals(state.milestone, "Automatic buying from the score sheet");
  assertEquals(state.state, "CLOSED");
  assertEquals(calls.length, 1);
  assert(calls[0]!.includes("number,state,title,milestone"));
});

Deno.test("createDiagnosticIssueFetcher - a MERGED dependency resolves to CLOSED", async () => {
  const fetcher = createDiagnosticIssueFetcher(() =>
    Promise.resolve(
      JSON.stringify({ number: 7, state: "MERGED", title: "PR-backed" }),
    )
  );

  const state = await fetcher.getIssueState("owner/repo", 7);

  assertEquals(state.state, "CLOSED");
  assertEquals(state.milestone, null);
});

Deno.test("createDiagnosticIssueFetcher - a malformed issue view fails loud", async () => {
  const fetcher = createDiagnosticIssueFetcher(() =>
    Promise.resolve(JSON.stringify({ state: "OPEN", title: "no number" }))
  );

  await assertRejects(
    () => fetcher.getIssueState("owner/repo", 7),
    Error,
    "Invalid issue state JSON",
  );
});

Deno.test("createDiagnosticIssueFetcher - a failed sub-issue read rejects (Issue #3329)", async () => {
  const fetcher = createDiagnosticIssueFetcher(() =>
    Promise.reject(new Error("gh api failed"))
  );

  await assertRejects(() => fetcher.getSubIssues("owner/repo", 7));
});

Deno.test("createDiagnosticIssueFetcher - sub-issues come from the native endpoint (Issue #3329)", async () => {
  const fetcher = createDiagnosticIssueFetcher((args: string[]) => {
    assertEquals(args[1], "repos/owner/repo/issues/7/sub_issues?per_page=100");
    assert(args.includes("--paginate"));
    return Promise.resolve(
      JSON.stringify([
        {
          number: 11,
          repository_url: "https://api.github.com/repos/owner/repo",
        },
        {
          number: 12,
          repository_url: "https://api.github.com/repos/other/lib",
        },
      ]),
    );
  });

  const subs = await fetcher.getSubIssues("owner/repo", 7);

  assertEquals(subs, [
    { repo: "other/lib", number: 12 },
    { repo: "owner/repo", number: 11 },
  ]);
});

Deno.test("createDiagnosticIssueFetcher - a body task-list checkbox is not a sub-issue (Issue #3329)", async () => {
  const fetcher = createDiagnosticIssueFetcher((args: string[]) => {
    const command = args.join(" ");
    if (command.includes("/sub_issues")) return Promise.resolve("[]");
    return Promise.resolve(JSON.stringify({ body: "- [ ] #11\n" }));
  });

  const subs = await fetcher.getSubIssues("owner/repo", 7);

  assertEquals(subs, []);
});

// =============================================================================
// Required-check hold (Issue #6334)
// =============================================================================

Deno.test("diagnose_issue - a required-check hold fails not-time-deferred until the check is required (Issue #6334)", async () => {
  const issueBody = "Body\n\n" + buildWorkerRecordBlock([
    buildExternalActionHoldLine(42, "Quality"),
  ]);
  const base = createMockGh({ issueView: makeIssueViewData(), issueBody });

  for (
    const [required, passed] of [[["other"], false], [
      ["Quality"],
      true,
    ]] as const
  ) {
    const gh = (args: string[]): Promise<string> => {
      const endpoint = args[1] ?? "";
      if (endpoint === "repos/owner/repo") {
        return Promise.resolve(JSON.stringify({ default_branch: "main" }));
      }
      if (endpoint.startsWith("repos/owner/repo/rules/branches/main")) {
        return Promise.resolve(JSON.stringify([[{
          type: "required_status_checks",
          parameters: {
            required_status_checks: required.map((context) => ({ context })),
          },
        }]]));
      }
      if (endpoint === "repos/owner/repo/branches/main") {
        return Promise.resolve(JSON.stringify({
          protection: {
            required_status_checks: { contexts: [], checks: [] },
          },
        }));
      }
      return base(args);
    };

    const report = await diagnoseIssue("owner/repo", 42, makeConfig(), {
      githubUser: "bot",
      ghCommandFn: gh,
    });

    assertEquals(
      findCheck(report.checks, "not-time-deferred").passed,
      passed,
    );
  }
});
