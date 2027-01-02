/**
 * A fallback whose check failed then passed on the same tree has no
 * reproducible defect: nothing is filed, one private-safe incident is logged
 * (Issue #6334).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  fileMergeFallbackIssue,
  isUnreproducedFallback,
  MERGE_FALLBACK_TARGET_REPO,
  mergeFallbackCause,
  type MergeFallbackFiling,
} from "../lib/merge_fallback_issue.ts";
import {
  fallbackRun,
  fileFallbackFlag,
} from "../lib/milestone_fallback_flag.ts";
import {
  buildRollbackFailedComment,
  buildRollbackNotice,
} from "../lib/milestone_rollback_requeue.ts";
import {
  eventsLogPath,
  setSelfHealEventsWorkDir,
} from "../lib/self_heal_events.ts";
import {
  concludeConflictAttempt,
  type ConflictAttemptRecord,
  loadSyncStreaks,
  MILESTONE_REFUSAL_CEILING,
  milestoneSyncStreakPath,
  resetConflictLedgerOnSuccess,
  saveSyncStreaks,
  type SyncStreakEntry,
} from "../lib/milestone_sync_streak.ts";
import { escalateRepeatedRefusal } from "../lib/milestone_branch_sync.ts";
import {
  type MilestonePresyncDeps,
  presyncMilestoneBranch,
} from "../lib/milestone_presync.ts";
import { MilestoneConflictEscalation } from "../lib/milestone_conflict_triage.ts";
import type { MergeGateCause } from "../lib/milestone_merge_gate.ts";

const SOURCE = "acme/private-app";
const BRANCH = {
  milestoneBranch: "milestone/41-billing",
  defaultBranch: "Develop",
};
const FLAKY = "the check failed, then passed on the same tree";
const REFUSED = "refused 3 cycles in a row (the merge gate refused the " +
  `resolution (${FLAKY})) — climbing to the next rung`;
const UNVERIFIED = `the merge gate could not verify the merged tree (${FLAKY})`;
const DETERMINISTIC =
  "the merge gate refused the resolution (the repository's check failed)";

function record(reason: string, at: string): ConflictAttemptRecord {
  return {
    outcome: "failed",
    reason,
    at,
    host: "host-a",
    analysis: "- `src/secret/ledger.ts` — agent: rewrote #77",
  } as ConflictAttemptRecord;
}

const FLAKY_RUNS = [
  record(REFUSED, "2026-12-30T01:00:00.000Z"),
  record(UNVERIFIED, "2026-12-30T02:00:00.000Z"),
];

function fakeGh(listing = "[]") {
  const calls: string[][] = [];
  return {
    calls,
    gh: (args: string[]) => {
      calls.push(args);
      if (args[1] === "list") return Promise.resolve(listing);
      if (args[1] === "create") {
        return Promise.resolve(
          `https://github.com/${MERGE_FALLBACK_TARGET_REPO}/issues/5000\n`,
        );
      }
      return Promise.resolve("private\n");
    },
  };
}

function filer(gh: (args: string[]) => Promise<string>, warnings: string[]) {
  return (filing: MergeFallbackFiling) =>
    fileMergeFallbackIssue(filing, {
      gh,
      fleetAuthors: ["vibe-coder-bot"],
      ensureLabelExists: () =>
        Promise.resolve({ ok: true as const, value: undefined }),
      logger: {
        warn: (message: string) => warnings.push(message),
        info: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      } as never,
    });
}

function flag(
  runs: readonly ConflictAttemptRecord[],
  gh: (args: string[]) => Promise<string>,
  warnings: string[] = [],
  events: string[] = [],
) {
  return fileFallbackFlag({
    repo: SOURCE,
    branch: BRANCH,
    runs,
    outcome: { merged: true, reverted: [{ prNumber: 77 }] } as never,
    fallback: { behindBy: 9, conflictedFiles: ["src/secret/ledger.ts"] },
    fileMergeFallbackFn: filer(gh, warnings),
    log: () => undefined,
    emitSelfHealEvent: (event) => {
      events.push(event.action);
      return Promise.resolve(true);
    },
  });
}

async function withEventsDir(
  fn: (read: () => Promise<string[]>, path: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  setSelfHealEventsWorkDir(dir);
  try {
    await fn(async () => {
      try {
        return (await Deno.readTextFile(eventsLogPath(dir))).trim().split("\n");
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return [];
        throw error;
      }
    }, eventsLogPath(dir));
  } finally {
    setSelfHealEventsWorkDir(undefined);
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("all-intermittent fallback - no gh call, one private-safe incident (Issue #6334)", async () => {
  await withEventsDir(async (read) => {
    const { gh, calls } = fakeGh();
    const events: string[] = [];
    assertEquals(await flag(FLAKY_RUNS, gh, [], events), "diagnostics");
    assertEquals(calls, []);
    assertEquals(events, [], "nothing was flagged");
    const lines = await read();
    assertEquals(lines.length, 1);
    const logged = JSON.parse(lines[0]!);
    assertEquals(logged.module, "merge_fallback");
    assertEquals(logged.action, "unreproduced_fallback");
    assertEquals(logged.result, "skipped");
    assertEquals(logged.details.kind, "milestone");
    assertEquals(logged.details.hosts, ["host-a", "host-a"]);
    assertEquals(logged.details.concludedAt, [
      FLAKY_RUNS[0]!.at,
      FLAKY_RUNS[1]!.at,
    ]);
    assertEquals(logged.details.behindBy, 9);
    assertStringIncludes(logged.details.cause, FLAKY);
    // The wall-clock timestamp's digits may contain "77" by chance.
    const { timestamp, ...published } = logged;
    assert(!Number.isNaN(Date.parse(timestamp)));
    const text = JSON.stringify(published);
    for (
      const secret of ["acme", "private-app", "billing", "ledger", "#77", "77"]
    ) {
      assert(!text.includes(secret), `the incident names ${secret}`);
    }
  });
});

Deno.test("unreproduced fallback - deduplicated, and a later one never reaches GitHub (Issue #6334)", async () => {
  await withEventsDir(async (read, path) => {
    const title = `Merge fallback: the merge gate could not verify the ` +
      `merged tree (${FLAKY})`;
    const { gh, calls } = fakeGh(JSON.stringify([
      { number: 1, title, state: "OPEN", author: { login: "vibe-coder-bot" } },
      {
        number: 2,
        title,
        state: "CLOSED",
        author: { login: "vibe-coder-bot" },
      },
    ]));
    await flag(FLAKY_RUNS, gh);
    await Deno.writeTextFile(path, "not json\n", { append: true });
    await flag(FLAKY_RUNS, gh);
    assertEquals((await read()).length, 2, "one incident and the junk line");
    assertEquals(
      await flag([record(REFUSED, "2026-12-31T01:00:00.000Z")], gh),
      "diagnostics",
    );
    assertEquals((await read()).length, 3);
    assertEquals(calls, []);
  });
});

Deno.test("a deterministic or unproven fallback is still filed (Issue #6334)", async () => {
  const deterministic = record(DETERMINISTIC, "2026-12-30T03:00:00.000Z");
  const flaky = record(REFUSED, "2026-12-30T04:00:00.000Z");
  for (const runs of [[deterministic], [deterministic, flaky]]) {
    await withEventsDir(async (read) => {
      const { gh, calls } = fakeGh();
      assertEquals(await flag(runs, gh), 5000);
      const create = calls.find((c) => c[1] === "create")!;
      assertEquals(
        create[create.indexOf("--title") + 1],
        `Merge fallback: ${DETERMINISTIC}`,
      );
      assert(create.includes("bug") && create.includes("merge-fallback"));
      assertEquals(await read(), []);
    });
  }
  await withEventsDir(async () => {
    const { gh, calls } = fakeGh();
    assertEquals(await flag([flaky, deterministic], gh), 5000);
    const create = calls.find((c) => c[1] === "create")!;
    assertEquals(
      create[create.indexOf("--title") + 1],
      `Merge fallback: ${DETERMINISTIC}`,
    );
  });
});

Deno.test("a run with no conclusion, or an explicit cause, is filed (Issue #6334)", async () => {
  await withEventsDir(async (read) => {
    const flaky = fallbackRun(FLAKY_RUNS[0]!, 1);
    const target = {
      kind: "milestone" as const,
      repo: SOURCE,
      milestoneBranch: BRANCH.milestoneBranch,
    };
    for (
      const filing of [
        { target, runs: [flaky, { run: 2, host: "host-a" }] },
        { target, runs: [flaky], cause: "the ladder was exhausted" },
        { target, runs: [] },
      ]
    ) {
      const { gh, calls } = fakeGh();
      const filed = await filer(gh, [])(filing);
      assert(filed.ok);
      assertEquals(filed.value.diagnosticsOnly, undefined);
      assert(calls.some((c) => c[1] === "create"));
    }
    assertEquals(await read(), []);
  });
});

Deno.test("an unwritable log warns and still files nothing (Issue #6334)", async () => {
  const file = await Deno.makeTempFile();
  setSelfHealEventsWorkDir(file);
  try {
    const { gh, calls } = fakeGh();
    const warnings: string[] = [];
    assertEquals(await flag(FLAKY_RUNS, gh, warnings), "diagnostics");
    assertEquals(calls, []);
    assertEquals(warnings.length, 1);
    assertStringIncludes(warnings[0]!, "could not record");
    assertStringIncludes(warnings[0]!, FLAKY);
    assert(!warnings[0]!.includes("private-app"));
  } finally {
    setSelfHealEventsWorkDir(undefined);
    await Deno.remove(file);
  }
});

Deno.test("roll-back notices say why no issue was filed (Issue #6334)", () => {
  const notice = buildRollbackNotice({
    ...BRANCH,
    rollbacks: 1,
    attempts: 3,
    reverted: [],
    reopened: [],
    needsTrustedRelabel: [],
    flagIssue: "diagnostics",
  });
  const failed = buildRollbackFailedComment({
    ...BRANCH,
    reason: "revert conflicted",
    flagIssue: "diagnostics",
  });
  for (const body of [notice, failed]) {
    assertStringIncludes(body, "No `merge-fallback` issue was filed");
    assertStringIncludes(body, "no reproducible defect");
    assertStringIncludes(body, "self-heal log");
    assertStringIncludes(body, "nobody is asked for anything");
    assert(!body.includes("could not be filed"));
  }
});

Deno.test("a failed incident record warns with its redacted cause (Issue #6334)", async () => {
  const token = "ghp_" + "a1B2c3D4e5".repeat(4);
  const { gh, calls } = fakeGh();
  const warnings: string[] = [];
  const filed = await fileMergeFallbackIssue({
    target: {
      kind: "milestone",
      repo: SOURCE,
      milestoneBranch: BRANCH.milestoneBranch,
    },
    runs: [fallbackRun(FLAKY_RUNS[0]!, 1)],
  }, {
    gh,
    recordIncident: () =>
      Promise.reject(new Error(`EROFS: read-only log ${token}`)),
    logger: {
      warn: (message: string) => warnings.push(message),
    } as never,
  });
  assert(filed.ok);
  assertEquals(filed.value.diagnosticsOnly, true);
  assertEquals(calls, []);
  assertEquals(warnings.length, 1);
  assertStringIncludes(warnings[0]!, "EROFS: read-only log");
  assert(!warnings[0]!.includes("ghp_"));
});

Deno.test("hostile conclusion lines are not unreproduced (Issue #6334)", () => {
  const target = {
    kind: "milestone" as const,
    repo: SOURCE,
    milestoneBranch: BRANCH.milestoneBranch,
  };
  for (
    const analysis of [
      `Concluded \`x\` at ${"a".repeat(20_000)}`,
      "Concluded `x\n".repeat(5_000),
    ]
  ) {
    const event = { target, runs: [{ run: 1, analysis }] };
    assertEquals(isUnreproducedFallback(event), false);
    assert(!mergeFallbackCause(event).includes(FLAKY));
  }
});

// ---------------------------------------------------------------------------
// Refusals earlier in the streak count too (Issue #6334)
// ---------------------------------------------------------------------------

const INTERMITTENT = `the merge gate refused the resolution (${FLAKY})`;
const EMPTY: SyncStreakEntry = { count: 0, escalated: false };

/** One refused cycle, escalated and concluded as the sync passes do it. */
function refuse(entry: SyncStreakEntry, reason: string): SyncStreakEntry {
  const verdict = escalateRepeatedRefusal(
    { outcome: "not-charged", reason, refusal: true },
    entry.refusedCycles ?? 0,
    undefined,
    entry.refusalReasons,
  );
  return concludeConflictAttempt(
    entry,
    verdict.outcome,
    verdict.reason,
    undefined,
    Date.parse("2026-12-30T01:00:00.000Z"),
    {
      refusal: verdict.refusal === true,
      exhaust: verdict.exhaust === true,
    },
  );
}

