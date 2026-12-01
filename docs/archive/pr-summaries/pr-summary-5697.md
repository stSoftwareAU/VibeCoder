# PR Summary — Issue #5697

## Summary

The merge-conflict drain no longer pushes a merge-only commit over an open
change request. At the claim point, when the live read reports
`CHANGES_REQUESTED`, the drain asks a new review hold (`readConflictReviewHold`
in `worker/deno/lib/merge_conflict_review_hold.ts`). The hold applies when an
authorised, non-empty change request was left on the PR's current head, the PR
does not carry `needs-human`, and the babysitter has not paused at that head.
A held PR is recorded as `open-change-request` and left to the review repair,
which merges the base and answers the findings in one push. In every other case
the drain resolves the conflict as before. Closes #5697.

```mermaid
flowchart TD
    A[Claim point: live read] --> B{open and CONFLICTING?}
    B -- no --> S1[skip: pr-not-open / not-conflicting]
    B -- yes --> C{changesRequested?}
    C -- no --> L[lease and resolve, as before]
    C -- yes --> D[readConflictReviewHold]
    D --> N{labelled needs-human?}
    N -- yes: no review repair works it --> L
    N -- no --> E{actionable change request on the live head?}
    E -- no: commits since review, unauthorised, empty body, own review --> L
    E -- yes --> F{babysitter hand-off for this head?}
    F -- yes --> L
    F -- no --> H[skip: open-change-request; review repair merges base and fixes]
```

## Spec

### Intent and Rationale

