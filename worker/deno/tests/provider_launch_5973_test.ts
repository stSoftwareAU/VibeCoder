/** Synthetic production launch, recovery and mount-boundary regressions. */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import { buildContainerLaunchPlan, type ContainerLaunchPlan } from "../lib/container_launch.ts";
import { resolveAgentProvider, selectAgentProvider } from "../lib/agent_provider.ts";
import { assertProviderMountIsolation } from "../lib/provider_launch_mounts.ts";
import { recordHostProviderOutage } from "../lib/provider_launch_selection.ts";
import {
  finaliseStagedProviderCredentials,
  providerCredentialStageRoot,
  provisionSubscriptionLogin,
  stageSelectedProviderCredentials,
} from "../lib/provider_credential_stage.ts";
import { initialiseCodexHome, resolveCodexAuthMode } from "../lib/codex_auth_mode.ts";
import { collectReviewLaunchState, stageReviewLaunchState } from "../lib/review_launch_state.ts";
import { launchInputs, REPO_ROOT } from "./support/container_launch_fixture.ts";

const ids = ["claude", "codex", "gemini", "deepseek"];
const variables = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"];
const token = (id: string) => `synthetic-5973-isolated-${id}`;
const seed = (suffix: string) => JSON.stringify({ auth_mode: "chatgpt", tokens: {
  id_token: `synthetic-id-${suffix}`, access_token: `synthetic-access-${suffix}`,
  refresh_token: `synthetic-refresh-${suffix}`, account_id: "synthetic-account",
}, last_refresh: suffix });

async function fixture() {
  const root = await Deno.makeTempDir({ prefix: "provider-launch-5973-" });
  const credentials = `${root}/credentials`;
  for (const id of ["gh", ...ids]) await Deno.mkdir(`${credentials}/${id}`, { recursive: true });
  for (const [index, id] of ids.entries()) {
    await Deno.writeTextFile(`${credentials}/${id}/provider.env`, `${variables[index]}=${token(id)}\n`, { mode: 0o600 });
  }
  await Deno.writeTextFile(`${root}/config.json`, "{}");
  const values: Record<string, string> = { HOME: root, CONFIG_PATH: `${root}/config.json`, VIBE_CREDENTIAL_DIR: credentials };
  const env = (name: string) => values[name];
  const selectToken = (tokens: readonly { name: string | null }[]) => tokens.find(t => t.name !== null) ?? null;
  const launch = async (name: string, id: string, runtime = "docker") => {
    await Deno.writeTextFile(`${root}/config.json`, JSON.stringify({ agent_provider: id, agent_providers: ids, agent_provider_mode: "pinned" }));
    return await buildLaunchPlanForCommand(REPO_ROOT, name, {
      env, platform: runtime === "container" ? "darwin" : "linux",
      probe: candidate => Promise.resolve(candidate.executable === runtime ? { available: true, path: `/usr/bin/${runtime}` } : { available: false }),
      selectProviderToken: tokens => selectToken(tokens) as typeof tokens[number] | null,
    });
  };
  return { root, credentials, env, launch };
}

async function mountedText(plan: ContainerLaunchPlan): Promise<string> {
  const texts: string[] = [];
  async function walk(path: string) {
    let info: Deno.FileInfo;
    try { info = await Deno.stat(path); } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    if (info.isDirectory) {
      for await (const entry of Deno.readDir(path)) await walk(`${path}/${entry.name}`);
    } else if (info.isFile) texts.push(await Deno.readTextFile(path));
  }
  for (const mount of plan.mounts) if (!mount.volume && mount.source !== REPO_ROOT) await walk(mount.source);
  return texts.join("\n");
}

