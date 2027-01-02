/**
 * Tests for the per-run gh config directory that provisionAgentGhCredential
 * hands the agent (Issue #5879).
 *
 * The worker stages the installation-wide gh credential in a `hosts.yml`
 * under the staged GH_CONFIG_DIR. The agent must not reach it through the real
 * gh binary, so provisioning points the agent's GH_CONFIG_DIR at an empty
 * per-run directory. Every credential here is synthetic: `ghs_test_*` for the
 * per-run tokens and `ghs_SYNTHETIC_BROAD_5879` for the stored broad one. No
 * GitHub is contacted; the token minting and probing are faked.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  type AgentGhCredentialOutcome,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
import { type GhGuardShim, installGhGuardShim } from "../lib/gh_guard_shim.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  APP_ID,
  exists,
  FakeClock,
  HOUR,
  INSTALLATION_ID,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
const START = Date.UTC(2026, 11, 9, 0, 0, 0);
const WRITE_TOKEN = "ghs_test_write_5879";
const READ_TOKEN = "ghs_test_read_5879";
const BROAD_TOKEN = "ghs_SYNTHETIC_BROAD_5879";
const GIT_CREDENTIAL_REQUEST = "protocol=https\nhost=github.com\n\n";

const APP = {
  appId: APP_ID,
  installationId: INSTALLATION_ID,
  privateKeyPath: "/nonexistent/app-key-5879.pem",
};

/**
 * The first real gh binary on the known paths. PATH is not searched: the
 * agent's shim may sit first on it.
 */
function firstRealGh(): string | undefined {
  for (
    const candidate of [
      "/usr/local/bin/gh",
      "/usr/bin/gh",
      "/opt/homebrew/bin/gh",
    ]
  ) {
    try {
      if (Deno.statSync(candidate).isFile) return candidate;
    } catch {
      // Absent: try the next candidate.
    }
  }
  return undefined;
}

// Computed at module load. With no real gh on this host the gh test has
// nothing to run, so it is ignored rather than failed.
const REAL_GH = firstRealGh();

/** Run `body` in a temp directory the test owns, removed afterwards. */
async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "gh-config-5879-" });
  try {
    await body(root);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => undefined);
  }
}

/** Stage the broad credential: a 0600 hosts.yml under `${root}/staged`. */
async function stageBroadCredential(root: string): Promise<string> {
  const staged = `${root}/staged`;
  await Deno.mkdir(staged, { mode: 0o700 });
  await Deno.writeTextFile(
    `${staged}/hosts.yml`,
    `github.com:\n    user: synthetic-5879-user\n    oauth_token: ${BROAD_TOKEN}\n    git_protocol: https\n`,
    { mode: 0o600 },
  );
  return staged;
}

/**
 * Fake minting, revocation and probing: no GitHub is contacted. Each mint
 * reports what GitHub would grant, inside the role ceilings, so verification
 * passes: the write token reaches exactly REPO, the read token the whole
 * installation with read permissions only.
 */
function fakeDeps(clock: FakeClock) {
  const expiresAt = new Date(START + HOUR);
  return {
    clock,
    mintWrite: () =>
      Promise.resolve({
        token: WRITE_TOKEN,
        expiresAt,
        permissions: { contents: "write", metadata: "read" },
        repositories: [REPO],
        repositoryIds: [5879],
      }),
    mintRead: () =>
      Promise.resolve({
        token: READ_TOKEN,
        expiresAt,
        permissions: { contents: "read" },
      }),
    revoke: () => Promise.resolve(),
    probe: () => Promise.resolve({ kind: "valid" as const }),
    checkDefaultBranch: () => Promise.resolve({ kind: "protected" as const }),
  };
}

/** Provision a run whose credential directory is `${root}/run-a`. */
async function provision(
  root: string,
  baseEnv: Record<string, string>,
): Promise<AgentGhCredentialOutcome> {
  const credDir = `${root}/run-a`;
  await Deno.mkdir(credDir, { mode: 0o700 });
  return await provisionAgentGhCredential({
    managed: false,
    baseEnv,
    repository: REPO,
    phase: undefined,
    appConfig: APP,
    warn: () => undefined,
    makeDir: () => Promise.resolve(credDir),
    deps: fakeDeps(new FakeClock(START)),
  });
}

