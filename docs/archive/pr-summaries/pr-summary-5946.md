## Summary

Issues labelled `backtesting` belong to the dedicated backtesting fleet, so the
generic fleet now refuses them at every priority, `top-priority` included. The
hardwired label `LABEL_DEFAULTS.backtestingLabel` joins `refusedLabelNames`
(`worker/deno/lib/issue_filter.ts`), the one owner of the refused-label list.
Selection (`filterAndSort`), the idle diagnostics (`BLOCKING_LABELS`), the
census, `diagnose-issue`, the milestone deadlock scan, the work-on dead-label
tracker strip and the low-priority → idle-task suppression all read it.
Dependency promotion reports a backtesting chain root as unworkable. The
claim-time label re-check refuses it by default. The operational label routes
and the planning comment fallback skip it. The scan logs record
`backtesting-routed`. Closes #5946.

## Spec

### Intent and Rationale

- GRQ-AutoTraderBackTesting#443 (`backtesting,top-priority`) kept being claimed
  by generic workers because `refusedLabelNames` did not name `backtesting`, so
  this change adds it at the single owner instead of adding a per-tier check.
- The hand-written copies of that list (`BLOCKING_LABELS`, `diagnose_issue`, the
  tracker-strip set, the low-priority suppression list) now call the owner.
  Before, they could drift from selection, which is the "census/diagnostics
  agree with selection" requirement.

### Essential Design Decisions

- The label matches by exact name, like every other refused label. A first
  version also matched case variants, but the census, `diagnose-issue` and the
  deadlock scan read the exact list, so a `Backtesting` variant got different
  answers in different places. One list gives one answer. The claim-time
  re-check still lower-cases, as it already did for `needs-human`.
- An issue carrying both `work-on` and `backtesting` is treated as backtesting.
  It is excluded and reported with the skip reason `backtesting-routed`, which
  `SKIP_REASON_CLEARING` classes `human` (so it never suppresses lower tiers)
  and the census classes `upstream`.
- Non-destructive: the exclusion removes no label. The work-on dead-label
  tracker strip now skips backtesting issues, because its skip set is
  `refusedLabelNames`. Urgency labels are untouched, and `needs-human` still
  classifies first.
- The claim default `blockingLabels` (`needs-human`, `backtesting`) applies to
  every `claimIssue` caller, including the specialist processors. `backtesting`
  is no processor's pickup signal, and no caller passes its own list.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@23df0aeefa48 — since
  2026-12-13T18:46:24Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The dedicated backtesting agent is not this codebase: no config, prompt or
  code here names a `backtesting` pickup (the only hit is a repo name in a test
  fixture), so a hardwired refusal does not touch it.
- Owner comment (15 Dec): dependency-blocked code issues lose `work-on` between
  triage runs. The files that remove labels and reference `work-on`
  (`escalation_cleanup.ts`, the tracker strip in
  `collect_work_on_candidates.ts`, `milestone_rollback_requeue.ts`,
  `stall_repair.ts`) remove nothing because an issue is dependency-blocked. This
  diff adds no removal; the loss is not traced to this worker.
- Resumed runs go through the same claim:
  `worker/deno/lib/phases/setup_branch_phase.ts:136` calls `claimIssue` on every
  issue run.

## Evidence

Backend-only change; no UI files touched. Behaviour is shown by the tests listed
in the Test Plan.

```mermaid
flowchart TD
    L["backtesting label"] --> R["refusedLabelNames (one owner)"]
    R --> S["filterAndSort: every tier"]
    R --> D["BLOCKING_LABELS: diagnostics + census"]
    R --> X["diagnose-issue, deadlock scan,<br/>tracker strip, idle suppression"]
    L --> P["Promotion: root unworkable<br/>(backtesting-routed)"]
    L --> C["claimIssue live re-check:<br/>blocking_label refusal"]
    L --> F["findIssuesByLabel +<br/>planning fallback skip it"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — One shared eligibility rule excludes `backtesting` from generic
  code-only discovery at every priority, including top-priority, milestone
  close-out, dependency promotion, self-diagnostic and assigned/resume paths —
  evidence: `worker/deno/tests/issue_filter_test.ts`,
  `worker/deno/tests/collect_label_candidates_test.ts`,
  `worker/deno/tests/collect_self_diagnostic_candidates_test.ts`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts`,
  `worker/deno/tests/apply_chain_promotions_test.ts`,
  `worker/deno/tests/claim_issue_test.ts` — reviewer: partial — reason: the
  reviewer could not confirm the resume route. Every issue run, a resumed one
  included, claims through `claimIssue`
  (`worker/deno/lib/phases/setup_branch_phase.ts:136`), whose default re-check
  now refuses `backtesting` (claim test). Self-diagnostic and deadlock-scan
  tests were added after that review.
