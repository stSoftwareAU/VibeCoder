/**
 * Size guard for the durable Deno cache (Issue #4302).
 *
 * The container entrypoint points DENO_DIR at
 * `${workDir}/.deno-cache` so the module/emit cache survives the
 * per-cycle container replacement — every launch after the first is a
 * warm start instead of re-downloading and re-type-checking the whole
 * worker graph. A cache on a durable volume needs a bound, though: this
 * guard wipes the directory outright when it exceeds the cap. Wiping —
 * rather than trimming — is correct for a cache: the only cost of losing
 * it is one cold start, and Deno's cache layout is not safely trimmable
 * from outside.
 *
 * The measuring and the wipe are the Rust `deno-cache-guard` subcommand
 * (`container/vibecoder/src/deno_cache_guard.rs`); this module calls it.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { runVibecoder } from "./vibecoder_binary.ts";

/**
 * Default cap. A healthy worker cache is a few hundred MB; two GiB means
 * something is accreting (orphaned versions after many dependency bumps)
 * and a cold start is cheaper than the disk.
 */
export const DEFAULT_DENO_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Budget for measuring and wiping a cache of many small files. */
const GUARD_TIMEOUT_MS = 10 * 60 * 1000;

/** Directory the entrypoint uses for the durable cache. */
export function denoCacheDir(workDir: string): string {
  return `${workDir}/.deno-cache`;
}

/** Outcome of a guard pass. */
export interface DenoCacheGuardResult {
  /** Total bytes found under the cache directory. */
  bytes: number;
  /** Whether the cache was wiped this pass. */
  wiped: boolean;
  /** Human-readable summary. */
  message: string;
}

/** What `vibecoder deno-cache-guard` prints; the message runs to the end. */
const GUARD_OUTPUT = /^bytes=(\d+)\nwiped=(true|false)\nmessage=([\s\S]*)$/;

/**
 * Measure `${workDir}/.deno-cache` and wipe it when it exceeds `maxBytes`.
 *
 * A missing directory is a clean no-op, and a failed removal is reported in
 * the message rather than raised. It throws only when the binary cannot run
 * or refuses its arguments.
 */
export async function guardDenoCache(options: {
  workDir: string;
  maxBytes?: number | string;
}): Promise<DenoCacheGuardResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_DENO_CACHE_MAX_BYTES;
  const output = await runVibecoder([
    "deno-cache-guard",
    "--work-dir",
    options.workDir,
    "--max-bytes",
    String(maxBytes),
  ], GUARD_TIMEOUT_MS);
  const match = GUARD_OUTPUT.exec(output);
  if (match === null) {
    throw new Error(`unexpected deno-cache-guard output: ${output}`);
  }
  return {
    bytes: Number(match[1]),
    wiped: match[2] === "true",
    message: match[3]!,
  };
}
