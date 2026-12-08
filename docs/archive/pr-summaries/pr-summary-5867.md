# PR Summary — Issue #5867

## Summary

PR #5852 was escalated as a branch the worker "can never update". In fact its
Issue #5691 delivered-fix trial merge hit an ordinary content conflict in
`SECURITY.md`, and GitHub showed the same: the PR was `CONFLICTING` and carried
`merge-conflict`. The branch-update loop counted a conflicting trial as a failed
update, so three cycles filed the escalation.

A conflicting trial is now handled as a conflict. The update details record
status `conflict`, one warning names the hand-off to the merge-conflict pass,
`conflictCount` counts it, and it never adds to the failure streak. It also
clears any failure streak an earlier cycle recorded for the branch, so a branch
escalated under the old rule is no longer counted or suppressed. Every other
held trial (a delivered-fix finding, an unverified guard, a failed setup) still
counts as a failure. Closes #5867.

## Spec

### Intent and Rationale

- A conflict needs the merge-conflict pass (Issue #84), not a human. Counting it
  as a failure sent an ordinary conflict to an escalation issue that says
  nothing the worker does can clear it.
- `trialMergeDeliveredFixCheck` (`worker/deno/lib/git_pull.ts`) already told a
  conflict apart internally (`outcome === "conflicted"`). It now exposes that as
  `conflicted: true`, so the caller does not have to parse error text.

### Essential Design Decisions

- A conflicting trial goes through the same reporting path as a conflict from
  the update itself: `shouldWarnPrConflictOnce`, `conflictCount` and status
  `conflict`. The PR is still held for the cycle and no refresh is requested.
- The streak is cleared on the conflict path, following the rule that a record
  written on a failure path is cleared when a later run finds the failure gone.
  This uses the same `clearPrBranchUpdateFailure` call as the success path.
- A branch that is already escalated stays suppressed until its next periodic
  re-probe (every 10 cycles, Issue #335). That re-probe now reaches the conflict
  path and clears the streak.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@2c303a92d46e — since
  2026-12-08T11:55:38Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The one listed commit
  (#5866, Batch API decision) touches only the Batch API section of
  `docs/INTERNALS.md`, not the branch-update text.
- PR #5852 is now closed. At run time `gh pr view 5852` showed
  `mergeable: CONFLICTING` and the label `merge-conflict`, confirming the
  merge-conflict pass had already picked it up.

## Evidence

Backend-only change, with no UI files.

```mermaid
flowchart LR
    T[Trial merge refused] --> C{conflicted?}
    C -- yes --> K[status conflict, warn once,<br/>clear streak, hand to merge-conflict pass]
    C -- contended --> I[INFO, contended]
    C -- no --> F[status failed, warn,<br/>count toward failure streak]
```

## Test Plan

- `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts`:
  - `Issue #5867: an overlapping behind PR whose trial merge conflicts is handed
    to the merge-conflict pass, never escalated as a failure`
    (new). Over three cycles at the failure threshold of 3, it checks:
    - status is `conflict` and the message quotes the `SECURITY.md` conflict;
    - `conflictCount` is 1 and `failedCount` is 0;
    - no streak is recorded, no `gh` call is made, and the branch and lock are
      untouched;
    - only one hand-off warning is emitted.
  - `Issue #5867: a conflicting trial merge clears a failure streak an earlier
    cycle recorded for the branch`
    (new). It seeds a real count-2 streak with `recordPrBranchUpdateFailure` and
    first asserts the streak is present. After the conflicting run, it asserts
    the streak is gone.
  - This second test was observed **failing** before the `pr_branch_update.ts`
    change (the seeded `{ count: 2, … }` streak survived) and passing after it.
    The first test was written by the interrupted earlier run, which left no red
    run on record.
- `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` (edited, two added
  assertions only, nothing removed):
  - the conflicting-merge test now also asserts `conflicted === true`;
  - the delivered-fix-finding test asserts `conflicted` is absent.
- Ran `deno task test:unit` over every `tests/pr_branch_update*_test.ts` file
  plus `tests/trial_merge_delivered_fix_5691_test.ts`: 171 passed, 0 failed.
- Ran `./quality.sh < /dev/null` on head `e1cbc14fda`:
  - every stage passed (deno tests, lint, type check, fmt, semgrep, gitleaks,
    markdownlint, mermaid) except **completeness checks**;
  - that stage printed only `error: Test failed` after its type-check lines,
    with no failing test named;
  - `deno task check:manifests < /dev/null` run on its own on the same head
    passed (851 passed, 0 failed).
  - The cause of the in-gate failure was not identified. The diff adds no
    module, `VIBE_` name, prompt or suite for that stage to register. The worker
    re-runs the gate before raising the PR.
- No base-branch test assertion was removed.

Not done or not checked: the in-gate completeness failure is unexplained (see
above). No reviewer sub-agents were dispatched, because the issue states no
acceptance criteria.
