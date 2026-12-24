# PR summary: seven small worker fixes

## Summary

- Heartbeat markers are read from every page of an issue's comments. The old
  read stopped at the 30 oldest, so on a longer thread the newest markers were
  never seen (#6125).
- Reviving or adopting a released comment keeps its attempt tally, so the next
  release extends it instead of starting again at one (#6126).
- `sweep-drift` tells a slice recorded at an issue or PR URL to use
  `git merge-base origin/main HEAD`; the old hint matched nothing (#6119).
- `diagnose-repo` and the idle-detect audit pass the issue number to the open-PR
  gate, so they apply the rules about an issue's own PR as the claim scan does
  (#6014).
- Shift-left no longer blames a job's tool for a failing step that names no
  tool (#6092).
- The babysitter keeps the executable bit of a script the base has just added
  when a conflicted-merge repair rewrites it (#6100).
- The idle-task filer's startable gate applies the cross-milestone dependency
  hold, so work the claim scan refuses no longer holds back an idle task
  (#6139).

Closes #6125
Closes #6126
Closes #6119
Closes #6014
Closes #6092
Closes #6100
Closes #6139

## Spec

### Intent and Rationale

- Each fix makes one caller follow a rule the rest of the worker already
  applies.

### Essential Design Decisions

- One reader, `readHeartbeatComments`, serves every heartbeat marker read.
- A job that reports no failing step is still known by its own name; a failing
  step with a name that matches no tool is not attributed at all.
- If the open-milestone listing cannot be read, the filer's gate applies no
  hold, the same rule as its other best-effort reads.

### Undiscoverable Facts

- After a revive the only cleared comments left can be pointers to the revived
  one, so a pointer must not become the comment that carries the tally.

## Evidence

- The five new heartbeat tests fail on the old library code.

## Test Plan

- Heartbeat, stuck-recovery, self-heal, idle-task, shift-left, sweep-coverage,
  diagnosis and babysitter executable-bit tests.
- `own_pr_gate_parity_6014_test.ts` runs the claim gate, `diagnose-repo` and the
  audit over the same PR listing.
