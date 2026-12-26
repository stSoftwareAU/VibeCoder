## Summary

Five workflow scanners ended their suggested fix by offering
`# best-practice-ignore: <id> — <reason>`, a marker the suppression parser
always rejects. A worker run could follow that advice and leave the finding in
place. All eight passages now carry one shared sentence, `humanWaiverAdvice` in
`worker/deno/lib/suppression_comments.ts`: the worker cannot waive the finding,
and a human must commit the marker with `author=`, `expires=` and a reason, or
the scanner needs fixing. The parser's rules are unchanged.

Closes #6210

## Spec

### Intent and Rationale

- The advice contradicted the parser in the same codebase, so the sentence now
  lives beside the parser and every scanner calls it.
- The issue allowed either removing the waiver sentence or stating the truth.
  The second was used throughout, because the persist-credentials check has a
  real false positive with no other remedy.

### Essential Design Decisions

- `humanWaiverAdvice` owns the marker form and the "worker cannot waive"
  statement. Each scanner supplies only the condition and where the marker goes.
- The persist-credentials and artefact advice still says each step is handled on
  its own; "suppressed" became "waived" to match the new sentence.
- No check, rule or finding id changed, so dedup against open issues is
  unaffected. Issues already filed keep their old text.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@71ba48d19262 — since
  2026-12-26T11:34:38Z (issue opened). The worker's check was unverified, so it
  was repeated with `gh api …/commits?path=` for the five scanners,
  `suppression_comments.ts`, `failure_diagnosis.ts` and `INTENT.md`: no commits
  since 2026-12-26T00:00Z. Classification: **actionable**.
- `docs/TEST-AUDIT-SCAN.md` and `DESIGN-PRINCIPLES.md` also show a marker with
  no author or expiry. That predates this change and is outside this issue;
  filed as #6215.

## Evidence

Backend text change only; no UI.

- `worker/deno/tests/scanner_waiver_advice_test.ts` takes the marker out of each
  scanner's own suggested fix, fills in the placeholders, inserts it above the
  cited line and scans again.
- With the scanners and parser restored from `origin/main`, all 8 cases failed.
  The first failure shown was `a human's marker should waive the finding`: the
  finding was still returned.
- With this change, all 8 pass.

Issue numbers cited:

- #6210: Workflow scanners' suggested fix offers a waiver marker the suppression
  parser always rejects
- #6215: TEST-AUDIT-SCAN.md and DESIGN-PRINCIPLES.md show a suppression marker
  the parser always rejects

## Test Plan

- Added `worker/deno/tests/scanner_waiver_advice_test.ts`, one case per advice
  passage: secret exfiltration (normal and unparsed YAML), artefact upload, CI
  install pin (npm, registry cargo, git cargo), persist-credentials and
  deploy-secret environment. Each case asserts:
  - a human's marker, blamed on that human, waives the finding;
  - a marker signed with the worker's login does not;
  - a marker naming a human but blamed on the worker does not;
  - the advice says the worker cannot waive the finding.
- No existing test was edited. The five scanners' own tests,
  `worker/deno/tests/workflow_scan_common_test.ts` and
  `worker/deno/tests/suppression_comments_test.ts` pass with the new file: 268
  passed, 0 failed.
- `deno fmt`, `deno lint` and `deno check` pass on the changed files.
- `./quality.sh` passed on the code in this PR, with two checks skipped by the
  gate itself: config integration and checkov.
