/**
 * Early reap of a guest that has gone silent and stopped answering (Issue #5161).
 *
 * A worker container's guest VM can wedge: the worker log stops growing and
 * `container exec` stops answering. The launcher's watchdog otherwise waits for
 * the full deadline before it reaps, so a dead guest holds the host for an hour
 * or more. This module decides whether to reap now: the newest worker log must
 * have been silent for the threshold AND the guest must fail consecutive exec
 * probes. A fresh successful Apple managed-process exit permits a 60-second
 * grace instead of the silence threshold (Issue #6197). Without positive
 * evidence of silence/exit and failed probes, nothing is reaped.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import {
  bootLogsArgs,
  bounded,
  type EvidenceSeams,
  newestMatching,
  WORKER_LOG_RE,
} from "./hard_kill_evidence.ts";

/** Environment variable holding the silence threshold, in seconds. */
export const GUEST_SILENCE_SECONDS_ENV = "VIBE_GUEST_SILENCE_SECONDS";

/** Default silence threshold, in seconds. Zero disables the early reap. */
export const DEFAULT_GUEST_SILENCE_SECONDS = 900;

/** Consecutive exec probes that must fail before the guest counts as wedged. */
export const GUEST_SILENCE_PROBES = 2;

/** Bound on one exec probe, in milliseconds. */
export const GUEST_SILENCE_PROBE_TIMEOUT_MS = 30_000;

/** Exit status the command reports when it did not reap (the guest answers). */
export const GUEST_ANSWERING_EXIT = 3;

/**
 * Resolve the silence threshold from the environment.
 *
 * @param env - Reads an environment variable
 * @returns Seconds; 0 disables the early reap; unset or invalid gives the default
 */
export function resolveGuestSilenceSeconds(
  env: (name: string) => string | undefined,
): number {
  const raw = env(GUEST_SILENCE_SECONDS_ENV)?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return DEFAULT_GUEST_SILENCE_SECONDS;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : DEFAULT_GUEST_SILENCE_SECONDS;
}

/**
 * The operator-facing reason recorded in the hard-kill evidence.
 *
 * @param silentSeconds - How long the worker log has been silent
 * @returns The fixed-shape reason sentence
 */
export function guestSilenceReason(silentSeconds: number): string {
  return `the launcher's watchdog found the guest silent for ${
    Math.floor(silentSeconds)
  }s and not answering`;
}

/** Grace after a successful managed-process exit before probing a stuck client. */
const EXIT_GRACE_SECONDS = 60;

/** Fixed reason for a runtime client stuck after a successful guest exit. */
export const GUEST_EXITED_REASON =
  "the launcher's watchdog found the guest exited successfully but its runtime client did not return";

/** Read only Apple VM lifecycle output, never a container application's logs. */
async function successfulGuestExit(
  seams: EvidenceSeams,
  options: GuestSilenceOptions,
  logMtimeMs: number,
): Promise<boolean> {
  if (!options.runtimeExecutable) return false;
  const args = bootLogsArgs(options.runtimeExecutable, options.containerName);
  if (args[1] !== "--boot") return false;
  const result = await bounded(
    seams,
    () => seams.runRuntime(args, GUEST_SILENCE_PROBE_TIMEOUT_MS),
    GUEST_SILENCE_PROBE_TIMEOUT_MS,
  );
  if (!result.ok || result.value.code !== 0) return false;
  const text = result.value.stdout;
  // An incomplete lifecycle history cannot authorise the shorter threshold.
  if (text.length > 1_000_000) return false;
  let exited = false;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const prefix = ` info vminitd: id: ${options.containerName}`;
    const event = line.slice(24);
    if (
      event !== `${prefix} starting managed process` &&
      !event.startsWith(`${prefix}, status: `)
    ) continue;
    // Ignore relay/memory messages; a later lifecycle event invalidates the exit.
    if (
      !event.endsWith(" managed process exit") &&
      !event.endsWith(" starting managed process")
    ) continue;
    exited = false;
    if (event !== `${prefix}, status: 0 managed process exit`) continue;
    const stamp = line.slice(0, 24);
    const ms = Date.parse(stamp);
    exited = Number.isFinite(ms) && new Date(ms).toISOString() === stamp &&
      ms >= logMtimeMs && ms <= options.nowMs - EXIT_GRACE_SECONDS * 1000;
  }
  return exited;
}

/** What {@link checkGuestSilence} found. */
export type GuestSilenceVerdict =
  | { wedged: true; silentSeconds: number; detail: string; reason: string }
  | { wedged: false; silentSeconds: number | null; detail: string };

