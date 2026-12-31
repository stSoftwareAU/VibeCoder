/**
 * Where the fleet's logs live (Issues #872, #873, #1388).
 *
 * The rule now lives in the Rust program, `vibecoder log-dir`
 * (`container/vibecoder/src/log_dir.rs`, Issue #6365): the `.config.json`
 * `log_dir` key, else the platform's own location. `LAUNCH_LOG_DIR` and
 * `LOG_DIR` are ignored and named. The launchers start the program directly;
 * TypeScript that still needs the directory asks the same program here, so
 * there is one copy of the rule and no TypeScript fallback.
 *
 * | Platform | Default                                                        |
 * | -------- | -------------------------------------------------------------- |
 * | Linux    | `$XDG_STATE_HOME/vibe-coder`, else `~/.local/state/vibe-coder`  |
 * | macOS    | `~/Library/Logs/vibe-coder`                                     |
 * | Windows  | `%LOCALAPPDATA%\vibe-coder\logs`                                |
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type { EnvLookup } from "./env_lookup.ts";
import { askHostProgram, refusal } from "./host_program.ts";

/**
 * The `.config.json` key that pins the directory — the only way to move it.
 * The validator checks it; the Rust reads it.
 */
export const LOG_DIR_CONFIG_KEY = "log_dir";

/**
 * The variables the program reads. A caller that hands in its own
 * environment passes these and nothing else, so the answer cannot come from
 * the test process's own environment.
 */
const LOG_DIR_ENV_NAMES = [
  "HOME",
  "USERPROFILE",
  "XDG_STATE_HOME",
  "LOCALAPPDATA",
  "LAUNCH_LOG_DIR",
  "LOG_DIR",
  "CONFIG_FILE",
  "CONFIG_PATH",
] as const;

/** What `log-dir` answered. */
export interface LogDirResult {
  /** The resolved directory, the line the program printed on stdout. */
  logDir: string;
  /** The legacy-default notice, when this host has one to hear. */
  notice?: string;
  /** The line naming an ignored `LAUNCH_LOG_DIR` / `LOG_DIR` (Issue #1388). */
  ignoredEnvironment?: string;
}

/** What {@link resolveLogDir} needs. */
export interface ResolveLogDirOptions {
  /**
   * The configuration file to read `log_dir` from. Omitted, the program
   * resolves `.config.json` in {@link cwd}, or the file `CONFIG_FILE` or
   * `CONFIG_PATH` names.
   */
  configFile?: string;
  /**
   * The environment the program sees. Omitted, it inherits this process's.
   * Given, only the variables the rule reads are passed, from this lookup.
   */
  env?: EnvLookup;
  /** The checkout the default configuration file is found in. */
  cwd?: string;
  /** The program to start. Tests name one; omitted, it is found on PATH. */
  binary?: string;
}

/** What is asked, for every call. */
const QUESTION = {
  subcommand: "log-dir",
  subject: "the log directory",
  envNames: LOG_DIR_ENV_NAMES,
} as const;

/**
 * Ask the Rust program for the host log directory.
 *
 * @throws With the program's own message when it refuses (a broken
 *   configuration, a relative `log_dir`, no home directory), and naming
 *   `log-dir` when the program cannot be started or does not answer
 */
export async function resolveLogDir(
  options: ResolveLogDirOptions = {},
): Promise<LogDirResult> {
  const answer = await askHostProgram({
    ...QUESTION,
    args: options.configFile !== undefined
      ? ["--config", options.configFile]
      : [],
    env: options.env,
    cwd: options.cwd,
    binary: options.binary,
  });
  const refused = refusal(answer, QUESTION);
  if (refused) throw refused;
  const { binary, output } = answer;
  const lines = output.stdout.split(/\r?\n/).filter((line) => line !== "");
  const logDir = lines.at(-1);
  if (!logDir) throw new Error(`${binary} log-dir printed no directory`);
  const result: LogDirResult = { logDir };
  for (const line of output.stderr.trim().split(/\r?\n/)) {
    if (line.includes("set but ignored (Issue #1388)")) {
      result.ignoredEnvironment = line;
    } else if (line.startsWith("[log-dir] ")) {
      result.notice = line;
    }
  }
  return result;
}
