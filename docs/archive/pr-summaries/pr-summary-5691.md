## Summary

This PR adds the delivered-fix repair rule to the CI-fix prompt and widens the
rule so it covers a failing test that the base branch has outgrown. The
delivered-fix guard from #5722 runs only around a merge of the base. A CI-fix
run on a branch already level with its base meets no guard. Before this change,
its prompt said nothing about delivered fixes, so the agent was free to make a
stale test green by reverting the base's fix.

The changes:

- `DELIVERED_FIX_REPAIR_RULE` (`worker/deno/lib/delivered_fix_guard.ts`) is
  still the rule's only owner. It now applies to stale expectations contradicted
  by the current trusted base, even after that base has been merged.
- `buildCiFixPrompt` (`worker/deno/lib/prompt_builder.ts`) substitutes the rule
  into the new `{{DELIVERED_FIX_REPAIR_RULE}}` slot of
  `prompts/ci_fix/prompt.md`.
- That paragraph instructs the agent to read current trusted base files and relevant history even when the compare is empty; the worker checkout is shallow.

The gate-repair section and the declined-rebase pass already carry the constant,
so they get the wider wording too.

The branch also adds `worker/deno/tests/delivered_fix_parity_5691_test.ts`.
Before it, the revalidation step of `withDeliveredFixGuard` was tested only with
stub gates. In the new tests the revalidation gate is a real parity check: it
imports the merged tree's own `src/caps.ts` and `src/replay.ts` and requires
`REPLAY_BUDGET` to equal the delivered `SAFETY_CAP` of 2,200. Two smaller fixes
came from the standards review:

- the CI-fix prompt now reads current base files and history rather than relying
  on an API comparison that can be empty after synchronization;
- the doc comment on `DELIVERED_FIX_REPAIR_RULE` now names the merge-time repair
  round, which gets the rule through `describeDeliveredFixFindings`.

The other gaps the earlier review recorded remain open, so this is Part of
#5691.

## Spec

### Intent and Rationale

- The issue asks that "stale tests are reconciled to current approved intent
  rather than reverting current code to make old tests green" across "sync/CI
  repair". The guard covers sync and merge repair. A CI-fix on a level branch
  has nothing for a merge-time guard to compare, so the only lever on that path
  is the repair prompt.
- Substituting the constant, rather than restating its text in the template,
  keeps one owner for the rule (DRY), so all three prompts give the same answer.

### Essential Design Decisions

- CI repair compares against the current trusted base and delivered-fix history even when the base is already merged. An explicitly authorised new contract change still requires independent review. This is prompt guidance, not an additional deterministic CI-repair gate.
- `DELIVERED_FIX_REPAIR_RULE` is registered as an optional `ci_fix` placeholder
  (`worker/deno/lib/prompt_manager.ts`), so an operator's override template
  written before this change is still valid.
- The prompt points the agent at the GitHub compare API, not `git merge-base`,
  because the worker's checkout is `--depth=1`.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@c126bcd1d435 — since
  2026-12-01T00:54:59Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. #5722 (the guard and
  its merge seams) is already merged as part of this issue, and this branch
  builds on it.
- The first launch of both reviewer sub-agents failed with an HTTP 429 rate
  limit on their default model. They were re-dispatched with the model set
  explicitly, and the verdicts below come from those runs.

## Evidence

This change is backend and prompt only; no UI file is touched.

```mermaid
flowchart LR
    R["DELIVERED_FIX_REPAIR_RULE<br/>(delivered_fix_guard.ts)"] --> G["gate-repair section<br/>(milestone sync)"]
    R --> B["declined-rebase pass"]
    R --> C["CI-fix prompt<br/>{{DELIVERED_FIX_REPAIR_RULE}}"]
    C --> A["stale test updated to the<br/>base's delivered behaviour"]
```

Issue numbers the diff cites: #5691: Protect delivered fixes from semantic
regressions in older PRs and milestone rollups.

## Test Plan

- **New test:**
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691)`.
  It builds the real CI-fix prompt from `prompts/` and asserts three things:
  - the rendered prompt carries the widened clause;
  - it carries the never-revert rule and the compare-API instruction;
  - no `{{DELIVERED_FIX_REPAIR_RULE}}` placeholder is left.
- **Red without the change:** against the base production code the file gave 11
  passed and 1 failed (the new test, on the missing clause). After the change it
  gave 12 passed and 0 failed.
- **New tests:** `worker/deno/tests/delivered_fix_parity_5691_test.ts` has two
  temp-Git tests. Their revalidation gate imports the merged tree's modules and
  checks replay parity.
- **Mutation check:** making the revalidation branch of `withDeliveredFixGuard`
  unreachable turned both parity tests red. The guard was restored afterwards.
- **Existing tests:** none was edited. The widened constant keeps the phrase
  that `worker/deno/tests/milestone_gate_repair_prompt_test.ts` pins.
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts` imports the live
  constant.
- **Targeted run, earlier head:**
  `deno task test:unit tests/ci_fix_prompt_v4_test.ts tests/clean_merge_delivered_fix_5691_test.ts tests/milestone_gate_repair_prompt_test.ts tests/prompt_placeholder_substitution_test.ts tests/prompt_verbosity_injection_test.ts`
  gave 77 passed and 0 failed.
