## Summary

Persist measured cargo headroom across worker restarts and share admission
reservations with other workers and the babysitter. Preserve maintenance holds
through nested repair and verification, measure before release, and revalidate
cache activity before removal. Correct stale measurement wording. Part of #5797.

- [x] Recover the branch comparison and retain the valid checkpointed work.
- [x] Complete shared admission, durable measurements and safe reclaim.
- [x] Exercise incident sequences, concurrency, repair, launcher and WIP paths.
- [ ] Establish affected-host deployment revisions and complete growth attribution.
- [ ] Observe a subsequent affected-host Rust-heavy cycle using the delivered fix.

## Spec

### Intent and Rationale

- The existing cargo budget remains the admission owner. Its floor is preserved;
  measured target-cache requirements and outstanding holds increase the space a
  new build needs. A local deferral avoids another expensive start.
- Reuse the existing host reservation ledger, file lock, atomic writer and cache
  reclaim paths. No additional disk monitor or destructive host cleanup is added.

### Essential Design Decisions

- `cargoBuildHeadroomBytes` owns the requirement: at least 25 GiB, raised by the
  repository's largest retained target-cache measurement. Shared clones and lane
  worktrees use the final repository path segment; disposable discrimination
  checkouts inherit their source repository. Babysitter repairs use the largest
  persisted reading because their temporary clone names do not identify a repo.
- Measurements live in `cargo-build-footprints-v1.json` in the mounted host log
  directory. Locked atomic updates retain the largest reading without an age
  expiry; a smaller healthy build does not erase a larger observed requirement.
  Admission reports its age. This measures retained cache bytes, not a transient
  build peak or total host growth. Existing babysitter ledger records remain readable.
- Each invocation releases its own hold. Production admissions share
  `host-disk-reservations/admission.lock`; a busy transaction defers locally.
  Worker holds remain fully reserved after unexplained free-space drops and
  cannot excuse a below-floor dip. Normal completion removes their
  records; crash records expire after 24 hours. A conservative full hold may defer
  work even after some of its allowance has been consumed.
- Cache removal retains ownership, path, tag and protected-path checks. Host
  reclaim refreshes process activity and age after sizing; ephemeral reclaim
  rechecks write times and live holds. Measurement and process-table errors remain
  visible. Completed removals are still reported when a later recheck fails.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@1213bdc36810 — since 2026-12-05T05:57:09Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue.
  Classification: actionable. `INTENT.md` is absent locally and returned HTTP 404
  on main. GitHub comparison recovered merge base `e8a1675ab4a5`; current main was
  merged without dropping the checkpointed changes. PR #5801/#5804 review findings
  informed the remaining lifecycle and prune-race work.
- Single-host evidence: the mounted redacted operator archive identifies GRQ-25,
  2026-12-05 01:05–04:02 UTC, including the five reported parks totalling 11,937
  seconds. No fleet-wide conclusion is claimed. Raw private records are not copied
  into this public repository.
- Run `vibe-mx9rpsv6-4898b6` contains the 77.6→38.9 GiB sequence at
  02:12:54–02:38:24 UTC; `vibe-mx9u5yhp-b56c35` contains 84.5→42.4 GiB at
  03:31:34–04:01:35 UTC. The latter records a completed 7.2 GiB ephemeral-root
  sample at 04:01:53 UTC. That sample does not establish the cause of the host drop.
- Those archive records lack worker revision metadata and matching launcher,
  babysitter, rootfs, work-volume and image-store snapshots. Runtime messages show
  the #3178 floor protection and #5105 telemetry paths, but do not prove complete
  release deployment; #5744 launcher parity on GRQ-25 remains unverified. This
  branch has not been deployed or observed completing a GRQ-25 Rust-heavy cycle.
  A read-only SSH probe failed: `ssh: Could not resolve hostname grq-25:
  Temporary failure in name resolution`.

## Evidence

Backend/CLI change; no visual surface changed.

