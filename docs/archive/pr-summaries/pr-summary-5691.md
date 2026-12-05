## Summary

PRs #5722, #5760, #5768 and #5779 delivered the delivered-fix guard and its
sync, repair and merge paths. One gap was left. Before a GitHub `update-branch`
refresh (merged server-side, never seen by the guard), the pre-filter cleared
any PR whose files did not overlap the delivered fix by path or module stem.
That pre-filter (`classifyDeliveredFixOverlap`,
`worker/deno/lib/delivered_fix_overlap.ts`) therefore cleared a stale consumer
in a differently named file, such as a replay in `src/replay.ts` that restores
30,840 after the base cut the cap to 2,200 in `src/budget.ts`. The
review-fleet-prs reviewer's behind-branch refresh also ran no delivered-fix
check at all.

This PR closes both gaps:

- **A new `shared-code` status.** The pre-filter reports `shared-code` when both
  sides changed code or tests the guard reads. A PR is `independent` only when
  one side changed nothing but prose, lockfiles or `docs/`.
- **Every lane trial-merges or holds such a PR.** The branch-update loop
  trial-merges a non-independent PR. The clone-free lanes hold it for that
  trial: the escalation, stall repair, auto-merge sweep and babysitter.
- **The reviewer runs its own check.** Its refresh (`updateBranch` in
  `.claude/skills/review-fleet-prs/scripts/branch_update.ts`) goes through
  `requestDeliveredFixCheckedRefresh`, with its own no-push trial in a throwaway
  `gh repo clone --no-checkout` clone (`trialMergeInTempClone`). Dependabot PRs
  never reach the branch-update loop, so this is the only check they get.
- **Its launch lines can run git.** They grant git and the env the git runner
  reads (`run.sh`, `SKILL.md`).
- **A failed trial is classified by a flag.** A trial that could not run is
  flagged `retryable` (`trialMergeDeliveredFixCheck`, `git_pull.ts`) and is
  tried again on the next pass. A refused one is held at that head.

Closes #5691.

## Spec

### Intent and Rationale

- A clean merge can restore an obsolete value through a file the delivered
  fix never touched, so file names cannot prove independence. Only "one side
  touched nothing the guard reads" can. The guard itself (from #5768) still
  decides whether the merge regresses the fix. The pre-filter only routes.
- Reusing `requestDeliveredFixCheckedRefresh` and `trialMergeDeliveredFixCheck`
  keeps one owner for the routing, the hold text and the guard. The reviewer
  adds only the throwaway clone.

### Essential Design Decisions

- **Hold, not reject.** A `shared-code` PR in a clone-free lane is held until a
  trial clears it. The branch-update loop trials fleet PRs, the babysitter
  trials operator-scoped PRs, and the reviewer trials the Dependabot PRs it
  approves. So independent work continues once its trial clears, and no PR is
  refused on file overlap alone.
- **Retry by cause, never by text.** `retryable` is set where the trial fails to
  run: a clone, fetch, git, deepen or restore failure, a merge that failed
  without conflicting, a guard that came back `unverified`, or a head that moved
  before the trial. `updateBranchOnce` decides a held result by that flag alone.
  The hold quotes PR-controlled text, so its skip-marker list applies only to
  results that are not held. A guard finding or a conflict is recorded at that
  head, and a new push re-checks it.
- **The trial does not depend on the host.** The clone gets a local git
  identity, uses the caller's own `gh` runner, never pushes, and is pinned to
  the head SHA the pre-filter examined.
- **Test placement.** `review_fleet_prs_trial_permissions_5691_test.ts` is in
  `IN_GATE_SCRIPT_SUITES` with its measured cost (about 1s a test without the
  git guard shim). Its spawn under `run.sh`'s real `--allow-*` flags is the
  point of the test, which is what CODING-STANDARDS.md's unit-test budget
  section names that list for.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@77df1186720a — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. This PR delivers the
  remainder after #5722, #5760, #5768 and #5779.
- The owner's 3 December comment (equivalent fixes merged into duplicated
  source) is covered by `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts`
  from an earlier PR. Two `format!` argument lists joined into one call are left
  to the compilation gates.
- Active issues with no branch yet are revalidated at claim time by
  `worker/deno/lib/intent_revalidation.ts` (Issue #5690), not by this PR.

## Evidence

Backend and CLI only. Issue numbers the diff cites: #5691 (Protect delivered
fixes from semantic regressions in older PRs and milestone rollups).

