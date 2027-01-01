/**
 * Asking the host Rust program a launcher question (Issues #6365, #6367).
 *
 * The launcher commands that moved off Deno (`log-dir`, `run-mode`) have
 * their rule in `container/vibecoder`, and TypeScript that still needs an
 * answer asks the same program here, so there is one copy of each rule and
 * no TypeScript fallback.
 *
 * The program is the one on PATH, so a test run or a PR worktree asks the
 * checkout's own build. When PATH has none, or only one that predates the
 * subcommand (an old `cargo install`), the one the launcher installed under
 * `$VIBE_STATE_DIR/bin` answers instead. A Deno started without
 * `--allow-run` cannot start it and is told so, naming the command.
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
 * How long the program may take. It reads one small file and answers; a
 * program that has not answered in this time is stuck, not slow.
 */
export const HOST_PROGRAM_TIMEOUT_MS = 30_000;

/** One question for the program. */
export interface HostProgramQuestion {
  /** The subcommand, e.g. `log-dir`. */
  subcommand: string;
  /** Its arguments. */
  args: string[];
  /**
   * What the answer is, for messages: "Cannot resolve <subject>: …", e.g.
   * "the log directory".
   */
  subject: string;
  /**
   * The variables the rule reads. When {@link env} is given only these are
   * passed, so the answer cannot come from the caller's own environment.
   */
  envNames: readonly string[];
  /** The environment the program sees. Omitted, it inherits this process's. */
  env?: EnvLookup;
  /**
   * Values set on top of either, whatever {@link envNames} says: a value the
   * caller made for this one start, such as a minted token (Issue #6369).
   */
  extraEnv?: Readonly<Record<string, string>>;
  /** The directory the program runs in. */
  cwd?: string;
  /** The program to start. Tests name one; omitted, it is looked up. */
  binary?: string;
  /** Budget for one start. Defaults to {@link HOST_PROGRAM_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Written to the program's stdin (Issue #6591): for a request too large,
   * or too private, for an argument, which has a size limit and which other
   * local users can read.
   */
  stdin?: string;
}

/** The program that answered, and what it printed. */
export interface HostProgramAnswer {
  binary: string;
  output: SubprocessResult;
}

/**
 * `lookup`, reading a variable this Deno may not read as unset. A script
 * granted only some variables still asks with what it can see.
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

/** The environment to start the program with, when one is injected. */
function childEnv(
  question: HostProgramQuestion,
): Record<string, string> | undefined {
  if (!question.env) return undefined;
  return { ...injectedEnv(question.env, question), ...question.extraEnv };
}

/** The named variables of an injected environment. */
function injectedEnv(
  injected: EnvLookup,
  question: HostProgramQuestion,
): Record<string, string> {
  const lookup = readableOnly(injected);
  const env: Record<string, string> = {};
  for (const name of question.envNames) {
    const value = lookup(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** The programs to try, in order. */
function candidates(question: HostProgramQuestion): string[] {
  if (question.binary !== undefined) return [question.binary];
  // Where this process's launcher installed it: an injected environment
  // describes the host being asked about, not where the program is.
  const installed = installedVibecoderPath(readableOnly(processEnvLookup));
  return [VIBECODER_BINARY, ...(installed ? [installed] : [])];
}

/** The program ran but does not know the subcommand: it predates it. */
function predates(output: SubprocessResult, subcommand: string): boolean {
  return !output.success && !output.timedOut &&
    output.stderr.includes(`unknown subcommand: ${subcommand}`);
}

/**
 * Start the program and return what it printed. A refusal is returned, not
 * thrown: the caller words it.
 *
 * @throws Naming the subcommand when no program can be started, or when this
 *   Deno may not start one
 */
export async function askHostProgram(
  question: HostProgramQuestion,
): Promise<HostProgramAnswer> {
  const env = childEnv(question);
  const binaries = candidates(question);
  let lastError: unknown;
  let refused: HostProgramAnswer | undefined;
  for (const [index, binary] of binaries.entries()) {
    const result = await runWithTimeout(
      binary,
      [question.subcommand, ...question.args],
      {
        cwd: question.cwd,
        timeoutMs: question.timeoutMs ?? HOST_PROGRAM_TIMEOUT_MS,
        ...(question.stdin !== undefined ? { stdin: question.stdin } : {}),
        ...(env
          ? { env, clearEnv: true }
          : question.extraEnv
          ? { env: { ...question.extraEnv } }
          : {}),
      },
    );
    if (result.ok) {
      // A program on PATH that predates the subcommand must not hide the one
      // the launcher installed: try the next.
      if (
        predates(result.value, question.subcommand) &&
        index < binaries.length - 1
      ) {
        refused ??= { binary, output: result.value };
        continue;
      }
      return { binary, output: result.value };
    }
    if (!(result.error instanceof Deno.errors.NotFound)) {
      throw noRunAccess(question, result.error) ?? result.error;
    }
    lastError = result.error;
  }
  // Nothing after it could be started: the older program's refusal is the
  // reason worth reporting.
  if (refused) return refused;
  throw new Error(
    `Cannot resolve ${question.subject}: could not run ${
      binaries.join(" or ")
    } ${question.subcommand} (${
      (lastError as Error).message
    }). Run the launcher, or setup, to install the host program.`,
  );
}

/**
 * The program's refusal as an error, or nothing when it answered.
 *
 * @param answer - What {@link askHostProgram} returned
 * @param question - What was asked, for the message
 */
export function refusal(
  answer: HostProgramAnswer,
  question: Pick<HostProgramQuestion, "subcommand" | "subject">,
): Error | undefined {
  const { binary, output } = answer;
  if (output.success) return undefined;
  const stderr = output.stderr.trim();
  if (output.timedOut) {
    return new Error(
      `Cannot resolve ${question.subject}: ${binary} ${question.subcommand} ` +
        `did not answer (${stderr}).`,
    );
  }
  // The program prefixes its one-line refusal with its own name.
  const reason = stderr.replace(/^vibecoder: /, "");
  return new Error(reason || `${binary} ${question.subcommand} failed`);
}

/**
 * A Deno started without run access cannot ask the program: say so, naming
 * the command, rather than Deno's bare permission error.
 */
function noRunAccess(
  question: HostProgramQuestion,
  error: unknown,
): Error | undefined {
  if (
    !(error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied)
  ) {
    return undefined;
  }
  return new Error(
    `Cannot resolve ${question.subject}: ${question.subcommand} is answered ` +
      `by the vibecoder program now, and this Deno may not start it (${
        (error as Error).message
      }). Start the command with --allow-run, or restart the supervisor so ` +
      `it runs the current launcher.`,
  );
}
