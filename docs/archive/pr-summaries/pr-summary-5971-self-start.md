# PR Summary — Issue #5971: start split-out verifications without a new label

## Summary

Part of #5971 (closed), delivering its last open wish: a live check split out of
an approved issue should not need approving again.

The owner chose this narrow exception on 25 December 2026. The worker may start
a verification issue without a label only when:

- its own intake filed the issue, from a parent whose approval label a trusted
  person applied;
- the title and body are unchanged since it posted them; and
- the code the issue checks is deployed.

Everything else still waits for a person's label.
`self_schedule_verifications_enabled: false` turns the exception off.

## Spec

### Intent and Rationale

- The owner approved the text once, on the parent. Asking again left checks
  untouched while they were away, even after the code was live.

### Essential Design Decisions

- The proof is a filing record in the tamper-evident audit journal, the
  mechanism #1277 built. An agent can copy the text under the fleet's login, but
  it cannot write that record through GitHub.
- The text is checked at the scan and again on the exact text the agent gets.
  Without the second check an edit in between would reach the agent.
- The deployment is confirmed separately from the shared dependency gate, which
  lets an issue through when a read fails.
- No label is applied, and no label guard changes.

### Undiscoverable Facts

- Records are kept per host. If the host that filed an issue is gone, the issue
  waits for a label. So do verification issues filed before this change.
- The older self-started diagnostics (#505) stop at the pickup check, because
  they have no approval snapshot. This change does not alter that; it is
  reported separately.

## Evidence

- `split_verification_5971_test.ts` drives the real loop: failed and unfinished
  deployments start nothing, a finished one starts the check once, and an edited
  title or body, an edit just before pickup, a copy filed under the fleet's
  login, `needs-human` and the off switch all stop it.
- Removing the pickup check, or the separate deployment check, makes these tests
  fail.
- Not checked: a real fleet host with a real deployment.

## Test Plan

- `deno test -A tests/split_verification_5971_test.ts` from `worker/deno`.
- `support/holiday_fleet.ts` gained an optional audit journal and pickup check;
  the tests that already used it are unchanged apart from one comment.
