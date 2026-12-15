# PR Summary — Issue #5879

## Summary

This increment removes one residual that R11 recorded: "the worker does not
check the branch's rules before launch". On a claimed-issue run with a
configured GitHub App, if the write token's role ceiling carries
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
  covers an error status, a malformed response, 100 or more rules, a thrown
  error, or a check that throws.

The agent still launches in both cases. R11 in `docs/THREAT-MODEL.md` and the
Rule of Two section of `docs/AGENT-ACCOUNTABILITY.md` describe the check, and
both warning markers are exported constants that the docs test imports.

The filesystem half of "cannot read broad credentials or App key", the
per-runtime check and the default-branch rule itself remain open. Part of #5879.

## Spec

### Intent and Rationale

- The default-branch rule is what keeps the write token off the default branch,
  so the trusted orchestrator now looks for it on every write-capable launch
  rather than leaving it to an operator sweep.
- The read token is used because it already holds `metadata: read` for every
  installation repository, so no new mint or permission is needed.

### Essential Design Decisions

- The check warns and never refuses the launch. Refusing would halt work on
  every repository without the rule, and `repo-settings-harden` deliberately
  skips direct-push and opted-out branches. The issue states no outcome for an
  unprotected branch beyond "protect it", so this run records the gap per launch
  instead of stopping fleet work.
- A partial or failed read is `unknown`, never `protected`: 100 or more returned
  rules count as partial.
- The check is gated on the role ceiling (`ceiling.contents === "write"`), not
  on what GitHub granted, so a narrower installation grant can still produce a
  warning.
- The rules endpoint reports rulesets only. A branch protected only by classic
  branch protection reads as unprotected, and bypass actors are not checked.
  Both docs say so.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@9437d101e5c0 — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. The worker's check was unverified. This branch starts at
  `9437d101e`, the merge of #5962, the latest #5879 increment. Earlier
  increments (#5885 through #5962) delivered the token pair, refresh, probe,
  transport and `GH_CONFIG_DIR` work recorded below. The fleet reviewer's
  give-up-before-expiry finding (issue comment) is already fixed on main:
  `#scheduleContinuedRetry` and `DEFAULT_CONTINUED_RETRY_MS` in
  `agent_run_credential.ts`. Nothing contradicts the issue. The repository has
  no `INTENT.md`. `hosts.yml` is the staged file under `GH_CONFIG_DIR`.
- No container runtime (docker, podman, nerdctl, Apple `container`) is installed
  on this host, so no agent was launched in a container.

## Evidence

Backend change; no UI file is touched.

```mermaid
flowchart LR
    P[provisionAgentGhCredential] -->|mint + verify pair| C[RunCredential]
    P -->|contents: write ceiling| K[checkDefaultBranchPullRequestRule]
    K -->|read token| R["GET repos/{repo} → default_branch"]
    R --> B["GET rules/branches/{branch}"]
    B -->|pull_request rule| OK[silent]
    B -->|no rule| W1["warn AGENT_DEFAULT_BRANCH_UNPROTECTED"]
    B -->|error / malformed / ≥100 rules| W2["warn AGENT_DEFAULT_BRANCH_UNCHECKED"]
    OK --> L[agent launches]
    W1 --> L
    W2 --> L
```

- **Security-fix regression test:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`.
  - With `origin/main:worker/deno/lib/agent_run_credential.ts` copied in place,
    `deno test --no-check -A --filter <name>` runs each cited test and fails it
    by assertion: `AssertionError: Values are not equal`, because base
    provisioning emits no warning. The new exports are read through a namespace
    import, so the file still loads against the base module.
  - At the head the file passes: `ok | 7 passed | 0 failed`.
- **Production wiring:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning with no check injected reads the default branch rules through the production check with the read token (Issue #5879)`.
  With no check injected and `globalThis.fetch` stubbed, it asserts exactly one
  UNPROTECTED warning naming `acme/widgets` and `trunk/x`.
- **Original trigger closed.** At the base, a write-capable agent launched with
  nothing looking at the default branch's rules, so a repository without a
  `pull_request` rule went unreported. At the head, every claimed-issue launch
  with a configured App and a `contents: write` ceiling runs the check first,
  before the provisioned result is returned. Every outcome other than a
  confirmed `pull_request` rule produces a `[SECURITY]` warning, including a
  thrown error. The check can be skipped only on runs with no App, no single
  target, or a discussion-role ceiling, and none of those has a write token that
  can push. That closes the "does not check" residual. It does not stop a push
  to an unprotected branch: GitHub's rule does that, which is why the criterion
  stays `partial`.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` (earlier increments) —
  reviewer: partial — reason: the agent's environment and `GH_CONFIG_DIR` hold
  no broad credential, but the agent still runs as the worker's uid. The staged
  `hosts.yml` and the App key therefore stay readable by path (R11). Closing
  this needs the coding agent launched under a separate account on every
  runtime; this diff does not touch it.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter asks for exactly the repository and the capped permissions`
  (earlier increment) — reviewer: met
- **partial** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence: `worker/deno/tests/agent_run_credential_transport_5879_test.ts`
  (earlier increment) — reviewer: met — reason: the reviewer rated it met by
  fixture. It stays `partial` here because there is no live disposable-repo
  evidence, only the issue's stated fixture fallback, which R11 reports.
- **partial** — "Verify normal git fetch/push, issue/PR operations, and
  permitted workflow edits; demonstrate other-repository writes rejected by
  GitHub authority using disposable authorised test repos where available
  (fixture tests otherwise, report unverified live evidence honestly)" —
  evidence: `worker/deno/tests/agent_run_credential_transport_5879_test.ts`
  (earlier increment) — reviewer: met — reason: as above, fixture-only. Live
  evidence against GitHub was not gathered, and R11 says so.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` (earlier
  increment) — reviewer: met
- **met** — "Exercise expiry, transient failure, revoked token, concurrent runs,
  cancellation/cleanup, and fail-closed permanent failure. No real credentials
  in fixtures and no real-hour sleeps. Verify failed renewals never expose a
  wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` (earlier
  increments) — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture" —
  evidence: `worker/deno/tests/credential_isolation_5849_test.ts` (launch plan
  for every runtime and provider) — reviewer: partial — reason: external: no
  docker, podman, nerdctl or Apple `container` runtime is installed on this
  host, so no agent was launched in a container. A host with each runtime must
  run one agent launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11 and `docs/AGENT-ACCOUNTABILITY.md`, pinned by
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)`
  — reviewer: met
- **met** — "A scoped token remains readable and is not a claim of complete
  credential or data-exfiltration isolation; R9 remains open" — evidence: R11
  stays Open in `docs/THREAT-MODEL.md`, and R9 is untouched — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: one function and one call site
  in `worker/deno/lib/agent_run_credential.ts`, no new switch — reviewer: met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`
  — reviewer: partial — reason: the worker now detects and warns before every
  write-capable launch but does not refuse it. Adding the rule is
  `repo-settings-harden --apply` with an admin token (external: an operator runs
  it per repository). Classic-only protection and ruleset bypass actors are not
  read.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without it:
  the production default checker had no test — evidence:
  `worker/deno/lib/agent_run_credential.ts:1455` — reason: fixed in this diff.
  `provisioning with no check injected reads the default branch rules through the production check with the read token (Issue #5879)`
  now drives it.
