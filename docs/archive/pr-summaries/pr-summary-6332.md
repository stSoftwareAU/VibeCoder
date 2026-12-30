## Summary

Ship the Ubuntu advisory package-floor guard with the credentialed fleet
workflow templates, and audit monitored repositories for a missing or outdated
guard script, a misplaced guard, or a failure handler that could run past it. PR
#6333 already delivered the guard script and its five hosted VibeCoder jobs;
this PR delivers the fleet-template rollout the owner kept the issue open for.

Closes #6332

## Spec

### Intent and Rationale

- A template must never reference a script its target repository lacks, so
  workflow-sync requests carry the script and the YAML together, with an
  asset-first order when they land in separate PRs.
- `.github/scripts/ensure-ubuntu-security-floors.sh` stays the one owner of the
  package policy; the templates and the audit read that file, not a copy.

### Essential Design Decisions

- Guarded: Cargo and Deno dependency updates (the PAT form and both App forms,
  including their preparation jobs), Cargo/Deno/npm advisory trackers, and the
  Cargo/Deno quality templates that carry the Codecov secret. A built-in
  read-only token alone does not select a job; job containers and other
  operating systems are out of scope.
- The guard is unconditional, except that a Cargo job may use
  `hashFiles('Cargo.toml') != ''` when every later step keeps that condition. A
  later step with a status override must keep the guard's success, or normal job
  success, as a top-level AND term. A condition with any text outside one
  `${{ }}` wrapper, even a trailing newline, is refused, because GitHub always
  evaluates it as true.
- Requests for a missing guarded workflow, or for an existing one with a guard
  gap, open with their own marker, so an older capability request, open or
  closed, does not suppress them. An existing workflow that lacks only some
  other capability keeps the previous rule: any earlier fleet request, open or
  closed, suppresses a repeat.
- Workflow sync still files requests only; it does not write target files. No
  action pin, permission, trigger, App environment or credential changes.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@c022aacd42bd — since
  2026-12-29T19:57:18Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. That record
  lists no delivery, but its own reviewed head is PR #6333's merge, which
  delivered the script and the hosted jobs; this PR implements the remainder.
- The owner's comment on the issue defines that remainder: wire the guard into
  the credentialed template variants, make sure targets receive it first, and
  test provisioning and upgrade.
- Downstream, `stSoftwareAU/GRQ-AutoTrader#10017` and
  `stSoftwareAU/GRQ-AutoTraderBackTesting#856` are merged, and both repositories
  hold a script with the same Git blob as ours
  (`268df7e9d82de79ccc0ac90f70a6749094fda198`). AutoTrader's one uncovered job
  is tracked there as `stSoftwareAU/GRQ-AutoTrader#10027`.
- Other monitored repositories get their requests from the next workflow-sync
  pass after this catalogue is deployed; `docs/EXTENDING.md` gives the command.

## Evidence

- Security regression:
  `worker/deno/tests/ubuntu_security_rollout_test.ts::Ubuntu rollout - credentialed templates guard immediately after checkout`.
  Run in a checkout of `origin/main` (c022aacd4) it failed with
  `cargo-upgrade/undefined/upgrade`, actual `undefined`, expected
  `ubuntu_security_floors`. Eight of the file's other nine tests failed there
  too; the ninth passes on both because it protects existing behaviour (an older
  request still suppresses a gap that is not the guard). All ten pass at the
  head.
- **The original trigger is closed:** in every guarded template the job checks
  package floors straight after checkout, before tooling, patch application,
  token minting or a secret-bearing step, and a failed or missing script fails
  the job. The audit refuses a deleted, renamed, late, conditional or
  error-ignoring guard, and a later step that could run after a guard failure
  (`always()`, `failure()`, an OR term, a quoted look-alike, a partly wrapped
  condition). By reading the changed code path, no trivial bypass remains in
  those forms.
- Read-only audit of the live downstream repositories with this branch's
  auditor: no Ubuntu guard gap reported in either. `cargo-quality` is present in
  AutoTrader; `cargo-upgrade` and `cargo-quality` in BackTesting. `cargo-audit`
  is partial in both, only for the unrelated advisory-tracking capability.
