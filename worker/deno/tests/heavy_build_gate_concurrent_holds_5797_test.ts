/**
 * Concurrent lanes hold their cargo headroom in one worker (Issue #5797).
 *
 * Two lanes in one worker process read the same host free space, so each could
 * count the same headroom. The tests replay the observed starting readings of
 * two cycles as concurrent lanes' admissions: 84.5 GB falling to 42.4 GB, and
 * 77.6 GB falling to 38.9 GB, on a 460.4 GB host with a 46.0 GB floor and 25.0
 * GB headroom (71 GB needed). This is the gap the change closes; it does not
 * claim that concurrent lanes caused those incidents, as the source of the
 * growth has not been established. An admitted cargo build now holds its
 * headroom in the worker until its agent run ends, and every other cargo
 * admission subtracts the headroom other checkouts hold, and never prunes a
 * holding checkout's cache, which becomes prunable once the hold is released.
 * A refused build's hold
 * is dropped as soon as its admission refuses, and a healthy host still admits
 * both lanes.
 *
 * Every checkout is a temp directory removed afterwards, every ephemeral root
 * is a fake, and every hold is released in a finally, so no test leaks a hold
 * into the next. Australian English spelling throughout (behaviour, colour,
 * organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { cargoTargetDirForCheckout } from "../lib/ephemeral_build_cache.ts";
import {
  type CargoBuildHold,
  cargoClaimDeferral,
  enableInFlightHostDiskGate,
  type EphemeralRootDeps,
  type EphemeralTargetDir,
  heavyBuildAdmission,
  type HeavyBuildDiskReading,
  holdingInFlightPark,
  newCargoBuildHold,
  parkInFlightBuild,
  recordCargoBuildFootprint,
  registerHeavyBuildDiskProbe,
  releaseCargoBuildHold,
  shouldSkipEphemeralCargoBuild,
} from "../lib/heavy_build_gate.ts";
import type { Logger } from "../types.ts";
import {
  agentStubGate,
  createAgentStub,
  releaseAgentStub,
} from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";

const GB = 1_073_741_824;
// The real clock: headroom counts only readings from the last week.
const NOW = Date.now();
const CARGO_TOML = '[package]\nname = "fixture"\n';
const HOLD_NOTE =
  "25.0 GB of headroom held by 1 other admitted cargo build in this worker (Issue #5797)";

/** The free space the probe reports; a test moves `gb` between calls. */
interface Host {
  gb: number;
}

/** A trim-refused reading with `freeGb` free against a 46 GB floor. */
function reading(freeGb: number): HeavyBuildDiskReading {
  const level = freeGb < 46 ? "low" : "ok";
  return {
    status: {
      level,
      availableBytes: freeGb * GB,
      totalBytes: 460 * GB,
      source: "launch-baseline",
      detail: `${freeGb} GB free, floor 46.0 GB`,
    },
    floorBytes: 46 * GB,
    trimRefused: true,
  };
}

/** A fake ephemeral root holding `dirs`; nothing is read from the real root. */
function fakeRoot(dirs: EphemeralTargetDir[]): EphemeralRootDeps {
  return {
    listTargetDirs: () => Promise.resolve(dirs),
    removeDir: () => Promise.resolve(),
    nowMs: () => NOW,
  };
}

/** The checkout's own target directory, written to just now, of `gb` GB. */
function ownTargetDir(checkout: string, gb: number): EphemeralTargetDir {
  return {
    path: cargoTargetDirForCheckout(checkout),
    bytes: gb * GB,
    lastWriteMs: NOW,
  };
}

/** Run `fn` with the in-flight gate armed and the probe reading `host.gb`. */
async function armed<T>(host: Host, fn: () => Promise<T>): Promise<T> {
  enableInFlightHostDiskGate(true);
  registerHeavyBuildDiskProbe(() => Promise.resolve(reading(host.gb)));
  try {
    return await fn();
  } finally {
    enableInFlightHostDiskGate(false);
    registerHeavyBuildDiskProbe(undefined);
  }
}

/** Every hold a test created, released by {@link withCargoCheckouts} however the test ends. */
const trackedHolds: CargoBuildHold[] = [];

/** A new hold on `checkoutPath`, tracked so no test leaks it into the next. */
function trackHold(hold: CargoBuildHold): CargoBuildHold {
  trackedHolds.push(hold);
  return hold;
}

/**
 * Run `fn` in `count` fresh temp cargo checkouts. Each one's holds are released
 * and its directory removed afterwards, however `fn` ends.
 */
