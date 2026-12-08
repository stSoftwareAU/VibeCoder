## Summary

A finished blocked declaration is no longer misread as an `interrupted` run,
retried at once and reported to the health board as a host failure. A repeat
on a dependency the issue was already deferred on keeps `main`'s contract: it
is not deferred again, and takes the `failed-once` ladder with its cooldown,
never `needs-human` (Issue #4227). A deferral whose `Depends on` line never
reached the issue body is deferred again, up to three times, because the gate
had nothing to hold it on. Closes #5684.

## Spec

### Intent and Rationale

- GRQ-AutoTrader#5636 looped on Mac-Ultra-M2 and turned its GRQ-health row red.
  The cause was a chain of three faults:
  1. Its first deferral onto `GRQ-AutoTraderBackTesting#408` could not write the
     body. The GraphQL quota was exhausted, so only the `blocked` label landed,
     and that label gates nothing.
  2. The next scan claimed the issue again. Its run gave the same finished
     blocked answer, and the loop guard refused to defer again.
  3. `detectRunInterrupted` matched the answer's closing `Not done:` line and
     classified the run `interrupted`.
- Issue #5684 asks that a finished blocked declaration is never treated as
  interrupted, and offers "deferring again while the dependency is verifiably
  open, or the `failed-once` ladder with its cooldown". This change does both:
  it re-defers when the earlier deferral never reached the gate, and otherwise
  takes the ladder.

### Essential Design Decisions

- **A repeat is re-deferred only when the gate could not have held.** That
  means the issue body does not declare the dependency. The re-deferral is
  capped by `MAX_UNRECORDED_DEFERRALS` (3) prior deferrals on that dependency,
  so a body edit that keeps failing cannot buy an agent run on every scan. An
  unreadable body is treated as recorded, which keeps the guard.
- **Any other repeat keeps the Issue #4227 contract**: the committed path
  retries the issue as not finished, and the no-changes path takes the failure
  ladder. Nothing on this path applies `needs-human`; the design principle
  that an approved issue is never handed back stands unchanged.
- **Only the fleet's own markers count** (`countFleetDeferralsOnThread`: this
  host, `fleet_pr_authors` siblings and `service_accounts`). Anyone who can
  comment can paste the marker, so an outsider's marker is ignored and cannot
  stop a legitimate deferral. When the thread cannot be read, the budgeted
  prompt blob is the fallback, as on `main`.
- **In `handle_no_changes` a blocked declaration skips both wording guesses**,
  `detectRunInterrupted` and the described-code-change nudge (a blocked answer
  cites the code it would change), and takes the `failed-once` ladder with its
  cooldown. It also never takes the analysis-only close (#4298) in that ladder:
  a blocked answer is work on hold, not an analysis, so an analysis-only issue
  stays open.
- Graph cycles (A→B→A), which `collect_work_on_candidates.ts` breaks by working
  the lowest-numbered member (Issue #4298), are unchanged.

### Undiscoverable Facts

- `detectRunInterrupted`'s `\bnot (?:yet )?(?:finished|complete|done)\b` matches
  the `Not done:` closing line fleet answers routinely end with. This change
  stops it misfiring on blocked declarations only. Other no-changes output
  ending that way can still be read as interrupted (filed as #5707).
- A separate run (20:25Z, another host) recorded the deferral of #5636 as
  `Depends on #6930`, a number the answer mentioned only as "hold, as for
  #6930", although its declaration line named BackTesting#408. The
  dependency-selection logic in `detectBlockedOutcome` is not changed here.

## Evidence

Backend-only change; there is no UI. Evidence comes from the field run and the
tests below.

- Field run: GRQ-AutoTrader#5636, run `vibe-mx3ncl7q-396fa4`, 2026-11-30
  20:13–20:15Z. The transcript ends `subtype: success` after 2 turns. The worker
  log shows `recorded=label` on the 18:24Z deferral
  (`GraphQL primary
  quota exhausted`), then
  `Blocked on a dependency already deferred once` followed by
  `Claude run interrupted before completing`.
- Manual sections read: `docs/workflows/issue-processing.md` (blocked deferral,
  declared hand-off) and `DESIGN-PRINCIPLES.md` (blocked deferral). Both are
  updated, including the flowchart.

## Test Plan

- `tests/handle_no_changes_blocked_deferral_test.ts`
  - Unchanged in meaning from `main`: a repeat on a recorded dependency is
    retried on the failure ladder, never deferred again, never closed and never
    `needs-human`. The same holds when the marker is found only through the
    full thread (#2936) or only through the fallback blob. The fixtures now
    give the body the `Depends on` line, so the earlier deferral reached the
    gate.
  - New: a marker pasted by a non-fleet commenter is a first deferral and never
    applies `needs-human`; a sibling fleet account's marker counts as a repeat.
  - New: an unrecorded earlier deferral is deferred again; at the cap it takes
    the failure ladder.
  - New regression: the real #5636 tail, which provably trips
    `detectRunInterrupted`, is never classified `interrupted`. This test fails
    with the `handle_no_changes_phase.ts` change reverted.
  - New: a blocked repeat on an `<!-- analysis-only -->` issue is retried
    (`no_changes`, one not-finished comment) and never closed. It failed
    before the fix (`early_exit`, `analysis_only_completed`).
  - New: a blocked repeat whose answer names a file to change (asserted as a
    described code change) gets one `## Not finished — retrying` comment and
    no `## Retry: make the code change`. It fails with the `!blocked` guard on
    the nudge removed.
- `tests/declared_handoff_phase_3088_test.ts`: the committed-path repeat is
  retried as not finished, never a human, as on `main`; its fixture body now
  declares the dependency.

### Changed expectations in existing tests

Four existing tests keep `main`'s assertions but now use a body that declares
the dependency: `declared_handoff_phase_3088_test.ts` (e), and the ordinary
repeat, #2936 full-thread and fallback-blob tests in
`handle_no_changes_blocked_deferral_test.ts`. With `main`'s fixture (a body
without the `Depends on` line plus one prior fleet deferral) the expected
behaviour changes from a retry to a second deferral, because the earlier
deferral never reached the gate. The requirement is #5684's Expected section:
"Options include deferring again while the dependency is verifiably open, or
the `failed-once` ladder with its cooldown." That old input is now covered
by the new test "a deferral whose dependency never reached the body is deferred
again", and its cap by "unrecorded deferrals stop at the cap and take the
failure ladder". No behaviour assertion is removed: the retry, no
`needs-human`, no second deferral and no close assertions all still run, on
the recorded-body input where the repeat contract still applies.
