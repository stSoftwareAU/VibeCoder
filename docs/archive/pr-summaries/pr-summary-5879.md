# PR Summary — Issue #5879

## Summary

This increment removes one residual that R11 recorded: "the worker does not
check the branch's rules before launch". On a claimed-issue run with a
configured GitHub App, if GitHub granted the run's write token
`contents: write`, `provisionAgentGhCredential`
(`worker/deno/lib/agent_run_credential.ts`) now reads the target repository's
default-branch rules just before the agent launches. It uses the run's
installation-wide read token, through the new
`checkDefaultBranchPullRequestRule`: `GET /repos/{repo}`, then
`GET /repos/{repo}/rules/branches/{branch}`.

- No `pull_request` rule applies: it logs
  `[SECURITY] [AGENT_DEFAULT_BRANCH_UNPROTECTED]`, naming the repository, the
  branch and `repo-settings-harden --apply`.
- The rules cannot be read: it logs
  `[SECURITY] [AGENT_DEFAULT_BRANCH_UNCHECKED]` with a redacted cause. This
  covers an error status, a malformed response (a body that is not a list, or a
  rule with no string `type`), 100 or more rules, a thrown error, or a check
  that throws.

The agent still launches in both cases. The gate reads the new
`RunCredential.grantedWritePermissions()`, which returns what GitHub granted the
first write token, not the role ceiling. R11 in `docs/THREAT-MODEL.md`, the Rule
of Two section of `docs/AGENT-ACCOUNTABILITY.md` and a new "Default-branch
check" bullet in `docs/CONTAINMENT.md` describe the check. Both warning markers
are exported constants that the docs test imports.

Still open: the filesystem half of "cannot read broad credentials or App key",
the per-runtime check, live GitHub evidence and the default-branch rule itself.

Part of #5879.

## Spec

### Intent and Rationale

- The default-branch rule is what keeps the write token off the default branch,
  so the trusted orchestrator now looks for it on every launch whose token can
  push, instead of leaving it to an operator sweep.
- The read token is used because it already holds `metadata: read` for every
  installation repository, so no new mint or permission is needed.

### Essential Design Decisions

- The check warns and never refuses the launch. Refusing would halt work on
  every repository without the rule, and `repo-settings-harden` deliberately
  skips direct-push and opted-out branches. The issue states no outcome for an
  unprotected branch beyond "protect it", so this run records the gap at each
  launch instead of stopping fleet work.
- A partial, failed or malformed read is `unknown`, never `protected`: 100 or
  more returned rules count as partial, and one rule with no string `type` makes
  the whole response malformed, even beside a `pull_request` rule.
- The check is gated on what GitHub granted (`grantedWritePermissions()`), not
  on the role ceiling. An issue-role run on an installation that holds only
  `contents: read` cannot push, so it is not warned.
