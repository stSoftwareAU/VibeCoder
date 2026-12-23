/**
 * Per-repo merged-PR sweep state (Issue #4255, #2828).
 *
 * `cleanupMergedPrBranches` re-assessed the same last-30 merged PRs per
 * repo on every cycle — up to 28 × 30 × 2 GraphQL `pr list` calls to
 * delete, typically, zero branches. The processed set records which
 * merged PRs were already swept per repo so the next cycle skips them; on a
 * quiet repo the sweep then costs one list call.
 *
 * Same shape as the per-host scan cursor (#2427): a small JSON file in
 * `WORK_DIR`, written tempfile-then-rename so a crash mid-write cannot
 * truncate the live file. A missing or corrupt file reads as empty — the
 * sweep just pays the full cost once and re-persists.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import type { Logger } from "../types.ts";
import { atomicWrite } from "./file_utils.ts";
import { defaultLogger } from "./logger.ts";

/** Resolve the watermark file path for a work directory. */
export function mergedSweepWatermarkPath(workDir: string): string {
  return `${workDir}/merged_sweep_watermarks.json`;
}

/**
 * Watermark file for the Close-Issues-for-Merged-PRs reconciler
 * (Issue #4256). A separate file from the branch-cleanup sweep: the two
 * passes advance independently — a branch can be swept while its issue
 * reconciliation is still held back, and vice versa.
 */
export function mergedReconcileWatermarkPath(workDir: string): string {
  return `${workDir}/merged_reconcile_watermarks.json`;
}

/**
 * State file for the merged-PR issue sweep (Issue #1477). Its own file, for
 * the same reason as the reconciler's: the three merged-PR passes record
 * independently, each leaving unrecorded what it alone left undone.
 */
export function mergedIssueSweepWatermarkPath(workDir: string): string {
  return `${workDir}/merged_issue_sweep_watermarks.json`;
}

// ---------------------------------------------------------------------------
// v2: merge-order-independent processed set (Issue #2828).
//
// A number watermark skips every PR `<= mark`, so a lower-numbered PR that
// merges after a higher-numbered one is never processed. The v2 store records
// the exact set of processed PR numbers per repo instead, pruned to the
// fetched merged-PR window so the file stays bounded.
// ---------------------------------------------------------------------------

/** One repo's entry in the v2 state. */
interface RepoSweepEntry {
  /** PRs that need no further look, pruned to the fetched window. */
  processed: number[];
  /**
   * PRs whose external-action hold still stands (Issue #6094). Not pruned to
   * the window: a hold can outlast it, and its PR must still be re-examined.
   * Omitted when there are none; only the reconciler writes it.
   */
  held?: number[];
}

/** v2 on-disk and in-memory shape: PR numbers per "owner/repo". */
export interface ProcessedSweepState {
  version: 2;
  repos: Record<string, RepoSweepEntry>;
}

/** A fresh, empty v2 state. */
export function emptyProcessedSweepState(): ProcessedSweepState {
  return { version: 2, repos: {} };
}

function isPrNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function normalise(numbers: readonly number[]): number[] {
  return [...new Set(numbers.filter(isPrNumber))].sort((a, b) => a - b);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a v2 document; `undefined` when its shape is not a valid v2. */
function parseV2(
  parsed: Record<string, unknown>,
  path: string,
  logger: Pick<Logger, "warn">,
): ProcessedSweepState | undefined {
  if (!isPlainObject(parsed.repos)) return undefined;
  const entries: [string, RepoSweepEntry][] = [];
  for (const [repo, entry] of Object.entries(parsed.repos)) {
    if (!isPlainObject(entry) || !Array.isArray(entry.processed)) {
      return undefined;
    }
    const invalid = entry.processed.filter((n) => !isPrNumber(n));
    if (invalid.length > 0) {
      logger.warn(
        `Merged-PR sweep state ${path}: dropped ${invalid.length} invalid PR number(s) for ${repo}`,
      );
    }
    const held = Array.isArray(entry.held) ? normalise(entry.held) : [];
    entries.push([repo, {
      processed: normalise(entry.processed),
      ...(held.length > 0 ? { held } : {}),
    }]);
  }
  // fromEntries defines own properties, so a "__proto__" key cannot re-parent.
  return { version: 2, repos: Object.fromEntries(entries) };
}

/**
 * Load the v2 processed set. A missing file or a legacy v1 number map reads
 * as empty, so the first run after deploy re-examines the whole window (the
 * catch-up). A corrupt file also reads as empty, and is logged as a warning.
 */
export async function loadProcessedSweepState(
  path: string,
  logger: Pick<Logger, "warn"> = defaultLogger,
): Promise<ProcessedSweepState> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return emptyProcessedSweepState();
    }
    logger.warn(
      `Merged-PR sweep state ${path} unreadable (${
        errorMessage(error)
      }); starting from empty`,
    );
    return emptyProcessedSweepState();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    logger.warn(
      `Merged-PR sweep state ${path} is not valid JSON (${
        errorMessage(error)
      }); starting from empty`,
    );
    return emptyProcessedSweepState();
  }

  if (isPlainObject(parsed)) {
    // Legacy v1 `Record<string, number>` — no `version` key. Empty on purpose.
    if (!("version" in parsed)) return emptyProcessedSweepState();
    if (parsed.version === 2) {
      const state = parseV2(parsed, path, logger);
      if (state) return state;
    }
  }
  logger.warn(
    `Merged-PR sweep state ${path} has an unrecognised shape; starting from empty`,
  );
  return emptyProcessedSweepState();
}

