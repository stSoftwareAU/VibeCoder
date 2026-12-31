/**
 * Tests for run_mode.ts — the container/native run-mode setting (Issue #4146,
 * parent #4145, milestone #4060).
 *
 * The setting is the spelling every launcher and `setup.sh` reads, so these
 * tests pin the three things that must never drift: container is the default,
 * `VIBE_RUN_MODE` beats `.config.json` `run_mode`, and an unrecognised value
 * fails loudly naming both valid modes instead of being coerced to a default.
 *
 * They also pin the invariant that gives the setting its meaning: nothing in
 * the resolver may select `native` because a container runtime is missing. A
 * missing runtime in container mode stays the fatal error it is today, so the
 * only way to run natively is an explicit opt-in.
 *
 * Since Issue #6367 the rule is the Rust program's (`vibecoder run-mode`), and
 * every case here asks it: `resolveRunMode` and the `mod.ts run-mode` entry
 * both start the program with the configuration file and exactly the
 * environment the case states, so nothing comes from the test process
 * (Issues #944, #969).
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  DEFAULT_RUN_MODE,
  isRunMode,
  REMOVED_RUN_MODES,
  resolveRunMode,
  RUN_MODE_CONFIG_KEY,
  RUN_MODE_ENV,
  RUN_MODES,
} from "../lib/run_mode.ts";
import { runModeCommand } from "../commands/run_mode.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { validateConfigFileJson } from "../lib/validation.ts";
import { KNOWN_CONFIG_KEYS } from "../lib/config_unknown_keys.ts";
import { loadConfig } from "../lib/config.ts";
import { runWorker } from "../lib/run_worker.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";

/** Write a `.config.json` into a fresh temp directory and return its path. */
async function configFileWith(body: unknown): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-run-mode-" });
  const path = `${dir}/.config.json`;
  await Deno.writeTextFile(path, JSON.stringify(body, null, 2));
  return path;
}

/**
 * Ask the program, as a caller does, with `configured` as the file's
 * `run_mode` (no file when undefined) and exactly `env` as its environment.
 */
async function ask(
  configured: string | undefined,
  env: EnvLookup,
): Promise<string> {
  const path = configured === undefined
    ? "/nonexistent-run-mode-test/.config.json"
    : await configFileWith({ [RUN_MODE_CONFIG_KEY]: configured });
  try {
    return await resolveRunMode({ configFile: path, env });
  } finally {
    if (configured !== undefined) await removeConfigFile(path);
  }
}

