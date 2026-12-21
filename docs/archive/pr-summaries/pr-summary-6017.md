## Summary

Refresh verified tool/provider pins and the Ruby base, share npm installation
between CI and the image, and align generated quality workflows. Qualify native
Claude/DeepSeek 2.1.353 and enforce the generated ShellCheck runtime pin.
Preserve Node and credential-containment deliveries. Part of #6017.

## Spec

### Intent and Rationale

- Keep the manifest, installers, actual CI executables and generated workflows
  aligned so the same selected tools reach local and CI checks.
- Verify native provider payloads independently through official platform npm
  packages, then cross-check the unchanged direct downloads in fresh native CI.
- Retire Graft's obsolete native rebuilding for its verified WASM distribution;
  use the manifest-pinned Gitleaks CLI in generated PR workflows.

### Essential Design Decisions

- Preserve Node 24 LTS, Ruby 3.4/trixie, AWS Emulator LTS and existing credential
  isolation. Browser implementation remains exclusively with open #6046.
- Claude and DeepSeek remain independent pins and command names. Fixture-only
  runs verify aliases, provider credentials and configuration isolation.
- Retain documented Rust/Gemini compatibility holds and complete coupled pins
  when distribution metadata cannot be verified. No new age exemption is used.
- Native CI covers the default provider set and all four providers together on
  both architectures. Separate builds for every non-empty subset are not claimed.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since 2026-12-18T21:43:53Z (issue opened) — 4 overlapping, 0 cited by an owner, 2 delivered by this issue — INCOMPLETE: `Cargo.lock` is named without a directory and is not a file at the root of main, so it was not checked; `Node.js` is named without a directory and is not a file at the root of main, so it was not checked; `cargo-audit.yml` is named without a directory and is not a file at the root of main, so it was not checked; `cargo-upgrade.yml` is named without a directory and is not a file at the root of main, so it was not checked; `security-tree-sweep.yml` is named without a directory and is not a file at the root of main, so it was not checked; `semgrep.yml` is named without a directory and is not a file at the root of main, so it was not checked
- Classification: **partially superseded**. Read the six listed commit/PR APIs
  and completed the omitted path histories. Main remains `684ce0443fd4`;
  root `INTENT.md` and `Cargo.lock` do not exist. #6030/#6031 delivered earlier
  scope; #6035/#6027/#6029 and credential-containment changes are preserved.
- Native CI passed on checkpoint `047068871068c4b1993bc2c1430dc81eff9adb86` with
  current selected runtime pins and Ruby base. Later manifest-note and fixture
  corrections mean it is checkpoint evidence, not final-head release approval.
- Delegation was prohibited; no independent reviewer verdict is claimed. Local
  Docker/Podman are absent. Host ShellCheck stays 0.11.0: the canonical archive
  GET returned HTTP 403 and its installation directory is root-owned.

## Evidence

Backend/container/CI changes; no UI surface changed.

- [Before/after audit and parity table](../../audits/container-refresh-6017.md)
  and [metadata, checksums and CI receipts](../../audits/container-refresh-6017.json)
  cover 43 component records, 16 actual workflows, versioned build arguments,
  generated templates and the shared Action catalogue. Unknowns remain explicit.
