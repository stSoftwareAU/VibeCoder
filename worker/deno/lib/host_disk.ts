/**
 * Host free-disk awareness for the worker (Issue #226).
 *
 * ## What went wrong
 *
 * Host GRQ-23 crashed with its data volume full on 2026-08-21. The
 * container store had grown 36 → 74 GB in 36 hours and the worker measured
 * nothing it could act on: inside the container `df` on the work volume
 * reports the *virtual* 504 GB volume image (8 % used), not the host
 * filesystem the image is thin-provisioned on — so the existing work-dir
 * disk check (`disk_space.ts`) saw a nearly empty disk while the host had
 * a few GB left. The worker claimed two issues, its log writes started
 * failing at 10:39Z while its GitHub heartbeats kept beating, the agents'
 * work was lost and the host went down.
 *
 * ## The design
 *
 * - The **launcher** measures the host filesystem (`df -kP`) once per
 *   launch and hands the reading in as `VIBE_HOST_DISK_AVAIL_BYTES` /
 *   `VIBE_HOST_DISK_TOTAL_BYTES`; it also refuses to launch below a hard
 *   floor (run.sh), after the store reclamation has had its chance.
 * - The **worker** keeps that baseline and estimates the host's current
 *   free space as `baseline − growth of the work volume since launch`
 *   (the volume image only grows on the host), re-probed on a bounded
 *   cadence. In native mode (no baseline) the work dir's own filesystem
 *   is the host, so `df` there is the truth.
 * - The **launcher keeps measuring** (Issue #1550). It runs every few
 *   minutes from launchd/cron and, when a worker is already up, writes the
 *   fresh `df` reading to `host-disk.json` in the worker log directory —
 *   the one host path the container mounts read-write. The worker adopts a
 *   reading that is newer than what it holds and not stale, and re-bases
 *   the growth term at that moment. A baseline taken once could only ever
 *   fall: on GRQ-25 the host freed 26 GB mid-run and the worker stayed
 *   parked below the floor for the hour (39 GB estimated, 66 GB real), and
 *   five hours later another account wrote 21 GB the estimate could not see
 *   (37 GB estimated, 23 GB real). Only a host-side measurement can move
 *   the figure either way, and that is the only thing that does.
 * - Below the **low floor** the worker stops claiming (the claim guard
 *   drains the pool exactly as the spend ceiling does) and reports
 *   `host-disk: degraded`; below the **hard floor** the launcher never
 *   starts it.
 *
 * Every probe is injectable; nothing here runs a subprocess in tests.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  isNonNegative,
  parseNumber,
  resolveSetting,
} from "./config_precedence.ts";
import { formatDuration } from "./logger.ts";
import { runWithTimeout } from "./subprocess_timeout.ts";
import {
  classifyWorkVolumeRatchet,
  describeWorkVolumeRatchet,
  type WorkVolumeRatchet,
} from "./work_volume_ratchet.ts";

/** Env the launcher sets from the host's `df` at launch. */
export const HOST_DISK_AVAIL_ENV = "VIBE_HOST_DISK_AVAIL_BYTES";
export const HOST_DISK_TOTAL_ENV = "VIBE_HOST_DISK_TOTAL_BYTES";
/** Operator overrides for the floors, in whole gigabytes / percent. */
export const HOST_DISK_LOW_FLOOR_GB_ENV = "VIBE_HOST_DISK_LOW_FLOOR_GB";
export const HOST_DISK_LOW_FLOOR_PERCENT_ENV =
  "VIBE_HOST_DISK_LOW_FLOOR_PERCENT";

/** Below this much free the worker stops claiming new work. */
export const DEFAULT_LOW_FLOOR_GB = 20;
/** …or below this percentage of the filesystem, whichever is larger. */
export const DEFAULT_LOW_FLOOR_PERCENT = 10;

/** Bytes in one GiB, shared with the hard-kill host disk figure. */
export const GIB = 1_073_741_824;
const DF_TIMEOUT_MS = 10_000;

/** One free-space reading of a filesystem. */
export interface DiskReading {
  /** Bytes available to this user. */
  availableBytes: number;
  /** Bytes used. */
  usedBytes: number;
  /** Filesystem size in bytes. */
  totalBytes: number;
}

/** What the worker believes about the host's disk right now. */
export interface HostDiskStatus {
  level: "ok" | "low" | "unknown";
  /** Estimated (or measured) host free bytes, when known. */
  availableBytes?: number;
  totalBytes?: number;
  /** Where the number came from. */
  source: "launch-baseline" | "native-df" | "none";
  /** Human-readable reason for the level. */
  detail: string;
}

/**
 * Parse POSIX `df -kP` output.
 *
 * The data line may wrap when the device name is long, so the numeric
 * columns are read from the last line: 1024-blocks, used, available.
 */
export function parseDfKP(text: string): DiskReading | null {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter((l) =>
    l !== ""
  );
  if (lines.length < 2) return null;
  const numbers = lines[lines.length - 1]!.split(/\s+/)
    .map((f) => Number(f))
    .filter((n) => Number.isFinite(n));
  if (numbers.length < 3) return null;
  const total = numbers[0]! * 1024;
  const used = numbers[1]! * 1024;
  const available = numbers[2]! * 1024;
  if (total <= 0 || available < 0 || used < 0) return null;
  return { availableBytes: available, usedBytes: used, totalBytes: total };
}

