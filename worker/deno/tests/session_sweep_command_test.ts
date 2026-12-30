/**
 * Tests for the session-sweep command (Issue #6236).
 *
 * Australian English spelling throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { sessionSweepCommand } from "../commands/session_sweep.ts";
import type { SweepResult } from "../lib/session_sweeper.ts";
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

/** Create a 30-day-old session for `owner/repo` and return its path. */
async function oldSession(
  workDir: string,
  owner = "o",
  repo = "repo",
): Promise<string> {
  const session = `${workDir}/.claude-sessions/${owner}/${repo}/default`;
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

/** Run `fn` while `path` has `mode`, restoring 0o755 so it can be removed. */
async function withMode(
  path: string,
  mode: number,
  fn: () => Promise<void>,
): Promise<void> {
  await Deno.chmod(path, mode);
  try {
    await fn();
  } finally {
    await Deno.chmod(path, 0o755);
  }
}

/** A test that denies access by file mode, which root ignores. */
function modeTest(name: string, fn: (workDir: string) => Promise<void>) {
  Deno.test({
    name: `sessionSweepCommand - ${name}`,
    ignore: IS_ROOT,
    fn: async () => {
      const workDir = await Deno.makeTempDir();
      try {
        await fn(workDir);
      } finally {
        await Deno.remove(workDir, { recursive: true });
      }
    },
  });
}

/** Assert the command failed because `path` could not be read. */
function assertUnreadable(
  result: Awaited<ReturnType<typeof sweep>>,
  path: string,
) {
  assertEquals(result.success, false, result.message);
  assertStringIncludes(
    result.message,
    `Cannot read ${path}: Permission denied`,
  );
}

modeTest("a session that cannot be removed is reported", async (workDir) => {
  const session = await oldSession(workDir);
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: unknown) => {
    warnings.push(String(message));
  };
  try {
    await withMode(`${workDir}/.claude-sessions/o/repo`, 0o555, async () => {
      const result = await sweep(workDir);

      assertEquals(result.success, false, result.message);
      assertStringIncludes(result.message, `Failed to remove ${session}`);
      assertStringIncludes(result.message, "Permission denied");
      // The contents go first; only the directory itself is sure to remain.
      assertEquals(await exists(session), true);
      assertEquals((result.data as SweepResult).removed, []);
    });
  } finally {
    console.warn = original;
  }
  const prefix = `SELF-HEALING: failed to remove age session ${session}`;
  assert(
    warnings.some((line) => line.startsWith(prefix)),
    warnings.join("\n"),
  );
});

modeTest("a session not readable in full is kept", async (workDir) => {
  const session = await oldSession(workDir);
  const control = await oldSession(workDir, "o", "control");
  const nested = `${session}/nested`;
  await Deno.mkdir(nested);
  const old = longAgo();
  await Deno.utime(nested, old, old);
  await Deno.utime(session, old, old);

  await withMode(nested, 0o000, async () => {
    const result = await sweep(workDir);

    assertUnreadable(result, nested);
    assertEquals(await exists(`${session}/data.json`), true);
    assertEquals(await exists(control), false);
  });
});

modeTest("an unreadable owner directory is reported", async (workDir) => {
  await oldSession(workDir, "closed");
  const control = await oldSession(workDir);
  const owner = `${workDir}/.claude-sessions/closed`;

  await withMode(owner, 0o000, async () => {
    const result = await sweep(workDir);

    assertUnreadable(result, owner);
    assertEquals(await exists(control), false);
  });
});

modeTest("an unreadable transcript directory is reported", async (workDir) => {
  const projects = `${workDir}/.claude-config/projects`;
  const closed = `${projects}/closed`;
  await Deno.mkdir(closed, { recursive: true });
  await Deno.mkdir(`${projects}/open`);
  const transcript = `${projects}/open/old.jsonl`;
  await Deno.writeTextFile(transcript, "x");
  await Deno.utime(transcript, longAgo(), longAgo());

  await withMode(closed, 0o000, async () => {
    const result = await sweep(workDir);

    assertUnreadable(result, closed);
    assertEquals(await exists(transcript), false);
  });
});

modeTest(
  "a transcript that cannot be examined is reported",
  async (workDir) => {
    const projects = `${workDir}/.claude-config/projects`;
    const closed = `${projects}/closed`;
    await Deno.mkdir(closed, { recursive: true });
    await Deno.mkdir(`${projects}/open`);
    const hidden = `${closed}/old.jsonl`;
    const control = `${projects}/open/old.jsonl`;
    for (const transcript of [hidden, control]) {
      await Deno.writeTextFile(transcript, "x");
      await Deno.utime(transcript, longAgo(), longAgo());
    }

    // Listable but not searchable: the names show, their metadata does not.
    await withMode(closed, 0o600, async () => {
      const result = await sweep(workDir);

      assertUnreadable(result, hidden);
      assertEquals(await exists(control), false);
    });

    assertEquals(await exists(hidden), true);
  },
);

modeTest(
  "an unreadable heartbeat is judged by its modified time",
  async (workDir) => {
    const fresh = await oldSession(workDir, "o", "fresh");
    const stale = await oldSession(workDir, "o", "stale");
    const freshBeat = `${workDir}/.heartbeat_o_fresh_1`;
    const staleBeat = `${workDir}/.heartbeat_o_stale_1`;
    const now = String(Math.floor(Date.now() / 1000));
    await Deno.writeTextFile(freshBeat, now);
    await Deno.writeTextFile(staleBeat, now);
    await Deno.utime(staleBeat, longAgo(), longAgo());

    await withMode(freshBeat, 0o000, async () => {
      await withMode(staleBeat, 0o000, async () => {
        const result = await sweep(workDir);

        assertUnreadable(result, freshBeat);
        assertUnreadable(result, staleBeat);
        assertEquals(await exists(fresh), true);
        assertEquals(await exists(stale), false);
      });
    });
  },
);

modeTest(
  "a work dir without search permission is reported",
  async (workDir) => {
    const session = await oldSession(workDir);

    await withMode(workDir, 0o600, async () => {
      assertUnreadable(await sweep(workDir), `${workDir}/.claude-sessions`);
    });

    assertEquals(await exists(session), true);
  },
);
