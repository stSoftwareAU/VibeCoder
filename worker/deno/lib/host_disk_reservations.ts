/**
 * Host-disk reservation ledger (Issue #5105).
 *
 * Shared by the fleet PR babysitter (which runs on the host) and the worker
 * (in its container). The babysitter writes one JSON file per running repair
 * container into `<log dir>/host-disk-reservations/` (host-side
 * `${RUN_CORE_LOG_DIR}/host-disk-reservations`, guest-side
 * `${HOME}/logs/host-disk-reservations`), the same mounted log directory that
 * carries `host-disk.json` (see `HOST_DISK_REFRESH_FILE` in host_disk.ts).
 * Worker cargo holds use the same directory (Issue #5797). Admissions take
 * its `admission.lock` through the existing file-lock helper before reading and
 * publishing reservations. Both sides preserve the same floor, and the worker credits back what a babysitter repair has consumed
 * (while it runs, and after it ends until a later launcher reading arrives) so
 * a babysitter-driven dip is a wait, not a kill.
 */

export const HOST_DISK_RESERVATIONS_DIR = "host-disk-reservations";

/** A babysitter repair's host footprint: its worker-image container rootfs (~8 GB) plus its own egress proxy rootfs (~7.6 GB), measured in the #5105 comments. */
export const BABYSITTER_LAUNCH_FOOTPRINT_BYTES = 16 * 1024 ** 3;

export interface HostDiskReservation {
  holder: "babysitter" | "worker-cargo";
  /** Container name or invocation ID; used as the file name `${id}.json`. */
  id: string;
  bytes: number;
  /** Worker checkout protected from cache reclaim; absent on babysitter records. */
  checkoutPath?: string;
  /** Host free bytes measured at admission. */
  availableAtAdmission: number;
  /** Epoch ms. */
  admittedAt: number;
  /** Epoch ms. */
  expiresAt: number;
}

/**
 * How long a worker cargo hold counts after it was last written. A live worker
 * rewrites its holds every {@link WORKER_CARGO_RENEW_MS}; one killed mid-build
 * stops, so its hold lapses by itself. Holds used to last 24 hours: on
 * GRQ-25 two dead workers' holds (55.8 GB) refused every cargo job.
 */
export const WORKER_CARGO_LEASE_MS = 10 * 60_000;
export const WORKER_CARGO_RENEW_MS = 2 * 60_000;

/**
 * Whether the reservation still counts. A worker hold is judged by its last
 * write, not only by `expiresAt`, so 24-hour holds left by older workers lapse
 * too.
 */
