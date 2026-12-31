## Summary

Move the session-sweep logic to Rust, leaving the TypeScript command and
transport in place. Stale-workdir is already on the base branch; this diff
adds the session sweep and shares its timestamp and log helpers with that job.

Part of #6236

- [x] Stale-workdir logic to Rust (already on the base branch).
- [x] Session-sweep logic to Rust.
- [ ] Stale-workdir tests to Rust.
- [ ] Session-sweep tests to Rust.
- [ ] Log-rotation logic, then its tests.
- [ ] Worker-log-gzip logic, then its tests.

## Design

`session_sweep.rs` owns session enumeration, age and size enforcement,
heartbeat protection, transcript cleanup and removals. The TypeScript transport
passes caps, the clock, heartbeat skew and the agent-state directory resolved
by `resolveAgentStateDir`. A single Rust call is bounded to ten minutes.

The merge preserves #6360: agent-state and legacy session stores share one
cumulative cap, both transcript stores share one size cap, and heartbeats
stay in the work directory. The base's callback-conformance command and
#6361 future-heartbeat guard remain. The crate version advances from the
base's 0.6.0 to 0.7.0 for the additional Rust subcommand; Cargo regenerates the
lockfile offline.

Unreadable paths, failed removals and failed Rust calls fail the command with
their cause. An unreadable work root keeps sessions because heartbeat
liveness is unknown. A session not readable in full is kept. An unreadable
heartbeat is reported and judged by its modified time. A timeout reports the
failure without a partial removal inventory.

The TypeScript sweep implementation is removed. The heartbeat rule still
serves other TypeScript callers, so its Rust twin has a parity test. Shared
Rust timestamp/log helpers and TypeScript log emission preserve stale-workdir
behaviour while serving the new sweep.

## Acceptance Criteria

- **partial** — Existing tests pass against Rust before TypeScript deletion:
  stale-workdir was delivered on the base; this branch wires the session
  sweep's existing tests to Rust. Post-merge test results are pending the
  worker's fast checks. Log rotation and worker-log gzip remain outstanding.
- **partial** — Delete TypeScript logic in the same PR that switches to Rust:
  the session sweep's logic is replaced by transport here; stale-workdir is
  already on the base. The other two jobs remain outstanding.

## Test Plan

- `worker/deno/tests/session_sweeper_test.ts`: existing age, size, cumulative,
  heartbeat and transcript cases plus boundary, heartbeat parity, symlink,
  log-output and Rust-failure cases added by this branch.
- `worker/deno/tests/session_sweep_command_test.ts`: command outcomes and
  permission failures, with root skips retained where modes cannot refuse
  root access.
- `worker/deno/tests/session_sweep_agent_state_6360_test.ts`: all four base
  tests retained unchanged, covering the real housekeeping entry point,
  producer-selected agent-state paths, live heartbeats, legacy stores,
  cross-store cumulative enforcement and durable transcripts.
- `worker/deno/tests/stale_workdir_test.ts`: base future-heartbeat regression
  coverage retained unchanged.
- `container/vibecoder/src/session_sweep.rs`: non-UTF-8 session regression.

No base test or assertion was removed or weakened. The base's heartbeat
window and the PR's timestamp/log helper changes coexist. `docs/EXTENDING.md`
retains both the session-sweep design and callback-conformance exception.

## Merge validation and remaining work

The two package-version conflicts are resolved and staged. Version 0.7.0
combines the session-sweep increment with the base's log-dir ports; neither
port nor its tests is dropped. The lockfile was regenerated
with `cargo generate-lockfile --offline`. Conflict-marker and unmerged-path
checks are complete. Tests, lint, type/compile checks and the quality gate were
not run in this merge pass: the worker runs the required fast checks before
pushing. Independent review and CI remain pending. The remaining ports and
Rust test migrations listed above remain outside this increment.
