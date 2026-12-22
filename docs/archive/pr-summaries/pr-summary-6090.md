## Summary

Agent-backed Priority 1.x handlers (PR feedback, CI fix, spelling fix, planning
and the other agent passes) now log the per-minute `[liveness] run-pressure`
line while they run. Until now only issue runs logged it (Issue #4815), so the
guest that froze in this PR-feedback run left no reading after the handler
started, and the report said **Last liveness tick:** `not in the log tail`. The
next hard kill in one of these handlers will carry the guest's last memory and
pressure reading.

This PR does not find or fix what wedged the container. That needs the evidence
kept only in GRQ-3's `~/logs/hard-kill-archive/`, which this container cannot
read. Part of #6090.

## Spec

### Intent and Rationale

- The run froze about three minutes into its agent turn, and the report could
  not say whether the guest was short of memory. The pressure line is what
  answers that, and the hard-kill facts already read it back from the log tail
  (`hardKillLastLivenessTick`).
- The wrap lives in `executePriorityHandler`, the single dispatcher both the
  serial ladder and the maintenance lane use, and keys off the existing
  `agentBacked` flag. It does not list the handlers a second time.

### Essential Design Decisions

- `withRunPressureTicks` in `worker/deno/lib/liveness_guard.ts` stays the only
  implementation. Production defines one `runPressure` wrapper and uses it for
  both `processIssue` and the new `RunCoreDeps.withRunPressureTicks`.
- Non-agent handlers (branch updates, auto-merge, sweeps) are not wrapped. They
  are short, and a line a minute from each would only add noise.
- The dependency is optional, like `agentRunActivity`. When it is absent, the
  handler runs exactly as before.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@110048435c69 — since
  2026-12-22T09:11:50Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**.
- The wedged run (`vibe-mxyfrw49-fd1553`, container `vibe-coder-21496`) was
  handling PR feedback on GRQ-AutoTrader#9314, a Rust repository. It claimed
  feedback comment 7935072007 at 08:25:09Z, and the log went silent at
  08:28:28Z.
- The `stSoftwareAU/GRQ-VibeCoder-logs` record for this run holds no transcript
  and no worker log. Its `workerLog.absentReason` says no lines were tagged
  `unknown#0`. So the cause of the freeze was not read anywhere.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    D[executePriorityHandler] --> A{handler.agentBacked and deps.withRunPressureTicks?}
    A -- yes --> W["withRunPressureTicks: [liveness] run-pressure now and every 60s"]
    W --> E[handler.execute]
    A -- no --> E
    W -. read back on next start .-> H[hard-kill report: Last liveness tick]
```

Issues cited in the diff:

- #4815: Hard kill: container wedged in completion (watchdog)
- #6090: Hard kill: container wedged in pr-feedback (watchdog)

## Reproduction

- **symptom** — a guest that froze during a PR-feedback agent turn left no
  `[liveness] run-pressure` line, so the hard-kill report read
  `not in the log tail`
- **status** — `partial` — reason: the regression test was observed failing
  before the `run_core.ts` change (PR feedback and CI fix ran unwrapped) and
  passing after it, but the container wedge itself was not reproduced. Its cause
  is unknown, and the evidence is only on GRQ-3.
- **regression test** —
  `worker/deno/tests/run_pressure_handler_6090_test.ts::runCoreLoop runs agent-backed handlers inside withRunPressureTicks and leaves the others unwrapped (Issue #6090)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — a container wedged and the launcher watchdog reaped it, so the
  run never released its claim — evidence:
  `worker/deno/tests/run_pressure_handler_6090_test.ts::runCoreLoop runs agent-backed handlers inside withRunPressureTicks and leaves the others unwrapped (Issue #6090)`
  — reviewer: partial — reason: the diff only adds diagnostics (the next hard
  kill in PR feedback or a CI fix will carry a last liveness tick); it does not
  fix the wedge or change that a reaped run never releases its claim, because
  the cause is in `~/logs/hard-kill-archive/` on GRQ-3, which an operator on
  that host must read.

## Test Plan

- New `worker/deno/tests/run_pressure_handler_6090_test.ts`:
  - **Production wiring:** `createProductionRunCoreDeps` exposes
    `withRunPressureTicks`, which logs a line starting `[liveness] run-pressure`
    while the wrapped work is still in flight, and returns the work's value.
    Before the wiring it failed: `withRunPressureTicks` was undefined.
  - **Loop dispatch:** `runCoreLoop` runs PR Feedback and CI Fix inside the
    injected `withRunPressureTicks`, and runs Update PR Branches (not agent
    backed) outside it. All three ran (positive control). Before the
    `run_core.ts` change it failed with `prFeedback: false, ciFix: false`.
  - **No dependency:** without `withRunPressureTicks`, the loop calls PR
    Feedback then CI Fix (asserted as exactly `["prFeedback", "ciFix"]`) and
    logs no error (asserted as exactly `[]`). With the `run_core.ts` guard
    changed to call `deps.withRunPressureTicks!` unconditionally, this test
    failed: the error log was not empty.
- No existing test was edited.
- `deno test -A tests/run_pressure_handler_6090_test.ts`: 3 passed, 0 failed.
- `deno task test:unit` on `run_pressure_handler_6090_test.ts`,
  `run_pressure_wiring_4815_test.ts`, `run_core_watchdog_test.ts`,
  `hard_kill_guest_facts_test.ts` and `handler_watchdog_scope_test.ts`: 76
  passed, 0 failed. `deno fmt`, `deno lint` and `deno check` were clean on the
  changed files.
- `./quality.sh` on the head failed on one stage, `deno tests`: the parallel
  pass had 40244 passed and 1 failed. The failure is
  `worker/deno/tests/credential_isolation_5849_test.ts:763` (live, optional),
  with `PermissionDenied ... lstat '/home/vibe/.vibe-coder/credentials/gh'`. It
  fails inside agent runs whatever the branch, and open issue #6082 already
  tracks it. That failure stopped the serial pass, so I ran it separately:
  `deno task test:unit --serial-only` had 1020 passed and 0 failed. Every other
  stage passed, except config integration and checkov, which were skipped as
  they usually are.
