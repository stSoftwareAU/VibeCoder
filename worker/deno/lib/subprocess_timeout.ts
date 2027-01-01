/**
 * Subprocess timeout utility for wrapping Deno.Command calls with
 * AbortController-based timeout protection (Issue #1168).
 *
 * Prevents indefinite hangs when subprocess calls (gh, git, df, etc.)
 * stall due to network issues, NFS mounts, or unresponsive services.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  cleanupTimedOutChild,
  isExitedChildError,
} from "./subprocess_cleanup.ts";
import type { Result } from "../types.ts";
import { recordFaultEvent } from "./fault_tolerance_counters.ts";
import { getRunTimeline } from "./run_timeline.ts";

/** Default timeout for subprocess calls: 30 seconds. */
export const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;

/**
 * Milliseconds held back before the hard kill so wrap-up still runs
 * (Issue #4247). Past the finish deadline a spawn is clamped to this
 * reserve, not to the finish.
 */
export const HARD_KILL_WRAP_UP_RESERVE_MS = 300_000;

/** After SIGTERM, how long the child has to exit before the kill is given up. */
export const KILL_GRACE_MS = 5_000;

let chokepointNowForTests: (() => number) | undefined;
let killGraceMsForTests: number | undefined;

/** Pin the clock the deadline clamp reads. Tests only. */
export function _setChokepointNowForTests(now: () => number): void {
  chokepointNowForTests = now;
}

/** Restore the real clock. Tests only. */
export function _resetChokepointNowForTests(): void {
  chokepointNowForTests = undefined;
}

/** Shorten the post-SIGTERM grace. Tests only. */
export function _setKillGraceMsForTests(ms: number): void {
  killGraceMsForTests = ms;
}

/** Restore the production grace. Tests only. */
export function _resetKillGraceMsForTests(): void {
  killGraceMsForTests = undefined;
}

function chokepointNow(): number {
  return chokepointNowForTests ? chokepointNowForTests() : Date.now();
}

function currentKillGraceMs(): number {
  return killGraceMsForTests ?? KILL_GRACE_MS;
}

/** `git status` / `gh api user` — the name a refusal or kill log carries. */
export function subprocessCommandLabel(
  executable: string,
  args: readonly string[],
): string {
  return args.length === 0 ? executable : `${executable} ${args.join(" ")}`;
}

/**
 * Whole seconds when the budget is a whole number of seconds, otherwise the
 * decimal. `1000` stays `1`, so an existing `timed out after 1s` line holds.
 */
export function formatTimeoutSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(seconds);
}

/**
 * Clamp a chokepoint budget to the run timeline (Issue #4247).
 *
 * With no timeline set, the budget is unchanged. Before the finish it is
 * capped at the time remaining. After the finish, when a hard kill is known,
 * it is capped at 300 s before that kill so wrap-up can still run. When no
 * hard kill is known, the requested budget is kept: nothing else can tell
 * wrap-up when to stop, and refusing the spawn would block the WIP push,
 * the claim release and the hooks. A result of 0 or less throws and names
 * `command`; the caller must not spawn.
 */
export function clampTimeoutToRunTimeline(
  requestedMs: number,
  command: string,
): number {
  const timeline = getRunTimeline();
  if (timeline === undefined) return requestedMs;

  const now = chokepointNow();
  const limit = timeline.pastFinish(now)
    ? timeline.hardKillMs === null
      ? requestedMs
      : timeline.hardKillMs - HARD_KILL_WRAP_UP_RESERVE_MS - now
    : timeline.remainingToFinishMs(now);
  const allowed = Math.min(requestedMs, limit);
  if (!(allowed > 0)) {
    throw new Error(
      `refusing to spawn ${command}: no time left before the run deadline`,
    );
  }
  return allowed;
}

/** What {@link waitForChildExit} observed. */
export type ChildExitOutcome =
  | { kind: "output"; output: Deno.CommandOutput }
  | { kind: "aborted" }
  | { kind: "kill-incomplete" };

/**
 * Wait for output or abort. On abort, snapshot and fingerprint descendants
 * before signalling the parent, then await bounded TERM/KILL cleanup even
 * when the direct child exits first. No process group is signalled.
 *
 * `output` is how the child's output is read. Pass it when the caller reads
 * the pipes itself; by default it is `child.output()`.
 */
