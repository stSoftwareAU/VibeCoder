/**
 * Complete lockfile inventories of a checkout for the advisory commands
 * (Issue #5939): every `deno.lock` in the tree, nested ones included, so a
 * lockfile nobody listed is still qualified and tracked.
 *
 * A pull request is qualified one inventory at a time against the same path in
 * the base checkout. A lockfile the base does not have is compared with an
 * empty one, so all of its exposure is new, and is held to the canonical
 * minimum dependency age: a pull request must not choose its own.
 */
import {
  type AdvisoryQualifyDeps,
  type AdvisoryQualifyResult,
  runAdvisoryQualify,
} from "./advisory_qualify.ts";
import { CANONICAL_MINIMUM_DEPENDENCY_AGE } from "./deno_minimum_dependency_age.ts";

/** One directory entry, as `Deno.readDir` reports it. */
export type DirEntry = Pick<Deno.DirEntry, "name" | "isFile" | "isDirectory">;

export type ReadDir = (path: string) => Promise<DirEntry[]>;

/** The production directory reader. */
export async function readDirEntries(path: string): Promise<DirEntry[]> {
  return await Array.fromAsync(Deno.readDir(path));
}

/** Never part of a repository's own inventory. */
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

/** The config used where the base has no deno.json beside a lockfile. */
export const CANONICAL_CONFIG = JSON.stringify({
  minimumDependencyAge: CANONICAL_MINIMUM_DEPENDENCY_AGE,
});

/** A lockfile with no packages, standing in for one the base lacks. */
const EMPTY_DENO_LOCK = JSON.stringify({ version: "5" });

/** Join a directory and a relative path; "" and "." are the directory itself. */
const join = (dir: string, path: string): string =>
  dir === "" ? path : path === "" ? dir : `${dir}/${path}`;

/** The directory part of a relative path ("" at the root). */
const parent = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

interface Inventory {
  /** Every `deno.lock`, relative to the root, sorted. */
  locks: string[];
  /** The `deno.json` or `deno.jsonc` of each directory that has one. */
  configs: Map<string, string>;
}

/**
 * Every deno.lock under `root` and the Deno config beside each. An unreadable
 * directory rejects: a partial inventory must not read as a complete one.
 * Symbolic links are not followed.
 */
export async function findDenoInventory(
  root: string,
  readDir: ReadDir,
): Promise<Inventory> {
  const locks: string[] = [];
  const configs = new Map<string, string>();
  const pending = [""];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of await readDir(join(root, dir))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (!entry.isFile) {
        continue;
      } else if (entry.name === "deno.lock") {
        locks.push(path);
      } else if (
        entry.name === "deno.json" ||
        (entry.name === "deno.jsonc" && !configs.has(dir))
      ) {
        // Deno reads deno.json first when both are present.
        configs.set(dir, path);
      }
    }
  }
  return { locks: locks.sort(), configs };
}

/** The Deno config beside a lockfile, or undefined when there is none. */
export const configBeside = (
  inventory: Inventory,
  lock: string,
): string | undefined => inventory.configs.get(parent(lock));

/**
 * Qualify every deno.lock of `candidateRoot` against `baseRoot`. Fails when
 * any inventory fails, when either tree cannot be read, and when the candidate
 * has no deno.lock at all, since nothing would then have been scanned.
 */
export async function runAdvisoryQualifyTree(
  options: { baseRoot: string; candidateRoot: string; summaryFile?: string },
  deps: AdvisoryQualifyDeps & { readDir: ReadDir },
): Promise<AdvisoryQualifyResult> {
  const { baseRoot, candidateRoot } = options;
  let base: Inventory;
  let candidate: Inventory;
  try {
    [base, candidate] = await Promise.all([
      findDenoInventory(baseRoot, deps.readDir),
      findDenoInventory(candidateRoot, deps.readDir),
    ]);
  } catch (error: unknown) {
    return {
      success: false,
      message: `advisory-qualify: cannot list the lockfiles: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (candidate.locks.length === 0) {
    return {
      success: false,
      message:
        "advisory-qualify: the candidate has no deno.lock, so no dependency was scanned; commit one",
    };
  }

  const results = await Promise.all(candidate.locks.map(async (lock) => {
    const baseLock = join(baseRoot, lock);
    const baseConfig = configBeside(base, lock);
    const config = join(
      baseRoot,
      baseConfig ?? join(parent(lock), "deno.json"),
    );
    const known = base.locks.includes(lock);
    const result = await runAdvisoryQualify({
      baseLock,
      candidateLock: join(candidateRoot, lock),
      config,
      inventory: lock,
      summaryFile: options.summaryFile,
    }, {
      ...deps,
      readTextFile: (path) =>
        !known && path === baseLock
          ? Promise.resolve(EMPTY_DENO_LOCK)
          : baseConfig === undefined && path === config
          ? Promise.resolve(CANONICAL_CONFIG)
          : deps.readTextFile(path),
    });
    return { lock, result };
  }));
  const removed = base.locks.filter((l) => !candidate.locks.includes(l));
  return {
    success: results.every((r) => r.result.success),
    message: [
      ...results.map((r) => `${r.lock}\n${r.result.message}`),
      ...removed.map((l) => `${l}\nremoved by this change`),
    ].join("\n\n"),
  };
}
