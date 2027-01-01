/**
 * Reclaim the host-side container store (Issue #227).
 *
 * ## What went wrong
 *
 * Host GRQ-23 crashed out of disk on 2026-08-21. Of its 74 GB container
 * store, ~20 GB was reclaimable and nothing in the launcher reclaimed it:
 *
 * - the `buildkit` builder container the launcher *stops* after a build
 *   (#4331) keeps its 13 GB rootfs on disk for ever;
 * - the snapshot layers of untagged intermediate images survive the tag
 *   prune (#4162) — 5.8 GB of "dangling" layers;
 * - `vibe-test-work-*` / `vibe-test-approval-*` volumes from killed test
 *   runs (their `finally` never ran) sit there indefinitely.
 *
 * ## The rules
 *
 * 1. **Throwaway volumes** are recognised by name only — the `vibe-test-`
 *    prefix the container tests use — and every other volume, including
 *    the production `vibe-work` / `vibe-approval-state`, is never an
 *    argument to a removal. A generic `volume prune` would delete the
 *    production volumes: this runs *before* the worker container exists,
 *    when nothing references them.
 * 2. **Dangling images** are whatever the runtime's own `image prune`
 *    calls dangling — never `--all`, which would drop the pinned base
 *    images every rebuild pulls.
 * 3. **The builder** is deleted only when the store's filesystem is short
 *    of room, because its cache is what keeps a definition-change rebuild
 *    cheap; a host with plenty of disk keeps it. A runtime without a
 *    builder container skips the step.
 *
 *    "Short of room" is **the floor the worker stops claiming at** — the
 *    same `lowFloorBytes` from `host_disk.ts`, honouring the same
 *    `VIBE_HOST_DISK_LOW_FLOOR_GB` / `_PERCENT` overrides (Issue #493).
 *    It used to be a hardcoded 20 % of its own, which on a 460 GB host sat
 *    46 GB above the claiming floor: between the two, the worker was
 *    perfectly happy to claim and run while every launch deleted the
 *    builder, so every image-definition change paid a full cold rebuild on
 *    a host that never considered itself short of disk.
 *
 *    The line is the floor **plus the cargo build headroom** (Issue #4540):
 *    below it the worker refuses every cargo repository for want of disk,
 *    so the host is short by the worker's own measure, and the host-cache
 *    reclaim already reclaims toward that same line. With the builder kept
 *    there, a 460 GB host sat at 59 GB free on 2026-12-19 — above the
 *    46 GB floor, short of the 71 GB the cargo builds need — with every Rust
 *    repository refused and a 35 GB build cache never touched.
 *
 *    The headroom is counted once per lane ({@link CONCURRENT_BUILD_LANES}):
 *    with one, GRQ-25 sat at 88-112 GB free on 2026-12-31, above the 71 GB
 *    line, refusing jobs while other lanes built and keeping a stopped 28 GB
 *    builder. The cost is a cold image rebuild after a definition change.
 * 4. **Leftover fleet containers**, stopped for {@link STOPPED_CONTAINER_MIN_AGE_MS},
 *    are deleted by name pattern and never by force. A launch killed hard
 *    leaves its container's 9 GB rootfs behind, and nobody watches these hosts.
 * 5. **Best-effort and loud.** Each step reports what it reclaimed or why
 *    it could not; a failed step never stops the others, and the launchers
 *    treat a non-zero exit as a warning (reclaiming disk must never block
 *    a launch).
 *
 * Every runtime and filesystem call is a seam on {@link StorePruneDeps};
 * {@link createStorePruneDeps} supplies the production implementation.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { runWithTimeout } from "./subprocess_timeout.ts";
import {
  type DiskFloors,
  lowFloorBytes,
  resolveDiskFloors,
} from "./host_disk.ts";
import { PRUNE_RUNTIME_TIMEOUT_MS } from "./container_image_prune.ts";
import {
  cargoBudgetNeededBytes,
  EPHEMERAL_CARGO_HEADROOM_BYTES,
} from "./heavy_build_gate.ts";

/** Volume-name prefix the container tests use for their per-run volumes. */
export const THROWAWAY_VOLUME_PREFIX = "vibe-test-";

/** Volume names the runtimes accept — and no argument parser can misread. */
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Percent-component override for the builder floor, when an operator
 * deliberately wants it above the worker's claiming floor (Issue #493).
 *
 * There is no separate default: unset, the builder goes at exactly the
 * floor the worker stops claiming at. `run.sh` keeps the same invariant
 * for the work-volume heal, and for the same reason — deciding at a
 * different floor than the worker claims at means acting on hosts that are
 * fine, or never acting on the ones that are not.
 */
