/**
 * Tests for the external-action hold (Issue #6094).
 *
 * A merged `Part of #N` PR whose closure block leaves only `external:`
 * criteria unmet is held in the issue's worker record block, with one comment
 * naming the external step, until a person deletes the hold line.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { recordBlockedCriteriaDependencies } from "../lib/blocked_criteria_dependencies.ts";
import {
  buildExternalActionHoldComment,
  buildExternalActionHoldLine,
  externalActionHoldMarker,
  externalActionHoldPrs,
  isExternalActionHeld,
} from "../lib/external_action_hold.ts";
import { classifyCriterion } from "../lib/mixed_verification_intake.ts";
import { isTimeDeferred } from "../lib/time_deferral.ts";
import {
  buildWorkerRecordBlock,
  stripWorkerRecordBlocks,
} from "../lib/worker_record_block.ts";
import { closeIssuesForMergedPrs } from "../lib/pr_issue_linking.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import type { Logger } from "../types.ts";

const ISSUE = "org/repo#42";
const ORIGINAL = "Original body";
const PR = 100;
const SWEEP_PR = 2459;
const FLEET = { fleetAuthors: ["fleet-bot"] };
const ACTION =
  "the operator installs a container runtime and signs in to the Claude subscription on vibe-coder-24800";
const EXTERNAL_REASON = `external: ${ACTION}`;
const CRITERION = "the thing";
const entry = (reason: string) => `${CRITERION} — reason: ${reason}`;
/** A post-release check the #5971 intake splits off (its own fixture wording). */
const IBKR_EVIDENCE =
  "Owner confirms the margin figure on the live IBKR account after deployment";
/** An external reason that names production and the live account. */
const PRODUCTION_REASON =
  "external: the operator checks the live account in production after the release";
const COMMENTS_URL = "repos/org/repo/issues/42/comments?per_page=100&page=1";

/** A comment as the REST comments page returns it. */
interface FakeComment {
  body: string;
  user: { login: string };
}

/**
 * A stateful fake of the GitHub issue API: a body per `owner/repo#n` (decoys
 * untouched), a comment thread for `org/repo#42`, and the `issue comment`
 * write posted as `fleet-bot`.
 */
class FakeGithub {
  readonly issues = new Map<string, { body: string; state: string }>();
  readonly comments: FakeComment[] = [];
  readonly calls: string[][] = [];
  rejectEdits = false;
  private static readonly DECOYS = {
    "org/repo#43": "Decoy in the same repository",
    "org/other#42": "Decoy with the same number in another repository",
  } as const;

  constructor(
    body = ORIGINAL,
    private readonly other: (args: string[]) => Promise<string> = () =>
      Promise.resolve(""),
  ) {
    this.issues.set(ISSUE, { body, state: "OPEN" });
    for (const [key, decoy] of Object.entries(FakeGithub.DECOYS)) {
      this.issues.set(key, { body: decoy, state: "OPEN" });
    }
  }

