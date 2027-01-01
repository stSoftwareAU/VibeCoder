/**
 * Tests for the external-action hold (Issue #6094).
 *
 * A merged `Part of #N` PR whose closure block leaves only `external:`
 * criteria unmet is held in the issue's worker record block, with one comment
 * naming the external step, until a trusted login deletes the hold line.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  describeDependencyRecord,
  recordBlockedCriteriaDependencies,
} from "../lib/blocked_criteria_dependencies.ts";
import {
  buildExternalActionHoldComment,
  buildExternalActionHoldLine,
  externalActionHoldMarker,
  externalActionHoldPrs,
  isExternalActionHeld,
} from "../lib/external_action_hold.ts";
import {
  assessMixedVerification,
  classifyCriterion,
  isPureEvidence,
  isUnknownEvidence,
} from "../lib/mixed_verification_intake.ts";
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
import { IssueCache } from "../lib/issue_cache.ts";
import {
  heldPrs,
  loadProcessedSweepState,
} from "../lib/merged_sweep_watermark.ts";
import {
  _resetLiveTrustedAuthors,
  allowedAuthorsByRepoFrom,
  setLiveTrustedAuthors,
} from "../lib/trust_snapshot.ts";
import { prManagerCommand } from "../commands/pr_manager.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { _resetGhSpawnRunner, _setGhSpawnRunner } from "../lib/gh_spawn.ts";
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
/** A post-release check (the #5971 fixture wording). */
const IBKR_EVIDENCE =
  "Owner confirms the margin figure on the live IBKR account after deployment";
/** An external reason that names production and the live account. */
const PRODUCTION_REASON =
  "external: the operator checks the live account in production after the release";
/** A genuine operation, which is owed and so held. */
const OPERATION_REASON =
  "external: an operator must run the production migration";
const COMMENTS_URL = "repos/org/repo/issues/42/comments?per_page=100&page=1";
/** The external reason the post-release fixtures carry. */
const IBKR_REASON =
  "external: the owner reads the margin figure on the live IBKR account after the release";
/** A mixed body: one executable criterion and the post-release check. */
const MIXED_BODY = [
  "Show the margin column.",
  "",
  "## Acceptance Criteria",
  "",
  `- [ ] ${CRITERION}`,
  `- [ ] ${IBKR_EVIDENCE}`,
  "",
].join("\n");
/** A pure-evidence body: its only criterion is the post-release check. */
const PURE_EVIDENCE_BODY = [
  "Verify the margin column.",
  "",
  "## Acceptance Criteria",
  "",
  `- [ ] ${IBKR_EVIDENCE}`,
  "",
].join("\n");
/** A verification issue: pure evidence, waiting on its parent. */
const EVIDENCE_SUCCESSOR_BODY = [
  "Requires deployment of #5800",
  "",
  "## Acceptance Criteria",
  "",
  `- [ ] ${IBKR_EVIDENCE}`,
  "",
].join("\n");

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
  rejectComments = false;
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
      if (this.rejectComments) {
        return Promise.reject(new Error("HTTP 502 comment refused"));
      }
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
// The external reason used throughout is an owed operation, not unknown evidence
// ---------------------------------------------------------------------------

