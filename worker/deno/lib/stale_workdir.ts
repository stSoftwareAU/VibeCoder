/** Transport for the Rust stale-workdir job; shared rescue stays at the audited git chokepoint. */
import { recordFaultEvent } from "./fault_tolerance_counters.ts";
import {
  encodeVibecoderField as field,
  runVibecoder,
} from "./vibecoder_binary.ts";
import {
  pushUnpushedBranches,
  type UnpushedRescueResult,
} from "./unpushed_branch_rescue.ts";
import {
  RESERVED_ROSTER_TORN_PREFIX,
  RESERVED_WORKDIR_FILES,
  RESERVED_WORKDIR_NAMES,
} from "./work_root_reserved.ts";
export const DEFAULT_STALE_WORKDIR_DAYS = 7;
/** Timeout for the read-only classify and preview calls. */
const READ_TIMEOUT_MS = 30_000;
// One call removes one stale clone, or every partial one, some many GB.
const APPLY_TIMEOUT_MS = 600_000;

/** Options for scanning the work directory. */
export interface StaleWorkDirOptions {
  /** Directory containing repository clones (usually WORK_DIR). */
  workDir: string;
  /** Age threshold in days — defaults to {@link DEFAULT_STALE_WORKDIR_DAYS}. */
  maxAgeDays?: number;
  /** Override the "now" clock for testing. Returns epoch seconds. */
  nowFn?: () => number;
  /** Override rescue for tests. */
  rescue?: typeof pushUnpushedBranches;
}

/** Outcome of a single work-directory scan. */
export interface StaleWorkDirResult {
  /** Number of candidate directories inspected. */
  scanned: number;
  /** Names preserved because they are active. */
  active: string[];
  /** Names removed because they were stale (old mtime, no heartbeat). */
  removedStale: string[];
  /** Names removed because they were partial (missing `.git`). */
  removedPartial: string[];
  /**
   * Human-readable error messages collected during the scan, unprefixed: the
   * command prefixes them itself.
   */
  errors: string[];
  /**
   * True when the sweep itself failed: unreadable root or entry, a removal that
   * failed, or no Rust result; a kept clone is only a warning.
   */
  failed: boolean;
}

/** Classification of a single repository work directory. */
export type WorkDirClassification =
  | { kind: "active"; reason: string }
  | { kind: "stale"; reason: string }
  | { kind: "partial"; reason: string };

function reservations(): string {
  return [...RESERVED_WORKDIR_NAMES, ...RESERVED_WORKDIR_FILES].map((n) =>
    `reserved\t${field(n)}\n`
  ).join("") + `prefix\t${field(RESERVED_ROSTER_TORN_PREFIX)}\n`;
}
/** Transport for the Rust classifier: the cleanup's eligibility recheck and its tests. */
export async function classifyWorkDir(
  workDir: string,
  repoDir: string,
  maxAgeSeconds: number,
  now: number,
): Promise<WorkDirClassification> {
  return JSON.parse(
    await runVibecoder([
      "stale-workdir",
      "classify",
      workDir,
      String(maxAgeSeconds),
      String(now),
      repoDir,
    ], READ_TIMEOUT_MS),
  );
}
/** Record a failed step in `total` without ending the sweep. */
function noteFailure(total: StaleWorkDirResult, error: unknown): void {
  const cause = error instanceof Error ? error.message : String(error);
  console.warn(`stale-workdir failed: ${cause}`);
  total.errors.push(cause);
  total.failed = true;
}
/** One log event returned by a Rust job. */
export interface VibecoderLog {
  message: string;
  warning: boolean;
  /** Fault-event detail, present when the job removed something. */
  removed?: string | null;
}
/** Print a Rust job's log events and count its removals. */
export function emitVibecoderLogs(logs: VibecoderLog[]): void {
  for (const log of logs) {
    (log.warning ? console.warn : console.log)(log.message);
    if (log.removed) recordFaultEvent("disk_space_cleanup", log.removed);
  }
}
/** Run one Rust `apply`, emit its events and merge its result into `total`. */
async function applyInto(
  total: StaleWorkDirResult,
  args: string[],
  body: string,
): Promise<void> {
  const output: { result: StaleWorkDirResult; logs: VibecoderLog[] } = JSON
    .parse(
      await runVibecoder(
        ["stale-workdir", "apply", ...args],
        APPLY_TIMEOUT_MS,
        undefined,
        body,
      ),
    );
  emitVibecoderLogs(output.logs);
  const { result } = output;
  total.scanned += result.scanned;
  total.active.push(...result.active);
  total.removedStale.push(...result.removedStale);
  total.removedPartial.push(...result.removedPartial);
  total.errors.push(...result.errors);
  total.failed ||= result.failed;
}
/**
 * Rescue and remove each stale clone in turn, so no rescue ages while others
 * run and a timeout keeps earlier removal logs; then sweep the rest. Never throws.
 */
export async function scanAndCleanupStaleWorkDirs(
  options: StaleWorkDirOptions,
): Promise<StaleWorkDirResult> {
  const args = [
    options.workDir,
    String(
      Math.max(0, options.maxAgeDays ?? DEFAULT_STALE_WORKDIR_DAYS) * 86400,
    ),
    String((options.nowFn ?? (() => Math.floor(Date.now() / 1000)))()),
  ];
  const total: StaleWorkDirResult = {
    scanned: 0,
    active: [],
    removedStale: [],
    removedPartial: [],
    errors: [],
    failed: false,
  };
  let stale: string[];
  try {
    stale = JSON.parse(
      await runVibecoder(
        ["stale-workdir", "preview", ...args],
        READ_TIMEOUT_MS,
        undefined,
        reservations(),
      ),
    );
  } catch (error) {
    noteFailure(total, error);
    return total;
  }
  let handled = "";
  for (const name of stale) {
    try {
      // The preview can be stale by now: an earlier rescue may have taken
      // minutes, and the clone's worker may have renewed its heartbeat since.
      // Only a clone that is still stale is rescued; any other is left for
      // the final sweep to classify again.
      const current = await classifyWorkDir(
        options.workDir,
        `${options.workDir}/${name}`,
        Number(args[1]),
        Number(args[2]),
      );
      if (current.kind !== "stale") continue;
      handled += `skip\t${field(name)}\n`;
      const response: UnpushedRescueResult =
        await (options.rescue ?? pushUnpushedBranches)(
          `${options.workDir}/${name}`,
        );
      const rescue = [
        "rescue",
        field(name),
        response.ok ? "1" : "0",
        field(response.detail),
        response.untrusted ? "1" : "0",
        ...response.pushedBranches.map(field),
      ].join("\t");
      await applyInto(
        total,
        args,
        `${reservations()}only\t${field(name)}\n${rescue}\n`,
      );
    } catch (error) {
      noteFailure(total, error);
    }
  }
  try {
    await applyInto(total, args, reservations() + handled);
  } catch (error) {
    noteFailure(total, error);
  }
  return total;
}
