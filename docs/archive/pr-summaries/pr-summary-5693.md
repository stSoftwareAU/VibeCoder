# PR Summary — Issue #5693

## Summary

PRs #5934 and #6089 (already on main) made the gated direct merge recheck its
base, tied approvals to the gated head and stopped native `--auto` on a
default branch whose required checks are not strict. This PR closes the paths
that were still open. Closes #5693

- **A standing change request holds every worker direct merge**, whatever the
  base (`worker/deno/lib/direct_merge.ts`). It covered default branches only.
- **A base known protected only from a policy refusal** (Issue #1763) now routes
  like any other protected base in `enableAutoMerge`
  (`worker/deno/lib/pr_auto_merge.ts`): held or gated unless it is strict,
  queued or `milestone/**`.
- **A PR whose base cannot be read is held** rather than armed blind.
- **A PR that is already armed** by a fleet account on a base that needs the
  gated merge is disarmed and sent down the normal route
  (`disarmStaleArming`). GitHub carries an arming across a retarget, and both
  sweeps used to skip armed PRs.
- **The reviewer's Dependabot upkeep** calls `enableAutoMerge` instead of a
  blind `gh pr merge --auto`.
- `docs/MERGE.md` lists the paths checked and the limits that remain.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head, not the base. Where GitHub does not
  enforce an up-to-date head, the worker's own final recheck is the only
  freshness guard, so every such path now goes through it.
- No gate was added: each path reuses `enableAutoMerge` and `directMergePr`.

### Essential Design Decisions

- Issue #1763's "auto-merge armed instead" outcome is narrowed to bases known to
  be strict, queued or `milestone/**`. Its "do not repeat a refused merge" rule
  stands: a PR GitHub reports `BLOCKED` is not attempted again.
- A policy-inferred default branch still needs the outside approval of Issue
  #1082, because a refusal does not prove that required checks exist.
- Only a fleet-made arming is removed. A person's, or a consuming repository's
  workflow's, is that owner's decision and stays.
- An owner's emergency merge stays distinct: merging by hand or dismissing the
  review. The worker has no override.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@2d0dfa7046b2 — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable (PRs #5934 and #6089
  delivered the earlier parts).
- `gh` 2.108.0 prints "the base branch policy prohibits the merge" when
  `mergeStateStatus` is `BLOCKED` (`pkg/cmd/pr/merge/merge.go`,
  `blockedReason`), which is why that state is read first.

## Evidence

Backend change; no UI file touched.

```mermaid
flowchart TD
    A[Open PR on a base] --> U{Base readable?}
    U -- no --> H0[Held: base-unreadable]
    U -- yes --> M{"Strict, merge queue<br/>or milestone/**?"}
    M -- yes --> N["gh pr merge --auto"]
    M -- no --> Z["Fleet arming removed, if any"]
    Z --> R{"Gate: green, settled, level?"}
    R -- no --> X[Deferred]
    R -- yes --> C{Change request standing?}
    C -- yes --> H1[Held: changes_requested]
    C -- unreadable --> F[Refused, fail closed]
    C -- no --> W{Base recheck}
    W -- behind --> X
    W -- level --> P["gh pr merge --match-head-commit"]
```

Issue numbers cited:

- #5693: Verify exact merge-result freshness across direct, auto-merge and
  milestone delivery paths.
- #1082, #1763, #2623 and #4375 are cited from existing code and doc text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace direct merge, GitHub auto-merge, milestone rollup, sync/repair
  and retry paths. Verify required quality and review evidence corresponds to the
  proposed merge result against current target; if already enforced, document
  proof and pin regression tests rather than duplicate gates. — evidence:
  `docs/MERGE.md` (Merge-result freshness),
  `worker/deno/tests/merge_result_freshness_5693_test.ts`,
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts` — reviewer: met
- **met** — On material head/base changes invalidate stale relevant evidence and
  revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/direct_merge.ts`,
  `worker/deno/lib/pr_auto_merge.ts`,
  `worker/deno/tests/stale_arming_5693_test.ts` — reviewer: partial — reason:
  the reviewer read the sweep's `needs-human` skip as leaving a stale fleet
  arming in place. The live listing carries no labels (`OPEN_PR_LIST_FIELDS`,
  `toOpenPrEntry`), so that skip does not fire and those PRs reach the base
  check, which disarms them. That finding was answered by reading the code, not
  reviewed again. What is left is GitHub's or the owner's and is listed below
- **met** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts`,
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` — reviewer:
  met
- **met** — Keep sync-back inexpensive: no full CI for each unchanged sync, no
  redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations) —
  reviewer: met