Deno.test("Issue #5973: every runtime rebuilds provider switches with one credential and private launch state", async () => {
  const f = await fixture();
  try {
    for (const runtime of ["docker", "podman", "container"]) {
      for (const id of ids) {
        const name = `isolation-${runtime}-${id}`;
        const plan = await f.launch(name, id, runtime);
        const text = await mountedText(plan);
        assert(text.includes(token(id)), "the selected harmless authenticated operation retains its credential");
        for (const other of ids.filter(other => other !== id)) assert(!text.includes(token(other)), "a second provider credential is readable");
        const state = plan.mounts.find(m => m.target.endsWith("-agent-state"))!;
        assertEquals(state.volume, undefined);
        assert(state.source.endsWith(`/run-credentials/${name}/state`));
        await Deno.writeTextFile(`${state.source}/other-run-state`, token(ids.find(other => other !== id)!));
        const concurrent = await f.launch(`${name}-concurrent`, id, runtime);
        const concurrentText = await mountedText(concurrent);
        assert(concurrentText.includes(token(id)));
        for (const other of ids.filter(other => other !== id)) assert(!concurrentText.includes(token(other)), "another launch state is exposed");
        assertEquals(plan.egressEnforced, runtime !== "container");
        assertEquals(concurrent.egressEnforced, plan.egressEnforced);
        await finaliseStagedProviderCredentials(providerCredentialStageRoot(f.root), name);
        assert((await mountedText(concurrent)).includes(token(id)), "cleanup must preserve the concurrent run");
      }
    }
  } finally { await Deno.remove(f.root, { recursive: true }); }
});

Deno.test("Issue #5973: launch construction refuses missing stages, original pool directories and multiple selected providers", () => {
  const inputs = launchInputs("/home/operator/credentials");
  assertThrows(() => buildContainerLaunchPlan({ ...inputs, providerCredentialSources: undefined }), Error, "requires staged credentials");
  assertThrows(() => buildContainerLaunchPlan({ ...inputs, volumes: undefined }), Error, "private agent state is required");
  assertThrows(() => buildContainerLaunchPlan({ ...inputs, providerCredentialSources: { claude: "/home/operator/credentials/claude" } }), Error, "original provider directory");
  assertThrows(() => buildContainerLaunchPlan({ ...inputs, agentProviders: ids.slice(0, 2).map(resolveAgentProvider) }), Error, "exactly one provider");
  const plan = buildContainerLaunchPlan(inputs);
  assertEquals(plan.mounts.find(m => m.target.endsWith("/claude"))?.source, "/home/operator/credentials-staged/claude");
  assertThrows(() => selectAgentProvider("codex", { env: name => name === "VIBE_LAUNCH_PROVIDER" ? "claude" : undefined }), Error, "trusted orchestration must rebuild");
  assertEquals(selectAgentProvider("claude", { env: name => name === "VIBE_LAUNCH_PROVIDER" ? "claude" : undefined }).id, "claude");
});

Deno.test("Issue #5973: enclosing and read-only mounts cannot re-expose a credential pool through traversal or symlinks", async () => {
  const f = await fixture();
  try {
    const plan = await f.launch("confined", "claude");
    const provider = plan.mounts.find(m => m.target.endsWith("/claude"))!;
    const state = plan.mounts.find(m => m.target.endsWith("-agent-state"))!;
    const input = { credentialDir: f.credentials, stageRoot: providerCredentialStageRoot(f.root), providerSources: { claude: provider.source }, stateSource: state.source };
    await assertProviderMountIsolation(plan, input);
    const sources = [f.root, f.credentials, `${f.root}/missing/../credentials`];
    if (Deno.build.os !== "windows") {
      await Deno.symlink(f.credentials, `${f.root}/link`);
      sources.push(`${f.root}/link`, `${f.root}/missing/../link`);
    }
    for (const source of sources) await assertRejects(() => assertProviderMountIsolation({ ...plan, mounts: [...plan.mounts, { source, target: "/extra", readOnly: true }] }, input), Error, "enclosing or alternate mount");
    assert((await Deno.readTextFile(`${f.credentials}/codex/provider.env`)).includes(token("codex")));
  } finally { await Deno.remove(f.root, { recursive: true }); }
});

