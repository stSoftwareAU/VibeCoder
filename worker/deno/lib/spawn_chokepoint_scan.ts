/**
 * What the source-scanning quality-gate checks share: the violation and result
 * shapes, the walk over `.ts` files, and the call to `vibecoder spawn-check`,
 * the scanner behind the `gh` spawn, `git` spawn and spawn-timeout checks.
 *
 * The spawn chokepoint rules themselves live in
 * `container/vibecoder/src/spawn_check.rs`.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { runVibecoder, VIBECODER_BINARY } from "./vibecoder_binary.ts";

/** A single direct-spawn violation found during scanning. */
export interface DirectSpawnViolation {
  /** Repo-relative path of the offending file. */
  file: string;
  /** 1-based line number of the offending spawn. */
  line: number;
  /** Trimmed text of the offending line. */
  text: string;
}

/** Result of scanning one or more directories. */
export interface DirectSpawnScanResult {
  violations: DirectSpawnViolation[];
  filesScanned: number;
}

/**
 * Recursively walk a directory yielding `.ts` file paths (absolute).
 *
 * Exported for the sibling static checks that scan the same tree
 * (Issue #1242) — the walk is identical, so it lives here once.
 *
 * @param dir - Absolute directory to walk; a missing directory yields nothing.
 * @param excludeTests - Skip `*_test.ts` files.
 */
export async function* walkTsFiles(
  dir: string,
  excludeTests: boolean,
): AsyncGenerator<string> {
  let entries: Deno.DirEntry[];
  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch {
    // Directory does not exist — yield nothing.
    return;
  }
  for (const entry of entries) {
    const fullPath = `${dir}/${entry.name}`;
    if (entry.isDirectory) {
      yield* walkTsFiles(fullPath, excludeTests);
    } else if (entry.isFile && entry.name.endsWith(".ts")) {
      if (excludeTests && entry.name.endsWith("_test.ts")) continue;
      yield fullPath;
    }
  }
}

/** Which of the three checks to run. */
export type SpawnCheck = "gh" | "git" | "timeout";

/** One violation as the scanner reports it. */
export interface SpawnCheckViolation {
  file: string;
  line: number;
  text: string;
  /** Set by the `timeout` check only. */
  kind?: string;
}

/** A validated reply. */
export interface SpawnCheckReply {
  filesScanned: number;
  violations: SpawnCheckViolation[];
}

/** Budget for one scan. */
const SPAWN_CHECK_TIMEOUT_MS = 60_000;

function malformed(field: string, expected: string): never {
  throw new Error(
    `spawn-check: malformed reply: \`${field}\` is not ${expected}`,
  );
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    malformed(field, "an object");
  }
  return value as Record<string, unknown>;
}

function count(value: unknown, field: string, least: number): number {
  if (!Number.isInteger(value) || (value as number) < least) {
    malformed(field, `an integer of at least ${least}`);
  }
  return value as number;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string") malformed(field, "a string");
  return value;
}

/** Read the reply, throwing on anything that could pass for a clean scan. */
function parseReply(check: SpawnCheck, stdout: string): SpawnCheckReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    malformed("stdout", "JSON");
  }
  const reply = record(parsed, "reply");
  const filesScanned = count(reply.filesScanned, "filesScanned", 0);
  if (!Array.isArray(reply.violations)) malformed("violations", "an array");
  const violations = reply.violations.map((entry: unknown, index: number) => {
    const at = `violations[${index}]`;
    const fields = record(entry, at);
    const violation: SpawnCheckViolation = {
      file: text(fields.file, `${at}.file`),
      line: count(fields.line, `${at}.line`, 1),
      text: text(fields.text, `${at}.text`),
    };
    if (check === "timeout") {
      violation.kind = text(fields.kind, `${at}.kind`);
      if (
        violation.kind !== "deno-command" &&
        violation.kind !== "run-with-timeout"
      ) {
        malformed(`${at}.kind`, "a known kind");
      }
    }
    return violation;
  });
  return { filesScanned, violations };
}

/**
 * Run one check.
 *
 * @param check - Which check.
 * @param args - What follows the check name on the command line.
 * @param env - Environment the binary is found and run with.
 * @param stdin - The source text, for a `--stdin` scan.
 * @throws When the binary cannot be run, exits non-zero or replies with
 *   anything but a well-formed report.
 */
export async function runSpawnCheck(
  check: SpawnCheck,
  args: readonly string[],
  env?: Record<string, string>,
  stdin?: string,
): Promise<SpawnCheckReply> {
  const stdout = await runVibecoder(
    ["spawn-check", check, ...args],
    SPAWN_CHECK_TIMEOUT_MS,
    VIBECODER_BINARY,
    stdin,
    env,
  );
  return parseReply(check, stdout);
}
