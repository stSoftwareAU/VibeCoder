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
- A login in git configuration cannot stand in for the App. Helpers, askpass and
  HTTP headers are cleared, SSH is refused, and a GitHub login in a git URL
  refuses the call and names the config key. Managed agents' git gets the same,
  and so does the git of the fleet review runner's `gate.ts` and `post.ts`.
- The `review-round` and `babysitter-repair` containers hold no App settings.
  They use only the App installation token their launcher hands them.
- A transient readiness fault is a warning, because the mint has already worked.
  A permanent one skips the cycle and logs `GITHUB_APP_NOT_READY`.

### Undiscoverable Facts

- `Intent revalidation: clear — reviewed main@cf9eb6103cfb — since 2027-01-01T07:25:41Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue`.
  Classification: **actionable**.
- `managed_environment_6566_test.ts` called `Deno.uid()` at load, which the
  gate's permissions refuse, and the gate's baseline rule cannot excuse a file
  that fails to load. The last run's push was probably blocked by this; its full
  log was not available. The call is gone.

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

- **Full gate:** the last full `./quality.sh` run, at `c59389679`, **failed** on
  one test: 42292 passed, 1 failed. That test,
  `worker/deno/tests/container_restart_program_6580_test.ts`, also fails on
  plain `main` in this container and is tracked by #6603. Every other check
  passed or was skipped by the gate (config integration, checkov). The gate does
  not start its serial pass after a failure, so that was run on its own: 1100
  passed, 0 failed, 2 ignored.
- **After the gate** came a merge of `main` and small review fixes. The suites
  for the code they touch then gave 1260 passed, 0 failed. The loop and review
  runner integration suites passed (20 and 91). Lint, format, type check,
  `deno task check:manifests` and markdownlint passed.

<!-- vibe-quality-gate-skipped required="1300s" remaining="830s" -->

**Full quality gate not repeated after the last fixes — not enough run budget.**
It takes about 19 minutes.

- **CI at `292bd1e6d`:** every check that ran passed, including `validate`,
  `gate` and the unit, integration, container and no-runtime test jobs.
  `milestone-resurrection` and the full-history secrets sweep were skipped.
- **Ledger:** the `top-up-6566` slice records `c03251704`, the merge-base with
  `main`, as `sweptAt`, and stays `claimed`.
- **After that head,** review asked for changes to two tests that the
  dummy-test scan refused. Both already asserted an outcome; their assertions
  were rewritten into a shape the scan reads. The scan now reports no finding or
  note on the PR diff. Those two suites, `github_app_required_5861_test.ts` and
  `fleet_babysitter_app_test.ts` gave 56 passed, 0 failed. Format, lint and type
  check passed on the two edited files.

Issue numbers cited as provenance:

- #5861: Replace bot PATs with GitHub Apps, starting with org-level ACTIONS_PUSH
- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal
- #6570: `./run.sh upgrade` cannot mint a GitHub App token on a
  `github_app_required` host
- #6571: Setup's `gh` calls use the ambient login on a `github_app_required`
  host
- #6603: container_restart_program_6580_test fails where vibecoder sits beside
  deno

`deno.lock` and the workflow files are unchanged.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Deterministic tests cover successful issuance/renewal, transient
  failure, permanent failure, and scope restriction, using mocked
  providers/fixtures rather than probing production. — evidence:
  `worker/deno/tests/managed_credential_6566_test.ts`,
  `worker/deno/tests/agent_managed_credential_6566_test.ts` — reviewer: met
- **met** — Normal PR, scheduled maintenance and deployment flows remain
  automatic; no routine manual initiation or human gate is added. — evidence:
  `worker/deno/lib/managed_credential.ts`,
  `worker/deno/tests/managed_handed_token_6566_test.ts`,
  `worker/deno/tests/managed_no_write_command_6566_test.ts` — reviewer: met