Deno.test("the criteria used in these tests: executable ones, the post-release check, and which reasons are unknown evidence", () => {
  assertEquals(classifyCriterion(CRITERION), "executable");
  assertEquals(classifyCriterion(IBKR_EVIDENCE), "post_release_evidence");
  assertEquals(assessMixedVerification(MIXED_BODY), {
    mixed: true,
    executable: [CRITERION],
    evidence: [IBKR_EVIDENCE],
  });
  assert(isPureEvidence(PURE_EVIDENCE_BODY));
  assert(isPureEvidence(EVIDENCE_SUCCESSOR_BODY));
  assertEquals(assessMixedVerification(ORIGINAL).mixed, false);
  assert(!isUnknownEvidence(entry(EXTERNAL_REASON)));
  assert(!isUnknownEvidence(`${IBKR_EVIDENCE} — reason: ${OPERATION_REASON}`));
  assert(isUnknownEvidence(`${IBKR_EVIDENCE} — reason: ${IBKR_REASON}`));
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

/** What a closer finds beyond the PR's closure block and the issue body. */
interface ClosureSetup {
  /** The first pass's `issue comment` is refused with an HTTP 502. */
  rejectComments?: boolean;
  cache?: IssueCache;
  comments?: FakeComment[];
  history?: (args: string[]) => Promise<string>;
  /** Whether the closer is expected to close the issue (default: no). */
  expectClosed?: boolean;
}

/** `ensureIssueClosedIfPrMerged` on PR #100. */
async function viaLifecycle(
  reasons: ClosureInput,
  body = ORIGINAL,
  setup: ClosureSetup = {},
): Promise<Outcome> {
  resetDecisionWarnings();
  configureDecisionWarnStore(undefined);
  const store = new FakeGithub(body, (args) => {
    const joined = args.join(" ");
    if (args[1] === "graphql" && setup.history) return setup.history(args);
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
  store.comments.push(...setup.comments ?? []);
  store.rejectComments = setup.rejectComments ?? false;
  const result = await ensureIssueClosedIfPrMerged(
    "org/repo",
    42,
    PR,
    "testbot",
    { ghCommandFn: store.gh, logger: makeLogger(), cache: setup.cache },
  );
  assert(result.ok);
  if (!result.ok) throw new Error("expected ok");
  assertEquals(result.value.closed, setup.expectClosed ?? false);
  return { store, reason: result.value.reason, prNumber: PR };
}

/** What {@link viaSweep}'s fake answers; a test may change it between passes. */
interface SweepSetup extends ClosureSetup {
  /** True once newer merges push PR #2459 out of the merged-PR listing. */
  outsideWindow?: boolean;
  watermarkPath?: string;
}

/** A fake whose merged PR #2459 names issue #42; `setup` is read per call. */
function sweepStore(
  reasons: ClosureInput,
  body = ORIGINAL,
  setup: SweepSetup = {},
): FakeGithub {
  const store = new FakeGithub(body, (args) => {
    if (args[1] === "graphql" && setup.history) return setup.history(args);
    const pr = {
      number: SWEEP_PR,
      title: "Work (Issue #42)",
      state: "MERGED",
      mergeCommit: { oid: "abc123" },
      baseRefName: "Develop",
      headRefName: "issue-42-work",
      mergedAt: "2026-10-03T21:00:00Z",
      body: prBodyFor(reasons) + "\nCloses #42\n",
    };
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify(setup.outsideWindow ? [] : [pr]));
    }
    if (args[0] === "pr" && args[1] === "view") {
      if (args[2] !== String(SWEEP_PR)) {
        return Promise.reject(new Error(`HTTP 404: no PR ${args[2]}`));
      }
      return Promise.resolve(JSON.stringify(pr));
    }
    if (args[0] === "api" && (args[1] ?? "").includes("/comments")) {
      return Promise.resolve("[]");
    }
    const joined = args.join(" ");
    if (joined.includes(".default_branch")) return Promise.resolve("Develop\n");
    if (joined.includes("/compare/")) {
      return Promise.resolve(JSON.stringify({ status: "behind" }));
    }
    return Promise.resolve("");
  });
  store.comments.push(...setup.comments ?? []);
  store.rejectComments = setup.rejectComments ?? false;
  return store;
}

/** One `closeIssuesForMergedPrs` pass over `store`; returns its log lines. */
async function sweepOnce(
  store: FakeGithub,
  setup: SweepSetup = {},
): Promise<string[]> {
  const logs: string[] = [];
  await closeIssuesForMergedPrs(
    ["org/repo"],
    "bot-user",
    store.gh,
    "planning",
    setup.cache,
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
      watermarkPath: setup.watermarkPath,
    },
  );
  return logs;
}

/** `closeIssuesForMergedPrs` on PR #2459. */
async function viaSweep(
  reasons: ClosureInput,
  body = ORIGINAL,
  setup: SweepSetup = {},
): Promise<Outcome> {
  const store = sweepStore(reasons, body, setup);
  const logs = await sweepOnce(store, setup);
  return { store, reason: logs.join("\n"), prNumber: SWEEP_PR };
}

const CLOSERS: [string, typeof viaLifecycle, number][] = [
  ["ensureIssueClosedIfPrMerged", viaLifecycle, PR],
  ["closeIssuesForMergedPrs", viaSweep, SWEEP_PR],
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

  for (
    const [label, body] of [
      ["a mixed body", MIXED_BODY],
      ["a pure-evidence body", PURE_EVIDENCE_BODY],
      ["an evidence-successor body", EVIDENCE_SUCCESSOR_BODY],
      ["a body with no acceptance list", ORIGINAL],
    ] as const
  ) {
    Deno.test(`${name} - an external post-release observation of ${label} is not held and the issue closes (Issue #6334)`, async () => {
      const { store } = await closer(
        [
          {
            criterion: IBKR_EVIDENCE,
            fields: "reviewer: missing — reason: " + IBKR_REASON,
          },
        ],
        body,
        { expectClosed: true },
      );
      assertEquals(store.get(), { body, state: "CLOSED" });
      assertEquals(store.comments, []);
      assertEquals(
        store.writes().filter((c) => !c.includes("--remove-assignee")),
        [],
      );
      assert(!isTimeDeferred(store.get().body, Date.now()));
      store.assertDecoysUntouched();
    });

    Deno.test(`${name} - an external operation for a post-release criterion of ${label} is held (Issue #6094)`, async () => {
      const { store, prNumber } = await closer([
        {
          criterion: IBKR_EVIDENCE,
          fields: "reviewer: missing — reason: " + OPERATION_REASON,
        },
      ], body);
      const after = store.get();
      assertEquals(after.state, "OPEN");
      assert(after.body.startsWith(body), "the original body is kept");
      assertEquals(externalActionHoldPrs(after.body), [prNumber]);
      assert(isTimeDeferred(after.body, Date.now()), "discovery skips it");
      assertEquals(store.comments.length, 1);
      assertStringIncludes(
        store.comments[0]!.body,
        "an operator must run the production migration",
      );
      store.assertDecoysUntouched();
    });
  }
}

// ---------------------------------------------------------------------------
// recordBlockedCriteriaDependencies directly
// ---------------------------------------------------------------------------

const markerComment = (login: string, pr = PR): FakeComment => ({
  body: `${externalActionHoldMarker(pr)}\nThe worker is holding this issue.`,
  user: { login },
});

/** The body as the worker left it, with the PR's hold line in its record block. */
const heldBody = (pr: number) =>
  `${ORIGINAL}\n\n${buildWorkerRecordBlock([buildExternalActionHoldLine(pr)])}`;
const HELD_BODY = heldBody(PR);
/** That body after someone deletes only the hold line, newline included. */
const lineDeletedBody = (pr: number) =>
  heldBody(pr).replace(`${buildExternalActionHoldLine(pr)}\n`, "");
/** Logins a test trusts to release the hold. */
const TRUSTED = ["fleet-bot", "owner-alice"];

/**
 * The GraphQL edit-history answer: body edits newest first, each with the
 * editor and the body snapshot after the edit (null when GitHub has none), and
 * no title renames.
 */
function editHistory(
  edits: readonly { login: string; editedAt: string; body: string | null }[],
): (args: string[]) => Promise<string> {
  return (args) => {
    if (args[0] !== "api" || args[1] !== "graphql") {
      return Promise.resolve("");
    }
    return Promise.resolve(JSON.stringify({
      data: {
        repository: {
          issue: {
            userContentEdits: {
              totalCount: edits.length,
              nodes: edits.map((e) => ({
                editedAt: e.editedAt,
                diff: e.body,
                editor: { __typename: "User", login: e.login },
              })),
            },
            timelineItems: { totalCount: 0, nodes: [] },
          },
        },
      },
    }));
  };
}

/** The history of a hold the worker wrote and then `deleter` removed. */
const deletedBy = (deleter: string, pr = PR, left = ORIGINAL) =>
  editHistory([
    { login: deleter, editedAt: "2026-12-22T12:00:00Z", body: left },
    {
      login: "fleet-bot",
      editedAt: "2026-12-22T11:00:00Z",
      body: heldBody(pr),
    },
  ]);

/** Record PR #100's external step over an announced hold whose line is gone. */
async function overDeletedHold(
  other: (args: string[]) => Promise<string>,
) {
  const store = new FakeGithub(ORIGINAL, other);
  store.comments.push(markerComment("fleet-bot"));
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON)],
    store.gh,
    PR,
    FLEET,
    TRUSTED,
  );
  return { store, result };
}

