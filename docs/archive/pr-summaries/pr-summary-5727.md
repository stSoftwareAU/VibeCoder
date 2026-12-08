## Summary

Complete ruleset diagnosis for admin-only repairs and release stale admin-action
repository holds through the existing repair, tally and production selection
paths. An inherited ruleset whose organisation read is refused is now read
through the repository endpoint, so a supported repository-level supplement can
still be applied and verified. Protection, failure evidence and genuine
repository holds are preserved. A released legacy tally issue's body still reads
as backed off, so this is Part of #5727.

## Spec

### Intent and Rationale

- PR #5800 (`c10d98c0f517f9125f881a4191d77dcfa086e946`) already delivered
  read-first repair, verified completion, durable blockers and local action
  scoping. This diff completes ruleset diagnosis and fleet tally recovery.
- HTTP 403/404 alone cannot establish missing settings, plan support or token
  visibility. Ambiguous refusals stay blocked and name the observed evidence.
- Reuse the hardener and comment-page reader. A separate retry loop would
  duplicate their capability, trust and eligibility checks.

### Essential Design Decisions

- The repair planner requires complete ruleset and effective branch-rule pages
  (20 pages of 30 each) and refreshes stale references once. An organisation
  ruleset is read at `orgs/{org}/rulesets/{id}`, then once at
  `repos/{repo}/rulesets/{id}` if that is refused; both causes are kept when
  both fail. Organisation endpoints are never written.
