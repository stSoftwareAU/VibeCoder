# PR summary for issue #6170

## Summary

Closes #6170

One memory reading below half the guest's floor now stops the agent at once.
Before, two readings were always needed, and on a thrashing guest the second one
could come minutes late. A reading just under the floor still needs a second.

The shared guidance also tells agents not to raise the container's build-job
limit, which is what let several large linkers run together.

## Spec

### Intent and Rationale

- Stopping the agent early saves the guest. A late stop took 13 minutes to
  finish because every helper process timed out.

### Essential Design Decisions

- The floor itself and the 5 second check are unchanged.
- The build-job rule is guidance only. The command wrapper does not refuse a
  raised limit.

### Undiscoverable Facts

- Neither cause in the issue was proved on the host. This removes the delay that
  the first one describes and discourages the second.

## Evidence

- An 8 GiB guest has a 512 MiB floor. One reading a byte under 256 MiB stops the
  run; 256 MiB and a byte under 512 MiB each need two.

## Test Plan

- `tests/guest_memory_floor_4815_test.ts`: the new case. Its low fixture moves
  from 100 MiB to 400 MiB, so the two-reading cases still test two readings.
- `tests/claude_runner_guest_memory_floor_4815_test.ts`,
  `tests/claude_runner_guest_memory_floor_grace_5634_test.ts` and
  `tests/claude_runner_guest_memory_handle_kill_5638_test.ts`: the same fixture
  change.
