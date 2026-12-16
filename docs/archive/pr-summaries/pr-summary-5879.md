# PR Summary — Issue #5879

## Summary

This increment clears the three Standards Review violations that PR #5970 left
standing in its own #5879 code (`worker/deno/lib/agent_run_credential.ts`):

- **One owner for token redaction.** The new module-level
  `scrubTokens(text,
  tokens)` now owns one rule: mask each non-empty token's
  text as `<redacted token>`, then apply `redactSecrets`. Its three call sites
  are `RunCredential.#scrub`, the failed-request catch in
  `checkDefaultBranchPullRequestRule` and the failed-request catch in
  `probeInstallationToken`. The two inline copies lacked the non-empty guard. An
  empty token made `split("")` put `<redacted token>` between every character of
  the cause, so the diagnostic became unreadable.
- **No unreachable catch.** `provisionAgentGhCredential` no longer wraps the
  default-branch check in a `try/catch`. The production
  `checkDefaultBranchPullRequestRule` catches every error itself and reports it
  as `unknown`, and the seam's doc comment now says the check never throws.
- **Docs list every UNCHECKED cause.** `docs/THREAT-MODEL.md` R11,
  `docs/CONTAINMENT.md` and `docs/AGENT-ACCOUNTABILITY.md` now include "a failed
  request such as a network error" among the causes of
  `[SECURITY] [AGENT_DEFAULT_BRANCH_UNCHECKED]`, as the code already did.

Still open from earlier increments:

- the filesystem half of "cannot read broad credentials or App key";
- an agent launch on each container runtime;
- live GitHub evidence;
- applying the default-branch rule itself.

Part of #5879.

## Spec

### Intent and Rationale

- PR #5970 recorded these three violations in its own lines as "not fixed".
  Fleet review sends such a PR back, so this run fixes them, not new scope.
- Moving the guard into one helper fixes the empty-token garbling at every call
  site at once. Adding the guard to each copy would have kept two copies of the
  rule.

### Essential Design Decisions

- The `checkDefaultBranch` seam's contract is "never throws". If an injected
  check did throw, `provisionAgentGhCredential` would now reject after the pair
  was minted, without stopping the credential. Only a test can inject such a
  check. The production check wraps its whole body in its own `try/catch`.
- `scrubTokens` is module-private. It has three production callers, and tests
  exercise it through the public check and probe.

### Undiscoverable Facts

- Intent revalidation, first line of the record: "Intent revalidation:
  unverified — reviewed main@bf4861ff38cf — since 2026-12-09T07:07:21Z (issue
  opened) — NOT verified: `hosts.yml` is named without a directory and is not a
  file at the root of main, so it was not checked". Classification: **partially
  superseded**. PRs #5933, #5938, #5944, #5962 and #5970 already delivered most
  of the issue. `hosts.yml` is the staged file under `GH_CONFIG_DIR`, and
  nothing on main contradicts the issue. The worker's check was unverified.
- The fleet reviewer's give-up-before-expiry finding (issue comment) was fixed
  on main earlier, by `#scheduleContinuedRetry` in `agent_run_credential.ts`.
- No container runtime (docker, podman, nerdctl, Apple `container`) is installed
  on this host.

## Evidence

Backend change; no UI file is touched.

```mermaid
flowchart LR
    S["RunCredential.#scrub"] --> T[scrubTokens]
    C["checkDefaultBranchPullRequestRule catch"] --> T
    P["probeInstallationToken catch"] --> T
    T -->|skip empty, mask each token| R[redactSecrets]
```

