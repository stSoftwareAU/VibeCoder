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
      external: [entry("external: operator run")],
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

const ISSUE = "org/repo#42";
const ORIGINAL = "Original body";
const DECOYS = {
  "org/repo#43": "Decoy in the same repository",
  "org/other#42": "Decoy with the same number in another repository",
} as const;

/**
 * A stateful fake of the GitHub issue API. It keeps each issue's body and open
 * state under `owner/repo#number`, applies `issue edit --body` and `issue close`
 * to the addressed repository and issue only, and rejects a write to an issue
 * it does not hold, so an edit sent to the wrong target leaves the intended
 * issue ungated and shows up as a changed decoy. Commands that are not `issue`
 * go to `other`.
 */
class FakeGithubIssues {
  readonly issues = new Map<string, { body: string; state: string }>();
  rejectEdits = false;
  omitBodyOnView = false;

  constructor(
    body = ORIGINAL,
    private readonly other: (args: string[]) => Promise<string> = () =>
      Promise.resolve(""),
  ) {
    this.issues.set(ISSUE, { body, state: "OPEN" });
    for (const [key, decoyBody] of Object.entries(DECOYS)) {
      this.issues.set(key, { body: decoyBody, state: "OPEN" });
    }
  }

  readonly gh = (args: string[]): Promise<string> => {
    if (args[0] !== "issue") return this.other(args);
    const flag = (name: string) => {
      const at = args.indexOf(name);
      return at < 0 ? undefined : args[at + 1];
    };
    const repo = flag("--repo");
    const key = `${repo}#${args[2]}`;
    const issue = this.issues.get(key);
    if (repo === undefined || issue === undefined) {
      return Promise.reject(new Error(`HTTP 404: no issue ${key}`));
    }
    if (args[1] === "view") {
      if (flag("--json") === "body") {
        return Promise.resolve(
          JSON.stringify(this.omitBodyOnView ? {} : { body: issue.body }),
        );
      }
      return Promise.resolve(JSON.stringify({
        state: issue.state,
        labels: [],
        createdAt: "2026-10-01T00:00:00Z",
        milestone: null,
      }));
    }
    if (args[1] === "edit" && flag("--body") !== undefined) {
      if (this.rejectEdits) {
        return Promise.reject(new Error("HTTP 502 edit refused"));
      }
      issue.body = flag("--body")!;
      return Promise.resolve("");
    }
    if (args[1] === "close") {
      issue.state = "CLOSED";
      return Promise.resolve("");
    }
    return Promise.resolve("");
  };

  /** The addressed issue's current body and open state. */
  get(key = ISSUE) {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`no fake issue ${key}`);
    return { ...issue };
  }

  /** Every decoy still holds the body it started with and is open. */
  assertDecoysUntouched() {
    for (const [key, body] of Object.entries(DECOYS)) {
      assertEquals(this.get(key), { body, state: "OPEN" }, key);
    }
  }
}

Deno.test("recordBlockedCriteriaDependencies - a mixed blocked and doable set leaves the issue body unchanged (Issue #5892)", async () => {
  const store = new FakeGithubIssues();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77 — plan"), entry("tests still to write")],
    store.gh,
    100,
  );
  assertEquals(result.recorded, []);
  assertEquals(result.heldForDoable, 1);
  assertEquals(result.error, undefined);
  assertEquals(store.get(), { body: ORIGINAL, state: "OPEN" });
  store.assertDecoysUntouched();
});

Deno.test("recordBlockedCriteriaDependencies - a blocked criterion beside an external one gates only the addressed issue (Issue #5892)", async () => {
  const store = new FakeGithubIssues();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77 — plan"), entry("external: operator must run X")],
    store.gh,
    100,
  );
  assertEquals(result.recorded, ["#77"]);
  assertEquals(result.heldForDoable, 0);
  assertEquals(result.error, undefined);
  const after = store.get();
  assertEquals(after.state, "OPEN");
  assert(after.body.startsWith(ORIGINAL), "the original body is kept");
  assert(
    extractDependencyReferencesDetailed(after.body).some((r) =>
      r.number === 77 && r.repo === undefined
    ),
    "the stored body declares Depends on #77",
  );
  // Issue #6094: `operator must run X` is an executable external step, so the
  // body also carries the hold for the merged PR.
  assertStringIncludes(after.body, "Awaiting external action from #100");
  store.assertDecoysUntouched();
});

