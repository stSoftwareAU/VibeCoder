# PR Summary — Issue #5695

## Summary

Finishes the one criterion the first PR for this issue (#5701, already on the
milestone branch) left partial. The read-only
`deno task
regression-learning-report` now reuses the existing review-learning
record: the review-fleet-prs guidance ledger (`guidance.jsonl`). Each systemic
pattern in the report lists the guidance issues tracked for its slug, which of
them are retired, and how many distinct PRs the reviewer recorded hitting that
pattern inside the report window. A systemic pattern with no tracked guidance
issue becomes an evidence gap naming review-fleet-prs step 3. The ledger's rules
(which pattern an issue is tracked for, the retired set, distinct-PR counting)
now have one owner in `guidance.ts`, called by both `due()` and the report.

Closes #5695.

## Spec

### Intent and Rationale

- The criterion asks the cohort report to reuse existing review-learning and
  lifecycle records; the lifecycle half landed in #5701, and the guidance ledger
  is the review-learning record, so the report now reads it instead of leaving
  the link to a person
- The report reads the ledger with the skill's own `parseLedger` and its new
  `trackedPatterns`, `retiredIssues` and `hitPrs`, so the report and
  `guidance.ts
  due` cannot disagree on what a ledger means

### Essential Design Decisions

- `--guidance <file>` is optional and repeatable (the ledger is per machine).
  Without it each systemic pattern's `guidance` is `null` and, when a systemic
  pattern exists, an evidence gap says the ledger was not supplied: an absent
  ledger is never read as "no guidance"
- A named ledger that is missing or has a malformed line fails the report with
  the file path and the line's cause; it is never read as empty
- Hit PR references are counted, never printed, because they can name private
  repositories; tracked guidance issues are in the public VibeCoder repository
- "Latest track record per issue" follows the ledger's own rule (record order).
  With several ledgers it is the argument order; an issue is tracked on the
  machine that filed it, so its records normally sit in one ledger

### Undiscoverable Facts

- PR #5701 (the first delivery for this issue) merged into
  `milestone/regression-contract-review-and-learning`; this branch builds on it
- Stale issues caught pre-implementation still come only from the evidence
  snapshot: no lifecycle outcome or other persisted record holds them (the
  `OutcomeEvent` kinds in `worker/deno/lib/lifecycle_ledger.ts` have no
  already-resolved outcome), and the report records a gap when they are absent

## Evidence

Backend and CLI only; no UI file is touched.

```mermaid
flowchart LR
    F["Fix PR summaries<br/>Escaped Regression block"] --> R["regression-learning-report"]
    L["Lifecycle ledgers"] --> R
    G["Guidance ledgers<br/>(--guidance, per machine)"] --> R
    O["guidance.ts<br/>trackedPatterns / retiredIssues / hitPrs"] --> R
    O --> D["guidance.ts due"]
    R --> P["systemicPatterns[].guidance<br/>issues, retiredIssues, reviewHits"]
    R --> E["evidenceGaps<br/>unsupplied ledger / untracked pattern"]
```

- Smoke run of the real task under its own `--allow-read` permission with an
  evidence snapshot, an empty summaries directory and an empty guidance ledger:
  exit 0, JSON report printed.
