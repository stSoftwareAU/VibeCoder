# Let workers recover from repeated memory, disk and security-gate failures

## Summary

Three faults repeated on every run until someone stepped in. Each now clears by
itself:

- **Memory:** a guest with less than 12 GiB builds with one cargo job instead of
  two, so two 3 GB linkers no longer run together on an 8 GB guest.
- **Disk:** a target-cache reading counts for seven days instead of for ever. A
  repository with at least three readings that week, all small, reserves twice
  its largest (10 GB at least) instead of 25 GB.
- **Security-fix gate:** verdicts are stored on the approval-state volume, so
  they and the blocked-run count survive to the next container. The gate's first
  message now says the worker can run only Deno and Rust tests.

Closes #6406

## Spec

### Intent and Rationale

- #5797 kept the largest reading with no expiry on purpose, so a build that
  outgrew its space was not started again on the same space. Seven days keeps
  that protection for current builds and ends it for a one-off.

### Essential Design Decisions

- Reserving less than 25 GB is safe to get wrong: a running build is still
  stopped at the host floor, and what it left raises the next admission.
- The host reclaim target and the babysitter never go below 25 GB.
- The security-fix gate accepts nothing it refused before. Only its wording and
  the place it stores verdicts changed.
- A verdict left in the old directory is not read. It was already lost with its
  container.

### Undiscoverable Facts

- A footprint file written before this change still reads: its single figure is
  one reading, with its own date.
- Changing `entrypoint.sh` changes the image tag, so each host rebuilds its
  image once.

## Evidence

- No visual surface, so no screenshots.
- Kill reports from an 8 GB guest list two `ld` processes at 2.5 to 3.0 GB and
  one `rustc` at about 1.1 GB just before the memory floor stopped the agent.

## Test Plan

- `cargo_footprint_expiry_test.ts`: expiry, an old-format record, a large
  reading outliving 30 small ones, and the smaller reservation.
- `container_entrypoint_test.ts`: the job cap for 8 GiB, 16 GiB and an
  unreadable total.
- `container_launch_test.ts`: the verdict store is on a named volume.
- `security_fix_gate_feedback_test.ts`: the store's path and the new wording.
- Two existing disk-gate test files used a fixed clock weeks in the past. They
  now use the real clock, because old readings expire. Their assertions are
  unchanged.
- `cargo_footprint_restart_5797_test.ts` compares the three stated fields of a
  record rather than the whole record, which now also lists its readings.
