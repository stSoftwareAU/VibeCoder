# PR Summary — Issue #5717: offer the current audit templates to fleet repos with older audit workflows

## Summary

Before this change, a fleet repository whose audit workflow ran only
`cargo audit` or `npm audit` counted as having the `cargo-audit` or `npm-audit`
spec. The workflow auditor therefore never offered it the current template, the
one with the deduplicated tracking issues. This PR closes that migration gap
under criterion 1 ("Migrate … reusable fleet patterns"):

- The `cargo-audit` and `npm-audit` specs in
  `worker/deno/lib/workflow_definitions.ts` each gain a second detection group:
  the ecosystem's own tracking-marker reader from the template's `track` job.
  - Cargo: `vibe-advisory-track key=\"(?<key>crates\\.io:`.
  - npm: `vibe-advisory-track key=\"(?<key>npm:`.
- New helper `advisoryTrackingReader(ecosystem)` produces that text. Both the
  template's jq and the detection pattern use it, so the two cannot drift. The
  rendered npm template is byte-identical to before.
- The cargo template's "Audit dependencies" step comment changes; nothing else
  in the rendered cargo template does. The comment had been copied from the npm
  template and read "A scheduled run runs plain npm audit at high severity".
  That text satisfied npm-audit's audit group, so in a Rust and Node repository
  the npm-audit partial issue would have named `cargo-audit.yml`. The comment
  now describes the cargo step: plain `cargo audit` on a schedule or without a
  committed `Cargo.lock`, and exposure keyed by advisory, crate, version, source
  and dependency edge.
- A workflow that has the audit command but not the tracking job is now classed
  partial. The next workflow sync raises its existing partial-match issue in
  that repository, carrying the current template. A workflow built from the
  template stays present.
- Each ecosystem has its own pattern, so one ecosystem's template never
  satisfies the other spec's tracking group.
- An open workflow-sync request for these specs now stays open until the
  template is adopted. `purge_stale_workflow_issues.ts` closes a request only
  once its spec is present.
- The `## Migration` section of `docs/ADVISORY-LIFECYCLE.md` describes all of
  this.

The criteria stay partial (see below). Part of #5717.

## Spec

### Intent and Rationale

- The Migration section recorded that no fleet repository was offered the
  current template. Adding a detection group reuses workflow sync's existing
  partial-match issue, which already carries the template. A separate spec would
  have filed a second audit workflow request beside the existing one.

### Essential Design Decisions

- The tracking pattern is the marker reader inside the jq. It is not the marker
  name, because the template's YAML comment also names the marker, and a comment
  must not count as a tracking job.
- Each ecosystem has its own pattern. The auditor matches every file against
  every spec, so a shared pattern would have made `npm-audit` present from
  `cargo-audit.yml` alone.
- The cargo template must not contain any npm-audit audit alternative
  (`npm audit`, `npm-audit`, `audit-ci`). Otherwise `cargo-audit.yml` satisfies
  npm-audit's audit group. The auditor keeps the first file that satisfies the
  most groups, so the npm-audit partial issue would name the cargo file.
- #1578 and #1579 decided that any alternative audit implementation satisfies
  the audit capability. That still holds: the alternatives stay one OR group.
  Only the new tracking group is reported missing.
