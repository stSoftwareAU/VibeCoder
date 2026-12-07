/**
 * A merge-conflict verification holds its cargo headroom while its checks run
 * (Issue #5797). Its park is the default one, so the real admission runs: a
 * checkout it admits holds headroom until the verification returns, and a
 * competing lane's admission subtracts that hold.
 *
 * Each test arms the gate at 84.5 GB free over a 46 GB floor, suspends the fast
 * checks on a promise the test controls, and reads a competing lane's admission
 * while they are suspended. Every checkout is a temp directory the test removes,
 * every competing hold is released in a finally, and every suspended run is
 * settled before the test ends. Australian English spelling throughout
 * (behaviour, colour, organisation).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { createAgentStub } from "./support/agent_stub.ts";
import { fakeClock } from "./support/fake_clock.ts";
import type { Logger } from "../types.ts";
import {
  type FastCheckGit,
  type MergeFastChecksOutcome,
  type VerifyBeforePushOptions,
  verifyMergeBeforePush,
} from "../lib/merge_fast_checks.ts";
import {
  type CargoBuildHold,
  enableInFlightHostDiskGate,
  type EphemeralRootDeps,
  type HeavyBuildDiskReading,
  newCargoBuildHold,
  parkInFlightBuild,
  registerHeavyBuildDiskProbe,
  releaseCargoBuildHold,
} from "../lib/heavy_build_gate.ts";

const GB = 1_073_741_824;
const NOW = Date.parse("2026-12-06T12:00:00Z");
const CARGO_TOML = '[package]\nname = "fixture"\n';
/** The note a refused competing lane carries while the verification holds headroom. */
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

