/**
 * Tests for recording a merged PR's blocked criteria as dependencies
 * (Issue #5892).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  blockedCriteriaDependencies,
  recordBlockedCriteriaDependencies,
  withBlockedDependencies,
} from "../lib/blocked_criteria_dependencies.ts";
import { extractDependencyReferencesDetailed } from "../lib/issue_dependencies.ts";
import { closeIssuesForMergedPrs } from "../lib/pr_issue_linking.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import type { Logger } from "../types.ts";

const entry = (reason: string) => `the thing — reason: ${reason}`;

Deno.test("blockedCriteriaDependencies - parses blocked reasons in order, de-duplicated", () => {
  assertEquals(
    blockedCriteriaDependencies([
      entry("blocked: stSoftwareAU/GRQ-AutoTrader#8311 — margin restoration"),
      entry("blocked: #77 — plan"),
      entry("external: operator run"),
      entry("not blocked: #9"),
      entry("blocked: #77 — plan again"),
    ]),
    {
      dependencies: [
        { repo: "stSoftwareAU/GRQ-AutoTrader", number: 8311 },
        { number: 77 },
      ],
      unreadable: [],
    },
  );
});

Deno.test("blockedCriteriaDependencies - parses emphasis, backtick and URL forms", () => {
  assertEquals(
    blockedCriteriaDependencies([
      entry("`blocked: org/dep#12` — x"),
      entry("**blocked:** #77"),
      entry("blocked: https://github.com/org/other/issues/9"),
    ]).dependencies,
    [
      { repo: "org/dep", number: 12 },
      { number: 77 },
      { repo: "org/other", number: 9 },
    ],
  );
});

Deno.test("blockedCriteriaDependencies - a blocked reason without a reference is unreadable", () => {
  const result = blockedCriteriaDependencies([
    entry("blocked: GRQ-AutoTrader#8311 — plan"),
    entry("blocked: the plan"),
  ]);
  assertEquals(result.dependencies, []);
  assertEquals(result.unreadable, [
    "blocked: GRQ-AutoTrader#8311 — plan",
    "blocked: the plan",
  ]);
});

Deno.test("blockedCriteriaDependencies - hostile reason returns without a match", () => {
  const result = blockedCriteriaDependencies([
    entry("blocked: " + "a".repeat(50_000) + "#"),
  ]);
  assertEquals(result.dependencies, []);
  assert(result.unreadable.every((r) => r.length <= 200));
});

Deno.test("withBlockedDependencies - records inside the worker block, idempotent, skips self and declared", () => {
  const self = { repo: "org/repo", issueNumber: 42 };
  const first = withBlockedDependencies(
    "Original body",
    [{ number: 77 }],
    self,
  );
  assertEquals(first.added, [{ number: 77 }]);
  assertStringIncludes(first.body, "Depends on #77");
  assertStringIncludes(first.body, "Original body");
  assert(
    extractDependencyReferencesDetailed(first.body).some((r) =>
      r.number === 77 && r.repo === undefined
    ),
  );

  const second = withBlockedDependencies(first.body, [{ number: 77 }], self);
  assertEquals(second.added, []);
  assertEquals(second.body, first.body);

  const selfSkip = withBlockedDependencies(
    "Original body",
    [{ number: 42 }, { repo: "org/repo", number: 42 }],
    self,
  );
  assertEquals(selfSkip.added, []);
  assertEquals(selfSkip.body, "Original body");

  const declared = withBlockedDependencies(
    "Depends on #77\n\nbody",
    [{ number: 77 }],
    self,
  );
  assertEquals(declared.added, []);
  assertEquals(declared.body, "Depends on #77\n\nbody");
});

// ---------------------------------------------------------------------------
// ensureIssueClosedIfPrMerged integration
// ---------------------------------------------------------------------------

const MERGED_ON_DEFAULT = {
  state: "MERGED",
  mergeCommit: { oid: "abc123" },
  baseRefName: "Develop",
  headRefName: "issue-42-work",
};

function makeLogger(): Logger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    security: () => {},
    skipReason: () => {},
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
}

function prBodyWith(reason: string): string {
  return `## Acceptance Criteria\n\n- **missing** — the thing — reason: ${reason}\n`;
}

async function run(
  prBody: string,
  issueBody: string,
  editFails = false,
) {
  resetDecisionWarnings();
  configureDecisionWarnStore(undefined);
  const calls: string[][] = [];
  const mockGh = (args: string[]) => {
    calls.push(args);
    const joined = args.join(" ");
    if (args.includes("pr") && args.includes("view")) {
      return Promise.resolve(
        JSON.stringify({ ...MERGED_ON_DEFAULT, body: prBody }),
      );
    }
    if (joined.includes(".default_branch")) return Promise.resolve("Develop\n");
    if (joined.includes("/compare/")) {
      return Promise.resolve(JSON.stringify({ status: "behind" }));
    }
    if (args.includes("issue") && args.includes("view")) {
      if (joined.includes("--json body")) {
        return Promise.resolve(JSON.stringify({ body: issueBody }));
      }
      return Promise.resolve(JSON.stringify({ state: "OPEN" }));
    }
    if (args.includes("issue") && args.includes("edit") && editFails) {
      return Promise.reject(new Error("HTTP 502 edit refused"));
    }
    return Promise.resolve("");
  };
  const result = await ensureIssueClosedIfPrMerged(
    "org/repo",
    42,
    100,
    "testbot",
    { ghCommandFn: mockGh, logger: makeLogger() },
  );
  const edits = calls.filter((c) => c.includes("issue") && c.includes("edit"));
  const closes = calls.filter((c) =>
    c.includes("issue") && c.includes("close")
  );
  return { result, edits, closes };
}

Deno.test("ensureIssueClosedIfPrMerged - records a blocked criterion as a dependency", async () => {
  const { result, edits, closes } = await run(
    prBodyWith("blocked: #77 — plan"),
    "Original body",
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertEquals(closes.length, 0);
  assertEquals(edits.length, 1);
  const body = edits[0]![edits[0]!.indexOf("--body") + 1]!;
  assertStringIncludes(body, "Depends on #77");
  assertStringIncludes(body, "Original body");
  assertStringIncludes(result.value.reason, "Depends on #77");
});

Deno.test("ensureIssueClosedIfPrMerged - a refused edit still leaves the issue open and says why", async () => {
  const { result, edits } = await run(
    prBodyWith("blocked: #77 — plan"),
    "Original body",
    true,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertEquals(edits.length, 1);
  assertStringIncludes(result.value.reason, "HTTP 502 edit refused");
});

Deno.test("ensureIssueClosedIfPrMerged - a non-blocked reason records nothing", async () => {
  const { result, edits } = await run(
    prBodyWith("needs more tests"),
    "Original body",
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertEquals(edits.length, 0);
});

Deno.test("ensureIssueClosedIfPrMerged - an already-declared dependency is not re-recorded", async () => {
  const { result, edits } = await run(
    prBodyWith("blocked: #77 — plan"),
    "Original body\n\nDepends on #77",
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertEquals(edits.length, 0);
});

Deno.test("recordBlockedCriteriaDependencies - an issue view with no body field is never edited", async () => {
  const calls: string[][] = [];
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77")],
    (args) => {
      calls.push(args);
      return Promise.resolve("{}");
    },
  );
  assertEquals(result.recorded, []);
  assertStringIncludes(result.error ?? "", "no body field");
  assertEquals(calls.filter((c) => c.includes("edit")).length, 0);
});

Deno.test("recordBlockedCriteriaDependencies - an unreadable reason makes no gh call", async () => {
  const calls: string[][] = [];
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: GRQ-AutoTrader#8311 — plan")],
    (args) => {
      calls.push(args);
      return Promise.resolve("{}");
    },
  );
  assertEquals(result.unreadable, ["blocked: GRQ-AutoTrader#8311 — plan"]);
  assertEquals(result.recorded, []);
  assertEquals(calls.length, 0);
});

Deno.test("ensureIssueClosedIfPrMerged - an unreadable blocked reason is named and not recorded", async () => {
  const { result, edits } = await run(
    prBodyWith("blocked: GRQ-AutoTrader#8311 — plan"),
    "Original body",
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(edits.length, 0);
  assertStringIncludes(result.value.reason, "no readable issue reference");
});

Deno.test("closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close", async () => {
  const calls: string[][] = [];
  const logs: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([{
        number: 2459,
        title: "Work (Issue #42)",
        headRefName: "issue-42-work",
        mergedAt: "2026-10-03T21:00:00Z",
        body: prBodyWith("blocked: #77 — plan") + "\nCloses #42\n",
      }]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        state: "MERGED",
        headRefName: "issue-42-work",
        body: prBodyWith("blocked: #77 — plan"),
      }));
    }
    if (args[0] === "issue" && args[1] === "view") {
      if (args.join(" ").includes("--json body")) {
        return Promise.resolve(JSON.stringify({ body: "Original body" }));
      }
      return Promise.resolve(JSON.stringify({
        state: "OPEN",
        labels: [],
        createdAt: "2026-10-01T00:00:00Z",
        milestone: null,
      }));
    }
    if (args[0] === "api" && (args[1] ?? "").includes("/comments")) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("");
  };
  await closeIssuesForMergedPrs(
    ["org/repo"],
    "bot-user",
    gh,
    "planning",
    undefined,
    {
      verifyMergeLandedFn: () =>
        Promise.resolve({
          landed: true,
          via: "milestone-route-open",
          mergeCommit: "abc123",
          baseRefName: "milestone/42-work",
        }),
      logger: makeLogger(),
      logFn: (line) => logs.push(line),
    },
  );
  const edits = calls.filter((c) => c[0] === "issue" && c[1] === "edit");
  assertEquals(edits.length, 1);
  assertStringIncludes(
    edits[0]![edits[0]!.indexOf("--body") + 1]!,
    "Depends on #77",
  );
  assertEquals(
    calls.filter((c) => c[0] === "issue" && c[1] === "close").length,
    0,
  );
  assertStringIncludes(logs.join("\n"), "recorded Depends on #77");
});
