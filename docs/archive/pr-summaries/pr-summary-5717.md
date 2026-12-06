# PR Summary — Issue #5717: skip Dependabot alerts the advisory lifecycle already tracks

## Summary

Before this change, the `alert-feed` idle task filed its own issue for every new
high/critical Dependabot alert, deduplicating only against its own
`alert-fingerprint` markers. An advisory that the scheduled tracker
(`advisory-track`) already tracked therefore got a second issue. That duplicate
invites a `work-on` repair run on a no-fix advisory the lifecycle has
deliberately deferred.

The alert feed now skips such an alert. A Dependabot alert is skipped when an
open tracking issue (marker `vibe-advisory-track`), written by one of the
tracker's trusted logins, covers the same advisory and dependency:

- **Advisory:** the alert's GHSA id shares an id with the issue's aliases
  (`sharesAdvisory`, case-insensitive).
- **Dependency:** the alert's package maps to the issue's dependency key through
  the new `dependabotDependencyKey`. Dependabot `npm` maps to `npm:<package>`
  and `rust` to `crates.io:<crate>`. No other ecosystem matches.

The feed reads the tracker's own listing, `listTrackedAdvisories`. That listing
was moved out of `runAdvisoryTrack` and exported, and its behaviour and messages
are unchanged. The feed reads it only when an alert could match. A failed or
possibly truncated listing fails the run and files nothing, so an unread listing
can never produce a duplicate. Each skipped alert is noted in the run summary
with the covering issue number.

Earlier merged PRs #5765, #5782, #5794 and #5795 delivered the lifecycle, the
tracker, non-regression qualification, the introduced-version check and
yanked-pin retention. Several criteria are still partial or missing (see below).

Part of #5717.

## Spec

### Intent and Rationale

- The issue asks for "one deduplicated issue per canonical upstream advisory and
  affected dependency" and to "Reuse existing issues/markers and feeds". The
  Dependabot feed was the remaining source of a second issue for a tracked
  advisory.
- The tracker's own listing and the shared alias matcher are called, not copied
  (one owner per rule). The tracker and the feed therefore agree on which issues
  count and how ids compare.

### Essential Design Decisions

- **Fail closed.** If the tracking-issue listing cannot be read, the whole
  alert-feed run fails, including code-scanning alerts that the lifecycle never
  covers. The alternative was to file anyway and risk the duplicate. The issue
  says errors fail closed. The cost is that a repository with 1000 or more open
  issues and an npm or rust alert gets no `alert-feed` filings until it falls
  below the limit.
- **Matched only where the lifecycle tracks.** Only npm and crates.io are
  matched, since those are the only ecosystems the tracker scans. Only the
  alert's GHSA id is compared, because `dependabot_alerts.ts` keeps no CVE id. A
  tracking issue whose aliases include no GHSA id therefore still gets an
  `alert-feed` issue, as it did before this change.
- **Only the tracker's trusted logins count** (`DEFAULT_TRUSTED_AUTHORS`, now
  exported). A marker planted in an issue by anyone else cannot suppress an
  alert.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c10d98c0f517 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  - #5765, #5782, #5794 and #5795 (all merged) delivered earlier parts.
    #5752/#5755/#5778 (Issue #5751) own version selection.
  - This diff does not touch the INCOMPLETE path
    (`worker/deno/commands/notify_audit_failure.ts`).
- I first considered making the Rust fleet `cargo-audit` template fix-aware. It
  would need the Cargo reverse-reachability exposure rule (`cargoExposure`,
  `qualifyMergeCandidate`) re-coded in workflow shell. That is a second copy of
  the rule in another language, so I left it for a design that keeps one owner.
- Dependabot names Cargo crates `rust`: this is the GitHub advisory database's
  ecosystem name. I did not observe a live alert in this run, because the `gh`
  API was rate-limited.
- Both reviewer agents failed on their configured model with
  `You've reached your Fable limit … (error type rate_limit, HTTP 429)`. I
  re-dispatched them on Opus with the same brief.

## Evidence

Backend only; there are no UI files.

```mermaid
flowchart TD
    A[Dependabot alerts] --> B{any npm/rust alert<br/>with a recognised id?}
    B -->|no| F[file untracked alerts as before]
    B -->|yes| L[listTrackedAdvisories<br/>trusted authors only]
    L -->|failed or truncated| X[run fails, nothing filed]
    L -->|ok| S{same key and<br/>shared advisory id?}
    S -->|yes| N[skip, note covering issue]
    S -->|no| F
```

- **Red run:** I wrote the new tests before the implementation. Against the
  unchanged production code, both test files failed at import because
  `dependabotDependencyKey` and `splitLifecycleTrackedAlerts` did not exist yet.
  Against the base, the Standards reviewer reports the behaviour tests "skips a
  tracked advisory", "rust alerts match", "a failed listing fails closed" and "a
  full listing page fails closed" as red.
