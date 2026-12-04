## Summary

PR #5768 left three lanes that ask GitHub to refresh a behind PR with no
delivered-fix check. GitHub's `update-branch` merges the base server-side, so
the delivered-fix guard never sees that merge. The three lanes are the
merge-block `behind_target` escalation, the stall-repair branch sync and the
auto-merge sweep's strict-base refresh. None of them has a clone, so none can
trial-merge.

This PR routes all three through one new function, `requestDeliveredFixCheckedRefresh`
(`worker/deno/lib/delivered_fix_refresh.ts`):

- It reads the PR's base and head branch and runs the existing compare-API
  overlap pre-filter (`fetchDeliveredFixOverlap`), which needs no clone.
- An independent PR goes on to `requestReadyBranchUpdate()` exactly as before,
  with every #4613 gate.
- A PR that overlaps a fix the base delivered is held. So is one whose overlap,
  base or head could not be read. No `update-branch` request is made, and the
  lane gets a `DeliveredFixRefreshHeld` error naming the PR and the overlapping
  files. Only the branch-update loop's local trial merge (from #5768) may then
  refresh it.
- Each lane now reports a hold as a hold:
  - merge-block: "its branch refresh is held";
  - auto-merge sweep: the hold's own message;
  - stall repair: "branch sync held for the delivered-fix check".

The fleet PR babysitter's behind refresh is not changed, and some criteria stay
partial (see below). Part of #5691.

## Spec

### Intent and Rationale

- #5768's own summary named these three lanes as the remaining unguarded
  server-side refreshes. With them checked, the branch-update loop's trial
  merge is the only way a worker lane refreshes a PR that overlaps a delivered
  fix, except for the babysitter.
- A lane with no clone cannot run the guard itself. Holding the PR for the
  loop's trial merge reuses an existing path rather than adding a second
  trial-merge site or a new approval gate.

### Essential Design Decisions

- **Fail closed.** If the PR view, the branch names or the compare call cannot
  be read, the refresh is held. A PR is never refreshed unchecked.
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
- **`expectedBase` passes through unchanged.** The merge-block lane still
  passes none, so its `[base-refresh]` log line is unchanged.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@139524257b6d — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. #5722, #5760 and
  #5768 delivered earlier parts of this issue and are merged.
- The owner's 3 December comment asks for a fixture of equivalent fixes that
  Git merges into duplicated source. #5768 covers duplicated declarations;
  joined `format!` argument lists are still not detected.
- **The merge-block lane's independent path is not tested.** Its default
  updater passes no author options, so its ownership step reads the host's
  `CONFIG_PATH` or `GITHUB_USER`. An earlier test that drove that path passed in
  a shell and failed under `./quality.sh`, so it was removed.
  `tests/base_refresh_call_sites_4943_test.ts` already noted this gap.

## Evidence

This change is backend only. Issue numbers the diff cites: #5691: Protect
delivered fixes from semantic regressions in older PRs and milestone rollups.

