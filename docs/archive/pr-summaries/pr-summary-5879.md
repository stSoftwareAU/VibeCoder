# PR Summary — Issue #5879

## Summary

Two more agent phases now get the discussion write ceiling: the security scan
(`security_scan`) and the clarity assessment (`clarification`). Neither pushes,
edits a workflow or opens a pull request. Until now their per-run write token
carried the issue-role ceiling, with `contents`, `pull_requests` and
`workflows` write.

They now get `issues: write`, with `contents`, `pull_requests`, `metadata`,
`actions`, `checks` and `statuses` read and no `workflows`. A token GitHub
grants wider than that is refused before launch and revoked, as for the other
discussion phases. Part of #5879.

## Spec

### Intent and Rationale

- The owner asked for "the minimum permissions required by the trusted role"
  and "`workflows: write` only where the role permits workflow edits". The last
  increment capped `question`, `planning` and `grill_me`. Its summary listed
  the security scan and clarification as phases that still got
  `workflows: write`.
- The security scan's prompt is read-only ("No `git add`, `git commit`, or
  `git push`", `prompts/security_scan/prompt.md:68`). It runs with Write, Edit,
  MultiEdit and NotebookEdit disabled (`SECURITY_SCAN_DISALLOWED_TOOLS`,
  `worker/deno/lib/security_scanner.ts:176`). It files findings with
  `gh issue create`, which `issues: write` covers.
- The clarity assessment (`worker/deno/lib/clarity_assessment.ts:459`) returns
  output that the worker parses (`parseClarityAssessmentOutput`). It needs no
  push.

### Essential Design Decisions

- The rule still has one owner: `DISCUSSION_PHASES` and
  `agentWriteCeilingForPhase` in `worker/deno/lib/agent_run_credential.ts`. The
  same ceiling is used for the mint request and to verify every token, first
  and refreshed.
- It stays a short list of no-push phases, not a list of workflow-editing
  phases. An unknown or missing phase keeps the issue-role ceiling, so an
  authorised workflow push in a phase nobody has classified is never refused.
  Only phases confirmed from code and prompt to never push were added.
- Bash stays enabled for the security scan, so the push restriction rests on
  the token ceiling (GitHub refuses the push), not on disabling tools.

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
    F -- "question / planning / grill_me /<br/>clarification / security_scan" --> D["discussion ceiling<br/>issues: write, rest read,<br/>no workflows"]
    F -- "any other or none" --> I["issue-role ceiling<br/>incl. workflows: write"]
    D --> M["mint request + verification"]
    I --> M
```

- Regression tests:
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a security-scan or clarification run gets the discussion ceiling: no workflows or push permission (Issue #5879)`
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a security-scan or clarification launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`
  - Both were observed failing against the unchanged `agent_run_credential.ts`
    (`36 passed | 2 failed`):
    - The `security_scan` mint asked for `contents: write`,
      `pull_requests: write` and `workflows: write`.
    - A wide token was `provisioned` where `failed` was expected.
  - Both pass at the head.
- **Original trigger closed.** A security-scan or clarification run's write
  token now carries no `workflows` and no write on `contents` or
  `pull_requests`, so GitHub refuses a push, a workflow edit or a pull request
  from that run.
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
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_5879_test.ts` — reviewer: partial —
  reason: role capping now covers five no-push phases. Still outstanding:
  - The staged `hosts.yml` remains readable by the agent's uid (R11).
  - Other phases that may push keep `workflows: write`.
  - The 403 for a push to another repository is shown by the fixture only.
