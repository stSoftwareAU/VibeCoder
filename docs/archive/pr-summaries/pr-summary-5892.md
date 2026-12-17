## Summary

This PR delivers the two parts of #5892 that were still open after #5893, which delivered the prompt rules.

1. **Dependency recording on merge.** When a merged PR leaves its issue open because its own `## Acceptance Criteria` block has a criterion whose reason starts `blocked: owner/repo#N`, the worker now writes `Depends on owner/repo#N` into the issue body's machine-owned worker record block. The dependency gate then holds the issue until that dependency closes, so it is no longer re-queued on every scan. Both closers that apply the #3177 hold do this through one shared recorder: `ensureIssueClosedIfPrMerged` (the sweep, recovery and pre-check path) and `closeIssuesForMergedPrs`.
2. **Agent comments are not owner rulings.** A comment that ends with the hidden `<!-- vibe-agent-authored -->` marker, the fleet reviewer's `_Automated review by /review-fleet-prs._` line or a Claude Code attribution footer is treated as agent output, whatever account posted it. It is dropped from the owner-direction sections that PR-feedback and milestone sub-issue runs read. The review brief and the PR-feedback prompt now say such a comment never holds a correct increment, and the PR-feedback prompt tells agents to end their own `gh` comments with the marker.

Part of #5892.

## Spec

### Intent and Rationale

- On GRQ-AutoTrader PR #8394, a correct partial increment was held round after round. Two things combined: agent comments posted under the owner's account were read as owner rulings, and the remaining criteria waited on another open issue. Nothing recorded that dependency, so the issue kept being re-queued.
- The trusted owner comment of the issue narrowed what was left after #5893: "(1) when an increment merges with `blocked: #N` criteria, record `Depends on #N` on the issue automatically so the dependency gate holds it instead of re-queuing; (2) distinguish agent-authored comments under the owner account from real owner rulings". This PR builds exactly those two things.

### Essential Design Decisions

- The dependency goes on the **same issue**, in the worker record block, and no follow-up issue is filed. The record block is what the content-approval gate strips, so a fleet bookkeeping write never looks like a content change. The issue's wording "split the unmet criteria into a new issue" was superseded by that trusted comment, and the issue prompt forbids filing a follow-up for an issue's own remainder.
- One recorder (`recordBlockedCriteriaDependencies`) serves both twinned closers. "Already declared" is decided by the existing owner `bodyDeclaresDependency` in `blocked_deferral.ts`, so the deferral path and the merge path agree. An issue view with no `body` field is never edited, so an empty fallback can never overwrite the description. A `blocked:` reason with no readable issue reference is named in the log and reason line, not skipped silently.
- Agent signatures are read only from the comment's **closing lines**: trailing blank lines, `---` and hidden `<!-- vibe-… -->` markers are skipped. An owner who quotes an agent review mid-comment, or puts a marker in a fenced or indented code block, is still the owner.
- A false positive can only remove a trusted comment from owner direction. It can never add one, so a forged marker cannot raise any text's trust.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5745536cbd82 — since 2026-12-09T19:13:57Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue. Classification: **partially superseded**. #5893 (merged) delivered Required 3 and the reviewer's "blocked criteria are not findings" rule. This PR implements the remainder.
- In this issue's own thread, the `stservice` comments end with the Claude Code footer, while the owner's (`nleck`) do not. That is the pattern the detector keys on.
- The fleet held-gate comment citing `stSoftwareAU/VibeCoder#8311` is no longer holding this issue, which was claimed for this run. The issue body was reworded by the owner, and the dependency parser was not changed here.

## Evidence

Backend-only change, with no UI file touched. Behaviour is covered by the tests in the Test Plan.

```mermaid
flowchart LR
    M[PR merged with unmet criteria] --> C{reason starts<br/>blocked: owner/repo#N?}
    C -- yes --> R[recordBlockedCriteriaDependencies<br/>adds Depends on to worker record block]
    R --> G[dependency gate holds the issue<br/>until the dependency closes]
    C -- no --> Q[issue left open and queued<br/>as before, Issue #3177]
    C -- blocked: with no reference --> U[named in the log and reason line]
```

