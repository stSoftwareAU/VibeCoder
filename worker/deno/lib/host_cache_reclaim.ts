/**
 * Host build-cache reclaim (Issue #4498).
 *
 * ## What went wrong
 *
 * A host sat below its disk claiming floor for 25 hours with about 150 GB of
 * regenerable build output on it: stale cargo `target` directories left in
 * `/tmp` and under `~/src`. Nothing on the host knew how to reclaim them, so
 * the floor never cleared and the worker stayed parked.
 *
 * ## The design
 *
 * - A build cache is a directory whose `CACHEDIR.TAG` file carries the cargo
 *   signature line from the CACHEDIR.TAG specification. Nothing is inferred
 *   from a directory name.
 * - Every candidate must pass each guard, or it is skipped and the reason is
 *   reported: it has not been touched within the minimum age, no running
 *   process holds it open, it holds no `.git` entry, and it neither contains
 *   nor equals a protected path (the launcher's base directory, the cwd).
 * - The walk never follows symlinks, never descends into a tagged directory
 *   or a hidden one other than `.claude` (agent worktrees), never treats a
 *   root as a candidate, and stops at a fixed depth (Issue #5744).
 * - The reclaim acts when free space is below floor + headroom, where the
 *   headroom is the larger of the configured one and the cargo build headroom
 *   (Issue #4540): above the floor but short of the cargo headroom, the worker
 *   claims nothing it can build in a cargo repository, so that band needs the
 *   reclaim as much as the floor does. It removes the oldest eligible caches
 *   first and stops once observed host free space reaches that target.
 *   Without a probe it retains the explicitly labelled size estimate.
 *   A failed probe stops further removals and is reported separately.
 * - The routine sweep (Issue #5744) runs on every launch, whatever the free
 *   space: past the target, a cache idle longer than the routine age (a week
 *   by default) is still removed, under every guard above. Caches pile up
 *   between crises otherwise, and the host parks before the reclaim acts.
 * - If the process table cannot be read, nothing is removed. A cache that
 *   cannot be proven idle is not deleted. On POSIX the table includes lsof's
 *   open-file names, so an lsof that cannot run or times out removes nothing
 *   too, and says so.
 *
 * Every environment probe is injectable. The tests run against real temporary
 * directories with the process table and sizes supplied by the test.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  isAbsolutePath,
  joinPath,
  type LauncherPathStyle,
  separatorFor,
} from "./host_path_style.ts";
import { resolveOwnUid } from "./private_cache_dir.ts";
import { runWithTimeout } from "./subprocess_timeout.ts";
import { probeDiskReading } from "./host_disk.ts";

/** The file a cache directory carries, per the CACHEDIR.TAG specification. */
export const CACHEDIR_TAG_FILENAME = "CACHEDIR.TAG";

/**
 * The first line of a cargo cache tag (the CACHEDIR.TAG specification's
 * signature). A tag with any other first line marks nothing this reclaim may
 * remove.
 */
export const CACHEDIR_TAG_SIGNATURE =
  "Signature: 8a477f597d28d172789f06886806bc55";

/** Defaults for the `.config.json` keys (Issue #4498). */
export const DEFAULT_MIN_AGE_HOURS = 24;
export const DEFAULT_HEADROOM_GB = 10;

/**
 * Default for the routine sweep's idle age (Issue #5744): a cache untouched
 * for a week is removed on any launch, whatever the free space.
 */
export const DEFAULT_ROUTINE_AGE_HOURS = 168;

/**
 * How deep under each root candidates are sought: a root's children are depth
 * 1, so `root/a/b/c/d/e/f` is a candidate at depth 6 and nothing deeper is
 * seen. Six reaches an agent worktree's target,
 * `~/src/<repo>/.claude/worktrees/<name>/target` (depth 5), with one level
 * to spare (Issue #5744).
 */
export const DEFAULT_WALK_DEPTH = 6;

/** A hidden directory the walk still descends into: agent worktrees live there. */
export const WALKED_HIDDEN_DIRECTORY = ".claude";

/** Per-call budget for `du` and for the portable walk; over it is unmeasured. */
export const DU_TIMEOUT_MS = 60_000;

/** How much of a CACHEDIR.TAG is read: far more than the signature line needs. */
export const TAG_READ_BYTES = 512;

/** Upper bound on the entries one portable size walk visits. */
export const SIZE_WALK_MAX_ENTRIES = 500_000;

const PROCESS_TIMEOUT_MS = 30_000;
const LARGEST_DIRECTORY_COUNT = 8;
const GIB = 1_073_741_824;
const HOUR_MS = 3_600_000;

/** `.config.json` keys (host settings live in the file, never in env vars). */
export const HOST_CACHE_RECLAIM_ENABLED_KEY = "host_cache_reclaim_enabled";
export const HOST_CACHE_RECLAIM_MIN_AGE_KEY =
  "host_cache_reclaim_min_age_hours";
export const HOST_CACHE_RECLAIM_HEADROOM_KEY = "host_cache_reclaim_headroom_gb";
export const HOST_CACHE_RECLAIM_ROOTS_KEY = "host_cache_reclaim_roots";
export const HOST_CACHE_RECLAIM_ROUTINE_AGE_KEY =
  "host_cache_reclaim_routine_age_hours";

/** One entry of a directory listing. Symlinks are never followed. */
export interface FsEntry {
  name: string;
  isDirectory: boolean;
  isSymlink: boolean;
}

/** Metadata of one path, read without following a symlink. */
export interface FsStat {
  isSymlink: boolean;
  isDirectory: boolean;
  isFile: boolean;
  /** Last modification, ms since the epoch; null when the platform has none. */
  mtimeMs: number | null;
  /** Owning user id; null where the platform has none (Windows). */
  uid: number | null;
  /** Permission bits (`st_mode`); null where the platform has none. */
  mode: number | null;
}

/** What a `CACHEDIR.TAG` path holds. */
export type CacheTagReading =
  | { state: "absent" }
  | { state: "file"; text: string }
  | { state: "unreadable"; reason: string };

