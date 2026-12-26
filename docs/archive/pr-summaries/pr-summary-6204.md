## Summary

Three changes that shorten the time from an issue's first claim to its last
merge: the rest of a twice-merged issue goes to planning, free slots service
change requests before new issues, and the run length is configurable.

Closes #6204. Closes #6205. Closes #6206.

## Spec

### Intent and Rationale

- **#6204** — an issue delivered as one `Part of #N` slice after another took a
  median 60 hours, against 3.5 hours for one PR. After two merged slices with
  criteria still open, the next claim now hands the rest to planning, so
  independent pieces can run in parallel.
- **#6205** — most of a change request's delay was queueing, because the
  maintenance lane looks once per run. A free issue slot now runs the PR
  feedback pass before it claims an issue, and the babysitter starts a second
  repair when the host has disk for both.
- **#6206** — hosts spent 28 to 55% of active time starting and stopping.
  `run_target_seconds` lets one host be tried on a longer run, and each run logs
  its startup and shutdown time so the trial can be measured.

### Essential Design Decisions

- The planning hand-off happens once per issue. If it cannot be taken, or the
  merged PRs cannot be read, the run goes on as before.
- One slot looks for change requests at a time, and after a look that serviced
  nothing the slots wait five minutes before the next. Each look reads the
  comments and reviews of every open fleet PR, and an idle slot rescans far more
  often than that.
- A slot does not reserve a busy repository. Its looks repeat all run, and a
  refreshed reservation would keep every slot out of that repository.
- The PR feedback pass now reports `processed` only when it serviced something.
  A deferral counted as processed before, which would have sent a slot straight
  back to the same PR.
- A second babysitter repair is counted at its footprint plus the cargo
  headroom, because its clone does not exist yet. The locked admission from
  #5105 still decides each launch.
- The finish and the hard cap follow the run target unless they are stated. The
  default run stays at one hour.

## Evidence

Backend only. Order of work for a free slot:

```mermaid
flowchart LR
    F[Free slot] --> C{Change request waiting?}
    C -->|serviced| F
    C -->|none, leased, cooling or capped| I[Claim an issue]
    I --> F
```

## Acceptance Criteria

### Issue 6204

- **met** — an open issue with two or more merged partial worker PRs and open
  criteria goes to planning before a billed run — evidence:
  `worker/deno/tests/merged_partial_planning_6204_test.ts::execute phase - the rest of a twice-merged issue goes to planning before any agent call`
- **met** — planning receives the remaining criteria and merged PR numbers, and
  is told not to plan the delivered work again — evidence:
  `worker/deno/tests/merged_partial_planning_6204_test.ts::planning reason - tells planning not to repeat delivered work and fits the cap`
- **met** — the hand-off happens at most once, and implementation continues if
  planning cannot take it — evidence:
  `worker/deno/tests/merged_partial_planning_6204_test.ts::execute phase - an issue already handed over once is implemented as before`
- **met** — fewer than two merged partials, or no criteria left, changes nothing
  — evidence: the `changes nothing` cases in
  `worker/deno/tests/merged_partial_planning_6204_test.ts`
- **met** — a failed read is logged and does not block the claim — evidence:
  `worker/deno/tests/merged_partial_planning_6204_test.ts::execute phase - an unreadable merged-PR list is logged and the run goes on`
- **met** — tests cover each case and the workflow documentation describes the
  rule — evidence: `docs/workflows/issue-processing.md`

### Issue 6205

- **met** — a free slot services a waiting change request before a new issue,
  looking at most every five minutes when nothing was serviced — evidence:
  `worker/deno/tests/run_core_slot_pool_test.ts::slot pool - a change request that arrives during a run is serviced before the slot's next issue (Issue #6205)`
- **met** — the per-PR claim and per-repository lease still hold — evidence: the
  slot runs the lane's own pass through the same registry;
  `worker/deno/tests/run_core_slot_pool_test.ts::slot pool - a change request in a leased repository neither stops nor reserves against a slot's claim (Issue #6205)`
- **met** — a change request nobody can act on does not stop a claim — evidence:
  the test above, and
  `worker/deno/tests/run_core_slot_pool_test.ts::slot pool - a pass that reports work without running an agent does not spin the slot (Issue #6205)`
- **met** — the second repair runs only when free disk covers both above the
  floor — evidence:
  `worker/deno/tests/babysitter_host_disk_admission_5105_test.ts::a second repair needs room for both while the first has no reservation (Issue #6205)`
- **met** — an unknown disk reading keeps the limit at one — evidence:
  `worker/deno/tests/babysitter_host_disk_admission_5105_test.ts::an unknown disk reading or a failed check keeps one repair at a time (Issue #6205)`
- **met** — tests cover each case and the documentation describes the order —
  evidence: `docs/workflows/README.md`, `docs/workflows/fleet-pr-babysitter.md`

### Issue 6206

- **met** — `run_target_seconds` sets the run target and defaults to one hour —
  evidence:
  `worker/deno/tests/run_window_6206_test.ts::config - run_target_seconds defaults to one hour and loads when stated`
- **met** — the finish and hard cap are validated against the target at load —
  evidence:
  `worker/deno/tests/run_window_6206_test.ts::config - a finish at or before a stated target fails the load`
- **met** — the launcher's watchdog and the worker agree on the hard kill —
  evidence:
  `worker/deno/tests/run_window_6206_test.ts::launch plan - the watchdog clears the supervisor's cap for a three-hour target`
- **met** — each run logs its startup and shutdown time — evidence:
  `worker/deno/tests/run_window_6206_test.ts::run overhead - startup counts from the launch and is reported once`
- **met** — tests cover the default, three hours and invalid combinations, and
  the reference describes the key and its trade-off — evidence:
  `docs/CONFIGURATION.md`

## Test Plan

- New suites `run_window_6206_test.ts` and
  `merged_partial_planning_6204_test.ts`, with additions to the slot pool,
  production dependencies, babysitter disk admission, run core and loop
  supervisor suites.
- Five two-slot tests relied on both slots scanning in the same tick. They now
  set `prScanningEnabled: false`; what they assert is unchanged.
- "The production pass runs one repair container at a time" now states its
  precondition: the host has no room for two.
- Full type check, lint, format, `shellcheck loop.sh` and gitleaks passed. The
  full unit suite ran in a cloud container: every test that failed there also
  fails there on unchanged `main` (sandbox, root user and process limits), so CI
  is the deciding run.

**Not done:** no host has run with a longer target, and the effect on throughput
is not measured. **Remaining risk:** a one-slot host is unchanged by the slot
part of #6205, because its ladder already runs PR feedback ahead of each scan.