Deno.test("Issue #5973: a selected subscription remains usable and refreshed login survives isolated launch cleanup", async () => {
  const root = await Deno.makeTempDir();
  try {
    const credentials = `${root}/credentials`;
    await Deno.mkdir(`${credentials}/codex`, { recursive: true });
    await Deno.writeTextFile(`${credentials}/codex/auth.json`, seed("before"), { mode: 0o600 });
    const stageRoot = `${root}/stage`;
    const home = `${stageRoot}/subscription/state/codex`;
    const sources = await stageSelectedProviderCredentials({ credentialDir: credentials, stageRoot, containerName: "subscription", providers: [resolveAgentProvider("codex")], selectToken: () => null, stateHomes: { codex: home } });
    await initialiseCodexHome(sources.codex!, name => name === "CODEX_HOME" ? home : undefined);
    assertEquals(resolveCodexAuthMode(home, () => undefined).mode, "chatgpt");
    await Deno.writeTextFile(`${home}/auth.json`, seed("after"));
    await finaliseStagedProviderCredentials(stageRoot, "subscription");
    assertEquals(await Deno.readTextFile(`${credentials}/codex/auth.json`), seed("after"));
    await assertRejects(() => Deno.stat(`${stageRoot}/subscription`), Deno.errors.NotFound);
    assertEquals(resolveCodexAuthMode(`${credentials}/codex`, () => undefined).mode, "chatgpt");
  } finally { await Deno.remove(root, { recursive: true }); }
});

Deno.test("Issue #5973: subscription projection excludes alternate accounts and refuses mixed API and subscription credentials", () => {
  const raw = JSON.parse(seed("selected"));
  raw.other_accounts = [{ access_token: token("codex") }];
  raw.tokens.backup = token("deepseek");
  assertEquals(JSON.parse(provisionSubscriptionLogin("codex", JSON.stringify(raw))), JSON.parse(seed("selected")));
  raw.OPENAI_API_KEY = token("codex");
  assertThrows(() => provisionSubscriptionLogin("codex", JSON.stringify(raw)), Error, "one ChatGPT account without an API key");
  assertThrows(() => provisionSubscriptionLogin("gemini", '{"refresh_token":[]}'), Error, "invalid type");
  assertEquals(provisionSubscriptionLogin("gemini", '{"refresh_token":"synthetic-refresh"}'), '{"refresh_token":"synthetic-refresh"}');
});

Deno.test("Issue #5973: review state transport excludes login homes and other rounds and collects redacted records once", async () => {
  const root = await Deno.makeTempDir();
  try {
    const shared = `${root}/shared`, round = `${root}/round`, launch = `${root}/launch`;
    await Deno.mkdir(`${shared}/codex`, { recursive: true });
    await Deno.mkdir(`${shared}/rounds/other`, { recursive: true });
    await Deno.mkdir(launch);
    await Deno.writeTextFile(`${shared}/codex/auth.json`, seed("other"));
    await Deno.writeTextFile(`${shared}/rounds/other/state`, token("claude"));
    await Deno.writeTextFile(`${shared}/log.jsonl`, '{"at":"before"}\n');
    await stageReviewLaunchState(launch, shared, round);
    const entries = await Array.fromAsync(Deno.readDir(`${round}/shared-state`));
    assertEquals(entries.map(e => e.name).sort(), ["guidance.jsonl", "log.jsonl"]);
    await Deno.writeTextFile(`${round}/shared-state/log.jsonl`, '{"at":"after","detail":"allowed operation"}\n', { append: true });
    await collectReviewLaunchState(launch);
    await collectReviewLaunchState(launch);
    assertEquals(await Deno.readTextFile(`${shared}/log.jsonl`), '{"at":"before"}\n{"at":"after","detail":"allowed operation"}\n');
    assertEquals(await Deno.readTextFile(`${shared}/codex/auth.json`), seed("other"));
  } finally { await Deno.remove(root, { recursive: true }); }
});

