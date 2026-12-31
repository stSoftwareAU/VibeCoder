/**
 * The one way TypeScript reaches the worker's Rust binary (Deno migration,
 * phase 7).
 *
 * `container/vibecoder` holds the subcommands that have moved off Deno. The
 * container image build compiles it to `/usr/local/bin/vibecoder`, so nothing
 * is compiled inside a running container. The unit tests (see
 * `checkout_vibecoder.ts`) and CI build it from the checkout first. A missing
 * binary is an error: there is no TypeScript fallback to hide a stale image.
 *
 * Australian English spelling used throughout.
 */

import { runWithTimeout } from "./subprocess_timeout.ts";

/** Command name, resolved on PATH. */
export const VIBECODER_BINARY = "vibecoder";

/**
 * Run one subcommand to completion.
 *
 * @param args - The subcommand and its arguments.
 * @param timeoutMs - Budget for the whole call.
 * @param binary - The executable. Tests name one that does not exist.
 * @param stdin - Optional request body; the subprocess helper closes stdin after writing.
 * @param env - Environment entries for the child; its PATH is where `binary`
 *   is looked up.
 * @returns What the subcommand printed on stdout, trimmed.
 * @throws When the binary is missing, times out or exits non-zero; the message
 *   carries what it printed on stderr.
 */
export async function runVibecoder(
  args: string[],
  timeoutMs: number,
  binary: string = VIBECODER_BINARY,
  stdin?: string,
  env?: Record<string, string>,
): Promise<string> {
  const result = await runWithTimeout(binary, args, { timeoutMs, stdin, env });
  if (!result.ok) {
    throw new Error(
      `could not run ${binary}: ${result.error.message}. The ` +
        `container image provides it; elsewhere build it with: cargo install ` +
        `--locked --path container/vibecoder`,
    );
  }
  if (!result.value.success) {
    throw new Error(
      result.value.stderr ||
        `${binary} ${args[0] ?? ""} exited ${result.value.code}`,
    );
  }
  return result.value.stdout;
}

/** Hex field in a newline-delimited Rust request, preserving arbitrary UTF-8. */
export function encodeVibecoderField(value: string): string {
  return Array.from(
    new TextEncoder().encode(value),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
