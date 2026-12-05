# PR Summary — Issue #5717: fail qualification on immature, yanked or unconfirmable introduced versions

## Summary

The read-only `advisory-qualify` PR gate now fails when the PR's candidate
lockfile adds a package version that the base lockfile does not have, and that
version is any of these:

- younger than the repository's minimum dependency age;
- yanked on crates.io;
- a version whose registry record cannot be confirmed: the lookup failed, the
  registry has no such version, or the publication time is unreadable.

The owner's 3 December clarification lists "a too-young newly introduced version
… missing/unknown registry or scan result" among the cases that must still fail.
`SECURITY.md` already stated that rule, but the gate did not enforce it. A
version already on the base is never re-checked by this check, so existing
exposure still qualifies as a tracked risk.

This is an incremental PR: #5765 and #5782 delivered earlier parts, and several
criteria are still partial or missing (see below). Part of #5717.

## Spec

### Intent and Rationale

- `qualifyMergeCandidate` judges advisory exposure only. A PR could add a
  too-young or yanked package with no advisory and still pass, against the
  owner's "too-young newly introduced version … still fails" and the dependency
  selection rule in `SECURITY.md`.
- Only versions the candidate adds are checked, so an unchanged lockfile makes
  no registry lookups for this check, and unrelated PRs are not slowed or
  failed.

### Essential Design Decisions

- **Fail closed on registry gaps.** A failed lookup, a missing record or an
  unparseable timestamp fails the gate. The owner says "missing/unknown registry
  or scan result … still fails". The bump-path audit (`bump_age_audit.ts`) fails
  open instead; that path is not a merge gate and is unchanged.
- **One owner per rule.**
  - Registry data comes from the new `fetchRegistryVersions` in
    `osv_advisory_scan.ts`, which the OSV fix-suitability path now also calls.
  - The age decision uses `clearsMinimumAge`, and the eligibility time uses the
    new `minimumAgeEligibleAtMs` in `tool_release_age.ts`, which
    `advisory_fix_suitability.ts` now also calls.
  - Reason text goes through the now-exported `inline` scrub in
    `advisory_lifecycle.ts`.
- **Lookup needs.** npm versions with no age requirement (no
  `minimumDependencyAge`, or matched by its `exclude` globs) need no lookup.
  crates.io versions are always looked up, for the yanked flag. JSR packages and
  git or non-crates.io crates stay uncovered, as before.
- **When the check runs.** It runs only when both OSV scans completed, because a
  failed scan already fails the verdict. The verdict passes only when both
  `qualifyMergeCandidate` and this check pass.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@d7c07313f8d5 — since
  2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 1
  delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is
  not a file at that path on main and no commit since the issue was opened
  touched it, so it was not checked. **Classification: partially superseded.**
  - #5765 and #5782 (merged) delivered the lifecycle, tracker, qualification and
    workflows. #5752/#5755/#5778 (Issue #5751) own version selection.
  - The INCOMPLETE path is `worker/deno/commands/notify_audit_failure.ts`; the
    issue gave it without its `worker/deno/` prefix. This diff does not touch
    it.
- The independent reviewer agents could not run on their configured model: both
  failed with
  `You've reached your Fable limit … (error type rate_limit, HTTP 429)`. They
  were re-dispatched on Opus with the same brief, and their verdicts are
  recorded below.

## Evidence

Backend and CLI only; there are no UI files.

```mermaid
flowchart LR
    B[base lockfile] --> S1[OSV scan]
    C[candidate lockfile] --> S2[OSV scan]
    S1 --> Q[qualifyMergeCandidate]
    S2 --> Q
    B --> I[introducedPackages]
    C --> I
    I --> R[checkIntroducedPackages<br/>age / yanked / record]
    Q --> V{both pass?}
    R --> V
    V -->|yes| P[pass + tracked risks]
    V -->|no| F[fail + failure lines]
```

- **Red run against the base gate.** I restored `origin/main`'s
  `worker/deno/lib/advisory_qualify.ts`, kept the new tests, and ran
  `deno task test:unit tests/advisory_qualify_test.ts`. Result:
  `35 passed | 6
  failed`; the six new failing-gate cases went red. With the
  change, all pass.
- **The new pure-module tests** failed before the module existed (module not
  found).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/lib/advisory_qualify.ts` — reviewer: partial — reason: the fleet
  `cargo-audit` template in `worker/deno/lib/workflow_definitions.ts` still runs
  plain `cargo audit`, and no fleet template calls `advisory-qualify` or
  `advisory-track`.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/advisory_track_test.ts` — reviewer: partial — reason: the
  Dependabot feed still files its own high/critical-only issues instead of
  feeding the lifecycle, and the remediation deadline is "none defined".
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts` — reviewer: partial — reason:
  the remediation deadline is hard-wired to "not defined", and no path proposes
  or tests a verified safe removal or replacement.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/advisory_introduced_packages_test.ts` — reviewer: partial —
  reason: there is no demonstration on a representative Deno/Rust fleet repo,
  and no Rust template uses the commands.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence:
  `worker/deno/tests/advisory_introduced_packages_test.ts::a crate
  younger than the minimum age fails with the eligibility time`
  — reviewer: partial — reason: no command can grant the authorised emergency
  exception, and the existing emergency-override rules are not reconciled with
  the owner.
