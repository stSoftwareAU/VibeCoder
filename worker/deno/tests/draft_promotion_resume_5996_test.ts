/**
 * Scenario tests for resuming a completed draft continuation whose
 * `gh pr ready` failed (Issue #5996).
 *
 * One in-memory fake GitHub (a single store, so a fresh call is a different
 * machine) answers `gh` by argv. The real `readyOrphanedDraftPr`,
 * `recordFailedPromotion` and `sweepAutoMerge` run over it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { readyOrphanedDraftPr } from "../lib/draft_pr_self_heal.ts";
import { DRAFT_CONTINUATION_MARKER } from "../lib/draft_continuation_pr.ts";
import {
  buildPromotionRecordBody,
  parsePromotionRecord,
  type PromotionRecord,
  recordFailedPromotion,
} from "../lib/ready_promotion_record.ts";
import {
  resetAnnouncedDraftsForTest,
  sweepAutoMerge,
  type SweepAutoMergeOptions,
} from "../lib/auto_merge_sweep.ts";
import { enableAutoMerge } from "../lib/pr_auto_merge.ts";
import type { PrLiveStateReading } from "../lib/pr_live_state.ts";

const REPO = "stSoftwareAU/VibeCoder";
const FLEET = ["VibeCoderST"];
const PR = 9001;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const RATE_LIMIT =
  "GraphQL: API rate limit already exceeded for user ID 283951956.";
const T0 = new Date("2026-12-17T00:00:00.000Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);
const BODY = `${DRAFT_CONTINUATION_MARKER}\n\nPart of #8409\n\nWork continues.`;

interface Comment {
  id: number;
  login: string;
  body: string;
}

function makeStore() {
  return {
    pr: {
      isDraft: true,
      body: BODY,
      headRefName: "issue-8409-some-slug",
      headRefOid: SHA_A,
      createdAt: "2026-12-16T00:00:00.000Z",
    },
    issue: {
      state: "OPEN",
      assignees: [] as { login: string }[],
      body: undefined as string | undefined,
    },
    comments: [] as Comment[],
    checkRuns: {
      [SHA_A]: [{ id: 1, conclusion: "skipped" }],
      [SHA_B]: [{ id: 1, conclusion: "skipped" }],
    } as Record<string, { id: number; conclusion: string | null }[]>,
    readyFail: null as string | null,
    /** What `gh pr view --json reviewDecision` reports for the PR. */
    reviewDecision: "" as string,
    /** When set, the review-decision read fails with this error. */
    reviewReadError: null as string | null,
    /** When true, the review-decision response omits the `reviewDecision` key. */
    reviewOmitKey: false,
    /** Live PR labels the review-decision read reports. */
    labels: [] as { name: string }[],
    commentsThrow: false,
    /**
     * What a declared blocker's state read reports, keyed by formatted ref
     * (`#12`, `owner/repo#7000`): a state string, `"error"` (the read fails)
     * or `"nostate"` (the response has no state). Absent means OPEN.
     */
    blockerStates: {} as Record<string, string | "error" | "nostate">,
    /** When set, the issue read fails with this error. */
    issueReadError: null as string | null,
    /** When set, a comment PATCH (the record write) fails with this error. */
    patchFail: null as string | null,
    /** Heads returned by successive `headRefOid,isDraft` views. */
    headViewQueue: [] as string[],
    /**
     * `isDraft` answers for successive `headRefOid,isDraft` views. A `false`
     * is another party marking the draft ready between two reads: the PR
     * becomes ready but its ready-for-review check run is not registered.
     */
    isDraftViewQueue: [] as boolean[],
    /**
     * Check-run reads of the head before a `gh pr ready` registers its run:
     * `0` registers it at once, `Infinity` never registers it.
     */
    ciDelayReads: 0,
    pendingRun: null as { head: string; reads: number } | null,
    /** What GitHub holds once `gh pr merge --auto` reached it. */
    autoMerge: [] as {
      head: string;
      isDraft: boolean;
      freshCiRuns: number;
    }[],
    nextId: 100,
    calls: [] as string[][],
  };
}
type Store = ReturnType<typeof makeStore>;

/** Check runs on `head` that are not the draft's skipped ones. */
const freshRuns = (s: Store, head: string) =>
  (s.checkRuns[head] ?? []).filter((r) => r.conclusion !== "skipped").length;

