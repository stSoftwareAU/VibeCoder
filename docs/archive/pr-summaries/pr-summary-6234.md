## Summary

The pre-push gate now blocks on a unit-test time-budget failure only when the
push changes the slow test file. For any other file it prints the same line as a
`[PRE_PUSH_WARNING]` and lets the push through, so a babysitter repair whose
tests all pass is no longer discarded because an unrelated file ran slowly.

`judgeDenoTestCheck` in `worker/deno/lib/deno_test_baseline.ts` owns the rule.
`runPrePushGate` is its one production caller and passes it the paths the push
touches.

Closes #6234

## Spec

### Intent and Rationale

- A budget failure names no failed test, so nothing was compared with the fork
  and the push was refused. The issue lists five such refusals on four PRs, none
  of which changed a slow file named there.
- Per-file fixes had not stopped it, because the measured time varies from run
  to run. The gate now asks whether the push changed the file, which does not
  vary.

### Essential Design Decisions

- A run counts as budget-only when it exited non-zero, has a budget failure
  line, every reported pass says `PASSED`, and no failed test or uncaught error
  is named. A budget line whose file cannot be read blocks, as does
  `TIME BUDGET NOT CHECKED`.
- The budget-only check runs before the download-outage check. That check
  matches free text such as `503 Service Unavailable`, which a passing test can
  print.
- A run let through this way is left out of `checksRun`, because its command
  exited non-zero and the completion phase records `checksRun` as passed
  evidence.
- Accepted cost, from the issue: a production change that slows a test file it
  does not edit only warns at the push. CI does not catch it either;
  `./quality.sh` run without the git guard shim still does.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7147ad79aeb0 — since
  2026-12-27T02:28:49Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE (eight names were given without a
  directory). Classification: **actionable**.
- The three overlapping commits (`f40befc87c8f`, `5b5b8a7c4cd0`, `e36cdcabaead`)
  change only the secret-scan section of `CODING-STANDARDS.md`. The named source
  and test files were then checked by full path through the API: no commit on
  `main` since the issue opened. The repository has no `INTENT.md`.
- The recorded refusals on #6135, #6195 and #6222 were read. The budget-only
  ones show `=== parallel pass: PASSED in …`, `=== serial pass: PASSED in …` and
  `FAIL: every test in …`, with no failed-test summary, which is the shape the
  new check looks for.

## Evidence

Backend only, so there is no screenshot.

```mermaid
flowchart TD
    F[deno task test:unit exits non-zero] --> B{Only the budget failed?}
    B -->|yes| C{Push changes a slow file?}
    B -->|no| T{Every failing test red at the fork?}
    T -->|no| X[Push blocked]
    T -->|yes| C2{Budget line for a changed file, or not checked?}
    C2 -->|yes| X
    C2 -->|no| W[PRE_PUSH_WARNING, push allowed]
    C -->|yes| X
    C -->|no| W
```

- CI wording: `.github/scripts/deno-test-shard.sh` runs `deno task test` with no
  JUnit report, so the claim that CI enforces the budget was false. It is
  corrected in `CODING-STANDARDS.md`, the header of
  `worker/deno/lib/unit_test_time_budget.ts` and the `NOT ENFORCED` message that
  repeated it.
- Copies of the rule: the gate's old rule was also described in
  `docs/CONFIGURATION.md`, the two gate headers and a comment in
  `worker/deno/unit_test_runner.ts`. All now agree. `runUnitTestPasses` in
  `worker/deno/lib/quality_gate.ts` is deliberately unchanged and holds every
  file to the budget.

## Test Plan

Seven failures were seen against the unfixed code: six new tests, and
`worker/deno/tests/unit_test_time_budget_test.ts`, which could not import the
new function. All pass now. The other new tests pin blocks that already existed.

- `worker/deno/tests/deno_test_baseline_test.ts`
  - Every test passed, unchanged file over budget: allowed, with the line in the
    warning. Same output with the file changed, or one of two slow files
    changed: blocked.
  - A test not red at the fork beside an unchanged slow file: blocked. The
    control, with every failure red at the fork, is allowed with both warnings.
  - A green serial rerun with a slow file: both warnings, or blocked when the
    push changes the file.
  - An outage phrase printed by a passing test does not turn the run into an
    outage.
  - Beside an unchanged slow file, each of these still blocks: a failed pass
    naming no test, an uncaught error, an unchecked budget, a timeout, an
    unreadable budget line, and no pass results. So does a failed run with no
    budget line.
- `worker/deno/tests/pre_push_gate_test.ts`: the real gate allows a push that
  changes only the source, with one warning, and blocks once the slow test is
  changed too.
- `worker/deno/tests/babysitter_tree_gate_test.ts`: the same two outcomes for an
  uncommitted babysitter repair. Its `realGate` helper now also accepts
  `stdout`.
- `worker/deno/tests/unit_test_time_budget_test.ts`: the file is read back from
  the line the budget itself produces; unreadable lines and a long hostile line
  give null.
- Existing tests edited: the #4930 cases in
  `worker/deno/tests/deno_test_baseline_test.ts` now say the push changes the
  slow file, as the issue asks ("need the slow file to be one the push
  changes"). No assertion was removed or changed.

Results with `main` at `7147ad79a` merged in:

- The four files above plus `worker/deno/tests/unit_test_passes_test.ts` and
  four related documentation and warm-up tests: 431 passed, 0 failed.
- `deno task test:unit --serial-only`, the whole serial pass: 1,021 passed, 0
  failed, 2 ignored.
- `deno fmt --check`, `deno lint` and `deno check '**/*.ts'`: clean.

Before that merge, 164 further test files that name the changed modules or docs
gave 1,741 passed, 0 failed.

<!-- vibe-quality-gate-skipped reason="./quality.sh did not finish within the run budget; its deno tests stage is slower than the 30-minute command limit on this shared host" -->

**`./quality.sh` did not complete, so there is no full-gate pass.** On the
merged code it reached a 29-minute limit during its `deno tests` stage. Every
earlier stage passed, among them semgrep, gitleaks and markdownlint, except
`config integration` and `checkov`, which it reported as skipped. The stages
after the tests are the lint, type and format checks listed above.

Not checked here: the end of the parallel unit pass. Run on its own it was still
printing results at a 25-minute limit, with 41,136 passes and no failure, so it
was slow rather than stuck.
