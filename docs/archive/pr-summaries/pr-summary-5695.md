# PR Summary — Issue #5695

## Summary

Adds a way to learn from confirmed escaped regressions without a new gate,
service or dashboard. A fix PR's summary may now carry an optional
`## Escaped Regression` record. It holds the affected contract, the introducing
PR or commit (or an explicit attribution gap), the detecting issue, why tests,
review and merge missed it, the classification and the targeted prevention. A
new read-only `deno task regression-learning-report` joins those records to the
existing lifecycle ledgers. It reports a dated cohort with repeated fixes,
systemic patterns, measured cost and explicit evidence gaps. Systemic patterns
feed the existing review-fleet-prs learning step. The report does not read the
guidance ledger, and stale-issue counts come only from the operator's snapshot.

Part of #5695.

## Spec

### Intent and Rationale

- The record lives in the fix PR's own summary, the archive every repository
  already keeps, so no new store is needed. The report follows the existing
  `stabilisation-report` pattern: read-only, over supplied ledgers and a
  snapshot.
- Cost, follow-ons and fix PRs come from the lifecycle ledger, through
  `lifecycleEventsAtCutoff`, `reconcileLifecycleEvents` and the now-exported
  `sumBuckets`. Nothing is re-implemented.
- Recurring causes go through review-fleet-prs step 3, which already
  deduplicates against existing issues, tracks patterns with `guidance.ts` and
  keeps private repositories private. The report itself files nothing.

### Essential Design Decisions

- Nothing reads the block as a gate. It is optional, and the issue prompt limits
  it to confirmed regressions and owner-scoped audits
  (`prompts/issue/prompt.md`).
- Every record key is required, and an explicit `null` is the empty value. A
  `regression` with `introducedBy: null` must give an `attributionGap`. Only
  `regression` counts as an escaped regression; `pre-existing` and
  `authorised-behaviour` are counted separately.
- The fix PR is not a record field, because the summary is written before its PR
  exists. The report takes it from merged outcome events for the fix issue, and
  an unobserved fix PR becomes an evidence gap.
- Unmeasured cost is `null`, never `0`. Events are deduplicated by `eventKey`,
  incidents by repo, fix issue and contract key, and cost is counted once per
  fix issue. Private repositories become `private:<digest>`, with their numbers,
  paths and free text withheld.

### Undiscoverable Facts

- The schema-1 lifecycle ledger does not record issues closed as already
  resolved. Stale issues caught pre-implementation therefore come from the
  evidence snapshot's `staleIssues`, and a `null` value is reported as an
  evidence gap.
- The triage comment on #5695 groups it with #5694 in the milestone, and says
  this issue goes first.

## Evidence

Backend/CLI change. No UI file is touched.

```mermaid
flowchart LR
    S["Fix PR summary<br/>## Escaped Regression"] --> R["regression-learning-report<br/>(read-only)"]
    L["Lifecycle ledgers"] --> R
    E["Evidence snapshot<br/>window, privateRepos, staleIssues"] --> R
    R --> C["Dated cohort, repeated fixes,<br/>cost, evidence gaps"]
    R --> P["systemicPatterns"] --> G["review-fleet-prs step 3<br/>dedup + guidance.ts"]
```

- Record parser and validator: `worker/deno/lib/escaped_regression.ts`. Report:
  `worker/deno/lib/regression_learning_report.ts`. CLI:
  `worker/deno/lib/regression_learning_report_cli.ts`. Task:
  `worker/deno/deno.json`.
- Docs: `docs/ESCAPED-REGRESSIONS.md` (format, report, actionable prevention,
  limitations), linked from `README.md` and `docs/MODEL-AND-CACHING.md`.
  Routing: `.claude/skills/review-fleet-prs/SKILL.md` step 3, item 1. Lib-sweep
  slice: `docs/audits/lib-sweep-coverage/top-up-5695.json`.
- Provenance cited in the diff: #5695: Learn from confirmed escaped regressions
  and track repeat failures without adding routine gates.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — For a confirmed escaped regression record affected contract,
  introducing PR/commit if evidenced, detecting issue, why existing
  deterministic tests/review/merge safeguards missed it, targeted prevention and
  fix PR. Distinguish pre-existing defect/authorised behaviour from genuine
  regression; unknown attribution is explicit. — evidence:
  `worker/deno/tests/escaped_regression_test.ts::a regression with no introducedBy and no attributionGap is refused (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::each classification is counted once and attribution gaps are counted (Issue #5695)`
  — reviewer: partial — reason: the reviewer flagged a missing fix-PR field and
  a prompt that pointed at a VibeCoder-only doc. The prompt now states the
  format itself. The fix PR comes from the ledger's merged outcome, because the
  summary is written before its PR exists (test
  `an unobserved fix PR and an absent ledger leave cost null, not zero`)
- **met** — Fix the defect with TDD and relevant regression suite; route
  recurring systemic failures to deduplicated VibeCoder improvements with
  concrete evidence. Preserve public/private redaction. — evidence:
  `worker/deno/tests/regression_learning_report_test.ts::a systemic pattern needs two distinct fix issues (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::an invalid record in a private repository's summary names no path (Issue #5695)`,
  `.claude/skills/review-fleet-prs/SKILL.md` — reviewer: partial — reason: the
  reviewer found the invalid-record gap leaked a private summary path; that is
  fixed in this diff and covered by the cited test
