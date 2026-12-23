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
  back, only when the edit that removed the line came from the fleet or this
  repository's own trusted authors. A later unrelated edit by anyone does not
  undo the release. Otherwise it writes the line back without a second comment.
- **No trust snapshot:** only the main loop resolves the trusted logins. A
  process that has not, such as the `pr-manager` command's
  `close-issues-for-merged-prs` operation, leaves a deleted hold line as it
  found it: it neither accepts the deletion nor writes the line back.
- **Deleting only the line:** the comment asks for exactly that, and it leaves
  an empty delimiter pair in the body. `worker_record_block.ts` now fills that
  pair on the next write, strips it from the content-approval digest, and never
  lets a block's content run past another opening delimiter. The next hold is
  therefore readable on its first write.
- **Re-examination:** while a hold stands, `closeIssuesForMergedPrs` does not
  mark the PR processed. It keeps the PR number in a `held` list in
  `merged_reconcile_watermarks.json` and looks at the PR again each pass, so an
  untrusted deletion is written back in production. A PR that has left the 30-PR
  merged listing is read by number (`fetchMergedPrByNumber`). The entry goes
  when the hold is released or the issue closes.
- **Grammar:** the new line `EXTERNAL_ACTION_HOLD_LINE`
  (`worker/deno/lib/worker_record_block.ts`) is added to the strict record-block
  grammar, so the content-approval digest strips it like the other three record
  lines.
- **Caches:** the hold changes the issue body, so both closers drop their cached
  issue data whenever the line is written, first time or written back
  (`dependencyRecordEditedBody` in `blocked_criteria_dependencies.ts` decides).
  Discovery then sees the hold on its next read. This also holds when the
  comment fails after the body edit: the record keeps what the edit wrote beside
  `error`, and a later pass posts the comment.
- **Docs:** `docs/INTERNALS.md`, `SECURITY.md`, `docs/THREAT-MODEL.md` (C10),
  `DESIGN-PRINCIPLES.md`, `docs/GH-API-OPTIMISATION.md` and the PR note
  `buildMissingCriteriaPrNote` now describe the hold and its trusted-edit
  release. The hold comment now says a deletion by anyone outside the trusted
  maintainers is written back.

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
    It finds the newest body edit whose snapshot still carries the line. The
    edit straight after it removed the line, and only that edit is judged. So an
    untrusted deletion followed by a trusted edit is still refused, and a
    trusted deletion followed by an untrusted edit is still a release.
  - When the history cannot single that edit out, every edit that may have
    removed the line must be trusted. This covers an edit in between with no
    readable snapshot, and edits recorded in the same second.
  - The trusted set is the fleet identity plus this repository's own trusted
    authors (`liveTrustedAuthorsFor(repo)`, which applies `trustedAuthorsFor` to
    the live snapshot), not the fleet-wide intersection. The per-cycle refresh
    now publishes the per-repository sets with that snapshot, so every closer
    call in the main-loop process gets the same set without passing it. A
    repository the refresh did not list falls back to the intersection.
  - A process with no published snapshot cannot tell a trusted login from an
    untrusted one, so it does not judge the deletion (state `unjudged`). It
    reads no edit history and writes nothing for the hold. The PR stays
    unsettled, so a main-loop pass judges it. This is the case for the
    standalone `pr-manager` command, which still records a new hold as the main
    loop does.
  - Fail closed: when the history cannot be resolved, no readable edit carries
    the line, or the removing edit has no attributable login, the deletion is
    not trusted.
  - A deletion that is not trusted gets state `restored`: the line is written
    back and no second comment is posted. The closer's log line says why.
  - The quoted agent text has comment delimiters neutralised and secrets
    redacted, and is capped at 500 characters.
- **A standing hold stays eligible.** The hold can outlast the listing of the 30
  most recently updated merged PRs, so holding the PR back is not enough on its
  own; its number is stored beside the processed set. Each look counts against
  the pass's existing limits of 20 PRs and 100 calls, and the rotation still
  applies.
