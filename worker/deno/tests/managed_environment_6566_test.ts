/**
 * Managed mode (`github_app_required`) leaves no ambient GitHub login reachable
 * and needs no shared one (Issue #6566). Every key and token is synthetic.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
// config.ts first: agent_provider.ts cannot be the first module of the graph.
import { loadConfig } from "../lib/config.ts";
import { resolveAgentProvider } from "../lib/agent_provider.ts";
import { detectUnknownConfigKeys } from "../lib/config_unknown_keys.ts";
import { validateGitHubAppConfig } from "../lib/config_validator.ts";
import {
  checkCredentialPreflight,
  classifyCredentialFailure,
} from "../lib/credential_preflight.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { appOnlyGitEnv, gitCredentialEnv } from "../lib/git_timeout.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  checkWorkerCredentials,
  createDefaultRunWorkerDeps,
} from "../lib/run_worker.ts";
import {
  detectFailureCategory,
  getFailureDiagnosis,
  getFailureDiagnosisOneliner,
} from "../lib/failure_diagnosis.ts";
import { sharedTmpStateDir } from "../lib/private_cache_dir.ts";
import {
  buildServiceAccountEnv,
  SSH_REFUSED_COMMAND,
  UNUSABLE_GH_CONFIG_DIR,
} from "../lib/service_account_env.ts";
import {
  createMissingScopeWarner,
  workflowScopePushRefusalMessage,
} from "../lib/workflow_scope.ts";
import { validateConfigFileJson } from "../lib/validation.ts";
import { emptyEnv, envFrom } from "./support/env_lookup.ts";
import {
  APP_ID,
  INSTALLATION_ID,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const posixOnly = { ignore: Deno.build.os === "windows" };
// `Deno.uid()` needs --allow-sys, which `deno task test:unit` does not grant.
const isRoot = Deno.build.os !== "windows" &&
  new TextDecoder().decode(
      (await new Deno.Command("id", { args: ["-u"] }).output()).stdout,
    ).trim() === "0";
const lib = new URL("../lib/", import.meta.url).href;

/** The runner's module cache, so a child with its own HOME resolves offline. */
const denoDir = Deno.env.get("DENO_DIR") ?? JSON.parse(
  new TextDecoder().decode(
    (await new Deno.Command(Deno.execPath(), { args: ["info", "--json"] })
      .output()).stdout,
  ),
).denoDir;

/** Run a probe script in its own process; returns the JSON it printed. */
async function probe(
  dir: string,
  source: string,
  env: Record<string, string>,
  arg: unknown,
) {
  const script = `${dir}/probe.ts`;
  await Deno.writeTextFile(script, source);
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--no-check",
      "--config",
      new URL("../deno.json", import.meta.url).pathname,
      script,
      JSON.stringify(arg),
    ],
    // Nothing of the host's beyond PATH and the module cache: inside the
    // container an inherited environment would name the live staged login,
    // which applying a managed config deletes.
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      DENO_DIR: denoDir,
      VIBE_IMAGE_AGENT_PROVIDERS: "",
      GH_CONFIG_DIR: `${dir}/no-gh`,
      VIBE_CREDENTIAL_DIR: "",
      ...env,
    },
    cwd: dir,
  }).output();
  const line = new TextDecoder().decode(output.stdout).split("\n")
    .find((l) => l.startsWith("RESULT"));
  assert(line, new TextDecoder().decode(output.stderr));
  return JSON.parse(line.slice("RESULT".length));
}

Deno.test(
  "managed mode - a child process inherits no ambient login (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await Deno.mkdir(`${dir}/ambient-gh`);
      await Deno.writeTextFile(
        `${dir}/ambient-gh/hosts.yml`,
        "github.com:\n  oauth_token: ghp_ambient\n",
      );
      await Deno.writeTextFile(`${dir}/id_key`, "synthetic");
      const tokens = {
        GH_TOKEN: "ghp_a",
        GITHUB_TOKEN: "ghp_b",
        GH_ENTERPRISE_TOKEN: "ghp_c",
        GITHUB_ENTERPRISE_TOKEN: "ghp_d",
      };
      const run = (config: Record<string, unknown>) =>
        probe(
          dir,
          `import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
applyServiceAccountEnv(JSON.parse(Deno.args[0]));
const out = await new Deno.Command("/usr/bin/env").output();
const child = Object.fromEntries(new TextDecoder().decode(out.stdout)
  .split("\\n").filter(Boolean).map((l) => {
    const at = l.indexOf("=");
    return [l.slice(0, at), l.slice(at + 1)];
  }));
let hosts = true;
try { Deno.statSync(child.GH_CONFIG_DIR + "/hosts.yml"); } catch { hosts = false; }
console.log("RESULT" + JSON.stringify({ child, hosts }));`,
          {
            ...tokens,
            PATH: "/usr/bin:/bin",
            HOME: dir,
            TMPDIR: dir,
            GH_CONFIG_DIR: `${dir}/ambient-gh`,
          },
          {
            ghConfigDir: `${dir}/ambient-gh`,
            sshKeyPath: `${dir}/id_key`,
            ...config,
          },
        );

      const managed = await run({
        requiredGithubApp: {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: `${dir}/app.pem`,
          claimAssignee: "",
          coordinationRepositories: ["org/repo"],
        },
      });
      for (const name of Object.keys(tokens)) {
        assertEquals(managed.child[name], undefined, name);
      }
      assertStringIncludes(managed.child.GH_CONFIG_DIR, "vibe-managed-gh");
      assertEquals(managed.hosts, false);
      assertEquals(managed.child.GIT_SSH_COMMAND, SSH_REFUSED_COMMAND);

      const control = await run({});
      assertEquals(control.child.GH_TOKEN, "ghp_a");
      assertEquals(control.child.GH_CONFIG_DIR, `${dir}/ambient-gh`);
      assertEquals(control.hosts, true);
      assertStringIncludes(control.child.GIT_SSH_COMMAND, `${dir}/id_key`);
    });
  },
);

const managedConfig = {
  ghConfigDir: "",
  sshKeyPath: "",
  requiredGithubApp: {
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    privateKeyPath: "/k.pem",
    claimAssignee: "",
    coordinationRepositories: [],
  },
};

