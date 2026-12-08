# Babysitter: the review verifier runs on the pool's subscription with quota left

## Summary

On 29 November 2026 the babysitter failed every pass that had a review to
verify on GRQ-23 and Mac-Ultra-M2. Its review verifier runs Claude on the host,
and its child inherited the host's interactive `claude` login, the one
subscription that was spent. GRQ-23's pool held two more subscriptions with
budget, and the worker and the fleet PR reviewer's rounds were already using
them. #5666 made a spent quota park instead of fail; this change stops the
verifier from choosing a spent subscription at all.

`babysitterVerifierCredentials` now asks the worker's Claude credential pool
(`createClaudeCredentialPool`, `selectAvailable`, `applySelection`) for the
subscription with the most quota left and puts that subscription's OAuth
variable in the verifier's parent environment.

- **Pool has budget:** the verifier runs on the chosen subscription.
- **Pool fully spent:** it throws `VERIFIER_QUOTA_REASON` before minting the
  GitHub token, and the babysitter parks (#5666). The quota line is logged at
  INFO, not ERROR.
- **No pool on the host:** the environment is unchanged.

## Spec

### Intent and Rationale

- Owner direction (30 November 2026): the babysitter should pick the auth
  with quota, as the Vibe Coder does.

### Essential Design Decisions

- One pool per babysitter process and credential directory, so the budget
  figures (fresh for 10 minutes) are reused across a pass's verifications
  rather than re-probed each time.
- The verifier stays Claude-only. Its read-only isolation is enforced through
  Claude's permission rules (Issue #4657), so it does not fall back to another
  provider.
- The credential directory is resolved from the babysitter's `home` (or
  `VIBE_CREDENTIAL_DIR`), the same rule `resolveCredentialDir` uses.

### Undiscoverable Facts

- GRQ-23 pool on 2026-11-29 23:50 UTC: `provider` 0.0% of the week left
  (reopens 2026-12-01T01:00Z, the reset the failures reported),
  `provider-2` 2.0%, `provider-3` 12.0%. The pool selects `provider-3`.

## Evidence

- Read and updated `docs/workflows/fleet-pr-babysitter.md` (the host
  requirements paragraph).
- The new tests failed before the change (`VerifierClaudePool` and the
  `claudePool` option did not exist) and pass after it.
- Passing: `fleet_pr_babysitter_test.ts` (125),
  `babysitter_fix_orchestration_test.ts` (77),
  `claude_credential_pool_test.ts` (34),
  `babysitter_review_verifier_4657_test.ts` (18),
  `fleet_babysitter_app_test.ts` (17),
  `babysitter_review_dismissal_4657_test.ts` (16),
  `babysitter_verifier_quota_park_test.ts` (3),
  `babysitter_quota_park_5072_test.ts` (3).

## Test Plan

- `worker/deno/tests/babysitter_verifier_claude_pool_test.ts`:
  - `the verifier runs on the pool's subscription with budget, not the host login`
  - `a host without a pool keeps the environment it has`
  - `a pool with every subscription spent is a quota park, and mints no GitHub token`