/** The filesystem the walk reads. Real Deno APIs unless a test injects one. */
export interface HostCacheFs {
  /** The entries of a directory. Throws when it cannot be read. */
  readDir(path: string): Promise<FsEntry[]>;
  /** Metadata without following symlinks; null when the path does not exist. */
  lstat(path: string): Promise<FsStat | null>;
  /** The state of a tag file; never follows a symlink. */
  readTagFile(path: string): Promise<CacheTagReading>;
  /** The resolved path; null when it does not exist. */
  realPath(path: string): Promise<string | null>;
}

/** Everything environment-dependent the reclaim touches. */
export interface HostCacheReclaimDeps {
  /** Re-read the launcher's host filesystem after removal; null means unknown. */
  readFreeBytes?: () => Promise<number | null>;
  now(): number;
  /**
   * Lines of text from the process table and the processes' working
   * directories. Throwing, or returning nothing usable, removes nothing.
   */
  processSnapshot(): Promise<string[]>;
  /** Size of a directory in bytes; null when it cannot be measured. */
  dirSizeBytes(path: string): Promise<number | null>;
  /** Removes a directory tree without following its symlinks. */
  remove(path: string): Promise<void>;
  fs: HostCacheFs;
  /**
   * The uid of the account running the reclaim. A candidate is removed only
   * when it and every directory between its root and it belong to this uid
   * (#4500 review). Null when it cannot be determined: on Windows the
   * ownership check does not apply, elsewhere every removal is declined.
   */
  ownerUid: number | null;
  /** The host's path spelling, for joins and boundary checks. */
  style: LauncherPathStyle;
}

/** What one reclaim run is asked to do. */
export interface HostCacheReclaimOptions {
  /** Free bytes on the host now. */
  freeBytes: number;
  /** The claiming floor, in bytes. */
  floorBytes: number;
  /** How far past the floor the reclaim keeps going once it has started. */
  headroomBytes: number;
  /**
   * The free space a cargo build needs above the floor (Issue #4540). The
   * reclaim acts below floor + the larger of this and `headroomBytes`, and
   * stops there. Omitted: 0, so the floor plus `headroomBytes` alone.
   */
  cargoHeadroomBytes?: number;
  /** A cache touched more recently than this is fresh and kept. */
  minAgeMs: number;
  /**
   * The routine sweep (Issue #5744): a cache idle at least this long is
   * removed whatever the free space, after any removals the target needs.
   * Omitted: no routine sweep, so a host at or above its target is left alone.
   */
  routineMinAgeMs?: number;
  /** Directories to walk for caches. */
  roots: string[];
  /** Paths a candidate may not contain or equal. */
  protect: string[];
  /** Walk depth; defaults to {@link DEFAULT_WALK_DEPTH}. */
  maxDepth?: number;
}

/** One cache directory the reclaim removed. */
export interface HostCacheRemoval {
  path: string;
  /** Bytes removed; null when the size could not be measured. */
  bytes: number | null;
  /** Time since the cache was last touched, in ms. */
  idleMs: number;
  /**
   * True when the routine sweep removed it: the target was already met and
   * it had been idle past the routine age (Issue #5744).
   */
  routine: boolean;
}

/** One candidate or root the reclaim declined, and why. */
export interface HostCacheSkip {
  path: string;
  reason: string;
}

/** The outcome of one reclaim run. */
export interface HostCacheReclaimResult {
  removed: HostCacheRemoval[];
  skipped: HostCacheSkip[];
  /** Estimated free bytes after the run: free at the start plus removed bytes. */
  freeBytesAfter: number;
  /** Observed host free bytes, distinct from the sum of removed cache sizes. */
  measuredFreeBytesAfter?: number;
  /** Stop removing caches when the requested host observation fails. */
  diskProbeError?: string;
  /**
   * floor + the larger headroom: below it the reclaim acts, and it stops once
   * measured free space reaches it (the estimate when no probe is supplied).
   */
  targetBytes: number;
  /** Bytes still missing to clear the floor; zero once the floor is cleared. */
  shortBytes: number;
  /**
   * Set when the initial process table or a pre-removal refresh could not be
   * read. No further cache is removed; earlier completed removals remain in
   * `removed`. The caller must report the failure.
   */
  processTableError?: string;
}

/** One directory and its size, for naming where the space went. */
export interface HostDirectorySize {
  path: string;
  /** Bytes; null when the size timed out or failed (unmeasured, not dropped). */
  bytes: number | null;
}

/** The host's path spelling, from the platform the worker runs on. */
export function hostPathStyle(): LauncherPathStyle {
  return Deno.build.os === "windows" ? "windows" : "posix";
}

/** Measure the same host filesystem whose floor the launcher supplied. */
export async function probeReclaimFreeBytes(
  path: string,
  style: LauncherPathStyle = hostPathStyle(),
  run: typeof runWithTimeout = runWithTimeout,
): Promise<number | null> {
  if (style !== "windows") {
    return (await probeDiskReading(path))?.availableBytes ?? null;
  }
  // A PowerShell single-quoted literal treats every character as data.
  const literal = "'" + path.replaceAll("'", "''") + "'";
  const result = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `[System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot(${literal})).AvailableFreeSpace`,
  ], { timeoutMs: 10_000 });
  if (!result.ok || result.value.timedOut || !result.value.success) return null;
  const text = result.value.stdout.trim();
  if (!/^\d+$/.test(text)) return null;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound;
}

/**
 * The first {@link TAG_READ_BYTES} bytes of a tag file (#4500 review). The
 * walk reads a tag in world-writable scratch directories, so a huge or sparse
 * file named CACHEDIR.TAG must not be loaded whole. A first line longer than
 * the prefix is cut short and so cannot equal the signature.
 */
async function readTagPrefix(path: string): Promise<string> {
  const file = await Deno.open(path, { read: true });
  try {
    const buffer = new Uint8Array(TAG_READ_BYTES);
    let filled = 0;
    while (filled < TAG_READ_BYTES) {
      const n = await file.read(buffer.subarray(filled));
      if (n === null) break;
      filled += n;
    }
    return new TextDecoder().decode(buffer.subarray(0, filled));
  } finally {
    file.close();
  }
}

