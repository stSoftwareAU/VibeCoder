## Summary

Adds an offline, opt-in benchmark for the review brief under
`evals/reviewer_accuracy/`: 13 adjudicated changes from this repository, a
deterministic scorer with a model-free self-test, and a bounded subscription-only
live command. Nothing in the worker, CI or the current reviewer calls it.

**No live run has been made, so there is no baseline yet.** Part of #5847.

## Acceptance Criteria

- Fixed corpus with labels, evidence, expected outcomes and a held-out subset;
  deterministic scoring: met.
- Comparison of the current reviewer: the harness is delivered and records every
  requested field, but **the run itself is missing**. It spends subscription
  quota and was left for the owner to start.
- Deterministic, cheap fixture tests; isolated, bounded, opt-in live path: met.
- Baseline coverage and limitations: corpus coverage and limits are in the
  README. Baseline figures are **missing** until the live run.
- No extra gate or model call on ordinary pull requests; existing helpers
  reused: met.

## Evidence

Labels were checked by running the author's later tests against the reviewed
source, not from review states. Each result is quoted in
`evals/reviewer_accuracy/v1/corpus.json`.

## Test Plan

- `worker/deno/tests/reviewer_accuracy_eval_5847_test.ts`: scoring, unknown
  replies, label validation, prompt fidelity and leakage, the committed
  self-test, served-model checks, early stop and refused settings.
- The prompt fidelity test first failed: the shared untrusted-text scrub was
  redacting code in case-04 and case-08. Inputs are now fenced verbatim.

- A case-04 finding that only describes the nested value, worded with
  "command-line flag", was first credited with both defects. Terms now match
  whole words, and both case-04 defects are labelled critical.

## Not done

- No live evaluation, so precision, recall, critical misses and false blocks of
  the current reviewer are unknown.