/** Run gh with `args` under a cleared environment, with `stdin` when given. */
async function ghRun(
  gh: string,
  args: string[],
  env: Record<string, string>,
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = new Deno.Command(gh, {
    args,
    env,
    clearEnv: true,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30_000),
  }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin)).catch(() => {});
    await writer.close().catch(() => {});
  }
  const { code, stdout, stderr } = await child.output();
  const decoder = new TextDecoder();
  return {
    code,
    stdout: decoder.decode(stdout),
    stderr: decoder.decode(stderr),
  };
}

Deno.test("provisioning points the agent's GH_CONFIG_DIR at an empty per-run directory, never the staged hosts.yml (Issue #5879)", async () => {
  await withRoot(async (root) => {
    const staged = await stageBroadCredential(root);
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(root, {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GH_CONFIG_DIR: staged,
      });
      assertEquals(outcome.kind, "provisioned");
      assert(outcome.kind === "provisioned");

      const parent = outcome.tokenFile.slice(
        0,
        outcome.tokenFile.lastIndexOf("/"),
      );
      const perRun = `${parent}/gh-config`;
      assertNotEquals(outcome.env.GH_CONFIG_DIR, staged);
      assertEquals(outcome.env.GH_CONFIG_DIR, perRun);

      const info = await Deno.stat(perRun);
      assert(info.isDirectory);
      assertEquals(info.mode! & 0o777, 0o700);
      const names: string[] = [];
      for await (const entry of Deno.readDir(perRun)) names.push(entry.name);
      assertEquals(names, []);
      assertEquals(outcome.env.GH_TOKEN, WRITE_TOKEN);

      // Control: provisioning leaves the staged credential where it was.
      assertStringIncludes(
        await Deno.readTextFile(`${staged}/hosts.yml`),
        BROAD_TOKEN,
      );

      await outcome.stop();
      assertEquals(await exists(perRun), false);
    } finally {
      if (outcome?.kind === "provisioned") await outcome.stop();
    }
  });
});

Deno.test({
  name:
    "the real gh run with the agent's environment and GH_TOKEN unset cannot return the staged credential (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: REAL_GH === undefined,
  async fn() {
    const gh = REAL_GH;
    assert(gh !== undefined);
    await withRoot(async (root) => {
      const staged = await stageBroadCredential(root);
      const home = `${root}/home`;
      await Deno.mkdir(home, { mode: 0o700 });
      let outcome: AgentGhCredentialOutcome | undefined;
      try {
        outcome = await provision(root, {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GH_CONFIG_DIR: staged,
        });
        assertEquals(outcome.kind, "provisioned");
        assert(outcome.kind === "provisioned");

        // The agent's environment with the run's token removed, so gh has to
        // fall back on whatever GH_CONFIG_DIR holds.
        const agentEnv: Record<string, string> = {
          ...outcome.env,
          PATH: "/usr/bin:/bin",
          HOME: home,
        };
        delete agentEnv.GH_TOKEN;
        delete agentEnv.GITHUB_TOKEN;

        for (
          const result of [
            await ghRun(
              gh,
              ["auth", "git-credential", "get"],
              agentEnv,
              GIT_CREDENTIAL_REQUEST,
            ),
            await ghRun(gh, ["auth", "token"], agentEnv),
          ]
        ) {
          assert(result.code !== 0, `gh exited ${result.code}`);
          assert(!result.stdout.includes(BROAD_TOKEN));
          assert(!result.stderr.includes(BROAD_TOKEN));
        }

        // Positive control: the same commands with the staged dir do print the
        // broad token, so the fixture reaches gh's stored-credential path.
        const stagedEnv = {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GH_CONFIG_DIR: staged,
        };
        for (
          const result of [
            await ghRun(
              gh,
              ["auth", "git-credential", "get"],
              stagedEnv,
              GIT_CREDENTIAL_REQUEST,
            ),
            await ghRun(gh, ["auth", "token"], stagedEnv),
          ]
        ) {
          assertStringIncludes(result.stdout + result.stderr, BROAD_TOKEN);
        }

        // Third control: gh still authenticates from the run's own token.
        const runEnv = {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GH_CONFIG_DIR: outcome.env.GH_CONFIG_DIR!,
          GH_TOKEN: WRITE_TOKEN,
        };
        const withRunToken = await ghRun(gh, ["auth", "token"], runEnv);
        assertEquals(withRunToken.code, 0, withRunToken.stderr);
        assertEquals(withRunToken.stdout.trim(), WRITE_TOKEN);
      } finally {
        if (outcome?.kind === "provisioned") await outcome.stop();
      }
    });
  },
});

