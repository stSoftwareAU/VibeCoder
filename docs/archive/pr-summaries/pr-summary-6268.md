## Summary

Record Codex 0.180.0 release receipts and limited native ARM64 invocation
qualification. Add synthetic installer regressions for both architecture
selections. Retain 0.179.0 and its matching companion because required native
container qualification could not run. Production code and pins are unchanged.

Part of #6268

## Spec

### Intent and Rationale

- The latest stable candidate clears the normal minimum age. Its real ARM64 CLI
  accepts worker-built exec, resume and reviewer-role arguments, but that does
  not establish container compatibility on both architectures.
- Preserve the issue's explicit known-good fallback rather than install an
  incompletely qualified candidate.

### Essential Design Decisions

- Keep GitHub archive metadata, integrity-verified npm execution, deterministic
  fixture tests and native container builds separate. No throughput, live
  account, approval-enforcement or deployment claim follows from the loopback.
- No provider, installer, executor, Rust migration or permanent runner changes.
  Synthetic qualification extends existing regression coverage; no production
  defect was diagnosed and no failing regression is claimed.
- Independent Spec and Standards reviewers inspected the branch diff in the
  completion retry, before the review repair that changed how the installer
  suite isolates its install directory. Their verdicts and the remaining
  qualification gaps are recorded below.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@d69b7e3a374d — since
  2026-12-27T20:23:07Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `codex_executor.ts` is named without a
  directory and is not a file at the root of main, so it was not checked
- Classification: **actionable**. Completed the omitted
  `worker/deno/lib/codex_executor.ts` history API check: no commits since issue
  creation. Root `INTENT.md` is absent locally and its main-branch API returns
  404; its history query is empty. Read commit `7db5851bed4d` and PR #6274:
  SECURITY.md's change concerns disabling the LaunchAgent before containment,
  and does not contradict qualification. The original check was incomplete.
- Read #6235 and merged #6054/#6068: preserve the Rust migration and already
  delivered 0.179.0/toolchain work. Earlier refresh CI is historical evidence,
  not qualification of this candidate. The missing archive summary filenames for
  #6054/#6068 were resolved through their GitHub records.
- Direct GitHub archive access returned HTTP 403; asset API access returned
  Forbidden. No local container runtime or native AMD64 execution was available.

## Evidence

Backend/CLI evidence only; no UI changed.

- [Qualification record](../../audits/codex-qualification-6268.md) and
  [machine-readable release/component receipts](../../audits/codex-qualification-6268.json)
  contain the eight official SHA-256 values, publication time, advisory limits,
  npm SHA-512 verification and architecture distinctions.
- The real npm ARM64 CLI reports 0.180.0; its companion help exits zero. A
  temporary loopback harness called the existing provider seam with a synthetic
  key, cleared environment and scratch workdir. Fresh executor, captured-ID
  resume and fresh reviewer role each exited zero with `turn.completed` and
  `fixture success`; the request retained `fixture-model` and high effort.
  Service tier was absent. No model-selected tool or repository code ran.
- The old effort config is accepted with a deprecation warning; changing it is
  not required for the held production pin.
- The completion retry adds reproducible synthetic Codex installer checks to the
  existing integration manifest. A scratch copy of the production fragment, with
  only `/usr/local/bin` redirected to a temporary directory, runs with a cleared
  environment, private home and temporary directory, exact fixture asset
  routing, and real checksum/extraction/installation tools. Both simulated
  architecture selections pass success and five failure cases; neither selection
  claims native candidate execution.
- Review repair: the suite first isolated `/usr/local/bin` with a user/mount
  namespace. The GitHub runner refuses that, so at `bb1b4d1cb` the CI
  integration job ignored all twelve steps and still reported the test as
  passed. The namespace prerequisite is gone, so there is nothing left for CI to
  refuse.
