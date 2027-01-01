## Summary

On a `github_app_required` ("managed") host the worker, its agents and its
launchers now use short-lived GitHub App tokens capped to one role and a named
set of repositories, or nothing. Tokens renew themselves with bounded retry,
failures are logged with their cause and recorded per scope, and a readiness
check runs at start-up and from the command line. Hosts that do not set the key
behave as before.

Part of #6566

## Spec

### Intent and Rationale

- Builds on #5861 and #5879: the same App, mint and agent-credential code, with
  one managed path and no fallback beside it.
- Managed mode is opt-in per host, so a fleet can move one host at a time and
  agents already running keep the tokens they hold.
- Administration is never requested above read, and never for an agent.

### Essential Design Decisions

- On a managed host the agent's read token covers the target and its declared
  internal dependencies. This narrows the installation-wide read token chosen on
  10 December in #5879, because this later issue asks for justified read access.
  Unmanaged hosts keep the wider token.
- Launches that need no GitHub (health probes, compaction, summaries, clarity)
  get no credential. Any other managed launch without a target is refused.
- A transient readiness fault is a warning, because the mint has already worked.
  A permanent one skips the cycle and logs `GITHUB_APP_NOT_READY`.
- `loop.sh` and `loop.ps1` update the worker's public checkout anonymously on a
  managed host, and skip the pull with a message while a stored git login would
  be sent. A private fork's pull fails with a message each cycle.

### Undiscoverable Facts

- `Intent revalidation: clear — reviewed main@540161751d46 — since 2027-01-01T07:25:41Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue`.
  Classification: **actionable**.
- An early run of a new test deleted this container's staged `gh` login, because
  the test process inherited `GH_CONFIG_DIR`. The tests now override it, and the
  code deletes a staged login only when its mounted source exists.

## Evidence

Backend only, so there is no screenshot.

```mermaid
flowchart TD
    C["github_app_required"] --> P["Remove ambient gh login, tokens, SSH"]
    P --> R{"Readiness"}
    R -- permanent fault --> X["Skip the cycle, log the cause"]
    R -- ready --> M["Mint a token for one role and scope"]
    M -- transient --> T["3 attempts, cool down,<br/>use the held token until expiry"]
    M -- permanent --> X
    M -- verified --> U["Worker gh and git, agents, babysitter"]
```

- **Full gate:** `./quality.sh` ran once and **failed** in the parallel test
  pass: 42044 passed, 3 failed. Two were a missing manifest entry for the new
  loop suite, now fixed. The third,
  `worker/deno/tests/container_restart_program_6580_test.ts`, is not touched by
  this change and is tracked by #6603. All other checks passed, or were skipped
  by the gate (config integration, checkov, release-tag ruleset).
- **After the gate** more review findings were fixed. The whole gate was not run
  again. The serial pass, which the gate had not reached, gave 1100 passed, 0
  failed, 2 ignored. The changed suites together gave 455 passed, 0 failed. The
  last edits, which keep stored git logins out, gave 29 and 16 passed, 0 failed.
- Issue numbers cited as provenance:
  - #5861: GitHub App identity for the worker
  - #5879: run-scoped agent credentials
  - #6570: `./run.sh upgrade` cannot mint an App token on a managed host
  - #6571: setup's `gh` calls use the ambient login
  - #6603: the `container_restart_program_6580` test failure

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Deterministic tests cover successful issuance/renewal, transient failure, permanent failure, and scope restriction, using mocked providers/fixtures rather than probing production. — evidence: `worker/deno/tests/managed_credential_6566_test.ts`, `worker/deno/tests/agent_managed_credential_6566_test.ts` — reviewer: met
- **met** — Normal PR, scheduled maintenance and deployment flows remain automatic; no routine manual initiation or human gate is added. — evidence: `worker/deno/lib/managed_credential.ts` renews and recovers by itself; `worker/deno/tests/assess_clarity_managed_6566_test.ts` — reviewer: met
- **partial** — Managed mode cannot pick an ambient credential when a scoped credential is missing; the failure is visible and does not leave a job falsely green. — evidence: `worker/deno/tests/managed_environment_6566_test.ts`, `worker/deno/tests/loop_managed_pull_6566_test.ts` — reviewer: partial — reason: the worker's own git still sends a login held in a remote URL, or in an HTTP header scoped to one owner or repository path. Other headers, `~/.netrc`, SSH, helpers and tokens are closed
- **partial** — Document the minimal configuration contract, recovery behaviour and migration semantics without secret values. Update existing security guidance and tests; close this issue when the code merges. Owner of next step: VibeCoder fleet. — evidence: `docs/GITHUB-APP-IDENTITY.md`, `SECURITY.md`, `docs/THREAT-MODEL.md` — reviewer: partial — reason: the page claimed every inherited header was cleared. It now names the gap above; the reviewer has not read that correction

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