Deno.test(
  "managed mode - the gh directory is private and holds no login (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const build = (gh: string) =>
        buildServiceAccountEnv(managedConfig, dir, emptyEnv, gh);
      const gh = `${dir}/gh`;
      await Deno.mkdir(gh, { mode: 0o755 });
      await Deno.writeTextFile(`${gh}/hosts.yml`, "oauth_token: ghp_x\n");
      assertEquals(build(gh).GH_CONFIG_DIR, gh);
      assertEquals((await Deno.stat(gh)).mode! & 0o777, 0o700);
      assertEquals(Array.from(Deno.readDirSync(gh)), []);

      await Deno.symlink(gh, `${dir}/link`);
      assertThrows(() => build(`${dir}/link`), Error, "github_app_required");
      await Deno.writeTextFile(`${dir}/file`, "");
      assertThrows(() => build(`${dir}/file`), Error, "github_app_required");
      await Deno.mkdir(`${dir}/open`);
      await Deno.chmod(`${dir}/open`, 0o777);
      assertThrows(() => build(`${dir}/open`), Error, "writable by others");
    });
  },
);

Deno.test(
  "managed mode - only the App token answers git, over HTTPS (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/ambient`,
        "#!/bin/sh\ncat >/dev/null\nprintf 'username=person\\npassword=ambient-pw\\n'\n",
      );
      await writeExecutableScript(
        `${dir}/gh`,
        '#!/bin/sh\n[ "$1 $2 $3" = "auth git-credential get" ] || exit 0\n' +
          "cat >/dev/null\n" +
          "printf 'username=x-access-token\\npassword=%s\\n' \"$GH_TOKEN\"\n",
      );
      await Deno.writeTextFile(
        `${dir}/.gitconfig`,
        `[credential]\n\thelper = !${dir}/ambient\n` +
          `[credential "https://github.com"]\n\thelper = !${dir}/ambient\n` +
          "[http]\n\textraheader = AUTHORIZATION: ambient\n" +
          `[http "https://github.com/"]\n\textraheader = AUTHORIZATION: scoped\n`,
      );
      const base = {
        HOME: dir,
        PATH: `${dir}:/usr/bin:/bin`,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
        GIT_TERMINAL_PROMPT: "0",
      };
      const git = async (
        args: string[],
        env: Record<string, string>,
        input = "",
      ) => {
        const child = new Deno.Command("git", {
          args,
          env,
          clearEnv: true,
          cwd: dir,
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(input));
        await writer.close();
        const out = await child.output();
        return new TextDecoder().decode(out.stdout) +
          new TextDecoder().decode(out.stderr);
      };
      const fill = (env: Record<string, string>) =>
        git(["credential", "fill"], env, "protocol=https\nhost=github.com\n\n");
      const managed = (await gitCredentialEnv(
        "fetch",
        base,
        () => Promise.resolve("ghs_app"),
      ))!;

      assertStringIncludes(await fill(managed), "password=ghs_app");
      assertStringIncludes(await fill(base), "password=ambient-pw");
      const header = async (env: Record<string, string>) =>
        (await git([
          "config",
          "--get-urlmatch",
          "http.extraheader",
          "https://github.com/o/r",
        ], env)).trim();
      assertEquals(await header(managed), "");
      assertEquals(await header(base), "AUTHORIZATION: scoped");
      for (
        const remote of [
          "git@github.com:org/repo",
          "ssh://git@github.com/org/repo",
        ]
      ) {
        assertEquals(
          (await git(["ls-remote", "--get-url", remote], managed)).trim(),
          "https://github.com/org/repo",
        );
      }
      // A remote the rewrite does not cover reaches the refusing SSH command.
      assertStringIncludes(
        await git(["ls-remote", "git@example.invalid:org/repo"], {
          ...managed,
          GIT_SSH_COMMAND: SSH_REFUSED_COMMAND,
        }),
        "github_app_required: SSH is refused",
      );
    });
  },
);

Deno.test("managed mode - git config entries are appended, a bad count refused (Issue #6566)", () => {
  const appended = appOnlyGitEnv(envFrom({ GIT_CONFIG_COUNT: "2" }));
  assertEquals(appended.GIT_CONFIG_COUNT, "8");
  assertEquals(appended.GIT_CONFIG_KEY_2, "credential.helper");
  assertEquals(appended.GIT_CONFIG_VALUE_2, "");
  assertEquals(appended.GIT_CONFIG_KEY_6, "http.extraheader");
  assertEquals(appended.GIT_CONFIG_VALUE_6, "");
  assertEquals(
    appended.GIT_CONFIG_KEY_7,
    "http.https://github.com/.extraheader",
  );
  assertEquals(appended.GIT_CONFIG_VALUE_7, "");
  assertEquals(appended.GIT_CONFIG_KEY_0, undefined);
  // Git reads this inherited `-c` list after the entries above.
  assertEquals(appended.GIT_CONFIG_PARAMETERS, "");
  assertThrows(
    () => appOnlyGitEnv(envFrom({ GIT_CONFIG_COUNT: "two" })),
    Error,
    "GIT_CONFIG_COUNT",
  );
});

Deno.test(
  "managed mode - git does not rebuild the shared login (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/git`,
        `#!/bin/sh\necho "$@" >> "${dir}/calls"\n[ "$1" = config ] && exit 0\n` +
          'echo "fatal: could not read Username" >&2\nexit 128\n',
      );
      const calls = async (managed: boolean) => {
        await Deno.writeTextFile(`${dir}/calls`, "");
        await probe(
          dir,
          `import { runGitCommand, setRequiredGitToken } from "${lib}git_timeout.ts";
if (JSON.parse(Deno.args[0])) setRequiredGitToken(() => Promise.resolve("ghs_app"));
await runGitCommand(["fetch", "origin"]);
console.log("RESULT0");`,
          {
            PATH: `${dir}:/usr/bin:/bin`,
            HOME: dir,
            TMPDIR: dir,
            VIBE_IMAGE_AGENT_PROVIDERS: "claude",
          },
          managed,
        );
        return (await Deno.readTextFile(`${dir}/calls`)).trim().split("\n");
      };
      // Managed mode only reads the config: no `git config --global` repair.
      assertEquals(await calls(true), ["config --list -z", "fetch origin"]);
      assert(
        (await calls(false)).some((c) => c.startsWith("config --global ")),
        "control repairs",
      );
    });
  },
);

