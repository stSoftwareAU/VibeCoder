/**
 * Hybrid retention policy for worker-PID.log files.
 *
 * Issue #1902: the previous count-based policy (`KEEP_LOG_COUNT=10`) destroyed
 * overnight diagnostics during restart storms — ten quick restarts after a
 * stall would wipe the long-running log that contained the stall evidence.
 *
 * The new policy is age-based with two safety nets:
 *
 *  1. Header-only stubs (< {@link DEFAULT_HEADER_ONLY_MAX_BYTES} bytes) older
 *     than {@link DEFAULT_HEADER_ONLY_MIN_AGE_MINUTES} minutes are deleted.
 *     These carry no diagnostic value and accumulate quickly during PID-guard
 *     storms.
 *  2. Any log older than {@link DEFAULT_MAX_AGE_DAYS} days is deleted, matching
 *     the existing `~/logs` cleanup window.
 *  3. A hard cap of {@link DEFAULT_HARD_CAP_COUNT} files prevents pathological
 *     growth — the oldest files above the cap are removed.
 *
 * Logs that are large (≥ 200 bytes) and young (< 3 days) are always preserved.
 *
 * Issue #4027: prior runs' logs are gzipped at worker start, so the same rules
 * apply to `worker-<PID>.log.gz` files. The stub rule (1) is the one exception —
 * it applies to plain logs only, because a well-compressed multi-KiB log can
 * shrink below the stub threshold and must not be mistaken for a stub.
 *
 * The pass itself is the Rust `worker-log-cleanup` subcommand
 * (`container/vibecoder/src/worker_log_cleanup.rs`); this module holds the
 * limits other modules share and calls it.
 */

import { runVibecoder } from "./vibecoder_binary.ts";

/** Header-only files smaller than this many bytes are eligible for early deletion. */
export const DEFAULT_HEADER_ONLY_MAX_BYTES = 200;

/** Header-only files must be at least this old (minutes) before they are deleted. */
export const DEFAULT_HEADER_ONLY_MIN_AGE_MINUTES = 60;

/** Maximum age in days for any worker log, regardless of size. */
export const DEFAULT_MAX_AGE_DAYS = 3;

/** Hard ceiling on the number of worker-PID.log files retained. */
export const DEFAULT_HARD_CAP_COUNT = 200;

/** Transcript evidence gets its own age and count policy (Issue #3700). */
export const DEFAULT_TRANSCRIPT_MAX_AGE_DAYS = 30;
export const DEFAULT_TRANSCRIPT_HARD_CAP_COUNT = 2000;

/**
 * Age in days after which an unrecognised plain file in the log directory
 * is removed (Issue #4306). `~/logs` is a shared junk drawer: 748
 * `node-*.log` and 747 `stage-*.state` orphans from a long-gone native
 * run sat there indefinitely because the cleanup only matched its own
 * patterns. Anything a live subsystem owns has a fresh mtime; a plain
 * file untouched for this long is debris. Symlinks and directories are
 * never touched.
 */
export const DEFAULT_FOREIGN_FILE_MAX_AGE_DAYS = 14;

/** Options controlling {@link cleanupWorkerLogs}. */
export interface WorkerLogCleanupOptions {
  /** Size threshold for header-only stubs (bytes). */
  headerOnlyMaxBytes?: number;
  /** Minimum age (minutes) before a header-only stub may be deleted. */
  headerOnlyMinAgeMinutes?: number;
  /** Maximum age in days before any log is deleted. */
  maxAgeDays?: number;
  /** Hard cap on retained file count (oldest above the cap are deleted). */
  hardCapCount?: number;
  /** Transcript cap is separate, so worker restarts cannot evict evidence. */
  transcriptHardCapCount?: number;
  /** Age in days before an unrecognised plain file is removed (Issue #4306). */
  foreignFileMaxAgeDays?: number;
  /** Override "now" for deterministic tests. */
  now?: Date;
}

/** Result of a cleanup pass. */
export interface WorkerLogCleanupResult {
  /** Absolute paths of deleted files. */
  deleted: string[];
  /** Unrecognised debris files removed by the foreign-file pass (Issue #4306). */
  foreignDeleted?: string[];
  /** Count of files that survived the pass. */
  kept: number;
  /** Human-readable summary. */
  message: string;
}

/**
 * Pattern that matches agent stream-json transcripts (Issue #4169):
 * `agent-<runid>[-<issue>].jsonl`, including log_rotation.ts backups
 * (`.jsonl.N`) and gzipped forms. Transcripts are debug artefacts, so the
 * separate 30-day / 2,000-file policy applies; tiny transcripts are retained.
 */
export const AGENT_TRANSCRIPT_PATTERN =
  /^agent-vibe-[A-Za-z0-9-]+\.jsonl(\.\d+)?(\.gz)?$/;

/** Budget for listing and pruning one directory. */
const CLEANUP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Apply the hybrid retention policy to `worker-*.log` files in `logDir`.
 *
 * The function is safe to call on a missing or empty directory — it returns
 * an empty result rather than throwing.
 */
export async function cleanupWorkerLogs(
  logDir: string,
  options: WorkerLogCleanupOptions = {},
): Promise<WorkerLogCleanupResult> {
  const flags: Record<string, number | undefined> = {
    "--header-only-max-bytes": options.headerOnlyMaxBytes ??
      DEFAULT_HEADER_ONLY_MAX_BYTES,
    "--header-only-min-age-minutes": options.headerOnlyMinAgeMinutes ??
      DEFAULT_HEADER_ONLY_MIN_AGE_MINUTES,
    "--max-age-days": options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
    "--hard-cap-count": options.hardCapCount ?? DEFAULT_HARD_CAP_COUNT,
    "--transcript-max-age-days": DEFAULT_TRANSCRIPT_MAX_AGE_DAYS,
    "--transcript-hard-cap-count": options.transcriptHardCapCount ??
      DEFAULT_TRANSCRIPT_HARD_CAP_COUNT,
    "--foreign-max-age-days": options.foreignFileMaxAgeDays ??
      DEFAULT_FOREIGN_FILE_MAX_AGE_DAYS,
    "--now-ms": options.now?.getTime(),
  };
  const output = await runVibecoder([
    "worker-log-cleanup",
    "--log-dir",
    logDir,
    ...Object.entries(flags).flatMap(([flag, value]) =>
      value === undefined ? [] : [flag, String(value)]
    ),
  ], CLEANUP_TIMEOUT_MS);

  const lines = output.split("\n");
  const values = (key: string) =>
    lines.filter((line) => line.startsWith(`${key}=`))
      .map((line) => line.slice(key.length + 1));
  const foreignDeleted = values("foreign").map((name) => `${logDir}/${name}`);
  return {
    deleted: values("deleted").map((name) => `${logDir}/${name}`),
    ...(foreignDeleted.length > 0 ? { foreignDeleted } : {}),
    kept: Number(values("kept")[0]),
    message: values("message")[0] ?? "",
  };
}
