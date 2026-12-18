## Summary

Third increment for #5996, building on the promotion record (PR #5997) and the
review and `needs-human` re-reads (PR #6008), both merged. When the auto-merge
sweep retries a recorded draft continuation, a review-decision read that fails,
or a response with no string `reviewDecision` or no `labels` array, used to keep
the draft held and count no attempt. A review that stayed unreadable therefore
re-read every pass and held a fleet WIP slot forever. Now:

- **The unreadable read is a bounded failed attempt.** `readyOrphanedDraftPr`
  (`worker/deno/lib/draft_pr_self_heal.ts`) records it through the existing
  `recordFailedPromotion`. Attempts go up and `next-after` backs off. After 6
  attempts the record is `exhausted`, the sweep stops, and the next completion
  run of the issue retries. The event keeps its reason ("review decision
  unreadable"), and its next action is now the retry time or "sweep stopped".
- **The record names the step that failed.** `buildPromotionRecordBody` and
  `recordFailedPromotion` (`worker/deno/lib/ready_promotion_record.ts`) take an
  optional, worker-written `failedStep`. The comment then reads "the last ready
  attempt failed at the review-decision read before `gh pr ready`" instead of
  claiming `gh pr ready` failed. Without it, the output is unchanged. The marker
  line is unchanged.
- **A failed record write stays loud.** If writing the record fails, no attempt
  is counted. The failure is logged with its cause and reported as an event, and
  the sweep re-reads on its next pass.

- **A record-less hold is reported with its age.** A draft whose body opens
  with the draft-continuation marker and has no promotion record (for example
  an intentionally held rollout draft) stays held. The existing PR view now
  also reads `createdAt`, so the log line gives the hold's age, and a
  `draft_promotion` / `held_no_record` event (result `skipped`) carries the
  repo, the age, the `Part of` issue, the reason and the resume condition. A
  missing or unparseable `createdAt` is an unknown age, never 0. No extra API
  call is made.
- **Tests pin that arming keeps required checks mandatory.** On the sweep
  path, with the head's draft-state run red, the recorded draft is armed only
  through `gh pr merge --auto` (no `--admin`), and the red run is never re-run.
  If no ready-for-review run registers, the red draft-state run does not count
  as fresh CI and the draft is not armed.

`CHANGES_REQUESTED` and a live `needs-human` label still count no attempt.

Still partial: a held rollout draft's own blocker, resuming a truly unfinished
implementation, stranded-draft events in completion telemetry (they go to the
self-heal events log), and the WIP-capacity preference.

Part of #5996.

## Spec

### Intent and Rationale

- "Bounded retries with accurate diagnostics, not indefinite silent WIP
  occupation": the unreadable-review hold was the one machine-caused hold with
  no bound. Reusing `recordFailedPromotion` gives it the same backoff,
  exhaustion and comment as a failed `gh pr ready`, with no new state.

### Essential Design Decisions

- Only the machine-caused hold is bounded. `CHANGES_REQUESTED` and `needs-human`
  are person holds: counting attempts against them would exhaust the record
  while a person is acting. They stay unbounded but are reported on every pass.
- `failedStep` is prose only. The marker shape and parser are untouched, so this
  is not a persisted-shape change. A record written before this change reads the
  same way.
- The next-action text now has one owner, `failedAttemptNextAction`, used by
  both the ready-failure path and the review-read path.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@d0f62d93ecdd — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. PRs #5997 and #6008
  (both merged) delivered the earlier increments, and this PR builds on them.
- `classifyReadyFailure` gives `other` both for `HTTP 502` and for the
  worker-written malformed-response text (checked with `deno eval` on this
  head).

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A[Due promotion record, issue open and unclaimed] --> B{reviewDecision,labels read}
    B -- needs-human / CHANGES_REQUESTED --> H[Held; event; no attempt]
    B -- read fails or field missing --> C{recordFailedPromotion}
    C -- ok, attempts < 6 --> W[Held; attempt counted; next-after backs off; event]
    C -- ok, attempts = 6 --> X[Exhausted; sweep stops; next completion run retries]
    C -- write fails --> L[Held; logged with cause; event; re-read next pass]
    B -- APPROVED / REVIEW_REQUIRED / empty --> R[gh pr ready with expectedHead, await CI, arm]
```

- Code: `worker/deno/lib/draft_pr_self_heal.ts` (`recordUnreadable`,
  `REVIEW_READ_STEP`, `failedAttemptNextAction`, the `held_no_record` event)
  and
  `worker/deno/lib/ready_promotion_record.ts` (`failedStep`).
- Docs: `docs/MERGE.md` (the recorded-draft bullet, now naming the
  `held_no_record` event and the hold's age) and `docs/GH-API-OPTIMISATION.md`
  (an unreadable attempt costs one paginated REST comments read and one REST
  PATCH or POST, the GraphQL read is not repeated until the backoff has passed,
  and `createdAt` rides on the existing PR view).
- Issue numbers cited: #5996: Regression: completed draft continuations never
  reach ready-for-review CI after `gh pr ready` fails.

## Reproduction

- **symptom** — a recorded draft whose review decision could not be read stayed
  a draft with no attempt counted, re-reading every pass with no bound
- **status** — `partial` — reason: this increment's regression tests were
  observed failing against the base `draft_pr_self_heal.ts` (3 failed) and
  passing after the fix. The original symptom from the issue (the GRQ-AutoTrader
  drafts) was not reproduced against live GitHub, and its CLI cause is unknown
- **regression test** —
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - an unreadable review read is bounded by the attempt limit`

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
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - an unreadable review read is bounded by the attempt limit`,
  `...::#5996 - a review read that recovers after an unreadable attempt converges`,
  `...::#5996 - an unreadable review read whose record write fails is logged, reported and counts no attempt`
  — reviewer: met
- **partial** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - intentional hold with no record is never readied or commented on`,
  `...::#5996 - a record-less hold is reported in telemetry with its age, reason and next action`
  — reviewer: partial — reason: holds and `Part of #N` are preserved, nothing
  invents completion or approval, and a record-less hold now reports its age
  and a generic resume condition. A rollout draft such as GRQ-AutoTrader#7464
  gets no real blocker, and nothing resumes a truly unfinished implementation
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - sweep arms a recorded draft only after it was readied and CI started`
  — reviewer: met
- **partial** — Use existing fleet completion telemetry to surface age, reason
  and next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence: `promotionTelemetry` and `held_no_record` events from
  `worker/deno/lib/draft_pr_self_heal.ts`;
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold is reported in telemetry with its age, reason and next action`
  — reviewer: partial — reason: age, reason and next action (now also for
  record-less holds) go to the self-heal events log, not fleet completion
  telemetry, and `self-heal-summary` prints only the reason. No preference for
  finishing stranded drafts when WIP capacity is full; the fleet PR cap
  (#2663, `collect_work_on_candidates.ts`) is untouched
- **met** — Deterministic regression exercises a completed continuation with
  failed ready command, worker release/restart, stale-head race, fresh CI
  triggering and safe arming; another fixture preserves intentional hold and
  incomplete-scope semantics. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` — reviewer: met
- **partial** — Verify an eligible draft converges without human intervention,
  stale draft gate never causes red CI repair, and the actual latest required
  checks remain mandatory. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - completed continuation with failed ready converges after release/restart`,
  `...::#5996 - sweep arms without bypassing required checks or rerunning the stale draft run`,
  `...::#5996 - a stale red draft-state run is not fresh CI, so the sweep does not arm`
  — reviewer: partial — reason: convergence is tested, and arming is asserted
  to use `--auto` without `--admin` and never re-run the red draft-state run.
  Red CI repair from a stale draft gate is covered only by the existing #5966
  tests on the CI-fix path, not on the #5996 path. Convergence lasts only until
  the record is exhausted (about 13.5 h of unreadable reads), after which a
  completion run is needed
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: in-memory `gh` fake in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the record-write-failure arm of `recordUnreadable` had no test
  — evidence: `worker/deno/lib/draft_pr_self_heal.ts:350` — reason: fixed in
  this diff (the fake can fail the PATCH, and a new test asserts the log cause
  `HTTP 503`, the event, the unchanged attempts, and an allowed control)
- **violation** — prose said an unreadable review "cannot hold the draft
  forever", left out the write-failure arm and understated the API cost —
  evidence: `docs/GH-API-OPTIMISATION.md`, `docs/MERGE.md`,
  `worker/deno/lib/draft_pr_self_heal.ts:36` — reason: fixed in this diff (the
  write-success condition is named, the write failure is described, and the
  comments read is counted)
- **violation** — the PR summary still described the previous increment —
  evidence: `docs/archive/pr-summaries/pr-summary-5996.md` — reason: fixed in
  this diff (rewritten for this head)
- **violation** — a test must discriminate: the first sweep test for the stale
  draft-state run still passed with the fresh-run filter broken, and an
  unparseable `createdAt` was reported as age 0 (both found by the spec
  reviewer in this turn) — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in this diff (a stale
  red run with no registered CI must not arm, red-checked by mutation, and an
  unparseable date is an unknown age; the event now carries `repo`)
- **clean** — the reviewer found compliant:
  - fail-closed handling of a missing key
  - the failure reason quotes the cause (`HTTP 502` is asserted in the record
    body)
  - DRY next-action owner
  - no persisted-shape change (the marker line is pinned by a test)
  - no test-only member, and the shared-helper change is optional and unchanged
    when omitted
  - new tests discriminate, and named tests exist
  - Australian English
  - review-enforced rules checked: "Check where you insert", "Dummy tests and
    'how' tests are refused" (review-read counts accepted as API-cost outcomes
    beside outcome assertions), documentation-drift tests (none)
  - the fixes after review were not re-reviewed by the two reviewers; the
    record-less telemetry and sweep tests added in the last turn were reviewed
    by the spec reviewer only, and its findings were fixed without a re-review

## Test Plan

- Edited `worker/deno/tests/draft_promotion_resume_5996_test.ts` (assertions
  only added; none removed):
  - the existing unreadable/key-less test now also asserts attempts 2,
    `pending`, `nextAfter` `2026-12-17T01:31:00.000Z`, a record body naming the
    review-decision read and `HTTP 502` without "`gh pr ready` failed", and a
    "sweep retries after" next action;
  - new: an unreadable read is bounded (attempts 5 → 6 `exhausted`; a later pass
    makes no review read and leaves the PR a draft);
  - new: a review read that recovers converges once the backoff has passed;
  - new: a record write that fails (`patchFail`) logs `HTTP 503`, emits the
    event and counts no attempt, with an allowed control that counts one.
- Edited `worker/deno/tests/draft_promotion_resume_5996_test.ts` again
  (assertions only added; the store's PR gains a `createdAt`):
  - new: a record-less hold is reported in telemetry with its age (24.5 h),
    reason and next action, and is not readied or commented on;
  - new: a record-less hold without `createdAt` reports an unknown age;
  - new: a record-less hold with an unparseable `createdAt` reports an unknown
    age, not 0 (a reviewer finding);
  - new: a stale red draft-state run is not fresh CI, so the sweep does not arm
    (a reviewer finding: the first sweep test did not discriminate). It was
    red-checked by dropping `!before.has(run.id) &&` from the fresh-run filter
    in `draft_continuation_pr.ts`: it then failed (28 passed, 1 failed), and the
    file was restored;
  - new: the sweep arms without bypassing required checks or rerunning the
    stale draft run (red draft-state run, one `--auto` merge, no `--admin`, no
    `run`/`rerun`/`rerequest` call). This pins existing behaviour, so it has no
    red run against the base. The event details also carry `repo`.
- Edited `worker/deno/tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts`:
  its fake now matches the self-heal's `--json` list with `createdAt`.
- Red before the telemetry fix: with the previous `draft_pr_self_heal.ts`
  restored, `tests/draft_promotion_resume_5996_test.ts` gave 25 passed and 2
  failed (the two record-less telemetry tests).
- Edited `worker/deno/tests/ready_promotion_record_5996_test.ts`: new test that
  `failedStep` names the step, leaves the marker line identical, and that the
  default prose is unchanged.
- Red before the fix: with the base `worker/deno/lib/draft_pr_self_heal.ts`
  restored, `tests/draft_promotion_resume_5996_test.ts` gave 20 passed and 3
  failed (the unreadable, bounded and recovers tests). The write-failure test
  covers a branch this PR adds, so it has no base run.
- On the head:
  `deno task test:unit tests/draft_promotion_resume_5996_test.ts
  tests/ready_promotion_record_5996_test.ts tests/draft_pr_self_heal_4952_test.ts
  tests/auto_merge_sweep_draft_heal_4952_test.ts
  tests/completion_ready_promotion_5996_test.ts
  tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts`
  gave 78 passed and 0 failed. After the telemetry and sweep tests,
  `deno test -A tests/draft_promotion_resume_5996_test.ts
  tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts
  tests/ready_promotion_record_5996_test.ts
  tests/completion_ready_promotion_5996_test.ts
  tests/draft_pr_self_heal_4952_test.ts
  tests/auto_merge_sweep_draft_heal_4952_test.ts` gave 83 passed and 0
  failed.
- `./quality.sh < /dev/null` timed out (exit 124 at the 1500 s cap) in the Deno
  test stage. Every check before it passed: completeness, mermaid, markdownlint,
  semgrep, gitleaks and release-tag ruleset. Config integration and checkov were
  skipped (no `.config.json`; checkov is not installed).
  <!-- vibe-quality-gate-skipped reason="full gate timed out (exit 124) in the Deno test stage; targeted tests passed" -->

## Not done

- A rollout draft's own blocker is not recorded anywhere the worker reads, and
  nothing resumes a truly unfinished implementation.
- Stranded-draft events, including the new `held_no_record` event, go to the
  self-heal events log, not completion telemetry, and `self-heal-summary`
  prints only their reason. The event fires on every sweep pass.
- Red CI repair from a stale draft gate is tested only on the #5966 CI-fix
  path, not on the #5996 path.
- No WIP-capacity preference for stranded drafts was added.
- The full Deno test stage of `./quality.sh` did not finish within the cap. The
  worker re-runs the gate.
