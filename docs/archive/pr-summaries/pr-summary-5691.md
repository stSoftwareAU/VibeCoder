## Summary

PR #5779 left one refresh lane that merged the base into a PR with no
delivered-fix check: the review-fleet-prs reviewer's behind-branch refresh
(`updateBranch` in `.claude/skills/review-fleet-prs/scripts/branch_update.ts`,
used by the reviewer's gate and post paths). GitHub's `update-branch` merges
server-side, so the delivered-fix guard never saw that merge.

This PR routes that lane through the existing
`requestDeliveredFixCheckedRefresh`
(`worker/deno/lib/delivered_fix_refresh.ts`):

- An independent PR is refreshed exactly as before, with every #4613 gate and no
  trial.
- A PR that overlaps a fix the base delivered, or whose overlap cannot be
  decided, is trial-merged by the reviewer itself (`trialMergeInTempClone`). The
  trial runs in a throwaway `gh repo clone --no-checkout` clone with its own
  local git identity, and never pushes. It calls the existing
  `trialMergeDeliveredFixCheck`. Only a trial that clears at the checked head
  lets the refresh be requested.
- A trial that ran and was refused (a delivered-fix finding or a conflicting
  merge) holds the PR. No `update-branch` request is sent. The gate's upkeep
  line reads `<repo>#<n> branch update held for the delivered-fix check: ...`,
  logged as a warning. Like other refresh failures, it is not retried at that
  head.
- A trial that could not run (a clone, fetch or git failure, a merge that failed
  without conflicting, or a delivered-fix guard that could not run), and a PR
  whose view could not be read or lacked its branch name or head commit, are
  retryable skips, tried again on the next pass.

With this lane checked, every refresh path in the worker and the reviewer runs
the delivered-fix check before the base is merged in. Closes #5691.

## Spec

### Intent and Rationale

- The reviewer runs its own trial, unlike the clone-free worker lanes that hold
  for the branch-update loop. Dependabot PRs are never selected by that loop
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
  by wording: `trialMergeDeliveredFixCheck` (`worker/deno/lib/git_pull.ts`)
  sets `retryable: true` on a fetch, checkout, tip-read or deepen failure, a
  merge that failed without conflicting, a guard that came back `unverified`,
  and a failed restore. `trialMergeInTempClone` sets it on its own clone,
  identity and rev-parse failures. `requestDeliveredFixCheckedRefresh` carries
  it, and sets it on an unreadable PR view, as `DeliveredFixRefreshHeld`'s
  `retryable` field. `updateBranch` returns it, and `updateBranchOnce` skips a
  `retryable` result without writing FAILED memory. A conflict or a guard
  finding carries no flag and is recorded at that head. The other lanes that
  call the trial ignore the new optional field.
- **The trial does not depend on host git config.** The clone gets a local
  `user.name` and `user.email`, because the trial's merge commit (never pushed)
  would otherwise fail on a host with no global identity.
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
    G["review-fleet-prs gate / post<br/>approved, behind PR"] --> C{"requestDeliveredFixCheckedRefresh<br/>compare-API overlap"}
    C -->|independent| R["requestReadyBranchUpdate<br/>#4613 gates unchanged"]
    C -->|"PR unreadable"| S["retryable skip<br/>next pass"]
    C -->|"overlap or unknown"| T["trialMergeInTempClone<br/>throwaway clone, no push"]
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
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update of an overlapping PR is held when its own trial merge refuses (Issue #5691)`,
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update logs source=review-fleet-prs`
  (an independent PR is refreshed with no trial), and from earlier PRs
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
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep holds an overlapping behind head the trial merge cannot clear, once per head (Issue #5691)`,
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
  30,840 against 2,200, independent and stale branches), and from earlier PRs
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` and
  `worker/deno/tests/trial_merge_delivered_fix_5691_test.ts` — reviewer: met
- **met** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised — evidence:
  `worker/deno/tests/base_refresh_call_sites_4943_test.ts::review-fleet-prs branch update of an overlapping PR proceeds when its own trial merge clears (Issue #5691)`
  (overlap alone does not reject),
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep retries an overlapping behind head whose trial merge could not run (Issue #5691)`,
  `worker/deno/tests/review_fleet_prs_dependabot_test.ts::Dependabot upkeep retries a head whose delivered-fix guard or trial merge could not run, and records no failure (Issue #5691)`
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

- **New tests:**
  - `worker/deno/tests/review_fleet_prs_trial_merge_5691_test.ts`, real git
    against a local bare origin with the host's git config shut out through the
    injected git environment:
    - an independent branch clears, with no host identity, and the clone is
      removed;
    - a branch whose consumer still uses 30,840 is refused with the real guard's
      finding;
    - a head SHA that moved is refused as "PR head changed before trial";
    - a failed clone is "trial merge could not run — clone failed" with its
      cause, flagged `retryable`;
    - "trialMergeInTempClone marks a delivered-fix guard that could not run as
      retryable" and "... marks a merge that failed without conflicting as
      retryable": a `git` on `PATH` that fails only `git grep` (used by the
      guard, not the trial) or only `git merge`, so the real guard comes back
      `unverified` and the real merge fails without conflicting. The refused
      case asserts no flag.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`:
    - "review-fleet-prs branch update of an overlapping PR is held when its own
      trial merge refuses" and "... proceeds when its own trial merge clears";
      both assert the trial got the repo, head branch, base and head SHA, and
      the held case sends no PUT;
    - "updateBranchOnce treats a PR read without its branch name as a retryable
      skip";
    - "updateBranchOnce skips without recording when the trial merge could not
      run", "... guard could not run", "... failed without conflicting" (each a
      `retryable` trial; FAILED memory stays empty) and "... records at the
      head when the trial merge was refused" (no flag).
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: "Dependabot upkeep
    holds an overlapping behind head the trial merge cannot clear, once per
    head" (upkeep line, no `update-branch`, no second trial at that head) and
    "Dependabot upkeep retries an overlapping behind head whose trial merge
    could not run" (clone tried on both passes, no upkeep line), and "Dependabot
    upkeep retries a head whose delivered-fix guard or trial merge could not
    run, and records no failure" (a guard `could not run` and a merge `failed:`
    trial, each run on both passes with FAILED memory empty).
- **Red before green:** with the identity-setting calls removed, three of the
  four real-git tests failed with "Committer identity unknown". The retryable
  skip test failed (it returned a held result) before its markers were added.
  With `updateBranchOnce`'s `result.retryable` check replaced by `false`, the
  two Dependabot retry tests failed (the head was recorded as failed and the
  trial not run again). The held and trial tests could not pass on the base,
  which sends the
  `update-branch` PUT with no trial.
- **Edited existing tests, no assertion removed:**
  - `worker/deno/tests/review_fleet_prs_backlog_3225_test.ts`: "updateBranch
    refuses an unreadable ready state…", "updateBranchOnce refuses an unreadable
    ready state…" and "pass: unreadable refresh policy is logged as a retryable
    skip (Issue #4613)". Their fakes answered every `pr view` with an unreadable
    body, so they stopped at the new delivered-fix read. They now answer that
    read and the compares validly, keep the unreadable readiness answer, and
    assert the readiness read is reached. The first also asserts its error, "PR
    base or head changed before branch update". PR 40 uses a 40-hex head SHA,
    because the check requires one.
  - `worker/deno/tests/review_fleet_prs_dependabot_test.ts`: the upkeep, post
    and `updateBranchOnce` fakes return `headRefName` and answer compares with
    `[]`, so the existing #3663 tests still reach `update-branch`.
  - `worker/deno/tests/base_refresh_call_sites_4943_test.ts`: "review-fleet-prs
    branch update logs source=review-fleet-prs" also asserts an independent PR
    gets no trial; its logging assertions are unchanged. The "updateBranchOnce
    ... trial merge" table's stub trial now returns `retryable: true` for its
    could-not-run rows, as the real trial does, because the classification no
    longer reads the detail text.
- **Full gate:** `./quality.sh < /dev/null` passed on `28d46c428` (deno tests
  parallel and serial, completeness checks, lint, type check, fmt, semgrep,
  gitleaks, markdownlint); config integration and checkov were skipped (no
  `.config.json`, checkov not installed). The `retryable` fix came after that
  run. For it, the changed and related test files (the four above plus
  `trial_merge_delivered_fix_5691_test.ts`, `delivered_fix_refresh_5691_test.ts`,
  `pr_branch_update_delivered_fix_5691_test.ts`,
  `base_refresh_production_paths_4943_test.ts`,
  `clean_merge_delivered_fix_5691_test.ts` and
  `milestone_sync_delivered_fix_5691_test.ts`), `deno check`, `deno lint`,
  `deno fmt` and markdownlint were run; the worker re-runs the full gate on the
  head.
- **Not checked:** no live run against GitHub or a real `gh repo clone`; the
  merge-block lane's independent path is still untested, because its default
  updater reads the host's identity (as PR #5779 recorded).
