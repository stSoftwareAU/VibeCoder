/**
 * The startup session sweep covers the stores where the worker writes them
 * (Issue #6360). Since #1407 the session stores and the durable transcripts
 * live on the agent-state volume beside the work dir, while heartbeats stay in
 * the work dir itself. These tests run the sweep with housekeeping's own
 * arguments, against stores placed by the code that writes them.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { sessionSweepCommand } from "../commands/session_sweep.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { buildHousekeepingSteps } from "../lib/run_housekeeping.ts";
import { getWorkStreamSessionPath } from "../lib/session_manager.ts";
import type { SweepResult } from "../lib/session_sweeper.ts";
import { buildClaudeChildEnv } from "../lib/claude_env.ts";
import { CONTAINER_IMAGE_STAMP_ENV } from "../lib/container_stamp.ts";
import { envFrom } from "./support/env_lookup.ts";

const DAY = 86400;

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A file of `bytes` at `path` whose file and directory are `age` seconds old. */
async function writeAged(path: string, bytes: number, age: number) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(path, "x".repeat(bytes));
  const t = new Date((Math.floor(Date.now() / 1000) - age) * 1000);
  await Deno.utime(path, t, t);
  await Deno.utime(dir, t, t);
}

/** Run the session-sweep step exactly as housekeeping builds it. */
async function runHousekeepingSweep(workDir: string): Promise<SweepResult> {
  const step = buildHousekeepingSteps(
    {
      workDir,
      logDir: `${workDir}/logs`,
      tmpDir: `${workDir}/tmp`,
      defaultBranch: "main",
      githubUser: "vibe-bot",
    },
    envFrom({}),
  ).find((s) => s.id === "session-sweep");
  assert(step, "housekeeping has a session-sweep step");
  const config = { ...buildDefaultWorkerConfig(), workDir };
  const result = await sessionSweepCommand.execute(step.args, config);
  assert(result.success, result.message);
  return result.data as SweepResult;
}

async function withWorkDir(fn: (workDir: string) => Promise<void>) {
  const parent = await Deno.makeTempDir({ prefix: "vibe-sweep-6360-" });
  const workDir = `${parent}/work`;
  await Deno.mkdir(workDir);
  try {
    await fn(workDir);
  } finally {
    await Deno.remove(parent, { recursive: true });
  }
}

Deno.test("session sweep removes an old session in the agent-state store and keeps one with a live heartbeat (Issue #6360)", async () => {
  await withWorkDir(async (workDir) => {
    const idle = getWorkStreamSessionPath(workDir, "acme/idle");
    const live = getWorkStreamSessionPath(workDir, "acme/live", 3);
    assert(idle.startsWith(`${workDir}-agent-state/`), idle);
    await writeAged(`${idle}/data.json`, 10, 30 * DAY);
    await writeAged(`${live}/data.json`, 10, 30 * DAY);
    const now = Math.floor(Date.now() / 1000);
    await Deno.writeTextFile(`${workDir}/.heartbeat_acme_live_42`, `${now}`);

    const data = await runHousekeepingSweep(workDir);

    assertEquals(await exists(idle), false, "old idle session removed");
    assertEquals(await exists(live), true, "session with a heartbeat kept");
    assertEquals(data.removed.map((r) => [r.path, r.reason]), [[idle, "age"]]);
    assertEquals(data.active, [live]);
  });
});

Deno.test("session sweep still bounds a store left in the work dir by an older worker (Issue #6360)", async () => {
  await withWorkDir(async (workDir) => {
    const legacy = `${workDir}/.claude-sessions/acme/old/default`;
    await writeAged(`${legacy}/data.json`, 10, 30 * DAY);

    const data = await runHousekeepingSweep(workDir);

    assertEquals(await exists(legacy), false);
    assertEquals(data.removed.map((r) => r.path), [legacy]);
  });
});

Deno.test("session sweep holds the cumulative cap across both stores (Issue #6360)", async () => {
  await withWorkDir(async (workDir) => {
    const moved = getWorkStreamSessionPath(workDir, "acme/moved");
    const legacy = `${workDir}/.claude-sessions/acme/legacy/default`;
    await writeAged(`${legacy}/data.json`, 10, 3 * DAY);
    await writeAged(`${moved}/data.json`, 10, 1 * DAY);

    const config = { ...buildDefaultWorkerConfig(), workDir };
    const result = await sessionSweepCommand.execute(
      { "work-dir": workDir, "max-cumulative-size-bytes": 15 },
      config,
    );

    assertEquals(
      (result.data as SweepResult).removed.map((r) => [r.path, r.reason]),
      [[legacy, "cumulative"]],
      "the older session goes first, whichever store holds it",
    );
    assertEquals(await exists(moved), true);
  });
});

Deno.test("session sweep ages out transcripts where CLAUDE_CONFIG_DIR puts them (Issue #6360)", async () => {
  await withWorkDir(async (workDir) => {
    const env = buildClaudeChildEnv({
      WORK_DIR: workDir,
      [CONTAINER_IMAGE_STAMP_ENV]: "claude",
    });
    const configDir = env["CLAUDE_CONFIG_DIR"];
    assertEquals(configDir, `${workDir}-agent-state/claude-config`);
    const old = `${configDir}/projects/p/old.jsonl`;
    const fresh = `${configDir}/projects/p/fresh.jsonl`;
    await writeAged(old, 10, 30 * DAY);
    await writeAged(fresh, 10, 60);

    const data = await runHousekeepingSweep(workDir);

    assertEquals(await exists(old), false);
    assertEquals(await exists(fresh), true);
    assertEquals(data.removed.map((r) => r.path), [old]);
  });
});
