# PR Summary — Issue #5879

## Summary

This increment adds three things. Earlier increments for this issue are already
merged.

- **Transport evidence.** Over the real git transport, the per-run write token
  can make a permitted workflow edit and open a pull request on the run's own
  repository. A write token without `workflows: write` has the same workflow
  push refused. The local fixture GitHub now refuses a push that touches
  `.github/workflows/` unless the token carries `workflows: write`, as GitHub
  does for a GitHub App. It also answers `POST /repos/<owner>/<repo>/pulls`. The
  stub `gh pr create` sends the flags the real `gh` sends and exits 1 on a
  failed request, as the real `gh` does.
- **#5861 coordination.** `docs/AGENT-ACCOUNTABILITY.md` records that the
  agent's per-run credential is separate from the shared worker PAT and from CI
  secrets such as `ACTIONS_PUSH`. It names what still reaches the PAT. A
  docs-drift test pins that record. The same note was posted on #5861.
- **Docs.** R11 in `docs/THREAT-MODEL.md` and `docs/CONTAINMENT.md` record the
  transport evidence.

No production code changes. Part of #5879.

## Spec

### Intent and Rationale

- Two open criteria could be finished in this repository: "permitted workflow
  edits" and "issue/PR operations" had no transport test, and the #5861
  coordination was unrecorded. The rest are external, or need a design the
  standards rule out (see below).
- I extended the existing transport harness rather than building a new one. It
  already runs one unrestarted agent through real `git http-backend` and the
  `gh` shim, and the issue asks to "use existing containment test harness, no
  parallel architecture".

### Essential Design Decisions

- **Workflows rule.** It lives in a `pre-receive` hook in each fixture bare
  repository. The server passes `FIXTURE_WORKFLOWS=write` to the CGI only when
  the presented token was minted with `workflows: write`. The hook models
  GitHub's rule; it is not GitHub.
- **Negative run.** It uses the issue-role ceiling minus `workflows`. No
  production role has `contents: write` without `workflows`, so this run tests
  the cap reaching the mint, not a production role.
- **No retry in the shim.** The agent's own failed `gh` call is deliberately not
  retried after a 401. One `gh` command can make several requests and read
  stdin. Re-running it after a 401 on a later request would repeat an earlier
  write, which the issue forbids ("avoiding duplicate side effects"). The
  worker's bounded retry on expiry and on a 401 is already on main. The agent's
  next call reads the renewed token.