async function withCargoCheckouts<T>(
  count: number,
  fn: (dirs: string[]) => Promise<T>,
): Promise<T> {
  const dirs: string[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const dir = await Deno.makeTempDir({ prefix: "concurrent-5797-" });
      dirs.push(dir);
      await Deno.writeTextFile(`${dir}/Cargo.toml`, CARGO_TOML);
    }
    return await fn(dirs);
  } finally {
    for (const hold of trackedHolds.splice(0)) releaseCargoBuildHold(hold);
    for (const dir of dirs) {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/**
 * Yield one zero-delay macrotask, so every promise job already queued runs first.
 * It waits on no wall-clock time; it only drains microtasks.
 */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

Deno.test("concurrent holds - a second lane is refused against the first lane's admitted headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      // Positive control: once the first lane's run ends, the same reading admits.
      releaseCargoBuildHold(holdA);
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("concurrent holds - a lane's own cache credit does not cover another lane's held headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 77.6 };
    return armed(host, async () => {
      const root = fakeRoot([ownTargetDir(laneB, 10)]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      // 70.2 + 10 GB of its own cache would admit alone; A's 25 GB hold refuses it.
      host.gb = 70.2;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      releaseCargoBuildHold(holdA);
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      // Lane A's 15 GB cache was last written 30 minutes ago: idle by age alone.
      const laneACache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneA),
        bytes: 15 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      const removed: string[] = [];
      const root: EphemeralRootDeps = {
        ...fakeRoot([laneACache]),
        removeDir: (path) => {
          removed.push(path);
          return Promise.resolve();
        },
      };
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      // 83.0 − 25.0 held = 58.0 GB, 13 GB short of 71: pruning A's cache would cover it.
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      assertStringIncludes(parked, "held sibling caches 15.0 GB");
      assertEquals(removed, []);
      // Positive control: once A's run ends, its idle cache is prunable again.
      releaseCargoBuildHold(holdA);
      host.gb = 60;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
      assertEquals(removed, [laneACache.path]);
    });
  });
});

Deno.test("concurrent holds - a healthy host admits both lanes while the first holds its headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      // 190 − 25 = 165 ≥ 71 GB needed.
      host.gb = 190;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("concurrent holds - two lanes started together at 84.5 GB admit exactly one (Issue #5797)", async () => {
  await withCargoCheckouts(
    2,
    (dirs) =>
      armed({ gb: 84.5 }, async () => {
        const [laneA, laneB] = dirs as [string, string];
        const holdA = trackHold(newCargoBuildHold(laneA));
        const holdB = trackHold(newCargoBuildHold(laneB));
        const root = fakeRoot([]);
        // Each call reserves its hold after its probe and project awaits, in the same
        // synchronous block that reads the other holds, and before its admission's await.
        const results = await Promise.all([
          parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
          parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        ]);
        assertEquals(results.filter((r) => r === null).length, 1);
        const parked = results.find((r): r is string => r !== null);
        if (parked === undefined) throw new Error("expected one lane parked");
        assertStringIncludes(parked, HOLD_NOTE);
      }),
  );
});

Deno.test("concurrent holds - a refused lane holds nothing, so a third lane counts one other build (Issue #5797)", async () => {
  await withCargoCheckouts(3, (dirs) => {
    const [laneA, laneB, laneC] = dirs as [string, string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const holdC = trackHold(newCargoBuildHold(laneC));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      host.gb = 83;
      const second = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (second === null) throw new Error("expected the second lane parked");
      const third = await parkInFlightBuild(laneC, root, undefined, {
        hold: holdC,
      });
      if (third === null) throw new Error("expected the third lane parked");
      assertStringIncludes(
        third,
        "held by 1 other admitted cargo build in this worker",
      );
      assert(!third.includes("held by 2 other"));
    });
  });
});

Deno.test("concurrent holds - the claim scan defers a cargo repo while another lane's headroom is held (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, cloneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      host.gb = 83;
      const deferred = await cargoClaimDeferral(cloneB, root);
      if (deferred === null) throw new Error("expected the claim deferred");
      assertStringIncludes(deferred, "Issue #5797");
      releaseCargoBuildHold(holdA);
      assertEquals(await cargoClaimDeferral(cloneB, root), null);
    });
  });
});

Deno.test("concurrent holds - a call without a hold takes none (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(await parkInFlightBuild(laneA, root), null);
      host.gb = 83;
      assertEquals(await parkInFlightBuild(laneB, root), null);
    });
  });
});

Deno.test("concurrent holds - the maintenance admission is merge-only while another lane's headroom is held (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      host.gb = 83;
      const admission = await heavyBuildAdmission(laneB, root);
      if (admission.mode !== "merge-only") {
        throw new Error(`expected merge-only, got ${admission.mode}`);
      }
      assertStringIncludes(admission.reason, HOLD_NOTE);
      releaseCargoBuildHold(holdA);
      assertEquals((await heavyBuildAdmission(laneB, root)).mode, "build");
    });
  });
});

Deno.test("concurrent holds - the merge gate skips the cargo build while another lane's headroom is held (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      host.gb = 83;
      assertEquals(await shouldSkipEphemeralCargoBuild(laneB, root), true);
      releaseCargoBuildHold(holdA);
      assertEquals(await shouldSkipEphemeralCargoBuild(laneB, root), false);
    });
  });
});

