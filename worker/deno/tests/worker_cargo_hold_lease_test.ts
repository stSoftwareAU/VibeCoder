/** A dead worker's cargo disk hold must lapse by itself; a live one must not. */
import { assertEquals } from "@std/assert";
import {
  type HostDiskReservation,
  readLiveHostDiskReservations,
  removeLapsedWorkerReservations,
  WORKER_CARGO_LEASE_MS,
  writeHostDiskReservation,
} from "../lib/host_disk_reservations.ts";
import * as gate from "../lib/heavy_build_gate.ts";

const GB = 1024 ** 3;
const HOUR = 60 * 60_000;

function hold(
  over: Partial<HostDiskReservation> = {},
): HostDiskReservation {
  return {
    holder: "worker-cargo",
    checkoutPath: "/work/GRQ-AutoTrader",
    id: "worker-dead",
    bytes: 28 * GB,
    availableAtAdmission: 100 * GB,
    admittedAt: 1_000_000,
    // As the worker wrote it before leases.
    expiresAt: 1_000_000 + 24 * HOUR,
    ...over,
  };
}

Deno.test("a dead worker's 24-hour hold lapses with the lease, a babysitter's own expiry is untouched", async () => {
  const dir = await Deno.makeTempDir({ prefix: "cargo-lease-" });
  try {
    await writeHostDiskReservation(dir, hold());
    const babysitter = hold({ holder: "babysitter", id: "repair" });
    delete babysitter.checkoutPath;
    await writeHostDiskReservation(dir, babysitter);
    const ids = async (now: number) =>
      (await readLiveHostDiskReservations(dir, now)).map((r) => r.id).sort();
    const admitted = hold().admittedAt;
    assertEquals(await ids(admitted + WORKER_CARGO_LEASE_MS - 1), [
      "repair",
      "worker-dead",
    ]);
    assertEquals(await ids(admitted + WORKER_CARGO_LEASE_MS), ["repair"]);
    assertEquals(
      await removeLapsedWorkerReservations(
        dir,
        admitted + WORKER_CARGO_LEASE_MS,
      ),
      1,
    );
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
      "repair.json",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a live worker's hold outlasts many leases, and its release is final", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-lease-live-" });
  const checkout = `${root}/Repo`;
  await Deno.mkdir(checkout);
  await Deno.writeTextFile(
    `${checkout}/Cargo.toml`,
    '[package]\nname="fixture"\n',
  );
  const dir = `${root}/host-disk-reservations`;
  const held = gate.newCargoBuildHold(checkout);
  gate.registerHeavyBuildDiskProbe(() =>
    Promise.resolve({
      status: {
        level: "ok",
        availableBytes: 200 * GB,
        totalBytes: 460 * GB,
        source: "launch-baseline",
        detail: "200 GB free",
      },
      floorBytes: 46 * GB,
      trimRefused: true,
    }), root);
  // A clock and interval the test drives, so two hours pass at once.
  const realNow = Date.now;
  const realSetInterval = globalThis.setInterval;
  let now = realNow();
  let renew: (() => void) | undefined;
  let everyMs = 0;
  Date.now = () => now;
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    renew = callback;
    everyMs = ms;
    return realSetInterval(() => {}, 2 ** 30);
  }) as unknown as typeof setInterval;
  try {
    assertEquals(
      (await gate.heavyBuildAdmission(checkout, {
        listTargetDirs: () => Promise.resolve([]),
        removeDir: () => Promise.reject(new Error("no cache")),
        nowMs: Date.now,
      }, { hold: held })).mode,
      "build",
    );
    for (let elapsed = 0; elapsed < 2 * HOUR; elapsed += everyMs) {
      now += everyMs;
      renew!();
    }
    assertEquals((await readLiveHostDiskReservations(dir, now)).length, 1);
    gate.releaseCargoBuildHold(held);
    assertEquals(await readLiveHostDiskReservations(dir, now), []);
  } finally {
    Date.now = realNow;
    globalThis.setInterval = realSetInterval;
    gate.releaseCargoBuildHold(held);
    gate.registerHeavyBuildDiskProbe(undefined);
    await Deno.remove(root, { recursive: true });
  }
});
