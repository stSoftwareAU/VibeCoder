## Summary

`worker/deno/tests/phase_executor_tiers_4174_test.ts` scanned every file under
`worker/deno/lib` with costly regexes and brace matching, so under full-suite
load it could pass the 1.00s unit-test budget and block unrelated pushes. The
scan now does that work only for files, and objects, that hold a `phase:` field.
It finds the same phases in about half the time. No assertion changed. Closes
#6148.

## Spec

### Intent and Rationale

- A file with no `phase:` text cannot add a phase, so running the executor regex
  and brace matcher over it was wasted work.
- Making the scan cheaper was chosen over `SLOW_UNIT_TEST_KEEP_FILES`, because
  the cost was not the point of the test.

### Essential Design Decisions

- `PHASE_FIELD` must keep matching wherever `PHASE_LIT` or `PHASE_IDENT` could;
  if it became narrower, the scan would miss phases.
- Constants are still collected from every file, because a phase constant can be
  defined in a file that has no `phase:` field.
- Each object's closing brace is remembered per file, since an object is met by
  itself and again inside each parent.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@f05d9e01b510 — since
  2026-12-23T23:54:56Z (issue opened). Classification: **actionable**. The
  worker's check was unverified; `gh api` listed no commit since then touching
  this test or `INTENT.md`.
- An issue comment names two other files with the same problem. PR #6157 handles
  them, so they are not touched here.

## Evidence

Test-only change with no UI. Work counted over the real `worker/deno/lib` tree
(1,266 files), before and after:

| Work                               | Before | After |
| ---------------------------------- | ------ | ----- |
| Files the executor regex scans     | 1,266  | 76    |
| Brace-matcher calls                | 18,135 | 7,482 |
| Characters the brace matcher spans | 10.2M  | 4.7M  |

Indicative timings, taken on a shared, parallel host:

- Scan alone: about 205–230 ms before, 105–140 ms after.
- 45 copies at once on 9 cores: medians 2,476 and 1,711 ms before, 1,173 and
  1,007 ms after. This is a harsher load than the suite run in the issue.

Halving the 1.13s in the issue suggests about 0.6s under that load; this is an
estimate, not a measurement.

## Test Plan

- Edited `worker/deno/tests/phase_executor_tiers_4174_test.ts`. Only the scan
  changed; every assertion remains, so no protection was removed. It passes.
- One-off comparison of the old and new scans, not committed:
  - Real tree: the same 25 file/phase pairs (17 phases).
  - Planted files: both find a literal, a constant from another file, an options
    variable, a nested prompt object and a `timeoutSeconds` call argument. Both
    leave out an outcome object, a phase nested inside another field and a file
    that never calls the executor.
- `./quality.sh` passed on the final code, with `config integration` and
  `checkov` skipped because this host lacks what they need. An earlier run was
  stopped by a 900s limit; the full gate took about 19 minutes.
- In that gate's full unit pass, this file was not reported as over the budget
  or as slow. The host's git guard makes budget failures print as
  `NOT ENFORCED`, and this file had no such line.
- Not done: the pre-push run from the issue was not repeated with the budget
  enforced. Remaining risk: a much more heavily loaded host could still exceed
  1.00s.
