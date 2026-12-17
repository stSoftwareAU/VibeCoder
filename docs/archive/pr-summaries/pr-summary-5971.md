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

- The scan lists each open milestone's own open issues
  (`gh issue list --milestone … --json number,body --limit 1000`) and takes the
  pure-evidence ones from that fresh listing, so a sole evidence child is found
  however many newer unrelated issues the repository holds, and the listing is
  also the proof the issue is still in the milestone. A failed listing detaches
  nothing in that milestone. A milestone holding 1000 or more open issues logs a
  warning, because evidence older than the listing is then not seen that scan.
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
    S[milestone completion scan, per repo] --> L[each open milestone's fresh open-issue listing]
    L --> C{isPureEvidence?}
    C -- no --> K[left alone]
    C -- yes --> R[remove milestone] --> M[same comment as intake]
    L -. listing failed .-> K
    R --> I[invalidate issues_all] --> X[milestone completes without it]
```

Issue numbers the diff cites: #5971 (this issue: "Reject mixed
coding/post-release human verification tasks at intake; split before
implementation").

## Reproduction

- **symptom** — an unclaimed evidence issue in a milestone kept that milestone
  from completing, because only the claimed-issue intake detached it
- **status** — `verified` — the stateful scan test
  `detach 5971 - a sole evidence child older than 250 newer unrelated open issues is detached`
  failed on the earlier repo-wide `--limit 200` discovery and passes with the
  per-milestone listing
- **regression test** —
  `worker/deno/tests/milestone_evidence_detach_5971_test.ts::detach 5971 - a sole evidence child older than 250 newer unrelated open issues is detached`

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
- Added `worker/deno/tests/milestone_evidence_detach_5971_test.ts` (10 tests). A
  stateful `gh` fake applies edits and comments to the addressed repository and
  issue, honours `--limit` newest-first, and derives every listing and milestone
  count from that state; tests assert the resulting state:
  - an unclaimed `needs-human` evidence issue leaves its milestone, stays open,
    is commented once, and a same-numbered issue in another repository is
    untouched;
  - mixed, code-only and consequential-gate (owner sign-off on live trading)
    issues stay in the milestone;
  - an evidence issue outside the open milestones, or with no milestone, is left
    alone;
  - a sole evidence child older than 250 newer unrelated open issues is
    detached;
  - an evidence child beyond the first 100 milestone members is detached;
  - a milestone listing of 1000 rows warns that older evidence may be missed;
  - a failed listing detaches nothing and the warning quotes the cause;
  - a failed removal leaves the issue attached and uncommented, and the warning
    quotes the cause;
  - a failed comment after a removal still reports the issue as detached, and
    the warning quotes the cause;
  - wiring: `checkAndHandleMilestoneCompletions` detaches the evidence issues
    (still open), keeps the code and approval-gate issues attached, and closes
    the milestone left with only evidence while the milestone holding open code
    stays open.
- Red against the earlier discovery (this PR's previous commit, not the base
  branch): the 250-newer, beyond-100 and saturated-listing tests failed
  (`FAILED | 7 passed | 3 failed`); with the per-milestone listing all 10 pass.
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
  - Result: `ok | 306 passed | 0 failed`, including the mixed-verification gates
    test.
- No existing test was edited.
- On an earlier head, the first `./quality.sh < /dev/null` run failed only
  because the new module was not registered in a lib-sweep slice. Both
  "completeness checks" and `worker/deno/tests/lib_sweep_coverage_test.ts`
  reported `worker/deno/lib/milestone_evidence_detach.ts`, and every other test
  passed (39454 passed, 1 failed). It is now registered in
  `docs/audits/lib-sweep-coverage/top-up-5971.json`. After that,
  `lib_sweep_coverage_test.ts` passed (39 passed) and
  `deno task check:manifests` passed (852 passed).
- `./quality.sh < /dev/null` was re-run on the head after the per-milestone
  listing change and gave "Result: PASSED (with skipped checks)": completeness
  checks and deno tests passed. The gate skipped config integration (no
  `.config.json`) and checkov (not installed on this host; the CI checkov job
  still runs it).

Not done or not checked: no live milestone scan was run against a real
repository; only the fake-`gh` tests above. Two criteria above remain partial.
