## Summary

Timeouts now await identity-checked descendant cleanup in `runWithTimeout` and
`commandOutputWithTimeout`, so a terminating shell does not leave its captured
compiler or test children running. Streaming subprocesses retain their timeout
signal, with a positive-budget regression. Closes #6260.

## Spec

### Intent and Rationale

- Capture descendants before signalling the parent, retaining their start tokens
  across reparenting. Reuse `pid_guard` identity checks and extract the existing
  agent-account signal fallback into `signalWorkerProcess`.

### Essential Design Decisions

- `cleanupTimedOutChild` owns TERM, grace, KILL and bounded survivor checking.
  Descendant identities are rechecked before each signal and permission retry;
  unidentified or reused PIDs are left alone. Signals target positive PIDs.
- PID probes and cleanup signals use leaf timeouts, preventing recursion through
  `pid_guard` → `commandOutputWithTimeout` → cleanup. The memory guard uses the
  same signal helper, retaining its five-second permission-command bound.
- Cleanup probes initially share the grace plus three seconds, with 500 ms
  probes and 500 ms permission retries. A fresh three-second probe allowance
  starts after grace. The final survivor check allows one second. Probe/signal
  failures are logged while the caller still reports a timeout.
- Discovery checks the unreaped parent before and after its snapshot. TERM
  signals the parent then descendants in reverse depth-first postorder:
  ancestors precede their own descendants, without a global depth ordering.
  Discovery refreshes from identified survivors before KILL. Zombies count as
  stopped; their reaping belongs to the operating system.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@94e953473540 — since
  2026-12-27T13:08:11Z (issue opened) — NOT verified: `child.kill` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- Classification: **actionable**. Independently queried main commits since the
  issue opened for `subprocess_timeout.ts`, `pid_guard.ts`,
  `merge_fast_checks.ts` and `INTENT.md`; all four queries returned no commits.
  `INTENT.md` is absent. The initial branch matched main and had no delivery.
- The real-process regressions failed in all four cases against the unfixed main
  code: the descendant remained running after the timeout call settled.
- Retry reproduction: the new streaming regression failed at the reviewed head
  because `sleep 60` remained running beyond a 50 ms timeout. Reversing sibling
  discovery made three original cleanup tests fail only on signal-call order.

## Evidence

Backend only. Real shells use a FIFO readiness handshake and isolated temporary
fixtures; deterministic tests cover reuse, missing identities, exit races,
permission fallback, failed signals and persistent survivors. These assert fake
OS process state and emitted diagnostics, with both sibling discovery orders
covered, rather than mock call transcripts. Read the subprocess-timeout manual
section in `docs/INTERNALS.md`; that manual is updated in this branch.

#6260: Timed-out commands leave their own children running: runWithTimeout
signals only the direct child.

```mermaid
flowchart LR
    A[Timeout] --> B[Snapshot and fingerprint descendants]
    B --> C[TERM parent then descendants]
    C --> D[Bounded grace]
    D --> E[Recheck identities and KILL survivors]
    E --> F[Bounded survivor check]
    F --> G[Settle timeout result]
```

## Test Plan

- Added `worker/deno/tests/subprocess_descendants_6260_test.ts`: both public
  wrappers stop descendants, including one ignoring TERM. Four failures on
  unfixed main became four passes after the fix. Cleanup checks fixture identity
  before killing any leftover process.
- Added `worker/deno/tests/subprocess_cleanup_6260_test.ts`: deterministic tests
  covering retained identities, reuse before TERM/KILL, missing identities,
  process exit, discovery/signal failures, agent permission retry, invalid group
  IDs and bounded checking after failed KILLs.
- Targeted run: **256 passed**, including both new suites and the existing
  timeout/deadline, PID-guard, merge-fast-check and worker-memory-guard suites.
  This was the pre-review run. Output capture, timeout exit 124, thrown timeout
  errors, pipe cancellation and deadline regressions passed.
- Retry changes: restored `signal: controller.signal` in
  `spawnCommandWithTimeout`. Added a real `sleep` regression to
  `spawn_timeout_callers_4251_test.ts`: a positive budget causes SIGTERM and
  exit within a bounded observation, with fixture cleanup on failure. The
  existing zero-budget no-spawn regression remains unchanged.
- Reworked the cleanup tests to assert stopped owned processes, running
  reused/unidentified processes and diagnostics on discovery/signalling
  failures. Permission fallback tests assert fake OS outcomes. Real descendant
  regressions also cover nested shells with queued commands.
- Retry validation: **84 passed**, using `deno test --frozen --allow-all` with
  stdin from `/dev/null` over `subprocess_cleanup_6260_test.ts`,
  `subprocess_descendants_6260_test.ts`, `spawn_timeout_callers_4251_test.ts`,
  `subprocess_timeout_test.ts` and `subprocess_deadline_4247_test.ts`. Type
  checking ran with these tests; lint and formatting of changed TypeScript files
  passed.
- Prior validation: `deno check` on changed modules and new tests passed.
- Prior validation: formatting, lint and `deno task check:manifests` passed; the
  latter reported 975 passed and one ignored. Registered both new modules in the
  sweep ledger.
- Pre-review `timeout 900 ./quality.sh < /dev/null`: **passed with skipped
  checks**. Full unit tests, lint, type checks, formatting, completeness,
  Markdown, Mermaid, Semgrep and gitleaks passed.
