# Babysitter: a spent quota in the review verifier parks instead of failing the pass

## Summary

On 29 November 2026 the GRQ-health board showed the babysitter failed on GRQ-23
and Mac-Ultra-M2 (`Babysitter pass failed (exit 1)`). The Claude subscription
window was spent until 2026-12-01 01:00 UTC. The babysitter's review verifier
runs Claude, and the runner logged `Claude usage limit reached` and returned an
empty reply. `runPrePrVerifier` parsed that reply and reported
`verifier reply was not usable: no JSON object in review`. The babysitter turned
that into an infrastructure `BabysitterFailure`, and every pass with a pending
review verification exited 1.

A spent quota is normal (Issue #5072). Repairs already park on it as
`BabysitterParked`, but the verifier path did not.

- `runPrePrVerifier` now checks the run's `usageLimit` before parsing. A refused
  run is `not_checked` with `VERIFIER_QUOTA_REASON` and the time the window
  reopens.
- `verifierOutageFailure` returns a `BabysitterParked` for that reason. The pass
  logs one `Babysitter repair parked:` line and exits 0. The pending publication
  and the infrastructure backoff are unchanged, so the next scan re-verifies
  once the quota is back.
- The review verifier logs the quota case at INFO, not WARNING.

## Spec

### Intent and Rationale

- Owner rule: running out of provider quota is normal. Park or fall back
  quietly; never alert or error.

### Essential Design Decisions

- Only the quota case changes. Any other unusable reply, timeout, credential
  failure or thrown verifier is still an outage that fails the pass.
- The pre-PR verifier in the worker's completion phase gets the clearer
  `not_checked` reason too. Its status is unchanged, so its handling is too.

### Undiscoverable Facts

- GRQ-23 pass log, 2026-11-29 22:59:57Z:
  `Claude usage limit reached
  (subscription window) ... the window reopens in 1d 2h`,
  then
  `stSoftwareAU/NEAT-AI-core#821: review 6105226226 stays open: verifier
  unavailable: verifier reply was not usable: no JSON object in review`.

## Evidence

- Read and updated `docs/workflows/fleet-pr-babysitter.md` (the verifier outage
  paragraph).
- The new tests failed before the change (`VERIFIER_QUOTA_REASON` and the
  exported `verifierOutageFailure` did not exist) and pass after it.
- Passing: `fleet_pr_babysitter_test.ts` (125),
  `babysitter_fix_orchestration_test.ts` (77), `pre_pr_verifier_3395_test.ts`
  (80), `babysitter_review_verifier_4657_test.ts` (18),
  `babysitter_review_dismissal_4657_test.ts` (16),
  `completion_phase_pre_pr_verifier_3395_test.ts` (18),
  `pre_pr_verifier_release_4743_test.ts` (7),
  `babysitter_quota_park_5072_test.ts` (3),
  `babysitter_needs_human_not_failure_test.ts` (3).

## Test Plan

- `worker/deno/tests/babysitter_verifier_quota_park_test.ts`:
  - `a verifier run refused for a spent quota is not checked for that reason`
  - `a spent verifier quota parks the repair instead of failing the pass`
  - `any other verifier outage still fails the pass`
