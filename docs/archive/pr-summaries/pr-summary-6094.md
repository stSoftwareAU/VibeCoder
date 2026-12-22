# Hold an issue whose only unmet criteria are external steps (Issue #6094)

## Summary

Before this change, a merged `Part of #N` PR whose closure block left only
`external:` criteria unmet wrote nothing to the issue. Discovery claimed the
issue again on every scan, and each run repeated a step no agent can take. Now
both merged-PR closers record a machine-owned hold, and the issue is not claimed
again until a person releases it. Closes #6094.

- `recordBlockedCriteriaDependencies`
  (`worker/deno/lib/blocked_criteria_dependencies.ts`) still records nothing
  while any unmet criterion is doable. When every unmet criterion is `blocked:`
  or `external:`, and at least one `external:` step names no post-release or
  real-world context, it does three things:
  - writes `Awaiting external action from #<merged PR>` into the issue body's
    worker record block, beside any `Depends on` lines;
  - posts one comment, opening with `<!-- vibe-external-action-hold pr="N" -->`,
    that names each external step from the PR's `external:` reasons;
  - the comment tells a person to delete the line once the step is done.
- `isTimeDeferred` (`worker/deno/lib/time_deferral.ts`) treats the hold line as
  a deferral. Every collector, the idle census and `diagnose_issue` therefore
  skip a held issue through the gate they already call.
- **Release:** a person deletes the line, which is a trusted edit. If the
  fleet-authored marker comment for that PR already exists, the closer does not
  add the hold back.
- **Grammar:** the new line `EXTERNAL_ACTION_HOLD_LINE`
  (`worker/deno/lib/worker_record_block.ts`) is added to the strict record-block
  grammar, so the content-approval digest strips it like the other three record
  lines.
- **Docs:** `docs/INTERNALS.md`, `SECURITY.md`, `docs/THREAT-MODEL.md` (C10),
  `DESIGN-PRINCIPLES.md` and the PR note `buildMissingCriteriaPrNote` now
  describe the hold.

## Spec

### Intent and Rationale

- Stop the paid re-claim loop seen on #5776, where several attempt-log PRs only
  restated that another host lacked a container runtime and a Claude login.
- The hold reuses the existing record-block deferral gate (`isTimeDeferred`).
  This avoids adding a new `DependencyBlocker` kind, which chain promotion, gate
  comments and diagnostics would each have to learn.

### Essential Design Decisions

- **Conflict with Issue #5971, resolved in favour of the newer contract.** The
  issue asks for a hold "When every unmet criterion is `external:` or `blocked:`
  and at least one is `external:`". The base branch's #5971 contract says
  otherwise: `mixed_verification_intake_5971_test.ts` asserts "a merged
  increment whose only unmet criterion is external is not held or edited, and
  the intake then splits it once". A held issue would never reach that intake.
  The hold therefore covers only an `external:` entry that names no post-release
  or real-world context (`namesPostReleaseContext`, newly exported from
  `mixed_verification_intake.ts` and used by `classifyCriterion`, so one regex
  owns the rule). An entry that names such a context stays queued, as before
  this change.
- **Release is a trusted edit.** The issue's suggested signals were a trusted
  comment, an edit or a re-label. Only an edit was implemented, because it needs
  no new GitHub read inside the discovery gate.
  - The marker comment exists so the closers, which revisit the PR on every
    cycle, do not add the deleted line back.
  - The marker is author-verified through `issueCommentsContainMarker`.
  - The quoted agent text has comment delimiters neutralised and secrets
    redacted, and is capped at 500 characters.
- **Edit before comment.** The body edit runs before the comment is posted. A
  failed edit therefore never leaves a marker that would suppress the hold.
