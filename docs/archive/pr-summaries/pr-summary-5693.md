# PR Summary — Issue #5693

## Summary

PR #5934 (already on main) made the gated direct merge recheck the base just
before merging and tie the approval to the gated head. This PR closes two
delivery gaps that remained.

- **Non-strict default branches.** On a base whose required checks are not
  strict, GitHub's `--auto` can merge a head that is behind the base.
  `enableAutoMerge` (`worker/deno/lib/pr_auto_merge.ts`) now reads strictness
  with `isBaseStrict`, once per process per repo and base. A non-strict or
  unreadable base that is protected, not `milestone/**` and has no merge queue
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
  outrank the request. An unreadable re-read refuses the merge.
- `docs/MERGE.md` gives the routing, the paths checked and the residual GitHub
  limitations. It also says the change-request hold covers default-branch
  targets only. `docs/CONFIGURATION.md` lists the new hold among the stall
  watchdog's "merge refused" reasons.

Criteria 2 and 4 stay partial because of residual limitations, two of which need
the repository owner. Criterion 1 and the owner-comment criterion are partial
because a worker direct merge onto a non-default base (`milestone/**` included)
still reads no reviews. Part of #5693.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head, not the base. On a strict base GitHub
  holds the merge until the head is level, but on a non-strict base nothing
  does. The worker's own final recheck is the only freshness guard there, and it
  lives on the direct-merge path, so that base reuses it. No new gate.
- On an unprotected default branch GitHub computes no blocking review decision,
  so nothing stopped the worker merging over a change request on the exact head.
  The hold reuses the existing "latest verdict per reviewer" rule
  (`latestVerdicts` in `worker/deno/lib/default_branch_approval.ts`) rather than
  adding a mechanism.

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
- Unknown strictness takes the gated direct merge (the safe direction). It is
  memoised for the process, like base protection. `milestone/**` bases stay on
  native `--auto` on purpose (Issue #2623); the rollup is where the combined
  result is validated.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@c1d35b968624 — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable (PR #5934 delivered the
  first part; this PR builds on it). The branch merges main@c1d35b968624
  cleanly; since the last merge main changed none of the merge modules this PR
  edits (only `docs/CONFIGURATION.md` elsewhere in the file).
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
    M -- no --> S{"isBaseStrict<br/>(memoised)"}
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
- **met** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` (on main),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`,
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts::GRQ #621: a
  carried-over approval does not outrank the fleet reviewer's change request`
  — reviewer: met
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
  change request does not hold them. The reviewer also found that
  `latestVerdicts` / `outstandingChangeRequests` repeat the latest-review rule
  in `selectOutstandingReviews` (`worker/deno/lib/pr_feedback_supersede.ts`).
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
  or messages; KISS/DRY (one `latestVerdicts` helper serves both approval and
  change-request reads); fail-loud handling (unknown or failed strictness reads
  are logged with their cause and take the gated route, an unreadable review
  re-read refuses the merge, a policy refusal on a non-strict base holds the
  PR); no member exists only for a test; Australian English in the added lines.

## Test Plan

- New: `worker/deno/tests/stale_approval_changes_requested_5693_test.ts` (13
  tests). The #621 timeline test failed against the unwired `directMergePr`
  (actual `merged: true`, expected `blocked: "changes_requested"`) and passes
  now. Its control (same history, no change request) merges pinned to the head,
  so the carry-over path is reached.
- New: `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` covers
  the `isBaseStrict` outcomes, the routing, the memo,
  `baseEnforcesRequiredChecks` and two end-to-end runs through the production
  readers and gate. Its fakes answer the post-gate review read with `[]`. Its
  routing tests assert only outcomes: the `AutoMergeResult`, the message, and
  whether `gh pr merge --auto` was issued. They do not count calls to the
  injected `directMergeFn` or check its arguments.
- Edited: `worker/deno/tests/merge_block_escalation_test.ts` adds a test that
  `changes_requested` classifies as a wait (`await_checks`), like
  `default_branch_unapproved`.
- Edited fixtures, no assertion removed: `pr_auto_merge_test.ts` (31
  `isBaseStrictFn` stubs; the #1763 test's stub answers `false` as production
  would), `pr_auto_merge_merge_queue_test.ts`,
  `pr_auto_merge_sync_pr_retarget_test.ts`, `default_branch_approval_test.ts`,
  `milestone_completion_test.ts`, `milestone_summary_pr_auto_merge_test.ts`,
  `security_sweep_1218_test.ts` and `draft_promotion_resume_5996_test.ts` (all
  under `worker/deno/tests/`).
- After the routing tests dropped their `directMergeFn` call-count and argument
  assertions: `deno test` on
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`, 21 passed,
  0 failed; `deno fmt`, `deno lint` and `deno check` clean on that file.
- On the head after merging main@c1d35b968624: `deno task test:unit` over the 78
  test files that reference the changed merge modules: 1757 passed, 0 failed.
- `./quality.sh` on that head: Result FAILED, on the deno tests stage only.
  Every other stage passed (type check, lint, fmt, completeness, chokepoints,
  markdownlint, mermaid, semgrep, gitleaks, release-tag ruleset). The parallel
  pass ran 40260 passed, 1 failed, 8 ignored. The one failure is
  `worker/deno/tests/credential_isolation_5849_test.ts` "Issue #5849 (live,
  optional)…" with
  `PermissionDenied … lstat
  '/home/vibe/.vibe-coder/credentials/gh'`. That
  live probe runs only inside an agent container, this diff does not touch it,
  and it is tracked in open #6082. Because of it the gate skipped its serial
  pass, so the 47 `PARALLEL_UNSAFE_TEST_FILES` were run directly with
  `deno task test:unit`: 1020 passed, 0 failed, 2 ignored.

Not done: the residual GitHub limitations need the repository owner. No live
GitHub merge was performed. The full gate is red on the #6082 live probe alone
(above). Required CI on the pull request has not run yet. On native `--auto`
bases a change request blocks the merge only where the base requires an
approving review; that is documented, not changed.
