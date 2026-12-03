## Summary

The fleet reviewer's test-change check (`assessTestChanges`) now has a
deterministic floor under the model's judgement. It no longer relies only on the
model calling a test change "meaningful":

- **(a) Lost protection.** Each edited test file at the PR head is compared with
  the merge base. The check reads the test declarations, assertions and skip
  markers it recognises, with comments blanked and string, template and regex
  contents masked. A demonstrated loss (fewer declarations or fewer assertions
  at the head, or evidence an existing test has been newly disabled) is a
  finding when the file has no test-change note. New conditional tests and
  moved markers do not count as lost protection. Another changed test file is credited only
  with what it gained over its own merge base, so a re-wrapped or moved
  statement is not lost; a commented-out one is. A statement changed in place
  (a rename, a reworded or tightened assertion) is left to the review's
  classification, and is a finding only when the review reported no test
  change. The merge base is the trusted target, so a merge resolution that
  drops a test the base added shows up the same way. An edited file it cannot
  read is reported, also a finding when the file has no note.
- **(b) Superseded issue text.** An `expected-value` note can quote an older
  issue. If the current statement it replaces was introduced by a base commit
  since that issue was created that does not cite a governing issue holding the
  quote, the base set it later, and the issue text alone does not
  authorise the change. Base renames are followed to the old path. That is a
  finding, and a check that cannot run is a finding too.

`CODING-STANDARDS.md` (TDD rule 3 plus a new paragraph), its twin in
`prompts/coding_guidelines/prompt.md`, the review brief, `SKILL.md`, and the
issue, CI-fix, PR-feedback and merge-conflict prompts now state the same rule.
Several criteria are still partial (below). Part of #5692.

## Spec

### Intent and Rationale

- The issue asks to reuse the existing review mechanisms rather than add a gate.
  The fleet reviewer already reviews every fleet PR head: issue implementations,
  review-fix and CI-repair pushes, conflict-resolution merges and milestone
  rollups. So the checks extend its deterministic assessor
  (`.claude/skills/review-fleet-prs/scripts/test_change_policy.ts`) and add no
  model call.
- The checks compare against the merge base, not the base tip. A test the base
  added after the branch point is not "removed" by a stale branch, but one a
  merge resolution dropped is.

### Essential Design Decisions

- **The test-change note stays the unit of evidence, per file.** A finding asks
  for a `testChangeNotes` entry, and the existing `checkNote` checks then judge
  it. Any note for a file silences check (a) for that file. Lost statements are
  not matched one by one to what the note covers.
- **Only demonstrated loss blocks without a note.** Statements are compared as
  squashed text (whitespace and commas removed), then counted per kind. Fewer
  declarations or assertions, or a skip on an existing test, is a loss. A statement
  changed in place keeps its kind's count, so it is judged by the review's
  classification, as the brief says: a rename is `trivial` and a stricter
  expectation `tightened`, neither needing a note. A review of `none` with a
  changed statement is still a finding, because the review never judged it.
  The posted fix asks the author to restore the test or say in the pull
  request what changed, since a `testChangeNotes` entry is the reviewer's
  field. Findings quote statements as code spans that keep `<` and `>`.
- **Unreadable input fails closed.** An edited file over the 60-read cap,
  unreadable, or missing from the compare list is "not scanned", a finding
  unless it has a note. Each edited file gets its head and merge-base reads
  before any other changed test file, so added files cannot starve it, and a
  capped file's fix asks to split the pull request. A file with no recognised
  statements has nothing to lose and passes unreported. A supersession check
  that cannot run is a finding. Assumption: the issue's "block only demonstrated
  loss" does not override the standard that skipped input is never a pass.
- **Check (b) asks whether the statement was present before the change.** It
  reads parent snapshots newest first to identify the introduction of the
  current statement, rather than attributing it to an unrelated older edit.
  A commit citing a governing issue holding the quote is not a newer contract.
  It follows base
  renames (up to three) to the old path, and uses the base path for a file the
  PR renamed. It does not match patch lines. A move or re-wrap after the issue
  is therefore not a "newer contract", and a base change to one line of a
  wrapped assertion is.

### Undiscoverable Facts

- The pre-PR verifier uses the same brief but does not run `assessTestChanges`
  (it is called only from `.claude/skills/review-fleet-prs/scripts/post.ts`). So
  the deterministic checks bind at the fleet reviewer, and the worker's own
  pre-PR pass relies on the prompts.