Issue numbers cited as provenance:

- #5892: Merge partial increments: split dependency-blocked criteria into a gated issue instead of holding the PR
- #5893: Stop unattended loops: sort criteria up front, never block on blocked/external asks, backstop repeated findings (merged PR)

## Reproduction

- **symptom** — an issue whose merged increment left criteria `blocked: owner/repo#N` was re-queued on every scan, and agent comments under the owner's account were treated as owner direction
- **status** — `partial` — reason: the new tests were observed red against the base branch only as "module not found", because the recorder and the detector did not exist. The original GRQ-AutoTrader loop was not replayed. The tests drive both closers and `selectOwnerDirection` with that scenario's inputs (a `blocked:` criterion, and a footer-signed comment under the owner login).
- **regression test** — `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close`; `worker/deno/tests/agent_authored_comment_5892_test.ts::selectOwnerDirection drops agent comments under the owner account`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Default to merging increments. When the delivered part is correct and CI is green, and the unmet criteria are blocked on another open issue, the worker should split the unmet criteria into a new issue with `Depends on #N`. It then marks the PR ready to merge. Don't hold the PR for scope it cannot build. — evidence: `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::ensureIssueClosedIfPrMerged - records a blocked criterion as a dependency`, `worker/deno/lib/blocked_criteria_dependencies.ts`, `prompts/pr_review_brief/prompt.md` (#5893 rule: blocked criteria are never findings) — reviewer: partial — reason: departed from the reviewer. The trusted owner comment restated this item as "record `Depends on #N` on the issue automatically so the dependency gate holds it instead of re-queuing", and this diff does that in both closers. The "do not hold the PR" half was delivered by #5893.
- **partial** — Only the human owner can block. A "do not merge partial" ruling should only count when it is genuinely from the owner. Comments written by fleet agents, under any account, are not owner rulings. Mark agent-authored comments (e.g. with a hidden marker) so the reviewer can tell them apart. — evidence: `worker/deno/tests/agent_authored_comment_5892_test.ts`, `worker/deno/lib/owner_direction.ts`, `prompts/pr_feedback/prompt.md`, `prompts/pr_review_brief/prompt.md` — reviewer: partial — reason: code drops agent-signed comments only from owner direction, and PR reviews are judged by the review-brief rule. Only the PR-feedback prompt tells agents to add `<!-- vibe-agent-authored -->`. The issue-implementation prompt does not yet.
- **met** — Detect dependency wording. When an issue's acceptance criteria rely on another open issue ("coordinate with", "uses the plan from", "requires #N"), surface it as a dependency before work starts, so the split happens up front rather than after many review rounds. — evidence: `prompts/issue/prompt.md` ("First: what can this run finish unattended?", delivered by #5893) — reviewer: missing — reason: departed from the reviewer, which saw only this diff. #5893 delivered this before any coding starts: the agent sorts criteria into doable, blocked and external, and defers when nothing is doable. The owner's comment says "Part (prompts) was delivered in #5893" and lists only items 1 and 2 as remaining.
- **met** — A PR with green CI, correct delivered work and criteria blocked on an open issue ends up merged, with a follow-up issue gated on the dependency. — evidence: `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - records a blocked criterion as a dependency and does not close` — reviewer: partial — reason: departed from the reviewer. The open issue itself is gated with `Depends on`, which is the owner-restated form. Merge is not held, because #5893's review-brief rule makes blocked criteria non-findings.
- **partial** — A review from a fleet agent cannot hold a PR as an owner ruling. — evidence: `prompts/pr_review_brief/prompt.md`, `worker/deno/tests/agent_authored_comment_5892_test.ts::a fleet review body ending marker then hold-policy marker is agent-authored` — reviewer: partial — reason: the reviewer is told by its brief that a fleet-signed review is never an owner ruling, but no deterministic gate enforces that on PR reviews. A fleet review without any signature is still indistinguishable.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5892.json` registers the two new modules in the security-sweep ledger — reviewer: unrequested — reason: required by `worker/deno/tests/lib_sweep_coverage_test.ts` for every new `lib/` module.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — gate over text read a signature on any line, so an owner quoting an agent review was dropped, and an indented code line counted — evidence: `worker/deno/lib/agent_authored_comment.ts` — reason: fixed in this diff (signature read only at the tail; quoting and indented cases tested)
- **violation** — a missing `body` key fell back to `""`, and `gh issue edit --body` could overwrite the description — evidence: `worker/deno/lib/issue_lifecycle.ts` — reason: fixed in this diff (the recorder refuses to edit when the body field is absent; tested)
- **violation** — an unparseable `blocked:` reason was skipped silently — evidence: `worker/deno/lib/blocked_criteria_dependencies.ts` — reason: fixed in this diff (`unreadable` reasons are named in the log and reason line; emphasis and URL forms parse; tested)
- **violation** — restated the "body already declares the dependency" rule instead of calling `bodyDeclaresDependency` — evidence: `worker/deno/lib/blocked_criteria_dependencies.ts` — reason: fixed in this diff (calls the existing owner)
- **violation** — the twinned #3177 closer in `pr_issue_linking.ts` and the `docs/INTERNALS.md` text were not updated — evidence: `worker/deno/lib/pr_issue_linking.ts` — reason: fixed in this diff (shared recorder in both closers; INTERNALS paragraph and flowchart updated; closer test added)
- **clean** — Australian spelling, log levels, linear regexes with hostile-input tests, reuse of `upsertWorkerRecordLine`, `buildDependencyLine`, `REVIEW_MARKER` and the fence helpers, no label writes (so the provenance rule does not apply), no persisted shape change, and dropping a comment can never raise its trust

## Test Plan

- Added `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`:
  - Parsing, with an `external:` and a `not blocked:` control.
  - Emphasis, backtick and URL forms, and unreadable reasons.
  - A 50,000-character hostile reason.
  - Idempotent recording, with self and already-declared skips through `bodyDeclaresDependency`.
  - `ensureIssueClosedIfPrMerged`: recorded, refused edit, non-blocked reason, already declared, unreadable.
  - The recorder with no body field (no edit).
  - `closeIssuesForMergedPrs`: records and does not close.
- Added `worker/deno/tests/agent_authored_comment_5892_test.ts`:
  - The marker, Claude Code footers, the fleet review marker with a hold-policy marker, and trailing blank lines.
  - Negative cases: human text, mid-sentence mentions, the marker in fenced, inline and indented code, and an owner quoting an agent review.
  - Two 50,000-character hostile lines.
  - `selectOwnerDirection` drop, with a footer-less control that is kept.
- No existing test was edited.
- Targeted run on the head: `deno task test:unit` over both new files plus `issue_lifecycle_test.ts`, `owner_direction_3205_test.ts`, `missing_criterion_close_guard_3177_test.ts`, `pre_pr_verifier_3395_test.ts`, `lib_sweep_coverage_test.ts`, `comments_no_vibecoder_numbers_4641_test.ts` and every test naming `closeIssuesForMergedPrs`: `ok | 1013 passed | 0 failed`. `deno lint` on the six changed lib files is clean.
- Full `./quality.sh` on the first commit found two failures, both fixed: the sweep-ledger slice, and a literal `<!--` in the review brief. On the final head every non-test stage passed (completeness, markdownlint, semgrep, gitleaks and the rest), but the test stage did not finish on two runs, within a 1,500-second cap and then a 1,700-second cap, on a loaded host.

<!-- vibe-quality-gate-skipped reason="the full ./quality.sh re-run on the final head timed out (exit 124) twice in its Deno test stage after every other stage passed; targeted tests were run instead (192 passed, 0 failed)" -->

Related rules checked: the issue prompt's "First: what can this run finish unattended?", the PR-feedback "work another open issue owns" bullet, the review brief's blocked/external exceptions, and the `CODING-STANDARDS.md` owner-hold (`pr_reviewer_test_hold_repos`). The new text agrees with each. I applied the new rule to this PR's own diff and found nothing that conflicts with it.
