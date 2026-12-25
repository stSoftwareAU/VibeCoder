/**
 * Guest-memory check before every issue claim (Issue #6162).
 *
 * Earlier work in a container can leave the guest nearly out of memory (522 MiB
 * of 7.9 GiB in the incident), and a further agent run then froze it. A claim
 * therefore waits briefly for memory to recover; the caller ends the run if it
 * does not, so the launcher starts a fresh container.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { parseProcessTable } from "./kill_diagnostics.ts";
import { formatMemoryGuardProcess } from "./memory_guard.ts";
import {
  describeMemoryPressure,
  type MemoryPressureReading,
} from "./memory_pressure.ts";

/** How long a claim waits for a short guest to recover. */
export const GUEST_MEMORY_CLAIM_WAIT_MS = 60_000;

/** How often memory is re-read during that wait. */
export const GUEST_MEMORY_CLAIM_POLL_MS = 5_000;

/** The marker on every log line about this check. */
export const GUEST_MEMORY_LOW_MARKER = "[GUEST_MEMORY_LOW]";

/** How many processes the warning names. */
const LARGEST_PROCESSES = 3;

/** What one check saw. */
export interface GuestMemoryClaimStatus {
  level: "ok" | "low" | "unknown";
  detail: string;
}

/**
 * Read the probe for the claim check. "low" needs a "high" reading with byte
 * figures: a level-only reading (macOS) is the host's, not a guest's, so it is
 * "unknown". The threshold is `memory_pressure.ts`'s own.
 */
export async function readGuestMemoryClaimStatus(
  probe: () => Promise<MemoryPressureReading>,
): Promise<GuestMemoryClaimStatus> {
  const reading = await probe();
  const detail = describeMemoryPressure(reading);
  if (reading.level === "ok") return { level: "ok", detail };
  const measured = typeof reading.totalBytes === "number" &&
    typeof reading.availableBytes === "number";
  return {
    level: reading.level === "high" && measured ? "low" : "unknown",
    detail,
  };
}

/** Name the largest processes by resident size, or say why they are unknown. */
export async function describeLargestProcesses(
  runPs: () => Promise<string>,
): Promise<string> {
  let text: string;
  try {
    text = await runPs();
  } catch (error) {
    return `the process table could not be read: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  const largest = parseProcessTable(text)
    .sort((a, b) => b.rssKb - a.rssKb)
    .slice(0, LARGEST_PROCESSES);
  if (largest.length === 0) return "the process table was empty";
  return `largest processes: ${
    largest.map(formatMemoryGuardProcess).join("; ")
  }`;
}

/**
 * - `clear`: memory was not low; claim.
 * - `waited`: it recovered during the wait; re-check everything, then claim.
 * - `stopped`: the caller asked to stop while waiting.
 * - `low`: still low after the whole wait.
 */
export type GuestMemoryClaimVerdict = "clear" | "waited" | "stopped" | "low";

/** Check guest memory and, when it is low, wait a bounded time for it. */
export async function awaitGuestMemoryForClaim(options: {
  check: () => Promise<GuestMemoryClaimStatus>;
  describeHolders?: () => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  shouldStop: () => boolean;
  info: (message: string) => void;
  warn: (message: string) => void;
}): Promise<GuestMemoryClaimVerdict> {
  const first = await options.check();
  if (first.level !== "low") return "clear";

  const holders = options.describeHolders
    ? `; ${await options.describeHolders()}`
    : "";
  options.warn(
    `${GUEST_MEMORY_LOW_MARKER} ${first.detail} before the next claim — ` +
      `waiting up to ${GUEST_MEMORY_CLAIM_WAIT_MS / 1000}s for it to recover` +
      `${holders} (Issue #6162)`,
  );
  // Bounded by attempts rather than the clock, so a frozen clock cannot loop.
  const attempts = GUEST_MEMORY_CLAIM_WAIT_MS / GUEST_MEMORY_CLAIM_POLL_MS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (options.shouldStop()) return "stopped";
    await options.sleep(GUEST_MEMORY_CLAIM_POLL_MS);
    if (options.shouldStop()) return "stopped";
    const status = await options.check();
    if (status.level !== "low") {
      options.info(
        `${GUEST_MEMORY_LOW_MARKER} recovered: ${status.detail} — ` +
          `re-checking before the next claim (Issue #6162)`,
      );
      return "waited";
    }
  }
  return "low";
}
