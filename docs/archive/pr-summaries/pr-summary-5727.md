## Summary

Completed ruleset-refusal diagnosis and evidence-based recovery of stale fleet
back-offs. Unrelated issues remain eligible when a trusted tally proves that
admin repairs caused its threshold; setup, clone and unknown failures keep their
holds. Closes #5727.

## Spec

### Intent and Rationale

- PR #5800 already supplied planning, verified completion, durable blockers and
  local action scoping. This change completes diagnosis and fleet-wide recovery
  through those existing paths.
- A 403/404 alone cannot distinguish unavailable settings from insufficient
  access. Diagnosis preserves the actual failed request and uses further
  read-only evidence before assigning a more specific cause.

### Essential Design Decisions

- A stale detail 404 allows one bounded refresh of complete ruleset references
  and effective branch rules. Organisation rulesets use their supported GET
  endpoint and remain untouched. Existing authority can supplement inherited
  protection with a repository rule, followed by affirmative verification.
- Finding repairs change the required approval setting without changing merge
  methods or other protections. Inaccessible reads and unverified writes cannot
  complete a finding; genuine local errors remain worker faults.
- `isActionScopedFailurePhase` owns action classification; `tallyBackOffApplies`
  owns fleet hold reclassification. Complete trusted evidence can release an
  ordinary threshold hold when remaining repository or unknown events are below
  the configured threshold, including old events. Clone-corruption holds and
  incomplete evidence retain their blocking effect.
- Persisted formats remain backward compatible: phase is optional on tally
  markers, legacy worker prefixes are recognised at their anchored position, and
  existing local records remain readable. GitHub history stays intact; local
  evidence retains its normal expiry and separate per-scope bounds.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@932c9d50dffd — since
  2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue Classification: **partially superseded** by merged PR
  #5800, commit `c10d98c0f517f9125f881a4191d77dcfa086e946`.
- The owner's recurrence report identified 48 admin-finding tally comments and
  manual mitigation. No production tally archive was supplied here; tests use
  deterministic fixtures rather than claim a fleet-wide measurement.
- Read-only GitHub observations and the documented repository/organisation
  endpoints informed the fixtures. The historical production 404's cause remains
  unverified; this run made no live settings write.

## Evidence

