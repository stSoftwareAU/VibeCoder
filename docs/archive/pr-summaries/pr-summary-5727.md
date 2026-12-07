## Summary

Complete read-only ruleset diagnosis and recovery of stale action-scoped
back-offs through the existing hardener and issue-selection paths. Preserve
repository failure holds and the historical evidence; reject incomplete tally
bodies before reporting eligibility. Closes #5727.

## Spec

### Intent and Rationale

- Merged PR #5800 supplied read-first repair, verified completion, durable
  finding blockers and local action scoping. This diff completes diagnosis and
  recovery from legacy fleet tallies without rebuilding those paths.
- A generic HTTP 403/404 cannot distinguish a missing ruleset, plan support or
  token visibility. Preserve the failed request and require affirmative reads
  before assigning a more specific cause.
- Existing `listRepoRulesets` in `worker/deno/lib/repo_rulesets.ts` reads one
  page and treats 404 as an empty list. Recovery needs a strict complete reader;
  its other callers retain their existing contract.

### Essential Design Decisions

- Refresh stale ruleset references and effective branch rules once. Read
  organisation rulesets through their supported endpoint. An authorised
  repository rule may supplement inherited protection; finding repairs preserve
  other protections and merge methods and require fresh verification.
- `isActionScopedFailurePhase` owns phase classification;
  `tallyBackOffApplies` owns fleet hold reclassification. Release ordinary tally
  holds only with complete, trusted action evidence and fewer remaining
  repository/unknown events than the configured threshold, including old events.
  Clone-corruption holds and incomplete evidence remain blocked.
- Retain backward compatibility with legacy markers and local records. Keep
  action history separately within its existing expiry; discard action-only
  diagnostic pointers before recording a new setup failure. GitHub evidence
  remains intact across recovery and restarts.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@932c9d50dffd — since 2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue
  Classification: **partially superseded** by merged PR #5800, commit
  `c10d98c0f517f9125f881a4191d77dcfa086e946`, inspected through the GitHub API
  and its PR. `INTENT.md` is absent locally and its contents API returns 404.
- The owner's recurrence report describes 48 admin-finding tally comments.
  Tests use synthetic fixtures; no production fleet measurement is claimed.
- The issue comment and archived worker log both truncate the original
  2,170-file pre-push failure before its failing-test section. The original
  failing test cannot be identified from those retained records. The archived
  recovery attempt timed out during another full unit run.
- Read-only calls to this repository's ruleset list and effective branch rules
  succeeded during this run; the token's repository permissions report push
  access without admin. These observations do not establish the historical
  production 404's cause. No live settings write was performed.

## Evidence

