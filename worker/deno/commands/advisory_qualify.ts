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
 *
 * --base-root <checkout> --candidate-root <checkout> [--summary-file <path>]
 * instead qualifies every deno.lock of the candidate, nested ones included,
 * against the same path in the base (Issue #5939).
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
import {
  readDirEntries,
  runAdvisoryQualifyTree,
} from "../lib/advisory_inventories.ts";
import { fetchCrateIndex } from "../lib/crates_sparse_index.ts";
import { defaultOsvScanDeps } from "../lib/osv_advisory_scan.ts";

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
    const deps = {
      readTextFile: (path: string) => Deno.readTextFile(path),
      appendTextFile: (path: string, text: string) =>
        Deno.writeTextFile(path, text, { append: true }),
      osv: defaultOsvScanDeps(),
      fetchCrateIndex: (name: string) => fetchCrateIndex(name),
    };
    const baseRoot = str(args["base-root"]) ?? "";
    const candidateRoot = str(args["candidate-root"]) ?? "";
    if (baseRoot !== "" || candidateRoot !== "") {
      const single = [
        "base-lock",
        "candidate-lock",
        "config",
        "inventory",
        "manifest",
        "minimum-age-hours",
      ].filter((flag) => args[flag] !== undefined);
      if (baseRoot === "" || candidateRoot === "" || single.length > 0) {
        return {
          success: false,
          message:
            "advisory-qualify: --base-root and --candidate-root go together, and only with --summary-file",
        };
      }
      const tree = await runAdvisoryQualifyTree({
        baseRoot,
        candidateRoot,
        summaryFile: str(args["summary-file"]),
      }, { ...deps, readDir: readDirEntries });
      return { success: tree.success, message: tree.message, data: tree };
    }
    const result = await runAdvisoryQualify({
      baseLock: str(args["base-lock"]),
      candidateLock: str(args["candidate-lock"]),
      config: str(args["config"]),
      minimumAgeHours,
      manifests: str(args["manifest"]),
      inventory: str(args["inventory"]),
      summaryFile: str(args["summary-file"]),
    }, deps);
    return { success: result.success, message: result.message, data: result };
  },
};