function fakeGh(s: Store) {
  return (args: string[]): Promise<string> => {
    s.calls.push(args);
    const joined = args.join(" ");
    const bodyArg = () => {
      const i = args.indexOf("-f");
      return (args[i + 1] ?? "").replace(/^body=/, "");
    };
    if (args[0] === "pr" && args[1] === "view") {
      if (args.includes("reviewDecision,labels")) {
        if (s.reviewReadError !== null) {
          return Promise.reject(new Error(s.reviewReadError));
        }
        return Promise.resolve(
          JSON.stringify(
            s.reviewOmitKey
              ? { labels: s.labels }
              : { reviewDecision: s.reviewDecision, labels: s.labels },
          ),
        );
      }
      if (args.includes("headRefOid,isDraft")) {
        const head = s.headViewQueue.shift() ?? s.pr.headRefOid;
        const queued = s.isDraftViewQueue.shift();
        if (queued === false) s.pr.isDraft = false;
        return Promise.resolve(
          JSON.stringify({ headRefOid: head, isDraft: s.pr.isDraft }),
        );
      }
      return Promise.resolve(JSON.stringify(s.pr));
    }
    if (args[0] === "issue" && args[1] === "view") {
      const repoArg = args[args.indexOf("--repo") + 1];
      if (!args.includes("state,assignees,body")) {
        const key = (repoArg === REPO ? "" : repoArg) + "#" + args[2];
        const state = s.blockerStates[key] ?? "OPEN";
        if (state === "error") {
          return Promise.reject(new Error("HTTP 502: blocker read failed"));
        }
        return Promise.resolve(
          JSON.stringify(state === "nostate" ? {} : { state }),
        );
      }
      if (s.issueReadError !== null) {
        return Promise.reject(new Error(s.issueReadError));
      }
      return Promise.resolve(JSON.stringify(s.issue));
    }
    if (args[0] === "pr" && args[1] === "ready") {
      if (s.readyFail !== null) return Promise.reject(new Error(s.readyFail));
      s.pr.isDraft = false;
      s.pendingRun = { head: s.pr.headRefOid, reads: s.ciDelayReads };
      return Promise.resolve("");
    }
    if (args[0] === "pr" && args[1] === "merge" && args.includes("--auto")) {
      s.autoMerge.push({
        head: s.pr.headRefOid,
        isDraft: s.pr.isDraft,
        freshCiRuns: freshRuns(s, s.pr.headRefOid),
      });
      return Promise.resolve("");
    }
    if (args[0] === "api") {
      if (args.includes("--paginate")) {
        if (s.commentsThrow) return Promise.reject(new Error("HTTP 502"));
        return Promise.resolve(
          s.comments.map((c) =>
            JSON.stringify({ id: c.id, login: c.login, body: c.body })
          ).join("\n"),
        );
      }
      if (args[1] === "-X" && args[2] === "POST") {
        s.comments.push({
          id: s.nextId++,
          login: FLEET[0]!,
          body: bodyArg(),
        });
        return Promise.resolve("");
      }
      if (args[1] === "-X" && args[2] === "PATCH") {
        if (s.patchFail !== null) return Promise.reject(new Error(s.patchFail));
        const id = Number(/comments\/(\d+)/.exec(joined)?.[1]);
        const c = s.comments.find((x) => x.id === id);
        if (!c) return Promise.reject(new Error("HTTP 404"));
        c.body = bodyArg();
        return Promise.resolve("");
      }
      if (joined.includes(`/pulls/${PR}`) && joined.includes(".head.sha")) {
        return Promise.resolve(s.pr.headRefOid);
      }
      const m = /commits\/([0-9a-f]{40})\/check-runs/.exec(joined);
      if (m) {
        const pending = s.pendingRun;
        if (pending && pending.head === m[1] && --pending.reads < 0) {
          s.checkRuns[pending.head]!.push({ id: 99, conclusion: null });
          s.pendingRun = null;
        }
        return Promise.resolve(JSON.stringify(s.checkRuns[m[1]!] ?? []));
      }
    }
    return Promise.reject(new Error(`unexpected gh ${joined}`));
  };
}

type Events = Record<string, unknown>[];

/** A fresh args object each call: a different machine over the same store. */
function heal(s: Store, now: Date, events: Events, logs: string[] = []) {
  return readyOrphanedDraftPr({
    repo: REPO,
    prNumber: PR,
    gh: fakeGh(s),
    fleetAuthors: FLEET,
    log: (m) => logs.push(m),
    info: (m) => logs.push(m),
    sleep: async () => {},
    now: () => now,
    emitEvent: (e) => {
      events.push(e as unknown as Record<string, unknown>);
      return Promise.resolve(true);
    },
  });
}

function seedRecord(
  s: Store,
  over: Partial<PromotionRecord> = {},
  login = FLEET[0]!,
) {
  const record: PromotionRecord = {
    prNumber: PR,
    head: SHA_A,
    status: "pending",
    attempts: 1,
    since: T0.toISOString(),
    nextAfter: minutes(30).toISOString(),
    cause: "rate-limit",
    ...over,
  };
  s.comments.push({
    id: s.nextId++,
    login,
    body: buildPromotionRecordBody(record, "rate limit", 8409),
  });
}

const latest = (s: Store) => parsePromotionRecord(s.comments.at(-1)!.body);
const readied = (s: Store) =>
  s.calls.some((c) => c[0] === "pr" && c[1] === "ready");

Deno.test("#5996 - completed continuation with failed ready converges after release/restart", async () => {
  const s = makeStore();
  const events: Events = [];
  const written = await recordFailedPromotion({
    repo: REPO,
    prNumber: PR,
    head: SHA_A,
    errorText: RATE_LIMIT,
    issueNumber: 8409,
    gh: fakeGh(s),
    fleetAuthors: FLEET,
    now: T0,
  });
  assert(written.ok);
  assertEquals(latest(s)?.attempts, 1);

  assertEquals(await heal(s, minutes(10), events), false);
  assert(s.pr.isDraft);

  s.readyFail = null;
  assertEquals(await heal(s, minutes(31), events), true);
  assertEquals(s.pr.isDraft, false);
  assertEquals(latest(s)?.status, "promoted");
  assertEquals(events.length, 1);
  assertEquals(events[0]!.result, "ok");
  assert(s.pr.body.startsWith(DRAFT_CONTINUATION_MARKER));
  assertStringIncludes(s.pr.body, "Part of #8409");
});

