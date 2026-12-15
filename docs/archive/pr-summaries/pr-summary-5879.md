# PR Summary — Issue #5879

## Summary

This increment closes one route to the installation-wide credential. On a
claimed-issue run with a configured GitHub App, the agent's `GH_CONFIG_DIR`
still named the worker's staged directory. A real `gh` run with `GH_TOKEN` unset
(`gh auth token`, `gh auth git-credential`) could return the staged broad token.

- **Per-run gh config directory.** `provisionAgentGhCredential`
  (`worker/deno/lib/agent_run_credential.ts`) now creates an empty 0700
  `gh-config` directory inside the run's credential directory. It hands that
  directory to the agent as `GH_CONFIG_DIR`, and `stop()` removes it. The gh
  guard shim pins `GH_CONFIG_DIR` from the provisioned environment
  (`gh_guard_shim.ts`, `pinnedEnv` from `opts.baseEnv`), so a caller that
  exports the staged directory is overridden on every call through the shim. A
  run with no single target repository, or with no App configured, keeps the
  staged directory as before.
- **Fail closed with the right cause.** If the directory cannot be created, the
  run stops the credential, which revokes both tokens. It removes the run
  directory and refuses the launch. The
  `[SECURITY]
  [AGENT_GH_TOKEN_MINT_FAILED]` reason says the tokens were minted
  but the directory could not be created, and points at the run directory, not
  at the App installation.
- **Docs.** R11 in `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md`
  and `docs/AGENT-ACCOUNTABILITY.md` describe the per-run directory. Statements
  that the wrapper always pins the worker's own directory are scoped to the runs
  where that still holds. They are in `SECURITY.md`, the module headers of
  `gh_credential_disclosure_guard.ts` and `gh_local_state_guard.ts`, and the
  comment and two refusal reasons in `gh_guard_decision.ts`.

The staged `hosts.yml` and the App key stay readable by path, because the agent
still runs as the worker's uid. Container runtimes were not exercised, and the
default-branch rule is applied by an operator. Part of #5879.

## Spec

### Intent and Rationale

- The agent's `gh` should authenticate only from the run's own token. Pointing
  `GH_CONFIG_DIR` at an empty directory removes the stored fallback without
  touching the worker's own `gh`, which keeps using the staged directory.

### Essential Design Decisions

- The directory lives inside the run's credential directory, so the existing
  `stop()` cleanup and concurrent-run isolation cover it. No new cleanup path
  was added.
- The failure keeps the `AGENT_GH_TOKEN_MINT_FAILED` marker, because
  `SECURITY.md` and consumers key on it for "the agent was not launched". Only
  the cause and the action text differ.