Deno.test({
  name:
    "a gh call through the shim built from the provisioned environment sees the per-run GH_CONFIG_DIR even when the caller exports the staged one (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    await withRoot(async (root) => {
      // A stub real gh that records the GH_CONFIG_DIR it was run with.
      const stub = await Deno.makeTempDir({ prefix: "gh_config_5879_stub_" });
      const seen = `${stub}/seen.log`;
      await writeExecutableScript(
        `${stub}/gh`,
        `#!/bin/bash\nprintf 'GH_CONFIG_DIR=%s\\n' "$GH_CONFIG_DIR" > "${seen}"\n`,
      );
      const staged = await stageBroadCredential(root);
      let outcome: AgentGhCredentialOutcome | undefined;
      let shim: GhGuardShim | undefined;
      try {
        outcome = await provision(root, {
          PATH: stub,
          HOME: root,
          GH_CONFIG_DIR: staged,
        });
        assertEquals(outcome.kind, "provisioned");
        assert(outcome.kind === "provisioned");
        assertNotEquals(outcome.env.GH_CONFIG_DIR, staged);
        const installed = await installGhGuardShim({
          baseEnv: outcome.env,
          active: true,
          allowedRepos: ["stSoftwareAU/VibeCoder"],
        });
        if (installed.status !== "installed") {
          throw new Error(
            `expected the shim to install, got ${installed.status}`,
          );
        }
        shim = installed.shim;

        // The caller exports the staged directory; the shim must re-assert the
        // run's own value. The shim was just written by this process, so it is
        // started through its declared interpreter: executing it directly can
        // fail with ETXTBSY under `deno test --parallel` (Issue #6298, see
        // lib/executable_script.ts).
        const result = await new Deno.Command("/bin/bash", {
          args: [shim.shimPath, "issue", "comment", "1", "--body", "hello"],
          env: { ...shim.env, GH_CONFIG_DIR: staged },
          clearEnv: true,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(
          result.code,
          0,
          new TextDecoder().decode(result.stderr),
        );
        assertEquals(
          await Deno.readTextFile(seen),
          `GH_CONFIG_DIR=${outcome.env.GH_CONFIG_DIR}\n`,
        );
      } finally {
        if (shim !== undefined) await shim.cleanup();
        if (outcome?.kind === "provisioned") await outcome.stop();
        await Deno.remove(stub, { recursive: true }).catch(() => undefined);
      }
    });
  },
});

Deno.test("a gh config directory that cannot be created fails the run with an accurate reason and revokes both minted tokens (Issue #5879)", async () => {
  // Positive control: the first test in this file provisions successfully
  // with a fresh directory, so only the blocked gh-config path differs here.
  await withRoot(async (root) => {
    const credDir = `${root}/run-blocked`;
    await Deno.mkdir(credDir, { mode: 0o700 });
    // A regular file where the gh config directory must go, so mkdir fails.
    await Deno.writeTextFile(`${credDir}/gh-config`, "in the way");
    const revoked: string[] = [];
    const deps = {
      ...fakeDeps(new FakeClock(START)),
      revoke: (token: string) => {
        revoked.push(token);
        return Promise.resolve();
      },
    };
    const warnings: string[] = [];
    const outcome = await provisionAgentGhCredential({
      managed: false,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: root },
      repository: REPO,
      phase: undefined,
      appConfig: APP,
      warn: (message) => warnings.push(message),
      makeDir: () => Promise.resolve(credDir),
      deps,
    });
    assertEquals(outcome.kind, "failed");
    assert(outcome.kind === "failed");
    assert(
      outcome.reason.startsWith("[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]"),
      outcome.reason,
    );
    assertStringIncludes(outcome.reason, "File exists");
    assertStringIncludes(outcome.reason, "gh config directory");
    assertStringIncludes(outcome.reason, REPO);
    assert(
      !outcome.reason.includes("Check that the GitHub App is installed"),
      outcome.reason,
    );
    for (const token of [WRITE_TOKEN, READ_TOKEN, BROAD_TOKEN]) {
      assert(!outcome.reason.includes(token), "reason leaked a token");
    }
    assert(revoked.includes(WRITE_TOKEN), "write token was not revoked");
    assert(revoked.includes(READ_TOKEN), "read token was not revoked");
    assertEquals(await exists(credDir), false);
  });
});
