/**
 * On a `github_app_required` host the supervisors' end-of-cycle pull uses no
 * ambient GitHub login or SSH key (Issue #6566).
 *
 * Each case runs a sandboxed copy of the real `loop.sh` or `loop.ps1`: with a
 * stub `git` that records its arguments and environment, and (bash only) with
 * the real `git` against a loopback server that demands a login, with no
 * network access.
 *
 * Australian English spelling throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { killProcessTree } from "./fixtures/process_tree.ts";
import { resolvePowerShell } from "./support/pwsh.ts";

const REPO_ROOT = new URL("../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);
const PWSH = await resolvePowerShell();
const MANAGED = '{\n  "github_app_required" : true\n}\n';
const UNMANAGED = '{"github_app_required": false}\n';
const AMBIENT = {
  GH_TOKEN: "ambient-gh",
  GITHUB_TOKEN: "ambient-github",
  GIT_SSH_COMMAND: "ambient-ssh",
  GIT_ASKPASS: "ambient-askpass",
};
const PERMISSIONS = {
  run: true,
  read: true,
  write: true,
  env: true,
} as const;

const GIT_STUB = `#!/bin/bash
if [[ "$1 $2" == "ls-remote --get-url" ]]; then
  [[ -f "$HOME/origin-url" ]] && cat "$HOME/origin-url"
  exit 0
fi
[[ "$1" == config ]] && exit 0
{
  printf 'args=%s\\n' "$*"
  for name in GH_TOKEN GITHUB_TOKEN GIT_SSH_COMMAND GIT_ASKPASS GIT_TERMINAL_PROMPT; do
    printf '%s=%s\\n' "$name" "\${!name-<unset>}"
  done
  echo end
} >> "$HOME/git.log"
exit 1
`;

async function writeExecutable(path: string, text: string): Promise<void> {
  await Deno.writeTextFile(path, text);
  await Deno.chmod(path, 0o755);
}

async function readOr(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return "";
  }
}

/** Run a supervisor until `done` matches its output, then stop it. */
async function runUntil(
  dir: string,
  command: string,
  env: Record<string, string>,
  done: () => Promise<boolean>,
): Promise<string> {
  const child = new Deno.Command("bash", {
    args: ["-c", `exec ${command} > loop.log 2>&1`],
    cwd: dir,
    env: {
      LOOP_SLEEP_SECONDS: "1",
      PATH: `${dir}/bin:${Deno.env.get("PATH") ?? ""}`,
      HOME: dir,
      VIBE_STATE_DIR: `${dir}/state`,
      CONFIG_FILE: "",
      CONFIG_PATH: "",
      ...env,
    },
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !await done()) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    await killProcessTree(child);
  }
  return await readOr(`${dir}/loop.log`);
}

type Script = "loop.sh" | "loop.ps1";

/** Spelt out so the integration manifest sees which scripts this drives. */
const SOURCES: Record<Script, string> = {
  "loop.sh": `${REPO_ROOT}/loop.sh`,
  "loop.ps1": `${REPO_ROOT}/loop.ps1`,
};

async function sandbox(script: Script): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "vibe_loop_6566_" });
  await Deno.copyFile(SOURCES[script], `${dir}/${script}`);
  await Deno.chmod(`${dir}/${script}`, 0o755);
  await Deno.mkdir(`${dir}/bin`);
  await writeExecutable(`${dir}/run.sh`, "#!/bin/bash\nexit 0\n");
  await Deno.writeTextFile(`${dir}/run.ps1`, "exit 0\n");
  return dir;
}

