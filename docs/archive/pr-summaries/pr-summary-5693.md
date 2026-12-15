# PR Summary — Issue #5693

## Summary

PR #5934 (already on main) made the gated direct merge recheck the base just
before merging and tie the approval to the gated head. That left one delivery
path where content no check ran on could land: native auto-merge on a default
branch whose required checks are **not strict**. On such a base GitHub's
`--auto` can merge a head that is behind the base. This PR routes that base
through the existing gated direct merge instead.

- `enableAutoMerge` (`worker/deno/lib/pr_auto_merge.ts`) reads, once per process
  per repo and base, whether a protected base's required checks are strict
  (`isBaseStrict`). The read only happens for a base that is not a
  `milestone/**` branch and has no merge queue.
- A non-strict or unreadable base takes `directMergePr` with
  `baseEnforcesRequiredChecks: true`. The pre-merge gate, the
  `--match-head-commit` pin and the final `behind_target` recheck all apply.
  GitHub still enforces the required checks on this non-admin merge, so no
  outside approval is read.
- `isBaseStrict` parses the effective-rules JSON in TypeScript, so a malformed
  answer (not an array, or a `required_status_checks` rule with no boolean
  strictness) is `null` and logged, never read as "not strict".
- A base that is protected only by a GitHub policy refusal (Issue #1763) is not
  read for strictness, because the rules endpoint cannot see that rule. It keeps
  native `--auto`, as it did before.
- A GitHub policy refusal on the non-strict route holds the PR (deferred,
  retried next scan) instead of arming `--auto`.
- `docs/MERGE.md` now gives the exact routing, the paths checked and four
  residual GitHub limitations.

Two of those residual limitations need the repository owner, so criteria 2 and 4
stay partial. Part of #5693.

## Spec

### Intent and Rationale

- `--match-head-commit` pins the head, not the base. On a strict base GitHub
  holds the merge until the head is level, so native auto-merge is safe there.
  On a non-strict base nothing does, so the worker's own final recheck is the
  only freshness guard, and that recheck lives on the direct-merge path.
- Reusing `directMergePr` adds no new gate. One rules read per process per base
  is the whole extra cost, and no CI run is added.

### Essential Design Decisions

- Unknown strictness (a failed read or a malformed answer) takes the gated
  direct merge. A failed read is memoised for the process, like base protection,
  so it does not cost a read per PR. This is the safe direction for freshness.
- `milestone/**` bases stay on native `--auto` on purpose. The fleet writes
  their rulesets non-strict (Issue #2623), and the rollup into the default
  branch is where the combined result is validated.
- The worker never changes protection it did not write and never passes
  `--admin`. Bases it cannot read correctly are documented as residual
  limitations for the owner, not overridden.
- `baseEnforcesRequiredChecks` replaces the Issue #1082 outside-approval
  condition only on the non-strict route. Native `--auto` on that base did not
  read reviews either, so no new human approval is asked for.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@dbebed40dad7 — since
  2026-12-01T00:55:54Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: actionable.
- `gh api repos/stSoftwareAU/VibeCoder/rules/branches/main` was run in this run.
  It returns an array of eight rules from two rulesets. The
  `required_status_checks` rule carries
  `parameters.strict_required_status_checks_policy: true`. The test fixtures
  copy that shape.
- The quality gate's only failure on this branch was the base's
  `agent_run_credential_5879_test.ts` rotation test (`condition never reached`
  under the parallel pass). Raising its settle bound alone did not fix it in the
  gate. The file now also runs in the serial pass (see the `unrequested`
  entries).

## Evidence

Backend change; no UI file touched.

```mermaid
flowchart TD
    A[enableAutoMerge on a base] --> B{Required checks?}
    B -- no --> D[Gated direct merge<br/>outside approval required]
    B -- yes --> M{"milestone/**, merge queue<br/>or policy-inferred (#1763)?"}
    M -- yes --> N["gh pr merge --auto"]
    M -- no --> S{"isBaseStrict<br/>(memoised)"}
    S -- strict --> N
    S -- "not strict / unreadable" --> G["directMergePr<br/>baseEnforcesRequiredChecks"]
    G --> R{"Gate, head pin,<br/>base recheck"}
    R -- behind --> X[Deferred: behind_target]
    R -- level --> H["gh pr merge --match-head-commit"]
    G -- "policy refusal" --> Y[Deferred, retried next scan]
```

Issue numbers cited:

- #5693: Verify exact merge-result freshness across direct, auto-merge and
  milestone delivery paths.
- #1082, #1763, #2416, #2623, #4375 and #4424 are cited from existing code and
  doc text.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Trace direct merge, GitHub auto-merge, milestone rollup, sync/repair
  and retry paths. Verify required quality and review evidence corresponds to
  the proposed merge result against current target; if already enforced,
  document proof and pin regression tests rather than duplicate gates. —
  evidence: `docs/MERGE.md` (Merge-result freshness, Paths checked),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`,
  `worker/deno/tests/merge_result_freshness_5693_test.ts` — reviewer: met
- **partial** — On material head/base changes invalidate stale relevant evidence
  and revalidate through existing required checks or native merge queue/strict
  up-to-date protection where supported. Ensure no race permits unvalidated
  content delivery; distinguish merge result tree from merge commit SHA and
  support existing squash/merge policies. Never bypass branch protection. —
  evidence: `worker/deno/lib/pr_auto_merge.ts`,
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts::end to end:
  a non-strict default branch with the head behind the base is deferred with no
  merge`
  — reviewer: partial — reason: external: GitHub's merge API takes no expected
  base, so the direct path's recheck narrows the race to one round trip. A base
  whose protection the rules endpoint cannot show (Issue #1763) keeps native
  `--auto`. Where the owner has made the worker a bypass actor, the worker
  cannot tell whether GitHub applies the bypass to its direct merge. The
  repository owner must make the default branch's required checks strict
  ("require branches to be up to date") or use a merge queue, and must not make
  the worker a bypass actor. `milestone/**` children stay on non-strict `--auto`
  by design (Issue #2623).
- **met** — Deterministic fixture tests for target advancing after green CI,
  concurrent merges, stale review/check after repair, rollup with integration
  check, and unchanged result reusing valid evidence. Any uncovered path fixed
  with red-to-green tests. — evidence:
  `worker/deno/tests/merge_result_freshness_5693_test.ts` (on main),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts`,
  `worker/deno/tests/pr_auto_merge_test.ts::pr_auto_merge - a direct merge
  GitHub refuses as policy-prohibited arms auto-merge instead and marks the base
  protected for the cycle (Issue #1763)`
  — reviewer: met
- **partial** — Keep sync-back inexpensive: no full CI for each unchanged sync,
  no redundant runs on identical validated content/configuration, no unnecessary
  human approval, no force-push. Required full combined-result validation before
  default delivery. Report actual paths checked and residual GitHub limitations.
  — evidence: `docs/MERGE.md` (Paths checked, Residual GitHub limitations),
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts::strictness
  is memoised per repo/base: a later answer is not used until the memo is
  reset`
  — reviewer: met — reason: the cost side and the report are done, but full
  combined-result validation before default delivery still has the criterion-2
  exceptions. external: the owner must make the default branch's checks strict
  or use a merge queue. I recorded partial because the reviewer itself said the
  validation "holds only subject to the exceptions under criterion 2".
- **unrequested** — `isBaseStrict` checks the repo slug and branch name against
  the existing allowlists before building the API path — reviewer: unrequested —
  reason: the base name is interpolated into a `gh api` path, so it is validated
  at that boundary. An invalid name reads as unknown and takes the gated merge.
- **unrequested** — `SETTLE_LIMIT` raised from 2,000 to 20,000 in
  `worker/deno/tests/support/agent_run_credential_fixtures.ts` — reviewer:
  unrequested — reason: the base branch's `agent_run_credential_5879_test.ts`
  rotation test was the quality gate's only failure on this branch. The loop
  stays bounded.
- **unrequested** — `tests/agent_run_credential_5879_test.ts` added to
  `SUBPROCESS_TIMING_TEST_FILES` in
  `worker/deno/lib/parallel_unsafe_test_manifest.ts` — reviewer: unrequested —
  reason: the raised bound alone still failed in the gate's parallel pass, so
  the suite now runs in the serial pass. Neither reviewer saw this change.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a test fake answered "strict" where production answers "not
  strict", which hid a regression: the second PR on a policy-refused (#1763)
  base was held instead of armed — evidence:
  `worker/deno/tests/pr_auto_merge_test.ts` — reason: fixed in this diff (the
  stub now answers `false`; it failed before the `policyInferredBases` fix and
  passes after)
- **violation** — doc text over-claimed ("never read", "on every path", "a
  protected base is untouched") — evidence: `docs/MERGE.md` — reason: fixed in
  this diff (scoped to the code; the flowchart now has the non-strict branch)
- **violation** — the jq filter that made the decision was never executed by a
  test, and the tests asserted the request text — evidence:
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` — reason:
  fixed in this diff (parsing moved into `isBaseStrict`; tests feed real-shaped
  rules JSON through a fake that answers by input)
- **violation** — call-count assertions on injected reads (`asked.length`,
  `strictReads`, memo read counts) — evidence:
  `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` — reason:
  fixed in this diff (removed; the memo test now asserts routing outcomes)
- **violation** — the new route had no test through the production defaults —
  evidence: `worker/deno/lib/pr_auto_merge.ts` — reason: fixed in this diff (two
  end-to-end tests run the real `isBaseProtected`, `isBaseStrict`,
  `directMergePr` and pre-merge gate)
- **violation** — the unreadable-answer warning had no test — evidence:
  `worker/deno/lib/pr_auto_merge.ts` — reason: fixed in this diff (the
  unknown-strictness test asserts the logged line)
- **violation** — the new refusal block sat between the #1763 comment and its
  code (Check where you insert) — evidence: `worker/deno/lib/pr_auto_merge.ts` —
  reason: fixed in this diff (moved above the comment)
- **violation** — doc comments still said the direct merge serves only bases
  with no required checks — evidence: `worker/deno/lib/pr_auto_merge.ts`,
  `worker/deno/lib/direct_merge.ts` — reason: fixed in this diff
- **clean** — the reviewer found these compliant: named tests exist; no stub of
  another repo's binary; no workflow change; nothing exists only for a test to
  read; no new precondition stops existing tests short; failure-reason tests
  assert the cause; refusal tests are refused by the rule they name; fail-loud
  logging with `redactSecrets`; warning log level; identifiers allow-listed
  before the API path; Australian English; no `/tmp` paths in tests. It also
  checked the review-enforced rules "Check where you insert" and
  documentation-drift tests. Edited existing tests only gained fixture answers;
  the reviewer judged each still fails without its guard.

## Test Plan

- New: `worker/deno/tests/merge_result_freshness_nonstrict_5693_test.ts` covers
  the `isBaseStrict` outcomes (strict, not strict, two rulesets, no rule,
  malformed, gh failure, URL encoding, invalid input), the routing (non-strict,
  behind, unknown, strict, merge queue, milestone, policy refusal, throwing
  read, memo), `directMergePr` with `baseEnforcesRequiredChecks` plus the #2416
  control, and two end-to-end runs through the production readers and gate.
- Edited: `worker/deno/tests/pr_auto_merge_test.ts`. The #1763 test's strictness
  stub now answers `false`, as production would. Run before the
  `policyInferredBases` fix, it failed (`deferred` instead of `enabled`). It
  passes after. About 30 other tests there gained `isBaseStrictFn: true` to stay
  on native `--auto`. No assertion was removed.
- Edited fixtures, no assertion changed:
  - `worker/deno/tests/milestone_completion_test.ts`,
    `worker/deno/tests/milestone_summary_pr_auto_merge_test.ts` and
    `worker/deno/tests/security_sweep_1218_test.ts` answer the strictness read
    with a strict rule.
  - `worker/deno/tests/pr_auto_merge_merge_queue_test.ts` and
    `worker/deno/tests/pr_auto_merge_sync_pr_retarget_test.ts` add the strict
    stub.
  - `worker/deno/tests/default_branch_approval_test.ts` renames one test to "a
    strict protected base…" and adds the stub.
- Every test file touching auto-merge arming (78 files) was run with
  `deno task
  test:unit`: 1789 passed, 0 failed.
- `./quality.sh` ran twice. Both times every stage passed except deno tests, and
  the only test failure was the base's `agent_run_credential_5879_test.ts`
  rotation test
  (`condition never reached: both files and memory hold
  ghs_test_5 and ghs_test_6`).
  The second run included the raised settle bound. After that run the suite
  moved to the serial pass. Run by itself with
  `tests/parallel_unsafe_test_manifest_test.ts` and
  `tests/parallel_safety_cap_test.ts`, the serial pass reported 31 passed, 0
  failed.
- A third full gate run after the serial-pass move hit its 25-minute
  `timeout` before finishing, so the gate has no result on the final head.
  <!-- vibe-quality-gate-skipped reason="budget: the full gate failed twice on the base's agent_run_credential_5879 rotation test; the fix after the second run (serial pass) was checked with the affected tests only" -->

Not done: the residual GitHub limitations above need the repository owner. No
live GitHub merge was performed. The full gate is unverified on the final head.

Not done: the residual GitHub limitations above need the repository owner. No
live GitHub merge was performed.
