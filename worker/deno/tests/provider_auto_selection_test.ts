/** Tests for quota-aware automatic provider selection (Issue #1926). */

import { assertEquals, assertMatch } from "@std/assert";
import {
  formatAutomaticProviderSelection,
  selectAutomaticProvider,
} from "../lib/provider_auto_selection.ts";
import type { ProviderSubscriptionStatus } from "../lib/provider_quota.ts";

const NOW = 1_000_000;

function status(
  provider: string,
  overrides: Partial<ProviderSubscriptionStatus> = {},
): ProviderSubscriptionStatus {
  return {
    provider,
    credentialLabel: "provider",
    billingMode: "fixed-subscription",
    availability: "available",
    windows: [{
      id: "primary",
      remainingPercent: 50,
      resetsAt: NOW + 5 * 3_600_000,
    }],
    observedAt: NOW - 1_000,
    confidence: "authoritative",
    ...overrides,
  };
}

Deno.test("auto selector rejects metered and unknown billing modes", () => {
  const selected = selectAutomaticProvider([
    status("api", { billingMode: "metered" }),
    status("mystery", { billingMode: "unknown" }),
    status("codex"),
  ], { now: NOW });

  assertEquals(selected.winner?.provider, "codex");
  assertEquals(
    selected.ranked.find((c) => c.provider === "api")?.excluded,
    "metered-billing",
  );
  assertEquals(
    selected.ranked.find((c) => c.provider === "mystery")?.excluded,
    "billing-unknown",
  );
});

Deno.test("auto selector prefers more remaining capacity regardless of reset speed", () => {
  const selected = selectAutomaticProvider([
    status("claude", {
      windows: [{
        id: "weekly",
        remainingPercent: 80,
        resetsAt: NOW + 160 * 3_600_000,
      }],
    }),
    status("codex", {
      windows: [{
        id: "five-hour",
        remainingPercent: 35,
        resetsAt: NOW + 2 * 3_600_000,
      }],
    }),
  ], { now: NOW });

  // More remaining capacity wins even when the other subscription resets sooner.
  assertEquals(selected.winner?.provider, "claude");
  assertEquals(selected.winner?.score, 80);
  assertEquals(selected.reason, "fresh-known-capacity");
});

Deno.test("auto selector uses the most constrained known window", () => {
  const selected = selectAutomaticProvider([
    status("claude", {
      windows: [
        { id: "five-hour", remainingPercent: 90, resetsAt: NOW + 3_600_000 },
        { id: "weekly", remainingPercent: 10, resetsAt: NOW + 100 * 3_600_000 },
      ],
    }),
    status("codex", {
      windows: [
        { id: "primary", remainingPercent: 20, resetsAt: NOW + 10 * 3_600_000 },
      ],
    }),
  ], { now: NOW });

  // Claude's tempting short window is constrained by the nearly-spent weekly
  // allowance (10%), so Codex's 20% wins.
  assertEquals(selected.winner?.provider, "codex");
});

Deno.test("fresh known capacity outranks fixed-subscription unknown quota", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "unknown", windows: [] }),
    status("codex"),
  ], { now: NOW });

  assertEquals(selected.winner?.provider, "codex");
});

Deno.test("unknown fixed-subscription quota remains usable as last resort", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "unknown", windows: [] }),
    status("codex", { availability: "exhausted" }),
  ], { now: NOW });

  assertEquals(selected.winner?.provider, "claude");
  assertEquals(selected.reason, "fixed-subscription-quota-unknown");
});

Deno.test("stale status loses to fresh status", () => {
  const selected = selectAutomaticProvider([
    status("claude", { observedAt: NOW - 11 * 60_000 }),
    status("codex", { observedAt: NOW - 1_000 }),
  ], { now: NOW, maxAgeMs: 10 * 60_000 });

  assertEquals(selected.winner?.provider, "codex");
});

Deno.test("equal remaining capacity is not tie-broken: the input order stands (Issue #5089)", () => {
  // Owner decision 2026-11-12: an exact tie is the <1% case and any pick is
  // fine — the next run re-decides. Reset time no longer breaks it.
  const selected = selectAutomaticProvider([
    status("claude", {
      windows: [{ id: "primary", remainingPercent: 50, resetsAt: NOW + 9e6 }],
    }),
    status("codex", {
      windows: [{ id: "primary", remainingPercent: 50, resetsAt: NOW + 1e6 }],
    }),
  ], { now: NOW });

  assertEquals(selected.winner?.provider, "claude");
  assertEquals(selected.ranked.map((c) => c.provider), ["claude", "codex"]);
});

Deno.test("exhausted and auth-unavailable providers defer to earliest reset", () => {
  const selected = selectAutomaticProvider([
    status("claude", {
      availability: "exhausted",
      windows: [{ id: "weekly", remainingPercent: 0, resetsAt: NOW + 20_000 }],
    }),
    status("codex", {
      availability: "exhausted",
      windows: [{ id: "primary", remainingPercent: 0, resetsAt: NOW + 10_000 }],
    }),
    status("other", { availability: "unavailable", windows: [] }),
  ], { now: NOW });

  assertEquals(selected.winner, null);
  assertEquals(selected.retryAt, NOW + 10_000);
  assertEquals(selected.reason, "no-eligible-fixed-subscription");
});

