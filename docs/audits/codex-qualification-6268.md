# Codex 0.180.0 qualification — 29 December 2026

## Decision

Raise Codex and its matching code-mode host from 0.179.0 to **0.180.0** in
`container/tools.json`, with two worker changes the qualification showed were
needed. The first increment for this issue (#6324) held 0.179.0 because no
native image could be built on the worker host. That build runs in CI: the
Container Build workflow installs the pinned archives on native AMD64 and ARM64
runners, and it is behind the one required check. On the head revision of the
pull request that raised the pin (#6335), both architectures built the image,
passed the archive checks and passed the probe below; see
[the native CI results](#native-ci-results).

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
  archive against its pin before extraction. In the native CI builds of #6335
  that check passed for the CLI and the code-mode host on AMD64 and ARM64
  before either was installed.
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
| Archive check, image build and probe in the image | passed in CI, `provider-variants (arm64)` | passed in CI, `provider-variants (amd64)` | none |
| Installer success and failure cases | synthetic archives | synthetic archives, simulated selection | none |

The installer cases are in
`worker/deno/tests/container_provider_codex_6268_test.ts`.

## Native CI results

Read from the job logs of the `Quality` workflow's `pull_request` run
[52610589752](https://github.com/stSoftwareAU/VibeCoder/actions/runs/52610589752)
for #6335, at that pull request's head revision
`a73cd5780cc9398beb768369ebb19c558ce5e7bd`. Both jobs concluded `success`.

| Result | Linux AMD64 | Linux ARM64 |
| --- | --- | --- |
| Job | `container-build / provider-variants (amd64)`, 162799668357 | `container-build / provider-variants (arm64)`, 162799668345 |
| Runner image | `ubuntu-26.04` | `ubuntu-24.04-arm` |
| Archive selected | `x86_64-unknown-linux-musl` | `aarch64-unknown-linux-musl` |
| CLI archive checksum, before extraction | `codex.tar.gz: OK` | `codex.tar.gz: OK` |
| Code-mode host checksum, before extraction | `codex-code-mode-host.tar.gz: OK` | `codex-code-mode-host.tar.gz: OK` |
| Installed version line | `[codex] Installed codex-cli 0.180.0` | `[codex] Installed codex-cli 0.180.0` |
| Code-mode host installed | `/usr/local/bin/codex-code-mode-host` | `/usr/local/bin/codex-code-mode-host` |
| Probe's closing line | `codex provider: run, resume, reviewer, MCP, cancel, quota and failures verified` | `codex provider: run, resume, reviewer, MCP, cancel, quota and failures verified` |

This evidence is the pull request's head revision, not the merge commit. The
push runs on the merge commit `ca013238fe131acd4e1b575b8819608d35d603dd` on
`main` ran CodeQL analysis and the release tag only; no image build of the merge
commit was observed.

## Not covered

Live accounts, real models, service-tier entitlement, the code-mode host's own
gRPC protocol beyond `--help`, image publication and fleet rollout. A quota read
with a signed-in account was not run. No production credential or configuration
changed.