- Provenance: #6268 — Qualify Codex 0.180.0 or newest eligible compatible
  release through existing container refresh; #6235 — Move VibeCoder off Deno;
  #6054 — Refresh verified container and CI toolchains (#6017); #6068 — Use Opus
  5.6 for code reviews and refresh Claude and Codex container pins (#6017); PR
  #6274 — Stop a stuck launcher keeping a macOS host dead.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Recheck current stable non-prerelease releases, advisory/yank
  status, release dates and all matching architecture/component hashes from
  trusted official release metadata; use newest compatible eligible stable at
  pickup under SECURITY.md's normal minimum-age policy (#5878), at least 0.180.0
  if compatible. If newer version supersedes it, test the same capability
  boundaries. No quarantine bypass except existing verified advisory policy.
  Verify downloads before extraction; keep matching code-mode-host and supported
  architecture pins/installer/provenance in sync. — evidence:
  `docs/audits/codex-qualification-6268.json` — reviewer: partial — reason:
  newest compatible eligible replacement is not established while required
  native candidate archive and container qualification is unavailable
- **partial** — Verify actual non-interactive exec/resume/review invocation
  options used by VibeCoder, explicit model/effort and intended service/approval
  behaviour, structured output/terminal status, progress vs stalled MCP
  operations, cancellation/recovery and failure classification against existing
  fixture/loopback and container integration tests. Preserve provider isolation,
  least-privilege credentials, read-only reviewers, no host execution of
  repository code, current approval and containment policy; do not rely on
  changed upstream defaults or widen access. — evidence:
  `docs/audits/codex-qualification-6268.md` — reviewer: partial — reason:
  candidate MCP, approval enforcement and native container integration remain
  unverified
- **partial** — Exercise normal success and failures/unavailable tooling with
  synthetic data and deterministic regressions; run existing container
  qualification and CI, no new blanket gate. Update manifest, fixtures,
  dependency inventory/docs only where needed. Record what native
  builds/architectures actually verified, not merely checksums or simulated
  output; separate any post-release/live-account evidence per #5971. Do not
  claim compatibility where required qualification could not run; keep
  known-good pin if candidate fails, document precise blocker. No production
  credential/config changes. — evidence:
  `worker/deno/tests/container_provider_codex_6268_test.ts` — reviewer: partial
  — reason: synthetic installer checks added; native candidate builds remain
  unrun, and CI has built only the held 0.179.0 pin
- **met** — Respect #6235 Rust migration and existing provider seam; no new
  runner, permanent service or unrelated refactor. — evidence:
  `git diff
  main...HEAD` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Test subprocess isolation: ambient environment inherited
  instead of cleared with private home and temporary directory — evidence:
  `worker/deno/tests/container_provider_codex_6268_test.ts:19` — reason: fixed
  in this diff
- **violation** — Behavioural fixture fidelity: fake downloads accepted any URL
  instead of dispatching exact candidate component assets — evidence:
  `worker/deno/tests/container_provider_codex_6268_test.ts:108` — reason: fixed
  in this diff
- **violation** — Test fixture cleanup: setup failures could leave temporary
  directories — evidence:
  `worker/deno/tests/container_provider_codex_6268_test.ts:138` — reason: fixed
  in this diff
- **violation** — Meaningful negative assertions: companion download failure
  needed its exact cause and an installed CLI positive control — evidence:
  `worker/deno/tests/container_provider_codex_6268_test.ts:203` — reason: fixed
  in this diff
- **clean** — Independent Standards re-review (before the review repair, when
  the suite used private mounts) checked real installer execution, synthetic
  success and failure assertions, both architecture selections, integration
  registration, Australian English and explicit evidence limits. No production
  pin, runtime or credential changes; no new blanket gate.

## Test Plan

- Existing `worker/deno/tests/agent_provider_codex_test.ts`,
  `worker/deno/tests/codex_output_adapter_1695_test.ts`,
  `worker/deno/tests/codex_role_read_only_guard_4356_test.ts`,
  `worker/deno/tests/codex_safety_refusal_5506_test.ts`,
  `worker/deno/tests/codex_quota_isolation_test.ts`,
  `worker/deno/tests/container_provider_variants_6017_test.ts`,
  `worker/deno/tests/container_containment_test.ts`,
  `worker/deno/tests/provider_invocation_5973_test.ts` and
  `worker/deno/tests/provider_credential_stage_5973_test.ts`, plus
  `worker/deno/tests/ci_container_parity_6017_test.ts`: targeted
  `deno task test:unit` passed in this retry, 177 tests and one ignored test.
  The existing containment namespace probe was ignored because its capability
  probe failed. All retry test commands use stdin from `/dev/null`.
- Existing `worker/deno/tests/agent_progress_test.ts`,
  `worker/deno/tests/agent_progress_call_window_test.ts`,
  `worker/deno/tests/progress_extension_stream_liveness_767_test.ts`,
  `worker/deno/tests/container_manifest_test.ts`: targeted `deno task test:unit`
  passed again, 195 tests.
- The unit runner excludes integration suites. Direct `deno task test` of
  `worker/deno/tests/container_provider_set_test.ts` passed 11 tests; direct
  `deno task test` of `worker/deno/tests/install_tools_test.ts` and
  `worker/deno/tests/container_tools_install_test.ts` passed 16 tests. These
  execute synthetic installation paths, without native candidate images.
- New `worker/deno/tests/container_provider_codex_6268_test.ts`: direct
  `deno task test` passed one test with twelve steps, zero ignored, on a local
  ARM64 Linux host. Removing the CLI `sha256sum -c` from the installer, or
  turning the missing-companion `exit 1` into `exit 0`, each failed the matching
  step on both architectures; the installer was then restored. Deleting that
  `exit 1` outright leaves the suite green, because `install` still fails on the
  absent file under `set -e`. For both simulated AMD64 and ARM64 targets, it
  exercises installation success, CLI download failure, companion download
  failure, missing companion member, CLI checksum mismatch and CLI version
  mismatch. Registered in the existing integration manifest; no new blanket
  gate. These are synthetic shell binaries, not official candidate archives.
- Existing `worker/deno/tests/integration_test_manifest_test.ts`: direct
  `deno task test` passed 12 tests.
- `deno task check:manifests < /dev/null`: passed, 975 tests and one ignored.
- Production Codex installer with a synthetic 0.180.0 manifest: bad checksum,
  missing CLI archive member and null CLI checksum pin each exited 1. The bad
  checksum and missing pin prevented extraction. These are simulated failures,
  not native candidate archive installation; see the recorded receipt.
- Before the review repair, `timeout 1200 ./quality.sh < /dev/null`: **passed
  with skipped checks**. Deno tests (729.0 seconds), lint, type check, format,
  completeness, Markdown, Mermaid, Semgrep, Gitleaks and the reported worker
  safety checks passed. Config integration and Checkov were skipped; neither is
  claimed as passed. It was not rerun for the repair, which changes one
  integration suite (excluded from that gate) and these records; format, lint,
  type check and the suites above were rerun for it.
- Before the review repair, `deno task pr-summary-check --base main` with the
  saved issue body and labels: zero blocked gates and zero not checked.
  Independent two-axis review passed; closure and reproduction gates were not
  applicable to this issue's heading and labels. Every named test path was
  verified from the repository root.
- Twinned production rules: none changed. No dependency graph or persistent data
  format changed in this increment. No security control changed.

## Merge verification

- [x] Revalidate current intent and collect candidate release/component
      receipts.
- [x] Run existing focused provider, parser, installer and containment
      regressions, and the local quality gate (with two skips).
- [x] Add and run reproducible synthetic candidate installer success and failure
      regressions for both architecture selections.
- [ ] Confirm all twelve installer steps execute in the CI integration job on
      the repaired head.
- [ ] Native candidate images on AMD64 and ARM64, including Codex provider
      variants.
- [ ] Native candidate installer probes and real MCP task qualification.
- [ ] Observe required CI on the revision that actually changes candidate pins.

Unverified: skipped config integration and Checkov, GitHub archive bytes, native
candidate images, native candidate installer probes, real MCP task behaviour,
live accounts, standalone companion gRPC, publication and fleet rollout. Pin
remains 0.179.0.
