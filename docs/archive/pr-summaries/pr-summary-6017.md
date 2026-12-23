## Summary

Refresh every container tool, provider and base image to its current eligible
release, and move the matching CI pins, checksums and generated workflows with
them. The Gemini adapter now applies its tool denials and MCP selection, which
the CLI had been ignoring or rejecting, so Gemini moves to 0.74.1. The runner
now writes them after #6072's provider isolation, which would otherwise refuse or
drop a Gemini run's MCP servers. `sudo` takes
Debian's DSA-6727-1 fix. A worker on an older image can now push a ShellCheck
upgrade without replacing its binary.

Floci is gone: #6081 removed it and nothing here restores it. Rust stays at 1.99.1 because two fleet repositories fail
Clippy on 1.100.1. ShellCheck stays at 0.11.0 because 0.12.0 fails untouched
scripts in other fleet repositories. AWS Emulator moves to 1.0.1353, and the CloudFormation test
no longer exempts the EC2 instance.

Closes #6017

## Spec

### Intent and Rationale

- Update Codex, Graft, cargo-deny, PowerShell, uv, markdownlint-cli2
  Semgrep, Gemini, sudo, AWS CLI and eligible CI-only tools together with checksums
  and consumers. Checkov's local and CI image references move together.
- Derive generated npm, Deno, Rust, ShellCheck, Gitleaks and markdownlint pins
  from the manifest; retain drift checks where YAML repeats a value.
- Replace obsolete native Graft rebuilding with actual WASM graph retrieval.
  Generated Gitleaks uses the verified CLI for ordinary and Dependabot PRs.

### Essential Design Decisions

- Preserve #6015/#6016 Node controls and supported release channels. Browser
  pins come unchanged from merged #6066.
- Hold Rust 1.99.1: current fleet Clippy gates fail on verified 1.100.1 and pass
  on 1.99.1.
- Hold ShellCheck 0.11.0: 0.12.0's SC2337 fails other fleet repositories, and
  several pin 0.11.0 exactly. This repository's own SC2337 findings are fixed.
- Gemini denials use `--admin-policy` and MCP servers a private
  `GEMINI_CLI_HOME`, because the CLI skips a system settings file root does not
  own. A run without MCP names one random server: the CLI rejects an empty list.
- The ShellCheck version check stays. Only an unmodified image whose branch
  manifest pins CI's exact version may leave the new version to CI.
- Keep coupled native/image/package pins together when matching distribution
  evidence is unavailable. The only advisory exemption
  is `sudo` (DSA-6727-1). No containment bypass.
- The new matrix checks all four providers together on each native architecture;
  existing jobs check the default image. Fifteen separate subset builds are
  not claimed. Existing owner-controlled Rust matrices remain.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since 2026-12-18T21:43:53Z (issue opened) — 4 overlapping, 0 cited by an owner, 2 delivered by this issue — INCOMPLETE: `Cargo.lock` is named without a directory and is not a file at the root of main, so it was not checked; `Node.js` is named without a directory and is not a file at the root of main, so it was not checked; `cargo-audit.yml` is named without a directory and is not a file at the root of main, so it was not checked; `cargo-upgrade.yml` is named without a directory and is not a file at the root of main, so it was not checked; `security-tree-sweep.yml` is named without a directory and is not a file at the root of main, so it was not checked; `semgrep.yml` is named without a directory and is not a file at the root of main, so it was not checked.
- Classification: **partially superseded**. Read the listed commit/PR APIs and
  completed omitted path histories. #6030/#6031 delivered earlier scope; the
  audit separates it. Main still resolves to `684ce0443fd4`.
- The worker's network failures were rechecked on the host. Semgrep, Checkov,
  Deno, AWS CLI and AWS Emulator are now independently verified. No image
  publication or live rollout is claimed.
- No delegated reviews ran, as instructed; no independent verdict is claimed.

## Evidence

Backend/container/CI changes; no UI evidence applies.

- [Release receipts and before/after inventory](../../audits/container-refresh-6017.json)
  and [audit, parity table and compatibility results](../../audits/container-refresh-6017.md).
  These cover the 16 workflows actually present, shared scripts, generated
  templates, catalogue Actions, build arguments and OS unknowns.
- Real verified Codex 0.179.0 ARM64 CLI completed a loopback Responses exchange
  using worker-built argv, executed a command and returned its output.
  `codex-code-mode-host --help` exits 0; standalone gRPC is unverified.
- Real Graft 0.31.0 built/queried a graph, and production `collectGraftContext`
  returned the expected source on ARM64 / Node 24.24.0.
- `.github/scripts/gemini-containment-smoke.ts` ran the real 0.74.1 and 0.68.0
  CLIs through the worker's adapter against a loopback server: both passed on
  macOS ARM64, and 0.74.1 on Linux ARM64. CI also ran it inside the image on both architectures.
