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
  failure by deleting its recorded comment ID without reacquiring the shared
  lock; retain successful ownership while refreshed CI is pending. This also
  preserves the original validation refusal through `requestReadyBranchUpdate`.
  Missing owner comments (HTTP 404) are already released; other cleanup errors
  are logged with redaction without replacing that refusal.
- Retire the standalone reconciliation entry point; terminal-state and expiry
  tests exercise reconciliation through acquisition. Owner record format stays
  compatible.
- Independent subprocess stores and the exactly-one-refresh, unreviewed-PR,
  merge-parent and fresh-CI assertions remain protected.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@34ae778b1ab2 — since
  2026-12-27T17:56:59Z (issue opened) — NOT verified: `refreshed.length` is
  named without a directory and is not a file at the root of main, so it was not
  checked; `tests/base_refresh_production_paths_4943_test.ts` is not a file at
  that path on main and no commit since the issue was opened touched it, so it
  was not checked
- Classification: **actionable**. Direct GitHub commit-list API checks for
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts` and `INTENT.md`
  since issue creation returned no commits; this checkout has no `INTENT.md`.
- Both forced winner orderings reproduced `refreshed.length` returning `0`
  instead of `1` against base production code at `34ae778b1ab2`, with the final
  tests and bridge, and the unchanged base `FakeFleet`. Both hosts reported
  `Could not acquire shared refresh lock for owner/repo base main`.

## Evidence

- #6262: Intermittent failure: base_refresh_production_paths_4943_test.ts sees
  no PR refreshed when two hosts compete.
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

- Historical verifier run: passed `deno task test:unit` with stdin from
  `/dev/null` for these seven files:
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts`,
  `worker/deno/tests/base_refresh_ownership_4613_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts`,
  `worker/deno/tests/base_refresh_churn_4943_test.ts`,
  `worker/deno/tests/base_refresh_counter_persist_4943_test.ts`,
  `worker/deno/tests/pr_branch_lock_test.ts`, and
  `worker/deno/tests/required_branch_checks_4613_test.ts`.
- Modified contention coverage replaces the publication-only rendezvous with
  controlled publication and delayed verification, covering either lane winning.
  The pending-read count assertion was removed; unchanged heads, refusal text,
  owner/lock cleanup and subsequent successful refresh remain asserted. Added
  assertions on the reviewer reply, selected PR and lock cleanup.
- Modified ownership tests replace the retired reconciliation result with the
  acquired successor and stored-record assertions. Expiry, failure, merge and
  closure still release the previous owner. Active ownership and duplicate
  failure retention remain covered by existing tests.
- Modified `ready updater checks the live head and sends its SHA` retains its
  retry-count and backoff bounds. It selects the retry waits after the initial
  ownership lease's consistency wait. Cleanup no longer needs another lease. Its
  failed-check owner cleanup assertion remains unchanged.
- Guards kept: review/armed/live-target readiness, strict/queue policy,
  current-head checks, test-merge parents, live base tip and expected head SHA.
  No update guard is excluded. Existing negative tests still reach their named
  checks; no fixture change was needed for the earlier owner claim.
- Verifier follow-up: the pending-validation contention cases failed at the
  incoming head in both winner orderings: owners `[10]` and `[11]` remained, and
  the lock-acquisition error replaced the test-merge refusal. Both now pass,
  asserting unchanged heads, the pending-test-merge refusal through the reviewer
  result or babysitter diagnostic, no owner or lock records, and a subsequent
  ready PR refreshing successfully. The same-PR duplicate regression also failed
  before the fix with an unavailable cleanup lock and now passes while retaining
  the earlier successful record.
- Formatting, lint and type checks passed for the four TypeScript files changed
  in the verifier follow-up; `git diff --check` passed. Completeness checks
  passed (975 tests, one ignored); Markdown passed (258 files).
- Follow-up `pr-summary-check --base origin/main` reported zero blocked gates.
  Three gates were not checked because issue-body and label inputs were omitted;
  this is not a full summary-verification pass.
- Before the verifier follow-up, `timeout 1800 ./quality.sh < /dev/null` passed
  with skipped checks. The Deno parallel and serial test passes completed
  successfully (627.3 seconds combined); completeness, Mermaid, Markdown,
  Semgrep, gitleaks, release-tag ruleset, lint, type checking and formatting
  passed.
- Configuration integration was skipped because the gate could not use its
  configuration prerequisite; Checkov was skipped because neither its pinned
  executable nor a supported container runtime was available. Neither skip is
  counted as a pass.
- Before the verifier follow-up, `deno task pr-summary-check` passed with zero
  blocked or unchecked gates; the Markdown check passed (258 files).
- PR #6306 review regression: six cases in
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts` failed against
  incoming commit `391b377c534cc2d4918c4dea2e591def8a098dd5`: cleanup HTTP
  404/500 replaced pending-test-merge, failed-check and update refusals. After
  the fix, the targeted production-path, ownership and required-check suites
  passed (60 tests). This is red on the incoming PR head, not main.
- Removed the pending-read count assertion and counter; unchanged heads, refusal
  text, owner/lock cleanup and subsequent successful refresh remain asserted.
  The rendezvous counters still coordinate the simulated race.
- Branch outcomes: three HTTP 404 cleanup cases assert missing-owner release
  and a subsequent successful refresh; three HTTP 500 cases assert retained
  ownership, the cleanup cause text and absence of the runtime-built fixture
  token from warnings. Each group preserves pending-test-merge, failed-check
  and update refusals. Existing production-lane cases cover successful deletion
  and retention after a successful update.
- Read the strict-base refresh ownership section in `docs/MERGE.md` and
  documented cleanup failure semantics there. Searched the release helper's
  callers: `requestReadyBranchUpdateInner` is its sole production caller.
  Reconciliation also uses the same comment-port deletion, so missing records
  are harmless there too; other deletion errors still propagate there.

- Historical review-fix verification: `timeout 1800 ./quality.sh < /dev/null` passed with
  skipped checks after replacing the synthetic literal token flagged by Semgrep
  with a runtime-built dummy. Full Deno tests, lint, type checks, formatting,
  Markdown, Mermaid, completeness, Semgrep and gitleaks passed. Gitleaks scanned
  the existing commit range, not uncommitted changes. Configuration integration
  and Checkov were skipped as described above.

- Redaction assertion correction: the HTTP 500 pending, checks and update
  cases in `worker/deno/tests/base_refresh_production_paths_4943_test.ts`
  check the runtime-built fixture token, retaining the cause-text assertion.
  Head verification for this documentation correction passed 60 tests:
  17 in that production-path file, eight in
  `worker/deno/tests/base_refresh_ownership_4613_test.ts` and 35 in
  `worker/deno/tests/required_branch_checks_4613_test.ts`. The ownership file
  also passed independently (eight tests). The earlier temporary-redaction
  experiment is not claimed as red-on-base evidence; it was not repeated.
  Production code and tests are unchanged by this documentation correction.

## Merge verification

- CI and independent code review are pending.

Skipped or not checked: configuration integration, Checkov, live GitHub race
execution and pushing (assigned to the completion phase). Remaining risk: the
race is proven through production lanes with a simulated GitHub service, not
through competing live GitHub hosts.