- **met** — do not remove or downgrade urgency or bypass existing holds —
  evidence:
  `worker/deno/tests/collect_work_on_candidates_backtesting_5946_test.ts::a milestone tracker carrying work-on and backtesting keeps its work-on label`
  — reviewer: met
- **met** — Handle contradictory work-on/backtesting conservatively and report
  it — evidence:
  `worker/deno/tests/collect_work_on_candidates_backtesting_5946_test.ts::a work-on issue also labelled backtesting is not a candidate`
  (asserts the `backtesting-routed` skip line) — reviewer: met
- **met** — Do not change the dedicated backtesting agent — evidence: no
  backtesting-agent code, prompt or config in the diff — reviewer: met
- **met** — Synthetic tests prove a top-priority/backtesting issue cannot be
  claimed — evidence:
  `worker/deno/tests/claim_issue_test.ts::a backtesting label landing after the scan refuses the claim by default`,
  `worker/deno/tests/collect_label_candidates_test.ts` — reviewer: met
- **met** — dependency promotion cannot bypass the exclusion — evidence:
  `worker/deno/tests/apply_chain_promotions_test.ts::dependency promotion cannot bypass the backtesting exclusion`,
  `worker/deno/tests/dependency_chain_promotion_test.ts::a backtesting root is unworkable even with a discovery label`
  — reviewer: met
- **met** — ordinary code issues remain eligible — evidence: plain-label
  controls in each new test listed in the Test Plan — reviewer: met
- **met** — census/diagnostics agree with selection — evidence:
  `worker/deno/tests/idle_decision_census_test.ts::census - agrees with filterAndSort on backtesting-routed issues`,
  `worker/deno/tests/idle_detect_diagnostics_test.ts`,
  `worker/deno/tests/diagnose_issue_test.ts` — reviewer: met
- **met** — Document the distinction — evidence: `README.md` labels table,
  `docs/workflows/issue-processing.md` note, `docs/workflows/label-flows.md`,
  `DESIGN-PRINCIPLES.md`, `docs/INTERNALS.md` — reviewer: met
- **met** — consider avoiding destructive removal of routing labels for
  dependency-blocked work, but preserve scheduling semantics and do not promote
  idle work — evidence: tracker-strip test above; Undiscoverable Facts —
  reviewer: missing — reason: considered. This change removes no label, and the
  only routing-label remover it reaches (the tracker strip) now spares
  backtesting issues. No worker path found removes `work-on` because an issue is
  dependency-blocked, so there is no worker code to change for the owner's
  observation.
- **unrequested** — `findIssuesByLabel`, the planning comment fallback and the
  default claim re-check also refuse `backtesting` for the operational
  processors — reviewer: unrequested — reason: the issue says the two kinds of
  work "must not be processed by the same fleet". These are the remaining
  generic-fleet routes that would otherwise pick a backtesting issue up.
- **unrequested** — the low-priority → idle-task suppression now reads
  `refusedLabelNames`, so a `low-priority`+`backtesting` issue no longer holds a
  repo's idle tasks back — reviewer: unrequested — reason: same handling the
  existing handoff labels already get. Otherwise a never-workable issue would
  suppress the idle tier indefinitely. No tier order changes.
- **unrequested** — whitespace re-wrap of a paragraph in
  `docs/workflows/projects-and-dependencies.md` and table re-padding in
  `docs/INTERNALS.md` — reviewer: unrequested — reason: formatting the
  one-phrase additions needed (`deno fmt` and table alignment).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Skip comment claimed backtesting never suppresses lower tiers
  while the low-priority suppression kept its own list — evidence:
  `worker/deno/lib/skip_reason_clearing.ts:76` — reason: fixed in this diff
  (`collect_low_priority_candidates.ts` passes `refusedLabelNames`)
- **violation** — `diagnose-issue` matched exactly while selection matched
  case-insensitively — evidence: `worker/deno/lib/diagnose_issue.ts:316` —
  reason: fixed in this diff (one exact-name rule)
- **violation** — census comment said it used the same rule as selection, but it
  matched case differently — evidence:
  `worker/deno/lib/idle_decision_census.ts:350` — reason: fixed in this diff
