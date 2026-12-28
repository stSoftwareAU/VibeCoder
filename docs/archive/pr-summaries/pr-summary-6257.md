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
  ordinary network-target URL semantics. Key recording retains variables ended
  by `$` or `}` as well as the final variable before a value or shell-word
  boundary.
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
  passed: 284 tests and 566 steps. This includes expected corpus verdicts and
  the base comparison.
- `timeout 1100 ./quality.sh < /dev/null` passed with skipped checks in this
  feedback run: config integration and Checkov skipped; all remaining checks
  passed.
- Added user-info equals and expansion cases, path expansions, and helper
  read/remove controls to both the behavioural test and persisted corpus. Kept
  existing joined `.helper$X` and `.helper}` checks. Proxy read/remove silence
  is not asserted: the existing destination parser refuses those rows.
- Latest review regression: five joined-expansion/later-dot refusal steps failed
  against reviewed PR head `c7f9121113cc08091c8ca72de010c3d5e16331a5` (expected
  one finding, received none); corpus verdict and base comparison also failed.
  After correction the targeted command above passed. Added matching `.foo`
  controls; `$`, `}` and both helper/proxy keys are covered.
- Branch outcomes: `worker/deno/tests/fleet_review_secret_scan_test.ts` covers
  user info skipped before boundary scanning, path expansions retained before
  the final variable, joined suffix boundaries including later dots, invalid
  variables, section names, and existing value/read/remove exceptions. The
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

Config integration and Checkov were skipped. No live downstream review or
exhaustive false-negative audit was run. Pushing is assigned to the worker and
was not performed in this feedback run.
