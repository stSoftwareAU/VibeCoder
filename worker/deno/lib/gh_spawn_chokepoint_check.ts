/**
 * Quality gate check: every `gh` subprocess is spawned by the shared chokepoint
 * in `worker/deno/lib/gh_spawn.ts` (Issue #3703), so the write-repo allow-list
 * and the audit journal cannot be skipped.
 *
 * The rules, allow-list and exemptions live in
 * `container/vibecoder/src/spawn_check.rs`.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import {
  type DirectSpawnScanResult,
  type DirectSpawnViolation,
  runSpawnCheck,
} from "./spawn_chokepoint_scan.ts";

/** A single direct-spawn violation found during scanning. */
export type GhSpawnViolation = DirectSpawnViolation;

/** Result of scanning one or more directories. */
export type GhSpawnCheckResult = DirectSpawnScanResult;

/** The directories the quality gate scans (Issue #1259). */
export const GH_SPAWN_SCAN_DIRS: readonly string[] = [
  "worker/deno/lib",
  "worker/deno/commands",
  "worker/deno/setup",
];

/**
 * Scan one file's text for direct or indirect `gh` spawns, with no allow-list
 * or exemption.
 *
 * @param content - The raw file text.
 * @param repoRelPath - Repo-relative path, recorded on each violation.
 * @returns One violation per offending line.
 */
export async function scanContentForGhSpawn(
  content: string,
  repoRelPath: string,
): Promise<GhSpawnViolation[]> {
  const reply = await runSpawnCheck(
    "gh",
    ["--stdin", repoRelPath],
    undefined,
    content,
  );
  return reply.violations;
}

/**
 * Scan repo-relative directories for `gh` spawns outside the chokepoint.
 *
 * @param repoRoot - Absolute repo root (no trailing slash required).
 * @param relDirs - Repo-relative directories to scan.
 * @param env - Environment the `vibecoder` binary is found and run with.
 * @returns Aggregated violations and the number of files scanned.
 */
export function scanDirectoriesForGhSpawn(
  repoRoot: string,
  relDirs: readonly string[],
  env?: Record<string, string>,
): Promise<GhSpawnCheckResult> {
  return runSpawnCheck("gh", [repoRoot, ...relDirs], env);
}