interface GitCase {
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

interface GitOutcome {
  ok: boolean;
  code?: number;
  text: string;
}

/** Real git through `runGitCommand`, in its own process. Only loopback is up. */
async function realGit(
  dir: string,
  managed: boolean,
  cases: GitCase[],
): Promise<GitOutcome[]> {
  return await probe(
    dir,
    `import { runGitCommand, setRequiredGitToken } from "${lib}git_timeout.ts";
const { managed, cases } = JSON.parse(Deno.args[0]);
if (managed) setRequiredGitToken(() => Promise.resolve("ghs_app"));
const out = [];
for (const { args, cwd, env } of cases) {
  // A proxy nobody listens on: nothing can leave the host.
  const r = await runGitCommand(args, {
    cwd,
    env: {
      https_proxy: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      no_proxy: "127.0.0.1",
      NO_PROXY: "127.0.0.1",
      ...env,
    },
  });
  out.push(r.ok
    ? { ok: true, code: r.value.code, text: r.value.stderr }
    : { ok: false, text: r.error.message });
}
console.log("RESULT" + JSON.stringify(out));`,
    {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      GIT_CONFIG_GLOBAL: `${dir}/.gitconfig`,
      TMPDIR: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_PARAMETERS: "",
      GIT_TERMINAL_PROMPT: "0",
    },
    { managed, cases },
  );
}

/**
 * A loopback server in its own process, the only one granted the network. It
 * logs each request's `authorization` header; `take` reads and clears the log.
 */
async function headerServer(dir: string) {
  const script = `${dir}/server.js`;
  const log = `${dir}/headers`;
  await Deno.writeTextFile(log, "");
  await Deno.writeTextFile(
    script,
    `const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen: ({ port }) => console.log(port) },
  (request) => {
    const header = JSON.stringify(request.headers.get("authorization"));
    Deno.writeTextFileSync(Deno.args[0], header + "\\n", { append: true });
    return new Response("no", { status: 404 });
  },
);
`,
  );
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-config",
      "--no-lock",
      "--allow-net=127.0.0.1",
      `--allow-write=${log}`,
      script,
      log,
    ],
    stdout: "piped",
  }).spawn();
  const reader = child.stdout.getReader();
  const port = Number(new TextDecoder().decode((await reader.read()).value));
  assert(port > 0, "the header server did not start");
  return {
    port,
    take: async (): Promise<(string | null)[]> => {
      const lines = (await Deno.readTextFile(log)).split("\n").filter(Boolean);
      await Deno.writeTextFile(log, "");
      return lines.map((line) => JSON.parse(line));
    },
    stop: async () => {
      child.kill();
      await reader.cancel();
      await child.status;
    },
  };
}

/** A repository at `path` whose local config ends with `config`. */
async function gitRepo(path: string, config: string): Promise<string> {
  const init = await new Deno.Command("git", {
    args: ["init", "--quiet", path],
  }).output();
  assert(init.success, new TextDecoder().decode(init.stderr));
  await Deno.writeTextFile(`${path}/.git/config`, config, { append: true });
  return path;
}

Deno.test(
  "managed mode - git sends no header scoped to a URL (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const server = await headerServer(dir);
      try {
        const org = `http://127.0.0.1:${server.port}/org`;
        const remote = `${org}/repo.git`;
        const scoped = (url: string, login: string) =>
          `[http "${url}"]\n\textraheader = Authorization: Basic ${login}\n`;
        await Deno.writeTextFile(`${dir}/.gitconfig`, scoped(org, "global"));
        const repo = await gitRepo(`${dir}/repo`, scoped(remote, "local"));
        const args = ["ls-remote", remote];
        const cases: GitCase[] = [
          { args, cwd: dir },
          { args, cwd: repo },
          // An inherited `-c` list is read after every other source.
          {
            args,
            cwd: dir,
            env: {
              GIT_CONFIG_PARAMETERS:
                `'http.${remote}.extraheader=Authorization: Basic inherited'`,
            },
          },
        ];
        const sent = async (managed: boolean) => {
          await server.take();
          const results = await realGit(dir, managed, cases);
          assert(results.every((r) => r.ok), JSON.stringify(results));
          return await server.take();
        };

        // Git sends every matching header, not only the most specific.
        assertEquals(await sent(false), [
          "Basic global",
          "Basic global, Basic local",
          "Basic global, Basic inherited",
        ]);
        assertEquals(await sent(true), [null, null, null]);
      } finally {
        await server.stop();
      }
    });
  },
);

Deno.test(
  "managed mode - a GitHub login in a git URL refuses the call (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const login = "https://alice:s3cretpw@github.com/org/repo";
      const clean = "https://github.com/org/repo";
      const origin = (lines: string) => `[remote "origin"]\n${lines}`;
      const fetch = ["ls-remote", "origin"];
      const refused: [string, GitCase][] = [
        ["remote.origin.url", {
          args: fetch,
          cwd: await gitRepo(`${dir}/url`, origin(`\turl = ${login}\n`)),
        }],
        ["remote.origin.pushurl", {
          args: fetch,
          cwd: await gitRepo(
            `${dir}/pushurl`,
            origin(`\turl = ${clean}\n\tpushurl = ${login}\n`),
          ),
        }],
        // The login is the subsection, so it is in the key and not the value.
        ["url.https://***@github.com/.insteadof", {
          args: fetch,
          cwd: await gitRepo(
            `${dir}/insteadof`,
            origin(`\turl = ${clean}\n`) +
              `[url "https://alice:s3cretpw@github.com/"]\n` +
              "\tinsteadOf = https://github.com/\n",
          ),
        }],
        ["the command line", { args: ["ls-remote", login], cwd: dir }],
      ];
      const results = await realGit(dir, true, refused.map(([, c]) => c));
      refused.forEach(([where], i) => {
        const { ok, text } = results[i]!;
        assertEquals(ok, false, where);
        assertStringIncludes(text, "github_app_required: ");
        assertStringIncludes(text, where);
        assertStringIncludes(text, "holds a GitHub login in a URL");
        assert(!/alice|s3cretpw/.test(text), text);
      });

      // Without a GitHub login, git runs and fails only at the dead proxy.
      const allowed = await realGit(dir, true, [
        {
          args: fetch,
          cwd: await gitRepo(`${dir}/clean`, origin(`\turl = ${clean}\n`)),
        },
        { args: ["ls-remote", "https://bob:pw@example.com/r"], cwd: dir },
      ]);
      for (const { ok, code, text } of allowed) {
        assertEquals([ok, code], [true, 128], text);
        assertStringIncludes(text, "127.0.0.1");
      }
    });
  },
);

