## Summary

PR #5779 left one refresh lane that merged the base into a PR with no
delivered-fix check: the review-fleet-prs reviewer's behind-branch refresh
(`updateBranch` in `.claude/skills/review-fleet-prs/scripts/branch_update.ts`,
used by the reviewer's gate and post paths). GitHub's `update-branch` merges
server-side, so the delivered-fix guard never saw that merge.

This PR routes that lane through the existing
`requestDeliveredFixCheckedRefresh`
(`worker/deno/lib/delivered_fix_refresh.ts`):

- A PR whose base delivered nothing the guard reads (prose, lockfiles and
  `docs/` only) is refreshed exactly as before, with every #4613 gate and no
  trial.
- Any other PR, and one whose delivered files could not be listed, is
  trial-merged by the reviewer itself (`trialMergeInTempClone`) before its
  refresh. The compare API's file names are not used to clear it: a clean merge
  can restore an obsolete value through a differently named consumer (the
  `src/replay.ts` case of this issue), which only the guard sees. The option
  `trialWhenBaseDelivered` on `requestDeliveredFixCheckedRefresh` selects this;
  the other lanes keep the file-name pre-filter. The trial runs in a throwaway
  `gh repo clone --no-checkout` clone with its own local git identity, and never
  pushes. It calls the existing `trialMergeDeliveredFixCheck`, and runs no CI.
  Only a trial that clears at the checked head lets the refresh be requested.
- A trial that ran and was refused (a delivered-fix finding or a conflicting
  merge) holds the PR. No `update-branch` request is sent. The gate's upkeep
  line reads `<repo>#<n> branch update held for the delivered-fix check: ...`,
  logged as a warning. Like other refresh failures, it is not retried at that
  head.
- The reviewer's launch lines (`run.sh` for `gate.ts` and `post.ts`, `SKILL.md`)
  now grant `--allow-run=gh,git` and the environment the git runner reads
  (`GIT_COMMAND_TIMEOUT`, `GIT_MERGE_TIMEOUT`, `VIBE_AUDIT_DISABLED`); without
  them every trial failed as "could not run" and was retried for ever.
- A trial that could not run (a clone, fetch or git failure, a merge that failed
  without conflicting, or a delivered-fix guard that could not run), and a PR
  whose view could not be read or lacked its branch name or head commit, are
  retryable skips, tried again on the next pass.

With this lane checked, every refresh path in the worker and the reviewer runs
the delivered-fix check before the base is merged in. Closes #5691.

## Spec

### Intent and Rationale

- The reviewer runs its own trial, unlike the clone-free worker lanes that hold
  for the branch-update loop, and it runs it whenever the base delivered code or
  tests rather than only on a file-name overlap, because the overlap check
  cannot see a consumer in a differently named file (review of PR #5802). The
  babysitter's operator-scoped lane and the clone-free lanes keep the pre-filter;
  that is not changed here. Dependabot PRs are never selected by that loop
  (`selectBranchUpdatePrs` in `worker/deno/lib/pr_branch_update.ts`), so a hold
  with no trial would have left an overlapping Dependabot PR held for ever. PR
  #5779 backed out an earlier attempt for exactly that reason.
- Reusing `requestDeliveredFixCheckedRefresh` and `trialMergeDeliveredFixCheck`
  keeps one owner for the overlap pre-filter, the hold text and the guard; the
  reviewer adds only the throwaway clone.

### Essential Design Decisions

- **Fail closed, but retry what is transient.** A refused trial is evidence
  about the PR head, so it is recorded against that head and retried only when
  the head changes. An unreadable PR or a trial that could not run says nothing
  about the head, so it is retried on the next pass. The split is by cause, not
  by wording: `trialMergeDeliveredFixCheck` (`worker/deno/lib/git_pull.ts`) sets
  `retryable: true` on a fetch, checkout, tip-read or deepen failure, a merge
  that failed without conflicting, a guard that came back `unverified`, and a
  failed restore. `trialMergeInTempClone` sets it on its own clone, identity and
  rev-parse failures. `requestDeliveredFixCheckedRefresh` carries it, and sets
  it on an unreadable PR view, as `DeliveredFixRefreshHeld`'s `retryable` field.
  `updateBranch` returns it, and `updateBranchOnce` skips a `retryable` result
  without writing FAILED memory. A conflict or a guard finding carries no flag
  and is recorded at that head. The other lanes that call the trial ignore the
  new optional field.
- **The trial does not depend on host git config.** The clone gets a local
  `user.name` and `user.email`, because the trial's merge commit (never pushed)
  would otherwise fail on a host with no global identity.
- **The trial's `gh` is the caller's.** `trialMergeInTempClone` takes the
  runner `gate.ts` and `post.ts` pass (it spawns only `gh`) and has no default,
  so it needs no more `gh` permission than they have. The git runner's
  environment reads are granted in the launch lines, not worked around.
- **The checked head is pinned.** The trial confirms the clone is at the head
  SHA the overlap check examined; a different SHA is refused as "PR head changed
  before trial".

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@77df1186720a — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. PRs #5722, #5760,
  #5768 and #5779 delivered the earlier parts of this issue and are merged; this
  PR delivers the remaining unchecked refresh lane.
- The owner's 3 December comment describes equivalent fixes that Git merged into
  duplicated source. A duplicated `static`/`const` declaration (the atomic
  counter) is detected by the guard from #5768. Two `format!` argument lists
  joined into one call are not, and are left to the compilation gates.
- A held PR is reconciled through the existing paths: the branch-update loop's
  failure streak files an issue at its threshold, and the repair prompts carry
  `DELIVERED_FIX_REPAIR_RULE`. This PR adds no new repair path.

## Evidence

This change is backend only. Issue numbers the diff cites: #5691: Protect
delivered fixes from semantic regressions in older PRs and milestone rollups.

```mermaid
flowchart TD
    G["review-fleet-prs gate / post<br/>approved, behind PR"] --> C{"requestDeliveredFixCheckedRefresh<br/>did the base deliver code or tests?"}
    C -->|"nothing the guard reads"| R["requestReadyBranchUpdate<br/>#4613 gates unchanged"]
    C -->|"PR unreadable"| S["retryable skip<br/>next pass"]
    C -->|"code delivered, or unknown"| T["trialMergeInTempClone<br/>throwaway clone, no push"]
    T -->|clears at checked head| R
    T -->|"could not run (retryable)"| S
    T -->|"guard finding or conflict"| H["held: no update-branch<br/>recorded at this head"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered since branch/issue review even if labels have changed. Independent
  work continues — evidence:
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update holds a cross-file replay of a delivered fix after its own trial merge (Issue #5691)`
  (the `src/replay.ts` consumer shares no file name with the delivered
  `src/budget.ts`, and the refresh entry point holds it),
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update refreshes without a trial when its base delivered nothing the guard reads (Issue #5691)`,
  and from earlier PRs
  `worker/deno/tests/delivered_fix_overlap_5691_test.ts` and
  `worker/deno/tests/delivered_fix_refresh_5691_test.ts` — reviewer: met
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate — evidence:
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts::trialMergeInTempClone refuses a branch that restores a delivered fix's obsolete value`
  (the real guard's finding is quoted in the hold), and from earlier PRs
  `worker/deno/tests/delivered_fix_guard_5691_test.ts` — reviewer: met
- **met** — Cover feature PRs, milestone child work, sync/CI repair, conflict
  resolution and final rollups including clean Git merges. Ensure stale tests
  are reconciled to current approved intent rather than reverting current code
  to make old tests green — evidence:
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep holds a cross-file replay of a delivered fix once per head (Issue #5691)`,
  and from earlier PRs
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts` and
  `worker/deno/tests/merge_fast_checks_delivered_fix_5691_test.ts` — reviewer:
  met
- **met** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement — evidence:
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts` (real git,
  30,840 against 2,200, independent and stale branches),
  `worker/deno/tests/review_fleet_prs_trial_permissions_5691_test.ts` (the same
  fixture under the permissions `run.sh` gives `gate.ts` and `post.ts`), and from
  earlier PRs
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` and
  `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` — reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised — evidence:
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update refreshes an independent feature after its own trial merge (Issue #5691)`
  (a base that delivered code does not reject an independent feature, and no CI
  runs),
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep retries a head whose trial could not clone, records no failure, and refreshes it once the clone works (Issue #5691)`
  and
  `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts::trialMergeInTempClone marks a delivered-fix guard that could not run as retryable`
  (an infrastructure failure is not recorded as a finding) — reviewer: met —
  reason: the reviewer flagged a failed clone being recorded at the head like a
  finding; that was fixed after review, and the retry test above covers it.
- **unrequested** — `.claude/skills/review-fleet-prs/scripts/gate.ts`,
  `fetchRepoTextAtRef`: one `if` condition re-wrapped — reviewer: unrequested —
  reason: the base copy failed `deno fmt --check`; formatting only.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new precondition must not stop existing tests short: three
  #4613 tests stopped at the new delivered-fix PR read and never reached the
  readiness guard — evidence:
  `worker/deno/tests/review_fleet_prs_backlog_3225_test.ts:359` — reason: fixed
  in this diff (each fixture answers the delivered-fix read and compares, keeps
  the unreadable readiness answer, and asserts the readiness read was reached)
- **violation** — Every outcome of a branch you add needs a test, and the
  production default trial was never run with real git — evidence:
  `.claude/skills/review-fleet-prs/scripts/branch_update.ts:104` — reason: fixed
  in this diff (`worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts`
  covers clear, guard refusal, moved head and clone failure with real git and no
  host git config)
- **violation** — Docs must match the head code: "runs its own trial for every
  PR it refreshes", and the reviewer listed among lanes that cannot trial-merge
  — evidence: `docs/INTERNALS.md:3700` — reason: fixed in this diff (also
  `worker/deno/lib/delivered_fix_refresh.ts` header)
- **violation** — Docs must match the head code: every hold described as held
  and not retried at that head — evidence:
  `.claude/skills/review-fleet-prs/references/edge-cases.md:38` — reason: fixed
  in this diff (also `.claude/skills/review-fleet-prs/SKILL.md` and
  `docs/MERGE.md`)
- **clean** — checked: secret redaction of trial details; fail-loud trial (never
  a pass on error, cleanup failure logged); the failure reason names the cause;
  no test-only members (`held` is read by `gate.ts`, and the trial and git-env
  seams have production defaults); temp directories only through
  `Deno.makeTempDir`; persisted memory shape unchanged; Australian English;
  issue citations. Review-enforced rules checked: dummy and "how" tests, check
  where you insert, over-engineering, documentation-drift scoping. A held result
  is now logged with `console.warn`, per the log-level guidance the reviewer
  noted as optional.

## Test Plan

Every new or rewritten test uses real git against a disposable bare origin
(`worker/deno/tests/support/review_trial_origin.ts`) and the stateful GitHub
fakes; no test replaces the trial with a canned verdict or counts its calls.

- **New and rewritten tests:**
  - `worker/deno/tests/review_fleet_prs_trial_permissions_5691_test.ts`: runs the
    production trial as a subprocess under the `--allow-*` flags read from
    `run.sh`'s `gate.ts` and `post.ts` launch lines, with a `gh` shim on `PATH`;
    an independent branch clears and a cross-file replay is refused with the
    guard's finding.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`, through
    `updateBranch` and `updateBranchOnce`:
    - "... refreshes an independent feature after its own trial merge" (one PUT,
      one clone, removed afterwards);
    - "... holds a cross-file replay of a delivered fix after its own trial
      merge" (no PUT; the delivered and branch file lists share no name);
    - "... refreshes without a trial when its base delivered nothing the guard
      reads" (docs and a lockfile only; no clone);
    - "updateBranchOnce skips a head whose clone failed without recording it, and
      refreshes it on the next pass" (FAILED memory stays empty; the later pass
      sends the PUT);
    - "updateBranchOnce records a head at which the trial found a restored
      delivered fix ..." and "... conflicted ..." (FAILED memory holds the head,
      and a second call does not clone again);
    - "updateBranchOnce treats a PR read without its branch name as a retryable
      skip".
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: "Dependabot upkeep
    holds a cross-file replay of a delivered fix once per head" and "Dependabot
    upkeep retries a head whose trial could not clone, records no failure, and
    refreshes it once the clone works".
  - `worker/deno/tests/delivered_fix_overlap_5691_test.ts`: four
    `fetchDeliveredFixChanges` tests (delivered code, nothing the guard reads, a
    truncated list, a compare failure and an option-shaped ref).
  - `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts`: unchanged
    cases, now built on the shared origin helper.
- **Red before green:** with `trialWhenBaseDelivered` set to `false` in
  `branch_update.ts`, four of the `base_refresh_call_sites_4943_test.ts` tests
  above failed (the cross-file replay was refreshed with no trial); with the
  flag `true` all 15 pass. With the previous `run.sh` flags
  (`--allow-run=gh`, `--allow-env=HOME,XDG_STATE_HOME`), both permission tests
  failed with `Requires env access to "GIT_COMMAND_TIMEOUT"`, the reviewer's
  reproduction.
- **Edited existing tests, no assertion removed:**
  - `worker/deno/tests/review_fleet_prs_backlog_3225_test.ts`: the three #4613
    unreadable-state tests answer the delivered-fix read and compares and assert
    that the readiness state was read (presence only, not order or count); the
    first also asserts its error, "PR base or head changed before branch
    update". PR 40 uses a 40-hex head SHA, because the check requires one.
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: the upkeep, post and
    `updateBranchOnce` fakes return `headRefName` and answer compares with `[]`,
    so the existing #3663 tests still reach `update-branch`; the post-subprocess
    launch flags match `run.sh`.
  - `worker/deno/tests/reviewer_strict_refresh_permissions_4613_test.ts` and
    `worker/deno/tests/review_fleet_prs_post_claim_4398_test.ts`: launch flags
    match `run.sh`.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`: the instant-timer
    helper leaves a timeout of 30 s or more alone, so the real git timeout guard
    does not fire at once; "review-fleet-prs branch update logs source" is
    unchanged from the base.
  - `worker/deno/tests/support/strict_refresh_fixture.ts`: optional `head`,
    `headRefName` and per-direction `compare` answers; defaults unchanged.
- **Checks run on this head:** the 61 test files matching `review_fleet_prs`,
  `base_refresh`, `delivered_fix`, `reviewer_`, `fleet_pr_babysitter_single`,
  `merge_block_escalation` and `auto_merge_sweep` (981 passed, 0 failed),
  `deno fmt`, `deno check` and `deno lint` on the changed files.
- **Not checked:** no live run against GitHub or a real `gh repo clone`; the
  clone-free lanes and the babysitter's operator-scoped lane keep the file-name
  pre-filter and so still refresh a PR with a cross-file consumer when no trial
  is supplied; the full `./quality.sh` gate is recorded in the PR reply.
