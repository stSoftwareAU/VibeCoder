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
the worker's uid, and the default-branch rule is applied by an operator, so this
PR is Part of #5879.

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

- **partial** — "agent cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: partial —
  reason: the agent's environment holds no broad credential, but the agent runs
  as the worker's uid, so the staged `hosts.yml` and the App key are still
  readable from disk. Closing that needs the agent to run under the separate
  `agent` account, which this increment does not do.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts` and
  `worker/deno/tests/agent_write_ceiling_5879_docs_test.ts` — reviewer: met
- **met** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence: `worker/deno/tests/agent_run_credential_transport_5879_test.ts` —
  reviewer: met — reason: fixture evidence only.
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  met — reason: fixture evidence only.
- **met** — "demonstrate other-repository writes rejected by GitHub authority
  using disposable authorised test repos where available (fixture tests
  otherwise, report unverified live evidence honestly)" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts`, and R11 in
  `docs/THREAT-MODEL.md` — reviewer: met — reason: the criterion's fixture
  fallback. No disposable repositories were available, and R11, CONTAINMENT and
  SECURITY.md say live verification was not done.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` and
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a gh call through the shim that fails with another status (exit 4) keeps that status and touches the rejected marker (Issue #5879)`
  — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function" — evidence: `worker/deno/tests/credential_isolation_5849_test.ts` —
  reviewer: partial — reason: external: no container runtime (docker or podman)
  is installed on this host. Only the launch plan is checked for each runtime
  and provider. A host with each runtime must run one agent launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md` and `SECURITY.md` — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence:
  `worker/deno/lib/gh_guard_shim.ts` (a small shim change, with no new switch
  and no manual step) — reviewer: met
- **met** — "handle expiration/401 with a bounded safe retry where appropriate"
  — evidence:
  `worker/deno/tests/gh_guard_shim_test.ts::gh-guard-shim - a gh call through the shim that fails (exit 1, as on HTTP 401) touches the rejected marker and keeps gh's exit status (Issue #5879)`
  and `worker/deno/tests/agent_run_credential_rejected_marker_5879_test.ts` —
  reviewer: met — reason: a 401 that `gh` sees now reaches the probe within
  about 15 seconds, as git's does. The agent's own call is not retried, so no
  write is repeated.
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts` —
  reviewer: partial — reason: external: GitHub's `pull_request` rule is applied
  by
  `deno run -A worker/deno/mod.ts repo-settings-harden --repo <owner/repo> --apply`,
  which an operator runs with an admin token. The worker does not check the
  branch's rules at launch.
- **unrequested** — three real-clock suites moved to the serial pass in
  `worker/deno/lib/parallel_unsafe_test_manifest.ts` — reviewer: unrequested —
  reason: the previous attempt's pre-push gate failed `deno task test:unit` on
  the unit time budget, which fails the run. The worker cannot raise this PR
  unless that gate passes.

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
