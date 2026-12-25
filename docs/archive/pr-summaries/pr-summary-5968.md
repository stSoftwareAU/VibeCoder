# PR summary for issue #5968

## Summary

Closes #5968
Closes #5875
Closes #6056

Two review rules asked a pull request for something it could not give, and one
publishing job sat outside the branch rule meant for it:

- **#5968:** a routine dependency bump was sent back because no issue asked for
  the new pinned revision its test expects. The reviewer now accepts it without
  an issue when the code finds that only digests, and the versions beside them,
  moved in the test file, and that a production file in the same pull request
  made the same move.
- **#5875:** a pull request with a red dependency audit was sent back for an
  upgrade CI-fix had just reported it could not make. That send-back is gone. A
  red audit is skipped like any other red check, and is still never approved.
- **#6056:** the release tagging job runs in the `production` Environment, which
  admits only `main`.

## Spec

### Intent and Rationale

- A review finding has to be something the pull request can act on.

### Essential Design Decisions

- The pin rule reads file contents only. The author, the pull request text and
  the reviewer's own words cannot trigger it, and every other piece of evidence
  is still required.
- A linked issue that no trusted person has approved still blocks a pin refresh.
- The `--no-model` option of `post.ts` went with the send-back, its only caller.
- Hosts verify a release by signer workflow and source ref, not by the OIDC
  subject that an Environment changes, so no external trust needs to change.

### Undiscoverable Facts

- Issue #6056 states that the Environment admits only `main` and has no reviewer
  or wait timer. This change could not read that setting to confirm it.

## Evidence

- `tests/review_fleet_prs_pin_refresh_5968_test.ts` drives the policy on a pull
  request with no issue. Seven near misses, such as a dropped assertion or a
  production file that did not move, still need the issue and its quote.
- The trial-merge permission test read the `post.ts` flags from the send-back
  line in `run.sh`. It now reads them from the posting command in `SKILL.md`.

## Test Plan

- `tests/review_fleet_prs_pin_refresh_5968_test.ts`
- `tests/review_fleet_prs_gate_audit_3116_test.ts`, rewritten: every red audit
  case is now `ci-failed` with nothing posted.
- Retired with the send-back: three cases in
  `tests/review_fleet_prs_runner_test.ts`, one in
  `tests/review_fleet_prs_run_cost_test.ts` and one in
  `tests/review_fleet_prs_test_policy_wiring_4655_test.ts`.
- `tests/agent_authored_comment_5892_test.ts`: drops the footer kind that no
  longer exists.
- `tests/release_tag_workflow_test.ts`
