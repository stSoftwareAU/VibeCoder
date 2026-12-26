/**
 * Run entrypoint command — the full Deno worker driver.
 *
 * The container entrypoint `exec`s Deno directly on this command, inside the
 * container `run.sh` / `run.ps1` launched. After the PID
 * guard passes it runs the migrated bootstrap prelude, startup housekeeping,
 * and the run-core main loop in a single Deno process — with no bash on the
 * runtime path. This replaced the previous shadow-copy-and-exec-bash mechanism
 * (`worker/run_core.sh` → `worker/.run_core.sh`), which is now deleted.
 *
 * Issue #919: original thin Deno launcher.
 * Issue #3504: rewired to drive the whole run directly (drop the run_core.sh
 *   shadow-copy) — the orchestration lives in {@link runWorker}.
 *
 * Australian English spelling throughout (behaviour, defence, authorised).
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { DEFAULT_RUN_FINISH_SECONDS } from "../lib/run_timeline.ts";
import { runMaxSecondsFor } from "../lib/run_window.ts";
import { runWorker, type RunWorkerOutcome } from "../lib/run_worker.ts";
import { setSelfHealEventsWorkDir } from "../lib/self_heal_events.ts";
import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";

/** Data returned by the run-entrypoint command. */
interface RunEntrypointData {
  /** What the driver did. */
  outcome: RunWorkerOutcome;
  /** Process exit code surfaced to the launcher. */
  exitCode: number;
  /** Human-readable reason for the outcome. */
  reason: string;
}

/** Injected roots and writers for {@link runEntrypoint} (Issue #967). */
export interface RunEntrypointSeams {
  /**
   * Reads the host roots the driver resolves from — `HOME`, `USERPROFILE`,
   * `WORK_DIR`, `TMPDIR`, `PATH`, `CONFIG_PATH`. Defaults to the process
   * environment, so production passes nothing.
   */
  env?: EnvLookup;
  /**
   * Establishes a variable in the run environment; defaults to
   * `Deno.env.set`. A test hands in a recorder so driving the real command
   * end to end writes nothing every parallel worker shares.
   */
  setEnv?: (name: string, value: string) => void;
  /**
   * The pid the run claims and cleans up after; defaults to `Deno.pid`
   * (Issue #1055).
   *
   * Same reasoning as `setEnv` above, for the process table rather than the
   * environment. The run's final step is `runSignalCleanup`, which SIGTERMs
   * every **descendant** of this pid. Under `deno test --parallel` every
   * suite shares one process, so the default swept whatever subprocesses the
   * other workers held mid-flight — a callback hook died with exit 143 a
   * second into a five-second budget, and a cached `deno check` went with it.
   * A test hands in a pid of its own so the sweep has nothing of anyone
   * else's to find.
   */
  pid?: number;
}

/**
 * Drive the full worker run, with every host root injectable.
 *
 * The command wrapper below is this function with the process defaults; the
 * body lives here so a test can exercise the REAL production path against a
 * fixture home instead of moving `HOME` for every other test in the process
 * (Issue #967).
 *
 * @param args - `--base-dir` (required) and `--max-run-seconds`.
 * @param config - The loaded worker configuration.
 * @param seams - Environment reader and writer; both default to the process.
 */
export async function runEntrypoint(
  args: Record<string, unknown>,
  config: WorkerConfig,
  seams: RunEntrypointSeams = {},
): Promise<CommandResult<RunEntrypointData>> {
  const env = seams.env ?? processEnvLookup;
  const baseDir = String(args["base-dir"] ?? "");
  if (!baseDir) {
    return {
      success: false,
      message: "BLOCKED: No --base-dir specified",
      data: {
        outcome: "config-invalid",
        exitCode: 1,
        reason: "No --base-dir specified",
      },
    };
  }

  const maxRunSeconds = typeof args["max-run-seconds"] === "number"
    ? args["max-run-seconds"]
    : typeof args["max-run-seconds"] === "string"
    ? parseInt(args["max-run-seconds"], 10)
    // Issue #6206: a longer run is not a stale one.
    : runMaxSecondsFor(
      config.runFinishSeconds ?? DEFAULT_RUN_FINISH_SECONDS,
    );

  // Wire the self-heal event sink (Issue #4250). This is the one place
  // production supplies it — the resolution the sink itself used to
  // apply (WORK_DIR, then HOME), moved here so importing an emitting
  // module in a test can never write to the operator's real log. The
  // location is unchanged: ~/logs/self-heal.jsonl when WORK_DIR is
  // unset, exactly as before.
  setSelfHealEventsWorkDir(env("WORK_DIR") ?? env("HOME") ?? undefined);

  const result = await runWorker({
    baseDir,
    config,
    maxRunSeconds,
    env,
    ...(seams.setEnv ? { setEnv: seams.setEnv } : {}),
    ...(seams.pid !== undefined ? { pid: seams.pid } : {}),
  });

  // A zero exit code is a successful outcome (including a clean "blocked" —
  // another instance is running). A non-zero exit code (bootstrap failure,
  // invalid config, unresolvable user, or a failed loop) fails loud so the
  // command framework surfaces exit 1 (Issue #3234).
  //
  // Issue #342: a quota pause is the third case — a clean, deliberate stop
  // that must reach the supervisor under its own status, so the exit code
  // is named here rather than collapsed into the 0/1 default.
  const quotaPaused = result.outcome === "quota-paused";
  return {
    success: result.exitCode === 0 || quotaPaused,
    message: `${result.outcome.toUpperCase()}: ${result.reason}`,
    exitCode: result.exitCode,
    data: {
      outcome: result.outcome,
      exitCode: result.exitCode,
      reason: result.reason,
    },
  };
}

/**
 * Run entrypoint command.
 *
 * Args:
 *   --base-dir <string>         Project root directory (required)
 *   --max-run-seconds <number>  Maximum run duration before stale termination
 *                               (default: from the configured finish,
 *                               at least 10800)
 */
export const runEntrypointCommand: Command = {
  name: "run-entrypoint",
  description:
    "Full worker driver: PID guard, bootstrap, housekeeping, and main loop " +
    "(Issue #3504)",

  execute: (args, config) => runEntrypoint(args, config),
};
