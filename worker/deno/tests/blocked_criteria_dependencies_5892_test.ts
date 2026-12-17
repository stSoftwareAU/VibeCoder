/**
 * Tests for recording a merged PR's blocked criteria as dependencies
 * (Issue #5892).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  blockedCriteriaDependencies,
  withBlockedDependencies,
} from "../lib/blocked_criteria_dependencies.ts";
import { extractDependencyReferencesDetailed } from "../lib/issue_dependencies.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import type { Logger } from "../types.ts";

const PR_BODY = [
  "## Summary",
  "",
  "Partial work.",
  "",
  "## Acceptance Criteria",
  "",
  "- **met** — the parser — evidence: `lib/x.ts`",
  "- **missing** — margin restoration — reason: blocked: stSoftwareAU/GRQ-AutoTrader#8311 — margin restoration",
  "- **partial** — the plan — reason: blocked: #77 — plan",
  "- **missing** — operator run — reason: external: operator run",
  "- **missing** — another — reason: not blocked: #9",
  "- **partial** — the plan again — reason: blocked: #77 — plan",
  "",
].join("\n");

Deno.test("blockedCriteriaDependencies - parses blocked reasons in body order, de-duplicated", () => {
  assertEquals(blockedCriteriaDependencies(PR_BODY), [
    { repo: "stSoftwareAU/GRQ-AutoTrader", number: 8311 },
    { number: 77 },
  ]);
});

Deno.test("blockedCriteriaDependencies - parses a backtick-wrapped reason", () => {
  const body = [
    "## Acceptance Criteria",
    "",
    "- **missing** — thing — reason: `blocked: org/dep#12` — x",
    "",
  ].join("\n");
  assertEquals(blockedCriteriaDependencies(body), [
    { repo: "org/dep", number: 12 },
  ]);
});

Deno.test("blockedCriteriaDependencies - hostile reason returns without a match", () => {
  const body = [
    "## Acceptance Criteria",
    "",
    "- **missing** — thing — reason: blocked: " + "a".repeat(50_000) + "#",
    "",
  ].join("\n");
  assertEquals(blockedCriteriaDependencies(body), []);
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
    "Depends on org/repo#77\n\nbody",
    [{ number: 77 }],
    self,
  );
  assertEquals(declared.added, []);
  assertEquals(declared.body, "Depends on org/repo#77\n\nbody");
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
      return Promise.resolve(
        JSON.stringify({ state: "OPEN", body: issueBody }),
      );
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
