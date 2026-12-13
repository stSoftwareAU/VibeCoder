# PR Summary — Issue #5785

## Summary

The milestone resolution gate now runs the `deno task` warm-up steps that a
repository's pull-request CI runs before `deno task test:unit`, in the same
directory, before it runs the unit suite. This is the Issue #5897 fix (PR
#5940), which covered the pre-push gate, carried over to the milestone merge
path. Closes #5785.

## Spec

### Intent and Rationale

- #5785 records the merge gate refusing every resolution of one private
  milestone with "the repository's check failed", in over two dozen runs on many
  hosts from 4 to 12 December. Repair rounds changed nothing, so each run fell
  back after three refused cycles.
- #5897 found the same shape on the pre-push gate in a private fleet repository.
  Its unit task deliberately has no network. A JSR dependency loads its bundle
  cache-first, so on a cold cache every test that uses it fails. CI runs a
  `deno task` warm-up step first for exactly that reason. A base merge that
  raises the dependency's version leaves every host's cache cold. In one
  merge-conflict repair the agent ran the warm-up by hand and the whole suite
  then passed.
- The milestone resolution gate runs the same `deno task test:unit` with nothing
  before it, and a milestone resolution is always a base merge, so it hits the
  cold cache every time. No resolution can fix that, which matches a refusal
  that survives every repair round and every host.

### Essential Design Decisions

- The warm-ups come from the merged tree's `.github/workflows/` through the
  Issue #5897 scanner (`scanWorkflowForUnitTestWarmups`), so the same rules
  hold: only `pull_request` workflows, only steps earlier in the same job and
  directory, only whole `deno task <name>` lines, and only `if:` conditions that
  plainly hold for a pull request.
- `readCiUnitTestWarmups` reads regular files only, so a linked workflow is not
  followed. A tree without the directory has no warm-ups.
- Warm-ups run through the gate's own runner (`spawnTask`, the dropped account),
  inside the existing 15-minute budget, as extra steps before `test:unit`. They
  are not counted as the unit suite.
- A failing warm-up refuses the resolution, naming the warm-up and saying the
  unit suite was not checked (fail loud, never a pass). A warm-up that cannot
  reach its module host, or whose gate account is unavailable, leaves the unit
  suite to CI with both named, as Issue #4422 already does for the suite.
- Only `test:unit` gets warm-ups, because the scanner keys warm-ups to that
  task. A project whose suite is `test` is unchanged.

### Undiscoverable Facts

- The failing check's own output is not in #5785; the fallback record leaves the
  private repository's details out, and the host logs were not reachable from
  where this change was made. The link to #5897's cold cache is an inference
  from the matching repository behaviour, dates, refusal shape and the fact that
  the milestone gate runs the same suite with no warm-up. If a fallback for the
  same cause appears after this lands, the cause was something else.

## Evidence

This is a backend-only change. No UI file is touched.

```mermaid
flowchart TD
    A[Resolved tree] --> B[Issue #974 type check]
    B --> C[check:manifests]
    C --> D{CI warms before test:unit here?}
    D -- yes --> E[deno task warm-up]
    E -- fails --> F[Refused: warm-up named, suite not checked]
    E -- no route to module host --> G[Suite left to CI]
    E -- passes --> H[deno task test:unit]
    D -- no --> H
```

## Reproduction

- **symptom** — every resolution of one private milestone refused with "the
  repository's check failed"; repair rounds changed nothing.
- **status** — `inferred` — the private tree was not available here. The new
  tests use a runner whose unit suite fails on a cold cache until the warm-up
  task runs. With the warm-up lookup emptied in
  `lib/milestone_resolution_gate.ts`, four of the seven new tests fail; all pass
  with it.
- **regression test** —
  `worker/deno/tests/milestone_resolution_gate_warmup_5785_test.ts::verifyResolvedTree - runs CI's warm-up before test:unit, so a cold cache passes (Issue #5785)`

## Test Plan

- `worker/deno/tests/milestone_resolution_gate_warmup_5785_test.ts` (new, 7
  tests): warm-up before the suite at the top and in a nested project, with a
  cold control (no warm-up in CI fails); a push-only warm-up is not run; a
  failing warm-up refuses and skips the suite; an unreachable module host leaves
  the suite to CI; the workflow reader skips links and non-YAML files.
- Existing milestone resolution gate and warm-up scanner tests: 151 passed.