Deno.test({
  name:
    "concurrent holds - runClaudeWithTimeout holds its headroom while the run is live and releases it on return (Issue #5797)",
  ignore: Deno.build.os === "windows",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const clock = fakeClock();
    const ready = Promise.withResolvers<void>();
    const infos: string[] = [];
    const logger = {
      info: (message: string) => infos.push(message),
      warn: (message: string) => infos.push(message),
      error: () => {},
      debug: () => {},
      security: () => {},
      skipReason: () => {},
      timing: () => {},
      scanSummary: () => {},
      workerSummary: () => {},
    } as Logger;
    const host: Host = { gb: 84.5 };
    const stub = await createAgentStub(
      `printf '%s\\n' '{"type":"result","result":"working"}'\n` +
        agentStubGate() + "exit 0\n",
    );
    // The agent runs in a cargo checkout, so its admission holds headroom.
    await Deno.writeTextFile(`${stub.dir}/Cargo.toml`, CARGO_TOML);
    let run: ReturnType<typeof runClaudeWithTimeout> | undefined;
    try {
      await withCargoCheckouts(1, (dirs) =>
        armed(host, async () => {
          const [other] = dirs as [string];
          const root = fakeRoot([]);
          run = runClaudeWithTimeout({
            prompt: "test",
            cwd: stub.dir,
            agentBinaryPath: stub.path,
            buildFootprintDeps: fakeRoot([ownTargetDir(stub.dir, 30)]),
            clock,
            logger,
            timeoutSeconds: 3600,
            killAfterSeconds: 1,
            hostDiskPollMs: 30_000,
            progressIntervalMs: 86_400_000,
            descendantSnapshotIntervalMs: 86_400_000,
            onActivity: () => ready.resolve(),
          });
          await ready.promise;
          // While the run is live its admitted headroom is held: another lane at 83 GB is refused.
          host.gb = 83;
          const during = await parkInFlightBuild(other, root);
          if (during === null) {
            throw new Error("expected the other lane parked");
          }
          assertStringIncludes(during, HOLD_NOTE);
          await releaseAgentStub(stub);
          const result = await run;
          assert(result.ok);
          assertEquals(result.value.exitCode, 0);
          // Once the run has returned, the hold is released and the lane is admitted.
          assertEquals(await parkInFlightBuild(other, root), null);
          // The run's end measured the cache its build left (Issue #5797).
          assert(
            infos.some((line) =>
              line.includes(
                `cargo build in ${stub.dir} left 30.0 GB in its target cache`,
              )
            ),
            JSON.stringify(infos),
          );
        }));
    } finally {
      await releaseAgentStub(stub);
      await run;
      await stub.dispose();
    }
  },
});

Deno.test("concurrent holds - a hold taken while maintenance lists the cache root protects that lane's cache and defers maintenance (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 60 };
    return armed(host, async () => {
      // Lane B's 15 GB cache was last written 30 minutes ago: idle by age alone.
      const laneBCache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneB),
        bytes: 15 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      const removed: string[] = [];
      const listingStarted = Promise.withResolvers<void>();
      const listingGate = Promise.withResolvers<void>();
      let listings = 0;
      const root: EphemeralRootDeps = {
        // Only maintenance's first listing is held open; later listings resolve at once.
        listTargetDirs: async () => {
          listings += 1;
          if (listings === 1) {
            listingStarted.resolve();
            await listingGate.promise;
          }
          return [laneBCache];
        },
        removeDir: (path) => {
          removed.push(path);
          return Promise.resolve();
        },
        nowMs: () => NOW,
      };
      try {
        const maintenance = heavyBuildAdmission(laneA, root);
        await listingStarted.promise;
        // Lane B is admitted on its own cache credit while maintenance's listing is open.
        assertEquals(
          await parkInFlightBuild(laneB, root, undefined, {
            hold: holdB,
          }),
          null,
        );
        listingGate.resolve();
        const admission = await maintenance;
        // Lane B's hold is live when maintenance resumes: its cache is held, not pruned.
        assertEquals(removed, []);
        if (admission.mode !== "merge-only") {
          throw new Error(`expected merge-only, got ${admission.mode}`);
        }
        assertStringIncludes(admission.reason, "held sibling caches 15.0 GB");
        assertStringIncludes(
          admission.reason,
          "25.0 GB of headroom held by 1 admitted cargo build that started during this check (Issue #5797)",
        );
        // Positive control: once lane B's run ends, its idle cache is prunable again.
        releaseCargoBuildHold(holdB);
        const fresh = await heavyBuildAdmission(laneA, root);
        assertEquals(removed, [laneBCache.path]);
        assertEquals(fresh.mode, "build");
      } finally {
        listingGate.resolve();
      }
    });
  });
});

