/**
 * What is using the space when a run is parked for host disk (Issue #6114).
 *
 * A host fell from 106 GB free to 36 GB in fifty minutes and nothing retained
 * said where the space went: the park record could carry a cargo figure taken
 * at the start of the cycle, and nothing named the container's own layer.
 *
 * The first low reading starts one background measurement of five parts. A
 * park never waits for it: it records whatever has finished, and names each
 * other part as unknown. The finished breakdown is also logged once. An unknown
 * part is never written as 0.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { measureEphemeralCargoRoot } from "./ephemeral_root_telemetry.ts";
import {
  type DiskReading,
  formatGb,
  type LauncherContainerStore,
  probeDiskReading,
} from "./host_disk.ts";
import { formatDuration } from "./logger.ts";
import { duBytes } from "./work_volume_prune.ts";
import { scanWorkVolumeUsage } from "./work_volume_usage.ts";

/** How long any one part may take before it is recorded as unknown. */
export const BREAKDOWN_TIMEOUT_MS = 60_000;

/** How long a finished breakdown stands before a low reading takes another. */
export const BREAKDOWN_REFRESH_MS = 10 * 60_000;

/** The parts, in the order they are written. */
export const BREAKDOWN_PARTS = [
  "container layer",
  "cargo root",
  "target caches",
  "work volume",
  "image store",
] as const;

export type BreakdownPart = typeof BREAKDOWN_PARTS[number];

/** A measured size, with an optional note, or why there is none. */
export type PartReading =
  | { bytes: number; note?: string }
  | { unknown: string };

/** One measurement per part; a throw is recorded as unknown. */
export type BreakdownProbes = Record<
  BreakdownPart,
  () => Promise<PartReading>
>;

export interface HostDiskBreakdownOptions {
  probes: BreakdownProbes;
  now?: () => number;
  timeoutMs?: number;
  refreshMs?: number;
  log?: (message: string) => void;
}

function usable(reading: PartReading): PartReading {
  if ("unknown" in reading) return reading;
  return Number.isFinite(reading.bytes) && reading.bytes >= 0
    ? reading
    : { unknown: "the measurement was not a size" };
}

/** Takes, keeps and renders the breakdown for one host-disk low stretch. */
export class HostDiskBreakdown {
  private readonly probes: BreakdownProbes;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly refreshMs: number;
  private readonly log: (message: string) => void;
  private readings: Partial<Record<BreakdownPart, PartReading>> = {};
  private startedAt: number | undefined;
  private finishedAt: number | undefined;
  private running: Promise<void> | undefined;

  constructor(options: HostDiskBreakdownOptions) {
    this.probes = options.probes;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? BREAKDOWN_TIMEOUT_MS;
    this.refreshMs = options.refreshMs ?? BREAKDOWN_REFRESH_MS;
    this.log = options.log ?? (() => {});
  }

  /**
   * The host reads low: start a measurement unless one is running or a recent
   * one stands. Returns at once and never throws.
   */
  noteLow(): void {
    if (this.running !== undefined) return;
    if (
      this.finishedAt !== undefined &&
      this.now() - this.finishedAt < this.refreshMs
    ) return;
    // The old figures go now: a stale one must not read as current.
    this.readings = {};
    this.startedAt = this.now();
    this.finishedAt = undefined;
    const readings = this.readings;
    this.running = Promise.all(
      BREAKDOWN_PARTS.map(async (part) => {
        readings[part] = await this.measure(part);
      }),
    ).then(() => {
      this.finishedAt = this.now();
      this.running = undefined;
      this.log(`${this.render()} (Issue #6114)`);
    });
  }

