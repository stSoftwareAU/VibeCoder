/**
 * The host-disk gate on heavy builds (Issue #3178).
 *
 * ## What went wrong
 *
 * GRQ-23, 2026-10-03: launch `vibe-coder-87008` started with the host
 * already below its disk floor (38.8 GB free, floor 46.0 GB). The claim gate
 * (Issue #226) did its job — no new issue was claimed — and logged
 * "maintenance continues". That maintenance included a milestone sync of a
 * large Rust repository whose verification and two agent repair rounds ran
 * `cargo check` and `cargo test --workspace`. On that trim-refused runtime the
 * output goes to the container's ephemeral root (Issue #2247), and it reached
 * 23 GB in 23 minutes. The host could not back the guest's writes, ext4
 * aborted its journal and `/` went read-only.
 *
 * So the disk gate stopped the cheap thing (a claim) and allowed the
 * expensive thing (a workspace-wide build and test). This module gates the
 * expensive thing.
 *
 * ## What this module does
 *
 * - **Below the floor, no maintenance build.** {@link judgeHostDiskForBuild}
 *   defers a build whenever the host-disk reading is `low`, and says which
 *   floor. Cheap maintenance — API calls, fetches, label work — never asks.
 * - **The ephemeral cargo root has a budget.** Where builds go to
 *   `/var/tmp/vibe-cargo-target`, a build starts only when the host has the
 *   floor **plus** {@link cargoBuildHeadroomBytes} free (at least
 *   {@link EPHEMERAL_CARGO_HEADROOM_BYTES}) — room for one
 *   build of the size that took GRQ-23 down. Short of that, idle checkouts'
 *   target directories are pruned (largest first). A build still not covered
 *   after pruning is not run, and the sync is not deferred. Merge-only mode
 *   ({@link heavyBuildAdmission}, Issue #4326) applies to a tree that holds a
 *   cargo project, because only a cargo build writes to the ephemeral cargo
 *   root; a repository with no cargo project keeps its own type check and the
 *   normal agent. {@link parkInFlightBuild} holds such a checkout to the host
 *   floor only, and prunes nothing for it (Issue #4413). In a cargo-only tree a conflict-free merge is pushed
 *   unverified with the `UNGATED:` note, and the milestone PR's own CI builds
 *   it. So is a merge whose conflicts the deterministic rules settle: its
 *   resolution gate reports a `skipped` verdict marked `landUnverified`, which
 *   is pushed with the same note. A Deno-only tree and a mixed tree keep their
 *   Deno checks and suites and are rolled back when those are red; a mixed
 *   tree whose Deno half passed records that cargo was left to CI. A conflict
 *   that needs the resolution agent is not landed in that cycle, because the
 *   agent is free to run the very cargo build the host cannot afford. The
 *   first such cycle is a refusal and is not charged. The next over-budget
 *   cycle charges the attempt, so the recovery ladder applies and the branch
 *   does not stay behind on disk budget alone.
 *
 *   No further reclaim step exists. On a runtime that refuses the trim,
 *   deleting artefacts inside the guest returns nothing to the host
 *   (`ephemeral_build_cache.ts`, `judgeGuestReclaim` in
 *   `work_volume_ratchet.ts`), so the ephemeral root's idle target directories
 *   are the only space the worker can hand back.
 * - **A pass cleans up after itself.** {@link releaseCheckoutTargetDirs}
 *   removes a checkout's target directories when the maintenance pass that
 *   built in it finishes, rather than leaving them to the relaunch. The
 *   pre-PR verifier's disposable checkout is released the same way when the
 *   verifier finishes (Issue #4743). A directory a dropped build wrote as
 *   `agent` is removed as `agent` (Issue #5105).
 *
 * Pruning counts what it removes as room for the next build. That holds even
 * where the runtime refuses the trim: the blocks a guest deletes stay
 * allocated to the image, but the guest filesystem reuses them, so a build
 * writing into freed space does not grow the host image again.
 *
 * The host-disk reading comes from a probe the production wiring registers
 * ({@link registerHeavyBuildDiskProbe}) — the same `HostDiskMonitor` the claim
 * gate reads, so the two gates can never disagree about the floor. With no
 * probe registered (tests, ad hoc callers) nothing is gated, which is the
 * documented `unknown` default of Issue #226.
 *
 * Issue #4360: a build already running is held to the same floor. The claim
 * gate only stops new claims, so {@link parkInFlightBuild} checks admission
 * before an agent or discrimination build. The issue-run quality gate, which
 * runs no cargo build itself, parks only below the floor: short of the
 * headroom alone it runs and records the cargo builds as left to CI
 * (Issue #5739). A checkout with no cargo
 * project is held to the floor only, and its idle sibling target directories
 * are not pruned for it, because only cargo writes to the ephemeral cargo root
 * (Issue #4413). {@link parkRunningBuild}
 * stops an active process at the host floor, letting it consume the headroom
 * admission required (Issue #4390). {@link hostDiskLaunchStopReason} ends the
 * launch when the trim was refused and the host is below the floor — exiting the container
 * is what discards the ephemeral layer and lets the next launch recreate the
 * volume. The in-flight gate stays off until production enables it, so a test
 * that registers a probe does not park every other test in the process.
 *
 * Issue #5797: lanes in one worker process read the same host free space, so
 * two admitted cargo builds could each count the same headroom and both park
 * the host. An admitted cargo build ({@link parkInFlightBuild} with a
 * {@link CargoBuildHold}) holds its headroom in this process until its owner
 * releases that hold when its build lifecycle ends,
 * and every other cargo admission subtracts the headroom other checkouts hold.
 * The hold is taken provisionally before the admission is decided, so concurrent
 * calls cannot both count the same space, and is dropped as soon as the admission
 * refuses. A concurrent admission checked in that window counts it, which errs
 * towards deferring. Holds are re-read live after a cache root is listed and
 * again before each removal, and an admission waits for an in-progress prune of
 * its own cache. When a held run ends, the target cache its build left is
 * measured before release ({@link recordCargoBuildFootprint}); a repository whose build left more
 * than the default headroom needs that much headroom for the next week, in every lane
 * and in the shared clone the claim scan reads
 * ({@link cargoBuildHeadroomBytes}), so a build that outgrew the default is not
 * started again on the same space, and the claim scan defers it locally.
 * Production persists measurements in the mounted host log directory and
 * publishes worker holds into the existing host-disk reservation ledger.
 * Worker and babysitter starts share its admission lock. Only babysitter
 * reservations can excuse a temporary dip below the floor.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  addCargoReading,
  type CargoBuildFootprint,
  type CargoFootprintReading,
  cargoRepositoryIdentity,
  currentCargoReadings,
  readCargoBuildFootprints,
  recordDurableCargoBuildFootprint,
} from "./cargo_build_footprints.ts";
import { FileLockTimeoutError, withFileLock } from "./file_lock.ts";
import type { ClaudeRunResult } from "./claude_runner.ts";
import type { Clock } from "./clock.ts";
import { formatGb, type HostDiskStatus } from "./host_disk.ts";
import { createLogger } from "./logger.ts";
import {
  accountHostDiskReservations,
  babysitterDipCreditBytes,
  HOST_DISK_RESERVATIONS_DIR,
  type HostDiskReservation,
  readLiveHostDiskReservations,
  removeLapsedWorkerReservations,
  renewWorkerCargoReservationSync,
  WORKER_CARGO_LEASE_MS,
  WORKER_CARGO_RENEW_MS,
  writeHostDiskReservation,
} from "./host_disk_reservations.ts";
import {
  commandOutputWithTimeout,
  isCommandTimeoutError,
} from "./subprocess_timeout.ts";
import {
  cargoTargetDirForCheckout,
  EPHEMERAL_CARGO_TARGET_ROOT,
} from "./ephemeral_build_cache.ts";
import { findProjectManifests } from "./project_manifests.ts";
import { UNTRUSTED_USER } from "./untrusted_command_env.ts";

const GIB = 1_073_741_824;

/**
 * Free space a build into the ephemeral root needs above the host floor.
 *
 * Sized from the incident: one milestone sync of a large Rust workspace wrote
 * 23 GB there. A build is let start only when the host could absorb about
 * that much and still sit at its floor.
 */
export const EPHEMERAL_CARGO_HEADROOM_BYTES = 25 * GIB;

/** The least headroom a repository with small measured builds needs. */
export const MINIMUM_CARGO_HEADROOM_BYTES = 10 * GIB;

/** Current readings needed before a repository may reserve less than the default. */
const READINGS_BEFORE_SMALLER_HEADROOM = 3;

/** The free bytes an ephemeral cargo build needs: the floor plus headroom (Issue #5658). */
export function cargoBudgetNeededBytes(
  floorBytes: number,
  headroomBytes: number = EPHEMERAL_CARGO_HEADROOM_BYTES,
): number {
  return floorBytes + headroomBytes;
}

/**
 * A target directory written to within this window is treated as in use by
 * another slot's build and is never pruned from under it.
 */
export const EPHEMERAL_TARGET_IN_USE_MS = 20 * 60_000;

