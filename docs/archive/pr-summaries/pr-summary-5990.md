# Drive split-out and partial work through the real worker loop

## Summary

Closes #5990

The holiday test from #5989 carried whole issues to a merged pull request. It
now also covers the issues that do not finish in one piece:

- An issue that mixes code with a check on the live system. The worker files the
  check as its own issue, merges and closes the code issue, and starts the check
  only after a successful production deployment of that code. A failed or
  running deployment, or one of an older revision, does not start it. Missing
  evidence postpones the check; it is never counted as done.
- An issue whose first pull request can deliver only part. That part merges, the
  issue waits for the real prerequisite, then finishes on its first approval.
- Attempts to widen approval through a stranger's child issue, comment, label or
  edit, or through the fleet's own label. None starts any work.

The completion census read an issue waiting for a deployment as `in-progress`.
It now names that wait.

**Not delivered:** the owner asked in #5971 that a split-out check should not
need relabelling. The worker still files it without a label, because a worker
may not approve work itself, so it waits for the owner's `work-on`. The tests
pin that behaviour and say so. Changing it widens what the worker may start on
its own, so it is put to the owner rather than decided in a test change.

## Spec

### Intent and Rationale

- The tests extend the #5989 fleet; there is no second mechanism, gate or
  setting.
- The issue asks for uncovered scenarios to be reported, so the relabelling gap
  is stated above and in the test header.

### Essential Design Decisions

- Real code: the clarity phase with its split, issue selection, the
  content-approval gate, the dependency and deployment gates, close-out with the
  blocked-criterion record, and the time deferral. Faked: GitHub, the agent, the
  deployment records and the clock.
- The census does not read deployments. A closed prerequisite is therefore
  reported as `unknown` (`deployment-unread`), never as ready or finished.

### Undiscoverable Facts

- Not driven here: a check inside a milestone (covered by
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts`) and an agent
  filing a new issue for a deployed defect, which is the agent's own behaviour.
- When a worker or stranger applies `work-on` to an issue, the scan leaves the
  label and adds `needs-human`; only the owner's label then starts it.

## Evidence

Backend, test and documentation change only.

## Test Plan

- `worker/deno/tests/unattended_holiday_successors_5990_test.ts`: 3 tests.
- `worker/deno/tests/completion_census_5989_test.ts`: two new rows for the
  deployment wait, and the new field in its fixture.
- `worker/deno/tests/support/holiday_fleet.ts`: the intake now runs on every
  claim; a crashed run now never answers, so the loop's finish deadline gives
  the claim back instead of racing the crash.
- Six production conditions were each broken in turn (deployment status,
  deployed revision, the deployment prerequisite, the untrusted-edit refusal,
  the unmet-criterion check and the split itself); each made a test fail.
