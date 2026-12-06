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
locally instead of claiming and parking it.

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

- Holds live in memory in the worker process, keyed by checkout path. Only the
  agent step takes one (`parkInFlightBuild(..., { holdHeadroom: true })` from
  `runClaudeWithTimeout`), released in that function's `finally`. A hold never
  outlives the process, so a crash leaves no stale state. Holds in separate
  processes or containers on one host do not see each other; the lanes concerned
  share one process. Two overlapping runs in the same checkout would share one
  key; a lane runs its steps one after another.
- The hold is set in the same synchronous block that reads the others' holds,
  before the admission's first await, and dropped once a refusal is decided. The
  pruning loop re-reads live holds after the listing and before each removal,
  holds taken meanwhile add to the shortfall, and an admission first waits for
  any in-progress prune of its own cache (`awaitPendingPrunes`).
- The hold is the full 25 GB for the whole run (`SIMPLE-ON-PURPOSE`): it does
  not shrink as the build writes, so free space already reflecting that growth
  is counted again and a second lane is deferred more readily. The floor, the 25
  GB headroom, pruning of idle caches only, and WIP preservation are unchanged.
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
  absent, lane B's cache was removed. All pass at the head.
- **regression test** —
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - a second lane is refused against the first lane's admitted headroom (Issue #5797)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Deterministic regression reproduces the observed 84.5→42.4 GB
  and 77.6→38.9 GB pressure patterns; admission/cleanup prevents repeat
  expensive starts, while a genuinely healthy host can proceed." — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - replaying the 84.5 → 42.4 GB cycle refuses every repeat cargo start while the first holds its headroom (Issue #5797)`,
  the 77.6 → 38.9 GB replay, and "a healthy host admits both lanes while the
  first holds its headroom" — reviewer: partial — reason: both cycles are now
  replayed reading by reading as refused repeat starts and claim-scan deferrals,
  but a park caused by a single admitted lane's own growth is not prevented, and
  the replay cannot be tied to the incidents' real cause.
- **partial** — "Measure and report attributable growth including
  unavailable/in-progress readings (not falsely zero); verify active-cache
  exclusion and concurrency safety." — evidence:
  `worker/deno/tests/host_disk_root_age_5797_test.ts::Issue #5797 - the refresh names the age of the last completed root figure`,
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - a hold taken while maintenance lists the cache root protects that lane's cache and defers maintenance (Issue #5797)`,
  "a lane's admission waits for an in-progress removal of its own cache before
  listing it", "a re-check before each removal keeps a lane's cache that took a
  hold during the check" — reviewer: partial — reason: the in-progress reading
  is no longer a bare zero and active-cache exclusion and in-process concurrency
  are tested, but growth is not attributed across rootfs, store, caches and work
  volume, and holds in separate processes do not see each other.
- **missing** — "Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. If the actual cause is
  already covered by a landed change, prove the deployed version and successful
  recovery rather than layering another implementation." — reviewer: missing —
  reason: needs the affected host's deployed version, its logs and a live Rust
  cycle there; none is reachable from this container.
- **met** — "Keep the existing protective floor and WIP preservation; no
  destructive unverified host cleanup." — evidence:
  `worker/deno/lib/heavy_build_gate.ts` (floor and headroom arithmetic
  unchanged; pruning narrowed to idle, unheld caches),
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)`,
  `worker/deno/tests/execute_phase_host_disk_park_5077_test.ts` — reviewer: met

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

- `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` (new, 16
  tests): second lane refused against a held headroom and admitted after release
  (84.5/83.0 GB; 77.6/70.2 GB with a 10 GB own-cache credit); held lane's idle
  cache never pruned; healthy 200/190 GB host admits both; two lanes started
  together admit one; refused lane holds nothing; claim scan, maintenance
  admission and merge gate all subtract holds; no hold without `holdHeadroom`;
  `runClaudeWithTimeout` holds during a run and releases after; hold taken
  during maintenance's listing protects the cache and makes maintenance
  merge-only; an admission waits for an in-progress removal of its own cache;
  the pre-removal re-check keeps a cache whose lane took a hold mid-prune; both
  incident cycles replayed. The healthy-host and no-hold tests pass on base by
  design (they guard against over-deferring).
- `worker/deno/tests/host_disk_root_age_5797_test.ts` (new): the age wording
  (red on base); the unmeasured and failed-refresh cases pin unchanged wording
  and pass on base.
- No existing test was edited.
- On the head: the two new files plus `heavy_build_gate_3178`,
  `_agent_release_5105`, `_in_flight_4413`, `_in_flight_4423`,
  `_reservations_5105`, `quality_gate_cargo_headroom_5739`,
  `execute_phase_host_disk_park_5077`, `claude_runner_host_disk_4390`,
  `ephemeral_root_telemetry_5105`, `host_disk_test.ts` and
  `cargo_claim_deferral_4540`: `ok | 146 passed | 0 failed`. `deno check` on the
  three changed lib files and `deno lint` clean.
- `./quality.sh < /dev/null` on the head: exit 0,
  `Result: PASSED (with skipped
  checks)`; every stage passed, `deno tests`
  included, except config integration (no `.config.json`) and checkov (no
  checkov binary or image), which were skipped in this container. A first run
  failed only at gitleaks, which flagged the PEM markers in
  `worker/deno/lib/github_app_auth.ts` from the repository's initial commit: a
  `--depth=1` fetch of `main` in this run had cut the base's history, widening
  `77df1186..HEAD` to the root. The re-run on the unshallowed repository scanned
  the branch range and passed.
