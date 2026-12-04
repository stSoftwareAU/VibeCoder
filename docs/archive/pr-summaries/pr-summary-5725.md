## Summary

Earlier PRs for this issue (#5737 and #5775, both merged) added the deployment
prerequisite gate, deployment deadlock detection, the partial rollup, the lone
verification-issue detach, fingerprinted recovery records and the
deployment-loop owner question. This PR covers the two gaps #5775 left
`partial`:

- **One owner for the cycle-release rule.** `releasedCycleMembers` in
  `worker/deno/lib/issue_dependencies.ts` now owns "release the lowest member
  of a `Depends on` cycle when nothing outside the cycle holds it". Both
  callers use it: work selection (`collectWorkOnCandidates`) and the deadlock
  scan's `orderingReleasable`. The scan now builds the rule's blockers more
  like work selection does. A member is not released when:
  - a deployment prerequisite is closed but has no production deployment
    evidence (a new `deployedDependencies` graph field, read through the
    `requireDeployment` landed lookup);
  - a closed dependency is held in another open milestone (the cross-milestone
    hold, now owned by `crossMilestoneHeldDependencies`);
  - it carries a label that work selection refuses; or
  - it has a cross-repo dependency.

  A deployment loop with a member held in any of these ways now gets its owner
  question.
- **Evidence for true `Depends on` cycles.** On every pass, the milestone
  deadlock scan writes one `cycle-order` record on the member the ordering
  rule puts first. The record lists the loop's edges and says no prerequisite
  was removed. It goes through the existing fingerprint, trusted first-line
  marker and race-settling comment path. It adds no label, asks no question
  and edits no issue.

Closes #5725.

## Spec

### Intent and Rationale

- The issue asks that true cycles are reconciled, have unnecessary edges
  broken, or are planned as ordered work with evidence. No `Depends on` edge
  can be proven unnecessary from the graph alone. The worker therefore keeps
  every edge, takes the ordered-work branch, and records the order as
  evidence.
- Stall detection (whether a loop has an eligible next action) was a hand copy
  of work selection's ordering rule. Moving the rule into one function, plus a
  test that both callers agree, stops the two drifting apart.

### Essential Design Decisions

- **Current trusted intent.** The order is re-derived on every scan from the
  current issue bodies. The fingerprint covers the loop's edges, so an owner
  who edits a `Depends on` line gets a fresh record. An unchanged loop gets
  none.
- **Known differences between the two callers (fail-safe).** The scan reads
  every open issue, not work selection's candidate set. It does not model the
  pickup-label, assignee, PR, deferral and in-flight gates, or sub-issues. A
  cross-repo dependency counts as blocking whatever its state, because the
  scan reads no other repository. A deployment lookup that throws counts as
  undeployed. For these reasons the record says which member "the ordering
  rule" puts first. It does not say work selection will work it.
- **Refused labels** come from the existing `BLOCKING_LABELS` constant in
  `worker/deno/lib/idle_detect_diagnostics.ts`, which mirrors
  `filterAndSort`'s set. No new list is added.
- **Only pure loops get a `cycle-order` record.** A loop through a deployment
  edge keeps the #5775 handling: one owner question when no member can be
  released.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@21c1d590f9b9 — since
  2026-12-02T05:50:22Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable** (resumed issue;
  #5737 and #5775 delivered the earlier scope).
- `./quality.sh` hit its 900 s cap during this run while the Deno test stage
  was still running. Every other stage passed except `completeness checks`.
  That stage fails only on
  `workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`:
  `deno task check:manifests` reports 923 passed, 1 failed. The #5775 summary
  recorded the same failure on clean `origin/main`.
- A WIP checkpoint commit (`6fec2f32`) was written automatically during the
  run. It holds part of the same change.

## Evidence

Backend and docs only; no UI files.

```mermaid
flowchart TD
  G["Dependency graph<br/>(open issues, closed deps,<br/>deployedDependencies, labels,<br/>cross-repo refs)"] --> O["orderingReleasable<br/>→ releasedCycleMembers"]
  W["collectWorkOnCandidates<br/>(live blockers)"] --> R["releasedCycleMembers<br/>(single owner)"]
  O --> R
  O --> L{"Loop kind"}
  L -->|"pure Depends on,<br/>a member released"| C["One cycle-order record<br/>per loop shape"]
  L -->|"deployment edge,<br/>no member released"| Q["One owner question<br/>(#5775)"]
```

Issue numbers the diff cites as provenance:

- #2173: Hold a cross-milestone `Depends on #N` until the dependency's
  milestone closes
- #2834: Cross-milestone hold: release a held issue once its dependency has
  landed
- #4298: Issue lane hands approved issues back to a human
- #5725: Self-heal dependency and milestone deadlocks that require deployed
  code for verification

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Extend the existing dependency graph and partial-rollup path
  (#2830/#2834); represent prerequisites on merge/deployment/production
  evidence, including within the same milestone. Detect direct and transitive
  cycles and the absence of an eligible next action. Prefer deterministic graph
  analysis over repeated agent calls. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a deployment loop whose lowest member's prerequisite has no production deployment gets one owner question (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::orderingReleasable - a Depends on loop member held by a closed dependency in another open milestone is not released (Issue #2173)`,
  `worker/deno/tests/cycle_release_agreement_test.ts` — reviewer: met
- **met** — When already-merged milestone work is necessary for a verification
  issue, automatically raise a deduplicated partial rollup through normal
  freshness, review and CI gates. Keep verification open and resume after
  required merge/deployment; do not close it or bypass protected environments.
  If a standalone verification task can safely be detached, use existing
  milestone APIs and preserve its dependencies and acceptance criteria. —
  evidence: `worker/deno/tests/milestone_deadlock_rollup_test.ts`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts` (#5775's detach
  tests, unchanged here) — reviewer: met
- **met** — For true issue dependency cycles, reconcile against current trusted
  intent, break only provably unnecessary edges, or plan ordered independently
  deliverable work with evidence. Never silently remove a real prerequisite. If
  authority or a genuine product decision is missing, ask one focused owner
  question and continue unrelated work. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a pure Depends on loop gets one cycle-order record on its lowest member, and a restart adds nothing (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a changed loop writes a new cycle-order record and keeps the old one (Issue #5725)`
  — reviewer: partial — reason: the reviewer found the record claimed "work
  selection works #N first", which the scan cannot guarantee. d43fb765
  rewords the record, log line and docs to "the ordering rule puts #N first"
  and adds the claimability qualifier. The agreement test (3eb30c8d) covers
  the input mismatch for the modelled cases. The remaining scope differences
  are stated under Essential Design Decisions.
- **met** — Persist recovery state and fingerprint the blocker; no repeat agent
  calls while inputs are unchanged. Automatically recheck on relevant events and
  resume. Reuse existing partial rollup, deferral, planning and deduplication
  mechanisms. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - two concurrent scans settle to one cycle-order record (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a cycle-order marker quoted by an untrusted author does not suppress the record (Issue #5725)`
  — reviewer: met
- **met** — Deterministic regression tests: same-milestone deployment cycle,
  multi-issue cycle, legitimate acyclic dependency, existing partial rollup,
  restart/concurrent scan idempotency, and verification remaining open until
  actual evidence. No quality or security gate weakening. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::detectOrderedCycles - deployment loops, acyclic chains and held loops are not ordered (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_rollup_test.ts`,
  `worker/deno/tests/deployment_prerequisite_gate_test.ts` — reviewer: met
- **met** — Update the canonical design principles and workflow documentation to
  explicitly require this self-healing behaviour. — evidence:
  `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md`,
  `docs/workflows/issue-processing.md`, `docs/INTERNALS.md` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without
  it: the `requireDeployment` lookup passed into `buildMilestoneDependencyGraph`
  had no test with deployment evidence — evidence:
  `worker/deno/lib/milestone_deadlock_rollup.ts:473` — reason: fixed in this
  diff (d43fb765 adds the deployed / not-deployed pair through
  `raiseDeadlockPartialRollups`)
- **violation** — Change every copy of a twinned rule: `orderingReleasable`
  derives blockers separately from `isDependencyBlocked`, with no disagreement
  test — evidence: `worker/deno/lib/milestone_deadlock_recovery.ts:390` —
  reason: fixed in this diff (3eb30c8d adds
  `worker/deno/tests/cycle_release_agreement_test.ts`, which runs both callers
  on one fixture array. The scan cannot call `isDependencyBlocked` without live
  per-issue reads on every scan.)
- **violation** — Prose about the PR's own change: a closed list of
  differences ("sub-issues and assignees") that the code did not back —
  evidence: `worker/deno/lib/milestone_deadlock_recovery.ts:384` — reason:
  fixed in this diff (d43fb765 scopes the doc comment and
  `docs/workflows/projects-and-dependencies.md` to the scan's actual inputs)
- **clean** — No new `CODING-STANDARDS.md` rule worded as enforced "by review
  only" was breached; the reviewer checked "Check where you insert" and the
  drift-test rules. It also found these compliant:
  - never fail silently (both new catches log a warn and fail safe);
  - first-line anchored, fleet-author-only marker reading;
  - the persisted marker shape is additive;
  - no label is removed;
  - no dummy or "how" tests, and refusal tests have positive controls;
  - nothing exists only for a test to read;
  - Australian English.

## Test Plan

- New tests:
  - `worker/deno/tests/issue_dependencies_test.ts`: 5 `releasedCycleMembers`
    tests (lowest member released; off-cycle, deployment-pending, other-repo
    blockers and a refused issue each block, with controls).
  - `worker/deno/tests/milestone_deadlock_recovery_test.ts` covers:
    - `orderingReleasable`: undeployed closed prerequisite, refused label,
      cross-repo dependency and cross-milestone hold;
    - `detectOrderedCycles`;
    - `buildMilestoneDependencyGraph`: labels and refs, and the deployed
      lookup including when it throws;
    - `raiseDeadlockPartialRollups`: a cycle-order record plus restart,
      concurrent scans, a changed loop and an untrusted quote;
    - the deployed / not-deployed owner-question pair.
  - `worker/deno/tests/milestone_deadlock_test.ts`:
    `crossMilestoneHeldDependencies`.
  - `worker/deno/tests/cycle_release_agreement_test.ts`: work selection and
    the scan release the same member for a pure loop (`[10]`) and for a loop
    held by an open deployment prerequisite (`[]`).
- Edited existing test:
  `worker/deno/tests/milestone_deadlock_rollup_test.ts::buildMilestoneDependencyGraph - a deployment prerequisite is read and resolved through the closed listing (Issue #5725)`.
  The expected open-issue shape gained `labels: []` and
  `externalDependsOn: []`, the new graph fields. Its `requiresDeploymentOf`
  and closed-dependency assertions are unchanged, so it still fails without
  the deployment-prerequisite read. The `makeFake` fixture in the recovery
  test gained optional labels and deployment state; its defaults keep the
  earlier tests' inputs.
- Red runs:
  - The new recovery and `issue_dependencies` tests first failed type-checking
    against the missing exports, a file-level red.
  - The cross-milestone test failed with `[10]` where `[]` was expected before
    `crossMilestoneHeldDependencies` was wired in.
  - `collect_work_on_candidates_escalation_test.ts` passed unchanged before and
    after the refactor, so work selection's behaviour is identical.
- Final head (3eb30c8d):
  - `deno task test:unit` over the recovery, rollup, deadlock,
    issue-dependencies, deployment-gate and collect-escalation test files
    reported `ok | 207 passed | 0 failed` on d43fb765.
  - `tests/cycle_release_agreement_test.ts` reported `ok | 2 passed | 0 failed`.
  - `deno fmt`, `deno lint` and `deno check` are clean on the touched files,
    and markdownlint is clean.
- `./quality.sh < /dev/null`, as described under Undiscoverable Facts.
  <!-- vibe-quality-gate-skipped reason="the full gate hit the 900 s cap during the Deno test stage; the other stages passed except the base-branch completeness failure, and the touched test files pass" -->

Nothing was left unchecked beyond the Deno test stage of the full gate. The
remaining risk is the scan-versus-work-selection scope difference under
Essential Design Decisions.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
