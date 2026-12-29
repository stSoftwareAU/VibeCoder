## Summary

Record the complete word-delimited URL-scoped config key independently of host
parsing, so path-scoped helpers with unread values reach the existing refusal.

Closes #6257.

## Spec

### Intent and Rationale

- `hostsIn` previously recorded authority-suffixed and immediate-slash variables
  but missed variables after owner or repository paths. Reuse
  `strippedConfigKeyProblem` rather than introduce another value rule.

### Essential Design Decisions

- Preserve authority parsing, user-info equals handling, section recognition and
  ordinary network-target URL semantics. Key recording retains the final
  variable before a value or shell-word boundary, and the first key of each
  variable ended by `$` or `}`.
- Keep the scan linear on hostile rows. A later expansion-ended key of the same
  variable has the same verdict as the first, so it is skipped. The section
  check is made only on prefixes of at most `MAX_HOST_LITERAL` characters,
  since no allowed host is longer. `scanSecretExposure` takes an optional work
  meter so a test can count this work.
- Retain read/remove, explicit-empty and readable-helper exceptions. The
  existing corpus harness and base comparison remain unchanged.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@34ae778b1ab2 — since
  2026-12-27T08:13:33Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue
- Classification: **actionable**. Read commits `34ae778b1ab2`, `f40befc87c8f`
  and `5b5b8a7c4cd0` through the API and their merged PRs #6302, #6288 and
  #6256. Preserve the newer corpus comparison requirement. Root `INTENT.md` is
  absent locally and the GitHub contents endpoint returns HTTP 404.
- The expanded regression ran against unchanged production code at
  `34ae778b1ab2`: 282 tests and 288 steps passed; two tests and 264 steps
  failed. Path-scoped refusal steps returned no finding. No fake was changed.

## Evidence

- Backend scanner only; no visual surface changed.
- #6257: Fleet secret scan does not check the value of a credential helper key
  whose URL has a path.
- `worker/deno/tests/fleet_review_secret_scan_test.ts` drives
  `scanSecretExposure`, the gate and posted review. The existing
  `worker/deno/tests/fleet_review_secret_scan_corpus_test.ts` exercises the
  expanded fixture and base comparison.

## Test Plan

- Expanded `git config helper keys with no value shown on the row stay refused`
  across credential/http prefixes and owner/repository paths, including quoted
  xargs keys, multiline rows, arrays and joined shell punctuation. Kept all
  existing assertions and read/remove, empty-value and allowed-helper controls.
- Extended `git config host correction reaches gate and posted review` with
  owner/repository paths; allowed-host silence, foreign-host findings and
  unread-helper refusal reach posted output. Extended the hostile-suffix test
  with a long path and invalid variable suffix. No expectation was weakened.
- Review regression: all nine new user-info/path-expansion refusal steps failed
  against PR head `aed083e6f4844a75696d24f0b5a1444f6fa359b9` before the
  correction (expected one finding, received none). This was a regression run
  against the reviewed PR head, not a new base-branch red run.
- From `worker/deno`,
  `deno task test:unit
  tests/fleet_review_secret_scan_test.ts
  tests/fleet_review_secret_scan_corpus_test.ts`
  passed: 285 tests and 566 steps. This includes expected corpus verdicts and
  the base comparison. The parallel-unsafe manifest, parallel-safety cap and
  secret env-row advice tests also passed.
- `deno fmt --check`, `deno lint` and `deno check` passed on the changed
  TypeScript files. The full `./quality.sh` gate was not rerun after the
  linear-scan correction.
- Added user-info equals and expansion cases, path expansions, and helper
  read/remove controls to both the behavioural test and persisted corpus. Kept
  existing joined `.helper$X` and `.helper}` checks. Proxy read/remove silence
  is not asserted: the existing destination parser refuses those rows.
- Latest review regression: five joined-expansion/later-dot refusal steps failed
  against reviewed PR head `c7f9121113cc08091c8ca72de010c3d5e16331a5` (expected
  one finding, received none); corpus verdict and base comparison also failed.
  After correction those steps and both corpus checks passed. Added matching
  `.foo` controls; `$`, `}` and both helper/proxy keys are covered.
- Linear-scan review: added `git config key scan does linear work on repeated
  expansions`, which counts work at 500 and 2,000 repeats of one variable,
  distinct variables, and `.helper$` after long blanks. It fails with either the
  length cap or the repeated-key skip removed. Timed locally, `.helper$` after
  long blanks took 42 s on a 320,000-character row at reviewed head
  `946b0187b47363108907537fb74698465f5e4338` and 43 ms after correction. A
  comparison of 100,000 generated rows gave identical findings before and after.
- Branch outcomes: `worker/deno/tests/fleet_review_secret_scan_test.ts` covers
  user info skipped before boundary scanning, path expansions retained before
  the final variable, joined suffix boundaries including later dots, invalid
  variables, section names, existing value/read/remove exceptions, and bounded
  work on repeated expansions. The
  corpus comparison protects the same scanner through differential workflow
  probes.
- Documentation sweep checked the scanner comments, standards' deterministic
  enforcement section, README, operator docs, prompts, SECURITY.md and threat
  model. Related rules checked: URL interpretation, helper-value exceptions,
  unread-input refusal and bypass corpus. No second key-tracking implementation
  was found. Applied the clarified description to this diff's examples and
  controls: path-scoped unread helpers refuse; recognised exceptions stay
  silent.

## Merge verification

CI and routine fleet review are pending.

## Not checked and remaining risk

The full local gate was not rerun after the linear-scan correction. No live
downstream review or exhaustive false-negative audit was run. Path segments
holding a GitHub expression or a quoted part remain unchecked; that is tracked
in #6305.