  readonly gh = (args: string[]): Promise<string> => {
    this.calls.push(args);
    if (args[0] === "api" && args[1] === COMMENTS_URL) {
      return Promise.resolve(JSON.stringify(this.comments));
    }
    if (args[0] !== "issue") return this.other(args);
    const flag = (name: string) => {
      const at = args.indexOf(name);
      return at < 0 ? undefined : args[at + 1];
    };
    const key = `${flag("--repo")}#${args[2]}`;
    const issue = this.issues.get(key);
    if (issue === undefined) {
      return Promise.reject(new Error(`HTTP 404: no issue ${key}`));
    }
    if (args[1] === "view") {
      if (flag("--json") === "body") {
        return Promise.resolve(JSON.stringify({ body: issue.body }));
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
    if (args[1] === "comment" && flag("--body") !== undefined) {
      if (key !== ISSUE) return Promise.reject(new Error("wrong target"));
      this.comments.push({
        body: flag("--body")!,
        user: { login: "fleet-bot" },
      });
      return Promise.resolve("");
    }
    if (args[1] === "close") {
      issue.state = "CLOSED";
      return Promise.resolve("");
    }
    return Promise.resolve("");
  };

  get(key = ISSUE) {
    const issue = this.issues.get(key);
    if (!issue) throw new Error(`no fake issue ${key}`);
    return { ...issue };
  }

  assertDecoysUntouched() {
    for (const [key, body] of Object.entries(FakeGithub.DECOYS)) {
      assertEquals(this.get(key), { body, state: "OPEN" }, key);
    }
  }

  /** Write calls (`issue edit` / `issue comment`) seen so far. */
  writes(): string[][] {
    return this.calls.filter((c) =>
      c[0] === "issue" && (c[1] === "edit" || c[1] === "comment")
    );
  }
}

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

// ---------------------------------------------------------------------------
// The external reason used throughout is executable, not post-release evidence
// ---------------------------------------------------------------------------

Deno.test("the criteria used in these tests: executable ones the intake keeps, and the #5971 post-release check it splits", () => {
  assertEquals(classifyCriterion(CRITERION), "executable");
  assertEquals(classifyCriterion(IBKR_EVIDENCE), "post_release_evidence");
});

// ---------------------------------------------------------------------------
// Both merged-PR closers
// ---------------------------------------------------------------------------

type Outcome = { store: FakeGithub; reason: string; prNumber: number };

/** A closure block of `missing` entries; an entry is a reason, or a criterion and its fields. */
function prBodyFor(
  reasons: (string | { criterion: string; fields: string })[],
): string {
  return "## Acceptance Criteria\n\n" +
    reasons.map((r) =>
      typeof r === "string"
        ? `- **missing** — ${CRITERION} — reason: ${r}\n`
        : `- **missing** — ${r.criterion} — ${r.fields}\n`
    ).join("");
}

type ClosureInput = Parameters<typeof prBodyFor>[0];

/** `ensureIssueClosedIfPrMerged` on PR #100. */
async function viaLifecycle(reasons: ClosureInput): Promise<Outcome> {
  resetDecisionWarnings();
  configureDecisionWarnStore(undefined);
  const store = new FakeGithub(ORIGINAL, (args) => {
    const joined = args.join(" ");
    if (args.includes("pr") && args.includes("view")) {
      return Promise.resolve(JSON.stringify({
        state: "MERGED",
        mergeCommit: { oid: "abc123" },
        baseRefName: "Develop",
        headRefName: "issue-42-work",
        body: prBodyFor(reasons),
      }));
    }
    if (joined.includes(".default_branch")) return Promise.resolve("Develop\n");
    if (joined.includes("/compare/")) {
      return Promise.resolve(JSON.stringify({ status: "behind" }));
    }
    return Promise.resolve("");
  });
  const result = await ensureIssueClosedIfPrMerged(
    "org/repo",
    42,
    PR,
    "testbot",
    { ghCommandFn: store.gh, logger: makeLogger() },
  );
  assert(result.ok);
  if (!result.ok) throw new Error("expected ok");
  assertEquals(result.value.closed, false);
  return { store, reason: result.value.reason, prNumber: PR };
}

/** `closeIssuesForMergedPrs` on PR #2459. */
async function viaSweep(reasons: ClosureInput): Promise<Outcome> {
  const store = new FakeGithub(ORIGINAL, (args) => {
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify([{
        number: SWEEP_PR,
        title: "Work (Issue #42)",
        headRefName: "issue-42-work",
        mergedAt: "2026-10-03T21:00:00Z",
        body: prBodyFor(reasons) + "\nCloses #42\n",
      }]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve(JSON.stringify({
        state: "MERGED",
        headRefName: "issue-42-work",
        body: prBodyFor(reasons),
      }));
    }
    if (args[0] === "api" && (args[1] ?? "").includes("/comments")) {
      return Promise.resolve("[]");
    }
    return Promise.resolve("");
  });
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
    },
  );
  return { store, reason: logs.join("\n"), prNumber: SWEEP_PR };
}

const CLOSERS: [string, (reasons: ClosureInput) => Promise<Outcome>][] = [
  ["ensureIssueClosedIfPrMerged", viaLifecycle],
  ["closeIssuesForMergedPrs", viaSweep],
];

