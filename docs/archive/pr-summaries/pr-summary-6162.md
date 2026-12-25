## Summary

The worker no longer claims an issue on a guest that is short of memory. In this
hard kill it claimed one within five minutes of both memory guards firing, and
42 seconds after the claim only 522 MiB was available; the last log line came 12
seconds later. Now the issue scan, and each earlier pass that can claim an
issue, first waits up to 60 s for memory to recover. If it does not, the run
ends and the next launch gets a fresh container.

Closes #6162.

## Spec

### Intent and Rationale

- The memory guards protect a running agent. Nothing checked memory between one
  piece of work and the next claim, and the slot governor does nothing on a
  one-slot host such as GRQ-3.
- Memory held by something left over from earlier work comes back only with a
  new container, so waiting is bounded and the run then ends.

### Essential Design Decisions

- "Short" is the existing memory-pressure threshold: under 10% available, with
  byte figures. An unknown or level-only reading, or a check that throws, never
  holds a claim.
- Ending the run exits 0 and sends the existing `host_fault` cycle callback, so
  the supervisor relaunches at its normal cadence and no failure is charged.
- With several slots, a slot that is still short while other work runs stays
  idle and re-checks. The pool drains only when nothing else holds a repository.
- The passes ahead of the scan that claim an issue (refinement, grill-me,
  quorum, planning, failure-detection repair, questions, custom label prompts)
  are checked too, through a `claimsIssue` flag on their dispatch-table rows.
  When memory stays low there, the wait is not repeated for each pass and the
  scan is skipped.
- Passes on a pull request or milestone branch (feedback, CI fixes, merge
  conflicts, custom label PR prompts) are not gated. They still run in the cycle
  that ends the run.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@bbd5da2069cb — since
  2026-12-24T06:05:45Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- **What held the memory is not known.** The worker log and guest probes are
  only on GRQ-3. That memory was already short at the claim is inferred from the
  guard firings before it and the reading 42 s after it.
- In nine other archived GRQ-3 runs the first reading after a claim was at least
  6,492 MiB, so normal setup work, the Graft index build included, does not
  explain 522 MiB.
- The new `[GUEST_MEMORY_LOW]` warning names the three largest processes, so the
  next occurrence records what holds the memory.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A["Before a scan claim or an issue pass"] --> B{Under 10% available?}
    B -- "no, unknown, or check failed" --> C[Claim]
    B -- yes --> W["Warn with the largest processes; re-read every 5 s, up to 60 s"]
    W -- recovered --> A
    W -- "SIGTERM or deadline" --> S[Stop without a claim]
    W -- "still low, other work running" --> A
    W -- "still low, nothing running" --> E["End the run: host_fault, exit 0, fresh container"]
```

On the unfixed code, with memory reading low throughout, the loop claimed issues
1, 2 and 3 with one slot and with two. With memory going low after the first
issue, it claimed the second as well. Both now claim nothing further. With
memory low before the ladder, the issue passes were dispatched too; now none is.

Issues cited in the new text: "#6162: Hard kill: container wedged in execute
(watchdog)".

## Reproduction

- **symptom** — the worker claims an issue on a nearly full guest and the
  container stops answering
- **status** — `partial` — reason: the claim on a low-memory guest was
  reproduced with an injected reading, red on base and green after; the freeze
  itself was not, because it needs a guest in that state and the incident's logs
  are only on GRQ-3
- **regression test** —
  `worker/deno/tests/run_core_guest_memory_claim_6162_test.ts::guest memory low after the first issue: the second is not claimed (Issue #6162)`

## Test Plan

- `worker/deno/tests/run_core_guest_memory_claim_6162_test.ts` (new, drives
  `runCoreLoop`): low throughout with one and two slots; low after the first
  issue; recovery during the wait; ok; unknown; a check that throws; SIGTERM
  during the wait; low while a sibling slot runs. For the ladder: low before it
  with one and two slots, low after its first issue pass, recovery, and SIGTERM
  during the wait. One more case pins which agent-backed passes are gated.
- Red checks on that file: with the scan checks disabled, eight of the nine scan
  cases fail (the sibling case was not re-run that way); with the ladder check
  disabled, the four ladder cases that expect a held pass fail.
- The "ok" and "unknown" cases asserted that no 5 s sleep happened, which the
  random pause between cycles broke in 13 of 100 runs. They now assert that no
  `[GUEST_MEMORY_LOW]` line is logged; the file then passed 40 of 40 runs.
- `worker/deno/tests/guest_memory_claim_gate_6162_test.ts` (new): the incident's
  522 MiB of 7.9 GiB is low, exactly 10% is not, a reading without figures never
  is; the three largest processes are named, and a failed or empty process table
  says so; the wait is twelve 5 s re-reads and stops on request.
- `worker/deno/tests/run_core_production_deps_guest_memory_6162_test.ts` (new):
  the production dependencies turn a probe reading into the claim verdict.
- Rule owner: `readGuestMemoryClaimStatus`, using the threshold in
  `worker/deno/lib/memory_pressure.ts`. All three callers (the serial loop, the
  slot pre-claim guard and the priority ladder) go through
  `guestMemoryPreClaim`.
- Guards kept on the new exit: post-scan auto-merge and the spend-ceiling check
  still run first; shutdown and the cycle deadline end the wait; the pool drains
  as for the other pool-wide conditions. After a wait every earlier pre-claim
  check runs again.
- No existing test was edited.
- `./quality.sh`: passed after merging `main` at bbd5da206, in 28 minutes. Its
  `config integration` and `checkov` checks were skipped by the gate itself.
  That run predates the ladder check; the worker re-runs the gate before the PR.
- After the ladder check was added, the test files that drive `runCoreLoop` or
  the dispatch table passed, except four
  `run_core_idle_hooks_quota_gate_test.ts` cases. Those fail the same way
  without this change under the agent session's environment variables, and pass
  with a clean environment.
- Not checked: a real container short of memory, and the PowerShell supervisor's
  relaunch after this exit.
