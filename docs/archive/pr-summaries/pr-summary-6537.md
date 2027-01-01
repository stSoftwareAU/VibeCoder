# The review runner starts on the latest code from GitHub

## Summary

Fixes the review runner on a host that failed every pass (Issue #6537).

- **Latest code at start:** the loop runs `worker-checkout-update` before
  anything else, and restarts on the new `run.sh` when that changed it. If
  GitHub cannot be reached, it logs that and starts on the code it has.
- **Useful failure reports:** when a step dies on an uncaught error, the
  escalation quotes the error's message without terminal colours, not the last
  line of its stack trace.

Merging this does not repair a runner that is already stuck on the old script.
That runner needs one restart.

## Spec

### Intent and Rationale

- Owner direction (1 January 2027): the runner must get the latest from GitHub
  at start.

### Essential Design Decisions

- It reuses the launcher's own update command, so frozen hosts and
  `VIBE_SKIP_CHECKOUT_UPDATE` keep working and there is one update rule.
- The update runs before the log directory is resolved, so a checkout too broken
  to start from is repaired as well.
- `--once` and `--install` leave the checkout alone: they are run by hand, and
  the update discards uncommitted work.

### Undiscoverable Facts

- The failing runner started at 21:05:19 on 22 December 2026 and the worker's
  hourly update reset the checkout at 21:05:22. It kept the version from before
  the self-restart (Issue #6045), so it never picked up a later `run.sh`.
- It broke ten days later, when Issue #6365 made `gate.ts` need the
  `--state-dir` flag that only the newer `run.sh` passes. The error already said
  to restart the supervisor, but the issue quoted only a stack frame.

## Test Plan

- `review_fleet_prs_runner_test.ts`: the loop updates first and starts once, on
  the updated script; an unreachable GitHub is logged and the loop still runs;
  `--once` does not update; an uncaught error is escalated by its message.
- The three tests of changed behaviour fail on the previous `run.sh`.
- The real update command moved a clone five commits behind to `origin/main`
  under a service-like environment.
