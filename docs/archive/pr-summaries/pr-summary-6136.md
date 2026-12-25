## Summary

The three growth checks in `worker/deno/tests/dummy_test_scan_5016_test.ts`
compared two wall-clock readings, so a loaded host could turn them red with no
code change. They now count the steps the scan takes at size N and about 4N and
assert that the count grows linearly. Host load adds no steps.

- `scanDummyTests` takes an optional `ScanMeter`. With a meter it counts the
  characters read for brackets, arguments and bodies, and the definitions and
  scopes looked at per lookup. Findings and notes are unchanged.
- `markdown_code_spans_test.ts` drops its own `assertCountedGrowth`, and
  `prompt_leak_redaction_test.ts` its inline copy. Both now use the shared one
  in `tests/support/growth.ts`, as the dummy-scan test does. `main` added the
  shared helper and its tests in #6116.

Closes #6136.

## Spec

### Intent and Rationale

- The issue asks for deterministic work counted through an injected observer.
  The repository already did this with `ScanMeter` (Issue #4312), so this reuses
  that form instead of adding a second one.
- The issue quotes the inline registration check. The other two checks in the
  file had the same fault, so all three changed.

### Essential Design Decisions

- The meter is module state set for one synchronous scan, like the bracket table
  beside it, because most of the lookup helpers would otherwise need another
  parameter.
- Only the counted sites are guarded. A super-linear cost in an uncounted loop,
  in masking, in hunk parsing or inside a regex would not fail these checks.
- The file stays in `WALL_CLOCK_TEST_FILES`: the classifier matches any import
  of `support/growth.ts`, as it does for the two earlier step-counting tests.
  The entry now has a comment saying so.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5578917b43f7 — since
  2026-12-23T19:51:22Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable. The overlapping commit,
  f0ece5f80074 (#6122), gave the shared-names check a second timing sample
  because one noisy reading had blocked a push. Counting steps removes the
  reading, so that sample is no longer needed.
- #6116 reached `main` after that review with the same shared
  `assertCountedGrowth` and the same three tests of it. Merging `main` keeps one
  copy.
- The original flake was not reproduced here. The cause is taken from the
  issue's log (144 ms against 1307 ms) and the code that took those readings.
- `dummy_test_scan_growth_5236_test.ts` still uses the wall-clock helper. It is
  a different file and is not changed here.

## Evidence

Test and worker code only, with no UI files.

- Each counted check was seen to fail against a temporary regression, since
  reverted:

  | Temporary change                                  | Check that failed                                       |
  | ------------------------------------------------- | ------------------------------------------------------- |
  | Parse a helper's parameters again on every lookup | registration parameter lookup                           |
  | Look at every definition for each named callback  | large named registrations; shared names (callback form) |
  | Charge the whole hunk for each bracket lookup     | large inline registrations                              |

  The helper form of the shared-names check was not seen to fail on its own.
- With 21 busy loops on 7 cores, the growth checks passed three runs out of
  three.
- Issue numbers the diff adds or moves: #6136: Wall-clock growth check in
  dummy_test_scan_5016_test.ts flakes and fails the unit suite (1307 ms against
  a 1168 ms limit); #4312: Linear-scaling timing tests fail under parallel load:
  markdown_code_spans_test, prompt_leak_redaction_test; #6116: Make slow-host
  and leaking tests deterministic.

## Test Plan

- `worker/deno/tests/dummy_test_scan_5016_test.ts`: the three growth checks
  count steps. The `findings` and `notes` assertions are unchanged. The issue
  makes the clock comparison obsolete ("The growth guard does not depend on host
  load"). The registration and shared-name inputs are smaller (2,000 and about
  8,000 items), because a step count needs no long run to rise above noise.
- `worker/deno/tests/markdown_code_spans_test.ts` and
  `worker/deno/tests/prompt_leak_redaction_test.ts`: call the shared helper with
  the same inputs, limits and output assertions.
- Full unit suite (`deno task test:unit`, after merging main@5578917b43f7):
  passed. Parallel pass 40,536 passed and 0 failed; serial pass 1,046 passed and
  0 failed. It ran under the agent's git guard shim, where the per-file time
  budget is reported but not enforced. No file this PR changes was over it.
- After the later merge of `main` that conflicted in `dummy_test_scan.ts`, only
  the `dummy_test_scan_*_test.ts` files were re-run (75 passed, 0 failed), not
  the full suite.

<!-- vibe-quality-gate-skipped required="1980s" remaining="1700s" -->

The full `./quality.sh` did not run to completion. On this host its unit-test
stage alone takes about 24 minutes, more than the run had left after running
that suite directly. An earlier attempt on this branch was stopped at 29 minutes
with every stage it had reached passing. The worker runs the gate again before
the PR is raised.
