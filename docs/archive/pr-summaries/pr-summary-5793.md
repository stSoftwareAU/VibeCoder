## Summary

The test classifiers removed comments with regexes, so a `/*` inside a line
comment or a string (such as `tests/**.bats`) opened a fake block comment that
hid all the code up to the next `*/`. A heavy test could then join the read-only
completeness family, and a test that changes the environment could be treated as
parallel-safe.

`worker/deno/lib/issue_create_routing_check.ts` already had a private
left-to-right lexer that handles this. It moves unchanged to
`worker/deno/lib/ts_comment_strip.ts`, and `isCompletenessCheck`,
`mutatesProcessState` and `measuresWallClock` now use it. The regex version is
deleted. Closes #5793.

## Spec

### Intent and Rationale

- The issue asked for a single pass that skips strings and templates. The
  repository already had one, so it is shared rather than written again.

### Essential Design Decisions

- `stripComments` in `worker/deno/lib/ts_comment_strip.ts` is the one owner.
  `parallel_unsafe_test_manifest.ts` does not re-export it, and its importers
  were moved over.
- The `https://` protection now comes from skipping literals, not from looking
  for a colon before `//`.
- Comments are blanked in place, so line numbers stay aligned with the source.
- Known limit, unchanged by the move: a regex literal straight after `)` or `}`
  is read as division. No file under `worker/deno/lib/` or `worker/deno/tests/`
  is affected today (see Evidence).

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@d1a1cd9b3bea — since
  2026-12-04T17:25:09Z (issue opened) — 10 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The six
  listed commits to `parallel_unsafe_test_manifest.ts` only add manifest
  entries, and the four to `workflow_definitions_test.ts` do not touch the
  stripper. I checked `worker/deno/check_manifests.ts` through the API: no
  commits since the issue opened. The repository has no root `INTENT.md`. The
  other unchecked names are Deno API calls, not files.
- `src/**/*.ts` never triggered the defect: `/**/` is a complete, empty comment.
  Globs such as `tests/**.bats` and `milestone/*` do.
- Seven other gate modules keep their own regex copy with the same flaw. It
  hides 6,736 code lines across 39 `lib/` files today. That is outside this
  issue and is filed as #6153.

## Evidence

Backend only; no visual surface.

- **Against the real parser:** a one-off script compared `stripComments` with
  the TypeScript 5.9.3 compiler's own comment ranges on all 4,017 `.ts` files
  under `worker/deno/lib/` and `worker/deno/tests/`. 0 files differed.
- **Classification before and after, same files:** five files changed, each
  because code that had been hidden is now seen: `lib/caller_checks.ts` and
  `tests/advisory_qualify_test.ts` (heavy), and
  `lib/phases/completion_phase.ts`, `lib/pr_feedback_processor.ts` and
  `lib/run_core_production_deps.ts` (wall clock). No file lost a classification.
- **Effect on the suites:** the `check:manifests` family is the same 59 files,
  and no manifest entry had to change.
- **Issue numbers cited in the new module:** #940: test: run the quality gate's
  unit suite two-pass — parallel-safe files under --parallel, mutators serially;
  #3746: Gate direct issue-create call sites behind a reasoned allowlist.

## Test Plan

- Added
  `completeness checks - a glob in a comment or literal does not hide a heavy call (Issue #5793)`
  in `worker/deno/tests/completeness_checks_test.ts`. It covers globs in a line
  comment, all three quote styles and a support helper, with a control that has
  no heavy call.
- Added
  `parallel-unsafe manifest - a glob in a comment or literal does not hide a mutation (Issue #5793)`
  in `worker/deno/tests/parallel_unsafe_test_manifest_test.ts`. It covers
  `env.set` and `chdir`, with a control where the call sits inside a real block
  comment.
- Both tests failed on the base code. Each `tests/**.bats` and `milestone/*`
  case, and the support helper, was misclassified there. The two `src/**/*.ts`
  cases were already correct on base and only pin that behaviour.
- `worker/deno/tests/self_heal_events_test.ts` changes only its import. No
  existing assertion was changed or removed.
- The lexer's regex-literal, nested-template and interpolation handling stays
  covered by the existing
  `worker/deno/tests/issue_create_routing_check_test.ts`.
- `deno task test` on those four files plus `lib_sweep_coverage_test.ts` and
  `parallel_safety_cap_test.ts` in `worker/deno/tests/`: 131 passed, 0 failed.
- Recorded the new module in `docs/audits/lib-sweep-coverage/top-up-5793.json`
  with `deno task lib-sweep-record`.
- `deno task test` on the 18 test files that reference the changed or ledger
  modules: 304 passed, 0 failed. `deno fmt --check`, `deno lint` and
  `deno task check` pass over the whole of `worker/deno`.
- **Full gate not completed.** `./quality.sh` hit a 29-minute limit during its
  Deno stages. Every stage that had reported by then passed, including the
  completeness checks, semgrep, gitleaks and markdownlint; config integration
  and checkov were skipped by the gate itself. The full unit suite therefore has
  no local result.

<!-- vibe-quality-gate-skipped reason="./quality.sh did not finish within 29 minutes; no failure reported before the limit; fmt, lint, type check and the 18 related test files were run separately and pass" -->
