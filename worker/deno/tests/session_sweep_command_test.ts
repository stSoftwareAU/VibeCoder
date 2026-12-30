/**
 * Tests for the session-sweep command (Issue #6236).
 *
 * Australian English spelling throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { sessionSweepCommand } from "../commands/session_sweep.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";

// `id -u` needs only --allow-run, unlike Deno.uid() which needs --allow-sys.
const IS_ROOT = new TextDecoder().decode(
  new Deno.Command("id", { args: ["-u"], stdout: "piped" }).outputSync().stdout,
).trim() === "0";

const sweep = (workDir: string) =>
  sessionSweepCommand.execute(
    { "work-dir": workDir },
    buildDefaultWorkerConfig(),
  );

/** A time 30 days ago, past the default age cap. */
const longAgo = () => new Date(Date.now() - 30 * 86400 * 1000);

/** Create a 30-day-old session for `o/repo` and return its path. */
async function oldSession(workDir: string): Promise<string> {
  const session = `${workDir}/.claude-sessions/o/repo/default`;
  await Deno.mkdir(session, { recursive: true });
  await Deno.writeTextFile(`${session}/data.json`, "x");
  const old = longAgo();
  await Deno.utime(`${session}/data.json`, old, old);
  await Deno.utime(session, old, old);
  return session;
}

/** Whether `path` exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test({
  name:
    "sessionSweepCommand - a failed removal fails the command with its cause",
  // Root ignores directory modes, so the unlink cannot be made to fail.
  ignore: IS_ROOT,
  fn: async () => {
    const workDir = await Deno.makeTempDir();
    const project = `${workDir}/.claude-config/projects/p`;
    try {
      await Deno.mkdir(project, { recursive: true });
      const transcript = `${project}/old.jsonl`;
      await Deno.writeTextFile(transcript, "x");
      await Deno.utime(transcript, longAgo(), longAgo());
      await Deno.chmod(project, 0o555);

      const result = await sweep(workDir);

      assertEquals(result.success, false, result.message);
      assertStringIncludes(result.message, "session-sweep failed");
      assertStringIncludes(result.message, "Cannot remove");
      assertStringIncludes(result.message, "Permission denied");
      assertEquals(await exists(transcript), true);
    } finally {
      await Deno.chmod(project, 0o755);
      await Deno.remove(workDir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "sessionSweepCommand - an unreadable work root keeps every session and fails",
  // Root ignores directory modes, so the listing cannot be made to fail.
  ignore: IS_ROOT,
  fn: async () => {
    const workDir = await Deno.makeTempDir();
    try {
      const session = await oldSession(workDir);
      await Deno.writeTextFile(
        `${workDir}/.heartbeat_o_repo_1`,
        String(Math.floor(Date.now() / 1000)),
      );
      // Children stay reachable by name; only the listing is refused.
      await Deno.chmod(workDir, 0o311);

      const result = await sweep(workDir);

      assertEquals(await exists(session), true, result.message);
      assertEquals(result.success, false, result.message);
      assertStringIncludes(result.message, `Cannot read ${workDir}`);
      assertStringIncludes(result.message, "Permission denied");
    } finally {
      await Deno.chmod(workDir, 0o755);
      await Deno.remove(workDir, { recursive: true });
    }
  },
});

Deno.test("sessionSweepCommand - reports what a clean sweep removed", async () => {
  const workDir = await Deno.makeTempDir();
  try {
    const session = await oldSession(workDir);

    const result = await sweep(workDir);

    assertEquals(result.success, true, result.message);
    assertEquals(
      result.message,
      `Scanned 1 session(s) in ${workDir}; removed 1 (age=1, size=0, cumulative=0)`,
    );
    assert(!(await exists(session)));
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("sessionSweepCommand - reports an empty work dir as nothing to remove", async () => {
  const workDir = await Deno.makeTempDir();
  try {
    const result = await sweep(workDir);

    assertEquals(result.success, true, result.message);
    assertEquals(
      result.message,
      `Scanned 0 session(s) in ${workDir}; nothing to remove`,
    );
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});