/** One cycle's recorded git call from a supervisor with a stub `git`. */
async function stubPull(
  script: Script,
  setup: (dir: string) => Promise<void>,
  env: Record<string, string> = {},
): Promise<{ call: string; log: string }> {
  const dir = await sandbox(script);
  try {
    await writeExecutable(`${dir}/bin/git`, GIT_STUB);
    await setup(dir);
    const command = script === "loop.sh"
      ? "./loop.sh"
      : `'${PWSH}' -NoProfile -NonInteractive -File loop.ps1`;
    const log = await runUntil(
      dir,
      command,
      { ...AMBIENT, ...env },
      async () =>
        /exited with status 1 —|pull skipped/.test(
          await readOr(`${dir}/loop.log`),
        ),
    );
    const call = (await readOr(`${dir}/git.log`)).split("end\n")[0]!;
    return { call, log };
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

const config = (text: string, name = ".config.json") => (dir: string) =>
  Deno.writeTextFile(`${dir}/${name}`, text);

for (const script of ["loop.sh", "loop.ps1"] as const) {
  const ignore = Deno.build.os === "windows" ||
    (script === "loop.ps1" && PWSH === null);

  const assertAnonymous = ({ call, log }: { call: string; log: string }) => {
    for (
      const option of [
        "-c credential.helper= ",
        "-c credential.https://github.com.helper= ",
        "-c http.extraheader= ",
        "-c http.https://github.com/.extraheader= ",
        "-c url.https://github.com/.insteadOf=git@github.com: ",
        "-c url.https://github.com/.insteadOf=ssh://git@github.com/ ",
      ]
    ) {
      assertStringIncludes(call, option, log);
    }
    assert(/^args=.* pull$/m.test(call), `${call}\n${log}`);
    assertStringIncludes(call, "GH_TOKEN=<unset>\n");
    assertStringIncludes(call, "GITHUB_TOKEN=<unset>\n");
    assertStringIncludes(call, "GIT_SSH_COMMAND=false\n");
    assertStringIncludes(call, "GIT_TERMINAL_PROMPT=0\n");
    assert(!call.includes("ambient-"), call);
    assertStringIncludes(log, "anonymous git pull (github_app_required");
  };

  const assertPlain = ({ call, log }: { call: string; log: string }) => {
    assertStringIncludes(call, "args=pull\n", log);
    assertStringIncludes(call, "GH_TOKEN=ambient-gh\n");
    assertStringIncludes(call, "GIT_SSH_COMMAND=ambient-ssh\n");
    assertStringIncludes(log, "git pull exited with status 1");
    assert(!log.includes("anonymous"), log);
  };

  Deno.test({
    name: `${script} - a managed host pulls with no ambient credential`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      assertAnonymous(await stubPull(script, config(MANAGED)));
    },
  });

  const assertSkipped = ({ call, log }: { call: string; log: string }) => {
    assertEquals(call, "", log);
    assertStringIncludes(
      log,
      `${script}: anonymous git pull skipped: a stored git login`,
    );
  };

  Deno.test({
    name: `${script} - a netrc login for github.com skips the managed pull`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      for (
        const [name, text] of [
          [".netrc", "machine github.com\nlogin a password b\n"],
          ["_netrc", "default login a password b\n"],
        ] as const
      ) {
        assertSkipped(
          await stubPull(script, async (dir) => {
            await config(MANAGED)(dir);
            await config(text, name)(dir);
          }),
        );
      }
    },
  });

  Deno.test({
    name: `${script} - a netrc login for another machine still pulls`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      assertAnonymous(
        await stubPull(script, async (dir) => {
          await config(MANAGED)(dir);
          await config("machine example.com login a password b\n", ".netrc")(
            dir,
          );
        }),
      );
    },
  });

  Deno.test({
    name: `${script} - userinfo in the remote URL skips the managed pull`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      assertSkipped(
        await stubPull(script, async (dir) => {
          await config(MANAGED)(dir);
          await config("https://a:b@github.com/o/r.git\n", "origin-url")(dir);
        }),
      );
    },
  });

  Deno.test({
    name: `${script} - an unmanaged host runs plain git pull`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      assertPlain(await stubPull(script, config(UNMANAGED)));
      assertPlain(await stubPull(script, () => Promise.resolve()));
    },
  });

  Deno.test({
    name: `${script} - CONFIG_FILE and CONFIG_PATH name the file that decides`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      for (const name of ["CONFIG_FILE", "CONFIG_PATH"]) {
        assertAnonymous(
          await stubPull(script, config(MANAGED, "moved.json"), {
            [name]: "moved.json",
          }),
        );
      }
    },
  });

  Deno.test({
    name: `${script} - a config that exists but cannot be read is managed`,
    ignore,
    permissions: PERMISSIONS,
    async fn() {
      // A directory: unreadable as a file even when the tests run as root.
      assertAnonymous(
        await stubPull(script, (dir) => Deno.mkdir(`${dir}/.config.json`)),
      );
    },
  });
}

/** Answers every request with a Basic challenge and logs its headers. */
const CHALLENGE_SERVER = `
Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: ({ port }) => console.log(port) }, (request) => {
  Deno.writeTextFileSync(Deno.args[0], "request " + (request.headers.get("authorization") ?? "none") + "\\n", { append: true });
  return new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
});
`;

