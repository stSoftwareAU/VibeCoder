/**
 * The `git` and `gh` wrappers start through the Rust program (Issue #6242).
 *
 * The end-to-end tests run the real `vibecoder` found on PATH
 * (`deno task test:unit` builds the checkout's and puts it first); the `git`
 * and `gh` they start are stub scripts put first on the child's PATH.
 *
 * Uses Australian English throughout.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runGitCommand } from "../lib/git_timeout.ts";
import { spawnGh } from "../lib/gh_spawn.ts";
import {
  planProcessStart,
  type ProcessStart,
  readStarterOutcome,
  STARTER_BACKSTOP_MARGIN_MS,
  useRustProcessStarter,
  useRustProcessStarterInContainer,
  usingRustProcessStarter,
} from "../lib/process_start.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { envFrom } from "./support/env_lookup.ts";

const DENO_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Run `body` with the Rust starter switched on, and always switch it off. */
async function withStarter(
  body: () => Promise<void>,
  binary = "vibecoder",
): Promise<void> {
  useRustProcessStarter(binary);
  try {
    await body();
  } finally {
    useRustProcessStarter(undefined);
  }
}

/** Run `body` in a temporary directory that is removed afterwards. */
async function withTempDir(
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Write an executable shell script. */
async function writeStub(
  dir: string,
  name: string,
  script: string,
): Promise<void> {
  await writeExecutableScript(join(dir, name), `#!/bin/sh\n${script}\n`);
}

/** The real PATH with `dir` first, so a stub there wins and tools resolve. */
function pathWith(dir: string): string {
  return `${dir}${delimiter}${Deno.env.get("PATH") ?? ""}`;
}

/** The real `vibecoder`, as an absolute path. */
async function realVibecoder(): Promise<string> {
  for (const dir of (Deno.env.get("PATH") ?? "").split(delimiter)) {
    const candidate = join(dir, "vibecoder");
    try {
      await Deno.stat(candidate);
      return candidate;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  throw new Error("vibecoder is not on PATH");
}

/** True while `pid` names a process that has not exited. */
async function alive(pid: string): Promise<boolean> {
  const { stdout } = await new Deno.Command("ps", {
    args: ["-o", "stat=", "-p", pid],
  }).output();
  const state = new TextDecoder().decode(stdout).trim();
  return state !== "" && !state.startsWith("Z");
}

/** A start through the starter, for reading outcomes. */
const VIA_STARTER: ProcessStart = {
  executable: "vibecoder",
  args: [],
  limitMs: 1000,
  backstopMs: 1000 + STARTER_BACKSTOP_MARGIN_MS,
  viaStarter: true,
};

Deno.test("process_start - without a starter the program is started as it is", () => {
  assertEquals(planProcessStart("git", ["status"], 1500.5, { PATH: "/x" }), {
    executable: "git",
    args: ["status"],
    limitMs: 1500.5,
    backstopMs: 1500.5,
    viaStarter: false,
  });
  assertEquals(
    planProcessStart("gh", [], undefined).backstopMs,
    undefined,
  );
});

Deno.test("process_start - with a starter the limit is whole and the backstop later", async () => {
  await withStarter(() => {
    const start = planProcessStart("gh", ["auth"], 1500.5, {
      A: "1",
      B: "2",
    });
    assertEquals(start.executable, "vibecoder");
    assertEquals(start.args, [
      "start-process",
      "--group",
      "gh",
      "--timeout-ms",
      "1501",
      "--env",
      "A",
      "--env",
      "B",
      "--",
      "gh",
      "auth",
    ]);
    assertEquals(start.backstopMs, 1501 + STARTER_BACKSTOP_MARGIN_MS);
    // A caller that owns the abort still gets a limit.
    assert((planProcessStart("gh", [], undefined).limitMs ?? 0) > 0);
    return Promise.resolve();
  });
});

Deno.test("process_start - only the starter's last stderr line is its outcome", () => {
  const line = (kind: string) => `vibecoder start-process: ${kind}: detail`;
  assertEquals(
    readStarterOutcome(VIA_STARTER, 124, `noise\n${line("timeout")}\n`),
    "timeout",
  );
  assertThrows(
    () => readStarterOutcome(VIA_STARTER, 127, line("not started")),
    Deno.errors.NotFound,
  );
  assertThrows(
    () => readStarterOutcome(VIA_STARTER, 125, line("usage")),
    Error,
    "usage",
  );
  // The code and the prefix must agree.
  assertEquals(
    readStarterOutcome(VIA_STARTER, 124, line("refused")),
    undefined,
  );
  assertEquals(
    readStarterOutcome(VIA_STARTER, 126, `${line("refused")}\nand more`),
    undefined,
  );
  assertEquals(
    readStarterOutcome(
      { ...VIA_STARTER, viaStarter: false },
      126,
      line("refused"),
    ),
    undefined,
  );
});

Deno.test("process_start - a refused start throws and names the program", async () => {
  const { code, stderr } = await new Deno.Command("vibecoder", {
    args: [
      "start-process",
      "--group",
      "git",
      "--timeout-ms",
      "5000",
      "--",
      "gh",
    ],
    stderr: "piped",
  }).output();
  const error = assertThrows(
    () =>
      readStarterOutcome(VIA_STARTER, code, new TextDecoder().decode(stderr)),
    Error,
    "vibecoder start-process: refused:",
  );
  assertStringIncludes(error.message, '"gh"');
});

Deno.test("process_start - git runs through the starter with its own exit and stderr", async () => {
  const direct = await runGitCommand(["rev-parse", "--verify", "no-such-ref"]);
  await withStarter(async () => {
    const version = await runGitCommand(["--version"]);
    assert(version.ok);
    assertEquals(version.value.code, 0);
    assertStringIncludes(version.value.stdout, "git version");

    const failed = await runGitCommand([
      "rev-parse",
      "--verify",
      "no-such-ref",
    ]);
    assert(direct.ok && failed.ok);
    assert(failed.value.code !== 0);
    assertEquals(failed.value, direct.value);
  });
});

Deno.test("process_start - a command's own 124, 126 and 127 pass through", async () => {
  await withTempDir(async (dir) => {
    await writeStub(
      dir,
      "git",
      'echo "vibecoder start-process: refused: quoted" >&2\n' +
        'echo "own words" >&2\nexit "$2"',
    );
    await withStarter(async () => {
      for (const code of [124, 126, 127]) {
        const result = await runGitCommand(["status", String(code)], {
          env: { PATH: pathWith(dir) },
        });
        assert(result.ok);
        assertEquals(result.value.code, code);
        assertStringIncludes(result.value.stderr, "own words");
      }
    });
  });
});

Deno.test("process_start - a hanging git is stopped with its child", async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, "pid");
    await writeStub(dir, "git", `sleep 60 &\necho $! > "${pidFile}"\nwait`);
    await withStarter(async () => {
      const result = await runGitCommand(["status"], {
        env: { PATH: pathWith(dir) },
        timeoutSeconds: 2,
      });
      assert(result.ok);
      assertEquals(result.value, {
        code: 124,
        stdout: "",
        stderr: "TIMEOUT: git status timed out after 2s (Issue #619)",
      });
      assertEquals(
        await alive((await Deno.readTextFile(pidFile)).trim()),
        false,
      );
    });
  });
});

