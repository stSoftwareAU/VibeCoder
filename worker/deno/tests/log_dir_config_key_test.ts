/**
 * The log directory is pinned from `.config.json`, not from the environment
 * (Issue #873).
 *
 * Host-side operator configuration lives in `.config.json`. Before this suite
 * the only way to pin the log directory was `LAUNCH_LOG_DIR` or `LOG_DIR` — a
 * host environment variable — so a deployment that keeps its logs somewhere
 * other than the platform default could not say so in the file the rest of its
 * configuration lives in. `log_dir` is that key.
 *
 * The precedence the whole fleet shares: **`log_dir` wins, then the platform
 * default.** The two variables that used to sit between them, `LAUNCH_LOG_DIR`
 * and `LOG_DIR`, are ignored since Issue #1388 — on the host, `.config.json`
 * is the only configuration — and a host still exporting one is told so by
 * name.
 *
 * What this suite pins beyond the precedence itself:
 *
 *  - the launcher (`mod.ts log-dir`, which `run.sh`, `loop.sh` and `run.ps1`
 *    capture) and the worker (the container's writable log mount) resolve the
 *    **same** directory from the same key, so `launch-*.log` and
 *    `worker-*.log` cannot land in two places;
 *  - log compression keeps working on the pinned directory, because the
 *    cleanup and the gzip pass operate on the directory they are handed rather
 *    than on a re-spelled default.
 *
 * The rule is `vibecoder log-dir` now (Issue #6365); these cases ask it, with
 * the `log_dir` value written to a `.config.json` the program reads.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { LOG_DIR_CONFIG_KEY, resolveLogDir } from "../lib/log_dir.ts";
import { logDirCommand, resolveLogDirForCommand } from "../commands/log_dir.ts";
import { resolveContainerLaunchHostPathsWithLogDir } from "../lib/container_launch.ts";
import { cleanupWorkerLogs } from "../lib/worker_log_cleanup.ts";
import { gzipOldWorkerLogs } from "../lib/worker_log_gzip.ts";
import {
  detectUnknownConfigKeys,
  KNOWN_CONFIG_KEYS,
} from "../lib/config_unknown_keys.ts";
import { validateConfigFileJson } from "../lib/validation.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { logDirFor, onlyOn } from "./support/log_dir_program.ts";

const envFrom =
  (vars: Record<string, string>) => (name: string): string | undefined =>
    vars[name];

/** Write a `.config.json` holding exactly the given keys. */
async function writeConfig(
  dir: string,
  data: Record<string, unknown>,
): Promise<string> {
  const path = `${dir}/.config.json`;
  await Deno.writeTextFile(path, JSON.stringify(data, null, 2));
  return path;
}

const HOME = { HOME: "/home/vibe" };

// --- The key itself -------------------------------------------------------

Deno.test("log_dir - the config key pins the directory (Issue #873)", async () => {
  assertEquals(LOG_DIR_CONFIG_KEY, "log_dir");
  assertEquals(
    (await logDirFor(HOME, "/srv/vibe-logs")).logDir,
    "/srv/vibe-logs",
  );
});

Deno.test("log_dir - the config key expands a leading ~, as every path key does", async () => {
  assertEquals((await logDirFor(HOME, "~/logs")).logDir, "/home/vibe/logs");
  assertEquals((await logDirFor(HOME, "~")).logDir, "/home/vibe");
});

Deno.test("log_dir - the config key wins over both environment names", async () => {
  assertEquals(
    (await logDirFor(
      {
        ...HOME,
        LAUNCH_LOG_DIR: "/var/launch-logs",
        LOG_DIR: "/var/log/vibe-coder",
      },
      "/srv/vibe-logs",
    )).logDir,
    "/srv/vibe-logs",
  );
});

Deno.test({
  name:
    "log_dir - absent the key, the environment names are ignored (Issue #1388)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({ ...HOME, LOG_DIR: "/var/log/vibe-coder" })).logDir,
      "/home/vibe/.local/state/vibe-coder",
    );
    assertEquals(
      (await logDirFor(
        {
          ...HOME,
          LAUNCH_LOG_DIR: "/var/launch-logs",
          LOG_DIR: "/var/log/vibe-coder",
        },
        "",
      )).logDir,
      "/home/vibe/.local/state/vibe-coder",
      "a blank config value means unset, and the variables do not fill the gap",
    );
  },
});

