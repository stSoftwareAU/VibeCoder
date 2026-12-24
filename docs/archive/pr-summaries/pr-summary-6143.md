# Conformance hooks no longer fail with "Text file busy", and the report says why a hook never started

## Summary

The callback conformance fixture wrote each hook script inside the worker
process and executed it straight away. Under `deno test --parallel` that
sometimes failed with `Text file busy`, and the report printed only
`spawn_failed(exit -1)`. The scripts are now written by a short-lived child
process, and every conformance check prints the spawn error of a hook that never
started. The Graft smoke test from the issue comment had the same fault and uses
the same writer. Closes #6143.

## Spec

### Intent and Rationale

- `deno test --parallel` runs test files as threads of one process. When another
  thread forks during the write, its child holds the write descriptor until it
  execs, and executing the script in that window fails with `ETXTBSY`.
- Writing from a child removes the cause: this process never holds a write
  descriptor to the script. A retry on `ETXTBSY` would only have hidden it.

### Essential Design Decisions

- `writeExecutableScript` (`worker/deno/lib/executable_script.ts`) passes the
  content as an argument, so it is for small scripts and never for secrets.
- `result-unchanged-by-callback-fault` now fails when one of its hooks never
  started. It used to accept any status other than `ok`, so it could pass
  without its hostile hook having run.
- `runCallbackConformance` takes an optional `run`, passed to the seam the
  production runner already has. The command does not set it; the tests use it
  to break the fixture's own hooks.
- Other test files that write a script and execute it are separate work, filed
  as #6158.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5578917b43f7 — since
  2026-12-23T22:28:24Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The original failing runs did not record the spawn error, so the cause is
  confirmed by reproducing the failure, not from those runs.

## Evidence

Backend and test change only; no UI file is touched.

A throwaway script ran `writeHook` and then the hook through `runWithTimeout`
while eight worker threads kept starting processes:

| Writer                     | Runs  | `Text file busy` |
| -------------------------- | ----- | ---------------- |
| `Deno.writeTextFile` (old) | 3,000 | 49               |
| Child process (this PR)    | 6,000 | 0                |

The error text from the old writer was
`Failed to spawn '…': Text file busy (os error 26)`.

```mermaid
sequenceDiagram
    participant A as Thread A (conformance test)
    participant B as Thread B (another test)
    participant K as Kernel
    A->>K: open script for writing
    B->>K: fork (child inherits the descriptor)
    A->>K: close script
    A->>K: exec script
    K-->>A: ETXTBSY, recorded as spawn_failed
    B->>K: exec (inherited descriptor closes)
```

Issue numbers added by the diff:

- `#6143`: callback_conformance test fails intermittently under the parallel
  unit run (hook recorded as spawn_failed), and the report hides the spawn error

## Test Plan

- `worker/deno/tests/executable_script_test.ts` (new): content arrives byte for
  byte and the script runs; a failed write names the path and the shell's cause;
  and, on Linux, this process never holds the script open for writing. That last
  test blocks the writer on a FIFO and lists this process's descriptors, so it
  does not depend on timing. It failed with the helper body set to
  `Deno.writeTextFile` and passes with the child writer.
- `worker/deno/tests/callback_conformance_test.ts`: the unspawnable-hook test
  keeps its assertions and also requires the path and
  `No such file or directory`; it failed on the old report. A new test removes
  the execute bit from one fixture hook in each of the other five checks and
  requires `Permission denied` in each, with the two ordering checks passing as
  the control.
- `worker/deno/tests/graft_smoke_6017_test.ts`: only the way the fake `graft` is
  written changed; every assertion is unchanged.
- `docs/audits/lib-sweep-coverage/top-up-6143.json` claims the new module, as
  `worker/deno/tests/lib_sweep_coverage_test.ts` requires.
- `deno task test:unit` on the three test files above: 22 passed, 0 failed.
- `deno task check:manifests`: 954 passed, 0 failed, 1 ignored.
- `./quality.sh`: passed in 19 minutes, with no `Text file busy` in its output.
  The gate skipped two stages itself: config integration (no `.config.json`) and
  checkov (not installed here; CI runs it).
- Not checked: macOS. The descriptor test needs `/proc`, so it runs on Linux
  only.
