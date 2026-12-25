/**
 * Write a script that is about to be executed.
 *
 * Writing it with `Deno.writeTextFile` races: `deno test --parallel` runs test
 * files as threads of one process, so another thread's fork inside the write
 * window inherits the write descriptor until its exec, and executing the
 * script meanwhile fails with "Text file busy" (ETXTBSY, Issue #6143). A
 * short-lived child does the writing, so this process never holds one.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { runWithTimeout } from "./subprocess_timeout.ts";

/**
 * Write `content` to `path` and make it executable by its owner.
 *
 * The content travels as an argument, so this is for small scripts, and never
 * for secrets (argv is visible in `ps`).
 *
 * @throws Error naming the path when the script cannot be written.
 */
export async function writeExecutableScript(
  path: string,
  content: string,
): Promise<void> {
  const result = await runWithTimeout(
    "/bin/sh",
    ["-c", `printf '%s' "$2" > "$1"`, "sh", path, content],
    { timeoutMs: 10_000 },
  );
  if (!result.ok) {
    throw new Error(`could not write ${path}: ${result.error.message}`);
  }
  if (!result.value.success) {
    throw new Error(
      `could not write ${path}: exit ${result.value.code}: ${result.value.stderr.trim()}`,
    );
  }
  // Set explicitly: an inherited umask can strip the execute bit, and a script
  // that cannot be spawned would look like its own failure.
  await Deno.chmod(path, 0o700);
}
