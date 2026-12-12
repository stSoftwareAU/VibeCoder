# PR Summary — Issue #5879

## Summary

The agent's per-run write token is now pinned to the target repository's
immutable ID, not only to its `owner/name`. `getInstallationToken` reads each
reached repository's `id` from GitHub's `access_tokens` response. The run's
first write token must report exactly one repository ID. Every later write
token, from a refresh or the replacement for a revoked token, must report that
same ID. A token that fails either check is refused and revoked: for the first
token the agent does not launch, and for a later one the held token stays in
use. Part of #5879.

## Spec

### Intent and Rationale

- The issue asks the orchestrator to "prefer immutable repository ID". Until now
  each refresh was checked only by name, so a repository deleted and re-created,
  or another repository renamed into the same `owner/name` during a long run,
  would have been accepted as the run's own.
- This is the smallest change that binds the run to one repository for its whole
  life: one more check in the existing `verifyRunToken`, using the ID from the
  response GitHub already sends. The mint request and the routing are unchanged.

### Essential Design Decisions

- Write tokens are pinned by verification, not minted by ID. Each refresh still
  asks for the name and must come back with the first token's ID. Minting by ID
  would let a renamed repository pass the ID check and then fail the name check,
  so it adds nothing.
- A write token that reports no repository ID is refused (fail closed). GitHub's
  `access_tokens` response always carries `id`. `getInstallationToken` returns
  `repositoryIds` only when every entry has one, and refuses an `id` that is
  present but is not a positive integer. Its other callers keep the shape they
  had.
- The read token is unchanged: it must still report no repository list.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@6ad096e02ac7 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. The worker's check was unverified.
  The branch starts at main@6ad096e02, the merge of this issue's previous
  increment (#5932). The earlier increments of this issue (#5885, #5910, #5913,
  #5918, #5920, #5923, #5932) delivered the token pair, refresh, probe,
  revocation, continued retry and phase ceilings, and none contradicts this
  change.
- The reviewer comment on #5885 asked for refresh to keep retrying after a
  failed bounded series. That is already on main: `#scheduleContinuedRetry` in
  `worker/deno/lib/agent_run_credential.ts`.

## Evidence

Backend only: no UI file changes.

```mermaid
flowchart LR
    M["mint write token<br/>(name)"] --> V{"verifyRunToken"}
    V -- "no ID, or more than one" --> R["refuse + revoke"]
    V -- "first token" --> P["pin its repository ID"]
    V -- "later token, ID ≠ pinned" --> R
    V -- "later token, same ID" --> W["write token file"]
    P --> W
```

- Regression test:
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts::"a refresh whose write token reaches a different repository ID under the same name is refused and revoked, and the first token stays in use (Issue #5879)"`.
- Red on the unfixed library: the new file ran 1 passed and 3 failed. The
  refresh with a different ID was accepted (`Values are not equal`). A write
  token with no ID was not refused (`Expected function to throw`).
  `getInstallationToken` returned no IDs and did not refuse `id: "101"`. The
  passing test was the same-ID positive control. At the head all 4 pass.
- **Original trigger closed.** A token for any other repository is now refused
  even when it carries the same `owner/name`. Its write token file is never
  written and the token is revoked.
  - No trivial bypass: a token that reports no ID, or more than one, is refused
    too.
  - The pin comes from GitHub's own response to the trusted worker's first mint,
    never from agent output or a git remote.
  - The first accepted token sets the pin once (`??=`), and every later token is
    checked against it.
- Issues cited as provenance: #5879 (Isolate each LLM run with a
  single-repository GitHub App token and automatic renewal).

## Acceptance Criteria

- **missing** — "Keep the App signing key, shared PAT, any other write-capable
  or broader-permission token, staged hosts.yml, other run credentials and
  credential helpers that can return them inaccessible via filesystem,
  environment and process inspection" — reason: the agent still runs as the
  worker's uid, so the staged `hosts.yml` and the App key stay readable from
  disk. Closing that needs a separate account for the agent, which this
  increment does not change.
- **missing** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — reason: there is no check at
  launch. Default-branch rulesets are managed by the existing ruleset
  reconciliation, which skips repositories that take direct pushes (Issue
  #4356).
- **missing** — "demonstrate other-repository writes rejected by GitHub
  authority using disposable authorised test repos where available" — reason:
  external: needs live disposable repositories and App credentials, which this
  run does not have. The 403 is shown only by the transport fixture.
- **missing** — "Existing supported container runtimes and providers continue to
  function" — reason: external: no container runtime is installed on this host.
  The launch plan is checked per runtime and provider, but no container was
  started.
- **missing** — "handle expiration/401 with a bounded safe retry where
  appropriate" — reason: the worker replaces a revoked token, but the agent's
  own failed call is not retried.
- **missing** — "Verify normal git fetch/push, issue/PR operations, and
  permitted workflow edits" — reason: no test pushes a permitted workflow edit
  through git or gh.
- **missing** — "Coordinate #5861 worker PAT retirement" — reason: not addressed
  by this increment.

## Test Plan

- Added `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts` with four
  tests:
  - The different-ID refresh (named under Evidence) asserts that the refresh
    returns `false`, both token files still hold the first pair,
    `["ghs_test_2", "ghs_read_2"]` are revoked, and the single warning names
    `not the ID 101` and holds no token text.
  - A positive control: a refresh reporting the same ID 101 succeeds and the
    file holds the new token.
  - `verifyRunToken` refuses a write token that reports no repository ID, and
    accepts the same token with `repositoryIds: [101]`.
  - `getInstallationToken` returns `repositoryIds: [101]` from a fake `201`
    response, refuses a string `id`, and omits `repositoryIds` when an entry has
    no `id` while `repositories` is still reported.
- Edited fixtures, with no assertion removed or changed:
  - `worker/deno/tests/support/agent_run_credential_fixtures.ts`: the shared
    `FakeGitHub` now gives each reported repository a stable integer `id`, as
    GitHub does, from a new `repositoryIdFor` helper.
  - `worker/deno/tests/agent_run_credential_5879_test.ts` (six write-token
    fixtures) and `worker/deno/tests/gh_guard_shim_test.ts` (the rotation test's
    `mintWrite`) now report `repositoryIds: [4242]`.
  - Without the ID these tests would stop at the new refusal before reaching
    what they assert. Each still reaches its own assertion: the targeted runs
    below pass, including the refusal tests with their original message
    substrings.
- Targeted runs at the head:
  - `deno task test:unit` over the new file, the four other `*_5879_test.ts`
    credential suites, `credential_isolation_5849_test.ts`,
    `github_app_installation_permissions_4572_test.ts`,
    `installation_token_scope_1391_test.ts`, `github_app_auth_test.ts` and
    `fleet_babysitter_app_test.ts` gave 138 + 3 passed, 0 failed.
  - `gh_guard_shim_test.ts` with the probe and transport suites gave 57 passed,
    0 failed.
  - `threat_model_docs_test.ts` and `agent_write_ceiling_5879_docs_test.ts` gave
    15 passed.
- `./quality.sh < /dev/null` passed on df52c2d9d. Config integration and checkov
  were skipped by the gate because their tools are not installed here.
- Docs: the write-token verification sentences in `SECURITY.md` and
  `docs/THREAT-MODEL.md` R11 now state the repository-ID check. A grep for
  `names exactly that repository` finds only those two places.

Not done or not checked: the `missing` entries above. CI on the head was not
observed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
