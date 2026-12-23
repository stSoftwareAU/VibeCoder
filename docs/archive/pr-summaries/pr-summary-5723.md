## Summary

When a PR has no governing issue (no `<!-- vibe-worker-issue-N -->` marker in
the live body and no `issue-N-…` branch), the babysitter's description guard
`guardPrBodyProposal` now honours an explicit non-closing choice in the repair
agent's proposal. Before this change, it re-appended the live `Fixes #N` beside
a new `Part of #N`. It also published "does not close #N" as written, which
GitHub still reads as a close. That left NEAT-AI#4203 closing #4202 after a
repair had done what the review asked. Closes #5723.

## Spec

### Intent and Rationale

- The cross-repo hand-off (`buildPrBody`, Issue #182) builds dependency PRs with
  no worker marker and a branch the agent names. The restore loop from #5039 was
  the only step those PRs got, and it brought back every close the proposal
  dropped, including the ones the proposal had explicitly declined.
- The fix is in the guard and adds no new gate. It reuses `PART_OF_RE`,
  `NON_CLOSING_REF_RE`, `NEGATED_CLOSE_RE` and `withholdNegatedClose`, which the
  governed path already uses.

### Essential Design Decisions

- A close is "declined" only when the proposal names the issue outside code:
  `Part of`, `Ref`, `Refs`, `Refs:`, `References`, `Related to` or
  `Relates to #N`, or a negated close such as "does not close #N". A dropped
  close the proposal does not name is still restored (#5039). So is a phrase
  quoted in code, and so is a reference to another repository's issue with the
  same number.
- A negated close for this repository's issue becomes "does not complete #N",
  the same rewrite the governed path applies. A negated close of another
  repository's issue is left as `withholdNegatedClose` already leaves it.
- Governed PRs are unchanged: the new step runs only when `governingIssueNumber`
  returns undefined.
- `namesClosingOrPartOf` now gets its explicit-reference check from the new
  shared helper `explicitNonClosingKeys`, so the governed and ungoverned paths
  read those references with one function. Its behaviour is unchanged.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@7d7bd2e802b5 — since
  2026-12-02T02:30:05Z (issue opened) — 15 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. None of the listed
  commits touched `babysitter_pr_body_guard.ts` or `cross_repo_pr_handoff.ts`.
  The docs sentence the issue names ("only gets its dropped closing references
  restored") was still present at that head.
- The finish step's `githubClosesIssue` check still runs only for a governed PR.
  The issue asked for no new check, so this PR does not change that.

## Evidence

Backend-only change: the guard in `worker/deno/lib/babysitter_pr_body_guard.ts`,
its tests, and one docs paragraph.

```mermaid
flowchart TD
    L["Live close Fixes #N"] --> G{"Governing issue?"}
    G -- yes --> U["Governed path (unchanged)"]
    G -- no --> D{"Proposal declines #N?<br/>Part of / Ref(s) / References /<br/>Related to / Relates to / does not close"}
    D -- yes --> K["Not restored; negated keyword → complete"]
    D -- no --> R["Restored (#5039)"]
```

Issue numbers cited as provenance in the diff:

- #5723: Babysitter description guard cannot stop a marker-less dependency PR
  closing an issue
- #182: Agent cannot open the internal-dependency PR its own guidelines require
- #5039: Preserve effective issue-closing references and markers in babysitter
  PR descriptions

## Test Plan

- Added `worker/deno/tests/babysitter_pr_body_guard_5723_test.ts`. Each test
  calls the production `guardPrBodyProposal` with `summary: undefined`, branch
  `fix/activation-log`, and a live body copied literally from `buildPrBody`'s
  output that carries `Fixes #4202`:
  - a `Part of #4202` proposal: no closing reference to #4202 (row 1 of the
    issue);
  - the same proposal plus "does not close #4202": no closing reference, and the
    text becomes "does not complete #4202" (row 2);
  - a proposal whose only mention of the issue is "does not close #4202": no
    closing reference, and the same rewrite. This case alone proves that a
    negated close declines the restore: with that `declined.add` line removed,
    it fails and every other test in the two guard files passes;
  - `Ref`, `Refs`, `Refs:`, `References`, `Related to` and `Relates to #4202`:
    no closing reference for each;
  - control: a proposal that names no issue gets `Fixes #4202` restored;
  - only the named issue is declined: with `Fixes #99` also live, #99 is
    restored and #4202 is not;
  - `Part of other/repo#4202` and "does not close other/repo#4202" do not
    decline this repository's #4202;
  - phrases quoted in code spans do not decline the restore.
- Red against base: with `babysitter_pr_body_guard.ts` restored to its
  version before this PR, the
  new file fails 5 tests and passes 3 (`FAILED | 3 passed | 5 failed`). The 5
  failures are the `Part of`, two negated-close, six-reference and named-issue
  tests. With the fix, all 8 pass.
- Edited the existing test `worker/deno/tests/babysitter_pr_body_guard_test.ts`
  "a body that lost its worker marker is governed by its worker branch (PR #4779
  review)":
  - Its last positive control asserted that a `Part of #4674` proposal on a
    `feature` branch got `Closes #4674` back. That is the defect this issue
    removes, and the new 5723 tests cover the intended behaviour.
  - The control now uses the `Closes #4674` proposal that the same test's
    governed case withholds. It asserts that the close survives on the unrelated
    branch.
  - So the control still shows that only the branch decides governance. All
    other assertions in the test are unchanged.
- Ran `deno task test:unit` on the 5723, `babysitter_pr_body_guard`, 5039 and
  `part_of_only_close_5135` test files: 95 passed, 0 failed.
- Ran `deno task test:unit` on `tests/fleet_pr_babysitter_test.ts` and
  `tests/babysitter_tree_gate_test.ts`, the production caller's suites: 193
  passed, 0 failed.
- `./quality.sh` (run before the negated-close-only test was added, not repeated
  since): every stage passed except `deno tests`, which had one failure
  out of 40266. That failure is the live, optional test in
  `worker/deno/tests/credential_isolation_5849_test.ts` (`PermissionDenied` on
  `lstat '/home/vibe/.vibe-coder/credentials/gh'` inside the agent container).
  It is tracked in the open issue #6082 and also fails when run alone. That test
  reads only host filesystem metadata and imports nothing this diff changes.

Not done or not checked:

- No browser check, since nothing visual changed.
- No live check against NEAT-AI#4203.
- No independent Spec or Standards reviewers were dispatched, because the issue
  has no acceptance-criteria heading.
- Remaining risk: a proposal that both declines #N and keeps its own `Fixes #N`
  still closes #N. That close is the proposal's own text, not a restore.
