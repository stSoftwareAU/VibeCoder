# PR Summary — Issue #5727

## Summary

Completes the remaining scope of the issue. Before this change, a fleet tally
back-off caused only by admin-only repair refusals stopped holding the
repository, but the tally issue body still read "**Backed off**" and the
`repo-fast-failures:` health line left the repository out entirely. Now the
fleet lookup releases such a hold durably and visibly:

- one guarded body edit removes the back-off marker and its explanation, after
  the tally is re-read and confirmed again, and is undone if failures recorded
  meanwhile reach the threshold;
- a release record appended to the body quotes the removed explanation as
  evidence;
- the cycle health line names the release, a pending write (with its cause) or a
  skipped release.

Genuine repository holds, clone-corruption holds and unreadable evidence are
never released. Closes #5727.

## Spec

### Intent and Rationale

- PRs #5800 and #5857 (merged) delivered read-first admin repair, verified
  completion, durable blockers, action-scoped tallying and the evidence-based
  reclassification. #5857's own summary left criterion 3 partial: "a released
  action-only tally issue keeps its 'backed off' body and the cycle health line
  drops it, so health reporting for the released hold is not yet truthful".
- The release extends the existing `lookupFleetDiagnosticBackOffs` path and the
  existing `editRepoFastFailureIssueBody`, `tallyBackOffApplies` and
  `formatRepoFastFailureSummary` owners. It adds no new retry loop: a failed
  release is retried by the existing 600-second recheck.

### Essential Design Decisions

- Evidence lives in the same edit as the release (an appended
  `**Back-off released** at …` record quoting the removed explanation). An
  earlier design posted a separate comment, which could fail after the edit and
  lose the evidence. The body still opens with the tally marker, so a later
  threshold breach prepends a new back-off that `isOrdinaryTallyBackOff` still
  recognises, and a second release keeps the first record.
- The body is re-read before the edit. If it changed, nothing is written. If the
  new body carries a hold that still applies (for example a repeat clone
  corruption), the repository is held; otherwise the release is recorded as
  `skipped`.
- An unchanged body does not prove the tally still permits release:
  `recordRepoFastFailureTally` appends its marker comment and deliberately
  leaves an already-backed-off body alone. So the comment evidence is re-read
  before the edit (a tally that applies again returns `held`, with no write) and
  once more after it. If the post-edit read shows the back-off applies again, or
  cannot be read, the original body is restored (only if the body is still the
  released one, so another host's re-back-off is not overwritten) and the
  outcome is `held`. A failed restore is named in a WARN and the repository
  stays held for that lookup. A writer that records after the post-edit read
  sees the released body and prepends its own back-off. The release record, and
  the cached release the health line shows, use the fresh tally's counts.
- The release record carries a release marker
  (`<!-- VIBE_REPO_FAST_FAILURE:<repo>:released -->`), so the fleet search still
  finds a released tally. Its comments are read at every lookup; failures at the
  threshold, or a repeat-clone-corruption escalation comment, hold the
  repository again and write the back-off back. A failed restore is therefore
  recovered by the next lookup on any host, including after a restart.
- A fleet-authored repeat-clone-corruption escalation comment on the tally is
  evidence no action refusal lifts, so an escalation that lands between the
  release re-read and edit keeps its hold even when the release overwrote its
  body.
- A released tally never holds the repository, whatever the outcome of the
  write. A refused write is logged at WARN with its redacted cause, named in the
  health line, and retried at most once per recheck window per host.
- "Automatically clear stale backoff after verified recovery" is read as: clear
  the repository hold once complete, trusted tally evidence shows the threshold
  came from action-scoped refusals. The action's own recovery (a verified
  repair, or a durable recorded blocker) is the existing #5800 path.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@58b95b23e360 — since
  2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded** — PRs #5800
  and #5857 delivered criteria 1, 2 and 4 and most of 3; this diff delivers the
  remainder of criterion 3.
- The owner's 5 December comment reports 48 tally comments, all from the same
  admin finding, and a stale repository back-off that was closed by hand. The
  tests use that shape (48 legacy `admin_only_repair` markers). No live GitHub
  issue was edited.
- The owner's comment also says the refusal "recorded a host health failure".
  This diff does not change host-health recording. At the head the refusal is
  classified `REPO_ADMIN_REFUSED` (`worker/deno/lib/run_outcome_classifier.ts`)
  and is excluded from repository fast-failure counting. That path was not
  traced further.

## Evidence

Backend only; no UI files changed.