Backend/CLI change. REST fixtures follow GitHub's
[repository rulesets API](https://docs.github.com/en/rest/repos/rules) and
[organisation rulesets API](https://docs.github.com/en/rest/orgs/rules).
Operator sections checked and updated: finding repairs in `docs/SETUP.md`,
fast-failure repository/fleet back-off in `docs/CONFIGURATION.md`, and runtime
finding handling in `docs/USAGE.md`.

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

Executor assessment; independent Spec review has not run.

- **met** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence: `worker/deno/lib/admin_only_finding.ts::diagnoseRefusal`,
  `worker/deno/lib/repo_settings_harden.ts::readRulesetSummaries` and
  `worker/deno/tests/admin_ruleset_recovery_test.ts`.
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  merged [PR #5800](https://github.com/stSoftwareAU/VibeCoder/pull/5800),
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/admin_only_finding_test.ts` and
  `worker/deno/tests/issue_worker_test.ts`.
- **met** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/repo_fast_failure_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_tracker_test.ts`,
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` and
  `worker/deno/tests/default_branch_approval_test.ts`.
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_recovery_test.ts` and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts`.

- **unrequested** — Stabilise the existing file-lock publication test — reason:
  the full gate failed because its timer-driven observer saw none of forty
  short-lived lock holders. This validation repair retains both safety
  assertions and the forty contenders; lock production code is unchanged.

## Standards Review

Independent Standards review has not run under the explicit no-delegation
instruction. No independent verdict or provenance is claimed.

The executor checked authority, preservation of protections, bounded reads,
fail-loud errors, marker anchoring, persisted-data compatibility, scope, real
production callers, retained assertions and documentation. The unrelated
log-prefix scan optimisation was removed; its original assertions and
implementation pass the focused suite.

## Test Plan

- Final focused `deno task test:unit` run: **602 passed**, zero failed (555
  parallel, 47 serial). Formatting, lint and Deno type checks passed for the changed
  TypeScript files. Type checking was run from `worker/deno` with its config and
  frozen lockfile.
- `worker/deno/tests/admin_only_finding_test.ts`: the tests named
  `explicit write limitations survive successful diagnostic reads` and
  `explicit plan evidence takes precedence over an ambiguous earlier read`
  failed against an isolated `origin/main` archive with base production code
  and existing doubles, then passed on this branch. Base returned
  `ruleset-missing` and `read-refused` respectively instead of
  `rulesets-unsupported`. The explicit HTTP 403 upgrade fixture also appears in
  `worker/deno/tests/ruleset_failure_test.ts`; this does not reproduce the
  historical production 404.
- Added `worker/deno/tests/admin_ruleset_recovery_test.ts`: real planner/hardener
  integration for stale/missing IDs, inherited protection, ambiguous 403/404,
  explicit plan limitations, revoked/restored authority, unchanged blockers,
  refused writes and fresh verification. Malformed, capped and incomplete list
  reads cannot complete a repair.
- Added `worker/deno/tests/repo_fast_failure_recovery_test.ts`: legacy action
  tallies across restarts, mixed/setup/unknown failures, clone holds,
  inaccessible/malformed/capped evidence and quoted markers.
- Extended `worker/deno/tests/repo_fast_failure_issue_test.ts` for phase emission,
  legacy counting and hostile/quoted markers;
  `worker/deno/tests/repo_fast_failure_tracker_test.ts` for real temporary-store
  history retention and stale pointer removal; and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` for production
  release and `findNextIssue` wiring. An action-only hold permits issue 101;
  a setup hold retains protection and selects independent issue 202.
- Existing regression suites passed in the focused run:
  `worker/deno/tests/issue_worker_test.ts`,
  `worker/deno/tests/issue_worker_wiring_test.ts`,
  `worker/deno/tests/repo_settings_harden_test.ts`,
  `worker/deno/tests/default_branch_approval_test.ts`,
  `worker/deno/tests/repo_fast_failure_fleet_backoff_5076_test.ts`,
  `worker/deno/tests/setup_repo_settings_harden_test.ts`,
  `worker/deno/tests/setup_repo_settings_audit_close_test.ts`,
  `worker/deno/tests/milestone_ruleset_read_test.ts` and
  `worker/deno/tests/ruleset_failure_test.ts`.
- Changed expectations: stale-ID diagnosis now requires complete list evidence;
  generic 403/404 remains ambiguous rather than asserting unsupported rulesets.
  Refusal details and positive controls remain covered. Worker retry tests use
  the existing zero-delay configuration seam. Production release assertions
  retain count/absence checks and add phase checks.
- `worker/deno/tests/repo_fast_failure_issue_test.ts::an unreadable body cannot
  report a repository hold as released` failed against base production code:
  an omitted body returned `recorded`, `backedOff: false` instead of
  `suppressed: gh_failed`. It now passes for omitted/null/non-string bodies,
  with valid and explicitly empty controls, and checks warning cause, retained
  body/comments and absence of replacement writes. The base run used
  `--no-check` because other tests in the file name this branch's optional phase
  API; the selected regression uses the existing base fake and API. Final-head
  type checks passed.
- `worker/deno/tests/file_lock_test.ts::the lock file is never seen without its
  record` failed in the first full gate with `the watcher never saw the lock
  file at all`; its isolated suite was green before the repair, confirming a
  scheduling-dependent fixture. The observer now uses
  [Deno filesystem notifications](https://docs.deno.com/examples/watching_files/)
  and a promise rendezvous. Both original ownerless/sighting assertions remain,
  with forty contenders and watcher cleanup; no timer polling was added.
- Marker corpus check: the production parser reported **0 false positives**
  across 4,226 base and 4,228 head PR-summary/test-source files. Two positive
  and three quoted/wrapped controls had **0 false negatives and 0 false
  positives**. These files are not production comments; live-comment false
  negatives were not measured.
- Rule callers checked: `isActionScopedFailurePhase` serves `isFastFailure`,
  local pruning/decay/state and `readRepoFastFailureTally`;
  `tallyBackOffApplies` serves tally recording and fleet lookup. No twinned rule
  copy was found. The production selection path adds no merge route and keeps
  its existing trust and eligibility checks. Required-review regression tests
  remain green.
- Recovery pairs checked: worker-authored finding comments remain historical;
  changed fingerprints, role or expiry permit reassessment and observed healthy
  settings complete without a write. Local failures expire or clear after
  success; action-only pointers are discarded. Fleet holds are derived from
  retained comments after restart. Legacy stored records remain readable.
- Security: no new privilege source, organisation write or dependency. The
  repair uses the existing field allowlist and capability checks; a write is
  successful only after observing the required value. No hidden path or secret
  is staged.

## Merge verification

The foreground quality gate will be rerun after the tally validation and
file-lock fixture repairs. Required CI and independent reviews
remain pending. The summary review gate will be reported without fabricating
review provenance.

Skipped/not checked: live settings mutation, the historical production 404's
cause, the original pre-push failure's omitted middle output, production fleet
measurement and independent reviews.
