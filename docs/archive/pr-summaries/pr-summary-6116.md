# PR summary: tests that fail on a slow host or leave files behind

## Summary

Five test faults, none of them in worker behaviour.

- **Fixed waits (#6116).** `waitForRecord`, `waitForFile` and `waitUntil` share
  one bounded wait, `tests/support/poll.ts`: quick first checks, exponential
  backoff to 100 ms and a 5 minute limit. A timeout names what was awaited and
  for how long. The launcher parity test checks each hard-kill epoch against
  that launch's own start and end instead of a 60 s window.
- **Run-credential suites (#5963).** `settle()` uses the same wait instead of a
  count of event-loop yields, so `agent_run_credential_5879_test.ts` returns to
  the parallel pass.
- **Reaper tag read (#6063).** The test waits for a line from the child before it
  reads the child's environment.
- **Growth checks (#6163).** `cross_file_anchors_test.ts` counts the characters
  the scan reads instead of comparing two timings.
- **Leaked directories (#5981).** Both label-collector suites keep everything in
  one directory per test and remove it.

Closes #6116
Closes #5963
Closes #6063
Closes #6163
Closes #5981

## Spec

### Intent and Rationale

- A slow host should make a test slower, never red. Each fix removes the clock or
  the race from the verdict; no assertion about worker behaviour is relaxed.

### Essential Design Decisions

- A wait that gives up now throws instead of returning `false`, so a caller that
  ignored the result can no longer pass over a timeout.
- `crossFileAnchorLinks` reads links with a small scanner, because a regex cannot
  report its work, and reuses `splitMarkdownCode` for code spans.
- One test in `stream_lock_blank_test.ts` relied on the old 2 s limit running
  out. It now waits for the two claims it expects.

### Undiscoverable Facts

- #6063: `spawn()` can return before the kernel has put the new program's
  environment in place. In 2,000 spawns, 1,418 immediate reads of
  `/proc/<pid>/environ` came back empty and all 1,418 were correct 20 ms later.
  The original failure itself was not reproduced through the test.

## Evidence

- With link text allowed to run past `[`, the two counted link-text checks fail.
- On 300,000 random link-shaped inputs the new scanner and the old regex differed
  on 41. The five printed all held an unpaired double backtick, which the old
  regex wrongly blanked as an empty code span.

## Test Plan

- New: `poll_test.ts` and `hard_kill_epoch_test.ts`, both on a fake clock or
  fixed readings.
- Changed: the suites that use the shared waits, the two label-collector suites
  and the anchor suite.
