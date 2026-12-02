## Summary

Adds a deployment prerequisite, `Requires deployment of #N` (also accepted:
`Depends on deployment of #N`), so a verification-only issue can declare that it
needs another issue's code on the default branch, not just merged into the
milestone branch.

- **Claim gate.** `isDependencyBlocked` holds the issue until that code has
  landed on the default branch, including when #N sits in the issue's own
  milestone. The held issue stays open and gets no agent run. The gate is
  re-checked on every scan, so the issue resumes once the code lands.
- **Deadlock scan.** The existing milestone deadlock scan (#2829/#2835) now
  detects this implicit cycle, directly or transitively. It raises the existing
  deduplicated partial rollup (#2830) for the milestone, so the merged work
  reaches the default branch through the normal review and CI gates.
- **Docs.** The design principles and the dependencies workflow doc now require
  this self-healing.

Some asks are not done; see Acceptance Criteria. Part of #5725.

## Spec

### Intent and Rationale

- The observed loop: a verification issue V needed tooling T deployed. T was
  already closed and merged into V's own milestone. A plain `Depends on #T` is
  satisfied as soon as T closes in the same milestone, so V was claimed, made no
  change, and was claimed again. Meanwhile the milestone waited for V.
- Holding V deterministically in the claim gate is what stops the repeated agent
  calls. Detecting the cycle from issue data, then raising the partial rollup,
  is what ends the wait. Both reuse existing mechanisms:
  - the ancestry-based landed lookup (#2834,
    `worker/deno/lib/dependency_landed.ts`);
  - `createPartialRollup` (#2830), with its marker-based dedup;
  - `raiseDeadlockPartialRollups` (#2835).

### Essential Design Decisions

- A deployment prerequisite is a separate declaration, not a change to
  `Depends on`. Making every same-milestone `Depends on` wait for the default
  branch would serialise ordinary milestone work behind rollups.
- The deployment rule:
  - **Satisfied:** the prerequisite is closed with no milestone, its milestone
    has closed, or the landed lookup confirms its code is on the default branch.
  - **Held:** the prerequisite is open, or any lookup fails (fail-safe).
  - **No `milestoneScope`:** a closed prerequisite is satisfied, as the existing
    #2173 hold already does when no scope is passed.
- The milestone summary-PR hold (`milestone_dependency_hold.ts`, Issue #3014) is
  deliberately not extended. Holding the milestone's own rollup on a
  same-milestone deployment prerequisite would create a new deadlock.
- Recovery state is the issue body (the declaration) plus the open marked
  partial-rollup PR on GitHub. Both survive restarts, and concurrent scans see
  the same "exists" outcome. No separate fingerprint store was added (see
  Acceptance Criteria).

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@4b93102e90ca — since
  2026-12-02T05:50:22Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The deadlock is only detected when the verification issue's body carries the
  declaration. Today the planner prompts add it when they draft and publish
  sub-issues; the agent's own no-change answer cannot yet add it.
- After a partial rollup merges while the milestone is still open, the scan
  still reports the deadlock. `createPartialRollup` then defers with "nothing to
  roll up", because the detector reads issue state, not ancestry. The held issue
  is released by the gate's ancestry check.

## Evidence

Purely backend and docs; no UI files changed. Flow at the head:

```mermaid
flowchart TD
  V["Open V: Requires deployment of #T"] --> G{"Claim gate: T's code on default branch?"}
  G -->|no| H["V held open, no agent run"]
  G -->|yes| W["V claimed and verified"]
  H --> S{"Deadlock scan: T closed in open milestone M, and M waits on V?"}
  S -->|yes| R["createPartialRollup for M (deduplicated)"]
  R --> M2["Rollup merged through review and CI"]
  M2 --> G
  S -->|no| G
```

The new tests failed against the base production code. With
`issue_finder_common.ts`, `milestone_deadlock.ts` and
`milestone_deadlock_rollup.ts` restored from the base, and the new tests kept,
the run gave `FAILED | 26 passed | 15 failed`:

- 6 gate tests, including the same-milestone hold;
- 2 detector tests and 2 rollup glue tests for Issue #5725;
- 1 graph-build test;
- 4 existing detector tests that now assert the new `kind` field.

All pass at the head.

Issue numbers the diff cites as provenance:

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

- **missing** — "For true issue dependency cycles, reconcile against current
  trusted intent, break only provably unnecessary edges, or plan ordered
  independently deliverable work with evidence … If authority or a genuine
  product decision is missing, ask one focused owner question and continue
  unrelated work." — reason: open-issue cycles still use the existing
  lowest-numbered-first breaking in `collect_work_on_candidates.ts`. There is no
  intent reconciliation, no edge pruning, and no owner question yet.
- **missing** — "Persist recovery state and fingerprint the blocker" — reason:
  the hold and the rollup state live in the issue body and the marked
  partial-rollup PR. No fingerprinted recovery record exists, so an unchanged
  blocker is re-scanned (by `gh` calls, not agent runs) on every cycle.
- **missing** — "If a standalone verification task can safely be detached, use
  existing milestone APIs and preserve its dependencies and acceptance
  criteria." — reason: no detach path was added. The partial rollup is the only
  remedy.
- **missing** — "Detect direct and transitive cycles and the absence of an
  eligible next action." — reason: direct and transitive deployment and
  cross-milestone cycles are detected
  (`worker/deno/tests/milestone_deadlock_test.ts`). There is no general "no
  eligible next action" detector.

## Test Plan

- `worker/deno/tests/deployment_prerequisites_test.ts` (new, 7 tests): both
  phrasings are parsed, sorted and de-duplicated. Code spans and fences are
  ignored. Neither the plain `Depends on #5` nor the cross-repo form is read as
  a deployment prerequisite, and `extractDependencyReferences` does not misread
  `Depends on deployment of #5`. A hostile 50,000-space input returns `[]`.
- `worker/deno/tests/deployment_prerequisite_gate_test.ts` (new, 11 tests,
  driving the real `isDependencyBlocked`):
  - Held: a same-milestone closed prerequisite whose code has not landed, with
    the literal blocker and literal `describeDependencyBlockers` text.
  - Released (positive controls): the same fixture with the landed lookup true;
    with only a plain `Depends on #10`; with the milestone closed; and with no
    milestone.
  - Also held: an open prerequisite; a rejected open-milestone lookup; a
    throwing state lookup; a rejected landed lookup.
  - Without a scope, a closed prerequisite is satisfied.
  - The open-milestone lookup is skipped for an open prerequisite.
- `worker/deno/tests/milestone_deadlock_test.ts`:
  - New: the same-milestone deployment cycle (blocking `[20]`), with a
    `dependsOn` control returning `[]`. A transitive cycle through another
    milestone (blocking `[31, 32]`).
  - New, acyclic (no deadlock): a prerequisite with no milestone; another
    milestone with no back-edge; a landed prerequisite; a closed milestone.
  - Edited: the four existing whole-object expectations gain
    `kind: "cross-milestone"`. This adds a field to the shape. Every old
    assertion on milestone, held issue, dependency and blocking issues is
    unchanged, so the cross-milestone behaviour is still pinned.
- `worker/deno/tests/milestone_deadlock_rollup_test.ts`:
  - New: `buildMilestoneDependencyGraph` reads `requiresDeploymentOf` and
    resolves #10 through the closed listing.
  - New: `raiseDeadlockPartialRollups` raises exactly one partial rollup for a
    same-milestone deployment deadlock, and its warning names the repo and
    `requires deployment of #10`.
  - New: a second scan, with the marked PR already open, creates nothing.
    Neither scan issues `issue close` or `issue edit` for V, so the verification
    issue stays open.
  - The `openIssue` helper gains an optional milestone argument, defaulting to
    its old value.
- Wider regression runs:
  - The dependency-gate consumers (`cross_milestone_dependency_gate`,
    `find_oldest_issue_dependency_deadlock`,
    `dependency_blocked_top_priority_parks_nothing_2563`,
    `collect_label_candidates`, `collect_low_priority_candidates`,
    `cross_repo_dependency_gate`, `dependency_code_span_regression`,
    `diagnose_repo`, `held_issue_gate_comment`, `idle_decision_census` and
    `issue_fetcher_sub_issues` tests): 283 passed.
  - `milestone_completion_test.ts`, `milestone_partial_rollup_test.ts` and
    `milestone_completion_cache_test.ts`: 214 passed.
  - The prompt and doc tests that read the edited files: passed.
- `./quality.sh < /dev/null` was run on commit `b4ada8d11`:
  `Result: PASSED (with skipped checks)`. The only skips were config integration
  and checkov. The earlier run, on `4c5b65032`, failed on an unclosed mermaid
  fence and an unclaimed sweep module; both were fixed in `b4ada8d11`. After
  that run, only the citation-only doc sentence edit was made, and markdownlint
  passed on it (`0 issues`).
