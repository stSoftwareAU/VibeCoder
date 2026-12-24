# PR Summary — Issue #5693

## Summary

PRs #5934 and #6089 (already on main) made the gated direct merge recheck its
base, tied approvals to the gated head and stopped native `--auto` on a base
whose required checks are not strict. This PR closes the paths that were still
open. Closes #5693

- **A standing change request holds every worker direct merge**, whatever the
  base (`worker/deno/lib/direct_merge.ts`). It covered default branches only.
- **A base known protected only from a GitHub policy refusal** (Issue #1763) now
  routes like any other protected base in `enableAutoMerge`
  (`worker/deno/lib/pr_auto_merge.ts`). It no longer arms native `--auto` unless
  it is strict, queued or `milestone/**`.
- **A PR whose base cannot be read is held** rather than armed blind.
- **A fleet arming already in place is removed** (`disarmStaleArming`) wherever
  the routing would take the gated merge. GitHub carries an arming across a
  retarget, and the sweeps left it there. The live sweep and the command leave
  a `needs-human` PR alone (Issue #6122, on main).
- **Strictness and the merge queue are asked whatever rules are visible.** The
  rules endpoint does not show classic protection, so a base whose strict checks
  are there, or whose only visible rule is a merge queue, now arms native
  `--auto` and keeps its arming. Strict classic protection that names no check
  does not count (`worker/deno/lib/required_branch_checks_4613.ts`).
- **The reviewer's Dependabot upkeep** calls `enableAutoMerge` instead of a
  blind `gh pr merge --auto`, and its merge messages are now redacted.
- `docs/MERGE.md` lists the paths checked and the limits that remain.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head, not the base. Where GitHub does not
  require an up-to-date head, the worker's own final recheck is the only
  freshness guard, so those paths now go through it.
- No gate was added: each path reuses `enableAutoMerge` and `directMergePr`.

### Essential Design Decisions

- Issue #1763's "auto-merge armed instead" outcome is narrowed to bases known to
  be strict, queued or `milestone/**`. A PR GitHub reports `BLOCKED` is still
  not attempted again. An inferred default branch still needs the outside
  approval of Issue #1082, because a refusal does not prove required checks
  exist.
- A base that cannot be shown strict or queued loses a fleet arming. The next
  scan re-reads the base and re-arms a strict one, while a stale merge cannot be
  undone.
- Only a fleet-made arming is removed. A person's, or a consuming repository
  workflow's, is that owner's decision and stays.
- An owner's emergency merge stays distinct: merging by hand or dismissing the
  review. The worker has no override.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@a8e0e236a181 — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable (PRs #5934 and #6089
  delivered the earlier parts).
- `gh` 2.108.0 prints "the base branch policy prohibits the merge" when
  `mergeStateStatus` is `BLOCKED` (`pkg/cmd/pr/merge/merge.go`,
  `blockedReason`), which is why that state is read first.
- The fleet writes its `milestone/**` rulesets as not strict
  (`buildMilestoneRulesetBody`, Issue #2623), so the comment the worker posts on
  a child of a behind milestone no longer says the ruleset waits.

## Evidence

Backend change; no UI file touched.

```mermaid
flowchart TD
    A[Open PR on a base] --> U{Base name readable?}
    U -- no --> H0[Held: base-unreadable]
    U -- yes --> M{"Known strict (rules or classic), merge queue,<br/>or milestone/** with checks?"}
    M -- yes --> N["gh pr merge --auto"]
    M -- "no / unreadable" --> Z["Fleet arming removed, if any"]
    Z --> R{"Gate: green, settled, level?"}
    R -- no --> X[Deferred]
    R -- yes --> C{Change request standing?}
    C -- yes --> H1[Held: changes_requested]
    C -- unreadable --> F[Refused, fail closed]
    C -- no --> W{Base recheck}
    W -- behind --> X
    W -- level --> P["gh pr merge --match-head-commit"]
```

Issue numbers cited:

- #5693: Verify exact merge-result freshness across direct, auto-merge and
  milestone delivery paths.
- #1082, #1763, #2623 and #4375 are cited from existing code and doc text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace direct merge, GitHub auto-merge, milestone rollup, sync/repair
  and retry paths. Verify required quality and review evidence corresponds to
  the proposed merge result against current target; if already enforced,
  document proof and pin regression tests rather than duplicate gates. —
  evidence: `docs/MERGE.md` (Merge-result freshness),
  `worker/deno/tests/merge_result_freshness_5693_test.ts`,
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts` — reviewer: met
- **met** — On material head/base changes invalidate stale relevant evidence and
  revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/direct_merge.ts`,
  `worker/deno/lib/pr_auto_merge.ts`,
  `worker/deno/tests/stale_arming_5693_test.ts` (strict classic protection and
  queue-only bases included) — reviewer: met
- **met** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts`,
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` — reviewer:
  met
- **met** — Keep sync-back inexpensive: no full CI for each unchanged sync, no
  redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations) —
  reviewer: met
- **met** — Owner comment, 20 Dec: stale approval must not permit an ordinary
  worker direct merge after a current-head blocking review, even on an
  unprotected branch; distinguish explicitly authorised owner emergency merges;
  no new approval gate or duplicate mechanism. — evidence:
  `worker/deno/tests/stale_approval_changes_requested_5693_test.ts` — reviewer:
  met
- **unrequested** — `worker/deno/lib/workflow_scan_common.ts` imports the YAML
  parser by its full `jsr:` specifier — reviewer: unrequested — reason: the
  reviewer's gate now loads the merge routing outside the worker's import map,
  and failed to start without it
- **unrequested** — the Dependabot dry-run line reads "would arm or merge" —
  reviewer: unrequested — reason: the old line claimed an arming the new routing
  may not make

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Secret Redaction, Every Outbound Sink: new log lines printed
  `gh` error text unredacted — evidence:
  `.claude/skills/review-fleet-prs/scripts/gate.ts`,
  `.claude/skills/review-fleet-prs/scripts/dependabot.ts` — reason: fixed in
  this diff
- **violation** — doc assertions must match the head code: approval and arming
  sentences ignored the gated merge — evidence: `DESIGN-PRINCIPLES.md`,
  `docs/MERGE.md` — reason: fixed in this diff
- **violation** — A Code Change Owes a Docs Change: leftover "stays armed",
  "level" and "per cycle" statements — evidence:
  `docs/workflows/pr-feedback.md`, `docs/INTERNALS.md`,
  `worker/deno/lib/pr_maintenance.ts`, `worker/deno/lib/pr_auto_merge.ts` —
  reason: fixed in this diff
- **violation** — a test citation was not repository-relative — evidence:
  `worker/deno/tests/auto_merge_sweep_keeps_armed_test.ts` — reason: fixed in
  this diff
- **clean** — merge logic, head pin, fleet-only disarm, failure memory, dummy
  and "how" tests, one owner per rule, test-only members, edited expectations,
  refusal tests, call-site coverage, Australian English, log levels and temp
  directories. The fixes to the entries above came after this review and were
  not reviewed again, nor was the later queue and strictness fix.

## Test Plan

Rule owners and their callers:

- Merge routing: `enableAutoMerge`. Moved to it: the reviewer's Dependabot
  upkeep (`landDependabotPr`). Already on it: the live sweep, the
  `ensure-auto-merge-on-open-prs` command and the PR-raising paths. The two
  raise-time `--auto` calls on `milestone/**` (`milestone_sync_pr.ts`,
  `milestone_fix_pr.ts`) stay as they were and are listed in `docs/MERGE.md`.
- Whether a base needs the gated merge: `needsGatedMerge`, used by the routing
  and by `disarmStaleArming`. The live sweep, the command and the reviewer's
  gate call the latter.
- Change-request hold: `outstandingChangeRequests`, read in `directMergePr` for
  every base.

Guards kept on the Dependabot path: once-per-head updates, failure memory for a
failed merge or arming call, and the reviewer's approval at the head. Holds and
unreadable answers are read again next pass and never enter failure memory.

Tests:

- `worker/deno/tests/stale_arming_5693_test.ts` (new): whose arming is removed
  and on which bases, unreadable answers, and re-arming on the next scan,
  through the command's sweep and the worker's live sweep, including a
  `needs-human` PR that stays armed on a non-strict base.
- `worker/deno/tests/pr_maintenance_command_5693_test.ts` (new): the real
  command reports an unreadable base as skipped, not failed.
- `worker/deno/tests/stale_approval_changes_requested_5693_test.ts`: the hold on
  `milestone/x` and `release/1`.
- `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`: the
  policy-inferred route end to end, and a base strict in classic protection
  only, level and behind, with and without a named check.
- `worker/deno/tests/pr_auto_merge_merge_queue_test.ts`: a base whose only
  visible rule is a merge queue is armed.
- `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: arming, direct merge,
  behind, held, unreadable and refused outcomes, and redaction; a queue-only and
  a classic-strict base arm and keep an arming, and an approved behind PR on a
  classic-strict base is armed, then refreshed.
- `worker/deno/tests/pr_auto_merge_test.ts`,
  `worker/deno/tests/pr_maintenance_test.ts` and
  `worker/deno/tests/merge_block_escalation_test.ts`: the unreadable base, one
  protection answer per call, and the change-request wording.
- The new behaviours were first seen failing on the code without them. The live
  sweep's first red run stopped at the behind PR, so its change-request variant
  was not seen red.

Edited expectations:

- `worker/deno/tests/pr_auto_merge_test.ts`, the Issue #1763 test: a PR on a
  policy-inferred base was `Enabled`. It is now `Deferred`, then
  `MergedDirectly` once GitHub reports it `CLEAN`. Arming is still covered for a
  strict and a `milestone/**` base. Its lookup and call counts are removed as
  "how" assertions.
- Three tests pinned a refused direct merge before arming, on a base already
  known to be strict or queued; that refused call no longer happens. The one in
  `merge_result_freshness_nonstrict_5693_test.ts` now asserts arming with no
  direct merge. Those in `pr_auto_merge_test.ts` and
  `pr_auto_merge_merge_queue_test.ts` keep their assertions, reached through a
  first strictness or queue read that fails.
- `worker/deno/tests/default_branch_approval_test.ts`: "a non-default base never
  consults the review policy" is now "a non-default base needs no approval". The
  zero-review-reads count contradicts the owner's comment; the merge assertion
  stays.
- `worker/deno/tests/stale_approval_changes_requested_5693_test.ts`: "re-read
  after the gate" is now "read after the gate", following the message.
- `worker/deno/tests/review_fleet_prs_upkeep_failure_2891_test.ts`: the failure
  line carries `enableAutoMerge`'s wording and still asserts the cause.
- `worker/deno/tests/stale_arming_5693_test.ts`: after merging main, its fake
  `gh pr list` answers `labels`, which the live sweep's listing now requires
  (Issue #6122). No assertion changed.
- Fixture-only edits, no assertion changed: eight tests in
  `pr_auto_merge_test.ts` declare a readable strict base;
  `auto_merge_sweep_keeps_armed_test.ts` keeps the new arming read out of its
  scripted answers; and `direct_merge_test.ts`,
  `merge_gate_fail_closed_test.ts`, `merge_head_pin_test.ts`,
  `merge_method_arming_test.ts`, `merge_result_freshness_5693_test.ts`,
  `milestone_merge_behaviour_test.ts`, `milestone_route_restore_test.ts` and
  `sync_points_test.ts` (all under `worker/deno/tests/`) answer the review read
  with an empty list.

Checks:

- After the last full gate run, the queue and strictness fix was added. For it,
  the affected suites were run, not the whole gate: about 1,430 tests passed and
  one failed. The failure, "a protected not-ahead child opens a rollup on the
  scan after auto-merge lands" in
  `worker/deno/tests/milestone_route_restore_test.ts`, fails the same way on an
  export of main and is not touched here. The new cases were seen failing on the
  code without the fix.
- Before that fix, `./quality.sh` **failed on one test**: 40475 passed, 1
  failed. The failure is `worker/deno/tests/credential_isolation_5849_test.ts`,
  a live check that gets `PermissionDenied` on
  `lstat '/home/vibe/.vibe-coder/credentials/gh'` in this container. It fails
  the same way on an export of main@a8e0e236a181, and this PR does not touch it.
- That failure stops the gate before its serial tests, so they were run
  separately with `deno task test:unit --serial-only`: 1020 passed, 0 failed.
- The gate's other checks passed, except `config integration` and `checkov`,
  which were skipped because their inputs are not in this container. The 44
  integration suites are outside this gate.

Residual limits, in `docs/MERGE.md` unless marked:

- GitHub's merge API takes no expected base, so one round trip stays open on a
  gated merge. A bypass actor is not held by branch protection.
- An arming made outside the fleet stays on a non-strict base.
- A `needs-human` PR that is already armed stays armed, so on a non-strict base
  GitHub can still land it behind (Issue #6122).
- `milestone/**` children can land behind their branch; the rollup validates the
  combined result (Issue #2623).
- On bases that use native `--auto` the worker reads no reviews; GitHub decides
  there.
- Owner step: strict required checks or a merge queue on each default branch
  close the first three, apart from bypass actors.
- Not in the doc: the reviewer's `--watch` mode keeps its base answers for the
  life of the process.

Found and filed separately: #6122, the live sweep's `needs-human` skip never
fired because its listing carried no labels. It is fixed on main and merged into
this branch.

Not done: no live GitHub merge was performed.
