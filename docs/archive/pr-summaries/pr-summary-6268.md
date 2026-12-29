## Summary

Raise Codex and its matching code-mode host from 0.179.0 to 0.180.0, with the
worker changes the qualification showed were needed:

- Remote feature gates, which 0.180.0 turned on by default, stay off for
  `codex exec` and the App Server quota call.
- A resume of a thread that is gone is now recognised as a refused session, so
  the run retries once without it instead of failing.
- CI drives the installed CLI through the worker's own adapter, offline, on
  AMD64 and ARM64, as one step in the existing `provider-variants` job.

The native image builds and that probe run in this PR's CI and had not run when
this was written.

Part of #6268

## Spec

### Intent and Rationale

- #6324 held 0.179.0 because no native image can be built on the worker host.
  CI builds every provider natively on both architectures behind the one
  required check, so the pin cannot merge unless both build and pass the probe.
- The probe calls the worker's own argument builder, child environment, decoder
  and classifier, so it fails when either the CLI or the adapter drifts.

### Essential Design Decisions

- `CODEX_REMOTE_GATES_OFF` in `codex_env.ts` is the one owner of the gate
  override; `codex_executor.ts` and `codex_quota.ts` both spread it.
- `-c model_reasoning_effort` stays although 0.180.0 warns that it is deprecated:
  0.179.0 has no `--effort`, and hosts update their image separately.
- The lost-thread text lives only in `detectInvalidSessionId`, which the runner's
  retry already reads; the Codex adapter calls it. The adapter's broader
  `INVALID_SESSION_RE` is unchanged.
- The probe extends the existing job. No new gate, runner, service or
  permission, and no change to the installer.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@42e02b1aad8e — since
  2026-12-27T20:23:07Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `codex_executor.ts` is named without a
  directory and is not a file at the root of main, so it was not checked
- Classification: **actionable**. The omitted check was done by hand:
  `worker/deno/lib/codex_executor.ts` has no commit on main since the issue
  opened, and there is no root `INTENT.md`. The overlapping change, #6274, edits
  `SECURITY.md` about disabling the LaunchAgent and does not conflict.
- With remote gates on, three runs behind a refusing proxy made 30 connection
  attempts to `ab.chatgpt.com`; with them off, 6, as on 0.179.0. That host was
  already on the egress allow-list.
- GitHub archive downloads return HTTP 403 from the worker host, so local runs
  used the npm ARM64 build after its SHA-512 matched the registry.

## Evidence

Backend and CLI only; no UI changed.

- [Qualification record](../../audits/codex-qualification-6268.md) and
  [release receipts](../../audits/codex-qualification-6268.json): release date,
  advisories, all eight hashes, the 0.179.0 comparison and what ran where.
- `.github/scripts/codex-provider-smoke.ts` against the real 0.180.0 ARM64 CLI
  in an empty network namespace: exit 0, "codex provider: run, resume, reviewer,
  MCP, cancel, quota and failures verified".
- The same probe failed before the worker changes: "statsig_gates is true,
  expected false"; then, with that check bypassed, "lost session: task-failure".
  With the override removed from the quota call it failed on
  `"name":"statsig_gates"` … `"enabled":true`.
- Provenance: #6268 — Qualify Codex 0.180.0 or newest eligible compatible
  release through existing container refresh; #6324 — the same title, the
  earlier increment; #6235 — Move VibeCoder off Deno; #6274 — Stop a stuck
  launcher keeping a macOS host dead; #6017 — Refresh every VibeCoder container
  tool and provider to the current eligible upstream release; #5878 — Security
  fixes skip the 24h dependency quarantine; only routine bumps wait.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Recheck current stable non-prerelease releases, advisory/yank status, release dates and all matching architecture/component hashes from trusted official release metadata; use newest compatible eligible stable at pickup under SECURITY.md's normal minimum-age policy (#5878), at least 0.180.0 if compatible. If newer version supersedes it, test the same capability boundaries. No quarantine bypass except existing verified advisory policy. Verify downloads before extraction; keep matching code-mode-host and supported architecture pins/installer/provenance in sync. — evidence: `docs/audits/codex-qualification-6268.json`, `container/tools.json`, `container/providers/codex.sh` — reviewer: met
- **partial** — Verify actual non-interactive exec/resume/review invocation options used by VibeCoder, explicit model/effort and intended service/approval behaviour, structured output/terminal status, progress vs stalled MCP operations, cancellation/recovery and failure classification against existing fixture/loopback and container integration tests. Preserve provider isolation, least-privilege credentials, read-only reviewers, no host execution of repository code, current approval and containment policy; do not rely on changed upstream defaults or widen access. — evidence: `.github/scripts/codex-provider-smoke.ts`, `worker/deno/tests/codex_quota_isolation_test.ts` — reviewer: partial — reason: CI not yet verified — remaining: merge-verification-only
- **partial** — Exercise normal success and failures/unavailable tooling with synthetic data and deterministic regressions; run existing container qualification and CI, no new blanket gate. Update manifest, fixtures, dependency inventory/docs only where needed. Record what native builds/architectures actually verified, not merely checksums or simulated output; separate any post-release/live-account evidence per #5971. Do not claim compatibility where required qualification could not run; keep known-good pin if candidate fails, document precise blocker. No production credential/config changes. — evidence: `docs/audits/codex-qualification-6268.md`, `worker/deno/tests/codex_session_refusal_6268_test.ts` — reviewer: partial — reason: CI not yet verified — remaining: merge-verification-only
- **met** — Respect #6235 Rust migration and existing provider seam; no new runner, permanent service or unrelated refactor. — evidence: `worker/deno/lib/codex_env.ts`, `.github/workflows/container-build.yml` — reviewer: met