- **Security-fix regression test:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::checkDefaultBranchPullRequestRule keeps the cause of a failed request intact when the token is empty (Issue #5879)`.
  - Against the base `agent_run_credential.ts`, it and
    `worker/deno/tests/agent_run_credential_probe_5879_test.ts::probeInstallationToken keeps the cause of a failed request intact when the token is empty (Issue #5879)`
    failed, run with the new tests added and the library unchanged. The output
    was `17 passed | 2 failed`. The cause read
    `the rules request failed: c<redacted token>o<redacted token>n<redacted token>…`.
  - At the head both pass.
- **Original trigger closed.** The garbled cause came from `detail.split(token)`
  with no non-empty guard. At the head no inline copy is left: the only
  `"<redacted token>"` masking in the repository is inside `scrubTokens`, which
  skips an empty token. So no redaction site can garble a cause this way, and
  token text is still masked before `redactSecrets` at every site.
- **Production path for UNCHECKED:**
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning stays silent for a protected default branch and warns AGENT_DEFAULT_BRANCH_UNCHECKED when the rules request fails (Issue #5879)`.
  It now drives the production check over a fetch that rejects with the read
  token in its message. It asserts one UNCHECKED warning naming the repository
  and
  `the rules request failed: connection reset while sending <redacted token>`,
  with no token text in the warning.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped. Verify the
  agent can clone/fetch every repository in the installation (e.g. the whole
  NEAT-AI family for a NEAT-AI-examples issue) and that a push to any repository
  other than the issue's is rejected with 403. Verify normal git fetch/push,
  issue/PR operations, and permitted workflow edits; demonstrate
  other-repository writes rejected by GitHub authority using disposable
  authorised test repos where available (fixture tests otherwise, report
  unverified live evidence honestly)." — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::productionRunTokenMinter asks for exactly the repository and the capped permissions`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  — reviewer: partial — reason: the agent still runs as the worker's uid, so the
  staged `hosts.yml` and the App key stay readable by path (R11). Only
  `GH_CONFIG_DIR` and the environment are closed. Closing it needs the coding
  agent under a separate account on every runtime. The other-repository 403 and
  the multi-repository clone are fixture-only (two repositories), and no live
  evidence was gathered.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; new invocations use the renewed token, same
  repo/role only. Exercise expiry, transient failure, revoked token, concurrent
  runs, cancellation/cleanup, and fail-closed permanent failure. No real
  credentials in fixtures and no real-hour sleeps. Verify failed renewals never
  expose a wider token or trigger unsafe duplicate writes." — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`,
  `worker/deno/tests/agent_run_credential_5879_test.ts::a wider token at refresh is never written, the old pair stays, and the wider pair is revoked`
  — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs with measured
  enforcement and residual risks. A scoped token remains readable and is not a
  claim of complete credential or data-exfiltration isolation; R9 remains open."
  — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts::Issue #5879: on every supported runtime and provider the launch plan keeps the gh and provider mounts read-only, mounts no GitHub App key at the credential root and passes no GITHUB_APP_* env`,
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub, not the worker, keeps the agent write token off the default branch, and name the gaps (Issue #5879)`
  — reviewer: met — reason: I departed from the reviewer's verdict because it
  noted runtimes are covered "at the launch-plan level only — no container is
  started". external: an operator on a host with docker, podman and Apple
  `container` must run one agent launch on each, because none is installed here.
  The docs and R9 parts are met.
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step." — evidence: one helper and one removed
  catch in `worker/deno/lib/agent_run_credential.ts`, two tests and three doc
  sentences — reviewer: met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)`
  — reviewer: partial — reason: external. The worker warns before every launch
  whose write token can push, but it does not apply the rule. An operator must
  run `repo-settings-harden --apply` with an admin token on each repository.
  Classic-only protection and bypass actors are not read.
- **unrequested** — removal of the `try/catch` around `checkDefaultBranch` in
  `provisionAgentGhCredential` — reviewer: unrequested — reason: it clears PR
  #5970's recorded dead-code violation in this issue's own code. It changes no
  production behaviour, because the production check never throws.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A code change owes a docs change: the previous PR summary
  described the removed catch, the old test name and the "not fixed" violations
  — evidence: `docs/archive/pr-summaries/pr-summary-5879.md` — reason: fixed in
  this diff (this summary replaces it and names the owner `scrubTokens` and its
  three call sites).
- **clean** — The reviewer checked these and found them compliant:
  - DRY: `scrubTokens` is the only token-masking copy.
  - The removed catch was dead code: the production check's whole body is in its
    own `try/catch`.
  - Redaction still covers every sink.
  - The three doc restatements give the same list, and "never throws" is backed
    by the code.
  - Named tests exist.
  - The tests are behavioural, with exact-value cause assertions and fixtures
    that carry the forbidden token.
  - The edited test still goes red without its code.
  - No `/tmp` literals, and Australian English.
  - Review-enforced rules checked: "Check where you insert" (`scrubTokens` sits
    above the `AttemptResult` doc comment; the new tests sit between complete
    tests) and "Documentation-drift tests" (no drift pin was removed).

## Test Plan

- Added
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::checkDefaultBranchPullRequestRule keeps the cause of a failed request intact when the token is empty (Issue #5879)`
  and
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts::probeInstallationToken keeps the cause of a failed request intact when the token is empty (Issue #5879)`.
  Both failed against the unchanged library (`17 passed | 2 failed`) and pass at
  the head.
- Edited
  `worker/deno/tests/agent_default_branch_check_5879_test.ts::provisioning stays silent for a protected default branch and warns AGENT_DEFAULT_BRANCH_UNCHECKED when the rules request fails (Issue #5879)`
  (renamed from "...when the check throws").
  - Obsolete: its second block injected a check that rejects. That path is gone,
    because the provisioning catch it reached was unreachable in production and
    is removed.
  - The block now drives the production check over a rejecting fetch. It keeps
    every other assertion: the outcome is provisioned, there is exactly one
    warning, it has the UNCHECKED prefix, and it names the repository and
    carries no token text.
  - The expected cause becomes the production check's
    `the rules request failed: …`. The first block, the protected branch, is
    unchanged.
- Results:
  - At the head, `deno task test:unit` over `agent_default_branch_check_5879`,
    `agent_run_credential_probe_5879` and
    `agent_write_token_default_branch_5879_docs`: 21 passed, 0 failed.
  - Before commit, the executor ran six suites, 36 passed, 0 failed:
    `agent_default_branch_check_5879`, `agent_run_credential_probe_5879`,
    `agent_run_credential_5879`, `agent_run_credential_transport_5879`,
    `agent_gh_config_dir_5879` and `credential_isolation_5849`.
  - The docs test and `credential_isolation_5849`: 10 passed, 0 failed.
    markdownlint on the three docs: 0 issues.
  - `timeout 1700 ./quality.sh < /dev/null` at `164db219ed` reported every stage
    PASSED, including deno tests (1531.8 s), lint, type check, fmt, semgrep,
    gitleaks and markdownlint; config integration and checkov were SKIPPED. The
    run hit the 1700 s cap (exit 124) after the last stage (deno fmt) and before
    the script printed its `Result:` line, so the overall verdict line was not
    observed.
    <!-- vibe-quality-gate-skipped reason="every stage reported PASSED but the 1700 s cap ended the script before its Result line; the worker re-runs the gate before the PR is raised" -->
- Not done:
  - no container runtime was exercised;
  - no live GitHub repository was used;
  - the agent still runs as the worker's uid, so the staged `hosts.yml` and the
    App key remain readable by path.
