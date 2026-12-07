## Summary

Checkpoint deliberate working edits before optional dependency refreshes, select
eligible Cargo graphs with bounded native resolution, and try a validated
rollback before paid quality repair. Read Renovate and pnpm release-age settings,
refuse unknown publication ages, and file deduplicated workflow findings for
explicit native Deno age bypasses. Part of #5751.

## Spec

### Intent and Rationale

- Optional refresh failure must preserve the graph the substantive PR intended
  to ship. A separate checkpoint makes that graph available to both immediate
  rollback and the later quality fallback.
- Cargo owns compatibility and feature resolution. Registry dates and yank flags
  constrain candidate selection; the existing advisory qualifier owns the final
  security decision.

### Essential Design Decisions

- `readRepoConfiguredDependencyAge` reads Deno, the first Renovate configuration
  in native precedence, and pnpm. `effectiveQuarantineHours` keeps the fleet floor
  and rounds the longest window up. Scoped Renovate settings conservatively raise
  the whole refresh window; native Renovate still owns package matching.
- Cargo searches stable releases, including registry ancestors, with at most
  sixteen native trials per lockfile. Budget exhaustion, incomplete registry
  evidence, unsearched eligible prereleases and scanner failures remain unknown.
  A shared-qualifier refusal stops that search and triggers fallback; it does not
  yet search further for an advisory-safe alternative. Deno/npm selection stays
  in each repository's native updater.
- The fallback applies to the optional bump commit. The saved graph must pass
  the same required quality gate; an unrelated failure still gets normal repair
  and remains blocking. Published repair commits are preserved by forward revert.
- Internal exemptions remain. External emergencies require maintainer approval
  of the exact package/version under the existing security procedure.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@932c9d50dffd — since 2026-12-02T23:51:20Z (issue opened) — 6 overlapping, 0 cited by an owner, 2 delivered by this issue
  Classification: **partially superseded**. Reviewed each listed commit through
  the API and its PR. No tracked `INTENT.md` exists at this head.
