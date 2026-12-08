## Summary

Earlier PRs for this issue (#5737 and #5775, both merged) added the deployment
prerequisite gate, deployment deadlock detection, the partial rollup, the lone
verification-issue detach, fingerprinted recovery records and the
deployment-loop owner question. This PR closes the two gaps #5775 left
`partial`. It carries the work of the abandoned PR #5780 (branch
`issue-5725-self-heal-dependency-and-milestone-deadlocks-that-redo-1`) and fixes
that PR's review findings.

- **One owner for the cycle-release rule.** `releasedCycleMembers` in
  `worker/deno/lib/issue_dependencies.ts` owns "release the lowest member of a
  `Depends on` cycle when nothing outside the cycle holds it". Both work
  selection (`collectWorkOnCandidates`) and the deadlock scan's
  `orderingReleasable` call it. The scan derives the rule's blockers the way
  work selection does:
  - A deployment prerequisite that is open, or closed with no production
    deployment evidence, blocks. This uses a new `deployedDependencies` graph
    field.
  - A closed dependency held in another open milestone blocks. This is the
    cross-milestone hold, now owned by `crossMilestoneHeldDependencies`.
  - A trusted author's cross-repo dependency on a monitored repository is read
    once with `gh api repos/<owner>/<repo>/issues/<n> --jq .state`, at most 20
    distinct references per pass (`MAX_CROSS_REPO_STATE_READS`). A closed one is
    dropped; an open or unreadable one blocks, with a warn line naming the
    cause. A reference to an unmonitored repository, or one past the cap, is
    never read and keeps blocking. The monitored list (the scanned `repos`)
    reaches the scan through the new required
    `DeadlockRollupOptions.monitoredRepos`.
  - Issues carrying a label work selection refuses are left out of the ordering
    graph, as `filterAndSort` leaves them out. The label names are the
    configured ones, from a new `refusedLabelNames(config)` in
    `worker/deno/lib/issue_filter.ts`, which `filterAndSort` also uses. They
    reach the scan through the new required
    `MilestoneCompletionDeps.refusedLabels` and
    `DeadlockRollupOptions.refusedLabels`.
- **Evidence for true `Depends on` cycles.** For a pure `Depends on` loop the
  ordering rule can move, the scan writes a `cycle-order` record on the loop's
  lowest member. The record names the member the rule puts first, lists the
  loop's edges and says no prerequisite was removed. It goes through the
  existing fingerprint, trusted first-line marker and race-settling comment
  path. The fingerprint covers the loop's edges and the released member. A
  combination not yet recorded gets a new record; one already recorded is not
  written again. The record adds no label, asks no question and edits no issue.

Closes #5725.

## Spec

### Intent and Rationale

- The issue asks that true cycles are reconciled, have unnecessary edges broken,
  or are planned as ordered work with evidence. No `Depends on` edge can be
  proven unnecessary from the graph alone. So the worker keeps every edge, takes
  the ordered-work branch, and records the order as evidence.
- Stall detection was a hand copy of work selection's ordering rule. Moving the
  rule into one function, and feeding the scan the same refused labels and
  cross-repo states, stops a false "no eligible next action" owner question.

### Essential Design Decisions

- **Where the record lives.** The record always goes on the loop's lowest
  member, never on the released member. The released member can change while the
  loop stays the same (for example when a refused label is removed). With the
  record on one fixed issue, a changed order adds a record there instead of
  leaving a stale one on another issue. If the released member flips back to an
  earlier one, nothing new is written, because that combination is already
  recorded.
- **Known differences from work selection.** The scan reads every open issue,
  not work selection's candidate set. It does not model the pickup-label,
  assignee, PR, deferral and in-flight gates, or sub-issues. A deployment lookup
  that throws counts as undeployed. For these reasons the record says which
  member "the ordering rule" puts first. It does not claim work selection will
  work it now.
- **Required inputs.** `refusedLabels` is a required field on both option types,
  so no caller can silently fall back to default label names. The two production
  callers (`run_core_production_deps.ts` and `commands/milestone_completion.ts`)
  pass `refusedLabelNames(config)`.
