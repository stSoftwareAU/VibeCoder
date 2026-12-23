## Summary

The worker's formatter tidy-up commit now names the issue the run is working on:
`style: apply repository formatters (Issue #<n>)`. Before this, every branch
where the formatters changed a file gained a commit that breached the
commit-message standard. When no issue is known, the subject stays plain.

Closes #5759

## Spec

### Intent and Rationale

- The worker never rewrites history, so a run could not repair this breach
  afterwards; the subject has to be right when the commit is made.
- The issue-run phases already hold the issue number. The PR rounds hold only
  the PR number, so they read the issue from the PR's `issue-<n>-…` branch name
  with the existing `issueNumberFromBranch`.

### Essential Design Decisions

- `issueNumber` is a required option of `formatBeforeGate`, the one function all
  five callers use, so a new caller cannot drop it silently. A caller with no
  issue passes `null`.
- `formatterCommitSubject` in `worker/deno/lib/repo_formatters.ts` builds the
  subject for both formatter commits: the changed-files commit and the worker's
  own archive commit.
- Assumption: a PR branch that names no issue (a milestone branch, for example)
  keeps the plain subject. The PR number is never cited in its place.
- The spelling processor passes the number too. The issue's list does not name
  it, but it is also a caller.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@8e43a27b36ef — since
  2026-12-03T05:20:35Z (issue opened) — 18 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. All 18 commits
  overlap only on `CODING-STANDARDS.md`, whose Commit Messages section at the
  head still asks for the issue number; none touched `repo_formatters.ts`.
- The commit messages on this branch include one worker WIP checkpoint, which
  carries part of this change.

## Evidence

Backend only, so there is no screenshot. The committed subjects are asserted
with `git log` on real temporary repositories.

```mermaid
flowchart LR
    Q[Quality-gate phase] -->|ctx.issueNumber| F[formatBeforeGate]
    C[Completion phase] -->|ctx.issueNumber| F
    P[PR feedback, CI fix, spelling] -->|issue from branch name, or null| F
    F --> A[Changed-files commit]
    F --> B[Worker archive commit]
```

- Manual sections read and updated: the pre-push formatter paragraphs in
  `docs/CONFIGURATION.md` and the quality-gate section in `docs/INTERNALS.md`.
  `docs/audits/security-sweep-2967-repo-formatters.md` quotes the old subject as
  a dated record and is unchanged.
- `./quality.sh` ran in full and reported FAILED on two stages:
  - markdownlint: one MD018 in this PR's own `docs/CONFIGURATION.md` text.
    Fixed; `markdownlint-cli2` now reports 0 issues in 256 files.
  - deno tests, parallel pass: 40444 passed, 1 failed. The failure is the live
    check in `worker/deno/tests/credential_isolation_5849_test.ts`
    (`PermissionDenied … lstat '/home/vibe/.vibe-coder/credentials/gh'`). It
    fails the same way on unmodified `origin/main` in this container.
- That failure stopped the gate before its serial pass, so the pass was run on
  its own: 1040 passed, 0 failed, 2 ignored.
- Config integration and checkov were skipped by the gate. The full gate was not
  run again after the markdownlint fix, which only re-wrapped one sentence.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — The formatter commit's subject cites the run's issue number when the
  caller knows it, in the `(Issue #<n>)` form the standard uses. — evidence:
  `worker/deno/tests/repo_formatters_5759_test.ts::formatBeforeGate cites the issue on both formatter commits and in its log (Issue #5759)`
  — reviewer: met
- **met** — Every caller (quality-gate phase, completion-phase
  `gateBeforePush()`, PR-feedback and CI-fix processors) passes the issue number
  through. — evidence:
  `worker/deno/tests/quality_gate_phase_repo_formatters_test.ts`,
  `worker/deno/tests/completion_phase_repo_formatters_test.ts`,
  `worker/deno/tests/pr_round_repo_formatters_test.ts` — reviewer: met
- **met** — A test drives `runRepoFormatters`/`formatBeforeGate` against a
  temporary git repository and asserts the committed subject carries the issue
  reference, and keeps the plain subject when no issue is known. — evidence:
  `worker/deno/tests/repo_formatters_5759_test.ts` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — commit messages, tests through every changed call site, literal
  expected values, fixture isolation, DRY, docs sweep, Australian English,
  fail-loud handling, commit safety. Review-enforced rules checked:
  documentation-drift tests (not engaged), dummy and "how" tests, nothing exists
  only for a test to read. Two optional notes were taken up after the review:
  `formatterCommitSubject` is no longer exported, and a `docs/CONFIGURATION.md`
  clause about an issue run with no issue was removed.

## Test Plan

Run against the unfixed code first: 8 tests failed, each reporting the plain
subject where the cited one was expected. All pass now.

- Added `worker/deno/tests/repo_formatters_5759_test.ts`: cited and plain
  subjects through `runRepoFormatters` and `formatBeforeGate`, the run-id
  trailer, and the log line. Uses real git and `deno fmt`.
- `worker/deno/tests/quality_gate_phase_repo_formatters_test.ts`: added a test
  that runs the phase on a real repository and reads the committed subject.
- `worker/deno/tests/completion_phase_repo_formatters_test.ts`: the expected
  subject changes from plain to `(Issue #10)`, the run's issue. The criterion
  "cites the run's issue number when the caller knows it" makes the old value
  untrue. The file-content, touched-file and gate assertions are unchanged.
- `worker/deno/tests/pr_round_repo_formatters_test.ts`:
  - The feedback subject changes to the cited form for the same reason.
  - The fixture branch now names issue 2523 while the PR stays 2524, so citing
    the PR number would fail.
  - The CI-fix and spelling tests gain the same subject assertion.
  - A new test covers a branch that names no issue and keeps the plain subject.
- `worker/deno/tests/repo_formatters_4129_test.ts` and
  `worker/deno/tests/repo_formatters_5410_test.ts`: calls pass the now-required
  `issueNumber: null`. No assertion changed; they still pin the plain subject.

Branch outcomes: issue known, and issue `null` or omitted, in
`worker/deno/tests/repo_formatters_5759_test.ts`; branch name with and without
an issue in `worker/deno/tests/pr_round_repo_formatters_test.ts`.

Not checked: a live worker run pushing a formatter commit to GitHub.
