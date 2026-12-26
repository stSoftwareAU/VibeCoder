/**
 * Worker log cleanup command.
 *
 * Issue #1902: hybrid age-based retention for `worker-PID.log` files,
 * replacing the count-based policy that destroyed overnight diagnostics
 * during restart storms. The pass itself is Rust:
 * `container/vibecoder/src/worker_log_cleanup.rs`. Callable from shell via the
 * Deno CLI (`deno run mod.ts <command>`).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { runVibecoder } from "../lib/vibecoder_binary.ts";
import {
  DEFAULT_HARD_CAP_COUNT,
  DEFAULT_MAX_AGE_DAYS,
  DEFAULT_TRANSCRIPT_HARD_CAP_COUNT,
  DEFAULT_TRANSCRIPT_MAX_AGE_DAYS,
} from "../lib/worker_log_cleanup.ts";

/** Budget for listing and pruning one directory. */
const CLEANUP_TIMEOUT_MS = 10 * 60 * 1000;

/** Limits the caller may set, with the default TypeScript holds, if any. */
const LIMITS: Record<string, number | undefined> = {
  "max-age-days": DEFAULT_MAX_AGE_DAYS,
  "hard-cap-count": DEFAULT_HARD_CAP_COUNT,
  "transcript-max-age-days": DEFAULT_TRANSCRIPT_MAX_AGE_DAYS,
  "transcript-hard-cap-count": DEFAULT_TRANSCRIPT_HARD_CAP_COUNT,
  "header-only-max-bytes": undefined,
  "header-only-min-age-minutes": undefined,
};

/**
 * Args:
 *   --log-dir <string>                  Directory containing logs (default:
 *                                       `$HOME/logs` — the fixed in-container
 *                                       mount, not the host's own log
 *                                       directory, Issue #873)
 *   --header-only-max-bytes <number>    Size threshold for stubs (default: 200)
 *   --header-only-min-age-minutes <num> Min age before stub deletion (default: 60)
 *   --max-age-days <number>             Max age before any log is deleted (default: 3)
 *   --hard-cap-count <number>           Hard ceiling on file count (default: 200)
 *   --transcript-max-age-days <number>  Max age of a transcript (default: 30)
 *   --transcript-hard-cap-count <num>   Hard ceiling on transcripts (default: 2000)
 */
export const workerLogCleanupCommand: Command = {
  name: "worker-log-cleanup",
  description:
    "Apply hybrid age/size retention to worker-PID.log files (Issue #1902)",

  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult> {
    const logDir = typeof args["log-dir"] === "string"
      ? args["log-dir"]
      : `${Deno.env.get("HOME") ?? "/tmp"}/logs`;

    const limits = Object.entries(LIMITS).flatMap(([name, preset]) => {
      const value = args[name] ?? preset;
      return value === undefined ? [] : [`--${name}`, String(value)];
    });
    const message = await runVibecoder(
      ["worker-log-cleanup", "--log-dir", logDir, ...limits],
      CLEANUP_TIMEOUT_MS,
    );
    return { success: true, message };
  },
};
