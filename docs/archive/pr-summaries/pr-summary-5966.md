# PR Summary — Issue #5966

## Summary

A PR pushed as a draft and then marked ready keeps the draft-state run's failed
`gate` on its head. That run skipped every other job. The CI-fix scan and the
fleet PR babysitter read this leftover failure as red CI. The CI-fix no-change
re-run then replayed the draft event, and the head turned red again. Both lanes
now judge a failing check by its own workflow run, through one shared helper,
`isSkippedRunFailure` in `worker/deno/lib/draft_ci_by_design.ts`. A failure from
a run that skipped every job it depends on is dropped. A failure in a run whose
jobs ran is handled as before. Closes #5966.

## Spec

### Intent and Rationale

- The rule decides from the run itself, not from the PR's current `isDraft`
  flag. Draft and ready are both covered, and no PR timeline read is needed.
- A run that skipped every job `gate` needs cannot pass when re-run, because a
  re-run replays the original (draft) event. Dropping the check at the scan
  means it never becomes a CI-fix candidate. So it never reaches
  `rerunFailedJobsOfCheck`, and no agent run is spent on it.

### Essential Design Decisions

- One owner for the rule: `isSkippedRunFailure`. The CI-fix scan reaches it
  through `dropSkippedRunFailures`, which reads the run's jobs with
  `readRunJobsOfCheck` (`actions/jobs/{id}`, then
  `actions/runs/{run}/jobs?filter=latest`, page by page until `total_count`;
  a short, malformed or over-10-page read returns `null`, which keeps the
  failure). The babysitter's `reason` reaches it through `hasRealCiFailure`,
  which groups the `statusCheckRollup` entries by the run id in each
  `detailsUrl`.
- Both lanes get the same `needs:` evidence: the babysitter reads it with
  `readJobNeedsFromClone` (exported from `pr_maintenance.ts`, from
  `config.workDir`), once per repo in `pass`, and threads it to `reason`
  through `fix` and `finishBabysitterRepair` (`jobNeeds` in their deps). With no
  clone it is `null` in both lanes.
- When `needs:` are known (either lane, with a clone), every need must be a
  skipped job of the same run. Without them, only `gate` qualifies, and only
  when its run has other jobs and all of them were skipped. A non-`gate` check
  with no known needs is never dropped.
- Fail open: an unreadable run, a malformed `jobs` field, an entry with no
  parseable run id, or a status context (not a check run) keeps the failure. A
  failed read never hides a red check.
- The #4951 draft stage (`dropDraftByDesignFailures`) and its
  `draft-by-design-ci` log are unchanged. The new stage runs after it on every
  PR and logs `draft-state-run-ci`.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@278c98897b60 — since
  2026-12-15T09:34:43Z (issue opened) — NOT verified: `pr.isDraft` is named
  without a directory and is not a file at the root of main, so it was not
  checked. The worker's check was unverified, so I listed the commits on `main`
  since 2026-12-15T09:34:43Z for `check_runs_batch.ts`, `pr_maintenance.ts`,
  `fleet_pr_babysitter.ts`, `pr_ci_processor.ts`, `ci_infrastructure_rerun.ts`
  and `INTENT.md` with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=…&path=…"`. None
  were found. Classification: **actionable**.
- Fixtures come from real output for #5941's old head `8ef0e911`. Draft run
  49485461989: `gate` failed and 8 jobs were skipped (attempt 2). Ready run
  49488704772: `gate` succeeded. Both sit in the commit's rollup, which still
  reads `FAILURE`. Each rollup check run carries
  `detailsUrl: …/actions/runs/<run>/job/<job>`.

## Evidence

Backend-only change. No UI files changed.

```mermaid
flowchart LR
    R[red check on PR head] --> Q{gate, or has needs?}
    Q -- no --> K[kept: CI-fix / failed CI]
    Q -- yes --> J[read its own run's jobs]
    J -- unreadable --> K
    J --> S{every need / every other job skipped?}
    S -- no --> K
    S -- yes --> D[dropped: draft-state run, no agent, no re-run]
```

Issue numbers cited in the diff: #5966 (this issue) and #4951 (the existing
draft rule, already cited on the base branch).

## Test Plan

- Added `worker/deno/tests/draft_state_run_5966_test.ts`:
  - `isSkippedRunFailure`, true case: the real draft-run fixture, without and
    with needs.
  - `isSkippedRunFailure`, false cases: a sibling that ran, a need absent from
    the run, a non-`gate` check with no needs, and a lone `gate`.
  - `findFailedCiChecks` on a ready PR, drop case: the draft-state `gate` is
    dropped with and without a clone. It logs `draft-state-run-ci` and not
    `draft-by-design-ci`.
  - `findFailedCiChecks` on a ready PR, keep cases: `gate` is returned when a
    needed job ran (`success` or `failure`) and when the run's jobs cannot be
    read.
  - `reason`, ignored cases: not `failed CI` while the ready run is in progress
    or green.
  - `reason`, still-failed cases: still `failed CI` for a real job failure in
    the ready run and for a failed status context.
  - Lane parity (PR #5993 review): a non-`gate` aggregator (`ci-required` needs
    `build`, skipped) and a `gate` whose needs were skipped beside an unrelated
    successful job are each driven through `findFailedCiChecks` and `reason`
    with `needs:` read from the same clone; both lanes drop them, and both keep
    them with no clone or when the need ran.
  - Pagination (PR #5993 review): with no clone, 100 skipped jobs on page one
    and a job that ran plus the failed `gate` on page two keeps the `gate`;
    the same run with every job skipped drops it.
- Red on the review round: with `readRunJobsOfCheck` restored to the
  first-page-only read, the pagination test failed; with `reason` ignoring
  `jobNeeds`, both parity tests failed. Both pass on the head.
- Red before the fix: I restored the base-branch (`278c98897b`)
  `pr_maintenance.ts` and `fleet_pr_babysitter.ts` and kept the helper and the
  new test. Two tests failed: "findFailedCiChecks - a ready PR's gate failure
  from a draft-state run is dropped" and "reason - draft-state gate failure is
  not failed CI while the ready run is in progress or green" (`reason` returned
  `"failed CI"`). Both pass on the head.
- Existing regression tests passed unedited:
  - `worker/deno/tests/draft_ci_by_design_4951_test.ts`
  - `worker/deno/tests/pr_maintenance_draft_ci_4951_test.ts`, including its
    ready-PR positive control. Its stub gives no run id, so the check is kept.
  - `worker/deno/tests/fleet_pr_babysitter_test.ts`
  - the `ci_infrastructure_rerun` and `pr_maintenance` test files
- No existing test was edited.
- On the review-round head, `deno test -A` over `draft_state_run_5966_test.ts`,
  `fleet_pr_babysitter_test.ts`, `fleet_pr_prefetch_draft_ci_scan_4951_test.ts`,
  `draft_ci_by_design_4951_test.ts`, `babysitter_stale_approval_5843_test.ts`
  and `fleet_pr_babysitter_single_push_test.ts` passed, with `deno fmt` and
  `deno lint` clean on the changed files. The full `./quality.sh` was not re-run
  on this head.

Not done or not checked: other `statusCheckRollup` readers were not changed. For
example, `classifyBaseRedFailures` runs only after `reason` has returned
`failed CI`, and it still receives the whole rollup. The issue does not name
those readers. A CI-fix task queued before this change deploys is not re-checked
before its re-run.
