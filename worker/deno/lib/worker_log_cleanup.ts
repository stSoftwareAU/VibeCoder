/**
 * Log retention limits that the housekeeping steps, the transcript scan and
 * the hard-kill report share.
 *
 * The retention pass itself is the Rust `worker-log-cleanup` subcommand
 * (`container/vibecoder/src/worker_log_cleanup.rs`), which is given these and
 * holds the limits nothing else uses.
 */

/** Maximum age in days for any worker log, regardless of size (Issue #1902). */
export const DEFAULT_MAX_AGE_DAYS = 3;

/** Hard ceiling on the number of worker-PID.log files retained. */
export const DEFAULT_HARD_CAP_COUNT = 200;

/** Transcript evidence gets its own age and count policy (Issue #3700). */
export const DEFAULT_TRANSCRIPT_MAX_AGE_DAYS = 30;
export const DEFAULT_TRANSCRIPT_HARD_CAP_COUNT = 2000;

/**
 * Pattern that matches agent stream-json transcripts (Issue #4169):
 * `agent-<runid>[-<issue>].jsonl`, including log_rotation.ts backups
 * (`.jsonl.N`) and gzipped forms. Transcripts are debug artefacts, so the
 * separate 30-day / 2,000-file policy applies; tiny transcripts are retained.
 */
export const AGENT_TRANSCRIPT_PATTERN =
  /^agent-vibe-[A-Za-z0-9-]+\.jsonl(\.\d+)?(\.gz)?$/;
