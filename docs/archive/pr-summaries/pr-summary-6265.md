## Summary

Added a read-only scoped-review study to `pr-completion-report` (`--study`), a
bounded old/new brief replay over the held-out reviewer corpus, and a dated
report on 112 VibeCoder PRs. The result is **inconclusive**: among
fleet-authored PRs, 2/12 were sent back before and 2/14 after, with more
change-request rounds after (8 against 2). There is no sign that rework fell,
and missed defects could not be measured. Reviewer rollout, finding
adjudications and complete regression history are unavailable, so the report
shows them as unknown, not zero.

Closes #6265

## Spec

### Intent and Rationale

- Measure observed review cycles and the limits of the evidence, instead of
  inferring success from merge rate or from the instructions being present.
- Extend the existing snapshot, lifecycle, regression-learning,
  reviewer-accuracy and shadow code. Live review and merge policy are unchanged.

### Essential Design Decisions

- Missing evidence is null, never a known zero. Every total carries the number
  of PRs it is known for. Zero escapes needs complete, attributed regression
  history, and finding counts need logs that cover the GitHub timeline.
- Finding classes, rebuttals and clean controls need independent evidence.
  Dismissal, approval or merge alone settles nothing.
- Time to green is the first passing `quality` gate that the lifecycle writer
  recorded, so it is an upper bound on when CI went green.
- Public output uses an explicit repository allowlist and withholds finding
  text, defect labels and hosts. Coverage notices go to stderr, because they can
  hold local paths.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@034d376f348b — since
  2026-12-27T20:23:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable.
- This builds on the branch of closed PR #6311. The pre-PR verifier found there
  that time to green read an outcome production never writes; that is fixed
  here.
- No fleet archive was supplied, so local evidence is single-host. The seven
  lifecycle ledgers on `vibe-coder-68615` hold no `quality` gate for a cohort
  PR.
- The paired replay scored nothing: subscription proof was unavailable. On 29
  December 2026 `claude auth status` still reported no sign-in, so it was not
  repeated. No metered fallback was attempted.

## Evidence

- `docs/audits/scoped-review-2026-12-28.md` gives the revisions, denominators,
  uncertainty, exclusions, horizons and commands. The protocol, snapshot,
  report, author and label join, and paired attempt are in
  `docs/evidence/review-study-6265/`.
- Replaying the committed snapshot reproduces `report.json` byte for byte. Its
  `periods` array gives the audit's all-PR period totals.
- The 42 PRs opened from the owner's account have no recorded review, so the
  audit also gives a fleet-authored table. Closing-issue labels give a type for
  only 3/15 before and 6/28 after PRs, too few to compare by task type.
- Backend/CLI change with no visual surface, so there is no screenshot.
- `#6265: Measure whether #6057 scoped PR review reduces rework without missed material defects`