Deno.test(
  "managed mode - a login in a URL key with no trailing slash (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const login = "https://alice:s3cretpw@";
      // A repository whose origin is on GitHub, with one more section.
      const withSection = async (
        name: string,
        section: string,
        url: string,
        line: string,
      ): Promise<GitCase> => ({
        args: ["ls-remote", "origin"],
        cwd: await gitRepo(
          `${dir}/${name}`,
          '[remote "origin"]\n\turl = https://github.com/org/repo\n' +
            `[${section} "${url}"]\n\t${line}\n`,
        ),
      });
      // [section, host as written, variable, value]
      const refused: [string, string, string, string][] = [
        // Git rewrites by prefix, so the base may hold only part of the host.
        ["url", "github.com", "insteadOf", "https://github.com"],
        ["url", "", "insteadOf", "https://"],
        ["url", "git", "insteadOf", "https://git"],
        ["url", "github.com", "pushInsteadOf", "https://github.com"],
        ["url", "", "pushInsteadOf", "https://"],
        ["url", "git", "pushInsteadOf", "https://git"],
        ["url", "github.com/", "pushInsteadOf", "https://github.com/"],
        ["url", "api.github.com", "insteadOf", "gh:"],
        ["http", "github.com", "extraheader", "X-A: b"],
        ["credential", "github.com", "helper", ""],
      ];
      const cases = await Promise.all(
        refused.map(([section, host, name, value], i) =>
          withSection(
            `refused${i}`,
            section,
            `${login}${host}`,
            `${name} = ${value}`,
          )
        ),
      );
      const results = await realGit(dir, true, cases);
      refused.forEach(([section, host, name], i) => {
        const where = `${section}.https://***@${host}.${name.toLowerCase()}`;
        const { ok, text } = results[i]!;
        assertEquals(ok, false, where);
        assertStringIncludes(
          text,
          `github_app_required: git configuration ${where} holds a GitHub login`,
        );
        assert(!/alice|s3cretpw/.test(text), text);
      });

      const allowed = await realGit(dir, true, [
        await withSection(
          "other",
          "url",
          `${login}gitlab.example`,
          "insteadOf = https://gitlab.example",
        ),
        await withSection(
          "other-slash",
          "url",
          `${login}gitlab.example/`,
          "insteadOf = https://gitlab.example/",
        ),
        await withSection(
          "no-login",
          "url",
          "https://github.com/",
          "insteadOf = gh:",
        ),
      ]);
      for (const { ok, code, text } of allowed) {
        assertEquals([ok, code], [true, 128], text);
        assertStringIncludes(text, "127.0.0.1");
      }
    });
  },
);

Deno.test(
  "managed mode - unreadable git config refuses the call (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await Deno.writeTextFile(`${dir}/.gitconfig`, "[broken\n");
      const [result] = await realGit(dir, true, [
        { args: ["ls-remote", "https://github.com/org/repo"], cwd: dir },
      ]);
      assertEquals(result!.ok, false);
      assertStringIncludes(
        result!.text,
        "github_app_required: git's configuration cannot be read",
      );
      assertStringIncludes(result!.text, "bad config");
    });
  },
);

Deno.test("managed mode - coordination repositories are parsed and merged (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/config.json`;
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        repos: ["org/a"],
        github_app_required: true,
        github_app_coordination_repos: ["ORG/A", "org/deps", "org/*"],
      }),
    );
    const config = await loadConfig(path, { env: emptyEnv });
    assertEquals(config.requiredGithubApp?.coordinationRepositories, [
      "org/a",
      "org/deps",
    ]);
  });
  assertEquals(
    detectUnknownConfigKeys({ github_app_coordination_repos: [] }),
    [],
  );
  assertEquals(
    validateConfigFileJson({ github_app_coordination_repos: "org/a" }).ok,
    false,
  );
});

Deno.test("managed mode - validation names settings that cannot work (Issue #6566)", () => {
  const base = {
    github_app_required: true,
    github_app_id: APP_ID,
    github_app_installation_id: INSTALLATION_ID,
    github_app_private_key_path: "/dev/null",
    github_app_claim_assignee: "holder",
    service_accounts: ["holder"],
    repos: ["org/a"],
  };
  const ok = validateGitHubAppConfig({
    ...base,
    github_app_coordination_repos: ["ORG/deps"],
  });
  assertEquals([ok.errors, ok.warnings], [[], []]);

  const bad = validateGitHubAppConfig({
    ...base,
    ssh_key_path: "~/.ssh/key",
    github_app_coordination_repos: ["other/deps", "nonsense"],
  });
  assertEquals(bad.errors.length, 1);
  assertStringIncludes(bad.errors[0]!, "nonsense");
  assertStringIncludes(bad.warnings.join(), "ssh_key_path");
  assertStringIncludes(bad.warnings.join(), "other (other/deps)");

  const unmanaged = validateGitHubAppConfig({
    ssh_key_path: "~/.ssh/key",
    repos: ["org/a", "other/b"],
  });
  assertEquals(unmanaged.warnings, []);
});

const providers = [resolveAgentProvider("claude")];
const providerEnv = envFrom({ CLAUDE_CODE_OAUTH_TOKEN: "synthetic" });

