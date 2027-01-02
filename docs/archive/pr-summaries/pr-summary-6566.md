## Summary

On a `github_app_required` ("managed") host the worker, its agents and its
launchers now use short-lived GitHub App tokens capped to one role and a named
set of repositories, or nothing. Tokens renew themselves with bounded retry,
failures are logged with their cause and recorded per scope, and a readiness
check runs at start-up and from the command line. Hosts that do not set the key
keep their existing credentials.

Closes #6566

## Spec

### Intent and Rationale

- Builds on #5861 and #5879: the same App, mint and agent-credential code, with
  one managed path and no fallback beside it.
- Managed mode is opt-in per host, so a fleet can move one host at a time and
  agents already running keep the tokens they hold.
- Administration is never requested above read, and never for an agent.

### Essential Design Decisions

- On a managed host the agent's read token covers the target and its declared
  internal dependencies. This narrows the installation-wide read token chosen in
  #5879, because this later issue asks for justified read access. Unmanaged
  hosts keep the wider token.
- A login in git configuration cannot stand in for the App. Helpers, askpass
  and HTTP headers are cleared, SSH is refused, and a GitHub login in a git URL
  refuses the call and names the config key. Managed agents' git gets the same.
- The `review-round` and `babysitter-repair` containers hold no App settings.
  They use only the App installation token their launcher hands them.
- A transient readiness fault is a warning, because the mint has already worked.
  A permanent one skips the cycle and logs `GITHUB_APP_NOT_READY`.

### Undiscoverable Facts

- `Intent revalidation: clear — reviewed main@cf9eb6103cfb — since 2027-01-01T07:25:41Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue`.
  Classification: **actionable**.
- `managed_environment_6566_test.ts` called `Deno.uid()` at load, which the
  gate's permissions refuse, and the gate's baseline rule cannot excuse a file
  that fails to load. The last run's push was probably blocked by this; its
  full log was not available. The call is gone.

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

- **Full gate:** the last full `./quality.sh` run, at `21c8478e1`, **failed**:
  42265 tests passed and 3 failed. Two were the parallel-safety lists rejecting
  a new test file, which also failed the completeness check. Both are fixed, and
  `deno task check:manifests` now passes. The third,
  `worker/deno/tests/container_restart_program_6580_test.ts`, is not touched by
  this change and is tracked by #6603. Every other check passed or was skipped
  by the gate (config integration, checkov). The serial test pass did not run.
- **After the gate**, on the later commits, the changed suites and the suites
  for the code they touch gave 800 passed, 0 failed, 2 ignored through
  `deno task test:unit`. Lint, type check and format passed. The two launcher
  tests that gained an assertion passed on their own.

<!-- vibe-quality-gate-skipped required="1080s" remaining="891s" -->

**Full quality gate skipped — not enough run budget.** The full gate is skipped: it needs 1080s (gate assumed 15m plus 180s to fix, commit and push) and only 891s of run budget remain. The targeted checks (formatter, linter, type check and the tests covering the change) were run instead; the worker runs the full gate again before the PR is raised.

Issue numbers cited as provenance:

- #5861: Replace bot PATs with GitHub Apps, starting with org-level ACTIONS_PUSH
- #5879: Isolate each LLM run with a single-repository GitHub App token and automatic renewal
- #6570: `./run.sh upgrade` cannot mint a GitHub App token on a `github_app_required` host
- #6571: Setup's `gh` calls use the ambient login on a `github_app_required` host
- #6603: container_restart_program_6580_test fails where vibecoder sits beside deno

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Deterministic tests cover successful issuance/renewal, transient failure, permanent failure, and scope restriction, using mocked providers/fixtures rather than probing production. — evidence: `worker/deno/tests/managed_credential_6566_test.ts`, `worker/deno/tests/agent_managed_credential_6566_test.ts` — reviewer: met
- **met** — Normal PR, scheduled maintenance and deployment flows remain automatic; no routine manual initiation or human gate is added. — evidence: `worker/deno/lib/managed_credential.ts`, `worker/deno/tests/managed_handed_token_6566_test.ts`, `worker/deno/tests/managed_no_write_command_6566_test.ts` — reviewer: met
- **met** — Managed mode cannot pick an ambient credential when a scoped credential is missing; the failure is visible and does not leave a job falsely green. — evidence: `worker/deno/tests/managed_environment_6566_test.ts`, `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`, `worker/deno/tests/loop_managed_pull_6566_test.ts` — reviewer: met
- **met** — Document the minimal configuration contract, recovery behaviour and migration semantics without secret values. Update existing security guidance and tests; close this issue when the code merges. Owner of next step: VibeCoder fleet. — evidence: `docs/GITHUB-APP-IDENTITY.md`, `SECURITY.md`, `docs/THREAT-MODEL.md` — reviewer: met
- **unrequested** — The rebuilt git configuration replaces `safe.directory` instead of adding to it, and rewrites `ssh://git@github.com/`, on unmanaged hosts too — reviewer: unrequested — reason: the managed container reuses this list on every start, and repeated adds would pile up
- **unrequested** — Some lines of `docs/GITHUB-APP-IDENTITY.md` are re-wrapped — reviewer: unrequested — reason: formatting only, beside the sections this change rewrites

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

Findings of this run's two rounds. Each was fixed in this diff:

