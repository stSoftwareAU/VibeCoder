# Hold an issue whose only unmet criteria are external steps (Issue #6094)

## Summary

Before this change, a merged `Part of #N` PR whose closure block left only
`external:` criteria unmet wrote nothing to the issue. Discovery claimed the
issue again on every scan, and each run repeated a step no agent can take. Now
both merged-PR closers record a machine-owned hold, and the issue is not claimed
again until a trusted login releases it. Closes #6094.

- `recordBlockedCriteriaDependencies`
  (`worker/deno/lib/blocked_criteria_dependencies.ts`) still records nothing
  while any unmet criterion is doable. When every unmet criterion is `blocked:`
  or `external:`, and at least one `external:` entry is one the
  mixed-verification intake will not split (decided from the issue body; see the
  design decisions below), it does three things:
  - writes `Awaiting external action from #<merged PR>` into the issue body's
    worker record block, beside any `Depends on` lines;
  - posts one comment, opening with `<!-- vibe-external-action-hold pr="N" -->`,
    that names each external step from the PR's `external:` reasons;
  - the comment tells a person to delete the line once the step is done.
- `isTimeDeferred` (`worker/deno/lib/time_deferral.ts`) treats the hold line as
  a deferral. Every collector, the idle census and `diagnose_issue` therefore
  skip a held issue through the gate they already call.
- **Release:** a trusted login deletes the line. When the PR's fleet-authored
  marker comment exists and the line is gone, the closer reads the body edit
  history (`resolveLastIssueEditor`). It releases the hold, and does not add it
  back, only when every body edit after the one that wrote the line came from
  the fleet or the live trusted-author snapshot. Otherwise it writes the line
  back without a second comment.
- **Grammar:** the new line `EXTERNAL_ACTION_HOLD_LINE`
  (`worker/deno/lib/worker_record_block.ts`) is added to the strict record-block
  grammar, so the content-approval digest strips it like the other three record
  lines.
- **Docs:** `docs/INTERNALS.md`, `SECURITY.md`, `docs/THREAT-MODEL.md` (C10),
  `DESIGN-PRINCIPLES.md` and the PR note `buildMissingCriteriaPrNote` now
  describe the hold and its trusted-edit release. The hold comment now says a
  deletion by anyone outside the trusted maintainers is written back.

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
  The hold therefore skips an `external:` entry only when the intake will
  actually split it, decided from the issue body the closer already reads
  (`intakeOwnsEntry` in `blocked_criteria_dependencies.ts`):
  - `runMixedVerificationIntake` splits only a body that
    `assessMixedVerification` calls mixed, and moves exactly its evidence
    criteria. So the entry is skipped when the body is mixed and the entry
    matches one of those evidence criteria.
  - It is also skipped when the body is already a valid split
    (`restoreSplitBody`) whose moved criteria include the one the entry matches.
    This keeps the #5971 re-merge step passing.
  - The entry is matched with the closure matcher `matchClosureEntries`, over
    every criterion of the body, so an entry closer to an executable criterion
    is not skipped.
  - Every other `external:` entry is held: one in a pure-evidence body, an
    evidence successor, a body with no acceptance list, or one matching an
    executable criterion. The intake never splits those, so leaving them queued
    would continue the re-claim loop.
  - Because the decision needs the body, an all-external set now always reads
    the issue body once, even when nothing ends up recorded.
