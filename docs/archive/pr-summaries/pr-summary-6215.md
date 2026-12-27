## Summary

Corrected the test-audit canonical suppression syntax, its three language
examples and the design guide's `unwrap()` example to include ASCII `author=`,
`expires=` and a reason. Aligned the surrounding best-practices and test-audit
descriptions with the existing governance policy. Closes #6215.

## Spec

### Intent and Rationale

- Copying the old examples produced rejected markers. The documentation now
  describes the form the existing parser accepts.

### Essential Design Decisions

- Preserve the parser's rules. Keep the complete trailer on the marker line;
  require an authorised human, matching commit identity and a valid expiry.
- Example identities and dates are illustrative; readers replace them and commit
  their own marker. Tests use a fixed date so examples do not age out.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@5b5b8a7c4cd0 — since
  2026-12-26T18:35:32Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The overlapping
  commit `ccc7509c94aa` (PR #6216) fixes the text the workflow scanners file and
  leaves these examples outstanding. The repository has no `INTENT.md`.
- An earlier run stopped at the pre-push gate on one failure in
  `worker/deno/tests/base_refresh_production_paths_4943_test.ts`, which this
  change does not touch. It passed in all 12 later runs on the merged head. The
  cause is not diagnosed; it is filed as #6262.

## Evidence

- Documentation and tests only; no UI or production parser change.
- `worker/deno/tests/suppression_doc_examples_test.ts` reads the scoped examples
  and passes them to `findSuppressions` and `isSuppressed` from
  `worker/deno/lib/suppression_comments.ts`. All five checks failed against the
  original documentation with `missing author`; all five pass after the
  correction, with an authorised identity and matching per-line provenance.
- Related grammar descriptions checked: the best-practices, GitHub Actions,
  orphan-deps and supply-chain scan manuals, plus the test-audit and
  best-practices prompts. Their governed forms remain consistent. Applied the
  existing policy to this diff's canonical syntax, four worked examples and
  surrounding explanations: none permits a marker without author or expiry.
- The security-scan example in `DESIGN-PRINCIPLES.md` is also rejected, for a
  different reason (its reason text is on the next line). It is outside this
  issue and filed as #6261.
- #6215: TEST-AUDIT-SCAN.md and DESIGN-PRINCIPLES.md show a suppression marker
  the parser always rejects.

## Test Plan

- Added only `worker/deno/tests/suppression_doc_examples_test.ts`: three
  language examples, the design example and instantiated canonical syntax.
  Checks the parsed identity and expiry, acceptance for the matching finding,
  and refusal for a different finding ID. No existing tests or assertions
  changed.
- Red then green: with the two docs restored from `main`, all five new tests
  fail with `missing author`; at the head all five pass.
- 294 test files that name the edited docs, the suppression parser, the Markdown
  helper or the PR-summary archive: 3,434 passed, 0 failed, 2 ignored.
- Whole serial unit pass (`deno task test:unit --serial-only`): 1,018 passed, 0
  failed, 2 ignored.
- Whole-worker `deno lint`, `deno fmt --check` and `deno task check` passed.
- The full gate did not complete on this head. `./quality.sh` reached its
  1,700-second limit in the Deno stage. Every stage reported before that passed
  (Markdown, Mermaid, semgrep and gitleaks among them), except config
  integration and Checkov, which the gate skipped. A separate parallel unit pass
  reached its 800-second limit after about 23,000 tests with no failure shown.
  The remaining budget could not cover another attempt.

<!-- vibe-quality-gate-skipped required="1700s" remaining="1511s" -->

## Merge verification

CI and independent PR review are pending.

Not checked: a complete gate run on this head, and live scans against other
repositories. No parser behaviour changed.