  /** One part, bounded. A slow or failed probe is unknown, never 0. */
  private async measure(part: BreakdownPart): Promise<PartReading> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<PartReading>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            unknown: `not measured within ${
              formatDuration(Math.round(this.timeoutMs / 1000))
            }`,
          }),
        this.timeoutMs,
      );
      // The measurement must never keep the process alive either.
      Deno.unrefTimer(timer);
    });
    try {
      return usable(await Promise.race([this.probes[part](), late]));
    } catch (error) {
      return {
        unknown: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The breakdown as it stands now, without waiting; undefined when no low
   * reading has started one.
   */
  get text(): string | undefined {
    return this.startedAt === undefined ? undefined : this.render();
  }

  /** Resolves when any running measurement has finished; never rejects. */
  async settled(): Promise<void> {
    await this.running;
  }

  private render(): string {
    const parts = BREAKDOWN_PARTS.map((part) => {
      const reading = this.readings[part];
      if (reading === undefined) return `${part} unknown (still measuring)`;
      if ("unknown" in reading) {
        return `${part} unknown (${flat(reading.unknown)})`;
      }
      return `${part} ${formatGb(reading.bytes)}${
        reading.note === undefined ? "" : ` (${flat(reading.note)})`
      }`;
    });
    const age = Math.max(0, Math.round((this.now() - this.startedAt!) / 1000));
    return `host disk used by: ${parts.join(" · ")}; measured ${
      formatDuration(age)
    } ago`;
  }
}

/** One line, bounded: an error's text may hold neither newlines nor a log. */
function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

/** What the production probes read. */
export interface BreakdownSources {
  workDir: string;
  monitoredRepos: readonly string[];
  /** The size of the host's own filesystem, once known. */
  hostTotalBytes: () => number | undefined;
  /** The launcher's latest reading of the host's container store. */
  launcherStore: () => LauncherContainerStore | undefined;
  probe?: (path: string) => Promise<DiskReading | null>;
  cargoRoot?: typeof measureEphemeralCargoRoot;
  scan?: typeof scanWorkVolumeUsage;
  sizeOf?: (path: string) => Promise<number | null>;
  now?: () => number;
  /** Budget for the target-cache walk. */
  scanBudgetMs?: number;
}

/**
 * The production probes. Call once at start-up: the container layer is read
 * then too, so the breakdown can say how much it has grown since.
 */
export function createBreakdownProbes(
  sources: BreakdownSources,
): BreakdownProbes {
  const probe = sources.probe ?? probeDiskReading;
  const now = sources.now ?? Date.now;
  const rootFilesystem = async (): Promise<DiskReading | null> => {
    try {
      return await probe("/");
    } catch {
      return null;
    }
  };
  // `df` on a runtime that shares the host's filesystem (an overlay, or no
  // container) measures the whole host, not this container.
  const isHost = (reading: DiskReading): boolean =>
    reading.totalBytes === sources.hostTotalBytes();
  const atStart = rootFilesystem();
  const fromLauncher = (
    kind: "images" | "containers",
  ): PartReading => {
    const store = sources.launcherStore();
    const bytes = store?.[kind];
    if (store === undefined || bytes === undefined) {
      return { unknown: "the launcher has not reported it" };
    }
    const age = Math.max(0, Math.round(now() / 1000 - store.measuredAt));
    return {
      bytes,
      note: `on the host, by the launcher ${formatDuration(age)} ago`,
    };
  };
  return {
    "container layer": async () => {
      const reading = await rootFilesystem();
      if (reading === null || isHost(reading)) {
        return fromLauncher("containers");
      }
      const start = await atStart;
      const grown = start === null ? null : reading.usedBytes - start.usedBytes;
      return {
        bytes: reading.usedBytes,
        note: `image included${
          grown === null
            ? ""
            : `, ${grown < 0 ? "down" : "up"} ${
              formatGb(Math.abs(grown))
            } since this worker started`
        }`,
      };
    },
    "cargo root": async () => {
      const usage = await (sources.cargoRoot ?? measureEphemeralCargoRoot)();
      return usage.error === null
        ? { bytes: usage.bytes }
        : { unknown: usage.error };
    },
    "target caches": async () => {
      // The scan counts a directory it could not size as nothing, so notice it.
      let unsized = 0;
      const sizeOf = sources.sizeOf ?? duBytes;
      const usage = await (sources.scan ?? scanWorkVolumeUsage)({
        workDir: sources.workDir,
        monitoredRepos: sources.monitoredRepos,
        budgetMs: sources.scanBudgetMs ?? BREAKDOWN_TIMEOUT_MS / 2,
        // Only the target directories are wanted, not each clone's total.
        sizeOf: async (path) => {
          if (!path.endsWith("/target")) return 0;
          const bytes = await sizeOf(path);
          if (bytes === null) unsized++;
          return bytes;
        },
      });
      if (usage.errors.length > 0) return { unknown: usage.errors[0]! };
      if (usage.truncated) return { unknown: "the walk ran out of time" };
      if (unsized > 0) {
        return { unknown: `${unsized} of them could not be sized` };
      }
      return { bytes: usage.artefacts.bytes };
    },
    "work volume": async () => {
      const reading = await probe(sources.workDir);
      if (reading === null) return { unknown: "df could not read it" };
      if (isHost(reading)) {
        return { unknown: "it is not a volume of its own here" };
      }
      return { bytes: reading.usedBytes };
    },
    "image store": () => Promise.resolve(fromLauncher("images")),
  };
}
