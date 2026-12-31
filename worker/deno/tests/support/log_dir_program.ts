/**
 * Shared pieces of the TypeScript `log-dir` suites, which test the callers
 * of `vibecoder log-dir` (Issues #6365, #6366); the rule's own cases are Rust
 * tests in `container/vibecoder/src/log_dir.rs`.
 *
 * The program follows the convention of the system it was built for, so a
 * TypeScript case that depends on one system's default runs only there:
 * {@link onlyOn} marks it.
 */

/**
 * The real `vibecoder` on this process's PATH (the test runner puts the
 * checkout's build there), skipping `skipDir` (a directory of stubs).
 */
export function realVibecoderPath(skipDir?: string): string {
  const name = Deno.build.os === "windows" ? "vibecoder.exe" : "vibecoder";
  const separator = Deno.build.os === "windows" ? ";" : ":";
  for (const dir of (Deno.env.get("PATH") ?? "").split(separator)) {
    if (dir === "" || dir === skipDir) continue;
    const candidate = `${dir}/${name}`;
    try {
      if (Deno.statSync(candidate).isFile) return candidate;
    } catch { /* not here */ }
  }
  throw new Error(
    "no vibecoder program on PATH; build it with " +
      "`cargo install --path container/vibecoder` or run the tests through " +
      "the unit test runner",
  );
}

/**
 * Link the real program into `binDir`, for a child started with a PATH of
 * its own that still has to answer `log-dir` (Issue #6365).
 */
export async function linkVibecoder(binDir: string): Promise<void> {
  await Deno.symlink(realVibecoderPath(binDir), `${binDir}/vibecoder`);
}

/** A configuration file that does not exist: nothing is stated. */
export const NO_CONFIG_FILE = "/nonexistent-log-dir-test/.config.json";

/** Deno's name for the host system, for `Deno.test`'s `ignore`. */
export function onlyOn(os: "linux" | "darwin" | "windows"): boolean {
  return Deno.build.os !== os;
}
