## Summary

A fleet reviewer's `disproved` verdict was dropped when its copy of a structured
earlier finding used other separators than the posted em dash and bold
`**Fix:**`. `verifiedEarlierDisproofs` now treats those separators as
formatting; the location, problem and Fix must still match. The brief states
what is normalised. Closes #6137.

## Spec

### Intent and Rationale

- The fleet reviewer is given earlier findings as JSON records, so it has no
  posted text to copy separators from. The issue's first option (a tolerant
  comparison) fixes that; a fixed form in the brief would still lose a genuine
  disproof to one wrong dash.

### Essential Design Decisions

- The tolerance is in a new `copiesEarlierFinding`, not in
  `earlierFindingIdentity` as the issue words it. It looks for the stored
  location, problem and Fix in the copy, so it never guesses where a location
  ends in free text. `repairFindingText`, `reviewRepairFindings` and
  `persistentEarlierFindings` are unchanged.
- The tolerance applies to structured findings. A finding held as posted text
  (the PR-feedback and babysitter verifiers) is compared as before.
- Assumption: a labelled copy of a carried-forward `(earlier review)` gap record
  is accepted too, and `:0` is accepted for a record stored with line 0. The
  reviewer gets both as records, so both failed for the same reason. When the
  original finding has no Fix, the gap record carries the worker's own Fix, and
  a copy with that Fix is accepted; it never replaces a Fix the original has.
- Bold on a label or location may close on either side of its colon (`**Fix:**`
  or `**Fix**:`), as the brief says.
- A copy of the record as JSON is still refused; the issue does not ask for it.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b2bd9f99574b — since
  2026-12-23T20:07:47Z (issue opened) — NOT verified. Classified **actionable**:
  the commits API listed no commit since then on `earlier_findings.ts`, the
  brief, `post.ts` or `INTENT.md`.
- The issue's 39-finding replay used a private fleet PR and was not repeated.

## Evidence

Backend only; no UI file changes.

| Copy of `{adjust.ts, 1, P, F}`                          | Before   | After    |
| ------------------------------------------------------- | -------- | -------- |
| posted form                                             | verified | verified |
| `adjust.ts:1`, `Problem: P`, `Fix: F` on separate lines | refused  | verified |
| other location, problem or Fix                          | refused  | refused  |

- With the base branch's `earlier_findings.ts`, 7 of the 8 new tests fail; the
  eighth (hostile claims) is refused before and after. All 8 pass at the head.
- `./quality.sh` ran before the last fix (bold outside the colon, and the gap
  with no original Fix) and exited 1 on one test. All its other stages passed,
  except config integration and checkov, which were skipped because their inputs
  are not on this host.
- The full gate was not rerun after that fix. The changed files were formatted,
  linted and type-checked, and the 45 test files that name the module, the brief
  or `post.ts` were rerun: 988 passed, 0 failed.
- The failing test is the live credential-mount case in
  `worker/deno/tests/credential_isolation_5849_test.ts`:
  `PermissionDenied:
  Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`.
  The agent's sandbox denies that path, and this diff touches neither the test
  nor the mask. Filed as #6146. The other 40478 tests of that pass passed.
- That failure stops the gate before its serial pass, so the serial pass was run
  on its own: 1040 passed, 0 failed.

- The worker's pre-push gate then passed every test but refused two files this
  change does not touch, `milestone_sync_agent_judgement_test.ts` (1.04s) and
  `milestone_sync_already_synced_test.ts` (1.12s), for passing the 1.00s
  unit-test budget beside parallel workers. Each drives a whole sync over more
  than 50 real git processes. Both are now in `SUBPROCESS_TIMING_TEST_FILES`
  (`worker/deno/lib/parallel_unsafe_test_manifest.ts`), so they run in the
  serial pass, exempt from the budget, with every assertion kept.

Not checked: checkov, the config integration stage, the integration suites the
unit gate excludes, and a live fleet review. CI has not been observed.

## Test Plan

Added `worker/deno/tests/review_fleet_prs_disproof_format_6137_test.ts`, which
drives `reviewForPostWithEvidence` against a real git fixture. No existing test
was edited.

- Formatting variants: labelled, em dash, colon and line-break forms, plain
  labels, bold labels closed on either side of the colon, wrapped locations, and
  the posted form.
- Refusals, after the unchanged labelled form is accepted: another problem, Fix,
  line, longer line number or file; a missing Fix or `Fix:` label; extra words
  in the problem or Fix.
- A carried-forward gap built by the real `earlierFindingGaps`, copied with and
  without `:0`, and with another problem refused.
- A gap whose original has no Fix, copied with the gap's own Fix or none;
  another Fix, extra words, or that Fix in place of a real one are refused.
- A whole-file finding, a finding with no Fix, a two-paragraph Fix, a problem
  with regex characters and a problem that itself opens with `Problem:`.
- Two claims with 200,000 spaces are refused.

Existing coverage of the posted-text callers, all passing:
`worker/deno/tests/earlier_findings_3784_test.ts`,
`worker/deno/tests/pr_feedback_verifier_3784_test.ts`,
`worker/deno/tests/babysitter_review_verifier_4657_test.ts` and
`worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts`.

Brief rule: the related rules checked are the disproof paragraph in
`prompts/pr_review_brief/prompt.md`, the earlier-findings instruction in
`.claude/skills/review-fleet-prs/SKILL.md`, `DESIGN-PRINCIPLES.md`,
`docs/workflows/pr-feedback.md` and `docs/workflows/fleet-pr-babysitter.md`.
None restates the copy format, so none needed a change. Applied to this diff,
the new sentence agrees with the accepted and refused forms in the tests.
