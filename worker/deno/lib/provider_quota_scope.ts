/**
 * Scope a quota / rate-limit cooldown to the provider (and credential)
 * that actually ran out (Issue #1696, parent #1694).
 *
 * A Claude usage limit must not pause Codex, and a Codex throttle must not
 * stop healthy Claude work. Only a GitHub (shared infrastructure) block is
 * host-wide. A usage signal that predates the `provider` field is treated
 * as Claude, which is what every historical writer meant.
 *
 * Since Issue #1926 this host-level gate is also the refresh point for the
 * opt-in automatic provider router. It runs before another claim is made, so a
 * provider that exhausted its subscription on the previous work item is never
 * hammered again while another fixed-price provider can serve.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import {
  isRateLimitActive,
  type RateLimitBlockKind,
  type RateLimitSignalData,
  readRateLimitSignal,
} from "./rate_limit_signal.ts";
import { refreshAutomaticProviderRouting } from "./provider_auto_runtime.ts";
import { recordAutomaticProviderAvailability } from "./provider_auto_state.ts";
import { heldProviderCredentialLabel } from "./credential_preflight.ts";

/** Default vendor for a usage signal that never named one. */
export const LEGACY_USAGE_SIGNAL_PROVIDER = "claude";

/**
 * Whether a signal should stop **this** provider's next spawn.
 *
 * GitHub blocks everyone. Usage blocks only the named provider.
 */
export function usageSignalBlocksProvider(
  signal: RateLimitSignalData,
  providerId: string,
): boolean {
  const kind: RateLimitBlockKind = signal.kind === "usage" ||
      signal.kind === "github"
    ? signal.kind
    : "github";
  if (kind === "github") return true;
  const blocked = signal.provider?.trim() || LEGACY_USAGE_SIGNAL_PROVIDER;
  return blocked === providerId;
}

/**
 * Whether the host loop should drain every slot because of this signal.
 *
 * GitHub: yes. Usage: only when every enabled provider is the blocked
 * one — a mixed Claude/Codex host keeps the other vendor working.
 */
export function usageSignalPausesHost(
  signal: RateLimitSignalData,
  enabledProviderIds: readonly string[],
  heldCredentialLabel?: string,
): boolean {
  const kind: RateLimitBlockKind = signal.kind === "usage" ||
      signal.kind === "github"
    ? signal.kind
    : "github";
  if (kind === "github") return true;
  const blocked = signal.provider?.trim() || LEGACY_USAGE_SIGNAL_PROVIDER;
  // Issue #2002: a usage signal that names the credential which ran out is a
  // fact about that subscription, not about the provider. A run holding a
  // different credential of the same provider — a restart that deliberately
  // picked a fresh subscription — is not paused by it. A signal naming no
  // credential (written by an older worker) keeps pausing the whole host.
  if (usageSignalIsForAnotherCredential(signal, heldCredentialLabel)) {
    return false;
  }
  const enabled = enabledProviderIds
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (enabled.length === 0) return true;
  return enabled.every((id) => id === blocked);
}

/**
 * Host-loop pause: honour a shared GitHub block, otherwise refresh the
 * automatic provider router (when opted in) before deciding whether another
 * item of work may be claimed. Pinned configurations keep the exact historical
 * signal-only behaviour.
 */
export async function isHostRateLimitPauseActive(
  workDir: string,
  enabledProviderIds: readonly string[],
  nowFn?: () => number,
  options: {
    /** Which credential label this run holds for a provider (Issue #2002). */
    heldCredentialLabel?: (providerId: string) => string | undefined;
    /** The operator's configured metered fallback ids (Issue #5952). */
    meteredFallbackIds?: readonly string[];
    /** Override the router for deterministic tests. */
    refreshRouting?: typeof refreshAutomaticProviderRouting;
    /** Where the one-line "not pausing" explanation goes. */
    log?: (message: string) => void;
  } = {},
): Promise<boolean> {
  const active = await isRateLimitActive(workDir, nowFn);
  let signal: RateLimitSignalData | undefined;
  if (active.ok && active.value.active) {
    const read = await readRateLimitSignal(workDir);
    if (read.ok) signal = read.value;
  }

  // GitHub is shared infrastructure, not a provider choice. No coding-agent
  // selection can route around it.
  const githubBlocked = signal !== undefined &&
    (signal.kind ?? "github") === "github";

  try {
    const automatic =
      await (options.refreshRouting ?? refreshAutomaticProviderRouting)({
        workDir,
        enabledProviderIds,
        ...(signal && !githubBlocked ? { signal } : {}),
        ...(nowFn ? { now: nowFn() * 1000 } : {}),
        ...(options.meteredFallbackIds !== undefined
          ? { meteredFallbackIds: options.meteredFallbackIds }
          : {}),
      });
    if (githubBlocked) return true;
    if (automatic.automatic) return automatic.shouldPause;
  } catch (error) {
    recordAutomaticProviderAvailability(undefined);
    // Fail closed. A malformed/unreadable auto-mode declaration must never
    // fall through to a spawn that could select a metered credential.
    console.error(
      `[quota] automatic provider routing failed closed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return true;
  }

  if (githubBlocked) return true;
  if (!signal) return false;
  const blocked = signal.provider?.trim() || LEGACY_USAGE_SIGNAL_PROVIDER;
  const held = (options.heldCredentialLabel ?? heldProviderCredentialLabel)(
    blocked,
  );
  const pauses = usageSignalPausesHost(signal, enabledProviderIds, held);
  // Said once per (spent, held, decision) triple rather than on every slot of
  // every cycle: the reader polls this several times a minute.
  const spent = signal.credentialLabel?.trim() || "";
  const key = `${blocked}/${spent}->${held ?? ""}:${pauses}`;
  if (lastExplainedSignal !== key) {
    lastExplainedSignal = key;
    const log = options.log ?? ((message: string) => console.error(message));
    const names = spent.length > 0
      ? `names ${blocked}/${spent} as spent`
      : `names ${blocked} as spent but no credential`;
    const holds = held
      ? `this run holds ${blocked}/${held}`
      : `this run recorded no ${blocked} credential`;
    if (!pauses && usageSignalIsForAnotherCredential(signal, held)) {
      log(
        `[quota] the usage-limit signal ${names}; ${holds} — not pausing (Issue #2002)`,
      );
    } else if (pauses) {
      // Issue #2024: the ranking above says which token was chosen and why;
      // this says why the host pauses anyway, so the two lines can be read
      // together instead of leaving the operator to infer the contradiction.
      const because = spent.length === 0
        ? "the signal names no credential (written before Issue #2002), so it is read as host-wide"
        : !held
        ? "the run's own credential is unrecorded, so the signal cannot be discounted"
        : "this run holds the spent subscription";
      log(
        `[quota] the usage-limit signal ${names}; ${holds} — pausing the host: ${because} (Issue #2024)`,
      );
    }
  }
  return pauses;
}

/** The last (spent → held, decision) triple explained, so it is said once. */
let lastExplainedSignal: string | null = null;

/**
 * Whether a usage signal names a credential other than the one this run holds
 * (Issue #2002). False when either side is unknown: an unlabelled signal and
 * an unrecorded run both keep the historical host-wide pause.
 */
export function usageSignalIsForAnotherCredential(
  signal: RateLimitSignalData,
  heldCredentialLabel: string | undefined,
): boolean {
  const spent = signal.credentialLabel?.trim() ?? "";
  const held = heldCredentialLabel?.trim() ?? "";
  return spent.length > 0 && held.length > 0 && spent !== held;
}
