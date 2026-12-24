## Summary

`main` already tells a slice recorded at an issue or PR URL to use
`git merge-base <default> HEAD` (#6175). This PR extends that `sweep-drift`
repoint hint: a `top-up-<issue>` slice gets it too when its `ledger` is a
record path, and both cases now carry a note that a record already on the
default branch takes the commit that added it. Other slices keep the `git log`
hint. Closes #6119.

## Spec

### Intent and Rationale

- The ancestry check refuses a top-up on the PR that writes it, before its
  record is on the default branch, so no `git log` on `origin/main` can find
  that record; the merge-base is the value a new top-up must hold

### Essential Design Decisions

- `repointCommand` in `worker/deno/lib/lib_sweep_coverage.ts` stays the one
  owner of the hint, so both messages that print it change: the
  `--default-branch` ancestry failure and the `driftSince` git failure
- Either the `top-up-<issue>` chunk id (as the issue asks) or a URL `ledger`
  (the rule from #6175) selects the merge-base; merging `main` kept both
- Assumption: a second line, not asked for in the issue, says that a record
  already on the default branch takes the commit that added it.
  `docs/SECURITY-SCAN.md` requires that for landed records, because moving
  `sweptAt` to today's merge-base would hide the drift since the sweep

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@8af3d389c8d1 — since
  2026-12-23T08:30:12Z (issue opened) — NOT verified: `slice.ledger` is named
  without a directory and is not a file at the root of main, so it was not
  checked
- #6175 has since landed on `main` with the URL rule; this branch merged it
- Classification: **actionable**. The worker's check was unverified, so
  `gh api …/commits?since=…&path=…` was run for
  `worker/deno/lib/lib_sweep_coverage.ts` and `INTENT.md`; neither had a commit
  since the issue was opened at the time of that check. `slice.ledger` is a
  field, not a file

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
  a command that matches nothing (fixed on `main` by #6175 for URL ledgers)
- **status** — `verified` — the regression tests were observed failing against
  `main`'s `lib_sweep_coverage.ts` and passing on the merged code
- **regression test** —
  `worker/deno/tests/lib_sweep_coverage_test.ts::verifySweptAtsOnDefaultBranch - a branch-only sweptAt names the slice, the commit and the repoint command (Issue #2754)`

## Test Plan

All in `worker/deno/tests/lib_sweep_coverage_test.ts`. With `main`'s
`lib_sweep_coverage.ts`, 4 tests in that file fail; with the merged code, it
plus `sweep_drift_command_test.ts`, `lib_sweep_top_up_files_test.ts` and
`lib_sweep_record_test.ts` in the same directory gave 67 passed, 0 failed.

- Added
  `driftSince - an unreachable top-up sweptAt repoints to the merge-base, not the issue URL (Issue #6119)`:
  red on `main` for the landed-record note
- Added
  `verifySweptAtsOnDefaultBranch - a top-up chunk and a URL record each get the merge-base on their own (Issue #6119)`:
  a top-up with a record path, and a non-top-up slice with a URL, so each
  condition is tested without the other
- Added
  `verifySweptAtsOnDefaultBranch - a non-top-up slice keeps the git log repoint (Issue #6119)`:
  pins existing behaviour, so green on `main` too
- Kept unchanged from `main`:
  `verifySweptAtsOnDefaultBranch - a slice recorded at an issue URL is told the value a new record takes (Issue #6119)`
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

Not checked: the full `./quality.sh` gate was not re-run on the merged tree.
Remaining risk: none known.
