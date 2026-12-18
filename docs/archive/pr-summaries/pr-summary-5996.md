## Summary

Fourth increment for #5996. PRs #5997, #6008 and #6010 are already merged. This
one changes how stranded draft continuations are reported. It does not change
what readies a draft.

- **Record-less hold reported only when stranded.** `readyOrphanedDraftPr`
  (`worker/deno/lib/draft_pr_self_heal.ts`) used to emit `draft_promotion` /
  `held_no_record` before it read the issue, so drafts whose issue a fleet
  worker had claimed were reported on every pass (the PR reviewer's finding on
  #6010). Now it reads the issue first and reports:
  - an open, unclaimed issue — next action: "a completion run of its issue
    records a ready promotion";
  - a closed issue, whatever its assignees — next action "none: …";
  - a branch that names no issue — next action "none: …".

  It stays silent for an open issue a fleet author holds. If the issue read
  fails, or lacks `assignees` or `state`, it only logs; a missing `state` is no
  longer treated as closed.
- **Real blockers.** `Depends on` / `Blocked by` refs from the PR body, then the
  issue body (read with `--json state,assignees,body`), are de-duplicated
  through the existing `formatDependencyRef`. They go into `details.blockers`
  and the log line, and into the resume condition, except where the next action
  is `none:`.
- **Stranded drafts in `self-heal-summary`.** `summariseSelfHealEvents`
  (`worker/deno/lib/self_heal_events.ts`) now returns `strandedDrafts`: for each
  PR, the latest `draft_promotion` event, kept when its result is not `ok` and
  it is under 24 hours old (`STRANDED_DRAFT_FRESH_HOURS`). They are sorted
  oldest draft first. `formatSummary` prints them under "Stranded drafts" with
  age, reason and next action, once per PR. The sweep now stamps `repo` on every
  event it emits. Older `ready_retry` events have no `repo`, so they are folded
  into the same PR's repo-keyed entry.

Still partial: nothing resumes a truly unfinished implementation; blockers are
not checked for being open; there is no WIP-capacity preference for finishing
stranded drafts.

Part of #5996.

## Spec

### Intent and Rationale

- "Surface age, reason and next action for stranded drafts" and "not indefinite
  silent WIP occupation": the age and next action were written to
  `logs/self-heal.jsonl`, but `self-heal-summary` showed only the reason. In
  claimed drafts the per-pass event was noise. A per-PR latest-event view fixes
  both, and needs no new store.
- "Keep … rollout drafts … held, with their real blockers and resume condition":
  the hold report now names declared blockers.

### Essential Design Decisions

- A draft is stranded only while it is being re-reported. Every sweep pass
  re-emits a held or failing draft, and a failing retry re-emits within its
  6-hour backoff. So a draft with no event for 24 hours has been readied
  (including by a completion run, which emits no self-heal event), merged or
  closed, and it drops off the list.
- Persisted shape: `ready_retry` events written before this change have no
  `repo`. The summary reads the old shape and folds a repo-less entry into the
  same PR number's repo-keyed entries, whichever is newer. It does not bump a
  key, because the log is append-only JSONL with no key.
- Only a live fleet claim on an open issue silences the hold report. A failed or
  malformed issue read is logged and re-read on the next pass. It is never
  reported as stranded, and a missing `state` is never read as closed.
- Blockers are reported as declared, not checked for being open, which avoids an
  extra read per blocker on every pass.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5dd30ac92922 — since
  2026-12-17T00:25:33Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. PRs #5997, #6008 and
  #6010 delivered the earlier increments.
- The previous run of this branch was released on a pre-push
  `deno task
  test:unit` failure. Its log is on another host and was not
  available. In this run, the full `deno task test:unit` passed on commit
  e3b90066 (39,630 + 1,018 passed, 0 failed), so that failure was not
  reproduced.
- The fleet's own draft body (`buildDraftContinuationBody`) never writes a
  `Depends on` line, so for fleet drafts the blockers are declared in the issue
  body.

## Evidence

Backend only; no UI file is touched.

```mermaid
flowchart TD
    A[Marker draft, no promotion record] --> B{branch names an issue?}
    B -- no --> N1[held_no_record: none, names no issue]
    B -- yes --> C{gh issue view state,assignees,body}
    C -- read fails / no state / no assignees --> L[Log only; next pass re-reads]
    C -- CLOSED --> N2[held_no_record: none, issue closed]
    C -- OPEN, fleet claim --> S[Silent: the claim's run is working on it]
    C -- OPEN, unclaimed --> R[held_no_record: blockers close, then a completion run records a promotion]
    N1 & N2 & R --> E[logs/self-heal.jsonl]
    E --> F[self-heal-summary: latest event per PR, not ok, under 24h → Stranded drafts]
```

- Code: `worker/deno/lib/draft_pr_self_heal.ts`,
  `worker/deno/lib/self_heal_events.ts`,
  `worker/deno/commands/self_heal_summary.ts` (header comment).
- Docs: `docs/MERGE.md` (recorded-draft bullet) and
  `docs/GH-API-OPTIMISATION.md` (one issue read per pass for each record-less
  held draft whose branch names an issue).
- Issue numbers cited: #5996: Regression: completed draft continuations never
  reach ready-for-review CI after `gh pr ready` fails.

## Reproduction

- **symptom** — a held draft continuation was reported as stranded on every
  sweep pass, even while its issue was claimed, and the report named no blocker.
  `self-heal-summary` did not show the age or next action of a stranded draft.
- **status** — `partial` — reason: the hold-report tests in
  `worker/deno/tests/draft_promotion_resume_5996_test.ts` were observed failing
  with `worker/deno/lib/draft_pr_self_heal.ts` restored from `origin/main` (8
  failed, 28 passed, on the earlier commit). The new `self_heal_events` tests
  read `strandedDrafts`, which base does not have, but they were not run against
  base. The original GRQ-AutoTrader drafts were not reproduced against live
  GitHub.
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
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - completed continuation with failed ready converges after release/restart`,
  `...::#5996 - a record-less hold whose issue read lacks state is logged and not reported`
  — reviewer: met
- **partial** — When an increment is independently reviewable but original
  acceptance is incomplete, preserve `Part of #N` and remaining scope; never
  invent completion or approval. If truly unfinished, resume its implementation.
  Keep intentionally incomplete/security-sensitive rollout drafts (for example
  GRQ-AutoTrader#7464) held, with their real blockers and resume condition. —
  evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a record-less hold reports blockers declared in its issue body`,
  `...::#5996 - intentional hold with no record is never readied or commented on`
  — reviewer: partial — reason: nothing resumes a truly unfinished
  implementation, and blockers are not checked for being open
- **met** — Verify the ready-for-review event and fresh CI on the actual head,
  then use existing arming mechanism only when eligible. No force merge, no
  bypass of reviews/CI/owner bootstrap gates, no weakening credential isolation.
  Do not rerun a stale draft-state Quality failure. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - sweep arms without bypassing required checks or rerunning the stale draft run`
  — reviewer: met
- **partial** — Use existing fleet completion telemetry to surface age, reason
  and next action for stranded drafts; prefer finishing them over starting more
  work when WIP capacity is full. — evidence:
  `worker/deno/tests/self_heal_events_test.ts::self_heal_events - a held draft logged on every pass is listed once with its latest age and next action (Issue #5996)`
  — reviewer: partial — reason: there is no WIP-capacity preference for
  finishing stranded drafts. The reviewer judged the first commit. Its findings
  (stale entries listed until the window expired, old-shape repo split) were
  fixed in 76035168.
- **partial** — Deterministic regression exercises a completed continuation with
  failed ready command, worker release/restart, stale-head race, fresh CI
  triggering and safe arming; another fixture preserves intentional hold and
  incomplete-scope semantics. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts`,
  `worker/deno/tests/completion_ready_promotion_5996_test.ts` — reviewer:
  partial — reason: incomplete scope is asserted only as `Part of #N` preserved;
  no fixture resumes an unfinished continuation
- **partial** — Verify an eligible draft converges without human intervention,
  stale draft gate never causes red CI repair, and the actual latest required
  checks remain mandatory. — evidence:
  `worker/deno/tests/draft_promotion_resume_5996_test.ts::#5996 - a stale red draft-state run is not fresh CI, so the sweep does not arm`
  — reviewer: partial — reason: the CI-fix path's stale-draft case is covered
  only by the existing #5966 tests, not by a #5996 fixture
- **met** — Test under existing scoped credentials/container rules, no live
  broker or AWS actions. — evidence: in-memory `gh` fake and temp-dir event logs
  in `worker/deno/tests/draft_promotion_resume_5996_test.ts` and
  `worker/deno/tests/self_heal_events_test.ts` — reviewer: met
- **unrequested** — a record-less hold is no longer reported for an open issue a
  fleet author holds, or on a failed or malformed issue read — reviewer:
  unrequested — reason: the reviewer's comment on this issue found the
  claimed-draft report to be noise, and a failed read is re-read on the next
  pass
- **unrequested** — one `gh issue view --json state,assignees,body` read per
  pass for each record-less held draft whose branch names an issue — reviewer:
  unrequested — reason: the cost of the claim check and the blockers; documented
  in `docs/GH-API-OPTIMISATION.md`
- **unrequested** — closed-issue and issueless-branch holds are reported with a
  `none:` next action — reviewer: unrequested — reason: these are stranded
  drafts with no automatic resume, which "surface … next action for stranded
  drafts" covers

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Changing the Shape of Persisted Data: repo-less `ready_retry`
  events and repo-keyed events for the same PR were split — evidence:
  `worker/deno/lib/self_heal_events.ts` — reason: fixed in this diff
  (`foldRepolessDrafts` reads the old shape; three old-shape tests)
- **violation** — Never Fail Silently: a missing issue `state` was reported as
  closed — evidence: `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in
  this diff (only `CLOSED` reports; a missing state is logged; test with a
  CLOSED control)
- **violation** — every outcome tested: the `none:` arm that keeps blockers out
  of the resume condition was not covered by any test — evidence:
  `worker/deno/lib/draft_pr_self_heal.ts` — reason: fixed in this diff (closed
  and issueless fixtures now declare a blocker)
- **violation** — every outcome tested: dropped invalid `prNumber`, null-age
  ordering, `lastSeen` tie-break and `unknown` rendering were not covered by any
  test — evidence: `worker/deno/lib/self_heal_events.ts` — reason: fixed in this
  diff (four tests)
- **violation** — prose about the PR's own change: "not reported while a fleet
  author holds the claim" was too broad, since a closed claimed issue is
  reported — evidence: `docs/MERGE.md` — reason: fixed in this diff (scoped to
  an open issue in `docs/MERGE.md`, `docs/GH-API-OPTIMISATION.md` and the module
  doc)
- **clean** — hold safety (no ready, no comment on a record-less hold), positive
  controls on refusal tests, the failure-reason test asserts `HTTP 502`, no
  dummy or "how" tests, no host state or `/tmp` in tests, "check where you
  insert", additive event field, DRY reuse of
  `extractDependencyReferencesDetailed` and `formatDependencyRef`, Australian
  English, only #5996 cited as provenance

## Test Plan

- Added to `worker/deno/tests/draft_promotion_resume_5996_test.ts`:
  - the claimed / closed / no-issue-branch / assignee-less / state-less /
    failed-read hold tests;
  - the closed and no-issue-branch tests with a declared blocker;
  - the PR-body and issue-body blocker tests;
  - `#5996 - ready_retry telemetry names its repo and PR number so the summary keys it with the held event`.
- Added to `worker/deno/tests/self_heal_events_test.ts`: twelve
  `self_heal_events - … (Issue #5996)` tests. They cover:
  - per-PR collapse to the latest event, and promoted PRs dropped (with a
    failing control);
  - the same PR number in two repos;
  - non-draft events;
  - the old-shape fold (three cases);
  - 24-hour freshness (25 h dropped, 23 h listed);
  - an invalid `prNumber`;
  - ordering;
  - `unknown` rendering.
- Edited existing tests: in
  `#5996 - a record-less hold is reported in telemetry with its age, reason and next action`,
  `blockers` and exact `nextAction` assertions were added and none removed. In
  `#5996 - intentional hold with no record is never readied or commented on`,
  only a comment changed. The fake gained `issueReadError` and an optional issue
  `body`, and existing responses are unchanged.
- Red on base: with `worker/deno/lib/draft_pr_self_heal.ts` from `origin/main`,
  the hold tests gave 8 failed and 28 passed (earlier commit).
- Head (76035168): `deno task test:unit` over `self_heal_events_test.ts`,
  `draft_promotion_resume_5996_test.ts`, `draft_pr_self_heal_4952_test.ts`,
  `auto_merge_sweep_draft_heal_4952_test.ts`,
  `ready_promotion_record_5996_test.ts`,
  `completion_ready_promotion_5996_test.ts`,
  `completion_draft_ready_4952_test.ts` and `draft_ready_ci_4160_test.ts` gave
  154 passed and 0 failed. `deno fmt --check` was clean.
- `./quality.sh` passed in full on f88bb944, before the review fixes. It was not
  re-run on 76035168.
  <!-- vibe-quality-gate-skipped reason="./quality.sh passed on f88bb944; the review-fix commit 76035168 was checked with fmt, lint, type check and the 154 targeted tests only, for run budget" -->

## Not done

- No resume of a truly unfinished implementation, no open-state check of
  blockers, and no WIP-capacity preference.
- The review fixes in 76035168 were not re-reviewed by the independent
  reviewers.
- The earlier run's pre-push unit failure was not reproduced; its log was not
  available.