Deno.test("#5996 - stale head: record for SHA_A, live head SHA_B is not promoted", async () => {
  const s = makeStore();
  seedRecord(s);
  s.pr.headRefOid = SHA_B;
  const before = s.comments[0]!.body;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(s.comments[0]!.body, before);
  // The stranded draft is surfaced in telemetry with age, cause and next action.
  assertEquals(events.length, 1);
  assertEquals(events[0]!.result, "failed");
  const details = events[0]!.details as Record<string, unknown>;
  assertEquals(details.head, SHA_A);
  assertEquals(typeof details.ageHours, "number");
  assertEquals(details.cause, latest(s)?.cause);
  assertStringIncludes(String(details.nextAction), SHA_B);
});

Deno.test("#5996 - race: head moves between the sweep read and the ready call", async () => {
  const s = makeStore();
  seedRecord(s);
  s.headViewQueue = [SHA_B];
  const before = s.comments[0]!.body;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(s.comments[0]!.body, before);
  assertEquals(latest(s)?.attempts, 1);
  assertEquals(events, []);
});

Deno.test("#5996 - failed retry counts attempts, emits telemetry and exhausts after six", async () => {
  const s = makeStore();
  seedRecord(s);
  s.readyFail = RATE_LIMIT;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(latest(s)?.attempts, 2);
  assertEquals(latest(s)?.cause, "rate-limit");
  assertEquals(events.length, 1);
  assertEquals(events[0]!.result, "failed");
  const details = events[0]!.details as Record<string, unknown>;
  assertEquals(details.attempts, 2);
  assertStringIncludes(String(details.nextAction), "sweep retries after");

  for (let i = 1; i <= 4; i++) {
    assertEquals(await heal(s, minutes(31 + i * 600), events), false);
  }
  assertEquals(latest(s)?.attempts, 6);
  assertEquals(latest(s)?.status, "exhausted");
  const emitted = events.length;
  assertEquals(await heal(s, minutes(31 + 10 * 600), events), false);
  assert(s.pr.isDraft);
  // An exhausted draft is not silent: the pass reports it as stranded.
  assertEquals(events.length, emitted + 1);
  assertStringIncludes(String(events.at(-1)!.reason), "exhausted");
  assertStringIncludes(
    String((events.at(-1)!.details as Record<string, unknown>).nextAction),
    "next completion run",
  );
});

Deno.test("#5996 - ready_retry telemetry names its repo and PR number so the summary keys it with the held event", async () => {
  const s = makeStore();
  seedRecord(s);
  s.readyFail = RATE_LIMIT;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  const retry = events.find((e) => e.action === "ready_retry");
  assert(retry, "a ready_retry event is emitted");
  const details = retry.details as Record<string, unknown>;
  assertEquals(details.repo, REPO);
  assertEquals(details.prNumber, PR);
});

Deno.test("#5996 - intentional hold with no record is never readied or commented on", async () => {
  const s = makeStore();
  s.pr.headRefName = "issue-7464-security-rollout";
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), [], logs), false);
  assert(s.pr.isDraft);
  assertEquals(s.comments, []);
  // The hold is reported with its Part of issue and resume condition (Issue #5996).
  const held = logs.join("\n");
  assertStringIncludes(held, "held");
  assertStringIncludes(held, "Part of #8409");
  assertStringIncludes(held, "resume condition");
});

Deno.test("#5996 - a record-less hold is reported in telemetry with its age, reason and next action", async () => {
  const s = makeStore();
  s.pr.headRefName = "issue-7464-security-rollout";
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertEquals(s.comments, []);
  assertEquals(events.length, 1);
  const e = events[0]!;
  assertEquals(e.module, "draft_promotion");
  assertEquals(e.action, "held_no_record");
  assertEquals(e.result, "skipped");
  assertStringIncludes(String(e.reason), "no ready promotion record");
  const d = e.details as Record<string, unknown>;
  assertEquals(d.repo, REPO);
  assertEquals(d.prNumber, PR);
  assertEquals(d.partOf, 8409);
  // createdAt 2026-12-16T00:00Z, now 2026-12-17T00:31Z: 24.5 hours old.
  assertEquals(d.ageHours, 24.5);
  assertStringIncludes(String(d.nextAction), "completion run");
  assertStringIncludes(logs.join("\n"), "age 24.5h");
  assertEquals(d.blockers, []);
  assertEquals(
    d.nextAction,
    "a completion run of its issue records a ready promotion for its head",
  );
});

Deno.test("#5996 - a record-less hold whose issue is claimed is not reported as stranded", async () => {
  const s = makeStore();
  s.issue.assignees = [{ login: FLEET[0]! }];
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assert(s.pr.isDraft);
  assertEquals(s.comments, []);
  assertEquals(readied(s), false);
  assertEquals(events.length, 0);
  assert(!logs.some((l) => l.includes("stays held")));

  // Positive control: the same hold with no claim is reported once.
  const open = makeStore();
  const openEvents: Events = [];
  assertEquals(await heal(open, minutes(31), openEvents), false);
  assertEquals(openEvents.length, 1);
  assertEquals(openEvents[0]!.action, "held_no_record");
});

Deno.test("#5996 - a record-less hold whose issue is closed is reported with no resume", async () => {
  const s = makeStore();
  s.issue.state = "CLOSED";
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(s.comments, []);
  assertEquals(readied(s), false);
  assertEquals(events.length, 1);
  assertEquals(events[0]!.action, "held_no_record");
  const next = String(
    (events[0]!.details as Record<string, unknown>).nextAction,
  );
  assertStringIncludes(next, "is closed");
  assertStringIncludes(next, "#8409");
});

