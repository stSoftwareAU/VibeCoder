# PR Summary — Issue #6048: compare a shadow filter with the current reviewer

## Summary

Closes #6048

Adds an offline evaluator that says which posted review findings a filter could
have spared, and checks that answer against adjudicated examples. It changes
nothing about live reviews and is off unless someone runs it.

- Findings are classed as material, duplicate, stale, unsupported, out of scope,
  nit or unknown. Only the first and last would be kept.
- The baseline is the unchanged reviewer, scored on the same findings: the
  held-out defects of the reviewer accuracy corpus, plus 15 written examples.
- It can observe findings in a review log, sampled and capped, recording each
  once for each pull request and head.

**Not measured:** no live reviewer output has been adjudicated, so real
precision, recall and savings are unknown. Reviewer time, tokens and cost are
not in the review log and are reported as unknown.

## Spec

### Intent and Rationale

- Show whether filtering review findings is safe before anyone considers it.

### Essential Design Decisions

- It reads the review log afterwards, as a separate command, so it cannot delay
  or fail a review. A test checks that no other module loads it.
- Unsettled evidence means `unknown`, which is kept. A finding about security or
  lost data is never classed as one to drop.
- A model may be asked only about the committed public examples, never about a
  finding from a log, so private source stays on the machine.
- The shadow record holds ids, classes and fixed reasons, not finding text.

### Undiscoverable Facts

- None.

## Evidence

- On the 18 examples the rules lose none of 8 material findings and recognise 6
  of 10 avoidable ones. The examples were written for this, so the figures check
  the rules and say nothing about live reviews. The four they miss include a
  wrong claim about real code and a repeat in other words.
- `reviewer_shadow_6048_test.ts` covers every listed case, a real git clone, the
  review log staying byte for byte the same, reruns, sampling, the cap, and
  failed, malformed and substituted model replies.
- No model was called: `--live-model` was tested with stand-in replies only.

## Test Plan

- [x] The new test file, the reviewer accuracy tests and the module coverage
      tests: 99 passed
- [x] `deno fmt`, `deno lint`, type check, Markdown lint
