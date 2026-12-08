# Provider feasibility — subscription-only Codex and mixed manager–worker

**Issue:** #3647

This is the prerequisite to any cross-provider rollout of the manager–worker
split. It changes no default, no routing and no billing path, and the Claude
fleet is untouched. Codex is not installed on this worker host. The one live
step run here was the read-only `provider-feasibility` command (section 6). The
Codex login, quota read, refresh, resume and model turn are operator procedure
(section 5). Related: [Provider parity](PROVIDER-PARITY.md),
[Manager-worker contract](MANAGER-WORKER-CONTRACT.md),
[Subscription soak](SUBSCRIPTION-SOAK.md).

## 1. Verdict

The verdicts are what `provider-feasibility` prints for these rows at this
change. The table is read from the evaluator
(`worker/deno/lib/provider_feasibility.ts`) and matches the host run quoted in
section 6. Two evaluator rules shape it. First, a model not validated on the
host prints `unavailable` whatever else is true
(`provider_feasibility.ts:390-393`). Its structural blockers still appear in
`blockers=`, so the row prints `no-go` once validated. Second, only the Claude
fleet's models count as validated without an operator record:
`DEFAULT_CLAUDE_MODEL`, the `PHASE_MODEL_DEFAULTS` values and the issue
sub-agent constants (`provider_feasibility.ts:140-152`). No Codex model does.