/** Production `df -kP <path>` probe. */
export async function probeDiskReading(
  path: string,
): Promise<DiskReading | null> {
  // No `quiet: true` (Issue #345): `quiet` sets `stdout: "null"` and returns
  // an empty string, so `parseDfKP` saw nothing and every reading came back
  // as "df unreadable" — the blind host-disk signal in the GRQ-23 outage.
  const result = await runWithTimeout("df", ["-kP", path], {
    timeoutMs: DF_TIMEOUT_MS,
  });
  if (!result.ok || result.value.timedOut || !result.value.success) {
    return null;
  }
  return parseDfKP(result.value.stdout);
}

/** Where one floor term's value came from (Issue #732). */
export type DiskFloorSource = "config" | "env" | "default";

/** The floors, and where each term came from. */
export interface DiskFloors {
  lowFloorGb: number;
  lowFloorPercent: number;
  /** Where `lowFloorGb` came from. */
  lowFloorGbSource: DiskFloorSource;
  /** Where `lowFloorPercent` came from. */
  lowFloorPercentSource: DiskFloorSource;
}

/**
 * The floor terms a deployment states in `.config.json` (Issue #732).
 *
 * Both optional: an unset term takes the environment override, and failing
 * that the default, so a host that configures neither behaves exactly as it
 * did before this was configurable.
 */
export interface ConfiguredDiskFloors {
  hostDiskLowFloorGb?: number;
  hostDiskLowFloorPercent?: number;
}

