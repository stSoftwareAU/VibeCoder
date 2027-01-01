## Summary

Three credential tests waited until both token files held the new pair, then
checked state the credential records only after the second file is written. On a
loaded host the check could run in that gap and fail. They now wait for that
state as well. Only tests change.

Closes #6532

## Spec

### Intent and Rationale

- `#attemptOnce` in `worker/deno/lib/agent_run_credential.ts` renames the read
  token file before it sets `#current`, `#issued` and the next timers. Files
  written first is the intended order, so the tests wait for the recorded state
  and production code is unchanged.
- The issue asks for the wait before line 429, or a check of the other
  `settle`-on-files steps. Both were done: the check found two more tests with
  the same race.

### Essential Design Decisions

- The two tests in `agent_run_credential_5879_test.ts` also wait for
  `currentToken()` and `currentReadToken()`, the pattern the rotation test in
  that file already uses.
- `provisionAgentGhCredential` does not expose the held pair, so its probe test
  waits for the 45-minute refresh timer, as its sibling test does. Its old
  condition, any pending timer, did not show that the pair was held, and its
  single yield to the event loop did not close the gap.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@5bb50abb6d6d — since
  2026-12-31T21:04:17Z (issue opened). The worker's check was unverified, so it
  was redone with `gh api`: no commit on `main` since then touched the test
  file, `worker/deno/lib/agent_run_credential.ts` or `INTENT.md`.
  Classification: **actionable**.
- The CI failure is
  `AssertionError: Values are not equal. - undefined + "ghs_test_3"` at
  `agent_run_credential_5879_test.ts:429:5`.

## Evidence

Test-only change with no visual surface. The race was made repeatable in a
scratch copy by adding a 200 ms delay after the read token file's write, which
widens the gap without changing the order of events.

| Scratch copy of `agent_run_credential.ts` | Base tests                                                                        | Tests in this PR                    |
| ----------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------- |
| 200 ms delay before the pair is recorded  | 3 failed, 53 passed (four credential test files); the first at line 429, as in CI | 43 passed (the two edited files)    |
| New pair never recorded in memory         | not run                                                                           | the 3 edited tests fail at the wait |
| New read file never written               | not run                                                                           | the 3 edited tests fail at the wait |

The last two rows used a 3-second poll limit in the scratch copy. In the
repository the limit is 5 minutes, so a real loss fails after that long.

## Reproduction

- **symptom** — the test reads `undefined` instead of `ghs_test_3` from
  `currentToken()` straight after both files hold the new pair
- **status** — `partial` — reason: the same assertion failed at the same line,
  and passes with the fix, but only with a delay added to a scratch copy of the
  production code; the rare natural timing was not reproduced
- **regression test** —
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — The test waits for the state it asserts, and still fails if the pair
  is never written or never held. — evidence:
  `worker/deno/tests/agent_run_credential_5879_test.ts::a refresh outage that outlasts the bounded series is retried 5 minutes after each failed series, and a pair verified after the files were removed at expiry is written again`,
  and the table under Evidence — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — Australian English, comments match the code, no assertion or test
  lost, no dummy or "how" test, no fixed sleep or wall-clock assertion, existing
  wait pattern reused, no dead import, no secrets or hidden paths

## Test Plan

No assertion was removed or changed. Edited tests:

- `worker/deno/tests/agent_run_credential_5879_test.ts`: the outage-past-expiry
  test and the outage-before-expiry test wait for both files and the held pair.
- `worker/deno/tests/agent_run_credential_probe_5879_test.ts`: the test that
  replaces a token the probe finds revoked waits for both files and the next
  refresh timer. This replaces the "any pending timer" condition and the single
  yield after it. Its checks on minted tokens, the warning, revoked tokens and
  directory removal are unchanged.

The other waits in the four `agent_run_credential` test files that use `settle`
were read and left alone. All of them passed with the delay in place.

Results on the final code:

- All four `agent_run_credential` test files that use `settle`: 56 passed, 0
  failed.
- `./quality.sh`: passed, with the `config integration` and `checkov` stages
  skipped. A first run was stopped by a 900-second limit before it finished; the
  second ran to completion.
