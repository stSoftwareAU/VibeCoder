# PR Summary — Issue #5688

## Summary

The dummy-test scan masked each diff hunk with no context from above it. In an
edited file, a hunk that starts inside a block comment was therefore read as
code: comment prose such as `requires it (Issue #5676)` matched the `it (` test
pattern and became a definitive `no-assertion` finding, which `post.ts` adds
whatever the reviewer says. A hunk of an edited file whose first line is not
line 1 is now read with that missing context in mind. Closes #5688.

## Spec

### Intent and Rationale

- A `*/` that closes no `/*` in view proves the hunk began inside a comment (a
  stray closer is not valid code). In that case the text up to it is masked as
  comment, so the result matches the same prose with its `/**` in view.
- When the hunk opens on a `* …` line and no closer is in view, the scan cannot
  tell comment from code. A verdict there becomes a `comment` checklist note
  instead of a finding. This is the uncertainty path the issue asks for: the
  reviewer judges these lines, and the code does not refuse them.

### Essential Design Decisions

- The comment reading applies only to hunks that lack the start of the file
  (`!isNew` and a first line after line 1). New files and hunks from line 1 are
  masked as before.
- The "unplaceable" region runs from the hunk's first line to the first raw
  `*/`, or to the end of the hunk when there is none. Code after that closer is
  still judged as before. `add` and `note` route any verdict on a line in that
  region to a `comment` note.
- `DummyTestNote.kind` gains `comment`, with its own checklist text and a
  preamble clause. The `unseen` text ("asserts nothing the diff shows") would be
  false for a line that may not be a test at all.
- A hunk that starts inside a comment with no `*` prefix and no closer in view
  is still read as code. This corner is marked `SIMPLE-ON-PURPOSE` in
  `maskHunk`, and the docs bullet scopes the claim to `* …` lines.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@8a54528da5fd — since
  2026-11-30T23:17:30Z (issue opened) — 3 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE. Classification: **actionable**. The
  three listed commits (#5800, #5687, #5689) touch only
  `repo_settings_harden_test.ts`, the file where the false finding appeared.
  None of them touches `worker/deno/lib/dummy_test_scan.ts`. The NOT-checked
  names (`Deno.test`, `post.ts`) are an API and a script that this change does
  not alter.
- The PR #5687 hunk (`@@ -4,8 +4,10 @@` in
  `worker/deno/tests/repo_settings_harden_test.ts`) closes its comment with `*/`
  inside the hunk. The stray-closer path therefore covers the reported case on
  its own. Regression case (a) reproduces that shape.

## Evidence

This is a backend change. The scanner is exercised through its public entry
point, `scanDummyTests`, with hand-built unified diffs.

```mermaid
flowchart TD
    H[hunk text] --> S{file start in view?}
    S -- yes --> C[mask as code]
    S -- no --> X{stray */ in view?}
    X -- yes --> M[mask up to it as comment]
    X -- no --> P{first line ' * ...'?}
    P -- no --> C
    P -- yes --> U[mask as code; verdicts up to first */ become 'comment' notes]
```

## Test Plan

- Added `worker/deno/tests/dummy_test_scan_comment_5688_test.ts` with seven
  cases:
  - (a) The PR #5687 hunk shape gives no finding and no note.
  - (b) Control: the same prose as a complete comment gives nothing.
  - (c) A hunk that opens on comment prose with no closer gives one `comment`
    note, whose item text names the block comment.
  - (d) A stray closer followed by code: only the empty test is refused, and the
    asserting test is accepted.
  - (e) An edited hunk that starts in code still refuses
    `Deno.test("empty", () => {});`.
  - (f) An unplaceable region followed by `/** doc */` and an empty test gives a
    note for the prose and a finding for the test.
  - (g) A Rust hunk that starts inside a comment refuses only the real
    `#[test] fn empty() {}`.
- Red against the unfixed code, observed: (a) reported
  `repo_settings_harden_test.ts:7 no-assertion`, (c) reported
  `:11 no-assertion`, and (f) reported `:8` as well as `:10`
  (`3 failed | 4 passed`). (b), (d), (e) and (g) are guards and pass on base.
- After the fix, `deno test -A` passed on the new file,
  `tests/dummy_test_scan_5016_test.ts`,
  `tests/dummy_test_scan_growth_5236_test.ts` and
  `tests/dummy_test_scan_wiring_5016_test.ts` (85 passed, 0 failed). No existing
  test was edited.
- `./quality.sh < /dev/null` was run on the committed fix (fd01f8db9);
  afterwards only a one-line `SIMPLE-ON-PURPOSE` comment was added (fmt, lint
  and the new test re-run and passed). Result: PASSED (config integration and
  checkov skipped by the gate itself).
- Docs updated to match: the `CODING-STANDARDS.md` dummy-test scan bullets,
  `docs/review-checklists.md` "Dummy-test scan checks", and
  `.claude/skills/review-fleet-prs/SKILL.md`, which lists what the scan puts in
  the checklist.

## Not done or not checked

- No spec or standards reviewers were dispatched, because the issue has no
  acceptance-criteria list.
- A hunk that begins inside a block comment whose lines do not start with `*`,
  and whose closer is out of view, is still read as code.
- A hunk that begins inside a multi-line template literal is the same class of
  fault and was not addressed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
