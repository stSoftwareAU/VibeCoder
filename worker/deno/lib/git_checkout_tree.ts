/** Check out a commit under a private root, borrowing the source objects. */
import { defaultPrePushGit, type PrePushGit } from "./pre_push_gate.ts";
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
function absoluteGitPath(dir: string, printed: string): string {
  const path = printed.trim();
  return path.startsWith("/") ? path : `${dir}/${path}`;
}

/**
 * Carry the shallow boundary of `source` into the repository at `dest`, which
 * borrows its objects. Git keeps the `shallow` file in the common git
 * directory, so `git clone --shared` of a linked worktree drops it and an
 * ancestry walk then fails on the missing parent (Issue #6309). Does nothing
 * when the source is not shallow or `dest` already has its own boundary.
 */
export async function copyShallowBoundary(
  source: string,
  dest: string,
  git: (
    args: string[],
    cwd: string,
  ) => Promise<{ code: number; stdout: string; stderr: string } | null>,
): Promise<{ code: number; stderr: string }> {
  const shallow = await git(["rev-parse", "--git-path", "shallow"], source);
  if (shallow === null) {
    return {
      code: 1,
      stderr:
        "cannot read the clone's shallow file path: git could not be spawned",
    };
  }
  if (shallow.code !== 0 || shallow.stdout.trim() === "") {
    return {
      code: shallow.code || 1,
      stderr: `cannot read the clone's shallow file path: ${shallow.stderr}`,
    };
  }
  const target = `${dest}/.git/shallow`;
  try {
    try {
      await Deno.stat(target);
      return { code: 0, stderr: "" };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    let boundary: Uint8Array;
    try {
      boundary = await Deno.readFile(absoluteGitPath(source, shallow.stdout));
    } catch (error) {
      // No shallow file: the source is not shallow.
      if (error instanceof Deno.errors.NotFound) return { code: 0, stderr: "" };
      throw error;
    }
    await Deno.writeFile(target, boundary);
  } catch (error) {
    return {
      code: 1,
      stderr: `cannot link ${dest} to the clone's objects: ${
        errorMessage(error)
      }`,
    };
  }
  return { code: 0, stderr: "" };
}

/**
 * Check a commit out into an empty directory without writing to the source's
 * .git. The private repository has no template or hooks and borrows objects
 * through alternates, including shallow-boundary information when present.
 */
export async function defaultCheckoutTree(
  dir: string,
  sha: string,
  dest: string,
  git: PrePushGit = defaultPrePushGit,
): Promise<{ code: number; stderr: string }> {
  const objects = await git(["rev-parse", "--git-path", "objects"], dir);
  if (objects.code !== 0 || objects.stdout.trim() === "") {
    return {
      code: objects.code || 1,
      stderr: `cannot read the clone's object directory: ${objects.stderr}`,
    };
  }
  const init = await git(["init", "--quiet", "--template="], dest);
  if (init.code !== 0) return { code: init.code, stderr: init.stderr };
  try {
    await Deno.mkdir(`${dest}/.git/objects/info`, { recursive: true });
    await Deno.writeTextFile(
      `${dest}/.git/objects/info/alternates`,
      `${absoluteGitPath(dir, objects.stdout)}\n`,
    );
  } catch (error) {
    return {
      code: 1,
      stderr: `cannot link ${dest} to the clone's objects: ${
        errorMessage(error)
      }`,
    };
  }
  const boundary = await copyShallowBoundary(dir, dest, git);
  if (boundary.code !== 0) return boundary;
  const checkout = await git([
    "-c",
    "core.hooksPath=/dev/null",
    "checkout",
    "--quiet",
    "--detach",
    sha,
  ], dest);
  return { code: checkout.code, stderr: checkout.stderr };
}
