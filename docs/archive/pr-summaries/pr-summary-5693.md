# PR Summary — Issue #5693

## Summary

PR #5934 (already on main) made the gated direct merge recheck the base just
before merging and tie the approval to the gated head. This PR closes two
delivery gaps that remained.

- **Non-strict default branches.** On a base whose required checks are not
  strict, GitHub's `--auto` can merge a head that is behind the base.
  `enableAutoMerge` (`worker/deno/lib/pr_auto_merge.ts`) now reads strictness
  with `readStrictBasePolicy`
  (`worker/deno/lib/required_branch_checks_4613.ts`), the reader the
  branch-refresh lane already used, so arming and refresh agree. A successful
  read is kept per process per repo and base; a failed read is not. A non-strict
  or unreadable base that is protected, not `milestone/**` and has no merge queue
  takes `directMergePr` with `baseEnforcesRequiredChecks: true`. There the
  pre-merge gate, the `--match-head-commit` pin and the final `behind_target`
  recheck all apply, and GitHub still enforces the required checks. A base known
  to be protected only from a GitHub policy refusal (Issue #1763) keeps native
  `--auto`. A policy refusal on the non-strict route holds the PR.
- **A stale approval over a blocking review** (the owner's
  GRQ-AutoTraderBackTesting#621 case). `directMergePr` now re-reads the reviews
  after the gate on every worker direct merge onto a default branch. While any
  reviewer's latest decisive review is `CHANGES_REQUESTED`, the PR is held as
  `changes_requested`. An approval, fresh or carried over a base sync, does not
  outrank the request. An unreadable, empty or malformed re-read refuses the
  merge. "Latest decisive review per reviewer" is one function,
  `latestDecisiveReviews` (`worker/deno/lib/pr_feedback_supersede.ts`), used by
  PR feedback, the merge-conflict hold, the approval check and this hold.
- `docs/MERGE.md` gives the routing, the paths checked and the residual GitHub
  limitations. It also says the change-request hold covers default-branch
  targets only. `docs/CONFIGURATION.md` lists the new hold among the stall
  watchdog's "merge refused" reasons.

Criteria 2, 3 and 4 stay partial because of residual limitations, two of which
need the repository owner. Criteria 1 and 3 and the owner-comment criterion are
partial because a worker direct merge onto a non-default base (`milestone/**` included)
still reads no reviews. Part of #5693.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head, not the base. On a strict base GitHub
  holds the merge until the head is level, but on a non-strict base nothing
  does. The worker's own final recheck is the only freshness guard there, and it
  lives on the direct-merge path, so that base reuses it. No new gate.
- On an unprotected default branch GitHub computes no blocking review decision,
  so nothing stopped the worker merging over a change request on the exact head.
  The hold uses the "latest decisive review per reviewer" rule PR feedback
  already had, moved into `latestDecisiveReviews`, rather than adding a
  mechanism.

### Essential Design Decisions

- A change request holds the merge whatever commit it was given on, as on
  GitHub: it stands until that reviewer approves later or the review is
  dismissed. The owner's comment names a current-head review; holding on an
  earlier head as well avoids a compare round trip and an unprovable case. The
  fleet reviewer re-reviews every new head, so its stale request clears itself.
- The hold covers default-branch targets only. Direct merges onto other bases,
  `milestone/**` included, read no reviews. Extending it there would add a
  review read to every milestone sub-issue merge and change the existing
  contract test `a non-default base never consults the review policy`. It is
  left out of this PR.
- Fleet logins count for a change request, because a blocking verdict only
  withholds a merge. Fleet approvals still do not count as review. The #621
  request came from `stsoftware-pr-reviewer`.
- An owner's emergency merge stays distinct: it is the owner merging by hand or
  dismissing the review. The worker adds no override and no approval gate.
- When only one of a reviewer's two reviews has a timestamp, their order is
  unknown, so an approval never outranks the other verdict (fail closed). An
  undated change request holds the merge.
- Unknown strictness takes the gated direct merge (the safe direction) for that
  attempt only. It is not memoised: the refresh lane updates only armed PRs on a
  strict base, so a remembered failure would strand a PR that falls behind. `milestone/**` bases stay on
  native `--auto` on purpose (Issue #2623); the rollup is where the combined
  result is validated.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f1707c22d572 — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable (PR #5934 delivered the
  first part; this PR builds on it). That main is merged into
  the branch cleanly.
- `gh pr view 621 --repo stSoftwareAU/GRQ-AutoTraderBackTesting --json reviews`
  was read in this run. It showed `nleck` `APPROVED` at 02:29:20Z on
  `9ebd82e3d6…` and `stsoftware-pr-reviewer` `CHANGES_REQUESTED` at 03:24:09Z on
  `f33ffd6a1f…`, merged by `VibeCoderST` at 03:29:49Z. The repository's default
  branch is `Develop`, and `rules/branches/Develop` answered `[]`. The
  regression test copies that timeline.
- `gh api repos/stSoftwareAU/VibeCoder/rules/branches/main` returns rules from
  two rulesets, the `required_status_checks` one with
  `parameters.strict_required_status_checks_policy: true`. The strictness
  fixtures copy that shape.

## Evidence

Backend change; no UI file touched.

```mermaid
flowchart TD
    A[enableAutoMerge on a base] --> B{Required checks?}
    B -- no --> D[Gated direct merge<br/>outside approval required]
    B -- yes --> M{"milestone/**, merge queue<br/>or policy-inferred (#1763)?"}
    M -- yes --> N["gh pr merge --auto"]
    M -- no --> S{"readStrictBasePolicy<br/>(success memoised)"}
    S -- strict --> N
    S -- "not strict / unreadable" --> G["directMergePr<br/>baseEnforcesRequiredChecks"]
    D --> R{"Gate passes?"}
    G --> R
    R -- yes --> C{"Reviews re-read:<br/>a latest review requests changes?"}
    C -- yes --> H1[Held: changes_requested]
    C -- unreadable --> F[Refused, fail closed]
    C -- no --> V{"Approval covers head?<br/>(approval route only)"}
    V -- no --> H2[Held: default_branch_unapproved]
    V -- yes --> W{"Base recheck"}
    W -- behind --> X[Deferred: behind_target]
    W -- level --> P["gh pr merge --match-head-commit"]
```

Issue numbers cited:

- #5693: Verify exact merge-result freshness across direct, auto-merge and
  milestone delivery paths.
- stSoftwareAU/GRQ-AutoTraderBackTesting#621 is the owner's regression case.
- #1082, #1763, #2416, #2623, #4375 and #4424 are cited from existing code and
  doc text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace direct merge, GitHub auto-merge, milestone rollup,
  sync/repair and retry paths. Verify required quality and review evidence
  corresponds to the proposed merge result against current target; if already
  enforced, document proof and pin regression tests rather than duplicate gates.
  — evidence: `docs/MERGE.md` (Merge-result freshness, Paths checked),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`,
  `worker/deno/tests/merge_result_freshness_5693_test.ts`,
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts` — reviewer:
  partial — reason: review evidence is checked against the current target only
  on default-branch direct merges. Direct merges onto other bases (`release/*`,
  `milestone/**`, sync/repair heads) read no reviews.
- **partial** — On material head/base changes invalidate stale relevant evidence
  and revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/pr_auto_merge.ts`,
  `worker/deno/lib/direct_merge.ts`,
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts::end to end:
  a non-strict default branch with the head behind the base is deferred with no
  merge`
  — reviewer: partial — reason: a base known protected only from a GitHub policy
  refusal (Issue #1763) still arms `--auto` without a strictness read. The
  one-round-trip window before the merge call stays open, because GitHub's merge
  API takes no expected base. A bypass actor also stays open. external: the
  repository owner must make the default branch's required checks strict or use
  a merge queue, and must not make the worker a bypass actor.
- **partial** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` (on main),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`,
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts::GRQ #621: a
  carried-over approval does not outrank the fleet reviewer's change request`
  — reviewer: partial — reason: the five named scenarios have tests, but two
  uncovered paths are documented, not fixed: a base known protected only from a
  GitHub policy refusal (Issue #1763) stays on native `--auto`, which can land a
  head behind the base, and direct merges onto non-default bases read no
  reviews, so a change request does not hold them.
- **partial** — Keep sync-back inexpensive: no full CI for each unchanged sync,
  no redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts::strictness
  is memoised per repo/base: a later answer is not used until the memo is
  reset`
  — reviewer: partial — reason: the cost side and the report are met. Full
  combined-result validation before default delivery does not hold on a default
  branch known protected only from a policy refusal, where native `--auto` can
  land the rollup behind the base. That gap is documented, not fixed.
- **partial** — Owner comment, 20 Dec: stale approval must not permit an
  ordinary worker direct merge after a current-head blocking review, even on an
  unprotected branch; distinguish explicitly authorised owner emergency merges;
  no new approval gate or duplicate mechanism. — evidence:
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts` (the #621
  timeline and its control, non-fleet, approved-later, dismissed, comment-after,
  non-strict and unreadable cases), `docs/MERGE.md` — reviewer: partial —
  reason: direct merges onto non-default bases (`release/*`, `milestone/**`,
  sync/repair, a non-default `Develop`) read no reviews, so a current-head
  change request does not hold them.
- **unrequested** — the hold also counts a change request given on an earlier
  head, not only the current head — reviewer: unrequested — reason: it matches
  GitHub's meaning of a change request and needs no compare call. See Essential
  Design Decisions.
- **unrequested** — the non-strict routing applies to any protected base that is
  not `milestone/**` and has no merge queue, not only the default branch —
  reviewer: unrequested — reason: a non-default protected base with non-strict
  checks has the same behind-head gap. The gate decides there and no reviews are
  read.
- **unrequested** — a GitHub policy refusal on the non-strict route holds the PR
  instead of arming `--auto`, and `policyInferredBases` remembers bases known
  protected only from that refusal — reviewer: unrequested — reason: it follows
  from the non-strict routing; arming `--auto` there would reopen the gap.
- **unrequested** — the "Milestone sync and repair" and "Retry" bullets in
  `docs/MERGE.md` are re-wrapped with no content change — reviewer: unrequested
  — reason: formatting churn from editing the surrounding section.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new precondition must not stop existing tests short: the
  strictness read sent `draft_promotion_resume_5996_test.ts` (from main) down
  the direct-merge path — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reason: fixed in
  this diff (it failed 3 of 46 before the strict stub was added; 46 pass now)
- **violation** — a duplicate `tests/agent_run_credential_5879_test.ts` key in
  the serial-test manifest, left over from the merge — evidence:
  `worker/deno/lib/parallel_unsafe_test_manifest.ts` — reason: fixed in this
  diff (removed; main's entry stands, and the file no longer differs from main)
- **violation** — "how" assertions: the routing tests counted calls to the
  injected `directMergeFn` stub (`h.direct.length`, `direct.length`) and checked
  its `baseEnforcesRequiredChecks` argument — evidence:
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` — reason:
  fixed in this diff (every count and argument assertion and their recording
  arrays are removed. The tests assert the `AutoMergeResult`, the message and
  whether `gh pr merge --auto` was issued, and the end-to-end tests run the real
  `directMergePr`, which refuses a default-branch target unless the option is
  passed)
- **clean** — the reviewer found no remaining violation. Neither 5693 test file
  asserts call counts, call order or arguments of an internal function or mock;
  the remaining call checks are on the `gh` boundary or on logged output. It
  also checked: every test calls a public entry point and asserts exact values
  or messages; KISS/DRY (one `latestDecisiveReviews` serves every latest-review
  read); fail-loud handling (failed strictness reads
  are logged with their cause and take the gated route, an unreadable review
  re-read refuses the merge, a policy refusal on a non-strict base holds the
  PR); no member exists only for a test; Australian English in the added lines.

## Test Plan

Rule owners and their callers:

- Base strictness: `readStrictBasePolicy`
  (`worker/deno/lib/required_branch_checks_4613.ts`). Callers:
  `requestReadyBranchUpdate` (refresh, as before) and `enableAutoMerge`. The
  second reader an earlier revision of this PR added, `isBaseStrict`, is deleted.
- Latest decisive review per reviewer: `latestDecisiveReviews`
  (`worker/deno/lib/pr_feedback_supersede.ts`). Callers:
  `selectOutstandingReviews` (PR feedback and the merge-conflict hold),
  `latestApprovedCommits` and `outstandingChangeRequests` (the direct merge).

Tests:

- `worker/deno/tests/stale_approval_changes_requested_5693_test.ts`: the #621
  timeline and its control; a change request, and separately a dismissal of the
  only approval, landing while the gate runs; empty, non-JSON, non-array and
  malformed review lists refusing the merge on the `baseEnforcesRequiredChecks`
  route; and an undated change request holding on either side of a dated
  approval.
- `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`: the reader
  (second page, classic protection, malformed and failed answers), the routing,
  the memo, and end-to-end runs. One end-to-end run has a non-strict ruleset plus
  strict classic protection and arms native `--auto`. Another test shows a failed
  strictness read is not remembered, so the next scan arms a strict base.
- Red first: before the change-request fixes, the classic-protection, failed-read
  and undated tests failed, and so did seven of the eight malformed-list cases
  (output that is not JSON was already refused). The two mid-gate race tests
  passed at once, so each was checked by putting the early review list back at
  the line it guards: each then failed. Memoising the failed read, ignoring
  classic protection, ignoring later rule pages, dropping the undated rule and
  returning `[]` for a non-array list each failed a test too.
- `worker/deno/tests/merge_block_escalation_test.ts`: `changes_requested`
  classifies as a wait (`await_checks`), like `default_branch_unapproved`.
- Edited fixtures, no assertion removed: `pr_auto_merge_test.ts`,
  `pr_auto_merge_merge_queue_test.ts`, `pr_auto_merge_sync_pr_retarget_test.ts`,
  `default_branch_approval_test.ts`, `milestone_completion_test.ts`,
  `milestone_summary_pr_auto_merge_test.ts`, `security_sweep_1218_test.ts` and
  `draft_promotion_resume_5996_test.ts` (all under `worker/deno/tests/`).
- The test files that reference the changed modules, run locally after merging
  main: 1512 passed, 0 failed. `deno fmt`, `deno lint` and `deno check` are clean
  on the changed files. The full `./quality.sh` was not run on this revision; CI
  runs the wide suite.

Not done: the residual GitHub limitations need the repository owner. No live
GitHub merge was performed. On native `--auto` bases a change request blocks the
merge only where the base requires an approving review; that is documented, not
changed.
