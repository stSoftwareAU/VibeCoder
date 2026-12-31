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

import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import {
  installedVibecoderPath,
  VIBECODER_BINARY,
} from "./vibecoder_binary.ts";
import { runWithTimeout, type SubprocessResult } from "./subprocess_timeout.ts";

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

/**
 * `lookup`, reading a variable this Deno may not read as unset. A script
 * granted only `--allow-env=HOME,XDG_STATE_HOME` still resolves its log
 * directory from what it can see, as it did before the rule moved.
 */
function readableOnly(lookup: EnvLookup): EnvLookup {
  return (name) => {
    try {
      return lookup(name);
    } catch (error) {
      if (
        error instanceof Deno.errors.NotCapable ||
        error instanceof Deno.errors.PermissionDenied
      ) return undefined;
      throw error;
    }
  };
}

/** The command line, environment and candidates for one call. */
function invocation(options: ResolveLogDirOptions): {
  args: string[];
  env?: Record<string, string>;
  binaries: string[];
} {
  const args = ["log-dir"];
  if (options.configFile !== undefined) {
    args.push("--config", options.configFile);
  }
  let env: Record<string, string> | undefined;
  if (options.env) {
    const lookup = readableOnly(options.env);
    env = {};
    for (const name of LOG_DIR_ENV_NAMES) {
      const value = lookup(name);
      if (value !== undefined) env[name] = value;
    }
  }
  // Where this process's launcher installed it: an injected environment
  // describes the host being asked about, not where the program is.
  const installed = installedVibecoderPath(readableOnly(processEnvLookup));
  const binaries = options.binary !== undefined
    ? [options.binary]
    : [VIBECODER_BINARY, ...(installed ? [installed] : [])];
  return { args, env, binaries };
}

/** The program ran but does not know the subcommand: it predates #6365. */
function predatesLogDir(output: SubprocessResult): boolean {
  return !output.success && !output.timedOut &&
    output.stderr.includes("unknown subcommand: log-dir");
}

/** Turn the program's output into a result, or its refusal into an error. */
function interpret(binary: string, output: SubprocessResult): LogDirResult {
  const stderr = output.stderr.trim();
  if (!output.success) {
    if (output.timedOut) {
      throw new Error(
        `Cannot resolve the log directory: ${binary} log-dir did not answer ` +
          `(${stderr}).`,
      );
    }
    // The program prefixes its one-line refusal with its own name.
    const reason = stderr.replace(/^vibecoder: /, "");
    throw new Error(reason || `${binary} log-dir failed`);
  }
  const lines = output.stdout.split(/\r?\n/).filter((line) => line !== "");
  const logDir = lines.at(-1);
  if (!logDir) throw new Error(`${binary} log-dir printed no directory`);
  const result: LogDirResult = { logDir };
  for (const line of stderr.split(/\r?\n/)) {
    if (line.includes("set but ignored (Issue #1388)")) {
      result.ignoredEnvironment = line;
    } else if (line.startsWith("[log-dir] ")) {
      result.notice = line;
    }
  }
  return result;
}

/**
 * A Deno started without run access cannot ask the program: say so, naming
 * the command, rather than Deno's bare permission error. A supervisor started
 * before Issue #6365 runs `mod.ts log-dir` with `--allow-env --allow-read`;
 * one started since asks the program itself.
 */
function noRunAccess(error: unknown): Error | undefined {
  if (
    !(error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied)
  ) {
    return undefined;
  }
  return new Error(
    `Cannot resolve the log directory: log-dir is answered by the vibecoder ` +
      `program now, and this Deno may not start it (${
        (error as Error).message
      }). Start the command with --allow-run, or restart the supervisor so ` +
      `it runs the current launcher.`,
  );
}

/** Why no candidate could be started. */
function notStarted(binaries: string[], error: unknown): Error {
  return new Error(
    `Cannot resolve the log directory: could not run ${
      binaries.join(" or ")
    } log-dir (${
      (error as Error).message
    }). Run the launcher, or setup, to install the host program.`,
  );
}

/**
 * How long the program may take. It reads one small file and answers; a
 * program that has not answered in this time is stuck, not slow.
 */
export const LOG_DIR_TIMEOUT_MS = 30_000;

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
  const { args, env, binaries } = invocation(options);
  let lastError: unknown;
  let refused: { binary: string; output: SubprocessResult } | undefined;
  for (const [index, binary] of binaries.entries()) {
    const result = await runWithTimeout(binary, args, {
      cwd: options.cwd,
      timeoutMs: LOG_DIR_TIMEOUT_MS,
      ...(env ? { env, clearEnv: true } : {}),
    });
    if (result.ok) {
      // A program on PATH that predates log-dir (an old `cargo install`)
      // must not hide the one the launcher installed: try the next.
      if (predatesLogDir(result.value) && index < binaries.length - 1) {
        refused ??= { binary, output: result.value };
        continue;
      }
      return interpret(binary, result.value);
    }
    if (!(result.error instanceof Deno.errors.NotFound)) {
      throw noRunAccess(result.error) ?? result.error;
    }
    lastError = result.error;
  }
  // Nothing after it could be started: the older program's refusal is the
  // reason worth reporting.
  if (refused) return interpret(refused.binary, refused.output);
  throw notStarted(binaries, lastError);
}
