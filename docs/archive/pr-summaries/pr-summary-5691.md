## Summary

This PR builds on the delivered-fix guard that #5722 and #5760 put on main. It
makes three changes.

- **A duplicated declaration is a finding.** The guard
  (`worker/deno/lib/delivered_fix_guard.ts`) now reports
  `duplicates-delivered-line`. This is the owner's 3 December case: the base and
  a branch each add the same declaration at different places, and a clean Git
  merge keeps both copies. Every merge seam that already runs the guard undoes
  such a merge with the evidence.
- **Affected PRs are found cheaply.** `fetchDeliveredFixOverlap`
  (`worker/deno/lib/delivered_fix_overlap.ts`) reads the GitHub compare API and
  needs no clone. It compares what the base changed since a PR's merge base with
  what the PR itself changed, matching by path or by shared module stem.
- **Overlapping PRs are revalidated before GitHub's refresh.** The branch-update
  loop (`executePrBranchUpdates` in `worker/deno/lib/pr_branch_update.ts`) used
  to refresh every behind PR through GitHub's `update-branch`, which the guard
  never sees.
  - An overlapping or uncheckable PR now first goes through a local trial merge
    that pushes nothing (`trialMergeDeliveredFixCheck`,
    `worker/deno/lib/git_pull.ts`). The guard checks the result.
  - If the trial is clean, the PR takes the same #4613 refresh as before, with
    all of that refresh's gates.
  - If the trial is refused, the PR is held, with the evidence in the log and in
    the update details. The hold also counts toward the #335 failure streak.
  - An independent PR is refreshed exactly as before.

Some criteria are still partial (see below), so this is Part of #5691.

## Spec

### Intent and Rationale

- The criteria ask for a cheap way to find affected in-flight work, and for
  revalidation before work continues, using the existing paths. The compare API
  costs two calls per behind PR. The trial merge runs only for PRs that overlap
  a delivered fix or cannot be checked, so independent work pays nothing new.
- The trial merge sits in front of `requestReadyRefresh` rather than replacing
  it. An earlier design on this branch routed overlapping PRs to a local merge
  and push, which skipped the #4613 gates: ready, approval, required checks and
  per-base owner. Review rejected that design.

### Essential Design Decisions

- **Overlap is a pre-filter, not a verdict.** A branch file overlaps when its
  path equals a delivered path, or when the two share a module stem once test
  markers are stripped. Stems shorter than 4 characters and common stems
  (`index`, `main`, `mod`, `lib`, `types`, `utils`, `README`) match by exact
  path only.
  - An `unknown` answer counts as overlap, which fails closed. That covers a
    compare failure, a missing `files` key and the 300-file limit.
- **The trial merge leaves no trace.** It detaches at `origin/<branch>`, deepens
  history and merges `origin/<base>`, then checks the result out again at the
  pre-trial commit. It moves no branch ref and pushes nothing; the trial commit
  is reachable only from the reflog.
- **Only shapes that will not compile are reported as duplicates**, and only
  when two copies share a block.
  - Rust: `static`/`const` items and `use` lines, in `.rs` files.
  - JS/TS:
    - an `import` with a binding (side-effect imports are not checked). The
      complete declaration identifies its bound local identifiers. Distinct
      multiline imports sharing only the opening `import {` line are not
      reported; imports from different modules binding the same local name are;
    - an unindented `const`, `let`, `class` or `type`;
    - an unindented `function`, but only in `.ts`, `.tsx`, `.mts`, `.cts` and
      `.mjs` files.

  All three snapshots are lexed with the shared source lexer
  (`sourceCodeLines` in `worker/deno/lib/doc_prose_scope.ts`) before copies are
  counted. A copy inside a comment or a string or template literal is not a
  declaration, and comment or literal text between two copies does not decide
  whether they share a block. If the lexer cannot close the file, no duplicate
  is claimed from unmasked source; compilation checks remain required.
- **Joined `format!` argument lists are not detected.** This was the owner's
  second shape. Only whole declaration lines are matched.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@0c975faa4a6f — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. #5722 and #5760
  delivered earlier parts of this issue and are merged.
- Before this PR, `docs/MERGE.md` already said that a GitHub `update-branch`
  refresh merges without the guard. The `behind_target` escalation, the
  stall-repair `syncBranch` and the auto-merge sweep still use that refresh
  unguarded.

## Evidence

This change is backend only. Issue numbers the diff cites: #5691: Protect
delivered fixes from semantic regressions in older PRs and milestone rollups.