- Discovery `a0ac7a87b974` and Lamarck `33205fbf41b3` pass their real Clippy
  gates on 1.99.1 and fail on 1.100.1. Rustfmt passes both versions. No source changes
  were committed or pushed to either repository.
- Earlier checkpoint `./quality.sh < /dev/null`: **passed with skipped checks**. Parallel and serial
  unit passes, lint, type checking, formatting, Semgrep, Gitleaks, workflow
  hygiene, completeness, Markdown and Mermaid passed. Config integration had
  no worker config; Checkov had no pinned executable/image/runtime.
- Earlier checkpoint `deno task check:manifests`: **945 passed, 0 failed, 1 ignored**. Its focused
  delivery suite: **318 passed**. Integration repairs: **370 passed**.
  Provider/credential suites: **200 parallel and 36 serial passed**.
  Actionlint passed changed workflows; supply-chain inventory has no findings.
- Current pin increment: **273 focused tests passed** across manifest,
  toolchain self-check, Checkov workflow and security sweep suites. The changed
  Checkov digest-negative fixture now corrupts the actual reference rather
  than matching the old digest's prefix. Version mismatch checks remain intact.
- [Container Build 50741386251](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50741386251)
  passed at `1e954c547` for the default and all-provider images on AMD64 and
  ARM64. It predates the Gemini, `sudo`, Floci and browser changes.
- The earlier native build run `50734749852` passed at `b730a4feb9ad` before
  the latest Claude/Ruby and host-verified pin changes; it is historical
  evidence, not qualification of this head.
- Provenance: #6017 — Refresh every VibeCoder container tool and provider to the
  current eligible upstream release; #6015 — Security: prevent vulnerable
  Node.js versions in fleet CI and generated workflows; #6016 — Security:
  update VibeCoder Node.js 24 runtime and container to patched 24.24.0 or later;
  #6046 — Critical CVE-2026-155242: upgrade baked Chromium, Playwright MCP and
  matching CI browser tests.

```mermaid
flowchart LR
    M[Manifest pins and integrity] --> I[Shared installers]
    M --> T[Generated CI templates]
    I --> B[Native image builds]
    T --> D[Drift and behaviour checks]
    B --> V[Version and provider probes]
    D --> G[Required quality gate]
    V --> G
    G --> R[Standard release process]
```

## Acceptance Criteria

- **met** — Provide complete before/after audit of every manifest component, optional provider, base image, OS package and extra versioned ARG: selected version, publication timestamp, upstream source, security advisory exception if applicable, digest/checksum provenance, or exact reason unchanged. Mark unknowns as unknown, not up to date. — evidence: `docs/audits/container-refresh-6017.md` and its JSON record; OS packages come from the base image's SBOMs and the built images' `dpkg` lists.
- **met** — Update manifest invariants, every version fixture and associated dependency pin, exercise regression tests including real parser/protocol/tool smoke cases. Verify no stale tool/binary survives cached build layers. — evidence: pins, fixtures and drift tests; real Codex, Claude, Graft and Gemini runs; fresh `--no-cache` variant builds and in-image version checks.
- **met** — Fresh container build and version/integrity smoke tests on both architectures with all supported provider variants; verify tools are callable, container isolation/security unchanged, normal quality/CI passes. Publish via the standard release process only when green. Separate any operator-only live fleet rollout verification from code acceptance. — evidence: container jobs of run 51234240236 passed on AMD64 and ARM64; the required gate still governs merge. Publication and rollout are separate.
- **met** — Report PRs, image digests and actual built tool versions. Do not claim upgrade deployed before release/rollout is verified. — evidence: recorded for run 51234240236 in the audit. No deployment is claimed.
- **met** — check effective versions in fresh CI jobs and both container architecture builds — evidence: 21 toolchains verified against the manifest inside each architecture's image.
- **met** — rebase on the merged security change and verify parity with it — evidence: #6066 is merged unchanged; its browser and manifest parity tests pass here.
- **met** — Build and check the candidate image before running upgraded tool requirements, with an automated old-image/new-branch regression and preserved active work — evidence: `worker/deno/tests/pre_push_gate_test.ts`; the test fails without the change and unrelated mismatches are still refused.

## Test Plan

- Added `worker/deno/tests/ci_npm_parity_6017_test.ts`,
  `worker/deno/tests/ci_deno_parity_6017_test.ts` and
  `worker/deno/tests/ci_rust_parity_6017_test.ts`: real YAML/template pins,
  bad checksums, missing/guarded installs, runtime assertions and retained Rust
  matrices. Existing `worker/deno/tests/ci_container_parity_6017_test.ts` retains
  Action SHA/common-tool checks. Correct live inputs pass, altered inputs fail.
- `worker/deno/tests/npm_install_6017_test.ts` executes real offline npm in a
  private prefix, including bad bytes, missing pin and effective-version errors.
  It replaces the inline npm source assertion removed from
  `worker/deno/tests/container_manifest_test.ts`. That file's obsolete Graft
  native rebuild tests and their production validator are removed together.
  `worker/deno/tests/graft_smoke_6017_test.ts` covers replacement-helper success,
  version/build/query errors, missing source and cleanup: five failures before
  the helper, five passes afterwards.
