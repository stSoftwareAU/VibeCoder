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
import { buildMissingCriteriaPrNote } from "../lib/missing_criterion_close_guard.ts";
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
      // `not blocked: #9` names no blocked or external reason, so it is doable.
      doable: 1,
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

Deno.test("blockedCriteriaDependencies - an external reason is neither doable nor a dependency (Issue #5892)", () => {
  const result = blockedCriteriaDependencies([
    entry("blocked: #77 — plan"),
    entry("external: operator must run X"),
  ]);
  assertEquals(result.dependencies, [{ number: 77 }]);
  assertEquals(result.doable, 0);
});

Deno.test("blockedCriteriaDependencies - an ordinary reason or no reason field is doable (Issue #5892)", () => {
  const result = blockedCriteriaDependencies([
    entry("blocked: #77 — plan"),
    entry("tests still to write"),
    "the thing with no reason field",
  ]);
  assertEquals(result.dependencies, [{ number: 77 }]);
  assertEquals(result.doable, 2);
});

/** A gh fake that serves `body` for the issue view and records every call. */
function recordingGh(body = "Original body") {
  const calls: string[][] = [];
  const fn = (args: string[]) => {
    calls.push(args);
    return Promise.resolve(
      args.includes("view") ? JSON.stringify({ body }) : "",
    );
  };
  return { calls, fn };
}

Deno.test("recordBlockedCriteriaDependencies - a mixed blocked and doable set records nothing and makes no gh call (Issue #5892)", async () => {
  const gh = recordingGh();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77 — plan"), entry("tests still to write")],
    gh.fn,
  );
  assertEquals(result.recorded, []);
  assertEquals(result.heldForDoable, 1);
  assertEquals(result.error, undefined);
  assertEquals(gh.calls, []);
});

Deno.test("recordBlockedCriteriaDependencies - a blocked criterion beside an external one is recorded (Issue #5892)", async () => {
  const gh = recordingGh();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77 — plan"), entry("external: operator must run X")],
    gh.fn,
  );
  assertEquals(result.recorded, ["#77"]);
  assertEquals(result.heldForDoable, 0);
  assertEquals(result.error, undefined);
  assertEquals(gh.calls.filter((c) => c.includes("edit")).length, 1);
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
  options: { logger?: Logger; keepWarnings?: boolean } = {},
) {
  if (!options.keepWarnings) {
    resetDecisionWarnings();
    configureDecisionWarnStore(undefined);
  }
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
    { ghCommandFn: mockGh, logger: options.logger ?? makeLogger() },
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

const MIXED_PR_BODY = "## Acceptance Criteria\n\n" +
  "- **missing** — the plan — reason: blocked: #77 — plan\n" +
  "- **partial** — the tests — reason: tests still to write\n";

Deno.test("ensureIssueClosedIfPrMerged - a mixed blocked and doable set is not recorded and the issue stays queued (Issue #5892)", async () => {
  const { result, edits } = await run(MIXED_PR_BODY, "Original body");
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertEquals(edits.length, 0);
  assertStringIncludes(result.value.reason, "not recording Depends on");
  assertStringIncludes(
    result.value.reason,
    "1 criterion is not blocked on another issue",
  );
});

Deno.test("ensureIssueClosedIfPrMerged - an unchanged unreadable blocked reason warns once, then logs at DEBUG (Issue #5892)", async () => {
  const warns: string[] = [];
  const debugs: string[] = [];
  const logger: Logger = {
    ...makeLogger(),
    warn: (message) => warns.push(message),
    debug: (message) => debugs.push(message),
  };
  const prBody = prBodyWith("blocked: GRQ-AutoTrader#8311 — plan");
  await run(prBody, "Original body", false, { logger });
  await run(prBody, "Original body", false, { logger, keepWarnings: true });
  const isRecordWarning = (message: string) =>
    message.includes("Could not record all");
  assertEquals(warns.filter(isRecordWarning).length, 1);
  assertEquals(debugs.filter(isRecordWarning).length, 1);
});

/**
 * A fake `gh` for merged PR #2459, which fixes open issue #42 and whose own
 * body marks a criterion blocked on #77. `editFails` makes `issue edit` throw.
 */
function mergedPrGh(editFails: boolean) {
  const calls: string[][] = [];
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
    if (args[0] === "issue" && args[1] === "edit" && editFails) {
      return Promise.reject(new Error("HTTP 502 edit refused"));
    }
    return Promise.resolve("");
  };
  return { gh, calls };
}

/** Sweeps the merged PR once, with the processed store at `watermarkPath`. */
async function sweepMergedPr(editFails: boolean, watermarkPath?: string) {
  const { gh, calls } = mergedPrGh(editFails);
  const logs: string[] = [];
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
      watermarkPath,
    },
  );
  return { calls, logs };
}

/** `org/repo`'s processed PR numbers in the v2 state file (Issue #2831). */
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
  return state.repos["org/repo"]?.processed ?? [];
}

Deno.test("closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close", async () => {
  const { calls, logs } = await sweepMergedPr(false);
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

Deno.test("closeIssuesForMergedPrs - a failed dependency edit holds the PR back for retry (Issue #5892)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const { calls, logs } = await sweepMergedPr(true, watermarkPath);
    assertEquals(
      calls.filter((c) => c[0] === "issue" && c[1] === "edit").length,
      1,
    );
    assertEquals(
      await processedFor(watermarkPath),
      [],
      "a failed dependency record must not mark the PR processed",
    );
    assertStringIncludes(logs.join("\n"), "HTTP 502 edit refused");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("closeIssuesForMergedPrs - a recorded dependency marks the PR processed (Issue #5892)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const { calls } = await sweepMergedPr(false, watermarkPath);
    assertEquals(
      calls.filter((c) => c[0] === "issue" && c[1] === "edit").length,
      1,
    );
    assertEquals(await processedFor(watermarkPath), [2459]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("buildMissingCriteriaPrNote states the all-or-nothing recording rule", () => {
  const note = buildMissingCriteriaPrNote(12, ["blocked one"]).replace(
    /\s+/g,
    " ",
  );
  assertStringIncludes(
    note,
    "When every unmet criterion's reason starts `blocked:` or `external:`",
  );
  assertStringIncludes(
    note,
    "while any unmet criterion is doable, nothing is recorded",
  );
});