- **Edit before comment.** The body edit runs before the comment is posted. A
  failed edit therefore never leaves a marker that would suppress the hold. A
  failed comment has its own catch, so it no longer hides the edit before it.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@2d0dfa7046b2 — since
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
    C -->|Yes| S{"Trust snapshot published<br/>in this process?"}
    S -->|No| U["Not judged: nothing written"]
    U --> K
    S -->|Yes| T{"Was the edit that removed the line<br/>by a trusted login?"}
    T -->|Yes| R["Released: not added back"]
    T -->|"No, or unresolvable"| W["Write the line back,<br/>no second comment"]
    W --> K["PR stays held: looked at again<br/>each pass until released or closed"]
    H --> K
    K --> C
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
- #6082: Live credential-mount probe in credential_isolation_5849_test.ts fails
  ./quality.sh inside agent runs (PermissionDenied on lstat).
- #6117: Wall-clock growth check in agent_transcript_growth_3826_test.ts flakes
  and fails the unit suite (filed by this run, labelled `idle-task`).
- #2734: A multi-organisation host's trust intersection is empty, so every human
  work-on label is stripped as untrusted.
- #5725: Self-heal dependency and milestone deadlocks that require deployed code
  for verification.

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
    - an untrusted deletion written back: the line returns, no second comment,
      and a seeded `IssueCache` entry is gone afterwards; the control, a hold
      line already present, makes no write and keeps the cached entry. These
      four tests replace `Deno.env.get` inside their own test worker to name the
      fleet login, so the shared process environment is never written.
    - release by the repository's own set, with two repositories whose
      intersection is empty: a deletion by a writer of this repository is a
      release, and one by a writer of the other repository only is written back.
  - `closeIssuesForMergedPrs` run repeatedly with one `watermarkPath`, once with
    the PR still listed and once after it left the listing: an untrusted
    deletion is written back by the next pass, a standing hold makes no write, a
    trusted deletion releases it, and the pass after that makes only the listing
    call. A held PR that cannot be read stays held; one whose issue closed is
    dropped.
  - No trust snapshot published:
    - through both closers, a hold line `owner-alice` deleted: no write, no
      edit-history read, and the cached issue list is kept;
    - `prManagerCommand` run with `close-issues-for-merged-prs`, with only the
      `gh` process replaced: the same deletion makes no write, and a new
      external-only PR is still held with one comment;
    - with a `watermarkPath`, an untrusted deletion is left alone and the PR
      stays in the `held` list, then is written back by the first pass that has
      a snapshot.
  - Direct calls to `recordBlockedCriteriaDependencies`, release by deletion:
    - deleted by a trusted login after the hold edit: `released`, no write;
    - deleted by `mallory`: `restored`, the line is written back, one edit and
      no second comment, and the refusal names `mallory`;
    - an untrusted deletion followed by a trusted edit: still `restored`;
    - a trusted deletion followed by an untrusted unrelated edit: `released`, no
      write;
    - an edit with no readable snapshot, or an untrusted edit in the same second
      as the trusted one or as the hold: `restored` each time (four tests);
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
  - Only the hold line deleted, newline included:
    - through both closers, an untrusted deletion is held again after one pass,
      in the same delimiter pair;
    - after a trusted release, a later PR's hold makes `isTimeDeferred` true on
      its first write.
  - The body edit succeeds and the comment is refused:
    - through both closers, the cached issue list is gone, the next pass posts
      the comment once, and the pass after that writes nothing;
    - with a `watermarkPath`, the PR stays in the `held` list meanwhile;
    - a direct call reports the recorded dependency, the hold and the error
      together.
  - Unit tests:
    - the fixtures classify as intended: `the thing` is `executable`, the IBKR
      check is `post_release_evidence`, the mixed body is mixed, and the
      pure-evidence and successor bodies are pure evidence;
    - record-block stripping accepts the exact line and refuses one with
      trailing text;
    - a line outside the block does not hold;
    - the comment builder neutralises markers and caps long actions.
