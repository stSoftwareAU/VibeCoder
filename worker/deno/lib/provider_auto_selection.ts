/**
 * Quota-aware automatic coding-agent provider selection (Issue #1926).
 *
 * This module is deliberately provider-agnostic. Claude and Codex own how
 * their subscription state is discovered and translated into the shared
 * {@link ProviderSubscriptionStatus} contract; this file only decides which
 * already-normalised fixed-price subscription is the best place for the next
 * invocation.
 *
 * Automatic routing is fail-closed on billing mode: a provider is eligible
 * only when it is explicitly known to be a `fixed-subscription`. Metered and
 * unknown billing modes can never win, so a missing subscription probe cannot
 * accidentally turn into API spend.
 *
 * One deliberate exception (owner direction 2026-12-14, Issue #5952): when no
 * fixed subscription is eligible and the operator configured a metered
 * fallback (`agent_provider_fallback`), that metered provider is the explicit
 * last resort — pay per call only after every subscription is exhausted or
 * unavailable — so a fleet-wide subscription outage parks nothing while a
 * funded metered provider sits unused. A metered provider that the operator
 * did not name stays excluded exactly as before.
 *
 * Selection prefers the largest remaining percentage in each provider's most
 * constrained window. An exact tie is not broken (owner decision 2026-11-12,
 * Issue #5089): the stable sort leaves the input order, and the next run
 * re-decides anyway.
 *
 * Unknown quota is not exhaustion. A provider whose fixed-price status is
 * known but whose quota is unknown remains a last-resort candidate after every
 * provider with fresh known capacity; stale observations are treated the same
 * way until refreshed. That keeps telemetry failure from becoming a fabricated
 * zero while still preferring evidence we can trust.
 *
 * Australian English spelling throughout (behaviour, authorised).
 */

import type { ProviderSubscriptionStatus } from "./provider_quota.ts";

/** Maximum age of status evidence accepted as fresh by the default policy. */
export const DEFAULT_AUTO_PROVIDER_STATUS_MAX_AGE_MS = 10 * 60_000;

/** Why one provider cannot participate in automatic selection. */
export type AutomaticProviderExclusionReason =
  | "metered-billing"
  | "billing-unknown"
  | "unavailable"
  | "exhausted";

/** Confidence band used before the numeric score. Lower is better. */
export type AutomaticProviderBand =
  | "fresh-known"
  | "fresh-unknown-quota"
  | "stale"
  | "metered-fallback";

/** One normalised candidate as seen by the ranking policy. */
export interface AutomaticProviderCandidate {
  readonly provider: string;
  readonly credentialLabel: string;
  readonly band: AutomaticProviderBand | null;
  readonly score: number | null;
  readonly earliestResetAt: number | null;
  readonly excluded: AutomaticProviderExclusionReason | null;
  readonly status: ProviderSubscriptionStatus;
}

/** Result of ranking every supplied provider status. */
export interface AutomaticProviderSelection {
  /** The selected provider, or null when automatic work must defer. */
  readonly winner: AutomaticProviderCandidate | null;
  /** Every input in rank order, including excluded entries for observability. */
  readonly ranked: readonly AutomaticProviderCandidate[];
  /** Earliest known future reset among exhausted providers, when there is one. */
  readonly retryAt: number | null;
  /** Stable, log-safe explanation of the decision. */
  readonly reason:
    | "fresh-known-capacity"
    | "fixed-subscription-quota-unknown"
    | "stale-fixed-subscription-status"
    | "metered-fallback"
    | "no-eligible-fixed-subscription";
}

/** Options for {@link selectAutomaticProvider}. */
export interface AutomaticProviderSelectionOptions {
  /** Current epoch milliseconds. Required so the policy itself has no clock. */
  readonly now: number;
  /** Maximum accepted evidence age. */
  readonly maxAgeMs?: number;
  /**
   * Provider ids the operator configured as the metered fallback
   * (`agent_provider_fallback`). A metered provider in this list is the last
   * resort when no fixed subscription is eligible (Issue #5952); any other
   * metered provider stays excluded.
   */
  readonly meteredFallbackIds?: readonly string[];
}

function futureResets(
  status: ProviderSubscriptionStatus,
  now: number,
): number[] {
  return status.windows
    .map((window) => window.resetsAt)
    .filter((value): value is number =>
      value !== undefined && Number.isFinite(value) && value > now
    );
}

/**
 * Score a fresh known status by its most constrained remaining percentage.
 *
 * An expired window no longer describes current capacity. A missing reset
 * does not invalidate a measured percentage; no reset time is invented.
 */
function constrainedRemainingPercent(
  status: ProviderSubscriptionStatus,
  now: number,
): number | null {
  const remainingPercentages: number[] = [];
  for (const window of status.windows) {
    const remaining = window.remainingPercent;
    const reset = window.resetsAt;
    if (
      remaining === undefined || !Number.isFinite(remaining) ||
      (reset !== undefined && Number.isFinite(reset) && reset <= now)
    ) continue;
    remainingPercentages.push(Math.min(100, Math.max(0, remaining)));
  }
  return remainingPercentages.length === 0
    ? null
    : Math.min(...remainingPercentages);
}

