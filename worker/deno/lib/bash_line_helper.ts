/**
 * A bash process started while memory is plentiful, for work that must still
 * happen when nothing new can be started (Issues #5638, #6103, #6174).
 *
 * On an exhausted guest every spawn times out. A helper that is already
 * running and uses bash builtins only (glob, read, kill, [ ], arithmetic: no
 * fork, no exec) can still walk `/proc` and signal a process. It reads one
 * command a line on stdin and answers on stdout.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */
import { spawnCommandWithTimeout } from "./subprocess_timeout.ts";

/** A helper gets no other variable. `sudo` finds no command without a PATH. */
const HELPER_PATH = "/usr/local/bin:/usr/bin:/bin";

export interface BashLineHelperOptions {
  /** What messages call it, for example `tag reaper`. */
  name: string;
  /** The program, its bash options and its arguments, without `bash` itself. */
  args: string[];
  /** Runs bash. Default `["bash"]`; a prefix such as `sudo` goes first. */
  command?: string[];
  /** Bound on one answer. On a timeout the helper is closed. */
  answerTimeoutMs: number;
  /** Backstop on the helper's own lifetime. */
  spawnTimeoutMs: number;
}

export interface BashLineHelper {
  /**
   * Send a command and collect lines up to and including the first one `last`
   * accepts. Calls run one after another.
   */
  ask(command: string, last: (line: string) => boolean): Promise<string[]>;
  /** Stop the helper; safe to call twice and after it died. */
  close(): Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Start a helper. Throws when it cannot be spawned. */
export function startBashLineHelper(
  options: BashLineHelperOptions,
): BashLineHelper {
  const { name, answerTimeoutMs } = options;
  const [executable, ...prefix] = options.command ?? ["bash"];
  const child = spawnCommandWithTimeout(executable!, {
    args: [...prefix, "--norc", "--noprofile", "-c", ...options.args],
    clearEnv: true,
    env: { PATH: HELPER_PATH },
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
    timeoutMs: options.spawnTimeoutMs,
  });

  const encoder = new TextEncoder();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";

  /** The next line from the helper, or null at end of stream. */
  const nextLine = async (): Promise<string | null> => {
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffered += value;
    }
  };

  // A failed write errors the stdin stream, after which it cannot be closed.
  let stdinBroken = false;

  const answer = async (
    command: string,
    last: (line: string) => boolean,
  ): Promise<string[]> => {
    try {
      await writer.write(encoder.encode(`${command}\n`));
    } catch (error) {
      stdinBroken = true;
      throw new Error(
        `the ${name} exited before answering: ${errorText(error)}`,
      );
    }
    const lines: string[] = [];
    for (;;) {
      const line = await nextLine();
      if (line === null) {
        throw new Error(`the ${name} exited before answering`);
      }
      lines.push(line);
      if (last(line)) return lines;
    }
  };

  let closing: Promise<void> | undefined;

  /** SIGKILL the helper, unless it has ended or belongs to another account. */
  const killHelper = (): void => {
    try {
      child.kill("SIGKILL");
    } catch (error) {
      // Deno throws a TypeError once the child has been reaped. A helper run
      // through sudo cannot be signalled, but ends when its stdin closes.
      if (
        !(error instanceof Deno.errors.PermissionDenied) &&
        !(error instanceof TypeError &&
          /already terminated/.test(error.message))
      ) throw error;
    }
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        if (!stdinBroken) await writer.close();
      } catch (error) {
        // A broken pipe means the helper has already gone.
        if (!(error instanceof Deno.errors.BrokenPipe)) throw error;
      } finally {
        killHelper();
        await child.status;
        // The helper has ended, so its stdout can only fail with the error the
        // last question already reported.
        await reader.cancel().catch(() => {});
      }
    })();
    return closing;
  };

  const askOnce = async (
    command: string,
    last: (line: string) => boolean,
  ): Promise<string[]> => {
    if (closing !== undefined) throw new Error(`the ${name} is closed`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(`the ${name} did not answer within ${answerTimeoutMs}ms`),
        );
        // The late answer would be read as the next question's, so the helper
        // is closed. The timeout already carries the cause.
        close().catch(() => {});
      }, answerTimeoutMs);
    });
    try {
      return await Promise.race([answer(command, last), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  // One question at a time, so two concurrent calls never share the pipe.
  let queue: Promise<void> = Promise.resolve();
  return {
    ask(command, last) {
      const run = queue.then(() => askOnce(command, last));
      queue = run.then(() => {}, () => {});
      return run;
    },
    close,
  };
}
