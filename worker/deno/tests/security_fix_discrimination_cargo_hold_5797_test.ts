/**
 * A security-fix discrimination run holds its cargo headroom while its cited
 * test runs (Issue #5797). Its park is the default one, so the real admission
 * runs: the checkout a cited Rust test builds in holds headroom until the run
 * returns, and a competing lane's admission subtracts that hold.
 *
 * Each test arms the gate at 84.5 GB free over a 46 GB floor, suspends the
 * cited test's cargo run on a promise the test controls, and reads a competing
 * lane's admission while it is suspended. The repository, the competing lane
 * and every checkout the run makes live under one temp directory the test
 * removes; every competing hold is released in a finally, and every suspended
 * run is settled before the test ends. Australian English spelling throughout
 * (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type CitedSecurityTest,
  runSecurityFixDiscrimination,
} from "../lib/security_fix_discrimination.ts";
import {
  defaultMutationRunnerSeams,
  type MutationRunnerSeams,
  type ProcessResult,
} from "../lib/mutation_runner.ts";
import {
  type CargoBuildHold,
  enableInFlightHostDiskGate,
  type EphemeralRootDeps,
  type HeavyBuildDiskReading,
  newCargoBuildHold,
  parkInFlightBuild,
  recordCargoBuildFootprint,
  registerHeavyBuildDiskProbe,
  releaseCargoBuildHold,
} from "../lib/heavy_build_gate.ts";
import { cargoTargetDirForCheckout } from "../lib/ephemeral_build_cache.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

const GB = 1_073_741_824;
// The real clock: headroom counts only readings from the last week.
const NOW = Date.now();
/** The note a refused competing lane carries while the run holds headroom. */
const HOLD_NOTE =
  "25.0 GB of headroom held by 1 other admitted cargo build in this worker (Issue #5797)";

const RUST_CITED: CitedSecurityTest = {
  file: "crates/idx/tests/index_test.rs",
  name: "rejects_oob_index",
};
const RUST_VULN = "pub fn get(i: usize) -> usize { i } // vulnerable\n";
const RUST_FIXED = "pub fn get(i: usize) -> usize { i.min(3) } // FIXED\n";
const CARGO_TOML = '[package]\nname = "idx"\nversion = "0.1.0"\n';
const CARGO_PASS = `running 1 test
test rejects_oob_index ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out
`;
const CARGO_FAIL = `running 1 test
test rejects_oob_index ... FAILED

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 4 filtered out
`;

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
async function armed<T>(
  host: { gb: number },
  fn: () => Promise<T>,
): Promise<T> {
  enableInFlightHostDiskGate(true);
  registerHeavyBuildDiskProbe(() => Promise.resolve(reading(host.gb)));
  try {
    return await fn();
  } finally {
    enableInFlightHostDiskGate(false);
    registerHeavyBuildDiskProbe(undefined);
  }
}

/** Run one git command with the host's config kept out, and fail on a non-zero exit. */
async function git(cwd: string, args: string[]): Promise<void> {
  const out = await new Deno.Command("git", {
    args: [
      ...NO_HOST_HOOKS_ARGS,
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      ...args,
    ],
    cwd,
    env: NO_HOST_GIT_CONFIG,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (out.code !== 0) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
}

async function writeFile(
  root: string,
  rel: string,
  text: string,
): Promise<void> {
  const path = `${root}/${rel}`;
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(path, text);
}

async function commit(root: string, msg: string): Promise<void> {
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "-q", "-m", msg]);
}

/** A Rust repository on `fix`, cut from `main`: the package is added on the branch. */
async function buildRustRepo(root: string): Promise<void> {
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["config", "user.email", "t@example.com"]);
  await git(root, ["config", "user.name", "T"]);
  await writeFile(root, "crates/idx/src/lib.rs", RUST_VULN);
  await commit(root, "base");
  await git(root, ["checkout", "-q", "-b", "fix"]);
  await writeFile(root, "crates/idx/Cargo.toml", CARGO_TOML);
  await writeFile(root, "crates/idx/src/lib.rs", RUST_FIXED);
  await writeFile(
    root,
    "crates/idx/tests/index_test.rs",
    "#[test]\nfn rejects_oob_index() {}\n",
  );
  await commit(root, "branch");
}

/**
 * Run `body` with a repository, a competing cargo checkout and a directory the
 * run's checkouts are made in. The whole directory is removed afterwards.
 */
async function withFixture(
  body: (paths: { root: string; other: string; tmp: string }) => Promise<void>,
): Promise<void> {
  const work = await Deno.makeTempDir({ prefix: "discrimination-cargo-5797-" });
  try {
    const root = `${work}/repo`;
    const other = `${work}/other`;
    const tmp = `${work}/tmp`;
    await Deno.mkdir(root);
    await buildRustRepo(root);
    await Deno.mkdir(other);
    await Deno.writeTextFile(`${other}/Cargo.toml`, CARGO_TOML);
    await Deno.mkdir(tmp);
    await body({ root, other, tmp });
  } finally {
    await Deno.remove(work, { recursive: true });
  }
}