/** Files the fallback for a ledger's spent runs; returns the created title. */
async function fileLedger(entry: SyncStreakEntry) {
  const { gh, calls } = fakeGh();
  let filed: unknown;
  let incidents = 0;
  await withEventsDir(async (read) => {
    filed = await flag(entry.failedAttempts ?? [], gh);
    incidents = (await read()).length;
  });
  const create = calls.find((c) => c[1] === "create");
  return {
    filed,
    incidents,
    title: create?.[create.indexOf("--title") + 1],
  };
}

const FILED_DETERMINISTIC = {
  filed: 5000,
  incidents: 0,
  title: `Merge fallback: ${DETERMINISTIC}`,
};

Deno.test("refusal streak - deterministic refusals then an intermittent one file the deterministic reason (Issue #6334)", async () => {
  let entry = EMPTY;
  for (let i = 0; i < MILESTONE_REFUSAL_CEILING; i++) {
    entry = refuse(entry, DETERMINISTIC);
  }
  entry = refuse(entry, INTERMITTENT);
  assertEquals(await fileLedger(entry), FILED_DETERMINISTIC);
});

Deno.test("refusal streak - one early deterministic refusal is enough to file (Issue #6334)", async () => {
  let entry = refuse(EMPTY, DETERMINISTIC);
  for (let i = 0; i < MILESTONE_REFUSAL_CEILING; i++) {
    entry = refuse(entry, INTERMITTENT);
  }
  assertEquals(await fileLedger(entry), FILED_DETERMINISTIC);
});

