/**
 * A rendezvous for concurrency tests (Issue #1098).
 *
 * A test that asserts "N of these ran at once" has to hold each participant
 * open long enough for the others to start. Holding it for a fixed number of
 * milliseconds — `await new Promise((r) => setTimeout(r, 10))` — makes that
 * assertion a statement about the host: on an idle laptop ten milliseconds is
 * ample, and under the gate's own `--parallel` suite the first participant
 * finished before the third had started, so `expected 3 concurrent, saw 2`
 * failed a pool that was behaving correctly.
 *
 * A rendezvous states the requirement directly instead: each participant
 * announces its arrival and waits until every expected participant has
 * arrived. Nobody leaves early however loaded the host is, and a slow host
 * only makes the wait longer, never the answer different.
 *
 * {@link waitUntil} is the same idea for a condition rather than a count —
 * "hold this slot until the other has finished" — and the rendezvous is built
 * on it.
 *
 * Both waits are bounded, so a genuine regression — one participant that
 * never arrives — fails the test rather than hanging the suite.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { DEFAULT_POLL_LIMIT_MS, pollUntil } from "./poll.ts";

/**
 * Wait until `ready()` holds, for at most `limitMs`.
 *
 * @throws Error naming `description` and the time waited. The bound is the
 * difference between a failed test and a hung suite.
 */
export function waitUntil(
  description: string,
  ready: () => boolean,
  limitMs: number = DEFAULT_POLL_LIMIT_MS,
): Promise<void> {
  return pollUntil(description, ready, { limitMs });
}

/** A meeting point for concurrent participants. */
export interface Rendezvous {
  /**
   * Announce arrival and wait for the rest. Resolves with how many
   * participants had arrived when the wait ended, and throws with the
   * shortfall when the bound was reached first.
   */
  arrive(): Promise<number>;
  /** How many participants have arrived so far. */
  readonly arrived: number;
}

/**
 * Create a rendezvous for `expected` participants.
 *
 * @param expected How many participants must arrive before any may leave.
 * @param limitMs Bound on the wait. Pass a short one only when a participant
 * is expected never to arrive.
 */
export function createRendezvous(
  expected: number,
  limitMs: number = DEFAULT_POLL_LIMIT_MS,
): Rendezvous {
  let arrived = 0;
  return {
    get arrived() {
      return arrived;
    },
    async arrive(): Promise<number> {
      arrived++;
      await pollUntil(
        `${expected} participants to arrive`,
        () => arrived >= expected,
        { limitMs, detail: () => `${arrived} arrived` },
      );
      return arrived;
    },
  };
}