Deno.test("#5996 - a record-less hold on a branch that names no issue is reported with no resume", async () => {
  const s = makeStore();
  s.pr.headRefName = "feature-no-issue";
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(events.length, 1);
  assertEquals(events[0]!.action, "held_no_record");
  assertStringIncludes(
    String((events[0]!.details as Record<string, unknown>).nextAction),
    "names no issue",
  );
  assertEquals(
    s.calls.some((c) => c[0] === "issue" && c[1] === "view"),
    false,
  );
});

Deno.test("#5996 - a record-less hold on a closed issue with a declared blocker reports no blocker resume", async () => {
  const s = makeStore();
  s.issue.state = "CLOSED";
  s.issue.body = "Depends on #321";
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(events.length, 1);
  const d = events[0]!.details as Record<string, unknown>;
  const next = String(d.nextAction);
  assert(next.startsWith("none:"));
  assert(!next.includes("its blockers"));
  assertEquals(d.blockers, ["#321"]);
});

Deno.test("#5996 - a record-less hold on a branch that names no issue with a PR-body blocker reports no blocker resume", async () => {
  const s = makeStore();
  s.pr.headRefName = "feature-no-issue";
  s.pr.body =
    `${DRAFT_CONTINUATION_MARKER}\n\nPart of #8409\n\nDepends on #321`;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(events.length, 1);
  const d = events[0]!.details as Record<string, unknown>;
  const next = String(d.nextAction);
  assert(next.startsWith("none:"));
  assert(!next.includes("its blockers"));
  assertEquals(d.blockers, ["#321"]);
});

Deno.test("#5996 - a record-less hold whose issue read lacks assignees is logged and not reported", async () => {
  const s = makeStore();
  delete (s.issue as { assignees?: unknown }).assignees;
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assertEquals(events.length, 0);
  assertStringIncludes(logs.join("\n"), "no assignees");
});

Deno.test("#5996 - a record-less hold whose issue read lacks state is logged and not reported", async () => {
  const s = makeStore();
  delete (s.issue as { state?: unknown }).state;
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertEquals(events.length, 0);
  assertStringIncludes(logs.join("\n"), "state field");

  // Positive control: the same fixture with state CLOSED is reported.
  const closed = makeStore();
  closed.issue.state = "CLOSED";
  const closedEvents: Events = [];
  assertEquals(await heal(closed, minutes(31), closedEvents), false);
  assertEquals(closedEvents.length, 1);
  assertEquals(closedEvents[0]!.action, "held_no_record");
  assert(
    String((closedEvents[0]!.details as Record<string, unknown>).nextAction)
      .startsWith("none:"),
  );
});

Deno.test("#5996 - a record-less hold reports blockers declared in its issue body", async () => {
  const s = makeStore();
  s.issue.body =
    "Depends on #321\n\nBlocked by stSoftwareAU/GRQ-AutoTrader#7000";
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assertEquals(events.length, 1);
  assertEquals(
    (events[0]!.details as Record<string, unknown>).blockers,
    ["#321", "stSoftwareAU/GRQ-AutoTrader#7000"],
  );

  // De-duplicated case-insensitively, PR body refs first.
  const d = makeStore();
  d.pr.body =
    `${DRAFT_CONTINUATION_MARKER}\n\nPart of #8409\n\nDepends on #321`;
  d.issue.body = "depends on #321\n\nBlocked by #5";
  const dEvents: Events = [];
  assertEquals(await heal(d, minutes(31), dEvents), false);
  assertEquals(
    (dEvents[0]!.details as Record<string, unknown>).blockers,
    ["#321", "#5"],
  );
});

Deno.test("#5996 - a record-less hold whose issue read fails is logged and not reported", async () => {
  const s = makeStore();
  s.issueReadError = "HTTP 502";
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assertEquals(events.length, 0);
  assertStringIncludes(logs.join("\n"), "HTTP 502");
});

Deno.test("#5996 - a record-less hold reports its declared blockers in its resume condition", async () => {
  const s = makeStore();
  s.pr.body = `${DRAFT_CONTINUATION_MARKER}\n\nPart of #8409\n\n` +
    "Depends on stSoftwareAU/GRQ-AutoTrader#7000\nBlocked by #12\n\n" +
    "An example: `Depends on #99`.";
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assertEquals(events.length, 1);
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.blockers, ["stSoftwareAU/GRQ-AutoTrader#7000", "#12"]);
  const next = String(d.nextAction);
  assertStringIncludes(next, "stSoftwareAU/GRQ-AutoTrader#7000");
  assertStringIncludes(next, "#12");
  assertStringIncludes(next, "completion run");
  assert(!next.includes("#99"));
  const log = logs.join("\n");
  assertStringIncludes(log, "#12");
  assertStringIncludes(log, "stSoftwareAU/GRQ-AutoTrader#7000");
});

Deno.test("#5996 - a record-less hold without createdAt reports an unknown age", async () => {
  const s = makeStore();
  delete (s.pr as { createdAt?: string }).createdAt;
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assertEquals((events[0]!.details as Record<string, unknown>).ageHours, null);
  assertStringIncludes(logs.join("\n"), "age unknownh");
});

Deno.test("#5996 - a record-less hold with an unparseable createdAt reports an unknown age, not 0", async () => {
  const s = makeStore();
  s.pr.createdAt = "not-a-date";
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.ageHours, null);
  assertEquals(d.createdAt, null);
  assertStringIncludes(logs.join("\n"), "age unknownh");
});