- **Release is a trusted edit.** The issue asks to release the hold on a trusted
  signal, such as a trusted comment, edit or re-label. Only a trusted edit was
  implemented, because it needs no new GitHub read inside the discovery gate.
  - The marker comment exists so the closers, which revisit the PR on every
    cycle, do not add a released line back. It is author-verified through
    `issueCommentsContainMarker`.
  - When the marker exists and the line is gone, `judgeHoldDeletion` reads the
    body edit history with snapshots (`resolveLastIssueEditor`, `includeDiff`).
    It finds the newest body edit whose snapshot still carries the line. Every
    body edit after it must come from a trusted login, so an untrusted deletion
    followed by a trusted edit is still refused.
  - The trusted set is the fleet identity plus the live trusted-author snapshot
    (`readLiveTrustedAuthors().allowedAuthors`). Before the first snapshot is
    published only the fleet counts, so trust never widens.
  - Fail closed: when the history cannot be resolved, no readable edit carries
    the line, or an edit has no attributable login, the deletion is not trusted.
  - A deletion that is not trusted gets state `restored`: the line is written
    back and no second comment is posted. The closer's log line says why.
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
    D -->|No| E{"An external: step the intake will not split?<br/>(body not mixed and not a split,<br/>or entry matches no evidence criterion)"}
    E -->|No| B["Depends on lines only (#5892);<br/>post-release criterion left for the #5971 intake"]
    E -->|Yes| C{"Fleet marker comment for this PR<br/>exists and the line is gone?"}
    C -->|Yes| T{"Every body edit since the hold<br/>by a trusted login?"}
    T -->|Yes| R["Released: not added back"]
    T -->|"No, or unresolvable"| W["Write the line back,<br/>no second comment"]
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
      "stays queued";
    - an executable criterion whose `external:` reason and `evidence:` name
      production and the live account: still held, with one comment naming the
      step;
    - the #5971 post-release criterion
      (`Owner confirms the margin figure on
      the live IBKR account after deployment`)
      in a mixed issue body: no edit, no comment, not deferred;
    - the same criterion in a pure-evidence body, an evidence-successor body
      (`Requires deployment of #5800`) and a body with no acceptance list: held,
      with one comment naming the step and `isTimeDeferred` true.
  - Direct calls to `recordBlockedCriteriaDependencies`, release by deletion:
    - deleted by a trusted login after the hold edit: `released`, no write;
    - deleted by `mallory`: `restored`, the line is written back, one edit and
      no second comment, and the refusal names `mallory`;
    - an untrusted deletion followed by a trusted edit: still `restored`;
    - the edit-history query fails, no body edit carries the line, or the
      deleting edit has no login: `restored` each time.
  - Other direct calls:
    - a marker from a non-fleet login does not release the hold;
    - a second run is idempotent;
    - a refused edit sets `error` and posts no comment;
    - a post-release `external:` entry of a mixed body reads only the body (one
      `issue view`, no write), with or without its `**missing** —` prefix;
    - the same entry over a body `splitCriteriaFromBody` already split: no
      write;
    - an `external:` entry matching the executable criterion of a mixed body is
      held;
    - an executable criterion whose `external:` reason names the live IBKR
      account after the release is held.
  - Unit tests:
    - the fixtures classify as intended: `the thing` is `executable`, the IBKR
      check is `post_release_evidence`, the mixed body is mixed, and the
      pure-evidence and successor bodies are pure evidence;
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
  - Fixture change in the base-branch test
    `closeIssuesForMergedPrs - a post-release check marked external is neither
    recorded nor closed (Issue #5971)`.
    Its criterion was the placeholder `the
    thing`, its post-release wording
    sat only in the `external:` reason, and its issue body had no acceptance
    list. The intake would never split that entry, so under the corrected rule
    it is held. The helpers `prBodyWith`, `mergedPrGh` and `sweepMergedPr`
    gained optional `criterion` and `issueBody` arguments. The test now passes
    the #5971 intake's own post-release criterion and a mixed issue body, so the
    fixture matches the test's title. Every assertion is unchanged (the
    untouched-body check now compares against that mixed body), and no assertion
    was removed or weakened. `mixed_verification_intake_5971_test.ts` is not
    edited and passes.
- **New ledger slice:** `docs/audits/lib-sweep-coverage/top-up-6094.json` claims
  `external_action_hold.ts` for `worker/deno/tests/lib_sweep_coverage_test.ts`.
- **Red check of this pass's fix.** I ran the new test file against the previous
  head's `blocked_criteria_dependencies.ts`. Thirteen tests failed: the six
  never-split bodies (three through each closer), all six deletion tests, and
  the mixed-body "reads only the body" test. All 34 pass on the new head.
