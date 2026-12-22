/**
 * Token usage extraction and cost estimation (Issue #1260).
 *
 * Parses Claude CLI stream-json output for token usage fields and provides
 * cost estimation based on known model pricing.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Token usage extracted from a Claude CLI invocation. */
export interface TokenUsage {
  /** Number of input tokens consumed. */
  inputTokens: number;
  /** Number of output tokens generated. */
  outputTokens: number;
  /** Number of tokens written to the prompt cache. */
  cacheCreationTokens: number;
  /** Number of tokens read from the prompt cache. */
  cacheReadTokens: number;
}

/** Pricing per million tokens for a model tier. */
export interface ModelPricing {
  /** Cost per million input tokens (USD). */
  inputPerMillion: number;
  /** Cost per million output tokens (USD). */
  outputPerMillion: number;
  /** Cost per million cache-write tokens (USD). */
  cacheWritePerMillion: number;
  /** Cost per million cache-read tokens (USD). */
  cacheReadPerMillion: number;
  /**
   * Present (and always `true`) when the row is the vendor's **API-equivalent
   * list price** rather than a rate the fleet is billed (Issue #1937).
   *
   * Every non-Claude provider runs on a fixed-price subscription (Issue
   * #1923), so its per-token figure is what the same tokens would have cost
   * on that vendor's API — never a bill. Renderers read this marker off the
   * row rather than sniffing the model id: `formatCostEstimateLines` receives
   * only `{model, usage}` and never sees a provider id. Claude rows carry no
   * marker.
   */
  apiEquivalent?: true;
  /**
   * A cheaper band for requests whose prompt — input plus cache-write plus
   * cache-read tokens — is at most `maxPromptTokens` (Issue #3399). The
   * row's own rates are the dearer band above it, so a caller that cannot
   * see one request's prompt size (run totals) is costed at the upper band
   * and never under-states.
   */
  lowerBand?: PricingBand;
}

/** The rates of a prompt-size band below a row's own rates (Issue #3399). */
export interface PricingBand {
  /** Largest prompt, in tokens, that one request may carry in this band. */
  maxPromptTokens: number;
  /** Cost per million input tokens (USD). */
  inputPerMillion: number;
  /** Cost per million output tokens (USD). */
  outputPerMillion: number;
  /** Cost per million cache-write tokens (USD). */
  cacheWritePerMillion: number;
  /** Cost per million cache-read tokens (USD). */
  cacheReadPerMillion: number;
}

/** Cost breakdown for a set of token counts. */
export interface CostBreakdown {
  /** Cost of input tokens (USD). */
  inputCost: number;
  /** Cost of output tokens (USD). */
  outputCost: number;
  /** Cost of cache-write tokens (USD). */
  cacheWriteCost: number;
  /** Cost of cache-read tokens (USD). */
  cacheReadCost: number;
  /** Total cost (USD). */
  totalCost: number;
}

// ---------------------------------------------------------------------------
// Known model pricing (USD per million tokens, as of September 2026)
// ---------------------------------------------------------------------------

// Shared pricing constants — single source of truth so the explicit
// MODEL_PRICING rows and the tier-aware fallback never diverge (Issue #2389).

/**
 * Claude Fable 5.1 — current top tier above Opus (Issue #747).
 *
 * Same input/output rate as Fable 5, with cache reads at a quarter of the
 * Fable 5 rate (0.025× base input rather than the usual 0.1×).
 */
/**
 * Claude Fable 5.2 (Issue #5082): $8 / $40 per MTok, 5-minute cache writes $10,
 * cache reads $0.20 — cheaper than 5.1 across the board (platform pricing
 * page, 2026-11-12).
 */
const FABLE_5_2_PRICING: ModelPricing = {
  inputPerMillion: 8,
  outputPerMillion: 40,
  cacheWritePerMillion: 10,
  cacheReadPerMillion: 0.20,
};

const FABLE_5_1_PRICING: ModelPricing = {
  inputPerMillion: 10,
  outputPerMillion: 50,
  cacheWritePerMillion: 12.50,
  cacheReadPerMillion: 0.25,
};

/**
 * Claude Fable 5 (Issue #2619) — kept as its own row so a run-stats comment
 * for a run served by Fable 5 is still costed at the $1/MTok cache-read rate
 * it was actually billed at (Issue #747).
 */
