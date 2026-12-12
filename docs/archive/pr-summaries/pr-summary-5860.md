# PR Summary — Issue #5860

## Summary

Locks fleet deployment secrets to the default branch with a GitHub Environment,
so a workflow on a pushed feature or `probe-*` branch cannot read them.

- **Settings.** Repository-settings hardening
  (`worker/deno/lib/repo_settings_harden.ts`, `planDeployEnvironment`) runs on a
  repository whose default-branch workflows deploy. A repository counts when a
  publish/release/deploy job reads a non-`GITHUB_TOKEN` secret. There it creates
  or restricts the `production` Environment so its deployment-branch policy
  allows only the default branch. It never adds reviewers or a wait timer. On an
  existing environment, the owner's reviewers, wait timer and admin-bypass
  setting are re-sent unchanged. It also reports, by name only, the deploy
  secrets still held at repository or organisation level, as a held owner step
  that is never sent.
- **Audit check 42** (`severity:high`,
  `BP-DEPLOY-SECRET-ENV-<workflow-basename>`). The native pre-filer
  `worker/deno/lib/deploy_secret_environment_scanner.ts` is wired into the
  GitHub Actions audit as step 5g2. It flags two things:
  - a deploy job that reads a non-`GITHUB_TOKEN` secret without
    `environment: production`;
  - an `on: push` with no `branches:` filter on a workflow that reads such a
    secret.

  The check is documented in `prompts/github_actions_audit/prompt.md`.
- **Templates.** No template in `worker/deno/lib/workflow_definitions.ts`
  deploys or triggers on `push`. A test holds every template to check 42.

Moving the secret values is the owner's step and stays open. Part of #5860.

## Spec

### Intent and Rationale

- The org rule is that deployments run only from the default branch. A
  default-branch-only Environment makes GitHub enforce it: a job on any other
  ref is refused the Environment's secrets.
- One scanner module owns the `deploy`-category test. The audit pre-filer and
  the hardening step both call it (`deployJobSecretNames`), so they agree on
  which repositories deploy.

### Essential Design Decisions

- **What counts as deploying.** A repository "deploys" when a deploy job reads a
  non-`GITHUB_TOKEN` secret, because only then is there a secret to lock. A job
  is a deploy job from its steps (the publish/release commands and actions), or
  when it already names `environment: production`. An `environment:` key alone
  does not count, so the fleet's gitleaks job gated by
  `environment: scanning-secrets` is neither flagged nor counted. These are not
  detected and get no Environment:
  - a deploy that uses OIDC or `GITHUB_TOKEN` alone;
  - a deploy done through a job-level reusable-workflow call (GitHub does not
    allow `environment:` on such a job; a local called workflow is scanned on
    its own).
- **The Environment name is `production`** (`DEPLOY_ENVIRONMENT_NAME`), which is
  the issue's example and the one hardening creates. The audit treats any other
  name, or an expression, as non-compliant. An Environment that the owner keeps
  default-branch-only under another name is waived with the in-source
  `best-practice-ignore` marker the sibling pre-filers use.
- **Write order.** The deployment-branch policy has to be switched to custom
  before a branch policy can be added: `PUT`, then `POST` the default branch,
  then `DELETE` any stray branch or tag policy. Adding before deleting keeps the
  default branch allowed whenever a write fails. The one remaining window is a
  `PUT` that succeeds followed by a `POST` that fails. That is reported as a
  failed result, and the next run plans the `POST` again. A tag-triggered deploy
  using `environment: production` is refused once this applies, as the org rule
  intends. The `PUT` step's warning says so.
