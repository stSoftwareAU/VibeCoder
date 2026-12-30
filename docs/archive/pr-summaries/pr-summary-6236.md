## Summary

Moved the first of the four clean-up jobs, `stale_workdir.ts`, to Rust. The
existing tests now drive the Rust, and the TypeScript logic is deleted here.
#6235 allows one change per PR and two PRs per port, so `session_sweep`,
`log_rotation` and `worker_log_gzip` stay in TypeScript for their own PRs.

`deno task test:unit` now builds the checkout's Rust binary first, as
`./quality.sh` already did. Without that, the worker's pre-push unit run tested
this port against the older binary in the image and refused the push.

Part of #6236

- [x] Stale-workdir logic to Rust (this PR).
- [ ] Stale-workdir tests to Rust.
- [ ] Session-sweep logic, then its tests.
- [ ] Log-rotation logic, then its tests.
- [ ] Worker-log-gzip logic, then its tests.

## Spec

### Intent and Rationale

- Classification, removal and the push-before-delete decisions are Rust. Clone
  ownership, protected-branch policy and git calls stay with their TypeScript
  owners, so git keeps its timeout and audit journal.
- `work_root_reserved.ts` and `unpushed_branch_rescue.ts` were split out of
  `stale_workdir.ts` because other clean-up jobs use them.
- `checkout_vibecoder.ts` is the one owner of the test build. The quality gate
  and `unit_test_runner.ts` both call it, and `quality.sh` no longer has a copy.

### Essential Design Decisions

- Each stale clone is rescued and then removed before the next rescue starts, as
  before the port. A final sweep handles every other entry.
- The command now fails, and housekeeping logs the cause, for an unreadable work
  root or entry, a failed removal, or a failed Rust `preview` or `apply` call.
  It used to report success. A clone kept because its rescue failed is only a
  warning, which now says the clone "may hold unpushed commits" and quotes why.
- An unreadable `git rev-list` count keeps the clone. The TypeScript read it as
  "nothing unpushed" and let the clone be deleted.
- What removal destroys is otherwise unchanged. Guarded: commits on local
  branches that no remote has. Accepted as lost: stashes, reflogs, untracked and
  ignored files, and local git config. A directory with no `.git` is removed
  without a rescue. One removal call is limited to 10 minutes; before, there was
  no limit.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@33cef48ee1ed — since
  2026-12-27T02:33:57Z (issue opened). The worker's check was unverified, so the
  four jobs' library files, `container/vibecoder` and `INTENT.md` were checked
  through the commits API: no newer commits. Classification: actionable.
- #6235 requires a higher version in `container/vibecoder/Cargo.toml` with every
  Rust source change, and CI now enforces it. It goes from 0.1.0 to 0.2.0 here.
- The earlier push blocker, #6303, is still open, but #6320 fixed its fault on
  `main`. A later push was refused because the unit suite failed. That log was
  not available, but the same task fails here with the image's `vibecoder` 0.1.0
  (`unknown subcommand: stale-workdir`) and passes with this change.
- No launcher runs `stale-workdir` on the host. `run_housekeeping.ts` runs it
  inside the container.

## Evidence

Backend change with no user interface.

```mermaid
sequenceDiagram
    participant H as Housekeeping
    participant T as TypeScript transport
    participant R as Rust
    participant G as Audited git and shared policy
    H->>T: stale-workdir
    T->>R: preview
    R-->>T: stale clone names
    loop each stale clone
        T->>R: rescue, with the replies so far
        R-->>T: next git or policy request
        T->>G: run it
        T->>R: apply to this clone only
        R-->>T: result and log lines
    end
    T->>R: apply to the rest
    R-->>T: result and log lines
    T-->>H: success, or failure with its cause
```

Issues cited:

- #6236: Move the last container-only clean-up jobs to Rust
- #6235: Move VibeCoder off Deno
- #6303: Pre-push cargo scanner rejects the manifest-derived clippy version
  probe
- #6320 (pull request): Stop the CI cargo scan refusing version prints and
  dropped harness arguments

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — The existing tests for each job pass against the Rust before its
  TypeScript is deleted. — evidence: `worker/deno/tests/stale_workdir_test.ts`,
  `worker/deno/tests/stale_workdir_command_test.ts` — reviewer: partial —
  reason: done for stale-workdir; the session-sweep, log-rotation and
  worker-log-gzip ports are later PRs of this issue
- **partial** — The TypeScript logic is deleted in the same PR that switches to
  the Rust. — evidence: `worker/deno/lib/stale_workdir.ts`,
  `container/vibecoder/src/stale_workdir.rs`,
  `container/vibecoder/src/unpushed_branch_rescue.rs` — reviewer: partial —
  reason: done for stale-workdir; the other three jobs are later PRs of this
  issue
- **unrequested** — The crate build moved from `quality.sh` to
  `checkout_vibecoder.ts`, and `deno task test:unit` runs it too — reviewer:
  unrequested — reason: the pre-push unit run tested the port against the
  image's older binary, so the branch could not be pushed
- **unrequested** — The kept-clone message now says "it may hold unpushed
  commits", also in the work-volume tiers sweep — reviewer: unrequested —
  reason: the old text blamed a push that may never have run
