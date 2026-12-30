/** Run a diff-based repository task over the babysitter's uncommitted edits. */
import type { Result } from "../types.ts";
import { defaultCheckoutTree } from "./git_checkout_tree.ts";
import { classifyStagedPath, gitignoreReallowed } from "./pre_commit_safety.ts";
import { PreFlightGateError } from "./pre_flight_gate.ts";
import type { PrePushGit } from "./pre_push_gate.ts";
import { assertRepoFilePath, RepoFilePathError } from "./repo_file_read.ts";

/** The original checkout, index and refs are read only; only our temp tree is removed. */
export async function runImpactedSnapshot<E extends Error = PreFlightGateError>(
  opts: {
    cwd: string;
    root: string;
    paths: readonly string[];
    /** Apply commit safety only to edits beyond the pending base merge. */
    safetyPaths?: readonly string[];
    parents: readonly string[];
    git: PrePushGit;
    run: (cwd: string) => Promise<Result<void, E>>;
  },
): Promise<Result<void, E | PreFlightGateError | RepoFilePathError>> {
  const temp = await Deno.makeTempDir({ prefix: "vibe-impacted-" });
  const git = async (args: string[], cwd = temp) => {
    const result = await opts.git(args, cwd);
    if (result.code !== 0) {
      throw new Error(result.stderr || `git ${args[0]} exited ${result.code}`);
    }
    return result.stdout.trim();
  };
  try {
    const head = await git(["rev-parse", "HEAD"], opts.cwd);
    const checkout = await defaultCheckoutTree(opts.cwd, head, temp, opts.git);
    if (checkout.code !== 0) throw new Error(checkout.stderr);
    const safetyPaths = new Set(opts.safetyPaths ?? opts.paths);
    // A path the pending base merge merely brought in is the base's: its entry
    // (a symlink or submodule included) is taken from MERGE_HEAD and never read
    // from, or guarded in, the working tree (PR #6337 review).
    const merged = opts.paths.filter((path) => !safetyPaths.has(path));
    if (merged.length > 0) {
      await applyMergedEntries(git, opts.cwd, temp, merged);
    }
    const own = opts.paths.filter((path) => safetyPaths.has(path));
    const removed: string[] = [];
    const copied: string[] = [];
    for (const path of own) {
      if (classifyStagedPath(path) !== "safe") {
        const allowed = await gitignoreReallowed({
          violations: [path],
          options: { cwd: opts.cwd, env: { GIT_OPTIONAL_LOCKS: "0" } },
        });
        if (!allowed.has(path)) {
          throw new RepoFilePathError(`unsafe snapshot path: ${path}`);
        }
      }
      try {
        // Use the reader's path guard without reading or decoding the bytes.
        await assertRepoFilePath(opts.cwd, path);
        copied.push(path);
      } catch (error) {
        if (!isMissing(error)) throw error;
        removed.push(path);
      }
    }
    const stage: string[] = [];
    // Deletions first, so a directory the repair replaced with a file is gone
    // (and its emptied parents with it) before the file is copied in.
    for (const path of removed) {
      try {
        await assertRepoFilePath(temp, path);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      await Deno.remove(`${temp}/${path}`);
      await pruneEmptyParents(temp, path);
      stage.push(path);
    }
    for (const path of copied) {
      const dest = `${temp}/${path}`;
      try {
        await assertRepoFilePath(temp, path);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.copyFile(`${opts.cwd}/${path}`, dest);
      await Deno.chmod(
        dest,
        (await Deno.stat(`${opts.cwd}/${path}`)).mode ?? 0o644,
      );
      stage.push(path);
    }
    // The accepted tree may contain merged-in files ignored by this checkout.
    if (stage.length > 0) {
      await git([
        "update-index",
        "--add",
        "--remove",
        "--replace",
        "--",
        ...stage,
      ]);
    }
    const tree = await git(["write-tree"]);
    const commit = await git([
      "-c",
      "user.name=VibeCoder",
      "-c",
      "user.email=vibecoder@localhost",
      "commit-tree",
      tree,
      ...[...new Set([head, ...opts.parents])].flatMap(
        (parent) => ["-p", parent],
      ),
      "-m",
      "Temporary impacted validation tree",
    ]);
    await git(["update-ref", "--no-deref", "HEAD", commit]);
    return await opts.run(opts.root === "." ? temp : `${temp}/${opts.root}`);
  } catch (error) {
    if (error instanceof RepoFilePathError) return { ok: false, error };
    const output = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: new PreFlightGateError({
        reason: "not-started",
        command: "deno task test:impacted",
        exitCode: -1,
        output,
        message: `impacted tests were not checked: ${output}`,
      }),
    };
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

/** A path that is absent, including one under a file where a directory was. */
function isMissing(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory;
}

/** Remove directories left empty above `path`, stopping at the first in use. */
async function pruneEmptyParents(root: string, path: string): Promise<void> {
  const segments = path.split("/");
  for (let i = segments.length - 1; i > 0; i--) {
    try {
      await Deno.remove(`${root}/${segments.slice(0, i).join("/")}`);
    } catch {
      return;
    }
  }
}

/**
 * Give the snapshot MERGE_HEAD's entry for each path the merge brought in: its
 * mode and object, or its absence. The objects are already borrowed through
 * the snapshot's alternates, and `checkout-index` writes a symlink as a link,
 * so nothing is followed; a submodule stays a gitlink with no checkout.
 */
async function applyMergedEntries(
  git: (args: string[], cwd?: string) => Promise<string>,
  cwd: string,
  temp: string,
  paths: readonly string[],
): Promise<void> {
  const mergeHead = await git(
    ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
    cwd,
  );
  const listing = await git([
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    "--full-tree",
    mergeHead,
    "--",
    ...paths,
  ]);
  const entries = new Map<string, { mode: string; object: string }>();
  for (const record of listing.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, type, object] = record.slice(0, tab).split(" ");
    if (type === "tree") continue;
    entries.set(record.slice(tab + 1), { mode: mode!, object: object! });
  }
  const cacheinfo: string[] = [];
  const absent: string[] = [];
  const files: string[] = [];
  for (const path of paths) {
    const entry = entries.get(path);
    if (entry === undefined) {
      absent.push(path);
      continue;
    }
    cacheinfo.push("--cacheinfo", `${entry.mode},${entry.object},${path}`);
    if (entry.mode !== "160000") files.push(path);
  }
  if (absent.length > 0) {
    await git(["update-index", "--force-remove", "--", ...absent]);
    for (const path of absent) {
      // Never follow a link above the entry being removed.
      const segments = path.split("/");
      let linked = false;
      for (let i = 1; i < segments.length && !linked; i++) {
        try {
          linked = (await Deno.lstat(
            `${temp}/${segments.slice(0, i).join("/")}`,
          )).isSymlink;
        } catch (error) {
          if (!isMissing(error)) throw error;
          break;
        }
      }
      if (linked) continue;
      try {
        await Deno.remove(`${temp}/${path}`, { recursive: true });
        await pruneEmptyParents(temp, path);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }
  if (cacheinfo.length > 0) {
    await git(["update-index", "--add", "--replace", ...cacheinfo]);
  }
  if (files.length > 0) {
    await git(["checkout-index", "-f", "--", ...files]);
  }
}
