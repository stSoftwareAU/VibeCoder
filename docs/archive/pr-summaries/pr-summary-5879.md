# PR Summary — Issue #5879: per-run token pair for single-repository runs with no claimed issue

## Summary

PRs #5885 and #5910 (both merged) give the coding agent a verified write/read
GitHub App token pair that is refreshed in place. Before this PR, the pair was
provisioned only when a claimed issue was seeded: `claude_runner.ts` passed
`claimedIssueGuard()?.repo`, and `prepareGhGuardShim` routed git credentials
only by the claim. An idle-task scan seeds its write allowlist with one
repository (`idle_task_claim_handler.ts`) but claims no issue. Its agent
therefore kept the Issue #1423 allowlist-scoped token. That token has no
permission cap, no read/write split and no refresh, which falls short of the
issue's "before launching any LLM, issue a short-lived installation token for
exactly the target repository".

This PR adds one owner for the run's target, `agentRunTargetRepository()` in
`worker/deno/lib/agent_run_target.ts`:

- The claimed issue's repository, when a claim is seeded.
- Otherwise, when the worker seeded the write allowlist with exactly one
  repository, that repository in the casing it was registered in. The new
  `listAllowedWriteReposAsRegistered()` in `write_repo_allowlist.ts` supplies
  that casing.
- Otherwise there is no target, and the caller keeps its existing path.

Both call sites now use it: the mint in `claude_runner.ts`, and the
`targetRepository` for git-credential routing in `prepareGhGuardShim`
(`gh_guard_shim.ts`). Fail-closed minting, refresh, probe, continued retry and
revoke-on-exit apply unchanged.

`SECURITY.md`, `docs/CONTAINMENT.md` and `docs/THREAT-MODEL.md` (R11) define the
widened scope. A run with no single target keeps the allowlist-scoped token.

A new transport test,
`worker/deno/tests/agent_run_credential_transport_5879_test.ts`, drives real git
and an API call through the `gh` shim against a local GitHub that checks every
token. The fixture is `tests/support/token_checking_github_server.ts`. One
unrestarted agent makes these calls across two rotations. The fixture refuses
expired, revoked and out-of-scope tokens. R11 and CONTAINMENT cite the test.

Part of #5879.

## Spec

### Intent and Rationale

- The owner wants the per-run token "before launching any LLM". An idle-task
  scan is an LLM run with exactly one trusted target, so it now gets the same
  pair.
- The target is taken from state the trusted worker seeded (the claim or the
  allowlist), never from agent output. That keeps the issue's rule "never derive
  authority from agent output, issue text or a mutable git remote".

### Essential Design Decisions

- One owner for the rule: the mint and the credential routing both call
  `agentRunTargetRepository()`, so they cannot disagree about the target.
- Only the seeded `allowed` set counts. Pinned heartbeat repositories and
  token-scoped read grants are never a target. More than one allowed repository
  means there is no target, so the target is never guessed from a list.
- The registered casing is used because the shim compares the git path byte for
  byte. A lower-cased key would hand a mixed-case repository the read token for
  its own pushes.
- The issue names the write target's source as "the trusted issue record". For
  an idle-task scan there is no issue record for the scanned repository, so the
  worker's seeded allowlist (set from the claimed wrapper's repository) is used
  as the equivalent trusted source.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@393ad0259b4f — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. **Classification: partially superseded** by this issue's own merged
  PRs #5885 (`1012d6583`) and #5910 (`393ad0259`). Those deliver the token pair,
  verification, routing, refresh, probe, continued retry and revoke-on-exit.
  This PR implements part of the remainder.
- The worker's check was unverified, so I listed commits myself with
  `gh api …/commits?sha=main&since=2026-12-09T07:07:21Z&path=…`:
  - `INTENT.md`: none.
  - `agent_run_credential.ts` and `github_app_auth.ts`: only #5885 and #5910.
  - `docs/THREAT-MODEL.md`: those two, plus #5894 and #5902 (Issue #5849, the
    verification work). Neither contradicts this issue.
- The babysitter strips `GITHUB_APP_*` from its own environment
  (`startBabysitterAppAuth`). Whether a babysitter repair run reaches this path
  with an App configured was not traced.

## Evidence

Backend, tests and documentation only — no UI files.

```mermaid
flowchart LR
    C{claimed issue seeded?} -- yes --> T[target = claim repo]
    C -- no --> A{write allowlist active<br/>with exactly one repo?}
    A -- yes --> S[target = that repo, registered casing]
    A -- no --> N[no target: allowlist-scoped token, as before]
    T --> M[mint write+read pair, fail closed]
    S --> M
    M --> R[shim: write token for target path, read token elsewhere]
```

