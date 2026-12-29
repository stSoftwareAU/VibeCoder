## Summary

Added a read-only scoped-review study to `pr-completion-report` (`--study`), a
bounded old/new brief replay over the held-out reviewer corpus, and a dated
report on 112 VibeCoder PRs. The result is **inconclusive**: among
fleet-authored PRs, 2/12 were sent back before and 2/14 after, or 1/12 and 2/14
counting only reviews made within each period. Most reviews of the before PRs
came after that period ended, so the wider comparison mixes review regimes.
There is no sign that rework fell, and missed defects could not be measured.
Reviewer rollout, finding adjudications and complete regression history are
unavailable, so the report shows them as unknown, not zero.

Closes #6265

## Spec

### Intent and Rationale

- Measure observed review cycles and the limits of the evidence, instead of
  inferring success from merge rate or from the instructions being present.
- Extend the existing snapshot, lifecycle, regression-learning,
  reviewer-accuracy and shadow code. Live review and merge policy are unchanged.

### Essential Design Decisions

- Missing evidence is null, never a known zero. Every total carries the number
  of PRs it is known for. Zero escapes needs complete, readable regression
  history attributed to PRs, and finding counts need logs that cover a complete
  GitHub timeline.
- PR creation selects the period. `inPeriod` counts only the reviews made before
  that period ended, beside the counts to the cutoff. `fleetPeriods` gives the
  totals for PRs opened by fleet accounts.
- Finding classes, rebuttals and clean controls need independent evidence.
  Dismissal, approval or merge alone settles nothing. A clean PR that was
  wrongly sent back still counts as a clean control.
- `FAILED_RUN_CONCLUSIONS` in `worker/deno/lib/pr_completion_report.ts` now owns
  which CI conclusions are failures; both places in
  `worker/deno/lib/pr_completion_snapshot.ts` and the study use it.
- The report command loads the study only for `--study`, so the worker process
  that reviews PRs does not load the reviewer shadow.
- Time to green is the first passing `quality` gate that the lifecycle writer
  recorded, so it is an upper bound on when CI went green.
- Public output uses an explicit repository allowlist and withholds finding
  text, defect labels and hosts. Coverage notices go to stderr, because they can
  hold local paths.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@b51e2b1355b4 — since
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
  `periods` array gives the audit's all-PR totals and `fleetPeriods` its
  fleet-authored ones.
- 16 of the before PRs' 20 review rounds came at or after 22 December 00:00Z,
  six of them after #6057 merged. The in-period counts were added after the
  outcome analysis, and the audit says so.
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
  — reviewer: partial — reason: the reviewer's one code gap was that the
  fleet-only table was a manual join; the report now computes it as
  `fleetPeriods`. Its other gaps, deployed revision and task type, are evidence
  the issue allows to be unknown
- **met** — Measure per PR and per finding: send-backs, distinct
  material/invalid/duplicate/out-of-scope findings, verified rebuttals,
  unnecessary commits/reviews and CI runs, time to green/merge, confirmed
  escaped regressions/reverts and cost/fleet-hours where recorded — evidence:
  `worker/deno/lib/scoped_review_measurement.ts`,
  `worker/deno/tests/scoped_review_measurement_test.ts::study records reverts by the cutoff without calling them escaped regressions`
  — reviewer: partial — reason: the reviewer found four inputs that gave a wrong
  known value (an escape attributed to a commit, an unreadable regression
  record, logs with no timeline, a contradictory adjudication). None changed the
  study's figures; all four were fixed after that review, each with a test. Most
  outcomes stay unknown for lack of evidence
- **met** — Reuse #5847 held-out fixtures and #6048 shadow records where
  applicable for a bounded comparison of old/new brief with the same actual
  reviewer and budget — evidence: `worker/deno/lib/reviewer_brief_pair.ts`,
  `docs/evidence/review-study-6265/paired.json`,
  `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts::reviewer accuracy: a retry counts against the attempt cap`
  — reviewer: partial — reason: evidence only; 0/12 pairs were scored because
  subscription proof was unavailable, and the issue asks for unknown in that
  case
- **met** — Deliver reproducible report/queries using existing reporting path,
  with deterministic tests — evidence:
  `worker/deno/commands/pr_completion_report.ts`,
  `worker/deno/tests/pr_completion_report_command_test.ts::pr-completion-report --collect --study prints only the study and sends coverage notices to stderr`
  — reviewer: met
