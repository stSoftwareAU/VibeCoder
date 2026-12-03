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
  work continues. — evidence: `worker/deno/lib/delivered_fix_guard.ts` —
  reviewer: partial — reason: no scan runs when a fix lands. Active issues are
  never identified, and an affected branch is checked only at its next merge of
  the base. This diff does not change that.
- **partial** — Compare against current trusted default behaviour and tests;
  preserve delivered fix unless a later explicitly authorised contract change
  supersedes it. Neither priority nor chronology alone authorises override. Cite
  concrete evidence, use existing sync, review, repair and hold paths; no new
  blanket approval gate. — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691)`
  — reviewer: partial — reason: on the CI-fix path the rule is a prompt
  instruction only. Nothing compares the agent's push against the base's tests,
  and the guard's own comparison is still textual and value-based.
- **partial** — Cover feature PRs, milestone child work, sync/CI repair,
  conflict resolution and final rollups including clean Git merges. Ensure stale
  tests are reconciled to current approved intent rather than reverting current
  code to make old tests green. — evidence: `prompts/ci_fix/prompt.md`,
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - a test the base branch has outgrown is reconciled to the delivered fix, never by reverting it (Issue #5691)`
  — reviewer: partial — reason: the CI-fix prompt now carries the rule, but no
  guard re-checks what the CI-fix agent pushes. `mergeBaseIntoBranch` undoes the
  merge rather than reconciling the stale tests, and the GitHub-side
  `update-branch` refresh merges the base unguarded.
- **partial** — Deterministic temporary-Git fixture: old milestone introduces a
  replay consumer/tests with old budget 30,840; default changes approved safety
  cap to 2,200; sync yields stale expectations. Assert repair/rollup retains the
  cap, revalidates parity and preserves independent feature. Second fixture: a
  clean merge silently restores obsolete behaviour via another file and is
  detected by the existing contract test/review mechanism. Also cover
  non-overlap and explicitly approved replacement. — evidence:
  `worker/deno/tests/delivered_fix_guard_5691_test.ts`,
  `worker/deno/tests/milestone_sync_delivered_fix_5691_test.ts` — reviewer:
  partial — reason: this diff adds no fixture. Parity revalidation is still
  asserted only against stub gates, and the second fixture is caught by the
  #5722 guard, not by an existing contract test. An approved replacement is
  tested only once it is on the base.
- **partial** — No full CI on every sync-back, no rebase/force push, no blanket
  rejection based on file overlap. Run existing required combined-result checks
  before delivery; record concrete evidence for any blocking finding. Use TDD
  and keep public issue/log evidence anonymised. — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts` — reviewer: partial — reason:
  this diff adds no CI run, push or overlap rejection, and the new test went red
  before the change. A coincidental value match can still hold unrelated work,
  an `unverified` result holds work without a finding, and the evidence from
  `mergeBaseIntoBranch` reaches the log and error but not the PR.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — PR Summary and Evidence, and A Code Change Owes a Docs Change:
  the base copy of this summary said "The CI-fix prompt does not carry the
  repair rule", which this diff makes false — evidence:
  `docs/archive/pr-summaries/pr-summary-5691.md:158` — reason: fixed in this
  diff (the summary is replaced for this head).
- **clean** — Checked and compliant:
  - Dummy and "how" tests (the new test builds the real prompt and asserts what
    it renders).
  - Check where you insert (the INTERNALS paragraph and the doc comment).
  - Every restatement of a rule gives the same answer. The constant, the
    INTERNALS paragraph, the CI-fix line and gate-repair step 3 agree.
  - Existing CI-fix prompt rules checked: "fix the source or test data" and "Fix
    the general case" are compatible.
  - DRY with one owner; no shallow-history assumption; no named-but-absent test;
    no `/tmp` or host state in tests; Australian English.
  - Optional notes not chased: the test retypes phrases instead of importing the
    constant; the prompt shows `<owner>/<repo>` rather than rendering the repo
    name; no test covers an override template that omits the optional slot.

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
- **Existing tests:** none was edited. The widened constant keeps the phrase
  that `worker/deno/tests/milestone_gate_repair_prompt_test.ts` pins.
  `worker/deno/tests/clean_merge_delivered_fix_5691_test.ts` imports the live
  constant.
- **Targeted run:**
  `deno task test:unit tests/ci_fix_prompt_v4_test.ts tests/clean_merge_delivered_fix_5691_test.ts tests/milestone_gate_repair_prompt_test.ts tests/prompt_placeholder_substitution_test.ts tests/prompt_verbosity_injection_test.ts`
  gave 77 passed and 0 failed.
- **Full gate:** `./quality.sh < /dev/null` on the code head passed
  (`Result: PASSED (with skipped checks)`; config integration and checkov were
  skipped).
- **Not checked:**
  - no live CI-fix run;
  - whether an agent follows the prompt rule (nothing enforces it
    deterministically);
  - the open gaps listed under Acceptance Criteria.