Deno.test("recordBlockedCriteriaDependencies - recording twice leaves one dependency line (Issue #5892)", async () => {
  const store = new FakeGithubIssues();
  const entries = [entry("blocked: #77 — plan")];
  await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    entries,
    store.gh,
    100,
  );
  const once = store.get().body;
  const again = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    entries,
    store.gh,
    100,
  );
  assertEquals(again.recorded, []);
  assertEquals(store.get().body, once);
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

function prBodyWith(reason: string, criterion = "the thing"): string {
  return `## Acceptance Criteria\n\n- **missing** — ${criterion} — reason: ${reason}\n`;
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
  const store = new FakeGithubIssues(issueBody, (args) => {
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
    return Promise.resolve("");
  });
  store.rejectEdits = editFails;
  const result = await ensureIssueClosedIfPrMerged(
    "org/repo",
    42,
    100,
    "testbot",
    { ghCommandFn: store.gh, logger: options.logger ?? makeLogger() },
  );
  return { result, store };
}

function assertGatedOnly77(store: FakeGithubIssues) {
  const after = store.get();
  assertEquals(after.state, "OPEN");
  assert(after.body.startsWith(ORIGINAL), "the original body is kept");
  assert(
    extractDependencyReferencesDetailed(after.body).some((r) =>
      r.number === 77 && r.repo === undefined
    ),
    "the stored body declares Depends on #77",
  );
  store.assertDecoysUntouched();
}

function assertUntouched(store: FakeGithubIssues, body = ORIGINAL) {
  assertEquals(store.get(), { body, state: "OPEN" });
  store.assertDecoysUntouched();
}

Deno.test("ensureIssueClosedIfPrMerged - records a blocked criterion as a dependency", async () => {
  const { result, store } = await run(
    prBodyWith("blocked: #77 — plan"),
    ORIGINAL,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertGatedOnly77(store);
  assertStringIncludes(result.value.reason, "Depends on #77");
});

Deno.test("ensureIssueClosedIfPrMerged - a refused edit still leaves the issue open and says why", async () => {
  const { result, store } = await run(
    prBodyWith("blocked: #77 — plan"),
    ORIGINAL,
    true,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertUntouched(store);
  assertStringIncludes(result.value.reason, "HTTP 502 edit refused");
});

Deno.test("ensureIssueClosedIfPrMerged - a non-blocked reason records nothing", async () => {
  const { result, store } = await run(
    prBodyWith("needs more tests"),
    ORIGINAL,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertUntouched(store);
});

Deno.test("ensureIssueClosedIfPrMerged - an already-declared dependency is not re-recorded", async () => {
  const declared = "Original body\n\nDepends on #77";
  const { result, store } = await run(
    prBodyWith("blocked: #77 — plan"),
    declared,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertUntouched(store, declared);
});

Deno.test("recordBlockedCriteriaDependencies - an issue view with no body field leaves the issue unedited", async () => {
  const store = new FakeGithubIssues();
  store.omitBodyOnView = true;
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: #77")],
    store.gh,
    100,
  );
  assertEquals(result.recorded, []);
  assertStringIncludes(result.error ?? "", "no body field");
  assertUntouched(store);
});

Deno.test("recordBlockedCriteriaDependencies - an unreadable reason leaves the issue unedited", async () => {
  const store = new FakeGithubIssues();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry("blocked: GRQ-AutoTrader#8311 — plan")],
    store.gh,
    100,
  );
  assertEquals(result.unreadable, ["blocked: GRQ-AutoTrader#8311 — plan"]);
  assertEquals(result.recorded, []);
  assertUntouched(store);
});

Deno.test("ensureIssueClosedIfPrMerged - an unreadable blocked reason is named and not recorded", async () => {
  const { result, store } = await run(
    prBodyWith("blocked: GRQ-AutoTrader#8311 — plan"),
    ORIGINAL,
  );
  assert(result.ok);
  if (!result.ok) return;
  assertUntouched(store);
  assertStringIncludes(result.value.reason, "no readable issue reference");
});

const MIXED_PR_BODY = "## Acceptance Criteria\n\n" +
  "- **missing** — the plan — reason: blocked: #77 — plan\n" +
  "- **partial** — the tests — reason: tests still to write\n";

Deno.test("ensureIssueClosedIfPrMerged - a mixed blocked and doable set is not recorded and the issue stays queued (Issue #5892)", async () => {
  const { result, store } = await run(MIXED_PR_BODY, ORIGINAL);
  assert(result.ok);
  if (!result.ok) return;
  assertEquals(result.value.closed, false);
  assertUntouched(store);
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
 * A stateful fake `gh` for merged PR #2459, which fixes open issue #42 and
 * whose own body marks a criterion with `reason` (default `blocked: #77 —
 * plan`) in both the `pr list` and `pr view` bodies. `editFails` makes
 * `issue edit` refuse.
 */
function mergedPrGh(
  editFails: boolean,
  reason = "blocked: #77 — plan",
  criterion?: string,
  issueBody = ORIGINAL,
) {
  const store = new FakeGithubIssues(issueBody, (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([{
        number: 2459,
        title: "Work (Issue #42)",
        headRefName: "issue-42-work",
        mergedAt: "2026-10-03T21:00:00Z",
        body: prBodyWith(reason, criterion) + "\nCloses #42\n",
      }]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        state: "MERGED",
        headRefName: "issue-42-work",
        body: prBodyWith(reason, criterion),
      }));
    }
    if (args[0] === "api" && (args[1] ?? "").includes("/comments")) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("");
  });
  store.rejectEdits = editFails;
  return store;
}

