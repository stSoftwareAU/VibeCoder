/**
 * Tests for scheduling the LaunchAgent guard in the user's crontab.
 *
 * The crontab is an injected fake, so no test touches the host's own.
 *
 * Australian English spelling throughout (behaviour, honoured).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type CrontabDriver,
  GUARD_CRON_MARKER,
  guardCronLine,
  installGuard,
  removeGuard,
} from "../setup/launchagent_guard.ts";

const BACKUP = "0 1 * * * /usr/bin/backup";

function fakeCrontab(
  content: string,
): CrontabDriver & { content: string; writes: number } {
  return {
    content,
    writes: 0,
    read() {
      return Promise.resolve(this.content);
    },
    write(next: string) {
      this.content = next;
      this.writes++;
      return Promise.resolve();
    },
  };
}

async function withHost(
  fn: (config: Parameters<typeof installGuard>[0]) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${root}/a.plist`, "<plist/>");
    await fn({
      scriptDir: "/opt/VibeCoder",
      stateDir: `${root}/guard`,
      plistPath: `${root}/a.plist`,
      logsDir: "/var/vibe logs",
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("installGuard - keeps the operator's own entries and schedules once however often it runs", async () => {
  await withHost(async (config) => {
    const crontab = fakeCrontab(BACKUP);
    assertEquals((await installGuard(config, crontab)).ok, true);
    assertEquals((await installGuard(config, crontab)).ok, true);

    const line = guardCronLine(config.scriptDir, config.stateDir);
    assertEquals(crontab.content, `${BACKUP}\n${line}\n`);
    assertEquals(crontab.writes, 1);
  });
});

Deno.test("installGuard - saves the plist owner-only, because it can hold tokens", async () => {
  await withHost(async (config) => {
    await installGuard(config, fakeCrontab(""));
    const saved = `${config.stateDir}/agent.plist`;
    assertEquals(await Deno.readTextFile(saved), "<plist/>");
    assertEquals((await Deno.stat(saved)).mode! & 0o777, 0o600);
  });
});

Deno.test("installGuard - an unreadable crontab is reported and never overwritten", async () => {
  await withHost(async (config) => {
    const crontab = fakeCrontab(`${BACKUP}\n`);
    crontab.read = () => Promise.reject(new Error("not permitted"));
    const result = await installGuard(config, crontab);
    assertEquals(result.ok, false);
    assertStringIncludes(result.message, "not permitted");
    assertEquals(crontab.writes, 0);
  });
});

Deno.test("removeGuard - removes its own line and the saved plist, and nothing else", async () => {
  await withHost(async (config) => {
    const crontab = fakeCrontab(`${BACKUP}\n`);
    await installGuard(config, crontab);
    assertEquals((await removeGuard(config.stateDir, crontab)).ok, true);
    assertEquals(crontab.content, `${BACKUP}\n`);
    const present = await Deno.stat(config.stateDir).then(
      () => true,
      () => false,
    );
    assertEquals(present, false);
    // A host that never had one is not an error.
    assertEquals((await removeGuard(config.stateDir, crontab)).ok, true);
  });
});

Deno.test("guardCronLine - quotes for the shell and escapes cron's own percent sign", () => {
  const line = guardCronLine("/Users/o'neil/100% Vibe", "/s");
  assertStringIncludes(line, `'/Users/o'\\''neil/100\\% Vibe/infra/host/`);
  assert(line.endsWith(GUARD_CRON_MARKER));
});
