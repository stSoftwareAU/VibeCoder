/**
 * Tests for `collectLabelCandidates` (Issue #2967).
 *
 * The configured-label collector serves the highest-priority tier
 * (`top-priority`). These tests pin the authorisation parity it must now
 * hold with the work-on and low-priority collectors: a priority label
 * added by an unauthorised actor is rejected, and content modified after
 * approval by an untrusted author is blocked (TOCTOU). The happy path
 * confirms an authorised label still yields a candidate.
 *
 * Issue #2494 adds the dependency-blocker recording cases: a blocked
 * candidate names every blocker it was held by, and an unreadable body still
 * blocks on the blockers already found.
 */

import { assertEquals } from "@std/assert";
import { collectLabelCandidates } from "../lib/collect_label_candidates.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { resolveContentApprovalStateDir } from "../lib/content_approval_state_dir.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createDiagnostics } from "../lib/issue_finder_logger.ts";
import {
  createIssueFetcher,
  type FindIssuesOptions,
} from "../lib/issue_finder_common.ts";
import type { FilterableIssue } from "../lib/issue_filter.ts";
import type { ClosedPR, OpenPR } from "../lib/issue_query.ts";
import type { IssueFetcher } from "../lib/issue_dependencies.ts";
import { buildWorkerRecordBlock } from "../lib/worker_record_block.ts";
import type { WorkerConfig } from "../types.ts";

interface MockGhData {
  /** Issues returned by `gh issue list`. */
  issues?: Record<string, unknown>[];
  /** Timeline events returned by `gh api .../timeline`. */
  timeline?: Record<string, unknown>[];
  /** Body returned by `gh issue view --json title,body`. */
  issueView?: { title?: string; body?: string };
}

/**
 * The running test's own directory, removed when it ends. The work directory
 * sits below it, so the content-approval state kept beside that directory
 * lands inside too (Issue #5981).
 */
let root = "";
Deno.test.beforeEach(() => {
  root = Deno.makeTempDirSync({ prefix: "label-candidate-" });
});
Deno.test.afterEach(async () => {
  await Deno.remove(root, { recursive: true });
});

function createTestCache(): IssueCache {
  return new IssueCache(Deno.makeTempDirSync({ dir: root }), 600);
}

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const base = buildDefaultWorkerConfig();
  return {
    ...base,
    // Issue #2663: cap 1 reproduces the one-fleet-PR stream these tests pin.
    fleetPrSlots: 1,
    repos: ["owner/repo"],
    // The configured-label tier is hardwired to [top-priority].
    issueLabels: ["top-priority"],
    allowedAuthors: ["alice"],
    workOnLabel: "work-on",
    lowPriorityLabel: "low-priority",
    failedLabel: "failed",
    failedOnceLabel: "failed-once",
    refineIssueLabel: "refine-issue",
    planningLabel: "planning",
    questionLabel: "question",
    needsRevisionLabel: "needs-revision",
    needsHumanLabel: "needs-human",
    shuffleRepos: false,
    workDir: `${Deno.makeTempDirSync({ dir: root })}/work`,
    ...overrides,
  };
}

function createMockGh(data: MockGhData): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (command.includes("issue list")) {
      return Promise.resolve(JSON.stringify(data.issues ?? []));
    }
    if (command.includes("issue view") && command.includes("title,body")) {
      const view = data.issueView ?? { title: "", body: "" };
      return Promise.resolve(JSON.stringify(view));
    }
    if (command.includes("timeline")) {
      return Promise.resolve(JSON.stringify(data.timeline ?? []));
    }
    return Promise.resolve("[]");
  };
}

function buildOptions(
  ghCommandFn: (args: string[]) => Promise<string>,
  cache: IssueCache,
): FindIssuesOptions {
  return {
    githubUser: "bot",
    ghCommandFn,
    cache,
  };
}