```mermaid
flowchart TD
    S["Fleet lookup: open issue carrying the back-off marker"] --> T["Read the trusted tally"]
    T -->|"repository or unknown events reach the threshold, clone corruption, or unreadable evidence"| H["Hold the repository"]
    T -->|"action-only threshold"| R["Re-read the issue body"]
    R -->|"unchanged"| C["Re-read the comments"]
    C -->|"back-off applies again"| H
    C -->|"still releasable"| E["Edit: remove the back-off, append a release record"]
    R -->|"changed, and the new body still holds"| H
    R -->|"changed, no hold"| K["skipped: not held"]
    E -->|"ok"| V["Re-read the comments again"]
    V -->|"still releasable"| OK["released: not held"]
    V -->|"applies again, or unreadable"| U["Restore the original body"]
    U --> H
    E -->|"refused"| F["failed: not held, WARN, retried after the recheck window"]
    OK --> L["repo-fast-failures line names the outcome"]
    K --> L
    F --> L
```

Example health line (from
`describeRepoFastFailureBackOffs - the cycle line names the released hold`):

```text
repo-fast-failures: acme/widgets: fleet back-off released — 48 admin-only repair refusals scoped to their action, 0 repository or unknown failures (threshold 3) (acme/widgets#99)
```

Provenance numbers this diff adds: #5727 only (this issue).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence: delivered by merged PRs #5800 and #5857;
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/admin_only_finding_test.ts` — reviewer: met
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  delivered by merged PRs #5800 and #5857;
  `worker/deno/tests/admin_ruleset_recovery_test.ts` — reviewer: met
- **met** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/repo_fast_failure_recovery_test.ts::fleet backoff - legacy admin tallies release independent work on restart without deleting history`,
  `::a tally body changed to a repeat clone corruption between the search and the re-read is held, not released`,
  `::describeRepoFastFailureBackOffs - the cycle line names the released hold`,
  `::fleet backoff - the release names the all-time repository count the decision used, not the in-window count`,
  `::fleet backoff - threshold failures recorded after the lookup read the comments keep the hold, not release it`,
  `::fleet backoff - threshold failures recorded between the tally check and the release edit restore the hold`,
  `::fleet backoff - a release whose confirming tally read fails is put back and holds the repository`,
  `::fleet backoff - a released tally put on hold again names the all-time count, not an in-window one`,
  `::fleet backoff - a released tally held again by a clone escalation names that reason, not a failure count`,
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts`,
  `worker/deno/tests/repo_fast_failure_tracker_test.ts::formatRepoFastFailureSummary - names a released, unapplied or pending fleet release`
  — reviewer: met — reason: the reviewer's two risks were fixed after review (a
  re-read body that installs a genuine hold now holds the repository; a refused
  release is retried at most once per recheck window, with a WARN, and the docs
  say so). The later reviewer's concurrent-failure race (threshold-reaching
  setup failures recorded after the lookup's comment read left the body
  unchanged, so the release deleted a genuine hold) is fixed: the tally is
  re-read before and after the edit, and the hold is retained or restored
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts` (merged), plus this diff's
  403 edit and 404 re-read release tests, restart, cache-replay and
  independent-work tests in
  `worker/deno/tests/repo_fast_failure_recovery_test.ts` and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reviewer:
  met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Vacuous negative assertion:
  `assert(!body.includes("release comment"))` could not fail on any input —
  evidence: `worker/deno/tests/repo_fast_failure_issue_test.ts` — reason: fixed
  in this diff
- **violation** — Always-true `isRepoFastFailureIssue` guard: search rows are
  already filtered to back-off bodies, so the guard was unreachable dead code —
  evidence: `worker/deno/lib/repo_fast_failure_tracker.ts` — reason: fixed in
  this diff
- **violation** — First-round findings, fixed in this diff:
  - Lost evidence and a false "retried" WARN when the release comment failed
    after the edit; the separate comment was removed.
  - Untested re-read failure, cache replay and comment-failure arms; tests
    added, and the comment arm removed.
  - Unreachable `not-applicable` outcome; removed.
  - Doc claim that a released repository is never in `backedOff`; reworded.
  - evidence: `worker/deno/lib/repo_fast_failure_issue.ts`,
    `worker/deno/lib/repo_fast_failure_tracker.ts`
  - reason: fixed in this diff
- **clean** — The reviewer checked the following and found them compliant:
  - The review-enforced rules: dummy and "how" tests; documentation-drift tests
    (none touched); check where you insert; prose about the PR's own change.
  - Fail loud: a failed re-read or edit is a named `failed` outcome, and causes
    go through `redactSecrets`.
  - Failure-reason tests assert the cause (`HTTP 403`, `HTTP 404`, missing
    body).
  - Only fleet-authored ordinary back-offs are released; the body is re-read
    before the edit.
  - In-process cache only, so no persisted shape changes.
  - No test-only members, temp-dir hygiene, Australian English.
  - Every edited existing test still goes red without its code.

## Test Plan

