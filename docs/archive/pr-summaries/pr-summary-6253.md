## Summary

Record slash-spelled URL-scoped git config keys for the existing value check, so
a credential helper whose value is absent from its row is refused.

Closes #6253.

## Spec

### Intent and Rationale

- `hostsIn` already read the slash spelling's host correctly but did not record
  its variable. Recording the key lets `strippedConfigKeyProblem` judge its
  value using the existing rule.

### Essential Design Decisions

- Preserve URL authority parsing for slash-spelled keys; record the variable
  immediately after `/.` and the whole key's row span, excluding its value.
- Keep the existing read/remove, explicit-empty and allowed-helper controls. No
  new value-checking rule or production caller is introduced.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@e36cdcabaead — since
  2026-12-27T05:25:52Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue
- Classification: **actionable**. Read commit `e36cdcabaead` through the GitHub
  API and merged PR #6222: its value check supplies the rule this fix reuses; it
  does not track slash-spelled keys. No root `INTENT.md` is present.
- Against unchanged production code at `e36cdcabaead`, the expanded table
  produced 20 failed slash-spelling refusal steps, each returning no finding.
  Original-spelling refusals and both spellings' allowed controls passed.

## Evidence

- Backend scanner change; no visual surface changed.
- Issue #6253: Fleet secret scan does not report a credential helper whose value
  is not shown when the config key is spelled with a slash before `.helper`.
- `worker/deno/tests/fleet_review_secret_scan_test.ts` exercises the real
  `scanSecretExposure`, gate `pass` and `reviewForPost` production paths.

## Test Plan

- PR #6256 review regression: joined shell punctuation after either spelling now
  receives a finding for unread xargs helper values. Added 11 endings per
  spelling and joined-redirection and quoted-semicolon read controls. Against
  the reviewed implementation, 11 slash-spelling steps failed with zero findings
  instead of one; 272 tests and 77 steps passed. After the fix, the scanner
  suite passed: 273 tests and 88 steps, zero failures. Existing assertions
  remain.
- `CONFIG_SLASH_VARIABLE` remains sticky with one variable-length run; its
  expanded boundary excludes path characters. Existing hostile suffix tests
  continue to pass. No new branch or caller was added; `hostsIn` still feeds
  `strippedConfigKeyProblem`, the shared helper-value rule owner.
- Read the deterministic secret-exposure enforcement section of
  `CODING-STANDARDS.md` and clarified joined punctuation there. Searched README,
  operator docs, prompts and scanner comments for the same claim; no additional
  affected copy was found. Applied the clarification to this diff's fixtures:
  unread values refuse and read controls remain silent.

- Review-fix validation: targeted scanner suite passed (273 tests, 88 steps),
  and targeted frozen type checking passed. Full `./quality.sh < /dev/null`
  rerun passed lint, type checking, formatting, security checks and both test
  groups, but failed the unit-test time-budget policy:
  `worker/deno/tests/pr_maintenance_command_5693_test.ts` took 1.91s against its
  1s limit. Config integration and Checkov were skipped. The initial review-fix
  gate caught a missing test argument, corrected before this rerun.
- Review-fix `pr-summary-check --base main` with the issue body and labels
  passed: zero blocked and zero not checked.

The following results record the initial implementation run:

- Expanded `git config helper keys with no value shown on the row stay refused`
  in `worker/deno/tests/fleet_review_secret_scan_test.ts`: both spellings run
  the existing 20 refusal cases and 11 allowed controls, the latter in inline
  and block `run:` forms. All original assertions remain; none of the old
  behaviour is obsolete. Named steps let the complete tables run after a
  failure. Initial implementation base result: 271 tests passed, one failed,
  with 42 passing and 20 failing steps. Initial implementation fixed result: 273
  tests and 62 steps passed, zero failed.
- Added
  `slash-spelled config variables keep their boundaries on hostile suffixes` in
  that file: long valid/invalid variable suffixes, a helper-name look-alike and
  case-insensitive helper refusal. The new sticky matcher starts at the
  authority end and has one variable-length run, with no overlapping
  quantifiers.
- Extended `git config host correction reaches gate and posted review` in that
  file: both spellings keep allowed-host silence and foreign-host findings;
  unread array helper values reach the posted review with the specific
  `git config destination cannot be verified` refusal.
- Existing disallowed-host, ordinary-URL, nested-URL, helper-value and shell
  parsing regressions ran in the same suite. `strippedConfigKeyProblem` remains
  the value-rule owner; the existing `hostsIn` caller supplies both spellings.
- From `worker/deno`,
  `deno task test:unit tests/fleet_review_secret_scan_test.ts` passed. Targeted
  `deno fmt --check`, `deno lint`, frozen `deno check` and root
  `git diff --check` passed.
- `./quality.sh < /dev/null` passed with config integration and Checkov
  explicitly skipped. Tests, lint, type check, formatting, completeness,
  Markdown, Mermaid, Semgrep and gitleaks passed.
- `deno task pr-summary-check --base main --issue-body-file /tmp/6253-issue.md
  --labels top-priority ../../docs/archive/pr-summaries/pr-summary-6253.md`
  passed: zero blocked gates and zero not checked. Acceptance-criteria,
  independent-review and bug-label reproduction gates were not applicable. The
  summary's `markdownlint-cli2` check passed with zero issues.
- Corpus comparison used complete new-file diffs for base and fixed scanners
  against the tracked base/head texts: all 16 workflow files had identical
  results (19 findings each: 15 dotted-file/property ambiguity holds and four
  unreadable-command holds). Reviewed those findings; no finding differences and
  zero introduced false positives. No tracked local action or recognised
  test-start-up files were present. The 1,864 archived summaries and this PR's
  edited test source returned no findings: these are outside the scanner's
  workflow/new-start-up scope, not workflow simulations. In the bounded
  regression table, false negatives fell from 20 to zero; its 44 allowed
  inline/block inputs had zero false positives. Arbitrary-input false negatives
  were not assessed.
- Documentation sweep checked README, operator docs, prompts, scanner comments,
  `CODING-STANDARDS.md`, `SECURITY.md` and `docs/THREAT-MODEL.md`. Related
  rules: deterministic secret-exposure enforcement, URL host interpretation,
  unread input and helper-value handling. No twinned key-tracking implementation
  or overlapping config-key rule was found in the prompts. Updated the existing
  standards description and scanner comments. Applied that wording to this
  diff's examples, test tables and summary: unread values refuse; recognised
  no-value operations and explicit empty values retain their exceptions.

## Merge verification

CI and routine independent fleet review are pending.

## Not checked and remaining risk

The review-fix full gate failed its unrelated unit-test time-budget policy as
recorded above. Config integration and Checkov were skipped. Live downstream
reviews and an exhaustive false-negative audit were not run. Push was not
assigned and was not performed.