// ---------------------------------------------------------------------------
// Happy path — authorised label produces a candidate
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - top-priority label added by an allowed author produces one candidate",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 42,
          title: "Urgent fix",
          url: "https://github.com/owner/repo/issues/42",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-01T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-01T00:00:00Z",
        },
      ],
      issueView: { title: "Urgent fix", body: "Fix the thing" },
    });

    const cache = createTestCache();
    const fetcher = createIssueFetcher(mockGh);
    const repoPRs: OpenPR[] = [];
    const repoClosedPRs: ClosedPR[] = [];
    const repoAllIssues: FilterableIssue[] = [];

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, cache),
      repoPRs,
      repoAllIssues,
      fetcher,
      repoClosedPRs,
    );

    assertEquals(result.candidates.length, 1);
    const c = result.candidates[0]!;
    assertEquals(c.number, 42);
    assertEquals(c.source, "configured-label");
  },
);

// ---------------------------------------------------------------------------
// Regression — unauthorised label author is rejected (Issue #2967)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - excludes issue when top-priority label was added by an unauthorised author",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 50,
          title: "Priority hijack",
          url: "https://github.com/owner/repo/issues/50",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-02T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      // Label added by a user not in allowedAuthors (an untrusted triager).
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "mallory" },
          created_at: "2024-03-02T00:00:00Z",
        },
      ],
      issueView: { title: "Priority hijack", body: "" },
    });

    const cache = createTestCache();
    const fetcher = createIssueFetcher(mockGh);

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, cache),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 0);
    // The rejection is surfaced for the selection-reasoning diagnostic.
    assertEquals(
      result.blockedDetails.some(
        (b) => b.issueNumber === 50 && b.reason === "label-author-not-allowed",
      ),
      true,
    );
  },
);

// ---------------------------------------------------------------------------
// Regression — a label-author trust read that throws is skipped fail-closed
// (Issue #3974)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - a throwing timeline trust read skips the issue fail-closed (does not reject)",
  async () => {
    const config = makeConfig();
    const throwingGh = (args: string[]): Promise<string> => {
      const command = args.join(" ");
      // The collector wraps this mock with buildBatchedGh, which first issues
      // a GraphQL batch call whose query string contains `timelineItems` (so
      // it ALSO matches `command.includes("timeline")`). Return `"[]"` so
      // JSON.parse yields an Array, fetchTimelineBatch reports {ok:false}, and
      // buildBatchedGh falls through to calling this mock directly for the
      // REST timeline read below.
      if (command.includes("graphql")) {
        return Promise.resolve("[]");
      }
      if (command.includes("issue list")) {
        return Promise.resolve(
          JSON.stringify([
            {
              number: 50,
              title: "Trust read throws",
              url: "https://github.com/owner/repo/issues/50",
              assignees: [],
              labels: [{ name: "top-priority" }],
              createdAt: "2024-03-02T00:00:00Z",
              author: { login: "mallory" },
              milestone: null,
            },
          ]),
        );
      }
      if (command.includes("issue view") && command.includes("title,body")) {
        return Promise.resolve(
          JSON.stringify({ title: "Trust read throws", body: "" }),
        );
      }
      if (command.includes("timeline")) {
        return Promise.reject(new Error("simulated timeline read failure"));
      }
      return Promise.resolve("[]");
    };

    const cache = createTestCache();
    const fetcher = createIssueFetcher(throwingGh);
    const repoPRs: OpenPR[] = [];
    const repoClosedPRs: ClosedPR[] = [];
    const repoAllIssues: FilterableIssue[] = [];

    // The `await` completing IS the not-reject assertion: the collector must
    // resolve normally and skip the issue fail-closed.
    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(throwingGh, cache),
      repoPRs,
      repoAllIssues,
      fetcher,
      repoClosedPRs,
    );

    assertEquals(result.candidates.length, 0);
    assertEquals(
      result.blockedDetails.some(
        (b) => b.issueNumber === 50 && b.reason === "label-author-not-allowed",
      ),
      true,
    );
  },
);

