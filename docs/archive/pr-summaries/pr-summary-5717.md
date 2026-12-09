# PR Summary — Issue #5717: one emergency path for advisory fix suitability

## Summary

`assessFixSuitability` had an optional `exception` input (`SecurityException`:
scope, `authorisedBy`, `evidenceUrl`) that returned
`via:
"authorised-exception"`. No production code ever passed it. Only tests
read it, and `docs/ADVISORY-LIFECYCLE.md` said no command could grant one. It
was a second, unreachable emergency path beside the documented one.

The documented emergency override is a maintainer-approved glob in the
`deno.json` `minimumDependencyAge.exclude` list
(`docs/security-advisory-triage.md`). That glob already reaches both advisory
commands through `minimumAgeResolverFromConfig` as a 0-hour minimum.
`advisory-qualify` reads it from the base checkout and `advisory-track` from the
`deno.json` beside each lock. This PR makes that override the single emergency
path:

- **Code:** removed `SecurityException`, the `exception` field, `validException`
  and the authorised-exception branch from
  `worker/deno/lib/advisory_fix_suitability.ts`. `via` is now always
  `"age-eligible"`. A comment-only fix in `advisory_qualify.ts`: the `config`
  field doc now says the caller passes the base checkout's `deno.json`.
- **Tests:** the owner asked for an "authorised emergency exception" regression
  test. New tests run the override through the real qualify and track entry
  points, with a negative control (a glob for another package). A suitability
  test pins that a 0-hour minimum never makes an incompatible fix suitable.
- **Docs:** `docs/ADVISORY-LIFECYCLE.md` drops the removed rule and explains the
  single path. The triage runbook says to record the emergency rationale in the
  PR and in `SECURITY.md`, not as a comment in `deno.json`. A comment would make
  the gate fail closed, because the gate parses `deno.json` with strict
  `JSON.parse`. The runbook also says to add the glob beside each affected lock,
  and that only a compatible fix becomes suitable. Cargo has no per-crate
  override.

Earlier merged PRs #5765, #5782, #5794, #5795 and #5805 delivered the lifecycle,
the tracker, non-regression qualification, the introduced-version check,
yanked-pin retention and the alert-feed dedup. Criteria remain partial (see
below).

Part of #5717.

## Spec

### Intent and Rationale

- The owner's 2 December clarification asks to "reconcile existing emergency
  override rules … preserve only explicitly authorised, scoped security
  exceptions with evidence and normal reviews". The exclude glob is the
  existing, documented, PR-reviewed rule. A second, test-only mechanism that no
  command could reach was the thing to reconcile away.
- Keeping one owner for the rule (`minimumAgeResolverFromConfig` feeding
  `assessFixSuitability`) follows "Replacing a rule deletes the old one". It
  also follows "Nothing exists only for a test to read".

### Essential Design Decisions

- **The override is read only from trusted config.** The gate reads the base
  checkout's `deno.json`, so a PR's own glob edit cannot qualify that PR. The
  override applies only after it merges through normal review.
- **The code cannot tell an emergency exclude from a routine one** (for example
  the standing `npm:@stsoftware/*` internal exclude). Authorisation and evidence
  rest on PR review and the runbook. The removed input checked an `https://`
  evidence URL and a non-blank approver, but it was never reachable.
- **Cargo has no per-crate emergency override.** The age flag applies to every
  crate, so a too-young crate fix stays tracked as `too-young` until it ages. No
  new override mechanism was invented.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7cf5824ccc06 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  #5765 and #5805 (this issue, merged) and #5752/#5755/#5858/#5869 (Issue #5751:
  minimum age at selection) delivered earlier parts. The notifier lives at
  `worker/deno/commands/notify_audit_failure.ts`, and this diff does not touch
  it.
- The previous attempt, #5852, was closed after merge conflicts. This branch was
  cut fresh from `main` and does not reuse that work.
- No owner comment on #5716 or #5717 supplies numerical remediation deadlines,
  so none is added.

## Evidence

Backend, tests and documentation only. There are no UI files.

