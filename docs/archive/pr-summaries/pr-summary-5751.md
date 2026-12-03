## Summary

Minimum release age is now stated everywhere as a version-selection rule. The
CI-fix prompt no longer adopts a release inside the window to clear an advisory
(the `--minimum-dependency-age=0` path from #1847/#4471 is gone). It takes the
newest release outside the repository's configured window. When every fixed
release is still too young, it makes no change and replies with the earliest
eligibility. The guidelines, reviewer brief, best-practices audit,
`SECURITY.md`, the triage runbook, `CODING-STANDARDS.md` and the workflow docs
agree. The generated `deno-outdated` workflow no longer shortens a longer
configured age to one day. The CI-failure classifier now has a deterministic
`dependency-age` category (a `vibe-dependency-age:` line or pnpm's
`ERR_PNPM_NO_MATURE_MATCHING_VERSION`). Independent security and test failures retain their normal routing. A dated
age-only failure stands down before eligibility and requests fresh CI once
due; an undated failure is diagnosed rather than held indefinitely. No CI script emits the token yet. Per-dependency incident/recheck
state and end-to-end native resolution are not built.

Part of #5751.

## Spec

### Intent and Rationale

- The owner directive (3 December 2026) treats an immature release as
  ineligible, not as something to wait for or bypass. The CI-fix prompt
  instructed the opposite for audits, so the prompt and every restatement of it
  had to change together.
- "Use configured age, not hard-coded universal 24h": the deno-outdated
  template's unconditional `--minimum-dependency-age=P1D` overrode a longer
  `deno.json` age, so the flag is now passed only where no age is configured.

### Essential Design Decisions

- In-window advisory case: the CI-fix run makes no dependency change and does
  not remove, replace or vendor the dependency only because its fix is too
  young. Removing or vendoring is the paid repair churn the issue forbids, and
  the owner comment says to track and recheck a CVE rather than block on it.
- Emergency adoption of an external in-window release needs a maintainer's
  explicit approval of the exact package and version (`SECURITY.md`, "Emergency
  dependency override"). Risk triage weighs exposure, active exploitation,
  severity, mitigations and whether an aged patch exists. No numerical deadline
  is set.
- The workflow detects a configured age with
  `grep -qs '"minimumDependencyAge"' deno.json deno.jsonc`. It does not parse
  JSONC, so a commented-out key counts as configured. That is accepted because
  the canonical config always carries the key.
- The worker still charges a CI-fix attempt for each in-window no-change reply.
  The prompt says so ("not yet: #5751 will suspend these retries"). The
  suspension mechanics are the missing part of criterion 3.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@015d6a37e8e0 — since
  2026-12-02T23:51:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The trusted owner comment on the issue keeps the authorised emergency
  exception and rules out any automatic exemption or numerical SLA.
- The Fable-tier reviewer sub-agents failed with HTTP 429 ("You've reached your
  Fable limit"); both reviews were re-run on Opus.

## Evidence

Prompt, documentation and workflow-template change; no UI file is touched.

```mermaid
flowchart TD
    A["Red dependency audit (CI-fix)"] --> B{"A fixing release outside<br/>the configured window?"}
    B -->|yes| C["Bump to the newest eligible release;<br/>every moved lockfile version eligible too"]
    B -->|no| D["No dependency change;<br/>reply: advisory, oldest fix, publish time,<br/>configured age, earliest eligibility"]
    D --> E["Emergency adoption only with a maintainer's<br/>approval of the exact package and version"]
    F["deno-outdated workflow"] --> G{"deno.json / deno.jsonc sets<br/>minimumDependencyAge?"}
    G -->|yes| H["deno outdated --update --latest"]
    G -->|no| I["... --minimum-dependency-age=P1D"]
```

Issue numbers cited as provenance:

- #5751: Enforce dependency minimum age at selection, not by stalling unrelated
  PRs
- #5717: Implement fix-aware dependency audit and deduplicated CVE issue
  lifecycle across the fleet (named here only, not in the diff)

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Canonical security rule, coding standards, injected guidelines,
  CI-fix and reviewer prompts agree; no automatic quarantine bypass or routine
  waiting for newest release. Use configured age, not hard-coded universal 24h.
  — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts::ci_fix - minimum release age is a selection rule with no automatic bypass (Issue #5751)`,
  `worker/deno/tests/dependency_age_selection_5751_test.ts`,
  `worker/deno/tests/workflow_definitions_test.ts::workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`
  — reviewer: partial — reason: the reviewer's only gap was the hard-coded `P1D`
  in `worker/deno/lib/workflow_definitions.ts`. It was fixed after that review
  (74f18c2e1), and the Standards findings on restatements were fixed too.
- **missing** — Native resolution selects eligible direct and transitive
  versions across Rust, Deno/npm, Actions and other managed ecosystems; retain
  eligible lock graph or roll back optional bumps if necessary. Never downgrade
  into a prohibited advisory or use an unverified/yanked release as a supposed
  fix. Use age-aware repo scripts and deterministic checks; avoid duplicated
  resolver logic. — reviewer: missing — reason: no resolver code changed for
  Rust, Actions or npm and `bump_deps.ts` is untouched; nothing searches for an
  eligible parent or transitive version, keeps an eligible lock graph, or checks
  yanked releases and advisories — only the deno-outdated workflow and the
  prompt wording select by age.
- **partial** — Deterministically classify known age-only failures separately
  from unknown registry failure, scanner failures, and real test failures;
  downstream skipped-setup noise must not drive repairs. Reuse one verified
  incident/recheck state per affected dependency/constraint; no repeated model
  calls, PR churn, generic needs-human escalation, or CI reruns while no
  eligible version can change the outcome. Recheck after earliest eligibility or
  material registry/base change. Pure optional bump PRs can be
  withdrawn/recreated later; preserve substantive work. — evidence:
  `worker/deno/tests/ci_failure_classifier_test.ts::Issue #5751 - downstream skipped-setup lint/test noise does not outrank an age verdict`,
  `worker/deno/tests/ci_failure_classifier_test.ts::Issue #5751 - an unknown registry failure stays infrastructure, never an age verdict`,
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - an age-only CI failure spends no agent run, attempt, comment or label across passes`,
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - polling an age-only failure never reaches the retry cap or its rerun path`
  — reviewer: partial — reason: no script prints `vibe-dependency-age:`, so only
  pnpm's code triggers the category. There is no per-dependency incident/recheck
  state, no recheck timed to earliest eligibility, no separate scanner-failure
  class and no bump-PR withdrawal. A cap already filled by earlier non-age
  retries still reruns, and the CI-fix agent's in-window no-change reply is
  still charged.
- **partial** — Best-practices/workflow audit finds violations fleet-wide and
  files deduplicated issues; normal reviewed rollout, no direct protected-branch
  edits. Test too-young latest with aged predecessor, transitive/parent
  downgrade, no suitable version/yanked graph, older eligible fix, unknown age,
  different configured ages, threshold crossing, and no repeated paid repair.
  Preserve all quality and security gates. — evidence:
  `worker/deno/tests/dependency_age_selection_5751_test.ts::Issue #5751 - general bucket flags automation adopting an in-window release`
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - an age-only CI failure spends no agent run, attempt, comment or label across passes`,
  `worker/deno/tests/workflow_definitions_test.ts::workflow_definitions - deno-outdated template lets a configured minimumDependencyAge win over the canonical floor (Issue #5751)`
  — reviewer: partial — reason: no fleet-wide deduplicated issue filing is
  shown; only "no repeated paid repair" and "different configured ages" are
  tested. Too-young latest with aged predecessor, transitive downgrade, yanked
  graph, older eligible fix, unknown age and threshold crossing have no tests.
- **met** — This issue owns age-selection and retry mechanics; #5717 owns
  advisory qualification and CVE issue lifecycle. — evidence: no file in the
  diff touches advisory qualification or the CVE issue lifecycle — reviewer: met
- **unrequested** — the CI-fix prompt adds "Do not remove, replace or vendor the
  dependency itself only because its fixed release is too young" — reviewer:
  unrequested — reason: it covers the advisory case only (the yanked-pin path is
  untouched). Removing or vendoring to dodge the window is the repeated paid
  repair the issue and owner comment forbid.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — An edited test lost the absence check for the old
  unconditional bypass sentence — evidence:
  `worker/deno/tests/ci_fix_prompt_v4_test.ts:199` — reason: fixed in this diff
  (the sentence is back in `REMOVED_BYPASS`)
- **violation** — Every restatement of a rule gives the same answer: the
  in-window exception was missing from other restatements — evidence:
  `CODING-STANDARDS.md:2170`, `docs/PROMPTS.md:35`,
  `docs/workflows/ci-fix.md:464` — reason: fixed in this diff (the exception was
  added there and in the guideline twin)
- **violation** — Absolute claim contradicted by the workflow template —
  evidence: `DESIGN-PRINCIPLES.md:2701` — reason: fixed in this diff (the
  template now matches the claim, and the sentence describes it)
- **violation** — Replacing a rule deletes the old one: the hard-coded `P1D`
  floor stayed in the generated workflow — evidence:
  `worker/deno/lib/workflow_definitions.ts:632` — reason: fixed in this diff
- **violation** — Absolute claims not backed by code (bump-deps selecting older
  versions; never holding a PR) — evidence: `SECURITY.md:198` — reason: fixed in
  this diff (the paragraph now describes the revert path as it is)
- **violation** — A drift pin retyped `24h` instead of reading the constant —
  evidence: `worker/deno/tests/dependency_age_selection_5751_test.ts:33` —
  reason: fixed in this diff (built from
  `CANONICAL_MINIMUM_DEPENDENCY_AGE_HOURS`, also in the CI-fix test)
- **clean** — check where you insert (lead-ins and following lists intact after
  the `SECURITY.md` paragraph was moved under its heading), dummy and "how"
  tests, documentation-drift section scoping in the new test file, named tests
  exist, no workflow file under `.github/workflows/` changed, Australian
  English, emergency-override wording agrees across `SECURITY.md`, the triage
  runbook, the reviewer brief, the best-practices bucket, the guidelines and the
  audit-failure issue body, no hidden files staged.

## Test Plan

- Age-only classification (`worker/deno/lib/ci_failure_classifier.ts`,
  `auto_fix_attempt_tracker.ts`, `pr_ci_processor.ts`,
  `pr_no_changes_response.ts`):
  - `tests/ci_failure_classifier_test.ts`: five `Issue #5751 - …` tests. A
    declared line and the pnpm code classify as `dependency-age`. Lint and test
    noise does not outrank it. `ENOTFOUND` stays `infrastructure`. A real test
    failure without an age signal stays `code-fix-required`.
  - `tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - an age-only CI failure spends no agent run, attempt, comment or label across passes`:
    three passes over two heads run no agent, post nothing and touch no label.
  - `tests/auto_fix_attempt_tracker_test.ts::Issue #5751 - an age-only failure consumes no CI-fix attempt`
    and
    `tests/pr_no_changes_response_test.ts::Issue #5751 - an age-only verdict adds no needs-human and charges no attempt`.
  - `tests/pr_ci_processor_human_gate_test.ts::Issue #5751 - polling an age-only failure never reaches the retry cap or its rerun path`
    (eight polls on one check id, retry count stays 0) and
    `tests/pr_ci_checks_test.ts::Issue #5751 - releaseCiCheckRetry gives back one retry and never goes below zero`.
    With the release call removed, the polling test fails with
    `CI check 'install' exceeded max retries (3/3)`.
  - All `pr_ci_processor_*` tests plus the classifier, checks, tracker and
    no-changes suites: 272 passed, 0 failed.
  - The four files first changed: 116 passed, 0 failed
    (`deno test -A … < /dev/null`). The new tests do not compile against the
    base, which has no `dependency-age` category.

- `worker/deno/tests/ci_fix_prompt_v4_test.ts`: four tests that pinned the
  removed bypass were rewritten. They now assert the new selection rule
  (configured window sources, never shortened to the canonical hours, yanked
  releases refused, parent/whole-graph check), the in-window "make no dependency
  change" reply, and that it "is not a `Depends on` deferral". They also assert
  that `--minimum-dependency-age=0`, `regardless of its publish
  age`,
  `Apply the zero age`, `keeps the 24h floor` and the old unconditional sentence
  are absent.
  - Obsolete by the issue ("`prompts/ci_fix/prompt.md` currently explicitly
    instructs automatic age bypass ... contrary to owner direction"): the zero
    age assertions and the "take the oldest release that satisfies the
    requirement" pin for packages published together; that case is now the
    in-window case.
  - Still pinned: the audits covered, the any-depth `'*Cargo.lock' '*deno.lock'`
    diff and its negative root-only check,
    `cargo update -p <crate> --precise
    <version>`, the config/`exclude` edit
    ban, and no unsubstituted placeholder.
  - The new assertions failed against the base prompt before the edit.
- `worker/deno/tests/dependency_age_selection_5751_test.ts` (new): guidelines
  selection rule, conditional Deno flag, reviewer-brief blocking finding and the
  best-practices bucket rule; all four failed before the prompt edits.
- `worker/deno/tests/workflow_definitions_test.ts`: new test parses the
  deno-outdated template, checks `set -euo pipefail`, the unflagged configured
  branch and the `P1D` fallback, and runs the template's real `grep -qs`
  condition in temporary directories. The probe exits 0 for a `deno.json` with
  the key, non-zero for one without it, and 0 for a `deno.jsonc` holding it. The
  test failed before the template change. The existing #2540 assertion is
  unchanged.
- `worker/deno/tests/audit_failure_notifier_test.ts`: the existing "names the
  ecosystem" test gains assertions that the body uses `deno update` with the
  configured age and the maintainer-approval wording, and no longer contains
  `--minimum-dependency-age=24h`. It failed before the notifier change, and no
  existing assertion was removed.
- `./quality.sh < /dev/null` on 74f18c2e1:
  `Result: PASSED (with skipped
  checks)` — config integration and checkov
  skipped; deno tests, lint, type check, fmt, markdownlint, mermaid and semgrep
  passed.

## Integration follow-up

Merged main after #5752 delivered the organisation-wide selection and fix-aware
qualification wording. Retained that policy, its prompt-contract tests and
its required checks. The worker change and native Deno update workflow remain
in this PR. Added a deterministic eligibility clock and mixed failure tests;
the full quality gate on the integrated head has not been independently run.

## Mixed failure review follow-up

Preserve concrete code-error, scanner and test-failure diagnostics alongside an
age declaration. A generic exit verdict is not independent evidence by itself.
Tests include Semgrep, pytest, TAP and a genuine configuration error alongside
a dated age failure, plus the age-only control. Full CI remains required.
