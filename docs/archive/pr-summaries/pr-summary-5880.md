## Summary

The delivered-fix guard now reads a decimal literal as one value, integer part
and fraction together, on all three sides of its comparison: the fix's removed
lines, the tip text, and the result's added lines. Before this change `331.67`
was read as `331`. That made a branch adding `331.20` a false
`restores-obsolete-value` finding, and a branch restoring `331.67` after the
base moved to `331.25` was missed. Closes #5880.

## Spec

### Intent and Rationale

- The guard has five number patterns: `NUMERIC_LITERAL` and the three binding
  patterns (`BOUND_VALUE`, `ASSERTED_VALUE`, `QUOTED_KEY_VALUE`). The last four
  each restated the same integer-only number pattern. They are now built from
  one owner, `NUMBER_LITERAL_SOURCE`, so the value found and the value an
  identifier is bound to are read the same way.
- One normaliser, `normaliseNumber`, is used on both sides of every comparison
  (`numericValues` and `identifiersOf`). `_` and `,` stay separators, as before.

### Essential Design Decisions

- The integer part still needs three or more digits, so `0.0015` and similar
  values stay out of scope, as they were before. The fraction is optional, and
  it is kept as part of the value.
- A fraction's trailing zeros are dropped, so `340.10` is `340.1` and `331.0` is
  `331`: they are the same number. Integer trailing zeros are kept, so `30840`
  is unchanged.
- A literal followed by a further `.digit` is not a number. A dotted run such as
  `192.168.1.1` or `331.67.1.1` now yields no value; before, it yielded its
  first three-digit part.
- `isDistinctiveValue` counts the fraction's digits, not the decimal point.
  `331.67` (five digits) is distinctive, and `500.5` (four) needs a contract
  match.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@6748d9319eac — since
  2026-12-09T07:26:03Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The
  overlapping commit cd44a7f2a (#5868) left `NUMERIC_LITERAL` integer-only, and
  the issue says it is independent of #5868. The `src/rates.ts` and
  `src/other.ts` paths the record lists as not checked are the issue's example
  fixture paths, not repository files.

## Evidence

Backend-only change: no UI file is touched. Verified by real-git guard tests,
listed under Test Plan.

## Test Plan

- Added `worker/deno/tests/delivered_fix_guard_decimal_5880_test.ts` with 8
  tests. Each builds a real git history and runs `checkDeliveredFixes`. The
  scenario tests also drive `withDeliveredFixGuard` with a stub gate.
  - Scenario 1, TypeScript (`331.67` → `340.10` on base, branch adds `331.20`):
    `clear`, and the gate returns `passed`.
  - Scenario 1, YAML (`open: 331.67` → `open: 340.10`, branch adds
    `open: 331.20` in another file): `clear`.
  - Scenario 2 (`331.67` → `331.25`, branch adds
    `const FEE_RATE = 331.67; // copy`): `regressed` with value `331.67` and
    fixPath `src/rates.ts`. The gate returns `failed`.
  - A fraction with trailing zeros (`331.670`) is the value `331.67`:
    `regressed`.
  - A non-distinctive decimal `500.5` bound to the fix's name is `regressed`.
    The control, the same value under another name, is `clear`.
  - A dotted run `331.67.1.1` is `clear`.
  - Hostile line: 20,000 digits, `.`, 20,000 digits, then `x`, on both the
    removed and the added lines, so every number pattern runs over it. It
    returns, and the result is `regressed` with value `500.5`.
- Red on the unfixed code (`6748d9319`): 6 failed and 2 passed. Both scenario-1
  tests were `regressed` with value `331`. Scenario 2 was `clear`. The
  trailing-zero, bound-name and hostile tests got `331` / `500` where `331.67` /
  `500.5` were expected. The two that passed, the other-name control and the
  dotted run, guard against over-matching and are expected to pass on base.
- After the fix: the new file passed (8/8), re-run on the head. The existing
  integer and separator cases (`30_840`, `30,840`) are unchanged and no existing
  test was edited. These eight files passed together (145 tests): the new file,
  `delivered_fix_guard_5691_test.ts`, `delivered_fix_parity_5691_test.ts`,
  `delivered_fix_overlap_5691_test.ts`,
  `clean_merge_delivered_fix_5691_test.ts`,
  `duplicated_fix_delivered_fix_5691_test.ts`,
  `merge_fast_checks_delivered_fix_5691_test.ts` and
  `contract_reconciliation_5694_test.ts`, all under `worker/deno/tests/`.
- `deno lint` and `deno fmt --check` over all of `worker/deno` are clean.
  `deno check` on the guard, its six importing modules and the new test is
  clean.
- Docs: `docs/INTERNALS.md` (the `restores-obsolete-value` bullet) and the
  guard's doc comments now state the decimal rule.

<!-- vibe-quality-gate-skipped reason="./quality.sh passed every stage up to and including the release-tag ruleset check, but its sequential whole-suite unit-test stage (a cache miss after this change) did not finish within a 900s bound, and the tool caps one foreground call at 30 minutes; lint, fmt, type check and the touched delivered-fix suites were run separately and passed" -->

Not checked: the full unit-test stage of `./quality.sh` did not complete in this
run (see the note above). Remaining risk: none known beyond that.