The Spec reviewer read the diff before the quota-call fix. It named that call as
the second criterion's one code gap; it is fixed here and the reviewer was not
run again.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Docs said every worker call turns remote gates off, but the quota call did not — evidence: `worker/deno/lib/codex_quota.ts` — reason: fixed in this diff, with a test and a probe check
- **violation** — The session-retry warning told a Codex operator that `--session-id/--resume` was dropped, flags Codex is never sent — evidence: `worker/deno/lib/claude_runner.ts` — reason: fixed in this diff, now "without the saved session"
- **violation** — A comment claimed one owner for all refused-session text — evidence: `worker/deno/lib/codex_output_adapter.ts` — reason: fixed in this diff
- **violation** — The session detector's doc comment did not name Codex — evidence: `worker/deno/lib/claude_executor.ts` — reason: fixed in this diff
- **violation** — This summary still described #6324 — evidence: `docs/archive/pr-summaries/pr-summary-6268.md` — reason: fixed in this diff, replaced
- **violation** — The probe dropped the cause of a failed `features list` — evidence: `.github/scripts/codex-provider-smoke.ts` — reason: fixed in this diff
- **violation** — The image filter missed modules the probe exercises — evidence: `.github/scripts/detect-image-changes.sh` — reason: fixed in this diff for `codex_quota.ts` and `review_round_guard.ts`; `claude_executor.ts` and `agent_progress.ts` stay out because unit tests cover their part from recorded CLI output
- **clean** — Workflow validation, no weakened assertions, no dummy or "how" tests, shell portability, regex safety, commit safety

## Test Plan

New tests:

- `worker/deno/tests/codex_session_refusal_6268_test.ts`: the recorded refusal
  is detected, look-alikes are not, and a refused resume runs once more without
  the session, exits 0 and logs one warning naming Codex.
- `worker/deno/tests/codex_output_adapter_1695_test.ts`: a recorded MCP task
  stream decodes to its answer; the lost thread is `invalid-session`; another
  rollout failure is not.
- `worker/deno/tests/agent_progress_test.ts`: an MCP task stays in flight across
  its progress updates. It pins behaviour that was already right.

Edited expectations, with what they still protect:

- `worker/deno/tests/agent_provider_codex_test.ts`,
  `worker/deno/tests/agent_provider_routing_seam_test.ts` and
  `worker/deno/tests/token_economizer_off_spawn_test.ts`: the exact argument
  lists gain only the gate override.
- `worker/deno/tests/codex_phase_routing_test.ts`: "no `-c` at all" became "the
  only `-c` value is the gate override", so an effort flag still fails it.
- `worker/deno/tests/codex_role_read_only_guard_4356_test.ts`: also asserts the
  override for each role, fresh and resumed.
- `worker/deno/tests/codex_quota_isolation_test.ts`: also asserts the quota
  call's exact arguments.
- `worker/deno/tests/claude_runner_invalid_session_id_204_test.ts`: the warning's
  new wording; its other assertions are unchanged.
- `worker/deno/tests/container_provider_variants_6017_test.ts`: the Gemini step
  check now runs for Codex too, with the same mutations.
- `worker/deno/tests/container_image_change_filter_test.ts`: seven Codex paths
  must trigger an image build.

Results:

- Before the production edits the new worker tests, the CI step test and the
  image filter test failed for the expected reason; they pass now.
- After the last code edit: 18 touched and related unit files, 210 passed; the
  image filter suite, 13 passed.
- On the final code: the runner, Codex, Gemini, provider and progress unit suites,
  864 passed, 0 failed; `deno lint`, `deno fmt --check` and `deno check` clean.
- `timeout 1500 ./quality.sh < /dev/null` did **not** complete. It hit the
  25-minute limit after the static, completeness, Markdown, Mermaid, Semgrep and
  Gitleaks steps passed; config integration and Checkov were skipped, and its
  Deno steps had not reported. The full unit suite is left to CI.

<!-- vibe-quality-gate-skipped reason="gate hit its 1500s limit before the Deno steps reported; too little run budget left to repeat it" -->

Session-refusal callers: Claude and Gemini share the detector and the warning.
The added text is Codex's own, and their existing cases still pass.

## Merge verification

- [ ] `provider-variants` builds the 0.180.0 image and passes the Codex probe on
      AMD64.
- [ ] The same on ARM64.
- [ ] The remaining required checks and code review.

Not checked: the Docker wrapper `codex-provider-smoke.sh` in a built image, any
native AMD64 or macOS run, the GitHub archive bytes, live accounts and real
models, a quota read with a signed-in account, and the code-mode host beyond
`--help`.
