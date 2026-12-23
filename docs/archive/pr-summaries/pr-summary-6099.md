## Summary

Two unit test files read the environment of the agent container that ran them,
so they failed there and passed in CI. Both now name their own environment, and
a new suite re-runs the affected files inside a rebuilt agent-container context.
No production behaviour changes, and no pre-push or credential-isolation
protection is touched. The credential-mount probe belongs to #6082 and still
fails in the container until that lands. Part of #6099.

## Spec

### Intent and Rationale

- `worker/deno/tests/dead_session_resume_4147_test.ts` was undiagnosed in the
  issue. With the image stamp set, the runner isolates the provider under the
  agent-state directory beside `WORK_DIR`. Inside an agent run that directory is
  a full 4 KB mask, so the tests wrote to live state and failed with
  `No space left on device (os error 28)`. They now pass an empty environment
  lookup and the stub's own work directory.
- `worker/deno/tests/execute_claude_phase_rtk_test.ts` read the real image
  stamp, which excludes `gemini`. It now passes an empty environment lookup
  through the phase's existing `env` seam.

### Essential Design Decisions

- The push fixtures needed no edit: #6102 already gave
  `worker/deno/tests/clean_back_sync_test.ts` and
  `worker/deno/tests/ensure_pr_mergeable_test.ts` the `NO_HOST_GIT_CONFIG`
  shield. This PR adds the regression cover for them.
- The new suite runs a real child `deno test`, because the fault is what a test
  file inherits from its process. Its cost puts it in
  `SUBPROCESS_TIMING_TEST_FILES`, with the measurement, so it runs in the serial
  pass.
- The credential probe is not edited or skipped here: the triage comment gives
  it to #6082.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@b2bd9f99574b — since
  2026-12-22T14:25:40Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `core.hooksPath` is named without a
  directory and is not a file at the root of main, so it was not checked.
  Classification: **partially superseded**. `4702b99e3930` (#6102) delivers the
  fixture-push shield. `core.hooksPath` is a git setting, not a file, so there
  is nothing to check for it.
- `deno task test:unit` builds its environment from an allowlist, which drops
  the injected git settings, the image stamp and `WORK_DIR`. The provider and
  session-resume failures therefore appear under a raw `deno test` in the
  container. Of the files the issue names, only #6082's probe failed through the
  task.

## Evidence

Test-only change apart from one manifest entry; there is no UI.

- Before the fix, the new suite's child run reported 12 passed and 4 failed: the
  `gemini` provider test, with `The running container image did not install the
  "gemini" coding-agent provider`, and the three `runClaudeWithRetry` tests in
  the session-resume file.
- After the fix, the new suite passes, and a raw `deno test` of the two edited
  files in this agent container gave 9 passed, 0 failed.
- `deno task test:unit --parallel-only` in this agent container was stopped at a
  1200 s limit, with 32,811 passed, 5 ignored and 1 failed. The quiet reporter
  names failures only at the end, so the name was not printed. The failure sits
  straight after two ignored tests, the same pattern #6082's probe file gives
  when run alone.
- `./quality.sh` was stopped at an 8-minute limit. Every stage it had reported
  passed, including semgrep, gitleaks and markdownlint; config integration and
  checkov were skipped. Its remaining stages did not report.

<!-- vibe-quality-gate-skipped reason="the full gate was started but did not finish within the 8 minutes the run budget allowed" -->

Issue numbers the diff cites:

- #6099: Unit tests fail inside the agent container's pre-push hook (fixture
  pushes hit the injected hook; image-dependent provider tests)

## Acceptance Criteria

- **missing** — Then check that the in-hook `test:unit` pre-flight passes on a
  clean `main` — reason: blocked: stSoftwareAU/VibeCoder#6082 — its credential
  probe still fails in the container, and the parallel pass did not finish
  within 1200 s here, so a complete pass was not seen

## Test Plan

- Added `worker/deno/tests/agent_container_context_6099_test.ts`:
  - "its injected pre-push hook refuses an unshielded push" is the control: the
    push is refused with the hook's own message, and the same push with the
    shield succeeds.
  - "fixture-push, provider and session-resume tests pass inside it" re-runs the
    four files with the injected hook, an image stamp naming only `claude`, and
    an unusable agent-state path. It failed before the two test fixes and passes
    after them.
- Edited `worker/deno/tests/dead_session_resume_4147_test.ts` and
  `worker/deno/tests/execute_claude_phase_rtk_test.ts`: set-up only. No
  assertion was changed or removed.
- `worker/deno/tests/parallel_unsafe_test_manifest_test.ts`,
  `worker/deno/tests/parallel_safety_cap_test.ts`,
  `worker/deno/tests/unit_test_time_budget_test.ts` and
  `worker/deno/tests/unit_test_passes_test.ts` cover the manifest entry. Run
  with the new suite: 97 passed, 0 failed.
- `deno fmt --check`, `deno lint` and `deno check` pass on the changed files.
- `deno task test:unit --serial-only` was stopped at a 540 s limit with 905
  passed and 0 failed, so the serial pass was not seen to finish.
- Not run: the integration suites, which CI runs.
