## Summary

Fleet reviewers and CI repair agents now check a change against the base's
current trusted contracts. This extends the existing review and repair guidance;
it adds no new reviewer and no new gate.

- **Reviewers:** step 1 of the shared review brief
  (`prompts/pr_review_brief/prompt.md`) now tells the fleet reviewer and the
  pre-PR verifier how to check a change against the base's intent, its contract
  identifiers and invariants, and approved changes. Every finding must quote
  concrete evidence. The #5675 INTENT section (`repo_intent.ts`) says which
  verdict an independent feature or an approved change earns.
- **CI repair:** a new shared rule, `CONTRACT_TRIAGE_REPAIR_RULE`, makes the
  CI-fix prompt, merge repair mode and declined-rebase pass read the base's
  current contracts (its `INTENT.md` where it has one, the contract identifiers
  and invariants it already names, and approved changes on the base) and then
  classify a failure before they change code or tests. The classes are obsolete
  expectation, genuine production regression and infrastructure failure.
- **Standards:** a new bullet, "Consumers and displays serve the decision
  value", is in both `CODING-STANDARDS.md` and the guidelines template.
- **Base-branch fix:** `deno task check:manifests` was red on the milestone
  base. `stripComments` strips block comments before line comments, so the text
  `tests/**.bats` in `workflow_definitions_test.ts` opened a fake block comment.
  That comment ran to the #5751 `/* comment */` fixture and hid the file's
  `makeTempDir` and `Deno.Command` calls. As a result the read-only completeness
  family ran the file and failed with `NotCapable`. The fix rewords that comment
  and message.

Closes #5694.

## Spec

### Intent and Rationale

- The issue asks to extend #5675 and the existing prompts, not to add a reviewer
  or a gate. So the reviewer rule goes in the one brief both review routes
  render. The repair rule is one constant
  (`worker/deno/lib/contract_triage_rule.ts`) that every repair route imports,
  following the `DELIVERED_FIX_REPAIR_RULE` precedent from #5691.
- The rule requires concrete evidence (the base passage, identifier or owner it
  contradicts, plus the diff lines) and rules out findings about older features
  the change does not touch. This answers the issue's "no speculative findings
  or unrelated review scope".

### Essential Design Decisions

- **What makes an expectation obsolete.** Only an approved contract change does:
  one on the trusted base, or one this branch's governing issue explicitly
  authorises and the base has not changed since that issue was filed. This
  matches `DELIVERED_FIX_REPAIR_RULE` and the #5692 rule that issue text alone
  does not justify an expected-value change the base later altered.
- **Unresolved decisions use each route's existing path.** Only two approved
  contracts that genuinely contradict each other count as an unresolved
  decision. Each route keeps its existing path for it: CI-fix decides and states
  its assumption (its "No Hand-off" section), merge repair changes nothing and
  names the two colliding intents (`stepHandOff`), and a declined rebase aborts
  the merge and stops. A slow, flaky or order-dependent test stays under its own
  failure category.
- **The intent verdict rule names its exception.** A change that leaves
  INTENT.md untouched is `met` or `not applicable` for item 1. Item 2 (owner
  acceptance for a changed test expectation) is still judged on its own.
- **No contract registry.** The standards bullet names rules with identifiers
  the repository already has, and makes a deliberate contract change follow the
  target repository's own approval requirements.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@21c1d590f9b9,
  milestone/regression-contract-review-and-learning@444fbbb71a71 — since
  2026-12-01T00:55:55Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The branch merges
  that milestone head (444fbbb71a) cleanly. An earlier run deferred the issue on
  #5692; #5692 is now closed, and its PR #5696 merged and was synced into the
  milestone branch (commit f79b4bd71f).
- The fleet reviewer reads `prompts/pr_review_brief/prompt.md` itself through
  the `review-fleet-prs` skill link; the pre-PR verifier
  (`buildPrePrVerifierPrompt`) is the only code that renders it, so the test
  renders the brief there.
- Earlier attempts were blocked by the worker's pre-push `deno task test:unit`.
  The 13:50 UTC block named only `tests/throwaway_volume_isolation_test.ts` (2
  tests, 2.94 s under parallel load). That file is not in this diff and runs in
  155 ms on an idle host.

## Evidence

Backend and prompt-only change; there is no UI surface. The three repair routes
and two review routes, with the shared rule each carries:

```mermaid
flowchart LR
    R[contract_triage_rule.ts<br/>CONTRACT_TRIAGE_REPAIR_RULE] --> C[buildCiFixPrompt<br/>ci_fix/prompt.md]
    R --> M[buildGateRepairSection<br/>merge repair step 4]
    R --> B[buildRebasePassPrompt<br/>declined rebase]
    BR[pr_review_brief step 1<br/>contract reconciliation] --> F[fleet reviewer gate.ts + post.ts]
    BR --> V[pre-PR verifier]
    I[repo_intent.ts intentReview] --> F
    I --> V
```

- Issue numbers this diff adds as provenance: #5694: Make fleet reviewers and CI
  repair agents reconcile changed behaviour with current trusted contracts.
