## Summary

Fourth increment for #5996, building on PRs #5997, #6008 and #6010 (all
merged). It changes how the auto-merge sweep reports a held draft continuation
that has no promotion record: when it reports one, and which blocker it names.

- **A live claim is not reported as stranded.** Before, `readyOrphanedDraftPr`
  (`worker/deno/lib/draft_pr_self_heal.ts`) logged a `draft_promotion` /
  `held_no_record` event as soon as it found no record, before reading the
  issue. A draft whose issue a fleet worker had claimed was therefore reported
  as stranded on every sweep pass (the PR reviewer's finding on #6010). The
  report now waits for the issue read. While a fleet author holds the claim it
  stays silent, because that run is still working on the draft.
- **A stranded hold is still reported, with the truthful next action.** This
  covers three cases:
  - open and unclaimed: the next action is "a completion run of its issue
    records a ready promotion for its head";
  - closed issue: "none: its issue #N is closed …";
  - branch that names no issue: "none: its head branch names no issue …".

  A failed or assignee-less issue read is only logged; the next pass re-reads.
- **Real blockers.** The hold's blockers are the `Depends on` / `Blocked by`
  references (outside code spans) in the PR body, then the issue body. The issue
  body comes from the same `gh issue view` call, now
  `--json state,assignees,body`. They are de-duplicated and formatted by the
  existing `formatDependencyRef`. They appear as `details.blockers`, in the log
  line, and in the resume condition: "its blockers (…) close, then a completion
  run …".
- **No change to what readies a draft.** A record-less hold still never reaches
  the review read, `gh pr ready`, or any comment write.

Still partial: nothing resumes a truly unfinished implementation; blockers are
not checked for being open; stranded-draft events go to the self-heal events
log, and `self-heal-summary` prints only their reason; there is no WIP-capacity
preference for finishing stranded drafts.

Part of #5996.

## Spec

### Intent and Rationale

- "Bounded retries with accurate diagnostics, not indefinite silent WIP
  occupation" and "keep … rollout drafts … held, with their real blockers and
  resume condition": the record-less hold report was noisy for in-flight work
  and named no blocker. Moving it after the existing issue read reuses the claim
  check the promotion path already has, at the cost of that one read.

### Essential Design Decisions

- Only a live fleet claim silences the report. Closed issues and branches that
  name no issue are stranded with no automatic resume, so they are reported
  with a `none:` next action rather than silenced.
- An issue read that fails or lacks `assignees` is only logged, not reported:
  it is transient, and the next pass re-reads. A fail-closed report would mark
  in-flight work as stranded on a flaky read.
- Blockers are reported as declared, not checked for being open: checking them
  would cost one more read per blocker on every pass. The resume condition is
  worded as a condition ("its blockers … close").
- The event's `reason` and the existing details fields are unchanged; `blockers`
  is additive.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5dd30ac92922 — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. PRs #5997, #6008 and
  #6010 (all merged) delivered the earlier increments.
- The fleet's own draft body (`buildDraftContinuationBody` in
  `worker/deno/lib/draft_continuation_pr.ts`) never writes a `Depends on` line,
  so for fleet drafts the issue body is where blockers are declared (the blocked
  deferral writes `Depends on owner/repo#N` there).

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A[Marker draft, no promotion record] --> B{branch names an issue?}
    B -- no --> N1[Report held_no_record: none, names no issue]
    B -- yes --> C{gh issue view state,assignees,body}
    C -- read fails / no assignees --> L[Log only; next pass re-reads]
    C -- CLOSED --> N2[Report held_no_record: none, issue closed]
    C -- OPEN, fleet claim --> S[Silent: the claim's run is working on it]
    C -- OPEN, unclaimed --> R[Report held_no_record: blockers close, then a completion run records a promotion]
```

- Code: `worker/deno/lib/draft_pr_self_heal.ts` (`reportRecordlessHold`, the
  `state,assignees,body` issue read, `formatDependencyRef` from
  `worker/deno/lib/blocked_outcome.ts`, `extractDependencyReferencesDetailed`
  from `worker/deno/lib/issue_dependencies.ts`).
- Docs: `docs/MERGE.md` (the record-less hold sentences of the recorded-draft
  bullet) and `docs/GH-API-OPTIMISATION.md` (a record-less held draft whose
  branch names an issue now costs the single GraphQL issue read on each pass).
- Issue numbers cited: #5996: Regression: completed draft continuations never
  reach ready-for-review CI after `gh pr ready` fails.

## Reproduction

- **symptom** — a held draft continuation with no promotion record was reported
  as stranded on every sweep pass even while its issue was claimed, and its
  report named no blocker
- **status** — `partial` — reason: the eight new or extended tests in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` were observed failing
  (8 failed, 28 passed) with `worker/deno/lib/draft_pr_self_heal.ts` restored
  from `origin/main`, and passing at the head. The issue's original symptom (the
  GRQ-AutoTrader drafts) was not reproduced against live GitHub