Deno.test("recordBlockedCriteriaDependencies - a hold line a trusted login deleted is not added back (Issue #6094)", async () => {
  const { store, result } = await overDeletedHold(deletedBy("owner-alice"));
  assertEquals(result.error, undefined);
  assertEquals(result.externalHold?.state, "released");
  assertEquals(result.externalHold?.prNumber, PR);
  assertEquals(result.externalHold?.actions, [ACTION]);
  assertEquals(store.writes(), []);
  assertEquals(store.comments.length, 1);
  assertEquals(store.get().body, ORIGINAL);
  assert(!isTimeDeferred(store.get().body, Date.now()));
  assertStringIncludes(
    describeDependencyRecord(result),
    "a trusted login removed PR #100's external-action hold",
  );
});

Deno.test("recordBlockedCriteriaDependencies - a hold line an untrusted login deleted is written back with no second comment (Issue #6094)", async () => {
  const { store, result } = await overDeletedHold(deletedBy("mallory"));
  assertEquals(result.error, undefined);
  assertEquals(result.externalHold?.state, "restored");
  assertStringIncludes(result.externalHold?.refusal ?? "", "mallory");
  assertEquals(store.get().body, HELD_BODY);
  assertEquals(externalActionHoldPrs(store.get().body), [PR]);
  assert(isTimeDeferred(store.get().body, Date.now()), "discovery skips it");
  assertEquals(store.comments.length, 1, "no second comment");
  assertEquals(store.writes().map((c) => c[1]), ["edit"]);
  assertStringIncludes(
    describeDependencyRecord(result),
    "wrote PR #100's external-action hold back",
  );
});

