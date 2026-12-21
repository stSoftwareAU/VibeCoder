/**
 * Runtime wiring for quota-aware automatic provider selection (Issue #1926).
 *
 * The policy lives in `provider_auto_selection.ts`; this module supplies the
 * current status of each enabled provider and moves the process-wide default
 * provider between work items. Explicit per-invocation provider selections do
 * not use that default and therefore remain absolute.
 *
 * Automatic mode is the default when `agent_providers` enables two or more
 * subscription-capable providers (Issue #5089); otherwise the host stays
 * pinned, because auto pauses rather than spend when no fixed-price
 * subscription is eligible. An explicit `agent_provider_mode` always wins.
 * Under auto, `agent_provider` plays no part in the choice; `agent_providers`
 * remains the explicit set whose binaries and credentials are installed.
 * `VIBE_AGENT_PROVIDER` is a hard environment pin and disables automatic
 * switching for that process.
 *
 * Only providers whose billing mode can be proved to be a fixed subscription
 * are eligible. Claude is proved by `CLAUDE_CODE_OAUTH_TOKEN`; Codex is proved
 * by ChatGPT auth in its persistent `CODEX_HOME`. Gemini is proved by a Google
 * account login under an explicit `GEMINI_CLI_HOME` and joins auto with
 * passive quota (Issue #5344): no network probe and no windows, so it ranks
 * after every provider with fresh known quota (stale known windows rank after
 * it, `bandRank`). A run-reported quota exhaustion or
 * authentication failure (the outage record) makes it exhausted/unavailable.
 * API keys and every provider without a fixed-subscription adapter are
 * excluded rather than guessed. A non-preferred provider proved metered
 * does not count toward the two-subscription default.
 *
 * Australian English spelling throughout (behaviour, authorised).
 */

import {
  activeAgentProvider,
  AGENT_PROVIDER_ENV,
  DEFAULT_AGENT_PROVIDER_ID,
  isSubscriptionCapable,
  setConfiguredAgentProviderId,
} from "./agent_provider.ts";
import { subscriptionStatusFromClaudeBudget } from "./claude_pool_budget.ts";
import { probeClaudeTokenBudget } from "./claude_token_budget.ts";

import { CodexBudgetAdapter } from "./codex_budget.ts";
import {
  classifyProviderBilling,
  type ProviderBillingContext,
} from "./provider_billing.ts";
import {
  probeCodexSubscriptionQuota,
  quotaCandidateFromCodexBudget,
  subscriptionStatusFromCodexSnapshot,
} from "./codex_quota.ts";
import type { EnvLookup } from "./env_lookup.ts";
import { invalidateHealthCache } from "./health_check_cache.ts";
import {
  automaticProviderOutage,
  clearAutomaticProviderOutage,
  recordAutomaticProviderAvailability,
  setAutomaticProviderRoutingActive,
} from "./provider_auto_state.ts";
import {
  type AutomaticProviderSelection,
  formatAutomaticProviderSelection,
  selectAutomaticProvider,
} from "./provider_auto_selection.ts";
import {
  type ProviderSubscriptionStatus,
  ProviderSubscriptionStatusCache,
  subscriptionStatusFromQuotaCandidate,
} from "./provider_quota.ts";
import type { RateLimitSignalData } from "./rate_limit_signal.ts";
import {
  buildSubscriptionSoakStatus,
  type SubscriptionAuthEvidence,
} from "./subscription_soak_status.ts";

/** Dedicated selection-strategy key. Existing provider ids stay real ids. */
export const AGENT_PROVIDER_MODE_CONFIG_KEY = "agent_provider_mode";

/** Automatic routing is the only non-default strategy currently supported. */
export type AgentProviderMode = "pinned" | "auto";

/** Result of resolving the operator's provider mode. */
export interface AutomaticProviderConfig {
  readonly mode: AgentProviderMode;
  /** The `VIBE_AGENT_PROVIDER` pin, when one is set; empty otherwise. */
  readonly preference: readonly string[];
  readonly reason: string;
}

/**
 * Inputs accepted by the configuration resolver. It is pure unless a
 * `billingContext` is given, which reads stored login state.
 */
