/**
 * Startup sweep of abandoned Claude session directories (Issue #1494).
 *
 * Transport for the Rust `session-sweep` subcommand
 * (`container/vibecoder/src/session_sweep.rs`, Issue #6236), which holds the
 * logic. It sweeps `${workDir}-agent-state/.claude-sessions/` and the legacy
 * `${workDir}/.claude-sessions/` together (Issue #6360), enforcing:
 *
 *   - **Age** — older than `maxAgeDays` (default 7).
 *   - **Size** — a single session over `maxSessionSizeBytes` (default 50 MB).
 *   - **Cumulative** — oldest sessions first while the total exceeds
 *                `maxCumulativeSizeBytes` (default 500 MB).
 *
 * Heartbeats stay in the work directory. A live repo keeps its sessions. The durable transcripts
 * under the agent-state `claude-config/projects/` and legacy
 * `.claude-config/projects/` (Issue #4170) share the age cap and the
 * per-session size cap, sparing files under a day old from the latter.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { resolveAgentStateDir } from "./agent_state_dir.ts";
import { HEARTBEAT_FUTURE_SKEW_SECONDS } from "./heartbeat_freshness.ts";
import { emitVibecoderLogs, type VibecoderLog } from "./stale_workdir.ts";
import { runVibecoder } from "./vibecoder_binary.ts";

/** Default maximum age in days before an idle session is removed. */
export const DEFAULT_MAX_SESSION_AGE_DAYS = 7;

/** Default maximum size for any single session (50 MB). */
export const DEFAULT_MAX_SESSION_SIZE_BYTES = 50 * 1024 * 1024;

/** Default cumulative cap across both session stores (500 MB). */
export const DEFAULT_MAX_CUMULATIVE_SIZE_BYTES = 500 * 1024 * 1024;

/** Options for a single sweep pass. */
export interface SweepOptions {
  /** Worker base directory — heartbeats live here; state is its sibling. */
  workDir: string;
  /** Max age in days before an idle session is removed. */
  maxAgeDays?: number;
  /** Max size for a single session before it is removed. */
  maxSessionSizeBytes?: number;
  /** Max cumulative size across every session. */
  maxCumulativeSizeBytes?: number;
  /** Override the "now" clock (seconds since epoch) for testing. */
  nowFn?: () => number;
}

/** Why a particular session was removed. */
export type SweepReason = "age" | "size" | "cumulative";

/** Record of a single session removal. */
export interface SweepRemoval {
  /** Absolute path of the removed session directory. */
  path: string;
  /** Triggering cap. */
  reason: SweepReason;
  /** Size in bytes at the time of removal. */
  bytes: number;
  /** Modification time epoch (seconds) at the time of removal. */
  mtime: number;
}

/** Outcome of a sweep. */
export interface SweepResult {
  /** Number of candidate sessions inspected. */
  scanned: number;
  /** Sessions preserved because they are active (recent heartbeat). */
  active: string[];
  /** Sessions removed, in removal order. */
  removed: SweepRemoval[];
  /** Non-fatal error messages collected during the sweep. */
  errors: string[];
}

// One call does the whole sweep, which may remove many GB.
const SWEEP_TIMEOUT_MS = 600_000;

/**
 * Sweep both stores and enforce age, per-session size and shared cumulative caps.
 *
 * Never throws — a failed Rust call is reported in `errors`, so startup can
 * call this safely.
 */
export async function sweepAllSessions(
  options: SweepOptions,
): Promise<SweepResult> {
  const nowFn = options.nowFn ?? (() => Math.floor(Date.now() / 1000));
  try {
    const output: { result: SweepResult; logs: VibecoderLog[] } = JSON.parse(
      await runVibecoder([
        "session-sweep",
        options.workDir,
        // NaN passes through `Math.max`, so Rust refuses it.
        String(
          Math.max(0, options.maxAgeDays ?? DEFAULT_MAX_SESSION_AGE_DAYS) *
            86400,
        ),
        String(options.maxSessionSizeBytes ?? DEFAULT_MAX_SESSION_SIZE_BYTES),
        String(
          options.maxCumulativeSizeBytes ?? DEFAULT_MAX_CUMULATIVE_SIZE_BYTES,
        ),
        String(nowFn()),
        String(HEARTBEAT_FUTURE_SKEW_SECONDS),
        resolveAgentStateDir(options.workDir),
      ], SWEEP_TIMEOUT_MS),
    );
    emitVibecoderLogs(output.logs);
    return output.result;
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    console.warn(`session-sweep failed: ${cause}`);
    return { scanned: 0, active: [], removed: [], errors: [cause] };
  }
}
