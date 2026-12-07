/**
 * reclaim-host-caches command (Issue #4498).
 *
 * Called by the launchers when the host is short of its disk claiming floor
 * plus the cargo build headroom (Issue #4540). It removes stale cargo
 * `target` directories (CACHEDIR.TAG-tagged build caches) from the host's
 * scratch and source roots, oldest first, until observed host free space
 * (or the labelled estimate without --disk-path) clears the floor plus the larger of the configured headroom and the cargo
 * build headroom.
 *
 * Usage:
 *   deno run --allow-env --allow-read --allow-write --allow-run \
 *     mod.ts reclaim-host-caches --base-dir <checkout> \
 *     --free-kb <n> --floor-kb <n> [--disk-path <host-path>] [--protect <dir>]...
 *
 * The settings come from the host's one `.config.json`, resolved from
 * `--base-dir` and CONFIG_FILE / CONFIG_PATH by `resolveHostConfigPath` exactly
 * as `container-launch-plan` does (Issue #750), so a host whose configuration
 * has moved has its `host_cache_reclaim_*` settings honoured. `--config <path>`
 * names the file directly instead and takes precedence; the launchers do not
 * pass it.
 *
 * Exit status: 0 whenever the command ran, including when the host is still
 * short afterwards. Non-zero only for bad arguments, an unreadable
 * configuration, an unreadable process table (nothing is removed), or a
 * failed disk remeasurement (further removals stop).
 *
 * The output is multi-line log text, one `[HOST_CACHE_RECLAIM]` line each for
 * removals, notable skips, and the summary. When the host is still short of
 * floor plus headroom, a final `largest host directories:` line names where the space is.
 * The launchers parse that phrase, so it must not change.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import type { Command, CommandResult } from "../types.ts";
import { resolveHostConfigPath } from "../lib/host_config_path.ts";
import {
  defaultCacheRoots,
  headroomBytesFor,
  type HostCacheReclaimConfig,
  type HostCacheReclaimDeps,
  type HostCacheReclaimResult,
  type HostDirectorySize,
  hostPathStyle,
  largestHostDirectories,
  minAgeMsFor,
  probeReclaimFreeBytes,
  readHostCacheReclaimConfig,
  reclaimHostCaches,
} from "../lib/host_cache_reclaim.ts";
import { cargoBuildHeadroomBytes } from "../lib/heavy_build_gate.ts";
import { resolveLogDirForCommand } from "./log_dir.ts";

/** Prefix on every line of the command's message (run.sh parses it). */
export const HOST_CACHE_RECLAIM_TAG = "[HOST_CACHE_RECLAIM]";

const KB = 1024;
const MIB = 1_048_576;
const GIB = 1_073_741_824;
const HOUR_MS = 3_600_000;

/** Injection for tests. Production passes nothing. */
export interface ReclaimHostCachesDeps {
  /** The environment reader (TMPDIR, TEMP, TMP, HOME). */
  env?: (name: string) => string | undefined;
  /** The home directory; defaults to HOME, then USERPROFILE. */
  homeDir?: string;
  /** Replaces the built-in default roots; configured extras still apply. */
  defaultRoots?: string[];
  /** Replaces any reclaim dependency (process table, sizes, removal, fs). */
  reclaim?: Partial<HostCacheReclaimDeps>;
}

/** What the command reports back as structured data. */
export interface ReclaimHostCachesData {
  removed: HostCacheReclaimResult["removed"];
  skipped: HostCacheReclaimResult["skipped"];
  freeBytesAfter: number;
  measuredFreeBytesAfter?: number;
  targetBytes: number;
  shortBytes: number;
  largest?: HostDirectorySize[];
}

export const reclaimHostCachesCommand: Command = {
  name: "reclaim-host-caches",
  description:
    "Remove stale cargo build caches from the host's scratch and source " +
    "roots when the host is below its disk floor (Issue #4498)",

  execute(
    args: Record<string, unknown>,
  ): Promise<CommandResult<ReclaimHostCachesData>> {
    return runReclaimHostCaches(args);
  },
};

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * A non-negative whole kilobyte count from a flag, or null when it is not one.
 * Accepts a number or a digit string; anything else is garbage and refused.
 */
