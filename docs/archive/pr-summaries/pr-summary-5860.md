# PR Summary — Issue #5860

## Summary

Repository-settings hardening now creates the default-branch-only `production`
Environment for a repository whose deploy job reads no stored secret, for
example one that authenticates with OIDC or uses `GITHUB_TOKEN` alone. Before
this change `deployJobSecretNames` counted a job as a deploy only once it found
a non-`GITHUB_TOKEN` secret, so such a repository got no Environment. This was
the gap PR #5942 recorded against scope item 1. For such a deploy, hardening
also skips reading the repository and organisation secret lists, because there
is no secret for them to match.

Scope items 2–4 and the audit criterion were delivered by #5928 and #5942 and
are unchanged here. Because every deploy job now counts, hardening plans
`production` on 8 repositories, not only GRQ-www. They include VibeCoder itself,
whose `release-tag.yml` `tag` job now counts as a deploy. Writing the
Environment on them needs the owner's admin login, so that step remains. Part of
#5860.

## Spec

### Intent and Rationale

- The organisation rule is that deployments run only from the default branch.
  Before this change, a deploy that holds no stored secret (OIDC, or
  `GITHUB_TOKEN` alone) had no Environment, so the job had nothing to name for
  #5862's trust policy to pin. Counting every `isDeployJob` job as a deploy is a
  one-line change in the one function hardening already calls.

### Essential Design Decisions

- Hardening and audit check 42 now use deliberately different scopes. Hardening
  plans the Environment for every deploy job (`deployJobSecretNames` sets
  `deploys` for every `isDeployJob` job). Check 42 still judges only deploy jobs
  that read a secret (`deployJobEnvironmentNames`), because the issue defines
  the check as "reads a secret without `environment:`". A comment at the change
  records this.
- When no deploy job reads a secret, the secret lists are not read (left
  `undefined`, the existing "not read" state). A list read failure therefore
  cannot fail the line of a repository that has nothing to migrate. Where a
  deploy job reads a named secret or the whole secrets context, an unreadable
  list still fails the line as before.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@23df0aeefa48 — since
  2026-12-08T08:31:10Z (issue opened) — 8 overlapping, 0 cited by an owner, 2
  delivered by this issue — INCOMPLETE: `repo_settings_harden.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked. Classification: **actionable** (the remainder of scope item 1).
  - The listed commits are this issue's own #5928 and #5942, #5930 (#5863, which
    adds audit rules to the same prompt), and the #5717 commits to
    `workflow_definitions.ts`. None of them contradicts this issue.
  - For the file the record did not check, I ran
    `gh api
    "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-08T08:31:10Z&path=worker/deno/lib/repo_settings_harden.ts"`.
    It lists #5942, #5928 and d939f06471cf (#5727, self-healing repository-admin
    repairs), and none of them contradicts this issue.
- This run resumes a branch an interrupted run left with two commits (planning
  the Environment for secretless deploys, and skipping the secret-list reads). A
  later run verified them, reviewed them and wrote this summary. The resumed run
  after it merged `main` (23df0aeefa48) and re-ran the full unit suite; neither
  run changed the code.
- #5942's fleet survey found GRQ-www to be the only fleet repository with a
  deploy job that reads a non-`GITHUB_TOKEN` secret. That survey used the old
  rule, so it does not show that GRQ-www is the only deploying repository under
  the widened rule.
- I re-surveyed the fleet at this head by dry-running
  `deno run -A mod.ts repo-settings-harden --repo <repo>` (no `--apply`) on the
  22 repositories in the run config's `repos` list and on GRQ-www. A
  `deploy-environment` step that creates `production` is now planned on 8:
  - VibeCoder (`main`). Its `release-tag.yml` `tag` job reads no stored secret
    and now counts as a deploy (`deployJobSecretNames` returns `deploys: true`
    for that file alone among its workflows).
  - GRQ-validation (`main`).
  - GRQ-www, NEAT-AI, NEAT-AI-core, NEAT-AI-Explore, NEAT-AI-Rebase and TagsTS
    (`Develop`).

  The 7 other than GRQ-www were planned nothing under the old rule, so their
  deploy jobs read no stored secret. None of the 8 has a planned step to move a
  deployment secret.
- Writing these Environments needs repository admin. Re-checked on 2026-12-15 in
  the retry run for the unmet criterion: `gh api repos/<repo>` reports
  `permissions.admin` `false` for the fleet account (`VibeCoderST`) on all 8
  repositories the dry run plans. `gh api repos/<repo>/environments` shows that
  none of them has a `production` Environment yet. Some have other Environments
  (VibeCoder: `scanning-secrets`; GRQ-validation and NEAT-AI-Explore:
  `github-pages`; NEAT-AI: `github-pages`, `Test`), and GRQ-www, NEAT-AI-core,
  NEAT-AI-Rebase and TagsTS have none. The retry run could not write them, so
  the criterion stays `partial` and no code changed in that run.

## Evidence

Backend-only change: no UI file is touched.

```mermaid
flowchart LR
    W[default-branch workflows] --> D{isDeployJob?}
    D -- no --> N[no Environment planned]
    D -- yes --> E[plan production Environment<br/>default branch only]
    E --> S{deploy job reads a secret?}
    S -- no --> X[secret lists not read<br/>no owner step]
    S -- yes --> L[read repo/org secret names<br/>owner migration step]
