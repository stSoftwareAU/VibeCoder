## Summary

A run that reports itself blocked on a dependency it was already deferred on is
now a **dependency loop**, labelled `needs-human` with an explanation. It is no
longer misread as an `interrupted` run, retried at once and reported to the
health board as a host failure. A deferral whose `Depends on` line never reached
the issue body is deferred again, up to three times, because the gate had
nothing to hold it on. Closes #5684.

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
- The owner's rule (stated while this issue was being fixed): a loop in the
  issue dependencies is something the worker must detect and handle by labelling
  the issue `needs-human`. That replaces the repeat-deferral branch of Issue
  #4227 ("never a human") for this one case.

### Essential Design Decisions

- **A repeat is a loop only when the gate could have held.** That means the
  issue body declares the dependency. Otherwise the earlier deferral is retried,
  capped by `MAX_UNRECORDED_DEFERRALS` (3) prior deferrals on that dependency,
  so a body edit that keeps failing cannot buy an agent run on every scan. An
  unreadable body is treated as recorded, which keeps the guard.
- **The hand-off** (`handOffDependencyLoop`) uses `escalateToHuman` with
  `commentFirst` and a per-dependency dedup key. It releases the claim with a
  `no_pr_expected` outcome, so a deliberate hand-off never fires the failure
  callback. A committed run pushes its branch first and names it.
- **Only the fleet's own markers count** (`countFleetDeferralsOnThread`: this
  host, `fleet_pr_authors` siblings and `service_accounts`). The count can now
  park an issue with `needs-human`, and anyone who can comment can paste the
  marker, so an outsider's marker is ignored. A count from the budgeted prompt
  blob (thread unreadable) has no author and never hands off; it keeps the
  retry ladder, as on `main`.
- **If the label cannot be applied**, the run falls back to the old repeat
  handling. In `handle_no_changes` a blocked declaration now skips both wording
  guesses, `detectRunInterrupted` and the described-code-change nudge (a blocked
  answer cites the code it would change), and takes the `failed-once` ladder
  with its cooldown.
- Graph cycles (A→B→A), which `collect_work_on_candidates.ts` breaks by working
  the lowest-numbered member (Issue #4298), are unchanged.

### Undiscoverable Facts

- `detectRunInterrupted`'s `\bnot (?:yet )?(?:finished|complete|done)\b` matches
  the `Not done:` closing line fleet answers routinely end with. This change
  stops it misfiring on blocked declarations only. Other no-changes output
  ending that way can still be read as interrupted.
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
  - Rewritten: a repeat on a recorded dependency is handed off as a loop (no
    deferral, no retry, no close, claim released). The same holds when the
    marker is found only through the full thread (#2936).
  - Restored to `main`'s expectation: a marker found only through the fallback
    blob is retried on the failure ladder, not handed off.
  - New: a marker pasted by a non-fleet commenter is a first deferral and never
    applies `needs-human` (fails with the author check removed); a sibling
    fleet account's marker counts towards the loop.
  - New: an unrecorded earlier deferral is deferred again; at the cap it is
    handed off and says the line never reached the body.
  - New regression: the real #5636 tail, which provably trips
    `detectRunInterrupted`, is never classified `interrupted` when the hand-off
    label fails. This test fails with the `handle_no_changes_phase.ts` change
    reverted.
- `tests/declared_handoff_phase_3088_test.ts`: the committed-path repeat is
  handed off as a loop and names the pushed branch.
