# PR Summary — Issue #6184: run the retired-path comparison inside a fleet container

## Summary

Closes #6184

The #5776 comparison could never run in the fleet: a worker container has no
nested container runtime and may not read the subscription login. Two flags,
used together, now provide another way:

- `--in-container` runs generated projects in the worker container, in Deno
  processes with no network, environment, subprocess or write permission. It
  refuses unless the launch plan's `VIBE_RUNTIME_KIND` marker is present.
- `--recorded-replies <dir>` looks replies up by their prompt's hash. A missing
  one leaves its prompt in the directory and the cell pending; running the same
  command again carries on from there. It calls no model.

The artefact says so: recorded replies, billing unknown, no cost, and isolation
status `worker-container`. `--live` and the self-test are unchanged.

**No comparison has been run.** That needs a fleet container and fresh model
sessions, and is #6185. The new boundary is weaker than the nested container:
generated code shares the worker's kernel, user and network namespace. The
README says so.

## Spec

### Intent and Rationale

- Make the comparison possible where the fleet runs, without presenting it as
  the subscription-backed one.

### Essential Design Decisions

- The marker check stops accidents on an operator's machine. It is not proof of
  containment, so the status is separate from `enforced`.
- A data-segment limit goes beside the V8 heap cap, because buffers live outside
  that heap.
- A recorded reply with no served model, or another one, is scored but never
  gives a verdict.

### Undiscoverable Facts

- `fetch` refuses some ports before Deno checks permissions, so the network
  control uses port 8080, which reaches the permission check.

## Evidence

- `evals/retired_paths/retired_paths_test.ts` runs hostile programs through the
  new executor: network, environment, subprocess, reads, writes, an outside
  import, an endless loop, and unbounded output, heap and buffers. None is scored
  correct, and nothing is left running. No CI job runs this file.
- The CLI was run without the marker (refused, no prompt written, 36 unknown
  cells) and with it (36 prompts written).

## Test Plan

- `deno test -A tests/retired_paths_fleet_6184_test.ts
  tests/retired_paths_eval_5776_test.ts` from `worker/deno`.
- `deno task test ../../evals/retired_paths/retired_paths_test.ts` from
  `worker/deno`.
