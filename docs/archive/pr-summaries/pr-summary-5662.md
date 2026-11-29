# PR Summary — Issue #5662

## Summary

The worker's PR feedback scan, `findActionableComment`
(`worker/deno/lib/pr_maintenance.ts`), returned the fleet PR babysitter's
handoff comment as feedback. Top-level comments are scanned before outstanding
`CHANGES_REQUESTED` reviews, so the handoff took the PR's feedback slot ahead of
the review it was about, and a `pr_feedback` run answered stale evidence
instead.

The scan now skips a top-level comment that opens with the handoff header, when
its author is a fleet account or a GitHub App. This uses the same author test
and INFO log as the #5150 attempt-record skip. A new `isBabysitterHandoff` in
`worker/deno/lib/babysitter_retry_state.ts` recognises the header: line one is a
`needs-human-escalation` dedup marker whose key starts `auto-fix-cap:` or
`babysitter-handoff:`, and line two is exactly `BABYSITTER_HANDOFF_MARKER`.

Closes #5662.

## Spec

### Intent and Rationale

- The handoff pauses the babysitter's own incident. It is not a request to the
  feedback lane. The incident keeps its owners: an outstanding
  `CHANGES_REQUESTED` review is reached on the review path, and red CI is the
  stall self-repair ladder's (`worker/deno/lib/stall_repair.ts` reads the marker
  itself).
- The skip sits beside the #5150 skip, so both babysitter bookkeeping comments
  are handled in one place with one author rule.

### Essential Design Decisions

- The marker is read only at the anchored header `escalateStuckRepair` writes
  (the first two lines), never with `includes()` over the body. The handoff's
  evidence block is agent text, so the marker quoted there, in prose or in a
  code span does not trigger the skip.
- The dedup prefix comes from `buildDedupMarker`, so the recogniser and the
  producer cannot drift on that prefix.
- The author must be a fleet account or end in `[bot]`, as in #5150. The same
  body posted by an authorised human is still feedback.

### Undiscoverable Facts

- The test literal is the real handoff posted by `fleet-pr-babysitter[bot]` on
  VibeCoder#5657 (comment 7251931494), read with `gh api` in this run. Its
  evidence block is shortened to its last line.

## Evidence

Backend-only change: no UI file is touched.

```mermaid
flowchart TD
    C[Top-level PR comment] --> M{Marker only?}
    M -- yes --> S1[skip, #4673]
    M -- no --> R{Attempt record from fleet or App?}
    R -- yes --> S2[skip, #5150]
    R -- no --> H{Handoff header from fleet or App?}
    H -- yes --> S3[skip, #5662]
    H -- no --> A[authorisation and reaction checks]
    S3 --> V[CHANGES_REQUESTED reviews scanned next]
```

Docs updated: `docs/INTERNALS.md` (the "Issue/discussion comments" row of the
feedback-scan table), `docs/workflows/fleet-pr-babysitter.md` (the handoff
paragraph), and the doc comment above `findActionableComment`. The two Markdown
files already failed `deno fmt --check` at the base commit, in prose this diff
does not touch, so they were not reflowed. The gate's markdownlint and
`deno fmt` stages pass.

Issue numbers this diff adds as provenance: #5662: Worker spends a PR feedback
run on the babysitter's handoff comment, ahead of the change request it is
about: the #5150 skip covers only the attempt record (VibeCoder#5657 and two
private fleet PRs).

## Test Plan

- New `worker/deno/tests/pr_feedback_babysitter_handoff_5662_test.ts` (8 tests),
  driving the real `findPrCommentsToFix` with a mock `gh`:
  - the observed #5657 handoff from the App → `null`, and the skip is logged
    once at INFO;
  - producer output: the real `escalateStuckRepair` body for `failed CI` and for
    `requested review changes:123` → `null`;
  - a handoff from a fleet account → `null`;
  - handoff plus an outstanding `CHANGES_REQUESTED` review from an authorised
    reviewer → the review (`pr_review`, id 700) is returned;
  - handoff then an authorised person's ordinary comment → that comment;
  - the same body from an authorised human → returned;
  - the marker away from the anchored header (leading prose, code span, only in
    the evidence block, lines swapped) from the App → returned;
  - `isBabysitterHandoff` accepts the literal, CRLF and both producer bodies,
    and rejects look-alikes. Two 100,000-character unclosed inputs return
    `false`, an output-only check with no timing assertion.
- Red against base: run on the unfixed production code, with the recogniser unit
  test left out because the function did not exist yet, the file gave 2 passed,
  5 failed. The five failures were the four `null` cases and the
  ordinary-comment case. The review case returned the handoff
  (`commentType: "issue"`) instead of the review. After the fix: 8 passed.
- Regression run of the neighbouring suites:
  `worker/deno/tests/pr_feedback_babysitter_record_5150_test.ts`,
  `worker/deno/tests/pr_feedback_marker_only_comment_4673_test.ts`,
  `worker/deno/tests/pr_maintenance_review_head_moved_test.ts` and
  `worker/deno/tests/babysitter_fix_orchestration_test.ts`, together with the
  new file: 106 passed, 0 failed. No existing test was edited.
- `./quality.sh < /dev/null` on the final code: exit 0, "Result: PASSED (with
  skipped checks)". The gate itself skipped config integration and checkov.

## Not done

- No live scan of a fleet PR carrying a handoff was observed with the fix. The
  evidence is the unit tests above, built from the real #5657 comment and the
  real producer.