/** Remove the temp directory holding a config file written for one test. */
async function removeConfigFile(path: string): Promise<void> {
  await Deno.remove(path.slice(0, path.lastIndexOf("/")), { recursive: true });
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

Deno.test("run mode - defaults to container with no configuration and no environment", async () => {
  assertEquals(await ask(undefined, emptyEnv), "container");
  assertEquals(DEFAULT_RUN_MODE, "container");
  // Containment is mandatory (Issue #4): container is the only run mode.
  assertEquals([...RUN_MODES], ["container"]);
});

Deno.test("run mode - .config.json run_mode may name container explicitly", async () => {
  assertEquals(
    await ask("container", emptyEnv),
    "container",
  );
});

Deno.test("run mode - VIBE_RUN_MODE may name container explicitly", async () => {
  assertEquals(
    await ask(undefined, envFrom({ [RUN_MODE_ENV]: "container" })),
    "container",
  );
});

Deno.test("run mode - the environment wins over .config.json: a valid override rescues a removed configured mode", async () => {
  assertEquals(
    await ask("native", envFrom({ [RUN_MODE_ENV]: "container" })),
    "container",
  );
});

Deno.test("run mode - surrounding whitespace is tolerated, a blank value is not a selection", async () => {
  assertEquals(
    await ask(undefined, envFrom({ [RUN_MODE_ENV]: "  container  " })),
    "container",
  );
  // A blank override falls through to the configured value rather than
  // overriding it with nothing.
  assertEquals(
    await ask("container", envFrom({ [RUN_MODE_ENV]: "  " })),
    "container",
  );
  assertEquals(
    await ask("  ", emptyEnv),
    "container",
  );
});

// ---------------------------------------------------------------------------
// Fail loud — no silent coercion (Issue #3234)
// ---------------------------------------------------------------------------

Deno.test("run mode - an unrecognised .config.json value throws, naming the only mode", async () => {
  const error = await assertRejects(
    () => ask("host", emptyEnv),
    Error,
  );
  assertStringIncludes(error.message, "container");
  assertStringIncludes(error.message, RUN_MODE_CONFIG_KEY);
});

Deno.test("run mode - an unrecognised VIBE_RUN_MODE value throws, naming the variable", async () => {
  const error = await assertRejects(
    () => ask(undefined, envFrom({ [RUN_MODE_ENV]: "docker" })),
    Error,
  );
  assertStringIncludes(error.message, RUN_MODE_ENV);
  assertStringIncludes(error.message, "container");
});

Deno.test("run mode - the removed modes fail loud with the removal explained, wherever they were set (Issue #4)", async () => {
  for (const removed of REMOVED_RUN_MODES) {
    const fromConfig = await assertRejects(
      () => ask(removed, emptyEnv),
      Error,
    );
    assertStringIncludes(fromConfig.message, "removed");
    assertStringIncludes(fromConfig.message, "Issue #4");
    assertStringIncludes(fromConfig.message, RUN_MODE_CONFIG_KEY);
    assertStringIncludes(fromConfig.message, removed);

    const fromEnv = await assertRejects(
      () => ask(undefined, envFrom({ [RUN_MODE_ENV]: removed })),
      Error,
    );
    assertStringIncludes(fromEnv.message, RUN_MODE_ENV);
    assertStringIncludes(fromEnv.message, "removed");
    // Never coerced: a host that asked for a host-mode run must not be
    // silently run in the container it did not know it was getting.
    assert(!isRunMode(removed));
  }
  assertEquals([...REMOVED_RUN_MODES], ["native", "seatbelt"]);
});

Deno.test("run mode - case variants are rejected rather than normalised", async () => {
  await assertRejects(() => ask("Container", emptyEnv));
  await assertRejects(() =>
    ask(undefined, envFrom({ [RUN_MODE_ENV]: "CONTAINER" }))
  );
});

Deno.test("run mode - a stated container is returned and isRunMode guards it", async () => {
  assertEquals(await ask("container", emptyEnv), "container");
  assert(isRunMode("container"));
  assert(!isRunMode("native"));
  assert(!isRunMode("podman"));
  assert(!isRunMode(undefined));
});

// ---------------------------------------------------------------------------
// No auto-fallback — a missing runtime never selects native
// ---------------------------------------------------------------------------

Deno.test("run mode - an absent container runtime never changes the result", async () => {
  // An environment with no runtime reachable at all: an empty PATH, no
  // DOCKER_HOST, no CONTAINER_HOST. Container mode stays selected, so the
  // missing runtime stays the fatal error it is rather than a demotion to
  // any host-mode run (there is none).
  const noRuntime = envFrom({ PATH: "", HOME: "/tmp" });
  assertEquals(await ask(undefined, noRuntime), "container");
  assertEquals(
    await ask("container", noRuntime),
    "container",
  );
});

// ---------------------------------------------------------------------------
// The CLI contract `run.sh` will capture with $(...)
// ---------------------------------------------------------------------------

Deno.test("run-mode command - prints exactly the resolved mode with no configuration", async () => {
  const result = await runModeCommand.execute(
    { config: "/nonexistent/.config.json" },
    buildDefaultWorkerConfig(),
    emptyEnv,
  );
  assertEquals(result.success, true);
  assertEquals(result.message, "container");
});

Deno.test("run-mode command - reads run_mode out of the configuration file", async () => {
  const path = await configFileWith({ run_mode: "container" });
  try {
    const result = await runModeCommand.execute(
      { config: path },
      buildDefaultWorkerConfig(),
      emptyEnv,
    );
    assertEquals(result.success, true);
    assertEquals(result.message, "container");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - a configured removed mode fails loud with the removal explained (Issue #4)", async () => {
  const path = await configFileWith({ run_mode: "native" });
  try {
    const error = await assertRejects(
      () =>
        runModeCommand.execute(
          { config: path },
          buildDefaultWorkerConfig(),
          emptyEnv,
        ),
      Error,
    );
    assertStringIncludes(error.message, "removed");
    assertStringIncludes(error.message, "Issue #4");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - VIBE_RUN_MODE overrides the configuration file", async () => {
  const path = await configFileWith({ run_mode: "native" });
  try {
    const result = await runModeCommand.execute(
      { config: path },
      buildDefaultWorkerConfig(),
      envFrom({ [RUN_MODE_ENV]: "container" }),
    );
    assertEquals(result.message, "container");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - honours CONFIG_PATH when no --config is given", async () => {
  // A removed mode in the file CONFIG_PATH names is what proves the file
  // was read: the default alone would print container either way.
  const path = await configFileWith({ run_mode: "native" });
  try {
    const error = await assertRejects(
      () =>
        runModeCommand.execute(
          {},
          buildDefaultWorkerConfig(),
          envFrom({ CONFIG_PATH: path }),
        ),
      Error,
    );
    assertStringIncludes(error.message, "removed");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - an invalid configured value fails, leaving stdout empty", async () => {
  const path = await configFileWith({ run_mode: "vm" });
  try {
    // The command throws rather than returning a failure result: `mod.ts`
    // prints a returned message on stdout, which would corrupt the
    // `$(...)` capture in `run.sh`. A throw exits non-zero with the reason
    // on stderr instead.
    const error = await assertRejects(
      () =>
        runModeCommand.execute(
          { config: path },
          buildDefaultWorkerConfig(),
          emptyEnv,
        ),
      Error,
    );
    assertStringIncludes(error.message, "container");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - an invalid VIBE_RUN_MODE fails", async () => {
  const error = await assertRejects(
    () =>
      runModeCommand.execute(
        { config: "/nonexistent/.config.json" },
        buildDefaultWorkerConfig(),
        envFrom({ [RUN_MODE_ENV]: "host" }),
      ),
    Error,
  );
  assertStringIncludes(error.message, RUN_MODE_ENV);
});

Deno.test("run-mode command - a non-string run_mode fails rather than being ignored", async () => {
  const path = await configFileWith({ run_mode: true });
  try {
    const error = await assertRejects(
      () =>
        runModeCommand.execute(
          { config: path },
          buildDefaultWorkerConfig(),
          emptyEnv,
        ),
      Error,
    );
    assertStringIncludes(error.message, RUN_MODE_CONFIG_KEY);
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - unparseable configuration fails rather than defaulting", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-run-mode-" });
  const path = `${dir}/.config.json`;
  await Deno.writeTextFile(path, "{ not json");
  try {
    const error = await assertRejects(
      () =>
        runModeCommand.execute(
          { config: path },
          buildDefaultWorkerConfig(),
          emptyEnv,
        ),
      Error,
    );
    assertStringIncludes(error.message, path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Run `mod.ts run-mode` in an empty directory with these permissions. */
async function modRunMode(
  permissions: string[],
  env: Record<string, string> = {},
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const cwd = await Deno.makeTempDir({ prefix: "vibe-run-mode-entry-" });
  try {
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        `--lock=${new URL("../deno.lock", import.meta.url).pathname}`,
        ...permissions,
        new URL("../mod.ts", import.meta.url).pathname,
        "run-mode",
      ],
      cwd,
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "",
        DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
        HOME: cwd,
        ...env,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      success: output.success,
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
    };
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
}

Deno.test("run-mode command - mod.ts run-mode answers through the program, printing the mode alone (Issue #6367)", async () => {
  const output = await modRunMode([
    "--allow-env",
    "--allow-read",
    "--allow-run",
  ]);
  assertEquals(output.success, true, output.stderr);
  assertEquals(output.stdout.trim(), "container");
  const refused = await modRunMode(
    ["--allow-env", "--allow-read", "--allow-run"],
    { [RUN_MODE_ENV]: "seatbelt" },
  );
  assertEquals(refused.success, false);
  assertEquals(refused.stdout.trim(), "");
  assertStringIncludes(
    refused.stderr,
    'VIBE_RUN_MODE names the removed run mode "seatbelt"',
  );
});

Deno.test("run-mode command - a Deno without run access is told what to change, and fails (Issue #6367)", async () => {
  // The launchers before Issue #6367 ran `mod.ts run-mode` with
  // `--allow-env --allow-read`. The answer now comes from the program, which
  // such a Deno cannot start: the command fails, naming itself and the fix,
  // and prints nothing a launcher could take for a mode.
  const output = await modRunMode(["--allow-env", "--allow-read"]);
  assertEquals(output.success, false);
  assertEquals(output.stdout.trim(), "");
  assertStringIncludes(
    output.stderr,
    "run-mode is answered by the vibecoder program",
  );
  assertStringIncludes(output.stderr, "--allow-run");
});

Deno.test("run mode - a program that cannot be started is named, with the command, and nothing is returned (Issue #6367)", async () => {
  const error = await assertRejects(
    () =>
      resolveRunMode({
        binary: "/nonexistent-run-mode-test/vibecoder",
        env: emptyEnv,
      }),
    Error,
  );
  assertStringIncludes(
    error.message,
    "Cannot resolve the run mode: could not run " +
      "/nonexistent-run-mode-test/vibecoder run-mode (",
  );
  assertStringIncludes(error.message, "install the host program");
});

Deno.test("run-mode command - is registered in the worker command registry", async () => {
  const { createDefaultRegistry } = await import("../mod.ts");
  const registry = createDefaultRegistry();
  assert(registry.has("run-mode"), "run-mode is not registered in mod.ts");
});

// ---------------------------------------------------------------------------
// Config surfaces
// ---------------------------------------------------------------------------

Deno.test("run mode - the default worker config carries the container default", () => {
  assertEquals(buildDefaultWorkerConfig().runMode, "container");
});

Deno.test("run mode - loadConfig resolves run_mode from the configuration file", async () => {
  const path = await configFileWith({ run_mode: "container" });
  try {
    const config = await loadConfig(path, { env: emptyEnv });
    assertEquals(config.runMode, "container");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run mode - loadConfig rejects a removed run_mode rather than coercing it (Issue #4)", async () => {
  const path = await configFileWith({ run_mode: "seatbelt" });
  try {
    const error = await assertRejects(
      () => loadConfig(path, { env: emptyEnv }),
      Error,
    );
    assertStringIncludes(error.message, "removed");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run mode - loadConfig defaults to container when run_mode is absent", async () => {
  const path = await configFileWith({});
  try {
    const config = await loadConfig(path, { env: emptyEnv });
    assertEquals(config.runMode, "container");
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run mode - the worker logs the mode it resolved for the run", async () => {
  const lines: string[] = [];
  const config = {
    ...buildDefaultWorkerConfig(),
    runMode: "container" as const,
  };

  const result = await runWorker(
    {
      baseDir: "/repo",
      config,
      pid: 4242,
      env: (name: string) =>
        ({ HOME: "/home/worker", PATH: "/bin", WORK_DIR: "/work" })[name],
    },
    {
      evaluateRunGuard: () =>
        Promise.resolve({ action: "proceed", reason: "no PID file" }),
      claimPidFile: () => Promise.resolve(),
      bootstrap: () =>
        Promise.resolve({
          ok: true,
          env: {
            PATH: "/bin",
            VIBE_RUN_ID: "run-1",
            VIBE_SIDE_REPO_CLONE_ARGS: "",
            WORKER_LOG_FILE: "",
            LOG_FILE: "",
          },
          stepsRun: [],
          defaultBranch: "main",
        }),
      validateConfig: () => {},
      checkCredentials: () => Promise.resolve(null),
      resolveGithubUser: () => Promise.resolve("octocat"),
      assertIdentity: () => null,
      logGhScopes: () => Promise.resolve(),
      runHousekeeping: () => Promise.resolve(),
      runMainLoop: () =>
        Promise.resolve({ success: true, message: "planned shutdown" }),
      cleanup: () => Promise.resolve(),
      setEnv: () => {},
      log: (message: string) => lines.push(message),
      logError: () => {},
    },
  );

  assertEquals(result.outcome, "completed");
  assert(
    lines.some((line) => line.includes("run mode: container")),
    `expected the resolved run mode in the startup log, got: ${
      lines.join(" | ")
    }`,
  );
});

Deno.test("run mode - validateConfigFileJson accepts container and rejects anything else, naming a removed mode as removed", () => {
  for (const mode of RUN_MODES) {
    const result = validateConfigFileJson({ run_mode: mode });
    assertEquals(result.ok, true, `${mode} must be accepted`);
  }

  const invalid = validateConfigFileJson({ run_mode: "vm" });
  assertEquals(invalid.ok, false);
  if (!invalid.ok) {
    assertEquals(invalid.error.field, RUN_MODE_CONFIG_KEY);
    assertStringIncludes(invalid.error.message, "container");
  }

  const removed = validateConfigFileJson({ run_mode: "native" });
  assertEquals(removed.ok, false);
  if (!removed.ok) {
    assertEquals(removed.error.field, RUN_MODE_CONFIG_KEY);
    assertStringIncludes(removed.error.message, "removed");
    assertStringIncludes(removed.error.message, "Issue #4");
  }

  const wrongType = validateConfigFileJson({ run_mode: 3 });
  assertEquals(wrongType.ok, false);
});

Deno.test("run mode - run_mode is a recognised configuration key", () => {
  assert(
    KNOWN_CONFIG_KEYS.has(RUN_MODE_CONFIG_KEY),
    "run_mode must be a known key or operators get a spurious unknown-key warning",
  );
});

// Issue #97: the "shell defaults carry the same container default" test was
// removed with worker/shared/config_defaults.sh. It was already stale since
// Issue #4 — the launchers read `mod.ts run-mode`, not the shell shim — so
// the shim's RUN_MODE default no longer feeds any launcher. `DEFAULT_RUN_MODE`
// remains the single source of truth, exercised by the tests above.