export interface AutomaticProviderConfigInput {
  readonly configuredMode?: unknown;
  readonly configuredProvider?: unknown;
  readonly configuredProviders?: unknown;
  readonly environmentProvider?: string;
  /**
   * When given, a provider other than the preferred one (`configuredProvider`,
   * else the default provider) that is proved metered does not count toward
   * the default (Issue #5344). The preferred provider always counts: pinning
   * on a metered preferred provider would spend, while a metered non-preferred
   * provider can never be an auto candidate.
   */
  readonly billingContext?: ProviderBillingContext;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Resolve automatic routing. Without a `billingContext` this reads no files or
 * process state; with one, it reads each provider's stored login state through
 * `classifyProviderBilling`.
 *
 * An environment provider is an explicit emergency/operator pin and wins over
 * automatic mode. An absent mode resolves to auto when two or more distinct
 * subscription-capable providers are enabled (Issue #5089), else pinned. With
 * a `billingContext`, a non-preferred provider proved metered (an API key and
 * no login) does not count; the preferred provider (`configuredProvider`, else
 * the default) and any whose billing is unknown still do (Issue #5344).
 */
export function resolveAutomaticProviderConfig(
  input: AutomaticProviderConfigInput,
): AutomaticProviderConfig {
  const environmentProvider = input.environmentProvider?.trim();
  if (environmentProvider) {
    return {
      mode: "pinned",
      preference: [environmentProvider],
      reason: `${AGENT_PROVIDER_ENV}-explicit-pin`,
    };
  }

  if (
    input.configuredMode !== undefined &&
    input.configuredMode !== "pinned" && input.configuredMode !== "auto"
  ) {
    throw new Error(
      `${AGENT_PROVIDER_MODE_CONFIG_KEY} must be "pinned" or "auto", got ` +
        `${JSON.stringify(input.configuredMode)}`,
    );
  }
  if (input.configuredMode !== undefined) {
    return {
      mode: input.configuredMode,
      preference: [],
      reason: input.configuredMode === "auto"
        ? "configured-auto"
        : "configured-pinned",
    };
  }
  const configuredPreferred = typeof input.configuredProvider === "string"
    ? input.configuredProvider.trim()
    : "";
  const preferred = configuredPreferred || DEFAULT_AGENT_PROVIDER_ID;
  const subscriptions = new Set(
    stringArray(input.configuredProviders).filter((id) =>
      isSubscriptionCapable(id) &&
      (input.billingContext === undefined || id === preferred ||
        classifyProviderBilling(id, input.billingContext).billingMode !==
          "metered")
    ),
  );
  return subscriptions.size >= 2
    ? { mode: "auto", preference: [], reason: "default-auto" }
    : { mode: "pinned", preference: [], reason: "default-pinned" };
}

/** File-backed config subset used only for the new routing strategy. */
interface RawProviderModeConfig {
  agent_provider_mode?: unknown;
  agent_provider?: unknown;
  agent_providers?: unknown;
}

async function readModeConfig(
  env: EnvLookup,
  readTextFile: (path: string) => Promise<string>,
  workDir: string,
): Promise<AutomaticProviderConfig> {
  const launchProvider = env("VIBE_LAUNCH_PROVIDER")?.trim();
  if (launchProvider) return resolveAutomaticProviderConfig({ environmentProvider: launchProvider });
  const environmentProvider = env(AGENT_PROVIDER_ENV)?.trim();
  const path = env("CONFIG_PATH")?.trim() || ".config.json";
  let raw: RawProviderModeConfig = {};
  try {
    const parsed = JSON.parse(await readTextFile(path));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed as RawProviderModeConfig;
    }
  } catch (error) {
    // A config file has always been optional. Its absence therefore means the
    // historical pinned default, not a host-wide pause. Other read errors and
    // malformed JSON still fail closed below.
    if (error instanceof Deno.errors.NotFound) {
      return resolveAutomaticProviderConfig({ environmentProvider });
    }
    // The canonical config loader has already validated the file before the
    // main loop. If it becomes unreadable afterwards, fail closed here rather
    // than silently enabling a strategy that could select a billed provider.
    throw new Error(
      `cannot read ${AGENT_PROVIDER_MODE_CONFIG_KEY} from ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const configured = resolveAutomaticProviderConfig({
    configuredMode: raw.agent_provider_mode,
    configuredProvider: raw.agent_provider,
    configuredProviders: raw.agent_providers,
    billingContext: { workDir, env },
  });
  // Preserve the established config-file precedence in pinned mode. Once the
  // file explicitly opts into auto, the environment becomes an emergency
  // per-process pin with higher precedence than automatic selection.
  return configured.mode === "auto" && environmentProvider
    ? resolveAutomaticProviderConfig({ environmentProvider })
    : configured;
}

/** Status-resolver seam; tests never need real provider credentials/network. */
export type AutomaticProviderStatusResolver = (
  providerId: string,
  context: {
    workDir: string;
    env: EnvLookup;
    now: number;
    probeCodex?: typeof probeCodexSubscriptionQuota;
  },
) => ProviderSubscriptionStatus | Promise<ProviderSubscriptionStatus>;

const statusCache = new ProviderSubscriptionStatusCache();
const codexAdapters = new Map<
  string,
  { adapter: CodexBudgetAdapter; cache: ProviderSubscriptionStatusCache }
>();

function unavailableStatus(
  provider: string,
  now: number,
  billingMode: ProviderSubscriptionStatus["billingMode"],
  reason: string,
): ProviderSubscriptionStatus {
  return {
    provider,
    credentialLabel: "active",
    billingMode,
    availability: "unavailable",
    windows: [],
    observedAt: now,
    confidence: "authoritative",
    reason,
  };
}

async function claudeStatus(
  env: EnvLookup,
  now: number,
): Promise<ProviderSubscriptionStatus> {
  const oauth = env("CLAUDE_CODE_OAUTH_TOKEN")?.trim();
  if (oauth) {
    return await statusCache.get("claude", "active", async () => {
      const budget = await probeClaudeTokenBudget(oauth, { label: "active" });
      const status = subscriptionStatusFromClaudeBudget(budget, Date.now());
      // The budget endpoint itself authenticates the OAuth credential. A
      // 401/403 is stronger evidence than an unknown quota and must not become
      // the last-resort provider that gets hammered again.
      if (
        !budget.known &&
        (budget.reason === "http-401" || budget.reason === "http-403")
      ) {
        return {
          ...status,
          availability: "unavailable",
          confidence: "authoritative",
          reason: "authentication-rejected",
        };
      }
      if (status.availability === "available") {
        clearAutomaticProviderOutage("claude");
      }
      return status;
    });
  }
  if (env("ANTHROPIC_API_KEY")?.trim()) {
    return unavailableStatus("claude", now, "metered", "api-key-account");
  }
  if (env("ANTHROPIC_AUTH_TOKEN")?.trim()) {
    return unavailableStatus(
      "claude",
      now,
      "unknown",
      "non-subscription-bearer",
    );
  }
  return unavailableStatus(
    "claude",
    now,
    "unknown",
    "subscription-credential-missing",
  );
}

async function codexStatus(
  env: EnvLookup,
  now: number,
  probe = probeCodexSubscriptionQuota,
): Promise<ProviderSubscriptionStatus> {
  const home = env("CODEX_HOME")?.trim();
  if (!home) {
    return unavailableStatus(
      "codex",
      now,
      env("OPENAI_API_KEY")?.trim() || env("CODEX_API_KEY")?.trim()
        ? "metered"
        : "unknown",
      "codex-home-missing",
    );
  }
  let entry = codexAdapters.get(home);
  if (!entry) {
    entry = {
      adapter: new CodexBudgetAdapter({
        codexHome: home,
        env: () => undefined,
      }),
      cache: new ProviderSubscriptionStatusCache(),
    };
    codexAdapters.set(home, entry);
  }
  const { adapter, cache } = entry;
  return await cache.get("codex", "active", async () => {
    const snapshot = await adapter.refresh();
    const status = subscriptionStatusFromCodexSnapshot("active", snapshot);
    if (snapshot.source === "auth-rejection") {
      return {
        ...status,
        availability: "unavailable",
        confidence: "authoritative",
        reason: "authentication-rejected",
      };
    }
    if (snapshot.authMode === "chatgpt") {
      const budget = await probe({
        codexHome: home,
        parentEnv: Object.fromEntries(["PATH", "HOME", "USERPROFILE", "OPENAI_API_KEY", "CODEX_API_KEY"].flatMap(name => {
          const value = env(name);
          return value === undefined ? [] : [[name, value]];
        })),
      });
      if (budget.known) {
        return subscriptionStatusFromQuotaCandidate(
          quotaCandidateFromCodexBudget("active", budget),
          Date.now(),
          { billingMode: "fixed-subscription", confidence: "authoritative" },
        );
      }
    }
    // A failed live read keeps the passive observation's original evidenceAt.
    return status;
  });
}

/**
 * Gemini status from the stored login alone (Issue #5344). No network call and
 * no probe: a Google login is a fixed subscription with no readable quota, so
 * it carries no windows and ranks as fresh-unknown-quota.
 */
function geminiStatus(
  workDir: string,
  env: EnvLookup,
  now: number,
): ProviderSubscriptionStatus {
  const billing = classifyProviderBilling("gemini", { workDir, env });
  if (billing.billingMode === "fixed-subscription") {
    return {
      provider: "gemini",
      credentialLabel: "active",
      billingMode: "fixed-subscription",
      availability: "available",
      windows: [],
      observedAt: now,
      confidence: "inferred",
      reason: billing.reason,
    };
  }
  if (billing.billingMode === "metered") {
    return unavailableStatus("gemini", now, "metered", "api-key-account");
  }
  return unavailableStatus("gemini", now, "unknown", billing.reason);
}

/**
 * Authentication evidence for the soak observability surface, stripped of every
 * credential value (Issue #1927).
 *
 * Presence is inspected, never the value. Which credential proves what is not
 * decided here: it is read off each provider's declared `billing` capability
 * through the shared classifier (Issue #1923), so a vendor added later needs
 * no edit to this shared orchestration. The `reason` is a label (the variable
 * *name*, or a state label), safe to log.
 */
function subscriptionAuthEvidence(
  providerId: string,
  workDir: string,
  env: EnvLookup,
): SubscriptionAuthEvidence {
  const billing = classifyProviderBilling(providerId, { workDir, env });
  if (billing.billingMode === "fixed-subscription") {
    // A proved subscription is a durable login by construction: it is either
    // the OAuth token mounted from the credential volume, the auth state
    // persisted under CODEX_HOME, or the Gemini login persisted under
    // GEMINI_CLI_HOME, all of which outlive the container.
    return { kind: "subscription-login", persistedDurably: true };
  }
  return {
    kind: billing.billingMode === "metered" ? "metered" : "none",
    persistedDurably: false,
    reason: billing.reason,
  };
}

/** Production provider → generic status adapter. */
export async function resolveAutomaticProviderStatus(
  providerId: string,
  context: {
    workDir: string;
    env: EnvLookup;
    now: number;
    probeCodex?: typeof probeCodexSubscriptionQuota;
  },
): Promise<ProviderSubscriptionStatus> {
  const outage = automaticProviderOutage(providerId, context.now);
  if (outage?.category === "authentication") {
    return unavailableStatus(
      providerId,
      context.now,
      "fixed-subscription",
      "observed-authentication-failure",
    );
  }
  if (outage?.category === "quota-exhausted") {
    return {
      provider: providerId,
      credentialLabel: "active",
      billingMode: "fixed-subscription",
      availability: "exhausted",
      windows: [],
      observedAt: outage.observedAt,
      confidence: "authoritative",
      reason: "observed-quota-exhaustion",
    };
  }

  switch (providerId) {
    case "claude":
      return await claudeStatus(context.env, context.now);
    case "codex":
      return await codexStatus(context.env, context.now, context.probeCodex);
    case "gemini":
      return geminiStatus(context.workDir, context.env, context.now);
    default:
      return unavailableStatus(
        providerId,
        context.now,
        "unknown",
        "fixed-subscription-status-not-supported",
      );
  }
}

function signalScopedStatus(
  status: ProviderSubscriptionStatus,
  signal: RateLimitSignalData | undefined,
  now: number,
): ProviderSubscriptionStatus {
  if (!signal || signal.kind !== "usage") return status;
  const provider = signal.provider?.trim() || "claude";
  if (provider !== status.provider) return status;
  const reset = signal.resetEpochMs ??
    (signal.timestamp + signal.waitSeconds) * 1000;
  return {
    ...status,
    billingMode: status.billingMode === "unknown"
      ? "fixed-subscription"
      : status.billingMode,
    availability: "exhausted",
    windows: Number.isFinite(reset) && reset > now
      ? [{ id: "observed-exhaustion", remainingPercent: 0, resetsAt: reset }]
      : [],
    observedAt: now,
    confidence: "authoritative",
    reason: "provider-scoped-usage-signal",
  };
}

/** Result returned to the host-level quota gate. */
export interface AutomaticProviderRuntimeResult {
  readonly automatic: boolean;
  readonly shouldPause: boolean;
  readonly selection: AutomaticProviderSelection | null;
}

let lastDecision = "";

/**
 * Refresh the auto-routing choice before the host claims more work.
 *
 * A concrete winner updates only the process-wide default provider. A caller
 * that supplied `agentProvider` explicitly continues to bypass that default.
 * When no fixed-price subscription is eligible, `shouldPause` is true so the
 * existing host quota gate leaves work pending rather than trying a metered
 * credential.
 */
export async function refreshAutomaticProviderRouting(options: {
  workDir: string;
  enabledProviderIds: readonly string[];
  /** The operator's configured metered fallback ids (Issue #5952). */
  meteredFallbackIds?: readonly string[];
  signal?: RateLimitSignalData;
  env?: EnvLookup;
  now?: number;
  readTextFile?: (path: string) => Promise<string>;
  resolveStatus?: AutomaticProviderStatusResolver;
  log?: (message: string) => void;
}): Promise<AutomaticProviderRuntimeResult> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const now = options.now ?? Date.now();
  const readTextFile = options.readTextFile ??
    ((path) => Deno.readTextFile(path));
  const log = options.log ?? ((message: string) => console.error(message));
  const config = await readModeConfig(
    env,
    readTextFile,
    options.workDir,
  );

  if (config.mode !== "auto") {
    setAutomaticProviderRoutingActive(false);
    if (config.reason === `${AGENT_PROVIDER_ENV}-explicit-pin`) {
      const pinned = config.preference[0];
      const enabled = options.enabledProviderIds.map((id) => id.trim());
      if (!pinned || !enabled.includes(pinned)) {
        throw new Error(
          `${AGENT_PROVIDER_ENV} pin ${JSON.stringify(pinned ?? "")} is not ` +
            `in the enabled agent_providers set`,
        );
      }
      setConfiguredAgentProviderId(pinned);
    }
    return { automatic: false, shouldPause: false, selection: null };
  }
  setAutomaticProviderRoutingActive(true);

  const enabled = options.enabledProviderIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const resolver = options.resolveStatus ?? resolveAutomaticProviderStatus;
  const statuses = await Promise.all(enabled.map(async (providerId) => {
    try {
      const status = await resolver(providerId, {
        workDir: options.workDir,
        env,
        now,
      });
      if (status.availability === "available") {
        clearAutomaticProviderOutage(providerId);
      }
      return signalScopedStatus(status, options.signal, now);
    } catch {
      // A provider-status fault cannot make metered billing eligible. We know
      // nothing authoritative about billing in this branch, so fail closed.
      return unavailableStatus(
        providerId,
        now,
        "unknown",
        "status-resolution-failed",
      );
    }
  }));

  const selection = selectAutomaticProvider(statuses, {
    now,
    ...(options.meteredFallbackIds !== undefined
      ? { meteredFallbackIds: options.meteredFallbackIds }
      : {}),
  });
  recordAutomaticProviderAvailability(
    selection.winner === null
      ? "unavailable"
      : `candidate:${selection.winner.provider}`,
  );
  const decision = formatAutomaticProviderSelection(selection);
  if (decision !== lastDecision) {
    log(decision);
    lastDecision = decision;
  }

  // Soak qualification (Issue #1927): expose the routing decision to an
  // unattended operator without ever carrying a credential value into the log.
  const soak = buildSubscriptionSoakStatus({
    enabledProviderIds: enabled,
    statuses,
    auths: Object.fromEntries(
      enabled.map((id) => [
        id,
        subscriptionAuthEvidence(id, options.workDir, env),
      ]),
    ),
    now,
    selection,
  });
  log(soak.summary);

  if (selection.winner === null) {
    return { automatic: true, shouldPause: true, selection };
  }

  // Resolved through the injected environment, not the ambient one
  // (Issue #1977): every other read in this function already goes through
  // `env`, and reading `Deno.env` here made the active provider — and the
  // image-installed set it is checked against — a fact about the host rather
  // than about the routing being decided.
  const previous = activeAgentProvider({ env }).id;
  const selected = selection.winner.provider;
  if (previous !== selected) {
    setConfiguredAgentProviderId(selected);
    // Production's historical health cache is named "claude" even though the
    // checker is provider-aware. A switch must invalidate it or a warm Claude
    // result could be reused for Codex (and vice versa).
    const invalidated = invalidateHealthCache(options.workDir, "claude");
    if (!invalidated.ok) {
      log(
        `[quota] automatic provider switched ${previous}->${selected}; ` +
          `health-cache invalidation failed: ${invalidated.error.message}`,
      );
    } else {
      log(`[quota] automatic provider switched ${previous}->${selected}`);
    }
  }
  return { automatic: true, shouldPause: false, selection };
}
