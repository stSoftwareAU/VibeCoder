## Summary

The worker no longer opens a rollup pull request that changes 0 files while a
milestone has an open child. `restoreClosedMilestoneRoute`
(`worker/deno/lib/milestone_route_restore.ts`) now decides "nothing new to
carry" the same way whether or not a child is open: the branch is not ahead, the
compare lists no changed files, or the branch head is still the head a merged
rollup landed.

With nothing to carry, a milestone with no open work stays `left-closed` as
before. One with an open child returns `merge-via-gate` when the caller has a
child pull request to land, and `waiting` otherwise. A rollup that carries work
is opened as before.

Closes #6310.

## Spec

### Intent and Rationale

- An open child issue means there is work to do, not that the branch holds any
  of it, so it is no reason to open a rollup
- The existing not-ahead path already lands the child first and opens the rollup
  afterwards, so this change reuses it and adds no new outcome

### Essential Design Decisions

- `fileCount` is `null` when the compare omits `files`; that is not read as
  empty, so a rollup is still opened
- The branch head is read only when the compare has not already answered. With
  an open child, an unreadable head is now `failed` and retried next scan, as it
  already was with no open child
- A sync pull request is skipped while the route is `waiting`. On a milestone
  branch whose rules refuse a direct push, the branch stays behind the default
  branch until a child lands. The issue names this effect; it was already so for
  a not-ahead branch
- `openRollupForLandedChild` is unchanged: after a child lands it checks only
  that the branch is ahead. A child that adds no file change against the default
  branch would still get one empty rollup

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@69cd7f90df54 — since
  2026-12-28T18:52:51Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**
- The overlapping commit, `404cf0ff93f0` (#6441), changes the rollup body and
  other sections of `docs/workflows/milestones.md`, not this decision
- The two names the record marks as not checked are `git_pull.ts`, which it
  lists as untouched under its full path `worker/deno/lib/git_pull.ts`, and
  `children.value.length`, which is an expression and not a file

## Evidence

Backend change with no visual surface.

```mermaid
flowchart TD
    A[Rollup merged, milestone open] --> B{Anything new to carry?}
    B -- yes --> C[Open a fresh rollup]
    B -- no --> D{Open child?}
    D -- no --> E[left-closed]
    D -- yes --> F{Child PR to land?}
    F -- yes --> G[merge-via-gate: land the child, then open the rollup]
    F -- no --> H[waiting: no rollup, no sync PR]
```

- Before the `lib` change, 8 of the 30 tests in
  `worker/deno/tests/milestone_route_restore_test.ts` failed. The open-child
  cases returned `created` where `waiting` or `merge-via-gate` was expected, and
  the sync case opened a pull request
- After it, all 30 pass

Issues cited in the changed code, tests and docs:

- #6310: this issue
- #4175: A milestone whose rollup merged while children are open holds every PR
  on it for a human
- #4514: After a milestone rollup is squash-merged, the worker opens a second
  rollup from the same head

## Test Plan

New tests in `worker/deno/tests/milestone_route_restore_test.ts`:

- unchanged head with an open child: `waiting`, or `merge-via-gate` with a child
  pull request to land
- moved head, `ahead_by` 487 and `files: []` with an open child: `waiting`, or
  `merge-via-gate`; no rollup is opened in either
- moved head with a real file diff and an open child: a rollup is opened and its
  body names the open work
- moved head with `files` omitted and an open child: a rollup is opened
- moved head with `files: []` and no open child: `left-closed`
- unreadable branch head with an open child: `failed`, no rollup
- through `enableAutoMerge`: one rollup is opened, and the child's work is
  already on the milestone branch when it is
- through `syncMilestoneBranchWithDefault`: no sync pull request and no rollup

These tests assert the returned result and the pull requests the fake GitHub
holds afterwards, not which `gh` calls were made or in what order.

Existing tests edited:

- "a squash-merged rollup with an unchanged head still opens a rollup while a
  child is open (Issue #4514)" pinned the behaviour this issue changes. The
  issue says: "Its expectation becomes `waiting`, and the body assertion moves
  to the real-file-diff case above." Both are done
- "a closed-route milestone with an open child gets a restored route and its
  held PR is armed (Issue #4175)": its fake now answers the branch-head read,
  with a head that moved. No assertion changed
- "no sync PR is opened into a not-ahead route with an open child (Issue #4175)"
  now shares its body with the new sync case. It still checks that no pull
  request is opened, now from the fake's opened pull requests instead of its
  call log, and it also checks the new wording

Results:

- `deno fmt --check`, `deno lint` and `deno task check`: passed
- `milestone_route_restore`, `milestone_head_merged`, `milestone_children_gate`
  and `orphaned_rollup` tests: 99 passed, 0 failed
- `pr_auto_merge*`, `git_pull*` and `milestone_sync*` tests, run one file at a
  time: all passed. `worker/deno/tests/milestone_sync_gate_repair_test.ts` takes
  1m48s on this host, the same as on unmodified `origin/main`
- `./quality.sh`: **did not finish**. It was stopped at a 900s limit in its Deno
  test stage. Every stage before that passed, apart from config integration and
  checkov, which it skipped
- The parallel unit suite run alone was stopped at 420s, with no failure in its
  log up to that point

<!-- vibe-quality-gate-skipped reason="run budget: ./quality.sh was stopped at 900s in its Deno test stage on a loaded host, and the time left could not cover another run" -->

Not checked: a full unit-suite pass on this head, and the worker logs from the
original incident.
