## Summary

The security-scan suppression example in `DESIGN-PRINCIPLES.md` put its reason
on the next comment line, so the parser rejected the marker with "missing
reason". The example is now one line, the text says all three fields must be on
the marker line, and a test runs the example through the real parser.

Closes #6261.

## Spec

### Intent and Rationale

- A person who copies the example should get a marker that works. The parser
  reads one line, so the documentation was wrong, not the parser.

### Essential Design Decisions

- The parser's rules are unchanged, as the issue asks.
- The whole reason is on the marker line, not only its start. `isSuppressed`
  accepts a marker on the finding's line or the line directly above, so a
  continuation comment would separate the marker from the code.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@94e953473540 — since
  2026-12-27T17:56:57Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The overlapping
  commit (PR #6263) fixes the `best-practice-ignore` examples and adds the test
  file extended here; it leaves this example as it was. The repository has no
  `INTENT.md`.
- The troubleshooting row in `docs/SECURITY-SCAN.md` shows a marker with no
  author or expiry. That is a separate defect, filed as #6269.

## Evidence

- Documentation and one test file only; no UI or production code change.
- Before the documentation fix, the new case failed with
  `missing reason — explain why the finding is being waived` and the other five
  passed. After it, all six pass.
- Related statements checked: the best-practices section of
  `DESIGN-PRINCIPLES.md`, `docs/SECURITY-SCAN.md`,
  `docs/SUPPLY-CHAIN-DETECTION-SCAN.md`, `docs/IDLE-TASK-FRAMEWORK.md` and
  `docs/TROUBLESHOOTING.md`. Only the row filed as #6269 disagrees with the
  parser. The supply-chain example starts its reason on the marker line, so its
  marker is accepted.
- #6215: TEST-AUDIT-SCAN.md and DESIGN-PRINCIPLES.md show a suppression marker
  the parser always rejects.
- #6261: DESIGN-PRINCIPLES.md security-scan suppression example is rejected: its
  reason is on the next line.

## Test Plan

- `worker/deno/tests/suppression_doc_examples_test.ts`: added the
  `DESIGN-PRINCIPLES.md` "Security scans" example. It must parse as valid with
  its author and expiry, suppress `SEC-1234567890ab`, and not suppress a
  different `SEC-` id.
- In the same file, the finding-id prefix is now a parameter of the shared
  check. The five existing cases pass `BP` and keep every assertion they had.
- `./quality.sh` passed on the commit holding both changed files. It skipped the
  config integration and Checkov stages. This summary was added afterwards.

Not checked: a live security scan against a repository carrying the marker.
