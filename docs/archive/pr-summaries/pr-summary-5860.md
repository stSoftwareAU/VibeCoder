# PR Summary — Issue #5860

## Summary

Audit check 42 now checks that a deploy job's Environment really is
default-branch-only. Before this change, a job naming `production` passed on
the name alone. The audit now reads the named Environment's
deployment-branch policy from the GitHub API:

- Any Environment name passes if its policy allows only the default branch.
- `production` is flagged when it is missing or open to other branches.
- When the policy cannot be read, the run summary names it as a skipped
  check. It is never reported as compliant.

The rest of #5860 was delivered by #5928: hardening, the owner-step listing,
the template check, and the unfiltered-`push` rule. Moving the secret values
is still the owner's step. Part of #5860.

## Spec

### Intent and Rationale

- The issue's rule is "a `deploy`-category job that reads a secret without
  `environment:` naming a **default-branch-only** Environment". A name alone
  proves nothing: a `production` Environment open to all branches gives every
  pushed branch its secrets.
- The audit reads the policy itself rather than relying on hardening having
  run, so it judges the repository as it stands.

### Essential Design Decisions

- The rule's parts live in one place, `worker/deno/lib/deploy_environment_policy.ts`:
  the `customPoliciesOnly` and `isDefaultBranchPolicy` predicates and the
  `readEnvironmentPolicy` read. The audit judges with `environmentBranchStatus`.
  Hardening (`planDeployEnvironment`, `readDeployment`) plans its writes from
  the same predicates and read.
- Default-branch-only means all three of:
  - the policy is "selected branches" (custom rules, not "protected branches");
  - there is at least one rule;
  - every rule is a branch rule naming the default branch exactly.

  A tag rule, an extra pattern or an empty list fails.
- How each read failure is handled:
  - An unreadable Environment, or an unknown default branch, is `unknown`. It
    raises no finding and is recorded as the skipped check
    `deploy environment '<name>' branch policy`, logged at warning.
  - A name the caller never read fails closed as "not read".
  - A truncated policy list, or a list response missing `total_count` or
    `branch_policies`, is a failed read. This now applies to hardening too,
    which reports a failed `deploy-environment` result and writes nothing.
- `scanDeploySecretEnvironments` now requires `environmentStatuses`, so no
  caller can drop back to the old name-only rule by leaving it out.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@6e12a2379f33 — since
  2026-12-08T08:31:10Z (issue opened) — 7 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `repo_settings_harden.ts` is named
  without a directory. Classification: **partially superseded**.
  - #5928 (`main@6e12a2379f33`) delivered Scope 1, 3 and 4 and most of Scope 2.
  - The seven #5717 commits only change dependency-audit workflows in
    `workflow_definitions.ts`, and add no deploy job.
  - The file that was not checked is `worker/deno/lib/repo_settings_harden.ts`.
    I read it at the head; this PR changes only its Environment read and
    predicates.
- The GitHub response shapes in the fixtures come from GitHub's REST
  documentation for `environments/{name}` and `deployment-branch-policies`.
  They were not observed live in this run.

## Evidence

Backend only; no UI files changed.

```mermaid
flowchart TD
    W["default-branch workflows"] --> N["deployJobEnvironmentNames:<br/>literal environments of<br/>secret-reading deploy jobs"]
    N --> R["readEnvironmentBranchStatuses<br/>GET environments/{name}<br/>+ deployment-branch-policies"]
    R -->|default-branch-only| OK["compliant (any name)"]
    R -->|missing / not-default-branch-only| F["BP-DEPLOY-SECRET-ENV-… item<br/>severity:high"]
    R -->|read failed| S["skipped check in run summary<br/>(never compliant)"]
```

Regression test:
`worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files a job naming production when production is open to all branches (Issue #5860)`.

- I ran it against `origin/main`'s production code in a throwaway worktree.
  It failed with `AssertionError: Values are not equal`: no issue was filed,
  because the base scanner accepted `production` by name.
- It passes at the head.