```mermaid
flowchart LR
  G[GitHub and host evidence] --> S[Existing completion snapshot]
  S --> R[Public observational study]
  P[Fixed protocol and adjudications] --> R
  C[Existing held-out corpus] --> B[Bounded old and new brief replay]
  B --> U[Separate controlled result or unknown]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Define a dated bounded before/after cohort of comparable fleet PRs
  using existing review log, lifecycle and GitHub timeline records — evidence:
  `docs/evidence/review-study-6265/protocol.json`,
  `docs/audits/scoped-review-2026-12-28.md`,
  `worker/deno/tests/scoped_review_measurement_test.ts::study half-open windows retain transition and censored PRs`
  — reviewer: partial — reason: the reviewer noted unknown task types and no
  fleet-author check; the audit now has a fleet-authored table, and shows that
  labels cover too few PRs to compare by type
- **met** — Measure per PR and per finding: send-backs, distinct
  material/invalid/duplicate/out-of-scope findings, verified rebuttals,
  unnecessary commits/reviews and CI runs, time to green/merge, confirmed
  escaped regressions/reverts and cost/fleet-hours where recorded — evidence:
  `worker/deno/lib/scoped_review_measurement.ts`,
  `worker/deno/tests/scoped_review_measurement_test.ts::study records reverts by the cutoff without calling them escaped regressions`
  — reviewer: partial — reason: the reviewer found reverts missing and four
  false zeros or misread rounds; all five were fixed after that review, each
  with a test
- **met** — Reuse #5847 held-out fixtures and #6048 shadow records where
  applicable for a bounded comparison of old/new brief with the same actual
  reviewer and budget — evidence: `worker/deno/lib/reviewer_brief_pair.ts`,
  `docs/evidence/review-study-6265/paired.json`,
  `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts::reviewer accuracy: a retry counts against the attempt cap`
  — reviewer: met
- **met** — Deliver reproducible report/queries using existing reporting path,
  with deterministic tests — evidence:
  `worker/deno/commands/pr_completion_report.ts`,
  `worker/deno/tests/pr_completion_report_command_test.ts::pr-completion-report --collect --study prints only the study and sends coverage notices to stderr`
  — reviewer: met
- **unrequested** — `installConsoleRedaction()` in
  `worker/deno/lib/reviewer_accuracy_eval_cli.ts` — reviewer: unrequested —
  reason: the CLI now has an `import.meta.main` entry point so it can be tested,
  and the repository's entry-point check requires redaction there

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — stale "nothing loads it" claim after the shadow gained a
  reader — evidence: `evals/reviewer_shadow/README.md:6` — reason: fixed in this
  diff
- **violation** — the shadow isolation test had been deleted — evidence:
  `worker/deno/tests/reviewer_shadow_6048_test.ts:363` — reason: fixed in this
  diff; restored and extended
- **violation** — `--collect --study` dropped coverage notices — evidence:
  `worker/deno/commands/pr_completion_report.ts:296` — reason: fixed in this
  diff
- **violation** — study failures hid their cause — evidence:
  `worker/deno/commands/pr_completion_report.ts:320` — reason: fixed in this
  diff
- **violation** — the budget check could overwrite the provider's stop reason —
  evidence: `worker/deno/lib/reviewer_accuracy_eval.ts:568` — reason: fixed in
  this diff
- **violation** — docs called the cap provider requests while the code counted
  cases — evidence: `evals/reviewer_accuracy/README.md:205` — reason: fixed in
  this diff; the cap now counts model attempts, retries included
- **violation** — `--collect --study` and the paired CLI had no entry-point
  tests — evidence: `worker/deno/lib/reviewer_accuracy_eval_cli.ts:61` — reason:
  fixed in this diff
- **clean** — dummy and "how" tests, temp-directory isolation, old-shape
  snapshot reads, one owner per rule, regexes on untrusted text, Australian
  spelling, no hidden files or credentials

The worst Spec finding was reverts being collected but not reported. The worst
Standards finding was the deleted isolation test. Both are fixed. The Standards
review ran before the later fixes and was not repeated.

## Test Plan

- `worker/deno/tests/scoped_review_measurement_test.ts` (new): windows and
  cutoffs, duplicate rounds, disproved/blocked/fixed, missing data, log
  coverage, held rounds, escape and revert attribution, period totals and
  privacy. The time-to-green test uses the real lifecycle writer and failed
  before its fix (null instead of 3).
- `worker/deno/tests/pr_completion_report_command_test.ts`: `--study` through
  `--input` and `--collect`, snapshot replay, and failure causes.
- `worker/deno/tests/pr_completion_snapshot_test.ts`: study collection keeps
  logs, sizes, timeline and lifecycle events, and never claims complete history.
- `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`: call, retry and
  time caps, model drift, stop reasons, CLI refusals and exit codes.
- `worker/deno/tests/reviewer_shadow_6048_test.ts`: one existing expectation
  changed. "nothing that reviews, posts or merges can load the shadow" now also
  allows `scoped_review_measurement.ts`, because the issue asks to reuse the
  shadow records. The rest of the rule still holds, and the test now also checks
  that only the reporting command and library refer to the study module.
- No other existing expectation changed. No twinned rule was found.

## Merge verification

- `./quality.sh`: passed on the final code head (`0c137174b`), with config
  integration (no local configuration) and Checkov (tool unavailable) skipped.
  Only this summary changed afterwards.
- Required CI and fleet review: pending.

Not done: a scored old/new brief comparison, any fleet-wide archive analysis,
and finding adjudication. Remaining risk: with those missing and short, unequal
follow-up, the study cannot say whether scoped review misses material defects.
