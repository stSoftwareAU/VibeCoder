# PR Summary — Issue #6017

## Summary

This PR refreshes part of the VibeCoder container and its CI pins:

- `gh` moves to 2.108.0, a security fix.
- Five more tools move to their newest eligible patch or minor release.
- The fallback action catalogue now uses the same SHAs as this repository's
  workflows.
- A new drift test fails when a shared Action SHA or a shared CI/container tool
  pin disagrees.

Most of the issue's component table is still outstanding. Neither container
architecture was built here. Part of #6017.

## Spec

### Intent and Rationale

- `gh` 2.103.2 is named in nine `cli/cli` advisories. 2.108.0 fixes all of them
  and was published 2026-12-16T21:45Z, so the security exception was not needed
  for the age window. It goes first, as the issue asks: "do not delay patched
  vulnerable versions".
- Every checksum was taken from a source where the method first reproduced
  the **current** pin exactly:
  - the GitHub release API asset `digest` for gh, pwsh and codegraph;
  - the npm tarball sha256, plus `dist.integrity`, for npm, cspell and
    markdownlint-cli2;
  - the PyPI wheel digest for pip.

  Release-asset downloads return 403 from this sandbox.
- The drift test reuses `collectActionPins` from
  `worker/deno/lib/workflow_hygiene_check.ts`, the reader the hygiene gate
  uses. It does not re-check pins an existing test already owns (see the
  parity table).

### Essential Design Decisions

- ShellCheck stays at 0.11.0. 0.12.0 adds the default check SC2337 (`grep -q`
  in a pipeline under pipefail). Ten such sites exist in
  `.github/scripts/check-empty-array-expansions.sh`, `setup.sh`, `loop.sh` and
  `infra/verify/first-run.sh`. The 0.12.0 binary could not be run here (the
  only reachable build, the PyPI `shellcheck-py` wheel, is x86_64 and this host
  is aarch64). Bumping it blind risked a red `validate-scripts` job.
- PowerShell moves along the 7.6 line to 7.6.11, not to 7.7.1. The image pins
  the 7.6 series, and the issue says to "respect existing explicit supported
  channels". Moving to 7.7 is a channel decision, not a patch refresh.
- Node is not touched: "#6016 owns immediate Node pin". The npm pin moves to
  12.2.3, whose engines range (`^24.15.0`) still covers the pinned Node
  24.22.1.
- `taiki-e/install-action` takes v2.91.3, because v2.91.4 was under 24 hours
  old. The action catalogue (`PINNED_ACTIONS`) keeps `dtolnay/rust-toolchain`
  on `resolution: "catalogue"` at the current `v1` tag head.

### Undiscoverable Facts

- `Intent revalidation: unverified — reviewed main@07adc3cef587 — since 2026-12-18T21:43:53Z (issue opened)`.
  The worker's check was unverified. I listed the commits since then on `main`
  with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:43:53Z&path=<file>"`
  for each file:
  - `container/tools.json` and `container/Containerfile`;
  - `worker/deno/lib/pinned_actions.ts`;
  - `.github/workflows/` `validate-scripts.yml`, `markdown-lint.yml`,
    `gitleaks.yml`, `semgrep.yml`, `security-tree-sweep.yml`,
    `cargo-audit.yml`, `cargo-upgrade.yml` and `aws-emulator.yml`;
  - `INTENT.md`.

  Every file returned 0 commits. Classification: **actionable**. #6016 and
  #6015 are still open.
- These hosts refused the connection here: GitHub release-asset downloads,
  nodejs.org, hub.docker.com, the Claude storage bucket and downloads.aws.com.
  So these could not be refreshed here, because each needs one of those hosts:
  - OCI digests: Floci, Deno, Ruby and the Semgrep image;
  - the AWS Emulator version;
  - the native provider manifests.
- There is no podman or docker on this host. No image was built.

## Evidence

Backend, CI and manifest change only, with no UI.

### Before/after audit

Upstream queried on 2026-12-19 (about 00:45Z). "Eligible" means stable and
published at least 24 hours earlier.

