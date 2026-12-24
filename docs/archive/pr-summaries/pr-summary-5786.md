# PR Summary — Issue #5786

## Summary

The fleet reviewer's superseded-contract check no longer sends a PR back just
because a later base commit touched the same assertion. It now raises a finding
only when the override is demonstrated: the head puts a value the quoted issue
text states over a different one that a later base commit set. A figure both
changes move, such as a count or a rendered sentence, is left to the reviewer's
note, so that PR can be approved without a human filing the issue again. Each
replaced statement is reported once per file, and the fix text asks for
something the fleet can do. The guidance that repeated the date-only rule is
reworded to match. Closes #5786.

## Spec

### Intent and Rationale

- The check read dates alone as a newer contract, so any issue older than the
  last re-measure of an assertion it moves could never pass.
- The issue offered two routes: drop the finding, or keep it only where the
  override is demonstrated. This takes the second, so the fee case (the issue
  says five, the base later set seven) is still sent back by code, not only by
  the reviewer's judgement.

### Essential Design Decisions

- Three things must hold for a finding: the head statement keeps the shape of
  the base one, its new number, whole string or boolean is stated in the note's
  requirement quote, and a later base commit changed that value from another
  one. Everything else is judged from the note.
- A base commit that left the stated values alone does not end the walk. The
  older commits are checked against what it replaced, so a re-measure or a
  reword on top of an override does not hide it. A commit that cites the issue
  still ends it.
- In base history, what a statement replaced is looked for in the test of the
  same name, and across the file only when that test is new there. It is matched
  on its other literals first, so `fee("express")` is not taken for
  `fee("standard")`, and then on the stated values, not on order: a same-shape
  statement lost there that holds them means the commit left them alone. Each
  commit is compared only with the text it left. An added assertion has nothing
  before it.
- Accepted limits: a new value inside a reworded assertion (by the head, or by
  the base commit that set it), or a stated number buried in a longer string, is
  left to the note. So is a base commit that moves an assertion, with a new
  value, into another test that already existed. A computed figure that happens
  to equal a number in the quote is still a finding; its fix text says to name
  the rule that moves the figure, so the review quotes that rule.
- At the head, a replaced statement is paired with the head statement of the same shape in
  the test of the same name, so a new test above it does not take its place.
  Only when the head has no test of that name is another test's statement used,
  a new test's first. Same-shape statements within one test, tests sharing a
  name, and a renamed test beside a new one still pair by order, marked
  `SIMPLE-ON-PURPOSE` in `stated_value.ts`.
- Every changed literal the quote states is compared, so a later base change to
  any one of them is a finding, still reported once for the statement.
- These findings carry line 0, shown as the bare file path, because a note's
  line may belong to a different test.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@3c47f975edcf — since
  2026-12-04T15:51:28Z (issue opened) — 26 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `note.file`, `post.ts` and
  `scan.files.get` were not checked. Classification: **actionable**. `note.file`
  and `scan.files.get` are code expressions, not files. The history of
  `.claude/skills/review-fleet-prs/scripts/post.ts` was read through the API and
  nothing there changes this check.
- #5986's change to the "could not be scanned" finding is kept as it is.
- The full gate's one failure is environmental and also fails on the base; see
  Evidence.

## Evidence

Backend and guidance only; no UI files.

```mermaid
flowchart TD
    A[expected-value note,<br/>quote found in the issue] --> B{Head value stated<br/>in the quote?}
    B -- no --> N[Left to the review note]
    B -- yes --> C{Walking base commits newest first:<br/>one that does not cite the issue<br/>changed that value?}
    C -- no --> N
    C -- yes --> F[Finding, once per file]
    C -- history cannot be walked --> F
```

- Red on the unfixed code, before the fix: 80 passed, 6 failed. The re-measured
  figure was a finding, and two notes on one file gave four findings, not two.
- Red before the pairing and every-literal fix: 89 passed, 5 failed. A new test
  above a changed one hid the fee conflict and sent back a re-measured figure,
  and a conflict on a second stated literal was approved.
