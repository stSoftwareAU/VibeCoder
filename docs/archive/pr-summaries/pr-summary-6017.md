# PR Summary — Issue #6017

## Summary

This PR refreshes part of the VibeCoder container and its CI pins, on top of
#6016's Node 24.24.0 pin, which is already on `main`:

- `gh` moves to 2.108.0, which fixes the `cli/cli` advisories listed below.
- Eight more tools move to their newest eligible compatible release: pip, npm,
  markdownlint-cli2, cspell, pwsh (7.6 line), codegraph, PyYAML and rtk.
- The fallback action catalogue (`worker/deno/lib/pinned_actions.ts`) now uses
  the same SHAs as this repository's workflows.
- A new drift test fails when a shared Action SHA or a shared CI/container tool
  pin disagrees.

This is the work from the abandoned #6026 branch, applied again on current
`main`. That branch conflicted with #6016 in `container/tools.json`,
`docs/audits/dependency-inventory.md` and
`worker/deno/tests/toolchain_selfcheck_test.ts`. Each conflict was resolved in
favour of #6016's Node 24.24.0 and this issue's other pins. Most of the issue's
component table is still outstanding, and neither container architecture was
built here. Part of #6017.

## Spec

### Intent and Rationale

- `gh` 2.103.2 is named in nine `cli/cli` advisories, and 2.108.0 fixes all of
  them. It was published 2026-12-16T21:45Z, so it did not need the security
  exception to the age window. It goes first, as the issue asks: "do not delay
  patched vulnerable versions".
- Every checksum comes from a method that first reproduced the **current** pin
  exactly. Those methods are the GitHub release API asset `digest` (gh, pwsh,
  codegraph, rtk), the npm tarball sha256 plus `dist.integrity` (npm, cspell,
  markdownlint-cli2) and the PyPI file digest (pip, PyYAML). For npm 12.2.3 the
  tarball was downloaded again in this run, and both its sha256 and sha512
  match.
- The drift test reuses `collectActionPins` from
  `worker/deno/lib/workflow_hygiene_check.ts`, the reader the hygiene gate uses.
  It does not re-check pins an existing test already owns (see the parity
  table).

### Essential Design Decisions

- ShellCheck stays at 0.11.0. Version 0.12.0 adds the default check SC2337
  (`grep -q` in a pipeline under pipefail). Ten existing sites trip it, in
  `.github/scripts/check-empty-array-expansions.sh`, `setup.sh`, `loop.sh` and
  `infra/verify/first-run.sh`. The 0.12.0 binary could not be run here either.
- PowerShell moves along the 7.6 line to 7.6.11, not to 7.7.1. The image pins
  the 7.6 series, and the issue says to "respect existing explicit supported
  channels". uv stays at 0.13.14 because its manifest note pins it to the
  version the GRQ hosts run (stSoftwareAU/GRQ
  `worker/shared/toolchain_versions.sh`). markdownlint-cli2 stays on the 0.24
  line: 0.25.0 (2026-12-18T05:35Z) is now past the window, but its compatibility
  as a new 0.x minor has not been checked.
- Gemini stays at 0.68.0. The `gemini_auth.ts`, `gemini_settings.ts`,
  `gemini_output_adapter.ts` and `gemini_executor.ts` contracts were verified
  against the 0.68.0 bundle, and 0.74.1 has not been re-verified against them.
- Node is not touched beyond keeping #6016's pin through the conflicts. npm
  12.2.3's `engines.node` (`^22.22.2 || ^24.15.0 || >=26.0.0`, read from the
  registry in this run) accepts Node 24.24.0. The npm record in
  `worker/deno/tests/node_runtime_24_pin_6016_test.ts` now names 12.2.3.

### Undiscoverable Facts

