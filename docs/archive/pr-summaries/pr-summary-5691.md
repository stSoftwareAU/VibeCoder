## Summary

This PR adds the delivered-fix repair rule to the CI-fix prompt and widens the
rule so it covers a failing test that the base branch has outgrown. The
delivered-fix guard from #5722 runs only around a merge of the base. A CI-fix
run on a branch already level with its base meets no guard. Before this change,
its prompt said nothing about delivered fixes, so the agent was free to make a
stale test green by reverting the base's fix.

The changes:

- `DELIVERED_FIX_REPAIR_RULE` (`worker/deno/lib/delivered_fix_guard.ts`) is
  still the rule's only owner. It now also applies when "a failing test expects
  a value or behaviour the base branch changed after this branch's merge base
  with it".
- `buildCiFixPrompt` (`worker/deno/lib/prompt_builder.ts`) substitutes the rule
  into the new `{{DELIVERED_FIX_REPAIR_RULE}}` slot of
  `prompts/ci_fix/prompt.md`.
- That slot's paragraph tells the agent to read the base's changes since the
  merge base through `gh api …/compare/<pr-head-sha>...<base-branch>`, because
  the worker's checkout is shallow.

The gate-repair section and the declined-rebase pass already carry the constant,
so they get the wider wording too.

The branch also adds `worker/deno/tests/delivered_fix_parity_5691_test.ts`.
Before it, the revalidation step of `withDeliveredFixGuard` was tested only with
stub gates. In the new tests the revalidation gate is a real parity check: it
imports the merged tree's own `src/caps.ts` and `src/replay.ts` and requires
`REPLAY_BUDGET` to equal the delivered `SAFETY_CAP` of 2,200. Two smaller fixes
came from the standards review:

- the CI-fix prompt's `gh api …/compare` command now asks for each file's patch
  (`--jq '.files[] | {filename, patch}'`), where before it listed only file
  names and pointed at a patch the call did not return;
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

- The new clause applies only when the **base** changed the value after the
  branch's merge base. A PR's own deliberate change to a value the base never
  touched is unaffected.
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

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — On default-branch delivery of a behaviour fix (especially
  top-priority), cheaply identify affected in-flight PRs, milestone branches and
  active issues by relevant contract/changed tests/dependency/code overlap;
  revalidate only those affected before continuing or merging. Include fixes
  delivered since branch/issue review even if labels have changed. Independent
  work continues. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an independent branch is clear with no overlaps`
  — reviewer: partial — reason: the guard runs only when a branch syncs or
  merges. Nothing runs when a fix lands on the default branch to find and
  revalidate affected PRs, milestone branches and active issues.
- **met** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::an approved replacement on the base supersedes the earlier fix`,
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a priority subject and a later author date do not authorise restoring a delivered fix`
  — reviewer: met
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green. — evidence:
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts`,
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691)`
  — reviewer: partial — reason: CI-fix repair is protected only by the prompt
  rule, with no guard on what is pushed, and the GitHub-side `update-branch`
  refresh is unguarded.
- **partial** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement. — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts::a repair that clears the guard but breaks replay parity is failed by the real revalidation (Issue #5691)`,
  `worker/deno/tests/delivered_fix_parity_5691_test.ts::a repair that reads the delivered cap passes the real revalidation (Issue #5691)`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts`,
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts` — reviewer: partial
  — reason: parity is now revalidated by a real check, but the hand-written
  repair is passed straight to `withDeliveredFixGuard`, not run through the sync
  repair loop or a rollup. The clean-merge fixture is caught by the #5722
  textual guard, not by an existing contract test.
- **partial** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts::a branch that does not overlap a delivered fix is never revalidated`
  — reviewer: partial — reason: at review time the new parity test file was not
  yet committed. The earlier gaps are still open: an `unverified` result holds
  work without a finding, and `mergeBaseIntoBranch` evidence reaches the log and
  the error but not the PR.

Note on the criterion-4 reason: the sync repair loop's gate at
`worker/deno/lib/git_pull.ts:953` is `resolutionGate` itself. That is the gate
the first round uses as its revalidation, so every repair round already runs the
full check. Only the wiring of the fixture through that loop is untested.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Avoid over-engineering: the new test retyped the fixture's
  reconciled replay test and feature text — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` — reason: fixed in this
  diff (it now reuses `GOOD_REPLAY_FILES` from the fixture).
- **violation** — A test must be able to fail: the "keeps the cap / keeps its
  feature" assertions only re-read what the fixture wrote — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` — reason: fixed in this
  diff (removed).
- **violation** — A test earns its maintenance cost: two tests repeated existing
  non-overlap and stale-merge coverage — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` — reason: fixed in this
  diff (removed).
- **violation** — "How" tests: the passing-parity test tells revalidation from
  no revalidation only by the gate's call count — evidence:
  `worker/deno/tests/delivered_fix_parity_5691_test.ts` — reason: not changed. A
  passing revalidation returns the gate's own verdict by design, so the count is
  the only observable sign the real parity check ran. The failing-parity test
  asserts the outcome.
- **violation** — Prose about the PR's own change (closed list): the doc comment
  left out the merge-time repair round — evidence:
  `worker/deno/lib/delivered_fix_guard.ts:62` — reason: fixed in this diff.
- **violation** — Write precise instructions: the CI-fix prompt pointed at a
  patch its `gh api` call did not return — evidence:
  `prompts/ci_fix/prompt.md:104` — reason: fixed in this diff.
- **violation** — Commit Messages: commit `17ba47c60` ("style: apply repository
  formatters") cites no issue — evidence: `git log` — reason: not fixed; a
  reword would need a history rewrite and force push.
- **violation** — PR Summary and Evidence: the summary said no fixture was added
  and that parity was tested only against stub gates — evidence:
  `docs/archive/pr-summaries/pr-summary-5691.md` — reason: fixed in this diff.
- **clean** — Checked and compliant:
  - Australian English.
  - DRY: the prompt substitutes the live constant, which has one owner.
  - The optional-placeholder registration.
  - Deno-only tests, with real Git built per test in `makeTempDir`, behind the
    host-config shield, and no shallow-history assumption.
  - The real production entry point (`withDeliveredFixGuard`) is tested.
  - Issue citations.
  - No existing test was edited.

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
