# PR Summary — Issue #5879

## Summary

This increment makes the worker react to a 401 that the agent's `gh` sees, not
only one that git sees. Before this change, only git's credential `erase`
touched the run's `gh-token-rejected` marker. A `gh` call that GitHub refused
gave no signal, so a revoked per-run token waited for the 5-minute check.

- **Shim.** When the run's token pair is provisioned,
  `worker/deno/lib/gh_guard_shim.ts` runs the real `gh` as a child for a call
  the guard allows. When `gh` exits non-zero, the shim touches the marker and
  exits with `gh`'s own status. `gh` exits 1 on HTTP 401, as it does on other
  failures, so the shim does not read its output. The worker's existing
  15-second marker check runs the read-only probe, and only the probe's 401
  mints replacements. The agent's call is not retried. A shim with no marker
  still uses `exec`, as before.
- **Docs.** `docs/THREAT-MODEL.md` R11, `docs/CONTAINMENT.md` and `SECURITY.md`
  no longer say a `gh` call waits for the 5-minute check. They say an allowed
  `gh` call that fails touches the marker, and they give its probe cost. The doc
  comments in `gh_guard_shim.ts` and `agent_run_credential.ts` say the same.
- **Unit gate.** `worker/deno/lib/parallel_unsafe_test_manifest.ts` moves three
  real-clock suites to the serial pass, because they crossed the unit time
  budget in the worker's pre-push gate (see Acceptance Criteria, `unrequested`).

Earlier increments for this issue are already merged. The agent still runs as
the worker's uid, no container was started on any runtime, no test runs the
whole chain from a shim-touched marker to a replacement pair, and the
default-branch rule is applied by an operator, so this PR is Part of #5879.

## Spec

### Intent and Rationale

- `gh` uses one exit code (1) for a 401 and for most other failures. The
  observed outputs were `gh: Bad credentials (HTTP 401)` for `gh api` and
  `HTTP 401: Bad credentials (https://api.github.com/graphql)` for
  `gh issue view`. So the shim treats any non-zero exit as a hint, and the probe
  decides. Capturing stderr would mean piping an interactive tool's output
  through the security wrapper.

### Essential Design Decisions

- The marker is a hint, not authority. Any failing allowed `gh` call can prompt
  a read-only probe, and the probe runs at most once per 15-second interval.
  That is the same cap that already applies to an agent touching the marker
  itself.
- Without a marker, the shim keeps `exec`, so runs that have no token pair
  behave as before.
- The marker write keeps the `erase` path's form,
  `{ : > marker; } 2>/dev/null || true`. If the write fails (for example the
  directory was removed at stop), the worker's 5-minute check still finds the
  refused token.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@9e425f9ae6d4 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. PRs #5933, #5937 and #5938 already deliver most of the issue.
  This run implements the remaining part named in the previous summary's 401
  limit. The worker's check was unverified, and `hosts.yml` lives under
  `GH_CONFIG_DIR`, so this run did not check it either.
- The exit code 1 on a 401 was observed with real `gh` and a synthetic invalid
  token, against `api.github.com`.

## Evidence

Backend and shell change; no UI file is touched.

```mermaid
sequenceDiagram
    participant A as Agent
    participant S as gh guard shim
    participant G as real gh
    participant W as Worker (15 s marker check)
    A->>S: gh issue view ...
    S->>G: run as a child (guard allowed)
    G-->>S: exit 1 (HTTP 401)
    S->>S: touch gh-token-rejected
    S-->>A: exit 1 (not retried)
    W->>W: marker found, run read-only probe
    W->>W: probe 401, so mint and verify a new pair and rewrite the files
```

- **Security-fix regression test:**
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)`.
  It was run against the base shim
  (`git show HEAD:worker/deno/lib/gh_guard_shim.ts` in place, before the commit)
  and failed with
  `AssertionError: Values are not equal: the marker must appear`. It passes at
  the head.
- **Original trigger closed:** at the base, a refused `gh` call ran through
  `exec`, so nothing could touch the marker. At the head, every call the guard
  allows runs the real `gh` as a child, and any non-zero exit touches the marker
  before the shim exits. One route bypasses the shim: a call to the real `gh` by
  absolute path. It is documented in R11 and is not a widening, because that
  call carries only the stale environment token.
- Remaining risk: the shim is now the parent of `gh`. A SIGTERM sent to the
  shim's process ID alone ends the shim and leaves `gh` running. The agent
  leftover reaper (spawn tag, Issue #4815) covers processes that outlive the
  agent. No test covers this case.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — "agent cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: missing —
  reason: the test checks only the environment, file modes and that no App key
  is mounted, but the agent runs as the worker's uid, so the staged `hosts.yml`
  and the App private key are still readable from disk (R11). Closing it needs
  the agent to run under the separate `agent` account, which this increment does
  not do.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::verifyRunToken accepts a token scoped to exactly the requested repository, ignoring case, and refuses another`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter asks for exactly the repository and the capped permissions`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::verifyRunToken refuses a permission granted above its ceiling level`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::capRolePermissions keeps names in both maps at the lower level`
  and
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts::verifyRunToken refuses a write token that reports no repository ID (Issue #5879)`
  — reviewer: met — reason: no test makes GitHub grant a read token write
  permission and checks it is refused.
- **met** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
  — reviewer: met — reason: fixture evidence only, with two repositories on a
  fake GitHub.
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met — reason: fixture evidence only. The `gh` behind the shim is a
  curl stub, and GitHub's workflow rule is a pre-receive hook.