- **violation** — the netrc login rule differed from the one in the loop scripts by letter case — evidence: `worker/deno/lib/service_account_env.ts` — reason: fixed in this diff
- **violation** — an inherited askpass program could still answer for GitHub — evidence: `worker/deno/lib/git_timeout.ts` — reason: fixed in this diff
- **violation** — the identity page claimed a width check two roles did not have — evidence: `docs/GITHUB-APP-IDENTITY.md` — reason: fixed in this diff
- **violation** — no test failed if the planning repair run lost its repository — evidence: `worker/deno/lib/run_core_production_deps.ts` — reason: fixed in this diff
- **violation** — a test that only checked an argument — evidence: `worker/deno/tests/agent_managed_credential_6566_test.ts` — reason: fixed in this diff
- **violation** — a failure category read worker wording anywhere in a mixed reason — evidence: `worker/deno/lib/failure_diagnosis.ts` — reason: fixed in this diff
- **violation** — the list of git commands that may fetch in a partial clone was incomplete — evidence: `worker/deno/lib/git_timeout.ts` — reason: fixed in this diff
- **violation** — the identity page claimed agents in two containers get git settings they do not — evidence: `docs/GITHUB-APP-IDENTITY.md` — reason: fixed in this diff
- **violation** — this summary described a gap the code had closed — evidence: `docs/archive/pr-summaries/pr-summary-6566.md` — reason: fixed in this diff
- **clean** — secrets and redaction, token revocation, handed-token handling, log levels, Australian English, test contracts, shell portability, persisted data, destructive operations

The fixes made after the second round were not reviewed for standards again.

## Test Plan

Rule owners: token width is `findTokenWidening`, failure class is
`isTransientGitHubFailure`, the ambient token list is `GITHUB_TOKEN_ENV_VARS`,
and the git rule is `appOnlyGitEnv` with `withoutStoredGitLogins`. The worker's
git, `gh` and managed agents use that one git rule. `loop.sh` and `loop.ps1`
cannot call it, so they carry their own stored-login check, tested in
`worker/deno/tests/loop_managed_pull_6566_test.ts`.

New suites, with fake GitHub replies and synthetic keys:

- `worker/deno/tests/managed_credential_6566_test.ts`: issuance, renewal,
  transient and permanent failure, scope restriction.
- `worker/deno/tests/managed_credential_health_6566_test.ts`: streaks, alerts
  and recovery per scope.
- `worker/deno/tests/managed_credential_readiness_6566_test.ts`: readiness, the
  command, and the cause reaching the worker log.
- `worker/deno/tests/managed_environment_6566_test.ts`: no ambient login, SSH or
  token; scoped headers, URL logins, askpass and partial clones.
- `worker/deno/tests/managed_handed_token_6566_test.ts`: the two containers that
  run on a handed token, and logins in `~/.netrc`.
- `worker/deno/tests/managed_no_write_command_6566_test.ts`: launcher commands
  started without write access.
- `worker/deno/tests/agent_managed_credential_6566_test.ts` and
  `worker/deno/tests/agent_read_scope_6566_test.ts`: agent tokens.
- `worker/deno/tests/repair_resume_run_target_6566_test.ts`,
  `worker/deno/tests/assess_clarity_managed_6566_test.ts`,
  `worker/deno/tests/workflow_scope_app_6566_test.ts` and
  `worker/deno/tests/loop_managed_pull_6566_test.ts`.

Existing tests edited:

- `worker/deno/tests/github_app_required_5861_test.ts`: the refused-mint test
  calls the managed function with its assertions kept, and the expected managed
  environment gains the private `GH_CONFIG_DIR`, refused SSH and git settings.
- The #5849, #5879 and #5972 credential suites pass `managed: false`, now a
  required argument. Their assertions are unchanged.
- `worker/deno/tests/fleet_babysitter_app_test.ts`,
  `worker/deno/tests/babysitter_fix_orchestration_test.ts` and
  `worker/deno/tests/babysitter_verifier_claude_pool_test.ts`: accepted tokens
  now report their repositories, as GitHub does. New cases refuse and revoke a
  wider agent token.
- `worker/deno/tests/run_sh_launcher_recovery_test.ts` and
  `worker/deno/tests/run_ps1_launcher_test.ts`: the checkout update is also
  checked to have network access to `api.github.com` only.
- `worker/deno/tests/run_worker_test.ts`,
  `worker/deno/tests/token_scope_refusal_bound_2689_test.ts` and the other
  edited suites gain managed cases or stubs for new required dependencies.

State set and cleared: a scope's failing health record is cleared by that
scope's next successful mint, and entries idle for 24 hours are dropped.

State deleted: only the container's staged `hosts.yml`, and only when its
mounted source exists. Otherwise start-up fails and the file is kept.

Guards kept: agent launches keep the credential mask, the `gh` guard shim, the
write allowlist and token revocation. Unmanaged launches keep their existing
path.

Persisted data: the health record is a new file, so there is no old shape.

Not checked, and remaining risk:

- Nothing ran against a real App installation. The identity page lists what to
  confirm on a disposable repository first.
- The review-round container's use of its handed token was traced in the code.
  The launch test covers the repair container only.
- No test fails if the production wiring stops calling the tested repair runner.
- The loop and launcher changes ran on Linux only, not on macOS or Windows.
- Native hosts without user namespaces cannot hide the App key from an agent.
  This is in the page's known limits, with #6570 and #6571.
- `deno.lock` and the workflow files are unchanged.