- `Intent revalidation: review — reviewed main@8632765fbabc — since 2026-12-18T21:43:53Z (issue opened)`.
  Classification: **partially superseded**. The two listed commits are #6016's
  Node pin (#6027, #6029), plus #6028, which touches no file this PR edits. They
  deliver the issue's Node.js row, which the issue itself assigns to #6016.
  Nothing else in them contradicts this issue. The paths the record marks NOT
  checked (`cargo-audit.yml`, `cargo-upgrade.yml`, `semgrep.yml`,
  `security-tree-sweep.yml`) were edited here only as the action-pin rows below
  describe.
- These hosts refused connections from this sandbox: GitHub release-asset
  downloads, nodejs.org, Docker Hub, ghcr.io, the Claude storage bucket and the
  AWS download hosts. So OCI digests (Floci, Deno, Ruby, the Semgrep image), the
  AWS CLI and Emulator, and the native provider manifests could not be
  refreshed.
- This host has no podman or docker, so no image was built.
- The completion-check retry re-checked both limits on 2026-12-19:
  `command -v podman docker buildah` found none, and the proxy refused
  `registry-1.docker.io` (`CONNECT tunnel failed, response 403`). So the
  criteria that need a built image or registry digests (the fresh two-arch
  build, built tool versions and image digests, cached-layer checks, the
  remaining audit rows and provider smoke checks) stay `partial` or `missing`.
  No code changed in that retry, and no criterion was re-labelled.

## Evidence

Backend, CI and manifest change only, with no UI.

### Before/after audit

Upstream was queried on 2026-12-19. "Eligible" means stable and published at
least 24 hours earlier.

| Component                                      | Before                               | After       | Newest eligible upstream (published, UTC)                         | Checksum provenance / reason unchanged                                                                                                                                                                                                                            |
| ---------------------------------------------- | ------------------------------------ | ----------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gh                                             | 2.103.2                              | **2.108.0** | 2.108.0 (2026-12-16T21:45)                                        | GitHub asset digest, amd64 + arm64. Security fix (`cli/cli` GHSA-jxhj-jfw3-9f2v and GHSA-pm92-hqc9-6v6p, fixed 2.108.0; GHSA-4946-22jg-pg7m, -3j6c-526c-w465, -5v78-vjjq-j2fj, -45h6-2fh4-pr93, -mjfw-qpmw-c8p9, -q2rq-2r2v-2jm5, -mrhx-xw2w-4289, fixed 2.106.0) |
| pip                                            | 26.2.2                               | **26.3.1**  | 26.3.1 (2026-12-10T06:47)                                         | PyPI wheel sha256 (noarch)                                                                                                                                                                                                                                        |
| npm                                            | 12.2.1                               | **12.2.3**  | 12.2.3 (2026-11-18T00:32)                                         | npm tarball sha256 + sha512 `dist.integrity`, both recomputed in this run                                                                                                                                                                                         |
| markdownlint-cli2                              | 0.24.1                               | **0.24.2**  | 0.24.2 (2026-11-20T07:01); 0.25.0 is a new 0.x minor, not checked | npm tarball sha256 + integrity; pins `markdownlint` 0.42.2 exactly                                                                                                                                                                                                |
| cspell                                         | 10.4.1                               | **10.7.0**  | 10.7.0 (2026-12-02T07:49)                                         | npm tarball sha256 + integrity                                                                                                                                                                                                                                    |
| pwsh                                           | 7.6.8                                | **7.6.11**  | 7.6.11 on the 7.6 line (2026-12-08T19:28); 7.7.1 is a new channel | GitHub asset digest, x64 + arm64; not run here                                                                                                                                                                                                                    |
| codegraph                                      | 1.6.2                                | **1.6.7**   | 1.6.7 (2026-11-30T15:13)                                          | GitHub asset digest, x64 + arm64; not run here                                                                                                                                                                                                                    |
| PyYAML                                         | 6.0.3                                | **6.0.5**   | 6.0.5 (2026-12-15T00:31)                                          | PyPI sha256 of the cp313 manylinux x86_64 + aarch64 wheels; not run here                                                                                                                                                                                          |
| rtk                                            | 1.0.1                                | **1.4.0**   | 1.4.0 (2026-12-16T08:26)                                          | GitHub asset digest, x86_64-musl + aarch64-gnu; CLI contract checked at the v1.4.0 source tag; not run here                                                                                                                                                       |
| node                                           | 24.22.1                              | 24.24.0     | 24.24.0                                                           | Delivered by #6016 (#6027, #6029), kept here                                                                                                                                                                                                                      |
| shellcheck                                     | 0.11.0                               | 0.11.0      | 0.12.0 (2026-12-03T04:47)                                         | Unchanged: SC2337 sites (see Spec)                                                                                                                                                                                                                                |
| uv                                             | 0.13.14                              | 0.13.14     | 0.13.17 (2026-12-16T21:36)                                        | Unchanged: pinned to the GRQ hosts' uv (see Spec)                                                                                                                                                                                                                 |
| gemini provider                                | 0.68.0                               | 0.68.0      | 0.74.1 (2026-12-17T20:56)                                         | Unchanged: worker contracts not yet re-verified (see Spec)                                                                                                                                                                                                        |
| actionlint, gitleaks, jq, bats-core, codespell | 1.7.12, 8.30.1, 1.8.2, 1.14.0, 2.4.3 | unchanged   | same                                                              | Current                                                                                                                                                                                                                                                           |
| tokeneconomizer                                | 0.1.0                                | 0.1.0       | 0.1.0 (only release)                                              | Current                                                                                                                                                                                                                                                           |
| Deno image                                     | bin-2.9.9                            | bin-2.9.9   | 2.9.9                                                             | Version current; index digest not re-verified (Docker Hub refused)                                                                                                                                                                                                |
| playwright-core / MCP                          | 1.61.0-alpha / 0.0.75                | unchanged   | 1.66.x; MCP 0.0.88 needs a 1.67 alpha                             | Not done: browser/FFmpeg pins and MCP pairing need a build                                                                                                                                                                                                        |
| cargo-deny                                     | 0.20.2                               | unchanged   | 0.22.3 (2026-12-03)                                               | Not done: `deny.toml` compatibility unverified                                                                                                                                                                                                                    |
| graft                                          | 0.25.0                               | unchanged   | 0.31.0 (2026-12-17)                                               | Not done: six minors of CLI/MCP contract unverified                                                                                                                                                                                                               |
| rust                                           | 1.99.1                               | unchanged   | 1.100.1 (2026-11-27)                                              | Not done: fleet clippy gates not re-run                                                                                                                                                                                                                           |
| semgrep                                        | 1.182.1                              | unchanged   | 1.190.0 (2026-12-17)                                              | Not done: CI image digest needs Docker Hub                                                                                                                                                                                                                        |
| floci (image + toolchain)                      | 2.3.0                                | unchanged   | 2.7.0 (2026-12-15)                                                | Not done: OCI index digest needs Docker Hub                                                                                                                                                                                                                       |
| aws-cli                                        | 2.40.3                               | unchanged   | 2.44.x per the changelog                                          | Not done: AWS download host refused                                                                                                                                                                                                                               |
| aws-emulator                                   | 1.0.385                              | unchanged   | unknown                                                           | Unknown: its only source was refused                                                                                                                                                                                                                              |
| Ruby base image                                | 3.4-trixie digest                    | unchanged   | unknown digest                                                    | Not done: digest needs Docker Hub                                                                                                                                                                                                                                 |
| sudo (Debian package)                          | 1.9.16p2-3+deb13u5                   | unchanged   | unknown                                                           | Not checked                                                                                                                                                                                                                                                       |
| claude / deepseek providers                    | 2.1.322                              | unchanged   | 2.1.352 (npm, 2026-12-17T15:32)                                   | Not done: native manifest bucket refused                                                                                                                                                                                                                          |
| codex provider                                 | 0.167.2                              | unchanged   | 0.17x (2026-12-17)                                                | Not done: JSON event-stream and code-mode host checks need the binary                                                                                                                                                                                             |

### CI/worker parity

| Tool or action    | Container / catalogue | CI                                                                                                                    | Drift guarded by                                                                                          |
| ----------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| shellcheck        | 0.11.0                | `validate-scripts.yml` 0.11.0, same amd64 sha256                                                                      | `worker/deno/tests/workflow_definitions_test.ts` (existing)                                               |
| actionlint        | 1.7.12                | `validate-scripts.yml` 1.7.12, same amd64 sha256                                                                      | `worker/deno/tests/ci_container_parity_6017_test.ts` (new)                                                |
| markdownlint-cli2 | 0.24.2                | `markdown-lint.yml` `@0.24.2`; generated template 0.24.2                                                              | new test (committed workflow); `worker/deno/tests/workflow_template_audit_conformance_test.ts` (template) |
| gitleaks          | 8.30.1                | `gitleaks.yml` 8.30.1, same sha256                                                                                    | `worker/deno/tests/container_manifest_test.ts` (existing)                                                 |
| semgrep           | 1.182.1 wheel         | image tag 1.182.1 (different artefact, same version)                                                                  | `worker/deno/tests/container_manifest_test.ts`, `worker/deno/tests/pinned_actions_test.ts` (existing)     |
| shared Actions    | `PINNED_ACTIONS`      | every workflow under `.github/workflows/`                                                                             | new test (SHA + version label)                                                                            |
| pwsh              | 7.6.11                | runner-provided; presence check only                                                                                  | Deliberate difference, not closed here                                                                    |
| npm               | 12.2.3                | npm bundled with setup-node                                                                                           | Not compared; the issue says the bundled npm "need not match"                                             |
| cspell            | 10.7.0                | no workflow in this repository runs cspell                                                                            | Nothing to compare                                                                                        |
| Rust/clippy       | 1.99.1                | `container-build.yml` runs clippy inside the built image; `cargo-audit.yml`/`cargo-upgrade.yml` use floating `stable` | Not compared: deliberate difference, not closed here                                                      |
| Checkov           | no container pin      | `checkov.yml` image by digest, the same digest as `CHECKOV_IMAGE_DIGEST` used by the local gate                       | `worker/deno/tests/checkov_workflow_test.ts` (existing)                                                   |

Action pins (the previous run resolved each tag with
`gh api repos/<o>/<r>/commits/<tag> --jq .sha`; the Standards reviewer
re-resolved all ten in this run):

- The catalogue now uses the local workflows' SHAs, each confirmed as that tag's
  commit: setup-node v7.2.0, upload-artifact v7.0.2, setup-deno v2.0.5,
  dependency-review-action v5.0.1, and rust-toolchain `v1` at `d915a31…`.
- create-pull-request moves to v8.1.4 in both the catalogue and
  `cargo-upgrade.yml`. codeql-action moves to v4.39.7 in
  `security-tree-sweep.yml`; that release fixes GHSA-r4rr-x8p7-qv2x.
- Catalogue-only pins move to the newest eligible release: setup-java v6.3.0,
  install-action v2.91.3 and codecov-action v7.1.1.

```mermaid
flowchart LR
    M[container/tools.json] -->|actionlint, markdownlint-cli2| T[ci_container_parity_6017_test]
    W[.github/workflows/*.yml] -->|collectActionPins| T
    C[PINNED_ACTIONS] --> T
    T -->|any disagreement| F[named finding, test fails]
```

- Issue numbers this diff adds as provenance: #6017 (Refresh every VibeCoder
  container tool and provider to the current eligible upstream release).
