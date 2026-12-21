## Summary

Replace the fleet reviewer's permanent 60-read ceiling with batches of four
file pairs, reusing immutable commit/path contents within the scan. Correct
unscanned expected-value findings to request retrieval repair instead of an
already supplied note. Closes #5986.

## Spec

### Intent and Rationale

- A justified expected-value note after file 30 was rejected without reading
  its comparison. Bounded batches retain the existing Contents API and
  comparison rather than imposing a PR-size limit.

### Essential Design Decisions

- Each request addresses one path; at most four requests are in flight. The
  scan retains fetched texts until the comparison can credit cross-batch moves.
- Existing rename, absent-base, unreadable-file and governing-contract rules
  remain in place. GitHub's 300-file compare-list limit remains explicit;
  missing edited paths are unscanned, not approved by an expected-value note.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@684ce0443fd4 — since 2026-12-16T16:20:01Z (issue opened) — NOT verified: `scripts/test_change_policy.ts` is not a file at that path on main and no commit since the issue was opened touched it, so it was not checked
- Classification: **actionable**. This run queried GitHub's commits API for
  both actual script paths, the abbreviated issue path and `INTENT.md` since
  issue creation: no commits returned. `INTENT.md` is absent locally and the
  main-branch Contents API returned HTTP 404.
- Live `gh api` probes confirmed Base64 file content, directory arrays,
  absent-path HTTP 404 and an empty `content` with `encoding: none` for a large
  file. The regression uses the unchanged original fake; incomplete-response
  cases also exercise malformed JSON, missing content and invalid Base64.

## Evidence

- #5986: Review scan exhausts its 60-read budget and rejects expected-value
  notes that already supply the requested evidence.
- Backend reviewer change; behavioural tests replace browser evidence.
- The new authorised-note regression failed on unchanged production code and
  the existing fake with: “the superseded-contract check could not run: more
  than 60 contents reads are needed; the scan stops at that cap”. It passes
  after the fix.

```mermaid
flowchart LR
    F[Compare file list] --> B[Four file pairs per batch]
    B --> R[Immutable head and merge-base reads]
    R --> C[Cached scan text]
    C --> P[Existing protection comparison]
    P --> G[Existing expected-value contract checks]
```

## Test Plan

- Modified `worker/deno/tests/review_fleet_prs_regression_5692_test.ts`:
  `assessment beyond 30 files: an authorised expected-value note passes`,
  `assessment beyond 30 files: genuine protection loss is still reported`, and
  `assessment beyond 30 files: a superseded expectation remains rejected` exercise the real assessor
  beyond the former boundary. Refusal cases include accepted controls.
- In that suite, `a failed read retries with the actual cause` and
  `incomplete content is not approved` cover later-batch transport errors and
  unreadable head/base responses. The incomplete-content fixture has a
  successful counterpart in the authorised-note regression.
- `assessment: moves between edited files in separate batches preserve protection` includes an unchanged-destination control that cannot mask loss.
  `scan: bounded concurrent requests finish every batch before comparison`
  counts concurrent requests through a promise rendezvous and asserts the
  actual late-file loss.
- Replaced the obsolete cap-only expectations in `scan: every edited file beyond the old read boundary is compared`, `scan: both sides of the former 30-file boundary complete`, and `an unscanned expected-value note asks to repair retrieval, not repeat the note`. The issue requires removing the
  permanent ceiling; loss detection now covers each of 40 edited files.
  `scan: a test moved to a late added file is credited after reading edited files`
  retains the former starvation test's assertion that edited files are scanned.
- Ran `deno task test:unit` on the modified suite and these existing suites:
  `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`,
  `worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts`, and
  `worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts`:
  **226 passed, 0 failed**.
- Targeted `deno fmt --check`, `deno lint` and `deno check`: **passed**.
- The shared statement comparison and governing-contract matcher were not
  changed; their existing regression suites passed. No new regex or text
  recognition rule was introduced. The documentation sweep found the obsolete
  read-budget statement in the reviewer manual and replaced it.

## Merge verification

- Full `./quality.sh < /dev/null`: running; its final result is not yet recorded.
- CI and fleet review have not run on this local branch.

## Remaining risks and checks not performed

- Source NEAT-AI PR behaviour was not executed; validation covers VibeCoder's
  real assessor with controlled GitHub responses.
- The existing compare-list and readable-content limitations remain explicit.
  Push was not assigned to this executor.
