# PR Summary — Issue #5717: fleet tracking issues get a review date and a fix availability date

## Summary

Before this change, the shared `advisoryTrackingIssues` helper in
`worker/deno/lib/workflow_definitions.ts` gave every deferred (no-fix) tracking
issue from the fleet `cargo-audit` and `npm-audit` templates an empty
`recheck=""` and "Next review: every scheduled run of this workflow". Criterion
3 asks a deferred issue to carry a recheck date. This PR makes these changes:

- A `deferred` advisory now gets a review date in the marker's `recheck` field
  and on the `- Next review:` line. The date is midnight UTC on the scan day
  plus `DEFAULT_REVIEW_INTERVAL_HOURS` (168 hours), imported from
  `worker/deno/lib/advisory_lifecycle.ts`.
- `actionable` and `unknown` advisories still carry `recheck=""` and "every
  scheduled run of this workflow". Promotion therefore clears the date.
- A run on a later day that still finds the advisory `deferred` moves the date
  on and updates the same issue in place. A run that finds it `unknown` leaves
  the issue and its date as they are, and fails.
- Parity tests check that the jq date matches the owner `recheckFor` for the
  no-patch case. A fake `date` and a pinned scan day keep every track test off
  the real clock.
- Each tracking issue now has a `- Fix availability date:` line (criterion 2).
  An `actionable` advisory shows the day of the first scan that found a suitable
  fix. That is the promotion day for a deferred issue, or the scan day for a new
  issue. Later scans read the day back from the existing body and keep it, so
  they do not rewrite the issue. A `deferred` advisory reads "none (no suitable
  fixed version is verified yet)" and an `unknown` one reads "unknown (the fix
  could not be determined)".
- The `cargo-audit` tracking issue now records the advisory's severity and
  source URL (criterion 2). Before, it carried neither. Severity is the CVSS
  vector from `cargo audit`, checked against a CVSS-shaped allow-list. A missing
  or odd value reads "none given by the advisory". The source URL is the RustSec
  page for a `RUSTSEC-` id, otherwise the OSV page.
- `docs/ADVISORY-LIFECYCLE.md` describes the review date and the fix
  availability date.
- `docs/ADVISORY-LIFECYCLE.md` has a new `## Migration` section (criterion 4).
  It records that VibeCoder is already migrated. It says a fleet repository is
  not migrated automatically, because the workflow auditor counts any matching
  audit workflow as present. It lists the steps to replace that workflow with
  the `cargo-audit` or `npm-audit` template and explains how existing tracking
  issues are reused: in place when the key matches and an alias is shared. It
  also notes that no Deno fleet template exists and that no fleet migration is
  recorded yet.

All four criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- A deferred issue with no date said nothing about when it would be looked at
  again. The scheduled run already rechecks every week, so the date records that
  review. It does not add a new schedule.

### Essential Design Decisions

- The date is computed in jq because the workflow step cannot call TypeScript.
  This restates `recheckFor`. The interval constant is imported from the owner,
  and parity tests in both template test files call `recheckFor` and compare its
  value with a literal (`2026-12-08T00:00:00Z`) and with the issue body.
- The fleet templates have no too-young candidate state, so only the
  one-interval branch of `recheckFor` applies. The `eligibleAt` branch is not
  restated, and no test covers it in jq.
- The date is truncated to the scan day so that two runs on the same day do not
  rewrite the issue.
- The fix availability date lives in the body, not the marker, so the marker
  shape and its reader regex stay as they are. The reader takes the date only
  when the line holds a `YYYY-MM-DD` day. A deferred issue's "none" therefore
  reads as no date, and the promotion records the scan day. The date is the day
  this workflow first saw the fix, not the upstream release date. An actionable
  issue filed before this line existed gets the day of its next scan.
