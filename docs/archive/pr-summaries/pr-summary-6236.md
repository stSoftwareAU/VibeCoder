## Summary

Moved the first of the four clean-up jobs, `stale_workdir.ts`, to Rust. The
existing tests now drive the Rust, and the TypeScript logic is deleted here.
#6235 allows one change per PR and two PRs per port, so `session_sweep`,
`log_rotation` and `worker_log_gzip` stay in TypeScript for their own PRs.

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

### Essential Design Decisions

- Each stale clone is rescued and then removed before the next rescue starts, as
  before the port. A final sweep handles every other entry.
- The command now fails, and housekeeping logs the cause, for an unreadable work
  root or entry, a failed removal, or a failed Rust `preview` or `apply` call. It
  used to report success. A clone kept because its rescue failed is only a
  warning, which now says the clone "may hold unpushed commits" and quotes why.
- One removal call is limited to 10 minutes; removal had no limit before.
- What removal destroys is unchanged. Guarded: commits on local branches that no
  remote has. Accepted as lost: stashes, reflogs, untracked and ignored files,
  and local git config. A directory with no `.git` is removed without a rescue.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@94172c25c1fd — since
  2026-12-27T02:33:57Z (issue opened). The worker's check was unverified, so the
  four jobs' library files, `container/vibecoder` and `INTENT.md` were checked
  through the commits API: no newer commits. Classification: actionable.
- #6235 gained a rule after this branch started: a Rust source change raises the
  version in `container/vibecoder/Cargo.toml`. It goes from 0.1.0 to 0.2.0 here.
- The worker's pre-push gate refuses a branch that changes Rust until #6303 is
  fixed on `main`: it reads `cargo clippy --version` in `cargo-audit.yml` as a
  build. An earlier fix on this branch was removed, because #6303 owns it and it
  only takes effect from `main`.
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
- #6303: Pre-push cargo scanner rejects the manifest-derived clippy version probe

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — The existing tests for each job pass against the Rust before its TypeScript is deleted. — evidence: `worker/deno/tests/stale_workdir_test.ts`, `worker/deno/tests/stale_workdir_command_test.ts` — reviewer: partial — reason: done for stale-workdir; the session-sweep, log-rotation and worker-log-gzip ports are later PRs of this issue
- **partial** — The TypeScript logic is deleted in the same PR that switches to the Rust. — evidence: `worker/deno/lib/stale_workdir.ts`, `container/vibecoder/src/stale_workdir.rs`, `container/vibecoder/src/unpushed_branch_rescue.rs` — reviewer: partial — reason: done for stale-workdir; the other three jobs are later PRs of this issue
- **unrequested** — Freshness is rechecked after the rescue, and a clone that turns stale during the sweep is kept when it has no rescue result — reviewer: unrequested — reason: it stops an unrescued or newly active clone being removed

The Spec reviewer found no requirement implemented wrongly. It reviewed the diff
before the message, test and doc fixes listed below.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the PR summary described a scanner change no longer in the diff — evidence: `docs/archive/pr-summaries/pr-summary-6236.md:7` — reason: fixed in this diff
- **violation** — a failed Rust call was reported as a failed push — evidence: `container/vibecoder/src/stale_workdir.rs:311` — reason: fixed in this diff
- **violation** — the failing-push test did not prove the push was reached — evidence: `worker/deno/tests/stale_workdir_test.ts:581` — reason: fixed in this diff
- **violation** — `classifyWorkDir` and the `classify` mode are used only by tests — evidence: `worker/deno/lib/stale_workdir.ts:68` — reason: required by #6236, whose first criterion needs the existing tests to pass against the Rust; both go when those tests move to Rust
- **violation** — the doc said every failed Rust call fails the command — evidence: `docs/EXTENDING.md:163` — reason: fixed in this diff
- **violation** — a comment credited the old file with the dot-directory rule — evidence: `worker/deno/lib/resume_state_store.ts:37` — reason: fixed in this diff
- **clean** — ownership before git, protected-branch refusal, git at its audited and timed chokepoint, freshness recheck, symlinks not followed, one owner for reserved names, no TypeScript fallback, image inputs; review-enforced rules: dummy and "how" tests, ignore with a reason, lost assertions, destructive-state inventory, log levels, planned work described as planned, Australian English

## Test Plan

Existing tests edited:

- `worker/deno/tests/stale_workdir_test.ts`: import paths moved. The failing-push
  test keeps its assertions and now also checks the advice, the failed push and
  git's own cause.
- `worker/deno/tests/work_volume_tiers_test.ts`: import path moved. The failed
  push rescue test checks the full error text instead of only the error count.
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
- a protected branch is never pushed, and an issue branch is

Added in `worker/deno/tests/stale_workdir_command_test.ts`: an unreadable root
fails with its cause, a failed removal fails with its cause, and a kept clone is
not a failure. Added in `container/vibecoder/src/stale_workdir.rs`: a non-UTF-8
directory name does not stop the sweep.

`worker/deno/tests/stale_workdir_test.ts` runs in the serial pass
(`SUBPROCESS_TIMING_TEST_FILES`), because its real-git rescue tests take about 1s
each, with the old TypeScript as with the Rust.

Results on the final code, with `main` merged:

- `./quality.sh < /dev/null`: passed, with config integration and Checkov skipped.
- `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings` and
  `cargo test --locked`: passed, 15 tests.
- `deno task test:unit` over the stale-workdir, its command and work-volume tiers
  suites: 69 passed, 0 failed.
- `worker/deno/tests/work_root_group_grant_test.ts`: 18 passed, 0 failed, run
  before the last message fix, which does not touch what it covers.

Rule ownership: reservations live in `work_root_reserved.ts`; callers moved are
`disk_space.ts`, `work_volume_prune.ts`, `work_volume_tiers.ts`,
`work_volume_usage.ts`, `worktree_cleanup.ts` and the stale-workdir adapter.
Rescue decisions live in `unpushed_branch_rescue.rs`; the stale-workdir and
work-volume tiers callers use its audited TypeScript transport.

## Merge verification

CI on the updated branch and the fleet review are pending. Not checked: config
integration and Checkov. Remaining risk: a failed read of a clone's modified time
no longer records a fault event; the clone is still treated as stale and rescued
before removal.