```mermaid
flowchart TD
    B["behind PR, any refresh lane"] --> C{"classifyDeliveredFixOverlap"}
    C -->|"independent: one side touched only prose, lockfiles, docs/"| R["GitHub refresh, #4613 gates unchanged"]
    C -->|"overlap / shared-code / unknown"| L{"lane has a trial?"}
    L -->|"no (escalation, stall repair, sweep, babysitter fleet PR)"| H1["held for the branch-update loop's trial"]
    L -->|"yes (loop, babysitter operator PR, reviewer)"| T["no-push trial merge + delivered-fix guard"]
    T -->|clears at checked head| R
    T -->|"could not run (retryable)"| S["skipped, retried next pass"]
    T -->|"guard finding or conflict"| H2["held, evidence logged, recorded at this head"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered since branch/issue review even if labels have changed. Independent
  work continues — evidence:
  `worker/deno/tests/delivered_fix_overlap_5691_test.ts::classify: a cross-file consumer is shared-code naming the delivered files`,
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts::Issue #5691: a PR that changes code under a different file name is held, with no refresh`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update refreshes without a trial when its base delivered nothing the guard reads (Issue #5691)`
  — reviewer: partial — reason: the reviewer judged that holding a `shared-code`
  PR in clone-free lanes broadens "affected", and found no detection for active
  issues without a branch. I departed from both. The hold lasts only until a
  trial clears the PR, and independent PRs (one side guard-invisible) are
  refreshed with no trial. Active issues are revalidated at claim time by
  `worker/deno/lib/intent_revalidation.ts` (Issue #5690), which is at the head.
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate — evidence:
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts::trialMergeInTempClone refuses a branch that restores a delivered fix's obsolete value`,
  and from earlier PRs `worker/deno/tests/delivered_fix_guard_5691_test.ts` —
  reviewer: met
- **met** — Cover feature PRs, milestone child work, sync/CI repair, conflict
  resolution and final rollups including clean Git merges. Ensure stale tests
  are reconciled to current approved intent rather than reverting current code
  to make old tests green — evidence:
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep holds a cross-file replay of a delivered fix once per head (Issue #5691)`,
  and from earlier PRs `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`
  and `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts` — reviewer:
  met
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement — evidence:
  `worker/deno/tests/support/review_trial_origin.ts` (real git, 30,840 against
  2,200, independent and stale branches), used by
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts` and
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts`; from earlier PRs
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` — reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised — evidence:
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts::trialMergeInTempClone clears an independent branch without a host git identity, and removes its clone`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::updateBranchOnce skips a head whose clone failed without recording it, and refreshes it on the next pass (Issue #5691)`
  — reviewer: partial — reason: the reviewer called the `shared-code` hold a
  blanket rejection and noted that a refused reviewer trial is not retried at
  that head. I departed from both. A held PR is refreshed as soon as a trial
  clears it, and the trial runs no CI and never pushes. A refused head is
  recorded the way every other refresh failure in `updateBranchOnce` is, so a
  new push re-checks it.
- **unrequested** — `.claude/skills/review-fleet-prs/scripts/gate.ts`
  `fetchRepoTextAtRef`, one condition re-wrapped — reviewer: unrequested —
  reason: the base copy failed `deno fmt --check`; formatting only.
- **unrequested** — `unusableTarget` extracted in
  `worker/deno/lib/delivered_fix_overlap.ts` — reviewer: unrequested — reason:
  a behaviour-preserving split of the ref validation `fetchDeliveredFixOverlap`
  already did.
- **unrequested** — `withInstantTimers` in
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` keeps timers of 30s
  or more real — reviewer: unrequested — reason: needed so the real git
  timeout guard does not fire at once in the new real-git trial tests.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A stub mirrors the real callee's contract: the `gh` shims
  ignored the repo and the `--` flags of `gh repo clone` — evidence:
  `worker/deno/tests/review_fleet_prs_trial_permissions_5691_test.ts:64` —
  reason: fixed in this diff (this shim and the fake in
  `worker/deno/tests/support/review_trial_origin.ts` accept only
  `repo clone <repo> <dir> -- --no-checkout --quiet` and fail as gh does
  otherwise)
- **violation** — Worker markers matched with `includes()` over text that
  quotes PR content — evidence:
  `.claude/skills/review-fleet-prs/scripts/branch_update.ts:364` — reason:
  fixed in this diff (a held result is decided by its `retryable` flag alone)
- **violation** — Call existing code, never copy it: the permissions fixture had
  its own `gh` runner — evidence:
  `worker/deno/tests/fixtures/review_trial_under_permissions.ts:15` — reason:
  fixed in this diff (it uses `gate.ts`'s exported `runWithTimeout`)
- **clean** — Checked:
  - secret redaction of trial details;
  - failure reasons naming the cause;
  - temp directories only through `Deno.makeTempDir`;
  - no test-only members;
  - persisted memory shape unchanged;
  - edited test expectations still fail without their code;
  - Australian English and issue citations.

  Review-enforced rules checked: dummy and "how" tests, check where you insert,
  over-engineering, documentation-drift scoping.

  The reviewer also flagged the `IN_GATE_SCRIPT_SUITES` entry
  (`worker/deno/lib/integration_test_manifest.ts:219`) under a rule it quoted
  as "never a place to move a slow suite into". That text is not in
  CODING-STANDARDS.md. The standard's unit-test budget section allows a
  spawned script "declared … in `IN_GATE_SCRIPT_SUITES`, where the spawn is the
  point and its cost is recorded beside it", so the entry stands (see Essential
  Design Decisions).

## Test Plan

Every new or rewritten test uses real git against a disposable bare origin
(`worker/deno/tests/support/review_trial_origin.ts`) and the stateful GitHub
fakes.

- **New and rewritten tests:**
  - `worker/deno/tests/delivered_fix_overlap_5691_test.ts`: the `shared-code`
    cases (cross-file consumer, unrelated code file, incomplete list, short and
    common stems).
  - `worker/deno/tests/delivered_fix_refresh_5691_test.ts`: a PR that changes
    code under a different file name is held.
  - `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts`: "a PR
    restoring an obsolete value through a differently named file is held by the
    real trial, and a docs-only PR is refreshed with no trial".
  - `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts` covers four
    outcomes: clear, guard refusal, moved head (now `retryable: true`) and clone
    failure. It also covers a guard or merge that could not run.
  - `worker/deno/tests/review_fleet_prs_trial_permissions_5691_test.ts` runs the
    trial as a subprocess under the `--allow-*` flags read from `run.sh`, with a
    strict `gh` shim.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts` covers the
    reviewer's refresh and `updateBranchOnce`: refreshes an independent
    feature, holds a cross-file replay, refreshes with no trial when the base
    delivered nothing the guard reads, skips a failed clone, and records a
    found regression or a conflict at the head.
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: Dependabot upkeep
    holds a cross-file replay once per head, refreshes a lockfile-only PR with
    no trial, and retries a failed clone.
- **Red before green:** the earlier, interrupted runs on this branch recorded
  three red-then-green results, which were not re-run in this session:
  - With the reviewer refresh unchecked, the cross-file replay test was
    refreshed.
  - With the old `run.sh` flags, both permission tests failed with
    `Requires env access to "GIT_COMMAND_TIMEOUT"`.
  - Against the path-and-stem-only classifier, the cross-file consumer came
    back `independent`.
- **Not reproduced red:** the `updateBranchOnce` flag-only decision for held
  results. A guard finding's quoted lines do not reach the first error line the
  marker check reads, so no realistic fixture made the old code skip a refused
  head. Its outcomes are covered by the found-regression test (held, recorded)
  and the failed-clone test (held, retryable, skipped).
- **Edited existing tests, no behaviour assertion removed:**
  - `worker/deno/tests/review_fleet_prs_backlog_3225_test.ts`: the three #4613
    unreadable-state tests answer the delivered-fix read and assert the
    readiness state was still read.
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`,
    `worker/deno/tests/reviewer_strict_refresh_permissions_4613_test.ts` and
    `worker/deno/tests/review_fleet_prs_post_claim_4398_test.ts`: fakes return
    `headRefName` and answer compares; launch flags match `run.sh`.
  - `worker/deno/tests/delivered_fix_overlap_5691_test.ts`,
    `worker/deno/tests/delivered_fix_refresh_5691_test.ts` and
    `worker/deno/tests/pr_maintenance_command_test.ts`: "independent" fixtures
    now deliver `docs/` paths, because a differently named code file is
    `shared-code` by this issue's requirement ("a clean merge silently restores
    obsolete behaviour via another file"). The independent outcome itself is
    still asserted.
- **Checks run on the final head:**
  - 78 affected test files (`review_fleet_prs`, `base_refresh`, `delivered_fix`,
    `reviewer_`, `pr_branch_update`, `pr_maintenance_command`, `trial_merge`,
    `fleet_pr_babysitter`, `merge_block_escalation`, `auto_merge_sweep`) passed
    before the review fixes.
  - After the fixes, 66 tests across `review_fleet_prs_trial_merge_5691`,
    `base_refresh_call_sites_4943`, `review_fleet_prs_dependabot`,
    `review_fleet_prs_backlog_3225` and `pr_branch_update_delivered_fix_5691`
    passed with 0 failed.
  - A second post-fix run of 81 tests passed with 0 failed: the permissions,
    trial-merge, overlap, refresh, integration-manifest and time-budget suites.
  - `deno fmt`, `deno lint` and `deno check` ran clean on the changed files.
- **Full unit suite:** `deno task test:unit` (the worker's pre-push command)
  passed both passes on `9606f992c`. The 11 test files this PR changes also
  passed under the pre-flight gate's cleared environment (`env -i` with only
  `PATH`, `HOME`, `USER`, `TMPDIR`, `DENO_DIR` and `LANG`): 150 passed,
  0 failed.
- **Full gate:** `./quality.sh` passed on `9606f992c`. Config integration and
  checkov were skipped because their tools are not on this host. CI's checkov
  job stays authoritative.
- **Earlier pre-push block:** a previous attempt's pre-push gate failed on
  `worker/deno/tests/fleet_experiment_synthetic_test.ts` ("a large sample with
  a clear price gap gives the control as leading arm"). This PR changes neither
  that test nor the code it covers. It passed in 3 of 3 runs here and in the
  full unit run above.