- `tests/agent_run_credential_5879_test.ts` moves to the serial pass (see
  `unrequested` below) instead of raising the shared `settle()` bound, so every
  other user of that fixture keeps its bound.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@dbebed40dad7 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. The worker's check was unverified, so this run listed commits
  through `gh api …/commits?path=` for `worker/deno/lib/github_app_auth.ts`,
  `worker/deno/lib/agent_run_credential.ts`, `docs/THREAT-MODEL.md`,
  `docs/CONTAINMENT.md` and `INTENT.md` since the issue opened. Each is an
  earlier #5879 increment (PRs #5885 through #5944) or #5849/#5905 verification
  and egress work. Main has since gained #5958 (#5860 deploy secrets) and #5959
  (#5946 discovery routing); neither touches these files. None contradicts the
  issue, and the repository has no `INTENT.md`. `hosts.yml` is the staged file
  under `GH_CONFIG_DIR` that this change routes around.
- `09d62a585c` is already on the remote branch, so the synthetic
  `ghs_SYNTHETIC_BROAD_5879` literal cannot be removed from history. A path
  allowlist in `.github/gitleaks.toml` clears it, following the file's existing
  pattern.

## Evidence

Backend change; no UI file is touched.

```mermaid
flowchart LR
    P[provisionAgentGhCredential] -->|mint + verify pair| C[RunCredential]
    P -->|mkdir 0700| D["run dir/gh-config (empty)"]
    D -->|GH_CONFIG_DIR| E[agent env]
    E -->|pinnedEnv| S[gh guard shim]
    S -->|GH_TOKEN = write token| G[real gh]
    D -. mkdir fails .-> F["stop(): revoke both, remove dir, refuse launch"]
```

- **Security-fix regression tests**, all in
  `worker/deno/tests/agent_gh_config_dir_5879_test.ts`:
  - `worker/deno/tests/agent_gh_config_dir_5879_test.ts::provisioning points the agent's GH_CONFIG_DIR at an empty per-run directory, never the staged hosts.yml (Issue #5879)`
  - `worker/deno/tests/agent_gh_config_dir_5879_test.ts::the real gh run with the agent's environment and GH_TOKEN unset cannot return the staged credential (Issue #5879)`
  - `worker/deno/tests/agent_gh_config_dir_5879_test.ts::a gh call through the shim built from the provisioned environment sees the per-run GH_CONFIG_DIR even when the caller exports the staged one (Issue #5879)`

  With `origin/main:worker/deno/lib/agent_run_credential.ts` copied in place,
  all three failed (0 passed, 3 failed). The first and third failed with
  `Expected actual: "…/staged" not to be: "…/staged"`, the second with
  `AssertionError: gh exited 0`. All three pass at the head.
- `worker/deno/tests/agent_gh_config_dir_5879_test.ts::a gh config directory that cannot be created fails the run with an accurate reason and revokes both minted tokens (Issue #5879)`.
  With the catch pointed back at `mintFailedReason`, it failed at the "gh config
  directory" assertion. It passes at the head.
- **Original trigger closed.** At the base, the agent's `GH_CONFIG_DIR` was the
  staged directory, so the real `gh` with `GH_TOKEN` unset printed the staged
  broad token. At the head, provisioning always overrides `GH_CONFIG_DIR` with
  the empty per-run directory before the environment is built. The shim re-pins
  that value on every call, so exporting the staged path before a shim call is
  overridden. The bypass that remains is not trivial, and R11 and
  `docs/CONTAINMENT.md` document it: the agent runs the real `gh` by absolute
  path with the staged directory exported, or reads `hosts.yml` directly. Both
  rely on the file still being readable by the shared uid. That is the open
  "cannot read broad credentials" criterion below, not a regression.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — "Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts`,
  `worker/deno/tests/agent_gh_config_dir_5879_test.ts::the real gh run with the agent's environment and GH_TOKEN unset cannot return the staged credential (Issue #5879)`
  — reviewer: partial — reason: this diff closes the environment route, so the
  agent's `GH_CONFIG_DIR` no longer names the staged credential. The agent still
  runs as the worker's uid, though, so the staged `hosts.yml` and the App key
  stay readable by path (R11). The reviewer rated the whole bullet partial for
  the environment half; the filesystem half is missing. Closing it needs the
  agent launched under a separate account on every runtime.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter asks for exactly the repository and the capped permissions`
  and
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none`
  (earlier increments, unchanged here) — reviewer: met
- **partial** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
  (earlier increment) — reviewer: partial — reason: the reviewer's partial is
  that the evidence is a fixture server, not live GitHub. The criterion's own
  wording accepts fixture tests where no disposable repositories exist, and R11
  says so. It stays `partial` because the reviewer did not agree it is met.
- **partial** — "Verify normal git fetch/push, issue/PR operations, and
  permitted workflow edits; demonstrate other-repository writes rejected by
  GitHub authority using disposable authorised test repos where available
  (fixture tests otherwise, report unverified live evidence honestly)" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  — reviewer: partial — reason: the reviewer's partial is the fixture-only
  evidence. That is the criterion's stated fallback, and R11 reports live
  verification as not done. It stays `partial` because the reviewer did not
  agree it is met.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`
  and
  `worker/deno/tests/agent_gh_config_dir_5879_test.ts::the real gh run with the agent's environment and GH_TOKEN unset cannot return the staged credential (Issue #5879)`
  — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture" —
  evidence: `worker/deno/tests/credential_isolation_5849_test.ts` (the existing
  harness, extended with the `GH_CONFIG_DIR` assertion) — reviewer: partial —
  reason: external: no docker, podman, nerdctl or Apple `container` runtime is
  installed on this host (`command -v` finds none, rechecked 2026-12-15), so no
  agent was launched in a container. A host with each runtime has to run one
  agent launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md`, `SECURITY.md`, `docs/AGENT-ACCOUNTABILITY.md` —
  reviewer: met
- **met** — "A scoped token remains readable and is not a claim of complete
  credential or data-exfiltration isolation; R9 remains open" — evidence: R11
  stays Open in `docs/THREAT-MODEL.md`, and R9 is untouched — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence:
  `worker/deno/lib/agent_run_credential.ts` (about 30 lines, no new switch) —
  reviewer: met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts` (an
  earlier increment), and live
  `gh api repos/stSoftwareAU/VibeCoder/rules/branches/main` lists a
  `pull_request` rule (2026-12-15) — reviewer: partial — reason: external: the
  `pull_request` rule is applied by `repo-settings-harden --apply` with an admin
  token, other fleet repositories were not checked, and the worker does not
  check the rule before launch.
- **unrequested** — `worker/deno/lib/gh_guard_decision.ts` rewords the
  credential-disclosure and local-state refusal reasons — reviewer: unrequested
  — reason: both said `gh` always authenticates from the worker's pinned
  directory, which this change makes false on a per-run-directory run.
- **unrequested** — `tests/agent_run_credential_5879_test.ts` moves to the
  serial pass in `worker/deno/lib/parallel_unsafe_test_manifest.ts`, and
  `.github/gitleaks.toml` allowlists `agent_gh_config_dir_5879_test.ts` —
  reviewer: unrequested — reason: these are not in the reviewed diff. Without
  them, `./quality.sh` failed on this branch. The rotation test ran out of
  `settle()` yields under the parallel pass, and gitleaks flagged the pushed
  synthetic literal.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Check where you insert: inserted sentences made "reads that
  file" point at the staged `hosts.yml` — evidence: `SECURITY.md:2145`,
  `docs/THREAT-MODEL.md:269` — reason: fixed in this diff (now "reads the
  write-token file").
- **violation** — A code change owes a docs change: sibling statements still
  said the wrapper always pins the worker's own `GH_CONFIG_DIR` — evidence:
  `worker/deno/lib/gh_guard_decision.ts:1020` — reason: fixed in this diff. The
  statements are in `SECURITY.md`, `gh_credential_disclosure_guard.ts`,
  `gh_local_state_guard.ts` and both reasons in `gh_guard_decision.ts`.
- **violation** — Every outcome of a branch you add needs a test: the
  `gh-config` creation catch had no test — evidence:
  `worker/deno/lib/agent_run_credential.ts:1377` — reason: fixed in this diff
  (`a gh config directory that cannot be created fails the run with an accurate reason and revokes both minted tokens (Issue #5879)`).
- **violation** — A failure reason names the cause: that catch reported a mint
  failure and told the operator to check the App installation — evidence:
  `worker/deno/lib/agent_run_credential.ts:1380` — reason: fixed in this diff
  (`ghConfigDirFailedReason`).
- **clean** — not recorded as a violation, a departure from the reviewer: it
  rated as a medium-confidence violation that the real-`gh` test at
  `worker/deno/tests/agent_gh_config_dir_5879_test.ts:218` is ignored when no
  `gh` is at a known path. The rule it cited (`CODING-STANDARDS.md:1643-1648`,
  "never skipped in silence") governs integration tests that drive one of the
  repository's scripts, and this test drives none. Its prerequisite is named in
  the comment above `REAL_GH`, Deno reports the skip as ignored, and the test
  ran and passed on this host. The environment assertions in the other two tests
  do not depend on `gh`.
- **clean** — the edited `credential_isolation_5849_test.ts` still fails without
  the overlay, and none of its assertions were removed. Review-enforced rules
  checked: check where you insert, the docs-prose rule on absolute claims,
  Australian English, nothing exists only for a test to read, a new test must go
  red without its change, a test must be able to fail on the wrong input, the
  stub mirrors the real callee, host state stays in temp directories, fail loud,
  and no secret exposure.

## Test Plan

- Added `worker/deno/tests/agent_gh_config_dir_5879_test.ts` (four tests, named
  under Evidence). The forbidden credential is planted in a staged `hosts.yml`.
  A staged-directory control proves it is reachable there, and the per-run
  directory proves it is not.
- Edited `worker/deno/tests/credential_isolation_5849_test.ts`: one comment
  reworded, plus three assertions (`GH_CONFIG_DIR` reaches the agent, is not the
  staged directory, and holds no `hosts.yml`). No assertion was removed.
- `deno test -A tests/agent_gh_config_dir_5879_test.ts tests/agent_run_credential_5879_test.ts tests/credential_isolation_5849_test.ts tests/parallel_unsafe_test_manifest_test.ts`
  from `worker/deno`: 74 passed, 0 failed. `deno task check:manifests`: 852
  passed, 0 failed, 1 ignored. `gh_guard_decision_test.ts` and
  `gh_credential_disclosure_guard_test.ts`: 81 passed, 0 failed.
- `./quality.sh < /dev/null` on `c004a9f471`:
  `Result: PASSED (with skipped
  checks)`. The skipped checks were config
  integration and checkov. The same gate on `09d62a585c` had failed on gitleaks
  and on the rotation test under the parallel pass; both are fixed above.

Not checked:

- No live GitHub run and no disposable repositories.
- No container start on any runtime.
- No measurement of whether an agent at the shared uid can still read the staged
  `hosts.yml` or the App key. The docs record that it can.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
