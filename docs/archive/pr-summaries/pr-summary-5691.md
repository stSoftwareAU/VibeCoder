## Summary

This PR adds a fourth delivered-fix guard finding, `duplicates-delivered-line`.
It covers the owner's 3 December example on the issue: the base and a branch
each add the same declaration at different places, Git merges them cleanly and
keeps both copies, and the merged source defines the name twice.
`regressionFindings` (`worker/deno/lib/delivered_fix_guard.ts`) now reports a
delivered declaration line when all three of these hold:

- the result holds more copies than both the base tip and the branch;
- two copies sit at the same indentation in the same block;
- the line has a shape whose duplicate is a compile error.

Every seam that already calls the guard gets the finding: `mergeOntoBase`,
`mergeBaseIntoBranch`, the milestone sync, the merge-time gate and the
declined-rebase pass. A duplicated clean merge is undone like any other
regression.

#5722 and #5760 already delivered the rest of this issue. One criterion is still
partial (see below), so this is Part of #5691.

## Spec

### Intent and Rationale

- The owner comment asks for "a regression fixture [that covers] independently
  implemented equivalent fixes that Git merges into invalid/duplicated source".
  Duplicate detection belongs in the existing guard, so every sync, repair and
  rollup seam gets it without a new gate or a CI run.

### Essential Design Decisions

- Only shapes whose duplicate in one block is a compile error are reported:
  - Rust `static`/`const` items and `use` lines, in `.rs` files only;
  - JS/TS `import` lines and unindented `const`, `let`, `function`, `class` and
    `type` declarations, in JS/TS files only.

  `var`, `interface` and `enum` are excluded because they can legally be
  redeclared or merged. Other file types are not checked.
- The same-block test is textual: no non-blank line between the two copies is
  indented less than they are. Copies in two `mod` blocks or two function bodies
  are legal and are not reported.
- The base-tip read fails closed (`Unverified`). A branch that lacks the file
  counts as zero copies, which errs toward reporting.
- The owner's second shape, two `format!` argument lists joined on one line, is
  not detected. Only whole declaration lines are matched.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@0c975faa4a6f — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The earlier PRs for
  this issue, #5722 and #5760, are merged on main, and this branch builds on
  them.
- Both reviewers' first launch failed with HTTP 429 on their default model, so
  they were re-run with the model set explicitly. The Standards findings were
  fixed after that review, and the reviewers were not re-run on the fix.

## Evidence

This change is backend only. Issue numbers the diff cites: #5691: Protect
delivered fixes from semantic regressions in older PRs and milestone rollups.

```mermaid
flowchart LR
    M["clean git merge<br/>(base + branch both add the line)"] --> G["regressionFindings"]
    G -->|"result count > max(base, branch)<br/>and same block<br/>and declaration shape"| F["duplicates-delivered-line"]
    F --> U["mergeOntoBase / mergeBaseIntoBranch<br/>undo the merge with evidence"]
    G -->|"separate scopes or boilerplate"| C["clear"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a branch that does not overlap a delivered fix is never revalidated`
  — reviewer: partial — reason: affected branches are found only when each one
  syncs or merges; nothing scans in-flight work when the fix lands, and active
  issues without a branch are not identified.
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a priority subject and a later author date do not authorise restoring a delivered fix`
  — reviewer: met
- **met** — Cover feature PRs, milestone child work, sync/CI repair, conflict
  resolution and final rollups including clean Git merges — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts::mergeOntoBase undoes a clean merge that duplicates a delivered declaration, and names it`
  — reviewer: met
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200 — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts` — reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts::legal duplicates are not reported: TS interface/enum/var, Python and Java imports, Python classes`
  — reviewer: met — reason: the reviewer flagged that legal duplicates were
  being reported; that is fixed in this diff and the test above covers it.
- **partial** — A regression fixture should cover independently implemented
  equivalent fixes that Git merges into invalid/duplicated source — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts::a clean merge that keeps two copies of a Rust static is regressed, naming the line and the base fix`
  — reviewer: partial — reason: the duplicated counter is covered; two `format!`
  argument lists joined on one line are not.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never Fail Silently: the base-tip read passed silently when
  git failed — evidence: `worker/deno/lib/delivered_fix_guard.ts` — reason:
  fixed in this diff (it now reads through `gitOut`, which throws `Unverified`).
- **violation** — Gate over text: legal duplicates were reported (Python and
  Java imports, `var`, `interface`, Rust `use super::*;` in two modules) —
  evidence: `worker/deno/lib/delivered_fix_guard.ts` — reason: fixed in this
  diff (shapes are scoped by file type, and copies must share a block).
- **violation** — Prose about the PR's own change: the doc claimed every matched
  shape was a compile error — evidence: `docs/INTERNALS.md` — reason: fixed in
  this diff
- **violation** — Every outcome of a branch needs a test: no test reached the
  count `continue` — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts` — reason: fixed
  in this diff (the repair-commit test).
- **violation** — Regex vetting: the hostile `import` case never reached its
  pattern — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts` — reason: fixed
  in this diff
- **violation** — A test must be able to fail: the hostile test passed even on
  an unverified run — evidence:
  `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts` — reason: fixed
  in this diff (a control finding in the same history; the test asserts status
  `regressed`).
- **clean** — no wall-clock assertions (an earlier timing assertion was
  removed), tests run in their own temp dirs, no env or chdir, Australian
  English, and the edited header expectation in
  `worker/deno/tests/delivered_fix_guard_5691_test.ts` still discriminates.

## Test Plan

- **New:** `worker/deno/tests/duplicated_fix_delivered_fix_5691_test.ts`, 12
  temp-Git tests: Rust and TS duplicates, same-position, boilerplate and
  separate-scope controls, legal duplicates, a repair commit that drops one
  copy, hostile inputs with a positive control, and `mergeOntoBase` end to end.
- **Red before the change:** 4 of the first 8 tests failed against the
  unmodified guard; the controls passed.
- **Edited existing test:** in
  `worker/deno/tests/delivered_fix_guard_5691_test.ts`, only the expected header
  and closing-line literals of `describeDeliveredFixFindings` changed, to name
  duplicates. Every other assertion is unchanged.
- **Targeted run:** the six `*5691*` test files gave 83 passed and 0 failed.
- **Full gate:** `./quality.sh < /dev/null` passed on this head
  (`Result: PASSED (with skipped checks)`; config integration and checkov were
  skipped).
- **Not checked:** the shape-table test took 9.7 to 14.6 s on this loaded host,
  over the 10 s unit-test target. No live sync was run.

Part of #5691.
