# PR Summary — Issue #5720

## Summary

The merge-conflict stall watchdog now honours the same review hold the drain
consults (Issue #5697). Before this change, the drain skipped a conflicting PR
as `open-change-request` and recorded nothing. The watchdog then saw a quiet PR,
reported a stall after `CONFLICT_OWNER_CHECK_HOURS` (2 hours), and its takeover
pushed the merge-only commit over the unanswered change request.
`scanConflictQueueStalls` now calls `readConflictReviewHold` for a stall whose
live listing reports `CHANGES_REQUESTED`. A held PR is neither reported nor
taken over. The hold is honoured for at most `CONFLICT_REVIEW_HOLD_MAX_HOURS`
(24 hours) of stall, so a held PR is never left conflicting indefinitely. Closes
#5720.

## Spec

### Intent and Rationale

- The issue offered two options: document the 2-hour takeover as the intended
  backstop, or give the watchdog the drain's hold. This PR takes the second. The
  2-hour takeover is the very outcome #5697 removed from the drain, and keeping
  it in the watchdog would only postpone that outcome.
- The hold is gated on the same signal the drain uses: GitHub's `reviewDecision`
  is `CHANGES_REQUESTED`. The watchdog reads it from its existing live label
  listing (`STALL_PR_FIELDS` now includes `reviewDecision`). A PR with no change
  request therefore costs no extra reads.

### Essential Design Decisions

- One owner for the hold: the watchdog calls `readConflictReviewHold`, not a
  copy of it. `run_core_production_deps.ts` builds the hold's deps once
  (`conflictReviewHoldDeps`) and passes them to both the drain and the watchdog.
  The existing fallbacks therefore apply unchanged: a review left on an older
  head, a review the feedback scan does not action, a babysitter hand-off at the
  head, and `needs-human`.
- `ConflictStallScanOptions.reviewHold` is required, not optional, for the
  reason given on the drain's `reviewHold`: a guard that can be left out by
  omission is off in production.
- The 24-hour bound is my assumption: the issue said only to "consider a longer
  bound". It is measured from the stall clock's start (the latest of the label,
  a trusted stand-down, a trusted attempt or the last head change). Past it, the
  hold is not consulted and the takeover runs as before. The drain keeps no
  bound of its own, so the watchdog's bound is the backstop.
