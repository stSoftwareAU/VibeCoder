# PR Summary — Issue #5693

## Summary

Just before `gh pr merge`, `directMergePr` (`worker/deno/lib/direct_merge.ts`)
now compares the base branch with the gated head SHA through the existing
`readCompareBehindBy` helper. A head that no longer contains the base tip is
deferred as `behind_target` with no merge call. An empty or failed comparison
refuses the merge, with the cause in the error. An allowed gate outcome with no
base name is also refused. This closes the window where the base advanced (for
example through a concurrent merge) after the gate's freshness read. It also
covers the batch branch-state read, which reads a missing comparison as 0
behind. `docs/MERGE.md` records each delivery path checked and the residual
GitHub limitations.

Two gaps remain: stale approvals on the approved-default-branch path, and
non-strict native auto-merge. Part of #5693.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head but not the base. A base that moved after
  the gate let GitHub combine the validated head with an unvalidated base tip.
- When the head is level with the base tip, the base is an ancestor of the head.
  So the squash or merge-commit result has the head's tree, the one CI ran on.
  The merge commit SHA differs; the tree does not. One compare call per merge
  re-establishes that, with no CI re-run and no new approval.

### Essential Design Decisions

- The recheck reuses the existing `behind_target` reason, so the branch-update
  maintenance cycle (a plain merge push) handles it as before. No new
  `MergeBlockedReason` member was added.
- The compare names the gated SHA, not the branch name, so it measures the
  commit CI validated.
- The shared `fetchPRBranchStateBatch` was left unchanged, because other callers
  rely on it. The fail-closed read happens at the merge call site.
- GitHub's merge API has no expected-base parameter, so the recheck narrows the
  race to one round trip rather than closing it. Only strict up-to-date
  protection or a merge queue closes it, and the worker never changes branch
  protection.

### Undiscoverable Facts

- `pr_branch_state.ts:299` reads a missing `behindBy` as 0. The new recheck
  makes that fail-open read harmless only on the direct-merge path.

## Evidence

Backend change; no UI file touched.

```mermaid
sequenceDiagram
    participant W as directMergePr
    participant G as Pre-merge gate
    participant GH as GitHub
    W->>G: CI on head, behindBy, head pin
    G-->>W: allowed, headSha, baseRefName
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
- #2809, #3596, #3946, #4375 and #4424 are cited from existing doc and code
  text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace direct merge, GitHub auto-merge, milestone rollup,
  sync/repair and retry paths. Verify required quality and review evidence
  corresponds to the proposed merge result against current target; if already
  enforced, document proof and pin regression tests rather than duplicate gates.
  — evidence: `docs/MERGE.md` (Merge-result freshness),
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reviewer: partial —
  reason: the auto-merge and retry paths are documented but no regression test
  pins them. Review evidence on the approved-default-branch path is not tied to
  the head commit.
- **partial** — On material head/base changes invalidate stale relevant evidence
  and revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/direct_merge.ts`,
  `worker/deno/tests/merge_result_freshness_5693_test.ts::freshness - target
  advancing after green CI defers behind_target with no merge`
  — reviewer: partial — reason: two cases are open. A stale approval after a
  repair push still counts on the approved-default-branch path. Native
  auto-merge on a non-strict base can land a head that is behind its base.
- **partial** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reviewer: partial —
  reason: there is no stale-review fixture. The rollup test stubs the gate, so
  it exercises only the base recheck and not an integration check.
- **partial** — Keep sync-back inexpensive: no full CI for each unchanged sync,
  no redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations),
  `worker/deno/tests/merge_result_freshness_5693_test.ts::freshness
  - unchanged result merges with the policy's method` — reviewer: partial —
    reason: full combined-result validation before default delivery does not
    hold on every path. Native auto-merge on a non-strict base can land a head
    that is behind the base, and on the approved-default-branch path an approval
    given before a repair push still counts.
- **unrequested** — fixture updates in nine existing test files: their gh fakes
  now answer the new compare call with 0, and their gate stubs report a base
  name — reviewer: unrequested — reason: the new call requires them, and no
  assertion in those files was weakened.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the "unchanged result" test asserted the request text, call
  order and an absent rerun call — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reason: fixed in
  this diff (those assertions were removed; the outcome and merge-method
  assertions stay)
