/**
 * Tests for the claim-point review hold in merge_conflict_drain.ts (Issue #5697).
 *
 * The drain used to resolve a conflicting PR even when GitHub reported
 * `CHANGES_REQUESTED` on it. The review repair answers that change request by
 * merging the base and pushing its fixes in one commit, so a merge-only push
 * from the drain reran CI and sent the reviewer back over findings nobody had
 * touched. These tests drive the real drain with fakes and pin the hold: the
 * hold is consulted only for a change request, a held PR is skipped as
 * `open-change-request` rather than deferred, and the loop goes on to the next
 * PR.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  type ConflictDrainOptions,
  drainConflictingPrs,
} from "../lib/merge_conflict_drain.ts";
import type { ConflictDeferralState } from "../lib/merge_conflict_deferrals.ts";
import type {
  ConflictingPr,
  ConflictPrDecision,
} from "../lib/pr_merge_conflict_scan.ts";
import type { PrLiveStateReading } from "../lib/pr_live_state.ts";
import type { LogContext, Logger } from "../types.ts";

const HEAD = "2222222222222222222222222222222222222222";
/** Message prefix of a per-PR decision record (Issue #1109). */
const DECISION_PREFIX = "merge_conflict_decision=";

/** An open PR GitHub reports `CHANGES_REQUESTED` on, still conflicting. */
const SENT_BACK: PrLiveStateReading = {
  open: true,
  mergeable: "CONFLICTING",
  changesRequested: true,
};
/** An open PR with no change request, still conflicting. */
const OPEN_CONFLICTING: PrLiveStateReading = {
  open: true,
  mergeable: "CONFLICTING",
};

interface LogEntry {
  level: "info" | "warn" | "error" | "debug";
  message: string;
  context?: LogContext;
}

interface RecordingLogger extends Logger {
  entries: LogEntry[];
}