/** The real filesystem, read without following symlinks. */
export const realHostCacheFs: HostCacheFs = {
  async readDir(path) {
    const entries: FsEntry[] = [];
    for await (const entry of Deno.readDir(path)) {
      entries.push({
        name: entry.name,
        isDirectory: entry.isDirectory,
        isSymlink: entry.isSymlink,
      });
    }
    return entries;
  },

  async lstat(path) {
    try {
      const info = await Deno.lstat(path);
      return {
        isSymlink: info.isSymlink,
        isDirectory: info.isDirectory,
        isFile: info.isFile,
        mtimeMs: info.mtime?.getTime() ?? null,
        uid: info.uid,
        mode: info.mode,
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  },

  async readTagFile(path) {
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(path);
    } catch (error) {
      if (isNotFound(error)) return { state: "absent" };
      return {
        state: "unreadable",
        reason: `${CACHEDIR_TAG_FILENAME} cannot be inspected (${
          errorText(error)
        })`,
      };
    }
    if (info.isSymlink) {
      return {
        state: "unreadable",
        reason: `${CACHEDIR_TAG_FILENAME} is a symbolic link`,
      };
    }
    if (!info.isFile) {
      return {
        state: "unreadable",
        reason: `${CACHEDIR_TAG_FILENAME} is not a regular file`,
      };
    }
    try {
      return { state: "file", text: await readTagPrefix(path) };
    } catch (error) {
      return {
        state: "unreadable",
        reason: `${CACHEDIR_TAG_FILENAME} cannot be read (${errorText(error)})`,
      };
    }
  },

  async realPath(path) {
    try {
      return await Deno.realPath(path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  },
};

/**
 * The production process snapshot (Issue #4498).
 *
 * POSIX: `ps -axww -o command=`, plus, from `lsof`, the names of the files
 * each process holds as its working directory (`cwd`) and its program text
 * (`txt`), and on Linux its memory-mapped files (`mem`: shared libraries and
 * other mapped files). So a binary started by a relative path, such as
 * `./target/release/server`, still holds its cache open through the absolute
 * executable path lsof reports.
 *
 * Windows: each process's command line and its absolute image path
 * (`ExecutablePath`) from `Get-CimInstance Win32_Process`, so a server started
 * as `target\release\server.exe` still holds its cache.
 *
 * A cache that cannot be proven idle is not deleted, so this throws, and the
 * reclaim removes nothing and reports why, when the snapshot is incomplete:
 * `ps` or PowerShell fails or times out, or lsof cannot be started (not
 * installed), times out, or exits non-zero without naming a single file. A
 * non-zero lsof exit that still lists files is accepted, because lsof exits 1
 * whenever it could not inspect some process (another user's, or one that
 * exited during the scan).
 *
 * `run` and `os` are injectable so a test can supply the process table.
 */
export async function defaultProcessSnapshot(
  style: LauncherPathStyle,
  run: typeof runWithTimeout = runWithTimeout,
  os: typeof Deno.build.os = Deno.build.os,
): Promise<string[]> {
  if (style === "windows") {
    const ps = await run("powershell", [
      "-NoProfile",
      "-Command",
      WINDOWS_PROCESS_QUERY,
    ], { timeoutMs: PROCESS_TIMEOUT_MS });
    return requireOutput(ps, "powershell Get-CimInstance").split(/\r?\n/);
  }

  const ps = await run("ps", ["-axww", "-o", "command="], {
    timeoutMs: PROCESS_TIMEOUT_MS,
  });
  const lines = requireOutput(ps, "ps -axww -o command=").split("\n");
  const lsofArgs = ["-w", "-a", "-d", lsofDescriptors(os), "-Fn"];
  const label = `lsof ${lsofArgs.join(" ")}`;
  let lsof: Awaited<ReturnType<typeof runWithTimeout>>;
  try {
    lsof = await run("lsof", lsofArgs, { timeoutMs: PROCESS_TIMEOUT_MS });
  } catch (error) {
    throw new Error(
      `${label} could not run (${errorText(error)}); the open-file check ` +
        "is needed to prove a cache idle",
    );
  }
  if (!lsof.ok) {
    throw new Error(
      `${label} could not run (${lsof.error.message}); the open-file check ` +
        "is needed to prove a cache idle",
    );
  }
  if (lsof.value.timedOut) {
    throw new Error(
      `${label} timed out; the open-file check is needed to prove a cache idle`,
    );
  }
  let named = 0;
  for (const line of lsof.value.stdout.split("\n")) {
    // `-Fn` names each field; only the `n` lines carry a file name. The
    // `p` (process id) and `f` (descriptor) lines are dropped.
    if (line.startsWith("n")) {
      lines.push(line.slice(1));
      named++;
    }
  }
  if (!lsof.value.success && named === 0) {
    const stderr = lsof.value.stderr.trim();
    throw new Error(
      `${label} exited ${lsof.value.code} and named no open file` +
        `${stderr ? `: ${stderr}` : ""}`,
    );
  }
  return lines;
}

/**
 * The PowerShell query behind the Windows process snapshot: one line for each
 * process's command line and one for its image path. A process whose value is
 * null (a system process, or one this account cannot inspect) prints nothing
 * for it.
 */
export const WINDOWS_PROCESS_QUERY =
  "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine; $_.ExecutablePath }";

/**
 * The lsof descriptor list the held-open guard reads (Issue #4498): the
 * working directory and program text everywhere, plus memory-mapped files on
 * Linux, whose lsof reports them as `mem`.
 */
export function lsofDescriptors(os: typeof Deno.build.os): string {
  return os === "linux" ? "cwd,txt,mem" : "cwd,txt";
}

function requireOutput(
  result: Awaited<ReturnType<typeof runWithTimeout>>,
  label: string,
): string {
  if (!result.ok) {
    throw new Error(`${label} could not run (${result.error.message})`);
  }
  if (result.value.timedOut) throw new Error(`${label} timed out`);
  if (!result.value.success) {
    throw new Error(
      `${label} exited ${result.value.code}` +
        `${
          result.value.stderr.trim() ? `: ${result.value.stderr.trim()}` : ""
        }`,
    );
  }
  return result.value.stdout;
}

/** What the portable size walk reads and how long it may run. */
export interface SizeWalkOptions {
  now?: () => number;
  timeoutMs?: number;
  maxEntries?: number;
}

/**
 * The size of a directory by walking it with Deno, for hosts without `du`
 * (Windows) (#4500 review). Sums allocated blocks where the platform reports
 * them, else apparent sizes; symlinks are counted as links and never followed.
 * Null when the walk exceeds its entry or time budget or the root cannot be
 * read: the size is unmeasured. An unreadable subdirectory is skipped, so the
 * figure can omit it.
 */
export async function walkDirSizeBytes(
  path: string,
  options: SizeWalkOptions = {},
): Promise<number | null> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? DU_TIMEOUT_MS);
  const maxEntries = options.maxEntries ?? SIZE_WALK_MAX_ENTRIES;
  const style = hostPathStyle();
  let visited = 0;
  let total = 0;

  async function visit(dir: string, isRoot: boolean): Promise<boolean> {
    let names: Deno.DirEntry[];
    try {
      names = [];
      for await (const entry of Deno.readDir(dir)) names.push(entry);
    } catch {
      return !isRoot; // an unreadable subdirectory is skipped, the root is not
    }
    for (const entry of names) {
      if (++visited > maxEntries || now() > deadline) return false;
      const child = joinPath(dir, entry.name, style);
      let info: Deno.FileInfo;
      try {
        info = await Deno.lstat(child);
      } catch {
        continue; // vanished while walking
      }
      total += info.blocks !== null ? info.blocks * 512 : info.size;
      if (info.isDirectory && !info.isSymlink && !await visit(child, false)) {
        return false;
      }
    }
    return true;
  }

  return await visit(path, true) ? total : null;
}

/**
 * The size of a directory, or null when it cannot be measured (Issue #4498).
 * Uses `du -sk`; where `du` cannot run or fails without a figure (Windows has
 * none), falls back to {@link walkDirSizeBytes}. A `du` timeout is unmeasured,
 * not zero, and is not retried with a slower walk.
 */
export async function defaultDirSizeBytes(
  path: string,
  run: typeof runWithTimeout = runWithTimeout,
): Promise<number | null> {
  try {
    const du = await run("du", ["-sk", path], {
      timeoutMs: DU_TIMEOUT_MS,
    });
    if (du.ok) {
      if (du.value.timedOut) return null;
      const kb = Number(du.value.stdout.trim().split(/\s+/)[0]);
      if (Number.isFinite(kb) && kb >= 0) return kb * 1024;
    }
  } catch {
    // du could not be spawned: measure with the walk below.
  }
  try {
    return await walkDirSizeBytes(path);
  } catch {
    return null;
  }
}

/** The production dependencies. Each one can be replaced by a test. */
export function defaultHostCacheReclaimDeps(): HostCacheReclaimDeps {
  const style = hostPathStyle();
  return {
    now: () => Date.now(),
    processSnapshot: () => defaultProcessSnapshot(style),
    dirSizeBytes: defaultDirSizeBytes,
    remove: (path) => Deno.remove(path, { recursive: true }),
    fs: realHostCacheFs,
    ownerUid: resolveOwnUid(),
    style,
  };
}

/**
 * Whether a line of the process table names `path` at a path boundary.
 *
 * A boundary is the start or end of the text, or a character that cannot be
 * part of a file name. So `/tmp/a` is named by `/tmp/a/debug` and by
 * `cwd=/tmp/a`, but not by `/tmp/ab` or `/tmp/a.old`.
 */
export function namesPath(line: string, path: string): boolean {
  if (path === "") return false;
  let at = line.indexOf(path);
  while (at >= 0) {
    const before = at === 0 ? "" : line.charAt(at - 1);
    const after = line.charAt(at + path.length);
    if (!isFileNameChar(before) && !isFileNameChar(after)) return true;
    at = line.indexOf(path, at + 1);
  }
  return false;
}

const FILE_NAME_CHAR = /[A-Za-z0-9_.-]/;

function isFileNameChar(ch: string): boolean {
  return ch !== "" && FILE_NAME_CHAR.test(ch);
}

/** The first line of a tag file's text, without its line ending. */
function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

/** Whether `dir` is `path` itself or a directory above it. */
function dirContainsOrEquals(
  dir: string,
  path: string,
  style: LauncherPathStyle,
): boolean {
  if (path === dir) return true;
  const sep = separatorFor(style);
  return path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

function requireMtime(stat: FsStat, path: string): number {
  if (stat.mtimeMs === null) {
    throw new Error(`${path} has no modification time`);
  }
  return stat.mtimeMs;
}

/**
 * When a cache was last touched: the newest modification time of the
 * directory, its children and its grandchildren (Issue #4498).
 *
 * SIMPLE ON PURPOSE. A bounded walk to depth two catches a build writing into
 * `debug/` or `release/`, which is where cargo writes. It does not see
 * activity deeper down, so a build that only touches deeper files could be
 * judged idle. Upgrade this to a deeper walk the first time an active build is
 * seen having a cache deleted from under it.
 *
 * Any entry that cannot be read throws, and the caller treats the cache as
 * fresh and skips it. An unreadable subtree could hide recent activity.
 */
async function lastTouchedMs(
  dir: string,
  deps: HostCacheReclaimDeps,
): Promise<number> {
  const style = deps.style;
  const self = await deps.fs.lstat(dir);
  if (self === null) throw new Error("vanished before it was inspected");
  let newest = requireMtime(self, dir);

  for (const child of await deps.fs.readDir(dir)) {
    const childPath = joinPath(dir, child.name, style);
    const childStat = await deps.fs.lstat(childPath);
    if (childStat === null) continue;
    newest = Math.max(newest, requireMtime(childStat, childPath));
    if (child.isDirectory && !child.isSymlink) {
      for (const grandchild of await deps.fs.readDir(childPath)) {
        const grandPath = joinPath(childPath, grandchild.name, style);
        const grandStat = await deps.fs.lstat(grandPath);
        if (grandStat === null) continue;
        newest = Math.max(newest, requireMtime(grandStat, grandPath));
      }
    }
  }
  return newest;
}

/**
 * Whether the walk descends into a directory with this name (Issue #5744). A
 * hidden directory (`.git`, `.cache`, `.venv`) holds tool state, not cargo
 * output, and can hold hundreds of thousands of directories, so it is checked
 * for a tag like any other but not walked, except `.claude`, whose
 * `worktrees` hold agent checkouts with their own `target` directories.
 */
function descends(name: string): boolean {
  return !name.startsWith(".") || name === WALKED_HIDDEN_DIRECTORY;
}

/**
 * Walk `root` to `maxDepth` and collect the cargo cache directories found.
 *
 * Symlinks are never followed. A tagged directory is a cache or is not, and
 * is never descended into either way. Unreadable directories and tags are
 * reported as skips.
 */
async function collectCandidates(
  root: string,
  maxDepth: number,
  deps: HostCacheReclaimDeps,
  skipped: HostCacheSkip[],
  found: Map<string, string>,
): Promise<void> {
  const style = deps.style;

  async function visit(dir: string, depth: number): Promise<void> {
    let entries: FsEntry[];
    try {
      entries = await deps.fs.readDir(dir);
    } catch (error) {
      skipped.push({
        path: dir,
        reason: `unreadable directory (${errorText(error)})`,
      });
      return;
    }

    for (const entry of entries) {
      if (entry.isSymlink || !entry.isDirectory) continue;
      const child = joinPath(dir, entry.name, style);
      const tag = await deps.fs.readTagFile(
        joinPath(child, CACHEDIR_TAG_FILENAME, style),
      );
      if (tag.state === "unreadable") {
        skipped.push({ path: child, reason: tag.reason });
        continue;
      }
      if (tag.state === "file") {
        if (firstLine(tag.text) === CACHEDIR_TAG_SIGNATURE) {
          // A candidate reached from two roots keeps the shallower one, so
          // the ownership check at removal covers more of its path.
          const known = found.get(child);
          if (known === undefined || root.length < known.length) {
            found.set(child, root);
          }
        } else {
          skipped.push({
            path: child,
            reason:
              `${CACHEDIR_TAG_FILENAME} does not carry the cargo signature`,
          });
        }
        continue;
      }
      if (depth < maxDepth && descends(entry.name)) {
        await visit(child, depth + 1);
      }
    }
  }

  await visit(root, 1);
}

/**
 * Resolve roots to distinct real directories (Issue #4498).
 *
 * A missing root is normal on most hosts and is dropped silently. A root that
 * exists but cannot be read is reported. Two roots that resolve to the same
 * place (macOS `/tmp` is `/private/tmp`) are walked once.
 *
 * `spellings` keeps every way each real root was named — the path as given as
 * well as its real path — because the process table is never resolved: a
 * process started under `/tmp/...` names the cache that way, not as
 * `/private/tmp/...` (#4500 review).
 */
async function resolveRoots(
  roots: string[],
  fs: HostCacheFs,
): Promise<{
  paths: string[];
  skipped: HostCacheSkip[];
  spellings: Map<string, string[]>;
}> {
  const paths: string[] = [];
  const skipped: HostCacheSkip[] = [];
  const spellings = new Map<string, string[]>();
  for (const root of roots) {
    try {
      const real = await fs.realPath(root);
      if (real === null) continue;
      const stat = await fs.lstat(real);
      if (stat === null) continue;
      if (!stat.isDirectory) {
        skipped.push({ path: root, reason: "root is not a directory" });
        continue;
      }
      const given = root.replace(/[\\/]+$/, "") || root;
      const known = spellings.get(real);
      if (known !== undefined) {
        if (!known.includes(given)) known.push(given);
        continue;
      }
      spellings.set(real, given === real ? [real] : [real, given]);
      paths.push(real);
    } catch (error) {
      skipped.push({
        path: root,
        reason: `root unreadable (${errorText(error)})`,
      });
    }
  }
  return { paths, skipped, spellings };
}

/**
 * Every spelling of `path` (a real path under one of `spellings`' roots): the
 * real path itself, then the same suffix under each other name its root was
 * given by (#4500 review).
 */
function pathSpellings(
  path: string,
  spellings: ReadonlyMap<string, readonly string[]>,
  style: LauncherPathStyle,
): string[] {
  let bestRoot = "";
  for (const root of spellings.keys()) {
    if (
      dirContainsOrEquals(root, path, style) && root.length > bestRoot.length
    ) {
      bestRoot = root;
    }
  }
  if (bestRoot === "") return [path];
  const suffix = path.slice(bestRoot.length);
  const all = new Set<string>([path]);
  for (const name of spellings.get(bestRoot) ?? []) all.add(name + suffix);
  return [...all];
}

/** Resolve protected paths so a symlinked one still matches (Issue #4498). */
async function resolveProtect(
  protect: string[],
  fs: HostCacheFs,
): Promise<string[]> {
  const resolved: string[] = [];
  for (const entry of protect) {
    const trimmed = entry.replace(/[\\/]+$/, "") || entry;
    let real: string | null = null;
    try {
      real = await fs.realPath(trimmed);
    } catch {
      real = null;
    }
    resolved.push(real ?? trimmed);
  }
  return resolved;
}

/** A candidate that passed every guard. */
interface EligibleCache {
  path: string;
  /** The real root the walk found it under. */
  root: string;
  touchedMs: number;
  idleMs: number;
}

type Judgement =
  | ({ kind: "eligible" } & Omit<EligibleCache, "path" | "root">)
  | { kind: "skip"; reason: string };

/**
 * Apply each safety guard to one candidate (Issue #4498). Every refusal
 * carries a reason. A candidate that cannot be inspected is refused, not
 * assumed idle.
 */
async function judgeCandidate(
  path: string,
  options: HostCacheReclaimOptions,
  protect: string[],
  processLines: string[],
  deps: HostCacheReclaimDeps,
  spellings: readonly string[] = [path],
): Promise<Judgement> {
  let touchedMs: number;
  try {
    touchedMs = await lastTouchedMs(path, deps);
  } catch (error) {
    return {
      kind: "skip",
      reason: `could not be inspected (${errorText(error)})`,
    };
  }

  const idleMs = deps.now() - touchedMs;
  if (idleMs < options.minAgeMs) {
    return {
      kind: "skip",
      reason: `fresh: last touched ${
        hoursText(Math.max(0, idleMs))
      } h ago, inside the ${hoursText(options.minAgeMs)} h minimum age`,
    };
  }

  let gitEntry: FsStat | null;
  try {
    gitEntry = await deps.fs.lstat(joinPath(path, ".git", deps.style));
  } catch (error) {
    return {
      kind: "skip",
      reason: `could not be inspected (${errorText(error)})`,
    };
  }
  if (gitEntry !== null) {
    return {
      kind: "skip",
      reason: "contains a .git entry, so it is not a bare build cache",
    };
  }

  const guarded = protect.find((p) => dirContainsOrEquals(path, p, deps.style));
  if (guarded !== undefined) {
    return {
      kind: "skip",
      reason: `contains or equals the protected path ${guarded}`,
    };
  }

  // Issue #4498: a cache a live process has open is never removed. This check
  // is the guard the test suite proves by breaking it on purpose. The process
  // table is never resolved, so the cache is looked for under every spelling
  // of its root (#4500 review).
  if (
    processLines.some((line) =>
      spellings.some((spelling) => namesPath(line, spelling))
    )
  ) {
    return { kind: "skip", reason: "held open by a running process" };
  }

  return { kind: "eligible", touchedMs, idleMs };
}

function hoursText(ms: number): string {
  return (ms / HOUR_MS).toFixed(1);
}

/** The process-table lines, or a throw when there are none usable. */
function usableProcessTable(lines: unknown): string[] {
  if (!Array.isArray(lines)) throw new Error("returned no list of processes");
  const usable = lines.filter((line): line is string =>
    typeof line === "string" && line.trim() !== ""
  );
  if (usable.length === 0) throw new Error("returned no process lines");
  return usable;
}

/**
 * Reclaim stale build caches until the host is clear of its floor and headroom
 * (Issue #4498).
 *
 * Acts only when `freeBytes` is below the target, `floorBytes` plus the larger
 * of `headroomBytes` and `cargoHeadroomBytes` (Issue #4540). Then it removes
 * the oldest eligible caches first and stops once `freeBytes` plus the bytes
 * removed reaches the target. If the process table cannot be read,
 * it stops removals and reports `processTableError`; an initial failure
 * removes nothing, while a later failure retains completed removals.
 *
 * @param options - The space figures, the age rule, the roots and protections
 * @param overrides - Any dependency to replace (the rest are the production ones)
 * @returns Removals, refusals, size estimates and any host disk observation
 */
export async function reclaimHostCaches(
  options: HostCacheReclaimOptions,
  overrides: Partial<HostCacheReclaimDeps> = {},
): Promise<HostCacheReclaimResult> {
  const deps: HostCacheReclaimDeps = {
    ...defaultHostCacheReclaimDeps(),
    ...overrides,
  };
  const targetBytes = options.floorBytes +
    Math.max(options.headroomBytes, options.cargoHeadroomBytes ?? 0);
  const skipped: HostCacheSkip[] = [];

  if (
    options.freeBytes >= targetBytes && options.routineMinAgeMs === undefined
  ) {
    return {
      removed: [],
      skipped,
      freeBytesAfter: options.freeBytes,
      targetBytes,
      shortBytes: 0,
    };
  }

  // The process table gates every removal, so it is read before any walk.
  let processLines: string[];
  try {
    processLines = usableProcessTable(await deps.processSnapshot());
  } catch (error) {
    return {
      removed: [],
      skipped,
      freeBytesAfter: options.freeBytes,
      targetBytes,
      shortBytes: Math.max(0, options.floorBytes - options.freeBytes),
      processTableError: errorText(error),
    };
  }

  const roots = await resolveRoots(options.roots, deps.fs);
  skipped.push(...roots.skipped);
  const protect = await resolveProtect(options.protect, deps.fs);

  const found = new Map<string, string>();
  for (const root of roots.paths) {
    await collectCandidates(
      root,
      options.maxDepth ?? DEFAULT_WALK_DEPTH,
      deps,
      skipped,
      found,
    );
  }

  const eligible: EligibleCache[] = [];
  for (const [path, root] of found) {
    const judgement = await judgeCandidate(
      path,
      options,
      protect,
      processLines,
      deps,
      pathSpellings(path, roots.spellings, deps.style),
    );
    if (judgement.kind === "skip") {
      skipped.push({ path, reason: judgement.reason });
    } else {
      eligible.push({
        path,
        root,
        touchedMs: judgement.touchedMs,
        idleMs: judgement.idleMs,
      });
    }
  }
  // Oldest first: the longest-idle cache is the least likely to be in use.
  eligible.sort((a, b) =>
    a.touchedMs - b.touchedMs || a.path.localeCompare(b.path)
  );

  const removed: HostCacheRemoval[] = [];
  let freeBytes = options.freeBytes;
  let measuredFreeBytesAfter: number | undefined;
  let diskProbeError: string | undefined;
  let processTableError: string | undefined;
  for (const cache of eligible) {
    // Past the target only the routine sweep acts, and oldest first means
    // every cache after the first one short of the routine age is short too.
    const routine = (measuredFreeBytesAfter ?? freeBytes) >= targetBytes;
    if (
      routine &&
      (options.routineMinAgeMs === undefined ||
        cache.idleMs < options.routineMinAgeMs)
    ) {
      break;
    }
    const bytes = await safeDirSize(deps, cache.path);
    // The path is resolved afresh by the kernel at removal, long after the
    // walk and a possible minute of `du`, so it is vouched for again now.
    const refusal = await removalRefusal(cache, deps);
    if (refusal !== null) {
      skipped.push({ path: cache.path, reason: refusal });
      continue;
    }
    // Inventory and du can outlast a new build's start; recheck activity now.
    let currentProcesses: string[];
    try {
      currentProcesses = usableProcessTable(await deps.processSnapshot());
    } catch (error) {
      processTableError = errorText(error);
      break;
    }
    const current = await judgeCandidate(
      cache.path,
      options,
      protect,
      currentProcesses,
      deps,
      pathSpellings(cache.path, roots.spellings, deps.style),
    );
    if (current.kind === "skip") {
      skipped.push({ path: cache.path, reason: current.reason });
      continue;
    }
    if (
      routine && options.routineMinAgeMs !== undefined &&
      current.idleMs < options.routineMinAgeMs
    ) {
      skipped.push({
        path: cache.path,
        reason: "became active inside the routine age before removal",
      });
      continue;
    }
    const finalRefusal = await removalRefusal(cache, deps);
    if (finalRefusal !== null) {
      skipped.push({ path: cache.path, reason: finalRefusal });
      continue;
    }
    try {
      await deps.remove(cache.path);
    } catch (error) {
      skipped.push({
        path: cache.path,
        reason: `removal failed (${errorText(error)})`,
      });
      continue;
    }
    removed.push({ path: cache.path, bytes, idleMs: cache.idleMs, routine });
    freeBytes += bytes ?? 0;
    if (deps.readFreeBytes) {
      try {
        const measured = await deps.readFreeBytes();
        if (measured === null || !Number.isFinite(measured) || measured < 0) {
          throw new Error("host free space could not be measured");
        }
        measuredFreeBytesAfter = measured;
      } catch (error) {
        diskProbeError = errorText(error);
        break;
      }
    }
  }

  return {
    removed,
    skipped,
    freeBytesAfter: freeBytes,
    ...(measuredFreeBytesAfter === undefined ? {} : { measuredFreeBytesAfter }),
    ...(diskProbeError ? { diskProbeError } : {}),
    ...(processTableError ? { processTableError } : {}),
    targetBytes,
    shortBytes: Math.max(
      0,
      options.floorBytes - (measuredFreeBytesAfter ?? freeBytes),
    ),
  };
}

/** The parent of `path`, or `path` itself at the top. */
function parentPath(path: string, style: LauncherPathStyle): string {
  const sep = separatorFor(style);
  const at = path.lastIndexOf(sep);
  return at <= 0 ? path : path.slice(0, at);
}

/** Why one directory on a candidate's path may not be trusted; null if it may. */
function untrustedDirectory(
  dir: string,
  stat: FsStat | null,
  ownerUid: number,
): string | null {
  if (stat === null) return `${dir} vanished before it was removed`;
  if (stat.isSymlink) return `${dir} is a symbolic link`;
  if (stat.uid !== ownerUid) {
    return `${dir} is owned by uid ${stat.uid ?? "unknown"}, not the running ` +
      `user (uid ${ownerUid})`;
  }
  if (stat.mode === null || (stat.mode & 0o022) !== 0) {
    return `${dir} is writable by its group or others, or has no mode to check`;
  }
  return null;
}

/**
 * Why a candidate may not be removed now; null when it may (#4500 review).
 *
 * The roots include world-writable scratch directories, so another account
 * could swap a directory it owns for a symlink between the walk and the
 * recursive delete, which would then run outside the root. Two checks close
 * that. First, the candidate and every directory between its root and it must
 * belong to the running user and not be writable by group or others, so no
 * other account can replace a component of the path (the root itself is the
 * configured boundary and is not judged; the check does not apply on Windows,
 * which has no uid). Second, the candidate's real path must still be itself.
 */
async function removalRefusal(
  cache: EligibleCache,
  deps: HostCacheReclaimDeps,
): Promise<string | null> {
  try {
    if (deps.style !== "windows") {
      if (deps.ownerUid === null) {
        return "not removed: the running user could not be determined, so " +
          "the ownership of its path cannot be checked";
      }
      for (
        let dir = cache.path;
        dir !== cache.root && dirContainsOrEquals(cache.root, dir, deps.style);
        dir = parentPath(dir, deps.style)
      ) {
        const untrusted = untrustedDirectory(
          dir,
          await deps.fs.lstat(dir),
          deps.ownerUid,
        );
        if (untrusted !== null) return `not removed: ${untrusted}`;
      }
    }
    const real = await deps.fs.realPath(cache.path);
    if (real !== cache.path) {
      return `not removed: it now resolves to ${
        real ?? "nothing"
      }, not to itself`;
    }
    return null;
  } catch (error) {
    return `not removed: its path could not be verified (${errorText(error)})`;
  }
}

async function safeDirSize(
  deps: HostCacheReclaimDeps,
  path: string,
): Promise<number | null> {
  try {
    return await deps.dirSizeBytes(path);
  } catch {
    return null;
  }
}

/**
 * The largest directories directly under the roots, for naming where the space
 * went when the reclaim cannot cover the shortfall (Issue #4498).
 *
 * An unmeasured directory stays in the list with `bytes: null`. Unmeasured
 * entries sort last.
 *
 * @param roots - The roots whose immediate children are sized
 * @param overrides - Any dependency to replace
 * @param n - How many to return
 * @returns The `n` largest, largest first
 */
export async function largestHostDirectories(
  roots: string[],
  overrides: Partial<HostCacheReclaimDeps> = {},
  n: number = LARGEST_DIRECTORY_COUNT,
): Promise<HostDirectorySize[]> {
  const deps: HostCacheReclaimDeps = {
    ...defaultHostCacheReclaimDeps(),
    ...overrides,
  };
  const resolved = await resolveRoots(roots, deps.fs);
  const paths = new Set<string>();
  for (const root of resolved.paths) {
    let entries: FsEntry[];
    try {
      entries = await deps.fs.readDir(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory && !entry.isSymlink) {
        paths.add(joinPath(root, entry.name, deps.style));
      }
    }
  }

  const sized: HostDirectorySize[] = [];
  for (const path of paths) {
    sized.push({ path, bytes: await safeDirSize(deps, path) });
  }
  sized.sort((a, b) =>
    (b.bytes ?? -1) - (a.bytes ?? -1) || a.path.localeCompare(b.path)
  );
  return sized.slice(0, n);
}

/**
 * The default roots (Issue #4498): `<home>/src`, `/tmp`, `/private/tmp`, the
 * TMPDIR / TEMP / TMP directories, then any configured extras. Duplicates are
 * removed later, by real path, in {@link reclaimHostCaches}.
 *
 * @param home - The user's home directory, if known
 * @param env - The environment reader
 * @param extras - The `host_cache_reclaim_roots` the configuration adds
 * @param style - The host's path spelling
 * @returns The roots, possibly with duplicates
 */
export function defaultCacheRoots(
  home: string | undefined,
  env: (name: string) => string | undefined,
  extras: string[],
  style: LauncherPathStyle,
): string[] {
  const roots: string[] = [];
  if (home !== undefined && home.trim() !== "") {
    roots.push(joinPath(home, "src", style));
  }
  roots.push("/tmp", "/private/tmp");
  for (const name of ["TMPDIR", "TEMP", "TMP"]) {
    const value = env(name)?.trim() ?? "";
    if (value !== "") roots.push(value);
  }
  roots.push(...extras);
  return roots;
}

/** The host cache reclaim settings, as `.config.json` states them. */
export interface HostCacheReclaimConfig {
  enabled: boolean;
  minAgeHours: number;
  /** The routine sweep's idle age, in hours (Issue #5744). */
  routineAgeHours: number;
  headroomGb: number;
  /** Extra roots to walk, absolute paths. */
  extraRoots: string[];
}

export const DEFAULT_HOST_CACHE_RECLAIM_CONFIG: HostCacheReclaimConfig = {
  enabled: true,
  minAgeHours: DEFAULT_MIN_AGE_HOURS,
  routineAgeHours: DEFAULT_ROUTINE_AGE_HOURS,
  headroomGb: DEFAULT_HEADROOM_GB,
  extraRoots: [],
};

function settingError(key: string, expected: string, value: unknown): Error {
  return new Error(
    `Cannot read the host cache reclaim settings: ${key} must be ${expected}, ` +
      `got ${JSON.stringify(value)}.`,
  );
}

/**
 * Read the reclaim settings from a parsed `.config.json` object (Issue #4498).
 *
 * A key that is absent takes its default. A key present with the wrong type,
 * or outside its range, throws and names the key: a silently ignored typo
 * would change what gets deleted from the host.
 *
 * @param record - The parsed configuration
 * @returns The settings in force
 * @throws When a present key is the wrong type or out of range
 */
export function parseHostCacheReclaimConfig(
  record: Record<string, unknown>,
): HostCacheReclaimConfig {
  const enabledRaw = record[HOST_CACHE_RECLAIM_ENABLED_KEY];
  if (enabledRaw !== undefined && typeof enabledRaw !== "boolean") {
    throw settingError(HOST_CACHE_RECLAIM_ENABLED_KEY, "a boolean", enabledRaw);
  }

  const minAgeRaw = record[HOST_CACHE_RECLAIM_MIN_AGE_KEY];
  if (
    minAgeRaw !== undefined &&
    (typeof minAgeRaw !== "number" || !Number.isFinite(minAgeRaw) ||
      minAgeRaw <= 0)
  ) {
    throw settingError(
      HOST_CACHE_RECLAIM_MIN_AGE_KEY,
      "a positive number of hours",
      minAgeRaw,
    );
  }

  const routineAgeRaw = record[HOST_CACHE_RECLAIM_ROUTINE_AGE_KEY];
  if (
    routineAgeRaw !== undefined &&
    (typeof routineAgeRaw !== "number" || !Number.isFinite(routineAgeRaw) ||
      routineAgeRaw <= 0)
  ) {
    throw settingError(
      HOST_CACHE_RECLAIM_ROUTINE_AGE_KEY,
      "a positive number of hours",
      routineAgeRaw,
    );
  }

  const headroomRaw = record[HOST_CACHE_RECLAIM_HEADROOM_KEY];
  if (
    headroomRaw !== undefined &&
    (typeof headroomRaw !== "number" || !Number.isFinite(headroomRaw) ||
      headroomRaw < 0)
  ) {
    throw settingError(
      HOST_CACHE_RECLAIM_HEADROOM_KEY,
      "a non-negative number of gigabytes",
      headroomRaw,
    );
  }

  const rootsRaw = record[HOST_CACHE_RECLAIM_ROOTS_KEY];
  if (
    rootsRaw !== undefined &&
    (!Array.isArray(rootsRaw) ||
      !rootsRaw.every((root) =>
        typeof root === "string" &&
        (isAbsolutePath(root, "posix") || isAbsolutePath(root, "windows"))
      ))
  ) {
    throw settingError(
      HOST_CACHE_RECLAIM_ROOTS_KEY,
      "an array of absolute paths",
      rootsRaw,
    );
  }

  return {
    enabled: enabledRaw ?? DEFAULT_HOST_CACHE_RECLAIM_CONFIG.enabled,
    minAgeHours: minAgeRaw ?? DEFAULT_HOST_CACHE_RECLAIM_CONFIG.minAgeHours,
    routineAgeHours: routineAgeRaw ??
      DEFAULT_HOST_CACHE_RECLAIM_CONFIG.routineAgeHours,
    headroomGb: headroomRaw ?? DEFAULT_HOST_CACHE_RECLAIM_CONFIG.headroomGb,
    extraRoots: rootsRaw ?? [],
  };
}

/**
 * Read the reclaim settings from a `.config.json` file (Issue #4498).
 *
 * Mirrors `readConfiguredDiskFloors`. A missing file means the defaults. A
 * file that exists but cannot be read or parsed throws, because a silently
 * different setting is worse than a refusal.
 *
 * @param configFile - Host path of the worker configuration file
 * @returns The settings in force
 * @throws When the file is unreadable, not JSON, not an object, or has a bad key
 */
export async function readHostCacheReclaimConfig(
  configFile: string,
): Promise<HostCacheReclaimConfig> {
  let text: string;
  try {
    text = await Deno.readTextFile(configFile);
  } catch (error) {
    if (isNotFound(error)) return parseHostCacheReclaimConfig({});
    throw new Error(
      `Cannot read the host cache reclaim settings: ${configFile} is ` +
        `unreadable (${errorText(error)}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Cannot read the host cache reclaim settings: ${configFile} is not ` +
        `valid JSON (${errorText(error)}).`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Cannot read the host cache reclaim settings: ${configFile} is not a JSON object.`,
    );
  }
  return parseHostCacheReclaimConfig(parsed as Record<string, unknown>);
}

/** The gigabyte figure the headroom setting states, in bytes. */
export function headroomBytesFor(headroomGb: number): number {
  return headroomGb * GIB;
}

/** The age the minimum-age setting states, in milliseconds. */
export function minAgeMsFor(minAgeHours: number): number {
  return minAgeHours * HOUR_MS;
}
