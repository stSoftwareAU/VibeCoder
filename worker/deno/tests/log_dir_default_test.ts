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
 * The rule is `vibecoder log-dir` now (Issue #6365); these cases ask it. The
 * program follows the system it was built for, so a case about another
 * system's default runs only there, and `container/vibecoder/src/log_dir.rs`
 * tests every system on every host.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { resolveLogDirForCommand } from "../commands/log_dir.ts";
import {
  logDirFor,
  NO_CONFIG_FILE,
  onlyOn,
} from "./support/log_dir_program.ts";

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

/** The program's answer for a home holding `dirs`. */
function noticeFor(
  dirs: string[],
  vars: Record<string, string> = {},
  configured?: string,
) {
  return withHome(dirs, async (home) => ({
    home,
    result: await logDirFor({ HOME: home, ...vars }, configured),
  }));
}

Deno.test({
  name: "log dir - Linux defaults to ~/.local/state/vibe-coder (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({ HOME: "/home/vibe" })).logDir,
      "/home/vibe/.local/state/vibe-coder",
    );
  },
});

Deno.test({
  name: "log dir - Linux honours XDG_STATE_HOME (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({ HOME: "/home/vibe", XDG_STATE_HOME: "/srv/state" }))
        .logDir,
      "/srv/state/vibe-coder",
    );
  },
});

Deno.test({
  name: "log dir - a blank or relative XDG_STATE_HOME is ignored (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    // The XDG specification says a relative value "must be ignored"; a blank
    // exported variable means unset, exactly as the overrides treat it.
    for (const value of ["", "   ", "state", "./state"]) {
      assertEquals(
        (await logDirFor({ HOME: "/home/vibe", XDG_STATE_HOME: value })).logDir,
        "/home/vibe/.local/state/vibe-coder",
        `XDG_STATE_HOME=${JSON.stringify(value)} must not be used`,
      );
    }
  },
});

Deno.test({
  name: "log dir - macOS defaults to ~/Library/Logs/vibe-coder (Issue #873)",
  ignore: onlyOn("darwin"),
  async fn() {
    assertEquals(
      (await logDirFor({ HOME: "/Users/vibe" })).logDir,
      "/Users/vibe/Library/Logs/vibe-coder",
    );
    // Console.app reads that directory; XDG is not a macOS convention, so a
    // value inherited from a shell profile must not move the logs there.
    assertEquals(
      (await logDirFor({ HOME: "/Users/vibe", XDG_STATE_HOME: "/srv/state" }))
        .logDir,
      "/Users/vibe/Library/Logs/vibe-coder",
    );
  },
});

Deno.test({
  name: "log dir - Windows defaults under LOCALAPPDATA (Issue #873)",
  ignore: onlyOn("windows"),
  async fn() {
    assertEquals(
      (await logDirFor({
        USERPROFILE: "C:\\Users\\vibe",
        LOCALAPPDATA: "C:\\Users\\vibe\\AppData\\Local",
      })).logDir,
      "C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs",
    );
    assertEquals(
      (await logDirFor({ USERPROFILE: "C:\\Users\\vibe" })).logDir,
      "C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs",
    );
  },
});

Deno.test({
  name:
    "log dir - the environment no longer outranks the platform default (Issue #1388)",
  ignore: onlyOn("linux"),
  async fn() {
    assertEquals(
      (await logDirFor({ HOME: "/home/vibe", LOG_DIR: "/var/log/vibe-coder" }))
        .logDir,
      "/home/vibe/.local/state/vibe-coder",
      "a system service states its directory as log_dir, not in the unit's environment",
    );
    assertEquals(
      (await logDirFor({
        HOME: "/home/vibe",
        LAUNCH_LOG_DIR: "/var/log/launch",
        LOG_DIR: "/var/log/vibe",
      })).logDir,
      "/home/vibe/.local/state/vibe-coder",
    );
    assertEquals(
      (await logDirFor(
        { HOME: "/home/vibe", LOG_DIR: "/var/log/vibe" },
        "/var/log/vibe-coder",
      )).logDir,
      "/var/log/vibe-coder",
      "the config key is what a system service uses",
    );
  },
});

