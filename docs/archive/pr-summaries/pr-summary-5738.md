## Summary

GRQ-23, a MacBook running `./loop.sh` by hand, slept through its hourly runs
overnight. macOS idle sleep (`Maintenance Sleep` on AC) suspended the
container mid-run, timers fired up to 982 s late, and every run reached its
deadline before the issue scan. Nothing was processed for 17 hours and
GRQ-health turned the host red. Neither launcher held a power assertion.

Each launch now keeps the host awake for its own lifetime:

- `run.sh` starts `caffeinate -i -w $$` in the background when `caffeinate` is
  on `PATH`, and logs one line. It exits by itself when the launcher exits.
- `run.ps1` (Windows only) calls
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`, which Windows
  releases when the process exits.
- Linux is unchanged. Both are best-effort: a missing `caffeinate` (on macOS)
  or a failed call logs one warning and the launch carries on.

Closes #5738.

## Spec

### Intent and Rationale

- The issue's self-heal: the machine must stay awake while a launch runs, and
  only then, so an owner's laptop still sleeps between runs and on a closed lid.
- `caffeinate -i` prevents idle system sleep only. `-w $$` ties it to the
  launcher's PID, so no cleanup is needed in the EXIT trap and a SIGKILLed
  launcher cannot leave an assertion behind.

### Essential Design Decisions

- The assertion starts right after the `upgrade` early exit, before any launch
  work. `./run.sh upgrade` is not a launch, so it takes no assertion.
- `run.sh` decides on `command -v caffeinate`, not on `uname`. `caffeinate`
  is a macOS tool, so Linux hosts never reach it, and the behavioural test can
  put a stub `caffeinate` on `PATH` on the Linux CI runner. `uname` is only
  read to warn when a Darwin host has no `caffeinate`.
- The background job is never waited on. Every `wait` in `run.sh` names an
  explicit PID (`APPLE_EGRESS_PID`, `EGRESS_PROXY_PID`, `RUN_TEE_PID`,
  `CHILD_PID`, `WATCHDOG_PID`, `RUN_DRAIN_GUARD_PID`), so a failing
  `caffeinate` cannot change the launcher's exit status. Its stdin, stdout and
  stderr go to `/dev/null`, so it holds none of the launcher's pipes open.
- `run.ps1` writes `ES_CONTINUOUS` as `[uint32]2147483648`, not `0x80000000`.
  PowerShell reads that hex literal as a negative `Int32`, and casting it to
  `[uint32]` throws. The flags are combined with `-bor` and cast to
  `[uint32]` (`0x80000001`, checked under `pwsh`). A return of 0 is the
  API's failure value and is reported as a warning.

### Undiscoverable Facts

- The diagnosis came from GRQ-23's `pmset -g log` (10 to 17 minute
  `Maintenance Sleep` stretches with DarkWakes of a few seconds) and the run
  log's `fired at +1012s via wall-clock — 982s late`, as quoted in the issue.
- `caffeinate -w` exits as soon as the watched PID ends. The Darwin-only
  test below checks this against the real binary.

## Evidence

Launcher-only change, with no UI files. The evidence is the tests below.

```mermaid
flowchart TD
    U{"./run.sh upgrade?"} -->|yes| X[exit, no assertion]
    U -->|no| C{caffeinate on PATH?}
    C -->|yes| K["caffeinate -i -w $$ in the background<br/>log one line"]
    C -->|no, Darwin| W[warn, carry on]
    C -->|no, Linux| L[carry on]
    K --> R[launch]
    W --> R
    L --> R
    R --> E[launcher exits] --> Z[caffeinate exits by itself]
```

## Acceptance Criteria

- [x] `run.sh` on Darwin holds an idle-sleep assertion tied to its own PID,
  and it ends when `run.sh` exits.
- [x] `run.ps1` on Windows sets and keeps `ES_SYSTEM_REQUIRED` for its
  lifetime.
- [x] Launcher tests cover both.

## Standards Review

- TDD: the two `run.sh` behaviour tests and the `run.ps1` contract test were
  written first and went red on base (`caffeinate was never started`,
  `run.ps1 must call SetThreadExecutionState`).
- KISS: no new configuration, no new module. The change is one guarded block
  in each launcher.
- Windows launcher parity: `run.ps1` has the twin, guarded by
  `$script:VibeIsWindows`.
- Australian English throughout. `deno fmt` was run on the changed `.ts` files
  only, and `markdownlint-cli2` on `docs/DEPLOYMENT.md`.
- No new files outside this summary, so no audit entries are needed.

## Test Plan

Added to `worker/deno/tests/run_sh_launcher_test.ts`:

- `run.sh - holds an idle-sleep assertion tied to its own PID (Issue #5738)`:
  a stub `caffeinate` on `PATH` records its arguments, and they must be
  exactly `-i -w <launcher PID>`. The log line must be present. Red on base.
- `run.sh - a failing caffeinate never changes the launch (Issue #5738)`: a
  stub that exits 1 leaves the exit status at 0, and the container still
  launches.
- `run.sh - the real caffeinate assertion ends with the launcher (Issue #5738)`
  (Darwin only): with no stub, the host's own `caffeinate -i -w <PID>` is gone
  once the launcher has exited.

Added to `worker/deno/tests/run_ps1_launcher_test.ts`:

- `run.ps1 - holds ES_SYSTEM_REQUIRED on Windows for its lifetime (Issue #5738)`:
  a source-level contract that runs everywhere. The executable lines call
  `SetThreadExecutionState(` under an `if ($script:VibeIsWindows)` guard, with
  `ES_CONTINUOUS` (`2147483648`), through `Add-Type`. Red on base.
- `run.ps1 - takes no sleep assertion off Windows (Issue #5738)`: under
  `pwsh` on macOS or Linux, the launch succeeds and says nothing about
  idle sleep.

Also run: `shellcheck run.sh` (clean), a `pwsh` parse of `run.ps1` (0
errors), a `pwsh` check of the flag arithmetic and the `Add-Type` compile,
`deno check`, `deno lint` and `deno fmt --check` on both test files, and:

- `launcher_parity_test.ts`, `launcher_source_test.ts`,
  `run_sh_upgrade_test.ts` and `launcher_termination_test.ts`: 35 passed, 0
  failed.
- `run_sh_launcher_test.ts` filtered to Issue #5738, exit status, signals,
  upgrade, `LOG_DIR`, mounts, drain and watchdog: 10 passed, 0 failed.
- `run_ps1_launcher_test.ts` filtered to Issue #5738, mounts, exit status and
  Issue #1029: 8 passed, 0 failed.

The full launcher suites run in CI.

## Not checked

- The `SetThreadExecutionState` call itself was not run on Windows: no
  Windows host was available. The contract test and the `pwsh` compile of the
  P/Invoke signature cover it as far as a macOS host can.
