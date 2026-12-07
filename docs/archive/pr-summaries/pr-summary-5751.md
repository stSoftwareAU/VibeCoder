## Summary

Preserve deliberate dependency edits across optional refreshes, select eligible
Cargo graphs with bounded native resolution, and try a validated rollback before
paid quality repair. Read Renovate/pnpm age settings and detect explicit native
Deno workflow age bypasses. Cargo now also searches safe alternatives after a
known advisory refusal while retaining independent upgrades. Part of #5751.

## Spec

### Intent and Rationale

- A failed optional refresh must preserve the graph the substantive PR intended
  to ship; required quality checks still run on the restored graph.
- Cargo owns compatibility and feature resolution. Registry dates and yank flags
  constrain selection; the shared advisory qualifier owns exposure decisions.

### Essential Design Decisions

- `readRepoConfiguredDependencyAge` combines Deno, the first Renovate config in
  native precedence, and pnpm with the fleet floor. Scoped Renovate settings
  conservatively raise the scalar window; native tooling owns package matching.
- Cargo searches eligible stable crate and ancestor versions within sixteen
  native trials per lockfile. Complete scans reporting new/increased exposure
  supply affected packages for further trials. Unknown registry, resolver or
  scanner results stop selection; every alternative still needs qualification.
- Only the optional bump is reverted. Deliberate PR edits and published repair
  commits survive; unrelated failures and required remediation remain blocking.
- Internal exemptions remain. External emergency exceptions require explicit
  maintainer authorisation for the exact package/version.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@932c9d50dffd — since 2026-12-02T23:51:20Z (issue opened) — 6 overlapping, 0 cited by an owner, 2 delivered by this issue
  Classification: **partially superseded**. Read the eight listed commits through
  the GitHub API and verified their merged PRs. No `INTENT.md` exists here.
- #5752 (`3d6165ced692`), #5755 (`f3bbfe5c4a11`) and #5778
  (`d7c07313f8d5`) delivered policy and age-only routing; #5765
  (`54ba28fbc3f5`) delivered advisory qualification. Preserve the newer
  regression contracts in #5790, #5696, #5760 and #5769.
- The executor was explicitly instructed not to delegate. No independent
  reviewer was dispatched and no reviewer provenance is claimed. The issue
  uses `## Acceptance`, rather than the closure gate's criteria headings.
- Checkpointed Renovate/JSON5/pnpm work is retained. The two JSON5 2.2.3
  lockfile additions trace to the worker import and container seed import.

## Evidence

Backend/CLI change; verification uses deterministic local registries, real git,
real Cargo resolution and production entry points.

```mermaid
flowchart TD
    A[Read age policy and checkpoint deliberate graph] --> B[Run repository updater]
    B --> C[Native Cargo selection]
    C --> D[Shared advisory qualification]
    D -->|known exposure refusal| C
    D -->|qualified| E[Audit age and commit optional refresh]
    B -->|failure| F[Restore saved graph]
    C -->|unknown or exhausted| F
    E --> G[Required quality gate]
    G -->|failure| F
    F --> H[Run same required quality gate]
    H -->|passes| I[Continue substantive delivery]
    H -->|fails| J[Keep failure blocking]
```

| Requirement | Delivery and limits |
| --- | --- |
| Canonical age policy | Earlier #5752/#5755 policy retained; configuration reader expanded here. |
| Native selection and rollback | Cargo trials and transactional rollback are implemented; other ecosystem parent/transitive trials remain incomplete. |
| Advisory qualification | Existing `runAdvisoryQualify` remains the owner. Its known exposure feedback now drives Cargo retries without parsing diagnostic text. |
| Fleet detection | Deduplicated explicit native Deno zero-age workflow findings; broader ecosystem detection remains incomplete. |
| Incident suppression | Existing dated age-only routing retained; shared dependency/constraint incidents and material-change suppression remain missing. |

Issue provenance verified: #5751, “Enforce dependency minimum age at selection,
not by stalling unrelated PRs”; #5717, “Implement fix-aware dependency audit and
deduplicated CVE issue lifecycle across the fleet” (open).

## Acceptance Criteria

