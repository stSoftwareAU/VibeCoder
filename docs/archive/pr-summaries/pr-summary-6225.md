## Summary

Clarified hard-kill diagnosis and the memory guard's subprocess fallback in
`docs/TROUBLESHOOTING.md`. The reported container wedge remains undiagnosed;
this change supplies investigation guidance, not a runtime fix.

Part of #6225

## Spec

### Intent and Rationale

- Correlate evidence before changing guard behaviour. The public report's 198
  MiB reading and host pressure do not identify the blocking operation.
- Existing process helpers cover a synthetic inability to spawn commands; their
  presence does not prove they worked in the affected run.

### Essential Design Decisions

- Preserve production behaviour until the failure premise can be established. No
  memory threshold, watchdog deadline or process-ownership guard changed.
- Distinguish container liveness from the merge-conflict queue stall watchdog.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@164f74f39cb4 — since
  2026-12-26T22:12:16Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable; the runtime fix is still
  outstanding. GitHub reports `main` as default; no prior PR for this issue was
  found. There is no root `INTENT.md` at the reviewed revision.
- GRQ-3 SSH access failed:
  `Could not resolve hostname grq-3: Temporary failure
  in name resolution`.
  The locally mounted hard-kill archive is for another incident. The private
  session archive's metadata for `vibe-my4w4bto-ce12f8` records both transcript
  and worker log as absent. No private transcript or repository content is
  reproduced here.
- Retry investigation confirmed SSH still fails with DNS resolution exit 255,
  the mounted archive contains another container's incident, and matching run
  metadata records `sessionLog.present=false` and `workerLog.present=false`. The
  executor established no reproducible runtime defect and made no edits.
- PR #6187 merged spawn-free process helpers at
  `d20e1fa476e4d880cf4fe457fc0896f9e9bae512` before this incident. That timing
  prevents treating the older fix as proof of resolution.

## Evidence

- #6225: Hard kill: container wedged in merge-conflict (watchdog).
- Existing code traced: `pr_merge_conflict_processor.ts` calls
  `runMergeConflictAgent`, which invokes the injected agent runner;
  `commands/run_core.ts` starts the worker-wide guard for the core loop.
  `worker_memory_guard.ts` uses `SpawnFreeProcessTools`, and `memory_guard.ts`
  rechecks tree membership and both PID identities before signalling. These are
  under `worker/deno/` (`lib/` unless stated otherwise).
- `worker/deno/lib/spawn_free_process_tools.ts` falls back to subprocesses when
  helpers are unavailable; `worker/deno/lib/container_watchdog.ts` bounds
  runtime invocations and captures evidence before reaping. The guide now
  distinguishes these paths from
  `worker/deno/lib/merge_conflict_stall_watchdog.ts`.
- Backend/operator documentation only; no visual surface changed.

## Reproduction

- **symptom** — container `vibe-coder-48880` stopped answering during or after a
  merge-conflict agent turn and was reaped by the launcher.
- **status** — `not-run` — reason: the original worker log, last agent command,
  guard failure cause and launcher probe details could not be accessed. Existing
  guard suites passed on unchanged production code; no failing reproduction was
  observed and no runtime fix is claimed.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **missing** — Hard kill: container wedged in merge-conflict (watchdog) —
  reviewer: missing — reason: the independent Spec reviewer confirmed the diff
  contains investigation guidance only, with no confirmed runtime cause, fix or
  incident regression test. Resume with the private GRQ-3 hard-kill record for
  container `vibe-coder-48880`, correlate the last command and full guard
  failure with the 21:46:53 UTC liveness reading and 22:04:24 UTC capture on 26
  December 2026, then reproduce the confirmed failure through the existing seams
  before changing production code.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Independent Standards reviewer checked scoped operator guidance,
  Australian English, helper/fallback and watchdog claims against
  implementation; the summary accurately retains `Part of #6225` and an
  unreproduced runtime gap.

## Test Plan

- No tests added, removed or modified. Existing tests were expected green on
  base; they do not reproduce the original guest wedge.
- Re-ran `deno task test:unit` with stdin from `/dev/null`: 176 passed, zero
  failed across these six existing files:
  `worker/deno/tests/spawn_free_memory_guard_6103_test.ts`,
  `worker/deno/tests/worker_memory_guard_5634_test.ts`,
  `worker/deno/tests/memory_guard_5529_test.ts`,
  `worker/deno/tests/container_watchdog_test.ts`,
  `worker/deno/tests/merge_conflict_agent_test.ts`, and
  `worker/deno/tests/merge_conflict_stall_watchdog_test.ts`.
- `timeout 180 ./quality.sh < /dev/null` timed out with exit 124. Its last
  reported stage was `release-tag ruleset: PASSED`; it also reported config
  integration and Checkov skipped. No complete gate pass is claimed.
- `deno task pr-summary-check --base main` with the issue body and labels
  passed: zero blocked gates and zero gates not checked.
- Remaining limitation: private incident evidence was not inspected and the
  container wedge was not reproduced. No push was assigned.
