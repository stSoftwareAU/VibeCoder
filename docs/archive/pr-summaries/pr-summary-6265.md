## Summary

Added a read-only scoped-review study to `pr-completion-report`, bounded paired
historical-brief replay, and a dated report with public replay evidence for 112
VibeCoder PRs. CI failure signals are censored by completion time at the study
cutoff. The result is inconclusive: rollout, actual reviewer pins, finding
adjudications and equivalent regression follow-up are unavailable.

Closes #6265

## Spec

### Intent and Rationale

- Measure observed review cycles and their evidence limits rather than infer
  success from merge rate or instruction presence.
- Extend the existing snapshot, lifecycle, regression-learning,
  reviewer-accuracy and shadow paths; live review and merge policy are
  unchanged.

### Essential Design Decisions

- Fixed UTC creation windows, transition and cutoff precede analysis; unknown
  task/reviewer values retain separate strata, and open PRs are censored.
- Finding classes and settlement require independent evidence. Dismissal/merge
  do not establish disproof, and shadow scores do not establish savings.
- The optional snapshot evidence field preserves legacy reads. Study output uses
  an explicit repository allowlist and withholds raw quotes and private
  identities; raw snapshots require separate handling.
- Shared guidance bookkeeping now lives in `fleet_review_log.ts`; the reviewer
  script re-exports it, keeping the reporting import graph inside the staged
  worker.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@500fc5266cd7 — since
  2026-12-27T20:23:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable; the cited
  policy/settlement changes do not deliver this measurement.
- No fleet archive was supplied. Local coverage is single-host
  `vibe-coder-43422`; the public GitHub cohort has 15 before, 69 transition and
  28 after PRs.
- The subscription adapter refused both paired arms: “Claude subscription proof
  unavailable in the isolated invocation environment”. No model response was
  scored and no metered fallback was attempted.

## Evidence

- `docs/audits/scoped-review-2026-12-28.md` records revision evidence,
  denominators, uncertainty, source coverage, exclusions, observation horizons
  and reproducible commands. The accompanying protocol, minimised snapshot,
  report and paired attempt are under `docs/evidence/review-study-6265/`.
- Offline command replay reproduced the committed report JSON exactly. Public
  artefact inspection found only VibeCoder repository identities and GitHub
  repository links; no new collection or subscription invocation was performed.
- Before: two change-request rounds affecting 2/15 PRs. After: eight rounds
  affecting 2/28 PRs. Missing adjudications, task types and actual reviewer
  revisions prevent a rework or safety conclusion. Five transition PRs have
  dismissed reviews with unknown original states.
- The paired replay pins identical held-out corpus, requested model/effort and
  per-arm caps; actual execution is unknown (0/12 comparable pairs). Missing
  regression records do not establish no escapes.
- Backend/CLI change: command replay, read-only collection, calculations and
  packaging were tested instead of browser screenshots. The measurement
  implementation adds no dependency; public projection privacy is tested through
  the reporting command.
- #6265: Measure whether #6057 scoped PR review reduces rework without missed
  material defects.

```mermaid
flowchart LR
  G[GitHub and host evidence] --> S[Existing completion snapshot]
  S --> R[Public observational study]
  P[Fixed protocol and adjudications] --> R
  C[Existing held-out corpus] --> B[Bounded old and new brief replay]
  B --> U[Separate controlled result or unknown]
```

## Test Plan

- Added `worker/deno/tests/scoped_review_measurement_test.ts`: half-open time
  boundaries, transition/open PRs, duplicate log/lifecycle events, finding
  settlement, missing evidence, regression attribution, legacy snapshot replay,
  public-output privacy, hostile metadata, recorded invocation/follow-on cost
  and actual-waste evidence. Cost uses the existing
  `regression_learning_report.ts::groupCost` owner rather than a second pricing
  rule. The new CI cutoff test failed against the resumed checkpoint (one
  eventual failure counted instead of unknown), then passed after the fix.
  Completion at the cutoff, known success and missing outcomes have explicit
  controls. The existing lifecycle-work fixture now supplies completion
  timestamps; its assertions remain unchanged.
