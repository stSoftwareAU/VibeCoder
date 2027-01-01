/**
 * The review-round and babysitter-repair containers run on the App token their
 * launcher hands them, and the netrc refusal ignores case (Issue #6566).
 * Every token is synthetic.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { withTempDir } from "./support/agent_run_credential_fixtures.ts";
import { withAgentStub } from "./support/agent_stub.ts";

const posixOnly = { ignore: Deno.build.os === "windows" };
const lib = new URL("../lib/", import.meta.url).href;
const denoConfig = new URL("../deno.json", import.meta.url).pathname;
const handed = "ghs_synthetichandedtoken";
const app = {
  appId: "1",
  installationId: "2",
  privateKeyPath: "",
  claimAssignee: "bot-user",
};
const managed = { requiredGithubApp: app };
const container = { VIBE_IMAGE_AGENT_PROVIDERS: "claude" };

/** Run `deno` with only the given environment, plus nothing of the host's. */
async function runDeno(
  dir: string,
  args: string[],
  env: Record<string, string>,
) {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--no-check", "--config", denoConfig, ...args],
    clearEnv: true,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: dir,
      // Never the live staged login, which a managed config deletes.
      GH_CONFIG_DIR: `${dir}/no-gh`,
      ...(Deno.env.get("DENO_DIR")
        ? { DENO_DIR: Deno.env.get("DENO_DIR")! }
        : { DENO_DIR: `${Deno.env.get("HOME")}/.cache/deno` }),
      ...env,
    },
    cwd: dir,
  }).output();
  const decoder = new TextDecoder();
  return {
    code: output.code,
    text: decoder.decode(output.stdout) + decoder.decode(output.stderr),
  };
}

/** Run a probe script in its own process; returns the JSON it printed. */
async function probe(
  dir: string,
  source: string,
  env: Record<string, string>,
  arg: unknown,
) {
  await Deno.writeTextFile(`${dir}/probe.ts`, source);
  const { text } = await runDeno(
    dir,
    [`${dir}/probe.ts`, JSON.stringify(arg)],
    env,
  );
  const line = text.split("\n").find((l) => l.startsWith("RESULT"));
  assert(line, text);
  return JSON.parse(line.slice("RESULT".length));
}

const applyProbe = `
import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
import { gitCredentialEnv } from "${lib}git_timeout.ts";
const { config, handedToken } = JSON.parse(Deno.args[0]);
let error = "";
try {
  applyServiceAccountEnv(config, undefined, undefined, { handedToken });
} catch (e) {
  error = e.message;
}
const env = Deno.env.toObject();
let git = {};
try {
  git = await gitCredentialEnv("fetch", {}) ?? {};
} catch (e) {
  git = { refused: e.message };
}
console.log("RESULT" + JSON.stringify({ env, error, git }));`;

const ambient = {
  GITHUB_TOKEN: "ghp_ambient",
  GH_ENTERPRISE_TOKEN: "ghp_ambient",
  GITHUB_APP_ID: "9",
  GITHUB_APP_INSTALLATION_ID: "9",
  GITHUB_APP_PRIVATE_KEY_PATH: "/nowhere",
  GITHUB_APP_REQUIRED: "true",
};
const appNames = [
  "GITHUB_APP_ID",
  "GITHUB_APP_INSTALLATION_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_REQUIRED",
];

Deno.test(
  "handed token - the container keeps only the App token it was handed (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const got = await probe(dir, applyProbe, {
        ...ambient,
        ...container,
        GH_TOKEN: handed,
      }, { config: managed, handedToken: true });
      assertEquals(got.error, "");
      assertEquals(got.env.GH_TOKEN, handed);
      for (
        const name of [...appNames, "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]
      ) {
        assertEquals(got.env[name], undefined, name);
      }
      assert(got.env.GH_CONFIG_DIR.includes("vibe-managed-gh"));
      assertStringIncludes(got.env.GIT_SSH_COMMAND, "SSH is refused");
      assertEquals(got.git.GH_TOKEN, handed);
      assertEquals(got.git.GIT_TERMINAL_PROMPT, "0");
    });
  },
);

for (
  const [name, token] of [
    ["a personal token", "ghp_syntheticpersonal"],
    ["an OAuth token", "gho_syntheticoauth"],
    ["no token", undefined],
  ] as const
) {
  Deno.test(
    `handed token - ${name} is refused (Issue #6566)`,
    posixOnly,
    async () => {
      await withTempDir(async (dir) => {
        const got = await probe(dir, applyProbe, {
          ...container,
          ...(token ? { GH_TOKEN: token } : {}),
        }, { config: managed, handedToken: true });
        assertStringIncludes(got.error, "installation token");
        if (token) assert(!got.error.includes(token));
        assertEquals(got.env.GH_TOKEN, undefined);
        assertEquals(got.env.GITHUB_APP_REQUIRED, "true");
        assert(got.env.GH_CONFIG_DIR.startsWith("/dev/null/"));
        assertEquals(got.git.GH_TOKEN, undefined);
      });
    },
  );
}