- **Rules taken literally.** The push rule flags a tags-only or
  `branches-ignore` push trigger too, because neither is a `branches:` filter.
  An unparseable default-branch workflow is a failed `deploy-environment`
  result, never a silent "does not deploy". A secret list longer than the single
  page read is also a failed result.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5b1651236050 — since
  2026-12-08T08:31:10Z (issue opened) — 7 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `repo_settings_harden.ts` is named
  without a directory. Classification: **actionable**.
  - The seven listed commits (#5881–#5915, Issue #5717) change dependency-audit
    workflows in `workflow_definitions.ts`. None of them adds a deploy or an
    `environment:`.
  - The NOT-checked file is `worker/deno/lib/repo_settings_harden.ts`. At the
    head it has no Environment handling before this PR.
- GitHub's `PUT repos/{repo}/environments/{name}` was not called live.
  Re-sending the existing protection rules guards against the endpoint resetting
  the fields a body omits. This run did not observe whether it does.
- This repository's own 16 workflows give no check-42 finding, and
  `deploys: false` (see the corpus run below). That matches #5665, which records
  VibeCoder as deploying nothing.

## Evidence

Backend and CLI only; no UI files changed.

```mermaid
flowchart TD
    W["default-branch workflows<br/>(contents API)"] --> D{"deployJobSecretNames:<br/>deploy job reads a<br/>non-GITHUB_TOKEN secret?"}
    D -- no --> N["nothing read or planned"]
    D -- yes --> E["read environments/production,<br/>its branch policies,<br/>repo + org secret names"]
    E --> P["PUT policy = custom<br/>(existing protection re-sent)"]
    P --> A["POST default-branch policy"]
    A --> X["DELETE stray branch/tag policies"]
    E --> O["held owner step:<br/>secret names to move"]
    W --> S["audit step 5g2:<br/>scanDeploySecretEnvironments"] --> F["BP-DEPLOY-SECRET-ENV-… issue<br/>(severity:high)"]
```

Regression tests, each observed red against `origin/main`'s production code and
green at the head:

- `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files a deploy job with no environment`.
  With base `github_actions_audit_template.ts` it fails with
  `AssertionError: Values are not equal` (no issue filed). At the head it
  passes.
- `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - fires on a repo-level deploy secret without an environment`.
  On base, `TS2307 Cannot find module … deploy_secret_environment_scanner.ts`.
- `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a deploying repository gets the production environment planned, then written under apply (Issue #5860)`.
  On base, `TS2305 … has no exported member 'planDeployEnvironment'`.

Original trigger closed. On a hardened repository, a workflow pushed to any
non-default ref is refused the `production` Environment's secrets. The policy
allows exactly one `branch` rule, the default branch, and every other branch or
tag rule is deleted. The audit files a `severity:high` issue for every deploy
job still reading a secret outside that Environment, and for every unfiltered
`push` trigger that reads a secret. The remaining bypass is a secret still held
at repository or organisation level, which a feature-branch job can read
directly. Closing that needs the owner to move the value. The worker names every
such secret it finds in the deploy jobs and keeps the issue open for that step.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Settings (automatic, no human gate): each fleet repository that
  deploys has a deployment Environment whose deployment-branch policy allows
  only the repository's default branch; no required reviewers and no wait timer
  — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - custom policies keep the default branch and delete every other (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a deploying repository gets the production environment planned, then written under apply (Issue #5860)`
  — reviewer: partial — reason: delivered for a repository whose deploy job
  reads a non-`GITHUB_TOKEN` secret; two kinds of deploying repository are not
  detected and get no Environment — a deploy using OIDC or `GITHUB_TOKEN` alone,
  and a deploy through a job-level reusable-workflow call (for example
  `uses: org/shared/.github/workflows/deploy.yml@…` with `secrets: DEPLOY_TOKEN`
  passed); an existing environment's reviewers or wait timer are kept, not
  removed
- **partial** — Audit check: a `deploy`-category job that reads a secret
  without `environment:` naming a default-branch-only Environment; also flag
  `on: push` with no `branches:` filter on any workflow that reads a
  non-`GITHUB_TOKEN` secret — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - push rule flags every unfiltered push form`,
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files a deploy job with no environment`
  — reviewer: partial — reason: the audit accepts `environment: production` by
  its name alone and does not read that environment's deployment-branch policy,
  so a `production` environment open to every branch passes, and another
  environment name is flagged even when it is restricted to the default branch.
  The hardening that restricts `production` is a separate setup action, not an
  audit precondition. Left as a documented increment of #5860
- **met** — Workflow templates: templates in
  `worker/deno/lib/workflow_definitions.ts` that deploy declare `environment:`
  so new repositories start compliant — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - every workflow template starts compliant`
  — reviewer: partial — reason: no template deploys or triggers on `push`, so no
  template needed an edit; that test holds every template to check 42, so a
  deploying template added later fails it
- **partial** — Owner step: move each existing deployment secret from
  repository/organisation level into the Environment, then delete the old copy;
  the worker can list which secrets need moving (names only) per repository —
  evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - secrets at repository or organisation level are reported by name, case-insensitively, as one held owner step (Issue #5860)`
  — reviewer: met — reason: external: only the owner holds the secret values;
  for each repository the hardening output names, the owner runs
  `gh secret set <NAME> --env production --repo <repo>`, then
  `gh secret delete <NAME> --repo <repo>` (or `--org` for an organisation
  secret). The worker's names-only list is delivered.
- **partial** — Every fleet repository that deploys has a default-branch-only
  Environment, and its deployment secrets live only there — evidence:
  `worker/deno/lib/repo_settings_harden.ts` (`planDeployEnvironment`) —
  reviewer: partial — reason: external: the Environment is written when setup's
  repository-settings hardening runs with `--apply` on each fleet repository
  after merge, and the secrets live only there once the owner completes the step
  above; the two undetected deploy kinds named under Settings also get no
  Environment
- **met** — The audit check fires on a fixture with a repo-level deploy secret
  and stays silent on the Environment form — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - fires on a repo-level deploy secret without an environment`,
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - silent on the Environment forms`,
  `worker/deno/tests/github_actions_audit_template_test.ts::runTask - deploy-secret-environment pre-filer files nothing when the job names environment: production`
  — reviewer: met
- **partial** — No existing deployment from the default branch breaks —
  evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - the default-branch policy is added before stray policies are deleted (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::applyRepoSettingsPlan - a failed default-branch POST keeps the stray policy, so the environment is never left with none (Issue #5860)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a refused default-branch policy restores an environment open to all branches, so the default branch still deploys (Issue #5860 review)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a refused default-branch policy restores an environment limited to protected branches, so the default branch still deploys (Issue #5860 review)`,
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - an existing environment open to all branches keeps its protection and then deploys from the default branch only (Issue #5860 review)`
  — reviewer: partial — reason: a `PUT` that succeeds followed by a `POST`
  that fails now restores the existing environment's previous branch policy,
  with its protection, and reports the failed attempt. Remaining case: when
  that restoring `PUT` also fails, the environment is left on custom policies
  without the default branch; this is reported as failed and re-planned on the
  next run. Jobs that read repository secrets without `environment:` are not
  changed.
- **unrequested** — Re-sending an existing environment's reviewers, wait timer
  and admin bypass in the `PUT` — reviewer: unrequested — reason: it keeps the
  owner's existing protection from being reset by the write, in line with "no
  required reviewers" (never add them); the reviewer flagged the earlier "left
  alone" claim, which this replaced
- **unrequested** — In-source `best-practice-ignore` suppression of
  `BP-DEPLOY-SECRET-ENV-…` — reviewer: unrequested — reason: the shared
  `selectLiveSteps` convention every per-file pre-filer follows, and the
  documented waiver for a default-branch-only Environment with another name

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Docs state a registration the code does not have
  (`WORKFLOW_FILE_CHECKS` "twelve native pre-filers") — evidence:
  `docs/EXTENDING.md:456` — reason: fixed in this diff (the edit is reverted;
  the scanner is audit-only and EXTENDING.md is unchanged from base)
- **violation** — Check where you insert: the new clause made the
  artefact-upload tail describe the deploy scan — evidence:
  `DESIGN-PRINCIPLES.md:2322` — reason: fixed in this diff (the clause now
  follows that tail)
- **violation** — Check where you insert: "their per-step ids … the reshape"
  came to cover the deploy-secret family — evidence: `DESIGN-PRINCIPLES.md:2366`
  — reason: fixed in this diff (base sentence restored; the deploy-secret family
  stated separately, outside the changed-workflow gate)
- **violation** — Absolute claim with no head code: an owner's reviewers and
  wait timer "left alone" — evidence: `docs/SETUP.md:454` — reason: fixed in
  this diff (the `PUT` re-sends them from the read environment; test
  `planDeployEnvironment - an existing environment's wait timer, reviewers, self-review and admin-bypass are re-sent unchanged (Issue #5860)`)
- **violation** — Parse failure swallowed into "does not deploy" — evidence:
  `worker/deno/lib/repo_settings_harden.ts:1924` — reason: fixed in this diff
  (`scanActionFiles` records `unparsedWorkflows`, and hardening reports a failed
  `deploy-environment` result naming them). The audit pre-filer keeps the
  sibling scanners' convention for an unparseable file, which the LLM sweep
  still reads.
- **clean** — Named tests exist; tests drive `runTask` and `hardenRepo` through
  real entry points with discriminating fixtures (environment present/absent,
  `branches:` present/absent, `OTHER` secret excluded); regex patterns linear,
  with hostile-input cases; secret values never read; Australian English; no
  workflow files changed. Review-enforced rules checked: "Check where you
  insert" (fixed above) and section-scoped doc-drift assertions (the edited
  count pin is sliced to its section). The edited `"42 checks"` expectation
  still goes red against the base prompt.

## Test Plan

- Added `worker/deno/tests/deploy_secret_environment_scanner_test.ts` (21
  tests):
  - fire and silent cases, other names and expressions, `GITHUB_TOKEN`-only
    jobs, `toJSON(secrets)`;
  - a gitleaks-style `pull_request` job under `environment: scanning-secrets`
    gives no finding and `deploys: false`, while a publish job under
    `environment: staging` is still flagged and counted;
  - every unfiltered push form, and a filtered push as control;
  - a command on a later line of a `run: |` block, word-boundary look-alikes,
    and `docker/build-push-action` with `push: false` or `push` omitted (the
    action's own default is `false`), while `push: true`, an expression or a
    registry `outputs` entry still counts as publishing;
  - review: a `pull_request` image build that reads a registry secret and
    omits `push` gives no finding and `deploys: false`;
  - a job-level reusable call, suppression, malformed input;
  - hostile-regex inputs;
  - every workflow template starts compliant.
- Added 22 tests to `worker/deno/tests/repo_settings_harden_test.ts` (names
  above), covering:
  - planner shapes and write order;
  - the owner report and that it is never sent;
  - end-to-end `hardenRepo` on a deploying repository, a non-deploying one (no
    `environments/` call), a failed environment read, an unparseable workflow,
    and a truncated secret list.
  - Review: the apply-path tests run against `environmentFake`, a stateful
    fake of the environment and branch-policy API that models GitHub's rules
    (a `PUT` resets protection its body omits; custom policies exist only in
    custom mode). They assert what the environment then allows: which
    branches may deploy, the protection kept, the report, and recovery after a
    refused default-branch policy. They no longer assert request text or call
    counts.
- Added two `runTask` tests to
  `worker/deno/tests/github_actions_audit_template_test.ts`.
- Edited `worker/deno/tests/github_actions_audit_cost_group_test.ts`:
  - The expected `"41 checks"` became `"42 checks"`, because the issue adds a
    check and the prompt's count changes with it. The assertion still goes red
    against the base prompt.
  - The `section()` helper now ends a section with a literal `/\n(#+) /g` match
    in place of a `new RegExp(…)`, which semgrep flagged. Behaviour is unchanged
    and the file's 11 tests pass. No assertion was removed.
- Added the new module to the sweep ledger in
  `docs/audits/lib-sweep-coverage/top-up-5860.json`, which
  `tests/lib_sweep_coverage_test.ts` requires.
- Gate corpus run: the scanner over this repository's 16
  `.github/workflows/*.yml` gives 0 findings. That is 0 false positives: the
  only workflow reading a non-token secret, `cargo-upgrade.yml`, is
  schedule-triggered and does not deploy. It is also 0 false negatives, cross-
  checked by grepping every `secrets.*` read. The base and head workflow files
  are identical.
- `./quality.sh < /dev/null` on the head (`f0a6828d40`): **passed with skipped
  checks**.
  - Deno tests: 13m20s parallel, 4m39s serial; semgrep, completeness checks,
    lint, type check and fmt passed.
  - Config integration and checkov were skipped: their tools are not installed
    on this host, and CI's checkov job remains authoritative.

Not done or not checked:

- The live GitHub environment endpoints were not called; the request shapes
  follow the REST docs and are exercised against a fake `gh`.
- CI on the head was not observed.
- The review fixes (omitted `push`, the restore after a refused policy, and the
  stateful fake) were verified in CI only: the session that made them had no
  Deno runtime.
- The owner's secret migration and the `--apply` hardening of fleet repositories
  happen after merge.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