- Retry `deno task pr-summary-check --base origin/main`: zero blocked gates;
  acceptance closure, independent review and reproduction-status gates were not
  checked because issue-body and label inputs were not supplied.

## Merge verification

CI and independent PR review remain pending. Fixes are committed locally for the
worker to verify and push.

## Not checked and risks

Config integration was skipped because the local config was unavailable. Checkov
was skipped because its pinned executable/container image was unavailable to the
gate. Live agent-account signalling and macOS were not exercised; permission
handling has deterministic coverage. Processes escaping before the snapshot
remain outside this cleanup's coverage. No push was assigned.

## PR #6271 review fixes

- Both public wrappers track child status independently of pipe drainage. Reaped
  children cannot authorise PID discovery; parent identity is checked before and
  after snapshots. The leaf cleanup recognises Deno's specific
  already-terminated TypeError, preserving the timeout error.
- Stop waiting shells before tools, and refresh discovery before KILL. Capture
  failures are isolated per PID. Probe-budget exhaustion propagates as a timeout
  and cannot prevent owned-handle SIGKILL.
- Branch outcomes: the cleanup suite covers a reaped/reused parent, reuse during
  discovery, individual capture failure, failed probes with owned-handle KILL,
  and newly spawned descendants of TERM survivors. Existing tests retain reuse,
  permission, discovery and signal failure protection. The real-process suite
  exercises both public wrappers with normal, TERM-ignoring and queued commands.
- Regression evidence against the reviewed PR head before these fixes: the
  reaped/reused-parent and original individual-capture tests failed (9 passed, 2 failed).
  This is not a red run against main. The original capture fixture failed on
  final survivor probing and did not prove capture continued after failure; the
  current fixture fails the first visited PID and checks the later PID stops.
  The original owned-handle failure fixture already
  passed on that head; it pins preserved behaviour.
- Read and updated the subprocess timeout section in docs/INTERNALS.md.

- Review-fix validation: targeted test:unit run passed 91 tests across
  worker/deno/tests/subprocess_cleanup_6260_test.ts,
  worker/deno/tests/subprocess_descendants_6260_test.ts,
  worker/deno/tests/subprocess_timeout_test.ts,
  worker/deno/tests/subprocess_deadline_4247_test.ts and
  worker/deno/tests/spawn_timeout_callers_4251_test.ts. Changed TypeScript
  formatting and lint passed.
- Observed Deno's real reaped-handle error using a completed true child:
  TypeError: Child process has already terminated.

- Direct deno check passed for both changed modules and both changed test files.
  The first review-fix full gate failed on a missing explicit boolean return and
  the signal-recording test's too-narrow type; both were corrected before
  rerunning the gate.

- Final review-fix `timeout 1050 ./quality.sh < /dev/null`: passed with skipped
  checks. Full Deno tests, lint, type checking, formatting, completeness,
  Markdown, Mermaid, Semgrep and gitleaks passed. Config integration was skipped
  because the local config was unavailable; Checkov was skipped because its
  pinned executable/container was unavailable.
- Final summary checker: zero blocked gates; acceptance closure, independent
  review and reproduction status were not checked without metadata inputs.


## Further PR #6271 review fixes

- Owned-child grace now depends on the exit callback and clock, independently
  of PID probes. After exit, descendant-probe failures are reported inside the
  grace loop and cannot prematurely end it. Identity guards, refreshed
  discovery, probe budgets and bounded survivor checking remain in place.
- Replaced the zero-grace signal transcript assertion with simulated process
  outcomes: graceful shutdown completes without forced termination, while a
  TERM-ignoring child is stopped at the grace deadline. Both cases cover probes
  failing initially and failing after TERM. The new test failed against the
  reviewed PR head with forced termination at 0 rather than 200 ms; this is
  review-head regression evidence, not red on main.
- Capture-failure coverage now fails PID 30, visited first, and asserts PID 20
  is stopped afterwards. Discovery fixtures return fresh arrays so reverse
  traversal cannot change a later snapshot's order.
- Branch outcomes: the owned-child grace regression covers a live child,
  graceful exit with no captured identities, continued waiting after failed
  survivor probes, and grace expiry with forced termination. Existing cleanup
  tests cover an exited parent with surviving descendants and normal survivor
  checks. All are in worker/deno/tests/subprocess_cleanup_6260_test.ts.
- Checked both production callers in subprocess_timeout.ts (waitForChildExit
  and commandOutputWithTimeout); both already supply the child-status callback.
  Read and clarified the subprocess timeout manual in docs/INTERNALS.md.
- Targeted test:unit run passed: 54 parallel and 37 serial tests across the
  cleanup, descendants, timeout, deadline and streaming caller suites named
  above. The corrected capture test passes on the reviewed head because its
  production fix was already present; the fixture now guards the intended order.

- This review's final `timeout 1050 ./quality.sh < /dev/null` passed with
  skipped checks: config integration and Checkov. Deno tests, lint, type
  checking, formatting, completeness, Markdown, Mermaid, Semgrep and gitleaks
  passed. No push was performed.
- This review's summary checker reported zero blocked gates and three not
  checked: acceptance closure, independent review and reproduction status
  lacked issue-body/label metadata.