- **No default-branch check at launch.** The worker's existing default-branch
  ruleset reconciliation deliberately skips repositories that take direct pushes
  (Issue #4356). A launch-time check that refused those runs would undo that
  newer contract, so it is not added here.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@8eaa704edb84 — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**.
  - The worker's check was unverified, so earlier on this branch I listed the
    commits since the issue opened with `gh api` for `INTENT.md` (none),
    `worker/deno/lib/agent_run_credential.ts`,
    `worker/deno/lib/github_app_auth.ts` and
    `worker/deno/lib/gh_credential_stage.ts`.
  - The only hits are this issue's own merged increments (#5885, #5910, #5913,
    #5918, #5920, #5923, #5932, #5933). Nothing here contradicts them.
- The reviewer comment on this issue about renewal giving up about 11 minutes
  before expiry is already fixed on main. After a failed bounded series,
  `RunCredential` keeps retrying every `DEFAULT_CONTINUED_RETRY_MS` (5 minutes)
  in `worker/deno/lib/agent_run_credential.ts`.
- #5861 and #5860 are both still open. The coordination note is
  https://github.com/stSoftwareAU/VibeCoder/issues/5861#issuecomment-7654646392.

## Evidence

Backend, tests and docs only: no UI file changes.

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
    F-->>A: 201, gh exit 0
```

- **Transport test.**
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`.
  - **Run A** has the issue-role ceiling. Its plain and workflow pushes land. It
    reports `GH_PR_HEAD=wf-a`, `GH_PR=201` and `GH_PR_EXIT=0`, and branch `wf-a`
    holds `.github/workflows/ci.yml`.
  - **Run B**'s token reports `contents: write` and no `workflows`. Its plain
    push lands. Its workflow push fails with GitHub's message
    (`without
    \`workflows\`
    permission`) on stderr. It reports`GH_PR_HEAD=wf-b-plain`,`GH_PR=201`and`GH_PR_EXIT=0`. Branch`wf-b-plain`exists and`wf-b`
    does not.
  - Neither run ever presents the caller's stale broad token.
- **Docs-drift test.**
  `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts::the identity section records that the agent's per-run credential is separate from the worker PAT and from CI secrets, and names what still reaches the PAT (Issue #5879)`.
  - It pins the #5861 coordination bullet inside the "Theme 2 — Identity
    delegation" section of `docs/AGENT-ACCOUNTABILITY.md`.
  - It derives the linked module path from the live module.
  - A second test in the file checks that the `SECURITY.md` section the bullet
    cites ("GitHub App Auth Fallback") still states the fallback:
    `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts::"the PAT fallback the identity section cites is the SECURITY.md section that states it (Issue #5879)"`.
    It is red against the base branch's `docs/AGENT-ACCOUNTABILITY.md`
    (`0 passed | 1 failed`, `AssertionError`) and green at the head
    (`1 passed | 0 failed`).
- **Red/green.**
  - The docs-drift test goes red against the base branch's
    `docs/AGENT-ACCOUNTABILITY.md`: `0 passed | 2 failed`, first error
    `AssertionError: section is missing pin "The coding agent's own GitHub
    credential is separate from that PAT"`.
    It is green at the head: `2 passed | 0 failed`.
  - The transport test checks behaviour already on main, so it is green on base
    too.
  - To show it depends on the token's permission, the fixture hook was
    temporarily changed to refuse every token. Run A then failed
    (`Expected actual: "PUSH_PLAIN=ok\nPUSH_WORKFLOW=fail\n" to contain:
    "PUSH_WORKFLOW=ok"`),
    and the change was reverted.
- **Original trigger closed.** Other-repository writes, and workflow edits
  without the role's permission, are refused by code already at the head
  (`worker/deno/lib/agent_run_credential.ts`: one-repository write tokens, role
  ceilings and verification). This diff changes none of that code and adds no
  bypass. It adds fixture evidence that a token without `workflows: write` is
  refused a workflow push. It also records, with a test, which credential paths
  still reach the shared PAT, so #5861 can retire it without touching the agent
  path.
- **Issues cited as provenance:**
  - #5879: Isolate each LLM run with a single-repository GitHub App token and
    automatic renewal.
  - #5861: Replace bot PATs with GitHub Apps, starting with org-level
    ACTIONS_PUSH.
  - #5860: Lock fleet deployment secrets to the default branch with GitHub
    Environments.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "agent cannot read broad credentials or App key" — evidence:
  `worker/deno/tests/credential_isolation_5849_test.ts` — reviewer: partial —
  reason: the agent's environment holds no broad credential. But the agent runs
  as the worker's uid, so the staged `hosts.yml` and the App key stay readable
  from disk. Closing that needs a separate account for the agent.
- **met** — "its write token targets exactly the issue's repository, its read
  token carries only read permissions (no write permission on any repository),
  and role permissions are capped" — evidence:
  `worker/deno/tests/agent_run_credential_repo_id_5879_test.ts`,
  `worker/deno/tests/agent_run_credential_spawn_5879_test.ts` and run B of the
  transport test — reviewer: met
- **met** — "Verify the agent can clone/fetch every repository in the
  installation (e.g. the whole NEAT-AI family for a NEAT-AI-examples issue) and
  that a push to any repository other than the issue's is rejected with 403" —
  evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)`
  — reviewer: met
- **met** — "Verify normal git fetch/push, issue/PR operations, and permitted
  workflow edits" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)`
  — reviewer: met — reason: fixture evidence only. The pull-request route checks
  the token's repository scope, not `pull_requests: write`.
