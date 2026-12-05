## Summary

PR #5768 left four worker lanes that ask GitHub to refresh a behind PR with no
delivered-fix check. GitHub's `update-branch` merges the base server-side, so
the delivered-fix guard never sees that merge. The four lanes are the
merge-block `behind_target` escalation, the stall-repair branch sync, the
auto-merge sweep's strict-base refresh and the fleet PR babysitter's behind
refresh. These normally run without a clone. An operator-scoped non-fleet
babysitter PR can use its temporary clone for a guarded trial merge.

This PR routes all four through one new function,
`requestDeliveredFixCheckedRefresh`
(`worker/deno/lib/delivered_fix_refresh.ts`):

- It reads the PR's base branch, head branch and head commit SHA, then runs the
  existing compare-API overlap pre-filter (`fetchDeliveredFixOverlap`), which
  needs no clone. Both compares use the head SHA, not the mutable branch name.
- An independent PR goes on to `requestReadyBranchUpdate()` as before, with
  every #4613 gate, pinned to the checked base name and head SHA even when
  the caller supplied neither expectation. A PR pushed or retargeted after
  the check is refused ("PR base or head changed before branch update") and
  is checked afresh on the next pass.
- A PR that overlaps a fix the base delivered is held. So is one whose overlap,
  base or head could not be read; a missing or empty branch name or head commit
  is named in the hold (`baseRefName`, `headRefName` or `headRefOid`). No
  `update-branch` request is made, and the lane gets a `DeliveredFixRefreshHeld`
  error naming the PR and the overlapping files. A clearing local trial merge
  permits refresh: the branch-update loop handles fleet PRs, and the babysitter
  handles an operator-scoped non-fleet PR in its temporary clone.
- Each lane now reports a hold as a hold:
  - merge-block: "its branch refresh is held";
  - auto-merge sweep: the hold's own message;
  - stall repair: "branch sync held for the delivered-fix check";
  - babysitter: "branch refresh held for the delivered-fix check".

The review-fleet-prs reviewer's refresh is not changed, and some criteria stay
partial (see below). Part of #5691.

## Spec

### Intent and Rationale

- #5768's own summary named these lanes as the remaining unguarded server-side
  refreshes. With them checked, a local guarded trial merge is required before a
  worker lane refreshes a PR that overlaps a delivered fix. The review-fleet-prs
  reviewer (a Claude Code skill, not a worker lane) still refreshes unchecked;
  see Undiscoverable Facts.
- A lane with no clone cannot run the guard itself. Holding the PR for the
  loop's trial merge reuses the existing guard. The operator-scoped babysitter
  path uses that same guard, not a new approval gate.

### Essential Design Decisions

- **Fail closed.** If the PR view, the branch names, the head commit or the
  compare call cannot be read, the refresh is held. A PR is never refreshed
  unchecked.
- **One owner per rule:**
  - the overlap reason text: `describeDeliveredFixOverlap` in
    `delivered_fix_overlap.ts`, used by both the loop and the new function;
  - the repo and PR-number check: `validBranchUpdateTarget` in
    `required_branch_checks_4613.ts`;
  - the changed-base refusal stays in `requestReadyBranchUpdate`.
- **A hold keeps each lane's existing retry.** The merge-block attempt returns
  `retry`, so `pr_maintenance` counts it with its other retries. The sweep
  records `AutoMergeResult.Failed` with the hold message. Stall repair still
  dispatches the lane. The next cycle re-checks the PR.
- **The check is bound to the head it examined.** The overlap verdict and the
  refresh both use the head SHA read with the branch names. The shared updater
  is given that SHA as its expected head, so a push between the check and the
  refresh (the merge-block, stall-repair and sweep callers pass no
  `expectedHead`) cannot send an unchecked head to `update-branch`. A caller's
  own `expectedHead` is kept as an additional check: a different value is
  refused before any compare. The optional `trialMerge` also receives the
  checked SHA; the babysitter's trial already refuses a branch that is no longer
  at the head it read.