/** What to check. */
export interface GuestSilenceOptions {
  containerName: string;
  /** Apple runtime enables the successful-exit check; omitted keeps silence-only behaviour. */
  runtimeExecutable?: string;
  /** Directory holding the worker log. */
  evidenceDir: string;
  /** Silence threshold in seconds; 0 or less disables the check. */
  silenceSeconds: number;
  /** The current time, in milliseconds since the epoch. */
  nowMs: number;
  /** Fresh clock for the post-probe check; defaults to Date.now. */
  now?: () => number;
  /** Consecutive failed probes needed; defaults to {@link GUEST_SILENCE_PROBES}. */
  probes?: number;
  /** Bound on one probe; defaults to {@link GUEST_SILENCE_PROBE_TIMEOUT_MS}. */
  probeTimeoutMs?: number;
}

/** Bound on listing the evidence directory, in milliseconds. */
const LIST_TIMEOUT_MS = 15_000;

/**
 * Decide whether to recover: silence past the configured threshold or a
 * confirmed successful exit past its grace, and every exec probe failing. Never throws; any doubt is "not wedged".
 *
 * @param seams - Injected operations
 * @param options - What to check
 * @returns The verdict
 */
export async function checkGuestSilence(
  seams: EvidenceSeams,
  options: GuestSilenceOptions,
): Promise<GuestSilenceVerdict> {
  if (options.silenceSeconds <= 0) {
    return {
      wedged: false,
      silentSeconds: null,
      detail: "guest silence check is disabled",
    };
  }
  const listed = await bounded(
    seams,
    () => seams.listLogFiles(options.evidenceDir),
    LIST_TIMEOUT_MS,
  );
  if (!listed.ok) {
    return {
      wedged: false,
      silentSeconds: null,
      detail: `could not list ${options.evidenceDir}: ${listed.cause}`,
    };
  }
  const newest = newestMatching(listed.value, WORKER_LOG_RE);
  if (newest === undefined) {
    return {
      wedged: false,
      silentSeconds: null,
      detail: `no worker log in ${options.evidenceDir}`,
    };
  }
  const silentSeconds = (options.nowMs - newest.mtimeMs) / 1000;
  let exited = silentSeconds >= EXIT_GRACE_SECONDS &&
    await successfulGuestExit(seams, options, newest.mtimeMs);
  let threshold = exited ? EXIT_GRACE_SECONDS : options.silenceSeconds;
  if (silentSeconds < threshold) {
    return {
      wedged: false,
      silentSeconds,
      detail: `worker log written ${
        Math.floor(silentSeconds)
      }s ago, under the ${options.silenceSeconds}s threshold`,
    };
  }

  const probes = Math.max(1, options.probes ?? GUEST_SILENCE_PROBES);
  const timeoutMs = options.probeTimeoutMs ?? GUEST_SILENCE_PROBE_TIMEOUT_MS;
  let lastCause = "no probe was run";
  for (let attempt = 1; attempt <= probes; attempt++) {
    const probe = await bounded(
      seams,
      () =>
        seams.runRuntime(["exec", options.containerName, "true"], timeoutMs),
      timeoutMs,
    );
    if (probe.ok && probe.value.code === 0) {
      return {
        wedged: false,
        silentSeconds,
        detail: `worker log silent for ${
          Math.floor(silentSeconds)
        }s but the guest answered`,
      };
    }
    lastCause = probe.ok ? `exit ${probe.value.code}` : probe.cause;
  }
  if (
    exited && !await successfulGuestExit(seams, {
      ...options,
      nowMs: (options.now ?? Date.now)(),
    }, newest.mtimeMs)
  ) {
    // Losing exit confirmation removes only the shorter recovery path. The
    // ordinary path still requires both the original and fresh silence checks.
    exited = false;
    threshold = options.silenceSeconds;
    if (silentSeconds < threshold) {
      return {
        wedged: false,
        silentSeconds,
        detail: "fresh successful guest exit evidence is unavailable",
      };
    }
  }
  const fresh = await bounded(
    seams,
    () => seams.listLogFiles(options.evidenceDir),
    LIST_TIMEOUT_MS,
  );
  const latest = fresh.ok
    ? newestMatching(fresh.value, WORKER_LOG_RE)
    : undefined;
  const age = latest
    ? ((options.now ?? Date.now)() - latest.mtimeMs) / 1000
    : null;
  if (
    !latest || age === null || !Number.isFinite(age) ||
    latest.mtimeMs > newest.mtimeMs || age < threshold
  ) {
    return {
      wedged: false,
      silentSeconds: age,
      detail: "worker logging resumed or fresh silence evidence is unavailable",
    };
  }
  return {
    wedged: true,
    reason: exited ? GUEST_EXITED_REASON : guestSilenceReason(silentSeconds),
    silentSeconds,
    detail: `worker log silent for ${
      Math.floor(silentSeconds)
    }s and ${probes} exec probes failed; last: ${lastCause}`,
  };
}