Deno.test("concurrent holds - a lane's admission waits for an in-progress removal of its own cache before listing it (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 60 };
    return armed(host, async () => {
      // Lane B's 15 GB cache was last written 30 minutes ago: idle by age alone.
      const laneBCache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneB),
        bytes: 15 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      const removed: string[] = [];
      const removalStarted = Promise.withResolvers<void>();
      const removalGate = Promise.withResolvers<void>();
      const laneBProbed = Promise.withResolvers<void>();
      let probes = 0;
      const root: EphemeralRootDeps = {
        listTargetDirs: () =>
          Promise.resolve(
            [laneBCache].filter((d) => !removed.includes(d.path)),
          ),
        removeDir: async (path) => {
          removalStarted.resolve();
          await removalGate.promise;
          removed.push(path);
        },
        nowMs: () => NOW,
      };
      // The first probe is maintenance's; the second is lane B's.
      registerHeavyBuildDiskProbe(() => {
        probes += 1;
        if (probes === 2) laneBProbed.resolve();
        return Promise.resolve(reading(host.gb));
      });
      try {
        // Maintenance lists, then starts removing lane B's idle cache, and that removal stays open.
        const maintenance = heavyBuildAdmission(laneA, root);
        await removalStarted.promise;
        let laneBSettled = false;
        const admitB = heavyBuildAdmission(laneB, root).then((admission) => {
          laneBSettled = true;
          return admission;
        });
        await laneBProbed.promise;
        await nextTurn();
        // Lane B is not admitted against a cache that is being removed: it waits.
        assertEquals(laneBSettled, false);
        removalGate.resolve();
        const admissionB = await admitB;
        const admissionA = await maintenance;
        assertEquals(removed, [laneBCache.path]);
        assertEquals(admissionA.mode, "build");
        // Lane B listed after the removal: its cache is gone and 11 GB is still short.
        assertEquals(admissionB.mode, "merge-only");
      } finally {
        removalGate.resolve();
        registerHeavyBuildDiskProbe(() => Promise.resolve(reading(host.gb)));
      }
    });
  });
});

Deno.test("concurrent holds - a re-check before each removal keeps a lane's cache that took a hold during the check (Issue #5797)", async () => {
  await withCargoCheckouts(3, (dirs) => {
    const [laneA, laneB, laneC] = dirs as [string, string, string];
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 50 };
    return armed(host, async () => {
      // Both siblings were last written 30 minutes ago: idle by age alone. Lane C's
      // 20 GB is larger, so it is pruned first.
      const laneCCache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneC),
        bytes: 20 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      const laneBCache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneB),
        bytes: 15 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      let listed: EphemeralTargetDir[] = [laneCCache, laneBCache];
      const removed: string[] = [];
      const removalStarted = Promise.withResolvers<void>();
      const removalGate = Promise.withResolvers<void>();
      const root: EphemeralRootDeps = {
        listTargetDirs: () => Promise.resolve(listed),
        removeDir: async (path) => {
          if (path === laneCCache.path) {
            removalStarted.resolve();
            await removalGate.promise;
          }
          removed.push(path);
        },
        nowMs: () => NOW,
      };
      try {
        // Maintenance needs 71 GB and has 50: 21 GB short. It starts removing lane C's cache.
        const maintenance = heavyBuildAdmission(laneA, root);
        await removalStarted.promise;
        // At 200 GB lane B is within budget without listing, so it takes its hold unpruned.
        host.gb = 200;
        assertEquals(
          await parkInFlightBuild(laneB, root, undefined, {
            hold: holdB,
          }),
          null,
        );
        // Lane B now holds 25 GB while maintenance's removal of lane C is still open.
        host.gb = 50;
        removalGate.resolve();
        const admission = await maintenance;
        // Lane B's hold is taken after the snapshot, so the re-check before its removal
        // skips its cache: only lane C's is removed, and the shortfall is still open.
        assertEquals(removed, [laneCCache.path]);
        if (admission.mode !== "merge-only") {
          throw new Error(`expected merge-only, got ${admission.mode}`);
        }
        assertStringIncludes(
          admission.reason,
          "25.0 GB of headroom held by 1 admitted cargo build that started during this check (Issue #5797)",
        );
        // Positive control: once lane B's run ends and only its cache is listed, the
        // same 60 GB reading removes it and admits lane A.
        releaseCargoBuildHold(holdB);
        removed.length = 0;
        listed = [laneBCache];
        host.gb = 60;
        const fresh = await heavyBuildAdmission(laneA, root);
        assertEquals(removed, [laneBCache.path]);
        assertEquals(fresh.mode, "build");
      } finally {
        removalGate.resolve();
      }
    });
  });
});

/**
 * Replay one incident's free-space readings as concurrent lanes (Issue #5797).
 * Lane A is admitted at the first reading and holds its headroom. Every later
 * reading refuses lane B's repeat start. From 46 GB up the park names the hold
 * and the claim scan defers the cargo repository locally. Below the floor the
 * park gives the host-disk floor reason, and the claim scan returns null: a host
 * below its floor is left to the host-disk claim gate. A final positive control
 * releases lane A's hold and admits lane B at the first reading.
 */
async function replayCycle(
  readings: readonly [number, ...number[]],
): Promise<void> {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const [first] = readings;
    const host: Host = { gb: first };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { hold: holdA }),
        null,
      );
      for (const freeGb of readings.slice(1)) {
        host.gb = freeGb;
        const parked = await parkInFlightBuild(laneB, root, undefined, {
          hold: holdB,
        });
        assert(parked !== null, `expected lane B parked at ${freeGb} GB`);
        const deferral = await cargoClaimDeferral(laneB, root);
        if (freeGb < 46) {
          assertStringIncludes(parked, "host disk below its floor");
          assertEquals(deferral, null);
        } else {
          assertStringIncludes(parked, HOLD_NOTE);
          assert(
            deferral !== null,
            `expected the claim deferred at ${freeGb} GB`,
          );
        }
      }
      // Positive control: lane A's run ends, and the first reading admits lane B.
      releaseCargoBuildHold(holdA);
      host.gb = first;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
}