- Rules checked for overlap: this PR changes no prompt or `CODING-STANDARDS.md`
  rule. The doc sweep for old versions updated `CONTRIBUTING.md`,
  `docs/CONTAINER.md`, `docs/CONTAINER-IMAGE.md`,
  `worker/deno/lib/integration_test_manifest.ts` and
  `docs/audits/dependency-inventory.md`. The inventory was regenerated with
  `supply-chain-gate --write-inventory`, which reported no findings.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Provide complete before/after audit of every manifest component,
  optional provider, base image, OS package and extra versioned ARG — evidence:
  `docs/archive/pr-summaries/pr-summary-6017.md` (Before/after audit table) —
  reviewer: missing — reason: the reviewer judged a diff without this summary.
  The table lists every manifest entry, but publication data for image digests,
  the sudo package and AWS Emulator is unknown, and the hosts that would answer
  refused connections.
- **partial** — Update manifest invariants, every version fixture and associated
  dependency pin, exercise regression tests including real parser/protocol/tool
  smoke cases. Verify no stale tool/binary survives cached build layers. —
  evidence: `container/tools.json`, `container/Containerfile`,
  `worker/deno/tests/toolchain_selfcheck_test.ts` — reviewer: partial — reason:
  nine components moved. The rest of the table, the Codex/Claude/Gemini parser
  smoke checks, the Rust clippy re-run and the cached-layer check are not done,
  and several self-check fixture tokens are not captured from a built image.