// ---------------------------------------------------------------------------
// Regression — TOCTOU content tamper is blocked (Issue #2967 / #1341)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - blocks issue whose content was modified after approval by an untrusted author",
  async () => {
    const config = makeConfig();
    const ghFn = (args: string[]): Promise<string> => {
      const command = args.join(" ");
      if (command.includes("issue list")) {
        return Promise.resolve(
          JSON.stringify([
            {
              number: 100,
              title: "Tampered",
              url: "https://github.com/owner/repo/issues/100",
              assignees: [],
              labels: [{ name: "top-priority" }],
              createdAt: "2024-03-07T00:00:00Z",
              // Issue author is *not* in allowedAuthors — modifications by
              // them after label approval count as untrusted.
              author: { login: "mallory" },
              milestone: null,
            },
          ]),
        );
      }
      if (command.includes("timeline")) {
        return Promise.resolve(
          JSON.stringify([
            {
              event: "labeled",
              label: { name: "top-priority" },
              actor: { login: "alice" },
              created_at: "2024-03-07T00:00:00Z",
            },
          ]),
        );
      }
      if (command.includes("issue view") && command.includes("title,body")) {
        return Promise.resolve(
          JSON.stringify({ title: "Tampered TITLE", body: "Tampered body" }),
        );
      }
      return Promise.resolve("[]");
    };

    const cache = createTestCache();
    const fetcher = createIssueFetcher(ghFn);

    // Pre-seed the content approval state so the verifier reports
    // "changed" rather than "no_snapshot".
    const stateDir = resolveContentApprovalStateDir(config.workDir);
    await Deno.mkdir(stateDir, { recursive: true });
    const stateFile = `${stateDir}/.content_approval_state.json`;
    const seeded = {
      snapshots: {
        "owner/repo|100": {
          repo: "owner/repo",
          issueNumber: 100,
          // Hash that will not match the tampered title/body above.
          contentHash:
            "0000000000000000000000000000000000000000000000000000000000000000",
          capturedAt: Math.floor(Date.now() / 1000) - 3600,
          contentRevisionAt: Math.floor(Date.now() / 1000) - 3600,
          issueAuthor: "mallory",
        },
      },
    };
    await Deno.writeTextFile(stateFile, JSON.stringify(seeded));

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(ghFn, cache),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 0);
    assertEquals(
      result.blockedDetails.some(
        (b) =>
          b.issueNumber === 100 &&
          b.reason === "content-modified-after-approval",
      ),
      true,
    );
  },
);

// ---------------------------------------------------------------------------
// Fleet-worker exclusion for operational labels (Issues #3225 / #3426).
//
// The fleet worker set excluded from operational-label trust is
// `github_user ∪ fleet_pr_authors` — deliberately NOT `allowed_authors`,
// because `allowed_authors` also lists the human authors who legitimately apply
// these labels. A sibling worker must therefore be listed in `fleet_pr_authors`
// to be excluded; when it is, an operational label it applied directly is
// stripped, while a human's priority label stays trusted.
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - strips an operational label a sibling worker (in fleet_pr_authors) applied while keeping a human's priority label trusted",
  async () => {
    // siblingbot is a sibling fleet worker: listed in both allowed_authors (for
    // PR-dedup, #3138) and fleet_pr_authors (the canonical sibling-worker list).
    // The #3225 backstop treats siblingbot as untrusted for operational labels,
    // so the needs-revision it applied directly is stripped and the
    // top-priority issue (applied by the human alice) survives.
    const config = makeConfig({
      allowedAuthors: ["alice", "siblingbot"],
      fleetPrAuthors: ["siblingbot"],
    });
    const mockGh = createMockGh({
      issues: [
        {
          number: 60,
          title: "Priority work",
          url: "https://github.com/owner/repo/issues/60",
          assignees: [],
          labels: [{ name: "top-priority" }, { name: "needs-revision" }],
          createdAt: "2024-03-03T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" }, // human — legitimately trusted
          created_at: "2024-03-03T00:00:00Z",
        },
        {
          event: "labeled",
          label: { name: "needs-revision" },
          actor: { login: "siblingbot" }, // sibling worker — must be excluded
          created_at: "2024-03-03T01:00:00Z",
        },
      ],
      issueView: { title: "Priority work", body: "Do the thing" },
    });

    const cache = createTestCache();
    const fetcher = createIssueFetcher(mockGh);

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, cache),
      [],
      [],
      fetcher,
      [],
    );

    // needs-revision (sibling worker) is stripped as untrusted, so the issue is
    // not blocked; top-priority (human alice) stays trusted → one candidate.
    assertEquals(result.candidates.length, 1);
    assertEquals(result.candidates[0]!.number, 60);
  },
);