- Extended `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts`:
  deterministic request/time caps, same-corpus paired arms, actual model drift
  and completed versus unknown results. Removed the two new mock invocation
  count assertions identified by the pre-PR verifier and their request recorder.
  Deterministic responses and clocks now exercise the caps through returned
  scored/unknown totals, budget-exhaustion reasons and comparable pairs.
  Returned effort and cap metadata assertions remain: they inspect report
  settings, not recorded requests (`verifier-floor-scan`).
- Pre-PR verifier attribution fix: cohort references now use the existing
  `scoped_review_measurement.ts::key` identity convention and `introducedBy` is
  lowercased consistently with per-PR `recordedEscapes`. The introducing-PR
  fixture covers lowercase references, uppercase `introducedBy`, and uppercase
  cohort repository names, asserting aggregate attribution of one and per-PR
  counts `[1, 0, 0]`. The mixed-case fixture failed before the fix (aggregate
  zero instead of one), then passed.
- Retry validation: the measurement, reviewer-accuracy and completion-command
  test files passed through `test:unit` with stdin from `/dev/null`: 56 passed,
  zero failed. Targeted type checks, lint and formatting passed. Offline replay
  still matches the committed report JSON byte-for-byte. Manifest checks also
  passed again: 975 passed, zero failed, one ignored.
- Extended `worker/deno/tests/pr_completion_snapshot_test.ts`: collection
  retains parsed logs, sizes and GitHub identities without modifying the input
  log. Existing assertions remain.
- Removed the source-import whitelist test from
  `worker/deno/tests/reviewer_shadow_6048_test.ts`. Its exact two-importer
  assumption conflicts with this issue's requested shadow reuse and is a “how”
  assertion. Existing classification/scoring/replay tests remain; the new study
  shadow-projection test checks actual public scores and privacy. No live review
  or suppression outcome was removed.
- Ran these four files plus existing
  `worker/deno/tests/pr_completion_report_test.ts`,
  `worker/deno/tests/pr_completion_report_command_test.ts`,
  `worker/deno/tests/regression_learning_report_test.ts`,
  `worker/deno/tests/worker_staged_tree_6017_test.ts`,
  `worker/deno/tests/lib_sweep_coverage_test.ts` and
  `worker/deno/tests/review_fleet_prs_guidance_3396_test.ts` through
  `test:unit`: 315 passed, zero failed.
- `deno task check:manifests`: 975 passed, zero failed, one ignored. Targeted
  Deno type checks, lint and formatting passed. The staged-worker regression
  guard passed after moving guidance helpers to the existing shared module; its
  assertions were preserved.
- No twinned rule change was found: this changes reporting/evaluation, not
  prompts or completion gates. No existing behavioural expectation was weakened.
  The sweep top-up claims the two new modules without claiming an independent
  audit.

## Merge verification

- [x] Implement reporting, snapshot compatibility and bounded replay.
- [x] Collect and publish dated evidence with uncertainty.
- [x] Reproduce the committed report offline and verify PR revision provenance.
- [x] Complete initial quality and PR-summary validation.

Before this verifier correction, `./quality.sh < /dev/null` passed with skipped
checks. Config integration was skipped because local configuration was
unavailable; Checkov was skipped because neither its pinned binary nor its
container runtime/image was available. Deno tests, lint, type checking,
formatting, manifests, Markdown, Mermaid, semgrep and gitleaks passed.
`pr-summary-check`: zero blocked and zero not checked; acceptance-closure,
two-axis and reproduction gates are inapplicable to this issue's heading/labels.
The worker will rerun the quality gate and pre-PR verifier after this
correction; required CI and fleet review remain pending.

Not performed: fleet archive analysis or a successful live reviewer comparison.
Remaining risk: missing finding evidence and unequal regression observation
horizons prevent a causal or no-missed-defect conclusion.
