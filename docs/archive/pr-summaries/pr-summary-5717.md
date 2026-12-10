# PR Summary — Issue #5717: the npm track job records CVE aliases

## Summary

The fleet `npm-audit` workflow template's scheduled `track` job
(`worker/deno/lib/workflow_definitions.ts`, spec `npmAudit`) recorded only the
GHSA id as an advisory alias, because npm audit reports no CVE id
(`docs/ADVISORY-LIFECYCLE.md` said so). Criterion 2 asks for CVE/GHSA/RUSTSEC
aliases. This PR:

- looks up every advisory in the GitHub advisory database
  (`gh api advisories/<GHSA>`), not only those with a candidate fix, and reads
  its `cve_id` (null, or a string matching `^CVE-[0-9]{4}-[0-9]{4,7}$`);
- records the CVE id beside the GHSA id in the tracking marker's `aliases` and
  the `- Advisory aliases:` line, and adds a `- CVE id:` line (the id, "none
  assigned in the GitHub advisory database", or "unknown (the GitHub advisory
  database did not answer)");
- makes an advisory whose record does not answer, is unreadable, or carries a
  missing or unsafe `cve_id` `unknown`, whatever its fix state: the issue is
  created if absent, an existing one is left as it is, and the run fails;
- gives a `deferred` advisory (cargo and npm, through the shared
  `advisoryTrackingIssues` helper) a review date: the marker's `recheck` field
  and the `- Next review:` line carry the scan day plus
  `DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours, the next weekly run); actionable
  and unknown advisories keep `recheck=""` and "every scheduled run of this
  workflow";
- updates `docs/ADVISORY-LIFECYCLE.md`.

The other criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- npm issues could not be matched to CVE-keyed reports. The GitHub advisory
  database is already queried by this job for patched versions, so reading
  `cve_id` from the same record adds no new source or permission.

### Essential Design Decisions

- An unanswered advisory lookup now fails the run for a `deferred` (no-fix)
  advisory too, rather than writing an issue without its CVE alias: "errors fail
  closed" (criterion 1) and "do not call unknown status no-fix" (criterion 3). A
  GitHub advisory database outage therefore fails the weekly scheduled run; pull
  request checks are not affected.
- Existing GHSA-only issues are matched by key and the shared GHSA alias, so
  they are updated in place to gain the CVE alias; no duplicate is filed and no
  promotion comment is posted.
- The CVE value is allow-listed before it reaches the HTML-comment marker; a
  value outside the pattern makes the advisory unknown.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@33c98de47819 — since
  2026-12-01T18:58:25Z (issue opened) — 8 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE. **Classification: partially
  superseded**: #5765, #5805, #5886 and later PRs for this issue delivered
  earlier parts; #5752/#5755 (Issue #5751) moved minimum age to selection. The
  listed commits were judged from their subjects and the head code, not re-read
  one by one through the API in this run; none touches the npm track step's
  alias handling. `notify_audit_failure.ts` and `quarantine_exemption.ts` were
  not checked by the record; this diff touches neither.
- The real record for GHSA-xvch-5gv4-984h (minimist) has `cve_id`
  `CVE-2021-44906`; the tests use that pair.
- Both reviewers were first dispatched on the Fable model and refused with HTTP
  429 ("You've reached your Fable limit"); they ran on Opus.

## Evidence

Backend workflow-template, test and docs change; no UI files.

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

## Test Plan

- `worker/deno/tests/npm_audit_track_5717_test.ts`, four new tests:
  - "an npm advisory's CVE id is recorded as an alias": `CVE-2021-44906` appears
    in the marker's aliases, the `- Advisory aliases:` line and `- CVE id:`.
  - "an existing GHSA-only npm issue is updated in place when the CVE id
    appears": same issue number, one issue, no comment; a third run changes
    nothing.
  - "a deferred npm advisory whose record does not answer is unknown and fails
    the run": exit 1, the warning naming the id and the final unknown error,
    state `unknown`, `- CVE id: unknown (…)`; positive control: the served
    record gives exit 0 and `deferred`.
  - "an unsafe or missing cve_id makes the advisory unreadable and unknown": an
    unsafe string (`CVE-2021-1" --> x`), a numeric value and a missing key each
    fail the run; the valid record is the positive control.
- Edited existing expectations in the same file: the fixture's advisory record
  now carries `cve_id: null`, as the real API always does. The no-fix dedup
  test's full body gains the `- CVE id: none assigned …` line (the `First seen`
  index moves from 8 to 9); every other line it asserted is kept. The three
  lookup-failure cases (404, no `first_patched_version`, another id) expect the
  reworded note "…did not answer, so the advisory's aliases and fix cannot be
  verified"; their exit-code, state and unchanged-issue assertions are kept.
