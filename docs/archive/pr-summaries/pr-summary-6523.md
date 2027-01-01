# Unattended hosts recover from stale holds, a full disk and refused pushes

## Summary

Fixes four faults that kept fleet hosts failing until a person stepped in
(Issue #6523).

- **Disk holds:** a worker's cargo hold is now a 10-minute lease, renewed every
  2 minutes while the worker lives. A killed worker's hold lapses by itself,
  including the 24-hour holds already on disk, and its file is deleted at the
  next admission.
- **Disk cleanup:** the store prune deletes the image builder when there is not
  room for all three lanes to build, not just one. It also deletes the fleet's
  own containers that have been stopped for 3 hours.
- **Reviewer:** `waitForCi` tolerates a check suite whose app cannot be read,
  through the same `graphqlData` the gate uses.
- **Babysitter:** a repair refused by a protected `milestone/` head is pushed to
  a `milestone-fix/` branch and raised as a PR into the milestone branch.

## Spec

### Intent and Rationale

- Owner direction (1 January 2027): these machines are unattended, so the disk
  must be cleaned up, and an unreadable app must never crash a review.

### Essential Design Decisions

- A lease needs no guess about whether another container is alive. The renewal
  is synchronous, so it cannot recreate a hold its owner has just released.
- Containers are matched by the names the fleet's launchers give them and are
  deleted without force, so the runtime refuses a running one.
- Only a FORBIDDEN error on a suite's `app` is tolerated. Red CI still discards
  the review, and any other GitHub error still fails.
- Only a rule refusal on a `milestone/` head takes the fix PR route. The repair
  is parked without spending an attempt, and reviews stay open.

### Undiscoverable Facts

- On 31 December 2026 one host held 55.8 GB for two dead workers and parked
  every cargo job with 88–112 GB free. Its stopped builder used 28 GB.
- The cost of the earlier builder deletion is a cold image rebuild after a
  definition change on a host below the new line.

## Test Plan

- `worker_cargo_hold_lease_test.ts`: old and new holds lapse, a renewed hold
  outlasts two hours, and a release is final.
- `container_store_prune_test.ts`: only old, stopped fleet containers go, and
  the builder goes at 112 GB free of 460 GB.
- `review_fleet_prs_early_review_6280_test.ts`: green posts and red discards
  with an unreadable app, and other refusals still fail, including `post.ts`
  end to end with a failing `gh`.
- `babysitter_protected_milestone_test.ts`: fix PR raised, no second repair
  while it is open, and an ordinary branch unchanged.