Deno.test("managed preflight - the App key is the only GitHub material (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    await Deno.mkdir(`${dir}/gh`);
    const githubApp = { privateKeyPath: `${dir}/gh/app.pem` };
    const check = () =>
      checkCredentialPreflight({
        dir,
        env: providerEnv,
        providers,
        githubApp,
      });

    await Deno.writeTextFile(`${dir}/gh/hosts.yml`, "oauth_token: ghp_x\n", {
      mode: 0o600,
    });
    const onlyHosts = await check();
    assertEquals(onlyHosts.githubSource, null);
    const failure = onlyHosts.failures[0]!;
    assertEquals(failure.code, "github-app-key-missing");
    assertEquals(classifyCredentialFailure(failure), "github-auth");
    assertStringIncludes(failure.message, githubApp.privateKeyPath);
    assertStringIncludes(failure.message, "github_app_private_key_path");

    await Deno.writeTextFile(githubApp.privateKeyPath, "");
    assertStringIncludes((await check()).failures[0]!.message, "is empty");

    await Deno.writeTextFile(githubApp.privateKeyPath, "synthetic");
    await Deno.remove(`${dir}/gh/hosts.yml`);
    const onlyKey = await check();
    assertEquals([onlyKey.ok, onlyKey.githubSource], [true, "app"]);

    // A leftover shared login is not a failure, but is reported.
    await Deno.writeTextFile(`${dir}/gh/hosts.yml`, "oauth_token: ghp_x\n");
    const lines: string[] = [];
    assertEquals(
      await checkWorkerCredentials({
        dir,
        env: providerEnv,
        setEnv: () => {},
        providers,
        githubApp,
        log: (line) => lines.push(line),
      }),
      null,
    );
    assertEquals(
      lines.filter((l) => l.includes("no longer used")).length,
      1,
    );
  });
});

Deno.test("managed mode - no OAuth scope is looked up or demanded (Issue #6566)", async () => {
  const set: Record<string, string> = {};
  await createDefaultRunWorkerDeps((name, value) => void (set[name] = value))
    .logGhScopes(
      { ...buildDefaultWorkerConfig(), ...managedConfig },
    );
  assertEquals(set, {
    GH_TOKEN_SCOPE_SUMMARY: "scopes=<github-app> (OAuth scopes not applicable)",
  });
});

const support = new URL("./support/", import.meta.url).href;

/** The environment of a probe that calls `applyServiceAccountEnv`. */
const probeEnv = (dir: string, extra: Record<string, string> = {}) => ({
  PATH: `${dir}:/usr/bin:/bin`,
  HOME: dir,
  TMPDIR: dir,
  ...extra,
});

Deno.test(
  "managed mode - applying the env registers readiness for the auth check (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const result = await probe(
        dir,
        `import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
import { checkGhAuth } from "${lib}gh_auth.ts";
import { readinessFake } from "${support}managed_readiness_fake.ts";
const config = JSON.parse(Deno.args[0]);
applyServiceAccountEnv(config);
globalThis.fetch = readinessFake().fetchFn;
const checked = await checkGhAuth({
  githubAppId: config.requiredGithubApp.appId,
  githubAppInstallationId: config.requiredGithubApp.installationId,
  githubAppPrivateKeyPath: config.requiredGithubApp.privateKeyPath,
});
console.log("RESULT" + JSON.stringify(
  checked.ok ? "passed" : checked.error.message,
));`,
        probeEnv(dir),
        {
          ...managedConfig,
          requiredGithubApp: {
            ...managedConfig.requiredGithubApp,
            privateKeyPath: await keyFile(dir),
          },
          repos: ["acme/one"],
          serviceAccounts: [],
        },
      );
      assertStringIncludes(result, "is not in service_accounts");
    });
  },
);

/** Apply, then report what the process is left with after any failure. */
const applyProbe =
  `import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
import { runGitCommand } from "${lib}git_timeout.ts";
let error = "";
try { applyServiceAccountEnv(JSON.parse(Deno.args[0])); }
catch (e) { error = e.message; }
const env = Deno.env.toObject();
let git = "not run";
if (error) {
  const ran = await runGitCommand(["ls-remote", "origin"]);
  git = ran.ok ? "ran" : ran.error.message;
}
console.log("RESULT" + JSON.stringify({ error, env, git }));`;

Deno.test(
  "managed mode - a failed preparation leaves no GitHub access (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/git`,
        `#!/bin/sh\necho ran >> "${dir}/calls"\n`,
      );
      // A file where the private gh directory belongs.
      await Deno.writeTextFile(
        sharedTmpStateDir("vibe-managed-gh", envFrom({ TMPDIR: dir })),
        "",
      );
      const { error, env, git } = await probe(
        dir,
        applyProbe,
        probeEnv(dir, {
          GH_TOKEN: "ghp_ambient",
          GH_CONFIG_DIR: `${dir}/ambient-gh`,
          GITHUB_APP_ID: "999",
        }),
        managedConfig,
      );
      assertStringIncludes(error, "private gh directory");
      assertEquals(env.GH_TOKEN, undefined);
      assertEquals(env.GITHUB_APP_REQUIRED, "true");
      assertEquals(env.GITHUB_APP_ID, "");
      assertEquals(env.GIT_SSH_COMMAND, SSH_REFUSED_COMMAND);
      assertEquals(env.GH_CONFIG_DIR, UNUSABLE_GH_CONFIG_DIR);
      assertStringIncludes(git, "GitHub App");
      await assertRejects(() => Deno.stat(`${dir}/calls`));
    });
  },
);

Deno.test(
  "managed mode - the staged login is deleted in the container only (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const mount = `${dir}/.vibe-coder/credentials/gh`;
      const staged = `${dir}/staged`;
      // The mounted source the staged copy was made from.
      await Deno.mkdir(mount, { recursive: true });
      await Deno.writeTextFile(`${mount}/hosts.yml`, "oauth_token: ghp_x\n");
      const run = async (ghDir: string, container: boolean) => {
        await Deno.mkdir(ghDir, { recursive: true });
        await Deno.writeTextFile(`${ghDir}/hosts.yml`, "oauth_token: ghp_x\n");
        const { error } = await probe(
          dir,
          applyProbe,
          probeEnv(dir, {
            GH_CONFIG_DIR: ghDir,
            ...(container ? { VIBE_IMAGE_AGENT_PROVIDERS: "claude" } : {}),
          }),
          managedConfig,
        );
        assertEquals(error, "");
        return await Deno.stat(`${ghDir}/hosts.yml`).then(
          () => "kept",
          () => "deleted",
        );
      };
      assertEquals(await run(staged, true), "deleted");
      assertEquals(await run(staged, false), "kept");
      assertEquals(await run(mount, true), "kept");

      // A login that cannot be deleted stops the preparation.
      const stuck = `${dir}/stuck`;
      await Deno.mkdir(`${stuck}/hosts.yml/child`, { recursive: true });
      const failed = await probe(
        dir,
        applyProbe,
        probeEnv(dir, {
          GH_CONFIG_DIR: stuck,
          VIBE_IMAGE_AGENT_PROVIDERS: "claude",
        }),
        managedConfig,
      );
      assertStringIncludes(failed.error, "cannot be deleted");
      assertEquals(failed.env.GH_CONFIG_DIR, UNUSABLE_GH_CONFIG_DIR);
    });
  },
);

