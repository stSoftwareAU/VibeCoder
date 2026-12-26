/**
 * Babysitter host-disk admission (Issue #5105): a repair container starts its
 * own egress proxy, so the repair is admitted against the host floor and the
 * shared reservation ledger before any egress starts, and the queue runs one
 * repair container at a time.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  BABYSITTER_REPAIR_CONTAINER_LIMIT,
  pass,
  type RepairTask,
  runRepairs,
} from "../commands/fleet_pr_babysitter.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  type BabysitterContainerDeps,
  babysitterHasRoomForRepairs,
  babysitterHostDiskAdmission,
  checkBabysitterContainerChromium,
  runBabysitterRepairContainer,
} from "../lib/fleet_babysitter_container.ts";
import { EPHEMERAL_CARGO_HEADROOM_BYTES } from "../lib/heavy_build_gate.ts";
import { probeDiskReading } from "../lib/host_disk.ts";
import {
  BABYSITTER_LAUNCH_FOOTPRINT_BYTES,
  readLiveHostDiskReservations,
} from "../lib/host_disk_reservations.ts";
import {
  fakeContainer,
  repairDirs,
  repairHost,
  repairPlan,
  type RuntimeSpawn,
} from "./fixtures/babysitter_container_fakes_4770.ts";

const GIB = 1024 ** 3;
const NOW = 1_900_000_000_000;

async function withRepair(
  run: (
    ctx: {
      events: string[];
      spawns: RuntimeSpawn[];
      deps: Partial<BabysitterContainerDeps>;
      input: Parameters<typeof runBabysitterRepairContainer>[0];
    },
  ) => Promise<void>,
  options: { spawnFails?: boolean } = {},
): Promise<void> {
  const host = repairHost();
  const dirs = await repairDirs();
  try {
    const events: string[] = [];
    const spawns: RuntimeSpawn[] = [];
    const base = fakeContainer(spawns, { host });
    const deps: Partial<BabysitterContainerDeps> = {
      ...base,
      buildPlan: async (_baseDir, name) => ({
        ...(await repairPlan(host, name)),
        egressEnforced: true,
      }),
      startSidecar: () => {
        events.push("start-sidecar");
        return Promise.resolve();
      },
      stopSidecar: () => {
        events.push("stop-sidecar");
        return Promise.resolve([]);
      },
      startAppleEgress: () => {
        events.push("start-apple");
        return Promise.reject(new Error("apple helper must not start"));
      },
      spawn: (runtime, args, o) => {
        events.push("spawn");
        if (options.spawnFails) return Promise.reject(new Error("spawn boom"));
        return base.spawn!(runtime, args, o);
      },
      log: () => {},
    };
    await run({
      events,
      spawns,
      deps,
      input: {
        baseDir: host.baseDir,
        clone: dirs.dir,
        scratch: dirs.scratch,
        privateKeyPath: `${host.root}/app-key.pem`,
        token: "ghs_admission_token",
      },
    });
  } finally {
    await Deno.remove(dirs.root, { recursive: true });
    await Deno.remove(host.root, { recursive: true });
  }
}

Deno.test("a refused host-disk admission starts no egress and no container, and the error propagates", async () => {
  await withRepair(async ({ events, spawns, deps, input }) => {
    await assertRejects(
      () =>
        runBabysitterRepairContainer(input, {
          ...deps,
          hostDiskAdmission: () =>
            Promise.reject(
              new Error(
                "babysitter repair not started: too little (Issue #5105)",
              ),
            ),
        }),
      Error,
      "babysitter repair not started",
    );
    assertEquals(events, []);
    assertEquals(spawns.length, 0);
  });
});

Deno.test("an admitted repair releases once, after the sidecar stop", async () => {
  await withRepair(async ({ events, deps, input }) => {
    await runBabysitterRepairContainer(input, {
      ...deps,
      hostDiskAdmission: () => {
        events.push("admit");
        return Promise.resolve({
          release: () => {
            events.push("release");
            return Promise.resolve();
          },
        });
      },
    });
    assertEquals(events, [
      "admit",
      "start-sidecar",
      "spawn",
      "stop-sidecar",
      "release",
    ]);
  });
});

Deno.test("the reservation is released once, after the sidecar stop, when the spawn fails", async () => {
  await withRepair(async ({ events, deps, input }) => {
    await assertRejects(
      () =>
        runBabysitterRepairContainer(input, {
          ...deps,
          hostDiskAdmission: () =>
            Promise.resolve({
              release: () => {
                events.push("release");
                return Promise.resolve();
              },
            }),
        }),
      Error,
      "spawn boom",
    );
    assertEquals(events, ["start-sidecar", "spawn", "stop-sidecar", "release"]);
  }, { spawnFails: true });
});

/** The real admission against a temp ledger, with a fake roomy host. */
function realAdmission(dir: string, availableBytes = 200 * GIB) {
  return (
    input: { containerName: string; clone?: string; timeoutMs: number },
  ) =>
    babysitterHostDiskAdmission(input, {
      measure: () =>
        Promise.resolve({
          availableBytes,
          usedBytes: 800 * GIB - availableBytes,
          totalBytes: 800 * GIB,
        }),
      floor: () => Promise.resolve(46 * GIB),
      reservationDir: () => Promise.resolve(dir),
      log: () => {},
    });
}