Deno.test(
  "collect_label_candidates - a human author in allowed_authors keeps operational-label trust (their planning label blocks the issue)",
  async () => {
    // Guard against the tempting-but-wrong "include allowed_authors in the
    // exclusion set" change (Issue #3426): allowed_authors contains humans, and
    // excluding them would strip a human's planning label. Here alice is a human
    // with no fleet_pr_authors entry, so her planning label is honoured and the
    // issue is correctly blocked (filtered out) rather than surfaced.
    const config = makeConfig({
      allowedAuthors: ["alice"],
      fleetPrAuthors: [],
    });
    const mockGh = createMockGh({
      issues: [
        {
          number: 61,
          title: "Planning routed",
          url: "https://github.com/owner/repo/issues/61",
          assignees: [],
          labels: [{ name: "top-priority" }, { name: "planning" }],
          createdAt: "2024-03-04T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-04T00:00:00Z",
        },
        {
          event: "labeled",
          label: { name: "planning" },
          actor: { login: "alice" }, // human — must stay trusted
          created_at: "2024-03-04T01:00:00Z",
        },
      ],
      issueView: { title: "Planning routed", body: "" },
    });

    const cache = createTestCache();
    const fetcher = createIssueFetcher(mockGh);

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, cache),
      [],
      [],
      fetcher,
      [],
    );

    // planning stays (trusted human), so filterAndSort blocks the issue.
    assertEquals(result.candidates.length, 0);
  },
);

// ---------------------------------------------------------------------------
// Edge case — empty issue list
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - empty issue list returns no candidates",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({ issues: [] });

    const cache = createTestCache();
    const fetcher = createIssueFetcher(mockGh);

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, cache),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates, []);
  },
);

// ---------------------------------------------------------------------------
// Untrusted operational labels are stripped here too
// (custom_label_prompts: Issue #847, part of #843; grill-me: Issue #1521)
// ---------------------------------------------------------------------------

/**
 * Assert that an operational label an untrusted actor added is stripped from
 * the discovered issue and audited, while the issue still qualifies on its
 * trusted `top-priority` label.
 *
 * `collectLabelCandidates` does not return the (mutated) label list, so the
 * observable evidence of the strip is the `untrusted-operational-label`
 * diagnostic naming the label and its adder.
 */
async function assertUntrustedLabelStripped(
  config: WorkerConfig,
  issueNumber: number,
  label: string,
): Promise<void> {
  const title = `${label} smuggled in`;
  const mockGh = createMockGh({
    issues: [
      {
        number: issueNumber,
        title,
        url: `https://github.com/owner/repo/issues/${issueNumber}`,
        assignees: [],
        labels: [{ name: "top-priority" }, { name: label }],
        createdAt: "2024-03-03T00:00:00Z",
        author: { login: "alice" },
        milestone: null,
      },
    ],
    timeline: [
      {
        event: "labeled",
        label: { name: "top-priority" },
        actor: { login: "alice" },
        created_at: "2024-03-03T00:00:00Z",
      },
      // The operational label came from a non-allowlisted triage collaborator.
      {
        event: "labeled",
        label: { name: label },
        actor: { login: "mallory" },
        created_at: "2024-03-03T01:00:00Z",
      },
    ],
    issueView: { title, body: "" },
  });

  const lines: string[] = [];
  const cache = createTestCache();
  const result = await collectLabelCandidates(
    "owner/repo",
    config,
    {
      ...buildOptions(mockGh, cache),
      diagnostics: createDiagnostics({
        enabled: true,
        write: (line) => lines.push(line),
      }),
    },
    [],
    [],
    createIssueFetcher(mockGh),
    [],
  );

  // The issue still qualifies on its trusted `top-priority` label …
  assertEquals(result.candidates.length, 1);
  // … but the untrusted operational label was stripped and audited.
  assertEquals(
    lines.some(
      (l) =>
        l.includes(`issue=#${issueNumber}`) &&
        l.includes("untrusted-operational-label") &&
        l.includes(`${label}(mallory)`),
    ),
    true,
    `expected an untrusted-operational-label diagnostic, got: ${
      lines.join("\n")
    }`,
  );
}

