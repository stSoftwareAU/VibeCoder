# PR Summary — Issue #6017

## Summary

This PR refreshes part of the VibeCoder container and its CI pins:

- `gh` moves to 2.108.0, a security fix.
- Eight more tools move to their newest eligible compatible release: pip, npm,
  markdownlint-cli2, cspell, pwsh (7.6 line), codegraph, PyYAML and rtk.
- The fallback action catalogue now uses the same SHAs as this repository's
  workflows.
- A new drift test fails when a shared Action SHA or a shared CI/container tool
  pin disagrees.

Most of the issue's component table is still outstanding, and neither container
architecture was built here. Part of #6017.

## Spec

### Intent and Rationale

- `gh` 2.103.2 is named in nine `cli/cli` advisories. 2.108.0 fixes all of them
  and was published 2026-12-16T21:45Z, so the security exception was not needed
  for the age window. It goes first, as the issue asks: "do not delay patched
  vulnerable versions".
- Every checksum comes from a source whose method first reproduced the
  **current** pin exactly: the GitHub release API asset `digest` (gh, pwsh,
  codegraph, rtk), the npm tarball sha256 plus `dist.integrity` (npm, cspell,
  markdownlint-cli2), and the PyPI file digest (pip, PyYAML). Release-asset
  downloads return 403 from this sandbox.
- The drift test reuses `collectActionPins` from
  `worker/deno/lib/workflow_hygiene_check.ts`, the reader the hygiene gate uses,
  and does not re-check pins an existing test already owns (see the parity
  table).

### Essential Design Decisions

- ShellCheck stays at 0.11.0: 0.12.0 adds the default check SC2337 (`grep -q` in
  a pipeline under pipefail), which ten existing sites in
  `.github/scripts/check-empty-array-expansions.sh`, `setup.sh`, `loop.sh` and
  `infra/verify/first-run.sh` trip, and the 0.12.0 binary could not be run here
  (the only reachable build is x86_64; this host is aarch64).
- PowerShell moves along the 7.6 line to 7.6.11, not to 7.7.1, because the image
  pins the 7.6 series and the issue says to "respect existing explicit supported
  channels". Moving to 7.7 is a channel decision. uv stays at 0.13.14 because
  its manifest note pins it to the version the GRQ hosts run, and
  stSoftwareAU/GRQ `worker/shared/toolchain_versions.sh` still names uv 0.13.14;
  0.13.17 is the eligible patch once GRQ moves with it.
- Gemini stays at 0.68.0. 0.74.1 runs under the pinned Node 24.22.1 with the
  same `bundle/gemini.js` layout (smoke-run here), but `gemini_auth.ts`,
  `gemini_settings.ts`, `gemini_output_adapter.ts` and `gemini_executor.ts`
  record contracts verified against the 0.68.0 bundle. Each needs re-checking
  against 0.74.1 before the pin moves.
- Node is not touched: "#6016 owns immediate Node pin". npm 12.2.3's engines
  range (`^24.15.0`) still covers Node 24.22.1. rtk 1.4.0 was checked against
  its v1.4.0 source tag (`rtk hook claude`, `summary.total_saved`, `rtk recall`,
  `RTK_SUPPRESS_HOOK_WARNING`, `RTK_TELEMETRY_DISABLED`), not by running the
  binary; the fragment's own `rtk --version` probe checks it at build time.

### Undiscoverable Facts

