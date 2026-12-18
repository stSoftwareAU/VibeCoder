## Summary

A completed draft continuation whose `gh pr ready` failed stayed a draft
forever. Its body still opens with the `<!-- vibe-draft-continuation -->` hold
marker (observed on GRQ-AutoTrader#8755), and the orphaned-draft self-heal
(`readyOrphanedDraftPr`) reads that marker as an intentional hold. Nothing
recorded that completion had finished, so no later pass could tell a finished
continuation from an unfinished one.

This PR adds a durable **promotion record**:

- Completion classifies the failure (rate limit, auth, network or other, using
  the shared `classifyGitHubError`). Before the run returns `interrupted` and
  the claim is released, it writes a fleet-authored PR comment over REST
  recording the PR, head SHA, attempts, first-failure time, next retry time and
  cause.
- The auto-merge sweep resumes such a draft on any worker. It first re-reads the
  record (its author must be a fleet author), the live head (it must equal the
  record's head), the issue (open, no live fleet claim), the backoff (30 min
  doubling, capped at 6 h) and the attempt bound (6 attempts, then `exhausted`).
- It then marks the PR ready with a stale-head guard (`expectedHead`) and waits
  for ready-for-review CI on that head. Only then does the sweep's existing
  arming path run. A recorded draft that another party readied between the
  sweep's two reads is not treated as having CI: it reports `ciStarted: false`
  on the verified head (or `headMoved`), so it is not armed on that pass.
- A draft with no record stays held. That covers a timed-out, unfinished
  continuation and an intentionally held rollout draft.

Some criteria are still partial: re-reading the required review state, the
WIP-capacity preference, a surfaced blocker for held drafts, and tests for the
required-checks and CI-repair sentences. Part of #5996.

## Spec

### Intent and Rationale

- Neither a pushed head nor a reviewer note means ready. Only a recorded
  completion on a specific head allows the sweep to publish a held draft, so a
  deliberate hold can never be published by mistake.
- The record lives on the PR, not on the host, so any worker can resume it after
  a release or restart. It is written over REST because the observed failure
  coincided with an exhausted GraphQL quota (`gh pr ready` is GraphQL-only).

### Essential Design Decisions

- The PR body is never rewritten. It keeps its hold marker and its `Part of #N`
  / `Closes #N`, and the record never claims the issue complete.
- The record is read only from its first line, and only from a fleet author. An
  unreadable comments read keeps the draft held (fail closed).
- If the head moves between the sweep's read and `gh pr ready`, nothing changes
  and no attempt is counted. A later completion run on an `exhausted` record
  starts a new bounded cycle and keeps the original `since`, so the age stays
  honest. A successful ready on the completion path marks the record `promoted`.
- Review state is not read before marking ready. Marking ready approves and
  merges nothing, and GitHub still enforces review and the required checks at
  merge through the existing arming path. The Spec reviewer counted this against
  "re-read … required review" (see Acceptance Criteria).

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@240818c3da18 — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- A live read of GRQ-AutoTrader#8755 showed its body opening with the
  draft-continuation marker. The same session's `gh` calls failed with
  `GraphQL: API rate limit already exceeded for user ID 283951956.`. This fits a
  failed GraphQL `gh pr ready`, but it does not prove that was the original
  cause.

## Evidence

Backend only; no UI file is touched.

```mermaid
sequenceDiagram
    participant C as Completion run
    participant GH as GitHub (REST comment)
    participant S as Auto-merge sweep (any worker)
    C->>GH: gh pr ready fails (classified cause)
    C->>GH: write promotion record (head, cause, next-after)
    C-->>C: return interrupted, release claim
    S->>GH: read PR (draft, head) and newest fleet record
    alt record head = live head, no live claim, backoff elapsed, attempts < 6
        S->>GH: gh pr ready (expectedHead guard)
        S->>GH: wait for ready-for-review CI on that head
        S->>GH: record promoted, arm through existing path
    else stale head / waiting / exhausted / no record
        S-->>S: leave draft, log age, cause and next action
    end
```

- Code: `worker/deno/lib/ready_promotion_record.ts` (new),
  `worker/deno/lib/phases/completion_phase.ts` (`readyDraftBeforeArming`,
  `stillDraftFailure`, `postCompletionAdvisory`),
  `worker/deno/lib/draft_pr_self_heal.ts` (`readyOrphanedDraftPr`,
  `finishRecordedPromotion`), `worker/deno/lib/draft_continuation_pr.ts`
  (`markDraftReadyAndAwaitCi` returns `headRefOid`, `error`, `headMoved` and
  takes `expectedHead`; with `expectedHead` set it no longer returns
  `ciStarted: true` for an already-ready PR).
- Telemetry: each sweep attempt emits a `draft_promotion` / `ready_retry`
  self-heal event with age, cause, attempts and next action. A stranded record
  (stale head or exhausted) also emits that event on every pass, so it is never
  silent. A waiting record is logged with the same fields.
- Docs: `docs/workflows/issue-processing.md`, `docs/MERGE.md`,
  `docs/GH-API-OPTIMISATION.md` (one extra REST comments read per pass for each
  held draft).
- Ledger: `docs/audits/lib-sweep-coverage/top-up-5996.json` claims the new
  module (required by `worker/deno/tests/lib_sweep_coverage_test.ts`).
- Twin check: `deno task pr-summary-check` is untouched because no PR-summary
  gate changed.

## Reproduction

- **symptom** — a completed draft continuation whose `gh pr ready` failed was
  never promoted by the sweep, because its body opens with the hold marker
- **status** — `partial` — reason: the end-to-end scenario test was written with
  the fix and was not run against the base branch, which has no promotion-record
  module. The base-branch behaviour it replaces (`readyOrphanedDraftPr` returns
  `false` for any body opening with the marker) was read in
  `worker/deno/lib/draft_pr_self_heal.ts` on `main`, not run
- **regression test** —
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::completed continuation with failed ready converges after release/restart`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace and fix the completed/partial-publish continuation
  promotion path: classify the real `gh pr ready` failure and persist the exact
  PR/head, outstanding promotion and error before releasing the worker claim.
  Neither a successful code push nor posting a review note means ready. —
  evidence: `worker/deno/tests/completion_ready_promotion_5996_test.ts` —
  reviewer: partial — reason: both completion ready paths (existing PR and the
  REST create fallback) write the record, but when the REST write itself fails
  nothing is persisted and only the failure reason and error log say so
- **partial** — Resume verified eligible fleet-owned continuations automatically
  on the next maintenance pass, independently of the original machine or claim.
  Re-read trust, live claim, explicit hold, latest head, current draft state and
  required review before changing state; bounded retries with accurate
  diagnostics, not indefinite silent WIP occupation. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reviewer: partial —
  reason: required review state is not re-read before marking ready (GitHub
  enforces it at merge); stale-head and exhausted records now emit a telemetry
  event, and only the short backoff wait is log-only
- **partial** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::intentional hold with no record is never readied or commented on`
  — reviewer: partial — reason: holds are preserved and the body is untouched,
  but a held draft's real blockers and resume condition are not surfaced
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::sweep arms a recorded draft only after it was readied and CI started`,
  `...::sweep does not arm a draft another party readies between the reads, before its CI registers`
  and
  `...::sweep does not arm a draft readied between the reads while its head moved`
  — reviewer: met
- **partial** — Use existing fleet completion telemetry to surface age, reason
  and next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence: `promotionTelemetry` in
  `worker/deno/lib/ready_promotion_record.ts` — reviewer: partial — reason:
  stale-head and exhausted drafts now emit an event with age, cause and next
  action, but it goes to the self-heal events log rather than completion
  telemetry, and nothing changes WIP-capacity scheduling (the sweep already runs
  before issue work each cycle)
- **met** — Deterministic regression exercises a completed continuation with
  failed ready command, worker release/restart, stale-head race, fresh CI
  triggering (immediate, delayed and never registering) and safe arming through
  the production `enableAutoMerge` over the fake GitHub, asserting the stored
  draft state, head, fresh CI runs and auto-merge request; another fixture
  preserves intentional hold and incomplete-scope semantics. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reviewer: met
- **partial** — Verify an eligible draft converges without human intervention,
  stale draft gate never causes red CI repair, and the actual latest required
  checks remain mandatory. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/tests/draft_state_run_5966_test.ts` (existing, passed on the
  head) — reviewer: partial — reason: convergence is tested; no new test asserts
  that the required checks stay mandatory or drives the CI-repair path
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: in-memory `gh` fakes in all three new test
  files — reviewer: met
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5996.json` —
  reviewer: unrequested — reason: the repository's ledger test requires every
  new `lib/` module to be claimed by a sweep slice
- **unrequested** — completion failure reason and reviewer-note wording now name
  the cause class and the sweep retry — reviewer: unrequested — reason: supports
  "accurate diagnostics"; the reason quotes no raw tool output
- **unrequested** — `docs/GH-API-OPTIMISATION.md` cost note — reviewer:
  unrequested — reason: records the extra REST read this change adds

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — state recorded on a failure path not cleared on recovery (a
  later successful completion ready left the record pending) — evidence:
  `worker/deno/lib/phases/completion_phase.ts` — reason: fixed in this diff
- **violation** — error classifier re-implemented instead of calling
  `classifyGitHubError` — evidence: `worker/deno/lib/ready_promotion_record.ts`
  — reason: fixed in this diff
- **violation** — private `errText` copy — evidence:
  `worker/deno/lib/ready_promotion_record.ts` — reason: fixed in this diff
- **violation** — failure reason quoted raw `gh` output without a worker marker
  — evidence: `worker/deno/lib/phases/completion_phase.ts` — reason: fixed in
  this diff
- **violation** — stale-head decision fields read only by tests — evidence:
  `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in this diff
- **violation** — "how" assertions on fake call counts and request paths —
  evidence: `worker/deno/tests/completion_ready_promotion_5996_test.ts`,
  `worker/deno/tests/ready_promotion_record_5996_test.ts` — reason: fixed in
  this diff
- **clean** — secret redaction of the cause line, fleet-author-only record
  edits, existing sweep guards kept (`needs-human` skip, open issue, no live
  claim, CI started before arming), anchored marker parse with a ReDoS hostile
  case, named tests exist, Australian English. Review-enforced rules checked:
  dummy tests, "how" tests, fake the external service, over-engineering. The
  fixes after this review were not re-reviewed.

## Test Plan

- Added `worker/deno/tests/ready_promotion_record_5996_test.ts`: cause
  classification including the observed rate-limit line, cause-line redaction,
  backoff literals, marker round-trip and anchored parse, `decidePromotion`
  cases, trust filter, create, increment, new head, exhausted cycle restart, and
  the promoted body.
- Added `worker/deno/tests/completion_ready_promotion_5996_test.ts`: a failed
  ready writes one record before the failure returns; a second failure updates
  it to attempts 2; a failed record write is reported in the reason and nothing
  is armed; a later successful ready marks the record promoted; a successful
  ready writes no record.
- Added `worker/deno/tests/draft_promotion_resume_5996_test.ts`: eight
  `readyOrphanedDraftPr` scenarios (convergence after release/restart, stale
  head with its stranded telemetry event, head race, failed retry up to
  exhausted with the exhausted event, intentional hold, untrusted record, live
  claim, unreadable comments) and six `sweepAutoMerge` scenarios that run the
  production `enableAutoMerge` against the fake GitHub: arming after ready and
  immediate CI, arming after delayed CI, no arming when CI never registers, no
  arming on a stale record head, and no arming when another party readies the
  draft between the reads (same head, and moved head). The fake stores the draft
  state, check runs and the `gh pr merge --auto` request, and the tests assert
  that stored state. The two concurrent-ready scenarios failed before the
  `markDraftReadyAndAwaitCi` change (the stored auto-merge request showed
  `freshCiRuns: 0`) and pass with it.
- Edited `worker/deno/tests/draft_ready_ci_4160_test.ts`: added `expectedHead`
  and error-text tests, and three already-ready tests (with `expectedHead` on
  the expected head, with `expectedHead` on a moved head, and without it, which
  keeps the #4952 `ciStarted: true`).
- Edited `worker/deno/tests/completion_draft_ready_4952_test.ts`: two expected
  `MarkReadyResult` objects gain the new fields. No assertion was removed, and
  `ready`/`draft` are still asserted.
- Edited `worker/deno/tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts`:
  only the fake's `--json` argv match gains `headRefOid`, and the
  readies-orphaned-draft outcome is unchanged.
- On the head: `deno task test:unit` over the 10 touched files plus
  `draft_pr_self_heal_4952_test.ts`, `auto_merge_sweep_draft_heal_4952_test.ts`,
  `draft_state_run_5966_test.ts`, `draft_continuation_4146_test.ts` and
  `unattended_holiday_completion_5972_test.ts`: 129 passed, 0 failed on the head
  after the PR #5997 review fix.
- `deno fmt --check`, `deno lint` and `deno check` on the edited files passed.

<!-- vibe-quality-gate-skipped reason="./quality.sh timed out twice (900 s and 1700 s bounds) in its full test stage; every stage it printed passed (completeness, semgrep, gitleaks, markdownlint, mermaid); targeted tests, fmt, lint and check passed" -->

## Not done

- The non-recorded already-ready shortcut (`ciStarted: true` with no
  `expectedHead`, Issue #4952) is unchanged: it predates this PR and no
  promotion record routes through it.
- The full `./quality.sh` did not finish within the run budget (see the skip
  note above).
- Partial criteria: required-review re-read, WIP-capacity preference, surfacing
  a held draft's blockers, and tests for required checks staying mandatory and
  for the CI-repair path.