// ---------------------------------------------------------------------------
// Dependency blockers are recorded on the blocked entry (Issue #2494)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - a dependency-blocked candidate records every blocker, cross-repo included",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 70,
          title: "Blocked by dependencies",
          url: "https://github.com/owner/repo/issues/70",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-10T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-10T00:00:00Z",
        },
      ],
      issueView: { title: "Blocked by dependencies", body: "" },
    });

    // An open sub-issue (child blocker) plus a cross-repo forward dependency.
    const fetcher: IssueFetcher = {
      getSubIssues: (_repo: string, issueNumber: number) =>
        Promise.resolve(
          issueNumber === 70 ? [{ repo: "owner/repo", number: 7 }] : [],
        ),
      getIssueBody: (_repo: string, issueNumber: number) =>
        Promise.resolve(
          issueNumber === 70 ? "Depends on other/repo#9" : "",
        ),
      getIssueState: (_repo: string, issueNumber: number) =>
        Promise.resolve({
          number: issueNumber,
          state: "OPEN" as const,
          title: `#${issueNumber}`,
        }),
    };

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 0);
    const entry = result.blockedDetails.find((b) => b.issueNumber === 70);
    assertEquals(entry?.reason, "dependency-blocked");
    // Every blocker `isDependencyBlocked` found, with the cross-repo
    // dependency keeping its own repo.
    assertEquals(entry?.blockers, [
      { repo: "owner/repo", number: 7, kind: "child" },
      { repo: "other/repo", number: 9, kind: "depends-on" },
    ]);
  },
);

Deno.test(
  "collect_label_candidates - an unreadable issue body still blocks on the blockers already found",
  async () => {
    // Collecting the blockers suppresses the early return inside
    // `isDependencyBlocked`, so a failing body read now reaches its outer
    // catch. The verdict must stay "blocked" — releasing a candidate whose
    // open child is already known would be a fail-open regression.
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 71,
          title: "Blocked with an unreadable body",
          url: "https://github.com/owner/repo/issues/71",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-11T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-11T00:00:00Z",
        },
      ],
      issueView: { title: "Blocked with an unreadable body", body: "" },
    });

    const fetcher: IssueFetcher = {
      getSubIssues: (_repo: string, issueNumber: number) =>
        Promise.resolve(
          issueNumber === 71 ? [{ repo: "owner/repo", number: 7 }] : [],
        ),
      getIssueBody: (_repo: string, issueNumber: number) =>
        issueNumber === 71
          ? Promise.reject(new Error("gh issue view failed"))
          : Promise.resolve(""),
      getIssueState: (_repo: string, issueNumber: number) =>
        Promise.resolve({
          number: issueNumber,
          state: "OPEN" as const,
          title: `#${issueNumber}`,
        }),
    };

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 0);
    const entry = result.blockedDetails.find((b) => b.issueNumber === 71);
    assertEquals(entry?.reason, "dependency-blocked");
    assertEquals(entry?.blockers, [
      { repo: "owner/repo", number: 7, kind: "child" },
    ]);
  },
);

// ---------------------------------------------------------------------------
// A time-deferred issue is skipped until its `Deferred until` clock passes
// (Issue #2873)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - a future `Deferred until` line skips the issue as time-deferred",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 80,
          title: "Waiting on data that does not exist yet",
          url: "https://github.com/owner/repo/issues/80",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-12T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-12T00:00:00Z",
        },
      ],
      issueView: { title: "Waiting on data that does not exist yet", body: "" },
    });

    const deferredBody = buildWorkerRecordBlock([
      "Deferred until 2999-01-01T00:00:00Z",
    ]);
    const fetcher: IssueFetcher = {
      getSubIssues: () => Promise.resolve([]),
      getIssueBody: (_repo: string, issueNumber: number) =>
        Promise.resolve(issueNumber === 80 ? deferredBody : ""),
      getIssueState: (_repo: string, issueNumber: number) =>
        Promise.resolve({
          number: issueNumber,
          state: "OPEN" as const,
          title: `#${issueNumber}`,
        }),
    };

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 0);
    const entry = result.blockedDetails.find((b) => b.issueNumber === 80);
    assertEquals(entry?.reason, "time-deferred");
  },
);