- **missing** — Fresh container build and version/integrity smoke tests on both
  architectures with all supported provider variants — reviewer: missing —
  reason: external: this host has no podman or docker and cannot reach the
  release download hosts; the `container-build.yml` CI job on this PR's head
  performs the first build.
- **missing** — Report PRs, image digests and actual built tool versions. Do not
  claim upgrade deployed before release/rollout is verified. — reviewer: missing
  — reason: no image was built here, so there are no digests or built versions
  to report. Nothing in this PR claims a deployment.
- **partial** — a real drift test fails when any shared CI/container version or
  same-artifact checksum disagrees (or a shared Action SHA in local workflows
  differs from the catalogue fallback), and passes with correct pins — evidence:
  `worker/deno/tests/ci_container_parity_6017_test.ts::ci parity - live workflow Action SHAs agree with the PINNED_ACTIONS catalogue (Issue #6017)`
  — reviewer: partial — reason: this test covers Actions, actionlint and
  markdownlint-cli2, and existing tests cover shellcheck, gitleaks and semgrep.
  Nothing covers pwsh, npm, cspell or Rust/clippy parity, and pwsh in CI is
  still the runner's binary.
- **partial** — Provide a CI/worker parity table with verified versions, checks
  and deliberate differences. — evidence:
  `docs/archive/pr-summaries/pr-summary-6017.md` (CI/worker parity table) —
  reviewer: missing — reason: the reviewer judged a diff without this summary.
  The table gives each version and its check, but the pwsh, npm and
  floating-`stable` Rust differences are recorded, not closed.