- **met** — Managed mode cannot pick an ambient credential when a scoped
  credential is missing; the failure is visible and does not leave a job falsely
  green. — evidence: `worker/deno/tests/managed_environment_6566_test.ts`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`,
  `worker/deno/tests/review_fleet_prs_managed_git_6566_test.ts`,
  `worker/deno/tests/loop_managed_pull_6566_test.ts` — reviewer: met
- **met** — Document the minimal configuration contract, recovery behaviour and
  migration semantics without secret values. Update existing security guidance
  and tests; close this issue when the code merges. Owner of next step:
  VibeCoder fleet. — evidence: `docs/GITHUB-APP-IDENTITY.md`, `SECURITY.md`,
  `docs/THREAT-MODEL.md` — reviewer: met
- **unrequested** — The rebuilt git configuration replaces `safe.directory`
  instead of adding to it, and rewrites `ssh://git@github.com/`, on unmanaged
  hosts too — reviewer: unrequested — reason: the managed container reuses this
  list on every start, and repeated adds would pile up
- **unrequested** — Some lines of `docs/GITHUB-APP-IDENTITY.md` are re-wrapped —
  reviewer: unrequested — reason: formatting only, beside the sections this
  change rewrites

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

Findings of the review rounds. Each was fixed in this diff:

- **violation** — the netrc login rule differed from the one in the loop scripts
  by letter case — evidence: `worker/deno/lib/service_account_env.ts` — reason:
  fixed in this diff
- **violation** — an inherited askpass program could still answer for GitHub —
  evidence: `worker/deno/lib/git_timeout.ts` — reason: fixed in this diff
- **violation** — the identity page claimed a width check two roles did not have
  — evidence: `docs/GITHUB-APP-IDENTITY.md` — reason: fixed in this diff
- **violation** — no test failed if the planning repair run lost its repository
  — evidence: `worker/deno/lib/run_core_production_deps.ts` — reason: fixed in
  this diff
- **violation** — a test that only checked an argument — evidence:
  `worker/deno/tests/agent_managed_credential_6566_test.ts` — reason: fixed in
  this diff
- **violation** — a failure category read worker wording anywhere in a mixed
  reason — evidence: `worker/deno/lib/failure_diagnosis.ts` — reason: fixed in
  this diff
- **violation** — the list of git commands that may fetch in a partial clone was
  incomplete — evidence: `worker/deno/lib/git_timeout.ts` — reason: fixed in
  this diff
- **violation** — the identity page claimed agents in two containers get git
  settings they do not — evidence: `docs/GITHUB-APP-IDENTITY.md` — reason: fixed
  in this diff
- **violation** — this summary described a gap the code had closed — evidence:
  `docs/archive/pr-summaries/pr-summary-6566.md` — reason: fixed in this diff
- **violation** — a rewrite rule with no trailing slash could hide a GitHub
  login — evidence: `worker/deno/lib/git_timeout.ts` — reason: fixed in this
  diff
- **violation** — a full token cache dropped the scope in use, so each call
  minted again — evidence: `worker/deno/lib/managed_credential.ts` — reason:
  fixed in this diff
- **violation** — the loop scripts' netrc rule also matched hosts that only end
  in `github.com` — evidence: `loop.sh`, `loop.ps1` — reason: fixed in this diff
- **violation** — the repair run's test only checked a recorded argument —
  evidence: `worker/deno/tests/repair_resume_run_target_6566_test.ts` — reason:
  fixed in this diff
- **violation** — the review scripts accepted a personal token in `GH_TOKEN` —
  evidence: `.claude/skills/review-fleet-prs/scripts/managed_git.ts` — reason:
  fixed in this diff
- **violation** — the alert table did not say that a streak turning permanent
  alerts at once — evidence: `docs/GITHUB-APP-IDENTITY.md` — reason: fixed in
  this diff
- **clean** — secrets and redaction, token revocation, handed-token handling,
  log levels, Australian English, test contracts, shell portability, persisted
  data, destructive operations

The fixes for the last round were checked by the Spec reviewer, not reviewed for
standards again.

## Test Plan

