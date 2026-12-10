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
- The fix state comes from npm audit's structured `fixAvailable` field, not from
  free text.

### Essential Design Decisions

- `fixAvailable: true`, or a fix object that is not semver-major, is
  `actionable`; a semver-major-only fix or `false` is `deferred`; anything else
  is `unknown`, which fails the run and never promotes or edits an existing
  issue.
- npm audit shows neither a release's age nor whether the advisory names it, so
  an npm actionable issue says this workflow checks neither. The issue body and
  the promotion comment then state the canonical #5878 rule from `SECURITY.md`:
  the repair adopts straight away a non-yanked release that the advisory names
  as its fix, verified through `quarantine_exemption.ts`, and selects any other
  moved version only outside the repository's minimum dependency age. The job
  itself does not apply the exemption. `false` is worded as "npm audit found no
  fix it can apply to the current tree", not as "no fix exists".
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
    T --> G["groups per GHSA + package<br/>fix from fixAvailable"]
    G --> R["advisoryTrackingIssues('npm', ...)<br/>shared with cargo-audit"]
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
  npm now files per GHSA and package, low and moderate included; CVE aliases,
  exposure, verified fixed version, fix-availability date and a public/private
  split are not recorded for npm, and the Dependabot feed still files its own
  issues.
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
  evidence: `worker/deno/lib/workflow_definitions.ts` — reviewer: missing —
  reason: the reviewer found the npm job called a fix "suitable" without an age
  check. The wording now says this workflow checks neither age nor
  advisory-naming, and states the #5878 selection rule for the repair. npm still
  records no publication time or earliest eligibility, and no too-young test
  exists.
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
  the npm job does not claim the exemption and reuses the advisory lifecycle;
  the Deno native-resolver limitation is not addressed here.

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
  fake `gh`. Covers no-fix creation and dedup, promotion of the same issue with
  one comment, `fixAvailable: true`, semver-major, unknown fix, several
  advisories, closing a resolved advisory and a duplicate, failed scan, registry
  error, missing lockfile or manifest, and the allow-list refusals for an unsafe
  range, GHSA id, version and severity (each asserting the refusal message, with
  the unmodified fixture as the positive control). The promotion and
  `fixAvailable: true` tests pin the full issue-body and promotion-comment text
  that states the #5878 rule.
- New `worker/deno/tests/support/track_harness.ts` and `fake_gh_issues.ts`:
  shared doubles; `worker/deno/tests/cargo_audit_template_5717_test.ts` now
  obtains its harness from them, with no assertion changed.
- `worker/deno/tests/npm_audit_template_5717_test.ts`: "template checks out the
  base for pull requests and is read-only" keeps its every-job read-only loop
  for every job except `track` (obsolete only for `track`, which the issue's
  scheduled issue writer needs) and asserts `track` is schedule-only with
  `{contents: read, issues: write}`. New "track is the only job with a write
  scope" asserts it, with a negative copy whose extra writer is reported.
- At the final head: the three template test files gave 71 passed, 0 failed
  before the review fixes, and the executors' runs after them gave 49 passed
  (npm track and cargo) and 23 passed (npm template), 0 failed;
  `deno fmt --check`, `deno lint` and `deno check` clean.
- After the #5878 rewording, the three template test files gave 72 passed, 0
  failed, and `deno fmt --check` and markdownlint on the changed files were
  clean. The worker re-runs the quality gate over this head.
- `./quality.sh < /dev/null` ran on commit becaabe696 (the last code change is
  43224ebe34; later commits touch only this summary) and passed: every stage,
  including the deno unit tests, deno lint, type check and fmt, semgrep,
  gitleaks, markdownlint, mermaid and workflow hygiene, passed; config
  integration and checkov were skipped by the gate itself.