- **missing** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — reviewer: missing — reason: no owner-agreed
  numerical deadline is recorded anywhere, and the issue forbids inferring one.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence:
  `worker/deno/tests/advisory_qualify_test.ts::a newly introduced crate published
  1h ago fails; 48h ago passes`,
  `worker/deno/tests/advisory_qualify_test.ts::a
  newly introduced yanked crate fails; the same unyanked passes`
  — reviewer: partial — reason: this diff closes the too-young, yanked-new and
  unknown-registry failure conditions. A yanked pin already on the base still
  has no retention qualification, `Cargo.lock` feature changes are not compared,
  and the unrelated-PR merge is not demonstrated.
- **unrequested** — `inline` is now exported from
  `worker/deno/lib/advisory_lifecycle.ts`, and the tables in
  `docs/ADVISORY-LIFECYCLE.md` are re-padded — reviewer: unrequested — reason:
  exporting `inline` lets the new check reuse the existing scrub instead of
  copying it. The tables are re-padded because their rows widened.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5717.json` claims
  `advisory_introduced_packages.ts` — reviewer: unrequested — reason: the
  completeness checks require every new library module to be claimed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: registry lookup copied from the private `timeData`
  closure — evidence: `worker/deno/lib/advisory_introduced_packages.ts:71` —
  reason: fixed in this diff (shared `fetchRegistryVersions` in
  `worker/deno/lib/osv_advisory_scan.ts`, called by both).
- **violation** — DRY: release-age decision and the eligible-at formula restated
  — evidence: `worker/deno/lib/advisory_introduced_packages.ts:104` — reason:
  fixed in this diff (new `minimumAgeEligibleAtMs` in
  `worker/deno/lib/tool_release_age.ts`, also used by
  `worker/deno/lib/advisory_fix_suitability.ts`. The age comparison stays with
  `clearsMinimumAge`. `evaluateReleaseAge` is not reused because its verdict
  text describes deferring a tool upgrade, not failing a merge gate).
- **violation** — docs disagree: `SECURITY.md` listed only the old gate failures
  — evidence: `SECURITY.md:299` — reason: fixed in this diff.
- **violation** — absolute claim "an unchanged lockfile makes no registry
  lookups" — evidence: `docs/ADVISORY-LIFECYCLE.md:311` — reason: fixed in this
  diff (scoped to this check; the test is renamed to "… makes no
  introduced-package registry lookups").
- **clean** — failure-reason tests assert the cause; refusal tests are refused
  by the rule they name, each with an allowed control. Existing tests still
  reach their own reasons: `advisory_qualify_test.ts` new-exposure cases. Reason
  text is scrubbed through `inline`. There are no hidden files, workflow changes
  or persisted-shape changes. Australian English is used throughout.
  Review-enforced rules checked: dummy/"how" tests, "Nothing exists only for a
  test to read", "Check where you insert", "A new precondition must not stop
  existing tests short", "Avoid over-engineering".

## Test Plan

- Added `worker/deno/tests/advisory_introduced_packages_test.ts`, which covers:
  - de-duplication and sorting, and a version bump counting as introduced;
  - an old unyanked crate qualifying;
  - too young, with the eligibility time;
  - exactly the minimum age passing;
  - yanked even with no age requirement;
  - a rejected lookup naming its cause;
  - an absent version and an unparseable timestamp;
  - npm with no age requirement qualifying while the registry is down;
  - a young version failing while an older version of the same name passes;
  - scrubbed cause text.
- No test asserts mock call lists, counts or order (CODING-STANDARDS.md, "Dummy
  tests and how tests are refused", rule 2). The "no lookup" cases use a failing
  registry boundary and assert the passing verdict, so a stray lookup fails them
  through the outcome.
- Added cases to `worker/deno/tests/advisory_qualify_test.ts`, driving
  `runAdvisoryQualify`:
  - an unchanged lockfile qualifies although every registry boundary fails;
  - a crate 1h old fails and one 48h old passes;
  - exactly the minimum age passes;
  - a yanked crate fails and the same crate unyanked passes;
  - a crates.io lookup failure fails closed with its cause;
  - an absent version fails closed;
  - deno.lock: a young npm package fails, and an excluded one passes although
    the registry boundary fails;
  - a version bump is checked as introduced.
- No existing assertion was changed or removed. The existing new-exposure tests
  at `advisory_qualify_test.ts` (npm:lodash, crates.io:smallvec) now also trip
  the new check, and they still assert and reach their own exposure reasons.
- Targeted run on the final head (`deno task test:unit` over the advisory, OSV,
  fix-suitability and tool-release-age test files): 218 passed, 0 failed.
- `./quality.sh < /dev/null` on the final code head 7c895725a:
  `Result: PASSED
  (with skipped checks)`. Config integration was skipped (no
  `.config.json`), and checkov was skipped (not on PATH; the CI checkov job is
  authoritative).

Not done or not checked:

- A yanked pin already on the base still has no retention qualification.
- There is no fleet template migration, no Dependabot reconciliation and no
  emergency-exception command.
- No owner-agreed deadline exists.
- The reviews ran on ad68901ba. The fixes in 7c895725a, made for the Standards
  findings, were not re-reviewed.