- Related existing rules checked for agreement:
  - Brief step 1 (intent outranks issue text) and step 5 (#5692 expected-value
    rule).
  - `DELIVERED_FIX_REPAIR_RULE` and the CI-fix "A test the base branch has
    outgrown" paragraph.
  - The CI-fix failure categories and "No Hand-off".
  - Merge-repair `stepHandOff` and the rebase pass's `git merge --abort`.
  - "DRY: one owner per rule", "Name the owner", "Change every copy of a twinned
    rule", and the #5692 test-change paragraph in `CODING-STANDARDS.md`.
- Twinned copies found: the new standards bullet in `CODING-STANDARDS.md` and
  `prompts/coding_guidelines/prompt.md` (a parity test compares them). The
  repair rule has one owner and needs no twin.
- I applied the new rules to this PR's own diff. The test computes no expected
  value from the rule's owner: it imports the constant only to check that each
  route renders it. I found nothing else to fix.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Use the latest trusted default intent, existing contract
  identifiers/invariants and relevant approved changes at review/repair time.
  Old issue text and PR-authored weakened guidance cannot overrule them;
  explicit approved contract changes can. Require concrete evidence of any
  alleged contradiction, no speculative findings or unrelated review scope. —
  evidence: `prompts/pr_review_brief/prompt.md` step 1,
  `worker/deno/lib/repo_intent.ts`, `worker/deno/lib/contract_triage_rule.ts`,
  `worker/deno/tests/contract_reconciliation_5694_test.ts::a green but contradictory PR is blocked on the intent checklist (Issue #5694)`
  — reviewer: partial — reason: the reviewer found the review side met but said
  the repair rule never sent the repair agent to `INTENT.md` or the existing
  identifiers and invariants. That was fixed after the review: the rule now
  opens by reading them, and the triage test pins that sentence in all three
  repair routes.
- **met** — When CI fails after sync, distinguish obsolete expectations
  (approved changed contract), genuine production regression, and infrastructure
  failure before changing code or tests. Preserve newer approved behaviour and
  independent older feature intent; use existing handoff only for actual
  unresolved decisions. — evidence: `worker/deno/lib/contract_triage_rule.ts`,
  `worker/deno/tests/contract_reconciliation_5694_test.ts::an old failing test is triaged, not reverted over the current rule (Issue #5694)`
  — reviewer: met
- **met** — Strengthen existing fleet coding standards: one canonical business
  rule/calculation, real consumers use that owner, displays serve decision
  values; deterministic independent expected values AND parity across affected
  actual production entry points. Do not require every repo to invent a new
  contract registry; use existing intent/invariants and stable identifiers where
  useful. An intentional contract change follows the target repo's approval
  requirements. — evidence: `CODING-STANDARDS.md`,
  `prompts/coding_guidelines/prompt.md`,
  `worker/deno/tests/contract_reconciliation_5694_test.ts::a duplicated calculation is caught: consumers serve the decision value (Issue #5694)`
  — reviewer: met
- **met** — Regression tests for a green but contradictory PR, an approved
  supersession, old failing test repaired without reverting current rule,
  duplicated calculation/consumer discrepancy, and independent feature not
  rejected. Verify actual prompts/routes are used, not just string presence. No
  automatic mutation/fuzzing, unrelated discovery, new AI review pass or blanket
  human approval. — evidence:
  `worker/deno/tests/contract_reconciliation_5694_test.ts` (one test per named
  scenario) — reviewer: partial — reason: the reviewer said the old-failing-test
  scenario did not pin the rule's requirement sentences. It now asserts them as
  literals in the CI-fix, merge-repair and declined-rebase prompts. It also said
  the outcome assertions reuse the #5675 checklist machinery and that the fleet
  route's brief is not rendered. I depart on those two points: the judgement
  itself belongs to the reviewer model. What the code can be tested on is
  whether each production route renders the rule and how the gate decides on a
  reply, and each scenario drives the real route (`pass`,
  `reviewForPost`/`decideOutcome`, `buildPrePrVerifierPrompt`,
  `buildCiFixPrompt`, `runMergeConflictAgent`, `buildRebasePassPrompt`) and
  asserts what it renders or decides. The fleet reviewer reads the brief file
  directly, so no other code renders it.
- **unrequested** — `docs/INTERNALS.md` sentence and the `OPTIONAL_PLACEHOLDERS`
  entry in `worker/deno/lib/prompt_manager.ts` — reviewer: unrequested — reason:
  the docs line records where the new rule is carried, and the placeholder entry
  is the #5691 plumbing every new `ci_fix` placeholder needs