| Provider and model                                         | Role (manager provider)             | Printed verdict                       | Basis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claude `opus`, `sonnet`, `haiku`                           | manager (claude)                    | **go**                                | Carries `--agents` and `--settings` (`agent_provider.ts:737-738`, `:744-745`). Billing is proved by `CLAUDE_CODE_OAUTH_TOKEN` (`agent_provider.ts:818`). Go only where the host facts pass: CLI installed, fixed-subscription credential, no metered variable in the child.                                                                                                                                                                                                                                                                                                                             |
| claude `opus`, `sonnet`, `haiku`                           | executor, reviewer (claude)         | **go**                                | Same-provider sub-agents, so no cross-provider blocker. Same host conditions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| codex `gpt-5-codex`, `gpt-5`, `gpt-5-mini`                 | manager (codex)                     | **unavailable**; no-go once validated | `buildInvocation` emits neither `--agents` nor `--settings` (`agent_provider.ts:995-1033`), so `no-sub-agent-definitions` and `no-advisor-edit-guard` apply. Not validated on any host by default.                                                                                                                                                                                                                                                                                                                                                                                                      |
| codex `gpt-5-codex`, `gpt-5`, `gpt-5-mini`                 | executor, reviewer (codex)          | **unavailable**; no-go once validated | Same-provider, so the same two blockers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| codex `gpt-5-codex`, `gpt-5`, `gpt-5-mini`                 | executor, reviewer (claude)         | **unavailable**; no-go once validated | `cross-provider-dispatch-not-implemented` (`provider_feasibility.ts:366-374`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| codex `gpt-6-astra`                                        | manager (codex)                     | **unavailable**; no-go regardless     | Codex cannot carry the manager contract (row above). The vendor does not state which plans or sign-in methods get Astra (section 6), and there is no price row (`api-equivalent-price-missing`).                                                                                                                                                                                                                                                                                                                                                                                                        |
| codex `gpt-6.1-sol`                                        | executor, reviewer (claude)         | **unavailable**; no-go once validated | Vendor-exposed in the CLI on paid plans (fetched 2026-10-17, section 6), but cross-provider dispatch is not implemented. No price row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| codex `gpt-6.1-sol`                                        | manager, executor, reviewer (codex) | **unavailable**; no-go once validated | Same-provider blockers as above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| gemini (only if named with `--providers` and `--models`)   | any                                 | **unavailable**; no-go once validated | With a Google-account login under an explicit `GEMINI_CLI_HOME` the billing blocker clears (`agent_provider.ts:1088-1120`); the remaining blockers are the same as Codex's: `no-sub-agent-definitions` and `no-advisor-edit-guard` (its `buildInvocation` emits neither flag, `agent_provider.ts:1147-1174`), plus `model-not-validated-on-host` until validated. The command reads the login from `GEMINI_CLI_HOME` in the environment, not from `gemini/provider.env`, as with `CODEX_HOME` (`commands/provider_feasibility.ts:226-238`). Without a login (API key only) the billing blocker applies. |
| deepseek (only if named with `--providers` and `--models`) | any                                 | **unavailable**; no-go once validated | No fixed-price subscription is declared (`DEEPSEEK_PROVIDER`), so the billing blocker applies. Out of the subscription-only scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

This change offers no API-key workaround. A subscription run withholds
`OPENAI_API_KEY` and `CODEX_API_KEY` when a Codex home is selected
(`codex_env.ts:126-138`). Missing or unreadable billing classifies as `unknown`,
and `unknown` is a blocker, never a fallback (`provider_billing.ts:74`, `:138`).
The opt-in `agent_provider_fallback` can name a metered provider
([Provider parity](PROVIDER-PARITY.md#subscription-only-billing-policy), rule
3). This change neither adds nor uses it, and no verdict above depends on it.

## 2. Findings per work item

| Item                                                                         | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Evidence                                                                                                                                                    | Live-verified on a host?                                 |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Unattended Codex under a ChatGPT subscription; zero intervention after setup | Designed path: one `codex login --device-auth` at setup, persisted under `CODEX_HOME` in agent state. No restart path runs `codex login`, and a revoked login should classify as unavailable rather than prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `CODEX-SUBSCRIPTION-AUTH.md` (One-time login; Restart behaviour); `SUBSCRIPTION-SOAK.md` section 3                                                          | no — operator procedure                                  |
| Noninteractive renewal                                                       | Refresh is the CLI's own, per the OpenAI behaviour cited in `CODEX-SUBSCRIPTION-AUTH.md`. Whether it succeeds unattended is the soak's test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `CODEX-SUBSCRIPTION-AUTH.md` (Why `CODEX_HOME` is persistent); `SUBSCRIPTION-SOAK.md` section 4                                                             | no — operator procedure                                  |
| Quota and remaining-usage visibility                                         | No free Codex quota probe. The budget is the newest rollout `token_count` snapshot (remaining is `100 - used_percent`), and a fresh `CODEX_HOME` is `unknown` (`no-rate-limit-event`) until a paid turn. Unknown is never zero; the row shows `quota-unknown`. `codex exec --json` carries no `rate_limits`, so the rollout file is the only source (source-level claim in `CODEX-BUDGET-SOURCES.md`, not re-verified here).                                                                                                                                                                                                                                                                                                                                           | `codex_budget.ts:1-32`, `:548`; `provider_quota.ts:9-10`; `PROVIDER-PARITY.md:44-48`, `:291-293`; `CODEX-BUDGET-SOURCES.md` (five facts; What was rejected) | no — operator procedure                                  |
| Limits and failure behaviour                                                 | Codex failures classify as authentication (`codex_output_adapter.ts:387-406`), quota-exhausted (`:410-422`), invalid-session (`:426-434`), model-unavailable (`:436-445`), network (`:447-458`), rate-limit with retry-after (`:460-473`) or task-failure (`:475-480`), using the categories in `agent_output.ts:77-88`. A bare HTTP 429 is recorded as a throttle, not an exhausted window (`CODEX-BUDGET-SOURCES.md`, Two honest limitations). The CLI does not expose retry-after to the adapter (`CODEX-BUDGET-SOURCES.md`, five facts). In auto mode a failing provider is unavailable until its reset, or for five minutes when none was reported (`PROVIDER-PARITY.md:190-193`; `provider_auto_state.ts:27-28`). The vendor page gives no per-model rate limit. | as cited                                                                                                                                                    | no — operator procedure                                  |
| Credential isolation                                                         | `buildIsolatedCodexChildEnv` deletes `OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_HOME` from its copy, then sets only the selected account's values (`codex_env.ts:118-147`). The container mounts only enabled providers' credential directories, read-only (`CONTAINMENT.md:80`, `:115-119`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | as cited                                                                                                                                                    | no — operator procedure                                  |
| Per-host container CLI install                                               | Codex is pinned at 0.167.2 (raised from 0.147.0 on 2026-10-22, to 0.164.0 on 2026-10-25, then to 0.167.2 on 2026-11-12) with per-architecture SHA-256 (`container/tools.json:62-71`). `codex.sh` checks the archive digest (`container/providers/codex.sh:59-60`, `:73`) and the installed `--version` (`:83-90`). It is not in the default image (`container/tools.json:111`, `installedProviders: ["claude"]`); a host adds it through `AGENT_PROVIDERS` (`container/Containerfile:135`).                                                                                                                                                                                                                                                                            | as cited                                                                                                                                                    | no — image not built here                                |
| Session resume                                                               | `codex exec resume <id>` (`codex_executor.ts:528-530`), using the `thread_id` read from the CLI output (`codex_output_adapter.ts:200`). Used only for a stored Codex session with a prior phase (`session_resume.ts:181-188`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | as cited                                                                                                                                                    | no — operator procedure                                  |
| Sandboxed tools                                                              | Codex runs with `--dangerously-bypass-approvals-and-sandbox` (`codex_executor.ts:56`), so its own sandbox and approvals are off. The container is the boundary: read-only root (`CONTAINMENT.md:201-205`), outbound-only network (`:348-354`). Claude runs with `--dangerously-skip-permissions` (`agent_provider.ts:719`).                                                                                                                                                                                                                                                                                                                                                                                                                                            | as cited                                                                                                                                                    | no — operator procedure                                  |
| Repeatable smoke test, no production side effects                            | `provider-feasibility` is read-only by code: one `--version` per provider, no model turn, no GitHub call, no file written (`worker/deno/commands/provider_feasibility.ts:1-12`, `:117-131`). The same command was run on this host (section 6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | as cited; section 6                                                                                                                                         | yes — run on this worker host, 2026-10-17; see section 6 |
| Astra-as-manager; Sol-as-executor                                            | Both `unavailable` on this host (section 1). No API-key or metered route was tested or offered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | section 1                                                                                                                                                   | no — operator procedure (section 5)                      |
| `CODEX_HOME` default (follow-up #3955)                                       | Fixed, and #3955 is closed. The billing probe reads only an explicit `CODEX_HOME` (`agent_provider.ts:908-920`), the one home `buildIsolatedCodexChildEnv` gives the child (`agent_provider.ts:1050`). Without it the child gets no home and the CLI falls back to `$HOME/.codex` (`commands/codex_budget.ts:36-44`), which the worker never probes, so billing comes from the metered-key check instead.                                                                                                                                                                                                                                                                                                                                                              | code read; #3955 (closed)                                                                                                                                   | no — operator procedure                                  |

## 3. Provider capability matrix

| Capability                        | claude                                                                                                                   | codex                                                                                                                                                                                                                                      | gemini                                                                                                                                                                                                                                                          | deepseek                                                                                                                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixed-price subscription billing  | Yes: `CLAUDE_CODE_OAUTH_TOKEN` (`agent_provider.ts:818`)                                                                 | Yes, when a ChatGPT login is stored under `CODEX_HOME`; a probe, not a variable (`agent_provider.ts:908-947`)                                                                                                                              | Yes, when a Google-account login is stored under an explicit `GEMINI_CLI_HOME`; a probe, not a variable (`agent_provider.ts:1088-1120`)                                                                                                                         | None declared (`agent_provider.ts:1245-1248`)                                                                                                                                                                                                  |
| `--agents` carried                | Yes (`agent_provider.ts:737-739`)                                                                                        | No, dropped silently (`agent_provider.ts:995-1033`); an `issue` run carrying them is rerouted to Claude or stripped before spawn (`issue_run_provider_agents.ts`, Issue #4109; the `claude_runner.ts` refusal, Issue #4010, is a backstop) | No, dropped silently (contract section 7; `agent_provider.ts:1147-1174`); an `issue` run carrying them is rerouted to Claude or stripped before spawn (`issue_run_provider_agents.ts`, Issue #4109; the `claude_runner.ts` refusal, Issue #4010, is a backstop) | Stripped with a warning (`agent_provider.ts:1311-1312`); an `issue` run carrying them is rerouted to Claude or stripped before spawn (`issue_run_provider_agents.ts`, Issue #4109; the `claude_runner.ts` refusal, Issue #4010, is a backstop) |
| Advisor edit guard (`--settings`) | Yes, gated to Claude (`claude_runner.ts:1530-1539`; `agent_provider.ts:744-745`)                                         | No                                                                                                                                                                                                                                         | No                                                                                                                                                                                                                                                              | Dropped silently (`agent_provider.ts:1323`; contract section 7)                                                                                                                                                                                |
| Compaction lever                  | Yes (`stream_compaction.ts:58-62`)                                                                                       | No (`stream_compaction.ts:150-153`; `compaction unavailable` at `:296`)                                                                                                                                                                    | No                                                                                                                                                                                                                                                              | Yes (`stream_compaction.ts:58-62`)                                                                                                                                                                                                             |
| Session resume                    | Session flags from stored state (`agent_provider.ts:767-773`)                                                            | `exec resume <thread id>` (`codex_executor.ts:528-530`)                                                                                                                                                                                    | By worker-generated id: `--session-id <id>` first, `--resume <id>` once Gemini reported it (`gemini_executor.ts:283-285`; `session_resume.ts:214-228` `geminiSessionFlags`, Issue #5342)                                                                        | Claude-shaped flags (`agent_provider.ts:1316-1319`)                                                                                                                                                                                            |
| CLI sandbox                       | `--dangerously-skip-permissions` (`agent_provider.ts:719`)                                                               | `--dangerously-bypass-approvals-and-sandbox` (`codex_executor.ts:56`)                                                                                                                                                                      | `--approval-mode yolo`; no `--sandbox` (`gemini_executor.ts:65-71`)                                                                                                                                                                                             | unverified                                                                                                                                                                                                                                     |
| Quota probe                       | Status adapter, five-hour and seven-day windows (`provider_auto_runtime.ts:261`, `:455-456`; `PROVIDER-PARITY.md:39-43`) | Rollout snapshot, unknown until a paid turn (`codex_budget.ts`; `PROVIDER-PARITY.md:44-48`, `:291-293`)                                                                                                                                    | Passive: a login is `available` with no windows and no probe (`provider_auto_runtime.ts:368-390`, Issue #5344)                                                                                                                                                  | None (`provider_auto_runtime.ts:461-467`)                                                                                                                                                                                                      |
| Container install                 | In the default image (`container/tools.json:111`)                                                                        | Pinned; opt-in via `AGENT_PROVIDERS`                                                                                                                                                                                                       | Pinned; not default                                                                                                                                                                                                                                             | Pinned; not default                                                                                                                                                                                                                            |

- Sub-agents run inside the advisor's single CLI process (contract section 6).
  Claude is the only provider with a sub-agent and guard path today.
- The evaluator's `cli-sandbox-bypassed` caveat is keyed to Codex's flag only
  (`provider_feasibility.ts:186`, `:236`, `:381`), so Claude's
  `--dangerously-skip-permissions` and Gemini's `--approval-mode yolo` are not
  reported.
- The evaluator's own quota reading is Codex-only
  (`commands/provider_feasibility.ts:252-254`). Every Claude row therefore
  prints `quota-unknown (no free quota probe for this provider)`, even though
  the status adapter above exists.

## 4. API-equivalent cost attribution caveats

Decision (2026-10-13): report estimated API-equivalent USD only. No subscription
fee is allocated and no seat is amortised. Manager, executor, reviewer, retries
and failed attempts are attributed at published pricing, and missing data is
flagged.

1. **An estimate, not a bill.** Non-Claude rows are priced at the API-equivalent
   list price and labelled `(API-equivalent)` (`token_usage.ts:449-456`;
   `cost_estimate.ts:362`). No subscription quota is converted to USD.
2. **Priced Codex rows.** `gpt-5-codex`, `gpt-5-mini` and `gpt-5` carry rows
   marked `apiEquivalent: true` (`token_usage.ts:241-281`, `:474-476`).
3. **Dotted ids are understated.** The `gpt-5` prefix also matches `gpt-5.2` and
   `gpt-5.3-codex`, which the table's comment says OpenAI prices dearer. They
   cost at the `gpt-5` rate (`token_usage.ts:464-467`). By default the worker
   routes none of them: the default Codex tiers route to `gpt-6-astra`,
   `gpt-6.1-sol` and `gpt-6-luna` (`token_usage.ts:469-473`;
   `config_defaults.ts:1333-1354`, `:1379-1383`); an operator override
   (`codex_executor.ts:152-158`) can route one.
4. **No row for `gpt-6-astra` or `gpt-6.1-sol`.** `lookupModelPricing` returns
   `null` (`token_usage.ts:654`, `:708`). The two surfaces then disagree. Run
   statistics leave the model out of the total, show `pricing unknown` and mark
   the heading `(partial — see below)` (`cost_estimate.ts:267-285`, `:347-359`).
   The credit log and daily summary charge it at `UNPRICED_UPPER_BOUND_PRICING`
   and list it in `unpricedModels` (`token_usage.ts:485-501`, `:761-771`;
   `credit_tracker.ts:661`, `:677`, `:681`). That upper bound is deliberate
   (Issue #3870). A run's run-statistics figure can therefore be lower than what
   the spend ceiling counts.
5. **Missing usage is unknown, never zero.** A Codex run with no usable usage is
   `usageUnknown` and carries a warning (`provider_token_usage.ts:108-135`). The
   credit entry records the flag (`claude_runner.ts:2988-3008`), and the daily
   summary counts it separately (`credit_tracker.ts:607`).
6. **Sub-agents.** Claude's `--agents` sub-agents run inside the advisor's CLI
   process (contract section 6), so their tokens sit in the advisor's
   invocation. A per-model split needs Claude's per-model breakdown. Without
   one, a multi-model run is marked `sub-agents: not costed`
   (`planning_run_stats.ts:599-637`; `cost_estimate.ts:374`). The Codex adapter
   reads no per-model breakdown or served-model list, so a Codex run cannot be
   split by role.
7. **Retries and failed attempts.** Recorded: every `runClaudeWithTimeout`
   invocation that settles writes one credit entry (`claude_runner.ts:2996`)
   before failure classification (`:3044-3048`). The retry loop calls it once
   per attempt and counts `totalInvocations` (`claude_runner.ts:3786-3787`), so
   each attempt is its own entry. A failed attempt is costed at whatever usage
   it reported, and otherwise recorded as `usageUnknown`. Not confirmed, so
   treated as missing data: attempts that fail before the child settles; retries
   made by other modules (whether `infra_retry.ts`, `haiku_refusal_retry.ts` and
   others re-enter the same call is not traced); and a lost credit write, which
   is fire-and-forget and only logs a warning (`claude_runner.ts:3012-3022`).
8. **Model attribution.** The credit model is the requested id
   (`claude_runner.ts:2971-2974`). An unresolved model is logged as the sentinel
   `default` (`claude_runner.ts:913`), which has no price row and is charged at
   the upper bound.

**Missing data, explicitly:** Codex subscription consumption in tokens or
windows (never converted, so every Codex figure is API-equivalent only); the
Codex served model (not recorded); prices for `gpt-6-astra` and `gpt-6.1-sol`
(none); attempts that fail before the child settles and retries outside the
runner wrapper (not traced); failed credit appends (warning only); and a
per-role split for any Codex run.

## 5. Smoke test

### Command contract

From `worker/deno`:

```bash
deno run --allow-read --allow-env --allow-run mod.ts provider-feasibility \
  [--providers claude,codex] [--models codex:gpt-6-astra,...] \
  [--validated-models codex:gpt-6.1-sol,...] [--codex-home DIR] [--credential-dir DIR]
```

- Runs only `<binary> --version` per provider, under a scrubbed environment
  (`commands/provider_feasibility.ts:117-131`). No model turn, no GitHub API
  call, no file written (`:1-12`).
- Reads the provider's `provider.env` under the credential directory as the
  worker provisions it. The file values overlay the parent environment
  (`commands/provider_feasibility.ts:226-238`). Output carries variable names
  and state labels only, passed through `redactSecrets` (`:138`, `:143`,
  `:382-390`).
- Default candidates: claude `opus`, `sonnet`, `haiku`; codex `gpt-6-astra`,
  `gpt-6.1-sol`, `gpt-6-luna` — the Codex tiers mapped to Claude's on 2026-10-22
  (`provider_feasibility.ts`, `DEFAULT_CANDIDATES`). Until then the codex list
  was `gpt-5-codex`, `gpt-5`, `gpt-5-mini`, `gpt-6-astra`, `gpt-6.1-sol`; the
  rows below were evaluated against that list.
- Rows: one manager row per model, then for each manager provider one executor
  and one reviewer row per model. That is 40 rows by default
  (`provider_feasibility.ts:280-302`).
- Capabilities come from each provider's own `buildInvocation` output
  (`--agents`, `--settings`, `--dangerously-bypass-approvals-and-sandbox`), not
  a hard-coded list (`provider_feasibility.ts:197-239`).
- `--validated-models` adds to the fleet baseline
  (`commands/provider_feasibility.ts:343-355`). `--codex-home` sets `CODEX_HOME`
  for the probe (`:357-359`).

Output format (`provider_feasibility.ts:404-421`):

```text
[feasibility] rows=<n> go=<n> no-go=<n> unavailable=<n>
[feasibility] <verdict> role=<role> manager=<p> provider=<p> model=<m> blockers=<...|none> caveats=<...|none>
```

Blockers make a row `no-go`: `provider-not-registered`,
`manager-provider-not-registered`, `host-not-probed`,
`cli-not-runnable (<detail>)`, `billing-<mode> (<reason>)`,
`metered-credential-reaches-child (<names>)`,
`cross-provider-dispatch-not-implemented (...)`, `no-sub-agent-definitions`,
`no-advisor-edit-guard` (`provider_feasibility.ts:312-395`). `cli-not-runnable`
covers a missing binary (detail `not on PATH`) and a CLI whose `--version` exits
non-zero (detail `exit <code>: <first stderr line>`, redacted and capped at 200
characters, or `exit <code>` when stderr is empty). It was named
`cli-not-installed` until the rename noted in section 6.
`model-not-validated-on-host` makes it `unavailable`. Caveats never block:
`quota-unknown (<detail>)`, `cli-sandbox-bypassed (...)`,
`api-equivalent-price-missing`.

```mermaid
flowchart TD
    A["provider-feasibility<br/>read-only argv"] --> P["Per provider: overlay provider.env,<br/>then binary --version"]
    P --> F["Host facts: CLI version, billing,<br/>metered names in child, quota visibility"]
    C["Capability probe: each buildInvocation output<br/>--agents, --settings, sandbox bypass"] --> E
    F --> E["Evaluator: blockers and caveats per row"]
    V["Fleet baseline plus --validated-models"] --> E
    E --> R["Report: header line, then one line per row"]
```

### Reading the verdicts

- `go`: no blocker. Caveats may still apply.
- `no-go`: at least one blocker. The `blockers=` list says which.
- `unavailable`: not validated on this host. Its structural blockers are still
  listed, so validation alone does not turn a Codex row into `go`.

### Live entitlement check (opt-in, manual)

This consumes fixed-price subscription quota. It must never use an API key.

1. Use a fresh directory: `cd "$(mktemp -d)"`.
2. Run with `CODEX_HOME` set to the persistent subscription home and both
   API-key variables unset (layout per `CODEX-SUBSCRIPTION-AUTH.md`):

   ```bash
   cd "$(mktemp -d)" && env -u OPENAI_API_KEY -u CODEX_API_KEY \
     CODEX_HOME=/home/vibe/auto-issue-work-agent-state/codex \
     codex exec --model gpt-6.1-sol --sandbox read-only --skip-git-repo-check \
     "Reply with the single word OK"
   ```

   The `codex exec --model gpt-6.1-sol` form matches the vendor page's CLI
   example `codex exec -m gpt-6.1-sol` (fetched 2026-10-17). Only
   `--sandbox read-only` is unverified against an installed CLI.

3. If it fails as model-unavailable, authentication or quota-exhausted
   (`codex_output_adapter.ts:387-445`), record nothing.
4. On success, re-run the smoke test with
   `--validated-models codex:gpt-6.1-sol`. The command writes no file, so the
   operator keeps the record.
5. To read the quota snapshot without a turn, run
   `deno run --allow-read --allow-env mod.ts codex-budget --codex-home <dir>`
   from `worker/deno` (`CODEX-BUDGET-SOURCES.md`, The live diagnostic).
6. The restart and token-refresh steps are in
   [Subscription soak](SUBSCRIPTION-SOAK.md) sections 3 and 4, not restated
   here.

## 6. What was and was not verified on this host

**Observed run, this worker host, 2026-10-17.** From `worker/deno`:

```bash
deno run --frozen --lock=deno.lock --allow-read --allow-env --allow-run --allow-sys=hostname mod.ts provider-feasibility
```

Observed header: `[feasibility] rows=40 go=9 no-go=6 unavailable=25`. The rows
match the table in section 1:

- Claude: the nine rows for `opus`, `sonnet` and `haiku` as manager, and as
  executor and reviewer under a Claude manager, printed `go`. Each carries the
  caveat `quota-unknown (no free quota probe for this provider)`.
- Codex: every Codex row (25) printed `unavailable`. Each carried
  `cli-not-runnable (not on PATH)`,
  `billing-unknown (subscription-credential-missing)` and the caveat
  `quota-unknown (no-session-file)`. The label was `cli-not-installed` when this
  run was recorded and was renamed afterwards; the verdicts and counts are
  unchanged.
- No-go: the six Claude executor and reviewer rows under a Codex manager, each
  blocked by `cross-provider-dispatch-not-implemented`.
- Stderr on the same run carried three
  `[SECURITY] refusing to stage the gh credential` lines
  (`lib/gh_credential_stage.ts:420`) and a final
  `[SECURITY] cannot re-stage the gh credential` line (`:435`). The run has no
  `--allow-write`, so staging was refused and nothing was written. The code path
  that reaches staging was not traced, so "no file written" holds under this
  permission set.

**Not verified:**

- Codex is not installed on this host (the evaluator reports
  `cli-not-runnable (not on PATH)`). No login, quota read, refresh, resume or
  model turn was run.
- Vendor statements were fetched on 2026-10-17 from
  https://developers.openai.com/codex/models, which redirected to
  https://learn.chatgpt.com/docs/models. They are dated to that fetch. The page
  says the GPT-6.1 Sol launch rollout includes Plus, Pro, Business, Enterprise
  and Edu in Codex, that Enterprise and Edu keep it off until an administrator
  enables it, and that "Free and Go are not included at launch". It says Astra
  availability "depends on the rollout, your sign-in method, and your client"
  and that "Some paid plans omit Astra Extra High", without stating which plans
  or sign-in methods get Astra. It gives no per-model rate limit. It states that
  `gpt-5.4` and `gpt-5.4-mini` retired from Codex with ChatGPT sign-in on August
  31, 2026, that `gpt-5.5` retires on October 14, 2026 at 19:00 UTC, and that
  `gpt-5.2` and `gpt-5.3-codex` are deprecated. It does not mention `gpt-5`,
  `gpt-5-codex` or `gpt-5-mini`. Their entitlement under ChatGPT sign-in is
  therefore unverified, and they are not claimed to be retired.
- Whether the pinned CLI 0.167.2 (`container/tools.json:65`) accepts
  `gpt-6-astra` or `gpt-6.1-sol` is unverified. A model-unavailable result may
  come from the pin rather than the entitlement.
- No container image was built. `codex.sh` was read, not run.
- DeepSeek sandbox facts are unverified. Gemini's `--approval-mode yolo` is read
  from code (`gemini_executor.ts:65-71`), not run against an installed CLI. The
  evaluator's quota reading covers Codex only (section 3).
- The `CODEX_HOME` fix (section 2, #3955, closed) is code-read only: whether the
  CLI's `$HOME/.codex` fallback persists inside the container is unverified.
- Evaluator gap: `cli-sandbox-bypassed` covers only Codex's flag, so Claude's
  and Gemini's bypasses are not reported (section 3).

## 7. What would change the verdicts

In the order [Manager-worker contract](MANAGER-WORKER-CONTRACT.md) section 9
sets (steps 3 to 7):

1. An explicit provider capability record (step 3). Today the evaluator reads
   `buildInvocation` output instead.
2. A fail-loud refusal when the split is on and a provider cannot carry the
   contract (section 8 invariant; step 4). For `--agents` on the native split
   path this is now delivered before spawn by the issue-run planner
   (`issue_run_provider_agents.ts`, Issue #4109), which reroutes or strips such
   a run under Codex, Gemini and DeepSeek; `runClaudeWithTimeoutBody` in
   `claude_runner.ts` refuses loudly as a backstop (Issue #4010). DeepSeek still
   drops `settings` silently at the descriptor layer, but the edit-guard hook is
   only requested for Claude.
3. A provider-neutral edit guard (step 6). Today the guard exists only for
   Claude (contract section 6).
4. Cross-provider dispatch. Only this lifts
   `cross-provider-dispatch-not-implemented` for Sol, or any Codex executor,
   under a Claude manager. It is not implemented.
5. A pricing row for any newly routed model. The comment at
   `token_usage.ts:464-473` says a dotted `gpt-5.x` id is under-stated at the
   `gpt-5` rate until it has its own row, and to add each unpriced Codex tier's
   row once its price is known.
6. A passing live entitlement check on the host (section 5) and a completed soak
   ([Subscription soak](SUBSCRIPTION-SOAK.md)). Validation alone does not make a
   Codex row `go`.
7. A vendor statement that Astra is exposed to the coding agent under
   fixed-price terms. Without one, Astra stays `unavailable`, and the manager
   contract still blocks it.
8. Any CLI pin change in `container/tools.json`, since it changes the capability
   and entitlement facts.
