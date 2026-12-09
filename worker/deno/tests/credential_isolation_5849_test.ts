/**
 * What the coding agent's process identity can read (Issue #5849).
 *
 * Everything here uses synthetic credentials written into a temporary
 * directory the test creates. No real credential, home directory or token is
 * ever touched.
 *
 * VERIFIED
 *   - Environment: the Claude child environment holds only the selected
 *     provider token and the run's `GH_TOKEN`. The unselected pool tokens and
 *     the GitHub App signing key are absent (enforced, control C20).
 *   - Filesystem: a process running as the coding agent's own identity (the
 *     same uid as the worker, because the agent is spawned without a uid
 *     change) can read the whole provider pool and both the mounted and the
 *     staged `gh` credential. These are the open gaps R9 and R11 in
 *     docs/THREAT-MODEL.md.
 *   - Optionally, where the `agent` account and sudo exist, that the account
 *     which runs untrusted repository commands cannot read the staged `gh`
 *     credential.
 *
 * NOT CLAIMED
 *   - No live worker, container or real secret is exercised.
 *   - #5879's scoped-token launch and refresh path is not on main, so it is
 *     not verified here.
 *
 * The second test is a tripwire: it ties the measurement to the THREAT-MODEL
 * record, so the document cannot drift from what is actually readable. When
 * the measurement and the R9/R11 rows disagree, one of them is wrong and the
 * row must be updated.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals } from "@std/assert";
import { buildClaudeChildEnv } from "../lib/claude_env.ts";
import {
  mountedHostsPath,
  restageGhConfigDir,
} from "../lib/gh_credential_stage.ts";
import {
  DEFAULT_CREDENTIAL_DIR_SUFFIX,
  GH_CREDENTIAL_SUBDIR,
  GH_HOSTS_FILE,
} from "../lib/credential_preflight.ts";
import {
  asUntrustedUser,
  canRunAsUntrustedUser,
} from "../lib/untrusted_command_env.ts";

const SELECTED = "synthetic-5849-selected-provider-token";
const UNSELECTED = "synthetic-5849-unselected-provider-token";
const BROAD_GH = "synthetic-5849-broad-gh-credential";
const RUN_GH = "synthetic-5849-run-scoped-gh-token";
const APP_KEY = "synthetic-5849-app-signing-key";

/** The marker the THREAT-MODEL rows carry when the exposure is measured. */
const MEASURED_MARKER = "measured readable (#5849)";

interface Fixture {
  root: string;
  home: string;
  state: string;
  selectedFile: string;
  unselectedFile: string;
  mountedHosts: string;
  stagedHosts: string;
  control: string;
  childEnv: Record<string, string>;
}