const FABLE_5_PRICING: ModelPricing = {
  inputPerMillion: 10,
  outputPerMillion: 50,
  cacheWritePerMillion: 12.50,
  cacheReadPerMillion: 1,
};

/**
 * Claude Opus 5.5 and 5.6 (Issue #2543).
 *
 * Cheaper than Opus 5.0-5.4/4.5+ on every rate, and cache hits/refreshes are
 * priced at 0.05x the base input rate rather than the usual 0.1x.
 * Source: https://platform.claude.com/docs/en/about-claude/pricing, checked
 * 2026-09-23.
 */
const OPUS_5_5_PRICING: ModelPricing = {
  inputPerMillion: 4,
  outputPerMillion: 20,
  cacheWritePerMillion: 5,
  cacheReadPerMillion: 0.20,
};

/** Claude Opus 4.5-5.4 — reduced pricing (Issue #1398). */
const OPUS_PRICING_MODERN: ModelPricing = {
  inputPerMillion: 5,
  outputPerMillion: 25,
  cacheWritePerMillion: 6.25,
  cacheReadPerMillion: 0.50,
};

/** Claude Opus 4.0/4.1 (and Claude 3 Opus) — legacy pricing. */
const OPUS_PRICING_LEGACY: ModelPricing = {
  inputPerMillion: 15,
  outputPerMillion: 75,
  cacheWritePerMillion: 18.75,
  cacheReadPerMillion: 1.50,
};

/**
 * Claude Sonnet 5.0 (Issue #747).
 *
 * $2/$10 looks like the expired introductory rate and is not. Anthropic's
 * pricing page (https://platform.claude.com/docs/en/about-claude/pricing)
 * carries a note beside the table: the launch rate, announced as introductory
 * through 2026-08-31, "is now the standard price", and "the previously
 * scheduled increase to $3/$15 per million input/output tokens on
 * September 1, 2026 will not occur". Checked 2026-09-02.
 */
const SONNET_5_PRICING: ModelPricing = {
  inputPerMillion: 2,
  outputPerMillion: 10,
  cacheWritePerMillion: 2.50,
  cacheReadPerMillion: 0.20,
};

/** Anthropic list prices, 2026-12-22. Sonnet 5.5 and 5.6 read cache at 5%. */
const SONNET_5_5_PRICING: ModelPricing = {
  ...SONNET_5_PRICING,
  cacheReadPerMillion: 0.10,
};

/** Claude Sonnet 4.x pricing (Issue #1400) — dearer than Sonnet 5. */
const SONNET_4_PRICING: ModelPricing = {
  inputPerMillion: 3,
  outputPerMillion: 15,
  cacheWritePerMillion: 3.75,
  cacheReadPerMillion: 0.30,
};

/**
 * Claude Haiku 4.x pricing (Issue #1400, #1398) — flat, with no prompt-size
 * band. Also the bare `haiku` alias's rate: at or above Haiku 5.5's upper band
 * on every component, so it bounds both generations (Issue #3399).
 */
const HAIKU_PRICING: ModelPricing = {
  inputPerMillion: 1,
  outputPerMillion: 5,
  cacheWritePerMillion: 1.25,
  cacheReadPerMillion: 0.10,
};

/**
 * Claude Haiku 5.5 — banded by prompt size per request (Issue #3399). The
 * row's rates are the >100k band; `lowerBand` carries the ≤100k rates,
 * a tenth of Haiku 4.5's.
 */
const HAIKU_5_5_PRICING: ModelPricing = {
  inputPerMillion: 0.50,
  outputPerMillion: 2.50,
  cacheWritePerMillion: 0.625,
  cacheReadPerMillion: 0.05,
  lowerBand: {
    maxPromptTokens: 100_000,
    inputPerMillion: 0.10,
    outputPerMillion: 0.50,
    cacheWritePerMillion: 0.125,
    cacheReadPerMillion: 0.01,
  },
};