/** What the gate needs to know about the host. */
export interface HeavyBuildDiskReading {
  /** The host-disk monitor's current status. */
  status: HostDiskStatus;
  /** The floor in bytes for this host, when the total is known. */
  floorBytes: number | undefined;
  /** Did the launcher report the runtime refuses the work-volume trim? */
  trimRefused: boolean;
  /**
   * Did the launcher decline to recreate the work volume this launch, because
   * the work volume does not hold the missing space (Issue #4498)? Absent reads
   * as false.
   */
  recreateDeclined?: boolean;
  /**
   * Did the launcher recreate the work volume this launch and find the host
   * still below its floor (Issue #4498)? The next launch will not recreate it
   * again until the free-space reading moves. Absent reads as false.
   */
  recreateUnrecovered?: boolean;
  /**
   * The largest host directories the launcher reported (Issue #4498). Absent
   * or blank names none.
   */
  largestHostDirectories?: string;
  /**
   * The live fleet-babysitter reservations (Issue #5105): host space a running
   * repair container holds or is still growing into. A dip below the floor
   * that these explain is a wait, not a kill ({@link babysitterDrivenDip}),
   * and the unconsumed part is subtracted from the free space cargo admission
   * sees. Absent reads as none.
   */
  hostDiskReservations?: readonly HostDiskReservation[];
  /**
   * Babysitter reservations that vanished (the repair ended) while the
   * launcher reading the worker holds was measured before they went
   * (Issue #5105). The babysitter removes its file right after teardown, but
   * the low reading stays until the launcher rewrites `host-disk.json`, so
   * these still explain the dip ({@link babysitterDrivenDip}) until that
   * fresh reading arrives. Nothing more of their space is outstanding, so
   * admission ignores them. Absent reads as none.
   */
  releasedHostDiskReservations?: readonly HostDiskReservation[];
  /**
   * The worker's own host growth (work volume plus ephemeral cargo root)
   * since the earliest live reservation was first seen (Issue #5105). Taken
   * off the drop before any of it is credited to the babysitter; absent means
   * unknown, and an unknown growth credits nothing.
   */
  workerGrowthSinceReservationBytes?: number;
}

/**
 * Whether the host is below its floor only because live babysitter repair
 * containers have consumed their reserved space (Issue #5105), or because
 * such a repair has just ended and the launcher reading the worker holds
 * predates the release (`releasedHostDiskReservations`).
 *
 * Neither ending the launch nor recreating the work volume returns space the
 * babysitter's containers hold, so the worker waits for it instead.
 */
export function babysitterDrivenDip(reading: HeavyBuildDiskReading): boolean {
  const availableBytes = reading.status.availableBytes;
  const floorBytes = reading.floorBytes;
  if (reading.status.level !== "low") return false;
  if (availableBytes === undefined || floorBytes === undefined) return false;
  return babysitterDipCreditBytes({
    availableBytes,
    floorBytes,
    live: [
      ...(reading.hostDiskReservations ?? []),
      ...(reading.releasedHostDiskReservations ?? []),
    ],
    workerGrowthBytes: reading.workerGrowthSinceReservationBytes,
  }) !== null;
}

/**
 * Read the live babysitter reservations for the host-disk probe (Issue #5105).
 * A directory that cannot be read is logged and reads as no reservations: the
 * probe must never fail on the ledger.
 */
export async function readHostDiskReservationsForProbe(
  dir: string,
  nowMs: number,
  warn: (message: string) => void,
): Promise<HostDiskReservation[]> {
  try {
    return (await readLiveHostDiskReservations(dir, nowMs)).filter((r) =>
      r.holder === "babysitter"
    );
  } catch (err) {
    warn(
      `Could not read host disk reservations in ${dir}: ${
        err instanceof Error ? err.message : String(err)
      }; treating as none (Issue #5105)`,
    );
    return [];
  }
}

/** One directory under the ephemeral cargo root. */
export interface EphemeralTargetDir {
  path: string;
  /** Bytes it holds. */
  bytes: number;
  /** Most recent write seen in it, epoch ms. */
  lastWriteMs: number;
}

/** The filesystem work behind the budget, injectable for tests. */
export interface EphemeralRootDeps {
  listTargetDirs: (root: string) => Promise<EphemeralTargetDir[]>;
  removeDir: (path: string) => Promise<void>;
  nowMs: () => number;
  /** Fresh write-time check before reclaim; production always supplies it. */
  lastWriteMs?: (path: string) => Promise<number>;
}

/**
 * Should a heavy build wait because the host is below its floor?
 *
 * @returns The deferral reason, naming the floor, or null to proceed. An
 *   `unknown` reading never defers — a blind probe must not stop every build
 *   in the fleet, the same rule the claim gate follows.
 */
export function judgeHostDiskForBuild(
  reading: HeavyBuildDiskReading,
): string | null {
  if (reading.status.level !== "low") return null;
  return `host disk below its floor — ${reading.status.detail}; a ` +
    `repository build or test would grow host disk further, so it waits ` +
    `until the host recovers (Issue #3178)`;
}

/** The directory-name prefix every account's target dir for a checkout has. */
function checkoutKey(checkoutPath: string, root: string): string {
  const dir = cargoTargetDirForCheckout(checkoutPath, { root });
  return dir.slice(dir.lastIndexOf("/") + 1);
}

/** Is this directory one of the checkout's own (any account)? */
function belongsTo(path: string, key: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === key || name.startsWith(`${key}-`);
}

/**
 * Phrase a deferral carries when the merge may land and cargo must not run
 * (Issue #4326). Callers match it with {@link deferralSkipsCargoForMerge}.
 */
export const CARGO_BUILD_SKIPPED_FOR_MERGE = "cargo builds wait for CI";

/** The budget's verdict for one build. */
export interface CargoBudgetVerdict {
  proceed: boolean;
  /** Bytes pruned on the way to the verdict. */
  prunedBytes: number;
  /** One line for the log. */
  detail: string;
  /**
   * Free space is at or above the floor and still short of floor + headroom
   * after pruning. Cargo must not run; a merge-only sync may land and the
   * repository's CI builds the tree (Issue #4326). A partial prune does not
   * change that: the verdict is judged on the remaining shortfall against the
   * floor, not on whether anything was pruned (Issue #5739).
   */
  skipCargoBuild: boolean;
}

/**
 * Whether `deferral` is the merge-only cargo skip (Issue #4326).
 *
 * A real build still waits. A milestone sync that is only a merge does not.
 */
export function deferralSkipsCargoForMerge(
  deferral: string | null,
): boolean {
  return deferral !== null &&
    deferral.includes(CARGO_BUILD_SKIPPED_FOR_MERGE);
}

/**
 * Headroom held by admitted cargo builds, keyed by checkout path (Issue #5797).
 * `owners` counts the {@link CargoBuildHold}s on the checkout; the entry goes
 * when the last one is released. Production also publishes per-invocation
 * records to the existing host-disk ledger for other processes.
 */
const cargoHeadroomHolds = new Map<
  string,
  { bytes: number; owners: number; repositoryPath: string }
>();

/**
 * Target directories a prune is removing right now, keyed by path (Issue #5797).
 * The entry is dropped when the removal settles, and `done` never rejects.
 */
const pruningDirs = new Map<
  string,
  { root: string; done: Promise<void> }
>();

/** Headroom held by admitted cargo builds in other checkouts (Issue #5797). */
export interface OtherCargoBuildHolds {
  bytes: number;
  /** The holding checkouts: their builds are live, so their caches are never pruned. */
  checkoutPaths: string[];
}

/** The headroom and paths of admitted cargo builds in other checkouts (Issue #5797). */
function heldByOtherCargoBuilds(checkoutPath: string): OtherCargoBuildHolds {
  let bytes = 0;
  const checkoutPaths: string[] = [];
  for (const [key, held] of cargoHeadroomHolds) {
    if (key === checkoutPath) continue;
    bytes += held.bytes;
    checkoutPaths.push(key);
  }
  return { bytes, checkoutPaths };
}

/**
 * Headroom held now by other checkouts that `snapshotPaths` does not list: holds
 * taken after the snapshot was read (Issue #5797).
 */
function lateHolds(
  checkoutPath: string,
  snapshotPaths: readonly string[],
): { bytes: number; count: number } {
  let bytes = 0;
  let count = 0;
  for (const [key, held] of cargoHeadroomHolds) {
    if (key === checkoutPath || snapshotPaths.includes(key)) continue;
    bytes += held.bytes;
    count += 1;
  }
  return { bytes, count };
}

/**
 * Remove one directory as a registered prune, so an admission for its checkout
 * waits for the removal (Issue #5797). The registration happens synchronously,
 * before the removal's first await; the removal's own error still propagates.
 */
async function removeWhilePruning(
  path: string,
  root: string,
  deps: EphemeralRootDeps,
): Promise<void> {
  const { promise: done, resolve: settle } = Promise.withResolvers<void>();
  pruningDirs.set(path, { root, done });
  try {
    await deps.removeDir(path);
  } finally {
    pruningDirs.delete(path);
    settle();
  }
}

/**
 * Wait until no prune of `checkoutPath`'s own cache is in progress (Issue #5797),
 * so the lane lists and builds into a cache that is no longer being deleted.
 */
async function awaitPendingPrunes(checkoutPath: string): Promise<void> {
  const waits: Promise<void>[] = [];
  for (const [path, entry] of pruningDirs) {
    if (belongsTo(path, checkoutKey(checkoutPath, entry.root))) {
      waits.push(entry.done);
    }
  }
  await Promise.all(waits);
}

/** One caller's claim on a checkout's cargo build headroom (Issue #5797). */
export interface CargoBuildHold {
  readonly checkoutPath: string;
  /** Source repository for a disposable checkout; cache credit remains per checkout. */
  readonly repositoryPath: string;
  /** Whether this caller holds headroom now. */
  held: boolean;
  /** This invocation's shared-ledger file, removed only by its owner. */
  reservationPath?: string;
}

