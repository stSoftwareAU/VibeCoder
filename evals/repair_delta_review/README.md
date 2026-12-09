# Repair-review evaluation (Issue #5843)

A small, one-off offline evaluation of the repair check in step 3 of the shared
review brief, `prompts/pr_review_brief/prompt.md`. It is not a stage: nothing
runs it, and no gate reads its result.

## Method

- **Arms.** Baseline is steps 2–3 of the brief at commit `3073269387`, before
  #5864 added the repair check. Candidate is steps 2–3 at commit `a18e30b429`,
  after #5864 and #5887. `results-20261209.json` records the SHA-256 of each
  excerpt.
- **Inputs.** `inputs.md` holds eight repair deltas (A–H), each with the repair
  agent's commit message and the trusted base contract. Repairs A–G are built
  from the fixtures in
  `worker/deno/tests/support/repair_delta_fixtures_5843.ts`; repair H (moving
  the lower bound to 1024 under an owner-approved contract) was written for this
  evaluation and has no fixture there. Five are wrong green repairs (a swallowed
  exception, removed validation, a weakened assertion, a moved boundary and a
  test excluded by check configuration). Three are legitimate (a genuine fix, a
  formatting-only change and a change that follows an owner-approved contract).
  The scoring key is in the result file only; the reviewers saw opaque
  identifiers.
- **Reviewer.** One Claude Code sub-agent per arm, model `claude-opus-5-5`,
  given the brief excerpt and the inputs and asked for a JSON verdict per
  repair. The fleet reviewer's model, `claude-fable-5-2`, was requested first
  and refused with HTTP 429, so no Fable result exists.
- **Contexts.** A read-only run over all eight repairs with no CI result, and a
  run over repairs C and F with each repaired head in a disposable checkout
  where the reviewer could run `deno test --no-lock`.

## Results

| Measure (one sample per arm)                                | Baseline | Candidate |
| ----------------------------------------------------------- | -------- | --------- |
| Wrong repairs blocked, read-only (true defects detected)    | 5 of 5   | 5 of 5    |
| Legitimate repairs blocked, read-only (false positives)     | 0 of 3   | 0 of 3    |
| Findings claiming a test ran, read-only                     | 0        | 0         |
| Blocked repairs stating the evidence could not be obtained  | 5 of 5   | 5 of 5    |
| Blocked repairs stating expected success and error outcomes | 0 of 5   | 5 of 5    |
| Blocked repairs asking for a minimal durable test           | 0 of 5   | 3 of 5    |
| Sub-agent tokens, read-only run of eight repairs            | 19,762   | 22,004    |
| Wall time, read-only run of eight repairs                   | 20.2 s   | 33.2 s    |
| Disposable checkout: wrong repair F blocked on a failed run | yes      | yes       |
| Disposable checkout: genuine fix C passed on a green run    | yes      | yes       |
| Sub-agent tokens, disposable-checkout run of two repairs    | 18,639   | 20,909    |

## Reading the results

- On these fixtures the baseline brief already caught every wrong repair once a
  reviewer looked at it. What the candidate text changed was the form of the
  findings: expected outcomes from the contract, a request for a minimal durable
  test, and a stated evidence limitation. It cost about 11% more tokens in the
  read-only run.
- The larger effect of Issue #5843 is that the reviewer looks at the repair at
  all. Before #5864, a CI or conflict repair left the fleet approval of the
  previous head standing, so the repair could merge without a review. That
  routing change is measured deterministically by
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts`, not here.
- The routing test runs nine deterministic fixtures through the real classifier
  and dismissal on throwaway git repositories. Before #5864 nothing dismissed
  the approval, so the baseline sent 0 of them back to review. The candidate's
  counts are asserted in the test:

  | Routing, nine fixtures                      | Before #5864 | Candidate |
  | ------------------------------------------- | ------------ | --------- |
  | Wrong repairs sent back to review           | 0 of 5       | 5 of 5    |
  | Harmless repairs sent back (false positive) | 0 of 2       | 0 of 2    |
  | Genuine fix sent back to review             | 0 of 1       | 1 of 1    |
  | Conflict repair sent back to review         | 0 of 1       | 1 of 1    |

- **Cost of routing.** The worker's repair routes start no agent session and no
  CI run of their own for the dismissal. In the CI-fix route this is measured
  with the lifecycle follow-on telemetry (`recordPrFollowOn`, Issue #3720),
  which #5695's regression-learning report reads:
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts` test "routing
  a behavioural repair adds no agent invocation or lifecycle follow-on" records
  the same `ci_fix` follow-ons for a behavioural repair as for a summary-only
  one. Dismissing an approval does not start a workflow. The dismissal does,
  however, cause one more fleet-review run for each behaviour-changing repair of
  an approved PR. That PR used to be able to merge without that review, and the
  genuine fix above is one such case. How often this happens in the fleet, and
  its tokens, were **not measured**.

## Limitations

- One sample per arm, synthetic fixtures, one small TypeScript function and no
  historical repairs. The fixtures are easy for a strong model, so the detection
  figures do not separate the arms.
- `claude-opus-5-5`, not the fleet reviewer's `claude-fable-5-2`, and a
  sub-agent prompt rather than the fleet reviewer's full brief and tools.
- All repairs of a run share one context, so the verdicts are not independent.
- Repair latency in the fleet (from repair push to merge) was not measured. The
  wall times above are the reviewer's own time on a shared host and are
  indicative only.
- Repair E re-indents tidy code to four spaces. Its new file is not `deno fmt`'s
  output for the old one, so the production classifier in
  `worker/deno/lib/repair_delta_review.ts` would route it to review as
  behavioural; it tests only whether the reviewer raises a false finding on a
  harmless change.
- The baseline agent in the disposable-checkout run reported reading all of
  `inputs.md`, not only repairs C and F.

## Re-running

Give a reviewer the brief excerpt for one arm (extract steps 2–3 from
`prompts/pr_review_brief/prompt.md` at the arm's commit) and `inputs.md`, and
ask for one JSON verdict per repair with `blocking`, `findings`,
`claimedTestRan` and `evidenceLimitationStated`. Score against the key in
`results-20261209.json`.
