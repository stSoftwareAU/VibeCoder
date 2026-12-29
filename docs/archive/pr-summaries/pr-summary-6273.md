## Summary

Preserved governing text in drift review: the model question targets quotations
identified as false, stale or incomplete, and the deterministic check exempts
matches confined to acceptance-criterion text. Assessment claims and duplicate
claims elsewhere still trigger recovery. No new check was added.

Closes #6273

## Spec

### Intent and Rationale

- Reviewers quote both incorrect claims and true requirements. Removing the
  latter changes the contract instead of fixing the implementation.
- Reuse `parseClosureEntries`, the leading-status helper behind `subjectOf`, and
  the closure-field grammar to identify criterion boundaries; keep the existing
  quote extraction and normalisation contracts.

### Essential Design Decisions

- Only criterion subjects in the primary parsed acceptance closure section are
  exempt. Status, evidence, reviewer, reason and `unrequested` scope claims
  remain checked, including matches crossing a criterion boundary.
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
- Graft tools were unavailable. No live model was invoked; integration tests
  drive the real git-backed drift runner with controlled agent responses.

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

- Before the verifier retry, observed the criterion-only and wrapped-criterion
  regressions fail against base production code. The git-backed criterion-only
  case also failed on base with `reported` instead of `clean`. Both test files
  pass with the fix.
- Updated two prompt assertions under the issue requirement to
  `limit the instruction to sentences the change request says are wrong`: the
  false/stale/incomplete scope replaces the blanket rewrite rule. Existing
  false-claim recovery, correction-appended-below and unreadable-summary
  assertions remain intact.
- New tables cover bullet/numbered/checkbox entries, status spellings, hard
  wrapping, CRLF, emphasis/code normalisation, nested assessment fields,
  cross-boundary quotations, duplicate claims, unrequested entries and
  non-closure and field-label look-alikes. Field boundaries are read before
  normalisation. An empty-section boundary regression preserves base behaviour;
  it exposed a normalisation error in an intermediate implementation. The
  integration test checks a clean result with no response file for a sole
  criterion match, and successful recovery execution with the exact stale-quote
  residual and a response naming that quote for a duplicate outside it. Both
  cases verify that the summary, including the governing criterion, is
  preserved. The verifier retry replaced the request-recorder sequence assertion
  with these observable outcomes and a stateless external-agent fake.
- Verifier retry: from `worker/deno`,
  `deno task test:unit tests/pr_feedback_drift_check_3244_test.ts tests/change_request_quotes_3244_test.ts < /dev/null`
  passed (12 drift-runner tests and 37 quote-matcher tests). The focused
  drift-runner file also passed before the assertion replacement. Formatting,
  lint and type checking of the changed test passed. The full quality suite and
  live-model behaviour were not rerun in this retry.
- Before the verifier retry, targeted `deno task test:unit` passed 177 tests
  across the two changed files, existing drift suites and acceptance/closure
  grammar suites. Formatting, lint, type checking and `git diff --check` passed.
- Before the verifier retry, corpus method: extract quoted spans from tracked
  archived summaries and both changed test modules; feed each back as a
  synthetic finding against that file. Replay both base and head file bodies
  through both matcher versions. Separately insert a labelled criterion-only
  sentinel and an outside-criterion duplicate into every body, with expected
  results specified independently.
- Corpus snapshots: base had 1,774 archived summaries plus the two test modules;
  head also included this new summary. Base bodies produced 6,815 hits with the
  old matcher and 6,753 with the fix; head bodies produced 6,838 and 6,776. The
  62 removed hits were criterion-confined quotations. The new summary had no
  base copy and no extracted sentence-length quotes.
- Labelled probes: base bodies supplied 3,552 cases and head bodies 3,554. Old
  matcher false positives: 1,776 / 1,777 respectively; false negatives: 0. Fixed
  matcher false positives: 0; false negatives: 0 on both snapshots.
- Base/head closure-parser, issue-criteria-parser and existing `subjectOf`
  outputs agreed on every corpus body. No files were unreadable. Natural prose
  claims were not semantically adjudicated, so their absolute
  false-positive/negative rates remain unknown; the labelled probes measure the
  exemption and duplicate rule.

- Before the verifier retry, `timeout 900 ./quality.sh < /dev/null`: **passed
  with skipped checks**. Deno tests (643 seconds), lint, type checking,
  formatting, completeness, Markdown, Mermaid, Semgrep and gitleaks passed.
  Config integration skipped because `.config.json` was unavailable; Checkov
  skipped because no pinned executable/container was available. The earlier
  600-second run timed out before a final verdict; it was not counted as a pass.
- Before the verifier retry, `deno task pr-summary-check` with the issue body,
  `work-on` label and `origin/main` base: passed with zero blocked and zero
  not-checked gates; acceptance closure, two-axis review and bug reproduction
  were not applicable to this issue's metadata.

## Merge verification

CI and independent review remain pending.

## Limitations

No live-model behaviour or production feedback run was exercised. No push was
assigned or performed.
