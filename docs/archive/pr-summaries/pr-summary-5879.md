# PR Summary — Issue #5879

## Summary

The twelve idle-task scans that run an agent now get the discussion write
ceiling: `best_practices`, `dead_code`, `deprecated_api`, `doc_coverage`,
`documentation_audit`, `format_drift`, `orphan_deps`,
`private_repo_reference_audit`, `retro`, `test_audit`, `github_actions_audit`
and `supply_chain_readiness`.

None of them pushes, edits a workflow or opens a pull request. Until now their
per-run write token carried the issue-role ceiling, with `contents`,
`pull_requests` and `workflows` write. They now get `issues: write`, with
`contents`, `pull_requests`, `metadata`, `actions`, `checks` and `statuses` read
and no `workflows`. A token GitHub grants wider than that is refused before
launch and revoked, as for the other discussion phases. Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for "the minimum permissions required by the trusted role" and
  "`workflows: write` only where the role permits workflow edits". The last
  increment's summary listed `dead_code`, `orphan_deps` and `doc_coverage` as
  no-push phases that still got `workflows: write`.
- Each of the twelve templates under `worker/deno/lib/idle_task_templates/`
  calls `runIdleTaskClaude` with its phase literal and `disallowedTools`
  including `Write` and `Edit`. Each matching `prompts/<phase>/prompt.md`
  forbids `git commit` and `git push` and files issues, never a pull request.
  `retro` only reads pull requests (`gh pr list`, `gh pr view`).
- Bash stays enabled in these scans, so the push restriction rests on the token
  ceiling: GitHub refuses the push.

### Essential Design Decisions

- The rule still has one owner: `DISCUSSION_PHASES` and
  `agentWriteCeilingForPhase` in `worker/deno/lib/agent_run_credential.ts`. The
  same ceiling is used for the mint request and to verify every token, first and
  refreshed.
- It stays a closed list of no-push phases. An unknown or missing phase keeps
  the issue-role ceiling, so an authorised workflow push in a phase nobody has
  classified is never refused. Phases that open pull requests (`execute`,
  `spelling_fix`, `bump_deps`, `baseline_quality` and the like) keep the
  issue-role ceiling.