// ---------------------------------------------------------------------------
// Non-Claude API-equivalent list prices (Issue #1937)
// ---------------------------------------------------------------------------
//
// The worker routes to Codex, Gemini and DeepSeek on a fixed-price
// subscription, so none of these rows is a bill (Issue #1923). Each is the
// vendor's published API list price for the same tokens, so a run on one of
// these ids renders a USD figure — labelled `(API-equivalent)` on its
// run-stats sub-bullet — instead of falling through to
// UNPRICED_UPPER_BOUND_PRICING. This replaces the Issue #1701 decision to
// leave the Codex ids unpriced.
//
// `cacheWritePerMillion` is 0 for every row below: none of these three
// vendors bills a per-token cache write the way Anthropic does (Codex reports
// no cache-write counter at all, and Gemini's explicit-cache storage is
// charged hourly, which is not modelled). `cacheReadPerMillion` is the
// vendor's cached-input rate.
//
// Each id keeps its own row even where two currently share a rate, so a
// divergence at the vendor is a one-row edit and the ordered prefix walk in
// `lookupModelPricing` is provably reaching the specific row (pinned by
// `token_usage_test.ts`).

/**
 * OpenAI `gpt-5-codex` — the Codex top tier.
 *
 * Source: https://developers.openai.com/api/docs/models/gpt-5-codex
 * ($1.25 input / $0.125 cached input / $10.00 output per MTok), checked on
 * 2026-09-11. The model is current, not deprecated; its snapshot is updated
 * in place by OpenAI.
 */
const GPT_5_CODEX_PRICING: ModelPricing = {
  inputPerMillion: 1.25,
  outputPerMillion: 10,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.125,
  apiEquivalent: true,
};

/**
 * OpenAI `gpt-5-mini` — the Codex cheap tier.
 *
 * Source: https://developers.openai.com/api/docs/pricing ($0.25 input /
 * $0.025 cached input / $2.00 output per MTok), checked on 2026-09-11.
 */
const GPT_5_MINI_PRICING: ModelPricing = {
  inputPerMillion: 0.25,
  outputPerMillion: 2,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.025,
  apiEquivalent: true,
};

/**
 * OpenAI `gpt-5` — the Codex base tier.
 *
 * Source: https://developers.openai.com/api/docs/pricing ($1.25 input /
 * $0.125 cached input / $10.00 output per MTok), checked on 2026-09-11.
 */
const GPT_5_PRICING: ModelPricing = {
  inputPerMillion: 1.25,
  outputPerMillion: 10,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.125,
  apiEquivalent: true,
};

/**
 * Google `gemini-2.5-pro` — the Gemini top tier.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing, checked on
 * 2026-09-11. Basis: the paid tier's **≤200k prompt-token** band ($1.25
 * input / $0.125 context-cache read / $10.00 output per MTok); prompts above
 * 200k tokens bill at $2.50 / $0.25 / $15.00, which this row does not model.
 * Thinking tokens are billed as output ("Output price (including thinking
 * tokens)"), so they need no separate rate.
 */
const GEMINI_2_5_PRO_PRICING: ModelPricing = {
  inputPerMillion: 1.25,
  outputPerMillion: 10,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.125,
  apiEquivalent: true,
};

/**
 * Google `gemini-2.5-flash-lite` — the Gemini cheap tier.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing, checked on
 * 2026-09-11. Basis: the text/image/video rate ($0.10 input / $0.01
 * context-cache read / $0.40 output per MTok); the dearer audio input rate
 * ($0.30) is not modelled. Thinking tokens are billed as output.
 */
const GEMINI_2_5_FLASH_LITE_PRICING: ModelPricing = {
  inputPerMillion: 0.10,
  outputPerMillion: 0.40,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.01,
  apiEquivalent: true,
};

/**
 * Google `gemini-2.5-flash` — the Gemini base tier.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing, checked on
 * 2026-09-11. Basis: the text/image/video rate ($0.30 input / $0.03
 * context-cache read / $2.50 output per MTok); the dearer audio input rate
 * ($1.00) is not modelled. Thinking tokens are billed as output.
 */
const GEMINI_2_5_FLASH_PRICING: ModelPricing = {
  inputPerMillion: 0.30,
  outputPerMillion: 2.50,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.03,
  apiEquivalent: true,
};