- **Targeted run, this head:**
  `deno task test:unit tests/delivered_fix_parity_5691_test.ts tests/ci_fix_prompt_v4_test.ts tests/delivered_fix_guard_5691_test.ts tests/milestone_gate_repair_prompt_test.ts tests/prompt_placeholder_substitution_test.ts tests/prompt_verbosity_injection_test.ts`
  gave 107 passed and 0 failed.
- **Full gate:** `./quality.sh < /dev/null` on the earlier code head passed
  (`Result: PASSED (with skipped checks)`; config integration and checkov were
  skipped).
- **Not checked:**
  - no live CI-fix run;
  - whether an agent follows the prompt rule (nothing enforces it
    deterministically);
  - the open gaps listed under Acceptance Criteria.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered sinc — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an independent branch is clear with no overlaps`
  — reviewer: partial — reason: The guard only runs when a branch syncs or
  merges. Nothing runs when a fix lands on the default branch to find and
  revalidate the affected PRs, milestone branches and active issues.
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an approved replacement on the base supersedes the earlier fix; worker/deno/tests/delivered_fix_guard_5691_test.ts::a priority subject and a later author date do not authorise restoring a delivered fix; worker/deno/lib/delivered_fix_guard.ts (DELIV`
  — reviewer: met
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green. — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691); worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`
  — reviewer: partial — reason: Only the prompt rule protects CI-fix repair,
  with no guard on what gets pushed, and the GitHub-side update-branch refresh
  is unguarded.
- **partial** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  cl — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts::a repair that clears the guard but breaks replay parity is failed by the real revalidation (Issue #5691); worker/deno/tests/delivered_fix_parity_5691_test.ts::a repair that reads the delivered cap passes the real revalidation (Issue #5691); worker`
  — reviewer: partial — reason: A real check now revalidates parity, but the
  test passes the hand-written repair straight to withDeliveredFixGuard instead
  of running it through the sync repair loop or a rollup, and the #5722 text
  guard catches the clean-merge fixture, not an existing contract test.
- **partial** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a branch that does not overlap a delivered fix is never revalidated`
  — reviewer: partial — reason: An unverified result still holds work without
  recording a finding, and mergeBaseIntoBranch evidence reaches the log and the
  error but not the PR.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Dummy tests and "how" tests are refused: both parity tests
  asserted the injected revalidation gate's call count
  (assertEquals(parity.calls(), 1)) — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts:38` — reason: fixed in
  this diff (commit 8e9644c34): the call counter and both call-count assertions
  are gone. The failing test proves the revalidation ran from its verdict
  (status failed, the parity detail, and 'REPLAY_BUDGET 2000 != SAFETY_CAP
  2200'), and the passing test asserts that a correct repair is accept
- **violation** — Quality gates: the new parity test file failed deno check
  under noUncheckedIndexedAccess (RECONCILED_REPLAY_TEST was possibly
  undefined), so its tests could not run — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts:59` — reason: fixed in
  this diff (commit 8e9644c34): the fixture is now looked up through
  requireFixture, which throws if the file is missing. deno check, deno lint and
  both tests pass
- **violation** — Commit Messages: the worker's automatic formatter commit
  17ba47c60 ("style: apply repository formatters") cites no issue. The subject
  comes from the unchanged FORMATTER_COMMIT_MESSAGE constant, and the commit is
  already on the remote branch, so rewording it would need a force push —
  evidence: `worker/deno/lib/repo_formatters.ts:67` — reason: pre-existing,
  filed #5759
- **violation** — Avoid over-engineering: the parity test retyped the fixture's
  reconciled replay test and feature text — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts:62` — reason: fixed in
  this diff
- **violation** — Prose about the PR's own change: the doc comment on
  DELIVERED_FIX_REPAIR_RULE left out the merge-time repair round — evidence:
  `worker/deno/lib/delivered_fix_guard.ts:62` — reason: fixed in this diff
- **violation** — Write precise instructions: the CI-fix prompt pointed at a
  patch that its gh api compare call did not return — evidence:
  `prompts/ci_fix/prompt.md:104` — reason: fixed in this diff
- **clean** — Checked and compliant: Australian English; DRY (the CI-fix prompt
  substitutes the one DELIVERED_FIX_REPAIR_RULE constant); registration of the
  optional ci_fix placeholder; tests are Deno-only, build a real temporary Git
  repository per test and call the real withDeliveredFixGuard entry point; tests
  a

## Review follow-up

The repair rule now covers already-synchronised PRs. The prompt directs comparison
with current base files and delivered-fix history, not just post-merge-base
changes. Added a real temporary-Git fixture with an empty base comparison, stale replay
expectation and current base test, and checked the rendered repair instructions.
This is guidance, not proof that an arbitrary agent follows it; no deterministic
CI-repair enforcement is claimed. Full CI has not been independently rerun here.

## CI repair follow-up

Quality shard 2 failed the existing milestone repair prompt contract: the
shared wording had lost the explicit statement that a later change supersedes
a delivered fix only once approved onto the base branch. Restored that clause
without removing the new explicit authorisation and independent review rule;
the CI-fix prompt regression now checks both requirements too. The existing
milestone assertion is unchanged. Fresh CI is required.
