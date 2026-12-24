# PR summary: prompt and documentation corrections

## Summary

Five small wording corrections, with no worker code change.

- `prompts/issue/prompt.md`: both partial-delivery examples now put
  `Part of` with the issue number in a paragraph of its own, the only form the
  review policy reads (#5984).
- `prompts/ci_fix/prompt.md`: the scratch-file check asks for what it is about,
  that no scratch file is staged (#5978).
- `CODING-STANDARDS.md`: the evasion-table step keeps the one instruction about
  `gh` guards and drops the wider command-line wording (#5976).
- `docs/MERGE.md`: the stand-down owner bullet has its code spans the right way
  round again (#6007).
- The repo-context and TokenEconomizer trial bars gain a duration clause, and
  each page names where the figure is read from (#5925).

Closes #5984
Closes #5978
Closes #5976
Closes #6007
Closes #5925

## Spec

### Intent and Rationale

- Each passage taught or showed the wrong thing; the fix is the shortest correct
  wording, not another rule beside it.

### Essential Design Decisions

- The TokenEconomizer verdict command applies three clauses and code is out of
  scope for #5925, so the page says the duration clause is checked by hand.
- Repo-context index time runs before the agent, so it is added to the
  candidate's duration, as the existing build-time clause requires.

### Undiscoverable Facts

- The figures source #5925 asks for exists per run: the run-stats comment's
  `Duration` line. The callback document carries no duration.

## Evidence

- The summary-file test in `issue_prompt_criteria_less_closure_4477_test.ts`
  now pins the standalone paragraph.

## Test Plan

- Prompt, trial-page and documentation tests, `deno task check:manifests` and
  markdownlint on the changed files.