- **unrequested** — `installConsoleRedaction()` in
  `worker/deno/lib/reviewer_accuracy_eval_cli.ts` — reviewer: unrequested —
  reason: the CLI now has an `import.meta.main` entry point so it can be tested,
  and the repository's entry-point check requires redaction there
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-6265.json` —
  reviewer: unrequested — reason: the repository's sweep ledger must claim every
  new library module
- **unrequested** — guidance lookups moved from
  `.claude/skills/review-fleet-prs/scripts/guidance.ts` to
  `worker/deno/lib/fleet_review_log.ts` — reviewer: unrequested — reason: the
  study reuses the regression report, whose imports must stay inside the staged
  worker; behaviour is unchanged

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the per-arm caps passed into each request had no test —
  evidence: `worker/deno/lib/reviewer_accuracy_eval.ts:592` — reason: fixed in
  this diff; both new tests were seen failing with the argument removed
- **violation** — a paired-replay test ran against the real clock — evidence:
  `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts:507` — reason: fixed in
  this diff
- **violation** — three outcomes had no test: the default new brief, a cutoff
  before the windows end, and an invalid shadow label — evidence:
  `worker/deno/lib/scoped_review_measurement.ts:154` — reason: fixed in this
  diff
- **violation** — logs with no timeline counted as complete — evidence:
  `worker/deno/lib/scoped_review_measurement.ts:245` — reason: fixed in this
  diff
- **violation** — three unused re-exports — evidence:
  `.claude/skills/review-fleet-prs/scripts/guidance.ts:35` — reason: fixed in
  this diff
- **violation** — the second replay arm overwrote the first arm's saved results
  — evidence: `worker/deno/lib/reviewer_brief_pair.ts:32` — reason: fixed in
  this diff
- **violation** — the worker loaded the reviewer shadow through the report
  command, which the isolation test missed — evidence:
  `worker/deno/tests/reviewer_shadow_6048_test.ts:378` — reason: fixed in this
  diff; a new test walks the static imports
- **violation** — a third copy of `median` — evidence:
  `worker/deno/lib/scoped_review_measurement.ts:119` — reason: fixed in this
  diff
- **clean** — dummy and "how" tests, temp-directory isolation, old-shape
  snapshot reads, regexes on untrusted text, failure reasons, privacy,
  Australian spelling, no hidden files or credentials

Both reviewers last ran on the diff before their own findings were fixed; those
fixes were checked by tests and by reading the diff, not by a further review.
The worst Spec finding was that most before-period reviews came after the period
ended. The worst Standards finding was the overwritten replay results.

## Test Plan

- `worker/deno/tests/scoped_review_measurement_test.ts` (new): windows and
  cutoffs, in-period reviews, duplicate rounds, disproved/blocked/fixed, missing
  data, log coverage, held rounds, clean controls, escape and revert
  attribution, period and fleet totals and privacy. The time-to-green test uses the real lifecycle writer and failed
  before its fix (null instead of 3).
- `worker/deno/tests/pr_completion_report_command_test.ts`: `--study` through
  `--input` and `--collect`, snapshot replay, configured fleet accounts and
  failure causes.
- `worker/deno/tests/pr_completion_snapshot_test.ts`: study collection keeps
  logs, sizes, fleet-author flags, timeline and lifecycle events, and never
  claims complete history.
- `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts` and
  `worker/deno/tests/capability_security_eval_provider_test.ts`: call, retry and
  time caps, saved progress across both arms, model drift, stop reasons, CLI
  refusals and exit codes.
- `worker/deno/tests/reviewer_shadow_6048_test.ts`: one existing expectation
  changed. "nothing that reviews, posts or merges can load the shadow" now also
  allows `scoped_review_measurement.ts`, because the issue asks to reuse the
  shadow records. The list is still exact, and a new test follows the static
  imports of the worker and the review skill and finds neither the shadow nor
  the study.
- No other existing expectation changed.

## Merge verification

- `./quality.sh` at `0e2fa71bc`: failed on the type check alone, for two type
  errors in one new test. Every other stage passed, with config integration (no
  local configuration) and Checkov (tool unavailable) skipped. After the
  one-annotation fix the whole-tree type check, format, lint and that test file
  passed.
- Required CI and fleet review: pending.

Not done: a scored old/new brief comparison, any fleet-wide archive analysis,
and finding adjudication. Remaining risk: with those missing and short, unequal
follow-up, the study cannot say whether scoped review misses material defects.
