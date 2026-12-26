## Summary

Preserve plain-text `Part of #N` when a summary has no parsed closure entries,
so body refresh does not add a closing reference that reverses that decision.
The summary check uses the same exception. Existing closing phrases, all-met
entries, unmet-criteria notes, markers and cross-repository handling retain
their contracts. Updated the issue and feedback prompts and babysitter manual.

Closes #6218

## Spec

### Intent and Rationale

- Body assembly and the babysitter must agree for a Part-of-only summary.
- Reuse the closure parser, Markdown code masking and Part-of extractor rather
  than introduce another reference pattern.

### Essential Design Decisions

- `hasCriteriaLessPartOf` owns the no-entry exception shared by the assembler
  and summary check. It skips insertion, preserving existing closing phrases.
- Unmet work must still be recorded as partial or missing entries. All-met
  entries permit closure despite stale Part-of text; Refs alone is insufficient.
- The summary gate retains its conservative detection of negated, wrapped, colon
  and URL closing phrases. Cross-repository insertion remains bypassed.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@cfa0d730a6bb — since
  2026-12-26T19:49:26Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable. The API main head and
  local base both matched that reviewed commit; no root INTENT.md exists.
- Graft tools were not exposed in this session; targeted reads were used.

## Evidence

Backend text assembly only; no visual surface changed.

- #6218: PR body assembler appends `Closes #N` to a summary that says only
  `Part of #N`, undoing the repair the babysitter guard and the merged-PR
  closers honour (VibeCoder#5119 and a private fleet PR).
- Observed red against unchanged main production code: 92 passed, 8 failed in
  the two changed test files. The assembler produced a real closing reference;
  the summary gate rejected the newly allowed case. No test doubles changed.
- Initial green targeted run: 278 passed, 0 failed across the six files below.

```mermaid
flowchart TD
    S[Summary] --> U{Partial or missing entries?}
    U -->|yes| N[Withhold close and name unmet work]
    U -->|no| P{No entries and prose Part of?}
    P -->|yes| K[Keep existing references]
    P -->|no| A[Existing reference insertion]
```

## Test Plan

- `worker/deno/tests/pr_body_sync_test.ts`: added criteria-less Part-of table,
  partial/missing controls, assembler/babysitter parity and actual sync repair.
  Covers wrapped prose, code examples, another issue, Refs, unnamed issue,
  explicit close and all-met entries. Marker assertions protect the new path.
- Verifier item 1: replaced the new sync regression's call-count and captured
  request assertions with a stateful fake GitHub boundary. Edits update its
  stored PR body, and views read that body. The test asserts the resulting body
  retains `Part of #42`, has no closing reference and passes the babysitter
  guard without adding closure. Production code is unchanged by this correction.
  Re-ran `pr_body_sync_test.ts` and `babysitter_pr_body_guard_test.ts`: 129
  passed, 0 failed. Deno formatting and lint checks passed for the changed test
  file.
- `worker/deno/tests/pr_summary_check_test.ts`: changed the obsolete Part-only,
  wrapped Part-of and code-only close expectations to pass as required by #6218:
  "do not append Closes #N when the summary has no closure entries". Removed
  obsolete append-message assertions. Added an all-met refusal; existing Refs,
  negated, wrapped close, colon and URL refusals remain. Code-example and
  other-issue cases still assert no spurious closing phrase; the long-whitespace
  case now passes without naming a closing phrase.
- Existing regressions also passed in
  `worker/deno/tests/babysitter_pr_body_guard_test.ts`,
  `worker/deno/tests/issue_prompt_criteria_less_closure_4477_test.ts` and
  `worker/deno/tests/missing_criterion_close_guard_3177_test.ts`.
- `worker/deno/tests/prompt_builder_test.ts`: updated two obsolete wording
  assertions for the no-entry exception and explicit unmet-work recording.
  Partial/missing handling and obsolete missing-only wording checks remain.
- Corpus comparison: both matchers read all numbered archive summaries (1,731 on
  main and 1,732 at head, including this summary). On each corpus, base blocked
  8 and head blocked 4. Inspected all eight hits: four intended false positives
  removed (2662, 3896, 4540, 5847); the negated-close and three Refs hits
  remain. Head false positives: 0 observed; false negatives: 0 observed. The
  assembler and summary-check test files were also scanned at base and head,
  with no matcher-result delta; their executable fixtures were verified by the
  targeted run.
- Related rules checked: issue closure and acceptance-criteria closure,
  feedback's stopping-closure rule, babysitter steps and source comments, and
  completion's draft-continuation comment. Applied the updated rule to this diff
  and its restatements: no contradictions found. The closing claim here has no
  unmet work. The shared validator reaches completion and the local summary CLI
  without changing their input preparation.

- Before the verifier correction, `./quality.sh < /dev/null` passed with skipped
  checks. Deno tests, lint, type check, formatting, Markdown, Mermaid, SAST and
  secret scanning passed. The first gate found the obsolete prompt wording
  assertion noted above; it was corrected before this passing run.
- `deno task pr-summary-check --base main` with the issue body and labels:
  passed, zero blocked and zero unchecked gates.

## Remaining checks and risks

The full quality gate was not re-run for the verifier correction; the worker
will re-run it. The earlier gate skipped config integration (configuration
unavailable) and Checkov (scanner/runtime unavailable); its test report includes
ignored tests. No live GitHub body was edited or merged. Push is not assigned to
this pass.