- [Native container CI](https://github.com/stSoftwareAU/VibeCoder/actions/runs/50737723570):
  all five jobs passed, including default AMD64/ARM64 images and both fresh
  all-provider builds. The native download checksum checks passed independently
  on each architecture. Provider reports were retrieved from uploaded artefacts.

| Architecture | Image configuration ID | Actual reported providers |
| --- | --- | --- |
| AMD64 | `sha256:c2f822b5b4c211fd061151cdd2f7006b163eebe921718557e3723674bd24c7b7` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |
| ARM64 | `sha256:4f4f26575d21c95fe79fad82c7e976fe7a042345ae2dc75bd7e8f9944ad70c58` | Claude/DeepSeek 2.1.353; Codex 0.179.0; Gemini 0.68.0 |

- These IDs identify built image configurations. Nothing was published or
  deployed, and no published multi-architecture OCI digest is claimed.
- Actual ARM64 2.1.353 runs used `resolveAgentProvider`, `buildInvocation` and
  `buildChildEnv` against a loopback SSE fixture. Four Claude aliases resolved
  correctly; DeepSeek preserved `deepseek-v4` and used its selected bearer
  without an Anthropic API-key header. Ambient hook/MCP markers stayed absent
  with isolation enabled and appeared in both unisolated controls. The MCP
  marker checks startup, not a complete MCP exchange.
- The new generated ShellCheck scan accepted worker 9.9.9 against declared
  1.2.3 under unchanged main production code and its existing version-probe
  double. Head refuses that pair and accepts the matching version. The
  checkpoint regression was also observed failing before the fix.
- `./quality.sh < /dev/null`: **passed with skipped checks** after correcting
  fixture README formatting. Config integration lacked a worker config;
  Checkov lacked its pinned executable/image/runtime. Final unit stage: 583.5s.
- Direct execution of all 24 changed test files: **964 passed, 0 failed**.
  Targeted provider installer suites: **22 passed, 0 failed**.
- Actual CloudFormation reference integration through `aws-emulator-run` as
  `agent`: **22 assertions passed**, 10 resources property-checked. The existing
  EC2 `MetadataOptions` gap reproduced and remains unsupported.
- Regenerated dependency inventory: no supply-chain findings. All 17 selected
  Action refs re-resolved to their recorded SHAs. No credential scope expanded.
- Provenance: #6017 — Refresh every VibeCoder container tool and provider to the
  current eligible upstream release; #6015 — Security: prevent vulnerable
  Node.js versions in fleet CI and generated workflows; #6016 — Security:
  update VibeCoder Node.js 24 runtime and container to patched 24.24.0 or later;
  #6046 — Critical CVE-2026-155242: upgrade baked Chromium, Playwright MCP and
  matching CI browser tests.

```mermaid
flowchart LR
    M[Manifest pins] --> I[Shared installers]
    P[Published native payloads] --> I
    I --> C[Native AMD64 and ARM64 builds]
    M --> W[CI and generated workflows]
    W --> D[Drift checks]
    C --> V[Provider version reports]
    D --> Q[Quality gate]
    V --> Q
```

## Acceptance Criteria

- **missing** — Provide complete before/after audit of every manifest component, optional provider, base image, OS package and extra versioned ARG: selected version, publication timestamp, upstream source, security advisory exception if applicable, digest/checksum provenance, or exact reason unchanged. Mark unknowns as unknown, not up to date. — reason: the audit records component selections and explicit holds, but complete OS-package inventories and blocked distribution metadata remain unverified.
- **missing** — Update manifest invariants, every version fixture and associated dependency pin, exercise regression tests including real parser/protocol/tool smoke cases. Verify no stale tool/binary survives cached build layers. — reason: updated pins, fixtures, parity checks and native protocol evidence pass; Gemini's actual no-MCP/settings qualification still fails on baseline and candidate, and a deliberately seeded stale Docker layer was not exercised.
- **missing** — Fresh container build and version/integrity smoke tests on both architectures with all supported provider variants; verify tools are callable, container isolation/security unchanged, normal quality/CI passes. Publish via the standard release process only when green. Separate any operator-only live fleet rollout verification from code acceptance. — reason: blocked: stSoftwareAU/VibeCoder#6046 — selected runtime pins pass fresh native CI, but final browser remediation/parity awaits its merge; final-head required CI remains pending.
- **missing** — Report PRs, image digests and actual built tool versions. Do not claim upgrade deployed before release/rollout is verified. — reason: external: image configuration IDs and actual provider reports are recorded; publication digests and live rollout evidence follow the standard release after merge and are not available yet.
- **missing** — check effective versions in fresh CI jobs and both container architecture builds — reason: CI not yet verified — remaining: merge-verification-only; native image results are recorded, while the final-head required workflow jobs still need to run.
- **missing** — rebase on the merged security change and verify parity with it — reason: blocked: stSoftwareAU/VibeCoder#6046 — the owning issue remains open; browser changes are not duplicated here.

## Test Plan

- `worker/deno/tests/pre_push_gate_test.ts`: `repoShellcheckPolicy` owns the pin
  and file policy; `runAffectedShellcheckChecks` consumes its explicit selection.
  Missing/malformed/conflicting pins, mismatched runtime, allowed controls,
  extensionless scripts and lint failures are covered. Three old fixtures now
  report the generated CLI pin; their symlink, merge-scope and script assertions
  remain. Legacy action-managed policies retain their existing exception.
- `worker/deno/tests/claude_output_adapter_1695_test.ts` adds real 2.1.353 Claude
  and DeepSeek recordings, retaining historical failure cases. Existing adapters
  already accept these envelopes; this is compatibility evidence, expected green
  on base, not a claimed parser bug reproduction.
- `worker/deno/tests/ci_npm_parity_6017_test.ts`,
  `worker/deno/tests/ci_deno_parity_6017_test.ts`,
  `worker/deno/tests/ci_rust_parity_6017_test.ts` and existing
  `worker/deno/tests/ci_container_parity_6017_test.ts` check real executable
  inputs, same-platform checksums and shared Action SHAs with altered sources,
  malformed/unsupported cases and valid controls. Rust matrices remain.
- `worker/deno/tests/npm_install_6017_test.ts` replaces the inline npm source
  assertion removed from `worker/deno/tests/container_manifest_test.ts` with
  actual offline installation and checksum/effective-version failures. Obsolete
  Graft native-rebuild checks and implementation are retired together;
  `worker/deno/tests/graft_smoke_6017_test.ts` protects graph retrieval and errors.
- `worker/deno/tests/gitleaks_pr_workflow_5436_test.ts`,
  `worker/deno/tests/gitleaks_template_conformance_test.ts`,
  `worker/deno/tests/workflow_definitions_test.ts` and
  `worker/deno/tests/workflow_setup_prompt_v8_test.ts` replace licensed-action
  expectations with the verified CLI. Full history, range/merge scanning,
  redaction, pins, permissions, milestone coverage and prompt agreement remain.
- `worker/deno/tests/generated_shellcheck_parity_6017_test.ts` and
  `worker/deno/tests/container_provider_variants_6017_test.ts` protect the shared
  scan, native build matrix, fresh-build flags, provider probes and artefacts.
  `worker/deno/tests/container_arm64_build_6016_test.ts` changes fixture step
  boundaries while preserving Node security assertions.
- `worker/deno/tests/codex_output_adapter_1695_test.ts` and
  `worker/deno/tests/gemini_output_adapter_test.ts` retain legacy/error coverage
  and add recorded streams. Gemini's candidate recording qualifies parsing only.
  `worker/deno/tests/dependency_audit_sbom_test.ts` adds Trivy runtime checks;
  `worker/deno/tests/issue_3642_ci_install_pin_test.ts` changes the selected
  cargo-audit version; `worker/deno/tests/toolchain_selfcheck_test.ts` updates
  representative version tokens without claiming new image captures.
- `worker/deno/tests/repo_settings_harden_test.ts`,
  `worker/deno/tests/setup_repo_settings_harden_test.ts` and
  `worker/deno/tests/workflow_sync_actions_test.ts` retire the generated Gitleaks
  Action expectation while retaining hardening/idempotence and a Deno third-party
  control. `worker/deno/tests/workflow_auditor_test.ts` retains its original
  Dependabot-comment false-positive regression.
- Direct installer checks in `worker/deno/tests/container_provider_deepseek_test.ts`
  and `worker/deno/tests/container_provider_set_test.ts` passed all 22 tests.
  The integration task ignored file arguments and started its full list; that
  owned process group was stopped and confirmed gone. The full integration suite
  is not recorded as passed.
- The shared ShellCheck body and generated workflow/prompt restatements were
  checked together; legacy CLI-plus-Action compatibility is explicit in the
  operator documentation. No new standard is introduced by the native pin bump.
  Security checks retain checksum verification, private fixtures, existing path
  guards and credential filtering; no live provider credential was used.

- Final summary checks: `pr-summary-check` reported zero blocked and zero
  unchecked gates; acceptance/review/reproduction gates were not applicable to
  this issue format. Markdown lint passed; Mermaid validated 2,082 files and
  1,641 blocks. All 27 named test paths are tracked.

## Deno regression avoided

- Kept Deno-native validation/tests and introduced no Node build/test tooling or
  package lockfile.

## Merge verification

- [x] Complete intent revalidation and preserve earlier security deliveries.
- [x] Qualify selected native provider payloads, aliases and configuration controls.
- [x] Pass local quality and targeted tests; record native CI versions/image IDs.
- [ ] Complete blocked metadata, OS inventories and Gemini qualification.
- [ ] Exercise deliberately stale Docker cache behaviour.
- [ ] Incorporate #6046 and verify browser parity.
- [ ] Observe required CI on the final head and standard publication/rollout.

Skipped/unverified: Checkov and config integration; full integration suite;
blocked metadata/complete OS inventories; Gemini no-MCP/settings qualification;
standalone Codex host gRPC; TokenEconomizer integration on 2.1.353; deliberately
stale Docker cache; final-head required CI; live accounts, publication and fleet
rollout. Host ShellCheck remains 0.11.0; no manual push or guard bypass occurred.
