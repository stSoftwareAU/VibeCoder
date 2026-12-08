## Summary

Complete ruleset diagnosis and release stale admin-action repository holds using
the existing repair, tally and production selection paths. Preserve protection,
failure evidence and genuine repository holds. Closes #5727.

## Spec

### Intent and Rationale

- PR #5800 (`c10d98c0f517f9125f881a4191d77dcfa086e946`) already delivered
  read-first repair, verified completion, durable blockers and local action
  scoping. This diff completes ruleset diagnosis and fleet tally recovery.
- HTTP 403/404 alone cannot establish missing settings, plan support or token
  visibility. Keep ambiguous refusals blocked and name the observed evidence.
- Reuse the hardener and comment-page reader. A separate retry loop would
  duplicate their capability, trust and eligibility checks.

### Essential Design Decisions

- The repair planner requires complete ruleset and effective branch-rule pages
  (20 pages of 30 each), refreshes stale references once and reads inherited
  rulesets through the organisation endpoint. Approval-only repairs preserve
  other rules and merge methods; fresh reads must verify completion.
- `isActionScopedFailurePhase` owns phase classification;
  `tallyBackOffApplies` owns fleet hold reclassification. Release an ordinary
  tally hold only with complete trusted action evidence and fewer remaining
  repository/unknown events than the threshold, including historical events.
  Clone-corruption holds and unknown/incomplete evidence stay blocked.
- Keep legacy markers and local record shapes readable. Preserve action history
  within its existing expiry, separately from repository events; discard an
  action-only diagnostic pointer before recording a new setup failure.
- Keep the checkpoint's lock-observer correction because an earlier full gate
  exposed its scheduling-dependent failure. Bound the observation wait and
  propagate observer faults; retain both publication-safety assertions.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@8e087310eaef — since
  2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded** by PR #5800,
  inspected through its commit API and PR. `INTENT.md` is absent from the tree
  and its contents API returns HTTP 404.
- The owner's recurrence report describes 48 admin-finding tally comments.
  Tests use synthetic REST fixtures. No production fleet measurement or live
  settings write was performed; the historical production 404's cause remains
  unestablished.
- Independent Spec and Standards verdicts below are retained from the
  checkpoint's review record (`759b53fd`). This executor was instructed not to
  delegate, so no fresh reviewer was dispatched. Later pagination and review
  corrections await the worker's independent pre-PR verifier.

## Evidence

