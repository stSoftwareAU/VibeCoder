/**
 * One bounded wait for tests that need something to become true (Issue #6116).
 *
 * It checks at once and quickly at first, then backs off exponentially to a
 * small cap, and gives up only after a long limit. A loaded host makes the
 * wait longer, never the answer different, and a passing test returns as soon
 * as the condition holds.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

/**
 * How long a wait runs before it gives up. Long, so it fails only when the
 * condition is really not coming, and well below the CI jobs' 20 minutes.
 */
export const DEFAULT_POLL_LIMIT_MS = 5 * 60_000;

/** Delay before the second check; it doubles after every check. */
const FIRST_DELAY_MS = 1;

/** The delay never grows past this. */
export const MAX_POLL_DELAY_MS = 100;

/** Limit and clock for {@link pollUntil}. */
export interface PollOptions {
  /** Give up after this long. Pass a short one when expecting a timeout. */
  limitMs?: number;
  /** More to say on a timeout, such as what the process printed. */
  detail?: () => string;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Pause, injectable for tests. */
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * Wait until `condition` holds.
 *
 * @param description - What is being waited for, used in the failure
 * @param condition - Checked at once, then after each pause
 * @param options - Limit, extra failure detail and clock
 * @throws Error saying what never happened and how long the wait was
 */
export async function pollUntil(
  description: string,
  condition: () => boolean | Promise<boolean>,
  options: PollOptions = {},
): Promise<void> {
  const {
    limitMs = DEFAULT_POLL_LIMIT_MS,
    detail,
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  const started = now();
  let delayMs = FIRST_DELAY_MS;
  while (!(await condition())) {
    const waitedMs = now() - started;
    if (waitedMs >= limitMs) {
      throw new Error(
        `gave up after ${Math.round(waitedMs)} ms waiting for ${description}` +
          (detail ? `: ${detail()}` : ""),
      );
    }
    await sleep(Math.min(delayMs, limitMs - waitedMs));
    delayMs = Math.min(delayMs * 2, MAX_POLL_DELAY_MS);
  }
}