- `timeout 600 deno test -A` over these files, run on the final head: passed
  (135 passed, 0 failed):
  - `worker/deno/tests/repo_fast_failure_recovery_test.ts`
  - `worker/deno/tests/repo_fast_failure_tracker_test.ts`
  - `worker/deno/tests/repo_fast_failure_issue_test.ts`
  - `worker/deno/tests/repo_fast_failure_fleet_backoff_5076_test.ts`
  - `worker/deno/tests/run_core_production_deps_fast_failure_test.ts`
  - `worker/deno/tests/idle_census_backed_off_wiring_2085_test.ts`
- `./quality.sh < /dev/null` on the head before the last review fix (9c0bb08):
  `Result: PASSED (with skipped checks)`. The gate itself skipped
  `config integration` and `checkov`; deno tests, lint, type check, fmt,
  semgrep, gitleaks and markdownlint all passed.
- New tests in `worker/deno/tests/repo_fast_failure_recovery_test.ts`:
  - Outcomes of a release write: refused edit (403), unreadable re-read (404),
    re-read with no body string, body changed (unheld and `skipped`), body
    changed to a repeat clone corruption (held).
  - Holds that are never released: repository failures at the threshold, a
    clone-corruption body, unreadable evidence (no edit).
  - Cache: replay inside the recheck window with no `gh` call, and the
    keep-last-good replay after a failed search.
  - A later breach then a second release keeps the first record.
  - `describeRepoFastFailureBackOffs` end to end.
  - Concurrent failures (48 admin refusals plus 3 repository failures another
    host records): at the body re-read, the hold stays with no edit and a
    fresh-cache lookup still holds; between the tally check and the edit, the
    body is released then restored to the original (2 edits, body equals the
    original) and a fresh-cache lookup still holds; a post-edit comment read
    that fails restores the body and warns "the repository stays held". The fake
    models the late comments without changing the body, as the writer does. All
    three were observed red with the two tally re-reads disabled.
  - The counts a release shows: five admin refusals plus two fleet-authored
    `setup` failures dated outside the window (in-window count 0, all-time
    repository count 2). The release record and the health line both say "2
    repository or unknown failures (threshold 3)" — the count the release
    decision compares with the threshold. Observed red with the in-window count
    displayed instead.
  - Review round (stateful GitHub fake plus the real writers): a repeat clone
    corruption escalated between the release re-read and edit stays held, also
    on a fresh-cache lookup; a released body whose clone escalation comment came
    later holds and gets its marker back; a restore that fails with HTTP 502
    after a late threshold breach leaves the released body, and the next
    fresh-cache lookup holds and writes the marker back; a sub-threshold failure
    recorded at the release re-read is named ("1 repository or unknown failure")
    in both the release record and the health line; a released tally under the
    threshold is not rewritten. The first four were observed red against the
    previous head.
  - The hold the lookup writes back onto a released tally states what the
    decision used (`formatRestoredTallyBackOffBody`): with 48 admin refusals,
    two setup failures older than the window and one inside it, the body says "3
    repository or unknown fast failures are recorded on this tally in all
    (threshold 3)" rather than "3 ... in the last 24 h"; with only a clone
    escalation comment it says a repeat clone corruption is escalated, not "0
    fast failures". Both assert the exact explanation and that a later fresh
    lookup still holds. Both were observed red against the previous head.
  - TDD: the first batch was observed red before implementing (8 failed on
    missing `released` / unequal summary lines); the clone-corruption re-read
    test was observed red (`backedOff` empty) before its fix.
- `worker/deno/tests/repo_fast_failure_issue_test.ts`:
  - New test: a breach on a released tally prepends the back-off and keeps the
    tally marker third.
  - Two pinned strings updated to the new emitted wording. The old wording was
    made false by this change; the positive pins still go red if the wording is
    dropped.
- `worker/deno/tests/repo_fast_failure_tracker_test.ts`: new literal
  summary-line cases for released, failed (cause shown) and skipped, plus a
  repository with both local state and a release.
- Existing tests edited:
  - `fleet backoff - legacy admin tallies release independent work on restart without deleting history`:
    kept its assertions (`backedOff` empty, `failedOwners` empty, marker
    comments unchanged). It now also asserts the exact released body and that
    only one edit happens across restarts.
  - `run_core_production_deps_fast_failure_test.ts`: the GitHub fake now models
    `issue view`/`issue edit` statefully. The health-line expectation becomes
    the release line on the first restart and `null` afterwards, because the
    issue requires truthful reporting of the released hold. The hold case
    (`setupFailures === 1`) still expects `backed off fleet-wide`.
- Not done or not checked:
  - No live GitHub issue was released.
  - Concurrent releases by two hosts were not exercised against GitHub. GitHub
    offers no compare-and-set on an issue body, so the body re-read and the pre-
    and post-edit tally reads narrow the race; the restore closes the
    comment-ordering case the review reproduced, but two hosts editing the body
    in the same instant could still interleave.
  - The owner's "host health failure" observation was not traced (see
    Undiscoverable Facts).
  - The final head was not re-reviewed after the last fix round, which corrected
    the explanation written when a lookup puts the hold back on a released
    tally.
