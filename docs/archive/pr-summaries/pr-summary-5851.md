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
name (`"SAFETY_CAP": 30840`) is now such a match when the fix's removed line
comes from a file that is not recorded data, so a stale golden file is still
caught then; a key on a removed line of a recorded-data file names no fix.

Closes #5851.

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
  the fix's removed line bound it to (now including a quoted JSON key, taken
  only from a removed line of a non-data file, even when the key and its value
  are wrapped onto separate lines, whether both changed or only the value did).
  A wrapped key counts only when the binding ends on the added value itself and
  its key sits on the value's line or the result's immediately preceding
  non-blank line, read from the unchanged lines around the hunk when it did not
  change. A comment line carries no key, and an equal value bound to the fix's
  name elsewhere in the hunk or its context window never names the added value,
  so `interval: 5000` added under an unchanged `timeout: 5000` is not refused.
- Quoted-key rule that ships: a quoted JSON key names a fix only when it comes
  from a removed line of a non-recorded-data file (`"TIMEOUT_MS": 5000` in a
  `.json` file is caught when the base changed `TIMEOUT_MS = 5000` in
  `src/timeouts.ts`). A key on a removed line of a recorded-data file is a field
  name the fix does not own, so `"volume"`, `"quantity"` or `"open"` in a
  recording the base re-recorded names nothing. Trees the base passes that are
  now refused: (1) a quoted key matching a binding in the fix's source line (the
  `TIMEOUT_MS` case, which refuses a `.json` recorded-data tree); no other
  recorded-data tree is newly refused. (2) A wrapped binding in any file type:
  the wrapped read (`wrappedIdentifiersOf`) is not limited to JSON, so
  `export const TIMEOUT_MS =` above `5000;` in a TypeScript file, or `timeout:`
  above `5000` in YAML, is refused for a non-distinctive value when the base
  changed that name's binding in another file. The base passed both.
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
    D -->|no| C{Restates a removed line, or binds the value to the fix's name on its own line or with the key on the line above it?}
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
  `restores-obsolete-value` finding, read with the result's line above the
  value. Red before the fix (`clear`, which the guard returned for the wrapped
  golden).
- `the resolution gate fails a tree whose JSON golden wraps the fix's name and the obsolete value (Issue #5851)`
  — the same history through `withDeliveredFixGuard`: `failed`. Red before the
  fix (`passed`). The recorded-data tests above stay `clear`/`passed`.
- `a wrapped JSON golden whose unchanged key gets only the obsolete value is still regressed (Issue #5851)`
  — review fix: the golden is already in the common ancestor as
  `"SAFETY_CAP":\n    0`, and the milestone changes only the value to `30840`,
  so the diff hunk (`--unified=0`) holds no key. The guard reads a second diff
  with three lines of context for the files whose added lines carry an obsolete
  value, and finds the key there: `restores-obsolete-value`, value `30840`. Red
  with the context read removed (`passed` from the gate).
- `the resolution gate fails a tree whose unchanged JSON key gets only the obsolete value (Issue #5851)`
  — the same history through `withDeliveredFixGuard`: `failed`. Red without the
  context read.
- `a value changed under an unrelated unchanged JSON key is not regressed (Issue #5851)`
  — control: `"volume":\n    30840` replacing `0` is not the fix's name, so the
  gate `passed`. The recorded JSON/CSV controls above stay `clear`/`passed`.
- Look-alike controls (review fix), each run through `checkDeliveredFixes`
  (`clear`) and `withDeliveredFixGuard` (`passed`): an added `interval: 5000`
  beside an unchanged `timeout: 5000` in a YAML file when the base changed
  `timeout` in another file; the same in TypeScript (`POLL_MS` beside an
  unchanged `TIMEOUT_MS`); the unchanged binding seven lines away in one merged
  context window; a recorded `"6. volume": "30840"` added beside an unchanged
  `"SAFETY_CAP": 30840` in a `.json` file; and a comment naming the old binding
  above `export const POLL_MS = 5000;`. All five were red on the previous head
  (`regressed`/`failed`); the wrapped-key regressions above stay
  `regressed`/`failed`.
- `a TypeScript binding of the fix's name wrapped above the obsolete value is regressed (Issue #5851 review)`
  and
  `a YAML binding of the fix's name wrapped above the obsolete value is regressed (Issue #5851 review)`
  (PR #5868 verifier finding): each run through `checkDeliveredFixes`
  (`regressed`, value `5000`) and `withDeliveredFixGuard` (`failed`), pinning
  the wrapped-binding refusal outside JSON that the docs now name.
- The unchanged test
  `a clean merge restoring the obsolete value through another file is regressed`
  keeps a distinctive value in a source file reported.
- `deno test -A` over the ten delivered-fix suites
  (`worker/deno/tests/*delivered_fix*_5691_test.ts`) and the resolution-gate and
  milestone-gate suites (`milestone_resolution_gate_test.ts`,
  `milestone_gate_wedge_test.ts`): 247 passed, 0 failed on this head.
  `deno fmt`, `deno lint` and `deno check` on the changed files passed.
- `QUOTED_KEY_VALUE` has no overlapping quantifiers (`\s*:\s*"?` is split by a
  literal colon), like its sibling patterns; no hostile-input case was added.
- Not run on this head: the full `./quality.sh` and the full
  `deno task test:unit` (earlier passes on the pre-review heads do not describe
  this one); CI runs them on the pushed head.

PR #5868 review fix (quoted keys harvested from recordings), also in
`worker/deno/tests/delivered_fix_guard_5691_test.ts`, each run through the guard
and the resolution gate wrapper (`assertLookAlikeClear`); the first three were
red before the fix (`regressed`/`failed`) and are `clear`/`passed` now:

- `a recording row sharing an identifier key and short value with a re-recorded row in another .jsonl is clear (Issue #5851 review)`
- `a new .json fixture sharing a quoted key and short value with a changed line in another .json fixture is clear (Issue #5851 review)`
- `a decimal recording value sharing an identifier key with a re-recorded line in another .json is clear (Issue #5851 review)`
- `a quoted key naming the fix's source binding is still regressed in a .json file (Issue #5851 review)`
  — positive control, green before and after.