- Red before the walk-past-an-unchanged-commit fix, on the final tests: 96
  passed, 7 failed. An override was approved once a second base commit
  re-measured or reworded the same assertion, and another test's same-shape
  assertion made a re-measure look like an override.
- Red before the two fixes from the review of `8757743`, on the final tests: 103
  passed, 2 failed. An override was approved when a sibling assertion in the
  same test used to hold the new value, and when a newer commit had edited only
  a sibling assertion.
- Green on the head: 273 passed, 0 failed across the six test files below.
  `deno fmt --check` on the changed code passed.
- `./quality.sh`, run before the later fixes and not repeated since (the
  worker re-runs it): every stage passed except `deno tests`
  (`config integration` and `checkov` were skipped). A separate full unit run
  gave 40,445 passed and 1 failed: the live credential-mount test in
  `worker/deno/tests/credential_isolation_5849_test.ts`, with
  `PermissionDenied: … lstat '/home/vibe/.vibe-coder/credentials/gh'`. That
  directory is masked from the agent on purpose. An untouched copy of the base
  fails the same way. Filed as #6133.
- `#5786`: this issue, the only issue number the diff adds as provenance.
- Existing rules checked for agreement: rule 3 of **Test-Driven Development**,
  **An edited expectation must still go red without its guard**, the test rules
  in `prompts/pr_feedback/prompt.md` and `prompts/ci_fix/prompt.md` (no change
  needed), and two the issue did not list that repeated the date-only rule and
  are corrected here: `prompts/merge_conflict/prompt.md` and
  `worker/deno/lib/contract_triage_rule.ts`.
- The reworded rule was applied to this PR's own diff: it changes no existing
  expected value, so nothing was found.

## Test Plan

No existing assertion is removed or changed. New tests in
`worker/deno/tests/review_fleet_prs_regression_5692_test.ts`, all through
`assessTestChanges`:

- A re-measured figure the head moves again is approved, including one that
  equals the earlier value.
- Two notes on one file report each replaced statement once, with the exact
  problem and fix text.
- Beside a re-measured figure, only the statement given the issue's stated value
  is reported.
- A later base commit that reworded or added the assertion without changing the
  value is not a newer contract.
- Nine file layouts. A conflict is reported, and a re-measured figure approved,
  below a new same-shape test; a conflict is reported when two tests share the
  assertion, when the test is renamed, and when its declaration is reworded.
  With two literals changed, a later base change to the second or to both is
  reported once, and one to a literal the quote does not state is approved. A
  conflict is also reported beside a same-shape assertion of the same test that
  used to hold the new value. Three of the nine were green before the fix: the
  shared assertion, both literals changed, and the literal not stated.
- Ten histories of two base commits. The override is reported, naming the
  older commit, when the newer one re-measured another literal or reworded the
  assertion, or edited only another assertion of the test, and when the older one moved it to a new test, added a same-shape
  assertion above it, or changed one of two tests sharing it. It is approved
  when neither commit changed the value, when a same-issue commit set it, when
  only another test holds a different value, and when both commits re-measured
  two same-shape assertions of one test. Two of the ten were green before the
  fix: neither changed, and the same-issue commit.
- Numbers, strings and booleans are matched; `#5`, `50` and `strictly` are not
  read as `5` or `strict`.
- A computed figure over 100 base commits is approved; a stated value over the
  same history still fails closed.
- Hostile input: long escape, blank and digit runs still give the result. This
  one was green before the fix.

The existing fee, rename, same-issue commit, 100-commit and retry tests still
cover the case #5692 built the check for.

Also run: `worker/deno/tests/review_fleet_prs_test_policy_4655_test.ts`,
`worker/deno/tests/review_fleet_prs_test_policy_wiring_4655_test.ts`,
`worker/deno/tests/pre_pr_verifier_test_protection_5692_test.ts`,
`worker/deno/tests/contract_reconciliation_5694_test.ts` and
`worker/deno/tests/coding_guidelines_twin_drift_test.ts`.

Not done: the check was not run against the private PR in the issue; the
re-measured fixture follows the shape its evidence table describes.