Deno.test(
  "managed mode - a login with no mounted source is kept and refused (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const only = `${dir}/only`;
      await Deno.mkdir(only);
      await Deno.writeTextFile(`${only}/hosts.yml`, "oauth_token: ghp_x\n");
      const { error, env } = await probe(
        dir,
        applyProbe,
        probeEnv(dir, {
          GH_CONFIG_DIR: only,
          VIBE_IMAGE_AGENT_PROVIDERS: "claude",
        }),
        managedConfig,
      );
      assertStringIncludes(error, `${only}/hosts.yml`);
      assertStringIncludes(error, "an operator must remove it");
      assertEquals(env.GH_CONFIG_DIR, UNUSABLE_GH_CONFIG_DIR);
      assert((await Deno.stat(`${only}/hosts.yml`)).isFile);
    });
  },
);

Deno.test(
  "managed mode - a netrc GitHub login is refused (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const run = async (netrc: string) => {
        await Deno.writeTextFile(`${dir}/.netrc`, netrc);
        return await probe(dir, applyProbe, probeEnv(dir), managedConfig);
      };
      const refused = await run("machine github.com login a password s3cret\n");
      assertStringIncludes(refused.error, `${dir}/.netrc`);
      assertStringIncludes(refused.error, "ahead of the App token");
      assert(!refused.error.includes("s3cret"));
      assertEquals(refused.env.GH_CONFIG_DIR, UNUSABLE_GH_CONFIG_DIR);
      const other = await run("machine example.com login a password b\n");
      assertEquals(other.error, "");
    });
  },
);

/** Configure git as worker startup does, then report the outcome. */
const gitConfigProbe =
  `import { buildDefaultWorkerConfig } from "${lib}config_defaults.ts";
import { createDefaultRunWorkerDeps } from "${lib}run_worker.ts";
const managed = JSON.parse(Deno.args[0]);
const failure = await createDefaultRunWorkerDeps().configureGitIdentity(
  "synthetic-worker[bot]",
  { ...buildDefaultWorkerConfig(), ...managed },
);
console.log("RESULT" + JSON.stringify(failure));`;

Deno.test(
  "managed mode - the container's git config is written once per key (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(`${dir}/gh`, "#!/bin/sh\necho 4242\n");
      const global = `${dir}/gitconfig`;
      // What the entrypoint and an older launch leave behind.
      await Deno.writeTextFile(
        global,
        "[safe]\n\tdirectory = *\n\tdirectory = *\n\tdirectory = /keep\n",
      );
      const run = (
        config: unknown,
        extra: Record<string, string> = {},
      ) =>
        probe(
          dir,
          gitConfigProbe,
          probeEnv(dir, {
            GIT_CONFIG_GLOBAL: global,
            GIT_CONFIG_NOSYSTEM: "1",
            VIBE_IMAGE_AGENT_PROVIDERS: "claude",
            ...extra,
          }),
          config,
        );
      const untouched = await Deno.readTextFile(global);
      assertEquals(await run({}), null);
      assertEquals(
        await run(managedConfig, { VIBE_IMAGE_AGENT_PROVIDERS: "" }),
        null,
      );
      assertEquals(await Deno.readTextFile(global), untouched);

      assertEquals(await run(managedConfig), null);
      // Git may reorder keys within a section, so compare the entries.
      const listed = async () => {
        const out = await new Deno.Command("git", {
          args: ["config", "--file", global, "--list"],
        }).output();
        return new TextDecoder().decode(out.stdout).split("\n").sort();
      };
      const first = await listed();
      assertEquals(await run(managedConfig), null);
      assertEquals(await listed(), first);

      const all = async (key: string) => {
        const out = await new Deno.Command("git", {
          args: ["config", "--file", global, "--get-all", key],
        }).output();
        return new TextDecoder().decode(out.stdout).split("\n").slice(0, -1);
      };
      assertEquals(await all("user.name"), ["synthetic-worker[bot]"]);
      assertEquals(await all("user.email"), [
        "4242+synthetic-worker[bot]@users.noreply.github.com",
      ]);
      assertEquals((await all("safe.directory")).sort(), ["*", "/keep"]);
      assertEquals(await all("url.https://github.com/.insteadOf"), [
        "git@github.com:",
        "ssh://git@github.com/",
      ]);
      assertEquals(await all("credential.https://github.com.helper"), [
        "",
        "!gh auth git-credential",
      ]);

      const failure = await run(managedConfig, {
        GIT_CONFIG_GLOBAL: `${dir}/absent/gitconfig`,
      });
      assertStringIncludes(failure, "could not write the git config");
    });
  },
);

Deno.test("managed mode - workflow refusals name the App permission (Issue #6566)", () => {
  const managed = envFrom({ GITHUB_APP_REQUIRED: "true" });
  const message = workflowScopePushRefusalMessage("", managed);
  assertStringIncludes(message, "`workflows` permission");
  assertStringIncludes(message, "--operation readiness");
  assert(!message.includes("hosts.yml"));
  assertEquals(detectFailureCategory(message), "token_scope");

  const warned: string[] = [];
  createMissingScopeWarner(managed)((line) => warned.push(line));
  for (
    const text of [
      warned[0]!,
      getFailureDiagnosis("token_scope", "not_assessed", "", managed),
      getFailureDiagnosisOneliner(
        "token_scope",
        "not_assessed",
        undefined,
        managed,
      ),
    ]
  ) {
    assertStringIncludes(text, "workflows");
    assert(!text.includes("OAuth") && !text.includes("hosts.yml"), text);
  }
  assertStringIncludes(
    workflowScopePushRefusalMessage("", emptyEnv),
    "gh/hosts.yml",
  );
});