for (const [name, closer] of CLOSERS) {
  Deno.test(`${name} - all external: holds the issue, one comment, discovery skips it (Issue #6094)`, async () => {
    const { store, reason, prNumber } = await closer([EXTERNAL_REASON]);
    const after = store.get();
    assertEquals(after.state, "OPEN");
    assert(after.body.startsWith(ORIGINAL), "the original body is kept");
    assertEquals(
      externalActionHoldPrs(after.body),
      [prNumber],
      "the hold line sits inside the worker record block",
    );
    assertStringIncludes(
      after.body,
      buildWorkerRecordBlock([`Awaiting external action from #${prNumber}`]),
    );
    assertEquals(store.comments.length, 1);
    const comment = store.comments[0]!.body;
    assertEquals(
      comment.split("\n")[0],
      externalActionHoldMarker(prNumber),
    );
    assertStringIncludes(comment, ACTION);
    assert(isTimeDeferred(after.body, Date.now()), "discovery skips it");
    assertStringIncludes(reason, `Awaiting external action from #${prNumber}`);
    store.assertDecoysUntouched();
  });

  Deno.test(`${name} - external beside a blocked criterion records both lines (Issue #6094)`, async () => {
    const { store, prNumber } = await closer([
      "blocked: #77 — plan",
      EXTERNAL_REASON,
    ]);
    const after = store.get();
    assertEquals(after.state, "OPEN");
    assertStringIncludes(after.body, "Depends on #77");
    assertEquals(externalActionHoldPrs(after.body), [prNumber]);
    assert(isTimeDeferred(after.body, Date.now()));
    assertEquals(store.comments.length, 1);
    assertStringIncludes(store.comments[0]!.body, "or is blocked on another");
    store.assertDecoysUntouched();
  });

  Deno.test(`${name} - external beside a doable criterion changes nothing and stays queued (Issue #6094)`, async () => {
    const { store, reason } = await closer([
      EXTERNAL_REASON,
      "tests still to write",
    ]);
    assertEquals(store.get(), { body: ORIGINAL, state: "OPEN" });
    assertEquals(store.comments, []);
    assertEquals(store.writes(), []);
    assert(!isTimeDeferred(store.get().body, Date.now()));
    assertStringIncludes(reason, "stays queued");
    store.assertDecoysUntouched();
  });

  Deno.test(`${name} - an executable criterion whose external reason and evidence name production is still held (Issue #6094)`, async () => {
    const { store, prNumber } = await closer([
      {
        criterion: CRITERION,
        fields:
          "evidence: checked on the live account in production — reviewer: missing — reason: " +
          PRODUCTION_REASON,
      },
    ]);
    const after = store.get();
    assertEquals(after.state, "OPEN");
    assertEquals(externalActionHoldPrs(after.body), [prNumber]);
    assert(isTimeDeferred(after.body, Date.now()), "discovery skips it");
    assertEquals(store.comments.length, 1);
    assertStringIncludes(
      store.comments[0]!.body,
      "the operator checks the live account in production after the release",
    );
    store.assertDecoysUntouched();
  });

  Deno.test(`${name} - an external post-release criterion the intake splits is not held (Issue #5971)`, async () => {
    const { store } = await closer([
      {
        criterion: IBKR_EVIDENCE,
        fields: "reviewer: missing — reason: " + EXTERNAL_REASON,
      },
    ]);
    assertEquals(store.get(), { body: ORIGINAL, state: "OPEN" });
    assertEquals(store.comments, []);
    assertEquals(store.writes(), []);
    assert(!isTimeDeferred(store.get().body, Date.now()));
    store.assertDecoysUntouched();
  });
}

// ---------------------------------------------------------------------------
// recordBlockedCriteriaDependencies directly
// ---------------------------------------------------------------------------

const markerComment = (login: string): FakeComment => ({
  body: `${externalActionHoldMarker(PR)}\nThe worker is holding this issue.`,
  user: { login },
});

Deno.test("recordBlockedCriteriaDependencies - a person's deleted hold line is not added back (Issue #6094)", async () => {
  const store = new FakeGithub();
  store.comments.push(markerComment("fleet-bot"));
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON)],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.error, undefined);
  assertEquals(result.externalHold?.state, "released");
  assertEquals(result.externalHold?.prNumber, PR);
  assertEquals(result.externalHold?.actions, [ACTION]);
  assertEquals(store.writes(), []);
  assertEquals(store.comments.length, 1);
  assertEquals(store.get().body, ORIGINAL);
  assert(!isTimeDeferred(store.get().body, Date.now()));
});

Deno.test("recordBlockedCriteriaDependencies - a marker comment from a non-fleet login does not release the hold (Issue #6094)", async () => {
  const store = new FakeGithub();
  store.comments.push(markerComment("mallory"));
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON)],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.error, undefined);
  assertEquals(result.externalHold?.state, "recorded");
  assertEquals(externalActionHoldPrs(store.get().body), [PR]);
  assertEquals(store.comments.length, 2, "the worker still posts its own");
});

