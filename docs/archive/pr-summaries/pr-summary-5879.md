# PR Summary — Issue #5879

## Summary

This increment records how the default branch is kept from the agent's per-run
write token. Earlier increments for this issue are already merged.

- **Rule of Two record.** `docs/AGENT-ACCOUNTABILITY.md` (Theme 3, "Current Vibe
  Coder behaviour") now says that GitHub, not the worker, keeps the issue-role
  write token off the default branch, through a `pull_request` rule.
  `repo-settings-harden` adds that rule to a PR-only default branch
  (GHA-PERM-004, Issue #2680), the Actions audit reports a default branch
  without one, and VibeCoder's committed `infra/rulesets/main.json` carries one
  with no bypass actors.
- **What the rule leaves uncovered.** The same text, and a new sentence in R11
  of `docs/THREAT-MODEL.md`, name the gaps:
  - a branch that takes direct pushes, or has opted out;
  - a repository `repo-settings-harden` has not been run on (it needs an admin
    token);
  - a ruleset whose bypass actors let the GitHub App through, which neither
    `repo-settings-harden` nor the audit checks;
  - no check of the branch's rules before launch.
- **Docs-drift test.** A new test pins that record and checks the facts it cites
  against their live sources.

No production code changes. Part of #5879.

## Spec

### Intent and Rationale

- The merged summary recorded "Protect the target repository's default branch"
  as `missing`, saying a launch-time check would undo the direct-push carve-out.
  Reading the code showed the protection already exists:
  `planDefaultBranchPullRequest` in `worker/deno/lib/repo_settings_harden.ts`
  adds a `pull_request` rule with one approving review to every PR-only default
  branch it is run on. It skips direct-push and opted-out branches, and the
  owner decides those.
- A second `pull_request` rule in the default-branch ruleset sync
  (`worker/deno/lib/default_branch_ruleset.ts`) would make two owners of one
  rule (CODING-STANDARDS.md, "DRY: one owner per rule"). So this increment
  records the existing control and its gaps instead of adding a parallel one.

### Essential Design Decisions

- **No launch-time refusal.** Runs on a branch without a `pull_request` rule
  still launch. Refusing them would strand direct-push repositories, which Issue
  #2680's design leaves to the owner.
- **Docs are scoped to the issue role.** Only `AGENT_ISSUE_ROLE_PERMISSIONS`
  carries `contents: write`. Discussion roles cap `contents` at read, so they
  cannot push at all.
- **GitHub's refusal is not verified live.** The claim that GitHub refuses a
  direct push under a `pull_request` rule comes from GitHub's documentation of
  the rule. The docs say so.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@2b3026e0954f — since
  2026-12-09T07:07:21Z (issue opened) — NOT verified: `hosts.yml` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable**.
  - The worker's check was unverified, so this run listed the commits since the
    issue opened with `gh api …/commits?sha=main&since=…&path=…`. The files were
    `INTENT.md` (none), `worker/deno/lib/agent_run_credential.ts`,
    `worker/deno/lib/github_app_auth.ts`,
    `worker/deno/lib/gh_credential_stage.ts`, `docs/THREAT-MODEL.md`,
    `docs/CONTAINMENT.md`, `docs/AGENT-ACCOUNTABILITY.md`,
    `worker/deno/lib/repo_settings_harden.ts` and
    `worker/deno/lib/default_branch_ruleset.ts` (none).
  - The hits are this issue's own merged increments (#5885, #5910, #5913, #5918,
    #5920, #5923, #5932, #5933, #5937), #5849's verification (#5894, #5902),
    #5905's egress-proxy fix (#5906) and #5860's Environments change to
    `repo_settings_harden.ts` (#5928). None contradicts this issue.
- The reviewer comment about renewal giving up about 11 minutes before expiry is
  already fixed on main. After a failed bounded series, `RunCredential` starts
  another every `DEFAULT_CONTINUED_RETRY_MS` (5 minutes)
  (`#scheduleContinuedRetry` in `worker/deno/lib/agent_run_credential.ts`).
- Whether every fleet repository has had `repo-settings-harden --apply` run is
  not visible from this repository. It needs an admin token, and this run did
  not read any other repository's rulesets.

## Evidence

Docs and a test only: no UI file changes.

```mermaid
flowchart LR
    A[agent push to default branch<br/>with issue-role write token] --> B{pull_request rule<br/>on the branch?}
    B -- "yes, App not a bypass actor" --> C[GitHub refuses the push<br/>change lands only through a PR]
    B -- "no: direct-push or opted-out branch,<br/>repo not hardened" --> D[push can land directly<br/>residual named in R11]
    B -- "yes, but App is a bypass actor" --> D
```

- **Docs-drift test (security-fix regression test).**
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub's pull_request rule, not the worker, keeps the agent's write token off the default branch, and name the branches it leaves uncovered (Issue #5879)`.
  - It pins the record inside the "Theme 3 — Rule of Two (capability
    concentration)" section of `docs/AGENT-ACCOUNTABILITY.md`. A negative
    control checks the record appears nowhere else in that file.
  - It pins the R11 risk cell, read from the "⚖️ Residual risks" section of
    `docs/THREAT-MODEL.md` through `assertPins`.
  - Red against the base branch's two docs: `1 passed | 1 failed`, with
    `AssertionError: section is missing pin "Default-branch protection for the
    agent's write token"`.
    Green at the head.
- **Live-source test.**
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the facts the default-branch record cites hold: VibeCoder's committed ruleset requires a pull request with no bypass actors, and no agent token ceiling grants administration (Issue #5879)`.
  - It parses `infra/rulesets/main.json`: a `pull_request` rule is present and
    `bypass_actors` is empty.
  - It imports `AGENT_ISSUE_ROLE_PERMISSIONS`,
    `AGENT_DISCUSSION_ROLE_PERMISSIONS` and `AGENT_READ_ROLE_PERMISSIONS`. None
    grants `administration`, and the issue role grants `contents: write`.
  - Green on base and head: it guards the facts, not the new text.
- **Claims checked against the head code.**
  - `APPROVAL_PULL_REQUEST_RULE`, `holdForPushPolicy` and
    `planDefaultBranchPullRequest` are in
    `worker/deno/lib/repo_settings_harden.ts`. That file's ruleset PUT keeps the
    existing `bypass_actors` unchanged.
  - GHA-PERM-004 is in `worker/deno/lib/repo_settings_scanner.ts`. It reads
    `rules/branches/…`, which does not show bypass actors.
  - No agent launch path reads `rules/branches`.
- **Trigger closure.** The trigger is the agent's write token landing a change
  on the target repository's default branch without a pull request.
  - **Closed** by GitHub's `pull_request` rule wherever that rule applies and
    the App is not a bypass actor.
  - **Not closed** on direct-push or opted-out branches, on repositories not
    hardened, or where a bypass actor admits the App. Each case is named in R11
    and in the Rule of Two record rather than claimed closed.
  - This diff changes no enforcement, so it opens no new bypass.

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
  — reviewer: met — reason: fixture evidence only.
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
  R11 (extended in this diff with the default-branch residual),
  `docs/CONTAINMENT.md` and `docs/AGENT-ACCOUNTABILITY.md` — reviewer: met —
  reason: the reviewer judged its combined bullet `partial` only for the
  container runtimes, recorded in the entry above, and said "The docs are
  updated, and this diff extends R11".
- **met** — "Keep changes minimal, reviewable and deployable; no
  human-supervised acceptance step" — evidence: a docs-and-test diff — reviewer:
  met
- **partial** — "Protect the target repository's default branch so the write
  token can only land changes through a PR." — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts::the Rule of Two section and R11 record that GitHub's pull_request rule, not the worker, keeps the agent's write token off the default branch, and name the branches it leaves uncovered (Issue #5879)`
  and `worker/deno/lib/repo_settings_harden.ts` (`planDefaultBranchPullRequest`,
  Issue #2680) — reviewer: partial — reason: external: the protection is
  GitHub's `pull_request` rule, which the existing `repo-settings-harden`
  applies. It needs an admin token, so an operator applies it per repository
  with
  `deno run -A worker/deno/mod.ts repo-settings-harden --repo <owner/repo>
  --apply`.
  The command reports each direct-push branch, and the owner decides those. A
  ruleset that lists the App as a bypass actor must have that entry removed by a
  repository admin. The record names all of these, and the worker does not check
  them at launch.
- **missing** — "handle expiration/401 with a bounded safe retry where
  appropriate" — evidence:
  `worker/deno/tests/agent_run_credential_probe_5879_test.ts::a token the probe finds revoked is replaced through refresh: the file holds the new token, the warning names the repository without token text, and stop revokes only the replacement`
  — reviewer: missing — reason: this run's reviewer gave no verdict, and the
  previous increment's reviewer said `missing`. The worker side is on main.
  Expiry is refreshed ahead with bounded retries, and a 401 found by the
  5-minute probe mints replacements through the same retries. The shim does not
  retry the agent's own failed call, because a re-run could repeat an earlier
  write in the same command. Between probes, a revoked token's calls still fail
  for up to 5 minutes.
- **partial** — "Coordinate #5861 worker PAT retirement, but do not wait on its
  Actions workflow migration (#5860); separate CI credentials from agent
  credentials" — evidence:
  `worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts::the identity section records that the agent's per-run credential is separate from the worker PAT and from CI secrets, and names what still reaches the PAT (Issue #5879)`
  — reviewer: partial — reason: blocked: stSoftwareAU/VibeCoder#5861 — this
  run's reviewer gave no verdict, and the previous increment's reviewer said
  `partial`. The coordination is recorded and noted on #5861. Retiring the PAT
  is #5861's own work, and #5861 is open.
- **unrequested** — the new test's negative control, which requires the
  default-branch record to appear only in the Rule of Two section — reviewer:
  unrequested — reason: the repository's documentation-drift rule asks for a
  section-scoped pin with an absence check outside it. It guards against the
  record moving to a section that no longer states the rule.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Documentation-drift tests, condition 1 "Section-scoped"
  (enforced by review): the R11 pins read the row from the whole file and pinned
  through `flatWholeFile` — evidence:
  `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts:55` —
  reason: fixed in this diff. The row is now read from
  `section(threatModel, "Residual risks")`, and the cell is pinned through
  `assertPins`.
- **violation** — Verify a claim about another component before you write it:
  "the per-run write token carries `contents: write`" ignored the discussion
  roles, which cap `contents` at read — evidence:
  `docs/AGENT-ACCOUNTABILITY.md:821` and `docs/THREAT-MODEL.md:269` — reason:
  fixed in this diff. Both now say "the issue-role write token".
- **clean** — Australian English; the Theme 3 pins are section-scoped with an
  absence check through `withoutSection`. Conditions 2 to 4 hold: the rule is
  one code cannot express, facts come from live sources, and each pin identifies
  its rule. Every pin is text this diff adds, so the test fails without it.
  Claims about `repo_settings_harden.ts`, `repo_settings_scanner.ts` and
  `agent_run_credential.ts` are backed by the head code. No named-but-absent
  tests; the insertion points break no back-references. Optional notes not
  chased: "GHA-PERM-004" is retyped (it is not exported), and the
  `administration` check lists the three ceilings by hand.

The Spec reviewer's finding that the docs ignored ruleset bypass actors is also
fixed in this diff. Both docs now say neither `repo-settings-harden` nor the
audit checks them.

Both reviewers first failed with HTTP 429 (Fable rate limit) and were
re-dispatched on Opus. Both reviewed head `9d99240295`. The fixes above are in
`7f8fbb87f4`, which was not re-reviewed.

## Test Plan

- Added `worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts`
  (two tests). On the final docs:
  `deno test --allow-read worker/deno/tests/agent_write_token_default_branch_5879_docs_test.ts worker/deno/tests/agent_credential_pat_coordination_5879_docs_test.ts`
  gave `4 passed | 0 failed`. With the base branch's two docs restored, it gave
  `1 passed | 1 failed`. The red is the first test, on its first pin.
- No existing test was edited.
- `npx markdownlint-cli2` on the two docs: 0 issues.
- `./quality.sh < /dev/null` on head `7f8fbb87f4`:
  `Result: PASSED (with
  skipped checks)`.
  - All other stages passed: deno tests, deno lint, type check, fmt,
    markdownlint, mermaid, semgrep and gitleaks.
  - `config integration` was skipped ("deno or .config.json not available").
  - `checkov` was skipped (no checkov on PATH, and no docker or podman). The CI
    checkov job stays authoritative.
  - The gate ran before this summary was written. The summary commit changes
    only this file.

## Merge verification

- Pending: CI on the head.

Not done or not checked:

- the `partial` and `missing` entries above;
- live GitHub verification of the `pull_request` rule's refusal, or of any fleet
  repository's live rulesets;
- container launches per runtime;
- CI on the head, which was not observed;
- a re-review of the fix commit `7f8fbb87f4`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