- The rules endpoint reports rulesets only. A branch protected only by classic
  branch protection reads as unprotected, and bypass actors are not checked. The
  docs say both.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@9437d101e5c0 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. The worker's check was unverified.
  - This branch starts at `9437d101e`, the merge of #5962, the latest #5879
    increment.
  - Earlier increments (#5885 to #5962) delivered the token pair, refresh,
    probe, transport and `GH_CONFIG_DIR` work recorded below.
  - The fleet reviewer's give-up-before-expiry finding (issue comment) is
    already fixed on main by `#scheduleContinuedRetry` and
    `DEFAULT_CONTINUED_RETRY_MS` in `agent_run_credential.ts`.
  - Nothing contradicts the issue. The repository has no `INTENT.md`.
    `hosts.yml` is the staged file under `GH_CONFIG_DIR`.
- No container runtime (docker, podman, nerdctl, Apple `container`) is installed
  on this host, so no agent was launched in a container.

## Evidence

Backend change; no UI file is touched.

```mermaid
flowchart LR
    P[provisionAgentGhCredential] -->|mint + verify pair| C[RunCredential]
    P -->|granted contents: write| K[checkDefaultBranchPullRequestRule]
    K -->|read token| R["GET repos/{repo} → default_branch"]
    R --> B["GET rules/branches/{branch}"]
    B -->|pull_request rule| OK[silent]
    B -->|no rule| W1["warn AGENT_DEFAULT_BRANCH_UNPROTECTED"]
    B -->|error / malformed / untyped rule / ≥100 rules| W2["warn AGENT_DEFAULT_BRANCH_UNCHECKED"]
    OK --> L[agent launches]
    W1 --> L
    W2 --> L
```

- **Security-fix regression test:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`.
  - With `origin/main:worker/deno/lib/agent_run_credential.ts` in place, it
    fails by assertion (`AssertionError: Values are not equal`), because base
    provisioning emits no warning. The new exports are read through a namespace
    import, so the file still loads against the base module.
  - It passes at the head.
- **Review fixes, red then green.** With the previous commit's
  `agent_run_credential.ts` (before `f9271f07b9`) restored,
  `deno test --no-check -A tests/agent_default_branch_check_5879_test.ts` gave 5
  passed and 2 failed, by assertion:
  - `checkDefaultBranchPullRequestRule reports unknown, never protected, when the rules cannot be read or the response is malformed (Issue #5879)`
    failed on the untyped-rule cases;
  - `a run whose write token GitHub did not grant contents: write is not checked: a discussion-role run, and an issue-role run on an installation without contents: write (Issue #5879)`
    failed on the issue-role run with a `contents: read` grant.
  - With the fix, all 7 pass.
- **Production wiring:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning with no check injected reads the default branch rules through the production check with the read token (Issue #5879)`.
  With no check injected and `globalThis.fetch` stubbed, it asserts exactly one
  UNPROTECTED warning naming `acme/widgets` and `trunk/x`.
- **Original trigger closed.** At the base, a write-capable agent launched with
  nothing looking at the default branch's rules, so a repository without a
  `pull_request` rule went unreported.
  - At the head, every claimed-issue launch with a configured App and a write
    token granted `contents: write` runs the check before the provisioned result
    is returned.
  - Every outcome other than a confirmed `pull_request` rule in a well-formed
    response produces a `[SECURITY]` warning, including a thrown error.
  - The check is skipped only on runs with no App, no single target, or a write
    token without `contents: write`. None of those can push.
  - That closes the "does not check" residual. It does not stop a push to an
    unprotected branch: GitHub's rule does that, which is why that criterion
    stays `partial`.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5879: through the containment harness, a claimed-issue agent child holds only the per-run write token for exactly its repository, its read token is read-only, and neither the broad gh credential nor the App key reaches it`
  — reviewer: partial — reason: the agent's environment, launch plan and
  `GH_CONFIG_DIR` hold no broad credential. But the agent still runs as the
  worker's uid, so the staged `hosts.yml` and the App key can still be read by
  path (R11). Closing this needs the coding agent to run under a separate
  account on every runtime.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter asks for exactly the repository and the capped permissions`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunReadTokenMinter asks for no repository list and read-only permissions, and GitHub reports none`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter caps the request to the installation's own permissions`
  — reviewer: met
- **partial** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met — reason: departing from the reviewer's "met (fixture only)".
  Only a fixture (a local git-http-backend standing in for GitHub) covers this,
  and it clones one other repository, not every repository in the installation.
  There is no live GitHub evidence of cloning them all or of a 403 on push.
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits; demonstrate other-repository writes rejected by GitHub
  authority using disposable authorised test repos where available (fixture
  tests otherwise, report unverified live evidence honestly)" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met — reason: no disposable authorised test repositories were
  available, so the criterion's fixture fallback applies. R11 in
  `docs/THREAT-MODEL.md` says live verification against GitHub was not done.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token pair across two expirations, same repository and role`
  — reviewer: met
- **met** — "new invocations use the renewed token, same repo/role only" —
  evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::one uninterrupted credential rotates the token pair across two expirations, same repository and role`,
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts::a refresh whose write token reaches a different repository ID under the same name is refused and revoked, and the first token stays in use (Issue #5879)`
  — reviewer: met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::permanent refresh failure warns redacted, keeps the old pair to its expiry, then removes the files`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::transient refresh failure is retried after the first delay and then succeeds`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::stop() after a failed series cancels the continued retry: no mint follows once GitHub recovers, and nothing is left pending`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::a wider token at refresh is never written, the old pair stays, and the wider pair is revoked`
  — reviewer: met — reason: the fixtures use `FakeClock` and synthetic tokens,
  and R11 records that the agent's failed call is not retried.
- **partial** — "Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture" —
  evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5879: on every supported runtime and provider the launch plan keeps the gh and provider mounts read-only, mounts no GitHub App key at the credential root and passes no GITHUB_APP_* env`
  — reviewer: partial — reason: external. Runtimes are covered only at the
  launch-plan level, because no docker, podman, nerdctl or Apple `container`
  runtime is installed on this host. A host with each runtime must run one agent
  launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md` ("Default-branch check" bullet) and
  `docs/AGENT-ACCOUNTABILITY.md`, pinned by
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)`
  — reviewer: partial — reason: the reviewer found `docs/CONTAINMENT.md` did not
  mention the new check. Its "Default-branch check" bullet was added in
  `f9271f07b9` after the review.
- **met** — "A scoped token remains readable and is not a claim of complete
  credential or data-exfiltration isolation; R9 remains open" — evidence: R9 and
  R11 stay Open in `docs/THREAT-MODEL.md`, and
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5849: the threat model records what the coding agent identity can read`
  — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: one check function, one accessor
  and one call site in `worker/deno/lib/agent_run_credential.ts`, no new switch,
  warn-only — reviewer: met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`
  — reviewer: partial — reason: external. The worker detects the missing rule
  and warns before every launch whose write token can push, but it neither
  applies the rule nor refuses the launch. Adding the rule is
  `repo-settings-harden --apply` with an admin token, which an operator runs per
  repository. Classic-only protection and ruleset bypass actors are not read.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: a missing key is a malformed response. A
  rule entry with no `type` was read as "not a pull_request rule", so an untyped
  list logged UNPROTECTED — evidence:
  `worker/deno/lib/agent_run_credential.ts:1151` — reason: fixed in this diff.
  Any entry without a string `type` now makes the result `unknown`, and the
  table test has two untyped cases.
- **violation** — Prose about the PR's own change: the docs and the warning said
  the check runs when the write token "carries `contents: write`", but the gate
  read the role ceiling — evidence:
  `worker/deno/lib/agent_run_credential.ts:1536` — reason: fixed in this diff.
  The gate now reads `grantedWritePermissions()`, and the test covers an
  issue-role run with a `contents: read` grant.
- **violation** — A failure-reason test asserts the cause: the repository-read
  failure was asserted only by its marker prefix — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts:353` — reason:
  fixed in this diff. The test asserts
  `GitHub API returned 401 reading acme/widgets`, and the table test adds a 403
  case with its exact cause.
- **clean** — The reviewer checked these and found them compliant:
  - secret redaction on both catch paths;
  - fail-closed direction (a failed or partial read is `unknown`);
  - documentation-drift tests are section-scoped and use live-imported markers
    (review-enforced);
  - "Check where you insert" (review-enforced);
  - A Code Change Owes a Docs Change (no surviving "does not check the branch's
    rules" wording);
  - named tests exist;
  - test rules: no dummy or "how" tests, refusal fixtures with controls,
    production default wiring through stubbed `fetch`, the new precondition does
    not stop existing tests short;
  - no `/tmp` literals or sleeps; Australian English; only #5879 cited.

## Test Plan

- `worker/deno/tests/agent_default_branch_check_5879_test.ts`, a new file with 7
  tests:
  - the direct check reports protected, unprotected, and unknown with an exact
    cause for:
    - a 404 on the rules request or a 403 on the repository request;
    - no default branch;
    - a non-list body;
    - two untyped-rule bodies, one beside a `pull_request` rule;
    - 100 rules;
    - a thrown error, with the token redacted.
  - provisioning with the composed check: UNPROTECTED only with the read token.
    A write-token-only fake yields UNCHECKED, and the test asserts its cause.
  - silent for a protected branch, and UNCHECKED with redaction when the check
    throws.
  - the production default through stubbed `globalThis.fetch`.
  - no warning for a `question` run or an issue-role run granted only
    `contents: read`. The positive control is an issue-role run granted
    `contents: write`, which warns once.
- Edited existing tests: `worker/deno/tests/agent_gh_config_dir_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` and
  `worker/deno/tests/credential_isolation_5849_test.ts`. Each only adds a
  `checkDefaultBranch` stub returning `protected` to provisioning deps that
  reach a successful mint, so no unit test calls api.github.com. No expectation
  changed, and each still asserts what it did before.
- Edited `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts`.
  The pin "does not check the branch's rules before launch" is obsolete because
  this diff adds the check. It is replaced by the two imported markers, "still
  launches the agent" and "classic branch protection reads as unprotected". The
  other pins are unchanged.
- Results at `f9271f07b9`:
  - `deno task test:unit` over the new file, `agent_run_credential_5879`,
    `agent_run_credential_probe_5879`, `agent_gh_config_dir_5879`,
    `credential_isolation_5849` and `agent_run_credential_spawn_5879`: 31
    passed, 0 failed.
  - The docs test with `credential_isolation_5849`: 10 passed, 0 failed.
  - `./quality.sh < /dev/null`: `Result: PASSED (with skipped checks)`.
    `config integration` and `checkov` were skipped by the script.
- Re-check at `43ba330576` (only this summary changed after `f9271f07b9`):
  - `deno test -A` over the eight `*_5879` and `credential_isolation_5849` test
    files: 71 passed, 0 failed.
  - `deno task pr-summary-check`: 0 gates blocked, 0 not checked.
  - `timeout 900 ./quality.sh < /dev/null` stopped at the 900 s limit in its
    test stage. Every stage before it passed. The result at `f9271f07b9` above
    still holds because no code changed since then.
    <!-- vibe-quality-gate-skipped reason="the full test stage overran the 900 s bound on this host; the touched test files passed and the worker re-runs the gate before the PR is raised" -->
- Not done:
  - no container runtime was exercised;
  - no live GitHub repository was used;
  - the check was not run against a real repository's rules endpoint.