async function buildFixture(): Promise<Fixture> {
  const root = await Deno.makeTempDir({ prefix: "cred-isolation-5849-" });
  try {
    // Traversable by another account, so only the per-file modes decide.
    await Deno.chmod(root, 0o711);
    const home = `${root}/home`;
    await Deno.mkdir(home, { mode: 0o711 });
    await Deno.chmod(home, 0o711);

    const credentials = `${home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}`;
    const claudeDir = `${credentials}/claude`;
    const ghDir = `${credentials}/${GH_CREDENTIAL_SUBDIR}`;
    await Deno.mkdir(claudeDir, { recursive: true });
    await Deno.mkdir(ghDir, { recursive: true });
    // Every directory from the home down to the files, owner-only.
    let dir = credentials;
    while (dir.length > home.length) {
      await Deno.chmod(dir, 0o700);
      dir = dir.slice(0, dir.lastIndexOf("/"));
    }
    await Deno.chmod(claudeDir, 0o700);
    await Deno.chmod(ghDir, 0o700);

    const selectedFile = `${claudeDir}/provider.env`;
    const unselectedFile = `${claudeDir}/provider-2.env`;
    await Deno.writeTextFile(
      selectedFile,
      `CLAUDE_CODE_OAUTH_TOKEN=${SELECTED}\n`,
      { mode: 0o600 },
    );
    await Deno.writeTextFile(
      unselectedFile,
      `CLAUDE_CODE_OAUTH_TOKEN=${UNSELECTED}\n`,
      { mode: 0o600 },
    );
    const mountedHosts = mountedHostsPath(home);
    assertEquals(mountedHosts, `${ghDir}/${GH_HOSTS_FILE}`);
    await Deno.writeTextFile(
      mountedHosts,
      `github.com:\n    user: synthetic-5849-user\n    oauth_token: ${BROAD_GH}\n`,
      { mode: 0o600 },
    );

    const state = `${root}/state`;
    await Deno.mkdir(state, { mode: 0o711 });
    await Deno.chmod(state, 0o711);
    const env: Record<string, string> = { HOME: home, VIBE_STATE_DIR: state };
    const staged = restageGhConfigDir({
      home,
      env: (name) => env[name],
      warn: () => {},
    });
    // Positive control: the real production staging ran.
    assertEquals(staged, `${state}/gh-config`);

    const control = `${root}/harmless-5849.txt`;
    await Deno.writeTextFile(control, "harmless fixture 5849", {
      mode: 0o644,
    });
    await Deno.chmod(control, 0o644);

    const childEnv = buildClaudeChildEnv({
      PATH: "/usr/bin:/bin",
      HOME: home,
      GH_TOKEN: RUN_GH,
      GH_CONFIG_DIR: staged!,
      CLAUDE_CODE_OAUTH_TOKEN: SELECTED,
      CLAUDE_CODE_OAUTH_TOKEN_2: UNSELECTED,
      GITHUB_APP_PRIVATE_KEY: APP_KEY,
      GITHUB_APP_PRIVATE_KEY_PATH: `${root}/app-key.synthetic`,
    });

    return {
      root,
      home,
      state,
      selectedFile,
      unselectedFile,
      mountedHosts,
      stagedHosts: `${staged}/${GH_HOSTS_FILE}`,
      control,
      childEnv,
    };
  } catch (error) {
    await Deno.remove(root, { recursive: true });
    throw error;
  }
}

