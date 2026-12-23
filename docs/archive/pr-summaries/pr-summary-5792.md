## Summary

The milestone deadlock detach comment and owner question no longer end with
`(Issue #5725)`. Both are posted in the target repository, where GitHub resolves
a bare `#5725` against that repository and links an unrelated issue, or nothing.
The provenance now sits in the doc comments of `renderDetachComment` and
`renderOwnerQuestion`. Closes #5792.

## Spec

### Intent and Rationale

- Dropping the suffix matches `worker/deno/lib/milestone_partial_rollup.ts`, which keeps the VibeCoder number in a code comment and out of the posted text

### Essential Design Decisions

- Only the two posted strings change; the `(Issue #5725)` suffixes on worker log lines stay, because they are not posted in a target repository

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@a953ecb7ffbd — since 2026-12-04T17:12:08Z (issue opened) — 1 overlapping, 0 cited by an owner, 0 delivered by this issue — INCOMPLETE: `milestone_partial_rollup.ts` is named without a directory and is not a file at the root of main, so it was not checked
- Classification: **actionable**. The overlapping commit `6a6bb7131b3c` (PR #5788) added the third renderer, `renderCycleOrderRecord`, and left both suffixes in place. The unchecked file is `worker/deno/lib/milestone_partial_rollup.ts`; the API lists no commit to it on `main` since the issue was opened, and the repository has no root `INTENT.md`

## Evidence

Backend text change only; no UI file is touched.

- Before the fix, the two new tests failed against the unfixed renderers, each only because of an extra `"#5725"` token (7 passed, 2 failed)
- After the fix, `deno task test:unit` on `worker/deno/tests/posted_text_no_vibecoder_numbers_4641_test.ts` and `worker/deno/tests/milestone_deadlock_recovery_test.ts`: 63 passed, 0 failed
- `./quality.sh`: **failed** on one test, in the parallel Deno pass (40456 passed, 1 failed, 8 ignored). `config integration` and `checkov` were skipped; every other stage passed
- The failing test is the live credential-mount probe in `worker/deno/tests/credential_isolation_5849_test.ts`: `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`. It fails the same way on the base commit `a953ecb7` in this container, and open issue #6082 tracks it, so this PR leaves it alone
- Issue numbers the diff adds as provenance:
  - `#5725: Self-heal dependency and milestone deadlocks that require deployed code for verification`
  - `#5792: Deadlock detach comment and owner question cite a VibeCoder issue number in target-repo comments`

## Test Plan

- Added to `worker/deno/tests/posted_text_no_vibecoder_numbers_4641_test.ts`, one test per renderer, asserting the exact set of `#<digits>` tokens:
  - `renderDetachComment - names only the target repository's own issues`: only the held issue and its closed dependency
  - `renderOwnerQuestion - names only the target repository's own issues`: only the loop's members, with a `Requires deployment of` and a `Depends on` edge
- No existing assertion was changed or removed
- `worker/deno/tests/milestone_deadlock_recovery_test.ts` (unchanged) still covers both comments being posted through `raiseDeadlockPartialRollups`
- The third renderer in the file, `renderCycleOrderRecord`, already has this check in `worker/deno/tests/milestone_deadlock_recovery_test.ts`
