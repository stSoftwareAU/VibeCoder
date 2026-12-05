## Summary

A repository-admin finding's repair (`admin_only_repair`) now checks read-only
before it writes. A refusal is scoped to that finding and no longer backs off
the whole repository. Old local fleet-wide tally markers are not rewritten and
organisation ruleset paths are not read, so part of the issue is still open.

Part of #5727.

- `repairAdminOnlyFinding` (`worker/deno/lib/admin_only_finding.ts`) runs five
  steps:
  1. A read-only plan. If nothing needs changing, the finding closes as already
     holding, with the plan as evidence.
  2. A read-only check of the token's role (`repos/{repo}` permissions, mapped
     by `roleFromPermissions`). A ruleset finding needs `RULESET_CAPABLE` (now
     exported from `worker_token_privilege_scanner.ts`); any other finding needs
     `admin`.
  3. A dedup check against the blockers the worker already recorded.
  4. The write.
  5. A fresh read-only plan to verify the write.
- A refused write is diagnosed with read-only GETs into one blocker kind:
  `token-lacks-admin`, `ruleset-inherited`, `stale-ruleset-id`,
  `rulesets-unsupported`, `ruleset-missing` or `write-refused`.
- `issue_worker.ts` records a new blocker once, as a marker comment on the
  finding, and fails as `repo-config` on the `failed-once` ladder. On later
  claims it reads back only its own markers from the last seven days. If the
  fingerprint (finding, token role, planned writes) is unchanged, it sends no
  write and ends as an expected skip.
- `isFastFailure` (`repo_fast_failure_tracker.ts`) never counts an
  `admin_only_repair` phase. The release path now passes `phase`. `pruneEvents`
  drops `admin_only_repair` events that are already on disk, so a local back-off
  they caused clears on read.

## Spec

### Intent and Rationale

- The 404 is GitHub's answer to a non-admin ruleset write. The fleet also files
  a finding when the worker token can edit rulesets
  (`BP-WORKER-TOKEN-CAN-EDIT-RULESETS`). So the fix detects a token without
  admin rights and records it; it never escalates privilege or weakens a rule.
- The refusal belongs to the one finding issue, which already has its own
  `failed-once` ladder. Counting it as a repository fast failure froze unrelated
  work, so the phase is now excluded rather than given another retry loop.

### Essential Design Decisions

- **Dedup key:** a SHA-256 over the finding id, the token's role and each
  planned write's method, endpoint and body. The planned body echoes the current
  ruleset, so a change to the rulesets or the token's access produces a new
  fingerprint and a new attempt.
- **Seven-day expiry:** a change the plan cannot see (rulesets becoming
  available on the plan, an organisation ruleset removed) is rechecked with at
  most one write a week (`ADMIN_REPAIR_BLOCKER_RECHECK_DAYS`).
- **Marker trust:** a blocker marker counts only as the exact first line of a
  comment written by the worker's own login. A forged or quoted marker cannot
  suppress a write.
- **Truthful reporting:** a newly diagnosed blocker is still a failure on the
  ladder. Only an unchanged blocker is an expected skip, and its reason names
  the blocker kind. A refused read during planning keeps the earlier
  `RepoAdminRefusalError` path: no write is sent, but no blocker is recorded for
  it.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@88e3a904696e — since
  2026-12-02T05:50:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The owner's 5 December comment: all 48 tally markers in the affected
  repository came from the same admin finding. The owner marked that finding
  `needs-human` and closed the stale fleet back-off by hand.
- The fleet-wide tally markers record only host, time and issue number, not the
  phase. Already-filed markers are therefore not filtered; this change only
  stops new ones being filed.

## Evidence

Backend only, with no UI files. The behaviour is covered by the tests below and
the full gate.