- **Skip label unchanged.** Collectors still log a held issue under their
  existing `time-deferred` skip reason. The `diagnose_issue` detail and
  suggestion now name both cases.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@aaf9472ab684 — since
  2026-12-22T10:08:55Z (issue opened) — 1 overlapping, 0 cited by an owner, 0
  delivered by this issue — INCOMPLETE: `dependencies.length` is named without a
  directory and is not a file at the root of main, so it was not checked.
  Classification: **actionable**, with the #5971 conflict recorded above.
  - The one listed commit, `1c47f05773ad` (#6095, shellcheck shift-left),
    touches `docs/INTERNALS.md` but not the closure-block section.
  - `dependencies.length` is a code identifier in
    `blocked_criteria_dependencies.ts`, not a file. No listed commit touched
    that file.
- The posted texts (the hold comment and the PR note) carry no VibeCoder issue
  numbers, as `comments_no_vibecoder_numbers_4641_test.ts` requires for text
  posted to other repositories.

## Evidence

Backend-only change; no UI files are touched.

```mermaid
flowchart TD
    M["Merged Part-of PR leaves criteria unmet"] --> D{"Any unmet criterion doable?"}
    D -->|Yes| Q["Nothing recorded; issue stays queued"]
    D -->|No| E{"An external: step naming no<br/>post-release context?"}
    E -->|No| B["Depends on lines only (#5892);<br/>post-release check left for the #5971 intake"]
    E -->|Yes| C{"Fleet marker comment for this PR<br/>exists and the line is gone?"}
    C -->|Yes| R["Released by a person: not added back"]
    C -->|No| H["Write Awaiting external action from #PR<br/>(+ Depends on), post one comment"]
    H --> G["isTimeDeferred: discovery skips the issue"]
```

Issue numbers this diff cites as provenance:

- #6094: Issue whose only unmet criteria are `external:` is re-queued with no
  hold, so each run raises another attempt-log PR.
- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation.
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR.
- #5879: Isolate each LLM run with a single-repository GitHub App token and
  automatic renewal (cited in the Test Plan for the credential mask).

## Test Plan

- **New: `worker/deno/tests/external_action_hold_6094_test.ts`**
  - Through both closers, `ensureIssueClosedIfPrMerged` and
    `closeIssuesForMergedPrs`:
    - all external: the issue stays open with the hold line inside the record
      block, one marker comment names the step, and `isTimeDeferred` is true;
    - external plus `blocked: #77`: `Depends on #77` and the hold are both
      recorded;
    - external plus doable: no edit, no comment, not deferred, and the issue
      "stays queued".
  - Direct calls to `recordBlockedCriteriaDependencies`:
    - a deleted line with a fleet marker is not added back;
    - a marker from a non-fleet login does not release the hold;
    - a second run is idempotent;
    - a refused edit sets `error` and posts no comment;
    - a post-release `external:` entry (the #5971 live IBKR account wording)
      makes no gh call.
  - Unit tests:
    - record-block stripping accepts the exact line and refuses one with
      trailing text;
    - a line outside the block does not hold;
    - the comment builder neutralises markers and caps long actions.
- **New test in
  `worker/deno/tests/comments_no_vibecoder_numbers_4641_test.ts`:** the hold
  comment names only the target PR.
- **Edited: `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`**
  - Added the new `external` field to the first test's expected object.
  - Passed the new required `prNumber` to each direct call.
  - Added an assertion that the blocked-plus-external case also carries the hold
    line.
  - No assertion was removed or weakened. The #5971 post-release fixture is
    unchanged and still passes, now as the carve-out's regression guard.
- **New ledger slice:** `docs/audits/lib-sweep-coverage/top-up-6094.json` claims
  `external_action_hold.ts` for `worker/deno/tests/lib_sweep_coverage_test.ts`.
- **Regression run on the final head.** I ran `deno test -A` (from
  `worker/deno`) over these files: the new and edited tests above, plus
  `lib_sweep_coverage`, `missing_criterion_close_guard_3177`,
  `mixed_verification_intake_5971`, `part_of_only_close_5135`,
  `issue_lifecycle`, `issue_lifecycle_cache`, `worker_record_block`,
  `time_deferral`, `diagnose_issue`, `handle_no_changes_time_deferral`,
  `pickup_content_integrity`, and the idle-decision-census, content-approval,
  pr-issue-linking and idle-detect-diagnostics tests. Result: 746 passed, 0
  failed.
- **Full `./quality.sh` on the final head:** every stage passed except one Deno
  test. Passing stages: Deno type check, fmt, lint, the chokepoint and hygiene
  checks, completeness checks, mermaid, markdownlint, semgrep, gitleaks and the
  release-tag ruleset. In the Deno test stage, 40,271 tests passed, 1 failed and
  8 were ignored.
  - The failure is `credential_isolation_5849_test.ts`, a live, optional test:
    `PermissionDenied: Permission denied (os error 13): lstat '/home/vibe/.vibe-coder/credentials/gh'`.
    The coding agent runs in a namespace where that directory is masked with a
    mode-000 tmpfs (Issue #5879, `worker/deno/lib/agent_credential_mask.ts`), so
    the test cannot read it from this session.
  - The same test, run alone on a clean `origin/main` worktree in this session,
    fails with the same error. This diff touches neither the test nor anything
    it imports.
- Earlier runs on this branch fixed two gate failures:
  `comments_no_vibecoder_numbers_4641` (issue numbers removed from posted texts)
  and `lib_sweep_coverage` (new top-up slice).

Not done or not checked:

- The credential live test could not pass inside the agent's masked namespace.
  The worker's own gate runs outside that namespace.
- The earlier run's pre-push block quoted only
  `deno task test:unit … failed with exit code 1`, with the failing test cut
  off. In this run the full unit suite showed no failure other than the masked
  live test.
- Release by a trusted comment or re-label was not implemented. Only release by
  edit was.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