- **Guard check:** I removed the ecosystem half of the listing guard
  temporarily. "an untracked ecosystem is filed even when the listing is
  unreadable" failed, the only failure in its file. With the guard restored, all
  pass.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - a failed listing fails closed`
  — reviewer: partial — reason: no fleet workflow template uses the gate, and
  the Rust fleet `cargo-audit` template still runs plain `cargo audit`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/lib/idle_task_templates/alert_feed_template.ts`,
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - skips a tracked advisory, files the rest`
  — reviewer: partial — reason: the Dependabot feed still reads high/critical
  only and does not feed the lifecycle. A tracker with no GHSA alias is still
  shadowed by an `alert-feed` issue. A retained yanked finding files no issue.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_track_test.ts` (earlier PRs) — reviewer: missing —
  reason: this diff adds only one thing here. A deferred tracking issue is no
  longer shadowed by an `alert-feed` issue that would invite a repair run. The
  deferral itself came from #5765. Still missing: a removal/replacement proposal
  path and a remediation deadline, and the retained yanked recheck date is not
  scheduled.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/alert_feed_template_test.ts::alert-feed lifecycle dedup - advisory ids match case-insensitively`,
  `worker/deno/tests/advisory_identity_test.ts::dependabotDependencyKey maps Dependabot ecosystems to lifecycle keys`
  — reviewer: partial — reason: there is no demonstration on a representative
  Deno/Rust fleet repo, and no test of concurrent filing across separate tracker
  runs.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (earlier PRs) —
  reviewer: missing — reason: this diff adds nothing here (earlier PRs delivered
  selection). No command reads an emergency exception, and the override rules
  have not been reconciled with the owner.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — reviewer: met — reason: the reviewer said "met
  as far as this diff goes", because no SLA is invented. Nothing shows an
  owner-agreed numerical deadline, and only the owner can supply one, so I keep
  this missing.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`
  (earlier PRs) — reviewer: missing — reason: this diff adds nothing here
  (earlier PRs delivered qualification). The retained yanked line is not filed
  as an issue, and `Cargo.lock` feature changes are not compared. Nothing yet
  demonstrates an unrelated PR merging on a policy pass.
- **unrequested** — `DEFAULT_TRUSTED_AUTHORS` exported from
  `worker/deno/lib/advisory_track.ts` and the throwing-to-`GhRunner` adapter in
  `alert_feed_template.ts` — reviewer: unrequested — reason: plumbing so the
  feed reuses the tracker's listing and trusted logins instead of copying them;
  the reviewer called both traceable.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — compound listing guard tested on one half only — evidence:
  `worker/deno/tests/alert_feed_template_test.ts` — reason: fixed in this diff
  (split into "an untracked ecosystem is filed even when the listing is
  unreadable" and "an unrecognised advisory id is filed even when the listing is
  unreadable").
- **violation** — "how" assertion on the tracker-listing call count — evidence:
  `worker/deno/tests/alert_feed_template_test.ts` — reason: fixed in this diff.
  The two tests now make the listing fail and assert the run succeeds and files
  the alert.
- **violation** — full-page refusal test did not assert the truncation rule —
  evidence: `worker/deno/tests/alert_feed_template_test.ts` — reason: fixed in
  this diff. The test asserts `may be truncated`, and a 999-entry allowed
  control was added.
- **clean** — "Check where you insert" (review-enforced) at every hunk boundary;
  fail-loud listing; one owner for the listing and trusted logins;
  trusted-author filtering; untrusted fields through `inlineAlertField`;
  failure-reason test asserts the cause; docs and prompt claims match head code;
  Australian English. The reviewer's optional notes were also fixed: the unused
  `listTrackedAdvisoriesFn` seam was removed, and the `renderAlertFeedSummary`
  doc comment now names the new notes.

## Test Plan

- `worker/deno/tests/alert_feed_template_test.ts` — added tests that drive
  `createAlertFeedTemplate(...).runTask` with the existing gh stub. Tracker
  bodies come from the real `renderTrackingMarker`.
  - "skips a tracked advisory, files the rest": allowed control in the same run.
  - "an untrusted tracker author does not suppress".
  - "a different package does not suppress".
  - "rust alerts match crates.io trackers".
  - "advisory ids match case-insensitively".
  - "a failed listing fails closed": asserts the `HTTP 502` cause and zero
    creates.
  - "a full listing page fails closed": asserts `may be truncated`.
  - "a listing just under the page limit is trusted".
  - "an untracked ecosystem is filed even when the listing is unreadable" and
    "an unrecognised advisory id is filed even when the listing is unreadable".
  - Pure test "splitLifecycleTrackedAlerts - lowest issue number wins and order
    is kept".
  - The diff edits no existing test's expectation. It only adds a
    `number,body,author` branch to `makeGhStub`, which existing fixtures never
    reach.
- `worker/deno/tests/advisory_identity_test.ts::dependabotDependencyKey maps Dependabot ecosystems to lifecycle keys`
  covers npm, `Rust` (case), pip and an empty package.
- `worker/deno/tests/advisory_track_test.ts` passes unchanged, so moving the
  listing into `listTrackedAdvisories` kept every message and its ordering.
- `deno test --no-check -A` over `tests/alert_feed_template_test.ts`,
  `tests/alert_feed_dedup_test.ts`, `tests/advisory_track_test.ts` and
  `tests/advisory_identity_test.ts`: 88 passed, 0 failed.
- `./quality.sh < /dev/null`: passed (exit 0), including deno tests, lint, type
  check, fmt, semgrep, gitleaks and markdownlint. Two checks were skipped by the
  gate itself: config integration (no `.config.json`) and checkov (no checkov on
  PATH; the CI checkov job stays authoritative).