- **met** — Reconcile these pins to the verified current eligible releases —
  evidence: `worker/deno/lib/pinned_actions.ts`,
  `.github/workflows/cargo-upgrade.yml`,
  `worker/deno/tests/ci_container_parity_6017_test.ts` — reviewer: met
- **unrequested** — catalogue-only bumps of setup-java, install-action and
  codecov-action — reviewer: unrequested — reason: the issue asks to "check all
  other action SHAs, including CI-only ones", and each now matches the newest
  eligible release.
- **unrequested** — hostile-input fixtures (50,000-character unterminated
  values) in the drift test — reviewer: unrequested — reason: the coding
  standards require one hostile case per regex that runs on repository text, and
  the drift test adds such regexes.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — The reviewer found no violations. It checked these areas:
  - every new checksum and all ten action SHAs against upstream;
  - the 24-hour release-age window for each adopted release;
  - docs kept in step (`CONTRIBUTING.md`, `docs/CONTAINER.md`,
    `docs/CONTAINER-IMAGE.md`, the inventory, `IN_GATE_SCRIPT_SUITES`);
  - edited expectations still go red without their code
    (`worker/deno/tests/issue_3642_ci_install_pin_test.ts`,
    `worker/deno/tests/toolchain_selfcheck_test.ts`,
    `worker/deno/tests/node_runtime_24_pin_6016_test.ts`);
  - the drift test's fail-closed handling and positive controls;
  - the review-enforced rules: avoid over-engineering, dummy and "how" tests
    refused, documentation-drift test conditions, Australian English, the
    `SIMPLE-ON-PURPOSE` marker, and "replacing a rule deletes the old one".

  Its optional notes, none acted on:
  - Several `REAL_IMAGE_OUTPUT` tokens are not captured from a built image
    (disclosed in their comments).
  - markdownlint-cli2 0.25.0 is now past the window (see Spec).
  - `loadLiveWorkflows` resembles the private `listWorkflowFiles`.
  - `docs/CONTAINER-IMAGE.md` says "the 1.4.0 source" where the image pins the
    binary.

## Test Plan

- New: `worker/deno/tests/ci_container_parity_6017_test.ts`, with literal YAML
  and manifest fixtures for:
  - an altered actionlint version and sha256, and a second occurrence;
  - altered and re-wrapped markdownlint-cli2 installs;
  - a missing pin, a missing file and commented-out pins;
  - two hostile 50,000-character inputs;
  - a catalogue SHA mismatch, a label mismatch, a missing label and two SHAs for
    one action;
  - two live-repository tests with positive controls.
- Edited existing tests (no assertion removed):
  - `worker/deno/tests/issue_3642_ci_install_pin_test.ts` expects
    `markdownlint-cli2@0.24.2`, which the bump requires.
  - `worker/deno/tests/toolchain_selfcheck_test.ts`: the version tokens for
    pwsh, npm, markdownlint-cli2, cspell, codegraph, PyYAML and rtk follow the
    manifest pins, so each still fails when the manifest and fixture disagree.
    The node entry keeps #6016's manifest-derived token.
  - `worker/deno/tests/node_runtime_24_pin_6016_test.ts`: the recorded npm
    release moves from 12.2.1 to 12.2.3, with its sha256 and `engines.node`. It
    still fails when the manifest checksum, the Containerfile `NPM_*` ARGs or
    the engines range drift.
- Run at head `82deef36` from `worker/deno`, with stdin from `/dev/null`:
  - `container_manifest_test.ts`, `pinned_actions_test.ts`,
    `workflow_definitions_test.ts`,
    `workflow_template_audit_conformance_test.ts`,
    `ci_container_parity_6017_test.ts`, `toolchain_selfcheck_test.ts`,
    `node_runtime_24_pin_6016_test.ts`, `issue_3642_ci_install_pin_test.ts`,
    `container_arm64_build_6016_test.ts` and `supply_chain_gate_test.ts` (all
    under `worker/deno/tests/`): 415 passed, 0 failed.
  - `deno fmt --check` and `deno check` on the changed `.ts` files: clean.
- `supply-chain-gate --write-inventory`: no findings; the regenerated inventory
  matches the committed file.
- `./quality.sh < /dev/null` at head `abe5d0c0` (the summary commit on top of
  `82deef36`): `Result: PASSED (with skipped checks)`. Every stage passed,
  including semgrep, gitleaks, workflow hygiene, deno tests, lint, type check
  and fmt. Config integration and checkov were skipped because this host has no
  `.config.json` and no checkov.
