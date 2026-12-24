/**
 * Checks the hard-kill instant a launcher hands the container (Issues #4242,
 * #6116).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert } from "@std/assert";

/** The watchdog's default deadline: the 3 h worker maximum plus 600 s. */
export const DEFAULT_WATCHDOG_SECONDS = 11_400;

/** The clock just before a launcher started and just after it ended. */
export interface LaunchWindow {
  beforeMs: number;
  afterMs: number;
}

/**
 * Assert the launch passed an epoch it can only have worked out while it ran:
 * between its own two clock readings plus the watchdog deadline, to the whole
 * second. A slow launch widens its own window, so it cannot fail this.
 */
export function assertHardKillEpoch(
  name: string,
  args: readonly string[],
  { beforeMs, afterMs }: LaunchWindow,
): void {
  const arg = args.find((a) => a.startsWith("VIBE_HARD_KILL_AT_EPOCH="));
  assert(
    arg !== undefined,
    `${name} must pass the watchdog's hard-kill instant (Issue #4242)`,
  );
  const value = Number(arg.slice("VIBE_HARD_KILL_AT_EPOCH=".length));
  const low = Math.floor(beforeMs / 1000) + DEFAULT_WATCHDOG_SECONDS;
  const high = Math.ceil(afterMs / 1000) + DEFAULT_WATCHDOG_SECONDS;
  assert(
    Number.isInteger(value) && value >= low && value <= high,
    `${name} hard-kill epoch ${arg} is not the launch time plus ` +
      `${DEFAULT_WATCHDOG_SECONDS} s (${low}..${high})`,
  );
}
