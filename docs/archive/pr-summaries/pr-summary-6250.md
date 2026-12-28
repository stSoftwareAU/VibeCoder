## Summary

The milestone merge gate refused every merge in a private monitored repository
with "the repository's check failed", whatever the merged tree held. It now
runs the warm-up step that repository's CI runs before its unit suite.

Closes #6250
Closes #6255

## Spec

### Intent and Rationale

- The unit suite there has no network access by design. Its CI job first runs a
  `deno task` warm-up that fills a dependency's WebAssembly bundle cache.
  Issue #5785 made the gate repeat such warm-ups, found by reading the
  repository's workflow.
- The scanner dropped the whole job because the job's `if:` joins several
  conditions with `&&` and tests a needed job's result and output. It found no
  warm-up, so the suite ran on a cold cache and failed.
- A dependency bump on the base branch changes the bundle, and the account that
  runs the gate starts each container with an empty cache, so no repair round
  could help.

### Essential Design Decisions

- The gate still refuses any tree whose suite fails. Failures the base shares
  are not excused.
- `runsOnPullRequest` reads `&&` conditions, `needs.<job>.result` tests and
  `needs.<job>.outputs.<name> != 'x'` tests, for a run in which every needed
  job succeeds and sets no output.
- `||`, brackets, `outputs == 'x'` and any other condition still leave the job
  or step out, so the gate does not run a task CI may skip.
- The pre-push gate shares the scanner, so it now runs the same warm-ups.

### Undiscoverable Facts

- Logs for #6250 were readable and show this failure directly. The hosts in
  #6255 keep their logs elsewhere, so its cause is inferred: same repository,
  same command, same gate duration.

## Evidence

- No visual surface changed. Updated `docs/CONFIGURATION.md` (the pre-push
  gate's warm-up rules).
- Ran the real `verifyResolvedTree` in the worker's container image, as the
  account the gate uses, on the untouched base branch of the affected
  repository (type check stubbed, Cargo skipped):
  - before: no warm-up ran and the suite failed. After setting aside failures
    caused by a directory my test setup had removed, the failure count equalled
    the one in the worker's log. So the base alone fails, and the merge did not
    cause it.
  - after, on the complete tree: the warm-up ran, the suite passed and the
    verdict was `passed`.

## Reproduction

- **symptom** — the gate refuses a merge because the unit suite runs on a cold
  cache, though CI warms that cache first.
- **status** — `verified` — test:
  `worker/deno/tests/milestone_resolution_gate_warmup_5785_test.ts::verifyResolvedTree - a unit-test job that waits on an earlier job still warms the cache (Issue #6250)`
  fails on the unfixed scanner and passes with the fix.

## Test Plan

- Added `worker/deno/tests/ci_deno_warmup_6250_test.ts` (three tests, in both
  directions) and one gate-level test in
  `worker/deno/tests/milestone_resolution_gate_warmup_5785_test.ts`. No test
  was removed or weakened.
- Ran those files with the existing scanner, merge gate, resolution gate and
  pre-push gate suites: all passed. `deno lint`, `deno check` and
  `deno fmt` are clean on the changed files, and markdownlint is clean. The full
  `./quality.sh` was not run; CI covers it.
