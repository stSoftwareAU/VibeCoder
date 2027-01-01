## Summary

A timed-out callback hook lost everything it had printed when another process
still held its output pipe. Both callback runners now keep each chunk as it
arrives, so what the hook wrote is reported even if the pipe never ends.

- `container/vibecoder/src/run_callbacks.rs`: the stderr thread appends to
  shared bytes that `captured()` reads at any time. This is the runner whose
  test failed intermittently.
- `worker/deno/lib/subprocess_timeout.ts`: `runWithTimeout` with
  `captureOutputOnTimeout` drains the pipes itself and reports what has arrived.
  This is the runner the worker uses for real hooks.
- `docs/CALLBACKS.md`: says that output is still reported.
- `container/vibecoder/Cargo.toml` and `Cargo.lock`: version 0.12.0 → 0.12.1, a
  patch release for this fix. The Rust version gate requires a Rust change to
  carry a version above `main`'s.

Closes #6514

## Spec

### Intent and Rationale

- The output was handed over only at end of file, so one surviving holder of the
  pipe discarded all of it, not just the tail.
- The issue names the Rust file, but the TypeScript runner it copies had the
  same fault (its new test failed on the old code), and the file header says a
  change to the contract in one is made in the other.

### Essential Design Decisions

- The Rust chunks go into shared bytes, not through the channel `finish` waits
  on: a hook that never stops writing would otherwise keep `finish` from
  noticing its deadline.
- The TypeScript readers are not cancelled on timeout. Closing our end would
  break a process that is deliberately left running.
- Assumption: a hook that exits but leaves a background process holding its
  output also reports what it printed. It is still `timed_out`, exit 124.
- `runWithTimeout` callers without `captureOutputOnTimeout`, and the other
  callers of `waitForChildExit` (`gh_spawn.ts`, `git_timeout.ts`), behave as
  before.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@e97189ed0ab4 — since
  2026-12-31T11:00:48Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The two overlapping commits (`882d8e576453`, `a5f676b25c81`) replaced the
  single KILL pass the issue describes with `stop_tree`, which repeats KILL and
  covers the process group. A late `sleep` in the group is now stopped, but a
  process that left the group and its parent is not, and the output was still
  lost.

## Evidence

No visual surface changed. New and changed tests on the unfixed code:

```text
a_process_outside_the_hooks_tree_holding_stderr_does_not_lose_it
  left: "Timed out after 1000ms"   right: "Timed out after 1000ms\nstuck"
a_hook_that_leaves_its_stderr_held_is_timed_out
  left: "Timed out after 1000ms"   right: "Timed out after 1000ms\ngone"
subprocess_timeout - captureOutputOnTimeout keeps what was printed when a
process left behind holds the pipes (Issue #6514)
  AssertionError: stdout is not a pid: ""
```

All three pass with the fix.

## Test Plan

- Added `a_process_outside_the_hooks_tree_holding_stderr_does_not_lose_it` in
  `container/vibecoder/src/run_callbacks.rs` (Linux only: macOS has no
  `setsid`). The hook ignores TERM, and a `setsid` orphan holds stderr past the
  deadline after KILL. It also checks that the orphan really was still running.
- Added the test named in Evidence to
  `worker/deno/tests/subprocess_timeout_test.ts`, with the same kind of control.
- Changed `a_hook_that_leaves_its_stderr_held_is_timed_out`: it now expects the
  line the hook printed. The old value pinned the fault; the issue asks that
  "What a hook wrote before it was stopped is still reported when a late child
  holds the pipe past the deadline". The status and exit code checks are kept.
- Changed `a_child_holding_the_pipes_is_stopped_with_its_hook`: seeing the
  captured line no longer proves the child was stopped, so the test now checks
  the child's own pid. Its earlier assertions are kept.
- `an_orphan_of_a_running_hook_is_stopped_too` shares the new pid helper; what
  it asserts is unchanged.
- `a_hook_that_ignores_term_is_still_stopped`, the flaky test, is unchanged.
  With 8 busy-loop shells, all `run_callbacks` tests passed in 8 of 8 runs. That
  host has 21 cores, so the load was light and the issue's 4-core failure rate
  was not reproduced.
- Passed at version 0.12.1: the Rust version gate
  (`worker/deno/lib/rust_version_gate_cli.ts`), which failed at 0.12.0 with
  "Rust changes require a version above main's 0.12.0".
- Passed at version 0.12.1: `cargo fmt --check`,
  `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked`
  in `container/vibecoder`; `deno lint`, `deno fmt --check` and `deno check` of
  every TypeScript file in `worker/deno`.
- Passed at version 0.12.1, 669 tests with no failure:
  `subprocess_timeout_test.ts`, `run_callbacks_test.ts`,
  `run_callbacks_integration_test.ts`, `callback_conformance_rust_test.ts`,
  `git_timeout_test.ts`, `gh_spawn_test.ts`, and the test files in
  `worker/deno/tests` that refer to the Rust crate, its binary or the version
  gate.
- `./quality.sh` did not finish when run before the version bump, and was not
  run again after it. Every stage it printed passed (config integration and
  checkov were skipped), then a 900 s limit ended it during the unit suite. Run
  alone, the suite's parallel pass passed in 18m28s; the serial pass had no
  failure when a 23-minute limit ended it.

<!-- vibe-quality-gate-skipped required="1440s" remaining="1400s" -->