export const BUILDER_FLOOR_PERCENT_ENV = "VIBE_BUILDER_FLOOR_PERCENT";

/** Builds that can need headroom at once: two issue lanes and maintenance. */
export const CONCURRENT_BUILD_LANES = 3;

/** How old a stopped container must be, so one being created is never taken. */
export const STOPPED_CONTAINER_MIN_AGE_MS = 3 * 60 * 60_000;

/** The names the fleet's own launchers give their one-shot containers. */
const FLEET_CONTAINER_RE =
  /^(?:vibe-coder-\d+|vibe-egress-owned-\d+-[a-f0-9]{24}-proxy|review-fleet-prs-[A-Za-z0-9._-]+|vibe-babysitter-[a-z0-9-]+)$/;

/**
 * Names of the fleet's stopped containers that are past the minimum age.
 * Anything unrecognised, running, or without a readable date is left alone.
 *
 * @throws When the listing is not a JSON array
 */
export function selectStoppedFleetContainers(
  listing: string,
  nowMs: number,
): string[] {
  const entries = JSON.parse(listing.trim() || "[]");
  if (!Array.isArray(entries)) throw new Error("listing is not a JSON array");
  return entries.flatMap((entry) => {
    const name = entry?.configuration?.id ?? entry?.id;
    const state = entry?.status?.state ?? entry?.status;
    if (
      typeof name !== "string" || !FLEET_CONTAINER_RE.test(name) ||
      state !== "stopped"
    ) return [];
    const created = Date.parse(entry?.configuration?.creationDate ?? "");
    const started = Date.parse(entry?.status?.startedDate ?? "");
    const latest = Math.max(
      Number.isNaN(created) ? -Infinity : created,
      Number.isNaN(started) ? -Infinity : started,
    );
    return Number.isFinite(latest) &&
        nowMs - latest >= STOPPED_CONTAINER_MIN_AGE_MS
      ? [name]
      : [];
  });
}

/** One runtime invocation's outcome. */
export interface RuntimeInvocation {
  code: number;
  stdout: string;
  stderr: string;
}

/** Free-space reading for the filesystem holding the store. */
export interface FreeSpace {
  /** Free bytes available to this user. */
  availableBytes: number;
  /** Filesystem size in bytes. */
  totalBytes: number;
}

/** The operations a store prune performs — every one a seam for the tests. */
export interface StorePruneDeps {
  /** Run the runtime with the given arguments, bounded and captured. */
  runRuntime: (args: readonly string[]) => Promise<RuntimeInvocation>;
  /** Measure free space on the filesystem holding `path`, or null. */
  freeSpace: (path: string) => Promise<FreeSpace | null>;
  /** Operator-facing log sink (stderr in production). */
  log: (message: string) => void;
}

/** The runtime dialect pieces the prune needs. */
export interface StorePruneDialect {
  imagePruneArgs: readonly string[];
  volumeListArgs: readonly string[];
  volumeRemoveArgs: readonly string[];
  builderDeleteArgs: readonly string[];
  /**
   * How to stop the builder first (Issue #2262). Apple `container` refuses
   * `builder delete` on a running builder ("not stopped, use --force"), and
   * the builder is running after every launch that built the image — the
   * only time it is big. Empty for a runtime whose delete needs no stop.
   */
  builderStopArgs?: readonly string[];
  /** See `RuntimeDialect`; absent skips the leftover-container step. */
  stoppedContainers?: {
    listAllArgs: readonly string[];
    removeArgs: readonly string[];
  };
}

/** One prune request. */
export interface StorePruneOptions {
  dialect: StorePruneDialect;
  /** Path on the filesystem holding the store, for the free-space gate. */
  storePath?: string;
  /**
   * Floors below which the builder is deleted. Defaults to the worker's
   * own claiming floors (Issue #493).
   */
  floors?: DiskFloors;
  /** The clock, for the stopped-container age. */
  nowMs?: number;
}

/** What one step achieved. */
export interface StepOutcome {
  step: "containers" | "volumes" | "images" | "builder";
  ok: boolean;
  /** Named things removed (volume names; "builder"). */
  removed: string[];
  /** Why the step is not ok, or what it decided. */
  detail: string;
}

/** What the whole prune achieved. */
export interface StorePruneOutcome {
  steps: StepOutcome[];
  /** True when every step succeeded (a skipped step counts as ok). */
  ok: boolean;
}

/** Keep a runtime's diagnostic output to one short, single-line reason. */
function firstLine(text: string, limit = 200): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) =>
    part !== ""
  );
  if (!line) return "";
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

