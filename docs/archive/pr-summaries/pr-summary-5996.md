## Summary

Second increment for #5996, building on the promotion record that PR #5997
merged. The auto-merge sweep's resume of a recorded draft continuation
(`readyOrphanedDraftPr` in `worker/deno/lib/draft_pr_self_heal.ts`) now re-reads
the PR's required review before it changes state, and a held draft is no longer
skipped silently:

- **Review re-read.** Once the record, live head, backoff, attempt bound and
  issue checks (open, no fleet-author assignee) have passed, the sweep reads
  `gh pr view --json reviewDecision` just before marking ready.
  `CHANGES_REQUESTED` keeps the draft held, counts no attempt, leaves the record
  unchanged and emits a `draft_promotion` / `ready_retry` event whose reason
  names the review. A failed read, or a response without the field, fails closed
  and emits the same event with an "unreadable" reason. `APPROVED`,
  `REVIEW_REQUIRED` and `""` proceed as before.
- **Live explicit hold re-read.** The same read also returns the PR's live
  labels (`--json reviewDecision,labels`). A `needs-human` label (any case)
  keeps the draft held, counts no attempt and emits a `ready_retry` event whose
  next action is for a person to remove the label. The sweep's listing may
  predate the label, so it is re-read at decision time. A response without a
  `labels` array fails closed as unreadable.
- **Held drafts are reported.** A marker body with no promotion record stays
  held. Each pass now logs it as held, with its `Part of #N` (when the body has
  one), why it is held, and its resume condition. The log does not assume the
  work is unfinished, since the hold may be an intentional rollout.

Still partial: a bound on the unreadable-review and `needs-human` holds, a held draft's own blockers, the WIP-capacity
preference, and a test that the required checks stay mandatory. Part of #5996.

## Spec

### Intent and Rationale

- Marking a draft ready while a reviewer has requested changes would publish
  work that still needs a feedback round. Reading the decision only after the
  claim and issue checks means a closed or claimed issue costs no extra read and
  emits no event.
- Failing closed on an unreadable decision matches the record read: an absent
  field is a malformed response, not the empty state.

### Essential Design Decisions

- `REVIEW_REQUIRED` is not a hold. Readying a draft is how it gets reviewed, and
  GitHub enforces review and the required checks at merge through the unchanged
  `--auto` arming path.
- A changes-requested or unreadable hold writes nothing to the record, so it
  counts no attempt and does not exhaust it. The sweep re-reads the decision on
  each pass, and every pass emits an event, so the hold is never silent.
- The held-draft line states only what the worker knows (marker, no record,
  `Part of #N`). It cannot recover a rollout draft's real blocker, because the
  body does not record one.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@da58477e2219 — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**; PR #5997 (merged as
  da58477e2) delivered the first increment, and this PR builds on it.
