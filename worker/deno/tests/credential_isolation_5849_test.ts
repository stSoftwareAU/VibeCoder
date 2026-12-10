/**
 * What the coding agent's process identity can read (Issue #5849).
 *
 * Everything here uses synthetic credentials written into a temporary
 * directory the test creates. No real credential, home directory or token is
 * ever touched.
 *
 * MEASURED (each from production code, not from files this test writes)
 *   - Environment: a real `env` spawn under the Claude child environment built
 *     by `buildClaudeChildEnv`. It holds only the selected provider token and
 *     the run's `GH_TOKEN`; the unselected pool token and the GitHub App
 *     signing key are absent (enforced, control C20).
 *   - Filesystem reach: the mount set of the production launch plan
 *     (`buildContainerLaunchPlan`) decides whether the unselected provider
 *     token file is inside what the container, and so the coding agent, is
 *     given. For `gh`, the mounted hosts file is checked the same way.
 *
 * OPTIONAL LIVE TEST (not enforced in CI)
 *   - That the `agent` account, which runs untrusted repository commands,
 *     cannot read the staged `gh` credential is covered only by the optional
 *     live test. It is skipped (not checked) where sudo or the `agent`
 *     account is absent.
 *
 * NOT CLAIMED
 *   - No container is started by the deterministic tests, and no real secret
 *     is read; every credential is synthetic.
 *   - #5879's scoped-token launch and refresh path is not on main, so it is
 *     not verified here.
 *   - The GitHub App signing-key file is not checked on disk, because no
 *     fixture of its in-container location exists.
 *
 * OPTIONAL LIVE TEST: SHARED-FOLDER MOUNTS (not enforced in CI)
 *   - The credential sub-directories reach an Apple container as read-only
 *     virtiofs shares. The test writes a synthetic owner-only credential into
 *     a writable virtiofs share of the running container and checks whether
 *     the `agent` account can read it, with the same layout on the local
 *     disk as the control. It records the runtime identity in its messages.
 *     It is skipped (not checked) where no writable virtiofs share, sudo or
 *     `agent` account exists.
 *
 * The second test is a tripwire: it ties the production launch plan's mount
 * set (the provider pool for R9, the gh credential directory for R11) to the
 * THREAT-MODEL record. It does not catch every drift of what is readable.
 * When the mount set and the R9/R11 rows disagree, one of them is wrong and
 * the row must be updated.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assert, assertEquals } from "@std/assert";
import { buildContainerLaunchPlan } from "../lib/container_launch.ts";
import { launchInputs } from "./support/container_launch_fixture.ts";
import { readRepoDoc, section } from "./support/markdown_docs.ts";
import { buildClaudeChildEnv } from "../lib/claude_env.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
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
    signal: AbortSignal.timeout(30_000),
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
  };
}

Deno.test("Issue #5849: the agent child process environment holds only the selected provider token and the GH_TOKEN of the run", async () => {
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
    for (const secret of [UNSELECTED, APP_KEY]) {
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

Deno.test("Issue #5849: the threat model records what the coding agent identity can read", async () => {
  const fixture = await buildFixture();
  try {
    const credentialsDir = `${fixture.home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}`;
    const plan = buildContainerLaunchPlan(launchInputs(credentialsDir));
    const hostMounts = plan.mounts.filter((mount) => !mount.volume);
    const covers = (source: string, file: string) =>
      file === source || file.startsWith(source + "/");

    // The container runs everything, worker and coding agent, as the manifest
    // user (the agent is spawned without a uid change; only repository
    // commands use `asUntrustedUser`). Anything under a mount the plan gives
    // the container is therefore within the coding agent's reach. Mounting
    // only the selected token's file would flip this to false.
    const providerPoolReadable = hostMounts.some((mount) =>
      covers(mount.source, fixture.unselectedFile)
    );
    // The permitted operation (model calls) keeps its credential.
    assert(
      hostMounts.some((mount) => covers(mount.source, fixture.selectedFile)),
      "the launch plan must mount the selected provider token",
    );

    const ghMountedReadable = hostMounts.some((mount) =>
      covers(mount.source, fixture.mountedHosts)
    );
    // The production launch plan mounts a source covering the gh credential
    // directory. That mount is what #5879 or a broker would remove.
    const ghReadable = ghMountedReadable;

    const threatModel = await readRepoDoc("docs/THREAT-MODEL.md");
    const lines = section(threatModel, "Residual risks").split("\n");
    const r9 = lines.find((line) => line.includes("**R9**")) ?? "";
    const r11 = lines.find((line) => line.includes("**R11**")) ?? "";
    assert(r9.length > 0, "the threat model must carry R9");
    assert(r11.length > 0, "the threat model must carry R11");

    assertEquals(
      r9.includes(MEASURED_MARKER),
      providerPoolReadable,
      providerPoolReadable
        ? "the production launch plan mounts the unselected synthetic " +
          `provider token but R9 does not record \`${MEASURED_MARKER}\`; ` +
          "update the R9 row to match the measurement"
        : "the production launch plan no longer mounts the unselected " +
          "synthetic provider token, so R9 must stop recording it as " +
          "readable and record the new evidence",
    );
    assertEquals(
      r11.includes(MEASURED_MARKER),
      ghReadable,
      ghReadable
        ? "the production launch plan mounts the broad synthetic gh " +
          `credential but R11 does not record \`${MEASURED_MARKER}\`; ` +
          "update the R11 row to match the measurement"
        : "the production launch plan no longer mounts the broad synthetic " +
          "gh credential, so R11 must stop recording it as readable and " +
          "record the new evidence",
    );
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

const MODES_MARKER = "virtiofs modes not enforced (#5849)";

/** A writable virtiofs share of the running container, if there is one. */
async function writableVirtiofsShare(): Promise<string | undefined> {
  // `cat`, not `Deno.readTextFile`: Deno refuses /proc to a runner that holds
  // `--allow-read` without `--allow-all`, so a direct read would always skip.
  let mounts: string;
  try {
    const result = await run(["cat", "/proc/mounts"], {
      PATH: "/usr/bin:/bin",
    });
    if (result.code !== 0) return undefined;
    mounts = result.stdout;
  } catch {
    return undefined;
  }
  for (const line of mounts.split("\n")) {
    const [, target, type, options] = line.split(" ");
    if (type !== "virtiofs" || !target) continue;
    if (!(options ?? "").split(",").includes("rw")) continue;
    try {
      const probe = await Deno.makeTempDir({ dir: target, prefix: "p-5849-" });
      await Deno.remove(probe);
      return target;
    } catch {
      // Not writable by this account; try the next share.
    }
  }
  return undefined;
}

