# PR Summary — Issue #5879

## Summary

Five more agent phases now get the discussion write ceiling:

- the security scan (`security_scan`);
- the clarity assessment (`clarification`);
- summarisation (`summarise`);
- the health and Fable probes (`health`);
- the duplicated-knowledge scan (`duplicated_knowledge`).

None of them pushes, edits a workflow or opens a pull request. Until now their
per-run write token carried the issue-role ceiling, with `contents`,
`pull_requests` and `workflows` write.

They now get `issues: write`, with `contents`, `pull_requests`, `metadata`,
`actions`, `checks` and `statuses` read and no `workflows`. A token GitHub
grants wider than that is refused before launch and revoked, as for the other
discussion phases. Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for "the minimum permissions required by the trusted role" and
  "`workflows: write` only where the role permits workflow edits". The last
  increment capped `question`, `planning` and `grill_me`. Its summary listed the
  security scan and clarification as phases that still got `workflows: write`.
- The security scan's prompt is read-only ("No `git add`, `git commit`, or
  `git push`", `prompts/security_scan/prompt.md:68`). It runs with Write, Edit,
  MultiEdit and NotebookEdit disabled (`SECURITY_SCAN_DISALLOWED_TOOLS`,
  `worker/deno/lib/security_scanner.ts:176`). It files findings with
  `gh issue create`, which `issues: write` covers.
- The clarity assessment (`worker/deno/lib/clarity_assessment.ts:459`) returns
  output that the worker parses (`parseClarityAssessmentOutput`). It needs no
  push.
- `summarise` runs with `SUMMARISE_DISALLOWED_TOOLS` (Bash, Write and Edit
  disabled, `worker/deno/lib/claude_runner.ts:5252`). It is text in, text out.
- `health` is the health check and the Fable probe. The only prompt for both is
  "Respond with exactly: OK" (`claude_runner.ts:4930`, `:5091`). Bash stays
  enabled there, so only the token ceiling stops a push.
- `duplicated_knowledge` runs twice:
  - The batch review has Bash, Write and Edit disabled and returns a JSON array
    (`worker/deno/lib/duplicate_scan_review.ts:47`).
  - The filing run (`duplicated_knowledge_template.ts:362`) has Write and Edit
    disabled. Its prompt is read-only and "files **issues**, never a PR"
    (`prompts/duplicated_knowledge/prompt.md:111`), using only `gh issue` and
    `gh label` calls, which `issues: write` covers.

### Essential Design Decisions

- The rule still has one owner: `DISCUSSION_PHASES` and
  `agentWriteCeilingForPhase` in `worker/deno/lib/agent_run_credential.ts`. The
  same ceiling is used for the mint request and to verify every token, first and
  refreshed.
- It stays a short list of no-push phases, not a list of workflow-editing
  phases. An unknown or missing phase keeps the issue-role ceiling, so an
  authorised workflow push in a phase nobody has classified is never refused.
  Only phases confirmed from code and prompt to never push were added. The doc
  comments now say the list is closed. Other no-push idle-task phases, such as
  `dead_code`, `orphan_deps` and `doc_coverage`, still get the issue-role
  ceiling.
- Bash stays enabled for the security scan, so the push restriction rests on the
  token ceiling (GitHub refuses the push), not on disabling tools.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@5f4ed62114d6 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**.
  - The worker's check was unverified. The `gh api` commit listing could not be
    run because the GitHub API rate limit was exhausted.
  - The main commits visible locally include this issue's own increments (#5910,
    #5913, #5918, #5920). None contradicts this change.
- Earlier increments, already merged, delivered:
  - the two-token pair with refresh, probe, revocation and continued retry;
  - the shim's per-call token file and git credential routing;
  - the discussion ceiling for `question`, `planning` and `grill_me`.

  This PR does not change any of them.

## Evidence

Backend only: no UI file changes.

```mermaid
flowchart LR
    P["runner phase"] --> F{"in DISCUSSION_PHASES?"}
    F -- "question / planning / grill_me /<br/>clarification / security_scan /<br/>summarise / health / duplicated_knowledge" --> D["discussion ceiling<br/>issues: write, rest read,<br/>no workflows"]
    F -- "any other or none" --> I["issue-role ceiling<br/>incl. workflows: write"]
    D --> M["mint request + verification"]
    I --> M
```