/**
 * One cycle with the real `git`, under a global config and an environment that
 * offer a credential helper, an extra header and an SSH command, each leaving
 * a mark when used. Nothing leaves this machine: HTTPS to github.com goes to a
 * closed proxy port.
 */
async function realPull(
  configText: string,
  remote: "loopback" | "ssh",
  extraHeader = true,
  rewriteLogin = false,
) {
  const dir = await sandbox("loop.sh");
  const server = new Deno.Command(Deno.execPath(), {
    args: ["eval", CHALLENGE_SERVER, `${dir}/requests`],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = server.stdout.getReader();
  try {
    const port = new TextDecoder().decode((await reader.read()).value).trim();
    const helper = `"!f() { echo $0 >> '${dir}/helper-used'; }; f"`;
    await writeExecutable(
      `${dir}/bin/marker-ssh`,
      `#!/bin/bash\necho used >> '${dir}/ssh-used'\nexit 1\n`,
    );
    await Deno.writeTextFile(
      `${dir}/gitconfig`,
      `[credential]\n\thelper = ${helper}\n` +
        `[credential "http://127.0.0.1:${port}"]\n\thelper = ${helper}\n` +
        (extraHeader
          ? `[http]\n\textraHeader = "Authorization: Basic YW1iaWVudA=="\n`
          : "") +
        (rewriteLogin
          ? `[url "http://amb:pw@127.0.0.1:${port}/"]\n` +
            `\tinsteadOf = http://127.0.0.1:${port}/\n`
          : ""),
    );
    await Deno.writeTextFile(`${dir}/.config.json`, configText);
    const env = {
      GIT_CONFIG_GLOBAL: `${dir}/gitconfig`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSH_COMMAND: `${dir}/bin/marker-ssh`,
      GIT_TERMINAL_PROMPT: "0",
      https_proxy: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      no_proxy: "127.0.0.1",
      NO_PROXY: "127.0.0.1",
    };
    const url = remote === "ssh"
      ? "git@github.com:example/repo.git"
      : `http://127.0.0.1:${port}/repo.git`;
    for (
      const args of [
        ["init", "-q"],
        ["remote", "add", "origin", url],
      ]
    ) {
      const result = await new Deno.Command("git", {
        args,
        cwd: dir,
        env: { ...env, HOME: dir },
        stdin: "null",
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
    }
    const log = await runUntil(
      dir,
      "./loop.sh",
      env,
      async () =>
        /exited with status|pull skipped/.test(
          await readOr(`${dir}/loop.log`),
        ),
    );
    return {
      log,
      helper: await readOr(`${dir}/helper-used`),
      ssh: await readOr(`${dir}/ssh-used`),
      requests: await readOr(`${dir}/requests`),
    };
  } finally {
    await reader.cancel();
    server.kill("SIGKILL");
    await server.status;
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test({
  name: "loop.sh - real git on a managed host asks no helper and sends nothing",
  ignore: Deno.build.os === "windows",
  permissions: PERMISSIONS,
  async fn() {
    // The control: an unmanaged host uses both, so the fixture can see them.
    const control = await realPull(UNMANAGED, "loopback");
    assert(control.helper !== "", control.log);
    assertStringIncludes(control.requests, "Basic YW1iaWVudA==", control.log);

    // A stored extra header: no pull at all, so it is never sent.
    const stored = await realPull(MANAGED, "loopback");
    assertEquals(stored.requests, "", stored.log);
    assertStringIncludes(stored.log, "anonymous git pull skipped");

    const managed = await realPull(MANAGED, "loopback", false);
    assertStringIncludes(managed.requests, "request none", managed.log);
    assert(!managed.requests.includes("Basic"), managed.requests);
    assertEquals(managed.helper, "", managed.log);
    assertStringIncludes(managed.log, "anonymous git pull");
  },
});

Deno.test({
  name: "loop.sh - an insteadOf login skips the managed pull",
  ignore: Deno.build.os === "windows",
  permissions: PERMISSIONS,
  async fn() {
    // The control: the rule really does put the login on the wire.
    const control = await realPull(UNMANAGED, "loopback", false, true);
    assertStringIncludes(control.requests, "Basic YW1iOnB3", control.log);

    const managed = await realPull(MANAGED, "loopback", false, true);
    assertEquals(managed.requests, "", managed.log);
    assertStringIncludes(managed.log, "anonymous git pull skipped");
  },
});

Deno.test({
  name: "loop.sh - real git on a managed host never starts SSH",
  ignore: Deno.build.os === "windows",
  permissions: PERMISSIONS,
  async fn() {
    const control = await realPull(UNMANAGED, "ssh");
    assert(control.ssh !== "", control.log);

    const managed = await realPull(MANAGED, "ssh", false);
    assertEquals(managed.ssh, "", managed.log);
    assertEquals(managed.helper, "", managed.log);
    assertStringIncludes(managed.log, "https://github.com/example/repo.git");
  },
});

/** Netrc texts and whether each holds a login git would send to GitHub. */
const NETRC_TABLE: [string, boolean][] = [
  ["machine github.com login a password b\n", true],
  ["machine api.github.com login a password b\n", true],
  ["MACHINE GitHub.com login a password b\n", true],
  ["default login a password b\n", true],
  ["machine\n\tgithub.com\nlogin a\npassword b\n", true],
  ["machine notgithub.com login a password b\n", false],
  ["machine github.com.example.org login a password b\n", false],
  ["machine example.com login a password b\n", false],
];

for (const script of ["loop.sh", "loop.ps1"] as const) {
  Deno.test({
    name: `${script} - the shared netrc table decides whether to pull`,
    ignore: Deno.build.os === "windows" ||
      (script === "loop.ps1" && PWSH === null),
    permissions: PERMISSIONS,
    async fn() {
      const got: [string, boolean][] = [];
      for (const [text] of NETRC_TABLE) {
        const { call, log } = await stubPull(script, async (dir) => {
          await config(MANAGED)(dir);
          await config(text, ".netrc")(dir);
        });
        const skipped = log.includes("anonymous git pull skipped");
        // A cycle that neither skipped nor pulled proves nothing.
        assert(skipped ? call === "" : / pull$/m.test(call), `${text}\n${log}`);
        got.push([text, skipped]);
      }
      assertEquals(got, NETRC_TABLE);
    },
  });
}

/** Whether the worker refuses each netrc, through its public entry point. */
const WORKER_PROBE = `
import { applyServiceAccountEnv } from "${REPO_ROOT}/worker/deno/lib/service_account_env.ts";
const [dir, count] = Deno.args;
const app = { appId: "1", installationId: "2", privateKeyPath: "", claimAssignee: "bot-user" };
const refused = [];
for (let i = 0; i < Number(count); i++) {
  try {
    applyServiceAccountEnv({ requiredGithubApp: app }, dir + "/" + i);
    refused.push(false);
  } catch (e) {
    if (!e.message.includes("netrc")) throw e;
    refused.push(true);
  }
}
console.log(JSON.stringify(refused));
`;

Deno.test({
  name: "worker - the shared netrc table decides what is refused",
  ignore: Deno.build.os === "windows",
  permissions: PERMISSIONS,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "vibe_netrc_6566_" });
    try {
      for (const [i, [text]] of NETRC_TABLE.entries()) {
        await Deno.mkdir(`${dir}/${i}`);
        await Deno.writeTextFile(`${dir}/${i}/.netrc`, text);
      }
      await Deno.writeTextFile(`${dir}/probe.ts`, WORKER_PROBE);
      const info = await new Deno.Command(Deno.execPath(), {
        args: ["info", "--json"],
        stdin: "null",
      }).output();
      assert(info.success, new TextDecoder().decode(info.stderr));
      const { denoDir } = JSON.parse(new TextDecoder().decode(info.stdout));
      // Its own process: applying a managed config rewrites the environment.
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "--no-check",
          "--config",
          `${REPO_ROOT}/worker/deno/deno.json`,
          `${dir}/probe.ts`,
          dir,
          String(NETRC_TABLE.length),
        ],
        clearEnv: true,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: dir,
          TMPDIR: dir,
          // Never the live staged login, which a managed config deletes.
          GH_CONFIG_DIR: `${dir}/no-gh`,
          DENO_DIR: denoDir,
        },
        stdin: "null",
      }).output();
      const decoder = new TextDecoder();
      assert(output.success, decoder.decode(output.stderr));
      const refused: boolean[] = JSON.parse(decoder.decode(output.stdout));
      assertEquals(
        NETRC_TABLE.map(([text], i) => [text, refused[i]]),
        NETRC_TABLE,
      );
    } finally {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
  },
});
