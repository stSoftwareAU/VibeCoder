## Summary

The weekly GitHub Actions audit now also judges whether each managed
repository's CI/CD runs unattended with least privilege. It reads the default
branch, files one ticket per workflow file and capability, closes its own
tickets once fixed, compares applied GitHub settings read-only, and names every
check it could not make.

Workflow-sync requests are now grouped by repository, workflow path and missing
capability, so several templates reporting one missing guard raise one ticket.

Closes #6567

## Spec

### Intent and Rationale

- Ordinary build, maintenance, publication and deployment must start from an
  event or a schedule. Only concrete evidence in the YAML makes a finding;
  anything undecidable makes none.
- A `workflow_dispatch`-only workflow that automation starts with
  `gh workflow run` or the dispatches endpoint, directly or through a chain, is
  automated. The trigger rule, the approval rule and the applied-setting
  comparisons all read that one answer (`automationDispatches`).
- When automation dispatches a target the YAML does not name, nothing that turns
  on a workflow being manual-only is judged. Trigger and approval candidates are
  neither filed nor closed, and an Environment, disabled-workflow or
  required-check difference is named as skipped.
- After a partial read the unread file may be the dispatcher, so the settings
  comparisons skip the same differences, and an `APPROVAL` ticket the scan no
  longer reports is left open.
- The existing audit is extended (steps 5m and 5n of
  `github_actions_audit_template.ts`), so there is no second scanner, schedule
  or ticket format.
- An unreadable file, list or setting is unknown: it is named as skipped, and it
  neither files nor closes a ticket.

### Essential Design Decisions

- Recovery, bootstrap and diagnostic workflows are exempt, and no advice removes
  `workflow_dispatch` or adds an approval step.
- Applied-setting differences (Environment reviewers, disabled workflows,
  required checks only a manual workflow reports, auto-merge) are reported in
  the audit's closing summary, not filed: an administrator changes them, not
  code.
- Workflows reading the shared `ACTIONS_PUSH` token are reported, not filed. The
  canonical family templates still use it until an App token is selected, and
  the issue gives those templates precedence.
- Automatic closing covers only `BP-UNATTENDED-` tickets and workflow-sync
  requests. An issue reopened after an automatic close stays open, on every
  close path: resolved finding, now present, private repository and missing root
  marker.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@9faf90f31e78 — since
  2027-01-01T07:25:42Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The scanner was run over the workflow files of 11 fleet repositories (142
  files): 0 findings and 0 unreadable files. That run predates the dispatch-chain
  rules and was not repeated. They remove `TRIGGER` findings, and can add an
  `APPROVAL` finding for a dispatched workflow.

## Evidence

Backend and CLI change; no UI surface.

- Issues cited: `#6567`: this issue;
  `#6603: container_restart_program_6580_test fails where vibecoder sits beside deno (the worker container)`.
- Before the review fixes, a reproducer filed
  `BP-UNATTENDED-TRIGGER-workflows-ship-yml` for a workflow a schedule
  dispatches, and re-closed a reopened request on both the private-repository
  and now-present paths.
- With the three changed modules put back to the previous head, the new
  approval, settings-comparison and audit dispatch tests fail: a dispatched
  workflow behind a manual approval raised nothing.

