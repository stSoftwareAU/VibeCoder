/**
 * Tests for stale_workdir.ts — detect and remove stale repository work
 * directories without requiring a disk-full trigger (Issue #1493).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  classifyWorkDir,
  DEFAULT_STALE_WORKDIR_DAYS,
  scanAndCleanupStaleWorkDirs,
} from "../lib/stale_workdir.ts";
import { isReservedWorkRootEntry } from "../lib/work_root_reserved.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
  runShieldedGit,
} from "./support/no_host_git_config.ts";

async function makeTempWorkDir(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "vibe-stale-workdir-" });
}

async function makeRepoClone(workDir: string, name: string): Promise<string> {
  const path = `${workDir}/${name}`;
  await Deno.mkdir(`${path}/.git`, { recursive: true });
  return path;
}

async function makePartialClone(
  workDir: string,
  name: string,
): Promise<string> {
  const path = `${workDir}/${name}`;
  await Deno.mkdir(path, { recursive: true });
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

function setMtime(path: string, daysAgo: number, now: number): Promise<void> {
  const atime = new Date(now * 1000);
  const mtime = new Date((now - daysAgo * 86400) * 1000);
  return Deno.utime(path, atime, mtime);
}

// ============================================================================
// Constants
// ============================================================================

Deno.test("stale_workdir - default age threshold is 7 days", () => {
  assertEquals(DEFAULT_STALE_WORKDIR_DAYS, 7);
});

// ============================================================================
// classifyWorkDir
// ============================================================================

Deno.test("classifyWorkDir - fresh heartbeat marks directory active", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    // Mtime 30 days ago — would otherwise be stale
    await setMtime(repoPath, 30, now);
    await writeHeartbeat(workDir, "acme", "my-repo", 42, now - 60);

    const result = await classifyWorkDir(
      workDir,
      repoPath,
      7 * 86400,
      now,
    );
    assertEquals(result.kind, "active");
    assertStringIncludes(result.reason, "heartbeat");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("classifyWorkDir - stale heartbeat does not keep directory alive", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);
    // Heartbeat 30 days old — stale
    await writeHeartbeat(workDir, "acme", "my-repo", 42, now - 30 * 86400);

    const result = await classifyWorkDir(
      workDir,
      repoPath,
      7 * 86400,
      now,
    );
    assertEquals(result.kind, "stale");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("classifyWorkDir - a heartbeat dated far in the future does not keep a stale clone (Issue #6361)", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);
    await writeHeartbeat(workDir, "acme", "my-repo", 42, 9999999999);

    const result = await classifyWorkDir(workDir, repoPath, 7 * 86400, now);
    assertEquals(result.kind, "stale");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup rescues and removes a clone kept only by a future heartbeat (Issue #6361)", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repo = await makeRepoClone(workDir, "forged");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    await writeHeartbeat(workDir, "acme", "forged", 7, 9999999999);
    const rescued: string[] = [];
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: (path: string) => {
        rescued.push(path);
        return Promise.resolve({ ok: true, pushedBranches: [], detail: "" });
      },
    });
    assertEquals(rescued, [repo]);
    assertEquals(result.removedStale, ["forged"]);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("classifyWorkDir - recently modified dir is active", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 1, now);

    const result = await classifyWorkDir(
      workDir,
      repoPath,
      7 * 86400,
      now,
    );
    assertEquals(result.kind, "active");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("classifyWorkDir - no heartbeat and old mtime is stale", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);

    const result = await classifyWorkDir(
      workDir,
      repoPath,
      7 * 86400,
      now,
    );
    assertEquals(result.kind, "stale");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("classifyWorkDir - missing .git is partial", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makePartialClone(workDir, "my-repo");
    const now = Math.floor(Date.now() / 1000);
    // Even with a recent mtime, missing .git means broken/partial
    await setMtime(repoPath, 0, now);

    const result = await classifyWorkDir(
      workDir,
      repoPath,
      7 * 86400,
      now,
    );
    assertEquals(result.kind, "partial");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ============================================================================
// scanAndCleanupStaleWorkDirs
// ============================================================================

Deno.test("scanAndCleanupStaleWorkDirs - removes stale repo", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "old-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(result.scanned, 1);
    assertEquals(result.removedStale, ["old-repo"]);
    assertEquals(result.removedPartial, []);
    assertEquals(result.active, []);
    // Directory should be gone
    let existed = true;
    try {
      await Deno.stat(repoPath);
    } catch {
      existed = false;
    }
    assertEquals(existed, false);
  } finally {
    try {
      await Deno.remove(workDir, { recursive: true });
    } catch { /* already removed */ }
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - preserves active repo", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "active-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);
    await writeHeartbeat(workDir, "acme", "active-repo", 7, now - 60);

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(result.scanned, 1);
    assertEquals(result.removedStale, []);
    assertEquals(result.active, ["active-repo"]);
    // Directory should still exist
    const stat = await Deno.stat(repoPath);
    assertEquals(stat.isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - removes partial clone", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makePartialClone(workDir, "partial-repo");
    const now = Math.floor(Date.now() / 1000);

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(result.scanned, 1);
    assertEquals(result.removedPartial, ["partial-repo"]);
    let existed = true;
    try {
      await Deno.stat(repoPath);
    } catch {
      existed = false;
    }
    assertEquals(existed, false);
  } finally {
    try {
      await Deno.remove(workDir, { recursive: true });
    } catch { /* already removed */ }
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - ignores dot-prefixed entries", async () => {
  const workDir = await makeTempWorkDir();
  try {
    // Dot-prefixed directories like .claude-sessions should be left alone
    await Deno.mkdir(`${workDir}/.claude-sessions`, { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    await setMtime(`${workDir}/.claude-sessions`, 30, now);

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => now,
    });

    assertEquals(result.scanned, 0);
    // Still exists
    const stat = await Deno.stat(`${workDir}/.claude-sessions`);
    assertEquals(stat.isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - ignores reserved subdirs (logs)", async () => {
  // The self-heal events emitter creates ${workDir}/logs/self-heal.jsonl.
  // That directory has no .git and would otherwise be classified as
  // "partial" and removed every cycle, only to be recreated by the next
  // self-heal event. Reserved names must be skipped outright.
  const workDir = await makeTempWorkDir();
  try {
    await Deno.mkdir(`${workDir}/logs`, { recursive: true });
    await Deno.writeTextFile(`${workDir}/logs/self-heal.jsonl`, "{}\n");

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => Math.floor(Date.now() / 1000),
    });

    assertEquals(result.scanned, 0);
    assertEquals(result.removedPartial, []);
    const stat = await Deno.stat(`${workDir}/logs`);
    assertEquals(stat.isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("isReservedWorkRootEntry - reserved dirs plus the audit sidecars (Issue #337)", () => {
  assert(isReservedWorkRootEntry("logs"));
  assert(isReservedWorkRootEntry("lost+found"));
  assert(isReservedWorkRootEntry("audit"));
  // The roster and its seen marker are files beside the audit directory
  // (Issues #3949, #270) — the expectation that makes a real erasure
  // detectable, so a sweep must not take them either.
  assert(isReservedWorkRootEntry("audit.roster.jsonl"));
  assert(isReservedWorkRootEntry("audit.roster.seen"));
  // Issue #1202: the bytes a torn-roster repair preserved rather than
  // deleted. Sweeping them away would destroy the only copy of them.
  assert(isReservedWorkRootEntry("audit.roster.jsonl.torn-1"));
  assert(isReservedWorkRootEntry("audit.roster.jsonl.torn-100"));
  // Ordinary clones and lookalikes are not reserved.
  assertEquals(isReservedWorkRootEntry("VibeCoder"), false);
  assertEquals(isReservedWorkRootEntry("audit-scratch"), false);
  assertEquals(isReservedWorkRootEntry("audit.roster.jsonl.bak"), false);
});

Deno.test("scanAndCleanupStaleWorkDirs - ignores the audit trail (Issue #337)", async () => {
  // ${workDir}/audit holds the hash-chained mutation journals. It carries no
  // .git, so without the reserved-name guard the scanner calls it "partial"
  // and deletes the worker's own audit evidence.
  const workDir = await makeTempWorkDir();
  try {
    await Deno.mkdir(`${workDir}/audit/anchors`, { recursive: true });
    await Deno.writeTextFile(
      `${workDir}/audit/audit-worker-2026-08-22.jsonl`,
      "{}\n",
    );

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => Math.floor(Date.now() / 1000),
    });

    assertEquals(result.scanned, 0);
    assertEquals(result.removedPartial, []);
    assertEquals(
      (await Deno.stat(`${workDir}/audit/audit-worker-2026-08-22.jsonl`))
        .isFile,
      true,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - ignores files in workDir root", async () => {
  const workDir = await makeTempWorkDir();
  try {
    await Deno.writeTextFile(`${workDir}/not-a-repo.txt`, "hi");

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 7,
      nowFn: () => Math.floor(Date.now() / 1000),
    });

    assertEquals(result.scanned, 0);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - handles missing workDir gracefully", async () => {
  const result = await scanAndCleanupStaleWorkDirs({
    workDir: "/tmp/nonexistent-vibe-stale-1493",
    maxAgeDays: 7,
  });
  assertEquals(result.scanned, 0);
  assertEquals(result.errors.length, 1);
});

Deno.test("scanAndCleanupStaleWorkDirs - configurable age threshold", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "ten-day-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 10, now);

    // 30-day threshold — 10-day-old dir should be active
    const kept = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 30,
      nowFn: () => now,
    });
    assertEquals(kept.active, ["ten-day-repo"]);

    // 5-day threshold — 10-day-old dir should be stale
    const removed = await scanAndCleanupStaleWorkDirs({
      workDir,
      maxAgeDays: 5,
      nowFn: () => now,
    });
    assertEquals(removed.removedStale, ["ten-day-repo"]);
  } finally {
    try {
      await Deno.remove(workDir, { recursive: true });
    } catch { /* ignore */ }
  }
});