/** Real git; the cited cargo run is `fakeCargo`; the run's temp dirs stay in `tmp`. */
function seamsWithCargo(
  fakeCargo: (cwd: string) => Promise<ProcessResult>,
  tmp: string,
): MutationRunnerSeams {
  const real = defaultMutationRunnerSeams();
  return {
    ...real,
    runProcess(cmd, args, opts) {
      if (cmd === "cargo") return fakeCargo(opts.cwd);
      return real.runProcess(cmd, args, opts);
    },
    makeTempDir: () => Deno.makeTempDir({ dir: tmp, prefix: "run-" }),
  };
}

/** Green iff the checkout's src/lib.rs carries the FIXED marker. */
async function markerCargo(cwd: string): Promise<ProcessResult> {
  const src = await Deno.readTextFile(`${cwd}/src/lib.rs`);
  return src.includes("FIXED")
    ? { code: 0, stdout: CARGO_PASS, stderr: "", timedOut: false }
    : {
      code: 101,
      stdout: CARGO_FAIL,
      stderr: "error: test failed",
      timedOut: false,
    };
}

function input(root: string) {
  return {
    repoPath: root,
    baseRef: "main",
    productionFiles: ["crates/idx/src/lib.rs"],
    tests: [RUST_CITED],
    budgetSeconds: 60,
  };
}

Deno.test("discrimination hold - a competing cargo lane is refused while the cited test runs, and admitted once the run ends (Issue #5797)", async () => {
  await withFixture(({ root, other, tmp }) => {
    const host = { gb: 84.5 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let suspended = false;
      const seams = seamsWithCargo(async (cwd) => {
        if (!suspended) {
          suspended = true;
          started.resolve();
          await gate.promise;
        }
        return await markerCargo(cwd);
      }, tmp);
      const run = runSecurityFixDiscrimination(input(root), seams);
      try {
        // The cited test's checkout holds its headroom while its cargo run is suspended.
        // A run that ends before its cargo run starts is reported with its verdict.
        const early = await Promise.race([
          started.promise.then(() => null),
          run,
        ]);
        if (early !== null) {
          throw new Error(
            `the run ended before its cited test started: ${
              JSON.stringify(early)
            }`,
          );
        }
        host.gb = 83;
        const parked = await parkInFlightBuild(other, emptyRoot(), undefined, {
          hold: holdOther,
        });
        if (parked === null) {
          throw new Error(
            "expected the competing lane parked while the test runs",
          );
        }
        assertStringIncludes(parked, HOLD_NOTE);
        // The run ends and returns its verdict: the hold is released.
        gate.resolve();
        assertEquals(await run, {
          kind: "checked",
          test: RUST_CITED,
          preFix: "fail",
          postFix: "pass",
        });
        assertEquals(
          await parkInFlightBuild(other, emptyRoot(), undefined, {
            hold: holdOther,
          }),
          null,
        );
      } finally {
        gate.resolve();
        await run.catch(() => undefined);
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

Deno.test("discrimination hold - a healthy host admits a competing cargo lane while the cited test runs (Issue #5797)", async () => {
  await withFixture(({ root, other, tmp }) => {
    const host = { gb: 200 };
    return armed(host, async () => {
      const holdOther: CargoBuildHold = newCargoBuildHold(other);
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let suspended = false;
      const seams = seamsWithCargo(async (cwd) => {
        if (!suspended) {
          suspended = true;
          started.resolve();
          await gate.promise;
        }
        return await markerCargo(cwd);
      }, tmp);
      const run = runSecurityFixDiscrimination(input(root), seams);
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
        gate.resolve();
        await run.catch(() => undefined);
        releaseCargoBuildHold(holdOther);
      }
    });
  });
});

Deno.test("discrimination disposable checkout inherits its source repository's measured headroom", async () => {
  await withFixture(async ({ root, other, tmp }) => {
    const measured = await recordCargoBuildFootprint(root, {
      ...emptyRoot(),
      listTargetDirs: async () => [{
        path: cargoTargetDirForCheckout(root),
        bytes: 42.1 * GB,
        lastWriteMs: NOW,
      }],
    });
    assertEquals(measured.measured, true);
    await armed({ gb: 100 }, async () => {
      const started = Promise.withResolvers<void>();
      const complete = Promise.withResolvers<void>();
      let first = true;
      const run = runSecurityFixDiscrimination(
        input(root),
        seamsWithCargo(async (cwd) => {
          if (first) {
            first = false;
            started.resolve();
            await complete.promise;
          }
          return await markerCargo(cwd);
        }, tmp),
      );
      try {
        await Promise.race([
          started.promise,
          run.then((verdict) => {
            throw new Error(
              `cited cargo test did not start: ${JSON.stringify(verdict)}`,
            );
          }),
        ]);
        const competing = await parkInFlightBuild(other, emptyRoot());
        assertStringIncludes(
          competing ?? "admitted",
          "42.1 GB of headroom held",
        );
        complete.resolve();
        assertEquals((await run).kind, "checked");
        assertEquals(await parkInFlightBuild(other, emptyRoot()), null);
      } finally {
        complete.resolve();
        await run;
      }
    });
  });
});
