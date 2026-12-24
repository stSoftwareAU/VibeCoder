# PR summary: tests no longer execute a script this process is still writing

## Summary

Tests in the parallel pass that write a script and then run it now write it with
`writeExecutableScript`, so another test file's fork cannot hold the file open
and fail the run with "Text file busy".

- 70 test and test-support files changed; the write and the `chmod` beside it
  become one call.
- `createTestConfig` in `quality_gate_test.ts` is now async, because the helper
  is.

Closes #6158

## Spec

### Intent and Rationale

- The race needs a write descriptor in the test process. A short-lived child
  does the writing instead, as #6143 established.

### Essential Design Decisions

- Only files in the parallel pass changed. A script that is written but never
  executed keeps its plain write, such as the ShellCheck inputs in
  `pre_push_gate_test.ts`. A few that only need to look executable were converted
  with their neighbours.
- No rule is added to catch new cases; the issue asks for the conversion only.

### Undiscoverable Facts

- Scripts are now mode 0700 rather than 0755, which is what the shared helper
  sets. Every one is run by the user that wrote it.

## Evidence

- The race was not reproduced here; #6143 measured it at 49 failures in 3,000
  runs, and none in 6,000 with the helper.

## Test Plan

- The 67 changed suites ran together under `--parallel`, except
  `run_sh_launcher_test.ts`, which is in the serial pass. Six tests fail in this
  container, and the same six fail on `main` in it.