- **The checked base is pinned too.** A caller-supplied `expectedBase` must
  match the checked base before any compare; the updater always receives the
  checked base name. The ownership sleep passes through unchanged.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@139524257b6d — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. #5722, #5760 and
  #5768 delivered earlier parts of this issue and are merged.
- The owner's 3 December comment asks for a fixture of equivalent fixes that Git
  merges into duplicated source. #5768 covers duplicated declarations; joined
  `format!` argument lists are still not detected.
- **The merge-block lane's independent path is not tested.** Its default updater
  passes no author options, so its ownership step reads the host's `CONFIG_PATH`
  or `GITHUB_USER`. An earlier test that drove that path passed in a shell and
  failed under `./quality.sh`, so it was removed.
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` already noted this
  gap.
- **A held PR is refreshed only if the branch-update loop selects it.** That
  loop took worker PRs (body marker or `issue-<n>-` branch) and bot PRs this
  host pushed to, so a service-account PR with a plain branch name and no marker
  (the shape of merged PR #5705) would have been held for ever. A PR review
  found this. `selectBranchUpdatePrs` now has a third door: a same-repository PR
  (`isCrossRepository` exactly `false`, safe head ref) whose author is this
  host, a fleet PR author or a service account is selected, with no commit
  lookup. `run_core_production_deps.ts` passes those logins. A fork PR, one of
  unknown ownership and one from any other author stay out. A PR authored by
  someone else and explicitly scoped into the babysitter (an operator's choice)
  uses the same guarded trial merge in its temporary clone before the shared
  refresh request. A failed trial or changed head keeps the PR held.
- **The review-fleet-prs refresh was tried and backed out.** Routing
  `.claude/skills/review-fleet-prs/scripts/branch_update.ts` through the check
  made 11 Dependabot upkeep tests in
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts` fail. Their fakes do
  not answer the new reads. More importantly, Dependabot PRs are never in the
  branch-update loop's set, so a manifest overlap would hold them with no path
  forward. That lane needs a trial-merge home of its own first.

## Evidence

This change is backend only. Issue numbers the diff cites: #5691: Protect
delivered fixes from semantic regressions in older PRs and milestone rollups.

