# PR summary for issue #6153

## Summary

Closes #6153
Closes #5900
Closes #5916
Closes #5917
Closes #5922

Five scanners read text wrongly, so they either missed a fault or reported one
that was not there:

- **#6153:** ten source gates removed block comments with a regular expression.
  A `/*` inside a line comment or a string, such as `milestone/*`, hid all the
  code up to the next `*/`. They now share `stripComments`, and the copies are
  gone.
- **#5900:** the npm advisory job marked an advisory ready to repair although a
  second package still pinned the vulnerable version. It now stays deferred.
- **#5916:** the workflow auditor counted a tool named only in a YAML comment
  as a tool that runs.
- **#5917:** the auditor judged each workflow file alone, so a repository with
  lint, format and type checks in three files was told they were incomplete.
  It now combines files and names each one that contributed.
- **#5922:** the dummy-test scan read fixture text as code when a diff hunk
  began inside a template literal. Those lines now go to the reviewer, and the
  code after the literal is still judged.

It also fixes the generated npm advisory workflow for jq 1.7 and earlier, which
refused one unbracketed expression and so failed every run.

## Spec

### Intent and Rationale

- A gate that cannot see code reports nothing, which looks the same as a pass.

### Essential Design Decisions

- The hidden lines held no breach: every gate reports none on this repository
  after the change, so nothing had to be allowlisted.
- `foundIn` still names the best single file, so its readers are unchanged.
  `alsoFoundIn` lists the files that supply the rest. A Dependabot spec is still
  judged by one file.
- A `#` inside a `run: |` script is kept, because it is script text and not a
  YAML comment.
- A template literal is recognised from the first backtick in the hunk. A hunk
  that lies wholly inside one, with no backtick in view, still reads as code.

### Undiscoverable Facts

- `a workflow file naming renovate still satisfies npm-dependency-updates` in
  `tests/workflow_auditor_test.ts` named Renovate only in a comment, which is
  the fault #5916 reports. It now names it in a step.
- jq 1.8 accepts `{note: "a" + $b}`; jq 1.7.1 does not.

## Evidence

- Each gate is driven through its own entry point with the slash-star in a
  comment, a string and a template, with a real block comment as the control.
- The npm job tests run the generated script. With jq 1.7.1, 21 of them fail on
  the base and none fail here.

## Test Plan

- `tests/source_scan_hidden_code_6153_test.ts`
- `tests/npm_audit_track_5717_test.ts`
- `tests/workflow_auditor_test.ts`
- `tests/dummy_test_scan_comment_5688_test.ts`