Deno.test({
  name: "process_start - a hanging git is stopped with a nested start's daemon",
  // Only Linux lets the starter adopt the daemon.
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    await withTempDir(async (dir) => {
      const pidFile = join(dir, "pid");
      // A hook of git that starts gh through the starter: the inner start
      // cleans the environment, and its daemon has left every tree and group.
      await writeStub(
        dir,
        "gh",
        `setsid env -i /bin/sh -c '/bin/sleep 60 & echo $! > "${pidFile}"' >/dev/null 2>&1`,
      );
      await writeStub(
        dir,
        "git",
        "vibecoder start-process --group gh --timeout-ms 60000 -- gh\n" +
          "sleep 60",
      );
      await withStarter(async () => {
        const result = await runGitCommand(["status"], {
          env: { PATH: pathWith(dir) },
          timeoutSeconds: 2,
        });
        assert(result.ok);
        assertEquals(result.value.code, 124);
        assertEquals(
          await alive((await Deno.readTextFile(pidFile)).trim()),
          false,
        );
      });
    });
  },
});

Deno.test("process_start - a timeout after unterminated stderr is still a timeout", async () => {
  await withTempDir(async (dir) => {
    await writeStub(dir, "git", "printf working >&2; sleep 60");
    await withStarter(async () => {
      const result = await runGitCommand(["status"], {
        env: { PATH: pathWith(dir) },
        timeoutSeconds: 1,
      });
      assert(result.ok);
      assertEquals(result.value, {
        code: 124,
        stdout: "",
        stderr: "TIMEOUT: git status timed out after 1s (Issue #619)",
      });
    });
  });
});