- #6332: Security: enforce current Ubuntu advisory package floors in
  credential-bearing CI and fleet workflows
- Backend and workflow templates only; no visual surface.

```mermaid
flowchart LR
    A[Audit repository] --> B[Request with script and workflow]
    B --> C[Same commit, or script first]
    C --> D[Checkout, then guard]
    D -->|passes| E[Tooling, patch and credentials]
    D -->|fails| F[Stop the affected job]
```

## Test Plan

- Added `worker/deno/tests/ubuntu_security_rollout_test.ts`: template placement,
  the bundled script, missing and outdated scripts, unguarded and bypassed
  workflows, an asset read failure, local and remote guard copies that differ,
  and suppression of repeat requests, all through the real sync entry point. An
  older open or closed request still suppresses a gap that is not the guard, and
  a request for such a gap does not suppress a later guard gap. An older
  unmarked request, open or closed, does not suppress a missing guarded
  workflow, which is filed once with the guard.
- Added `worker/deno/tests/ubuntu_security_workflow_test.ts`: every guarded
  template form and the hosted jobs pass; each listed bypass is refused beside a
  valid control; wrapped commands, manifest mirroring, malformed YAML, other
  platforms and long hostile text are covered. The built-in token written as
  `secrets.GITHUB_TOKEN` (any case, dot or bracket) selects no job, while the
  same expression beside another secret, or a look-alike name, still does.
- Extended `.github/scripts/test-ubuntu-security-floors.sh` (all PR #6333 cases
  kept): install, recheck-query and comparison failures, sibling and multiarch
  packages, backport suffixes, epochs and binary rebuilds.
- Existing tests edited, with what still protects each behaviour:
  - `worker/deno/tests/app_token_workflows_5861_test.ts`: the propose job's
    exact command list gains the guard, which the issue requires "before
    credential use"; it still proves no dependency code runs there.
  - `worker/deno/tests/setup_workflow_sync_test.ts`: the two missing-workflow
    dedup fixtures use the generated body, because a request without the rollout
    marker no longer suppresses one for a missing guarded workflow. The
    closed cargo-audit request in "files Cargo again after a missing root
    marker returns" uses the generated body too, so it still reaches the
    missing-root closure check and fails if that check is removed. The
    partial-request fixture and every dedup assertion are unchanged.
  - `worker/deno/tests/workflow_auditor_test.ts`: fixtures serve the script, and
    the split-file case now splits real jobs, as commented-out lines no longer
    parse as YAML. The assertions are unchanged.
  - `worker/deno/tests/purge_stale_workflow_issues_test.ts`: serves the script,
    and adds a case that keeps the request open when the script is absent.
- Matcher corpus: all 11 guarded template forms are reported on `origin/main`
  and none at the head. Three Dependabot-config specs are not workflows and the
  audit does not apply this check to them. Across the 17 hosted workflow files
  there is one report: `cargo-upgrade.yml`'s credential-free `upgrade` job. It
  is a false positive of the raw check, and the audit does not reach it because
  this repository has no root `Cargo.toml`.
- Results on the final code: the shell regression passed; the six affected Deno
  test files passed (242 tests), as did `deno task check`, `deno lint`,
  `deno fmt --check` and markdownlint. With the dedup and condition fixes
  reverted, five of those tests fail.
- Before those two fixes, `./quality.sh` ran for 1700s and hit that limit during
  its Deno stages. By then its policy checks, completeness, Mermaid,
  markdownlint, Semgrep and Gitleaks had passed, and its parallel unit pass had
  finished with 42083 tests and 0 failures. The rest were run directly and
  passed: `deno task check`, `deno lint`, `deno fmt --check` and
  `deno task test:unit --serial-only`.

<!-- vibe-quality-gate-skipped reason="the full ./quality.sh run hit its 1700s limit before the final dedup and condition fixes; type check, lint, format and the six affected test files were run directly on the final code and passed" -->

## Merge verification

Hosted CI and review on this PR are pending.

Not checked: Checkov and configuration integration (both skipped by the local
gate), a live package upgrade on a hosted runner, and process restarts.
Remaining risk: installed package floors do not prove that a running runner
agent or daemon uses the patched code; `SECURITY.md` and `docs/THREAT-MODEL.md`
say so.
