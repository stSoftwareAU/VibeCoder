# PR summary for issue #5895

## Summary

Closes #5895

Stall repair closed a finished pull request because its only red check was
waiting for the owner's approval, and queued the issue to be built again. A
second report showed the other half: once the owner had approved, nothing
re-ran the check, so the pull request sat until someone did it by hand.

- Stall repair never removes `needs-human` and never closes a PR that has it.
- A PR whose only red checks are approval gates is left open as waiting. Its
  issue is not re-queued.
- A PR whose code checks pass is never abandoned. It is synced and its lane is
  run again instead.
- The babysitter spends no repair attempt on an approval gate.
- When a person approves after the gate failed, the babysitter re-runs the
  failed jobs once on the same commit. When the gate turns green it removes the
  hold, if the fleet put it there, and the usual branch refresh and auto-merge
  carry on.

An approval gate is a check that prints a `vibe-human-gate:` line, which the
CI-fix lane already understands. A repository whose approval check does not
print that line has to add it before this applies to it.

## Spec

### Intent and Rationale

- An approval gate is not a stall: no push can clear it, so repairing or
  redoing the work only spends runs and loses finished work.

### Essential Design Decisions

- The check declares itself. Names such as `contract-change` or `gate` prove
  nothing, because the same check can fail for a code reason.
- An aggregate check is explained only when every red job it needs is. With no
  workflow graph to read, it stays a code failure.
- The gate judges the approval. This code only notices that a person approved
  since the gate last ran, so it holds no second copy of who may approve.
- No re-run counter is stored: a re-run ends after the approval that caused it,
  so the same approval cannot cause another.

### Undiscoverable Facts

- This replaces the #4304 rule that lifted the fleet's own `needs-human` in
  stall repair. The base test for that rule,
  `a PR carrying a legacy needs-human has the label removed and is repaired
  like any other`, is replaced in `tests/stall_repair_test.ts` by
  `a needs-human the fleet applied is neither removed nor closed`.
- The branch-update loop needed no change: a deferred refresh already logs its
  reason and is tried again on each pass.

## Evidence

- The new tests drive the babysitter's real `pass` and `fix` against synthetic
  GitHub answers: approval on an earlier commit, unchanged head, stale red
  gate, then one re-run, the hold lifted, and the branch refreshed only when it
  is behind.
- Real code failures, revoked approvals, a person's own hold, other fleet
  holds, unreadable logs and running checks each change nothing.

## Test Plan

- `tests/human_gate_reconcile_5895_test.ts`
- `tests/stall_repair_test.ts`