Deno.test("log_dir - a still-exported variable is named, with the line to write instead (Issue #1388)", async () => {
  assertEquals((await logDirFor(HOME)).ignoredEnvironment, undefined);
  assertEquals(
    (await logDirFor({ ...HOME, LOG_DIR: "   " })).ignoredEnvironment,
    undefined,
    "a blank export never moved anything, so it is not worth a line",
  );
  const one = (await logDirFor({ ...HOME, LOG_DIR: "/var/log/vibe-coder" }))
    .ignoredEnvironment ?? "";
  assertStringIncludes(one, 'LOG_DIR="/var/log/vibe-coder" is set but ignored');
  assertStringIncludes(one, '"log_dir": "/var/log/vibe-coder"');
  assertStringIncludes(one, "Issue #1388");
  const both = (await logDirFor({
    ...HOME,
    LAUNCH_LOG_DIR: "/var/launch-logs",
    LOG_DIR: "/var/log/vibe",
  })).ignoredEnvironment ?? "";
  assertStringIncludes(both, 'LAUNCH_LOG_DIR="/var/launch-logs"');
  assertStringIncludes(both, 'LOG_DIR="/var/log/vibe"');
  assertStringIncludes(both, "are set but ignored");
});

Deno.test("log_dir - absent the key and the variables, the platform default applies", async () => {
  // A blank value is the same as no value: the program's own default.
  assertEquals(
    (await logDirFor(HOME, "   ")).logDir,
    (await logDirFor(HOME)).logDir,
  );
});

Deno.test("log_dir - a relative value is refused, naming the key", async () => {
  const error = await assertRejects(() => logDirFor(HOME, "logs"), Error);
  assert(
    error.message.includes(LOG_DIR_CONFIG_KEY),
    `the message must name the key: ${error.message}`,
  );
  assert(
    error.message.includes("logs"),
    `the message must quote the offending value: ${error.message}`,
  );
});

