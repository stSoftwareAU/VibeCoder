## Summary

This follow-up to #5864 narrows the stale-approval race and adds the
orchestration-entry tests that #5864 left partial.

- **One owner for the retry.** `dismissStaleApprovalsWithRetry` in
  `worker/deno/lib/repair_delta_review.ts` makes up to
  `STALE_APPROVAL_DISMISS_ATTEMPTS` (3) attempts. It retries a transient `gh`
  failure with back-off. The babysitter's own constant and inline
  `retryWithBackoff` wrapper are removed, and all four routes now call the
  helper: the babysitter and the worker's CI-fix, merge-conflict and review-fix
  processors. Before this change the three worker processors made a single
  attempt, so any transient `gh` failure left the stale fleet approval standing.
- **Wrong repairs through the entry point.** Four wrong repairs now run through
  `finishBabysitterRepair`: removed validation, a weakened assertion, a moved
  boundary and a check-config exclusion. So does a genuine fix. Before, only the
  swallowed exception and the approved contract change ran there.
- **Formatting-only repairs stay on the cheap path.** `assessRepairDelta` now
  keeps an approval when every changed TS/JS/JSON file is an in-place edit
  whose old and new blobs format identically under `deno fmt --no-config`
  (stdin, an empty temporary directory, no repository code run). Anything the
  formatter cannot prove stays behavioural. Before, a re-indent dropped the
  approval and waited for a re-review.
- **Cost measured through #5695's lifecycle telemetry.** A CI-processor test
  compares a routed behavioural repair with a summary-only one. Both record
  exactly one `ci_fix` lifecycle follow-on with the same telemetry entries and
  the same agent call count. Only the behavioural one dismisses the approval.

Some criteria are still partial (see Acceptance Criteria). Part of #5843.

## Spec

### Intent and Rationale

- The reviews of #5864 left the worker processors' single-attempt dismissal as
  the main residual. Retrying through the owner module closes it for transient
  failures without adding a gate, a record or another reviewer.
- #5864 asserted "no extra agent call or CI run" by construction. This PR
  measures it at the CI processor's entry point, through the lifecycle follow-on
  producer that #5695's learning report reads (`recordPrFollowOn`).

### Essential Design Decisions

- **A final dismissal failure still only warns, and the CI-fix processor still
  re-arms auto-merge.** Issue #4291's contract
  (`worker/deno/lib/pr_ci_processor.ts`, comment above the re-arm) is that no
  label, review or finding withholds the re-arm. The issue's "never bypass
  required CI, reviews" does not authorise undoing that contract, so this PR
  does not withhold the re-arm. That leaves a residual: a `gh` failure that
  outlasts three attempts, or a permanent one, leaves the approval standing
  until the reviewer's rule-8 review of the new head. The criterion stays
  `partial`.
- **Formatting-only is proven by a formatter, not by a text matcher.** #5864's
  whitespace-insensitive diff failed open on string literals and Python/YAML
  indentation (**Writing a gate over text** in `CODING-STANDARDS.md`). Here
  `deno fmt` parses each blob and prints it canonically. It keeps string and
  template-literal contents, and two blobs count as formatting-only only when
  the outputs are identical. Python, YAML, a parse error, a timeout, a blob over
  512 KiB, a mode change, an added or deleted file, and any file mixed with a
  behavioural edit stay behavioural. A conflict resolution is still always
  behavioural. `deno fmt` keeps a JSON object's line layout as written, so
  re-wrapping a JSON object is still routed (fail-closed). Build-only changes
  (lockfiles, workflows) are still routed, because they change what runs.
