# PR Summary — Issue #5716

## Summary

Adds the organisation-wide release-gating and fix-aware upstream CVE policy as
one canonical section in `CODING-STANDARDS.md`, **Release Gating and Upstream
CVEs (Organisation-wide)**. The injected guidelines, the CI-fix prompt, the PR
review brief, the GitHub Actions audit and the triage docs now restate that
section and link to it. VibeCoder's own dependency audit now runs on every
non-draft PR, and the post-merge push re-audit is removed. This is the focused
standards and prompt PR the owner's third clarification allows. The worker's
advisory lifecycle and fleet-wide native detection are still to do, so this is
Part of #5716.

## Spec

### Intent and Rationale

- Until now, a red dependency audit had to be repaired in the PR whether or not
  a fix existed, and the CI-fix prompt bypassed the 24-hour quarantine whenever
  every fixing release was still inside it. The owner's clarification of
  2 December 2026 says a too-young patch is not a suitable fix, and a
  minimum-age rule must not be bypassed just to turn CI green.
- One canonical section owns the policy, and each other file restates it and
  links to it rather than copying a different version. A new docs test checks
  that every restatement carries the anchor and the suitable-fix rule.

### Essential Design Decisions

- **The automatic in-window quarantine bypass is retired** (Issues #4471 and
  #4437 added it). Too-young means no suitable fix. The only exception is the
  maintainer emergency override in `docs/security-advisory-triage.md`, which
  the CI-fix agent applies only when a trusted maintainer comment authorises it
  for that advisory and that package. The issue asked to "reconcile existing
  emergency override rules with the owner". No owner comment exists on the
  issue, so I followed the clarification's own wording: "Do not change or
  bypass minimum-age rules merely to turn CI green".
- **"Audit Deno dependencies" is exempt, not required**
  (`worker/deno/lib/pr_check_contexts.ts`). The policy says an advisory with no
  suitable fix must not block a merge on its own, and no scanner can yet tell
  that case apart from a fixable one. Requiring the job now would block merges
  on advisories nobody can fix. The SBOM job is exempt because it produces
  evidence and is not a check.
- **Remediation timeframes are proposed, not in force.** No upstream-CVE
  timeframe exists today. The only existing ones, in SECURITY.md, cover
  private disclosure of our own vulnerabilities. Until the owner approves a
  timeframe, a suitable fix is repaired before merge, as it is today.
- The CI-fix prompt does not tell the agent to end with `Depends on` for a
  no-suitable-fix advisory, because `_resolveBaseBranchDeferral` in
  `worker/deno/lib/pr_ci_processor.ts` refuses a deferral for any audit check.
  Each such run is still charged as a failed attempt. The canonical section
  lists this under "Not yet in place".

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@7f6a84e962ad — since
  2026-12-01T18:58:02Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- Issue #3141 (refuse the base-branch deferral for a dependency audit) is
  closed and its code is at the head, so the docs no longer say it "does not
  enforce this exception".
- Owner step: the committed ruleset JSON is unchanged. Making the audit a
  required check is a live ruleset decision for an admin, and it should wait
  until the advisory lifecycle exists.

## Evidence

Backend, prompt and docs change; no UI files are touched.

```mermaid
flowchart TD
    S["Advisory scan on every non-draft PR<br/>(no paths filter)"] --> Q{Outcome}
    Q -- "affected, suitable fix" --> R["Repair in the PR before merge"]
    Q -- "affected, no suitable fix<br/>(none, too young, incompatible)" --> T["Record / update one tracking issue<br/>reassess; promote when eligible"]
    Q -- "not affected / fixed" --> P["Pass"]
    Q -- "scanner failed / incomplete" --> F["Fail validation"]
    R --> M["Merge = release decision"]
    T --> M
    P --> M
    M --> D["Deliver approved version<br/>(no post-merge re-gate)"]
```

- Canonical section: `CODING-STANDARDS.md`, "Release Gating and Upstream CVEs
  (Organisation-wide)".
- Restatements that link the anchor:
  - `prompts/coding_guidelines/prompt.md`: a paragraph in "Dependency Bumps and
    Supply Chain", plus a sentence that is identical in `CODING-STANDARDS.md`.
  - `prompts/ci_fix/prompt.md`: "Dependency audit failures" and "Base-branch
    failures".
  - `prompts/pr_review_brief/prompt.md`: step 2.
  - `prompts/github_actions_audit/prompt.md`: new checks 42–45, with checks 37
    and 38 reconciled.
  - `docs/security-advisory-triage.md`, `docs/workflows/ci-fix.md`,
    `docs/PROMPTS.md` and `docs/workflows/fleet-pr-babysitter.md`.
- Workflow: `.github/workflows/dependency-audit.yml` drops its `pull_request`
  `paths:` filter and its `push:` trigger. The `schedule:` and
  `workflow_dispatch:` triggers remain.
- Validator: `findDependencyAuditTriggerViolations` in
  `worker/deno/lib/workflow_hygiene_check.ts`, now called by
  `scanWorkflowsForHygiene`, which the quality gate runs.
- Issue numbers this diff cites as provenance:
  - #5716: Organisation-wide standard: deployable default branch, pre-merge
    Quality and fix-aware CVE policy.
  - #3141: Worker: refuse the base-branch deferral for a dependency-audit check.
  - #4471: CI-fix's audit quarantine exemption admits an in-window fixed
    release when an aged one clears the advisory.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — canonical policy agreed, standards/guidelines/review and best-practice detection consistent — evidence: `worker/deno/tests/release_cve_policy_5716_docs_test.ts` — reviewer: partial — reason: the timeframes still need the owner's approval, and `prompts/workflow_setup` is not extended; the reviewer's points on the triage decision tree and the tracked dates were fixed after review
- **partial** — fleet finds and tracks deviations — evidence: `prompts/github_actions_audit/prompt.md` checks 42–45 (`BP-CI-REL-*` ids) — reviewer: partial — reason: check 44 cannot read rulesets under the audit's Hard Constraint 2, so it reports "not checked"; there is no native fleet detector yet
- **partial** — VibeCoder's own workflow migrated via implementation follow-up — evidence: `.github/workflows/dependency-audit.yml` — reviewer: partial — reason: the triggers are migrated, but the advisory lifecycle in the worker is still to do
- **partial** — no duplicate validations after merge — evidence: `.github/workflows/dependency-audit.yml` (no `push:` trigger) — reviewer: partial — reason: met for VibeCoder; across the fleet it rests on prompt-level check 43, which has no tests
- **partial** — Every release-bound non-draft PR runs fresh dependency advisory evaluation against complete resolved inventories, even unchanged lockfiles. — evidence: `worker/deno/tests/workflow_hygiene_check_test.ts::scanWorkflowsForHygiene - dependency-audit.yml with a pull_request paths filter is flagged (Issue #5716)` — reviewer: partial — reason: it runs on every PR but is not a required check yet, and Actions and container inventory have no full PR scan
- **partial** — Distinguish confirmed affected with no verified available fix, confirmed affected with available fix, not affected/verified fixed, and unknown/failed scanner — evidence: `CODING-STANDARDS.md` "Upstream CVEs" — reviewer: partial — reason: the policy defines all four outcomes, but no scanner tells "no suitable fix" apart from "fixable" yet
- **partial** — Inventory existing SLAs; propose explicit severity/exploitation-based timeframes for approval, do not invent or silently relax them. — evidence: `CODING-STANDARDS.md` "Remediation timeframes" — reviewer: partial — reason: the inventory cites only the SECURITY.md disclosure timeframes, and the proposal awaits owner approval
- **partial** — Extend existing best-practices and GitHub Actions audits/setup to detect missing full release-PR scans, path filtering, post-merge quality checks, stale merge protection and inconsistent CVE handling. — evidence: `prompts/github_actions_audit/prompt.md` checks 42–45 — reviewer: partial — reason: check 44 cannot read rulesets, the setup prompt is unchanged, and checks 42–45 have no tests
- **partial** — Reconcile policy with existing standards, CI repair classifications, reviewer and babysitter behaviour; avoid infinite repairs when no patch exists. — evidence: `prompts/ci_fix/prompt.md`, `docs/workflows/fleet-pr-babysitter.md` — reviewer: partial — reason: the worker still charges an attempt for each no-suitable-fix audit run, bounded by the attempt cap, until the advisory lifecycle lands
- **partial** — Add regression tests for too-young patch, age threshold crossing, older eligible patch, incompatible patch, no patch, and authorised emergency exception. — evidence: `worker/deno/tests/ci_fix_prompt_v4_test.ts`, `worker/deno/tests/ci_fix_audit_in_pr_3116_test.ts` — reviewer: partial — reason: these are prompt-text pins only; behavioural tests need the advisory lifecycle code, and there is no incompatible-patch case
- **partial** — Tests for docs/prompt consistency and workflow detector positives/negatives — evidence: `worker/deno/tests/release_cve_policy_5716_docs_test.ts`, `worker/deno/tests/workflow_hygiene_check_test.ts` — reviewer: partial — reason: the detector is now wired into the gate and tested through `scanWorkflowsForHygiene`; checks 42–45 have no tests
- **partial** — Update canonical standards, injected agent guidelines, PR review/CI repair and existing best-practices workflow scans to detect violations across the fleet. — evidence: `CODING-STANDARDS.md`, `prompts/coding_guidelines/prompt.md`, `prompts/pr_review_brief/prompt.md`, `prompts/ci_fix/prompt.md`, `prompts/github_actions_audit/prompt.md` — reviewer: partial — reason: the best-practices and workflow-setup prompts are not extended
- **missing** — Measure real merge-to-live time and bottlenecks before/after for deployable repositories — reviewer: missing — reason: no measurement was taken; the canonical section only states the rule
- **unrequested** — `section()` in `worker/deno/tests/github_actions_audit_cost_group_test.ts` rewritten without a dynamic RegExp — reviewer: unrequested — reason: semgrep `detect-non-literal-regexp` blocked the gate once this PR touched the file
- **unrequested** — the #3141 wording corrected in the CI-fix docs — reviewer: unrequested — reason: the paragraphs this PR rewrites carried the stale claim that the worker does not enforce the audit exception
- **unrequested** — "Generate CycloneDX SBOM" added to `EXEMPT_CONTEXTS` — reviewer: unrequested — reason: removing the path filter makes that job report on every PR, so it must be required or exempt

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a renamed test still passed against the retired exemption text — evidence: `worker/deno/tests/ci_fix_prompt_v4_test.ts:190` — reason: fixed in this diff (pins on the too-young sentence and maintainer authorisation)
- **violation** — documentation-drift condition 1: a whole-file positive pin — evidence: `worker/deno/tests/release_cve_policy_5716_docs_test.ts:105` — reason: fixed in this diff (scoped with `section()`)
- **violation** — documentation-drift condition 4: generic pins already used by another rule — evidence: `worker/deno/tests/ci_fix_audit_in_pr_3116_test.ts:197` — reason: fixed in this diff (pins unique to the new paragraph)
- **clean** — the changed test expectations in `audit_config_test`, `assertAuditExceptionLinked` and `github_actions_audit_cost_group`; the workflow-hygiene behaviour tests; and these review-enforced rules: dummy and "how" tests, documentation-drift conditions 1–4, whole-file absence checks, no copied helpers, Australian English. The reviewer's note about the unwired detector and the "Two invariants" header was also fixed.

## Test Plan

- New:
  - `worker/deno/tests/release_cve_policy_5716_docs_test.ts`: the canonical
    section, every restatement (anchor and "is not a suitable fix"), the
    superseded-wording absence check, and the identical twinned sentence.
  - `worker/deno/tests/workflow_hygiene_check_test.ts`: fixtures with a `paths`
    filter, a `paths-ignore` filter and a `push:` trigger are each flagged; a
    clean fixture and the real workflow pass; and `scanWorkflowsForHygiene`
    flags the `paths` fixture and passes the control.
- Edited existing tests:
  - `worker/deno/tests/ci_fix_prompt_v4_test.ts`: the #4471 and #4437 pins on
    the retired automatic exemption ("applied regardless of its publish age",
    "only in that all-in-window case", "keeps the 24h floor", "take the oldest
    release") are removed. That behaviour is intentionally gone: the owner's
    clarification says "If none is suitable (including when the only patched
    release is too young), record/update the CVE tracking issue". The new pins
    cover the no-suitable-fix rule, maintainer-only zero age, and the
    repository's own minimum age for every other moved version. The
    older-eligible-release pins are kept.
  - `worker/deno/tests/ci_fix_audit_in_pr_3116_test.ts`: "does not enforce this
    exception" is replaced by the enforced #3141 wording. Issue #3141 is closed,
    and the refusal is in `worker/deno/lib/pr_ci_processor.ts`. A new
    no-suitable-fix tracking test is added.
  - `worker/deno/tests/audit_config_test.ts`: the pin on the old `paths:` list
    now asserts that the PR trigger has no filter, so the coverage that seed
    lockfile changes trigger the audit still holds.
  - `worker/deno/tests/pr_review_brief_audit_fix_4435_test.ts`: adds a
    no-suitable-fix test; no assertion is removed.
  - `worker/deno/tests/github_actions_audit_cost_group_test.ts`: the "41
    checks" pin becomes "45 checks", and the `section()` helper drops its
    dynamic regex.
- Targeted runs on the final code: the six policy and workflow test files
  passed (90 passed, 0 failed), and `pr_check_contexts_test.ts` passed.
- `./quality.sh < /dev/null`: result recorded below after the final run.
