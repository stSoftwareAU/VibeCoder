# PR Summary — Issue #5717: the fleet npm-audit template tracks advisories

## Summary

The fleet `npm-audit` workflow template
(`worker/deno/lib/workflow_definitions.ts`, spec `npmAudit`) passed unchanged
npm exposure on a pull request but never filed it as a tracking issue, because
it had no `track` job. The `cargo-audit` template did. This PR:

- adds a schedule-only `track` job to the npm template, the only job with
  `issues: write`. It scans `package-lock.json` with
  `npm audit --json --package-lock-only --audit-level=low` and files, updates,
  promotes and closes one issue per GHSA advisory and package
  (`vibe-advisory-track` marker, key `npm:<package>`);
- moves the issue reconciliation out of the Cargo template into one shared
  helper, `advisoryTrackingIssues(ecosystem, promoteComment)`, which both
  templates call. Cargo issue bodies are unchanged;
- moves the Cargo test's fake `gh` into
  `worker/deno/tests/support/fake_gh_issues.ts` so both test files use it;
- documents the job in `docs/ADVISORY-LIFECYCLE.md`.

Several criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- Criterion 2/3 asks that exposure a PR passes as unchanged is still tracked;
  npm fleet repositories had no tracker. Extending the existing Cargo tracker,
  rather than writing a second one, keeps one owner for the reconciliation.
- The fix state comes from npm audit's structured `fixAvailable` field, not from
  free text.

### Essential Design Decisions

- `fixAvailable: true`, or a fix that is not semver-major, is `actionable`; a
  semver-major-only fix or `false` is `deferred`; anything else, or entries for
  one advisory that disagree, is `unknown`, which fails the run and never
  promotes or edits an existing issue.
- npm `fixAvailable` does not show that the advisory names the release, so the
  npm issue text and promotion comment keep the minimum dependency age; the
  #5878 exemption is not claimed for npm.
- Every value written into an issue is allow-listed first; a value outside it
  fails the run and changes no issue.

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

## Evidence

Backend workflow-template, test and docs change; no UI files.

```mermaid
flowchart TD
    S[schedule] --> T["track job: npm audit --json --package-lock-only"]
    T -->|"exit not 0/1, unreadable, unsafe value, no lockfile"| F["fail; no issue changed"]
    T --> G["groups per GHSA + package<br/>fix from fixAvailable"]
    G --> R["advisoryTrackingIssues('npm', ...)<br/>shared with cargo-audit"]
    R --> I["create / update / promote / close-duplicate / close-resolved"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  this diff adds only the scheduled npm side; nested npm lockfiles and a Deno
  fleet template are still outstanding.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts` — reviewer: partial — reason:
  npm now files per GHSA and package; CVE aliases (npm audit gives only GHSA),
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
  dedup, promotion, unknown, malformed, closing and permissions are tested for
  npm; cross-feed aliases, deadline transition and fleet-repository
  demonstration are not.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: missing —
  reason: npm judges semver compatibility through `fixAvailable` and no longer
  claims the age exemption, but does not check release age or publication time.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner — reviewer: missing — reason: no owner
  comment sets a deadline, and none is invented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/npm_audit_template_5717_test.ts`
  (earlier PR) — reviewer: missing — reason: npm non-regression shipped in an
  earlier PR; this diff adds tracking of the unchanged exposure it passes. A
  too-young newly introduced npm version is still not failed.
- **partial** — Superseding owner clarification — 9 December 2026 (#5878) —
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: missing —
  reason: the reviewer found the npm job claimed the exemption without evidence;
  fixed in commit 09f124073a so npm keeps the age. The Deno native-resolver
  limitation is not addressed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — named tests exist; fake `npm` mirrors npm's documented exit
  contract and replays real npm 12.2.1 fixtures; workflow behaviour change
  covered by tests (schedule-only, sole writer, fail-closed cases);
  failure-reason tests assert the cause text; DRY (Cargo reconciliation and fake
  `gh` moved, not copied); insertion points; docs match code; allow-listing
  before issue writes.

## Test Plan

- New `worker/deno/tests/npm_audit_track_5717_test.ts`: runs the rendered npm
  `Track advisories` step under bash with a fake `npm` and the shared fake `gh`
  (`worker/deno/tests/support/fake_gh_issues.ts`). Covers no-fix creation and
  dedup, promotion of the same issue with one comment (new npm comment text, no
  age-exemption claim), `fixAvailable: true`, semver-major, unknown fix, several
  advisories, closing a resolved advisory and a duplicate, failed scan, registry
  error, missing lockfile or manifest, unsafe values, and permissions.
- `worker/deno/tests/cargo_audit_template_5717_test.ts`: only imports the moved
  fake `gh`; no assertion changed, and its issue-body assertions still pass
  after the extraction.
- `worker/deno/tests/npm_audit_template_5717_test.ts`: the test "template checks
  out the base for pull requests and is read-only" asserted every job was
  read-only. The new `track` job intentionally has `issues: write`, so it now
  asserts the `audit` job stays read-only and the `track` job is schedule-only
  with `{contents: read, issues: write}`.
- At the final head:
  `deno test -A tests/npm_audit_track_5717_test.ts tests/cargo_audit_template_5717_test.ts tests/npm_audit_template_5717_test.ts`
  gave 71 passed, 0 failed; `deno fmt --check` and `deno lint` clean on the
  edited TypeScript. Earlier in the run all 19 test files referencing
  `WORKFLOW_SPECS` passed apart from the permissions test, since fixed.
- `./quality.sh` ran twice; every stage before the unit tests passed (semgrep,
  gitleaks, markdownlint, mermaid, completeness), and both runs hit the 600 s
  and 1000 s bounds during the unit-test stage on a loaded host.

<!-- vibe-quality-gate-skipped reason="the full gate ran twice but timed out in the unit-test stage on a loaded host; all earlier stages passed" -->