- **Regression run on the final head.** I ran `deno test -A` (from
  `worker/deno`, stdin from `/dev/null`) over the new and edited tests plus
  every test file that names a changed file: `closing_keyword_neutralise_4783`,
  `closure_status_spelling_5053`, `closure_verdict_recovery`,
  `handle_no_changes_time_deferral`, `idle_decision_census`,
  `idle_detect_diagnostics`, `issue_prompt_criteria_less_closure_4477`,
  `missing_criteria_requeue_docs_4304`, `missing_criterion_close_guard_3177`,
  `review_scope_partial_increment_5896`, `test_plan_recount_wrap_3356`,
  `time_deferral`, `mixed_verification_intake_5971`, `part_of_only_close_5135`,
  `issue_lifecycle`, `issue_lifecycle_cache`, `closure_criterion_match`,
  `closure_met_check_3766`, `worker_record_block`, `lib_sweep_coverage`,
  `degraded_delivery`, and the pr-issue-linking, issue-edit-actor,
  trust-snapshot, diagnose-issue, content-approval, pickup-content-integrity and
  docs tests. Result: 1,305 passed, 0 failed. After restoring the docs (below),
  the docs, threat-model and core tests ran again: 613 passed, 0 failed.
  `deno check` and `deno lint` on the changed files, `deno fmt --check` over
  `worker/deno`, and `markdownlint-cli2` over the changed docs are clean.
  - While editing, `deno fmt` run from `worker/deno` re-wrapped the root
    `SECURITY.md`, `docs/INTERNALS.md` and `docs/THREAT-MODEL.md`. I restored
    them from the branch and re-applied only the hold-release edits.
- The `subjectOf` parameter widening from the previous pass is reverted:
  `closure_criterion_match.ts` is identical to `main` again.
- **Full `./quality.sh` on the previous head**, before the carve-out fix. It was
  not re-run in this pass; the worker re-runs the gate. Every stage passed
  except one Deno test. Passing stages: Deno type check, fmt, lint, the
  chokepoint and hygiene checks, completeness checks, mermaid, markdownlint,
  semgrep, gitleaks and the release-tag ruleset. In the Deno test stage, 40,271
  tests passed, 1 failed and 8 were ignored.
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
- **Whole unit suite on an earlier head (`f089564932`), before this pass's
  fix.** It was not re-run on the final head. I ran `deno task test:unit` over
  every `worker/deno/tests/*_test.ts` file in four batches, with stdin from
  `/dev/null`: the 198 tests that name a changed file, 119 directory-scanning
  tests, and the remaining 2,295 split into two halves. The integration suites
  the runner skips were not run. Result: 34,317 passed in the two halves and the
  scanning batch, with 0 failed. In the changed-file batch, 3,728 passed and 1
  failed. The failure is the masked `credential_isolation_5849_test.ts` live
  probe described above, tracked by open #6082 ("Live credential-mount probe in
  credential_isolation_5849_test.ts fails ./quality.sh inside agent runs
  (PermissionDenied on lstat)").

Not done or not checked:

- The credential live test could not pass inside the agent's masked namespace. I
  did not check whether the worker's pre-push gate runs inside or outside that
  namespace.
- Both earlier pre-push blocks quoted only `deno task test:unit (2270 files)` /
  `(2272 files)` `failed with exit code 1`. The failing test was cut off in the
  worker log as well. The whole-suite run above found no failure other than the
  masked live probe, so I could not reproduce another cause.
- Release by a trusted comment or re-label was not implemented. Only release by
  a trusted edit was.
- Between an untrusted deletion and the next closer pass, discovery may claim
  the issue once before the line is written back. `SECURITY.md` records this as
  a residual risk.
- The trusted-deletion check relies on GitHub's `userContentEdits.diff` carrying
  each edit's body snapshot, which is how `issue_edit_actor.ts` already reads
  it. It was tested against a faked GraphQL answer, not live GitHub.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