- The persisted marker shape is unchanged: `recheck` was already in the marker,
  and the reader matches any value up to 200 characters. An existing
  `recheck=""` issue is matched and updated in place.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5132b44ec6fe — since
  2026-12-01T18:58:25Z (issue opened) — 8 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE.
  - `main@5132b44ec6fe` (#5911, Issue #5896) is the one commit main gained since
    this branch's earlier base. It touches review-scope and credential test
    files only, none named by this issue, and is merged into this branch.
  - **Classification: partially superseded.** Earlier parts were delivered by
    #5765, #5805 and #5886, and by later merged PRs for this issue. #5752 and
    #5755 (Issue #5751) moved minimum age to selection time.
  - Each listed commit was read through `gh api repos/…/commits/<sha>`, and the
    compare API shows all eight are ancestors of this branch's base. Only
    `f3bbfe5c4a11` (#5755) touched `workflow_definitions.ts`, and its change is
    already on the base; none contradicts the review date added here.
  - The worker's record did not check `notify_audit_failure.ts` or
    `quarantine_exemption.ts`. This diff touches neither.
- Earlier reviewer dispatches on the Fable model were refused with HTTP 429. The
  final reviews ran on the defined `spec-reviewer` and `standards-reviewer`
  agents.
- `docs/archive/handover/issue-5717.md` changed on this branch because the
  worker rewrote its handover note after an interrupted run. This pass did not
  edit it.

## Evidence

This is a backend workflow-template, test and docs change. It touches no UI
files.

```mermaid
stateDiagram-v2
    [*] --> deferred: scan finds no suitable fix
    deferred --> deferred: later-day scan, recheck = day + 168h
    deferred --> actionable: suitable fix found, recheck cleared
    deferred --> deferred: unknown scan, issue and date left, run fails
    actionable --> [*]: closed when no longer reported
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's
  own audit workflow and reusable fleet patterns; run independent
  inventories/jobs in parallel; keep scheduled scans to detect disclosures
  between merges, never as a substitute for PR audit or a deployment gate.
  Distinguish scanner/registry errors or malformed results from successfully
  scanned no-fix advisories; errors fail closed. Prefer structured scanner
  output; no blanket continue-on-error — evidence:
  `worker/deno/tests/audit_template_ready_for_review_5717_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a candidate scan error fails closed`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: an unreadable or inconsistent result fails closed`,
  `worker/deno/tests/osv_advisory_scan_test.ts`, `docs/ADVISORY-LIFECYCLE.md` —
  reviewer: partial — reason: VibeCoder's own workflows are migrated. Every
  non-draft PR is qualified with no `paths` filter, inventories run as a
  parallel matrix, `deno-audit` runs only on the schedule, errors fail closed,
  and there is no `continue-on-error`. The fleet side is not delivered. There is
  no Deno fleet audit template (`deno-quality` and `deno-outdated` have no audit
  step). A fleet repository with an older audit workflow is not offered the
  current templates, so none is migrated (`docs/ADVISORY-LIFECYCLE.md`
  `## Migration`). The `cargo-audit` and `npm-audit` templates audit only the
  root `Cargo.lock` and `package-lock.json`, so nested lockfiles are not
  inventoried. `java-dependency-check` only gained the `ready_for_review`
  trigger and still writes an HTML report with no structured result.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs, capture
  affected resolved versions, source URL, severity, exposure, first seen,
  verified fixed version (or none/unknown), fix availability date, remediation
  deadline per canonical policy, and next review — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: promotion records the npm fix availability date and later scans keep it`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a cargo tracking issue records the advisory's severity and source URL`
  — reviewer: partial — reason: the fix availability date, Cargo severity and
  source URL, and next review are now recorded. The body still reads
  "Remediation deadline: none defined by this workflow", because no deadline
  policy is agreed. Neither the npm nor the Cargo body has an exposure field,
  and the fleet bodies do not mark internal vulnerabilities or withhold exposure
  detail in public repos.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer with a recheck date; when a verified fix appears update the
  SAME issue, clear the defer marker, assign severity/priority and remediation
  deadline; escalate active exploitation; close only on fresh evidence —
  evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm issue's review date matches recheckFor`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: a promoted cargo issue records and keeps its fix availability date`
  — reviewer: partial — reason: the recheck date, promotion of the same issue,
  clearing of the date and the fix date are done. Promotion still sets no
  severity, priority or remediation deadline. The fleet templates have no
  active-exploitation escalation; `knownExploited` exists only in VibeCoder's
  own `advisory_lifecycle.ts`.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue, newly fixable
  promotes existing issue, deadline transition, mixed fixable/unfixable
  findings, unaffected versions, malformed/empty/unavailable feed, no stale
  results, PR unchanged-lock check required, concurrent filing, safe
  permissions, no duplicate post-merge validation; document migration and
  demonstrate on VibeCoder and a Deno/Rust fleet repo — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: migration is now documented (`docs/ADVISORY-LIFECYCLE.md`
  `## Migration`, checked against the templates and the auditor by the
  reviewer). Still outstanding: no deadline-transition test, because no
  numerical deadline exists. No run on VibeCoder or a representative Deno/Rust
  fleet repo is recorded, and there is no Deno fleet template to migrate to.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Tests must control the clock: the repeated-run tests at
  `worker/deno/tests/cargo_audit_template_5717_test.ts:866` and
  `worker/deno/tests/npm_audit_track_5717_test.ts:818` read the real date and
  could fail across midnight UTC — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts:818` — reason: fixed in this
  diff (both environment factories pin a scan day, so every track test is off
  the real clock).
- **violation** — A doc sentence said every run that still finds the advisory
  `deferred` moves the date, but a same-day run changes nothing — evidence:
  `docs/ADVISORY-LIFECYCLE.md` — reason: fixed in this diff (scoped to a run on
  a later day, and the same-day case is stated).
- **violation** — The PR summary described the review date as removed —
  evidence: `docs/archive/pr-summaries/pr-summary-5717.md` — reason: fixed in
  this diff (rewritten for the head).
- **violation** — Changing the shape of persisted data: no test seeded an issue
  body in the old shape (without the fix availability line) — evidence:
  `worker/deno/lib/workflow_definitions.ts:538` — reason: fixed in this diff
  ("an actionable npm issue filed before the fix availability line gets its next
  scan day").
- **violation** — Documentation accuracy: the doc quoted the `unknown` fix date
  as only "unknown" and left out promotion from `unknown` — evidence:
  `docs/ADVISORY-LIFECYCLE.md` — reason: fixed in this diff (quoted in full, and
  promotion from `deferred` or `unknown` is named).
- **violation** — Correctness: the CVSS allow-list capped a vector at 20 metric
  groups, so a full vector with temporal and environmental metrics would read
  "none given" — evidence: `worker/deno/lib/workflow_definitions.ts:920` —
  reason: fixed in this diff (cap raised to 40 groups).
- **violation** — Test quality: the OSV source URL branch and a null `cvss` were
  untested, and a variable name was misleading — evidence:
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reason: fixed in this
  diff ("a cargo advisory without a RustSec id links its OSV page", a null
  `cvss` case, and the variable renamed).
- **clean** — The reviewer found these compliant:
  - The jq quoting and regex anchoring for the fix availability date, severity
    and source URL lines are correct. The advisory id passes the alias
    allow-list before it goes into a URL, and an odd CVSS value is rejected.
    CRLF bodies still match, and the oldest duplicate's date is kept.
  - DRY / twinned rule: the jq copy cannot call `recheckFor`, the interval is
    imported from the owner, and both callers have parity tests against a
    literal.
  - Named tests exist.
  - Review-enforced rules: no dummy or "how" tests, and "Check where you
    insert".
  - The persisted marker shape is unchanged, and old `recheck=""` issues are
    read.
  - Australian English, no `/tmp` literals, no GNU-only shell forms, nothing
    test-only in production code.
  - Every edited expectation goes red on base. The one exception pins unchanged
    promotion behaviour and fails if the `deferred` condition is dropped.

## Test Plan

- `worker/deno/tests/npm_audit_track_5717_test.ts`:
  - New: "a deferred npm issue's review date matches recheckFor". On scan day
    2026-12-01, `recheckFor` gives `2026-12-08T00:00:00Z`, and the marker and
    Next review line carry it.
  - New: "a later deferred scan moves the npm review date on the same issue". A
    rescan on 2026-12-03 keeps one issue with the same number, keeps
    `first-seen="2026-12-01"`, and moves the review date to
    `2026-12-10T00:00:00Z`.
  - Edited: "npm advisory with no fix is tracked once and deduplicated" now pins
    the scan day and expects the dated marker and Next review line. The old
    `First seen` regex on line 9 is replaced by the exact full-body comparison,
    which is stricter. The dedup assertion (second run leaves the issues
    unchanged) is kept.
    - Obsolete base behaviour: a deferred issue carried `recheck=""` and "Next
      review: every scheduled run of this workflow". Remaining behaviour: the
      dedup contract (one issue, second run leaves it unchanged) and the
      `first-seen` date, now inside the exact-body equality. Covering path:
      `worker/deno/tests/npm_audit_track_5717_test.ts::npm advisory with no fix is tracked once and deduplicated`
      (dated marker), plus
      `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm issue's review date matches recheckFor`
      (the date value).
  - Edited: "a deferred npm issue is promoted once…" asserts the dated marker
    before promotion. Its post-promotion assertions are unchanged.
  - The existing "unreadable npm fix is unknown…" test now runs with a dated
    deferred issue, so its `assertEquals(await env.issues(), before)` covers "an
    unknown run leaves the issue and its date".
- `worker/deno/tests/cargo_audit_template_5717_test.ts`:
  - New: "a deferred cargo issue's review date matches recheckFor".
  - Edited: "unsupported raw patched ranges cannot promote a deferred issue"
    asserts the dated deferred marker and Next review line, then `recheck=""`
    and "every scheduled run of this workflow" after promotion. These are
    additions; no assertion was removed.
- New: "promotion records the npm fix availability date and later scans keep it"
  (`npm_audit_track_5717_test.ts`) checks three runs. On 2026-12-01 the issue is
  deferred and reads "none". On 2026-12-03 it is promoted, keeps the same number
  and reads `2026-12-03`. On 2026-12-10 the issues are unchanged.
- New: "a new actionable npm issue records its scan day as the fix availability
  date".
- New: "a promoted cargo issue records and keeps its fix availability date"
  (`cargo_audit_template_5717_test.ts`), the same sequence for Cargo.
- New: "an actionable npm issue filed before the fix availability line gets its
  next scan day". It seeds the stored issue in the old shape, without the line.
  The next scan updates the same issue in place, with no promotion comment, and
  records that scan day.
- New: "a cargo tracking issue records the advisory's severity and source URL".
  It checks the CVSS vector and the
  `https://rustsec.org/advisories/RUSTSEC-2021-0003.html` line. A `cvss` of
  `<b>critical</b>` reads "none given by the advisory" on the same issue, and so
  does a null `cvss`. Red check: with the allow-list weakened (`and` changed to
  `or`), this test fails.
- New: "a cargo advisory without a RustSec id links its OSV page".
- Edited: the exact-body assertion in "npm advisory with no fix is tracked once
  and deduplicated" adds the "none" fix availability line. Nothing was removed.
- Red check: with the template changed to ignore the stored date
  (`body($k.first; "")`), both "keep" tests fail. On base, every new test fails
  because the line does not exist.
- `worker/deno/tests/support/track_harness.ts`: `FAKE_DATE` and
  `TrackHarness.scanDay` (test support only).
- On the final head, from `worker/deno`: `deno test --allow-all` over
  `tests/npm_audit_track_5717_test.ts` and
  `tests/cargo_audit_template_5717_test.ts`: 66 passed, 0 failed. With the other
  workflow-template suites (`workflow_definitions_test.ts`,
  `workflow_template_audit_conformance_test.ts`,
  `npm_audit_template_5717_test.ts` and others): 346 passed, 0 failed, on the
  head before the last test addition. The final head passes 161 of 161 across
  the two track suites, `workflow_definitions_test.ts` and
  `workflow_template_audit_conformance_test.ts`.
- `./quality.sh < /dev/null` passed (with skipped checks: config integration and
  checkov) on `9072dabf9`, after the merge of main. On that merged head the two
  track suites, `workflow_definitions_test.ts` and
  `workflow_template_audit_conformance_test.ts` pass 161 of 161.

- The `## Migration` section is documentation only. It changes no code or test.
  `deno fmt --check docs/ADVISORY-LIFECYCLE.md` passes. A re-dispatched spec
  reviewer checked each claim against `workflow_definitions.ts`,
  `workflow_auditor.ts` and the three VibeCoder workflows. Its four corrections
  (alias matching, branch scope, manual dispatch, no Deno template) are applied.

Not done: criteria 1, 2, 3 and 4 remain partial. For criterion 1 there is no
Deno fleet audit template, no fleet repository with an older audit workflow is
offered the current templates or migrated, the npm and Cargo templates audit
only the root lockfile, and `java-dependency-check` is not migrated beyond its
trigger. No fleet repo or Deno/Rust demonstration was recorded, and no
remediation deadline was introduced, because the owner has not agreed one and
the repository has no canonical deadline policy to apply. Without one there is
also no deadline-transition test and no deadline or priority set at promotion.
The fleet templates have no known-exploited data source, so they have no
active-exploitation escalation. Too-young `eligibleAt` rechecks are not
implemented in the fleet templates.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
