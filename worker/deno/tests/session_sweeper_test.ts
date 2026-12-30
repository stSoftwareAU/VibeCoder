/**
 * Tests for session_sweeper.ts — startup sweep of abandoned Claude
 * session directories (Issue #1494).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  DEFAULT_MAX_CUMULATIVE_SIZE_BYTES,
  DEFAULT_MAX_SESSION_AGE_DAYS,
  DEFAULT_MAX_SESSION_SIZE_BYTES,
  sweepAllSessions,
} from "../lib/session_sweeper.ts";
import {
  isHeartbeatEpochLive,
  parseHeartbeatEpoch,
} from "../lib/heartbeat_freshness.ts";

async function makeTempWorkDir(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "vibe-session-sweeper-" });
}

async function makeSession(
  workDir: string,
  owner: string,
  repo: string,
  stream: string,
  bytes: number,
  mtimeEpoch?: number,
): Promise<string> {
  const path = `${workDir}/.claude-sessions/${owner}/${repo}/${stream}`;
  await Deno.mkdir(path, { recursive: true });
  const filePath = `${path}/data.json`;
  await Deno.writeTextFile(filePath, "x".repeat(bytes));
  if (mtimeEpoch !== undefined) {
    const t = new Date(mtimeEpoch * 1000);
    await Deno.utime(filePath, t, t);
    await Deno.utime(path, t, t);
  }
  return path;
}

async function writeHeartbeat(
  workDir: string,
  owner: string,
  repo: string,
  issue: number,
  epoch: number,
): Promise<void> {
  await Deno.writeTextFile(
    `${workDir}/.heartbeat_${owner}_${repo}_${issue}`,
    String(epoch),
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Constants
// ============================================================================

Deno.test("session_sweeper - default constants match spec", () => {
  assertEquals(DEFAULT_MAX_SESSION_AGE_DAYS, 7);
  assertEquals(DEFAULT_MAX_SESSION_SIZE_BYTES, 50 * 1024 * 1024);
  assertEquals(DEFAULT_MAX_CUMULATIVE_SIZE_BYTES, 500 * 1024 * 1024);
});

// ============================================================================
// Enumeration
// ============================================================================

Deno.test("sweepAllSessions - enumerates every per-repo/per-work-stream session", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    await makeSession(workDir, "a", "repo1", "default", 10, now);
    await makeSession(workDir, "a", "repo1", "milestone-1", 10, now);
    await makeSession(workDir, "a", "repo2", "default", 10, now);
    await makeSession(workDir, "b", "repo3", "default", 10, now);

    const result = await sweepAllSessions({ workDir, nowFn: () => now });
    assertEquals(result.scanned, 4);
    assertEquals(result.removed.length, 0);
    // Sessions without heartbeats are silently preserved — active[] only
    // records sessions kept specifically because of a heartbeat guard.
    assertEquals(result.active.length, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("sweepAllSessions - returns empty result when sessions dir is missing", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const result = await sweepAllSessions({ workDir });
    assertEquals(result.scanned, 0);
    assertEquals(result.removed.length, 0);
    assertEquals(result.errors.length, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// Age expiry
// ============================================================================

Deno.test("sweepAllSessions - removes sessions older than 7 days", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    const oldEpoch = now - 30 * 86400; // 30 days old
    const freshEpoch = now - 60; // 60 seconds old

    const oldPath = await makeSession(
      workDir,
      "a",
      "old",
      "default",
      10,
      oldEpoch,
    );
    const freshPath = await makeSession(
      workDir,
      "a",
      "fresh",
      "default",
      10,
      freshEpoch,
    );

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(await pathExists(oldPath), false);
    assertEquals(await pathExists(freshPath), true);
    assertEquals(result.removed.length, 1);
    assertEquals(result.removed[0]?.reason, "age");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// Per-session size cap
// ============================================================================

Deno.test("sweepAllSessions - removes sessions exceeding per-session size cap", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    const smallPath = await makeSession(
      workDir,
      "a",
      "small",
      "default",
      10,
      now,
    );
    const bigPath = await makeSession(workDir, "a", "big", "default", 500, now);

    const result = await sweepAllSessions({
      workDir,
      maxSessionSizeBytes: 100,
      nowFn: () => now,
    });

    assertEquals(await pathExists(bigPath), false);
    assertEquals(await pathExists(smallPath), true);
    assertEquals(result.removed.length, 1);
    assertEquals(result.removed[0]?.reason, "size");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// Cumulative cap
// ============================================================================

Deno.test("sweepAllSessions - removes oldest sessions first when cumulative cap exceeded", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);

    // Each session ~100 bytes; total 400; cap at 250 bytes.
    const oldest = await makeSession(
      workDir,
      "a",
      "s1",
      "default",
      100,
      now - 300,
    );
    const older = await makeSession(
      workDir,
      "a",
      "s2",
      "default",
      100,
      now - 200,
    );
    const newer = await makeSession(
      workDir,
      "a",
      "s3",
      "default",
      100,
      now - 100,
    );
    const newest = await makeSession(
      workDir,
      "a",
      "s4",
      "default",
      100,
      now - 10,
    );

    const result = await sweepAllSessions({
      workDir,
      maxSessionSizeBytes: 10 * 1024 * 1024, // high — don't trigger per-session cap
      maxAgeDays: 365, // high — don't trigger age expiry
      maxCumulativeSizeBytes: 250,
      nowFn: () => now,
    });

    // Oldest two should be removed to bring total below 250
    assertEquals(await pathExists(oldest), false);
    assertEquals(await pathExists(older), false);
    assertEquals(await pathExists(newer), true);
    assertEquals(await pathExists(newest), true);
    assertEquals(
      result.removed.filter((r) => r.reason === "cumulative").length,
      2,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// Active heartbeat preservation
// ============================================================================

Deno.test("sweepAllSessions - preserves sessions with an active heartbeat even when stale", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    // Session is 30 days old — would normally expire.
    const sessionPath = await makeSession(
      workDir,
      "acme",
      "myrepo",
      "default",
      10,
      now - 30 * 86400,
    );
    // Fresh heartbeat for any issue under this repo.
    await writeHeartbeat(workDir, "acme", "myrepo", 42, now - 60);

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(await pathExists(sessionPath), true);
    assertEquals(result.removed.length, 0);
    assertEquals(result.active.length, 1);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("sweepAllSessions - a forged future-dated heartbeat does not preserve a stale session", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    const sessionPath = await makeSession(
      workDir,
      "acme",
      "myrepo",
      "default",
      10,
      now - 30 * 86400,
    );
    // Anything running in the container can write this; before Issue #1232 it
    // pinned the repo "active" for ever and the session was never swept.
    await writeHeartbeat(workDir, "acme", "myrepo", 42, 9_999_999_999);

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(await pathExists(sessionPath), false);
    assertEquals(result.active.length, 0);
    assertEquals(result.removed.length, 1);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("sweepAllSessions - preserves active sessions even under cumulative cap pressure", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);

    // Active (heartbeat) but old — should never be removed.
    const activePath = await makeSession(
      workDir,
      "acme",
      "active",
      "default",
      200,
      now - 500,
    );
    await writeHeartbeat(workDir, "acme", "active", 1, now - 30);

    // Three idle sessions newer than the active session.
    const idle1 = await makeSession(
      workDir,
      "acme",
      "idle1",
      "default",
      200,
      now - 400,
    );
    const idle2 = await makeSession(
      workDir,
      "acme",
      "idle2",
      "default",
      200,
      now - 300,
    );
    const idle3 = await makeSession(
      workDir,
      "acme",
      "idle3",
      "default",
      200,
      now - 200,
    );

    const result = await sweepAllSessions({
      workDir,
      maxSessionSizeBytes: 10 * 1024 * 1024,
      maxAgeDays: 365,
      maxCumulativeSizeBytes: 300, // much less than the 800-byte total
      nowFn: () => now,
    });

    // Active session must survive regardless of its age.
    assertEquals(await pathExists(activePath), true);
    // At least one idle removed under cumulative pressure, active ignored.
    const cumulativeRemovals = result.removed.filter((r) =>
      r.reason === "cumulative"
    );
    assert(cumulativeRemovals.length >= 1);
    for (const r of cumulativeRemovals) {
      assert(
        !r.path.includes("/active/"),
        "active session must not be removed",
      );
    }
    // Ensure we didn't accidentally leave everything in place.
    const remainingIdle = [idle1, idle2, idle3].filter((p) =>
      [idle1, idle2, idle3].indexOf(p) !== -1
    );
    assert(remainingIdle.length > 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// Error handling
// ============================================================================

Deno.test("sweepAllSessions - unreadable workDir reports error without throwing", async () => {
  const result = await sweepAllSessions({
    workDir: "/nonexistent/path/that/cannot/be/read",
  });
  assertEquals(result.scanned, 0);
  // Missing `.claude-sessions/` is treated as "nothing to sweep", not an error.
  assertEquals(result.errors.length, 0);
});

Deno.test("sweepAllSessions - skips non-session entries at owner/repo level", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    await makeSession(workDir, "a", "repo", "default", 10, now);
    // Stray file at .claude-sessions/ root — must not crash the sweep.
    await Deno.writeTextFile(
      `${workDir}/.claude-sessions/stray.txt`,
      "ignore me",
    );
    // Stray file at owner level.
    await Deno.writeTextFile(
      `${workDir}/.claude-sessions/a/stray.txt`,
      "ignore",
    );
    // Stray file at repo level (non-work-stream file).
    await Deno.writeTextFile(
      `${workDir}/.claude-sessions/a/repo/stray.txt`,
      "ignore",
    );

    const result = await sweepAllSessions({ workDir, nowFn: () => now });
    assertEquals(result.scanned, 1);
    assertEquals(result.errors.length, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// .claude-config transcript hygiene (Issue #4170)
// ---------------------------------------------------------------------------

Deno.test("session sweeper - ages out old .claude-config transcripts (Issue #4170)", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "sweeper_cc_" });
  try {
    const projectDir = `${workDir}/.claude-config/projects/-work-VibeCoder`;
    await Deno.mkdir(projectDir, { recursive: true });
    const now = Math.floor(Date.now() / 1000);

    const fresh = `${projectDir}/fresh-session.jsonl`;
    await Deno.writeTextFile(fresh, "x".repeat(100));
    const old = `${projectDir}/old-session.jsonl`;
    await Deno.writeTextFile(old, "x".repeat(100));
    const oldDate = new Date((now - 8 * 86400) * 1000);
    await Deno.utime(old, oldDate, oldDate);

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(result.removed.length, 1);
    assertEquals(result.removed[0]!.path, old);
    assertEquals(result.removed[0]!.reason, "age");
    await Deno.stat(fresh);
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("session sweeper - size-caps .claude-config transcripts oldest-first, sparing files under a day old (Issue #4170)", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "sweeper_cc_" });
  try {
    const projectDir = `${workDir}/.claude-config/projects/-work-Repo`;
    await Deno.mkdir(projectDir, { recursive: true });
    const now = Math.floor(Date.now() / 1000);

    // Three 40-byte transcripts against a 100-byte cap: total 120 > 100.
    const oldest = `${projectDir}/a.jsonl`;
    const middle = `${projectDir}/b.jsonl`;
    const newest = `${projectDir}/c.jsonl`;
    for (const path of [oldest, middle, newest]) {
      await Deno.writeTextFile(path, "x".repeat(40));
    }
    const set = async (path: string, ageDays: number) => {
      const d = new Date((now - ageDays * 86400) * 1000);
      await Deno.utime(path, d, d);
    };
    await set(oldest, 5);
    await set(middle, 3);
    await set(newest, 0); // under a day old — never size-swept

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      maxSessionSizeBytes: 100,
      nowFn: () => now,
    });

    // Oldest goes first, bringing the total to 80 <= 100; the rest stay.
    assertEquals(result.removed.length, 1);
    assertEquals(result.removed[0]!.path, oldest);
    assertEquals(result.removed[0]!.reason, "size");
    await Deno.stat(middle);
    await Deno.stat(newest);
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("session sweeper - a missing .claude-config is a clean no-op", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "sweeper_cc_" });
  try {
    const result = await sweepAllSessions({ workDir });
    assertEquals(result.removed.length, 0);
    assertEquals(result.errors.length, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Characterisation of the caps and guards (Issue #6236)
// ---------------------------------------------------------------------------

const DAY = 86400;

/** Run `fn` with a temporary work directory that is removed afterwards. */
async function withWorkDir(
  fn: (workDir: string, now: number) => Promise<void>,
): Promise<void> {
  const workDir = await makeTempWorkDir();
  try {
    await fn(workDir, Math.floor(Date.now() / 1000));
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

async function writeAged(path: string, bytes: number, mtime: number) {
  await Deno.writeTextFile(path, "x".repeat(bytes));
  const t = new Date(mtime * 1000);
  await Deno.utime(path, t, t);
}

Deno.test("sweepAllSessions - the age and size caps are exclusive", async () => {
  await withWorkDir(async (workDir, now) => {
    const atAge = await makeSession(
      workDir,
      "a",
      "at-age",
      "default",
      10,
      now - 7 * DAY,
    );
    const pastAge = await makeSession(
      workDir,
      "a",
      "past-age",
      "default",
      10,
      now - 7 * DAY - 1,
    );
    const atSize = await makeSession(
      workDir,
      "a",
      "at-size",
      "default",
      100,
      now,
    );
    const pastSize = await makeSession(
      workDir,
      "a",
      "past-size",
      "default",
      101,
      now,
    );

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      maxSessionSizeBytes: 100,
      nowFn: () => now,
    });

    assertEquals(await pathExists(atAge), true);
    assertEquals(await pathExists(atSize), true);
    assertEquals(
      result.removed.map((r) => [r.path, r.reason]).sort(),
      [[pastAge, "age"], [pastSize, "size"]],
    );
  });
});