/** A hold on `checkoutPath` that takes nothing until a park or admission takes it (Issue #5797). */
export function newCargoBuildHold(
  checkoutPath: string,
  repositoryPath = cargoHeadroomHolds.get(checkoutPath)?.repositoryPath ??
    checkoutPath,
): CargoBuildHold {
  return { checkoutPath, repositoryPath, held: false };
}

/**
 * Take `hold` on its checkout as one more owner (Issue #5797). The caller must
 * have checked that the hold is not already held.
 */
function takeCargoBuildHold(hold: CargoBuildHold): void {
  const existing = cargoHeadroomHolds.get(hold.checkoutPath);
  if (
    existing &&
    cargoRepositoryIdentity(existing.repositoryPath) !==
      cargoRepositoryIdentity(hold.repositoryPath)
  ) {
    throw new Error(
      "Cargo build holds disagree about the checkout's source repository",
    );
  }
  cargoHeadroomHolds.set(hold.checkoutPath, {
    bytes: Math.max(
      existing?.bytes ?? 0,
      cargoBuildHeadroomBytes(hold.repositoryPath),
    ),
    repositoryPath: hold.repositoryPath,
    owners: (existing?.owners ?? 0) + 1,
  });
  hold.held = true;
}

/** The lease-renewal timer of each published hold; stopped by its release. */
const cargoHoldRenewals = new Map<
  CargoBuildHold,
  ReturnType<typeof setInterval>
>();

function stopRenewingCargoHold(hold: CargoBuildHold): void {
  clearInterval(cargoHoldRenewals.get(hold));
  cargoHoldRenewals.delete(hold);
}

/** Keep a published hold's lease fresh for as long as this process holds it. */
function renewCargoHold(
  hold: CargoBuildHold,
  path: string,
  reservation: HostDiskReservation,
): void {
  stopRenewingCargoHold(hold);
  const timer = setInterval(() => {
    try {
      renewWorkerCargoReservationSync(path, reservation, Date.now());
    } catch (error) {
      createLogger().warn(
        `could not renew the cargo disk hold for ${hold.checkoutPath}: ${
          error instanceof Error ? error.message : String(error)
        }; it lapses unless a later renewal succeeds`,
      );
    }
  }, WORKER_CARGO_RENEW_MS);
  // A hold must never keep a finished worker alive.
  Deno.unrefTimer(timer);
  cargoHoldRenewals.set(hold, timer);
}

function refreshCargoBuildHold(hold: CargoBuildHold | undefined): void {
  if (!hold?.held) return;
  const entry = cargoHeadroomHolds.get(hold.checkoutPath);
  if (entry) {
    entry.bytes = Math.max(
      entry.bytes,
      cargoBuildHeadroomBytes(hold.checkoutPath),
    );
  }
}

/**
 * Release this caller's hold only (Issue #5797). Returns whether it held; a hold
 * that never held, or was already released, releases nothing and returns false.
 * Another owner's hold on the same checkout is never touched.
 */
