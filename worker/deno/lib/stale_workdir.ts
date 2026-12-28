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
// One apply call removes every stale clone, some many GB.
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
  /** Human-readable error messages collected during the scan. */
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
/** Test transport for the Rust classifier; goes when its tests move to Rust. */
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
/** Rescue unpushed work, then remove stale and partial clones; never throws. */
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
  try {
    const requests: string[] = JSON.parse(
      await runVibecoder(
        ["stale-workdir", "preview", ...args],
        READ_TIMEOUT_MS,
        undefined,
        reservations(),
      ),
    );
    let body = reservations();
    for (const name of requests) {
      const response: UnpushedRescueResult =
        await (options.rescue ?? pushUnpushedBranches)(
          `${options.workDir}/${name}`,
        );
      body += [
        "rescue",
        field(name),
        response.ok ? "1" : "0",
        field(response.detail),
        response.untrusted ? "1" : "0",
        ...response.pushedBranches.map(field),
      ].join("\t") + "\n";
    }
    const output: {
      result: StaleWorkDirResult;
      logs: { message: string; warning: boolean; removed?: string }[];
    } = JSON.parse(
      await runVibecoder(
        ["stale-workdir", "apply", ...args],
        APPLY_TIMEOUT_MS,
        undefined,
        body,
      ),
    );
    for (const log of output.logs) {
      (log.warning ? console.warn : console.log)(log.message);
      if (log.removed) recordFaultEvent("disk_space_cleanup", log.removed);
    }
    return output.result;
  } catch (error) {
    const message = `stale-workdir failed: ${
      error instanceof Error ? error.message : String(error)
    }`;
    console.warn(message);
    return {
      scanned: 0,
      active: [],
      removedStale: [],
      removedPartial: [],
      errors: [message],
      failed: true,
    };
  }
}
