# A check this host cannot run no longer discards finished work

## Summary

Workers finished issues and then lost the work at the push step, because the
pre-push gate refused a push whenever a CI check could not run in the worker's
container (Issue #6595).

- Unit tests whose CI warm-up fails on this host are left to CI.
- A CI cargo command whose toolchain, component or `--target` is not installed
  here is left to CI.
- Each prints a `[PRE_PUSH_WARNING]`, is not counted as run, and does not stop
  the checks after it, the secret scan included.
- The message names the error, not the banner a program prints before it.
- The image now carries Rust's `wasm32-unknown-unknown` standard library.

## Spec

### Intent and Rationale

- Owner direction (1 January 2027): the worker must heal itself, and processing
  one GitHub issue must not take the worker out.

### Essential Design Decisions

- These two cases are permanent on a host, so a retry only repeats the loss. CI
  has the missing part and judges the pull request.
- Faults that can clear stay as they were: a full disk, a timeout, a network
  refusal, or a toolchain the probe finds missing still hold the push.
- A warm-up broken by the push itself is now found by CI, not before the push.

### Undiscoverable Facts

- On 1 January 2027 two hosts lost finished work this way on three issues. One
  issue had reached attempt 18.

## Test Plan

- `pre_push_gate_test.ts`: a failing warm-up leaves the unit tests to CI with
  the cause named; a missing toolchain, component or target leaves that command
  to CI and the next cargo check still runs.
- The changed `rust.sh` was run in the current worker image: compiling for
  `wasm32-unknown-unknown` failed before it and passed after it.