- `decidePostOutcome` with `assess: false` (an audit send-back) skips the
  assessor, as before.

## Evidence

Backend and prompt change only; no UI file is touched.

```mermaid
flowchart TD
    R[fleet reviewer: model review of PR head] --> A[assessTestChanges]
    A --> S[scanRemovedProtection:<br/>merge base vs head per edited test file]
    S -->|fewer statements or a new skip, no note| F1[finding: protection removed]
    S -->|changed in place, review none| F4[finding: change not reviewed]
    S -->|cannot scan, no note| F2[finding: not scanned]
    A --> N[checkNote per testChangeNotes entry]
    N -->|expected-value, file lost statements| C[checkSuperseded:<br/>walk parent snapshots to identify the introducing commit]
    C -->|introduced later by a foreign commit| F3[finding: superseded issue text]
    C -->|present before, or no commits since| OK[approved if every other check passes]
```

Issue numbers this diff cites:

- #5692: Preserve meaningful regression assertions across implementation, CI
  repairs and milestone merges
- #4655 is cited only in existing test file names, unchanged by this PR.

Related existing rules I checked and aligned: TDD rule 3 in
`CODING-STANDARDS.md`; "An edited expectation must still go red without its
guard"; the #5052 how-assertion rule in `prompts/issue/prompt.md` ("Change only
what the issue changes"); the test-change policy in
`prompts/pr_review_brief/prompt.md` step 5; and the pr_feedback test-change
paragraph. The coverage carry-over check retired by #5247 is not reinstated, and
nothing adds mutation, fuzzing or coverage discovery. I applied the new rule to
this PR's own diff. Its one edited existing-test expectation (below) keeps its
guard. The merge-conflict paragraph first read as absolute; it now names the
exceptions the standard allows.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Inspect existing test changes against trusted target/default
  (including tests introduced during sync) across issue implementation,
  review-fix, CI repair, conflict resolution and rollup — evidence:
  `.claude/skills/review-fleet-prs/scripts/regression_scan.ts`,
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts::merge drops a recent base test: trivial review, no note, finding names the declaration`,
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts::an old issue changes the expected amount despite a newer base contract`
  — reviewer: partial — reason: these checks run in the fleet reviewer, which
  sees every path's PR head, but not in the worker's pre-PR verifier. The scan
  reads declarations and assertions, not changed fixture inputs. There is no
  rollup-specific fixture.
- **partial** — Preserve positive/negative/boundary behaviours; permit
  legitimate refactors, replacement tests and removal of brittle
  implementation/how assertions per #5052. Never demand identical source lines
  or call counts — evidence:
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts::equivalent moved test passes: re-indented and re-wrapped in an added test file`,
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts::a removed how-assertion with a justified note is approved`
  — reviewer: partial — reason: moved and re-wrapped tests pass with no note,
  and so do a rename and a tightening the review classes `trivial` or
  `tightened`
  (`classification: a rename with a trivial review and no note is approved, not sent back`).
  A removed how-assertion still needs a test-change note.
- **partial** — Reuse existing assertion review/summary mechanisms; block only
  demonstrated loss of still-required behaviour, with exact evidence and focused
  automated repair; do not add an independent generic AI gate or speculative
  rejection — evidence:
  `.claude/skills/review-fleet-prs/scripts/test_change_policy.ts`
  (`assessTestChanges`, `checkSuperseded`) — reviewer: partial — reason: the
  existing notes and findings path is reused, and no AI gate is added. The
  fail-closed "not scanned" and "check could not run" findings block without
  shown loss.