- **met** — Owner comment, 20 Dec: stale approval must not permit an ordinary
  worker direct merge after a current-head blocking review, even on an
  unprotected branch; distinguish explicitly authorised owner emergency merges;
  no new approval gate or duplicate mechanism. — evidence:
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts` — reviewer:
  met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: an unreadable merge queue let a fleet
  arming be removed — evidence: `worker/deno/lib/pr_auto_merge.ts` — reason:
  fixed in this diff (logged, and the arming is kept)
- **violation** — A Code Change Owes a Docs Change: two routing comments and a
  test header described the old behaviour — evidence:
  `worker/deno/lib/pr_maintenance.ts`,
  `worker/deno/tests/auto_merge_sweep_keeps_armed_test.ts` — reason: fixed in
  this diff
- **violation** — Worker failure causes: the reviewer's gate matched message text
  to decide what to retry — evidence:
  `.claude/skills/review-fleet-prs/scripts/gate.ts` — reason: fixed in this diff
  (`MergeStateUnreadableError`, carried as `unreadable`)
- **violation** — A failure-reason test asserts the cause: four assertions
  checked only the wrapper's text — evidence:
  `worker/deno/tests/stale_arming_5693_test.ts`,
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts` — reason: fixed in this
  diff
- **clean** — merge logic, head pin, redaction, fleet-only disarm, dummy and
  "how" tests, edited expectations, Australian English. The last pass did not
  read the Dependabot tests; the pass before it did. The fixes to the first two
  entries were made after the last review and were not reviewed again.

## Test Plan

Rule owners and their callers:

- Merge routing: `enableAutoMerge`. Callers moved to it: the reviewer's
  Dependabot upkeep (`landDependabotPr`). Unchanged callers: the worker's sweep,
  the `ensure-auto-merge-on-open-prs` command and the PR-raising paths.
- Whether a base needs the gated merge: `needsGatedMerge`, used by the routing
  and by `disarmStaleArming`.
- Change-request hold: `outstandingChangeRequests`, read in `directMergePr` for
  every base.

Guards kept on the Dependabot path: once-per-head updates, failure memory for a
refused merge, and the reviewer's approval at the head. Holds and unreadable
answers are retried and never enter failure memory.

Tests (under `worker/deno/tests/`):

- `worker/deno/tests/stale_arming_5693_test.ts` (new): who and what is disarmed,
  through the command's sweep and the worker's live sweep.
- `worker/deno/tests/stale_approval_changes_requested_5693_test.ts`: the hold on
  `milestone/x` and `release/1`.
- `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`: the
  policy-inferred route end to end.
- `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: arming, direct merge,
  behind, held, unreadable and refused outcomes.
- Red first, on the unfixed code: 4 change-request cases, 4 policy-inferred
  cases, 19 unreadable-base and option cases, 5 Dependabot routing cases, 2
  transient-read cases, and 7 stale-arming cases failed.
  The live-sweep case failed before its wiring too. That run stopped at the
  behind PR, so its change-request variant was not seen red.

Edited expectations:

- `worker/deno/tests/pr_auto_merge_test.ts`, the Issue #1763 test: a PR on a
  policy-inferred base was `Enabled` and is now `Deferred`, then
  `MergedDirectly` once GitHub reports it `CLEAN`. The arming it used to assert
  is still covered for a strict and a `milestone/**` base. Its lookup and call
  counts are removed as "how" assertions.
- `worker/deno/tests/default_branch_approval_test.ts`: "a non-default base never
  consults the review policy" is now "a non-default base needs no approval". The
  zero-review-reads count contradicts the owner's comment; the merge assertion
  stays.
- `worker/deno/tests/stale_approval_changes_requested_5693_test.ts`: "re-read
  after the gate" is now "read after the gate", following the message.
- `worker/deno/tests/review_fleet_prs_upkeep_failure_2891_test.ts`: the failure
  line carries `enableAutoMerge`'s wording and still asserts the cause.
- Fixture-only edits, no assertion changed: eight tests in
  `pr_auto_merge_test.ts` declare a readable strict base, and
  `direct_merge_test.ts`, `merge_gate_fail_closed_test.ts`,
  `merge_head_pin_test.ts`, `merge_method_arming_test.ts`,
  `merge_result_freshness_5693_test.ts`, `milestone_merge_behaviour_test.ts`,
  `milestone_route_restore_test.ts` and `sync_points_test.ts` answer the review
  read with an empty list.

Checks:

- `./quality.sh` ran once, on the commit before the live-sweep fix, and hit a
  15-minute limit. The 18 checks that reported had passed and two were skipped;
  the rest did not finish, so **the gate has not passed on this revision**. CI
  runs it.
- Targeted unit runs passed: 1537 tests across 91 files before the live-sweep
  fix, then 337, then 160 on the files the last fixes touched. `deno fmt`,
  `deno lint` and `deno check` are clean on the changed files.

Residual limits, all in `docs/MERGE.md` unless marked:

- GitHub's merge API takes no expected base, so one round trip stays open on a
  gated merge. A bypass actor is not held by branch protection.
- An arming made outside the fleet stays on a non-strict base.
- `milestone/**` children can land behind their branch; the rollup validates the
  combined result (Issue #2623).
- Native `--auto` bases read no reviews: GitHub decides there.
- Owner step: use strict required checks or a merge queue on each default branch
  to close the first two.
- Not in the doc: the reviewer's `--watch` mode keeps its base answers for the
  life of the process.

Found, not changed: because the live listing carries no labels, the sweep's
`needs-human` skip never fires, so such a PR can still be updated or merged. It
predates this PR and is separate work.

Not done: no live GitHub merge was performed. The full gate did not finish.
