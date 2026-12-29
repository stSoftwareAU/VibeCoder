## Summary

Record Codex 0.180.0 release receipts and limited native ARM64 invocation
qualification. Retain 0.179.0 and its matching companion because required native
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
  Existing regression coverage suffices for this evidence-only increment; no
  production defect was diagnosed and no failing regression is claimed.
- No delegated reviews ran, as explicitly instructed. The issue uses an
  `Acceptance` heading, rather than an acceptance-criteria heading; outstanding
  requirements are recorded below without invented reviewer verdicts.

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
- Provenance: #6268 — Qualify Codex 0.180.0 or newest eligible compatible
  release through existing container refresh; #6235 — Move VibeCoder off Deno;
  #6054 — Refresh verified container and CI toolchains (#6017); #6068 — Use Opus
  5.6 for code reviews and refresh Claude and Codex container pins (#6017); PR
  #6274 — Stop a stuck launcher keeping a macOS host dead.

## Acceptance Criteria

- **missing** — Verify actual non-interactive exec/resume/review invocation
  options used by VibeCoder, explicit model/effort and intended service/approval
  behaviour, structured output/terminal status, progress vs stalled MCP
  operations, cancellation/recovery and failure classification against existing
  fixture/loopback and container integration tests. — reason: external: real
  ARM64 text exchanges and existing regressions ran; candidate MCP task,
  approval/service behaviour and container integration need accessible official
  archives and native builders. See the qualification record for the observed
  subset.
- **missing** — Exercise normal success and failures/unavailable tooling with
  synthetic data and deterministic regressions; run existing container
  qualification and CI, no new blanket gate. — reason: external: native
  AMD64/ARM64 candidate image runs and candidate installer success,
  download-failure and missing-companion probes were unavailable here. The
  existing Container Build workflow must execute on a candidate-pin revision
  with native builders; this documentation revision retains 0.179.0.

## Test Plan

- No tests or expectations changed. Existing
  `worker/deno/tests/agent_provider_codex_test.ts`,
  `worker/deno/tests/codex_output_adapter_1695_test.ts`,
  `worker/deno/tests/codex_role_read_only_guard_4356_test.ts`,
  `worker/deno/tests/codex_safety_refusal_5506_test.ts`,
  `worker/deno/tests/codex_quota_isolation_test.ts`,
  `worker/deno/tests/container_provider_set_test.ts`,
  `worker/deno/tests/container_provider_variants_6017_test.ts`,
  `worker/deno/tests/container_containment_test.ts`,
  `worker/deno/tests/provider_invocation_5973_test.ts` and
  `worker/deno/tests/provider_credential_stage_5973_test.ts`: targeted
  `deno task test:unit` passed, 136 tests and one ignored test. The namespace
  runner probe was ignored because its capability probe failed.
- Existing `worker/deno/tests/agent_progress_test.ts`,
  `worker/deno/tests/agent_progress_call_window_test.ts`,
  `worker/deno/tests/progress_extension_stream_liveness_767_test.ts`,
  `worker/deno/tests/container_manifest_test.ts`,
  `worker/deno/tests/install_tools_test.ts` and
  `worker/deno/tests/container_tools_install_test.ts`: targeted
  `deno task test:unit` passed, 195 tests. Generic installer fixtures cover
  checksum failure and unavailable specs; they do not qualify the real candidate
  provider installer or its missing companion.
- Production Codex installer with a synthetic 0.180.0 manifest: bad checksum,
  missing CLI archive member and null CLI checksum pin each exited 1. The bad
  checksum and missing pin prevented extraction. These are simulated failures,
  not native candidate archive installation; see the recorded receipt.
- `timeout 900 ./quality.sh < /dev/null`: **passed with skipped checks**. Deno
  tests (709.3 seconds), lint, type check, format, completeness, Markdown,
  Mermaid, Semgrep, Gitleaks and the reported worker safety checks passed.
  Config integration and Checkov were skipped; neither is claimed as passed.
- `deno task pr-summary-check --base main` with the saved issue body and labels:
  zero blocked gates and zero not checked. Closure/review/reproduction gates
  were not applicable to this issue's heading and labels. Every named test path
  was verified tracked from the repository root.
- Twinned production rules: none changed. No dependency graph or persistent data
  format changed in this increment. No security control changed.

## Merge verification

- [x] Revalidate current intent and collect candidate release/component
      receipts.
- [x] Run existing focused provider, parser, installer and containment
      regressions, and the local quality gate (with two skips).
- [ ] Native candidate images on AMD64 and ARM64, including Codex provider
      variants.
- [ ] Candidate installer success/download/missing-companion probes and real MCP
      task qualification.
- [ ] Observe required CI on the revision that actually changes candidate pins.

Unverified: skipped config integration and Checkov, GitHub archive bytes, native
candidate images, candidate installer success/download/missing-companion probes,
real MCP task behaviour, live accounts, standalone companion gRPC, publication
and fleet rollout. Pin remains 0.179.0.
