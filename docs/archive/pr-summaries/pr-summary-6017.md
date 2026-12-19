# PR Summary — Issue #6017: PowerShell CI/container parity

## Summary

Three jobs in `.github/workflows/validate-scripts.yml` ran PowerShell suites on
the runner's preinstalled pwsh, while the container pins pwsh 7.6.11:

- the required `validate (tests N/4)` shards, which run the `run.ps1` launcher
  suites kept in the gate (`IN_GATE_SCRIPT_SUITES`);
- the required `validate (container)` / `validate (no-runtime)` legs of
  `run-mode`, whose `test:run-mode` task includes those `run.ps1` suites;
- the `integration-tests` job, which runs the `setup.ps1` suites.

All three jobs now install the container's pinned PowerShell through
`container/toolchains/pwsh.sh`, which reads the version and sha256 from
`container/tools.json`. Each then checks that `pwsh --version` on `PATH` matches
the manifest.

- The `validate` job's presence-only check is removed. It checked the runner's
  pwsh, and nothing in that job runs pwsh.
- The parity drift test now fails when either job's install is missing,
  conditional, loosened, out of order or reads another manifest. It also fails
  when a pwsh job is not on an Ubuntu runner, or when any other job calls pwsh,
  the shard script or `deno task test:integration`.

This builds on #6030, which already merged the refresh of nine components, the
Action catalogue reconciliation and the first drift test. Most of the issue's
component table, the image build and the digests are still outstanding.

Part of #6017.

## Spec

### Intent and Rationale

- The issue says: "make the Linux runner use the same version for comparable
  tests … Do not depend silently on preinstalled runner tools". The `run.ps1`
  launcher suites run in the `validate (tests N/4)` shards (shard plan from
  `test_shard_files.ts`) and in `run-mode`, and the `setup.ps1` suites run in
  `integration-tests`. All three jobs now get the same pwsh as the container.
- The job reuses the container's install script rather than restating the
  version in YAML. The issue asks to "use the manifest and shared installer
  fragments wherever possible", and `aws-emulator.yml` already installs the AWS
  CLI and Emulator this way.

### Essential Design Decisions

- The step removes the runner's `/opt/microsoft/powershell/7` before installing,
  so the tarball never lands on top of a different release. This follows the
  `aws-emulator.yml` AWS CLI step.
  - What is lost is the runner's own PowerShell on an ephemeral GitHub-hosted
    VM, so it is safe to lose.
  - The install script recreates the same path, so the runner's `/usr/bin/pwsh`
    symlink and the new `/usr/local/bin/pwsh` both resolve to the pinned
    release.
- `integration-tests` keeps its existing `continue-on-error: true` (PR #1170:
  not a required check). A pwsh mismatch there turns that job red but does not
  block a merge. In the `validate (tests N/4)` shards, which are required
  checks, a failed install or a version mismatch blocks the merge.
- No workflow in this repository runs on a Windows or macOS runner. Every job
  uses `ubuntu-latest`, except `container-build.yml`'s arm64 leg on
  `ubuntu-24.04-arm`, which runs no pwsh. `container/toolchains/pwsh.sh`
  installs only the Linux tarball, so the drift test requires each pwsh job to
  name an `ubuntu-*` runner. A Windows, macOS or matrix-expression runner is a
  finding.

### Undiscoverable Facts

- Intent revalidation record: "Intent revalidation: review — reviewed
  main@0d09659f607e — since 2026-12-18T21:43:53Z (issue opened) — 2 overlapping,
  0 cited by an owner, 1 delivered by this issue — INCOMPLETE".
  - Classification: **partially superseded**. #6027 and #6029 (#6016) own the
    Node 24.24.0 pin, which this PR leaves alone. #6030 delivered the first part
    of this issue.
  - The paths the record marks NOT checked (`Cargo.lock`, `cargo-audit.yml`,
    `cargo-upgrade.yml`, `semgrep.yml`, `security-tree-sweep.yml`) are untouched
    here.
