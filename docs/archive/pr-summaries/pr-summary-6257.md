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
  ordinary network-target URL semantics. Key recording uses the final variable
  before a value or shell-word boundary.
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
- From `worker/deno`,
  `deno task test:unit
  tests/fleet_review_secret_scan_test.ts
  tests/fleet_review_secret_scan_corpus_test.ts`
  passed: 284 tests and 552 steps. Targeted Deno formatting, lint and frozen
  type checks passed, as did `git diff --check`. The runner reported an existing
  hostile subshell case at 1.23s as slow; the targeted command exited
  successfully.
- `timeout 900 ./quality.sh < /dev/null` passed with skipped checks: full tests,
  lint, type check, formatting, completeness, Markdown, Mermaid, Semgrep,
  gitleaks and the registered guard checks passed. Config integration and
  Checkov were explicitly skipped.
- `deno task pr-summary-check --base main` with the saved issue body and
  `work-on` label passed: zero blocked and zero not checked. The issue has no
  acceptance-criteria heading or bug label; review and reproduction blocks were
  not applicable.
- Enabled the two existing issue corpus cases and added 40 path-scoped hostile
  and control rows. Using the existing harness against base `34ae778b1ab2`, 107
  expected-verdict rows had 10 false negatives on base and zero at head; both
  had zero false positives. Across 1,768 differential probes there were zero
  unexempted loosenings.
- Scanned complete-file diffs for base/head texts with both scanners: 17 tracked
  workflows retained 19 findings each, with no verdict changes. Those are 15
  existing dotted-file/property ambiguity holds and four unread-command holds;
  zero introduced false positives. No path-helper false negatives remained in
  the labelled corpus; arbitrary workflow false negatives were not assessed. The
  1,873 archived summaries and edited test source had no findings; these paths
  are outside workflow/start-up scope, rather than workflow simulations.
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

Config integration and Checkov were skipped by the full gate. No live downstream
review or exhaustive false-negative audit was run. Pushing was assigned to a
later phase and was not performed.
