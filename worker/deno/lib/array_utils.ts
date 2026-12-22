/**
 * Array utility functions for the Vibe Coder worker.
 *
 * Provides array manipulation utilities including Fisher-Yates shuffle
 * and conditional repo ordering.
 *
 * Migrated from worker/shared/array_utils.sh (Issue #901).
 * Issue #271: Randomise repo scan order for fair work distribution.
 * Issue #435: Conditional shuffle based on configuration.
 */

import type { Result } from "../types.ts";

/**
 * Return a cryptographically secure random integer in [0, maxExclusive).
 *
 * Uses rejection sampling to avoid modulo bias.
 */
function secureRandomInt(maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
    throw new RangeError("maxExclusive must be a positive integer");
  }

  const maxUint32 = 0x1_0000_0000; // 2^32
  const limit = maxUint32 - (maxUint32 % maxExclusive);
  const buf = new Uint32Array(1);

  while (true) {
    crypto.getRandomValues(buf);
    const value = buf[0]!;
    if (value < limit) {
      return value % maxExclusive;
    }
  }
}

/**
 * Shuffle an array using the Fisher-Yates algorithm.
 *
 * Returns a new array with elements in randomised order.
 * The original array is not modified.
 *
 * @param items - Array elements to shuffle
 * @param randomInt - Optional bounded integer source for reproducible evaluations
 * @returns New array with elements in randomised order
 */
export function shuffleArray<T>(
  items: readonly T[],
  randomInt: (maxExclusive: number) => number = secureRandomInt,
): T[] {
  if (items.length === 0) {
    return [];
  }

  const result = [...items];
  const n = result.length;

  // Fisher-Yates shuffle
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }

  return result;
}

/** Options for maybeShuffleRepos. */
export interface ShuffleReposOptions {
  /** The repository list to optionally shuffle. */
  repos: readonly string[];
  /** When false, preserves the configured scan order. Defaults to true. */
  shuffle?: boolean;
}

/**
 * Conditionally shuffle or preserve repo scan order (Issue #435).
 *
 * When shuffle is false, returns repos in the given order (configured scan
 * order). Otherwise, returns repos in randomised order via Fisher-Yates.
 *
 * This controls the order in which repos are scanned (API call order), not
 * which issue is selected — selection is always by globally oldest eligible
 * issue across all repos (Issue #281).
 *
 * @param options - Repos and shuffle flag
 * @returns Result containing the ordered repo list
 */
export function maybeShuffleRepos(
  options: ShuffleReposOptions,
): Result<string[]> {
  const { repos, shuffle = true } = options;

  if (repos.length === 0) {
    return { ok: true, value: [] };
  }

  if (!shuffle) {
    return { ok: true, value: [...repos] };
  }

  return { ok: true, value: shuffleArray(repos) };
}