- `DISCUSSION_PHASES` is now exported so the docs-drift test reads the live set
  rather than retyping it.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@a8114daa6c86 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**.
  - The worker's check was unverified. The branch was merged with main at
    a8114daa6; the main commits since the issue opened are this issue's own
    increments (#5885, #5910, #5913, #5918, #5920, #5923) and unrelated work
    (#5924, #5717 increments). None contradicts this change.
- Earlier increments, already merged, delivered:
  - the two-token pair with refresh, probe, revocation and continued retry;
  - the shim's per-call token file and git credential routing;
  - the discussion ceiling for `question`, `planning`, `grill_me`,
    `clarification`, `security_scan`, `summarise`, `health` and
    `duplicated_knowledge`.

  This PR does not change any of them.

## Evidence

Backend only: no UI file changes.

```mermaid
flowchart LR
    P["runner phase"] --> F{"in DISCUSSION_PHASES?"}
    F -- "discussion roles, no-push runner phases<br/>and the twelve idle-task scans" --> D["discussion ceiling<br/>issues: write, rest read,<br/>no workflows"]
    F -- "any other or none" --> I["issue-role ceiling<br/>incl. workflows: write"]
    D --> M["mint request + verification"]
    I --> M
```

- Regression tests:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::an idle-task scan run gets the discussion ceiling through runIdleTaskClaude: no workflows or push permission (Issue #5879)`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a no-push runner-phase launch (security_scan, clarification, summarise, health, duplicated_knowledge and the idle-task scans) when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`
  - Against the base `agent_run_credential.ts` (with only `DISCUSSION_PHASES`
    exported so the docs test compiles), the three touched test files ran
    `38 passed | 6 failed`: both tests above failed, as did the three docs tests
    and the `missingPhases` helper test. At the head they pass.
- **Original trigger closed.** A write token for any of the twelve scans now
  carries no `workflows` and no write on `contents` or `pull_requests`, so
  GitHub refuses a push, a workflow edit or a pull request from that run.
  - No trivial bypass: the mint request and the check of every token use the
    same ceiling, and a token GitHub grants wider is refused before launch and
    revoked.
  - The phase comes from trusted worker code (the literal at each template's
    `runIdleTaskClaude` call), never from agent output.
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
  reason: the agent runs as the worker's uid, so the staged `hosts.yml` and the
  App private key file stay readable from disk, and the 403 for another
  repository is shown only with fixtures, never live.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: missing — reason: the reviewer said "the diff does not touch
  refresh, expiry, revocation, concurrency or cleanup"; that was delivered by
  earlier merged increments of this issue, and the named test is tracked at the
  head.
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md`,
  `worker/deno/tests/agent_write_ceiling_5879_docs_test.ts` — reviewer: partial
  — reason: the docs list the twenty-phase ceiling, but no supported runtime or
  provider was exercised; no docker or podman is installed on this host.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met
- **unrequested** — the docs-drift test
  `worker/deno/tests/agent_write_ceiling_5879_docs_test.ts` — reviewer:
  unrequested — reason: the three docs restate the phase list, and **Change
  every copy of a twinned rule** asks for a test that fails when the copies
  disagree.
- **unrequested** — `DISCUSSION_PHASES` changed from `const` to `export const` —
  reviewer: unrequested — reason: the docs-drift test imports the live set
  instead of retyping it.
- **unrequested** — `docs/CONTAINMENT.md` re-wraps the unchanged "refused by
  GitHub itself with 403" sentence — reviewer: unrequested — reason: `deno fmt`
  re-flowed the paragraph after the phase list grew; the words are unchanged.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Checked and found compliant: the twelve phase literals match the
  templates' `runIdleTaskClaude` calls, each disables Write and Edit, and each
  prompt forbids push and pull requests; the call-site test drives the real
  `runIdleTaskClaude` with independent literal expectations and an `execute`
  control; the edited refusal test still fails without the code; the docs test
  narrows with `section()` before `flat()`, rejects duplicate or missing anchors
  and has a positive control; one owner (`agentWriteCeilingForPhase`);
  SECURITY.md, CONTAINMENT and THREAT-MODEL R11 list the same phases; no dummy
  or "how" tests; no dead code; review-enforced rules checked: dummy and "how"
  tests, reuse over reinvention, KISS/DRY, no `includes` over a whole file. An
  optional note that the docs-test titles said "exactly" while `unlistedPhases`
  reads only underscore-joined identifiers was fixed in this diff by narrowing
  the titles.

## Test Plan

- Added:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::an idle-task scan run gets the discussion ceiling through runIdleTaskClaude: no workflows or push permission (Issue #5879)`.
    It drives `runIdleTaskClaude` against a fake GitHub token endpoint with only
    the write allowlist seeded, and asserts the exact discussion permission set
    for all twelve phases; an `execute` control keeps `workflows` and `contents`
    write.
  - `worker/deno/tests/agent_write_ceiling_5879_docs_test.ts`: three tests that
    each restatement in `SECURITY.md`, `docs/CONTAINMENT.md` and
    `docs/THREAT-MODEL.md` R11 names every phase in `DISCUSSION_PHASES` and no
    underscore-joined identifier that keeps the issue-role ceiling, plus one
    test for each helper.
- Edited:
  `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a no-push runner-phase launch (…)`
  gained the twelve phases in its loop and a wider title. No assertion was
  removed; the earlier five phases are still checked.
- Red against the base lib and green at the head, as under Evidence. At the
  head,
  `deno task test:unit tests/agent_run_credential_5879_test.ts tests/agent_run_credential_spawn_5879_test.ts tests/agent_write_ceiling_5879_docs_test.ts tests/threat_model_docs_test.ts tests/containment_docs_test.ts < /dev/null`
  passed (66 passed, 0 failed).
- `./quality.sh < /dev/null` passed on fa98e1307. Config integration and checkov
  were skipped by the gate because their tools are not installed here.

Not done or not checked:

- The staged `hosts.yml` and the App key file remain readable by the agent's
  uid. Closing that needs the agent to run under a separate account.
- The default-branch protection check at launch is not implemented.
- No 403 from GitHub itself for a push to another repository.
- No container was started on any runtime; no docker or podman is installed.
- Repository-ID targeting, a 401 retry on the agent's own call, and #5861
  coordination.
- CI on the head was not observed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