Deno.test({
  name: "log dir - the legacy location is named, never migrated (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    const { home, result } = await noticeFor(["logs"]);
    const message = result.notice ?? "";
    assertStringIncludes(message, `${home}/logs`);
    assertStringIncludes(message, `${home}/.local/state/vibe-coder`);
    // The old directory is left alone: the notice offers the move, it does
    // not make it, and it says nothing was deleted.
    // The destination does not exist yet — that is what the notice is about —
    // so the command it offers has to create it, or it fails as printed.
    assertStringIncludes(
      message,
      `mkdir -p ${home}/.local/state/vibe-coder && mv ${home}/logs`,
    );
    assertStringIncludes(message, "left untouched");
  },
});

Deno.test({
  name: "log dir - no notice once the new location exists (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    const { result } = await noticeFor(["logs", ".local/state/vibe-coder"]);
    assertEquals(
      result.notice,
      undefined,
      "a host that already has the new directory has nothing to be told",
    );
  },
});

Deno.test("log dir - no notice without a legacy directory (Issue #873)", async () => {
  const { result } = await noticeFor([]);
  assertEquals(result.notice, undefined, "a fresh host never had $HOME/logs");
});

Deno.test("log dir - no notice when the operator pinned the location in the file (Issue #873)", async () => {
  const { result } = await noticeFor(["logs"], {}, "/var/log/vibe-coder");
  assertEquals(
    result.notice,
    undefined,
    "a stated log_dir is the operator's choice, not a default move",
  );
});

Deno.test({
  name:
    "log dir - an exported variable no longer silences the notice (Issue #1388)",
  ignore: onlyOn("linux"),
  async fn() {
    // The variable is ignored, so the default really does apply on this host;
    // the notice is how the operator learns that log_dir is now the way to
    // keep the old location.
    await withHome(["logs"], async (home) => {
      const stale: Record<string, string>[] = [
        { LOG_DIR: "/var/log/vibe-coder" },
        { LAUNCH_LOG_DIR: "/var/log/vibe-coder" },
        { LOG_DIR: `${home}/logs` },
      ];
      for (const vars of stale) {
        const { notice } = await logDirFor({ HOME: home, ...vars });
        assertStringIncludes(
          notice ?? "",
          `"log_dir": "${home}/logs"`,
          `${
            JSON.stringify(vars)
          } is ignored, so the host is told how to keep ~/logs`,
        );
      }
    });
  },
});

Deno.test("log dir - an operator who keeps $HOME/logs in the file is not nagged (Issue #873)", async () => {
  // "log_dir": "~/logs" is the documented way to stay on the old location:
  // the resolved directory IS the legacy one, so there is nothing to move.
  const { result } = await noticeFor(["logs"], {}, "~/logs");
  assertEquals(result.notice, undefined);
});

Deno.test({
  name: "log dir - the Windows notice offers a Windows move (Issue #873)",
  ignore: onlyOn("windows"),
  async fn() {
    await withHome(["logs"], async (home) => {
      const { notice } = await logDirFor({ USERPROFILE: home });
      assertStringIncludes(notice ?? "", "mkdir ");
      assertStringIncludes(notice ?? "", "move ");
      assertStringIncludes(notice ?? "", `${home}\\logs`);
    });
  },
});

// The `log-dir` command is how run.sh, loop.sh and run.ps1 reach the
// resolution above: they capture its stdout rather than spelling the default
// in shell, so there is one default and not four (Issues #872, #873).

Deno.test({
  name: "log-dir command - answers with the platform default (Issue #873)",
  ignore: onlyOn("linux"),
  async fn() {
    const result = await resolveLogDirForCommand({
      env: envFrom({ HOME: "/nonexistent-log-dir-home" }),
      configFile: NO_CONFIG_FILE,
    });
    assertEquals(
      result.logDir,
      "/nonexistent-log-dir-home/.local/state/vibe-coder",
    );
    assertEquals(result.notice, undefined);
  },
});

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

Deno.test({
  name:
    "log-dir command - a Windows host is answered in its own spelling (Issue #873)",
  ignore: onlyOn("windows"),
  async fn() {
    const result = await resolveLogDirForCommand({
      env: envFrom({
        USERPROFILE: "C:\\Users\\vibe",
        LOCALAPPDATA: "C:\\Users\\vibe\\AppData\\Local",
      }),
      configFile: NO_CONFIG_FILE,
    });
    assertEquals(
      result.logDir,
      "C:\\Users\\vibe\\AppData\\Local\\vibe-coder\\logs",
    );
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
  // The subprocess follows the host's own convention, and so does the
  // program asked directly: the two must agree.
  assertEquals(
    lines[0],
    (await logDirFor({ HOME: "/tmp/vibe-log-dir-probe" })).logDir,
  );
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
