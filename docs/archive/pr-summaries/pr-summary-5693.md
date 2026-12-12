# PR Summary — Issue #5693

## Summary

Two direct-merge paths could deliver content that no check or review had
validated. This PR closes both and records which delivery paths were checked.

- **Base freshness at merge time.** Just before `gh pr merge`, `directMergePr`
  (`worker/deno/lib/direct_merge.ts`) compares the base with the gated head SHA
  through the existing `readCompareBehindBy`.
  - If the head is behind the base, the PR is deferred as `behind_target` and no
    merge call is made.
  - An empty or failed comparison refuses the merge and quotes the cause.
  - So does an allowed gate result that names no base.
- **Approval freshness on the approved-default-branch path (Issue #1082).** The
  approval must now cover the gated head commit.
  - It counts when it was given on that commit.
  - It also counts when it was given on an earlier commit whose PR change is
    provably unchanged: the same changed files with the same blob SHAs against
    the base, and none of those files touched by the base commits taken in
    since. A clean base-sync push therefore needs no fresh human approval.
  - A repair push that changes a PR file holds the PR as
    `default_branch_unapproved` until it is approved again.
  - A compare answer that is unreadable or malformed refuses the merge, naming
    the cause.

`docs/MERGE.md` lists the paths checked and the residual GitHub limitations. Two
gaps remain, so criteria 2 and 4 are partial:

- The merge API takes no expected base, so the final recheck narrows the race to
  one API round trip but cannot close it.
- Native auto-merge on a non-strict default branch whose protection the fleet
  did not write can land a head behind the base.

Part of #5693.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head but not the base, and an approval was not
  tied to any commit. Either gap let GitHub land content no check or review had
  seen.
- When the head is level with the base tip, the base is an ancestor of the head.
  So the squash or merge-commit result has the head's tree, the one CI ran on.
  The merge commit SHA differs; the tree does not. One compare call per merge
  re-establishes this, with no CI re-run.

### Essential Design Decisions

- The recheck reuses the existing `behind_target` reason, so the branch-update
  maintenance cycle (a plain merge push, no force-push) handles it as before.
- `latestApprovedCommits` (`worker/deno/lib/default_branch_approval.ts`) owns
  the "who counts" rule. `hasNonFleetApproval` (which now requires a head) and
  `approvalCoversHead` call it, and the commit-blind mode is gone. Before the
  gate, a PR nobody outside the fleet approved is held exactly as before. After
  the gate, `approvalCoversHead` decides.
- An approval carries over only when it can be proven to. A file list at
  GitHub's 300-file compare cap counts as not covered (held), because it cannot
  prove the change is unchanged. A failed or malformed answer is a fault and
  refuses the merge. At most three earlier approved commits are examined
  (`SIMPLE-ON-PURPOSE`).
- The worker never changes default-branch protection it did not write. A
  non-strict foreign default branch stays a documented limitation, not a
  worker-side override.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@a3b4dd95e26f — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable.
- `gh pr view --json reviews` returns `commit.oid` for each review. This was
  observed on real VibeCoder PRs in this run.
- `pr_branch_state.ts:299` reads a missing `behindBy` as 0. The new recheck
  covers that only on the direct-merge path.

## Evidence

Backend change; no UI file touched.

```mermaid
sequenceDiagram
    participant W as directMergePr
    participant G as Pre-merge gate
    participant GH as GitHub
    W->>GH: reviews (default branch only)
    W->>G: CI on head, behindBy, head pin
    G-->>W: allowed, headSha, baseRefName
    W->>GH: approval covers headSha? (compare reads only if stale)
    alt not covered
        W-->>W: held default_branch_unapproved
    else unreadable
        W-->>W: refuse (fail closed)
    end
    W->>GH: compare base...headSha (.behind_by)
    alt behind_by > 0
        W-->>W: blocked behind_target, no merge
    else unreadable
        W-->>W: refuse (fail closed), retry next scan
    else 0
        W->>GH: gh pr merge --match-head-commit headSha
    end
```

Issue numbers cited:

- #5693: Verify exact merge-result freshness across direct, auto-merge and
  milestone delivery paths
- #1082, #2416, #2623, #2809, #3596, #3946, #4375 and #4424 are cited from
  existing doc and code text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace direct merge, GitHub auto-merge, milestone rollup, sync/repair
  and retry paths. Verify required quality and review evidence corresponds to
  the proposed merge result against current target; if already enforced,
  document proof and pin regression tests rather than duplicate gates. —
  evidence: `docs/MERGE.md` (Merge-result freshness, Paths checked),
  `worker/deno/tests/merge_result_freshness_5693_test.ts`, existing
  `worker/deno/tests/pr_auto_merge_test.ts`,
  `worker/deno/tests/pr_auto_merge_merge_queue_test.ts`,
  `worker/deno/tests/repo_rulesets_test.ts` — reviewer: partial — reason: the
  reviewer said the retry path is documented only. Two tests drive it:
  "freshness
  - stale review after repair…" calls `directMergePr` again after the
    `default_branch_unapproved` deferral and merges, and "freshness - concurrent
    merges…" defers the second PR once the first advances the base.
- **partial** — On material head/base changes invalidate stale relevant evidence
  and revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/direct_merge.ts`,
  `worker/deno/lib/default_branch_approval.ts`,
  `worker/deno/tests/merge_result_freshness_5693_test.ts::freshness - target
  advancing after green CI defers behind_target with no merge`
  — reviewer: partial — reason: two races stay open, as `docs/MERGE.md`
  (Residual GitHub limitations) says. On the direct path the merge API takes no
  expected base, so the final recheck narrows the window to one API round trip
  but cannot close it. On a default branch whose required checks are not strict
  and that the fleet did not protect, native auto-merge can land a head behind
  the base. external: the repository owner must enable "require branches to be
  up to date" or a merge queue on that branch. The reviewer noted that code
  could narrow both but not close them: an atomic `force:false` ref update on
  unprotected bases, or routing non-strict bases away from `--auto`. Neither is
  in this diff.
- **met** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` (the target-advancing,
  concurrent-merge, stale-review, stale-check, real-gate rollup and
  unchanged-result tests) — reviewer: met
- **partial** — Keep sync-back inexpensive: no full CI for each unchanged sync,
  no redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations),
  `worker/deno/tests/merge_result_freshness_5693_test.ts::carry-over - a clean
  base sync keeps the approval (no new human review)`
  — reviewer: partial — reason: the cheap-sync parts are met (no CI rerun on an
  unchanged result, approval carried over a clean base sync, no force-push,
  paths and limitations reported). Full combined-result validation is not
  guaranteed in one case. external: on a default branch whose required checks
  are not strict and that the fleet did not protect, GitHub's native auto-merge
  can land a head or milestone rollup behind the base. The worker does not
  change protection it did not write, so the repository owner must enable
  "require branches to be up to date" or a merge queue on that branch. The
  fleet's own default-branch ruleset is already strict
  (`buildDefaultBranchRulesetBody`).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a malformed compare answer was held as "awaiting approval",
  which lost the cause — evidence: `worker/deno/lib/default_branch_approval.ts`
  — reason: fixed in this diff (it now throws, naming the field; tests
  "carry-over
  - a compare answer with no merge base…" and "…a compare file with no sha…")
- **violation** — some carry-over branch outcomes had no test (shared merge
  base, rewritten base history, renames, the cap) — evidence:
  `worker/deno/lib/default_branch_approval.ts` — reason: fixed in this diff
  (seven carry-over tests added)
- **violation** — doc comments said the approval must be on the exact head —
  evidence: `worker/deno/lib/direct_merge.ts`,
  `worker/deno/lib/blocking_pr_stall_detector.ts` — reason: fixed in this diff
- **violation** — a test asserted a call count of the fake's compare reads —
  evidence: `worker/deno/tests/merge_result_freshness_5693_test.ts` — reason:
  fixed in this diff (removed; the outcome assertion stays)
- **violation** — broken `compareCalls` assertions were re-counted rather than
  deleted — evidence: `worker/deno/tests/merge_method_arming_test.ts` — reason:
  fixed in this diff (deleted; the `--squash`/`--merge` outcome assertions still
  fail without each guard)
- **violation** — the commit-blind approval check sat beside the head-bound one
  — evidence: `worker/deno/lib/direct_merge.ts` — reason: fixed in this diff
  (`latestApprovedCommits` owns the rule)
- **violation** — the docs still described the commit-blind approval and
  overstated where non-strict bases arise — evidence: `docs/MERGE.md`,
  `docs/CONFIGURATION.md` — reason: fixed in this diff
- **violation** — the fakes' head pin was checked by reading argv — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reason: fixed in
  this diff (the fake refuses a merge pinned to the wrong head)
- **clean** — Areas found compliant:
  - Fail-closed freshness recheck, with the cause asserted ("HTTP 502",
    "returned no behind_by").
  - One owner per rule; `readCompareBehindBy` is reused.
  - New-precondition fixtures.
  - The real-gate end-to-end rollup test.
  - No `/tmp` use in tests, no workflow change, Australian English.
  - Named tests and symbols exist.

  Review-judged rules checked: dummy and "how" tests, a refusal test refused by
  its own rule, a failure-reason test asserting the cause, check where you
  insert, and Mermaid for workflow changes.

## Test Plan

- `worker/deno/tests/merge_result_freshness_5693_test.ts` has 24 tests. The fake
  answers compare calls from an in-memory model, refuses a merge pinned to the
  wrong head, and records what a merge delivers (which PR landed and the new
  base tip's parents: one for a squash, two for a merge commit). The tests
  assert that repository state and never the `gh pr merge` arguments or call
  count.
  - Red against the unfixed code:
    - The base-recheck tests (target advancing, concurrent merges, unreadable
      evidence, missing base, rollup) failed against `0bb07e173`'s
      `direct_merge.ts`.
    - "freshness - stale review after repair…" merged on the stale approval
      before the head binding.
    - "carry-over - a clean base sync keeps the approval…" and "…an unreadable
      compare refuses the merge…" failed against the head-only rule.
    - The two malformed-answer tests failed against the first carry-over
      version.
  - Green on base, pinning existing behaviour: "freshness - stale check after
    repair…" (the #3946 head pin) and "freshness - unchanged result merges with
    the policy's method".
  - "freshness - rollup integration check on the combined head gates the real
    merge gate" drives the real `enforcePreMergeRequirements`.
- Edited `worker/deno/tests/default_branch_approval_test.ts`:
  - The helper unit tests now pass a head and give each approval a `commitOid`.
    Each still tests the same rule: fleet filter, login case, withdrawal,
    timestamp order, undated review, later comment and no reviews.
  - The commit-blind assertion was removed, because that mode no longer exists.
  - New tests cover `fetchPrReviews` parsing the real `commit.oid` shape,
    `latestApprovedCommits`, and head-bound approval cases.
- Edited `worker/deno/tests/merge_method_arming_test.ts`:
  - The `compareCalls` "no comparison" call-count assertions are deleted.
  - Their `--squash`/`--merge` outcome assertions still fail if the fork or
    non-milestone guard is removed, because `fixGh("ahead")` would yield
    `--merge`.
  - Titles that claimed "reads no comparison" are reworded.
  - Two gate stubs now pass `baseRefName`.
- Fixture-only edits, where the fake answers the compare, the gate stub reports
  a base, or the approval carries `commitOid`. No assertion changed in:
  - `worker/deno/tests/direct_merge_merge_queue_test.ts`
  - `worker/deno/tests/direct_merge_test.ts`
  - `worker/deno/tests/merge_gate_fail_closed_test.ts`
  - `worker/deno/tests/merge_head_pin_test.ts`
  - `worker/deno/tests/milestone_merge_behaviour_test.ts`
  - `worker/deno/tests/milestone_route_restore_test.ts`
  - `worker/deno/tests/sync_points_test.ts`
- The 13 direct-merge, auto-merge and approval suites passed on `bbddf3c0b4`
  (359 passed, 0 failed). A later review-fix commit rewrote
  `worker/deno/tests/merge_result_freshness_5693_test.ts` (the fake repository
  model and the assertions); that file alone was re-run on the final head (24
  passed, 0 failed). The other 12 suites were not re-run after that commit.
- `./quality.sh` passed on `bbddf3c0b4` (1182 s), before that test-only commit,
  so it does not cover the final head. Config integration and checkov were
  skipped: no `.config.json`, and no checkov on PATH.

Not checked:

- A live merge against GitHub.
- The compare fixtures for the carry-over use the post-`--jq` shape built by
  hand. The raw compare shape was observed on one real VibeCoder compare.
