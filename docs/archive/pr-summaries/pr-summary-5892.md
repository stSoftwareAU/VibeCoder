## Summary

This PR delivers the two parts of #5892 that were still open after #5893, which
delivered the prompt rules.

1. **Dependency recording on merge.** A merged PR can leave its issue open
   because its own `## Acceptance Criteria` block marks criteria `partial` or
   `missing` (Issue #3177). When every such criterion's reason starts `blocked:`
   or `external:`, the worker now writes `Depends on owner/repo#N` for each
   `blocked:` reference into the issue body's worker record block. The
   dependency gate then holds the issue until that dependency closes, instead of
   re-queuing it on every scan. When any unmet criterion is doable work, nothing
   is recorded and the issue stays queued so the next run finishes it. Both
   closers that apply the #3177 hold use one shared recorder,
   `recordBlockedCriteriaDependencies`: `ensureIssueClosedIfPrMerged` (the
   sweep, recovery and pre-check path) and `closeIssuesForMergedPrs`.
2. **Agent comments are not owner rulings.** A comment whose closing lines carry
   one of these is treated as agent output, whatever account posted it:
   - the hidden `<!-- vibe-agent-authored -->` marker;
   - the fleet reviewer's `_Automated review by /review-fleet-prs._` line,
     including the visible `_Review run: …._` footer and hidden `vibe-…`
     markers the reviewer renders after it;
   - a Claude Code attribution footer.

   It is dropped from the owner-direction sections that PR-feedback and
   milestone sub-issue runs read. The review brief and the PR-feedback prompt
   say such a comment never holds a correct increment. When the review that
   triggers a PR-feedback run is agent-signed, `buildPrFeedbackPrompt` frames it
   as a fleet agent's review, never an owner ruling, and tells the run to rebut
   a request to hold a correct partial increment. The rebuttal settles and
   dismisses the review. `CODING-STANDARDS.md`, the injected coding guidelines
   and the PR-feedback prompt tell every agent to end what it posts with the
   marker.

Closes #5892.

## Spec

### Intent and Rationale

- On GRQ-AutoTrader PR #8394, a correct partial increment was held round after
  round. Two things combined. Agent comments posted under the owner's account
  were read as owner rulings. The remaining criteria also waited on another open
  issue, and nothing recorded that dependency, so the issue kept being
  re-queued.
- The trusted owner comment narrowed what was left after #5893: "(1) when an
  increment merges with `blocked: #N` criteria, record `Depends on #N` on the
  issue automatically so the dependency gate holds it instead of re-queuing; (2)
  distinguish agent-authored comments under the owner account from real owner
  rulings". This PR builds those two things.

### Essential Design Decisions

- **Same issue, no follow-up.** The dependency goes on the same issue, in the
  worker record block, and no follow-up issue is filed. The content-approval
  gate strips that block, so a bookkeeping write never looks like a content
  change. The trusted comment above replaced the issue's wording "split the
  unmet criteria into a new issue", and the issue prompt forbids filing a
  follow-up for an issue's own remainder.
- **All or nothing.** The record is written only when every unmet criterion is
  `blocked:` or `external:`. A mix with doable work records nothing, because
  gating the whole issue would also hold the doable part.
- **One recorder for both closers.** "Already declared" is decided by the
  existing `bodyDeclaresDependency`. An issue view with no `body` field is never
  edited. A failed write in `closeIssuesForMergedPrs` holds the PR back for a
  retry next cycle. The sweep's warning for the same failure is logged once,
  then at DEBUG (Issue #4495 pattern).
- **Signatures count only at the end.** They are read only from a comment's
  closing lines, outside code. An owner who quotes an agent review mid-comment
  is still the owner. A false positive can only remove a comment from owner
  direction, never raise its trust. The fleet reviewer's own hold for the
  owner's answer (`ownerHoldFromBody`) is unaffected.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@1282cb86826e — since
  2026-12-09T19:13:57Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. #5893
  (merged) delivered Required 3 and the reviewer's "blocked criteria are not
  findings" rule. This PR implements the remainder.
- **GRQ-AutoTrader PR #8394, read with `gh pr view`.** The five `nleck` comments
  and reviews include agent-style status text, such as "Compared this head
  against 242d307…". None carries a signature, so agents do post under the owner
  account unsigned. No deterministic check can tell those apart from the owner.
  That is why the signing rule now reaches every agent surface. In this issue's
  own thread, the `stservice` comment ends with the Claude Code footer and is
  detected.
- **Detector corpus.** `isAgentAuthoredComment` was run over 188 real comments
  on issues #5892, #5971, #5893, #5879 and #5717. It returned true for the
  footer-signed `stservice` comment and the fleet reviewer's comment. It
  returned false for all eight `nleck` owner comments.
- **Parser corpus.** The `blocked:` parser was run over the 1,660 summaries in
  `docs/archive/pr-summaries/`, of which 217 have unmet criteria. It read all 6
  `blocked:` reasons, three of them hard-wrapped across lines: 5 distinct
  references after per-file de-duplication, 0 unreadable and 0 false positives.

## Evidence

Backend-only change, with no UI file touched. Behaviour is covered by the tests
in the Test Plan.

```mermaid
flowchart LR
    M[PR merged with unmet criteria] --> C{every unmet reason starts<br/>blocked: or external:?}
    C -- yes --> R[recordBlockedCriteriaDependencies<br/>adds Depends on to worker record block]
    R --> G[dependency gate holds the issue<br/>until the dependency closes]
    R -- write fails --> B[closeIssuesForMergedPrs holds the PR back<br/>and retries next cycle]
    C -- no --> Q[nothing recorded;<br/>issue left queued as before, Issue #3177]
```

Issue numbers cited as provenance:

- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR
- #5893: Stop unattended loops: sort criteria up front, never block on
  blocked/external asks, backstop repeated findings (merged PR)

## Reproduction

- **symptom** — an issue whose merged increment left criteria
  `blocked: owner/repo#N` was re-queued on every scan, and agent comments under
  the owner's account were treated as owner direction
- **status** — `partial` — reason: the new tests were observed red against the
  base branch only as "module not found", because the recorder and the detector
  did not exist. The original GRQ-AutoTrader loop was not replayed. The tests
  drive both closers and `selectOwnerDirection` with that scenario's inputs: a
  `blocked:` criterion, and a footer-signed comment under the owner login.
- **regression test** —
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close`;
  `worker/deno/tests/agent_authored_comment_5892_test.ts::selectOwnerDirection drops agent comments under the owner account`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Default to merging increments. When the delivered part is correct
  and CI is green, and the unmet criteria are blocked on another open issue, the
  worker should split the unmet criteria into a new issue with `Depends on #N`.
  It then marks the PR ready to merge. Don't hold the PR for scope it cannot
  build. — evidence:
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::ensureIssueClosedIfPrMerged - records a blocked criterion as a dependency`,
  `worker/deno/lib/blocked_criteria_dependencies.ts`,
  `prompts/pr_review_brief/prompt.md` (#5893 rule: blocked criteria are never
  findings) — reviewer: partial — reason: departed from the reviewer, which
  wanted a new issue and a ready-to-merge step. The trusted owner comment
  restated this item as "record `Depends on #N` on the issue automatically so
  the dependency gate holds it instead of re-queuing", and both closers now do
  exactly that. The "do not hold the PR" half was delivered by #5893.
- **met** — Only the human owner can block. A "do not merge partial" ruling
  should only count when it is genuinely from the owner. Comments written by
  fleet agents, under any account, are not owner rulings. Mark agent-authored
  comments (e.g. with a hidden marker) so the reviewer can tell them apart. —
  evidence: `worker/deno/lib/agent_authored_comment.ts`,
  `worker/deno/lib/owner_direction.ts`, `CODING-STANDARDS.md` (Sign what an
  agent posts), `prompts/coding_guidelines/prompt.md`,
  `prompts/pr_feedback/prompt.md`, `prompts/pr_review_brief/prompt.md`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::every agent-facing rule tells agents to sign with the marker the detector reads`
  — reviewer: partial — reason: departed from the reviewer. The account check
  was done: PR #8394 shows unsigned agent text under `nleck`, as recorded in
  Undiscoverable Facts. The marker and the rule to sign now reach every agent
  surface. Signing is a rule for agents, because the worker cannot stamp text
  posted outside it.
- **met** — Detect dependency wording. When an issue's acceptance criteria rely
  on another open issue ("coordinate with", "uses the plan from", "requires
  #N"), surface it as a dependency before work starts, so the split happens up
  front rather than after many review rounds. — evidence:
  `prompts/issue/prompt.md` ("First: what can this run finish unattended?",
  delivered by #5893) — reviewer: missing — reason: departed from the reviewer,
  which saw only this diff. #5893 delivered this before any coding starts: the
  agent sorts criteria into doable, blocked and external, and defers when
  nothing is doable. The owner's comment says "Part (prompts) was delivered in
  #5893" and lists only items 1 and 2 as remaining.
- **met** — A PR with green CI, correct delivered work and criteria blocked on
  an open issue ends up merged, with a follow-up issue gated on the dependency.
  — evidence:
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close`
  — reviewer: partial — reason: departed from the reviewer. The open issue
  itself is gated with `Depends on`, which is the form the owner restated. The
  merge is not held, because #5893's review-brief rule makes blocked criteria
  non-findings.
- **met** — A review from a fleet agent cannot hold a PR as an owner ruling. —
  evidence: `worker/deno/lib/prompt_builder.ts` (`AGENT_SIGNED_REVIEW_FRAMING`),
  `prompts/pr_review_brief/prompt.md`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::buildPrFeedbackPrompt frames an agent-signed review as never an owner ruling`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::a fleet review body ending marker then hold-policy marker is agent-authored`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::a fleet review rendered with each run footer is agent-authored`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::a rendered fleet review under the owner account is not owner direction`,
  `worker/deno/tests/agent_authored_comment_5892_test.ts::buildPrFeedbackPrompt frames a rendered fleet review as never an owner ruling`
  — reviewer: met — the PR-feedback run that answers an agent-signed
  `CHANGES_REQUESTED` review is told, in code, that the review is never an owner
  ruling. Its ask to hold a correct partial increment is rebutted in
  `.pr_response_message`, and that rebuttal settles and dismisses the review.
  The reviewer noted that no code dismisses such a review without that rebuttal.
  An unsigned agent review is still indistinguishable from the owner.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5892.json` registers
  the two new modules in the security-sweep ledger — reviewer: unrequested —
  reason: required by `worker/deno/tests/lib_sweep_coverage_test.ts` for every
  new `lib/` module.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — over-broad "only the human owner can hold a merge"
  contradicted the fleet reviewer's owner hold — evidence:
  `CODING-STANDARDS.md:338` — reason: fixed in this diff (all four surfaces now
  say an agent-signed comment is never an owner ruling, and that the fleet
  reviewer's hold for the owner's answer is unaffected)
- **violation** — the brief and PR-feedback prompt said a comment "carrying" a
  signature anywhere is agent output, while the code reads only the closing
  lines — evidence: `prompts/pr_review_brief/prompt.md:322` — reason: fixed in
  this diff (each surface says "closing lines", and the drift test asserts it on
  all four)
- **violation** — a failed record in `closeIssuesForMergedPrs` was logged and
  the PR marked processed, so it was never retried — evidence:
  `worker/deno/lib/pr_issue_linking.ts:1172` — reason: fixed in this diff (held
  back for retry, `mutated` set on a write; tested both ways)
- **violation** — the new warning repeated every sweep for an unchanged PR —
  evidence: `worker/deno/lib/issue_lifecycle.ts:455` — reason: fixed in this
  diff (`shouldWarnDecision`; warn once then DEBUG, tested)
- **violation** — the drift test used a hand-written slice and whole-file reads
  — evidence: `worker/deno/tests/agent_authored_comment_5892_test.ts:140` —
  reason: fixed in this diff (uses `readRepoDoc` and `section`, scoped per
  surface)
- **violation** — no corpus run for the two text gates — evidence:
  `worker/deno/lib/blocked_criteria_dependencies.ts:53` — reason: fixed in this
  diff (corpus counts recorded under Undiscoverable Facts: 0 false positives and
  0 false negatives found)
- **violation** — the operator manual's "At merge" text did not describe the new
  recording — evidence: `docs/workflows/issue-processing.md:1193` — reason:
  fixed in this diff
- **clean** — The reviewer checked these and found them compliant: dummy and
  "how" tests, no test-only members, named tests exist, no cross-repo stub, no
  workflow touched, Australian English, no label writes, no persisted shape
  change, a missing `body` refused rather than read as empty, failure-reason
  test asserts the cause, signature read anchored at the tail, and reuse of
  `bodyDeclaresDependency`, `upsertWorkerRecordLine`, `buildDependencyLine` and
  the fence helpers.
- **Departure from the reviewer: DRY.** It flagged
  `recordBlockedCriteriaDependencies` as restating the private
  `recordDependencyInBody`. It was itself unsure of that finding, and I departed
  from it. Both call the two owners of the rule (`bodyDeclaresDependency` and
  `upsertWorkerRecordLine`). What remains is read and edit plumbing over
  different adapters (`ghClient` against `ghCommandFn`).

## Test Plan

- Added `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`:
  - Parsing: emphasis, backtick, URL and unreadable reasons, a 50,000-character
    hostile reason, and `external:` and doable classification.
  - The recorder, `ensureIssueClosedIfPrMerged` and `closeIssuesForMergedPrs`
    are driven against a stateful fake of the GitHub issue API
    (`FakeGithubIssues`, in the test file). It applies `issue edit --body` and
    `issue close` to the addressed repository and issue only, and holds two
    decoys (`org/repo#43`, `org/other#42`). The tests assert the stored body,
    open state and decoys, not call counts or request text. Sending the edit to
    issue #43 instead of #42 turns five of them red.
  - The mixed blocked-and-doable set leaves the stored body unchanged and the
    issue open (through the recorder and through `ensureIssueClosedIfPrMerged`).
    A blocked criterion beside an external one is the positive control and
    gates only the addressed issue.
  - Idempotent recording (twice through the recorder leaves one line), with
    self and already-declared skips.
  - The recorder with no body field, an unreadable reason, a non-blocked reason
    and a refused edit: the stored issue is unchanged and open, and the refused
    edit's cause is in the returned reason.
  - The sweep: an unchanged unreadable reason warns once, then logs at DEBUG.
  - `closeIssuesForMergedPrs`: the addressed issue is gated and stays open; a
    refused edit leaves it unchanged and holds the PR back (the retry store
    lists no processed PR); a successful edit marks the PR processed.
- `buildMissingCriteriaPrNote` now states the all-or-nothing rule: a `blocked:`
  reference is recorded only when every unmet criterion is `blocked:` or
  `external:`. A test in `blocked_criteria_dependencies_5892_test.ts` pins this.
- Added `worker/deno/tests/agent_authored_comment_5892_test.ts`:
  - Positive cases: the marker, Claude Code footers, the fleet review marker
    with a hold-policy marker, and a review rendered by the reviewer's own
    `reviewBody` with each run footer it can emit (round with unknown cost,
    round with a priced share, interactive, no model).
  - Negative cases: human text, the marker in code, an owner quoting an agent
    review, a rendered review in a code block or followed by human text, a run
    footer with no review signature, and hostile lines (including a long
    `_Review run: ` line).
  - `selectOwnerDirection`: an agent comment, and a rendered fleet review, are
    dropped, and a footer-less control is kept.
  - `buildPrFeedbackPrompt`: an agent-signed review, and a rendered fleet
    review, get the never-an-owner-ruling framing, and the same text unsigned
    keeps the authorised-commenter framing. The three rendered-review tests go
    red against the previous detector.
  - A drift test asserting that each agent-facing rule section names the marker
    the detector reads and says "closing lines".
- No existing test on the base branch was edited.
- Full `deno task test:unit` on the head merged with main, before the review
  fixes: 39,544 + 1,018 passed, 0 failed. The failure that blocked the earlier
  pre-push gate did not reproduce.
- After the review fixes:
  - The 5892 tests and the closer tests (every file naming
    `closeIssuesForMergedPrs` or `ensureIssueClosedIfPrMerged`): 939 + 100
    passed, 0 failed.
  - Prompt and doc tests (the coding-guidelines twin, layer and rule-conflict
    tests, and every test reading the edited prompts or docs): 513 passed, 0
    failed.
  - `markdownlint-cli2`: 0 issues. `deno lint`, `deno fmt --check` and
    `deno check` on the changed files: clean.
- After the verifier fixes (PR-note sentence, agent-signed review framing): the
  two 5892 test files, 37 passed. 18 prompt-builder, fence-coverage,
  coding-guidelines-layer and missing-criterion test files: 281 passed, 0
  failed. `deno lint`, `deno fmt` and `deno check` on the changed files: clean.
- After the PR #6005 review fixes (detector recognises the rendered run footer;
  dependency tests use the stateful issue fake): the 11 test files naming
  `review_cost`, `fleet_review_hold`, `agent_authored_comment`,
  `blocked_criteria_dependencies` or `owner_direction`, 285 passed, 0 failed.
  `deno lint`, `deno check` and `deno fmt --check` on the changed files: clean.
- Full `./quality.sh < /dev/null` on the previous code head: exit 0,
  `Result: PASSED (with skipped checks)`. Config integration and checkov were
  skipped because this host has no `.config.json` and no checkov; the CI checkov
  job still runs.
- `deno task pr-summary-check --issue-body-file` on this summary: 0 gates
  blocked, 1 not checked.

Related rules checked:

- The issue prompt's "First: what can this run finish unattended?"
- The PR-feedback "work another open issue owns" bullet.
- The review brief's blocked and external exceptions.
- `CODING-STANDARDS.md` "Remove only what you can prove you added".
- The fleet reviewer's owner hold (`ownerHoldFromBody`,
  `pr_reviewer_test_hold_repos`).

The new text agrees with each of these. I applied the signing rule to this PR's
own diff and found one conflict, the over-broad "hold a merge" wording, which is
fixed above.
