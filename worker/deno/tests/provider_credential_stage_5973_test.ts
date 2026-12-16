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
  providerCredentialStageDir,
  removeStagedProviderCredentials,
  stageSelectedProviderCredentials,
} from "../lib/provider_credential_stage.ts";
import {
  descriptorFor,
  launchInputs,
} from "./support/container_launch_fixture.ts";
import { CLAUDE_BUDGET_PROBE_URL } from "../lib/claude_token_budget.ts";
import { REPO_ROOT } from "./fixtures/launcher_harness.ts";

const TOKEN_A = "synthetic-5973-a";
const TOKEN_B = "synthetic-5973-b";
const claude = resolveAgentProvider(CLAUDE_PROVIDER_ID);

const pick = (label: string): ProviderTokenSelector => (tokens) =>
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

Deno.test("Issue #5973: non-token regular files are staged and directories are not", async () => {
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
    assertEquals(await names(staged.claude!), ["notes.txt", "provider.env"]);
    assert(logged.some((line) => line.includes("nested")));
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
    assertEquals(await names(mount.source), ["provider-2.env"]);
    assertEquals(
      await Deno.readTextFile(`${mount.source}/provider-2.env`),
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_B}\n`,
    );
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
