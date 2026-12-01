## Summary

Adds a deterministic, git-only **delivered-fix guard**
(`worker/deno/lib/delivered_fix_guard.ts`). It checks a merged tree against what
the trusted base tip changed since the branch's merge base: the fixes the base
delivered since the branch or issue was reviewed, whatever their labels are now.
A merge that puts back a value a delivered fix removed (in a line tied to that
fix), keeps a stale test expectation, or deletes or reverts a line the fix added
is reported with the file, the line and up to three delivering commits. A git failure is
`unverified`, never a pass.

The guard runs at the existing merge seams:

- **Milestone sync:** the clean and resolved merges in
  `syncMilestoneBranchWithDefault`, using the existing gate-repair rung.
- **PR conflict resolution:** `verifyMergeBeforePush`, against the base commit
  read when the merge was made.
- **PR raise and pre-push repair merges:** `mergeOntoBase`.
- **Work-start, branch-update and pre-merge syncs:** `mergeBaseIntoBranch`.
- **One-pass agent merge:** after the pass, in `runDeclinedRebasePass`.

Repair prompts now state that the base's delivered behaviour is the approved
intent. No proactive scan runs when a fix lands on the default branch, so this
is Part of #5691.

### Review findings addressed (PR review of b30d79e4)

- **The pre-push guard is pinned to the merged base commit.**
  `processMergeConflict` reads `origin/<base>` once, before it merges, and
  passes it to `verifyMergeBeforePush` as `mergedBaseSha`; the guard compares
  with that commit on every round, so a fetch in the shared clone cannot turn
  newer base commits into "dropped" fixes —
  `tests/merge_fast_checks_delivered_fix_5691_test.ts::verifyMergeBeforePush: the guard reads the base commit that was merged, not origin/<base> after it moves (Issue #5691)`.
