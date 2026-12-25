/**
 * Tests for the shared bounded wait (Issue #6116).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertRejects } from "@std/assert";
import {
  DEFAULT_POLL_LIMIT_MS,
  MAX_POLL_DELAY_MS,
  pollUntil,
} from "./support/poll.ts";

/** A clock that only a pause moves, recording every pause. */
function pausingClock() {
  let nowMs = 0;
  const pauses: number[] = [];
  return {
    pauses,
    elapsed: () => nowMs,
    options: {
      now: () => nowMs,
      sleep: (ms: number) => {
        pauses.push(ms);
        nowMs += ms;
        return Promise.resolve();
      },
    },
  };
}

Deno.test("pollUntil - a condition that already holds never pauses", async () => {
  const clock = pausingClock();
  await pollUntil("nothing", () => true, clock.options);
  assertEquals(clock.pauses, []);
});

Deno.test("pollUntil - a condition that holds late still passes", async () => {
  const clock = pausingClock();
  const lateMs = DEFAULT_POLL_LIMIT_MS - 1_000;
  await pollUntil(
    "a slow host",
    () => Promise.resolve(clock.elapsed() >= lateMs),
    clock.options,
  );
  assertEquals(clock.elapsed() < lateMs + MAX_POLL_DELAY_MS, true);
});

Deno.test("pollUntil - one that never holds fails at the limit, naming the wait", async () => {
  const clock = pausingClock();
  await assertRejects(
    () =>
      pollUntil("the container to start", () => false, {
        ...clock.options,
        detail: () => "stderr said no",
      }),
    Error,
    `gave up after ${DEFAULT_POLL_LIMIT_MS} ms waiting for the container to ` +
      "start: stderr said no",
  );
  assertEquals(clock.elapsed(), DEFAULT_POLL_LIMIT_MS);
});

Deno.test("pollUntil - the pauses double up to the cap", async () => {
  const clock = pausingClock();
  await assertRejects(() =>
    pollUntil("never", () => false, { ...clock.options, limitMs: 400 })
  );
  // The last pause is cut so the wait ends on the limit.
  assertEquals(clock.pauses, [1, 2, 4, 8, 16, 32, 64, 100, 100, 73]);
});