Deno.test("concurrent holds - replaying the 84.5 → 42.4 GB cycle refuses every repeat cargo start while the first holds its headroom (Issue #5797)", async () => {
  await replayCycle([84.5, 83.0, 79.9, 59.7, 71.0, 56.5, 42.4]);
});

Deno.test("concurrent holds - replaying the 77.6 → 38.9 GB cycle refuses every repeat cargo start while the first holds its headroom (Issue #5797)", async () => {
  await replayCycle([77.6, 70.2, 62.4, 62.1, 61.1, 38.9]);
});

/**
 * Replay one incident as a single lane whose own build left the whole drop in
 * its target cache (Issue #5797). This is a scenario, not the incidents'
 * established cause. The first start is admitted on the default headroom; when
 * its run ends the cache is measured, and once the target release has emptied
 * it, a repeat start on the same space is refused and the claim scan defers the
 * repository locally. A positive control admits the repeat on a healthy host.
 */
async function replaySingleLaneGrowth(
  firstGb: number,
  lastGb: number,
): Promise<void> {
  const grownGb = Math.round((firstGb - lastGb) * 10) / 10;
  await withCargoCheckouts(1, (dirs) => {
    const [lane] = dirs as [string];
    const holdLane = trackHold(newCargoBuildHold(lane));
    const host: Host = { gb: firstGb };
    return armed(host, async () => {
      const empty = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(lane, empty, undefined, { hold: holdLane }),
        null,
      );
      host.gb = lastGb;
      assert(releaseCargoBuildHold(holdLane));
      // Another checkout's 40 GB cache is not this lane's footprint.
      const footprint = await recordCargoBuildFootprint(
        lane,
        fakeRoot([
          ownTargetDir(lane, grownGb),
          ownTargetDir(`${lane}-other-checkout`, 40),
        ]),
      );
      assert(footprint.measured);
      const logged = footprint.line;
      assertStringIncludes(logged, `left ${grownGb.toFixed(1)} GB`);
      assertStringIncludes(
        logged,
        `next admission needs ${grownGb.toFixed(1)} GB of headroom`,
      );
      // The target release emptied the cache; the host is back where it began.
      host.gb = firstGb;
      const repeat = await parkInFlightBuild(lane, empty, undefined, {
        hold: holdLane,
      });
      assert(repeat !== null, `expected the repeat start refused`);
      assertStringIncludes(
        repeat,
        `headroom ${grownGb.toFixed(1)} GB (measured`,
      );
      const deferral = await cargoClaimDeferral(lane, empty);
      assert(deferral !== null, "expected the claim deferred locally");
      // A refused start holds nothing.
      assertEquals(releaseCargoBuildHold(holdLane), false);
      // Positive control: a healthy host still admits the repeat.
      host.gb = 200;
      assertEquals(
        await parkInFlightBuild(lane, empty, undefined, { hold: holdLane }),
        null,
      );
    });
  });
}

Deno.test("measured footprint - a lane whose build left 42.1 GB (84.5 → 42.4 GB) is not started again on 84.5 GB (Issue #5797)", async () => {
  await replaySingleLaneGrowth(84.5, 42.4);
});

Deno.test("measured footprint - a lane whose build left 38.7 GB (77.6 → 38.9 GB) is not started again on 77.6 GB (Issue #5797)", async () => {
  await replaySingleLaneGrowth(77.6, 38.9);
});

Deno.test("measured footprint - an incremental step whose cache is still there is admitted (Issue #5797)", async () => {
  await withCargoCheckouts(1, (dirs) => {
    const [lane] = dirs as [string];
    // Short of 46 + 42.1 − 25 = 63.1 GB, so a credit still capped at 25 GB would refuse it.
    const host: Host = { gb: 60 };
    return armed(host, async () => {
      const cached = fakeRoot([ownTargetDir(lane, 42.1)]);
      await recordCargoBuildFootprint(lane, cached);
      // The 42.1 GB already in the checkout's cache counts towards its headroom.
      assertEquals(await parkInFlightBuild(lane, cached), null);
    });
  });
});

Deno.test("measured footprint - an unreadable cache root is reported unavailable, not 0 GB, and leaves the headroom (Issue #5797)", async () => {
  await withCargoCheckouts(1, (dirs) => {
    const [lane] = dirs as [string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      await recordCargoBuildFootprint(
        lane,
        fakeRoot([ownTargetDir(lane, 42.1)]),
      );
      const footprint = await recordCargoBuildFootprint(lane, {
        ...fakeRoot([]),
        listTargetDirs: () => Promise.reject(new Error("du timed out")),
      });
      assertEquals(footprint.measured, false);
      assertStringIncludes(footprint.line, "unavailable");
      assertStringIncludes(footprint.line, "du timed out");
      assertStringIncludes(footprint.line, "headroom stays 42.1 GB");
      assert(!footprint.line.includes("0.0 GB"), footprint.line);
      // The measured headroom survives the failed read: a repeat start is still refused.
      assert((await parkInFlightBuild(lane, fakeRoot([]))) !== null);
    });
  });
});

