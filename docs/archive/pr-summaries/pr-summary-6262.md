## Summary

Fix strict-base refresh contention by reconciling and claiming ownership under
one shared lock lease. Both production lanes now progress without reacquiring
behind a contender still verifying an earlier snapshot. Closes #6262.

## Spec

### Intent and Rationale

- The first lock winner previously reconciled ownership and released its lock,
  then lost its claim attempt to the second host's older, pending lock. That
  second host subsequently declined from a snapshot naming the first lock.
- Keep the distributed lock's conservative refusal and winner selection; remove
  the gap between reconciliation and claiming in `acquireBaseRefreshOwner`.

### Essential Design Decisions

- Claim after initial readiness, then validate checks, head, base and test-merge
  parents before the PUT. Release this attempt's owner on validation or update
  failure; retain successful ownership while refreshed CI is pending.
- Retire the standalone reconciliation entry point; terminal-state and expiry
  tests exercise reconciliation through acquisition. Owner record format stays
  compatible.
- Independent subprocess stores and the exactly-one-refresh, unreviewed-PR,
  merge-parent and fresh-CI assertions remain protected.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@40844c6c5d6d — since
  2026-12-27T17:56:59Z (issue opened) — NOT verified: `refreshed.length` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `tests/base_refresh_production_paths_4943_test.ts` is not a file at
  that path on main and no commit since the issue was opened touched it, so it
  was not checked
- Classification: **actionable**. Direct GitHub commit-list API checks for
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts` and `INTENT.md`
  since issue creation returned no commits; this checkout has no `INTENT.md`.
- Both forced winner orderings reproduced `refreshed.length` returning `0`
  instead of `1` against base production code at `40844c6c5d`, with the final
  tests and bridge, and the unchanged base `FakeFleet`. Both hosts reported
  `Could not acquire shared refresh lock for owner/repo base main`.

## Evidence

- #6262: Intermittent failure: base_refresh_production_paths_4943_test.ts sees no
  PR refreshed when two hosts compete.
- Backend change: no visual surface. The subprocess bridge now returns reviewer
  refusal results and captures lane output for assertion diagnostics.
- `worker/deno/tests/base_refresh_production_paths_4943_test.ts` holds both
  published locks and verification snapshots, then delays the contender until
  the first host exits. Reviewer-first and babysitter-first cases each fail
  against base production code and pass after the fix.

```mermaid
sequenceDiagram
    participant A as First host
    participant G as GitHub comments
    participant B as Contender
    A->>G: Publish lock A
    B->>G: Publish lock B
    G-->>A: Snapshot A and B
    Note over B: Verification reply delayed
    A->>G: Reconcile and claim under lock A
    A->>G: Release lock A, validate and refresh
    G-->>B: Earlier snapshot A and B
    B->>G: Decline and delete lock B
```

## Test Plan

- Passed `deno task test:unit` for these seven files (132 tests):
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts`,
  `worker/deno/tests/base_refresh_ownership_4613_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts`,
  `worker/deno/tests/base_refresh_churn_4943_test.ts`,
  `worker/deno/tests/base_refresh_counter_persist_4943_test.ts`,
  `worker/deno/tests/pr_branch_lock_test.ts`, and
  `worker/deno/tests/required_branch_checks_4613_test.ts`.
- Modified contention coverage preserves every original behaviour assertion and
  replaces the publication-only rendezvous with controlled publication and
  delayed verification, covering either lane winning. Added assertions on the
  reviewer reply, selected PR and lock cleanup.
- Modified ownership tests replace the retired reconciliation result with the
  acquired successor and stored-record assertions. Expiry, failure, merge and
  closure still release the previous owner. Active ownership and duplicate
  failure retention remain covered by existing tests.
- Modified `ready updater checks the live head and sends its SHA` retains its
  retry-count and backoff bounds. It selects the retry waits before the new
  failed-validation cleanup lease's consistency wait, rather than the final
  three waits. Its failed-check owner cleanup assertion remains unchanged.
- Guards kept: review/armed/live-target readiness, strict/queue policy,
  current-head checks, test-merge parents, live base tip and expected head SHA.
  No update guard is excluded. Existing negative tests still reach their named
  checks; no fixture change was needed for the earlier owner claim.
- Formatting, lint and type checks passed for the six touched TypeScript files;
  `git diff --check` passed.
- Full `./quality.sh` attempts bounded at 600 and 900 seconds both exited
  **124 (timeout)** before a test verdict. The longer attempt passed completeness,
  source targets, Mermaid, Markdown, Semgrep, gitleaks, release-tag ruleset and
  the initial static audits. Its last output was
  `release-tag ruleset: PASSED (1.0s)`. No individual failing test was reported.
  The second bound addressed the first attempt's observed active test execution;
  it still did not cover the suite. No third attempt was made.
- The gate reported configuration integration and Checkov as **skipped**;
  neither is counted as passed. Summary checks passed with zero blocked gates
  and zero unchecked gates. The final Markdown check passed (258 files).

## Merge verification

- Full quality remains unverified after both timeouts; no PR was created.
  Validation resumes with `timeout 900 ./quality.sh < /dev/null`.
- CI and independent code review are pending.

Skipped or not checked: configuration integration, Checkov, the full gate's
unfinished checks and live GitHub race execution. Push was not assigned.
Remaining risk: the full suite has no final verdict.
