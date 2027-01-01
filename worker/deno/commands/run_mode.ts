/**
 * run-mode command (Issues #4146, #6367).
 *
 * Prints the resolved run mode — `container`, the only one — so `run.sh` and
 * `run.ps1` never parse `.config.json` in shell.
 *
 * The rule is the Rust program's, `vibecoder run-mode` (Issue #6367), which
 * the launchers and `setup.sh` now start directly. This entry stays for a
 * caller that still runs `mod.ts run-mode [--config .config.json]`, and
 * answers through the same program: the one on PATH, or where the launcher
 * installs it (`$VIBE_STATE_DIR/bin`) when PATH has none or only one that
 * predates `run-mode`. A Deno started without `--allow-run`, as the launchers
 * before #6367 started it, cannot start the program and is told so. The entry
 * retires when the launchers move off Deno (#6239), or with #6249 at the
 * latest.
 *
 * Stdout carries exactly the mode and nothing else, so a launcher can capture
 * it with `MODE=$(… mod.ts run-mode)`. An unrecognised value — in the file or
 * in `VIBE_RUN_MODE` — is refused by the program, which this entry reports by
 * throwing: `mod.ts` prints the reason on stderr and exits non-zero, so stdout
 * stays empty rather than feeding a launcher an error message it would treat
 * as a mode (Issue #3234).
 *
 * The program re-reads the configuration file rather than taking the loaded
 * `WorkerConfig`: `mod.ts` falls back to the default configuration when a
 * config-optional command cannot load one, which would turn an invalid
 * `run_mode` into a silent `container`.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { resolveRunMode, type RunMode } from "../lib/run_mode.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";

/** What the command reports alongside the printed mode. */
export interface RunModeResult {
  /** The resolved mode, the same string printed on stdout. */
  mode: RunMode;
}

/**
 * The run-mode command, widened with the environment it reads (Issue #969).
 *
 * The extra parameter is optional and defaults to the process environment, so
 * the registry, `mod.ts` and every launcher see the {@link Command} interface
 * they always did. Given, the program sees `CONFIG_PATH` and `VIBE_RUN_MODE`
 * from it and nothing from the process.
 */
export interface RunModeCommand extends Command {
  execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
    env?: EnvLookup,
  ): Promise<CommandResult<RunModeResult>>;
}

export const runModeCommand: RunModeCommand = {
  name: "run-mode",
  description:
    "Print the resolved run mode — container, the only one (Issues #4146, #4). " +
    "Answered by vibecoder run-mode (#6367)",
  /**
   * @param args - Command arguments; `--config` names the configuration file.
   * @param _config - The loaded worker configuration, deliberately unused: the
   *   program re-reads the file so an invalid `run_mode` cannot be masked by
   *   `mod.ts` falling back to the default configuration.
   * @param env - Where `CONFIG_PATH` and `VIBE_RUN_MODE` are read from
   *   (Issue #969). Omitted, the program inherits the process environment.
   * @returns The resolved mode, printed verbatim on stdout.
   */
  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
    env?: EnvLookup,
  ): Promise<CommandResult<RunModeResult>> {
    const mode = await resolveRunMode({
      ...(typeof args["config"] === "string"
        ? { configFile: args["config"] as string }
        : {}),
      ...(env ? { env } : {}),
    });
    return {
      success: true,
      message: mode,
      data: { mode },
    };
  },
};