- **partial** — Reuse existing review learning and lifecycle records to report a
  dated cohort: escaped regressions, repeated fixes to same behaviour, stale
  issues caught pre-implementation, repair/CI/agent cost where measured, and
  evidence gaps. Avoid double-counting PRs/retries; no invented metrics or
  wall-clock benchmarks. — evidence:
  `worker/deno/lib/regression_learning_report.ts`,
  `worker/deno/tests/regression_learning_report_test.ts::a ledger event supplied by two host ledgers is costed once (Issue #5695)`
  — reviewer: partial — reason: lifecycle records are reused, but the report
  does not read the review-learning guidance ledger (`guidance.jsonl`). The two
  share only the `pattern` slug, and step 3 makes the link. Stale issues come
  from the operator's snapshot, because no existing record holds them
- **met** — Capture only confirmed regressions or owner-scoped audits, no
  unrelated automatic mutation/fuzzing/coverage-gap campaigns, no new routine PR
  block or human sign-off. Deterministic tests for classification, duplicate
  incident handling, missing attribution, and reporting. Document actionable
  prevention and limitations. — evidence:
  `worker/deno/tests/regression_learning_report_test.ts::the same record in two summaries is counted once (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::an unknown introducing change is counted and listed as a gap (Issue #5695)`,
  `docs/ESCAPED-REGRESSIONS.md` — reviewer: met
- **unrequested** — `cost.invocations`, `cost.failedGates` and
  `counts.ownerAudits` in the report — reviewer: unrequested — reason:
  invocations and failed gates are the measured agent and CI parts of
  "repair/CI/agent cost where measured", and `ownerAudits` keeps owner-scoped
  audits apart from confirmed regressions

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — every new `lib/` module is claimed by a sweep slice —
  evidence: `worker/deno/lib/escaped_regression.ts:1` — reason: fixed in this
  diff (`docs/audits/lib-sweep-coverage/top-up-5695.json`)
- **violation** — a matcher that must ignore Markdown code uses the shared fence
  helper — evidence: `worker/deno/lib/escaped_regression.ts` — reason: fixed in
  this diff (now uses `parseFenceLine`/`isClosingFence`, with tests for `~~~`
  and four-backtick fences)
- **violation** — doc claims private numbers are withheld, but a `#digits`
  followed by a letter survived the scrub — evidence:
  `worker/deno/lib/regression_learning_report.ts` — reason: fixed in this diff
  (a string scan replaces the dynamic `RegExp`, which also clears the semgrep
  `detect-non-literal-regexp` finding; test
  `a private mention followed by digits and a letter drops the digits`)
- **violation** — refusal tests asserted only the field name — evidence:
  `worker/deno/tests/escaped_regression_test.ts` — reason: fixed in this diff
  (each asserts the specific message, and omitted-key wording now differs from
  wrong-type wording)
- **violation** — `EscapedRegressionRecordError.field` was read only by tests —
  evidence: `worker/deno/lib/escaped_regression.ts` — reason: fixed in this diff
  (member removed)
- **violation** — branch outcomes with no test (refusals for confirmedAt,
  classification, scope, missed shape, lengths and pattern; private repeated
  fixes; private unknown attribution; incomplete history; after-window record;
  CLI option refusals) — evidence:
  `worker/deno/lib/regression_learning_report_cli.ts` — reason: fixed in this
  diff (tests added for each)
- **violation** — an unparseable `staleIssues[].closedAt` was silently dropped —
  evidence: `worker/deno/lib/regression_learning_report_cli.ts` — reason: fixed
  in this diff (refused naming the field)
- **clean** — Check where you insert (review-enforced), dummy/"how" tests
  (review-enforced), doc assertions match head code (review-enforced),
  Australian English, secret redaction on the CLI sink, omitted-key rejection,
  test isolation in own temp dirs, no workflow change, no persisted-shape
  change, a hostile-input case for the private-mention scan, and the edited
  heading list in `worker/deno/tests/coding_guidelines_layers_2574_test.ts`
  still fails without the prompt section

## Test Plan

- Added `worker/deno/tests/escaped_regression_test.ts`: parsing, fence
  look-alikes, every record refusal by its specific message, and classification.
- Added `worker/deno/tests/regression_learning_report_test.ts`: classification
  counts, duplicate records, events seen on two host ledgers, repeated fixes,
  systemic patterns, unknown attribution, unmeasured cost as `null`, stale
  issues, the window, invalid records, private redaction (including a
  50,000-digit hostile mention), and the CLI over real ledger files written by
  `appendLifecycleEvent`.
- Edited `worker/deno/tests/coding_guidelines_layers_2574_test.ts`: added the
  new prompt heading `### Confirmed escaped regression — record why it escaped`
  to the frozen heading list. Every existing heading is kept, and the
  exact-union assertion still fails if the section is removed or renamed.
- `deno task test:unit tests/escaped_regression_test.ts tests/regression_learning_report_test.ts < /dev/null`
  on the final head: `ok | 57 passed | 0 failed`.
- `./quality.sh < /dev/null` passed on commit `169b7c832`: every stage PASSED,
  with config integration and checkov SKIPPED. The final commit adds only
  refusal tests to the two new test files, and those were run as above.
- The related existing rules I checked are review-fleet-prs step 3 (never add a
  gate; two independent PRs; ownership search; private repos) and the issue
  prompt's Reproduction Status section. The new text agrees with both. I applied
  the new prompt rule to this PR's own diff: this PR fixes no regression, so it
  carries no `## Escaped Regression` block.
- Not done: the report does not read `guidance.jsonl`, and stale issues are not
  derived from any existing record. Both are noted under Acceptance Criteria.