- **regression test** —
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold whose issue is claimed is not reported as stranded`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace and fix the completed/partial-publish continuation promotion
  path: classify the real `gh pr ready` failure and persist the exact PR/head,
  outstanding promotion and error before releasing the worker claim. Neither a
  successful code push nor posting a review note means ready. — evidence:
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` (PR #5997) —
  reviewer: met
- **met** — Resume verified eligible fleet-owned continuations automatically on
  the next maintenance pass, independently of the original machine or claim.
  Re-read trust, live claim, explicit hold, latest head, current draft state and
  required review before changing state; bounded retries with accurate
  diagnostics, not indefinite silent WIP occupation. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold whose issue is closed is reported with no resume`,
  `...::#5996 - a record-less hold on a branch that names no issue is reported with no resume`,
  `...::#5996 - an unreadable review read is bounded by the attempt limit` —
  reviewer: partial — reason: the reviewer judged commit 2022face4, where a
  closed issue or a branch that names no issue went silent. Commit 4ca0d4d78
  reports both. Only a live fleet claim is silent, and a failed issue read is
  logged and re-read next pass
- **partial** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold reports blockers declared in its issue body`,
  `...::#5996 - a record-less hold reports its declared blockers in its resume condition`,
  `...::#5996 - intentional hold with no record is never readied or commented on`
  — reviewer: partial — reason: holds, `Part of #N` and declared blockers (PR
  and issue body) are reported with a resume condition; nothing resumes a truly
  unfinished implementation, and blockers are not checked for being open
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - sweep arms without bypassing required checks or rerunning the stale draft run`
  — reviewer: met
- **partial** — Use existing fleet completion telemetry to surface age, reason
  and next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence: `held_no_record` events from
  `worker/deno/lib/draft_pr_self_heal.ts`;
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold is reported in telemetry with its age, reason and next action`
  — reviewer: partial — reason: age, reason, blockers and next action go to the
  self-heal events log, whose summary prints only the reason; no WIP-capacity
  preference for finishing stranded drafts exists
- **partial** — Deterministic regression exercises a completed continuation with
  failed ready command, worker release/restart, stale-head race, fresh CI
  triggering and safe arming; another fixture preserves intentional hold and
  incomplete-scope semantics. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` — reviewer:
  partial — reason: the regression scenarios and the intentional-hold fixtures
  exist; incomplete scope is asserted only as `Part of #N` preserved, with no
  fixture resuming an unfinished continuation
- **partial** — Verify an eligible draft converges without human intervention,
  stale draft gate never causes red CI repair, and the actual latest required
  checks remain mandatory. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - completed continuation with failed ready converges after release/restart`,
  `...::#5996 - a stale red draft-state run is not fresh CI, so the sweep does not arm`
  — reviewer: met — reason: departing from the reviewer: on the CI-fix path,
  red CI repair caused by a stale draft gate is covered only by the existing
  #5966 tests, not by a #5996 fixture
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: in-memory `gh` fake in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reviewer: met
- **unrequested** — a record-less hold is no longer reported while its issue is
  claimed, or when the issue read fails or lacks `assignees` — reviewer:
  unrequested — reason: the reviewer's issue comment on #6010 found the
  claimed-draft report to be noise; a claim is in-flight work, not a stranded
  draft, and a failed read is logged and re-read next pass
- **unrequested** — one `gh issue view --json state,assignees,body` read per
  sweep pass for each record-less held draft whose branch names an issue —
  reviewer: unrequested — reason: the cost of checking the claim and reading the
  issue's blockers; documented in `docs/GH-API-OPTIMISATION.md`

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a new branch must be reachable and every outcome tested: the
  no-issue-branch and missing-assignees exits for a record-less hold were silent
  and untested — evidence: `worker/deno/lib/draft_pr_self_heal.ts` — reason:
  fixed in this diff (the no-issue-branch and closed exits now report; tests
  cover both, plus the assignee-less read)
- **violation** — the PR summary described the previous increment — evidence:
  `docs/archive/pr-summaries/pr-summary-5996.md` — reason: fixed in this diff
  (rewritten for this head)
- **violation** — an in-repo helper re-implemented: inline ref formatting
  instead of `formatDependencyRef` — evidence:
  `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in this diff (now
  calls `formatDependencyRef` from `blocked_outcome.ts`)
- **violation** — prose about the PR's own change omitted the no-issue-branch
  path — evidence: `docs/MERGE.md` — reason: fixed in this diff (`docs/MERGE.md`,
  the module doc and `docs/GH-API-OPTIMISATION.md` name every case)
- **clean** — hold safety (no ready, no comment on a record-less hold), new
  tests red without the change with a positive control on the claimed test, a
  failure-reason test asserting `HTTP 502`, no dummy or "how" tests, no host
  state in tests, an additive-only event field, Australian English, and only
  #5996 cited as provenance

## Test Plan

- Added to `worker/deno/tests/draft_promotion_resume_5996_test.ts`:
  - `#5996 - a record-less hold whose issue is claimed is not reported as stranded`
    (with an unclaimed positive control)
  - `#5996 - a record-less hold whose issue is closed is reported with no resume`
  - `#5996 - a record-less hold on a branch that names no issue is reported with no resume`
    (also asserts that no `issue view` call is made)
  - `#5996 - a record-less hold whose issue read lacks assignees is logged and not reported`
  - `#5996 - a record-less hold whose issue read fails is logged and not reported`
  - `#5996 - a record-less hold reports its declared blockers in its resume condition`
    (PR body, with a code-span look-alike that is excluded)
  - `#5996 - a record-less hold reports blockers declared in its issue body`
    (with de-duplication)
- Edited: `#5996 - a record-less hold is reported in telemetry with its age, reason and next action`
  gains `blockers` `[]` and exact `nextAction` assertions; none removed. In
  `#5996 - intentional hold with no record is never readied or commented on`,
  only a comment changed. The fake gained `issueReadError`, and the store's
  issue gained an optional `body`.
- Red on base: with `worker/deno/lib/draft_pr_self_heal.ts` from `origin/main`,
  the test file gave 28 passed and 8 failed. The assignee-less test fails there
  only because the base emits the event before the issue read.
- Head:
  `deno task test:unit tests/draft_promotion_resume_5996_test.ts tests/draft_pr_self_heal_4952_test.ts tests/completion_draft_ready_4952_test.ts tests/ready_promotion_record_5996_test.ts tests/draft_ready_ci_4160_test.ts tests/completion_ready_promotion_5996_test.ts`
  gave 117 passed and 0 failed. `deno lint`, `deno check` and `deno fmt` are
  clean on the changed `.ts` files.
- Guards on the moved report: it is still a hold (no review read, no
  `gh pr ready`, no comment), as asserted by `readied(s) === false` and
  unchanged comments in the claimed, closed and intentional-hold tests.
- Full gate: `./quality.sh` passed every check through the release-tag
  ruleset, then reached the 1500 s cap (exit 124) in its Deno test stage. The
  previous run of this issue timed out at the same stage.
  <!-- vibe-quality-gate-skipped reason="./quality.sh reached the 1500 s cap (exit 124) in its Deno test stage; every earlier check passed and the targeted tests pass" -->

## Not done

- No resume of a truly unfinished implementation, no open-state check of the
  blockers, no move into completion telemetry, and no WIP-capacity preference.
- The full Deno test stage of `./quality.sh` did not finish within the cap.
- The reviewers judged commit 2022face4. Their findings were fixed in
  4ca0d4d78, which was not re-reviewed.