/** A finite number from an env value, or null when unset/blank/garbage. */
function envNumber(value: string | undefined): number | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolve the claiming floor's two terms, and say where each came from.
 *
 * Precedence, per the rule Issue #289 set for every other knob: **the
 * `.config.json` key always wins over the environment variable**, and the
 * default applies only when neither states a usable value. The terms resolve
 * independently, so a deployment may pin the percentage in its configuration
 * and still raise the gigabyte term for one launch from the environment.
 *
 * The floor is the *larger* of the two ({@link lowFloorBytes}), which on a
 * 1.875 TB filesystem makes the 10 % term ≈ 187 GB — the reading that refused
 * work on a host with 37.5 GB free (Issue #732). The default formula is
 * unchanged; what changed is that a deployment can now state its own, in the
 * file the rest of its configuration lives in.
 *
 * @param env - Environment reader (injectable for tests)
 * @param configured - The deployment's `.config.json` floor terms, if any
 * @returns Both terms and the origin of each
 */
export function resolveDiskFloors(
  env: (name: string) => string | undefined,
  configured: ConfiguredDiskFloors = {},
): DiskFloors {
  // The rule itself now lives in config_precedence.ts (Issue #874), so this
  // site states which sources it has rather than re-deciding which one wins.
  // Behaviour is unchanged: config, then environment, then default, with an
  // unusable value in either treated as absent.
  const gb = resolveSetting<number>({
    configKey: "host_disk_low_floor_gb",
    envVar: HOST_DISK_LOW_FLOOR_GB_ENV,
    env,
    configured: configured.hostDiskLowFloorGb,
    fallback: DEFAULT_LOW_FLOOR_GB,
    parse: parseNumber,
    accept: isNonNegative,
  });
  const percent = resolveSetting<number>({
    configKey: "host_disk_low_floor_percent",
    envVar: HOST_DISK_LOW_FLOOR_PERCENT_ENV,
    env,
    configured: configured.hostDiskLowFloorPercent,
    fallback: DEFAULT_LOW_FLOOR_PERCENT,
    parse: parseNumber,
    accept: (value) => isNonNegative(value) && value <= 100,
  });

  return {
    lowFloorGb: gb.value,
    lowFloorGbSource: gb.source,
    lowFloorPercent: percent.value,
    lowFloorPercentSource: percent.source,
  };
}

/**
 * Read the deployment's floor terms out of its `.config.json` (Issue #732).
 *
 * Used by the launcher, which resolves the floor before any worker has loaded
 * a configuration. Absent file → no terms stated, which is what an
 * unconfigured host has always had. A file that exists but cannot be read or
 * parsed is **not** silently treated as unconfigured: it throws, because
 * quietly claiming at a different floor than the operator wrote is the class
 * of fault this issue is about.
 *
 * @param configFile - Host path of the worker configuration file
 * @returns The stated terms; empty when the file states none
 * @throws When the file exists but is unreadable or is not a JSON object
 */
export async function readConfiguredDiskFloors(
  configFile: string,
): Promise<ConfiguredDiskFloors> {
  let text: string;
  try {
    text = await Deno.readTextFile(configFile);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw new Error(
      `Cannot read the host disk floor: ${configFile} is unreadable ` +
        `(${(error as Error).message}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Cannot read the host disk floor: ${configFile} is not valid JSON ` +
        `(${(error as Error).message}).`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Cannot read the host disk floor: ${configFile} is not a JSON object.`,
    );
  }

  const record = parsed as Record<string, unknown>;
  const gb = record["host_disk_low_floor_gb"];
  const percent = record["host_disk_low_floor_percent"];
  return {
    ...(typeof gb === "number" ? { hostDiskLowFloorGb: gb } : {}),
    ...(typeof percent === "number"
      ? { hostDiskLowFloorPercent: percent }
      : {}),
  };
}

/**
 * The origin of each term, in the compact form the launch plan carries.
 *
 * The launcher prints it beside the free-space reading, so a refused claim
 * says which knob would move it (Issue #732).
 *
 * @param floors - The resolved floors
 * @returns e.g. `gb=env,percent=config`
 */
export function diskFloorOrigin(floors: DiskFloors): string {
  return `gb=${floors.lowFloorGbSource},percent=${floors.lowFloorPercentSource}`;
}

/**
 * One line naming the resolved floor and where each term came from.
 *
 * @param floors - The resolved floors
 * @param totalBytes - Size of the filesystem the floor is taken against
 * @returns A human-readable description
 */
export function describeDiskFloors(
  floors: DiskFloors,
  totalBytes: number,
): string {
  const byGb = floors.lowFloorGb * GIB;
  const byPercent = (floors.lowFloorPercent / 100) * totalBytes;
  const winner = byGb >= byPercent ? "the GB term" : "the percent term";
  return `${
    Math.round(lowFloorBytes(totalBytes, floors) / GIB * 10) / 10
  } GB ` +
    `(${winner}: ${floors.lowFloorGb} GB [${floors.lowFloorGbSource}] vs ` +
    `${floors.lowFloorPercent}% [${floors.lowFloorPercentSource}] of ` +
    `${Math.round(totalBytes / GIB)} GB)`;
}

/** The larger of the two floors, in bytes, for a filesystem of `totalBytes`. */
export function lowFloorBytes(totalBytes: number, floors: DiskFloors): number {
  return Math.max(
    floors.lowFloorGb * GIB,
    (floors.lowFloorPercent / 100) * totalBytes,
  );
}

/**
 * The launcher's per-tick reading, as written to the worker log directory
 * (Issue #1550): `<log dir>/host-disk.json`, host-side
 * `${RUN_CORE_LOG_DIR}/host-disk.json`, guest-side `${HOME}/logs/host-disk.json`.
 */
export const HOST_DISK_REFRESH_FILE = "host-disk.json";

/**
 * Launcher-side override of the refresh interval (Issue #1691), read by
 * `run.sh` as `HOST_DISK_REFRESH_SECONDS` while it sits attached to its
 * container. The launcher rewrites the file itself every five minutes for as
 * long as the container runs, because a scheduler that never overlaps a
 * still-running job (launchd's `StartInterval`) gives it no second tick to
 * do so from. Tests set this to a second or two; production leaves it unset.
 */
export const HOST_DISK_REFRESH_INTERVAL_ENV = "VIBE_HOST_DISK_REFRESH_SECONDS";

/**
 * How old a launcher reading may be and still be adopted. The launcher
 * refreshes every 300 s — from its scheduler tick, or from the attached
 * launcher itself while the container runs (Issue #1691); three missed
 * refreshes means it is not running, and a figure from a dead launcher is not
 * fresher than what the worker holds.
 */
export const DEFAULT_REFRESH_MAX_AGE_MS = 15 * 60_000;

/** One reading the launcher took of the host filesystem (Issue #1550). */
export interface HostDiskRefresh {
  availableBytes: number;
  totalBytes: number;
  /** When the launcher measured, Unix seconds. */
  measuredAt: number;
  /**
   * Whether the runtime refused to trim the work volume this launch
   * (Issue #2080). Absent from older launchers, which reads as `false`.
   */
  workVolumeTrimRefused?: boolean;
  /**
   * Whether the launcher declined to recreate the work volume this launch,
   * because recreating it would not return the missing space to the host
   * (`[WORK_VOLUME_UNRECOVERED]`). Absent from older launchers, which reads as
   * `false`.
   */
  workVolumeRecreateDeclined?: boolean;
  /**
   * Whether the launcher recreated the work volume this launch and the host
   * was still below its floor afterwards, with that reading recorded so the
   * next launch declines against it instead of recreating again (Issue #4498).
   * Absent from older launchers, which reads as `false`.
   */
  workVolumeRecreateUnrecovered?: boolean;
  /**
   * The text of the largest host directories line the launcher logged, for
   * the stop reason. Control characters are stripped and the length capped
   * (see {@link MAX_LARGEST_HOST_DIRECTORIES_CHARS}); absent or blank reads as
   * none.
   */
  largestHostDirectories?: string;
  /**
   * What the host's container store held when the host last read below its
   * floor (Issue #6114). Absent until the launcher has measured one.
   */
  containerStore?: LauncherContainerStore;
}

/**
 * The launcher's reading of the host's container store. A kind that could not
 * be measured is absent, never 0.
 */
export interface LauncherContainerStore {
  images?: number;
  containers?: number;
  volumes?: number;
  /** When the launcher measured, Unix seconds. */
  measuredAt: number;
}

/**
 * Parse the launcher's `containerStore`. It is a diagnostic, so a malformed one
 * is dropped and never costs the worker the free-space reading beside it.
 */
function parseContainerStore(
  value: unknown,
): LauncherContainerStore | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const o = value as Record<string, unknown>;
  const size = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!size(o.measuredAt) || o.measuredAt === 0) return undefined;
  return {
    measuredAt: o.measuredAt,
    ...(size(o.images) ? { images: o.images } : {}),
    ...(size(o.containers) ? { containers: o.containers } : {}),
    ...(size(o.volumes) ? { volumes: o.volumes } : {}),
  };
}

/** The longest `largestHostDirectories` text the worker keeps. */
export const MAX_LARGEST_HOST_DIRECTORIES_CHARS = 2000;

/**
 * Make the launcher's directory text safe to render on one log line: every
 * control character (newlines included) becomes a space, the ends are trimmed,
 * and the result is capped. Blank after that reads as absent.
 */
function sanitiseLargestHostDirectories(text: string): string | undefined {
  const flat = text
    // Control characters are the point: they must not reach a log line.
    // deno-lint-ignore no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ")
    .trim()
    .slice(0, MAX_LARGEST_HOST_DIRECTORIES_CHARS)
    .trim();
  return flat === "" ? undefined : flat;
}

/** Parse a `host-disk.json` body; anything malformed reads as no reading. */
export function parseHostDiskRefresh(text: string): HostDiskRefresh | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  const avail = o.availableBytes;
  const total = o.totalBytes;
  const at = o.measuredAt;
  if (
    typeof avail !== "number" || typeof total !== "number" ||
    typeof at !== "number" || !Number.isFinite(avail) ||
    !Number.isFinite(total) || !Number.isFinite(at) || avail < 0 ||
    total <= 0 || at <= 0
  ) {
    return null;
  }
  const refused = o.workVolumeTrimRefused;
  if (refused !== undefined && typeof refused !== "boolean") return null;
  const declined = o.workVolumeRecreateDeclined;
  if (declined !== undefined && typeof declined !== "boolean") return null;
  const unrecovered = o.workVolumeRecreateUnrecovered;
  if (unrecovered !== undefined && typeof unrecovered !== "boolean") {
    return null;
  }
  const dirs = o.largestHostDirectories;
  if (dirs !== undefined && typeof dirs !== "string") return null;
  const largest = dirs === undefined
    ? undefined
    : sanitiseLargestHostDirectories(dirs);
  const store = parseContainerStore(o.containerStore);
  return {
    availableBytes: avail,
    totalBytes: total,
    measuredAt: at,
    ...(refused === undefined ? {} : { workVolumeTrimRefused: refused }),
    ...(declined === undefined ? {} : { workVolumeRecreateDeclined: declined }),
    ...(unrecovered === undefined
      ? {}
      : { workVolumeRecreateUnrecovered: unrecovered }),
    ...(largest === undefined ? {} : { largestHostDirectories: largest }),
    ...(store === undefined ? {} : { containerStore: store }),
  };
}

/** Read the launcher's reading file; missing or unreadable is no reading. */
export async function readHostDiskRefreshFile(
  path: string,
): Promise<HostDiskRefresh | null> {
  try {
    return parseHostDiskRefresh(await Deno.readTextFile(path));
  } catch {
    return null;
  }
}

/** The launch baseline the launcher passed in, if any. */
export interface HostDiskBaseline {
  availableBytes: number;
  totalBytes: number;
}

export function readHostDiskBaseline(
  env: (name: string) => string | undefined,
): HostDiskBaseline | null {
  const avail = envNumber(env(HOST_DISK_AVAIL_ENV));
  const total = envNumber(env(HOST_DISK_TOTAL_ENV));
  if (avail === null || total === null || avail < 0 || total <= 0) {
    return null;
  }
  return { availableBytes: avail, totalBytes: total };
}

export function formatGb(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

/**
 * Estimate the host's free space from the launch baseline and the work
 * volume's growth since launch (Issue #226).
 *
 * The thin-provisioned volume image only grows on the host, so every byte
 * the work volume gained since launch is a byte the host lost. Shrinkage is
 * ignored (a freed block inside the volume does not come back to the host).
 *
 * Issue #384: the third argument is therefore the volume's **high-water
 * mark**, not its current usage. Passing the current reading made a
 * guest-side sweep look like host free space — the tier reclaim deleted
 * 18 GB inside the guest, the estimate rose by 18 GB the host never got, and
 * `healed` came back true while `df` on the host had not moved a byte.
 */
export function estimateHostFree(
  baseline: HostDiskBaseline,
  volumeUsedAtLaunch: number | null,
  volumeUsedPeak: number | null,
): number {
  if (volumeUsedAtLaunch === null || volumeUsedPeak === null) {
    return baseline.availableBytes;
  }
  const growth = Math.max(0, volumeUsedPeak - volumeUsedAtLaunch);
  return Math.max(0, baseline.availableBytes - growth);
}

/** Classify a free-space figure against the floors. */
export function classifyHostDisk(
  availableBytes: number,
  totalBytes: number,
  floors: DiskFloors,
): { level: "ok" | "low"; detail: string } {
  const floor = lowFloorBytes(totalBytes, floors);
  const percent = totalBytes > 0
    ? ((availableBytes / totalBytes) * 100).toFixed(1)
    : "?";
  const summary = `${formatGb(availableBytes)} free (${percent}%) of ${
    formatGb(totalBytes)
  }, floor ${formatGb(floor)}`;
  if (availableBytes < floor) {
    return { level: "low", detail: `${summary} — below the floor` };
  }
  return { level: "ok", detail: summary };
}

/** Injectable pieces of the monitor. */
export interface HostDiskMonitorOptions {
  /** Work directory whose filesystem is probed. */
  workDir: string;
  env?: (name: string) => string | undefined;
  probe?: (path: string) => Promise<DiskReading | null>;
  now?: () => number;
  /** Minimum milliseconds between probes. */
  sampleIntervalMs?: number;
  log?: (message: string) => void;
  /**
   * The deployment's `.config.json` floor terms (Issue #732). Omitted → the
   * environment and the defaults decide, exactly as before.
   */
  floors?: ConfiguredDiskFloors;
  /**
   * The launcher's per-tick reading file (Issue #1550). Omitted → the
   * launch baseline stands for the whole run, exactly as before.
   */
  refreshFile?: string;
  /** Reads the refresh file (injectable for tests). */
  readRefresh?: (path: string) => Promise<HostDiskRefresh | null>;
  /** A reading older than this is ignored. */
  refreshMaxAgeMs?: number;
  /**
   * Measures the ephemeral cargo root on the container's own layer (Issue
   * #5105); null = not measured or not applicable. Called by a probing
   * `check` whose launch-baseline level is not `ok`. Refreshes run in the
   * background, at most once per sample interval, with no overlapping walk.
   * `force` does not bypass that throttle. The next probing check names the
   * completed figure without delaying the disk-floor verdict.
   * Omitted → only {@link HostDiskMonitor.recordEphemeralCargoRootBytes}
   * feeds the figure.
   */
  measureEphemeralCargoRoot?: () => Promise<number | null>;
  /**
   * Does the ephemeral cargo root apply on this runtime (Issue #5105)?
   * Decided synchronously before a refresh starts, so a runtime where it does
   * not apply never walks or announces the root. Omitted → it applies.
   */
  ephemeralCargoRootApplies?: () => boolean;
  /**
   * Told of each probe that reads below the floor (Issue #6114). It must
   * return at once: the verdict does not wait for it, and a throw is logged.
   */
  onLow?: () => void;
}

/**
 * Keeps the worker's view of the host disk current on a bounded cadence.
 */
export class HostDiskMonitor {
  private readonly workDir: string;
  private readonly env: (name: string) => string | undefined;
  private readonly probe: (path: string) => Promise<DiskReading | null>;
  private readonly now: () => number;
  private readonly sampleIntervalMs: number;
  private readonly log: (message: string) => void;
  private readonly floors: DiskFloors;
  /** The launch baseline, re-based by each adopted launcher reading. */
  private baseline: HostDiskBaseline | null;
  private readonly refreshFile: string | undefined;
  private readonly readRefresh: (
    path: string,
  ) => Promise<HostDiskRefresh | null>;
  private readonly refreshMaxAgeMs: number;
  private readonly measureEphemeralCargoRoot:
    | (() => Promise<number | null>)
    | undefined;
  private readonly ephemeralCargoRootApplies: (() => boolean) | undefined;
  private readonly onLow: (() => void) | undefined;
  /** When the figure the estimate rests on was measured (Issue #1550). */
  private adoptedMeasuredAtMs: number;
  /** Age of the adopted launcher reading at the last check, if any. */
  private refreshAgeMs: number | undefined;
  private volumeUsedAtLaunch: number | null = null;
  /** Highest volume usage seen this run — what the host has lost (#384). */
  private volumeUsedPeak: number | null = null;
  /** Most recent volume usage, for the ratchet split (#384). */
  private volumeUsedNow: number | null = null;
  /**
   * Bytes the work volume has grown by, summed across launcher re-bases, so
   * it only ever rises (Issue #5105). The peak above is re-based to the
   * current usage on each adopted launcher reading; this total is not.
   */
  private workVolumeGrowthTotal = 0;
  /** Highest ephemeral cargo root size measured (Issue #5105). */
  private ephemeralCargoRootPeakBytes = 0;
  /** The launcher's word that the runtime refused the trim (#2080). */
  private trimRefused = false;
  /** The launcher's word that it declined to recreate the work volume. */
  private recreateDeclined = false;
  /** The launcher's word that a recreate ran and left the host short. */
  private recreateUnrecovered = false;
  /** The launcher's largest-host-directories text, if it wrote one. */
  private largestDirs: string | undefined = undefined;
  /** The launcher's container-store reading, if it wrote one. */
  private store: LauncherContainerStore | undefined = undefined;
  /**
   * The ephemeral cargo root's last completed measurement: the bytes it holds
   * on the container's own layer, fed by the work-volume report (Issue #5105),
   * and when that figure was taken via this.now() (Issue #5797). One value, so
   * the bytes and their timestamp cannot drift apart; null = not measured.
   */
  private ephemeralCargoRootMeasurement: { bytes: number; at: number } | null =
    null;
  /** Why the monitor's own refresh of the root failed; null when it did not. */
  private ephemeralCargoRootError: string | null = null;
  private ephemeralCargoRootSampleAt: number | undefined;
  private ephemeralCargoRootRefresh: Promise<void> | undefined;
  private baselined = false;
  private lastSampleAt: number | undefined;
  private lastStatus: HostDiskStatus = {
    level: "unknown",
    source: "none",
    detail: "not probed yet",
  };
  private lastLevel: HostDiskStatus["level"] | undefined;

  /**
   * Record the ephemeral cargo root's size (Issue #5105). It lives outside the
   * work volume, so the launch-baseline estimate cannot see its growth; the
   * estimate's detail names it instead. `null` means not measured.
   */
  recordEphemeralCargoRootBytes(bytes: number | null): void {
    this.ephemeralCargoRootMeasurement = bytes === null
      ? null
      : { bytes, at: this.now() };
    if (bytes !== null && bytes > this.ephemeralCargoRootPeakBytes) {
      this.ephemeralCargoRootPeakBytes = bytes;
    }
    this.ephemeralCargoRootError = null;
  }

  /** Diagnostic walks must never delay the floor verdict or overlap (#5105). */
  private refreshEphemeralCargoRoot(t: number): void {
    const measure = this.measureEphemeralCargoRoot;
    if (
      measure === undefined ||
      (this.ephemeralCargoRootApplies !== undefined &&
        !this.ephemeralCargoRootApplies()) ||
      this.ephemeralCargoRootRefresh !== undefined ||
      (this.ephemeralCargoRootSampleAt !== undefined &&
        t - this.ephemeralCargoRootSampleAt < this.sampleIntervalMs)
    ) return;
    this.ephemeralCargoRootSampleAt = t;
    this.ephemeralCargoRootRefresh = Promise.resolve().then(async () => {
      try {
        this.recordEphemeralCargoRootBytes(await measure());
      } catch (error) {
        this.ephemeralCargoRootMeasurement = null;
        this.ephemeralCargoRootError = error instanceof Error
          ? error.message
          : String(error);
        this.log(
          `Host disk: the ephemeral cargo root could not be measured: ${this.ephemeralCargoRootError} (Issue #5105)`,
        );
      } finally {
        // A slow or failed walk gets the same quiet interval after settling.
        this.ephemeralCargoRootSampleAt = this.now();
        this.ephemeralCargoRootRefresh = undefined;
      }
    });
  }

  /**
   * The launch-baseline detail's ephemeral-root suffix (Issue #5105). While a
   * refresh is in progress the last completed figure is named with its age,
   * so a figure recorded at cycle start cannot read as a current zero (Issue
   * #5797).
   */
  private ephemeralCargoRootDetail(): string {
    if (this.ephemeralCargoRootRefresh !== undefined) {
      const measurement = this.ephemeralCargoRootMeasurement;
      const last = measurement === null
        ? "no completed measurement"
        : `last measured ${formatGb(measurement.bytes)} ${
          formatDuration(
            Math.max(0, Math.round((this.now() - measurement.at) / 1000)),
          )
        } ago; growth since then is not measured yet`;
      return ` — ephemeral cargo root refresh in progress (${last}) on the container's own layer; its growth since the launcher's reading is not in this estimate (Issue #5105)`;
    }
    if (this.ephemeralCargoRootError !== null) {
      return ` — ephemeral cargo root unknown on the container's own layer: ${this.ephemeralCargoRootError}; its growth since the launcher's reading is not in this estimate (Issue #5105)`;
    }
    const measurement = this.ephemeralCargoRootMeasurement;
    if (measurement === null || measurement.bytes <= 0) return "";
    return ` — ephemeral cargo root ${
      formatGb(measurement.bytes)
    } on the container's own layer; its growth since the launcher's reading is not in this estimate (Issue #5105)`;
  }

  constructor(options: HostDiskMonitorOptions) {
    this.workDir = options.workDir;
    this.env = options.env ?? ((name) => Deno.env.get(name));
    this.probe = options.probe ?? probeDiskReading;
    this.now = options.now ?? Date.now;
    this.sampleIntervalMs = options.sampleIntervalMs ?? 60_000;
    this.log = options.log ?? (() => {});
    this.floors = resolveDiskFloors(this.env, options.floors ?? {});
    this.baseline = readHostDiskBaseline(this.env);
    this.refreshFile = options.refreshFile;
    this.readRefresh = options.readRefresh ?? readHostDiskRefreshFile;
    this.refreshMaxAgeMs = options.refreshMaxAgeMs ??
      DEFAULT_REFRESH_MAX_AGE_MS;
    this.measureEphemeralCargoRoot = options.measureEphemeralCargoRoot;
    this.ephemeralCargoRootApplies = options.ephemeralCargoRootApplies;
    this.onLow = options.onLow;
    // The environment baseline was measured by the launch plan BEFORE the
    // image build and the volume heal, and the launcher writes its reading
    // file again after them, seconds before this process starts (Issue
    // #2115: a volume reset returned 78 GB, the baseline still said 29, and
    // the worker claimed nothing for fifteen minutes). So any reading within
    // the refresh window is newer than the baseline in the sense that
    // matters and is adopted on the first check; the baseline is only what
    // stands until a file arrives.
    this.adoptedMeasuredAtMs = this.now() - this.refreshMaxAgeMs;
  }

  /**
   * Adopt the launcher's latest reading when it is newer than the figure the
   * estimate rests on and not stale (Issue #1550). The growth term is
   * re-based at the same moment: a host reading already counts everything
   * the volume held when it was taken, so only growth since then is
   * subtracted — the #384 rule, restarted from a truer origin.
   */
  private async adoptLauncherReading(
    reading: DiskReading | null,
    t: number,
  ): Promise<void> {
    if (this.refreshFile === undefined || this.baseline === null) return;
    let refresh: HostDiskRefresh | null = null;
    try {
      refresh = await this.readRefresh(this.refreshFile);
    } catch {
      refresh = null;
    }
    if (refresh === null) return;
    // Taken from any reading the launcher wrote, before the recency rules
    // below: the flag is a property of this launch, not of one sample.
    this.trimRefused = refresh.workVolumeTrimRefused === true;
    this.recreateDeclined = refresh.workVolumeRecreateDeclined === true;
    this.recreateUnrecovered = refresh.workVolumeRecreateUnrecovered === true;
    this.largestDirs = refresh.largestHostDirectories;
    this.store = refresh.containerStore;
    const measuredMs = refresh.measuredAt * 1000;
    if (measuredMs <= this.adoptedMeasuredAtMs) return;
    if (t - measuredMs > this.refreshMaxAgeMs) return;
    this.baseline = {
      availableBytes: refresh.availableBytes,
      totalBytes: refresh.totalBytes,
    };
    this.adoptedMeasuredAtMs = measuredMs;
    this.refreshAgeMs = t - measuredMs;
    this.volumeUsedAtLaunch = reading?.usedBytes ?? null;
    this.volumeUsedPeak = reading?.usedBytes ?? null;
    this.baselined = reading !== null;
    this.log(
      `Host disk: adopted the launcher's reading — ${
        formatGb(refresh.availableBytes)
      } free of ${formatGb(refresh.totalBytes)}, measured ${
        Math.round(this.refreshAgeMs / 1000)
      }s ago (Issue #1550)`,
    );
  }

  /**
   * The worker's own host footprint growth so far: the work volume's growth
   * plus the ephemeral cargo root's highest measured size (Issue #5105). It
   * only rises, so the growth between two readings is never understated.
   *
   * Undefined, which credits the babysitter with nothing, unless the figure is
   * known: the last status must have come from the launch baseline, where the
   * work volume is a separate image whose growth the host loses (on a native
   * `df` the worker's own share cannot be told apart), and, where the
   * ephemeral cargo root applies, its latest measurement must have completed
   * and succeeded. A missing, failed or in-progress measurement leaves the
   * peak stale, and a stale peak would read build growth as zero.
   */
  get workerFootprintGrowthBytes(): number | undefined {
    if (this.lastStatus.source !== "launch-baseline") return undefined;
    if (this.volumeUsedPeak === null) return undefined;
    if (
      (this.ephemeralCargoRootApplies?.() ?? true) &&
      (this.ephemeralCargoRootRefresh !== undefined ||
        this.ephemeralCargoRootError !== null ||
        this.ephemeralCargoRootMeasurement === null)
    ) return undefined;
    return this.workVolumeGrowthTotal + this.ephemeralCargoRootPeakBytes;
  }

  /**
   * Resolves once any background refresh of the ephemeral cargo root has
   * settled; never rejects (Issue #5105). The floor verdict never waits on it,
   * but a caller about to credit a babysitter for a dip needs the worker's
   * growth to include that refresh's figure.
   */
  async ephemeralCargoRootSettled(): Promise<void> {
    await this.ephemeralCargoRootRefresh;
  }

  /**
   * Whether a walk of the ephemeral cargo root is in flight right now
   * (Issue #5105). While one is, {@link workerFootprintGrowthBytes} is
   * unknown; a caller that needs the figure loops on this and
   * {@link ephemeralCargoRootSettled} and reads it with no await between the
   * last check and the read, since another probe may start a walk the moment
   * one settles.
   */
  get ephemeralCargoRootInFlight(): boolean {
    return this.ephemeralCargoRootRefresh !== undefined;
  }

  /**
   * Measures the ephemeral cargo root afresh whatever the level and the quiet
   * interval, and resolves once that measurement has settled; never rejects
   * (Issue #5105). A reservation first seen while the host is still `ok`
   * would otherwise take its growth baseline from an old figure, or from
   * none, and the later dip would read the worker's build growth as the
   * babysitter's, or as unknown. A failed measurement leaves the growth
   * unknown, which credits nothing. No-op where the root does not apply.
   */
  async refreshEphemeralCargoRootNow(): Promise<void> {
    // Wait out a walk already in flight: it began before this call.
    await this.ephemeralCargoRootRefresh;
    this.ephemeralCargoRootSampleAt = undefined;
    this.refreshEphemeralCargoRoot(this.now());
    await this.ephemeralCargoRootRefresh;
  }

  /**
   * When the launcher reading this monitor last adopted was measured, in
   * epoch ms (Issue #5105). Before any reading is adopted it is the age bound
   * before now, so no real reading compares as older.
   */
  get launcherReadingMeasuredAtMs(): number {
    return this.adoptedMeasuredAtMs;
  }

  /** The most recent status without probing. */
  get status(): HostDiskStatus {
    return this.lastStatus;
  }

  /**
   * Bytes the host must get back to clear the low floor, from the last
   * status. Zero when the reading is `ok` or unknown — the reclaim
   * (Issue #242) sizes itself from this.
   */
  get shortfallBytes(): number {
    const status = this.lastStatus;
    if (
      status.level !== "low" || status.availableBytes === undefined ||
      status.totalBytes === undefined
    ) {
      return 0;
    }
    return Math.max(
      0,
      lowFloorBytes(status.totalBytes, this.floors) - status.availableBytes,
    );
  }

  /**
   * How much of the host's loss is space the guest has already freed but the
   * volume image still holds (Issue #384).
   *
   * Only meaningful in container mode: on a native host `df` measures the
   * host itself, so freed space is genuinely free and there is no ratchet to
   * claim.
   */
  /**
   * Did the launcher report that the runtime refused to trim the work volume
   * this launch (Issue #2080)? When it did, nothing the guest frees reaches
   * the host.
   */
  get workVolumeTrimRefused(): boolean {
    return this.trimRefused;
  }

  /**
   * Did the launcher decline to recreate the work volume this launch, because
   * recreating it would not return the missing space to the host? Absent
   * reads as `false` (Issue #4498).
   */
  get workVolumeRecreateDeclined(): boolean {
    return this.recreateDeclined;
  }

  /**
   * Did the launcher recreate the work volume this launch and find the host
   * still below its floor? The next launch will not recreate it again until
   * the free-space reading moves. Absent reads as `false` (Issue #4498).
   */
  get workVolumeRecreateUnrecovered(): boolean {
    return this.recreateUnrecovered;
  }

  /**
   * The largest host directories the launcher reported, for the stop reason
   * (Issue #4498). Undefined when the launcher wrote none.
   */
  get largestHostDirectories(): string | undefined {
    return this.largestDirs;
  }

  /** The launcher's latest container-store reading, if any (Issue #6114). */
  get containerStore(): LauncherContainerStore | undefined {
    return this.store;
  }

  /**
   * The floor in bytes for a filesystem of `totalBytes`, under this
   * monitor's resolved floors — what the heavy-build gate compares against
   * (Issue #3178), so it and the claim gate share one floor.
   */
  floorBytesFor(totalBytes: number): number {
    return lowFloorBytes(totalBytes, this.floors);
  }

  get workVolumeRatchet(): WorkVolumeRatchet {
    if (this.baseline === null) return classifyWorkVolumeRatchet(null, null);
    return classifyWorkVolumeRatchet(this.volumeUsedNow, this.volumeUsedPeak);
  }

  /**
   * Probe if the cadence allows, then return the current status.
   *
   * `force` skips the cadence — the re-read after a reclaim (Issue #242)
   * must see the freed space, not the reading that triggered it.
   */
  async check(options: { force?: boolean } = {}): Promise<HostDiskStatus> {
    const t = this.now();
    if (
      options.force !== true &&
      this.lastSampleAt !== undefined &&
      t - this.lastSampleAt < this.sampleIntervalMs
    ) {
      return this.lastStatus;
    }
    this.lastSampleAt = t;

    let reading: DiskReading | null = null;
    try {
      reading = await this.probe(this.workDir);
    } catch {
      reading = null;
    }

    let status: HostDiskStatus;
    // Issue #852: a launch baseline is an estimate that can only ever fall —
    // `estimateHostFree` subtracts volume growth from a figure captured once,
    // so space freed on the host mid-run is structurally invisible and the
    // fleet stays gated until the next launch. When the probe reports the
    // same total size as the baseline, the work dir is on the very filesystem
    // the launcher measured: `df` there *is* the host, and a live reading is
    // strictly better information than an estimate derived from it.
    const probeIsHostFilesystem = this.baseline !== null &&
      reading !== null &&
      reading.totalBytes === this.baseline.totalBytes;
    if (this.baseline !== null && !probeIsHostFilesystem) {
      // Issue #5105: count growth against the peak before a re-base resets it.
      if (
        reading?.usedBytes !== undefined && this.volumeUsedPeak !== null &&
        reading.usedBytes > this.volumeUsedPeak
      ) {
        this.workVolumeGrowthTotal += reading.usedBytes - this.volumeUsedPeak;
      }
      await this.adoptLauncherReading(reading, t);
      if (!this.baselined) {
        this.volumeUsedAtLaunch = reading?.usedBytes ?? null;
        this.baselined = true;
      }
      // Issue #384: the host lost every byte the volume ever grew to, and a
      // guest-side delete does not hand those blocks back — the estimate
      // tracks the high-water mark, and the gap below it is named as what
      // it is: dead space inside the volume image.
      this.volumeUsedNow = reading?.usedBytes ?? this.volumeUsedNow;
      if (reading?.usedBytes !== undefined) {
        this.volumeUsedPeak = this.volumeUsedPeak === null
          ? reading.usedBytes
          : Math.max(this.volumeUsedPeak, reading.usedBytes);
      }
      const available = estimateHostFree(
        this.baseline,
        this.volumeUsedAtLaunch,
        this.volumeUsedPeak,
      );
      const cls = classifyHostDisk(
        available,
        this.baseline.totalBytes,
        this.floors,
      );
      // Separate cadence: forced build probes still return immediately and
      // share at most one background walk per sample interval (Issue #5105).
      if (cls.level !== "ok") this.refreshEphemeralCargoRoot(t);
      const ratchet = describeWorkVolumeRatchet(this.workVolumeRatchet);
      const origin = this.refreshAgeMs === undefined
        ? "estimated from launch baseline"
        : `estimated from the launcher's reading ${
          Math.round((t - this.adoptedMeasuredAtMs) / 60_000)
        } min ago`;
      status = {
        level: cls.level,
        availableBytes: available,
        totalBytes: this.baseline.totalBytes,
        source: "launch-baseline",
        detail: `host (${origin}) ${cls.detail}${
          ratchet === "" ? "" : ` — ${ratchet}`
        }${this.ephemeralCargoRootDetail()}`,
      };
    } else if (reading !== null) {
      const cls = classifyHostDisk(
        reading.availableBytes,
        reading.totalBytes,
        this.floors,
      );
      status = {
        level: cls.level,
        availableBytes: reading.availableBytes,
        totalBytes: reading.totalBytes,
        source: "native-df",
        detail: probeIsHostFilesystem
          ? `host filesystem (measured, same volume as the launch baseline) ${cls.detail}`
          : `work dir filesystem ${cls.detail}`,
      };
    } else {
      status = {
        level: "unknown",
        source: "none",
        detail: "no launch baseline and df unreadable — not gating",
      };
    }

    if (status.level !== this.lastLevel) {
      this.log(`Host disk: ${status.level} — ${status.detail} (Issue #226)`);
      this.lastLevel = status.level;
    }
    this.lastStatus = status;
    if (status.level === "low") {
      try {
        this.onLow?.();
      } catch (error) {
        this.log(
          `Host disk: the space breakdown could not start: ${
            error instanceof Error ? error.message : String(error)
          } (Issue #6114)`,
        );
      }
    }
    return status;
  }
}