/**
 * DeepSeek `deepseek-v4-pro` — the DeepSeek top tier.
 *
 * Source: https://api-docs.deepseek.com/quick_start/pricing, checked on
 * 2026-09-14. Basis: the **standard-hours (peak)** `deepseek-v4-pro` rate
 * ($1.32 cache-miss input / $0.044 cache-hit input / $3.96 output per MTok),
 * with **no off-peak discount** applied — off-peak is half price, so this row
 * never under-states.
 *
 * The vendor retired `deepseek-chat` / `deepseek-reasoner`, the ids the
 * worker used to route here (Issue #1941); the page now names
 * `deepseek-v4-pro` and `deepseek-flash` as the published ids, with V4 Pro
 * service continuing after 2026-09-14 at unchanged billing. The retired ids
 * keep no rows: a historical credit log that still names one prices at the
 * conservative {@link UNPRICED_UPPER_BOUND_PRICING} instead, which over-states
 * rather than fabricating a rate the vendor no longer publishes.
 */
const DEEPSEEK_V4_PRO_PRICING: ModelPricing = {
  inputPerMillion: 1.32,
  outputPerMillion: 3.96,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.044,
  apiEquivalent: true,
};

/**
 * DeepSeek `deepseek-flash` — the DeepSeek base tier.
 *
 * Source: https://api-docs.deepseek.com/quick_start/pricing, checked on
 * 2026-09-14. Basis: the **standard-hours (peak)** `deepseek-flash` rate
 * ($0.30 cache-miss input / $0.006 cache-hit input / $1.20 output per MTok),
 * with **no off-peak discount** applied — the same peak-rate basis as the
 * `deepseek-v4-pro` row above.
 */
const DEEPSEEK_FLASH_PRICING: ModelPricing = {
  inputPerMillion: 0.30,
  outputPerMillion: 1.20,
  cacheWritePerMillion: 0,
  cacheReadPerMillion: 0.006,
  apiEquivalent: true,
};

/**
 * Current (latest-tier) pricing per model tier (Issue #2389).
 *
 * Used as the fallback when a bare alias (`opus`/`sonnet`/`haiku`) or an
 * unmatched but tiered id (e.g. a future `claude-opus-4-9`) is looked up,
 * so new minor releases inherit the current rate rather than silently
 * falling through to the oldest/legacy row.
 */
export const TIER_CURRENT_PRICING: ReadonlyMap<string, ModelPricing> = new Map([
  ["fable", FABLE_5_2_PRICING],
  ["opus", OPUS_5_5_PRICING],
  ["sonnet", SONNET_5_5_PRICING],
  // Not Haiku 5.5's row, though `haiku` now serves Haiku 5.5 (Issue #3400):
  // the credit log records the requested alias, not the served model, so the
  // alias keeps the flat 4.x rate that bounds both generations (Issue #3399).
  ["haiku", HAIKU_PRICING],
]);

/**
 * Known pricing tiers for Claude models.
 *
 * These are approximate list prices and may change. The map keys are
 * normalised model name prefixes matched **in order** — more specific
 * prefixes must appear before broader ones (e.g. "claude-opus-4-7"
 * before "claude-opus-4").
 *
 * Source: https://docs.anthropic.com/en/docs/about-claude/pricing
 */
