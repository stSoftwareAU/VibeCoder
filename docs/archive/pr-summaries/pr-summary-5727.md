## Summary

Complete ruleset-refusal diagnosis and evidence-based recovery of stale fleet
back-offs. Confirmed action refusals no longer freeze independent work; ambiguous
access and genuine repository failures retain their safeguards. Closes #5727.

## Spec

### Intent and Rationale

- PR #5800 already delivered read-first repairs, verified completion, durable
  blockers and local action scoping. This diff completes ruleset diagnosis and
  recovery from legacy fleet tally holds through those existing paths.
- A 403/404 alone cannot establish absence, inheritance or plan support. Preserve
  the failed request and require affirmative read-only evidence for a more
  specific diagnosis.
- Existing `listRepoRulesets` treats 404 as an empty list and reads one page.
  Recovery uses a strict complete reader without changing that helper's other
  callers.

### Essential Design Decisions

- Refresh stale ruleset references and effective branch rules once. Read
  organisation rulesets at their supported endpoint; supplement inherited
  protection only through an authorised repository write and fresh verification.
- An approval-only finding repair preserves the existing merge policy and other
  protections. Explicit GitHub plan limitations take precedence over generic
  read/write refusals; insufficient token authority still prevents writes.
- `isActionScopedFailurePhase` owns phase classification and
  `tallyBackOffApplies` owns fleet hold reclassification. Release an ordinary
  threshold hold only with complete, trusted action evidence and fewer remaining
  repository/unknown events than the configured threshold, including old events.
  Clone-corruption holds and incomplete evidence remain blocked.
- Persisted formats remain readable: phase is optional on legacy markers and
  the legacy worker prefix is recognised at its anchored position. Retain local
  action evidence separately within its existing expiry, preserve GitHub
  comments, and discard an action-only local diagnostic pointer before recording
  a new setup failure.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@932c9d50dffd — since 2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue
  Classification: **partially superseded** by merged PR #5800, commit
  `c10d98c0f517f9125f881a4191d77dcfa086e946`; its implementation is already on
  the base branch. `INTENT.md` is absent locally and its GitHub contents read
  returned HTTP 404.
- The owner's recurrence report described 48 admin-finding tally comments and
  manual mitigation. The 48-event test is synthetic; no production tally archive
  or fleet-wide measurement is claimed.
- The historical production 404's underlying cause remains unverified. No live
  settings write was performed.
- This executor explicitly prohibits delegation. The two review axes below are
  direct executor assessments of the diff, not independent subagent verdicts.
  Earlier run claims of independent review and gate results are not reused.

## Evidence

