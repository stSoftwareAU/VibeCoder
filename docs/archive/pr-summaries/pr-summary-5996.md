## Summary

Fifth increment for #5996. PRs #5997, #6008, #6010 and #6012 are already merged.
This one closes the last silent path for a stranded draft continuation, makes
a held draft's blockers real, and puts finishing a stranded draft ahead of new
work at a full cap. It does not change what readies a draft.

- **A due promotion record no run can retry is reported.** In
  `readyOrphanedDraftPr` (`worker/deno/lib/draft_pr_self_heal.ts`), a
  fleet-authored promotion record that is due (live head matches, backoff
  passed, attempts below the bound) used to return `false` with no log line and
  no event when its issue was `CLOSED` or its branch named no issue (the PR
  reviewer's finding on #6012). A new local helper, `reportStrandedRecord`, now
  logs it and emits a `draft_promotion` / `ready_retry` event through the
  existing `promotionTelemetry`. Its next action is
  `none: its issue #N is closed, so no completion run will retry the promotion`
  or
  `none: its head branch names no issue, so no completion run can retry the
  promotion`.
  The draft is not readied, its review decision is not read and no attempt is
  counted, so the record is unchanged. A claimed open issue still returns
  silently, and a waiting record is unchanged.
- **Real blockers on a record-less hold.** On the open, unclaimed path only,
  `reportRecordlessHold` reads each declared `Depends on` / `Blocked by` blocker
  with `gh issue view <N> --repo <its repo> --json state`. `OPEN` stays a
  blocker. `CLOSED` or `MERGED` moves to a new `closedBlockers` event field and
  leaves the resume condition. A failed read, a missing `state` or any other
  state string fails closed: it stays a blocker and the cause is logged. The log
  says "no open blocker" when every declared blocker is closed. The closed-issue
  and no-issue paths read no blocker state.
- **A stranded draft is finished before new work at a full cap.** In
  `getBlockingPRForIssue` (`worker/deno/lib/issue_query.ts`), when an issue
  has its own fleet draft on the default-branch stream, the default-branch
  fleet PR cap no longer holds that issue, even when other fleet PRs fill the
  cap. Finishing the draft opens no new PR. The draft still counts against the
  cap for every other issue, so a new issue stays held. An issue's own
  non-draft PR still holds it. A human-authored draft, or an own draft on a
  `milestone/*` base, earns no exemption, and the milestone path is unchanged.
  `docs/OVERVIEW.md` and `docs/workflows/issue-processing.md` state the rule.
  Repositories that opt into `completion_admission` (#4942) already admit an
  issue whose own draft is open ("resuming counted work").

A closed-issue or issueless stranded draft is reported in telemetry with a
`none:` next action. It is not finished automatically, because no completion
run can act on it.

Closes #5996.

## Spec

### Intent and Rationale

- "not indefinite silent WIP occupation": a due record on a closed issue was the
  one stranded-draft case that logged nothing, so `self-heal-summary` never
  listed it under "Stranded drafts". It now emits the same `ready_retry` event
  the stale-head and exhausted cases already emit.
- "Keep … rollout drafts … held, with their real blockers and resume condition":
  a declared blocker that has closed is not a real blocker, so the resume
  condition no longer waits on it.

### Essential Design Decisions

- A stranded due record counts no attempt and writes nothing. Closing the issue
  is a person's or another PR's decision, so retrying it would only burn the
  attempt bound. The `none:` next action says no run will act.
- Blocker states are read only where the resume condition uses them (open,
  unclaimed issue). That costs one GraphQL read per declared blocker per pass,
  marked `SIMPLE-ON-PURPOSE` in the code and documented in
  `docs/GH-API-OPTIMISATION.md`.
- Only `CLOSED` or `MERGED` counts as closed. Any other answer keeps the blocker
  (fail closed), so a malformed read never drops one.
- The WIP preference lives in the existing admission gate,
  `getBlockingPRForIssue`. It needs no new queue ordering: at a full cap a new
  issue is held and the stranded draft's issue is not, so the draft is the
  work that gets claimed. Below the cap nothing is held and the scan's usual
  order applies.
- The two diagnostic callers that pass no `issueNumber`
  (`worker/deno/lib/idle_detect_diagnostics.ts` `isPrBlocked` and
  `worker/deno/lib/diagnose_repo.ts`) are left unchanged. They can still report
  a stranded draft's issue as held at a full cap while the scan claims it.
  They only err towards "held", and they decide no admission.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@074132c57d40 — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**. This is a resumed issue
  whose earlier increments (#5997, #6008, #6010, #6012) are merged.
- The closed-issue defect came from the PR reviewer's comment on this issue,
  found while reviewing #6012. It is not in the issue body.

## Evidence

Backend-only change: no UI file is touched. Covered by the tests in the Test
Plan.

```mermaid
flowchart TD
    A[marker draft] --> B{fleet promotion record?}
    B -- no --> H[record-less hold]
    B -- yes, not due --> W[wait / stale-head / exhausted: existing paths]
    B -- yes, due --> I{branch names an issue?}
    I -- no --> S1["ready_retry event, next action none: (new)"]
    I -- yes --> J{issue state}
    J -- CLOSED --> S2["ready_retry event, next action none: (new)"]
    J -- OPEN, fleet claim --> Q[silent: the live run is working]
    J -- OPEN, unclaimed --> R[review read, then ready + await CI + arm]
    H --> K{issue open and unclaimed?}
    K -- yes --> L["read each blocker's state (new): open/unreadable stay, closed move to closedBlockers"]
    K -- closed or no issue --> M[held_no_record, declared blockers, none:]
```

Issue numbers this diff adds as provenance:

- #5996: Regression: completed draft continuations never reach ready-for-review
  CI after `gh pr ready` fails
- #4146: Unmet acceptance criteria block the PR: the run keeps working until
  they're met (no partial PRs, no 'Finish #N' follow-ups). This is the origin of
  draft continuations, cited by `getBlockingPRForIssue`.

## Reproduction

- **symptom** — a draft continuation with a due ready-promotion record whose
  issue was closed was skipped on every sweep pass with no log line and no
  self-heal event, so it never appeared under "Stranded drafts".
- **status** — `verified` — with the base branch's `draft_pr_self_heal.ts`
  restored, `worker/deno/tests/draft_promotion_resume_5996_test.ts` gave 40
  passed and 5 failed, including the closed-issue case and the no-issue case. At
  the head it passes.
- **regression test** —
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a live claim or closed issue returns before any review read, even with changes requested`
  and
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a due record on a branch that names no issue is reported and counts no attempt`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace and fix the completed/partial-publish continuation promotion
  path: classify the real `gh pr ready` failure and persist the exact PR/head,
  outstanding promotion and error before releasing the worker claim. Neither a
  successful code push nor posting a review note means ready. — evidence:
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` (PR #5997) —
  reviewer: missing — reason: the reviewer said "Not touched by this diff"; it
  was delivered by PR #5997, and that test is at the head.
- **met** — Resume verified eligible fleet-owned continuations automatically on
  the next maintenance pass, independently of the original machine or claim.
  Re-read trust, live claim, explicit hold, latest head, current draft state and
  required review before changing state; bounded retries with accurate
  diagnostics, not indefinite silent WIP occupation. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a live claim or closed issue returns before any review read, even with changes requested`,
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a due record on a branch that names no issue is reported and counts no attempt`
  — reviewer: met
- **met** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less open hold checks each blocker's state and keeps unreadable ones`,
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a blocker with an unrecognised state is kept as a blocker`,
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts::#5996 - while the stranded draft itself occupies a slot at a full cap, a new issue is held, the draft's issue is claimable, a ready PR's issue is held`
  (an unfinished continuation's issue stays claimable, so its run resumes the
  branch) — reviewer: met
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - sweep arms without bypassing required checks or rerunning the stale draft run`
  — reviewer: missing — reason: the reviewer said "Not touched by this diff",
  and that the new paths return before any ready call. Earlier increments
  delivered it, and that test is at the head and passes.
- **met** — Use existing fleet completion telemetry to surface age, reason and
  next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold is reported in telemetry with its age, reason and next action`,
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a due record on a branch that names no issue is reported and counts no attempt`,
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - stale head: record for SHA_A, live head SHA_B is not promoted`,
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts::#5996 - when other fleet PRs fill the cap, the stranded draft's issue is still claimable and a new issue is held`,
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts::#5996 - an own fleet draft on a milestone base earns a non-milestone issue no cap exemption`
  — reviewer: met
- **met** — Deterministic regression exercises a completed continuation with
  failed ready command, worker release/restart, stale-head race, fresh CI
  triggering and safe arming; another fixture preserves intentional hold and
  incomplete-scope semantics. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - completed continuation with failed ready converges after release/restart`,
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - intentional hold with no record is never readied or commented on`
  — reviewer: met
- **met** — Verify an eligible draft converges without human intervention, stale
  draft gate never causes red CI repair, and the actual latest required checks
  remain mandatory. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a stale red draft-state run is not fresh CI, so the sweep does not arm`,
  `worker/deno/tests/draft_state_run_5966_test.ts::findFailedCiChecks - a ready PR's gate failure from a draft-state run is dropped (Issue #5966)`
  — reviewer: met
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: the in-memory `gh` fake in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` and the pure
  `getBlockingPRForIssue` calls in
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts` — reviewer: met
- **unrequested** — whitespace reflow of the rest of the edited bullet in
  `docs/MERGE.md` — reviewer: unrequested — reason: rewrapping after the
  inserted sentences kept the bullet near 80 columns. No content changed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: a blocker with any state string other
  than `OPEN` was counted closed — evidence:
  `worker/deno/lib/draft_pr_self_heal.ts:366` — reason: fixed in this diff (only
  `CLOSED` or `MERGED` is closed; anything else stays a blocker and is logged,
  tested by "a blocker with an unrecognised state is kept as a blocker")
- **violation** — Prose about the PR's own change: the WIP-preference test
  header claimed a stranded draft's issue stays claimable at any full cap —
  evidence: `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts:6` —
  reason: fixed in this diff (header and titles scoped to the draft filling the
  cap, and a new test pins that other fleet PRs filling the cap hold its issue)
- **violation** — Prose about the PR's own change (absolute words): the new
  `getBlockingPRForIssue` doc bullet said an own draft "never" holds its issue,
  which holds only when `issueNumber` is passed — evidence:
  `worker/deno/lib/issue_query.ts:2442` — reason: fixed in this diff (scoped to
  "When `issueNumber` is given")
- **violation** — Prose about the PR's own change: `docs/OVERVIEW.md` claimed a
  stranded draft comes before new work without saying "at a full cap", and the
  WIP test header said "the milestone path is unchanged" — evidence:
  `docs/OVERVIEW.md:147`,
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts:15` — reason:
  fixed in this diff (both scoped and stated as the rule)
- **violation** — Every branch needs a test that goes red without it: the
  `isDefaultStreamPr` filter on the own draft was untested — evidence:
  `worker/deno/lib/issue_query.ts:2508` — reason: fixed in this diff ("an own
  fleet draft on a milestone base earns a non-milestone issue no cap
  exemption" fails when the check is replaced by `ownDrafts.length > 0`)
- **violation** — The audit uses the same rule as the scan:
  `worker/deno/lib/idle_detect_diagnostics.ts:360` and
  `worker/deno/lib/diagnose_repo.ts:294` pass no `issueNumber`, so they can
  report a stranded draft's issue as held at a full cap — evidence:
  `worker/deno/lib/idle_detect_diagnostics.ts:360` — reason: not fixed in this
  diff; diagnostic-only, it errs towards "held" and decides no admission, and
  the same gap existed for #4146 at the cap boundary
- **clean** — review-enforced rules checked: dummy and "how" tests, check where
  you insert, documentation-drift tests (none in the diff), and prose about the
  PR's own change. Also clean: the edited expectation still goes red without its
  code, the `SIMPLE-ON-PURPOSE` format, the blocker read failure logs its cause,
  a new due-record path keeps the no-review-read and no-attempt guards,
  reachability, DRY reuse of `formatDependencyRef` and
  `extractDependencyReferencesDetailed`, no `/tmp` or environment use in tests,
  and Australian English.

## Test Plan

- Edited
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a live claim or closed issue returns before any review read, even with changes requested`.
  Its closed-issue case asserted no event. The diff makes that untrue: a due
  record on a closed issue is now reported. The case now asserts one
  `ready_retry` event with the exact closed next action and `repo`, an unchanged
  record and no `gh pr ready`. The claimed case keeps `events === []`, and both
  cases keep the no-review-read assertions.
- Edited
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a blocker read with no state is kept as a blocker`
  (added in this diff, then strengthened to assert the logged cause).
- Added to `worker/deno/tests/draft_promotion_resume_5996_test.ts`: the no-issue
  due-record test, the waiting-record-with-closed-issue test, the blocker-state
  test (with an all-closed positive control asserting "no open blocker"), the
  unrecognised-state test, and the closed-issue no-blocker-read test. The fake
  now answers blocker state reads by repo and number, defaulting to `OPEN`, so
  the existing blocker tests are unchanged.
- The waiting-record test is expected green on base: it pins existing behaviour.
- Added `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts` (8
  tests). "when other fleet PRs fill the cap, the stranded draft's issue is
  still claimable and a new issue is held" fails with the base
  `getBlockingPRForIssue` (6 passed, 1 failed at the time it was written), and
  "an own fleet draft on a milestone base earns a non-milestone issue no cap
  exemption" fails when the default-stream check is replaced by
  `ownDrafts.length > 0` (7 passed, 1 failed). The other six pin existing
  behaviour and are expected green on base: the human-draft and milestone
  controls among them.
- After the cap change, `deno test -A` over the WIP test,
  `draft_continuation_4146_test.ts`, `fleet_pr_slots_test.ts`,
  `fleet_pr_own_issue_hold_2663_test.ts`, `issue_query_test.ts`,
  `idle_decision_census_test.ts` and `draft_promotion_resume_5996_test.ts` gave
  321 passed and 0 failed. An earlier run of the executor over 12 files that
  call `getBlockingPRForIssue` gave 420 passed and 0 failed. `deno lint` and
  `deno check` are clean on the changed lib and test file.
- Red run: with the base branch's `draft_pr_self_heal.ts`, the resume test file
  failed 5 tests (40 passed). The unrecognised-state test failed against the lib
  before its fix (45 passed, 1 failed).
- At the head, `deno test -A` over
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/tests/draft_pr_self_heal_4952_test.ts`,
  `worker/deno/tests/stranded_draft_wip_preference_5996_test.ts`,
  `worker/deno/tests/auto_merge_sweep_test.ts` and
  `worker/deno/tests/self_heal_events_test.ts` gave 148 passed and 0 failed. An
  earlier run that also included
  `worker/deno/tests/draft_continuation_4146_test.ts` and
  `worker/deno/tests/fleet_pr_slots_test.ts` gave 166 passed and 0 failed.
- `./quality.sh` did not finish. Every stage before the Deno stage passed: the
  chokepoint and hygiene checks, completeness, mermaid, markdownlint, semgrep,
  gitleaks and the release-tag ruleset. Then the bounded run (`timeout 1700`)
  ended with exit 124 inside the Deno stage, with no failure printed. The PR
  summary check (`deno task pr-summary-check`) reported 0 gates blocked and 0
  not checked.

<!-- vibe-quality-gate-skipped reason="./quality.sh reached its 1700 s bound in the Deno stage (exit 124) after every earlier stage passed; the worker re-runs the gate before the PR is raised" -->

Not done or not checked: the Deno stage of `./quality.sh`, including the full
`deno task test:unit` suite, did not finish here. Only the test files listed
above were run. No live GitHub, broker or AWS action was taken.
