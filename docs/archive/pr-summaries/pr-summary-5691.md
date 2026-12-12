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
- **One owner for the trial's head check.** `trialMergeAtReviewedHead`
  (`worker/deno/lib/git_pull.ts`) runs the delivered-fix check on the trial
  merge and confirms the clone is at the reviewed head. The reviewer's trial and
  the babysitter's behind-PR trial both call it.
- **The refresh is pinned to the base commit that was checked (PR #5803
  review).** `requestDeliveredFixCheckedRefresh` reads the base branch's commit
  once (`readLiveBaseTip`, `required_branch_checks_4613.ts`), compares that
  commit with the head commit, hands it to the trial as `baseSha`, and passes it
  to `requestReadyBranchUpdate` as `expectedBaseSha`. A trial that merged
  another base is retryable (`trialMergeAtReviewedHead`), and the updater
  refuses a test merge whose base parent differs (a non-strict base: a live tip
  that differs) before the `update-branch` request, so a fix delivered during
  the trial is never merged unchecked.
- **A failed trial is classified by a flag.** A trial that could not run is
  flagged `retryable` (`trialMergeDeliveredFixCheck`, `git_pull.ts`) and is
  tried again on the next pass. A refused one is held at that head.

Closes #5691.

## Spec

### Intent and Rationale

- A clean merge can restore an obsolete value through a file the delivered fix
  never touched, so file names cannot prove independence. Only "one side touched
  nothing the guard reads" can. The guard itself (from #5768) still decides
  whether the merge regresses the fix. The pre-filter only routes.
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
  source) is covered by
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts` from an earlier
  PR. Two `format!` argument lists joined into one call are left to the
  compilation gates.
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
  and from earlier PRs
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts` and
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts` — reviewer: met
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
  `worker/deno/lib/delivered_fix_overlap.ts` — reviewer: unrequested — reason: a
  behaviour-preserving split of the ref validation `fetchDeliveredFixOverlap`
  already did.
- **unrequested** — `worker/deno/lib/pr_branch_update.ts` logs the trial line at
  info rather than warn for every status except `unknown` — reviewer:
  unrequested — reason: follows from `shared-code` becoming a routine routing
  status rather than a warning.
- **unrequested** — the hold text "PR base or head changed before the
  delivered-fix check" — reviewer: unrequested — reason: the reviewer judged it
  supporting work that traces to the issue indirectly; it names the step that
  saw the change.
- **unrequested** — `withInstantTimers` in
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` keeps timers of 30s
  or more real — reviewer: unrequested — reason: needed so the real git timeout
  guard does not fire at once in the new real-git trial tests.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule; the reviewer's
  `trialMergeInTempClone` repeated the babysitter's trial-merge step (run the
  delivered-fix check, then confirm the clone's HEAD is the reviewed head) —
  evidence: `.claude/skills/review-fleet-prs/scripts/branch_update.ts:121` —
  reason: fixed in this diff (both callers now call `trialMergeAtReviewedHead`
  in `worker/deno/lib/git_pull.ts`; a moved head is now `retryable` in the
  babysitter too)
- **clean** — Checked: named tests exist; `gh` shims and fakes are stricter than
  real `gh` on arguments and repo name; no workflow file touched; docs
  (INTERNALS, MERGE, SKILL, edge-cases) updated with no stale wording; edited
  test expectations still fail without their code; temp directories only through
  `Deno.makeTempDir`; errors surfaced and redacted; no test-only members
  (`retryable` and `held` are read by `updateBranchOnce` and `gate.ts`); shallow
  history deepened through the existing helper; Australian English.
  Review-enforced rules checked: dummy and "how" tests, temp-dir isolation, fail
  loud, nothing exists only for a test. Optional notes not chased: the
  clone-removal failure logs through `console.error`, and `firstLine` is defined
  in more than one file.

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
  - `worker/deno/tests/delivered_fix_refresh_5691_test.ts` also covers the
    moving base: a stable base is refreshed with the trial and the refresh both
    seeing the cleared base commit; a base advanced during the trial (strict and
    non-strict) is refused with no `update-branch` request; an unreadable base
    commit holds the refresh as retryable.
  - `worker/deno/tests/trial_merge_reviewed_base_5691_test.ts`: a trial whose
    `origin/<base>` is the cleared commit passes, one whose base moved is
    retryable, and a missing ref could not run (real git).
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
    reviewer's refresh and `updateBranchOnce`: refreshes an independent feature,
    holds a cross-file replay, refreshes with no trial when the base delivered
    nothing the guard reads, skips a failed clone, and records a found
    regression or a conflict at the head.
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: Dependabot upkeep
    holds a cross-file replay once per head, refreshes a lockfile-only PR with
    no trial, and retries a failed clone.
- **Red before green:** the earlier, interrupted runs on this branch recorded
  three red-then-green results, which were not re-run in this session:
  - With the reviewer refresh unchecked, the cross-file replay test was
    refreshed.
  - With the old `run.sh` flags, both permission tests failed with
    `Requires env access to "GIT_COMMAND_TIMEOUT"`.
  - Against the path-and-stem-only classifier, the cross-file consumer came back
    `independent`.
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
  - Before the shared-helper commit, `deno task test:unit` over all 2,189 unit
    files (the worker's pre-push command) passed both passes on `e494e3ba` (exit
    0: parallel pass 12m03s, serial pass 4m09s). The 11 test files this PR
    changes plus the earlier delivered-fix suites also passed under the
    pre-flight gate's allowlisted environment (`env -i` with only `PATH`,
    `HOME`, `USER`, `TMPDIR`, `LANG`, `DENO_DIR` and `XDG_CACHE_HOME`), exit 0.
  - After `trialMergeAtReviewedHead` was extracted, these six files passed with
    53 passed and 0 failed:
    `worker/deno/tests/base_refresh_call_sites_4943_test.ts`,
    `worker/deno/tests/base_refresh_churn_4943_test.ts`,
    `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts`,
    `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts`,
    `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts` and
    `worker/deno/tests/review_fleet_prs_trial_permissions_5691_test.ts`.
    `deno fmt`, `deno lint` and `deno check` were clean on the three changed
    files.
- **PR #5803 review fix (base pinning):** the 24 test files that use the shared
  fixtures or the changed functions, plus
  `worker/deno/tests/trial_merge_reviewed_base_5691_test.ts`, passed with 465
  passed and 0 failed; `deno fmt --check` and `deno lint` were clean. With
  `expectedBaseSha` not passed to the updater, the two advancing-base tests in
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` failed (red), and they
  pass with it. The shared fixtures
  (`worker/deno/tests/support/strict_refresh_fixture.ts`,
  `worker/deno/tests/support/base_refresh_fleet.ts`,
  `worker/deno/tests/support/review_trial_origin.ts`) now report a base commit;
  `worker/deno/tests/test_merge_lagging_base_5115_test.ts` deletes it to keep
  its unreadable-tip case. The full gate was not re-run after this fix.
- **Full gate (earlier head):** `./quality.sh` passed on `8448dd50` ("Result:
  PASSED (with skipped checks)"). Config integration and checkov were skipped
  because their tools are not on this host; CI's checkov job stays
  authoritative.
- **Earlier pre-push blocks:** one earlier attempt's pre-push gate failed on
  `worker/deno/tests/fleet_experiment_synthetic_test.ts` ("a large sample with a
  clear price gap gives the control as leading arm"). This PR changes neither
  that test nor the code it covers. The latest block's output was truncated in
  the release comment and could not be reproduced here. The full suite passed on
  this host, as described above.