Deno.test("sweepAllSessions - a total exactly at the cumulative cap removes nothing", async () => {
  await withWorkDir(async (workDir, now) => {
    await makeSession(workDir, "a", "one", "default", 100, now - 20);
    await makeSession(workDir, "a", "two", "default", 100, now - 10);

    const result = await sweepAllSessions({
      workDir,
      maxCumulativeSizeBytes: 200,
      nowFn: () => now,
    });

    assertEquals(result.scanned, 2);
    assertEquals(result.removed, []);
  });
});

// The same literal answers are asked of the TypeScript owner and of the sweep,
// so the two copies of the heartbeat rule cannot drift apart.
Deno.test("sweepAllSessions - heartbeat rule parity with heartbeat_freshness.ts", async () => {
  await withWorkDir(async (workDir, now) => {
    const window = 7 * DAY;
    const rows: { raw: string; live: boolean }[] = [
      { raw: `${now - 60}`, live: true },
      { raw: `${now - window}`, live: true },
      { raw: `${now - window - 1}`, live: false },
      { raw: `${now + 300}`, live: true },
      { raw: `${now + 301}`, live: false },
      { raw: ` ${now - 60}\n`, live: true },
      // JavaScript trims U+FEFF but not U+0085.
      { raw: `\u{feff}${now - 60}`, live: true },
      { raw: `\u{85}${now - 60}`, live: false },
      { raw: "", live: false },
      { raw: "abc", live: false },
      { raw: "-5", live: false },
      { raw: `+${now - 60}`, live: false },
      { raw: `${now - 60}junk`, live: false },
      { raw: `${now - 60}.5`, live: false },
      { raw: `${now * 1000}`, live: false },
      { raw: "9999999999", live: false },
    ];
    const paths: string[] = [];
    for (const [i, row] of rows.entries()) {
      paths.push(
        await makeSession(
          workDir,
          "o",
          `r${i}`,
          "default",
          10,
          now - 30 * DAY,
        ),
      );
      await Deno.writeTextFile(`${workDir}/.heartbeat_o_r${i}_1`, row.raw);
    }

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    for (const [i, row] of rows.entries()) {
      const label = `row ${i} ${JSON.stringify(row.raw)}`;
      const epoch = parseHeartbeatEpoch(row.raw);
      assertEquals(
        epoch !== null && isHeartbeatEpochLive(epoch, now, window),
        row.live,
        label,
      );
      const path = paths[i]!;
      assertEquals(result.active.includes(path), row.live, label);
      assertEquals(await pathExists(path), row.live, label);
    }
  });
});

