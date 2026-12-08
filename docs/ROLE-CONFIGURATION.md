# Independent role configuration

Issue runs keep the native Claude manager and sub-agents by default. Independent
CLI dispatch is opt-in, on both the main worker loop and the standalone
`execute-claude-phase` command. The change implements the orchestration required
by #3643; it does not reopen the cancelled orchestration ticket.

## Configuration and precedence

Each host reads its own operator-owned `.config.json`. Repository settings come
from that file's `repo_config`, never from a checked-out repository. An example:

```json
{
  "agent_providers": ["claude", "codex"],
  "external_orchestration": true,
  "external_orchestration_settings": {
    "manager": { "provider": "claude", "model": "sonnet", "effort": "high" },
    "executor": {
      "provider": "codex",
      "model": "gpt-6.1-sol",
      "cli_adapter": "codex"
    },
    "reviewer": { "provider": "claude", "model": "opus", "effort": "high" },
    "max_retries": 1,
    "max_concurrency": 1,
    "max_invocations": 6
  },
  "repo_config": {
    "org/legacy": { "external_orchestration": false },
    "org/other": {
      "external_orchestration_settings": {
        "executor": { "provider": "claude", "model": "haiku", "effort": "high" }
      }
    }
  }
}
```

The named Codex model must be available under the host's subscription; this
example does not establish entitlement. A model rejection fails the invocation
rather than selecting another provider or activating API billing.

Repository role fields override host fields. Changing a role's provider clears
inherited model, effort and adapter settings from the previous provider, and the
role takes the new provider's own default for it. With no role selections,
external dispatch uses a Sonnet/high manager, a Haiku/high executor, and a
separate read-only Opus/high reviewer call. Opus does the code reviews (owner
decision 2026-10-22), so the reviewer is never the manager reviewing its own
work. This reviewer checks the issue implementation; post-PR review and required
CI retain their existing gates.

| Role     | Claude default    | Codex default (role moved to `codex`) |
| -------- | ----------------- | ------------------------------------- |
| manager  | `sonnet` / `high` | `gpt-6.1-sol` / `high`                |
| executor | `haiku` / `high`  | `gpt-6-luna` / `high`                 |
| reviewer | `opus` / `high`   | `gpt-6-astra` / `high`                |

A model or effort named beside the provider still wins. A provider with no row
(Gemini, DeepSeek) leaves the role's model to that provider's phase routing.

Supported effort values are `low`, `medium` and `high`. `cli_adapter`, when
specified, must name the selected provider's registered adapter; arbitrary
executables are not accepted. Unknown keys, malformed settings, mismatched
adapters and providers absent from `agent_providers` fail configuration loading.
Setup preserves these operator overrides. An absent switch preserves native
behaviour, including existing model, phase and sub-agent-tier settings.

## Execution and safeguards

```mermaid
flowchart LR
  H[Host settings] --> E[Effective settings]
  R[Repository overrides] --> E
  E --> S{Opted in?}
  S -->|No| N[Native dispatch]
  S -->|Yes| P[Subscription and CLI preflight]
  P --> M[Read-only manager plan]
  M --> W[Executor edits and tests]
  W --> V[Read-only review]
  V --> G[Existing completion, CI and merge gates]
```

External dispatch is sequential. `max_concurrency` above one is refused. Claude
roles use CLI tool denials through `--disallowed-tools`. Codex roles run in the
worker container with approval prompts and multi-agent delegation disabled.
Codex does not enforce named tool denials: the worker holds a manager or
reviewer to read-only by recording the checkout before the call and restoring
checkout changes afterwards (Issue #4356). This does not deny Bash or prevent
commands and builds outside the checkout. Codex's own `--sandbox` is not used:
it needs bubblewrap and a fresh procfs mount, which the agent container cannot
provide. Gemini is admitted as `executor`, `spec_reviewer`, `standards_reviewer`
and `explorer`, with its tool denials enforced through a per-run settings file
(Issue #5341). A Gemini `manager` is refused because Gemini cannot compact its
stream. DeepSeek has no proved fixed-price subscription. The Gemini `manager`
and DeepSeek combinations fail closed. A role call never moves to
`agent_provider_fallback` after a model refusal: the gate pins the role's
provider through the retry ladder (Issue #4986). Explicit provider selection
still does not provide filesystem/network isolation. A host without the
requested CLI or subscription fails before paid work. Observed exhausted or
unavailable quota also refuses; unknown quota remains unknown and the runner
handles a provider's actual quota response.

Each role invokes the existing provider adapter and its credential-isolation
path. No session transcript is resumed across roles, model and provider fallback
are disabled, and role invocations are labelled for lifecycle cost attribution.
Effective selections are logged. Checkpoints are stored beside the work volume,
scoped by repository and issue; the lease identity includes branch and role
configuration so changed settings cannot replay another configuration's
completed calls. Retries, call count and optional estimated-cost limits bound
orchestration; the cost limit is checked between calls, not a guarantee of the
cost of the next call. No code purchases subscriptions or changes billing.

## Rollback and verification

Set `external_orchestration` to `false` on the host or repository and restart
the worker. The native path resumes with the existing configuration keys.
Different hosts can choose different providers without changing repository or
issue selection. This configuration does not select or rebalance experiment
cohorts.

Behavioural tests cover configuration layering, malformed overrides, adapter
validation, same-provider and cross-provider handoffs, independent review,
context separation, checkpoint recovery and native rollback. Live subscription
entitlements must be verified on each participating host.