export async function waitForChildExit(
  child: Deno.ChildProcess,
  signal: AbortSignal,
  command: string,
  output: () => Promise<Deno.CommandOutput> = () => child.output(),
): Promise<ChildExitOutcome> {
  let exited = false;
  let cleanup: Promise<void> | undefined;
  let resolveCleanup!: () => void;
  const cleanupStarted = new Promise<void>((resolve) => {
    resolveCleanup = resolve;
  });
  child.status.then(() => {
    exited = true;
  }, () => {
    exited = true;
  });
  const arm = () => {
    cleanup = cleanupTimedOutChild(
      child,
      currentKillGraceMs(),
      command,
      undefined,
      () => exited,
    );
    resolveCleanup();
  };
  signal.addEventListener("abort", arm, { once: true });
  if (signal.aborted) arm();
  const collected = output().then(
    (output) => ({ kind: "output" as const, output }),
    (error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") {
        return { kind: "aborted" as const };
      }
      throw error;
    },
  );
  try {
    const outcome = await Promise.race([
      collected,
      cleanupStarted.then(async () => {
        await cleanup;
        await reapAfterKill(child);
        return { kind: "kill-incomplete" as const };
      }),
    ]);
    if (cleanup) await cleanup;
    return outcome;
  } finally {
    signal.removeEventListener("abort", arm);
  }
}

