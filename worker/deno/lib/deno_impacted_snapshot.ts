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
    const stage: string[] = [];
    for (const path of opts.paths) {
      const dest = `${temp}/${path}`;
      try {
        await assertRepoFilePath(temp, path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (
        safetyPaths.has(path) && classifyStagedPath(path) !== "safe"
      ) {
        const allowed = await gitignoreReallowed({
          violations: [path],
          options: { cwd: opts.cwd, env: { GIT_OPTIONAL_LOCKS: "0" } },
        });
        if (!allowed.has(path)) {
          throw new RepoFilePathError(`unsafe snapshot path: ${path}`);
        }
      }
      try {
        // Use the reader's path guard without reading or decoding the copied bytes.
        await assertRepoFilePath(opts.cwd, path);
        await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
          recursive: true,
        });
        await Deno.copyFile(`${opts.cwd}/${path}`, dest);
        await Deno.chmod(
          dest,
          (await Deno.stat(`${opts.cwd}/${path}`)).mode ?? 0o644,
        );
        stage.push(path);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        try {
          await Deno.remove(dest);
          stage.push(path);
        } catch (missing) {
          if (!(missing instanceof Deno.errors.NotFound)) throw missing;
        }
      }
    }
    // The accepted tree may contain merged-in files ignored by this checkout.
    if (stage.length > 0) {
      await git(["update-index", "--add", "--remove", "--", ...stage]);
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
