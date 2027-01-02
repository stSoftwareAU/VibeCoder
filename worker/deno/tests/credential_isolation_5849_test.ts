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
 *   - Filesystem reach: the R9 half drives the production launch-plan
 *     command (`buildLaunchPlanForCommand`), which stages only the selected
 *     token (#5973), and checks by content whether the unselected provider
 *     token is inside what the trusted worker container is given. The
 *     independent invocation namespace is not inferred from this mount set.
 *     For `gh`, the mounted hosts file is checked from the plan builder's
 *     mount set the same way.
 *   - GitHub App signing key: a key kept under any host directory the plan
 *     mounts would reach the container (positive controls: the gh
 *     sub-directory and every other host mount source). Only the credential
 *     directory's root, and paths outside every mount source, are shown not
 *     to be given to it, and the plan passes no `GITHUB_APP_*` `--env`. R11
 *     records that. Not checked on deployed hosts.
 *   - Every runtime and provider (#5879): the launch plan is built for every
 *     registered runtime and provider. Each keeps the gh and provider
 *     credential mounts read-only, mounts no App key at the credential root
 *     and passes no `GITHUB_APP_*` `--env`. No container is started.
 *
 *   - One launched agent across two renewals (#5879): the production runner
 *     starts a stub agent in its real Linux namespace, and that one process
 *     sees each renewed token while the App key, the broad `hosts.yml` and
 *     the previous tokens stay out of reach. Skipped (not checked) where the
 *     machine has no user namespaces.
 *
 * OPTIONAL LIVE TEST (not enforced in CI)
 *   - That the `agent` account, which runs untrusted repository commands,
 *     cannot read the staged `gh` credential is covered only by the optional
 *     live test. It is skipped (not checked) where sudo or the `agent`
 *     account is absent.
 *
 * OPTIONAL LIVE TEST: MOUNTED CREDENTIAL FILE OWNERSHIP (not enforced in CI)
 *   - In a running container, lists the credential mounts (names and metadata
 *     only; no credential file is ever opened or read) and checks whether the
 *     files are owned by, and readable by, the coding agent's uid. It is
 *     skipped (not checked) where the container has no credential mounts.
 *     A mount the account is denied access to (the agent's credential mask,
 *     #5879) counts as not readable; any other failure fails the test (#6082).
 *
 * NOT CLAIMED
 *   - No container is started by the deterministic tests, and no real secret
 *     is read; every credential is synthetic.
 *   - #5879's per-run tokens are exercised through production provisioning
 *     (`provisionAgentGhCredential`) against a fake GitHub with a throwaway
 *     App key: the environment provisioning hands the agent, the mint
 *     requests and the token-file modes. That test does not remove the staged `hosts.yml` or
 *     the App key from the agent's uid (R11), and starts no container.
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

import { fakeClock } from "./support/fake_clock.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import { REPO_ROOT } from "./fixtures/launcher_harness.ts";
import {
  buildContainerLaunchPlan,
  containerTargetPaths,
} from "../lib/container_launch.ts";
import {
  descriptorFor,
  launchInputs,
  MANIFEST,
} from "./support/container_launch_fixture.ts";
import {
  CONTAINER_RUNTIMES,
  type ContainerRuntimeKind,
} from "../lib/container_runtime.ts";
import {
  agentProviderIds,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";
import { readRepoDoc, section } from "./support/markdown_docs.ts";
import { buildClaudeChildEnv } from "../lib/claude_env.ts";
import { WORKER_ONLY_SECRET_ENV_VARS } from "../lib/agent_env.ts";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import {
  mountedHostsPath,
  restageGhConfigDir,
} from "../lib/gh_credential_stage.ts";
import {
  DEFAULT_CREDENTIAL_DIR_SUFFIX,
  GH_CREDENTIAL_SUBDIR,
  GH_HOSTS_FILE,
  selectFirstProviderToken,
} from "../lib/credential_preflight.ts";
import {
  asUntrustedUser,
  canRunAsUntrustedUser,
} from "../lib/untrusted_command_env.ts";
import * as agentRunCredential from "../lib/agent_run_credential.ts";
import {
  AGENT_GH_TOKEN_FILE_ENV,
  AGENT_ISSUE_ROLE_PERMISSIONS,
  AGENT_READ_ROLE_PERMISSIONS,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
import {
  APP_ID,
  FakeClock,
  FakeGitHub,
  INSTALLATION_ID,
  keyFile,
  OWNER,
  TOKENS_URL,
  withStubbedFetch,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import {
  createClaimedIssueGuardContext,
  seedClaimedIssueGuard,
  withClaimedIssueGuardContext,
} from "../lib/claimed_issue_guard.ts";
import { userNamespacesAvailable } from "./support/user_namespaces.ts";

const SELECTED = "synthetic-5849-selected-provider-token";

Deno.test("Issue #5973: a container invocation without GitHub provisioning refuses an unverifiable provider boundary", async () => {
  await withAgentStub("printf 'harmless-agent-operation\\n'", async (stub) => {
    const home = `${stub.dir}/home`;
    const work = `${stub.dir}/work`;
    await Deno.mkdir(home);
    await Deno.mkdir(work);
    const parent = {
      HOME: home,
      WORK_DIR: work,
      PATH: "/usr/bin:/bin",
      VIBE_IMAGE_AGENT_PROVIDERS: "claude,codex",
      CLAUDE_CODE_OAUTH_TOKEN: SELECTED,
      OPENAI_API_KEY: "synthetic-other-provider",
    };
    const result = await runClaudeWithTimeout({
      clock: fakeClock(),
      prompt: "harmless credential boundary check",
      agentProvider: "claude",
      agentBinaryPath: stub.path,
      parentEnv: parent,
      env: (name) => parent[name as keyof typeof parent],
      workDir: work,
      unshareBinary: `${stub.dir}/missing-unshare`,
      timeoutSeconds: 60,
    });
    assertEquals(result.ok, false, "an unrestricted child must never run");
    if (result.ok) throw new Error("unexpected unrestricted launch");
    assertStringIncludes(
      result.error.message,
      "[PROVIDER_ISOLATION_UNAVAILABLE]",
    );
    assertEquals(result.error.message.includes(SELECTED), false);
    assertEquals(
      await Array.fromAsync(Deno.readDir(`${work}-agent-state`)),
      [],
    );
  });
});
const UNSELECTED = "synthetic-5849-unselected-provider-token";
const BROAD_GH = "synthetic-5849-broad-gh-credential";
const RUN_GH = "synthetic-5849-run-scoped-gh-token";
const APP_KEY = "synthetic-5849-app-signing-key";

/** The marker the THREAT-MODEL rows carry when the exposure is measured. */
const MEASURED_MARKER = "measured readable (#5849)";

/** The marker R9 carries once the production plan stops mounting the pool. */
const UNSELECTED_NOT_MOUNTED_MARKER =
  "unselected pool files not mounted (#5973)";

/** Text of every regular file at or under the given mount sources. */
async function readMountedFiles(sources: string[]): Promise<string[]> {
  const texts: string[] = [];
  const visit = async (path: string): Promise<void> => {
    const stat = await Deno.lstat(path).catch(() => undefined);
    if (!stat) return;
    if (stat.isFile) {
      texts.push(await Deno.readTextFile(path));
    } else if (stat.isDirectory) {
      for await (const entry of Deno.readDir(path)) {
        await visit(`${path}/${entry.name}`);
      }
    }
  };
  for (const source of sources) await visit(source);
  return texts;
}

const covers = (source: string, file: string) =>
  file === source || file.startsWith(source + "/");

const APP_KEY_MARKER = "App signing key not mounted (#5849)";
const LIVE_MOUNT_MARKER = "live mounts owned by the agent's uid (#5849)";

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
    // R9 is driven through the production entry point (Issue #5973): the
    // launch-plan command selects one token on the host and stages only that
    // file, so the plan it returns is what the container is given.
    const configFile = `${fixture.root}/config-5973.json`;
    await Deno.writeTextFile(configFile, "{}");
    const environment: Record<string, string> = {
      HOME: fixture.home,
      VIBE_CREDENTIAL_DIR: credentialsDir,
      CONFIG_PATH: configFile,
      WORK_DIR: `${fixture.root}/work`,
    };
    const launchPlan = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "vibe-5849-tripwire",
      {
        env: (name) => environment[name],
        probe: (candidate) =>
          Promise.resolve({
            available: true,
            path: `/usr/bin/${candidate.executable}`,
          }),
        selectProviderToken: selectFirstProviderToken,
      },
    );
    try {
      const hostMounts = launchPlan.mounts.filter((mount) => !mount.volume);
      const plan = buildContainerLaunchPlan(launchInputs(credentialsDir));
      const ghHostMounts = plan.mounts.filter((mount) => !mount.volume);

      // This measures the outer worker's mounts, independently of the nested
      // provider invocation namespace. The selected token remains in the
      // worker mount set and its own agent's environment (R9 stays open).
      // The worker checkout is mounted too (and holds this very file), so
      // only the credential mounts are read.
      const mountedContents = await readMountedFiles(
        hostMounts
          .filter((mount) => mount.target.includes("/.vibe-coder/credentials/"))
          .map((mount) => mount.source),
      );
      const providerPoolReadable = mountedContents.some((text) =>
        text.includes(UNSELECTED)
      );
      // The permitted operation (model calls) keeps its credential.
      assert(
        mountedContents.some((text) => text.includes(SELECTED)),
        "the launch plan must mount the selected provider token",
      );

      const ghReadable = ghHostMounts.some((mount) =>
        covers(mount.source, fixture.mountedHosts)
      );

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
        r9.includes(UNSELECTED_NOT_MOUNTED_MARKER),
        !providerPoolReadable,
        `R9 must record \`${UNSELECTED_NOT_MOUNTED_MARKER}\` exactly when ` +
          "the production launch plan does not mount the unselected token",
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
      await Deno.remove(
        `${fixture.home}/.vibe-coder/run-credentials/vibe-5849-tripwire`,
        { recursive: true },
      ).catch(() => {});
    }
  } finally {
    await Deno.remove(fixture.root, { recursive: true });
  }
});

Deno.test("Issue #5849: the threat model records whether the launch plan gives the container the GitHub App signing key", async () => {
  const fixture = await buildFixture();
  try {
    const credentialsDir = `${fixture.home}/${DEFAULT_CREDENTIAL_DIR_SUFFIX}`;
    // Scope: a key kept under any host directory the plan mounts would reach
    // the container. Only the credential directory's root (and paths outside
    // every mount source) is shown not to be given to it.
    const keyPath = `${credentialsDir}/github-app.pem`;
    await Deno.writeTextFile(keyPath, APP_KEY, { mode: 0o600 });
    const plan = buildContainerLaunchPlan(launchInputs(credentialsDir));
    const hostMounts = plan.mounts.filter((mount) => !mount.volume);

    const keyMounted = hostMounts.some((mount) =>
      covers(mount.source, keyPath)
    );
    const appEnvNames = WORKER_ONLY_SECRET_ENV_VARS.filter((name) =>
      name.startsWith("GITHUB_APP_")
    );
    // Positive control: the live source names the App key variables.
    assert(appEnvNames.length > 0, "the worker-only list must name App vars");
    const keyInArgs = plan.runArgs.some((arg) =>
      appEnvNames.some((name) => arg.startsWith(`${name}=`))
    );
    const keyReachable = keyMounted || keyInArgs;

    // Positive control: a key kept inside the mounted gh sub-directory is
    // covered by a mount.
    const insideMounted =
      `${credentialsDir}/${GH_CREDENTIAL_SUBDIR}/github-app.pem`;
    assert(
      hostMounts.some((mount) => covers(mount.source, insideMounted)),
      "a key kept inside a mounted sub-directory would reach the container, " +
        "so the mount check must cover it",
    );
    // The plan mounts other host paths (checkout, logs, config stage, custom
    // prompts). A key under any of them would reach the container, and none of
    // them covers the credential-root probe.
    const otherSources = hostMounts
      .map((mount) => mount.source)
      .filter((source) => !covers(credentialsDir, source));
    assert(otherSources.length > 0, "the plan must mount other host paths");
    for (const source of otherSources) {
      assert(
        !covers(source, keyPath),
        `mount source ${source} must not cover the credential-root key`,
      );
    }

    const threatModel = await readRepoDoc("docs/THREAT-MODEL.md");
    const lines = section(threatModel, "Residual risks").split("\n");
    const r11 = lines.find((line) => line.includes("**R11**")) ?? "";
    assert(r11.length > 0, "the threat model must carry R11");

    assertEquals(
      r11.includes(APP_KEY_MARKER),
      !keyReachable,
      keyReachable
        ? "the production launch plan gives the container the synthetic " +
          `App signing key but R11 still records \`${APP_KEY_MARKER}\`; ` +
          "remove the marker and record the new evidence"
        : "the production launch plan does not mount or pass the synthetic " +
          `App signing key but R11 does not record \`${APP_KEY_MARKER}\`; ` +
          "update the R11 row to match the measurement",
    );
  } finally {
    await Deno.remove(fixture.root, { recursive: true });
  }
});

Deno.test("Issue #5879: on every supported runtime and provider the launch plan keeps the gh and provider mounts read-only, mounts no GitHub App key at the credential root and passes no GITHUB_APP_* env", () => {
  // The plan builder reads no files, so plain paths are enough here.
  const credentialsDir = "/home/operator/.vibe-coder/credentials";
  const keyPath = `${credentialsDir}/github-app.pem`;
  const appEnvNames = WORKER_ONLY_SECRET_ENV_VARS.filter((name) =>
    name.startsWith("GITHUB_APP_")
  );
  assert(appEnvNames.length > 0, "the worker-only list must name App vars");
  const kinds = Object.keys(CONTAINER_RUNTIMES) as ContainerRuntimeKind[];
  // Positive controls: the live registries are walked, not a retyped list.
  assertEquals([...kinds].sort(), ["apple-container", "docker", "podman"]);
  const providerIds = agentProviderIds();
  assert(providerIds.length > 1, "more than one provider must be registered");

  for (const kind of kinds) {
    for (const id of providerIds) {
      const provider = resolveAgentProvider(id);
      const label = `${kind} / ${id}`;
      const plan = buildContainerLaunchPlan({
        ...launchInputs(credentialsDir),
        descriptor: descriptorFor(kind),
        agentProviders: [provider],
      });
      const hostMounts = plan.mounts.filter((mount) => !mount.volume);

      // Still functions: git and gh read the staged credential from the gh
      // sub-directory, and the provider reads its own sub-directory.
      for (
        const subdir of [GH_CREDENTIAL_SUBDIR, provider.credentials.subdir]
      ) {
        const mount = hostMounts.find((candidate) =>
          candidate.source ===
            `${credentialsDir}${
              subdir === GH_CREDENTIAL_SUBDIR ? "" : "-staged"
            }/${subdir}`
        );
        assert(mount, `${label}: ${subdir} credentials must be mounted`);
        assertEquals(mount.readOnly, true, `${label}: ${subdir} read-only`);
      }
      // A key at the credential directory's root reaches no mount.
      for (const mount of hostMounts) {
        assert(
          !covers(mount.source, keyPath),
          `${label}: mount source ${mount.source} covers the App key`,
        );
      }
      // No GitHub App variable is passed, bare or with a value.
      for (const arg of plan.runArgs) {
        assert(
          !appEnvNames.some((name) =>
            arg === name || arg.startsWith(`${name}=`)
          ),
          `${label}: run argument ${arg} passes a GitHub App variable`,
        );
      }
    }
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

/** The text of /proc/mounts, or undefined where it cannot be read. */
async function readMounts(): Promise<string | undefined> {
  // `cat`, not `Deno.readTextFile`: Deno refuses /proc to a runner that holds
  // `--allow-read` without `--allow-all`, so a direct read would always skip.
  try {
    const result = await run(["cat", "/proc/mounts"], {
      PATH: "/usr/bin:/bin",
    });
    return result.code === 0 ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

// Read once and shared by the live mount discovery below.
const MOUNTS_TEXT = await readMounts();

/** The runtime identity every live message carries. */
function runtimeIdentity(extra: string): string {
  return [
    `runtime=${Deno.env.get("VIBE_RUNTIME_KIND") ?? "unknown"}`,
    `version=${Deno.env.get("VIBE_RUNTIME_VERSION") ?? "unknown"}`,
    `build=${Deno.env.get("VIBE_BUILD_COMMIT") ?? "unknown"}`,
    `uid=${resolveOwnUid() ?? "unknown"}`,
    extra,
  ].join(" ");
}

/** A writable virtiofs share of the running container, if there is one. */
async function writableVirtiofsShare(): Promise<string | undefined> {
  if (MOUNTS_TEXT === undefined) return undefined;
  const mounts = MOUNTS_TEXT;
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
    const runtime = runtimeIdentity(`share=${VIRTIOFS_SHARE}`);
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

const CREDENTIALS_ROOT = containerTargetPaths(MANIFEST).credentials;

/** Mount targets of the running container under the credential root. */
function credentialMounts(): string[] {
  if (MOUNTS_TEXT === undefined) return [];
  const targets = MOUNTS_TEXT.split("\n")
    .map((line) => line.split(" ")[1])
    .filter((target): target is string =>
      target !== undefined && target.startsWith(`${CREDENTIALS_ROOT}/`)
    );
  return [...new Set(targets)];
}

// Empty on CI and developer hosts, where the live test is skipped (not checked).
const CREDENTIAL_MOUNTS = credentialMounts();

/** Runs `op`, giving `fallback` only when it is denied permission. */
async function deniedAs<T>(fallback: T, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) return fallback;
    throw error;
  }
}

/**
 * Names of the files in a mount that `ownUid` owns and may read, sorted. Uses
 * only `lstat` and `readDir`: no file is ever opened. A denied mount or entry
 * counts as not readable.
 */
async function ownReadableFiles(
  mount: string,
  ownUid: number,
): Promise<string[]> {
  const names: string[] = [];
  const mountStat = await deniedAs(null, () => Deno.lstat(mount));
  if (mountStat === null) return [];
  // A mount may be a single file (R9's remediation mounts only the
  // selected token's file): one entry, named by its basename.
  const entries: { name: string; path: string }[] = [];
  if (mountStat.isFile) {
    entries.push({
      name: mount.slice(mount.lastIndexOf("/") + 1),
      path: mount,
    });
  } else if (mountStat.isDirectory) {
    const listed = await deniedAs(
      [],
      () => Array.fromAsync(Deno.readDir(mount)),
    );
    for (const entry of listed) {
      if (!entry.isFile) continue;
      entries.push({ name: entry.name, path: `${mount}/${entry.name}` });
    }
  }
  for (const entry of entries) {
    const stat = entry.path === mount
      ? mountStat
      : await deniedAs(null, () => Deno.lstat(entry.path));
    if (stat?.uid === ownUid && ((stat.mode ?? 0) & 0o400) !== 0) {
      names.push(entry.name);
    }
  }
  return names.sort();
}

// Root bypasses file modes, so no denial can be staged as uid 0.
const NO_MODE_DENIAL = Deno.build.os === "windows" || resolveOwnUid() === 0;

/** A synthetic `<root>/credentials/gh/hosts.yml`, removed after `body`. */
async function withCredentialFixture(
  body: (paths: {
    credentials: string;
    gh: string;
    hosts: string;
    ownUid: number;
  }) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir();
  const credentials = `${root}/credentials`;
  const gh = `${credentials}/gh`;
  const hosts = `${gh}/hosts.yml`;
  try {
    await Deno.mkdir(gh, { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(hosts, "synthetic: true\n", { mode: 0o600 });
    const ownUid = (await Deno.lstat(hosts)).uid;
    assert(ownUid !== null, "the fixture file must have an owner");
    await body({ credentials, gh, hosts, ownUid });
  } finally {
    // Parent first, so the child can be reached again.
    for (const dir of [credentials, gh]) {
      await Deno.chmod(dir, 0o700).catch(() => {});
    }
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test({
  name:
    "Issue #6082: a credential mount the account is denied counts as not readable",
  ignore: NO_MODE_DENIAL,
  fn: () =>
    withCredentialFixture(async ({ credentials, gh, hosts, ownUid }) => {
      // Positive control: nothing is denied.
      assertEquals(await ownReadableFiles(gh, ownUid), ["hosts.yml"]);
      assertEquals(await ownReadableFiles(hosts, ownUid), ["hosts.yml"]);

      // The parent is masked: the mount itself cannot be `lstat`ed.
      await Deno.chmod(credentials, 0o000);
      await assertRejects(() => Deno.lstat(gh), Deno.errors.PermissionDenied);
      assertEquals(await ownReadableFiles(gh, ownUid), []);
      await Deno.chmod(credentials, 0o700);

      // The mount cannot be listed.
      await Deno.chmod(gh, 0o000);
      assertEquals(await ownReadableFiles(gh, ownUid), []);
      await Deno.chmod(gh, 0o700);

      // Names can be listed but the entries cannot be `lstat`ed.
      await Deno.chmod(gh, 0o400);
      assertEquals(await ownReadableFiles(gh, ownUid), []);
    }),
});

Deno.test({
  name:
    "Issue #6082: a credential mount that fails for another reason still fails the probe",
  ignore: NO_MODE_DENIAL,
  fn: () =>
    withCredentialFixture(async ({ credentials, ownUid }) => {
      await assertRejects(
        () => ownReadableFiles(`${credentials}/absent`, ownUid),
        Deno.errors.NotFound,
      );
    }),
});

Deno.test({
  name:
    `Issue #5849 (live, optional): the credential files mounted in the running container belong to the coding agent's account`,
  ignore: CREDENTIAL_MOUNTS.length === 0,
  fn: async () => {
    // Never opens or reads a credential file: only `Deno.readDir` (names) and
    // `Deno.lstat` (metadata). Messages carry names and counts, never content.
    const ownUid = resolveOwnUid();
    const runtime = runtimeIdentity(`mounts=${CREDENTIAL_MOUNTS.length}`);
    // Positive control: the account's own uid is known.
    assert(ownUid !== null, `own uid must be resolvable (${runtime})`);

    const readable = new Map<string, string[]>();
    for (const mount of CREDENTIAL_MOUNTS) {
      readable.set(mount, await ownReadableFiles(mount, ownUid));
    }

    const ghMount = `${CREDENTIALS_ROOT}/${GH_CREDENTIAL_SUBDIR}`;
    const poolFiles = [...readable]
      .filter(([mount]) => mount !== ghMount)
      .flatMap(([, names]) => names)
      .filter((name) => /^provider(-\d+)?\.env$/.test(name));
    const poolExposed = poolFiles.length > 1;
    const ghFiles = readable.get(ghMount) ?? [];
    const ghExposed = ghFiles.includes(GH_HOSTS_FILE);

    const threatModel = await readRepoDoc("docs/THREAT-MODEL.md");
    const lines = section(threatModel, "Residual risks").split("\n");
    const r9 = lines.find((line) => line.includes("**R9**")) ?? "";
    const r11 = lines.find((line) => line.includes("**R11**")) ?? "";

    // One-directional on purpose: provider pools differ between hosts, so a
    // host with a single token legitimately shows no exposure while the row
    // still records the general case. The live marker records one run's
    // observation and no test checks whether it has gone stale; the
    // deterministic tripwire guards `measured readable (#5849)` in both
    // directions.
    if (poolExposed) {
      assert(
        r9.includes(LIVE_MOUNT_MARKER),
        `${poolFiles.length} provider files readable by the agent's uid ` +
          `(${poolFiles.join(", ")}) but R9 does not record ` +
          `\`${LIVE_MOUNT_MARKER}\` (${runtime})`,
      );
    }
    if (ghExposed) {
      assert(
        r11.includes(LIVE_MOUNT_MARKER),
        `${GH_HOSTS_FILE} readable by the agent's uid in ${ghMount} ` +
          `(files: ${ghFiles.join(", ")}) but R11 does not record ` +
          `\`${LIVE_MOUNT_MARKER}\` (${runtime})`,
      );
    }
  },
});

Deno.test({
  name:
    "Issue #5879: through the containment harness, a claimed-issue agent child holds only the per-run write token for exactly its repository, its read token is read-only, and neither the broad gh credential nor the App key reaches it",
  permissions: { run: true, read: true, write: true, env: true, net: false },
  ignore: Deno.build.os === "windows",
  async fn() {
    const fixture = await buildFixture();
    try {
      const keyPath = await keyFile(fixture.root);
      const clock = new FakeClock(Date.UTC(2026, 11, 11, 0, 0, 0));
      const gh = new FakeGitHub(() => clock.now());
      // The production order: the provider builds the sanitised child
      // environment first, and provisioning overlays the run's tokens onto it.
      // The broad credential is planted as GH_TOKEN and GITHUB_TOKEN so a
      // provisioning that left either in place fails here.
      const sanitised = {
        ...buildClaudeChildEnv({
          PATH: "/usr/bin:/bin",
          HOME: fixture.home,
          GH_CONFIG_DIR: `${fixture.state}/gh-config`,
          CLAUDE_CODE_OAUTH_TOKEN: SELECTED,
          CLAUDE_CODE_OAUTH_TOKEN_2: UNSELECTED,
          GITHUB_APP_ID: APP_ID,
          GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
          GITHUB_APP_PRIVATE_KEY: APP_KEY,
          GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        }),
        GH_TOKEN: BROAD_GH,
        GITHUB_TOKEN: BROAD_GH,
      };

      await withStubbedFetch(gh.fetch, async () => {
        const outcome = await provisionAgentGhCredential({
          managed: false,
          baseEnv: sanitised,
          repository: `${OWNER}/target`,
          phase: undefined,
          makeDir: () =>
            agentRunCredential.makeAgentCredentialDir(`${fixture.root}/creds`),
          appConfig: {
            appId: APP_ID,
            installationId: INSTALLATION_ID,
            privateKeyPath: keyPath,
          },
          warn: () => {},
          deps: {
            checkDefaultBranch: () => Promise.resolve({ kind: "protected" }),
            clock,
            probe: () => Promise.resolve({ kind: "valid" }),
          },
        });
        if (outcome.kind !== "provisioned") {
          throw new Error(`expected provisioned, got ${outcome.kind}`);
        }
        try {
          assertEquals(gh.minted.length, 2);
          const [writeToken, readToken] = gh.minted as [string, string];

          // What GitHub was asked for: the write token for exactly the claimed
          // repository with no permission outside or above the issue-role
          // ceiling (the installation also holds administration: write), and
          // the read token with no repository list and only read permissions.
          const mints = gh.requests.filter((r) =>
            r.method === "POST" && r.url === TOKENS_URL
          );
          assertEquals(mints.length, 2);
          const rank = { read: 1, write: 2 } as Record<string, number>;
          const writeBody = mints[0]!.body as {
            repositories?: string[];
            permissions: Record<string, string>;
          };
          assertEquals(writeBody.repositories, ["target"]);
          assertEquals(writeBody.permissions.administration, undefined);
          assert(Object.keys(writeBody.permissions).length > 0);
          for (const [name, level] of Object.entries(writeBody.permissions)) {
            const ceiling = AGENT_ISSUE_ROLE_PERMISSIONS[name];
            assert(ceiling !== undefined, `write token asked for ${name}`);
            assert(
              rank[level]! <= rank[ceiling]!,
              `write token asked for ${name}: ${level} above ${ceiling}`,
            );
          }
          const readBody = mints[1]!.body as {
            repositories?: string[];
            permissions: Record<string, string>;
          };
          assertEquals(readBody.repositories, undefined);
          assert(Object.keys(readBody.permissions).length > 0);
          for (const [name, level] of Object.entries(readBody.permissions)) {
            assertEquals(level, "read", `read token asked for ${name}`);
            assert(
              name in AGENT_READ_ROLE_PERMISSIONS,
              `read token asked for ${name}`,
            );
          }

          // The environment provisioning hands the agent, spawned for real. The
          // runner adds only non-credential variables after this (cache dirs,
          // the spawn tag and the shim PATH). GH_CONFIG_DIR names the run's
          // empty per-run gh config dir, not the staged one (Issue #5879); the
          // staged hosts.yml stays readable by path (R11).
          const { code, stdout } = await run(["env"], outcome.env);
          assertEquals(code, 0);
          const lines = stdout.split("\n").filter((line) => line.length > 0);
          const seen = new Map<string, string>();
          for (const line of lines) {
            const at = line.indexOf("=");
            if (at > 0) seen.set(line.slice(0, at), line.slice(at + 1));
          }
          assertEquals(seen.get("GH_TOKEN"), writeToken);
          assertEquals(seen.get("GITHUB_TOKEN"), writeToken);
          assertEquals(seen.get(AGENT_GH_TOKEN_FILE_ENV), outcome.tokenFile);
          assertEquals(seen.get("CLAUDE_CODE_OAUTH_TOKEN"), SELECTED);
          // Issue #5879: the agent's GH_CONFIG_DIR is not the staged directory,
          // and holds no hosts.yml, so the broad credential is not reachable
          // through gh's own config lookup.
          const ghConfigDir = seen.get("GH_CONFIG_DIR");
          assert(
            ghConfigDir !== undefined,
            "GH_CONFIG_DIR must reach the agent",
          );
          assert(
            ghConfigDir !== `${fixture.state}/gh-config`,
            "GH_CONFIG_DIR must not name the staged gh config dir",
          );
          assertEquals(
            await Deno.stat(`${ghConfigDir}/hosts.yml`).then(
              () => true,
              () => false,
            ),
            false,
          );
          // The App ID and installation ID are public identifiers; the
          // signing key and its path are what must not reach the agent.
          for (
            const name of [
              "GITHUB_APP_PRIVATE_KEY",
              "GITHUB_APP_PRIVATE_KEY_PATH",
            ]
          ) {
            assert(!seen.has(name), `${name} must not reach the agent child`);
          }
          for (
            const secret of [BROAD_GH, APP_KEY, keyPath, UNSELECTED, readToken]
          ) {
            assertEquals(
              lines.filter((line) => line.includes(secret)),
              [],
              `no environment line may contain ${secret}`,
            );
          }

          // The files the shim reads: each holds its own token, owner-only,
          // in an owner-only directory.
          assertEquals(
            (await Deno.readTextFile(outcome.tokenFile)).trim(),
            writeToken,
          );
          assertEquals(
            (await Deno.readTextFile(outcome.readTokenFile)).trim(),
            readToken,
          );
          assertEquals(
            (await Deno.stat(outcome.tokenFile)).mode! & 0o777,
            0o600,
          );
          assertEquals(
            (await Deno.stat(outcome.readTokenFile)).mode! & 0o777,
            0o600,
          );
          const credDir = outcome.tokenFile.slice(
            0,
            outcome.tokenFile.lastIndexOf("/"),
          );
          assertEquals((await Deno.stat(credDir)).mode! & 0o777, 0o700);
        } finally {
          await outcome.stop();
        }
        // Both run tokens are revoked once the run stops.
        assertEquals([...gh.revoked].sort(), [...gh.minted].sort());
      });
    } finally {
      await Deno.remove(fixture.root, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "Issue #5849: one launched agent sees two token renewals, each for its own repository, and never the App key or the broad gh credential",
  // The mask is a Linux mount namespace; the agent stub is a bash script.
  ignore: Deno.build.os !== "linux",
  async fn() {
    if (!await userNamespacesAvailable()) return;
    await withTempDir(async (dir) => {
      const keyPath = await keyFile(dir);
      const staged = `${dir}/state/gh-config`;
      const hosts = `${staged}/hosts.yml`;
      const BROAD = "synthetic-broad-5849";
      await Deno.mkdir(staged, { recursive: true });
      await Deno.writeTextFile(hosts, `oauth_token: ${BROAD}\n`, {
        mode: 0o600,
      });
      const env = new Map([
        ["GITHUB_APP_ID", APP_ID],
        ["GITHUB_APP_INSTALLATION_ID", INSTALLATION_ID],
        ["GITHUB_APP_PRIVATE_KEY_PATH", keyPath],
        ["HOME", `${dir}/home`],
        ["GH_CONFIG_DIR", staged],
      ]);
      // GitHub's clock runs behind, so a token has 15 minutes and one second
      // left when it is minted and the worker renews it a second later.
      const lagMs = 45 * 60_000 - 1_000;
      const gh = new FakeGitHub(() => Date.now() - lagMs);
      // One process, bash builtins only, that ends when it has seen three
      // different write tokens or after about 20 seconds.
      const agent = `
log="\${0%/*}/seen.log"
last=; seen=0
for ((i = 0; i < 400 && seen < 3; i++)); do
  held=; { IFS= read -r held < "$${AGENT_GH_TOKEN_FILE_ENV}"; } 2>/dev/null
  if [ -n "$held" ] && [ "$held" != "$last" ]; then
    last=$held; seen=$((seen + 1)); broad=hidden
    for path in "${keyPath}" "${hosts}"; do
      line=; { IFS= read -r line < "$path"; } 2>/dev/null
      [ -z "$line" ] || broad=readable
    done
    echo "$$ $held $GH_TOKEN $broad" >> "$log"
  fi
  read -r -t 0.05 _ <> <(:)
done
printf '{"type":"result","result":"ok"}\\n'
exit 0`;

      const seen = await withStubbedFetch(
        gh.fetch,
        () =>
          withAgentStub(
            agent,
            (stub) =>
              withClaimedIssueGuardContext(
                createClaimedIssueGuardContext(),
                async () => {
                  seedClaimedIssueGuard(`${OWNER}/target`, 12);
                  const result = await runClaudeWithTimeout({
                    clock: fakeClock(),
                    prompt: "test",
                    timeoutSeconds: 60,
                    killAfterSeconds: 2,
                    agentBinaryPath: stub.path,
                    agentCredentialRoot: `${dir}/creds`,
                    env: (name) => env.get(name),
                  });
                  assert(result.ok, !result.ok ? String(result.error) : "");
                  return (await Deno.readTextFile(`${stub.dir}/seen.log`))
                    .trim().split("\n").map((line) => line.split(" "));
                },
              ),
          ),
      );

      // The fake numbers its tokens, and each renewal mints write then read.
      assertEquals(
        seen.map(([, held]) => held),
        ["ghs_test_1", "ghs_test_3", "ghs_test_5"],
      );
      assertEquals(new Set(seen.map(([pid]) => pid)).size, 1, "one process");
      for (const [, , inherited, broad] of seen) {
        assertEquals(inherited, "ghs_test_1", "its environment is not renewed");
        assertEquals(broad, "hidden");
      }
      // Positive control: the worker can read both, so "hidden" is the mask.
      assert((await Deno.readTextFile(keyPath)).length > 0);
      assertStringIncludes(await Deno.readTextFile(hosts), "synthetic-broad");

      const mints = gh.requests.filter((r) =>
        r.method === "POST" && r.url === TOKENS_URL
      );
      const [write, read] = mints;
      assertEquals(
        (write!.body as { repositories: string[] }).repositories,
        ["target"],
      );
      assertEquals(
        (read!.body as { permissions: unknown }).permissions,
        AGENT_READ_ROLE_PERMISSIONS,
      );
      assert(!("repositories" in (read!.body as object)));
      for (const [i, mint] of mints.entries()) {
        assertEquals(
          mint.body,
          mints[i % 2]!.body,
          "a renewal asks for no more than the first pair",
        );
      }
      assertEquals([...gh.revoked].sort(), [...gh.minted].sort());
    }, "credential-isolation-5849-");
  },
});
