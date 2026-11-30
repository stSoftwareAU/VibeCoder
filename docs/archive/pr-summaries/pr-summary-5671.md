## Summary

A PR that is both conflicting and `CHANGES_REQUESTED` now gets the babysitter's
review repair instead of a conflict-only one. The review repair already merges
the base before the session, so the conflict resolution and the review fix reach
GitHub in one push. Before this change, `reason()` returned `merge conflict`
first, so a sent-back PR got a merge-only push and the change request waited
behind it (NEAT-AI-core#824, #825). The conflict-only repair still runs for such
a PR once its review incident is paused at its attempt cap, so the PR is not
left conflicting. Closes #5671.

## Spec

### Intent and Rationale

- The issue's proposed fix, applied as written: `reason()` returns
  `requested review changes` for `CONFLICTING` + `CHANGES_REQUESTED`. No new
  check, gate or prompt rule.
- The paused-incident fallback lives in one helper, `chooseRepair()` in
  `worker/deno/commands/fleet_pr_babysitter.ts`. Both the scan (`pass()`) and
  `fix()` call it, so the two always agree on which repair a PR gets.

### Essential Design Decisions

- "Paused at its attempt cap" means the review incident's retry record carries
  `escalation` and is not eligible on the current head, which is the state the
  handoff marker leaves. A review incident that is only cooling down between
  attempts does **not** fall back. A fallback there would bring back the
  merge-only push this issue removes.
- A conflicting PR with failed CI and no change request still gets the conflict
  repair. The order of the failed-CI check is unchanged.
- When the fallback conflict repair pushes, the head moves. The review incident
  becomes eligible again on the new head, as it does for any head change, and
  keeps its attempt history and its changed-diagnosis prompt.

### Undiscoverable Facts

- The evidence is the review-fleet-prs learning round of 2026-11-30: three
  `check="merge conflict"` pushes on NEAT-AI-core#824 and #825 that left every
  finding unfixed.

## Evidence

Backend-only change. No UI file is touched.

```mermaid
flowchart TD
    A[PR CONFLICTING] --> B{reviewDecision CHANGES_REQUESTED?}
    B -- no --> C[conflict-only repair]
    B -- yes --> D{review incident paused at cap on this head?}
    D -- no, eligible --> E[review repair: base merge + findings, one push]
    D -- no, cooling down --> F[deferred: wait for cooldown]
    D -- yes --> C
```

## Test Plan

- New `worker/deno/tests/babysitter_conflict_review_5671_test.ts`. It drives the
  real `fix()` through `worker/deno/tests/support/babysitter_harness.ts`, and
  the real `pass()` through its `gh`/`stateDir`/`repair` seams:
  - `a conflicting PR with a change request gets one review repair that merges the base (Issue #5671)`
    checks that one session runs, the base is merged once, the review prompt
    carries the merged-base note and no conflict-only scope, and there is one
    push. It failed on the unfixed code: the prompt was the conflict-only "Fix
    merge conflict on PR #1…".
  - `a paused review incident still gets the conflict repair (Issue #5671)`
    checks that the conflict-only prompt is used, the review record keeps its
    escalation, and a separate `merge conflict` record exists. It passes on the
    base too, because the base already chose the conflict repair. It guards the
    fallback.
  - `a paused review incident on a mergeable PR is not repaired (Issue #5671)`
    is the negative control for the fallback: no session and no push.
  - `a cooling-down review incident gets no merge-only fallback (Issue #5671)`
    checks that there is no session and no push. It failed on the unfixed code,
    which ran a merge-only session.
  - `pass queues the conflict repair for a paused review incident, not for a cooling one (Issue #5671)`
    checks that the scan queues the paused case and not the cooling one. It
    failed on the unfixed code.
- `worker/deno/tests/fleet_pr_babysitter_test.ts::babysitter selects only conflicts and failed CI`
  keeps every existing assertion. It adds three: conflicting +
  `CHANGES_REQUESTED` gives `requested review changes`; conflicting + `APPROVED`
  gives `merge conflict`; conflicting + failed CI gives `merge conflict`. The
  first failed on the unfixed code. No existing assertion was removed.
- The targeted run passed: `deno task test:unit` on
  `fleet_pr_babysitter_test.ts`, `babysitter_conflict_review_5671_test.ts`,
  `babysitter_fix_orchestration_test.ts`,
  `fleet_pr_babysitter_pass_4658_test.ts` and
  `fleet_pr_babysitter_single_push_test.ts` gave 223 passed, 0 failed.
- The full gate passed on `6e23ef0de`: `./quality.sh < /dev/null` gave
  `Result: PASSED (with skipped checks)`. Config integration and checkov were
  skipped because neither is configured in this container.
- The docs check passed: `docs/workflows/fleet-pr-babysitter.md` now describes
  the new choice and the paused-incident fallback, and markdownlint passed.
- Not done or not checked: the issue's `log.jsonl` verification needs live fleet
  traffic after the merge, so it was not run here. Nothing else.
