## Summary

Adds a deterministic, git-only **delivered-fix guard**
(`worker/deno/lib/delivered_fix_guard.ts`). It checks a merged tree against what
the trusted base tip changed since the branch's merge base: the fixes the base
delivered since the branch or issue was reviewed, whatever their labels are now.
A merge that puts back a value a delivered fix removed, keeps a stale test
expectation, or deletes or reverts a line the fix added is reported with the
file, the line and up to three delivering commits. A git failure is
`unverified`, never a pass.

The guard runs at the existing merge seams:

- **Milestone sync:** the clean and resolved merges in
  `syncMilestoneBranchWithDefault`, which is also how a milestone rollup is
  brought level with the default branch. It uses the existing gate-repair rung.
- **PR conflict resolution:** `verifyMergeBeforePush`.
- **PR raise and pre-push repair merges:** `mergeOntoBase`.
- **Work-start, branch-update and feature-PR pre-merge syncs:**
  `mergeBaseIntoBranch`, reached through `syncFeatureBranchWithDefault`,
  `updatePrBranch` and `ensurePrMergeable`.
- **One-pass agent merge:** after the pass, in `runDeclinedRebasePass`.

Repair prompts now state that the base's delivered behaviour is the approved
intent. No scan runs when a fix lands on the default branch, so this is Part of
#5691.

## Spec

### Intent and Rationale

- Ancestry and green CI cannot show that a delivered fix survived a textually
  clean merge. The guard compares the merged result with the base's own diff
  since the merge base. That comparison is cheap, git-only and deterministic, so
  no sync-back needs a CI run.
- The guard reuses the existing sync and repair paths: the milestone gate-repair
  rung, the conflict ladder's repair rounds and the one-pass agent merge. It
  adds no approval gate. It guards the worker's own merges only: the GitHub-side
  `update-branch` refresh (the branch-update loop and the `behind_target`
  escalation) merges the base without it, so nothing holds a flagged PR behind.

### Essential Design Decisions

- **The base tip is the trusted current behaviour.** A later approved change on
  the base that restores a value supersedes the earlier fix, because the tip no
  longer removes that value. Neither the branch's priority nor its commit dates
  authorise reverting a delivered fix (test:
  `a priority subject and a later author date do not authorise restoring a delivered fix`).
  Consequently, a replacement is "explicitly authorised" only once it is on the
  base. A branch that carries one that is not yet on the base is reported until
  it lands there.
- **Affected branches are found at their next sync point, not when the fix is
  delivered.** Each existing merge seam runs the guard over every fix the base
  delivered since that branch's merge base. That includes fixes delivered after
  the branch was reviewed, whatever their labels. No scan over the fleet runs
  when a fix lands.
- **Value findings are contract matches, not bare value matches.** A value the
  fix removed from code (never from a comment only) is reported when the result
  re-adds it and either the value is distinctive (five or more digits, four of
  them significant, such as 30,840) or the adding line is in the fix's own file,
  restates a line the fix removed, or binds the value to an identifier the
  removed line carried (a generic member name such as `status` or `code` does
  not count). A short or round value such as an HTTP 502 in an unrelated test is
  therefore not reported (test:
  `an unrelated test carrying a short value the fix removed is clear`). A
  delivered line is reported as dropped only when the result carries fewer
  copies of it than the branch's own copies plus the copies the fix delivered,
  so deleting unrelated code that shares the line's text is clear (test:
  `deleting unrelated code that shares a line with a delivered addition is clear`).
  Lines are judged per hunk. A rewrite of a delivered line into new code is a
  reconciliation and is not reported (`git_pull_conflict_test.ts`, Issue #2006
  case). A pure deletion of a recognised TS/JS import or read-only local
  binding is a reconciliation only if the same diff removes its consumers
  from the original scope. Unknown initializer effects are not exempt (tests:
  `removing a delivered local binding together with its consumer is a reconciliation, not a drop`,
  `removing a delivered import when its call is replaced is a reconciliation, not a drop`,
  `removing a delivered constant together with the loop that read it is a reconciliation, not a drop`).
  The same deletion with a consumer left in place is still reported (tests:
  `dropping a delivered local binding while its consumer stays is still a dropped line`,
  `dropping a delivered import while its call stays is still a dropped line`).
- **On the clean-merge seams, a regressing merge, or one the guard cannot check,
  is undone with `git reset --keep <pre-merge sha>`.**
  - The only state discarded is the merge commit just made, which stays in the
    reflog.
  - `--keep` refuses rather than overwrite uncommitted work.
  - The sha must be a full 40-hex sha before any reset runs.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@d8de478209a0 — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The first PR for this issue, #5698, was closed after its feedback stalled.
  This branch was cut from current main and carries that work forward. The only
  conflict was the `docs/INTERNALS.md` module table, where both rows were kept.
