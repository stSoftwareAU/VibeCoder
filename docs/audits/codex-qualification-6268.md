# Codex 0.180.0 qualification — 29 December 2026

## Decision

Raise Codex and its matching code-mode host from 0.179.0 to **0.180.0** in
`container/tools.json`, with two worker changes the qualification showed were
needed. The first increment for this issue (#6324) held 0.179.0 because no
native image could be built on the worker host. That build runs in CI: the
Container Build workflow installs the pinned archives on native AMD64 and ARM64
runners, and it is behind the one required check. The pin therefore cannot merge
unless both architectures build and pass the probe below.

## Release selection and integrity

Rechecked on 29 December 2026. `releases/latest` is `rust-v0.180.0`, published
2026-12-23T01:47:07Z, `draft=false`, `prerelease=false`; it is the only stable
release among the newest 40. It clears the normal 24-hour floor in `SECURITY.md`
and uses no advisory exemption. The two GitHub advisories for `@openai/codex`
end at 0.38.0 (GHSA-w5fx-fh39-j5rw) and 0.23.0 (GHSA-xrxf-jgv3-qmrm), OSV lists
none for 0.180.0, and npm does not mark it deprecated. GitHub releases have no
yank flag.

[The JSON record](codex-qualification-6268.json) holds the eight SHA-256 values
from the [official release](https://github.com/openai/codex/releases/tag/rust-v0.180.0):
CLI and code-mode host, Linux musl and macOS, AMD64 and ARM64.

- GitHub archive downloads return HTTP 403 from the worker host, so their bytes
  were not checked here. `container/providers/codex.sh` checks each Linux
  archive against its pin before extraction, in CI and in every image build.
- The npm package `@openai/codex@0.180.0-linux-arm64` matched the registry's
  SHA-512 before extraction and supplied the CLI used below. For 0.179.0 the npm
  CLI and code-mode host are byte-identical to the ones the image installed from
  the GitHub archives. The same is expected of 0.180.0, not proved.
- Nothing installs the macOS pins, and no macOS binary was run.

## What changed between the two versions

Both real ARM64 CLIs ran the same loopback scenarios through the worker's own
argument builder, child environment, decoder and classifier.

| Behaviour | 0.179.0 | 0.180.0 | Worker response |
| --- | --- | --- | --- |
| `statsig_gates` (remote feature gates) | off | **on by default** | `-c features.statsig_gates=false` on `codex exec` and the App Server quota call |
| `-c model_reasoning_effort` | accepted | accepted, deprecation warning on stderr | kept: 0.179.0 has no `--effort`, and hosts update their image separately |
| MCP call that returns a task | not followed | polled to its result, progress as `item.updated` | none needed: the tracker keeps the call in flight |
| Resume of a thread that is gone | `no rollout found for thread id` | same | now recognised, so the run retries once without the session |
| `exec resume --worktree` | accepted | removed | none needed: the worker never passes it |

With remote gates on, three runs behind a refusing proxy made 30 connection
attempts to `ab.chatgpt.com`; with them off they made 6, as 0.179.0 does. That
host was already on the egress allow-list, so no access was widened.

The lost-thread refusal was missed on both versions: the run failed instead of
starting a fresh session.

## The probe

`.github/scripts/codex-provider-smoke.ts` drives the installed CLI against a
Responses API and a stdio MCP server, both on the loopback, with a synthetic key.
It checks:

- fresh, resumed and reviewer runs: exit 0 and the decoded answer; token usage
  and the session id from the fresh run;
- the explicit model and effort, and no `service_tier`, on every request of a
  run that completes;
- remote feature gates and, for an orchestrated role, multi-agent delegation
  off, read back from the CLI;
- the App Server quota call running with gates off, and its unauthenticated
  rate-limit read refused;
- another vendor's key withheld from the CLI's shell;
- the review round's guard refusing a command that is not on its list, and the
  CLI itself refusing an escalation, with no extra model request that would show
  an automatic approval reviewer;
- a task-returning MCP call reporting progress and finishing;
- a stalled MCP call staying in flight, the CLI and MCP server both ending on
  cancellation, and the same session resuming afterwards;
- an MCP server that cannot start leaving the run usable;
- authentication, quota, rate-limit, model, network and lost-session failures
  each reaching their own category.

A stalled MCP call was still open after 200 seconds on both versions. The CLI
does not end it, so the worker's own time limit does.

## What ran where

| Evidence | Linux ARM64 | Linux AMD64 | macOS |
| --- | --- | --- | --- |
| Release metadata hashes | checked | checked | checked |
| Real CLI, probe above | passed on the worker host (npm build) | not run on the worker host | not run |
| Archive check, image build and probe in the image | CI, `provider-variants (arm64)` | CI, `provider-variants (amd64)` | none |
| Installer success and failure cases | synthetic archives | synthetic archives, simulated selection | none |

The CI results belong to the pull request that raises the pin; they had not run
when this record was written. The installer cases are in
`worker/deno/tests/container_provider_codex_6268_test.ts`.

## Not covered

Live accounts, real models, service-tier entitlement, the code-mode host's own
gRPC protocol beyond `--help`, image publication and fleet rollout. A quota read
with a signed-in account was not run. No production credential or configuration
changed.