/** Bound the post-SIGKILL reap so a stuck child cannot hold the caller. */
async function reapAfterKill(child: Deno.ChildProcess): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 1_000);
  });
  await Promise.race([
    child.status.then(() => {}, () => {}),
    cap,
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

/** Leaf process probes never spawn cleanup probes of their own. */
async function cleanupLeaf(child: Deno.ChildProcess): Promise<void> {
  try {
    child.kill("SIGKILL");
  } catch (error) {
    if (!isExitedChildError(error)) throw error;
  }
  await reapAfterKill(child);
}

/** Extended timeout for network-heavy operations: 60 seconds. */
export const EXTENDED_SUBPROCESS_TIMEOUT_MS = 60_000;

/** Result of a subprocess execution. */
export interface SubprocessResult {
  /** Whether the command completed successfully (exit code 0). */
  success: boolean;
  /** The raw exit code. */
  code: number;
  /** Decoded stdout content. */
  stdout: string;
  /** Decoded stderr content. */
  stderr: string;
  /** Whether the command was terminated due to timeout. */
  timedOut: boolean;
}

/**
 * Run a subprocess with timeout protection.
 *
 * Wraps Deno.Command with an AbortController that fires after the
 * specified timeout. If the process exceeds the timeout, it is
 * killed and the result indicates a timeout occurred.
 *
 * @param executable - The command to run (e.g., "gh", "git", "df").
 * @param args - Command-line arguments.
 * @param options - Settings. `timeoutMs` is required. Also cwd, quiet mode
 *   and environment.
 *   `quiet` suppresses stdout only — stderr is always piped and captured so
 *   failure diagnostics survive (Issue #1979). `clearEnv` starts the child
 *   from an empty environment so only `env` reaches it — the callback
 *   contract's credential boundary (Issue #806).
 * @returns Result containing the subprocess output or an error.
 */
export async function runWithTimeout(
  executable: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs: number;
    quiet?: boolean;
    /** Environment entries to set on the child. */
    env?: Record<string, string>;
    /** Start from an empty environment rather than inheriting the worker's. */
    clearEnv?: boolean;
    /**
     * Text written to the child's stdin, then closed (Issue #4705). Omitted,
     * the child's stdin is /dev/null, as it always was. A child that exits
     * before reading the text is not an error: its exit status and stderr
     * carry the cause.
     */
    stdin?: string;
    /**
     * Return whatever the child printed before it was killed on timeout,
     * instead of empty streams (Issue #806).
     *
     * Off by default so every existing caller keeps the terse "Timed out
     * after Nms" stderr it already handles. The callback contract turns it
     * on because a hook's diagnostic output is exactly what an operator
     * needs when the hook is the thing that hung. This also holds when a
     * process left behind still has the pipes (Issue #6514).
     */
    captureOutputOnTimeout?: boolean;
  },
): Promise<Result<SubprocessResult>> {
  const requestedMs = options.timeoutMs;

  // A caller-supplied non-positive budget is today's timeout result. The
  // deadline clamp below is what refuses a positive budget that shrinks to
  // nothing (Issue #4247). A timeout stays a failure: success is false.
  if (!(requestedMs > 0)) {
    return {
      ok: true,
      value: {
        success: false,
        code: 124,
        stdout: "",
        stderr: `Timed out after ${requestedMs}ms`,
        timedOut: true,
      },
    };
  }

  const commandLabel = subprocessCommandLabel(executable, args);
  const timeoutMs = clampTimeoutToRunTimeline(requestedMs, commandLabel);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // Use spawn() so we hold the ChildProcess handle and can kill it
    // explicitly on timeout. The `signal` option alone does not reliably
    // terminate a running process on all platforms.
    const command = new Deno.Command(executable, {
      args,
      cwd: options?.cwd,
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.clearEnv ? { clearEnv: true } : {}),
      stdin: options?.stdin === undefined ? "null" : "piped",
      stdout: options?.quiet ? "null" : "piped",
      // stderr is always piped + captured. Muting stderr at the OS
      // level discards exit-trap diagnostics from helper scripts
      // (e.g. a repository's quality gate), producing empty-tail "Command
      // failed with code 1: " messages that defeat operator
      // troubleshooting (Issue #1979).
      stderr: "piped",
    });

    const child = command.spawn();
    const collector = options?.captureOutputOnTimeout
      ? collectChildOutput(child, options.quiet === true)
      : undefined;
    // The write starts now and runs beside the wait; it is awaited below.
    const stdinDone = options?.stdin === undefined
      ? undefined
      : writeChildStdin(child, options.stdin);
    // A timed-out call returns without awaiting the write, so a failure there
    // must not surface as an unhandled rejection.
    stdinDone?.catch(() => {});
    const outcome = await waitForChildExit(
      child,
      controller.signal,
      commandLabel,
      collector?.output,
    );
    // Drop the timer before reading the signal, so a command that has already
    // finished is not reported as a timeout.
    clearTimeout(timer);

    if (outcome.kind === "kill-incomplete" || controller.signal.aborted) {
      recordFaultEvent(
        "timeout",
        `Subprocess timed out after ${timeoutMs}ms: ${commandLabel}`,
      );
      const decode = (bytes: Uint8Array | undefined) =>
        bytes ? new TextDecoder().decode(bytes).trim() : "";
      const timedOutStderr = `Timed out after ${timeoutMs}ms`;
      // What has arrived, even if the pipes never reach their end.
      const partial = collector?.soFar();
      const captured = decode(partial?.stderr);
      return {
        ok: true,
        value: {
          success: false,
          code: 124,
          stdout: decode(partial?.stdout),
          stderr: captured ? `${timedOutStderr}\n${captured}` : timedOutStderr,
          timedOut: true,
        },
      };
    }

    if (outcome.kind !== "output") {
      recordFaultEvent(
        "timeout",
        `Subprocess timed out after ${timeoutMs}ms: ${commandLabel}`,
      );
      return {
        ok: true,
        value: {
          success: false,
          code: 124,
          stdout: "",
          stderr: `Timed out after ${timeoutMs}ms`,
          timedOut: true,
        },
      };
    }

    if (stdinDone) await stdinDone;
    const output = outcome.output;
    return {
      ok: true,
      value: {
        success: output.success,
        code: output.code,
        stdout: options?.quiet
          ? ""
          : (output.stdout
            ? new TextDecoder().decode(output.stdout).trim()
            : ""),
        // stderr is always returned regardless of quiet — see comment above.
        stderr: output.stderr
          ? new TextDecoder().decode(output.stderr).trim()
          : "",
        timedOut: false,
      },
    };
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === "AbortError") {
      recordFaultEvent(
        "timeout",
        `Subprocess timed out after ${timeoutMs}ms: ${commandLabel}`,
      );
      return {
        ok: true,
        value: {
          success: false,
          code: 124,
          stdout: "",
          stderr: `Timed out after ${timeoutMs}ms`,
          timedOut: true,
        },
      };
    }

    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** True when `error` is a timeout raised by {@link commandOutputWithTimeout}. */
export function isCommandTimeoutError(error: unknown): error is Error {
  return error instanceof Error && error.message.includes("timed out after");
}

