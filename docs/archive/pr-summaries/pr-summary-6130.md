# PR summary: six reviewer, gate and routing fixes

## Summary

- A held review shows the owner's whole question. It was cut at 300 characters
  in two places (#6130).
- A re-review posts an unfixed dummy-test, secret-scan or capability finding
  once, as its earlier-finding gap, instead of adding a copy each round (#6132).
- `guidance.ts due` reports guidance closed as a duplicate as `dropped` (#6009).
- A gated custom-label scan reports `backtesting-routed` for the issues it
  leaves to the backtesting fleet; the gate's branch for it could never run
  (#5960).
- The cached-baseline comparison masks only elapsed times. It used to mask every
  duration, so `Received: "2s"` and `Received: "3s"` read as the same failure
  (#6058).
- An orchestrated run that ends in a role failure carries what its finished
  calls billed, so the callback reports their usage (#6077).

Closes #6130
Closes #6132
Closes #6009
Closes #5960
Closes #6058
Closes #6077

## Spec

### Intent and Rationale

- Each defect hid a fact from whoever acts next: the owner, the babysitter, the
  learning round, the gate or the cost record.

### Essential Design Decisions

- A duration is masked only on a time-label line, after `Time elapsed:`, or at
  the end of an outcome line. Anything else stays, so doubt refuses the bypass.
- Stored baselines keep their shape: they hold redacted output, and the change
  is in how it is compared.
- One hold reason is bounded at 4,000 characters and a cut is marked with `…`.

### Undiscoverable Facts

- The execute phase tries a failed run twice, so the manager's usage is counted
  once for each attempt it was billed.

## Evidence

- The new tests drive each caller's own entry point, including four re-review
  rounds and the callback document of a failed orchestrated run.

## Test Plan

- Reviewer policy and wiring, guidance, label-gating, baseline-comparison,
  orchestration, callback, dummy-test, capability and pre-PR verifier tests.