Deno.test("recordBlockedCriteriaDependencies - an untrusted deletion followed by a trusted edit is still written back (Issue #6094)", async () => {
  const { store, result } = await overDeletedHold(editHistory([
    { login: "owner-alice", editedAt: "2026-12-22T13:00:00Z", body: ORIGINAL },
    { login: "mallory", editedAt: "2026-12-22T12:00:00Z", body: ORIGINAL },
    { login: "fleet-bot", editedAt: "2026-12-22T11:00:00Z", body: HELD_BODY },
  ]));
  assertEquals(result.externalHold?.state, "restored");
  assertEquals(store.get().body, HELD_BODY);
  assertEquals(store.comments.length, 1);
});

const edit = (login: string, time: string, body: string | null) => ({
  login,
  editedAt: `2026-12-22T${time}Z`,
  body,
});
const HOLD_EDIT = edit("fleet-bot", "11:00:00", HELD_BODY);

for (
  const [label, edits, state] of [
    [
      "a trusted deletion followed by an untrusted unrelated edit is a release",
      [
        edit("reporter-bob", "13:00:00", ORIGINAL),
        edit("owner-alice", "12:00:00", ORIGINAL),
        HOLD_EDIT,
      ],
      "released",
    ],
    [
      "an untrusted edit with no readable snapshot between the hold and a trusted edit is not",
      [
        edit("owner-alice", "13:00:00", ORIGINAL),
        edit("mallory", "12:00:00", null),
        HOLD_EDIT,
      ],
      "restored",
    ],
    [
      "a trusted edit with no readable snapshot does not hide a later untrusted deletion",
      [
        edit("mallory", "13:00:00", ORIGINAL),
        edit("owner-alice", "12:00:00", null),
        HOLD_EDIT,
      ],
      "restored",
    ],
    [
      "an untrusted edit in the same second as a trusted one is not",
      [
        edit("owner-alice", "12:00:00", ORIGINAL),
        edit("aaa-mallory", "12:00:00", ORIGINAL),
        HOLD_EDIT,
      ],
      "restored",
    ],
    [
      "an untrusted deletion in the same second as the hold, then a trusted edit, is not",
      [
        edit("owner-alice", "12:00:00", ORIGINAL),
        HOLD_EDIT,
        edit("mallory", "11:00:00", ORIGINAL),
      ],
      "restored",
    ],
  ] as const
) {
  Deno.test(`recordBlockedCriteriaDependencies - ${label} (Issue #6094)`, async () => {
    const { store, result } = await overDeletedHold(editHistory(edits));
    assertEquals(result.error, undefined);
    assertEquals(result.externalHold?.state, state);
    const released = state === "released";
    assertEquals(store.get().body, released ? ORIGINAL : HELD_BODY);
    assertEquals(store.writes().length, released ? 0 : 1);
    assertEquals(store.comments.length, 1, "no second comment");
  });
}

for (
  const [label, other] of [
    [
      "the edit-history query fails",
      (args: string[]) =>
        args[1] === "graphql"
          ? Promise.reject(new Error("HTTP 502"))
          : Promise.resolve(""),
    ],
    [
      "no body edit carries the hold line",
      editHistory([
        {
          login: "owner-alice",
          editedAt: "2026-12-22T12:00:00Z",
          body: ORIGINAL,
        },
      ]),
    ],
    [
      "the deleting edit has no attributable login",
      deletedBy(""),
    ],
  ] as const
) {
  Deno.test(`recordBlockedCriteriaDependencies - when ${label}, the deletion is not trusted and the hold is kept (Issue #6094)`, async () => {
    const { store, result } = await overDeletedHold(other);
    assertEquals(result.error, undefined);
    assertEquals(result.externalHold?.state, "restored");
    assertEquals(externalActionHoldPrs(store.get().body), [PR]);
    assert(isTimeDeferred(store.get().body, Date.now()));
    assertEquals(store.comments.length, 1, "no second comment");
  });
}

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

