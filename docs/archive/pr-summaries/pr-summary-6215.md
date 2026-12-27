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
- Example identities and dates are illustrative; readers replace them and
  commit their own marker. Tests use a fixed date so examples do not age out.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@e36cdcabaead — since
  2026-12-26T18:35:32Z (issue opened) — 1 overlapping, 0 cited by an owner,
  0 delivered by this issue. Classification: **actionable** after reading
  commit `ccc7509c94aa` and merged PR #6216 through GitHub. That change fixes
  scanner advice and leaves these examples outstanding. `INTENT.md` is absent
  locally and the current `main` contents endpoint returned HTTP 404.

## Evidence

- Documentation and tests only; no UI or production parser change.
- `worker/deno/tests/suppression_doc_examples_test.ts` reads the scoped examples
  and passes them to `findSuppressions` and `isSuppressed` from
  `worker/deno/lib/suppression_comments.ts`. All five checks failed against
  the original documentation with `missing author`; all five pass after the
  correction, with an authorised identity and matching per-line provenance.
- Related grammar descriptions checked: the best-practices, GitHub Actions,
  orphan-deps and supply-chain scan manuals, plus the test-audit and
  best-practices prompts. Their governed forms remain consistent. Applied the
  existing policy to this diff's canonical syntax, four worked examples and
  surrounding explanations: none permits a marker without author or expiry.
- #6215: TEST-AUDIT-SCAN.md and DESIGN-PRINCIPLES.md show a suppression marker
  the parser always rejects.

## Test Plan

- Added only `worker/deno/tests/suppression_doc_examples_test.ts`: three language
  examples, the design example and instantiated canonical syntax. Checks the
  parsed identity and expiry, acceptance for the matching finding, and refusal
  for a different finding ID. No existing tests or assertions changed.
- Targeted `deno task test:unit` run: **120 passed, 0 failed**, covering the new
  file and existing `worker/deno/tests/suppression_comments_test.ts`,
  `worker/deno/tests/suppression_governance_test.ts`,
  `worker/deno/tests/suppression_identity_test.ts`,
  `worker/deno/tests/suppression_fleet_login_test.ts`,
  `worker/deno/tests/scanner_waiver_advice_test.ts` and
  `worker/deno/tests/test_audit_template_test.ts`.
- `deno fmt`, `deno lint` and `deno check` passed for the new test file.
- The initial `timeout 300 ./quality.sh < /dev/null` run timed out (exit 124)
  during the CPU-active unit suite. The retry with a 900-second limit passed:
  `Result: PASSED (with skipped checks)`. The full Deno test stage passed in
  682.2 seconds; Markdown, lint, type, format and security stages passed.
  Config integration and Checkov were skipped by the gate, not passed.
- Final `check-markdownlint` passed (258 files); `pr-summary-check` reported
  zero blocked gates and zero not checked.

## Merge verification

CI and independent PR review remain pending.

Not checked: live scan runs against other repositories; no parser behaviour
changed. Push was not assigned to this executor.
