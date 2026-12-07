/**
 * advisory-track command (Issue #5717): the trusted scheduled service and the
 * only writer of advisory tracking issues.
 *
 * Usage:
 *   deno run --allow-read --allow-run --allow-net --allow-env worker/deno/mod.ts advisory-track \
 *     --repo owner/repo --locks worker/deno/deno.lock[,more] \
 *     [--cargo-minimum-age-hours <hours>] [--review-interval-hours 168] [--trusted-author <login[,login]>]
 *
 * --cargo-minimum-age-hours is required when --locks includes a Cargo.lock
 * (Cargo has no native minimum release age). Locks are deno.lock or Cargo.lock.
 *
 * Config-optional. Exits non-zero (success false) if a scan or `gh` call fails.
 */
import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import {
  type AdvisoryTrackResult,
  advisoryTrustedAuthors,
  runAdvisoryTrack,
  runGh,
} from "../lib/advisory_track.ts";
import {
  numericFlagText,
  parseMinimumAgeHours,
} from "../lib/advisory_qualify.ts";
import { defaultOsvScanDeps } from "../lib/osv_advisory_scan.ts";
import { readCargoResolvedExposure } from "../lib/cargo_resolved_exposure.ts";

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v.trim() : undefined;

export const advisoryTrackCommand: Command = {
  name: "advisory-track",
  description:
    "Reconcile deduplicated advisory tracking issues from a fresh scan (Issue #5717)",
  async execute(
    args: Record<string, unknown>,
    config: WorkerConfig,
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
      reviewIntervalHours: interval,
      cargoMinimumAgeHours: cargoAge,
      trustedAuthor: advisoryTrustedAuthors([
        ...(config.serviceAccounts ?? []),
        ...(config.fleetPrAuthors ?? []),
      ], str(args["trusted-author"])).join(","),
    }, {
      readTextFile: (path) => Deno.readTextFile(path),
      osv: defaultOsvScanDeps(),
      gh: runGh,
      now: new Date(),
      cargoExposure: readCargoResolvedExposure,
    });
    return { success: result.success, message: result.message, data: result };
  },
};