- `isActionScopedFailurePhase` owns phase classification; `tallyBackOffApplies`
  owns fleet hold reclassification. An ordinary tally hold is released only with
  complete trusted action evidence and fewer remaining repository/unknown events
  than the threshold. Clone-corruption holds and unknown/incomplete evidence
  stay blocked. A repeat clone corruption on an ordinary tally back-off puts its
  own explanation first, so its hold no longer depends on the tally evidence
  (Issue #2958).
- Legacy markers and local record shapes stay readable; action history is kept
  within its existing expiry, separately from repository events.
- The `file_lock_test.ts` observer correction is kept because an earlier full
  gate exposed its scheduling-dependent failure.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@8e087310eaef — since
  2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded** by PR #5800.
- The owner's recurrence report describes 48 admin-finding tally comments. Tests
  use synthetic REST fixtures; no live settings write or fleet measurement was
  performed, and the historical production 404's cause remains unestablished.
- The repository-endpoint fallback relies on GitHub's documented
  `includes_parents` default for `GET /repos/{owner}/{repo}/rulesets/{id}`; it
  was not observed against a live inherited ruleset.

## Evidence

Backend/CLI change. Fixtures follow GitHub's
[repository rules API](https://docs.github.com/en/rest/repos/rules) and
[organisation rulesets API](https://docs.github.com/en/rest/orgs/rules). Issue
provenance checked: #5727 — Self-heal inaccessible repository-admin repairs
without repeatedly failing or freezing unrelated work; #2958 — A second clone
corruption within 24 h backs the repo off and escalates on its diagnostic issue.

```mermaid
flowchart TD
    F[Admin finding] --> R[Complete read-only plan and capability check]
    R -->|Org read refused| P[Repository ruleset read]
    P --> R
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

- **met** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence: `worker/deno/tests/admin_ruleset_recovery_test.ts` and
  `worker/deno/tests/admin_only_finding_test.ts` — reviewer: partial — reason:
  the reviewer's gap (an inherited ruleset readable only at the repository path
  blocked the plan) was fixed after review by the repository-endpoint fallback;
  `admin_ruleset_recovery_test.ts::a repository read of an inherited ruleset supplements it when the organisation read is refused`
  failed before the fix and passes now
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts` (observed correct settings,
  authorised repair, blocked verification, deduplication, restored authority,
  repository-read supplement) — reviewer: partial — reason: the reviewer's only
  gap was the same organisation-read block, fixed after review as above
- **partial** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/repo_fast_failure_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_tracker_test.ts`,
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reviewer:
  partial — reason: remaining: a released action-only tally issue keeps its
  "backed off" body and the cycle health line drops it, so health reporting for
  the released hold is not yet truthful; release follows reclassified evidence,
  not a recorded verified repair
- **met** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence:
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/repo_fast_failure_recovery_test.ts`,
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` — reviewer:
  met
- **unrequested** — Rewrite of the file-lock publication test observer —
  reviewer: unrequested — reason: an earlier full gate exposed its
  scheduling-dependent fixture; ownerless/sighting assertions are retained
- **unrequested** — The finding-repair path keeps a ruleset/branch-rule 404 as a
  failed read — reviewer: unrequested — reason: needed so the planner never
  treats an unread ruleset as absent ("no weaker rules"); the setup-wide pass
  (no `onlyKinds`) keeps the Issue #2626 rule that a 404 is an absent surface,
  pinned by
  `admin_ruleset_recovery_test.ts::the setup-wide pass treats a
  ruleset 404 as an absent surface`
- **unrequested** — `approvalOnly` plan option for the approval finding —
  reviewer: unrequested — reason: the approval repair preserves other rules and
  merge methods instead of also forcing squash-only
- **unrequested** — `readSurface` `missingIsAbsent` parameter — reviewer:
  unrequested — reason: dead parameter; removed after review
- **unrequested** — Fleet marker parser anchored to line one with sanitised
  fields — reviewer: unrequested — reason: the added `phase=` field must not be
  forged by quoted markers
- **unrequested** — Local sidecar keeps action events beside repository events —
  reviewer: unrequested — reason: retains failure evidence without counting it
  towards repository back-off

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Dead `missingIsAbsent` parameter and a `readSurface` doc
  comment the code did not deliver — evidence:
  `worker/deno/lib/repo_settings_harden.ts:1824` — reason: fixed in this diff
- **violation** — Module header claimed every ruleset 404 is kept as failed
  evidence — evidence: `worker/deno/lib/repo_settings_harden.ts:71` — reason:
  fixed in this diff
- **clean** — No named-but-absent tests, no workflow change, no insertion
  splitting a doc comment from its item, fail-loud handling of missing/malformed
  tally evidence, anchored marker parsing with quoted look-alike and hostile-run
  tests, legacy persisted shapes read and tested, temp-dir hygiene, Australian
  English, `isActionScopedFailurePhase` as the single phase owner, no test-only
  production members; edited expectations in `admin_only_finding_test.ts` and
  `run_core_production_deps_fast_failure_test.ts` still go red without their
  code

## Test Plan

- Full `deno task test:unit` on `c82a756b7` (before the final fallback edit):
  parallel pass **38,343 passed, 0 failed**; serial pass **975 passed, 0
  failed**.
- After the final edit, `deno task test:unit` over
  `worker/deno/tests/admin_ruleset_recovery_test.ts`,
  `worker/deno/tests/admin_only_finding_test.ts`,
  `worker/deno/tests/repo_settings_harden_test.ts`,
  `worker/deno/tests/setup_repo_settings_harden_test.ts` and
  `worker/deno/tests/setup_repo_settings_audit_close_test.ts`: **261 passed, 0
  failed**. `deno fmt --check`, `deno lint` and `deno check` on the changed
  files passed.
- New test
  `admin_ruleset_recovery_test.ts::a repository read of an inherited
  ruleset supplements it when the organisation read is refused`
  failed before the fallback (`ruleset-inherited … HTTP 403`) and passes after.
  The unchanged "unavailable organisation settings stay blocked…" test is the
  negative control: with both reads refused it still blocks and names
  `GET orgs/repair-tests/rulesets/7` and the HTTP 403.
- Earlier changes keep their coverage: stale/missing IDs, inherited protection,
  ambiguous 403/404 and plan limits (`admin_ruleset_recovery_test.ts`,
  `admin_only_finding_test.ts`); restart recovery, clone holds and incomplete
  evidence (`repo_fast_failure_recovery_test.ts`); temporary-store history
  (`repo_fast_failure_tracker_test.ts`); persisted tally state and independent
  issue selection (`run_core_production_deps_fast_failure_test.ts`).
  `repo_fast_failure_issue_test.ts` moved its fake to
  `worker/deno/tests/support/repo_fast_failure_github.ts` and replaced a mocked
  edit-call assertion with stored-state assertions. `file_lock_test.ts` retains
  its forty contenders and ownerless/sighting assertions.
- Review fixes:
  `repo_fast_failure_recovery_test.ts::a repeat clone corruption
  on an action-released tally holds the repository`
  seeds an ordinary back-off with action-only comments, runs
  `escalateRepeatCloneCorruption` and asserts the lookup still holds the
  repository (it failed before the fix: the body was left unchanged).
  `admin_ruleset_recovery_test.ts::the setup-wide pass
  treats a ruleset 404 as an absent surface`
  runs `hardenRepo` with no `onlyKinds` against a 404 on the rulesets list, a
  ruleset detail and the branch rules, asserting no failed ruleset read and no
  ruleset write (it failed before the fix with a failed `GET repos/…/rulesets`).
  `repo_fast_failure_recovery_test.ts::a genuine hold does not lapse with the
  window; fewer old events release it`
  seeds an `admin_only_repair` comment and a threshold's worth of setup failures
  dated before the window, asserting the repository stays held, with one fewer
  old event as the control that releases it. It fails if the release rule reads
  the in-window `tally.count` instead of the all-time `repositoryCount`.
- `admin_only_finding_test.ts` changes `rulesets-unsupported` to `write-refused`
  where only an ambiguous 403/404 was observed: the issue requires a 403/404
  alone not to be read as an unsupported endpoint; explicit plan-limit messages
  are still classified as unsupported.
- `timeout 900 ./quality.sh < /dev/null` on the final head: completeness, source
  targets, Mermaid, markdownlint, Semgrep, gitleaks and release-tag ruleset
  passed; config integration and Checkov skipped; the run then hit the 900 s
  bound in its Deno test stage before the remaining checks reported.

<!-- vibe-quality-gate-skipped reason="./quality.sh exceeded the 900 s bound in its Deno test stage on the final head; the full unit suite passed separately on the prior commit and the touched suites pass on the head" -->

## Merge verification

Pending: required CI, the full quality gate on the final head and the worker's
independent verifier.

Not checked: live settings writes, the historical production 404's exact cause,
production fleet measurement, config integration and Checkov.