- **A value match needs a tie to the fix.** A re-added obsolete number is a
  finding only in the fix's own file, a file naming the fix file's stem, or a
  line sharing an identifier with the fix's removed line (keywords and
  `assert`/`expect` calls excluded). An untied match is an `obsolete-value`
  overlap (affected, revalidated by the milestone sync's existing gate), not a
  finding —
  `tests/delivered_fix_guard_5691_test.ts::an unrelated file carrying the obsolete number is clear, and the branch is only reported as affected`
  and `::an unrelated test that shares only an assertion call and the number is clear`.
  The replay fixture is now a consumer that imports the cap, as the issue
  describes.
- **No claimed hold.** The hand-off comment, `docs/MERGE.md`,
  `docs/INTERNALS.md` and `docs/workflows/milestones.md` no longer say the
  pre-merge gate holds a PR the guard left behind: `behind_target` maps to
  GitHub's server-side `update-branch` refresh, which merges the base without
  the guard. Making that refresh honour the guard is not in this PR (see the
  acceptance criteria below).
- **A conflicted milestone sync is driven through the guarded resolution
  gate.** `tests/milestone_sync_delivered_fix_5691_test.ts::… a conflict resolution that restores the obsolete cap is refused …`
  and `::… a conflict resolution that keeps the delivered cap is pushed …`;
  removing the guard from `runResolutionGate` fails the first.

### Verifier findings addressed (pre-PR)

- **Drops are decided by position.** `drops-delivered-line` now compares the
  base-tip line numbers the fix added (the `+c` side of merge-base..tip) with
  the tip line numbers the result removes (the `-a` side of tip..result), so
  deleting an unrelated copy of a common line is `clear` —
  `tests/delivered_fix_guard_5691_test.ts::a branch deleting its own copy of a line the fix also added elsewhere is clear`.
  The pure-deletion and restore tests stay green.
- **Obsolete values exclude anything the base tip still carries.** A value is
  obsolete only if no delivered file's tip contains it, so a constant the base
  moved between files is not owned —
  `tests/delivered_fix_guard_5691_test.ts::a value the base moved to another file is not obsolete, so a branch using it is clear`.
- **No dependence on an unquoted `diff --git` header.** Changed paths are listed
  with `--name-only -z` and each path is diffed separately, so a path git
  C-quotes (`"`, backslash, control characters) reaches a verdict —
  `tests/delivered_fix_guard_5691_test.ts::a path git C-quotes reaches a verdict`.

## Spec

### Intent and Rationale

- Ancestry and green CI cannot show that a delivered fix survived a textually
  clean merge. The guard compares the merged result with the base's own diff
  since the merge base. That comparison is cheap, git-only and deterministic,
  and it needs no CI run per sync.
- The guard reuses the existing sync and repair paths: the milestone
  gate-repair rung, the conflict ladder's repair rounds and the one-pass agent
  merge. It adds no approval gate, and no hold: a feature PR whose base merge
  the guard undid can still be refreshed server-side by GitHub's
  `update-branch`, which the guard does not see.

### Essential Design Decisions

- **The base tip is the trusted current behaviour.** A later approved change on
  the base that restores a value supersedes the earlier fix, because the tip no
  longer removes that value. Neither the branch's priority nor its commit dates
  authorise reverting a delivered fix (test:
  `a priority subject and a later author date do not authorise restoring a delivered fix`).
- **Affected branches are found at their next sync point, not when the fix is
  delivered.** Each existing merge seam runs the guard over every fix delivered
  since that branch's merge base. That includes fixes delivered after the branch
  was reviewed, whatever their labels. No scan runs over the fleet when a fix
  lands.
- **Value findings need a tie to the fix.** A removed number of three or more
  digits that the result re-adds is reported only where the line is tied to the
  fix (same file, a file naming the fix's file, or a shared identifier). An
  untied match marks the branch as affected instead, so independent work is not
  refused for a coincidental number. Lines are judged
  per hunk: a rewrite of a delivered line into new code is a reconciliation and
  is not reported. That rule fixed a false positive on a genuine both-sides
  conflict resolution (`git_pull_conflict_test.ts`, Issue #2006 case).
- **On the clean-merge seams, a regressing merge, or one the guard cannot check,
  is undone with `git reset --keep <pre-merge sha>`.** The only state discarded
  is the merge commit just made, which stays in the reflog. `--keep` refuses
  rather than overwrite uncommitted work. The sha must be a full 40-hex sha
  before any reset runs.

### Undiscoverable Facts

- Two earlier attempts were parked at the host-disk floor. This run continued
  from their checkpoint commits.

## Evidence

Backend only. Every test below runs real git in temporary repositories, built
with the shared fixture `worker/deno/tests/support/delivered_fix_fixture.ts`.

```mermaid
flowchart TD
    M["merge of the base<br/>(clean or resolved)"] --> G{"checkDeliveredFixes<br/>vs base tip since merge base"}
    G -- clear --> K["keep merge<br/>(milestone sync: overlapping branch revalidated)"]
    G -- regressed --> R{"which seam?"}
    G -- unverified --> U["fail closed:<br/>undo / defer / check-could-not-run"]
    R -- "milestone sync / conflict ladder" --> P["existing repair round<br/>(prompt: delivered behaviour is the approved intent)"]
    R -- "mergeOntoBase at PR raise" --> D["undo, decline with evidence<br/>→ one-pass agent merge, then re-checked"]
    R -- "mergeBaseIntoBranch / pre-push" --> H["undo, not pushed<br/>(no hold: GitHub's update-branch is unguarded)"]
```

Issue numbers the diff cites: #5691: Protect delivered fixes from semantic
regressions in older PRs and milestone rollups; #1965 (already cited by the
gate-repair section it extends).

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered since branch/issue review even if labels have changed. Independent
  work continues. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an independent branch is clear with no overlaps`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts::mergeOntoBase keeps a merge of an independent feature, and the feature survives`
  — reviewer: partial — reason: affected branches are found at their next sync
  point, not when the fix is delivered. Only the milestone sync revalidates an
  affected but clear branch with the resolution gate. A coincidental number
  tied to a fix by a shared identifier or an import can still be reported.
- **partial** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an approved replacement on the base supersedes the earlier fix`,
  `::a priority subject and a later author date do not authorise restoring a delivered fix`,
  `worker/deno/lib/delivered_fix_guard.ts::DELIVERED_FIX_REPAIR_RULE` —
  reviewer: partial — reason: the comparison covers numeric values plus
  same-file deleted or reverted lines. A non-numeric behaviour restored through
  another file is not detected, and the fleet review path is unchanged.
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green. — evidence:
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_gate_repair_prompt_test.ts::merge conflict prompt - a delivered-fix guard repair makes the base's delivered behaviour the approved intent (Issue #5691)`
  — reviewer: partial — reason: a CI-fix agent on a branch already level with
  its base is not checked, because the guard runs only around a merge of the
  base. No test drives the milestone-to-default rollup direction.
- **partial** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a stale milestone after a delivered cap restores the obsolete value and its test`,
  `::a clean merge restoring the obsolete value through another file that depends on the fix is regressed`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts::runDeclinedRebasePass resolves when the agent reconciles the stale file to the delivered cap, and runs the guard`
  — reviewer: partial — reason: revalidation is asserted with stub gates only,
  with no end-to-end parity run, and there is no rollup assertion. The second
  fixture is detected by the new guard when the file is tied to the fix; an
  untied copy is only marked affected and left to the existing gate.
- **partial** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a reconciliation that rewrites a delivered line into new code is clear`,
  `worker/deno/lib/delivered_fix_guard.ts::undoMergeThatRegressesDeliveredFixes`
  — reviewer: partial — reason: on `mergeBaseIntoBranch`, the evidence reaches
  only the log and error, not the PR, and nothing holds the PR: GitHub's
  server-side `update-branch` refresh of a behind PR can make the same merge
  without the guard. A fail-closed `unverified` result blocks without a
  finding.
- **unrequested** — Fail-closed `unverified` handling (undo, defer, or
  check-could-not-run) and a refusal to merge when the branch tip cannot be read
  — reviewer: unrequested — reason: the guard and the undo both need the
  pre-merge sha, and under the fail-loud standard a check that could not run is
  never reported as a pass.
- **unrequested** — A new hand-off comment variant in
  `buildBranchConflictComment` — reviewer: unrequested — reason: the old closing
  line ("the merge-conflict ladder owns this PR … No action is needed") is false
  for a delivered-fix hand-off, which GitHub sees as no conflict.
- **unrequested** — A pre-push repair merge that the guard refuses now pushes
  the fix without the base merged in — reviewer: unrequested — reason: this is
  the existing conflict behaviour of `mergeBaseBeforePush`, reused so a
  regressing merge is never pushed.
- **unrequested** — Prose, lockfiles and `docs/` are exempt from the guard —
  reviewer: unrequested — reason: these files carry no executable behaviour, and
  their numbers would only produce false positives.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — doc comments said `verifyMergeBeforePush` uses
  `withDeliveredFixGuard` — evidence:
  `worker/deno/lib/delivered_fix_guard.ts:27` — reason: fixed in this diff
- **violation** — INTERNALS described `drops-delivered-line` and the tip check
  more simply than the code — evidence: `docs/INTERNALS.md:3577` — reason: fixed
  in this diff
- **violation** — the decline-detail sniff retyped the guard name and no test
  reached it — evidence: `worker/deno/lib/branch_conflict_pass.ts:149` — reason:
  fixed in this diff (derived from `DELIVERED_FIX_GUARD_COMMAND`; three hand-off
  comment tests added)
- **violation** — the undo-failure outcomes and the `mergeBaseIntoBranch`
  unread-tip refusal had no test — evidence:
  `worker/deno/lib/delivered_fix_guard.ts:764` — reason: fixed in this diff for
  the undo outcomes (invalid sha, refused reset). The `mergeBaseIntoBranch`
  unread-tip refusal is still untested, because the function is not exported and
  an unborn HEAD fails earlier in its callers.
- **violation** — the production default of the guard in `verifyMergeBeforePush`
  is reached only by fakes — evidence:
  `worker/deno/lib/merge_fast_checks.ts:686` — reason: fixed in this diff —
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts::verifyMergeBeforePush: the default delivered-fix guard reads the real merged tree and spends a repair round on a restored cap (Issue #5691)`
  runs the production default guard on a real merged repo
- **violation** — revalidation-skipped tests proved it only by a call count —
  evidence: `worker/deno/tests/delivered_fix_guard_5691_test.ts:593` — reason:
  fixed in this diff (the revalidate stub now fails, and the test asserts the
  passing verdict)
- **violation** — PR summary absent at head — evidence:
  `docs/archive/pr-summaries/pr-summary-5691.md` — reason: fixed in this diff
- **clean** — Australian English; one owner for the repair rule
  (`DELIVERED_FIX_REPAIR_RULE`, used by both prompts); fail-loud `unverified`
  with git's first stderr line; temporary directories and host-shielded git in
  tests; no shallow-history assumption; no named-but-absent test; no edited
  expectation in an existing test (fixture-only edits).

## Test Plan

- New: `worker/deno/tests/delivered_fix_guard_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`, with the
  shared fixture `worker/deno/tests/support/delivered_fix_fixture.ts`. They
  cover the 30,840 → 2,200 cap, a clean merge that restores the obsolete value
  through another file tied to the fix, an untied coincidental number, a
  conflicted milestone sync, a base ref that moves after the merge, an
  independent branch, an approved replacement, priority
  and date not authorising an override, a reconciliation versus a deletion or
  restore, good and bad agent repairs, fail-closed outcomes, and undo failures.
- Existing tests edited (fixtures only; no assertion changed or removed):
  - `branch_conflict_pass_test.ts` and `merge_fast_checks_test.ts` pass a
    `clear` guard stub.
  - `completion_phase_branch_conflict_test.ts`,
    `completion_phase_last_currency_test.ts` and
    `merge_conflict_intent_processor_test.ts` have their fake git answer
    `merge-base` with a sha, so the guard finds nothing delivered and each test
    still reaches the logic it asserts.
  - `merge_fast_checks_access_4697_test.ts` passes a `clear` stub to the
    existing seam.
  - `merge_fast_checks_test.ts` and `merge_fast_checks_access_4697_test.ts`
    pass the new required `mergedBaseSha` option.
  - `merge_conflict_intent_processor_test.ts`'s fake git also answers
    `rev-parse origin/<base>` with a sha, which the processor now reads
    before it merges.
  - `pr_merge_conflict_processor_test.ts` records `mergedBaseSha` in its
    verifier capture, and the clean-merge test also asserts it is the
    `origin/<base>` sha (a stronger assertion; none removed).
  - `milestone_gate_repair_prompt_test.ts` gains one test.
- Existing rules checked for the new prompt rule: the gate-repair "both sides
  survive" step (`worker/deno/lib/prompt_builder.ts`) and the rebase-pass rule
  "Keep both sides' intent" (`worker/deno/lib/branch_conflict_pass.ts`). They
  agree: the delivered behaviour is the base side's intent. I applied the rule
  to this diff and found nothing contradicting it.
- Review fix (this head): targeted `deno check`, `deno lint`, `deno fmt
  --check` and `deno test` of the changed and affected test files, and
  `markdownlint-cli2` on the changed Markdown; the full gate was not re-run.
- `./quality.sh < /dev/null` on 4fded6d25:
  `Result: PASSED (with skipped checks)` (config integration and checkov skipped
  as unavailable). The later commit adds only the summary and one test in
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`; that file
  passed on its own (`5 passed | 0 failed`) after fmt and lint, and the full
  gate was not re-run for it. The first run on e616577d8 failed on fixture
  fallout, the lib-sweep ledger and two INTERNALS anchors, all fixed in
  4fded6d25.
- Not checked: no live fleet run, and no test of the milestone-to-default rollup
  direction.