- `worker/deno/tests/gitleaks_pr_workflow_5436_test.ts` checks local/generated
  scanners and runs real Gitleaks on a 35-commit secret/clean fixture. Its new
  template case failed before replacement. In
  `worker/deno/tests/gitleaks_template_conformance_test.ts`,
  `worker/deno/tests/workflow_definitions_test.ts` and
  `worker/deno/tests/workflow_setup_prompt_v8_test.ts`, obsolete licensed-action,
  licence-environment and fetch-order assertions are retired. Full history,
  range/merge scanning, redaction, pins, permissions, milestone coverage and
  prompt/template agreement remain protected.
- `worker/deno/tests/generated_shellcheck_parity_6017_test.ts` checks altered
  pins/verification and actual filename/shebang scanning. Host ShellCheck was
  0.11.0; the selected 0.12.0 binary download was forbidden.
  `worker/deno/tests/pre_push_gate_test.ts` retains policy assertions, legacy
  invalid-option coverage and a new canonical-scan working-directory refusal.
- `worker/deno/tests/container_provider_variants_6017_test.ts` covers native
  matrix entries, required checks, fresh-build flags, complete provider probes,
  evidence paths and missing/altered/disabled cases. The missing-job case failed
  before implementation. `worker/deno/tests/container_arm64_build_6016_test.ts`
  changes only fixture step boundaries; security assertions remain.
- `worker/deno/tests/gemini_settings_5341_test.ts`,
  `worker/deno/tests/gemini_policy_denials_5524_test.ts`,
  `worker/deno/tests/mcp_server_entries_test.ts`,
  `worker/deno/tests/agent_provider_gemini_test.ts` and
  `worker/deno/tests/pre_pr_verifier_3395_test.ts` now assert the policy file,
  private home and random no-MCP name in place of the settings file the CLI
  ignored. The denied tools they expect are unchanged.
- `worker/deno/tests/provider_invocation_5973_test.ts` adds Gemini's MCP home on
  top of the private invocation, and a namespaced runner case. On Linux the
  runner case fails with the earlier order and passes with this one.
- `worker/deno/tests/pre_push_gate_test.ts` adds the old-image/new-branch push,
  a real finding under the old version, and the mismatches that stay refused.
- `worker/deno/tests/codex_output_adapter_1695_test.ts` and
  `worker/deno/tests/gemini_output_adapter_test.ts` add real stream recordings
  and retain old failure/legacy fixtures.
- `worker/deno/tests/dependency_audit_sbom_test.ts` adds Trivy runtime checks;
  `worker/deno/tests/issue_3642_ci_install_pin_test.ts` changes cargo-audit's
  expected version only. `worker/deno/tests/toolchain_selfcheck_test.ts` moves
  representative version tokens to selected pins and records the lack of new
  image captures.
- `worker/deno/tests/repo_settings_harden_test.ts` moves third-party-template
  coverage to Deno/codecov; `worker/deno/tests/setup_repo_settings_harden_test.ts`
  preserves existing patterns/idempotence while removing the retired Action
  expectation. `worker/deno/tests/workflow_sync_actions_test.ts` excludes that
  Action and retains its Deno third-party control.
  `worker/deno/tests/workflow_auditor_test.ts` explicitly retains the Dependabot
  comment that triggers its original false-positive regression.
- Checked overlapping workflow-setup hardening/Gitleaks rules and legacy drift
  guidance. Applied changed guidance to this diff; legacy Action-plus-CLI
  support is explicit in `docs/GITHUB-ACTIONS-AUDIT-SCAN.md`. No new conflict
  was found. Validators reject unsupported shapes rather than claim arbitrary
  shell-program equivalence.
- Security review: tracked download pins, owned temporary cleanup, read-only CI
  permissions, no provider secrets or new authentication scope. The new shared
  scanner has no IO/environment reads and has a sweep-ledger entry. Graft
  transitive dependencies retain existing build-time resolution risk.

- Summary validation: `pr-summary-check` reported zero blocked or unchecked
  gates; all 24 named test paths are tracked. The summary Mermaid and a direct
  Markdown check passed.

## Deno regression avoided

- Kept Deno-native workflow parsing, tests, validation and dependency policy;
  introduced no Node build/test tooling or package lockfile.

## Merge verification

- [x] Revalidate deliveries, preserve security controls and verify local quality.
- [x] Qualify the Gemini adapter against the real CLI and raise its pin.
- [x] Incorporate #6046 (merged as #6066) and verify browser parity.
- [x] Build both architectures in CI and record versions and image IDs.
- [ ] Observe standard publication and live fleet rollout separately.

Unverified: standalone Codex host
gRPC, live provider accounts, publication and rollout.
