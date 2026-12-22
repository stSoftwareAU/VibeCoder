# PR Summary — Issue #5975

## Summary

The fleet secret scan now reads unquoted shell assignment values and literal
positional hosts passed to unlisted programs. Assignment and shell-argument
findings identify their source without assuming the value was quoted. The
literal reader preserves quoted and escaped delimiters, so text inside a whole
value is not mistaken for a separate command or a truncated host.

Closes #5975.

## Spec

### Intent and Rationale

- Prefix assignments were discarded before their values were checked, and
  positional arguments depended on the program being listed. Both paths now
  reuse `hostOfLiteral`, rather than extending the program list or duplicating
  host classification.

### Essential Design Decisions

- Fail closed on ambiguous dotted arguments, including `MyApp.Tests`,
  `Invalidation.Id` and bare `mod.ts`. The existing file-extension list stays
  authoritative; `.ts` and `.md` remain host-shaped. Three-component versions
  such as `1.2.3`, recognised extensions, package hosts and loopback retain
  their existing treatment.
- Shell quoting is decoded before checking the whole assignment or argument.
  Quoted and escaped delimiters stay inside that value; actual separators and
  command substitutions still expose separate commands. This boundary handling
  applies to the new literal reader; existing network and secret-command callers
  retain their segment walk. Comparisons, module specifiers, metadata and
  echo-only rows retain their exclusions. Known non-target option values,
  redirections and trailing comments are excluded; a separate word after an
  unknown option is positional, while its attached value is outside this
  positional rule.
- Existing URL, host-only and per-command target verdicts retain their guards.
  The new checks only add findings. Closed GitHub expressions are opaque to the
  new shell reads; the existing quoted call-argument and URL checks still apply.
  Unclosed expressions and exhausted command-read budgets fail closed.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@684ce0443fd4 — since
  2026-12-15T23:13:19Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue Classification: **actionable**. Read the listed
  commits through the GitHub API and their PRs: `b3dfda17582d` adds per-command
  target checks, `2758a5a100c7` preserves visible run/script block contents, and
  `40477ea4e9c0` reads quoted literals. None delivers the missing unquoted
  assignment or positional-host policy. No root `INTENT.md` is tracked.
- Graft tools were unavailable; inspection used targeted repository reads.
- The archived worker log confirms the earlier pre-push unit command exited 1,
  but retains only the beginning of its output, without a failing test. Its
  recovery turn timed out after 600 seconds without identifying one. The
  checkpoint's full quality gate unit passes succeeded. The earlier failure is
  not reproduced or attributed. The verifier's later quoted-delimiter regression
  was reproduced and fixed in the scanner and its tests.

## Evidence

This is a backend scanner change; no UI surface changed.

```mermaid
flowchart LR
    R[Added shell or script row] --> S[Existing shell parsers]
    S --> A[Prefix assignment values]
    S --> P[Literal positional arguments]
    A --> H[hostOfLiteral]
    P --> H
    H -- disallowed host --> F[Finding]
```

- Rule owner: `hostOfLiteral` in `worker/deno/lib/fleet_review_secret_scan.ts`.
  Both `hostLiteralsIn` and the new `shellLiteralProblem` use it.
  `shellCommandsIn` collects assignment values before discarding prefixes; its
  literal-reading path uses `literalSegmentBreaks` to preserve quotes and
  escapes while locating command boundaries. Existing callers keep their
  previous splitting behaviour. `commandWords` reads a complete quoted word;
  `targetsOf` retains the existing option-value exclusions.
- Updated matching descriptions in `CODING-STANDARDS.md`, scanner comments and
  `.claude/skills/review-fleet-prs/SKILL.md`. Checked the overlapping
  network-target, assignment, comparison, module-specifier, block-owner and echo
  rules. No prompt restates this scanner's literal-reading rule. Applied the
  rule to this diff's descriptions, examples, fixtures and this summary: no
  contradictory restatement found. No workflow/action file changes.
- Provenance: #5975 — Fleet secret scan: a host written without quotes, or
  passed as a bare argument to an unlisted program, is not read.

## Test Plan

- `worker/deno/tests/fleet_review_secret_scan_test.ts` exercises assignments and
  quoted/unquoted positional arguments through `scanSecretExposure`, including
  inline commands, run/script blocks, continuations, declaration built-ins,
  escaped words, IPv4, IPv6 and punycode. Replayed the checkpoint scanner test
  file in a detached checkout of unchanged base production code `684ce0443fd4`:
  **173 passed, 46 failed**. All ten unquoted-assignment cases and all 28
  positional-argument cases returned no finding. The other failures cover
  changed diagnostics, dotted arguments and the additional shell-read guards. No
  test doubles changed.
- New controls:
  `worker/deno/tests/fleet_review_secret_scan_test.ts::"shell host look-alikes keep their exclusions (Issue #5975)"`,
  `worker/deno/tests/fleet_review_secret_scan_test.ts::"shell assignment parsing keeps the whole value and its origin (Issue #5975)"`,
  `worker/deno/tests/fleet_review_secret_scan_test.ts::"shell positional reads fail closed at their shared budget (Issue #5975)"`,
  `worker/deno/tests/fleet_review_secret_scan_test.ts::"runtime expressions inside shell groups are not literal hosts (Issue #5975)"`
  and
  `worker/deno/tests/fleet_review_secret_scan_test.ts::"unclosed GitHub expressions fail closed during shell literal reads (Issue #5975)"`.
  The silent look-alike control also passes against base production code.