/** An ephemeral root with no caches, so a competing park never prunes the real root. */
function emptyRoot(): EphemeralRootDeps {
  return {
    listTargetDirs: () => Promise.resolve([]),
    removeDir: () => Promise.resolve(),
    nowMs: () => NOW,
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

/** Run `fn` in `count` fresh temp cargo checkouts, each removed afterwards. */
async function withCargoCheckouts<T>(
  count: number,
  fn: (dirs: string[]) => Promise<T>,
): Promise<T> {
  const dirs: string[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const dir = await Deno.makeTempDir({ prefix: "merge-cargo-5797-" });
      dirs.push(dir);
      await Deno.writeTextFile(`${dir}/Cargo.toml`, CARGO_TOML);
    }
    return await fn(dirs);
  } finally {
    for (const dir of dirs) {
      await Deno.remove(dir, { recursive: true });
    }
  }
}

/** A git that lists no touched paths; the checks are the only thing under test. */
const noDiffGit: FastCheckGit = (args) => {
  if (args[0] === "diff") {
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  }
  throw new Error(`unexpected git call: ${args.join(" ")}`);
};

function silentLogger(): Logger {
  const drop = () => {};
  return {
    info: drop,
    warn: drop,
    error: drop,
    debug: drop,
    security: drop,
    skipReason: drop,
    timing: drop,
    scanSummary: drop,
    workerSummary: drop,
  };
}

/**
 * Options for one verification of `repoDir`, with the default park: `park` is
 * deliberately absent so the real holding park runs.
 */
function verifyOptions(
  repoDir: string,
  runChecks: NonNullable<VerifyBeforePushOptions["runChecks"]>,
  maxRounds?: number,
): VerifyBeforePushOptions {
  return {
    repoDir,
    headBeforeMerge: "abc123",
    baseBranch: "main",
    git: noDiffGit,
    runChecks,
    runRepairAgent: () =>
      Promise.reject(new Error("no repair round is expected in this test")),
    checkDeliveredFixes: () =>
      Promise.resolve({ status: "clear", deliveredFiles: 0, overlaps: [] }),
    logger: silentLogger(),
    ...(maxRounds === undefined ? {} : { maxRounds }),
  };
}

const PASSED: MergeFastChecksOutcome = {
  status: "passed",
  ran: ["deno lint in /merge-tree/pkgs/app"],
  leftToCi: [],
};

Deno.test("merge hold - a competing cargo lane is refused while the checks run, and admitted once they pass (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [repo, other] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<MergeFastChecksOutcome>();
      const run = verifyMergeBeforePush(
        verifyOptions(repo, () => {
          started.resolve();
          return gate.promise;
        }),
      );
      try {
        // The admitted checkout holds its headroom while the checks are suspended.
        await started.promise;
        host.gb = 83;
        const parked = await parkInFlightBuild(other, emptyRoot(), undefined, {
          hold: holdOther,
        });
        if (parked === null) {
          throw new Error(
            "expected the competing lane parked while checks run",
          );
        }
        assertStringIncludes(parked, HOLD_NOTE);
        // The checks pass, and the verification returns: the hold is released.
        gate.resolve(PASSED);
        const verdict = await run;
        assertEquals(verdict.kind, "passed");
        assertEquals(
          await parkInFlightBuild(other, emptyRoot(), undefined, {
            hold: holdOther,
          }),
          null,
        );
      } finally {
        gate.resolve(PASSED);
        await run.catch(() => undefined);
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

Deno.test("merge hold - a competing cargo lane is refused while the checks run, and admitted once they throw (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [repo, other] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<MergeFastChecksOutcome>();
      const run = verifyMergeBeforePush(
        verifyOptions(repo, () => {
          started.resolve();
          return gate.promise;
        }),
      );
      try {
        await started.promise;
        host.gb = 83;
        const parked = await parkInFlightBuild(other, emptyRoot(), undefined, {
          hold: holdOther,
        });
        if (parked === null) {
          throw new Error(
            "expected the competing lane parked while checks run",
          );
        }
        assertStringIncludes(parked, HOLD_NOTE);
        // The checks throw: the verification rejects, and its hold is released.
        gate.reject(new Error("checks broke"));
        await assertRejects(() => run, Error, "checks broke");
        assertEquals(
          await parkInFlightBuild(other, emptyRoot(), undefined, {
            hold: holdOther,
          }),
          null,
        );
      } finally {
        gate.reject(new Error("test cleanup"));
        await run.catch(() => undefined);
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

Deno.test("merge hold - a competing cargo lane is admitted once the checks fail and the verification refuses (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [repo, other] = dirs as [string, string];
    const host: Host = { gb: 84.5 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      // With no repair round allowed, a failing check is refused at once.
      const failed: MergeFastChecksOutcome = {
        status: "failed",
        failingCommand: "deno lint in /merge-tree/pkgs/app",
        output: "lint out",
      };
      const verdict = await verifyMergeBeforePush(
        verifyOptions(repo, () => Promise.resolve(failed), 0),
      );
      assertEquals(verdict.kind, "refused");
      try {
        // The refused verification holds nothing, so the competing lane is admitted.
        host.gb = 83;
        assertEquals(
          await parkInFlightBuild(other, emptyRoot(), undefined, {
            hold: holdOther,
          }),
          null,
        );
      } finally {
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

Deno.test("merge hold - a healthy host admits a competing cargo lane while the checks run (Issue #5797)", async () => {
  await withCargoCheckouts(2, (dirs) => {
    const [repo, other] = dirs as [string, string];
    const host: Host = { gb: 200 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<MergeFastChecksOutcome>();
      const run = verifyMergeBeforePush(
        verifyOptions(repo, () => {
          started.resolve();
          return gate.promise;
        }),
      );
      try {
        await started.promise;
        // 190 − 25 = 165 ≥ 71 GB needed: the competing lane is admitted while held.
        host.gb = 190;
        assertEquals(
          await parkInFlightBuild(other, emptyRoot(), undefined, {
            hold: holdOther,
          }),
          null,
        );
        assert(holdOther.held);
      } finally {
        gate.resolve(PASSED);
        await run.catch(() => undefined);
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

for (const free of [84.5, 200]) {
  Deno.test({
    name:
      `merge verification retains its outer hold after a successful nested repair at ${free} GB`,
    ignore: Deno.build.os === "windows",
    async fn() {
      const stub = await createAgentStub(
        `printf '%s\\n' '{"type":"result","result":"repaired"}'\nexit 0\n`,
      );
      try {
        await withCargoCheckouts(
          2,
          ([repo, other]) =>
            armed({ gb: free }, async () => {
              const otherHold = newCargoBuildHold(other!);
              const verifying = Promise.withResolvers<void>();
              const finish = Promise.withResolvers<MergeFastChecksOutcome>();
              let repaired = false;
              const run = verifyMergeBeforePush({
                ...verifyOptions(repo!, async () => {
                  if (!repaired) {
                    return {
                      status: "failed",
                      failingCommand: "cargo check",
                      output: "compiler error",
                    };
                  }
                  verifying.resolve();
                  return await finish.promise;
                }, 1),
                runRepairAgent: async () => {
                  const result = await runClaudeWithTimeout({
                    cwd: repo!,
                    prompt: "repair",
                    agentBinaryPath: stub.path,
                    clock: fakeClock(),
                    logger: silentLogger(),
                    timeoutSeconds: 30,
                    buildFootprintDeps: emptyRoot(),
                  });
                  assert(result.ok);
                  assertEquals(result.value.exitCode, 0);
                  repaired = true;
                  return {
                    ok: true as const,
                    value: { terminated: result.value.terminated ?? false },
                  };
                },
              });
              try {
                await Promise.race([
                  verifying.promise,
                  run.then(() => {
                    throw new Error("verification did not follow the repair");
                  }),
                ]);
                const competing = await parkInFlightBuild(
                  other!,
                  emptyRoot(),
                  undefined,
                  { hold: otherHold },
                );
                if (free === 200) assertEquals(competing, null);
                else assertStringIncludes(competing ?? "admitted", HOLD_NOTE);
                finish.resolve(PASSED);
                assertEquals((await run).kind, "passed");
                releaseCargoBuildHold(otherHold);
                assertEquals(
                  await parkInFlightBuild(other!, emptyRoot(), undefined, {
                    hold: otherHold,
                  }),
                  null,
                );
              } finally {
                finish.resolve(PASSED);
                await run;
                releaseCargoBuildHold(otherHold);
              }
            }),
        );
      } finally {
        await stub.dispose();
      }
    },
  });
}
