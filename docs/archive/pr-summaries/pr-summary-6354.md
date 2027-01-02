## Summary

Cargo 1.101 fetches Git dependencies with the installed `git` by default. This
adds a CI check that runs the pinned Cargo 1.99.1 and Cargo 1.101.0 through the
same 13 cases against local Git fixtures, on Linux amd64, Linux arm64 and Apple
Silicon, and writes both results to the job summary. Git handling is compatible
with how the fleet uses Cargo, so no worker or container setting changes.

The Rust pin stays at 1.99.1. Two private repositories pass Clippy on 1.99.1 and
fail it on 1.101.0. `docs/CONTAINER.md` records that and the steps to lift the
hold.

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

- Intent revalidation: review — reviewed main@73361d5e97ec — since
  2026-12-30T19:28:21Z (issue opened) — 8 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**; none of the eight
  commits touches Cargo's Git handling or the Rust pin.
- The release announcement could not be read (the egress proxy refused
  blog.rust-lang.org). The behaviour recorded here was observed by running Cargo
  1.101.0.
- On 2 January 2027 Clippy with `-D warnings` was run on 1.101.0 over the
  fleet's 28 other Rust repositories: 26 pass. GRQ-AutoTrader fails on
  `map_unwrap_or`, GRQ-AutoTraderBackTesting on `unnecessary_lazy_evaluations`
  and `items_after_test_module`; both exit 0 on 1.99.1. This repository's
  manifests do not declare them, so their fixes belong in those repositories.
- No open pull request upgrades Rust.

## Evidence

Backend and CI change, so no screenshot. Result of the real run on Linux arm64
with git 2.47.3 (transport, then outcome; every case met its expectation):

| Case                                                   | 1.99.1                  | 1.101.0             |
| ------------------------------------------------------ | ----------------------- | ------------------- |
| clean cache, locked fetch through the proxy            | built-in, success       | git, success        |
| warm cache, locked offline build                       | no request, success     | no request, success |
| changed lock                                           | refused                 | refused             |
| untrusted certificate                                  | refused                 | refused             |
| missing credential                                     | refused, no prompt      | refused, no prompt  |
| credential helper, `CARGO_NET_GIT_FETCH_WITH_CLI=true` | git, success            | git, success        |
| credential helper, default settings                    | built-in, refused (401) | git, success        |
| Cargo-only `http.proxy` and `http.cainfo`              | built-in, success       | refused             |
| `CARGO_NET_GIT_FETCH_WITH_CLI=false`                   | built-in, success       | built-in, success   |
| no `git` on PATH                                       | built-in, success       | built-in, success   |
| worker's `git` guard on PATH                           | built-in, success       | git, success        |
| worker-held mirrors                                    | success                 | success             |
| fixture credential in any output                       | absent                  | absent              |

```mermaid
flowchart LR
    T[Pinned toolchains, SHA-256 checked] --> C[Cargo in the worker's environment]
    C -->|HTTPS_PROXY| P[Fixture proxy] --> G[TLS Git server]
    C -->|mirrors| M[Worker-held file mirrors]
    G --> S[Job summary]
    M --> S
```

- #6354: Verify Cargo 1.101 Git dependency compatibility before fleet toolchain
  upgrade

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Automated compatibility tests are repeatable and retain the expected
  locked dependency graph; no credentials are exposed in logs. — evidence:
  `.github/scripts/cargo-git-compat.ts`, run in full six times on Linux arm64
  with the same results, the last on the final code — reviewer: met
- **partial** — Current toolchain and candidate results are recorded by CI, and
  required format/lint/test checks pass. — evidence:
  `.github/workflows/cargo-git-compat.yml`,
  `worker/deno/tests/cargo_git_compat_workflow_6354_test.ts` — reviewer: partial
  — reason: CI not yet verified — remaining: merge-verification-only
- **partial** — Merge the implementation and automated tests; no manual evidence
  request or blanket deployment gate. — evidence:
  `.github/workflows/quality.yml` — reviewer: met — reason: awaiting code review
  — remaining: merge-verification-only
- **unrequested** — a Rust pin that `cargo-git-compat-toolchains.json` does not
  record is refused — reviewer: unrequested — reason: without it a later pin
  could move past the comparison unseen

The Spec reviewer also rated the certificate coverage `partial`: the harness set
CA variables that the worker's allow-list drops. Fixed since: the CA now comes
from `~/.gitconfig` and Cargo's `config.toml`, which the worker leaves in place.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the generated dependency inventory did not list the new
  workflow — evidence: `.github/workflows/cargo-git-compat.yml:42` — reason:
  fixed in this diff
- **violation** — the `compat` job's `if`, `needs` and output wiring was not
  validated — evidence: `.github/workflows/cargo-git-compat.yml:82` — reason:
  fixed in this diff
- **violation** — an assertion that could not fail — evidence:
  `worker/deno/tests/cargo_git_compat_6354_test.ts:57` — reason: fixed in this
  diff
- **clean** — archive digests checked before unpacking, synthetic credential,
  read-only workflow permissions, SHA-pinned actions, no "how" tests, specific
  refusal messages, temporary directories, insertion points, Australian English

## Merge verification

- Pending: the three platform jobs. Linux amd64 and Apple Silicon have not been
  run; only Linux arm64 has.
- Pending: the rest of the required checks and the code review.

## Test Plan

- `worker/deno/tests/cargo_git_compat_6354_test.ts` (new): platform selection,
  toolchain pins against the real files with each refusal, default transport by
  version, and a wrong archive refused before unpacking.
- `worker/deno/tests/cargo_git_compat_workflow_6354_test.ts` (new): the workflow
  and its `gate` wiring, one mutation per listed invariant, and the change
  filter run with `bash` for a match, no match, an unknown commit and a manual
  run.
- No existing test was edited.
- On the final code: those two with `workflow_hardening_test.ts`,
  `pr_check_contexts_test.ts`, `container_manifest_test.ts`,
  `ci_rust_parity_6017_test.ts`, `worker_staged_tree_6017_test.ts` and
  `quality_gate_script_5110_test.ts` under `worker/deno/tests/`: 203 passed, 0
  failed. `deno fmt`, `deno lint`, `deno check`, `actionlint` and the gitleaks
  range scan are clean.
- Every test file under `worker/deno/tests/` that mentions a workflow, a changed
  document or `container/tools.json` was selected: 364 files. The unit runner
  ran 350 and exited 0. Of the 14 integration suites it leaves out, the four
  closest to this change were run separately (70 passed, 0 failed):
  `container_tools_example_docs_test.ts`, `container_tools_install_test.ts`,
  `container_image_change_filter_test.ts` and `install_toolchains_test.ts`.
- The full `./quality.sh` did not finish: it reached a 1,780-second limit in its
  Deno stage. Every stage that reported before that passed, among them workflow
  hygiene, markdownlint, semgrep and gitleaks; checkov and config integration
  were skipped by the script. `deno check`, `deno lint` and `deno fmt --check`
  over the whole worker were then run separately and pass. The Deno tests
  outside the files above were not run to completion.

<!-- vibe-quality-gate-skipped reason="./quality.sh reached a 1780-second limit during its Deno stage; every stage that reported before it passed, and the related tests were run separately" -->
