# PR Summary — Issue #5897

## Summary

The pre-push gate's `deno test` check now runs a repository's
`deno task test:unit` the way that repository's CI job does, in two ways:

1. **CI's warm-up runs first.** Before the head run, and again in the fork
   checkout before the baseline re-run, the gate runs the `deno task <name>`
   steps that CI's `pull_request` job runs before its `deno task test:unit` step
   in the same directory. It does not copy CI's env. A warm-up that fails or
   cannot start is a `PrePushGateInfrastructureError` that quotes the failing
   line, so the tests count as not checked and no repair attempt is charged.
2. **The unit task gets only the files it runs.** When the root's `test:unit`
   task is a plain `deno test … <paths>` naming tracked paths, selected test
   files outside those paths are left out, as `INTEGRATION_TEST_FILES` already
   is for VibeCoder's own integration suites. Any task the parser cannot fully
   read keeps today's selection.

Every caller of `runPrePushGate` gets both changes: the agent's pre-push hook,
`gateUnpushedCommits`, the completion phase and the babysitter tree gate.

Closes #5897.

## Spec

### Intent and Rationale

- The gate failed tests that CI passes in a fleet repository for two reasons.
  First, a JSR dependency needs a network fetch on a cold cache, and the unit
  task has no network. Second, subprocess tests outside the unit directory were
  handed to a task that grants no subprocess permission. The fix makes the gate
  run what CI runs. It does not add any rule that reads an error text as a host
  fault.
- The workflow scan lives in a new pure module (`lib/ci_deno_warmup.ts`), and
  the task-path parser in another (`lib/deno_unit_task_scope.ts`). Neither
  change adds to the 3,700-line `pre_push_gate.ts` beyond the wiring.

### Essential Design Decisions

- **What counts as a warm-up step:** a step earlier in the same job of a
  `pull_request` workflow, in the same normalised working directory as the
  `deno task test:unit` step, whose run block (after dropping blank and comment
  lines) is exactly `deno task <name>`. `cd x && deno task test:unit` and
  `deno task --cwd` are not matched, so for those the gate behaves as it did
  before this change.
