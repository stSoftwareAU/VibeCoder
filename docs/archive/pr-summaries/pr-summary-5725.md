## Summary

Adds a deployment prerequisite, `Requires deployment of #N` (also accepted:
`Depends on deployment of #N`). A verification-only issue uses it to say it
needs another issue's code successfully deployed in production, not just
merged into the milestone or default branch.

- **Claim gate.** `isDependencyBlocked` holds the issue until that code has
  landed on the default branch, including when #N sits in the issue's own
  milestone. A held issue stays open and gets no agent run. The gate is
  re-checked on every scan, so the issue resumes once the code lands.
- **Declared by the run itself.** A no-change run that finds it needs #N
  deployed ends with a `## Blocked:` heading and `Requires deployment of #N`.
  The deferral records that line in the issue body's machine-owned record block,
  even when the body already says `Depends on #N`. Before this, the run could
  only record `Depends on #N`. The gate released that the moment #N closed, so
  the same no-change analysis ran again.
- **Deadlock scan.** The existing milestone deadlock scan (#2829/#2835) now
  detects the implicit cycle, directly or transitively. It raises the existing
  deduplicated partial rollup (#2830) for the milestone, so the merged work
  reaches the default branch through the normal review and CI gates.
- **Behaviour change to the existing cross-milestone hold.** The landed lookup
  (`dependency_landed.ts`, #2834) is shared with the cross-milestone
  `Depends on` hold (#2173). It now also finds a dependency merged into its
  milestone branch with no closing reference, by its merged `issue-<N>-…` PR
  into that branch. So an existing cross-milestone `Depends on` hold now also
  releases when that PR's merge commit is in a merged partial rollup or the
  default branch. Before, such a dependency was never treated as landed, and its
  dependant stayed held until the milestone closed.
- **Idle census and diagnostics.** Both now model the deployment hold, so a held
  issue is not reported as a false idle inversion.
- **Docs.** The design principles, the dependency and issue-processing workflow
  docs, `SECURITY.md`, the threat model and the issue prompt now describe this
  self-healing.

Some asks are not done; see Acceptance Criteria. Part of #5725.

## Spec

### Intent and Rationale

- The observed loop has three steps:
  - Verification issue V needed tooling T deployed. T was already closed and
    merged into V's own milestone.
  - A plain `Depends on #T` is satisfied as soon as T closes in the same
    milestone, so V was claimed, made no change, and was claimed again.
  - Meanwhile the milestone waited for V.
- Holding V deterministically in the claim gate is what stops the repeated agent
  calls. Letting the no-change run record the hold itself is what puts V into
  that gate without a person editing the issue. Detecting the cycle from issue
  data, then raising the partial rollup, is what ends the wait.
- Every step reuses existing mechanisms:
  - the `## Blocked:` deferral (`blocked_deferral.ts`) and its loop guard;
  - the ancestry-based landed lookup (#2834, `dependency_landed.ts`);
  - `createPartialRollup` (#2830), with its marker-based dedup;
  - `raiseDeadlockPartialRollups` (#2835).

### Essential Design Decisions

- **A separate declaration.** A deployment prerequisite is its own line, not a
  change to `Depends on`. Making every same-milestone `Depends on` wait for the
  default branch would serialise ordinary milestone work behind rollups.
- **When it is satisfied.** The latest production deployment must succeed and
  contain the delivered revision on the default branch. For a squash rollup,
  compare both its head and its actual merge revision. Missing or unreadable
  evidence retains the hold, regardless of issue or milestone closure.
- **Where the hand-off applies.** Only the no-changes path records a deployment
  hand-off, and only under the run's `## Blocked:` heading. A bare
  `Requires deployment of #N` line opens no blocked section, on the no-changes
  path or the CI-fix base-branch deferral. The committed path is unchanged:
  `Requires deployment of #N` is not a declaration there, and
  `Depends on deployment of #N` reads as a plain `Depends on #N`, so it still
  defers only on a dependency it reads as open. Tests through
  `workOnIssueDeclaredHandoff` pin this for an open and a closed #N. The
  record-block grammar accepts exactly `Requires deployment of #N`, so the
  content-approval digest ignores the worker's own write. The issue prompt and
  the docs say so.
- **What is not extended.** The milestone summary-PR hold
  (`milestone_dependency_hold.ts`, Issue #3014) is deliberately left alone.
  Holding the milestone's own rollup on a same-milestone deployment prerequisite
  would create a new deadlock. No separate fingerprint store was added; the
  recovery state is the recorded body line plus the open marked partial-rollup
  PR, and both survive restarts.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@4bdb26fc183d — since
  2026-12-02T05:50:22Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- After a partial rollup merges while the milestone is still open, the scan can
  still report the deadlock. `createPartialRollup` then defers with "nothing to
  roll up", because the detector reads issue state, not ancestry. The held issue
  is released by the gate's ancestry check.
- Residual risk, recorded in `SECURITY.md`: the approval snapshot records
  approved `Depends on` refs (Issue #1616) but not approved deployment lines
  inside the record block. Deleting one there is not detected; its worst effect
  is ordering, not unapproved content.

## Evidence

Purely backend, docs and prompt; no UI files changed. Flow at the head:

```mermaid
flowchart TD
  R["No-change run on V: ## Blocked: + Requires deployment of #T"] --> D["Deferral records Requires deployment of #T in V's body"]
  D --> G{"Claim gate: T's code on default branch?"}
  G -->|no| H["V held open, no agent run"]
  G -->|yes| W["V claimed and verified"]
  H --> S{"Deadlock scan: T closed in open milestone M, and M waits on V?"}
  S -->|yes| P["createPartialRollup for M (deduplicated)"]
  P --> M2["Rollup merged through review and CI"]
  M2 --> G
  S -->|no| G
```

Red runs against the base production code with the new tests kept:

- An earlier run, with `issue_finder_common.ts`, `milestone_deadlock.ts` and
  `milestone_deadlock_rollup.ts` restored from the base, gave
  `FAILED | 26 passed | 15 failed`. The failures were the gate, detector,
  rollup-glue and graph-build tests, plus 4 detector tests that assert the new
  `kind` field.
- This run's blocked hand-off tests were written first. The three deployment
  detection tests in `blocked_outcome_test.ts` and the new
  `handle_no_changes_blocked_deferral_test.ts` test failed on the unfixed code.
  The plain and cross-repo controls passed.
- The three new `worker_record_block_test.ts` tests failed on the unfixed code
  (13 passed, 3 failed).

All pass at the head.

Issue numbers the diff cites as provenance:

- #1616: Content-approval gate: tolerate added exact-form `Depends on` lines
  without a fleet re-baseline
- #2173: Hold a cross-milestone `Depends on #N` until the dependency's milestone
  closes
- #2829: Milestone deadlock: pure detector for cross-milestone dependency cycles
- #2830: Milestone deadlock: partial-rollup PR from a snapshot branch
- #2834: Cross-milestone hold: release a held issue once its dependency has
  landed
- #2835: Milestone deadlock: wire detection and partial rollup into
  processRepoMilestones
- #5725: Self-heal dependency and milestone deadlocks that require deployed code
  for verification

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — "For true issue dependency cycles, reconcile against current
  trusted intent, break only provably unnecessary edges, or plan ordered
  independently deliverable work with evidence … If authority or a genuine
  product decision is missing, ask one focused owner question and continue
  unrelated work." — reviewer: missing — reason: true open-issue `Depends on`
  cycles keep the existing circular-dependency handling; there is no intent
  reconciliation, edge pruning, ordered plan or owner question.
- **partial** — "Persist recovery state and fingerprint the blocker" — evidence:
  `worker/deno/lib/blocked_deferral.ts`,
  `worker/deno/lib/worker_record_block.ts`,
  `worker/deno/tests/handle_no_changes_blocked_deferral_test.ts` — reviewer:
  partial — reason: the hold persists as the recorded
  `Requires deployment of
  #N` line and the marked partial-rollup PR, but no
  blocker fingerprint exists.
- **missing** — "If a standalone verification task can safely be detached, use
  existing milestone APIs and preserve its dependencies and acceptance
  criteria." — reviewer: missing — reason: no detach path was added; the partial
  rollup is the only remedy while the issue is held open.
- **partial** — "Detect direct and transitive cycles and the absence of an
  eligible next action." — evidence:
  `worker/deno/tests/milestone_deadlock_test.ts`,
  `worker/deno/tests/milestone_deadlock_rollup_test.ts` — reviewer: partial —
  reason: direct, same-milestone and transitive deadlocks over `Depends on` and
  deployment edges are detected; nothing detects the absence of an eligible next
  action.

## Test Plan

- `worker/deno/tests/deployment_prerequisites_test.ts` (new, 7 tests): covers
  both phrasings, code spans and fences, the plain and cross-repo forms, and a
  hostile 50,000-space input returning `[]`.
- `worker/deno/tests/deployment_prerequisite_gate_test.ts` (new, 12 tests,
  driving the real `isDependencyBlocked`):
  - Held: a closed prerequisite in the candidate's own open milestone until
    deployed; an open prerequisite; an open prerequisite whose milestone lookup
    rejects, still named as not resolved with no milestone hold; a rejected
    open-milestone lookup; a throwing state lookup; a rejected landed lookup; a
    prerequisite merged into its milestone branch that no merged partial rollup
    yet contains.
  - Released (positive controls): the same prerequisite once landed; a plain
    same-milestone dependency on close; a closed milestone; no milestone; and no
    milestone scope.
- `worker/deno/tests/dependency_landed_test.ts`:
  - New: landed via a milestone-branch PR with no closing reference once a
    merged partial rollup contains it.
  - New: another issue's milestone-branch PRs (a sync PR and `issue-907-…`) in
    the rollup and on the default branch do not land issue 90.
  - New: held when no merged partial rollup contains it yet.
  - New: a closed-unmerged PR whose SHA is on the default branch still does not
    land the issue, and the log line names why.
  - Every case asserts the returned boolean (and log line), not which `gh` calls
    were made.
- `worker/deno/tests/milestone_deadlock_test.ts`:
  - New: a same-milestone deployment cycle and a transitive one. Four acyclic
    controls (no milestone, no back-edge, landed, milestone closed).
  - Edited: four existing whole-object expectations gain
    `kind: "cross-milestone"`. Every old assertion on milestone, held issue,
    dependency and blocking issues is unchanged.
- `worker/deno/tests/milestone_deadlock_rollup_test.ts`:
  - New: the graph reads `requiresDeploymentOf`.
  - New: exactly one partial rollup for a same-milestone deployment deadlock.
  - New: a second scan with the marked PR open creates nothing, and neither scan
    closes or edits V (restart and concurrent-scan idempotency; verification
    stays open).
- `worker/deno/tests/idle_decision_census_test.ts` and
  `worker/deno/tests/idle_detect_diagnostics_test.ts`: four new tests each. A
  closed deployment prerequisite holds in the issue's own open milestone; there
  is no hold without an open milestone; an open prerequisite holds; and the
  plain-dependency control is unchanged.
- `worker/deno/tests/blocked_outcome_test.ts`:
  - New: six tests. Both deployment phrasings set the deployment flag and build
    `Requires deployment of #20`. The plain `Depends on #20` and cross-repo
    controls do not. Under `declaredHeadingOnly` (the committed shape) a
    `Requires deployment of #20` line is not a declaration and
    `Depends on deployment of #20` reads as plain `#20`. A bare deployment line
    with no blocked heading is not blocked.
  - Edited: one `buildDeferralSummary` call now passes the dependency object
    (signature change). Its expected string is unchanged.
- `worker/deno/tests/handle_no_changes_blocked_deferral_test.ts`:
  - New, driving the real `workOnIssueHandleNoChanges`: a body that already says
    `Depends on #20`, plus a `Requires deployment of #20` hand-off, gets the
    deployment line recorded.
  - It also asserts the outcome `deferred: requires deployment of #20`, the
    comment wording, and no close or label.
- `worker/deno/tests/declared_handoff_phase_3088_test.ts`: two new tests,
  driving the real `workOnIssueDeclaredHandoff` on the committed path. A
  `## Blocked:` heading with only `Requires deployment of #20` continues to a PR
  whether #20 is open or closed: no comment, body edit, label, close or
  unassign.
- `worker/deno/tests/worker_record_block_test.ts`:
  - New: a deployment line is machine-owned and strips byte-exactly.
  - New: a mixed block is machine-owned.
  - New: five malformed variants are refused, each paired with the legal form.
- Red check for the verifier fixes: with the prior head's `blocked_outcome.ts`
  restored, the two new `blocked_outcome_test.ts` tests and the two new
  `declared_handoff_phase_3088_test.ts` tests failed
  (`FAILED | 54 passed | 4 failed`).
- On the final head, `deno test` over the twelve files above plus the
  `pr_ci_processor*_test.ts` files (the CI-fix caller of `detectBlockedOutcome`)
  reported `ok | 544 passed | 0 failed`.
- `./quality.sh < /dev/null` on 7a9d548bc:
  `Result: PASSED (with skipped
  checks)`. Only config integration and checkov
  were skipped.

## Deployment evidence review follow-up

The claim gate now distinguishes successful production deployment from merge
ancestry. It reads the latest GitHub `production` deployment and status,
checks the deployed revision against the default branch, and checks ancestry
of the prerequisite or the actual merge revision of its squash rollup.
The test covers pending, failed, queued, waiting and successful states.
Repositories without GitHub production deployment records remain blocked;
alternative deployment evidence adapters are not included. Census alignment is
covered by the subsequent review follow-up.
The changes have not been independently run through the full quality gate.

## Idle diagnostics and rollup review follow-up

The claim gate, idle census and diagnostics now use the same production
revision lookup. Missing evidence keeps the deployment prerequisite held,
independent of milestone closure; successful evidence releases it. The
pure census and classifier tests cover both states. The rollup test fake now
persists the verification issue, the created PR and its arming state; assertions
check those outcomes after repeated scans, not mock calls. Full CI remains
required. Repositories without production deployment records remain blocked.
