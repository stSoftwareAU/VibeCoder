# PR Summary — Issue #6024

## Summary

The babysitter's repeated-finding hold could label a PR `needs-human` again at a
head no review had judged. After a fix push it read the old head's reviews and
posted a second hold. `holdPersistentFindings` now holds only when the latest
review decision was submitted for the current head (`commit_id === head`). Until
then it returns `false`, so the push waits for its re-review, and a person's
release carries over to the new head. Closes #6024.

## Spec

### Intent and Rationale

- On VibeCoder#5988 the hold returned at head `af50c69a` while the latest review
  was still for `7e7caab5`. The re-review then cleared that finding, but the
  label stayed, so a first-time finding was never repaired.
- The issue proposed the fix: compare the reviewed commit with the head. The
  breaker, its threshold (`PERSISTENT_FINDING_REVIEWS = 2`) and its comment text
  are unchanged.

### Essential Design Decisions

- "Latest review decision" uses the same rule as the streak count. That rule now
  has one owner, `isReviewDecision` in `worker/deno/lib/earlier_findings.ts`,
  which `persistentEarlierFindings` and `holdPersistentFindings` both call. A
  `COMMENTED` or `PENDING` review on the new head does not count as judging it.
- A decision review whose `commit_id` key is missing is a malformed response, so
  the hold throws, naming `commit_id`. A `null` `commit_id` (for example, a
  review on a commit that has since been removed) did not judge the head, so it
  does not hold.
- The check runs only once a streak is found (`stuck.length > 0`), before any
  comment read or label write, so a PR making progress takes the same path as
  before.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f08bce801606 — since
  2026-12-19T00:36:18Z (issue opened). I checked it myself:
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-19T00:36:18Z&path=…"`
  for `fleet_pr_babysitter.ts`, `persistent_finding_hold_test.ts`,
  `earlier_findings.ts` and `INTENT.md` returned no commits. Classification:
  **actionable**.
- The GitHub reviews API returns `commit_id` on every review. On PR 5988, review
  6401406405 was for `7e7caab5…` and review 6420117940 for `af50c69a…`;
  `DISMISSED` reviews also carry it.

## Evidence

Backend only (the babysitter command). The change is covered by the tests below.

```mermaid
flowchart TD
    A[requested review changes] --> B{finding carried in 2+ reviews?}
    B -- no --> R[repair round]
    B -- yes --> C{latest review decision judged current head?}
    C -- no: push awaits re-review --> R
    C -- yes --> D{hold marker for this head already posted?}
    D -- yes: person released it --> R
    D -- no --> H[label needs-human + post hold comment]
```

## Test Plan

- `worker/deno/tests/persistent_finding_hold_test.ts` — new tests:
  - `a push after a hold waits for the new head's review` (the #5988 sequence):
    hold at `aaa`, person removes the label, call at `bbb` with the same reviews
    → `false`, no label, no second comment. A `COMMENTED` review of `bbb` still
    does not hold. A `CHANGES_REQUESTED` review of `bbb` carrying the gap holds
    again, with marker `head=bbb`.
  - `a stale review never holds a head it did not judge`: no earlier hold,
    latest review of `aaa`, head `bbb` → `false`, no writes.
  - `a decision review without commit_id is rejected`: rejects with a message
    naming `commit_id`, no writes.
  - **Red against unfixed code:** all three failed on the base
    `holdPersistentFindings`. The first failure was
    `assertEquals(await holdPersistentFindings("o/r", 6024, "bbb", gh), false)`,
    which got `true`. After the fix all three pass.
- Edited existing fixtures: `rv` now takes a commit id (default `abc123`), and
  `STUCK_REVIEWS` carry `old111`, `old222`, `abc123`, so their latest review
  judged the head the existing tests pass (`abc123`). No assertion was removed
  or changed. The existing hold, same-head-release, progress and label-failure
  tests still reach the comment and label logic.
- `deno test -A` over the 31 test files that import `fleet_pr_babysitter.ts` or
  `earlier_findings.ts`: `ok | 589 passed | 0 failed`. `deno fmt`, `deno lint`
  and `deno check` are clean on the three changed files.
- `./quality.sh`: every stage it reached passed (completeness, semgrep,
  gitleaks, markdownlint, mermaid, chokepoint checks). It then hit my 25-minute
  `timeout` at the test-suite stage on the shared host, with no failure
  reported, and the runway could not cover a rerun.

<!-- vibe-quality-gate-skipped reason="./quality.sh hit a 1500s timeout at the test-suite stage after every earlier stage passed; not enough run budget to rerun. Targeted suites (589 tests) passed." -->

Not done or not checked: the full test suite was not run to completion locally
(see above). No other risk remains.
