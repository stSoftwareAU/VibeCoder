# An abandoned git lock no longer fails every later run on a lane

## Summary

**Before:** when a run was stopped while git was writing the index, git's
`index.lock` stayed in that lane's worktree on the work volume. Every later
claim on the lane died in phase `setup` about 20 seconds in, because the feature
branch could not be created, and the worker filed it as a `worker-crash`.

**After:** when a lane's worktree or the shared clone is reused, a lock too old
to belong to a running git is removed first, and the run carries on.

Closes #6166

## Spec

### Intent and Rationale

- The host's run records for 24 December show the same error in all six failed
  runs on one repository: `git checkout -B … exited 128: fatal: Unable to create
  '…/.git/worktrees/…/index.lock': File exists`. They span four containers over
  more than five hours, so the lock was abandoned, not held.

### Essential Design Decisions

- A lock is removed only when it is older than twice the longest limit the git
  chokepoint allows one command (four minutes by default). A younger lock is
  left, and git's own error is reported as before.
- `clearAbandonedIndexLock` (`worker/deno/lib/lane_worktree.ts`) serves both
  places that reuse a checkout: `ensureLaneWorktree` and `setupRepo`. Another
  lane's lock is not touched.

### Undiscoverable Facts

- Which run left the lock is not known: the records do not show the moment it
  was created.

## Evidence

Backend change only; no UI. Read and updated `docs/TROUBLESHOOTING.md` (worker
crashes).

With the removal disabled, the feature-branch test and the shared-clone test
fail; with it, both pass.

## Test Plan

- `worker/deno/tests/lane_worktree_test.ts`, four new tests against real git:
  a lane with an abandoned lock creates its feature branch; a fresh lock is
  kept; another lane's lock is kept; `setupRepo` clears one in the shared clone.
- The git branch, git operations and `setupRepo` test files pass.
- `deno task check:manifests` passes.
- Not run locally: the full `./quality.sh`. CI runs it.