- **partial** — Deterministic regression fixtures: old issue changes expected
  amount despite newer trusted contract; merge drops recent base test; same test
  name with weakened assertion; equivalent moved test and authorised contract
  change pass; irrelevant how assertion can be removed; repair cannot bypass
  review — evidence:
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts` — reviewer:
  partial — reason: all six fixtures exist. "repair cannot bypass review" is
  shown at the assessor (a review classed `none` still gets the finding, and a
  removed assertion is a finding whatever the review), not by driving a CI-fix
  or feedback run. An expected value changed in place under a `trivial`
  review is left to the model.
- **partial** — Update current standards/prompts and relevant worker integration
  where missing; TDD and existing deterministic checks — evidence:
  `CODING-STANDARDS.md`, `prompts/coding_guidelines/prompt.md`,
  `prompts/pr_review_brief/prompt.md`, `prompts/issue/prompt.md`,
  `prompts/ci_fix/prompt.md`, `prompts/pr_feedback/prompt.md`,
  `prompts/merge_conflict/prompt.md`, `.claude/skills/review-fleet-prs/SKILL.md`
  — reviewer: partial — reason: standards and prompts are updated. The worker's
  pre-PR verifier (`worker/deno/lib/pre_pr_verifier.ts`) does not run the
  deterministic checks yet.
- **unrequested** — Python, Go, Rust, Java/Kotlin, bats/shell and Pester
  statement shapes in `regression_scan.ts` — reviewer: unrequested — reason:
  `isTestPath` selects test files in those languages. Without the shapes, those
  files would be skipped silently.
- **unrequested** — the 60-read cap, the 100-commit limit and the three-rename
  limit, each with a fail-closed finding — reviewer: unrequested — reason: these bound the gh calls
  per review, and input beyond them is reported, never passed.
- **unrequested** — a small tokeniser (`maskSource`) and skip-marker shapes in
  `regression_scan.ts` — reviewer: unrequested — reason: the gate-over-text
  standard requires comments and literals blanked before matching, and a gained
  skip is lost protection the counts alone miss.
- **unrequested** — `probeContents`, `validBaseRef` and helpers moved to
  `.claude/skills/review-fleet-prs/scripts/gh_contents.ts`, and the `retryOf`
  helper — reviewer: unrequested — reason: the scan reuses them without copying
  them, and the helper replaces three identical returns.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text: comment and duplicate evasion, plus
  look-alike matches — evidence:
  `.claude/skills/review-fleet-prs/scripts/regression_scan.ts` — reason:
  fixed in this diff. `maskSource` blanks comments and masks string, template
  (with `${…}` nesting), triple-quoted and regex contents before matching and
  before counting parentheses. Statements are compared as counts, not
  substrings. Declarations no longer match `re.test(` look-alikes. Evasion
  table: line and block comments, a commented-out or triple-quoted assertion,
  `/*` or `(` inside a string or regex, one of two identical assertions
  removed, a move to a file that already held the assertion, and `ignore:`,
  `.skip(`, `.only(`, `#[ignore]`, `@pytest.mark.skip` and `t.Skip(` are each
  detected and tested. Known limits, pinned in tests and named in the
  standard: dead code (`if (false)`), an early `return`, and a removal offset
  by an added statement of the same kind in that file. Python floor division
  `//` is read as a comment.
- **violation** — Writing a gate over text: the re-wrapped variant in the
  superseded check — evidence:
  `.claude/skills/review-fleet-prs/scripts/test_change_policy.ts:1117` — reason:
  fixed in this diff. Supersession compares presence at successive parent
  snapshots, with a re-wrapped fixture and a mixed-history fixture.
- **violation** — No silent pass on unread input (languages, absent-at-head,
  compare-list cap, unscannable file with an `expected-value` note) — evidence:
  `.claude/skills/review-fleet-prs/scripts/regression_scan.ts:227` — reason:
  fixed in this diff. More statement shapes are recognised, and an edited file
  that cannot be read is reported as not scanned; one with no recognised
  statements has nothing to lose. The assertion-span cap rose to 40 lines.
- **violation** — Every outcome of a branch you add needs a test — evidence:
  `worker/deno/tests/review_fleet_prs_regression_5692_test.ts` — reason: fixed
  in this diff. Tests now reach the read cap, the missing merge base, a contents
  error, the compare-list miss, and the non-list, invalid-sha and parent-read
  retries.
- **violation** — Prose about the PR's own change over-claims "every edited test
  file is compared" — evidence: `CODING-STANDARDS.md:959` — reason: fixed in
  this diff. All five restatements now name the conditions and the not-scanned
  path.
- **violation** — Restatement contradicts its rule: the merge-conflict paragraph
  was absolute — evidence: `prompts/merge_conflict/prompt.md:28` — reason: fixed
  in this diff. It now names the newer-issue, moved or replacement, and
  how-assertion exceptions.
- **violation** — Fake asserts the request instead of answering by it —
  evidence: `worker/deno/tests/review_fleet_prs_regression_5692_test.ts:95` —
  reason: fixed in this diff. The fake now answers by `sha` and `since`.
- **clean** — Fail-closed gh handling with argument arrays; DRY (helpers moved,
  not copied); the twin paragraph is identical in `CODING-STANDARDS.md` and
  `prompts/coding_guidelines/prompt.md`; named tests exist; no workflow change;
  no `/tmp`, env or clock use in tests; path and ref encoding. Review-enforced
  rules checked: dummy and how tests, documentation-drift conditions, check
  where you insert, behaviour another issue delivers.

## Test Plan

- New: `worker/deno/tests/review_fleet_prs_regression_5692_test.ts`. It covers
  the six fixtures the issue names, the fail-closed outcomes, and unit and
  hostile-input tests of `protectedStatements`, `squash` and `lostStatements`.
  It goes red on base, because the module it imports does not exist there.
  The hostile-input tests assert each pattern's result on a long run; none
  uses a clock.
- Review round 2 tests in the same file (look-alikes, additions-only credit,
  rename and tightening classification, code-span quoting, cap boundary at 30
  and 31 edited files and with 50 added files, same-issue base commits, base
  renames, skip markers, pinned limits). Against the previous head's
  `regression_scan.ts`, a removal after `const GLOB = "tests/*.ts";` and an
  added `ignore: true` both gave `lostStatements` = `[]`, and a rename gave a
  lost statement; the new tests pin the opposite.
- Corpus run (gate-over-text rule 2) over the 2,627 test files
  `isTestPath` selects in this repo: 144,089 statements; 151 files with none.
  Unchanged file and a prepended `const GLOB = "tests/*.ts";` line: 0 false
  positives (the previous head hid statements in 96 files this way). Deleting
  the first one-line assertion of each of 2,303 files: 2,302 reported as
  removed; the one miss is a line inside a template-literal fixture, which is
  correct. Files where a raw `^Deno.test(` or `^assert…(` line count exceeds
  the scanner's (9 and 22) were inspected: fixtures inside template literals,
  or an assertion nested in another.
- Edited fakes, so existing tests reach the logic they assert past the new
  compare/contents precondition:
  - `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`: the fake
    answers compare and serves base contents at the merge base.
  - `worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts`: the
    same change. Its
    `never approved: a meaningful change with no usable note is changes_requested`
    failed in the first gate run with
    `unexpected gh call: api repos/acme/widgets/compare/…` and now passes.
- One edited expectation:
  `negative: a meaningful change with no note at all is sent back, not approved`
  in the 4655 test. `assertEquals(calls, [])` became "no call other than compare
  and contents". Obsolete: "no gh call at all", because the scan now reads
  compare and contents for edited files. Still required, and still asserted: the
  single "meaningful test change has no review note" finding, nothing approved,
  and no issue-resolution call (`pr view`, `issues/N`). Lost: the filter would
  also hide an unrelated contents read.
- Targeted runs after the round 2 fixes: every test file that imports
  `test_change_policy.ts`, `regression_scan.ts` or `post.ts` (18 files) gave
  612 passed, 0 failed.
- `./quality.sh` on e2ab9599d: "Result: PASSED (with skipped checks)". Config
  integration (no `.config.json`) and checkov (not installed) were skipped. The
  run before it, on a92bdeae5, failed only
  `worker/deno/tests/dummy_test_scan_5016_test.ts::large named registrations avoid quadratic lookup`.
  That test is a wall-clock growth ratio in a file this PR does not touch, and
  it passed when run on its own.

Not checked:

- No end-to-end run of the fleet reviewer against a live PR.
- The pre-PR verifier does not run the new checks (see the Acceptance Criteria).
- The fake `gh` reply shapes for `compare` and `commits` follow the GitHub REST
  docs and the `--jq` projections, not a captured live reply.

## Verifier follow-up (pre-PR findings)

- A merge-base test-directory file with no recognised declarations or assertions
  (fixture, helper) now loses nothing and gives no finding; real read failures
  still fail closed —
  `tests/review_fleet_prs_regression_5692_test.ts::scan: a file absent at the head is not scanned; a fixture or helper with nothing recognised loses nothing`.
- Another changed test file is credited only with what it gained over its own
  merge-base copy, so an identical assertion it already held no longer masks a
  removal —
  `lostStatements: another changed file's unchanged identical assertion does not mask a removal`.
- Statements inside `/* … */` block comments and Python triple-quoted blocks are
  no longer counted —
  `lostStatements: an assertion wrapped in a block comment is lost`.
- Superseded by review round 2: a changed assertion with no note is now a
  finding only when the review reported no test change; the weakened-assertion
  and changed-amount fixtures still fail, through the count and through check
  (b).

## Review round 2 (change request on PR #5696)

- `/*` or a triple quote inside a literal no longer hides statements:
  `maskSource` —
  `look-alike: a /* inside a string or glob is not a comment opener`.
- An additions-only modified test file is credited only with its gains —
  `scan: an additions-only modified file's existing identical assertion does not mask a removal`.
- A rename or tightening classed `trivial` or `tightened` is not sent back;
  statements are quoted with `<` and `>` —
  `classification: a removed assertion is a finding whatever the review, quoted with its angle brackets`.
- The wall-clock hostile test now asserts results —
  `hostile input: each new declaration and assertion pattern gives its result on a long run`.
- Reads are budgeted per edited file, the cap is 60, and a capped file's fix
  asks to split the PR —
  `cap: 30 edited files fit exactly; the 31st is the one not scanned`.
- Same-issue base commits and base renames are not newer contracts —
  `superseded: a base commit that served the same issue is not a newer contract`,
  `superseded: a base rename after the issue is followed to the old path`.
- Skip markers are detected; dead code and early return are pinned limits —
  `skip markers: a newly ignored or skipped test is a removal, whatever the review`.
- `CODING-STANDARDS.md` and its twin now say a file with no recognised
  statements passes unreported.

## Review round 3 follow-up

- In non-shell test paths, adjacent block comments are recognised; shell-glob
  handling uses the file path. Added an assessor regression for a commented-out
  assertion after `void 0/*`.
- Wrapped Deno `ignore:` values are checked across masked blank/comment lines.
  Added assessor fixtures for true, a condition, and false.
- Supersession identifies the most recent introduction of the current statement
  in the bounded base history, ignoring formatting-only changes. Mixed history
  with a same-issue introduction is permitted; a foreign introduction remains
  a finding.
- Changes prepared through the GitHub connector; targeted Deno tests and full
  Quality are not independently run locally and must pass before merge.

## Review round 4 follow-up

- PowerShell `<# ... #>` block comments are masked in `.ps1`, `.psm1` and `.psd1` paths using the existing comment state, while quoted delimiters remain literal.
- Added assessor regression `PowerShell block comments cannot hide removed Pester protection`: a commented-out assertion, a commented-out entire test, a quoted delimiter before a removed test, and an unchanged quoted-delimiter control.
- Connector changes only; targeted Deno tests and full CI have not been run locally. Required CI remains a separate merge gate.

## Review round 5 follow-up

- Scope Deno ignore markers to top-level options of named object test registrations; distinguish existing from new names. Credit moved skip markers; other recognised forms use net declaration increases, with ambiguous mixed changes left for model review. Scope shell skip to shell paths.
- Add assessor fixtures for conditional additions, moves, ordinary/nested argument properties, mixed new-and-disabled-existing, and `.only(`.
- Remove duplicated review-brief guidance from SKILL.md. No quality check is disabled.
- Prepared via connector; local Deno/Quality and recent merged-diff replay not run. Independent CI and review remain required.

## Boolean skip-state review follow-up

Normalise redundant parentheses around literal true and false before comparing
named Deno ignore options. Equivalent unconditional skips no longer produce a
loss finding; an enabled-to-disabled transition remains blocking. Added assessor
regressions in both directions, including a parenthesised false control. A targeted historical replay is recorded below.

## Historical skip-marker replay (targeted sample)

Read both full snapshots of the three merged test-file pairs the reviewer
identified, using the first parent and merge commit. Replayed the pure scanner
logic from `069d2d1` in a read-only JavaScript transcription (TypeScript
annotations removed; not an imported Deno module). No repository files were
modified by the replay.

| Merge commit | Test file | Skip markers before/after | Skip findings |
| --- | --- | --- | --- |
| `08419e699` | `issue_executor_enforcement_test.ts` | 2 / 3 | 0 |
| `1f30d8dbd` | `pid_guard_identity_501_test.ts` | 0 / 2 | 0 |
| `da0a5edb5` | `container_entrypoint_test.ts` | 1 / 2 | 0 |

All three complete historical file pairs produced zero removal findings,
including zero false skip-loss findings. Five explicit controls also matched
expectations: equivalent true, equivalent false, and narrowing a conditional
skip produced no findings; enabled-to-disabled and conditional-to-unconditional
skip changes both produced findings (zero false negatives in those two
controls). This is a targeted sample, not a fleet-wide replay or a claim that
the Deno module itself was executed locally. The checked-in Deno assessor tests
and independent CI/review remain the authoritative verification.