for (
  const [label, body] of [
    ["a mixed body", MIXED_BODY],
    ["a pure-evidence body", PURE_EVIDENCE_BODY],
  ] as const
) {
  Deno.test(`recordBlockedCriteriaDependencies - an unknown-evidence entry for ${label} makes no gh call and is not held (Issue #6334)`, async () => {
    const store = new FakeGithub(body);
    const result = await recordBlockedCriteriaDependencies(
      "org/repo",
      42,
      [`${IBKR_EVIDENCE} — reason: ${IBKR_REASON}`],
      store.gh,
      PR,
      FLEET,
    );
    assertEquals(store.calls, []);
    assertEquals(store.writes(), []);
    assertEquals(result.externalHold, undefined);
    assertEquals(result.recorded, []);
    assertEquals(result.error, undefined);
    assertEquals(store.get().body, body);
  });
}

Deno.test("recordBlockedCriteriaDependencies - an external entry matching the executable criterion of a mixed body is held (Issue #6094)", async () => {
  const store = new FakeGithub(MIXED_BODY);
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON)],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.externalHold?.state, "recorded");
  assertEquals(externalActionHoldPrs(store.get().body), [PR]);
});

// ---------------------------------------------------------------------------
// The closers' cached issue data after a body edit
// ---------------------------------------------------------------------------

/**
 * Run `fn` with `fleet-bot` as the configured fleet, which the closers resolve
 * from the environment. `Deno.env.get` is replaced in this test worker only, so
 * the process environment shared with parallel workers is never written.
 */
async function withFleetBot(
  fn: (cache: IssueCache) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "hold-6094-cache-" });
  const realGet = Deno.env.get;
  const fleet: Record<string, string> = {
    GITHUB_USER: "fleet-bot",
    CONFIG_PATH: `${dir}/no-config.json`,
  };
  Deno.env.get = (name) => fleet[name] ?? realGet.call(Deno.env, name);
  try {
    await fn(new IssueCache(dir));
  } finally {
    Deno.env.get = realGet;
    await Deno.remove(dir, { recursive: true });
  }
}

/**
 * {@link withFleetBot} in a process whose per-cycle trust refresh has landed,
 * naming `owner-alice` as the trusted maintainer.
 */
async function withTrustPublished(
  fn: (cache: IssueCache) => Promise<void>,
): Promise<void> {
  setLiveTrustedAuthors({
    allowedAuthors: ["owner-alice"],
    authorisedCommenters: [],
  });
  try {
    await withFleetBot(fn);
  } finally {
    _resetLiveTrustedAuthors();
  }
}

const CACHED_ISSUES = [{ number: 42 }];

