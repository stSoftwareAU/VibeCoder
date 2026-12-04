## Summary

Dependency audit is now fix-aware, and each advisory is tracked once. Part of
#5717.

- **Merge qualification on every non-draft PR.** `advisory-qualify` runs inside
  the one required check `gate`, through
  `.github/workflows/advisory-qualification.yml`, which `quality.yml` calls. It
  scans the base lockfile and the exact PR candidate through OSV. Unchanged
  exposure passes as a tracked risk; new or increased exposure, an unknown fix
  status and a failed scan fail. It has no `paths` filter, so a PR whose
  lockfiles did not change is qualified too. The two inventories (`worker/deno`,
  `container/deno-seed`) run in parallel as a matrix. The minimum dependency age
  is read from the base checkout, so a PR cannot relax the age applied to
  itself.
- **One tracking issue per advisory and dependency.** `advisory-track` runs only
  in the scheduled `advisory-tracking` job (`issues: write`) of
  `.github/workflows/dependency-audit.yml`. It creates, updates, promotes or
  closes tracking issues, found again by a `vibe-advisory-track` marker, and
  makes no writes when a scan fails. A deferred issue carries its recheck date.
  The same issue is promoted when a suitable fix becomes age-eligible, and it is
  closed only by a complete default-branch scan.
- **Suitable fix.** `assessFixSuitability` chooses the newest compatible
  candidate that clears the repository's own `minimumDependencyAge`. A
  too-young, incompatible or missing patch gives `no-suitable-fix`, with the
  candidate, its publication time and when it becomes eligible. An indeterminate
  candidate gives `unknown`, never no-fix.
- **Existing feeds.**
  - Plain `deno audit` stays as a scheduled detector of disclosures between
    merges. Its notifier runs with `--outage-only`, so an advisory no longer
    files a generic issue.
  - The Dependabot feed now keeps `first_patched_version` and the vulnerable
    range, and the alert-feed finding shows them.
  - `prompts/ci_fix/prompt.md` no longer sends CI repair after an unchanged
    advisory that has no suitable fix.

The Rust/cargo inventory, merging the Dependabot feed into this lifecycle and
the fleet demonstration are still open (see Acceptance Criteria).

## Spec

### Intent and Rationale

- The owner asked that existing exposure with no viable upgrade must not fail
  unrelated PRs or build a PR backlog. So the gate compares a fresh base scan
  with a fresh candidate scan, instead of failing on any advisory.
- OSV `querybatch` gives structured results with fix ranges, so no free-text log
  parsing is needed. Registry publication times come from the npm `time` map.
- Qualification runs inside `gate`, so no new required check or ruleset change
  is needed.

### Essential Design Decisions

- **Unchanged exposure passes even when a suitable fix exists.** The issue says
  to apply a remediation deadline "per canonical policy" and not to "infer a new
  SLA". No policy defines a number, so no fix is ever due at merge time; the
  scheduled tracker promotes the issue to actionable instead. The tracking-issue
  body says `per canonical policy — no numerical deadline is defined yet`.
- **JSR packages are reported as "not covered by any advisory feed", never as
  clean, and they do not fail the PR.** Both `advisory-qualify` (in the job
  summary) and `advisory-track` (in its result message) give the count. No
  advisory feed covers JSR. Failing every PR on them would block all work, which
  the owner's "I don't want a backlog of PRs" rules out.
- **Exposure is compared per package version and inventory, not through the full
  graph path.** A version or inventory that is new for an advisory key counts as
  increased exposure and fails.
- **The authorised emergency exception is accepted by `assessFixSuitability`,
  but no command reads one yet.** The issue asks for its regression test. Only a
  maintainer can grant one, so it is not wired to any CLI flag.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@0c975faa4a6f — since
  2026-12-01T18:58:25Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**:
  - #5752 put the canonical fix-aware rule into `CODING-STANDARDS.md` and
    `SECURITY.md` (minimum age selects the version; unchanged exposure is a
    tracked risk).
  - #5718 delivered only the release standard.
  - The record's INCOMPLETE item, `commands/notify_audit_failure.ts`, is at
    `worker/deno/commands/notify_audit_failure.ts`. `gh api …/commits?path=…`
    returns 0 commits since the issue opened.
- Owner comment of 3 December: #5751 owns eligible-version selection. This PR
  reuses that rule (`clearsMinimumAge` in `worker/deno/lib/tool_release_age.ts`)
  rather than restating it.

## Evidence

This change is backend, CLI and workflow only; there is no UI change. Issue
numbers the diff cites:

- #5717: Implement fix-aware dependency audit and deduplicated CVE issue
  lifecycle across the fleet
- #14: container/deno-seed npm dependencies have no age-quarantine or audit
  coverage
- #606: Milestone: #523 bug: idle-task scans re-file findings already open under
  other labels
- #2382: RTK run module: hook settings, prompt line, status and saved-token
  delta (worker/deno/lib/rtk_output.ts)
- #2619: Seven jobs install Deno with no module cache, unlike
  validate-scripts.yml's own pattern
- #4403: Add measured Apple egress containment before worker claims
- #4404: Merge milestone 'Agent containment: egress and credential isolation' to
  main

```mermaid
flowchart TD
    PR["Non-draft PR<br/>quality.yml (no paths filter)"] --> Q["advisory-qualification.yml<br/>matrix, contents: read"]
    Q --> C{"base scan vs candidate scan<br/>(min age from base)"}
    C -->|unchanged exposure| P["pass + tracked risk"]
    C -->|new or increased, unknown, scan failed| F["fail"]
    S["schedule / default-branch dispatch"] --> T["advisory-tracking<br/>issues: write"]
    T -->|complete scan| I["create / update / promote / close<br/>one issue per advisory + dependency"]
    T -->|scan failed| N["no writes"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Use complete inventories and fresh advisory data on every
  release-bound non-draft PR (unchanged lockfiles included) — evidence:
  `worker/deno/tests/audit_config_test.ts`,
  `worker/deno/tests/osv_advisory_scan_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts` — reviewer: partial — reason: the
  Rust/cargo inventories and the reusable fleet pattern are not migrated, and
  JSR has no feed (reported, not scanned).
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo — evidence:
  `worker/deno/tests/advisory_track_test.ts`,
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/advisory_identity_test.ts` — reviewer: partial — reason:
  the Dependabot alert feed still files its own high/critical issues outside
  this lifecycle, and exposure and internal-vulnerability fields are not
  captured.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/advisory_track_test.ts` — reviewer: partial — reason: OSV
  gives no known-exploited signal, so escalation fires only on critical
  severity, and no deadline policy exists to make a fix due before merge.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/audit_config_test.ts` — reviewer: partial — reason: no
  deadline-transition test (no deadline policy), no clear stale-results test,
  and no demonstration on VibeCoder or a Deno/Rust fleet repo.
- **partial** — A published patched version is not necessarily a suitable fix —
  evidence: `worker/deno/tests/advisory_fix_suitability_test.ts` (too-young,
  threshold crossing, older eligible, incompatible, no patch, authorised
  exception) — reviewer: partial — reason: no command reads an authorised
  exception, compatibility is a same-major semver rule rather than a resolver
  check, and the newest eligible candidate is always chosen.
- **partial** — First reconcile the standards and agree any numerical
  remediation deadlines with the owner; then implement the scanner/lifecycle
  against that single contract — evidence: `prompts/ci_fix/prompt.md`,
  `SECURITY.md`, `docs/ADVISORY-LIFECYCLE.md` — reviewer: partial — reason:
  #5752 put the fix-aware rule into `CODING-STANDARDS.md` on main and this
  branch implements against it, but no numerical deadline has been agreed with
  the owner, and deterministic workflow/ruleset detection is not implemented.
- **partial** — Non-regression qualification is mandatory, not merely a
  recommendation — evidence: `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/advisory_lifecycle_test.ts` — reviewer: partial — reason:
  exposure is compared per package version and inventory, not through transitive
  paths; yanked pins are not handled; "a suitable due fix not applied fails"
  cannot trigger while no deadline exists; no live demonstration on an unrelated
  PR.
- **unrequested** — `--trusted-author` filtering of tracking issues in
  `advisory-track` — reviewer: unrequested — reason: an issue body forged by an
  untrusted author must not be adopted as a tracker.
