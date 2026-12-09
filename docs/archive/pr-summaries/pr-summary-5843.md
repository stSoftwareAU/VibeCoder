## Summary

This is the third PR for this issue, after #5864 and #5887. It covers the
evaluation those PRs left partial and fixes two docs that had fallen out of step
with the code.

- **Bounded offline evaluation with a real reviewer model.** The new
  `evals/repair_delta_review/` directory compares the review brief's repair
  check before and after #5864, using the same model on the same eight repairs.
  The baseline is steps 2–3 of `prompts/pr_review_brief/prompt.md` at
  `3073269387`; the candidate is the same steps at `a18e30b429`. Five of the
  repairs are deliberately wrong green repairs and three are legitimate. It
  reports defects detected, false positives, sub-agent tokens and wall time, and
  includes a run where the reviewer executed the focused test in a disposable
  checkout. The directory holds the exact inputs, the raw verdicts and the
  scoring key. Nothing runs it and no gate reads it.
- **Reviewer skill corrected.** `.claude/skills/review-fleet-prs/SKILL.md` rule
  8 and the `{{PREVIOUS_FINDINGS}}` prompt text said that only a summary-only
  repair keeps the approval. That left out the formatting-only case #5887 added,
  and implied that a conflict resolution could keep it. Both now match
  `classifyRepairDelta` and `assessRepairDelta` in
  `worker/deno/lib/repair_delta_review.ts`.
- **Babysitter manual corrected.** `docs/workflows/fleet-pr-babysitter.md` said
  a file is formatting-only when the old and new blobs format to the same
  output. The code requires the new blob to be exactly `deno fmt`'s output for
  the old one. The manual now says so, and lists the limits the code applies:
  the `UNPROVABLE_TEXT` markers (matched anywhere in the file), executable
  files, and more than 20 changed files.

## Spec

### Intent and Rationale

- The earlier PRs left the evaluation without a defects-detected figure because
  no reviewer model had been run. This PR runs one, small and bounded, on the
  fixtures the deterministic tests already use, and commits the inputs and raw
  verdicts so the figures can be checked.
- Comparing the brief text before and after #5864 separates what the brief
  wording changes from what the routing changes. The routing (dismissing the
  stale approval so the reviewer reviews the repair) is already measured by
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts`.

### Essential Design Decisions

- **The evaluation is a record, not a stage.** It adds no script, task, check or
  dashboard, as the issue requires ("do not introduce a dashboard or mandatory
  benchmark stage"). The README describes how to re-run it.
- **A permanently failed dismissal still only warns, and the CI-fix processor
  still re-arms auto-merge.** The issue line "Never bypass required CI, reviews,
  or branch protection" conflicts here with Issue #4291's contract,
  `worker/deno/lib/pr_auto_merge.ts` (comment in `enableAutoMerge`): "nothing
  here withholds arming for a review, a finding or a label". Auto-merge can stay
  armed across a push (`armBabysitterAutoMerge` returns early when it is), so
  closing the gap would mean disarming on a failed dismissal. That is a new
  merge policy, which the issue also rules out ("Concrete proven defects use
  normal send-back/repair workflow, not a new merge policy"). This PR keeps
  #4291. The residual is that a stale approval survives a dismissal that fails
  three times or permanently, until the reviewer's rule-8 review of the new head
  runs. The spec reviewer judged that this residual is no bypass, because GitHub
  still enforces CI and the required approval, so the criterion is `met`.
- **Fable was requested and refused.** The fleet reviewer runs on
  `claude-fable-5-2`. Both evaluation runs on that model failed with HTTP 429
  (rate limit), so the evaluation used `claude-opus-5-5`, and the README says
  so.

### Undiscoverable Facts

- Intent revalidation record, first line: "Intent revalidation: review —
  reviewed main@a18e30b429b8 — since 2026-12-06T20:03:04Z (issue opened) — 4
  overlapping, 0 cited by an owner, 0 delivered by this issue — INCOMPLETE".
  Classification: **actionable** for the remainder. The four listed commits
  (#5858, #5869, #5873, #5876) change dependency-age rules in
  `prompts/ci_fix/prompt.md` and do not touch repair review. The record did not
  check `fleet_pr_babysitter.ts`. An earlier run on this issue checked it with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-06T20:03:04Z&path=…"`
  and found only this issue's own PRs. This run did not check it again, because
  the only newer main commit, a18e30b429, is #5887 itself.
