# PR Summary — Issue #5879

## Summary

The agent's per-run write token now follows the run's role. Before this change
every run got `contents`, `pull_requests`, `issues` and `workflows` write. That
included runs whose prompts forbid branches, commits and pull requests.

- **Discussion roles** (`question`, `planning`, `grill_me`) now get
  `issues:
  write` only. `contents`, `pull_requests`, `metadata`, `actions`,
  `checks` and `statuses` are read, and there is no `workflows`. Such a run
  cannot push, edit a workflow or open a pull request.
- **Every other phase** keeps the issue-role ceiling, the only one with
  `workflows: write`.

The same ceiling decides what is minted and what is accepted, so a token GitHub
grants wider than the role allows is refused and revoked. Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for "the minimum permissions required by the trusted role" and
  "`workflows: write` only where the role permits workflow edits". Three runner
  phases have prompts that forbid branches, commits and pull requests
  (`prompts/question/prompt.md:38`, `prompts/planning/prompt.md:14`,
  `prompts/grill-me/prompt.md:10`), so they need no push or workflow permission.
- One owner decides the rule: `agentWriteCeilingForPhase` in
  `worker/deno/lib/agent_run_credential.ts`. `provisionAgentGhCredential` passes
  its result to the write minter (the request) and to `startRunCredential` (the
  verification of each token, first and refreshed). The runner passes its
  `phase` in `worker/deno/lib/claude_runner.ts`.

### Essential Design Decisions

- **A short list of no-push roles, not a list of workflow-editing roles.** An
  unknown or missing phase keeps the issue-role ceiling, so an authorised
  workflow push in a phase not yet classified is never refused. The issue also
  says "Preserve … authorised workflow edits". The trade-off: phases outside the
  three still carry `workflows: write`.
- **The discussion roles keep `issues: write`.** Planning files sub-issues, and
  question and grill-me comment and edit the issue body.
