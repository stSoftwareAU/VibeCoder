# PR Summary — Issue #6199: self-scheduled diagnostics never start

## Summary

Closes #6199.

The worker may start two kinds of issue it files about itself without a label:
a failed run and an idle inversion (#505). The scan chose them, but the check
just before the claim refused every one, because an unlabelled issue has no
approval snapshot. That check now compares the worker's own filing record with
the exact title and body the agent will get, and lets the issue through only
when they match.

## Spec

### Intent and Rationale

- The owner asked for this fix on 25 December 2026. The feature has been on by
  default since #505, but nothing it chose could start.

### Essential Design Decisions

- The pickup check uses the record the scan already trusts (#1277). Capturing a
  snapshot at pickup instead would have approved whatever text was there.
- The exemption covers only the worker's own repository, only with
  `self_schedule_diagnostics_enabled` on, and only without an approval label. A
  labelled issue is still checked against its snapshot.
- Limits are unchanged: one such issue at a time by default, below work a person
  scheduled.

### Undiscoverable Facts

- In #4751, #5128, #5250, #5618 and #5674 the worker announced that it had
  scheduled itself, but claimed the issue only after the owner added a label.
- Issues already open start by themselves only on the host that filed them, and
  only if that host still has the record.

## Evidence

- `self_diagnostic_pickup_6199_test.ts` runs the real scan and the real pickup
  check over one audit journal. Without the fix, five of its six tests fail; the
  sixth covers what stays refused.
- Not checked: a real fleet host.

## Test Plan

- `deno test -A tests/self_diagnostic_pickup_6199_test.ts` from `worker/deno`.
- No existing test changed.
