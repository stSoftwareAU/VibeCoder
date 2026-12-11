# PR Summary — Issue #5717: deferred fleet tracking issues get a review date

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
- `docs/ADVISORY-LIFECYCLE.md` describes the date.

The other criteria stay partial (see below). Part of #5717.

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
- The persisted marker shape is unchanged: `recheck` was already in the marker,
  and the reader matches any value up to 200 characters. An existing
  `recheck=""` issue is matched and updated in place.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@1012d6583b17 — since
  2026-12-01T18:58:25Z (issue opened) — 8 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE.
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
  between merges, never as a substitute for PR audit or a deployment gate —
  evidence: `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: missing
  — reason: the reviewer judged only this diff, which adds no workflow trigger
  or inventory change. The earlier PRs for this issue delivered the PR audit and
  fail-closed handling. Rolling the templates out to fleet repos is still not
  shown.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a later deferred scan moves the npm review date on the same issue`
  — reviewer: partial — reason: issues now carry a next-review date and are
  updated in place. The body still reads "Remediation deadline: none defined by
  this workflow", because no numerical deadline is agreed. There is still no fix
  availability date, exposure field or public/private split.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date rather than burning agent
  tokens attempting the impossible — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts::Issue #5717: a deferred npm issue's review date matches recheckFor`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts::Issue #5717: unsupported raw patched ranges cannot promote a deferred issue`
  — reviewer: partial — reason: the recheck date, its in-place update and its
  clearing on promotion are done. Still outstanding: a deadline on promotion,
  active-exploitation escalation, and too-young `eligibleAt` rechecks in the
  fleet templates.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue, newly fixable
  promotes existing issue, deadline transition, mixed fixable/unfixable
  findings, unaffected versions, malformed/empty/unavailable feed, no stale
  results, PR unchanged-lock check required, concurrent filing, safe
  permissions, no duplicate post-merge validation — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: this diff adds review-date tests only. No test covers a deadline
  transition, and there is no recorded demonstration on VibeCoder or on a
  Deno/Rust fleet repo.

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
- **clean** — The reviewer found these compliant:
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
- `worker/deno/tests/support/track_harness.ts`: `FAKE_DATE` and
  `TrackHarness.scanDay` (test support only).
- On the final head, from `worker/deno`: `deno test --allow-all` over
  `tests/npm_audit_track_5717_test.ts` and
  `tests/cargo_audit_template_5717_test.ts`: 60 passed, 0 failed.
- `./quality.sh < /dev/null` on the final head (re-run after the last summary
  edit): **PASSED (with skipped checks)**. Config integration and checkov were
  skipped on this host.

Not done: criteria 1, 2 and 4 remain partial. No fleet repo or Deno/Rust
demonstration was recorded, and no remediation deadline was introduced, because
the owner has not agreed one. Too-young `eligibleAt` rechecks are not
implemented in the fleet templates.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
