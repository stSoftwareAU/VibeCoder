# The fleet secret scan reads three spellings of a network call it used to miss

## Summary

The deterministic scan of workflow changes (`scanSecretExposure`) reported
nothing for three spellings of an outbound call. All three now fire:

- **A leading word (Issue #6019):** a network command behind `while`, `until`,
  `elif`, `{`, `timeout` or `nice` is recognised, with the options and operands
  of `timeout`, `nice` and `time` skipped.
- **A backslash in the host (Issue #6020):** when a URL's authority continues
  after a backslash, the host is reported as unreadable. It used to read the
  part before the backslash as the host.
- **An inline proxy (Issue #6021):** `http_proxy`, `https_proxy` and
  `all_proxy` (any case) assigned in front of a network command, or after `env`,
  are judged as a `--proxy` value is.

Closes #6019

Closes #6020

Closes #6021

## Spec

### Intent and Rationale

- Each gap let a fleet PR add an outbound call with a run-time target while the
  scan stayed silent.

### Essential Design Decisions

- The wrapper operand rules moved out of `commandIndex` into `wrapperEnd`
  (`worker/deno/lib/shell_command_words.ts`), so both walks share them. It also
  reads `nice --adjustment`.
- An escaped quote after a host still ends the URL, unless an `@` follows before
  the authority could end.
- An empty proxy value turns the proxy off, so it is silent.

### Undiscoverable Facts

None.

## Evidence

Backend change only; no UI. With the library change removed, the three new
positive tests fail; with it, they pass. The scan's behaviour is documented in
the module comment of `worker/deno/lib/fleet_review_secret_scan.ts`, which is
updated.

## Test Plan

- `worker/deno/tests/fleet_review_secret_scan_test.ts`: six new tests, a firing
  and a silent one for each issue. No existing test was edited.
- The test files that use `shell_command_words.ts` pass, except
  `checkAwsEmulatorInCI - unreadable nested directory`, which cannot pass as
  root (this container) and is unrelated.
- Not run locally: the full `./quality.sh`. CI runs it.