Deno.test("automatic decision log contains labels but no credential material", () => {
  const selected = selectAutomaticProvider([
    status("claude", { credentialLabel: "provider-2" }),
    status("codex"),
  ], { now: NOW });
  const line = formatAutomaticProviderSelection(selected);

  assertMatch(line, /automatic provider selected=/);
  assertMatch(line, /claude\/provider-2/);
  assertEquals(line.includes("token"), false);
});

Deno.test("auto selector also prefers Codex when it has more remaining capacity", () => {
  const selected = selectAutomaticProvider([
    status("claude", {
      windows: [{ id: "primary", remainingPercent: 35, resetsAt: NOW + 1000 }],
    }),
    status("codex", {
      windows: [{
        id: "primary",
        remainingPercent: 80,
        resetsAt: NOW + 160 * 3_600_000,
      }],
    }),
  ], { now: NOW });
  assertEquals(selected.winner?.provider, "codex");
  assertEquals(selected.winner?.score, 80);
});

Deno.test("auto selector retains measured capacity without a reset and ignores expired windows", () => {
  const selected = selectAutomaticProvider([
    status("claude", { windows: [{ id: "primary", remainingPercent: 40 }] }),
    status("codex", {
      windows: [
        { id: "primary", remainingPercent: 0, resetsAt: NOW - 1 },
        { id: "weekly", remainingPercent: 70 },
      ],
    }),
  ], { now: NOW });
  assertEquals(selected.winner?.provider, "codex");
  assertEquals(selected.winner?.score, 70);
});

Deno.test("auto selector admits the configured metered fallback as the last resort when every subscription is exhausted (Issue #5952)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("codex", { availability: "unavailable" }),
    status("deepseek", { billingMode: "metered" }),
  ], { now: NOW, meteredFallbackIds: ["deepseek"] });

  assertEquals(selected.winner?.provider, "deepseek");
  assertEquals(selected.winner?.band, "metered-fallback");
  assertEquals(selected.winner?.excluded, null);
  assertEquals(selected.reason, "metered-fallback");
});

Deno.test("auto selector never lets the metered fallback win while a subscription is eligible (Issue #5952)", () => {
  const selected = selectAutomaticProvider([
    status("claude", {
      windows: [{
        id: "weekly",
        remainingPercent: 12,
        resetsAt: NOW + 3_600_000,
      }],
    }),
    status("deepseek", { billingMode: "metered" }),
  ], { now: NOW, meteredFallbackIds: ["deepseek"] });

  assertEquals(selected.winner?.provider, "claude");
  assertEquals(selected.reason, "fresh-known-capacity");
});

Deno.test("auto selector parks when no metered fallback is configured, as before (Issue #5952)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("deepseek", { billingMode: "metered" }),
  ], { now: NOW });

  assertEquals(selected.winner, null);
  assertEquals(selected.reason, "no-eligible-fixed-subscription");
  assertEquals(
    selected.ranked.find((c) => c.provider === "deepseek")?.excluded,
    "metered-billing",
  );
});

Deno.test("auto selector does not admit a metered provider outside the configured fallback (Issue #5952)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("deepseek", { billingMode: "metered" }),
  ], { now: NOW, meteredFallbackIds: ["other-metered"] });

  assertEquals(selected.winner, null);
  assertEquals(
    selected.ranked.find((c) => c.provider === "deepseek")?.excluded,
    "metered-billing",
  );
});

Deno.test("auto selector admits the configured fallback even when its billing is unknown to the subscription probe (Issue #5954)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("codex", { availability: "unavailable" }),
    status("deepseek", { billingMode: "unknown" }),
  ], { now: NOW, meteredFallbackIds: ["deepseek"] });

  assertEquals(selected.winner?.provider, "deepseek");
  assertEquals(selected.winner?.band, "metered-fallback");
  assertEquals(selected.winner?.excluded, null);
  assertEquals(selected.reason, "metered-fallback");
});

Deno.test("auto selector keeps an unknown-billing provider outside the fallback list excluded (Issue #5954)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("mystery", { billingMode: "unknown" }),
  ], { now: NOW, meteredFallbackIds: ["deepseek"] });

  assertEquals(selected.winner, null);
  assertEquals(
    selected.ranked.find((c) => c.provider === "mystery")?.excluded,
    "billing-unknown",
  );
});

Deno.test("auto selector treats a named fallback that proves fixed-subscription as a normal subscription (Issue #5954)", () => {
  const selected = selectAutomaticProvider([
    status("claude", { availability: "exhausted" }),
    status("codex", {
      windows: [{
        id: "primary",
        remainingPercent: 30,
        resetsAt: NOW + 3_600_000,
      }],
    }),
  ], { now: NOW, meteredFallbackIds: ["codex"] });

  assertEquals(selected.winner?.provider, "codex");
  assertEquals(selected.reason, "fresh-known-capacity");
});