```mermaid
flowchart TD
    B[behind PR in the branch-update loop] --> O{fetchDeliveredFixOverlap}
    O -->|independent| R[requestReadyRefresh<br/>#4613 gates unchanged]
    O -->|overlap or unknown| T[trialMergeDeliveredFixCheck<br/>local merge, no push]
    T -->|guard clear| R
    T -->|regressed, conflicted, unverified<br/>or setup failed| H[hold: Held: evidence<br/>fault event + #335 streak]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging — evidence:
  `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts`,
  `worker/deno/tests/delivered_fix_overlap_5691_test.ts` — reviewer: partial —
  reason: behind PRs are checked by path and stem overlap, and milestone
  branches pass the guard on every sync; active issues without a branch and
  contract-level dependency overlap are not identified.
- **partial** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a priority subject and a later author date do not authorise restoring a delivered fix`
  — reviewer: partial — reason: a PR the trial merge holds is recorded and
  escalated through the #335 streak, but no repair lane is handed the
  reconciliation.
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges — evidence:
  `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts::mergeOntoBase undoes a clean merge that duplicates a delivered declaration, and names it`
  — reviewer: partial — reason: the `behind_target` escalation, the stall-repair
  sync and the auto-merge sweep still use GitHub's unguarded refresh, and CI-fix
  repair is covered by prompt wording only.
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200 — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` — reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap — evidence:
  `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts` (overlap only
  triggers a no-push trial; only a guard finding, conflict or unverified result
  holds) — reviewer: met
- **partial** — A regression fixture should cover independently implemented
  equivalent fixes that Git merges into invalid/duplicated source — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts::a clean merge that keeps two copies of a Rust static is regressed, naming the line and the base fix`
  — reviewer: partial — reason: joined `format!` argument lists, and
  declarations whose text differs, are not detected.
- **unrequested** — without a trial merge wired, an overlapping PR is refreshed
  with only a warning — reviewer: unrequested — reason: it keeps a caller that
  omits the dependency working; both production callers wire it.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new path to an existing outcome keeps that outcome's guards:
  the trial merge did not deepen the shallow clone before merging — evidence:
  `worker/deno/lib/git_pull.ts` — reason: fixed in this diff
  (`ensureHistoryDepth` runs before the merge; a non-conflict merge failure is
  reported as failed, not conflicted).
- **violation** — Never Fail Silently: the result of `git merge --abort` was
  discarded — evidence: `worker/deno/lib/git_pull.ts` — reason: fixed in this
  diff
- **violation** — A new path keeps that outcome's guards: the command path left
  its clone detached after the trial — evidence:
  `worker/deno/commands/pr_maintenance.ts` — reason: fixed in this diff
- **violation** — A new path keeps that outcome's guards: a hold skipped the
  fault event and the #335 streak — evidence:
  `worker/deno/lib/pr_branch_update.ts` — reason: fixed in this diff (the shared
  `recordBranchFailureStreak` helper)
- **violation** — "How" tests are refused: assertions on the recorded calls of
  the fake trial, refresh and lock — evidence:
  `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts` — reason:
  fixed in this diff: the refresh and the lock are now the production adapters
  over the shared stateful fake GitHub, and the tests read back the PR's head
  and its remaining lock comments
- **violation** — Never Fail Silently: a compare response without `files` read
  as `[]` — evidence: `worker/deno/lib/delivered_fix_overlap.ts` — reason: fixed
  in this diff
- **violation** — Gate over text: side-effect imports and script-mode `function`
  were reported as duplicates — evidence:
  `worker/deno/lib/delivered_fix_guard.ts` — reason: fixed in this diff
- **violation** — Gate over text: a multiline import's opening `import {` line,
  and a declaration line inside a comment or literal, were reported as
  duplicates — evidence: `worker/deno/lib/delivered_fix_guard.ts` — reason:
  fixed in this diff (whole-declaration signature and lexed result lines)
- **clean** — checked:
  - fail-loud overlap reads;
  - ref validation before any git command runs;
  - hostile-input cases per regex, with no wall-clock assertions;
  - temp-dir isolation;
  - docs that match the code;
  - Australian English.

  Review-enforced rules checked: "Check where you insert", dummy and "how"
  tests, and "A named test must exist".

## Test Plan

