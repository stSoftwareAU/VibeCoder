# PR Summary — Issue #5879: single-repository, refreshed GitHub token for each agent run

## Summary

Before this change the coding agent got one `GH_TOKEN` at spawn
(`withRunScopedGhToken`, Issue #1423). It was scoped to the run's write
allowlist, but it carried the installation's full permission set and was never
refreshed. It went stale after an hour while the same agent kept running.

Now, on a run with a claimed issue and a configured GitHub App (`GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`):

- **Mint before launch** (`worker/deno/lib/agent_run_credential.ts`,
  `provisionAgentGhCredential`, wired in `worker/deno/lib/claude_runner.ts`).
  Just before the agent launches, the worker mints a fresh installation token
  for exactly the claimed issue's repository. It bypasses the shared token
  cache. Permissions are capped at `AGENT_ISSUE_ROLE_PERMISSIONS` intersected
  with the installation's own permissions.
- **Verify GitHub's answer** (`verifyRunToken`). The token must reach exactly
  one repository, hold no permission outside or above the ceiling, and expire in
  the future. If minting or verification fails, the agent is not launched
  (`[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]`, redacted cause).
- **Per-run token file.** The token sits in a 0600 file inside a 0700 per-run
  directory. The `gh` guard shim (`worker/deno/lib/gh_guard_shim.ts`) reads the
  file on every call and exports it as `GH_TOKEN` and `GITHUB_TOKEN`, so the
  agent's original environment value cannot shadow a refreshed token. git gets
  the same token through the container's `!gh auth git-credential` helper.
  - If the file is missing or empty, the shim refuses with
    `[SECURITY] [AGENT_GH_TOKEN_UNAVAILABLE]` rather than falling back.
- **Refresh while the agent runs.** The worker refreshes 15 minutes before
  expiry, with bounded retries at 30 s, 60 s and 120 s. A refreshed token that
  is wider is never written, and it is revoked.
  - After the bounded retries fail, the worker logs
    `[SECURITY] [AGENT_GH_TOKEN_REFRESH_FAILED]` and removes the file when the
    current token expires.
- **Revoke on exit.** When the agent exits or is cancelled, every token the run
  issued is revoked (`DELETE /installation/token`) and the directory is removed.
- **Other runs are unchanged.** A run with no claimed issue keeps the #1423
  overlay. A host with no GitHub App keeps its ambient credential.
- **Fail-closed response parsing** (`worker/deno/lib/github_app_auth.ts`).
  `getInstallationToken` now reports the token's `repositories`, and refuses a
  malformed `repositories` field rather than dropping entries.

Not delivered:

- The App private key and the staged `hosts.yml` are still readable: the agent
  runs as the worker's uid. Removing them needs uid separation inside the
  container.
- There is no on-demand refresh after a 401.
- Runs with no claimed issue are not moved to the single-repository token.
- Live checks against disposable GitHub repositories were not run.

Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for a single-repository, role-capped token, minted just before
  the agent launches, with refresh that is transparent to a long-running agent.
  The shim is already on every agent `gh` call and on git's credential path, so
  reading a worker-written file there refreshes both without restarting the
  agent. There is no proxy and no new runtime switch.
- Minting a fresh token per run rather than through `ensureValidToken`'s shared
  cache means revoking one run's tokens cannot revoke a token another run or the
  worker is using.

### Essential Design Decisions

- **Target repository:** taken from the worker's claimed-issue guard
  (`claimedIssueGuard()?.repo`), never from agent output or a git remote. It is
  the `owner/repo` slug, not the immutable repository ID the issue prefers,
  because the installation-token API's `repositories` field takes names. The
  scoped response is verified against that name.
- **Permission ceiling:** intersected with the installation's own permissions
  before the request. Asking for a permission the installation lacks would get a
  422 and refuse every launch.
- **Strict verification, no fallback:** a token that GitHub reports wider than
  the request is refused, and the launch fails closed. The environment
  `GH_TOKEN` stays at the first token as a scoped, expiring backstop for a
  degraded unguarded run. It is never a broader credential.
- **One role ceiling:** `AGENT_ISSUE_ROLE_PERMISSIONS` (contents, pull requests,
  issues and workflows write; metadata, actions, checks and statuses read)
  serves every claimed-issue agent run. Per-role ceilings are not split out.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@c6c89d8b82ea — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory. **Classification: actionable.** I checked it myself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-09T07:07:21Z&path=<file>"`
  for `worker/deno/lib/github_app_auth.ts`, `INTENT.md` and
  `docs/THREAT-MODEL.md`: 0 commits each. The staged `hosts.yml` is written by
  `worker/deno/lib/gh_credential_stage.ts`, which this diff does not change.
- `gh auth git-credential` passes the guard: `gh_guard_decision.ts` allows
  `auth` subcommands other than login, logout, switch, refresh, setup-git and
  the token-disclosing forms. The shim test exercises it through the real guard.
- Not reviewed for this issue, but seen during it: a bash `BASH_FUNC_<name>%%`
  import could shadow a builtin the wrapper uses. This applies equally to the
  existing guard wrapper.

## Evidence

Backend, tests and documentation only. There are no UI files.

```mermaid
sequenceDiagram
    participant W as Worker (trusted)
    participant G as GitHub API
    participant F as 0600 token file
    participant S as gh shim
    participant A as Agent (same process throughout)
    W->>G: GET installation permissions (App JWT)
    W->>G: POST access_tokens {repositories:[target], permissions: capped}
    G-->>W: token, expires_at, permissions, repositories
    W->>W: verifyRunToken (one repo, ≤ ceiling, future expiry) else refuse launch
    W->>F: write token
    W->>A: spawn (GH_TOKEN, VIBE_AGENT_GH_TOKEN_FILE)
    A->>S: gh … / git push (credential helper → gh)
    S->>F: read current token on every call (missing → refuse 126)
    Note over W: expires_at − 15 min
    W->>G: mint again, verify, rewrite F (retries 30/60/120 s)
    A-->>W: exit
    W->>G: DELETE /installation/token for every issued token
    W->>F: remove directory
```

**Security-fix evidence:**

- Regression test:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - the shim hands gh the token file's current value on every call, so a rotated token reaches an unrestarted caller (Issue #5879)`.
  - Base result: red. The rotation, refusal and git-credential tests were run
    before the shim change: 3 failed, 36 passed.
  - Head result: green.
  - Also new:
    `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a claimed-issue run with a configured App spawns the agent with a single-repository token, and revokes it on exit (Issue #5879)`.
    It cannot run against the base: the module it imports does not exist there.
- **The original trigger is closed, and there is no trivial bypass through the
  agent's `gh` and git.** On a claimed-issue run with a configured App:
  - The credential those paths use is the per-run file. That file only ever
    holds a token that `verifyRunToken` accepted: one repository, at most the
    role ceiling.
  - The shim exports that token over any `GH_TOKEN` the agent sets, and refuses
    when the file is gone.
  - There is no fallback that hands it a broader token.
- **Residual, stated plainly in `docs/THREAT-MODEL.md` R11 (still Open):** a
  same-uid process can still read the App key or `hosts.yml` directly from the
  filesystem.

Issue numbers cited as provenance: #5879 (this issue) and #1423 (the existing
scoped overlay, cited in comments the diff edits).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — Actual launch boundary, using synthetic credentials:
  _**REDACTED**_ cannot read broad credentials or App key; its issued token
  targets exactly one repository, and role permissions are capped — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a claimed-issue run with a configured App spawns the agent with a single-repository token, and revokes it on exit (Issue #5879)`
  — reviewer: missing — reason: the single repository and capped permissions are
  tested at the real launch. The App key and staged `hosts.yml` stay readable to
  the agent's uid. That needs uid separation in the container, which this diff
  does not do. No git push, workflow-edit or other-repository-rejection test was
  run against GitHub.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations — evidence:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - one uninterrupted agent runs gh and git across two token rotations, each call using the current single-repository token (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token across two expirations, same repository and role`
  — reviewer: met. The first test runs one bash process that never restarts
  (same PID throughout). Through the real shim it makes a `gh` call and a
  `git credential fill` via `gh auth git-credential`, and sees token 1, then
  2, then 3 across two fake-clock rotations. The second drives the production
  minter against a controlled fake GitHub endpoint. Reviewer caveats: in the
  first test the `mint` step and the real `gh` are stubs, and git only fetches
  a credential, with no real push. No 401-triggered refresh is tested.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer:
  partial — reason: the docs record the measured enforcement and the residual
  risks, with R11 and R9 still open. No containment-harness run across the
  runtimes and providers was added.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met
- **unrequested** — `GITHUB_API_TIMEOUT_MS` exported from
  `worker/deno/lib/github_app_auth.ts` — reviewer: unrequested — reason: the new
  module's installation GET and revocation call use the same timeout as the
  token exchange, rather than a second constant.
- **unrequested** — the THREAT-MODEL R1 "Why it is accepted" cell was reworded —
  reviewer: unrequested — reason: it said the durable fix was a future per-run
  token. That is no longer true on claimed-issue runs with an App, so the cell
  would have been false.

Implementation bullets (Spec reviewer verdicts, for the record):

- Trusted target selection, minted just before launch, scope verified: partial.
  It uses the `owner/repo` slug, not the repository ID, and covers claimed-issue
  runs only.
- The agent can obtain only its own token: missing. The App key and `hosts.yml`
  are still readable.
- Refresh with bounded retry and no wider fallback: partial. There is no
  401-triggered retry.
- Fail closed on mint or renewal failure: met.
- Coordinate #5861 PAT retirement: missing. This diff does not touch it.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — some doc sentences claimed the single-repository token and the
  launch refusal without the "GitHub App configured" condition — evidence:
  `docs/CONTAINMENT.md` — reason: fixed in this diff. Every 5879 sentence in
  `docs/CONTAINMENT.md`, `docs/THREAT-MODEL.md` and `SECURITY.md` now names both
  conditions.
- **violation** — malformed `repositories` entries were dropped rather than
  refused — evidence: `worker/deno/lib/github_app_auth.ts` — reason: fixed in
  this diff. Covered by
  `worker/deno/tests/github_app_installation_permissions_4572_test.ts::github_app_auth - getInstallationToken refuses a reported repository with no full_name`.
- **violation** — a bare `catch {}` hid the private-key read error class —
  evidence: `worker/deno/lib/agent_run_credential.ts` — reason: fixed in this
  diff. The message keeps `err.name`, without the path.
- **violation** — `VIBE_AGENT_GH_TOKEN_FILE` was not registered — evidence:
  `worker/deno/lib/vibe_env_registry.ts` — reason: fixed in this diff, as
  `launch_plumbing`.
- **violation** — a verify test asserted nothing — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts` — reason: fixed in this
  diff. It now asserts the refusal of another repository, and a separate test
  asserts the case-variant token reaches the file.
- **violation** — test helpers were copied between the two new test files —
  evidence: `worker/deno/tests/agent_run_credential_spawn_5879_test.ts` —
  reason: fixed in this diff. They moved to
  `worker/deno/tests/support/agent_run_credential_fixtures.ts`. The two
  `FakeGitHub` classes differ in behaviour and stay local.
- **violation** — the token block broke the back-reference of the
  `# Issue #1448
  — and the cache … too` comment — evidence:
  `worker/deno/lib/gh_guard_shim.ts` — reason: fixed in this diff. The block now
  follows `DENO_DIR`, and the render without a token file is byte-identical to
  the base.
- **clean** — Review-enforced rules checked: "Check where you insert", dummy and
  "how" tests, avoiding over-engineering. Also clean:
  - no named-but-absent tests, and no edited existing expectation;
  - redaction on every warn and failure sink;
  - fail-closed paths, temp dirs per test, builtins-only shell;
  - refusal tests assert the specific rule;
  - commit and hidden-file safety, Australian English.

## Test Plan

- Added `worker/deno/tests/agent_run_credential_5879_test.ts` (21 tests, fake
  clock and fake GitHub endpoint, synthetic `ghs_test_*` tokens). It covers:
  - two rotations, transient failure, permanent failure and removal at expiry;
  - a wider token refused at start and at refresh;
  - concurrent credentials;
  - `capRolePermissions` and `verifyRunToken` refusals;
  - the production minter's request body;
  - revocation (204 and 401);
  - all four `provisionAgentGhCredential` outcomes.
- Added `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`. It drives
  the real `runClaudeWithTimeout` with the existing `support/agent_stub.ts`:
  - with an App and a claim, the agent sees the single-repository token, and it
    is revoked with the file gone after exit;
  - a 422 mint refuses the launch, and the agent never ran.
- Added five tests to `worker/deno/tests/gh_guard_shim_test.ts`: rotation, the
  missing or empty file refusal, a no-file control, `gh auth git-credential`
  through the real guard, and one long-running agent process running `gh` and
  `git credential fill` across two fake-clock rotations of a real
  `startRunCredential`. No existing expectation was edited.
- Added three tests to
  `worker/deno/tests/github_app_installation_permissions_4572_test.ts` for the
  `repositories` parsing. No existing expectation was edited.
- `worker/deno/tests/agent_scoped_gh_token_1423_test.ts`: unchanged and passing.
  The no-claim path still calls `withRunScopedGhToken(sanitisedEnv)`.
- Targeted runs after the review fixes:
  - `deno task test:unit` on the 5879, spawn, 4572, `github_app_auth` and 1423
    files: 76 passed, 0 failed.
  - `tests/gh_guard_shim_test.ts`: 40 passed, 0 failed, including the
    long-running rotation test added after the completion checks.
  - `tests/lib_sweep_coverage_test.ts` and `tests/vibe_env_registry_test.ts`: 48
    passed.
- `./quality.sh < /dev/null` on the head after the review fixes: passed, exit 0.
  That run came before the long-running rotation test was added. The worker
  re-runs the gate on the new head.
  - Parallel unit tests passed in 12m01s and serial tests in 4m05s.
  - Completeness, semgrep, gitleaks, markdownlint and mermaid passed.
  - Two stages were skipped for missing local tooling: config integration (no
    `.config.json`) and checkov (no checkov binary). The CI checkov job stays
    authoritative.

Not done or not checked:

- uid separation of the App key and `hosts.yml` from the agent;
- 401-triggered refresh;
- the repository-ID target;
- live checks against disposable GitHub repositories;
- a containment-harness run across runtimes and providers;
- #5861 coordination;
- runs with no claimed issue.
