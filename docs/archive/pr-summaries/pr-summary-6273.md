## Summary

Preserved governing text in drift review: the model question targets quotations
identified as false, stale or incomplete, and the deterministic check exempts
matches confined to acceptance-criterion text, in the lead closure block and in
each bundled companion's `## Acceptance Criteria for #N` block. Assessment
claims and duplicate claims elsewhere still trigger recovery. No new check was
added.

Closes #6273

## Spec

### Intent and Rationale

- Reviewers quote both incorrect claims and true requirements. Removing the
  latter changes the contract instead of fixing the implementation.
- Reuse the closure gate's heading, entry and status grammar (`closureBlocks`,
  `closureStatusEnd`) and the closure-field grammar to identify criterion
  boundaries; keep the existing quote extraction and normalisation contracts.

### Essential Design Decisions

- Only criterion subjects in parsed acceptance closure blocks (lead and
  companion) are exempt. As in the closure parsers, only the first block under
  each heading is read. Status, evidence, reviewer, reason and `unrequested`
  scope claims remain checked, including matches crossing a criterion boundary.
- The status and field boundaries are both read from the raw entry, before
  normalisation removes underscores, so `not_met` and `partially_met` stay
  outside the exempt text.
- Unlocated or unparsed entries retain ordinary quote checking. Unreadable
  summaries retain their existing not-checked reporting.
- The question, recovery prompt, feedback template, operator manual and source
  comments preserve governing contracts and requirements unless this push makes
  them false. An erroneous drift finding can still be rebutted during recovery.
- Checked overlapping rules in the feedback template's summary-maintenance
  paragraph, the manual's model/deterministic/recovery sections and both drift
  prompt builders. Applied the rule to this diff, including its fixtures and
  this summary: true criterion text stays; stale claims remain checked.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@43369e10492d — since
  2026-12-27T23:05:04Z (issue opened) — 2 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `pr_feedback_drift_check.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `subprocess_cleanup.ts` is named without a directory and is not a
  file at the root of main, so it was not checked
- Classification: **actionable**. Read both listed commits through `gh api` and
  PRs #6318 and #6271. They change measurement and subprocess cleanup,
  respectively, without superseding this drift fix. Completed path-specific
  history queries for both unresolved basenames and the other named paths.
- `INTENT.md` is absent locally and GitHub's contents endpoint returned 404; its
  since-opening commit query returned no commits. The drift paths also had no
  since-opening changes; subprocess cleanup was introduced by #6271.
- During the initial implementation, Graft tools were unavailable. No live model
  was invoked; integration tests drive the real git-backed drift runner with
  controlled agent responses.

## Evidence

- Backend and prompt change; no visual surface. Regression coverage is in
  `worker/deno/tests/change_request_quotes_3244_test.ts` and
  `worker/deno/tests/pr_feedback_drift_check_3244_test.ts`.
- #6273: Drift check reports a contract or acceptance criterion the reviewer
  quoted as stale text, and tells the agent to rewrite or remove it
  (VibeCoder#5865, #5894, #6005, #6271).

```mermaid
flowchart LR
  Q[Quoted review text] --> M[Model checks false or incomplete claims]
  Q --> D[Existing deterministic summary check]
  D --> C[Criterion-only match: preserve]
  D --> S[Claim outside criterion: recover]
  M -->|Drift finding| S
```

## Test Plan

- Red before the first fix: the criterion-only and wrapped-criterion regressions
  failed against base production code, and the git-backed criterion-only case
  returned `reported` instead of `clean`.
- Red before the review fix (production code at `9cc55e2a7`): the
  companion-block table, the underscore-status table and the companion case of
  the git-backed drift test failed. All pass with the fix.
- Changed base assertions in
  `worker/deno/tests/pr_feedback_drift_check_3244_test.ts`. Obsolete behaviour:
  the drift question told the model to confirm every quoted sentence was
  rewritten or removed. Remaining behaviour: a change request adds that
  instruction, limited to sentences it says are false, stale or incomplete, and
  no change request adds none. Covered by
  `worker/deno/tests/pr_feedback_drift_check_3244_test.ts::buildDriftQuestionPrompt - fences the change request only when given, and always carries the internal-contradiction clause`.
  Existing false-claim recovery, correction-appended-below and
  unreadable-summary assertions remain intact.
- New tables cover bullet, numbered and checkbox entries, status spellings
  (including underscore forms), lead and companion blocks, hard wrapping, CRLF,
  emphasis and code normalisation, nested assessment fields, cross-boundary
  quotations, duplicate claims, unrequested entries, non-closure and field-label
  look-alikes, and an empty closure section. The git-backed test checks a clean
  result with no response file for a sole criterion match (lead and companion
  block), and a successful recovery naming the exact stale quote for a duplicate
  outside it. Each case verifies that the summary is preserved.
- Historical validation before this feedback round, from `worker/deno`,
  `deno task test:unit tests/pr_feedback_drift_check_3244_test.ts tests/change_request_quotes_3244_test.ts`:
  12 drift-runner tests and 39 quote-matcher tests passed. The other test files
  referencing the changed modules passed in the same targeted run.
- Replayed the sentence-length quotes of 1,758 archived summaries (6,666 spans)
  through the matcher at `9cc55e2a7` and at this fix: no result differed.
- `./quality.sh < /dev/null` on the preceding implementation: **passed with
  skipped checks**. Deno tests, lint, type checking, formatting, completeness,
  Markdown, Mermaid, Semgrep and gitleaks passed. Config integration and Checkov
  were skipped.

- PR #6328 review: refreshed the recovery-step absence assertion and added a
  prose-finding positive control in
  `worker/deno/tests/pr_feedback_drift_check_3143_test.ts`. The obsolete phrase
  no longer identifies the step; sentence and mismatch fencing remain checked.
  The three targeted files (3143 drift, 3244 drift and quote matcher) passed via
  `deno task test:unit`; formatting, lint and type checking passed for the
  edited test file. `./quality.sh < /dev/null` passed with config integration
  and Checkov skipped. The post-commit summary check reported no blockers;
  closure, independent review and reproduction status were not checked because
  their issue-body and label inputs were not supplied.

## Merge verification

CI and independent review remain pending.

## Limitations

No live-model behaviour or production feedback run was exercised. No push was
assigned or performed.