```mermaid
flowchart TD
    L["behind_target escalation<br/>stall-repair sync<br/>auto-merge sweep<br/>babysitter behind refresh"] --> C{"requestDeliveredFixCheckedRefresh<br/>compare-API overlap"}
    C -->|independent| R["requestReadyBranchUpdate<br/>#4613 gates unchanged"]
    C -->|"overlap, or PR/compare unreadable"| H["held: DeliveredFixRefreshHeld<br/>no update-branch request"]
    H --> T["branch-update loop<br/>trial merge + delivered-fix guard"]
    T -->|clear| R
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered since branch/issue review even if labels have changed. Independent
  work continues — evidence:
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts`,
  `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/lib/intent_revalidation.ts` (#5690, active issues at claim) —
  reviewer: partial — reason: the review-fleet-prs refresh
  (`.claude/skills/review-fleet-prs/scripts/branch_update.ts`) still merges the
  base unchecked. An overlapping PR from a fleet author or service account held
  by a clone-free lane is now trial-merged by the loop
  (`worker/deno/tests/pr_branch_update_fleet_author_5691_test.ts`).
- **partial** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts` (from #5768),
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` — reviewer: partial —
  reason: rejected trials still require reconciliation and the review-fleet-prs
  refresh remains unchecked; neither path is claimed complete.
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green — evidence:
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`,
  `worker/deno/tests/delivered_fix_parity_5691_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` (babysitter, stall
  repair and sweep holds) — reviewer: partial — reason: the review-fleet-prs
  refresh is unchecked; the other gap, a PR outside the branch-update loop's
  set, is closed for fleet authors and service accounts and operator-scoped
  babysitter PRs.
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected. Also cover non-overlap and explicitly approved replacement —
  evidence: `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/delivered_fix_parity_5691_test.ts`,
  `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` (from #5768) —
  reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised — evidence:
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` (compare API only, no
  clone or push; the hold names the PR and files),
  `worker/deno/tests/pr_branch_update_fleet_author_5691_test.ts` (a held
  service-account PR with a plain branch is refreshed after a clearing trial,
  including a truncated compare) — reviewer: met — reason: a clone-free lane
  holds on file overlap only until the loop's trial merge clears it, so overlap
  alone is not a rejection for the PRs those lanes serve.
- **unrequested** — `describeDeliveredFixOverlap` extracted from
  `pr_branch_update.ts` — reviewer: unrequested — reason: one owner of the
  overlap text, now shared by the loop and the new lanes; log text unchanged.
- **unrequested** — `validBranchUpdateTarget` extracted from
  `required_branch_checks_4613.ts` — reviewer: unrequested — reason: one owner
  of the repo and PR-number check, shared with the new function.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5691.json` claims the
  new module — reviewer: unrequested — reason: `lib_sweep_coverage_test.ts`
  requires every new lib module to be claimed by a sweep slice.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without it:
  no test drove an overlapping PR through the stall-repair, sweep or babysitter
  production wiring, and nothing covered the `expectedHead` passthrough —
  evidence: `worker/deno/lib/run_core_production_deps.ts`,
  `worker/deno/commands/fleet_pr_babysitter.ts`,
  `worker/deno/lib/delivered_fix_refresh.ts` — reason: fixed in this diff. Three
  tests in `worker/deno/tests/base_refresh_call_sites_4943_test.ts` and "an
  independent PR whose head moved since the caller read it is not refreshed"
  each failed with their call site or passthrough reverted.
- **violation** — Fail-closed holds, each with a test: the missing or empty
  branch-name hold had none — evidence:
  `worker/deno/lib/delivered_fix_refresh.ts` — reason: fixed in this diff (two
  tests, which fail when the hold is replaced by a direct refresh)
- **violation** — Fail loud with the field name: the branch-name hold did not
  say which field was missing — evidence:
  `worker/deno/lib/delivered_fix_refresh.ts` — reason: fixed in this diff
- **violation** — A code change owes a docs change: `docs/MERGE.md`,
  `docs/INTERNALS.md`, the sweep-coverage claim and two test headers still
  listed three lanes, or said the babysitter was unchecked, and a comment named
  a test without its repository-root path — evidence:
  `docs/audits/lib-sweep-coverage/top-up-5691.json`,
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` — reason: fixed in
  this diff
- **violation** — A new case re-reads the text it now reaches: the sweep, stall
  repair and babysitter called a hold a failure — evidence:
  `worker/deno/lib/auto_merge_sweep.ts`, `worker/deno/lib/stall_repair.ts`,
  `worker/deno/commands/fleet_pr_babysitter.ts` — reason: fixed in this diff
- **violation** — Never let a unit test inherit the host's state: the
  merge-block independent-path test depended on the host's fleet identity —
  evidence: `worker/deno/tests/delivered_fix_refresh_5691_test.ts` — reason:
  fixed in this diff (the test was removed; see Undiscoverable Facts)
- **violation** — Avoid over-engineering: the `overlapFn` option had no caller —
  evidence: `worker/deno/lib/delivered_fix_refresh.ts` — reason: fixed in this
  diff
- **violation** — DRY: the repo/PR validation and the base check were copied
  from the #4613 module — evidence: `worker/deno/lib/delivered_fix_refresh.ts` —
  reason: fixed in this diff (shared `validBranchUpdateTarget`; the base check
  stays in `requestReadyBranchUpdate`)
- **clean** — checked:
  - Australian English;
  - the `Result` and never-throws contract;
  - fail-closed holds;
  - secret redaction;
  - the unchanged `pr_branch_update.ts` log text;
  - no test-only members;
  - temp-directory use;
  - no inherited host state in the new tests.

  Review-enforced rules checked: dummy and "how" tests, and over-engineering.

## Test Plan

Additional review regressions exercise the production branch-update lane with
service-account and unrelated-author PRs, the operator-scoped babysitter with
overlap, truncated compare, regression and moved-head outcomes, and the
stall-repair and auto-merge sweep refusal messages. The head-pinning regressions
were run locally at this revision (see Targeted runs).

- **New tests:**
  - `worker/deno/tests/delivered_fix_refresh_5691_test.ts`, run over the
    stateful fake GitHub:
    - an overlapping PR is held and its head is unchanged;
    - an independent PR is refreshed, the positive control;
    - a compare failure holds;
    - an unreadable PR holds;
    - a PR read with no `headRefName`, or an empty `baseRefName`, holds, names
      the field, sends no `update-branch` PUT and leaves the head unchanged;
    - an independent PR whose head moved since the caller read it is not
      refreshed (a caller `expectedHead` that differs from the checked head is
      refused before any compare);
    - a PR read with no `headRefOid` holds;
    - a PR retargeted after the overlap check, with no caller `expectedBase`,
      is not refreshed; the next pass checks the new base and holds it;
    - a mismatched caller `expectedBase` is refused before comparing;
    - a head pushed after the overlap check, with no caller `expectedHead`, is
      not refreshed and sends no `update-branch` PUT; the next pass checks the
      new, overlapping head and holds it;
    - the merge-block `behind_target` default holds an overlapping PR, with the
      "branch refresh is held" warning.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`: the babysitter's
    `fix()` behind path, stall repair and the auto-merge sweep (the last two
    through `createProductionRunCoreDeps`), each with overlapping compares. Each
    sends no `update-branch` PUT, writes no `[base-refresh]` line and reports
    "branch refresh held (Issue #5691)". The existing tests in that file are the
    independent controls.
  - `worker/deno/tests/pr_branch_update_fleet_author_5691_test.ts`, over the
    real selector, scan and executor and the stateful fake GitHub:
    - a same-repository service-account or fleet PR with no marker and no
      `issue-` branch is selected, with no commit lookup;
    - a fork PR, unknown ownership, another author, an unsafe head ref and an
      unconfigured fleet are not selected;
    - an overlapping such PR is trial-merged and, once the trial clears,
      refreshed (head moves);
    - the same for a truncated compare (`unknown` overlap);
    - a refused trial leaves the head unchanged.
- **Red before green:** each new test was run against a mutation:
  - both branch-name tests fail when the hold is replaced by a direct
    `requestReadyBranchUpdate` call;
  - the babysitter test fails with its call site reverted, and so do the stall
    repair and sweep tests with theirs;
  - the moved-head tests fail with the checked head SHA no longer passed to the
    updater, or the caller `expectedHead` comparison dropped;
  - the selection tests fail without the third door in `selectBranchUpdatePrs`.
- **Edited fixtures, no assertion changed:**
  - `worker/deno/tests/support/strict_refresh_fixture.ts`: returns `headRefName`
    and answers compares of the head against the base branch, empty by default
    and with an `overlap` option; SHA-to-SHA compares still throw.
  - `worker/deno/tests/support/base_refresh_fleet.ts`: a `compareFiles` map,
    keyed by head SHA and base branch.
  - `worker/deno/tests/auto_merge_sweep_keeps_armed_test.ts`: the delivered-fix
    read now asks for `baseRefName,headRefName,headRefOid`; it still does not
    consume a scripted mergeability reading.
- **Targeted runs:** the two test files above pass. All 71 test files matching
  `babysitter`, `base_refresh`, `delivered_fix`, `auto_merge_sweep`,
  `stall_repair`, `merge_block_escalation`, `review_fleet_prs_dependabot` and
  `pr_branch_update` pass together (1236 passed, 0 failed). `deno check` on the
  changed files, `deno lint`, `deno fmt --check` and markdownlint on the docs
  are clean.
- **Full gate:** not re-run in this session; the worker re-runs `./quality.sh`
  over the head. On `8abdd64da` its only failure was
  `tests/workflow_definitions_test.ts:1122` (Issue #5751), which this branch
  does not touch.
- **Not checked:**
  - no live run against GitHub;
  - the merge-block default's independent path (host-dependent, see above).
