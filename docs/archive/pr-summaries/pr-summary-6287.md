## Summary

Require a usable governing issue before demanding a missing requirement quote
for an expected-value test change. An unapproved linked issue still blocks on
approval; its quote becomes required once approved. Clarify the review brief
without changing issue trust or the verified dependency-pin refresh exemption.

Closes #6287.

## Spec

### Intent and Rationale

- A reviewer following the trust rule omitted a quote it could not use, then
  received an additional finding demanding that quote. `checkNote` now scopes
  the missing-quote check to usable issues, matching its quote lookup.

### Essential Design Decisions

- Keep the approval and no-usable-governing-issue findings. This change removes
  an unactionable extra finding, not the blocking trust decision.
- Preserve the verified pin-refresh exemption. Other edits still need a usable
  governing issue and, for expected-value changes, a verbatim quote.
- Related rules checked: the brief's governing-issue trust paragraph and
  dependency-pin exemption, CODING-STANDARDS.md TDD rule 3, the reviewer skill's
  evidence rule and docs/THREAT-MODEL.md R14. The brief, predicate, tests and
  this summary agree for an unapproved issue with no quote. Applied the changed
  rule to this PR's own diff; no contradictory restatement remains. The old
  summary for the earlier fix is a historical record, left intact.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@42e02b1aad8e — since
  2026-12-28T01:46:34Z (issue opened) — NOT verified: `issues.length` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `review_fleet_prs_test_policy_wiring_4655_test.ts` is named without a
  directory and is not a file at the root of main, so it was not checked
- Classification: **actionable**. Completed the unverified worker check through
  `gh api`: no commits since issue creation touch the policy, review brief,
  either named policy test or INTENT.md on main. Main and this branch started at
  `42e02b1aad8e547551c6431b76e93e1f00d84170`. INTENT.md is absent (contents API
  returned HTTP 404); there is no newer contract to undo.

## Evidence

- Backend reviewer policy and prompt only; no visual surface changed.
- Reproduced against the unchanged main policy and existing fake gh fixtures:
  the new unapproved-issue/no-quote case returned the approval finding plus
  `expected-value change needs a requirement quote: quote the linked issue text that requires the new value verbatim`.
  The initial policy run had 88 passes and 2 failures (the unapproved case and
  the no-linked-issue case); the approved-issue control passed on base.
- #6287: Test-change policy demands a requirement quote from an issue the review
  brief forbids quoting: an unapproved linked issue draws a second finding
  nobody can act on (two private fleet PRs).

## Test Plan

- `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`: added
  `awaiting approval: an expected-value note without a quote asks only for approval`,
  `awaiting approval: trusted approval makes a missing expected-value quote actionable`
  and
  `negative: no usable governing issue still blocks an expected-value note without a quote`.
  They assert exact findings and no approval; approved/quoted controls pass.
  Existing assertions were retained.
- `worker/deno/tests/review_fleet_prs_pin_refresh_5968_test.ts`:
  `pin refresh: any other edit still needs the issue and its quote` replaces the
  obsolete demand for both findings without a usable issue, per the issue's
  requirement: "raise the missing-quote finding only when there is a usable
  issue to quote". For every existing invalid-refresh case it keeps the blocking
  issue assertion, checks the missing quote after linking a trusted issue, and
  checks approval after supplying its quote. Verified refresh, unapproved link
  and missing-evidence tests remain intact.
- `worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts`:
  `never approved: an expected-value change with no requirement quote (carried over from #3397: a hold kept for a missing quote)`
  retains the production post/gate refusal with a usable issue.
- Targeted `deno task test:unit` across these three files: **160 passed, 0
  failed**. Targeted Deno formatter, lint and frozen type checks passed. The
  pin-refresh suite's initial post-fix failure exposed its obsolete two-finding
  expectation; its replacement controls passed in this final run.
- Full `timeout 600 ./quality.sh < /dev/null`: **timed out**, exit 124, before
  the test stage reported a result. Completed stages passed, including
  completeness, markdownlint, Mermaid, Semgrep, gitleaks and workflow hygiene.
  Config integration and Checkov were skipped. The full suite, full type check
  and other unfinished stages are unverified; the gate was not retried blindly.
- `deno task pr-summary-check --base main` with the fetched issue body and
  `work-on` label: **0 blocked, 0 not checked**. Closure, two-axis review and
  bug-label reproduction sections are not applicable to this criteria-less,
  non-bug-labelled issue. Markdown lint passed for 261 published documents; the
  repository config excludes archived summaries.
- No matcher or text parsing changed; this is a predicate on the existing
  resolved issue list, not a new text gate. No persisted data or dependency
  changes were needed for this fix.

## Remaining Verification

The live reviewer was not run against private source PRs. The full quality gate
timed out and needs a completed run; CI and independent review remain pending.
No PR was created in this pass. The deterministic policy and wiring tests cover
the changed finding behaviour.