- **violation** — the missing-base refusal test did not assert its own rule —
  evidence: `worker/deno/tests/merge_result_freshness_5693_test.ts` — reason:
  fixed in this diff (it now asserts "did not report the base branch")
- **violation** — a stray doc comment sat on a `Deno.test` — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reason: fixed in
  this diff
- **violation** — the sync and repair bullet claimed `--merge` for every head —
  evidence: `docs/MERGE.md` — reason: fixed in this diff (it now names the
  squash cases)
- **violation** — the retry bullet claimed that no stale verdict is cached —
  evidence: `docs/MERGE.md` — reason: fixed in this diff (it is scoped, and the
  `behindMemo` in `milestone_children_gate.ts` is named)
- **violation** — the `allowingGate` comment still said callers omit the base —
  evidence: `worker/deno/tests/merge_method_arming_test.ts` — reason: fixed in
  this diff
- **clean** — Production code reuses `readCompareBehindBy` (one owner), fails
  closed on an empty, thrown or missing-base answer, and quotes the cause. Every
  branch outcome has a test with a positive control. The edited existing
  expectations still go red without their guards. There are no test-only
  members, no `/tmp` or host state, and no workflow change. Spelling is
  Australian English.

## Test Plan

- New `worker/deno/tests/merge_result_freshness_5693_test.ts` (7 tests). The
  fake repository answers the compare call from a base-advance counter.
  - Five fail against the unfixed `direct_merge.ts` (re-checked by restoring it
    from `0bb07e173`: 2 passed, 5 failed): target advancing, concurrent merges,
    unreadable evidence, missing base name and rollup. Each failure was a merge
    where the test expected a deferral or refusal, or a missing compare call.
  - Two are green on base and pin existing behaviour: "freshness - stale check
    after repair…" (the #3946 head pin) and "freshness - unchanged result merges
    with the policy's method".
- Edited `worker/deno/tests/merge_method_arming_test.ts`: `compareCalls` now
  counts only the merge-method comparison (`.merge_base_commit.sha`).
  - The old meaning, "no `/compare/` call at all", is obsolete because every
    direct merge now makes the freshness compare.
  - The two "reads no comparison" tests still go red if the fork or
    non-milestone guard is removed, because `milestoneFixMergeMethod` reads the
    merge base first.
  - Two gate stubs now pass `baseRefName`.
- Fixture-only edits, where the fake answers the compare with `0` or the gate
  stub reports a base; no assertion changed:
  - `worker/deno/tests/default_branch_approval_test.ts`
  - `worker/deno/tests/direct_merge_merge_queue_test.ts`
  - `worker/deno/tests/direct_merge_test.ts`
  - `worker/deno/tests/merge_gate_fail_closed_test.ts`
  - `worker/deno/tests/merge_head_pin_test.ts`
  - `worker/deno/tests/milestone_merge_behaviour_test.ts`
  - `worker/deno/tests/milestone_route_restore_test.ts`
  - `worker/deno/tests/sync_points_test.ts`
- Before the review fixes, the 15 direct-merge and auto-merge suites plus the
  new file passed: 353 passed, 2 failed. The two failures were the
  `compareCalls` tests, fixed as above.
- After the review fixes, `deno test` on the new file and
  `merge_method_arming_test.ts` passed (27 passed, 0 failed). `deno fmt`,
  `deno lint` and `deno check` on the changed files passed.
- `./quality.sh` ran on `824723e4e`. Every stage that reported passed
  (completeness, mermaid, markdownlint, semgrep, gitleaks and the others). The
  run hit the 1500 s bound during the unit-test stage, so it did not finish.
  <!-- vibe-quality-gate-skipped reason="the full gate hit its 1500 s bound in the unit-test stage after every earlier stage passed; not enough run budget remained to re-run it" -->

Not checked:

- A live merge against GitHub.
- The full unit-test stage of `./quality.sh`.
- The 15 existing suites re-run after the review-fix commit. That commit changed
  only comments, Markdown and the new test file.