- **unrequested** — `clearsMinimumAge` extracted in
  `worker/deno/lib/tool_release_age.ts` — reviewer: unrequested — reason: the
  Standards review asked for one owner of the minimum-age comparison.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5717.json`, the
  routing allow-list entry and the inventory rows — reviewer: unrequested —
  reason: completeness checks require these for the new modules.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — An edited expectation must still go red: the deno-seed trigger
  test lost its `deno.json` assertion — evidence:
  `worker/deno/tests/audit_config_test.ts` — reason: fixed in this diff (it now
  parses the trigger `paths` lists)
- **violation** — A workflow behaviour change extends the validator: the
  `advisory-tracking` default-branch guard was not validated — evidence:
  `worker/deno/lib/dependency_audit_workflow.ts` — reason: fixed in this diff
  (guard required, negated event conditions rejected, base-side `--config`
  required; negative tests added)
- **violation** — A stub mirrors the real callee: the fake `gh` ignored
  `--search` and `--limit` — evidence:
  `worker/deno/tests/advisory_track_test.ts` — reason: fixed in this diff (no
  search; a full page fails loud; the fake honours `--state` and `--limit`)
- **violation** — Secret redaction on every outbound sink — evidence:
  `worker/deno/lib/advisory_track.ts`, `worker/deno/lib/advisory_qualify.ts` —
  reason: fixed in this diff
- **violation** — Docs match the code: a workflow header said an unapplied
  suitable fix fails — evidence: `.github/workflows/advisory-qualification.yml`
  — reason: fixed in this diff
- **violation** — Docs match the code: the docs said the notifier was unchanged
  — evidence: `docs/ADVISORY-LIFECYCLE.md` — reason: fixed in this diff
- **violation** — Nothing exists only for a test to read: the `exception` input
  to `assessFixSuitability` — evidence:
  `worker/deno/lib/advisory_fix_suitability.ts` — reason: required by #5717 (the
  issue asks for the authorised emergency exception regression test; the docs
  say no command reads one yet)
- **violation** — DRY: the age comparison and the group merge were restated —
  evidence: `worker/deno/lib/advisory_fix_suitability.ts`,
  `worker/deno/lib/advisory_lifecycle.ts` — reason: fixed in this diff
  (`clearsMinimumAge`, `mergeGroupFields`)
- **clean** — checked and compliant:
  - Australian English;
  - action pins, `persist-credentials: false`, read-only PR job permissions and
    no `pull_request_target`;
  - fail-closed scan paths;
  - issue-number provenance;
  - Mermaid diagrams.

  Review-enforced rules checked: "Check where you insert", dummy and "how"
  tests, documentation-drift scoping, and "A named test must exist".

## Test Plan

- **New tests:**
  - `worker/deno/tests/advisory_identity_test.ts`
  - `worker/deno/tests/advisory_fix_suitability_test.ts`
  - `worker/deno/tests/advisory_lifecycle_test.ts`
  - `worker/deno/tests/advisory_qualify_test.ts`
  - `worker/deno/tests/advisory_track_test.ts` (redaction, full-page listing,
    non-tracker issues ignored, uncovered JSR packages reported in the result
    message)
  - `worker/deno/tests/osv_advisory_scan_test.ts`
  - `worker/deno/tests/deno_lock_inventory_test.ts`
- **Edited tests:**
  - `worker/deno/tests/audit_config_test.ts`: the new workflow invariants each
    have a positive and a negative test. The deno-seed trigger test now asserts
    both seed files in the `pull_request` and `push` `paths` lists, which is
    stronger than the old whole-file check.
  - `worker/deno/tests/audit_failure_notifier_test.ts`: adds `--outage-only`
    coverage.
  - `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts`: "maps every field"
    also expects the two new fields. Four new tests cover a version, an explicit
    `null`, an absent key and a malformed identifier.
  - `worker/deno/tests/alert_feed_template_test.ts`: new tests for each First
    patched version line.
  - Fixture fields only, with no expectation changed: the other three alert-feed
    tests.
  - Pins and counts:
    - `worker/deno/tests/ci_fix_audit_in_pr_3116_test.ts`: section-scoped pins
      for the new ci_fix wording.
    - `worker/deno/tests/mod_test.ts`: command count 163 → 165, for the two new
      commands.
    - `worker/deno/tests/echo_consumer_completeness_test.ts`: one allow-list
      entry.
  - No behaviour assertion was removed.
- **Targeted run on the head:** the advisory, OSV, audit-config, release-age and
  echo-consumer tests gave 300 passed, 0 failed. The alert-feed tests gave 77
  passed, 0 failed. After the JSR fix, `advisory_track_test.ts`,
  `advisory_qualify_test.ts` and `advisory_lifecycle_test.ts` gave 77 passed, 0
  failed. The new JSR test was red-checked: with the `advisory_track.ts` change
  removed it fails.
- **Full gate:** `./quality.sh < /dev/null` on `e43fcecad` gave
  `Result: PASSED (with skipped checks)`. Config integration and checkov were
  skipped. An earlier run on `2a9806d24` failed "redact before truncate"; that
  was fixed in `e43fcecad`.
- **Not checked:**
  - no live OSV or GitHub run;
  - the workflows have not run in Actions;
  - no fleet-repo demonstration.