/** Keys the supported runtimes spell a volume name with. */
const NAME_KEYS = ["Name", "name", "id", "Id", "ID"];

function nameFrom(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const object = value as Record<string, unknown>;
  // Apple container nests the name at `configuration.name`.
  const configuration = object["configuration"];
  if (typeof configuration === "object" && configuration !== null) {
    const nested = (configuration as Record<string, unknown>)["name"];
    if (typeof nested === "string" && nested.trim() !== "") {
      return nested.trim();
    }
  }
  for (const key of NAME_KEYS) {
    const found = object[key];
    if (typeof found === "string" && found.trim() !== "") return found.trim();
  }
  return undefined;
}

/**
 * Parse a runtime's volume listing into names.
 *
 * Accepts a JSON array (Apple container, Podman), one JSON object per line
 * (Docker `--format json`), or one plain name per line (Docker
 * `--format {{.Name}}`).
 */
export function parseVolumeListing(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  try {
    const parsed = JSON.parse(trimmed);
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.map(nameFrom).filter((n): n is string => n !== undefined);
  } catch {
    // Not one JSON document — per-line shapes below.
  }
  const names: string[] = [];
  for (const line of trimmed.split("\n")) {
    const value = line.trim();
    if (value === "") continue;
    if (value.startsWith("{")) {
      try {
        const name = nameFrom(JSON.parse(value));
        if (name) names.push(name);
      } catch {
        // A truncated line names nothing; skip it.
      }
      continue;
    }
    names.push(value.split(/\s+/)[0]!);
  }
  return names;
}

/**
 * Pick the throwaway volumes out of a listing.
 *
 * Only names carrying the test prefix, and only names the runtime would
 * accept back as an argument. Everything else — the production volumes
 * above all — is left alone.
 */
export function selectThrowawayVolumes(names: readonly string[]): string[] {
  return names.filter((name) =>
    name.startsWith(THROWAWAY_VOLUME_PREFIX) && VOLUME_NAME_RE.test(name)
  );
}

/**
 * Parse POSIX `df -kP` output into a free-space reading.
 *
 * @param text - `df -kP <path>` output (header line plus one data line)
 */
export function parseDfOutput(text: string): FreeSpace | null {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter((l) =>
    l !== ""
  );
  if (lines.length < 2) return null;
  // The data line may wrap when the device name is long; take the last line
  // and read the numeric columns from it.
  const fields = lines[lines.length - 1]!.split(/\s+/);
  const numbers = fields.map((f) => Number(f)).filter((n) =>
    Number.isFinite(n)
  );
  // 1024-blocks, used, available — in that order.
  if (numbers.length < 3) return null;
  const total = numbers[0]! * 1024;
  const available = numbers[2]! * 1024;
  if (total <= 0 || available < 0) return null;
  return { availableBytes: available, totalBytes: total };
}

function gb(bytes: number): string {
  return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
}

/**
 * Decide whether the builder should go, given the free-space reading.
 *
 * The line is what the worker needs to claim every repository: its own
 * claiming floor — the larger of the GB and percent components — plus the
 * cargo build headroom of every lane that can build at once (Issue #4540). The
 * reason names the reading and each term of the line it was measured against
 * (Issue #493), in the same units the worker reports.
 *
 * @param free - Free-space reading for the store's filesystem
 * @param floors - Floors to judge it against
 * @param headroomBytes - Cargo build headroom above the floor
 * @returns `null` to keep the builder, or the reason to delete it
 */
export function builderDeleteReason(
  free: FreeSpace | null,
  floors: DiskFloors,
  headroomBytes: number = EPHEMERAL_CARGO_HEADROOM_BYTES *
    CONCURRENT_BUILD_LANES,
): string | null {
  if (free === null) return null;
  const floor = lowFloorBytes(free.totalBytes, floors);
  const needed = cargoBudgetNeededBytes(floor, headroomBytes);
  if (free.availableBytes >= needed) return null;
  const percent = (free.availableBytes / free.totalBytes) * 100;
  return `${gb(free.availableBytes)} free (${percent.toFixed(1)}%) is below ` +
    `the ${gb(needed)} the worker needs for every lane to build: the ` +
    `${gb(floor)} floor it stops claiming at (the larger of ` +
    `${floors.lowFloorGb} GB and ${floors.lowFloorPercent}%) plus the ` +
    `${gb(headroomBytes)} cargo build headroom of ${CONCURRENT_BUILD_LANES} ` +
    `lanes (Issue #4540)`;
}

/**
 * How much the filesystem gained since `before`, as an operator-facing
 * phrase (Issue #493).
 *
 * Best-effort: a reading that cannot be taken says so rather than
 * reporting a number nobody measured.
 */