/** A logger that keeps what it was told, with its level, so it can be asserted. */
function makeRecordingLogger(): RecordingLogger {
  const entries: LogEntry[] = [];
  const capture =
    (level: LogEntry["level"]) => (message: string, context?: LogContext) => {
      entries.push({ level, message, ...(context ? { context } : {}) });
    };
  return {
    entries,
    info: capture("info"),
    warn: capture("warn"),
    error: capture("error"),
    debug: capture("debug"),
    security: () => {},
    skipReason: () => {},
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
}

function pr(prNumber: number): ConflictingPr {
  return {
    repo: "org/alpha",
    prNumber,
    branchName: `issue-${prNumber}-branch`,
    baseBranch: "main",
    attemptCount: 0,
    disruptedCount: 0,
  };
}

/**
 * A queue that honours the exclusion set, the way `findConflictingPr` does:
 * it hands back the first PR the cycle has not already taken.
 */
function queueFinder(
  queue: readonly ConflictingPr[],
): ConflictDrainOptions["findNext"] {
  return (exclude) =>
    Promise.resolve(
      queue.find((p) => !exclude.has(`${p.repo}#${p.prNumber}`)) ?? null,
    );
}

const alwaysLease = () => ({ release: () => {} });

Deno.test("review hold - a held PR is skipped and the drain goes on to the next PR", async () => {
  const leased: number[] = [];
  const resolved: number[] = [];
  const holdsAsked: number[] = [];
  const result = await drainConflictingPrs({
    logger: makeRecordingLogger(),
    findNext: queueFinder([pr(1), pr(2)]),
    prLiveState: (conflict) =>
      Promise.resolve(conflict.prNumber === 1 ? SENT_BACK : OPEN_CONFLICTING),
    reviewHold: (conflict) => {
      holdsAsked.push(conflict.prNumber);
      return Promise.resolve({
        held: true,
        headSha: HEAD,
        reviewIds: [101, 102],
      });
    },
    acquireLease: (conflict) => {
      leased.push(conflict.prNumber);
      return { release: () => {} };
    },
    resolve: (conflict) => {
      resolved.push(conflict.prNumber);
      return Promise.resolve({ processed: true, merged: true });
    },
  });

  assertEquals(holdsAsked, [1], "the hold is asked about the sent-back PR");
  assertEquals(leased, [2], "no lease is taken for the held PR");
  assertEquals(resolved, [2], "no resolution starts for the held PR");
  assertEquals(result.decisions, [
    {
      repo: "org/alpha",
      prNumber: 1,
      outcome: "skipped",
      reason: {
        kind: "open-change-request",
        headSha: HEAD,
        reviewIds: [101, 102],
      },
    },
    { repo: "org/alpha", prNumber: 2, outcome: "attempted" },
  ]);
  assertEquals(result.taken, 2);
  assertEquals(result.merged, 1);
  assertEquals(result.stopReason, "queue-empty");
});

Deno.test("review hold - a PR the hold does not hold is resolved as before", async () => {
  const leased: number[] = [];
  const resolved: number[] = [];
  const holdsAsked: number[] = [];
  const result = await drainConflictingPrs({
    logger: makeRecordingLogger(),
    findNext: queueFinder([pr(1)]),
    prLiveState: () => Promise.resolve(SENT_BACK),
    reviewHold: (conflict) => {
      holdsAsked.push(conflict.prNumber);
      return Promise.resolve({ held: false });
    },
    acquireLease: (conflict) => {
      leased.push(conflict.prNumber);
      return { release: () => {} };
    },
    resolve: (conflict) => {
      resolved.push(conflict.prNumber);
      return Promise.resolve({ processed: true, merged: true });
    },
  });

  assertEquals(holdsAsked, [1]);
  assertEquals(leased, [1], "the lease is taken once the hold declines");
  assertEquals(resolved, [1], "the conflict is resolved as it always was");
  assertEquals(result.decisions, [
    { repo: "org/alpha", prNumber: 1, outcome: "attempted" },
  ]);
  assertEquals(result.merged, 1);
});

Deno.test("review hold - a PR with no change request never consults the hold", async () => {
  const holdsAsked: number[] = [];
  const resolved: number[] = [];
  const result = await drainConflictingPrs({
    logger: makeRecordingLogger(),
    findNext: queueFinder([pr(1)]),
    prLiveState: () => Promise.resolve(OPEN_CONFLICTING),
    reviewHold: (conflict) => {
      holdsAsked.push(conflict.prNumber);
      return Promise.resolve({ held: true, headSha: HEAD, reviewIds: [7] });
    },
    acquireLease: alwaysLease,
    resolve: (conflict) => {
      resolved.push(conflict.prNumber);
      return Promise.resolve({ processed: true, merged: true });
    },
  });

  assertEquals(
    holdsAsked,
    [],
    "reviewHold is consulted only for changesRequested",
  );
  assertEquals(resolved, [1]);
  assertEquals(result.decisions, [
    { repo: "org/alpha", prNumber: 1, outcome: "attempted" },
  ]);
});

Deno.test("review hold - the held skip is recorded through the logger at info", async () => {
  const log = makeRecordingLogger();
  const result = await drainConflictingPrs({
    logger: log,
    findNext: queueFinder([pr(1), pr(2)]),
    prLiveState: (conflict) =>
      Promise.resolve(conflict.prNumber === 1 ? SENT_BACK : OPEN_CONFLICTING),
    reviewHold: () =>
      Promise.resolve({ held: true, headSha: HEAD, reviewIds: [101, 102] }),
    acquireLease: alwaysLease,
    resolve: () => Promise.resolve({ processed: true, merged: true }),
  });

  const skipRecords = log.entries.filter((e) =>
    e.message.startsWith(DECISION_PREFIX) && e.context?.prNumber === 1
  );
  assertEquals(skipRecords.length, 1, "one decision record for the held PR");
  const [record] = skipRecords;
  assertEquals(record?.context?.reason, "open-change-request");
  assertEquals(record?.context?.headSha, HEAD);
  assertEquals(record?.context?.reviewIds, "101,102");
  // A held PR is still queued and labelled, so it is logged as a decision the
  // operator sees at info, not as a debug line.
  assertEquals(record?.level, "info");

  const decision: ConflictPrDecision | undefined = result.decisions.find((d) =>
    d.prNumber === 1
  );
  assertEquals(decision?.outcome, "skipped");
});

Deno.test("review hold - a held PR does not count as a deferral", async () => {
  // The cursor the drain persists. Held in memory, so a deferral would show.
  const saved: ConflictDeferralState[] = [];
  const result = await drainConflictingPrs({
    logger: makeRecordingLogger(),
    findNext: queueFinder([pr(1), pr(2)]),
    prLiveState: (conflict) =>
      Promise.resolve(conflict.prNumber === 1 ? SENT_BACK : OPEN_CONFLICTING),
    reviewHold: () =>
      Promise.resolve({ held: true, headSha: HEAD, reviewIds: [101] }),
    acquireLease: alwaysLease,
    resolve: () => Promise.resolve({ processed: true, merged: true }),
    deferrals: {
      load: () => Promise.resolve(new Map()),
      save: (state) => {
        saved.push(new Map(state));
        return Promise.resolve();
      },
    },
  });

  assertEquals(result.deferred, 0, "a hold is not a repo-leased deferral");
  assertEquals(result.maxDeferralStreak, 0, "no deferral streak is counted");
  assertEquals(result.deferralNotices, 0);
  assertEquals(result.leftBehind, 0);
  assert(saved.length > 0, "the cursor is saved at the end of the pass");
  assertEquals(
    saved.at(-1)?.has("org/alpha#1"),
    false,
    "the held PR has no entry in the deferral cursor",
  );
});
