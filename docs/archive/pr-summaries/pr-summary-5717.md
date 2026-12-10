# PR Summary — Issue #5717: the fleet npm-audit template tracks advisories

## Summary

The fleet `npm-audit` workflow template
(`worker/deno/lib/workflow_definitions.ts`, spec `npmAudit`) passed unchanged
npm exposure on a pull request but never filed it as a tracking issue, because
it had no `track` job. The `cargo-audit` template did. This PR:

- adds a schedule-only `track` job to the npm template, the only job with a
  write scope (`issues: write`). It scans `package-lock.json` with
  `npm audit --json --package-lock-only --audit-level=low` and files, updates,
  promotes and closes one issue per GHSA advisory and package
  (`vibe-advisory-track` marker, key `npm:<package>`);
- moves the issue reconciliation out of the Cargo template into one shared
  helper, `advisoryTrackingIssues(ecosystem, promoteComment)`, which both
  templates call. Cargo issue bodies are unchanged;
- moves the shared test doubles into `worker/deno/tests/support/`
  (`fake_gh_issues.ts`, and the `track_harness.ts` harness both template tests
  now use);
- documents the job in `docs/ADVISORY-LIFECYCLE.md`.

Several criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- Criterion 2/3 asks that exposure a PR passes as unchanged is still tracked;
  npm fleet repositories had no tracker. Extending the existing Cargo tracker,
  rather than writing a second one, keeps one owner for the reconciliation.
