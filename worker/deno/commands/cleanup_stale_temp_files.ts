/**
 * Cleanup stale temp files command for the Vibe Coder worker.
 *
 * Removes stale temporary files and directories older than a configurable
 * age, callable from shell via the Deno CLI (`deno run mod.ts <command>`).
 *
 * Migrated from worker/shared/temp_utils.sh (Issue #901).
 * Issue #337: Periodic stale temp file cleanup. The scan itself is Rust:
 * `container/vibecoder/src/stale_temp_files.rs`.
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { runVibecoder } from "../lib/vibecoder_binary.ts";

/** Budget for removing what a day of orphaned runs left behind. */
const CLEANUP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Cleanup stale temp files command implementation.
 *
 * Args:
 *   --directory <string>       Directory to scan (required)
 *   --max-age-minutes <number> Maximum age in minutes (default: 1440 = 24 hours)
 */
export const cleanupStaleTempFilesCommand: Command = {
  name: "cleanup-stale-temp-files",
  description:
    "Remove stale temp files older than a configurable age (Issue #337)",

  async execute(
    args: Record<string, unknown>,
    _config: WorkerConfig,
  ): Promise<CommandResult> {
    const flags = ["directory", "max-age-minutes"].flatMap((name) =>
      args[name] === undefined ? [] : [`--${name}`, String(args[name])]
    );
    try {
      const message = await runVibecoder(
        ["cleanup-stale-temp-files", ...flags],
        CLEANUP_TIMEOUT_MS,
      );
      return { success: true, message };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
};