- From this sandbox, Docker Hub, ghcr.io, the AWS download hosts,
  storage.googleapis.com, deb.debian.org and nodejs.org refused connections
  (`curl` exit 000). GitHub, npm, PyPI and static.rust-lang.org answered.
- The standard `spec-reviewer` and `standards-reviewer` agents failed with HTTP
  429 ("You've reached your Fable limit"). The same briefs ran as
  general-purpose reviewers on Opus.

## Evidence

Backend/CI change, so no UI evidence applies.

```mermaid
flowchart LR
    M[container/tools.json<br/>pwsh 7.6.11 + sha256] --> F[container/toolchains/pwsh.sh]
    F --> C[Container image build]
    F --> S["validate-scripts.yml<br/>tests shards (required)"]
    F --> I["validate-scripts.yml<br/>integration-tests job"]
    S --> V{"pwsh --version ==<br/>manifest version?"}
    I --> V
    V -- yes --> T["deno-test-shard.sh /<br/>deno task test:integration"]
    V -- no --> X[step fails loud]
```

### CI/worker parity (head of this PR)

| Tool or action    | Container / catalogue | CI                                                                                                                        | Drift guarded by                                                                                      |
| ----------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| pwsh              | 7.6.11                | `tests`, `run-mode` and `integration-tests` install 7.6.11 through the same fragment and sha256; `pwsh --version` checked | `worker/deno/tests/ci_container_parity_6017_test.ts` (this PR)                                        |
| shellcheck        | 0.11.0                | `validate-scripts.yml` 0.11.0, same amd64 sha256                                                                          | `worker/deno/tests/workflow_definitions_test.ts` (existing)                                           |
| actionlint        | 1.7.12                | `validate-scripts.yml` 1.7.12, same amd64 sha256                                                                          | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| markdownlint-cli2 | 0.24.2                | `markdown-lint.yml` `@0.24.2`                                                                                             | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| gitleaks          | 8.30.1                | `gitleaks.yml` 8.30.1, same sha256                                                                                        | `worker/deno/tests/container_manifest_test.ts` (existing)                                             |
| semgrep           | 1.182.1 wheel         | image tag 1.182.1 (different artefact, same version)                                                                      | `worker/deno/tests/container_manifest_test.ts`, `worker/deno/tests/pinned_actions_test.ts` (existing) |
| shared Actions    | `PINNED_ACTIONS`      | every workflow under `.github/workflows/`                                                                                 | `worker/deno/tests/ci_container_parity_6017_test.ts` (#6030)                                          |
| npm               | 12.2.3                | npm bundled with setup-node                                                                                               | Not compared: the issue says the bundled npm "need not match"                                         |
| cspell            | 10.7.0                | no workflow runs cspell                                                                                                   | Nothing to compare                                                                                    |
| Rust/clippy       | 1.99.1                | `container-build.yml` runs clippy inside the built image; `cargo-audit.yml`/`cargo-upgrade.yml` use floating `stable`     | Not compared: deliberate difference, not closed                                                       |

Component versions are the same as at #6030. The before/after audit for those
components is in that PR's summary, in the history of
`docs/archive/pr-summaries/pr-summary-6017.md`. This PR changes no version or
checksum.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Provide complete before/after audit of every manifest component,
  optional provider, base image, OS package and extra versioned ARG — evidence:
  `docs/archive/pr-summaries/pr-summary-6017.md` (#6030's audit table, in this
  file's history) — reviewer: missing — reason: the reviewer saw only this diff.
  #6030's table covers every manifest entry, but publication data for the image
  digests, the sudo package and AWS Emulator is still unknown, because their
  hosts refuse connections from this sandbox.
- **partial** — Update manifest invariants, every version fixture and associated
  dependency pin, exercise regression tests including real parser/protocol/tool
  smoke cases. Verify no stale tool/binary survives cached build layers. —
  evidence: `container/tools.json`, `container/toolchains/pwsh.sh` — reviewer:
  partial — reason: several components still need their upgrades: Codex,
  Claude/DeepSeek, Gemini, Playwright, cargo-deny, graft, Rust, Semgrep, Floci,
  AWS CLI/Emulator, the Ruby base and sudo. The provider parser smoke checks and
  the cached-layer check are also not done.
- **missing** — Fresh container build and version/integrity smoke tests on both
  architectures with all supported provider variants — reviewer: missing —
  reason: external: this host has no podman or docker, and the base-image
  registries refuse connections. The `container-build.yml` CI job on this PR's
  head builds the image.
- **missing** — Report PRs, image digests and actual built tool versions. Do not
  claim upgrade deployed before release/rollout is verified. — reviewer: missing
  — reason: no image was built here, so there are no digests or built versions.
  Nothing here claims a deployment.
- **partial** — a real drift test fails when any shared CI/container version or
  same-artifact checksum disagrees (or a shared Action SHA in local workflows
  differs from the catalogue fallback), and passes with correct pins — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live integration-tests installs the container's pinned pwsh (Issue #6017)`
  — reviewer: partial — reason: pwsh, actionlint, markdownlint-cli2 and the
  Actions are now guarded, and existing tests guard shellcheck, gitleaks and
  semgrep. Rust/clippy parity is still not compared.
- **partial** — Provide a CI/worker parity table with verified versions, checks
  and deliberate differences. — evidence: the CI/worker parity table above —
  reviewer: missing — reason: the reviewer judged the diff without this summary.
  The table now records pwsh as matched, but the floating `stable` Rust in
  `cargo-audit.yml` and `cargo-upgrade.yml` is recorded, not closed.
- **partial** — PowerShell currently checks only presence/version output of the
  runner-provided binary, whereas container pins 7.6.8: make the Linux runner
  use the same version for comparable tests, and explicitly handle/test
  supported OS-specific runners. Do not depend silently on preinstalled runner
  tools. — evidence: `.github/workflows/validate-scripts.yml` (Install the
  pinned PowerShell step in `tests`, `run-mode` and `integration-tests`),
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live integration-tests and tests shards install the container's pinned pwsh (Issue #6017)`,
  `ci parity - a pwsh job on a Windows or macOS runner is a runner-OS finding (Issue #6017)`
  — reviewer: partial — reason: the reviewer's gap was that no test checked the
  pwsh jobs' runner OS. The `runs-on` check now closes it, and the standards
  reviewer's `run-mode` gap is fixed too. Both fixes came after that review, and
  no reviewer has re-checked this entry yet.
- **unrequested** — a hostile 50,000-character whitespace line in the pwsh drift
  fixtures — reviewer: unrequested — reason: the coding standards require one
  hostile case per regex that runs on repository text, and the drift test adds
  such regexes.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text (fail closed): the `run-mode` job
  runs `test:run-mode`, which includes `run_ps1_launcher_test.ts`, on the
  runner's pwsh, and `pwshInstallDrift` did not cover it — evidence:
  `.github/workflows/validate-scripts.yml` (`run-mode` job),
  `worker/deno/tests/ci_container_parity_6017_test.ts` (`PWSH_JOBS`) — reason:
  fixed in this diff. The job installs the pinned pwsh, and the drift test
  requires it (red with the step removed).
- **violation** — Comments match the code: the `tests` comment said
  `deno-test-shard.sh` fails loud without pwsh — evidence:
  `.github/workflows/validate-scripts.yml` (`tests` job) — reason: fixed in this
  diff. It now names `pwsh_suites_in_the_gate_test.ts`.
- **violation** — A code change owes a docs change: the `integration-tests`
  comment and this summary said only `integration-tests` provisions pwsh —
  evidence: `.github/workflows/validate-scripts.yml` (`integration-tests`
  comment), this file — reason: fixed in this diff.
- **violation** — DRY: the same install step is written out in three jobs —
  evidence: `.github/workflows/validate-scripts.yml` (`tests`, `run-mode`,
  `integration-tests`) — reason: not fixed. The drift test checks that each copy
  installs from the manifest, unconditionally, before its suites, but not that
  the `rm` line or the version check match. A shared script or composite action
  is still to be done.

- **violation** — Writing a gate over text: `pwshInstallDrift` passed an install
  step that was guarded by `if:`, loosened with `|| true`, or only quoted in
  `echo` — evidence: `worker/deno/tests/ci_container_parity_6017_test.ts:276` —
  reason: fixed in this diff. Only an exact, unconditional install line counts
  now, and each evasion has its own test.
- **violation** — A Code Change Owes a Docs Change: `docs/CONTAINER.md` still
  said validate-scripts.yml "fails loud without PowerShell" — evidence:
  `docs/CONTAINER.md:182` — reason: fixed in this diff. The sentence now
  describes the pinned install.
- **clean** — Areas the reviewer checked and found compliant:
  - Review-enforced rules: no dummy or "how" tests, and the new test goes red
    without its change.
  - Unread input never passes silently.
  - Regexes are bounded against ReDoS.
  - Steps fail loud (`set -euo pipefail`, `jq -e`, exact version compare).
  - The download is pinned by checksum, and no secrets or credentials are added.
  - KISS/DRY: the shared fragment is reused.
  - Australian English throughout.
  - The `aws-emulator.yml` precedent the step cites exists.

## Test Plan

- `worker/deno/tests/ci_container_parity_6017_test.ts` (edited) adds the pwsh
  rule and 21 tests, 41 tests in the file. They cover:
  - a well-formed fixture, and the live workflow with a positive control;
  - a presence check without the install;
  - an install after the integration run, a commented-out install, and an
    install reading another manifest;
  - an install only in another job, a missing workflow or job, and an install
    guarded by `if:`;
  - an install loosened with `continue-on-error:` or `|| true`, or present only
    inside `echo`;
  - a `validate` job running `pwsh --version`, plus a `pwsh.sh` look-alike that
    must not fire;
  - a hostile 50,000-character line;
  - a `tests` shard job without the install, with the install after the shard
    run, or with the install guarded by `if:`;
  - the shard script run from a job that has no install;
  - a pwsh job on `windows-latest`, `macos-14` or a matrix expression, and one
    on `ubuntu-24.04-arm` that must not fire.

  No existing test in the file changed its expectations; only its `@std/assert`
  import was extended.
- Red/green: with `.github/workflows/validate-scripts.yml` restored to
  `origin/main`, the live pwsh test failed. With it restored to `312ed266`,
  where only `integration-tests` installed pwsh,
  `ci parity - live integration-tests and tests shards install the container's pinned pwsh (Issue #6017)`
  also failed (38 passed, 1 failed). It passes at the head (41 passed).
- At the head (`deno test -A`, stdin from `/dev/null`), 278 tests passed, 0
  failed, across:
  - `container_manifest_test.ts`
  - `pr_check_contexts_test.ts`
  - `test_shard_plan_test.ts`
  - `workflow_definitions_test.ts`
  - `pwsh_suites_in_the_gate_test.ts`
  - `issue_3333_validate_scripts_pr_only_test.ts`
  - `run_mode_ci_coverage_test.ts`
  - `pr_summary_ci_workflow_3768_test.ts`
- Run on the head (`deno test -A`, stdin from `/dev/null`): the parity test and
  five related tests passed, 246 tests in all, 0 failed:
  - `worker/deno/tests/pr_summary_ci_workflow_3768_test.ts`
  - `worker/deno/tests/issue_3333_validate_scripts_pr_only_test.ts`
  - `worker/deno/tests/run_mode_ci_coverage_test.ts`
  - `worker/deno/tests/container_image_hash_test.ts`
  - `worker/deno/tests/container_manifest_test.ts`
- `actionlint .github/workflows/validate-scripts.yml` exited 0. markdownlint
  reported 0 issues on `docs/CONTAINER.md`.
- The CI install step itself was not run here, because this host has no GitHub
  runner. The `tests` and `integration-tests` jobs on this PR's head are its
  first execution.
- `./quality.sh < /dev/null` on head `bf28dbcc` reported "Result: PASSED (with
  skipped checks)", with every stage passing except two that were skipped:
  config integration (no `.config.json` on this host) and checkov (not
  installed). The first attempt hit the 900-second cap I set while the uncached
  Deno suite was running, so I re-ran it with a 2,400-second cap.
