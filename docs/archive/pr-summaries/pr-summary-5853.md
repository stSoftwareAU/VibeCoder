# PR Summary — Issue #5853: blameless incident reviews

## Summary

Closes #5853

Adds one short standard for reviewing significant failures, a template, and two
ways in: ask for one, or let the weekly retro raise it. Nothing waits for a
review, and no new scan runs.

- [`docs/INCIDENT-REVIEW.md`](../../INCIDENT-REVIEW.md) says when to write one,
  how deep by how far the harm could reach, and which action to prefer. Removing
  a misleading old path comes first; an instruction alone closes nothing.
- The retro prompt now picks a finished fix for a significant failure over a
  newer run, unless its cause already has a review or an open issue.
- `deno task incident-review` routes a list of failures, joins repeats by cause,
  and checks a written review. It only reads files.

**Not done here:** no other repository was changed. The page says how one adopts
it, and each repository's owner decides.

## Spec

### Intent and Rationale

- Make a failure leave a lasting fix, without turning routine red checks into
  reports.

### Essential Design Decisions

- The retro is reused, so there is no new pipeline or cadence.
- A cause slug joins repeats. A red check or a retry never adds up to a review.
- A review closes only with evidence that the system recovered and that each
  action works.
- A public repository gets the general lesson only.

### Undiscoverable Facts

- None.

## Evidence

- `incident_review_5853_test.ts` uses made-up failures: production, near miss,
  bad data and lost work are routed by reach; twenty red checks and retries are
  not; a recurring old implementation goes to removal; one a contract still
  needs is kept; a repeat updates the existing review.
- The template is tested as published. Missing evidence, links, owners and
  sections are reported by name.
- The changed retro prompt was not run against a live model.

## Test Plan

- [x] New tests, retro, prompt and module coverage tests: 368 passed
- [x] `deno fmt`, `deno lint`, type check, Markdown lint