- **missing** — "demonstrate other-repository writes rejected by GitHub
  authority using disposable authorised test repos where available (fixture
  tests otherwise, report unverified live evidence honestly)" — reviewer:
  missing — reason: external: this needs disposable GitHub repositories and App
  credentials, which this run does not have. An operator with them must run the
  transport scenario against GitHub. The fixture shows the 403, and R11 says
  live verification was not done.
- **met** — "Fake clock + controlled token endpoint: one uninterrupted
  long-running agent performs successful git and gh operations across at least
  two token expirations/rotations" — evidence:
  `worker/deno/tests/agent_run_credential_transport_5879_test.ts::one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)`
  — reviewer: met
- **partial** — "Existing supported container runtimes and providers continue to
  function" — evidence: `worker/deno/tests/credential_isolation_5849_test.ts` —
  reviewer: partial — reason: external: no container runtime (docker or podman)
  is installed on this host. The launch plan is checked per runtime and
  provider, but no container was started. A host with each runtime must run one
  agent launch.
- **met** — "Update THREAT-MODEL R11, CONTAINMENT and authentication docs with
  measured enforcement and residual risks" — evidence: `docs/THREAT-MODEL.md`
  R11, `docs/CONTAINMENT.md` and `docs/AGENT-ACCOUNTABILITY.md` — reviewer: met
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: a test-and-docs-only diff —
  reviewer: met
- **missing** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — reviewer: missing — reason: there
  is no check at launch. Default-branch rulesets belong to the existing ruleset
  reconciliation, which deliberately skips repositories that take direct pushes
  (Issue #4356). A launch-time refusal would undo that newer contract (see
  Essential Design Decisions). The fixture still lets the write token push to
  `main`.
- **missing** — "handle expiration/401 with a bounded safe retry where
  appropriate" — evidence:
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts::a token the probe finds revoked is replaced through refresh: the file holds the new token, the warning names the repository without token text, and stop revokes only the replacement`
  — reviewer: missing — reason: the worker side is on main. Expiry is refreshed
  ahead with bounded retries, and a 401 found by the 5-minute probe mints
  replacements through the same bounded retries. The reviewer saw only the shim,
  which does not retry the agent's own failed call. That is deliberate: a re-run
  could repeat an earlier write in the same command. Between probes, a revoked
  token's calls still fail for up to 5 minutes.
- **partial** — "Coordinate #5861 worker PAT retirement, but do not wait on its
  Actions workflow migration (#5860); separate CI credentials from agent
  credentials" — evidence:
  `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts::the identity section records that the agent's per-run credential is separate from the worker PAT and from CI secrets, and names what still reaches the PAT (Issue #5879)`
  and the comment on #5861 — reviewer: partial — reason: the reviewer said it is
  documentation only and touches nothing in #5861. The criterion asks to
  coordinate, not to retire the PAT, which is #5861's own work. The agent path
  already uses no PAT or CI secret on a single-target App run. The record names
  what still reaches the PAT, and the note on #5861 was posted after the review.
- **unrequested** — the `## Standards Review` section and the reviewer
  annotations in this PR summary — reviewer: unrequested — reason: the worker's
  PR-summary contract requires them; they are not product behaviour.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A stub mirrors the real callee's contract: the stub
  `gh pr create` always exited 0 and ignored `--head`, `--title` and `--body` —
  evidence: `worker/deno/tests/agent_run_credential_transport_5879_test.ts:443`
  — reason: fixed in this diff. The stub now sends those flags and `--base`, and
  exits 1 on a non-2xx answer, per
  https://cli.github.com/manual/gh_help_exit-codes. The agent records
  `GH_PR_EXIT` and both runs assert `GH_PR_EXIT=0`.
- **violation** — Behaviour another issue delivers is not described as present:
  "They are migrated by #5861 …" — evidence: `docs/AGENT-ACCOUNTABILITY.md:691`
  — reason: fixed in this diff. It now reads "Not yet migrated: #5861 (open)
  will …".
