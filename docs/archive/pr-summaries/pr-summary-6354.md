## Summary

Cargo 1.101 fetches Git dependencies with the installed `git` by default. This
adds a CI check that runs the pinned Cargo 1.99.1 and Cargo 1.101.0 through the
same 13 cases against local Git fixtures, on Linux amd64, Linux arm64 and Apple
Silicon, and writes both results to the job summary. Git handling is compatible
with how the fleet uses Cargo, so no worker or container setting changes.

The Rust pin stays at 1.99.1. Two private repositories pass Clippy on 1.99.1
and fail it on 1.101.0. `docs/CONTAINER.md` records that and the steps to lift
the hold.

Part of #6354

## Spec

### Intent and Rationale

- The change of Git transport affects proxies, certificates and credentials, so
  the check drives the worker's own code (`buildUntrustedCommandEnv`,
  `runRepositoryCommand`, `prepareCargoGitMirrors`, `renderGitShimScript`)
  rather than a copy of its settings.
- The issue says to land coverage and remediation when an incompatibility
  remains, not to upgrade silently. Clippy is that incompatibility.

### Essential Design Decisions

- The fixture host `git.fixture.test` has no DNS name, so only the fixture proxy
  reaches it. Commit ids are fixed, so the expected `Cargo.lock` is a literal.
- The check refuses a Rust pin in `container/tools.json` that
  `cargo-git-compat-toolchains.json` does not record, so a bump cannot skip the
  comparison.
- The comparison runs only when a path its `changes` job lists changes; `gate`
  needs the workflow.
- `.github/gitleaks.toml` allows one exact line: the fixture commit id that an
  earlier pushed commit held in a constant named `SECRET_REV`. The constant is
  renamed, but the range scan still reads that commit.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@73361d5e97ec — since 2026-12-30T19:28:21Z (issue opened) — 8 overlapping, 0 cited by an owner, 0 delivered by this issue. Classification: **actionable**; none of the eight commits touches Cargo's Git handling or the Rust pin.
- The release announcement could not be read (the egress proxy refused
  blog.rust-lang.org). The behaviour recorded here was observed by running
  Cargo 1.101.0.
- On 2 January 2027 Clippy with `-D warnings` was run on 1.101.0 over the
  fleet's 28 other Rust repositories: 26 pass. GRQ-AutoTrader fails on
  `map_unwrap_or`, GRQ-AutoTraderBackTesting on `unnecessary_lazy_evaluations`
  and `items_after_test_module`; both exit 0 on 1.99.1. This repository's
  manifests do not declare them, so their fixes belong in those repositories.
- No open pull request upgrades Rust.

## Evidence

Backend and CI change, so no screenshot. Result of the real run on Linux arm64
with git 2.47.3 (transport, then outcome; every case met its expectation):

| Case | 1.99.1 | 1.101.0 |
| --- | --- | --- |
| clean cache, locked fetch through the proxy | built-in, success | git, success |
| warm cache, locked offline build | no request, success | no request, success |
| changed lock | refused | refused |
| untrusted certificate | refused | refused |
| missing credential | refused, no prompt | refused, no prompt |
| credential helper, `CARGO_NET_GIT_FETCH_WITH_CLI=true` | git, success | git, success |
| credential helper, default settings | built-in, refused (401) | git, success |
| Cargo-only `http.proxy` and `http.cainfo` | built-in, success | refused |
| `CARGO_NET_GIT_FETCH_WITH_CLI=false` | built-in, success | built-in, success |
| no `git` on PATH | built-in, success | built-in, success |
| worker's `git` guard on PATH | built-in, success | git, success |
| worker-held mirrors | success | success |
| fixture credential in any output | absent | absent |

```mermaid
flowchart LR
    T[Pinned toolchains, SHA-256 checked] --> C[Cargo in the worker's environment]
    C -->|HTTPS_PROXY| P[Fixture proxy] --> G[TLS Git server]
    C -->|mirrors| M[Worker-held file mirrors]
    G --> S[Job summary]
    M --> S
```

- #6354: Verify Cargo 1.101 Git dependency compatibility before fleet toolchain upgrade
