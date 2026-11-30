# PR Summary — Issue #5659

## Summary

When the completion checks report findings, the run gets one in-session note. If
the host-disk guard refuses that note's agent invocation before the agent
starts, the note never reaches the run. Completion then re-ran and posted only
the re-run's findings. On the re-run the pre-PR verifier is usually "not
checked" for the same disk reason, so the first report's verifier findings were
lost. The comment also said the run had been given the note.

Now, when the invocation is refused before it starts, the worker records that
the note was undelivered. The reviewer comment carries the first report, plus
any section only the re-run reported. Its intro opens with "The in-session note
carrying the summary gates' findings could not be delivered, so the implementing
run saw none of them." An invocation that started and then failed keeps today's
comment. Its log line no longer says the note could not be delivered. Closes
#5659.

## Spec

### Intent and Rationale

- On the refused path nothing changes on the branch between the two attempts: no
  agent turn, no commit and no quality gate. So the first report still describes
  the head, and it is the record to post.
- The fix only changes which report is posted and what the intro says. The issue
  rules out a retry, a wait for disk, a second turn or holding the PR, and none
  is added.

### Essential Design Decisions

- **Assumption:** "never started" means the runner returned a
  `HostDiskParkError` with `agentStarted === false`, read through
  `protectiveStopOf` (`worker/deno/lib/summary_rule_gate_retry.ts`). That is the
  typed refusal `runClaudeWithTimeoutBody` returns before it spawns the agent
  (`worker/deno/lib/claude_runner.ts`), and it covers both the host-disk floor
  and the ephemeral cargo budget. The runner's other refusals before spawn are
  plain `Error`s. They depend on the run's configuration, and the same
  configuration already let the execute phase start, so they are not treated as
  undelivered.
- **No finding posted twice:** `undeliveredNoteFindings` in
  `worker/deno/lib/phases/completion_phase.ts` posts the first report's
  sections. It then adds each re-run section whose text is not already among
  them, and each standing violation whose text is new. On an unchanged head,
  every gate that does not call a model re-renders the same text. The pre-PR
  verifier is the one section that comes from a model run
  (`deps.claude.runPrePrVerifier`), so if the park has cleared by the re-run it
  can report the same defects in other words. Its sections are matched by gate,
  not text: a re-run section that starts with `PRE_PR_VERIFIER_COMMENT_HEADING`
  is left out when the first report already has one. A re-run verifier section
  is still added when the first report had none.
- **Re-run with no findings:** when the re-run reports nothing,
  `postCompletionAdvisory` posts the first report on its own. Without this, a
  first report whose only finding came from the verifier would reach no one.