function isLive(r: HostDiskReservation, nowMs: number): boolean {
  return r.expiresAt > nowMs &&
    (r.holder !== "worker-cargo" ||
      nowMs - r.admittedAt < WORKER_CARGO_LEASE_MS);
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const FILE_RE = /^[a-z0-9][a-z0-9-]{0,79}\.json$/;

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Name of the first invalid field, or null when the value is valid. */
function invalidField(r: unknown): string | null {
  if (typeof r !== "object" || r === null || Array.isArray(r)) return "body";
  const o = r as Record<string, unknown>;
  if (o.holder !== "babysitter" && o.holder !== "worker-cargo") return "holder";
  if (typeof o.id !== "string" || !ID_RE.test(o.id)) return "id";
  if (!isPositiveSafeInt(o.bytes)) return "bytes";
  if (
    o.holder === "worker-cargo" && (typeof o.checkoutPath !== "string" ||
      o.checkoutPath.length === 0 || o.checkoutPath.length > 4096 ||
      o.checkoutPath.includes("\0"))
  ) return "checkoutPath";
  if (!isNonNegativeSafeInt(o.availableAtAdmission)) {
    return "availableAtAdmission";
  }
  if (!isPositiveSafeInt(o.admittedAt)) return "admittedAt";
  if (!isPositiveSafeInt(o.expiresAt) || o.expiresAt <= o.admittedAt) {
    return "expiresAt";
  }
  return null;
}

/** Returns the validated reservation parsed from file text, or null if it is malformed. */
export function parseHostDiskReservation(
  text: string,
): HostDiskReservation | null {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (invalidField(o) !== null) return null;
  const v = o as HostDiskReservation;
  return {
    holder: v.holder,
    id: v.id,
    bytes: v.bytes,
    ...(v.holder === "worker-cargo" ? { checkoutPath: v.checkoutPath } : {}),
    availableAtAdmission: v.availableAtAdmission,
    admittedAt: v.admittedAt,
    expiresAt: v.expiresAt,
  };
}

/** Atomically writes the reservation file and returns its final path. */
export async function writeHostDiskReservation(
  dir: string,
  reservation: HostDiskReservation,
): Promise<string> {
  const bad = invalidField(reservation);
  if (bad !== null) {
    throw new Error(`Invalid host disk reservation: bad field ${bad}`);
  }
  await Deno.mkdir(dir, { recursive: true, mode: 0o755 });
  const finalPath = `${dir}/${reservation.id}.json`;
  const tmpPath = `${dir}/.${reservation.id}.${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(tmpPath, JSON.stringify(reservation) + "\n", {
    mode: 0o644,
  });
  try {
    await Deno.chmod(tmpPath, 0o644);
    await Deno.rename(tmpPath, finalPath);
  } catch (e) {
    try {
      await Deno.remove(tmpPath);
    } catch (cleanupErr) {
      if (cleanupErr instanceof Deno.errors.NotFound) throw e;
      const msg = (x: unknown) => x instanceof Error ? x.message : String(x);
      throw new Error(
        `Failed to write host disk reservation (${msg(e)}) and failed to ` +
          `remove temp file ${tmpPath} (${msg(cleanupErr)})`,
        { cause: e },
      );
    }
    throw e;
  }
  return finalPath;
}

/** Removes a reservation file (a missing file is fine) and returns nothing. */
export async function removeHostDiskReservation(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw new Error(
      `Failed to remove host disk reservation ${path}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

/**
 * Rewrites a live worker's hold with a fresh lease. Synchronous, so it cannot
 * interleave with the owner's release and bring a released hold back.
 */
export function renewWorkerCargoReservationSync(
  path: string,
  reservation: HostDiskReservation,
  nowMs: number,
): void {
  const tmpPath = `${
    path.slice(0, path.lastIndexOf("/"))
  }/.${reservation.id}.${crypto.randomUUID()}.tmp`;
  try {
    Deno.writeTextFileSync(
      tmpPath,
      JSON.stringify({
        ...reservation,
        admittedAt: nowMs,
        expiresAt: nowMs + WORKER_CARGO_LEASE_MS,
      }) + "\n",
      { mode: 0o644 },
    );
    Deno.renameSync(tmpPath, path);
  } catch (error) {
    try {
      Deno.removeSync(tmpPath);
    } catch { /* the write failed before the file existed */ }
    throw error;
  }
}

/** Deletes worker holds whose lease has lapsed, and returns how many went. */
export async function removeLapsedWorkerReservations(
  dir: string,
  nowMs: number,
): Promise<number> {
  let removed = 0;
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !/^worker-[a-z0-9-]+\.json$/.test(entry.name)) {
      continue;
    }
    const path = `${dir}/${entry.name}`;
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e;
    }
    const r = parseHostDiskReservation(text);
    if (r === null || r.holder !== "worker-cargo" || isLive(r, nowMs)) continue;
    await removeHostDiskReservation(path);
    removed++;
  }
  return removed;
}

