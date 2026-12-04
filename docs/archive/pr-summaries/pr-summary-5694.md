## Summary

Fleet reviewers and CI repair agents now check a change against the base's current trusted contracts. This extends the existing review and repair guidance; it adds no new reviewer and no new gate.

- **Reviewers:** step 1 of the shared review brief (`prompts/pr_review_brief/prompt.md`) now tells the fleet reviewer and the pre-PR verifier how to check a change against the base's intent, its contract identifiers and invariants, and approved changes. Every finding must quote concrete evidence. The #5675 INTENT section (`repo_intent.ts`) says which verdict an independent feature or an approved change earns.
- **CI repair:** a new shared rule, `CONTRACT_TRIAGE_REPAIR_RULE`, makes the CI-fix prompt, merge repair mode and declined-rebase pass classify a failure before they change code or tests. The classes are obsolete expectation, genuine production regression and infrastructure failure.
- **Standards:** a new bullet, "Consumers and displays serve the decision value", is in both `CODING-STANDARDS.md` and the guidelines template.

Closes #5694.

## Spec

### Intent and Rationale

- The issue asks to extend #5675 and the existing prompts, not to add a reviewer or a gate. So the reviewer rule goes in the one brief both review routes render. The repair rule is one constant (`worker/deno/lib/contract_triage_rule.ts`) that every repair route imports, following the `DELIVERED_FIX_REPAIR_RULE` precedent from #5691.
- The rule requires concrete evidence (the base passage, identifier or owner it contradicts, plus the diff lines) and rules out findings about older features the change does not touch. This answers the issue's "no speculative findings or unrelated review scope".

### Essential Design Decisions

- **What makes an expectation obsolete.** Only an approved contract change does: one on the trusted base, or one this branch's governing issue explicitly authorises and the base has not changed since that issue was filed. This matches `DELIVERED_FIX_REPAIR_RULE` and the #5692 rule that issue text alone does not justify an expected-value change the base later altered.
- **Unresolved decisions use each route's existing path.** Only two approved contracts that genuinely contradict each other count as an unresolved decision. Each route keeps its existing path for it: CI-fix decides and states its assumption (its "No Hand-off" section), merge repair changes nothing and names the two colliding intents (`stepHandOff`), and a declined rebase aborts the merge and stops. A slow, flaky or order-dependent test stays under its own failure category.
- **The intent verdict rule names its exception.** A change that leaves INTENT.md untouched is `met` or `not applicable` for item 1. Item 2 (owner acceptance for a changed test expectation) is still judged on its own.
- **No contract registry.** The standards bullet names rules with identifiers the repository already has, and makes a deliberate contract change follow the target repository's own approval requirements.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@21c1d590f9b9, milestone/regression-contract-review-and-learning@444fbbb71a71 — since 2026-12-01T00:55:55Z (issue opened) — 0 overlapping, 0 cited by an owner, 0 delivered by this issue. Classification: **actionable**. The branch merges that milestone head (444fbbb71a) cleanly. An earlier run deferred the issue on #5692; #5692 is now closed, and its PR #5696 merged and was synced into the milestone branch (commit f79b4bd71f).
- The defined `spec-reviewer` and `standards-reviewer` agents failed with HTTP 429 (`You've reached your Fable limit`). Both reviews were re-run as general-purpose sub-agents with the same brief and inputs.

## Evidence

Backend and prompt-only change; there is no UI surface. The three repair routes and two review routes, with the shared rule each carries:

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

