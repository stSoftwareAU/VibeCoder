# 🧠 Model Selection, Sessions, Prompt Caching & Batching

This page documents how VibeCoder selects Claude models, manages sessions,
optimises costs through prompt caching, and tracks token usage. It also records
why the Anthropic Batch API was evaluated and deliberately **not** wired into
the worker.

See also: [Manager-worker contract](MANAGER-WORKER-CONTRACT.md) for how the
manager hands work to sub-agents across providers.

## Table of Contents

- [Provider Applicability](#provider-applicability) — which behaviours apply
  under `claude`, `codex`, `gemini` and `deepseek`
- [Model Selection](#model-selection)
  - [Phase-Specific Defaults](#phase-specific-defaults)
  - [Model/effort precedence chain](#%EF%B8%8F-modeleffort-precedence-chain)
  - [Advisor and executor split (issue phase)](#advisor-and-executor-split-issue-phase)
  - [Reviewer sub-agents (issue phase)](#reviewer-sub-agents-issue-phase)
  - [Pre-PR verifier (issue phase)](#pre-pr-verifier-issue-phase)
  - [Haiku sub-agent tier (issue phase)](#haiku-sub-agent-tier-issue-phase)
  - [Codex per-phase routing](#-codex-per-phase-routing)
  - [Gemini per-phase routing](#-gemini-per-phase-routing)
  - [DeepSeek per-phase routing](#-deepseek-per-phase-routing)
  - [Model Fallback on Rate Limit](#model-fallback-on-rate-limit)
  - [Two-stage planning self-critique flow](#two-stage-planning-self-critique-flow)
  - [Planning-run stats + degraded-model detection](#planning-run-stats--degraded-model-detection)
  - [Fable-unavailable auto-fallback + self-heal](#fable-unavailable-auto-fallback--self-heal)
  - [Pre-flight Fable reroute](#pre-flight-fable-reroute)
- [Session Management](#session-management)
  - [Per-Repository Session Persistence](#per-repository-session-persistence)
  - [Milestone-Aware Session Branching](#milestone-aware-session-branching)
  - [Session Compaction](#session-compaction)
  - [Session Resume](#session-resume)
  - [Issue Claiming](#issue-claiming)
  - [Heartbeat Tracking](#heartbeat-tracking)
  - [Processing Phases](#processing-phases)
- [Prompt Caching](#prompt-caching)
  - [Layer 1: Prompt Compilation Cache (Disk)](#layer-1-prompt-compilation-cache-disk)
  - [Layer 2: Claude Built-in Prompt Caching](#layer-2-claude-built-in-prompt-caching)
  - [Stable Prefix Ordering](#stable-prefix-ordering)
  - [Cache Hit-Rate Telemetry](#cache-hit-rate-telemetry)
  - [SHA-256 Invalidation](#sha-256-invalidation)
  - [Codebase Map](#codebase-map)
- [Batch API: considered and not wired](#batch-api)
  - [Why it was rejected](#why-it-was-rejected)
  - [When to reopen this decision](#when-to-reopen-this-decision)
  - [What remains in the code](#what-remains-in-the-code)
- [Token Usage & Cost Tracking](#token-usage--cost-tracking)
  - [Estimated API-equivalent cost and lifecycle ledger](#estimated-api-equivalent-cost-and-lifecycle-ledger)
  - [Lifecycle outcomes and gated success](#lifecycle-outcomes-and-gated-success)
  - [Token Extraction](#token-extraction)
  - [Model Pricing](#model-pricing)
  - [Credit Logging](#credit-logging)
  - [Context Window Budget Monitoring](#context-window-budget-monitoring)
- [Token Saving Strategies](#token-saving-strategies)
- [Configuration](#configuration)

---

## Provider Applicability

This page is the **behaviour** reference for whichever coding agent a run uses.
The worker supports four providers — `claude`, `codex`, `gemini` and `deepseek`
— and most of what follows was designed around Claude, so a reader running
`agent_provider: codex` needs to know, behaviour by behaviour, what they still
get. That is what this section is for.

**Legend**

| Symbol | Meaning                                                                |
| ------ | ---------------------------------------------------------------------- |
| ✅     | Applies to that provider as documented                                 |
| ⚠️     | Partly applies — a different mechanism, or only part of the behaviour  |
| ❌     | Does not apply to that provider; the row says what happens instead     |
| ➖     | Not applicable to any provider (the behaviour is not wired for anyone) |

`deepseek` is the one entry a reader cannot infer from its id: DeepSeek ships no
CLI of its own, so the provider is the **Anthropic CLI pointed at DeepSeek's
Anthropic-compatible endpoint** (`https://api.deepseek.com/anthropic`). That
single fact explains most of its column — why its credential is a DeepSeek key
and not an Anthropic one, why Anthropic's own credentials are _withheld_ from
its child environment even though the binary is Anthropic's, why its command is
`deepseek` rather than `claude`, and why the CLI-shaped behaviours below
(`--system-prompt`, `--session-id`, `stream-json` usage) apply to it while the
Anthropic-_service_ behaviours (the Fable tier, the tier ladder, server-side
prompt caching, Claude pricing) do not.

For **how to select** a provider (the `agent_provider` / `agent_providers` keys,
credentials, the container image), see
[Choose your coding agent (README)](../README.md#-choose-your-coding-agent),
[Configuration Reference](CONFIGURATION.md#-configuration-defaults) and
[Container Image — the coding-agent provider layer](CONTAINER.md#the-coding-agent-provider-layer);
this page does not repeat them.

Every behaviour section below — every `##` and `###` heading outside this one —
also carries a one-line `> **Applies to:** …` marker, so a reader who lands
mid-document on an anchor is never misled.
`worker/deno/tests/docs_provider_matrix_test.ts` asserts that the markers and
this matrix stay complete: registering a further provider, or adding a section
without a marker, fails `deno test`.

### Matrix

| Behaviour                                                                                                 | `claude` | `codex` | `gemini` | `deepseek` | What the non-applying providers do instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------- | :------: | :-----: | :------: | :--------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[Model Selection](#model-selection)**                                                                   |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Each routes phases through its own table; effort exists on Claude and Codex only, and the Fable tier, its ladder and the degraded-model machinery are Claude's                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [Phase-Specific Defaults](#phase-specific-defaults)                                                       |    ✅    |   ❌    |    ❌    |     ❌     | `CODEX_` / `GEMINI_` / `DEEPSEEK_PHASE_MODEL_DEFAULTS` cover the same phase keys with their own model ids                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [Design note — effort-first vs tier-first](#design-note--effort-first-vs-tier-first)                      |    ✅    |   ⚠️    |    ❌    |     ❌     | Codex has four effort levels (no `xhigh`/`max`); neither the Gemini CLI nor DeepSeek's endpoint has an effort control, so both vary tier alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [Per-phase decision log](#per-phase-decision-log)                                                         |    ✅    |   ❌    |    ❌    |     ❌     | The decisions are Claude tier/price ones; the other tables copy the shape (top/base/cheap), not the rows — DeepSeek copies it without a cheap rung                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [Model/effort precedence chain](#%EF%B8%8F-modeleffort-precedence-chain)                                  |    ✅    |   ✅    |    ⚠️    |     ⚠️     | The same six steps run from `phase_routing.ts` under `CODEX_*` / `GEMINI_*` / `DEEPSEEK_*` keys; Gemini and DeepSeek have model keys only                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [Advisor and executor split (issue phase)](#advisor-and-executor-split-issue-phase)                       |    ✅    |   ❌    |    ❌    |     ❌     | The split is built from the Claude CLI's `--agents` definitions: `codex` and `gemini` never build the arguments, and `deepseek` strips them and warns. A native `issue` run carrying these definitions under `codex`, `gemini` or `deepseek` is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or has them stripped with a warning before spawn otherwise (Issue #4109). When the provider is a repository pin, the run is stripped and kept (Issue #4346). The runner's refusal (Issue #4010) is only a backstop.                                       |
| [Reviewer sub-agents (issue phase)](#reviewer-sub-agents-issue-phase)                                     |    ✅    |   ❌    |    ❌    |     ❌     | The reviewers are Claude CLI `--agents` definitions: `codex` and `gemini` never build the argument, and `deepseek` strips it and warns. A native `issue` run carrying these definitions under `codex`, `gemini` or `deepseek` is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or has them stripped with a warning before spawn otherwise (Issue #4109). When the provider is a repository pin, the run is stripped and kept (Issue #4346). The runner's refusal (Issue #4010) is only a backstop. The spawn caps are Claude Code environment variables |
| [Pre-PR verifier (issue phase)](#pre-pr-verifier-issue-phase)                                             |    ✅    |   ❌    |    ❌    |     ❌     | The verifier is one extra pass through the Claude runner with the `issue` phase's model; it is not a `--agents` definition, and the `claude` provider is the one that runs it                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [Haiku sub-agent tier (issue phase)](#haiku-sub-agent-tier-issue-phase)                                   |    ✅    |   ❌    |    ❌    |     ❌     | The tier picks the model of Claude CLI `--agents` definitions (executor, Standards reviewer, explorer): `codex` and `gemini` never build the argument, and `deepseek` strips it and warns. A native `issue` run carrying these definitions under `codex`, `gemini` or `deepseek` is rerouted to Claude when `claude` is enabled and the health gate has not moved the run to a fallback provider, or has them stripped with a warning before spawn otherwise (Issue #4109). When the provider is a repository pin, the run is stripped and kept (Issue #4346). The runner's refusal (Issue #4010) is only a backstop.   |
| [Codex per-phase routing](#-codex-per-phase-routing)                                                      |    ❌    |   ✅    |    ❌    |     ❌     | Claude uses the precedence chain; Gemini and DeepSeek use their own sections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [Gemini per-phase routing](#-gemini-per-phase-routing)                                                    |    ❌    |   ❌    |    ✅    |     ❌     | Claude uses the precedence chain; Codex and DeepSeek use their own sections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [DeepSeek per-phase routing](#-deepseek-per-phase-routing)                                                |    ❌    |   ❌    |    ❌    |     ✅     | Claude uses the precedence chain; Codex and Gemini use their own sections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [Model Fallback on Rate Limit](#model-fallback-on-rate-limit)                                             |    ✅    |   ❌    |    ❌    |     ❌     | No `cheaperModel()` ladder: the attempt returns `no-ladder-for-provider` and warns once, naming the provider (#365). `deepseek-flash` is a different model, not a cheaper rung of `deepseek-v4-pro`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [Two-stage planning self-critique flow](#two-stage-planning-self-critique-flow)                           |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Planning-run stats + degraded-model detection](#planning-run-stats--degraded-model-detection)            |    ✅    |   ⚠️    |    ⚠️    |     ✅     | The comment still posts, and the expected model comes from the invocation's _own_ provider routing ([#441](https://github.com/stSoftwareAU/VibeCoder/issues/441)), so DeepSeek is judged `deepseek-v4-pro` vs `deepseek-v4-pro`. Codex and Gemini expose no served model, so the verdict stays `❓ unknown`                                                                                                                                                                                                                                                                                                             |
| [Session ID — a UUID (Issue #204)](#session-id--a-uuid-issue-204)                                         |    ✅    |   ❌    |    ✅    |     ✅     | Codex names its own sessions; the worker supplies no id. Gemini and DeepSeek take the worker-generated id (Gemini through `--session-id`, DeepSeek because it runs the same CLI)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [Fable-unavailable auto-fallback + self-heal](#fable-unavailable-auto-fallback--self-heal)                |    ✅    |   ❌    |    ❌    |     ❌     | No Fable tier exists for them; the probe run on their CLI fails and is read optimistically as `available`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [Pre-flight Fable reroute](#pre-flight-fable-reroute)                                                     |    ✅    |   ❌    |    ❌    |     ❌     | Nothing to reroute, and the chokepoint is **gated off** for them (#398): their invocations keep their own routing, are never flagged degraded, and the skipped reroute is logged once per provider. The gate matters most for DeepSeek, whose Anthropic CLI would accept `--model opus` and fail at the endpoint ([#417](https://github.com/stSoftwareAU/VibeCoder/issues/417))                                                                                                                                                                                                                                         |
| **[Session Management](#session-management)**                                                             |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | The store holds `.claude/` only, so Codex's and Gemini's CLI state lives in their own home directories; DeepSeek writes that same `.claude/`, on its own `CLAUDE_CONFIG_DIR`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [Per-Repository Session Persistence](#per-repository-session-persistence)                                 |    ✅    |   ❌    |    ❌    |     ✅     | Nothing of Codex's or Gemini's is saved or restored per repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| [Session Persistence Allowlist](#session-persistence-allowlist)                                           |    ✅    |   ❌    |    ❌    |     ✅     | Nothing of Codex's or Gemini's is copied, so there is nothing to filter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [Milestone-Aware Session Branching](#milestone-aware-session-branching)                                   |    ✅    |   ❌    |    ❌    |     ✅     | One CLI state per container for Codex and Gemini — no milestone branch, no copy-on-first-use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [Session Compaction](#session-compaction)                                                                 |    ✅    |   ❌    |    ❌    |     ✅     | Codex's and Gemini's state is outside `.claude-sessions/` and is bounded only by the container's lifetime                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [Session Resume](#session-resume)                                                                         |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Different mechanism: Codex captures the CLI thread and resumes with `codex exec resume <SESSION_ID>` (never `--last`). Gemini starts under the worker-generated `--session-id <uuid>` and resumes with `--resume <id>` once it reported that id (never `latest`). DeepSeek takes Claude's `--session-id` / `--resume <id>`, but out of its own `CLAUDE_CONFIG_DIR`, so the two transcripts never cross                                                                                                                                                                                                                  |
| [Issue Claiming](#issue-claiming)                                                                         |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Heartbeat Tracking](#heartbeat-tracking)                                                                 |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Processing Phases](#processing-phases)                                                                   |    ✅    |   ⚠️    |    ⚠️    |     ✅     | The pipeline is shared; for Codex and Gemini the system prompt is folded into one prompt string and no `.claude/` session is restored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **[Prompt Caching](#prompt-caching)**                                                                     |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Layer 1 applies to everyone; Layer 2 is Anthropic's service, so a third-party endpoint does not earn it either                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [Layer 1: Prompt Compilation Cache (Disk)](#layer-1-prompt-compilation-cache-disk)                        |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Layer 2: Claude Built-in Prompt Caching](#layer-2-claude-built-in-prompt-caching)                        |    ✅    |   ❌    |    ❌    |     ⚠️     | Codex and Gemini have no `--system-prompt` channel, so `composeAgentPrompt` folds it in. DeepSeek does carry the channel, but the 70–90% saving is Anthropic's server-side cache, which its endpoint neither promises nor reports                                                                                                                                                                                                                                                                                                                                                                                       |
| [Stable Prefix Ordering](#stable-prefix-ordering)                                                         |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | The prompt is still ordered and volatility is still warned about, but no non-Anthropic prefix cache rewards it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [Cache Hit-Rate Telemetry](#cache-hit-rate-telemetry)                                                     |    ✅    |   ❌    |    ❌    |     ⚠️     | Codex reports cached input tokens, but they are not Anthropic's prefix cache, so no Anthropic hit rate is logged. Gemini's usage parses since [#1938](https://github.com/stSoftwareAU/VibeCoder/issues/1938), but it reports a context-cache read count only — no Anthropic prefix cache and no write counter — so no Anthropic hit rate is logged for it either. DeepSeek's usage block parses, but the read/write counts are Anthropic-cache fields, so the rate covers only what its endpoint populates                                                                                                              |
| [SHA-256 Invalidation](#sha-256-invalidation)                                                             |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [Codebase Map](#codebase-map)                                                                             |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **[Batch API](#batch-api)**                                                                               |    ➖    |   ➖    |    ➖    |     ➖     | Not wired for any provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [Why it was rejected](#why-it-was-rejected)                                                               |    ➖    |   ➖    |    ➖    |     ➖     | No tool loop, metered key and bounded-run mismatches are the worker's, not a vendor's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| [When to reopen this decision](#when-to-reopen-this-decision)                                             |    ➖    |   ➖    |    ➖    |     ➖     | Reopen only for a no-tool, 24h-tolerant workload on a metered key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [What remains in the code](#what-remains-in-the-code)                                                     |    ➖    |   ➖    |    ➖    |     ➖     | Nothing — the helpers and `batch-api` command were deleted (#5855)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **[Token Usage & Cost Tracking](#token-usage--cost-tracking)**                                            |    ✅    |   ✅    |    ✅    |     ✅     | Logged with a `provider` id. Codex and DeepSeek usage parses and is priced from the id's own row at the vendor's API-equivalent list price. Gemini's usage now decodes too ([#1938](https://github.com/stSoftwareAU/VibeCoder/issues/1938)), and its ids carry the same API-equivalent rows                                                                                                                                                                                                                                                                                                                             |
| [Estimated API-equivalent cost and lifecycle ledger](#estimated-api-equivalent-cost-and-lifecycle-ledger) |    ✅    |   ✅    |    ✅    |     ✅     | Shared schema and token-pricing estimate; missing usage or pricing remains explicitly unknown for every provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| [Lifecycle outcomes and gated success](#lifecycle-outcomes-and-gated-success)                             |    ✅    |   ✅    |    ✅    |     ✅     | Shared PR observations and classifier; success requires the same pre-merge quality and review evidence regardless of provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| [Token Extraction](#token-extraction)                                                                     |    ✅    |   ✅    |    ✅    |     ✅     | Codex usage is decoded from `turn.completed` / `token_count` (#1701). Gemini usage is decoded from its terminal `result` event's `stats.models` (#1938); a run that reports none is still warned about once, flagged `usageUnknown`, never zero (#366). DeepSeek emits the Claude CLI's `stream-json`, which the shared extractor reads                                                                                                                                                                                                                                                                                 |
| [Model Pricing](#model-pricing)                                                                           |    ✅    |   ✅    |    ✅    |     ✅     | Claude rows are the rate Anthropic bills. The eight routable Codex/Gemini/DeepSeek ids carry **API-equivalent** rows — the vendor's API list price for the same tokens — never a bill, because those providers run on a fixed-price subscription — and the run-stats sub-bullet says `(API-equivalent)` so the basis travels with the figure. An id outside the table is still charged at the upper bound and named in `unpricedModels`                                                                                                                                                                                 |
| [Credit Logging](#credit-logging)                                                                         |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | The entry is written and names the provider; Codex token fields are measured when the CLI reports them, else `usageUnknown`; cost comes from the model id's own row — API-equivalent for a non-Claude id — and is an upper bound only when the id has no row at all                                                                                                                                                                                                                                                                                                                                                     |
| [Context Window Budget Monitoring](#context-window-budget-monitoring)                                     |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Codex GPT-5 ids use a 400k `MODEL_CONTEXT_WINDOWS` row; Gemini (and unrecognised ids) still fall back to the 200,000-token default ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **[Token Saving Strategies](#token-saving-strategies)**                                                   |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Prompt-level strategies apply to everyone; the session-store ones reach DeepSeek but not Codex or Gemini, and the Anthropic-cache ones are Claude's alone                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [1. Prompt Caching (Two-Layer)](#1-prompt-caching-two-layer)                                              |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Layer 1 only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [2. Session Persistence](#2-session-persistence)                                                          |    ✅    |   ❌    |    ❌    |     ✅     | No per-repo state is stored for Codex or Gemini                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| [3. Session Resume](#3-session-resume)                                                                    |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Codex resumes the captured per-issue thread (`exec resume <SESSION_ID>`); Gemini starts under the worker-generated `--session-id <uuid>` and resumes that id with `--resume <id>` (per issue, never `latest`); DeepSeek resumes a worker-named one from its own config directory                                                                                                                                                                                                                                                                                                                                        |
| [4. Session Compaction](#4-session-compaction)                                                            |    ✅    |   ❌    |    ❌    |     ✅     | No Codex or Gemini store to compact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [5. Verbosity Configuration](#5-verbosity-configuration)                                                  |    ✅    |   ✅    |    ✅    |     ✅     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [6. Batch API (considered, not wired)](#6-batch-api-considered-not-wired)                                 |    ➖    |   ➖    |    ➖    |     ➖     | No provider submits batch work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| [7. Context Budget Monitoring](#7-context-budget-monitoring)                                              |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | Runs; Codex GPT-5 ids are measured against a 400k window, other non-Claude ids against the default ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| [8. Effort-First Routing by Phase](#8-effort-first-routing-by-phase)                                      |    ✅    |   ✅    |    ❌    |     ❌     | Codex varies its own four effort levels; Gemini and DeepSeek have no effort lever, so both vary tier alone and warn once per phase                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **[Configuration](#configuration)**                                                                       |    ✅    |   ⚠️    |    ⚠️    |     ⚠️     | `codex_*` / `gemini_*` / `deepseek_*` keys instead; the session-store keys are Claude's and DeepSeek's. Any provider can be pinned per repository via `repo_config.<repo>.agent_provider` (Issue #2048)                                                                                                                                                                                                                                                                                                                                                                                                                 |

**Gaps with a fix issue.** #363 (Codex phase routing), #364 (Gemini phase
routing), #365 (provider-aware rate-limit fallback), #366 (provider token usage
recorded UNKNOWN, never zero) and
[#398](https://github.com/stSoftwareAU/VibeCoder/issues/398) (provider-gated
pre-flight Fable reroute) have **landed** — every row above describes the
post-fix behaviour.

---

## Model Selection

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — all
> four route each phase to a model through their own tables, but only Claude and
> Codex carry a reasoning-effort lever, and the Fable tier, its rate-limit
> ladder and the degraded-model machinery below are Claude's alone. DeepSeek
> routes every phase through `DEEPSEEK_PHASE_MODEL_DEFAULTS` and carries no
> effort lever at all, because its endpoint implements none.

Labels choose work phases, and one shared `PHASE_MODEL_TIERS` policy maps those
phases to provider-independent `best`, `standard` or `fast` tiers. Planning,
questions, refinement, revision and Quorum use `best`; implementation and
reactive fixes use `standard`; spelling, summaries and health use `fast`. Only
the provider's tier catalogue contains concrete model names. One Claude
exception (Issue #5081): the `issue` manager is pinned to Opus above Claude's
Sonnet `standard` tier, and keeps that pin when an operator regenerates the tier
map, unless `phase_model_tiers` names `issue` itself.

Operators can change that policy once in `.config.json`:

```json
{
  "phase_model_tiers": { "issue": "best" },
  "provider_model_tiers": {
    "claude": { "best": "opus", "standard": "sonnet", "fast": "haiku" },
    "codex": {
      "best": "gpt-6-astra",
      "standard": "gpt-6.1-sol",
      "fast": "gpt-6-luna"
    }
  }
}
```

The Codex ids above are an example for an account whose model catalogue offers
them; verify access with a live turn. Unspecified tiers keep the built-in model
ids. Existing explicit provider phase overrides, per-repo settings and phase
environment overrides retain precedence over the shared tier policy. Invalid
tier names, phases, providers and empty model ids fail at configuration load.

VibeCoder uses **effort-first cost routing**: the worker varies **effort**
(`max`/`xhigh`/`high`/`medium`/`low`) as the _primary_ cost lever rather than
switching model families per phase. Model tier is the _secondary_ lever, and
since Issue #2560 it is applied at the cheap extreme only: the three trivial
phases stay on **Haiku**, the three reactive fixes (`ci_fix`, `pr_feedback`,
`quality_fix`, Issue #2812) and the `issue` manager (Issue #3473) run on
**Sonnet**, with the `issue` run's executors on Haiku, and the planning-shaped
phases run on **Opus**. The **eight planning-shaped phases** (`planning`,
`grill_me`, `refinement`, `revision`, `question`, `clarification`, `quorum`,
`quorum_judge`) are marked out by `high` effort — wherever the Vibe Coder
interprets the user's words into an implementable state, a better result
compounds downstream. They ran on the **Fable** tier until Opus 5.5 matched it
on plan quality at roughly half the price; Fable stays one per-phase override
away (`CLAUDE_MODEL_PLANNING=fable` and friends). The worker passes tier
_aliases_ (`fable`, `opus`, `haiku`) to the Claude CLI, which resolves each to
the latest model of that tier; combined with the CLI minimum-version floor, the
tiers stay current with no per-release config change. See
[Fable 5.1 — the current top tier](#fable-51--the-current-top-tier-issue-747)
for the Fable tier an override reaches.

### Phase-Specific Defaults

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — this
> table is `PHASE_MODEL_DEFAULTS`/`PHASE_EFFORT_DEFAULTS`, Claude tiers only;
> Codex and Gemini route the same phase keys through their own tables in
> [Codex per-phase routing](#-codex-per-phase-routing) and
> [Gemini per-phase routing](#-gemini-per-phase-routing). DeepSeek does the same
> through `DEEPSEEK_PHASE_MODEL_DEFAULTS` — see
> [DeepSeek per-phase routing](#-deepseek-per-phase-routing).

Each phase has a hardcoded default model **and** a default effort level. The
guiding rule: **wherever the Vibe Coder interprets the user's words into an
implementable state, use the highest model available.** That names eight
_planning-shaped_ phases — `planning`, `grill_me`, `refinement`, `revision`,
`question`, `clarification`, and the two Quorum phases `quorum` and
`quorum_judge` — each of which defaults to the top tier (**Fable 5.2** since
Issue #5081; Opus from Issue #2560 until then) at `high` effort. They are
_Fable-preferring_: when Fable is unavailable the phase reroutes to **Opus at
`max` effort**, and the run is recorded degraded (see
[Fable-unavailable auto-fallback + self-heal](#fable-unavailable-auto-fallback--self-heal)).

| Phase                  | Model  | Effort | When pinned to Fable and Fable is unavailable                                                         |
| ---------------------- | ------ | ------ | ----------------------------------------------------------------------------------------------------- |
| planning               | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| grill_me               | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| refinement             | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| revision               | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| question               | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| clarification          | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| quorum                 | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| quorum_judge           | Fable  | high   | Opus @ max, recorded degraded                                                                         |
| issue (implementation) | Opus   | high   | unchanged — Opus manager over Sonnet executors since Issue #5081 (Sonnet over Haiku from Issue #3473) |
| ci_fix                 | Sonnet | high   | unchanged — Sonnet since Issue #2812                                                                  |
| pr_feedback            | Sonnet | high   | unchanged — Sonnet since Issue #2812                                                                  |
| quality_fix            | Sonnet | high   | unchanged — Sonnet since Issue #2812                                                                  |
| merge_conflict         | Sonnet | high   | unchanged — the engineer resolving the merge, same tier as the reactive code phases (Issue #4174)     |
| spelling_fix           | Haiku  | low    | unchanged                                                                                             |
| summarise              | Haiku  | low    | unchanged (large-input escalation still applies if pinned to a Haiku 4.x id)                          |
| health                 | Haiku  | low    | unchanged — runs the Fable probe only while a phase routes to Fable                                   |
| compaction             | Haiku  | low    | unchanged — a summarising turn, same tier as summarise (Issue #4174)                                  |

These defaults are defined in `PHASE_MODEL_DEFAULTS` and `PHASE_EFFORT_DEFAULTS`
in
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts);
`worker/deno/tests/model_routing_docs_test.ts` keeps this table in step with
them.

> **Note — the two Quorum phases.** `quorum` and `quorum_judge` are
> Fable-preferring like the other six, so the pre-flight reroute below applies
> to them. Because one plan-off is three invocations across both phases, the
> orchestrator carries each invocation's served-model observation on its result
> and `quorum_run_stats.ts` reports the **round** — one `degraded-model` label
> and one `## Quorum run model stats` comment covering all three invocations,
> not one per agent. A healthy plan-off stays quiet: the result comment it
> already posts is the round's output.

### Design note — effort-first vs tier-first

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ❌ · `deepseek` ❌ — Codex
> applies the same effort-first design over its own four reasoning-effort levels
> (no `xhigh`/`max`); the Gemini CLI has no effort option at all, so its routing
> varies tier only and a resolved effort is warned about rather than applied.
> DeepSeek is the Gemini case with one rung fewer: no effort control on its
> endpoint, and two model tiers rather than three.

Earlier routing was **tier-first**: each phase was assigned a different model
family (Opus / Sonnet / Haiku) and effort was a secondary tweak. Two changes
made that model worth revisiting:

- **A single model spans the full effort range.** Opus 4.8 supports
  `max`/`xhigh`/`high`/`medium`/`low`, so one tier can express the whole
  complexity spectrum via effort alone.
- **The Opus↔Sonnet price gap shrank to ~1.7×** ($5 vs $3 per Mtok input, the
  rates when this decision was taken; the gap is now **2×** — Opus 5.5 at $4/$20
  against Sonnet 5.5 at $2/$10 — see [Model Pricing](#model-pricing)). At that
  gap, routing reactive phases to Sonnet saves little, while maintaining two
  model families with different behaviours costs clarity.

**Decision: adopt effort-first, with tier as a secondary lever at both
extremes.**

- The substantive and the reactive-fix phases were differentiated by **effort**
  (`high` → implementation, `medium` → the reactive fixes `ci_fix`,
  `pr_feedback`, `quality_fix`) on **Opus**. This gave one quality bar with a
  tunable depth dial and sidestepped the Opus alias→pricing mismatch fixed in.
  **Since Issue #2812 the three reactive fixes run on Sonnet at `high`**: with
  the gap back at 2×, Sonnet 5.5 at `high` costs about half of Opus while
  keeping reasoning depth on the hard CI and review cases. Implementation
  (`issue`) stayed on Opus at `high`, as an advisor over Sonnet executors (see
  [Advisor and executor split](#advisor-and-executor-split-issue-phase)), until
  the owner's decision on Issue #3473 moved it to a Sonnet manager over Haiku
  executors (see the decision log below). The change is measured with the
  [before/after check](#default-on-decision-criteria) and reverted per phase if
  it regresses.
- The planning-shaped phases ran on the **Fable 5** tier above Opus ( extended
  from two phases at `max` effort to six phases at `high` effort by ). A better
  result compounds across every downstream sub-issue or run, so the ~2× Fable
  premium was spent only on these phases — see the and decision-log rows below.
  **Since Issue #2560 they run on Opus 5.5 at `high`**: it matches Fable 5.1 on
  plan quality at roughly half the price, so the tier lever now applies at the
  cheap extreme only and effort alone marks these phases out.
  `CLAUDE_MODEL_PLANNING=fable` (and the matching per-phase variables) is the
  rollback.
- The three trivial phases (**spelling_fix**, **summarise**, **health**) stay on
  **Haiku**. The Opus↔Haiku gap is still ~5×; these tasks are mechanical;
  `summarise` in particular is fed the largest inputs, so the cheaper tier
  matters most there. Since Haiku 5.5 (Issue #3400) the `haiku` alias itself has
  a 1M-token window — the same as Sonnet — so the large-input escalation
  ([`phase_model_escalation.ts`](../worker/deno/lib/phase_model_escalation.ts),
  ) no longer lifts it; it still escalates a phase pinned to a Haiku 4.x id
  (e.g. `claude-haiku-4-5`) or an unrecognised model whenever an input would
  otherwise truncate against the 200k window.

Tier remains fully tunable through the override chain below, so an operator can
pin any phase to a different tier without code changes.

### Per-phase decision log

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — the
> log records the Claude tier/effort decisions and the prices behind them; the
> Codex and Gemini tables mirror its _shape_ (top / base / cheap tier per phase)
> with their own model ids, re-pinned through configuration rather than through
> this log. DeepSeek's table copies the shape too — `deepseek-v4-pro` over
> `deepseek-flash`, with no cheap rung to copy.

asked, after the Opus↔Sonnet premium collapsed from ~5× to ~1.7×, whether the
phases previously parked on Sonnet for cost should move to **Opus at low
effort** instead, and whether `refinement` / `clarification` / `question` should
drop from Sonnet to Haiku now that Haiku 4.5 is far stronger than the 3.5-Haiku
those defaults were tuned for. The effort-first consolidation in answered both
questions — this log records the per-candidate-phase decision so the rationale
is explicit alongside the defaults.

| Candidate phase | Before (pre-)   | Proposal in      | Decision (post-)                                             | Why                                                                                                                                                                                                                                                                                       |
| --------------- | --------------- | ---------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci_fix`        | sonnet + medium | opus + low       | **opus + medium** (superseded by Issue #2812: sonnet + high) | Reactive but not trivial — CI failures cover the full diagnostic spectrum (flaky tests, build breaks, lint regressions). Raising tier without dropping effort keeps quality on the harder cases; an effort downgrade to `low` would have lost reasoning depth right when it matters most. |
| `pr_feedback`   | sonnet + medium | opus + low       | **opus + medium** (superseded by Issue #2812: sonnet + high) | Reviewer feedback often demands non-trivial rework (re-architecting a function, tightening a contract). Same logic as `ci_fix` — preserve effort, raise tier.                                                                                                                             |
| `quality_fix`   | sonnet + medium | opus + low       | **opus + medium** (superseded by Issue #2812: sonnet + high) | Quality-gate fixes are structured but range from one-line typos to multi-file lint refactors. Effort at `medium` is the right floor; `low` regresses on the hard end.                                                                                                                     |
| `refinement`    | sonnet + medium | haiku (evaluate) | **opus + medium**                                            | Demoting to Haiku was tempting on price, but refinement rewords titles/descriptions that drive every downstream decision — quality dominates. Effort-first routing lets `refinement` share the reactive-phase dial and the operator can override to Haiku per-repo if they want.          |
| `clarification` | sonnet + medium | haiku (evaluate) | **opus + medium**                                            | Same reasoning as `refinement`. Clarification feeds straight into the planning/issue phases; a poor clarification is paid for many times over.                                                                                                                                            |
| `question`      | sonnet + medium | haiku (evaluate) | **opus + medium**                                            | Codebase questions are open-ended and often span multiple files. Keeping a reasoning-heavy tier is cheap insurance against a wrong answer that wastes the asker's time.                                                                                                                   |

The decision is _consolidate-and-tune-effort_ rather than _split-and-tune-tier_:
one quality bar (Opus) with a tunable depth dial (effort), instead of two model
families that drift apart in behaviour. Any operator who wants to push a
specific phase down — e.g. `clarification` to Haiku on a low-stakes repo — can
do so with a one-line override in `phase_model_overrides` without touching code.

**Superseded for the reactive fixes (Issue #2812).** Sonnet 5.5 (`$2/$10`)
reopened the gap with Opus 5.5 (`$4/$20`) to 2×, so the three reactive rows
above now resolve to **sonnet + high**: the tier comes down and effort goes up
to keep reasoning depth on the hard end the table was worried about. Revert a
phase with `CLAUDE_MODEL_CI_FIX=opus` and `CLAUDE_EFFORT_CI_FIX=medium` (or the
`phase_model_overrides` / `phase_effort_overrides` entries; likewise
`PR_FEEDBACK` and `QUALITY_FIX`) if the
[before/after check](#default-on-decision-criteria) shows it regressed.

**`issue` phase (Issue #2812).** The planner stays **opus + high**, but
`issue_executor_split` and `issue_reviewer_agents` now default to `true`: Opus
plans while Sonnet executors implement at `medium` and Sonnet reviewers check
the diff, because the 2× price gap makes those tokens the cheapest to move. Set
either key `false` to revert it on the same before/after evidence.

**`issue` sub-agents on Haiku 5.5 (Issue #3385).** Haiku 5.5 costs a quarter of
Sonnet 5.5's rates above 100k prompt tokens and a twentieth below, which
reopened the question of moving the `issue`-phase executors and Standards
reviewer down a tier. Decision: **Sonnet stays the default**. Haiku is an opt-in
trial behind `issue_sub_agent_tier: "haiku"` — executors on `haiku` at `high`,
the Standards reviewer on `haiku` at `medium`, plus a read-only explorer, with
the Spec reviewer kept on `sonnet` — and it becomes the default only if it
passes the [trial decision rule](#haiku-sub-agent-tier-trial). The advisor and
every other phase are unchanged.

**`issue` manager on Sonnet, sub-agents on Haiku (Issue #3473, owner decision,
2026-10-16).** The owner made both the defaults without waiting for the trial
rule: `DEFAULT_CLAUDE_MODEL_ISSUE` is `sonnet` (at `high`) and
`issue_sub_agent_tier` defaults to `"haiku"`. The PR reviewer was on Opus when
this was decided; since the owner policy of 2026-11-12 (Issue #5081) the
review-fleet-prs round runs `claude-fable-5-2` at `high` (see the role-model
table below). An Opus manager cost about as much as a whole pre-split solo Opus
run, so the subscription ran out and the fleet fell back to DeepSeek, which the
owner judges worse than Haiku; the Opus review was what kept merged quality
high. Restore either half with `phase_model_overrides.issue: "opus"` or
`issue_sub_agent_tier: "sonnet"`. The trial's figures are still collected and
compared against the merged-quality signals.

#### Fable 5 for top-tier phases

Once Fable 5 (`claude-fable-5`, the tier above Opus —) and its fallback plumbing
landed, the per-phase routing gained a _top_ tier as well as the existing Haiku
floor. The effort-first design is unchanged; tier becomes a second lever spent
only where plan quality compounds.

| Phase            | Before                                                         | Decision                    | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planning`       | opus + max                                                     | **fable + max**             | The best plan is the highest-leverage spend — a planning error cascades into every sub-issue. Fable is ~2× Opus pricing ($10/$50 vs $5/$25 per MTok), but the spend is confined to this one phase.                                                                                                                                                                                                                                                                     |
| `grill_me`       | _(no entry — silently rode the global fallbacks, opus + high)_ | **fable + max**             | Same plan-quality argument: requirements interrogation shapes everything after it. Now has explicit `PHASE_MODEL_DEFAULTS` / `PHASE_EFFORT_DEFAULTS` entries instead of depending on the global fallback.                                                                                                                                                                                                                                                              |
| `issue` (coding) | opus + high                                                    | **opus + high (unchanged)** | The `xhigh` effort level is now plumbed in — the worker recognises `low`/`medium`/`high`/`xhigh`/`max` and an operator can set `opus + xhigh` via `phase_effort_overrides` today. The **default** stays `high`: deliberately landed the vocabulary without changing any per-phase default; the `opus + xhigh` (or `fable + xhigh`) default bump is now tracked in the Opus 5 effort-sweep sub-issue, to be decided on measured runs rather than deferred indefinitely. |

> **Routing fix.** The coding run now passes `phase: "issue"` to
> `runClaudeWithRetry`, and `PHASE_MODEL_DEFAULTS` gained an explicit `issue`
> entry (`DEFAULT_CLAUDE_MODEL_ISSUE = opus`). Previously the implementation
> phase passed no `phase`, so model/effort resolution skipped every
> phase-specific level: the model fell through to the CLI default and the
> `issue` operator escape hatches (`CLAUDE_MODEL_ISSUE`,
> `phase_model_overrides.issue`, `CLAUDE_EFFORT_ISSUE`,
> `phase_effort_overrides.issue`) were inert. The documented `opus + high`
> routing above is now what the code actually does, and the escape hatches take
> effect.

The reactive phases (`refinement`, `revision`, `ci_fix`, `pr_feedback`,
`quality_fix`, `question`, `clarification`) and the trivial phases
(`spelling_fix`, `summarise`, `health`) were left **unchanged** by — their cost
profile did not justify the top tier at that time. (later promoted `refinement`,
`revision`, `question`, and `clarification` to Fable — see the
[decision-log row](#planning-shaped-phases-promoted-to-fable) below.)

**Rate-limit fallback.** A fable phase that exhausts its rate-limit retries
degrades to **opus** (then `sonnet` → `haiku`) via `MODEL_FALLBACK_MAP`
(`fable → opus`), so a rate-limited planning or grill-me run never fails — it
runs at the next tier down. This is covered by the routing-level fallback tests
in `model_fallback_test.ts`.

#### Planning-shaped phases promoted to Fable

applied one guiding rule — _wherever the Vibe Coder interprets the user's words
into an implementable state, use the highest model available_ — and found the
four **reactive** planning-shaped phases share the same plan-quality profile as
`planning` and `grill_me`. They were promoted to the Fable 5 top tier, and the
two original top-tier phases had their effort re-set from `max` to `high` (the
`max` spend now lands on the Opus fallback when Fable is unavailable). This
**supersedes** the corresponding `opus + medium` rows in the log above.

| Phase           | Before        | Decision         | Why                                                                                                                                  |
| --------------- | ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `refinement`    | opus + medium | **fable + high** | Rewords the issue title/description into an implementable state — the same plan-quality argument as planning.                        |
| `revision`      | opus + medium | **fable + high** | Rewrites a PR from review feedback into the intended change — interprets the reviewer's words.                                       |
| `question`      | opus + medium | **fable + high** | Codebase answers are open-ended interpretation of the asker's intent.                                                                |
| `clarification` | opus + medium | **fable + high** | Runs on **every** `work-on` pickup, so every issue run now makes a Fable call (or its degraded Opus fallback) before implementation. |
| `planning`      | fable + max   | **fable + high** | Effort re-set from `max` to `high`; `max` is now where the Opus fallback is spent when Fable is unavailable.                         |
| `grill_me`      | fable + max   | **fable + high** | Same effort re-set as planning.                                                                                                      |

All eight phases share the pre-flight Fable probe described in
[Fable-unavailable auto-fallback + self-heal](#fable-unavailable-auto-fallback--self-heal),
and — since — the degraded-model recording described in
[Fable-unavailable auto-fallback + self-heal](#fable-unavailable-auto-fallback--self-heal)
and [Pre-flight Fable reroute](#pre-flight-fable-reroute).

### 🎚️ Model/effort precedence chain

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ⚠️ · `deepseek` ⚠️ — all
> four share the same six-step chain in `phase_routing.ts` with
> `CLAUDE_`/`CODEX_`/`GEMINI_`-named keys; Gemini has a model chain only,
> because an effort key its CLI could never apply would be dead surface.
> `DEEPSEEK_`-named keys run the same six steps, and like Gemini it is a model
> chain only.

Model **and** effort selection follow a strict precedence chain (most specific
wins). Per-repo overrides slot between the operator escape-hatch env vars and
the global config / built-in defaults, so a high-value repo can be routed to the
best tier while a filler repo stays cheap — see
[Per-repository model/effort routing](CONFIGURATION.md#-per-repository-modeleffort-routing).

**Model** (`buildClaudeModelArgs()`):

1. **Phase-specific environment variable** — `CLAUDE_MODEL_<PHASE>` (uppercase),
   e.g. `CLAUDE_MODEL_PLANNING=sonnet` (operator escape hatch)
2. **Per-repo phase override** — `phase_model_overrides` in the repo's
   `repo_config` entry
3. **Per-repo base model** — `claude_model` in the repo's `repo_config` entry;
   applies to every phase in that repo
4. **Global config phase overrides** — `phase_model_overrides` in `.config.json`
5. **Phase-specific hardcoded defaults** — `PHASE_MODEL_DEFAULTS` (table above)
6. **Global environment variable** — `CLAUDE_MODEL`; if nothing is set the
   Claude CLI uses its own default

> **⚠️ A per-repo `claude_model` base tier demotes the Fable planning/grill-me
> tiers (audit F2/F3).** Level 3 (per-repo base `claude_model`) sits **above**
> level 5 (`PHASE_MODEL_DEFAULTS`). So setting `claude_model` in a repo's
> `repo_config` to cheapen its ordinary phases **also silently reroutes
> `planning` and `grill_me` off the Fable 5 top tier** — and, conversely,
> setting it to `fable` silently promotes the trivial Haiku phases
> (`spelling_fix`/`summarise`/ `health`) to Fable (~5× their cost). To keep
> planning and grill-me on Fable while demoting the base, re-pin them explicitly
> in the same `repo_config` entry:
>
> ```jsonc
> "repo_config": {
>   "owner/filler-repo": {
>     "claude_model": "sonnet",                 // cheapen ordinary phases
>     "phase_model_overrides": {
>       "planning": "fable",                    // keep the Fable plan escalation
>       "grill_me": "fable"
>     }
>   }
> }
> ```
>
> This interaction is **internally consistent**:
> `resolveExpectedPlanningModel()` reads the same precedence chain, so the
> degraded-model detector does **not** false-flag a base-tier demotion as a
> Fable→Opus regression. It is documented here because the lost Fable escalation
> is an easy routing surprise to trip over.
>
> **Observability.** When a repo's `claude_model` base tier reroutes one or more
> phases off their `PHASE_MODEL_DEFAULTS` entry,
> `setActiveRepoModelEffortOverrides()` logs a single informational line on the
> repo switch naming each rerouted phase and its `default→base` change (e.g.
> `planning (fable→sonnet)`). It is logged once per repo switch — not per phase
> — so the silent demotion/promotion is visible in the worker log without
> waiting for the cost report.

**Effort** (`buildClaudeEffortArgs()`) — effort has no per-repo base equivalent
of `claude_model`; a repo tunes effort per phase only:

1. **Phase-specific environment variable** — `CLAUDE_EFFORT_<PHASE>`
2. **Per-repo phase override** — `phase_effort_overrides` in the repo's
   `repo_config` entry
3. **Global config phase overrides** — `phase_effort_overrides` in
   `.config.json`
4. **Phase-specific hardcoded defaults** — `PHASE_EFFORT_DEFAULTS` (table above)
5. **Global environment variable** — `CLAUDE_EFFORT`
6. **`DEFAULT_EFFORT`** — the hardcoded `high` fallback

Per-repo overrides are activated by `setActiveRepoModelEffortOverrides()` when
the worker starts processing a repo and are **replaced** (never merged) on every
repo switch, so routing never leaks between repos. The credit log already
records the model and effort actually resolved per run (the
[Credit Logging](#credit-logging) `model`/`effort` fields), so a per-repo
override is visible in the cost logs. The resolution logic lives in
[`worker/deno/lib/claude_executor.ts`](../worker/deno/lib/claude_executor.ts).

### Advisor and executor split (issue phase)

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — the
> split is built from the Claude CLI's `--agents` definitions, so only the
> `claude` provider ever assembles them; `codex` and `gemini` never build the
> arguments, and `deepseek` (the same binary against another endpoint) strips
> them and warns. A native `issue` run carrying these definitions under `codex`,
> `gemini` or `deepseek` is rerouted to Claude when `claude` is enabled and the
> health gate has not moved the run to a fallback provider, or has them stripped
> with a warning before spawn otherwise (Issue #4109). When the provider is a
> repository pin, the run is stripped and kept (Issue #4346). The runner's
> refusal (Issue #4010) is only a backstop.

The `issue_executor_split` configuration key
([CONFIGURATION.md](CONFIGURATION.md)) changes **who** does the work on an
`issue`-phase run without changing what the phase itself is routed to. It is
**on by default** since Issue #2812 — set it `false` for a single-session run.
The [before/after check](#default-on-decision-criteria) below decides whether
that default stays.

- **Advisor** — the main session. It keeps the phase's own model and effort,
  which for `issue` is Sonnet at `high` (Opus before Issue #3473)
  ([Phase-Specific Defaults](#phase-specific-defaults)). It reads, plans,
  dispatches and reviews, and a `PreToolUse` hook denies it `Edit` and `Write`
  so the plan cannot quietly become the implementation.
- **Executors** — Claude CLI sub-agents pinned to a cheaper tier: `haiku` at
  `high` effort by default (the `"haiku"` `issue_sub_agent_tier`, Issues #3402,
  #3473), or `sonnet` at `medium` effort when the tier resolves `"sonnet"`,
  fixed as `ISSUE_EXECUTOR_MODEL` and `ISSUE_EXECUTOR_EFFORT` in
  [`worker/deno/lib/issue_executor_agents.ts`](../worker/deno/lib/issue_executor_agents.ts);
  the Haiku pins are `haiku` at `high` effort (`HAIKU_ISSUE_EXECUTOR_MODEL` /
  `HAIKU_ISSUE_EXECUTOR_EFFORT` in the same module; see
  [Haiku sub-agent tier](#haiku-sub-agent-tier-issue-phase) below). Each gets
  exactly the tools it needs to edit files and run the tests — `Read`, `Grep`,
  `Glob`, `Edit`, `Write`, `Bash` — and **no `Agent` tool**, so the topology is
  one level deep by construction and an executor cannot fan out further.

```mermaid
flowchart TD
    A["🧠 Advisor — main session<br/>Opus · high<br/>Edit/Write denied by hook"]
    A -->|dispatch| E1["🛠️ Executor<br/>Sonnet · medium"]
    A -->|dispatch| E2["🛠️ Executor<br/>Sonnet · medium"]
    A -->|dispatch| E3["🛠️ Executor<br/>Sonnet · medium"]
    E1 -->|diff + result| A
    E2 -->|diff + result| A
    E3 -->|diff + result| A
    A -->|re-task on a shortfall| E1
    style A fill:#2d6a4f,stroke:#1b4332,color:#fff
    style E1 fill:#adb5bd,stroke:#6c757d,color:#000
    style E2 fill:#adb5bd,stroke:#6c757d,color:#000
    style E3 fill:#adb5bd,stroke:#6c757d,color:#000
```

Because the expensive tier only advises, the cheap tier does the editing, and
executors cannot recurse, the cost shape of an `issue` run changes even though
its routing does not.

#### Bounded reversal of the delegation negative result

The split **lifts the delegation cap**, and it does so for the `issue` phase
only, while `issue_executor_split` is on. The baseline tells a run to prefer
doing the work itself — the _Cap delegation_ bullet in
[`prompts/coding_guidelines/prompt.md`](../prompts/coding_guidelines/prompt.md)
and the _Delegate sparingly_ bullet in
[`prompts/issue/prompt.md`](../prompts/issue/prompt.md). The split prompt in
[`worker/deno/lib/issue_executor_split_prompt.ts`](../worker/deno/lib/issue_executor_split_prompt.ts)
states that it governs delegation for that run and wins where it and the
_Delegate sparingly_ bullet differ, and it puts no cap on how many executors run
concurrently.

That is a deliberate, **bounded** reversal of the durable negative result
recorded under
[Model-generation prompt tuning](#model-generation-prompt-tuning): the Opus
4.8-era tuning _encouraged_ subagent delegation, and that encouragement was
measured as harmful once Opus 5 served the `opus` phases. The measurement was
taken with sub-agents running on the **same tier as their parent**, which is the
condition the split removes — executors here are a cheaper tier with a narrower
tool set and no ability to fan out.

The reversal is scoped to exactly that: the `issue` phase, with
`issue_executor_split` on, with Sonnet executors — the measurement did not cover
a Haiku-tier run (`issue_sub_agent_tier: "haiku"`, see
[Haiku sub-agent tier (issue phase)](#haiku-sub-agent-tier-issue-phase) in this
file), so it is not evidence for that configuration. **Everywhere else the
negative result stands unchanged** — on every non-split run, and on every other
phase whether or not the key is on, delegation stays capped and the 4.8-era
delegation encouragement must not be re-added.

#### Pilot method

Until Issue #2812 the key was off by default and measured with this pilot. It is
now on by default and judged by the
[before/after check](#default-on-decision-criteria) instead; the pilot method
stays as the way to measure an arm on a subset of hosts (the effort arm below is
one), and its table is where every number in the before/after check comes from.
The pilot compares split runs against ordinary ones over a fixed window and
reports five numbers.

**Groups**

- **Pilot** — one or two Vibe Coder hosts with `issue_executor_split` on
  host-wide, so every repository they serve is in the pilot. Turning it on for a
  subset of a host's repos would mix both arms into the same per-host counters
  and make the host's numbers unreadable.
- **Control** — every non-pilot host's `issue`-phase runs on Claude in the same
  window. Since Issue #2812 the key is on by default, so a control host must set
  `issue_executor_split: false` explicitly.
- **Not split by provider** — the pilot counters do not filter by provider. A
  run is counted only when run stats exist and its stats comment was not already
  posted. A run on `codex`, `gemini` or `deepseek` has its split state settled
  by the planner before spawn (Issue #4109): rerouted to Claude, or stripped of
  sub-agents.

**Window** — 30 implementation runs on the pilot hosts, or 4 weeks, whichever
comes first.

**Where each reported number comes from**

| Reported number                             | Source                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Success rate                                | Fleet telemetry's per-host `successes` and `failures` in [`worker/deno/lib/fleet_telemetry.ts`](../worker/deno/lib/fleet_telemetry.ts) — `successRate` is `successes / (successes + failures)`, and `null` until a run has ended.                                                                                                                                                                                                 |
| Estimated USD per implementation run        | The per-host `issue`-phase counters: `issuePhaseUsd` divided by `issuePhaseRuns`.                                                                                                                                                                                                                                                                                                                                                 |
| First-attempt quality-gate pass rate        | `issuePhaseFirstAttemptGatePasses` divided by `issuePhaseRuns`. The per-run record behind the counter is the `quality gate: passed on attempt N` line a run-stats comment carries when a gate outcome exists ([`worker/deno/lib/issue_run_stats_comment.ts`](../worker/deno/lib/issue_run_stats_comment.ts)), so a disputed figure can be audited run by run.                                                                     |
| Standards-reviewer `violation` lines per PR | Counted from the `## Standards Review` block of each pilot PR body. The block's shape — every entry carrying `violation` or `clean`, every `violation` naming its evidence and a reason that records a fix or links a filed issue (Issue #3196) — is enforced by [`worker/deno/lib/independent_review_gate.ts`](../worker/deno/lib/independent_review_gate.ts), so the count is well defined rather than a reading of free prose. |
| Run duration                                | `issuePhaseDurationSeconds` divided by `issuePhaseRuns`.                                                                                                                                                                                                                                                                                                                                                                          |

`issuePhaseSplitRuns` is not one of the five, but read it first: on a pilot host
it should equal `issuePhaseRuns`, and on a control host it should be zero. Any
other reading means a host is half-configured and its numbers belong to neither
arm.

An **effort** arm (the Opus 5.5 effort sweep, Issue #2573) has no per-host
counter of its own. The per-host counters accumulate across the override change,
so read them as the difference between two snapshots — one taken when the
override lands, one at the end of the window. Each run's post-run callback
carries `telemetry.effort`, the effort the run was actually started with
([CALLBACKS.md](CALLBACKS.md)), so the archive separates pilot runs from control
runs run by run and shows any run that did not use the arm's effort.

**What no number measures.** Unit-test _quality_ has no metric of its own here —
none of the five distinguishes a meaningful regression test from one that
asserts nothing. The control for it is the existing review path rather than a
new counter: the Spec reviewer must name evidence for each criterion — the file,
the test, or the test identifier — and where that evidence is a test, the
quality gate runs it. That path applies identically to both arms, so it does not
favour either.

#### Default-on decision criteria

Issue #2812 turned the executor split and the reviewer sub-agents on by default
and moved the three reactive fixes to Sonnet at `high`, all at once, on the
evidence that Sonnet 5.5 costs half of Opus 5.5 on every rate, rather than after
a pilot. Each change is now judged by a **before/after check**, per phase: the
**first 30 runs after the change merged** against the **last 30 runs before it
merged**, on the same fleet. There is no control arm to wait for and no saving
threshold to clear — the check only has to show that nothing got worse.

**Revert a change if any one of these holds** for its phase:

| # | Signal (after vs before)                    | Revert when |
| - | ------------------------------------------- | ----------- |
| 1 | Success rate                                | falls       |
| 2 | First-attempt quality-gate pass rate        | falls       |
| 3 | Standards-reviewer `violation` lines per PR | rise        |
| 4 | Estimated USD per run                       | rises       |

**Quality is still a gate, not a tie-break.** A cheaper run that produces worse
code is a false saving: a fall in 1 or 2, or a rise in 3, reverts the change
however much it saved. Condition 4 is there because the change was made for
cost, so a run that costs more has lost its reason to exist.

The numbers come from the same sources as the [pilot method](#pilot-method)
table. For the `issue` phase read the per-host `issuePhase*` counters as the
difference between snapshots taken at the before-merge window's start, at the
merge and at the end of the after-merge window. For the reactive phases, split
the daily [credit logs](#credit-logging) by `phase` and by the `model`/`effort`
each invocation ran with, which separates the two windows run by run. **Duration
is reported, not gated.**

| Change                           | Phase measured | Revert with                                                                                                                         |
| -------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Advisor and executor split       | `issue`        | `issue_executor_split: false`                                                                                                       |
| Reviewer sub-agents              | `issue`        | `issue_reviewer_agents: false`                                                                                                      |
| `ci_fix` → Sonnet at `high`      | `ci_fix`       | `CLAUDE_MODEL_CI_FIX=opus` and `CLAUDE_EFFORT_CI_FIX=medium`, or `phase_model_overrides.ci_fix` and `phase_effort_overrides.ci_fix` |
| `pr_feedback` → Sonnet at `high` | `pr_feedback`  | `CLAUDE_MODEL_PR_FEEDBACK=opus` and `CLAUDE_EFFORT_PR_FEEDBACK=medium`, or the matching `phase_*_overrides` entries                 |
| `quality_fix` → Sonnet at `high` | `quality_fix`  | `CLAUDE_MODEL_QUALITY_FIX=opus` and `CLAUDE_EFFORT_QUALITY_FIX=medium`, or the matching `phase_*_overrides` entries                 |

The split and the reviewer sub-agents both land on the `issue` phase in the same
window, so a regression there cannot be pinned on one of them by the check
alone. Revert the split first — it changes who writes the code — and re-measure
before reverting the reviewers.

```mermaid
flowchart TD
    B["📊 Last 30 runs before merge<br/>(per phase)"] --> X
    A["📊 First 30 runs after merge<br/>(per phase)"] --> X
    X{"Success rate fell? OR first-attempt gate fell?<br/>OR violations/PR rose? OR USD/run rose?"}
    X -->|any yes| R["↩️ Revert that phase's change<br/>(config key, no code change)"]
    X -->|all no| K["✅ Keep the default"]
    D["⏱️ Duration — reported only"] -.-> K
    style K fill:#2d6a4f,stroke:#1b4332,color:#fff
    style R fill:#9d0208,stroke:#6a040f,color:#fff
    style D fill:#adb5bd,stroke:#6c757d,color:#000
```

### Reviewer sub-agents (issue phase)

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — the
> reviewers are Claude CLI `--agents` definitions, built the same way as the
> split's executors; `codex` and `gemini` never build the argument, and
> `deepseek` strips it and warns. A native `issue` run carrying these
> definitions under `codex`, `gemini` or `deepseek` is rerouted to Claude when
> `claude` is enabled and the health gate has not moved the run to a fallback
> provider, or has them stripped with a warning before spawn otherwise (Issue
> #4109). When the provider is a repository pin, the run is stripped and kept
> (Issue #4346). The runner's refusal (Issue #4010) is only a backstop.

Every `issue` run whose body states acceptance criteria dispatches two
independent reviewers before writing the PR summary (the _Independent Review
Before the PR_ section of
[`prompts/issue/prompt.md`](../prompts/issue/prompt.md), enforced by
[`worker/deno/lib/independent_review_gate.ts`](../worker/deno/lib/independent_review_gate.ts)).
With no definition, both inherit the advisor's model and effort: Opus at `high`
for two extra contexts on nearly every run.

The `issue_reviewer_agents` key ([CONFIGURATION.md](CONFIGURATION.md), Issue
#2575) defines them instead, in
[`worker/deno/lib/issue_executor_agents.ts`](../worker/deno/lib/issue_executor_agents.ts):

| Agent                | Model                | Effort   | Tools                                  | Inputs                                  |
| -------------------- | -------------------- | -------- | -------------------------------------- | --------------------------------------- |
| `spec-reviewer`      | `fable` (every tier) | `medium` | `Read`, `Grep`, `Glob`; `Agent` denied | the diff file and the issue body        |
| `standards-reviewer` | `fable` (every tier) | `medium` | `Read`, `Grep`, `Glob`; `Agent` denied | the diff file and `CODING-STANDARDS.md` |

**Role models (owner policy 2026-11-12, Issue #5081).** Code review and planning
take the best model the subscriptions can afford — Fable 5.2 — the actual work
takes the daily drivers (Opus manages, Sonnet executes), and trivial phases stay
on Haiku. It superseded the 2026-10-22 decision (#4142: Opus reviews, Sonnet
manages, Haiku executes). On Codex each role takes the similar OpenAI tier: the
[Codex routing tiers](#-codex-per-phase-routing) for the phases, and the
external orchestrator's per-provider role defaults (`ROLE_DEFAULTS` in
[`worker/deno/lib/orchestration/role_config.ts`](../worker/deno/lib/orchestration/role_config.ts))
for an orchestrated run. An orchestrated role moved to Codex takes Codex's
default for that role rather than no model.

| Role                                                                                 | Claude   | Codex         |
| ------------------------------------------------------------------------------------ | -------- | ------------- |
| reviewer (in-run reviewers, pre-PR verifier, orchestrator reviewer, PR reviewer bot) | `fable`  | `gpt-6-astra` |
| planning-shaped phases                                                               | `fable`  | `gpt-6-astra` |
| manager (`issue` phase advisor)                                                      | `opus`   | `gpt-6.1-sol` |
| executor                                                                             | `sonnet` | `gpt-6.1-sol` |
| trivial phases (spelling, summarise, health, compaction)                             | `haiku`  | `gpt-6-luna`  |

The PR reviewer bot runs `claude-fable-5-2` at `high` effort: per the release,
Fable 5.2 at `high` scores about as Opus 5.5 at `max` on FrontierCode 2.0 at
roughly half the cost per task. The review-fleet-prs round then falls back
through this chain, and each link is taken only after a usage-limit refusal:

1. the configured model (`review_model` and `review_effort` in `.config.json`,
   default `claude-fable-5-2` at `high`);
2. every other available Claude subscription, once each, on the configured
   model; a Fable-specific cap also triggers this rotation;
3. Codex `gpt-6-astra` at `high`, when a credential reaches the round;
4. for a configured Fable round, `claude-opus-5-5` at `xhigh` across the
   available Claude subscriptions, if Astra has no credential, executable or
   quota;
5. DeepSeek `deepseek-v4-pro`, only after those eligible attempts exhaust quota.

The in-run reviewers are Claude `--agents` definitions, so a native Codex run
cannot carry them yet (Issue #4109); the Codex column is what that work and the
orchestrator use.

The reviewers keep what makes them worth running: a fresh context that never
sees the author's reasoning. The Standards reviewer is also scoped as the
[Claude Code best practices](https://code.claude.com/docs/en/best-practices#add-an-adversarial-review-step)
advise: a `violation` must cite a documented standard and affect correctness,
security or the stated requirements — or breach a rule the repository's
standards say only review enforces, which is always a `violation` and is named
on the `clean` line when checked (Issue #3230) — and anything else is listed as
`optional` and not chased.

**Expected effect.** Two review contexts run on Fable 5.2 ($8/$40 per MTok) at
`medium` (Issue #5081). Before that they ran on Opus 5.5 ($4/$20 per MTok) at
`medium`, below the advisor's `high`. They were on Sonnet 5.5 ($2/$10) — and the
Standards reviewer on Haiku on the Haiku tier — until the owner decided on
2026-10-22 that Opus does the code reviews: the review is what keeps merged
quality high, and a send-back round costs more than the review. No fleet figure
is claimed; the before/after check produces it.

**Default.** The key is **on by default** since Issue #2812; set it `false` to
let the reviewers inherit the advisor's model again. It is judged by the
[before/after check](#default-on-decision-criteria) above. Read condition 3
(Standards `violation` lines per PR) with the narrower brief in mind: fewer
violations after the change is partly the scoping itself, so it cannot on its
own show that quality held. The owner also asked for the share of PRs later
reopened or given `needs-revision` for a missed acceptance criterion to be no
worse than before; record that beside the four signals.

#### Sub-agent spawn caps

Every `claude` child, on every phase, runs with Claude Code's deterministic
sub-agent caps set in its spawn environment by
[`worker/deno/lib/claude_env.ts`](../worker/deno/lib/claude_env.ts)
(`CLAUDE_SUBAGENT_CAP_ENV`). The caps are honoured from Claude Code 2.1.217; the
image pins 2.1.322 in [`container/tools.json`](../container/tools.json).

| Variable                               | Value | CLI default | Effect                                                                                          |
| -------------------------------------- | ----- | ----------- | ----------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` | `1`   | `3`         | The main session may spawn sub-agents; a sub-agent may not spawn its own                        |
| `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` | `4`   | `20`        | A fifth concurrent spawn is refused with `Concurrent subagent limit reached` until one finishes |

These caps are spawn environment, not an operator setting. A value already in
the worker's own environment wins, but no `.config.json` key sets them. The
concurrency cap also bounds a split run's executors, which the split prompt
itself does not cap.

#### Foreground command ceiling (Issues #4913, #4926)

Every `claude` child and every `deepseek` child gets
`BASH_MAX_TIMEOUT_MS=1800000` in its spawn environment, from the shared
`CLAUDE_BASH_TIMEOUT_ENV` in
[`claude_env.ts`](../worker/deno/lib/claude_env.ts). The `claude` child is built
by `buildClaudeChildEnv` ([`claude_env.ts`](../worker/deno/lib/claude_env.ts),
Issue #4913). The `deepseek` child is built by `buildDeepSeekChildEnv`
([`deepseek_env.ts`](../worker/deno/lib/deepseek_env.ts), Issue #4926). The
`deepseek` binary is the same Claude Code CLI (2.1.322, pinned in
`container/tools.json`), so it reads the same variable. Claude Code stops a
foreground Bash command at 600000 ms unless that variable raises the ceiling, so
the bounded foreground gate run the prompts require can run up to 30 minutes,
matching the 1800 s default PR-feedback timeout. A value already in the worker's
own environment wins, and no `.config.json` key sets it. The `codex` and
`gemini` providers are not affected.

### Pre-PR verifier (issue phase)

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — the
> verifier runs through the Claude runner.

Issue #3395 adds a worker step, the pre-PR verifier
([`worker/deno/lib/pre_pr_verifier.ts`](../worker/deno/lib/pre_pr_verifier.ts),
called from
[`worker/deno/lib/phases/completion_phase.ts`](../worker/deno/lib/phases/completion_phase.ts)).
It is not a sub-agent the issue prompt dispatches: it is one extra model pass
the worker makes itself. It also judges each closure entry the summary marks
`met` (Issue #3766); see
[issue-processing.md](workflows/issue-processing.md#pre-pr-verifier-issue-3395).

- **Model.** The `issue` phase's model, resolved by the same
  [precedence chain](#%EF%B8%8F-modeleffort-precedence-chain) as the main
  session. It is not tied to `issue_reviewer_agents` or `issue_sub_agent_tier`.
- **Timeout.** Capped at 1800 seconds, or the run's `claude_timeout` when that
  is lower.
- **Frequency.** One session per completion attempt that has a PR summary file
  loaded and a resolvable comparable base ref (a missing summary skips it; an
  unresolvable base logs it as not checked), whether or not the issue carries
  acceptance criteria. That is normally one per run; each re-run of completion
  (the in-run recoveries — summary-rule, security-fix and screenshot — and the
  infrastructure retry) runs it again. It runs even when an earlier summary gate
  reports a finding, because its verdict is folded into that note.
- **Cost.** Its tokens are recorded in the run's stats.
- **Tamper check.** A change the issue checkout's `git status` (untracked files
  included, ignored files not) or HEAD shows after the pass becomes a blocking
  finding. The summary is written into the disposable clone only at a path
  confirmed, after resolving symlinks, to lie inside the clone; a path that
  leaves it makes the pass not checked.

How it works, what it may run and how its findings block is in
[issue-processing.md](workflows/issue-processing.md#pre-pr-verifier-issue-3395).
The repository-owned checklists it also applies are in
[review-checklists.md](review-checklists.md).

### Haiku sub-agent tier (issue phase)

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — the
> tier only changes `--agents` definitions, built the same way as the split's
> executors and the reviewers above; `codex` and `gemini` never build the
> argument, and `deepseek` strips it and warns. A native `issue` run carrying
> these definitions under `codex`, `gemini` or `deepseek` is rerouted to Claude
> when `claude` is enabled and the health gate has not moved the run to a
> fallback provider, or has them stripped with a warning before spawn otherwise
> (Issue #4109). When the provider is a repository pin, the run is stripped and
> kept (Issue #4346). The runner's refusal (Issue #4010) is only a backstop.

The `issue_sub_agent_tier` configuration key
([CONFIGURATION.md](CONFIGURATION.md), Issue #3402; the host-wide key with a
same-named `repo_config.<repo>` override, resolved by `resolveIssueSubAgentTier`
in
[`worker/deno/lib/issue_sub_agent_tier.ts`](../worker/deno/lib/issue_sub_agent_tier.ts))
moves the cheaper sub-agents on an `issue`-phase run down from Sonnet to Haiku.
It is read on every `issue`-phase run — the main-loop path
([`worker/deno/lib/phases/execute_phase.ts`](../worker/deno/lib/phases/execute_phase.ts))
and the standalone `execute-claude-phase` command path alike — and the resolved
tier is logged once per run (`Issue sub-agent tier resolved to
'<tier>'`).

| Agent                | Sonnet tier (default) | Haiku tier                                                                        | Tools                                                           | Rides the run when                                                         |
| -------------------- | --------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `executor`           | `sonnet` · `medium`   | `haiku` · `high`                                                                  | `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash`; `Agent` denied | `issue_executor_split` resolves on                                         |
| `standards-reviewer` | `opus` · `medium`     | `opus` · `medium` (unchanged — reviewers are Opus at every tier since 2026-10-22) | `Read`, `Grep`, `Glob`; `Agent` denied                          | `issue_reviewer_agents` is on                                              |
| `spec-reviewer`      | `opus` · `medium`     | `opus` · `medium` (unchanged)                                                     | `Read`, `Grep`, `Glob`; `Agent` denied                          | `issue_reviewer_agents` is on                                              |
| `explorer`           | — (never built)       | `haiku` · `medium`                                                                | `Read`, `Grep`, `Glob`; `Agent` denied                          | every Haiku-tier run, whatever the split and reviewer switches resolved to |

The `explorer` is new: a read-only lookup sub-agent (where code lives, who calls
what, what a function does) that rides every Haiku-tier `issue` run so the
advisor can hand off a lookup instead of spending its own context reading code.
It carries no `Bash` and no `Agent` tool, so it can look things up but change
nothing and cannot spawn further sub-agents.

Every Haiku-tier sub-agent's prompt — the executor's and the explorer's — ends
with the same short guidance (`HAIKU_SUB_AGENT_GUIDANCE` in
[`worker/deno/lib/issue_executor_agents.ts`](../worker/deno/lib/issue_executor_agents.ts)):
work to an explicit scope and stop condition, and return findings — naming each
`file:line` — rather than file dumps. Haiku 5.5 needs that explicit steer where
Sonnet-tier sub-agents do not, so Sonnet-tier prompts never carry it.

`issue_sub_agent_tier: "sonnet"` (the default before Issue #3473) leaves the
`--agents` JSON byte-identical to the invocation built before the key existed:
no definition changes shape, and a run with both the split and reviewer switches
off still emits no `--agents` argument at all. Non-`issue` phases never read the
key and never carry any of these definitions.

**Served-model check (Issue #3405).** A trial result is only meaningful if the
Haiku sub-agents really ran on the current Haiku. When an `issue`-phase run
resolved `issue_sub_agent_tier: "haiku"` and the served models the run recorded
(`extractServedModels` in
[`worker/deno/lib/run_stats.ts`](../worker/deno/lib/run_stats.ts)) include a
previous-generation Haiku — for example `claude-haiku-4-5` — but no current
Haiku (the `haiku` row of `CURRENT_TIER_MODELS` in
[`worker/deno/lib/current_models.ts`](../worker/deno/lib/current_models.ts),
`claude-haiku-5-5`), the worker labels the issue `degraded-model` (via
`applyDegradedModelLabel`) and adds a
`- **Haiku sub-agents degraded:** requested … served …` line to the run's stats
comment naming both models. The check runs where the worker posts an
`issue`-phase run-stats comment — at PR raise, on the already-resolved close,
and when the execute phase fails a run on a safety refusal (below) — and is
implemented in
[`worker/deno/lib/issue_sub_agent_degradation.ts`](../worker/deno/lib/issue_sub_agent_degradation.ts).
A `"sonnet"`-tier run never triggers it, even when a Haiku phase served
`claude-haiku-4-5`. As with every `degraded-model` application, a label failure
is logged as a warning naming the issue and never fails the run, and the worker
never removes the label.

**Safety refusals (Issue #3406).** Claude Haiku 5.5 can decline on a safety
classifier (categories such as `cyber` or `frontier_llm`) where Sonnet would
proceed, and Haiku has no server-side refusal fallback. The worker reads each
refusal from the run's stream-json (`extractAgentRefusals` in
[`worker/deno/lib/agent_refusal.ts`](../worker/deno/lib/agent_refusal.ts)): the
CLI's `model_refusal_no_fallback` system event, or on an older CLI an assistant
message with `stop_reason: "refusal"`; a turn the CLI itself recovered on a
fallback model (`model_refusal_fallback`) is not counted. When an `issue`-phase
execute attempt that would otherwise continue or end with no changes recorded a
refusal, the policy in
[`worker/deno/lib/haiku_refusal_retry.ts`](../worker/deno/lib/haiku_refusal_retry.ts)
decides: on the `"haiku"` tier, a refusal by a Haiku model is logged as an error
naming its category and the execute phase is re-run once with the tier forced to
`"sonnet"`; a refusal on that retry, a refusal on a `"sonnet"`-tier run, or a
refusal by a non-Haiku model fails the run with a reason naming the categories —
never success, never "no changes". The run's stats comment gains a
`- **Safety refusal:** …` line naming the category and whether the Sonnet retry
ran, finished cleanly, or also refused. The line appears on the stats comment
posted at PR raise and on the already-resolved close's comment (when the run
recorded a refusal and the Sonnet retry finished cleanly); the failure path
posts the comment itself, without recording the run in the `issue_*` fleet
counters. An attempt that already failed for another reason (a timeout or a
kill) keeps its own failure path. A run with no refusal is unchanged. The
standalone `execute-claude-phase` command does not apply this policy.

**The default since Issue #3473.** `"haiku"` began as an opt-in trial (Issue
#3385) a deployer opted part of their fleet into. On 2026-10-16 the owner made
it the default, with the `issue` manager on Sonnet, before the
[trial below](#haiku-sub-agent-tier-trial) reached its minimums (see the
[decision log](#per-phase-decision-log)). `"sonnet"` remains an opt-out,
host-wide or per repository via the `repo_config` override.

| Change               | Phase measured | Revert with                                                   |
| -------------------- | -------------- | ------------------------------------------------------------- |
| Haiku sub-agent tier | `issue`        | `issue_sub_agent_tier: "sonnet"`, host-wide or per repository |

#### Haiku sub-agent tier trial

**What the trial changes.** Setting `issue_sub_agent_tier: "haiku"` changes only
the `issue`-phase sub-agents in the table above: the `executor` moves to `haiku`
at `high` effort, the `standards-reviewer` to `haiku` at `medium`, and a
read-only `explorer` (`haiku` at `medium`) joins the run; the `spec-reviewer`
stays on `sonnet` at `medium`, and the advisor keeps the phase's own model and
effort. (Since the owner's decision of 2026-10-22 both reviewers run on `opus`
at `medium` at every tier, so the tier now moves only the executor and the
explorer.) The tier being measured is Haiku 5.5 (`claude-haiku-5-5`). Opt a
whole host in with the host-wide `issue_sub_agent_tier` key, or single
repositories with `repo_config.<repo>.issue_sub_agent_tier`. The repository's
value wins over the host-wide one in both directions, so a haiku host can also
keep one repository on `"sonnet"`:

```json
{
  "issue_sub_agent_tier": "sonnet",
  "repo_config": {
    "owner/trial-repo": {
      "issue_sub_agent_tier": "haiku"
    }
  }
}
```

**Decision rule.** Compare the two tiers on the per-tier
[fleet telemetry](INTERNALS.md#-fleet-telemetry--idle-blocked-and-success-rate-issue-855)
— `issue_tier_runs`, `pr_tier_rejections`, `ci_fix_tier_runs` and
`cost_per_merged_pr` — summed across the hosts in the trial. Read nothing until
both minimums hold:

- the trial has run for **at least 7 days**, and
- **each tier** has recorded **at least 30 `issue` runs** (`issue_tier_runs`) in
  that window.

Then the Haiku tier graduates only if **all three** of these hold:

| # | Signal (haiku against sonnet)                                   | Graduates when                                      |
| - | --------------------------------------------------------------- | --------------------------------------------------- |
| 1 | Cost per merged PR (`cost_per_merged_pr`)                       | haiku is **at least 25% cheaper**                   |
| 2 | `CHANGES_REQUESTED` rate — `pr_tier_rejections` per `issue` run | haiku is **no more than 5 percentage points** worse |
| 3 | CI-failure rate — `ci_fix_tier_runs` per `issue` run            | haiku is **no more than 5 percentage points** worse |

For example, sonnet at 0.10 rejections per run and haiku at 0.14 is 4 points
worse and passes signal 2; haiku at 0.16 is 6 points worse and fails it. If any
signal fails, haiku does not graduate and the fleet stays on Sonnet — set
`issue_sub_agent_tier: "sonnet"` (or drop the key) on the trial hosts and
repositories. Graduating is itself a separate change to the shipped default
(`OPERATIONAL_DEFAULTS.issueSubAgentTier` in
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts));
Haiku became the default by the owner's decision on Issue #3473 (2026-10-16),
ahead of this rule; the rule's figures are still read as the evidence.

```mermaid
flowchart TD
    W{"At least 7 days AND<br/>at least 30 issue runs per tier?"} -->|no| C["⏳ Keep collecting<br/>(trial figures; default already haiku since #3473)"]
    W -->|yes| X{"Haiku at least 25% cheaper per merged PR<br/>AND rejection rate at most 5 pp worse<br/>AND CI-failure rate at most 5 pp worse?"}
    X -->|all yes| G["✅ Graduate: change the default to haiku"]
    X -->|any no| S["↩️ Stay on Sonnet"]
    style G fill:#2d6a4f,stroke:#1b4332,color:#fff
    style S fill:#9d0208,stroke:#6a040f,color:#fff
    style C fill:#adb5bd,stroke:#6c757d,color:#000
```

**Refusals and the served-model check.** Two Haiku-specific outcomes show up
during the trial, both described above. A Haiku safety refusal re-runs the
execute phase once on `sonnet`, and a refusal on that retry fails the run; each
is named on the run-stats comment's `- **Safety refusal:** …` line. A run served
a previous-generation Haiku labels its issue `degraded-model`. Before reading
the figures, check the trial repositories for issues labelled `degraded-model`:
those runs measured an older Haiku, not Haiku 5.5.

**Optional: `quality_fix` on Haiku.** The tier key covers the `issue` phase
only. `quality_fix` — the quality-gate fix phase, Sonnet at `high` by default —
is a separate, manual lever outside the trial. An operator who wants it on Haiku
sets the phase overrides of the
[precedence chain](#%EF%B8%8F-modeleffort-precedence-chain), host-wide or inside
a `repo_config.<repo>` entry:

```json
{
  "phase_model_overrides": {
    "quality_fix": "haiku"
  },
  "phase_effort_overrides": {
    "quality_fix": "high"
  }
}
```

The trial's figures count `issue` runs, so they do not measure this override;
remove both entries to put `quality_fix` back on its default.

### 🤖 Codex per-phase routing

> **Applies to:** `claude` ❌ · `codex` ✅ · `gemini` ❌ · `deepseek` ❌ — this
> is Codex's own chain: Claude's is the precedence chain above and Gemini's is
> the section below. DeepSeek uses its own section below.

The Codex CLI has both levers Claude has — `--model` and
`-c model_reasoning_effort="…"` — so the same effort-first cost design applies
to it (Issue #363). Until that issue the Codex descriptor forwarded only an
_explicit_ model/effort, and because the worker relies on phase defaults, every
Codex phase — the cheapest `summarise` and the most expensive `planning` alike —
ran on whatever the CLI happened to be configured with.

Codex now routes `phase` through its own tables, `CODEX_PHASE_MODEL_DEFAULTS`
and `CODEX_PHASE_EFFORT_DEFAULTS` in
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts).
They cover the same phase keys as the Claude tables with Codex model ids and the
four reasoning-effort levels Codex accepts (`minimal`, `low`, `medium`, `high` —
there is no Codex equivalent of Claude's `xhigh`/`max`, so the planning-shaped
phases top out at `high`):

| Phase                                                                                                   | Codex model               | Codex effort |
| ------------------------------------------------------------------------------------------------------- | ------------------------- | ------------ |
| `planning`, `grill_me`, `quorum`, `quorum_judge`, `refinement`, `revision`, `question`, `clarification` | `gpt-6-astra` (top tier)  | `high`       |
| `issue` (implementation)                                                                                | `gpt-6.1-sol` (base tier) | `high`       |
| `ci_fix`, `pr_feedback`, `quality_fix`, `merge_conflict`                                                | `gpt-6.1-sol` (base tier) | `medium`     |
| `spelling_fix`, `summarise`, `health`, `compaction`                                                     | `gpt-6-luna` (cheap tier) | `low`        |

The three tiers are the Codex counterparts of Claude's (owner decision
2026-10-22): `gpt-6-astra` ("frontier intelligence for the most demanding work"
in the account's Codex models catalogue) for Opus, `gpt-6.1-sol` (the "latest
workhorse model") for Sonnet, and `gpt-6-luna` ("fast and affordable model for
easier tasks") for Haiku. They replaced `gpt-5-codex` / `gpt-5` / `gpt-5-mini`,
which the ChatGPT login refused (Issue #4019). The model ids are an
implementation choice over the current Codex-capable line-up, not a fixed
contract: a deployment on a different line-up re-pins a tier through
configuration rather than a code change.

**Precedence** is Claude's chain with Codex-named keys — the six steps
themselves are stated once, in
[`worker/deno/lib/phase_routing.ts`](../worker/deno/lib/phase_routing.ts), and
both providers supply their own names, tables and override state to it:

1. **Phase-specific environment variable** — `CODEX_MODEL_<PHASE>` /
   `CODEX_EFFORT_<PHASE>` (operator escape hatch)
2. **Per-repo phase override** — `codex_phase_model_overrides` /
   `codex_phase_effort_overrides` in the repo's `repo_config` entry
3. **Per-repo base model** — `codex_model` in the repo's `repo_config` entry
   (model only; effort has no per-repo base, exactly as Claude's has none)
4. **Global config phase overrides** — `codex_phase_model_overrides` /
   `codex_phase_effort_overrides` in `.config.json`
5. **Phase-specific hardcoded defaults** — the tables above; on a ChatGPT login
   a built-in default the login refuses is skipped for the rest of the run (see
   **ChatGPT login** below)
6. **Global environment variable** — `CODEX_MODEL` / `CODEX_EFFORT`

An explicit `model`/`effort` on the invocation request still beats all six, and
per-repo overrides are **replaced** — never merged — on every repo switch, so a
premium repo's Codex tier cannot leak into a filler repo.

**Fail loud.** Unlike Claude's effort chain there is no hardcoded terminal
fallback: a phase that resolves to nothing leaves Codex on its own configured
default, which would be invisible. So a non-empty phase that resolves to no
model (or no effort) emits **one** `console.warn` naming the phase and the table
that is missing an entry, exactly as `buildClaudeModelArgs` does — a typo or a
new phase whose author forgot a default is caught rather than shipping silently.
A phase-less invocation is deliberate and stays quiet.

**ChatGPT login.** On a ChatGPT login — an explicit `CODEX_HOME` whose
`auth.json` is a ChatGPT login — a model taken from the built-in step-5 defaults
may be one the login refuses. Today that is `gpt-6-luna`, the cheap tier: Codex
returns HTTP 400 "The '<model>' model is not supported when using Codex with a
ChatGPT account". The worker then marks that id refused for the rest of the run
and omits `--model`, so the Codex CLI picks its own model. It warns **once** per
refused id per run, naming the id, the phase and the re-pin knobs
(`codex_phase_model_overrides` or `provider_model_tiers.codex`).

A ChatGPT login is detected only from an explicit `CODEX_HOME`: a login in the
CLI's default `$HOME/.codex` is not detected, as for the billing probe. The
in-run retry applies only when the model came from phase routing; an explicit
request `model` is never dropped.

Two triggers reach this path:

- **The health gate.** `tryModelAdaptation` re-probes Codex with no `--model`
  before credential rotation or the provider fallback. If the re-probe is
  healthy, no provider switch happens.
- **An in-run `model-unavailable` refusal.** The invocation retries once on
  Codex with no `--model` before the `agent_provider_fallback` switch (Issue
  #4034). A second refusal falls through to that switch.

Explicit pins are never dropped. Which ids a given login accepts is not yet
verified live (Issue #4166). Pin ids the account accepts through the precedence
list above, or through the
[`provider_model_tiers.codex` example](#model-selection): `CODEX_MODEL_<PHASE>`,
`codex_phase_model_overrides`, repo `codex_model` and `CODEX_MODEL` are steps of
that list, and `provider_model_tiers.codex` is merged into the global
`codex_phase_model_overrides` (step 4), so it is a pin rather than a built-in
default. API-key mode is unchanged, because the refused set is never consulted.
This mirrors DeepSeek's tier adaptation (Issue #2059); see
[DeepSeek per-phase routing](#-deepseek-per-phase-routing).

```mermaid
flowchart LR
    R["buildInvocation({ phase })"] --> S["resolveInvocationRouting()"]
    S -->|explicit model/effort| X["use it verbatim"]
    S -->|otherwise| C["resolveCodexModel / resolveCodexEffort"]
    C --> P["phase_routing.ts<br/>six-step chain"]
    P -->|resolved| A["--model / -c model_reasoning_effort"]
    P -->|built-in default refused by ChatGPT login| O["omit --model, warn once per id"]
    P -->|nothing, phase set| W["⚠️ warn once, CLI default stands"]
```

### ✨ Gemini per-phase routing

> **Applies to:** `claude` ❌ · `codex` ❌ · `gemini` ✅ · `deepseek` ❌ — this
> is Gemini's own chain: Claude's is the precedence chain above and Codex's is
> the section directly above it. DeepSeek's is the section directly below.

The Gemini CLI has **one** of the two levers: `--model`, but no reasoning-effort
option at all. Until Issue #364 the Gemini descriptor discarded `request.phase`
entirely, so every Gemini phase ran on whatever the CLI happened to be
configured with, and a configured `request.effort` was dropped without a word.

Gemini now routes `phase` through its own table, `GEMINI_PHASE_MODEL_DEFAULTS`
in
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts).
It covers the same phase keys as the Claude table, with Gemini model ids:

| Phase                                                                                                   | Gemini model                         |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `planning`, `grill_me`, `quorum`, `quorum_judge`, `refinement`, `revision`, `question`, `clarification` | `gemini-2.5-pro` (top tier)          |
| `issue` (implementation)                                                                                | `gemini-2.5-flash` (base tier)       |
| `ci_fix`, `pr_feedback`, `quality_fix`, `merge_conflict`                                                | `gemini-2.5-flash` (base tier)       |
| `spelling_fix`, `summarise`, `health`, `compaction`                                                     | `gemini-2.5-flash-lite` (cheap tier) |

The model ids are an implementation choice over the current Gemini line-up, not
a fixed contract: a deployment on a different line-up re-pins a tier through
configuration rather than a code change.

**Precedence** is Claude's chain with Gemini-named keys, through the same
[`worker/deno/lib/phase_routing.ts`](../worker/deno/lib/phase_routing.ts):

1. **Phase-specific environment variable** — `GEMINI_MODEL_<PHASE>` (operator
   escape hatch)
2. **Per-repo phase override** — `gemini_phase_model_overrides` in the repo's
   `repo_config` entry
3. **Per-repo base model** — `gemini_model` in the repo's `repo_config` entry
4. **Global config phase overrides** — `gemini_phase_model_overrides` in
   `.config.json`
5. **Phase-specific hardcoded defaults** — the table above
6. **Global environment variable** — `GEMINI_MODEL`

An explicit `model` on the invocation request still beats all six, and per-repo
overrides are **replaced** — never merged — on every repo switch. There is
deliberately **no** effort counterpart to any of these keys: configuration the
CLI could never apply would be dead surface.

**Fail loud — the missing effort lever is reported, not swallowed.** An operator
who pins an effort for a phase, or simply relies on `PHASE_EFFORT_DEFAULTS`,
would otherwise get no signal that the lever does nothing under Gemini. So when
an effort is resolved for a Gemini invocation — explicitly on the request, or
from the phase effort design — the executor emits **one** `console.warn` naming
the provider, the phase and the requested effort:

```text
[gemini] Reasoning effort "high" requested for phase "planning" but the Gemini
CLI has no effort option; the request is ignored. Run this phase under a
provider that has the lever (claude, codex), or clear the effort configuration
for it.
```

The warning is de-duplicated **once per phase per worker process**, so a
multi-phase run states the gap for each phase it routes and a retried phase
states it once. No flag the CLI does not have is invented, the argv is
byte-identical to one carrying no effort, and the run is **not** failed — the
warning is the fix. A phase that resolves to no model warns the same way the
Claude and Codex chains do, and a phase-less invocation stays quiet.

```mermaid
flowchart LR
    R["buildInvocation({ phase })"] --> S["resolveInvocationRouting()"]
    S --> M["resolveGeminiModel<br/>(six-step chain)"]
    S --> E["resolveGeminiEffort<br/>(what was asked for)"]
    M -->|resolved| A["--model"]
    M -->|nothing, phase set| W["⚠️ warn once, CLI default stands"]
    E -->|any effort| V["⚠️ warn once per phase<br/>no argv element"]
```

### 🐋 DeepSeek per-phase routing

> **Applies to:** `claude` ❌ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — this
> is DeepSeek's own chain: Claude's is the precedence chain above, and Codex's
> and Gemini's are the two sections directly above it.

DeepSeek ships no CLI of its own. The provider is the **Anthropic CLI pointed at
DeepSeek's Anthropic-compatible endpoint**, installed as the `deepseek` command
from `container/providers/deepseek.sh` and pinned independently of `claude`.
That is what makes its routing table mandatory rather than a nicety: every
Claude default is a **tier alias** (`opus`, `sonnet`, `haiku`, `fable`) that
DeepSeek's endpoint cannot resolve, so a provider with no table of its own would
send an Anthropic alias to a third-party endpoint and fail mid-run.

DeepSeek therefore routes `phase` through its own table,
`DEEPSEEK_PHASE_MODEL_DEFAULTS` in
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts).
It covers the same phase keys as the Claude table, pinned to real DeepSeek model
ids:

| Phase                                                                                                   | DeepSeek model               |
| ------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `planning`, `grill_me`, `quorum`, `quorum_judge`, `refinement`, `revision`, `question`, `clarification` | `deepseek-v4-pro` (top tier) |
| `issue` (implementation)                                                                                | `deepseek-flash` (base tier) |
| `ci_fix`, `pr_feedback`, `quality_fix`, `merge_conflict`                                                | `deepseek-flash` (base tier) |
| `spelling_fix`, `summarise`, `health`, `compaction`                                                     | `deepseek-flash` (base tier) |

**There is no cheap rung, and that is deliberate.** Claude, Codex and Gemini
each drop the trivial trio (`spelling_fix`, `summarise`, `health`) onto a third,
cheaper tier; DeepSeek publishes no such tier, so those phases run on
`deepseek-flash` like the rest. The table is an implementation choice over the
current DeepSeek line-up, not a fixed contract — a deployment on a different
line-up re-pins a tier through configuration rather than a code change.

**Precedence** is Claude's chain with DeepSeek-named keys, through the same
[`worker/deno/lib/phase_routing.ts`](../worker/deno/lib/phase_routing.ts):

1. **Phase-specific environment variable** — `DEEPSEEK_MODEL_<PHASE>` (operator
   escape hatch)
2. **Per-repo phase override** — `deepseek_phase_model_overrides` in the repo's
   `repo_config` entry
3. **Per-repo base model** — `deepseek_model` in the repo's `repo_config` entry
4. **Global config phase overrides** — `deepseek_phase_model_overrides` in
   `.config.json`
5. **Phase-specific hardcoded defaults** — the table above
6. **Global environment variable** — `DEEPSEEK_MODEL`

An explicit `model` on the invocation request still beats all six, and per-repo
overrides are **replaced** — never merged — on every repo switch.

**No effort lever exists, so none is configured.** The Anthropic CLI has an
`--effort` flag, but DeepSeek's endpoint does not implement Anthropic's effort
control, so the flag is never emitted. There is deliberately **no**
`DEEPSEEK_PHASE_EFFORT_DEFAULTS` and no DeepSeek effort configuration key:
either would be dead surface. This is the Gemini treatment (#364), and an effort
resolved for a DeepSeek invocation is **reported, not swallowed** — the executor
emits one `console.warn` naming the provider, the phase and the requested
effort:

```text
[deepseek] Reasoning effort "high" requested for phase "planning" but
DeepSeek's Anthropic-compatible endpoint has no effort control; the request is
ignored. Run this phase under a provider that has the lever (claude, codex), or
clear the effort configuration for it.
```

The warning is de-duplicated **once per phase per worker process**, the argv is
byte-identical to one carrying no effort, and the run is **not** failed — the
warning is the fix.

**The Fable machinery is gated off, not merely absent.** DeepSeek has no Fable
tier, no rate-limit ladder (`deepseek-flash` is a different model, not a cheaper
rung of `deepseek-v4-pro`) and no degraded-model reroute. The gate matters more
here than for Codex or Gemini: `--model opus` is a _well-formed_ flag to the
Anthropic CLI DeepSeek runs, so an ungated pre-flight reroute would be accepted
locally and fail at the endpoint as an unresolvable model mid-run.
[#398](https://github.com/stSoftwareAU/VibeCoder/issues/398) provider-gates the
chokepoint and [#417](https://github.com/stSoftwareAU/VibeCoder/issues/417)
carries the regression tests that keep it gated.

```mermaid
flowchart LR
    R["buildInvocation({ phase })"] --> S["resolveInvocationRouting()"]
    S --> M["resolveDeepSeekModel<br/>(six-step chain)"]
    S --> E["resolveDeepSeekEffort<br/>(what was asked for)"]
    M -->|resolved| A["--model deepseek-v4-pro<br/>or deepseek-flash"]
    M -->|nothing, phase set| W["⚠️ warn once, CLI default stands"]
    E -->|any effort| V["⚠️ warn once per phase<br/>no argv element"]
    F["Fable reroute / rate-limit ladder"] -->|provider-gated| G["⛔ skipped, logged once"]
    style G fill:#c9184a,stroke:#800f2f,color:#fff
```

### Model Fallback on Rate Limit

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — only
> Claude's descriptor defines `cheaperModel()`, so under Codex or Gemini no
> downgrade is attempted; the attempt returns `no-ladder-for-provider` and the
> worker warns once, naming the provider. DeepSeek defines no `cheaperModel()`
> either — `deepseek-flash` is a different model, not a cheaper rung of
> `deepseek-v4-pro` — so it takes the same `no-ladder-for-provider` path.

When the worker is rate-limited after exhausting retries, it automatically
downgrades to a cheaper model instead of failing:

```
fable  →  opus  →  sonnet  →  haiku  →  (fail)
```

- Enabled by default; disable via `enable_model_fallback: false` in
  `.config.json`
- **"Rate-limited" means the provider refused** (Issue #4114). The verdict is
  the provider's own failure classifier, which reads the CLI's error records
  (`is_error` result, stderr): category `rate-limit`, or an overloaded (529)
  upstream. The agent's transcript is never scanned. An exit-1 run whose last
  turns mention "retry", "limit" or "429" is an ordinary failure, not a step
  down the ladder. The warning names the matching refusal (redacted).
- **The ladder is the active provider's, not always Claude's** (Issue #365). The
  current model is resolved through the running provider's own chain, and the
  cheaper tier through that provider's ladder. Only Claude defines one today:
  under **Codex or Gemini** the attempt returns the distinct reason
  `no-ladder-for-provider` — never `already-cheapest`, which would read as "the
  run was already on the cheapest tier" — and the worker warns **once**, naming
  the provider, so an operator sees that no downgrade was attempted rather than
  inferring it from silence. Give a provider a ladder by adding `cheaperModel()`
  to its descriptor in `agent_provider.ts`.
- **Model-unavailable (export-control) downgrade.** When the requested tier is
  _unavailable or not permitted_ — rather than rate-limited —
  `detectModelUnavailable()` matches the error tail (403 / `permission_error`,
  "disabled", "not available", and the export-control "restricted"/"export
  control" wording naming the tier) and the loop downgrades **immediately, with
  no wait**, resolving the same `fable → opus` (Opus 4.8) hop. This fires for
  the requested tier however Fable was selected — the `planning`/`grill_me`
  phase defaults _and_ a per-repo `claude_model: "fable"` base tier. The
  substitution is **per-run and config keeps pointing at Fable**, so once Fable
  returns the next run requests it again with no manual change (self-heal) —
  there is no persistent "Fable is down" circuit-breaker.
- **Model-scoped usage limit steps down, with a cooldown** (Issue #5086). When
  the CLI's refusal names a tier
  (`You've reached your Fable limit. Switch to
  another model to continue.`,
  `You've hit your Fable weekly limit · resets …`),
  `detectModelScopedUsageLimit` matches it before the account-wide usage-limit
  check. The phase retries immediately, with no wait, one rung down on the same
  provider, and `WORK_DIR/.model_usage_cooldown.json` records a cooldown until
  the parsed reset, capped at an hour (an hour when no time is given). While it
  is active a later invocation that would run that tier starts on the next rung
  and logs `[model-cooldown]`; the entry clears by expiry. No
  `.rate_limit_signal` is written, so Claude work is not paused and no provider
  switch happens. With no cheaper rung (already on haiku, or fallback disabled)
  the call fails as an ordinary failure. Account-wide limits
  (`You've hit your
  limit`, a `weekly limit` naming no tier) keep the terminal
  pause.
- **A refused model with no cheaper rung moves provider** (Issue #4034). When
  the provider refuses the model and has no ladder, or is already on its
  cheapest rung, the same invocation is retried on the next provider in
  `agent_provider_fallback`. A ChatGPT login that does not offer a model is the
  usual case: Codex returns HTTP 400 "not supported when using Codex with a
  ChatGPT account" (Issue #4019). Where the refused model is a built-in default
  on a Codex ChatGPT login, the invocation is first retried once on Codex with
  no `--model` (Issue #4221, see the
  [Codex per-phase routing](#-codex-per-phase-routing) section's "ChatGPT
  login"); the provider switch applies only if that retry is refused too. The
  fallback resolves its own model for the phase and starts a fresh session. It
  is capped at one switch per invocation and logged as
  `[provider-fallback] <from> refused model … retrying
  on <to>`. With the list
  empty (pinned, the default) the run still gives up with
  `no cheaper fallback available`, as before. External orchestration role calls
  are the exception: the gate pins the role's provider, so a refusal ends that
  call on its own provider and is logged as
  `[provider-fallback] … the
  caller pinned the provider` (Issue #4986).
- Fallback transitions are recorded in credit logs as `fallbackFrom`:
  `runClaudeWithRetry` threads the pre-fallback model into the re-invocation via
  the `fallbackFrom` option, so the post-fallback `logInvocation()` records the
  original→cheaper transition and the daily-summary `byFallback` map (e.g.
  `opus→sonnet: 1`) is populated. This covers both the rate-limit and the
  model-unavailable fallback paths.
- Implementation:
  [`worker/deno/lib/model_fallback.ts`](../worker/deno/lib/model_fallback.ts),
  [`worker/deno/lib/claude_runner.ts`](../worker/deno/lib/claude_runner.ts)

### Two-stage planning self-critique flow

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — both
> turns are ordinary phase invocations, so they run on whichever provider is
> active; only the continuity between them differs (see
> [Session Resume](#session-resume)).

Planning runs **attack their own answer** before publishing. Rather than a
single agentic Claude call that creates sub-issues directly, a planning run is
two sequential `phase: "planning"` invocations — a draft turn and a
critique-and-publish turn — so the model receives its own draft as an artefact
to criticise rather than anchoring on the reasoning that produced it:

1. **Draft turn.** Claude produces the complete plan (sub-issue titles, bodies,
   acceptance criteria, dependency edges) as **text only** — it is explicitly
   forbidden from running `gh issue create` or closing the parent issue.
2. **Critique → revise → execute turn.** Resuming the same Claude session , the
   worker embeds the stage-1 draft as a **sanitised** artefact (the draft
   derives from untrusted issue text, so it is framed and passed through
   `sanitiseDelimiterPatterns`,) and instructs Claude to adversarially critique
   the draft — _what is wrong with this approach: missing work, mis-scoping,
   wrong dependencies, over-engineering, duplication, weak acceptance criteria_
   — revise the plan **once** (single iteration, KISS — no critique loop), and
   only then create the final sub-issues, post one summary comment, and close
   the parent. The critique text stays internal: **it is never posted** to any
   comment or issue body.

The flow is **never worse than the pre-two-stage single call**. If the draft
turn fails, times out, or returns an empty draft, the run falls back to the
original single-invocation planning prompt. If the draft turn disobeys and
creates real sub-issues despite the text-only instruction, those are accepted
and the critique turn is skipped. The existing three-tier sub-issue detection,
the zero-sub-issue retry, and `closePlanningIssue` all apply to the publish
turn's output unchanged.

```mermaid
sequenceDiagram
    participant W as Worker (planning_processor)
    participant C1 as Claude — draft turn
    participant C2 as Claude — critique + revise + execute
    participant GH as GitHub
    W->>C1: planning context (sanitised) — draft plan, NO side effects
    C1-->>W: draft plan text
    alt draft failed / empty / timed out
        W->>C2: single-invocation planning prompt (fallback)
    else draft created sub-issues directly
        Note over W,GH: accept them, skip the critique turn
    else draft ok
        W->>C2: sanitised draft + "attack this plan, revise once, then execute"
    end
    C2->>GH: gh issue create × N (final revised plan only)
    W->>GH: detect sub-issues, post summary + stats, close parent
    Note over W,GH: critique text is never published
```

Each turn is one planning-phase invocation, so a normal run records **two**
invocations (draft + publish), or **three** when the retry fires — the list the
stats section below aggregates over. The prompt assets live in
[`prompts/planning/`](../prompts/planning/); the worker always loads the latest
version at runtime.

- Implementation:
  [`worker/deno/lib/planning_processor.ts`](../worker/deno/lib/planning_processor.ts)

### Planning-run stats + degraded-model detection

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ✅ — the
> stats comment is posted for every provider, and since
> [#441](https://github.com/stSoftwareAU/VibeCoder/issues/441) the expected
> model is derived from the **invocation's own** provider routing
> (`provider.resolveModel(phase)`), not from Claude's chain. DeepSeek runs the
> Claude CLI with `--output-format stream-json`, so its served model **is**
> observed and is now judged against `deepseek-v4-pro` rather than `fable`; a
> genuinely wrong DeepSeek tier (`deepseek-flash` for `planning`) still flags.
> The served model is read from those same `stream-json` assistant lines, which
> Codex and Gemini do not emit, so their runs observe no served model and report
> `❓ unknown` rather than a degraded verdict.

Every planning run posts a short model-usage stats block on the parent issue and
computes a **degradation verdict**. The block reports the requested model, the
served model(s) the API declared, effort, token counts, turn count and duration
(when the CLI reports them), the number of planning invocations, and
`degraded: yes/no`.

A run is **degraded** when **no** planning-phase response was served by the
configured best planning model, or an explicit rate-limit fallback fired:

- **Expected model** is the configured best planning model. The
  `best_planning_model` config key (global, or per-repo via `repo_config`)
  **pins** a specific model the run is expected to be served by. When it is left
  empty — the default — the expected model is derived from the `planning` phase
  resolution chain of **the provider the invocation ran on**, by reusing that
  provider descriptor's
  [`resolveModel(phase)`](../worker/deno/lib/agent_provider.ts) (single source
  of truth, no duplicated chain), so a repo that deliberately routes planning to
  a different tier via `repo_config` is never falsely flagged. Set it to expect
  an exact model regardless of routing.
- **The chain is the provider's own, not Claude's** (Issue #441). Reading
  Claude's chain unconditionally was harmless while only Claude exposed a served
  model, but DeepSeek is carried on the Anthropic CLI: a `planning` run under
  `agent_provider: deepseek` compared served `deepseek-v4-pro` against expected
  `fable` and flagged itself degraded for a tier the operator never requested.
  The gate is the descriptor, never a `provider.id === "claude"` equality check
  — the same shape [#398](https://github.com/stSoftwareAU/VibeCoder/issues/398)
  established for the pre-flight reroute, one layer up.
- **Served-model match** is prefix/alias-aware: requested `fable` (or
  `claude-fable-5`) vs served `claude-fable-5-<date>` is **OK**; a served
  `claude-opus-*` alone is **degraded**.
- **The served-model rule is lenient at run level**. The verdict looks at the
  union of served models across every judged invocation: the run is degraded
  only when **none** of them match. A **mixed** run — Fable served part of the
  work, another tier served the rest — is therefore **not** degraded; the
  expected tier was still in play. This is the same rule `isMismatch()` in
  [`planning_run_aggregation.ts`](../worker/deno/lib/planning_run_aggregation.ts)
  applies to the fleet aggregate, so the per-run verdict and the aggregate can
  no longer disagree. Every served model is still listed in the stats comment,
  so partial service by a lower tier stays visible.
- **Explicit signals stay unconditional.** A recorded `fallbackModel`
  (rate-limit downgrade,) or `preflightDegraded` flag (pre-flight Fable
  reroute,) flags the run even on a mixed run where Fable also served. These are
  out-of-band signals the served-model data cannot contradict — silencing a
  known downgrade would report it as clean (fail-loud,).
- Only `phase: "planning"` invocations are judged — auxiliary calls (e.g.
  `summarise`/haiku helpers) never trigger the flag.

The served `model` field captured per-run is the only observable source of
truth. Stats land on the parent on **every** planning run: folded into the
existing summary comment on closure (one comment, less noise), or posted
standalone on a run that failed after at least one invocation. Posting is
non-fatal — a comment failure never fails the planning run.

The **effort** line is shown verbatim from the value the worker requested —
`max`/`xhigh`/`high`/`medium`/`low`, including the `xhigh` level from Issue 2620
— so an operator sees both _which model_ and _at what effort_ generated the
plan. Token counts are summed across every planning invocation in the run; turns
and duration appear only when the CLI reports them.

#### Example stats comment

A healthy run appends a block like this to the planning summary comment. The
example dates from when planning ran on the Fable 5 tier; on today's default
routing (Issue #2560) the requested model reads `opus` and the served model
`claude-opus-5-5`:

```markdown
## Planning run model stats

- **Requested model:** `claude-fable-5`
- **Served model(s):** `claude-fable-5-20250115`
- **Effort:** `high`
- **Planning invocations:** 2
- **Tokens:** input 48,210 · output 6,540 · cache write 12,800 · cache read
  31,400
- **Turns:** 14
- **Duration:** 3m 12s
- **Estimated cost (USD, estimate only):** ~$0.8500
  - `claude-fable-5-20250115`: $0.8500 — input $0.4800 · output $0.3300 · cache
    write $0.0300 · cache read $0.0100
- **Degraded:** no
- **Failure-Detection gate:** published 3 · offenders 0 · repaired 0 · still
  offending 0 · deferred 0
- **Failure-Detection repair:** 0ms
```

The two **Failure-Detection** lines (Issue #63) record what the presence gate
and its model-driven self-repair did on this run: how many sub-issues were
published and gated, how many offended, how many the repair fixed, how many it
could not, how many it deferred out of budget, and the wall-clock it spent. They
are emitted on **every** gate path — clean, fully repaired, and partially
repaired — with explicit zeros on a clean run, because a metric only emitted on
the unhappy path cannot distinguish "healthy" from "not reporting". That is why
the systemic scale of the missing-criterion defect was previously findable only
by grepping worker logs. A run that gated sub-issues but produced no model stats
(a recovery close that skipped Claude) still posts the block carrying these
counts.

The **estimate-only** cost block prices the recorded tokens against the shared
`MODEL_PRICING` table (`worker/deno/lib/token_usage.ts`) — the single source of
truth for rates — via `formatCostEstimateLines()`
(`worker/deno/lib/cost_estimate.ts`). Currency is USD: a Claude sub-bullet is
the rate Anthropic bills, while a non-Claude sub-bullet is the vendor's API
**list** price for the same tokens — labelled `(API-equivalent)` and never a
bill, because every non-Claude provider runs on a fixed-price subscription
(Issue #1923). The figure is always labelled an estimate. A run that mixes
models (e.g. a Fable→Opus fallback across invocations, or a Claude phase beside
a Codex one) is costed **per model**, each on its own sub-bullet, and the totals
are summed:

```markdown
- **Estimated cost (USD, estimate only):** ~$0.9100
  - `claude-fable-5-20250115`: $0.8500 — input $0.4800 · output $0.3300 · cache
    write $0.0300 · cache read $0.0100
  - `gpt-5-codex`: $0.0600 (API-equivalent) — input $0.0400 · output $0.0200 ·
    cache write $0.0000 · cache read $0.0000
```

Every figure runs through `formatUsd`, which uses four decimals below $1 and
two at or above it. The four columns are identical for every provider, so a
column the vendor does not bill — none of the three non-Claude vendors charges
a per-token cache write — renders `$0.0000`rather than being dropped, and the
four columns always sum to the per-model total. When a served model has no
pricing row at all its sub-bullet reads`
_pricing unknown_ `and the summary is
marked`(partial …)` rather than silently
costed at zero (fail-loud, Issue #3234). The block is omitted entirely when no
priced tokens were recorded.

When the same run is served by a different tier — and the expected tier served
**none** of it — the verdict line flips and names the reason:

```markdown
- **Degraded:** ⚠️ yes — served model `claude-opus-4-7` does not match expected
  `claude-fable-5`
```

When several non-matching tiers served the run, all of them are named:

```markdown
- **Degraded:** ⚠️ yes — no served model matches expected `claude-fable-5`
  (served: `claude-opus-4-7`, `claude-sonnet-4-5`)
```

An explicit rate-limit downgrade reads instead:

```markdown
- **Degraded:** ⚠️ yes — explicit rate-limit fallback to `claude-opus` (expected
  `claude-fable-5`)
```

When a planning invocation ran and produced output but **no** served model could
be observed (older Claude CLI versions omit `message.model`, or every assistant
line fails to parse), the verdict is **indeterminate** rather than a clean
`Degraded: no`. The verdict cannot legitimately assert health when it observed
no served model, so it reports `unknown` and the served-model line reads
`_none reported_`:

```markdown
- **Served model(s):** _none reported_
- **Degraded:** ❓ unknown — no served model observed (expected
  `claude-fable-5`); cannot confirm the run was served by the expected model
```

An indeterminate verdict is **not** a confirmed degradation: `degraded` stays
`false`, so the `degraded-model` label is **not** applied — only the stats line
changes, distinguishing "served model confirmed to match" from "served model
could not be captured". The indeterminate check is skipped when the expected
model itself is unresolvable (the routing chain resolved to the CLI default,).

#### `degraded-model` label lifecycle

When the verdict is degraded, the worker tags the **parent issue being planned
and every sub-issue that run created** with the non-reserved `degraded-model`
label, so silent model degradation is visible at a glance:

- **Not reserved.** `degraded-model` is a plain workflow-state label defined in
  [`label_definitions.ts`](../worker/deno/setup/label_definitions.ts) (colour
  `e99695`). It is **not** in `RESERVED_LABELS`, so `label_security.ts` does not
  strip it when the worker self-applies it. (`best-model` _is_ reserved and
  stripped on self-apply, which is why it cannot carry this signal —
  `degraded-model` is its non-reserved replacement.)
- **Create-if-missing.** The label is ensured once per degraded run (the same
  pattern used for `security`/`idle-task`), then added to the parent and each
  detected sub-issue number.
- **Non-fatal.** Every create/apply call is best-effort — a failure is logged
  and never aborts planning-run closure.
- **Worker never removes it.** Healthy runs apply nothing; a human clears the
  label after investigating, so the signal persists until triaged.

#### Interplay with effort and per-repo overrides

The **expected** model is whatever the `planning` phase resolution chain
requests (env var > per-repo `phase_model_overrides` > per-repo `claude_model` >
global overrides > `PHASE_MODEL_DEFAULTS.planning`), unless
`best_planning_model` pins an exact model. Because operators already steer
per-repo model and effort through `repo_config` and per-phase effort overrides,
a repo that _deliberately_ routes planning to a different tier is judged against
**its own** configured model and is never falsely flagged. Pin
`best_planning_model` only when you want a run flagged whenever it deviates from
one specific model regardless of routing.

- Implementation:
  [`worker/deno/lib/planning_run_stats.ts`](../worker/deno/lib/planning_run_stats.ts)
  (stats + verdict) and
  [`worker/deno/lib/planning_degraded_label.ts`](../worker/deno/lib/planning_degraded_label.ts)
  (label application), wired into
  [`worker/deno/lib/planning_processor.ts`](../worker/deno/lib/planning_processor.ts)

#### Grill-me degraded-model detection

The `grill_me` phase routes to the **same** Fable top tier as planning
(`DEFAULT_CLAUDE_MODEL_GRILL_ME = DEFAULT_CLAUDE_MODEL_TOP_TIER`) with the same
"plan-quality compounds across every downstream sub-issue" rationale, so a
silent Fable→Opus degradation on a requirements-interrogation round is exactly
the failure class this family surfaces. The detection helpers in
`planning_run_stats.ts` are therefore **phase-parametric**:
`resolveExpectedPlanningModel`, `assessDegradation`, and
`buildPlanningStatsSection` take a `phase` argument (default `"planning"`, so
the planning behaviour and the `## Planning run model stats` heading that
`planning_run_aggregation.ts` parses are unchanged). The grill-me path passes
`"grill_me"`, deriving its expected model from the `grill_me` routing chain — so
a repo that deliberately routes grill-me elsewhere is never falsely flagged, and
**no new config key** (`best_grill_me_model`) is introduced.

**Deliberate scoping difference.** Planning posts a stats block on **every**
run. Grill-me is an interactive, multi-round, human-facing clarification flow,
so a model-stats block after every healthy round would clutter the conversation
the developer is reading. Grill-me therefore applies the `degraded-model` label
**only on a degraded round**, and its stats block posts under a
`## Grill-me run model stats` heading. There are no sub-issues on a grill-me
round, so only the grill-me issue itself is labelled. Every GitHub operation is
non-fatal and never aborts the round.

> **Superseded in part by.** Healthy rounds no longer report _nothing_: they
> post the stats block **once per run**. See
> [One cost/model stats comment per run](#one-costmodel-stats-comment-per-run).

- Implementation:
  [`worker/deno/lib/grill_me_run_stats.ts`](../worker/deno/lib/grill_me_run_stats.ts)
  (`reportGrillMeDegradation`, reusing the phase-parametric helpers and the
  shared `degraded-model` label), wired into the success path of
  [`worker/deno/lib/grill_me_processor.ts`](../worker/deno/lib/grill_me_processor.ts)

#### Extended to the four reactive planning-shaped phases

The same grill-me shape now covers **all six** Fable-preferring planning-shaped
phases — the four reactive single-issue phases `refinement`, `revision`,
`question`, and `clarification` join `planning` and `grill_me`. A silent
Fable→Opus substitution on any of them was previously invisible; each now posts
a `## <Phase> run model stats` comment and applies the `degraded-model` label to
**the issue itself** (no sub-issue fan-out) **only on a degraded round** —
healthy Fable-served rounds apply no label, exactly like grill-me. (Since a
healthy round still posts its stats block once per run; only the label is
degraded-only.)

The verdict helpers are **not** forked: the four phases call the generic
[`reportPhaseDegradation`](../worker/deno/lib/phase_run_stats.ts), which reuses
the phase-parametric `buildDegradationReport` from `planning_run_stats.ts`.
`grill_me_run_stats.ts` also delegates to the generic, so all six phases share
one recorder.

**Two trigger paths, both honoured:**

- **Explicit pre-flight reroute** (the probe said Fable was unavailable, so the
  phase was dispatched on Opus @ `max`). The run carries an explicit
  `preflightDegraded` flag + reason, which `assessDegradation` now treats as a
  first-class degraded cause — flagged **even when the served model matches the
  (fable) expected model**, since the reroute deliberately leaves
  `buildClaudeModelArgs(phase)` resolving to `fable`.
- **Mid-run fallback** (the probe said available but the live call fell back to
  Opus @ `high`). Recorded via the existing served-model / `fallbackModel`
  checks now that these phases run the verdict. This path is an FYI only — no
  effort bump, no cache flip.

`planning`/`grill_me` recording is unchanged for the served-model and
rate-limit-fallback paths, and additionally honours the explicit pre-flight
flag. All recording is non-fatal: a `gh`/label failure logs a warning and never
aborts the phase.

- Implementation:
  [`worker/deno/lib/phase_run_stats.ts`](../worker/deno/lib/phase_run_stats.ts)
  (`reportPhaseDegradation`, `buildPhaseInvocations`), wired into
  [`refinement_processor.ts`](../worker/deno/lib/refinement_processor.ts),
  [`revision_processor.ts`](../worker/deno/lib/revision_processor.ts),
  [`question_processor.ts`](../worker/deno/lib/question_processor.ts), and
  [`clarity_assessment.ts`](../worker/deno/lib/clarity_assessment.ts). The
  explicit pre-flight signal originates in
  [`fable_routing.ts`](../worker/deno/lib/fable_routing.ts) and is carried on
  the run record by `claude_runner.ts`.

#### One cost/model stats comment per run

Only the planning close path posted stats on a healthy run. Every other phase
reported them **only when the round was degraded**, and a `work-on` issue —
auto-closed by its merged PR, with no worker attached at that moment — got
nothing at all. Most issues the Vibe Coder completed therefore carried no cost
indication.

Issue #3756 closed that gap with an **issue-scoped** guard: the first wrap-up to
reach the issue posted, and every later run stayed silent. On
[#762](https://github.com/stSoftwareAU/VibeCoder/issues/762) the winner was a
$1.34 grill-me round, so the `work-on` run that actually completed the issue —
16 follow-up issues and a PR — reported nothing. That is the defect #797
reported: the cost of the completed issue was invisible.

The guard is therefore **run-scoped** (Issue #797): the marker carries the run
id, and a post is suppressed only when _this run_ already posted. Every
completed run reports what it cost, a repeat post inside one run is still
suppressed, and from the second stats comment onward each block carries the
cumulative issue total so the issue's cost is readable without adding comments
up by hand.

**PR-cycle rounds post on the PR.** A `pr_feedback` round (a review reply) and a
`ci_fix` round (a red check) used to feed only the per-host tier counters, so
what a send-back cost was invisible on GitHub — the one place cost per merged PR
can be compared week over week. Each such round in which the agent ran now posts
the same block on **the PR** it worked on, headed
`## Pr-feedback run model stats` or `## Ci-fix run model stats`, costed through
the same attribution as an issue run (a resumed session included). A round that
pushed nothing still posts: it spent the tokens all the same. A round that never
reached the agent — the PR closed, the comment claimed elsewhere, the branch not
checked out — spent nothing and posts nothing. The marker's run id carries the
round (`<run id>.<phase>-<comment or check-run id>`), so a repeat post of the
same round inside one run is suppressed while a CI fix after a review reply in
the same run still reports its own cost; from the second round on, the block
carries the **PR total** across the PR's run-stats comments. The issue run's own
comment stays on the issue, so a PR's cost is its issue comment's figure plus
that PR total. Attributing the same cycles to the assignment in the run ledger
is a separate, open route,
[#3720](https://github.com/stSoftwareAU/VibeCoder/issues/3720).

```mermaid
flowchart TD
    A["Worker wraps an issue up<br/>or finishes a PR round"] --> B{"Which path?"}
    B -->|work-on| C["PR raised<br/>completion_phase.ts"]
    B -->|already complete| D["Worker closes the issue<br/>handle_no_changes_phase.ts"]
    B -->|grill-me / question /<br/>refinement / revision /<br/>clarification| E["Round finished<br/>phase_run_stats.ts"]
    B -->|pr_feedback / ci_fix| P["Round finished, on the PR<br/>postPrRoundRunStats()"]
    C --> F["postIssueRunStatsComment()"]
    D --> F
    E --> F
    P --> F
    F --> G{"Did <b>this run</b> already<br/>post its stats?"}
    G -->|yes| H["Skip — one per run"]
    G -->|no| I["Post the shared stats block<br/>+ run marker + issue total<br/>+ estimate disclaimer"]
    style I fill:#2d6a4f,stroke:#1b4332,color:#fff
    style H fill:#adb5bd,stroke:#6c757d,color:#000
```

- **No new format.** The block is the same `## <Phase> run model stats` render
  built by `buildDegradationReport` — the heading names the phase that posted it
  (`## Issue run model stats` for a `work-on` run).
- **Duplicate guard.** The comment carries a hidden
  `<!-- vibe-issue-run-stats run="<run id>" -->` marker and the guard matches
  that exact run. The run id is sanitised to `[A-Za-z0-9._-]` before it reaches
  the marker, so a malformed `VIBE_RUN_ID` can never close the comment early.
- **Cumulative issue total.** `tallyIssueCost()` sums the
  `Estimated cost (USD, estimate only)` line of every run-stats comment on the
  issue — including the pre-#3756 planning and degraded-round comments, matched
  by heading. A comment that carries no parseable figure marks the total
  `(partial)` rather than letting the sum read as complete.
- **Estimate disclaimer.** KISS on multi-worker coverage — no cross-worker
  aggregation infrastructure. Each comment states that the figures are an
  estimate covering the run that posted them, and that the total only sums the
  comments visible on the issue — or, on a PR-cycle round's comment, the round
  that posted it and the comments visible on the PR.
- **The run's Graft figures.** When the run collected a Graft bundle
  ([Graft repo-context injection](CONFIGURATION.md#-graft-repo-context-injection)),
  one extra bullet —
  `- **Graft:** ok — build 47 s, bundle 7,874 chars, 19,714
  nodes, 22,908 call edges`
  — is appended to the rendered block (Issue #2105). It carries no cost figure
  and is omitted entirely by a caller that has no outcome, so a run without
  Graft posts exactly the bytes it posted before.
- **The run's quality-gate attempt.** An implementation run appends one more
  bullet — `- quality gate: passed on attempt 1`, `passed on attempt 2`, or
  `- quality gate: failed` — naming which of the gate's two bounded attempts
  passed (Issue #2345). The wording is **stable and greppable by contract**: the
  advisor/executor pilot (#2320) counts its first-attempt pass rate off these
  exact strings, so re-casing or bolding the line empties the metric. A phase
  that runs no quality gate renders no such line, so its comment is unchanged.
- **The run's quality-gate stages.** Directly after the attempt line, an
  implementation run appends `- quality gate stages: …` (Issue #3726): each
  stage of the latest gate run grouped as `passed`, `skipped` and `failed`, for
  example
  ``passed: `deno lint`; skipped: `semgrep` (`semgrep: SKIPPED (offline)`)``. A
  SKIPPED stage carries its reason, taken from the stage's output, redacted and
  cut to one line, or `(no reason recorded)` when it left none. The line is
  absent for a phase with no gate, and the `quality gate:` line above is
  unchanged. The same text is logged as "Quality gate stage outcomes", so an
  audit can match a CI-only failure to a stage that was skipped locally.
- **The run's advisor/executor split.** Every implementation run appends a
  `- split: on` or `- split: off` bullet (Issue #2346), so pilot and control
  runs are separable when the numbers are read. A `split: on` run appends three
  more — `- executors dispatched: 3`, `- re-tasks issued: 1` and
  `- advisor edit calls: 0 (2 denied)` — read off that run's own stream-json
  (Issue #2344). Advisor edit calls are the violations (the `PreToolUse` guard
  denies them, so a healthy run reads `0`); denials, dispatches and re-tasks are
  how the pilot is measured. A `split: off` run carries the `split:` line and
  nothing else. Stable and greppable by contract, exactly like the quality-gate
  line above. A phase other than the implementation run renders no such line.
- **A split run's sub-agent tokens are costed at their own model's rates.** The
  advisor (Opus) and its executor and reviewer sub-agents (Sonnet, or Haiku when
  `issue_sub_agent_tier` resolves `"haiku"`) share one CLI invocation, so the
  run's `modelUsage` breakdown is attributed per served model rather than
  charging the whole invocation to the first one (Issues #2346, #3603). A run
  serving two or more models therefore lists each model's own token counts and
  its own cost line, and the estimated USD — and so the cumulative issue total,
  the per-tier fleet telemetry, and the daily credit log and spend ceiling
  (Issue #3616) — is their sum; the CLI's own `costUSD` figure is never used.
  The breakdown is trusted whenever every entry reads cleanly: on a split run
  the result's `usage` covers only the main session (or is all zero) while
  `modelUsage` covers every model, so a breakdown larger than the run's totals
  is expected rather than a fault. An entry that is not a usable object, or a
  counter that is present but not a non-negative number, discards the breakdown
  whole and charges the run to its primary model. An under-attributed remainder
  is charged to the primary model as a residual, so no token is lost. A run that
  served more than one model but recorded no readable breakdown is flagged
  `sub-agents: not costed` in the comment — its heading marked
  `(partial — see below)` — rather than presenting the advisor-only figure as
  the run's cost; cost data recorded before Issue #3603 counts the advisor only.
- **A resumed session is costed for its own invocation only.** The CLI's
  `modelUsage` is the whole session's running total — a resumed session's first
  result already carries every earlier invocation, retired models included — so
  the runner saves each session's totals under
  `$WORK_DIR/.claude-sessions/model-usage/` and a resumed invocation records
  only the difference. With no saved baseline (a session opened before the
  baseline existed, a forked session) or totals that went backwards (a
  `/clear`), the breakdown is withheld: the run is costed from `usage` and a
  multi-model run is flagged `sub-agents: not costed`. Issue-run cost data
  recorded between Issue #3603 (merged 2026-10-11) and this fix re-billed the
  stream's history on every resumed invocation and over-states the spend.
- **Degraded rounds are exempt from the guard.** The `degraded-model` label must
  never appear without the figures that justify it, so a degraded round posts
  unconditionally.
- **Human-closed issues with no worker run get no comment** — there is no worker
  to post one.
- Purely non-fatal: a listing or comment failure is logged and never aborts the
  phase, and is reported as a failure rather than silently read as "posted".

- Implementation:
  [`worker/deno/lib/issue_run_stats_comment.ts`](../worker/deno/lib/issue_run_stats_comment.ts)
  (`buildIssueRunStatsComment`, `postIssueRunStatsComment`,
  `ghIssueCommentLister`, `ghPrCommentLister`), wired into
  [`phase_run_stats.ts`](../worker/deno/lib/phase_run_stats.ts) (all six
  planning-shaped phases, and `postPrRoundRunStats` for the PR-cycle rounds of
  [`pr_feedback_processor.ts`](../worker/deno/lib/pr_feedback_processor.ts) and
  [`pr_ci_processor.ts`](../worker/deno/lib/pr_ci_processor.ts)),
  [`phases/completion_phase.ts`](../worker/deno/lib/phases/completion_phase.ts)
  (PR-raise time),
  [`phases/handle_no_changes_phase.ts`](../worker/deno/lib/phases/handle_no_changes_phase.ts)
  (already-complete close), and
  [`phases/execute_phase.ts`](../worker/deno/lib/phases/execute_phase.ts) (a run
  failed on a safety refusal, Issue #3406). The `work-on` run's invocations are
  captured by `recordClaudeRunStats` in
  [`phases/execute_phase.ts`](../worker/deno/lib/phases/execute_phase.ts).

#### One-off vs systemic: the fable→Opus mismatch was systemic

FLEET was the first planning run to post model stats, so a single data point
could not tell whether the `fable`→`claude-opus-4-8` substitution was a one-off
blip (transient capacity) or systemic. As more runs reported, the answer became
unambiguous: **systemic**.

Observed planning runs (requested `fable`, served model the API declared):

| When (UTC)       | Repo / issue                  | Requested | Served            | Degraded |
| ---------------- | ----------------------------- | --------- | ----------------- | -------- |
| 2026-06-12 22:32 | `stSoftwareAU/private-repo-1` | `fable`   | `claude-opus-4-8` | yes      |
| 2026-06-13 00:04 | `stSoftwareAU/private-repo-1` | `fable`   | `claude-opus-4-8` | yes      |
| 2026-06-13 06:55 | `stSoftwareAU/VibeCoder`      | `fable`   | `claude-opus-4-8` | yes      |

Three of three `fable` planning runs across two repos were served
`claude-opus-4-8` (100% mismatch). The **root cause is external and
documented**: on 2026-06-12 Anthropic globally disabled Fable 5 (and Mythos 5)
under a US government export-control directive. VibeCoder routes its top-tier
phases (`planning`, `grill_me`) to Fable 5, so every such run is served Opus for
the duration of the outage — not a transient capacity blip. The host-level fix
reflects this severity: completes the automatic Fable-unavailable → Opus 4.8
fallback with self-heal once Fable is restored, documents the behaviour, and
adds the regression test.

The verdict is reproducible from the existing per-run stats with the lightweight
aggregator
[`worker/deno/lib/planning_run_aggregation.ts`](../worker/deno/lib/planning_run_aggregation.ts):
`parsePlanningStatsComment()` reads a "Planning run model stats" comment body
and `summarisePlanningRuns()` folds a list into a one-off-vs-systemic verdict
(`systemic` when ≥2 `fable` runs mismatch at ≥80%, `inconclusive` on a single
mismatch, `one-off` when isolated, `none` when all served `fable`). It reuses
the existing comment format and the daily credit summary — it does **not** add a
new dashboard.

### Fable-unavailable auto-fallback + self-heal

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ — Fable
> is an Anthropic tier with no Codex or Gemini equivalent; under those providers
> the probe runs their own CLI with `--model fable`, fails, and is classified
> optimistically as `available`, so nothing is rerouted or flagged. DeepSeek has
> no Fable tier either — its endpoint cannot resolve the alias, so the probe
> fails there too and is read optimistically as `available`.

The eight **Fable-preferring** planning-shaped phases — `planning`, `grill_me`,
`refinement`, `revision`, `question`, `clarification`, `quorum` and
`quorum_judge` — request **Fable 5** (`claude-fable-5`) because plan quality
compounds across every downstream sub-issue or run. When Fable 5 is **globally
unavailable** — the export-control suspension documented in the
[one-off vs systemic](#one-off-vs-systemic-the-fableopus-mismatch-was-systemic)
section above, an account suspension, an HTTP `403`, or a silent server-side
substitution — the worker does **not** fail those runs and does **not** need an
operator to repoint the config. It serves the run on **Opus 4.8**, flags it, and
self-heals the moment Fable returns. The behaviour is assembled from existing
parts — the pre-flight probe, the in-run model-unavailable fallback, and
degraded detection (extended to `grill_me` in and to the four reactive phases
in) — so this section ties them into one coherent story. It is separate from the
per-model usage cooldown under
[Model Fallback on Rate Limit](#model-fallback-on-rate-limit): that one reacts
to a tier's usage limit and expires with it, whereas this one handles Fable
being unavailable to the account altogether.

#### Three manifestations, all covered

Fable being unavailable is caught at three points — once **before** the run and
twice **during** it. The effort behaviour differs by point: the **pre-flight
reroute bumps effort to `max`**; both **mid-run fallbacks keep the requested
`high` effort** (record-only, KISS — no bump, no cache flip).

1. **Pre-flight reroute (before the call).** When the cached Fable-availability
   probe — a new check type in the 15-minute health cache — already says
   `unavailable`, the phase is rerouted **before dispatch** onto **Opus at `max`
   effort** and flagged degraded via an explicit signal, so no first Fable call
   is wasted. This is the deliberate `high` → `max` "request the higher effort"
   bump. Full rules in [Pre-flight Fable reroute](#pre-flight-fable-reroute).
2. **Outright unavailable / `403` / suspended error (during the run).** The CLI
   exits non-zero with model-access wording. `detectModelUnavailable()`
   (matching `MODEL_UNAVAILABLE_RE` over the error tail in
   [`claude_executor.ts`](../worker/deno/lib/claude_executor.ts)) recognises it
   _before_ the rate-limit path — this error is terminal for the current model,
   so retrying Fable is futile. The run falls back **immediately, with no wait**
   to the next tier via `attemptModelFallback()`
   ([`model_fallback.ts`](../worker/deno/lib/model_fallback.ts),
   `fable → opus → sonnet → haiku`), wired into the retry loop in
   [`claude_runner.ts`](../worker/deno/lib/claude_runner.ts), keeping the
   requested `high` effort. The transition is recorded in the credit log as
   `fallbackFrom` and logged as a `MODEL_UNAVAILABLE` security event.
3. **Silent served-model substitution (during the run).** The run "succeeds" but
   the API serves a different model than requested (requested `fable`, served
   `claude-opus-4-8`). No error fires, so the fallback path is never taken —
   instead the **degraded-model served-model check** catches it: no per-response
   served `model` field in the run passes the prefix/alias-aware match against
   the expected top-tier model, and the run is flagged degraded (see below). A
   run the expected tier served _part_ of is not flagged. Effort is left
   unchanged.

#### Flagging — `degraded-model` label + model-stats comment

Any of the three manifestations flags the run so an operator can see the
substitution is expected, automatic, and temporary rather than a
misconfiguration. The flagging now covers **all six** Fable-preferring
planning-shaped phases (extended from planning + grill_me by):

- A **model-stats comment** is posted on the issue under a
  `## <Phase> run model stats` heading — e.g. `## Planning run model stats`,
  `## Grill-me run model stats`, `## Refinement run model stats` — naming the
  requested model, the served model(s), and a `Degraded: ⚠️ yes — …` verdict
  line that states the reason (a pre-flight reroute, a served-model mismatch, or
  an explicit fallback to a cheaper tier).
- The non-reserved **`degraded-model` label** is applied — for `planning`, the
  parent plus every sub-issue it created; for `grill_me` and the four reactive
  phases (`refinement`, `revision`, `question`, `clarification`), the issue
  itself and only on a degraded round. It is not in `RESERVED_LABELS`, so it
  survives self-apply; the worker never removes it — a human clears it after
  triage. The verdict and label logic is the phase-parametric detection in
  [`planning_run_stats.ts`](../worker/deno/lib/planning_run_stats.ts), reused
  for `grill_me` via
  [`grill_me_run_stats.ts`](../worker/deno/lib/grill_me_run_stats.ts) and for
  the four reactive phases via
  [`phase_run_stats.ts`](../worker/deno/lib/phase_run_stats.ts).

#### Self-heal — no persistent "Fable down" switch

The substitution is **per-run**. Config keeps pointing at Fable throughout: the
six Fable-preferring resolution chains still resolve to `fable`, every new run
requests Fable again, and the fallback/served-model check only fires while Fable
is actually unavailable. **There is deliberately no persistent "Fable down" flag
to set or clear.** Once Anthropic restores Fable 5, the very next run is served
Fable, the served-model check passes, no stats comment or `degraded-model` label
is emitted, and routing is back to normal with **zero manual intervention**. The
only lingering artefact is the `degraded-model` label on issues touched during
the outage, which a human clears once they have confirmed the cause.

The **pre-flight probe is best-effort** and never gets in the way:

- Fable unavailability never fails the health check or blocks the worker — the
  probe only _routes_, it does not gate.
- A transient probe error is treated as **"available"**, so a Fable-preferring
  phase still attempts Fable and the mid-run fallback (manifestations 2 and 3
  above) remains the safety net.
- A **stale `available`** verdict self-corrects the same way — the phase
  requests Fable, the live call falls back, and the run is still flagged
  degraded.
- There remains **no persistent "Fable down" switch**: routing self-heals as
  soon as the next probe (or the next live call) sees Fable return.

```mermaid
flowchart TD
    A["Fable-preferring phase run<br/>requests Fable 5"] --> B{Fable available?}
    B -- Yes --> C["Served by Fable 5<br/>verdict: not degraded<br/>no label, no stats comment"]
    B -- "No — 403 / suspended / error" --> D["detectModelUnavailable →<br/>attemptModelFallback (no wait)<br/>fable → opus 4.8"]
    B -- "No — silent substitution" --> E["served model ≠ requested<br/>degraded served-model check"]
    D --> F["Run completes on Opus 4.8<br/>flag: degraded-model label<br/>+ model-stats comment"]
    E --> F
    F --> G["Config still points at Fable<br/>(per-run only — no 'Fable down' switch)"]
    C --> G
    G -.->|"next run, Fable restored"| A
```

- Implementation: [`claude_runner.ts`](../worker/deno/lib/claude_runner.ts)
  (retry loop + model-unavailable branch),
  [`claude_executor.ts`](../worker/deno/lib/claude_executor.ts)
  (`detectModelUnavailable` / `MODEL_UNAVAILABLE_RE`),
  [`model_fallback.ts`](../worker/deno/lib/model_fallback.ts)
  (`attemptModelFallback`, `MODEL_FALLBACK_MAP`),
  [`planning_run_stats.ts`](../worker/deno/lib/planning_run_stats.ts) and
  [`grill_me_run_stats.ts`](../worker/deno/lib/grill_me_run_stats.ts) (degraded
  verdict + flagging).

### Pre-flight Fable reroute

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ❌ —
> neither has a Fable tier to reroute off, and since
> [#398](https://github.com/stSoftwareAU/VibeCoder/issues/398) the chokepoint is
> **provider-gated**: a Codex or Gemini invocation keeps its own routing under a
> Fable outage, is never flagged `preflightDegraded`, and the skipped reroute is
> logged once per provider. The gate matters most for DeepSeek: `--model opus`
> is a well-formed flag to the Anthropic CLI it runs, so an ungated reroute
> would reach DeepSeek's endpoint as a mid-run unresolvable-model error
> ([#417](https://github.com/stSoftwareAU/VibeCoder/issues/417)).

The mid-run fallback above self-corrects **after** a wasted first Fable call. A
**pre-flight** reroute avoids even that wasted call: when the cached Fable probe
([`health_check_cache.ts`](../worker/deno/lib/health_check_cache.ts) →
`readFableAvailability`) already says Fable is **unavailable**, a
Fable-preferring phase is dispatched straight onto **Opus at `max` effort** for
that one invocation, and the run is flagged **degraded** with the reason
`fable-unavailable (pre-flight health probe)`.

- **The eight Fable-preferring phases** — `planning`, `grill_me`, `refinement`,
  `revision`, `question`, `clarification`, `quorum`, `quorum_judge` — are the
  only phases eligible. Every other phase (issue, ci_fix, pr_feedback, health,
  …) is never rerouted.
- **Provider-gated** (Issue #398). `opus` is an Anthropic tier alias, so the
  reroute fires only when the **invocation's** provider routes that phase to the
  Fable tier. A Quorum draft naming `agentProvider: "codex"` — or any invocation
  under Gemini — keeps its own routing and is **not** flagged degraded for a
  tier it never requested. The gate is on the resolved tier, not on the provider
  id, so a fourth provider carrying a Fable tier needs no edit. Skipping the
  reroute is logged once per provider per worker process (`[fable-routing] …`),
  never in silence.
- **The gate, not the CLI, is the defence** (Issue #417). Codex and Gemini
  reject an unresolvable `--model` at their own CLI's argument layer, which
  masks how much the gate carries. A provider carried on the **Anthropic CLI**
  pointed at another vendor's endpoint — DeepSeek (Issue #396) — has no such
  backstop: `--model opus` is a well-formed flag that the CLI forwards happily,
  so an ungated reroute would surface as a remote unresolvable-model error
  mid-run, attributed to a tier the operator never requested. The
  descriptor-derived gate is therefore exercised once per registered provider in
  [`fable_preflight_deepseek_gate_test.ts`](../worker/deno/tests/fable_preflight_deepseek_gate_test.ts),
  so a provider registered without it fails `deno test` rather than the next
  Fable outage.
- **Effort semantics.** The pre-flight reroute bumps effort to `max` ("request
  the higher effort"). This is distinct from the mid-run fallback, whose effort
  is left **unchanged** — the two paths never interfere.
- **Override wins.** The reroute fires only for **default routing**. If an
  operator has moved the phase off the Fable tier (its resolved model is no
  longer `fable`) or pinned an explicit effort, the probe does not second-guess
  the pin — no reroute. The default `CLAUDE_MODEL_<PHASE>=fable` env export is
  _not_ treated as an operator override, since it merely surfaces the built-in
  default; the reliable signal is the **resolved model tier**.
- **Regression guard.** The override is applied at the **invocation layer** (an
  explicit `model`/`effort` on the run options passed to `runClaudeWithRetry`),
  never by rewriting `PHASE_MODEL_DEFAULTS`. So
  `buildClaudeModelArgs("planning")` still resolves to `fable` and the
  served-vs-expected degraded check keeps working. The pre-flight degraded flag
  is threaded onto the run record (`ClaudeRunResult.preflightDegraded` /
  `preflightDegradedReason`) as an **explicit** signal the recording sub-issue
  consumes — it never depends on a served-model mismatch.

```mermaid
flowchart TD
    A["Fable-preferring phase<br/>dispatched via runClaudeWithRetry"] --> P{"Does this invocation's provider<br/>route the phase to the Fable tier?"}
    P -- "no (codex / gemini)" --> F["Keep the provider's own routing<br/>NOT degraded; logged once (#398)"]
    P -- "yes (claude)" --> B{"Cached Fable verdict?"}
    B -- "available / unknown" --> C["Request Fable at normal effort<br/>(mid-run fallback still guards a live loss)"]
    B -- "unavailable" --> D{"Explicit operator<br/>model / effort override?"}
    D -- "yes (pinned)" --> C
    D -- "no (default routing)" --> E["Reroute: --model opus --effort max<br/>run flagged degraded (pre-flight)"]
```

- Implementation: [`fable_routing.ts`](../worker/deno/lib/fable_routing.ts)
  (`resolveFablePreflightRouting`, `applyFablePreflightRouting`,
  `providerRoutesToFableTier`, `warnProviderHasNoFableTier`,
  `FABLE_PREFERRING_PHASES`), wired at the single `runClaudeWithRetry`
  chokepoint in [`claude_runner.ts`](../worker/deno/lib/claude_runner.ts), with
  the explicit-effort predicate `hasExplicitEffortOverride` in
  [`claude_executor.ts`](../worker/deno/lib/claude_executor.ts).

---

## Session Management

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — the
> per-repo session store holds `.claude/` only, so persistence, allowlisting,
> milestone branching and compaction are Claude's; Codex and Gemini keep their
> own CLI state in their own home directories and get CLI-level continuity
> through their own resume flags. DeepSeek runs the Claude CLI, so the per-repo
> `.claude/` store applies to it as written; its transcripts sit in its own
> `CLAUDE_CONFIG_DIR`, kept apart from Claude's so `--resume` cannot cross the
> two.

VibeCoder maintains persistent Claude sessions per repository and per work
stream. Each phase invocation is a subprocess call to the Claude CLI, but the
`.claude/` session directory is preserved between invocations so that context
from previous work (learnt conventions, codebase familiarity) carries forward.

### Per-Repository Session Persistence

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — the
> store saves and restores `${repoPath}/.claude` alone; no Codex or Gemini state
> is copied per repository, so those agents carry only whatever their own CLI
> persists in the container home. DeepSeek writes the same
> `${repoPath}/.claude`, so its session state is saved and restored unchanged.

Claude session state (the `.claude/` directory) is stored in a per-repo session
store, isolated so that sessions are never shared across repositories. This
replaced the earlier blanket deletion of `.claude/` on every invocation.

**Directory structure:**

```
${workDir}/.claude-sessions/
  └── ${owner}/
      └── ${repo}/
          ├── default/          # Default branch session
          ├── milestone-1/      # Milestone 1 session
          └── milestone-42/     # Milestone 42 session
```

**Session lifecycle:**

1. **Restore** — Before Claude runs, the stored session is copied from the
   per-repo store into `${repoPath}/.claude`. If no stored session exists,
   Claude starts with a clean state.
2. **Execute** — Claude CLI runs with the restored session context available.
3. **Save** — After Claude finishes, the `.claude/` directory is copied back to
   the per-repo store, preserving any new context for the next invocation. Both
   the restore and the save copy only allowlisted session data (see
   [Session Persistence Allowlist](#session-persistence-allowlist)).
4. **Cleanup** — Size and age limits are enforced on each save (see
   [Session Compaction](#session-compaction)).

Implementation:
[`worker/deno/lib/session_manager.ts`](../worker/deno/lib/session_manager.ts)

### Session Persistence Allowlist

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — the
> allowlist filters the `.claude/` copy on both legs; nothing of Codex's or
> Gemini's state is copied by the worker, so there is nothing for it to filter.
> The same copy, and the same filter, apply to a DeepSeek run.

`.claude/` sits inside the working tree the Claude CLI runs in, so the model can
write anything there — including `settings.json`, whose `hooks` entries are
shell commands the CLI executes. Copying the directory wholesale gave
model-authored content a foothold that survived across runs and never appeared
in a pull request diff.

Every leg of the copy — save, restore, milestone seeding and old-style migration
— now carries **only allowlisted session data**:

| Allowed                                                                                             | Blocked                                                                                        |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Top-level `session*.json`, `projects*.json`, `history*.jsonl`, `todos*.json`, `memory*.json`        | `settings.json`, `settings.local.json`, any `settings*` file at any depth                      |
| `projects/`, `sessions/`, `todos/`, `history/`, `memory/` and their `.json`, `.jsonl`, `.txt` files | `hooks/`, `agents/`, `commands/`, `skills/`, `shell-snapshots/`, any other top-level directory |
| Plain names (`[A-Za-z0-9._-]`)                                                                      | Dotfiles, `..` traversal, symlinks, and any other extension (`.sh`, `.ts`, `.md`, …)           |

```mermaid
flowchart LR
    W[".claude/ in working tree"] -- allowlist --> S["session store"]
    S -- allowlist --> W
    W -. "settings.json, hooks/, scripts" .-> X["dropped + logged<br/>[SECURITY] SESSION_ENTRY_BLOCKED"]
    S -. "poisoned store entries" .-> X
    style X fill:#9d0208,stroke:#6a040f,color:#fff
```

Filtering both legs means a store poisoned before this gate existed is
neutralised on the way back in, not just on the way out. Blocked entries are
logged as `[SECURITY] [SESSION_ENTRY_BLOCKED]` rather than dropped silently.

Implementation:
[`worker/deno/lib/session_file_policy.ts`](../worker/deno/lib/session_file_policy.ts)

### Milestone-Aware Session Branching

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — the
> per-milestone directories hold Claude sessions; a Codex or Gemini run has no
> milestone branch and no copy-on-first-use, keeping one CLI state per container
> instead. DeepSeek shares the same per-milestone directories.

Each work stream gets its own session directory. This ensures milestone work
does not pollute the default branch session with milestone-specific context,
while still giving milestones a useful starting point.

- **Default branch work** — session stored in `${owner}/${repo}/default/`
- **Milestone work** — session stored in
  `${owner}/${repo}/milestone-${milestoneId}/`

**Copy-on-first-use:** When the worker first processes an issue for a milestone,
it copies the default branch session to create the milestone's initial session.
Subsequent milestone invocations use the milestone's own session independently —
no re-copy from default.

If no default branch session exists when a milestone starts, the milestone
begins with a clean session.

**Migration:** Sessions created before (stored directly in `${owner}/${repo}/`
without a `default/` subdirectory) are automatically migrated to the new
`default/` location on first access.

### Session Compaction

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — the
> size and age limits are enforced over the `.claude-sessions/` store; Codex and
> Gemini state sits outside it and is bounded only by the container's own
> lifetime. DeepSeek's copy is bounded by the same size and age limits.

Session stores grow over time as Claude accumulates context. To prevent
unbounded growth, VibeCoder implements a **three-tier progressive compaction**
strategy that automatically escalates from least to most aggressive until the
session is under the size threshold.

| Limit            | Default        | Config Key            |
| ---------------- | -------------- | --------------------- |
| **Maximum size** | 50 MB per repo | `maxSessionSizeBytes` |
| **Maximum age**  | 7 days         | `maxSessionAgeDays`   |

#### Compaction Levels

| Level | Name         | What It Removes                                                                                                    |
| ----- | ------------ | ------------------------------------------------------------------------------------------------------------------ |
| **1** | **Soft**     | Cache and temporary directories: `tmp/`, `temp/`, `cache/`, `.cache/`, `.tmp/`, `tool-outputs/`, `intermediate/`   |
| **2** | **Moderate** | Soft cleanup first, then files older than `maxSessionAgeDays`, then oldest files by size until under the threshold |
| **3** | **Hard**     | Deletes the entire session directory for a fresh start                                                             |

#### Auto-Escalation

When a session exceeds `maxSessionSizeBytes`, compaction auto-escalates:

```
Measure session size
  → Under limit?  → No compaction needed
  → Over limit?
      → Apply Level 1 (soft)
          → Under limit?  → Done
          → Still over?
              → Apply Level 2 (moderate)
                  → Under limit?  → Done
                  → Still over?
                      → Apply Level 3 (hard) — full reset
```

#### Age-Based Cleanup

When `compactAllSessions()` runs against the session store, it first checks each
work stream session's age. If the newest file in a session directory is older
than `maxSessionAgeDays`, the entire session is removed — regardless of size.
This prevents stale sessions from accumulating for repositories the worker no
longer processes.

**Trigger:** Compaction runs automatically before session restore during the git
setup phase. It also runs when `compactAllSessions()` is called against the full
`.claude-sessions/` store.

**Empty directory cleanup:** After file removal, any empty directories left
behind are cleaned up automatically (bottom-up traversal).

Implementation:
[`worker/deno/lib/session_compaction.ts`](../worker/deno/lib/session_compaction.ts)

### Session Resume

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — one
> worker-level switch and phase count drives all four, but the mechanism
> differs: Claude starts a phase under `--session-id <uuid>` and continues it
> with `--resume <uuid>`, Codex captures the CLI thread and continues it with
> `codex exec resume <SESSION_ID>` (never `--last`), and Gemini starts under the
> worker-generated `--session-id <uuid>` and continues it with `--resume <id>`
> (never `latest`). DeepSeek takes Claude's `--session-id <uuid>` /
> `--resume <uuid>` — the same mechanism, on its own `CLAUDE_CONFIG_DIR`, so a
> Claude transcript is never replayed into a DeepSeek run and back.

While [per-repository session persistence](#per-repository-session-persistence)
preserves the `.claude/` directory between invocations (file-system-level
state), **session resume** provides **CLI-level session continuity** across the
phases of one issue and, for implementation and planning runs, across the
successive issues of a **stream**. This allows subsequent phases (e.g., quality
check after implementation) — and the next issue of the same milestone — to
build on conversation context already established, rather than starting from
scratch.

#### How It Works

Session resume uses the Claude CLI's `--session-id` and `--resume` flags:

| Phase                                                 | CLI Flags           | Effect                       |
| ----------------------------------------------------- | ------------------- | ---------------------------- |
| **First phase** (e.g., clarification)                 | `--session-id <id>` | Creates a new named session  |
| **Subsequent phases** (e.g., implementation, quality) | `--resume <id>`     | Resumes the existing session |

The two flags name two different things: `--session-id` is the id a **new**
conversation is created under, `--resume <id>` continues an existing one.
Pairing them (`--session-id <id> --resume`) asks the CLI for a fork, and Claude
Code 2.1.261 refuses it at start-up unless `--fork-session` is also given —
every resumed phase died 0.1 s after spawn until the worker sent the
continuation form (Issue #1580).

Codex names its own thread. The first phase of an issue is a plain `codex exec`;
later phases send `codex exec resume <SESSION_ID>` with the id captured from the
previous run of **this** issue. `--last` is never used: concurrent slots share a
working directory and would otherwise resume each other's sessions (Issue
#1699). A stored Claude UUID is never fed to Codex, and a Codex thread is never
passed as Claude's `--resume`.

Gemini takes the worker-generated UUID, the same one Claude does (Issue #5342).
The first Gemini phase of an issue starts its session with
`--session-id <uuid>`; a later phase sends `--resume <id>` only when the
recorded state names `gemini` as its provider, using the id the Gemini CLI
reported back (adopted by `adoptProviderSession`). State recorded by another
provider starts a fresh Gemini session with `--session-id` — a non-UUID foreign
id, such as a Codex thread, is replaced by a fresh UUID. The two flags are never
sent together (the CLI rejects the pair) and `latest` is never sent, so
concurrent slots never resume each other's session: continuity is per issue, not
per container. When the CLI refuses the flags at start-up — `--session-id`
naming a session that already exists, or `--resume` naming one missing from the
Gemini home (a re-claim on a new container) — the run is retried once without
session flags, as Claude's refusals are, so it loses continuity rather than
failing. `geminiSessionFlags` in `worker/deno/lib/session_resume.ts` chooses the
flags and `buildGeminiArgs` in `worker/deno/lib/gemini_executor.ts` emits them.

#### Session ID — a UUID (Issue #204)

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ✅ · `deepseek` ✅ — the
> worker supplies a session id to Claude, Gemini and DeepSeek; Codex names its
> own sessions, so there is no id for the worker to generate, validate or have
> rejected. Gemini is handed the worker-generated UUID with `--session-id`
> (Issue #5342); DeepSeek is handed the same id because it is the same CLI as
> Claude.

`generateSessionId()` returns a `crypto.randomUUID()`. The Claude CLI validates
`--session-id` as a UUID and refuses anything else:

```
Error: Invalid session ID. Must be a valid UUID.
```

It exits ~0.2 s after spawn, before reaching a model call. The worker previously
generated `{sanitised-repo}-{issue-number}-{timestamp}`, so **every** planning
draft and publish turn died instantly and only the legacy sessionless retry did
any work.

The repository/issue identity lives in the resume-state **file name**
(`.claude-sessions/resume/<owner>-<repo>-<issue>.json`), not in the session ID.
A persisted entry whose `sessionId` is not a UUID was written before this fix:
`loadResumeState()` drops the ID and keeps the entry, so the checkpointed branch
still resumes but without `--resume`.

#### Recovering from a rejected session ID

If the CLI ever refuses a session ID again, `runClaudeWithRetry()` recognises
the refusal, drops the session flags and retries once, at `WARNING` — the run
continues without CLI session continuity rather than failing, and never
silently.

```mermaid
flowchart TD
    A[Invoke agent<br/>--session-id UUID] --> B{Exit non-zero?}
    B -- no --> C[Success]
    B -- yes --> D{stderr says<br/>Invalid session ID?}
    D -- no --> E[Ordinary failure path<br/>rate limit / model / report]
    D -- yes --> F[WARN + INVALID_SESSION_ID<br/>drop session flags]
    F --> G[Retry once, no session flags]
    G --> H{Exit non-zero?}
    H -- no --> C
    H -- yes --> E
```

#### Phase Counting

A `SessionResumeState` object tracks the current phase count:

1. `createSessionResumeState()` — initialises state with `phaseCount: 0`
2. First phase: `buildSessionResumeFlags()` returns `--session-id` only (since
   `phaseCount === 0`)
3. `recordPhaseCompletion()` — increments `phaseCount` after each successful
   phase
4. Subsequent phases: `buildSessionResumeFlags()` returns both `--session-id`
   and `--resume` (since `phaseCount > 0`)

#### Configuration

| Key                     | Type    | Default | Description                                                             |
| ----------------------- | ------- | ------- | ----------------------------------------------------------------------- |
| `enable_session_resume` | boolean | `true`  | Per-stream conversations, the stream locks and the per-issue compaction |

Session resume is **enabled by default** (Issue #2339): the stream machinery is
in place, so a host with no explicit value runs with it on. Turn it off in
`.config.json`:

```json
{
  "enable_session_resume": false
}
```

**Benefit:** Preserves conversation context between clarification → planning →
implementation → quality check phases, and across the successive issues of one
stream, reducing redundant context rebuilding and improving response quality as
later phases can reference earlier decisions.

**What it turns on:** one conversation per **stream** — per (repository,
milestone), plus one blank stream per repository, never shared between
repositories — joined by implementation and planning runs only; the fleet-wide
milestone lock and the per-host blank lock; stream affinity with its five-minute
grace; and the per-issue compaction below. Turning it off returns every run to a
per-issue session with no stream record, no stream lock and no compaction;
milestone-close housekeeping still sweeps worktrees and branches either way. The
full model is in
[CONFIGURATION.md § Session Resume](CONFIGURATION.md#-session-resume).

#### Compaction behaviour by provider

A resumed stream conversation has carried every issue of that stream so far, so
it is compacted before each new issue's first phase (Issue #2337). What that
costs depends on the provider:

| Provider                        | Behaviour                                                                                                                                                                                                                                                                                                                                                               | Logged as                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `claude`, `deepseek`            | One CLI, so one lever: `/compact` is sent as the prompt of a `--resume` print run, and the session transcript under `CLAUDE_CONFIG_DIR` is then **checked** for a new `compact_boundary` record. The transcript is append-only, so the file grows when it works (Issue #4116).                                                                                          | `compaction: /compact`                         |
| `claude`, `deepseek` (unproven) | Anything short of that proof — no new boundary, a non-zero `/compact` run, a transcript that cannot be read, a spawn that failed — starts the issue on a new session instead of resuming the uncompacted one. No `--autocompact` window is ever passed: `100000` put the trigger below the issue prompt's own size and the CLI aborted with "Autocompact is thrashing". | `compaction: fresh session`                    |
| `codex`, `gemini`               | No compaction control is exposed, so the full transcript is carried.                                                                                                                                                                                                                                                                                                    | `compaction unavailable` (naming the provider) |

A `new` or `reset` stream session has no conversation to compact and logs
`compaction skipped: new stream session` without spending a CLI call. Every run
logs **exactly one** compaction line, and no compaction outcome can fail an
issue.

Implementation:
[`worker/deno/lib/session_resume.ts`](../worker/deno/lib/session_resume.ts)

### Issue Claiming

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ —
> claiming is GitHub work the worker does itself, with no agent CLI involved.

When the worker finds an eligible issue:

1. **Self-assign** — the worker assigns itself via the GitHub API
2. **Verify claim** — waits briefly, then re-reads assignees to detect races
   with other workers
3. **Deterministic tie-break** — if multiple workers claim simultaneously, the
   one with the alphabetically first login wins

Implementation:
[`worker/deno/lib/claim_issue.ts`](../worker/deno/lib/claim_issue.ts)

### Heartbeat Tracking

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — the
> worker writes heartbeats around whichever agent is running.

While working on an issue, the worker writes periodic heartbeat updates:

- **Stuck detection** — if no heartbeat for 30+ minutes, the issue is considered
  stuck and can be recovered
- **Background updates** — heartbeats continue during long Claude invocations
- **Rapid recovery** — other workers can detect and recover orphaned issues
  without waiting for the full timeout

Implementation:
[`worker/deno/lib/heartbeat.ts`](../worker/deno/lib/heartbeat.ts)

### Processing Phases

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ✅ — the
> phase pipeline itself is provider-agnostic, but the `--system-prompt` channel
> and the restored `.claude/` session are Claude's; the other agents receive the
> same guidance folded into one prompt string by `composeAgentPrompt`. DeepSeek
> takes the `--system-prompt` channel and the restored `.claude/` session too,
> because it is the same CLI.

Each issue moves through a pipeline of phases. Each phase invokes Claude as a
subprocess, with the restored session providing continuity between phases for
the same repository and work stream:

```
Clarification → Planning (if needed) → Implementation → Quality checks → PR creation
```

- System prompt passed via `--system-prompt` flag (optimised for prompt caching)
- Session state restored before each phase, saved after each phase
- Prompt SHA tracked for cache effectiveness monitoring

---

## Prompt Caching

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — Layer
> 1 (the worker's own disk cache) is provider-agnostic; Layer 2 is Anthropic's
> server-side cache, which neither other CLI exposes or reports on. DeepSeek
> gets Layer 1; Layer 2 is Anthropic's server-side cache and its requests go to
> DeepSeek's endpoint, so no Layer 2 saving is requested of it or measured.

VibeCoder uses a two-layer caching strategy to minimise costs and latency.

### Layer 1: Prompt Compilation Cache (Disk)

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — the
> cache stores the compiled prompt before any CLI is invoked, so every provider
> is served from it.

Static prompt components (coding guidelines, issue templates, per-repo
instructions) are assembled once and cached on disk, keyed by SHA-256 hash.

| Property         | Value                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Location**     | `${TMPDIR}/vibe-prompt-cache-deno-<user>/` (configurable via `promptCacheDir`), created `0700` and ownership-checked — a shared-tmp directory another account could write to disables the cache (Issue #1215) |
| **File format**  | `{repo_name}_{sha}.cache.txt` — JSON metadata header + content                                                                                                                                                |
| **TTL**          | 24 hours (configurable)                                                                                                                                                                                       |
| **Invalidation** | SHA change or TTL expiry                                                                                                                                                                                      |
| **Concurrency**  | Atomic writes (temp file + rename)                                                                                                                                                                            |

**Cache flow:**

```
computeStaticPromptHash(promptsDir, repoName, customInstructions)
    ↓
PromptCache.getOrSet(repo, sha, assembler)
    ├─ Cache hit  → return cached system prompt (skip re-assembly)
    └─ Cache miss → call assembler → cache result → return
```

Key files:

- [`worker/deno/lib/prompt_cache.ts`](../worker/deno/lib/prompt_cache.ts) — disk
  cache with SHA invalidation
- [`worker/deno/lib/prompt_hash.ts`](../worker/deno/lib/prompt_hash.ts) —
  SHA-256 computation
- [`worker/deno/lib/prompt_builder_cache.ts`](../worker/deno/lib/prompt_builder_cache.ts)
  — integration layer

### Layer 2: Claude Built-in Prompt Caching

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ⚠️ —
> neither CLI takes a separate system prompt, so `composeAgentPrompt` folds it
> into the single prompt string; whatever caching a vendor does server-side is
> neither requested nor measured by the worker. DeepSeek does carry a separate
> `--system-prompt`, but the 70–90% saving is Anthropic's server-side cache,
> which a third-party endpoint neither promises nor reports.

The Claude API caches system prompts that are byte-identical across consecutive
requests. VibeCoder maximises cache hits by:

1. **Separating static from dynamic content** — the system prompt (coding
   guidelines, templates) is passed via `--system-prompt`, while issue-specific
   content goes in the user message. Repository `CLAUDE.md`/`AGENTS.md` is
   deliberately **not** in the system prompt: it is repository-supplied and
   therefore untrusted, so it is fenced in the user turn instead. That costs its
   tokens per invocation rather than at cache-read rates — an accepted trade for
   not letting branch-supplied text outrank the task
2. **Consistent prompt assembly** — the disk cache (Layer 1) ensures the same
   bytes are sent each time for the same repo + template version
3. **SHA tracking** — the first 12 characters of the prompt SHA are logged,
   making it easy to verify cache effectiveness

**Cost reduction:** 70–90% on cached input tokens. Cache-read tokens cost a
fraction of regular input tokens (see [Model Pricing](#model-pricing)).

**Minimum cacheable prefix.** A prefix shorter than the model's minimum silently
never caches — no error, just `cache_creation_input_tokens: 0`. The minimum
depends on the model, and it is not monotonic across generations (Issue #2572):

| Model the worker routes to                                    | Minimum cacheable prefix |
| ------------------------------------------------------------- | -----------------------: |
| Opus 5.5 (`opus`, every substantive phase), Opus 5, Fable 5.1 |               512 tokens |
| Sonnet 5, Opus 4.8                                            |             1,024 tokens |
| Haiku 4.5 (`haiku`: `summarise`, `spelling_fix`, `health`)    |             4,096 tokens |

So the Opus phases' stable prefix caches almost at once, while a short Haiku
prompt does not cache at all until its static part passes 4,096 tokens. Every
short-prompt Haiku phase should still route its static guidance through
`--system-prompt`, so the dynamic content stays out of the prefix and the prefix
caches once it grows past the threshold. (Opus 4.8 lowered its own minimum to
1,024; the Haiku tier never followed.) The per-phase audit and the specific
change for the `summarise` phase are documented in
`docs/audits/prompt-cache-audit-2395.md`.

Implementation:
[`worker/deno/lib/claude_runner.ts`](../worker/deno/lib/claude_runner.ts)

### Stable Prefix Ordering

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ —
> `orderStablePrefix()` runs before the provider is chosen, so every agent gets
> the same ordered prompt, but no non-Anthropic prefix cache rewards that
> ordering; only the volatile-token warnings carry across. Same for DeepSeek —
> the ordering is free, the Anthropic prefix cache that would reward it is not.

Anthropic prompt caching reuses the **longest byte-identical prefix** of a
request. Everything from the first differing byte onwards is re-read at full
input price, so one volatile token near the top — a timestamp, a run id, a
reordered section — throws the cache away for the whole prompt behind it.

The issue prompt therefore leads with everything that is stable for a repository
and defers everything that changes per issue:

```mermaid
flowchart TD
    subgraph Stable["Cacheable prefix — same bytes every run"]
        A["--system-prompt<br/>coding guidelines (v37)"]
        B["repo context<br/>CLAUDE.md / AGENTS.md (fenced)"]
        C["codebase map<br/>generated, fenced"]
        D["repo-specific instructions"]
    end
    subgraph Volatile["Volatile tail — differs per issue and per turn"]
        E["Graft code bundle<br/>selected per query, fenced"]
        F["task sentence"]
        G["issue title · labels · body"]
        H["CI log excerpt · retry notices"]
        I["issue template (issue-numbered)"]
    end
    A --> B --> C --> D --> E --> F --> G --> H --> I
```

[`orderStablePrefix()`](../worker/deno/lib/prompt_prefix.ts) owns that order, so
the prefix depends on section _content_ only — never on the order a caller
happened to assemble the sections in.

Three things are deliberately **not** stable:

- **The untrusted-content fence nonce** is randomised per invocation on purpose.
  It sits inside the fenced repo context, so the _user turn_ re-caches per run;
  it is constant within a session, which is where the many-turn win lives. The
  `--system-prompt` block carries no nonce and caches across runs.
- **The issue template** is substituted with the issue number, so it is
  per-issue by construction and stays in the tail.
- **The Graft code bundle**
  ([Graft repo-context injection](CONFIGURATION.md#-graft-repo-context-injection),
  Issue #2101) is selected by a per-task query, so it is rendered _after_
  `orderStablePrefix()` rather than inside it. It joins neither the stable
  prefix nor `computeStaticPromptHash()`, so a bundle that differs on every
  issue leaves the cacheable bytes ahead of it untouched — and a run with no
  bundle produces exactly the prompt bytes it did before.

`warnOnVolatileSystemPrompt()` scans the assembled system prompt on every build
and names any token that cannot repeat (ISO timestamps, UUIDs, epoch
milliseconds, stray fence nonces, bare dates), so a newly introduced volatile
token is a warning at the run that caused it rather than a silent doubling of
token spend.

The CLI invocation itself passes nothing per-turn that busts the cache:
`buildInvocation()` emits a fixed flag order with `--system-prompt` ahead of
`-p`, and identical requests produce byte-identical argument lists.

### Cache Hit-Rate Telemetry

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ⚠️ — the
> read/write/uncached counts that make an Anthropic hit rate are Claude's. Codex
> reports `cached_input_tokens`, but they are not Anthropic's prefix cache, so
> no hit rate is logged for them. A Gemini run reports a context-cache read
> count and no write counter, and it is not Anthropic's prefix cache either, so
> no hit rate is logged for it. DeepSeek's output is the Claude CLI's, so the
> usage block parses; the read/write counts a hit rate is computed from are
> Anthropic-cache fields, so a DeepSeek run reports a rate only over whatever
> its endpoint populates.

The API reports, per invocation, how many prompt tokens were read from the
cache, written to it, and charged as plain input. The cached share of those
three is the hit rate, and it is aggregated onto three surfaces:

| Surface        | Where it appears                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Per invocation | `Anthropic prompt cache: 90.0% (read 180,000 · write 15,000 · uncached 5,000) owner/repo phase=issue` |
| Per run        | `- **Prompt cache:** …` in the run model stats comment                                                |
| Per day        | `Prompt cache hit rate: …` in the credit summary                                                      |

Below a **50% floor** — and only once a run has seen at least 50,000 prompt
tokens, so a cache-warming first turn is never flagged — the line is accompanied
by a warning naming the likely cause: a volatile token has entered the stable
prefix.

Implementation:
[`worker/deno/lib/prompt_cache_telemetry.ts`](../worker/deno/lib/prompt_cache_telemetry.ts)

> **Not the same as the disk cache.** `Prompt cache: repo=… status=hit`
> (Layer 1) says the worker did not re-assemble the prompt string.
> `Anthropic prompt cache: …%` says the API served the prefix from its own cache
> at a fraction of the input price: 0.1× on most models, 0.05× on Opus 5.5
> ($0.20 per MTok) and 0.025× on Fable 5.1 ($0.25 per MTok).

### SHA-256 Invalidation

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — the
> hash keys the Layer 1 disk cache, which every provider reads.

The prompt hash includes:

- Repository name (per-repo differentiation)
- The content of the static prompt components (`coding_guidelines`, `issue`
  templates)
- Custom per-repo instructions (from `.config.json` `repo_config`)

When any of these inputs change, the SHA changes, the disk cache is invalidated,
and Claude receives a new system prompt (causing a cache miss on Layer 2).

The worker logs SHA changes:

```
Prompt SHA changed for org/repo: abc123... → def456... (cache invalidated)
```

### Codebase Map

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — the
> map is generated from the repository and injected into the prompt before
> invocation, so every agent receives it.

Every session used to start with no memory of the repository. The agent-progress
telemetry from caught a run spending its first ~7 minutes on `ls`/`grep`/`sed`
calls just to locate the code it had been asked to change — a rediscovery tax
paid once per session, every session.

The worker now generates a **codebase map** from the repository itself and
injects it into the stable prefix beside `CLAUDE.md`/`AGENTS.md`:

| Section  | Source                                                                                                       | Bound                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Layout   | `git ls-files` aggregated to two directory levels                                                            | 40 entries                                                              |
| Commands | `deno.json` tasks, `package.json` scripts, `quality.sh`, `Makefile` — root or the shallowest nested manifest | all, one line each                                                      |
| Modules  | leading docstring of each source file in the top source directories                                          | 3 directories × 40 files, and whatever the 8,000-character guard allows |

```mermaid
flowchart LR
    A["git ls-files<br/>(.gitignore-aware)"] --> B["tree hash<br/>SHA-256 of the path list"]
    B --> C{"cached map<br/>for this hash?"}
    C -- hit --> D["map from disk"]
    C -- "miss / TTL expired" --> E["render layout · commands · modules"]
    E --> F["cache under the tree hash"] --> D
    D --> G["fenced as untrusted<br/>in the stable prefix"]
```

Invalidation has two triggers, because one is not enough:

- **Tree hash** — a file added, removed, or moved changes the SHA-256 of the
  path list, so the next run regenerates.
- **Cadence refresh** — a 6-hour TTL bounds the drift the tree hash cannot see,
  such as an edited docstring inside an unchanged tree.

The map is **repo-derived and therefore untrusted**: a docstring is checked into
the branch under work, so whoever authored that branch controls it. It is fenced
in the run's boundary markers exactly as `CLAUDE.md` is , scrubbed of
delimiter-shaped patterns at extraction time, and wrapped in a code fence it
cannot close.

The _paths_ are untrusted for the same reason: `git ls-files -co` lists
committed and untracked **symlinks** like any other path, so
`src/aaa.ts -> ~/.config/gh/hosts.yml` would otherwise have its head read into
the prompt and the map cache. Every file the map reads — each module docstring
and each `deno.json`/`package.json` manifest — is therefore resolved with
`Deno.realPath` and refused unless the result sits at or below the clone's real
root — the containment check `container_extension_digest.ts` already applies to
synced extension directories. A refused path is still listed (the file exists),
and the refusal is logged `⚠️  Codebase map refused …`, so the skipped read is
never silent. A symlink that stays inside the clone is read as normal.

Both caps announce what they dropped (`… 33 more entries`,
`[... module index
bounded — 542 further source files not listed ...]`) — a
silently capped index reads as "this is everything" when it is not. A generation
fault logs `WARN: codebase map unavailable …` and the run continues unmapped
rather than shipping a silently blank index.

Set `include_codebase_map` to `false` in `.config.json` to switch the injection
off. Implementation:
[`worker/deno/lib/codebase_map.ts`](../worker/deno/lib/codebase_map.ts) and
[`codebase_map_cache.ts`](../worker/deno/lib/codebase_map_cache.ts).

---

## Batch API

> **Applies to:** `claude` ➖ · `codex` ➖ · `gemini` ➖ · `deepseek` ➖ —
> nothing is submitted to any batch API under any provider; the path evaluated
> here was Anthropic's and was never wired in.

> **Status: considered and NOT wired in.** The worker runs on the Claude CLI
> exclusively. It does **not** submit any work to the Anthropic Batch API, and
> therefore does **not** earn the Batch API's 50% discount. This section records
> a **negative result** so the abandoned path is not re-attempted or mistaken
> for a live feature.

The Anthropic Batch API offers a **50% cost discount** for requests that can
tolerate up to **24 hours** of asynchronous processing (results often arrive
sooner, but the deadline is the design constraint). A batch client was once
built, but its live submission lifecycle was **never wired into the run loop**
and was removed as dead code. The remaining offline helpers and the `batch-api`
command were then deleted too (Issue #5855), so no batch function exists in the
worker.

### Why it was rejected

> **Applies to:** `claude` ➖ · `codex` ➖ · `gemini` ➖ · `deepseek` ➖ — the
> tool-loop, billing and bounded-run mismatches are the worker's, not a
> vendor's, so the rejection stands whichever provider runs.

Three independent reasons, any one of which is enough:

1. **No tool loop.** A batch request is one Messages API call with no tool loop
   inside the batch. Every worker phase runs as an agentic `claude` CLI tool
   loop (reading files, running commands, editing), so no phase is a single
   batchable request.
2. **Metered key.** The Batch API needs a metered `ANTHROPIC_API_KEY`, billed
   per token. The worker routes automatically only to fixed-price subscription
   logins: `worker/deno/lib/provider_auto_runtime.ts` classes an API-key login
   as `metered` (`api-key-account`) and does not route to it. Batch spend would
   therefore be per-token cost on top of subscriptions already paid for, so the
   50% discount would not reduce what the fleet pays.
3. **Turnaround.** The Batch API is asynchronous with an up-to-24h turnaround,
   but VibeCoder processes each issue inside a **bounded, interactive ~1h run**
   in which every phase's output feeds the next step. Parking that in a queue
   that may not return for hours means the result arrives after the run has
   exited, and a 50% token discount cannot buy back a broken, unbounded run.

Cost is driven down instead with cheaper models and lower effort (see
[Effort-First Routing by Phase](#8-effort-first-routing-by-phase)).

### When to reopen this decision

> **Applies to:** `claude` ➖ · `codex` ➖ · `gemini` ➖ · `deepseek` ➖ — the
> conditions are about the worker's workload and billing, not a vendor, so they
> hold whichever provider runs.

Reopen it only when **all three** hold:

- a single-request workload with no tool loop exists;
- that workload can wait up to 24 hours for its result; and
- the fleet pays for Claude through a metered API key.

### What remains in the code

> **Applies to:** `claude` ➖ · `codex` ➖ · `gemini` ➖ · `deepseek` ➖ —
> nothing remains, so no provider can call it.

Nothing. The offline helpers (`worker/deno/lib/batch_api.ts`) and the
`batch-api` command were deleted in Issue #5855 because no worker run called
them.

---

## Token Usage & Cost Tracking

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — every
> invocation is credit-logged with its provider id. Codex usage is measured when
> the CLI reports it and priced from its API-equivalent row. DeepSeek's counts
> do parse — same CLI, same `stream-json` — and price the same way. Gemini's own
> `stream-json` stats are decoded since
> [#1938](https://github.com/stSoftwareAU/VibeCoder/issues/1938) and price the
> same API-equivalent way; a Gemini run that reports no stats is still recorded
> UNKNOWN, never zero.

### Estimated API-equivalent cost and lifecycle ledger

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — the
> ledger and reconciliation share one schema and estimate definition; incomplete
> telemetry remains explicit.

**Estimated API-equivalent USD** means observed input, output, cache-creation
and cache-read tokens multiplied by the published per-model pricing rows used by
`cost_estimate.ts`, divided by one million. It is always an estimate of the API
price for that usage. It is **not subscription spend** and excludes subscription
fees, subscription fee allocation, seat amortisation and billing. The lifecycle
writer reuses `attributeUsageByModel` and `estimateRunCost`; it introduces no
second pricing table. Missing usage and unknown pricing are flagged, never
represented as a known zero-dollar invocation.

The append-only schema-1 ledger lives at
`{workDir}/lifecycle_ledger_{host}.jsonl`. `readLifecycleLedger` validates each
line and keeps the first event with each deterministic `eventKey`.
`reconcileLifecycleFiles(paths, cutoff?)` reads an explicit list of host files
and deduplicates across them; `reconcileLifecycleEvents(events, cutoff?)` is its
pure analysis API. File collection is the caller's responsibility. An unreadable
or corrupt file raises `LifecycleLedgerReadError` with the path and line;
recording faults are logged at ERROR.

The ledger allowlist in `lifecycle_ledger.ts` permits these fields:

| Record                     | Fields beyond the shared identity                                                                                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared identity            | `schema`, `kind`, `eventKey`, `assignmentId`, `runId`, `host`, `repo`, `issueNumber`, `recordedAt`                                                                                                                                                    |
| `assignment`               | `assignedAt`, `cohort`, `reused`, `treatment` (`roles`, `workerVersion`, `workerCommit`, `subscriptionAllocation`, optional `reviewPolicyFingerprint` SHA-256 hex string (Issue #4658)); each role has `role`, `agent`, `provider`, `model`, `effort` |
| `invocation`               | `invocationIndex`, `role`, `agent`, `provider`, `requestedModel`, `servedModel`, `effort`, `attempt`, `durationSeconds`, `quotaStatus`, `result`, `usage`, `telemetryAbsentReason`, `pricing`, `estimatedApiEquivalentUsd`, `models`                  |
| Per-model invocation entry | `model`, `role`, `tokens` (`inputTokens`, `outputTokens`, `cacheCreationTokens`, `cacheReadTokens`), `pricing`, `estimatedApiEquivalentUsd`                                                                                                           |
| `follow_on`                | `followOn`, `prNumber`, `cycle`, `attempt`, `usage`, `pricing`, `estimatedApiEquivalentUsd`                                                                                                                                                           |
| `gate`                     | `gate`, `result`, `attempt`, `prNumber`                                                                                                                                                                                                               |
| `outcome`                  | `outcome`, `prNumber`                                                                                                                                                                                                                                 |

The reader also accepts the schema's earlier invocation fields `model`,
`servedModels`, `inputTokens`, `outputTokens`, `cacheReadTokens`,
`cacheCreationTokens` and `estimatedApiCostUsd`. Reconciliation treats records
without the current `usage`/`pricing` evidence as unknown. `issueNumber` is
optional for invocation and follow-on records; those two kinds can carry
`assignmentId: "unknown"` when attribution is unavailable.

There are no fields for prompt text, issue bodies, credentials or user
identities. Extra keys are refused; bounded identifier patterns reject email
addresses and prose. Identifier patterns alone cannot recognise a token-shaped
secret or login, so producers supply worker-owned identifiers. The
`subscriptionAllocation` value is an operator label, never an account identity
or fee. The ledger contains token **counts**, not authentication tokens.

An issue marker preserves its assignment ID and cohort across hosts and
restarts. The PR body carries `vibe-assignment-id`. Invocation records retain
failed and timed-out work; in-process model usage whose agent role is unknown
uses `sub-agent (unattributed)`. CI-fix and PR-feedback records use `ci_fix` and
`pr_feedback`; their aggregate cost has no observable role breakdown and is
reported as `follow-on (unattributed)`. Their `runId` can be shared by several
cycles in one worker process: reconciliation uses the deterministic event key,
not the run ID alone, to deduplicate them.

Reconciliation returns assignments and cohorts with `totals`, `byRole`,
`byAttempt` and `byFollowOn`. Each spend bucket carries
`estimatedApiEquivalentUsd`, `wastedEstimatedApiEquivalentUsd`, `partial`,
`wastedPartial`, `unknownUsageCount` and `unknownPricingCount`. Unknown counts
count contributing records, rather than models. A partially priced invocation
keeps its priced model subtotal; its overall bucket is partial, while a fully
priced role bucket within it can remain complete. A positive partial subtotal is
a lower bound; an unknown-only or zero lower bound is `null`, never a complete
zero. A known zero remains zero.

Wasted spend includes non-successful invocation attempts, follow-on work on a PR
observed closed unmerged, and an assignment's costs when its best PR outcome is
closed unmerged. With both a merged and an abandoned PR, the ledger cannot
assign initial issue-run costs to either PR: only the abandoned PR's explicitly
attributed follow-on costs are counted as wasted. Missing assignment records
produce an `unknown` cohort; conflicting recorded cohorts are refused.

The read-only
`deno task stabilisation-report --evidence <snapshot.json>
<host-ledger.jsonl> [...]`
extends this reconciliation with a bounded operational view: unique accepted
default-branch deliveries, full active-cohort rework, separate
milestone/pending/failed work and explicit missing evidence. It adds no
telemetry store, experiment arm or routing decision. See the
[stabilisation baseline and comparable follow-up procedure](evidence/stabilisation-2026-10-18.md)
for snapshot provenance, attribution and limitations.

The read-only
`deno task regression-learning-report --evidence <snapshot.json>
--summaries <dir> [...] [--guidance guidance.jsonl ...] [host-ledger.jsonl ...]`
reads the escaped-regression records in fix PR summaries alongside the same
lifecycle ledgers and, when given, the review-fleet-prs guidance ledgers. It
reports a dated cohort of escaped regressions, repeated fixes, systemic patterns
and cost per unique fix issue, with explicit evidence gaps, and files nothing.
See [escaped regressions](ESCAPED-REGRESSIONS.md) for the record format, dedup
rules and limitations.

### Lifecycle outcomes and gated success

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ —
> outcomes depend on the PR's observed state and gates, independently of its
> coding provider.

`classifyLifecycleOutcome(events, cutoff?)` returns one assignment state and
retains each PR's own state. The live view omits the cutoff; a supplied cutoff
includes records timestamped at or before it and censors nonterminal work.

| State                | Meaning                                                               |
| -------------------- | --------------------------------------------------------------------- |
| `pending`            | Live assignment has no observed PR                                    |
| `pr_opened`          | Live PR exists without a current passing quality or review gate       |
| `quality_green`      | Latest observed quality gate passes                                   |
| `review_approved`    | Latest observed review gate passes                                    |
| `merged`             | A merge was observed; success is evaluated separately                 |
| `closed_unmerged`    | PR closed without merging                                             |
| `censored_at_cutoff` | No terminal outcome was observed by the cutoff; this is not a failure |

`success` requires `merged` and passing `quality` **and** `review` gate records
on that PR and merged head, strictly before the merge timestamp. A later failed
or skipped gate supersedes a pass; a merge missing either gate remains `merged`
with `success: false`. A successful merged sibling wins over an abandoned
sibling; each PR remains visible in `prs`. Cohorts report `assignmentCount` and
`successCount`. Live gates are bound to the latest observed head too. `pr_open`
gate observations record OPEN as `pass` and CLOSED as `fail`; their timestamped
attempt keys preserve reopen/reclose cycles without changing the schema-1
outcome keys. A later open observation supersedes an earlier close, and a later
close supersedes that reopening. Historical cutoffs keep the state observed by
that time. Older ledgers without explicit `pr_open` facts use quality/review
observations as OPEN evidence. Quality keeps its later rollup observation time;
OPEN and review facts use the listing observation time.

The CI-maintenance pass records gates from its existing batched check rollup and
PR listing. It uses the same `determineCiStatus` as merge safety, requires the
check SHA to match the listed head, and records approval when GitHub's
`reviewDecision` is `APPROVED`. A failed check-batch read falls back to the
existing CI-failure scan without inventing a quality gate. An older cached
maintenance listing is reused for scan decisions but does not create new
lifecycle facts: the next fresh listing supplies current evidence. A fresh
listing missing fields, or whose head differs from the fresh check rollup,
causes a PR snapshot read; a complete matching listing needs no per-PR call.
Known markerless bodies, including dependency-bot listings, require no
observation read.

Merged-branch cleanup records merges beside the fleet merge counter; the
closed-PR recovery pass records closed-unmerged PRs. Those passes use their
existing bounded listings (30 merged, 100 closed for the worker account), skip
fresh rows without assignment markers, and skip terminal states already recorded
for that PR in this host's ledger (close states include the close timestamp, so
a reclosed PR is observed again). A previously unseen marked terminal PR costs a
snapshot read. Old cached rows without marker metadata are also re-read. A
post-merge snapshot records the merge, never retroactive passing gates: a PR
that merged between observations can therefore remain unsuccessful in the
analysis. No lifecycle recorder changes a quality/review gate or authorises a
merge.

```mermaid
flowchart LR
    A["Assignment and invocation records"] --> L["Per-host lifecycle ledger"]
    P["Open PR checks and review observations"] --> G["Head-bound gate records"]
    G --> L
    T["Merged or closed PR observation"] --> L
    L --> R["Dedupe and reconcile at optional cutoff"]
    R --> O["Per-PR outcomes and assignment outcome"]
    R --> C["Estimated API-equivalent totals and unknowns"]
    O --> S["Success requires merge plus both prior gates"]
```

This ledger complements the credit log and daily ceiling corrected by #3616; it
does not replace their accounting or limits. Independent role configuration is
separate work in #3643. Cohort randomisation, cross-host collection,
experimentation and allocation analysis remain planned in #3645; this API
provides observations and reconciliation without choosing an experiment arm. The
[callback telemetry contract](CALLBACKS.md#lifecycle-ledger-cross-reference)
remains unchanged.

### Token Extraction

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ — Codex
> usage is decoded from `turn.completed` / `token_count` by
> `CODEX_OUTPUT_ADAPTER`, and Gemini's from its terminal `result` event by
> `decodeGeminiTokenUsage()`. A run of either that reports nothing is warned
> about once and flagged `usageUnknown` by `extractProviderTokenUsage()` rather
> than recorded as a silent zero. DeepSeek emits the Claude CLI's `stream-json`,
> so the shared extractor parses it and no `usageUnknown` flag is raised.

After each Claude CLI invocation, the worker extracts token usage from the
stream-json output:

| Field                 | Description                        |
| --------------------- | ---------------------------------- |
| `inputTokens`         | Input tokens consumed              |
| `outputTokens`        | Output tokens generated            |
| `cacheCreationTokens` | Tokens written to the prompt cache |
| `cacheReadTokens`     | Tokens read from the prompt cache  |

Implementation:
[`worker/deno/lib/token_usage.ts`](../worker/deno/lib/token_usage.ts)

#### Non-Claude providers: measured, or unknown — never zero

Extraction reads the **Claude** `stream-json` shape by default. Codex emits its
own JSONL under `--json`; that stream is decoded by
[`worker/deno/lib/codex_output_adapter.ts`](../worker/deno/lib/codex_output_adapter.ts)
and the counts reach the credit log as measured usage (Issue #1701). Gemini
emits its own `--output-format stream-json` events, decoded by
[`worker/deno/lib/gemini_token_usage.ts`](../worker/deno/lib/gemini_token_usage.ts)
(Issue #1938).

Every run still goes through
[`worker/deno/lib/provider_token_usage.ts`](../worker/deno/lib/provider_token_usage.ts),
which dispatches on the active provider descriptor:

- **Claude** — unchanged, and quiet when a run genuinely reports no usage.
- **Codex** — `turn.completed` / `token_count` usage is mapped onto the shared
  `TokenUsage` shape. Codex's `input_tokens` includes its `cached_input_tokens`,
  so the input count is input less cached (never below 0) and the cached count
  is the cache-read count; the cache-write count stays 0 because Codex reports
  none (Issue #5125). A run that reports none is still `usageUnknown`.
- **Gemini** — the terminal `result` event's `stats.models` counters are summed
  onto the same shape: prompt less cached is the input count, candidates the
  output count, `cached` the cache-read count, and the cache-write count stays 0
  because Gemini reports none. **Thinking tokens are not in that event.** CLI
  0.55.1 projects five per-model fields onto the stream and `thoughts` is not
  among them, so a thinking-heavy Gemini run's output count is its candidates
  alone; the deficit is not inferred from `total_tokens`, because an inferred
  number is a guess. Under-counting is the safe direction for a spend guard, and
  the decoder honours a `thoughts` count wherever a CLI does report one. A run
  that reports no stats, omits a billable counter, or states one unusably — a
  string, or a count below zero — is still `usageUnknown`.
- **Any other provider** — the shared extractor is tried first (a CLI whose
  output happens to be Claude-compatible is parsed normally); when nothing is
  parseable the run is warned about once, naming the provider, repo, phase and
  model, and the credit-log entry is flagged `usageUnknown`.

An `usageUnknown` invocation contributes **no** tokens or cost to the daily
totals and is counted separately, so `credit summary` ends with a line such as
`WARNING: 2 invocation(s) reported no parseable token usage (provider(s):
gemini) — their tokens and cost are UNKNOWN, not zero, and are NOT
counted in the totals above.`
Codex model ids are priced: each carries an API-equivalent row, so spend-ceiling
accounting reads the rate from the row rather than over-charging the run at the
conservative upper bound. The figure is still not a bill — ChatGPT subscription
usage never is — which is why the run-stats sub-bullet labels it
`(API-equivalent)`. The daily `credit summary` and the spend ceiling consume the
same figure without that label, because both exist to guard a budget rather than
to reconcile an invoice.

```mermaid
flowchart LR
    R["raw CLI stdout"] --> X["extractProviderTokenUsage()"]
    X -->|claude| C["extractTokenUsage()<br/>(unchanged)"]
    X -->|codex| D["CODEX_OUTPUT_ADAPTER.decode()"]
    X -->|gemini| G["decodeGeminiTokenUsage()"]
    X -->|other| T["try shared extractor"]
    D -->|usage| U["TokenUsage"]
    D -->|none| W["usageUnknown<br/>+ warning"]
    G -->|usage| U
    G -->|none| W
    T -->|parsed| U
    T -->|nothing| W
    C --> U
```

### Model Pricing

For the lifecycle ledger, these published rows define **estimated
API-equivalent** cost, excluding subscription fees, seat amortisation and
billing. The daily credit ceiling's conservative unpriced-model fallback is not
a measured lifecycle price: lifecycle records mark unknown pricing and omit the
invocation's USD field, preserving any priced model subtotal only in a partial
reconciliation.

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ —
> `MODEL_PRICING` carries the Claude rows Anthropic bills **and** an
> **API-equivalent** row for each of the eight routable Codex, Gemini and
> DeepSeek ids (`gpt-5-codex`, `gpt-5-mini`, `gpt-5`, `gemini-2.5-pro`,
> `gemini-2.5-flash-lite`, `gemini-2.5-flash`, `deepseek-v4-pro`,
> `deepseek-flash`). An API-equivalent figure is the vendor's API list price for
> the same tokens, labelled `(API-equivalent)` on its run-stats sub-bullet —
> never a bill, because each provider runs on a fixed-price subscription. An id
> outside the table is still charged at the dearest known rate and named in
> `unpricedModels`.

Approximate list prices (USD per million tokens, as of September 2026):

| Model                                  |  Input | Output | Cache Write | Cache Read |
| -------------------------------------- | -----: | -----: | ----------: | ---------: |
| Claude Fable 5.1                       | $10.00 | $50.00 |      $12.50 |      $0.25 |
| Claude Fable 5                         | $10.00 | $50.00 |      $12.50 |      $1.00 |
| Claude Opus 5.5                        |  $4.00 | $20.00 |       $5.00 |      $0.20 |
| Claude Opus 5.0–5.4                    |  $5.00 | $25.00 |       $6.25 |      $0.50 |
| Claude Opus 4.5–4.8                    |  $5.00 | $25.00 |       $6.25 |      $0.50 |
| Claude Opus 4.0/4.1                    | $15.00 | $75.00 |      $18.75 |      $1.50 |
| Claude Sonnet 5.5                      |  $2.00 | $10.00 |       $2.50 |      $0.20 |
| Claude Sonnet 5                        |  $2.00 | $10.00 |       $2.50 |      $0.20 |
| Claude Sonnet 4.6                      |  $3.00 | $15.00 |       $3.75 |      $0.30 |
| Claude Haiku 5.5 (≤100k prompt tokens) |  $0.10 |  $0.50 |      $0.125 |      $0.01 |
| Claude Haiku 5.5 (>100k prompt tokens) |  $0.50 |  $2.50 |      $0.625 |      $0.05 |
| Claude Haiku 4.5                       |  $1.00 |  $5.00 |       $1.25 |      $0.10 |

The non-Claude rows below are **API-equivalent list prices** (USD per million
tokens, read from the vendor pricing pages and **checked on 2026-09-11** — the
DeepSeek rows **re-checked on 2026-09-14**), not bills — every one of these
providers runs on a fixed-price subscription, so the figure is what the same
tokens would have cost on that vendor's API and the run-stats sub-bullet says
`(API-equivalent)`:

| Model                   | Input | Output | Cache Write | Cache Read | Source                                                              |
| ----------------------- | ----: | -----: | ----------: | ---------: | ------------------------------------------------------------------- |
| `gpt-5-codex`           | $1.25 | $10.00 |       $0.00 |    $0.1250 | [OpenAI](https://developers.openai.com/api/docs/models/gpt-5-codex) |
| `gpt-5-mini`            | $0.25 |  $2.00 |       $0.00 |    $0.0250 | [OpenAI](https://developers.openai.com/api/docs/pricing)            |
| `gpt-5`                 | $1.25 | $10.00 |       $0.00 |    $0.1250 | [OpenAI](https://developers.openai.com/api/docs/pricing)            |
| `gemini-2.5-pro`        | $1.25 | $10.00 |       $0.00 |    $0.1250 | [Google](https://ai.google.dev/gemini-api/docs/pricing)             |
| `gemini-2.5-flash`      | $0.30 |  $2.50 |       $0.00 |    $0.0300 | [Google](https://ai.google.dev/gemini-api/docs/pricing)             |
| `gemini-2.5-flash-lite` | $0.10 |  $0.40 |       $0.00 |    $0.0100 | [Google](https://ai.google.dev/gemini-api/docs/pricing)             |
| `deepseek-v4-pro`       | $1.32 |  $3.96 |       $0.00 |    $0.0440 | [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing)       |
| `deepseek-flash`        | $0.30 |  $1.20 |       $0.00 |    $0.0060 | [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing)       |

Basis for each group, stated because the vendor publishes more than one rate:

- **Codex / GPT-5** — the standard (non-batch) rate; cache read is OpenAI's
  cached-input rate.
- **Gemini 2.5 Pro** — the paid tier's **≤200k prompt-token** band. Prompts
  above 200k tokens bill at $2.50 / $15.00 with a $0.25 cache read, which these
  rows do not model. Flash and Flash-Lite use the text/image/video input rate,
  not the dearer audio one. Thinking tokens are billed as **output** ("Output
  price (including thinking tokens)"), so they need no rate of their own.
- **DeepSeek** — the **standard-hours** rate with **no off-peak discount**
  applied (off-peak is half price, so a row never under-states). Each row is
  that model's own peak rate: `deepseek-v4-pro` ($1.32 / $3.96 / $0.044) and
  `deepseek-flash` ($0.30 / $1.20 / $0.006). The retired `deepseek-chat` /
  `deepseek-reasoner` ids the worker previously routed to (Issue #1941) keep no
  rows: the page no longer names them, and a historical credit log that still
  does is priced at the conservative upper bound rather than a rate the vendor
  no longer publishes.
- **Cache write is $0.00 for every row** — none of these three vendors bills a
  per-token cache write the way Anthropic does (Codex reports no cache-write
  counter at all, and Gemini's explicit-cache *storage* is charged hourly,
  which is not modelled). The column is still rendered, as `$0.0000`, so the
  breakdown reconciles.

Opus 5.0–5.4 (model id `claude-opus-5`) lands at the **same** price point as the
modern Opus 4.5–4.8 line ($5 / $25 per MTok, cache $6.25 / $0.50) — a
step-change in capability over Opus 4.8 for free. The `claude-opus-5` pricing
row and the 5-family fallback parser were added together so Opus 5 traffic is
never dropped from cost tracking.

**Opus 5.5** (model id `claude-opus-5-5`, and what the alias `opus` now resolves
to) is cheaper again on every rate — $4 / $20 per MTok, cache $5.00 / $0.20 —
with cache hits at 0.05× the base input rate rather than the usual 0.1× (Issue
#2543). Its row precedes the broader `claude-opus-5` key, per `MODEL_PRICING`'s
more-specific-first rule, and `lookupModelPricing` prices any 5.5-or-later id at
this rate while 5.0–5.4 keep the row above. These rows mirror `MODEL_PRICING` in
[`worker/deno/lib/token_usage.ts`](../worker/deno/lib/token_usage.ts).

Fable (alias `fable`) is the top tier above Opus with a 1M-token context window.
It is the default for the eight planning-shaped phases: `planning`, `grill_me`,
`refinement`, `revision`, `question`, `clarification`, `quorum` and
`quorum_judge`.

Sonnet 5 (model id `claude-sonnet-5`, alias `sonnet`) is **cheaper** than the
Sonnet 4.x line it replaces: $2 / $10 rather than $3 / $15 per MTok. That looks
like an expired introductory rate and is not — it is worth citing, because the
introductory window closed on 2026-08-31 and the obvious reading is that the
price reverted. Anthropic's
[pricing page](https://platform.claude.com/docs/en/about-claude/pricing) says
otherwise, in a note beside the table:

> The $2/$10 per million input/output token pricing for Claude Sonnet 5,
> announced at launch as introductory pricing through August 31, 2026, is now
> the standard price. The previously scheduled increase to $3/$15 per million
> input/output tokens on September 1, 2026 will not occur.

**Sonnet 5.5** (model id `claude-sonnet-5-5`, and what the alias `sonnet` now
resolves to) keeps the same $2 / $10 rate, cache $2.50 / $0.20 — exactly half of
Opus 5.5 on every rate (Issue #2812). Its row precedes the broader
`claude-sonnet-5` key so first-match lookup names it explicitly.

Sonnet is the default for the reactive phases (`ci_fix`, `pr_feedback`,
`quality_fix`) since Issue #2812, for the `issue`-phase executors and reviewer
sub-agents, and the third rung of the `fable → opus → sonnet → haiku` rate-limit
ladder.

**Haiku 5.5** (model id `claude-haiku-5-5`, and what the alias `haiku` now
resolves to — Issue #3400) is priced in two bands by prompt size (Issue #3399).
The band is chosen **per request**: a request whose prompt — input plus
cache-write plus cache-read tokens — is at most 100,000 tokens bills at $0.10 /
$0.50, cache $0.125 / $0.01; a larger one bills at $0.50 / $2.50, cache $0.625 /
$0.05. The `claude-haiku-5-5` row of `MODEL_PRICING` carries the

> 100k rates and a `lowerBand` with the ≤100k ones. A run total sums many
> requests and cannot tell which band each was billed in, so **run-total
> estimates use the >100k rate**: the ≤100k band applies only when a caller
> marks the usage as one request (`singleRequest: true` in the cost-estimate
> options), and no worker cost path does so today. Haiku 4.5 keeps its flat row,
> and the bare `haiku` alias — what the credit log records when a phase
> requested the alias — is priced at that flat Haiku 4.5 rate, at or above Haiku
> 5.5's upper band on every component. Either way a Haiku estimate over-states
> what was billed rather than under-stating it.

#### Fable 5.1 — the current top tier (Issue #747)

Anthropic released **Fable 5.1** (`claude-fable-5-1`) on 2026-09-01. The worker
requests the tier alias `fable`, never a pinned model id, so the Claude CLI
serves 5.1 with no routing change, and the served-vs-expected detector accepts
it: `modelsMatch()` passes both on the `claude-fable-5` prefix and on the
`fable` tier family, so a healthy 5.1 run reports `Degraded: no`
(`worker/deno/tests/planning_run_stats_test.ts`).

What changed for the worker is the **cache-read rate**: 5.1 prices cache hits at
0.025× base input — **$0.25 / MTok, a quarter of the Fable 5 rate** — while
input, output and cache writes are unchanged. Since the eight planning-shaped
phases replay a large cached prefix, that is where the saving lands.
`claude-fable-5` keeps its own $1.00 row so a run whose **served** model was
Fable 5 is still costed at the rate it was billed at, and `lookupModelPricing()`
classifies by minor version, so a dated `claude-fable-5-1-…` id prices at the
5.1 rate and a dated `claude-fable-5-2026…` id at the 5.0 rate. A run that
reported **no** served model is costed against the requested `fable` alias,
which prices at the current tier rate — the same alias-follows-the-latest rule
the `opus` and `sonnet` rows use.

**The flip is the CLI's, not the worker's.** The Claude CLI resolves the alias
from its own bundled table — CLI 2.1.223 (the version the image used to pin)
knows only `claude-fable-5`, so a container on it kept being served Fable 5 and
costed at the Fable 5 row. Both rows are carried for exactly that reason: no
configuration changes on either side of the flip. **Which CLI a run gets has two
answers**: in the container the image is the update mechanism, so
`container/tools.json` is the lever; on a host it is the
[minimum-version floor](CONFIGURATION.md#%EF%B8%8F-minimum-version-floor).

##### Which CLI version actually serves 5.1 (Issue #1362)

The floor was `2.1.170` — the `--model fable` release — which is well below the
5.1 alias table, so Fable-preferring phases went on being served Fable 5 while
the floor read as satisfied. Read out of the shipped CLI bundles:

| CLI             | `fable` alias resolves to | Notes                                                                                                                                   |
| --------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| ≤ 2.1.256       | `claude-fable-5`          | 5.1 is not in the alias table at all                                                                                                    |
| 2.1.257         | `claude-fable-5-1`        | "Added Claude Fable 5.1 (`claude-fable-5-1`), now the default Fable model"                                                              |
| 2.1.258–2.1.259 | `claude-fable-5-1`        | 5.1 served, but its prompt caching is still broken                                                                                      |
| **2.1.260+**    | `claude-fable-5-1`        | Fixes context after tool results being re-sent uncached on every tool-call turn, and a mid-session effort change invalidating the cache |

2.1.261 and 2.1.263 carry `fable: {default: "claude-fable-5-1"}` and
`latest_per_family: {fable: "claude-fable-5-1"}` in that table; 2.1.223 contains
no `claude-fable-5-1` string at all. The floor is therefore **2.1.260**, not
2.1.257: the entire saving of 5.1 is in cache reads, so a CLI that serves 5.1
while re-sending the cached prefix uncached defeats the reason for the bump. No
phase default pins `claude-fable-5-1` — the alias still does the work, exactly
as the alias-follows-the-latest rule intends.

**Both levers had to move.** Inside the image `skipSoftwareUpdateFromEnv()`
suppresses the software-update step entirely — the image _is_ the update
mechanism — so the floor alone could never pull a running container forward.
`container/tools.json` now pins **2.1.261** (checksum-verified per architecture,
24h quarantine cleared), which is what makes a fleet run report
`Served model(s): claude-fable-5-1`. The floor governs host installs, and a host
in the default `dynamic` update mode runs bare `claude update`, which follows
the CLI's `stable` channel — `stable` sat at 2.1.236 when the floor was raised,
so such a host reports "below required floor" once per interval (loudly, by
design) until `stable` reaches 2.1.260 or the host pins a version through
`update_mode: frozen`.

**Moved again for Opus 5.5 (Issue #2560).** When the planning-shaped phases
moved to the `opus` alias, the same two levers moved together: the image pinned
**2.1.281** and the floor was **2.1.280**, the first release whose bundled table
resolves `opus` to `claude-opus-5-5` (2.1.261 resolved it to `claude-opus-5`).
2.1.280 is above 2.1.260, so a phase pinned back to Fable still gets Fable 5.1
with its cache fixes. `CURRENT_TIER_MODELS` gained an `opus` row at the same
time, so a container still serving `claude-opus-5` is reported as a previous
generation — but only for the label and the stats comment. Delivery never
depends on it: an unmet criterion is handled the same way whatever model served
the run (Issues #4146, #4234).

**Moved a third time for Haiku 5.5 (PR #3432 review, Issue #3400).** #3400 set
`MODEL_CONTEXT_WINDOWS.haiku` to 1M on the premise that the `haiku` alias is
served by Haiku 5.5, but the premise did not hold at the time: 2.1.281 (the pin
#2560 left in place) still carried `haiku:"claude-haiku-4-5"` in its bundled
alias table, with no `claude-haiku-5-5` string anywhere in the binary —
confirmed by downloading the pinned release and running `strings` on it. Served
Haiku 4.5 at its real 200k window against an alias budgeted at 1M is exactly the
silent-truncation failure Issue #2393 guards against. Reading the same alias
table across the subsequent releases: 2.1.292 still resolves
`haiku:"claude-haiku-4-5"`; **2.1.293** is the first release whose table carries
`haiku:"claude-haiku-5-5"`, and it had cleared the 24h quarantine (2.1.294 was
19.6h old at the time, inside quarantine). The image now pins **2.1.293** and
the floor is **2.1.293** too — both levers move together, as for the two moves
above — and checksums were verified against the release's own `manifest.json`.

**A previous-generation Fable is now degraded.** `modelsMatch()` matches at
tier-family level, so a run served `claude-fable-5` while `claude-fable-5-1` is
current passed as healthy and the downgrade was invisible outside the bill.
`worker/deno/lib/current_models.ts` carries `CURRENT_TIER_MODELS` — the
worker-maintained "latest model of this tier", updated alongside the pricing
rows above — and `assessDegradation()` reports a run whose served models all
belong to an older generation of the expected tier as degraded, naming both:

```text
- **Degraded:** ⚠️ yes — served model `claude-fable-5` is a previous-generation `fable` (current: `claude-fable-5-1`)
```

Same leniency as the tier-level rule: one invocation served by the current model
keeps the run healthy. An operator who pins `best_planning_model` to an older
generation is never flagged — they were served the model they asked for.

`CURRENT_TIER_MODELS` also gained a `haiku` row (`claude-haiku-5-5`, Issue
#3400), so `previousGenerationOf()` now reports a served Haiku 4.x id (e.g.
`claude-haiku-4-5`) as a previous generation too. A haiku-tier `issue` run
served such an id with no current Haiku labels the issue `degraded-model` (Issue
#3405) — see [Haiku sub-agent tier](#haiku-sub-agent-tier-issue-phase).

Fable 5.1's three breaking Messages-API changes — forced `tool_choice` rejected,
thinking blocks bound to the model and to an unedited conversation prefix — do
**not** reach the worker: it drives the Claude Code CLI, which owns request
construction and conversation history. Everything the worker sends is a CLI flag
(`--model`, `--effort`, `--session-id`).

#### Tier ordering after Opus 5 (decision, no code)

Opus 5 does **not** change the tier ordering. Fable 5 remains the top tier at
$10 / $50 per MTok; Opus 5 is a step-change over Opus 4.8 at **half** Fable 5's
price. The existing `fable > opus` ordering — encoded in
`DEFAULT_CLAUDE_MODEL_TOP_TIER`, `MODEL_FALLBACK_MAP` (`fable → opus`), and
`fable_routing.ts` — stays valid, so the eight planning-shaped phases still
prefer Fable and degrade to Opus. The only change is that the `fable → opus`
fallback now lands on a strictly better model (Opus 5 rather than Opus 4.8) at
no extra cost. No code change is required; this row records the confirmation.

#### Rate-limit bucket after Opus 5 (ops watch, no code)

Opus 5 draws on a **separate rate-limit bucket** from the combined Opus 4.x
pool. Shifting traffic to Opus 5 when the CLI flips the `opus` alias to the
5-family id neither frees the old Opus 4.x headroom nor inherits it, so 429
behaviour can differ in the first days after the flip — a bucket that was warm
under Opus 4.8 starts cold under Opus 5, and vice versa. No code change is
needed: the existing `fable → opus → sonnet` fallback chain
([`model_fallback.ts`](../worker/deno/lib/model_fallback.ts)) already degrades
each phase on a 429, so a bucket squeeze self-heals to a cheaper tier rather
than failing the run.

**What to watch** in the credit logs (`.credit_log_YYYY-MM-DD.json`) for the
first days after the alias flip:

- A spike in `fallbackFrom: opus` / `fallbackFrom: fable` rows — the count of
  `fable → opus → sonnet` fallback activations rising without a matching rise in
  total invocations signals Opus 5 bucket pressure, not extra load.
- 429 retry/back-off lines from the rate-limit path clustering on Opus 5 phases
  (`issue`, `ci_fix`, `pr_feedback`, `quality_fix`) while Fable phases stay
  quiet.

If the fallback counters spike, the behaviour is expected and self-correcting;
no action beyond monitoring is required unless the elevated fallback rate
persists past the initial bucket warm-up.

#### Model-generation prompt tuning

Prompt templates are tuned to the behaviour of the generation that runs them, so
a tuning that helped one generation can _harm_ the next. Opus 5 behaves
differently from Opus 4.8 in four ways, and the shared `coding_guidelines`
template (v34 onward) plus the `issue` template (v29 onward) were re-tuned to
match:

| Opus 5 behaviour                      | Prompt response                                                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Self-verifies as it works, unprompted | **Deleted** the `Self-Verification Checkpoint` section from the `issue` template — the ritual re-check pass was redundant and encouraged over-work |
| Delegates to subagents readily        | **Capped** delegation — spawn a subagent only for genuine isolated parallel exploration, not routine edits or searches                             |
| Can expand the task scope             | Added scope-discipline wording — implement exactly what the issue asks                                                                             |
| Writes longer responses and files     | Added output-length guidance — match deliverable length to the work                                                                                |

The delegation line is a deliberate **reversal**: the Opus 4.8-era tuning
_encouraged_ subagent delegation, and that encouragement was measured as harmful
once Opus 5 served the `opus` phases. Recorded here as a durable negative result
— do **not** re-add the 4.8-era delegation encouragement or the
self-verification checkpoint while Opus 5 (or a later generation with the same
behaviours) serves those phases. The one bounded exception — the `issue` phase
while `issue_executor_split` is on, where the sub-agents run on a cheaper tier —
is described in
[Bounded reversal of the delegation negative result](#bounded-reversal-of-the-delegation-negative-result).

##### Where the framing lives

`coding_guidelines` once carried the four responses above under a section headed
**`Opus 5 Working Style`**, opening "You self-verify as you work, delegate
readily, and tend to write at length." `buildCodingGuidelines()` loads that one
shared template for **every** run, including the Codex and Gemini providers, so
that framing asserted one generation's traits to models that do not share them.
The shared `coding_guidelines` template is now model-agnostic: the section is
titled `Working Style` and states the four directives as rules, with "Trust the
quality gate" replacing the "you already check your work as you go" premise. The
behaviours themselves are prior tuning results and are retained in the table
above — this section, not the template, is where a generation's observed
behaviour is recorded.

##### Where tuning is applied (Issue #374)

This section records a generation's observed behaviour; the **overlay prompts**
are where a tuning derived from it is applied. `buildCodingGuidelines()` takes
an optional agent identity — the active provider from `lib/agent_provider.ts`
and, where the caller knows it, the resolved model — and appends
`prompts/coding_guidelines_<provider>[_<model>]/` behind the agnostic baseline,
inside the one `<coding_guidelines>` wrapper. The worked example is
`prompts/coding_guidelines_claude/`, which restates the four directives' premise
for Claude runs. A caller with no identity, or an identity with no overlay
authored, gets the agnostic baseline unchanged — so a Claude tuning can never
reach a Codex or Gemini run. The mechanics (naming, precedence, the
`skip_screenshot_check` interaction) are documented in
[EXTENDING.md § Per-model coding-guidelines overlays](EXTENDING.md#per-model-coding-guidelines-overlays).

Prompt-authoring guidance in
[CODING-STANDARDS.md](../CODING-STANDARDS.md#prompt-engineering-guidance) is
model-generation-agnostic by design; anything that depends on the generation
belongs in this section so the two cannot drift.

**Note:** Cache-read tokens are significantly cheaper than regular input tokens
— this is why prompt caching delivers such large savings.

### Credit Logging

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — an
> entry is written for every invocation and carries the `provider` id. Codex
> token fields are measured when the CLI reports them, and the cost is read from
> the id's API-equivalent row (the vendor's API list price, not a bill). Gemini
> token fields are measured the same way from its own `stream-json` stats, and
> read `usageUnknown` only when the run reported none. A DeepSeek entry carries
> real token fields, costed the same API-equivalent way.

Every Claude invocation is logged to a daily credit log file (newline- delimited
JSON):

| Field                 | Description                                                                                                                                                                                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workerName`          | Which worker made the call (e.g. `worker-1`)                                                                                                                                                                                                                |
| `phase`               | Processing phase (e.g. `planning`, `spelling_fix`)                                                                                                                                                                                                          |
| `repo`                | Repository (e.g. `org/repo`)                                                                                                                                                                                                                                |
| `model`               | Model used (e.g. `claude-sonnet-4-7`)                                                                                                                                                                                                                       |
| `timestamp`           | ISO 8601 timestamp                                                                                                                                                                                                                                          |
| `fallbackFrom`        | Original model before fallback (if applicable)                                                                                                                                                                                                              |
| `effort`              | Effort level used (e.g. `high`, `max`) (if applicable)                                                                                                                                                                                                      |
| `inputTokens`         | Input tokens consumed                                                                                                                                                                                                                                       |
| `outputTokens`        | Output tokens generated                                                                                                                                                                                                                                     |
| `cacheCreationTokens` | Tokens written to prompt cache                                                                                                                                                                                                                              |
| `cacheReadTokens`     | Tokens read from prompt cache                                                                                                                                                                                                                               |
| `usageByModel`        | Per-model counters (`inputTokens`, `outputTokens`, `cacheCreationInputTokens`, `cacheReadInputTokens`) for every model that served the invocation, split-run sub-agents included; present only when the run recorded a `modelUsage` breakdown (Issue #3616) |

The four top-level token fields are the invocation's total across every model
that served it. On a split run the CLI's top-level `usage` covers only the main
session, so they are the sum of `usageByModel` when that field is present (Issue
#3616).

**Log location:** `creditLogDir` (configurable) — files named
`.credit_log_YYYY-MM-DD.json`, defaulting to the worker-private
`<workDir>/.credit-logs/` (Issue #1239 — see
[Where the credit logs live](CONFIGURATION.md#where-the-credit-logs-live-issue-1239))

**Daily summary** aggregates:

- Total invocations by worker, phase, and model
- Fallback transitions (e.g. `opus → sonnet: 5`)
- Total, per-phase, and per-model token usage
- Estimated cost breakdown (USD) per model **and per phase**
- The distinct model+effort combinations each phase ran with

Per-phase cost is summed from per-invocation costs, so a phase that spans
several models (for example an Opus run that fell back to Sonnet) accumulates
the correct blended cost. Cache-read and cache-write tokens are priced with
their dedicated rates in every breakdown, so prompt-cache savings are visible
per phase. Per-model tokens and cost come from `usageByModel`, so a split run's
executor and reviewer tokens are priced at their own model's rate and counted by
the spend ceiling (Issue #3616). An entry without the field (written before
Issue #3616, or by a run with no breakdown) is charged whole to its `model`, and
a breakdown that does not read cleanly falls back the same way. Credit logs
written before this fix count the advisor session only.

#### Unpriced model ids

A model id with no row in `MODEL_PRICING` used to contribute **`$0`** to the
daily total — so the [spend ceiling](CONFIGURATION.md#-daily-spend-ceiling)
guarded a smaller budget than the operator configured. Unpriced tokens are now
charged at a conservative **upper bound** (the dearest rate of every known row)
and reported separately:

| Summary field             | Meaning                                             |
| ------------------------- | --------------------------------------------------- |
| `unpricedModels`          | Model ids with no pricing row, sorted               |
| `unpricedTokens`          | Tokens billed under those ids                       |
| `unpricedEstimatedCost`   | Upper-bound USD included in `totalEstimatedCost`    |
| `unknownUsageInvocations` | Runs whose token usage could not be parsed          |
| `unknownUsageProviders`   | Providers those runs ran under, sorted              |
| `malformedLogLines`       | Log lines that could not be parsed and were skipped |

**Any id with no row lands here, whatever its vendor.** The eight routable
Codex, Gemini and DeepSeek ids now carry [API-equivalent rows](#model-pricing),
so they are priced from the row and stay out of `unpricedModels`. An id outside
the table — a Claude release newer than the table, or a non-Claude id the worker
does not route to such as `gpt-4.1` or `gemini-3-pro` — has no pricing row, so
its tokens are charged at the upper bound and it is named in `unpricedModels`:
an over-estimate an operator can see, never a `$0`. A run whose usage could not
be parsed at all has no tokens to charge, so it is counted in
`unknownUsageInvocations` instead
([above](#non-claude-providers-measured-or-unknown--never-zero)).

`formatSummary` prints both an `Unpriced models` line and a `WARNING:` line for
malformed log lines, and the spend-ceiling hook logs a `[SPEND_CEILING]` line
naming the ids — the fix is to add the missing row to `MODEL_PRICING`. A run
whose routing chain resolves no `--model` argument now logs the model id the API
reported serving, rather than the unpriceable `"default"` sentinel.

**Retention:** 7 days by default (configurable). Old logs are cleaned up
automatically.

Implementation:
[`worker/deno/lib/credit_tracker.ts`](../worker/deno/lib/credit_tracker.ts)

### Context Window Budget Monitoring

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — the
> chars ÷ 4 estimate and the thresholds run for every provider, but a non-Claude
> model id has no row in `MODEL_CONTEXT_WINDOWS`, so it is measured against the
> 200,000-token default ceiling rather than its real window. `deepseek-v4-pro`
> and `deepseek-flash` have no `MODEL_CONTEXT_WINDOWS` row either, so they are
> measured against the same 200,000-token default.

VibeCoder monitors how much of each model's context window is consumed by the
assembled prompt, providing early warning when prompts grow too large for
effective responses.

#### Token Estimation

Token counts are estimated using a lightweight **characters ÷ 4** heuristic for
English text. This avoids external tokeniser dependencies while maintaining
sufficient accuracy for budget monitoring (not billing). The heuristic matches
the estimate used in `claude_executor.ts` for consistency.

#### Context Window Sizes

As of the Claude 5 generation, Fable, Opus and Sonnet have 1M-token context
windows. Haiku joined them at 1M with Haiku 5.5 (Issue #3400); the `haiku` alias
resolves to Haiku 5.5, while a phase pinned to a Haiku 4.x id such as
`claude-haiku-4-5` keeps the older 200k window:

| Model             | Context Window   |
| ----------------- | ---------------- |
| Claude Fable 5    | 1,000,000 tokens |
| Claude Opus 5     | 1,000,000 tokens |
| Claude Sonnet 4.6 | 1,000,000 tokens |
| Claude Haiku 5.5  | 1,000,000 tokens |
| Claude Haiku 4.5  | 200,000 tokens   |

#### Component Breakdown

Each prompt is broken down into named components for observability:

```
Context budget: system=12,450 dynamic=3,200 issue=1,800 custom_instructions=500
                total=17,950/200,000 (9.0%)
```

Components include: `system` (coding guidelines and templates), `dynamic`
(phase-specific instructions), `issue` (issue description and comments),
`custom_instructions` (per-repo `.config.json` `repo_config` configuration), and
others.

#### Threshold Alerts

| Threshold   | Default | Effect                                                                                |
| ----------- | ------- | ------------------------------------------------------------------------------------- |
| **Warning** | 50%     | Logs a warning — prompt is large but functional                                       |
| **Error**   | 80%     | Logs an error — risk of degraded responses                                            |
| **Block**   | 95%     | Stops the execution phase before the billed invocation and escalates to `needs-human` |

These thresholds are configurable via `contextBudgetWarningPercent`,
`contextBudgetErrorPercent` and `contextBudgetBlockPercent` in `.config.json`.
Only the blocking threshold stops work; set it to `0` to restore warn-only
behaviour.

```mermaid
flowchart LR
    P["Prompt assembled"] --> C{"Usage vs ceiling<br/>(default 95%)"}
    C -->|"below"| R["Run Claude"]
    C -->|"at or above"| B["Stop phase<br/>no billed invocation"]
    B --> H["needs-human + comment"]
    style B fill:#9d0208,stroke:#6a040f,color:#fff
    style R fill:#2d6a4f,stroke:#1b4332,color:#fff
```

#### Daily Budget Logging

Each invocation's budget data is logged to a daily budget log file
(newline-delimited JSON):

- **File format:** `.context_budget_YYYY-MM-DD.json`
- **Entry fields:** timestamp, repo, phase, model, component breakdowns, total
  tokens, usage percentage, warning/error messages, and `blocked` when the hard
  ceiling stopped the phase

#### Aggregated Statistics

The `aggregateBudgetStats()` function computes summary statistics from budget
log entries for inclusion in the daily credit summary:

| Statistic                  | Description                                 |
| -------------------------- | ------------------------------------------- |
| **Total invocations**      | Number of Claude calls in the period        |
| **Average context tokens** | Mean estimated tokens per invocation        |
| **Maximum context tokens** | Highest single-invocation token estimate    |
| **Average usage**          | Mean context window usage percentage        |
| **Maximum usage**          | Peak context window usage percentage        |
| **Warning count**          | Invocations exceeding the warning threshold |
| **Error count**            | Invocations exceeding the error threshold   |

Implementation:
[`worker/deno/lib/context_budget.ts`](../worker/deno/lib/context_budget.ts)

---

## Token Saving Strategies

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — the
> prompt-level strategies (Layer 1 cache, codebase map, verbosity) apply to
> every provider; the session-store and Anthropic-cache strategies do not.
> DeepSeek keeps the session-store strategies — it is the Claude CLI — and loses
> the Anthropic-cache ones.

VibeCoder employs multiple complementary strategies to minimise token usage and
cost. Each targets a different layer of the token lifecycle:

### 1. Prompt Caching (Two-Layer)

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — Layer
> 1 saves re-assembly for every provider; the 70–90% Layer 2 saving is
> Anthropic-only. DeepSeek likewise earns Layer 1 only.

Static prompt components are cached on disk (keyed by SHA-256 hash) so they are
assembled once and reused. Claude's built-in prompt caching then further reduces
cost — cache-read tokens are 90% cheaper than regular input tokens. See
[Prompt Caching](#prompt-caching) for details.

**Saving:** 70–90% reduction on cached input tokens.

### 2. Session Persistence

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — the
> worker stores no Codex or Gemini state per repository, so neither earns this
> cold-start saving. DeepSeek earns the same cold-start saving from the same
> store.

Per-repository session directories (`.claude/`) are preserved between
invocations, so Claude retains learned codebase conventions and context from
previous work. This avoids rebuilding context from scratch on every phase.

**Saving:** Eliminates cold-start context rebuilding across invocations.

### 3. Session Resume

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — Codex
> resumes the captured per-issue thread (`codex exec resume <SESSION_ID>`, never
> `--last`); Gemini starts under the worker-generated `--session-id <uuid>` and
> resumes that id with `--resume <id>` (never `latest`), so continuity is
> per-issue rather than per-container. DeepSeek resumes a worker-named session
> as Claude does, but out of its own `CLAUDE_CONFIG_DIR`, so the continuity
> never crosses the two.

CLI-level session continuity uses `--session-id` and `--resume` flags to carry
conversation context across the phases of one issue, and across the successive
issues of a stream for the run kinds that join one. Later phases — and the next
issue of the same milestone — can reference earlier decisions without
re-explaining them.

**Saving:** Reduces redundant context across clarification → planning →
implementation → quality phases.

### 4. Session Compaction

> **Applies to:** `claude` ✅ · `codex` ❌ · `gemini` ❌ · `deepseek` ✅ — there
> is no Codex or Gemini session store for the worker to compact. DeepSeek's
> store is compacted by the same rules.

Progressive three-tier compaction prevents session directories from growing
unbounded (50 MB default limit). By keeping sessions lean, subsequent restores
are faster and avoid wasting tokens on stale context.

**Saving:** Prevents token waste from bloated session state.

### 5. Verbosity Configuration

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ✅ · `deepseek` ✅ —
> verbosity is injected into the prompt template, so every agent receives the
> same instruction.

Output verbosity is configurable, reducing output tokens where detailed
explanations add nothing. Inspired by the
[Caveman](https://github.com/JuliusBrussee/caveman) approach to controlling LLM
output verbosity, VibeCoder injects the configured level into the prompt
template. The level comes from configuration only — there are no automatic
per-phase levels (Issue #798), so an unconfigured worker renders `standard`
everywhere.

**Four verbosity levels:**

| Level      | Behaviour                                                                                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimal`  | One sentence naming what changed; that sentence is the whole response.                                                                         |
| `concise`  | Brief response (2–3 sentences). Key changes and rationale only.                                                                                |
| `standard` | Balanced detail — the default. End-of-run summary, no running commentary.                                                                      |
| `verbose`  | Standard summary plus a short section per genuinely close decision — the option taken, the alternative rejected, and the fact that settled it. |

**Which override reaches which surface:**

The two overrides are read by different code paths, so neither applies
everywhere:

| Surface                        | Level used                                                      |
| ------------------------------ | --------------------------------------------------------------- |
| `issue` phase                  | Per-repo `verbosity` override in `repo_config`, else `standard` |
| `grill_me` and `quorum` rounds | Global `verbosity` in `.config.json`, else `standard`           |
| Every other phase              | `standard`                                                      |

**How it works:** the resolved level's instruction is injected into the prompt
template via the `{{VERBOSITY_INSTRUCTIONS}}` placeholder. Every level gets a
block, including `standard` (Issue #3813) — a `minimal` run receives _"Produce a
single sentence naming what you changed. That sentence is the whole response."_

**Resolution priority** for the `issue` phase (highest to lowest):

1. Per-repo override in `repo_config` — allows different verbosity per
   repository (e.g., `minimal` for a docs site, `verbose` for a platform repo)
2. Hard-coded default (`standard`)

**Approximate token savings** compared to `standard`:

| Level      | Output Token Impact         |
| ---------- | --------------------------- |
| `minimal`  | ~60–80% fewer output tokens |
| `concise`  | ~30–50% fewer output tokens |
| `standard` | Baseline                    |
| `verbose`  | ~20–40% more output tokens  |

**Saving:** ~30–80% fewer output tokens where a lower level is configured;
nothing is saved by default, since the default level is `standard`. See
[Verbosity Configuration](CONFIGURATION.md#-verbosity-configuration) for full
configuration options.

Implementation:
[`worker/deno/lib/verbosity.ts`](../worker/deno/lib/verbosity.ts),
[`worker/deno/lib/config_defaults.ts`](../worker/deno/lib/config_defaults.ts)

### 6. Batch API (considered, not wired)

> **Applies to:** `claude` ➖ · `codex` ➖ · `gemini` ➖ · `deepseek` ➖ — no
> provider submits batch work, so the saving is zero for all four.

The Anthropic Batch API was evaluated as a cost lever but **deliberately not
wired in** — a batch request has no tool loop while every worker phase is an
agentic CLI tool loop, the API needs a metered `ANTHROPIC_API_KEY`, billed per
token on top of the fixed-price subscriptions the worker routes to, and its
up-to-24h turnaround is incompatible with the bounded interactive run. No work
is submitted to it and no 50% discount is earned. See [Batch API](#batch-api)
for the full negative-result note.

**Saving:** None — not used.

### 7. Context Budget Monitoring

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ —
> monitoring runs for every provider. Codex GPT-5 ids are measured against a
> 400k window; Gemini and unrecognised ids fall back to the 200,000-token
> default ceiling. DeepSeek is measured against the default ceiling too.

Real-time monitoring of context window usage alerts the system when prompts grow
too large. This enables proactive prompt trimming and prevents degraded
responses from over-stuffed context windows.

**Saving:** Awareness-based — enables informed decisions about prompt
composition.

### 8. Effort-First Routing by Phase

> **Applies to:** `claude` ✅ · `codex` ✅ · `gemini` ❌ · `deepseek` ❌ — Codex
> varies effort over its own four levels; the Gemini CLI has no effort option,
> so it varies model tier alone and warns once per phase that the requested
> effort cannot be applied. DeepSeek has no effort lever at all: it varies model
> tier alone, over two rungs, and warns once per phase.

Under effort-first routing the worker stays on one top tier (Opus) and varies
**effort** as the primary cost lever; tier is the secondary lever, keeping the
three trivial phases (spelling, summarise, health) on Haiku. See
[Phase-Specific Defaults](#phase-specific-defaults) and the
[design note](#design-note--effort-first-vs-tier-first).

**Saving:** Lower effort cuts output tokens (the dominant cost) on every Opus
phase; the trivial phases retain the ~5× Haiku-vs-Opus per-token saving.

---

## Configuration

> **Applies to:** `claude` ✅ · `codex` ⚠️ · `gemini` ⚠️ · `deepseek` ⚠️ — the
> keys listed here are Claude-named; Codex and Gemini take the `codex_*` /
> `gemini_*` equivalents from their routing sections and
> [CONFIGURATION.md](CONFIGURATION.md), and the session-store keys apply to
> Claude alone. DeepSeek takes the `deepseek_*` keys — model only, with no
> effort counterpart.

Model selection and caching behaviour can be customised in `.config.json`:

```json
{
  "claude_model": "opus",
  "phase_model_overrides": {
    "planning": "opus",
    "clarification": "sonnet",
    "spelling_fix": "haiku",
    "summarise": "haiku"
  },
  "claude_timeout": 3600,
  "claude_kill_after": 30,
  "enable_model_fallback": true
}
```

| Key                           | Type    | Default            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude_model`                | string  | `"opus"`           | Global default model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `phase_model_overrides`       | object  | `{}`               | Per-phase model overrides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `claude_timeout`              | number  | `3600`             | Max seconds per Claude invocation (1 hour — lowered from 4 hours by). Issue-work runs may extend it while the agent is still producing output — a tool call or a stdout chunk inside the stall window (Issue #767) — and something is progressing — the working tree, or a descendant process doing work (Issue #508) — see `progress_extension_enabled`, `progress_extension_grant_seconds`, `progress_extension_stall_seconds` and `progress_extension_check_seconds` in [CONFIGURATION.md](CONFIGURATION.md#-progress-extended-deadline) |
| `claude_kill_after`           | number  | `30`               | Grace period (seconds) before SIGKILL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `enable_model_fallback`       | boolean | `true`             | Auto-downgrade model on rate limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `enable_session_resume`       | boolean | `true`             | Per-stream conversations, the stream locks and the per-issue compaction — see [CONFIGURATION.md § Session Resume](CONFIGURATION.md#-session-resume)                                                                                                                                                                                                                                                                                                                                                                                         |
| `maxSessionSizeBytes`         | number  | `52428800` (50 MB) | Maximum session store size before compaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `maxSessionAgeDays`           | number  | `7`                | Maximum session age before cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `contextBudgetWarningPercent` | number  | `50`               | Context usage warning threshold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `contextBudgetErrorPercent`   | number  | `80`               | Context usage error threshold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Environment variables:

- `CLAUDE_MODEL` — global model override
- `CLAUDE_MODEL_<PHASE>` — per-phase override (highest priority)

The worker authenticates through the Claude CLI and makes no direct Anthropic
HTTP calls, so **no `ANTHROPIC_API_KEY` is required**. (An earlier draft listed
it as required for the Batch API; that path was never wired in — see
[Batch API](#batch-api).)

For the full configuration reference, see
[Configuration Reference](CONFIGURATION.md).