- **Edited: `worker/deno/tests/worker_record_block_test.ts`:** seven new tests.
  An empty pair (four spacings, one of them CRLF) is stripped and reused; a
  block after an empty pair is read, extended and stripped on its own; an
  unclosed opening delimiter does not swallow the block after it; text beside an
  empty pair stays in the hash.
- **New test in
  `worker/deno/tests/comments_no_vibecoder_numbers_4641_test.ts`:** the hold
  comment names only the target PR.
- **Edited: `worker/deno/tests/repo_scoped_trust_test.ts`:** a new test for
  `liveTrustedAuthorsFor`, and two assertions that the production trust refresh
  publishes each repository's own set.
- **Edited: `worker/deno/tests/merged_sweep_watermark_test.ts`:** a new test
  that the `held` list survives pruning, marking and a save and load.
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
  Its `sweptAt` is the merge-base with `main` (`2d0dfa7046`). It first recorded
  a branch commit, which failed the `sweep-drift` ancestry step in CI.
- **Red checks.** With the base branch's `blocked_criteria_dependencies.ts`,
  `pr_issue_linking.ts`, `issue_lifecycle.ts` and `time_deferral.ts` restored in
  a scratch worktree, the three issue cases (all external, external plus
  blocked, external plus doable) failed through both closers: six failures. The
  first two found no hold line; the doable case failed only on its new "stays
  queued" log text, because the base also left that issue queued. All six pass
  at the head. The two cache tests for a written-back hold failed before
  `dependencyRecordEditedBody` existed (the cache still returned
  `[{ number: 42 }]` where `null` was expected) and pass now. Against the code
  before the never-split and trusted-deletion rules, thirteen tests in the new
  file failed: the six never-split bodies, the six deletion tests, and the
  mixed-body "reads only the body" test. All pass now. For the last change, each
  part was undone in a scratch copy: without the hold-back, the three
  repeated-pass tests failed; with the intersection in place of the repository's
  set, the two release tests failed (one per closer); without the read by
  number, the two outside-the-listing tests failed. For the empty-pair and
  refused-comment fixes, the fourteen new tests all failed against the code
  before them and pass now. For the last two fixes (judging only the removing
  edit, and not judging without a snapshot), six of the nine new tests failed
  against the code before them: the trusted-then-untrusted release, the deletion
  in the same second as the hold, and the four with no snapshot. The other three
  guard cases the older, stricter rule already refused. All nine pass now.
- **Unit suite on the final code** (`deno task test:unit`, both passes run
  separately): the parallel pass gave 40,426 passed and 1 failed, and the serial
  pass (`--serial-only`) gave 1,020 passed and 0 failed. The one failure is the
  live probe in `worker/deno/tests/credential_isolation_5849_test.ts`, which
  this diff does not touch: `PermissionDenied` on `lstat` of the `gh` credential
  directory. That directory is masked inside an agent session (Issue #5879);
  open issue #6082 records the same failure on `main` with a documentation-only
  diff.
- **`./quality.sh`** was last run to completion before the final two fixes, with
  the base branch merged at `2d0dfa7046`. Only its Deno test stage failed, on
  that same probe; `config integration` and `checkov` were skipped by the gate.
  It was not re-run in full after those fixes.
- An earlier run on this branch hit a wall-clock ratio in
  `worker/deno/tests/agent_transcript_growth_3826_test.ts`, which this diff does
  not touch; #6117 tracks that flake.

Not done or not checked:

- The integration suites the unit task excludes were started once, before the
  final two fixes, but stopped at a 600 s limit with no result.
- The two earlier pre-push blocks quoted only that `deno task test:unit` failed
  with exit code 1, with the failing test cut off, so their cause is not
  confirmed. The only failures found here are the two named above.
- Release by a trusted comment or re-label was not implemented. Only release by
  a trusted edit was.
- Between an untrusted deletion and the next closer pass that reaches the PR,
  discovery may claim the issue before the line is written back. `SECURITY.md`
  records this as a residual risk.
- The trusted-deletion check relies on GitHub's `userContentEdits.diff` carrying
  each edit's body snapshot, which is how `issue_edit_actor.ts` already reads
  it. It was tested against a faked GraphQL answer, not live GitHub.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