- Issue numbers this diff adds as provenance: #5694: Make fleet reviewers and CI repair agents reconcile changed behaviour with current trusted contracts.
- Related existing rules checked for agreement:
  - Brief step 1 (intent outranks issue text) and step 5 (#5692 expected-value rule).
  - `DELIVERED_FIX_REPAIR_RULE` and the CI-fix "A test the base branch has outgrown" paragraph.
  - The CI-fix failure categories and "No Hand-off".
  - Merge-repair `stepHandOff` and the rebase pass's `git merge --abort`.
  - "DRY: one owner per rule", "Name the owner", "Change every copy of a twinned rule", and the #5692 test-change paragraph in `CODING-STANDARDS.md`.
- Twinned copies found: the new standards bullet in `CODING-STANDARDS.md` and `prompts/coding_guidelines/prompt.md` (a parity test compares them). The repair rule has one owner and needs no twin.
- I applied the new rules to this PR's own diff. The test computes no expected value from the rule's owner: it imports the constant only to check that each route renders it. I found nothing else to fix.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Use the latest trusted default intent, existing contract identifiers/invariants and relevant approved changes at review/repair time. Old issue text and PR-authored weakened guidance cannot overrule them; explicit approved contract changes can. Require concrete evidence of any alleged contradiction, no speculative findings or unrelated review scope. — evidence: `prompts/pr_review_brief/prompt.md` step 1, `worker/deno/lib/repo_intent.ts`, `worker/deno/tests/contract_reconciliation_5694_test.ts::a green but contradictory PR is blocked on the intent checklist (Issue #5694)` — reviewer: met
- **met** — When CI fails after sync, distinguish obsolete expectations (approved changed contract), genuine production regression, and infrastructure failure before changing code or tests. Preserve newer approved behaviour and independent older feature intent; use existing handoff only for actual unresolved decisions. — evidence: `worker/deno/lib/contract_triage_rule.ts`, `worker/deno/tests/contract_reconciliation_5694_test.ts::an old failing test is triaged, not reverted over the current rule (Issue #5694)` — reviewer: met
- **met** — Strengthen existing fleet coding standards: one canonical business rule/calculation, real consumers use that owner, displays serve decision values; deterministic independent expected values AND parity across affected actual production entry points. Do not require every repo to invent a new contract registry; use existing intent/invariants and stable identifiers where useful. An intentional contract change follows the target repo's approval requirements. — evidence: `CODING-STANDARDS.md`, `prompts/coding_guidelines/prompt.md`, `worker/deno/tests/contract_reconciliation_5694_test.ts::a duplicated calculation is caught: consumers serve the decision value (Issue #5694)` — reviewer: met
- **met** — Regression tests for a green but contradictory PR, an approved supersession, old failing test repaired without reverting current rule, duplicated calculation/consumer discrepancy, and independent feature not rejected. Verify actual prompts/routes are used, not just string presence. No automatic mutation/fuzzing, unrelated discovery, new AI review pass or blanket human approval. — evidence: `worker/deno/tests/contract_reconciliation_5694_test.ts` (one test per named scenario) — reviewer: partial — reason: the reviewer noted that the `decideOutcome` assertions also pass on the base. I depart because the judgement itself is the reviewer model's, so the deterministic part is whether each production route renders the rule. Each scenario drives the real route (gate `pass`, `reviewForPost`/`decideOutcome`, `buildPrePrVerifierPrompt`, `buildCiFixPrompt`, `runMergeConflictAgent` repair mode, `buildRebasePassPrompt`, `buildCodingGuidelines`) and asserts what that route renders or decides. With the rule stubbed and the other changes reverted, 5 of the 6 tests fail.
- **unrequested** — `docs/INTERNALS.md` sentence and the `OPTIONAL_PLACEHOLDERS` entry in `worker/deno/lib/prompt_manager.ts` — reviewer: unrequested — reason: the docs line records where the new rule is carried, and the placeholder entry is the #5691 plumbing every new `ci_fix` placeholder needs
- **unrequested** — the test "a non-repair merge-conflict run does not carry the repair triage rule (Issue #5694)" — reviewer: unrequested — reason: a negative control showing the repair rule is scoped to repair runs
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5694.json` — reviewer: unrequested — reason: the completeness check (`lib_sweep_coverage_test.ts`) requires every new lib module to be claimed by a sweep slice

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the triage rule gave a branch-authorised contract change no class, forced a flaky test into "infrastructure", and did not name each route's path — evidence: `worker/deno/lib/contract_triage_rule.ts:8` — reason: fixed in this diff (the rule now names authorised changes, excludes slow, flaky and order-dependent tests, and names each route's path)
- **violation** — the "never `missing`" sentence did not name item 2's owner-acceptance exception — evidence: `worker/deno/lib/repo_intent.ts:78` — reason: fixed in this diff
- **violation** — the test had its own whitespace-collapsing helper instead of the shared one — evidence: `worker/deno/tests/contract_reconciliation_5694_test.ts:35` — reason: fixed in this diff (now uses `flatWholeFile`)
- **violation** — the twinned-bullet check scanned whole files instead of using section scoping — evidence: `worker/deno/tests/contract_reconciliation_5694_test.ts:333` — reason: fixed in this diff (now uses `section`, `excerpt` and `splitSection`)
- **clean** — Australian English; the twin pair changed together with a parity test; one owner for the triage rule, imported by all three routes; optional placeholder registered; the `docs/INTERNALS.md` claim matches the wiring; `SKILL.md` links the brief rather than copying it; tests drive production builders with fakes only at the `gh` and agent boundaries; no dummy or "how" tests; temporary directory cleaned up

## Test Plan

- Added `worker/deno/tests/contract_reconciliation_5694_test.ts` (6 tests, one per named scenario, plus a negative control). No existing test was edited.
- Red run: with `contract_triage_rule.ts` removed, the file fails type-checking (`TS2307`). With the rule stubbed and the other production changes reverted, 5 of 6 fail. Only the absence control passes, as expected.
- Final head: `deno test -A tests/contract_reconciliation_5694_test.ts tests/lib_sweep_coverage_test.ts tests/repo_intent_5675_test.ts tests/pr_review_brief_shared_3395_test.ts tests/coding_guidelines_twin_drift_test.ts` passed: 70 passed, 0 failed.
- Executors also ran these, all green:
  - `ci_fix_prompt_v4_test.ts`, `clean_merge_delivered_fix_5691_test.ts`, `milestone_gate_repair_prompt_test.ts`
  - `review_fleet_prs_intent_5675_test.ts`, `pre_pr_verifier_intent_5675_test.ts`, `pre_pr_verifier_test_protection_5692_test.ts`
  - the `coding_guidelines_*` twin and layer tests
- `deno task check:manifests` failed first, because `contract_triage_rule.ts` had no sweep slice. I added `top-up-5694.json`, and the completeness checks then passed inside `./quality.sh`.
- `deno task test:unit` (the pre-push gate that blocked an earlier attempt) on the merged head: the parallel pass ran 37989 tests with 0 failed (22m19s), and `deno task test:unit --serial-only` ran 958 tests with 0 failed (5m02s), with slow-test budget notes only. The earlier block named two growth tests this diff does not touch (`worker/deno/tests/dummy_test_scan_growth_5236_test.ts`, `worker/deno/tests/agent_transcript_growth_3826_test.ts`). Both passed when re-run, so the earlier failure was host load, and no code change was made for it.
- `./quality.sh` was run twice. On the final head every static stage passed: completeness checks, mermaid, markdownlint, semgrep, gitleaks, the release-tag ruleset and the chokepoint audits. The run stopped at my 1500 s cap before the full test-suite stage reported a result, so that stage's result is unknown.

<!-- vibe-quality-gate-skipped reason="./quality.sh full test-suite stage did not finish within a 1500 s cap; every earlier stage passed on the final head; the worker re-runs the gate before the PR is raised" -->

Not checked: the full test suite inside `./quality.sh`, which did not complete within the cap.