Deno.test("refusal streak - intermittent throughout stays diagnostics (Issue #6334)", async () => {
  let entry = EMPTY;
  for (let i = 0; i <= MILESTONE_REFUSAL_CEILING; i++) {
    entry = refuse(entry, INTERMITTENT);
  }
  assertEquals(await fileLedger(entry), {
    filed: "diagnostics",
    incidents: 1,
    title: undefined,
  });
});

Deno.test("refusal streak - an old ledger without reasons is filed, not treated as unreproduced (Issue #6334)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = milestoneSyncStreakPath(dir);
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        k: { ...EMPTY, refusedCycles: MILESTONE_REFUSAL_CEILING },
        bad: { ...EMPTY, refusedCycles: 1, refusalReasons: [1, "x"] },
      }),
    );
    const streaks = await loadSyncStreaks(path);
    assertEquals(streaks.bad?.refusalReasons, undefined);
    const filed = await fileLedger(refuse(streaks.k!, INTERMITTENT));
    assertEquals(filed, {
      filed: 5000,
      incidents: 0,
      title: "Merge fallback: the merge gate refused the resolution",
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("refusal streak - reasons are capped, persisted, and cleared with the streak (Issue #6334)", async () => {
  let entry = refuse(refuse(EMPTY, "a"), "b");
  const disrupted = concludeConflictAttempt(entry, "disrupted", "x");
  assertEquals(disrupted.refusalReasons, ["a", "b"]);
  const full = { ...entry, refusalReasons: ["a", "b", "c"] };
  assertEquals(
    concludeConflictAttempt(full, "not-charged", "d", undefined, 0, {
      refusal: true,
    }).refusalReasons,
    ["b", "c", "d"],
  );
  const dir = await Deno.makeTempDir();
  try {
    const path = milestoneSyncStreakPath(dir);
    await saveSyncStreaks(path, { k: entry });
    entry = (await loadSyncStreaks(path)).k!;
    assertEquals(entry.refusalReasons, ["a", "b"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  assertEquals(
    concludeConflictAttempt(entry, "failed", "x").refusalReasons,
    undefined,
  );
  assertEquals(
    resetConflictLedgerOnSuccess(entry).refusalReasons,
    undefined,
  );
});

Deno.test("presyncMilestoneBranch - deterministic refusals then an intermittent climb file a coding issue (Issue #6334)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const streakPath = milestoneSyncStreakPath(dir);
    let cause: MergeGateCause = "tree-check-failed";
    const deps: MilestonePresyncDeps = {
      countBehind: () => Promise.resolve({ ok: true as const, value: 4 }),
      defaultTipSha: () =>
        Promise.resolve({ ok: true as const, value: "e".repeat(40) }),
      milestoneTipSha: () =>
        Promise.resolve({ ok: true as const, value: "c".repeat(40) }),
      syncBranch: () =>
        Promise.resolve({
          ok: false as const,
          error: new MilestoneConflictEscalation(
            "every rung left it undecided",
            [],
            [],
            "e".repeat(40),
            "the gate said no",
            "c".repeat(40),
            undefined,
            cause,
          ),
        }),
      log: () => undefined,
    };
    const args = {
      repo: SOURCE,
      ...BRANCH,
      streakPath,
      grant: { agentAllowed: false },
      nowMs: Date.parse("2026-12-30T01:00:00.000Z"),
    };
    for (let i = 0; i < MILESTONE_REFUSAL_CEILING; i++) {
      await presyncMilestoneBranch(args, deps);
    }
    cause = "check-intermittent";
    await presyncMilestoneBranch(args, deps);
    const [entry] = Object.values(await loadSyncStreaks(streakPath));
    const filed = await fileLedger(entry!);
    assertEquals(filed, FILED_DETERMINISTIC);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