export const MODEL_PRICING: ReadonlyMap<string, ModelPricing> = new Map([
  // Claude Fable 5.1 — current top tier (Issue #747). Listed before the
  // broader `claude-fable-5` key per the more-specific-first rule above.
  // `lookupModelPricing` classifies every `claude-fable-…` id by version
  // before it reaches this map, so only a prefix walk over the rows sees the
  // order. Every released Fable 5 snapshot id carries a `2026…` date suffix,
  // so no Fable 5 id is captured by the 5.1 key. Pinned by
  // `model_pricing_row_order_test.ts`.
  ["claude-fable-5-1", FABLE_5_1_PRICING],
  // Claude Fable 5 — the previous top tier (Issue #2619)
  ["claude-fable-5", FABLE_5_PRICING],
  // Claude Opus 5.5 and 5.6 — cheaper than Opus 5.0-5.4 (Issue
  // #2543). Listed before the broader `claude-opus-5` key per the
  // more-specific-first rule above.
  ["claude-opus-5-6", OPUS_5_5_PRICING],
  ["claude-opus-5-5", OPUS_5_5_PRICING],
  // Claude Opus 5.0-5.4 — same reduced price point as Opus 4.8 (Issue #3559)
  ["claude-opus-5", OPUS_PRICING_MODERN],
  // Claude Opus 4.5+ — reduced pricing (Issue #1398, #2389)
  ["claude-opus-4-8", OPUS_PRICING_MODERN],
  ["claude-opus-4-7", OPUS_PRICING_MODERN],
  ["claude-opus-4-6", OPUS_PRICING_MODERN],
  ["claude-opus-4-5", OPUS_PRICING_MODERN],
  // Claude Opus 4.0/4.1 — legacy pricing
  ["claude-opus-4", OPUS_PRICING_LEGACY],
  // Claude Sonnet 5 is cheaper than the 4.x line (Issue #747); the broader claude-sonnet-4 prefix catches dated 4.0/4.1/4.2
  // ids that share the 4.x rate (Issue #2407).
  // Claude Sonnet 5.5 and 5.6 — half the Opus 5.5 and 5.6 rates (Issue #2812).
  // Listed before claude-sonnet-5 so first-match lookup names it explicitly.
  ["claude-sonnet-5-6", SONNET_5_5_PRICING],
  ["claude-sonnet-5-5", SONNET_5_5_PRICING],
  ["claude-sonnet-5", SONNET_5_PRICING],
  ["claude-sonnet-4-6", SONNET_4_PRICING],
  ["claude-sonnet-4", SONNET_4_PRICING],
  // Claude Haiku 5.5 — banded by prompt size (Issue #3399)
  ["claude-haiku-5-5", HAIKU_5_5_PRICING],
  // Claude Haiku 4.5 (Issue #1398) — flat rate
  ["claude-haiku-4-5", HAIKU_PRICING],
  // Legacy models
  ["claude-3-5-sonnet", SONNET_4_PRICING],
  ["claude-3-5-haiku", {
    inputPerMillion: 0.80,
    outputPerMillion: 4,
    cacheWritePerMillion: 1,
    cacheReadPerMillion: 0.08,
  }],
  ["claude-3-opus", OPUS_PRICING_LEGACY],
  // Non-Claude ids are priced at the vendor's **API-equivalent list price**
  // (Issue #1937, #1923, #1930) — every one of these providers runs on a
  // fixed-price subscription, so the figure is what the tokens would have
  // cost on that vendor's API and never a bill. `formatCostEstimateLines`
  // says so on the run-stats sub-bullet it renders, reading
  // `apiEquivalent` off the row. This replaces the Issue #1701 decision to
  // leave the Codex ids unpriced and charged at
  // UNPRICED_UPPER_BOUND_PRICING.
  //
  // Order matters: `lookupModelPricing` walks these rows with `startsWith`
  // and takes the first match, so each id's own row must precede any broader
  // prefix (`gpt-5-codex` and `gpt-5-mini` before `gpt-5`,
  // `gemini-2.5-flash-lite` before `gemini-2.5-flash`). Pinned by
  // `token_usage_test.ts`.
  //
  // The `gpt-5` key also captures a dotted future id (`gpt-5.2`,
  // `gpt-5.3-codex`), which OpenAI prices dearer than `gpt-5` — such an id
  // costs at the `gpt-5` rate rather than at its own, so a run on one would
  // be under-stated until it gets a row of its own.
  //
  // The Codex tiers now route to `gpt-6-astra`, `gpt-6.1-sol` and
  // `gpt-6-luna` (owner decision 2026-10-22, `config_defaults.ts`), which
  // have no published API price yet. They stay unpriced on purpose — charged
  // at UNPRICED_UPPER_BOUND_PRICING and listed as unpriced (Issue #3870) —
  // rather than given a guessed row; add each row once its price is known.
  ["gpt-5-codex", GPT_5_CODEX_PRICING],
  ["gpt-5-mini", GPT_5_MINI_PRICING],
  ["gpt-5", GPT_5_PRICING],
  ["gemini-2.5-pro", GEMINI_2_5_PRO_PRICING],
  ["gemini-2.5-flash-lite", GEMINI_2_5_FLASH_LITE_PRICING],
  ["gemini-2.5-flash", GEMINI_2_5_FLASH_PRICING],
  ["deepseek-v4-pro", DEEPSEEK_V4_PRO_PRICING],
  ["deepseek-flash", DEEPSEEK_FLASH_PRICING],
]);

/**
 * Conservative upper bound applied to an unrecognised model id (Issue #3870).
 *
 * Each rate is the dearest of every known row, so an invocation whose model id
 * is missing from the pricing table — the `"default"` sentinel, or any id newer
 * than this table — is over-estimated rather than counted as `$0`. The daily
 * spend ceiling then guards a budget that is never smaller than the real one.
 * Derived from the tables so a new (dearer) tier raises the bound automatically.
 */