async function reclaimedSince(
  deps: StorePruneDeps,
  storePath: string | undefined,
  before: FreeSpace | null,
): Promise<string> {
  if (!storePath || before === null) return "reclaimed space unknown";
  const after = await deps.freeSpace(storePath);
  if (after === null) return "reclaimed space unknown";
  const delta = after.availableBytes - before.availableBytes;
  if (delta <= 0) return "reclaimed nothing";
  return `reclaimed ${gb(delta)}`;
}

async function removeStoppedContainers(
  deps: StorePruneDeps,
  dialect: NonNullable<StorePruneDialect["stoppedContainers"]>,
  nowMs: number,
): Promise<StepOutcome> {
  const tag = "[container-store-prune]";
  const reason = (r: RuntimeInvocation) =>
    firstLine(r.stderr) || firstLine(r.stdout) || "no output";
  const listing = await deps.runRuntime(dialect.listAllArgs);
  let names: string[];
  try {
    if (listing.code !== 0) {
      throw new Error(`exited ${listing.code}: ${reason(listing)}`);
    }
    names = selectStoppedFleetContainers(listing.stdout, nowMs);
  } catch (error) {
    const detail = `${dialect.listAllArgs.join(" ")}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    deps.log(`${tag} could not list stopped containers — ${detail}`);
    return { step: "containers", ok: false, removed: [], detail };
  }
  const removed: string[] = [];
  const failed: string[] = [];
  for (const name of names) {
    const result = await deps.runRuntime([...dialect.removeArgs, name]);
    // The egress reaper may have taken it first: already the wanted state.
    if (result.code === 0 || /not ?found|does not exist/i.test(result.stderr)) {
      removed.push(name);
      deps.log(`${tag} removed stopped container ${name}`);
    } else {
      failed.push(name);
      deps.log(
        `${tag} could not remove stopped container ${name}: ${reason(result)}`,
      );
    }
  }
  return {
    step: "containers",
    ok: failed.length === 0,
    removed,
    detail: failed.length > 0
      ? `could not remove ${failed.join(", ")}`
      : `removed ${removed.length} stopped fleet container(s)`,
  };
}

/**
 * Reclaim the store: leftover fleet containers, throwaway volumes, dangling images, and — when the
 * host is short of room — the stopped builder.
 */
export async function pruneContainerStore(
  deps: StorePruneDeps,
  options: StorePruneOptions,
): Promise<StorePruneOutcome> {
  const steps: StepOutcome[] = [];
  const tag = "[container-store-prune]";

  // 1. Throwaway volumes.
  {
    const listing = await deps.runRuntime(options.dialect.volumeListArgs);
    if (listing.code !== 0) {
      const detail = `${
        options.dialect.volumeListArgs.join(" ")
      } exited ${listing.code}: ${
        firstLine(listing.stderr) || firstLine(listing.stdout) || "no output"
      }`;
      deps.log(`${tag} could not list volumes — ${detail}`);
      steps.push({ step: "volumes", ok: false, removed: [], detail });
    } else {
      const candidates = selectThrowawayVolumes(
        parseVolumeListing(listing.stdout),
      );
      const removed: string[] = [];
      const failed: string[] = [];
      for (const name of candidates) {
        const result = await deps.runRuntime([
          ...options.dialect.volumeRemoveArgs,
          name,
        ]);
        if (result.code === 0) {
          removed.push(name);
          deps.log(`${tag} removed throwaway volume ${name}`);
        } else {
          failed.push(name);
          deps.log(
            `${tag} could not remove volume ${name} (exit ${result.code}): ${
              firstLine(result.stderr) || firstLine(result.stdout) ||
              "no output"
            }`,
          );
        }
      }
      steps.push({
        step: "volumes",
        ok: failed.length === 0,
        removed,
        detail: failed.length > 0
          ? `could not remove ${failed.join(", ")}`
          : candidates.length === 0
          ? "no throwaway volumes"
          : `removed ${removed.length} throwaway volume(s)`,
      });
    }
  }

  // Leftover fleet containers, before the builder's free-space reading.
  const leftovers = options.dialect.stoppedContainers;
  if (leftovers !== undefined) {
    steps.push(
      await removeStoppedContainers(
        deps,
        leftovers,
        options.nowMs ?? Date.now(),
      ),
    );
  }

  // 2. Dangling images.
  {
    const result = await deps.runRuntime(options.dialect.imagePruneArgs);
    if (result.code !== 0) {
      const detail = `${
        options.dialect.imagePruneArgs.join(" ")
      } exited ${result.code}: ${
        firstLine(result.stderr) || firstLine(result.stdout) || "no output"
      }`;
      deps.log(`${tag} could not prune dangling images — ${detail}`);
      steps.push({ step: "images", ok: false, removed: [], detail });
    } else {
      const detail = firstLine(result.stdout) || "dangling images pruned";
      deps.log(`${tag} ${detail}`);
      steps.push({ step: "images", ok: true, removed: [], detail });
    }
  }

  // 3. The builder, when the host is short of room.
  if (options.dialect.builderDeleteArgs.length === 0) {
    steps.push({
      step: "builder",
      ok: true,
      removed: [],
      detail: "runtime keeps no builder container",
    });
  } else {
    const free = options.storePath
      ? await deps.freeSpace(options.storePath)
      : null;
    const floors = options.floors ??
      resolveDiskFloors((name) => Deno.env.get(name));
    const reason = builderDeleteReason(free, floors);
    if (reason === null) {
      const detail = free === null
        ? "free space unknown — builder kept"
        : `${gb(free.availableBytes)} free (${
          ((free.availableBytes / free.totalBytes) * 100).toFixed(1)
        }%) — builder kept`;
      deps.log(`${tag} ${detail}`);
      steps.push({ step: "builder", ok: true, removed: [], detail });
    } else {
      // Issue #2262: stop first. A builder that is not running, or not
      // there, is the state the delete wants; any other refusal is logged
      // and the delete is still attempted, so the runtime's own answer is
      // what the log carries.
      const stopArgs = options.dialect.builderStopArgs ?? [];
      if (stopArgs.length > 0) {
        const stopped = await deps.runRuntime(stopArgs);
        if (stopped.code !== 0) {
          const why = firstLine(stopped.stderr) || firstLine(stopped.stdout) ||
            "no output";
          if (
            !/not running|not found|no such|does not exist|already stopped|is stopped/i
              .test(why)
          ) {
            deps.log(
              `${tag} builder stop before delete exited ${stopped.code}: ${why}`,
            );
          }
        }
      }
      const result = await deps.runRuntime(options.dialect.builderDeleteArgs);
      if (result.code === 0) {
        // Issue #493: say what it reclaimed, not only the reading that
        // triggered it. A delete that recovered nothing looked exactly
        // like one that recovered 13 GB.
        const reclaimed = await reclaimedSince(deps, options.storePath, free);
        const detail = `deleted: ${reclaimed}, ${reason}`;
        deps.log(`${tag} deleted the builder: ${reclaimed} — ${reason}`);
        steps.push({
          step: "builder",
          ok: true,
          removed: ["builder"],
          detail,
        });
      } else {
        const out = firstLine(result.stderr) || firstLine(result.stdout) ||
          "no output";
        // A builder that does not exist is the state we wanted.
        if (/not found|no such|does not exist/i.test(out)) {
          deps.log(`${tag} no builder to delete (${reason})`);
          steps.push({
            step: "builder",
            ok: true,
            removed: [],
            detail: "no builder present",
          });
        } else {
          const detail = `${
            options.dialect.builderDeleteArgs.join(" ")
          } exited ${result.code}: ${out}`;
          deps.log(`${tag} could not delete the builder — ${detail}`);
          steps.push({ step: "builder", ok: false, removed: [], detail });
        }
      }
    }
  }

  return { steps, ok: steps.every((s) => s.ok) };
}

/**
 * The production seam: real subprocesses, bounded, output captured.
 */
export function createStorePruneDeps(
  runtime: string,
  timeoutMs: number = PRUNE_RUNTIME_TIMEOUT_MS,
): StorePruneDeps {
  const run = async (
    command: string,
    args: readonly string[],
  ): Promise<RuntimeInvocation> => {
    const result = await runWithTimeout(command, [...args], { timeoutMs });
    if (!result.ok) {
      return {
        code: -1,
        stdout: "",
        stderr: `${command} could not be run: ${result.error.message}`,
      };
    }
    if (result.value.timedOut) {
      return {
        code: -1,
        stdout: result.value.stdout,
        stderr: `${command} ${args.join(" ")} did not answer within ${
          timeoutMs / 1000
        }s`,
      };
    }
    return {
      code: result.value.code,
      stdout: result.value.stdout,
      stderr: result.value.stderr,
    };
  };
  return {
    log: (message) => console.error(message),
    runRuntime: (args) => run(runtime, args),
    freeSpace: async (path) => {
      const result = await run("df", ["-kP", path]);
      if (result.code !== 0) return null;
      return parseDfOutput(result.stdout);
    },
  };
}
