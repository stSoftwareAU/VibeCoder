## Summary

Lanes in one worker process (the issue slots and the `m1` maintenance lane) each
checked cargo admission against the same host free-space figure. So two Rust
builds could both be admitted against one 25 GB headroom: at 84.5 GB free with a
46.0 GB floor (71 GB needed), a second lane at 83.0 GB was admitted while the
first build was still running. Now an agent step admitted in a cargo checkout
holds its 25 GB headroom until the agent run ends. Every other cargo admission
in the same worker subtracts the headroom held by other checkouts: the in-flight
park, the maintenance and milestone build, the merge gate's cargo skip, and the
issue scan's dry run. The scan therefore defers a cargo repository locally
instead of claiming it and parking it.

The host-disk stop message read "ephemeral cargo root refresh in progress (last
measured 0.0 GB)". That figure was recorded at the start of the cycle. The
message now gives its age and says growth since then is not measured yet.

Whether the affected launcher ran the released fixes, and what actually grew on
the host, needs that host's private log archive. A real cycle on the affected
host also needs that host. Neither is reachable from this container. Part of
#5797.

## Spec

### Intent and Rationale

- The existing admission (`enforceEphemeralCargoBudget`, Issues #3178, #4423,
  #4540) is per checkout and stateless. Each lane's check passes against free
  space that another admitted build is still writing into. The hold goes into
  that shared owner rather than into a new guard, so every caller reads the same
  arithmetic.
- The stop message's `last measured 0.0 GB` came from the cycle-start record
  after the target release (Issue #5105). Giving its age makes it clear the
  figure is stale, not a current zero.

### Essential Design Decisions

- Holds live in memory in the worker process, keyed by checkout path. Only the
  agent step takes one (`parkInFlightBuild(..., { holdHeadroom: true })` from
  `runClaudeWithTimeout`). It is released in the `finally` of
  `runClaudeWithTimeout`. A hold never outlives the process, so a crash cannot
  leave stale state behind.
- The hold is taken in the same synchronous block that reads the other lanes'
  holds, before the admission's first await. Two concurrent calls therefore
  cannot both count the same space. A refused admission drops its hold once
  decided. A concurrent check made in that window still counts it, which errs
  towards deferring.
- The hold is the full 25 GB for the whole run, marked `SIMPLE-ON-PURPOSE`. It
  does not shrink as the build consumes space, so a second lane is deferred more
  readily. The floor, the 25 GB headroom and WIP preservation are unchanged.
- A hold raises other lanes' shortfall, and a non-dry-run admission covers a
  shortfall by pruning idle sibling caches. So a checkout that holds headroom
  has its cache treated as active, whatever its last write time: it is reported
  as `held sibling caches` and never pruned. Another lane's admission is
  deferred instead of deleting a live run's cache. Pruning otherwise still takes
  only idle sibling caches, never the checkout's own or one written in the last
  20 minutes.
- Assumptions:
  - Holds in separate worker processes or containers on one host do not see each
    other. The lanes concerned share a process (`lane_worktree.ts`).
  - Two overlapping runs in the same checkout share one key. A lane runs its
    steps one after another.
  - Milestone and maintenance builds subtract holds but do not take one.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@4941eb38dc0a — since
  2026-12-05T05:57:09Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classified **actionable**.
- The incident evidence (worker logs, launcher readings, deployed version) is in
  the operator's private log archive, which this container cannot read. This PR
  does not claim that concurrent lanes caused the two cycles. It closes a gap
  that produces exactly those readings.

## Evidence

Backend only. No UI file is touched.

```mermaid
sequenceDiagram
    participant A as Lane s1 agent
    participant G as heavy_build_gate (one process)
    participant B as Lane s2 agent
    A->>G: parkInFlightBuild(holdHeadroom), 84.5 GB free
    G-->>A: admitted, holds 25 GB
    B->>G: parkInFlightBuild(holdHeadroom), 83.0 GB free
    G-->>B: parked: 83.0 − 25.0 held < 46.0 + 25.0
    A->>G: run ends → releaseCargoBuildHeadroom
    B->>G: next claim: admitted
```

Issue numbers this diff cites:

- #5797: Prevent recurrent mid-cycle host-disk parks by admitting Rust work with
  measured build headroom
- #5105: the ephemeral cargo root telemetry and babysitter ledger, already cited
  by the code around the change.

## Reproduction

- **symptom** — two lanes passed cargo admission against the same free space. A
  second lane at 83.0 GB was admitted while a build admitted at 84.5 GB was
  still running (floor 46.0 GB, headroom 25.0 GB). The stop message showed a
  stale `last measured 0.0 GB`.
- **status** — `partial` — reason: the real host incidents were not reproduced
  and their cause is not established, because that evidence is in the operator's
  private archive; only the admission gap was reproduced.
- **red against base** — a scratch test (deleted after the run) drove
  `parkInFlightBuild` for two cargo checkouts. Against the base
  `heavy_build_gate.ts` it failed (`FAILED | 0 passed | 1 failed`; the second
  lane was admitted at 83.0 GB). With the fix it passed. The stale-figure test
  failed on base and passes now.
- **regression test** —
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - a second lane is refused against the first lane's admitted headroom (Issue #5797)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — "Deterministic regression reproduces the observed 84.5→42.4 GB
  and 77.6→38.9 GB pressure patterns; admission/cleanup prevents repeat
  expensive starts, while a genuinely healthy host can proceed." — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` (the 84.5
  and 77.6 GB lanes, the healthy 200/190 GB host, and the claim-scan deferral) —
  reviewer: partial — reason: the tests replay the cycles' starting readings as
  concurrent admissions but not the drop itself, and a park caused by a single
  lane's own growth is not prevented. Neither can be tied to the incidents
  without the private evidence.
- **partial** — "Measure and report attributable growth including
  unavailable/in-progress readings (not falsely zero); verify active-cache
  exclusion and concurrency safety." — evidence:
  `worker/deno/tests/host_disk_root_age_5797_test.ts::Issue #5797 - the refresh names the age of the last completed root figure`,
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - two lanes started together at 84.5 GB admit exactly one (Issue #5797)`,
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)`
  — reviewer: partial — reason: the in-progress reading is no longer a bare
  zero, a held lane's cache is excluded from pruning, and concurrency within one
  process is tested; growth is still not attributed across rootfs, store, caches
  and work volume, and holds in separate processes or containers do not see each
  other.
- **missing** — "Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. If the actual cause is
  already covered by a landed change, prove the deployed version and successful
  recovery rather than layering another implementation." — reviewer: missing —
  reason: needs the affected host's deployed version, its logs and a live Rust
  cycle there. None of these is reachable from this container.
- **met** — "Keep the existing protective floor and WIP preservation; no
  destructive unverified host cleanup." — evidence:
  `worker/deno/lib/heavy_build_gate.ts` (floor and headroom arithmetic
  unchanged; a holding checkout's cache is never a prune candidate),
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts::concurrent holds - another lane's admission does not prune a held lane's idle cache (Issue #5797)`,
  `worker/deno/tests/heavy_build_gate_in_flight_4423_test.ts`,
  `worker/deno/tests/execute_phase_host_disk_park_5077_test.ts` — reviewer: met
- **unrequested** — `heavyBuildAdmission` and `shouldSkipEphemeralCargoBuild`
  (maintenance build and merge gate) also subtract other lanes' holds —
  reviewer: unrequested — reason: the issue asks shared admission to "account
  for … concurrent footprints". Those are the same shared admission, and leaving
  them out would let a maintenance build overrun an agent's headroom.
- **unrequested** — the `docs/CONTAINER.md` wording — reviewer: unrequested —
  reason: it documents the changed behaviour, as the docs-change rule requires.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — "Every changed call site needs a test that goes red without
  it": the maintenance admission and the merge-gate skip had no test with
  another lane holding — evidence: `worker/deno/lib/heavy_build_gate.ts:564` —
  reason: fixed in this diff (the tests "the maintenance admission is merge-only
  …" and "the merge gate skips the cargo build …")
- **violation** — "Prose about the PR's own change": "A refused build holds
  nothing" was absolute, but the hold exists until the admission is decided —
  evidence: `docs/CONTAINER.md:1963` — reason: fixed in this diff (reworded
  there and in `worker/deno/lib/heavy_build_gate.ts` to describe the provisional
  window)
- **violation** — the refused-lane test did not cover the provisional window —
  evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts:199` —
  reason: fixed in this diff (the claim now names the window; the test's wrong
  comment about when the hold is taken is corrected)
- **violation** — naming accuracy: a held lane's old cache was reported as a
  "recent sibling cache" — evidence: `worker/deno/lib/heavy_build_gate.ts:449` —
  reason: fixed in this diff (reported separately as `held sibling caches`,
  shown only when non-zero so existing report strings are unchanged)
- **violation** — the test file's header comment did not name the held-cache
  rule — evidence:
  `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts:1` — reason:
  fixed in this diff
- **violation** — KISS/DRY: `OtherCargoBuildHolds.count` duplicates
  `checkoutPaths.length` and `checkoutPaths` is optional — evidence:
  `worker/deno/lib/heavy_build_gate.ts:329` — reason: not fixed; kept so the
  existing `{ bytes, count }` shape and log wording stay as they are
- **clean** — SIMPLE-ON-PURPOSE format; DRY (subtraction only in
  `enforceEphemeralCargoBudget`); Australian English; review-enforced rules
  checked: Check where you insert, Dummy and "how" tests refused; no host state
  inherited (temp dirs, faked root, holds released in `finally`); no sleeps;
  named tests exist; no persisted shape change; nothing exists only for a test.

## Test Plan

- New `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts`:
  - The 84.5 GB lanes (second lane refused with the hold note; admitted after
    release) and the 77.6/70.2 GB lanes with a 10 GB own-cache credit.
  - Another lane's admission does not prune a held lane's idle cache: lane A is
    admitted at 84.5 GB with a 15 GB cache last written 30 minutes ago; lane B
    at 83.0 GB is parked, nothing is removed, and the report counts A's cache as
    held sibling caches. After A's hold is released, B at 60 GB prunes that
    cache and is admitted. Red on the previous head
    (`FAILED | 0 passed | 1 failed`; B was admitted by deleting A's cache),
    green now.
  - A healthy 200/190 GB host admits both lanes.
  - Two lanes started together admit exactly one.
  - A refused lane leaves only one other hold.
  - The claim scan defers while a hold exists.
  - A call without `holdHeadroom` takes no hold.
  - The maintenance admission is merge-only, and the merge gate skips cargo,
    while another lane holds.
  - `runClaudeWithTimeout` holds during a live run and releases on return.
  - The healthy-host and no-hold tests pass on base by design; they guard
    against over-deferring.
- New `worker/deno/tests/host_disk_root_age_5797_test.ts`: asserts
  `last measured 0.0 GB 10m 0s ago; growth since then is not measured yet`. Red
  on base (`2 passed | 1 failed`), green after. The unmeasured and failed cases
  pin unchanged wording.
- No existing test was edited.
- After the held-cache fix: the concurrent-holds file `11 passed | 0 failed`;
  all `heavy_build_gate_*` files with
  `quality_gate_cargo_headroom_5739_test.ts`,
  `execute_phase_host_disk_park_5077_test.ts`, `host_disk_root_age_5797_test.ts`
  and `claude_runner_host_disk_4390_test.ts`: `ok | 85 passed | 0 failed` (and
  86 with the 4390 and root-age files before the label change). `deno check` and
  `deno lint` clean on both changed files. The full `./quality.sh` was not
  re-run in this pass; the worker re-runs it.
- The 12 touched or related files (the two new ones, the heavy_build_gate 3178,
  4413, 4423, reservations-5105 and agent-release-5105 files,
  `ephemeral_root_telemetry_5105_test.ts`, `host_disk_test.ts`,
  `claude_runner_host_disk_4390_test.ts`,
  `claude_runner_babysitter_dip_wait_5105_test.ts`,
  `execute_phase_host_disk_park_5077_test.ts`): `ok | 130 passed | 0 failed` at
  the first commit. After the review fixes, the concurrent-holds file passes
  `10 passed | 0 failed`, together with 4423 and 3178 at `53 passed | 0 failed`.
- `./quality.sh < /dev/null` on the head: exit 0,
  `Result: PASSED (with skipped
  checks)`. Every stage passed, `deno tests`
  included, except two that were skipped in this container: config integration
  (no `.config.json`) and checkov (no checkov binary or image). A first attempt
  was cut off by a 900s timeout during `deno tests`; the re-run finished in
  about 17 minutes.
