# PR Summary — Issue #5860

## Summary

Audit check 42 now checks that a deploy job's Environment really is
default-branch-only. Before this change, a job naming `production` passed on the
name alone. The audit now reads the named Environment's deployment-branch policy
from the GitHub API:

- Any Environment name passes if its policy allows only the default branch.
- `production` is flagged when it is missing or open to other branches.
- When the policy cannot be read, the run summary names it as a skipped check.
  It is never reported as compliant.

The owner-step listing also now covers a deploy job that reads the whole secrets
context (`toJSON(secrets)` or `secrets[...]`). Such a job can read any secret,
but before this change it produced no names, so the owner got no migration list.
Hardening now lists every repository- and organisation-level secret for that
repository. The text tells the owner to move only the secrets the deploy jobs
use. A secret that is not a deployment credential stays where it is. A
deployment credential that a non-deploy job or another repository also reads is
not migrated until its broad-scope copy is deleted, because the Environment's
default-branch-only policy cannot restrict a copy that remains: the owner moves
every deployment consumer to the Environment, or gives the other consumers their
own suitably scoped credential, then deletes the copy, and reports the migration
as incomplete until it is gone.

A Deno Deploy step now counts as a deploy: `deno deploy`, `deployctl deploy` and
the `denoland/deployctl` action. A read-only survey of the 16 fleet repositories
found exactly one with a deploy job: `stSoftwareAU/GRQ-www`, whose `deploy.yml`
runs `deno deploy --prod` with `secrets.DENO_DEPLOY_TOKEN`. It is dormant today:
the step is skipped until `vars.DENO_DEPLOY_APP` is set. The classifier missed
it, so hardening would never have created its Environment and check 42 would
never have flagged the job. Hardening now plans `production`, deploying from
`Develop` only, for that repository. The owner-step text now also says to make
each deploy job declare `environment: production` before moving a secret into
it, because a job that names no Environment cannot see that secret.

The rest of #5860 was delivered by #5928: hardening, the owner-step listing, the
template check, and the unfiltered-`push` rule. Writing the Environment needs
the owner's admin login (setup's `repo-settings-harden` with apply). Moving the
secret values is still the owner's step. Part of #5860.

## Spec

### Intent and Rationale

- The issue's rule is "a `deploy`-category job that reads a secret without
  `environment:` naming a **default-branch-only** Environment". A name alone
  proves nothing: a `production` Environment open to all branches gives every
  pushed branch its secrets.
- The audit reads the policy itself rather than relying on hardening having run,
  so it judges the repository as it stands.

### Essential Design Decisions

- The rule's parts live in one place,
  `worker/deno/lib/deploy_environment_policy.ts`: the `customPoliciesOnly` and
  `isDefaultBranchPolicy` predicates and the `readEnvironmentPolicy` read. The
  audit judges with `environmentBranchStatus`. Hardening
  (`planDeployEnvironment`, `readDeployment`) plans its writes from the same
  predicates and read.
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

- Intent revalidation: review — reviewed main@cd2fe2d08d36 — since
  2026-12-08T08:31:10Z (issue opened) — 8 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `repo_settings_harden.ts` is named
  without a directory. Classification: **partially superseded**.
  - #5928 (`main@6e12a2379f33`) delivered Scope 1, 3 and 4 and most of Scope 2.
  - The seven #5717 commits only change dependency-audit workflows in
    `workflow_definitions.ts`, and add no deploy job.
  - #5930 (`main@a3b4dd95e26f`) changes check 27 (secret exfiltration) in the
    prompt and adds its pre-filer, not check 42. It is merged into this branch
    (`bc4c1b18b6`). The two conflicts were the template's imports and the audit
    doc's pre-filer order. The deploy pre-filer now runs after the
    secret-exfiltration pre-filer, and the doc says so.
  - The file that was not checked is `worker/deno/lib/repo_settings_harden.ts`.
    I read it at the head; this PR changes only its Environment read and
    predicates.