- `Intent revalidation: unverified — reviewed main@2758a5a100c7 — since 2026-12-18T21:43:53Z (issue opened)`.
  The worker's check was unverified, so I checked by hand. I listed commits on
  `main` since the issue opened with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-18T21:43:53Z&path=<file>"`
  for `container/tools.json`, `container/Containerfile`,
  `worker/deno/lib/pinned_actions.ts`, the eight named workflows and
  `INTENT.md`: none returned a commit. The one newer `main` commit, `2758a5a1`
  (#6025, fleet secret scan), touches none of them. Classification:
  **actionable**. #6016 and #6015 are still open.
- These hosts refused the connection here: GitHub release-asset downloads,
  nodejs.org, Docker Hub, ghcr.io, the Claude storage bucket and the AWS
  download hosts. So OCI digests (Floci, Deno, Ruby, Semgrep image), the AWS CLI
  and Emulator, and the native provider manifests could not be refreshed.
- There is no podman or docker on this host, so no image was built.

## Evidence

Backend, CI and manifest change only, with no UI.

### Before/after audit

Upstream queried on 2026-12-19 (00:45Z, and 01:50Z for PyYAML, uv, rtk and
Gemini). "Eligible" means stable and published at least 24 hours earlier.

| Component                   | Before                | After       | Newest eligible upstream (published, UTC)                                | Checksum provenance / reason unchanged                                                                                                                                                                                                                          |
| --------------------------- | --------------------- | ----------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gh                          | 2.103.2               | **2.108.0** | 2.108.0 (2026-12-16T21:45)                                               | GitHub asset digest, amd64 + arm64. Security fix (cli/cli GHSA-jxhj-jfw3-9f2v and GHSA-pm92-hqc9-6v6p, fixed 2.108.0; GHSA-4946-22jg-pg7m, -3j6c-526c-w465, -5v78-vjjq-j2fj, -45h6-2fh4-pr93, -mjfw-qpmw-c8p9, -q2rq-2r2v-2jm5, -mrhx-xw2w-4289, fixed 2.106.0) |
| pip                         | 26.2.2                | **26.3.1**  | 26.3.1 (2026-12-10T06:47)                                                | PyPI wheel sha256 (noarch); `pip --version` run here                                                                                                                                                                                                            |
| npm                         | 12.2.1                | **12.2.3**  | 12.2.3 (2026-11-18T00:32)                                                | npm tgz sha256 + sha512 `dist.integrity`; run under Node 24.22.1                                                                                                                                                                                                |
| markdownlint-cli2           | 0.24.1                | **0.24.2**  | 0.24.2 (2026-11-20T07:01); 0.25.0 was under 24 hours old                 | npm tgz sha256 + integrity; depends on `markdownlint` 0.42.2 exactly; both versions lint the repository's 249 files with 0 issues                                                                                                                               |
| cspell                      | 10.4.1                | **10.7.0**  | 10.7.0 (2026-12-02T07:49)                                                | npm tgz sha256 + integrity; output identical to 10.4.1 over the tracked tree                                                                                                                                                                                    |
| pwsh                        | 7.6.8                 | **7.6.11**  | 7.6.11 on the 7.6 line (2026-12-08T19:28); 7.7.1 on a new channel        | GitHub asset digest, x64 + arm64; not run here                                                                                                                                                                                                                  |
| codegraph                   | 1.6.2                 | **1.6.7**   | 1.6.7 (2026-11-30T15:13)                                                 | GitHub asset digest, x64 + arm64; not run here                                                                                                                                                                                                                  |
| PyYAML                      | 6.0.3                 | **6.0.5**   | 6.0.5 (2026-12-15T00:31)                                                 | PyPI sha256 of the cp313 manylinux x86_64 + aarch64 wheels; not run here                                                                                                                                                                                        |
| rtk                         | 1.0.1                 | **1.4.0**   | 1.4.0 (2026-12-16T08:26)                                                 | GitHub asset digest, x86_64-musl + aarch64-gnu; CLI contract checked at the v1.4.0 source tag; not run here                                                                                                                                                     |
| shellcheck                  | 0.11.0                | 0.11.0      | 0.12.0 (2026-12-03T04:47)                                                | Unchanged: SC2337 sites, binary not runnable here (see Spec)                                                                                                                                                                                                    |
| uv                          | 0.13.14               | 0.13.14     | 0.13.17 (2026-12-16T21:36); 0.14.0 (2026-12-17T22:56) is a new 0.x minor | Unchanged: pinned to the GRQ hosts' uv (see Spec)                                                                                                                                                                                                               |
| gemini provider             | 0.68.0                | 0.68.0      | 0.74.1 (2026-12-17T20:56)                                                | Unchanged: tarball sha256 `12d15ca4…f2ae412` and `--version` smoke done; worker contracts not yet re-verified (see Spec)                                                                                                                                        |
| actionlint                  | 1.7.12                | 1.7.12      | 1.7.12                                                                   | Current                                                                                                                                                                                                                                                         |
| gitleaks                    | 8.30.1                | 8.30.1      | 8.30.1                                                                   | Current                                                                                                                                                                                                                                                         |
| jq                          | 1.8.2                 | 1.8.2       | 1.8.2                                                                    | Current                                                                                                                                                                                                                                                         |
| bats-core                   | 1.14.0                | 1.14.0      | 1.14.0                                                                   | Current                                                                                                                                                                                                                                                         |
| codespell                   | 2.4.3                 | 2.4.3       | 2.4.3                                                                    | Current                                                                                                                                                                                                                                                         |
| tokeneconomizer             | 0.1.0                 | 0.1.0       | 0.1.0 (only release)                                                     | Current at release level                                                                                                                                                                                                                                        |
| Deno image                  | bin-2.9.9             | bin-2.9.9   | 2.9.9                                                                    | Version current; index digest not re-verified (Docker Hub blocked)                                                                                                                                                                                              |
| node                        | 24.22.1               | 24.22.1     | 24.24.0                                                                  | Unchanged here: owned by #6016                                                                                                                                                                                                                                  |
| playwright-core / MCP       | 1.61.0-alpha / 0.0.75 | unchanged   | 1.66.1; MCP 0.0.88 needs a 1.67 alpha                                    | Not done: browser/FFmpeg pins and MCP pairing need a build                                                                                                                                                                                                      |
| cargo-deny                  | 0.20.2                | unchanged   | 0.22.3 (2026-12-03)                                                      | Not done: minor jump, `deny.toml` compatibility unverified                                                                                                                                                                                                      |
| graft                       | 0.25.0                | unchanged   | 0.31.0 (2026-12-17)                                                      | Not done: the worker drives graft's CLI and MCP server; six minors unverified                                                                                                                                                                                   |
| rust                        | 1.99.1                | unchanged   | 1.100.1 (2026-11-27)                                                     | Not done: fleet clippy gates not re-run                                                                                                                                                                                                                         |
| semgrep                     | 1.182.1               | unchanged   | 1.190.0 (2026-12-17)                                                     | Not done: CI image digest needs Docker Hub                                                                                                                                                                                                                      |
| floci (image + toolchain)   | 2.3.0                 | unchanged   | 2.7.0 (2026-12-15)                                                       | Not done: OCI index digest needs Docker Hub                                                                                                                                                                                                                     |
| aws-cli                     | 2.40.3                | unchanged   | 2.44.3 (tag dated 2026-12-17)                                            | Not done: AWS download host blocked                                                                                                                                                                                                                             |
| aws-emulator                | 1.0.385               | unchanged   | unknown                                                                  | Unknown: its only source is blocked                                                                                                                                                                                                                             |
| Ruby base image             | 3.4-trixie digest     | unchanged   | `3.4-trixie` now carries Ruby 3.4.13                                     | Not done: digest needs Docker Hub                                                                                                                                                                                                                               |
| sudo (Debian package)       | 1.9.16p2-3+deb13u5    | unchanged   | unknown                                                                  | Not checked                                                                                                                                                                                                                                                     |
| claude / deepseek providers | 2.1.322               | unchanged   | 2.1.352 (npm `stable`, 2026-12-17T15:32)                                 | Not done: native manifest bucket blocked                                                                                                                                                                                                                        |
| codex provider              | 0.167.2               | unchanged   | 0.179.0 (2026-12-17)                                                     | Not done: JSON event-stream and code-mode host checks need the binary                                                                                                                                                                                           |

### CI/worker parity

| Tool or action    | Container / catalogue | CI                                                                                                                                                                  | Drift guarded by                                                                                                                      |
| ----------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| shellcheck        | 0.11.0                | `validate-scripts.yml` 0.11.0, same amd64 sha256                                                                                                                    | `worker/deno/tests/workflow_definitions_test.ts` ("validate-scripts.yml installs the same pinned shellcheck as container/tools.json") |
| actionlint        | 1.7.12                | `validate-scripts.yml` 1.7.12, same amd64 sha256                                                                                                                    | `worker/deno/tests/ci_container_parity_6017_test.ts` (new)                                                                            |
| markdownlint-cli2 | 0.24.2                | `markdown-lint.yml` `@0.24.2`; generated template 0.24.2                                                                                                            | new test (committed workflow); `worker/deno/tests/workflow_template_audit_conformance_test.ts` (template)                             |
| gitleaks          | 8.30.1                | `gitleaks.yml` 8.30.1, same sha256                                                                                                                                  | `worker/deno/tests/container_manifest_test.ts` (Issue #1596 test)                                                                     |
| semgrep           | 1.182.1 wheel         | image tag 1.182.1 (different artefact, same version)                                                                                                                | `worker/deno/tests/container_manifest_test.ts` (Issue #650 test), `worker/deno/tests/pinned_actions_test.ts`                          |
| shared Actions    | `PINNED_ACTIONS`      | 16 workflows                                                                                                                                                        | new test (SHA + version label)                                                                                                        |
| pwsh              | 7.6.11                | runner-provided; presence check only                                                                                                                                | Deliberate difference, not closed here                                                                                                |
| npm               | 12.2.3                | npm bundled with setup-node                                                                                                                                         | Not compared; the issue says the bundled npm "need not match"                                                                         |
| cspell            | 10.7.0                | not run in this repository's CI (no workflow runs cspell)                                                                                                           | Nothing to compare                                                                                                                    |
| Rust/clippy       | 1.99.1                | `container-build.yml` runs clippy inside the built image (1.99.1); `cargo-audit.yml`/`cargo-upgrade.yml` use floating `stable` via rust-toolchain `v1`              | Not compared: the floating `stable` is a deliberate difference, not closed here                                                       |
| Checkov           | no container pin      | `checkov.yml` `bridgecrew/checkov:3.3.29@sha256:3cc125b5…`, the same digest as `CHECKOV_IMAGE_DIGEST` in `worker/deno/lib/pinned_actions.ts` used by the local gate | `worker/deno/tests/checkov_workflow_test.ts` (CI/gate lock-step; existing, unchanged)                                                 |

Action pins (each tag resolved with
`gh api repos/<o>/<r>/commits/<tag> --jq .sha`):

- Catalogue moved to the local SHAs, each confirmed as that tag's commit:
  setup-node v7.2.0, upload-artifact v7.0.2, setup-deno v2.0.5,
  dependency-review-action v5.0.1, rust-toolchain `v1` at `d915a31…`.
- create-pull-request moves to v8.1.4 in both the catalogue and
  `cargo-upgrade.yml`; codeql-action moves to v4.39.7 in
  `security-tree-sweep.yml` (that release fixes GHSA-r4rr-x8p7-qv2x).
- Catalogue-only pins moved to the newest eligible release: setup-java v6.3.0,
  install-action v2.91.3 (v2.91.4 was under 24 hours old), codecov-action
  v7.1.1.
- Unchanged and still current: checkout v7.0.1, gitleaks-action v3.0.0, cache
  v6.1.0, attest-build-provenance v4.2.2 and trivy-action v0.36.0.

```mermaid
flowchart LR
    M[container/tools.json] -->|actionlint, markdownlint-cli2| T[ci_container_parity_6017_test]
    W[.github/workflows/*.yml] -->|collectActionPins| T
    C[PINNED_ACTIONS] --> T
    T -->|any disagreement| F[named finding, test fails]
```

- Issue numbers this diff adds as provenance: #6017 (Refresh every VibeCoder
  container tool and provider to the current eligible upstream release).
- Rules checked for overlap: no prompt or `CODING-STANDARDS.md` rule changes.
  The doc sweep for the old versions updated `CONTRIBUTING.md`,
  `docs/CONTAINER.md`, `docs/CONTAINER-IMAGE.md`,
  `worker/deno/lib/integration_test_manifest.ts` and
  `docs/audits/dependency-inventory.md` (regenerated with
  `supply-chain-gate --write-inventory`).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Provide complete before/after audit of every manifest component,
  optional provider, base image, OS package and extra versioned ARG — evidence:
  `docs/archive/pr-summaries/pr-summary-6017.md` (Before/after audit table) —
  reviewer: missing — reason: the reviewer judged a diff that excluded this
  summary; the table covers every manifest entry, but image digests, the sudo
  package and AWS Emulator are recorded as unknown or not checked.
- **partial** — Update manifest invariants, every version fixture and associated
  dependency pin, exercise regression tests including real parser/protocol/tool
  smoke cases. Verify no stale tool/binary survives cached build layers. —
  evidence: `container/tools.json`, `container/Containerfile`,
  `worker/deno/tests/toolchain_selfcheck_test.ts` — reviewer: partial — reason:
  nine components moved; the rest of the table, the Codex/Claude/Gemini parser
  smoke checks, the Rust clippy re-run and the cached-layer check are not done.
- **missing** — Fresh container build and version/integrity smoke tests on both
  architectures with all supported provider variants — reviewer: missing —
  reason: this host has no podman or docker and blocks release downloads; the
  container-build CI job on the PR head is the first build.
- **missing** — Report PRs, image digests and actual built tool versions. Do not
  claim upgrade deployed before release/rollout is verified. — reviewer: missing
  — reason: no image was built here, so there are no digests or built versions
  to report; nothing here claims a deployment.
- **partial** — a real drift test fails when any shared CI/container version or
  same-artifact checksum disagrees (or a shared Action SHA in local workflows
  differs from the catalogue fallback), and passes with correct pins — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live workflow Action SHAs agree with the PINNED_ACTIONS catalogue (Issue #6017)`
  — reviewer: partial — reason: Actions, actionlint and markdownlint-cli2 are
  covered here, and shellcheck, gitleaks and semgrep by existing tests; pwsh,
  npm, cspell, Rust/clippy and Checkov parity are not, and pwsh CI still uses
  the runner's binary.
- **partial** — Provide a CI/worker parity table with verified versions, checks
  and deliberate differences. — evidence:
  `docs/archive/pr-summaries/pr-summary-6017.md` (CI/worker parity table) —
  reviewer: missing — reason: the reviewer judged a diff that excluded this
  summary; every row now names its versions and the Checkov row is corrected (CI
  image 3.3.29 by digest, guarded by `checkov_workflow_test.ts`, no container
  pin), but the pwsh, npm and floating-`stable` Rust differences are recorded
  rather than closed.
- **met** — Reconcile these pins to the verified current eligible releases —
  evidence: `worker/deno/lib/pinned_actions.ts`,
  `.github/workflows/cargo-upgrade.yml` — reviewer: met
- **unrequested** — catalogue-only bumps of setup-java, install-action and
  codecov-action — reviewer: unrequested — reason: the issue asks to "check all
  other action SHAs, including CI-only ones"; each now matches the newest
  eligible release.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — The reviewer found no violations. It checked: a named test must
  exist; a stub mirrors the real callee; a workflow behaviour change extends the
  validator; pin consistency across `PINNED_ACTIONS`, workflows,
  `container/tools.json`, the Containerfile and docs; edited expectations still
  go red (`worker/deno/tests/issue_3642_ci_install_pin_test.ts`,
  `worker/deno/tests/toolchain_selfcheck_test.ts`); no base test protection
  lost; observe the real tool (rtk checked at its source tag, recorded as such);
  gate-over-text handling of comments, wrapped `run: |` blocks and hostile
  input; issue-number provenance. It found no rule labelled review-only. Its
  optional notes: the `markdownlint v0.42.2` token is correct (npm manifest
  dependency), the stale `v0.24.0` banner example in the markdownlint-cli2 note
  predates this diff, and `validateScripts` is a thin test wrapper.

## Test Plan

- New `worker/deno/tests/ci_container_parity_6017_test.ts`, 20 tests: literal
  YAML and manifest fixtures for an altered actionlint version and sha256, a
  second occurrence, altered and re-wrapped markdownlint-cli2 installs, a
  missing pin, a missing file, commented-out pins, two hostile 50,000-character
  inputs, a catalogue SHA mismatch, a label mismatch, a missing label and two
  SHAs for one action; plus two live-repository tests with positive controls.
- Red on base pins: with `worker/deno/lib/pinned_actions.ts` restored from the
  base, the live Action test failed with
  `.github/workflows/markdown-lint.yml:50: actions/setup-node pinned to "8fccf151…" but the catalogue SHA is "82076278…"`.
- Edited existing tests (no assertion removed):
  - `worker/deno/tests/issue_3642_ci_install_pin_test.ts` expects
    `markdownlint-cli2@0.24.2`, required by the bump.
  - `worker/deno/tests/toolchain_selfcheck_test.ts` version tokens (pwsh, npm,
    markdownlint-cli2, cspell, codegraph, PyYAML, rtk) follow the live manifest
    pins, so each still fails if the manifest and fixture disagree; the comments
    above the codegraph and rtk entries now say their tokens were not captured
    from a run.
- Run at head `398049c6`: `toolchain_selfcheck_test.ts`,
  `container_manifest_test.ts`, `supply_chain_gate_test.ts`,
  `ci_container_parity_6017_test.ts`, `pinned_actions_test.ts`,
  `workflow_definitions_test.ts`, `issue_3642_ci_install_pin_test.ts` and
  `workflow_template_audit_conformance_test.ts` (all under
  `worker/deno/tests/`): 368 passed, 0 failed. `deno lint` and
  `deno fmt --check` on the edited tests: clean. markdownlint-cli2 over the
  edited docs: 0 issues.
- Real tools run here: markdownlint-cli2 0.24.1 and 0.24.2 (0 issues in 249
  files), cspell 10.4.1 and 10.7.0 (identical output), npm 12.2.3 and pip 26.3.1
  (version smoke), Gemini CLI 0.74.1 `--version` (prints `0.74.1`, not adopted).
- `./quality.sh` at `687ce6fa`, bounded to 1500 s: every stage from benchmark
  audit through the release-tag ruleset passed, semgrep and gitleaks included
  (config integration and checkov skipped: no `.config.json`, no checkov on this
  host). It then hit the 1500 s bound inside the deno test stage (exit 124), as
  the previous run's gate did at about 17 minutes.

<!-- vibe-quality-gate-skipped reason="./quality.sh hit its 1500 s bound inside the deno test stage (exit 124) after every earlier stage passed; the touched and related test files, lint, fmt and markdownlint were run and passed at head; the worker re-runs the gate before the PR" -->
