# PR Summary — Issue #5879

## Summary

This increment proves, over the real git transport, that the per-run write token
can make a permitted workflow edit and open a pull request on the run's own
repository. It also proves that a write token without `workflows: write` cannot
push a workflow change. The local fixture GitHub now refuses a push that
touches `.github/workflows/` unless the token carries `workflows: write`, as
GitHub does for a GitHub App, and it answers `POST /repos/<owner>/<repo>/pulls`.
R11 in `docs/THREAT-MODEL.md` and `docs/CONTAINMENT.md` now record this
evidence. No production file changes. Part of #5879.

## Spec

### Intent and Rationale

- The previous summary for this issue left "Verify normal git fetch/push,
  issue/PR operations, and permitted workflow edits" `missing`: no test pushed
  a workflow edit or opened a pull request with the run's token.
- The existing transport harness already runs one unrestarted agent through
  real `git http-backend` and the `gh` shim. Extending it is cheaper and closer
  to production than a new harness, and the issue asks to "use existing
  containment test harness, no parallel architecture".

### Essential Design Decisions

- The workflow rule lives in a `pre-receive` hook in each fixture bare
  repository. The server passes `FIXTURE_WORKFLOWS=write` to the CGI only when
  the test process says the presented token is a write token minted with
  `workflows: write`. The hook models GitHub's rule; it is not GitHub.
- The negative run uses the issue-role ceiling minus `workflows`. No production
  role has `contents: write` without `workflows`, so this run tests the cap
  reaching the mint, not a production role.
- The agent opens the pull request only from a branch that landed, so the
  refused run never claims a pull request for a head that was not pushed.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@3332037ed622 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**. The worker's check was unverified.
  I listed commits since the issue opened with `gh api` for `INTENT.md` (none),
  `worker/deno/lib/github_app_auth.ts` and
  `worker/deno/lib/gh_credential_stage.ts`. The only hits are this issue's own
  merged increments (#5885, #5933), which nothing here contradicts.
- #5861 ("Replace bot PATs with GitHub Apps, starting with org-level
  ACTIONS_PUSH") is still open.

## Evidence

Backend and test only: no UI file changes.

```mermaid
sequenceDiagram
    participant A as agent (one bash process)
    participant G as git + shim credential helper
    participant F as fixture GitHub
    participant H as pre-receive hook
    A->>G: push .github/workflows/ci.yml
    G->>F: receive-pack with the write token
    F->>F: ask the test: token in scope? carries workflows: write?
    F->>H: run receive-pack with FIXTURE_WORKFLOWS=write or none
    H-->>A: accepted (issue role) / refused "without `workflows` permission"
    A->>F: gh pr create (through the shim) from the branch that landed
    F-->>A: 201
```

- New test:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`.
  - Run A has the issue-role ceiling. Its plain push and workflow push land,
    `GH_PR_HEAD=wf-a`, `GH_PR=201`, and branch `wf-a` holds
    `.github/workflows/ci.yml`.
  - Run B's token reports `contents: write` and no `workflows`. Its plain push
    lands, its workflow push fails with GitHub's message (`without
    \`workflows\` permission`) on stderr, `GH_PR_HEAD=wf-b-plain` and
    `GH_PR=201`. Branch `wf-b-plain` exists and `wf-b` does not.
  - Neither run ever presents the caller's stale broad token.
- **Red/green.** This increment changes no production file, so the test is
  green at the head and green against the base branch's production code. That
  is expected: it verifies behaviour already on main, the issue-role ceiling
  carrying `workflows: write` in `AGENT_ISSUE_ROLE_PERMISSIONS` and the role
  cap reaching the mint, and is not a fix. To check that the test depends on
  the token's permission, the hook was temporarily changed to refuse every
  token. Run A then failed (`3 passed | 1 failed`, `Expected actual:
  "PUSH_PLAIN=ok\nPUSH_WORKFLOW=fail\n" to contain: "PUSH_WORKFLOW=ok"`), and
  the change was reverted.
- **Original trigger.** Other-repository writes and workflow edits without the
  role's permission are refused by code already at the head
  (`worker/deno/lib/agent_run_credential.ts`: one-repository write tokens,
  role ceilings and verification). This diff changes none of it and adds no
  bypass. It adds fixture evidence that a token without `workflows: write` is
  refused a workflow push, while the issue role keeps the workflow edits it is
  permitted.