/**
 * Write `text` to a spawned child's stdin, then close it (Issue #4705).
 *
 * A `BrokenPipe` is the child exiting before it read everything: its exit
 * status and stderr carry the cause, and a wrapper that expects more input
 * reports the short stream itself. Only that error is swallowed; any other
 * failure is rethrown. The text is never logged.
 */
async function writeChildStdin(
  child: Deno.ChildProcess,
  text: string,
): Promise<void> {
  const writer = child.stdin.getWriter();
  try {
    await writer.write(new TextEncoder().encode(text));
    await writer.close();
  } catch (error: unknown) {
    if (error instanceof Deno.errors.BrokenPipe) return;
    throw error;
  }
}

/**
 * Read `reader` to its end, adding to `chunks` as data arrives. A cancelled
 * reader ends early, keeping its bytes.
 */
async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Uint8Array[] = [],
): Promise<Uint8Array<ArrayBuffer>> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return joinChunks(chunks);
}

function joinChunks(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/**
 * Drain a child's pipes from the start, so what it printed can be had before
 * they reach their end (Issue #6514). The readers are never cancelled:
 * closing our end would break a process deliberately left running.
 */
function collectChildOutput(child: Deno.ChildProcess, quiet: boolean) {
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  // With `quiet`, stdout is not piped and `child.stdout` would throw.
  const drained = Promise.all([
    quiet
      ? joinChunks(stdoutChunks)
      : drainReader(child.stdout.getReader(), stdoutChunks),
    drainReader(child.stderr.getReader(), stderrChunks),
  ]);
  // A timed-out call may never await this.
  drained.catch(() => {});
  return {
    output: async (): Promise<Deno.CommandOutput> => {
      const [stdout, stderr] = await drained;
      return { ...await child.status, stdout, stderr };
    },
    soFar: () => ({
      stdout: joinChunks(stdoutChunks),
      stderr: joinChunks(stderrChunks),
    }),
  };
}

/**
 * Run `Deno.Command` and reject when it exceeds `timeoutMs`.
 *
 * A timeout of zero or less fails immediately and does not spawn. The thrown
 * error names the executable. Callers report that error as a timeout or a
 * failure; they do not turn it into a successful result.
 *
 * The bound holds even when the child leaves a grandchild behind: at the
 * timeout the pipes are cancelled rather than read to EOF, because a
 * grandchild that inherited them would otherwise keep `output()` waiting
 * for as long as it lives. Timeout cleanup fingerprints descendants before
 * signalling the parent and awaits TERM/KILL escalation with identity checks.
 * Internal leaf probes opt out to break the PID-guard dependency cycle.
 */
export async function commandOutputWithTimeout(
  executable: string,
  options: Deno.CommandOptions & {
    timeoutMs: number;
    /**
     * Text written to the child's stdin, then closed (Issue #4705). When set,
     * stdin is piped; a child that exits before reading is not an error.
     */
    stdinText?: string;
    /** Internal leaf probes/signals must not recursively clean descendants. */
    cleanupDescendants?: boolean;
  },
): Promise<Deno.CommandOutput> {
  const { timeoutMs, stdinText, cleanupDescendants = true, ...commandOptions } =
    options;
  if (!(timeoutMs > 0)) {
    throw new Error(`${executable} timed out after ${timeoutMs}ms`);
  }

  // `output()` pipes stdout and stderr unless told otherwise; `spawn()` does
  // not, so the defaults are restated here.
  const stdoutMode = commandOptions.stdout ?? "piped";
  const stderrMode = commandOptions.stderr ?? "piped";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let exited = false;
  let cleanup: Promise<void> | undefined;
  let cleanupFinished!: () => void;
  const timeoutFinished = new Promise<never>((_resolve, reject) => {
    cleanupFinished = () =>
      reject(new Error(`${executable} timed out after ${timeoutMs}ms`));
  });
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const onAbort = () => {
    for (const reader of readers) reader.cancel().catch(() => {});
    if (child) {
      cleanup = cleanupDescendants
        ? cleanupTimedOutChild(
          child,
          currentKillGraceMs(),
          executable,
          undefined,
          () => exited,
        )
        : cleanupLeaf(child);
      cleanup.then(cleanupFinished, cleanupFinished);
    }
  };
  let child: Deno.ChildProcess | undefined;
  try {
    child = new Deno.Command(executable, {
      ...commandOptions,
      ...(stdinText === undefined ? {} : { stdin: "piped" as const }),
      stdout: stdoutMode,
      stderr: stderrMode,
    }).spawn();
    child.status.then(() => {
      exited = true;
    }, () => {
      exited = true;
    });
    // The write starts now and runs beside the collection; it is awaited
    // after the child exits, and only on the success path (Issue #4705).
    const stdinDone = stdinText === undefined
      ? undefined
      : writeChildStdin(child, stdinText);
    // A timed-out call throws without awaiting the write, so a failure there
    // must not surface as an unhandled rejection.
    stdinDone?.catch(() => {});
    const empty = Promise.resolve(new Uint8Array(0));
    const collect = (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      readers.push(reader);
      return drainReader(reader);
    };
    const stdoutBytes = stdoutMode === "piped" ? collect(child.stdout) : empty;
    const stderrBytes = stderrMode === "piped" ? collect(child.stderr) : empty;
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const [status, stdout, stderr] = await Promise.race([
      Promise.all([child.status, stdoutBytes, stderrBytes]),
      timeoutFinished,
    ]);
    if (controller.signal.aborted) {
      throw new Error(`${executable} timed out after ${timeoutMs}ms`);
    }
    if (stdinDone) await stdinDone;
    return { ...status, stdout, stderr };
  } catch (error) {
    if (
      controller.signal.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      recordFaultEvent(
        "timeout",
        `Subprocess timed out after ${timeoutMs}ms: ${executable}`,
      );
      throw new Error(`${executable} timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (cleanup) await cleanup;
    controller.signal.removeEventListener("abort", onAbort);
  }
}

/** A non-git, non-gh argv. Minutes. A timeout throws; it is not a zero exit. */
export const DIRECT_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Run an argv to completion with trimmed text output (Issue #4251).
 *
 * The non-git, non-gh branch of the injectable `RunCommand` seams. A
 * supplied `env` is passed as is: callers that overlay the parent's
 * environment build that overlay themselves.
 */
export async function runDirectCommand(
  cmd: string[],
  timeoutMs: number = DIRECT_COMMAND_TIMEOUT_MS,
  env?: Record<string, string>,
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const output = await commandOutputWithTimeout(cmd[0] ?? "", {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "piped",
    ...(env ? { env } : {}),
    timeoutMs,
  });
  const decoder = new TextDecoder();
  return {
    success: output.success,
    stdout: decoder.decode(output.stdout).trim(),
    stderr: decoder.decode(output.stderr).trim(),
  };
}

/**
 * Spawn a streaming child that is signalled when `timeoutMs` elapses.
 *
 * A timeout of zero or less throws and does not spawn. The timer is cleared
 * when the child exits, so a finished process is not signalled later.
 */
export function spawnCommandWithTimeout(
  executable: string,
  options: Deno.CommandOptions & { timeoutMs: number },
): Deno.ChildProcess {
  const { timeoutMs, ...commandOptions } = options;
  if (!(timeoutMs > 0)) {
    throw new Error(`${executable} timed out after ${timeoutMs}ms`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const child = new Deno.Command(executable, {
      ...commandOptions,
      signal: controller.signal,
    }).spawn();
    child.status.finally(() => clearTimeout(timer));
    return child;
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

/**
 * Run a fetch request with timeout protection.
 *
 * Wraps a fetch call with an AbortController that fires after the
 * specified timeout. Useful for API calls that may hang.
 *
 * @param url - The URL to fetch.
 * @param init - Standard fetch RequestInit options.
 * @param timeoutMs - Timeout in milliseconds (default: 30 seconds).
 * @returns The fetch Response.
 * @throws Error on timeout or network failure.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_SUBPROCESS_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const mergedInit: RequestInit = {
    ...init,
    signal: controller.signal,
  };

  try {
    const response = await fetch(url, mergedInit);
    clearTimeout(timer);
    return response;
  } catch (error: unknown) {
    clearTimeout(timer);

    if (error instanceof DOMException && error.name === "AbortError") {
      recordFaultEvent(
        "timeout",
        `Fetch timed out after ${timeoutMs}ms: ${url}`,
      );
      throw new Error(
        `Request timed out after ${timeoutMs}ms: ${url}`,
      );
    }

    throw error;
  }
}