/** Run the real mod.ts against one `.config.json`, with fake `gh` and `git`. */
async function runMod(
  dir: string,
  content: string,
  args: string[],
  mode?: number,
) {
  const record = '#!/bin/sh\necho "${0##*/} token=$GH_TOKEN ' +
    `dir=$GH_CONFIG_DIR" >> "${dir}/calls"\necho '[]'\n`;
  await writeExecutableScript(`${dir}/gh`, record);
  await writeExecutableScript(`${dir}/git`, record);
  await Deno.writeTextFile(`${dir}/calls`, "");
  const configFile = `${dir}/.config.json`;
  // A second run in the same directory must replace an unreadable file.
  await Deno.remove(configFile).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  await Deno.writeTextFile(configFile, content);
  if (mode !== undefined) await Deno.chmod(configFile, mode);
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      "--no-check",
      "--config",
      new URL("../deno.json", import.meta.url).pathname,
      new URL("../mod.ts", import.meta.url).pathname,
      ...args,
    ],
    clearEnv: true,
    env: {
      ...probeEnv(dir),
      CONFIG_FILE: configFile,
      VIBE_IMAGE_AGENT_PROVIDERS: "",
      GH_TOKEN: "ghp_ambient",
      GH_CONFIG_DIR: `${dir}/ambient-gh`,
      DENO_DIR: Deno.env.get("DENO_DIR") ??
        `${Deno.env.get("HOME")}/.cache/deno`,
    },
    cwd: dir,
  }).output();
  return {
    code: output.code,
    stderr: new TextDecoder().decode(output.stderr),
    calls: await Deno.readTextFile(`${dir}/calls`),
  };
}

const availability = [
  "check-repo-availability",
  "--repo",
  "org/repo",
  "--github-user",
  "someone",
];
const refusalLine = "asks for github_app_required but could not be";

for (
  const [name, content, mode] of [
    [
      "a wrongly typed key",
      '{ "github_app_required": true, "repos": 7 }',
      undefined,
    ],
    ["invalid JSON", '{ "github_app_required" : true,', undefined],
    ["an unreadable file", '{ "github_app_required": true }', 0o000],
  ] as const
) {
  // chmod cannot hide a file from root.
  const rootSkips = mode !== undefined && isRoot;
  Deno.test({
    name: `managed mode - ${name} leaves mod.ts no GitHub login (Issue #6566)` +
      (rootSkips ? " [skipped: root reads any file]" : ""),
    ignore: Deno.build.os === "windows" || rootSkips,
    fn: async () => {
      await withTempDir(async (dir) => {
        const ran = await runMod(dir, content, availability, mode);
        assertStringIncludes(ran.stderr, "[SECURITY]");
        assertStringIncludes(ran.stderr, refusalLine);
        assertStringIncludes(ran.stderr, `${dir}/.config.json`);
        assert(!ran.calls.includes("ghp_ambient"), ran.calls);
        assert(!ran.calls.includes("ambient-gh"), ran.calls);

        const version = await runMod(dir, content, ["version"], mode);
        assertEquals(version.code, 0, version.stderr);
      });
    },
  });
}

Deno.test(
  "managed mode - a broken unmanaged config keeps the ambient login (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const ran = await runMod(dir, '{ "repos": 7 }', availability);
      assert(!ran.stderr.includes("[SECURITY]"), ran.stderr);
      assertStringIncludes(
        ran.calls,
        `gh token=ghp_ambient dir=${dir}/ambient-gh`,
      );
    });
  },
);

Deno.test("managed mode - mod.ts without config read access still runs (Issue #6566)", async () => {
  await withTempDir(async (dir) => {
    const root = new URL("../../../", import.meta.url).pathname;
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-prompt",
        `--allow-read=${root}`,
        "--allow-env=DEBUG,LOG_LEVEL,CONFIG_FILE,CONFIG_PATH,OUTPUT_JSON",
        "--config",
        new URL("../deno.json", import.meta.url).pathname,
        new URL("../mod.ts", import.meta.url).pathname,
        "version",
      ],
      clearEnv: true,
      env: {
        CONFIG_PATH: `${dir}/.config.json`,
        DENO_DIR: Deno.env.get("DENO_DIR") ??
          `${Deno.env.get("HOME")}/.cache/deno`,
      },
      cwd: dir,
    }).output();
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
  });
});

/**
 * `git checkout` through `runGitCommand` with a stub git, which reports a
 * promisor remote (or not) and records the environment `checkout` got.
 */
async function lazyCheckout(
  dir: string,
  mode: "minted" | "mint-fails" | "unmanaged",
  config: string,
  command: string[] = ["checkout", "main"],
) {
  await writeExecutableScript(
    `${dir}/git`,
    `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$*" in
  *"config --list -z") printf '${config}' ;;
  *) env > "${dir}/env" ;;
esac
`,
  );
  await Deno.writeTextFile(`${dir}/calls`, "");
  const { ok, mints } = await probe(
    dir,
    `import { runGitCommand, setRequiredGitToken } from "${lib}git_timeout.ts";
const { mode, command } = JSON.parse(Deno.args[0]);
let mints = 0;
if (mode !== "unmanaged") {
  setRequiredGitToken(() => {
    mints++;
    return mode === "minted"
      ? Promise.resolve("ghs_app")
      : Promise.reject(new Error("synthetic mint failure"));
  });
}
const r = await runGitCommand(command);
console.log("RESULT" + JSON.stringify({ ok: r.ok && r.value.code === 0, mints }));`,
    {
      PATH: `${dir}:/usr/bin:/bin`,
      HOME: dir,
      TMPDIR: dir,
      GH_TOKEN: "ghp_ambient",
      GITHUB_TOKEN: "ghp_ambient",
      GIT_CONFIG_COUNT: "0",
    },
    { mode, command },
  );
  const env = Object.fromEntries(
    (await Deno.readTextFile(`${dir}/env`)).split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const at = line.indexOf("=");
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
  const calls = (await Deno.readTextFile(`${dir}/calls`)).trim().split("\n");
  return { ok, mints, env, calls };
}

const promisor = "remote.origin.promisor\\ntrue\\0";

Deno.test(
  "managed mode - a lazy fetch uses the App token only (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      for (
        const [config, command] of [
          [promisor, ["checkout", "main"]],
          ["extensions.partialclone\\norigin\\0", ["checkout", "main"]],
          [promisor, ["commit", "-m", "message"]],
          [promisor, ["status", "--porcelain"]],
        ] as const
      ) {
        const ran = await lazyCheckout(dir, "minted", config, [...command]);
        assertEquals([ran.ok, ran.mints], [true, 1]);
        assertEquals(ran.calls, ["config --list -z", command.join(" ")]);
        assertEquals(ran.env.GH_TOKEN, "ghs_app");
        assertEquals(ran.env.GIT_CONFIG_KEY_0, "credential.helper");
        assertEquals(ran.env.GIT_CONFIG_VALUE_0, "");
        assertEquals(ran.env.GIT_ASKPASS, "");
      }

      // No token: the checkout still runs, with no login to fetch with.
      const failed = await lazyCheckout(dir, "mint-fails", promisor);
      assertEquals([failed.ok, failed.mints], [true, 1]);
      assertEquals(failed.env.GH_TOKEN, "");
      assertEquals(failed.env.GITHUB_TOKEN, "");
      assertEquals(failed.env.GIT_CONFIG_KEY_0, "credential.helper");

      const full = await lazyCheckout(
        dir,
        "minted",
        "remote.origin.promisor\\nfalse\\0",
      );
      assertEquals([full.ok, full.mints], [true, 0]);
      assertEquals(full.env.GH_TOKEN, "ghp_ambient");
      assertEquals(full.env.GIT_CONFIG_COUNT, "0");

      const unmanaged = await lazyCheckout(dir, "unmanaged", promisor);
      assertEquals(unmanaged.calls, ["checkout main"]);
      assertEquals(unmanaged.env.GH_TOKEN, "ghp_ambient");
      assertEquals(unmanaged.env.GIT_CONFIG_COUNT, "0");
    });
  },
);

