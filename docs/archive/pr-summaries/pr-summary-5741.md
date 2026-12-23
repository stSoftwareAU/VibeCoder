## Summary

The gates' environment tests now accept `__CF_USER_TEXT_ENCODING` on macOS and
still refuse it on Linux. macOS writes that variable into a process itself, so
the worker cannot strip it from the child. The allowlist check in
`worker/deno/tests/support/gate_child_env.ts` names it as a macOS-only,
platform-set exception, and new tests assert both platforms' contracts on any
host. No production behaviour changes. Closes #5741.

## Spec

### Intent and Rationale

- The issue offered two contracts: strip the variable, or name it as a platform
  exception. Stripping is not possible from the spawning side: the gates already
  spawn with `clearEnv: true` and a built environment, and macOS adds the name
  afterwards.
- The production comment in `worker/deno/lib/untrusted_command_env.ts` now
  records the contract beside the allowlist it qualifies.

### Essential Design Decisions

- The exception is keyed by platform, not global. On Linux the name could only
  have come from the worker, so it stays a leak there.
- The name is not in `ALLOWED_ENV_NAMES`: the worker never forwards its own
  copy, and a test pins that.
- `assertOnlyAllowlistedNames` takes the platform as an argument that defaults
  to this host, so Linux CI covers the macOS contract too.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5cc706a22336 — since
  2026-12-02T19:27:26Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The overlapping
  commit `e102176714c6` (#5762) changes nested-project type checks and does not
  touch the environment check.
- CPython's `test_subprocess.py` records the same behaviour: it ignores the
  `__CF_*` keys "MacOS insists on adding even when the environment in exec is
  empty".
- This run was on Linux, so the real `checkMergedTree` test was not run on a
  Mac. The macOS side is covered by passing `"darwin"` to the check with the
  name the issue reports.

## Evidence

Backend test change, no UI. Commands were run from `worker/deno`.

- Red, with the base branch's `gate_child_env.ts`:
  `deno test -A --no-check tests/gate_child_env_test.ts` gave 1 passed, 2
  failed. The first error was
  `the child inherited names the allowlist never granted: __CF_USER_TEXT_ENCODING`,
  the failure the issue reports.
- Green, with this change: the five test files listed in the Test Plan gave 174
  passed, 0 failed.
- `./quality.sh`: **failed on one test this PR does not touch**; every other
  stage that ran passed (config integration and checkov were skipped). The
  parallel unit pass gave 40422 passed, 1 failed. The failure is the live
  credential-mount probe in
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `PermissionDenied … lstat '/home/vibe/.vibe-coder/credentials/gh'`. It fails
  the same way on the untouched base commit `5cc706a2` in this sandbox, and open
  issue #6082 tracks it.
- The gate stops at that failure, so the serial unit pass was run separately
  with `deno task test:unit --serial-only`: 1040 passed, 0 failed.

Issue numbers the diff adds as provenance:

- #5741: checkMergedTree's allowlisted-environment test fails on macOS: the
  child sees `__CF_USER_TEXT_ENCODING` (Issue #4659 contract)

## Test Plan

- Added `worker/deno/tests/gate_child_env_test.ts`:
  - macOS accepts `__CF_USER_TEXT_ENCODING` (red on base).
  - Linux refuses it by name, with the same report minus that name accepted as
    the control. This pins existing behaviour, so it is green on base.
  - The macOS exception covers that one name: the parent credential and another
    `__CF_` name are still refused, and the refusal lists only them (red on
    base).
- Added one test to `worker/deno/tests/untrusted_command_env_test.ts`: the
  parent's `__CF_USER_TEXT_ENCODING` is never forwarded. It pins existing
  behaviour, so it is green on base.
- No existing test or assertion was edited or removed. The shared check keeps
  its other permitted names, and its two callers,
  `worker/deno/tests/milestone_merge_gate_test.ts` and
  `worker/deno/tests/milestone_resolution_gate_test.ts`, pass unchanged.
- Also run: `worker/deno/tests/untrusted_spawn_env_test.ts`. It has its own copy
  of the name check, which was left alone: the issue reports no macOS failure
  there, and none could be checked from Linux.
- Not done: a run on a macOS host.