**Security-fix evidence:**

- Regression test:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a run with no claimed issue whose write allowlist holds exactly one repository (an idle-task scan) spawns the agent with the same write/read token pair for that repository (Issue #5879)`.
  I restored the base branch's `claude_runner.ts`, `gh_guard_shim.ts` and
  `write_repo_allowlist.ts` and ran it with `deno test -A --no-check`. It failed
  at `tests/agent_run_credential_spawn_5879_test.ts:231`: no pair was minted
  (`gh.minted.length` was 0, expected 2). At the head it passes.
- Also red on the base production files, green at the head:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::"a single-repository run with no claimed issue whose token cannot be minted is refused with AGENT_GH_TOKEN_MINT_FAILED, and the agent never starts (Issue #5879)"`.
    On base the agent started.
  - `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a run with no claimed issue whose write allowlist holds one repository routes git's credential by path through prepareGhGuardShim: the write token for that repository, the read token for any other (Issue #5879)`.
    On base there was no target, so no routing block was rendered.
  - On base: 3 failed and 45 passed in the two files.
- **The original trigger is closed, with no trivial bypass.** The trigger was a
  single-target run with no claim launching the agent with an uncapped,
  unrefreshed token. Both the mint and the routing now read the target from
  `agentRunTargetRepository()`. That function returns the seeded single
  repository whenever no claim exists. Runs with several allowed repositories
  still get no target, as before, and are not widened. A mint failure on the new
  path refuses to launch, with no fallback to the older token.

Issue numbers cited as provenance: #5879: Isolate each LLM run with a
single-repository GitHub App token and automatic renewal; #1423, the
allowlist-scoped agent token that runs with no target keep.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`,
  `worker/deno/tests/gh_guard_shim_test.ts`,
  `worker/deno/tests/credential_isolation_5849_test.ts`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  partial — reason: token scoping and routing are fixture-tested for
  claimed-issue runs and now for single-repository scans. Still missing:
  - The staged `hosts.yml` and the App key are readable by the agent's uid
    (R11). The containment boundary covers the environment only.
  - There is no live 403 evidence. A fixture-transport 403 now exists: the
    transport test's fixture refuses a push to another repository with the read
    token. That 403 comes from fixture logic, not from GitHub.
  - `workflows: write` is in the single role ceiling for every run.
  - A run with no single target keeps the Issue #1423 token.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`,
  plus the state-machine tests in
  `worker/deno/tests/agent_run_credential_5879_test.ts` and
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` — reviewer: met —
  reason: the reviewer read the assertions. Real `git` runs over smart HTTP
  (`git http-backend`), and `gh` calls go through the production shim. Tokens
  come from the production minters under a fake clock. The fixture gives 401 to
  an expired, revoked or unknown token and 403 to an out-of-scope one. The same
  agent PID is checked across two rotations. Reviewer caveats:
  - The `gh` behind the shim is a curl stub, because the shim re-asserts
    `GH_HOST`.
  - The test's git config is not host-scoped, so it does not exercise the
    production config.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer:
  partial — reason: the docs now state the widened scope and cite the transport
  test. Nothing was run per runtime or provider, and the harness starts no
  container. This host has no Docker, Podman or Apple container runtime.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_target.ts` — reviewer:
  met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — new `lib/` module not claimed by a sweep slice — evidence:
  `worker/deno/lib/agent_run_target.ts:1` — reason: fixed in this diff.
  `docs/audits/lib-sweep-coverage/top-up-5879.json` now lists it, and
  `deno task check:manifests` passes.
- **violation** — the PR summary still described the earlier PR and listed "Runs
  with no claimed issue" as not done — evidence:
  `worker/deno/lib/claude_runner.ts:1789` — reason: fixed in this diff. This
  summary replaces it.
- **violation** — Unit test "Fast" budget: a suite that spawns real subprocesses
  must be declared. The transport suite spawns a server, `git http-backend`,
  bash and curl, and measured 2.79 s, 1.74 s and 1.68 s — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts:187` — reason:
  fixed in this diff. The file is declared in `SUBPROCESS_TIMING_TEST_FILES`
  (`worker/deno/lib/parallel_unsafe_test_manifest.ts`) with its measurement, and
  `deno task check:manifests` passes.
- **violation** — Never let a unit test inherit the host's state. The agent's
  environment was copied from `Deno.env.toObject()`, and the shim read the
  process environment and audit journal — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts:534` — reason:
  fixed in this diff. The environment is built from nothing, and the shim gets
  `env`, `record` and `makeTempDir` seams under the test's own temp directory.
- **violation** — A test must be able to fail on the wrong input. The "no
  credential offered" checks passed on an empty request log, and `cred` was not
  stopped if the shim install threw — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts:916` — reason:
  fixed in this diff. `assertOnlyUnauthenticated` requires at least one request,
  and `startRun` stops the credential on a throw.
- **clean** — Transport suite and its doc edits (second reviewer pass): no
  wall-clock sleeps, and no environment mutation or literal `/tmp`. Fixtures are
  discriminating, with paired 401/403 and allowed cases. Every production member
  used has a production caller. Resources are closed in `finally`, the docs
  match the test, and the spelling is Australian English.
- **clean** — Review-enforced rules checked:
  - Nothing exists only for a test (`listAllowedWriteReposAsRegistered` has a
    production caller).
  - No dummy or "how" tests.
  - Check where you insert.
  - A named test exists.
  - Issue-number provenance.

  Also clean:
  - One owner per rule, and the replaced wiring was deleted.
  - Fail closed with no ambient fallback.
  - Discriminating fixtures (mixed-case slug, two-repository negative, distinct
    tokens).
  - Per-test temp directories and no environment mutation.
  - Australian English.

  The `optional` notes were not chased: the duplicated casing lookup and doc
  comment, "claimed-issue run" wording outside the defining sections, and the
  `ignore` lines with no reason.

## Test Plan

- New in `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`, each run
  through the real `runClaudeWithTimeout`:
  - One seeded repository with no claim (`acme/Target`, mixed case): the pair is
    minted, the write mint asks for `["Target"]`, the read mint has no
    repository list, and both are revoked on exit.
  - Two seeded repositories: no per-run pair is minted. This test is expected
    green on base; it pins that a list is never turned into a target.
  - One seeded repository whose mint fails with 422: the run is refused with
    `AGENT_GH_TOKEN_MINT_FAILED` and the stub never runs.
- New in `worker/deno/tests/gh_guard_shim_test.ts`: through the real
  `prepareGhGuardShim`, with `Acme/Target` seeded and no claim,
  `gh auth git-credential get` answers the write token for `Acme/Target.git` and
  the read token for `Acme/Other.git`.
- New in `worker/deno/tests/agent_run_credential_transport_5879_test.ts`, with
  `tests/support/token_checking_github_server.ts` (a child process granted only
  `--allow-net=127.0.0.1` and `--allow-run=<git-http-backend>`):
  - Rotation: clone, push and API calls with each of three pairs, and 401 for
    each old pair after it expires.
  - Scope: 403 for a push to another repository with the read token, and for an
    API read of another repository with the write token.
  - Stop: everything is revoked, and the next step fails closed with
    `AGENT_GH_TOKEN_UNAVAILABLE`.
  - Revoked token: the probe replaces it.
  - Transient 502: the 30 s retry succeeds.
  - Permanent failure: fails closed at expiry.
  - Two concurrent runs, each confined to its own repository.
  - The caller's `GH_TOKEN` (`ghs_stale_broad`) never reaches the fixture.
  - Run:
    `deno task test tests/agent_run_credential_transport_5879_test.ts < /dev/null`
    gives 3 passed, 0 failed. It is declared in `SUBPROCESS_TIMING_TEST_FILES`,
    so it runs in the serial pass and is exempt from the 1 s unit budget. This
    test was not red-checked against base production code: it adds no production
    change, so it pins behaviour that #5885 and #5910 delivered.
- No existing test's expectation was edited. The spawn test file's header
  comment was reworded to cover the allowlist-only tests.
- Red on the base production files: 3 failed and 45 passed in the two files.
- At the head, `./quality.sh < /dev/null` was run on `9470f41dd`: exit 0,
  `Result: PASSED (with skipped checks)`. That includes deno tests, lint, type
  check, fmt, markdownlint, semgrep and gitleaks. Config integration (no
  `.config.json`) and checkov were skipped for missing local tooling.

Not done or not checked:

- The App key and `hosts.yml` remain readable by the agent's uid.
- No live 403 from GitHub for a push to another repository. The transport test
  has only the fixture's 403.
- The real `gh` binary against the transport fixture. The stub behind the shim
  makes the call with the token the shim hands it.
- No containment run per runtime or provider.
- The repository-ID target.
- `workflows: write` gated by role.
- A 401 retry on the agent's own call.
- #5861 coordination.
- Runs with several allowed repositories or none.
- Whether babysitter repair runs reach this path with an App configured.
- The shim's git path match is case-sensitive. A remote URL whose casing differs
  from the registered slug gets the read token and fails closed.
