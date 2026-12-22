## Summary

Fixed the fleet secret scan so a URL starting inside a preceding URL's matched
authority is visited. Regression findings after allowed package or loopback
authorities now name the second non-package host. Quoted separators in
`echo`/`printf` arguments preserve the print-only exemption; actual command
separators and executable substitutions remain subject to network checks.

Closes #5977.

## Spec

### Intent and Rationale

- The authority match consumed the next scheme, hiding its host. Resuming after
  the matched scheme's `://` fixes the walk without changing the URL pattern.

### Essential Design Decisions

- `hostsIn` retains host parsing, URL order and the `file://` exclusion. Its
  callers remain `scanWorkflowHunk` and `readableTarget`; the latter continues
  to judge a command target by its first URL.
- The per-command target checks and visible `run`/`script` block ownership are
  retained. A print-only fallback uses the shared quote-aware shell reader. The
  existing command-word tokeniser identifies nested executable constructs before
  that fallback can exempt a row; target parsing stays unchanged.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-15T23:43:16Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue
- Classification: **actionable**. Read the three commits and associated PRs
  through GitHub: `b3dfda17582d` adds command-target checks, `2758a5a100c7`
  protects script-block rows, and `40477ea4e9c0` widens URL schemes while
  restarting only after `file://`. None fixes this issue. `INTENT.md` is absent
  from the checkout and its `main` contents endpoint returns HTTP 404. Rechecked
  on 21 December 2026: current GitHub main is still `684ce0443fd4`, and #5977
  has no newer owner instruction.

## Evidence

Backend scanner change; verified through `scanSecretExposure`, without executing
workflow commands or contacting their URL hosts.

- #5977: Fleet secret scan: a URL written directly after another URL's authority
  is never read.
- Required item 1 (pre-PR verifier): reproduced all six reported echo/printf
  cases with quoted `;`, `&&` and `|` at the pre-repair head. Fixed the
  print-only decision in `scanWorkflowHunk`, including command-looking text
  inside quoted arguments. The expanded `hostsIn` walk still finds actual
  adjacent-URL commands, and `readableTarget` still judges the first URL.

## Test Plan

- `worker/deno/tests/fleet_review_secret_scan_test.ts`: added four generated
  adjacent-authority tests (`http`, `https`, `ftp`, `rsync`), each testing
  package, localhost, IPv4 and IPv6 loopback authorities across `;`, `&&` and
  `|`: 48 rejecting cases name `evil.example`, paired with 48 allowed controls.
- Added `adjacent URLs are read inside run and key-shaped script block rows`,
  `adjacent URLs in metadata, comments and print-only rows stay silent`,
  `single URLs keep port, package-host, loopback and file readings`, and
  `a network command still judges its target by the first URL` in that file.
  Existing `file://` adjacency and hostile-input cases also pass.
- Initial URL-walk reproduction used the original tests over the unfixed
  production module from `origin/main@684ce0443fd4`: **177 passed, 7 failed**.
  The four generated adjacency tests and the block-row test saw no finding; the
  first-URL test stopped at the old row-wide refusal; the hostile `wss` case
  returned the old cause. Before the verifier repair, the URL-walk module passed
  **184 tests, 0 failed**.
- Existing expectation changed: `URL_AUTHORITY wss scheme run` still refuses the
  same 50,000-scheme input. Reading the formerly skipped final `wss://` exposes
  its empty authority, so the cause is now `a host could not be read` rather
  than a non-package `wss` host. No assertions or tests were removed.
- Verifier repair: added six generated public-entry-point tests for quoted
  echo/printf separators, testing single and double quotes, bare URLs and
  printed `curl` text, workflow and composite-action paths, and inline and block
  `run` rows. All six tests failed at the pre-repair head and now pass.
- Added `real separators after printing still expose adjacent URL commands`,
  `literal parentheses and substitution text in quoted prints stay silent`, and
  `printing with substitutions still judges the executed commands`. These
  distinguish real separators from quoted text and keep `$()`, backtick and
  process-substitution execution judged. No existing assertions were removed or
  weakened in this verifier repair.
- Final focused scanner suite: **193 passed, 0 failed**.
  `worker/deno/tests/secret_exposure_rules_5863_docs_test.ts`: **6 passed**, for
  **199 passing tests** in total. Targeted `deno fmt --check`, `deno lint` and
  frozen `deno check` passed for the scanner and its test file.
- Markdownlint and `git diff --check` passed after the verifier repair.
- Workflow corpus: scanned all **16 tracked workflow files** as complete
  additions, using the base scanner on `origin/main` contents and the repaired
  scanner on working-head contents, repeated after the verifier repair. Both
  produced the same **4 findings**, with no changed finding: one stored-secret
  read and three fail-closed variable-target refusals. Manual review of the **13
  URL-bearing rows** found **0 new false positives and 0 observed false
  negatives** for this repair; none contains adjacent authorities. The
  regression matrix supplies the positive cases.
- The pre-verifier summary recorded quoted-print false positives as a
  limitation. This repair fixes that finding with durable regressions, rather
  than deferring the newly exposed false positives to #6061.
- Archive Markdown and raw test-source strings are outside the workflow-path
  matcher. Test fixtures were exercised through the scanner suite rather than
  treating those files as workflows.
- Documentation sweep: the matching URL-reader descriptions in
  `CODING-STANDARDS.md` and `.claude/skills/review-fleet-prs/SKILL.md` now agree
  with the helper comment, including `file://`. Checked the overlapping
  command-target, script-row, metadata and printing exemptions. Applied the
  clarification to this diff's examples and summary. Both documents now also
  distinguish separators in quoted print arguments from real command separators
  and commands in substitutions. Security and threat-model text does not
  separately describe this URL walk.
- `deno task check:manifests`: **948 passed, 0 failed, 1 ignored**.
- Before this verifier repair, `timeout 1800 ./quality.sh < /dev/null`: **PASSED
  (with skipped checks)**, including both Deno unit-test passes (557.0 seconds),
  type check, lint, format, Markdown, Mermaid, semgrep and gitleaks checks.
- Skipped by the gate: configuration integration (no local `.config.json`) and
  Checkov (no installed binary or cached container image).
- Before this verifier repair, `deno task pr-summary-check --base main` with the
  issue body and current labels passed: **0 blocked, 0 not checked**.

## Merge verification

- CI, fleet review and the worker's renewed quality gate and verifier are
  pending.

Not checked: live fleet PRs, configuration integration and Checkov.

## Review repair

- `printf -v 'a[$(…)]'` runs a single-quoted substitution, so a `printf` whose
  first argument is or may be an option is no longer print-only. Test:
  `a printf that can assign to a variable is not a print-only row (Issue #5977)`.
- The print-only exemption had also cleared `echo … > /dev/tcp/host/port`, which
  main reports. The interpreter network check is unconditional again. Test:
  `printing into a network device is still a network call (Issue #5977)`.
- Both tests failed before the repair. The scanner and rule-documentation suites
  pass: 201 passed, 0 failed.
