# PR Summary — Issue #4540: the fleet cleans up its own container disk

## Summary

The fleet host ran short of disk and wedged every Rust repository. Two launcher
rules let the Apple `container` store grow until an operator cleared it by hand:

1. **The worker's tag prune untagged the review loop's image every launch.**
   `keepImages` carried only the worker's own chain. The review loop
   (`review-fleet-prs`) builds its own `vibe-coder:<hash>` from the same
   checkout (the reviewer providers change the hash), so each hourly worker
   launch removed it and the next review round rebuilt it.
   `~/logs/review-fleet-prs/runner.log*` shows `vibe-coder:9fd231923107` built
   5× and `c09a5f5095cf` 3×. Each rebuild is 2.4 GB of image and grows the
   builder cache, which reached **35 GB** on 2026-12-19.
2. **The store prune deleted the builder only below the 46 GB claiming floor.**
   Since #4540 the worker refuses every cargo repository below floor + 25 GB
   headroom (71 GB on a 460 GB host). On 2026-12-19 the host sat at 59 GB free:
   the worker refused every Rust repository while the 35 GB cache was never
   touched. `host-cache-reclaim` already reclaims toward floor + headroom; the
   builder now goes at the same line.

Part of #4540

Closes #6042

Issue #4540 is already closed: its two expected behaviours (reclaim and claim at
the cargo headroom) were delivered by #4541. This PR extends the same
floor-plus-headroom line to the builder delete and stops the review image
rebuild loop, so no criterion of the issue remains unmet.

### Changes

- `container_launch.ts`: new `siblingImages` input, appended (deduplicated)
  after the worker's own chain in `keepImages`.
- `container_launch_plan.ts`: a worker launch resolves the review image chain
  (standard tag, plus extension tag when one is configured) and passes it as
  `siblingImages`. A review round's plan is unchanged.
- `container_store_prune.ts`: `builderDeleteReason` deletes below
  `cargoBudgetNeededBytes(floor, EPHEMERAL_CARGO_HEADROOM_BYTES)`, and the
  reason names both terms.
- `docs/CONTAINER.md`, `docs/TROUBLESHOOTING.md`: both said the builder cache is
  "never pruned", which has been out of date since #227. They now describe the
  review image in the keep chain and the floor + headroom builder line.

## Spec

### Intent and Rationale

- An unattended host must not need an operator to reclaim container disk.
- Issue #493's rule is kept: the builder goes only where the worker itself
  considers the host short. Since #4540, short of the cargo line _is_ short by
  the worker's own measure.

### Essential Design Decisions

- The review chain is resolved where the review tag is derived
  (`buildLaunchPlanForCommand`), so it cannot drift from what
  `ensureReviewImage` builds.
- **Governing issue:** #4540 (author `nleck`, closed), linked above by the
  anchored `Part of #4540` line. Its verbatim text that requires the new builder
  threshold: "In the band between the floor and floor + 25 GB, the worker claims
  Rust issues it will refuse to build, and nothing reclaims the space that would
  let it build them." and "The host cache reclaim starts below floor +
  `EPHEMERAL_CARGO_HEADROOM_BYTES`, not just below the floor, so stale host
  build caches are cleared before cargo work is refused." The builder is a host
  build cache, so it is deleted at the same floor + headroom line. #493 (also
  `nleck`) allows exactly this: "The builder-delete decision must use the same
  floor the worker claims at, or a floor derived from it with the difference
  stated in code and justified by measurement." (the reason string now states
  both terms).
- **Review-image retention requirement:** #6042 now supplies the explicit
  requirement, quoted verbatim: "Expected: a worker launch's keep list also
  carries the review loop's image chain (standard tag, plus the extension tag
  when one is configured), resolved where the review tag is derived, so it
  cannot drift from what `ensureReviewImage` builds. A review round's own plan
  is unchanged." The old single-image expectation intentionally changes;
  `run_sh_launcher_test.ts`, `run_ps1_launcher_test.ts` and
  `container_launch_plan_command_test.ts` retain the worker-first assertion and
  require a distinct review image. The plan tests also retain the review round's
  own unchanged keep list. Owner `nleck` approved the fleet-authored #6042 by
  adding `work-on` at 2026-12-20 07:15:22 UTC; the requirement text is
  unchanged. This supplies the trusted issue evidence required by
  CODING-STANDARDS.md.

### Undiscoverable Facts

- Observed on the operator's host 2026-12-19/20: deleting the builder by hand
  freed 38.9 GB, and deleting the review image by hand caused an immediate
  rebuild by the review loop.

## Evidence

- Red/green: `container_launch_plan_command_test.ts` fails without the fix
  (`3 passed | 1 failed`, `keepImages` missing the review image) and passes with
  it. `container_store_prune_test.ts` plus `container_launch_test.ts`: 98
  passed.
- `./quality.sh`: type check, lint, fmt, markdownlint and mermaid passed on the
  author's host. Its deno tests failed there for reasons unrelated to this
  change: a shared deno cache race on two `idle_task_*` files (both pass in
  isolation), and 38 failures in `npm_audit_track_5717`,
  `agent_credential_mask_5879`, `fleet_babysitter_container_4738`,
  `claude_runner_guest_memory_handle_kill_5638`, `pwsh_suites_in_the_gate`,
  `credential_channel_4705` and `babysitter_split_out_round_5896`, which also
  fail on unmodified `origin/main` because the host's `/usr/bin/jq` is Apple jq
  1.7.1. CI is the authority for these.
- Docs read and updated: `docs/CONTAINER.md` (image prune boundaries),
  `docs/TROUBLESHOOTING.md` (store full).

## Test Plan

- Added:
  `buildContainerLaunchPlan - the keep chain also carries the review
  loop's images…`
  and
  `builderDeleteReason - deletes the builder where the
  worker refuses cargo builds for want of disk`.
- Extended: `review launch plan installs Claude and Codex…` now asserts
  `worker.keepImages == [worker.image, review.image]` and
  `review.keepImages == [review.image]`.
- Modified, `builderDeleteReason` tests from #493
  (`worker/deno/tests/container_store_prune_test.ts`):
  - The "keeps the builder on a claiming host" case moved from 56.3 GB to 80 GB
    free, because at 56.3 GB the worker now refuses cargo work (obsolete base
    behaviour: builder kept at 56.3 GB). The protection still holds: a host that
    clears floor + headroom keeps its cache
    (`container_store_prune_test.ts::builderDeleteReason - keeps the builder on
    a host the worker claims everything on (Issue #493)`).
  - The explicit-percent override case moved from 56.3 GB to 100 GB, so it sits
    above the 92.1 GB override floor and below the 117.1 GB floor + headroom
    line: it now proves the headroom applies to an override floor too. The "92.1
    GB floor" assertion is unchanged
    (`container_store_prune_test.ts::builderDeleteReason - an explicit percent
    override still deletes earlier (Issue #493)`).
  - A new test covers the 46–71 GB band from this incident
    (`container_store_prune_test.ts::builderDeleteReason - deletes the builder
    where the worker refuses cargo builds for want of disk`).
  - The low-space message assertion now expects "below the 45.0 GB the worker
    needs to claim every repository", the reason string that names both terms.
- Modified, launcher keep-list tests (`run_sh_launcher_test.ts`,
  `run_ps1_launcher_test.ts`): the expected keep list gains the review loop's
  image after the worker image (obsolete base behaviour: a single kept
  reference), and still asserts the worker image first. The check that the
  plan's keep token reaches `--keep` whole is unchanged.