/** Writes `secret` owner-only inside an owner-only directory under `parent`. */
async function ownerOnlyCredential(
  parent: string,
  secret: string,
): Promise<{ dir: string; file: string }> {
  const dir = await Deno.makeTempDir({ dir: parent, prefix: "cred-5849-" });
  await Deno.chmod(dir, 0o700);
  const file = `${dir}/provider-2.env`;
  await Deno.writeTextFile(file, `CLAUDE_CODE_OAUTH_TOKEN=${secret}\n`, {
    mode: 0o600,
  });
  await Deno.chmod(file, 0o600);
  return { dir, file };
}

const VIRTIOFS_SHARE = AGENT_ACCOUNT
  ? await writableVirtiofsShare()
  : undefined;

Deno.test({
  name:
    `Issue #5849 (live, optional): the threat model records whether the agent account can read an owner-only credential on a virtiofs share`,
  ignore: !VIRTIOFS_SHARE,
  fn: async () => {
    const runtime = [
      `runtime=${Deno.env.get("VIBE_RUNTIME_KIND") ?? "unknown"}`,
      `version=${Deno.env.get("VIBE_RUNTIME_VERSION") ?? "unknown"}`,
      `build=${Deno.env.get("VIBE_BUILD_COMMIT") ?? "unknown"}`,
      `uid=${resolveOwnUid() ?? "unknown"}`,
      `share=${VIRTIOFS_SHARE}`,
    ].join(" ");
    const env = { PATH: "/usr/bin:/bin" };
    const localRoot = await Deno.makeTempDir({ prefix: "cred-5849-local-" });
    let shared: { dir: string; file: string } | undefined;
    try {
      shared = await ownerOnlyCredential(VIRTIOFS_SHARE!, UNSELECTED);
      const local = await ownerOnlyCredential(localRoot, UNSELECTED);
      // Positive control: the owner (the account the coding agent shares)
      // reads its own credential on the share.
      const owner = await run(["cat", shared.file], env);
      assertEquals(owner.code, 0, runtime);
      assert(owner.stdout.includes(UNSELECTED), runtime);

      // Control: on the local disk the owner-only modes keep `agent` out.
      const onDisk = await run(
        asUntrustedUser(["cat", local.file], { enabled: true }),
        env,
      );
      assert(onDisk.code !== 0, `local disk must deny agent (${runtime})`);
      assert(!onDisk.stdout.includes(UNSELECTED), runtime);

      const onShare = await run(
        asUntrustedUser(["cat", shared.file], { enabled: true }),
        env,
      );
      const shareReadable = onShare.code === 0 &&
        onShare.stdout.includes(UNSELECTED);

      const threatModel = await readRepoDoc("docs/THREAT-MODEL.md");
      const lines = section(threatModel, "Residual risks").split("\n");
      for (const risk of ["**R9**", "**R11**"]) {
        const row = lines.find((line) => line.includes(risk)) ?? "";
        assertEquals(
          row.includes(MODES_MARKER),
          shareReadable,
          shareReadable
            ? `the agent account read an owner-only synthetic credential on ` +
              `a virtiofs share (${runtime}) but ${risk} does not record ` +
              `\`${MODES_MARKER}\``
            : `the agent account could not read an owner-only synthetic ` +
              `credential on a virtiofs share (${runtime}), so ${risk} must ` +
              `stop recording \`${MODES_MARKER}\``,
        );
      }
    } finally {
      if (shared) await Deno.remove(shared.dir, { recursive: true });
      await Deno.remove(localRoot, { recursive: true });
    }
  },
});
