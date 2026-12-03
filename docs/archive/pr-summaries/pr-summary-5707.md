## Summary

Closes #5707. Exclude colon-terminated completion summary headings from
one interruption-pattern alternative, retaining explicit in-progress cues.

## Spec

### Intent and Rationale

- A completed no-change answer must not be classified as interrupted solely
  because it lists work not done.

### Essential Design Decisions

- Narrow the existing detector rather than adding another classifier.
- Keep the remaining interruption alternatives and structured failures intact.

### Undiscoverable Facts

- Mac-Ultra-M2's December 2 run for AutoTrader #6387 returned a successful
  terminal result but the `Not done:` heading triggered the failure callback.

## Evidence

- Standalone JavaScript evaluation of the actual old/new regular expression:
  three false-positive headings matched before and did not match after;
  five genuine interruption examples continued to match.
- Read and updated `docs/workflows/issue-processing.md` (no-change outcomes).
- No UI change. Full Deno tests, local quality gate, summary check and
  independent review not run: this environment has repository API access
  but no checked-out fleet toolchain. CI and independent review remain required.

## Test Plan

- Extend `worker/deno/tests/usage_limit_detection_test.ts` with negative
  summary-heading cases and positive explicit-interruption cases.

## Merge verification

Pending CI and independent review.