- Recheck date: "npm advisory with no fix is tracked once and deduplicated" now
  asserts the full marker with `recheck` = first-seen day + 7 days and the dated
  `- Next review:` line (red with the template change reverted); "a deferred npm
  issue is promoted once …" asserts `recheck=""` and "every scheduled run of
  this workflow" after promotion. The npm track, cargo and npm template,
  workflow-definitions, required-status-check, advisory-track and
  advisory-lifecycle tests: 240 passed, 0 failed.
- `deno test --allow-all` over `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/npm_audit_template_5717_test.ts` and the five other tests
  that render the npm-audit template: 296 passed, 0 failed (executor run on the
  committed change).
- `./quality.sh < /dev/null` on `b580833ce4`: **PASSED (with skipped checks)**;
  config integration and checkov were skipped on this host.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns; run independent
  inventories/jobs in parallel; keep scheduled scans to detect disclosures
  between merges, never as a — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run; worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an unsafe or missing cve_id makes the advisory unreadable and unknown`
  — reviewer: partial — reason: this diff makes an unanswered or malformed
  advisory record fail closed for every npm advisory. The diff does not show the
  fleet templates being rolled out to repos or reusable fleet patterns beyond
  cargo-audit and npm-audit being migrated.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs, capture
  affected resolved versions/inventories, source URL, severity, exposure, first
  seen, verif — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an npm advisory's CVE id is recorded as an alias; worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an existing GHSA-only npm issue is updated in place when the CVE id appears; worker/deno/tests/npm_audit_track_5717_test.ts::Iss`
  — reviewer: partial — reason: npm issues now carry GHSA and CVE aliases and
  are deduplicated in place, and only the scheduled job can write issues. The
  fleet issue body still has no fix availability date, no remediation deadline
  under a canonical policy, and no public/private split of exposure detail.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date rather than burning agent
  tokens attempting the impossible. Recheck on subsequent scans/schedule; when a
  verified fix appears update the SAME issue, clear defer marker, assign
  actionabl — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: npm advisory with no fix is tracked once and deduplicated; worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm issue is promoted once when a semver-compatible fix appears; worker/deno/lib/workflow_definitions.ts (ad`
  — reviewer: partial — reason: deferred fleet issues now carry a recheck date
  that is cleared when the same issue is promoted, and an unknown status fails
  the run instead of counting as no-fix. Fleet issue bodies have no
  active-exploitation escalation, and promotion assigns no remediation deadline
  because no agreed policy deadlin
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue, newly fixable
  promotes existing issue, deadline transition, mixed fixable/unfixable
  findings, unaffected versions, malformed/empty/unavailable feed, no stale
  results, PR unchanged — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts; worker/deno/tests/cargo_audit_template_5717_test.ts; worker/deno/tests/npm_audit_template_5717_test.ts; docs/ADVISORY-LIFECYCLE.md`
  — reviewer: partial — reason: tests cover dedup, CVE/GHSA aliases, unfixable
  findings filing an issue, promotion and malformed or unavailable feeds. No
  test covers a deadline transition or concurrent filing, and there is no
  recorded demonstration on VibeCoder or on a Deno/Rust fleet repo.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Checked and compliant: Australian English in docs, comments and
  identifiers; TDD (the edited no-fix dedup test fails with the template change
  reverted, and new tests carry positive controls); fail-loud error handling (an
  unreadable advisory or cve_id fails the run and changes no issue); DRY (the
  rev