function candidateView(
  status: ProviderSubscriptionStatus,
  options:
    & Required<
      Pick<AutomaticProviderSelectionOptions, "now" | "maxAgeMs">
    >
    & { meteredFallbackIds: readonly string[] },
): AutomaticProviderCandidate {
  const resets = futureResets(status, options.now);
  const earliestResetAt = resets.length === 0 ? null : Math.min(...resets);

  if (status.billingMode === "metered") {
    const configured = options.meteredFallbackIds.includes(status.provider);
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      // The operator's named metered fallback is the explicit last resort:
      // eligible, but ranked behind every subscription band (Issue #5952).
      band: configured ? "metered-fallback" : null,
      score: null,
      earliestResetAt,
      excluded: configured ? null : "metered-billing",
      status,
    };
  }
  // Issue #5954: the subscription resolver has no metered adapter, so a
  // metered provider such as DeepSeek reports `billing-unknown`, not
  // `metered`. The operator naming it in the fallback list is the billing
  // declaration: admit it as the last resort whenever its billing is not
  // proven fixed-subscription, and never treat it as a subscription.
  if (
    options.meteredFallbackIds.includes(status.provider) &&
    status.billingMode !== "fixed-subscription"
  ) {
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      band: "metered-fallback",
      score: null,
      earliestResetAt,
      excluded: null,
      status,
    };
  }
  if (status.billingMode !== "fixed-subscription") {
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      band: null,
      score: null,
      earliestResetAt,
      excluded: "billing-unknown",
      status,
    };
  }
  if (status.availability === "unavailable") {
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      band: null,
      score: null,
      earliestResetAt,
      excluded: "unavailable",
      status,
    };
  }
  if (status.availability === "exhausted") {
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      band: null,
      score: null,
      earliestResetAt,
      excluded: "exhausted",
      status,
    };
  }

  const age = Math.max(0, options.now - status.observedAt);
  if (!Number.isFinite(status.observedAt) || age >= options.maxAgeMs) {
    return {
      provider: status.provider,
      credentialLabel: status.credentialLabel,
      band: "stale",
      score: null,
      earliestResetAt,
      excluded: null,
      status,
    };
  }

  const score = status.availability === "available"
    ? constrainedRemainingPercent(status, options.now)
    : null;
  return {
    provider: status.provider,
    credentialLabel: status.credentialLabel,
    band: score === null ? "fresh-unknown-quota" : "fresh-known",
    score,
    earliestResetAt,
    excluded: null,
    status,
  };
}

function bandRank(band: AutomaticProviderBand | null): number {
  switch (band) {
    case "fresh-known":
      return 0;
    case "fresh-unknown-quota":
      return 1;
    case "stale":
      return 2;
    // The operator's metered fallback ranks behind every subscription band,
    // including a stale one: pay per call only when nothing else can run.
    case "metered-fallback":
      return 4;
    default:
      return 3;
  }
}

function compareCandidates(
  left: AutomaticProviderCandidate,
  right: AutomaticProviderCandidate,
): number {
  const leftExcluded = left.excluded === null ? 0 : 1;
  const rightExcluded = right.excluded === null ? 0 : 1;
  if (leftExcluded !== rightExcluded) return leftExcluded - rightExcluded;

  const leftBand = bandRank(left.band);
  const rightBand = bandRank(right.band);
  if (leftBand !== rightBand) return leftBand - rightBand;

  // Prefer the subscription with more remaining capacity. A tie stays in
  // input order (Array.prototype.sort is stable).
  const l = left.score ?? Number.NEGATIVE_INFINITY;
  const r = right.score ?? Number.NEGATIVE_INFINITY;
  return l === r ? 0 : r - l;
}

/**
 * Choose the provider for the next automatic invocation.
 *
 * Explicit provider selection is intentionally outside this function. A caller
 * that was given an explicit provider must not call the auto selector at all;
 * this policy therefore cannot silently override an operator or issue-level
 * pin.
 */
export function selectAutomaticProvider(
  statuses: readonly ProviderSubscriptionStatus[],
  options: AutomaticProviderSelectionOptions,
): AutomaticProviderSelection {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_AUTO_PROVIDER_STATUS_MAX_AGE_MS;
  if (!Number.isFinite(options.now)) {
    throw new Error(
      "automatic provider selection requires a finite current time",
    );
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error(
      `automatic provider selection maxAgeMs must be positive, got ${maxAgeMs}`,
    );
  }

  const ranked = statuses
    .map((status) =>
      candidateView(status, {
        now: options.now,
        maxAgeMs,
        meteredFallbackIds: options.meteredFallbackIds ?? [],
      })
    )
    .sort(compareCandidates);
  const winner = ranked.find((candidate) => candidate.excluded === null) ??
    null;
  const exhaustedResets = ranked
    .filter((candidate) => candidate.excluded === "exhausted")
    .map((candidate) => candidate.earliestResetAt)
    .filter((value): value is number => value !== null && value > options.now);
  const retryAt = exhaustedResets.length === 0
    ? null
    : Math.min(...exhaustedResets);

  let reason: AutomaticProviderSelection["reason"];
  if (winner === null) reason = "no-eligible-fixed-subscription";
  else if (winner.band === "metered-fallback") reason = "metered-fallback";
  else if (winner.band === "fresh-known") reason = "fresh-known-capacity";
  else if (winner.band === "stale") reason = "stale-fixed-subscription-status";
  else reason = "fixed-subscription-quota-unknown";

  return { winner, ranked, retryAt, reason };
}

/** Render an automatic routing decision without credential values. */
export function formatAutomaticProviderSelection(
  selection: AutomaticProviderSelection,
): string {
  const candidates = selection.ranked.map((candidate) => {
    const state = candidate.excluded ?? candidate.band ?? "unknown";
    const score = candidate.score === null
      ? ""
      : ` remaining=${candidate.score.toFixed(3)}%`;
    return `${candidate.provider}/${candidate.credentialLabel}:${state}${score}`;
  }).join(", ");
  const winner = selection.winner === null
    ? "none"
    : `${selection.winner.provider}/${selection.winner.credentialLabel}`;
  return `[quota] automatic provider selected=${winner} reason=${selection.reason}` +
    (selection.retryAt === null ? "" : ` retryAt=${selection.retryAt}`) +
    ` candidates=[${candidates}]`;
}