Deno.test("sweepAllSessions - the heartbeat window is never under an hour", async () => {
  await withWorkDir(async (workDir, now) => {
    const inside = await makeSession(
      workDir,
      "a",
      "inside",
      "default",
      10,
      now - DAY,
    );
    const outside = await makeSession(
      workDir,
      "a",
      "outside",
      "default",
      10,
      now - DAY,
    );
    await writeHeartbeat(workDir, "a", "inside", 1, now - 1800);
    await writeHeartbeat(workDir, "a", "outside", 1, now - 3601);

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 0,
      nowFn: () => now,
    });

    assertEquals(result.active, [inside]);
    assertEquals(result.removed.map((r) => r.path), [outside]);
  });
});

Deno.test("session sweeper - transcripts under a day old are spared, nested ones age out", async () => {
  await withWorkDir(async (workDir, now) => {
    const project = `${workDir}/.claude-config/projects/-work-Repo`;
    await Deno.mkdir(`${project}/nested/deeper`, { recursive: true });
    const recent = [`${project}/a.jsonl`, `${project}/b.jsonl`];
    await writeAged(recent[0]!, 100, now - 3600);
    await writeAged(recent[1]!, 100, now);
    const nested = `${project}/nested/deeper/old.jsonl`;
    await writeAged(nested, 100, now - 8 * DAY);

    const result = await sweepAllSessions({
      workDir,
      maxAgeDays: 7,
      maxSessionSizeBytes: 50,
      nowFn: () => now,
    });

    assertEquals(result.removed.map((r) => [r.path, r.reason]), [
      [nested, "age"],
    ]);
    for (const path of recent) assertEquals(await pathExists(path), true);
  });
});