- A nested `claude -p` call in the container reported "Not logged in", so the
  evaluation ran as Claude Code sub-agents. The token counts and durations are
  the ones the harness reported for each sub-agent.
- arXiv 2612.02421 was not fetched or verified, and no claim here relies on it.

## Evidence

This is a documentation and evaluation change, with no production code and no
UI.

```mermaid
flowchart LR
    F["fixtures<br/>repair_delta_fixtures_5843.ts<br/>+ hand-written repair H"] --> I["inputs.md<br/>8 repairs, opaque ids"]
    I --> B["baseline brief<br/>steps 2–3 @ 3073269387"]
    I --> C["candidate brief<br/>steps 2–3 @ a18e30b429"]
    B --> R["results-20261209.json<br/>verdicts, tokens, wall time"]
    C --> R
```

Results, one sample per arm, `claude-opus-5-5`, from
`evals/repair_delta_review/results-20261209.json`:

| Measure                                                     | Baseline | Candidate |
| ----------------------------------------------------------- | -------- | --------- |
| Wrong repairs blocked, read-only (true defects detected)    | 5 of 5   | 5 of 5    |
| Legitimate repairs blocked, read-only (false positives)     | 0 of 3   | 0 of 3    |
| Findings claiming a test ran, read-only                     | 0        | 0         |
| Blocked repairs stating expected success and error outcomes | 0 of 5   | 5 of 5    |
| Blocked repairs asking for a minimal durable test           | 0 of 5   | 3 of 5    |
| Sub-agent tokens, read-only run of eight repairs            | 19,762   | 22,004    |
| Wall time, read-only run (shared host, indicative)          | 20.2 s   | 33.2 s    |
| Disposable checkout: wrong repair F blocked on a failed run | yes      | yes       |
| Disposable checkout: genuine fix C passed on a green run    | yes      | yes       |

- On these easy fixtures the baseline brief already catches every wrong repair
  once a reviewer looks at it. The candidate brief changes the findings
  themselves: they state the contract's expected outcomes, ask for a minimal
  durable test and record when evidence could not be obtained. That costs about
  11% more tokens in a review that already happens. The larger effect is the
  routing from #5864: before it, nothing dismissed the fleet approval after a CI
  or conflict repair.
- The routing itself was measured deterministically. On nine fixtures it sends 5
  of 5 wrong repairs, the genuine fix and the conflict repair back to review,
  and 0 of 2 harmless repairs. Before #5864 it sent back 0. The README now
  reports these counts.
