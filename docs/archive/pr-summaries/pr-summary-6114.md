# PR summary for issue #6114

## Summary

Closes #6114

When a host runs short of disk, the retained record now says what used the
space: the container's own layer, the cargo root, target caches, the work volume
and the image store. A part that cannot be measured in time is recorded as
unknown, never as 0.

- The worker starts one bounded measurement at the first reading below the
  floor. A park records whatever has finished and never waits.
- `run.sh` hands the running worker the host's container-store sizes while the
  host is below its claiming floor. Before, it sampled the store only at launch.
- Both launchers log the same sizes when they refuse a launch at the hard floor.

Floors, admission rules and clean-up are unchanged.

## Spec

### Intent and Rationale

- Two hosts lost over 50 GB in under an hour and nothing retained said where.

### Essential Design Decisions

- The breakdown is in the worker log and in `host-park-record.json`. The cycle
  hook's `hostPark` payload is unchanged.
- The container layer is the guest's own `df /`, compared with a reading taken
  at start-up. Where that filesystem is the host's, the launcher's figure is
  used.
- `run.ps1` writes no `host-disk.json`, so the image store reads as unknown in
  a worker it starts. Its refusal line carries the sizes.

### Undiscoverable Facts

- On Apple `container` the layer is an image file on the host, which is why
  measured work volume and image store were flat while the host lost space.

## Evidence

- Synthetic sizes throughout: growth of 62 GB in the layer is named, a stale
  cargo figure is dropped before it is measured again, and a measurement that
  never ends or throws still parks.
- Launcher tests drive both scripts against a stub runtime.

## Test Plan

- `tests/host_disk_breakdown_6114_test.ts`
- `tests/run_sh_launcher_test.ts`, `tests/run_ps1_launcher_test.ts`
