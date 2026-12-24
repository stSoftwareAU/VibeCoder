## Summary

The `run.sh` silent-guest deadline test (Issue #5161) timed the launcher against
real seconds, so it failed on a loaded host. The fault was in the test, not in
`run.sh`. The test now moves the watchdog's clock itself, one step per event the
launcher reports, and `run.sh` is unchanged. Closes #5748.

## Spec

### Intent and Rationale

- The old test had two wall-clock assumptions. It required the reap to begin
  within 10 real seconds of the container starting, and it needed a second early
  check to start and be cut short inside a real six-second deadline.
- Longer limits would only have moved the load at which it fails, so the clock
  is injected instead.

### Essential Design Decisions

- The clock is injected through bash's own `BASH_ENV`, from the test. The
  launcher gains no setting that could freeze its watchdog in production.
- The clock moves only after the container's `run` is recorded. An earlier
  egress readiness poll would otherwise pick up the new time and give the
  watchdog a late start; a first draft hung on exactly this under load.
- The early check is still bounded by the real `timeout`. A stalled probe always
  outlasts the five seconds left on the clock, so the check is cut short however
  slow the host is.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a3d0f4eb7277 — since
  2026-12-02T20:35:50Z (issue opened) — 6 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. Of the listed commits
  only `4941eb38dc0a` touches the watchdog, and it changes the wording for a
  credited suspension, which this test turns off.
- The issue does not say which assertion failed on GRQ-23. Both failures below
  were seen here on the base code.

## Evidence

Test-only change; no UI file is touched. `CPU load` below means 40 busy loops on
a 7-CPU host.

| Code      | Condition                                                    | Result                                                                                            |
| --------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Base test | CPU load, 3 parallel runs                                    | 1 of 3 failed: `slow probes extended the six-second watchdog deadline`                            |
| Base test | idle host, each guest probe slowed from 2s to 3s, 3.5s or 4s | 3 of 3 failed on a missing-text assertion; the first check used up the time the second one needed |
| New test  | CPU load, two rounds of 5 parallel runs                      | 10 of 10 passed                                                                                   |

```mermaid
sequenceDiagram
    participant T as Test
    participant W as run.sh watchdog
    participant G as Stub guest
    T->>W: clock 1
    W->>G: early check
    G-->>W: answers
    W-->>T: "the guest answered"
    T->>G: stall later probes
    T->>W: clock 595
    W->>G: early check, 5s budget
    W-->>T: "without reaping" (check cut short)
    T->>W: clock 600
    W-->>T: reaped, "600s watchdog deadline expired"
```

## Test Plan

- Edited
  `worker/deno/tests/run_sh_launcher_test.ts::run.sh - a silent guest that still answers is left to the deadline (Issue #5161)`.
  What happened to each old expectation:
  - Kept: exit status 87, no `stopped answering`, `without reaping` reported,
    and exactly one hard-kill record.
  - Changed: the recorded reason names a `600s` deadline instead of `6s`,
    because the test sets that deadline.
  - Replaced: "reap within 10 real seconds", because the issue asks for a clock
    "rather than real elapsed time". It protected against slow probes extending
    the deadline. Now the probe stalls with five seconds left, and the test
    requires the check to be cut short there.
  - Added: the guest is seen to answer the first check, and no hard-kill record
    exists before the deadline.
- Checked that the replacement still guards the rule: with the early check's
  budget temporarily fixed at 300s in `run.sh`, the new test failed because the
  guest was reaped early. `run.sh` was then restored and matches the base
  commit.
- Edited `worker/deno/tests/fixtures/launcher_harness.ts`: added the
  `exec.stall` file, and removed `STUB_EXEC_SLEEP` and the `.started` records,
  which only the old test used.
- `worker/deno/tests/run_sh_launcher_test.ts` and
  `worker/deno/tests/launcher_signal_readiness_test.ts` in full: 140 passed, 0
  failed, 1 ignored (the macOS-only `caffeinate` test).
- The three other Issue #5161 tests and five Issue #5544 tests in the same file
  also use real deadlines. They passed all 4 parallel rounds under CPU load, so
  they are left alone.
- `./quality.sh` did not finish: it was stopped at a 900s limit. Every stage it
  had reported passed (config integration and checkov were skipped); the Deno
  stages had not reported. Run separately, `deno fmt --check` and `deno lint`
  passed over the worker, and `deno check` passed on `mod.ts` and the test files
  that import the harness here. The unit tests that scan these files passed too
  (`worker/deno/tests/integration_test_manifest_test.ts`,
  `worker/deno/tests/integration_source_classifier_test.ts`,
  `worker/deno/tests/launcher_harness_reclaim_stub_test.ts` and four more). The
  whole-repository unit suite was not completed.
- Not checked: macOS. The clock relies on `unset SECONDS`, which the bash manual
  documents as dropping its special meaning, but it was run here only on Linux.

<!-- vibe-quality-gate-skipped reason="budget: the full gate was stopped at 900s during the Deno stages; format, lint, type check and the related tests were run separately" -->