```mermaid
flowchart TD
    W["Weekly audit"] --> R["Read default branch"]
    R -- "unreadable" --> S["Named as skipped"]
    R --> J["Scan workflows and actions"]
    J --> C["Close resolved tickets"]
    C --> F{"Open ticket or fleet PR?"}
    F -- no --> T["File one per path and capability"]
    F -- yes --> D["Defer"]
    T --> A["Compare applied settings"]
    D --> A
    A --> M["Closing summary"]
    S --> M
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Fixtures cover recurring scheduled/push/PR/release workflows —
  evidence: `worker/deno/tests/unattended_workflow_scanner_test.ts`,
  `worker/deno/tests/workflow_run_mode_test.ts` — reviewer: met
- **met** — optional manual recovery — evidence:
  `worker/deno/tests/unattended_workflow_scanner_test.ts::trigger - optional manual recovery is left alone`
  — reviewer: met
- **met** — routine manual-only workflow — evidence:
  `worker/deno/tests/unattended_workflow_scanner_test.ts::trigger - a routine manual-only deploy is a finding`
  — reviewer: met
- **met** — explicit narrow permissions — evidence:
  `worker/deno/tests/unattended_workflow_scanner_test.ts::rights - narrow permissions are clean`
  — reviewer: met
- **met** — missing/excess rights — evidence: excess in
  `worker/deno/tests/unattended_workflow_scanner_test.ts`; a missing block in
  the existing `worker/deno/tests/workflow_permissions_scanner_test.ts` —
  reviewer: met
- **met** — generated/reusable workflows — evidence:
  `worker/deno/tests/workflow_template_audit_conformance_test.ts` runs every
  provisioned template through the scanner;
  `worker/deno/tests/unattended_workflow_scanner_test.ts` follows local reusable
  workflows — reviewer: met
- **met** — no-workflow repos — evidence:
  `worker/deno/tests/unattended_conformance_audit_test.ts` — reviewer: met
- **met** — incomplete metadata — evidence:
  `worker/deno/tests/workflow_applied_settings_test.ts`,
  `worker/deno/tests/default_branch_workflow_files_test.ts` — reviewer: met
- **met** — Tests verify stable deduplication — evidence:
  `worker/deno/tests/unattended_conformance_audit_test.ts::conformance - files once, stays quiet, then closes the fixed finding`,
  `worker/deno/tests/setup_workflow_sync_test.ts` (GRQ and NEAT-AI-core
  duplicate shapes) — reviewer: met
- **met** — no bogus tickets for already-compliant repositories — evidence:
  `worker/deno/tests/unattended_conformance_audit_test.ts`,
  `worker/deno/tests/unattended_workflow_scanner_test.ts`; 0 findings over 142
  fleet workflow files (before the dispatch-chain rules) — reviewer: partial —
  reason: the reviewer found that a `--dry-run` publish counted as publishing,
  and that `secrets: inherit` could be filed twice; both were fixed afterwards
  with tests, and the reviewer was not run again
- **met** — no blanket disabling of optional recovery — evidence:
  `worker/deno/tests/unattended_workflow_scanner_test.ts::trigger - an extra manual route beside automation is optional`
  — reviewer: met
- **met** — CI runs these tests automatically — evidence: ordinary unit tests in
  `worker/deno/tests/`, run by `.github/workflows/quality.yml` on pull requests
  — reviewer: met
- **met** — Document the policy and close when merged; no human-supplied
  evidence gate — evidence: `docs/GITHUB-ACTIONS-AUDIT-SCAN.md` "Unattended
  CI/CD policy" and `DESIGN-PRINCIPLES.md` — reviewer: met
- **unrequested** — a per-job guard section in workflow-sync requests —
  reviewer: unrequested — reason: the owner's triage comment on the issue asks
  for per-job coverage to be kept when findings are grouped

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **fixed** — new library modules were in no sweep slice — all eight are now in
  `docs/audits/lib-sweep-coverage/top-up-6567.json`
- **fixed** — a 404 workflow listing beside one action could close open tickets,
  and files with unreadable names were dropped silently — now unjudged and named
- **fixed** — the matchers fired on comments and quoted text, and a missing
  `isCrossRepository` key read as "not ours"
- **fixed** — the earlier-close marker was matched anywhere in a comment — now
  only as the exact tail of the closing comment
- **fixed** — a failed `gh pr list` had no workflow-sync test, and some new
  tests asserted the request sent to a fake
- **fixed** — a hand-written fence parser and two `isRecord` copies now use the
  shared helpers

The reviewer was not run again on the fixes.

## Test Plan

**Rule owners.** `scanUnattendedWorkflows` owns the policy; the weekly audit,
the pre-PR changed-workflow gate and the template conformance test all call it.
`automationDispatches` owns which workflows automation starts; the scanner and
`compareAppliedSettings` both call it.

**Added tests:** `worker/deno/tests/unattended_workflow_scanner_test.ts`,
`worker/deno/tests/workflow_run_mode_test.ts`,
`worker/deno/tests/workflow_applied_settings_test.ts`,
`worker/deno/tests/default_branch_workflow_files_test.ts`,
`worker/deno/tests/resolved_finding_reconcile_test.ts`,
`worker/deno/tests/open_pr_workflow_paths_test.ts`,
`worker/deno/tests/unattended_conformance_audit_test.ts`.

**Existing test files edited.** One existing assertion changed:
`worker/deno/tests/merge_queue_workflows_test.ts` compares the whole result of a
404 listing, which now also carries `unread: []`. It still proves that a missing
directory is an empty set. Everything else is added lines:

- `worker/deno/tests/workflow_file_checks_test.ts`,
  `worker/deno/tests/workflow_template_audit_conformance_test.ts` and
  `worker/deno/tests/changed_workflow_gate_test.ts`: the new check's id and
  fixture.
- `worker/deno/tests/setup_workflow_sync_test.ts` and
  `worker/deno/tests/ubuntu_security_rollout_test.ts`: fakes answer
  `gh pr list`; the former gains the grouping tests.
- `worker/deno/tests/github_actions_audit_template_test.ts`,
  `worker/deno/tests/purge_stale_workflow_issues_test.ts` and
  `worker/deno/tests/workflow_auditor_test.ts`: new cases, and stubs for the two
  new audit steps.
- `worker/deno/tests/github_actions_audit_template_test.ts` and
  `worker/deno/tests/untrusted_marker_action_verification_test.ts`: fakes answer
  the comment read that now precedes every workflow-sync close.

**Changed shared helper.** `purgeStaleWorkflowIssuesForRepo` used to treat an
unreadable visibility as private and close public-only requests. It now leaves
them open and lists them in `failures`, for the weekly audit and the
`purge-stale-workflow-issues` command alike. It also reads a request's comments
before every close: one the fleet already closed stays open in `kept`, and an
unreadable comment list is a failure. `setup workflow-sync` applies the same
check.

**What automatic closing can lose.** Only the open state of an issue that is
fleet-authored, starts with the `BP-UNATTENDED-` marker and has every id judged
and absent. Each refusal has a test.

**Record pairs.** The closing comment (the reconciliation marker, or the
workflow-sync marker or phrase) is written on an automatic close and never
cleared, on purpose: it is what keeps a reopened issue open. Now-present
comments posted before this change are recognised by their wording.

**Related rules checked.** The new bullet in `prompts/issue/prompt.md` and the
`BP-UNATTENDED-` note in `prompts/github_actions_audit/prompt.md` were compared
with the audit's existing permission, trigger and `secrets: inherit` checks.
Check 24 keeps `secrets: inherit`, so the native rule leaves it alone. Applied
to this PR's own diff: it changes no workflow file, so nothing to flag.

**Known limits.**

- A fleet pull request listing 100 files may hide later paths; this is logged,
  and a ticket may then duplicate work in that pull request.
- A missing `permissions:` block and `write-all` stay with the existing
  `BP-PERMISSIONS-` check, which does not close its tickets automatically.
- Commands inside a heredoc still count as commands; `wrangler pages deploy` is
  not recognised as a deploy.
- A dispatch made from inside a repository script is not seen.
- Nothing was run against live GitHub: the audit's reads and writes are covered
  by fakes.

**Quality gate.** `./quality.sh` after the latest review fix: **failed** on one
test. The parallel pass had 42113 passing, 1 failing and 8 ignored. Lint, type
check, format, markdownlint, mermaid, semgrep and gitleaks passed.

- The failure is `worker/deno/tests/container_restart_program_6580_test.ts` "a
  recorder that cannot start the program fails loud and prints no interval".
  This diff does not touch it and #6603 tracks it.

The parallel failure makes the gate skip its serial pass, so that has no result
here. checkov and the config integration check were skipped.
