## Summary

The worker-wide memory guard can now kill a process that has left the worker's
tree, so memory held by one no longer wedges the guest unopposed.

When a command times out, only its direct child is signalled. That command's own
children (a compiler or linker, say) are re-parented to PID 1 and keep their
memory. The guard only looked at the worker's live tree, so it found nothing to
kill, logged that once and did nothing more while memory ran out. On Linux it
now remembers each process it has seen in its tree, by pid and start time, and
may kill one that later leaves, or a child of one.

**The cause on GRQ-3 is inferred, not proven.** Its private log archive could
not be read. The inference is under Undiscoverable Facts.

Closes #6225

## Spec

### Intent and Rationale

- The report shows one "could not act" line at 21:44:23, no kill, no agent stop
  at the memory floor, and 198 MiB available at 21:46:53. The fix covers the
  guard gap that produces that pattern.
- PRs #6232 and #6251 added investigation guidance only. This is the runtime
  change they left outstanding.

### Essential Design Decisions

- A process outside the tree is killed only on proof: it is, or descends from, a
  process whose pid still has the start time recorded while it was in the tree.
  That and the victim's own start time are re-read just before the signal.
- The listing runs every 5 seconds through the existing bash helper. It has no
  `ps` fallback, so without the helper the guard acts on the live tree alone.
- Floors, size thresholds, protected agent CLIs, the per-agent guard and the
  launcher watchdog are unchanged.
- Accepted limit: a process that leaves the tree before any 5-second check has
  seen it is still never killed.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@e36cdcabaead — since
  2026-12-26T22:12:16Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable.
- Why the no-victim line: the worker guard's failed or refused reads and kills
  repeat every few seconds while memory stays low; only
  `found no process to kill` is logged once per low spell. A running agent would
  also have logged a `[GUEST_MEMORY_FLOOR]` stop. #5653 used the same timing
  argument. It does not show which process held the memory.
- Other explanations are not excluded, such as memory held by the worker itself
  or a guest too starved to log.

## Evidence

- Real processes, unmodified code: `runWithTimeout` timed out a shell whose
  child held 283 MiB. The child moved to PID 1 and survived two low-memory
  ticks, and the guard logged `found no process to kill` once. With this change
  the same script ends with that child killed.
- Post-agent merge checks run through that function: `spawnFastCheck` in
  `worker/deno/lib/merge_fast_checks.ts` defaults to `runWithTimeout` in
  `worker/deno/lib/subprocess_timeout.ts`.
- #6225: Hard kill: container wedged in merge-conflict (watchdog).
- Backend only; no visual surface changed.

```mermaid
flowchart TD
    A[Every 5 s: list processes with start times] --> B[Remember those in the worker's tree]
    B --> C{Memory below the floor?}
    C -- no --> A
    C -- yes --> D{Largest process in the tree, or remembered and since left}
    D -- big enough --> E[Re-check start times, then SIGKILL]
    D -- none --> F[Log the no-victim line once]
```

## Reproduction

- **symptom** — container `vibe-coder-48880` ran out of memory in the
  merge-conflict phase and stopped answering, while a memory guard logged that
  it could not act
- **status** — `partial` — reason: the guard's failure was reproduced with real
  processes and a simulated low-memory reading; the guest wedge itself, and
  which process held the memory on GRQ-3, were not. The regression test failed
  on the unfixed code with `Worker memory guard found no process to kill` and
  passes after the fix
- **regression test** —
  `worker/deno/tests/worker_memory_guard_escaped_6225_test.ts::a hog whose parent was killed, so it left the tree, is still killed (Issue #6225)`

## Test Plan

- Added `worker/deno/tests/worker_memory_guard_escaped_6225_test.ts`. Besides
  the regression test it covers:
  - killed: a remembered process with the same start time, a child started after
    the escape, and a 3 GiB escaped process ahead of small in-tree ones;
  - left alone: an orphan never seen in the tree, a reused pid, a remembered
    agent CLI, and a victim or its origin that changes hands before the kill;
  - a missing, failing or rejected listing, the exact no-victim wording for one
    and two escaped processes, and start times matching `getStartTime`.
- Edited `worker/deno/tests/worker_memory_guard_5634_test.ts` and
  `worker/deno/tests/hard_kill_guest_facts_test.ts` only to supply the new
  required `listStartTimes` input. No existing assertion changed or was removed.
- `deno fmt --check`, `deno lint` and `deno task check` passed.
- `deno task test:unit` on every test file that names a changed module or doc:
  417 passed, 0 failed. Three integration suites among them are skipped by that
  task.
- Full `deno task test:unit`: the parallel pass finished with 41,055 passed, 0
  failed, 8 ignored. The serial pass was cut off by a 1,700 s limit, with no
  failure recorded up to then.
- `./quality.sh` did not finish within 1,750 s on a host shared with another
  lane. Every stage it reported passed, up to `release-tag ruleset`; config
  integration and Checkov were skipped. The later stages did not report.

  <!-- vibe-quality-gate-skipped reason="the full ./quality.sh run hit its 1750s limit; format, lint, type check and the parallel unit pass were run directly and passed; the serial unit pass did not finish" -->
- Not checked: a guest that is really out of memory, a kill of an escaped
  process owned by the `agent` account (`sudo` cannot run in this sandbox), and
  the private GRQ-3 archive.