```mermaid
flowchart TD
    M[Target-cache measurement] --> P[Locked durable high water]
    P --> C[Shared cargo requirement]
    C --> A[Worker admission and claim scan]
    C --> B[Babysitter admission]
    C --> R[Launcher reclaim target]
    A --> L[Shared reservation transaction]
    B --> L
    L -->|sufficient space| H[Invocation owns its hold]
    L -->|short or busy| D[Defer locally]
    H --> V[Build, nested repair and verification]
    V --> M
    M --> E[Release only this invocation's hold]
```

- `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts` replays both
  incident pressure sequences and healthy-host controls; checks both maintenance
  start orders, simultaneous admissions, shared-clone deferral and prune races.
  These are deterministic admission scenarios, not an attribution of the incidents.
- `worker/deno/tests/cargo_footprint_restart_5797_test.ts` uses fresh module instances
  and the real filesystem ledger to check restart persistence, independent worker
  state, worker/babysitter ordering, cache survival, owner-only release, busy
  transactions, malformed state and maintenance measurement completion/failure.
- `worker/deno/tests/merge_fast_checks_cargo_hold_5797_test.ts` drives successful
  nested agent repair followed by suspended verification and competing admission.
  `worker/deno/tests/security_fix_discrimination_cargo_hold_5797_test.ts` checks
  that a disposable production discrimination checkout inherits its source's
  larger requirement.
- Provenance checked: #5797: Prevent recurrent mid-cycle host-disk parks by
  admitting Rust work with measured build headroom.
- #5744: Rust build caches are only reclaimed after a host hits the disk floor,
  and agent-worktree targets are out of reach: sweep idle cargo caches every launch.
- #5105: Agent-owned ephemeral cargo target dirs cannot be released mid-cycle
  (EACCES), and container-rootfs growth is unmeasured, so a Rust-heavy cycle hits
  the host disk floor.
- #3178: Disk gate stops claims but not builds: a below-floor host ran a 23 GB
  milestone-sync cargo build into the ephemeral root and the host ran out mid-run
  (GRQ-23).

## Reproduction

- **symptom** — repeated mid-cycle host-disk parks despite starting above the
  claiming floor, with an in-progress root refresh showing an old zero.
- **status** — `partial` — reason: admission and reclaim gaps are reproduced;
  the full affected-host growth cause and a deployed recovery cycle are not.
- **regression test** — `worker/deno/tests/host_cache_reclaim_test.ts::reclaim revalidates a cache that becomes active during size measurement`.
- Both new host-cache revalidation cases failed against unfixed `origin/main`
  production code in a disposable archive: the protected cache was removed.
  They pass with the fix. Restart deferral also failed against the unfixed
  checkpoint and passes with persistence; that is not claimed as a main-branch red.
  The worker-hold accounting regressions also failed against main's accounting
  function: it credited 15 GB of unexplained loss and allowed worker reservations
  to explain a below-floor dip. Both pass after the shared-owner change.

## Acceptance Criteria

- **missing** — Establish whether the affected launcher actually ran the released
  fixes and attribute rootfs/cache/work-volume/store growth; don't invent an
  attribution. — reason: the available single-host archive establishes the
  pressure sequences and a later root sample, but lacks deployed revision and
  time-aligned footprint evidence for those components.
- **missing** — Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. If the actual cause is
  already covered by a landed change, prove the deployed version and successful
  recovery rather than layering another implementation. — reason: local launcher
  parity passes; GRQ-25 parity, deployment of this branch and its subsequent
  Rust-heavy completion have not been observed.

## Test Plan

- Targeted admission, reclaim, measurement, maintenance, nested-repair, launcher,
  ledger and WIP regressions: 377 passed, zero failed. The additional routine-age
  revalidation was then exercised in `worker/deno/tests/host_cache_reclaim_test.ts`:
  103 passed. The prior summary's compiler-repair push failure passes in
  `worker/deno/tests/milestone_sync_gate_repair_test.ts`.
- Changed tests retain their behavioural assertions. The runner's measurement
  test now uses a deterministic 30 GiB cache instead of accepting either host
  measurement or failure. The shared-clone test checks the new age/unmeasured
  wording. Hold-release assertions await the now-async measurement lifecycle.
  Host-reclaim command fixtures supply a temporary HOME for log-directory
  resolution; existing refusal and successful-removal checks remain.
