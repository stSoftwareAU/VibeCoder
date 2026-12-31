/**
 * Issue #873: the default log directory follows the platform's own standard.
 *
 * `$HOME/logs` follows no convention: it is not a location XDG, macOS or any
 * system-service layout nominates, and it drops fleet state — rotated
 * `worker-*.log(.gz)`, `launch-*.log`, PID and failure-streak files — straight
 * into the operator's home directory beside their own files.
 *
 * The default is now the platform's:
 *
 * | Platform | Default                                                     |
 * | -------- | ----------------------------------------------------------- |
 * | Linux    | `$XDG_STATE_HOME/vibe-coder`, else `~/.local/state/vibe-coder` |
 * | macOS    | `~/Library/Logs/vibe-coder`                                   |
 * | Windows  | `%LOCALAPPDATA%\vibe-coder\logs`                              |
 *
 * Only the `.config.json` `log_dir` key outranks the default (Issue #1388): a
 * system service keeps its logs in `/var/log/vibe-coder` by stating it there.
 * The environment overrides Issue #872 unified are ignored.
 *
 * The rule is `vibecoder log-dir` now (Issue #6365), and every case of it is
 * a Rust test beside `container/vibecoder/src/log_dir.rs`, run for each
 * system on every host (Issue #6366). What stays here is TypeScript's side of
 * the command: the `mod.ts log-dir` entry, which answers through the program
 * until #6239 moves the launchers (or #6249 at the latest) retires it, and
 * `resolveLogDirForCommand`, which carries the program's notices and
 * refusals to its callers.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { resolveLogDirForCommand } from "../commands/log_dir.ts";
import { NO_CONFIG_FILE, onlyOn } from "./support/log_dir_program.ts";

const envFrom =
  (vars: Record<string, string>) => (name: string): string | undefined =>
    vars[name];

/**
 * A home directory that exists, holding `dirs`, for the cases that depend
 * on which directories are present.
 */
async function withHome<T>(
  dirs: string[],
  body: (home: string) => Promise<T>,
): Promise<T> {
  const home = await Deno.makeTempDir({ prefix: "log-dir-home-" });
  try {
    for (const dir of dirs) {
      await Deno.mkdir(`${home}/${dir}`, { recursive: true });
    }
    return await body(home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

// The `log-dir` command is how the launchers reached the rule before they
// asked the program themselves: they capture its stdout rather than spelling the default
// in shell, so there is one default and not four (Issues #872, #873).

Deno.test({
  name:
    "log-dir command - carries the legacy notice for the launcher to print (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    await withHome(["logs"], async (home) => {
      const result = await resolveLogDirForCommand({
        env: envFrom({ HOME: home }),
        configFile: NO_CONFIG_FILE,
      });
      assertEquals(result.logDir, `${home}/.local/state/vibe-coder`);
      assertStringIncludes(result.notice ?? "", `${home}/logs`);
    });
  },
});

Deno.test("log-dir command - fails loud with no home directory (Issue #873)", async () => {
  // A launcher handed a path relative to nothing would write its logs into
  // whatever directory it happened to be started from.
  let message = "";
  try {
    await resolveLogDirForCommand({
      env: envFrom({}),
      configFile: NO_CONFIG_FILE,
    });
  } catch (error) {
    message = (error as Error).message;
  }
  assertStringIncludes(message, "HOME");
});

/** Run `mod.ts log-dir` with these Deno permissions and environment. */
function modLogDir(
  permissions: string[],
  env: Record<string, string>,
) {
  return new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--frozen",
      `--lock=${new URL("../deno.lock", import.meta.url).pathname}`,
      ...permissions,
      new URL("../mod.ts", import.meta.url).pathname,
      "log-dir",
    ],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "",
      DENO_DIR: Deno.env.get("DENO_DIR") ?? "",
      ...env,
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
}

Deno.test("log-dir command - stdout is the path alone, even under OUTPUT_JSON (Issue #873)", async () => {
  // `mod.ts` appends a result's `data` to stdout as JSON when OUTPUT_JSON is
  // set, and every launcher captures this stdout as the directory to write to.
  // A command that returned data would hand them `}`.
  const output = await modLogDir(
    ["--allow-env", "--allow-read", "--allow-run"],
    { HOME: "/tmp/vibe-log-dir-probe", OUTPUT_JSON: "true" },
  );
  const lines = new TextDecoder().decode(output.stdout).trim().split("\n");
  assertEquals(lines.length, 1, `stdout must be one line: ${lines.join("|")}`);
  const expected: Partial<Record<typeof Deno.build.os, string>> = {
    linux: "/tmp/vibe-log-dir-probe/.local/state/vibe-coder",
    darwin: "/tmp/vibe-log-dir-probe/Library/Logs/vibe-coder",
  };
  if (expected[Deno.build.os]) assertEquals(lines[0], expected[Deno.build.os]);
});

Deno.test("log-dir command - a Deno without run access is told what to change, and fails (Issue #6365)", async () => {
  // A supervisor started before Issue #6365 ran `mod.ts log-dir` with
  // `--allow-env --allow-read`. The answer now comes from the program, which
  // such a Deno cannot start: the command fails, naming itself and the fix,
  // and prints nothing a launcher could take for a directory.
  const output = await modLogDir(["--allow-env", "--allow-read"], {
    HOME: "/tmp/vibe-log-dir-probe",
  });
  assertEquals(output.success, false);
  assertEquals(new TextDecoder().decode(output.stdout).trim(), "");
  const stderr = new TextDecoder().decode(output.stderr);
  assertStringIncludes(stderr, "log-dir is answered by the vibecoder program");
  assertStringIncludes(stderr, "--allow-run");
});
