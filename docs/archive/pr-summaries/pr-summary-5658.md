# PR Summary — Issue #5658

## Summary

A host-disk park is a wait, not a failure (Issue #5241), so no run hook fired
for it. A host parked on its disk floor for 25 hours sent GRQ-health no record,
and the board kept showing an unrelated failure from two days earlier.

The worker now keeps a host-park record in its work directory and reports it to
`callbacks.cycle`. The cycle document gains an optional `hostPark` object, and
the cycle hook's environment gains `VIBECODER_HOST_PARK_CATEGORY`,
`VIBECODER_HOST_PARK_SINCE`, `VIBECODER_HOST_PARKED_SECONDS` and
`VIBECODER_HOST_PARK_MESSAGE`. The message reads, for example,
`parked: host disk below floor (52.5 GB free, needs 71.0 GB)`. A park still
fires only `always` and never `failure`, so #5241's intent is kept.

The record on the board itself is written by the operator's hook
(`callbacks/cycle.sh` in `stSoftwareAU/GRQ-VibeCoder`). This repository does not
declare that repository, so this run could not change it, and that part stays
open. Part of #5658.

## Spec

### Intent and Rationale

- The board is fed by hooks, and VibeCoder owns only what those hooks receive.
  The cycle heartbeat fires on every scan whether or not anything was claimed,
  so it is where a host-level wait belongs. Firing `failure` would count the
  park as an issue failure, which #5241 ruled out.
- The record is kept on disk because the worker restarts during a long park: the
  cited log starts at 22:48 on 28 November, but the park began at 02:11. An
  in-memory start time would reset on every restart and hide how long the host
  had been parked.

### Essential Design Decisions

- **Assumption:** the worker applies no time threshold. It reports `since` and
  `parkedSeconds`, and the hook compares them with its board's warning window.
  The window belongs to GRQ-health, which VibeCoder cannot read.
- **Set and clear** (`worker/deno/lib/host_park_record.ts`):
  - A `host_disk` park writes the record and keeps the first park's time.
  - A run that is not a park (a success or any other failure) removes it.
  - A `rate_limit` park leaves it unchanged, because a quota stop says nothing
    about the disk.
  - At the end of each cycle, a free reading at or above the recorded needed
    bytes removes it. That way a host that recovers and then sits idle stops
    reporting a park.
  - A host the claim-time disk gates hold parks no run (the #226 claim gate
    drains the pool, and the #4540 cargo deferral leaves cargo repositories out
    of the scan), so no run writes a record. The cycle therefore also takes the
    park from its own reading: when the monitor reads `low`, or
    `cargoClaimDeferredRepos` defers a repository, `hostParkForCycle(…, held)`
    writes the record if there is none (a success cleared it, or the launcher
    recreated the work volume), keeps an existing `since`, refreshes the free
    and needed bytes, and reports it. Review of PR #5668 raised this gap.
- **Assumption:** "needs" is the floor when the monitor reads `low`, and
  otherwise the floor plus the 25 GB ephemeral cargo headroom. The second case
  matches the issue's example of 46 + 25 = 71 GB. `cargoBudgetNeededBytes` in
  `worker/deno/lib/heavy_build_gate.ts` now owns that sum, and
  `enforceEphemeralCargoBudget` calls it.
- The record is a new file (`host-park-record.json`, `schemaVersion` 1). A file
  that is malformed or carries another version is reported as a warning, read as
  no record, and overwritten by the next park. The callback contract change is
  additive, so the callback `schemaVersion` stays 2.

### Undiscoverable Facts

- The GRQ hooks were read with `gh api` in this run. `cycle.sh` reports only for
  idle end reasons, and never over a failure record, because only a successful
  run clears one. `failure.sh` is the only hook that writes `--message`. That is
  why the board kept the old message while every claim parked.
- The record is maintained only when `callbacks.cycle` is configured.

## Evidence

Backend-only change; no UI file is touched.

```mermaid
flowchart TD
    R[Terminal issue run] --> P{host_disk park?}
    P -- yes --> S[write host-park-record.json<br/>keep since, update free/needed]
    P -- "rate_limit park" --> K[leave record unchanged]
    P -- not a park --> C[remove record]
    Y[Scan cycle ends] --> D{disk gates hold the host?<br/>low, or cargo deferral}
    D -- yes --> U[write or refresh record<br/>keep since] --> H
    D -- no --> F{record exists?}
    F -- no --> N[cycle hook: no hostPark]
    F -- yes --> Q{free ≥ needed now?}
    Q -- yes --> C2[remove record; no hostPark]
    Q -- no --> H[cycle hook gets hostPark +<br/>VIBECODER_HOST_PARK_*]
    H --> G["hook (GRQ-VibeCoder cycle.sh, not in this PR)<br/>records the message past its window"]
```

Production wiring is in `worker/deno/lib/run_core_production_deps.ts`.
`runIssueCallbacks` calls `recordHostParkOutcome` before the run hooks, and
`runCycleCallback` calls `hostParkForCycle`, passing `hostHeldByDiskGate()`
(monitor level `low`, or a non-empty `cargoClaimDeferredRepos` result), and
passes the result to `buildCycleCallbackContext`.

Docs: `docs/CALLBACKS.md` adds a sentence to the parked-run bullet and a new
subsection, "A host parked on its disk floor — `hostPark`". The
`PARK_CATEGORIES` and `invokeRunCallbacks` doc comments in
`worker/deno/lib/run_callbacks.ts` say where a host-disk park is now reported.
The new module is claimed in `docs/audits/lib-sweep-coverage/top-up-5658.json`.

Owning repository for the rest: `stSoftwareAU/GRQ-VibeCoder`, whose
`callbacks/cycle.sh` writes the GRQ-health heartbeat. VibeCoder's manifests do
not declare it, so under the undeclared-repo rule this run pushed nothing there.
A hook change there can record `VIBECODER_HOST_PARK_MESSAGE` as the row's
message once `VIBECODER_HOST_PARKED_SECONDS` passes the board's warning window.

Issue numbers this diff adds as provenance:

- #5658: A host parked on the disk floor turns red on GRQ-health showing an
  unrelated old failure
- #5241: A host-disk park fires the failure callback, so parked runs turn the
  host red on GRQ-health

## Acceptance Criteria

- **missing** — "the health record names that cause, for example
  `parked: host disk below floor (52.5 GB free, needs 71.0 GB)`, instead of
  leaving the last unrelated failure on show" — reason: VibeCoder now hands the
  cycle hook that exact message and the park's duration, but the GRQ-health
  record is written by `callbacks/cycle.sh` in `stSoftwareAU/GRQ-VibeCoder`,
  which this repo does not declare, so this run could not change it

## Test Plan

- New `worker/deno/tests/host_park_record_5658_test.ts` (21 tests), using real
  temporary work directories and an injected clock:
  - `describeHostPark`: the exact message
    `parked: host disk below floor (52.5 GB free, needs 71.0 GB)`, the free-only
    and no-figures forms, and that `parkedSeconds` is never negative.
  - Set and clear with the real file: a `host_disk` park creates the record, and
    a later park keeps `since` and updates the free bytes. A `rate_limit` park
    leaves it unchanged. A success clears it, and so does a non-park failure.
  - `hostParkForCycle`:
    - it reports a park the disk has not recovered from;
    - it clears the record and reports nothing once free reaches needed (the
      file is asserted gone);
    - a record without needed bytes is never cleared this way;
    - no record gives nothing;
    - a failed clear is warned about and not logged as cleared;
    - held with no record: it writes one and reports it, a later held cycle
      keeps `since` and refreshes the figures, a write fault is warned about and
      the park is still reported, and a low reading that is not held (no record)
      reports nothing.
  - A malformed JSON file and a `schemaVersion` 2 file are each warned about
    (naming the file) and read as no record. The malformed file is then
    overwritten by a valid park.
  - `hostParkDiskFacts`: `low` needs the floor; `ok` needs floor + 25 GB; an
    unknown total gives no needed figure.
  - Through the real hook path, `invokeCycleCallback` runs a shell hook. With a
    park, the hook receives `VIBECODER_HOST_PARK_MESSAGE` (and the other three
    variables), and the context JSON carries `hostPark`. Without one, it
    receives no `VIBECODER_HOST_PARK*` variable and no `hostPark` key.
  - `buildCycleCallbackContext` carries `hostPark` only when given.
- TDD: the test file was written first and failed against the unfixed tree
  (`Module not found … lib/host_park_record.ts`). The held-host cycle cases were
  added in the review round of PR #5668.
- Regression: `worker/deno/tests/run_callbacks_test.ts`,
  `worker/deno/tests/run_callbacks_park_5241_test.ts` (a park still fires only
  `always`), `worker/deno/tests/heavy_build_gate_3178_test.ts` and
  `worker/deno/tests/heavy_build_gate_in_flight_4413_test.ts`, run with the new
  file: 107 passed, 0 failed. No existing test was edited.
- New `worker/deno/tests/host_park_production_deps_5658_test.ts` (8 tests)
  drives the real `createProductionRunCoreDeps`. It uses a real
  `HostDiskMonitor` reading 52.5 GiB free against a 46 GiB floor, and real
  `cycle`, `failure` and `always` shell hooks:
  - a parked run writes the record, never runs the `failure` hook, and the next
    cycle hook receives
    `VIBECODER_HOST_PARK_MESSAGE=parked: host disk below floor (52.5 GB free, needs 71.0 GB)`
    and `hostPark`;
  - a successful run after a park clears the record, so the next cycle hook gets
    no `hostPark`;
  - with no `cycle` hook configured, a parked run writes no record;
  - a host below its floor with no parked run (30 GiB free) gets
    `VIBECODER_HOST_PARK_MESSAGE=parked: host disk below floor (30.0 GB free, needs 46.0 GB)`
    and `hostPark`, and no `failure` hook;
  - a park and a success clear the record, then the disk falls below the floor:
    the cycle hook still gets the park;
  - the record is deleted (volume recreate) while the host stays below its
    floor: the next cycle reports it again; after recovery to 60 GiB free the
    cycle reports none;
  - a cargo deferral (injected `cargoClaimDeferredReposFn`) at 52.5 GiB free
    gets `… (52.5 GB free, needs 71.0 GB)`;
  - negative control: above the floor, nothing deferred and no record gives no
    `hostPark` and writes no record.

  Run with the base-branch `run_core_production_deps.ts`, the first two tests
  failed (`a parked run must write the host park record`,
  `the park must reach the cycle hook before the run succeeds`). The third
  passed there, as expected. The four held-host tests added in review also fail
  against the base-branch `host_park_record.ts` and
  `run_core_production_deps.ts` (4 failed, 4 passed there); all 8 pass with the
  change.
- `./quality.sh < /dev/null` on the final head (after the review round): exit 0,
  "PASSED (with skipped checks)"; config integration and checkov were skipped by
  the gate itself.

## Not done

- The GRQ-health record itself (see the `missing` entry): the hook change in
  `stSoftwareAU/GRQ-VibeCoder`.
- No live park was observed under the change; the evidence is the tests above.
