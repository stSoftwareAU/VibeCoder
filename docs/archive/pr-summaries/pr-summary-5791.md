## Summary

A fleet re-review posted each unfixed test-change-policy finding as an
earlier-finding gap and again as a fresh copy, one more copy per send-back.
`decidePostOutcome` now keeps the gap and adds only the policy findings no gap
already carries. Closes #5791.

## Spec

### Intent and Rationale

- `decidePostOutcome` appended every `assessTestChanges` finding without looking
  at the gaps `reviewForPost` had just written for the same findings, and both
  were logged for the next round.
- This is the issue's first option. The second (hiding policy findings from
  `previousFindings`) would remove their gaps, and `persistentEarlierFindings`
  counts gaps in posted reviews to stop the babysitter repairing a finding that
  keeps coming back.

### Essential Design Decisions

- `withCodeOwedFindings` (`worker/deno/lib/earlier_findings.ts`) matches a
  finding to a gap by file and problem, as the issue asks. The line only pairs
  the same problem at several lines of one file, so two such findings stay two.
- For a problem the code still raises, gaps beyond the number it raised are
  dropped, so a log that already holds several copies collapses on the next
  re-review.
- A gap whose finding the code no longer raises, and a gap for a
  reviewer-written finding, stay as before.
- A policy finding whose problem text itself changes between heads (the
  superseded-contract text counts base commits) does not match its old gap, so
  that round still posts both.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@0d55237d300c — since
  2026-12-04T16:54:47Z (issue opened) — 15 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classified **actionable**. The three
  paths it did not check are under `.claude/skills/review-fleet-prs/`; their
  commits since the issue opened were listed through the API by title, and the
  `post.ts` and `earlier_findings.ts` changes were read. None removes the
  duplicate.
- #5893, merged after the issue was filed, added the gap count that decided
  between the two options.
- The deterministic scans added in `reviewForPost` have the same growth: the
  dummy-test scan gave 1, 2, 3 and 4 copies over four driven rounds. That is
  outside this issue and filed as #6132.

## Evidence

Backend only; no UI file changes.

```mermaid
flowchart LR
    L["Logged findings"] --> G["reviewForPost:<br/>one gap per unfixed finding"]
    G --> W["withCodeOwedFindings"]
    A["assessTestChanges<br/>at the new head"] --> W
    W -->|"a gap carries it"| K["keep that gap only"]
    W -->|"no gap carries it"| F["add the finding"]
    K --> P["Posted review and log"]
    F --> P
    P -.->|next round| L
```

- Five of the six new tests failed on the unfixed `post.ts` with extra copies
  and pass now.
- Issue numbers cited in the code:
  `#5791: Fleet re-reviews post each unfixed test-change-policy finding twice, …`.

## Test Plan

Added to `worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts`;
no existing assertion changed. Each round runs `previousFindings`,
`reviewForPost` and `decidePostOutcome`, and logs the result for the next round:

- `re-review: an unfixed policy finding is posted once each round, as its gap` —
  two re-reviews in a row, still sent back; the babysitter's repair list stays
  the same and its repeated-finding count still sees the finding.
- `re-review: a reviewer finding keeps its gap beside the policy one, even after the code stops raising it`
- `re-review: a policy finding the reviewer calls fixed but the code still raises is posted once`
  — control; it passes on the unfixed code too.
- `re-review: a log already holding a gap and a fresh copy collapses to one`
- `re-review: the same problem at two lines stays two findings`
- `re-review: a finding whose line moved is still posted once`

Results:

- That file and the five related review and earlier-findings test files: 278
  passed, 0 failed.
- `./quality.sh`: one stage failed, the parallel deno tests, with 40448 passed
  and 1 failed: `worker/deno/tests/credential_isolation_5849_test.ts`
  (`PermissionDenied … lstat` on this container's own credential path). It fails
  the same way on unmodified `origin/main` in this container. Config integration
  and checkov were skipped; every other stage passed.
- The gate stops before the serial tests when the parallel pass fails, so they
  were run on their own: 1040 passed, 0 failed.
- Not run: a live re-review posted to GitHub.