- **clean** — Review-enforced rules checked:
  - no dummy or "how" tests;
  - each refusal test is refused by the rule it names;
  - each test can fail on the wrong input;
  - nothing exists only for a test to read (`ceiling` and
    `MintedRunToken.permissions` have production readers);
  - each named test exists;
  - no host state is inherited;
  - shell is bash 3.2 portable;
  - no sleeps;
  - docs match the head code;
  - no insertion breaks a doc comment;
  - Australian English;
  - the new route regex has no overlapping quantifiers.

  The existing transport tests keep their assertions unchanged. The reviewer's
  optional note: the fixture's pulls route does not check that the head branch
  exists. The agent opens a pull request only from a head it pushed.

## Test Plan

- **Added
  `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts`** (two
  tests). It reads the "Theme 2 — Identity delegation" section through
  `section()`, with a negative control through `withoutSection()`.
- **Added the transport test named under Evidence.** Edited fixtures, with no
  existing assertion changed:
  - `worker/deno/tests/support/token_checking_github_server.ts`: the parent's
    answer may carry `workflows`. A granted git request runs the CGI with
    `FIXTURE_WORKFLOWS`, and `POST /repos/<owner>/<repo>/pulls` is an API write.
  - `worker/deno/tests/agent_run_credential_transport_5879_test.ts`:
    - each bare repository gets the `pre-receive` hook;
    - `IssuedToken` records permissions;
    - the stub `gh` handles `pr create` with gh's flags and exit status;
    - the agent has a `wf-*` step and records `GH_PR_EXIT`;
    - `startRun` takes an optional ceiling.

    The existing three tests push empty commits to `main`, which the hook lets
    through, and their exact-output assertions are unchanged.
- **Results at the head:**
  - `timeout 600 deno task test:unit tests/agent_run_credential_transport_5879_test.ts`
    from `worker/deno`, after the stub change: 4 passed, 0 failed.
  - `deno task test:unit tests/agent_credential_pat_coordination_5879_docs_test.ts`:
    2 passed, 0 failed. Against the base doc: 0 passed, 2 failed.
  - `deno task test:unit tests/negative_result_lesson_docs_test.ts tests/run_id_test.ts`
    after the docs edit: 26 passed, 0 failed.
  - `npx --no-install markdownlint-cli2 docs/AGENT-ACCOUNTABILITY.md`: 0 issues.
- **Quality gate:** `./quality.sh < /dev/null`, bounded at 3000 s, at 5d5838fc9
  plus the summary commit.
  - Every stage passed except gitleaks: Deno tests in 1155.3 s, lint, type
    check, fmt, semgrep and markdownlint. Config integration and checkov were
    skipped because their tools are not installed on this host.
  - gitleaks reported a `private-key` rule match in commit `1a351bf4`, in
    `worker/deno/lib/github_app_auth.ts:310`, dated 2026-08-19. That commit is
    not one of this branch's 12 commits. It is an ancestor of main
    (`gh api …/compare/1a351bf4…8eaa704edb84`: `ahead`, behind by 0).
  - Re-run on the same head and range, the scan passes:
    - the gate's own `runGitleaksCheck`:
      `gitleaks: PASSED (commit range
      8eaa704edb84..HEAD, gitleaks 8.30.1 …)`;
    - `gitleaks git --log-opts="--diff-merges=first-parent <main>..HEAD"`: 12
      commits scanned, no leaks.

    The finding came from the history state during that one run, not from this
    branch. The full gate was not re-run, because the run budget could not cover
    another 20-minute pass.

## Merge verification

- Pending: CI on the head.

Not done or not checked:

- the `partial` and `missing` entries above;
- live GitHub verification;
- container launches per runtime;
- CI on the head, which was not observed;
- a clean full `./quality.sh` pass in one run (see the quality gate entry in the
  Test Plan).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
