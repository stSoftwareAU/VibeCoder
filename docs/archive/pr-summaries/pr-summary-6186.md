# PR Summary — Issue #6186: measured rework figures for the retired-path incidents

## Summary

Closes #6186

`evals/retired_paths/README.md` now has a row for each of the 15 pull requests in
the issue's fixed set: time to merge, reviews requesting changes, commits after
the first review, and whether a later one repeated the pattern. It names the
queries. The rows that called #5976, #5871, #5947 and #5948 open are corrected.

The thirteen VibeCoder pull requests were sent back 48 times in all, a third of
them on #5332.

## Spec

### Intent and Rationale

- Replace a sentence that said nothing had been measured with the measurement.

### Essential Design Decisions

- "Repeated" uses the groupings in #5976 and #5871, not a new reading of the
  diffs.

### Undiscoverable Facts

- GitHub relabels a dismissed review as `DISMISSED`. Its original verdict is only
  in the issue's `review_dismissed` events, so counting `CHANGES_REQUESTED`
  reviews alone finds 2 of the 48.

## Evidence

- Figures read on 25 December 2026 with the queries the README names. The totals
  for #5976's nine pull requests match the 40 that issue recorded.

## Test Plan

- Documentation only; `markdownlint` covers it.