Deno.test("#5996 - a marker hold with no Part of line is reported without one and stays a draft", async () => {
  const s = makeStore();
  s.pr.headRefName = "issue-7464-security-rollout";
  s.pr.body = `${DRAFT_CONTINUATION_MARKER}\n\nWork continues.`;
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), [], logs), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  const held = logs.join("\n");
  assertStringIncludes(held, "held");
  assertStringIncludes(held, "resume condition");
  assert(!held.includes("Part of"));
});

Deno.test("#5996 - a record by a non-fleet author is untrusted", async () => {
  const s = makeStore();
  seedRecord(s, {}, "someone-else");
  assertEquals(await heal(s, minutes(31), []), false);
  assert(s.pr.isDraft);
});

Deno.test("#5996 - a live claim on the issue blocks a due record", async () => {
  const s = makeStore();
  seedRecord(s);
  s.issue.assignees = [{ login: "VibeCoderST" }];
  assertEquals(await heal(s, minutes(31), []), false);
  assert(s.pr.isDraft);
});

Deno.test("#5996 - an unreadable comments read stays held", async () => {
  const s = makeStore();
  seedRecord(s);
  s.commentsThrow = true;
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), [], logs), false);
  assert(s.pr.isDraft);
  assert(logs.some((l) => l.includes("#5996")));
});

Deno.test("#5996 - changes requested keeps a due record held and counts no attempt", async () => {
  const s = makeStore();
  seedRecord(s);
  s.reviewDecision = "CHANGES_REQUESTED";
  const before = s.comments[0]!.body;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertEquals(s.autoMerge, []);
  assertEquals(s.comments[0]!.body, before);
  assertEquals(latest(s)?.attempts, 1);
  assertEquals(latest(s)?.status, "pending");
  assertEquals(events.length, 1);
  assertStringIncludes(
    String(events[0]!.reason),
    "review requests changes",
  );
  const details = events[0]!.details as Record<string, unknown>;
  assertStringIncludes(String(details.nextAction), "requested review changes");
});

Deno.test("#5996 - a live needs-human label holds a due record and counts no attempt", async () => {
  for (const name of ["needs-human", "Needs-Human"]) {
    const s = makeStore();
    seedRecord(s);
    s.reviewDecision = "APPROVED";
    s.labels = [{ name: "bug" }, { name }];
    const before = s.comments[0]!.body;
    const events: Events = [];
    const logs: string[] = [];
    assertEquals(await heal(s, minutes(31), events, logs), false, name);
    assert(s.pr.isDraft, name);
    assertEquals(readied(s), false, name);
    assertEquals(s.autoMerge, [], name);
    assertEquals(s.comments[0]!.body, before, name);
    assertEquals(latest(s)?.attempts, 1, name);
    assertEquals(events.length, 1, name);
    assertStringIncludes(String(events[0]!.reason), "needs-human label");
    const details = events[0]!.details as Record<string, unknown>;
    assertStringIncludes(String(details.nextAction), "removes the needs-human");
    assert(logs.some((l) => l.includes("held by the needs-human label")));
  }
  // Allowed control: the same record with the label removed converges.
  const s = makeStore();
  seedRecord(s);
  s.reviewDecision = "APPROVED";
  s.labels = [{ name: "bug" }];
  assertEquals(await heal(s, minutes(31), []), true);
  assertEquals(s.pr.isDraft, false);
});

Deno.test("#5996 - a review read without a labels array stays a draft", async () => {
  const s = makeStore();
  seedRecord(s);
  (s as { labels: unknown }).labels = null;
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertStringIncludes(String(events[0]?.reason), "review decision unreadable");
});

Deno.test("#5996 - an approved or review-required draft converges as before", async () => {
  for (const reviewDecision of ["APPROVED", "REVIEW_REQUIRED"]) {
    const s = makeStore();
    seedRecord(s);
    s.reviewDecision = reviewDecision;
    assertEquals(await heal(s, minutes(31), []), true, reviewDecision);
    assertEquals(s.pr.isDraft, false, reviewDecision);
    assertEquals(latest(s)?.status, "promoted", reviewDecision);
  }
});

Deno.test("#5996 - an unreadable or key-less review decision stays a draft, is logged and reported", async () => {
  const unreadableReason =
    "PR #9001 ready promotion held: review decision unreadable";

  const thrown = makeStore();
  seedRecord(thrown);
  thrown.reviewReadError = "HTTP 502";
  const throwLogs: string[] = [];
  const throwEvents: Events = [];
  assertEquals(await heal(thrown, minutes(31), throwEvents, throwLogs), false);
  assert(thrown.pr.isDraft);
  assertEquals(readied(thrown), false);
  const throwLine = throwLogs.find((l) => l.includes("review decision"));
  assert(throwLine !== undefined);
  assertStringIncludes(throwLine, "HTTP 502");
  assertEquals(throwEvents.length, 1);
  assertEquals(throwEvents[0]!.reason, unreadableReason);
  // Issue #5996: the unreadable read counts a bounded failed attempt.
  assertEquals(latest(thrown)?.attempts, 2);
  assertEquals(latest(thrown)?.status, "pending");
  assertEquals(latest(thrown)?.nextAfter, "2026-12-17T01:31:00.000Z");
  const throwBody = thrown.comments.at(-1)!.body;
  assertStringIncludes(throwBody, "review-decision read");
  assertStringIncludes(throwBody, "HTTP 502");
  assert(!throwBody.includes("`gh pr ready` failed"));
  assertStringIncludes(
    String((throwEvents[0]!.details as Record<string, unknown>).nextAction),
    "sweep retries after",
  );

  const keyless = makeStore();
  seedRecord(keyless);
  keyless.reviewOmitKey = true;
  const keylessLogs: string[] = [];
  const keylessEvents: Events = [];
  assertEquals(
    await heal(keyless, minutes(31), keylessEvents, keylessLogs),
    false,
  );
  assert(keyless.pr.isDraft);
  assertEquals(readied(keyless), false);
  assert(keylessLogs.some((l) => l.includes("review decision")));
  assert(keylessLogs.some((l) => l.includes("reviewDecision")));
  assertEquals(keylessEvents.length, 1);
  assertEquals(keylessEvents[0]!.reason, unreadableReason);
  assertEquals(latest(keyless)?.attempts, 2);
});

