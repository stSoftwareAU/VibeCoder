# PR Summary — Issue #5717: the npm track job records CVE aliases

## Summary

Before this change, the scheduled `track` job in the fleet `npm-audit` workflow
template (`worker/deno/lib/workflow_definitions.ts`, spec `npmAudit`) recorded
only the GHSA id as an advisory alias. npm audit reports no CVE id, and
`docs/ADVISORY-LIFECYCLE.md` said so. Criterion 2 asks for CVE/GHSA/RUSTSEC
aliases. This PR makes four changes:

- It looks up every advisory in the GitHub advisory database
  (`gh api advisories/<GHSA>`), not only those with a candidate fix, and reads
  its `cve_id`: `null`, or a string matching `^CVE-[0-9]{4}-[0-9]{4,7}$`.
- It records the CVE id beside the GHSA id in two places: the tracking marker's
  `aliases` and the `- Advisory aliases:` line. It also adds a `- CVE id:` line,
  which reads the id, "none assigned in the GitHub advisory database", or
  "unknown (the GitHub advisory database did not answer)".
- An advisory becomes `unknown` whatever its fix state when its record does not
  answer, is unreadable, or carries a missing or unsafe `cve_id`. The issue is
  created if it is absent, an existing one is left as it is, and the run fails.
  The lookup warning now says the advisory's "aliases and fix are unknown". The
  shared final error of `advisoryTrackingIssues` now reads "the fix or aliases
  of an advisory could not be determined".
- It updates `docs/ADVISORY-LIFECYCLE.md` to match.

The other criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- npm tracking issues could not be matched to CVE-keyed reports. This job
  already queries the GitHub advisory database for patched versions, so reading
  `cve_id` from the same record adds no new source and no new permission.

### Essential Design Decisions

- An unanswered advisory lookup now fails the run for a `deferred` (no-fix)
  advisory too, rather than writing an issue without its CVE alias. This follows
  two criteria: "errors fail closed" (criterion 1) and "do not call unknown
  status no-fix" (criterion 3). A GitHub advisory database outage therefore
  fails the weekly scheduled run. Pull request checks are not affected.
- An existing issue with only the GHSA id is matched by key and the shared GHSA
  alias, so it is updated in place to gain the CVE alias. No duplicate is filed
  and no promotion comment is posted.
- The CVE value is checked against an allow-list before it reaches the
  HTML-comment marker. A value outside the pattern makes the advisory unknown.
- An earlier commit on this branch gave deferred fleet issues a review date in
  jq. It was removed before this PR, for three reasons from the Standards
  reviewer:
  - It restated `recheckFor` (`worker/deno/lib/advisory_lifecycle.ts`), and no
    test checked that the two copies agree.
  - It changed Cargo issue bodies with no Cargo test.
  - The date moved with the real clock.

  Fleet issues keep `recheck=""` and "Next review: every scheduled run of this
  workflow", as on main.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@4ffa56453203 — since
  2026-12-01T18:58:25Z (issue opened) — 8 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE.
  - **Classification: partially superseded.** Earlier parts were delivered by
    #5765, #5805, #5886 and the later merged PRs for this issue (#5874, #5881,
    #5888, #5898). #5752 and #5755 (Issue #5751) moved minimum age to selection
    time.
  - I judged the listed commits from their subjects and the head code. I did not
    re-read each one through the API in this run, and none of them touches the
    npm track step's alias handling.
  - The worker's record did not check `notify_audit_failure.ts` or
    `quarantine_exemption.ts`. This diff touches neither.
- The real record for GHSA-xvch-5gv4-984h (minimist) has the `cve_id`
  `CVE-2021-44906`. The tests use that pair.
- Both reviewers were first dispatched on the Fable model and were refused with
  HTTP 429 ("You've reached your Fable limit"). They then ran on Opus.
- A previous run's PR creation failed with a GitHub GraphQL error ("Something
  went wrong while executing your query"). The branch was already pushed.

## Evidence

This is a backend workflow-template, test and docs change. It touches no UI
files.

```mermaid
flowchart TD
    G["groups per GHSA + package"] --> A["gh api advisories/GHSA (every advisory)"]
    A -->|"no answer, unreadable, bad cve_id"| U["unknown: issue created if absent,<br/>existing left as is, run fails"]
    A -->|"cve_id string"| C["aliases = GHSA, CVE<br/>- CVE id: CVE-…"]
    A -->|"cve_id null"| N["aliases = GHSA<br/>- CVE id: none assigned"]
    C --> R["advisoryTrackingIssues('npm', …)"]
    N --> R
    R --> I["create / update in place / promote / close"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns; run independent
  inventories/jobs in parallel; keep scheduled scans to detect disclosures
  between merges, never as a substitute for PR audit or a deployment gate —
  evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run`
  — reviewer: partial — reason: this diff makes an unanswered or malformed
  advisory record fail closed for every npm advisory. Rolling the fleet
  templates out to the fleet repos is not shown in this diff.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an npm advisory's CVE id is recorded as an alias`,
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an existing GHSA-only npm issue is updated in place when the CVE id appears`
  — reviewer: partial — reason: npm issues now carry GHSA and CVE aliases and
  are deduplicated in place. Fleet issue bodies still lack exposure, a fix
  availability date, a remediation deadline under the canonical policy (no
  numerical deadline is agreed) and a public/private split of sensitive detail.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date rather than burning agent
  tokens attempting the impossible — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: npm advisory with no fix is tracked once and deduplicated`,
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run`
  — reviewer: partial — reason: an unknown lookup now fails the run instead of
  being counted as no-fix. Fleet issue bodies still have no recheck date, no
  active-exploitation escalation and no remediation deadline, because the owner
  has not agreed a deadline.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue, newly fixable
  promotes existing issue, deadline transition, mixed fixable/unfixable
  findings, unaffected versions, malformed/empty/unavailable feed, no stale
  results, PR unchanged-lock check required, concurrent filing, safe
  permissions, no duplicate post-merge validation — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts`,
  `worker/deno/tests/npm_audit_template_5717_test.ts` — reviewer: partial —
  reason: the tests cover dedup, CVE/GHSA aliases, unfixable findings that still
  file an issue, promotion, and malformed or unavailable feeds. No test covers a
  deadline transition or concurrent filing, and there is no recorded
  demonstration on VibeCoder or on a Deno/Rust fleet repo.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule. The jq review date restated
  `recheckFor` with no parity test — evidence:
  `worker/deno/lib/workflow_definitions.ts:543` — reason: fixed in this diff
  (the review date was removed, so fleet issues keep `recheck=""` as on main).
