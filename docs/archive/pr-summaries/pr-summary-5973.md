## Summary

Give container agent invocations private selected-provider material and CLI
state, independently of GitHub provisioning. Refuse unverifiable isolation,
retain work and preserve trusted rotation/fallback. Preserve and extend the
branch's provisioning and canonical mount safeguards. Closes #5973.

## Spec

### Intent and Rationale

- Host staging alone left every enabled provider and shared CLI state accessible
  inside the worker container. Environment filtering did not remove that
  filesystem access.
- Reuse the existing provisioning, credential namespace and session-data
  helpers; keep the outer worker's enabled providers available for trusted
  orchestration and concurrent Quorum calls.

### Essential Design Decisions

- `prepareProviderInvocation` owns private material/state.
  `runClaudeWithTimeout` requires the boundary for container invocations before
  GitHub provisioning, then applies it to the actual spawn. Retries and provider
  switches return through this entry point. Host-native runs retain their
  existing behaviour.
- Reuse `provisionSubscriptionLogin`, `agentCredentialRootMask`,
  `probeAgentCredentialMask`, `maskedAgentSpawn` and `session_manager.ts`'s
  session-data copier. Nested mount/user namespaces hide provider roots and
  other CLI state; a private PID namespace and verified `/proc` prevent
  worker-root/environment/descriptor aliases. Container and egress restrictions
  remain in place.
- Selected subscription refresh uses projection, a shared lock and
  compare-before-write; Codex account-ID changes are refused. `sessions-v1/`
  indexes bind supported session data to provider, checkout, account authority
  and session ID. Legacy shared histories are retained, not imported wholesale.
  Cleanup deletes only the invocation's temporary directory or its own
  incomplete snapshot; durable session snapshots remain.
- An isolation refusal follows the existing GitHub-mint infrastructure-refusal
  path, with an anchored worker marker ahead of quoted causes, rather than the
  agent-outcome `WORKER_GATE_MARKERS` categories. It gets bounded infrastructure
  rechecks without charging the coding ladder. The selected credential remains
  readable to its agent; this is not a broker.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since
  2026-12-15T19:18:52Z (issue opened) — NOT verified: `THREAT-MODEL.md` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- Classification: **partially superseded**. API inspection of the correct
  `docs/THREAT-MODEL.md` path and its seven recent commits confirmed delivered
  host selection/staging in merged PRs #5988 (`f91221e0`) and #6044
  (`d8e0f027`). Intervening GitHub-authentication and intake changes do not
  contradict the remaining provider boundary. Root `INTENT.md` is absent (API
  404; its recent-commit query was empty). Main remained `684ce0443fd4` when
  rechecked.
- The new security regression ran against untouched `origin/main` production
  code in a disposable checkout: the unrestricted stub launched, so the
  assertion failed. The same test passes with this branch's implementation.
- This container allows a private PID namespace but refuses mounting private
  `/proc`: `unshare: mount /proc failed: Operation not permitted`. Real
  namespace success and deployed runtime enforcement were not checked; the
  optional runtime step is ignored with that reason. Production refuses the
  affected launch.

## Evidence

- Security regression:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5973: a container invocation without GitHub provisioning refuses an unverifiable provider boundary`
  — observed red on `origin/main`, green at head.
- Original trigger closed with no trivial bypass through the changed
  container-agent launch path: provider isolation no longer depends on GitHub
  minting; the configured provider root and shared CLI state are hidden or
  launch is refused. Read-only sources receive the same checks; alternate
  credential mount targets and aliased work/state volumes are rejected.
  Canonical login-file targets are masked separately from provider homes;
  dangling aliases and login hardlinks refuse preparation. A private PID alone
  is insufficient, so the probe also checks that `/proc/self/stat` names the
  namespace's own PID. No error path selects an unrestricted process or restores
  full-pool mounts.
- `worker/deno/tests/agent_credential_mask_5879_test.ts::Issue #5973: a private PID namespace with an inherited worker proc mount is refused`
  was observed red before the proc check and green afterwards. Its unshare
  wrapper removes only `--mount-proc`, reproducing the real tool's observed
  PID/proc mismatch; the optional GitHub-only mask remains the accepted control.
- `worker/deno/tests/provider_invocation_5973_test.ts` exercises production
  preparation with synthetic credentials: runtime plans, each provider,
  concurrent state, provider/account changes, restart, subscription refresh,
  source preservation, cleanup failures and harmless selected-access file
  operations. Its actual namespace/runner operation is explicitly not checked
  when the kernel refuses it.
- `worker/deno/tests/unattended_holiday_completion_5972_test.ts::Issue #5972: provider isolation refusal across retries and fallback retains work and a concurrent invocation`
  checks repeated refusals and a provider change through the real runner.
  `worker/deno/tests/worker_gate_markers_3735_test.ts::Issue #5973: isolation refusal quotes cannot charge the coding ladder or select a different infrastructure cause`
  checks quoted faults and orchestration prefixes.
- Provenance: #5973 — Keep unselected provider credentials outside the agent
  container during launch and recovery (R9); #5972 — Unattended holiday
  completion regression: prove approved batches finish safely without human
  babysitting (closed); #5849 — Verify closed credential-isolation acceptance
  with disposable synthetic-credential tests (open); #5879 — Isolate each LLM
  run with a single-repository GitHub App token and automatic renewal (open).
- Separate gate finding: #6063 — Diagnose parallel-only failure in the default
  reaper tag-read test (open). Neither the failing test nor its reaper
  implementation changes in this diff.
- Backend/CLI change; no visual surface changed. Synthetic evidence uses no live
  credentials or production mutations.

