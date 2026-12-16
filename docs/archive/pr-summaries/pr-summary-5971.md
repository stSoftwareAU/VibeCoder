# PR Summary — Issue #5971

## Summary

PRs #5985 and #5991 (both merged) split mixed code and post-release verification
issues at intake. They also remove a pure-evidence issue from its milestone, but
only when a worker claims it. An evidence issue nobody claims (for example one
labelled `needs-human`, or one with no pickup label) stayed in its milestone and
kept the milestone from completing.

This PR closes that gap. Once per repository, the milestone completion scan now
removes every open issue whose acceptance criteria are all post-release
verification from its open milestone. It uses the same classifier and the same
comment as the intake. The milestone can then complete without waiting for
verification of its own rollup.

A new hermetic fixture chains the intake split, the deployment-prerequisite
dependency routing and the PR acceptance gate. It shows the evidence successor
waits for the parent's deployed revision, and the code PR closes on its
executable criteria alone. The #5892 PR-stage path and an "ask the one
unresolved choice" path are still open (see Acceptance Criteria). Part of #5971.

## Spec

### Intent and Rationale

- The owner rule is that evidence issues sit outside every milestone. The intake
  detach runs only inside `workOnIssueClarityPhase`, which an unclaimed issue
  never reaches. The scan in `processRepoMilestones` reaches every open
  milestone on every cycle, so it is the smallest place that covers every issue,
  claimed or not.
- The rule has one owner: `isPureEvidence` in
  `worker/deno/lib/mixed_verification_intake.ts`. The intake and the new scan
  both call it, and both post the comment from `renderEvidenceDetachComment`.

### Essential Design Decisions

- The scan reads candidates from the shared cached `issues_all` listing, so a
  cycle with no candidate costs no extra GitHub call. A candidate is confirmed
  against the milestone's own fresh listing (`listOpenMilestoneIssueNumbers`)
  before any edit, and a failed listing detaches nothing in that milestone.
- The order matches the intake: remove the milestone, then post the comment. A
  failed removal leaves the issue in place and posts no comment. A failed
  comment leaves the issue out of its milestone. Each failure is logged as a
  warning with its cause, and the scan carries on. After a removal, the scan
  invalidates `issues_all` so the same pass sees the change.
- As at intake, the body and labels are left unchanged, no
  `Requires deployment of #N` line is added, and no one-attempt marker is
  written, so a re-attached evidence issue is detached again. A criterion that
  concerns approval, sign-off, enablement or live trading is classed as
  executable, so an issue carrying such a gate is never detached.
- The scan does not check who edited the body. Someone with edit rights could
  reword a code issue's criteria as pure evidence and get it removed from its
  milestone. The issue stays open and its claim still passes the
  content-approval gate. A rollup merges only work already merged into the
  milestone branch, so no unreviewed code lands.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@fab8c98bb633 — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. PRs #5985
  (278c98897b) and #5991 (fab8c98bb6) already deliver the intake split and the
  claimed-issue milestone detach. This PR implements the unclaimed-issue
  remainder of criterion 3.
- #5892 is still open (checked with `gh issue view 5892`), so the PR-stage path
  it owns does not exist on main.

## Evidence

Backend-only change; no UI files are touched.

```mermaid
flowchart LR
    S[milestone completion scan, per repo] --> L[cached open issues]
    L --> C{in an open milestone and isPureEvidence?}
    C -- no --> K[left alone]
    C -- yes --> F{in the milestone's fresh listing?}
    F -- no / listing failed --> K
    F -- yes --> R[remove milestone] --> M[same comment as intake]
    R --> I[invalidate issues_all] --> X[milestone completes without it]
```

Issue numbers the diff cites: #5971 (this issue: "Reject mixed
coding/post-release human verification tasks at intake; split before
implementation").

## Reproduction

- **symptom** — an unclaimed evidence issue in a milestone kept that milestone
  from completing, because only the claimed-issue intake detached it
- **status** — `verified` — the wiring test
  `detach 5971 - milestone completion scan detaches the evidence issue only`
  failed with the scan call removed (`AssertionError: Values are not equal` on
  the edit count) and passes with it wired in
- **regression test** —
  `worker/deno/tests/milestone_evidence_detach_5971_test.ts::detach 5971 - milestone completion scan detaches the evidence issue only`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path — evidence:
  `worker/deno/lib/mixed_verification_intake.ts` — reviewer: partial — reason:
  blocked: stSoftwareAU/VibeCoder#5892 is still open, so its PR-stage split
  handler does not exist on main; only the intake split on a later claim
  separates the evidence.