- **violation** — A changed shared helper changed Cargo issue bodies with no
  Cargo test — evidence: `worker/deno/lib/workflow_definitions.ts:547` — reason:
  fixed in this diff (the helper's body is back to main's apart from the
  reworded error, and the Cargo tests match that error's "could not be
  determined").
- **violation** — The tests were not repeatable: the review date followed the
  real clock across midnight UTC — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts:204` — reason: fixed in this
  diff (the date was removed, so the body no longer changes with the day).
- **violation** — A new case re-reads the text it reaches: the lookup warning
  and the final error still said "fix" only — evidence:
  `worker/deno/lib/workflow_definitions.ts:1517` — reason: fixed in this diff
  (both reworded, and asserted in full by "a deferred npm advisory whose record
  does not answer is unknown and fails the run").
- **clean** — The reviewer found these compliant:
  - Australian English.
  - Fail loud: a missing `cve_id` is refused and tested as a refusal.
  - The CVE allow-list runs before the marker.
  - Refusal tests change only the probed value from an accepted record.
  - New tests go red on base, and positive controls are present.
  - The review-enforced rules hold: no dummy or "how" tests, and "Check where
    you insert".
  - The docs no longer say "GHSA only".
  - The persisted marker shape is unchanged.

## Test Plan

- `worker/deno/tests/npm_audit_track_5717_test.ts` has four new tests:
  - "an npm advisory's CVE id is recorded as an alias": `CVE-2021-44906` appears
    in the marker's aliases, the `- Advisory aliases:` line and the `- CVE id:`
    line.
  - "an existing GHSA-only npm issue is updated in place when the CVE id
    appears": the issue keeps its number, there is still one issue and no
    comment, and a third run changes nothing.
  - "a deferred npm advisory whose record does not answer is unknown and fails
    the run":
    - The run exits 1.
    - The output holds the full warning "…its aliases and fix are unknown" and
      the full error "the fix or aliases of an advisory could not be
      determined…".
    - The state is `unknown`, and the body has `- CVE id: unknown (…)`.
    - Positive control: with the record served, the run exits 0 and the state is
      `deferred`.
  - "an unsafe or missing cve_id makes the advisory unreadable and unknown": an
    unsafe string (`CVE-2021-1" --> x`), a numeric value and a missing key each
    fail the run. The valid record is the positive control.
- Edited existing expectations in the same file:
  - The fixture's advisory record now carries `cve_id: null`, as the real API
    always does.
  - The no-fix dedup test's full body gains the `- CVE id: none assigned …`
    line, so the `First seen` index moves from 8 to 9. Line 9 must match
    `^- First seen: (\d{4}-\d{2}-\d{2})$` in full, so the label is still checked
    and the date check is stricter than the old
    `startsWith("- First seen: 20")`. The captured date is then used to compare
    the marker exactly and to expect `- First seen: <date>` in the full body.
    Every other line it asserted is kept. Red-checked: changing the label to
    `- Xirst seen:` in `advisoryTrackingIssues` makes this test fail.
  - The three lookup-failure cases (404, no `first_patched_version`, another id)
    expect the reworded note "…so the advisory's aliases and fix cannot be
    verified". Their exit-code, state and unchanged-issue assertions are kept.
  - The promotion test also asserts `recheck=""` and "every scheduled run of
    this workflow" after promotion.
  - No assertion was removed without a replacement.
- From `worker/deno` I ran `deno test --allow-all` on the final change over five
  test files. All passed: 197 passed, 0 failed.
  - `tests/npm_audit_track_5717_test.ts`
  - `tests/npm_audit_template_5717_test.ts`
  - `tests/cargo_audit_template_5717_test.ts`
  - `tests/workflow_definitions_test.ts`
  - `tests/advisory_lifecycle_test.ts`
- I also ran four other tests that render the npm-audit template: 183 passed, 0
  failed.
  - `tests/audit_template_ready_for_review_5717_test.ts`
  - `tests/purge_stale_workflow_issues_test.ts`
  - `tests/setup_workflow_sync_test.ts`
  - `tests/workflow_auditor_test.ts`
- `./quality.sh < /dev/null` on `beb975839`: **PASSED (with skipped checks)**.
  Config integration and checkov were skipped on this host.

Not done: no fleet repo was demonstrated, and no remediation deadline was
introduced, because the owner has not agreed one. The Cargo track path has no
new test because its output is unchanged apart from the reworded final error.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