- Regression tests:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a no-push runner phase (security_scan, clarification, summarise, health, duplicated_knowledge) gets the discussion ceiling: no workflows or push permission (Issue #5879)`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a no-push runner-phase launch (security_scan, clarification, summarise, health, duplicated_knowledge) when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`
  - Each phase group was observed failing against the unchanged
    `agent_run_credential.ts`:
    - For `security_scan` and `clarification` (`36 passed | 2 failed`), the
      `security_scan` mint asked for `contents: write`, `pull_requests: write`
      and `workflows: write`.
    - For `summarise`, `health` and `duplicated_knowledge`
      (`38 passed |
      2 failed`), the `summarise` mint asked for the same
      three write permissions, and a token with push permission was
      `provisioned` where `failed` was expected.
  - Both pass at the head (`38 passed | 0 failed`, after the two pairs of tests
    were merged into one test per file).
- **Original trigger closed.** A write token for any of the five phases now
  carries no `workflows` and no write on `contents` or `pull_requests`. GitHub
  therefore refuses a push, a workflow edit or a pull request from that run.
  - No trivial bypass: the mint request and the check of every token use the
    same ceiling, and a token GitHub grants wider is refused before launch and
    revoked.
  - The phase comes from trusted worker code (the literal at each runner call
    site), never from agent output.
- Issues cited as provenance: #5879 (Isolate each LLM run with a
  single-repository GitHub App token and automatic renewal).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Actual launch boundary, using synthetic credentials: agent
  cannot read broad credentials or App key; its write token targets exactly the
  issue's repository, its read token carries only read permissions (no write
  permission on any repository), and role permissions are capped — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts` — reviewer:
  partial — reason: the agent runs as the worker's uid, so it can still read the
  staged `hosts.yml` and the App private key file from disk, and the boundary
  was checked only on the agent's environment, never inside a real container.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops`
  — reviewer: met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer:
  partial — reason: the docs state the eight-phase ceiling, but no supported
  runtime or provider was exercised. No docker or podman is installed on this
  host, so the real-container test in `container_containment_test.ts` was
  skipped.
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY (a test copied in tests): each test file had two new tests
  that differed only in their phase lists — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts:1365`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts:523` — reason:
  fixed in this diff; each file now has one test that loops over all five
  phases.
- **violation** — Prose about the PR's own change: the module and
  `agentWriteCeilingForPhase` comments described the discussion ceiling by
  property ("a runner phase that never pushes"), but the set is a closed list —
  evidence: `worker/deno/lib/agent_run_credential.ts:10`, `:148` — reason: fixed
  in this diff; they now say "listed in `DISCUSSION_PHASES`", and the list is
  closed.
- **violation** — A Code Change Owes a Docs Change: an existing test name said
  "every discussion phase (question, planning, grill_me)" — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts:1204` — reason: fixed in
  this diff; it now says "the discussion roles (question, planning, grill_me)".
  Only the name was changed; no assertion was edited.
- **violation** — A Code Change Owes a Docs Change: the
  `AGENT_ISSUE_ROLE_PERMISSIONS` doc comment still said "every role except the
  discussion roles" — evidence: `worker/deno/lib/agent_run_credential.ts:80` —
  reason: fixed in this diff.
- **clean** — Checked and found compliant:
  - Australian English.
  - `SECURITY.md`, `docs/THREAT-MODEL.md` (R11) and `docs/CONTAINMENT.md` list
    the same eight phases as `DISCUSSION_PHASES`.
  - Each new comment's claim about a phase was checked against the runner and
    its prompt.
  - Refusal tests have an allowed control, and failure-reason tests assert the
    cause.
  - No dummy tests.
  - Named tests exist.
  - Provenance numbers.
  - Fail loud.

## Test Plan

- Added (one test per file; no existing assertion was edited):
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a no-push runner phase (security_scan, clarification, summarise, health, duplicated_knowledge) gets the discussion ceiling: no workflows or push permission (Issue #5879)`.
    It goes through the real `runClaudeWithTimeout` against a fake GitHub token
    endpoint. It asserts the exact discussion permission set for all five
    phases. An `execute` control keeps `workflows` and `contents` write.
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a no-push runner-phase launch (security_scan, clarification, summarise, health, duplicated_knowledge) when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`.
    For each phase:
    - A `contents: write` token and a `workflows: write` token are each refused
      with `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]` and the cause text, with no
      token in the reason, and are revoked.
    - A control token with exactly the discussion permissions is provisioned.
- One existing test was renamed: "…for every discussion phase (question,
  planning, grill_me)…" became "…for the discussion roles (question, planning,
  grill_me)…". Its body was not changed.
- Red against the unchanged lib, then green at the head, as stated under
  Evidence. At the head,
  `deno task test:unit tests/agent_run_credential_5879_test.ts tests/agent_run_credential_spawn_5879_test.ts < /dev/null`
  passed (38 passed, 0 failed). `threat_model_docs_test.ts` and
  `containment_docs_test.ts` passed.
- The new tests pass the phase literals straight to `runClaudeWithTimeout`. The
  runner call sites are unchanged, and only `summarise` has its caller's phase
  literal pinned by another test (`tests/claude_runner_test.ts:859`).
- `./quality.sh < /dev/null` passed on 2c7142e85. Config integration and checkov
  were skipped by the gate because their tools are not installed here. For this
  head, `deno fmt`, `deno lint`, `deno check` and the tests above were re-run on
  the changed files, and all passed. The worker re-runs the full gate.

Not done or not checked:

- The staged `hosts.yml` remains readable by the agent's uid. Closing that needs
  the coding agent to run under a separate account, which this increment does
  not attempt.
- `workflows: write` is still granted to every phase outside the eight
  `DISCUSSION_PHASES`, including no-push idle-task phases such as `dead_code`,
  `orphan_deps` and `doc_coverage`.
- The default-branch protection check at launch is not implemented. The setup
  sync's ruleset deliberately skips direct-push repositories.
- No 403 from GitHub itself for a push to another repository.
- No container was started on any runtime. No docker or podman is installed
  here, so the real-container containment test was skipped.
- Repository-ID targeting.
- A 401 retry on the agent's own call.
- #5861 coordination.
- CI on the head was not observed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
