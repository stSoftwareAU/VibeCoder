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

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run`
  — reviewer: partial — reason: this diff only makes an unreadable advisory
  record fail the scheduled npm job; nested npm lockfiles and a Deno fleet
  template are still outstanding.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an npm advisory's CVE id is recorded as an alias`;
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an existing GHSA-only npm issue is updated in place when the CVE id appears`
  — reviewer: partial — reason: npm now aliases GHSA and CVE ids and keeps one
  issue when the CVE appears; exposure, fix-availability date and a
  public/private split are not recorded for npm, and cross-feed aliasing with
  the Dependabot feed is not done.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm advisory whose record does not answer is unknown and fails the run`
  — reviewer: partial — reason: an unanswered lookup is no longer reported as
  no-fix; the npm job still has no explicit recheck date and no
  active-exploitation escalation.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: an unsafe or missing cve_id makes the advisory unreadable and unknown`
  — reviewer: partial — reason: alias dedup and malformed or unavailable
  advisory records are tested for npm; concurrent filing, deadline transition
  and the fleet-repository demonstration are not.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: partial —
  reason: suitability logic is unchanged here (it now reads the record's
  `vulns`); npm still records no publication time or earliest eligibility for a
  deferred parent release.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — reviewer: missing — reason: no owner
  comment sets a deadline, and none is invented; the issue body still says "none
  defined by this workflow".
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/npm_audit_template_5717_test.ts`
  (earlier PR) — reviewer: missing — reason: this diff does not touch PR
  qualification; npm non-regression shipped earlier, and a too-young newly
  introduced npm version is still not failed.
- **partial** — Superseding owner clarification — 9 December 2026 (#5878) —
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: met — reason:
  the advisory-named fix path through `quarantine_exemption.ts` is unchanged and
  not regressed; the Deno native-resolver limitation is not addressed here.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no violations. Checked: edited expectations still go red without
  the change (`worker/deno/tests/npm_audit_track_5717_test.ts:215`, `:617`,
  `:625`, `:633`); a missing `cve_id` key is rejected, not read as none; refusal
  tests have a valid positive control; the CVE value is allow-listed before it
  reaches the marker; the new precondition (every advisory looked up) does not
  stop existing tests short; the persisted marker shape change has an
  in-place-update test; docs updated with no old wording left; Australian
  English. Review-enforced rules checked: dummy and "how" tests,
  over-engineering, documentation-drift tests (none added).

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
- `deno test --allow-all` over `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/npm_audit_template_5717_test.ts` and the five other tests
  that render the npm-audit template: 296 passed, 0 failed (executor run on the
  committed change).
- `./quality.sh < /dev/null` on `b580833ce4`: **PASSED (with skipped checks)**;
  config integration and checkov were skipped on this host.