for (const [name, closer, pr] of CLOSERS) {
  Deno.test(`${name} - a hold line written back after an untrusted deletion invalidates the cached issue list (Issue #6094)`, async () => {
    await withTrustPublished(async (cache) => {
      await cache.write("org/repo", "issues_all", CACHED_ISSUES);
      const { store } = await closer([EXTERNAL_REASON], ORIGINAL, {
        cache,
        comments: [markerComment("fleet-bot", pr)],
        history: deletedBy("mallory", pr),
      });
      assertEquals(store.get().body, heldBody(pr));
      assertEquals(store.comments.length, 1, "no second comment");
      assertEquals(await cache.read("org/repo", "issues_all"), null);
    });
  });

  Deno.test(`${name} - a hold line already present leaves the body and the cached issue list alone (Issue #6094)`, async () => {
    await withFleetBot(async (cache) => {
      await cache.write("org/repo", "issues_all", CACHED_ISSUES);
      const { store } = await closer([EXTERNAL_REASON], heldBody(pr), {
        cache,
        comments: [markerComment("fleet-bot", pr)],
      });
      assertEquals(store.writes(), []);
      assertEquals(
        await cache.read("org/repo", "issues_all"),
        CACHED_ISSUES,
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Only the hold line is deleted, as the hold comment instructs
// ---------------------------------------------------------------------------

for (const [name, closer, pr] of CLOSERS) {
  Deno.test(`${name} - an untrusted deletion of only the hold line is held again after one pass (Issue #6094)`, async () => {
    await withTrustPublished(async (cache) => {
      const emptied = lineDeletedBody(pr);
      assertEquals(isTimeDeferred(emptied, Date.now()), false);
      const { store } = await closer([EXTERNAL_REASON], emptied, {
        cache,
        comments: [markerComment("fleet-bot", pr)],
        history: deletedBy("mallory", pr, emptied),
      });
      assertEquals(store.get().body, heldBody(pr), "the empty pair is reused");
      assert(isTimeDeferred(store.get().body, Date.now()));
      assertEquals(store.writes().map((c) => c[1]), ["edit"]);
    });
  });
}

Deno.test("recordBlockedCriteriaDependencies - after a trusted login deletes only the hold line, a later PR's hold defers the issue on its first write (Issue #6094)", async () => {
  const emptied = lineDeletedBody(PR);
  const store = new FakeGithub(emptied, deletedBy("owner-alice", PR, emptied));
  store.comments.push(markerComment("fleet-bot"));
  const record = (pr: number) =>
    recordBlockedCriteriaDependencies(
      "org/repo",
      42,
      [entry(EXTERNAL_REASON)],
      store.gh,
      pr,
      FLEET,
      TRUSTED,
    );
  assertEquals((await record(PR)).externalHold?.state, "released");
  assertEquals(store.get().body, emptied);

  const later = PR + 1;
  assertEquals((await record(later)).externalHold?.state, "recorded");
  assertEquals(store.get().body, heldBody(later));
  assert(isTimeDeferred(store.get().body, Date.now()));
  assertEquals(store.writes().map((c) => c[1]), ["edit", "comment"]);
});

// ---------------------------------------------------------------------------
// The body edit succeeds and the comment is refused
// ---------------------------------------------------------------------------

for (const [name, closer, pr] of CLOSERS) {
  Deno.test(`${name} - a refused hold comment still invalidates the cached issue list, and the next pass posts it once (Issue #6094)`, async () => {
    await withFleetBot(async (cache) => {
      await cache.write("org/repo", "issues_all", CACHED_ISSUES);
      const first = await closer([EXTERNAL_REASON], ORIGINAL, {
        cache,
        rejectComments: true,
      });
      assertEquals(first.store.get().body, heldBody(pr));
      assertEquals(first.store.comments, []);
      assertEquals(await cache.read("org/repo", "issues_all"), null);
      assertStringIncludes(first.reason, "HTTP 502 comment refused");
      assert(!first.reason.includes("could not record Depends on"));

      const next = await closer([EXTERNAL_REASON], first.store.get().body, {
        cache,
        comments: first.store.comments,
      });
      assertEquals(next.store.writes().map((c) => c[1]), ["comment"]);
      const last = await closer([EXTERNAL_REASON], next.store.get().body, {
        cache,
        comments: next.store.comments,
      });
      assertEquals(last.store.writes(), []);
      assertEquals(last.store.comments.length, 1);
    });
  });
}

Deno.test("closeIssuesForMergedPrs - with a watermark, a refused hold comment keeps the PR held and the next pass posts it once (Issue #6094)", async () => {
  await withFleetBot(async (cache) => {
    const dir = await Deno.makeTempDir({ prefix: "hold-6094-state-" });
    try {
      const setup: SweepSetup = { watermarkPath: `${dir}/state.json`, cache };
      const store = sweepStore([EXTERNAL_REASON], ORIGINAL, setup);
      const held = async () =>
        heldPrs(
          await loadProcessedSweepState(setup.watermarkPath!),
          "org/repo",
        );
      await cache.write("org/repo", "issues_all", CACHED_ISSUES);

      store.rejectComments = true;
      await sweepOnce(store, setup);
      assertEquals(store.comments, []);
      assertEquals(await cache.read("org/repo", "issues_all"), null);
      assertEquals(await held(), [SWEEP_PR]);

      store.rejectComments = false;
      await sweepOnce(store, setup);
      await sweepOnce(store, setup);
      assertEquals(store.get().body, heldBody(SWEEP_PR));
      assertEquals(store.comments.length, 1);
      assertEquals(await held(), [SWEEP_PR]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("recordBlockedCriteriaDependencies - a refused hold comment reports the recorded dependency and hold beside the error (Issue #6094)", async () => {
  const store = new FakeGithub();
  store.rejectComments = true;
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [entry(EXTERNAL_REASON), `another — reason: blocked: #77`],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.recorded, ["#77"]);
  assertEquals(result.externalHold?.state, "recorded");
  assertStringIncludes(result.error ?? "", "HTTP 502 comment refused");
  const note = describeDependencyRecord(result);
  assertStringIncludes(note, "recorded Depends on #77");
  assertStringIncludes(
    note,
    "holding the issue for PR #100's external step(s)",
  );
  assertStringIncludes(note, "could not post the hold comment");
});

// ---------------------------------------------------------------------------
// Who may release: the repository's own trusted set, through both closers
// ---------------------------------------------------------------------------

for (const [name, closer, pr] of CLOSERS) {
  for (
    const [label, deleter, released] of [
      [
        "a writer of this repository who is outside the fleet-wide intersection",
        "owner-alice",
        true,
      ],
      ["a writer of another monitored repository only", "carol", false],
    ] as const
  ) {
    Deno.test(`${name} - a deletion by ${label} is ${released ? "a release" : "written back"} (Issue #6094)`, async () => {
      await withFleetBot(async (cache) => {
        // The two repositories share no writer, so the intersection is empty.
        setLiveTrustedAuthors(
          { allowedAuthors: [], authorisedCommenters: [] },
          allowedAuthorsByRepoFrom(
            new Map([
              ["Org/Repo", { allowedAuthors: ["owner-alice"] }],
              ["org/other", { allowedAuthors: ["carol"] }],
            ]),
          ),
        );
        try {
          const { store } = await closer([EXTERNAL_REASON], ORIGINAL, {
            cache,
            comments: [markerComment("fleet-bot", pr)],
            history: deletedBy(deleter, pr),
          });
          assertEquals(store.get().body, released ? ORIGINAL : heldBody(pr));
          assertEquals(store.writes().length, released ? 0 : 1);
          assertEquals(store.comments.length, 1, "no second comment");
        } finally {
          _resetLiveTrustedAuthors();
        }
      });
    });
  }
}

// ---------------------------------------------------------------------------
// A process that has published no trust snapshot
// ---------------------------------------------------------------------------

for (const [name, closer, pr] of CLOSERS) {
  Deno.test(`${name} - with no trust snapshot published, a deleted hold line is neither judged nor written back (Issue #6094)`, async () => {
    await withFleetBot(async (cache) => {
      _resetLiveTrustedAuthors();
      await cache.write("org/repo", "issues_all", CACHED_ISSUES);
      const { store, reason } = await closer([EXTERNAL_REASON], ORIGINAL, {
        cache,
        comments: [markerComment("fleet-bot", pr)],
        history: deletedBy("owner-alice", pr),
      });
      assertEquals(store.get(), { body: ORIGINAL, state: "OPEN" });
      assertEquals(store.writes(), []);
      assertEquals(
        store.calls.filter((c) => c[1] === "graphql"),
        [],
        "the edit history is not read",
      );
      assertStringIncludes(reason, "no trusted logins to judge the deletion");
      assertEquals(
        await cache.read("org/repo", "issues_all"),
        CACHED_ISSUES,
      );
    });
  });
}

Deno.test("prManagerCommand - close-issues-for-merged-prs leaves a hold line a trusted login deleted alone, and still records a new hold (Issue #6094)", async () => {
  await withFleetBot(async () => {
    _resetLiveTrustedAuthors();
    const run = async (store: FakeGithub) => {
      _setGhSpawnRunner(async (args) => ({
        success: true,
        code: 0,
        stdout: await store.gh([...args]),
        stderr: "",
      }));
      try {
        const result = await prManagerCommand.execute({
          operation: "close-issues-for-merged-prs",
          "github-user": "fleet-bot",
          repos: ["org/repo"],
        }, buildDefaultWorkerConfig());
        assertEquals(result.data, { closedCount: 0 });
      } finally {
        _resetGhSpawnRunner();
      }
    };

    const deleted = sweepStore([EXTERNAL_REASON], ORIGINAL, {
      comments: [markerComment("fleet-bot", SWEEP_PR)],
      history: deletedBy("owner-alice", SWEEP_PR),
    });
    await run(deleted);
    assert(
      deleted.calls.some((c) => c.includes(COMMENTS_URL)),
      "the pass reached the hold's marker comment",
    );
    assertEquals(deleted.writes(), []);
    assertEquals(deleted.get(), { body: ORIGINAL, state: "OPEN" });

    const fresh = sweepStore([EXTERNAL_REASON]);
    await run(fresh);
    assertEquals(fresh.get().body, heldBody(SWEEP_PR));
    assertEquals(fresh.writes().map((c) => c[1]), ["edit", "comment"]);
  });
});

Deno.test("closeIssuesForMergedPrs - with a watermark, a deletion no snapshot could judge keeps the PR held until a pass that can (Issue #6094)", async () => {
  await withFleetBot(async () => {
    const dir = await Deno.makeTempDir({ prefix: "hold-6094-state-" });
    try {
      const setup: SweepSetup = { watermarkPath: `${dir}/state.json` };
      const store = sweepStore([EXTERNAL_REASON], ORIGINAL, setup);
      const held = async () =>
        heldPrs(
          await loadProcessedSweepState(setup.watermarkPath!),
          "org/repo",
        );
      await sweepOnce(store, setup);
      deleteHold(store, setup, "mallory");
      await sweepOnce(store, setup);
      assertEquals(store.get().body, ORIGINAL, "not judged yet");
      assertEquals(await held(), [SWEEP_PR]);

      setLiveTrustedAuthors({
        allowedAuthors: ["owner-alice"],
        authorisedCommenters: [],
      });
      await sweepOnce(store, setup);
      assertEquals(store.get().body, heldBody(SWEEP_PR), "written back");
      assertEquals(await held(), [SWEEP_PR]);
    } finally {
      _resetLiveTrustedAuthors();
      await Deno.remove(dir, { recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Later passes with the production reconcile state file
// ---------------------------------------------------------------------------

/** Delete the hold line as `login`, as the issue and its history then read. */
function deleteHold(store: FakeGithub, setup: SweepSetup, login: string) {
  store.issues.get(ISSUE)!.body = ORIGINAL;
  setup.history = deletedBy(login, SWEEP_PR);
}

for (const outsideWindow of [false, true]) {
  const where = outsideWindow
    ? "after its PR left the merged-PR listing"
    : "while its PR is still listed";
  Deno.test(`closeIssuesForMergedPrs - with a watermark, an untrusted deletion ${where} is written back by the next pass, and a trusted one settles the PR (Issue #6094)`, async () => {
    await withFleetBot(async () => {
      const dir = await Deno.makeTempDir({ prefix: "hold-6094-state-" });
      setLiveTrustedAuthors({
        allowedAuthors: ["owner-alice"],
        authorisedCommenters: [],
      });
      try {
        const setup: SweepSetup = { watermarkPath: `${dir}/state.json` };
        const store = sweepStore([EXTERNAL_REASON], ORIGINAL, setup);
        const state = () => loadProcessedSweepState(setup.watermarkPath!);

        await sweepOnce(store, setup);
        assertEquals(store.get().body, heldBody(SWEEP_PR));
        assertEquals(heldPrs(await state(), "org/repo"), [SWEEP_PR]);

        setup.outsideWindow = outsideWindow;
        deleteHold(store, setup, "mallory");
        await sweepOnce(store, setup);
        assertEquals(store.get().body, heldBody(SWEEP_PR), "written back");

        const writes = store.writes().length;
        await sweepOnce(store, setup);
        assertEquals(
          store.writes().length,
          writes,
          "a standing hold: no write",
        );
        assertEquals(heldPrs(await state(), "org/repo"), [SWEEP_PR]);

        deleteHold(store, setup, "owner-alice");
        await sweepOnce(store, setup);
        assertEquals(store.get().body, ORIGINAL, "released");
        assertEquals(heldPrs(await state(), "org/repo"), []);
        assertEquals(store.comments.length, 1, "one comment throughout");

        const calls = store.calls.length;
        await sweepOnce(store, setup);
        assertEquals(
          store.calls.slice(calls).map((c) => c.slice(0, 2)),
          [["pr", "list"]],
          "a released PR is settled",
        );
        store.assertDecoysUntouched();
      } finally {
        _resetLiveTrustedAuthors();
        await Deno.remove(dir, { recursive: true });
      }
    });
  });
}

Deno.test("closeIssuesForMergedPrs - a held PR outside the listing is kept when it cannot be read, and dropped once its issue is closed (Issue #6094)", async () => {
  await withFleetBot(async () => {
    const dir = await Deno.makeTempDir({ prefix: "hold-6094-state-" });
    try {
      const setup: SweepSetup = { watermarkPath: `${dir}/state.json` };
      const state = () => loadProcessedSweepState(setup.watermarkPath!);
      const store = sweepStore([EXTERNAL_REASON], ORIGINAL, setup);
      await sweepOnce(store, setup);
      setup.outsideWindow = true;

      const unreadable = new FakeGithub(
        ORIGINAL,
        (args) =>
          args[1] === "view"
            ? Promise.reject(new Error("HTTP 502"))
            : Promise.resolve("[]"),
      );
      await sweepOnce(unreadable, setup);
      assertEquals(unreadable.writes(), []);
      assertEquals(heldPrs(await state(), "org/repo"), [SWEEP_PR]);

      store.issues.get(ISSUE)!.state = "CLOSED";
      await sweepOnce(store, setup);
      assertEquals(heldPrs(await state(), "org/repo"), []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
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

Deno.test("recordBlockedCriteriaDependencies - an unknown result beside a manual deploy holds the deploy and words the comment truthfully (Issue #6334)", async () => {
  const store = new FakeGithub();
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [
      entry("external: unknown — no account read-back is available"),
      entry("external: an operator must deploy the stack manually"),
    ],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(result.externalHold?.actions, [
    "an operator must deploy the stack manually",
  ]);
  assertStringIncludes(
    store.comments[0]!.body,
    "what is left on this issue is an `external:` step no agent can take",
  );
  assert(!store.comments[0]!.body.includes("every criterion"));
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

Deno.test("recordBlockedCriteriaDependencies - a status-prefixed post-release criterion of a mixed body is read by its subject, not held (Issue #6334)", async () => {
  const store = new FakeGithub(MIXED_BODY);
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [`**missing** — ${IBKR_EVIDENCE} — reviewer: missing — reason: ${IBKR_REASON}`],
    store.gh,
    PR,
    FLEET,
  );
  assertEquals(store.writes(), []);
  assertEquals(result.externalHold, undefined);
});