- **No sleep seam on the processors.** `defaultSleep` in
  `worker/deno/lib/retry.ts` already skips the back-off under `deno test` (Issue
  #4347), so the processor tests stay fast without a test-only field.

### Undiscoverable Facts

- Intent revalidation record, first line: "Intent revalidation: review —
  reviewed main@e840745b154c — since 2026-12-06T20:03:04Z (issue opened) — 4
  overlapping, 0 cited by an owner, 0 delivered by this issue — INCOMPLETE".
  - The four listed commits change dependency-age rules in
    `prompts/ci_fix/prompt.md` and do not touch repair review.
  - The record did not check `fleet_pr_babysitter.ts`, so it was checked here
    with
    `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-06T20:03:04Z&path=<file>"`
    for `worker/deno/commands/fleet_pr_babysitter.ts`,
    `worker/deno/lib/babysitter_review_verifier.ts` and `INTENT.md`. The only
    hit is e840745b154c, this issue's own PR #5864.
  - Classification: **actionable** for the remainder #5864 left partial.
  - This run's record, first line: "Intent revalidation: review — reviewed
    main@25a47e0cbeb3 — since 2026-12-06T20:03:04Z (issue opened) — 4
    overlapping, 0 cited by an owner, 0 delivered by this issue — INCOMPLETE".
    It lists the same four dependency-age commits, so the classification stands.
- arXiv 2612.02421 was not fetched or verified. No claim here relies on it.

## Evidence

This is a backend change; there is no UI.

```mermaid
flowchart TD
    R["CI, conflict or review-fix repair pushed<br/>(babysitter or worker processor)"] --> C{"classify the repair's own delta"}
    C -->|"no change, or only a PR summary file"| K["approval kept, no gh calls"]
    C -->|"behavioural, conflict or unreadable"| D["dismissStaleApprovalsWithRetry<br/>up to 3 attempts, transient errors retried"]
    D -->|"dismissed"| V["reviewer's rule-8 review of the repaired head"]
    D -->|"final failure"| W["warning: the approval stands<br/>(review repair in the babysitter: throws, retried next scan)"]
```

**Offline evaluation.** The deterministic evaluation from #5864,
`worker/deno/tests/repair_delta_review_eval_5843_test.ts`, is unchanged. Its
fixtures moved to `worker/deno/tests/support/repair_delta_fixtures_5843.ts` so
the babysitter tests can share them. This PR adds the entry-point and telemetry
measurements:

| Measure                                               | Baseline (base branch)           | Candidate (this PR)                       |
| ----------------------------------------------------- | -------------------------------- | ----------------------------------------- |
| Wrong repairs routed through `finishBabysitterRepair` | 5 of 5 (only 1 ran at the entry) | 5 of 5 run at the entry, all routed       |
| Genuine fix through `finishBabysitterRepair`          | not run at the entry             | proceeds (pushed) and re-enters review    |
| Worker processors' dismissal after one transient 502  | approval stands (1 attempt)      | approval DISMISSED (2 attempts)           |
| Agent calls / `ci_fix` follow-ons, behavioural vs low | not measured                     | equal (1 follow-on each, same call count) |
| Harmless repairs routed (false positives), eval set   | 1 of 2 (the re-indent)           | 0 of 2                                    |
| Formatting-only babysitter repair: gh / verifier calls | dismissal PUT, re-review needed  | 0 gh calls, 0 verifier calls, approval kept |

- The baseline for the worker processors comes from the base code: a single
  `dismissStaleApprovalsAfterRepair` call inside a try/catch that only warns.
- **Limitations.** "Routed" still means "re-enters the existing review", not
  "defect detected", because the reviewer model was not run. Tokens are compared
  only as equal lifecycle telemetry entries, since the harness reports no real
  usage. The formatting check adds two local `deno fmt` runs per eligible file
  and no model call or CI run; its time was not measured. Repair latency was not measured. The samples are synthetic fixtures,
  not historical repairs.

**Issue numbers cited:**

- #5864: Independently verify behaviour-changing CI and conflict repairs, not
  merely green checks (Issue #5843) (the earlier PR for this issue).
- #5695: Learn from confirmed escaped regressions and track repeat failures
  without adding routine gates.
- #4291: the re-arm contract, already cited in `pr_ci_processor.ts`.
- #4347: no back-off sleep under `deno test`, already cited in `retry.ts`.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace actual CI-fix, review-fix and conflict repair paths
  (ordinary worker and fleet babysitter), including which existing independent
  review examines each exact repaired head — evidence:
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::a transient dismissal failure is retried and the stale approval ends DISMISSED`,
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts::a transient dismissal failure is retried and the stale approval ends DISMISSED`,
  `worker/deno/tests/pr_merge_conflict_processor_test.ts::processMergeConflict - a transient dismissal failure is retried and the stale approval ends DISMISSED (Issue #5843)`
  — reviewer: partial — reason: a failure that outlasts the retries still only
  warns, and the CI-fix processor still re-arms auto-merge. Withholding the
  re-arm would break #4291's contract (see Essential Design Decisions).
- **met** — Make the existing independent review explicitly assess high-risk
  repair deltas, even if no test or earlier review finding was changed —
  evidence: `prompts/pr_review_brief/prompt.md` step 3,
  `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts` — reviewer:
  met
- **met** — For a concrete behavioural risk, independently establish expected
  success, error and relevant boundary outcomes and verify focused executable
  evidence against the exact repaired content when practical — evidence:
  `prompts/pr_review_brief/prompt.md` step 3,
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta evaluation: executable negative control`
  — reviewer: met — reason: the reviewer notes the brief is reviewer
  instructions that no test runs the model against
- **partial** — Keep executable verification within existing isolated execution
  and credential boundaries — evidence:
  `worker/deno/tests/repair_delta_review_5843_test.ts` (three retry tests:
  transient then success, persistent transient, permanent) — reviewer: partial —
  reason: "invalidate only materially stale evidence" is not met, because any
  non-summary change drops the approval (fail-closed by **Writing a gate over
  text**). The final-failure residual above also remains.
- **partial** — No new required GitHub check, deployment gate, mandatory human
  approval, unconditional second reviewer, full-suite rerun, broad
  mutation/fuzzing campaign, duplicated business rules, or additional permanent
  service — evidence:
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::routing a behavioural repair adds no agent invocation or lifecycle follow-on`
  — reviewer: partial — reason: no agent call or CI run is added (measured), but
  formatting-only and build-only repairs lose the approval and wait for the
  re-review
- **partial** — TDD through actual orchestration entry points — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a CI repair that removes validation without changing tests dismisses the stale approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a CI repair that weakens an assertion dismisses the stale approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a CI repair that moves a business-rule boundary dismisses the stale approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a genuine CI fix that keeps the failure semantics proceeds and re-enters review`
  — reviewer: partial — reason: the outcome asserted is routing into review, not
  the reviewer's verdict (a model). A formatting-only repair is routed rather
  than kept cheap. Unavailable executable evidence is covered only as an
  unreadable delta.
- **partial** — Include a small bounded offline evaluation against
  representative historical repairs or deterministic fixtures — evidence:
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts`,
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::routing a behavioural repair adds no agent invocation or lifecycle follow-on`
  — reviewer: partial — reason: the reviewer judged that #5695 telemetry is not
  reused. This PR now compares lifecycle follow-ons, but tokens are compared
  only as equal telemetry entries, latency is not measured, and the samples are
  synthetic.
- **unrequested** — The worker processors now retry the dismissal up to three
  times with back-off — reviewer: unrequested — reason: the issue's "bounded
  retries"; a transient `gh` failure now adds back-off latency to those runs

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Nothing exists only for a test to read: a `staleApprovalSleep`
  field on the three processor deps was set only by tests — evidence:
  `worker/deno/lib/pr_ci_processor.ts:443` — reason: fixed in this diff (removed
  from all three processors; `retry.ts` already skips the back-off under
  `deno test`)
- **violation** — An edited expectation must still go red without its guard: the
  renamed "HTTP 422, not retried" feedback test asserted no attempt count —
  evidence:
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts:332` —
  reason: fixed in this diff (asserts exactly 1 PUT)
- **violation** — The same, for the renamed merge-conflict test — evidence:
  `worker/deno/tests/pr_merge_conflict_processor_test.ts:4441` — reason: fixed
  in this diff (asserts exactly 1 PUT)
- **clean** — The reviewer found these compliant:
  - Review-enforced rules: avoid over-engineering, DRY/one owner (the
    babysitter's constant moved to its owner), dead-code removal, check where
    you insert, dummy and "how" tests, and prose about the PR's own change (the
    docs' "every route" claim matches the four callers).
  - Every changed call site has a transient-then-success test.
  - The helper's three outcomes are each reached.
  - No named-but-absent test, no workflow change, and Australian English.
  - Optional notes, also fixed: separate temp directories in the telemetry test,
    an exact sleep count, and literal `3` in the babysitter assertions.

## Test Plan

**Added**

- `worker/deno/tests/repair_delta_review_5843_test.ts`: three retry tests of
  `dismissStaleApprovalsWithRetry`.
  - One transient 502 ends DISMISSED after 2 PUTs and 1 back-off.
  - A persistent 502 makes 3 PUTs and rejects with the 502 cause.
  - A permanent 403 makes 1 PUT and no back-off, and the approval stays.
- `worker/deno/tests/babysitter_stale_approval_5843_test.ts`: the four
  wrong-repair tests named above, and the genuine-fix test, all through
  `finishBabysitterRepair`.
- `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts`: transient
  retry, persistent transient failure (3 attempts, warning, auto-merge
  re-armed), and the lifecycle telemetry comparison.
- A transient-retry test each in
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts` and
  `worker/deno/tests/pr_merge_conflict_processor_test.ts`.
- `worker/deno/tests/support/repair_delta_fixtures_5843.ts`: the evaluation's
  fixtures, moved unchanged.
- `worker/deno/tests/repair_delta_review_5843_test.ts`: the formatting-only
  evasion table, nine variants that each stay behavioural: an operator change
  hidden in a reformat, a commented-out statement, template-literal
  whitespace, a dropped statement-separating semicolon, a reformat beside a
  behavioural edit, a YAML re-indent, a file that no longer parses, a deleted
  file, and a JSON value change hidden in a reformat. Also: a JSON spacing
  change and a quote-style change are low-risk; an unavailable formatter fails
  closed (2 formatter calls, behavioural); a formatting-only conflict repair
  stays behavioural with no formatter call; a mode-only change is behavioural.

**Edited existing tests**

- The "failed dismissal" test in each of the three processor suites now names
  its permanent HTTP 422 failure and asserts exactly 1 PUT. Its earlier
  assertions are kept: warning logged, approval APPROVED, and (CI) auto-merge
  re-armed. Nothing was removed.
- `worker/deno/tests/babysitter_stale_approval_5843_test.ts`: `makeClone` takes
  optional extra files, existing callers unchanged. The attempt-count assertions
  compare against a literal `3` instead of the deleted babysitter constant, so
  the expected value stays the same.
- `worker/deno/tests/repair_delta_review_eval_5843_test.ts`: imports its
  fixtures from the support module. The `formatting-only` fixture now expects
  `low`, and the aggregates expect 0 false positives and both harmless repairs
  kept (was 1 and 1). It also asserts the fixture makes 0 dismissals and 0 gh
  calls. This is the intended behaviour change. The wrong-repair, genuine-fix
  and conflict assertions are unchanged, and the new expectations go red on the
  base code.
- `worker/deno/tests/repair_delta_review_5843_test.ts`: "a pure re-indent of a
  TypeScript file is behavioural" is now "… is formatting-only, so low-risk",
  for the same reason. The string-literal and Python re-indent tests are
  unchanged and still assert behavioural.
- `worker/deno/tests/babysitter_stale_approval_5843_test.ts`: "a whitespace-only
  re-indent is routed and dismisses the stale approval" is now "a
  formatting-only CI repair stays on the cheap path". It asserts 1 push, 0
  PUTs, 0 review reads, 0 verifier calls and the approval kept. The conflict
  test that uses the same re-indent still asserts the dismissal.

**Results on the final head**

- The five 5843 suites (repair delta, evaluation, babysitter, CI and feedback
  processors) passed: 61 tests, 0 failed. `pr_merge_conflict_processor_test.ts`
  passed: 122 tests, 0 failed.
- Every suite for the changed modules passed: 71 files (`pr_ci_processor*`,
  `pr_feedback_processor*`, `pr_merge_conflict_processor*`,
  `fleet_pr_babysitter*`, `babysitter_*`, `repair_delta_review*` and
  `pr_review_brief*`), 1139 tests, 0 failed.
- `deno fmt`, `deno lint` and `deno check` are clean on the changed files.
- `deno task pr-summary-check` reported 0 gates blocked and 0 not checked.
- After the merge of main at 25a47e0cbe, `deno task test:unit < /dev/null`
  passed in full. The parallel pass ran 38,604 tests with 0 failed and 4
  ignored. The serial pass ran 975 tests with 0 failed and 2 ignored.
- `./quality.sh < /dev/null` passed on this head, including the Deno test stage.
  The gate itself skipped config integration and checkov.