- **missing** — Native resolution selects eligible direct and transitive versions across Rust, Deno/npm, Actions and other managed ecosystems; retain eligible lock graph or roll back optional bumps if necessary. Never downgrade into a prohibited advisory or use an unverified/yanked release as a supposed fix. Use age-aware repo scripts and deterministic checks; avoid duplicated resolver logic. — reason: Cargo is wired; native parent/transitive retries and complete verification across the remaining managed ecosystems are not demonstrated.
- **missing** — Deterministically classify known age-only failures separately from unknown registry failure, scanner failures, and real test failures; downstream skipped-setup noise must not drive repairs. Reuse one verified incident/recheck state per affected dependency/constraint; no repeated model calls, PR churn, generic needs-human escalation, or CI reruns while no eligible version can change the outcome. Recheck after earliest eligibility or material registry/base change. Pure optional bump PRs can be withdrawn/recreated later; preserve substantive work. — reason: shared incident identity, registry/base material-change rechecks, healthy incident clearing and cross-PR repair/rerun suppression are not implemented.
- **missing** — Best-practices/workflow audit finds violations fleet-wide and files deduplicated issues; normal reviewed rollout, no direct protected-branch edits. Test too-young latest with aged predecessor, transitive/parent downgrade, no suitable version/yanked graph, older eligible fix, unknown age, different configured ages, threshold crossing, and no repeated paid repair. Preserve all quality and security gates. — reason: explicit native Deno workflow bypass detection and Cargo cases are covered; broader ecosystem detection and the shared-incident/no-repeat matrix remain incomplete.
- **missing** — Implement this before considering the work complete; demonstrate unrelated PRs can merge on successful policy qualification while the separate remediation issue stays open. — reason: the shared qualification owner is reused, but that complete fleet merge/tracking demonstration was not performed.

## Test Plan

- `worker/deno/tests/cargo_age_selection_test.ts` drives `runBumpDeps` with
  real Cargo and a local registry. Age and advisory cases both retain
  `independent@1.1.0` while selecting `child@1.0.0` and `parent@1.0.0`.
  The advisory case failed on the checkpointed implementation before the fix:
  selection returned `rejected_by_quarantine` for new/increased child exposure.
  It passes after the fix. This was a branch regression run, not a claim of
  reproducing the production incident against default-branch code.
- That production test also injects an OSV HTTP 503, checks its cause and
  verifies exact saved-graph restoration. The existing bound, unknown-age,
  threshold, yanked-predecessor and confinement cases remain.
- `worker/deno/tests/advisory_qualify_test.ts` retains its advisory-refusal and
  registry-cause assertions, adds affected-package feedback and verifies registry
  failure supplies none. The refusal fixture now supplies valid age data so
  only the advisory rule refuses it; no behaviour assertions were removed.
- Focused command: `deno task test:unit tests/cargo_age_selection_test.ts
  tests/advisory_qualify_test.ts tests/advisory_lifecycle_test.ts` — 106 passed.
- Earlier focused run of `worker/deno/tests/configured_dependency_age_test.ts`,
  `worker/deno/tests/cargo_age_selection_test.ts`,
  `worker/deno/tests/bump_refresh_transaction_test.ts`,
  `worker/deno/tests/quality_gate_bump_audit_history_test.ts` and
  `worker/deno/tests/dependency_age_workflow_scanner_test.ts` — 50 passed.
- Targeted Deno formatting, lint and type checks passed.
- `timeout 180 ./quality.sh < /dev/null` — timed out (exit 124) while the
  Deno test stage was still running. Completeness, workflow hygiene, source
  targets, Mermaid, Markdown, Semgrep, Gitleaks and release-tag ruleset checks
  reported passes. Config integration and Checkov reported skips. The gate as
  a whole did not pass; no test-stage success is claimed.
- `deno task pr-summary-check --base origin/main --issue-body-file
  /tmp/issue-5751-body.md --labels top-priority` with this summary — zero
  blocked gates and zero not checked. Review/closure/reproduction were
  explicitly not applicable; no independent review is claimed.

<!-- vibe-quality-gate-skipped required="208s" remaining="182s" -->

**Full quality gate retry skipped — not enough run budget.** The first attempt
was run and timed out, rather than skipped. The worker budget refuses another
full-gate run: it requires 208s and reports 182s remaining. Resume with
`timeout 600 ./quality.sh < /dev/null` before treating this branch as PR-ready.
- Prior branch test changes preserve deliberate-edit rollback, staged additions
  and deletions, healthy streak clearing and unrelated-failure blocking. Quality
  history counts change because fallback precedes paid repair. Unknown external
  publication ages now refuse refreshes, as the issue requires.
- Related rules checked: SECURITY.md's configured-age/emergency policy,
  CODING-STANDARDS.md's non-regression policy, injected dependency guidelines,
  CI-fix policy and reviewer brief. The changed Cargo operator text and helper
  comments agree: known exposure can drive bounded retries; unknown evidence
  stops them. Applied this rule to the diff; no automatic exception was added.

## Deno regression avoided

JSON5 uses pinned Deno imports and lockfiles; no Node tooling was introduced.

## Merge verification

Full quality validation, required CI and independent review remain unverified.
No push or PR lifecycle
action was assigned to this executor.

## Remaining work and risks

Shared dependency incidents, material-change suppression, complete native
selection across managed ecosystems and the fleet tracked-risk merge
verification remain outstanding. Next implementation step: connect a canonical
repo/dependency/constraint incident to CI routing, with verified recheck inputs
and healthy-state clearing, then complete the other native selection paths.
The full gate must be completed before creating a PR. Live-registry incident
reproduction and a fleet merge were not performed.
