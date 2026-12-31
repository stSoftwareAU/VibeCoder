/**
 * log-dir command (Issue #873).
 *
 * Prints the host log directory so `run.sh`, `loop.sh` and `run.ps1` never
 * spell the resolution themselves — mirroring how they already delegate to
 * `run-mode` and `container-launch-plan`. Issue #872 unified the overrides and
 * left three copies of the *default* behind, in bash, PowerShell and
 * TypeScript; Issue #873 moved that default onto the platform's own standard
 * location, which only stays one default if there is only one copy of it.
 *
 * The rule is the Rust program's, `vibecoder log-dir` (Issue #6365), which the
 * launchers now start directly. This entry stays for a caller that still
 * runs `mod.ts log-dir [--config .config.json]`, and answers through the same
 * program: the one on PATH, or where the launcher installs it
 * (`$VIBE_STATE_DIR/bin`) when PATH has none or only one that predates
 * `log-dir`. A Deno started without `--allow-run`, as the launchers before
 * #6365 started it, cannot start the program and is told so. The entry
 * retires when the launchers move off Deno (#6239), or with #6249 at the
 * latest.
 *
 * The `.config.json` `log_dir` key is the only way to move the directory
 * (Issues #873, #1388): on the host, `.config.json` is the only configuration,
 * and the `LAUNCH_LOG_DIR` / `LOG_DIR` variables that used to sit between the
 * key and the default are ignored — loudly, by name, on stderr, so a host that
 * still exports one learns which key replaces it. The key is read from the
 * file here rather than through the loaded `WorkerConfig`: `mod.ts` falls back
 * to the default configuration for a config-optional command, which would turn
 * a broken config file into a silent platform default — the same reason
 * `run-mode` re-reads the file.
 *
 * Stdout carries exactly the directory and nothing else, so a launcher can
 * capture it with `dir=$(… mod.ts log-dir)`. The legacy-location notice and
 * the ignored-variable notice go to **stderr**, where they reach the operator
 * without being captured as part of the path — and the command returns **no**
 * `data`, because `mod.ts`
 * appends a result's `data` to stdout as JSON under `OUTPUT_JSON=true`
 * (mod.ts `outputResult`). A launcher capturing this path would then read `}`
 * on a host that exports that variable, which is precisely the silently-wrong
 * path this command exists to prevent.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import type { EnvLookup } from "../lib/env_lookup.ts";
import { type LogDirResult, resolveLogDir } from "../lib/log_dir.ts";

export type { LogDirResult };

/** Everything the command reads, injected so the tests need no real host. */
export interface ResolveLogDirForCommandOptions {
  /** Environment the program sees. Defaults to the process environment. */
  env?: EnvLookup;
  /**
   * The configuration file to read `log_dir` from. Defaults to the host's
   * own, resolved from `CONFIG_FILE`/`CONFIG_PATH` in the current directory.
   */
  configFile?: string;
  /** The program to start. Tests name one; omitted, it is found on PATH. */
  binary?: string;
}

/**
 * Resolve the directory and the notices together, through the Rust program.
 *
 * @throws With the program's reason, e.g. when neither HOME nor USERPROFILE
 *   is set — a launcher must not be handed a path relative to nothing
 */
export function resolveLogDirForCommand(
  options: ResolveLogDirForCommandOptions = {},
): Promise<LogDirResult> {
  return resolveLogDir(options);
}

export const logDirCommand: Command = {
  name: "log-dir",
  description:
    'Print the host log directory — the .config.json "log_dir" key, else ' +
    "the platform default; LAUNCH_LOG_DIR and LOG_DIR are ignored " +
    "(Issues #872, #873, #1388). Answered by vibecoder log-dir (#6365)",
  /**
   * @param args - `--config` names the configuration file to read `log_dir`
   *   from; omitted, the host's own is used.
   * @param _config - Unused: the program re-reads the file so a broken one
   *   cannot be masked by `mod.ts` falling back to the default configuration.
   * @returns The resolved directory, printed verbatim on stdout.
   */
  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult> {
    const resolved = await resolveLogDirForCommand(
      typeof args["config"] === "string"
        ? { configFile: args["config"] as string }
        : {},
    );
    // Both notices belong on stderr: stdout is the captured path.
    if (resolved.ignoredEnvironment) console.error(resolved.ignoredEnvironment);
    if (resolved.notice) console.error(resolved.notice);
    // No `data`: see the module comment — it would be appended to stdout as
    // JSON under OUTPUT_JSON=true and captured as part of the path.
    return {
      success: true,
      message: resolved.logDir,
    };
  },
};
