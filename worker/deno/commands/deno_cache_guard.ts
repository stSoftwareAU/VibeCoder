/**
 * Deno cache guard command (Issue #4302).
 *
 * Bounds the durable Deno cache the container entrypoint keeps at
 * `${workDir}/.deno-cache`. Run from startup housekeeping. The guard itself is
 * Rust: `container/vibecoder/src/deno_cache_guard.rs`.
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { resolveCommandWorkDir } from "../lib/command_work_dir.ts";
import { runVibecoder } from "../lib/vibecoder_binary.ts";

/** Budget for measuring and wiping a cache of many small files. */
const GUARD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Args:
 *   --work-dir <string>   Directory containing `.deno-cache/`.
 *                         Defaults to config.workDir or WORK_DIR env.
 *   --max-bytes <num>     Size cap in bytes (default: 2147483648).
 */
export const denoCacheGuardCommand = {
  name: "deno-cache-guard",
  description:
    "Wipe the durable Deno cache when it exceeds its size cap (Issue #4302)",

  async execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
    envWorkDir: string | undefined = Deno.env.get("WORK_DIR"),
  ): Promise<CommandResult> {
    const workDir = resolveCommandWorkDir(args, config.workDir, envWorkDir);
    if (!workDir) {
      return {
        success: false,
        message:
          "deno-cache-guard: --work-dir is required (no config.workDir or WORK_DIR env var)",
      };
    }

    const rawMax = args["max-bytes"];
    try {
      const message = await runVibecoder([
        "deno-cache-guard",
        "--work-dir",
        workDir,
        ...(rawMax === undefined ? [] : ["--max-bytes", String(rawMax)]),
      ], GUARD_TIMEOUT_MS);
      return { success: true, message };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
  // `satisfies`, not an annotation: the registry only ever calls
  // `execute(args, config)`, but the third parameter has to stay visible on
  // this constant so a test can hand it an empty `WORK_DIR` (Issue #966).
} satisfies Command;
