# Agent output fixtures (Issue #1695)

Inputs for the provider-neutral output adapters
(`worker/deno/lib/agent_output.ts`, `claude_output_adapter.ts`,
`codex_output_adapter.ts`, `gemini_output_adapter.ts`). Every fixture states its
provenance below — **recorded** means it came out of the pinned CLI on this
machine, **derived** means it was written to the CLI's documented event shape
because that CLI could not be run here. Nothing is presented as a recording that
is not one.

No fixture carries a credential. Authentication-failure recordings used no
provider credential; the Codex success recording below used only a synthetic key
against a loopback server.

## Recorded — Codex CLI 0.180.0

Both files came from the real ARM64 CLI of `@openai/codex@0.180.0-linux-arm64`
(tarball SHA-512 matched npm's integrity field; SHA-256
`c023b0091a4ecbd300f3dccdda38c65b325149569afd3b23878a151ee6372c12`), run on
Linux ARM64 with a private HOME/CODEX_HOME, a synthetic key and a loopback
Responses API. No model service answered.

`codex-0.180.0-mcp-task-recorded.jsonl` is unedited stdout: a loopback stdio MCP
server speaking protocol 2026-07-28 returned a task, the CLI polled it and
emitted `item.updated` progress. 0.179.0 did not follow the task.

`codex-0.180.0-lost-session.stderr` is unedited stderr of `codex exec resume`
for a thread absent from CODEX_HOME: exit 1, no stdout.

## Recorded — Codex CLI 0.179.0

`codex-0.179.0-recorded.jsonl` is unedited stdout from the real ARM64 CLI, run
on a Linux ARM64 host with an empty private HOME/CODEX_HOME and a fixture-only
Responses API server on `127.0.0.1`. No provider service was contacted. The
published `@openai/codex@0.179.0-linux-arm64` tarball's SHA-512 matched npm's
integrity field; its SHA-256 is
`8a712f8d26f108851f47c6c0ae84d6992b2e885bf5ef7754327824226307c233`.

The server sent `response.created`, an assistant message with `fixture success`,
and `response.completed` with 12 input tokens (4 cached), 3 output tokens and 15
total tokens. The CLI exited 0 after one `/v1/responses` request. The recording
includes its fallback-model metadata warning; the adapter must still return the
final message, session and usage. The same distribution's
`codex-code-mode-host --help` exited 0. This checks the CLI protocol and host
executable, not a live model's tool execution or either container architecture.

`codex-0.179.0-tool-recorded.jsonl` was recorded on 21 December 2026 from that
same integrity-verified distribution. A loopback Responses server returned an
`exec_command` function call for `printf fixture-tool-ok`; the CLI emitted its
successful command-execution event and sent the tool output in its second
request before completing with `fixture success`. The run exited 0, used only a
synthetic key and private HOME/CODEX_HOME, and contacted no model service.
Totals across both requests are 24 input tokens (8 cached) and 6 output tokens.
The separate code-mode host's `--help` also exited 0; this does not establish
its complete gRPC protocol or a container build.

## Recorded — Claude / DeepSeek native CLI 2.1.353

`claude-2.1.353-recorded.jsonl` and `deepseek-2.1.353-recorded.jsonl` came from
the integrity-verified official native package on Linux ARM64. The registered
providers' `buildInvocation` and `buildChildEnv` methods supplied the actual
worker argv and environment; the CLI contacted a loopback Anthropic-protocol SSE
fixture with synthetic credentials, isolated HOME/config and no ambient MCP
settings. The fixture asserted Claude's API-key header and DeepSeek's selected
bearer credential, with no Anthropic API-key header for DeepSeek.

Each run returned `fixture-native-ok`, 10 input tokens and 4 output tokens and
exited 0. Separate real runs verified aliases fable/opus/sonnet/haiku against
claude-fable-5-2 / claude-opus-5-5 / claude-sonnet-5-5 / claude-haiku-5-5;
DeepSeek's requested `deepseek-v4` reached its fixture unchanged. These are
protocol observations, not live account or container qualification. The saved
streams normalise working directories, session IDs and message UUIDs; other CLI
fields remain as captured. Historical error fixtures below remain intact.

## Recorded — Claude Code 2.1.261 (historical capture)

Captured with the installed CLI, which reports `2.1.261 (Claude Code)`:

```bash
claude -p "<prompt>" --model haiku --output-format stream-json --verbose \
  --dangerously-skip-permissions < /dev/null > <name>.jsonl 2> <name>.stderr
```

