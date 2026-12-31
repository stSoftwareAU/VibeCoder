/**
 * How the `git` and `gh` wrappers start their process (Issue #6242).
 *
 * In the worker container the start goes through the Rust program's one process
 * starter (`vibecoder start-process`), which cleans the environment and owns
 * the time limit. All wrapper policy (redaction, write allow-list, audit, auth)
 * stays in the callers. Nothing here spawns: `gh_spawn.ts` and `git_timeout.ts`
 * still make the only `Deno.Command` for those binaries.
 *
 * There is no fallback: with the starter enabled, a missing `vibecoder` binary
 * is an error naming it.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.).
 */

import { runningInContainerImage } from "./container_stamp.ts";
import { type EnvLookup, processEnvLookup } from "./env_lookup.ts";
import { DIRECT_COMMAND_TIMEOUT_MS } from "./subprocess_timeout.ts";
import { VIBECODER_BINARY } from "./vibecoder_binary.ts";

/** How far past the Rust limit the TypeScript backstop timer fires. */
export const STARTER_BACKSTOP_MARGIN_MS = 15_000;

/** The starter's environment allow-list to apply; also the program's name. */
export type StarterGroup = "gh" | "git";

/** How to start one process. */
export interface ProcessStart {
  /** The executable to spawn. */
  executable: string;
  /** Its arguments. */
  args: string[];
  /** The command's own limit; undefined when the caller owns the abort. */
  limitMs: number | undefined;
  /** When the TypeScript timer should fire; undefined for no timer. */
  backstopMs: number | undefined;
  /** True when {@link executable} is the Rust starter. */
  viaStarter: boolean;
}

let starter: string | undefined;

/**
 * Start every wrapped `git` and `gh` call through the Rust starter. It is
 * switched on at start-up, so a process with narrow Deno permissions (such as
 * `deno task pr-summary-check`) needs nothing more than it did.
 */
export function useRustProcessStarter(
  binary: string = VIBECODER_BINARY,
): void {
  starter = binary;
}

/** Start `git` and `gh` directly again. Tests only. */
export function resetProcessStarter(): void {
  starter = undefined;
}

/** True when the Rust starter is switched on. */
export function usingRustProcessStarter(): boolean {
  return starter !== undefined;
}

/**
 * Switch the starter on when running inside the worker container image. A host
 * keeps the direct start until the host launchers enforce the installed
 * program (planned: #6365, open).
 */
export function useRustProcessStarterInContainer(
  env: EnvLookup = processEnvLookup,
): void {
  try {
    if (runningInContainerImage(env)) useRustProcessStarter();
  } catch (error) {
    // A CI run with a narrow --allow-env list cannot read the stamp; it is
    // not the worker container, which runs with the whole environment.
    if (!(error instanceof Deno.errors.NotCapable)) throw error;
  }
}

/**
 * Plan one start.
 *
 * @param group - The program to run.
 * @param args - Its arguments.
 * @param limitMs - The command's time limit; undefined when the caller owns it.
 * @param env - The caller's environment record. Only the variables it adds or
 *   changes are named to the starter; the rest stay subject to its allow-list.
 */
export function planProcessStart(
  group: StarterGroup,
  args: readonly string[],
  limitMs: number | undefined,
  env: Readonly<Record<string, string>> = {},
): ProcessStart {
  if (starter === undefined) {
    return {
      executable: group,
      args: [...args],
      limitMs,
      backstopMs: limitMs,
      viaStarter: false,
    };
  }
  // The starter always needs a limit, as a whole number of milliseconds.
  const limit = limitMs !== undefined && Number.isFinite(limitMs)
    ? Math.max(1, Math.ceil(limitMs))
    : DIRECT_COMMAND_TIMEOUT_MS;
  // A copy of the whole environment must not pass the allow-list.
  const envNames = Object.keys(env).filter((name) =>
    Deno.env.get(name) !== env[name]
  );
  return {
    executable: starter,
    args: [
      "start-process",
      "--group",
      group,
      "--timeout-ms",
      String(limit),
      ...envNames.flatMap((name) => ["--env", name]),
      "--",
      group,
      ...args,
    ],
    limitMs: limit,
    backstopMs: limit + STARTER_BACKSTOP_MARGIN_MS,
    viaStarter: true,
  };
}

/** The starter's own outcomes, by exit code. */
const STARTER_OUTCOMES: Readonly<Record<number, string>> = {
  124: "timeout",
  125: "usage",
  126: "refused",
  127: "not started",
};

/**
 * Tell the starter's own outcome apart from the command's exit.
 *
 * The exit code and the prefix of the last stderr line must agree, so a
 * command's own 124/126/127 passes through.
 *
 * @param stderr - Undefined when stderr was not piped; only a timeout can then
 *   be told, by its code.
 * @returns `"timeout"`, or undefined for an ordinary exit.
 * @throws Deno.errors.NotFound when the program could not be started, as a
 *   direct spawn of a missing binary does.
 * @throws Error when the starter refused the call or its usage.
 */
export function readStarterOutcome(
  start: ProcessStart,
  code: number,
  stderr: string | undefined,
): "timeout" | undefined {
  const kind = STARTER_OUTCOMES[code];
  if (!start.viaStarter || kind === undefined) return undefined;
  if (stderr === undefined) return kind === "timeout" ? kind : undefined;
  const line = stderr.trimEnd().split("\n").pop() ?? "";
  if (!line.startsWith(`vibecoder start-process: ${kind}: `)) return undefined;
  if (kind === "timeout") return kind;
  if (kind === "not started") throw new Deno.errors.NotFound(line);
  if (kind === "refused") console.error(`[SECURITY] ${line}`);
  throw new Error(line);
}
