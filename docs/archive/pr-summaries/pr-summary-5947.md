# PR summary for issues #5947 and #5948

## Summary

Closes #5947
Closes #5948

A green suite can share the code's own mistake. Two pieces of existing guidance
now say how to avoid that, one for the author and one for the reviewer.

- **#5947:** the testing standard says to name the few rules that must always
  hold, from the requirements, and to choose inputs that could prove each one
  false. It has a Rust money example and a Deno retry example, each with a fault
  that a happy-path test misses. The shared coding guidelines carry a short
  version.
- **#5948:** the review brief has the reviewer work out the expected results
  before relying on the tests, then check that the tests could notice a wrong
  answer. A finding still needs a concrete input, and a preferred technique is
  never a reason to send a change back.
- The offline reviewer benchmark gains seven cases: four green suites that hide a
  defect and three sound changes that must be approved.

## Spec

### Intent and Rationale

- The method for choosing tests was implied by several rules and stated by none.

### Essential Design Decisions

- No new gate, scanner, document, dependency or agent pass.
- The seven cases were written for the benchmark, so a case may now name the
  issue that asked for it in place of two commits.
- Two of the seven are held out: one to block and one to approve.

### Undiscoverable Facts

- No live review has been run, so there is no accuracy, token or time figure to
  compare. The benchmark still has no baseline. A live run uses the owner's
  subscription quota and stays a manual step.

## Evidence

- Both examples in the standard were run. They pass on correct code and fail on
  the faulty code they describe: 51 cents from a payment of 50, and an order
  charged more than once.
- Each new case was run: its tests pass on the code shown. For the four to block,
  a test of the input in the label fails. For the three to approve, breaking the
  code makes the tests fail.

## Test Plan

- `tests/reviewer_accuracy_eval_5847_test.ts`: both new kinds are required, an
  authored case must name its issue, no prompt gives its label away, and the
  committed self-test is reproduced.
- The existing prompt and standards tests pass unchanged.
