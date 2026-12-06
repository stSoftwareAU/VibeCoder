## Summary

Lanes in one worker process (the issue slots and the maintenance lane) each
checked cargo admission against the same host free-space figure, so two Rust
builds could both be admitted against one 25 GB headroom: at 84.5 GB free with a
46.0 GB floor (71 GB needed), a second lane at 83.0 GB was admitted while the
first build was still running. Now an agent step admitted in a cargo checkout
holds its 25 GB headroom until its agent run ends, and every other cargo
admission in the worker subtracts the headroom other checkouts hold: the
in-flight park, the maintenance and milestone build, the merge gate's cargo
skip, and the issue scan's dry run, which therefore defers a cargo repository
locally instead of claiming and parking it. A maintenance build (the milestone
sweep's merge verification and the issue run's pre-cut sync) takes the same hold
when it is admitted and releases it when its repository pass or sync ends,
whatever the outcome, so an agent admitted while it runs counts its headroom
whichever started first.

When a held agent run ends, the worker measures the target cache that checkout's
build left and logs it; a cache root that cannot be read is logged as
`unavailable` with the cause, never as 0 GB. A repository whose build left more
than 25 GB needs that much headroom from then on, in every lane and in the
shared clone the claim scan reads (the figure is keyed by repository, the final
path segment of `<work>/<repo>` and `<work>/worktrees/<lane>/<repo>`; own-cache
credit stays per checkout). So a lane whose own build grew by 42.1 GB (the
84.5 → 42.4 GB drop) is refused a repeat start at 84.5 GB once its cache has
been released, and the issue scan defers it locally on the shared clone. An
incremental step whose cache is still there is credited with it and admitted,
and a 200 GB host admits the repeat.

A holding checkout's cache is never pruned. Holds are re-read after the cache
root is listed and again before each removal, so a lane admitted mid-check keeps
its cache and its headroom is counted; a lane admitted while its own cache is
being removed waits for that removal to finish before listing it (the race the
PR #5801 review found).

The host-disk stop message read "ephemeral cargo root refresh in progress (last
measured 0.0 GB)", a figure recorded at the start of the cycle. It now gives the
figure's age and says growth since then is not measured yet.

Whether the affected launcher ran the released fixes, what actually grew on the
host, and a real cycle on the affected host all need that host and its private
log archive, which this container cannot reach. Part of #5797.

## Spec

### Intent and Rationale