```

Security-fix evidence:

- **Regression test:**
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a repository that deploys with OIDC and no secret gets the production environment planned and no owner step (Issue #5860)`.
  I ran it against main's `deploy_secret_environment_scanner.ts` and
  `repo_settings_harden.ts`. It failed with
  `AssertionError: Values are not
  equal.` because no `deploy-environment` step
  was planned. It passes at the head.
- **The original trigger is closed:** a repository whose deploy job
  authenticates with OIDC, or with `GITHUB_TOKEN` alone, is now detected through
  the same `isDeployJob` predicate as every other deploy. It gets the
  `production` Environment with a policy that allows only the default branch.
  Under apply, the test shows `main` can deploy and `feature/x` cannot. No
  remaining path lets a recognised deploy job skip the Environment, because
  `deploys` no longer depends on the job reading a secret.

Issue numbers this diff cites: #5860 (Lock fleet deployment secrets to the
default branch with GitHub Environments) and #5862 (Move fleet cloud deployments
to OIDC, trust pinned to repo and default branch; open).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Settings (automatic, no human gate). Extend
  `repo_settings_harden.ts` so each fleet repository that deploys has a
  deployment Environment whose deployment-branch policy allows only the
  repository's default branch, with no required reviewers and no wait timer —
  evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a repository that deploys with OIDC and no secret gets the production environment planned and no owner step (Issue #5860)`
  and
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::deployJobSecretNames - a deploy job that reads no secret still deploys (Issue #5860)`
  — reviewer: met — reason: #5928 and #5942 covered deploys that read a secret;
  this diff covers the ones that read none.
- **met** — Audit check: a `deploy`-category job that reads a secret without
  `environment:` naming a default-branch-only Environment; also flag `on: push`
  with no `branches:` filter on any workflow that reads a non-`GITHUB_TOKEN`
  secret — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - fires on a repo-level deploy secret without an environment`
  — reviewer: met — reason: delivered by #5928 and #5942 and unchanged here.
  Check 42 uses `deployJobEnvironmentNames`, which this diff does not touch.
- **met** — Workflow templates: templates in
  `worker/deno/lib/workflow_definitions.ts` that deploy declare `environment:` —
  evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - every workflow template starts compliant`
  — reviewer: met — reason: delivered on main; no template deploys.
- **met** — Owner step: move each existing deployment secret into the
  Environment and delete the old copy; the worker can list which secrets need
  moving (names only) per repository — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::planDeployEnvironment - secrets at repository or organisation level are reported by name, case-insensitively, as one held owner step (Issue #5860)`
  — reviewer: met — reason: delivered on main. The lists are still read wherever
  a deploy job reads a named secret or the whole secrets context.
- **partial** — Every fleet repository that deploys has a default-branch-only
  Environment, and its deployment secrets live only there — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a Deno Deploy repository gets the production environment planned and its organisation secret listed (Issue #5860)`
  — reviewer: partial — reason: external: the code is complete and the dry run
  plans no secret move, but no `production` Environment exists yet on GitHub
  (the reviewer checked VibeCoder, GRQ-www and NEAT-AI; a re-check on 2026-12-15
  found none on any of the 8 listed below). Writing the Environment on every
  repository that now deploys needs the owner to run setup's
  `repo-settings-harden` with apply under an admin login. That covers the 8 the
  dry run plans: VibeCoder (its `release-tag.yml` `tag` job), GRQ-validation,
  GRQ-www, NEAT-AI, NEAT-AI-core, NEAT-AI-Explore, NEAT-AI-Rebase and TagsTS,
  plus any monitored repository with a secretless release or publish job. The
  fleet account has push, not admin. No step to move a deployment secret is
  planned on any of them, so there is nothing to move yet.
- **met** — The audit check fires on a fixture with a repo-level deploy secret
  and stays silent on the Environment form — evidence:
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::scan - silent on the Environment forms`
  — reviewer: met
- **met** — No existing deployment from the default branch breaks — evidence:
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a repository that deploys with OIDC and no secret gets the production environment planned and no owner step (Issue #5860)`
  (`canDeploy("main")` is true after apply) — reviewer: met
- **unrequested** — For a deploy job that reads no secret, `readDeployment` no
  longer reads the repository and organisation secret lists, so a failed list
  read cannot fail that repository's line — reviewer: unrequested — reason:
  there is no secret for the lists to match. Without this, an OIDC-only
  repository's line would fail on a read that cannot change the plan.
- **unrequested** — `docs/SETUP.md` names #5862 as the planned trust-policy pin
  on the OIDC `environment` claim — reviewer: unrequested — reason: it explains
  why a secretless deploy still gets an Environment, and it is worded as not yet
  done (#5862 is open).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — The reviewer found no violation. It checked:
  - **Review-enforced rules:** documentation-drift tests and the
    over-engineering departures.
  - **Rules that always count:** named tests exist, stubs mirror the real
    callee, and the workflow validator (no workflow file is touched).
  - **The changed shared helper:** `deployJobSecretNames` has one production
    caller, which the new `hardenRepo` test drives, and check 42 is unaffected.
  - **Test coverage:** every outcome of the new `readsSecrets` branch is covered
    (the new OIDC test; the existing tests reading named secrets and the whole
    context). No new precondition stops an existing test short. The fixtures
    include the forbidden input (failing secret-list routes) and a negative
    control (a non-deploy workflow).
  - **Other areas:** no silent failure, the docs sweep (the remaining
    "non-`GITHUB_TOKEN` secret" wording describes the unchanged check 42),
    Australian English, no `/tmp` or host state in the tests, and no persisted
    shape change.
  - **Existing tests:** none had an expectation edited; this diff only adds
    tests, and both go red without their change.

## Test Plan

- Added
  `worker/deno/tests/deploy_secret_environment_scanner_test.ts::deployJobSecretNames - a deploy job that reads no secret still deploys (Issue #5860)`.
  It covers an OIDC deploy and a `GITHUB_TOKEN`-only release, which now deploy,
  and a test-only workflow, which still does not.
- Added
  `worker/deno/tests/repo_settings_harden_test.ts::hardenRepo - a repository that deploys with OIDC and no secret gets the production environment planned and no owner step (Issue #5860)`.
  - Dry run: the Environment PUT and the default-branch POST are planned, no
    owner step appears, and nothing is written. Both secret-list routes return
    server errors, so the test proves the lists are not read.
  - Apply: both steps are applied, `main` can deploy and `feature/x` cannot.
  - Against main's production files it failed as described under Evidence.
- No existing test was edited.
- `deno task test:unit tests/deploy_secret_environment_scanner_test.ts tests/repo_settings_harden_test.ts tests/github_actions_audit_template_test.ts`
  passed: 267 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` on the four changed source
  and test files passed.
- `./quality.sh` (one run, 900 s cap): every stage before the full test stage
  passed, up to and including `release-tag ruleset` (completeness, markdownlint,
  mermaid, semgrep, gitleaks and others). The full test stage did not finish
  inside the cap (exit 124), so the gate is not reported as passed.
- A later attempt's pre-push gate failed `deno task test:unit` (2144 files); the
  release comment names only the command, not the test. After merging `main` at
  23df0aeefa48, the full `deno task test:unit` (no file arguments, the pre-push
  gate's command) passed: parallel pass in 18m43s, serial pass of 46 tests in
  5m14s, exit 0. The touched files' tests (186) and the audit template and
  Environment-policy tests (95) also passed on that head.

<!-- vibe-quality-gate-skipped reason="./quality.sh not re-run for budget: the full unit suite alone took 24 min on this head and passed; an earlier run passed every stage through release-tag ruleset — the worker re-runs the gate before the PR" -->
