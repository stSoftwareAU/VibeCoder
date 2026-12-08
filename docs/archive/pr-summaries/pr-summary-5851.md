## Summary

The milestone-sync resolution gate kept refusing a correct resolution because
its delivered-fix guard (Issue #5691) treated a coincidental number in a
recorded data fixture as a restored obsolete value. The base branch's fix had
removed a distinctive six-digit money figure from a Rust test. The milestone
branch's own recorded market-data JSON happened to carry the same digits as a
daily share volume. Distinctive values were reported wherever they reappeared,
so every rebuilt resolution was refused. In a recorded-data file (`.json`,
`.jsonl`, `.ndjson`, `.csv`, `.tsv`) a distinctive value now needs a contract
match, as shorter values already did. A quoted JSON key bound to the fix's own
name (`"SAFETY_CAP": 30840`) is now such a match, so a stale golden file is
still caught. Closes #5851.

## Spec

### Intent and Rationale

- The host log names the failing command for every refusal of this merge,
  including the one the issue records (2026-12-07 09:40:41Z) and later ones
  (2026-12-08 00:13:21Z, 02:03:12Z):
  `delivered-fix guard (Issue #5691): 1 finding(s) against fixes the base branch delivered`.
  Each refusal carries the same single finding: `restores-obsolete-value` on a
  recorded-volumes JSON fixture, where the value is a quoted `"6. volume"`
  entry. The build and tests are not what refused the tree.
- The issue says to fix the gate, not the conflict. The guard's coincidence rule
  (`isContractMatch` in `worker/deno/lib/delivered_fix_guard.ts`) is the single
  owner of "is this value the fix's contract", so the change is made there and
  reaches every caller of `checkDeliveredFixes`: milestone sync, PR branch
  updates, trial merges and the fast merge checks.

### Essential Design Decisions

- Data files are identified by extension only. Recorded market or API data holds
  many numbers, so a five-digit value recurs there by chance; source, config
  (`.yaml`, `.toml`) and test files keep the distinctive-value rule.
- A data file is not exempt: a finding still stands when the data file is the
  fix's own file, restates a line the fix removed, or binds the value to a name
  the fix's removed line bound it to (now including a quoted JSON key, even when
  the key and its value are wrapped onto separate lines of one hunk).
- Assumption: a stale CSV golden with no names and no restated line is no longer
  reported. CSV rows carry no binding the guard can tie to the fix, and
  reporting every coincidental CSV number is the fault this issue records.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@2c303a92d46e — since
  2026-12-07T09:40:44Z (issue opened). The worker's check was unverified because
  the issue names the file without its directory. Run here:
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-07T09:40:44Z&path=…"`
  for `worker/deno/lib/milestone_resolution_gate.ts`,
  `worker/deno/lib/delivered_fix_guard.ts` and `INTENT.md` returned no commits.
  Classification: **actionable**.
- The repository, branch and finding came from this host's worker log, not from
  the public issue; they are kept out of this summary under Issue #4780 beyond
  the generic shape above.
- The held milestone is retried once either branch tip moves; the default branch
  has moved since the refusal, so the fixed guard applies on its next sync after
  deployment.

## Evidence

Backend-only change, with no UI files. Evidence is the unit tests below.
Provenance: #5691 — Protect delivered fixes from semantic regressions in older
PRs and milestone rollups; #5851 — this issue.

```mermaid
flowchart TD
    V[Added line carries an obsolete value] --> F{In the fix's own file?}
    F -->|yes| R[restores-obsolete-value]
    F -->|no| D{Distinctive value and not a recorded-data file?}
    D -->|yes| R
    D -->|no| C{Restates a removed line, or binds the value to the fix's name on one line or across its hunk?}
    C -->|yes| R
    C -->|no| OK[Coincidence: not reported]
```

## Reproduction

- **symptom** — the resolution gate refused a resolved milestone merge with a
  `restores-obsolete-value` finding on a recorded market-data JSON fixture whose
  value was a share volume equal to a figure the base's fix removed, the same
  verdict every cycle.