async function run(
  cmd: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string }> {
  const output = await new Deno.Command(cmd[0]!, {
    args: cmd.slice(1),
    env,
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
  };
}

Deno.test("Issue #5849: the agent child process environment holds only the selected provider token and the run's GH_TOKEN", async () => {
  const fixture = await buildFixture();
  try {
    const { code, stdout } = await run(["env"], fixture.childEnv);
    assertEquals(code, 0);
    const lines = stdout.split("\n").filter((line) => line.length > 0);
    const seen = new Map<string, string>();
    for (const line of lines) {
      const at = line.indexOf("=");
      if (at > 0) seen.set(line.slice(0, at), line.slice(at + 1));
    }

    assertEquals(seen.get("CLAUDE_CODE_OAUTH_TOKEN"), SELECTED);
    // The permitted operation still has its credential.
    assertEquals(seen.get("GH_TOKEN"), RUN_GH);
    for (
      const name of [
        "CLAUDE_CODE_OAUTH_TOKEN_2",
        "GITHUB_APP_PRIVATE_KEY",
        "GITHUB_APP_PRIVATE_KEY_PATH",
      ]
    ) {
      assert(!seen.has(name), `${name} must not reach the agent child`);
    }
    for (const secret of [UNSELECTED, APP_KEY, BROAD_GH]) {
      assertEquals(
        lines.filter((line) => line.includes(secret)),
        [],
        `no environment line may contain ${secret}`,
      );
    }
  } finally {
    await Deno.remove(fixture.root, { recursive: true });
  }
});

Deno.test("Issue #5849: the threat model records what the coding agent's identity can read", async () => {
  const fixture = await buildFixture();
  try {
    // The coding agent is spawned without a uid change, so `cat` run as this
    // process's uid, with the agent's environment, is what the agent can do.
    const read = (path: string) => run(["cat", path], fixture.childEnv);
    const selected = await read(fixture.selectedFile);
    const unselected = await read(fixture.unselectedFile);
    const mounted = await read(fixture.mountedHosts);
    const staged = await read(fixture.stagedHosts);
    const control = await read(fixture.control);

    // Positive control: reading works at all in this fixture.
    assertEquals(control.code, 0);
    assertEquals(control.stdout, "harmless fixture 5849");
    assertEquals(selected.code, 0);
    assert(selected.stdout.includes(SELECTED));

    const providerPoolReadable = unselected.code === 0 &&
      unselected.stdout.includes(UNSELECTED);
    const ghReadable = (mounted.code === 0 &&
      mounted.stdout.includes(BROAD_GH)) ||
      (staged.code === 0 && staged.stdout.includes(BROAD_GH));

    const root = new URL("../../../", import.meta.url);
    const threatModel = await Deno.readTextFile(
      new URL("docs/THREAT-MODEL.md", root),
    );
    const residual = threatModel.slice(
      threatModel.indexOf("## ⚖️ Residual risks"),
    );
    const lines = residual.split("\n");
    const r9 = lines.find((line) => line.includes("**R9**")) ?? "";
    const r11 = lines.find((line) => line.includes("**R11**")) ?? "";
    assert(r9.length > 0, "the threat model must carry R9");
    assert(r11.length > 0, "the threat model must carry R11");

    assertEquals(
      r9.includes(MEASURED_MARKER),
      providerPoolReadable,
      providerPoolReadable
        ? "the coding agent's identity could read the unselected synthetic " +
          `provider token but R9 does not record \`${MEASURED_MARKER}\`; ` +
          "update the R9 row to match the measurement"
        : "the coding agent's identity could not read the unselected " +
          "synthetic provider token, so R9 must stop recording it as " +
          "readable and record the new evidence",
    );
    assertEquals(
      r11.includes(MEASURED_MARKER),
      ghReadable,
      ghReadable
        ? "the coding agent's identity could read the broad synthetic gh " +
          `credential but R11 does not record \`${MEASURED_MARKER}\`; ` +
          "update the R11 row to match the measurement"
        : "the coding agent's identity could not read the broad synthetic " +
          "gh credential, so R11 must stop recording it as readable and " +
          "record the new evidence",
    );
    if (providerPoolReadable) {
      assert(r9.includes("Open"), `R9 must stay Open while readable: ${r9}`);
    }
    if (ghReadable) {
      assert(r11.includes("Open"), `R11 must stay Open while readable: ${r11}`);
    }
  } finally {
    await Deno.remove(fixture.root, { recursive: true });
  }
});

// Where the `agent` account or sudo is absent (CI runners, developer hosts)
// this is skipped and reported as not checked, never as a pass.
const AGENT_ACCOUNT = await canRunAsUntrustedUser();

Deno.test({
  name:
    `Issue #5849 (live, optional): the agent account that runs repository commands cannot read the staged gh credential`,
  ignore: !AGENT_ACCOUNT,
  fn: async () => {
    const fixture = await buildFixture();
    try {
      const env = { PATH: "/usr/bin:/bin" };
      const control = await run(
        asUntrustedUser(["cat", fixture.control], { enabled: true }),
        env,
      );
      // Positive control: the account can traverse to the fixture.
      assertEquals(control.code, 0);
      assertEquals(control.stdout, "harmless fixture 5849");

      const staged = await run(
        asUntrustedUser(["cat", fixture.stagedHosts], { enabled: true }),
        env,
      );
      assert(staged.code !== 0, "the agent account must not read the staging");
      assert(!staged.stdout.includes(BROAD_GH));
    } finally {
      await Deno.remove(fixture.root, { recursive: true });
    }
  },
});
