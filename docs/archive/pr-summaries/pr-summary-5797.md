## Summary

Records the follow-up verification of #5797 after PR #5845 merged. This PR
changes no code. PR #5845 landed shared cargo admission holds, persisted
build-footprint measurements, safe cache reclaim and the root-refresh wording on
`main`. Fleet evidence since then shows a 460.4 GB host running that fix that
still fell below its floor mid-cycle, so the recurrence is not shown fixed. The
cause is still not attributed. This summary records that evidence and the
host-side steps that remain. Part of #5797.

- [x] Revalidate the issue against `main` and confirm PR #5845's scope is present.
- [x] Re-run the #5797, #5105 and #3178 regression tests on the head.
- [x] Check the fleet's release comments since the merge for a park-free cycle.
- [ ] Attribute the host growth and observe a park-free Rust-heavy cycle on the affected host.

## Spec

### Intent and Rationale

- The issue requires the delivered fix to be proved on the affected host. If
  that proof fails, it must not be reported as recovery. The release comments
  posted since PR #5845 merged are the only fleet evidence this container can
  read, and they show parks continuing.
- No code changes here. The growth after deployment is not attributed, and the
  reproduction standard rules out a fix built on an unverified diagnosis. A
  new guard would also be the parallel guard the issue rules out.

### Essential Design Decisions

- The two host-side criteria are recorded as `external:`. They need the
  affected host's worker logs, its deployed revision and time-aligned
  rootfs, work-volume, image-store and cache snapshots. None of these can be
  reached from this container.
- PR #5845's admission and reclaim code is unchanged. It was observed deferring
  a Rust claim correctly, so nothing in it is contradicted by the new evidence.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@eb7e32e6c2d5 — since 2026-12-05T05:57:09Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue.
  Classification: partially superseded. PR #5845 (`27d74fa65e`, merged
  2026-12-11T07:54Z) delivered the admission, measurement, reclaim and wording
  scope. The host-side verification and the attribution remain.
- Single host family, not fleet-wide: the parks below are on two 460.4 GB hosts,
  with machine-id suffixes `d7b87461…` and `35a2420b…`. Their host names are not
  in the comments. This run's own container is `Mac-Ultra-M2` (994 GB) on build
  `393ad0259b`, which contains `27d74fa65e`. It is not an affected host.
- On host `d7b87461…`, worker `vibe-coder-48393` deferred a Rust claim at
  10:20Z. The NEAT-AI-Lamarck#305 comment reads: "95.1 GB free, floor 46.0 GB +
  headroom 25.0 GB; 25.0 GB of headroom held by 1 other admitted cargo build on
  this host (Issue #5797)". That wording exists only from `27d74fa65e`, so the
  host was running the fix.
- The same worker then released VibeCoder#5879 at about 10:58Z with "20.0 GB
  free (4.3%) of 460.4 GB, floor 46.0 GB … ephemeral cargo root refresh in
  progress (last me…". That is about 75 GB lost in about 38 minutes while one
  25 GB cargo hold was admitted.
- Further parks since the merge on 460.4 GB hosts:
  - 09:45Z: 42.2 GB free, VibeCoder#5879.
  - 10:24Z: 45.0 GB free, VibeCoder#5896.
  - 10:26Z: 41.9 GB free, GRQ-AutoTrader#8494.
  - 17:17Z: 45.4 GB free, VibeCoder#5879.
- The release comments cut each detail off at 200 characters
  (`OUTCOME_DETAIL_MAX_LENGTH`), so the attribution text is not in the
  GitHub record.

## Evidence

Records post-deployment evidence only; no code is changed, so there is no
screenshot or new test.

```mermaid
flowchart LR
    M["PR #5845 merged 07:54Z"] --> D["10:20Z host d7b87461: Rust claim deferred by the #5797 hold at 95.1 GB"]
    D --> P["~10:58Z same worker: 20.0 GB free, parked below the 46.0 GB floor"]
    P --> U["Growth source unattributed: needs the host's worker log and footprint snapshots"]
```

- Release comments read with `gh api repos/stSoftwareAU/<repo>/issues/<n>/comments`
  for VibeCoder#5879, VibeCoder#5896, NEAT-AI-Lamarck#305 and
  GRQ-AutoTrader#8494, filtered to those posted or updated since
  2026-12-11T07:00Z.
- `git grep "headroom held by" 27d74fa65e^ -- worker/deno/lib` returns nothing.
  At the head, the wording is at `worker/deno/lib/heavy_build_gate.ts:743`.
- Provenance checked: #5797, #5105, #3178 and #5744, as cited by PR #5845. This
  PR adds no new issue citation.

## Reproduction

- **symptom** — mid-cycle host-disk parks on a 460.4 GB host that started above
  the 46.0 GB claim floor; observed again after PR #5845 was deployed.
- **status** — `not-run` — reason: the growth after deployment happens on fleet hosts this container cannot reach; no local command reproduces its unattributed source.
- **regression test** — `worker/deno/tests/heavy_build_gate_concurrent_holds_5797_test.ts`
  (PR #5845's replay of the 84.5→42.4 GB and 77.6→38.9 GB sequences), re-run
  green on this head. It covers admission only, not the growth after deployment.

## Acceptance Criteria

- **missing** — Establish whether the affected launcher actually ran the released
  fixes and attribute rootfs/cache/work-volume/store growth; don't invent an
  attribution. — reason: external: the operator must take the affected host's
  worker log for the 10:20–10:58Z window on 2026-12-11. Grep it for
  `Host disk:` and `ephemeral cargo root`, and record the launcher checkout's
  `git rev-parse HEAD`. Take read-only rootfs, work-volume and image-store
  sizes for the same window; no reclaim command is a measurement. The
  host-running-the-fix half is shown above for `d7b87461…`.
- **missing** — Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. If the actual cause is
  already covered by a landed change, prove the deployed version and successful
  recovery rather than layering another implementation. — reason: external: the
  affected host must complete a Rust-heavy cycle without a park, and the cycles
  observed since the merge still parked, so recovery is disproved, not pending.
  The operator must first confirm on that host that the launcher checkout's
  `git rev-parse HEAD` contains `27d74fa65e`, and that
  `cd worker/deno && deno test -A tests/launcher_parity_test.ts < /dev/null`
  passes. Then the 10:20–10:58Z loss must be attributed.

## Test Plan

- No tests added or edited.
- `cd worker/deno && timeout 600 deno test -A
  tests/heavy_build_gate_concurrent_holds_5797_test.ts
  tests/cargo_footprint_restart_5797_test.ts tests/host_disk_root_age_5797_test.ts
  tests/merge_fast_checks_cargo_hold_5797_test.ts
  tests/security_fix_discrimination_cargo_hold_5797_test.ts
  tests/host_cache_reclaim_test.ts tests/host_disk_reservations_5105_test.ts
  tests/heavy_build_gate_3178_test.ts < /dev/null`: 217 passed, 0 failed.
- `timeout 1500 ./quality.sh < /dev/null` on `6f054d7b87`: exit 0, PASSED with
  skipped checks. Config integration and Checkov were skipped because their
  tooling is not installed in this container.
- `deno task pr-summary-check --base main --labels bug,work-on`: 0 blocked,
  0 not checked. The issue's plain `## Acceptance` heading leaves the closure
  and two-axis review gates not applicable, so no reviewer sub-agents ran.

Not done: no code change and no attribution of the growth after deployment.
The affected host's logs, deployed revision and a park-free Rust-heavy cycle
were not observed. Remaining risk: parks continue on 460.4 GB hosts until the
growth source is attributed and addressed.