- Intentionally changed five silent dotted-argument fixtures to assert their
  specific shell-argument finding. The issue asks whether these should "fail
  closed as call arguments do"; this PR chooses yes. The two carried-call
  boundary tests now use comparisons containing the same host-shaped name, so a
  wrongly carried call still produces an unwanted finding. IPv6,
  escaped-assignment and assigned-host tests keep their behaviour assertions
  with the accurate `the value` diagnostic. No test was removed or skipped.
- Reproduced all three verifier cases through `scanSecretExposure`: the quoted
  assignment, positional argument and comparison each incorrectly returned a
  finding before the fix. Their three new
  `quoted shell delimiters stay inside
  the ... (Issue #5975)` tests now assert
  empty findings for inline commands and run/script blocks. A fourth regression,
  `literal shell delimiters respect
  quoting and escapes (Issue #5975)`, covers
  single quotes, escaped delimiters, real separators, command substitutions and
  actual literal hosts. All four failed on the pre-fix head and pass after the
  repair.
- Targeted run after the delimiter repair from `worker/deno`, using
  `deno task test:unit` on the scanner file and
  `worker/deno/tests/secret_exposure_rules_5863_docs_test.ts`: **229 passed, 0
  failed**. Existing per-command target, block-owner, comparison and
  module-specifier regressions passed in the same scanner file. Targeted
  formatting, lint and type checks passed after the repair.
  `deno task check:manifests` also passed: **948 passed, 0 failed, 1 ignored**.
- `timeout 1800 ./quality.sh < /dev/null` passed on checkpoint `834430974`,
  including both unit-test passes, type checking, lint, formatting,
  completeness, workflow hygiene, Mermaid, markdownlint, Semgrep and gitleaks.
  The parallel pass ran 39,971 tests with zero failures; both unit passes
  together took 551 seconds. Configuration integration was skipped because its
  Deno/config prerequisite was unavailable; Checkov was skipped because neither
  the pinned binary nor its local container image was available. These skips are
  not passes.
- The checkpoint's `deno task pr-summary-check` reported zero blocked and zero
  not-checked gates. The post-repair check with `--base origin/main` reports
  zero blocked and three not checked: criteria and independent review had no
  issue-body input, and reproduction status had no label input. These are not
  passes.

### Corpus comparison

Checkpoint evidence compares base `684ce0443fd4` with the implementation before
the quoted-delimiter repair. This corpus replay has not been repeated after that
repair. Workflow files were represented as fully added diffs, using `main` as
the default branch. Fixture replay captured distinct real `scanSecretExposure`
inputs; both sides normalised only the assignment message's removed word
`quoted` before comparing findings.

| Corpus                    |                       Inputs | Base findings | Head findings | Outcome             |
| ------------------------- | ---------------------------: | ------------: | ------------: | ------------------- |
| Tracked workflows/actions | 16 workflows, 0 action files |             4 |            19 | 15 added, none lost |
| Scanner fixture diffs     |           668 distinct diffs |           366 |           422 | 56 added, none lost |

- Workflows: **14 accepted ambiguity false positives**, including bare
  `mod.ts`/`serve.ts` and dotted script expressions; **one new unread-input
  block** on nested script text. The three existing unread `curl` targets and
  existing stored-secret read remain. This unlabelled corpus does not establish
  a false-negative count; none is claimed.
- Fixtures: 48 newly detected literal-host cases, five accepted ambiguity false
  positives, and three explicit unread-input blocks (one command budget, two
  unclosed expressions). **Zero unexpected findings or missed fixture
  expectations** at that checkpoint; no base finding was lost in that replay.
- The 1,778 base archived PR summaries and the test file's raw TypeScript are
  outside the workflow/action path rule. They were not treated as executable
  workflow code; applicable workflow examples were exercised through fixture
  diffs. Runtime-built destinations and unsupported script syntax are not a
  proven-clean set. Unread-input findings above remain blocking.

## Merge verification

Required CI, the full quality gate and the worker's pre-PR verifier need to run
again for the repaired head. The earlier verifier's quoted-delimiter findings
are covered by the passing public-entry-point regressions above.

Not performed: live fleet PR review or pushing; no push was assigned. Gate
skips: configuration integration and Checkov. Remaining risk: deliberate
ambiguity holds, bounded lexical inspection rather than full shell/interpreter
evaluation, and the earlier pre-push failure's unrecoverable test identity.

## Review repair

- Redirections (`&>`, `>&`, `>|`) no longer split a command, so their file
  targets are not read as hosts. Test:
  `shell redirections are not command separators (Issue #5975)`.
- An assignment is read from the original text to its own end, substitutions
  included, and the command after it is still judged. Test:
  `an assignment is judged on its whole value, substitutions included (Issue #5975)`.
- Text after a substitution stays part of the enclosing argument. Test:
  `text after a substitution belongs to the enclosing argument (Issue #5975)`.
- Assignment reads share a bounded budget and fail closed when it runs out.
- The three new tests failed before the repair. The scanner and
  rule-documentation suites pass: 232 passed, 0 failed.
- Not covered, and no worse than on main: a host argument inside backticks
  followed by more text, and one inside a shell function body.
