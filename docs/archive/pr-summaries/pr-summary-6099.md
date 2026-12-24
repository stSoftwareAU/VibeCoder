## Summary

Two unit test files read the environment of the agent container that ran them,
so they failed there and passed in CI. Both now name their own environment, and
a new suite re-runs the affected files inside a rebuilt agent-container context.
No production behaviour changes, and no pre-push or credential-isolation
protection is touched. With #6082's probe fix from `main`, `deno task test:unit`
now passes inside an agent container. Closes #6099.

## Spec

### Intent and Rationale

- `worker/deno/tests/dead_session_resume_4147_test.ts` was undiagnosed in the
  issue. With the image stamp set, the runner isolates the provider under the
  agent-state directory beside `WORK_DIR`, so the tests wrote to live state,
  which refuses the write in an agent run (`No space left on device`). They now
  pass an empty environment lookup and the stub's own work directory.
- `worker/deno/tests/execute_claude_phase_rtk_test.ts` read the real image
  stamp, which excludes `gemini`. It now passes an empty environment lookup
  through the phase's existing `env` seam.

### Essential Design Decisions

- The push fixtures needed no edit: #6102 already gave
  `worker/deno/tests/clean_back_sync_test.ts` and
  `worker/deno/tests/ensure_pr_mergeable_test.ts` the `NO_HOST_GIT_CONFIG`
  shield. This PR adds the regression cover for them.
- The credential probe is not edited here: the triage comment gives it to #6082,
  which has merged.
- The new suite runs a real child `deno test`, because the fault is what a test
  file inherits from its process. Its cost puts it in
  `SUBPROCESS_TIMING_TEST_FILES`, with the measurement, so it runs in the serial
  pass.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c0798112501e — since
  2026-12-22T14:25:40Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `core.hooksPath` is named without a
  directory and is not a file at the root of main, so it was not checked.
  Classification: **partially superseded**. `4702b99e3930` (#6102) delivers the
  fixture-push shield. `core.hooksPath` is a git setting, not a file, so there
  is nothing to check for it.
- `deno task test:unit` builds its environment from an allowlist, which drops
  the injected git settings, the image stamp and `WORK_DIR`. The provider and
  session-resume failures therefore appear under a raw `deno test` in the
  container, not through the task.

## Evidence

Test-only change apart from one manifest entry; there is no UI. All runs below
were in an agent container with the worker's `core.hooksPath` injected, on this
branch with `main@c0798112501e` merged in.

- With the base branch's copies of the two edited test files, the new suite
  fails: its child run gives 12 passed and 4 failed. The failures are the
  `gemini` provider test, with
  `The running container image did not install the
  "gemini" coding-agent provider`,
  and the three `runClaudeWithRetry` tests in the session-resume file. With this
  branch's copies it passes.
- `deno task test:unit --parallel-only` with `DENO_JOBS=6`: 40,478 passed, 0
  failed, 8 ignored, in 8m53s.
- `deno task test:unit --serial-only`: 1,042 passed, 0 failed, 2 ignored, in
  4m23s.
- `./quality.sh` passed. Its unit-test stage, both passes at the container's
  default of four workers, took 1,069 s. Config integration and checkov were
  skipped.
- The passes were started from the agent's shell, which carries the same
  injected git settings, and not by a real `git push` through the hook.

Timings are from a shared host and are indicative only. The issue also reports
the parallel pass exceeding 900 s; this PR does not change the suite's speed,
and an earlier run on this branch was stopped at 1,200 s before finishing.

Issue numbers the diff cites:

- #6099: Unit tests fail inside the agent container's pre-push hook (fixture
  pushes hit the injected hook; image-dependent provider tests)

## Test Plan

- Added `worker/deno/tests/agent_container_context_6099_test.ts`:
  - "its injected pre-push hook refuses an unshielded push" is the control: the
    push is refused with the hook's own message, and the same push with the
    shield succeeds.
  - "fixture-push, provider and session-resume tests pass inside it" re-runs the
    four files with the injected hook, an image stamp naming only `claude`, and
    an unusable agent-state path.
- Edited `worker/deno/tests/dead_session_resume_4147_test.ts` and
  `worker/deno/tests/execute_claude_phase_rtk_test.ts`: set-up only. No
  assertion was changed or removed.
- `worker/deno/tests/parallel_unsafe_test_manifest_test.ts`,
  `worker/deno/tests/parallel_safety_cap_test.ts` and
  `worker/deno/tests/unit_test_time_budget_test.ts` cover the manifest entry and
  pass.
- Not run: the integration suites, which CI runs.
