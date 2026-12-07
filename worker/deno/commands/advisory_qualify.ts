/**
 * advisory-qualify command (Issue #5717): the read-only pull-request gate.
 *
 * Usage:
 *   deno run --allow-read --allow-write --allow-net worker/deno/mod.ts advisory-qualify \
 *     --base-lock <path> --candidate-lock <path> [--config <deno.json>] \
 *     [--minimum-age-hours <hours>] \
 *     [--manifest <Cargo.toml>[,<Cargo.toml>…]] \
 *     --inventory <label> [--summary-file <path>]
 *   (deno.lock: --config <deno.json> is required. Cargo.lock: --config is
 *   refused and --minimum-age-hours <hours> is required, as Cargo has no
 *   native minimum release age. --manifest, Cargo.lock only, lists the
 *   candidate's Cargo.toml files so an older release of a retained yanked crate
 *   is judged by the requirements that actually apply to it.)
 * Cargo inventories additionally need --allow-run=cargo for native metadata.
 *
 * Config-optional. Exits non-zero (success false) unless the verdict is pass.
 */
import type { Command, CommandResult } from "../types.ts";
import {
  type AdvisoryQualifyResult,
  MINIMUM_AGE_HOURS_REFUSAL,
  numericFlagText,
  runAdvisoryQualify,
} from "../lib/advisory_qualify.ts";
import { fetchCrateIndex } from "../lib/crates_sparse_index.ts";
import { defaultOsvScanDeps } from "../lib/osv_advisory_scan.ts";
import { readCargoResolvedExposure } from "../lib/cargo_resolved_exposure.ts";

const str = (v: unknown): string | undefined =>
  typeof v === "string" ? v.trim() : undefined;

export const advisoryQualifyCommand: Command = {
  name: "advisory-qualify",
  description:
    "Qualify a PR's lockfile against its base for unfixed advisories (Issue #5717)",
  async execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<AdvisoryQualifyResult>> {
    const minimumAgeHours = numericFlagText(args["minimum-age-hours"]);
    if (minimumAgeHours === null) {
      return {
        success: false,
        message: `advisory-qualify: ${MINIMUM_AGE_HOURS_REFUSAL}`,
      };
    }
    const result = await runAdvisoryQualify({
      baseLock: str(args["base-lock"]),
      candidateLock: str(args["candidate-lock"]),
      config: str(args["config"]),
      minimumAgeHours,
      manifests: str(args["manifest"]),
      inventory: str(args["inventory"]),
      summaryFile: str(args["summary-file"]),
    }, {
      readTextFile: (path) => Deno.readTextFile(path),
      appendTextFile: (path, text) =>
        Deno.writeTextFile(path, text, { append: true }),
      osv: defaultOsvScanDeps(),
      fetchCrateIndex: (name) => fetchCrateIndex(name),
      cargoExposure: readCargoResolvedExposure,
    });
    return { success: result.success, message: result.message, data: result };
  },
};
