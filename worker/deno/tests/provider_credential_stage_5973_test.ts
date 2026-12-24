/**
 * Unselected provider pool credentials stay on the host (Issue #5973).
 *
 * Synthetic tokens only, in per-test temporary directories.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import { buildContainerLaunchPlan } from "../lib/container_launch.ts";
import { CONTAINER_RUNTIMES } from "../lib/container_runtime.ts";
import type { ContainerRuntimeKind } from "../lib/container_runtime.ts";
import {
  CLAUDE_PROVIDER_ID,
  resolveAgentProvider,
} from "../lib/agent_provider.ts";
import {
  discoverProviderTokenFiles,
  type ProviderTokenSelector,
} from "../lib/credential_preflight.ts";
import {
  MAX_CREDENTIAL_INPUT_BYTES,
  providerCredentialStageDir,
  providerCredentialStageRoot,
  recordHostSpentCredential,
  removeStagedProviderCredentials,
  stageSelectedProviderCredentials,
} from "../lib/provider_credential_stage.ts";
import {
  descriptorFor,
  launchInputs,
} from "./support/container_launch_fixture.ts";
import { CLAUDE_BUDGET_PROBE_URL } from "../lib/claude_token_budget.ts";
import { REPO_ROOT } from "./fixtures/launcher_harness.ts";
import {
  initialiseCodexHome,
  resolveCodexAuthMode,
} from "../lib/codex_auth_mode.ts";
import { readGeminiOAuthLogin } from "../lib/gemini_auth.ts";
import { readClaudePoolState } from "../lib/claude_pool_state.ts";

const TOKEN_A = "synthetic-5973-a";
const TOKEN_B = "synthetic-5973-b";
const claude = resolveAgentProvider(CLAUDE_PROVIDER_ID);

const pick = (label: string): ProviderTokenSelector => (tokens, _provider) =>
  tokens.find((token) => token.label === label) ?? null;

async function makeHome(): Promise<{ home: string; credentialDir: string }> {
  const home = await Deno.makeTempDir({ prefix: "vibe-5973-" });
  const credentialDir = `${home}/credentials`;
  for (const sub of ["gh", "claude", "codex", "deepseek"]) {
    await Deno.mkdir(`${credentialDir}/${sub}`, { recursive: true });
  }
  await Deno.writeTextFile(
    `${credentialDir}/claude/provider.env`,
    `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`,
  );
  await Deno.writeTextFile(
    `${credentialDir}/claude/provider-2.env`,
    `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`,
  );
  // Owner-only, as ./setup.sh writes them: the host check refuses anything
  // wider (Issue #5973).
  await Deno.chmod(`${credentialDir}/claude/provider.env`, 0o600);
  await Deno.chmod(`${credentialDir}/claude/provider-2.env`, 0o600);
  return { home, credentialDir };
}

async function readAll(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  try {
    await Deno.stat(dir);
  } catch {
    return found; // a mount source the plan creates later (e.g. logs)
  }
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) {
      for (const [k, v] of await readAll(path)) found.set(k, v);
    } else if (entry.isFile) {
      found.set(path, await Deno.readTextFile(path));
    }
  }
  return found;
}

async function names(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) out.push(entry.name);
  return out.sort();
}

function launchEnv(home: string, credentialDir: string) {
  const configFile = `${home}/config.json`;
  Deno.writeTextFileSync(configFile, "{}");
  const environment: Record<string, string> = {
    HOME: home,
    VIBE_CREDENTIAL_DIR: credentialDir,
    CONFIG_PATH: configFile,
    WORK_DIR: `${home}/work`,
  };
  return {
    env: (name: string) => environment[name],
    probe: (candidate: { executable: string }) =>
      Promise.resolve({
        available: true,
        path: `/usr/bin/${candidate.executable}`,
      }),
  };
}

Deno.test("Issue #5973: the launch-plan command mounts only the selected provider token and leaves the unselected pool file on the host", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-test-5973", {
      ...launchEnv(home, credentialDir),
      selectProviderToken: pick("provider-2"),
    });
    const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
    assert(mount.source !== `${credentialDir}/claude`);
    assert(!mount.source.startsWith(`${credentialDir}/claude/`));
    assertEquals(
      mount.source.startsWith(
        `${home}/.vibe-coder/run-credentials/vibe-test-5973`,
      ),
      true,
    );

    const contents = new Map<string, string>();
    for (const m of plan.mounts) {
      // The checkout mount is this repository, whose test source names the
      // synthetic literals; it is not a credential directory.
      if (m.volume || m.source === REPO_ROOT) continue;
      for (const [k, v] of await readAll(m.source)) contents.set(k, v);
    }
    const withB = [...contents].filter(([, v]) => v.includes(TOKEN_B));
    assertEquals(withB.length, 1);
    assert(withB[0]![0].endsWith("/claude/provider-2.env"));
    assert(![...contents.values()].some((v) => v.includes(TOKEN_A)));
    // The originals are untouched on the host.
    assert(
      (await Deno.readTextFile(`${credentialDir}/claude/provider.env`))
        .includes(TOKEN_A),
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: every runtime mounts the staged claude directory read-only without the unselected file", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const stageRoot = `${home}/stage`;
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot,
      containerName: "vibe-coder-920",
      providers: [claude],
      selectToken: pick("provider-2"),
    });
    for (const kind of Object.keys(CONTAINER_RUNTIMES)) {
      const inputs = launchInputs(credentialDir);
      const plan = buildContainerLaunchPlan({
        ...inputs,
        descriptor: descriptorFor(kind as ContainerRuntimeKind),
        agentProviders: [claude],
        providerCredentialSources: staged,
      });
      const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
      assertEquals(mount.readOnly, true, kind);
      for (const m of plan.mounts) {
        assert(
          !`${credentialDir}/claude/provider.env`.startsWith(m.source + "/") &&
            m.source !== `${credentialDir}/claude/provider.env`,
          `${kind}: ${m.source} covers the unselected file`,
        );
        assert(m.source !== `${credentialDir}/claude`, kind);
      }
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: concurrent stagings are independent and restaging replaces", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const stageRoot = `${home}/stage`;
    const stage = (containerName: string, label: string) =>
      stageSelectedProviderCredentials({
        credentialDir,
        stageRoot,
        containerName,
        providers: [claude],
        selectToken: pick(label),
      });
    const [one, two] = await Promise.all([
      stage("vibe-one", "provider"),
      stage("vibe-two", "provider-2"),
    ]);
    assertEquals(await names(one.claude!), ["provider.env"]);
    assertEquals(await names(two.claude!), ["provider-2.env"]);

    await removeStagedProviderCredentials(stageRoot, "vibe-one");
    await removeStagedProviderCredentials(stageRoot, "vibe-one");
    assertEquals(await names(two.claude!), ["provider-2.env"]);
    await assertRejects(() => Deno.stat(one.claude!), Deno.errors.NotFound);

    const again = await stage("vibe-two", "provider");
    assertEquals(await names(again.claude!), ["provider.env"]);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: a selector that picks nothing fails closed and leaves no staged directory", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const stageRoot = `${home}/stage`;
    const error = await assertRejects(() =>
      stageSelectedProviderCredentials({
        credentialDir,
        stageRoot,
        containerName: "vibe-none",
        providers: [claude],
        selectToken: () => null,
      })
    );
    const message = (error as Error).message;
    assert(message.includes("Issue #5973"));
    assert(message.includes("provider-2"));
    assert(!message.includes(TOKEN_A) && !message.includes(TOKEN_B));
    await assertRejects(
      () => Deno.stat(`${stageRoot}/vibe-none`),
      Deno.errors.NotFound,
    );

    // Positive control: the same fixture with a selector that returns a token
    // builds a plan and creates its staged directory.
    await buildLaunchPlanForCommand(REPO_ROOT, "vibe-allowed", {
      ...launchEnv(home, credentialDir),
      selectProviderToken: pick("provider"),
    });
    assertEquals(
      (await Deno.stat(`${home}/.vibe-coder/run-credentials/vibe-allowed`))
        .isDirectory,
      true,
    );

    const refusal = await assertRejects(
      () =>
        buildLaunchPlanForCommand(REPO_ROOT, "vibe-none", {
          ...launchEnv(home, credentialDir),
          selectProviderToken: () => null,
        }),
      Error,
      "Refusing to launch",
    );
    const refusalMessage = refusal.message;
    assert(refusalMessage.includes("Issue #5973"));
    assert(refusalMessage.includes("provider"));
    assert(refusalMessage.includes("provider-2"));
    assert(!refusalMessage.includes(TOKEN_A));
    assert(!refusalMessage.includes(TOKEN_B));
    await assertRejects(
      () => Deno.stat(`${home}/.vibe-coder/run-credentials/vibe-none`),
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the container name must be a safe path segment", () => {
  for (const bad of ["..", ".", "a/b", "", "-x", "/abs"]) {
    assertThrows(
      () => providerCredentialStageDir("/stage", bad),
      Error,
      "not a safe path segment",
    );
  }
  assertEquals(
    providerCredentialStageDir("/stage", "vibe-coder-123"),
    "/stage/vibe-coder-123",
  );
});

Deno.test("Issue #5973: unrelated regular files and directories remain on the host", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    await Deno.writeTextFile(`${credentialDir}/claude/notes.txt`, "hello");
    await Deno.mkdir(`${credentialDir}/claude/nested`);
    await Deno.writeTextFile(`${credentialDir}/claude/nested/x.txt`, "no");
    const logged: string[] = [];
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "vibe-notes",
      providers: [claude],
      selectToken: pick("provider"),
      log: (m) => logged.push(m),
    });
    assertEquals(await names(staged.claude!), ["provider.env"]);
    assert(logged.some((line) => line.includes("nested")));
    assertEquals(
      await Deno.readTextFile(`${credentialDir}/claude/notes.txt`),
      "hello",
    );
    assert(
      (await discoverProviderTokenFiles(credentialDir, claude)).length === 2,
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: without an injected selector the launch-plan command stages the pool token the budget probe ranks first", async () => {
  const { home, credentialDir } = await makeHome();
  const realFetch = globalThis.fetch;
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  // Utilisation per token: provider is spent, provider-2 is healthy.
  const utilisation: Record<string, string> = {
    [TOKEN_A]: "1.0",
    [TOKEN_B]: "0.1",
  };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const util = utilisation[auth.replace("Bearer ", "")];
    if (util === undefined) {
      return Promise.resolve(new Response("nope", { status: 401 }));
    }
    return Promise.resolve(
      new Response("{}", {
        status: 200,
        headers: {
          "anthropic-ratelimit-unified-5h-utilization": util,
          "anthropic-ratelimit-unified-5h-reset": reset,
          "anthropic-ratelimit-unified-7d-utilization": "0.1",
          "anthropic-ratelimit-unified-7d-reset": reset,
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
        },
      }),
    );
  }) as typeof fetch;
  try {
    const plan = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "vibe-test-5973-ranked",
      launchEnv(home, credentialDir),
    );
    const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
    assertEquals(await names(mount.source), [
      "pool-state.json",
      "provider-2.env",
    ]);
    assertEquals(
      await Deno.readTextFile(`${mount.source}/provider-2.env`),
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`,
    );
    // The container is told the rest of the pool by label and budget only,
    // with the figures the selection measured (Issue #5973).
    const state = await readClaudePoolState(mount.source);
    assert(state !== null);
    assertEquals(state.held, "provider-2");
    assertEquals(state.tokens.map((token) => token.label).sort(), [
      "provider",
      "provider-2",
    ]);
    const spent = state.tokens.find((token) => token.label === "provider")!;
    assert(spent.budget?.known === true);
    assertEquals(spent.budget.remainingFraction, 0);
    if (Deno.build.os !== "windows") {
      assertEquals(
        (await Deno.stat(`${mount.source}/pool-state.json`)).mode! & 0o777,
        0o600,
      );
    }
    for (const m of plan.mounts) {
      if (m.volume || m.source === REPO_ROOT) continue;
      for (const [path, text] of await readAll(m.source)) {
        assert(!text.includes(TOKEN_A), `${path} holds the spent token`);
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the launch-plan command leaves out the label the last run found spent when every budget probe fails", async () => {
  // The last run's usage-limit signal lives in the work volume, which the
  // host cannot read; the restart-backoff keeps the spent label on the host
  // and the next plan must not select it again on a failed probe.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    return Promise.resolve(new Response("down", { status: 503 }));
  }) as typeof fetch;
  const stagedToken = async (home: string, credentialDir: string) => {
    const plan = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "vibe-test-5973-primed",
      launchEnv(home, credentialDir),
    );
    const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
    return (await names(mount.source)).filter((name) => name.endsWith(".env"));
  };
  const control = await makeHome();
  const primed = await makeHome();
  try {
    // Control: with no record, an unmeasured pool stages the first label.
    assertEquals(
      await stagedToken(control.home, control.credentialDir),
      ["provider.env"],
    );
    await recordHostSpentCredential(
      providerCredentialStageRoot(primed.home),
      { label: "provider", resetEpochMs: Date.now() + 3_600_000 },
    );
    assertEquals(
      await stagedToken(primed.home, primed.credentialDir),
      ["provider-2.env"],
    );
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(control.home, { recursive: true });
    await Deno.remove(primed.home, { recursive: true });
  }
});

Deno.test({
  name:
    "Issue #5973: the launch-plan command refuses a pool token file that is not owner-only, naming credential-permissions-too-open",
  // Widens a file with Deno.chmod(0o644); Windows has no POSIX mode bits.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    // The worker's preflight inside the container sees only the staged copy,
    // forced to 0600, so the host must catch a wide pool file before staging.
    const { home, credentialDir } = await makeHome();
    try {
      // Control: owner-only files launch.
      const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-ok-5973", {
        ...launchEnv(home, credentialDir),
        selectProviderToken: pick("provider"),
      });
      assert(plan.mounts.some((m) => m.target.endsWith("/claude")));

      // The UNSELECTED file is the wide one: it never reaches the container,
      // yet the fault must still be reported.
      await Deno.chmod(`${credentialDir}/claude/provider-2.env`, 0o644);
      const error = await assertRejects(
        () =>
          buildLaunchPlanForCommand(REPO_ROOT, "vibe-wide-5973", {
            ...launchEnv(home, credentialDir),
            selectProviderToken: pick("provider"),
          }),
        Error,
      );
      assert(error.message.includes("Refusing to launch"));
      assert(error.message.includes("[credential-permissions-too-open]"));
      assert(error.message.includes(`${credentialDir}/claude/provider-2.env`));
      assert(!error.message.includes(TOKEN_A));
      assert(!error.message.includes(TOKEN_B));
      await assertRejects(() =>
        Deno.stat(`${home}/.vibe-coder/run-credentials/vibe-wide-5973`)
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
});

Deno.test("Issue #5973: the launch-plan command refuses a pool file with an unrecognised variable, naming provider-token-file-unrecognised", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const typo = `${credentialDir}/claude/provider-3.env`;
    await Deno.writeTextFile(typo, `CLAUDE_OAUTH_TOKN=${TOKEN_B}\n`);
    await Deno.chmod(typo, 0o600);
    const error = await assertRejects(
      () =>
        buildLaunchPlanForCommand(REPO_ROOT, "vibe-typo-5973", {
          ...launchEnv(home, credentialDir),
          selectProviderToken: pick("provider"),
        }),
      Error,
    );
    assert(error.message.includes("Refusing to launch"));
    assert(error.message.includes("[provider-token-file-unrecognised]"));
    assert(error.message.includes(typo));
    assert(!error.message.includes(TOKEN_B));
    await assertRejects(() =>
      Deno.stat(`${home}/.vibe-coder/run-credentials/vibe-typo-5973`)
    );

    // Control: with the typo fixed the same pool launches.
    await Deno.writeTextFile(typo, `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-typo-5973", {
      ...launchEnv(home, credentialDir),
      selectProviderToken: pick("provider"),
    });
    assert(plan.mounts.some((m) => m.target.endsWith("/claude")));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent record does not send a refused pool file to the budget probe", async () => {
  const realFetch = globalThis.fetch;
  let probes = 0;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    probes++;
    return Promise.resolve(new Response("down", { status: 503 }));
  }) as typeof fetch;
  const { home, credentialDir } = await makeHome();
  try {
    await recordHostSpentCredential(
      providerCredentialStageRoot(home),
      { label: "provider", resetEpochMs: Date.now() + 3_600_000 },
    );
    const typo = `${credentialDir}/claude/provider-3.env`;
    await Deno.writeTextFile(typo, `CLAUDE_OAUTH_TOKN=${TOKEN_B}\n`);
    await Deno.chmod(typo, 0o600);
    const error = await assertRejects(
      () =>
        buildLaunchPlanForCommand(
          REPO_ROOT,
          "vibe-refused-probe-5973",
          launchEnv(home, credentialDir),
        ),
      Error,
    );
    assert(error.message.includes("[provider-token-file-unrecognised]"));
    assertEquals(probes, 0);

    // Control: with the bad variable fixed the same home launches and probes.
    await Deno.writeTextFile(typo, `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`);
    const plan = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "vibe-refused-probe-5973",
      launchEnv(home, credentialDir),
    );
    assert(plan.mounts.some((m) => m.target.endsWith("/claude")));
    assert(probes > 0);
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: a credential kept under a non-token name is not staged, judged by content", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    // A renamed backup of the unselected token, and a file quoting its value.
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider.env.bak`,
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`,
    );
    await Deno.writeTextFile(
      `${credentialDir}/claude/old-notes.txt`,
      `kept ${TOKEN_B} here\n`,
    );
    await Deno.writeTextFile(`${credentialDir}/claude/notes.txt`, "hello");
    const logged: string[] = [];
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "vibe-backup",
      providers: [claude],
      selectToken: pick("provider"),
      log: (m) => logged.push(m),
    });
    // The harmless non-token file is still staged (control).
    assertEquals(await names(staged.claude!), ["provider.env"]);
    for (const [path, text] of await readAll(staged.claude!)) {
      assert(!text.includes(TOKEN_B), `${path} holds the unselected token`);
    }
    assert(logged.some((line) => line.includes("provider.env.bak")));
    assert(!logged.some((line) => line.includes(TOKEN_B)));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the launch-plan command stages only the selected token on every host platform's runtime and when the enabled providers change", async () => {
  // Synthetic single credentials for the other providers, so enabling them
  // has something to mount.
  // Each platform with each runtime it supports, the probe finding only that
  // one, so the production command resolves every supported runtime.
  for (
    const [platform, runtime] of [
      ["linux", "docker"],
      ["linux", "podman"],
      ["darwin", "container"],
      ["windows", "docker"],
      ["windows", "podman"],
    ]
  ) {
    for (
      const providers of [["claude"], ["claude", "codex"]]
    ) {
      const { home, credentialDir } = await makeHome();
      try {
        const launch = launchEnv(home, credentialDir);
        Deno.writeTextFileSync(
          `${home}/config.json`,
          JSON.stringify({ agent_providers: providers }),
        );
        await Deno.writeTextFile(
          `${credentialDir}/codex/provider.env`,
          "CODEX_API_KEY=synthetic-5973-codex\n",
        );
        await Deno.chmod(`${credentialDir}/codex/provider.env`, 0o600);
        const name = `vibe-${platform}-${runtime}-${providers.length}`;
        const plan = await buildLaunchPlanForCommand(REPO_ROOT, name, {
          ...launch,
          probe: (candidate: { executable: string }) =>
            Promise.resolve(
              candidate.executable === runtime
                ? { available: true, path: `/usr/bin/${runtime}` }
                : { available: false },
            ),
          platform,
          // Claude's pool picks provider-2; codex has its one token.
          selectProviderToken: (tokens, provider) =>
            provider.id === CLAUDE_PROVIDER_ID
              ? pick("provider-2")(tokens, provider)
              : (tokens[0] ?? null),
        });
        const where = `${platform} ${runtime} ${providers.join(",")}`;
        assertEquals(plan.runtime, `/usr/bin/${runtime}`, where);
        const claudeMount = plan.mounts.find((m) =>
          m.target.endsWith("/claude")
        )!;
        assert(claudeMount.readOnly, where);
        assert(
          claudeMount.source.includes(`/run-credentials/${name}/`),
          where,
        );
        const contents: string[] = [];
        for (const m of plan.mounts) {
          if (m.volume || m.source === REPO_ROOT) continue;
          contents.push(...(await readAll(m.source)).values());
        }
        assert(contents.some((v) => v.includes(TOKEN_B)), where);
        assert(!contents.some((v) => v.includes(TOKEN_A)), where);
        // A provider change mounts the newly enabled provider, and only then.
        assertEquals(
          plan.mounts.some((m) => m.target.endsWith("/codex")),
          providers.includes("codex"),
          where,
        );
      } finally {
        await Deno.remove(home, { recursive: true });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Review-round relaunch across a three-subscription pool (Issue #5973)
// ---------------------------------------------------------------------------

const TOKEN_C = "synthetic-5973-c";

/** Every token reports the same healthy budget, before and after a cap. */
function unchangedBudgetFetch(): typeof fetch {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  return ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    return Promise.resolve(
      new Response("{}", {
        status: 200,
        headers: {
          "anthropic-ratelimit-unified-5h-utilization": "0.4",
          "anthropic-ratelimit-unified-5h-reset": reset,
          "anthropic-ratelimit-unified-7d-utilization": "0.4",
          "anthropic-ratelimit-unified-7d-reset": reset,
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
        },
      }),
    );
  }) as typeof fetch;
}

