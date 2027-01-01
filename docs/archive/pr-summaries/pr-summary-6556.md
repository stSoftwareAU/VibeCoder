# A review runner that keeps failing is restarted automatically

## Summary

The worker's launcher now checks the host's review runner before every launch
and restarts its service once it has failed 6 passes in a row (Issue #6556).

- The restarted runner starts on the latest code from GitHub (Issue #6537).
- A service its owner stopped stays stopped, and a host without the service is
  left alone.
- A restart, or a failure to restart, is recorded in `run_core.log`. Neither
  stops the launch.

## Spec

### Intent and Rationale

- Owner direction (1 January 2027): a stuck runner must be corrected
  automatically.

### Essential Design Decisions

- The launcher does it because a runner stuck on an old loaded copy of its
  script cannot correct itself. The launcher is always a fresh copy.
- It acts after 6 failures, about half an hour, which is before the runner files
  an issue at 12. The launcher is usually hourly, so a stuck runner is restarted
  within about 90 minutes.
- A fault a restart cannot fix, such as a GitHub outage, costs one restart per
  launch, and the issue is still filed.

### Undiscoverable Facts

- On 1 January 2027 a runner failed 93 passes over nearly eight hours. One
  restart fixed it at once.

## Test Plan

- `review_fleet_prs_runner_test.ts`: `--heal` restarts on macOS and Linux at 6
  failures; it does nothing at 0 or 5, for a stopped service or with no runner;
  it reports a failed restart.
- `run_sh_launcher_recovery_test.ts`: the launcher restarts the runner after the
  checkout update, and still launches when the restart fails.