- **met** — Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations; exercise expiry, transient failure, revoked
  token, concurrent runs, cancellation/cleanup, and fail-closed permanent
  failure — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts` — reviewer:
  met
- **partial** — Existing supported container runtimes and providers continue to
  function; use existing containment test harness, no parallel architecture.
  Update THREAT-MODEL R11, CONTAINMENT and authentication docs — evidence:
  `docs/THREAT-MODEL.md`, `docs/CONTAINMENT.md`, `SECURITY.md` — reviewer:
  partial — reason: the docs state the five-phase ceiling, but no container was
  started on any runtime (none is installed on this host).
- **met** — Keep changes minimal, reviewable and deployable; no human-supervised
  acceptance step — evidence: `worker/deno/lib/agent_run_credential.ts` —
  reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A Code Change Owes a Docs Change: the `AGENT_ISSUE_ROLE_PERMISSIONS`
  doc comment still said "every role except the discussion roles" — evidence:
  `worker/deno/lib/agent_run_credential.ts:80` — reason: fixed in this diff; it
  now says every runner phase not in `DISCUSSION_PHASES`.
- **violation** — PR summary contradicted the diff (it still said the security
  scan and clarification keep `workflows: write`) — evidence:
  `docs/archive/pr-summaries/pr-summary-5879.md:110` — reason: fixed in this
  diff; the summary was rewritten for this head.
- **clean** — Review-enforced rules checked:
  - Check where you insert.
  - Documentation-drift tests (none added).
  - Prose about the PR's own change, checked against `security_scanner.ts:176`
    and `:439`, `clarity_assessment.ts:459` and the security-scan prompt.
  - Dummy and "how" tests.
  - Refusal tests refused by the rule they name, with an allowed control.
  - Failure-reason tests assert the cause.
  - Skip reason on each `ignore`.
  - Private temp directories.
  - Nothing exists only for a test.
  - DRY, one owner.
  - Named tests exist.
  - Provenance numbers.
  - Fail loud.
  - Australian English.

## Test Plan

- Added (no existing test or assertion edited):
  - `worker/deno/tests/agent_run_credential_spawn_5879_test.ts::a security-scan or clarification run gets the discussion ceiling: no workflows or push permission (Issue #5879)`.
    It goes through the real `runClaudeWithTimeout` against a fake GitHub
    token endpoint. It asserts the exact discussion permission set for both
    phases, and has an `execute` control that keeps `workflows` and `contents`
    write.
  - `worker/deno/tests/agent_run_credential_5879_test.ts::provisionAgentGhCredential refuses a security-scan or clarification launch when GitHub grants push or workflow permission, and revokes the token (Issue #5879)`.
    For each phase:
    - A `contents: write` token and a `workflows: write` token are each refused
      with `[SECURITY] [AGENT_GH_TOKEN_MINT_FAILED]` and the cause text, with
      no token in the reason, and are revoked.
    - A control token with exactly the discussion permissions is provisioned.
- Red against the unchanged lib, then green at the head, as stated under
  Evidence. At the head,
  `deno task test:unit tests/agent_run_credential_5879_test.ts tests/agent_run_credential_spawn_5879_test.ts`
  passed (38 passed, 0 failed).
- The runner call sites `security_scanner.ts:439` and `clarity_assessment.ts:459`
  are unchanged; the new tests pass the phase literals directly.
- `./quality.sh < /dev/null` passed on 2c7142e85 (deno tests, lint, type check,
  fmt, semgrep, markdownlint, gitleaks and the rest). Config integration and
  checkov were skipped by the gate because their tools are not installed here.
  The follow-up commit changed only comment and doc wording. On that commit,
  `deno fmt`, `deno lint`, markdownlint and the two test files were re-run, and
  all passed.

Not done or not checked:

- The staged `hosts.yml` remains readable by the agent's uid. Closing that
  needs the coding agent to run under a separate account, which this
  increment does not attempt.
- `workflows: write` is still granted to every phase outside the five no-push
  phases.
- The default-branch protection check at launch is not implemented. The setup
  sync's ruleset deliberately skips direct-push repositories.
- No 403 from GitHub itself for a push to another repository.
- No container was started on any runtime.
- Repository-ID targeting.
- A 401 retry on the agent's own call.
- #5861 coordination.
- CI on the head was not observed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