Deno.test("Issue #5973: with budgets unchanged after a model cap, the production plan stages each untried subscription of a three-subscription pool in turn", async () => {
  const { home, credentialDir } = await makeHome();
  await Deno.writeTextFile(
    `${credentialDir}/claude/provider-3.env`,
    `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_C}\n`,
  );
  await Deno.chmod(`${credentialDir}/claude/provider-3.env`, 0o600);
  const realFetch = globalThis.fetch;
  globalThis.fetch = unchangedBudgetFetch();
  // One launch per relaunch, as the review runner re-plans: the staged token
  // file's contents are the credential the round would complete with.
  const launch = async (avoid: string[]) => {
    let label = "";
    const plan = await buildLaunchPlanForCommand(
      REPO_ROOT,
      `vibe-relaunch-${avoid.length}`,
      {
        ...launchEnv(home, credentialDir),
        avoidClaudeLabels: avoid,
        onStagedClaudeLabel: (staged) => {
          label = staged;
        },
      },
    );
    const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
    const tokens = (await names(mount.source)).filter((n) =>
      n.endsWith(".env")
    );
    assertEquals(tokens.length, 1, `one token staged: ${tokens}`);
    const text = await Deno.readTextFile(`${mount.source}/${tokens[0]}`);
    // The pool state still names the whole pool, tried labels included.
    const state = await readClaudePoolState(mount.source);
    assertEquals(state?.tokens.map((t) => t.label).sort(), [
      "provider",
      "provider-2",
      "provider-3",
    ]);
    return { label, text };
  };
  try {
    // Control: with nothing excluded, ranking alone picks the same winner
    // every time, which is why a relaunch needs the exclusion.
    const first = await launch([]);
    assertEquals(first, await launch([]));
    const second = await launch([first.label]);
    const third = await launch([first.label, second.label]);
    const staged = [first, second, third];
    assertEquals(
      new Set(staged.map((s) => s.label)).size,
      3,
      `each relaunch stages an untried subscription: ${
        staged.map((s) => s.label)
      }`,
    );
    assertEquals(
      new Set(staged.map((s) => s.text)),
      new Set(
        [TOKEN_A, TOKEN_B, TOKEN_C].map((t) =>
          `CLAUDE_CODE_OAUTH_TOKEN=${t}\n`
        ),
      ),
    );
    // Every subscription tried: the plan still stages one, so the round's
    // fallback chain can run.
    const exhausted = await launch(["provider", "provider-2", "provider-3"]);
    assert(exhausted.label !== "");
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(home, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Bounded credential inputs (Issue #5973)
// ---------------------------------------------------------------------------

Deno.test("Issue #5973: the plan leaves both oversized and allowed-size unrelated files on the host", async () => {
  const { home, credentialDir } = await makeHome();
  const logged: string[] = [];
  try {
    await Deno.writeTextFile(
      `${credentialDir}/claude/notes.txt`,
      "n".repeat(MAX_CREDENTIAL_INPUT_BYTES),
    );
    await Deno.writeTextFile(
      `${credentialDir}/claude/backup.tar`,
      "b".repeat(MAX_CREDENTIAL_INPUT_BYTES + 1),
    );
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: providerCredentialStageRoot(home),
      containerName: "vibe-bounded",
      providers: [claude],
      selectToken: pick("provider"),
      log: (message) => logged.push(message),
    });
    assertEquals(await names(staged["claude"]!), ["provider.env"]);
    assert(
      logged.some((line) =>
        line.includes("backup.tar") &&
        line.includes("not a provisioned launch input")
      ),
      logged.join("\n"),
    );
    // The log names the path, whose random directory may itself hold "bbbb".
    assert(
      !logged.join("\n").replaceAll(home, "").includes("bbbb"),
      "no file contents logged",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: an oversized token file refuses the launch without its contents and removes this launch's staged material", async () => {
  const { home, credentialDir } = await makeHome();
  const stageRoot = providerCredentialStageRoot(home);
  try {
    // Control: within the cap the launch stages.
    await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot,
      containerName: "vibe-token-cap",
      providers: [claude],
      selectToken: pick("provider"),
    });
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider-2.env`,
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n` +
        "#".repeat(MAX_CREDENTIAL_INPUT_BYTES),
    );
    const error = await assertRejects(() =>
      stageSelectedProviderCredentials({
        credentialDir,
        stageRoot,
        containerName: "vibe-token-cap",
        providers: [claude],
        selectToken: pick("provider"),
      })
    );
    const message = (error as Error).message;
    assert(message.includes("provider-2.env"), message);
    assert(message.includes(`${MAX_CREDENTIAL_INPUT_BYTES}-byte cap`));
    assert(!message.includes(TOKEN_B), "the refusal is redacted");
    await assertRejects(() =>
      Deno.stat(providerCredentialStageDir(stageRoot, "vibe-token-cap"))
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the production plan refuses an oversized token file, keeps a concurrent launch's staged copy, and launches at the cap", async () => {
  const { home, credentialDir } = await makeHome();
  const staged = (name: string) =>
    `${home}/.vibe-coder/run-credentials/${name}`;
  try {
    const concurrent = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "vibe-concurrent-cap",
      {
        ...launchEnv(home, credentialDir),
        selectProviderToken: pick("provider"),
      },
    );
    const concurrentMount = concurrent.mounts.find((m) =>
      m.target.endsWith("/claude")
    )!;

    const body = `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`;
    const bigPath = `${credentialDir}/claude/provider-2.env`;
    await Deno.writeTextFile(
      bigPath,
      body + "#".repeat(MAX_CREDENTIAL_INPUT_BYTES - body.length + 1),
    );
    await Deno.chmod(bigPath, 0o600);
    const error = await assertRejects(
      () =>
        buildLaunchPlanForCommand(REPO_ROOT, "vibe-over-cap", {
          ...launchEnv(home, credentialDir),
          selectProviderToken: pick("provider"),
        }),
      Error,
      "Refusing to launch",
    );
    assert(error.message.includes(bigPath), error.message);
    assert(error.message.includes(`${MAX_CREDENTIAL_INPUT_BYTES}-byte cap`));
    assert(
      !error.message.includes(TOKEN_A) && !error.message.includes(TOKEN_B),
    );
    await assertRejects(() => Deno.stat(staged("vibe-over-cap")));
    // Only this launch's material is removed: the concurrent copy survives.
    assertEquals(await names(concurrentMount.source), ["provider.env"]);

    // Control: the same file at exactly the cap launches and stages.
    await Deno.writeTextFile(
      bigPath,
      body + "#".repeat(MAX_CREDENTIAL_INPUT_BYTES - body.length),
    );
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-at-cap", {
      ...launchEnv(home, credentialDir),
      selectProviderToken: pick("provider-2"),
    });
    const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
    assertEquals(await names(mount.source), ["provider-2.env"]);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test({
  name:
    "Issue #5973: the production plan refuses a token-named symlink to a file outside the provider root and never stages its contents",
  // Creating a symlink needs privileges Windows hosts do not always grant.
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const { home, credentialDir } = await makeHome();
    const OUTSIDE = "synthetic-5973-outside-root";
    const staged = (name: string) =>
      `${home}/.vibe-coder/run-credentials/${name}`;
    try {
      const concurrent = await buildLaunchPlanForCommand(
        REPO_ROOT,
        "vibe-concurrent-link",
        {
          ...launchEnv(home, credentialDir),
          selectProviderToken: pick("provider"),
        },
      );
      const concurrentMount = concurrent.mounts.find((m) =>
        m.target.endsWith("/claude")
      )!;

      // An owner-only credential outside the configured provider root, and
      // the primary and a pool file both linked to it.
      const outside = `${home}/outside-root.env`;
      await Deno.writeTextFile(
        outside,
        `CLAUDE_CODE_OAUTH_TOKEN=${OUTSIDE}\n`,
      );
      await Deno.chmod(outside, 0o600);
      const primary = `${credentialDir}/claude/provider.env`;
      const pooled = `${credentialDir}/claude/provider-2.env`;
      for (const link of [primary, pooled]) {
        const original = await Deno.readTextFile(link);
        await Deno.remove(link);
        await Deno.symlink(outside, link);
        const error = await assertRejects(
          () =>
            buildLaunchPlanForCommand(REPO_ROOT, "vibe-linked", {
              ...launchEnv(home, credentialDir),
              selectProviderToken: pick("provider"),
            }),
          Error,
          "Refusing to launch",
        );
        assert(error.message.includes(link), error.message);
        assert(error.message.includes("symlink"), error.message);
        assert(!error.message.includes(OUTSIDE), "the refusal is redacted");
        await assertRejects(() => Deno.stat(staged("vibe-linked")));
        // Only this launch's material is removed: the concurrent copy stays.
        assertEquals(await names(concurrentMount.source), ["provider.env"]);
        for (const [, text] of await readAll(concurrentMount.source)) {
          assert(!text.includes(OUTSIDE));
        }
        // Control: the same file as a regular in-root file launches.
        await Deno.remove(link);
        await Deno.writeTextFile(link, original);
        await Deno.chmod(link, 0o600);
        const plan = await buildLaunchPlanForCommand(REPO_ROOT, "vibe-linked", {
          ...launchEnv(home, credentialDir),
          selectProviderToken: pick("provider"),
        });
        const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
        assertEquals(await names(mount.source), ["provider.env"]);
        for (const [, text] of await readAll(mount.source)) {
          assert(!text.includes(OUTSIDE));
        }
        await removeStagedProviderCredentials(
          providerCredentialStageRoot(home),
          "vibe-linked",
        );
      }
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  },
});

Deno.test("Issue #5973: a pool state over the read cap is judged as absent, and one within it is read", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-5973-state-cap-" });
  const logged: string[] = [];
  try {
    const state = JSON.stringify({
      version: 1,
      held: "provider",
      tokens: [{ label: "provider", budget: null }],
    });
    await Deno.writeTextFile(
      `${dir}/pool-state.json`,
      state.padEnd(MAX_CREDENTIAL_INPUT_BYTES, " "),
    );
    assertEquals((await readClaudePoolState(dir))?.held, "provider");
    await Deno.writeTextFile(
      `${dir}/pool-state.json`,
      state.padEnd(MAX_CREDENTIAL_INPUT_BYTES + 1, " "),
    );
    assertEquals(
      await readClaudePoolState(dir, (m) => logged.push(m)),
      null,
    );
    assert(logged.some((line) => line.includes("cap")), logged.join("\n"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Non-pooled providers stage their own token file only; the host measures
// before it trusts a container-written spent claim (Issue #5973)
// ---------------------------------------------------------------------------

Deno.test("Issue #5973: a non-pooled provider's second credential under a non-token name is not mounted, and its own token is", async () => {
  const { home, credentialDir } = await makeHome();
  const selected = "synthetic-5973-codex";
  const second = "synthetic-5973-codex-second";
  try {
    const launch = launchEnv(home, credentialDir);
    Deno.writeTextFileSync(
      `${home}/config.json`,
      JSON.stringify({ agent_providers: ["claude", "codex"] }),
    );
    await Deno.writeTextFile(
      `${credentialDir}/codex/provider.env`,
      `CODEX_API_KEY=${selected}\n`,
    );
    await Deno.chmod(`${credentialDir}/codex/provider.env`, 0o600);
    await Deno.writeTextFile(
      `${credentialDir}/codex/provider.env.bak`,
      `CODEX_API_KEY=${second}\n`,
    );
    await Deno.chmod(`${credentialDir}/codex/provider.env.bak`, 0o600);
    const name = "vibe-codex-5973";
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, name, {
      ...launch,
      selectProviderToken: pick("provider"),
    });
    const codexMount = plan.mounts.find((m) => m.target.endsWith("/codex"))!;
    assertEquals(codexMount.readOnly, true);
    assert(codexMount.source.includes(`/run-credentials/${name}/codex`));
    assertEquals(
      await Deno.readTextFile(`${codexMount.source}/provider.env`),
      `CODEX_API_KEY=${selected}\n`,
    );
    const contents: string[] = [];
    for (const m of plan.mounts) {
      if (m.volume || m.source === REPO_ROOT) continue;
      contents.push(...(await readAll(m.source)).values());
    }
    assert(contents.some((v) => v.includes(selected)));
    assert(!contents.some((v) => v.includes(second)));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

/** A fake probe answering by the token the request carries. */
function probeByToken(
  utilisation: Record<string, string>,
): typeof fetch {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const util = utilisation[auth.replace("Bearer ", "")];
    if (util === undefined) {
      return Promise.resolve(new Response("nope", { status: 401 }));
    }
    return Promise.resolve(
      new Response("{}", {
        status: 200,
        headers: {
          "anthropic-ratelimit-unified-5h-utilization": util,
          "anthropic-ratelimit-unified-5h-reset": reset,
          "anthropic-ratelimit-unified-7d-utilization": "0.1",
          "anthropic-ratelimit-unified-7d-reset": reset,
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
        },
      }),
    );
  }) as typeof fetch;
}

async function stagedClaudeEnv(
  home: string,
  credentialDir: string,
  name: string,
): Promise<string[]> {
  const plan = await buildLaunchPlanForCommand(
    REPO_ROOT,
    name,
    launchEnv(home, credentialDir),
  );
  const mount = plan.mounts.find((m) => m.target.endsWith("/claude"))!;
  return (await names(mount.source)).filter((n) => n.endsWith(".env"));
}

Deno.test("Issue #5973: with two spent labels recorded and every probe failing, the launch plan stages the third token", async () => {
  const { home, credentialDir } = await makeHome();
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLAUDE_BUDGET_PROBE_URL) {
      throw new Error(`unexpected non-probe fetch: ${url}`);
    }
    return Promise.resolve(new Response("down", { status: 503 }));
  }) as typeof fetch;
  try {
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider-3.env`,
      `CLAUDE_CODE_OAUTH_TOKEN=${"synthetic-5973-c"}\n`,
    );
    await Deno.chmod(`${credentialDir}/claude/provider-3.env`, 0o600);
    const stageRoot = providerCredentialStageRoot(home);
    for (const label of ["provider", "provider-2"]) {
      await recordHostSpentCredential(stageRoot, {
        label,
        resetEpochMs: Date.now() + 3_600_000,
      });
    }
    assertEquals(
      await stagedClaudeEnv(home, credentialDir, "vibe-two-spent"),
      ["provider-3.env"],
    );
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: a spent claim does not override a label the host measured with the most budget", async () => {
  const { home, credentialDir } = await makeHome();
  const realFetch = globalThis.fetch;
  globalThis.fetch = probeByToken({ [TOKEN_A]: "0.1", [TOKEN_B]: "0.6" });
  try {
    await recordHostSpentCredential(providerCredentialStageRoot(home), {
      label: "provider",
      resetEpochMs: Date.now() + 3_600_000,
    });
    assertEquals(
      await stagedClaudeEnv(home, credentialDir, "vibe-forged-claim"),
      ["provider.env"],
    );
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the Codex and Gemini subscription login seeds reach their staged mounts with their login fields preserved, and a KEY=value second credential beside them does not", async () => {
  const { home, credentialDir } = await makeHome();
  const codexSecond = "synthetic-5973-codex-seed-second";
  const geminiSecond = "synthetic-5973-gemini-seed-second";
  // ChatGPT-shaped Codex login and Google-account Gemini login, synthetic.
  const codexSeed = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      id_token: "synthetic-5973-codex-id",
      access_token: "synthetic-5973-codex-access",
      refresh_token: "synthetic-5973-codex-refresh",
      account_id: "synthetic-5973-account",
    },
    last_refresh: "2026-12-01T00:00:00Z",
  }) + "\n";
  const geminiSeed = JSON.stringify({
    access_token: "synthetic-5973-gemini-access",
    refresh_token: "synthetic-5973-gemini-refresh",
    token_type: "Bearer",
    expiry_date: 1893456000000,
  }) + "\n";
  const geminiEnv = `GEMINI_CLI_HOME=${home}/gemini-home\n`;
  try {
    await Deno.mkdir(`${credentialDir}/gemini`, { recursive: true });
    const launch = launchEnv(home, credentialDir);
    Deno.writeTextFileSync(
      `${home}/config.json`,
      JSON.stringify({ agent_providers: ["claude", "codex", "gemini"] }),
    );
    const files: [string, string][] = [
      [`${credentialDir}/codex/auth.json`, codexSeed],
      [
        `${credentialDir}/codex/provider.env.bak`,
        `CODEX_API_KEY=${codexSecond}\n`,
      ],
      [`${credentialDir}/gemini/provider.env`, geminiEnv],
      [`${credentialDir}/gemini/oauth_creds.json`, geminiSeed],
      [
        `${credentialDir}/gemini/provider.env.bak`,
        `GEMINI_API_KEY=${geminiSecond}\n`,
      ],
    ];
    for (const [path, text] of files) {
      await Deno.writeTextFile(path, text);
      await Deno.chmod(path, 0o600);
    }
    const name = "vibe-seeds-5973";
    const plan = await buildLaunchPlanForCommand(REPO_ROOT, name, {
      ...launch,
      selectProviderToken: pick("provider"),
    });
    const mountFor = (sub: string) => {
      const mount = plan.mounts.find((m) => m.target.endsWith(`/${sub}`));
      assert(mount !== undefined, `no ${sub} mount in the plan`);
      assertEquals(mount.readOnly, true);
      assert(mount.source.includes(`/run-credentials/${name}/${sub}`));
      return mount.source;
    };
    const codexSource = mountFor("codex");
    const geminiSource = mountFor("gemini");
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${codexSource}/auth.json`)),
      JSON.parse(codexSeed),
    );
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${geminiSource}/oauth_creds.json`)),
      JSON.parse(geminiSeed),
    );
    assertEquals(
      await Deno.readTextFile(`${geminiSource}/provider.env`),
      geminiEnv,
    );
    const contents: string[] = [];
    for (const m of plan.mounts) {
      if (m.volume || m.source === REPO_ROOT) continue;
      contents.push(...(await readAll(m.source)).values());
    }
    assert(!contents.some((v) => v.includes(codexSecond)));
    assert(!contents.some((v) => v.includes(geminiSecond)));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: provisioning excludes arbitrary JSON and bare credentials beside selected subscription login material", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const codex = resolveAgentProvider("codex");
    const seed = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "synthetic-5973-login-access",
        refresh_token: "synthetic-5973-login-refresh",
        id_token: "synthetic-5973-login-id",
        account_id: "synthetic-5973-login-account",
      },
    });
    await Deno.writeTextFile(`${credentialDir}/codex/auth.json`, seed);
    await Deno.writeTextFile(
      `${credentialDir}/codex/auth.json.bak`,
      JSON.stringify({ access_token: "synthetic-5973-backup-json" }),
    );
    await Deno.writeTextFile(
      `${credentialDir}/codex/alternate-account`,
      "synthetic-5973-backup-bare",
    );
    const sources = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "vibe-login",
      providers: [codex],
      selectToken: pick("provider"),
    });
    assertEquals(await names(sources.codex!), ["auth.json"]);
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${sources.codex}/auth.json`)),
      JSON.parse(seed),
    );
    assertEquals(
      await Deno.readTextFile(`${credentialDir}/codex/alternate-account`),
      "synthetic-5973-backup-bare",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: subscription provisioning projects one account and still initialises supported login homes", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    await Deno.mkdir(`${credentialDir}/gemini`);
    const codexLogin = {
      auth_mode: "chatgpt",
      tokens: {
        access_token: "synthetic-selected-access",
        refresh_token: "synthetic-selected-refresh",
        id_token: "synthetic-selected-id",
        account_id: "synthetic-selected-account",
        alternate: "synthetic-other-token",
      },
      accounts: [{ token: "synthetic-other-account" }],
    };
    await Deno.writeTextFile(
      `${credentialDir}/codex/auth.json`,
      JSON.stringify(codexLogin),
    );
    await Deno.writeTextFile(
      `${credentialDir}/gemini/oauth_creds.json`,
      JSON.stringify({
        refresh_token: "synthetic-selected-google",
        expiry_date: 1893456000000,
        accounts: [{ refresh_token: "synthetic-other-google" }],
      }),
    );
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "login-projection",
      providers: [
        resolveAgentProvider("codex"),
        resolveAgentProvider("gemini"),
      ],
      selectToken: pick("provider"),
    });
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${staged.codex}/auth.json`)),
      {
        auth_mode: "chatgpt",
        tokens: {
          access_token: "synthetic-selected-access",
          refresh_token: "synthetic-selected-refresh",
          id_token: "synthetic-selected-id",
          account_id: "synthetic-selected-account",
        },
      },
    );
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${staged.gemini}/oauth_creds.json`)),
      {
        refresh_token: "synthetic-selected-google",
        expiry_date: 1893456000000,
      },
    );
    const codexHome = `${home}/runtime-codex`;
    await initialiseCodexHome(
      staged.codex!,
      (name) => name === "CODEX_HOME" ? codexHome : undefined,
    );
    assertEquals(
      resolveCodexAuthMode(codexHome, () => undefined).mode,
      "chatgpt",
    );
    assertEquals(
      readGeminiOAuthLogin(`${staged.gemini}/oauth_creds.json`).mode,
      "login",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: selected API credentials exclude a second subscription login and unrelated selected-file entries", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    await Deno.writeTextFile(
      `${credentialDir}/codex/provider.env`,
      "CODEX_API_KEY=synthetic-selected-api\nUNRELATED=synthetic-other-file-secret\n",
      { mode: 0o600 },
    );
    await Deno.writeTextFile(
      `${credentialDir}/codex/auth.json`,
      JSON.stringify({ tokens: { refresh_token: "synthetic-second-account" } }),
    );
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "api-projection",
      providers: [resolveAgentProvider("codex")],
      selectToken: pick("provider"),
    });
    assertEquals(await names(staged.codex!), ["provider.env"]);
    assertEquals(
      await Deno.readTextFile(`${staged.codex}/provider.env`),
      "CODEX_API_KEY=synthetic-selected-api\n",
    );
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${credentialDir}/codex/auth.json`)),
      { tokens: { refresh_token: "synthetic-second-account" } },
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: ambiguous credentials and malformed subscription seeds refuse only their launch", async () => {
  const { home, credentialDir } = await makeHome();
  const stageRoot = `${home}/stage`;
  try {
    const concurrent = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot,
      containerName: "concurrent",
      providers: [claude],
      selectToken: pick("provider-2"),
    });
    for (
      const [text, expected] of [
        [
          '{"tokens":{"access_token":"a","refresh_token":"r"},"OPENAI_API_KEY":"second"}',
          "one ChatGPT account without an API key",
        ],
        [
          '{"tokens":{"access_token":"a","refresh_token":"r"},"auth_mode":"apikey"}',
          "one ChatGPT account without an API key",
        ],
        ['{"tokens":[]}', "subscription tokens must be an object"],
        [
          '{"tokens":{"access_token":"a"}}',
          "one ChatGPT account without an API key",
        ],
        ["[]", "subscription login must be an object"],
        ["not JSON synthetic-secret", "subscription login is not valid JSON"],
      ] as const
    ) {
      await Deno.writeTextFile(`${credentialDir}/codex/auth.json`, text!);
      await assertRejects(
        () =>
          stageSelectedProviderCredentials({
            credentialDir,
            stageRoot,
            containerName: "refused",
            providers: [resolveAgentProvider("codex")],
            selectToken: pick("provider"),
          }),
        Error,
        expected,
      );
      assertEquals(await readAll(`${stageRoot}/refused`), new Map());
      const valid = text.includes("OPENAI_API_KEY")
        ? {
          tokens: { access_token: "a", refresh_token: "r" },
          OPENAI_API_KEY: null,
        }
        : text.includes("auth_mode")
        ? {
          tokens: { access_token: "a", refresh_token: "r" },
          auth_mode: "chatgpt",
        }
        : { tokens: { access_token: "a", refresh_token: "r" } };
      await Deno.writeTextFile(
        `${credentialDir}/codex/auth.json`,
        JSON.stringify(valid),
      );
      const control = await stageSelectedProviderCredentials({
        credentialDir,
        stageRoot,
        containerName: "control",
        providers: [resolveAgentProvider("codex")],
        selectToken: pick("provider"),
      });
      assertEquals(
        JSON.parse(await Deno.readTextFile(`${control.codex}/auth.json`)),
        valid,
      );
      assertEquals(
        await Deno.readTextFile(`${concurrent.claude}/provider-2.env`),
        `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`,
      );
    }
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider.env`,
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\nANTHROPIC_API_KEY=synthetic-second\n`,
      { mode: 0o600 },
    );
    await assertRejects(
      () =>
        stageSelectedProviderCredentials({
          credentialDir,
          stageRoot,
          containerName: "refused",
          providers: [claude],
          selectToken: pick("provider"),
        }),
      Error,
      "selected file holds multiple credentials",
    );
    await Deno.writeTextFile(
      `${credentialDir}/claude/provider.env`,
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`,
      { mode: 0o600 },
    );
    const allowed = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot,
      containerName: "refused",
      providers: [claude],
      selectToken: pick("provider"),
    });
    assertEquals(
      await Deno.readTextFile(`${allowed.claude}/provider.env`),
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`,
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: launch plans require explicit staged credential sources", () => {
  const inputs = launchInputs("/home/operator/credentials");
  const provider = resolveAgentProvider("claude");
  const refused: (Readonly<Record<string, string>> | undefined)[] = [
    undefined,
    {},
  ];
  for (const providerCredentialSources of refused) {
    assertThrows(
      () =>
        buildContainerLaunchPlan({
          ...inputs,
          agentProviders: [provider],
          providerCredentialSources,
        }),
      Error,
      "claude requires staged credentials",
    );
  }
  const plan = buildContainerLaunchPlan({
    ...inputs,
    agentProviders: [provider],
    providerCredentialSources: { claude: "/staged/claude" },
  });
  assertEquals(
    plan.mounts.find((m) => m.target.endsWith("/credentials/claude"))?.source,
    "/staged/claude",
  );
});

Deno.test("Issue #5973: Gemini subscription seeds reject invalid fields and accept a refreshable account", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    const source = `${credentialDir}/gemini`;
    await Deno.mkdir(source);
    for (
      const [seed, expected] of [
        [
          { refresh_token: "refresh", expiry_date: {} },
          "subscription field expiry_date has an invalid type",
        ],
        [{ refresh_token: "  " }, "must hold one Google account refresh token"],
      ] as const
    ) {
      await Deno.writeTextFile(
        `${source}/oauth_creds.json`,
        JSON.stringify(seed),
      );
      const options = {
        credentialDir,
        stageRoot: `${home}/stage`,
        containerName: "gemini-login",
        providers: [resolveAgentProvider("gemini")],
        selectToken: pick("provider"),
      };
      await assertRejects(
        () => stageSelectedProviderCredentials(options),
        Error,
        expected,
      );
      const valid = { refresh_token: "refresh", expiry_date: 1893456000000 };
      await Deno.writeTextFile(
        `${source}/oauth_creds.json`,
        JSON.stringify(valid),
      );
      const staged = await stageSelectedProviderCredentials(options);
      assertEquals(
        JSON.parse(
          await Deno.readTextFile(`${staged.gemini}/oauth_creds.json`),
        ),
        valid,
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: duplicate login JSON fields cannot carry a second credential into the stage", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    await Deno.writeTextFile(
      `${credentialDir}/codex/auth.json`,
      '{"tokens":{"access_token":"synthetic-other-access","refresh_token":"synthetic-other-refresh"},"tokens":{"access_token":"synthetic-selected-access","refresh_token":"synthetic-selected-refresh"}}',
    );
    const staged = await stageSelectedProviderCredentials({
      credentialDir,
      stageRoot: `${home}/stage`,
      containerName: "duplicate-login",
      providers: [resolveAgentProvider("codex")],
      selectToken: pick("provider"),
    });
    assertEquals(
      await Deno.readTextFile(`${staged.codex}/auth.json`),
      '{"tokens":{"access_token":"synthetic-selected-access","refresh_token":"synthetic-selected-refresh"}}',
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Issue #5973: the production launch boundary rejects enclosing logs and aliased credentials without removing concurrent staging", async () => {
  const { home, credentialDir } = await makeHome();
  try {
    await Deno.mkdir(`${home}/enclosing`);
    const actualCredentials = `${home}/enclosing/credentials`;
    await Deno.rename(credentialDir, actualCredentials);
    const options = {
      ...launchEnv(home, actualCredentials),
      selectProviderToken: pick("provider"),
    };
    const concurrent = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "boundary-concurrent",
      options,
    );
    await Deno.writeTextFile(
      `${home}/config.json`,
      JSON.stringify({ log_dir: `${home}/enclosing` }),
    );
    await assertRejects(
      () => buildLaunchPlanForCommand(REPO_ROOT, "boundary-refused", options),
      Error,
      "an enclosing or alternate mount exposes provider credentials or another launch",
    );
    await assertRejects(
      () => Deno.stat(`${providerCredentialStageRoot(home)}/boundary-refused`),
      Deno.errors.NotFound,
    );
    await Deno.writeTextFile(`${home}/config.json`, "{}");
    if (Deno.build.os !== "windows") {
      await Deno.remove(`${actualCredentials}/gh`);
      await Deno.symlink(actualCredentials, `${actualCredentials}/gh`);
      await assertRejects(
        () => buildLaunchPlanForCommand(REPO_ROOT, "boundary-alias", options),
        Error,
        "GitHub credential mount aliases another directory",
      );
      await Deno.remove(`${actualCredentials}/gh`);
      await Deno.mkdir(`${actualCredentials}/gh`);
    }
    const accepted = await buildLaunchPlanForCommand(
      REPO_ROOT,
      "boundary-allowed",
      options,
    );
    for (const plan of [concurrent, accepted]) {
      const source = plan.mounts.find((m) =>
        m.target.endsWith("/credentials/claude")
      )!.source;
      assertEquals(
        await Deno.readTextFile(`${source}/provider.env`),
        `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_A}\n`,
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
