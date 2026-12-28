## Summary

Add a checked-in bypass corpus for the fleet secret scan and a test that
compares the base branch's scanner with the branch's, so a row the base blocks
and the branch passes fails before a PR is raised, not in review.

Closes #6278.

## Spec

### Intent and Rationale

- Ten scanner bypasses in two weeks were found only by the reviewer running
  main's and the branch's scanner on hostile rows. The test does the same
  comparison on every change to the scanner or anything it imports.

### Essential Design Decisions

- The comparison runs both scanners over every corpus row (base corpus rows
  too) and nine fixed textual variants of each in both `run:` layouts. A
  variant needs no expected verdict: base blocks and branch passes is a
  loosening whatever the variant means.
- The only exemption is a row the branch adds with `"expect": "pass"` (id and
  rows new to the corpus). Its rows as written are always exempt; its
  variants never displace a probe another compared row produces. A reviewed
  false-positive fix can land, a block row cannot be flipped to pass, and the
  base's controls stay compared.
- The base `worker/deno` tree is extracted with `git archive` and its scanner
  runs in a child Deno process (`tests/support/secret_scan_base_runner.ts`),
  so the module graphs never mix. Keeping the computed `import()` out of the
  test file stops the pre-push gate from selecting this test on every `.ts`
  change.
- CI's test shards are shallow, so they skip the comparison. The `validate`
  job, which has full history, runs it against the PR's base.

### Undiscoverable Facts

- Issue #6257 (path-scoped credential helper keys) is still open on main. Its
  two rows are in the corpus with `openIssue: 6257`. The test fails once they
  are blocked, so the fix's PR must drop that field.

## Evidence

- Backend test change; no visual surface.
- Read `CODING-STANDARDS.md` "Deterministic enforcement" (the scanner's
  manual) and added its "Bypass corpus" paragraph. The scanner's module comment
  now points to the corpus.
- With `lib/fleet_review_secret_scan.ts` from `e36cdcaba` (before the #6256
  fix) as the branch scanner and main as the base, the corpus test failed on
  the five #6253/#6256 rows and the comparison listed their loosened probes.
- On main's scanner, all probes of the blocked rows (excluding the
  open-issue rows) are blocked, so the variants currently show no new bypass.

## Test Plan

- New `worker/deno/tests/fleet_review_secret_scan_corpus_test.ts`: corpus rows
  carry no credential (`redactSecrets` leaves them unchanged); every row gets
  its expected verdict; malformed rows are refused; loosening, exemption,
  flipped, dropped-row, base-control and hidden-block-row rules; the real base-versus-branch comparison
  (about 0.7 s).
- `deno fmt --check`, `deno lint` and `deno check` on the new files passed.
- The comparison was run with `SECRET_SCAN_BASE_REF=origin/main` (the CI
  step's form) and with `GITHUB_ACTIONS=true` and no base (ignored, as in the
  shards).

- Review fix (PR #6288 review 1): controls already on the base are now
  compared, and a new pass row's variant can no longer hide a base block row.
  Two tests cover these cases. Added the 9 review rows that were missing: the
  double-quoted helper control, the continued plain `run:` value and seven
  endings joined to the slash key. Against the pre-#6256 scanner, the corpus
  test fails on 12 rows. Review 2: a new pass row whose rows equal a compared
  row's variant (a false-positive fix for that variant) is now exempt; a test
  covers it. On main, 834 of the 1,048 probes are blocked, and
  all 12 tests pass.

## Merge verification

CI and review are pending.

## Not checked and remaining risk

The full `quality.sh` gate was not run; related suites were run as listed in
the PR.
