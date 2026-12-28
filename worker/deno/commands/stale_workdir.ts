/**
 * Stale work directory cleanup command (Issue #1493).
 *
 * Scans `--work-dir` for stale or partial repository clones and removes
 * them using Rust. Invoked by run_housekeeping.ts during container startup so
 * unattended workers reclaim disk without waiting for the disk-pressure
 * cleanup to fire at 90% usage.
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import {
  DEFAULT_STALE_WORKDIR_DAYS,
  scanAndCleanupStaleWorkDirs,
  type StaleWorkDirResult,
} from "../lib/stale_workdir.ts";
import { resolveCommandWorkDir } from "../lib/command_work_dir.ts";

/**
 * Args:
 *   --work-dir <string>   Directory holding repository clones.
 *                         Defaults to config.workDir or WORK_DIR env var.
 *   --max-age-days <num>  Age threshold in days (default: 7, or
 *                         config.staleWorkDirDays when set).
 */
export const staleWorkDirCommand = {
  name: "stale-workdir",
  description:
    "Detect and remove stale or partial repository work directories (Issue #1493)",

  async execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
    envWorkDir: string | undefined = Deno.env.get("WORK_DIR"),
  ): Promise<CommandResult<StaleWorkDirResult>> {
    const workDir = resolveCommandWorkDir(args, config.workDir, envWorkDir);

    if (!workDir) {
      return {
        success: false,
        message:
          "stale-workdir: --work-dir is required (no config.workDir or WORK_DIR env var)",
      };
    }

    const configDays =
      typeof (config as unknown as { staleWorkDirDays?: number })
          .staleWorkDirDays === "number"
        ? (config as unknown as { staleWorkDirDays: number }).staleWorkDirDays
        : undefined;

    let maxAgeDays: number = configDays ?? DEFAULT_STALE_WORKDIR_DAYS;
    const ageArg = args["max-age-days"];
    if (typeof ageArg === "number") {
      maxAgeDays = ageArg;
    } else if (typeof ageArg === "string") {
      const parsed = parseInt(ageArg, 10);
      if (isNaN(parsed)) {
        return {
          success: false,
          message: `stale-workdir: invalid --max-age-days "${ageArg}"`,
        };
      }
      maxAgeDays = parsed;
    }

    const result = await scanAndCleanupStaleWorkDirs({ workDir, maxAgeDays });

    const removed = result.removedStale.length + result.removedPartial.length;
    const message = removed === 0
      ? `Scanned ${result.scanned} repo(s) in ${workDir}; no stale or partial directories found`
      : `Scanned ${result.scanned} repo(s) in ${workDir}; removed ${result.removedStale.length} stale and ${result.removedPartial.length} partial`;

    return {
      success: result.errors.length === 0,
      message: result.errors.length
        ? `stale-workdir failed: ${result.errors.join("; ")}`
        : message,
      data: result,
    };
  },
  // `satisfies`, not an annotation: the registry only ever calls
  // `execute(args, config)`, but the third parameter has to stay visible on
  // this constant so a test can hand it an empty `WORK_DIR` (Issue #966).
} satisfies Command;
