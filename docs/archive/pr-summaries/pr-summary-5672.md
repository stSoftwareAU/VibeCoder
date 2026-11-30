## Summary

The PR feedback scan (`findPrCommentsToFix` in
`worker/deno/lib/pr_maintenance.ts`) now looks at a GitHub App's top-level
comment only after the PR's outstanding `CHANGES_REQUESTED` reviews. A passing
Dependency Review summary from `github-actions[bot]` therefore no longer takes
the `pr_feedback` run ahead of the fleet reviewer's open change request. A
person's comment keeps its place ahead of the review. If no review is
actionable, the App's comment is still returned. Closes #5672.

## Spec

### Intent and Rationale

- `github-actions[bot]` is an authorised commenter by default. Its
  `actions/dependency-review-action` summary asks for nothing, yet it was
  returned before the open change request, so the run replied "No code change
  needed" and the review went unanswered (NEAT-AI-core#761, #800, #813, #821,
  #825).
- As the issue proposes, this changes the scan order and adds no fourth
  per-comment skip. A skip would only match one App's wording, while the order
  covers any App comment.

### Essential Design Decisions

- Per PR the order is: inline review comments, people's top-level comments,
  outstanding `CHANGES_REQUESTED` reviews, then GitHub Apps' top-level comments.
  Inline review comments are unchanged, because the issue covers top-level
  comments only.
- A GitHub App is detected with `isBotAuthorForMaintenance`
  (`worker/deno/lib/trust_exclusions.ts`), which counts only what GitHub
  attests: the `[bot]` suffix or an exact known non-suffix bot. `isBotLogin` is
  not used, because its prefix patterns (`^cursor`, `^snyk`, …) read people
  such as `cursorjoe` as bots (Issue #1872). That would move a person's comment
  behind the review.
- The top-level comments are fetched once per PR and handed to both passes of
  `findActionableComment` through its new optional `pass` parameter. Moving the
  App comments later therefore adds no API read. The fetch stays after the
  inline-comment check, as before.
- Each pass applies the existing filters unchanged: authorisation, the eyes
  marker, the #4673/#5150/#5662 skips and superseded-by-fleet-push.

### Undiscoverable Facts

- The comment body in the test is the real one, read with `gh api` from
  NEAT-AI-core#825 (issue comment 7268678838, author `github-actions[bot]`).

## Evidence

The change is backend only and is shown by the tests below.

```mermaid
flowchart TD
    A[inline review comments] -->|none actionable| B[people's top-level comments]
    B -->|none actionable| C[outstanding CHANGES_REQUESTED reviews]
    C -->|none actionable| D[GitHub Apps' top-level comments]
    D -->|none actionable| E[next PR]
```

Provenance cited in the diff: #5672: Worker spends a PR feedback run on a
passing Dependency Review comment, ahead of the open change request.

## Test Plan

- New file:
  `worker/deno/tests/pr_feedback_app_comment_after_review_5672_test.ts`. It
  drives `findPrCommentsToFix` through a fake `gh`, using the observed
  Dependency Review body. Every case asserts both the returned type and the id.
  - "a passing App comment does not outrank an open change request": the review
    is returned.
  - "an App comment with no reviews is still returned".
  - "a person's comment keeps its place ahead of the review".
  - "an App comment listed before a person's comment: the person's is returned".
  - "a review from an unauthorised login is not actionable, so the App comment
    is returned".
  - "an authorised review with an empty body is not actionable, so the App
    comment is returned".
  - "a person whose login starts with a bot prefix keeps their place ahead of
    the review": `cursorjoe`'s comment is returned before the review.
- The tests assert only the returned type and id, not how often the fake `gh`
  is called.
- Red against the base: with `worker/deno/lib/pr_maintenance.ts` restored from
  the base, the first and fourth cases failed. The first returned type `issue`
  instead of `pr_review`, and the fourth returned the App's comment 504 instead
  of the person's comment 505. The other five passed, as expected, because they
  pin behaviour that already held (the base had no people/apps split).
- The bot-prefix case was red-checked against the earlier `isBotLogin` split:
  it failed there and passes at the head. All seven cases pass at the head.
- Existing tests: no existing test was edited. These all passed at the head:
  - `worker/deno/tests/pr_feedback_babysitter_handoff_5662_test.ts`
  - `worker/deno/tests/pr_feedback_babysitter_record_5150_test.ts`
  - `worker/deno/tests/pr_feedback_marker_only_comment_4673_test.ts`
  - every other test file that calls `findPrCommentsToFix`
- One targeted run of those files reported 308 passed and 1 failed. The
  failure was "recheckAgentAuth - an auth failure clears the active provider
  cache (Issue #4267)" in `worker/deno/tests/run_core_production_deps_test.ts`.
  It does not involve the scan, and it fails the same way with the previous
  `pr_maintenance.ts` restored.
- `./quality.sh` passed on the previous head, before the switch to
  `isBotAuthorForMaintenance`. The config integration and checkov stages were
  skipped by the gate itself. For this change, `deno check` passed on the two
  edited files and the test runs above were repeated.
- Not checked: no live scan was run against a real PR.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