- The existing admission (`enforceEphemeralCargoBudget`, Issues #3178, #4423,
  #4540) is per checkout and stateless, so each lane's check passed against free
  space another admitted build was still writing into. The hold goes into that
  shared owner rather than a new guard, so every caller reads the same
  arithmetic.
- The stop message's `last measured 0.0 GB` came from the cycle-start record
  after the target release (Issue #5105); giving its age marks it as stale, not
  a current zero.

### Essential Design Decisions

- Holds live in memory in the worker process, keyed by checkout path. The agent
  step takes one (`parkInFlightBuild(..., { holdHeadroom: true })` from
  `runClaudeWithTimeout`), released in that function's `finally`. A maintenance
  build takes one through `heavyBuildAdmission(..., { holdHeadroom: true })`
  (cargo checkouts only; dropped at once when the admission refuses): the sweep
  releases it in the repository pass's `finally`
  (`SyncMilestoneBranchesDeps.releaseBuildHoldFn`), and the issue run's presync
  in a `finally` around the sync. The merge gate's and resolution gate's cargo
  runs happen inside those scopes. A hold never
  outlives the process, so a crash leaves no stale state. Holds in separate
  processes or containers on one host do not see each other; the lanes concerned
  share one process. Two overlapping runs in the same checkout would share one
  key, so the first to end releases it; a lane runs its steps one after another,
  and a presync's agent rung in the shared clone ends the shared hold early
  (`SIMPLE-ON-PURPOSE`: no reference counting).
- The hold is set in the same synchronous block that reads the others' holds,
  before the admission's first await, and dropped once a refusal is decided. The
  pruning loop re-reads live holds after the listing and before each removal,
  holds taken meanwhile add to the shortfall, and an admission first waits for
  any in-progress prune of its own cache (`awaitPendingPrunes`).
- The hold is the full 25 GB for the whole run (`SIMPLE-ON-PURPOSE`): it does
  not shrink as the build writes, so free space already reflecting that growth
  is counted again and a second lane is deferred more readily. The floor, the 25
  GB headroom, pruning of idle caches only, and WIP preservation are unchanged.
- The measured footprint is the checkout's own target cache when its held run
  ends, kept per repository identity in the worker process; the largest figure
  wins (`SIMPLE-ON-PURPOSE`: one outsized build raises that repository's headroom until
  the worker restarts). It feeds `enforceEphemeralCargoBudget`'s default
  headroom and the hold, so every admission reads the same figure. Measuring
  lists the shared cache root as the admissions already do, once per held run.
  It measures target caches only: growth elsewhere (rootfs, image store, work
  volume) is not attributed.
- The ephemeral root's bytes and their timestamp are stored as one value
  (`ephemeralCargoRootMeasurement`), so the age can never describe a different
  figure.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@77df1186720a — since
  2026-12-05T05:57:09Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**.
- The incident evidence (worker logs, launcher readings, deployed version) is in
  the operator's private log archive, unreachable here. This PR does not claim
  concurrent lanes caused the two cycles; it closes a gap that produces exactly
  those readings.
- PR #5801 (closed and re-queued) carried the first half of this work; this
  branch continues from it and fixes its review finding (stale hold snapshot
  during a prune). That PR's pre-push blocks named
  `worker/deno/tests/fleet_babysitter_app_test.ts` and
  `worker/deno/tests/launcher_egress_probe_test.ts`; both pass here (86 passed
  with `claude_runner_test.ts`), and neither is touched by this diff.

## Evidence

Backend only; no UI file is touched.

```mermaid
sequenceDiagram
    participant A as Lane A agent
    participant G as heavy_build_gate (one process)
    participant M as Maintenance lane
    A->>G: parkInFlightBuild(holdHeadroom), 84.5 GB free
    G-->>A: admitted, holds 25 GB
    M->>G: heavyBuildAdmission, lists cache root
    Note over G: holds re-read after listing and before each removal
    G-->>M: merge-only: A's cache held, A's 25 GB subtracted
    A->>G: run ends → releaseCargoBuildHeadroom
```

Issue numbers this diff cites: #5797 (this issue); #5105 (ephemeral cargo root
telemetry and babysitter ledger); #3178, #4326, #4423 (existing budget,
merge-only and own-cache credit rules cited around the change).

## Reproduction

- **symptom** — a second cargo lane was admitted at 83.0 GB while a build
  admitted at 84.5 GB was still running (floor 46.0 GB, headroom 25.0 GB), and
  the stop message showed a stale `last measured 0.0 GB`.
- **status** — `partial` — reason: the real host incidents were not reproduced
  and their cause is not established (private archive); only the admission gap
  and the prune race were reproduced.
- **red runs** — an earlier run on this branch recorded the second-lane test red
  against base `heavy_build_gate.ts` and the root-age test red on base. In this
  branch's last two commits the race tests were observed red with their guard
  removed: with the post-listing re-read absent, maintenance removed the held
  lane's cache (`[path]` vs `[]`); with `awaitPendingPrunes` absent, the lane
  listed its cache while it was being removed; with the pre-removal re-check
  absent, lane B's cache was removed. All pass at the head. The review's two
  production-path reproductions are now regression tests: the shared-clone claim
  scan after a lane's measurement (distinct `<work>/<repo>` and
  `<work>/worktrees/lane-1/<repo>` paths), and maintenance admitted first at
  84.5 GB then an agent at 83 GB. They were not run against the previous head.
