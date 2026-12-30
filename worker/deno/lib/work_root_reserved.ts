import { LANE_WORKTREE_ROOT } from "./lane_worktree.ts";

/**
 * Subdirectory names that are *not* repository clones and must be left
 * alone by the scanner. Without this list the scanner classifies them
 * as "partial" (no `.git`) and deletes them every cycle, only for the
 * owning subsystem to recreate them on the next call.
 *
 * - `logs` — `self_heal_events.ts` writes `${workDir}/logs/self-heal.jsonl`.
 * - `lost+found` — the vibe-work named volume (#4203) is a real ext4
 *   filesystem whose root always carries this root-owned directory; the
 *   worker (uid 1000) cannot remove it, and trying produced a
 *   Permission-denied SELF-HEALING warning every cycle (Issue #4212).
 * - `audit` — `audit_journal.ts` writes the hash-chained mutation journals
 *   to `${WORK_DIR}/audit/`. It has no `.git` and sits untouched between
 *   sweeps, so every housekeeping path treated it as a disposable clone and
 *   deleted the worker's own tamper-evident record — `audit-chain-verify`
 *   then reported `AUDIT_CHAIN_BROKEN` on every swept host (Issue #337).
 * - `worktrees` — `lane_worktree.ts` puts each lane's linked worktree under
 *   `${WORK_DIR}/worktrees/<lane>/<repo>` so lanes stop sharing one clone's
 *   `HEAD`, index and working tree (Issue #394). The directory itself holds
 *   no clone, and removing a live worktree's checkout under the lane using
 *   it is the very collision it exists to prevent.
 */
export const RESERVED_WORKDIR_NAMES: ReadonlySet<string> = new Set([
  "logs",
  "lost+found",
  "audit",
  LANE_WORKTREE_ROOT,
]);

/**
 * Work-root **file** names that belong to a reserved subsystem rather than
 * to a clone: the audit trail's roster and its last-known-non-empty marker,
 * kept beside (not inside) `audit/` precisely so removing the directory
 * cannot remove the expectation (Issues #3949, #270).
 */
export const RESERVED_WORKDIR_FILES: ReadonlySet<string> = new Set([
  "audit.roster.jsonl",
  "audit.roster.seen",
]);

/**
 * Prefix of the sidecars a torn-roster repair preserves (Issue #1202).
 *
 * `audit.roster.jsonl.torn-<n>` holds the bytes a repair moved aside rather
 * than deleted. Letting housekeeping remove them would delete the only copy
 * of the evidence the repair promised to keep.
 */
export const RESERVED_ROSTER_TORN_PREFIX = "audit.roster.jsonl.torn-";

/**
 * Is this work-root entry owned by a subsystem and off-limits to every
 * cleanup sweep? Covers {@link RESERVED_WORKDIR_NAMES} and the audit
 * trail's sibling files, so a sweep that walks files as well as directories
 * (`nukeWorkDir`) cannot half-erase the trail (Issue #337).
 *
 * @param name - Entry name directly under the work root
 * @returns True when the entry must be left alone
 */
export function isReservedWorkRootEntry(name: string): boolean {
  return RESERVED_WORKDIR_NAMES.has(name) ||
    RESERVED_WORKDIR_FILES.has(name) ||
    name.startsWith(RESERVED_ROSTER_TORN_PREFIX);
}