Deno.test("measured footprint - a smaller later measurement keeps the larger headroom (Issue #5797)", async () => {
  await withCargoCheckouts(1, (dirs) => {
    const [lane] = dirs as [string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      await recordCargoBuildFootprint(
        lane,
        fakeRoot([ownTargetDir(lane, 42.1)]),
      );
      const { line } = await recordCargoBuildFootprint(
        lane,
        fakeRoot([ownTargetDir(lane, 3)]),
      );
      assertStringIncludes(line, "next admission needs 42.1 GB of headroom");
      assert((await parkInFlightBuild(lane, fakeRoot([]))) !== null);
    });
  });
});

Deno.test("measured footprint - another lane subtracts the measured headroom a lane holds (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      await recordCargoBuildFootprint(
        laneA,
        fakeRoot([ownTargetDir(laneA, 42.1)]),
      );
      const empty = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, empty, undefined, {
          hold: holdA,
        }),
        null,
      );
      // 46 floor + 25 headroom + 42.1 held = 113.1 GB needed.
      host.gb = 110;
      const parked = await parkInFlightBuild(laneB, empty);
      assert(parked !== null, "expected lane B parked at 110 GB");
      assertStringIncludes(parked, "42.1 GB of headroom held by 1 other");
      host.gb = 114;
      assertEquals(await parkInFlightBuild(laneB, empty), null);
    });
  });
});

Deno.test("measured footprint - a cache root that does not exist yet measures 0 GB and keeps the default headroom (Issue #5797)", async () => {
  await withCargoCheckouts(1, async (dirs) => {
    const [lane] = dirs as [string];
    const footprint = await recordCargoBuildFootprint(lane, {
      ...fakeRoot([]),
      listTargetDirs: () => Promise.reject(new Deno.errors.NotFound("absent")),
    });
    assert(footprint.measured);
    assertStringIncludes(footprint.line, "left 0.0 GB");
    assertStringIncludes(footprint.line, "needs 25.0 GB of headroom");
  });
});

/**
 * A shared clone and a lane worktree of one repository, as production lays them
 * out: `<work>/<repo>` and `<work>/worktrees/<lane>/<repo>`. Both hold a cargo
 * project; the work directory is removed afterwards and every hold released.
 */
async function withCloneAndLane<T>(
  fn: (paths: { clone: string; lane: string }) => Promise<T>,
): Promise<T> {
  const work = await Deno.makeTempDir({ prefix: "clone-lane-5797-" });
  const repo = work.slice(work.lastIndexOf("/") + 1);
  const clone = `${work}/${repo}`;
  const holdClone = trackHold(newCargoBuildHold(clone));
  const lane = `${work}/worktrees/lane-1/${repo}`;
  const holdLane = trackHold(newCargoBuildHold(lane));
  try {
    for (const dir of [clone, lane]) {
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(`${dir}/Cargo.toml`, CARGO_TOML);
    }
    return await fn({ clone, lane });
  } finally {
    releaseCargoBuildHold(holdClone);
    releaseCargoBuildHold(holdLane);
    await Deno.remove(work, { recursive: true });
  }
}

Deno.test("measured footprint - the claim scan on the shared clone defers a repository whose lane build left 42.1 GB, though the lane's cache is gone (Issue #5797)", async () => {
  await withCloneAndLane(({ clone, lane }) => {
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const empty = fakeRoot([]);
      // Control: before any measurement the healthy 84.5 GB host is claimable.
      assertEquals(await cargoClaimDeferral(clone, empty), null);
      // The lane's build is measured at 42.1 GB, then its cache is released.
      await recordCargoBuildFootprint(
        lane,
        fakeRoot([ownTargetDir(lane, 42.1)]),
      );
      // The scan reads the shared clone, never the lane: it still defers locally.
      const reason = await cargoClaimDeferral(clone, empty);
      assert(reason !== null, "expected the scan to defer the clone");
      assertStringIncludes(
        reason,
        "measured target-cache high water; age 0 min; current growth unmeasured",
      );
      // The lane's own start is refused for the same reason, so the two agree.
      assert((await parkInFlightBuild(lane, empty)) !== null);
      // Healthy-host control: with room for the measured footprint it is claimable.
      host.gb = 200;
      assertEquals(await cargoClaimDeferral(clone, empty), null);
      assertEquals(await parkInFlightBuild(lane, empty), null);
    });
  });
});

Deno.test("measured footprint - one repository's footprint does not defer another repository (Issue #5797)", async () => {
  await withCloneAndLane(({ lane }) =>
    withCargoCheckouts(1, (dirs) => {
      const [other] = dirs as [string];
      const host: Host = { gb: 84.5 };
      return armed(host, async () => {
        await recordCargoBuildFootprint(
          lane,
          fakeRoot([ownTargetDir(lane, 42.1)]),
        );
        assertEquals(await cargoClaimDeferral(other, fakeRoot([])), null);
      });
    })
  );
});

