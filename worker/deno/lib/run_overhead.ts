/**
 * How long a run spends before its first claim and after its last one
 * (Issue #6206).
 *
 * Every run pays both: the launch, the container start and the opening
 * passes before an issue is claimed, then the drain and the cleanup. A longer
 * `run_target_seconds` spreads that cost over more work, so the two figures
 * are logged for an operator to judge it by.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  defaultEnv,
  parsePlausibleEpochSeconds,
  RUN_STARTED_EPOCH_ENV,
} from "./run_hard_cap.ts";

/** Measures one run. The clock is the caller's, so tests can drive it. */
export interface RunOverheadClock {
  /** Note a claim starting. Returns the startup line for the first claim. */
  claimStarted(nowMs: number): string | undefined;
  /** Note a claim ending, however it ended. */
  claimEnded(nowMs: number): void;
  /** The line to log as the worker exits. */
  describeShutdown(nowMs: number): string;
}

/** Whole seconds between two instants, never negative. */
function secondsBetween(fromMs: number, toMs: number): number {
  return Math.max(0, Math.round((toMs - fromMs) / 1000));
}

/**
 * Start measuring a run.
 *
 * The run starts when the supervisor launched it, when it says so
 * (`VIBE_RUN_STARTED_EPOCH`), so the container build and start are counted.
 * Otherwise, or when that instant is later than the worker's own start, the
 * worker's start is used and the line says so.
 *
 * @param workerStartedMs - Epoch-ms the worker's main loop started.
 * @param env - Environment reader; defaults to the process environment.
 * @returns The clock.
 */
export function createRunOverheadClock(
  workerStartedMs: number,
  env: (name: string) => string | undefined = defaultEnv,
): RunOverheadClock {
  const launchedSeconds = parsePlausibleEpochSeconds(
    env(RUN_STARTED_EPOCH_ENV),
  );
  const launchedMs = launchedSeconds !== undefined &&
      launchedSeconds * 1000 <= workerStartedMs
    ? launchedSeconds * 1000
    : undefined;
  const startedMs = launchedMs ?? workerStartedMs;
  const origin = launchedMs === undefined
    ? "from the worker's start; the launch time is unknown"
    : `from launch, ${secondsBetween(launchedMs, workerStartedMs)}s of it ` +
      `before the worker's main loop`;

  let claims = 0;
  let running = 0;
  let lastEndedMs: number | undefined;

  return {
    claimStarted(nowMs) {
      claims++;
      running++;
      if (claims > 1) return undefined;
      return `Run startup: ${secondsBetween(startedMs, nowMs)}s to the first ` +
        `claim (${origin})`;
    },
    claimEnded(nowMs) {
      running = Math.max(0, running - 1);
      lastEndedMs = Math.max(lastEndedMs ?? nowMs, nowMs);
    },
    describeShutdown(nowMs) {
      if (claims === 0) {
        return `Run shutdown: no issue was claimed in ` +
          `${secondsBetween(startedMs, nowMs)}s (${origin})`;
      }
      if (running > 0 || lastEndedMs === undefined) {
        return `Run shutdown: ${running} claim(s) had not ended when the ` +
          `worker exited`;
      }
      return `Run shutdown: ${secondsBetween(lastEndedMs, nowMs)}s from the ` +
        `end of the last claim to worker exit`;
    },
  };
}