- **violation** — doc claimed case-insensitive refusal shared with the deadlock
  scan — evidence: `docs/workflows/issue-processing.md:75` — reason: fixed in
  this diff
- **violation** — tracker-strip guard unreachable by its test — evidence:
  `worker/deno/lib/collect_work_on_candidates.ts:379` — reason: fixed in this
  diff (redundant guard removed; the refused set covers it)
- **violation** — idle-task skip-reason branch had no test — evidence:
  `worker/deno/lib/collect_idle_task_candidates.ts:250` — reason: fixed in this
  diff
- **violation** — existing callers of `refusedLabelNames` had no backtesting
  test — evidence: `worker/deno/lib/issue_filter.ts:350` — reason: fixed in this
  diff (self-diagnostic, new-work eligibility and deadlock-scan tests)
- **violation** — closed `ChainRootReason` lists still counted four — evidence:
  `worker/deno/lib/dependency_chain_promotion.ts:32` — reason: fixed in this
  diff (`docs/INTERNALS.md`, `DESIGN-PRINCIPLES.md`)
- **violation** — new-work eligibility logged a backtesting drop as
  `filtered-out` — evidence: `worker/deno/lib/new_work_eligibility.ts:269` —
  reason: fixed in this diff
- **clean** — Australian English; DRY one owner (hand copies deleted, not kept
  beside it); remove-only-what-you-added (no removal added); no test-only
  members; test hygiene (temp dirs removed, no sleeps or `/tmp` literals); no
  persisted-shape, workflow or secret changes; review-enforced rules checked:
  dummy and "how" tests, "Check where you insert", documentation-drift tests
  (none touched)

## Test Plan

Added tests (all plain-label controls reach the opposite outcome); no existing
assertion was edited or removed:

- `worker/deno/tests/issue_filter_test.ts`: `filterAndSort` drops
  `top-priority`+`backtesting` and `work-on`+`backtesting` and keeps plain
  issues; `refusedLabelNames` includes `backtesting`; `isBacktestingRouted`
  look-alike case.
- `worker/deno/tests/idle_detect_diagnostics_test.ts`,
  `worker/deno/tests/idle_decision_census_test.ts`,
  `worker/deno/tests/diagnose_issue_test.ts`: diagnostics, census and
  `diagnose-issue` agree with `filterAndSort`.
- `worker/deno/tests/collect_label_candidates_test.ts`,
  `worker/deno/tests/collect_work_on_candidates_backtesting_5946_test.ts`,
  `worker/deno/tests/collect_low_priority_candidates_test.ts`,
  `worker/deno/tests/collect_idle_task_candidates_test.ts`,
  `worker/deno/tests/collect_self_diagnostic_candidates_test.ts`: not a
  candidate, `backtesting-routed` logged, tracker keeps `work-on`, no idle-task
  suppression.
- `worker/deno/tests/new_work_eligibility_backtesting_5946_test.ts`,
  `worker/deno/tests/find_issues_by_label_gating_test.ts`,
  `worker/deno/tests/issue_finder_test.ts`: custom-label, operational-route and
  planning-fallback paths skip it.
- `worker/deno/tests/dependency_chain_promotion_test.ts`,
  `worker/deno/tests/apply_chain_promotions_test.ts`,
  `worker/deno/tests/chain_root_comment_test.ts`: promotion cannot bypass the
  exclusion; root sentence text.
- `worker/deno/tests/claim_issue_test.ts`: the default claim re-check refuses
  `backtesting` with `blocking_label` and no `--add-assignee`; a plain issue
  proceeds.
- `worker/deno/tests/milestone_deadlock_recovery_test.ts`: a backtesting member
  is left out of the ordering graph like `needs-human`.

Red before the fix: each executor ran the new tests against the unfixed code.
For example, 3 of 318 failed on the core rule, and 4 failed on the collectors
and label route. The census, work-on and low-priority tests also failed (5
failures) with HEAD tests run against `origin/main`'s
`idle_detect_diagnostics.ts`, `collect_work_on_candidates.ts` and
`collect_low_priority_candidates.ts`. The self-diagnostic, idle-task candidate
and deadlock-scan tests pin that those callers inherit the shared rule. They
were green once the rule landed.

Result: `./quality.sh < /dev/null` PASSED on the final head (with
`config integration` and `checkov` skipped by the gate itself).

Not checked: no live fleet scan was run, and the claim re-check still fails open
on a `gh` read error, as it did before.