/**
 * Sweeps the merged PR once, with the processed store at `watermarkPath`.
 * `reason` is passed through to `mergedPrGh` (default `blocked: #77 — plan`).
 */
async function sweepMergedPr(
  editFails: boolean,
  watermarkPath?: string,
  reason?: string,
  criterion?: string,
  issueBody?: string,
) {
  const store = mergedPrGh(editFails, reason, criterion, issueBody);
  const logs: string[] = [];
  await closeIssuesForMergedPrs(
    ["org/repo"],
    "bot-user",
    store.gh,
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
  return { store, logs };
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
  const { store, logs } = await sweepMergedPr(false);
  assertGatedOnly77(store);
  assertStringIncludes(logs.join("\n"), "recorded Depends on #77");
});

Deno.test("closeIssuesForMergedPrs - a failed dependency edit holds the PR back for retry (Issue #5892)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    const { store, logs } = await sweepMergedPr(true, watermarkPath);
    assertUntouched(store);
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
    const { store } = await sweepMergedPr(false, watermarkPath);
    assertGatedOnly77(store);
    assertEquals(await processedFor(watermarkPath), [2459]);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("closeIssuesForMergedPrs - a post-release check marked external is neither recorded nor closed (Issue #5971)", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const watermarkPath = `${tempDir}/merged_reconcile_watermarks.json`;
    // Issue #6094: the criterion is the post-release check, worded as the
    // #5971 intake's own fixture, and the issue body is mixed, so the intake
    // splits it and the external-action hold leaves it alone.
    const evidence =
      "Owner confirms the margin figure on the live IBKR account after deployment";
    const mixedBody =
      `## Acceptance Criteria\n\n- [ ] the thing\n- [ ] ${evidence}\n`;
    const { store, logs } = await sweepMergedPr(
      false,
      watermarkPath,
      "external: the owner reads the margin figure on the live IBKR account after the release",
      evidence,
      mixedBody,
    );
    assertUntouched(store, mixedBody);
    // No dependency is recorded and no error is raised, so nothing holds PR 2459 back and it is marked processed (closeIssuesForMergedPrs `finished`).
    assertEquals(await processedFor(watermarkPath), [2459]);
    assertStringIncludes(
      logs.join("\n"),
      "PR #2459 marks 1 criteria partial or missing",
    );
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
