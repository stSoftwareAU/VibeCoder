## Summary

The fleet reviewer's test-change check (`assessTestChanges`) now has a
deterministic floor under the model's judgement. It no longer relies only on the
model calling a test change "meaningful":

- **(a) Lost protection.** Each edited test file at the PR head is compared with
  the merge base. The check counts the test declarations and assertions it
  recognises. Each one with fewer copies at the head is a finding when the file
  has no test-change note. The count covers every changed test file at the head,
  so a re-wrapped or moved statement is not lost; a commented-out one is. The
  merge base is the trusted target, so a merge resolution that drops a test the
  base added shows up the same way. A file it cannot scan is reported, also a
  finding when the file has no note.
- **(b) Superseded issue text.** An `expected-value` note can quote an older
  issue. If a statement it replaces was absent from the file before the base
  commits made since that issue was created, the base set it later, and the
  issue text alone does not authorise the change. That is a finding, and a check
  that cannot run is a finding too.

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
- **Statements are compared as squashed text, whitespace and commas removed.** A
  changed assertion or renamed test with no note is therefore a finding. This is
  the note-or-restore choice, not a demand for identical lines: a note with
  coverage passes. A how-assertion removal also passes with a note (tested).
- **Unreadable input fails closed.** A file over the 30-read cap, unreadable,
  missing from the compare list, or in an unrecognised shape is "not scanned", a
  finding unless it has a note. So is a supersession check that cannot run.
  Assumption: the issue's "block only demonstrated loss" does not override the
  standard that skipped input is never a pass.
- **Check (b) asks whether the statement was present before the change.** It
  reads the file at the parent of the oldest base commit since the issue was
  created, under the base path for renamed files. It does not match patch lines.
  A move or re-wrap after the issue is therefore not a "newer contract", and a
  base change to one line of a wrapped assertion is.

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
    S -->|statement count lower, no note| F1[finding: protection removed]
    S -->|cannot scan, no note| F2[finding: not scanned]
    A --> N[checkNote per testChangeNotes entry]
    N -->|expected-value, file lost statements| C[checkSuperseded:<br/>was it present before base commits since the issue?]
    C -->|absent before: base set it later| F3[finding: superseded issue text]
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
  — reviewer: partial — reason: moved and re-wrapped tests pass with no note. A
  reworded assertion or test title, and a how-assertion removal, still need a
  test-change note.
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
  shown at the assessor (a review classed `none` still gets the finding), not by
  driving a CI-fix or feedback run.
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
- **unrequested** — the 30-read cap and the 100-commit limit, each with a
  fail-closed finding — reviewer: unrequested — reason: these bound the gh calls
  per review, and input beyond them is reported, never passed.
- **unrequested** — `probeContents`, `validBaseRef` and helpers moved to
  `.claude/skills/review-fleet-prs/scripts/gh_contents.ts`, and the `retryOf`
  helper — reviewer: unrequested — reason: the scan reuses them without copying
  them, and the helper replaces three identical returns.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text: comment and duplicate evasion, plus
  look-alike matches — evidence:
  `.claude/skills/review-fleet-prs/scripts/regression_scan.ts:116` — reason:
  fixed in this diff. Comment lines are skipped. Statements are compared as
  counts, not substrings. Declarations no longer match `re.test(` look-alikes.
  The tests cover a commented-out assertion, one of two identical assertions
  removed, and the look-alike.
- **violation** — Writing a gate over text: the re-wrapped variant in the
  superseded check — evidence:
  `.claude/skills/review-fleet-prs/scripts/test_change_policy.ts:1117` — reason:
  fixed in this diff. Supersession is now a presence check at the parent of the
  oldest post-issue base commit, with a re-wrapped fixture.
- **violation** — No silent pass on unread input (languages, absent-at-head,
  compare-list cap, unscannable file with an `expected-value` note) — evidence:
  `.claude/skills/review-fleet-prs/scripts/regression_scan.ts:227` — reason:
  fixed in this diff. More statement shapes are recognised, and each skip is
  reported as not scanned. The assertion-span cap rose to 40 lines.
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
- Targeted runs after the fixes: regression_5692, wiring_4655 and
  `pr_review_brief_shared_3395_test.ts` gave 98 passed, 0 failed. The 4655,
  wiring 4655, regression 5692 and milestone-completion tests gave 357 passed, 0
  failed.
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
- Not changed: a changed assertion with no note stays a finding, because the
  issue's fixtures (a changed expected amount, a weakened assertion under the
  same test name, repair cannot bypass review) are exactly such changes;
  counting alone would pass them.
