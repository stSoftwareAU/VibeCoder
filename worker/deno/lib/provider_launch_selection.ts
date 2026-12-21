/** Trusted host selection for a container holding one provider (Issue #5973). */
import {
  type AgentProviderDescriptor,
  agentProviderById,
  resolveAgentProviderId,
} from "./agent_provider.ts";
import type { EnvLookup } from "./env_lookup.ts";
import type { ProviderTokenSelector } from "./credential_preflight.ts";
import {
  type AutomaticProviderStatusResolver,
  resolveAutomaticProviderConfig,
  resolveAutomaticProviderStatus,
} from "./provider_auto_runtime.ts";
import { selectAutomaticProvider } from "./provider_auto_selection.ts";
import { resolveProviderFallbackPolicy } from "./provider_fallback_policy.ts";
import { isSubscriptionCapable } from "./agent_provider.ts";
import { classifyProviderBilling } from "./provider_billing.ts";
import { readGeminiOAuthLogin } from "./gemini_auth.ts";
import type { ProviderSubscriptionStatus } from "./provider_quota.ts";
import {
  readCredentialInput,
  validatedProviderTokens,
} from "./provider_credential_stage.ts";

const OUTAGE_FILE = ".provider-outages-v1.json";
const RECHECK_MS = 10 * 60_000;