- Fleet survey, 2026-12-13, read-only with the fleet token (push, not admin)
  over the 16 repositories in the run config:
  - Every job reading a non-`GITHUB_TOKEN` secret was listed. Apart from
    GRQ-www's `deploy`, they scan, upload coverage or push back to their own
    repository (`SEMGREP_APP_TOKEN`, `GITLEAKS_LICENSE`, `CODECOV_TOKEN`,
    `ACTIONS_PUSH*`, `COMPANY_REPORTS_TOKEN`), so none deploys.
  - A `hardenRepo` dry run (`apply: false`) at this head plans
    `deploy-environment` steps for GRQ-www alone: create `production` and allow
    `Develop` only.
  - GRQ-www has no Environments, no repository-level secrets, and 6 organisation
    secrets, none of which is `DENO_DEPLOY_TOKEN`. So no owner-step entry is
    planned: there is no repository- or organisation-level copy to move. Its
    deploy step is skipped until `vars.DENO_DEPLOY_APP` is set.
  - GRQ-www's deploy job names no `environment:`. Check 42 now files it; that
    workflow fix belongs in GRQ-www.
  - Nothing was written to any fleet repository.
- The GitHub response shapes in the fixtures come from GitHub's REST
  documentation for `environments/{name}` and `deployment-branch-policies`. They
  were not observed live in this run.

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

- I ran it against `origin/main`'s production code in a throwaway worktree. It
  failed with `AssertionError: Values are not equal`: no issue was filed,
  because the base scanner accepted `production` by name.
- It passes at the head.

The original trigger is closed. The bypass was a deploy job writing
`environment: production` while that Environment allowed every branch. That job
is now filed as a `severity:high` finding naming the open policy. The remaining
routes all fail closed or are surfaced:

- An expression name is flagged as unresolvable.
- A missing Environment is flagged.
- A name the caller did not read is flagged as "not read".
- Only a failed API read leaves the job unjudged, and that read is listed as a
  skipped check.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Settings (automatic, no human gate): each fleet repository that
  deploys has a deployment Environment whose deployment-branch policy allows
  only the repository's default branch; no required reviewers and no wait timer
  — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a deploying repository gets the production environment planned, then written under apply (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`
  — reviewer: partial — reason: delivered by #5928 for a repository whose
  deploy job reads a secret other than `GITHUB_TOKEN`. This PR moves the
  predicates and the read into `deploy_environment_policy.ts`. Not delivered: a
  deploy that uses OIDC or `GITHUB_TOKEN` alone is not detected as a deploy
  (`deployJobSecretNames` sets `deploys` only after finding such a secret, and
  `hardenRepo` plans the Environment only when it is set), so that repository
  gets no Environment. It holds no secret to lock, and is left to #5862.
- **met** — Audit check: a `deploy`-category job that reads a secret without
  `environment:` naming a default-branch-only Environment; also flag `on: push`
  with no `branches:` filter on any workflow that reads a non-`GITHUB_TOKEN`
  secret — evidence:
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
- **met** — Owner step: move each existing deployment secret from
  repository/organisation level into the Environment, then delete the old copy;
  the worker can list which secrets need moving (names only) per repository —
  evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a Deno Deploy repository gets the production environment planned and its organisation secret listed (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - secrets at repository or organisation level are reported by name, case-insensitively, as one held owner step (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - a deploy job reading the whole secrets context lists every repository and organisation secret for the owner (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::applyRepoSettingsPlan - the owner step is reported and never sent, even under apply (Issue #5860)`,
  and the fleet survey under Undiscoverable Facts — reviewer: met — reason: the
  names-only list works per repository, and now reaches the fleet's one
  deploying repository (GRQ-www). The text covers a deployment credential that
  a non-deploy job or another repository also reads: it says the broad-scope
  copy must be deleted once every deployment consumer has moved or been given
  its own credential, and the migration reported as incomplete until then, so
  nothing is deleted blindly. Across the 16 fleet repositories there is no
  repository- or organisation-level deployment secret to move: GRQ-www's
  `DENO_DEPLOY_TOKEN` exists nowhere yet. So "met" rests on there being nothing
  to move today, not on a move that happened. The owner-step text now also says
  to make the deploy job declare `environment: production` before moving a
  secret, so the deploy never reads an empty value.
- **partial** — Every fleet repository that deploys has a default-branch-only
  Environment, and its deployment secrets live only there — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - a Deno Deploy job is a deploy: flagged without an environment, its secret listed (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a Deno Deploy repository gets the production environment planned and its organisation secret listed (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a deploying repository gets the production environment planned, then written under apply (Issue #5860)`,
  and the fleet survey under Undiscoverable Facts — reviewer: partial — reason:
  external: GRQ-www is the only fleet repository with a deploy job (dormant
  until `vars.DENO_DEPLOY_APP` is set). This diff closes the worker-side gap
  that hid it (`deno deploy` was not a deploy step), and a dry run now plans its
  `production` Environment, deploying from `Develop` only. Writing it needs the
  owner's admin login (setup's `repo-settings-harden` with apply); the fleet
  account has push, not admin. "Secrets live only there" holds only because no
  deployment secret exists anywhere yet.
- **met** — The audit check fires on a fixture with a repo-level deploy secret
  and stays silent on the Environment form — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - fires on a repo-level deploy secret without an environment`,
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - silent on the Environment forms`,
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files nothing when the job names a default-branch-only environment: production`
  — reviewer: met
- **met** — No existing deployment from the default branch breaks — evidence:
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer judges nothing when the environment read fails, and names the skipped check (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`
  — reviewer: met — reason: the audit only reads. Hardening's write order and
  restore are from #5928, and a read it cannot trust now writes nothing.
- **unrequested** — A truncated or malformed deployment-branch policy list now
  fails hardening's `deploy-environment` read instead of being judged —
  reviewer: unrequested — reason: the shared read must not judge a partial list.
  Hardening fails safe: it reports the failure and writes nothing.
- **unrequested** — `scanDeploySecretEnvironments` requires its options argument
  (`environmentStatuses`) — reviewer: unrequested — reason: a required input
  stops any caller from silently falling back to the old name-only rule.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5860.json` lists the
  new module — reviewer: unrequested — reason: the quality gate's lib-sweep
  ledger needs every new `worker/deno/lib` module.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: a policy list missing `total_count` or
  `branch_policies` was judged as empty or complete — evidence:
  `worker/deno/lib/deploy_environment_policy.ts:138` — reason: fixed in this
  diff (malformed response is `ok: false` naming the field; tests
  `readEnvironmentPolicy - a policy list missing total_count is not ok and names the field`
  and `… missing branch_policies …`)
- **violation** — Log Levels Are a Promise: a handled, retried policy-read
  failure logged at ERROR — evidence:
  `worker/deno/lib/idle_task_templates/github_actions_audit_template.ts:1391` —
  reason: fixed in this diff (logged at warning, still recorded as a skipped
  check)
- **violation** — Changing a shared helper changes every caller: hardening's new
  truncation behaviour was tested only at the helper — evidence:
  `worker/deno/lib/repo_settings_harden.ts:2739` — reason: fixed in this diff
  (`hardenRepo - a truncated deployment-branch policy list fails the environment step and writes nothing (Issue #5860)`;
  the hardening fake now sends `total_count`)
- **violation** — Docs over-claimed that hardening shares
  `environmentBranchStatus` — evidence: `docs/GITHUB-ACTIONS-AUDIT-SCAN.md:933`
  — reason: fixed in this diff (doc and module header name the shared predicates
  and read precisely)
- **violation** — "How" tests asserting the stub's call list — evidence:
  `worker/deno/tests/deploy_environment_policy_test.ts:130` — reason: fixed in
  this diff (call assertions removed; the not-called case now makes the policy
  endpoint throw and asserts the outcome)
- **violation** — DRY: the literal-environment rule written twice — evidence:
  `worker/deno/lib/deploy_secret_environment_scanner.ts:358` — reason: fixed in
  this diff (one `literalEnvironment` helper used by `deployJobEnvironmentNames`
  and the scan)
- **violation** — Writing a gate over text (a "does not fire" test for each
  look-alike): the case-insensitive `deno deploy` pattern matched the product
  name "Deno Deploy" in an `echo` or a comment — evidence:
  `worker/deno/lib/deploy_secret_environment_scanner.ts:56` — reason: fixed in
  this diff (the `deno deploy` and `deployctl deploy` patterns are
  case-sensitive; the Deno Deploy test asserts both look-alikes stay out, and
  fails with `/i` restored)
- **clean** — The reviewer checked these and found them compliant:
  - The Deno Deploy change (third review, over that change alone): Australian
    English; outcome tests through `scan`, `deployJobSecretNames`, `isDeployJob`
    and `hardenRepo`; both new tests red against the previous scanner; each of
    the three new forms fails its own assertion when removed; one shared
    `isDeployJob` for check 42 and hardening; no doc or prompt enumerates the
    full command list.
  - The whole-secrets-context owner listing (second review, over that change
    alone): outcome tests through `planDeployEnvironment` and `hardenRepo`; the
    edited `deployJobSecretNames` equalities only add `readsAllSecrets`, and
    none lost a check; secret-list read failures are still reported; SETUP.md
    matches the code.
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
    `scan - an expression environment is flagged as unresolvable`. Its `staging`
    → "not `production`" expectation is obsolete, because the issue accepts any
    default-branch-only name. That case is now covered by
    `scan - any Environment name is accepted when default-branch-only`, which
    has a not-default control.
  - Added tests for not-default, missing, unknown, not-read, case-insensitive
    lookup, and `deployJobEnvironmentNames`.
- `worker/deno/tests/github_actions_audit_template_test.ts`:
  - The production-silent test is renamed to "…names a default-branch-only
    environment: production". Its stub now answers the Environment endpoints and
    it still asserts no finding.
  - Added the open-to-all-branches regression test and the HTTP 500
    skipped-check test, which asserts the check name and `HTTP 500` in the
    summary.
- `worker/deno/tests/repo_settings_harden_test.ts`:
  - Added the truncated-list `hardenRepo` test.
  - The hardening fake now sends `total_count`. No assertion was removed.
  - Added the two whole-secrets-context tests: the `planDeployEnvironment` one
    (repository A, B and organisation C all listed, with the move-only-what-
    deploys caution and the shared-deployment-credential instruction) and the `hardenRepo` one (a deploy
    job reading only `toJSON(secrets)` reports the repository secret). Both were
    red before the fix: no owner step was planned.
- `deployJobSecretNames` equalities now include `readsAllSecrets`. A
  `secrets[inputs.name]` case was added, which asserts `true`.
- After the `origin/main` merge (`bc4c1b18b6`), targeted runs of the four test
  files above gave 277 passed, 0 failed.
- Deno Deploy (added after the fleet survey). Both tests failed against the
  previous scanner and pass now:
  - `scan - a Deno Deploy job is a deploy: flagged without an environment, its secret listed (Issue #5860)`
    uses a fixture shaped like GRQ-www's `deploy.yml`. It also covers
    `deployctl deploy`, the `denoland/deployctl` action, and look-alikes that
    stay out (`deno deployment`, `deno check`, and "Deno Deploy" in an `echo`
    and in a comment).
  - `hardenRepo - a Deno Deploy repository gets the production environment planned and its organisation secret listed (Issue #5860)`
    asserts the planned Environment steps, the organisation-level
    `DENO_DEPLOY_TOKEN` in the owner step, and that `CODECOV_TOKEN` (read by no
    deploy job) is left out.
  - The four test files then gave 279 passed, 0 failed, run with stdin from
    `/dev/null`.
- `./quality.sh < /dev/null` passed on `bc4c1b18b6`, with skipped checks: config
  integration and checkov were skipped because their tools are not installed
  here.

- The owner-step text now asks for `environment: production` on the deploy job
  before a secret moves.
  `planDeployEnvironment - a deploy job reading the
  whole secrets context lists every repository and organisation secret for the
  owner (Issue #5860)`
  asserts it, and fails against the previous text. `docs/SETUP.md` says the
  same.

Not done or not checked: no fleet repository has an Environment yet, so the
`environments/{name}` and `deployment-branch-policies` response shapes for an
existing Environment were not observed live. The fleet survey did read the
workflow, environment-list and secret-list endpoints live. The owner's secret
migration and the fleet-wide `--apply` stay external. The reviewers judged the
branch before the `origin/main` merge. The merge's conflict resolution (imports
and one doc sentence) was not re-reviewed. CI on the head was not observed.