Deno.test("process_start - a hanging gh is exit 124", async () => {
  await withTempDir(async (dir) => {
    await writeStub(dir, "gh", "sleep 60");
    await withStarter(async () => {
      for (const stderr of ["piped", "null"] as const) {
        const result = await spawnGh(["auth", "status"], {
          env: { PATH: pathWith(dir), GH_TOKEN: "stub" },
          timeoutMs: 1000,
          stderr,
          recoverAuth: false,
        });
        assertEquals(result.code, 124);
        assertEquals(
          result.stderr,
          "TIMEOUT: gh auth status timed out after 1s",
        );
      }
    });
  });
});

Deno.test("process_start - gh gets stdin and only the named or listed variables", async () => {
  await withTempDir(async (dir) => {
    await writeStub(dir, "gh", 'echo "stdin=$(cat)"\nenv');
    // A subprocess, so the variable that must not pass is in its environment
    // without writing to this test process's.
    const script = `
      const { spawnGh } = await import(${
      JSON.stringify(new URL("../lib/gh_spawn.ts", import.meta.url).href)
    });
      const { useRustProcessStarter } = await import(${
      JSON.stringify(new URL("../lib/process_start.ts", import.meta.url).href)
    });
      useRustProcessStarter("vibecoder");
      const result = await spawnGh(["auth", "status"], {
        stdin: "from-stdin",
        env: { PATH: ${
      JSON.stringify(pathWith(dir))
    }, GH_TOKEN: "stub", NAMED_6242: "yes" },
        recoverAuth: false,
      });
      console.log(result.stdout);
    `;
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--config", join(DENO_DIR, "deno.json"), script],
      env: { GITHUB_APP_PRIVATE_KEY_PATH: "/nowhere/key.pem" },
    }).output();
    const stdout = new TextDecoder().decode(output.stdout);
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    assertStringIncludes(stdout, "stdin=from-stdin");
    assertStringIncludes(stdout, "NAMED_6242=yes");
    assertStringIncludes(stdout, "GH_TOKEN=stub");
    assertEquals(stdout.includes("GITHUB_APP_PRIVATE_KEY_PATH"), false);
  });
});

Deno.test("process_start - a synchronous git read is limited through the starter", async () => {
  await withTempDir(async (dir) => {
    await writeStub(dir, "git", "sleep 60");
    const script = `
      const { runGitReadSync } = await import(${
      JSON.stringify(new URL("../lib/git_timeout.ts", import.meta.url).href)
    });
      const { useRustProcessStarter } = await import(${
      JSON.stringify(new URL("../lib/process_start.ts", import.meta.url).href)
    });
      useRustProcessStarter("vibecoder");
      console.log(JSON.stringify(runGitReadSync(["describe"], {
        env: { PATH: ${JSON.stringify(pathWith(dir))} },
      })));
    `;
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--config", join(DENO_DIR, "deno.json"), script],
      env: { GIT_COMMAND_TIMEOUT: "1" },
    }).output();
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    assertEquals(JSON.parse(new TextDecoder().decode(output.stdout)), {
      code: 124,
      stdout: "",
      stderr: "TIMEOUT: git describe timed out after 1s (Issue #619)",
    });
  });
});