Deno.test("#5996 - an unreadable review read whose record write fails is logged, reported and counts no attempt", async () => {
  const s = makeStore();
  seedRecord(s);
  s.reviewReadError = "HTTP 502";
  s.patchFail = "HTTP 503";
  const logs: string[] = [];
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertEquals(latest(s)?.attempts, 1);
  const line = logs.find((l) =>
    l.includes("could not record the unreadable review read")
  );
  assert(line !== undefined);
  assertStringIncludes(line, "HTTP 503");
  assertEquals(events.length, 1);
  assertEquals(
    events[0]!.reason,
    "PR #9001 ready promotion held: review decision unreadable",
  );
  assertStringIncludes(
    String((events[0]!.details as Record<string, unknown>).nextAction),
    "re-reads the review decision on its next pass",
  );

  // Positive control: once the record write succeeds the attempt counts.
  s.patchFail = null;
  assertEquals(await heal(s, minutes(31), [], []), false);
  assertEquals(latest(s)?.attempts, 2);
});

Deno.test("#5996 - an unreadable review read is bounded by the attempt limit", async () => {
  const s = makeStore();
  seedRecord(s, { attempts: 5 });
  s.reviewReadError = "HTTP 502";
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assertEquals(latest(s)?.status, "exhausted");
  assertEquals(latest(s)?.attempts, 6);
  assertStringIncludes(
    String((events.at(-1)!.details as Record<string, unknown>).nextAction),
    "sweep stopped",
  );
  // The bound, not the error, stops the next pass.
  s.reviewReadError = null;
  assertEquals(await heal(s, minutes(31 + 24 * 60), events), false);
  assert(s.pr.isDraft);
  assertEquals(readied(s), false);
  assertEquals(
    s.calls.filter((c) => c.includes("reviewDecision,labels")).length,
    1,
  );
});

Deno.test("#5996 - a review read that recovers after an unreadable attempt converges", async () => {
  const s = makeStore();
  seedRecord(s);
  s.reviewReadError = "HTTP 502";
  assertEquals(await heal(s, minutes(31), []), false);
  s.reviewReadError = null;
  const reads = () =>
    s.calls.filter((c) => c.includes("reviewDecision,labels")).length;
  const before = reads();
  assertEquals(await heal(s, minutes(31), []), false);
  assertEquals(reads(), before);
  assertEquals(await heal(s, minutes(92), []), true);
  assertEquals(s.pr.isDraft, false);
  assertEquals(latest(s)?.status, "promoted");
});

const CLOSED_NEXT_ACTION =
  "none: its issue #8409 is closed, so no completion run will retry the promotion";
const NO_ISSUE_NEXT_ACTION =
  "none: its head branch names no issue, so no completion run can retry the promotion";

Deno.test("#5996 - a live claim or closed issue returns before any review read, even with changes requested", async () => {
  const cases: {
    setup: (s: Store) => void;
    check: (s: Store, events: Events, before: string) => void;
  }[] = [
    {
      setup: (s) => {
        s.issue.assignees = [{ login: "VibeCoderST" }];
      },
      check: (_s, events) => assertEquals(events, []),
    },
    {
      setup: (s) => {
        s.issue.state = "CLOSED";
      },
      check: (s, events, before) => {
        assertEquals(events.length, 1);
        assertEquals(events[0]!.module, "draft_promotion");
        assertEquals(events[0]!.action, "ready_retry");
        const d = events[0]!.details as Record<string, unknown>;
        assertEquals(d.nextAction, CLOSED_NEXT_ACTION);
        assertEquals(d.repo, REPO);
        assertEquals(s.comments.at(-1)!.body, before);
        assertEquals(readied(s), false);
      },
    },
  ];
  for (const c of cases) {
    const s = makeStore();
    seedRecord(s);
    s.reviewDecision = "CHANGES_REQUESTED";
    c.setup(s);
    const before = s.comments.at(-1)!.body;
    const logs: string[] = [];
    const events: Events = [];
    assertEquals(await heal(s, minutes(31), events, logs), false);
    assert(s.pr.isDraft);
    c.check(s, events, before);
    assertEquals(logs.filter((l) => l.includes("review")), []);
    assertEquals(
      s.calls.some((c) => c.some((a) => a.includes("reviewDecision"))),
      false,
    );
  }
});

