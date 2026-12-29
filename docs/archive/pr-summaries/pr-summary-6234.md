## Summary

The pre-push gate warns when a passing unit-test run exceeds the time budget
only in test files the push does not change. Changed slow files still block.
`judgeDenoTestCheck` owns the decision; `runPrePushGate` supplies changed paths
relative to the Deno root, including for the babysitter tree gate.

Closes #6234

## Spec

### Intent and Rationale

- Unrelated slow files previously discarded otherwise passing repairs. The gate
  now uses the changed-file set rather than treating every slow file as the
  push's fault.

### Essential Design Decisions

- Budget-only warnings require a non-zero exit, recognised passing pass results,
  a budget failure and no named failing test or uncaught error. Unreadable
  budget lines and `TIME BUDGET NOT CHECKED` still block.
- Existing failure comparison, serial reruns, timeout handling and downstream
  push checks remain in place. A warning does not add the failed command to
  `checksRun`, which is recorded as passed evidence.
- Accepted cost: production changes that slow untouched test files warn at
  pre-push. `./quality.sh` without the git guard shim still enforces the budget
  across files; CI shards produce no timing report and do not enforce it.

### Undiscoverable Facts

- Supplied record's first line:

  > Intent revalidation: review — reviewed main@40844c6c5d6d — since
  > 2026-12-27T02:28:49Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  > delivered by this issue — INCOMPLETE: `deno_test_baseline_test.ts` is named
  > without a directory and is not a file at the root of main, so it was not
  > checked; `headKeys.size` is named without a directory and is not a file at
  > the root of main, so it was not checked; `log_level_prefix_lint_test.ts` is
  > named without a directory and is not a file at the root of main, so it was
  > not checked; `phase_executor_tiers_4174_test.ts` is named without a
  > directory and is not a file at the root of main, so it was not checked;
  > `pr_maintenance_command_5693_test.ts` is named without a directory and is
  > not a file at the root of main, so it was not checked; `quality_gate.ts` is
  > named without a directory and is not a file at the root of main, so it was
  > not checked; `throwaway_volume_isolation_test.ts` is named without a
  > directory and is not a file at the root of main, so it was not checked;
  > `unit_test_time_budget.ts` is named without a directory and is not a file at
  > the root of main, so it was not checked

- Classification: **actionable**. Completed GitHub commit API queries against
  current main `40844c6c5d6d89435cd517c29bf420730ecc9a85`, resolving the test
  names under `worker/deno/tests/` and library names under `worker/deno/lib/`.
  `headKeys.size` is a symbol in `deno_test_baseline.ts`, not a separate file.
  Those paths have no newer commits since issue creation; `INTENT.md` returns
  404. Also checked the issue's fully qualified paths and gate entry point.
- Read commits `f40befc87c8f`, `5b5b8a7c4cd0`, `e36cdcabaead` and their PRs
  through the API: their standards edits concern secret scanning. The additional
  gate commit `1bd72a37717f` and PR #6290 add container apt-pin checks. None
  contradicts the requested time-budget change.

## Evidence

Backend/CLI change; no visual surface changed.

```mermaid
flowchart TD
    R[Failed unit command] --> B{Only budget failed?}
    B -->|yes| C{Changed slow file or unreadable budget?}
    C -->|yes| X[Block push]
    C -->|no| W[PRE_PUSH_WARNING]
    B -->|no| E[Existing failure and baseline checks]
```

- Reviewed `judgeDenoTestCheck`, `runPrePushGate` and `runBabysitterTreeGate`.
  Both changed paths and parsed budget paths use `normaliseTestPath`; the gate
  removes a nested Deno root before comparison.
- Read `runUnitTestPasses` in `worker/deno/lib/quality_gate.ts`: it retains
  `passesTimeBudget` and its failing verdict. Neither it nor `quality.sh`
  changes.
- Corrected the CI enforcement claim in `CODING-STANDARDS.md`, the budget module
  header and its `NOT ENFORCED` message. Updated the gate comments, runner
  comment and `docs/CONFIGURATION.md`, including the old two-exception count.
  Checked the coding-guidelines template: it describes the general ten-second
  target and makes no CI enforcement claim requiring correction.
- Related rules checked: Fast, Unit Tests vs Benchmarks, and Writing a gate over
  text. Applied the clarification to this diff's comments, examples and summary:
  untouched slow files warn, changed slow files block, and unreadable or
  unchecked budgets block. No contradictory current wording remained in the
  searched README, operator docs, prompts or relevant source.

## Test Plan

- `worker/deno/tests/deno_test_baseline_test.ts`: passing tests with untouched
  slow files warn; changed files and mixed changed/unchanged slow files block.
  New failures beside an unchanged slow file still block; established base
  failures and serial reruns retain their handling. Timeout, uncaught-error,
  malformed-line, unchecked-budget and missing-pass-result cases still block.
- `worker/deno/tests/pre_push_gate_test.ts`: the real gate warns for a
  source-only push and blocks after the slow test is changed, with warning text
  preserved.
- `worker/deno/tests/babysitter_tree_gate_test.ts`: the same outcomes through an
  uncommitted repair and the real pre-push gate.
- `worker/deno/tests/unit_test_time_budget_test.ts`: parses the budget
  producer's own failure lines; unreadable and hostile long lines return null.
  Existing normalisation tests cover relative, repository-prefixed and backslash
  paths.
- Existing tests retain their assertions. The base-only budget cases now supply
  the changed slow file, as the issue explicitly requires. The babysitter test
  helper additionally accepts stdout; no assertion was removed or weakened.
- Focused command: `deno task test:unit` with the four files above, run from
  `worker/deno`: **368 passed, zero failed**. Targeted Deno format, lint and
  frozen type checks passed.
- Regression replay: in an isolated copy, the unchanged-slow-file test above
  failed against `origin/main`'s classifier (`verdict` instead of `budget-only`)
  and passed with the branch classifier restored. The same new test and doubles
  were retained. This narrow replay used `deno test --no-check` because the base
  signature lacks the new argument; the branch passed normal type checking.
- `timeout 2100 ./quality.sh < /dev/null`: **PASSED (with skipped checks)**. The
  full Deno test stage passed in 581.7 seconds; security checks, documentation
  checks, lint, type checking and formatting passed too.
- After the documentation update, Markdown lint passed.
  `deno task
  pr-summary-check --base main` with the issue body and `work-on`
  label passed: zero blocked gates and zero not checked.

## Merge verification

CI and independent fleet review remain pending.

## Not checked and remaining risk

Configuration integration was skipped because its configuration was unavailable.
Checkov was skipped because neither its executable nor a runtime holding its
pinned image was available. Historical production babysitter attempts were not
rerun. A production change can slow an untouched test file without blocking
pre-push, as accepted by the issue. No push was assigned to this pass.
