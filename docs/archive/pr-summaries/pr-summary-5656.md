# PR Summary — Issue #5656

## Summary

The `## Notes for the reviewer` comment that `postCompletionAdvisory`
(`worker/deno/lib/phases/completion_phase.ts`) posts used to open with "The
implementing run was told about these findings once, in that same session." That
comment carries what the completion checks' second run reports, and the run was
given at most the first run's findings (none, when the note was not delivered).
Both intros (armed, and the still-draft variant from #4952) now open with the
sentence the issue proposed: "These findings are from the completion checks'
second run, made after the implementing run's one in-session note. That run saw
only the first run's findings, so a finding listed here may be new to it." The
rest of each intro is unchanged. The `reportSummaryRuleBlock` log line now reads
"Completion-gate findings reported on the re-run after the in-session note — the
pull request will carry them as one comment (Issue #4234)". Closes #5656.

## Spec

### Intent and Rationale

- The old sentence told reviewers, and the review-fleet-prs learning loop, that
  a run left a finding it had been handed, when the run never saw that finding.
  The new sentence is true whatever the re-run reports, provided the in-session
  note was delivered; see the next section for when it was not.

### Essential Design Decisions

- No comparison of the two attempts' findings: the issue rules it out, because
  the verifier words the same defect differently on each pass.
- Wording only. Nothing changes about when the comment is posted, what it
  carries, or auto-merge. #4234 still holds: one in-session note, then the PR is
  raised and armed.
- When the note was never delivered (`recoverFromSummaryRuleBlock` logs "The
  in-session completion note could not be delivered" and calls `rerunCompletion`
  anyway, `worker/deno/lib/summary_rule_gate_retry.ts`), the intro is only
  partly true: it still names an in-session note and says the run saw the first
  run's findings, though none reached it. Only "may be new to it" holds there.
  The issue lists this under "Limits of this evidence", fixes the sentence
  verbatim and rules out a new check, so it is recorded under "Not done".

### Undiscoverable Facts

- The evidence (two PRs in a private fleet repo, plus 40 matching log lines over
  four days on one host) is in that host's logs and is not in this repository.

## Evidence

Backend-only change: a user-visible comment string and a log message. No UI file
is touched.

```mermaid
sequenceDiagram
    participant C1 as Completion (1st run)
    participant A as Agent (recovery turn)
    participant C2 as Completion (2nd run)
    participant PR as Pull request
    C1->>A: one in-session note (1st run's findings)
    A->>A: changes the branch
    C2->>PR: reviewer note (2nd run's findings, may be new to the agent)
```

Docs and doc comments updated where they said the comment carries "whatever
remains", "what remains", "the remaining findings", "findings that remain" or
"the rest go into the reviewer note". In `docs/workflows/issue-processing.md`,
twelve places: "Acceptance-criteria closure before the PR" (the paragraph on
what the re-run posts and the flowchart edge into the PR, now "re-run: its
findings become a PR comment"), "An unmet criterion does not close the issue"
(one bullet), "Pre-PR verifier (Issue #3395)", "Independent review on two axes",
"A summary shortfall after the PR is not a failed run" (the opening paragraph,
the `summary_incomplete` outcome-table row, the paragraph under it and the
flowchart node `N`), two sentences in "The in-run recovery from a summary-rule
block" (the second-block sentence and the one on the advisory gates), and the
sentence in "Source-declared failure causes (Issue #3738)" that cites the pre-PR
verifier section. Also the runtime prompt `prompts/issue/prompt.md` (the
summary-rule gate paragraph, the "Rules" lead-in and the placeholder-token
rule), `DESIGN-PRINCIPLES.md`, `docs/SPEC-KIT-COMPARISON.md`, the header comment
of `worker/deno/tests/completion_phase_advisory_gates_4234_test.ts`, and the
source doc comments in `worker/deno/lib/acceptance_criteria_gate.ts`,
`worker/deno/lib/reproduction_status_gate.ts`,
`worker/deno/lib/summary_rule_gate_retry.ts` and
`worker/deno/lib/issue_worker_types.ts` (`summaryRuleBlocks` and
`completionAdvisoryComment`). Each now says the comment carries what the re-run
reports. Doc comments on `postCompletionAdvisory` and in
`reportSummaryRuleBlock` say the same.

A grep for "leftovers? (become|are|go)" over `docs/`, `prompts/`,
`worker/deno/lib/`, `README.md`, `DESIGN-PRINCIPLES.md` and
`CODING-STANDARDS.md` finds no hit that describes this comment outside
`docs/archive/`.

A grep for "told about these findings" and "findings remain after the
in-session" outside `docs/archive/` finds only the new negative assertions in
the tests. A grep of the tracked files outside `docs/archive/`
(`git grep -n -i
-E "remaining findings|what remains is one|findings that remain|whatever
remains|the rest go into|remain are one comment"`
over `docs/`, `prompts/`, `worker/deno/lib/`, `CODING-STANDARDS.md`, `README.md`
and `DESIGN-PRINCIPLES.md`) finds no hit that describes this comment. The hits
left are unrelated: `docs/MERGE.md:723` (ruleset findings),
`docs/workflows/pr-feedback.md:633` (the PR-feedback recovery turn),
`worker/deno/lib/quality_helpers.ts:378` (baseline findings) and a question
prompt in `prompts/grill-me/prompt.md`. A multi-line grep (`grep -zoP`, since
"remaining" and "findings" can split across a line break) in
`docs/workflows/issue-processing.md` finds only line 797, the handover note.

Issue numbers this diff adds as provenance: #5656: Reviewer-note comment says
the run "was told about these findings once" when the completion re-run reported
them for the first time (two private fleet PRs).

## Test Plan

- `worker/deno/tests/completion_phase_advisory_gates_4234_test.ts`: the two
  tests that already assert the comment body (`## Notes for the reviewer`,
  "auto-merge stays armed") now also assert the new sentence and the absence of
  "was told about these findings once". No assertion was removed.
- `worker/deno/tests/completion_draft_ready_4952_test.ts`: the ready and
  still-draft tests now assert the same pair on each comment. That covers both
  intro variants. No assertion was removed.
- Red against base: with only `worker/deno/lib/phases/completion_phase.ts`
  restored from `origin/main`,
  `deno task test:unit
  tests/completion_phase_advisory_gates_4234_test.ts
  tests/completion_draft_ready_4952_test.ts`
  failed (22 passed, 4 failed). With the fix it passed (26 passed, 0 failed).
- `deno fmt --check` on the four changed TypeScript files passed. The docs tests
  that reference the edited Markdown files passed (45 passed).
- The docs-only rewording of "whatever remains" sentences in
  `issue-processing.md` and `prompts/issue/prompt.md` was later extended by
  review-fix pushes. `deno task test:unit` over the whole unit suite, run from
  `worker/deno` on the code at 90e4bd9aa: exit 0 (37067 passed, 0 failed, 5
  ignored; 940 passed, 0 failed, 1 ignored in the second batch). Later
  review-fix commits changed only doc comments in `acceptance_criteria_gate.ts`,
  `reproduction_status_gate.ts`, `summary_rule_gate_retry.ts` and
  `issue_worker_types.ts`, plus `docs/workflows/issue-processing.md` and this
  summary; the suite was not re-run on them. Earlier babysitter pre-push runs on
  head 06749abbf reported a `deno task test:unit` failure that did not reproduce
  on this head.
- `./quality.sh < /dev/null` on an earlier head, before the last doc-comment and
  docs-only review-fix commits: exit 0, "Result: PASSED (with skipped checks)".
  It was not re-run on the final head. The gate skipped config integration and
  checkov itself; `deno tests`, lint, type check and fmt passed.

## Not done

- When the in-session note was never delivered, the comment's intro still says
  the run saw the first run's findings. The issue lists it as a limit of its
  evidence and asks for no check, so the worker does not detect it.
- No live PR was raised to observe the new intro. The issue's verification step
  ("raise a PR whose re-run reports a new verifier finding") happens on the next
  fleet run that hits the case.