Deno.test("#5996 - a due record on a branch that names no issue is reported and counts no attempt", async () => {
  const s = makeStore();
  seedRecord(s);
  s.pr.headRefName = "feature/no-issue";
  const before = s.comments.at(-1)!.body;
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assert(s.pr.isDraft);
  assertEquals(s.calls.some((c) => c[0] === "issue" && c[1] === "view"), false);
  assertEquals(events.length, 1);
  assertEquals(events[0]!.module, "draft_promotion");
  assertEquals(events[0]!.action, "ready_retry");
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.nextAction, NO_ISSUE_NEXT_ACTION);
  assertEquals(d.repo, REPO);
  assertEquals(s.comments.at(-1)!.body, before);
  assertEquals(readied(s), false);
  assertEquals(
    s.calls.some((c) => c.some((a) => a.includes("reviewDecision"))),
    false,
  );
  assertStringIncludes(logs.join("\n"), "names no issue");
});

Deno.test("#5996 - a waiting record with a closed issue is unchanged: logged as waiting, no event, no issue read", async () => {
  const s = makeStore();
  seedRecord(s);
  s.issue.state = "CLOSED";
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(10), events, logs), false);
  assertEquals(events, []);
  assertStringIncludes(logs.join("\n"), "waiting");
  assertEquals(s.calls.some((c) => c[0] === "issue" && c[1] === "view"), false);
});

Deno.test("#5996 - a record-less open hold checks each blocker's state and keeps unreadable ones", async () => {
  const s = makeStore();
  s.pr.body = `${DRAFT_CONTINUATION_MARKER}\n\nPart of #8409\n\nDepends on #12`;
  s.issue.body =
    "Blocked by stSoftwareAU/GRQ-AutoTrader#7000\n\nDepends on #13";
  s.blockerStates = {
    "#12": "CLOSED",
    "#13": "error",
    "stSoftwareAU/GRQ-AutoTrader#7000": "OPEN",
  };
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  assertEquals(events.length, 1);
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.blockers, ["stSoftwareAU/GRQ-AutoTrader#7000", "#13"]);
  assertEquals(d.closedBlockers, ["#12"]);
  const next = String(d.nextAction);
  assertStringIncludes(next, "stSoftwareAU/GRQ-AutoTrader#7000");
  assertStringIncludes(next, "#13");
  assert(!next.includes("#12"));
  const log = logs.join("\n");
  assertStringIncludes(log, "#13");
  assertStringIncludes(log, "HTTP 502");
  assertStringIncludes(log, "closed blockers: #12");

  // Positive control: every blocker closed leaves none and the plain resume.
  const c = makeStore();
  c.pr.body = s.pr.body;
  c.issue.body = s.issue.body;
  c.blockerStates = {
    "#12": "CLOSED",
    "#13": "MERGED",
    "stSoftwareAU/GRQ-AutoTrader#7000": "closed",
  };
  const cEvents: Events = [];
  const cLogs: string[] = [];
  assertEquals(await heal(c, minutes(31), cEvents, cLogs), false);
  const cd = cEvents[0]!.details as Record<string, unknown>;
  assertEquals(cd.blockers, []);
  assertEquals(cd.closedBlockers, [
    "#12",
    "stSoftwareAU/GRQ-AutoTrader#7000",
    "#13",
  ]);
  const cLog = cLogs.join("\n");
  assertStringIncludes(cLog, "no open blocker");
  assert(!cLog.includes("no declared blocker"));
  assertEquals(
    cd.nextAction,
    "a completion run of its issue records a ready promotion for its head",
  );
});

Deno.test("#5996 - a blocker read with no state is kept as a blocker", async () => {
  const s = makeStore();
  s.issue.body = "Depends on #13";
  s.blockerStates = { "#13": "nostate" };
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.blockers, ["#13"]);
  assertEquals(d.closedBlockers, []);
  assertEquals(
    logs.some((l) => l.includes("#13") && l.includes("no string state")),
    true,
  );
});

Deno.test("#5996 - a blocker with an unrecognised state is kept as a blocker", async () => {
  const s = makeStore();
  s.issue.body = "Depends on #13\n\nDepends on #14";
  s.blockerStates = { "#13": "UNKNOWN", "#14": "CLOSED" };
  const events: Events = [];
  const logs: string[] = [];
  assertEquals(await heal(s, minutes(31), events, logs), false);
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.blockers, ["#13"]);
  assertEquals(d.closedBlockers, ["#14"]);
  assertEquals(
    logs.some((l) => l.includes("#13") && l.includes("UNKNOWN")),
    true,
  );
});

Deno.test("#5996 - a closed-issue record-less hold reads no blocker state", async () => {
  const s = makeStore();
  s.issue.state = "CLOSED";
  s.issue.body = "Depends on #321";
  s.blockerStates = { "#321": "CLOSED" };
  const events: Events = [];
  assertEquals(await heal(s, minutes(31), events), false);
  assertEquals(
    s.calls.filter((c) =>
      c[0] === "issue" && c[1] === "view" && !c.includes("state,assignees,body")
    )
      .length,
    0,
  );
  const d = events[0]!.details as Record<string, unknown>;
  assertEquals(d.blockers, ["#321"]);
  assertEquals(d.closedBlockers, []);
});

/**
 * Drive sweepAutoMerge with the real hook and the production `enableAutoMerge`
 * over the fake store. The store records what GitHub held when the
 * `gh pr merge --auto` request reached it.
 */
