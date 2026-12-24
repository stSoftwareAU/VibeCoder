## Summary

The review brief said a moved test is never a loss, but the scan credits another
test file only when the moved text is the same. A test moved into a
parameterised helper was therefore sent back for a missing review note that the
brief had told the reviewer not to write. The brief now asks for a `replaced`
entry naming the helper, and the finding says that no other changed test file
gained the same text. Closes #6145.

## Spec

### Intent and Rationale

- The brief and the scan must agree on what a move is. The issue asks for the
  wording to follow the code, not for a looser match, which could hide a real
  removal.

### Essential Design Decisions

- `compareFile` and the decision rule in `protectionLossFindings`
  (`worker/deno/lib/test_protection_scan.ts`) are unchanged; only the finding's
  text changes. No gate, check or obligation is added.
- `CODING-STANDARDS.md` and its twin `prompts/coding_guidelines/prompt.md` state
  the same comparison, so their sentence now also says "moved with its text
  unchanged". The issue names only the brief and the finding.

### Undiscoverable Facts

- The issue's evidence is a private fleet PR; it was not opened. The case is
  reproduced with a fixture of the same shape.

## Evidence

Backend and prompt text only; no UI file changes.

| Test moved into a parameterised helper  | Before                           | After                                                 |
| --------------------------------------- | -------------------------------- | ----------------------------------------------------- |
| No note                                 | finding: "not moved to another…" | finding: "no other changed test file gained the same" |
| `replaced` note naming the helper       | approved                         | approved                                              |
| `replaced` note naming a missing symbol | finding                          | finding                                               |
| Brief's instruction for this move       | no entry needed                  | `replaced` entry needed                               |

The first new scan test and the brief test failed before the wording changed and
pass after it. The approved-note test passes on both, because the rule did not
change.

Not checked: a live fleet review with the new brief, and the full `./quality.sh`
locally. The local runs used stand-ins for the JSR and npm packages, so tests that
parse YAML could not run; CI runs the real gate.

## Test Plan

- Added to `worker/deno/tests/review_fleet_prs_regression_5692_test.ts`, beside
  the existing moved-test cases:
  - `a test moved into a parameterised helper with no note is a finding that says no other file gained the same text (Issue #6145)`
  - `a test moved into a parameterised helper with a replaced note naming the helper is approved (Issue #6145)`,
    with a control whose note names a symbol the helper does not hold.
- Added `worker/deno/tests/pr_review_brief_parameterised_move_6145_test.ts`, a
  documentation-drift test over the brief's Review Mode section.
- No existing test was edited.

Brief rule: the related rules checked are step 5 of
`prompts/pr_review_brief/prompt.md`, **Test-Driven Development (TDD)** in
`CODING-STANDARDS.md` and its twin in `prompts/coding_guidelines/prompt.md`,
step 4 of `.claude/skills/review-fleet-prs/SKILL.md`, and the test-change rules
in `prompts/issue/prompt.md`, `prompts/pr_feedback/prompt.md`,
`prompts/ci_fix/prompt.md` and `prompts/merge_conflict/prompt.md`. The last five
do not say when a move is credited, so they needed no change. Applied to this
diff, the rule finds nothing: no test was moved.
