/**
 * Where `log-dir`'s callers find the host program, and what a caller does
 * when none can answer (Issue #6365, PR #6522 review).
 *
 * - A supervisor started before the update has no `$VIBE_STATE_DIR/bin` on
 *   its PATH: `mod.ts log-dir` must still reach the program installed there.
 * - An older `vibecoder` on PATH (an old `cargo install`) that predates
 *   `log-dir` must not hide the installed one.
 * - `container-restart-backoff` needs the directory only for the quota-pause
 *   marker. With no usable program it must still count the failure and back
 *   off, or a host that cannot build the program would fail every cycle with
 *   no backoff and no escalation.
 *
 * Each case runs the real entry point in a child with a PATH of its own.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { realVibecoderPath } from "./support/log_dir_program.ts";

/** Join path segments with "/": the suite runs on POSIX hosts only. */
const join = (...parts: string[]): string => parts.join("/");

const MOD = new URL("../mod.ts", import.meta.url).pathname;
const LOCK = new URL("../deno.lock", import.meta.url).pathname;
const decoder = new TextDecoder();

/** Run `mod.ts <command>` with a PATH of `bin` plus the system directories. */
async function runMod(
  root: string,
  bin: string,
  command: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--frozen",
      `--lock=${LOCK}`,
      "--allow-env",
      "--allow-read",
      "--allow-write",
      "--allow-run",
      MOD,
      ...command,
    ],
    cwd: root,
    clearEnv: true,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
      HOME: join(root, "home"),
      VIBE_STATE_DIR: join(root, "state"),
      CONFIG_FILE: join(root, "config.json"),
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
  };
}

/** A sandbox with a pinned log directory and empty PATH and state bins. */
async function sandbox(): Promise<{ root: string; bin: string; logs: string }> {
  const root = await Deno.makeTempDir({ prefix: "log-dir-installed-" });
  const bin = join(root, "path-bin");
  const logs = join(root, "logs");
  await Deno.mkdir(bin);
  await Deno.mkdir(join(root, "home"));
  await Deno.mkdir(join(root, "state", "bin"), { recursive: true });
  await Deno.writeTextFile(
    join(root, "config.json"),
    JSON.stringify({ log_dir: logs }),
  );
  return { root, bin, logs };
}

/** Put the real program where the launcher installs it. */
async function install(root: string): Promise<void> {
  await Deno.symlink(
    realVibecoderPath(),
    join(root, "state", "bin", "vibecoder"),
  );
}

const permissions = { run: true, read: true, write: true, env: true };
const ignore = Deno.build.os === "windows";

Deno.test({
  name:
    "mod.ts log-dir - answers through the installed program when PATH has none (Issue #6365)",
  permissions,
  ignore,
  async fn() {
    const { root, bin, logs } = await sandbox();
    try {
      await install(root);
      const result = await runMod(root, bin, ["log-dir"]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.trim(), logs);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "mod.ts log-dir - an older program on PATH that predates log-dir does not hide the installed one (Issue #6365)",
  permissions,
  ignore,
  async fn() {
    const { root, bin, logs } = await sandbox();
    try {
      await install(root);
      // What a 0.4.0 build answers: it has no log-dir subcommand.
      await Deno.writeTextFile(
        join(bin, "vibecoder"),
        "#!/bin/sh\necho 'vibecoder: unknown subcommand: log-dir' >&2\nexit 2\n",
        { mode: 0o755 },
      );
      const result = await runMod(root, bin, ["log-dir"]);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout.trim(), logs);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "mod.ts log-dir - with only a program that predates log-dir, the refusal is named (Issue #6365)",
  permissions,
  ignore,
  async fn() {
    const { root, bin } = await sandbox();
    try {
      await Deno.writeTextFile(
        join(bin, "vibecoder"),
        "#!/bin/sh\necho 'vibecoder: unknown subcommand: log-dir' >&2\nexit 2\n",
        { mode: 0o755 },
      );
      const result = await runMod(root, bin, ["log-dir"]);
      assert(result.code !== 0);
      assertEquals(result.stdout.trim(), "");
      assertStringIncludes(result.stderr, "unknown subcommand: log-dir");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "container-restart-backoff - with no usable log-dir answer, failures are still counted and backed off (Issues #6365, #6580)",
  permissions,
  ignore,
  async fn() {
    const { root, bin } = await sandbox();
    try {
      // A program that predates log-dir. Since Issue #6580 the recorder
      // asks the program for its decision and state, so those steps are
      // handed to the real one; with no program at all the recorder fails
      // loud (tests/container_restart_program_6580_test.ts). Issue #6580:
      // "When the program is missing or fails, `container-restart-backoff`
      // exits non-zero naming `container-restart-backoff` and the error, and
      // prints no interval".
      await Deno.writeTextFile(
        join(bin, "vibecoder"),
        "#!/bin/sh\n" +
          'if [ "$1" = log-dir ]; then\n' +
          "  echo 'vibecoder: unknown subcommand: log-dir' >&2\n" +
          "  exit 1\n" +
          "fi\n" +
          `exec '${realVibecoderPath(bin)}' "$@"\n`,
        { mode: 0o755 },
      );
      await Deno.mkdir(join(root, "work"));
      const record = () =>
        runMod(root, bin, [
          "container-restart-backoff",
          "--exit-status",
          "1",
          "--work-dir",
          join(root, "work"),
          "--state-dir",
          join(root, "state"),
          "--phase-file",
          join(root, "state", "no-phase"),
          "--base-sleep-seconds",
          "10",
        ]);
      const intervals: number[] = [];
      for (let call = 0; call < 2; call++) {
        const result = await record();
        assertEquals(result.code, 0, result.stderr);
        const last = result.stdout.trim().split("\n").at(-1) ?? "";
        assert(/^[0-9]+$/.test(last), `an interval, not ${last}`);
        intervals.push(Number(last));
        assertStringIncludes(result.stderr, "no quota-pause marker was read");
        assertStringIncludes(result.stderr, "log-dir");
      }
      // The second consecutive failure waits longer than the first.
      const [first = 0, second = 0] = intervals;
      assert(second > first, `${intervals}`);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
