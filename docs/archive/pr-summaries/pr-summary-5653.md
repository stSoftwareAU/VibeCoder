# PR Summary — Issue #5653

## Summary

On GRQ-3 the guest wedged in the completion phase's quality gate. It had 170 MiB
available, and the worker log showed one early-OOM kill at 17:06:29Z, then "a
memory guard could not act" at 17:13:28Z. Below its floor, the worker-wide
memory guard (Issue #5634) only killed a single process of at least 256 MiB. A
gate whose memory sits in many smaller children (parallel test or compiler
processes) gave it nothing to choose. It then logged
`Worker memory guard found no process to kill:` once for the low spell and did
nothing more while the guest ran out of memory.

This PR makes two changes:

- **Spread fallback (worker-wide guard only).** When no single eligible process
  reaches 256 MiB but the eligible processes together hold at least 256 MiB, the
  guard kills the largest of them anyway. It does this on every 5-second tick
  while memory stays below the floor. The kill still goes through
  `killMemoryGuardVictim`, so the identity proof is unchanged.
- **A no-victim line that says where the memory is.** The once-per-spell line
  now names the total held by the processes the guard may kill, and the largest
  process outside the worker's tree. This line opens with the same prefix as
  before, so the hard-kill facts still read it as "could not act".

Closes #5653.

## Spec

### Intent and Rationale

- The base worker guard skipped every process under 256 MiB, so a tree of eight
  150–220 MiB children (1.5 GiB in all) under the floor was never touched. The
  new test proves this against base.
- The timing in the issue matches that line. Every other "could not act" line
  from the worker guard repeats every 5 s while memory stays low. Only the
  no-victim line is logged once per low spell. Yet the newest one (17:13:28Z) is
  seven minutes before the last log line (17:20:23Z).
- Killing the largest remaining process each tick frees memory a step at a time.
  A gate that loses one child usually fails and lets go of the rest. That costs
  one gate run, where a wedge reaps every lane in the guest.

### Essential Design Decisions

- **One owner for eligibility.** `summariseMemoryGuardTree`
  (`worker/deno/lib/memory_guard.ts`) decides which processes count: in the
  tree, and not the root, the worker or an excluded pid.
  `selectMemoryGuardVictim` is built on it, and the worker guard reuses it to
  write the no-victim line.
- **The fallback is opt-in (`spreadFallback`), and only the worker-wide guard
  turns it on.** The per-run guard in `claude_runner.ts` passes no flag, so it
  behaves exactly as before. Its agent run already has the guest memory floor
  (Issue #4815: 5% or 512 MiB, two readings), which stops the whole agent before
  the 3% early-OOM floor is reached.
- **Agent CLIs are still never chosen, and their RSS does not count towards the
  tree's total.** The fallback threshold is the existing
  `MEMORY_GUARD_MIN_VICTIM_RSS_KB`, now compared with the total, so a tree that
  holds less than 256 MiB is still left alone.
- **`formatMemoryGuardProcess` is the one formatter for
  `pid=… rss=… MiB
  <command>`.** The kill line's output is byte-for-byte
  unchanged, and the existing kill-line tests in
  `worker/deno/tests/memory_guard_5529_test.ts` still pass.

### Undiscoverable Facts

- Facts from the issue: last liveness tick
  `MemAvailable 170 MiB (logged
  2026-11-28 17:13:32Z)`; memory guards
  `early-OOM guard killed a process
  (logged 2026-11-28 17:06:29Z); a memory guard could not act (logged
  2026-11-28 17:13:28Z)`;
  last log time 17:20:23Z.
- I could not read the GRQ-3 archive (`~/logs/hard-kill-archive/`) from this
  container. So which processes held the memory has not been observed. The new
  no-victim line puts that in the log next time.
- The run id decodes to 2026-11-28 16:03Z, so the run was built from code that
  already had #5634's worker-wide guard. That matches the kill it logged at
  17:06:29Z.

## Evidence

Backend only. No UI file is touched.

```mermaid
flowchart TD
    A[tick: available below floor] --> B{single eligible process of at least 256 MiB?}
    B -- yes --> K[kill it, identity-proven]
    B -- no --> C{eligible processes total at least 256 MiB?}
    C -- yes, new in #5653 --> L[kill the largest eligible process]
    C -- no --> N["log once per spell: tree total + largest process outside the tree"]
    K --> A
    L --> A
```

## Reproduction

- **symptom** — the guest wedged in the completion-phase quality gate with 170
  MiB available, and the worker-wide memory guard logged that it could not act
- **status** — `partial` — the regression test failed against the unfixed
  base-branch guard (it killed nothing) and passes after the fix — reason: the
  test reproduces the guard's inaction for memory spread over processes each
  under 256 MiB, but the processes that actually held GRQ-3's memory are only in
  the host-local archive, which this run could not read
- **regression test** —
  `worker/deno/tests/worker_memory_guard_5634_test.ts::worker_memory_guard #5653 - memory spread over children each under 256 MiB still kills the largest, every tick`

## Test Plan

- **Red run against base.** I restored the base
  `worker/deno/lib/memory_guard.ts` and
  `worker/deno/lib/worker_memory_guard.ts`, kept the new tests, and ran
  `deno task test:unit tests/worker_memory_guard_5634_test.ts`. It failed with 4
  of 24 tests failing: the spread-kill test (`killed []`, not `[527]`) and the
  three no-victim wording tests.
- **Green run on the fix.**
  `deno task test:unit
  tests/worker_memory_guard_5634_test.ts tests/memory_guard_5529_test.ts
  tests/hard_kill_guest_facts_test.ts`
  passed: 104 passed, 0 failed.
- **`./quality.sh` passed** on the final code
  (`Result: PASSED (with skipped
  checks)`). The skipped checks were
  `config integration` and `checkov`, which this gate skips on its own.
- **Added in `worker/deno/tests/worker_memory_guard_5634_test.ts`:**
  - **Spread tree.** The memory is in children of 150–220 MiB each, and a 4 GiB
    agent CLI is also present. The guard kills the 220 MiB child (pid 527, not
    the first row), never the agent CLI. On the next tick it kills the next
    largest (526).
  - **Under 256 MiB in total.** Two processes of 100 MiB each sit in the tree,
    with a 4 GiB agent CLI that is not counted and a 3 GiB process outside the
    tree. Nothing is killed, and the exact line names `200 MiB` and `pid=900`.
  - **Nothing outside the tree.** The exact line ends
    `no process runs outside that tree`.
- **Added in `worker/deno/tests/memory_guard_5529_test.ts`:**
  - **Spread rows, with and without the flag.** Without `spreadFallback` the
    same rows choose nothing, so the per-run behaviour is unchanged. With the
    flag they choose the largest row.
  - **Boundary.** An eligible total of exactly 256 MiB is chosen. 1 KB short
    chooses nothing.
  - **What the summary leaves out.** `summariseMemoryGuardTree` does not count
    the root, the worker or excluded pids, and never reports the worker as the
    largest process outside the tree. The fixture makes the worker the biggest
    row outside the tree, and expects the smaller unrelated row instead.
- **Edited existing test:**
  `worker_memory_guard #5634 - no victim in the
  worker's tree is logged once per low spell`.
  - The old wording
    `and no process of at least 256 MiB in the worker's own tree
    (Issue #5634)`
    is intentionally replaced by the line that names the tree's total and the
    largest process outside the tree.
  - What still holds: no kill, one line per low spell, and a reset after a
    reading above the floor. All are still asserted.
  - The removed `includes("(Issue #5634)")` check is covered by the exact-line
    equality, which now ends `(Issue #5653)`.
  - The filter now matches the `Worker memory guard found no process to kill:`
    prefix.
- **Unchanged and still passing:**
  `memory_guard #5529 - a tree whose largest
  member is under 256 MiB chooses nothing`,
  the per-run guard's existing contract.
- **Callers checked.** `selectMemoryGuardVictim` is called from
  `worker/deno/lib/claude_runner.ts`, which passes no flag and so is unchanged,
  and from `worker/deno/lib/worker_memory_guard.ts`, which turns the fallback
  on.
- **Docs.** Doc comments are updated in both library files. One paragraph of
  `docs/TROUBLESHOOTING.md` is updated. The sentences in `docs/CONTAINER.md` and
  `docs/CALLBACKS.md` that mention the worker guard are still true.

Not done or not checked: I did not read the GRQ-3 hard-kill archive, so this fix
covers the spread-memory case. If the memory turns out to be held outside the
worker's tree, or by something other than a process, the guard still cannot free
it. The new no-victim line will say which case it is next time.
