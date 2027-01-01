## Summary

`run.ps1`'s `Exit-Launcher` read `$PlanFile` on every exit, but the script only
assigned it just before building the launch plan. Under StrictMode an earlier
refusal therefore threw part-way through its cleanup and printed a PowerShell
error after the real message. `$PlanFile` now starts as `""`, beside `$RunLog`,
`$HealLog` and `$EgressLog`.

Closes #6533

## Spec

### Intent and Rationale

- An initial value, not a `Get-Variable` lookup: it is the pattern the
  neighbouring variables use, and `run.sh` already starts `PLAN_FILE=""`.

### Essential Design Decisions

- No other variable needed a change. `$EvidenceLog`, `$RunLog`, `$HealLog` and
  `$EgressLog` already have a start value; `Remove-EgressSidecar` reads its
  late-assigned state through `Get-VibeVar`; `Remove-StagedCredentials` checks
  with `Test-Path variable:`.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@16d8b0ba271f — since
  2026-12-31T21:43:11Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**.
- The two listed commits (`e97189ed0ab4`, `b6a0f7919110`) move `release-notice`
  and `run-mode` to the host program; neither assigns `$PlanFile` earlier.
- The unchecked file is `worker/deno/tests/run_ps1_launcher_test.ts`. Checked by
  API: only `e97189ed0ab4` touched it since the issue opened, for the release
  notice. No commit touched `INTENT.md`.

## Evidence

Launcher change with no visual surface. Before the fix, the new test's run-mode
case ended with (the log-dir case gave the same error at `run.ps1:551`):

```text
Error: cannot resolve the run mode: … run-mode failed (see above)
Exit-Launcher: …/run.ps1:520
     | The variable '$PlanFile' cannot be retrieved because it has not been set.
```

After it, the refusal is the last line on stderr and the launcher exits 1.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — An early `Exit-Launcher` runs its whole cleanup and prints no
  StrictMode error. — evidence: `run.ps1`,
  `worker/deno/tests/run_ps1_launcher_test.ts::run.ps1 - an early refusal finishes its cleanup and ends on its own message (Issue #6533)`
  — reviewer: met
- **met** — The new test fails on the current `main` and passes with the fix. —
  evidence:
  `worker/deno/tests/run_ps1_launcher_test.ts::run.ps1 - an early refusal finishes its cleanup and ends on its own message (Issue #6533)`,
  run against the base `run.ps1` (failed, output above) and the fixed one
  (passed) — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no violations. Checked: correctness, fail loud, KISS and DRY, the
  `run.sh` twin, and the review-enforced rules on comment accuracy and insertion
  point, the docs sweep, dummy and "how" tests, a new test going red without its
  change, a refusal test reaching its rule, and Australian English.

## Test Plan

- Added
  `run.ps1 - an early refusal finishes its cleanup and ends on its own message (Issue #6533)`
  to `worker/deno/tests/run_ps1_launcher_test.ts`. It runs the real launcher
  with `STUB_RUN_MODE_EXIT=1`, then with `STUB_LOG_DIR_EXIT=1`. Each case
  asserts exit 1, no StrictMode text, that the refusal is the last stderr line,
  and that no container ran.
- The cleanup steps are not observed one by one: on these paths there is no file
  or staged credential to remove yet. Completion is inferred from nothing
  following the refusal on stderr.
- Each case was watched failing on the unfixed `run.ps1`, with unchanged test
  doubles.
- `worker/deno/tests/run_ps1_launcher_test.ts` and
  `worker/deno/tests/launcher_parity_test.ts`: 84 passed, 0 failed.
- No existing test was edited.
- `./quality.sh` (full run on this change): every check that ran passed except
  `deno tests`, which had 41908 passed and 1 failed. `config integration` and
  `checkov` were skipped by the gate on this host.
- The failure is `worker/deno/tests/container_restart_program_6580_test.ts`, "a
  recorder that cannot start the program fails loud and prints no interval":
  `Values are not equal`, actual 0, expected 1. It fails the same way at the
  base commit `16d8b0ba2`, because this container has `vibecoder` in the same
  directory as `deno`. Filed as #6603 (container_restart_program_6580_test fails
  where vibecoder sits beside deno) and not changed here.
