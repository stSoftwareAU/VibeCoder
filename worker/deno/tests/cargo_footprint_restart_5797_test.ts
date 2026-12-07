import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import {
  CARGO_BUILD_FOOTPRINT_FILE,
  readCargoBuildFootprints,
  recordDurableCargoBuildFootprint,
} from "../lib/cargo_build_footprints.ts";
import { babysitterHostDiskAdmission, BabysitterDiskPark } from "../lib/fleet_babysitter_container.ts";
import * as gate from "../lib/heavy_build_gate.ts";
import { cargoTargetDirForCheckout } from "../lib/ephemeral_build_cache.ts";

const GB = 1024 ** 3;

Deno.test("measured cargo headroom survives a worker restart and reaches the shared-clone scan", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-restart-5797-" });
  const lane = `${root}/worktrees/lane/RustRepo`;
  const clone = `${root}/RustRepo`;
  const logDir = `${root}/logs`;
  let free = 84.5;
  const probe = async (): Promise<gate.HeavyBuildDiskReading> => ({
    status: {
      level: "ok",
      availableBytes: free * GB,
      totalBytes: 460.4 * GB,
      source: "launch-baseline",
      detail: `${free} GB free`,
    },
    floorBytes: 46 * GB,
    trimRefused: true,
  });
  const empty: gate.EphemeralRootDeps = {
    listTargetDirs: async () => [],
    removeDir: async () => { throw new Error("no cache may be removed"); },
    nowMs: () => 1_800_000_000_000,
  };
  // A fresh module has no process-local measurements, as after a restart.
  const restarted = await import("../lib/heavy_build_gate.ts?restart-5797");
  gate.enableInFlightHostDiskGate(true);
  restarted.enableInFlightHostDiskGate(true);
  try {
    for (const dir of [lane, clone]) {
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname="fixture"\n');
    }
    gate.registerHeavyBuildDiskProbe(probe, logDir);
    const recorded = await gate.recordCargoBuildFootprint(lane, {
      ...empty,
      listTargetDirs: async () => [{
        path: cargoTargetDirForCheckout(lane),
        bytes: Math.round(42.1 * GB),
        lastWriteMs: empty.nowMs(),
      }],
    });
    assertEquals(recorded.measured, true);
    restarted.registerHeavyBuildDiskProbe(probe, logDir);
    const deferred = await restarted.cargoClaimDeferral(clone, empty);
    assertStringIncludes(deferred ?? "admitted", "headroom 42.1 GB");
    free = 200;
    assertEquals(await restarted.cargoClaimDeferral(clone, empty), null);
  } finally {
    gate.enableInFlightHostDiskGate(false);
    restarted.enableInFlightHostDiskGate(false);
    gate.registerHeavyBuildDiskProbe(undefined);
    restarted.registerHeavyBuildDiskProbe(undefined);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("separate worker admissions serialise against the shared ledger and release only their own holds", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-ledger-5797-" });
  const other = await import("../lib/heavy_build_gate.ts?other-worker-5797");
  const a = `${root}/A`, b = `${root}/B`;
  const holdA = gate.newCargoBuildHold(a), holdB = other.newCargoBuildHold(b);
  let free = 84.5;
  const probe = async (): Promise<gate.HeavyBuildDiskReading> => ({
    status: { level: "ok", availableBytes: free * GB, totalBytes: 460.4 * GB, source: "launch-baseline", detail: `${free} GB free` },
    floorBytes: 46 * GB, trimRefused: true,
  });
  const noCache: gate.EphemeralRootDeps = { listTargetDirs: async () => [], removeDir: async () => { throw new Error("no cache"); }, nowMs: Date.now };
  try {
    for (const dir of [a, b]) {
      await Deno.mkdir(dir);
      await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname="fixture"\n');
    }
    gate.registerHeavyBuildDiskProbe(probe, root);
    other.registerHeavyBuildDiskProbe(probe, root);
    const results = await Promise.all([
      gate.heavyBuildAdmission(a, noCache, { hold: holdA }),
      other.heavyBuildAdmission(b, noCache, { hold: holdB }),
    ]);
    assertEquals(results.map((r) => r.mode).sort(), ["build", "merge-only"]);
    gate.releaseCargoBuildHold(holdA);
    other.releaseCargoBuildHold(holdB);
    assertEquals((await other.heavyBuildAdmission(b, noCache, { hold: holdB })).mode, "build");
    gate.releaseCargoBuildHold(holdA); // An already released owner cannot free B.
    assertEquals((await gate.heavyBuildAdmission(a, noCache, { hold: holdA })).mode, "merge-only");
    other.releaseCargoBuildHold(holdB);
    free = 200;
    assertEquals((await gate.heavyBuildAdmission(a, noCache, { hold: holdA })).mode, "build");
    assertEquals((await other.heavyBuildAdmission(b, noCache, { hold: holdB })).mode, "build");
  } finally {
    gate.releaseCargoBuildHold(holdA);
    other.releaseCargoBuildHold(holdB);
    gate.registerHeavyBuildDiskProbe(undefined);
    other.registerHeavyBuildDiskProbe(undefined);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("babysitter uses durable measured cargo headroom and shares worker reservations", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-babysitter-5797-" });
  const clone = `${root}/RustRepair`;
  const noCache: gate.EphemeralRootDeps = { listTargetDirs: async () => [], removeDir: async () => { throw new Error("no cache"); }, nowMs: Date.now };
  const hold = gate.newCargoBuildHold(clone);
  let free = 84.5;
  const deps = {
    measure: async () => ({ availableBytes: free * GB, totalBytes: 460.4 * GB }),
    floor: async () => 46 * GB,
    reservationDir: async () => `${root}/host-disk-reservations`,
    holdsCargo: async () => true,
  };
  try {
    await Deno.mkdir(clone);
    await Deno.writeTextFile(`${clone}/Cargo.toml`, '[package]\nname="fixture"\n');
    await recordDurableCargoBuildFootprint(root, { repository: "RustRepair", bytes: Math.round(42.1 * GB), measuredAt: Date.now() });
    const error = await assertRejects(() => babysitterHostDiskAdmission({ containerName: "repair-test", clone, timeoutMs: 60_000 }, deps), BabysitterDiskPark);
    assertStringIncludes(error.message, "62.4 GB request"); // 16 + 42.1 GiB in decimal GB.
    free = 200;
    const admitted = await babysitterHostDiskAdmission({ containerName: "repair-test", clone, timeoutMs: 60_000 }, deps);
    await admitted.release();
    // At 100 GiB either build fits alone; the worker plus babysitter do not.
    free = 100;
    gate.registerHeavyBuildDiskProbe(async () => ({ status: { level: "ok", availableBytes: free * GB, totalBytes: 460.4 * GB, source: "launch-baseline", detail: "host" }, floorBytes: 46 * GB, trimRefused: true, hostDiskReservations: await gate.readHostDiskReservationsForProbe(`${root}/host-disk-reservations`, Date.now(), (message) => { throw new Error(message); }) }), root);
    assertEquals((await gate.heavyBuildAdmission(clone, noCache, { hold })).mode, "build");
    await assertRejects(() => babysitterHostDiskAdmission({ containerName: "repair-test", clone, timeoutMs: 60_000 }, deps), BabysitterDiskPark, "live reservation");
    gate.releaseCargoBuildHold(hold);
    free = 110;
    const repair = await babysitterHostDiskAdmission({ containerName: "repair-test", clone, timeoutMs: 60_000 }, deps);
    try {
      const result = await gate.heavyBuildAdmission(clone, noCache, { hold });
      assertEquals(result.mode, "merge-only");
    } finally { await repair.release(); }
    assertEquals((await gate.heavyBuildAdmission(clone, noCache, { hold })).mode, "build");
  } finally {
    gate.releaseCargoBuildHold(hold);
    gate.registerHeavyBuildDiskProbe(undefined);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("durable cargo measurements keep the largest concurrent reading, ignore old keys, and reject malformed state", async () => {
  const root = await Deno.makeTempDir({ prefix: "cargo-state-5797-" });
  try {
    await Deno.writeTextFile(`${root}/cargo-build-footprints-v0.json`, "old-shape");
    assertEquals(readCargoBuildFootprints(root), []);
    await Promise.all([42, 38, 50].map((size) => recordDurableCargoBuildFootprint(root, { repository: "repo", bytes: size * GB, measuredAt: 1000 + size })));
    assertEquals(readCargoBuildFootprints(root), [{ repository: "repo", bytes: 50 * GB, measuredAt: 1050 }]);
    await Deno.writeTextFile(`${root}/${CARGO_BUILD_FOOTPRINT_FILE}`, '[{"repository":"repo","bytes":123}]');
    assertThrows(() => readCargoBuildFootprints(root), Error, "Invalid cargo build footprints");
  } finally { await Deno.remove(root, { recursive: true }); }
});