- **violation** — Documentation-drift tests take markers from the live module,
  not retyped literals — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts:48` —
  reason: fixed in this diff. `AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER` and
  `AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER` are exported, and the test imports
  them.
- **violation** — "How" tests: provisioning tests asserted recorded call counts
  and arguments on an injected fake — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts:260` — reason:
  fixed in this diff. The injected check is composed from the real function and
  a token-aware fake, and assertions are on the warnings. A write-token control
  yields UNCHECKED.
- **violation** — Prose about the PR's own change: the docs said "more than 100
  rules" where the code treats 100 as partial — evidence:
  `docs/THREAT-MODEL.md:269` — reason: fixed in this diff. The docs and the
  cause text now say "100 or more".
- **violation** — The PR summary still said the worker does not check the rule
  before launch — evidence: `docs/archive/pr-summaries/pr-summary-5879.md:194` —
  reason: fixed in this diff (this summary replaces it).
- **clean** — Secret redaction on both catch paths; fail loud (a partial or
  failed read is `unknown` and logged); Australian English; named tests exist;
  no host state, `/tmp` literal or network in tests; no assertion-free test;
  refusal cases assert their specific cause; the new precondition does not stop
  existing tests short (they inject a protected check); drift-test pins are
  section-scoped (review-enforced rules checked: drift-test markers from live
  code, "how" tests refused, prose about the PR's own change). Optional, not
  chased: the ceiling-vs-grant gate and warning volume on deliberate direct-push
  repositories.

## Test Plan

- Added `worker/deno/tests/agent_default_branch_check_5879_test.ts`, 7 tests:
  - the direct check: protected, unprotected, and unknown for a 404, no default
    branch, a non-list body, 100 rules, or a thrown error with the token
    redacted;
  - provisioning with the composed check: UNPROTECTED only with the read token,
    and UNCHECKED with a write-token-only fake;
  - silent for a protected branch, and UNCHECKED with redaction when the check
    throws;
  - the production default through stubbed `globalThis.fetch`;
  - no warning for a discussion-role run (phase `question`), with a positive
    control where the same setup and phase `undefined` does warn.
- Edited existing tests: `worker/deno/tests/agent_gh_config_dir_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` and
  `worker/deno/tests/credential_isolation_5849_test.ts`. Each only adds a
  `checkDefaultBranch` stub returning `protected` to provisioning deps that
  reach a successful mint, so no unit test calls api.github.com. No expectation
  changed, and each still asserts what it did before.
- Edited `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts`.
  The pin "does not check the branch's rules before launch" is obsolete: this
  diff adds the check. It is replaced by the two imported markers, "still
  launches the agent" and "classic branch protection reads as unprotected". The
  other pins are unchanged.
- Results at the head:
  - `deno task test:unit` over the new file, the docs test,
    `agent_run_credential_5879`, `agent_run_credential_spawn_5879` and
    `agent_gh_config_dir_5879`: 22 passed in the parallel pass and 31 in the
    serial pass, 0 failed.
  - `deno test -A tests/agent_default_branch_check_5879_test.ts`: 7 passed.
  - Red on base: each cited test runs and fails by assertion.
  - `./quality.sh < /dev/null`: `Result: PASSED (with skipped checks)`.
    `config integration` and `checkov` were skipped.
- Not done: no container runtime was exercised, no live GitHub repository was
  used, and the check was not run against a real repository's rules endpoint.