export const UNPRICED_UPPER_BOUND_PRICING: ModelPricing = (() => {
  const rows = [...TIER_CURRENT_PRICING.values(), ...MODEL_PRICING.values()];
  return {
    inputPerMillion: Math.max(...rows.map((r) => r.inputPerMillion)),
    outputPerMillion: Math.max(...rows.map((r) => r.outputPerMillion)),
    cacheWritePerMillion: Math.max(...rows.map((r) => r.cacheWritePerMillion)),
    cacheReadPerMillion: Math.max(...rows.map((r) => r.cacheReadPerMillion)),
  };
})();

// ---------------------------------------------------------------------------
// Token extraction
// ---------------------------------------------------------------------------

/**
 * Extract token usage from Claude CLI stream-json output.
 *
 * Scans the NDJSON lines for a `result` message type that contains a
 * `usage` object with token counts. Returns null if no usage data is found.
 *
 * @param rawStreamOutput - Raw stream-json output from Claude CLI
 * @returns Token usage or null if not found
 */
export function extractTokenUsage(rawStreamOutput: string): TokenUsage | null {
  if (!rawStreamOutput.trim()) return null;

  const lines = rawStreamOutput.split("\n").filter((l) => l.trim());

  // Scan from the end — the result line is typically last
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;

    // Quick pre-check to avoid parsing every line
    if (!line.includes('"result"') || !line.includes('"usage"')) {
      continue;
    }

    try {
      const parsed = JSON.parse(line);
      if (parsed.type === "result" && parsed.usage) {
        return {
          inputTokens: typeof parsed.usage.input_tokens === "number"
            ? parsed.usage.input_tokens
            : 0,
          outputTokens: typeof parsed.usage.output_tokens === "number"
            ? parsed.usage.output_tokens
            : 0,
          cacheCreationTokens:
            typeof parsed.usage.cache_creation_input_tokens === "number"
              ? parsed.usage.cache_creation_input_tokens
              : 0,
          cacheReadTokens:
            typeof parsed.usage.cache_read_input_tokens === "number"
              ? parsed.usage.cache_read_input_tokens
              : 0,
        };
      }
    } catch {
      // Skip unparseable lines
      continue;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Cost estimation
// ---------------------------------------------------------------------------

/** Model tier name. */
export type ModelTier = "fable" | "opus" | "sonnet" | "haiku";

/**
 * Every tier alias, in descending capability order. The single source of
 * truth for "is this string a tier?" — callers that accept a tier from an
 * untrusted surface (e.g. an idle-task wrapper body, Issue #4010) allowlist
 * against this rather than passing an arbitrary string to `--model`.
 */
export const MODEL_TIERS: readonly ModelTier[] = [
  "fable",
  "opus",
  "sonnet",
  "haiku",
];

/** Type guard: whether `value` is exactly one of the {@link MODEL_TIERS}. */
export function isModelTier(value: string): value is ModelTier {
  return (MODEL_TIERS as readonly string[]).includes(value);
}

/** Minor version at/above which Opus uses the modern (4.5+) reduced pricing. */
const OPUS_MODERN_MIN_MINOR = 5;

/** Major version at/above which Opus can carry the cheaper 5.5 rate. */
const OPUS_5_5_MIN_MAJOR = 5;

/** Minor version at/above which Opus 5 uses the cheaper 5.5 rate. */
const OPUS_5_5_MIN_MINOR = 5;

/** Major version at/above which Fable can carry the cheaper cache-read rate. */
const FABLE_CHEAP_CACHE_MIN_MAJOR = 5;

/** Minor version at/above which Fable 5 uses the cheaper 5.1 cache-read rate. */
const FABLE_CHEAP_CACHE_MIN_MINOR = 1;

/** Major version at/above which Sonnet uses the cheaper Sonnet 5 rate. */
const SONNET_MODERN_MIN_MAJOR = 5;

/** Major version at/above which Haiku can carry the banded 5.5 rate. */
const HAIKU_5_5_MIN_MAJOR = 5;

/** Minor version at/above which Haiku 5 uses the banded 5.5 rate. */
const HAIKU_5_5_MIN_MINOR = 5;

/**
 * Parse the major/minor version of a modern (4 or 5 family) Claude id.
 *
 * Matches `claude-<tier>-<major>` (major 4 or 5) optionally followed by
 * `-<minor>` and/or a release date. A trailing group of 3+ digits is treated
 * as a release date (e.g. `20250514`), not a minor version, so a bare or dated
 * `claude-opus-4` id resolves to minor 0. Extended to the 5-family (Issue
 * #3559) and to the `fable` tier (Issue #747) so future dated ids still
 * resolve rather than dropping to a null cost. Returns null for ids outside
 * the 4/5 families.
 *
 * Exported for `current_models.ts` (Issue #1362), which compares a served id
 * against the tier's current model — the same parse, so it must not be a second
 * copy that can drift from this one.
 *
 * @param model - Lowercased model identifier
 */
export function parseClaudeModernVersion(
  model: string,
): { tier: ModelTier; major: number; minor: number } | null {
  const match = model.match(
    /^claude-(fable|opus|sonnet|haiku)-([45])(?:-(\d+))?/,
  );
  if (!match) return null;
  const tier = match[1] as ModelTier;
  const major = Number(match[2]);
  const group = match[3];
  const minor = group && group.length <= 2 ? Number(group) : 0;
  return { tier, major, minor };
}

/**
 * Look up pricing for a model name.
 *
 * Resolution order (Issue #2389):
 *   1. Bare tier alias (`fable`/`opus`/`sonnet`/`haiku`) → current tier
 *      pricing, so an alias always costs at the latest model of its tier.
 *   2. Claude 4/5 family id → classify by version so future minors
 *      inherit the modern reduced pricing instead of the legacy row.
 *   3. Explicit prefix match for the remaining (legacy 3-x) models.
 *
 * Returns null if no matching pricing is found.
 *
 * @param model - Model identifier or alias (e.g. "opus", "claude-opus-4-8")
 * @returns Model pricing or null
 */
export function lookupModelPricing(model: string): ModelPricing | null {
  const normalised = model.toLowerCase();

  // 1. Bare tier alias → current pricing for that tier.
  const alias = TIER_CURRENT_PRICING.get(normalised);
  if (alias) return alias;

  // 2. Claude 4/5 family — classify by version, so a minor release the table
  //    has never seen is priced by its own generation rather than by whichever
  //    row happens to match its prefix. Opus 5+ and Opus 4.5+ share the modern
  //    reduced rate and only Opus 4.0/4.1 are legacy (Issue #3559); Fable 5.1+
  //    reads cache at a quarter of the Fable 5 rate and Sonnet 5 is cheaper
  //    than the Sonnet 4.x line (Issue #747). Haiku 5.5+ is banded by
  //    prompt size and every earlier Haiku is flat (Issue #3399).
  const parsed = parseClaudeModernVersion(normalised);
  if (parsed) {
    if (parsed.tier === "opus") {
      // Both halves matter: the cheaper 5.5 rate arrived with Opus 5.5, so a
      // `claude-opus-4-5` must not inherit it on minor alone (Issue #2543).
      if (
        parsed.major >= OPUS_5_5_MIN_MAJOR &&
        parsed.minor >= OPUS_5_5_MIN_MINOR
      ) {
        return OPUS_5_5_PRICING;
      }
      const modern = parsed.major >= 5 || parsed.minor >= OPUS_MODERN_MIN_MINOR;
      return modern ? OPUS_PRICING_MODERN : OPUS_PRICING_LEGACY;
    }
    if (parsed.tier === "fable") {
      // Both halves matter: the cheap cache-read rate arrived with 5.1, so a
      // hypothetical `claude-fable-4-1` must not inherit it on minor alone.
      const cheapCache = parsed.major >= FABLE_CHEAP_CACHE_MIN_MAJOR &&
        parsed.minor >= FABLE_CHEAP_CACHE_MIN_MINOR;
      if (parsed.major >= 5 && parsed.minor >= 2) return FABLE_5_2_PRICING;
      return cheapCache ? FABLE_5_1_PRICING : FABLE_5_PRICING;
    }
    if (parsed.tier === "sonnet") {
      if (parsed.major < SONNET_MODERN_MIN_MAJOR) return SONNET_4_PRICING;
      return parsed.minor >= 5 ? SONNET_5_5_PRICING : SONNET_5_PRICING;
    }
    // Both halves matter, as for Opus: the band arrived with Haiku 5.5.
    return parsed.major >= HAIKU_5_5_MIN_MAJOR &&
        parsed.minor >= HAIKU_5_5_MIN_MINOR
      ? HAIKU_5_5_PRICING
      : HAIKU_PRICING;
  }

  // 3. Explicit prefix match for everything else (legacy 3-x models).
  for (const [prefix, pricing] of MODEL_PRICING) {
    if (normalised.startsWith(prefix)) {
      return pricing;
    }
  }
  return null;
}

/** How the token counts handed to a cost estimate were gathered. */
export interface CostEstimateOptions {
  /**
   * `true` when the counts are **one request's**, so its prompt size picks a
   * banded row's band (Issue #3399). Omitted, the counts are taken as run
   * totals, which say nothing about any one request's prompt, and a banded
   * row is costed at its upper band — the conservative choice.
   */
  singleRequest?: boolean;
}

/**
 * Estimate the cost of a set of token counts for a given model.
 *
 * @param usage - Token usage counts
 * @param model - Model identifier for pricing lookup
 * @param options - Whether `usage` is one request's (see {@link CostEstimateOptions})
 * @returns Cost breakdown or null if model pricing is unknown
 */
export function estimateCost(
  usage: TokenUsage,
  model: string,
  options: CostEstimateOptions = {},
): CostBreakdown | null {
  const pricing = lookupModelPricing(model);
  if (!pricing) return null;
  return costFor(usage, pricing, options);
}

/** A cost estimate plus whether it came from a real pricing row. */
export interface BoundedCostEstimate {
  /** The estimated cost. */
  cost: CostBreakdown;
  /** True when the model id matched a pricing row; false when bounded. */
  priced: boolean;
}

/**
 * Estimate cost, falling back to a conservative upper bound (Issue #3870).
 *
 * An unrecognised model id is charged at {@link UNPRICED_UPPER_BOUND_PRICING}
 * rather than dropped, so spend guards over-estimate instead of silently
 * measuring `$0`. Callers use `priced` to surface the substitution — the
 * bounded figure must never be presented as an exact cost.
 *
 * @param usage - Token usage counts
 * @param model - Model identifier for pricing lookup
 * @param options - Whether `usage` is one request's (see {@link CostEstimateOptions})
 * @returns The cost and whether real pricing was found
 */
export function estimateCostWithUpperBound(
  usage: TokenUsage,
  model: string,
  options: CostEstimateOptions = {},
): BoundedCostEstimate {
  const pricing = lookupModelPricing(model);
  return {
    cost: costFor(usage, pricing ?? UNPRICED_UPPER_BOUND_PRICING, options),
    priced: pricing !== null,
  };
}

/**
 * The rates that apply to `usage`: a banded row's lower band when `usage` is
 * one request whose prompt fits it, otherwise the row's own (upper) rates.
 */
function ratesFor(
  usage: TokenUsage,
  pricing: ModelPricing,
  options: CostEstimateOptions,
): ModelPricing | PricingBand {
  const band = pricing.lowerBand;
  if (!band || !options.singleRequest) return pricing;
  const prompt = usage.inputTokens + usage.cacheCreationTokens +
    usage.cacheReadTokens;
  return prompt <= band.maxPromptTokens ? band : pricing;
}

/** Apply a pricing row to a set of token counts. */
function costFor(
  usage: TokenUsage,
  row: ModelPricing,
  options: CostEstimateOptions = {},
): CostBreakdown {
  const pricing = ratesFor(usage, row, options);
  const inputCost = (usage.inputTokens / 1_000_000) * pricing.inputPerMillion;
  const outputCost = (usage.outputTokens / 1_000_000) *
    pricing.outputPerMillion;
  const cacheWriteCost = (usage.cacheCreationTokens / 1_000_000) *
    pricing.cacheWritePerMillion;
  const cacheReadCost = (usage.cacheReadTokens / 1_000_000) *
    pricing.cacheReadPerMillion;

  return {
    inputCost,
    outputCost,
    cacheWriteCost,
    cacheReadCost,
    totalCost: inputCost + outputCost + cacheWriteCost + cacheReadCost,
  };
}