Deno.test("maintenance hold - an agent started after an admitted maintenance build counts its headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, agent] = dirs as [string, string];
    const holdAgent = trackHold(newCargoBuildHold(agent));
    const holdMaintenance = trackHold(newCargoBuildHold(maintenance));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const empty = fakeRoot([]);
      const admission = await heavyBuildAdmission(maintenance, empty, {
        hold: holdMaintenance,
      });
      assertEquals(admission.mode, "build");
      // 83 GB less the maintenance build's 25 GB is short of the 71 GB needed.
      host.gb = 83;
      const parked = await parkInFlightBuild(agent, empty, undefined, {
        hold: holdAgent,
      });
      assert(parked !== null, "expected the agent refused at 83 GB");
      assertStringIncludes(parked, HOLD_NOTE);
      // Its completion releases the reservation, and the agent is then admitted.
      assert(releaseCargoBuildHold(holdMaintenance));
      assertEquals(
        await parkInFlightBuild(agent, empty, undefined, {
          hold: holdAgent,
        }),
        null,
      );
    });
  });
});

Deno.test("maintenance hold - a healthy host admits maintenance and an agent together (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, agent] = dirs as [string, string];
    const holdAgent = trackHold(newCargoBuildHold(agent));
    const holdMaintenance = trackHold(newCargoBuildHold(maintenance));
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      const empty = fakeRoot([]);
      assertEquals(
        (await heavyBuildAdmission(maintenance, empty, {
          hold: holdMaintenance,
        }))
          .mode,
        "build",
      );
      assertEquals(
        await parkInFlightBuild(agent, empty, undefined, {
          hold: holdAgent,
        }),
        null,
      );
    });
  });
});

Deno.test("maintenance hold - a refused maintenance admission and a non-cargo checkout hold nothing (Issue #5797)", async () => {
  await withCargoCheckouts(2, async (dirs) => {
    const [maintenance, agent] = dirs as [string, string];
    const holdAgent = trackHold(newCargoBuildHold(agent));
    const holdMaintenance = trackHold(newCargoBuildHold(maintenance));
    const plain = await Deno.makeTempDir({ prefix: "plain-5797-" });
    const holdPlain = trackHold(newCargoBuildHold(plain));
    try {
      const host: Host = { gb: 60 };
      await armed(host, async () => {
        const empty = fakeRoot([]);
        // 60 GB is short of 71 GB with nothing to prune: refused, so no hold remains.
        const refused = await heavyBuildAdmission(maintenance, empty, {
          hold: holdMaintenance,
        });
        assertEquals(refused.mode, "merge-only");
        assertEquals(releaseCargoBuildHold(holdMaintenance), false);
        // A checkout with no cargo project has no build to reserve for.
        host.gb = 200;
        assertEquals(
          (await heavyBuildAdmission(plain, empty, { hold: holdPlain }))
            .mode,
          "build",
        );
        assertEquals(releaseCargoBuildHold(holdPlain), false);
        // Neither held anything, so an agent counts no other build at 80 GB.
        host.gb = 80;
        assertEquals(
          await parkInFlightBuild(agent, empty, undefined, {
            hold: holdAgent,
          }),
          null,
        );
      });
    } finally {
      await Deno.remove(plain, { recursive: true });
    }
  });
});

Deno.test("nested owner - a nested run keeps the outer maintenance hold when it releases its own (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, laneB] = dirs as [string, string];
    const outer = trackHold(newCargoBuildHold(maintenance));
    const inner = trackHold(newCargoBuildHold(maintenance));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      // The maintenance pass admits its build at 84.5 GB and holds the headroom.
      assertEquals(
        (await heavyBuildAdmission(maintenance, root, { hold: outer })).mode,
        "build",
      );
      // A nested agent run in the same checkout takes its own hold and is admitted.
      assertEquals(
        await parkInFlightBuild(maintenance, root, undefined, { hold: inner }),
        null,
      );
      // The nested run ends: only its own claim is released.
      assertEquals(releaseCargoBuildHold(inner), true);
      // Lane B is still refused at 83 GB while the maintenance hold stands.
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (parked === null) throw new Error("expected lane B parked");
      assertStringIncludes(parked, HOLD_NOTE);
      // The maintenance pass ends: lane B is admitted.
      assert(releaseCargoBuildHold(outer));
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("nested owner - a healthy host admits a competing lane while the maintenance hold stands (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, laneB] = dirs as [string, string];
    const outer = trackHold(newCargoBuildHold(maintenance));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        (await heavyBuildAdmission(maintenance, root, { hold: outer })).mode,
        "build",
      );
      // 190 − 25 = 165 ≥ 71 GB needed: both lanes are admitted while both hold.
      host.gb = 190;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
      assert(outer.held && holdB.held);
    });
  });
});

