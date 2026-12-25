/**
 * advisory-track command (Issue #5717): the trusted scheduled service and a
 * writer of advisory tracking issues. The fleet audit templates write them too,
 * so it reconciles only issues filed by the `advisory-track` tracker
 * (Issue #6194).
 *
 * Usage:
 *   deno run --allow-read --allow-run --allow-net --allow-env worker/deno/mod.ts advisory-track \
 *     --repo owner/repo --locks worker/deno/deno.lock[,more] \
 *     [--cargo-minimum-age-hours <hours>] [--review-interval-hours 168] [--trusted-author <login>]
 *
 * --cargo-minimum-age-hours is required when --locks includes a Cargo.lock
 * (Cargo has no native minimum release age). Locks are deno.lock or Cargo.lock.
 *
 * --locks-root <checkout> replaces --locks: it tracks every deno.lock in the
 * checkout, nested ones included, by its path from there (Issue #5939).
 *
 * Config-optional. Exits non-zero (success false) if a scan, the CISA
 * exploited vulnerabilities catalogue or a `gh` call fails.
 */
import type { Command, CommandResult } from "../types.ts";
import {
  type AdvisoryTrackResult,
  runAdvisoryTrack,
  runGh,
} from "../lib/advisory_track.ts";
import {
  numericFlagText,
  parseMinimumAgeHours,
} from "../lib/advisory_qualify.ts";
import { fetchKnownExploitedCves } from "../lib/advisory_exploitation.ts";
import { readDirEntries } from "../lib/advisory_inventories.ts";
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
    const rawInterval = numericFlagText(args["review-interval-hours"]);
    const interval = rawInterval === undefined || rawInterval === ""
      ? undefined
      : rawInterval === null
      ? NaN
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
    const rawCargoAge = numericFlagText(args["cargo-minimum-age-hours"]);
    const cargoAge = rawCargoAge === undefined || rawCargoAge === ""
      ? undefined
      : rawCargoAge === null
      ? null
      : parseMinimumAgeHours(rawCargoAge);
    if (cargoAge === null) {
      return {
        success: false,
        message:
          "advisory-track: --cargo-minimum-age-hours must be a non-negative number",
      };
    }
    const result = await runAdvisoryTrack({
      repo: str(args["repo"]),
      locks: str(args["locks"]),
      locksRoot: str(args["locks-root"]),
      reviewIntervalHours: interval,
      cargoMinimumAgeHours: cargoAge,
      trustedAuthor: str(args["trusted-author"]),
    }, {
      readTextFile: (path) => Deno.readTextFile(path),
      osv: defaultOsvScanDeps(),
      gh: runGh,
      readDir: readDirEntries,
      knownExploitedCves: () => fetchKnownExploitedCves(),
      now: new Date(),
    });
    return { success: result.success, message: result.message, data: result };
  },
};
