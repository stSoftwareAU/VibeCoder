## Summary

Timeouts now await identity-checked descendant cleanup in `runWithTimeout` and
`commandOutputWithTimeout`, so a terminating shell does not leave its captured
compiler or test children running. Closes #6260.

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
- Cleanup probes share the grace plus three seconds, with 200 ms probes and 500
  ms permission retries. The final survivor check allows one second.
  Probe/signal failures are logged while the caller still reports a timeout.
- Discovery is a snapshot, covering descendants still in the tree when it runs.
  Zombies count as stopped; their reaping belongs to the operating system.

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

## Evidence

Backend only. Real shells use a FIFO readiness handshake and isolated temporary
fixtures; deterministic tests cover reuse, missing identities, exit races,
permission fallback, failed signals and persistent survivors.

#6260: Timed-out commands leave their own children running: runWithTimeout
signals only the direct child.

```mermaid
flowchart LR
    A[Timeout] --> B[Snapshot and fingerprint descendants]
    B --> C[TERM descendants and parent]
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
- Added `worker/deno/tests/subprocess_cleanup_6260_test.ts`: eight deterministic
  tests covering retained identities, reuse before TERM/KILL, missing
  identities, process exit, discovery/signal failures, agent permission retry,
  invalid group IDs and bounded checking after failed KILLs.
- Targeted run: **256 passed**, including both new suites and the existing
  timeout/deadline, PID-guard, merge-fast-check and worker-memory-guard suites.
  Existing tests were not edited. Output capture, timeout exit 124, thrown
  timeout errors, pipe cancellation and deadline regressions passed.
- `deno check` on changed modules and new tests: passed.
- Formatting, lint and `deno task check:manifests`: passed; the latter reported
  975 passed and one ignored. Registered both new modules in the sweep ledger.
- `timeout 900 ./quality.sh < /dev/null`: **passed with skipped checks**. Full
  unit tests, lint, type checks, formatting, completeness, Markdown, Mermaid,
  Semgrep and gitleaks passed.
- `deno task pr-summary-check`: passed, with zero blocked or unchecked gates.

## Merge verification

CI and independent PR review remain pending.

## Not checked and risks

Config integration was skipped because the local config was unavailable. Checkov
was skipped because its pinned executable/container image was unavailable to the
gate. Live agent-account signalling and macOS were not exercised; permission
handling has deterministic coverage. Processes escaping before the snapshot
remain outside this cleanup's coverage. No push was assigned.