Deno.test("nested owner - a hold that never held releases nothing and frees no other owner's hold (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, laneB] = dirs as [string, string];
    const outer = trackHold(newCargoBuildHold(maintenance));
    const unused = trackHold(newCargoBuildHold(maintenance));
    const refused = trackHold(newCargoBuildHold(laneB));
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        (await heavyBuildAdmission(maintenance, root, { hold: outer })).mode,
        "build",
      );
      // A hold that never took headroom releases nothing.
      assertEquals(releaseCargoBuildHold(unused), false);
      // Lane B's refused admission drops its own hold, so releasing it returns false.
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        hold: refused,
      });
      if (parked === null) throw new Error("expected lane B parked");
      assertStringIncludes(parked, HOLD_NOTE);
      assertEquals(refused.held, false);
      assertEquals(releaseCargoBuildHold(refused), false);
      // The maintenance hold survives both releases: lane B is still refused.
      assert(outer.held);
      const again = await parkInFlightBuild(laneB, root, undefined, {
        hold: holdB,
      });
      if (again === null) throw new Error("expected lane B still parked");
      assertStringIncludes(again, HOLD_NOTE);
      // Only the maintenance pass's own release frees the headroom.
      assert(releaseCargoBuildHold(outer));
      assertEquals(releaseCargoBuildHold(outer), false);
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("holding park - a parked checkout's headroom is held until release (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, laneB] = dirs as [string, string];
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      const pass = holdingInFlightPark();
      try {
        // 84.5 − 0 ≥ 71 GB needed: the park admits and holds the maintenance checkout.
        assertEquals(await pass.park(maintenance), null);
        host.gb = 83;
        const parked = await parkInFlightBuild(laneB, root, undefined, {
          hold: holdB,
        });
        if (parked === null) throw new Error("expected lane B parked");
        assertStringIncludes(parked, HOLD_NOTE);
      } finally {
        await pass.release();
      }
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
        null,
      );
    });
  });
});

Deno.test("holding park - parking one checkout twice takes one owner, so one release frees it (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [maintenance, laneB] = dirs as [string, string];
    const holdB = trackHold(newCargoBuildHold(laneB));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      const pass = holdingInFlightPark();
      try {
        assertEquals(await pass.park(maintenance), null);
        assertEquals(await pass.park(maintenance), null);
        host.gb = 83;
        const parked = await parkInFlightBuild(laneB, root, undefined, {
          hold: holdB,
        });
        if (parked === null) throw new Error("expected lane B parked");
        assertStringIncludes(parked, HOLD_NOTE);
        // One release ends the checkout's single owner: lane B is admitted.
        await pass.release();
        assertEquals(
          await parkInFlightBuild(laneB, root, undefined, { hold: holdB }),
          null,
        );
      } finally {
        await pass.release();
      }
    });
  });
});

Deno.test("cargo build hold - a hold for another checkout throws and takes nothing (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const holdA = trackHold(newCargoBuildHold(laneA));
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      const parkError = await assertRejects(
        () => parkInFlightBuild(laneB, root, undefined, { hold: holdA }),
        Error,
      );
      assertStringIncludes(parkError.message, laneA);
      assertStringIncludes(parkError.message, laneB);
      const admitError = await assertRejects(
        () => heavyBuildAdmission(laneB, root, { hold: holdA }),
        Error,
      );
      assertStringIncludes(admitError.message, laneA);
      assertStringIncludes(admitError.message, laneB);
      assertEquals(holdA.held, false);
    });
  });
});

Deno.test("cargo reclaim rechecks recent writes immediately before removing an idle sibling", async () => {
  await withCargoCheckouts(
    2,
    ([maintenance, sibling]) =>
      armed({ gb: 60 }, async () => {
        const cache = {
          ...ownTargetDir(sibling!, 15),
          lastWriteMs: NOW - 30 * 60_000,
        };
        const removed: string[] = [];
        const root = {
          ...fakeRoot([cache]),
          removeDir: async (path: string) => {
            removed.push(path);
          },
          lastWriteMs: async () => NOW,
        };
        const refused = await heavyBuildAdmission(maintenance!, root);
        assertEquals(refused.mode, "merge-only");
        assertEquals(removed, []);
        // The same cache remaining idle is a valid reclaim candidate.
        const allowed = await heavyBuildAdmission(maintenance!, {
          ...root,
          lastWriteMs: async () => cache.lastWriteMs,
        });
        assertEquals(allowed.mode, "build");
        assertEquals(removed, [cache.path]);
      }),
  );
});

Deno.test("cargo reclaim cannot treat an unavailable write-time recheck as idle", async () => {
  await withCargoCheckouts(
    2,
    ([maintenance, sibling]) =>
      armed({ gb: 60 }, async () => {
        const removed: string[] = [];
        const root = {
          ...fakeRoot([{ ...ownTargetDir(sibling!, 15), lastWriteMs: 0 }]),
          lastWriteMs: async () => {
            throw new Error("write-time permission denied");
          },
          removeDir: async (path: string) => {
            removed.push(path);
          },
        };
        const result = await heavyBuildAdmission(maintenance!, root);
        assertEquals(result.mode, "merge-only");
        if (result.mode === "merge-only") {
          assertStringIncludes(result.reason, "write-time permission denied");
        }
        assertEquals(removed, []);
      }),
  );
});
