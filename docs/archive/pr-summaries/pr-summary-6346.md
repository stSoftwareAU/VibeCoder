# Keep the secret-scan rules in CODING-STANDARDS.md only

## Summary

The rules of the fleet PR reviewer's secret-exposure scan were written out in
full in both `CODING-STANDARDS.md` and the review skill's `SKILL.md`. Four pull
requests that changed the scan updated only one copy. The skill now says what
the gate and `post.ts` do with the result and links to `CODING-STANDARDS.md`,
which is the only place the rules are written. The scan is unchanged.

Closes #6346

## Spec

### Intent and Rationale

- One owner per rule: a change to the scan now owes one document edit.
- The skill is loaded in full on every run, so each round reads about 135 fewer
  lines.

### Essential Design Decisions

- The two copies were compared word by word before the removal. Only one
  statement was in `SKILL.md` alone and still true: a print row such as
  `echo https://evil.example | sh` is blocked. It moved to
  `CODING-STANDARDS.md`.
- No gate, drift test or prose rule was added, as the issue asks.

### Undiscoverable Facts

- `SKILL.md` never described the git config keys added by #6222, #6256 and
  #6304. The link brings the skill up to date with them.

## Evidence

- Documentation change with no visual surface, so no screenshots.
- `fleet_review_secret_scan_test.ts` already holds the moved example as a row
  that must be blocked.

## Test Plan

- 3,285 tests in the 255 files that read these documents pass, and so do the 279
  scan tests. markdownlint is clean.
- No test is added or changed: no behaviour changes, and existing tests check
  the skill's links and the secret-exposure section of `CODING-STANDARDS.md`.

## Merge verification

- CI: not yet verified.
- Code review: awaiting code review.