Deno.test("log_dir - a pinned directory silences the legacy-default notice", async () => {
  const home = await Deno.makeTempDir({ prefix: "logdir-pinned-" });
  try {
    await Deno.mkdir(`${home}/logs`);
    assertEquals(
      (await logDirFor({ HOME: home }, "/srv/vibe-logs")).notice,
      undefined,
      "the location is the operator's own choice; there is nothing to migrate",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

// --- Reading it out of the file -------------------------------------------

Deno.test("log_dir - the program reads the key from .config.json", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logdir-read-" });
  try {
    const path = await writeConfig(dir, { log_dir: "~/logs", repos: ["a/b"] });
    const env = envFrom(HOME);
    assertEquals(
      (await resolveLogDir({ configFile: path, env })).logDir,
      "/home/vibe/logs",
    );
    assertEquals(
      (await resolveLogDirForCommand({ configFile: path, env })).logDir,
      "/home/vibe/logs",
    );

    const without = await writeConfig(dir, { repos: ["a/b"] });
    assertEquals(
      (await resolveLogDir({ configFile: without, env })).logDir,
      (await logDirFor(HOME)).logDir,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("log_dir - a missing config file is not a pinned directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logdir-missing-" });
  try {
    assertEquals(
      (await resolveLogDir({
        configFile: `${dir}/.config.json`,
        env: envFrom(HOME),
      })).logDir,
      (await logDirFor(HOME)).logDir,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("log_dir - a broken config file fails loud rather than defaulting", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logdir-broken-" });
  try {
    const path = `${dir}/.config.json`;
    const ask = () => resolveLogDir({ configFile: path, env: envFrom(HOME) });
    const cases: [string, string][] = [
      ["{ not json", "is not readable JSON"],
      ["[1, 2]", "does not hold a JSON object"],
      [JSON.stringify({ log_dir: 42 }), 'key "log_dir" must be a string'],
    ];
    for (const [text, reason] of cases) {
      await Deno.writeTextFile(path, text);
      const error = await assertRejects(ask, Error);
      // Malformed JSON, a file that is not an object and a key of the wrong
      // type each name the file (Issue #6365).
      assertStringIncludes(error.message, path);
      assertStringIncludes(error.message, reason);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- The launcher and the worker agree ------------------------------------

Deno.test("log_dir - the launcher and the container mount resolve the same directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logdir-parity-" });
  try {
    const configFile = await writeConfig(dir, { log_dir: "~/logs" });
    const env = envFrom({ HOME: "/home/vibe", CONFIG_FILE: configFile });

    // What run.sh / loop.sh / run.ps1 capture from `log-dir`.
    const launcher = await resolveLogDirForCommand({ env, configFile });

    // What the container's writable log mount points at — where every
    // `worker-*.log` is actually written.
    const hostPaths = await resolveContainerLaunchHostPathsWithLogDir(
      "/opt/vibe-coder",
      env,
      "posix",
    );

    assertEquals(launcher.logDir, "/home/vibe/logs");
    assertEquals(
      hostPaths.logDir,
      launcher.logDir,
      "launch-*.log and worker-*.log must land in one directory",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name:
    "log_dir - the launcher ignores the variables and says so, then takes the default",
  ignore: onlyOn("linux"),
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "logdir-fallback-" });
    try {
      const configFile = await writeConfig(dir, { repos: ["a/b"] });
      const withEnv = await resolveLogDirForCommand({
        env: envFrom({
          HOME: "/home/vibe",
          LOG_DIR: "/var/log/vibe-coder",
          CONFIG_FILE: configFile,
        }),
        configFile,
      });
      assertEquals(withEnv.logDir, "/home/vibe/.local/state/vibe-coder");
      assertStringIncludes(
        withEnv.ignoredEnvironment ?? "",
        'LOG_DIR="/var/log/vibe-coder" is set but ignored',
        "the launcher tells the operator, by name, what it ignored",
      );

      const bare = await resolveLogDirForCommand({
        env: envFrom({ HOME: "/home/vibe", CONFIG_FILE: configFile }),
        configFile,
      });
      assertEquals(bare.logDir, "/home/vibe/.local/state/vibe-coder");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

// --- Compression still happens where the logs actually are ----------------

Deno.test("log_dir - compression and retention run on the pinned directory", async () => {
  const root = await Deno.makeTempDir({ prefix: "logdir-gzip-" });
  try {
    const pinned = `${root}/pinned-logs`;
    await Deno.mkdir(pinned);
    const configFile = await writeConfig(root, { log_dir: pinned });
    const env = envFrom({ HOME: root, CONFIG_FILE: configFile });

    const { logDir: resolved } = await resolveLogDirForCommand({
      env,
      configFile,
    });
    assertEquals(resolved, pinned, "the pinned directory is the resolved one");

    // A prior run's log, and the current one.
    const prior = `${resolved}/worker-20260101-000000.log`;
    const current = `${resolved}/worker-20260102-000000.log`;
    await Deno.writeTextFile(prior, "x".repeat(4096));
    await Deno.writeTextFile(current, "y".repeat(4096));

    const gzip = await gzipOldWorkerLogs(resolved, { currentLogFile: current });
    assertEquals(gzip.failures, []);
    assertEquals(gzip.compressed, [`${prior}.gz`]);

    // Retention keeps the compressed history: it must not strip the `.gz`
    // files just because the directory was pinned rather than defaulted.
    const cleanup = await cleanupWorkerLogs(resolved);
    assertEquals(cleanup.deleted, []);
    const remaining = new Set<string>();
    for await (const entry of Deno.readDir(resolved)) remaining.add(entry.name);
    assert(
      remaining.has("worker-20260101-000000.log.gz"),
      `the compressed prior log survived: ${[...remaining].join(", ")}`,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// --- Registered, validated, and reachable through the command -------------

Deno.test("log_dir - is a recognised config key", async () => {
  assert(
    KNOWN_CONFIG_KEYS.has(LOG_DIR_CONFIG_KEY),
    "an unregistered key earns the operator a spurious unknown-key warning",
  );
  assertEquals(detectUnknownConfigKeys({ log_dir: "~/logs" }), []);
});

Deno.test("log_dir - the config validator refuses a value that is not a path", async () => {
  const notAString = validateConfigFileJson({ log_dir: 42 });
  assertEquals(notAString.ok, false);

  const relative = validateConfigFileJson({ log_dir: "logs" });
  assertEquals(relative.ok, false);
  if (!relative.ok) {
    assertEquals(relative.error.field, LOG_DIR_CONFIG_KEY);
    assert(
      relative.error.message.includes("absolute"),
      `the message must say what is wanted: ${relative.error.message}`,
    );
  }

  assertEquals(validateConfigFileJson({ log_dir: "~/logs" }).ok, true);
  assertEquals(validateConfigFileJson({ log_dir: "/srv/logs" }).ok, true);
});

Deno.test("log_dir - the log-dir command reports the configured directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "logdir-command-" });
  try {
    const configFile = await writeConfig(dir, { log_dir: `${dir}/pinned` });
    const result = await logDirCommand.execute(
      { config: configFile },
      buildDefaultWorkerConfig(),
    );
    assertEquals(result.success, true);
    assertEquals(result.message, `${dir}/pinned`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
