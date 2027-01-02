## Summary

On Linux, a conformance hook that exceeds its limit is stopped with every
process it left, including a detached daemon or a process holding an exited
hook's output. Each hook runs under its own adopting `run-callback-hook`
process. A daemon from an earlier successful hook and unrelated processes
survive.

The merge keeps main's host failure hook and output capture. That hook calls
`run_hook` directly without adoption, retaining its host execution on Windows
and POSIX systems. Conformance hooks use the isolated runner. Its header now
carries `<status> <exit code> <JSON-escaped stdout>`, followed by a newline and
stderr, so the process boundary preserves both streams.

The callback documentation, security model and module comments distinguish
these paths. No crate-version change remains in the diff against main.

Closes #6574

## Design

`run_callbacks::exit_code` retains main's platform-specific exit-code conversion
for hooks and starters; the starter calls it instead of keeping a second copy.
`poll_exit` reaps adopted children, and `stop_tree` receives whether the
hook was already reaped so it never signals a reused pid. Windows retains the
same reaped guard and exposes `stop_tree` to the shared callback module.

```mermaid
flowchart TD
    C[callback-conformance] --> R[One runner per hook]
    R --> H[Hook and adopted descendants]
    R --> O[Status and both output streams]
    F[Host failure hook] --> D[Direct hook without adoption]
```

## Test Plan

- `container/vibecoder/tests/callback_conformance_cli.rs` covers detached
  daemons, held output, isolation from earlier hooks and bystanders, adopted
  child reaping, a killed runner and argument refusal. Its accepted runner
  expectation now includes the stdout header field; all exit and refusal
  assertions remain. The added `the_hook_runner_preserves_both_output_streams`
  checks a failing hook's quoted, multiline stdout and separate stderr.
- `container/vibecoder/src/run_callbacks.rs` retains the existing timeout,
  signal, redaction and environment assertions. The runner parser test now
  checks stdout as well as status, code and stderr, and rejects malformed
  headers. POSIX hook tests are gated to Unix because they use the
  Unix-only conformance helpers and shell scripts. The exit-status table pins
  main's normal, signalled and neither-code-nor-signal conversion (128 for the
  last case, rather than the starter's former 1). This new assertion targets
  the merged consumer regression; it is expected green on main's converter.
- `container/vibecoder/src/host_failure_hook.rs` retains its host document,
  environment and spawn-failure tests; the direct call avoids re-executing
  the Rust unit-test harness as a hook runner.
- `container/vibecoder/src/callback_conformance.rs` unit tests call the direct
  runner without adoption because test threads share one process.
- `container/vibecoder/tests/start_process_cli.rs` uses the scratch, process
  observation and bystander helpers moved to
  `container/vibecoder/tests/common/mod.rs`; its assertions remain.
- `worker/deno/tests/container_restart_program_6580_test.ts` creates an empty
  PATH directory for its missing-program case (#6603), retaining its assertions.
- Existing host-hook entry-point coverage remains in
  `worker/deno/tests/host_failure_hook_test.ts`; conformance parity coverage
  remains in `worker/deno/tests/callback_conformance_rust_test.ts`.

## Validation and Remaining Risk

This merge resolution has not run format, lint, type, compile, test or quality
checks: the milestone worker runs its gate after the staged handoff. Earlier
runs recorded in the superseded summary do not validate this merged tree.
macOS and Windows builds and live capability-security evaluation remain
unchecked in this pass. No test result or security-tabletop result is claimed
for the merge head.
