/** Check out a commit under a private root, borrowing the source objects. */
import { defaultPrePushGit, type PrePushGit } from "./pre_push_gate.ts";
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
function absoluteGitPath(dir: string, printed: string): string {
  const path = printed.trim();
  return path.startsWith("/") ? path : `${dir}/${path}`;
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
  const shallow = await git(["rev-parse", "--git-path", "shallow"], dir);
  if (shallow.code !== 0 || shallow.stdout.trim() === "") {
    return {
      code: shallow.code || 1,
      stderr: `cannot read the clone's shallow file path: ${shallow.stderr}`,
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
    try {
      await Deno.copyFile(
        absoluteGitPath(dir, shallow.stdout),
        `${dest}/.git/shallow`,
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  } catch (error) {
    return {
      code: 1,
      stderr: `cannot link ${dest} to the clone's objects: ${
        errorMessage(error)
      }`,
    };
  }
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