- `gh pr view 5997 --json reviewDecision` returned
  `{"reviewDecision":"APPROVED"}` on 18 December 2026. The other values
  (`CHANGES_REQUESTED`, `REVIEW_REQUIRED`, `""`) are from the `gh`
  documentation.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A[Sweep meets a draft whose body opens with the marker] --> B{Fleet promotion record?}
    B -- no --> H[Stay held; log Part of #N and resume condition]
    B -- yes --> C{Live head, backoff, attempts due?}
    C -- no --> W[Wait / stale / exhausted event]
    C -- yes --> D{Issue open and unclaimed?}
    D -- no --> X[Stay held]
    D -- yes --> E{reviewDecision}
    E -- live needs-human label --> N[Stay held; ready_retry event, no attempt]
    E -- CHANGES_REQUESTED --> R[Stay held; ready_retry event, no attempt]
    E -- unreadable --> U[Stay held; ready_retry event]
    E -- APPROVED / REVIEW_REQUIRED / empty --> F[gh pr ready with expectedHead, wait for CI, arm]
```

- Code: `worker/deno/lib/draft_pr_self_heal.ts` (`readyOrphanedDraftPr`, reusing
  `extractPartOfIssueNumbers` from
  `worker/deno/lib/missing_criterion_close_guard.ts` and `promotionTelemetry`
  from `worker/deno/lib/ready_promotion_record.ts`).
- Docs: `docs/MERGE.md` (check order, review decision, held-draft log) and
  `docs/GH-API-OPTIMISATION.md` (one extra GraphQL `reviewDecision` read per
  pass for a due record, repeated while changes are requested).
- Issue numbers cited: #5996: Regression: completed draft continuations never
  reach ready-for-review CI after `gh pr ready` fails.

## Reproduction

- **symptom** — the sweep could ready a recorded draft continuation whose
  reviewer had requested changes, and it skipped an intentionally held draft
  without saying why
- **status** — `partial` — reason: this increment's new tests were run against
  the unfixed `draft_pr_self_heal.ts` and failed (3 of 18). The original symptom
  (a completed draft never promoted) was handled by PR #5997, whose reproduction
  was recorded as partial
- **regression test** —
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - changes requested keeps a due record held and counts no attempt`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace and fix the completed/partial-publish continuation promotion
  path: classify the real `gh pr ready` failure and persist the exact PR/head,
  outstanding promotion and error before releasing the worker claim. Neither a
  successful code push nor posting a review note means ready. — evidence:
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` (PR #5997) —
  reviewer: met
- **partial** — Resume verified eligible fleet-owned continuations automatically
  on the next maintenance pass, independently of the original machine or claim.
  Re-read trust, live claim, explicit hold, latest head, current draft state and
  required review before changing state; bounded retries with accurate
  diagnostics, not indefinite silent WIP occupation. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - changes requested keeps a due record held and counts no attempt`,
  `...::#5996 - an unreadable or key-less review decision stays a draft, is logged and reported`,
  `...::#5996 - a live claim or closed issue returns before any review read, even with changes requested`,
  `...::#5996 - a live needs-human label holds a due record and counts no attempt`,
  `...::#5996 - a review read without a labels array stays a draft` — reviewer:
  partial — reason: the required review and the live `needs-human` hold are now
  re-read at decision time. An unreadable-review or `needs-human` hold emits an
  event each pass but is not bounded by any attempt count
- **partial** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - intentional hold with no record is never readied or commented on`,
  `...::#5996 - a marker hold with no Part of line is reported without one and stays a draft`
  — reviewer: partial — reason: unchanged in the latest commit. Holds stay held
  and are logged with `Part of #N` and a resume condition, but a rollout draft's
  real blocker is not recorded anywhere the worker can read, and nothing resumes
  a truly unfinished implementation
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - sweep arms a recorded draft only after it was readied and CI started`,
  `...::#5996 - sweep does not arm a readied draft whose CI never registers` —
  reviewer: met
- **partial** — Use existing fleet completion telemetry to surface age, reason
  and next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence: `promotionTelemetry` events from
  `worker/deno/lib/draft_pr_self_heal.ts` — reviewer: partial — reason:
  stranded, changes-requested and unreadable-review drafts emit
  `draft_promotion` events with age, reason and next action, and so does the new
  `needs-human` hold. These go to the
  self-heal events log, not completion telemetry. A held draft with no record is
  logged with no age. Work selection does not yet prefer stranded drafts when
  WIP capacity is full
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
  `worker/deno/tests/draft_state_run_5966_test.ts::findFailedCiChecks - a ready PR's gate failure from a draft-state run is dropped (Issue #5966)`
  — reviewer: partial — reason: convergence is tested. The stale draft gate is
  covered only by the existing #5966 test of a readied PR. The new test that
  claimed to show the required checks stay mandatory checked only what the fake
  recorded, so review removed it, and no test asserts it now
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: in-memory `gh` fake in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — doc said the review decision is read after the issue check
  while the code read it before — evidence: `docs/MERGE.md` — reason: fixed in
  this diff (the read now follows the claim check; the doc states the order)
- **violation** — the new GraphQL read was missing from the API cost page —
  evidence: `docs/GH-API-OPTIMISATION.md` — reason: fixed in this diff
- **violation** — the unreadable-read test asserted only the wrapper text, not
  the cause — evidence: `worker/deno/tests/draft_promotion_resume_5996_test.ts`
  — reason: fixed in this diff (asserts `HTTP 502`)
- **violation** — a required-checks test asserted only argv the fake itself
  recorded — evidence: `worker/deno/tests/draft_promotion_resume_5996_test.ts` —
  reason: fixed in this diff (test and its fake fields removed)
- **violation** — the PR summary still described the earlier increment —
  evidence: `docs/archive/pr-summaries/pr-summary-5996.md` — reason: fixed in
  this diff (rewritten for this head)
- **violation** — a log string was split mid-phrase across three literals —
  evidence: `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in this
  diff
- **clean** — fail-closed missing-key handling tested as a rejection, refusal
  tests with allowed controls, red-on-base for the new tests, log levels, reuse
  of `extractPartOfIssueNumbers`, no persisted-shape change, no test-only
  production member, Australian English. Review-enforced rules checked: "Check
  where you insert", documentation-drift tests (not applicable). The fixes after
  this review were not re-reviewed. The latest commit (live `needs-human` hold)
  was reviewed only by the Spec reviewer, not the Standards reviewer.

## Test Plan

- Edited `worker/deno/tests/draft_promotion_resume_5996_test.ts`:
  - The fake answers a `reviewDecision` view from the store. It defaults to `""`
    so the existing tests still reach the promote path, and can throw or omit
    the key.
  - New tests:
    - changes requested holds the draft, counts no attempt and sets the event
      reason;
    - approved and review-required drafts converge (positive control);
    - an unreadable or key-less decision holds, logs `HTTP 502` and reports an
      event;
    - a live claim or a closed issue returns before any review read;
    - a marker hold with no `Part of` line logs none and stays a draft;
    - a live `needs-human` label (either case) holds a due record with no
      attempt, with an allowed control that converges once it is removed;
    - a review read without a `labels` array stays a draft.
  - The existing intentional-hold test keeps every assertion and adds the held
    log line (`held`, `Part of #8409`, `resume condition`). No assertion was
    removed.
- Red before the fix: the changes-requested, unreadable-decision and held-log
  tests failed against the unfixed `draft_pr_self_heal.ts` (3 of 18 failed),
  then passed. The `needs-human` test also failed against the previous head's
  `draft_pr_self_heal.ts`, then passed.
- On the head:
  - `deno task test:unit tests/draft_promotion_resume_5996_test.ts
    tests/draft_pr_self_heal_4952_test.ts
    tests/auto_merge_sweep_draft_heal_4952_test.ts
    tests/auto_merge_ensure_draft_heal_wiring_4952_test.ts`:
    52 passed, 0 failed (latest head).
  - `./quality.sh < /dev/null` on 48f83d067:
    `Result: PASSED (with skipped
    checks)`. Config integration was skipped
    because no `.config.json` is present, and checkov because it is not
    installed on this host.

## Not done

- The unreadable-review and `needs-human` holds are reported on every pass, but
  neither is bounded.
- A rollout draft's own blocker is not recorded anywhere the worker can read.
- Work selection does not prefer stranded drafts when WIP capacity is full. The
  `Auto-Merge` step runs every cycle before issue work
  (`worker/deno/lib/run_core.ts`, priority 1.65), but this was not verified
  against a full-WIP cycle.
- No new test asserts that the required checks stay mandatory.
- The review fixes were not re-reviewed by the two reviewers. The
  `needs-human` commit was not reviewed by the Standards reviewer, and
  `./quality.sh` was not re-run on it here (the worker re-runs the gate).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