```mermaid
flowchart TD
    A[Admin finding claimed] --> P{Read-only plan}
    P -->|read refused| R[RepoAdminRefusalError: failed-once ladder, no write]
    P -->|nothing to change| H[Close: already holds, with plan as evidence]
    P -->|step planned| C{Token role read-only}
    C --> F{Fingerprint recorded by worker in last 7 days?}
    F -->|yes| S[Expected skip: no write, no comment]
    F -->|no| K{Role capable?}
    K -->|no| B[Blocker token-lacks-admin: marker comment, repo-config failure]
    K -->|yes| W[Write]
    W -->|refused| D[Diagnose with read-only GETs: marker comment, repo-config failure]
    W -->|applied| V{Fresh read-only plan}
    V -->|clean| OK[Close finding, verified]
    V -->|still planned| E[Plain Error: worker fault]
    B & D & R --> X[Never a repository fast failure]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Inspect existing admin repair and repository backoff paths;
  determine whether the ruleset is missing, inherited, stale ID, endpoint
  unsupported or token lacks authorised admin access. Use read-only capability
  checks and supported repo/org ruleset paths; no privilege escalation or weaker
  rules. — evidence:
  `worker/deno/tests/admin_only_finding_test.ts::repairAdminOnlyFinding #5727 - a token below the needed role is blocked before any write`,
  `::a refused PUT of a ruleset that is gone is a stale-ruleset-id`,
  `::a refused PUT of an organisation ruleset is ruleset-inherited`,
  `::a refused POST of a ruleset names an unsupported endpoint or a missing ruleset`
  — reviewer: partial — reason: no organisation ruleset endpoint is read
  ("inherited" comes from the repository read's `source_type` or the hardener's
  refusal flag), and a read refused during planning is not turned into a
  recorded blocker
- **met** — Reconcile already-correct settings as completed only with evidence;
  if a supported authorised repair exists, apply and verify it. If external
  authority is missing, record precise blocker, deduplicate and recheck when
  state changes, avoiding identical failed writes or agent turns. — evidence:
  `worker/deno/tests/admin_only_finding_test.ts::repairAdminOnlyFinding #5727 - a setting that already holds is verified by a read-only plan and never written`,
  `::a repair is verified by a fresh read-only plan`,
  `::a recorded fingerprint sends no write; a changed plan does`,
  `worker/deno/tests/issue_worker_test.ts::workOnIssue #5727 - a blocker the worker recorded is passed to the repair; unchanged is an expected skip with no comment`
  — reviewer: met
