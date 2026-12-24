# PR summary for issue #6111

## Summary

Closes #6111
Closes #6108
Closes #6105
Closes #5903

Four faults where a merge or review repair lost the reason it had already
worked out:

- **#6111:** a failed conflict takeover aborted its merge with
  `git merge --abort`, which refuses when the agent touched a file the merge
  had staged. That refusal replaced the real reason. Both resolvers now share
  one helper that refreshes the index, aborts, and falls back to
  `git reset --hard HEAD`.
- **#6108:** a review with a finding rated `blocked` was dismissed as
  "addressed" or "rebutted". It is now dismissed with a message saying what is
  left waits on another issue or an action no agent can take.
- **#6105:** when the independent verifier left a review open, the next repair
  was told only "agent made no changes", or nothing after a push. The
  verifier's reasons now reach the next prompt and the handoff record.
- **#5903:** a verifier outage lost the numbers of issues already split out, so
  the resumed check could not match a `blocked` finding to its issue. They are
  now kept in the pending publication record.

## Spec

### Intent and Rationale

- Each repair decides something once. These changes keep that decision, so the
  next attempt or the reader of the PR does not have to work it out again.

### Essential Design Decisions

- The hard reset is safe because no merge commit exists yet: `HEAD` is still
  the tip the attempt started from, and the clone belongs to the worker.
- Verifier reasons are allowed 2,000 characters instead of 300, because a
  verdict often says what was fixed before it says what is missing. Redaction,
  fencing and the five-line limit are unchanged.
- The filed issues are saved right after filing, before the verifier runs.
  Records written by older workers still load.

### Undiscoverable Facts

- `git update-index --refresh` exits non-zero while paths are unmerged, so its
  exit code is ignored on purpose.

## Evidence

- The takeover tests run real git repositories. The agent reformats a cleanly
  merged file and leaves the conflict, for both resolvers, with and without a
  terminated run.
- The review repair tests drive the real `fix()` twice and read the second
  prompt, after a no-change pass and after a pushed pass.

## Test Plan

- `tests/conflict_takeover_resolvers_test.ts`
- `tests/pr_feedback_review_dismissal_3383_test.ts`
- `tests/babysitter_fix_orchestration_test.ts`
- `tests/babysitter_split_out_finish_5896_test.ts`