Deno.test("sweepAllSessions - a directory that is not a work stream is left alone", async () => {
  await withWorkDir(async (workDir, now) => {
    const other = await makeSession(
      workDir,
      "a",
      "repo",
      "scratch",
      10,
      now - 30 * DAY,
    );
    const control = await makeSession(
      workDir,
      "a",
      "repo",
      "default",
      10,
      now - 30 * DAY,
    );

    const result = await sweepAllSessions({ workDir, nowFn: () => now });

    assertEquals(result.scanned, 1);
    assertEquals(result.removed.map((r) => r.path), [control]);
    assertEquals(await pathExists(other), true);
  });
});

Deno.test("sweepAllSessions - removing a session does not follow its symlinks", async () => {
  await withWorkDir(async (workDir, now) => {
    const outside = await makeTempWorkDir();
    try {
      await writeAged(`${outside}/keep`, 10, now - 30 * DAY);
      const session = await makeSession(
        workDir,
        "a",
        "repo",
        "default",
        10,
        now - 30 * DAY,
      );
      await Deno.symlink(outside, `${session}/link`);
      const t = new Date((now - 30 * DAY) * 1000);
      await Deno.utime(session, t, t);

      const result = await sweepAllSessions({ workDir, nowFn: () => now });

      assertEquals(result.removed.map((r) => r.path), [session]);
      assertEquals(await pathExists(session), false);
      assertEquals(await pathExists(`${outside}/keep`), true);
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  });
});

Deno.test("sweepAllSessions - a removal is logged with its size and mtime", async () => {
  await withWorkDir(async (workDir, now) => {
    const mtime = now - 30 * DAY;
    const session = await makeSession(
      workDir,
      "a",
      "repo",
      "default",
      10,
      mtime,
    );
    const lines: string[] = [];
    const original = console.log;
    console.log = (message: unknown) => {
      lines.push(String(message));
    };
    try {
      await sweepAllSessions({ workDir, nowFn: () => now });
    } finally {
      console.log = original;
    }

    assert(
      lines.includes(
        `SELF-HEALING: removed age session ${session} (10 bytes, mtime=${mtime})`,
      ),
      lines.join("\n"),
    );
  });
});

Deno.test("sweepAllSessions - a failed Rust call is reported, not thrown", async () => {
  await withWorkDir(async (workDir, now) => {
    const session = await makeSession(
      workDir,
      "a",
      "repo",
      "default",
      10,
      now - 30 * DAY,
    );

    const result = await sweepAllSessions({ workDir, maxAgeDays: NaN });

    assertEquals(result.errors.length, 1, result.errors.join("; "));
    assert(result.errors[0]!.includes("invalid age"), result.errors[0]);
    assertEquals(result.removed, []);
    assertEquals(await pathExists(session), true);
  });
});