- The fix state starts from npm audit's structured `fixAvailable` field, not
  from free text, and an npm-reported fix is promoted only after its suitability
  is checked, as the Cargo job checks the crates.io index (PR #5898 review).

### Essential Design Decisions

- `fixAvailable: true`, or a fix object that is not semver-major, is only a
  candidate. It is `actionable` only when it moves the vulnerable package itself
  (or is `true` for a package whose `effects` list is empty: npm also reports
  `true` when only an installed parent can move, so a non-empty `effects` list
  makes it a parent move, and a missing or unreadable one is `unknown`) **and**
  a patched version the advisory names (`gh api advisories/<GHSA>`,
  `first_patched_version`, npm entries for that package) is published and not
  deprecated in the npm registry (abbreviated metadata) and is semver-compatible
  with every affected resolved version, with the same compatibility rule as the
  Cargo job. It is `deferred` when the candidate moves only another package (a
  parent release no advisory names, whose age the workflow cannot read: unknown
  evidence grants no exemption), the advisory names no patched version, or no
  named patched version is published, non-deprecated and compatible. It is
  `unknown` (the run fails; an existing issue is left as it is) when the
  advisory or registry lookup does not answer, is unreadable, or names a version
  the workflow cannot read. A semver-major-only fix or `false` stays `deferred`;
  an unreadable `fixAvailable` stays `unknown`.
- An actionable npm issue states that the repair adopts the advisory-named
  release straight away, without waiting for the minimum dependency age (the
  #5878 rule in `SECURITY.md`); the job does not apply the exemption itself.
  `false` is worded as "npm audit found no fix it can apply to the current
  tree", not as "no fix exists".
- Every value written into an issue (GHSA id, package, versions, severity,
  range) is allow-listed first; a value outside it fails the run and changes no
  issue.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@f175cb83be3c — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE. **Classification: partially
  superseded**: #5765, #5805, #5886 and the npm non-regression PR delivered
  earlier parts; #5752/#5755 (Issue #5751) moved minimum age to selection. No
  listed commit contradicts this change. `notify_audit_failure.ts` and
  `quarantine_exemption.ts` were not checked by the record; this diff touches
  neither.
- No owner comment sets a numerical remediation deadline, so the issue body says
  "none defined by this workflow".
- The Spec and Standards reviewers ran on `claude-opus-5-5` against the diff;
  their findings were fixed in commit 43224ebe34. The pre-PR verifier then found
  that the npm issue text contradicted the #5878 rule. A fresh spec reviewer
  checked the rewording against `SECURITY.md` and returned "correct".

## Evidence

Backend workflow-template, test and docs change; no UI files.

```mermaid
flowchart TD
    S[schedule] --> T["track job: npm audit --json --package-lock-only"]
    T -->|"exit not 0/1, unreadable, unsafe value, no lockfile"| F["fail; no issue changed"]
    T --> G["groups per GHSA + package<br/>candidate fix from fixAvailable"]
    G --> L["advisory lookup (gh api) + npm registry lookup"]
    L -->|"no answer: unknown, run fails"| R
    L -->|"suitable: actionable; none yet: deferred"| R
    R["advisoryTrackingIssues('npm', ...)<br/>shared with cargo-audit"]
    R --> I["create / update / promote / close-duplicate / close-resolved"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  this diff adds only the scheduled npm side (structured output, fail-closed
  scan errors); nested npm lockfiles and a Deno fleet template are still
  outstanding.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  npm now files per GHSA and package, low and moderate included; the verified
  fixed version (the advisory-named, published, non-deprecated, compatible
  release) is now recorded in the actionable issue's fix note, but CVE aliases,
  exposure, fix-availability date and a public/private split are not recorded
  for npm, and the Dependabot feed still files its own issues.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  deferred, promote-same-issue and close-on-fresh-scan exist for npm; there is
  no explicit recheck date and no active-exploitation escalation.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  dedup, promotion, unknown, malformed, empty and failed scans, closing and
  permissions are tested for npm; cross-feed aliases, concurrent filing,
  deadline transition and fleet-repository demonstration are not.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: missing
  — reason: the npm job now promotes only when an advisory-named patched version
  is published, non-deprecated and compatible, defers a fix that moves only a
  parent release no advisory names, and records unknown when a lookup fails (PR
  #5898 review). npm still records no publication time or earliest eligibility
  for a deferred parent release.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — reviewer: missing — reason: no owner
  comment sets a deadline, and none is invented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/npm_audit_template_5717_test.ts`
  (earlier PR) — reviewer: missing — reason: npm non-regression shipped in an
  earlier PR; this diff adds tracking of the unchanged exposure it passes. A
  too-young newly introduced npm version is still not failed.
- **partial** — Superseding owner clarification — 9 December 2026 (#5878) —
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: met — reason:
  the npm job does not apply the exemption itself: its issue body and promotion
  comment say the repair adopts the advisory-named release straight away
  (`workflow_definitions.ts`, verified through `quarantine_exemption.ts`), and
  the advisory lifecycle is reused; the Deno native-resolver limitation is not
  addressed here.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a stub mirrors the real callee's contract: the fake `npm`
  ignored the lockfile and cited no source — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts:58` — reason: fixed in this
  diff
- **violation** — "only job with `issues: write`" was documented but not
  validated — evidence: `worker/deno/tests/npm_audit_template_5717_test.ts:668`
  — reason: fixed in this diff
- **violation** — the edited read-only test lost its every-job loop — evidence:
  `worker/deno/tests/npm_audit_template_5717_test.ts:669` — reason: fixed in
  this diff
- **violation** — the unsafe-range refusal test did not assert the refusal —
  evidence: `worker/deno/tests/npm_audit_track_5717_test.ts:401` — reason: fixed
  in this diff
- **violation** — three allow-list refusal reasons had no test — evidence:
  `worker/deno/lib/workflow_definitions.ts:1469` — reason: fixed in this diff
- **violation** — an unreachable "entries disagree" branch — evidence:
  `worker/deno/lib/workflow_definitions.ts:1467` — reason: fixed in this diff
- **violation** — the track test harness was copied rather than shared —
  evidence: `worker/deno/tests/npm_audit_track_5717_test.ts:70` — reason: fixed
  in this diff
- **clean** — Australian English; named tests exist; no fixed `/tmp` paths; DRY
  reconciliation with one owner; fail-loud scan errors; failure-reason tests
  assert the cause; least-privilege permissions; docs match code; insertion
  points. Review-enforced rules checked: dummy and "how" tests, re-implemented
  helpers, documentation-drift scoping (not applicable).

## Test Plan

- New `worker/deno/tests/npm_audit_track_5717_test.ts`: runs the rendered npm
  `Track advisories` step under bash with a fake `npm` (refuses without
  `package-lock.json`, mirrors npm's documented exit contract) and the shared
  fake `gh` (issues, and `gh api advisories/<id>`) and a fake `curl` serving the
  npm registry's abbreviated metadata. Covers no-fix creation and dedup,
  promotion of the same issue with one comment, `fixAvailable: true`,
  semver-major, unknown fix, several advisories, closing a resolved advisory and
  a duplicate, failed scan, registry error, missing lockfile or manifest, and
  the allow-list refusals for an unsafe range, GHSA id, version and severity
  (each asserting the refusal message, with the unmodified fixture as the
  positive control). The promotion and `fixAvailable: true` tests pin the full
  issue-body and promotion-comment text that states the #5878 rule. Suitability
  tests (PR #5898 review): a parent bump no advisory names stays deferred with
  no promotion comment (positive control: the same advisory and registry promote
  a fix that moves the vulnerable package); `fixAvailable: true` with an empty
  `effects` list is promoted, with a non-empty one stays deferred, and with a
  missing or unreadable one is unknown; a patched version that is unpublished,
  deprecated, in another major or absent is deferred; an advisory 404, a record
  missing `first_patched_version`, a record for another id, an advisory listing
  only another ecosystem, an unreadable patched version and a registry 404 are
  each unknown, fail the run and leave an existing issue as it is. The advisory
  and registry records are synthetic, shaped as the documented responses.
- New `worker/deno/tests/support/track_harness.ts` and `fake_gh_issues.ts`:
  shared doubles; `worker/deno/tests/cargo_audit_template_5717_test.ts` now
  obtains its harness from them, with no assertion changed.
- `worker/deno/tests/npm_audit_template_5717_test.ts`: "template checks out the
  base for pull requests and is read-only" keeps its every-job read-only loop
  for every job except `track` (obsolete only for `track`, which the issue's
  scheduled issue writer needs) and asserts `track` is schedule-only with
  `{contents: read, issues: write}`. New "track is the only job with a write
  scope" asserts it, with a negative copy whose extra writer is reported.
- After the PR #5898 review fix, on this head: `deno test -A` over
  `npm_audit_track_5717_test.ts`, `npm_audit_template_5717_test.ts` and
  `cargo_audit_template_5717_test.ts` gave 76 passed, 0 failed; the 21 test
  files that import `workflow_definitions.ts` gave 664 passed, 0 failed;
  `deno fmt --check`, `deno lint` and `deno check` on the changed files and
  markdownlint on the changed Markdown were clean. The Cargo job is unchanged.
- `./quality.sh < /dev/null` ran earlier, on commit becaabe696 (before the PR
  #5898 review fix, so it does not cover it; the full gate was not re-run) and
  passed: every stage, including the deno unit tests, deno lint, type check and
  fmt, semgrep, gitleaks, markdownlint, mermaid and workflow hygiene, passed;
  config integration and checkov were skipped by the gate itself.