- A hold read that throws keeps the PR held for that pass and logs a warning
  naming the error. This errs against pushing over a change request. The 24-hour
  bound still guarantees progress.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7d7bd2e802b5 — since
  2026-12-01T23:18:24Z (issue opened) — 13 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `conflict_takeover.ts` is named without
  a directory and is not a file at the root of main, so it was not checked;
  `conflict_takeover_resolvers.ts` is named without a directory and is not a
  file at the root of main, so it was not checked. Classification:
  **actionable**.
  - `d8de478209a0` (#5719) delivered the drain hold this issue builds on.
  - The other 12 commits change unrelated parts of
    `run_core_production_deps.ts`.
  - On `main`, `worker/deno/lib/conflict_takeover.ts` and
    `conflict_takeover_resolvers.ts` still contain no reference to
    `reviewDecision`, `changesRequested` or `CHANGES_REQUESTED` (`grep`). This
    PR leaves them unchanged, because the hold is decided before the takeover is
    reached.
- The failure scenario was established by reading the code, as the issue says.
  No live case was observed.

## Evidence

Backend-only change: no UI files.

```mermaid
flowchart TD
    A[Labelled, CONFLICTING PR] --> B{detectConflictQueueStall:<br/>quiet for 2 hours?}
    B -- no --> Z[No stall]
    B -- yes --> C{listing reviewDecision ==<br/>CHANGES_REQUESTED and<br/>stall < 24 hours?}
    C -- no --> R[Report stall, run takeover / abandon]
    C -- yes --> H{readConflictReviewHold}
    H -- held --> L[Log: left to review repair<br/>no stall, no push]
    H -- throws --> W[Warn: held this pass]
    H -- not held --> R
```

- `worker/deno/lib/merge_conflict_stall_watchdog.ts`:
  `CONFLICT_REVIEW_HOLD_MAX_HOURS`, the required `reviewHold` option,
  `reviewDecision` parsing, and the hold check in `scanConflictQueueStalls` that
  runs after detection and before the repair.
- `worker/deno/lib/run_core_production_deps.ts`: the shared
  `conflictReviewHoldDeps`, wired into the drain and the watchdog.
- `worker/deno/lib/merge_conflict_review_hold.ts`: doc comments only. Both
  callers are now named.
- `docs/workflows/merge-conflicts.md`: the sections "A sent-back PR waits for
  the review repair", "A label with nothing behind it repairs itself", the
  stall-watchdog bullet and the overview paragraph now describe the hold and its
  24-hour bound.
- Issue numbers cited in the diff:
  - #5697: Merge-conflict drain resolves the conflict but leaves the open change
    request (the drain hold).
  - #5720: this issue.

## Test Plan

Six new tests in `worker/deno/tests/merge_conflict_stall_watchdog_test.ts`, each
named with "(Issue #5720)":

- `scanConflictQueueStalls - a held CHANGES_REQUESTED PR is left to its review repair`:
  no stall is returned, the takeover is not called, and the hold is called once
  with the PR.
- `scanConflictQueueStalls - the same PR is reported and taken over when the hold answers not held`:
  positive control.
- `scanConflictQueueStalls - the hold is not consulted unless GitHub reports CHANGES_REQUESTED`:
  with `APPROVED` or an absent decision, the hold is not called and the takeover
  runs.
- `scanConflictQueueStalls - the hold ends once the PR has stalled for the bound`:
  at 25 hours, the hold is not called and the takeover runs.
- `scanConflictQueueStalls - a throwing hold leaves the PR held for the pass and warns`:
  no takeover, and the warning carries the error text.
- `scanConflictQueueStalls - wired to the real hold, a change request on the live head blocks the takeover`:
  drives the real `readConflictReviewHold` through a fake `gh`. Its control,
  with the review left on an older head, reports the stall and repairs it.

Existing tests: every existing `scanConflictQueueStalls` call site now passes a
`notHeld` hold, because the option is required. No existing assertion was
changed or removed.

Red run: the new tests ran against the unmodified lib with
`deno test --no-check --filter 5720` and gave 1 passed, 5 failed. The held,
throwing and real-hold cases returned the stall instead of `[]`. The not-held
control failed its hold-call count. The bound test failed because
`CONFLICT_REVIEW_HOLD_MAX_HOURS` was undefined. The `APPROVED` control passed,
as expected.

Results on the final head:

- `deno task test:unit tests/merge_conflict_stall_watchdog_test.ts tests/merge_conflict_review_hold_5697_test.ts tests/merge_conflict_drain_review_hold_5697_test.ts tests/merge_conflict_drain_test.ts tests/pr_merge_conflict_scan_test.ts`:
  199 passed, 0 failed.
- `deno fmt --check` (4240 files) and `deno lint` (4202 files): both clean.
- `deno check` on the three changed lib files and the test file: exit 0.
- `./quality.sh`: twice in the container's sequential mode, capped at 900
  seconds and then 1700 seconds. Every stage that finished passed:
  - the pre-checks
  - source targets
  - mermaid
  - markdownlint
  - semgrep
  - gitleaks
  - release-tag ruleset

  Both runs hit their cap inside the full Deno unit-suite stage, so the full
  suite did not complete in this run.

<!-- vibe-quality-gate-skipped reason="./quality.sh full Deno unit-suite stage did not finish within a 1700s cap in the container's sequential mode; every earlier stage passed, and fmt, lint, deno check and the merge-conflict suites were run separately and passed" -->

Not checked: the full unit suite, no live GitHub PR, and no CI run on this head.