- Coverage through existing entry points includes
  `worker/deno/tests/heavy_build_gate_3178_test.ts`,
  `worker/deno/tests/milestone_presync_merge_only_4326_test.ts`,
  `worker/deno/tests/host_disk_root_age_5797_test.ts`,
  `worker/deno/tests/babysitter_host_disk_admission_5105_test.ts`,
  `worker/deno/tests/host_disk_reservations_5105_test.ts`,
  `worker/deno/tests/host_disk_reservations_wiring_5105_test.ts`,
  `worker/deno/tests/cargo_claim_deferral_4540_test.ts`,
  `worker/deno/tests/execute_phase_host_disk_park_5077_test.ts`,
  `worker/deno/tests/wip_checkpoint_test.ts` and
  `worker/deno/tests/launcher_parity_test.ts`.
- Admission call sites retain the protective floor, babysitter dip handling,
  provisional holds, refusal release, own-cache credit and WIP handling.
  Completion measures before releasing the invocation's hold. Healthy admission
  clears live holds on completion; retained measurement high waters intentionally
  outlive healthy runs. No user-data deletion path is added.
- New persistence validates record fields and uses existing locking/atomic-write
  helpers; ledger deletion is confined to the invocation's own recorded file.
  No dependency change was authored. The new module is registered in the required
  sweep coverage inventory. No twinned policy implementation was added: launcher
  reclaim and babysitter now consume the shared requirement owner.
- `accountHostDiskReservations` owns reservation consumption for worker and
  babysitter admission. Worker holds keep their full allowance; existing
  babysitter credit behaviour is retained. Its new negative and allowed controls
  ran with the restart/babysitter regressions: 56 passed, zero failed.
- Targeted Deno type checks and lint passed. `timeout 1200 ./quality.sh < /dev/null`
  exited 124 during the repository-wide TypeScript check. Its full Deno test suite
  passed (878.6 seconds), as did lint, completeness, Markdown, Mermaid, Semgrep,
  gitleaks and the deterministic guard checks. Config integration and Checkov
  were skipped. The overall full gate did not complete; it is not recorded green.
- `deno fmt --check` passed across 4,066 files. The standalone repository-wide
  `timeout 420 deno task check` was interrupted at the worker's wind-down notice
  before returning a verdict; it is not a pass. Targeted checks of changed modules
  passed earlier. Resume with `cd worker/deno && timeout 600 deno task check < /dev/null`,
  then rerun `timeout 1200 ./quality.sh < /dev/null` from the repository root in a
  run whose budget covers it.
- `deno task pr-summary-check` passed with the saved issue body, base `main`
  and labels `bug,top-priority`: zero blocked and zero unchecked
  gates; the issue's plain Acceptance heading makes the two-axis review gates
  not applicable. The executor instruction prohibited delegation.
- A further full-gate invocation is skipped for budget.

<!-- vibe-quality-gate-skipped required="1080s" remaining="467s" -->

**Full quality gate skipped — not enough run budget.** The full gate is skipped: it needs 1080s (gate assumed 15m plus 180s to fix, commit and push) and only 467s of run budget remain. The targeted checks (formatter, linter, type check and the tests covering the change) were run instead; the worker runs the full gate again before the PR is raised.

## Merge verification

Repository-wide TypeScript checking, CI, routine code review and a completed
full quality invocation remain pending. Actual affected-host recovery is an
outstanding acceptance requirement, beyond merge verification.

A normal `git push` timed out after 180 seconds with no output. `git ls-remote`
confirmed the feature branch at `e0013313`, which contains the source changes.
The final validation-record commit remains local. After completing type checking,
resume publication with `git push origin
issue-5797-prevent-recurrent-mid-cycle-host-disk-parks-by-adm-redo-2`; no hook was
bypassed.

Not completed: repository-wide type checking, the full gate and publication of
the final validation record; affected-host deployment/recovery and complete
incident attribution.
Remaining risk: retained target-cache measurements can understate transient peaks
or unrelated host growth; high-water reservations can conservatively defer work.