- **regression test** —
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - a second lane is refused against the first lane's admitted headroom (Issue #5797)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — "Deterministic regression reproduces the observed 84.5→42.4 GB and
  77.6→38.9 GB pressure patterns; admission/cleanup prevents repeat expensive
  starts, while a genuinely healthy host can proceed." — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::measured footprint - a lane whose build left 42.1 GB (84.5 → 42.4 GB) is not started again on 84.5 GB (Issue #5797)`,
  "measured footprint - a lane whose build left 38.7 GB (77.6 → 38.9 GB) is not
  started again on 77.6 GB", the two concurrent-lane replays ("replaying the
  84.5 → 42.4 GB cycle…", "replaying the 77.6 → 38.9 GB cycle…") and "a healthy
  host admits both lanes while the first holds its headroom", plus the two
  production paths: "the claim scan on the shared clone defers a repository whose
  lane build left 42.1 GB, though the lane's cache is gone" (with its
  healthy-host control and "one repository's footprint does not defer another
  repository"), and "an agent started after an admitted maintenance build counts
  its headroom" with "a healthy host admits maintenance and an agent together"
  and "a refused maintenance admission and a non-cargo checkout hold nothing" —
  reviewer: met (both cycles are replayed as one lane's own growth and as
  concurrent lanes; repeat starts are refused, the claim scan defers locally on
  the shared clone, a maintenance build and an agent cannot both count one
  headroom in either start order; a 200 GB host proceeds. The replays are
  scenarios, not the incidents' established cause. Two caveats: the milestone
  merge gate's own cargo runs are covered by the hold taken at admission, not by
  a hold of their own, and a sweep gated only when a branch is behind.)
- **partial** — "Measure and report attributable growth including
  unavailable/in-progress readings (not falsely zero); verify active-cache
  exclusion and concurrency safety." — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::measured footprint - an unreadable cache root is reported unavailable, not 0 GB, and leaves the headroom (Issue #5797)`,
  `worker/deno/tests/host_disk_root_age_5797_test.ts::Issue #5797 - the refresh names the age of the last completed root figure`,
  "another lane's admission does not prune a held lane's idle cache", "a
  re-check before each removal keeps a lane's cache that took a hold during the
  check", "two lanes started together at 84.5 GB admit exactly one", "a lane's
  admission waits for an in-progress removal of its own cache before listing it"
  — reviewer: partial — reason: each checkout's cargo target cache is now
  measured and logged, but growth on the rootfs, the image store and the work
  volume is still not attributed, and the footprint lives in worker memory only.
  (A maintenance build's own footprint is not measured: only held agent runs
  are.)
- **missing** — "Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. If the actual cause is
  already covered by a landed change, prove the deployed version and successful
  recovery rather than layering another implementation." — reviewer: missing —
  reason: needs the affected 460.4 GB host's deployed launcher and worker
  version, its private logs and a live Rust cycle there; none is reachable from
  this container.