| Component | Before | After | Newest eligible upstream (published, UTC) | Checksum provenance / reason unchanged |
| --- | --- | --- | --- | --- |
| gh | 2.103.2 | **2.108.0** | 2.108.0 (2026-12-16T21:45) | GitHub asset digest, amd64 + arm64. Security fix (cli/cli GHSA-jxhj-jfw3-9f2v and GHSA-pm92-hqc9-6v6p, fixed 2.108.0; GHSA-4946-22jg-pg7m, -3j6c-526c-w465, -5v78-vjjq-j2fj, -45h6-2fh4-pr93, -mjfw-qpmw-c8p9, -q2rq-2r2v-2jm5, -mrhx-xw2w-4289, fixed 2.106.0) |
| pip | 26.2.2 | **26.3.1** | 26.3.1 (2026-12-10T06:47) | PyPI wheel sha256 (noarch); `pip --version` run here |
| npm | 12.2.1 | **12.2.3** | 12.2.3 (2026-11-18T00:32) | npm tgz sha256 + sha512 `dist.integrity`; run under Node 24.22.1 |
| markdownlint-cli2 | 0.24.1 | **0.24.2** | 0.24.2 (2026-11-20T07:01); 0.25.0 is under 24 hours old | npm tgz sha256 + integrity; both versions lint the repository's 249 files with 0 issues |
| cspell | 10.4.1 | **10.7.0** | 10.7.0 (2026-12-02T07:49) | npm tgz sha256 + integrity; output identical to 10.4.1 over the tracked tree |
| pwsh | 7.6.8 | **7.6.11** | 7.6.11 on the 7.6 line (2026-12-08T19:28); 7.7.1 on a new channel | GitHub asset digest, x64 + arm64; not run here |
| codegraph | 1.6.2 | **1.6.7** | 1.6.7 (2026-11-30T15:13) | GitHub asset digest, x64 + arm64; not run here |
| shellcheck | 0.11.0 | 0.11.0 | 0.12.0 (2026-12-03T04:47) | Unchanged: SC2337 risk, binary not runnable here (see Spec) |
| actionlint | 1.7.12 | 1.7.12 | 1.7.12 | Current |
| gitleaks | 8.30.1 | 8.30.1 | 8.30.1 | Current |
| jq | 1.8.2 | 1.8.2 | 1.8.2 | Current |
| bats-core | 1.14.0 | 1.14.0 | 1.14.0 | Current |
| codespell | 2.4.3 | 2.4.3 | 2.4.3 | Current |
| tokeneconomizer | 0.1.0 | 0.1.0 | 0.1.0 (only release) | Current at release level |
| Deno image | bin-2.9.9 | bin-2.9.9 | 2.9.9 | Version current; index digest not re-verified (Docker Hub blocked) |
| node | 24.22.1 | 24.22.1 | 24.24.0 | Unchanged here: owned by #6016 |
| playwright-core / MCP | 1.61.0-alpha / 0.0.75 | unchanged | 1.66.1; MCP 0.0.88 needs 1.67 alpha | Not done: browser/FFmpeg pins and MCP pairing need a build |
| cargo-deny | 0.20.2 | unchanged | 0.22.3 (2026-12-03) | Not done: minor jump, `deny.toml` compatibility unverified |
| uv | 0.13.14 | unchanged | 0.14.0 (2026-12-17) | Not done |
| graft | 0.25.0 | unchanged | 0.31.0 (2026-12-17) | Not done |
| rust | 1.99.1 | unchanged | 1.100.1 (2026-11-27) | Not done: fleet clippy gates not re-run |
| semgrep | 1.182.1 | unchanged | 1.190.0 (2026-12-17) | Not done: CI image digest needs Docker Hub |
| pyyaml | 6.0.3 | unchanged | 6.0.5 (2026-12-15) | Not done |
| rtk | 1.0.1 | unchanged | 1.4.0 (2026-12-16) | Not done |
| floci (image + toolchain) | 2.3.0 | unchanged | 2.7.0 (2026-12-15) | Not done: OCI index digest needs Docker Hub |
| aws-cli | 2.40.3 | unchanged | 2.44.3 (tag dated 2026-12-17) | Not done: downloads.aws.com blocked |
| aws-emulator | 1.0.385 | unchanged | unknown | Unknown: its only source is blocked |
| Ruby base image | 3.4-trixie digest | unchanged | `3.4-trixie` now carries Ruby 3.4.13 | Not done: digest needs Docker Hub |
| sudo (Debian package) | 1.9.16p2-3+deb13u5 | unchanged | unknown | Not checked |
| claude / deepseek providers | 2.1.322 | unchanged | 2.1.352 (npm `stable`, 2026-12-17T15:32) | Not done: native manifest bucket blocked |
| codex provider | 0.167.2 | unchanged | 0.179.0 (2026-12-17) | Not done: JSON event-stream and code-mode host checks need the binary |
| gemini provider | 0.68.0 | unchanged | 0.74.1 (2026-12-17) | Not done |

### CI/worker parity