- **Intro:** only the opening sentence changes. Both outcome sentences (armed,
  and the #4952 draft variant) are unchanged. The non-undelivered intro is
  byte-identical to today's. The new opening names the summary gates' findings
  rather than "these findings", so it stays true when a screenshot section,
  which has its own turn, is joined into the same comment.

### Undiscoverable Facts

- The issue's evidence comes from one host's worker logs (2026-11-26 to
  2026-11-29). Six runs had the invocation refused before it started; in one of
  them the first report's verifier findings were lost.

## Evidence

Backend-only change; no UI file is touched.

```mermaid
flowchart TD
    A[First completion attempt reports findings] --> B[recoverFromSummaryRuleBlock launches the note's invocation]
    B -->|ok| C[agent turn, commit, quality gate, completion re-runs]
    B -->|"HostDiskParkError, agentStarted=false"| D[state.completionNoteUndelivered = true]
    B -->|any other failure| E["log: invocation failed (note not called undelivered)"]
    D --> F[completion re-runs]
    E --> F
    C --> G[re-run's comment, today's intro]
    F -->|not undelivered| G
    F -->|undelivered| H["first report + re-run-only sections;<br/>intro: run saw none of them"]
```

Files changed:

- `worker/deno/lib/summary_rule_gate_retry.ts`: sets the flag on a refusal
  before start, splits the two log lines, and corrects the `@param blocked` doc.
- `worker/deno/lib/issue_worker_types.ts`: adds `PhaseState`'s
  `completionNoteUndelivered`, and documents what `completionAdvisoryComment`
  holds in that case.
- `worker/deno/lib/phases/completion_phase.ts`: adds `undeliveredNoteFindings`,
  which matches the pre-PR verifier's sections by their heading.
  `reportSummaryRuleBlock` and `postCompletionAdvisory` both use it, and the
  intro is split into an opening and an outcome.
- `docs/workflows/issue-processing.md`: the reviewer-note paragraph names the
  undelivered case. The stale sentence saying a recovery invocation that could
  not launch leaves "the original block … unaltered" now says completion
  re-runs.

Issue numbers this diff adds as provenance:

- #5659: A refused in-session completion note drops the first report: its pre-PR
  verifier findings reach neither the run nor the pull request, and the comment
  still says the run was told (NEAT-AI-core#804 and private fleet PRs)

## Reproduction

- **symptom** — after a refused note, the reviewer comment carries only the
  re-run's report: the first report's verifier finding is missing, and the intro
  says the run had the note.
- **status** — `verified` —
  `worker/deno/tests/completion_undelivered_note_5659_test.ts` failed 5 of 5
  against the unfixed production files (`completion_phase.ts`,
  `summary_rule_gate_retry.ts` and `issue_worker_types.ts` from main
  `4f3f0d873`), with no test double changed:
  - (a) failed on the missing first-report finding ("Expected actual … to
    contain: 'a stubbed first-report finding that must reach the reviewer'").
  - (b) failed because no reviewer comment is posted at all (`onPr.length` 0,
    expected 1).
  - (c) failed on its "no warn says `could not be delivered`" check.
  - (d) failed on the missing first-report finding: only the re-run's reworded
    one was posted.
  - (e) failed on the missing undelivered intro; the re-run's comment, which
    carries the verifier finding, was posted alone.

  All 5 pass after the fix. With `added` in `undeliveredNoteFindings` emptied,
  or with the re-run's verifier section always left out, (e) fails and the other
  4 still pass.
- **regression test** —
  `worker/deno/tests/completion_undelivered_note_5659_test.ts`

## Test Plan

- New `worker/deno/tests/completion_undelivered_note_5659_test.ts`, which drives
  the real `workOnIssueCompletion`:
  - (a) The invocation is refused before it starts
    (`HostDiskParkError(…, false)`). The first verifier call returns a finding
    and the second is `not_checked`. The summary carries a result placeholder,
    so both attempts block. Asserts:
    - the PR is raised and armed, the agent runner is called once and the
      verifier twice;
    - the one PR comment carries the verifier finding and the placeholder
      section exactly once;
    - it carries the undelivered intro and "auto-merge stays armed", and not
      "That run saw only the first run's findings" or "was told";
    - a warning says the invocation was "refused before it started".
  - (b) The same refusal, but with no placeholder and an issue not labelled
    `bug` (so the reproduction-status gate does not block either), so the re-run
    reports nothing and `postCompletionAdvisory`'s fallback is the only source
    of the first report's finding. It fails with that fallback removed. The
    comment still carries the first report's verifier finding and the
    undelivered intro.
  - (c) An invocation that started and then failed, run twice: once with
    `HostDiskParkError(…, true)` and once with a plain `Error`. The comment
    carries only the re-run's report, without the verifier finding, under
    today's intro. No warning says "could not be delivered", and one says "The
    agent invocation carrying the in-session completion note failed".
  - (d) The refusal of (a), but the re-run's verifier runs and reports the same
    defect in other words. The comment carries the first report's finding,
    exactly one "The pre-PR verifier found blocking problems." heading, not the
    reworded finding, and the placeholder section once.
  - (e) The refusal of (a), but the first verifier call is `not_checked` and the
    re-run's verifier reports a finding, so the re-run has a section the first
    report lacks. The one comment carries that finding once, the "The pre-PR
    verifier found blocking problems." heading once, the placeholder section
    once and the undelivered intro.
- On the final head: the 5 #5659 tests pass, and
  `completion_phase_advisory_gates_4234_test.ts`,
  `completion_phase_pre_pr_verifier_3395_test.ts`,
  `pre_pr_verifier_3395_test.ts` and `summary_rule_gate_retry_test.ts` pass with
  them (125 tests, 0 failed).
- Before the heading match: 9 files passed, 77 tests, 0 failed. The files are
  `completion_undelivered_note_5659_test.ts`,
  `completion_phase_advisory_gates_4234_test.ts`,
  `completion_draft_ready_4952_test.ts` (its draft intro assertions still pass
  unchanged), `completion_phase_summary_rule_retry_test.ts`,
  `completion_phase_verifier_unmet_fold_4591_test.ts`,
  `completion_phase_reviewer_note_folds_4583_test.ts`,
  `completion_phase_pre_pr_verifier_3395_test.ts`,
  `agent_run_compare_ref_4630_test.ts` and
  `gate_retry_finish_deadline_4245_test.ts`, all under `worker/deno/tests/`. No
  existing test was edited.
- The undelivered opening joined with the draft outcome has no test of its own.
  The outcome text comes from the same branch the #4952 draft tests already
  cover.
- `./quality.sh < /dev/null` before the heading match: exit 0, "Result: PASSED
  (with skipped checks)". The gate itself skipped config integration and
  checkov. A first run, under a 600-second `timeout`, was cut off after its
  static stages had passed.

## Not done

- None of the issue's proposed fix is left undone. The review-fleet-prs ledger's
  tracking of the `undelivered-note-drops-first-report` pattern belongs to that
  review round, not to this diff.