- **`phase` is a required field on `provisionAgentGhCredential`**
  (`string | undefined`), so a new caller cannot silently omit the role.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@64ec74fe97a1 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. Since the worker's check was
  unverified, the commits on main in that window were reviewed here. The files
  this PR touches were changed only by this issue's own merged increments
  (#5885, #5910, #5913, #5918) and the #5849 verification PRs. None contradicts
  this change.
- Planning's critique and publish turns also run as `phase: "planning"`, and
  they need only `issues: write`.

## Evidence

Backend only: no UI file changes.

```mermaid
flowchart LR
    P["runner phase"] --> F{"agentWriteCeilingForPhase"}
    F -- "question / planning / grill_me" --> D["discussion ceiling<br/>issues: write, rest read,<br/>no workflows"]
    F -- "any other or none" --> I["issue-role ceiling<br/>incl. workflows: write"]
    D --> M["mint request"]
    I --> M
    D --> V["verify first and refreshed tokens"]
    I --> V
```

- Regression tests:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::the write mint follows the run's role: a question run gets no workflows or push permission, an execute run keeps workflows: write (Issue #5879)`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential asks for the discussion ceiling for every discussion phase (question, planning, grill_me) and the issue-role ceiling otherwise (Issue #5879)`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a discussion-phase launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`
  - All three were observed failing against main's `agent_run_credential.ts` and
    `claude_runner.ts`. The question-phase mint asked for `contents: write`,
    `pull_requests: write` and `workflows: write`, and the wide token was
    provisioned instead of refused. All three pass at the head.
- **Original trigger closed.** A question, planning or grill-me run's write
  token now carries no `workflows` and no write on `contents` or
  `pull_requests`.
  - GitHub refuses a push, a workflow edit or a pull request from that run.
  - No trivial bypass: the request and the check use the same ceiling, and a
    refresh is held to the first token's granted permissions. A token GitHub
    grants wider is refused before launch and revoked.
  - The phase comes from trusted worker code (the processor's runner call),
    never from agent output.
- Issues cited as provenance: #5879 (Isolate each LLM run with a
  single-repository GitHub App token and automatic renewal).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: partial —
  reason: role capping is now role-specific for the discussion phases. Still
  outstanding:
  - The staged `hosts.yml` and the App key are readable by the agent's uid
    (R11).
  - Phases outside the three discussion roles (`clarification`, `security_scan`,
    the idle scans and others) still get `workflows: write`.
  - Default-branch protection of the target repository is not set by this code.
  - The 403 for a push to another repository comes from the fixture only.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts` — reviewer: met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md`,
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: partial —
  reason: the docs now state both role ceilings. The existing harness passes,
  but no container was started on any runtime: this host has none.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without it:
  the verification ceiling for a discussion role was untested — evidence:
  `worker/deno/lib/agent_run_credential.ts:1162` — reason: fixed in this diff. A
  new test drives a question-phase launch whose minted token carries
  `contents: write` or `workflows: write`, asserts the
  `[AGENT_GH_TOKEN_MINT_FAILED]` refusal and the revocation, and includes
  allowed controls.
- **violation** — Every outcome of a branch you add needs a test: `planning` and
  `grill_me` were untested — evidence:
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts:494` — reason:
  fixed in this diff. A new test drives every discussion phase, `execute` and no
  phase through production provisioning.
- **violation** — The PR summary contradicted the diff (it still listed
  `workflows: write` as ungated) — evidence:
  `docs/archive/pr-summaries/pr-summary-5879.md:101` — reason: fixed in this
  diff; the summary was rewritten for this head.
- **clean** — Review-enforced rules checked:
  - Check where you insert.
  - Documentation-drift rule (no drift test added).
  - Doc prose matches head code.
  - Explicit input in the type.
  - Nothing exists only for a test.
  - DRY, one owner: `agentWriteCeilingForPhase`.
  - Named tests exist.
  - Dummy and "how" tests.
  - Skip reason on each `ignore`.
  - Private temp directories.
  - Australian English.
  - Fail loud.
  - No existing test's expectation was edited.

## Test Plan

- Added:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::the write mint follows the run's role: a question run gets no workflows or push permission, an execute run keeps workflows: write (Issue #5879)`.
    This test goes through the real `runClaudeWithTimeout` entry point, so it
    covers the runner wiring.
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential asks for the discussion ceiling for every discussion phase (question, planning, grill_me) and the issue-role ceiling otherwise (Issue #5879)`.
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a discussion-phase launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`.
    It includes a provisioned control with the exact discussion permissions, and
    the same wide token provisioned for `execute`.
- Existing tests edited:
  - `phase: undefined,` was added to the 8 existing `provisionAgentGhCredential`
    calls, now that the field is required. They are in
    `worker/deno/tests/agent_run_credential_5879_test.ts`,
    `worker/deno/tests/agent_run_credential_probe_5879_test.ts` and
    `worker/deno/tests/credential_isolation_5849_test.ts`.
  - No assertion changed. An undefined phase keeps the issue-role ceiling, so
    each test still reaches the path it pins.
- The three new tests failed against main's production files, as described under
  Evidence.
- At the head, the credential test files passed (36 passed, 0 failed) on
  `deno task test:unit tests/agent_run_credential_5879_test.ts tests/agent_run_credential_spawn_5879_test.ts`.
- `./quality.sh`: passed on the final code (`deno tests`, `deno lint`,
  `deno type check`, `deno fmt`, semgrep, markdownlint and the rest). Config
  integration and checkov were skipped because their tools are not installed on
  this host.

Not done or not checked:

- The App key and `hosts.yml` remain readable by the agent's uid.
- `workflows: write` is still granted to phases outside the three discussion
  roles.
- No 403 from GitHub itself for a push to another repository.
- No container was started on any runtime (none is installed on this host).
- Repository-ID targeting.
- Default-branch protection of the target repository.
- A 401 retry on the agent's own call.
- #5861 coordination.
- CI on the head was not observed.
