# PR Summary — Issue #5692

## Summary

The worker's pre-PR verifier now runs the same deterministic check for lost test
protection that the fleet reviewer runs. It compares each changed test file's
declarations, assertions and disable markers at the head with those at the merge
base, and blocks a loss that has no test-change note. It runs before the PR is
raised, on issue-implementation, review-fix and babysitter runs. PR #5696
delivered the fleet reviewer's half. This PR closes the remaining gap, "the
pre-PR verifier does not run the new checks". The rule now has one owner,
`worker/deno/lib/test_protection_scan.ts`, which both reviewers call. Closes
#5692.

## Spec

### Intent and Rationale

- A lost assertion should be caught before the PR is raised, not one review
  round later. The verifier already has a disposable checkout, so it reads both
  sides with `git show` instead of GitHub contents reads. Those reads have no
  cap.
- The comparison, the finding text and the test-path rule moved out of the skill
  into the worker library. The skill already imports worker modules this way, as
  `dummy_test_scan.ts` does, so nothing is copied.

### Essential Design Decisions

- Check (a), the declaration and assertion floor, runs in both reviewers. Check
  (b), the superseded-contract check, still runs only in the fleet reviewer,
  because it needs governing issues and base-commit history from GitHub.
- The verifier finds the merge base of the base ref and the head, so tests that
  arrive through a sync merge or a conflict resolution are compared too. A
  deleted test file is compared with an empty head, so its tests count as lost
  unless they moved to another changed test file.
- `scanCheckoutTestProtection` takes no test-path predicate. It always uses the
  shared `isTestPath`, so neither caller can pick a different list.
- Fail closed: if a git call fails, the verifier reports "not checked" and
  quotes the git error. It never reports a pass.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@d2588320e07c — since
  2026-12-01T00:55:01Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**, resumed after #5696
  merged.
- The triage note on the issue leaves the `byAssociation`/`byLogin` routes in
  `resolveGoverningIssues` to #5686. This PR does not touch them.

## Evidence

The change is backend only: no UI files. The tests below cover it.

```mermaid
flowchart LR
    V[pre_pr_verifier.ts<br/>git show base/head] --> S[test_protection_scan.ts<br/>compareFile + isTestPath]
    F[regression_scan.ts<br/>gh contents reads] --> S
    S --> R[protectionLossFindings<br/>one decision rule]
    R --> B[blocking finding<br/>unless a test-change note]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Inspect existing test changes against trusted target/default
  (including tests introduced during sync) across issue implementation,
  review-fix, CI repair, conflict resolution and rollup — evidence:
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts::a merge that drops a recent base test blocks despite a clean reply`,
  `worker/deno/lib/test_protection_scan.ts` (`scanCheckoutTestProtection`) —
  reviewer: partial — reason: the reviewer's one gap was that the verifier and
  the fleet used different test-path lists. That is fixed in this diff: the
  shared `isTestPath` is used inside the scan, and a Kotlin `app/FooTest.kt`
  case went red with the old list. Check (b) staying in the fleet reviewer is by
  design, because the fleet reviewer sees every path's PR head.
- **met** — Preserve positive/negative/boundary behaviours; permit legitimate
  refactors, replacement tests and removal of brittle implementation/how
  assertions per #5052. Never demand identical source lines or call counts —
  evidence:
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts::a test moved unchanged into a new test file is not a loss`,
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts::an assertion changed in place is a finding when the reply says none, not when it says tightened`
  — reviewer: met