- **New tests:**
  - `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts` (real Git):
    - duplicates in Rust and TS;
    - controls for same position, boilerplate, separate scopes and legal
      duplicates;
    - a repair commit that drops one copy;
    - hostile inputs with a positive control;
    - distinct multiline imports that share an opening line stay clear, with a
      true duplicated multiline import as the control;
    - declaration look-alikes in block comments and template literals stay
      clear, with a real declaration beside a comment copy and a real pair
      around a comment copy as controls;
    - `mergeOntoBase` end to end.
  - `worker/deno/tests/delivered_fix_overlap_5691_test.ts`:
    - classification, with a delivered list taken from a real compare response;
    - failures: missing `files`, bad JSON, a `gh` error and invalid input;
    - the 300-file limit;
    - hostile paths.
  - `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` (real Git): a
    refused regression, an independent branch that clears, a conflict, and an
    option-shaped ref. In every case nothing is pushed and HEAD is restored.
  - `worker/deno/tests/pr_branch_update_delivered_fix_5691_test.ts` (the
    production refresh and lock over the stateful fake GitHub in
    `tests/support/base_refresh_fleet.ts`; a local merge-and-push throws):
    - a trial that clears moves the PR's head and leaves no lock comment;
    - a refused trial leaves the head unchanged and no lock comment, and holds
      the PR with the evidence and a streak count of 1;
    - unknown overlap, setup failure, and a mixed pass of two PRs where only the
      independent PR's head moves.
- **Edited existing tests:**
  - `worker/deno/tests/pr_maintenance_command_test.ts`: the fake `gh` now
    answers the two compare calls with disjoint files. The four #4613 tests
    reach the PUT they assert, and none of their assertions changed. A new test
    shows that an overlapping PR whose trial cannot run gets no `update-branch`
    PUT.
  - `worker/deno/tests/delivered_fix_guard_5691_test.ts`: only the header and
    closing-line literals of `describeDeliveredFixFindings` changed.
- **Red before the change:** the duplicate tests failed against the unmodified
  guard, 4 of the first 8. The overlap tests could not load before the module
  existed. The new command test gets 1 PUT without the change. For the review
  round on the duplicate scan, the two negative tests (distinct multiline
  imports; look-alikes in comments and template literals) fail against the
  previous guard, and the two positive controls pass on both.
- **Targeted runs on this head:** the 21 test files for the guard, overlap,
  trial merge, clean merge, milestone sync, `pr_branch_update*`,
  `pr_maintenance_command` and the source lexer (`doc_prose_*`): 324 passed, 0
  failed. `deno fmt --check`, `deno lint` and `deno task check` passed;
  markdownlint passed on this summary.
- **Full gate:** `./quality.sh < /dev/null` passed on `299c52e91`, and again on
  the last code commit `d59082e9a` (`Result: PASSED (with skipped checks)`;
  config integration and checkov were skipped).
- **Pre-push gate checks on the head after the `origin/main` merge
  (`6a28465d7`):**
  - The full `deno task test:unit < /dev/null` was run with the git guard shim
    off `PATH`, as the worker's gate runs it. Every test passed: the parallel
    pass in 11m58s and the serial pass in 8m25s.
  - It still exited 1, only on the time-budget line for
    `tests/standalone_turn_limit_3701_test.ts` (4 tests, 4.88 s). This branch
    does not change that file. It spawns `mod.ts`, and run alone it takes about
    1 s with no budget failure. The host load average was 4 to 5.
  - An earlier attempt on this branch hit the same budget failure on four other
    files this branch does not change. Three of them fail the same way on
    `origin/main` under load, and all four passed the budget at load 3 in this
    run. The budget gate blocks even when the base fails the same way, so
    whether it passes depends on host load.
  - The issue's test files, run through `test:unit` with the shim off, gave 141
    passed and 0 failed. The only slow tests were four #4613 tests in
    `tests/pr_maintenance_command_test.ts`, which take the same 9 to 18 s each
    on `origin/main`.
  - `deno lint`, `deno fmt --check` and `deno task check` passed.
  - `./quality.sh < /dev/null` passed every stage through semgrep, gitleaks and
    the release-tag ruleset. It then hit the 29-minute shell cap inside its deno
    test stage. That stage runs the same unit suite, which passed in the
    separate run above.

<!-- vibe-quality-gate-skipped reason="run budget: the full ./quality.sh deno test stage could not finish inside the shell cap on this host; every earlier stage passed and the same unit suite passed in a separate run" -->

- **Not checked:**
  - no test drives the run-core wiring in `createProductionRunCoreDeps`; only
    the `pr-maintenance` command path is tested end to end;
  - no live run against GitHub;
  - the duplicate shape-table test can exceed the 10 s unit-test target on a
    loaded host.

## Lexical duplicate review follow-up

The duplicate-declaration path now lexes all three snapshots (base tip, branch, merged result) before counting executable declarations. It extracts local bindings from complete static import clauses, so different imports that bind the same local identifier are rejected but different imports sharing only an opening line are not. Incomplete lexical scans are not matched against raw text; existing compilation checks remain required. The stateful GitHub refresh and lock regression suite from ebd2c54 is retained.

Added regressions for different imports with the same aliased local binding and for an incomplete lexical scan containing comment look-alikes. The new changes were made through the GitHub connector; the new tests have not been executed locally. Fresh CI and independent review remain required.