/** Returns the unexpired, valid reservations in the directory, oldest admission first. */
export async function readLiveHostDiskReservations(
  dir: string,
  nowMs: number,
): Promise<HostDiskReservation[]> {
  const live: HostDiskReservation[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile || !FILE_RE.test(entry.name)) continue;
      let text: string;
      try {
        text = await Deno.readTextFile(`${dir}/${entry.name}`);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) continue;
        throw e;
      }
      const r = parseHostDiskReservation(text);
      if (r === null) {
        if (entry.name.startsWith("worker-")) {
          throw new Error(`Invalid worker cargo reservation ${entry.name}`);
        }
        continue;
      }
      if (`${r.id}.json` !== entry.name) continue;
      if (!isLive(r, nowMs)) continue;
      live.push(r);
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return live.length ? live : [];
    throw new Error(
      `Failed to read host disk reservations in ${dir}: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  return live.sort((a, b) => a.admittedAt - b.admittedAt);
}

export interface ReservationAccount {
  reservedBytes: number;
  consumedBytes: number;
  outstandingBytes: number;
}

/**
 * Reserved, credited-consumed and outstanding bytes. Only babysitter records
 * receive consumption credit; worker cargo holds remain fully reserved because
 * a host free-space drop does not attribute their growth (Issue #5797).
 */
export function accountHostDiskReservations(
  live: readonly HostDiskReservation[],
  availableBytes: number,
): ReservationAccount {
  if (live.length === 0) {
    return { reservedBytes: 0, consumedBytes: 0, outstandingBytes: 0 };
  }
  const reservedBytes = live.reduce((s, r) => s + r.bytes, 0);
  const babysitters = live.filter((r) => r.holder === "babysitter");
  const babysitterBytes = babysitters.reduce((sum, r) => sum + r.bytes, 0);
  const earliest = babysitters.length === 0
    ? undefined
    : babysitters.reduce((a, b) => b.admittedAt < a.admittedAt ? b : a);
  const consumedBytes = earliest === undefined ? 0 : Math.min(
    babysitterBytes,
    Math.max(0, earliest.availableAtAdmission - availableBytes),
  );
  return {
    reservedBytes,
    consumedBytes,
    outstandingBytes: reservedBytes - consumedBytes,
  };
}

export type HostDiskLaunchAdmission =
  | { admit: true }
  | { admit: false; reason: string };

const gb = (n: number): string => (n / 1e9).toFixed(1);

/** Returns whether a launch of the requested size keeps the host above its floor, with a reason if not. */
export function admitHostDiskLaunch(input: {
  availableBytes: number;
  floorBytes: number;
  requestBytes: number;
  live: readonly HostDiskReservation[];
}): HostDiskLaunchAdmission {
  const { outstandingBytes } = accountHostDiskReservations(
    input.live,
    input.availableBytes,
  );
  if (
    input.availableBytes - outstandingBytes - input.requestBytes >=
      input.floorBytes
  ) {
    return { admit: true };
  }
  return {
    admit: false,
    reason:
      `host disk has ${gb(input.availableBytes)} GB free with ${
        gb(outstandingBytes)
      } GB outstanding across ${input.live.length} live reservation(s); ` +
      `the ${gb(input.requestBytes)} GB request would breach the ${
        gb(input.floorBytes)
      } GB floor (Issue #5105)`,
  };
}

/**
 * Below this fraction of the floor no reservation credit applies (Issue
 * #5105): a running build stops and the launch ends whatever the ledger
 * says, so a wrong consumption estimate can never take the host to zero.
 */
export const HOST_DISK_HARD_MINIMUM_FLOOR_FRACTION = 0.5;

/**
 * Returns the bytes live babysitter reservations have consumed that explain a
 * dip below the floor, or null if they do not.
 *
 * The drop in free space since the earliest reservation's admission is only
 * credited after the worker's own measured growth over the same span is
 * taken off it, and never past the reserved bytes: the babysitter is not
 * credited with space the worker used. Unknown worker growth credits nothing,
 * and no credit applies below {@link HOST_DISK_HARD_MINIMUM_FLOOR_FRACTION}
 * of the floor.
 */
export function babysitterDipCreditBytes(input: {
  availableBytes: number;
  floorBytes: number;
  live: readonly HostDiskReservation[];
  /** The worker's own host growth since the earliest live reservation was admitted; undefined when not measured. */
  workerGrowthBytes: number | undefined;
}): number | null {
  if (input.availableBytes >= input.floorBytes) return null;
  if (
    input.availableBytes <
      input.floorBytes * HOST_DISK_HARD_MINIMUM_FLOOR_FRACTION
  ) {
    return null;
  }
  if (input.workerGrowthBytes === undefined || input.live.length === 0) {
    return null;
  }
  // The drop with the worker's own growth added back, capped at the reserved
  // bytes: what the babysitter alone can have taken.
  const { consumedBytes: credit } = accountHostDiskReservations(
    input.live,
    input.availableBytes + Math.max(0, input.workerGrowthBytes),
  );
  if (credit <= 0) return null;
  if (input.availableBytes + credit < input.floorBytes) return null;
  return credit;
}

/**
 * How long after a reservation's admission the worker may first see it and
 * still measure its own growth from then (Issue #5105). A reservation first
 * seen later is never credited: the worker's growth before it looked is not
 * known.
 */
export const RESERVATION_SIGHTING_GRACE_MS = 10 * 60_000;

/**
 * How long a vanished reservation keeps explaining a dip (Issue #5105): the
 * launcher's reading is refreshed every 300 s and a worker ignores one older
 * than 15 minutes (`DEFAULT_REFRESH_MAX_AGE_MS` in host_disk.ts), so a reading
 * measured after the release always arrives inside this bound or is stale.
 */