Deno.test("process_start - a program that cannot start is NotFound", async () => {
  await withTempDir(async (empty) => {
    await withStarter(async () => {
      // Discarding stderr must not hide the starter's reason.
      for (const stderr of ["piped", "null"] as const) {
        await assertRejects(
          () =>
            spawnGh(["auth", "status"], {
              env: { PATH: empty, GH_TOKEN: "stub" },
              stderr,
              recoverAuth: false,
            }),
          Deno.errors.NotFound,
          "vibecoder start-process: not started: gh: No such file or directory",
        );
      }
    }, await realVibecoder());
  });
});

Deno.test("process_start - a failing gh with stderr discarded keeps its code", async () => {
  await withTempDir(async (dir) => {
    await writeStub(dir, "gh", "echo boom >&2; exit 3");
    await withStarter(async () => {
      const result = await spawnGh(["auth", "status"], {
        env: { PATH: pathWith(dir), GH_TOKEN: "stub" },
        stderr: "null",
        recoverAuth: false,
      });
      assertEquals(result.code, 3);
      assertEquals(result.stderr, "");
    });
  });
});

Deno.test("process_start - a missing starter is an error naming it", async () => {
  const missing = "vibecoder-missing-6242";
  await withStarter(async () => {
    const result = await runGitCommand(["--version"]);
    assert(!result.ok);
    assertStringIncludes(result.error.message, missing);
    await assertRejects(
      () =>
        spawnGh(["auth", "status"], {
          env: { GH_TOKEN: "stub" },
          recoverAuth: false,
        }),
      Deno.errors.NotFound,
      missing,
    );
  }, missing);
});

Deno.test("process_start - only a stamped image switches the starter on", () => {
  try {
    for (
      const env of [envFrom(), envFrom({ VIBE_IMAGE_AGENT_PROVIDERS: "" })]
    ) {
      useRustProcessStarterInContainer(env);
      assertEquals(usingRustProcessStarter(), false);
    }
    useRustProcessStarterInContainer(() => {
      throw new Deno.errors.NotCapable("env not allowed");
    });
    assertEquals(usingRustProcessStarter(), false);
    useRustProcessStarterInContainer(
      envFrom({ VIBE_IMAGE_AGENT_PROVIDERS: "claude" }),
    );
    assertEquals(usingRustProcessStarter(), true);
  } finally {
    useRustProcessStarter(undefined);
  }
});

Deno.test("process_start - mod.ts starts git through the starter only in the image", async () => {
  await withTempDir(async (dir) => {
    const log = join(dir, "starts");
    await writeStub(dir, "vibecoder", `echo "$@" >> "${log}"\nexit 1`);
    const run = async (stamp: string) => {
      await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--frozen",
          `--lock=${join(DENO_DIR, "deno.lock")}`,
          "--allow-all",
          join(DENO_DIR, "mod.ts"),
          "check-resurrected-files",
          "--repo-dir",
          dir,
          // Without it the command stops before it starts git.
          "--default-branch",
          "main",
        ],
        cwd: dir,
        env: { PATH: pathWith(dir), VIBE_IMAGE_AGENT_PROVIDERS: stamp },
      }).output();
      return await Deno.readTextFile(log).catch((error) => {
        if (error instanceof Deno.errors.NotFound) return "";
        throw error;
      });
    };
    assertEquals(await run(""), "");
    assertStringIncludes(await run("claude"), "start-process --group git");
  });
});

/** Run `script` in a Deno process whose environment also holds `env`. */
async function evalWithEnv(
  script: string,
  env: Record<string, string>,
): Promise<string> {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["eval", "--config", join(DENO_DIR, "deno.json"), script],
    env,
  }).output();
  assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
  return new TextDecoder().decode(output.stdout);
}

/** An `import()` argument for a module under `lib/`. */
function libModule(name: string): string {
  return JSON.stringify(new URL(`../lib/${name}`, import.meta.url).href);
}

