## Summary

Corrected the “Filed finding looks wrong” row in `docs/SECURITY-SCAN.md` to
include `author=<login> expires=<YYYY-MM-DD>` with ASCII equals signs. The
example now matches the page's mandatory fields and `docs/TROUBLESHOOTING.md`.

Closes #6269.

## Spec

### Intent and Rationale

- The abbreviated example omitted fields required by the existing parser.
  Correcting the example preserves suppression parsing and governance.

### Essential Design Decisions

- Only the troubleshooting row changes; the separate #6261 example fix in
  `DESIGN-PRINCIPLES.md` and its existing regression coverage remain intact.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@d69b7e3a374d — since
  2026-12-27T20:50:55Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue
- Classification: **actionable**. Read commits `6338e95689fb` and `da48214e3c53`
  through the GitHub API and their merged PRs, #6282 and #6270. The former
  changes issue recovery; the latter fixes the separate design example. Neither
  corrects this row. There is no tracked `INTENT.md`.

## Evidence

- `worker/deno/lib/suppression_comments.ts`: `AUTHOR_FIELD` and `EXPIRY_FIELD`
  use ASCII equals signs; `rejectionReason` requires author, expiry and reason.
- Checked the page's canonical suppression grammar and operator playbook, the
  security-scan troubleshooting section in `docs/TROUBLESHOOTING.md`, and the
  design example. No additional correction is required within this scope.
- #6269: SECURITY-SCAN.md troubleshooting row shows a suppression marker the
  parser rejects.
- #6261: DESIGN-PRINCIPLES.md security-scan suppression example is rejected: its
  reason is on the next line.
- Documentation only; no UI surface changed.

## Test Plan

- No tests added or modified. Existing behavioural coverage is sufficient; no
  source-text assertion was added for the documentation correction.
- Ran `deno task test:unit` from `worker/deno` for these existing files:
  `worker/deno/tests/suppression_comments_test.ts`,
  `worker/deno/tests/suppression_governance_test.ts`,
  `worker/deno/tests/suppression_identity_test.ts`,
  `worker/deno/tests/suppression_fleet_login_test.ts`,
  `worker/deno/tests/suppression_excluded_logins_test.ts`, and
  `worker/deno/tests/suppression_doc_examples_test.ts`: **102 passed, 0
  failed**. These are unchanged regression tests, expected to pass on base too;
  no new failing-test run is claimed.
- `markdownlint-cli2 docs/SECURITY-SCAN.md`: passed, 259 files checked.
- `git diff --check`: passed.
- `timeout 900 ./quality.sh < /dev/null`: **passed with skipped checks**. Both
  unit-test passes, lint, type check, formatting and Markdown checks passed. An
  initial 180-second bound expired before the suite completed; the completed
  run's Deno test stage took 568.3 seconds.
- Gate skips: config integration (Deno or `.config.json` unavailable, as
  reported by the gate) and Checkov (no pinned local binary or cached image).

Not checked: config integration, Checkov and a live security scan. Push and PR
creation belong to the worker phase.
