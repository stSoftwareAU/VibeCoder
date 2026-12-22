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
  other CLI state; the user namespace itself denies the worker's root,
  environment and descriptors through `/proc`, and the probe checks that before
  each launch. Container and egress restrictions
  remain in place.
- Selected subscription refresh uses projection, a shared lock and
  compare-before-write; Codex account-ID changes are refused. `sessions-v1/`
  indexes bind supported session data to provider, checkout, account authority
  and session ID. Legacy shared histories are retained, not imported wholesale.
  Cleanup deletes only the invocation's temporary directory or its own
  incomplete snapshot; durable session snapshots remain.
- A killed run's login refresh is recovered from a worker-only record
  (`logins-v1/`) by the next invocation on that login and by the start-up sweep,
  under the same lock, comparison and account check. The directory is kept when
  the write could not be made.
- The fleet review round's Claude, Codex and DeepSeek spawns use the same
  verified boundary through `prepareVerifiedProviderInvocation`. Its fallback
  chain is unchanged: a refusal ends the round, a missing Codex CLI still skips
  Astra. Codex state sits beside the round's own Codex home so that a refresh
  outlives a killed container.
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
- An earlier revision required a private PID namespace with its own `/proc`.
  Measured on apple-container 1.2.2 with the fleet image, the kernel refuses
  that mount (`mount /proc failed: Operation not permitted`) because the runtime
  masks parts of `/proc`, so every agent launch would have been refused. It was
  replaced by the user-namespace check, which passes there.

## Evidence

- Security regression:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5973: a container invocation without GitHub provisioning refuses an unverifiable provider boundary`
  — observed red on `origin/main` by the earlier run, green at head.
- Original trigger closed with no trivial bypass through the changed
  container-agent launch path: provider isolation no longer depends on GitHub
  minting, and the provider root and shared CLI state are hidden or the launch is
  refused. Read-only sources get the same checks; alternate credential targets
  and aliased work/state volumes are rejected. Canonical login-file targets are
  masked separately; dangling aliases and login hardlinks refuse preparation. No
  error path selects an unrestricted process or restores full-pool mounts.
- `worker/deno/tests/agent_credential_mask_5879_test.ts::Issue #5973: the probe refuses when the worker process is reachable through /proc, and the real namespace denies it`
  uses an `unshare` stub that creates no namespace; the same stub without the
  process check passes, which is the control.
- `worker/deno/tests/provider_invocation_5973_test.ts` exercises production
  preparation with synthetic credentials for each provider: concurrent state,
  provider and account changes, restart, subscription refresh, cleanup faults,
  snapshot replacement and the start-up sweep. Its real-namespace step ran, not
  skipped, on apple-container 1.2.2 inside image `vibe-coder:9add756c021f`: the
  production runner launched a stub agent which kept its selected access and
  could not read the pool, another invocation's state or the worker's `/proc`
  entry.
- Killed-run recovery: the four new tests in
  `worker/deno/tests/provider_invocation_5973_test.ts` failed before the fix (the
  durable login kept the spent token, or the only copy was deleted) and pass
  after it.
- `worker/deno/tests/review_round_boundary_5973_test.ts`: with the boundary
  switched off, the refusal test fails because the CLI is spawned. Its
  real-namespace steps ran, not skipped, on apple-container 1.2.2 inside image
  `vibe-coder:740e94057109` with 89 tests passing across the boundary suites.
- By hand on the same runtime, with the log directory mounted from the host and
  synthetic logins: a round fell from a usage-limited stub Claude to a stub Codex
  that refreshed its login, and the container was killed. The next container's
  round wrote the refresh back and its Codex received it. The real `claude` and
  `codex` CLIs also started inside the boundary there.
- By hand in the earlier image, inside and outside the boundary: `claude`,
  `codex`, `gh`, `cargo` and `deno` started, a git commit succeeded, a
  group-shared file was written, and headless Chromium rendered a page with and
  without its own sandbox. No live credential was used.
- Unattended coverage (#5972) extends
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts`: repeated
  refusals and a provider change keep the work and a concurrent invocation.
- Provenance: #5973 — Keep unselected provider credentials outside the agent
  container during launch and recovery (R9); #5972 — Unattended holiday
  completion regression: prove approved batches finish safely without human
  babysitting (closed); #5849 — Verify closed credential-isolation acceptance
  with disposable synthetic-credential tests (open); #5879 — Isolate each LLM
  run with a single-repository GitHub App token and automatic renewal (open).
- Backend/CLI change; no visual surface changed.

```mermaid
flowchart LR
    Pool[Trusted host pool] --> Stage[Provisioned worker inputs]
    Stage --> Select[Trusted provider and account selection]
    Select --> Private[Private invocation material and CLI state]
    Private --> Verify{Masks and worker process check pass}
    Verify -->|yes| Agent[Agent with selected access]
    Verify -->|no| Refuse[Refuse and retain work]
```

## Test Plan

- `deno task test:unit` over the changed unit test files plus the runner,
  session-manager, housekeeping and credential-spawn suites, inside the fleet
  image on Linux: passed. The failures the earlier pre-push gate named in the
  Gemini suites came from fixtures that claimed to run in the container image
  without a boundary; they are now marked as host fixtures and keep every
  assertion.
- `worker/deno/tests/stream_compaction_test.ts`: a container run's compaction is
  measured on its private snapshot; a host run ignores snapshots.
- The real-container containment suite and the wide unit run are left to CI.

## Merge verification

- Docker and Podman were not measured. Docker's default seccomp profile is
  documented to refuse `unshare` to a container without capabilities. Where the
  runtime refuses user namespaces, every agent launch on that host is refused, as
  the issue requires; this change does not widen the profile.
- A `sudo -u agent` command typed by the coding agent fails inside the boundary.
  The worker's own drop to `agent` for quality gates is outside it and unchanged.
- The selected credential stays readable by its own agent, native host runs keep
  their earlier exposure, and no live provider login was exercised.