Deno.test(
  "managed mode - git asks no askpass program (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/askpass`,
        `#!/bin/sh\necho asked >> "${dir}/asked"\necho person\n`,
      );
      // No helper answers, so git would turn to askpass.
      await writeExecutableScript(`${dir}/gh`, "#!/bin/sh\ncat >/dev/null\n");
      await Deno.writeTextFile(
        `${dir}/.gitconfig`,
        `[core]\n\taskPass = ${dir}/askpass\n`,
      );
      const base = {
        HOME: dir,
        PATH: `${dir}:/usr/bin:/bin`,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
        GIT_TERMINAL_PROMPT: "0",
        SSH_ASKPASS: `${dir}/askpass`,
      };
      const asked = async (env: Record<string, string>) => {
        await Deno.writeTextFile(`${dir}/asked`, "");
        const child = new Deno.Command("git", {
          args: ["credential", "fill"],
          env,
          clearEnv: true,
          cwd: dir,
          stdin: "piped",
          stdout: "null",
          stderr: "null",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(
          new TextEncoder().encode("protocol=https\nhost=github.com\n\n"),
        );
        await writer.close();
        await child.status;
        return (await Deno.readTextFile(`${dir}/asked`)) !== "";
      };
      assertEquals(await asked(base), true);
      assertEquals(
        await asked({ ...base, ...appOnlyGitEnv(envFrom(base)) }),
        false,
      );
    });
  },
);

Deno.test(
  "managed mode - gh runs git with the App-only settings (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await writeExecutableScript(
        `${dir}/gh`,
        // Git's settings only: a whole environment could hold secrets.
        `#!/bin/sh\nenv | grep '^GIT_' > "${dir}/env"\nexit 0\n`,
      );
      const run = async (args: string[], managed: boolean) => {
        await Deno.remove(`${dir}/env`).catch(() => {});
        const result = await probe(
          dir,
          `import { spawnGh } from "${lib}gh_spawn.ts";
const r = await spawnGh(JSON.parse(Deno.args[0]), { env: { GH_TOKEN: "ghs_app" } });
console.log("RESULT" + JSON.stringify({ code: r.code, stderr: r.stderr }));`,
          {
            PATH: `${dir}:/usr/bin:/bin`,
            HOME: dir,
            TMPDIR: dir,
            XDG_CONFIG_HOME: dir,
            GIT_CONFIG_GLOBAL: `${dir}/.gitconfig`,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "0",
            ...(managed ? { GITHUB_APP_REQUIRED: "true" } : {}),
          },
          args,
        );
        const env = await Deno.readTextFile(`${dir}/env`).catch(() => null);
        return { ...result, env };
      };
      const commands = [
        ["repo", "clone", "org/repo"],
        ["repo", "fork", "org/repo"],
        ["repo", "sync"],
        ["pr", "checkout", "1"],
      ];

      await Deno.writeTextFile(`${dir}/.gitconfig`, "");
      const clone = await run(commands[0]!, true);
      assertEquals(clone.code, 0, clone.stderr);
      const has = (line: string) => clone.env!.includes(line);
      assert(has("GIT_CONFIG_KEY_0=credential.helper\n"), "no helper reset");
      assert(has("GIT_CONFIG_VALUE_0=\n"), "helper reset not blank");
      assert(has("GIT_ASKPASS=\n"), "askpass not blanked");

      const plain = await run(commands[0]!, false);
      assertEquals(plain.code, 0, plain.stderr);
      assert(!plain.env!.includes("GIT_CONFIG_KEY_0"), "helper reset added");
      assert(!plain.env!.includes("GIT_ASKPASS"), "askpass was set");

      await Deno.writeTextFile(
        `${dir}/.gitconfig`,
        `[url "https://alice:s3cretpw@github.com/"]\n` +
          "\tinsteadOf = https://github.com/\n",
      );
      for (const args of commands) {
        const refused = await run(args, true);
        assertEquals(
          [refused.code, refused.env === null],
          [1, true],
          args.join(" "),
        );
        assertStringIncludes(refused.stderr, "holds a GitHub login in a URL");
        assert(!/alice|s3cretpw/.test(refused.stderr), refused.stderr);
      }
      // With no trailing slash, the key joins the host to `.insteadof`.
      await Deno.writeTextFile(
        `${dir}/.gitconfig`,
        `[url "https://alice:s3cretpw@git"]\n\tinsteadOf = https://git\n`,
      );
      const partial = await run(commands[0]!, true);
      assertEquals(
        [partial.code, partial.env === null],
        [1, true],
        partial.stderr,
      );
      assertStringIncludes(partial.stderr, "url.https://***@git.insteadof");
      assert(!/alice|s3cretpw/.test(partial.stderr), partial.stderr);
      // A command for which gh runs no git is not held to the config.
      assertEquals((await run(["pr", "view", "1"], true)).code, 0);
      assertEquals((await run(commands[0]!, false)).code, 0);
    });
  },
);
