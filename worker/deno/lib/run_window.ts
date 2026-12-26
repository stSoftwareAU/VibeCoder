/**
 * The run's configured window: its target, its finish and the wall-clock cap
 * that has to sit past both (Issue #6206).
 *
 * `.config.json` states the target (`run_target_seconds`) and the finish
 * (`run_finish_seconds`). The cap is **derived** from the finish, never typed
 * a third time, so the three processes that enforce or honour it agree:
 *
 * - `loop.sh` asks the `run-cap` command and wraps the run in `timeout <cap>`;
 * - the launch plan adds the watchdog margin to the same cap;
 * - the worker's PID guard calls a driver stale only after the same cap.
 *
 * A window that cannot work is refused here with the key named, so the config
 * loader, the launch plan and `run-cap` reject the same file in the same words.
 *
 * Pure: no I/O and no environment, so every combination is testable.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { DEFAULT_MAX_RUN_SECONDS } from "./run_entrypoint.ts";
import {
  DEFAULT_RUN_FINISH_SECONDS,
  DEFAULT_RUN_TARGET_SECONDS,
} from "./run_timeline.ts";

/**
 * Longest accepted `run_target_seconds`: twelve hours.
 *
 * A run refreshes its container, clone and credentials only by ending. The
 * bound also catches a value written in milliseconds.
 */
export const MAX_RUN_TARGET_SECONDS = 12 * 60 * 60;

/** Default gap between the target and the finish: one hour. */
const DEFAULT_FINISH_AFTER_TARGET_SECONDS = DEFAULT_RUN_FINISH_SECONDS -
  DEFAULT_RUN_TARGET_SECONDS;

/** Gap kept between the finish and the hard cap: one hour. */
const HARD_CAP_AFTER_FINISH_SECONDS = DEFAULT_MAX_RUN_SECONDS -
  DEFAULT_RUN_FINISH_SECONDS;

/** The run's resolved window, in seconds from the run's start. */
export interface RunWindow {
  /** No new claim starts after this. */
  readonly targetSeconds: number;
  /** Agent sessions and the drain end at this. */
  readonly finishSeconds: number;
  /** The supervisor and the launcher treat a longer run as wedged. */
  readonly maxSeconds: number;
}

/** A stated window key as a finite number, or its default when absent. */
function secondsOf(key: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number, got ${String(value)}.`);
  }
  return value;
}

/**
 * The hard cap for a run that finishes at `finishSeconds`.
 *
 * Never below the three-hour default, so a short run keeps today's cap.
 *
 * @param finishSeconds - The run's finish, in seconds from its start.
 * @returns Whole seconds, as `timeout` and the launch plan need.
 */
export function runMaxSecondsFor(finishSeconds: number): number {
  return Math.max(
    DEFAULT_MAX_RUN_SECONDS,
    Math.ceil(finishSeconds) + HARD_CAP_AFTER_FINISH_SECONDS,
  );
}

/**
 * Resolve and validate the window a configuration file states.
 *
 * @param stated - The raw `.config.json` values, each undefined when absent.
 * @returns The target, the finish and the derived cap.
 * @throws When a value is not a finite number, the target is out of range, or
 *   the finish is not later than the target.
 */
export function resolveRunWindow(stated: {
  run_target_seconds?: unknown;
  run_finish_seconds?: unknown;
}): RunWindow {
  const targetSeconds = secondsOf(
    "run_target_seconds",
    stated.run_target_seconds,
    DEFAULT_RUN_TARGET_SECONDS,
  );
  if (targetSeconds <= 0 || targetSeconds > MAX_RUN_TARGET_SECONDS) {
    throw new Error(
      `run_target_seconds must be more than 0 and at most ` +
        `${MAX_RUN_TARGET_SECONDS} (12 hours), got ${targetSeconds}. It is ` +
        `the number of seconds after the run's start at which the worker ` +
        `stops claiming new work.`,
    );
  }
  const finishSeconds = secondsOf(
    "run_finish_seconds",
    stated.run_finish_seconds,
    targetSeconds + DEFAULT_FINISH_AFTER_TARGET_SECONDS,
  );
  if (finishSeconds <= targetSeconds) {
    throw new Error(
      `run_finish_seconds must be greater than the run duration target ` +
        `(${targetSeconds}), got ${finishSeconds}. The finish ` +
        `deadline is measured from run start, so a value at or below the ` +
        `target leaves the run no time to finish after it.`,
    );
  }
  return {
    targetSeconds,
    finishSeconds,
    maxSeconds: runMaxSecondsFor(finishSeconds),
  };
}

/**
 * Refuse a configured target the supervisor would kill the run before.
 *
 * Only a **stated** target is checked: a host that shortens the cap and leaves
 * the target alone keeps running, with its finish clamped, as it always has.
 *
 * @param window - The resolved window.
 * @param targetStated - Whether the file sets `run_target_seconds`.
 * @param rawCap - `VIBE_RUN_MAX_SECONDS` as the supervisor exported it.
 * @throws When the cap is a positive number at or below the stated target.
 */
export function assertCapPastTarget(
  window: RunWindow,
  targetStated: boolean,
  rawCap: string | undefined,
): void {
  if (!targetStated) return;
  const cap = Number(rawCap?.trim() || "0");
  if (!Number.isFinite(cap) || cap <= 0 || cap > window.targetSeconds) return;
  throw new Error(
    `run_target_seconds (${window.targetSeconds}) must be less than the ` +
      `supervisor's hard cap (VIBE_RUN_MAX_SECONDS=${cap}), which would kill ` +
      `the run first. Lower run_target_seconds, or unset VIBE_RUN_MAX_SECONDS ` +
      `and restart loop.sh so the cap follows the target.`,
  );
}