The original trigger is closed. The bypass was a deploy job writing
`environment: production` while that Environment allowed every branch. That
job is now filed as a `severity:high` finding naming the open policy. The
remaining routes all fail closed or are surfaced:

- An expression name is flagged as unresolvable.
- A missing Environment is flagged.
- A name the caller did not read is flagged as "not read".
- Only a failed API read leaves the job unjudged, and that read is listed as
  a skipped check.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Settings (automatic, no human gate): each fleet repository that
  deploys has a deployment Environment whose deployment-branch policy allows
  only the repository's default branch; no required reviewers and no wait
  timer — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a deploying repository gets the production environment planned, then written under apply (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`
  — reviewer: met — reason: delivered by #5928. This PR moves the predicates
  and the read into `deploy_environment_policy.ts`. Known limit: a deploy that
  uses OIDC or `GITHUB_TOKEN` alone holds no secret to lock, and is left to
  #5862.
- **met** — Audit check: a `deploy`-category job that reads a secret without
  `environment:` naming a default-branch-only Environment; also flag
  `on: push` with no `branches:` filter on any workflow that reads a
  non-`GITHUB_TOKEN` secret — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - production that is not default-branch-only is flagged`,
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - any Environment name is accepted when default-branch-only`,
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files a job naming production when production is open to all branches (Issue #5860)`,
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - push rule flags every unfiltered push form`
  — reviewer: met
- **met** — Workflow templates: templates in
  `worker/deno/lib/workflow_definitions.ts` that deploy declare `environment:`
  so new repositories start compliant — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - every workflow template starts compliant`
  — reviewer: met — reason: no template deploys (#5928). The test holds any
  future deploying template to check 42.
- **missing** — Owner step: move each existing deployment secret from
  repository/organisation level into the Environment, then delete the old
  copy; the worker can list which secrets need moving (names only) per
  repository — reviewer: met — reason: external: only the owner holds the
  secret values. The names-only list is delivered by #5928
  (`planDeployEnvironment`, `deploy-secret-migration` held step). For each
  name it lists, the owner runs
  `gh secret set <NAME> --env production --repo <repo>` and then
  `gh secret delete <NAME> --repo <repo>` (`--org` for an organisation
  secret).
- **partial** — Every fleet repository that deploys has a default-branch-only
  Environment, and its deployment secrets live only there — evidence:
  `worker/deno/lib/repo_settings_harden.ts` (`planDeployEnvironment`),
  `worker/deno/lib/deploy_environment_policy.ts` — reviewer: partial —
  reason: external: the Environment is written when setup's
  repository-settings hardening runs with `--apply` across the fleet. The
  secrets live only there once the owner completes the step above.
- **met** — The audit check fires on a fixture with a repo-level deploy
  secret and stays silent on the Environment form — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - fires on a repo-level deploy secret without an environment`,
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - silent on the Environment forms`,
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files nothing when the job names a default-branch-only environment: production`
  — reviewer: met
- **met** — No existing deployment from the default branch breaks —
  evidence:
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer judges nothing when the environment read fails, and names the skipped check (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`
  — reviewer: met — reason: the audit only reads. Hardening's write order
  and restore are from #5928, and a read it cannot trust now writes nothing.
- **unrequested** — A truncated or malformed deployment-branch policy list
  now fails hardening's `deploy-environment` read instead of being judged —
  reviewer: unrequested — reason: the shared read must not judge a partial
  list. Hardening fails safe: it reports the failure and writes nothing.
- **unrequested** — `scanDeploySecretEnvironments` requires its options
  argument (`environmentStatuses`) — reviewer: unrequested — reason: a
  required input stops any caller from silently falling back to the old
  name-only rule.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5860.json` lists
  the new module — reviewer: unrequested — reason: the quality gate's
  lib-sweep ledger needs every new `worker/deno/lib` module.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: a policy list missing `total_count`
  or `branch_policies` was judged as empty or complete — evidence:
  `worker/deno/lib/deploy_environment_policy.ts:138` — reason: fixed in this
  diff (malformed response is `ok: false` naming the field; tests
  `readEnvironmentPolicy - a policy list missing total_count is not ok and names the field`
  and `… missing branch_policies …`)
- **violation** — Log Levels Are a Promise: a handled, retried policy-read
  failure logged at ERROR — evidence:
  `worker/deno/lib/idle_task_templates/github_actions_audit_template.ts:1391`
  — reason: fixed in this diff (logged at warning, still recorded as a
  skipped check)
- **violation** — Changing a shared helper changes every caller: hardening's
  new truncation behaviour was tested only at the helper — evidence:
  `worker/deno/lib/repo_settings_harden.ts:2739` — reason: fixed in this diff
  (`hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`;
  the hardening fake now sends `total_count`)
- **violation** — Docs over-claimed that hardening shares
  `environmentBranchStatus` — evidence:
  `docs/GITHUB-ACTIONS-AUDIT-SCAN.md:933` — reason: fixed in this diff (doc
  and module header name the shared predicates and read precisely)
- **violation** — "How" tests asserting the stub's call list — evidence:
  `worker/deno/tests/deploy_environment_policy_test.ts:130` — reason: fixed
  in this diff (call assertions removed; the not-called case now makes the
  policy endpoint throw and asserts the outcome)
- **violation** — DRY: the literal-environment rule written twice —
  evidence: `worker/deno/lib/deploy_secret_environment_scanner.ts:358` —
  reason: fixed in this diff (one `literalEnvironment` helper used by
  `deployJobEnvironmentNames` and the scan)
- **clean** — The reviewer checked these and found them compliant:
  - Australian English.
  - Outcome tests for every policy shape, including 404, 500 with the cause
    asserted, truncation and case folding.
  - The scanner's not-read path fails closed.
  - All three template paths are covered: compliant, flagged and skipped.
  - Every named test exists, and nothing exists only for a test to read.
  - The old name-only rule is removed with no fallback.
  - The prompt, DESIGN-PRINCIPLES and the audit doc agree.
  - Environment names are URL-encoded.
  - No persisted shape changed.
  - The edited existing tests still go red without their code.

  The reviewer found no rule in the standards marked "by review only".

## Test Plan

- Added `worker/deno/tests/deploy_environment_policy_test.ts`:
  - `environmentBranchStatus` for missing, all-branches, protected-branches,
    default-only, extra, tag and empty rules, and exact-name cases.
  - `readEnvironmentPolicy` and `readEnvironmentBranchStatuses` for 404, 500
    (the cause is asserted), truncation, case-insensitive keys, and malformed
    list responses.
- `worker/deno/tests/deploy_secret_environment_scanner_test.ts`:
  - Every call now passes `environmentStatuses`. Tests that relied on
    `production` passing still assert the same, with `production` marked
    default-branch-only.
  - "another environment name or an expression is flagged" became
    `scan - an expression environment is flagged as unresolvable`. Its
    `staging` → "not `production`" expectation is obsolete, because the issue
    accepts any default-branch-only name. That case is now covered by
    `scan - any Environment name is accepted when default-branch-only`, which
    has a not-default control.
  - Added tests for not-default, missing, unknown, not-read, case-insensitive
    lookup, and `deployJobEnvironmentNames`.
- `worker/deno/tests/github_actions_audit_template_test.ts`:
  - The production-silent test is renamed to "…names a default-branch-only
    environment: production". Its stub now answers the Environment endpoints
    and it still asserts no finding.
  - Added the open-to-all-branches regression test and the
    HTTP 500 skipped-check test, which asserts the check name and `HTTP 500`
    in the summary.
- `worker/deno/tests/repo_settings_harden_test.ts`:
  - Added the truncated-list `hardenRepo` test.
  - The hardening fake now sends `total_count`. No assertion was removed.
- Targeted runs of the four test files above: 272 passed, 0 failed.
- `./quality.sh < /dev/null` on the final code commit passed with skipped
  checks: config integration and checkov were skipped because their tools are
  not installed here.

Not done or not checked: the GitHub API responses were not observed live, and
the owner's secret migration and fleet-wide `--apply` stay external.