Deno.test("recordBlockedCriteriaDependencies - running twice leaves one hold line and one comment (Issue #6094)", async () => {
  const store = new FakeGithub();
  const entries = [entry(EXTERNAL_REASON)];
  const first = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    entries,
    store.gh,
    PR,
    FLEET,
  );
  const afterFirst = store.get().body;
  const second = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    entries,
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(first.externalHold?.state, "recorded");
  assertEquals(second.externalHold?.state, "kept");
  assertEquals(store.get().body, afterFirst);
  assertEquals(
    afterFirst.split("Awaiting external action from #100").length - 1,
    1,
  );
  assertEquals(store.comments.length, 1);
});

Deno.test("recordBlockedCriteriaDependencies - a refused edit sets error and posts no comment (Issue #6094)", async () => {
  const store = new FakeGithub();
  store.rejectEdits = true;
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON)],
    store.gh,
    PR,
    FLEET,
  );
  assertStringIncludes(result.error ?? "", "HTTP 502 edit refused");
  assertEquals(result.externalHold, undefined);
  assertEquals(store.comments, []);
  assertEquals(store.get().body, ORIGINAL);
});

Deno.test("recordBlockedCriteriaDependencies - a post-release-only external entry is not held and makes no gh call (Issue #5971)", async () => {
  const store = new FakeGithub();
  const postRelease =
    `${IBKR_EVIDENCE} — reason: external: the owner reads the margin figure on the live IBKR account after the release`;
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [postRelease],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(store.calls, []);
  assertEquals(result.externalHold, undefined);
  assertEquals(result.recorded, []);
  assertEquals(result.error, undefined);
});

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

Deno.test("stripWorkerRecordBlocks - strips a block holding only the hold line, not one with trailing text", () => {
  const block = buildWorkerRecordBlock([buildExternalActionHoldLine(12)]);
  assertEquals(stripWorkerRecordBlocks(`${ORIGINAL}\n\n${block}`), ORIGINAL);
  const handWritten = buildWorkerRecordBlock([
    "Awaiting external action from #12 please",
  ]);
  const body = `${ORIGINAL}\n\n${handWritten}`;
  assertEquals(stripWorkerRecordBlocks(body), body);
  assertEquals(externalActionHoldPrs(body), []);
});

Deno.test("isExternalActionHeld - false when the line sits outside the block, true inside", () => {
  assertEquals(
    isExternalActionHeld(`${ORIGINAL}\nAwaiting external action from #12`),
    false,
  );
  assertEquals(
    isExternalActionHeld(
      `${ORIGINAL}\n\n${
        buildWorkerRecordBlock(["Awaiting external action from #12"])
      }`,
    ),
    true,
  );
});

Deno.test("buildExternalActionHoldComment - neutralises comment delimiters, keeps safe text, caps long actions", () => {
  const hostile = buildExternalActionHoldComment(
    7,
    ["install <!-- vibe-x --> the runtime"],
    false,
  );
  assertEquals(hostile.split("\n")[0], externalActionHoldMarker(7));
  assert(!hostile.includes("<!-- vibe-x -->"));
  assertStringIncludes(hostile, "install <!- - vibe-x - -> the runtime");

  const plain = buildExternalActionHoldComment(7, [`  ${ACTION}\n`], false);
  assertStringIncludes(plain, `- ${ACTION}\n`);
  assert(!plain.includes("or is blocked on another issue"));

  const capped = buildExternalActionHoldComment(7, ["a".repeat(2000)], false);
  assertStringIncludes(capped, `- ${"a".repeat(500)}…\n`);
  assert(!capped.includes("a".repeat(501)));
});

Deno.test("recordBlockedCriteriaDependencies - an executable criterion whose external reason names a live account after the release is held (Issue #6094)", async () => {
  const store = new FakeGithub();
  const action =
    "the owner reads the margin figure on the live IBKR account after the release";
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(`external: ${action}`)],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.error, undefined);
  assertEquals(result.externalHold?.state, "recorded");
  assertEquals(result.externalHold?.actions, [action]);
  assertEquals(externalActionHoldPrs(store.get().body), [PR]);
});

Deno.test("recordBlockedCriteriaDependencies - a status-prefixed post-release criterion is read by its subject, not held (Issue #5971)", async () => {
  const store = new FakeGithub();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [`**missing** — ${IBKR_EVIDENCE} — reviewer: missing — reason: ${EXTERNAL_REASON}`],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(store.calls, []);
  assertEquals(result.externalHold, undefined);
});
