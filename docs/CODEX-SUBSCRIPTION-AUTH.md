# Codex subscription authentication

**Issue:** #1924 · **Parent:** #1923

VibeCoder's unattended Codex path is designed for a **ChatGPT fixed-price
subscription**, not metered OpenAI API billing. The operator performs the
interactive login once during initial host setup; normal worker/container
refreshes must not require a browser, TTY or device-code confirmation.

## Why `CODEX_HOME` is persistent

Codex stores file-based login state in `auth.json` under `CODEX_HOME`. OpenAI's
authentication documentation states that ChatGPT-login tokens are refreshed
automatically during use before expiry, so the directory must remain writable
and survive replacement of the disposable worker container.

VibeCoder already has a persistent, writable `vibe-agent-state` named volume for
coding-agent configuration and session state. Use a Codex home beneath that
volume rather than making the provider credential mount writable. The provider
credential mount stays read-only; it may identify the selected `CODEX_HOME`,
while the live, refreshable `auth.json` lives in persistent agent state. The
read-only credential directory may also hold the one-time login seed.

The important containment rule is unchanged: only the selected Codex invocation
receives its `CODEX_HOME`. Claude and other providers must never receive Codex
authentication state.

## One-time login

Use the Codex CLI's ChatGPT login during initial setup. On a headless host,
OpenAI recommends device-code authentication:

```bash
codex login --device-auth
```

Alternatively, log in on a trusted machine with a browser and securely seed the
resulting `auth.json` into the persistent Codex home. OpenAI documents both
methods and warns that `auth.json` contains access tokens and must be treated
like a password.

Configure Codex itself to keep credentials in the file-backed home and to reject
an API-key login method:

```toml
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
```

For the contained worker the persistent location should be under the agent-state
volume, for example:

```text
/home/vibe/auto-issue-work-agent-state/codex
```

The exact container user/path follows the VibeCoder container manifest; do not
replace it with a mount of the host home directory.

Provision `~/.vibe-coder/credentials/codex/provider.env` with:

```text
CODEX_HOME=/home/vibe/auto-issue-work-agent-state/codex
```

Place the existing ChatGPT `auth.json` beside `provider.env`, with both files
owner-only (`0600`) and the directory `0700`. The startup credential loader
recognises `CODEX_HOME` as a state selector, separate from pasteable API keys.
Before automatic provider selection, it seeds a missing persistent login from
that file. Subsequent starts retain the refreshed login and never overwrite it
with the original seed. A missing, metered or over-permissioned seed fails
loudly; no interactive login or API-key fallback is attempted.

No host home directory or conversation history needs to be mounted. A newly
seeded home has unknown quota until its first Codex session records rate limits;
unknown subscription quota remains eligible after providers with fresh known
capacity. An exhausted Claude subscription cannot outrank it.


## Billing fail-closed rule

When an invocation selects a non-blank `CODEX_HOME`, VibeCoder deliberately
removes `OPENAI_API_KEY` and `CODEX_API_KEY` from that Codex child's environment,
even if either variable exists in the parent process. A revoked or exhausted
subscription therefore fails as a subscription; it cannot silently turn into
metered API spend.

The older explicit API-key path is retained for compatibility when **no**
`CODEX_HOME` is selected. It is not eligible for the subscription-only automatic
routing introduced by #1923/#1925/#1926.

## Restart behaviour

The worker container is disposable; the Codex authentication directory is not.
A restart must therefore have this shape:

```text
container N                persistent agent-state volume          container N+1
    │                                  │                               │
    └── Codex writes refreshed ───────▶│◀──── reads same auth.json ────┘
        auth.json                      │
                                       │ survives image/container refresh
```

No restart path should execute `codex login`. If authentication is revoked or
otherwise cannot refresh, classify the provider as unavailable and let the
provider-routing layer deal with it; never prompt an unattended worker.

## Verification

Before enabling Codex on a production host:

1. Perform the one-time ChatGPT login.
2. Confirm `auth.json` is present in the persistent Codex home and is not in the
   repository, logs or read-only provider credential mount.
3. Run a Codex-only smoke issue.
4. Destroy/recreate the worker container and run another smoke issue without
   logging in again.
5. Confirm no `OPENAI_API_KEY` or `CODEX_API_KEY` reaches a subscription-mode
   Codex child.

The longer restart/token-refresh qualification belongs to #1927 and is recorded
in [Subscription soak](SUBSCRIPTION-SOAK.md); this issue establishes the
persistent authentication and billing boundary that qualification exercises.

## Fleet PR review rounds

A fleet PR review round runs in a container that does not mount the
`vibe-agent-state` volume, so the worker's login on that volume is not
reachable there. The round instead tries its own Codex home first:
`<log_dir>/review-fleet-prs/codex` (`~/logs/review-fleet-prs/codex` with the
fleet's config). `run.sh` creates it owner-only (0700) on the log directory's
mount, which every round's container shares and which outlives the round, and
passes its in-container path as `VIBE_REVIEW_CODEX_HOME`. `run.sh` writes no
login into it and does not prune it.

Log in to that directory once, with its own ChatGPT login, for example on the
host with the Codex CLI:

```bash
CODEX_HOME=~/logs/review-fleet-prs/codex codex login --device-auth
```

with a `config.toml` in that directory holding
`cli_auth_credentials_store = "file"` and `forced_login_method = "chatgpt"`
(as above). When its `auth.json` is a login, the round runs Codex on a private
copy of it, and the worker writes a refreshed login back there so it persists
across rounds, even when the round's container was killed (Issue #5973). Only
the login is copied: other settings in that `config.toml` do not reach the
round. The copies sit in `codex-agent-state` beside the home.

It must be its own login. Do not copy the worker's seed or the worker's
agent-state `auth.json` there. ChatGPT login refresh tokens rotate, so a copy
shares its refresh token with the worker's and whichever refreshes first can
sign the other out. The round refuses a copy of the seed. See
[running-unattended.md](../.claude/skills/review-fleet-prs/references/running-unattended.md)
for the log lines and the other credentials a round can use.

## Upstream reference

OpenAI Codex authentication documentation:
https://developers.openai.com/codex/auth