- Known limits, left as they are:
  - The auditor scores each file separately, so an audit command and a tracking
    job in two different files still read as partial.
  - The auditor matches substrings in comments too. A fleet workflow whose
    comment names `npm audit` or `cargo audit` still satisfies that spec's audit
    group.
  - Workflow sync does not raise a new partial issue while a fleet-authored one
    with the same tag exists, open or closed. A closed issue retired by a
    trusted applicability closure is the exception, so repositories whose
    earlier partial issue was closed are not offered the template again.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@b75928f2c7c3 — since
  2026-12-01T18:58:25Z (issue opened) — 8 overlapping, 0 cited by an owner, 3
  delivered by this issue — INCOMPLETE.
  - **Classification: partially superseded.** #5765, #5805, #5886 and the later
    merged PRs for this issue delivered earlier parts. #5752 and #5755 (Issue
    #5751) moved minimum age to selection time. None contradicts this change.
  - The eight listed commits were checked in the previous PR for this issue. The
    only commit main has gained since, `b75928f2c7c3` (#5913, Issue #5879),
    touches no file this PR or the issue names; checked with `gh api`.
  - The worker did not check `notify_audit_failure.ts` or
    `quarantine_exemption.ts`. This diff touches neither.
- Earlier closed partial-match issues suppress a new one, as `issueExistsByTag`
  in `worker/deno/setup/workflow_sync.ts` shows. No fleet repository was
  migrated or observed in this run.

## Evidence

Backend auditor, test and docs change only. No UI files are touched.

```mermaid
flowchart LR
    W[Fleet repo audit workflow] --> A{audit command?}
    A -- no --> M[missing: Add workflow issue]
    A -- yes --> T{own ecosystem tracking reader?}
    T -- no --> P[partial: Complete workflow issue carrying the current template]
    T -- yes --> OK[present: request closed by purge]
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
  output; do not blanket continue-on-error, ignore IDs indefinitely, or rely on
  free-text model guesses. — evidence:
  `worker/deno/tests/workflow_auditor_test.ts::workflow_auditor - an older npm audit workflow is PARTIAL, missing only tracking (Issue #5717)`,
  `worker/deno/tests/workflow_auditor_test.ts::workflow_auditor - the current cargo template and an older npm audit workflow: only cargo-audit is PRESENT (Issue #5717)`,
  `worker/deno/tests/setup_workflow_sync_test.ts::issueBodyPartial - cargo-audit partial body lists audit detected, tracking missing and the track job (Issue #5717)`
  — reviewer: partial — reason: Rust and Node fleet repositories with older
  audit workflows are now offered the current template. VibeCoder's own
  workflows were migrated earlier. Still missing:
  - A Deno fleet audit template; no Deno spec offers tracking.
  - Nested lockfiles; the cargo and npm templates audit only the root lockfile.
  - Structured scanner output for `java-dependency-check`.
  - No fleet repository has been migrated yet.
- **partial** — File/reconcile one deduplicated issue per canonical upstream
  advisory and affected dependency in each affected repo, including low/medium
  severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs, capture
  affected resolved versions/inventories, source URL, severity, exposure, first
  seen, verified fixed version (or explicitly none/unknown), fix availability
  date, remediation deadline per canonical policy, and next review. — evidence:
  `worker/deno/tests/npm_audit_track_5717_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: this diff does not change it. Still missing:
  - A Deno fleet template, so "each affected repo" does not hold for Deno.
  - The exposure field.
  - Internal-vulnerability marking and public-repo privacy in the fleet bodies.
  - A remediation deadline. No canonical deadline policy is agreed, and the
    issue says not to invent one.
- **partial** — No available fix: report and create/update tracked issue, keep
  it open, defer repair execution with a recheck date; when a verified fix
  appears update the SAME issue, clear defer marker, assign actionable
  severity/priority and remediation deadline under agreed policy; escalate
  active exploitation; close only after fresh evidence. — evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/cargo_audit_template_5717_test.ts` — reviewer: partial —
  reason: this diff does not change it. Still missing:
  - Promotion still sets no priority or deadline, because no policy is agreed.
  - The fleet templates do not escalate active exploitation.
  - Deno fleet repositories are not covered.
- **partial** — Tests: repeated observations dedup, cross-feed aliases,
  unfixable finding passes advisory qualification but files issue, newly fixable
  promotes existing issue, deadline transition, mixed fixable/unfixable
  findings, unaffected versions, malformed/empty/unavailable feed, no stale
  results, PR unchanged-lock check required, concurrent filing, safe
  permissions, no duplicate post-merge validation. Retain SAST/secrets
  requirements and current supply-chain controls. Document migration and
  demonstrate on VibeCoder and a representative Deno/Rust fleet repo without
  blocking current AutoTrader deployment recovery. — evidence:
  `docs/ADVISORY-LIFECYCLE.md` (`## Migration`),
  `worker/deno/tests/purge_stale_workflow_issues_test.ts::purge - a cargo-audit request stays open for an older cargo audit workflow and closes for the current template (Issue #5717)`
  — reviewer: partial — reason: the migration path is now documented and tested.
  Still missing:
  - A demonstration on a representative Deno/Rust fleet repository, which needs
    writes to another repository, outside this run's `gh` scope.
  - A deadline-transition test, which needs an agreed deadline policy.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A test must be able to fail on the wrong input: the shared
  tracking pattern let one ecosystem's template satisfy the other spec, and only
  single-ecosystem fixtures were tested — evidence:
  `worker/deno/lib/workflow_definitions.ts` — reason: fixed in this diff
  (per-ecosystem `advisoryTrackingReader`, plus two Rust+Node tests that failed
  on the first commit).
- **violation** — Prose about the PR's own change: the doc said a partial issue
  is raised "once" and skipped "whether it is open or closed", dropping the
  fleet-author and retired-closure conditions — evidence:
  `docs/ADVISORY-LIFECYCLE.md` — reason: fixed in this diff (reworded from
  `issueExistsByTag`).
- **violation** — Changing what a shared helper finds changes every caller: the
  stale-request purge and the allowed-actions list had no test under the new
  result — evidence: `worker/deno/lib/workflow_definitions.ts` — reason: fixed
  in this diff:
  - Purge: new test in `worker/deno/tests/purge_stale_workflow_issues_test.ts`,
    red on base.
  - Allowed actions: covered by the existing test "a partial spec's third-party
    action is included alongside the missing specs' (Issue #4448)". A
    cargo-audit-specific test cannot discriminate, because its references are
    shared with the other Rust specs.
- **clean** — The reviewer checked these and found them compliant:
  - Edited expectations still go red without their code.
  - New tests drive `auditRepoWorkflows`, `issueBodyPartial` and
    `purgeStaleWorkflowIssuesForRepo` and assert outcomes.
  - Nothing exists only for a test to read; there is no host state.
  - Australian English.
  - Review-enforced rule checked: "Check where you insert".
- **clean** — Re-review of the cargo comment fix (`bacea90ee0`):
  - The new comment is accurate against the cargo "Audit dependencies" script.
  - Both new assertions go red with the earlier `workflow_definitions.ts`.
  - Australian English; `deno fmt --check` and `deno lint` pass.
  - The reviewer noted that `findMissingGroups` matches comments as well as
    code. That matcher is unchanged on this branch, so it is not a breach by
    this diff; it is recorded under the known limits.

## Test Plan

- New tests, all in `worker/deno/tests/workflow_auditor_test.ts` unless noted:
  - "the current cargo-audit template is PRESENT for a Rust repo" and "the
    current npm-audit template is PRESENT for a Node repo". These pin the
    pattern against marker drift and are green on base by design.
  - "an older npm audit workflow is PARTIAL, missing only tracking", covering
    the `npm audit` and `audit-ci` alternatives.
  - "the tracking marker named only in a YAML comment stays PARTIAL".
  - "the current cargo template and an older npm audit workflow: only
    cargo-audit is PRESENT" and "the current npm template alone leaves
    cargo-audit MISSING, not partial". Both were observed red on the first
    commit's shared pattern. The first now also asserts that the npm-audit
    partial's `foundIn` is `npm-audit.yml`.
  - "the current cargo template alone leaves npm-audit MISSING, not partial". It
    and the `foundIn` assertion were observed red at `56af318b58`, before the
    cargo comment was reworded, and pass after.
  - `worker/deno/tests/setup_workflow_sync_test.ts`: "issueBodyPartial -
    cargo-audit partial body lists audit detected, tracking missing and the
    track job".
  - `worker/deno/tests/purge_stale_workflow_issues_test.ts`: "purge - a
    cargo-audit request stays open for an older cargo audit workflow and closes
    for the current template". Observed red with base `workflow_definitions.ts`
    restored.
- Edited existing tests:
  - "workflow_auditor - … `cargo audit` CLI satisfies the audit capability …"
    (#1578) and "regression #1579 - `cargo audit` in security.yml satisfies the
    cargo-audit audit capability":
    - The obsolete behaviour is "present". Criterion 1's migration requires an
      older workflow to be offered the template, so these are now partial.
    - The #1578 behaviour remains: the CLI satisfies the audit group. It is
      asserted by `missingGroups` equalling exactly the tracking group, which
      fails if the alternatives split into AND groups.
  - "workflow_auditor - all workflows present for Rust repo": its CLI-only
    fixture is replaced by the current template. The
    `present 6 / partial 0 /
    missing 0` assertions are unchanged. The CLI
    alternative stays covered by the #1578 test.
  - `worker/deno/tests/workflow_definitions_test.ts` "alternative-implementation
    specs use a single OR group": expects 2 groups for `cargo-audit`. The loop
    checking that the alternatives are in group 0 is kept.
- Results:
  - Twelve touched or related suites passed on head `bacea90ee0` (392 passed, 0
    failed):
    - the auditor and its two local-path suites;
    - alternative-groups, definitions, workflow sync, purge, sync-actions and
      audit-conformance;
    - the cargo and npm template suites and the npm track suite.
  - `timeout 1500 ./quality.sh < /dev/null` on `4734dc24e5`: exit 0, PASSED with
    skipped checks. Config integration and Checkov were skipped because their
    tooling is not installed here. It was not re-run on `bacea90ee0`. That
    commit was checked with `deno fmt --check` and `deno lint` on its two files.
    The worker re-runs the quality gate on this head.
  - `deno task pr-summary-check --base main --labels top-priority,failed-once`:
    0 blocked, 0 not checked.

Not done:

- No Deno fleet template.
- No nested-lockfile inventory.
- No exposure, privacy or internal marking in the fleet bodies.
- No active-exploitation escalation in the fleet templates.
- No remediation deadline, because no canonical policy is agreed.
- No fleet-repository demonstration.

Not checked: whether any fleet repository already has a closed cargo-audit or
npm-audit partial issue that would suppress the new offer.