- **partial** — Scope backoff to the affected action/repository as appropriate;
  automatically clear stale backoff after verified recovery, keep unrelated
  eligible work progressing without bypassing required review policy. Retain
  failure evidence and truthful health reporting. — evidence:
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts::fast-failure deps - a released admin_only_repair unknown outcome is never counted or tallied (Issue #5727)`,
  `worker/deno/tests/repo_fast_failure_tracker_test.ts::loadRepoFastFailureStates - admin-repair events recorded before Issue #5727 no longer back off`
  — reviewer: partial — reason: fleet-wide tally markers that are already filed
  carry no phase and are not filtered, so a fleet back-off they raised clears
  only when its tally issue is closed; local stale events are dropped on read
  rather than on a verified recovery
- **partial** — Add deterministic tests of missing/inherited rulesets, 404/403,
  already corrected state, repair success, backoff/restart and independent work.
  Extend existing paths, not another retry loop. — evidence: the tests named
  above, plus
  `worker/deno/tests/repo_fast_failure_tracker_test.ts::recordRepoFastFailure - admin-repair events do not touch other repositories or setup counts (Issue #5727)`
  and
  `worker/deno/tests/issue_worker_wiring_test.ts::adminRepairDeps #5727 - harden(apply=false) sends no write and harden(apply=true) sends one`
  — reviewer: partial — reason: independent work is tested at the tracker and
  release path, not through the claim scan (`findNextIssue`); the phase
  pass-through and 403 diagnosis tests the reviewer asked for were added after
  its review
- **unrequested** — the `docs/USAGE.md` sentence on repository-admin findings
  was reworded — reviewer: unrequested — reason: a code change owes a docs
  change; after review it was reworded again to keep the `failed-once` ladder
  for a newly diagnosed blocker

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test: the production `apply`
  and `readGitHub` wiring was untested — evidence:
  `worker/deno/lib/issue_worker_wiring.ts` — reason: fixed in this diff
  (`adminRepairDeps` is extracted and tested in
  `worker/deno/tests/issue_worker_wiring_test.ts`)
- **violation** — Every changed call site needs a test: the
  `phase: outcome.phase` pass-through was untested — evidence:
  `worker/deno/lib/run_core_production_deps.ts:6055` — reason: fixed in this
  diff (release-path tests in
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` fail without
  the line, observed red)
- **violation** — Prose about the PR's own change: "until the repository's state
  or the token's access changes" over-claimed what the fingerprint covers —
  evidence: `docs/USAGE.md:475` — reason: fixed in this diff (reworded to the
  planned write or the token's role, plus the seven-day expiry the code now
  applies)
- **violation** — Every outcome of a branch you add needs a test: non-NotFound
  ruleset read, Permission on the list, non-ruleset refusal, apply-stage
  non-refusal and `maintain` were untested — evidence:
  `worker/deno/lib/admin_only_finding.ts:376` — reason: fixed in this diff (five
  tests added to `worker/deno/tests/admin_only_finding_test.ts`)
- **violation** — Nothing exists only for a test to read: `ACTION_SCOPED_PHASES`
  was exported for one assertion — evidence:
  `worker/deno/tests/repo_fast_failure_tracker_test.ts:1326` — reason: fixed in
  this diff (the constant is now module-private and the assertion is gone)
- **clean** — the reviewer checked these and found them compliant: the
  persisted-data shape (old-shape events seeded), the marker read as a gate over
  text (anchored first line, own login only, quoted and hostile-length cases),
  regex vetting, fail-loud error handling, log levels, DRY (`RULESET_CAPABLE`
  and `roleFromPermissions` reused), Australian English, insertion points, docs
  updates, commit safety. The fixes above were not re-reviewed.

## Test Plan

- Added the `#5727` tests in `worker/deno/tests/admin_only_finding_test.ts`
  (16), `worker/deno/tests/issue_worker_test.ts` (4),
  `worker/deno/tests/issue_worker_wiring_test.ts` (2),
  `worker/deno/tests/repo_fast_failure_tracker_test.ts` (3) and
  `worker/deno/tests/run_core_production_deps_fast_failure_test.ts` (4:
  `admin_only_repair` with `unknown` and `zero_output`, plus `setup` controls).
- Edited existing tests:
  - The `admin_only_finding_test.ts` tests now use the new deps shape (`harden`
    with `apply`, `readGitHub`, `knownBlockers`).
  - "applies only the finding's own setting (Issue #4298)" now asserts that
    every `harden` call names only the finding's kind, not a single call,
    because the repair now plans, applies and verifies. The behaviour it guards
    is unchanged.
  - The #4442 refusal and worker-fault tests still decide
    `RepoAdminRefusalError` against plain `Error`. The refusal now surfaces at
    the read-only plan, and the new "an apply failure that is not a refusal is a
    plain Error" test covers the write stage.
  - The `repairReporting` helper in `issue_worker_test.ts` uses the new
    signature and keeps every assertion.
- **Red run:** with main's `repo_fast_failure_tracker.ts` and
  `run_core_production_deps.ts` restored and the new tests kept, 5 failed and 64
  passed. The 5 failures are every `admin_only_repair` case; the `setup`
  controls passed. The admin-repair tests do not type-check against main,
  because the repair's signature changed.
- **Targeted:** `deno task test:unit` on the touched test files passed with 0
  failed.
- **Full gate:** `./quality.sh < /dev/null` passed with skipped checks
  (`config integration` skipped for lack of `.config.json`, `checkov` not
  installed) on head 647f03acc. This summary commit adds no code.
- **Guards on the new path:** the unchanged-blocker skip keeps the existing
  expected-skip handling (`merged_pr_precheck` shape) and skips the write, the
  close and the comment. A newly diagnosed blocker keeps the
  `REPO_ADMIN_REFUSED` classification and the ladder.
- **Not done:** a claim-scan (`findNextIssue`) test; reading organisation
  ruleset endpoints; recording a planning-stage read refusal as a blocker;
  filtering fleet tally markers already filed. A fresh spec and standards review
  of the post-review fixes was not run.