- A PR sent back with `CHANGES_REQUESTED` that then conflicts already has a lane
  that answers it. `decideRepairBaseMerge` and the babysitter (since #5671)
  merge the base as part of the review repair. A conflict-only push from the
  drain cost a CI run and a re-review that could report no progress.
- The hold is narrow, so the drain stays the fallback and no PR is left
  conflicting. It applies only to a review on the live head that the feedback
  scan would act on, only on a PR without `needs-human`, and only while the
  babysitter has not paused at that head.
- **`needs-human` releases the hold.** The feedback scan
  (`pr_maintenance.ts`) and the babysitter skip every `needs-human` PR, so no
  review repair answers its change request. The conflict scan still queues a
  `needs-human` PR whose label came only from a CI-fix escalation (Issue #2728).
  Holding that PR would leave its conflict with no lane, so the hold reads the
  labels with the head and answers not held.

### Essential Design Decisions

- **One owner for "which change request the feedback scan acts on".**
  `changeRequestSkipReason` in `worker/deno/lib/pr_maintenance.ts` now owns that
  rule. `findPrCommentsToFix` and the hold both call it, so they cannot
  disagree. The scan keeps its log lines, and `recordPrRejection` still runs
  before the empty-body skip.
- **One owner for the babysitter hand-off header.** `babysitterHandoffKey` in
  `worker/deno/lib/babysitter_retry_state.ts` parses it, and
  `isBabysitterHandoff` now delegates to it. The hold reads the marker only at
  its anchored first line, followed by `BABYSITTER_HANDOFF_MARKER` on the
  second, so a marker quoted in prose does not release the hold. Only a
  `babysitter-handoff:` key for the current head counts. An `auto-fix-cap:` key
  (the CI incident) does not. The comment author is not checked: a forged marker
  can only restore the drain's behaviour from before this change.
- **Departure from the issue: extra reads, but only on `CHANGES_REQUESTED`.**
  The issue says the fix "uses the read the drain already makes, so it costs no
  extra call". The live read
  (`gh pr view --json state,mergeable,autoMergeRequest,mergeStateStatus,reviewDecision`)
  carries no review author, body or commit. "Left on the current head" and "a
  review the feedback scan does not action" therefore cannot be decided from it.
  The hold reads the head and labels (one call), the reviews and, when a review
  holds, the comments.
  These reads happen only for a PR GitHub reports `CHANGES_REQUESTED`. I did not
  widen the live read's shared field list, because the CI-fix, review-feedback
  and auto-merge passes also use it, and so do the fixtures that match it
  exactly.
- **Failure handling.** An unreadable or malformed head or label list returns
  not held: the drain resolves as before, with a warning. An unreadable review
  list also returns not held, because `fetchPrReviews` warns and returns `[]`,
  the scan's existing behaviour. An unreadable comment list returns held for this pass,
  with a warning: nothing is written, and the next pass reads it again.
  `reviewHold` is a required drain option, like `prLiveState`, so a wiring site
  cannot drop it by omission.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7f6a84e962ad — since
  2026-12-01T04:11:51Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `log.jsonl` is named without a directory
  and is not a file at the root of main, so it was not checked. Classification:
  **actionable**. The two listed commits (#5714 for #5700, #5706 for #5704)
  change the babysitter's repair evidence and its token scope. Neither touches
  its review-versus-conflict order or the drain. `log.jsonl` is the worker's
  runtime log, not a repository file, so the issue's "How to verify it worked"
  can only be checked after deployment.
- The babysitter posts its hand-off once per incident and head. The key has the
  form `babysitter-handoff:<signature>:<observedHead>` (`escalateStuckRepair` in
  `worker/deno/commands/fleet_pr_babysitter.ts`), so a hand-off on an earlier
  head does not release the hold on a new one.

## Evidence

This is a backend and worker-lane change; no UI file is touched. Verified by:

- `worker/deno/tests/merge_conflict_drain_review_hold_5697_test.ts` drives the
  real `drainConflictingPrs` with fakes. A held PR is skipped as
  `open-change-request`, with no lease and no `resolve`, and the next queued PR
  is still resolved. A PR that is not held is resolved. A PR with no change
  request never consults the hold. The skip is logged at info. A held PR counts
  no deferral.
- `worker/deno/tests/merge_conflict_review_hold_5697_test.ts` drives the real
  `readConflictReviewHold`, with a fake `gh` that answers in the `PR_REVIEWS_JQ`
  row shape. It covers:
  - held on the live head;
  - not held for an older commit, an unauthorised reviewer, an empty body, the
    host's own review, a review superseded by a later approval, a dismissed
    review, or a PR labelled `needs-human` (with an authorised change request on
    the head; red-checked: it fails with the label check disabled);
  - still held when the PR's other labels do not park it;
  - held for a trusted review bot;
  - only the head review's id when two reviewers are involved;
  - babysitter hand-off for this head: not held. For another head, quoted
    mid-body, or an `auto-fix-cap` key: still held;
  - a head read that throws or is malformed: not held, with a warning. A comment
    read that throws: held, with a warning.
  - It also covers `changeRequestSkipReason` (one test per return value) and
    `babysitterHandoffKey`.
- `worker/deno/tests/merge_conflict_decision_taxonomy_test.ts` adds the new kind
  to its exhaustive samples. It checks the operands
  `{ headSha, reviewIds: "101,102" }` and that the PR stays queued.

## Test Plan

- New: `worker/deno/tests/merge_conflict_drain_review_hold_5697_test.ts` (5
  tests) and `worker/deno/tests/merge_conflict_review_hold_5697_test.ts` (23
  tests).
- Edited: `worker/deno/tests/merge_conflict_drain_test.ts`,
  `worker/deno/tests/merge_conflict_drain_fairness_test.ts`,
  `worker/deno/tests/merge_conflict_drain_after_target_test.ts` and
  `worker/deno/tests/merge_conflict_pr_blocked_reachability_test.ts`.
  - Each drain options object gains `reviewHold: reviewHoldNeverCalled` (new in
    `worker/deno/tests/support/pr_live_state_stub.ts`), because the option is
    required.
  - The stub rejects if it is called. None of those fixtures reports
    `changesRequested`, so a fixture that reaches the hold by accident fails
    loudly.
  - No assertion was removed or changed.
- Edited: `worker/deno/tests/merge_conflict_decision_taxonomy_test.ts`.
  Additions only: the new kind in `SAMPLES`, the operands and queued assertions,
  and the exhaustive-switch case.
- The existing scan and hand-off tests pass unchanged after the
  `changeRequestSkipReason` and `babysitterHandoffKey` extractions. They include
  the `pr_maintenance`/`pr_feedback` scan tests,
  `worker/deno/tests/pr_feedback_babysitter_handoff_5662_test.ts` and
  `worker/deno/tests/babysitter_retry_state_test.ts`.
- Red on base: not run. `reviewHold` did not exist on the base branch, so the
  new drain tests cannot compile there. On base, the drain resolves every open,
  `CONFLICTING` PR, so case (a) "a held PR is skipped" would see `resolve`
  called for PR A.
- Registered the new module in the lib-sweep ledger:
  `docs/audits/lib-sweep-coverage/top-up-5697.json`, with `sweptAt` set to the
  merge-base with `origin/main`.
- The `needs-human` fallback (pre-PR verifier finding) was added after the
  gate run below. Its check was `deno test` on both 5697 test files (28 passed),
  plus `deno check` and `deno lint` on the changed module. The worker re-runs
  the full gate.
- `./quality.sh < /dev/null`, run on head `b86a7ff10`:
  - The first run failed on three things: the unregistered module, five TS2345
    errors in the new hold test, and the lib-sweep test failing for the same
    unregistered module.
  - All three were fixed, and the re-run **passed**. `config integration` and
    `checkov` were skipped by the gate itself.

### Branch outcomes

- `reviewHold` consulted → held: drain test (a), (d), (e).
- Consulted → not held: drain test (b), plus the hold tests for each not-held
  path.
- Not consulted: drain test (c).

### Guards on the new skip path

- The skip happens after the `pr-not-open` and `not-conflicting` checks and
  before the lease, so it writes nothing: no attempt marker, comment, push,
  label or deferral.
- The early exits above it are the run-target deadline, the attempt-budget
  floor, an empty queue, not open, and not conflicting. A realistic sent-back PR
  is open and conflicting, so it reaches the new branch. Drain test (a) uses
  exactly that reading.

## Not done or not checked

- No test drives the production wiring in `createProductionRunCoreDeps`
  (`worker/deno/lib/run_core_production_deps.ts`, `reviewHold:` next to
  `prLiveState:`). It type-checks, and it passes the same `githubUser`,
  `isAuthorisedCommenter(author, authorisedCommenters)`,
  `config.trustedReviewBots` and `runGhCommand` as `findAndProcessPrFeedback`.
  The behaviour is covered at the drain and hold seams.
- The hold does not check for a live `pr_review` claim lease. A lease means the
  feedback lane is already working the review, which is also a reason to hold,
  so this does not change the outcome.
- The issue's post-deployment check, `log.jsonl` free of merge-only re-reviews,
  cannot be run before this change is deployed.
- Real `gh` output was observed against VibeCoder PR #5714.
  `gh api repos/stSoftwareAU/VibeCoder/pulls/5714 --jq .head.sha` printed a bare
  40-hex SHA, and that PR's review `commit_id` was the same SHA. The test
  fixtures use that shape. A hold on a real sent-back PR was not observed,
  because none was open.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