Deno.test(
  "collect_label_candidates - a past `Deferred until` line is a candidate again",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 81,
          title: "The deferral has expired",
          url: "https://github.com/owner/repo/issues/81",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-13T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-13T00:00:00Z",
        },
      ],
      issueView: { title: "The deferral has expired", body: "" },
    });

    const expiredBody = buildWorkerRecordBlock([
      "Deferred until 2000-01-01T00:00:00Z",
    ]);
    const fetcher: IssueFetcher = {
      getSubIssues: () => Promise.resolve([]),
      getIssueBody: (_repo: string, issueNumber: number) =>
        Promise.resolve(issueNumber === 81 ? expiredBody : ""),
      getIssueState: (_repo: string, issueNumber: number) =>
        Promise.resolve({
          number: issueNumber,
          state: "OPEN" as const,
          title: `#${issueNumber}`,
        }),
    };

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 1);
    assertEquals(result.candidates[0]?.number, 81);
  },
);

Deno.test(
  "collect_label_candidates - a `Deferred until` line outside the worker record block does not skip",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 82,
          title: "A human typed a look-alike line",
          url: "https://github.com/owner/repo/issues/82",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-14T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-14T00:00:00Z",
        },
      ],
      issueView: { title: "A human typed a look-alike line", body: "" },
    });

    // No worker-record delimiters — an author-typed line that merely looks
    // like the machine-owned bookkeeping line must never be read as one.
    const lookAlikeBody = "Deferred until 2999-01-01T00:00:00Z";
    const fetcher: IssueFetcher = {
      getSubIssues: () => Promise.resolve([]),
      getIssueBody: (_repo: string, issueNumber: number) =>
        Promise.resolve(issueNumber === 82 ? lookAlikeBody : ""),
      getIssueState: (_repo: string, issueNumber: number) =>
        Promise.resolve({
          number: issueNumber,
          state: "OPEN" as const,
          title: `#${issueNumber}`,
        }),
    };

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      [],
      fetcher,
      [],
    );

    assertEquals(result.candidates.length, 1);
    assertEquals(result.candidates[0]?.number, 82);
  },
);

// ---------------------------------------------------------------------------
// The blocking PR is recorded on the blocked entry (Issue #2534)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - a pr-blocked candidate records the blocking PR number",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 72,
          title: "Held by an open fleet PR",
          url: "https://github.com/owner/repo/issues/72",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-12T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-12T00:00:00Z",
        },
      ],
      issueView: { title: "Held by an open fleet PR", body: "" },
    });

    // A fleet-authored PR on the default branch blocks a non-milestone issue.
    const repoPRs: OpenPR[] = [{
      number: 913,
      title: "Fleet work in flight",
      baseRefName: "main",
      headRefName: "issue-71-something",
      author: "bot",
    }];

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      repoPRs,
      [],
      createIssueFetcher(mockGh),
      [],
    );

    assertEquals(result.candidates.length, 0);
    const entry = result.blockedDetails.find((b) => b.issueNumber === 72);
    assertEquals(entry?.reason, "pr-blocked");
    assertEquals(entry?.blockingPr, 913);
  },
);

Deno.test(
  "collect_label_candidates - strips a custom_label_prompts label added by an untrusted actor (Issue #847)",
  async () => {
    const config = makeConfig({
      customLabelPrompts: [
        {
          label: "deploy-review",
          promptPath: "/srv/prompts/deploy-review.md",
          targetPhase: "issue",
        },
      ],
    });
    await assertUntrustedLabelStripped(config, 60, "deploy-review");
  },
);

Deno.test(
  "collect_label_candidates - strips a grill-me label added by an untrusted actor (Issue #1521)",
  async () => {
    // `grill-me` dispatches the grilling phase, so an untrusted add must be
    // stripped and audited here, not carried forward on the issue record.
    await assertUntrustedLabelStripped(makeConfig(), 61, "grill-me");
  },
);

// ---------------------------------------------------------------------------
// Issue #2532 — a busy work stream no longer refuses a top-priority candidate
// ---------------------------------------------------------------------------
// `top-priority` is work a human has asked for now, and Issue #2530 already
// lets such a claim share a busy stream in its own fresh conversation. The
// selection half is here: the collector must stop refusing the candidate for
// `milestone-occupied`, or the ladder never reaches the claim.