Deno.test("scanAndCleanupStaleWorkDirs - emits SELF-HEALING log prefix on removal", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repoPath = await makeRepoClone(workDir, "bye-repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repoPath, 30, now);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    try {
      await scanAndCleanupStaleWorkDirs({
        workDir,
        maxAgeDays: 7,
        nowFn: () => now,
      });
    } finally {
      console.log = origLog;
    }

    const matches = logs.filter((l) => l.includes("SELF-HEALING"));
    assertEquals(matches.length > 0, true);
    assertStringIncludes(matches[0]!, "bye-repo");
  } finally {
    try {
      await Deno.remove(workDir, { recursive: true });
    } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// ext4 volume artefacts (Issue #4212)
// ---------------------------------------------------------------------------

Deno.test("scanStaleWorkDirs - leaves the ext4 lost+found directory alone (Issue #4212)", async () => {
  // The vibe-work named volume (#4203) is a real ext4 filesystem whose root
  // always carries a root-owned lost+found. Classifying it as a partial
  // clone produced a Permission-denied SELF-HEALING warning every cycle.
  const workDir = await Deno.makeTempDir({ prefix: "stale_workdir_lf_" });
  try {
    await Deno.mkdir(`${workDir}/lost+found`);
    const result = await scanAndCleanupStaleWorkDirs({ workDir });
    assertEquals(result.scanned, 0, "lost+found must not be scanned");
    assertEquals(result.removedPartial, []);
    assertEquals(result.errors, []);
    // Still present afterwards.
    assertEquals((await Deno.stat(`${workDir}/lost+found`)).isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Push-before-delete rescue (Issue #4170)
// ---------------------------------------------------------------------------

async function runRescueGit(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string }> {
  const cmd = new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: {
      ...NO_HOST_GIT_CONFIG,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  const out = await cmd.output();
  return { code: out.code, stdout: new TextDecoder().decode(out.stdout) };
}

/** Build an origin repo plus a clone with an unpushed issue-branch commit. */
async function buildUnpushedFixture(
  tmp: string,
): Promise<{ upstream: string; clone: string }> {
  const upstream = `${tmp}/upstream`;
  const clone = `${tmp}/clone`;
  await Deno.mkdir(upstream, { recursive: true });
  await runRescueGit(["init", "--bare", "-b", "main"], upstream);
  const seed = `${tmp}/seed`;
  await runRescueGit(["clone", upstream, seed], tmp);
  await Deno.writeTextFile(`${seed}/base.txt`, "base\n");
  await runRescueGit(["add", "base.txt"], seed);
  await runRescueGit(["commit", "-m", "base"], seed);
  await runRescueGit(["push", "origin", "main"], seed);
  await runRescueGit(["clone", upstream, clone], tmp);
  await runRescueGit(["checkout", "-b", "issue-11-wip"], clone);
  await Deno.writeTextFile(`${clone}/wip.txt`, "unpushed work\n");
  await runRescueGit(["add", "wip.txt"], clone);
  await runRescueGit(["commit", "-m", "WIP"], clone);
  return { upstream, clone };
}

Deno.test("stale_workdir - pushUnpushedBranches rescues an unpushed issue branch (Issue #4170)", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    const rescue = await pushUnpushedBranches(clone, {
      runGit: runShieldedGit,
    });
    assertEquals(rescue.ok, true);
    assertEquals(rescue.pushedBranches, ["issue-11-wip"]);
    // The commit is now on the origin.
    const remote = await runRescueGit(
      ["log", "issue-11-wip", "--oneline", "-1"],
      upstream,
    );
    assertEquals(remote.code, 0);
    assert(remote.stdout.includes("WIP"));
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("stale_workdir - pushUnpushedBranches is a no-op on a fully pushed clone", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { clone } = await buildUnpushedFixture(tmp);
    await runRescueGit(["push", "origin", "issue-11-wip"], clone);
    const rescue = await pushUnpushedBranches(clone);
    assertEquals(rescue.ok, true);
    assertEquals(rescue.pushedBranches, []);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("stale_workdir - a failing push keeps the stale directory with a loud warning (Issue #4170)", async () => {
  const { scanAndCleanupStaleWorkDirs } = await import(
    "../lib/stale_workdir.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    // Sever the origin so the rescue push must fail.
    await Deno.remove(upstream, { recursive: true });
    // Move the clone into a scanned work dir and age it out.
    const workDir = `${tmp}/work`;
    await Deno.mkdir(workDir, { recursive: true });
    const repoDir = `${workDir}/repo`;
    await Deno.rename(clone, repoDir);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await Deno.utime(repoDir, old, old);

    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const result = await scanAndCleanupStaleWorkDirs({ workDir })
      .finally(() => console.warn = warn);
    assertEquals(result.removedStale, []);
    assertEquals(result.errors.length, 1);
    assert(result.errors[0]!.includes("unpushed"), result.errors[0]!);
    const logged = warnings.join(" ");
    assertStringIncludes(logged, "NOT removing stale work directory");
    assertStringIncludes(logged, "push it manually");
    // The push step was reached, and its real cause is quoted.
    assertStringIncludes(logged, "push of 'issue-11-wip' failed");
    assertStringIncludes(logged, "does not appear to be a git repository");
    // The directory (and the unpushed work) survives.
    await Deno.stat(`${repoDir}/wip.txt`);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("stale_workdir - a rescue failing before any push keeps the directory and quotes its cause", async () => {
  const workDir = await makeTempWorkDir();
  const warnings: string[] = [];
  const warn = console.warn;
  try {
    const repo = await makeRepoClone(workDir, "repo");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    const detail = "could not run vibecoder: No such file or directory";
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: () => Promise.resolve({ ok: false, pushedBranches: [], detail }),
    });
    assertEquals(result.removedStale, []);
    assert((await Deno.stat(repo)).isDirectory);
    assertEquals(result.errors, [
      `Kept ${repo}: it may hold unpushed commits (${detail})`,
    ]);
    const logged = warnings.join(" ");
    assertStringIncludes(logged, "may hold unpushed commits");
    assertStringIncludes(logged, detail);
  } finally {
    console.warn = warn;
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale_workdir - a stale clone with pushed-only work is still removed after rescue (Issue #4170)", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    const workDir = `${tmp}/work`;
    await Deno.mkdir(workDir, { recursive: true });
    const repoDir = `${workDir}/repo`;
    await Deno.rename(clone, repoDir);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await Deno.utime(repoDir, old, old);

    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      rescue: (path) => pushUnpushedBranches(path, { runGit: runShieldedGit }),
    });
    // The rescue pushed the WIP branch, then the removal proceeded.
    assertEquals(result.removedStale, ["repo"]);
    const remote = await runRescueGit(
      ["log", "issue-11-wip", "--oneline", "-1"],
      upstream,
    );
    assertEquals(remote.code, 0);
    assert(remote.stdout.includes("WIP"));
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});

Deno.test("stale_workdir - a failed Rust call keeps the directory instead of throwing", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const result = await pushUnpushedBranches("/nonexistent/repo", {
    checkOwnership: () => Promise.resolve(null),
    runGit: () =>
      Promise.resolve({
        ok: true,
        value: { code: NaN, stdout: "", stderr: "" },
      }),
  });
  assertEquals(result.ok, false);
  assertEquals(result.pushedBranches, []);
  assertStringIncludes(result.detail, "invalid git exit code");
});

/** Does `upstream` hold `branch`? */
async function remoteHas(upstream: string, branch: string): Promise<boolean> {
  const out = await runRescueGit(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    upstream,
  );
  return out.code === 0;
}

/**
 * Rescue a real clone whose unpushed `issue-11-wip` branch has a
 * `git rev-list --count` that succeeds and prints `count`; every other git
 * call, and the count for any other branch, is real.
 */
async function rescueWithCount(count: string) {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    const result = await pushUnpushedBranches(clone, {
      runGit: async (args, options) => {
        const response = await runShieldedGit(args, options);
        const wip = args[2] === "rev-list" &&
          args.some((arg) => arg.includes("issue-11-wip"));
        if (!wip || !response.ok) return response;
        // A new branch has no origin counterpart, so real git exits 128 here.
        return {
          ok: true,
          value: { ...response.value, code: 0, stdout: count },
        };
      },
    });
    return {
      result,
      reachedRemote: await remoteHas(upstream, "issue-11-wip"),
      cloneKept: (await Deno.stat(`${clone}/wip.txt`)).isFile,
    };
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
}

Deno.test("stale_workdir - an unreadable rev-list count keeps the clone", async () => {
  const { result, reachedRemote, cloneKept } = await rescueWithCount(
    "garbage\n",
  );
  assertEquals(result.ok, false);
  assertEquals(result.untrusted, false);
  assertStringIncludes(result.detail, "'issue-11-wip'");
  assertStringIncludes(result.detail, "unreadable count");
  assertStringIncludes(result.detail, "garbage");
  assertEquals(reachedRemote, false);
  assertEquals(cloneKept, true);
});

Deno.test("stale_workdir - a zero rev-list count skips the branch", async () => {
  const { result, reachedRemote } = await rescueWithCount("0\n");
  assertEquals(result.ok, true);
  assertEquals(result.pushedBranches, []);
  assertEquals(reachedRemote, false);
});

Deno.test("stale_workdir - refuses foreign metadata before rescue runs git (Issue #4756)", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const { checkCloneOwnership } = await import("../lib/broken_clone.ts");
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/.git`);
    const uid = (await Deno.lstat(dir)).uid;
    assert(uid !== null);
    const foreignGit = async (path: string): Promise<Deno.FileInfo> => {
      const info = await Deno.lstat(path);
      return path.endsWith("/.git") ? { ...info, uid: uid + 1 } : info;
    };
    let gitCalls = 0;
    const result = await pushUnpushedBranches(dir, {
      checkOwnership: (path) =>
        checkCloneOwnership(path, () => Promise.resolve(uid), foreignGit),
      runGit: () => {
        gitCalls++;
        throw new Error("git must not run");
      },
    });
    assertEquals(result.untrusted, true);
    assertEquals(result.ok, false);
    assert(result.detail.includes(".git is not owned"));
    assertEquals(gitCalls, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stale cleanup keeps untrusted metadata without push advice", async () => {
  const workDir = await makeTempWorkDir();
  const warnings: string[] = [];
  const warn = console.warn;
  try {
    const repo = await makeRepoClone(workDir, "foreign");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    const { pushUnpushedBranches } = await import(
      "../lib/unpushed_branch_rescue.ts"
    );
    const { checkCloneOwnership } = await import("../lib/broken_clone.ts");
    const uid = (await Deno.lstat(repo)).uid!;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: (path) =>
        pushUnpushedBranches(path, {
          checkOwnership: (p) =>
            checkCloneOwnership(p, () => Promise.resolve(uid), async (name) => {
              const info = await Deno.lstat(name);
              return name.endsWith("/.git") ? { ...info, uid: uid + 1 } : info;
            }),
        }),
    });
    assertEquals(result.removedStale, []);
    assert((await Deno.stat(repo)).isDirectory);
    const message = [...result.errors, ...warnings].join(" ");
    assertStringIncludes(message, "untrusted");
    assert(!message.includes("unpushed commits"));
    assert(!message.includes("push it manually"));
  } finally {
    console.warn = warn;
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup rechecks a heartbeat renewed during rescue", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const repo = await makeRepoClone(workDir, "renewed");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async () => {
        await writeHeartbeat(workDir, "acme", "renewed", 1, now);
        return { ok: true, pushedBranches: [], detail: "" };
      },
    });
    assertEquals(result.active, ["renewed"]);
    assertEquals(result.removedStale, []);
    assertEquals((await Deno.stat(repo)).isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup keeps a newly stale clone without a rescue result", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const first = await makeRepoClone(workDir, "first");
    const next = await makeRepoClone(workDir, "next");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(first, 30, now);
    await setMtime(next, 0, now);
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async () => {
        await setMtime(next, 30, now);
        return { ok: true, pushedBranches: [], detail: "" };
      },
    });
    assertEquals(result.removedStale, ["first"]);
    assertEquals((await Deno.stat(next)).isDirectory, true);
    assertEquals(result.errors.length, 1);
    assertStringIncludes(result.errors[0]!, "no rescue result available");
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup removes each clone before rescuing the next", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const name of ["one", "two"]) {
      await setMtime(await makeRepoClone(workDir, name), 30, now);
    }
    // Keyed on call order: readDir decides which clone comes first.
    const rescued: string[] = [];
    let firstStillThere: boolean | undefined;
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async (path) => {
        if (rescued.length === 1) {
          firstStillThere = await Deno.lstat(rescued[0]!).then(
            () => true,
            () => false,
          );
        }
        rescued.push(path);
        return { ok: true, pushedBranches: [], detail: "" };
      },
    });
    assertEquals(firstStillThere, false);
    assertEquals(result.removedStale.sort(), ["one", "two"]);
    assertEquals(result.scanned, 2);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup does not follow a clone replaced by a symlink during rescue", async () => {
  const workDir = await makeTempWorkDir();
  const outside = await makeTempWorkDir();
  try {
    const repo = await makeRepoClone(workDir, "swapped");
    await Deno.writeTextFile(`${repo}/keep.txt`, "keep\n");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    const moved = `${outside}/moved`;
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async () => {
        await Deno.rename(repo, moved);
        await Deno.symlink(moved, repo);
        return { ok: true, pushedBranches: [], detail: "" };
      },
    });
    assertEquals(result.removedStale, []);
    assertEquals(result.removedPartial, []);
    assert((await Deno.lstat(repo)).isSymlink);
    assertEquals(await Deno.readTextFile(`${moved}/keep.txt`), "keep\n");
  } finally {
    await Deno.remove(workDir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

/**
 * Rescue a real clone holding one unpushed commit on `branch`, and report the
 * origin's `branch` before and after, and the clone's own tip.
 */
async function rescueUnpushedBranch(branch: string) {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  const tip = async (cwd: string) =>
    (await runRescueGit(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      cwd,
    )).stdout.trim();
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    // Leave the unpushed commit on `branch` alone, with no other branch ahead.
    await runRescueGit(["checkout", "-B", branch], clone);
    if (branch !== "issue-11-wip") {
      await runRescueGit(["branch", "-D", "issue-11-wip"], clone);
    }
    const before = await tip(upstream);
    const result = await pushUnpushedBranches(clone, {
      runGit: runShieldedGit,
    });
    return {
      result,
      before,
      after: await tip(upstream),
      local: await tip(clone),
    };
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
}

Deno.test("stale_workdir - rescue never pushes a protected branch", async () => {
  const { result, before, after, local } = await rescueUnpushedBranch("main");
  assertEquals(result.ok, false);
  assertStringIncludes(result.detail, "protected");
  // The origin's main is untouched, though the clone is ahead of it.
  assert(before !== "");
  assertEquals(after, before);
  assert(local !== before);
});

Deno.test("stale_workdir - rescue pushes an unprotected issue branch", async () => {
  const { result, before, after, local } = await rescueUnpushedBranch(
    "issue-1-x",
  );
  assertEquals(result.ok, true);
  assertEquals(result.pushedBranches, ["issue-1-x"]);
  assertEquals(before, "");
  assertEquals(after, local);
});

Deno.test("stale cleanup carries on after a rescue throws", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const name of ["first", "second"]) {
      await setMtime(await makeRepoClone(workDir, name), 30, now);
    }
    const rescued: string[] = [];
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: (path) => {
        rescued.push(path);
        if (rescued.length === 1) {
          return Promise.reject(new Error("rescue blew up"));
        }
        return Promise.resolve({ ok: true, pushedBranches: [], detail: "" });
      },
    });
    assertEquals(result.failed, true);
    assertEquals(result.errors, ["rescue blew up"]);
    assertEquals(result.removedStale.length, 1);
    assertEquals((await Deno.stat(rescued[0]!)).isDirectory, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup keeps a clone whose failed rescue lost its .git", async () => {
  const workDir = await makeTempWorkDir();
  const warnings: string[] = [];
  const warn = console.warn;
  try {
    const repo = await makeRepoClone(workDir, "moved-git");
    await Deno.writeTextFile(`${repo}/.git/HEAD`, "ref: refs/heads/wip\n");
    await Deno.writeTextFile(`${repo}/work.txt`, "unpushed\n");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(repo, 30, now);
    const detail = "push of 'issue-3-wip' failed: remote hung up";
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async (path) => {
        // The metadata moves while the rescue runs, so the clone now reads
        // as partial; the failed rescue must still keep it.
        await Deno.rename(`${path}/.git`, `${path}/.git.saved`);
        return { ok: false, pushedBranches: [], detail };
      },
    });
    assertEquals(result.removedStale, []);
    assertEquals(result.removedPartial, []);
    assertEquals(await Deno.readTextFile(`${repo}/work.txt`), "unpushed\n");
    assertEquals(
      await Deno.readTextFile(`${repo}/.git.saved/HEAD`),
      "ref: refs/heads/wip\n",
    );
    assertEquals(result.errors, [
      `Kept ${repo}: it may hold unpushed commits (${detail})`,
    ]);
    assertStringIncludes(warnings.join(" "), detail);
  } finally {
    console.warn = warn;
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup partial clone without a rescue is still removed", async () => {
  const workDir = await makeTempWorkDir();
  try {
    const partial = await makePartialClone(workDir, "half");
    const now = Math.floor(Date.now() / 1000);
    await setMtime(partial, 30, now);
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: () => {
        throw new Error("a partial clone is never rescued");
      },
    });
    assertEquals(result.removedPartial, ["half"]);
    assertEquals(result.errors, []);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("stale cleanup does not rescue a later clone renewed by an earlier rescue", async () => {
  const { pushUnpushedBranches } = await import(
    "../lib/unpushed_branch_rescue.ts"
  );
  const tmp = await Deno.makeTempDir({ prefix: "stale_rescue_" });
  try {
    const { upstream, clone } = await buildUnpushedFixture(tmp);
    const workDir = `${tmp}/work`;
    await Deno.mkdir(workDir, { recursive: true });
    // Two stale clones of one origin, each with its own unpushed branch.
    const branches: Record<string, string> = {
      one: "issue-21-one",
      two: "issue-22-two",
    };
    for (const [name, branch] of Object.entries(branches)) {
      await runRescueGit(["clone", clone, `${workDir}/${name}`], tmp);
      const dir = `${workDir}/${name}`;
      await runRescueGit(["remote", "set-url", "origin", upstream], dir);
      await runRescueGit(["checkout", "-b", branch], dir);
      await Deno.writeTextFile(`${dir}/${name}.txt`, `${name} work\n`);
      await runRescueGit(["add", `${name}.txt`], dir);
      await runRescueGit(["commit", "-m", `${name} WIP`], dir);
    }
    const now = Math.floor(Date.now() / 1000);
    for (const name of Object.keys(branches)) {
      await setMtime(`${workDir}/${name}`, 30, now);
    }
    // Keyed on call order: readDir decides which clone comes first.
    const rescued: string[] = [];
    const result = await scanAndCleanupStaleWorkDirs({
      workDir,
      nowFn: () => now,
      rescue: async (path) => {
        const name = path.slice(workDir.length + 1);
        rescued.push(name);
        if (rescued.length === 1) {
          // The other clone's worker comes back while this rescue runs.
          const other = name === "one" ? "two" : "one";
          await writeHeartbeat(workDir, "acme", other, 9, now);
        }
        return await pushUnpushedBranches(path, { runGit: runShieldedGit });
      },
    });
    assertEquals(rescued.length, 1);
    const first = rescued[0]!;
    const later = first === "one" ? "two" : "one";
    // Positive control: the clone that was still stale was rescued, then removed.
    assertEquals(await remoteHas(upstream, branches[first]!), true);
    assertEquals(result.removedStale, [first]);
    // The renewed clone kept its work, and none of it reached the origin.
    assertEquals(result.active, [later]);
    assertEquals(
      await Deno.readTextFile(`${workDir}/${later}/${later}.txt`),
      `${later} work\n`,
    );
    assertEquals(await remoteHas(upstream, branches[later]!), false);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => undefined);
  }
});