/** Persist the v2 processed set atomically. Errors propagate to the caller. */
export async function saveProcessedSweepState(
  path: string,
  state: ProcessedSweepState,
): Promise<void> {
  await atomicWrite({
    targetFile: path,
    content: JSON.stringify(state, null, 2) + "\n",
  });
}

/** `repo`'s own entry, or `undefined` when the repo has none recorded. */
function entryFor(
  state: ProcessedSweepState,
  repo: string,
): RepoSweepEntry | undefined {
  return Object.hasOwn(state.repos, repo) ? state.repos[repo] : undefined;
}

/** `repo`'s processed numbers, or `undefined` when the repo has none recorded. */
function processedFor(
  state: ProcessedSweepState,
  repo: string,
): number[] | undefined {
  return entryFor(state, repo)?.processed;
}

/** `repo`'s PRs whose external-action hold still stands (Issue #6094). */
export function heldPrs(state: ProcessedSweepState, repo: string): number[] {
  return [...entryFor(state, repo)?.held ?? []];
}

/** Return a new state with `repo`'s held PRs replaced by `prNumbers`. */
export function withHeldPrs(
  state: ProcessedSweepState,
  repo: string,
  prNumbers: readonly number[],
): ProcessedSweepState {
  const held = normalise(prNumbers);
  return {
    version: 2,
    repos: {
      ...state.repos,
      [repo]: {
        processed: processedFor(state, repo) ?? [],
        ...(held.length > 0 ? { held } : {}),
      },
    },
  };
}

/** Whether `prNumber` has already been processed for `repo`. */
export function isProcessed(
  state: ProcessedSweepState,
  repo: string,
  prNumber: number,
): boolean {
  return processedFor(state, repo)?.includes(prNumber) ?? false;
}

/** Return a new state with `prNumber` recorded as processed for `repo`. */
export function markProcessed(
  state: ProcessedSweepState,
  repo: string,
  prNumber: number,
): ProcessedSweepState {
  if (!isPrNumber(prNumber)) {
    throw new RangeError(`Invalid PR number for ${repo}: ${prNumber}`);
  }
  const current = processedFor(state, repo) ?? [];
  return {
    version: 2,
    repos: {
      ...state.repos,
      [repo]: {
        ...entryFor(state, repo),
        processed: normalise([...current, prNumber]),
      },
    },
  };
}

/**
 * Return a new state keeping only `repo`'s numbers still present in the
 * fetched merged-PR window, so the stored set stays bounded by the window.
 * Call it only after a successful fetch — a partial window forgets PRs.
 */
export function pruneToWindow(
  state: ProcessedSweepState,
  repo: string,
  windowPrNumbers: readonly number[],
): ProcessedSweepState {
  const current = processedFor(state, repo);
  if (!current) return state;
  const window = new Set(windowPrNumbers);
  return {
    version: 2,
    repos: {
      ...state.repos,
      [repo]: {
        ...entryFor(state, repo),
        processed: current.filter((n) => window.has(n)),
      },
    },
  };
}