Deno.test("process_start - a copy of the whole environment does not pass the allow-list", async () => {
  await withTempDir(async (dir) => {
    await writeStub(
      dir,
      "git",
      'echo "extra=${EXTRA_6242-unset} secret=${SECRET_6242_API_KEY-unset}"',
    );
    const script = `
      const { runGitCommand } = await import(${libModule("git_timeout.ts")});
      const { useRustProcessStarter } = await import(${
      libModule("process_start.ts")
    });
      useRustProcessStarter("vibecoder");
      const result = await runGitCommand(["status"], {
        env: {
          ...Deno.env.toObject(),
          PATH: ${JSON.stringify(pathWith(dir))},
          EXTRA_6242: "x",
        },
      });
      console.log(result.value.stdout);
    `;
    const stdout = await evalWithEnv(script, {
      SECRET_6242_API_KEY: "fake-value",
    });
    assertEquals(stdout.trim(), "extra=x secret=unset");
  });
});

Deno.test("process_start - a safe.directory repair goes through the starter", async () => {
  await withTempDir(async (dir) => {
    const log = join(dir, "config-calls");
    // Real git's words, until the line has been added.
    await writeStub(
      dir,
      "git",
      `dir=$(dirname "$0")
case "$*" in
  "config "*)
    echo "$* secret=\${SECRET_6242_API_KEY-unset}" >> "$dir/config-calls"
    case "$*" in
      *--add*) touch "$dir/trusted" ;;
      *) exit 1 ;;
    esac ;;
  *)
    if [ -f "$dir/trusted" ]; then echo ok; exit 0; fi
    echo "fatal: detected dubious ownership in repository at '/work/repo'" >&2
    exit 128 ;;
esac`,
    );
    const script = `
      const { runGitCommand } = await import(${libModule("git_timeout.ts")});
      const { useRustProcessStarter } = await import(${
      libModule("process_start.ts")
    });
      useRustProcessStarter("vibecoder");
      console.log(JSON.stringify(await runGitCommand(["status"], {
        env: {
          PATH: ${JSON.stringify(pathWith(dir))},
          VIBE_IMAGE_AGENT_PROVIDERS: "claude",
        },
      })));
    `;
    const stdout = await evalWithEnv(script, {
      SECRET_6242_API_KEY: "fake-value",
    });
    assertEquals(JSON.parse(stdout), {
      ok: true,
      value: { code: 0, stdout: "ok\n", stderr: "" },
    });
    assertEquals((await Deno.readTextFile(log)).trim().split("\n"), [
      "config --global --get-all safe.directory secret=unset",
      "config --global --add safe.directory * secret=unset",
    ]);
  });
});

Deno.test("process_start - a caller abort stops gh and its child", async () => {
  await withTempDir(async (dir) => {
    const pidFiles = [join(dir, "gh.pid"), join(dir, "child.pid")];
    await writeStub(
      dir,
      "gh",
      `sleep 60 >/dev/null 2>&1 &
echo $! > "${pidFiles[1]}"
echo $$ > "${pidFiles[0]}"
wait`,
    );
    await withStarter(async () => {
      const controller = new AbortController();
      const call = spawnGh(["auth", "status"], {
        env: { PATH: pathWith(dir), GH_TOKEN: "stub" },
        signal: controller.signal,
        recoverAuth: false,
      });
      const rejected = assertRejects(() => call, DOMException, "aborted");
      const pids: string[] = [];
      for (const file of pidFiles) {
        let pid = "";
        for (let i = 0; i < 500 && !pid.endsWith("\n"); i++) {
          await new Promise((done) => setTimeout(done, 10));
          pid = await Deno.readTextFile(file).catch((error) => {
            if (error instanceof Deno.errors.NotFound) return "";
            throw error;
          });
        }
        pids.push(pid.trim());
      }
      controller.abort();
      const error = await rejected;
      assertEquals(error.name, "AbortError");
      const left: string[] = [];
      for (const pid of pids) {
        assert(pid !== "", "the stub did not write its pid");
        if (await alive(pid)) left.push(pid);
      }
      // Never leave the stubs behind when the assertion fails.
      for (const pid of left) Deno.kill(Number(pid), "SIGKILL");
      assertEquals(left, []);
    });
  });
});
