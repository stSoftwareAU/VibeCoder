# PR summary for issues #5949 and #5950

## Summary

Closes #5949
Closes #5950

Two one-off trials, written up in `docs/TEST-METHOD-TRIALS.md`.

- **Property-based testing (#5949): selective, add no library now.** Of 11
  planted defects, a plain table of boundary values found 10, the same as a
  library told the edge values. A library with its default range found 6 every
  time, and happy-path examples found 2.
- **Model checking (#5950): selective.** A TLA+ model of the review claim lease
  confirms the design within its bounds. It also shows that a host whose clock is
  10 minutes fast can take over a live claim, which the real code confirms.

Nothing is installed, no CI step is added and no ordinary work changes.

## Spec

### Intent and Rationale

- The owner asked whether these methods earn their cost before anyone adopts
  them.

### Essential Design Decisions

- TLA+ was picked over Kani and Verus because this repository has no production
  Rust and its risk is several hosts sharing GitHub.
- The trial sources sit in `evals/test_methods/`, where no gate runs them.

### Undiscoverable Facts

- The clock finding is recorded and not fixed. The largest drift seen in a fleet
  report is under two minutes.
- The same author wrote the planted defects and the tables, which favours the
  tables.

## Evidence

- Both trials were run again from the committed files and gave the same
  detection counts and the same number of model states.
- The clock case was run against the real `claimPrComment`: a live claim is kept
  at 9 minutes fast and deleted at 10.

## Test Plan

- Documentation and trial sources only, so no test was added.
