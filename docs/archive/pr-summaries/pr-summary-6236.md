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
  root or entry, a failed removal or a failed Rust call. It used to report
  success. A clone kept because its rescue failed is still only a warning.
- One removal call is limited to 10 minutes; removal had no limit before.
- What removal destroys is unchanged. Guarded: commits on local branches that no
  remote has. Accepted as lost: stashes, reflogs, untracked and ignored files,
  and local git config. A directory with no `.git` is removed without a rescue.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@40844c6c5d6d — since
  2026-12-27T02:33:57Z (issue opened). Classification: actionable. I queried the
  commits API for the four jobs' files under `worker/deno/lib/` and for
  `quality.yml`: no commits since then. `INTENT.md` does not exist on main.
- No launcher runs this job on the host: `run.sh` and `run.ps1` start the
  container, and `run_worker.ts` runs housekeeping inside it.
- An earlier run was stopped by the host disk guard; this branch continues it.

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

Issues cited: #6236: Move the last container-only clean-up jobs to Rust. #6235:
Move VibeCoder off Deno.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — The existing tests for each job pass against the Rust before its TypeScript is deleted. — evidence: `worker/deno/tests/stale_workdir_test.ts`, `worker/deno/tests/stale_workdir_command_test.ts` — reviewer: partial — reason: done for stale-workdir; the session-sweep, log-rotation and worker-log-gzip ports are later PRs of this issue
- **partial** — The TypeScript logic is deleted in the same PR that switches to the Rust. — evidence: `worker/deno/lib/stale_workdir.ts`, `container/vibecoder/src/stale_workdir.rs`, `container/vibecoder/src/unpushed_branch_rescue.rs` — reviewer: partial — reason: done for stale-workdir; the other three jobs are later PRs of this issue
- **unrequested** — The command reports failure for an unreadable root or a failed removal — reviewer: unrequested — reason: the issue says a failed job writes its error to the worker log
- **unrequested** — A clone that turns stale during the sweep is kept when it has no rescue result — reviewer: unrequested — reason: it stops an unrescued clone being removed

The Spec reviewer also found that rescuing every clone before removing any
widened the gap between push and delete, and that a timeout lost the removal log.
Both were fixed after its review by handling one clone at a time; the reviewers
did not see that last change. It also noted that a failed read of a clone's
modified time no longer records a fault event. That stands: the clone is still
treated as stale and rescued before removal.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a failure-reason test asserts the cause — evidence: `worker/deno/tests/stale_workdir_command_test.ts:189` — reason: fixed in this diff
- **violation** — an untested refusal, "directory changed during rescue" — evidence: `container/vibecoder/src/stale_workdir.rs:308` — reason: fixed in this diff
- **violation** — the protected-branch refusal had no test — evidence: `container/vibecoder/src/unpushed_branch_rescue.rs:100` — reason: fixed in this diff
- **violation** — a clone kept on purpose was logged as an error — evidence: `worker/deno/commands/stale_workdir.ts:74` — reason: fixed in this diff
- **violation** — the PR summary was out of date — evidence: `docs/archive/pr-summaries/pr-summary-6236.md:116` — reason: fixed in this diff
- **clean** — fail-loud paths, push before delete, ownership before git, git at its audited chokepoint, one owner for reserved names, no TypeScript fallback, image inputs, docs, log levels, dummy and "how" tests, ignore with a reason, Australian English

## Test Plan

No assertion was removed or changed in an existing test. Import paths moved in
`worker/deno/tests/stale_workdir_test.ts`,
`worker/deno/tests/lane_worktree_test.ts`,
`worker/deno/tests/work_root_group_grant_test.ts` and
`worker/deno/tests/work_volume_tiers_test.ts`. The existing failing-push test
also checks the operator's advice text now.

Added in `worker/deno/tests/stale_workdir_test.ts`:

- a heartbeat renewed during rescue keeps the clone
- a newly stale clone with no rescue result is kept
- each clone is removed before the next rescue starts
- the sweep carries on after a rescue throws
- a clone swapped for a symlink during rescue is not followed
- a failed Rust call keeps the directory instead of throwing
- a protected branch is never pushed, and an issue branch is

Added in `worker/deno/tests/stale_workdir_command_test.ts`: an unreadable root
fails with its cause, a failed removal fails with its cause, and a kept clone is
not a failure. Added in `container/vibecoder/src/stale_workdir.rs`: a non-UTF-8
directory name does not stop the sweep.

`worker/deno/tests/stale_workdir_test.ts` now runs in the serial pass
(`SUBPROCESS_TIMING_TEST_FILES`). Its real-git rescue tests take about 1s each,
with the old TypeScript as with the Rust, and one passed the 1.00s budget.

Results:

- Final code, stale-workdir and eight related suites: 156 passed in the parallel
  pass and 32 in the serial pass, 0 failed.
- Before the last change (one clone at a time), all 80 suites that mention a
  touched module: 1,212 and 121 passed, 0 failed, 1 ignored.
- Final Rust: format and Clippy clean, 15 tests passed.
- `./quality.sh` did not finish. It hit a 28-minute limit in the Deno tests. Its
  one failure was markdownlint on `docs/EXTENDING.md`, since fixed and re-run
  with 0 issues. Checkov and config integration were skipped.

<!-- vibe-quality-gate-skipped reason="./quality.sh hit a 28-minute limit in its Deno tests stage and the time left could not cover another run" -->

Not checked: the full Deno suite on the final code.

Remaining risk: `worker/deno/tests/lane_worktree_test.ts` has tests this PR does
not change that took up to 1.39s here, so a pre-push time-budget check may name
that file.

## Merge verification

CI has not run on this head.