| Tool or action | Container / catalogue | CI | Drift guarded by |
| --- | --- | --- | --- |
| shellcheck | 0.11.0 | `validate-scripts.yml` 0.11.0, same amd64 sha256 | `worker/deno/tests/workflow_definitions_test.ts` ("validate-scripts.yml installs the same pinned shellcheck as container/tools.json") |
| actionlint | 1.7.12 | `validate-scripts.yml` 1.7.12, same amd64 sha256 | `worker/deno/tests/ci_container_parity_6017_test.ts` (new) |
| markdownlint-cli2 | 0.24.2 | `markdown-lint.yml` `@0.24.2`; generated template 0.24.2 | new test (committed workflow); `workflow_template_audit_conformance_test.ts` (template) |
| gitleaks | 8.30.1 | `gitleaks.yml` 8.30.1, same sha256 | `container_manifest_test.ts` (Issue #1596 test) |
| semgrep | 1.182.1 wheel | image tag 1.182.1 (different artefact, same version) | `container_manifest_test.ts` (Issue #650 test), `pinned_actions_test.ts` |
| shared Actions | `PINNED_ACTIONS` | 16 workflows | new test (SHA + version label) |
| pwsh | 7.6.11 | runner-provided; presence check only | Deliberate difference, not closed here |
| npm | 12.2.3 | npm bundled with setup-node | Not compared; the issue says the bundled npm "need not match" |

Action pins (each tag resolved with
`gh api repos/<o>/<r>/commits/<tag> --jq .sha` in this run):

- Catalogue moved to the local SHAs:
  - setup-node v7.2.0
  - upload-artifact v7.0.2
  - setup-deno v2.0.5
  - dependency-review-action v5.0.1
  - rust-toolchain `v1` at `d915a31…`
- create-pull-request moves to v8.1.4 in both the catalogue and
  `cargo-upgrade.yml`.
- codeql-action moves to v4.39.7 in `security-tree-sweep.yml`. That release
  fixes GHSA-r4rr-x8p7-qv2x.
- Catalogue-only pins moved to the newest eligible release:
  - setup-java v6.3.0
  - install-action v2.91.3
  - codecov-action v7.1.1
- Unchanged and still current: checkout v7.0.1, gitleaks-action v3.0.0,
  cache v6.1.0, attest-build-provenance v4.2.2 and trivy-action v0.36.0.

```mermaid
flowchart LR
    M[container/tools.json] -->|actionlint, markdownlint-cli2| T[ci_container_parity_6017_test]
    W[.github/workflows/*.yml] -->|collectActionPins| T
    W --> T
    C[PINNED_ACTIONS] --> T
    T -->|any disagreement| F[named finding, test fails]
```

- Issue numbers this diff adds as provenance:
  - #6017: Refresh every VibeCoder container tool and provider to the current
    eligible upstream release.
  - #1822 is restored in an existing comment.
- Rules checked for overlap: no prompt or `CODING-STANDARDS.md` rule changes.
  The doc sweep for the old versions updated these files:
  - `CONTRIBUTING.md`
  - `docs/CONTAINER.md`
  - `worker/deno/lib/integration_test_manifest.ts`
  - `docs/audits/dependency-inventory.md`, regenerated with
    `supply-chain-gate --write-inventory`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Provide complete before/after audit of every manifest component, optional provider, base image, OS package and extra versioned ARG — evidence: `docs/archive/pr-summaries/pr-summary-6017.md` (Before/after audit table) — reviewer: missing — reason: the reviewer judged the diff before this summary existed. The table covers every manifest entry. Image digests, the sudo package and extra ARGs are recorded as unknown or not checked.
- **partial** — Update manifest invariants, every version fixture and associated dependency pin, exercise regression tests including real parser/protocol/tool smoke cases. Verify no stale tool/binary survives cached build layers. — evidence: `container/tools.json`, `container/Containerfile`, `worker/deno/tests/toolchain_selfcheck_test.ts` — reviewer: partial — reason: seven components moved; the remaining 20-odd, the provider parser smoke checks and the cached-layer check are not done.
- **missing** — Fresh container build and version/integrity smoke tests on both architectures with all supported provider variants — reviewer: missing — reason: this host has no podman or docker and blocks release downloads; the container-build CI job on the PR head is the first build.
- **missing** — Report PRs, image digests and actual built tool versions. Do not claim upgrade deployed before release/rollout is verified. — reviewer: missing — reason: no image was built here, so there are no digests or built versions to report; nothing here claims a deployment.
- **partial** — a real drift test fails when any shared CI/container version or same-artifact checksum disagrees (or a shared Action SHA in local workflows differs from the catalogue fallback), and passes with correct pins — evidence: `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live workflow Action SHAs agree with the PINNED_ACTIONS catalogue (Issue #6017)` — reviewer: partial — reason: Actions, actionlint and markdownlint-cli2 are covered here, and shellcheck, gitleaks and semgrep by existing tests. pwsh, Checkov and npm parity are not.
- **met** — Provide a CI/worker parity table with verified versions, checks and deliberate differences. — evidence: `docs/archive/pr-summaries/pr-summary-6017.md` (CI/worker parity table) — reviewer: missing — reason: the reviewer saw only the diff, before this summary was written.
- **met** — Reconcile these pins to the verified current eligible releases — evidence: `worker/deno/lib/pinned_actions.ts`, `.github/workflows/cargo-upgrade.yml` — reviewer: met
- **unrequested** — catalogue-only bumps of setup-java, install-action and codecov-action — reviewer: unrequested — reason: the issue asks to "check all other action SHAs"; each now matches the newest eligible release.
- **unrequested** — `docs/CONTAINER.md` cspell row corrected from a stale 10.4.0 — reviewer: unrequested — reason: the same row had to move for the cspell bump.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — an in-repo helper re-implemented instead of called: the test had its own `uses:` parser — evidence: `worker/deno/tests/ci_container_parity_6017_test.ts:262` — reason: fixed in this diff (the test now calls `collectActionPins`)
- **violation** — a duplicated rule: shellcheck parity already lives in `workflow_definitions_test.ts` — evidence: `worker/deno/tests/ci_container_parity_6017_test.ts:44` — reason: fixed in this diff (the shellcheck rule was removed and the owning test is named in the file header)
- **clean** — The reviewer found these compliant:
  - SHA pins with matching version comments;
  - docs restating versions;
  - behaviour tests with exact finding text and negative fixtures;
  - fail-closed parsing and positive controls;
  - no wall-clock assertions;
  - nothing test-only in production;
  - Australian English.

  Its optional notes, both fixed: the `REAL_IMAGE_OUTPUT` provenance comment was
  reworded, and the setup-java #1822 note was restored.

## Test Plan

- New `worker/deno/tests/ci_container_parity_6017_test.ts`, 20 tests:
  - fixtures with literal YAML and a literal manifest for altered actionlint
    version and sha256, a second occurrence, altered and re-wrapped
    markdownlint-cli2 installs, a missing pin, a missing file, commented-out
    pins, two hostile 50,000-character inputs, a catalogue SHA mismatch, a
    label mismatch, a missing label, and two SHAs for one action;
  - two live-repository tests with positive controls.
- Red on base pins: with `worker/deno/lib/pinned_actions.ts` restored from
  `origin/main`, the live Action test failed with
  `.github/workflows/markdown-lint.yml:50: actions/setup-node pinned to "8fccf151…" but the catalogue SHA is "82076278…"`.
  It passes at head with 20 passed, 0 failed.
- Edited existing tests:
  - `worker/deno/tests/issue_3642_ci_install_pin_test.ts` expects
    `markdownlint-cli2@0.24.2`, required by the bump.
  - `worker/deno/tests/toolchain_selfcheck_test.ts` version tokens
    (pwsh, npm, markdownlint-cli2, cspell, codegraph) are checked against the
    live manifest, so each still fails if the manifest does not move.
  - No assertion was removed.
- Targeted runs at head:
  - `container_manifest_test.ts`, `toolchain_selfcheck_test.ts`,
    `supply_chain_gate_test.ts`, `workflow_template_audit_conformance_test.ts`
    and `ci_container_parity_6017_test.ts`: 276 passed, 0 failed, before the
    review fix. The parity file alone gives 20 passed after it.
  - `pinned_actions_test.ts` and `toolchain_selfcheck_test.ts`: 32 passed.
  - `semgrep scan --config p/default` on the new test: 0 findings.
  - `actionlint` on the changed workflows: exit 0.
- Real tools run here:
  - markdownlint-cli2 0.24.1 and 0.24.2: 0 issues in 249 files.
  - cspell 10.4.1 and 10.7.0: identical output.
  - npm 12.2.3 and pip 26.3.1: version smoke.
- `./quality.sh`, two runs:
  - On `ae7abd10`, every stage passed except semgrep: one
    `detect-non-literal-regexp` finding in the new test. The deno tests passed
    there (parallel 12m55s, serial 4m18s). The finding was fixed, and the
    rescan found 0 findings.
  - The re-run at the summary commit passed every stage from benchmark audit
    through the release-tag ruleset, semgrep included. The process was then
    killed (exit 144) inside the deno test stage, about 17 minutes in.
  - In both runs, config integration was skipped (no `.config.json` on this
    host), and so was checkov (no binary or image).
  - After the kill, the 10 touched or related test files passed (415 passed,
    0 failed). `deno lint`, `deno check` and `deno fmt --check` were clean.

<!-- vibe-quality-gate-skipped reason="the final full ./quality.sh run was killed in its deno test stage (exit 144) after every earlier stage passed; the touched tests, lint, type check and fmt were re-run and passed; the worker re-runs the gate before the PR" -->
