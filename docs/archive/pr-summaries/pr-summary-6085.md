## Summary

Fleet babysitter repairs start their agent again, inside the enforced provider
boundary, and a pass no longer fails while the worker image waits for the
launcher to build it. Closes #6085.

- `babysitter-repair` gives the agent a private state root: a new owner-only
  temporary directory, removed when the agent ends. The worker loop exports
  `WORK_DIR`; the repair container never did, so the boundary added in #6055 had
  no state root and refused every launch.
- When the image for this checkout is missing but an earlier worker image is
  present, the Chromium self-check is skipped with one log line and a repair is
  parked. A host with no worker image, or one waiting 6 hours, still fails.
- The "relaunch to rebuild it" hint is left off an isolation refusal.

## Spec

### Intent and Rationale

- The boundary itself is unchanged: the masks, the namespace probe and the
  refusal when it cannot be proved are the same code.
- The state root is in temporary storage because the repair container drops the
  work volumes, and its root filesystem is read-only on Docker and Podman.

### Essential Design Decisions

- The wait is timed from the first pass that missed any image, not per tag, so a
  run of image-changing merges cannot extend it. The limit is twice the worker's
  3 hour run cap.
- Setup and its preflight do not wait: a person is running them.

### Undiscoverable Facts

None.

## Evidence

Worker-only change, so no screenshot. The real `babysitter-repair` command was
run in short-lived containers from the worker image on a macOS host, with
synthetic credentials, a scratch repository, no network and the mounts of the
real repair launch arguments:

- before the fix it exited 1 with `provider isolation requires an absolute state
  root and HOME`;
- after it, a stub Claude CLI and a stub Codex CLI with a synthetic subscription
  login each ran and exited 0. Each saw only its own `0700` state directory and
  got `Permission denied` on the credential directory;
- the real Claude CLI also started, and failed only because there was no network.

Callers that start an agent in a container: the worker loop exports `WORK_DIR`
in `run_worker.ts` before any agent starts, and everything it runs inherits it;
review rounds pass their own state root (`review_round.ts`). The repair was the
only entry point without one.

## Reproduction

- **symptom** — every repair stops with `[PROVIDER_ISOLATION_UNAVAILABLE]
  provider isolation requires an absolute state root and HOME`.
- **status** — `verified` — the regression test failed with that message on the
  unfixed command and passes with the fix.
- **regression test** —
  `worker/deno/tests/babysitter_repair_isolation_6085_test.ts::Issue #6085: the real repair launch inputs reach a private, removed agent state root`

## Test Plan

- New `worker/deno/tests/babysitter_repair_isolation_6085_test.ts`: the
  arguments and environment of the real launch plan drive the repair through the
  isolation step. On Linux the real runner starts a stub agent in the proved
  namespace, and is refused when the namespace cannot be proved. Both passed in
  the worker image.
- New `worker/deno/tests/babysitter_image_wait_6085_test.ts`: park and clear, no
  image at all, the 6 hour bound, an unreadable listing, and the hint.
- Related babysitter, container and sweep-ledger suites: 527 passed and 3 failed
  on macOS. The 3 (`babysitterSpawn` and `babysitterImageExists` environment
  tests in `fleet_babysitter_container_4738_test.ts`) fail the same way on
  unmodified `main` there.
- `./quality.sh` was not run locally; CI does the wide run.

## Remaining risk

A Codex login refreshed during a repair is written back to the repair
container's own Codex home and is lost with the container, as before #6055.