for (const spawnFails of [false, true]) {
  Deno.test(
    `the real admission's reservation is live while the sidecar stops and gone afterwards (spawn ${
      spawnFails ? "fails" : "succeeds"
    })`,
    async () => {
      const dir = await Deno.makeTempDir();
      try {
        await withRepair(async ({ events, deps, input }) => {
          const liveAtStop: number[] = [];
          const run = runBabysitterRepairContainer(input, {
            ...deps,
            hostDiskAdmission: realAdmission(dir),
            stopSidecar: async () => {
              events.push("stop-sidecar");
              liveAtStop.push(
                (await readLiveHostDiskReservations(dir, Date.now())).length,
              );
              return [];
            },
          });
          if (spawnFails) {
            await assertRejects(() => run, Error, "spawn boom");
          } else {
            await run;
          }
          assertEquals(events, ["start-sidecar", "spawn", "stop-sidecar"]);
          assertEquals(liveAtStop, [1]);
          assertEquals(await readLiveHostDiskReservations(dir, Date.now()), []);
        }, { spawnFails });
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}

Deno.test("a failing release is logged and does not mask the repair's error", async () => {
  await withRepair(async ({ deps, input }) => {
    const logged: string[] = [];
    await assertRejects(
      () =>
        runBabysitterRepairContainer(input, {
          ...deps,
          log: (m) => logged.push(m),
          hostDiskAdmission: () =>
            Promise.resolve({
              release: () => Promise.reject(new Error("cannot remove")),
            }),
        }),
      Error,
      "spawn boom",
    );
    assertEquals(logged.length, 1);
    assertStringIncludes(logged[0]!, "cannot remove");
  }, { spawnFails: true });
});

function admissionDeps(
  dir: string,
  over: {
    available?: number | null;
    cargo?: boolean;
  } = {},
) {
  const available = over.available === undefined ? 200 * GIB : over.available;
  const logged: string[] = [];
  return {
    logged,
    deps: {
      measure: () =>
        Promise.resolve(
          available === null ? null : {
            availableBytes: available,
            usedBytes: 800 * GIB - available,
            totalBytes: 800 * GIB,
          },
        ),
      floor: () => Promise.resolve(46 * GIB),
      reservationDir: () => Promise.resolve(dir),
      now: () => NOW,
      holdsCargo: () => Promise.resolve(over.cargo ?? false),
      log: (m: string) => logged.push(m),
    },
  };
}

const request = (name: string) => ({
  containerName: name,
  clone: "/unused",
  timeoutMs: 90 * 60_000,
});

Deno.test("admission writes a footprint reservation for a non-cargo clone and release removes it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { deps } = admissionDeps(dir);
    const admitted = await babysitterHostDiskAdmission(
      request("vibe-babysitter-a"),
      deps,
    );
    const live = await readLiveHostDiskReservations(dir, NOW);
    assertEquals(live.length, 1);
    assertEquals(live[0]!.bytes, BABYSITTER_LAUNCH_FOOTPRINT_BYTES);
    assertEquals(live[0]!.availableAtAdmission, 200 * GIB);
    assertEquals(live[0]!.expiresAt, NOW + 100 * 60_000);
    await admitted.release();
    assertEquals(await readLiveHostDiskReservations(dir, NOW), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("admission adds the cargo headroom for a clone with a Cargo.toml, detected by the production check", async () => {
  const dir = await Deno.makeTempDir();
  const cargoClone = await Deno.makeTempDir();
  const plainClone = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${cargoClone}/Cargo.toml`,
      '[package]\nname = "x"\nversion = "0.1.0"\n',
    );
    await Deno.writeTextFile(`${plainClone}/deno.json`, "{}\n");
    // No `holdsCargo` seam: the default detection reads each clone.
    const { holdsCargo: _seam, ...deps } = admissionDeps(dir).deps;
    const cargo = await babysitterHostDiskAdmission(
      { ...request("vibe-babysitter-b"), clone: cargoClone },
      deps,
    );
    const plain = await babysitterHostDiskAdmission(
      { ...request("vibe-babysitter-b2"), clone: plainClone },
      deps,
    );
    const bytes = new Map(
      (await readLiveHostDiskReservations(dir, NOW)).map((
        r,
      ) => [r.id, r.bytes]),
    );
    assertEquals(
      bytes.get("vibe-babysitter-b"),
      BABYSITTER_LAUNCH_FOOTPRINT_BYTES + EPHEMERAL_CARGO_HEADROOM_BYTES,
    );
    assertEquals(
      bytes.get("vibe-babysitter-b2"),
      BABYSITTER_LAUNCH_FOOTPRINT_BYTES,
    );
    await cargo.release();
    await plain.release();
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cargoClone, { recursive: true });
    await Deno.remove(plainClone, { recursive: true });
  }
});

Deno.test("admission with only the ledger directory injected runs the production measure, floor and cargo check", async () => {
  const dir = await Deno.makeTempDir();
  const clone = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${clone}/deno.json`, "{}\n");
    const input = {
      containerName: "vibe-babysitter-defaults",
      clone,
      timeoutMs: 90 * 60_000,
    };
    let admitted: { release: () => Promise<void> } | undefined;
    let refusal: Error | undefined;
    try {
      admitted = await babysitterHostDiskAdmission(input, {
        reservationDir: () => Promise.resolve(dir),
      });
    } catch (error) {
      refusal = error as Error;
    }
    const measurable = (await probeDiskReading(Deno.env.get("HOME") ?? "")) !==
      null;
    const live = await readLiveHostDiskReservations(dir, Date.now());
    if (refusal !== undefined) {
      // A host already near its configured floor refuses; nothing is written.
      assert(measurable, "an unmeasurable host never refuses");
      assertStringIncludes(refusal.message, "babysitter repair not started");
      assertStringIncludes(refusal.message, "GB floor (Issue #5105)");
      assertEquals(live, []);
      return;
    }
    if (!measurable) {
      assertEquals(live, [], "an unmeasurable host admits with no file");
    } else {
      assertEquals(live.length, 1);
      assertEquals(live[0]!.id, input.containerName);
      // The clone holds no Cargo.toml, so the default check adds no headroom.
      assertEquals(live[0]!.bytes, BABYSITTER_LAUNCH_FOOTPRINT_BYTES);
      assert(live[0]!.availableAtAdmission > 0);
    }
    await admitted!.release();
    assertEquals(await readLiveHostDiskReservations(dir, Date.now()), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(clone, { recursive: true });
  }
});

Deno.test("admission refuses when a live reservation's outstanding bytes leave too little, and admits the same measurement without it", async () => {
  const control = await Deno.makeTempDir();
  const dir = await Deno.makeTempDir();
  try {
    // 70 GB free, floor 46 GB: one 16 GB request fits (70 - 16 >= 46).
    await babysitterHostDiskAdmission(
      request("vibe-babysitter-c"),
      admissionDeps(control, { available: 70 * GIB }).deps,
    );
    // An earlier repair reserved 16 GB and has consumed none yet.
    await babysitterHostDiskAdmission(
      request("vibe-babysitter-d"),
      admissionDeps(dir, { available: 70 * GIB }).deps,
    );
    const error = await assertRejects(
      () =>
        babysitterHostDiskAdmission(
          request("vibe-babysitter-e"),
          admissionDeps(dir, { available: 70 * GIB }).deps,
        ),
      Error,
      "babysitter repair not started",
    );
    assertStringIncludes(error.message, "(Issue #5105)");
    assertEquals((await readLiveHostDiskReservations(dir, NOW)).length, 1);
  } finally {
    await Deno.remove(control, { recursive: true });
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an unmeasurable host admits, writes no reservation and logs it", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { deps, logged } = admissionDeps(dir, { available: null });
    const admitted = await babysitterHostDiskAdmission(
      request("vibe-babysitter-f"),
      deps,
    );
    await admitted.release();
    assertEquals(await readLiveHostDiskReservations(dir, NOW), []);
    assertEquals(logged.length, 1);
    assertStringIncludes(logged[0]!, "could not be measured");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the production pass runs one repair container at a time when the host has no room for two", async () => {
  const root = await Deno.makeTempDir();
  const conflicting = (number: number) => ({
    state: "OPEN",
    mergedAt: null,
    number,
    title: `PR ${number}`,
    author: { login: "fleet-babysitter[bot]" },
    headRefName: `branch-${number}`,
    headRefOid: `head-${number}`,
    baseRefName: "main",
    isCrossRepository: false,
    isDraft: false,
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    reviewDecision: null,
    statusCheckRollup: [],
    labels: [],
    autoMergeRequest: null,
  });
  let started = 0;
  let running = 0;
  let peak = 0;
  const repairs = Array.from({ length: 2 }, () => ({
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  }));
  let cleaningUp = false;
  let done: Promise<void> | undefined;
  try {
    done = pass(
      true,
      "fleet-babysitter[bot]",
      {} as unknown as Parameters<typeof pass>[2],
      {
        ...buildDefaultWorkerConfig(),
        fleetPrAuthors: ["fleet-babysitter[bot]"],
        serviceAccounts: [],
        repoConfig: {},
      } as unknown as Parameters<typeof pass>[3],
      `${root}/.config.json`,
      ["org/repo"],
      undefined,
      undefined,
      {
        gh: (args) =>
          Promise.resolve(JSON.stringify(
            args[0] === "pr" && args[1] === "list"
              ? [conflicting(11), conflicting(12)]
              : [],
          )),
        tempDir: root,
        stateDir: `${root}/state`,
        hostId: "queue-host",
        mayAddRepair: () => Promise.resolve(false),
        repair: () => {
          const repair = repairs[started++];
          assert(repair, "unexpected extra repair");
          peak = Math.max(peak, ++running);
          repair.started.resolve();
          return (cleaningUp ? Promise.resolve() : repair.release.promise)
            .finally(() => running--);
        },
      },
    );
    const endedBeforeStart = done.then(() => {
      throw new Error("the pass ended before the expected repair started");
    });
    await Promise.race([repairs[0]!.started.promise, endedBeforeStart]);
    // Keep the first repair held while a competing task can finish its
    // asynchronous discovery-ledger writes (including a lock retry).
    for (let i = 0; i < 50; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    assertEquals(started, 1, "the second repair started beside the first");
    repairs[0]!.release.resolve();
    await Promise.race([repairs[1]!.started.promise, endedBeforeStart]);
    assertEquals(started, 2);
    repairs[1]!.release.resolve();
    await done;
    assertEquals(peak, 1);
  } finally {
    cleaningUp = true;
    for (const repair of repairs) repair.release.resolve();
    try {
      await done;
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});

Deno.test("runRepairs honours the limit it is given", async () => {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const task = (key: string): RepairTask => ({
    key,
    version: "v1",
    run: () => {
      started.push(key);
      return new Promise<void>((resolve) => gates.set(key, resolve));
    },
  });
  const done = runRepairs([task("a"), task("b")], 1);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assertEquals(started, ["a"]);
  gates.get("a")!();
  while (started.length < 2) await new Promise<void>((r) => queueMicrotask(r));
  assertEquals(started, ["a", "b"]);
  gates.get("b")!();
  await done;
});

const CHROMIUM_OK = {
  success: true,
  code: 0,
  stdout: "<!doctype html><html></html>",
  stderr: "",
  timedOut: false,
};

Deno.test("a refused host-disk admission starts no egress and no container for the Chromium self-check", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await withRepair(async ({ events, spawns, deps }) => {
      // 50 GiB free against the 46 GiB floor cannot take the 16 GiB footprint.
      await assertRejects(
        () =>
          checkBabysitterContainerChromium({ baseDir: "/checkout" }, {
            ...deps,
            hostDiskAdmission: realAdmission(dir, 50 * GIB),
          }),
        Error,
        "babysitter Chromium check not started",
      );
      assertEquals(events, []);
      assertEquals(spawns.length, 0);
      assertEquals(await readLiveHostDiskReservations(dir, Date.now()), []);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const spawnFails of [false, true]) {
  Deno.test(
    `the Chromium self-check's reservation is footprint only, live while the sidecar stops and gone afterwards (spawn ${
      spawnFails ? "fails" : "succeeds"
    })`,
    async () => {
      const dir = await Deno.makeTempDir();
      try {
        await withRepair(async ({ events, deps }) => {
          const liveAtStop: number[] = [];
          const bytesAtStop: number[] = [];
          const run = checkBabysitterContainerChromium(
            { baseDir: "/checkout" },
            {
              ...deps,
              spawn: spawnFails ? deps.spawn! : () => {
                events.push("spawn");
                return Promise.resolve(CHROMIUM_OK);
              },
              hostDiskAdmission: realAdmission(dir),
              stopSidecar: async () => {
                events.push("stop-sidecar");
                const live = await readLiveHostDiskReservations(
                  dir,
                  Date.now(),
                );
                liveAtStop.push(live.length);
                bytesAtStop.push(...live.map((r) => r.bytes));
                return [];
              },
            },
          );
          if (spawnFails) {
            await assertRejects(() => run, Error, "spawn boom");
          } else {
            await run;
          }
          assertEquals(events, ["start-sidecar", "spawn", "stop-sidecar"]);
          assertEquals(liveAtStop, [1]);
          // No cargo headroom: the self-check builds nothing.
          assertEquals(bytesAtStop, [BABYSITTER_LAUNCH_FOOTPRINT_BYTES]);
          assertEquals(await readLiveHostDiskReservations(dir, Date.now()), []);
        }, { spawnFails });
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    },
  );
}

// One repair counted at its largest: footprint plus cargo headroom.
const ALLOWANCE = BABYSITTER_LAUNCH_FOOTPRINT_BYTES +
  EPHEMERAL_CARGO_HEADROOM_BYTES;
const FLOOR = 46 * GIB;

Deno.test("a second repair needs room for both while the first has no reservation (Issue #6205)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const at = (available: number) =>
      babysitterHasRoomForRepairs(1, admissionDeps(dir, { available }).deps);
    assertEquals(await at(FLOOR + 2 * ALLOWANCE), true);
    assertEquals(await at(FLOOR + 2 * ALLOWANCE - 1), false);
    // The first repair's reservation now carries its share.
    await babysitterHostDiskAdmission(
      request("vibe-babysitter-g"),
      admissionDeps(dir, { available: 200 * GIB }).deps,
    );
    // It has consumed its whole reservation, so only the second is unmet.
    const left = 200 * GIB - BABYSITTER_LAUNCH_FOOTPRINT_BYTES;
    const floorFor = (room: number) => ({
      ...admissionDeps(dir, { available: left }).deps,
      floor: () => Promise.resolve(left - room),
    });
    assertEquals(
      await babysitterHasRoomForRepairs(1, floorFor(ALLOWANCE)),
      true,
    );
    assertEquals(
      await babysitterHasRoomForRepairs(1, floorFor(ALLOWANCE - 1)),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an unknown disk reading or a failed check keeps one repair at a time (Issue #6205)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const unknown = admissionDeps(dir, { available: null });
    assertEquals(await babysitterHasRoomForRepairs(1, unknown.deps), false);
    assertStringIncludes(unknown.logged[0]!, "could not be measured");
    const broken = admissionDeps(dir);
    assertEquals(
      await babysitterHasRoomForRepairs(1, {
        ...broken.deps,
        floor: () => Promise.reject(new Error("no config")),
      }),
      false,
    );
    assertStringIncludes(broken.logged[0]!, "no config");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const room of [true, false]) {
  Deno.test(`runRepairs ${room ? "adds" : "holds back"} a second repair as the disk check says, and never asks for the first (Issue #6205)`, async () => {
    const asked: number[] = [];
    let running = 0, peak = 0;
    const task = (key: string): RepairTask => ({
      key,
      version: "v1",
      run: async () => {
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
      },
    });
    await runRepairs(
      [task("a"), task("b"), task("c")],
      BABYSITTER_REPAIR_CONTAINER_LIMIT,
      undefined,
      undefined,
      (n) => {
        asked.push(n);
        return Promise.resolve(room);
      },
    );
    assertEquals(peak, room ? 2 : 1);
    assert(asked.length > 0 && asked.every((n) => n === 1), `${asked}`);
  });
}