- **Who decides a cross-repo read.** Any issue author can write
  `Depends on owner/repo#N`, so the body alone never decides what the worker
  reads with its credentials. The slug must match a monitored repository
  (case-insensitive), and the issue author must be in the source repository's
  trusted author set. Unlike main, the scan now retains cross-repo references as
  blockers. An untrusted or unmatched reference blocks without a read. When
  pending external dependencies or off-loop deployment evidence alone prevent a
  cycle from progressing, the scan waits rather than asking the owner.
- **Cost.** Each scan pass makes one `gh api` call per distinct cross-repo
  dependency on a monitored repository, capped at 20. It makes none when there
  are none. References past the cap are named in one warn line.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@21c1d590f9b9 — since
  2026-12-02T05:50:22Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable** (resumed issue; #5737
  and #5775 delivered the earlier scope).
- PR #5780 was closed after its review stalled. Its fleet review and pre-PR
  verifier found four problems, all fixed here: no test reached the cycle-order
  error outcome; the record was keyed on the released member; refused-label
  issues stayed in the ordering graph; and the Test Plan was stale.
- `./quality.sh` fails only `completeness checks`, on
  `workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`
  (`deno task check:manifests`: 923 passed, 1 failed). No file in this diff
  touches it, and the #5775 summary recorded the same failure on clean
  `origin/main`.
- The branch includes an automatic WIP checkpoint commit (`96cfc95f9`), which
  holds part of the label and cross-repo change. Commit `866598c54` completes
  it.

## Evidence

Backend and docs only; no UI files.

```mermaid
flowchart TD
  C["Config label names"] --> F["refusedLabelNames"]
  F --> W["filterAndSort / collectWorkOnCandidates"]
  F --> O["orderingReleasable"]
  G["Dependency graph<br/>(open issues, closed deps,<br/>deployedDependencies,<br/>open cross-repo refs)"] --> O
  W --> R["releasedCycleMembers<br/>(single owner)"]
  O --> R
  O --> L{"Loop kind"}
  L -->|"pure Depends on,<br/>a member released"| K["cycle-order record<br/>on the loop's lowest member"]
  L -->|"deployment edge,<br/>no member released"| Q["One owner question"]
```

Issue numbers the diff cites as provenance:

- #2173: Hold a cross-milestone `Depends on #N` until the dependency's milestone
  closes
- #2834: Cross-milestone hold: release a held issue once its dependency has
  landed
- #4298: Issue lane hands approved issues back to a human
- #5725: Self-heal dependency and milestone deadlocks that require deployed code
  for verification

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Extend the existing dependency graph and partial-rollup path
  (#2830/#2834); represent prerequisites on merge/deployment/production
  evidence, including within the same milestone. Detect direct and transitive
  cycles and the absence of an eligible next action. Prefer deterministic graph
  analysis over repeated agent calls. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a deployment loop whose lowest member awaits production deployment posts no owner question (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a deployment loop waits without an owner question for an open cross-repo issue (Issue #5725)`,
  `worker/deno/tests/cycle_release_agreement_test.ts` — reviewer: met
- **met** — When already-merged milestone work is necessary for a verification
  issue, automatically raise a deduplicated partial rollup through normal
  freshness, review and CI gates. Keep verification open and resume after
  required merge/deployment; do not close it or bypass protected environments.
  If a standalone verification task can safely be detached, use existing
  milestone APIs and preserve its dependencies and acceptance criteria. —
  evidence: `worker/deno/tests/milestone_deadlock_rollup_test.ts`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a lone verification issue is detached, not rolled up, and a restart changes nothing (Issue #5725)`
  — reviewer: met
- **met** — For true issue dependency cycles, reconcile against current trusted
  intent, break only provably unnecessary edges, or plan ordered independently
  deliverable work with evidence. Never silently remove a real prerequisite. If
  authority or a genuine product decision is missing, ask one focused owner
  question and continue unrelated work. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a pure Depends on loop gets one cycle-order record on its lowest member, and a restart adds nothing (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - the configured refused labels decide which loop member is ordered first (Issue #5725)`
  — reviewer: met — reason: the reviewer noted that a closed cross-repo
  dependency could still trigger a false owner question. Commit `866598c54`
  fixes that, and the cross-repo test named under the first criterion covers it.
- **met** — Persist recovery state and fingerprint the blocker; no repeat agent
  calls while inputs are unchanged. Automatically recheck on relevant events and
  resume. Reuse existing partial rollup, deferral, planning and deduplication
  mechanisms. — evidence:
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - a changed released member writes the new record on the same lowest member, and an unchanged scan adds nothing (Issue #5725)`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::raiseDeadlockPartialRollups - two concurrent scans settle to one cycle-order record (Issue #5725)`
  — reviewer: met
- **met** — Deterministic regression tests: same-milestone deployment cycle,
  multi-issue cycle, legitimate acyclic dependency, existing partial rollup,
  restart/concurrent scan idempotency, and verification remaining open until
  actual evidence. No quality or security gate weakening. — evidence:
  `worker/deno/tests/milestone_deadlock_test.ts`,
  `worker/deno/tests/milestone_deadlock_rollup_test.ts`,
  `worker/deno/tests/milestone_deadlock_recovery_test.ts::detectOrderedCycles - deployment loops, acyclic chains and held loops are not ordered (Issue #5725)`,
  `worker/deno/tests/deployment_prerequisite_gate_test.ts` — reviewer: met
- **met** — Update the canonical design principles and workflow documentation to
  explicitly require this self-healing behaviour. — evidence:
  `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md`,
  `docs/workflows/issue-processing.md`, `docs/INTERNALS.md` — reviewer: met
- **unrequested** — Whitespace-only reflow of two paragraphs in
  `docs/workflows/projects-and-dependencies.md` ("Detach a lone verification
  issue", "Respect re-attachment") — reviewer: unrequested — reason: `deno fmt`
  re-wrapped lines in the section this PR edits; no words changed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY / twinned rule: the scan counted every cross-repo
  dependency as blocking whatever its state, while work selection resolves it,
  so a deployment loop could get a false owner question — evidence:
  `worker/deno/lib/milestone_deadlock_recovery.ts` — reason: fixed in this diff
  (`resolveOpenExternalRefs` in `worker/deno/lib/milestone_deadlock_rollup.ts`
  reads each reference's state; commit `866598c54`)
- **violation** — DRY, one owner per rule: the scan read default label names
  (`BLOCKING_LABELS`) while `filterAndSort` reads the configured ones —
  evidence: `worker/deno/lib/milestone_deadlock_recovery.ts` — reason: fixed in
  this diff (`refusedLabelNames` in `worker/deno/lib/issue_filter.ts` is the
  single owner, threaded from config; commit `866598c54`)
- **clean** — These areas were checked and found compliant:
  - Check where you insert (review-enforced), and the drift-test whole-file rule
    (review-enforced).
  - Nothing exists only for a test to read; no dummy or "how" tests; refusal
    tests carry a released control.
  - Persisted marker set widened additively.
  - Markers are read on the first line from fleet authors only.
  - No labels are added or removed; log levels; Australian English.
  - Edited expectations in existing tests still go red without their code.

  The reviewer's optional notes were also fixed in commit `1d3869fb6`: an
  unreachable refusal check removed, test temp directories removed, a stale
  "never select" diagram label, and the `releasedCycleMembers` doc comment.

## Test Plan

- `worker/deno/tests/milestone_deadlock_recovery_test.ts` adds these tests:
  - cycle-order record: placed on the lowest member, a restart adds nothing, a
    changed released member, a changed loop, two concurrent scans, an untrusted
    quoted marker;
  - the cycle-order error outcome: an unreadable thread, and a non-JSON thread.
    Both resolve, post nothing, and warn with
    `could not record the ordering of the loop <#60, #61>` and the cause;
  - `orderingReleasable` blockers: an undeployed prerequisite, a blocking label,
    a refused non-lowest member, a cross-repo dependency, a cross-milestone
    hold;
  - `buildMilestoneDependencyGraph`: cross-repo state (closed dropped, open
    kept, unreadable kept with its cause, no lookup when there are no refs), an
    unmonitored reference kept with no `gh api` call while a monitored control
    in the same body is still read, the per-pass read cap with its one warn
    line, and the deployment lookup;
  - `raiseDeadlockPartialRollups`: deployed and undeployed deployment loops, a
    closed and an open cross-repo dependency, an unmonitored cross-repo
    dependency (no read, and the same comments whether it is open or closed),
    and the configured refused labels.
- `worker/deno/tests/cycle_release_agreement_test.ts` (new): runs both
  `collectWorkOnCandidates` and `orderingReleasable` on one fixture and asserts
  the same released set. Cases: a pure loop, a deployment-held loop, a refused
  non-lowest and a refused lowest member of a two-ring loop, and a renamed
  `needs-human` label.
- `worker/deno/tests/issue_dependencies_test.ts` and
  `worker/deno/tests/milestone_deadlock_test.ts`: new tests for
  `releasedCycleMembers` and `crossMilestoneHeldDependencies`.
- Existing tests edited:
  - The two cross-repo graph tests pass `other/repo` as a monitored repository,
    and the recovery test's `options()` and `raiseOptions()` in
    `milestone_deadlock_rollup_test.ts` pass the new required `monitoredRepos`.
    No assertion changed.
  - `milestone_deadlock_rollup_test.ts`: the expected open issue gains
    `labels: []` and `externalDependsOn: []`, because the graph now carries
    them. The assertion stays a strict `assertEquals` including
    `requiresDeploymentOf`.
  - `milestone_deadlock_rollup_test.ts`, `milestone_completion_test.ts`,
    `milestone_completion_cache_test.ts`,
    `milestone_branch_deliveries_5458_test.ts`,
    `milestone_sync_pr_retirement_test.ts`,
    `milestone_summary_pr_auto_merge_test.ts`,
    `milestone_tracker_identity_test.ts` and `open_milestone_pages_3609_test.ts`
    only pass the new required `refusedLabels`. No assertion changed.
  - The untrusted-marker cycle-order test now fingerprints with
    `orderedCycleCanonical`, so the quoted marker still matches the real
    fingerprint. That keeps the test showing that an untrusted author's matching
    marker is ignored.
  - The shared fake in the recovery test gained labels, deployments and
    cross-repo states. With the defaults, every earlier test gets the same
    answers as before.
- Red runs against the code before each fix:
  - With the record still keyed on the released member and refused issues still
    in the graph: 42 passed, 3 failed (the changed-released-member test, the
    refused non-lowest agreement test and the `orderingReleasable` unit test).
  - With `orderingReleasable` given the default label names: the renamed-label
    agreement test failed (4 passed, 1 failed).
  - With `resolveOpenExternalRefs` reading every slug from the body, uncapped:
    the three monitored-repo and cap tests failed (0 passed, 3 failed).
- Every touched test file, plus `milestone_deadlock_test.ts`,
  `issue_dependencies_test.ts`, `collect_work_on_candidates_escalation_test.ts`
  and `lib_sweep_coverage_test.ts`, ran through `deno task test:unit` at
  `866598c54`: 504 passed, 0 failed. After the cleanup commit, the agreement,
  recovery and dependency files gave 164 passed, 0 failed. After the
  monitored-repo fix, the 12 touched test files gave 455 passed, 0 failed
  (`deno test`), and `deno check` passed on both production callers.
- `./quality.sh < /dev/null` at `1d3869fb6` (1123 s):
  - Passed: Deno tests, lint, type check, fmt, semgrep, gitleaks, mermaid,
    markdownlint, release-tag ruleset and every chokepoint stage.
  - Failed: `completeness checks`, only on the base-branch
    `workflow_definitions` test described under Undiscoverable Facts.
  - Skipped: config integration (no `.config.json`) and checkov (not on PATH).

Not checked: `./quality.sh` was not re-run after the monitored-repo fix; the
worker re-runs it. The Spec and Standards reviews ran on `4b4bdb666`. The later
fixes for their findings were not re-reviewed independently. No run against live
GitHub.