for (
  const [name, stamp, handedToken] of [
    ["a native host", {}, true],
    ["an ordinary command in the container", container, false],
  ] as const
) {
  Deno.test(
    `handed token - ${name} takes the normal managed path (Issue #6566)`,
    posixOnly,
    async () => {
      await withTempDir(async (dir) => {
        const got = await probe(dir, applyProbe, {
          ...stamp,
          GH_TOKEN: handed,
        }, { config: managed, handedToken });
        assertEquals(got.error, "");
        assertEquals(got.env.GH_TOKEN, undefined);
        assertEquals(got.env.GITHUB_APP_REQUIRED, "true");
        assertEquals(got.env.GITHUB_APP_ID, "1");
      });
    },
  );
}

Deno.test(
  "handed token - an unmanaged config leaves the environment alone (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const got = await probe(dir, applyProbe, {
        ...ambient,
        ...container,
        GH_TOKEN: "ghp_operator",
      }, { config: {}, handedToken: true });
      assertEquals(got.error, "");
      assertEquals(got.env.GH_TOKEN, "ghp_operator");
      assertEquals(got.env.GITHUB_TOKEN, "ghp_ambient");
      assertEquals(got.env.GITHUB_APP_ID, "9");
    });
  },
);

Deno.test(
  "handed token - the agent is launched with it and no App (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      await withAgentStub(
        `printf '%s' "$GH_TOKEN|\${GITHUB_APP_REQUIRED-unset}" > "$0.seen"\n`,
        async (stub) => {
          const got = await probe(
            dir,
            `import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
import { runClaudeWithTimeout } from "${lib}claude_runner.ts";
const { config, binary, cwd } = JSON.parse(Deno.args[0]);
applyServiceAccountEnv(config, undefined, undefined, { handedToken: true });
// The stamp has done its work; provider isolation is not under test.
Deno.env.delete("VIBE_IMAGE_AGENT_PROVIDERS");
const run = await runClaudeWithTimeout({
  prompt: "synthetic",
  cwd,
  workDir: cwd,
  timeoutSeconds: 60,
  agentBinaryPath: binary,
});
console.log("RESULT" + JSON.stringify(run.ok ? "" : run.error.message));`,
            { ...container, GH_TOKEN: handed },
            { config: managed, binary: stub.path, cwd: dir },
          );
          let seen = "";
          try {
            seen = await Deno.readTextFile(`${stub.path}.seen`);
          } catch {
            // The assertion below reports why the stub never ran.
          }
          assertEquals(seen, `${handed}|unset`, String(got));
        },
      );
    });
  },
);

for (
  const [name, token, expected] of [
    ["keeps the handed token", handed, "--response-file <value> is required"],
    ["refuses a personal token", "ghp_syntheticpersonal", "installation token"],
  ] as const
) {
  Deno.test(
    `handed token - mod.ts babysitter-repair ${name} (Issue #6566)`,
    posixOnly,
    async () => {
      await withTempDir(async (dir) => {
        // As sanitiseRepairConfig leaves it: required, with no key path.
        await Deno.writeTextFile(
          `${dir}/.config.json`,
          JSON.stringify({
            repos: ["example/repo"],
            service_accounts: ["bot-user"],
            github_app_required: true,
            github_app_id: "1",
            github_app_installation_id: "2",
            github_app_claim_assignee: "bot-user",
          }),
        );
        const got = await runDeno(
          dir,
          [new URL("../mod.ts", import.meta.url).pathname, "babysitter-repair"],
          {
            ...container,
            CONFIG_PATH: `${dir}/.config.json`,
            GH_TOKEN: token,
          },
        );
        assertEquals(got.code, 1, got.text);
        assertStringIncludes(got.text, expected);
        assert(!got.text.includes(token), got.text);
      });
    },
  );
}

Deno.test(
  "netrc - a GitHub login is refused whatever its case or layout (Issue #6566)",
  posixOnly,
  async () => {
    await withTempDir(async (dir) => {
      const login = "login someone password synthetic";
      const cases: Record<string, [string, string | null, boolean]> = {
        mixedHost: [".netrc", `machine GitHub.com ${login}`, true],
        upperKeyword: [".netrc", `MACHINE github.com ${login}`, true],
        subdomain: [".netrc", `machine api.GITHUB.com ${login}`, true],
        fallback: [".netrc", `Default ${login}`, true],
        underscore: ["_netrc", `machine github.com ${login}`, true],
        split: [".netrc", "machine\n\tgithub.com\nlogin\nsomeone", true],
        unreadable: [".netrc", null, true],
        otherHost: [".netrc", `machine notgithub.com ${login}`, false],
        suffixed: [".netrc", `machine github.com.example.org ${login}`, false],
      };
      for (const [name, [file, content]] of Object.entries(cases)) {
        await Deno.mkdir(`${dir}/${name}`);
        // A directory cannot be read as text, even by root.
        if (content === null) await Deno.mkdir(`${dir}/${name}/${file}`);
        else await Deno.writeTextFile(`${dir}/${name}/${file}`, content);
      }
      const refused = await probe(
        dir,
        `import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
const { config, dir, names } = JSON.parse(Deno.args[0]);
const refused = {};
for (const name of names) {
  try {
    applyServiceAccountEnv(config, dir + "/" + name);
    refused[name] = false;
  } catch (e) {
    refused[name] = e.message.includes("netrc");
  }
}
console.log("RESULT" + JSON.stringify(refused));`,
        {},
        { config: managed, dir, names: Object.keys(cases) },
      );
      assertEquals(
        refused,
        Object.fromEntries(
          Object.entries(cases).map(([name, [, , want]]) => [name, want]),
        ),
      );
    });
  },
);