Deno.test(
  "collect_label_candidates - a top-priority issue shares the occupied blank stream (Issue #2532)",
  async () => {
    // The field case: fleet-assigned low-priority #829 holds the
    // default-branch stream while unassigned top-priority #849 waits. The
    // blank stream has no claim-time lock, so this refusal was the only
    // thing inverting the ladder.
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 849,
          title: "Top-priority fix on the default branch",
          url: "https://github.com/owner/repo/issues/849",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-01T00:00:00Z",
          author: { login: "alice" },
          milestone: null,
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-01T00:00:00Z",
        },
      ],
      issueView: { title: "Top-priority fix on the default branch", body: "" },
    });

    const repoAllIssues: FilterableIssue[] = [
      {
        number: 829,
        title: "Low-priority chore in flight",
        url: "https://github.com/owner/repo/issues/829",
        author: "alice",
        assignees: ["bot"],
        labels: ["low-priority"],
        createdAt: "2024-02-01T00:00:00Z",
        milestone: "",
      },
    ];

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      repoAllIssues,
      createIssueFetcher(mockGh),
      [],
    );

    assertEquals(result.candidates.map((c) => c.number), [849]);
    assertEquals(
      result.blockedDetails.filter((b) => b.reason === "milestone-occupied"),
      [],
    );
    assertEquals(result.blocked, []);
  },
);

Deno.test(
  "collect_label_candidates - a top-priority issue shares an occupied milestone stream (Issue #2532)",
  async () => {
    const config = makeConfig();
    const mockGh = createMockGh({
      issues: [
        {
          number: 824,
          title: "Top-priority fix in the milestone",
          url: "https://github.com/owner/repo/issues/824",
          assignees: [],
          labels: [{ name: "top-priority" }],
          createdAt: "2024-03-01T00:00:00Z",
          author: { login: "alice" },
          milestone: { title: "Priority streams" },
        },
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-01T00:00:00Z",
        },
      ],
      issueView: { title: "Top-priority fix in the milestone", body: "" },
    });

    const repoAllIssues: FilterableIssue[] = [
      {
        number: 837,
        title: "In flight in the same milestone",
        url: "https://github.com/owner/repo/issues/837",
        author: "alice",
        assignees: ["bot"],
        labels: ["work-on"],
        createdAt: "2024-02-01T00:00:00Z",
        milestone: "Priority streams",
      },
    ];

    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      buildOptions(mockGh, createTestCache()),
      [],
      repoAllIssues,
      createIssueFetcher(mockGh),
      [],
    );

    assertEquals(result.candidates.map((c) => c.number), [824]);
    assertEquals(
      result.blockedDetails.filter((b) => b.reason === "milestone-occupied"),
      [],
    );
  },
);

// ---------------------------------------------------------------------------
// Backtesting routing (Issue #5946)
// ---------------------------------------------------------------------------

Deno.test(
  "collect_label_candidates - an issue carrying backtesting with top-priority is left to the backtesting fleet (Issue #5946)",
  async () => {
    const config = makeConfig();
    const entry = (number: number, labels: string[]) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/owner/repo/issues/${number}`,
      assignees: [],
      labels: labels.map((name) => ({ name })),
      createdAt: "2024-03-01T00:00:00Z",
      author: { login: "alice" },
      milestone: null,
    });
    const mockGh = createMockGh({
      issues: [
        entry(60, ["top-priority", "backtesting"]),
        entry(61, ["top-priority"]),
      ],
      timeline: [
        {
          event: "labeled",
          label: { name: "top-priority" },
          actor: { login: "alice" },
          created_at: "2024-03-01T00:00:00Z",
        },
      ],
      issueView: { title: "Issue", body: "Fix the thing" },
    });

    const lines: string[] = [];
    const result = await collectLabelCandidates(
      "owner/repo",
      config,
      {
        ...buildOptions(mockGh, createTestCache()),
        diagnostics: createDiagnostics({
          enabled: true,
          write: (line) => lines.push(line),
        }),
      },
      [],
      [],
      createIssueFetcher(mockGh),
      [],
    );

    assertEquals(result.candidates.map((c) => c.number), [61]);
    assertEquals(
      lines.some((l) =>
        l.includes("issue=#60") && l.includes("backtesting-routed")
      ),
      true,
      `expected a backtesting-routed skip for #60, got: ${lines.join("\n")}`,
    );
  },
);