- **partial** — If splitting requires a trusted decision, ask only the specific
  unresolved choice — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts` — reviewer: partial
  — reason: routine split work is never marked `needs-human`, but no path yet
  asks the one unresolved choice; a refused split only fails the run as
  `mixed_verification_rejected`.
- **met** — Verify with hermetic fixtures of intake, dependency/phase routing,
  milestone and PR gate paths — evidence:
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::failure check: a mixed issue admitted unsplit puts post-release verification on the code PR gate`,
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the evidence successor is held until the parent's revision is deployed, not merely closed`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts`,
  `worker/deno/tests/milestone_evidence_detach_5971_test.ts` — reviewer: met
- **met** — Dependency must be on the code's landed/released revision —
  evidence:
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the evidence successor is held until the parent's revision is deployed, not merely closed`,
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the code PR closes the split parent with only the executable criteria met`
  — reviewer: met

## Test Plan

- Added `worker/deno/tests/mixed_verification_gates_5971_test.ts` (6 tests, no
  lib change). One mixed Rust/PWA + IBKR fixture is run through the real
  functions:
  - the intake classifies it as mixed with one evidence criterion;
  - the successor declares `Requires deployment of #5971` and keeps every
    evidence criterion;
  - `isDependencyBlocked` holds the successor while the parent is open, and
    while it is closed and landed but not deployed; it releases only once
    deployed (the landed/deployed answers are stubbed through `MilestoneScope`);
  - the split code parent carries no deployment prerequisite and is no longer
    mixed;
  - `validateAcceptanceClosure` accepts a PR summary marking only the executable
    criteria `met` against the split parent;
  - failure check: the same summary against the unsplit body is invalid.
  - Result: `ok | 6 passed | 0 failed`. Red check: pointing the closure test at
    the unsplit body gave `FAILED | 5 passed | 1 failed`.
- Added `worker/deno/tests/milestone_evidence_detach_5971_test.ts` (8 tests). A
  fake `gh` answers by its arguments and records every call:
  - an unclaimed `needs-human` evidence issue is removed and then commented, in
    that order, with the "by the milestone scan" comment;
  - mixed, code-only and consequential-gate (owner sign-off on live trading)
    issues are left alone;
  - an evidence issue outside the open milestones, or with no milestone, is left
    alone;
  - an issue missing from the fresh milestone listing is skipped;
  - a failed listing detaches nothing and the warning quotes the cause;
  - a failed removal posts no comment, the warning quotes the cause, and the
    issue is not reported as detached;
  - a failed comment after a removal still reports the issue as detached, and
    the warning quotes the cause;
  - wiring: `checkAndHandleMilestoneCompletions` issues `--remove-milestone` for
    the evidence issue only.
- Red before the fix: with the call in `processRepoMilestones` stubbed out, the
  wiring test failed (`FAILED | 7 passed | 1 failed`). The unit tests failed to
  type-check while the module did not exist.
- Existing regression tests passed unedited:
  - `worker/deno/tests/mixed_verification_intake_5971_test.ts` (the intake
    comment is now rendered by
    `renderEvidenceDetachComment(milestone, "at intake")`)
  - `worker/deno/tests/mixed_verification_milestone_5971_test.ts`
  - `worker/deno/tests/content_approval_evidence_split_5971_test.ts`
  - `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts`
  - `worker/deno/tests/milestone_completion_test.ts`
  - `worker/deno/tests/milestone_completion_cache_test.ts`
  - `worker/deno/tests/milestone_deadlock_rollup_test.ts`
  - Result: `ok | 298 passed | 0 failed`.
- No existing test was edited.
- The first `./quality.sh < /dev/null` run failed only because the new module
  was not registered in a lib-sweep slice. Both "completeness checks" and
  `worker/deno/tests/lib_sweep_coverage_test.ts` reported
  `worker/deno/lib/milestone_evidence_detach.ts`, and every other test passed
  (39454 passed, 1 failed). It is now registered in
  `docs/audits/lib-sweep-coverage/top-up-5971.json`. After that,
  `lib_sweep_coverage_test.ts` passed (39 passed) and
  `deno task check:manifests` passed (852 passed).
- `./quality.sh < /dev/null` was re-run on the head and gave "Result: PASSED
  (with skipped checks)": completeness checks and deno tests passed. The gate
  skipped config integration (no `.config.json`) and checkov (not installed on
  this host; the CI checkov job still runs it).

Not done or not checked: no live milestone scan was run against a real
repository; only the fake-`gh` tests above. Two criteria above remain partial.
