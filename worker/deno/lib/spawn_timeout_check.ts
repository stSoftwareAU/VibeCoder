/**
 * Quality gate check: every worker subprocess spawn carries an explicit
 * timeout (Issue #4248).
 *
 * The rules and the exempt chokepoint modules live in
 * `container/vibecoder/src/spawn_check.rs`.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { runSpawnCheck } from "./spawn_chokepoint_scan.ts";

/** How an offending call skipped its timeout. */
export type SpawnTimeoutKind = "deno-command" | "run-with-timeout";

/** One spawn that carries no explicit timeout. */
export interface SpawnTimeoutViolation {
  /** Repo-relative path of the offending file. */
  file: string;
  /** 1-based line number of the offending call. */
  line: number;
  /** Trimmed text of that line. */
  text: string;
  /** Which shape was missing its timeout. */
  kind: SpawnTimeoutKind;
}

/** Offences found in one scan, plus how many files were read. */
export interface SpawnTimeoutScanResult {
  offences: SpawnTimeoutViolation[];
  filesScanned: number;
}

/** Directories the quality gate scans for an untimed spawn. */
export const SPAWN_TIMEOUT_SCAN_DIRS: readonly string[] = [
  "worker/deno/lib",
  "worker/deno/commands",
];

/**
 * Scan one file for spawns that carry no explicit timeout.
 *
 * @param content - Raw file text.
 * @param repoRelPath - Repo-relative path recorded on each offence.
 */
export async function scanContentForSpawnTimeout(
  content: string,
  repoRelPath: string,
): Promise<SpawnTimeoutViolation[]> {
  const reply = await runSpawnCheck(
    "timeout",
    ["--stdin", repoRelPath],
    undefined,
    content,
  );
  // `runSpawnCheck` has validated each `kind`.
  return reply.violations as SpawnTimeoutViolation[];
}

/**
 * Scan repo-relative directories for spawns without an explicit timeout.
 * Chokepoint modules and test files are skipped.
 *
 * @param env - Environment the `vibecoder` binary is found and run with.
 */
export async function scanDirectoriesForSpawnTimeout(
  repoRoot: string,
  relDirs: readonly string[],
  env?: Record<string, string>,
): Promise<SpawnTimeoutScanResult> {
  const reply = await runSpawnCheck("timeout", [repoRoot, ...relDirs], env);
  return {
    offences: reply.violations as SpawnTimeoutViolation[],
    filesScanned: reply.filesScanned,
  };
}