- Issue numbers this diff cites: #5695: Learn from confirmed escaped regressions
  and track repeat failures without adding routine gates.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — For a confirmed escaped regression record affected contract,
  introducing PR/commit if evidenced, detecting issue, why existing
  deterministic tests/review/merge safeguards missed it, targeted prevention and
  fix PR. Distinguish pre-existing defect/authorised behaviour from genuine
  regression; unknown attribution is explicit. — evidence:
  `worker/deno/tests/escaped_regression_test.ts::a regression with no introducedBy and no attributionGap is refused (Issue #5695)`,
  `worker/deno/lib/escaped_regression.ts` (delivered by #5701) — reviewer: met
- **met** — Fix the defect with TDD and relevant regression suite; route
  recurring systemic failures to deduplicated VibeCoder improvements with
  concrete evidence. Preserve public/private redaction. — evidence:
  `worker/deno/tests/regression_learning_report_test.ts::an unsupplied guidance ledger records a gap and a supplied empty ledger records the unmatched pattern (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::an issue re-tracked to another pattern no longer counts for the old one (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::a private repository's review hit is counted and never printed (Issue #5695)`
  — reviewer: met — reason: the reviewer also found the first version of the
  join wrongly kept a re-tracked issue under its old pattern; fixed in this diff
  by calling `guidance.ts`'s own rules, and covered by the re-tracked test
- **met** — Reuse existing review learning and lifecycle records to report a
  dated cohort: escaped regressions, repeated fixes to same behaviour, stale
  issues caught pre-implementation, repair/CI/agent cost where measured, and
  evidence gaps. Avoid double-counting PRs/retries; no invented metrics or
  wall-clock benchmarks. — evidence:
  `worker/deno/tests/regression_learning_report_test.ts::a systemic pattern is matched to its tracked guidance and counts review hits per distinct PR in the window (Issue #5695)`,
  `worker/deno/tests/regression_learning_report_test.ts::the regression learning CLI joins a --guidance file to the systemic pattern (Issue #5695)`
  — reviewer: met
- **met** — Capture only confirmed regressions or owner-scoped audits, no
  unrelated automatic mutation/fuzzing/coverage-gap campaigns, no new routine PR
  block or human sign-off. Deterministic tests for classification, duplicate
  incident handling, missing attribution, and reporting. Document actionable
  prevention and limitations. — evidence:
  `worker/deno/tests/regression_learning_report_test.ts::the same record in two summaries is counted once (Issue #5695)`,
  `docs/ESCAPED-REGRESSIONS.md` (new per-machine ledger limitation) — reviewer:
  met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY: one owner per rule; `guidanceFor` restated the guidance
  ledger's tracking, retired-set and distinct-PR rules and disagreed with
  `due()` on a re-tracked issue and on PR-ref case — evidence:
  `worker/deno/lib/regression_learning_report.ts:174` — reason: fixed in this
  diff; `guidance.ts` exports `trackedPatterns`, `retiredIssues` and `hitPrs`,
  and both `due()` and `guidanceFor` call them
- **clean** — check where you insert (review-enforced), documentation-drift
  tests (review-enforced; none added), dummy and "how" tests (review-enforced),
  refusal tests reach their step, temp directories via `Deno.makeTempDir`, fail
  loud on missing or malformed ledgers, private PR refs never printed, docs and
  usage strings updated, Australian English; the reviewer's optional doc-comment
  nits (module header condition, `@param input`, CLI header, cause text in the
  malformed-line test) are also fixed in this diff

## Test Plan

- `worker/deno/tests/regression_learning_report_test.ts` — new tests, all titled
  "(Issue #5695)": guidance matched per pattern with distinct in-window PR hits
  (other-pattern track and hit, a duplicate hit and an out-of-window hit as
  discriminators); retired guidance; unsupplied versus supplied-empty ledger
  gaps (positive control both ways); no systemic pattern records no guidance
  gap; private review hit counted but not printed; an issue re-tracked to
  another pattern no longer counts for the old one; CLI `--guidance` join and
  bare run; malformed `--guidance` line refused naming the path, `line 2` and
  `not valid JSON`; missing guidance file rejects with `NotFound`; `--guidance`
  with no value refused.
- Red before green: the guidance tests failed before the join existed (8
  failures), and the re-tracked test failed against the first join
  (`issues: [4000]` instead of `[]`); all pass now.
- Existing tests edited: every existing `buildRegressionLearningReport` call
  gains `guidance: null` (the input field is now required); "a systemic pattern
  needs two distinct fix issues" adds `guidance: null` to its expected row. No
  assertion was removed or loosened.
- `.claude/skills/review-fleet-prs/scripts/guidance.ts` `due()` now calls the
  extracted helpers with unchanged behaviour; its existing
  `worker/deno/tests/review_fleet_prs_guidance_3396_test.ts` (9 tests) and
  `worker/deno/tests/review_fleet_prs_learn_3396_test.ts` (4 tests) pass.
- `deno task test:unit` over the report, escaped-regression and both guidance
  test files: 80 passed, 0 failed.
- `./quality.sh < /dev/null` on the final code commit: Result PASSED (config
  integration and checkov skipped by the gate itself).