export const RELEASED_RESERVATION_CREDIT_MAX_MS = 15 * 60_000;

/** What {@link ReservationSightings.observe} reports. */
export interface ReservationObservation {
  /**
   * The worker's own growth since the earliest live or released reservation
   * was first seen; undefined when that is not known.
   */
  workerGrowthBytes: number | undefined;
  /**
   * Reservations that vanished (the repair ended, or the file expired) but
   * whose space the worker's launcher reading may not show as returned yet.
   * They still explain a dip, and are not outstanding for admission.
   */
  released: HostDiskReservation[];
}

interface Sighting {
  reservation: HostDiskReservation;
  /** The worker's footprint when first seen; undefined when not timely or unmeasured. */
  base: number | undefined;
}

/**
 * Tracks, per reservation, the worker's own footprint growth when it first
 * saw the reservation, so the dip credit can take the worker's growth since
 * then off the drop (Issue #5105).
 *
 * A reservation that vanishes is held as released until the launcher's
 * reading was measured after the worker saw it go (or
 * {@link RELEASED_RESERVATION_CREDIT_MAX_MS} passes): the babysitter removes
 * the file right after teardown, but the worker's low reading comes from
 * `host-disk.json`, which is rewritten only every few minutes. Dropping the
 * credit at once would kill a build over space the host has just got back.
 */
export class ReservationSightings {
  private readonly firstSeen = new Map<string, Sighting>();
  private readonly released = new Map<
    string,
    { sighting: Sighting; vanishedAt: number }
  >();

  /** Whether any of `live` has not been seen before (it needs a baseline). */
  hasUnseen(live: readonly HostDiskReservation[]): boolean {
    return live.some((r) => !this.firstSeen.has(r.id));
  }

  /**
   * Whether any reservation is tracked, whether live and seen or released.
   * A probe that tracks one needs the worker's growth known, so it waits for
   * the cargo-root walk; the release is only recorded by the next `observe`,
   * so a probe cannot tell it is the release moment without this.
   */
  get tracking(): boolean {
    return this.firstSeen.size > 0 || this.released.size > 0;
  }

  /**
   * Records new reservations and releases, and returns the worker's growth
   * since the earliest tracked one was first seen (undefined when not known:
   * no footprint measurement, or a reservation first seen past the grace)
   * with the reservations held as released.
   *
   * `launcherMeasuredAtMs` is when the launcher reading the worker has
   * adopted was measured; a release is forgotten once that is later than the
   * moment the worker saw the reservation go.
   */
  observe(
    live: readonly HostDiskReservation[],
    workerFootprintBytes: number | undefined,
    nowMs: number,
    launcherMeasuredAtMs: number,
  ): ReservationObservation {
    const ids = new Set(live.map((r) => r.id));
    for (const [id, sighting] of [...this.firstSeen]) {
      if (ids.has(id)) continue;
      this.firstSeen.delete(id);
      // A reservation the worker could not measure from is never credited.
      if (sighting.base !== undefined) {
        this.released.set(id, { sighting, vanishedAt: nowMs });
      }
    }
    for (const [id, { vanishedAt }] of [...this.released]) {
      if (
        ids.has(id) || launcherMeasuredAtMs > vanishedAt ||
        nowMs - vanishedAt > RELEASED_RESERVATION_CREDIT_MAX_MS
      ) this.released.delete(id);
    }
    for (const r of live) {
      if (this.firstSeen.has(r.id)) continue;
      const timely = nowMs - r.admittedAt <= RESERVATION_SIGHTING_GRACE_MS;
      this.firstSeen.set(r.id, {
        reservation: r,
        base: timely ? workerFootprintBytes : undefined,
      });
    }
    const released = [...this.released.values()].map((h) =>
      h.sighting.reservation
    );
    const tracked = [...live, ...released];
    if (tracked.length === 0 || workerFootprintBytes === undefined) {
      return { workerGrowthBytes: undefined, released };
    }
    const earliest = tracked.reduce((
      a,
      b,
    ) => (b.admittedAt < a.admittedAt ? b : a));
    const base = (this.firstSeen.get(earliest.id) ??
      this.released.get(earliest.id)?.sighting)?.base;
    return {
      workerGrowthBytes: base === undefined
        ? undefined
        : Math.max(0, workerFootprintBytes - base),
      released,
    };
  }
}
