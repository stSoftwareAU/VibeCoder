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

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { cargoTargetDirForCheckout } from "../lib/ephemeral_build_cache.ts";
import {
  cargoClaimDeferral,
  enableInFlightHostDiskGate,
  type EphemeralRootDeps,
  type EphemeralTargetDir,
  heavyBuildAdmission,
  type HeavyBuildDiskReading,
  parkInFlightBuild,
  registerHeavyBuildDiskProbe,
  releaseCargoBuildHeadroom,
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
const NOW = Date.parse("2026-12-04T12:00:00Z");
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

/**
 * Run `fn` in `count` fresh temp cargo checkouts. Each one's hold is released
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
    for (const dir of dirs) {
      releaseCargoBuildHeadroom(dir);
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** Let every pending microtask and a zero-length timer run, so queued work settles. */
function nextTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

Deno.test("concurrent holds - a second lane is refused against the first lane's admitted headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        holdHeadroom: true,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      // Positive control: once the first lane's run ends, the same reading admits.
      releaseCargoBuildHeadroom(laneA);
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { holdHeadroom: true }),
        null,
      );
    });
  });
});

Deno.test("concurrent holds - a lane's own cache credit does not cover another lane's held headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 77.6 };
    return armed(host, async () => {
      const root = fakeRoot([ownTargetDir(laneB, 10)]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      // 70.2 + 10 GB of its own cache would admit alone; A's 25 GB hold refuses it.
      host.gb = 70.2;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        holdHeadroom: true,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      releaseCargoBuildHeadroom(laneA);
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { holdHeadroom: true }),
        null,
      );
    });
  });
});

Deno.test("concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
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
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      // 83.0 − 25.0 held = 58.0 GB, 13 GB short of 71: pruning A's cache would cover it.
      host.gb = 83;
      const parked = await parkInFlightBuild(laneB, root, undefined, {
        holdHeadroom: true,
      });
      if (parked === null) throw new Error("expected the second lane parked");
      assertStringIncludes(parked, HOLD_NOTE);
      assertStringIncludes(parked, "held sibling caches 15.0 GB");
      assertEquals(removed, []);
      // Positive control: once A's run ends, its idle cache is prunable again.
      releaseCargoBuildHeadroom(laneA);
      host.gb = 60;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { holdHeadroom: true }),
        null,
      );
      assertEquals(removed, [laneACache.path]);
    });
  });
});

Deno.test("concurrent holds - a healthy host admits both lanes while the first holds its headroom (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      // 190 − 25 = 165 ≥ 71 GB needed.
      host.gb = 190;
      assertEquals(
        await parkInFlightBuild(laneB, root, undefined, { holdHeadroom: true }),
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
        const root = fakeRoot([]);
        // Each call reserves its hold after its probe and project awaits, in the same
        // synchronous block that reads the other holds, and before its admission's await.
        const results = await Promise.all([
          parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
          parkInFlightBuild(laneB, root, undefined, { holdHeadroom: true }),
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
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      host.gb = 83;
      const second = await parkInFlightBuild(laneB, root, undefined, {
        holdHeadroom: true,
      });
      if (second === null) throw new Error("expected the second lane parked");
      const third = await parkInFlightBuild(laneC, root, undefined, {
        holdHeadroom: true,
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
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      host.gb = 83;
      const deferred = await cargoClaimDeferral(cloneB, root);
      if (deferred === null) throw new Error("expected the claim deferred");
      assertStringIncludes(deferred, "Issue #5797");
      releaseCargoBuildHeadroom(laneA);
      assertEquals(await cargoClaimDeferral(cloneB, root), null);
    });
  });
});

Deno.test("concurrent holds - a call without holdHeadroom takes no hold (Issue #5797)", async () => {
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
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      host.gb = 83;
      const admission = await heavyBuildAdmission(laneB, root);
      if (admission.mode !== "merge-only") {
        throw new Error(`expected merge-only, got ${admission.mode}`);
      }
      assertStringIncludes(admission.reason, HOLD_NOTE);
      releaseCargoBuildHeadroom(laneA);
      assertEquals((await heavyBuildAdmission(laneB, root)).mode, "build");
    });
  });
});

Deno.test("concurrent holds - the merge gate skips the cargo build while another lane's headroom is held (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const root = fakeRoot([]);
      assertEquals(
        await parkInFlightBuild(laneA, root, undefined, { holdHeadroom: true }),
        null,
      );
      host.gb = 83;
      assertEquals(await shouldSkipEphemeralCargoBuild(laneB, root), true);
      releaseCargoBuildHeadroom(laneA);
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
    const logger = {
      info: () => {},
      warn: () => {},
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
            holdHeadroom: true,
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
        releaseCargoBuildHeadroom(laneB);
        const fresh = await heavyBuildAdmission(laneA, root);
        assertEquals(removed, [laneBCache.path]);
        assertEquals(fresh.mode, "build");
      } finally {
        listingGate.resolve();
      }
    });
  });
});

Deno.test("concurrent holds - a lane admitted while its cache is being pruned waits for the removal to finish (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [laneA, laneB] = dirs as [string, string];
    // 50 GB, not 60: maintenance is short even after removing lane B's 15 GB, so its
    // verdict does not depend on whether lane B's provisional hold is still live.
    const host: Host = { gb: 50 };
    return armed(host, async () => {
      // Lane B's 15 GB cache was last written 30 minutes ago: idle by age alone.
      const laneBCache: EphemeralTargetDir = {
        path: cargoTargetDirForCheckout(laneB),
        bytes: 15 * GB,
        lastWriteMs: NOW - 30 * 60_000,
      };
      const events: string[] = [];
      const removed: string[] = [];
      const removalStarted = Promise.withResolvers<void>();
      const removalGate = Promise.withResolvers<void>();
      const root: EphemeralRootDeps = {
        listTargetDirs: () =>
          Promise.resolve(
            [laneBCache].filter((d) => !removed.includes(d.path)),
          ),
        removeDir: async (path) => {
          events.push("removal started");
          removalStarted.resolve();
          await removalGate.promise;
          removed.push(path);
          events.push("removal finished");
        },
        nowMs: () => NOW,
      };
      try {
        // Maintenance starts removing lane B's idle cache, and that removal stays open.
        const maintenance = heavyBuildAdmission(laneA, root);
        await removalStarted.promise;
        const parkB = parkInFlightBuild(laneB, root, undefined, {
          holdHeadroom: true,
        }).then((verdict) => {
          events.push("park settled");
          return verdict;
        });
        await nextTurn();
        await nextTurn();
        // Lane B has not settled: its cache is still being removed.
        assertEquals(events, ["removal started"]);
        removalGate.resolve();
        const verdict = await parkB;
        const admission = await maintenance;
        assertEquals(events, [
          "removal started",
          "removal finished",
          "park settled",
        ]);
        assertEquals(removed, [laneBCache.path]);
        // Lane B listed its cache after the removal: it is gone, so the bare floor refuses.
        if (verdict === null) throw new Error("expected lane B parked");
        assertStringIncludes(verdict, "cargo builds wait for CI");
        assertEquals(admission.mode, "merge-only");
      } finally {
        removalGate.resolve();
      }
    });
  });
});