- **status** — `verified` — on the unchanged `delivered_fix_guard.ts` the new
  tests failed: the guard returned `regressed` with `restores-obsolete-value` on
  `fixtures/recorded/volumes.json` and `fixtures/recorded/volumes.csv` (value
  `30840`), and the wrapped gate returned `failed` where `passed` was expected.
  Both pass after the fix.
- **regression test** —
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a recorded data fixture carrying the obsolete value by coincidence is clear (Issue #5851)`

## Test Plan

Added to `worker/deno/tests/delivered_fix_guard_5691_test.ts`, each on a real
git history built by `worker/deno/tests/support/delivered_fix_fixture.ts`; no
existing test was edited.

- `a recorded data fixture carrying the obsolete value by coincidence is clear (Issue #5851)`
  — JSON and CSV recordings carrying `30840` under non-identifier keys: `clear`.
  Red before the fix.
- `the resolution gate passes a tree whose only match is a coincidental data value (Issue #5851)`
  — the same history through `withDeliveredFixGuard` with a passing gate:
  `passed`. Red before the fix.
- `a JSON golden binding the obsolete value to the fix's name is still regressed (Issue #5851)`
  — positive control for the data-file rule: `"SAFETY_CAP": 30840` is still a
  `restores-obsolete-value` finding with value `30840`. Green before and after
  (before, through the distinctive-value rule; after, through the quoted-key
  binding).
- `a JSON golden wrapping the fix's name and the obsolete value across lines is still regressed (Issue #5851)`
  — review fix: `"SAFETY_CAP":` and `30840` on separate lines is still a
  `restores-obsolete-value` finding, read from the whole hunk. Red before the
  fix (`clear`, which the guard returned for the wrapped golden).
- `the resolution gate fails a tree whose JSON golden wraps the fix's name and the obsolete value (Issue #5851)`
  — the same history through `withDeliveredFixGuard`: `failed`. Red before the
  fix (`passed`). The recorded-data tests above stay `clear`/`passed`.
- The unchanged test
  `a clean merge restoring the obsolete value through another file is regressed`
  keeps a distinctive value in a source file reported.
- `deno task test:unit` over the ten delivered-fix suites
  (`worker/deno/tests/*delivered_fix*_5691_test.ts`): 151 passed, 0 failed.
  `deno fmt`, `deno lint` and `deno check` on the changed files passed.
- `QUOTED_KEY_VALUE` has no overlapping quantifiers (`\s*:\s*"?` is split by a
  literal colon), like its sibling patterns; no hostile-input case was added.
- The resolution-gate and milestone-gate suites that call the guard
  (`worker/deno/tests/milestone_resolution_gate_test.ts`,
  `worker/deno/tests/milestone_gate_wedge_test.ts` and six others): 149 passed,
  0 failed, on the head before the review fix (not re-run since).
- Before the review fix, `deno task test:unit < /dev/null` (the pre-push gate's
  command) on the branch merged with `origin/main` at `2c303a92d4`: parallel
  pass 38407 passed, 0 failed; serial pass 975 passed, 0 failed. An earlier
  pre-push run on a previous merge exited 1 without naming a test; it did not
  recur.
- Before the review fix, `./quality.sh < /dev/null` on the PR's own commit and
  again on the head merged with `origin/main`, both:
  `Result: PASSED (with skipped
  checks)`. Every stage that ran passed,
  including `deno tests` (2243s), `deno lint`, `deno type check`, `deno fmt`,
  semgrep, gitleaks, markdownlint and mermaid. Two stages were skipped by the
  gate itself, both for tools this host lacks: `config integration` (no
  `.config.json`) and `checkov` (not installed; the CI checkov job is the
  authoritative run).
- Not run on the head with the review fix: the full `./quality.sh` and the full
  `deno task test:unit`; only the ten delivered-fix suites, `deno fmt`,
  `deno lint` and `deno check` on the changed files ran.
