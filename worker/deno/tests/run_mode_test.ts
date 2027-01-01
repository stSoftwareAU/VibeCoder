/**
 * Tests for the TypeScript side of the run mode (Issues #4146, #4, #6368).
 *
 * The rule (container is the default, `VIBE_RUN_MODE` beats `.config.json`
 * `run_mode`, a removed or unknown value fails loud, a missing container
 * runtime never changes the answer) is the Rust program's, and its tests sit
 * beside `container/vibecoder/src/run_mode.rs` and in
 * `container/vibecoder/tests/run_mode_cli.rs`.
 *
 * What stays here is the TypeScript that is still its own: the setting's
 * spelling, which the config validator and the CI coverage check read, and
 * the config surfaces. Each remaining caller of the program (`resolveRunMode`,
 * the `run-mode` command and the `mod.ts run-mode` entry) has a case showing
 * that it asks the program with the file and exactly the environment the
 * case states (Issues #944, #969), and returns its answer.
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

/** Write a `.config.json` into a fresh temp directory and return its path. */
async function configFileWith(body: unknown): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-run-mode-" });
  const path = `${dir}/.config.json`;
  await Deno.writeTextFile(path, JSON.stringify(body, null, 2));
  return path;
}

/** Remove the temp directory holding a config file written for one test. */
async function removeConfigFile(path: string): Promise<void> {
  await Deno.remove(path.slice(0, path.lastIndexOf("/")), { recursive: true });
}

// ---------------------------------------------------------------------------
// The setting's spelling, which the config validator and the CI coverage
// check still read in TypeScript
// ---------------------------------------------------------------------------

Deno.test("run mode - container is the only mode, the default, and the one isRunMode accepts", () => {
  // Containment is mandatory (Issue #4): container is the only run mode.
  assertEquals(DEFAULT_RUN_MODE, "container");
  assertEquals([...RUN_MODES], ["container"]);
  assertEquals([...REMOVED_RUN_MODES], ["native", "seatbelt"]);
  assertEquals(RUN_MODE_CONFIG_KEY, "run_mode");
  assertEquals(RUN_MODE_ENV, "VIBE_RUN_MODE");
  assert(isRunMode("container"));
  for (
    const value of ["native", "seatbelt", "Container", "podman", undefined]
  ) {
    assert(!isRunMode(value), String(value));
  }
});

// ---------------------------------------------------------------------------
// The callers of `vibecoder run-mode` (Issue #6368). The rule itself is
// tested beside container/vibecoder/src/run_mode.rs; these show that each
// TypeScript caller asks the program, with the file and environment it was
// given, and hands back the program's own answer or refusal.
// ---------------------------------------------------------------------------

/** The program's refusal of a removed mode, word for word. */
function removedRefusal(source: string, mode: string): string {
  return `${source} names the removed run mode "${mode}": containment is ` +
    "mandatory (Issue #4) — the worker runs only inside the container. " +
    'Remove "run_mode" from .config.json (or unset VIBE_RUN_MODE); ' +
    "./setup.sh installs the container runtime.";
}

Deno.test("run mode - resolveRunMode asks the program with the file and the environment it is given (Issue #6368)", async () => {
  const path = await configFileWith({ run_mode: "native" });
  try {
    // The file alone: the program's refusal comes back as the error, whole.
    const error = await assertRejects(
      () => resolveRunMode({ configFile: path, env: emptyEnv }),
      Error,
    );
    assertEquals(
      error.message,
      removedRefusal('Configuration key "run_mode"', "native"),
    );
    // The variable reaches the program, which puts it before the file.
    assertEquals(
      await resolveRunMode({
        configFile: path,
        env: envFrom({ [RUN_MODE_ENV]: "container" }),
      }),
      "container",
    );
  } finally {
    await removeConfigFile(path);
  }
});

Deno.test("run-mode command - answers through the program, from --config or else CONFIG_PATH (Issue #6368)", async () => {
  const path = await configFileWith({ run_mode: "seatbelt" });
  try {
    const none = await runModeCommand.execute(
      { config: "/nonexistent-run-mode-test/.config.json" },
      buildDefaultWorkerConfig(),
      emptyEnv,
    );
    assertEquals(none.success, true);
    assertEquals(none.message, "container");
    assertEquals(none.data, { mode: "container" });
    // A throw, not a failure result: mod.ts prints a returned message on
    // stdout, which a launcher's `$(...)` capture would take for the mode.
    for (
      const [args, env] of [
        [{ config: path }, emptyEnv],
        [{}, envFrom({ CONFIG_PATH: path })],
      ] as const
    ) {
      const error = await assertRejects(
        () => runModeCommand.execute(args, buildDefaultWorkerConfig(), env),
        Error,
      );
      assertEquals(
        error.message,
        removedRefusal('Configuration key "run_mode"', "seatbelt"),
      );
    }
  } finally {
    await removeConfigFile(path);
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
