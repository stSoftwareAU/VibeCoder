# Codex candidate qualification — 29 December 2026

## Decision

Retain Codex **0.179.0** and its matching code-mode host in
`container/tools.json`. Candidate **0.180.0** passed the limited ARM64
invocation checks below, but required native image qualification could not run.
This is a qualification record, not an upgrade or a compatibility certification.

## Release selection and integrity

The official GitHub `releases/latest` API selected `rust-v0.180.0`, published
2026-12-23T01:47:07Z, with `draft=false` and `prerelease=false`. The first
twelve releases in the release-list API were 0.181.0 alphas, excluded from
selection. The candidate clears the normal 24-hour floor in `SECURITY.md`; no
advisory exemption was used. The repository's published security-advisory API
returned GHSA-w5fx-fh39-j5rw, fixed in 0.39.0, rather than a candidate-specific
advisory. This is a repository advisory check, not a complete upstream
dependency audit. The npm candidate metadata had no `deprecated` field. GitHub
releases expose no registry-style yank flag; release presence is not proof
against compromise.

[Official release](https://github.com/openai/codex/releases/tag/rust-v0.180.0)
and [asset receipt](codex-qualification-6268.json) record the eight
authoritative CLI/companion SHA-256 hashes for Linux musl and macOS, AMD64 and
ARM64. These are metadata hashes, not claims that the GitHub archives were
downloaded or checked.

- Direct Linux ARM64 CLI archive download:
  `curl: (22) The requested URL
  returned error: 403`.
- GitHub asset API with `Accept: application/octet-stream`: redirected asset
  fetch returned `Forbidden`. No archive was extracted from either attempt.
- Alternative official npm `@openai/codex@0.180.0-linux-arm64` archive:
  165824016 bytes; SHA-512 matched registry `dist.integrity` **before**
  extraction. Its receipt is recorded separately. This is not verification of
  the GitHub archive hashes, nor an installer or image build.

## Native execution versus fixtures

Native execution here was **Linux ARM64 only**, using the integrity-verified npm
payload in a scratch directory. `codex --version` returned `codex-cli 0.180.0`;
`codex-code-mode-host --help`, `codex exec --help` and
`codex exec resume --help` exited zero. Standalone companion gRPC was not
tested.

A temporary loopback Responses server and synthetic key exercised the real CLI
through `resolveAgentProvider("codex").buildInvocation`, with private HOME and
CODEX_HOME, a cleared child environment and a scratch working directory. No
repository command or model-selected tool was executed. The server supplied an
assistant message, not a real model response. The worker's reviewer role uses
`exec`, not the upstream standalone `codex review` command.

The observed results are listed below. The explicit model and reasoning effort
were checked on the outgoing HTTP request. A missing `service_tier` is recorded
as absent, not as a verified service tier. The existing adapter provides no
service-tier selection in `buildCodexArgs`.
`--dangerously-bypass-approvals-and-sandbox` and the role's
`approval_policy="never"` remain in worker-built argv; this text-only exchange
does not prove approval enforcement or reviewer containment. The CLI accepts
`-c model_reasoning_effort="high"` but warns that it is deprecated in favour of
`--effort`. No demonstrated compatibility defect requires changing that argument
while the production pin stays at 0.179.0.

| Invocation                | Exit | Terminal result                     | Wire model / effort      | Service tier |
| ------------------------- | ---- | ----------------------------------- | ------------------------ | ------------ |
| Fresh executor            | 0    | `turn.completed`, `fixture success` | `fixture-model` / `high` | absent       |
| Resume captured thread ID | 0    | `turn.completed`, `fixture success` | `fixture-model` / `high` | absent       |
| Fresh reviewer role       | 0    | `turn.completed`, `fixture success` | `fixture-model` / `high` | absent       |

## Required qualification still unavailable

No `docker`, `podman` or Apple `container` executable is on PATH here. The host
is `Linux aarch64`; native AMD64 execution is unavailable. Native macOS
execution was not attempted. The existing
`.github/workflows/container-build.yml` contains native AMD64/ARM64
default-image jobs and an all-provider matrix with Codex, fresh
`--pull --no-cache` builds, provider version assertions and a companion help
probe. None ran for this candidate revision during this run. Previous refresh
builds do not qualify 0.180.0.

Recheck on an environment with native builders and accessible release archives:
verify the recorded hashes before extraction, then run the existing Container
Build workflow on a candidate-pin revision and retain its per-architecture image
IDs and provider-version reports. A documentation-only revision still holds
0.179.0 and does not qualify the candidate even if its CI is green.

The production `container/providers/codex.sh` ran against a temporary synthetic
0.180.0 manifest with stubbed download and architecture selection and real jq,
SHA-256 and tar. Bad checksum exited 1 before extraction; a valid checksum on an
archive lacking the CLI exited 1 with
`Archive does not contain
codex-aarch64-unknown-linux-musl`; a null checksum pin
exited 1 before download or extraction. These checks never reached installation.
They are simulated installer evidence, not verification of the candidate
archives or companion installation. The retry added a reproducible deterministic
suite, `worker/deno/tests/container_provider_codex_6268_test.ts`, registered in
the existing integration manifest. It runs a scratch copy of the production
fragment whose only edit redirects `/usr/local/bin` to a temporary directory,
and refuses to run the copy if any other `/usr/local` path remains. It uses
synthetic 0.180.0 shell binaries and archives, a download stub and simulated
architecture selection. Real jq, SHA-256, tar and install execute. Both AMD64
and ARM64 selections passed success (CLI version and executable companion), CLI
download failure, companion download failure, missing companion member, CLI
checksum mismatch and CLI version mismatch: one test, twelve steps, zero
ignored.

Command from `worker/deno`:
`deno task test tests/container_provider_codex_6268_test.ts < /dev/null`. These
are synthetic installer outcomes on one ARM64 host, not execution of AMD64
binaries or installation of official candidate archives. An earlier form of the
suite isolated the install directory with a user/mount namespace, which the
GitHub runner refuses: CI ignored all twelve steps while reporting the test as
passed. The suite now needs no privilege or namespace; it is ignored, by name,
only on a non-Linux host. It adds no new blanket gate.

MCP task progress versus stalls, cancellation/recovery and failure
classification have existing deterministic coverage, but no real 0.180.0 MCP
task exchange was performed. Live accounts, service-tier entitlements,
post-release publication and fleet rollout remain separate, unverified evidence.
No production credentials or configuration changed.
