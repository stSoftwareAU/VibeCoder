## Summary

A host-disk park's release record now keeps the growth attribution the guard
writes. Until now the release comment cut every `no_pr` detail at 200
characters. That cut fell just after the free-space figure, so the text naming
where the space went never reached GitHub: the ephemeral cargo root figure and
its age, other lanes' cargo holds, and the launcher's largest host directories.
A `host_disk` outcome now gets a 700-character detail bound
(`OUTCOME_HOST_DISK_DETAIL_MAX_LENGTH`), and its outcome block cap grows by the
same allowance. Every other outcome is unchanged.

PR #5845 (`27d74fa65e`) already landed the admission, measurement and reclaim
scope. The growth seen after it deployed is still unattributed, and no park-free
cycle has been observed on the affected host. Part of #5797.

- [x] Revalidate the issue against `main` and confirm PR #5845's scope is
      present.
- [x] Keep the host-disk attribution whole in the release record (this diff).
- [ ] Attribute the host growth and observe a park-free Rust-heavy cycle on the
      affected host.

## Spec

### Intent and Rationale

- The attribution criterion could not be met because the record dropped the
  attribution. The comment on #5797 itself ends
  `ephemeral cargo root refresh
  in progress (last me…`. This change makes the
  next park on any host record its own attribution, so the cause can be read
  from GitHub. It does not need log access.
- No admission or reclaim behaviour changes. The growth after deployment is
  unattributed, so changing the guard would be a speculative fix, and a new
  guard would be the parallel guard the issue rules out.

### Essential Design Decisions

- `outcomeDetailMaxLength` in `worker/deno/lib/heartbeat_storage.ts` owns the
  bound. Both sinks call it: the release pointer (`releaseReasonLine`) and the
  `no_pr` outcome block. The block cap grows by exactly the extra detail
  allowance, so a long preserved-WIP line cannot push the detail out.
- The wider bound is keyed on the `host_disk` failure category, not on the
  message text. A quoted "host disk below its floor" in another outcome
  therefore cannot widen its record.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@a3b4dd95e26f — since
  2026-12-05T05:57:09Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: partially superseded. PR #5845
  (`27d74fa65e`, merged 2026-12-11) delivered the admission, measurement,
  reclaim and wording scope. Attribution and host-side verification remain.
- Release comments since that merge show host `d7b87461…` running the fix, then
  parking. At 10:20Z it deferred a Rust claim with the #5797 "headroom held by 1
  other admitted cargo build" wording. At about 10:58Z it parked VibeCoder#5879
  at 20.0 GB free, against a 46.0 GB floor. Other parks on 460.4 GB hosts
  included non-cargo VibeCoder issues (#5879, #5896). This is single-host-family
  evidence, not fleet-wide.
- `FailureCategory` spells the host-disk class `host_disk`. `host-disk` is only
  its display name.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart LR
    G["host-disk guard: floor verdict + attribution"] --> M["park message (inFlightParkReason)"]
    M --> B["outcomeDetailMaxLength: host_disk → 700, else 200"]
    B --> P["release pointer line"]
    B --> O["no_pr outcome block (cap + same allowance)"]
```

- Provenance: #5797 (this issue), #5105, #4360 and #5845 are cited as before.
  The diff adds no new issue number.

## Reproduction

- **symptom** — host-disk park release comments end mid-attribution
  (`…ephemeral cargo root refresh in progress (last me…`), so the growth cannot
  be attributed from the record; the parks themselves continue on 460.4 GB
  hosts.
- **status** — `partial` — reason: the record truncation was observed red
  against the unfixed code and green after the fix; the unattributed host growth
  itself happens on fleet hosts this container cannot reach and was not
  reproduced.
- **regression test** —
  `worker/deno/tests/heartbeat_outcome_render_test.ts::outcome render - host-disk park: the no_pr clause keeps the growth attribution and the park note (Issue #5797)`

## Acceptance Criteria

- **missing** — Establish whether the affected launcher actually ran the
  released fixes and attribute rootfs/cache/work-volume/store growth; don't
  invent an attribution. — reason: external: the fleet operator must read the
  first host-disk park record written after this merges, which now carries the
  attribution whole. They must also take read-only rootfs, work-volume and
  image-store sizes on host `d7b87461…`, and record the launcher checkout's
  `git rev-parse HEAD`. That the host ran the fix is already shown above.
- **missing** — Verify launcher parity and a subsequent real affected-host
  Rust-heavy cycle completing without a host-disk park. — reason: external: the
  affected host must complete a Rust-heavy cycle without a park. First run
  `cd worker/deno && deno test -A tests/launcher_parity_test.ts < /dev/null` on
  that host's launcher checkout, and confirm it contains `27d74fa65e`.

## Test Plan

- Added four tests to `worker/deno/tests/heartbeat_outcome_render_test.ts`. They
  build the park message with the real producers (`judgeHostDiskForBuild`,
  `inFlightParkReason`) and the monitor's detail format.
  - The `no_pr` clause keeps the attribution tail and the park note when a long
    preserved-WIP line is present.
  - The release pointer line keeps the same text.
  - Control: the same message under the `timeout` category is still cut at 200
    characters.
  - Boundary: a host-disk message longer than 700 characters is still bounded.
- Red before the fix: the first two tests failed (`17 passed | 2 failed`). The
  clause ended at `…(last me…`. Green after: `20 passed | 0 failed`.
- No existing assertion was edited or removed.
- The 27 test files that assert the `no_pr` block or release text, plus
  `worker/deno/tests/heartbeat_body_render_test.ts`, passed: 577 passed, 0
  failed.
- `timeout 1500 ./quality.sh < /dev/null` on `97710279`: exit 0, PASSED with
  skipped checks. Config integration and Checkov were skipped because their
  tooling is not installed in this container.

Not done: the growth is not attributed, and no park-free Rust-heavy cycle was
observed on the affected host. Remaining risk: 460.4 GB hosts keep parking until
the source, which the new records will name, is addressed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
