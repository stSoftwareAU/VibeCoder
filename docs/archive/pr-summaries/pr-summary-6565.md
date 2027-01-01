## Summary

The `loop.sh` case of `launcher_process_start_test.ts` could start removing its
directory while a `mkdir` that `loop.sh` had started was still writing there.
The launcher now starts with a second copy of the stderr pipe that everything it
starts inherits, so the case returns only when all of them have ended.

Closes #6565

## Spec

### Intent and Rationale

- The case SIGKILLs `loop.sh` alone, then read the end of its stderr pipe as
  "every process has ended". `loop.sh` runs
  `mkdir -p "${LOOP_LOG_DIR}" 2>/dev/null` straight after the `log-dir` call the
  case waits for. That `mkdir` holds no stderr, so it could outlive the run and
  write under the directory being removed.
- The launcher is started by `bash -c 'exec "$@" 9>&2'`. Descriptor 9 survives a
  `2>/dev/null`, so the kernel closes the pipe only when the last process is
  gone.
- `killProcessTree` was not used: it samples the tree with `pgrep`/`ps`, ignores
  probe timeouts, and does not wait for a killed process to be gone, so it gives
  no guarantee on a loaded host.

### Essential Design Decisions

- The remove is not retried and its errors are not caught, as the issue asks.
- `exec` keeps the process id, so the SIGKILL still reaches the launcher itself.
- `prepareLoop` takes the name of the file to wait for before the kill (default
  `probe`, as before). The new case waits for its stub `mkdir` to start, so the
  kill always lands while that command is running.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@e6cdf911051f — since
  2027-01-01T07:08:17Z (issue opened) — NOT verified. Checked by hand through
  the commits API: no commit since then touches
  `worker/deno/tests/launcher_process_start_test.ts`, `loop.sh` or `INTENT.md`.
  Classification: **actionable**.
- The original error did not recur in 32 runs of the unfixed `loop.sh` case
  beside 60 busy-loop shells on 21 cores, so the new test holds the `mkdir` open
  instead of relying on load.

## Evidence

Test-only change; no UI surface.

- Without descriptor 9, the new case fails on its own assertion:
  `a mkdir loop.sh started was still to write when the run returned`. The stub
  then recreates the removed directory under `/tmp`. With it, the case passes.
- Under load: the whole file (five cases) passed 10 of 10 runs beside 42
  busy-loop shells on 21 cores (load average 44), with no directory or process
  left behind.
- Issue numbers cited:
  `#6242: Move process starting and its allow-lists to Rust`; `#6565`: this
  issue;
  `#6603: container_restart_program_6580_test fails where vibecoder sits beside deno (the worker container)`.

```mermaid
sequenceDiagram
    participant T as test
    participant L as loop.sh
    participant M as mkdir (stderr discarded)
    T->>L: start, fd 9 = stderr pipe
    L->>M: start, inherits fd 9
    T->>L: SIGKILL
    Note over T,M: before: stderr ended here and the directory was removed
    M->>M: write, exit (closes fd 9)
    T->>T: stderr ends, run() returns, directory removed
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — The case cannot leave a writer behind in `dir` after `run()`
  returns, shown by a test that fails on the current code under load (for
  example with busy-loop shells beside it). — evidence:
  `worker/deno/tests/launcher_process_start_test.ts::loop.sh - nothing it started is still writing once the run returns (Issue #6565)`
  — reviewer: met
- **met** — The full unit suite passes this case under load. — evidence:
  `worker/deno/tests/launcher_process_start_test.ts` passed in the gate's full
  parallel pass (41912 passed; the one failure is #6603, another file) and 10 of
  10 times beside 42 busy-loop shells — reviewer: partial — reason: the reviewer
  saw only the diff and asked for a recorded full-suite run; it was run
  afterwards
- **unrequested** — the descriptor 9 start also applies to the `loop.ps1` case —
  reviewer: unrequested — reason: both cases share `prepareLoop`, and the same
  early return applied to both

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no violation found. Checked: dummy and "how" tests, a test able to
  fail on the wrong input, no existing assertion removed or weakened, doc
  placement and accuracy, host state and temporary paths, macOS shell
  portability, signals, fail loud, Australian English, scope. Its optional note
  that the manifest entry and file header did not name the new case is applied
  in this diff

## Test Plan

- Added
  `loop.sh - nothing it started is still writing once the run returns (Issue #6565)`
  to `worker/deno/tests/launcher_process_start_test.ts`. A stub `mkdir` waits
  until `loop.sh` is dead, stays a further second, then writes. The case asserts
  that it started, and that it had finished when the run returned.
- No existing assertion changed. The four Issue #6242 cases keep theirs and
  pass.
- `worker/deno/lib/integration_test_manifest.ts`: only the entry's reason text
  changed; `worker/deno/tests/integration_test_manifest_test.ts` passes.
- `./quality.sh`: **failed** on one test, with every other check that ran
  passing. `worker/deno/tests/container_restart_program_6580_test.ts` "a
  recorder that cannot start the program fails loud and prints no interval" got
  exit 0, expected 1. It fails the same way run alone, this diff does not touch
  it, and it is tracked by the open #6603: this container has `vibecoder` in the
  same directory as `deno`.
- Not run: the gate's serial pass (51 tests, skipped because the parallel pass
  failed), `checkov` (not installed here) and macOS. The remaining risk is a
  future launcher that closes inherited descriptors, which would bring the early
  return back.