Rule owners: token width is `findTokenWidening`, failure class is
`isTransientGitHubFailure`, the ambient token list is `GITHUB_TOKEN_ENV_VARS`,
and the git rule is `appOnlyGitEnv` with `withoutStoredGitLogins`. The worker's
git, `gh`, managed agents and the review scripts use that one git rule. The
netrc rule is `refuseNetrcLogin`. `loop.sh` and `loop.ps1` cannot call either,
so they carry their own copy. One table in
`worker/deno/tests/loop_managed_pull_6566_test.ts` runs all three netrc copies
and fails when they disagree. The `ghs_` test in `managed_git.ts` is a copy of
the one in `service_account_env.ts`; each has its own refusal test.

New suites, with fake GitHub replies and synthetic keys:

- `worker/deno/tests/managed_credential_6566_test.ts`: issuance, renewal,
  transient and permanent failure, scope restriction, the cache limit.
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
- `worker/deno/tests/review_fleet_prs_managed_git_6566_test.ts`: `gate.ts` and
  `post.ts` under their shipped permissions, with host logins planted.
- `worker/deno/tests/repair_resume_run_target_6566_test.ts`,
  `worker/deno/tests/assess_clarity_managed_6566_test.ts`,
  `worker/deno/tests/workflow_scope_app_6566_test.ts` and
  `worker/deno/tests/loop_managed_pull_6566_test.ts`.

Existing tests edited:

- `worker/deno/tests/github_app_required_5861_test.ts::github_app_required - a refused mint throws instead of returning no token (Issue #5861)`:
  obsolete, `getGhTokenForSubprocess` took a `required` flag, which this PR
  removes. Remaining, a refused mint on a managed host throws
  `GitHubAppAuthRequiredError` naming the 401 and records one security event.
  The same test covers it through `mintManagedCoordinatorToken`, with all four
  assertions kept.
- `worker/deno/tests/github_app_required_5861_test.ts::github_app_required - git calls that may reach a remote carry the App token (Issue #5861)`:
  obsolete, a managed push or fetch added only the token to the environment.
  Remaining, it carries the token and keeps the caller's values, including the
  caller's own `GH_TOKEN`; it now also carries the `appOnlyGitEnv` entries. The
  local-command, no-setting and missing-token cases are unchanged, all covered
  by the same test.
- `worker/deno/tests/github_app_required_5861_test.ts::github_app_required - only the opt-in carries the App settings into the worker environment (Issue #5861)`:
  obsolete, a managed worker's environment held only the App settings.
  Remaining, it holds them plus a private `GH_CONFIG_DIR` and a
  `GIT_SSH_COMMAND` that refuses SSH; a host without the opt-in still gets an
  empty object. Covered by the same test.
- `worker/deno/tests/fleet_babysitter_app_test.ts`: `babysitter agent token - rejects a token GitHub grants a write permission`
  is renamed and rewritten around a shared helper. Obsolete, the refusal only
  had to mention `contents` and `write`. Remaining, the write grant is refused;
  the message must now say `contents: write` and the token is revoked. Covered
  by `worker/deno/tests/fleet_babysitter_app_test.ts::babysitter agent token - a write permission is refused and the token revoked`.
- The #5849, #5879 and #5972 credential suites pass `managed: false`, now a
  required argument. Their assertions are unchanged.
- `worker/deno/tests/fleet_babysitter_app_test.ts`,
  `worker/deno/tests/babysitter_fix_orchestration_test.ts` and
  `worker/deno/tests/babysitter_verifier_claude_pool_test.ts`: accepted tokens
  now report their repositories, as GitHub does. New cases refuse and revoke a
  wider agent token.
- `worker/deno/tests/run_sh_launcher_recovery_test.ts`,
  `worker/deno/tests/run_ps1_launcher_test.ts` and
  `worker/deno/tests/review_fleet_prs_runner_test.ts`: the checkout update is
  also checked to have network access to `api.github.com` only.
- `worker/deno/tests/review_fleet_prs_dependabot_test.ts`,
  `worker/deno/tests/review_fleet_prs_post_claim_4398_test.ts` and
  `worker/deno/tests/reviewer_strict_refresh_permissions_4613_test.ts`: the
  `--allow-env` lists match the shipped ones. No assertion changed.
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
- The loop and launcher changes ran on Linux only, not on macOS or Windows.
- Native hosts without user namespaces cannot hide the App key from an agent.
  This is in the page's known limits, with #6570 and #6571.
