# PR Summary — Issues #6103 and #6174: let the memory guard kill on a full guest

## Summary

Closes #6103

Closes #6174

Two containers were hard-killed with the guest nearly out of memory, one in the
merge-conflict phase and one while the worker ran the quality gate. Below its
floor, the worker-wide guard kills the largest process, but to do so it started
`ps`, `cat` and, for the `agent` account, `sudo ... kill`. A full guest cannot
start those in time, so the guard could not free the memory.

- On Linux the guard now uses two small bash helpers, one per account, started
  while memory is above the floor. They list processes, read start times and
  send SIGKILL with bash builtins only.
- If a helper is missing or fails, the old command runs instead, and the helper
  is replaced once memory has recovered.
- The pipe handling comes from the per-agent tag reaper (#5638), moved to
  `bash_line_helper.ts` so both use it.

**The cause on the hosts is inferred, not proven.** For #6103, the surviving
metadata says that a memory guard could not act shortly before the kill, but not
why; no log survives. For #6174, the log tail holds no guard line at all. The
defect fixed here was reproduced synthetically.

## Spec

### Intent and Rationale

- Free memory while the guest can still recover, so the watchdog has nothing to
  reap.

### Essential Design Decisions

- The floors, the choice of victim, the identity checks and the watchdog are
  unchanged. The worker and agent CLIs are still never killed.
- Only `/proc/<pid>/stat` is read. Reading a process's arguments needs a lock
  that a process short of memory can hold, so the guard's lines now give a name
  without arguments.
- Start times use the same token as `getStartTime`, so a check that begins with
  a helper and ends with the fallback still compares correctly.

### Undiscoverable Facts

- `sudo` started with an empty environment cannot find `bash`, so helpers get a
  fixed `PATH`.

## Evidence

- `spawn_free_memory_guard_6103_test.ts` makes every command time out while a
  real process holds 280 MiB. With helpers the process is killed and no command
  is started. Without them it survives, which is the defect.
- The same file compares the listing with `getStartTime` for a process whose
  name holds spaces, brackets and a newline, and covers a failed helper, its
  replacement, a refused kill, a non-Linux host and closing.
- Checked by hand with the real `sudo` drop: a process of the `agent` account
  was killed through its helper.
- Not run on a guest that was really out of memory.

## Test Plan

- [x] New tests, the worker-wide guard tests and the tag reaper tests
- [x] Hard-kill, sweep-coverage and spawn-timeout tests
- [x] `deno fmt`, `deno lint`, type check, Markdown lint