Backend/CLI only; no UI files or screenshots. The production planner, repair,
release and `findNextIssue` paths are exercised by the tests below. Supported
read paths follow GitHub's
[repository rulesets API](https://docs.github.com/en/rest/repos/rules) and
[organisation rulesets API](https://docs.github.com/en/rest/orgs/rules).

```mermaid
flowchart TD
    A[Admin finding] --> P[Read-only plan and diagnosis]
    P -->|Required value observed| C[Verified completion]
    P -->|Access unavailable| B[Deduplicated finding blocker]
    P -->|Authorised scoped change| W[Apply required change]
    W --> V[Fresh read]
    V -->|Required value observed| C
    V -->|Refused or unverified| B
    T[Trusted complete fleet tally] --> S{Failure scope}
    S -->|Action evidence explains threshold| E[Independent issues eligible]
    S -->|Repository, unknown or incomplete| H[Keep repository hold]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence: `worker/deno/lib/admin_only_finding.ts::diagnoseRefusal`,
  `worker/deno/lib/repo_settings_harden.ts::rulesetReadEndpoint` and
  `worker/deno/tests/admin_ruleset_recovery_test.ts` — reviewer: met
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts` and
  `worker/deno/tests/issue_worker_test.ts` cover durable blockers, changed
  permissions, inherited protection and observed recovery — reviewer: met
- **met** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts::fast-failure deps - findNextIssue releases an action-only legacy backoff but retains repository failures`,
  `worker/deno/tests/repo_fast_failure_recovery_test.ts` and
  `worker/deno/tests/default_branch_approval_test.ts` — reviewer: met
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_recovery_test.ts` and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reviewer:
  met
- **unrequested** — Converted the log-prefix lint test's file traversal to
  synchronous reads — reviewer: unrequested — reason: the first full gate failed
  its per-file unit-duration check on this scan; the change removes asynchronous
  I/O overhead while preserving its scan and assertion.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Test-only ruleset snapshot members — evidence:
  `worker/deno/lib/repo_settings_harden.ts:165` and
  `worker/deno/lib/repo_settings_harden.ts:166` — reason: fixed in this diff by
  removing the unused fields.
- **violation** — Unrelated settings could hide non-404 ruleset detail faults —
  evidence: `worker/deno/lib/repo_settings_harden.ts:2208` — reason: fixed in
  this diff; server and malformed responses fail loudly with a healthy control.
- **violation** — Generated tally/back-off wording omitted the recovery
  exception — evidence: `worker/deno/lib/repo_fast_failure_issue.ts:335` and
  `worker/deno/lib/repo_fast_failure_issue.ts:673` — reason: fixed in this diff.
- **clean** — Final independent review found no remaining violations. Checked
  review-enforced over-engineering rules, test-only members, fail-loud errors,
  anchored markers and look-alikes, bounded pagination, legacy compatibility,
  production caller coverage, specific refusals, dummy/how tests, edited
  expectations, preserved assertions and documentation accuracy.

## Test Plan

- Observed focused admin recovery regressions fail before implementation, then
  pass after it. Running the new recovery fixtures against an isolated
  `origin/main` archive produced 15 failures and 8 passes. This reproduces the
  missing behaviours, not the historical production 404's underlying cause.
- `worker/deno/tests/admin_ruleset_recovery_test.ts`: ambiguous 403/404,
  inherited organisation reads and safe supplementation, stale/missing IDs, role
  changes, unchanged blockers across restart, explicit plan limits, refused
  writes, unreadable verification and complete-list requirements.
- `worker/deno/tests/repo_fast_failure_recovery_test.ts`: 48 legacy admin events
  across restart, mixed/setup/unknown tallies, clone holds, inaccessible or
  malformed/capped evidence and quoted marker/phase look-alikes.
- `worker/deno/tests/repo_fast_failure_issue_test.ts` and
  `worker/deno/tests/repo_fast_failure_tracker_test.ts`: new/legacy markers,
  hostile marker inputs, truthful emitted recovery text, retained local action
  history and setup failures, and clearing stale diagnostic pointers.
- `worker/deno/tests/run_core_production_deps_fast_failure_test.ts`: real
  release wiring and fresh `findNextIssue` factories retain setup holds and
  select unrelated eligible work. Policy thresholds and fleet authors flow from
  the production configuration.
- Existing admin expectations now require affirmative list evidence for stale
  IDs and treat ambiguous HTTP status as unknown. Their write-cause and
  preservation assertions remain. `worker/deno/tests/issue_worker_test.ts`
  removes retry delay through its existing configuration seam, retaining retry
  assertions. `worker/deno/tests/log_level_prefix_lint_test.ts` retains its
  original source scan and assertion with synchronous I/O.
- Marker negative-document corpus: base 1,634 documents yielded one false
  positive; head 1,636 yielded zero. Positive old/new formats and rejected
  look-alikes are covered by deterministic tests. No broader discovery campaign
  was run.
- Final targeted unit command: **490 passed** (445 parallel, 45 serial),
  covering the changed tests plus existing hardener/setup, fleet back-off and
  required-review regressions. Formatting, linting and type checks passed.
  Manifest checks passed: **851 passed, 1 ignored**.
- `./quality.sh < /dev/null`: **passed with skipped checks**. Full unit tests,
  lint, type checks, formatting, workflow/documentation checks, Semgrep,
  gitleaks and the release-tag ruleset check passed. The unit gate excludes its
  existing 43 integration suites. Config integration was skipped because its
  Deno/config prerequisites were unavailable; Checkov was skipped because
  neither Checkov nor its pinned container image was installed.
- `deno task pr-summary-check`: **passed**, with zero blocked or unchecked
  gates; reproduction status is not applicable to this issue's labels.
- Security review: existing token authority, scoped write fields and affirmative
  verification remain required. No privilege escalation, inherited-rule edit or
  new dependency was introduced by this implementation.

## Merge verification

Required CI and the routine PR review remain pending.

Skipped/not checked: config integration, Checkov and the existing integration
suites described above; the historical production 404's root cause and live
admin mutation were not verified. These remain validation limits.
