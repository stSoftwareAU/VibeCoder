## Summary

Thirteen worked suppression examples in five scan docs left the marker too far
above the code it is meant to waive, so a copied example parsed as valid but
suppressed nothing in a scan that compares line numbers. Each marker is now one
line, directly above the flagged code, and a test checks every one of them
against that line.

Closes #6272

## Spec

### Intent and Rationale

- `isSuppressed` honours a marker on the finding's own line or the line directly
  above. The docs were wrong, not the parser, so only the docs change.

### Essential Design Decisions

- The whole reason stays on the marker line, as `docs/TEST-AUDIT-SCAN.md` does,
  even though those lines are long. A continuation comment would push the marker
  away from the code again.
- The Python example in `docs/BEST-PRACTICES-SCAN.md` needed a move as well as a
  join. It waives a broad `except`, so its marker now sits directly above
  `except Exception:` instead of above `try:`.
- Two other wrapped examples are left as they are, because the issue does not
  list them and neither shows a flagged line. `docs/BASH-SYNTAX-AUDIT-SCAN.md`
  waives a repository-level gate finding, and `bash_syntax_audit_template.ts`
  collects those ids without comparing lines. `docs/DOCUMENTATION-AUDIT-SCAN.md`
  uses an HTML comment, which the shared parser does not read; that scan's
  prompt applies it.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@c832cf70ee1e — since
  2026-12-27T21:58:20Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. PR #6291 changed only
  the tag-only push wording in `docs/GITHUB-ACTIONS-AUDIT-SCAN.md`. PR #6270
  added the security-scan case to the test file extended here. Neither touched
  these examples. The repository has no `INTENT.md`.

## Evidence

- Documentation and one test file only; no UI or production code change.
- Before the docs were fixed, the 13 new tests failed on
  `isSuppressed(id, records, flaggedLine)` (actual `false`, expected `true`) and
  the six existing tests passed. After the fix all 19 pass.
- Issue numbers added:
  `#6272: Scan docs show two-line suppression examples that
  leave the marker too far above the flagged line`.

## Test Plan

- `worker/deno/tests/suppression_doc_examples_test.ts`: added
  `documented suppression reaches its flagged line`, one test per example. It
  finds the flagged line in the documented block, then asserts that the marker
  is valid, suppresses its own id on that line, and does not suppress a
  different id there. It also fails when a section gains another example in a
  language already covered without a matching case.
- The six existing tests keep every assertion and gain one on the parsed id.
  Their shared check now takes the full finding id, and binds the author through
  `commitAuthors` rather than `lineAuthors`, because a marker is no longer
  always on line 1.
- `./quality.sh` passed on the final docs and test files. It skipped the config
  integration and Checkov stages.

Not checked: a live scan of a repository carrying one of these markers.