| Fixture                                               | Invocation                      | What it shows                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-2.1.261-auth-failure.jsonl`                   | `-p "Respond with exactly: OK"` | `subtype: "success"` on a `result` line that is `is_error: true` — the envelope must never be read as success. The `assistant` line carries `error: "authentication_failed"`, the structured evidence the adapter prefers. Exit 1. |
| `claude-2.1.261-invalid-session.jsonl` / `.stderr`    | `--resume not-a-uuid`           | A start-up refusal of the session flags: one `result` line with `subtype: "error_during_execution"` and the CLI's own wording on stderr. Exit 1.                                                                                   |
| `claude-2.1.261-unrecognised-model.jsonl` / `.stderr` | `--model no-such-model-9x`      | stderr carries `[claude-code:unrecognized_model]` while stdout carries the authentication failure — both are preserved, and authentication wins because it is the CLI's own structured verdict. Exit 1.                            |

Sanitisation applied to the recordings, and nothing else: `session_id` values
replaced with `00000000-0000-4000-8000-000000000001`, host paths rewritten to
`/workspace`, the host-specific `tools` / `skills` / `slash_commands` /
`plugins` / `agents` / `memory_paths` / `messaging_socket_path` / `mcp_servers`
/ `capabilities` / `terminal_slash_commands` keys of the `init` line dropped,
and the shell's `Shell cwd was reset …` epilogue removed from stderr.

## Derived — Claude Code 2.1.261 envelope shapes

No credential was available here, so a _successful_ run could not be recorded.
These reuse the recorded envelope shapes above with the message content changed:

| Fixture                                          | What it shows                                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-2.1.261-success-quoted-rate-limit.jsonl` | Exit 0, `is_error: false`, and prose that quotes "429 Too Many Requests" and "Claude AI usage limit reached". A success, never a refusal. |
| `claude-2.1.261-usage-limit.stderr`              | A stderr-only usage-limit refusal carrying the CLI's machine-readable pipe-and-epoch-seconds reset suffix.                                |

## Derived — Codex CLI 0.147.0 (`codex exec --json`)

The Codex CLI is not installed in this environment (the default image installs
Claude alone — `installedProviders` in `container/tools.json`), so these are
written to the documented JSONL event shapes rather than recorded. The adapter
accepts **both** envelope generations, which is why one fixture is the legacy
`{"id":…,"msg":{…}}` protocol shape.

| Fixture                                 | What it shows                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex-0.147.0-success.jsonl`           | `thread.started` → `item.completed` (agent message) → `turn.completed` with usage. The final message quotes "429 Too Many Requests"; it is still a success. |
| `codex-0.147.0-usage-limit.jsonl`       | `turn.failed` with `usage_limit_reached`, a weekly scope and `resets_in_seconds`.                                                                           |
| `codex-0.147.0-rate-limit-429.jsonl`    | `turn.failed` with HTTP 429 and `retry_after_seconds` — transient, **not** an exhausted subscription.                                                       |
| `codex-0.147.0-auth-401.jsonl`          | An `error` event with HTTP 401 — authentication, **not** model-unavailable.                                                                                 |
| `codex-0.147.0-not-logged-in.stderr`    | A stderr-only failure with no stdout events at all.                                                                                                         |
| `codex-0.147.0-model-unavailable.jsonl` | `model_not_found` with HTTP 404.                                                                                                                            |
| `codex-0.147.0-malformed.jsonl`         | A non-JSON log line and a truncated final line: the agent message is still recovered and the malformed lines are counted, never thrown on.                  |
| `codex-0.147.0-legacy-envelope.jsonl`   | The `{"id":…,"msg":{…}}` protocol shape with `agent_message`, `token_count` and `task_complete`.                                                            |

These older derived cases retain coverage for errors and the legacy envelope;
the 0.179.0 and 0.180.0 recordings above add CLI compatibility evidence.

## Recorded — Gemini CLI 0.74.1

`gemini-0.74.1-recorded.jsonl` is unedited stdout from the integrity-verified
noarch npm bundle, run on Node 24.24.0 / Linux ARM64 with a private HOME and
synthetic API key. `GOOGLE_GEMINI_BASE_URL` pointed to a loopback server, which
answered one `streamGenerateContent` request with `gemini fixture success` and
usage of 12 input / 3 output tokens. The CLI exited 0. This checks the stream
protocol and parser without a live model or container build. The arguments used
for this recording omit the worker's MCP allow-list, so it is parser evidence
only. `.github/scripts/gemini-containment-smoke.ts` covers the worker's own
invocation, its tool denials and its MCP selection.

## Derived — Gemini CLI 0.68.0 (`--output-format stream-json`)

The Gemini CLI is not installed in this environment (the default image installs
Claude alone — `installedProviders` in `container/tools.json`), and no Gemini
credential is present, so these are written to the event shape the pinned CLI
emits rather than recorded. That shape was read from the published 0.68.0 bundle
(`bundle/gemini-Q2FNZWQG.js` and `chunk-2OHBIZ5H.js`), whose sha256
(`325099dd…`) matched the pin at the time. Every `result` line carries a `stats`
object shaped as `gemini_token_usage.ts` documents.

| Fixture                              | Exit | What it shows                                                                                                                                                                                                                   |
| ------------------------------------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini-0.68.0-success.jsonl`        | 0    | `init` → the echoed user `message` → assistant deltas → `tool_use` / `tool_result` → the final turn in two delta chunks → `result` `success`. The final turn quotes quota and login text; it is still a success.                |
| `gemini-0.68.0-quota-reset.jsonl`    | 173  | A `warning` `error` event (HTTP 429, retried) then a `result` `error` of class `TerminalQuotaError`: "exhausted your capacity", reset after `2h30m15s`. 173 is a 429 on Linux. The retry warning must not make it a rate limit. |
| `gemini-0.68.0-quota-no-reset.jsonl` | 173  | A `result` `error` of class `TerminalQuotaError` for an exhausted daily quota, with no reset stated. The reset is never invented.                                                                                               |
| `gemini-0.68.0-auth-rejected.jsonl`  | 1    | A `result` `error` of class `UnauthorizedError`, the CLI's class for Google's 401; the message carries no numeric status. Google's "invalid authentication credentials" text makes it authentication, not an unavailable model. |

When a Gemini CLI becomes runnable here, replace the derived files with
recordings and move their rows into a "Recorded" section — the tests read the
files, so nothing else changes.