- **met** — Reuse existing assertion review/summary mechanisms; block only
  demonstrated loss of still-required behaviour, with exact evidence and focused
  automated repair; do not add an independent generic AI gate or speculative
  rejection — evidence: `protectionLossFindings` in
  `worker/deno/lib/test_protection_scan.ts`, called by `assessTestChanges` and
  `verifyInCheckout`;
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts::protectionLossFindings: a note suppresses, none flags an in-place change, tightened does not`
  — reviewer: met
- **met** — Deterministic regression fixtures: old issue changes expected amount
  despite newer trusted contract; merge drops recent base test; same test name
  with weakened assertion; equivalent moved test and authorised contract change
  pass; irrelevant how assertion can be removed; repair cannot bypass review —
  evidence: `worker/deno/tests/review_fleet_prs_regression_5692_test.ts` (on the
  base branch from #5696) and
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts` (at the
  verifier) — reviewer: met
- **met** — Update current standards/prompts and relevant worker integration
  where missing; TDD and existing deterministic checks — evidence:
  `worker/deno/lib/pre_pr_verifier.ts`, `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md`, `prompts/pr_review_brief/prompt.md`,
  `.claude/skills/review-fleet-prs/SKILL.md` — reviewer: met
- **unrequested** — re-exports of the moved names from `regression_scan.ts` and
  `test_change_policy.ts`, and the reformatted `checkSuperseded` lines —
  reviewer: unrequested — reason: the re-exports keep existing importers working
  after the move, and `deno fmt` made the line changes in a file the move
  edited. Behaviour is unchanged.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY, one owner per rule: the verifier passed `isTestFilePath`
  while the fleet used `isTestPath`, so the two applied different test-file
  lists — evidence: `worker/deno/lib/pre_pr_verifier.ts` — reason: fixed in this
  diff. `TEST_PATH_PATTERNS` and `isTestPath` moved into
  `worker/deno/lib/test_protection_scan.ts`, and `scanCheckoutTestProtection`
  uses that predicate directly.
- **clean** — the moved rule has no duplicate left behind; the
  `CODING-STANDARDS.md` / `prompts/coding_guidelines/prompt.md` twins are
  identical; a failed git call fails closed and quotes the stderr cause; git
  runs with an argument array; tests use real temporary git repositories; no
  named-but-absent test; no workflow change; Australian English. Review-only
  rules checked: no reinvented helper and no new dependency. The over-long
  `SKILL.md` line the reviewer noted as optional is wrapped in this diff.

## Test Plan

- New: `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts` drives
  `runPrePrVerifier` over real temporary git repositories with a canned model
  reply. It covers:
  - a merge that drops a recent base test;
  - a weakened assertion;
  - a test moved to a new file;
  - a noted how-assertion removal;
  - an in-place change under `none` and under `tightened`;
  - a deleted test file, with and without its tests moved;
  - a Kotlin `app/FooTest.kt` loss;
  - a `merge-base` failure that fails closed;
  - a unit test of `protectionLossFindings`.
- TDD: with the wiring removed, the new test gave 3 passed and 5 failed (the
  merge-drop, weakened, in-place-`none`, deleted-file and fail-closed cases).
  With the old `isTestFilePath` list, the Kotlin case failed (8 passed, 1
  failed). Both pass at the head.
- No existing test was edited. The tests of the moved code
  (`worker/deno/tests/review_fleet_prs_regression_5692_test.ts` and the
  `test_change_policy` tests) reach it through the re-exports, unchanged.
- The 46 test files that import the changed modules passed (1,007 tests). After
  the test-path fix, the focused set passed (550 tests).
- `./quality.sh` at `6042b50c2`: "Result: PASSED (with skipped checks)". Config
  integration (no `.config.json`) and checkov (not installed) were skipped. The
  run before it failed only the lib-sweep coverage ledger, because the new
  module was unregistered. `docs/audits/lib-sweep-coverage/top-up-5692.json`
  registers it, with `sweptAt` set to the base merge-base `d2588320e` (an
  ancestor of `origin/main`, as the `sweep-drift` CI step requires). The
  `sweep-drift` step now exits 0 locally.

Not checked:

- No end-to-end verifier run against a live PR.
- Check (b), the superseded-contract check, is not run by the worker's verifier;
  the fleet reviewer runs it on every PR head.