```mermaid
flowchart LR
    Pool[Trusted host pool] --> Stage[Provisioned worker inputs]
    Stage --> Select[Trusted provider and account selection]
    Select --> Private[Private invocation material and CLI state]
    Private --> Verify{Namespace and proc verified}
    Verify -->|yes| Agent[Agent with selected access]
    Verify -->|no| Refuse[Refuse and retain work]
```

## Test Plan

- Added private material, state, refresh, restart and cleanup tests in
  `worker/deno/tests/provider_invocation_5973_test.ts`, using real Codex/Gemini
  login initialisers and auth classifiers. Its canonical-login fixture includes
  dangling aliases, hardlinks and an accepted regular-file control. Its Gemini
  fixture keeps a checkout under `HOME`, with subscription data under `.gemini`.
  Added the runner regression and proc-mount regression cited above; extended
  the existing #5972 unattended harness and worker-marker classifier tests.
- Extended `worker/deno/tests/provider_launch_mounts_5973_test.ts` for duplicate
  staged sources at alternate targets, including read-only mounts and dangling
  aliases; existing enclosing, traversal and symlink cases retain their allowed
  control. Plans now also reject duplicate work/approval/state volume names.
- Preserved the earlier branch's provisioning tests in
  `worker/deno/tests/provider_credential_stage_5973_test.ts`: arbitrary files
  are no longer copied, and login assertions compare projected fields rather
  than duplicate-key-preserving raw JSON. Host originals, selected subscription
  access, pool ranking, relaunch and concurrent-stage cleanup remain covered.
  Existing launch fixtures supply staged sources; no security assertion was
  dropped to permit raw-directory fallback.
- Final targeted `deno task test:unit` sweep: **348 passed, 0 failed, 1 ignored
  test**, across 18 files, including `worker/deno/tests/claude_runner_test.ts`,
  `worker/deno/tests/claude_runner_provider_fallback_4034_test.ts`,
  `worker/deno/tests/claude_relaunch_production_wiring_5973_test.ts`,
  `worker/deno/tests/quorum_orchestrator_test.ts`,
  `worker/deno/tests/session_manager_test.ts` and the changed launch/docs
  fixtures. The real-namespace step is not checked because private `/proc`
  mounting was refused; it is not enforcement evidence. The five-file
  alias/provisioning/refusal sweep also passed all 63 tests before the final
  gate.
- Final `./quality.sh < /dev/null`: **FAILED**. Parallel Deno results: **39,943
  passed, 1 failed, 4 ignored**; serial pass **NOT RUN** after the failure.
  Failure:
  `worker/deno/tests/agent_leftover_reaper_4815_test.ts::reaper - the default tag read is true for a tagged process and false for others (Linux)`
  at line 844, `AssertionError: Values are not equal`, actual `false`, expected
  `true`. An immediate isolated
  `deno task test:unit tests/agent_leftover_reaper_4815_test.ts` passed all 20
  tests. The parallel-only cause remains undiagnosed, tracked in #6063; an
  isolated pass does not make the gate green.
- Gate attempts: the first found the dynamic-regex SAST finding and
  fixture/clock registration failures, which were fixed and passed focused
  checks; the second passed before the final canonical-login/Gemini-home
  corrections; the third produced the reaper failure above. No fourth full gate
  or PR creation was attempted.
- Final gate formatting, lint, type checks, completeness, Markdown/Mermaid,
  Semgrep and gitleaks **passed**. Config integration was **SKIPPED** because
  `.config.json` was unavailable; Checkov was **SKIPPED** because neither the
  pinned binary nor a cached pinned Docker/Podman image was available.
  Source-target validation checked zero targets. The gate is recorded as failed,
  not skipped or passed.
- `deno task pr-summary-check` passed with zero blocked or not-checked gates;
  acceptance-criteria closure, two-axis review and bug reproduction were
  reported not applicable to this issue's headings and labels. No review
  provenance was fabricated.
- New-precondition fixture repairs:
  `worker/deno/tests/gemini_output_adapter_test.ts`,
  `worker/deno/tests/gemini_policy_denials_5524_test.ts`,
  `worker/deno/tests/gemini_session_refusal_5342_test.ts`,
  `worker/deno/tests/gemini_settings_5341_test.ts`,
  `worker/deno/tests/mcp_server_entries_test.ts`,
  `worker/deno/tests/pre_pr_verifier_3395_test.ts` and
  `worker/deno/tests/token_economizer_plugin_wiring_test.ts` now explicitly
  identify their CLI stubs as host-native fixtures. Their existing child-start,
  output, policy/settings and session-refusal assertions remain positive
  controls; no assertions were removed. The separate container regression
  retains the mandatory boundary. New runner tests inject the repository's fake
  clock rather than joining the serial wall-clock manifest.
- Security self-check: no live secrets, new dependency or expanded
  runtime/network permissions; subscription input uses the existing bounded
  projection; state paths/indexes are canonicalised/allowlisted, with negative
  traversal and symlink fixtures. Diagnostics are redacted. Cleanup ownership
  and concurrent refresh use production helpers against temporary stores.

## Merge verification

The latest full quality gate is failed on the unchanged parallel reaper test;
its isolated pass does not resolve #6063. No PR was created and no push was
assigned or performed. CI and operational namespace enforcement on the approved
Docker, Podman and Apple images remain unverified. The synthetic operational
command and evidence distinctions are in `docs/CONTAINMENT.md` under
“Per-invocation provider boundary”. Native host exposure, selected-credential
readability and SIGKILL-orphaned active material remain documented limits.

Skipped/not checked: config integration, Checkov, the final gate's serial suite,
actual runtime success, deployed container enforcement, live provider
authentication and CI. Remaining risk: the parallel gate failure is unresolved
and the selected credential remains readable. No claim of full credential
isolation is made.