Backend/CLI changes; no UI surface. REST fixtures follow GitHub's documented
[repository rulesets API](https://docs.github.com/en/rest/repos/rules) and
[organisation rulesets API](https://docs.github.com/en/rest/orgs/rules).

```mermaid
flowchart TD
    F[Admin finding] --> R[Read-only plan and diagnosis]
    R -->|Required value observed| C[Verified completion]
    R -->|Unavailable or insufficient authority| B[Deduplicated finding blocker]
    R -->|Authorised scoped change| W[Write and read again]
    W -->|Required value observed| C
    W -->|Refused or unverified| B
    T[Complete trusted fleet tally] --> S{Evidence explains hold}
    S -->|Action events caused threshold| E[Independent issues eligible]
    S -->|Repository, unknown or incomplete| H[Keep repository hold]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

Direct executor review under this run's no-delegation instruction.

- **met** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence: `worker/deno/lib/admin_only_finding.ts::diagnoseRefusal`,
  `worker/deno/lib/repo_settings_harden.ts::readRulesetSummaries` and
  `worker/deno/tests/admin_ruleset_recovery_test.ts` — reviewer: met
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/admin_only_finding_test.ts` and
  `worker/deno/tests/issue_worker_test.ts` — reviewer: met
- **met** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/repo_fast_failure_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_tracker_test.ts`,
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` and
  `worker/deno/tests/default_branch_approval_test.ts` — reviewer: met
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_recovery_test.ts` and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reviewer: met
- **unrequested** — Synchronous I/O in the existing log-prefix scan — reviewer:
  unrequested — reason: restoring its base implementation failed the existing
  unit-duration gate at 1.37 seconds while its assertions passed; retain the
  checkpoint's small optimisation without changing its scan or assertion.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

Direct executor review; independent review remains pending.

- **clean** — Reviewed the remaining diff for scope, Australian English,
  fail-loud errors, bounded reads, preserved authority and protections, anchored
  markers, persisted-data compatibility, and accurate documentation. Checked
  review-enforced over-engineering rules, duplicate imports, test-only members,
  dummy/how tests, real production callers, discriminating refusals, retained
  assertions and insertion boundaries. No outstanding violation was identified
  by this direct review.

## Test Plan

- Final focused `deno task test:unit` run: **588 passed** (541 parallel,
  47 serial), with exit status zero. Formatting, lint and type checks passed.
- `worker/deno/tests/admin_only_finding_test.ts`: the new tests named
  `explicit write limitations survive successful diagnostic reads` and
  `explicit plan evidence takes precedence over an ambiguous earlier read`
  each failed against an isolated `origin/main` archive with the base production
  code and existing doubles, then passed after the fix. The first returned
  `ruleset-missing`; the second returned `read-refused`. Both now require
  `rulesets-unsupported`, preserve the cause and include successful controls.
  The error fixture is the existing ruleset failure fixture's explicit HTTP 403
  upgrade message, not a reproduction of the historical production 404.
- `worker/deno/tests/admin_ruleset_recovery_test.ts`: real hardener/planner
  integration for ambiguous 403/404, stale/missing IDs, inherited protection,
  revoked/restored permissions, unchanged blockers, refused writes and fresh
  verification. Malformed, incomplete and capped list evidence cannot complete a
  repair. Existing `worker/deno/tests/issue_worker_test.ts` verifies blocker
  author/age filtering and absence of agent turns for unchanged blockers.
- `worker/deno/tests/repo_fast_failure_recovery_test.ts`: legacy action-only
  tallies across restart, setup/unknown/mixed failures, clone holds and
  inaccessible/malformed/capped evidence. `worker/deno/tests/repo_fast_failure_issue_test.ts`
  covers phase emission, legacy counting, quoted and hostile marker inputs.
- `worker/deno/tests/repo_fast_failure_tracker_test.ts`: real temporary state
  storage retains action history without evicting setup events, drops stale
  action-only pointers and clears local history after success.
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` drives the
  production release wiring and fresh `findNextIssue` factories: an action-only
  legacy hold permits issue 101, while a setup hold selects independent issue
  202. Configuration supplies the threshold and trusted fleet authors.
- Existing regression suites run in the focused command:
  `worker/deno/tests/repo_settings_harden_test.ts`,
  `worker/deno/tests/default_branch_approval_test.ts`,
  `worker/deno/tests/issue_worker_wiring_test.ts`,
  `worker/deno/tests/repo_fast_failure_fleet_backoff_5076_test.ts`,
  `worker/deno/tests/setup_repo_settings_harden_test.ts`,
  `worker/deno/tests/setup_repo_settings_audit_close_test.ts`,
  `worker/deno/tests/milestone_ruleset_read_test.ts`,
  `worker/deno/tests/ruleset_failure_test.ts` and
  `worker/deno/tests/log_level_prefix_lint_test.ts`.
- Edited existing expectations retain refusal/preservation assertions: a stale
  ID now needs complete list evidence, and generic 403/404 no longer claims a
  plan limitation. Worker retry tests use their existing zero-delay config
  seam. Production wiring imports are consolidated and its new phase assertion
  supplements the existing count/absence checks. The log-prefix scan retains
  its file selection and original assertion.
- Marker negative corpus: the current production parser accepted none of 4,221
  base and 4,223 head PR-summary/test-source files: **0 false positives**.
  These documents are not a production comment archive; false negatives in live
  comments were not measured. Positive legacy/current formats and rejected
  look-alikes passed their deterministic tests.
- Rule wiring: `isActionScopedFailurePhase` serves `isFastFailure`,
  `pruneEvents`, `decayRecords`, `repoFastFailureState` and
  `readRepoFastFailureTally`. `tallyBackOffApplies` serves
  `recordRepoFastFailureTally` and `lookupFleetDiagnosticBackOffs`; the tracker,
  tally and production-selection suites above cover these paths.
- Persistence/recovery pairs checked: refused findings keep historical comments
  while fingerprints, permission changes and expiry allow reassessment; observed
  healthy settings complete without a write. Local fast-failure events expire
  or clear after success, and action-only diagnostic pointers are discarded.
  Fleet holds are derived afresh from retained comments after restart.
- Security: this recovery implementation adds no privilege source, organisation
  write, dependency or caller endpoint. Repository writes preserve their
  existing field allowlist and require the existing capability check plus
  affirmative verification. The
  production selection change adds no merge path; required-review regressions
  remain green. No twinned rule copy was found for the shared classification
  owners.
- `./quality.sh < /dev/null`: **passed with skipped checks**, exit status zero.
  Full Deno tests, type checks, lint, formatting, completeness/workflow checks,
  Markdown/Mermaid validation, Semgrep, gitleaks and the release-tag ruleset check
  passed. The unit gate excludes its existing 43 integration suites. Config
  integration reported missing Deno/config prerequisites; Checkov reported no
  installed binary or container scan route.
- `deno task pr-summary-check --base origin/main`: **passed** with zero blocked
  or unchecked gates. Its review-format check does not establish independent
  review; the review assessments above are explicitly direct executor reviews.

## Merge verification

Required CI and independent PR review remain pending.

Skipped/not checked: config integration, Checkov and the gate's excluded
integration suites; live settings mutation, the historical production 404's
cause and independent subagent review. No production fleet measurement is
claimed. Independent PR review and required CI remain pending.
