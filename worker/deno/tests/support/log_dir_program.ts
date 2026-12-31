/**
 * Drive `vibecoder log-dir` (Issue #6365) the way the TypeScript callers do,
 * for the log-directory suites that used to call the TypeScript rule
 * directly. Each call states the whole environment the program sees and the
 * `log_dir` value its configuration holds, so no answer comes from the host.
 *
 * The program follows the convention of the system it was built for, so a
 * case about another system's default runs only there:
 * {@link onlyOn} marks it, and the Rust tests in
 * `container/vibecoder/src/log_dir.rs` cover every system on every host.
 */

import { type LogDirResult, resolveLogDir } from "../../lib/log_dir.ts";

/** A configuration file that does not exist: nothing is stated. */
export const NO_CONFIG_FILE = "/nonexistent-log-dir-test/.config.json";

/** Deno's name for the host system, for `Deno.test`'s `ignore`. */
export function onlyOn(os: "linux" | "darwin" | "windows"): boolean {
  return Deno.build.os !== os;
}

/**
 * Ask the program for the directory with exactly `vars` set and, when
 * `configured` is given, a `.config.json` whose `log_dir` is that value.
 */
export async function logDirFor(
  vars: Record<string, string>,
  configured?: string,
): Promise<LogDirResult> {
  if (configured === undefined) {
    return await resolveLogDir({
      configFile: NO_CONFIG_FILE,
      env: (name) => vars[name],
    });
  }
  const dir = await Deno.makeTempDir({ prefix: "log-dir-program-" });
  try {
    const configFile = `${dir}/.config.json`;
    await Deno.writeTextFile(
      configFile,
      JSON.stringify({ log_dir: configured }),
    );
    return await resolveLogDir({ configFile, env: (name) => vars[name] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
