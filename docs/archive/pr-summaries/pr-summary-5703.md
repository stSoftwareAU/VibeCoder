## Summary

The remote branch sweeps no longer delete a live `issue-*` branch just because
an earlier PR on the same name was merged. A branch is deleted only when its tip
is still the head commit of the merged PR that used it. A branch with later
commits, or whose commits cannot be read, is kept. Closes #5703.

## Spec

### Intent and Rationale

- Vibe Coder:Mac-Ultra-M2 went red on GRQ-health at 2026-12-01 06:57Z. Its run
  of GRQ-AutoTrader#6387 failed at PR creation with "Head ref must be a branch".
  GRQ-3's stale remote branch sweep had deleted the run's branch at 06:50:46,
  one minute after the run pushed it. The same branch was deleted the same way
  on 2026-11-30 at 17:17:57.
- An issue that needs several PRs (partial PRs raised as `Part of #N`) reuses
  its `issue-N-…` name on every run. #6387 has five merged PRs on one name.
  Between a run's first push and its PR, no open PR uses the branch, so the
  "no open PR and a merged PR exists" rule read a live branch as stale.

### Essential Design Decisions

- One new check, `assessBranchStillAtMergedHead` in `remote_branch_delete.ts`,
  is called by both `cleanupStaleRemoteBranches` and `cleanupMergedPrBranches`
  after the existing open-PR safety check. It reads the branch tip
  (`git/ref/heads/<branch>`) and each merged PR's `head.sha`
  (`pulls/<n>`), and authorises deletion only on an exact match.
- A read that fails refuses, as every other check in that module does. A
  rate-limit refusal stops the sweep exactly as the other checks' rate limits
  do, so a GitHub cool-down is never spent on further calls.
- A refusal is journalled as a `skipped` self-heal event with the reason, the
  same as an open-PR refusal, so the next sweep revisits the branch.

### Undiscoverable Facts

- GitHub's repository activity API
  (`repos/<repo>/activity?ref=refs/heads/<branch>`) is what showed who deleted
  the branch and when. The worker logs on the host that deleted it record the
  deletion only in `~/logs/self-heal.jsonl`, not in the main log.

## Evidence

Backend-only change; there is no UI.

- GitHub branch activity for
  `issue-6387-verify-the-five-minute-production-gap-for-ibkr-dai`: push
  `f16ce1de90..a13f996285` at 06:49:40Z, `branch_deletion` by VibeCoderST at
  06:50:46Z.
- GRQ-3 self-heal journal, 06:50:57Z: `stale_remote_delete` "deleted 2 stale
  remote branch(es): issue-4794-…, issue-6387-verify-the-five-minute-production-gap-for-ibkr-dai".
- Mac-Ultra-M2 worker log, 06:57:06Z: `PR creation failed: … Head ref must be a
  branch (createPullRequest)`, followed by the failure callback recording the
  host as failed on GRQ-health.

## Test Plan

- New, in `tests/branch_cleanup_test.ts`:
  - the stale sweep, cached and uncached, keeps a reused branch whose tip has
    moved past its merged PR, and journals why;
  - the merged-PR sweep keeps such a branch;
  - an unreadable merged-PR head keeps the branch.
  - All four fail on `main`'s `branch_cleanup.ts` and pass with the change.
- Existing branch-cleanup tests: the mocks now answer the two new reads with a
  tip equal to the merged head, so every existing expectation is unchanged.
- `deno test` over every `*branch*` and `*cleanup*` test file: 1310 passed.