- **met** — "demonstrate other-repository writes rejected by GitHub authority
  using disposable authorised test repos where available (fixture tests
  otherwise, report unverified live evidence honestly)" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`,
  and R11 in `docs/THREAT-MODEL.md` ("Live verification against disposable
  GitHub repositories was not done"), `docs/CONTAINMENT.md` and `SECURITY.md` —
  reviewer: met — reason: the criterion's fixture fallback. No disposable
  repositories were available, and the docs say so.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token pair across two expirations, same repository and role`
  — reviewer: met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::a wider token at refresh is never written, the old pair stays, and the wider pair is revoked`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::concurrent credentials: stopping one revokes only its pair and leaves the other's files intact`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending`
  and
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)`
  — reviewer: met — reason: duplicate writes are checked only through commit
  subjects. No test asserts the real `gh` ran exactly once.
- **partial** — "Existing supported container runtimes and providers continue to
  function" — evidence: `worker/deno/tests/credential_isolation_5849_test.ts`
  (launch plans for apple-container, docker and podman across every provider) —
  reviewer: partial — reason: external: no container runtime (docker or podman)
  is installed on this host, so no container was started and per-run token
  provisioning was not run on any runtime. A host with each runtime must run one
  agent launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md`, `SECURITY.md`,
  `worker/deno/tests/agent_write_ceiling_5879_docs_test.ts::docs/THREAT-MODEL.md R11 names every discussion phase and no multi-word identifier that keeps the issue-role ceiling (Issue #5879)`
  and
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)`
  — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence:
  `worker/deno/lib/gh_guard_shim.ts` (about 15 changed lines, with doc comments
  and tests, no new switch and no manual step) — reviewer: met
- **partial** — "handle expiration/401 with a bounded safe retry where
  appropriate" — evidence:
  `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts::a rejected marker makes the credential probe at once, and a 401 replaces the pair well before the 5-minute probe (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::transient refresh failure is retried after the first delay and then succeeds`
  and
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)`
  — reviewer: met at unit level, partial end to end — reason: each step is
  tested on its own, but no test runs the whole chain from a marker touched by
  the shim to a replacement pair. The transport fixture's `startRun` passes no
  `rejectedMarkerFile`, and its stub `gh` exits 0 on a 401. Production wires the
  marker in `worker/deno/lib/claude_runner.ts`.
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the cited facts hold: the VibeCoder ruleset requires a pull request with no bypass actors, and no agent token ceiling grants administration (Issue #5879)`
  — reviewer: partial — reason: external: GitHub's `pull_request` rule is
  applied through `repo-settings-harden --apply` with an admin token, and the
  worker does not check the branch's rules at launch. The transport fixture lets
  the write token push straight to `main`.
- **unrequested** — three real-clock suites
  (`claude_runner_guest_memory_floor_grace_5634`,
  `execute_phase_guest_memory_floor_4815` and `standalone_turn_limit_3701`)
  moved to the serial pass in `worker/deno/lib/parallel_unsafe_test_manifest.ts`
  — reviewer: unrequested — reason: the previous attempt's pre-push gate failed
  `deno task test:unit` on the unit time budget, which fails the run. The worker
  cannot raise this PR unless that gate passes.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: the docs said "any failing
  `gh` call through the shim" touches the marker, but a call the guard refuses
  and the shim's own 126 exits never run the real `gh` — evidence:
  `docs/THREAT-MODEL.md:269`, `docs/CONTAINMENT.md:290`, `SECURITY.md:2145` —
  reason: fixed in this diff. Each file now names only an allowed call whose
  real `gh` fails.
- **clean** — named tests exist; the fake `gh` returns the status each test
  sets; no workflow change. Review-enforced rules checked: dummy and "how"
  tests, a test must be able to fail on the wrong input, every outcome of a
  branch you add needs a test, a new test must go red without its change, a code
  change owes a docs change, and check where you insert. Also checked: temp
  directories are per test, the shell uses bash 3.2 builtins only, and the text
  is in Australian English. No existing test expectation was edited. The
  reviewer's optional notes were the manifest entries, the marker write that
  discards its own error (it copies the `erase` path), and the synthetic
  `REFUSED_STDERR` text, which is only checked for passing through.

## Test Plan

- Added to `worker/deno/tests/gh_guard_shim_test.ts`:
  - `gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)`.
    Red against the base shim, green at the head.
  - `gh-guard-shim - a gh call through the shim that fails with another status (exit 4) keeps that status and touches the rejected marker (Issue #5879)`.
    Red against the base shim, green at the head.
  - `gh-guard-shim - a gh call through the shim that succeeds passes its output through and leaves the rejected marker alone (Issue #5879 control)`
  - `gh-guard-shim - a shim built without a rejected marker runs a failing gh with its status and creates no marker (Issue #5879 control)`
  - `gh-guard-shim - a rejected marker whose directory is gone (after stop) leaves gh's exit status and adds no shim stderr (Issue #5879)`
- No existing test was edited. The manifest change only moves three suites to
  the serial pass; their assertions are unchanged.
- `deno test -A tests/gh_guard_shim_test.ts tests/agent_run_credential_rejected_marker_5879_test.ts`
  from `worker/deno`: 59 passed, 0 failed.
- Every test file the Acceptance Criteria cite (credential, repository ID,
  transport, probe, rejected marker, shim, credential isolation and the two
  `5879` docs tests), from `worker/deno` with stdin from `/dev/null`: 123
  passed, 0 failed.
- Docs tests (`containment_docs`, `threat_model_docs`, `doc_prose_claims`, the
  three `5879` docs tests and `system_behaviour_claims_3072`): 47 passed, 0
  failed.
- `./quality.sh < /dev/null` on the final code:
  `Result: PASSED (with skipped
  checks)`. The skipped checks were config
  integration and checkov.

Not checked:

- No live GitHub run.
- No container start on any runtime.
- The orphaned-`gh` case when only the shim's process ID is signalled.