/** Persist a run's outage without accepting new authority from its report. */
export async function recordHostProviderOutage(
  stageRoot: string,
  provider: string,
  now: number,
): Promise<void> {
  if (!agentProviderById(provider)) throw new Error("Invalid launch provider outage id");
  const outages = await readHostProviderOutages(stageRoot, now);
  outages[provider] = now + RECHECK_MS;
  await Deno.mkdir(stageRoot, { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(`${stageRoot}/${OUTAGE_FILE}`, JSON.stringify(outages), { mode: 0o600 });
}

async function readHostProviderOutages(stageRoot: string, now: number): Promise<Record<string, number>> {
  const path = `${stageRoot}/${OUTAGE_FILE}`;
  const text = await readCredentialInput(path);
  if (text === null) return {};
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    throw new Error("Refusing to launch: host provider outage state is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Refusing to launch: host provider outage state must be an object");
  }
  const out: Record<string, number> = {};
  for (const [id, reset] of Object.entries(raw)) {
    if (!agentProviderById(id) || typeof reset !== "number" || !Number.isFinite(reset)) {
      throw new Error("Refusing to launch: host provider outage state has an invalid entry");
    }
    if (reset > now) out[id] = Math.min(reset, now + RECHECK_MS);
  }
  if (Object.keys(out).length === 0) await Deno.remove(path);
  return out;
}

async function hostProviderValues(input: {
  credentialDir: string;
  selectToken: ProviderTokenSelector;
}, provider: AgentProviderDescriptor): Promise<Record<string, string>> {
  const tokens = await validatedProviderTokens(input.credentialDir, provider);
  const selected = await input.selectToken(tokens, provider);
  if (selected && !tokens.some(token => token.path === selected.path)) {
    throw new Error("Refusing to launch: provider selector returned a credential outside its pool");
  }
  const values: Record<string, string> = {};
  for (const entry of selected?.entries ?? []) values[entry.name] = entry.value;
  if (provider.id === "codex") {
    const live = values.CODEX_HOME && await readCredentialInput(`${values.CODEX_HOME}/auth.json`);
    if (!live) values.CODEX_HOME = `${input.credentialDir}/codex`;
  }
  return values;
}

/** Select using configured authority; unselected credentials never enter a plan. */
export async function selectProviderForLaunch(input: {
  config: Record<string, unknown>;
  providers: readonly AgentProviderDescriptor[];
  credentialDir: string;
  stageRoot: string;
  env: EnvLookup;
  now: number;
  selectToken: ProviderTokenSelector;
  /** A host reviewer explicitly requests its next configured review link. */
  reviewProvider?: string;
  resolveStatus?: AutomaticProviderStatusResolver;
}): Promise<AgentProviderDescriptor> {
  const preferred = resolveAgentProviderId({
    configured: typeof input.config.agent_provider === "string" ? input.config.agent_provider : undefined,
    env: input.env,
  });
  if (input.reviewProvider !== undefined) {
    const selected = input.providers.find(provider => provider.id === input.reviewProvider);
    if (!selected) throw new Error("Refusing to launch: review provider is not in the configured review set");
    return selected;
  }
  let mode = resolveAutomaticProviderConfig({
    configuredMode: input.config.agent_provider_mode,
    configuredProvider: preferred,
    configuredProviders: input.providers.map(provider => provider.id),
  });
  const emergencyPin = mode.mode === "auto" ? input.env("VIBE_AGENT_PROVIDER")?.trim() : undefined;
  if (emergencyPin) {
    const pinned = input.providers.find(provider => provider.id === emergencyPin);
    if (!pinned) throw new Error("Refusing to launch: operator provider pin is not enabled");
    return pinned;
  }
  const fallback = input.config.agent_provider_fallback;
  if (fallback !== undefined && (!Array.isArray(fallback) || fallback.some(id => typeof id !== "string"))) {
    throw new Error("Refusing to launch: agent_provider_fallback must be an array of provider ids");
  }
  const policy = resolveProviderFallbackPolicy({
    preferred,
    enabled: input.providers.map(provider => provider.id),
    fallback: fallback as string[] | undefined,
    subscriptions: input.providers.filter(provider => isSubscriptionCapable(provider.id)).map(provider => provider.id),
  });
  const outages = await readHostProviderOutages(input.stageRoot, input.now);
  const pinned = preferred;
  if (mode.mode === "pinned" && (!outages[pinned] || policy.mode === "pinned")) {
    return input.providers.find(provider => provider.id === pinned)!;
  }
  const valuesByProvider = new Map<string, Record<string, string>>();
  if (mode.mode === "auto" && input.config.agent_provider_mode === undefined) {
    const values: Record<string, string> = {};
    for (const provider of input.providers) {
      const own = await hostProviderValues(input, provider);
      valuesByProvider.set(provider.id, own);
      Object.assign(values, own);
    }
    mode = resolveAutomaticProviderConfig({
      configuredProvider: preferred,
      configuredProviders: input.providers.map(provider => provider.id),
      billingContext: { workDir: "", env: name => values[name] },
    });
    if (mode.mode === "pinned" && (!outages[pinned] || policy.mode === "pinned")) {
      return input.providers.find(provider => provider.id === pinned)!;
    }
  }
  const order = mode.mode === "auto" ? input.providers.map(provider => provider.id) :
    [preferred, ...policy.alternatives];
  const statuses = [];
  for (const id of order) {
    const provider = input.providers.find(provider => provider.id === id)!;
    const values = valuesByProvider.get(id) ?? await hostProviderValues(input, provider);
    const hostEnv: EnvLookup = name => values[name] ?? (
      ["PATH", "HOME", "USERPROFILE"].includes(name) ? input.env(name) : undefined
    );
    const billing = classifyProviderBilling(id, { workDir: "", env: hostEnv });
    let status: ProviderSubscriptionStatus;
    if (!input.resolveStatus && id === "gemini" && !values.GEMINI_API_KEY &&
      readGeminiOAuthLogin(`${input.credentialDir}/gemini/oauth_creds.json`).mode === "login") {
      status = { provider: id, credentialLabel: "active", billingMode: "fixed-subscription", availability: "available", windows: [], observedAt: input.now, confidence: "inferred", reason: "provisioned-google-login" };
    } else {
      status = await (input.resolveStatus ?? resolveAutomaticProviderStatus)(id, {
        workDir: "", env: hostEnv, now: input.now,
      });
      if (billing.billingMode === "metered") status = {
        ...status,
        billingMode: "metered",
        ...(!input.resolveStatus && policy.alternatives.includes(id) ? { availability: "available" as const } : {}),
      };
    }
    if (outages[id]) {
      const recovered = status.availability === "available" && status.windows.some(window => (window.remainingPercent ?? 0) > 0);
      if (recovered) delete outages[id];
      else status = { ...status, availability: "exhausted" };
    }
    statuses.push(status);
  }
  const outagePath = `${input.stageRoot}/${OUTAGE_FILE}`;
  if (await readCredentialInput(outagePath) !== null) {
    if (Object.keys(outages).length === 0) await Deno.remove(outagePath);
    else await Deno.writeTextFile(outagePath, JSON.stringify(outages), { mode: 0o600 });
  }
  const selected = mode.mode === "auto"
    ? selectAutomaticProvider(statuses.filter(status => !outages[status.provider]), {
      now: input.now, meteredFallbackIds: policy.alternatives,
    }).winner?.provider
    : statuses.find(status => !outages[status.provider] && status.availability !== "unavailable" && status.availability !== "exhausted")?.provider;
  if (!selected) throw new Error("Refusing to launch: no configured provider currently has eligible access; work retained for retry");
  return input.providers.find(provider => provider.id === selected)!;
}