- **A conditional job or step is used only when its `if:` plainly holds for a
  pull request** (absent, `true`, `always()`, `success()`, `!cancelled()`, or a
  single `github.event_name ==`/`!=` test that admits `pull_request`). Any other
  condition, including one the scanner cannot evaluate, leaves it out, so the
  gate never runs a task such as a push-only `deno task publish` that CI skips
  for a pull request (PR #5940 review).
- **Env is never copied** (the issue asks for this): a cache directory pointed
  into the checkout would leave files in the repair's tree.
- **The warm-up names at the fork come from the head's workflows.** A fork whose
  `deno.json` lacks that task fails the warm-up, and that is an infrastructure
  outcome, as the issue's Verification section asks. The cost: while a PR is
  adding its first warm-up task, a test that fails at the head is reported as
  infrastructure, not as a verdict. CI remains the backstop.
- **The scope parser fails closed.** Any of the following makes it return
  `null`, which keeps the whole selection: a shell operator, glob, quote or
  escape; a command other than `deno test`; a `--lock` word with no `=`; or a
  positional path that is not tracked. That last check catches the value of a
  valued flag the parser does not know. VibeCoder's own
  `deno run … unit_test_runner.ts` task therefore has no scope, and its
  selection does not change.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7f21595e9847 — since
  2026-12-10T02:48:03Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The one
  overlapping commit, `31829f9b` (#5901, Issue #5896), changed
  `babysitter_tree_gate.ts` for review-round scope creep and does not touch the
  `deno test` check. The three bare file names the record could not check
  (`pre_push_gate.ts`, `deno_test_baseline.ts`, `_test.ts`) resolve to
  `worker/deno/lib/…`. The record lists those paths under "Scope no listed
  commit touched".
- The cause (a cold cache for a WebAssembly bundle loaded cache-first) comes
  from the issue's report of one private repository. Nothing in this run
  reproduced it against that repository.

## Evidence

Backend/CLI change only. No UI files are touched.

```mermaid
sequenceDiagram
    participant G as runPrePushGate
    participant W as loadCiUnitTestWarmups
    participant H as head root
    participant F as fork worktree
    G->>W: read .github/workflows (only when a deno test check is planned)
    G->>H: deno task <warm-up> (no CI env)
    alt warm-up fails
        G-->>G: PrePushGateInfrastructureError (tests not checked)
    else
        G->>H: deno task test:unit <in-scope files>
        opt tests fail
            G->>F: deno task <warm-up>, then re-run failed files
            Note over F: a failing warm-up here is infrastructure too
        end
    end
```

Issue numbers cited as provenance in the diff: #5897 (this issue: "Pre-push
`deno test` check fails tests that CI passes in a private fleet repo …").

## Test Plan

- `worker/deno/tests/ci_deno_warmup_5897_test.ts` (new, 20 tests): a warm-up
  before `deno task test:unit` is found. A job-default directory keys the
  result, including the `./worker/deno/` spelling. A warm-up is ignored when it
  is in another directory, comes after the test step, sits in another job,
  shares a multi-line block, or has extra arguments. A `run: |` block with a
  comment line above it is still a warm-up. `deno task test:unit` on a second
  line still counts as the test step. A push-only workflow and a
  `${{ matrix.dir }}` directory are ignored. Unparseable YAML is reported as
  `notChecked` only when it names `test:unit`. Scans are merged. A hostile case
  with a 50,000-character task name ending in `!` returns no warm-up (an
  assertion on the output, not on timing).
- `worker/deno/tests/deno_unit_task_scope_5897_test.ts` (new, 16 tests): checks
  the string and object task forms. A plain `deno test tests/unit/` scope keeps
  `tests/unit/a_test.ts` and leaves out `tests/integration/b_test.ts` and
  `tests/unitx/…`. Each of these returns null: `deno run`, no path, an unknown
  flag whose value is untracked, `--lock` with a separate value, a glob, `&&`,
  `..`, and a missing path. A known valued flag (`--reporter dot`), `--lock=…`,
  `--` script args and `.` are handled.
- `worker/deno/tests/deno_test_baseline_test.ts` (8 new tests):
  - These use a stateful fake (PR #5940 review): `deno task warm` and
    `deno task warm2` fill a checkout's cache in order, and the unit task fails
    with a cold-cache fetch error in any checkout they have not filled.
  - `runUnitTestWarmups` leaves the given checkout's unit run passing, while
    another checkout, and the same run with no warm-ups (the cold control), fail
    cold; the reversed order fails. On a failure it quotes the cause line and
    the checkout stays cold. Not-started is reported, and an invalid name runs
    nothing.
  - `worktreeBaseline` with the warm-ups gives a passing re-run at the fork;
    without them the same re-run fails cold. A failing warm-up at the fork
    returns `{ infrastructure }` and leaves no worktree. With no files at the
    fork, nothing runs.
  - `judgeDenoTestFailure` maps a baseline's `{ infrastructure }` to an
    infrastructure outcome.
  - The existing nested-root test gained one narrowing assertion
    (`"ranFiles" in result`) for the wider return type. None of its assertions
    were removed.
- `worker/deno/tests/pre_push_gate_test.ts` (9 new `(Issue #5897)` tests, listed
  in file order):
  - With the same stateful cold-cache fake (PR #5940 review), a unit run that
    needs a warm cache passes at the head when CI's warm-up is repeated, with no
    `DENO_DIR` from the step's env.
  - Without a workflow, or with a push-only one, the same run is refused as a
    cold-cache `PrePushGateInfrastructureError` (the cold control).
  - The fork checkout is warmed too, so a failure the base shares is classed as
    the base's; with a warm-up that leaves the fork cold, it is not.
  - A failing warm-up at the head is a `PrePushGateInfrastructureError` naming
    the cause.
  - A failing warm-up only at the fork is infrastructure `at the fork`.
  - The planner with `denoUnitTestScopes` drops the out-of-scope test. Without
    it, both tests run. An out-of-scope-only push plans no check.
  - `loadUnitTestTaskScopes` returns a scope for a plain `deno test` task and
    none for `deno run`.
  - End to end, a `deno test --allow-read tests/unit/` task runs only
    `deno task test:unit 'tests/unit/a_test.ts'`.

  - `ci_deno_warmup_5897_test.ts` (PR #5940 review): in a push and pull_request
    workflow, a warm-up step that is push-only, `false` or carries an unreadable
    condition is left out, as is a job with such a condition; a condition that
    holds for a pull request keeps the step, as an unconditional one is kept;
    `runsOnPullRequest` is tested directly.
  - With the warm-up calls removed from production, the reworked tests fail:
    `deno_test_baseline_test.ts` 2 failed, the `5897` gate tests 4 failed.

  `makeUnitTestRepo` gained an optional base-files parameter. Optional
  `warm`/`calls` hooks were added to `gateWithUnitRunner`. Neither change
  removes an existing assertion.
- `docs/audits/lib-sweep-coverage/top-up-5897.json` claims the two new modules,
  so `tests/lib_sweep_coverage_test.ts` passes.
- Docs: the `deno test` bullet in `docs/CONFIGURATION.md` describes the warm-up
  and scope rules. The `pre_push_gate.ts` module header and the `runPrePushGate`
  doc comment are updated to match.
- Results:
  - The full `tests/pre_push_gate_test.ts` passed (222 tests).
  - The three other test files passed (66 tests).
  - `deno task check:manifests` passed after the ledger slice was added.
  - The first `./quality.sh` run failed in two stages only, both on the
    unclaimed-modules ledger test. Every other stage passed, including all
    39,197 other deno tests, lint, type check, fmt, semgrep and gitleaks.
  - After the ledger fix, `./quality.sh` was run again on the head and passed
    (`Result: PASSED (with skipped checks)`; the config integration and checkov
    stages were skipped, as on the first run).

What was not done: the failure was not reproduced against the private
repository, which this run cannot reach.