- **unrequested** — the test "a non-repair merge-conflict run does not carry the
  repair triage rule (Issue #5694)" — reviewer: unrequested — reason: a negative
  control showing the repair rule is scoped to repair runs
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5694.json` —
  reviewer: unrequested — reason: the completeness check
  (`lib_sweep_coverage_test.ts`) requires every new lib module to be claimed by
  a sweep slice
- **unrequested** — the reworded comment and message in
  `worker/deno/tests/workflow_definitions_test.ts` — reviewer: unrequested —
  reason: `deno task check:manifests` (a `./quality.sh` stage) was red on the
  milestone base, and this branch's gate cannot pass without the fix. The
  assertion itself is unchanged.
- **unrequested** — the slow, flaky or order-dependent carve-out in
  `CONTRACT_TRIAGE_REPAIR_RULE` — reviewer: unrequested — reason: without it a
  flaky test would be forced into one of the three contract classes, most likely
  "infrastructure". The carve-out keeps it out of the contract question and
  sends a CI-fix run to that prompt's existing failure category.
- **unrequested** — the brief's blocking finding for a consumer, display or
  report that computes a business rule itself — reviewer: unrequested — reason:
  this is how the review applies criterion 3's "real consumers use that owner,
  displays serve decision values" to a PR, and criterion 4's
  duplicated-calculation scenario tests it

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Never let a unit test inherit the host's state: the merge
  helper passed a fixed `/tmp/nonexistent-5694` work directory that
  `runMergeConflictAgent` reads — evidence:
  `worker/deno/tests/contract_reconciliation_5694_test.ts:213` — reason: fixed
  in this diff (the helper now creates and removes its own `Deno.makeTempDir`
  directory)
- **clean** — the twinned standards bullet is identical in `CODING-STANDARDS.md`
  and `prompts/coding_guidelines/prompt.md`, with a section-scoped parity test.
  "Check the existing rules before you add one" and "Every restatement of a rule
  gives the same answer" are met: each per-route ending of the triage rule
  matches the route's existing text (CI-fix "No Hand-off", merge `stepHandOff`,
  rebase `git merge --abort`). Documentation-drift tests (review-enforced) run
  over prompts rendered by production builders. "Dummy tests and 'how' tests are
  refused" (review-enforced) is met. The negative control pairs with the
  presence check. No named test is absent. No workflow change. Docs follow the
  code (`docs/INTERNALS.md`, `SKILL.md`). Australian English. Parallel safety.
  Lib-sweep registration. The edited `workflow_definitions_test.ts` keeps its
  matcher and expected value, so it still goes red without its guard. Optional
  notes acted on: the stale "Steps 4 and 5" comments in
  `worker/deno/lib/prompt_builder.ts` and
  `worker/deno/tests/milestone_gate_repair_prompt_test.ts` now say steps 6
  and 7.

## Test Plan

- Added `worker/deno/tests/contract_reconciliation_5694_test.ts`: five tests,
  one per named scenario, plus a negative control. The old-failing-test scenario
  asserts the rule's requirement sentences as literals in each of the three
  repair prompts: read the base's contracts, the three classes, never revert the
  current rule, never delete an older feature's test.
- Edited existing tests:
  - `worker/deno/tests/workflow_definitions_test.ts`: a comment and an assertion
    message only. The regex `/tests\/\*\*\.bats/` and expected `false` are
    unchanged, so "validate-scripts.yml has no dead Bats stages (Issue #2249)"
    protects exactly what it did. No assertion was removed.
  - `worker/deno/tests/milestone_gate_repair_prompt_test.ts`: a comment only.
- Red run (earlier attempt on this branch): with `contract_triage_rule.ts`
  removed, the file fails type-checking (`TS2307`). With the rule stubbed and
  the other production changes reverted, 5 of 6 tests fail, and only the absence
  control passes.
- `deno task check:manifests` failed on the merged base before the
  `workflow_definitions_test.ts` fix, with
  `NotCapable: Requires write access to <TMP>` in the #5751 test. After the fix
  it passed: 851 passed, 0 failed. A probe confirmed that `HEAVY_RE` now matches
  the file's comment-stripped source.
- Final head:
  `deno test -A tests/contract_reconciliation_5694_test.ts tests/milestone_gate_repair_prompt_test.ts tests/ci_fix_prompt_v4_test.ts tests/clean_merge_delivered_fix_5691_test.ts tests/lib_sweep_coverage_test.ts`
  passed: 87 passed, 0 failed. `deno task test:unit` over the related suites
  passed earlier this run: `repo_intent_5675`, `pr_review_brief_shared_3395`,
  `coding_guidelines_twin_drift`, `throwaway_volume_isolation` and the files
  above.
- `./quality.sh` on commit `15afc7d1c` passed (exit 0, "Result: PASSED (with
  skipped checks)"). The parallel Deno pass took 11m32s and the serial pass
  4m06s. Completeness checks, gitleaks (range `21c1d590f9b9..HEAD`), semgrep,
  markdownlint and mermaid all passed. Two stages were skipped for environment
  reasons: config integration (no `.config.json`) and checkov (not installed).
  An earlier gate run this session reported a gitleaks `private-key` hit in
  commit `1a351bf4`. That commit is outside the range and is an ancestor of the
  base. Re-running the same scan directly found no leaks, and this final run
  passed.

Not checked: none.