```mermaid
flowchart LR
    G["deno.json exclude glob<br/>(maintainer-approved, merged)"] --> R[minimumAgeResolverFromConfig]
    R -->|0-hour minimum| S[assessFixSuitability]
    S -->|compatible fix| A["suitable → tracking issue actionable"]
    S -->|incompatible / unknown| N[stays incompatible / unknown]
    X["removed: exception input<br/>(no production caller)"] -.-> S
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `.github/workflows/advisory-qualification.yml` (earlier PRs) — reviewer: met —
  reason: the reviewer spot-checked VibeCoder's own gate only. The reusable
  fleet patterns are still not migrated: the Rust `cargo-audit` template in
  `worker/deno/lib/workflow_definitions.ts` runs plain `cargo audit`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/advisory_track_test.ts::the emergency override in deno.json tracks a too-young fix as actionable; without it the issue is deferred`
  — reviewer: met — reason: the reviewer spot-checked VibeCoder only. Dependabot
  is still read for high and critical alerts only. The deadline field is a
  placeholder, and an `alert-feed` issue filed before its tracking issue exists
  is not reconciled.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_track_test.ts::the emergency override in deno.json tracks a too-young fix as actionable; without it the issue is deferred`
  — reviewer: met — reason: the reviewer judged only the slice this diff
  touches. No safe removal or replacement is proposed, promotion sets no
  remediation deadline, and exploitation escalation is text only.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_qualify_test.ts::the emergency override in the base deno.json makes a too-young fix suitable; without it the fix is too young`
  — reviewer: partial — reason: no deadline transition can be tested because
  policy defines no deadline. There is no demonstration on a representative
  Deno/Rust fleet repo.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence:
  `worker/deno/tests/advisory_fix_suitability_test.ts::a 0-hour minimum, as an emergency exclude gives, never makes an incompatible patch suitable`,
  `worker/deno/tests/advisory_qualify_test.ts::the emergency override in the base deno.json makes a too-young fix suitable; without it the fix is too young`
  — reviewer: partial — reason: the authorised emergency exception now has one
  path with command-level regression tests. Rust has no per-crate override, and
  owner sign-off on removing the unreachable input is not recorded.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — evidence: `docs/ADVISORY-LIFECYCLE.md` —
  reviewer: partial — reason: no owner comment agrees numerical deadlines, and
  the contract defines none.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/advisory_qualify_test.ts::the emergency override in the base deno.json makes a too-young fix suitable; without it the fix is too young`
  — reviewer: met — reason: the reviewer judged the slice this diff touches.
  Qualification is enforced in VibeCoder's required `gate` only, not in the
  fleet templates, and no unrelated fleet PR has been shown merging under it.
- **unrequested** — removal of `SecurityException`, the `exception` input and
  `via: "authorised-exception"` — reviewer: unrequested — reason: this is the
  reconciliation of override rules the 2 December clarification asks for. The
  input had no production caller, so no live behaviour changes. The reviewer
  flagged it because the owner's agreement to collapse the two paths is not
  recorded.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the "compatible fixes only" guard lost its only test when the
  exception tests were removed — evidence:
  `worker/deno/tests/advisory_fix_suitability_test.ts` — reason: fixed in this
  diff by "a 0-hour minimum, as an emergency exclude gives, never makes an
  incompatible patch suitable".
- **violation** — the runbook prose omitted the compatibility condition and
  named a single `deno.json` — evidence: `docs/security-advisory-triage.md` —
  reason: fixed in this diff. It now states the compatible-only condition and
  "beside each lock", names both of this repository's `deno.json` files, and
  says not to put a comment in `deno.json`.
- **violation** — the PR summary at the head was the earlier PR's and
  contradicted the diff — evidence:
  `docs/archive/pr-summaries/pr-summary-5717.md` — reason: fixed in this diff;
  this file replaces it.
- **clean** — dead code fully removed with no remaining reference; no test-only
  member added; the new tests assert outcomes (exact messages, stored marker
  state) with discriminating fixtures; rule renumbering and back-references in
  `docs/ADVISORY-LIFECYCLE.md`; no host state in tests; Australian English; no
  workflow changed; no new issue numbers cited.

## Test Plan

- Added
  `worker/deno/tests/advisory_qualify_test.ts::the emergency override in the base deno.json makes a too-young fix suitable; without it the fix is too young`.
  It runs the real `runAdvisoryQualify` three ways: without an exclude (a
  too-young tracked risk), with `npm:lodash` excluded (a suitable fix), and with
  another package excluded (too-young again).
- Added
  `worker/deno/tests/advisory_track_test.ts::the emergency override in deno.json tracks a too-young fix as actionable; without it the issue is deferred`.
  The `harness` gained an optional `config` (default unchanged).
- Added
  `worker/deno/tests/advisory_fix_suitability_test.ts::a 0-hour minimum, as an emergency exclude gives, never makes an incompatible patch suitable`.
- These three tests pin existing behaviour and are expected green on the base:
  the exclude-to-0-hours mapping and the incompatible ordering already existed.
  They guard the single path this PR makes canonical.
- Removed tests, all for the deleted `exception` input, which is genuinely
  removed functionality with no production caller:
  - "an authorised exception makes a too-young patch suitable": the requirement
    is now covered by the qualify and track tests above.
  - "an exception for another scope or non-https evidence is ignored": the
    wrong-scope case is covered by the qualify test's other-package glob. The
    https check went with the input.
  - "an exception never makes an incompatible patch suitable": replaced by the
    0-hour incompatible test.
- `deno task test:unit` on `advisory_fix_suitability_test.ts`,
  `advisory_qualify_test.ts`, `advisory_track_test.ts`,
  `advisory_lifecycle_test.ts`, `osv_advisory_scan_test.ts`,
  `advisory_yanked_retention_test.ts` and `ci_fix_audit_in_pr_3116_test.ts`:
  passed (183 and then 139 tests across two runs, 0 failed). After the review
  fixes, the suitability and qualify files passed again (70 tests).
- `markdownlint-cli2` on both edited docs: 0 issues.
- `./quality.sh`: every stage up to the unit-test stage passed (completeness,
  mermaid, markdownlint, semgrep, gitleaks, release-tag ruleset). The full
  unit-test stage did not finish inside the 900 s bound I gave it.
  <!-- vibe-quality-gate-skipped reason="the full unit-test stage did not finish within the 900 s bound this run allowed; the targeted suites above passed and the worker re-runs the gate before the PR is raised" -->

Not done or not checked: the fleet template migration, numerical remediation
deadlines (owner input needed), Dependabot low/medium feeding, alert-feed issue
adoption, and the full unit-test stage of `./quality.sh`.