Backend/CLI change. Fixtures follow GitHub's
[repository rules API](https://docs.github.com/en/rest/repos/rules) and
[organisation rulesets API](https://docs.github.com/en/rest/orgs/rules).
Issue provenance checked: #5727 — Self-heal inaccessible repository-admin repairs
without repeatedly failing or freezing unrelated work; #2958 — A second clone
corruption within 24 h backs the repo off and escalates on its diagnostic issue.

```mermaid
flowchart TD
    F[Admin finding] --> R[Complete read-only plan and capability check]
    R -->|Required value observed| C[Verified completion]
    R -->|Unavailable or insufficient authority| B[Deduplicated finding blocker]
    R -->|Authorised scoped change| W[Write and read again]
    W -->|Required value observed| C
    W -->|Refused or unverified| B
    T[Complete trusted fleet tally] --> S{Evidence explains hold}
    S -->|Action events caused threshold| E[Independent work eligible]
    S -->|Repository, unknown or incomplete| H[Keep repository hold]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Inspect existing admin repair and repository backoff paths; determine whether the ruleset is missing, inherited, stale ID, endpoint unsupported or token lacks authorised admin access. Use read-only capability checks and supported repo/org ruleset paths; no privilege escalation or weaker rules. — evidence: `worker/deno/tests/admin_ruleset_recovery_test.ts` and `worker/deno/tests/admin_only_finding_test.ts`: paginated reads, inherited/stale/missing rulesets, ambiguous refusals and explicit plan evidence — reviewer: met
- **met** — Reconcile already-correct settings as completed only with evidence; if a supported authorised repair exists, apply and verify it. If external authority is missing, record precise blocker, deduplicate and recheck when state changes, avoiding identical failed writes or agent turns. — evidence: `worker/deno/tests/admin_ruleset_recovery_test.ts`: preserved protection, observed correct settings, authorised repair, blocked verification, deduplication and restored authority; PR #5800 supplies the existing worker blocker lifecycle — reviewer: met
- **met** — Scope backoff to the affected action/repository as appropriate; automatically clear stale backoff after verified recovery, keep unrelated eligible work progressing without bypassing required review policy. Retain failure evidence and truthful health reporting. — evidence: `worker/deno/tests/repo_fast_failure_recovery_test.ts`, `worker/deno/tests/repo_fast_failure_tracker_test.ts` and `worker/deno/tests/run_core_production_deps_fast_failure_test.ts`: restart recovery, retained history, conservative holds and independent selection — reviewer: met
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403, already corrected state, repair success, backoff/restart and independent work. Extend existing paths, not another retry loop. — evidence: `worker/deno/tests/admin_ruleset_recovery_test.ts` and `worker/deno/tests/repo_fast_failure_recovery_test.ts`, plus the existing worker and review-policy regression suites listed below — reviewer: met
- **unrequested** — Correct the file-lock publication test observer. — evidence:
  `worker/deno/tests/file_lock_test.ts` — reviewer: unrequested — reason:
  The checkpoint's full gate exposed a scheduling-dependent fixture; the final
  observer retains ownerless/sighting checks and adds bounded failure handling.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Unbounded observer rendezvous and unpropagated observer errors.
  — evidence: `worker/deno/tests/file_lock_test.ts:268` — reason: fixed in this diff
- **violation** — Tally regression asserted a mocked edit invocation.
  — evidence: `worker/deno/tests/repo_fast_failure_issue_test.ts` — reason: fixed in this diff
- **violation** — Production release tests asserted recorded CLI requests.
  — evidence: `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reason: fixed in this diff
- **clean** — Prior review checked Australian English, Deno tooling, reuse of
  existing paths, shared classification, legacy compatibility, conservative
  recovery, protection preservation and operator documentation. Local corrections
  replace request assertions with persisted issue/comment state and retain
  diagnostic outcomes. Fresh independent review remains pending.

## Test Plan

- Focused `deno task test:unit`: **603 passed**, zero failed (556 parallel,
  47 serial). Seven unchanged worker tests warned about their real 15-second
  retry delay; these warnings did not fail the runner.
- Changed TypeScript passed formatting, lint and frozen-lockfile Deno checks.
  `deno task check:manifests`: **851 passed**, zero failed, one existing ignored
  case. Local JSON records keep their shape; phase-bearing comments also read
  the legacy marker shape. This fix adds no dependency.
- `timeout 1500 ./quality.sh < /dev/null`: **passed with skipped checks**.
  Both Deno test passes, lint, type checking, formatting, completeness,
  workflow checks, Markdown/Mermaid, Semgrep, gitleaks and release-ruleset
  checks passed. The runner reported 149 slow-test warnings without failing.
  Config integration skipped with `deno or .config.json not available`;
  Checkov skipped because neither its pinned binary nor container route was
  installed. The gate excludes its existing 43 integration suites.
- `deno task pr-summary-check --base origin/main` with the fetched issue body
  and labels: **zero blocked, zero unchecked gates**.
- Marker corpus: **zero false positives** across 4,328 base and 4,331 head
  PR-summary/test-source files. Two accepted and ten quoted/wrapped controls
  had zero false negatives and zero false positives. These are source corpora;
  production comment false negatives were not measured.
- Reproduced against an isolated `origin/main` archive with final test doubles:
  the later-page approval test missed an existing three-review requirement;
  the incomplete-page test created an unwanted overlay; the explicit plan-limit
  tests returned `ruleset-missing`/`read-refused`; the missing-body test reported
  `recorded` instead of `suppressed: gh_failed`; the legacy-tally recovery test
  retained an action-only hold. Each passes on this branch. Base runs used
  `--no-check` for tests referencing the branch's newer optional interfaces;
  the selected assertions exercised base production code.
- `worker/deno/tests/admin_ruleset_recovery_test.ts` covers stale/missing IDs,
  inherited protection, ambiguous 403/404, explicit plan limitations,
  revoked/restored authority, deduplication and verification. Its later-page
  approval test observes completion without a write; its incomplete-page test
  checks later-page 403/404, malformed entries and the pagination cap against
  unchanged stored protection and the returned failure cause.
- `worker/deno/tests/admin_only_finding_test.ts` replaces the old assumption
  that an ambiguous 403/404 proves unsupported rulesets with evidence-based
  diagnosis. Complete-list controls still prove stale/missing IDs; explicit
  GitHub upgrade errors remain identifiable even when other reads succeed.
- `worker/deno/tests/repo_fast_failure_recovery_test.ts` covers restart recovery,
  setup/unknown/mixed events, clone holds, missing/malformed/capped evidence and
  quoted markers. `worker/deno/tests/repo_fast_failure_tracker_test.ts` checks
  real temporary-store history and stale diagnostic removal.
- `worker/deno/tests/repo_fast_failure_issue_test.ts` retains body, comment,
  count, decision and warning assertions. Its shared service fake moved to
  `worker/deno/tests/support/repo_fast_failure_github.ts`; the mocked edit-call
  assertion was removed because preserved stored state proves the outcome.
- `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` checks
  persisted tally bodies/comments and local counts in release controls.
  Its `findNextIssue` case checks eligibility across fresh factories and the
  cycle health summary: action-only history permits issue 101; a genuine setup
  hold selects independent issue 202. The new summary control fails on base,
  where production does not thread the configured fleet identity to that lookup.
- `worker/deno/tests/file_lock_test.ts` retains forty contenders, ownerless and
  sighting assertions. The watcher has a five-second failure deadline, joins
  contenders before cleanup and surfaces read failures. The unrelated checkpoint
  edits to the log-prefix scan and shared worker retry defaults were removed.
- Existing regression coverage passed in the focused run:
  `worker/deno/tests/issue_worker_test.ts`,
  `worker/deno/tests/issue_worker_wiring_test.ts`,
  `worker/deno/tests/repo_settings_harden_test.ts`,
  `worker/deno/tests/default_branch_approval_test.ts`,
  `worker/deno/tests/repo_fast_failure_fleet_backoff_5076_test.ts`,
  `worker/deno/tests/setup_repo_settings_harden_test.ts`,
  `worker/deno/tests/setup_repo_settings_audit_close_test.ts`,
  `worker/deno/tests/milestone_ruleset_read_test.ts` and
  `worker/deno/tests/ruleset_failure_test.ts`.
- Recovery pairs: historical finding comments remain; changed fingerprints,
  role or expiry permit reassessment, and observed healthy settings complete.
  Local events expire or clear on success; action-only pointers are discarded.
  Fleet eligibility is re-derived from retained trusted evidence after restart.
- Guard inventory: existing capability checks, finding scope, push-policy
  refusal and fresh verification remain; fleet-author checks and ordinary-hold
  classification precede release. Repository/unknown events, clone holds and
  incomplete evidence retain protection. No merge route or approval bypass was
  added. No destructive runtime state replacement was added.
- Documentation sweep covered finding repairs in `docs/SETUP.md`, runtime
  handling in `docs/USAGE.md`, and fast-failure policy/costs in
  `docs/CONFIGURATION.md`. Rule owners and callers were checked; no twinned
  implementation requiring a second change was found.
- Security: no new privilege source, organisation write, dependency or secret.
  Repairs use existing capability checks and field-preserving ruleset writes.

## Merge verification

Local quality and summary gates passed. Required CI and the worker's independent
verifier remain pending.

Skipped/not checked: config integration, Checkov, the gate's excluded integration
suites, live settings writes, the historical production 404's exact cause,
production fleet measurement and required CI. No fresh sub-agent review was
dispatched under this executor's no-delegation instruction.