- **unrequested** — A rescue that throws keeps its clone and no longer ends the
  sweep — reviewer: unrequested — reason: one bad clone stopped every later
  clean-up
- **unrequested** — Freshness is rechecked before and after each rescue, and a
  clone that turns stale during the sweep is kept when it has no rescue
  result — reviewer:
  unrequested — reason: it stops an unrescued or newly active clone being
  removed

The Spec reviewer found nothing implemented wrongly. Both reviewers read the
diff without `docs/archive`, before the fixes marked below; those fixes were not
reviewed again.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — no test showed that the built binary reaches the unit passes —
  evidence: `worker/deno/unit_test_runner.ts:171` — reason: fixed in this diff
- **violation** — the same gap in the quality gate — evidence:
  `worker/deno/lib/quality_gate.ts:1474` — reason: fixed in this diff
- **violation** — an unreadable unpushed-commit count was read as zero, so the
  clone could be deleted — evidence:
  `container/vibecoder/src/unpushed_branch_rescue.rs:97` — reason: fixed in this
  diff
- **clean** — ownership before git, protected-branch refusal, git at its audited
  and timed chokepoint, freshness recheck, symlinks not followed, one owner for
  reserved names, image inputs, version and lockfile, failed sweeps reaching
  housekeeping; review-enforced rules: dummy and "how" tests, skips with a
  reason, lost assertions, planned work described as planned, Australian
  English. Optional notes: a lost modified-time cause and a lost entry problem
  are fixed; the `classify` mode stays, because the cleanup uses it to recheck
  each clone just before its rescue

## Test Plan

Existing tests edited:

- `worker/deno/tests/stale_workdir_test.ts`: import paths moved. The
  failing-push test keeps its assertions and now also checks the advice, the
  failed push and git's own cause.
- `worker/deno/tests/work_volume_tiers_test.ts`: import path moved. The failed
  push rescue test checks the full error text instead of only the error count.
- `worker/deno/tests/quality_gate_test.ts`: the cached-PASS test gets a stub
  `cargo`, because its temporary repository has no crate. Its assertions stay,
  and one more shows that the cache miss got past the crate build.
- `worker/deno/tests/lane_worktree_test.ts` and
  `worker/deno/tests/work_root_group_grant_test.ts`: import paths only.

Added in `worker/deno/tests/stale_workdir_test.ts`:

- a heartbeat renewed during rescue keeps the clone
- a newly stale clone with no rescue result is kept
- each clone is removed before the next rescue starts
- the sweep carries on after a rescue throws
- a clone swapped for a symlink during rescue is not followed
- a failed Rust call keeps the directory instead of throwing
- a rescue failing before any push keeps the directory and quotes its cause
- a protected branch is never pushed, and an issue branch is: both run real
  git and check the origin's refs
- an unreadable unpushed-commit count keeps the clone, and a zero count does not
  (the first failed before its fix): real git, with only that branch's count
  replaced, and both check that nothing reached the origin
- a failed rescue keeps the clone even when its `.git` moved away during the
  rescue, and quotes the rescue's cause; a partial clone with no rescue is
  still removed
- a later clone whose heartbeat is renewed while an earlier clone is rescued is
  not rescued: it is kept and none of its work reaches the origin, while the
  earlier clone is pushed and removed

Added in `worker/deno/tests/stale_workdir_command_test.ts`: an unreadable root
fails with its cause, a failed removal fails with its cause, and a kept clone is
not a failure. Added in `container/vibecoder/src/stale_workdir.rs`: a non-UTF-8
directory name does not stop the sweep, and a one-clone sweep reports a problem
with its own entry.

Added in `worker/deno/tests/checkout_vibecoder_test.ts`:

- the checkout's build wins over an older binary, in the default and a set
  target directory
- without cargo the environment is unchanged
- a failed build quotes cargo's own error, and fails both the quality gate's
  test stage and `deno task test:unit`
- the quality gate's passes and `deno task test:unit` both run the checkout's
  build (both failed with their wiring removed)

`worker/deno/tests/stale_workdir_test.ts` runs in the serial pass
(`SUBPROCESS_TIMING_TEST_FILES`), because its real-git rescue tests take about
1s each, with the old TypeScript as with the Rust.

Results on the final code, with `main` merged and the image's older `vibecoder`
on PATH:

- `./quality.sh < /dev/null`: passed, including the whole unit suite. Config
  integration and Checkov were skipped, because they are not available here.
- `cargo fmt --check`,
  `cargo clippy --all-targets --locked --offline -- -D warnings` and
  `cargo test --locked --offline`: passed, 16 tests.
- `deno task test:unit` over the stale-workdir, tiers, checkout-build and
  quality gate suites and four related ones: 156 passed, 0 failed.

Rule ownership: reservations live in `work_root_reserved.ts`; callers moved are
`disk_space.ts`, `work_volume_prune.ts`, `work_volume_tiers.ts`,
`work_volume_usage.ts`, `worktree_cleanup.ts` and the stale-workdir adapter.
Rescue decisions live in `unpushed_branch_rescue.rs`; the stale-workdir and
work-volume tiers callers use its audited TypeScript transport.

## Merge verification

CI on the updated branch and the fleet review are pending. Remaining risk: a
clone whose modified time cannot be read is still treated as stale and rescued
before removal. The removal log now quotes the cause, but no fault event is
recorded for it.
