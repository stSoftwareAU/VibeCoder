## Summary

The `sweep-drift` repoint hint for a `top-up-<issue>` slice now prints
`git merge-base <default> HEAD`. It used to run `git log` on the slice's
`ledger`, which for most top-ups is an issue URL, so the command matched
nothing. Slices with any other chunk id keep the `git log` hint. Closes #6119.

## Spec

### Intent and Rationale

- The ancestry check refuses a top-up on the PR that writes it, before its
  record is on the default branch, so no `git log` on `origin/main` can find
  that record; the merge-base is the value a new top-up must hold

### Essential Design Decisions

- `repointCommand` in `worker/deno/lib/lib_sweep_coverage.ts` stays the one
  owner of the hint, so both messages that print it change: the
  `--default-branch` ancestry failure and the `driftSince` git failure
- The choice is made on the `top-up-<issue>` chunk id, as the issue asks, not on
  whether `ledger` looks like a URL
- Assumption: a second line, not asked for in the issue, says that a record
  already on the default branch takes the commit that added it.
  `docs/SECURITY-SCAN.md` requires that for landed records, because moving
  `sweptAt` to today's merge-base would hide the drift since the sweep

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@8af3d389c8d1 — since
  2026-12-23T08:30:12Z (issue opened) — NOT verified: `slice.ledger` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- Classification: **actionable**. The worker's check was unverified, so
  `gh api …/commits?since=…&path=…` was run for
  `worker/deno/lib/lib_sweep_coverage.ts` and `INTENT.md`; neither has a commit
  since the issue was opened. `slice.ledger` is a field, not a file

## Evidence

CLI message change, no UI. The real command, run from `worker/deno` with
`--default-branch origin/main` after temporarily setting an unresolvable
`sweptAt` in `docs/audits/lib-sweep-coverage/top-up-6094.json` (since restored),
prints:

```text
- slice top-up-6094 (#6094): sweptAt aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa does not resolve to a commit
  repoint with: git merge-base origin/main HEAD
    (if its record is already on origin/main, use the commit that added that record there)
```

Issues cited as provenance in the diff:

- #2178: Make every ledger `sweptAt` reachable from `main` so `sweep-drift` can
  regenerate the delta-sweep lists
- #6119: sweep-drift repoint hint is unusable for top-up ledger slices

## Reproduction

- **symptom** —
  `repoint with: git log --diff-filter=A -1 --format=%H origin/main -- https://github.com/stSoftwareAU/VibeCoder/issues/6094`,
  a command that matches nothing
- **status** — `verified` — the regression tests were observed failing against
  the unfixed code and passing after the fix
- **regression test** —
  `worker/deno/tests/lib_sweep_coverage_test.ts::verifySweptAtsOnDefaultBranch - a branch-only sweptAt names the slice, the commit and the repoint command (Issue #2754)`

## Test Plan

All in `worker/deno/tests/lib_sweep_coverage_test.ts`. Against the unfixed code,
3 tests failed on the `git log … -- https://…` hint. With the fix, that file
plus `sweep_drift_command_test.ts`, `lib_sweep_top_up_files_test.ts` and
`lib_sweep_record_test.ts` in the same directory gave 65 passed, 0 failed.

- Added
  `driftSince - an unreachable top-up sweptAt repoints to the merge-base, not the issue URL (Issue #6119)`:
  red before the fix
- Added
  `verifySweptAtsOnDefaultBranch - a non-top-up slice keeps the git log repoint (Issue #6119)`:
  pins existing behaviour, so green on base too
- Edited the `ancestryLedger` fixture: a top-up's `ledger` is now an issue URL,
  as in most real top-up files, instead of a `docs/audits/` path
- Edited
  `… a branch-only sweptAt names the slice, the commit and the repoint command (Issue #2754)`:
  the `git log` expectation for a top-up is untrue under "The hint for a top-up
  slice should print that command instead". It now expects the merge-base hint
  and the landed-record note, and no `git log` or URL. The added non-top-up test
  covers the `git log` form
- Edited
  `… an unresolvable sweptAt fails as missing, and every offender is listed (Issue #2754)`:
  the `security-sweep-1000.md` check could only match the old hint. It now
  expects one merge-base hint per offender, two in all. The slice-name and
  commit checks are unchanged
- Docs: updated the sentence in `docs/SECURITY-SCAN.md` that describes the
  ancestry failure. `docs/pre-pr-ci-audit.md` quotes the old `git log` hint from
  past issue comments, so it stays as history
- `./quality.sh` on the code commit: passed, with `config integration` and
  `checkov` skipped by the gate

Not checked: nothing else. Remaining risk: none known.