Deno.test("Issue #5973: automatic host selection changes providers and clears an expired outage after its bounded recheck without mounting alternatives", async () => {
  const f = await fixture();
  try {
    await Deno.writeTextFile(`${f.credentials}/codex/provider.env`, `CODEX_HOME=${f.credentials}/codex\n`, { mode: 0o600 });
    await Deno.writeTextFile(`${f.credentials}/codex/auth.json`, seed("subscription"), { mode: 0o600 });
    await Deno.writeTextFile(`${f.root}/config.json`, JSON.stringify({ agent_providers: ["claude", "codex"], agent_provider_mode: "auto" }));
    let selected = "codex";
    let known = true;
    let now = 1000;
    const launch = (name: string) => buildLaunchPlanForCommand(REPO_ROOT, name, {
      env: f.env, probe: c => Promise.resolve({ available: true, path: `/usr/bin/${c.executable}` }),
      now: () => now,
      selectProviderToken: tokens => tokens[0] ?? null,
      resolveProviderStatus: async (id, context) => {
        const authenticated = id === "claude" ? context.env("CLAUDE_CODE_OAUTH_TOKEN") === token("claude") : resolveCodexAuthMode(context.env("CODEX_HOME")!, () => undefined).mode === "chatgpt";
        return { provider: id, credentialLabel: "active", billingMode: "fixed-subscription", availability: authenticated ? "available" : "unavailable", windows: known ? [{ id: "test", remainingPercent: id === selected ? 90 : 10, resetsAt: now + 100_000 }] : [], observedAt: now, confidence: "authoritative", reason: "synthetic-status" };
      },
    });
    const first = await launch("auto-codex");
    assert(first.mounts.some(m => m.target.endsWith("/codex")));
    assert(!first.mounts.some(m => m.target.endsWith("/claude")));
    await recordHostProviderOutage(providerCredentialStageRoot(f.root), "codex", 1000);
    known = false;
    const fallback = await launch("auto-claude");
    assert(fallback.mounts.some(m => m.target.endsWith("/claude")));
    selected = "codex";
    known = true;
    now = 700_000;
    const recovered = await launch("auto-recovered");
    assert(recovered.mounts.some(m => m.target.endsWith("/codex")));
    await assertRejects(() => Deno.stat(`${providerCredentialStageRoot(f.root)}/.provider-outages-v1.json`), Deno.errors.NotFound);
  } finally { await Deno.remove(f.root, { recursive: true }); }
});

Deno.test("Issue #5973: cleanup retains failed or concurrently changed subscription state and refuses escaping runtime symlinks", async () => {
  const root = await Deno.makeTempDir();
  try {
    const credentialDir = `${root}/credentials`;
    const stageRoot = `${root}/stage`;
    await Deno.mkdir(`${credentialDir}/codex`, { recursive: true });
    await Deno.writeTextFile(`${credentialDir}/codex/auth.json`, seed("original"), { mode: 0o600 });
    const home = `${stageRoot}/failed/state/codex`;
    const sources = await stageSelectedProviderCredentials({ credentialDir, stageRoot, containerName: "failed", providers: [resolveAgentProvider("codex")], selectToken: () => null, stateHomes: { codex: home } });
    await initialiseCodexHome(sources.codex!, name => name === "CODEX_HOME" ? home : undefined);
    await Deno.writeTextFile(`${home}/auth.json`, seed("refreshed"));
    await Deno.writeTextFile(`${credentialDir}/codex/auth.json`, seed("concurrent"));
    await assertRejects(() => finaliseStagedProviderCredentials(stageRoot, "failed"), Error, "changed concurrently; launch state retained");
    assertEquals(await Deno.readTextFile(`${home}/auth.json`), seed("refreshed"));
    assertEquals(await Deno.readTextFile(`${credentialDir}/codex/auth.json`), seed("concurrent"));
    await Deno.writeTextFile(`${credentialDir}/codex/auth.json`, seed("original"));
    if (Deno.build.os !== "windows") {
      const outside = `${root}/outside`;
      await Deno.mkdir(outside);
      await Deno.writeTextFile(`${outside}/auth.json`, seed("outside"));
      await Deno.rename(home, `${home}-saved`);
      await Deno.symlink(outside, home);
      await assertRejects(() => finaliseStagedProviderCredentials(stageRoot, "failed"), Error, "runtime login escapes this launch");
      assertEquals(await Deno.readTextFile(`${outside}/auth.json`), seed("outside"));
      await Deno.remove(home);
      await Deno.rename(`${home}-saved`, home);
    }
    await finaliseStagedProviderCredentials(stageRoot, "failed");
    assertEquals(await Deno.readTextFile(`${credentialDir}/codex/auth.json`), seed("refreshed"));
  } finally { await Deno.remove(root, { recursive: true }); }
});