- Issues cited as provenance: #5879 (Isolate each LLM run with a
  single-repository GitHub App token and automatic renewal); #5861 (Replace bot
  PATs with GitHub Apps, starting with org-level ACTIONS_PUSH).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "agent cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: partial —
  reason: the agent's environment holds no broad credential, but the agent
  runs as the worker's uid, so the staged `hosts.yml` and the App key stay
  readable from disk. Closing that needs a separate account for the agent.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts`, and run B of the
  new transport test — reviewer: met
- **met** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue)
  and that a push to any repository other than the issue's is rejected with
  403" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
  — reviewer: met
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  — reviewer: met — reason: fixture evidence; the pull-request route checks the
  token's scope, not `pull_requests: write`
- **missing** — "demonstrate other-repository writes rejected by GitHub
  authority using disposable authorised test repos where available (fixture
  tests otherwise, report unverified live evidence honestly)" — reviewer:
  partial — reason: external: needs disposable GitHub repositories and App
  credentials, which this run does not have. The fixture shows the 403, and the
  docs say live verification was not done. I recorded `missing` because no
  GitHub-authority evidence exists.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **missing** — "Existing supported container runtimes and providers continue to
  function" — reviewer: met — reason: external: no container runtime (docker,
  podman) is installed on this host, so no container was started. The
  reviewer judged the harness reuse; the launch plan is checked per runtime and
  provider in `worker/deno/tests/credential_isolation_5849_test.ts`, but that
  is not a running container.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11 and `docs/CONTAINMENT.md` — reviewer: partial — reason: the reviewer saw
  the diff before 013a68603, which added this test's evidence to both docs; the
  residual risks were already recorded there.
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: test-and-docs-only diff —
  reviewer: met
- **missing** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — reviewer: missing — reason:
  there is no check at launch. Default-branch rulesets are managed by the
  existing ruleset reconciliation, which skips repositories that take direct
  pushes (Issue #4356).
- **missing** — "handle expiration/401 with a bounded safe retry where
  appropriate" — reviewer: missing — reason: the worker replaces a revoked
  token, but the agent's own failed call is not retried. The shim `exec`s the
  real `gh`, so a retry needs the shim to classify the failure first.
- **missing** — "Coordinate #5861 worker PAT retirement" — reviewer: missing —
  reason: not addressed by this increment. #5861 is open.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no violations. Review-enforced rules checked: no dummy or "how"
  tests (every assertion checks a push result, a status, a ref, a tree or the
  minted permissions); nothing exists only for a test to read (`ceiling` and
  `MintedRunToken.permissions` have production readers); no assertion removed
  or weakened. Also checked: bash 3.2-portable shell, no host state inherited,
  no sleeps, Australian English. The reviewer's optional notes were a reason
  for the Windows skip (added), and a pull request asserted for a refused head
  (fixed in 8e5619ba4).

## Test Plan

- Added the transport test named under Evidence. Edited fixtures, with no
  existing assertion changed:
  - `worker/deno/tests/support/token_checking_github_server.ts`: the parent's
    answer may carry `workflows`. A granted git request runs the CGI with
    `FIXTURE_WORKFLOWS`, and `POST /repos/<owner>/<repo>/pulls` is an API
    write.
  - `worker/deno/tests/agent_run_credential_transport_5879_test.ts`: each bare
    repository gets the `pre-receive` hook. `IssuedToken` records permissions,
    the stub `gh` handles `pr create`, the agent has a `wf-*` step, and
    `startRun` takes an optional ceiling. The existing three tests push empty
    commits to `main`, which the hook lets through, and their exact-output
    assertions are unchanged.
- `timeout 600 deno task test:unit tests/agent_run_credential_transport_5879_test.ts`
  from `worker/deno` at 8e5619ba4: 4 passed, 0 failed.
- `deno task test:unit tests/threat_model_docs_test.ts tests/agent_write_ceiling_5879_docs_test.ts`
  after the docs edit: 15 passed, 0 failed.
- `./quality.sh < /dev/null` at 013a68603 did not finish. It was run twice,
  bounded at 900 s and then 1500 s on a shared host (load average about 6 on
  7 cores), and both runs were stopped by the bound. Every stage that reported
  passed: the guard and hygiene checks, completeness checks, source targets,
  mermaid, markdownlint, semgrep, gitleaks and the release-tag ruleset. Config
  integration and checkov were skipped because their tools are not installed.
  The Deno fmt, lint, type-check and test stages had not reported when the
  bound stopped it. Run by hand from `worker/deno`: `deno fmt --check` (4140
  files) and `deno lint` (4102 files) were clean, and `deno check` passed on
  both changed test files.
  <!-- vibe-quality-gate-skipped reason="the full gate ran twice, bounded at 900 s and 1500 s, without its Deno test stage finishing; the targeted tests, fmt, lint and type check passed" -->

## Merge verification

- Pending: the full `./quality.sh` test stage, run by the worker before the
  pull request is raised, and CI on the head.

Not done or not checked: the `partial` and `missing` entries above. CI on the
head was not observed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
