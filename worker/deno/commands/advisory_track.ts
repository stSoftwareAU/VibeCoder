/**
 * advisory-track command (Issue #5717): the trusted scheduled service and the
 * only writer of advisory tracking issues.
 *
 * Usage:
 *   deno run --allow-read --allow-run --allow-net --allow-env worker/deno/mod.ts advisory-track \
 *     --repo owner/repo --locks worker/deno/deno.lock[,more] \
 *     [--review-interval-hours 168] [--trusted-author <login>]
 *
 * Config-optional. Exits non-zero (success false) if a scan or `gh` call fails.
 */
import type { Command, CommandResult } from "../types.ts";
import {
  type AdvisoryTrackResult,
  runAdvisoryTrack,
  runGh,
} from "../lib/advisory_track.ts";
import { defaultOsvScanDeps } from "../lib/osv_advisory_scan.ts";

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v.trim() : undefined;

export const advisoryTrackCommand: Command = {
  name: "advisory-track",
  description:
    "Reconcile deduplicated advisory tracking issues from a fresh scan (Issue #5717)",
  async execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<AdvisoryTrackResult>> {
    const rawInterval = str(args["review-interval-hours"]);
    const interval = rawInterval === undefined || rawInterval === ""
      ? undefined
      : Number(rawInterval);
    if (
      interval !== undefined && !(Number.isFinite(interval) && interval > 0)
    ) {
      return {
        success: false,
        message:
          "advisory-track: --review-interval-hours must be a number greater than 0",
      };
    }
    const result = await runAdvisoryTrack({
      repo: str(args["repo"]),
      locks: str(args["locks"]),
      reviewIntervalHours: interval,
      trustedAuthor: str(args["trusted-author"]),
    }, {
      readTextFile: (path) => Deno.readTextFile(path),
      osv: defaultOsvScanDeps(),
      gh: runGh,
      now: new Date(),
    });
    return { success: result.success, message: result.message, data: result };
  },
};