- `ensurePrMergeable` never pushes a `milestone/*` head, because
  `isProtectedBranch` protects it (Issue #422). A rollup is therefore brought
  level by the milestone sync, not the pre-merge sync.

## Evidence

Backend only. Every guard test below runs real git in temporary repositories,
built with the shared fixture
`worker/deno/tests/support/delivered_fix_fixture.ts`.

```mermaid
flowchart TD
    M["merge of the base<br/>(clean or resolved)"] --> G{"checkDeliveredFixes<br/>vs base tip since merge base"}
    G -- clear --> K["keep merge<br/>(milestone sync: overlapping branch revalidated)"]
    G -- regressed --> R{"which seam?"}
    G -- unverified --> U["fail closed:<br/>undo / defer / check-could-not-run"]
    R -- "milestone sync / conflict ladder" --> P["existing repair round<br/>(prompt: delivered behaviour is the approved intent)"]
    R -- "mergeOntoBase at PR raise" --> D["undo, decline with evidence<br/>→ one-pass agent merge, then re-checked"]
    R -- "mergeBaseIntoBranch / pre-merge" --> H["undo, branch left behind, nothing pushed<br/>→ GitHub-side refresh not guarded"]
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
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts::ensurePrMergeable merges and pushes a feature PR that overlaps no delivered fix`
  — reviewer: partial — reason: no trigger runs when the fix lands, so branches
  are checked at their next merge of the base. Active issues are not identified.
  Only the milestone sync revalidates an affected but clear branch, and a
  coincidental number in unrelated work can be held.
- **partial** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an approved replacement on the base supersedes the earlier fix`,
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a priority subject and a later author date do not authorise restoring a delivered fix`,
  `worker/deno/lib/delivered_fix_guard.ts` (`DELIVERED_FIX_REPAIR_RULE`) —
  reviewer: partial — reason: the comparison covers numeric values and same-file
  deleted or reverted lines, not the base's tests as a contract. An authorised
  replacement counts only once it is on the base.
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green. — evidence:
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts::ensurePrMergeable undoes a feature PR's pre-merge clean merge that restores the obsolete budget through another file`,
  `worker/deno/tests/milestone_gate_repair_prompt_test.ts::merge conflict prompt - a delivered-fix guard repair makes the base's delivered behaviour the approved intent (Issue #5691)`
  — reviewer: partial — reason: a CI-fix agent on a branch already level with
  its base is not checked, because the guard runs only around a merge of the
  base. The CI-fix prompt does not carry the repair rule. A pre-merge sync
  undoes the merge rather than reconciling the stale tests, and the GitHub-side
  `update-branch` refresh (`requestReadyBranchUpdate`, `requestReadyRefresh`)
  merges the base without the guard, so nothing holds a flagged PR behind.
- **partial** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a stale milestone after a delivered cap restores the obsolete value and its test`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts::runDeclinedRebasePass resolves when the agent reconciles the stale file to the delivered cap`
  — reviewer: partial — reason: revalidation is asserted with stub gates only,
  with no end-to-end parity run. The second fixture is caught by the new guard,
  not by an existing contract test or review, and the approved replacement is
  tested only as a change already on the base.
- **partial** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a reconciliation that rewrites a delivered line into new code is clear`,
  `worker/deno/lib/delivered_fix_guard.ts`
  (`undoMergeThatRegressesDeliveredFixes`) — reviewer: partial — reason: a
  coincidental value match can hold unrelated work, and a fail-closed
  `unverified` result holds without a finding. On `mergeBaseIntoBranch`, the
  evidence reaches the log and error, not the PR.
- **unrequested** — A new hand-off comment variant in
  `buildBranchConflictComment`, chosen by the anchored `DELIVERED_FIX_DECLINE`
  match — reviewer: unrequested — reason: the old closing line ("the
  merge-conflict ladder owns this PR") is false for a delivered-fix hand-off,
  which GitHub does not see as a conflict.
- **unrequested** — `mergeOntoBase` and `mergeBaseIntoBranch` refuse to merge
  when the branch tip cannot be read — reviewer: unrequested — reason: the guard
  and the undo both need the pre-merge sha, and under the fail-loud standard a
  check that could not run is never reported as a pass.
- **unrequested** — The `drops-delivered-line` finding for non-numeric delivered
  lines — reviewer: unrequested — reason: it covers the issue's "semantic
  overlaps" for a repair that deletes or reverts a delivered line in the same
  file.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the worker's guard marker was read by an unanchored match over
  a decline body that also quotes git output — evidence:
  `worker/deno/lib/branch_conflict_pass.ts:57` — reason: fixed in this diff. The
  match now requires the guard text directly after the worker's own "was undone:
  " phrase, with the tests
  `a conflict decline that quotes the guard's name elsewhere keeps the ladder line`
  and
  `a could-not-run decline from the guard is handed off with the pre-merge gate line`.
- **violation** — the file header and the `handed-off` doc comment still said
  every hand-off goes to the conflict ladder — evidence:
  `worker/deno/lib/branch_conflict_pass.ts:23` — reason: fixed in this diff
- **violation** — a revalidation test could fail only on stub call counts —
  evidence: `worker/deno/tests/delivered_fix_guard_5691_test.ts:531` — reason:
  fixed in this diff. The test is now
  `a passing revalidation of an affected branch keeps the gate's verdict, not the revalidation's`,
  which asserts the returned verdict against a revalidation verdict that differs
  from it.
- **violation** — a new test passed a fixed path under `/tmp` that the code
  reads — evidence: `worker/deno/tests/milestone_gate_repair_prompt_test.ts:540`
  — reason: fixed in this diff (private `Deno.makeTempDir` directory)
- **clean** — Checked and compliant:
  - Fail-loud `unverified` handling on every seam.
  - No shallow-history assumption, since every test builds its own repository.
  - A full-sha check and `reset --keep` before any undo.
  - No named-but-absent test.
  - Fixture-only edits to existing tests, which still reach their own refusals.
  - **Check where you insert** (review-enforced).
  - Doc prose in `docs/INTERNALS.md`, `docs/MERGE.md` and
    `docs/workflows/milestones.md` matches the code.
  - Australian English, private temporary directories, the Mermaid diagram and
    the lib-sweep ledger entry.
  - Optional notes not chased: the overlap `via`/`reason` fields are read only
    by tests; the milestone sync test re-declares a git runner the shared
    fixture exports; the `mergeBaseIntoBranch` unread-tip refusal has no test of
    its own.

## Test Plan

- **New test files:**
  - `worker/deno/tests/delivered_fix_guard_5691_test.ts`
  - `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`
  - `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`
  - `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts`
  - The shared fixture `worker/deno/tests/support/delivered_fix_fixture.ts`.
- **What they cover:**
  - the 30,840 → 2,200 cap;
  - a clean merge that restores the obsolete value through another file, at the
    milestone sync, PR raise, feature sync and feature-PR pre-merge sync
    (`ensurePrMergeable`, where nothing is pushed);
  - an independent branch, and an approved replacement on the base;
  - priority and dates not authorising an override;
  - a reconciliation versus a deletion or restore;
  - good and bad agent repairs;
  - fail-closed outcomes and undo failures;
  - the anchored hand-off match and its look-alike;
  - coincidence cases that stay clear: a short value in an unrelated test, a
    value the fix removed only from a comment, and a branch deleting unrelated
    code that shares a line with a delivered addition; plus a short value
    re-added under the removed line's identifier, which is regressed, typed
    (`name: Type = value`, TypeScript and Rust) with a proxy line that differs
    in text from the removed line, so only the bound name can match;
  - a generic member name (`response.status`) that stays clear, and the same
    shape under a specific name that is regressed;
  - code lines starting `--`, `#`, `#[`, `#![` or `* <number>` that stay
    protected, and a re-wrapped block comment and re-wrapped template-literal
    prose that stay clear.
- **Replay over real merges:** the earlier head's `checkDeliveredFixes` was
  replayed over every merge commit in this checkout (80; `sinceRef` = first
  parent, `baseRef` = second parent, the merge commit checked out as the
  result) with 80 `clear`. The latest change only skips findings and adds none,
  so that sweep was not repeated (a single large merge takes minutes). On this
  head the named merges present in this checkout were replayed one by one:
  - 2cb51a7c2 (re-wrapped header comment), 6268290c3 and 9f1d29329 are `clear`.
  - 169260c23 is now `clear`. The base added
    `const home = (deps.env ?? Deno.env.get)("HOME")` to
    `fleet_pr_babysitter.ts` (73b094332f34), and the merge deletes the
    statement together with its consumers, because the branch's container-based
    repair no longer reads `HOME` there. A pure deletion of a binding whose
    consumers went with it is a reconciliation (test:
    `removing a delivered local binding together with its consumer is a reconciliation, not a drop`);
    the same deletion with the consumer kept is still a drop (test:
    `dropping a delivered local binding while its consumer stays is still a dropped line`).
  - 6336ecb83 stays `regressed` with one `drops-delivered-line`: the base moved
    `pr_ci_processor.ts` to `resolveRepairPreFlightSpec` (95db5553b0fb), and the
    merge puts back the branch's older
    `resolvePreFlightSpec(...) ?? CI_CARGO_ONLY_PRE_FLIGHT` and drops the
    import. The hunk re-adds lines the fix removed, so it is a restore, which
    the guard exists to report.
  - a25cfaadd, 18f1a8f30, ce49f1a5a and 9b67617f0 are not in this checkout, so
    they were not replayed. The line shapes of a25cfaadd, 18f1a8f30 and
    9f1d29329 are fixtures
    (`unrelated calls sharing a removed short value do not imply a contract`);
    2cb51a7c2's re-wrap is
    `a re-wrapped block comment is not a dropped delivered line`; the removed
    import of ce49f1a5a (its call replaced by typed `admission.mode` checks) and
    the removed constant of 9b67617f0 (its test loop removed with it) are the
    shapes of
    `removing a delivered import when its call is replaced is a reconciliation, not a drop`
    and
    `removing a delivered constant together with the loop that read it is a reconciliation, not a drop`.
- **Red without the change:** the `ensurePrMergeable` refusal test fails on
  main, because there the merge is kept and pushed. The milestone sync tests
  fail on main, because the obsolete cap is pushed.
- **Existing tests edited.** These are fixture-only changes, and no assertion
  was changed or removed:
  - `worker/deno/tests/branch_conflict_pass_test.ts` and
    `worker/deno/tests/merge_fast_checks_test.ts` pass a `clear` guard stub.
  - `worker/deno/tests/completion_phase_branch_conflict_test.ts`,
    `worker/deno/tests/completion_phase_last_currency_test.ts` and
    `worker/deno/tests/merge_conflict_intent_processor_test.ts` have their fake
    git answer `merge-base` with a sha. The guard finds nothing delivered, and
    each test still reaches the logic it asserts.
  - `worker/deno/tests/merge_fast_checks_access_4697_test.ts` passes a `clear`
    stub to the existing seam.
  - `worker/deno/tests/milestone_gate_repair_prompt_test.ts` gains one test,
    which uses a private temporary directory.
- **Existing rules checked for the new prompt rule:**
  - the gate-repair "both sides survive" step
    (`worker/deno/lib/prompt_builder.ts`);
  - the rebase-pass rule "Keep both sides' intent"
    (`worker/deno/lib/branch_conflict_pass.ts`).
  - They agree: the delivered behaviour is the base side's intent. I applied the
    rule to this diff and found nothing that contradicts it.
- **Targeted runs:** on the head, `delivered_fix_guard_5691_test.ts` (41 passed,
  0 failed), and `clean_merge_delivered_fix_5691_test.ts`,
  `merge_fast_checks_delivered_fix_5691_test.ts`,
  `milestone_sync_delivered_fix_5691_test.ts` and `branch_conflict_pass_test.ts`
  together (37 passed, 0 failed). Against the previous guard source, the three
  reconciliation tests above fail, and so do the comment-like-prefix,
  re-wrapped-prose and generic-member-name tests of earlier rounds.
- **Tests assert outcomes, not internal calls.**
  `merge_fast_checks_delivered_fix_5691_test.ts` and
  `clean_merge_delivered_fix_5691_test.ts` no longer record calls to the guard
  or assert their count or inputs. The merge-time gate tests run the real guard
  over a real merged tree and assert the verdict (`passed` after one repair
  round, `passed` with none, `refused` with the evidence, `deferred` when git
  cannot read the merge-base) and the repair context the agent receives. The
  declined-rebase test asserts the resolved outcome and the merged files.
- **Full gate:** not run on this head; `ee46d087d` passed `./quality.sh`
  (`Result: PASSED (with skipped checks)`).
- **Not checked:** no live fleet run; no end-to-end parity run; the
  `mergeBaseIntoBranch` unread-tip refusal has no test; the GitHub-side branch
  refresh is not guarded; merges absent from this checkout were not replayed.

## Latest review follow-up

- The reviewer independently replayed 700 merges on f325bb5e: 699 clear and one genuine regression. That result applies to the prior head, not this repair.
- Scope the binding exemption to its original lexical block, using the existing lexer and old-side hunk coordinates. Imports and var bindings use the whole file; unknown initializer calls remain protected. Added negative shadowed-cap and removed-validation fixtures and a same-name independent-scope control.
- Connector edits only; the Deno test suite and historical replay have not been independently executed on this revision.