- Earlier deliveries `3d6165ced692` (#5752), `f3bbfe5c4a11` (#5755) and
  `d7c07313f8d5` (#5778) established selection policy, age-only CI handling and
  configured Deno ages. `54ba28fbc3f5` (#5765) supplies advisory qualification.
  The regression contracts in #5790, #5696, #5760 and #5769 are preserved.
- The checkpointed JSON5/Renovate/pnpm work is retained. JSON5 2.2.3 is imported
  by the configuration reader and container seed; both lockfile additions trace
  to those imports, and the dependency inventory records them.
- This executor was explicitly instructed not to delegate. No independent
  reviewer was dispatched and no reviewer provenance is claimed. The issue uses
  `## Acceptance`, rather than the closure gate's criteria headings.

## Evidence

Backend/CLI changes; no UI files or screenshots.

```mermaid
flowchart TD
    A[Read effective age] --> B[Checkpoint deliberate graph]
    B --> C[Run repository updater]
    C --> D[Native Cargo selection and shared qualification]
    D --> E[Audit changed release ages]
    E -->|qualifies| F[Commit optional refresh and run quality]
    C -->|failure| G[Restore checkpoint graph]
    D -->|refusal or unknown| G
    E -->|refusal or unknown| G
    F -->|quality fails| H[Forward revert optional commit]
    H --> I[Run same quality gate]
    I -->|passes| J[Continue substantive delivery]
    I -->|fails| K[Restore optional graph and retain blocking repair]
    G --> I
```

| Requirement | Reconciled delivery |
| --- | --- |
| Canonical selection policy and no automatic exception | Earlier #5752/#5755; canonical security procedure still requires exact package/version approval. This diff expands the configured-window reader. |
| Direct/transitive native selection and transactional refresh | Cargo implementation and real local-registry tests added here; saved-graph rollback and quality fallback added here. Other native ecosystems remain incomplete. |
| Deterministic incidents and suppression | Earlier CI age-only handling retained; optional quality fallback now avoids a paid repair when the restored graph passes. Shared dependency/constraint incidents and material-change suppression remain missing. |
| Fleet detection and behavioural coverage | Native Deno literal zero-age bypass pre-filer, workflow gate and deduplicated filing added here. Broader ecosystem detection and no-repeat incident coverage remain missing. |
| Advisory ownership | `qualifyCargoRefresh` calls the existing `runAdvisoryQualify`; advisory lifecycle code is unchanged. |
| Mandatory non-regression qualification | Existing qualifier compares resolved identities, paths and retained-yank checks. This diff exercises that owner for Cargo refreshes; a fleet merge with a canonical tracked-risk issue was not demonstrated. |

The workflow matcher was run over all sixteen workflow YAML files from
`origin/main` and the working head: zero findings in each corpus, with no observed
false positives or false negatives for its explicit-literal scope. Markdown
archives and test source are outside that scanner's input set. Existing template
conformance tests exercise the complete check table.

Renovate configuration precedence follows its
[documented file locations](https://docs.renovatebot.com/configuration-options/#locations-for-configuration-filenames).
The native Cargo fixture uses a local registry with actual index records,
checksums and crate archives, rather than an optimistic fake resolver.

Issue provenance checked in this run:

- #5751: Enforce dependency minimum age at selection, not by stalling unrelated PRs.
- #5717: Implement fix-aware dependency audit and deduplicated CVE issue lifecycle
  across the fleet (open).

## Acceptance Criteria

- **missing** — Native resolution selects eligible direct and transitive versions across Rust, Deno/npm, Actions and other managed ecosystems; retain eligible lock graph or roll back optional bumps if necessary. Never downgrade into a prohibited advisory or use an unverified/yanked release as a supposed fix. Use age-aware repo scripts and deterministic checks; avoid duplicated resolver logic. — reason: Cargo is wired; native parent/transitive retries and complete verification across the remaining managed ecosystems are not demonstrated.
- **missing** — Deterministically classify known age-only failures separately from unknown registry failure, scanner failures, and real test failures; downstream skipped-setup noise must not drive repairs. Reuse one verified incident/recheck state per affected dependency/constraint; no repeated model calls, PR churn, generic needs-human escalation, or CI reruns while no eligible version can change the outcome. Recheck after earliest eligibility or material registry/base change. Pure optional bump PRs can be withdrawn/recreated later; preserve substantive work. — reason: shared incident identity, registry/base material-change rechecks, healthy incident clearing and cross-PR repair/rerun suppression are not implemented.
- **missing** — Best-practices/workflow audit finds violations fleet-wide and files deduplicated issues; normal reviewed rollout, no direct protected-branch edits. Test too-young latest with aged predecessor, transitive/parent downgrade, no suitable version/yanked graph, older eligible fix, unknown age, different configured ages, threshold crossing, and no repeated paid repair. Preserve all quality and security gates. — reason: explicit native Deno workflow bypass detection and Cargo cases are covered; broader ecosystem detection and the shared-incident/no-repeat matrix remain incomplete.
- **missing** — Implement this before considering the work complete; demonstrate unrelated PRs can merge on successful policy qualification while the separate remediation issue stays open. — reason: the shared qualification owner is reused, but that complete fleet merge/tracking demonstration was not performed.

## Test Plan

- `worker/deno/tests/configured_dependency_age_test.ts`: Deno precedence,
  Renovate JSONC/JSON5/package fallback, scoped windows, pnpm minutes and invalid
  settings. Scoped seven-day selection and JSONC precedence were observed red
  before the reader changes.
- `worker/deno/tests/bump_refresh_transaction_test.ts`: real git and bash drive
  the production runtime. Script failure and unknown/young ages restore deliberate
  dependency edits; eligible refreshes remain separately revertible; staged
  additions/deletions, unsafe paths and script-authored commits are covered.
  Deliberate-edit preservation and unknown npm/JSR refusal were observed red
  before their fixes.
- `worker/deno/tests/cargo_age_selection_test.ts`: actual Cargo resolves an aged
  child through a parent downgrade while retaining an independent upgrade;
  yanked constraints, missing registry data, bounded attempts, different windows,
  exact threshold crossing, scanner failure and path confinement are covered.
  The production `runBumpDeps` test drives the default runtime adapter with real
  git/Cargo and production registry-response parsers. Missing parent metadata and
  unsearched prereleases were observed misclassified before their fixes.
- `worker/deno/tests/worker_gate_markers_3735_test.ts` exercises the new registered
  selection category through the existing classifiers and label-release sweeps.
  The production Cargo HTTP-503 cause and actual script output containing
  `rate limit` were observed misclassified before the new marker; both causes
  remain visible while their category is fixed. The Cargo success fixture uses
  the production command runner against its local registry.
- `worker/deno/tests/quality_gate_bump_audit_history_test.ts` and
  `worker/deno/tests/quality_gate_phase_bump_audit_test.ts`: fallback succeeds
  before any paid repair, preserves substantive and published repair commits,
  and leaves unrelated failures blocking. The new paid-repair regression was
  observed red before changing the phase order.
- `worker/deno/tests/dependency_age_workflow_scanner_test.ts`,
  `worker/deno/tests/github_actions_audit_template_test.ts`,
  `worker/deno/tests/changed_workflow_gate_test.ts`,
  `worker/deno/tests/workflow_file_checks_test.ts` and
  `worker/deno/tests/workflow_template_audit_conformance_test.ts`: wrapped native
  commands, look-alikes, malformed YAML, deduplicated filing, gate refusal and
  clean workflow controls. No protected branch or monitored repository was edited.
- Edited expectations in `worker/deno/tests/bump_age_audit_test.ts` now refuse
  unknown external ages, as the issue requires; the indeterminate classification,
  internal exemption and aged controls remain. No assertions were removed.
- The history-test gate count changes from three to two when fallback passes
  because it precedes paid repair. Already-published repair fixtures are installed
  before the invocation; their commit/feature preservation assertions remain.
  Four audit-template fixtures now parse their actual valid YAML so an unreadable
  workflow finding cannot mask the original test target. Existing assertions remain.
- `worker/deno/tests/bump_deps_phase_test.ts` seeds the real script-failure store:
  a successful script rejected by age policy clears its old fault; an unreadable
  policy leaves the unmeasured fault recorded. The clearing case was observed red
  before the fix. `worker/deno/tests/deno_path_docs_test.ts` only gains required
  dependency seams; its existing assertions remain.
- Focused validation: 123 tests passed after the full-gate integration fixes;
  278 passed after the refusal-marker and production-runner changes. Selected
  lint and type checks passed. The first full gate found six integration
  failures, now fixed; the second passed both Deno test passes but caught the
  pending refusal test's formatting. Final full-gate validation is not yet
  verified.
- Related rules checked: SECURITY.md's configured-age and exact emergency
  authorisation policy, CODING-STANDARDS.md's advisory non-regression rule,
  injected dependency guidance, CI-fix policy and reviewer brief. The new issue
  prompt bullet, scanner documentation and workflow check label consistently
  describe explicit native Deno zero-age overrides and unreadable YAML. Applied
  that rule to this diff: its violating examples are test inputs, and no actual
  workflow contains such an override.

## Deno regression avoided

JSON5 is pinned through Deno imports and lockfiles; no Node manifest, package
manager lockfile or Node tooling was introduced.

## Merge verification

Required CI and routine code review remain unverified. No PR lifecycle action or
manual push was performed by this executor.

## Remaining work and risks

Shared dependency incidents, material-change suppression, complete native
selection across managed ecosystems and the fleet tracked-risk merge
demonstration remain outstanding. Live registry/AWS/browser integration was not
run; Cargo resolution used a deterministic local registry. No skipped check is
claimed as passed.