function parseKilobytes(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

/**
 * The repeatable `--protect` flag: a single string or an array of them. Any
 * other shape, or an empty entry, is refused rather than dropped, because a
 * dropped protection would let a candidate be removed.
 */
function parseProtect(value: unknown): string[] | string {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  const paths: string[] = [];
  for (const entry of raw) {
    const trimmed = optionalString(entry);
    if (trimmed === undefined) {
      return `--protect must be a directory path, got ${JSON.stringify(entry)}`;
    }
    paths.push(trimmed);
  }
  return paths;
}

function megabytes(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MB`;
}

function gigabytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

function tagged(lines: string[]): string {
  return lines.map((line) => `${HOST_CACHE_RECLAIM_TAG} ${line}`).join("\n");
}

/** The `largest host directories: …` line run.sh keeps for its alert. */
function largestLine(largest: HostDirectorySize[]): string {
  const named = largest.length === 0
    ? "none found"
    : largest.map((dir) =>
      dir.bytes === null
        ? `${dir.path} (unmeasured)`
        : `${dir.path} (${gigabytes(dir.bytes)})`
    ).join("; ");
  return `largest host directories: ${named}`;
}

/**
 * Do the work. Separated so the tests can call it without the registry.
 *
 * @param args - `base-dir` (or `config`), `free-kb`, `floor-kb`, and
 *   repeatable `protect`
 * @param deps - Injection for tests; production passes nothing
 * @returns The command's result, with the log text as its message
 */
export async function runReclaimHostCaches(
  args: Record<string, unknown>,
  deps: ReclaimHostCachesDeps = {},
): Promise<CommandResult<ReclaimHostCachesData>> {
  const env = deps.env ?? ((name: string) => Deno.env.get(name));
  const baseDir = optionalString(args["base-dir"]);
  let configPath = optionalString(args["config"]);
  if (!configPath) {
    if (!baseDir) {
      return {
        success: false,
        message: "reclaim-host-caches requires --base-dir <checkout> " +
          "(or --config <file>)",
      };
    }
    try {
      configPath = resolveHostConfigPath({ baseDir, env });
    } catch (error) {
      return { success: false, message: (error as Error).message };
    }
  }

  const freeKb = parseKilobytes(args["free-kb"]);
  if (freeKb === null) {
    return {
      success: false,
      message: "reclaim-host-caches: --free-kb must be a non-negative whole " +
        `number of kilobytes, got ${JSON.stringify(args["free-kb"] ?? null)}`,
    };
  }
  const floorKb = parseKilobytes(args["floor-kb"]);
  if (floorKb === null) {
    return {
      success: false,
      message: "reclaim-host-caches: --floor-kb must be a non-negative whole " +
        `number of kilobytes, got ${JSON.stringify(args["floor-kb"] ?? null)}`,
    };
  }

  const protect = parseProtect(args["protect"]);
  if (typeof protect === "string") {
    return { success: false, message: `reclaim-host-caches: ${protect}` };
  }

  let config: HostCacheReclaimConfig;
  try {
    config = await readHostCacheReclaimConfig(configPath);
  } catch (error) {
    return {
      success: false,
      message: (error as Error).message,
    };
  }

  if (!config.enabled) {
    return {
      success: true,
      message: `${HOST_CACHE_RECLAIM_TAG} disabled by ` +
        `host_cache_reclaim_enabled=false in ${configPath}`,
    };
  }

  const { logDir } = await resolveLogDirForCommand({
    configFile: configPath,
    env: (name) => name === "HOME" ? deps.homeDir ?? env(name) : env(name),
  });
  const cargoHeadroomBytes = cargoBuildHeadroomBytes(undefined, logDir);
  const freeBytes = freeKb * KB;
  const floorBytes = floorKb * KB;
  const headroomBytes = headroomBytesFor(config.headroomGb);
  // Issue #4540: short of the cargo build headroom, a cargo repository's
  // issues are not claimed, so the reclaim acts there too, not only below
  // the floor. Issue #5744: a host that is not short still runs the routine
  // sweep, which removes only caches idle past the routine age.
  const short = freeBytes <
    floorBytes + Math.max(headroomBytes, cargoHeadroomBytes);
  const routineMinAgeMs = minAgeMsFor(config.routineAgeHours);

  const style = hostPathStyle();
  const home = deps.homeDir ?? env("HOME") ?? env("USERPROFILE");
  const roots = [
    ...(deps.defaultRoots ??
      defaultCacheRoots(home, env, [], style)),
    ...config.extraRoots,
  ];
  const diskPath = optionalString(args["disk-path"]);
  const reclaimDeps = {
    ...(diskPath
      ? { readFreeBytes: () => probeReclaimFreeBytes(diskPath) }
      : {}),
    ...deps.reclaim,
  };

  const result = await reclaimHostCaches({
    freeBytes,
    floorBytes,
    headroomBytes,
    cargoHeadroomBytes,
    minAgeMs: minAgeMsFor(config.minAgeHours),
    routineMinAgeMs,
    roots,
    protect,
  }, reclaimDeps);

  if (result.processTableError !== undefined && result.removed.length === 0) {
    // Nothing was removed, so the host is still below its floor. Sizing the
    // largest directories does not need the process table, and run.sh reads
    // the `largest host directories:` line before it checks the exit status,
    // so a host without lsof still gets the list in its unrecovered alert and
    // host-disk.json (PR #4500 review). The run stays unsuccessful.
    const lines = [
      "process table unreadable — removed nothing: " + result.processTableError,
    ];
    if (short) {
      lines.push(
        largestLine(await largestHostDirectories(roots, deps.reclaim ?? {})),
      );
    }
    return { success: false, message: tagged(lines) };
  }

  const lines: string[] = [];
  let freedBytes = 0;
  for (const removal of result.removed) {
    const idleHours = (removal.idleMs / HOUR_MS).toFixed(1);
    const routine = removal.routine ? ", routine sweep" : "";
    if (removal.bytes === null) {
      lines.push(
        `removed ${removal.path} (size unmeasured, idle ${idleHours} h${routine})`,
      );
    } else {
      freedBytes += removal.bytes;
      lines.push(
        `removed ${removal.path} (${
          megabytes(removal.bytes)
        }, idle ${idleHours} h${routine})`,
      );
    }
  }
  if (
    !short && result.removed.length === 0 && !result.diskProbeError &&
    !result.processTableError
  ) {
    // A routine sweep that found nothing idle long enough: one line, not a
    // list of every cache it kept, because it runs on every launch.
    return {
      success: true,
      message: tagged([
        `nothing to do: ${megabytes(freeBytes)} free is at or above the ` +
        `floor of ${megabytes(floorBytes)} plus the cargo build headroom of ` +
        `${megabytes(cargoHeadroomBytes)}, and the routine sweep ` +
        `found no cache idle for ${config.routineAgeHours} h`,
      ]),
      data: {
        removed: [],
        skipped: result.skipped,
        freeBytesAfter: result.freeBytesAfter,
        targetBytes: result.targetBytes,
        shortBytes: result.shortBytes,
      },
    };
  }
  // A routine-only run (the host was never short) does not list the caches
  // it kept: it runs on every launch, and the list explains nothing there.
  if (short) {
    for (const skip of result.skipped) {
      lines.push(`skipped ${skip.path}: ${skip.reason}`);
    }
  }
  lines.push(
    `removed cache contents ${megabytes(freedBytes)}; est. free ${
      megabytes(result.freeBytesAfter)
    } vs floor ${megabytes(floorBytes)}`,
  );
  if (result.measuredFreeBytesAfter !== undefined) {
    lines.push(
      `observed host free ${megabytes(result.measuredFreeBytesAfter)} ` +
        `(before ${megabytes(freeBytes)}, change ${
          megabytes(result.measuredFreeBytesAfter - freeBytes)
        }); ` +
        `target ${
          megabytes(result.targetBytes)
        }; concurrent host activity may affect the change`,
    );
  } else {
    lines.push(
      "host space returned: unverified; removed file sizes are not a host measurement",
    );
  }
  if (result.diskProbeError) {
    lines.push(
      `host disk probe failed — stopped removing caches: ${result.diskProbeError}`,
    );
  }

  if (result.processTableError) {
    lines.push(
      `process table recheck failed — stopped removing caches: ${result.processTableError}`,
    );
  }

  let largest: HostDirectorySize[] | undefined;
  if (
    (result.measuredFreeBytesAfter ?? result.freeBytesAfter) <
      result.targetBytes
  ) {
    largest = await largestHostDirectories(roots, deps.reclaim ?? {});
    lines.push(largestLine(largest));
  }

  const data: ReclaimHostCachesData = {
    removed: result.removed,
    skipped: result.skipped,
    freeBytesAfter: result.freeBytesAfter,
    ...(result.measuredFreeBytesAfter === undefined ? {} : {
      measuredFreeBytesAfter: result.measuredFreeBytesAfter,
    }),
    targetBytes: result.targetBytes,
    shortBytes: result.shortBytes,
    ...(largest ? { largest } : {}),
  };
  return {
    success: !result.diskProbeError && !result.processTableError,
    message: tagged(lines),
    data,
  };
}
