/**
 * Tests for self_heal_events.ts — structured events log + summary (Issue #1497).
 */

import { assert, assertEquals } from "@std/assert";
import {
  DEFAULT_SUMMARY_RECENT_LIMIT,
  emitSelfHealEvent,
  emitSelfHealEventAuto,
  eventsLogPath,
  formatSummary,
  SELF_HEAL_EVENTS_FILENAME,
  setSelfHealEventsWorkDir,
  summariseSelfHealEvents,
} from "../lib/self_heal_events.ts";
import {
  DEFAULT_LOG_MAX_ROTATIONS,
  rotateAllLogs,
} from "../lib/log_rotation.ts";
import { stripComments } from "../lib/parallel_unsafe_test_manifest.ts";

async function makeTmp(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "self_heal_events_" });
}

Deno.test("self_heal_events - emit appends a JSON line and creates logs dir", async () => {
  const workDir = await makeTmp();
  try {
    const ok = await emitSelfHealEvent({
      module: "disk_space",
      action: "threshold_cleanup",
      reason: "usage 92% >= 90%",
      result: "ok",
      bytesReclaimed: 1024,
    }, { workDir });
    assertEquals(ok, true);

    const path = eventsLogPath(workDir);
    const content = await Deno.readTextFile(path);
    const parsed = JSON.parse(content.trim());
    assertEquals(parsed.module, "disk_space");
    assertEquals(parsed.action, "threshold_cleanup");
    assertEquals(parsed.reason, "usage 92% >= 90%");
    assertEquals(parsed.result, "ok");
    assertEquals(parsed.bytesReclaimed, 1024);
    assert(typeof parsed.timestamp === "string" && parsed.timestamp.length > 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - multiple emits append one line each", async () => {
  const workDir = await makeTmp();
  try {
    for (let i = 0; i < 3; i++) {
      await emitSelfHealEvent({
        module: "branch_cleanup",
        action: "merged_branch_delete",
        reason: `run ${i}`,
        result: "ok",
      }, { workDir });
    }

    const content = await Deno.readTextFile(eventsLogPath(workDir));
    const lines = content.trim().split("\n");
    assertEquals(lines.length, 3);
    for (const line of lines) JSON.parse(line); // All parse
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - empty workDir returns false without throwing", async () => {
  const ok = await emitSelfHealEvent({
    module: "x",
    action: "y",
    reason: "z",
    result: "ok",
  }, { workDir: "" });
  assertEquals(ok, false);
});

Deno.test("self_heal_events - summary of missing file returns empty", async () => {
  const workDir = await makeTmp();
  try {
    const summary = await summariseSelfHealEvents({ workDir });
    assertEquals(summary.totalEvents, 0);
    assertEquals(summary.perModule.length, 0);
    assertEquals(summary.totalBytesReclaimed, 0);
    assertEquals(summary.recent.length, 0);
    assertEquals(summary.malformedLines, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - summary of empty file returns empty", async () => {
  const workDir = await makeTmp();
  try {
    await Deno.mkdir(`${workDir}/logs`, { recursive: true });
    await Deno.writeTextFile(eventsLogPath(workDir), "");
    const summary = await summariseSelfHealEvents({ workDir });
    assertEquals(summary.totalEvents, 0);
    assertEquals(summary.perModule.length, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - summary counts per module and sums bytes", async () => {
  const workDir = await makeTmp();
  try {
    const now = new Date("2026-04-22T00:00:00Z");
    // disk_space x 2, branch_cleanup x 1
    await emitSelfHealEvent({
      module: "disk_space",
      action: "deno_cache",
      reason: "tier 1",
      result: "ok",
      bytesReclaimed: 1024,
      timestamp: now.toISOString(),
    }, { workDir });
    await emitSelfHealEvent({
      module: "disk_space",
      action: "npm_cache",
      reason: "tier 2",
      result: "ok",
      bytesReclaimed: 2048,
      timestamp: new Date(now.getTime() + 1000).toISOString(),
    }, { workDir });
    await emitSelfHealEvent({
      module: "branch_cleanup",
      action: "merged_branch_delete",
      reason: "PR merged",
      result: "ok",
      timestamp: new Date(now.getTime() + 2000).toISOString(),
    }, { workDir });

    const summary = await summariseSelfHealEvents({
      workDir,
      now: () => new Date(now.getTime() + 5000),
    });
    assertEquals(summary.totalEvents, 3);
    assertEquals(summary.totalBytesReclaimed, 3072);

    const disk = summary.perModule.find((m) => m.module === "disk_space");
    assert(disk);
    assertEquals(disk.eventCount, 2);
    assertEquals(disk.bytesReclaimed, 3072);

    const branch = summary.perModule.find((m) => m.module === "branch_cleanup");
    assert(branch);
    assertEquals(branch.eventCount, 1);
    assertEquals(branch.bytesReclaimed, 0);

    // per-module sorted by descending count
    assertEquals(summary.perModule[0]!.module, "disk_space");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - summary filters events outside window", async () => {
  const workDir = await makeTmp();
  try {
    const now = new Date("2026-04-22T00:00:00Z");
    // One event 10 days ago (outside 7-day window), one today (inside).
    const tenDaysAgo = new Date(now.getTime() - 10 * 86400_000).toISOString();
    const today = now.toISOString();
    await emitSelfHealEvent({
      module: "crash_cleanup",
      action: "old",
      reason: "long ago",
      result: "ok",
      timestamp: tenDaysAgo,
    }, { workDir });
    await emitSelfHealEvent({
      module: "crash_cleanup",
      action: "recent",
      reason: "today",
      result: "ok",
      timestamp: today,
    }, { workDir });

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 7,
      now: () => now,
    });
    assertEquals(summary.totalEvents, 1);
    assertEquals(summary.perModule[0]!.eventCount, 1);
    assertEquals(summary.recent[0]!.action, "recent");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - summary tolerates malformed lines", async () => {
  const workDir = await makeTmp();
  try {
    await Deno.mkdir(`${workDir}/logs`, { recursive: true });
    const path = eventsLogPath(workDir);
    const good = JSON.stringify({
      timestamp: new Date().toISOString(),
      module: "session_compaction",
      action: "soft",
      reason: "size over budget",
      result: "ok",
    });
    const bad1 = "{not json";
    const bad2 = JSON.stringify({ foo: "missing required fields" });
    const bad3 = JSON.stringify({
      timestamp: new Date().toISOString(),
      module: "x",
      action: "y",
      reason: "z",
      result: "not-a-valid-result",
    });
    await Deno.writeTextFile(
      path,
      `${good}\n${bad1}\n${bad2}\n${bad3}\n\n`,
    );

    const summary = await summariseSelfHealEvents({ workDir, windowDays: 0 });
    assertEquals(summary.totalEvents, 1);
    assertEquals(summary.malformedLines, 3);
    assertEquals(summary.perModule[0]!.module, "session_compaction");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - summary recent is newest-first and bounded", async () => {
  const workDir = await makeTmp();
  try {
    const base = new Date("2026-04-22T00:00:00Z").getTime();
    const count = DEFAULT_SUMMARY_RECENT_LIMIT + 5;
    for (let i = 0; i < count; i++) {
      await emitSelfHealEvent({
        module: "git_state_recovery",
        action: "abort_merge",
        reason: `event ${i}`,
        result: "ok",
        timestamp: new Date(base + i * 1000).toISOString(),
      }, { workDir });
    }

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      recentLimit: DEFAULT_SUMMARY_RECENT_LIMIT,
    });
    assertEquals(summary.totalEvents, count);
    assertEquals(summary.recent.length, DEFAULT_SUMMARY_RECENT_LIMIT);
    // Newest first
    assertEquals(summary.recent[0]!.reason, `event ${count - 1}`);
    assertEquals(
      summary.recent[DEFAULT_SUMMARY_RECENT_LIMIT - 1]!.reason,
      `event ${count - DEFAULT_SUMMARY_RECENT_LIMIT}`,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - formatSummary produces readable text", async () => {
  const workDir = await makeTmp();
  try {
    await emitSelfHealEvent({
      module: "disk_space",
      action: "deno_cache",
      reason: "tier 1",
      result: "ok",
      bytesReclaimed: 512,
    }, { workDir });

    const summary = await summariseSelfHealEvents({ workDir, windowDays: 0 });
    const text = formatSummary(summary);
    assert(text.includes("Self-healing summary"));
    assert(text.includes("Total events: 1"));
    assert(text.includes("disk_space"));
    assert(text.includes("512 bytes"));
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - events log is rotated by rotateAllLogs", async () => {
  const workDir = await makeTmp();
  try {
    const logDir = `${workDir}/logs`;
    await Deno.mkdir(logDir, { recursive: true });
    const path = `${logDir}/${SELF_HEAL_EVENTS_FILENAME}`;
    // 2 MB of content; threshold is 1 MB so it should rotate.
    const chunk = "x".repeat(1024);
    const content = chunk.repeat(2 * 1024);
    await Deno.writeTextFile(path, content);

    const result = await rotateAllLogs(logDir, { maxSizeMb: 1 });
    assert(
      result.rotatedCount >= 1,
      `expected at least 1 rotation, got ${result.rotatedCount}`,
    );

    // self-heal.jsonl should have moved to self-heal.jsonl.1
    const rotated = await Deno.stat(`${path}.1`);
    assert(rotated.isFile);
    // Original file should be gone (or empty) after rotation
    try {
      const after = await Deno.stat(path);
      // If it exists it must be empty — rotateLogFile only renames, so it
      // should be absent in practice.
      assertEquals(after.size, 0);
    } catch {
      // expected: renamed away
    }
    // DEFAULT_LOG_MAX_ROTATIONS sanity
    assert(DEFAULT_LOG_MAX_ROTATIONS >= 1);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// The sink requires explicit wiring (Issue #4250)
// ---------------------------------------------------------------------------

Deno.test("emitSelfHealEventAuto - emits nothing without production wiring (Issue #4250)", async () => {
  // ~350 fabricated entries reached the operator's real self-heal.jsonl
  // because the sink fell back to WORK_DIR, then HOME — leaking was
  // opt-out. A test that forgets to sandbox must now emit nothing.
  const dir = await Deno.makeTempDir({ prefix: "self_heal_unwired_" });
  setSelfHealEventsWorkDir(undefined);
  try {
    const ok = await emitSelfHealEventAuto({
      module: "test",
      action: "should_not_write",
      reason: "unwired sink",
      result: "ok",
    });
    assertEquals(ok, false, "an unwired sink must refuse to emit");
    assertEquals([...Deno.readDirSync(dir)], [], "no file may appear");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("self_heal_events - the sink reads no environment variable at all (Issue #4250, Issue #966)", async () => {
  // The half of #4250 the test above used to carry by setting WORK_DIR and
  // HOME on the process and watching nothing appear under them. Naming two
  // variables only ever caught those two, and the mutation raced every
  // other worker in the process — which is why this module was in the
  // serial pass. The invariant is stronger and cheaper stated directly:
  // this module resolves its sink from its parameters and its explicit
  // wiring, and consults the environment for nothing whatsoever. Re-adding
  // any fallback — WORK_DIR, HOME, XDG_STATE_HOME, anything — fails here.
  const source = stripComments(
    await Deno.readTextFile(
      new URL("../lib/self_heal_events.ts", import.meta.url),
    ),
  );
  assertEquals(
    source.includes("Deno.env"),
    false,
    "self_heal_events.ts must not read the process environment",
  );
});

Deno.test("emitSelfHealEventAuto - the production wiring supplies the sink (Issue #4250)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "self_heal_wired_" });
  try {
    setSelfHealEventsWorkDir(dir);
    const ok = await emitSelfHealEventAuto({
      module: "test",
      action: "wired_write",
      reason: "explicit wiring",
      result: "ok",
    });
    assertEquals(ok, true);
    const contents = await Deno.readTextFile(`${dir}/logs/self-heal.jsonl`);
    assertEquals(contents.includes("wired_write"), true);
  } finally {
    setSelfHealEventsWorkDir(undefined);
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("emitSelfHealEventAuto - an explicit override still wins unwired (Issue #4250)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "self_heal_override_" });
  try {
    setSelfHealEventsWorkDir(undefined);
    const ok = await emitSelfHealEventAuto({
      module: "test",
      action: "override_write",
      reason: "explicit dir",
      result: "ok",
    }, dir);
    assertEquals(ok, true);
    const contents = await Deno.readTextFile(`${dir}/logs/self-heal.jsonl`);
    assertEquals(contents.includes("override_write"), true);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Stranded drafts (Issue #5996)
// ---------------------------------------------------------------------------

Deno.test("self_heal_events - a held draft logged on every pass is listed once with its latest age and next action (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    const base = new Date("2026-04-22T00:00:00Z").getTime();
    const passes = [
      { ageHours: 10, nextAction: "older pass" },
      { ageHours: 11, nextAction: "middle pass" },
      { ageHours: 12.5, nextAction: "wait for issue #101 to close" },
    ];
    for (const [i, pass] of passes.entries()) {
      await emitSelfHealEvent({
        module: "draft_promotion",
        action: "held_no_record",
        reason: "draft has no fleet-authored promotion record",
        result: "skipped",
        timestamp: new Date(base + i * 3600_000).toISOString(),
        details: {
          repo: "acme/widgets",
          prNumber: 42,
          partOf: 101,
          ageHours: pass.ageHours,
          blockers: [],
          nextAction: pass.nextAction,
        },
      }, { workDir });
    }

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T03:00:00Z"),
    });
    assertEquals(summary.strandedDrafts.length, 1);
    const draft = summary.strandedDrafts[0]!;
    assertEquals(draft.repo, "acme/widgets");
    assertEquals(draft.prNumber, 42);
    assertEquals(draft.action, "held_no_record");
    assertEquals(draft.ageHours, 12.5);
    assertEquals(draft.nextAction, "wait for issue #101 to close");
    assertEquals(draft.lastSeen, "2026-04-22T02:00:00.000Z");

    const text = formatSummary(summary);
    assert(text.includes("Stranded drafts (1):"), text);
    assert(
      text.includes(
        "acme/widgets#42 held_no_record age 12.5h — draft has no fleet-authored promotion record; next action: wait for issue #101 to close",
      ),
      text,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - a ready_retry PR later promoted is not listed while a still-failing PR is (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    const base = new Date("2026-04-22T00:00:00Z").getTime();
    const retry = (
      prNumber: number,
      result: "ok" | "failed",
      minutes: number,
    ) =>
      emitSelfHealEvent({
        module: "draft_promotion",
        action: "ready_retry",
        reason: "gh pr ready failed",
        result,
        timestamp: new Date(base + minutes * 60_000).toISOString(),
        details: {
          prNumber,
          head: "abc123",
          attempts: 1,
          since: "2026-04-22T00:00:00Z",
          ageHours: 3,
          cause: "gh pr ready failed",
          nextAfter: "2026-04-22T01:00:00Z",
          nextAction: "retry ready",
        },
      }, { workDir });
    // PR 7: failed, then promoted (control: must not be listed).
    await retry(7, "failed", 0);
    await retry(7, "ok", 5);
    // PR 8: failed, then failed again (control: must be listed).
    await retry(8, "failed", 0);
    await retry(8, "failed", 5);

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date(base + 60 * 60_000),
    });
    assertEquals(summary.strandedDrafts.map((d) => d.prNumber), [8]);
    assertEquals(summary.strandedDrafts[0]!.repo, null);
    assertEquals(summary.strandedDrafts[0]!.action, "ready_retry");

    const text = formatSummary(summary);
    assert(
      text.includes(
        "#8 ready_retry age 3h — gh pr ready failed; next action: retry ready",
      ),
      text,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - the same PR number in two repos is listed separately (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    await emitSelfHealEvent({
      module: "draft_promotion",
      action: "held_no_record",
      reason: "no record",
      result: "skipped",
      timestamp: "2026-04-22T00:00:00.000Z",
      details: {
        repo: "acme/widgets",
        prNumber: 9,
        ageHours: 5,
        nextAction: "wait",
      },
    }, { workDir });
    await emitSelfHealEvent({
      module: "draft_promotion",
      action: "held_no_record",
      reason: "no record",
      result: "skipped",
      timestamp: "2026-04-22T00:00:00.000Z",
      details: {
        repo: "acme/gadgets",
        prNumber: 9,
        ageHours: 6,
        nextAction: "none",
      },
    }, { workDir });

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T01:00:00Z"),
    });
    assertEquals(summary.strandedDrafts.length, 2);
    // Older draft (larger ageHours) first.
    assertEquals(
      summary.strandedDrafts.map((d) => `${d.repo}#${d.prNumber}`),
      ["acme/gadgets#9", "acme/widgets#9"],
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - non-draft_promotion events are not stranded drafts and no section prints when none (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    await emitSelfHealEvent({
      module: "branch_cleanup",
      action: "merged_branch_delete",
      reason: "PR merged",
      result: "failed",
      details: { repo: "acme/widgets", prNumber: 3 },
    }, { workDir });

    const summary = await summariseSelfHealEvents({ workDir, windowDays: 0 });
    assertEquals(summary.strandedDrafts, []);
    assertEquals(formatSummary(summary).includes("Stranded drafts"), false);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - a held draft later promoted is not stranded, but one whose later retry fails is (Issue #5996)", async () => {
  const runCase = async (result: "ok" | "failed") => {
    const workDir = await makeTmp();
    try {
      await emitSelfHealEvent({
        module: "draft_promotion",
        action: "held_no_record",
        reason: "draft has no fleet-authored promotion record",
        result: "skipped",
        timestamp: "2026-04-22T00:00:00.000Z",
        details: {
          repo: "stSoftwareAU/GRQ-AutoTrader",
          prNumber: 8797,
          ageHours: 4,
          nextAction: "wait",
        },
      }, { workDir });
      await emitSelfHealEvent({
        module: "draft_promotion",
        action: "ready_retry",
        reason: "gh pr ready failed",
        result,
        timestamp: "2026-04-22T01:00:00.000Z",
        details: { repo: "stSoftwareAU/GRQ-AutoTrader", prNumber: 8797 },
      }, { workDir });
      return await summariseSelfHealEvents({
        workDir,
        windowDays: 0,
        now: () => new Date("2026-04-22T02:00:00Z"),
      });
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  };

  // Promoted later: the same PR is no longer stranded.
  const promoted = await runCase("ok");
  assertEquals(promoted.strandedDrafts, []);

  // Retry failed later: still stranded, listed once under the retry's action.
  const stillFailing = await runCase("failed");
  assertEquals(stillFailing.strandedDrafts.length, 1);
  const draft = stillFailing.strandedDrafts[0]!;
  assertEquals(draft.repo, "stSoftwareAU/GRQ-AutoTrader");
  assertEquals(draft.prNumber, 8797);
  assertEquals(draft.action, "ready_retry");
});

type DraftSpec = {
  action: string;
  result: "ok" | "failed" | "skipped";
  timestamp: string;
  repo?: string;
};

/** Emit draft_promotion events for PR 8755 (old shape when no repo) and summarise. */
async function summariseDraftPr8755(specs: DraftSpec[]) {
  const workDir = await makeTmp();
  try {
    for (const spec of specs) {
      await emitSelfHealEvent({
        module: "draft_promotion",
        action: spec.action,
        reason: "gh pr ready failed",
        result: spec.result,
        timestamp: spec.timestamp,
        details: {
          ...(spec.repo ? { repo: spec.repo } : {}),
          prNumber: 8755,
          ageHours: 3,
          nextAction: "retry ready",
        },
      }, { workDir });
    }
    return await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T03:00:00Z"),
    });
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

Deno.test("self_heal_events - a repo-less ready_retry older than a repo-keyed ok is superseded (Issue #5996)", async () => {
  // Events written before details.repo existed carry no repo.
  const summary = await summariseDraftPr8755([
    {
      action: "ready_retry",
      result: "failed",
      timestamp: "2026-04-22T00:00:00.000Z",
    },
    {
      action: "ready_retry",
      result: "ok",
      timestamp: "2026-04-22T01:00:00.000Z",
      repo: "stSoftwareAU/GRQ-AutoTrader",
    },
  ]);
  assertEquals(summary.strandedDrafts, []);
});

Deno.test("self_heal_events - a repo-keyed draft superseded by a newer repo-less ok is not stranded (Issue #5996)", async () => {
  const summary = await summariseDraftPr8755([
    {
      action: "held_no_record",
      result: "skipped",
      timestamp: "2026-04-22T00:00:00.000Z",
      repo: "stSoftwareAU/GRQ-AutoTrader",
    },
    {
      action: "ready_retry",
      result: "ok",
      timestamp: "2026-04-22T01:00:00.000Z",
    },
  ]);
  assertEquals(summary.strandedDrafts, []);
});

Deno.test("self_heal_events - a newer repo-less failure keeps the repo and replaces the repo-keyed event (Issue #5996)", async () => {
  const summary = await summariseDraftPr8755([
    {
      action: "held_no_record",
      result: "skipped",
      timestamp: "2026-04-22T00:00:00.000Z",
      repo: "stSoftwareAU/GRQ-AutoTrader",
    },
    {
      action: "ready_retry",
      result: "failed",
      timestamp: "2026-04-22T01:00:00.000Z",
    },
  ]);
  assertEquals(summary.strandedDrafts.length, 1);
  const draft = summary.strandedDrafts[0]!;
  assertEquals(draft.repo, "stSoftwareAU/GRQ-AutoTrader");
  assertEquals(draft.prNumber, 8755);
  assertEquals(draft.action, "ready_retry");
});

Deno.test("self_heal_events - a stranded draft whose latest event is over 24 hours old is not listed (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    const now = new Date("2026-04-22T12:00:00Z");
    const hoursBefore = (hours: number) =>
      new Date(now.getTime() - hours * 3600_000).toISOString();
    await emitSelfHealEvent({
      module: "draft_promotion",
      action: "held_no_record",
      reason: "no record",
      result: "skipped",
      timestamp: hoursBefore(25),
      details: {
        repo: "acme/widgets",
        prNumber: 31,
        ageHours: 1,
        nextAction: "wait",
      },
    }, { workDir });
    await emitSelfHealEvent({
      module: "draft_promotion",
      action: "held_no_record",
      reason: "no record",
      result: "skipped",
      timestamp: hoursBefore(23),
      details: {
        repo: "acme/widgets",
        prNumber: 32,
        ageHours: 1,
        nextAction: "wait",
      },
    }, { workDir });

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => now,
    });
    assertEquals(summary.strandedDrafts.map((d) => d.prNumber), [32]);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - a draft_promotion event whose prNumber is a string or zero is not listed (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    for (const prNumber of ["12", 0, 5]) {
      await emitSelfHealEvent({
        module: "draft_promotion",
        action: "held_no_record",
        reason: "no record",
        result: "skipped",
        timestamp: "2026-04-22T00:00:00.000Z",
        details: {
          repo: "acme/widgets",
          prNumber,
          ageHours: 1,
          nextAction: "wait",
        },
      }, { workDir });
    }

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T01:00:00Z"),
    });
    // Only the valid numeric PR 5 (the control) is listed.
    assertEquals(summary.strandedDrafts.map((d) => d.prNumber), [5]);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - stranded drafts sort by age descending, null age last, newest first on ties (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    const draft = (
      prNumber: number,
      timestamp: string,
      ageHours?: number,
    ) =>
      emitSelfHealEvent({
        module: "draft_promotion",
        action: "held_no_record",
        reason: "no record",
        result: "skipped",
        timestamp,
        details: {
          repo: "acme/widgets",
          prNumber,
          ...(ageHours === undefined ? {} : { ageHours }),
          nextAction: "wait",
        },
      }, { workDir });
    await draft(21, "2026-04-22T00:00:00.000Z", 30);
    await draft(22, "2026-04-22T00:00:00.000Z");
    await draft(23, "2026-04-22T00:00:00.000Z", 5);
    await draft(24, "2026-04-22T01:00:00.000Z", 5);

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T02:00:00Z"),
    });
    assertEquals(
      summary.strandedDrafts.map((d) => d.prNumber),
      [21, 24, 23, 22],
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("self_heal_events - formatSummary prints age unknown and next action unknown when the event recorded neither (Issue #5996)", async () => {
  const workDir = await makeTmp();
  try {
    await emitSelfHealEvent({
      module: "draft_promotion",
      action: "held_no_record",
      reason: "no record",
      result: "skipped",
      timestamp: "2026-04-22T00:00:00.000Z",
      details: { repo: "acme/widgets", prNumber: 77 },
    }, { workDir });

    const summary = await summariseSelfHealEvents({
      workDir,
      windowDays: 0,
      now: () => new Date("2026-04-22T01:00:00Z"),
    });
    const text = formatSummary(summary);
    assert(
      text.split("\n").includes(
        "    acme/widgets#77 held_no_record age unknown — no record; next action: unknown",
      ),
      text,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});