Two rounds. Every finding was fixed in this diff:

- **violation** — swallowed token revokes in `managed_credential.ts` — evidence: `worker/deno/lib/managed_credential.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — refusal body read twice, so a rate limit read as permanent — evidence: `worker/deno/lib/agent_run_credential.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — `check-auth` could fail with no cause — evidence: `worker/deno/commands/github_app_auth.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — token-width rule and token-variable list written more than once — evidence: `worker/deno/lib/agent_run_credential.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — changed call sites without tests (repair runs, clarity command) — evidence: `worker/deno/tests/failure_detection_repair_test.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — bare truthy assertions, and a real-time sleep in the babysitter test — evidence: `worker/deno/tests/fleet_babysitter_app_test.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — preflight code missing from two docs, and an overstated control in the identity page — evidence: `docs/TROUBLESHOOTING.md` — reviewer: violation — reason: fixed in this diff
- **violation** — comments separated from their items — evidence: `worker/deno/lib/run_worker.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — unredacted babysitter renewal error — evidence: `worker/deno/lib/fleet_babysitter_app.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — OAuth wording shown for an App host, and App wording untested — evidence: `worker/deno/lib/token_scope_fleet_bound.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — test-only export `resetManagedCredentials` — evidence: `worker/deno/lib/managed_credential.ts` — reviewer: violation — reason: fixed in this diff
- **violation** — loop suite missing from the integration manifest — evidence: `worker/deno/lib/integration_test_manifest.ts` — reviewer: violation — reason: fixed in this diff

The fixes made after the second round were not reviewed for standards again.

## Test Plan

Rule owners: token width is `findTokenWidening`, failure class is
`isTransientGitHubFailure`, and the ambient token list is
`GITHUB_TOKEN_ENV_VARS`. Every caller uses them.

New suites, all with fake GitHub replies, synthetic keys and injected clocks:

- `worker/deno/tests/managed_credential_6566_test.ts`: issuance, renewal,
  transient and permanent failure, scope restriction.
- `worker/deno/tests/managed_credential_health_6566_test.ts`: streaks, alerts
  and recovery per scope.
- `worker/deno/tests/managed_credential_readiness_6566_test.ts`: readiness, the
  command, and the cause reaching the worker log.
- `worker/deno/tests/managed_environment_6566_test.ts`: no ambient login, SSH or
  token, unusable managed configs, and the staged login.
- `worker/deno/tests/agent_managed_credential_6566_test.ts` and
  `worker/deno/tests/agent_read_scope_6566_test.ts`: agent tokens.
- `worker/deno/tests/assess_clarity_managed_6566_test.ts`,
  `worker/deno/tests/workflow_scope_app_6566_test.ts` and
  `worker/deno/tests/loop_managed_pull_6566_test.ts`.

Existing tests edited:

- `worker/deno/tests/github_app_required_5861_test.ts`: the refused-mint test
  calls the managed function with its assertions kept, and the expected managed
  environment gains the private `GH_CONFIG_DIR`, refused SSH and git settings.
- The #5849, #5879 and #5972 credential suites pass `managed: false`, now a
  required argument. Their assertions are unchanged.
- `worker/deno/tests/run_worker_test.ts`, `worker/deno/tests/fleet_babysitter_app_test.ts`,
  `worker/deno/tests/token_scope_refusal_bound_2689_test.ts` and the other edited
  suites gain managed cases or stubs for new required dependencies.

State set and cleared: a scope's failing health record is cleared by that
scope's next successful mint, and entries idle for 24 hours are dropped.

State deleted: only the container's staged `hosts.yml`, and only when its
mounted source exists. Otherwise start-up fails and the file is kept.

Guards kept: agent launches keep the credential mask, the `gh` guard shim, the
write allowlist and token revocation. Unmanaged launches are unchanged.

Persisted data: the health record is a new file, so there is no old shape.

Not checked, and remaining risk:

- Nothing ran against a real App installation. The identity page lists what to
  confirm on a disposable repository first.
- No test fails if `run_core_production_deps.ts` stops passing the repository to
  a repair run.
- The loop changes ran on Linux only, not on macOS, Windows or PowerShell 5.1.
- The header and remote URL gap in criterion 3 remains. Native hosts without user namespaces cannot hide the App key from
  an agent. Both are in the page's known limits, with #6570 and #6571.
- `deno.lock` and the workflow files are unchanged.
