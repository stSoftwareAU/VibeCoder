/**
 * Quality gate check: every `git` subprocess is spawned by the shared chokepoint
 * in `worker/deno/lib/git_timeout.ts` (Issue #1214), so the timeout, the audit
 * journal and the work-volume fault detector cannot be skipped.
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

export type {
  DirectSpawnScanResult as GitSpawnCheckResult,
  DirectSpawnViolation as GitSpawnViolation,
};

/** The directories the quality gate scans (Issue #1259). */
export const GIT_SPAWN_SCAN_DIRS: readonly string[] = [
  "worker/deno/lib",
  "worker/deno/commands",
  "worker/deno/setup",
];

/**
 * Scan one file's text for direct or indirect `git` spawns, with no allow-list
 * or exemption.
 *
 * @param content - The raw file text.
 * @param repoRelPath - Repo-relative path, recorded on each violation.
 * @returns One violation per offending line.
 */
export async function scanContentForGitSpawn(
  content: string,
  repoRelPath: string,
): Promise<DirectSpawnViolation[]> {
  const reply = await runSpawnCheck(
    "git",
    ["--stdin", repoRelPath],
    undefined,
    content,
  );
  return reply.violations;
}

/**
 * Scan repo-relative directories for `git` spawns outside the chokepoint.
 * Co-located `*_test.ts` files are skipped.
 *
 * @param repoRoot - Absolute repo root (no trailing slash required).
 * @param relDirs - Repo-relative directories to scan.
 * @param env - Environment the `vibecoder` binary is found and run with.
 * @returns Aggregated violations and the number of files scanned.
 */
export function scanDirectoriesForGitSpawn(
  repoRoot: string,
  relDirs: readonly string[],
  env?: Record<string, string>,
): Promise<DirectSpawnScanResult> {
  return runSpawnCheck("git", [repoRoot, ...relDirs], env);
}