```mermaid
flowchart TD
    L["behind_target escalation<br/>stall-repair sync<br/>auto-merge sweep"] --> C{"requestDeliveredFixCheckedRefresh<br/>compare-API overlap"}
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
  revalidate only those affected before continuing or merging — evidence:
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` — reviewer: partial —
  reason: every worker refresh lane except the fleet babysitter now checks
  overlap first. Active issues with no PR branch, and contract-level dependency
  overlap, are still not identified.
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts` (from #5768),
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` — reviewer: met
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges — evidence:
  `worker/deno/lib/delivered_fix_refresh.ts`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` — reviewer: partial —
  reason: the fleet PR babysitter's behind refresh (`babysitter-behind`) still
  asks GitHub to merge the base without the check.
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200 — evidence:
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` (from #5768) —
  reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap — evidence:
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` (an overlapping PR is
  held for the guarded trial merge, not rejected, and the hold names the
  files) — reviewer: met
- **unrequested** — `describeDeliveredFixOverlap` extracted from
  `pr_branch_update.ts` — reviewer: unrequested — reason: one owner of the
  overlap text, now shared by the loop and the new lanes; log text unchanged.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5691.json` claims
  the new module — reviewer: unrequested — reason: `lib_sweep_coverage_test.ts`
  requires every new lib module to be claimed by a sweep slice.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without
  it: no test drove an overlapping PR through the stall-repair or sweep
  production wiring — evidence: `worker/deno/lib/run_core_production_deps.ts`
  — reason: fixed in this diff. Two tests in
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts` now do, and both
  failed when the call sites were switched back to `requestReadyBranchUpdate`.
- **violation** — A new case re-reads the text it now reaches: the sweep and
  stall repair called a hold a failure — evidence:
  `worker/deno/lib/auto_merge_sweep.ts`, `worker/deno/lib/stall_repair.ts` —
  reason: fixed in this diff
- **violation** — Never let a unit test inherit the host's state: the
  merge-block independent-path test depended on the host's fleet identity —
  evidence: `worker/deno/tests/delivered_fix_refresh_5691_test.ts` — reason:
  fixed in this diff (the test was removed; see Undiscoverable Facts)
- **violation** — Avoid over-engineering: the `overlapFn` option had no caller
  — evidence: `worker/deno/lib/delivered_fix_refresh.ts` — reason: fixed in
  this diff
- **violation** — DRY: the repo/PR validation and the base check were copied
  from the #4613 module — evidence: `worker/deno/lib/delivered_fix_refresh.ts`
  — reason: fixed in this diff (shared `validBranchUpdateTarget`; the base check
  stays in `requestReadyBranchUpdate`)
- **clean** — checked:
  - Australian English;
  - the `Result` and never-throws contract;
  - fail-closed holds, each with a test;
  - secret redaction;
  - the docs updates;
  - the unchanged `pr_branch_update.ts` log text;
  - no test-only members;
  - temp-directory use.

  Review-enforced rules checked: dummy and "how" tests, and over-engineering.
  The reviewer found the existing-fixture edits keep their tests reaching the
  logic they assert.

## Test Plan

- **New tests:**
  - `worker/deno/tests/delivered_fix_refresh_5691_test.ts`, run over the
    stateful fake GitHub:
    - an overlapping PR is held and its head is unchanged;
    - an independent PR is refreshed, the positive control;
    - a compare failure holds;
    - an unreadable PR holds;
    - the merge-block `behind_target` default holds an overlapping PR, with
      the "branch refresh is held" warning.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`: stall repair and
    the auto-merge sweep, driven through `createProductionRunCoreDeps` with
    overlapping compares. Each sends no `update-branch` PUT and reports
    "branch refresh held (Issue #5691)". The existing tests in that file are
    the independent controls.
- **Red before green:** the new file failed to load before the module existed.
  The two production-lane tests fail with the call sites reverted (3 passed, 2
  failed).
- **Edited fixtures, no assertion changed:**
  - `worker/deno/tests/support/strict_refresh_fixture.ts`: returns
    `headRefName` and answers branch-name compares, empty by default and with
    an `overlap` option; SHA-range compares still throw.
  - `worker/deno/tests/support/base_refresh_fleet.ts`: a `compareFiles` map.
  - `worker/deno/tests/auto_merge_sweep_keeps_armed_test.ts`: returns
    `headRefName`; the new branch-name read does not consume a scripted
    mergeability reading.

  The tests that use these fixtures reach the same logic and assertions as
  before.
- **Targeted runs:** 389 passed, 0 failed, over:
  - the new file;
  - `base_refresh_call_sites_4943`;
  - `auto_merge_sweep*`;
  - `stall_repair`;
  - `merge_block_escalation`;
  - `pr_branch_update_delivered_fix_5691`;
  - every `strict_refresh_fixture` importer.

  The new file then passed with `GITHUB_USER` and `CONFIG_PATH` unset (5
  passed). `deno task check`, `deno lint` and `deno fmt --check` are clean on
  the head.
- **Full gate:** `./quality.sh < /dev/null` on `8abdd64da` ended
  `Result: FAILED`. Most stages passed: the Deno tests (parallel and serial),
  lint, type check, fmt, mermaid, markdownlint, semgrep and gitleaks. Config
  integration and checkov were skipped.
  - The only failure was `completeness checks`, and `deno task check:manifests`
    shows its one failing test: `tests/workflow_definitions_test.ts:1122`
    ("deno-outdated template lets a configured minimumDependencyAge win…",
    Issue #5751).
  - This branch does not touch that test or the workflow templates. In an
    earlier session the same test also failed on `origin/main`; I did not
    re-run it on the current base.
- **Not checked:**
  - no live run against GitHub;
  - the babysitter lane;
  - the merge-block default's independent path (host-dependent, see above).