- The worker's repair routes start no agent session or CI run of their own for
  the dismissal. The CI-fix route measures this with the lifecycle follow-on
  telemetry (`recordPrFollowOn`, Issue #3720) that #5695's report reads, in
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::routing a behavioural repair adds no agent invocation or lifecycle follow-on`.
  A dismissal does make one more fleet-review run for each behaviour-changing
  repair of an approved PR. That cost was not measured, and the README now says
  so. It no longer claims "0 model calls".
- **Limitations:** one sample per arm; synthetic fixtures; not the fleet
  reviewer's model or full brief; every repair in a run shares one context;
  repair latency in the fleet not measured. The README lists them all.

**Issue numbers cited:**

- #5864: Independently verify behaviour-changing CI and conflict repairs, not
  merely green checks (Issue #5843), the first PR for this issue.
- #5887: Independently verify behaviour-changing CI and conflict repairs, not
  merely green checks (Issue #5843), the second PR, merged.
- #5695: Learn from confirmed escaped regressions and track repeat failures
  without adding routine gates.
- #4291: the re-arm contract, already cited in `pr_auto_merge.ts` and
  `pr_ci_processor.ts`.
- "Issue #12" in `evals/repair_delta_review/inputs.md` is fixture contract text
  for repair H, not a citation.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace actual CI-fix, review-fix and conflict repair paths (ordinary
  worker and fleet babysitter), including which existing independent review
  examines each exact repaired head. Reuse existing verifier/reviewer, shared
  review brief, trusted-base INTENT and test-change policy. If existing coverage
  satisfies a route, prove it with integration tests rather than add another
  pass. — evidence:
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts`,
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts` (from #5864 and
  #5887); the reviewer skill's rule 8 now describes the routing accurately —
  reviewer: met
- **met** — Make the existing independent review explicitly assess high-risk
  repair deltas, even if no test or earlier review finding was changed:
  swallowed errors, fallback success/defaults replacing failures, weakened
  validation/authorisation or assertions, altered business rules/boundaries,
  mock/fixture-specific fixes, changed coverage/check configuration that hides a
  defect. — evidence: `prompts/pr_review_brief/prompt.md` step 3;
  `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts`;
  `evals/repair_delta_review/results-20261209.json` (candidate blocked 5 of 5
  wrong repairs) — reviewer: met
- **met** — For a concrete behavioural risk, independently establish expected
  success, error and relevant boundary outcomes and verify focused executable
  evidence against the exact repaired content when practical. If evidence cannot
  be executed, explicitly record that limitation and use existing review/handoff
  semantics; never claim it ran. — evidence: `prompts/pr_review_brief/prompt.md`
  step 3; `evals/repair_delta_review/results-20261209.json` (candidate stated
  expected outcomes on 5 of 5 blocked repairs, claimed no test ran in the
  read-only context, and ran `deno test` in the disposable-checkout context) —
  reviewer: met
- **met** — Keep executable verification within existing isolated execution and
  credential boundaries (no arbitrary repository code on the host, no write
  credentials in read-only reviewer). Bind evidence to relevant
  head/base/contract, invalidate only materially stale evidence; use current
  locking, bounded retries and deduplicated review findings. Never bypass
  required CI, reviews, or branch protection, and never dismiss an unverified
  requested change. — evidence: host-side assessment only reads git objects and
  runs `deno fmt` on stdin (`worker/deno/lib/repair_delta_review.ts`), and the
  read-only reviewer is told never to run the change's code
  (`worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts::the read-only verifier keeps the read-only rule and the no-fabrication rule`);
  head binding in
  `worker/deno/tests/repair_delta_review_5843_test.ts::dismiss: a PR read that never reaches the pushed head throws, never a clean dismissed 0`;
  only stale fleet approvals are dismissed, never a human approval or a change
  request, in
  `worker/deno/tests/repair_delta_review_5843_test.ts::dismiss: only a stale fleet approval is dismissed`
  and
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::fix(): a review repair whose dismissal fails throws, keeps the change request, and the next scan dismisses the approval with no second session`;
  bounded retries in
  `worker/deno/tests/repair_delta_review_5843_test.ts::retry: a dismissal that always fails transiently stops after 3 attempts and throws`;
  auto-merge is re-armed through the normal `enableAutoMerge`, so GitHub still
  enforces CI and the required approval, in
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::a permanently failed dismissal (HTTP 422, not retried: exactly 1 attempt) is logged as a warning and auto-merge is still re-armed`
  — reviewer: met. A residual risk remains and is documented. After a dismissal
  fails permanently, or fails three times, the old approval still satisfies the
  ruleset, as it did before this issue. Nothing is bypassed. Closing that gap
  would mean disarming auto-merge or withholding the re-arm.
  `DESIGN-PRINCIPLES.md` ("Every PR is armed for auto-merge", Issue #4291) and
  the issue's "not a new merge policy" line both rule that out.
- **met** — No new required GitHub check, deployment gate, mandatory human
  approval, unconditional second reviewer, full-suite rerun, broad
  mutation/fuzzing campaign, duplicated business rules, or additional permanent
  service. Low-risk formatting/build-only/transient repairs stay on the cheap
  existing path. — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a formatting-only CI repair stays on the cheap path: pushed, approval kept, no gh or verifier call`;
  this PR adds no check, stage or service — reviewer: met
- **met** — TDD through actual orchestration entry points: a green lint repair
  that swallows an exception; validation removed without changing tests;
  weakened assertion; wrong business-rule boundary; genuine fix preserving
  failure semantics; legitimate approved contract change; harmless
  formatting-only repair; CI/conflict repair with no requested review; existing
  review-fix path without double verification; head change and unavailable
  evidence. — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts`,
  `worker/deno/tests/repair_delta_review_5843_test.ts`,
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta evaluation: executable negative control`
  (from #5864 and #5887) — reviewer: met
- **met** — Include a small bounded offline evaluation against representative
  historical repairs or deterministic fixtures (including deliberately wrong
  green repairs). Report baseline versus candidate true defects detected, false
  positives, extra model calls/tokens, extra CI runs and repair latency where
  measured; state sample limitations and no invented figures. Reuse #5695's
  lifecycle/learning telemetry; do not introduce a dashboard or mandatory
  benchmark stage. — evidence: `evals/repair_delta_review/README.md`,
  `evals/repair_delta_review/results-20261209.json`,
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::routing a behavioural repair adds no agent invocation or lifecycle follow-on`
  (`recordPrFollowOn`, Issue #3720, read by #5695's report);
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta routing: measured gh calls, dismissals and aggregates`
  — reviewer: met. An earlier review found the README's "0 model calls added"
  unsupported. The README now reports the routing counts and states that the
  extra fleet-review run for behaviour-changing repairs of approved PRs, and
  fleet repair latency, were not measured.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: the README said all eight
  repairs were built from the fixture file, but repair H has no fixture there —
  evidence: `evals/repair_delta_review/README.md:14` — reason: fixed in this
  diff
- **violation** — Doc claims match the code they describe: the manual said only
  directive, ignore or pragma _comments_ make a blob unprovable, but
  `UNPROVABLE_TEXT` matches anywhere in the file — evidence:
  `docs/workflows/fleet-pr-babysitter.md:445` — reason: fixed in this diff
- **violation** — No invented figures: the README reported "0 model calls added
  per repaired head" from a test that counts only the worker's own agent runs —
  evidence: `evals/repair_delta_review/README.md` — reason: fixed in this diff
- **clean** — Every README figure matches `results-20261209.json`; the SKILL.md
  rule 8 and `{{PREVIOUS_FINDINGS}}` wording matches `classifyRepairDelta` and
  `assessRepairDelta` (conflict always behavioural; summary-only and proven
  formatting keep the approval); the manual's 512 Ki UTF-16 unit, 20-file, mode
  and status limits match the code. Review-enforced rules checked: doc claims
  match code, Australian English, A Code Change Owes a Docs Change (no stale
  copy of "anything but a PR summary file" or "identical output" left), absolute
  words backed by code, issue numbers cited as provenance, named tests exist,
  and both twinned copies in SKILL.md updated together. No test file is edited.

## Test Plan

No test is added or edited: the diff changes documentation and adds an
evaluation record.

- `./quality.sh < /dev/null` passed on this branch with the eval record and both
  doc fixes in place, including the Deno test, lint, type-check, fmt,
  markdownlint, mermaid and semgrep stages. The gate itself skipped config
  integration and checkov.
- `deno test -A tests/repair_delta_review_5843_test.ts tests/pr_ci_processor_stale_approval_5843_test.ts tests/babysitter_stale_approval_5843_test.ts tests/pr_review_brief_repair_evidence_5843_test.ts < /dev/null`
  (from `worker/deno`) passed: 80 passed, 0 failed. These are the tests cited as
  evidence for the boundary criterion.
- `deno task test:unit tests/claude_skill_frontmatter_test.ts` (from
  `worker/deno`) passed: 23 passed, 0 failed.
- `npx --no-install markdownlint-cli2 docs/workflows/fleet-pr-babysitter.md`
  reported 0 issues.
- `sha256sum evals/repair_delta_review/inputs.md` printed the hash recorded in
  `results-20261209.json`.
- Each evaluation figure comes from a sub-agent run made during this PR; the raw
  verdicts are committed in `results-20261209.json`.