export function releaseCargoBuildHold(hold: CargoBuildHold): boolean {
  if (!hold.held) return false;
  stopRenewingCargoHold(hold);
  if (hold.reservationPath !== undefined) {
    try {
      Deno.removeSync(hold.reservationPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    delete hold.reservationPath;
  }
  hold.held = false;
  const entry = cargoHeadroomHolds.get(hold.checkoutPath);
  if (entry !== undefined) {
    entry.owners -= 1;
    if (entry.owners <= 0) cargoHeadroomHolds.delete(hold.checkoutPath);
  }
  return true;
}

/** Measure before releasing this invocation's hold, including maintenance builds. */
export async function finishCargoBuildHold(
  hold: CargoBuildHold,
  log: (level: "info" | "warn", line: string) => void,
  deps?: EphemeralRootDeps,
): Promise<void> {
  if (!hold.held) return;
  if (deps === undefined && cargoFootprintLogDir === undefined) {
    releaseCargoBuildHold(hold);
    return;
  }
  try {
    log(
      "info",
      `cargo build footprint in ${hold.checkoutPath}: measurement in progress; current growth unmeasured (Issue #5797)`,
    );
    const result = await recordCargoBuildFootprint(hold.checkoutPath, deps);
    log(result.measured ? "info" : "warn", result.line);
  } finally {
    releaseCargoBuildHold(hold);
  }
}

/**
 * Throw when `hold` names a different checkout from the one a call admits
 * (Issue #5797).
 */
function assertHoldForCheckout(
  hold: CargoBuildHold | undefined,
  checkoutPath: string,
): void {
  if (hold !== undefined && hold.checkoutPath !== checkoutPath) {
    throw new Error(
      `cargo build hold is for ${hold.checkoutPath}, not ${checkoutPath} (Issue #5797)`,
    );
  }
}

/**
 * The target caches held cargo builds were measured to leave, keyed by
 * repository identity ({@link cargoRepositoryIdentity}), in this worker process
 * (Issue #5797).
 */
const measuredCargoFootprints = new Map<string, CargoBuildFootprint>();

/** The host-mounted log directory; unset for ad hoc callers and isolated tests. */
let cargoFootprintLogDir: string | undefined;

/**
 * Current readings for the checkout's repository, or for every repository when
 * no checkout is given. This process's own readings fill in only where the
 * durable record is missing (no log directory, or a failed write).
 */
function cargoReadings(
  checkoutPath: string | undefined,
  logDir: string | undefined,
  nowMs: number,
): CargoFootprintReading[] {
  const records = logDir === undefined ? [] : readCargoBuildFootprints(logDir);
  if (checkoutPath === undefined) {
    return records.flatMap((r) => currentCargoReadings(r, nowMs));
  }
  const identity = cargoRepositoryIdentity(
    cargoHeadroomHolds.get(checkoutPath)?.repositoryPath ?? checkoutPath,
  );
  const durable = currentCargoReadings(
    records.find((r) => r.repository === identity),
    nowMs,
  );
  const local = currentCargoReadings(
    measuredCargoFootprints.get(identity),
    nowMs,
  );
  return [
    ...durable,
    ...local.filter((l) =>
      !durable.some((d) =>
        d.measuredAt === l.measuredAt && d.bytes === Math.round(l.bytes)
      )
    ),
  ];
}

function largestReading(
  readings: readonly CargoFootprintReading[],
): CargoFootprintReading | undefined {
  return [...readings].sort((a, b) =>
    b.bytes - a.bytes || b.measuredAt - a.measuredAt
  )[0];
}

/**
 * The headroom a cargo build in `checkoutPath` needs (Issue #5797), from the
 * caches that repository's builds left in the last week, in any lane or the
 * shared clone:
 *
 * - more than the default 25 GB: the largest of them;
 * - at least three readings, all smaller: twice the largest, between
 *   {@link MINIMUM_CARGO_HEADROOM_BYTES} and the default, so small
 *   repositories do not take the room of a large one;
 * - otherwise the default.
 *
 * A build that outgrows its headroom is still stopped at the host floor
 * ({@link parkRunningBuild}), and what it left raises the next admission. With
 * no checkout, use the largest persisted reading for the launcher's host
 * reclaim target, never below the default.
 */
export function cargoBuildHeadroomBytes(
  checkoutPath?: string,
  logDir: string | undefined = cargoFootprintLogDir,
  nowMs: number = Date.now(),
): number {
  const readings = cargoReadings(checkoutPath, logDir, nowMs);
  const largest = largestReading(readings)?.bytes ?? 0;
  if (
    checkoutPath === undefined || largest > EPHEMERAL_CARGO_HEADROOM_BYTES ||
    readings.length < READINGS_BEFORE_SMALLER_HEADROOM
  ) {
    return Math.max(EPHEMERAL_CARGO_HEADROOM_BYTES, largest);
  }
  return Math.min(
    EPHEMERAL_CARGO_HEADROOM_BYTES,
    Math.max(MINIMUM_CARGO_HEADROOM_BYTES, 2 * largest),
  );
}

/**
 * Measure the target cache a held cargo build in `checkoutPath` left, once its
 * build lifecycle has ended, and record it for that repository's headroom
 * (Issue #5797). Returns one line for the log, with `measured` false
 * when the cache root cannot be read: that is reported as unavailable, never as
 * 0 GB, and leaves the headroom as it was. The default listing is the strict
 * one, so a directory `du` cannot read rejects rather than counting 0. Never
 * rejects.
 */
export async function recordCargoBuildFootprint(
  checkoutPath: string,
  deps: EphemeralRootDeps = {
    ...productionEphemeralRootDeps,
    listTargetDirs: strictlyMeasuredTargetDirs,
  },
  root: string = EPHEMERAL_CARGO_TARGET_ROOT,
): Promise<{ measured: boolean; line: string }> {
  let headroomBefore: number;
  try {
    headroomBefore = cargoBuildHeadroomBytes(
      checkoutPath,
      cargoFootprintLogDir,
      deps.nowMs(),
    );
  } catch (error) {
    return {
      measured: false,
      line:
        `cargo build footprint in ${checkoutPath} unavailable: ${error} (Issue #5797)`,
    };
  }
  let dirs: EphemeralTargetDir[];
  try {
    dirs = await deps.listTargetDirs(root);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      dirs = [];
    } else {
      return {
        measured: false,
        line: `cargo build footprint in ${checkoutPath} unavailable: ${root} ` +
          `could not be read (${
            err instanceof Error ? err.message : String(err)
          }); its headroom stays ${formatGb(headroomBefore)} (Issue #5797)`,
      };
    }
  }
  const key = checkoutKey(checkoutPath, root);
  const bytes = dirs
    .filter((d) => belongsTo(d.path, key))
    .reduce((sum, d) => sum + d.bytes, 0);
  const identity = cargoRepositoryIdentity(
    cargoHeadroomHolds.get(checkoutPath)?.repositoryPath ?? checkoutPath,
  );
  const measuredAt = deps.nowMs();
  measuredCargoFootprints.set(
    identity,
    addCargoReading(measuredCargoFootprints.get(identity), {
      repository: identity,
      bytes,
      measuredAt,
    }),
  );
  for (const held of cargoHeadroomHolds.values()) {
    if (cargoRepositoryIdentity(held.repositoryPath) === identity) {
      held.bytes = Math.max(held.bytes, bytes);
    }
  }
  if (cargoFootprintLogDir !== undefined) {
    try {
      await recordDurableCargoBuildFootprint(cargoFootprintLogDir, {
        repository: identity,
        bytes: Math.round(bytes),
        measuredAt,
      });
    } catch (error) {
      return {
        measured: false,
        line: `cargo build in ${checkoutPath} left ${
          formatGb(bytes)
        } in its target cache; durable measurement unavailable: ${error} (Issue #5797)`,
      };
    }
  }
  return {
    measured: true,
    line: `cargo build in ${checkoutPath} left ${
      formatGb(bytes)
    } in its target cache; its next admission needs ${
      formatGb(
        cargoBuildHeadroomBytes(
          checkoutPath,
          cargoFootprintLogDir,
          measuredAt,
        ),
      )
    } of headroom (Issue #5797)`,
  };
}

/**
 * Enforce the ephemeral cargo root's budget before a build in `checkoutPath`.
 *
 * The bound is tied to host free space: a build may start when
 * `free − headroom ≥ floor`. Short of that, other checkouts' idle target
 * directories are removed, largest first, until the shortfall is covered;
 * still short, `proceed` is false and {@link heavyBuildAdmission} turns the
 * sync into a merge-only one (Issue #4326). The checkout's own directories
 * (its incremental cache) and any written to recently or held by another
 * admitted build (another slot's build in progress, Issue #5797) are never
 * pruned. Holds are re-read live after the listing and again before each
 * removal (Issue #5797): a hold taken meanwhile counts against free space, and
 * its checkout's cache is left alone. With `creditOwnCache`, the bytes already in
 * the checkout's own directories count towards the headroom, capped at it, so
 * the floor itself is never relaxed (Issue #4423). With `dryRun`, nothing is
 * removed: the verdict is the one a real run would reach if every removal
 * succeeded (Issue #4540, the claim scan's question).
 */
export async function enforceEphemeralCargoBudget(
  input: {
    checkoutPath: string;
    hostFreeBytes: number;
    floorBytes: number;
    headroomBytes?: number;
    root?: string;
    creditOwnCache?: boolean;
    dryRun?: boolean;
    otherBuildHolds?: OtherCargoBuildHolds;
  },
  deps: EphemeralRootDeps,
): Promise<CargoBudgetVerdict> {
  const root = input.root ?? EPHEMERAL_CARGO_TARGET_ROOT;
  const headroom = input.headroomBytes ??
    cargoBuildHeadroomBytes(
      input.checkoutPath,
      cargoFootprintLogDir,
      deps.nowMs(),
    );
  const needed = cargoBudgetNeededBytes(input.floorBytes, headroom);
  let terms = `${formatGb(input.hostFreeBytes)} free, floor ` +
    `${formatGb(input.floorBytes)} + headroom ${formatGb(headroom)}`;
  if (headroom > EPHEMERAL_CARGO_HEADROOM_BYTES) {
    const measured = largestReading(
      cargoReadings(input.checkoutPath, cargoFootprintLogDir, deps.nowMs()),
    );
    const ageMinutes = measured === undefined
      ? "unknown"
      : Math.max(0, Math.floor((deps.nowMs() - measured.measuredAt) / 60_000));
    terms +=
      ` (measured target-cache high water; age ${ageMinutes} min; current growth unmeasured, Issue #5797)`;
  }
  const otherBytes = input.otherBuildHolds?.bytes ?? 0;
  const snapshotPaths = input.otherBuildHolds?.checkoutPaths ?? [];
  const otherCount = snapshotPaths.length;
  if (otherBytes > 0) {
    terms +=
      `; ${formatGb(otherBytes)} of headroom held by ${otherCount} other ` +
      `admitted cargo build${otherCount === 1 ? "" : "s"} ${
        cargoFootprintLogDir === undefined ? "in this worker" : "on this host"
      } ` +
      `(Issue #5797)`;
  }
  // Issue #5797: the shortfall as the snapshot stood. Holds taken after it are
  // added at every check (`currentShortfall`), never cached.
  const baseShortfall = needed - (input.hostFreeBytes - otherBytes);
  if (baseShortfall <= 0) {
    return {
      proceed: true,
      prunedBytes: 0,
      skipCargoBuild: false,
      detail: `within budget (${terms})`,
    };
  }

  let dirs: EphemeralTargetDir[];
  let rootAbsent = false;
  try {
    dirs = await deps.listTargetDirs(root);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      // First launch: there is no cache to prune, not a broken filesystem.
      dirs = [];
      rootAbsent = true;
    } else {
      return {
        proceed: false,
        prunedBytes: 0,
        skipCargoBuild: false,
        detail:
          `ephemeral cargo root over budget (${terms}) and ${root} could ` +
          `not be read to prune it: ${
            err instanceof Error ? err.message : String(err)
          } (Issue #3178)`,
      };
    }
  }

  const key = checkoutKey(input.checkoutPath, root);
  const now = deps.nowMs();
  // Issue #5797: holds are read live after the listing and again before each
  // removal. A checkout holding headroom has a live agent run, so its cache is
  // active however long ago it was last written, and is never pruned.
  const heldKeys = (): string[] =>
    [
      ...snapshotPaths,
      ...heldByOtherCargoBuilds(input.checkoutPath).checkoutPaths,
    ].map((path) => checkoutKey(path, root));
  const heldNow = heldKeys();
  const isHeld = (d: EphemeralTargetDir) =>
    heldNow.some((held) => belongsTo(d.path, held));
  const isActiveSibling = (d: EphemeralTargetDir) =>
    isHeld(d) || now - d.lastWriteMs < EPHEMERAL_TARGET_IN_USE_MS;
  const sumBytes = (list: EphemeralTargetDir[]) =>
    list.reduce((sum, d) => sum + d.bytes, 0);
  const siblings = dirs.filter((d) => !belongsTo(d.path, key));
  const ownBytes = sumBytes(dirs) - sumBytes(siblings);
  const heldBytes = sumBytes(siblings.filter(isHeld));
  const recentBytes = sumBytes(
    siblings.filter((d) => !isHeld(d) && isActiveSibling(d)),
  );
  const idleBytes = sumBytes(siblings.filter((d) => !isActiveSibling(d)));
  const inventory = `${rootAbsent ? "cache root absent; " : ""}` +
    `own cache ${formatGb(ownBytes)}, recent sibling caches ${
      formatGb(recentBytes)
    }, ` +
    (heldBytes > 0 ? `held sibling caches ${formatGb(heldBytes)}, ` : "") +
    `idle sibling caches ${formatGb(idleBytes)}`;
  terms += `; ${inventory}`;
  // Issue #5797: headroom held since the snapshot counts against free space, and
  // the removals so far come off, at every check; nothing here is cached.
  const lateTerms = (): string => {
    const late = lateHolds(input.checkoutPath, snapshotPaths);
    if (late.bytes <= 0) return "";
    const builds = late.count === 1 ? "build" : "builds";
    return `; ${formatGb(late.bytes)} of headroom held by ${late.count} ` +
      `admitted cargo ${builds} that started during this check (Issue #5797)`;
  };
  let pruned = 0;
  const ownCredit = input.creditOwnCache ? Math.min(ownBytes, headroom) : 0;
  const currentShortfall = () =>
    baseShortfall + lateHolds(input.checkoutPath, snapshotPaths).bytes -
    pruned - ownCredit;
  // A build into an existing cache is incremental: what is already there was
  // part of the from-scratch build the headroom reserves (Issue #4423).
  if (ownCredit > 0) {
    terms += `; ${formatGb(ownCredit)} already in this checkout's cache`;
    if (currentShortfall() <= 0) {
      return {
        proceed: true,
        prunedBytes: 0,
        skipCargoBuild: false,
        detail: `within budget (${terms}${lateTerms()}) (Issue #4423)`,
      };
    }
  }
  const candidates = dirs
    .filter((d) => !belongsTo(d.path, key))
    .filter((d) => !isActiveSibling(d))
    .sort((a, b) => b.bytes - a.bytes);

  const failures: string[] = [];
  for (const dir of candidates) {
    if (currentShortfall() <= 0) break;
    // Issue #5797: holds are re-read here, in the same synchronous step that
    // starts the removal, so a checkout that has taken headroom keeps its cache.
    if (heldKeys().some((held) => belongsTo(dir.path, held))) continue;
    try {
      if (
        !input.dryRun && deps.lastWriteMs !== undefined &&
        deps.nowMs() - await deps.lastWriteMs(dir.path) <
          EPHEMERAL_TARGET_IN_USE_MS
      ) continue;
      // A hold acquired during write-time revalidation protects the cache too.
      if (heldKeys().some((held) => belongsTo(dir.path, held))) continue;
      if (!input.dryRun) await removeWhilePruning(dir.path, root, deps);
      pruned += dir.bytes;
    } catch (err) {
      failures.push(
        `${dir.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const stillShort = currentShortfall();
  const stillShortText = formatGb(stillShort);
  const prunedNote = `pruned ${formatGb(pruned)} of idle target dirs` +
    (input.dryRun
      ? " (dry run; no files removed)"
      : "; bytes are reusable inside the guest, not verified host space returned") +
    (failures.length > 0 ? `; could not remove ${failures.join(", ")}` : "");
  if (stillShort <= 0) {
    return {
      proceed: true,
      prunedBytes: pruned,
      skipCargoBuild: false,
      detail:
        `ephemeral cargo root back within budget (${terms}${lateTerms()}) — ` +
        `${prunedNote} (Issue #3178)`,
    };
  }
  // Above the floor and still short, a merge must not wait on cargo. The host
  // stays at or above its floor because cargo does not run; CI builds the
  // merged tree (Issue #4326). `proceed` stays false, so a partial prune
  // cannot start a build; it no longer turns the skip into a refusal either
  // (Issue #5739: 0.1 GB pruned on GRQ-25 did exactly that).
  if (input.hostFreeBytes >= input.floorBytes) {
    return {
      proceed: false,
      prunedBytes: pruned,
      skipCargoBuild: true,
      detail: `ephemeral cargo root over budget (${terms}${lateTerms()}) — ` +
        `${prunedNote} and ${formatGb(stillShort)} is still short, so ` +
        `${CARGO_BUILD_SKIPPED_FOR_MERGE} (Issue #3178 budget; Issue #4326 skip)`,
    };
  }
  return {
    proceed: false,
    prunedBytes: pruned,
    skipCargoBuild: false,
    detail: `ephemeral cargo root over budget (${terms}${lateTerms()}) — ` +
      `${prunedNote} and ${stillShortText} is still short, so the build ` +
      `is refused (Issue #3178)`,
  };
}

/** Babysitter reservation bytes not yet consumed out of `free` (Issue #5105). */
function outstandingReservationBytes(
  reading: HeavyBuildDiskReading,
  free: number,
): number {
  return accountHostDiskReservations(reading.hostDiskReservations ?? [], free)
    .outstandingBytes;
}

async function holdsAcrossWorkers(
  checkoutPath: string,
  availableBytes: number,
  local = heldByOtherCargoBuilds(checkoutPath),
): Promise<OtherCargoBuildHolds> {
  if (cargoFootprintLogDir === undefined) return local;
  const other = (await readLiveHostDiskReservations(
    `${cargoFootprintLogDir}/${HOST_DISK_RESERVATIONS_DIR}`,
    Date.now(),
  ))
    .filter((r) =>
      r.holder === "worker-cargo" && !r.id.startsWith(workerReservationPrefix)
    );
  // Do not attribute an unexplained drop in host free space to worker holds.
  return {
    bytes: local.bytes +
      accountHostDiskReservations(other, availableBytes).outstandingBytes,
    checkoutPaths: [
      ...local.checkoutPaths,
      ...other.map((r) => r.checkoutPath!),
    ],
  };
}

/** The registered source of host-disk readings. */
let probe: (() => Promise<HeavyBuildDiskReading>) | undefined;

/**
 * Register (or, with undefined, clear) where heavy builds read the host disk
 * from. Production registers the run's own `HostDiskMonitor`.
 */
export function registerHeavyBuildDiskProbe(
  next: (() => Promise<HeavyBuildDiskReading>) | undefined,
  footprintLogDir?: string,
): void {
  probe = next;
  cargoFootprintLogDir = footprintLogDir;
}

const workerReservationPrefix = `worker-${crypto.randomUUID()}-`;

const CARGO_ADMISSION_BUSY =
  "host disk admission is busy with another start or cache reclaim; defer locally until it completes";

async function withCargoAdmission<T>(
  run: () => Promise<T>,
  busy: () => T,
): Promise<T> {
  if (cargoFootprintLogDir === undefined) return await run();
  const dir = `${cargoFootprintLogDir}/${HOST_DISK_RESERVATIONS_DIR}`;
  await Deno.mkdir(dir, { recursive: true });
  try {
    return await withFileLock(`${dir}/admission.lock`, run, { timeoutMs: 0 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return busy();
    throw error;
  }
}

async function publishCargoHold(
  hold: CargoBuildHold | undefined,
  reading: HeavyBuildDiskReading,
): Promise<void> {
  if (
    !hold?.held ||
    cargoFootprintLogDir === undefined ||
    !reading.trimRefused || reading.status.availableBytes === undefined
  ) return;
  const now = Date.now();
  const dir = `${cargoFootprintLogDir}/${HOST_DISK_RESERVATIONS_DIR}`;
  const reservation: HostDiskReservation = {
    holder: "worker-cargo",
    checkoutPath: hold.checkoutPath,
    id: hold.reservationPath === undefined
      ? `${workerReservationPrefix}${crypto.randomUUID()}`
      : hold.reservationPath.slice(
        hold.reservationPath.lastIndexOf("/") + 1,
        -5,
      ),
    bytes: Math.round(cargoBuildHeadroomBytes(hold.checkoutPath)),
    availableAtAdmission: Math.round(reading.status.availableBytes),
    admittedAt: now,
    // A short lease, renewed while this process lives: a crash or a cycle
    // deadline that kills the worker mid-build frees the space by itself.
    expiresAt: now + WORKER_CARGO_LEASE_MS,
  };
  hold.reservationPath = await writeHostDiskReservation(dir, reservation);
  renewCargoHold(hold, hold.reservationPath, reservation);
  try {
    await removeLapsedWorkerReservations(dir, now);
  } catch (error) {
    // Housekeeping only: readers already ignore a lapsed hold.
    createLogger().warn(
      `could not remove lapsed cargo disk holds in ${dir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * What a maintenance pass does with a repository build or test (Issue #4326).
 *
 * - `build` — run it as usual.
 * - `defer` — the host is below its floor: no build and no merge this cycle
 *   (Issue #3178).
 * - `merge-only` — the ephemeral root is still short of budget after pruning:
 *   cargo builds wait for the milestone PR's CI. Deno projects retain their
 *   normal verification. The reason names the budget verdict.
 */
export type HeavyBuildAdmission =
  | { mode: "build" }
  | { mode: "defer"; reason: string }
  | { mode: "merge-only"; reason: string };

/**
 * The one call a maintenance pass makes before it runs a repository build or
 * test in `checkoutPath`.
 *
 * With `hold` (Issue #5797) an admitted cargo build holds its headroom as
 * {@link parkInFlightBuild} does, so an agent admitted while the maintenance
 * build runs subtracts it whichever started first. A hold the caller already
 * holds is not taken again and is not dropped on refusal: the caller owns it and
 * releases it with {@link releaseCargoBuildHold} in a `finally` when the build
 * ends. Otherwise the hold is taken here and dropped if the admission refuses
 * or throws.
 *
 * @returns How the pass proceeds; see {@link HeavyBuildAdmission}
 * @throws When `hold` names a checkout other than `checkoutPath`
 */
export async function heavyBuildAdmission(
  checkoutPath: string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
  options: { creditOwnCache?: boolean; hold?: CargoBuildHold } = {},
): Promise<HeavyBuildAdmission> {
  return await withCargoAdmission(async () => {
    assertHoldForCheckout(options.hold, checkoutPath);
    if (probe === undefined) return { mode: "build" };
    const reading = await probe();
    // Issue #5797: a maintenance build holds its headroom exactly as an agent run
    // does, so an agent admitted after it subtracts that space. As in
    // parkInFlightBuild, the others' holds are read and this one is set with no
    // await between them. Only a cargo checkout holds: any other has no build to
    // reserve for.
    const hold = options.hold;
    const ownHold = hold !== undefined && !hold.held &&
        (await holdsCargoProject(checkoutPath))
      ? hold
      : undefined;
    refreshCargoBuildHold(hold);
    const others = heldByOtherCargoBuilds(checkoutPath);
    if (ownHold !== undefined) takeCargoBuildHold(ownHold);
    try {
      const admission = await admissionFromReading(
        reading,
        checkoutPath,
        deps,
        {
          creditOwnCache: options.creditOwnCache,
          otherBuildHolds: others,
        },
      );
      if (admission.mode !== "build" && ownHold !== undefined) {
        releaseCargoBuildHold(ownHold);
      }
      if (admission.mode === "build") await publishCargoHold(hold, reading);
      return admission;
    } catch (err) {
      if (ownHold !== undefined) releaseCargoBuildHold(ownHold);
      throw err;
    }
  }, () => ({ mode: "defer", reason: CARGO_ADMISSION_BUSY }));
}

async function admissionFromReading(
  reading: HeavyBuildDiskReading,
  checkoutPath: string,
  deps: EphemeralRootDeps,
  options: {
    creditOwnCache?: boolean;
    otherBuildHolds?: OtherCargoBuildHolds;
  },
): Promise<HeavyBuildAdmission> {
  // Issue #5797: a lane never lists or builds into a cache another lane is deleting.
  await awaitPendingPrunes(checkoutPath);
  const low = judgeHostDiskForBuild(reading);
  if (low !== null) return { mode: "defer", reason: low };
  // The budget is about the ephemeral root, which builds use only where the
  // runtime refuses the trim (Issue #2247).
  if (!reading.trimRefused) return { mode: "build" };
  const free = reading.status.availableBytes;
  if (reading.status.level !== "ok" || free === undefined) {
    return { mode: "build" };
  }
  if (reading.floorBytes === undefined) return { mode: "build" };
  const verdict = await enforceEphemeralCargoBudget({
    checkoutPath,
    hostFreeBytes: free - outstandingReservationBytes(reading, free),
    floorBytes: reading.floorBytes,
    creditOwnCache: options.creditOwnCache,
    otherBuildHolds: await holdsAcrossWorkers(
      checkoutPath,
      free,
      options.otherBuildHolds,
    ),
  }, deps);
  if (verdict.proceed) return { mode: "build" };
  return {
    mode: "merge-only",
    reason:
      `${verdict.detail}; cargo builds wait for CI; Deno projects keep their ` +
      `normal checks (Issue #4326)`,
  };
}

/**
 * The sentence appended when a build is parked for the host disk (Issue #4360).
 *
 * Both host-fault classifiers match it, and it is not a worker-gate marker, so
 * the issue is not charged a failed-once or a gate verdict.
 */
export const HOST_DISK_PARK_NOTE = "Parked as infrastructure (Issue #4360).";

/**
 * Host-disk park (Issue #5077); agentStarted = the agent had started, so the
 * tree holds its work. A park that stopped a running agent carries that
 * invocation's result, so its provider and usage are recorded (Issue #6070).
 */
export class HostDiskParkError extends Error {
  constructor(
    message: string,
    readonly agentStarted: boolean,
    public executionResult?: ClaudeRunResult,
  ) {
    super(message);
    this.name = "HostDiskParkError";
  }
}

/** The deferral, plus {@link HOST_DISK_PARK_NOTE}, or null when the build may run. */
export function inFlightParkReason(deferral: string | null): string | null {
  if (deferral === null) return null;
  return `${deferral} ${HOST_DISK_PARK_NOTE}`;
}

/**
 * Whether this launch must end so the host gets its space back (Issue #4360).
 *
 * Deleting files inside a volume whose trim was refused does not return host
 * blocks. Ending the launch discards the container's ephemeral layer, and the
 * launcher then either recreates the volume, if the host is still below the
 * floor, or, when it declined to recreate or a recreate it ran left the host
 * short (Issue #4498), says the missing space is elsewhere on the host (after a
 * declined recreate it adds that nothing in the worker will free it). Above the floor, or where the trim is honoured, the build is parked and the launch
 * continues: fstrim can return the blocks, and a recreate would not.
 *
 * A dip the live babysitter reservations explain ends nothing: ending the
 * launch or recreating the work volume would not return space held by the
 * babysitter's containers (Issue #5105).
 *
 * @returns The reason to end the launch, naming the floor, or null to continue.
 */
export function hostDiskLaunchStopReason(
  reading: HeavyBuildDiskReading,
): string | null {
  if (reading.status.level !== "low" || !reading.trimRefused) return null;
  if (babysitterDrivenDip(reading)) return null;
  const deferral = judgeHostDiskForBuild(reading);
  if (deferral === null) return null;
  if (reading.recreateDeclined === true) {
    const largest = reading.largestHostDirectories?.trim();
    const dirs = largest ? ` Largest host directories: ${largest}.` : "";
    return `${deferral} The launcher declined to recreate the work volume ` +
      `because the work volume does not hold the missing space; the missing ` +
      `space is elsewhere on the host (stale build caches or clones outside ` +
      `the worker volumes).${dirs} Nothing in the worker will free it until ` +
      `the host has room, so this launch ends and the ephemeral build layer ` +
      `is discarded (Issue #4498). ${HOST_DISK_PARK_NOTE}`;
  }
  if (reading.recreateUnrecovered === true) {
    const largest = reading.largestHostDirectories?.trim();
    const dirs = largest ? ` Largest host directories: ${largest}.` : "";
    return `${deferral} The launcher recreated the work volume this launch ` +
      `and it did not return the missing space; it will not recreate the ` +
      `volume again until the host's free-space reading moves (the missing ` +
      `space is elsewhere on the host).${dirs} This launch ends and the ephemeral build layer is discarded ` +
      `(Issue #4498). ${HOST_DISK_PARK_NOTE}`;
  }
  return `${deferral} The work volume trim was refused, so this launch ends ` +
    `and the ephemeral build layer is discarded; the next launch recreates ` +
    `the volume if the host is still below the floor (Issue #4360). ` +
    `${HOST_DISK_PARK_NOTE}`;
}

/**
 * Off until production turns it on. A process-global probe is how the
 * maintenance gate already reads the disk; enabling the in-flight callers
 * only in the worker process keeps a test's probe from parking another
 * test's agent (deno test runs files in parallel).
 */
let inFlightGateEnabled = false;

/** Enable or clear the in-flight host-disk gate for this process. */
export function enableInFlightHostDiskGate(enabled: boolean): void {
  inFlightGateEnabled = enabled;
}

/** Whether production has armed {@link parkInFlightBuild}. */
export function inFlightHostDiskGateEnabled(): boolean {
  return inFlightGateEnabled;
}

/**
 * Why a new build step must not start in `checkoutPath` (Issue #4360).
 *
 * A checkout with a cargo project gets the same floor and ephemeral headroom
 * as {@link heavyBuildAdmission}: a `defer` admission (host below its floor)
 * or a `merge-only` admission (short of the headroom) parks it, and the budget
 * may prune idle sibling target directories for it. A checkout with no cargo
 * project is held to the host floor only (Issue #4413): only cargo writes to
 * the ephemeral cargo root, so the budget is not consulted, nothing is pruned,
 * and its idle sibling target directories are left alone. A cargo checkout's
 * own cache counts towards the headroom (Issue #4423): a run that was admitted
 * and built is not refused a later step for the space its own build used.
 * Null when the gate
 * is not armed, no probe is registered, or the host has room.
 * Active-process watchers use {@link parkRunningBuild} instead.
 *
 * A dip below the floor that live babysitter reservations explain is waited
 * out first when the caller opts in (Issue #5105): the step polls every
 * `wait.pollMs` for up to `wait.maxWaitMs`, and only a dip that persists past
 * that, or that the reservations do not explain, parks. The default waits
 * not at all, so a caller with its own budget clock (security-fix
 * discrimination, the merge fast checks, the quality gate) parks at once as
 * before; only the agent step opts in, bounded by its finish deadline.
 *
 * With `hold` (Issue #5797) an admitted cargo build holds the headroom in this
 * process, so other lanes' admissions subtract it. The hold is taken
 * provisionally before the admission is decided, so concurrent calls cannot both
 * count the same space, and is dropped as soon as the admission refuses. A
 * concurrent admission checked in that window counts it, which errs towards
 * deferring. A hold the caller already holds is not taken again and is not
 * dropped on refusal: the caller owns it and must call
 * {@link releaseCargoBuildHold} when its run ends. Holds are re-read live after
 * the inventory and before each removal, and the admission waits for an
 * in-progress prune of its own cache (Issue #5797).
 *
 * @throws When `hold` names a checkout other than `checkoutPath`
 */
export async function parkInFlightBuild(
  checkoutPath: string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
  wait: BabysitterDipWait = NO_BABYSITTER_DIP_WAIT,
  options: { hold?: CargoBuildHold } = {},
): Promise<string | null> {
  assertHoldForCheckout(options.hold, checkoutPath);
  if (!inFlightGateEnabled) return null;
  if (probe === undefined) return null;
  let reading = await waitOutBabysitterDip(wait, await probe());
  // No cargo project: only the host floor applies, and nothing is pruned (Issue #4413).
  if (!(await holdsCargoProject(checkoutPath))) {
    // Not parkRunningBuild: a dip still explained once the wait bound has
    // passed must park a new step, though a running process rides it out.
    return inFlightParkReason(judgeHostDiskForBuild(reading));
  }
  // Issue #5797: the others' holds are read and this hold is set in one synchronous
  // block with no await between them, so a concurrent call sees it (run-to-completion).
  return await withCargoAdmission(async () => {
    if (probe !== undefined) reading = await probe();
    const others = heldByOtherCargoBuilds(checkoutPath);
    // SIMPLE-ON-PURPOSE: holds the checkout's full headroom for the agent's whole run, ignoring what its build already wrote — upgrade when lanes are deferred on hosts with more than floor + 2×headroom free
    const hold = options.hold;
    const ownHold = hold !== undefined && !hold.held ? hold : undefined;
    if (ownHold !== undefined) takeCargoBuildHold(ownHold);
    else refreshCargoBuildHold(hold);
    let admission: HeavyBuildAdmission;
    try {
      admission = await admissionFromReading(reading, checkoutPath, deps, {
        creditOwnCache: true,
        otherBuildHolds: others,
      });
      if (admission.mode === "build") await publishCargoHold(hold, reading);
    } catch (err) {
      if (ownHold !== undefined) releaseCargoBuildHold(ownHold);
      throw err;
    }
    if (admission.mode !== "build" && ownHold !== undefined) {
      releaseCargoBuildHold(ownHold);
    }
    return inFlightParkReason(
      admission.mode === "build" ? null : admission.reason,
    );
  }, () => inFlightParkReason(CARGO_ADMISSION_BUSY));
}

/**
 * A park that holds the headroom of each checkout it admits, one hold per
 * checkout path, until {@link release} is called (Issue #5797). For callers that
 * build in one or more checkouts and release in a `finally`. Parking the same
 * checkout twice takes one owner, so one release frees it.
 */
export function holdingInFlightPark(options: {
  log?: (level: "info" | "warn", line: string) => void;
  repositoryPath?: string;
} = {}): {
  park(checkoutPath: string): Promise<string | null>;
  release(): Promise<void>;
} {
  const holds = new Map<string, CargoBuildHold>();
  return {
    park(checkoutPath: string): Promise<string | null> {
      let hold = holds.get(checkoutPath);
      if (hold === undefined) {
        hold = newCargoBuildHold(checkoutPath, options.repositoryPath);
        holds.set(checkoutPath, hold);
      }
      return parkInFlightBuild(checkoutPath, undefined, undefined, { hold });
    },
    async release(): Promise<void> {
      for (const hold of holds.values()) {
        // Ad hoc callers have no durable telemetry destination.
        if (cargoFootprintLogDir === undefined) releaseCargoBuildHold(hold);
        else {await finishCargoBuildHold(
            hold,
            options.log ?? ((level, line) => console[level](line)),
          );}
      }
    },
  };
}

/** How {@link parkInFlightBuild} waits out a babysitter-driven dip (Issue #5105). */
export interface BabysitterDipWait {
  sleep(ms: number): Promise<void>;
  nowMs(): number;
  pollMs: number;
  maxWaitMs: number;
}

export const PRODUCTION_BABYSITTER_DIP_WAIT: BabysitterDipWait = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowMs: () => Date.now(),
  pollMs: 60_000,
  maxWaitMs: 20 * 60_000,
};

/** The default for {@link parkInFlightBuild}: no wait at all. */
export const NO_BABYSITTER_DIP_WAIT: BabysitterDipWait = {
  ...PRODUCTION_BABYSITTER_DIP_WAIT,
  maxWaitMs: 0,
};

/**
 * The production wait, bounded by the caller's remaining budget (Issue
 * #5105): never longer than `remainingMs`, and none when that is zero or
 * negative. Sleeps and reads the time through `clock`, so a runner given a
 * test clock waits on it.
 */
export function babysitterDipWaitWithin(
  remainingMs: number,
  clock: Pick<Clock, "now" | "sleep">,
): BabysitterDipWait {
  return {
    sleep: (ms) => clock.sleep(ms),
    nowMs: () => clock.now(),
    pollMs: PRODUCTION_BABYSITTER_DIP_WAIT.pollMs,
    maxWaitMs: Math.max(
      0,
      Math.min(PRODUCTION_BABYSITTER_DIP_WAIT.maxWaitMs, remainingMs),
    ),
  };
}

/**
 * Poll until the dip is no longer babysitter-driven, or the bound passes.
 * Takes the first reading and returns the latest; the probe is re-read only
 * after each sleep.
 */
async function waitOutBabysitterDip(
  wait: BabysitterDipWait,
  first: HeavyBuildDiskReading,
): Promise<HeavyBuildDiskReading> {
  const deadline = wait.nowMs() + wait.maxWaitMs;
  let reading = first;
  while (babysitterDrivenDip(reading) && wait.nowMs() < deadline) {
    await wait.sleep(wait.pollMs);
    if (probe === undefined) return reading;
    reading = await probe();
  }
  return reading;
}

/**
 * Why a new claim in `checkoutPath` would be parked at once, or null to claim
 * (Issue #4540).
 *
 * The claim gate opens at the host floor, but {@link parkInFlightBuild}
 * refuses a cargo checkout's agent until the floor plus the cargo headroom is
 * free. In between, every claim on a cargo repository was taken, parked and
 * released, and taken again next cycle, while work that could run waited.
 * This asks the in-flight park's own question as a dry run — the checkout's
 * own cache is credited and idle siblings count as prunable, but nothing is
 * removed at scan time. A host below its floor is left to the host-disk claim
 * gate, which already stops every claim. A checkout with no cargo project,
 * a disarmed gate or an unknown reading never defers. The scan subtracts other
 * lanes' holds (Issue #5797), so a host whose headroom is already spoken for
 * defers cargo repos locally instead of claiming and parking them.
 */
export async function cargoClaimDeferral(
  checkoutPath: string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
): Promise<string | null> {
  if (!inFlightGateEnabled || probe === undefined) return null;
  const reading = await probe();
  if (!reading.trimRefused || reading.status.level !== "ok") return null;
  const free = reading.status.availableBytes;
  if (free === undefined || reading.floorBytes === undefined) return null;
  if (!(await holdsCargoProject(checkoutPath))) return null;
  const verdict = await enforceEphemeralCargoBudget({
    checkoutPath,
    hostFreeBytes: free - outstandingReservationBytes(reading, free),
    floorBytes: reading.floorBytes,
    creditOwnCache: true,
    dryRun: true,
    otherBuildHolds: await holdsAcrossWorkers(checkoutPath, free),
  }, deps);
  return verdict.proceed ? null : verdict.detail;
}

/**
 * The repositories whose existing clone {@link cargoClaimDeferral} defers,
 * each with its reason (Issue #4540). A repository not cloned yet is left
 * claimable: its cargo-ness is unknown, and the in-flight park stays the
 * backstop.
 */
export async function cargoClaimDeferredRepos(
  repos: readonly string[],
  cloneDirFor: (repo: string) => string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
): Promise<Map<string, string>> {
  const deferred = new Map<string, string>();
  for (const repo of repos) {
    const reason = await cargoClaimDeferral(cloneDirFor(repo), deps);
    if (reason !== null) deferred.set(repo, reason);
  }
  return deferred;
}

/** Whether a cargo project sits within the searched depth of `checkoutPath` (Issue #4413). */
async function holdsCargoProject(checkoutPath: string): Promise<boolean> {
  // Unreadable checkout: no manifest, and the agent could not run there either.
  return (await findProjectManifests(checkoutPath)).some((project) =>
    project.kind === "cargo"
  );
}

/**
 * Stop an active process only at the host floor (Issue #4390).
 *
 * The full headroom is required before starting, then may be consumed:
 * re-applying it while running killed admitted builds after their first few
 * gigabytes. Poll the same live monitor without pruning other checkouts or
 * demanding another complete build's headroom. An unknown reading retains
 * the existing gate policy; a known low reading still stops the process,
 * unless live babysitter reservations explain the dip (Issue #5105): the
 * process keeps running and waits for the babysitter's space to return.
 */
export async function parkRunningBuild(): Promise<string | null> {
  if (!inFlightGateEnabled || probe === undefined) return null;
  const reading = await probe();
  if (babysitterDrivenDip(reading)) return null;
  return inFlightParkReason(judgeHostDiskForBuild(reading));
}

/**
 * Whether cargo must not run for `checkoutPath` (Issue #4326).
 *
 * True only when the host is above its floor, the runtime refuses the trim,
 * and pruning idle target directories did not cover the headroom (Issue
 * #5739: a partial prune still skips). No registered probe
 * (tests, ad hoc callers) never skips.
 */
export async function shouldSkipEphemeralCargoBuild(
  checkoutPath: string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
): Promise<boolean> {
  if (probe === undefined) return false;
  const reading = await probe();
  if (judgeHostDiskForBuild(reading) !== null) return false;
  if (!reading.trimRefused) return false;
  const free = reading.status.availableBytes;
  if (reading.status.level !== "ok" || free === undefined) return false;
  if (reading.floorBytes === undefined) return false;
  const verdict = await enforceEphemeralCargoBudget({
    checkoutPath,
    hostFreeBytes: free - outstandingReservationBytes(reading, free),
    floorBytes: reading.floorBytes,
    otherBuildHolds: await holdsAcrossWorkers(checkoutPath, free),
  }, deps);
  return verdict.skipCargoBuild;
}

/** What {@link releaseCheckoutTargetDirs} removed. */
export interface ReleasedTargetDirs {
  bytes: number;
  errors: string[];
}

/**
 * Remove every account's ephemeral target directory for one checkout, once
 * the pass that built in it has finished.
 *
 * The agent account's directory is removed as that account, because the
 * sticky root forbids the worker removing it (Issue #5105). Best-effort: a
 * directory that still cannot be removed is reported, not fatal.
 */
export async function releaseCheckoutTargetDirs(
  checkoutPath: string,
  deps: EphemeralRootDeps = productionEphemeralRootDeps,
  root: string = EPHEMERAL_CARGO_TARGET_ROOT,
): Promise<ReleasedTargetDirs> {
  const key = checkoutKey(checkoutPath, root);
  let dirs: EphemeralTargetDir[];
  try {
    dirs = await deps.listTargetDirs(root);
  } catch (err) {
    // No root yet means nothing was built there. Any other failure — a `du`
    // that timed out among them — left this checkout's dirs in place, and
    // saying so is what keeps a leak on the disk floor visible.
    if (err instanceof Deno.errors.NotFound) return { bytes: 0, errors: [] };
    return {
      bytes: 0,
      errors: [`${root}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  let bytes = 0;
  const errors: string[] = [];
  for (const dir of dirs.filter((d) => belongsTo(d.path, key))) {
    try {
      await deps.removeDir(dir.path);
      bytes += dir.bytes;
    } catch (err) {
      errors.push(
        `${dir.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { bytes, errors };
}

/** `du` of one cargo target. Long enough for a large tree, still bounded. */
const DU_TIMEOUT_MS = 2 * 60 * 1000;

/** The kB figure at the start of `du -sk` output; undefined when there is none. */
export function parseDuKilobytes(stdout: string): number | undefined {
  const kb = /^(\d+)\s/.exec(stdout)?.[1];
  return kb === undefined ? undefined : Number(kb);
}

/** One `du -sk` run. A timeout throws. */
async function runDuSk(
  path: string,
  timeoutMs: number,
): Promise<{ code: number; kb: number | undefined; stderr: string }> {
  const out = await commandOutputWithTimeout("du", {
    args: ["-sk", "--", path],
    stdout: "piped",
    stderr: "piped",
    timeoutMs,
    // Churn classification below relies on the tool's C-locale diagnostics.
    env: { LC_ALL: "C" },
  });
  return {
    code: out.code,
    kb: parseDuKilobytes(new TextDecoder().decode(out.stdout)),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

/** `du -sk` of one directory, in bytes; 0 when it cannot be measured. A timeout is a failure. */
export async function measureDirectoryBytes(
  path: string,
  timeoutMs: number = DU_TIMEOUT_MS,
): Promise<number> {
  try {
    return ((await runDuSk(path, timeoutMs)).kb ?? 0) * 1024;
  } catch (error) {
    if (isCommandTimeoutError(error)) throw error;
    return 0;
  }
}

/**
 * `du -sk` of one directory, in bytes, for a figure that must not be guessed
 * (Issue #5105). Files vanishing during a build do not invalidate the size.
 * Other non-zero exits (including unreadable subtrees) and output with no
 * size throw. A target released before measurement throws NotFound so the
 * listing can omit it, without losing the remaining targets' figures.
 */
export async function measureDirectoryBytesStrictly(
  path: string,
  timeoutMs: number = DU_TIMEOUT_MS,
  run: typeof runDuSk = runDuSk,
): Promise<number> {
  const { code, kb, stderr } = await run(path, timeoutMs).catch((error) => {
    // A missing du executable is not a missing target/root.
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`du -sk ${path} could not run: ${error.message}`);
    }
    throw error;
  });
  if (code !== 0) {
    const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
    // GNU and BSD du diagnostics, under LC_ALL=C. Only ENOENT inside this
    // measured tree is benign; mixed, external and unknown errors stay loud.
    const vanished = lines.map((line) => {
      const match =
        /^du: (?:cannot access '(.+)'|(.+)): No such file or directory$/
          .exec(line);
      return match?.[1] ?? match?.[2];
    });
    const onlyVanished = code === 1 && lines.length > 0 &&
      vanished.every((name) =>
        name !== undefined &&
        (name === path || name.startsWith(`${path}/`)) &&
        !name.split("/").includes("..")
      );
    if (!onlyVanished) {
      throw new Error(
        `du -sk ${path} exited ${code}: ${lines[0] ?? "no stderr"}`,
      );
    }
    if (vanished.includes(path)) {
      // Verify the target itself is gone. No-size output for a surviving
      // directory remains unknown, even if every diagnostic was ENOENT.
      await Deno.lstat(path);
    }
  }
  if (kb === undefined) throw new Error(`du -sk ${path} printed no size`);
  return kb * 1024;
}

/**
 * The latest write seen in a target dir: the dir itself and the `deps`
 * directories cargo adds an artefact to on every compiled crate.
 */
async function lastWriteMs(path: string): Promise<number> {
  let latest = 0;
  for (
    const sub of ["", "/debug", "/debug/deps", "/release", "/release/deps"]
  ) {
    try {
      const stat = await Deno.stat(`${path}${sub}`);
      if (stat.mtime === null) {
        throw new Error(`Cache write time unavailable: ${path}${sub}`);
      }
      latest = Math.max(latest, stat.mtime.getTime());
    } catch (error) {
      // Only a missing profile is absent; an unreadable cache is not idle.
      if (!(error instanceof Deno.errors.NotFound) || sub === "") throw error;
    }
  }
  return latest;
}

/**
 * The account that built into a target dir, when it is not the worker's.
 *
 * Keys have the shape `[safeName-]digest[-account]` (`cargoTargetDirForCheckout`
 * in `ephemeral_build_cache.ts`), so only `agent` after an 8-hex digest counts.
 * A worker-account directory (`<name>-<digest>`) returns `undefined`.
 */
export function targetDirAccount(path: string): string | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const keyed = new RegExp(`(?:^|-)[0-9a-f]{8}-${UNTRUSTED_USER}$`);
  return keyed.test(base) ? UNTRUSTED_USER : undefined;
}

/** How a target directory is removed (Issue #5105). */
export interface TargetDirRemovalDeps {
  remove: (path: string) => Promise<void>;
  removeAsAccount: (account: string, path: string) => Promise<void>;
}

/**
 * Remove a target directory, dropping to the account that built it when the
 * worker's own account is refused (Issue #5105). Any other failure, or a
 * directory with no other account, rethrows the original error.
 */
export async function removeTargetDir(
  path: string,
  deps: TargetDirRemovalDeps = productionTargetDirRemoval,
): Promise<void> {
  try {
    await deps.remove(path);
  } catch (original) {
    const account = targetDirAccount(path);
    if (!(original instanceof Deno.errors.PermissionDenied) || !account) {
      throw original;
    }
    try {
      await deps.removeAsAccount(account, path);
    } catch (fallback) {
      const fallbackMessage = fallback instanceof Error
        ? fallback.message
        : String(fallback);
      const tag = fallbackMessage.endsWith("(Issue #5105)")
        ? ""
        : " (Issue #5105)";
      throw new Error(
        `${original.message}; removing it as ${account} also failed: ` +
          `${fallbackMessage}${tag}`,
      );
    }
  }
}

/**
 * Build the as-account remover: `sudo -n -u <account> -- rm -rf -- <path>`.
 *
 * It refuses, before running anything, unless the account is the untrusted
 * one, the path is a single plain segment directly under `root` (compared as
 * strings, so `..`, `.` and non-canonical paths fail), and `root` is a real
 * directory rather than a symlink.
 */
export function targetDirRemovalAsAccount(
  options: {
    root?: string;
    run?: (argv: string[]) => Promise<{ code: number; stderr: string }>;
  } = {},
): (account: string, path: string) => Promise<void> {
  const root = options.root ?? EPHEMERAL_CARGO_TARGET_ROOT;
  const run = options.run ?? (async (argv: string[]) => {
    const out = await commandOutputWithTimeout("sudo", {
      args: argv.slice(1),
      stdout: "null",
      stderr: "piped",
      stdin: "null",
      timeoutMs: 5 * 60_000,
    });
    return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
  });
  return async (account: string, path: string) => {
    const refuse = (reason: string): never => {
      throw new Error(
        `refusing to remove ${path} as ${account}: ${reason} (Issue #5105)`,
      );
    };
    if (account !== UNTRUSTED_USER) {
      refuse(`${account} is not the ${UNTRUSTED_USER} account`);
    }
    const slash = path.lastIndexOf("/");
    if (path.slice(0, slash) !== root) {
      refuse(`its parent is not exactly ${root}`);
    }
    const base = path.slice(slash + 1);
    if (!/^[A-Za-z0-9._-]+$/.test(base) || base === "." || base === "..") {
      refuse("its name is not a plain directory name");
    }
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(root);
    } catch (error) {
      return refuse(`the root cannot be inspected: ${error}`);
    }
    if (info.isSymlink || !info.isDirectory) {
      refuse(`${root} is not a real directory`);
    }
    const argv = ["sudo", "-n", "-u", account, "--", "rm", "-rf", "--", path];
    const { code, stderr } = await run(argv);
    if (code !== 0) {
      const line = stderr.split("\n").map((l) =>
        l.trim()
      ).find((l) => l.length > 0) ?? "no stderr";
      throw new Error(
        `sudo -n -u ${account} -- rm -rf exited ${code}: ${line}`,
      );
    }
  };
}

/** The real filesystem removal, with the agent-account fallback. */
export const productionTargetDirRemoval: TargetDirRemovalDeps = {
  remove: (path) => Deno.remove(path, { recursive: true }),
  // Built per call: the import graph is cyclic through `untrusted_command_env.ts`,
  // so the root constant is not yet initialised when this module loads.
  removeAsAccount: (account, path) =>
    targetDirRemovalAsAccount()(account, path),
};

/**
 * List the target directories under `root`, each measured by `measure`.
 * A missing root rejects with `Deno.errors.NotFound`.
 */
export function listTargetDirsMeasuredBy(
  measure: (path: string) => Promise<number>,
): (root: string) => Promise<EphemeralTargetDir[]> {
  return async (root: string) => {
    const dirs: EphemeralTargetDir[] = [];
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory) continue;
      const path = `${root}/${entry.name}`;
      try {
        dirs.push({
          path,
          bytes: await measure(path),
          lastWriteMs: await lastWriteMs(path),
        });
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        // Another pass released this target between readDir and du.
      }
    }
    return dirs;
  };
}

/**
 * The listing the ephemeral-root telemetry reads (Issue #5105): a directory
 * `du` cannot read rejects, so the root is reported as unknown. Vanished
 * files keep the measured size and released directories are omitted.
 */
export const strictlyMeasuredTargetDirs = listTargetDirsMeasuredBy((path) =>
  measureDirectoryBytesStrictly(path)
);

/** The real filesystem. */
export const productionEphemeralRootDeps: EphemeralRootDeps = {
  listTargetDirs: listTargetDirsMeasuredBy((path) =>
    measureDirectoryBytes(path)
  ),
  removeDir: (path: string) => removeTargetDir(path),
  nowMs: () => Date.now(),
  lastWriteMs,
};

/**
 * The real filesystem, without the measurement (Issue #4743).
 *
 * Target directories are listed by name only: no `du` and no stat, so every
 * entry reports 0 bytes and a last write of 0. That suits a release after one
 * verifier pass, where {@link productionEphemeralRootDeps} would `du` every
 * directory under the shared root. Because nothing is measured, the bytes a
 * release reports are 0. A missing root still rejects with
 * `Deno.errors.NotFound`.
 */
export const unmeasuredEphemeralRootDeps: EphemeralRootDeps = {
  listTargetDirs: async (root: string) => {
    const dirs: EphemeralTargetDir[] = [];
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory) continue;
      dirs.push({ path: `${root}/${entry.name}`, bytes: 0, lastWriteMs: 0 });
    }
    return dirs;
  },
  removeDir: productionEphemeralRootDeps.removeDir,
  nowMs: productionEphemeralRootDeps.nowMs,
};