- **met** — "Keep the existing protective floor and WIP preservation; no
  destructive unverified host cleanup." — evidence:
  `worker/deno/lib/heavy_build_gate.ts` (`judgeHostDiskForBuild` and
  `cargoBudgetNeededBytes` unchanged; holds and the measured footprint only add
  headroom; pruning only skips more, and no removal path is added),
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)`,
  `worker/deno/tests/execute_phase_host_disk_park_5077_test.ts` (the park path
  that preserves WIP is untouched) — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — "Every outcome of a branch you add needs a test": no test
  reached the hold re-check immediately before each removal — evidence:
  `worker/deno/lib/heavy_build_gate.ts:566` — reason: fixed in this diff (test
  "a re-check before each removal keeps a lane's cache that took a hold during
  the check", observed red with the re-check removed)
- **violation** — "Rendezvous, never sleep, to prove concurrency": the
  in-progress-removal test relied on two zero-delay timer turns across real file
  IO — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts:507` —
  reason: fixed in this diff (rewritten on `heavyBuildAdmission`, which does no
  file IO between its probe and listing, rendezvousing on the lane's probe call)
- **violation** — unreachable `measuredAt === undefined` condition — evidence:
  `worker/deno/lib/host_disk.ts:691` — reason: fixed in this diff (bytes and
  timestamp stored as one nullable `ephemeralCargoRootMeasurement`)
- **violation** — KISS/DRY: `OtherCargoBuildHolds.count` duplicated
  `checkoutPaths.length` and `checkoutPaths` was optional — evidence:
  `worker/deno/lib/heavy_build_gate.ts:340` — reason: fixed in this diff
- **violation** — "Never Fail Silently": the footprint's default listing counted
  an unreadable target dir as 0 GB — evidence:
  `worker/deno/lib/heavy_build_gate.ts` (`recordCargoBuildFootprint`) — reason:
  fixed in this diff (defaults to `strictlyMeasuredTargetDirs`, which rejects)
- **violation** — log levels: the unavailable footprint was logged at INFO —
  evidence: `worker/deno/lib/claude_runner.ts` (`runClaudeWithTimeout` finally)
  — reason: fixed in this diff (`{ measured, line }`; unavailable goes to WARN)
- **violation** — "A test must be able to fail on the wrong input": no fixture
  had a sibling cache, the incremental test passed with a 25 GB credit cap, and
  the unavailable test checked only the default headroom — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` — reason:
  fixed in this diff (40 GB sibling excluded; incremental at 60 GB; unavailable
  after a 42.1 GB measurement keeps 42.1 GB and still refuses)
- **violation** — "Every outcome of a branch you add needs a test": the
  missing-root branch — reason: fixed in this diff (test "a cache root that does
  not exist yet measures 0 GB and keeps the default headroom")
- **violation** — docs: `docs/CONTAINER.md` still said the credit and hold were
  the fixed 25 GB — reason: fixed in this diff
- **violation** — the runner test reads the host's real cache root, so it
  accepts either a `left` or an `unavailable` line — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts`
  (runClaudeWithTimeout test) — reason: not fixed; the exact figures are pinned
  by the direct `recordCargoBuildFootprint` tests, and the runner test only
  proves the wiring. Also not fixed: no test asserts that a run without a hold
  logs no footprint line.
- **violation** — DRY / twinned rule:
  `worker/deno/commands/reclaim_host_caches.ts` and
  `worker/deno/lib/fleet_babysitter_container.ts` still use the fixed 25 GB —
  reason: not fixed; they run in other processes and cannot read the worker's
  in-memory footprint, so the host reclaim may stop short of what a measured
  checkout's admission needs (that checkout then defers rather than parks).
- **violation** — "Dummy tests and how tests are refused" rule 2: the
  in-progress-removal test asserted the exact `listTargetDirs`/`removeDir`
  call sequence — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` — reason:
  fixed in this diff (the rendezvous stays; the test now asserts that lane B is
  not admitted while the removal is open, that its cache was removed once, and
  that after the removal the missing cache gets no credit, so lane B is
  merge-only)
- **clean** — Australian English; SIMPLE-ON-PURPOSE format; DRY (holds
  subtracted only in `enforceEphemeralCargoBudget`, all four callers pass them);
  replaced `shortfall` left no copy; nothing exists only for a test; fail loud
  (removal errors still reach `failures`, `done` never rejects); docs updated
  (`docs/CONTAINER.md`, module and function doc comments); temp dirs and
  released holds per test; review-enforced rules checked: Check where you
  insert, Dummy and "how" tests refused, over-engineering review. Optional, not
  chased: the `finally` in `runClaudeWithTimeout` releases the checkout's hold
  on every invocation, including ones that took none.

## Test Plan

- `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` (new, 28
  tests). Measured footprint (9): the shared-clone claim scan defers after a
  lane's measurement with the lane's cache gone, and another repository is not
  deferred; a lane whose build left 42.1 GB (84.5 → 42.4
  GB) or 38.7 GB (77.6 → 38.9 GB) is refused a repeat start on the same space
  and its claim deferred, and admitted on a 200 GB host; an incremental step
  whose cache is still there is admitted; an unreadable cache root is logged
  `unavailable`, not 0 GB, and leaves the headroom; a smaller later measurement
  keeps the larger; another lane subtracts a measured hold; a missing cache root
  measures 0 GB. With `cargoBuildHeadroomBytes` forced to the default 25 GB, 4
  of the first 6 went red (run before the review-driven fixture changes, not
  repeated after them); the incremental and unreadable-root tests guard against
  over-deferring and pass either way. The runClaudeWithTimeout test now also
  checks the footprint line is logged when the run ends. Concurrent holds (16):
  second lane refused against a held headroom and admitted after release
  (84.5/83.0 GB; 77.6/70.2 GB with a 10 GB own-cache credit); held lane's idle
  cache never pruned; healthy 200/190 GB host admits both; two lanes started
  together admit one; refused lane holds nothing; claim scan, maintenance
  admission and merge gate all subtract holds; no hold without `holdHeadroom`;
  `runClaudeWithTimeout` holds during a run and releases after; hold taken
  during maintenance's listing protects the cache and makes maintenance
  merge-only; an admission waits for an in-progress removal of its own cache;
  the pre-removal re-check keeps a cache whose lane took a hold mid-prune; both
  incident cycles replayed. Maintenance hold (3): an agent started after an
  admitted maintenance build is refused at 83 GB and admitted after the release;
  a 200 GB host admits both; a refused maintenance admission and a non-cargo
  checkout hold nothing. The healthy-host and no-hold tests pass on base by
  design (they guard against over-deferring).
- `worker/deno/tests/heavy_build_gate_3178_test.ts` and
  `milestone_presync_merge_only_4326_test.ts` each gain one test (the other
  tests in them are unchanged; the presync file's `runPresync` helper takes an
  optional extra-arguments parameter): the sweep releases the gate's hold when a
  repository's pass ends, built or deferred; the presync releases it after a
  landed sync, a deferral and a throwing sync.
- `worker/deno/tests/host_disk_root_age_5797_test.ts` (new): the age wording
  (red on base); the unmeasured and failed-refresh cases pin unchanged wording
  and pass on base.
- No test that exists on `main` was edited. Two tests this branch added earlier
  changed: the in-progress-removal test (call-order assertions replaced by
  admission and state assertions, see the standards review) and the presync
  file's `runPresync` helper (an optional extra-arguments parameter).
- On the head, run in this container: the concurrent-holds file (28 tests),
  `host_disk_root_age_5797`, `heavy_build_gate_3178` and
  `milestone_presync_merge_only_4326` (74 passed, 0 failed), then every
  `milestone_*`, `heavy_build_gate*`, `claude_runner*`, `cargo_claim*`,
  `execute_phase_host_disk*`, `quality_gate_cargo*`, `ephemeral_root*` and
  `host_disk_root*` test file: 2105 passed, 1 failed, 1 ignored. The one failure,
  `milestone_sync_gate_repair_test.ts::syncMilestoneBranchWithDefault - a clean
  merge's compiler failure is repaired before delivery`, fails at its push step
  on a `deno fmt --check` pre-push in its own temporary repository ("Found 1 not
  formatted file"); this diff does not touch that path, and it was not run on
  `main` here, so CI on the pushed head decides. `host_disk_test.ts` was not run
  (it hung past 10 minutes earlier and this diff does not touch `host_disk.ts`
  after the earlier commits). `deno lint` on `lib` and `tests` and `deno check`
  on `lib/*.ts` and the three changed test files are clean.
- The quality gate below predates this round's changes; CI and the worker re-run
  it.
- `./quality.sh < /dev/null` on the earlier head: exit 0,
  `Result: PASSED (with skipped
  checks)`; every stage passed, `deno tests`
  included, except config integration (no `.config.json`) and checkov (no
  checkov binary or image), which were skipped in this container. A first run
  failed only at gitleaks, which flagged the PEM markers in
  `worker/deno/lib/github_app_auth.ts` from the repository's initial commit: a
  `--depth=1` fetch of `main` in this run had cut the base's history, widening
  `77df1186..HEAD` to the root. The re-run on the unshallowed repository scanned
  the branch range and passed.
