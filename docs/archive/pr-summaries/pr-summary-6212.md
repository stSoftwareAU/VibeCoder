## Summary

Let the pre-push unit-task scope reader skip supported leading environment
assignments and scope positional globs to their literal directory prefix. This
prevents selected tests outside the unit directory reaching that task.

Closes #6212.

## Spec

### Intent and Rationale

- Keep the existing selection policy, while recognising the assignment/glob
  command shape that previously fell back to the whole selection.

### Essential Design Decisions

- `unitTestTaskScope` remains the scope owner. Assignment values are never
  evaluated. Simple `$NAME` references and quoted spaces are supported there;
  shell operators, escapes and braced or command substitutions remain unknown,
  even inside assignment quotes.
- Globs use the complete literal directory before the first wildcard, rather
  than a partial segment. The entire path is checked for absolute paths and `..`
  before extracting that prefix. Rejected syntax retains the selection.
- Existing command tokenisers either tolerate malformed quoting or lose the
  assignment word boundaries needed here; a small prefix reader preserves the
  conservative contract. Fork comparison, refusal policy and attempt limits are
  unchanged.

### Undiscoverable Facts

- Worker record: Intent revalidation: unverified — reviewed main@cfa0d730a6bb —
  since 2026-12-26T12:38:24Z (issue opened) — NOT verified:
  `deno_test_baseline.ts` is named without a directory and is not a file at the
  root of main, so it was not checked; `deno_unit_task_scope_5897_test.ts` is
  named without a directory and is not a file at the root of main, so it was not
  checked; `pre_push_gate.ts` is named without a directory and is not a file at
  the root of main, so it was not checked
- Classification: actionable. API checks since issue creation found no commits
  for the scope reader, pre-push gate, baseline comparison, both changed test
  files or `INTENT.md`. The latter is absent locally and returns HTTP 404 on
  main. The assigned branch initially matched main at `cfa0d730a6bb`.
- The private fleet repository and its reported failure messages were not
  verified. The local reproduction uses representative assignment/glob tasks.

## Evidence

- Backend change; no visual surface changed. Before implementation, the two
  changed test files produced 240 passes and five failures against main's
  production code and unchanged test doubles. The config-loading/planning
  regression showed the outside test in the planned unit-task command.
- The review-fix targeted run passed 280 tests, including the existing baseline
  comparison suite. The loaded combined task now plans only
  `deno task test:unit 'tests/unit/a_test.ts'`; unsupported syntax plans both
  the inside and outside test.
- #6212: Pre-push gate still hands out-of-scope tests to the unit task: the
  #5897 scope reader rejects a task with environment assignments or a glob (31
  refusals on 11 private fleet PRs since the fix).

## Test Plan

Head recount for PR #6223: the scope suite contains 21 tests. The combined
targeted run below was repeated: 280 passed, zero failed.

- `worker/deno/tests/deno_unit_task_scope_5897_test.ts`: added plain and quoted
  assignments, `$HOME`, combinations with globs, literal directory boundaries,
  multiple glob paths, unsupported syntax and long-input checks. Review
  regression coverage includes surrounding LF/CRLF for string and object tasks
  and embedded line-break refusal. Before the review fix at `af181454`, the
  focused suite failed with 20 passed and one failed: expected `["tests/unit"]`,
  actual null. Changed only the obsolete glob expectation from null to
  `tests/unit`, as requested: “The existing glob case changes from `null` to its
  directory.” Existing operator, untracked-path, traversal and ambiguous-flag
  assertions remain.
- `worker/deno/tests/pre_push_gate_test.ts`: added real config loading followed
  by gate planning; asserts the resulting command for the supported combination
  and whole-selection fallback for command substitutions and chained commands.
  No existing assertions were removed from this file.
- Passed:
  `deno task test:unit tests/deno_unit_task_scope_5897_test.ts tests/pre_push_gate_test.ts tests/deno_test_baseline_test.ts`
  from `worker/deno` (280 passed, zero failed).
- Passed: targeted `deno fmt`, `deno lint`, `deno check --frozen` and
  `git diff --check`.
- Corpus: checked both tracked Deno configs at base and head. The seed config
  has no `test:unit`; the worker's custom runner retains null scope in both
  versions. Zero false positives or false negatives in this applicable corpus.
  Markdown archives are not task-config inputs. Related obsolete wording was
  updated in `docs/CONFIGURATION.md` and the reader/gate comments; the earlier
  delivery record in `docs/archive/pr-summaries/pr-summary-5897.md` remains
  historical. Read the pre-push unit-task selection section in
  `docs/CONFIGURATION.md`; clarified surrounding versus embedded line breaks.

- Original implementation full `./quality.sh < /dev/null`: passed with skipped
  checks. Deno tests passed in 584.8 seconds; lint, type check, formatting,
  completeness checks, Markdown lint, Mermaid, Semgrep and gitleaks passed. The
  initial 180-second invocation timed out during tests; the bounded 900-second
  invocation passed.
- Config integration was skipped because its local prerequisites were absent;
  Checkov was skipped because no matching binary or preloaded image was
  available. These skips are not passes.

- Review-fix full `./quality.sh < /dev/null`: passed with skipped checks. Deno
  tests, lint, type check, formatting, completeness, Markdown, Mermaid, Semgrep
  and gitleaks passed. Config integration and Checkov were skipped.
- Review-fix `pr-summary-check --base main`: zero blocked; acceptance closure,
  independent review and reproduction status were not checked because the
  issue-body and labels inputs were not supplied.

## Merge verification

CI and routine independent review remain pending.

## Remaining limitations

Private-fleet reproduction remains unverified. No push was assigned to this
executor pass.