async function sweepOver(s: Store) {
  resetAnnouncedDraftsForTest();
  const gh = fakeGh(s);
  const options: SweepAutoMergeOptions = {
    repos: [REPO],
    isRepoAllowed: () => true,
    fleetAuthors: FLEET,
    listOpenPrs: () =>
      Promise.resolve([
        {
          number: PR,
          headRefName: s.pr.headRefName,
          baseRefName: "main",
          isDraft: s.pr.isDraft,
        },
      ]),
    prLiveState: () =>
      Promise.resolve(
        { open: true, mergeable: "MERGEABLE" } as PrLiveStateReading,
      ),
    updateBranchFn: () => Promise.resolve({ ok: true, value: undefined }),
    isMergeQueueBase: () => Promise.resolve(false),
    checkBaseIntegrity: () =>
      Promise.resolve({ action: "proceed" as const, disarmed: false }),
    attemptMerge: (repo, pr) =>
      enableAutoMerge({
        repo,
        prNumber: pr.number,
        headRefName: pr.headRefName,
        baseRefName: "main",
        fleetAuthors: FLEET,
        ghCommandFn: gh,
        isBaseProtectedFn: () => Promise.resolve(true),
        isBaseStrictFn: () => Promise.resolve(true),
        log: () => {},
        maxRetries: 0,
      }),
    readyOrphanedDraft: (repo, pr) =>
      readyOrphanedDraftPr({
        repo,
        prNumber: pr.number,
        headRefName: pr.headRefName,
        gh,
        fleetAuthors: FLEET,
        log: () => {},
        sleep: async () => {},
        now: () => minutes(31),
        emitEvent: () => Promise.resolve(true),
      }),
    recordOutcome: () => {},
    invalidateOpenPrCache: () => Promise.resolve(),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  const result = await sweepAutoMerge(options);
  assert(result.ok);
}

Deno.test("#5996 - sweep arms a recorded draft only after it was readied and CI started", async () => {
  const s = makeStore();
  seedRecord(s);
  await sweepOver(s);
  assertEquals(s.autoMerge, [{ head: SHA_A, isDraft: false, freshCiRuns: 1 }]);
  assertEquals(latest(s)?.status, "promoted");
});

Deno.test("#5996 - sweep arms without bypassing required checks or rerunning the stale draft run", async () => {
  const s = makeStore();
  seedRecord(s);
  // The draft-state run on the head is red, as a stale draft gate would be.
  s.checkRuns[SHA_A] = [{ id: 1, conclusion: "failure" }];
  await sweepOver(s);
  assertEquals(
    s.autoMerge.map((a) => [a.head, a.isDraft]),
    [[SHA_A, false]],
  );
  const merges = s.calls.filter((c) => c[0] === "pr" && c[1] === "merge");
  assertEquals(merges.length, 1);
  // Arming is GitHub auto-merge, which still waits for the required checks:
  // no admin override and no immediate merge.
  assert(merges[0]!.includes("--auto"));
  assert(!merges[0]!.includes("--admin"));
  // The stale draft-state run is never re-run or repaired: CI comes only from
  // the fresh ready-for-review run on the same head.
  assertEquals(
    s.calls.filter((c) =>
      c[0] === "run" || c.join(" ").includes("rerun") ||
      c.join(" ").includes("rerequest")
    ),
    [],
  );
  assertEquals(
    s.checkRuns[SHA_A]!.map((r) => r.conclusion),
    ["failure", null],
  );
});

Deno.test("#5996 - a stale red draft-state run is not fresh CI, so the sweep does not arm", async () => {
  const s = makeStore();
  seedRecord(s);
  s.checkRuns[SHA_A] = [{ id: 1, conclusion: "failure" }];
  s.ciDelayReads = Infinity;
  await sweepOver(s);
  // Readied, but no ready-for-review run registered: the pre-existing red
  // draft-state run never counts as the fresh CI arming waits for.
  assertEquals(s.pr.isDraft, false);
  assertEquals(s.autoMerge, []);
  assertEquals(
    s.calls.filter((c) => c[0] === "run" || c.join(" ").includes("rerun")),
    [],
  );
});

Deno.test("#5996 - sweep arms once delayed ready-for-review CI registers", async () => {
  const s = makeStore();
  seedRecord(s);
  s.ciDelayReads = 3;
  await sweepOver(s);
  assertEquals(s.autoMerge, [{ head: SHA_A, isDraft: false, freshCiRuns: 1 }]);
});

Deno.test("#5996 - sweep does not arm a readied draft whose CI never registers", async () => {
  const s = makeStore();
  seedRecord(s);
  s.ciDelayReads = Infinity;
  await sweepOver(s);
  assertEquals(s.pr.isDraft, false);
  assertEquals(s.autoMerge, []);
});

Deno.test("#5996 - sweep does not arm a recorded draft whose record head is stale", async () => {
  const s = makeStore();
  seedRecord(s);
  s.pr.headRefOid = SHA_B;
  await sweepOver(s);
  assert(s.pr.isDraft);
  assertEquals(s.autoMerge, []);
});

Deno.test("#5996 - sweep does not arm a draft another party readies between the reads, before its CI registers", async () => {
  const s = makeStore();
  seedRecord(s);
  s.isDraftViewQueue = [false];
  s.ciDelayReads = Infinity;
  await sweepOver(s);
  // Only the draft's skipped checks exist, so there is no CI to wait on.
  assertEquals(freshRuns(s, SHA_A), 0);
  assertEquals(s.autoMerge, []);
  assertEquals(latest(s)?.attempts, 1);
});

Deno.test("#5996 - sweep does not arm a draft readied between the reads while its head moved", async () => {
  const s = makeStore();
  seedRecord(s);
  s.isDraftViewQueue = [false];
  s.headViewQueue = [SHA_B];
  s.ciDelayReads = Infinity;
  const before = s.comments[0]!.body;
  await sweepOver(s);
  assertEquals(s.autoMerge, []);
  assertEquals(s.comments[0]!.body, before);
});
