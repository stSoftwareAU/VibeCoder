## Summary

This branch delivers the remaining age-selection and retry mechanics for
dependency minimum age. Optional dependency refreshes now preserve the
deliberate working graph and roll back cleanly when they fail. Cargo selects
eligible graphs through bounded native resolution. Renovate and pnpm age
settings are read alongside Deno's. Native Deno workflow age bypasses are
detected. A CI-fix dependency-age incident record stops repeated paid repairs
until the earliest eligibility. Native selection for the other ecosystems,
material-change rechecks, and a fleet-wide demonstration remain outstanding.

Part of #5751.

## Spec

### Intent and Rationale

- Minimum age chooses the version; it is not a reason to hold an unrelated PR. A
  failed optional refresh restores the saved graph, and that graph still runs
  the same required gate.
- Cargo owns compatibility and feature resolution. Registry dates and yank flags
  limit the candidates, and the shared #5717 qualifier (`runAdvisoryQualify`)
  owns exposure decisions.
- The CI-fix lane used to pay for a new diagnosis of an undated native age
  failure every cycle, on every PR, until the attempt cap closed the PR. The
  agent's verdict that no eligible graph exists is now recorded once and reused.

### Essential Design Decisions

- `parseDependencyAgeVerdict` (`worker/deno/lib/dependency_incident_ledger.ts`)
  is the single owner of the `vibe-dependency-age:` verdict format. The CI
  processor's inline regexes were replaced by calls to it.
- Each incident is keyed by repository, dependency and version. It is recorded
  only when all of these hold: the CI run made no change, the CI log itself
  classified as `dependency-age`, and the eligibility is in the future and at
  most 30 days away. A later failure stands down only when one of its age-signal
  lines (`dependencyAgeSignalLines`) names the dependency. Unreadable state
  never suppresses a repair.
- Expiry is the only clear. The CI-fix lane only ever sees failing checks, so it
  cannot observe recovery, and the 30-day cap bounds how long an agent-declared
  date can hold. The record is local to the host that ran the fix, not
  fleet-wide.
- Only the optional bump is reverted. Deliberate PR edits and published repair
  commits survive, and required remediation stays blocking. Internal exemptions
  remain; an external emergency exception needs explicit maintainer
  authorisation for the exact package and version.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@8e087310eaef — since
  2026-12-02T23:51:20Z (issue opened) — 6 overlapping, 0 cited by an owner, 2
  delivered by this issue. Classification: **partially superseded**. #5752
  (`3d6165ced692`), #5755 (`f3bbfe5c4a11`) and #5778 (`d7c07313f8d5`) delivered
  the age policy and dated age-only routing. #5765 (`54ba28fbc3f5`) delivered
  advisory qualification. The newer regression contracts in #5790, #5696, #5760
  and #5769 are preserved. No `INTENT.md` exists in this repository.
- Renovate's `lib/util/common.ts` `parseJsonWithFallback` (read through the
  GitHub API during this run) parses a `.json` config as JSON5 when it is not
  valid JSONC. `readRenovateMinimumReleaseAge` now matches that behaviour.
- The owner's GRQ-AutoTrader#7859 case (pin-project-lite) was not replayed
  against the live registry, and no CI script yet prints the
  `vibe-dependency-age:` line.

### Behaviour changes called out (verifier findings)

- **Unverifiable publish time now refuses the optional refresh.** On the base,
  an npm/JSR/Actions publish time the registry would not serve failed open; only
  crates.io lookups deferred the bump. `worker/deno/lib/bump_age_audit.ts` now
  sets `deferred = indeterminate`, so any unresolvable publish time refuses the
  whole optional refresh (fail closed). The changed expectations are in
  `worker/deno/tests/bump_age_audit_test.ts`: the pre-PR verifier found four of
  its tests fail with the base module restored and pass at the head.
- **The bump fallback now runs before the paid repair as well as after it, and
  `attemptBumpAudit` itself changed.** `runQualityGateBody` tries
  `attemptBumpAudit` once when the first gate fails with an applied optional
  bump, before any agent call. The Issue #1613/#1714 post-repair call in
  `workOnIssueQualityGate` is kept, but it calls the same changed function, so
  its behaviour differs from the base for inputs the base already handled:
  - **Clean-tree refusal.** `git status --porcelain` must be clean before the
    revert; otherwise the audit returns `null` ("working tree is not verified
    clean; rollback refused") and the bump stays `applied`. On the base a dirty
    tree was reverted over and could ship as `rejected_by_audit`. The guard
    keeps the audit's `git reset --hard` from discarding uncommitted work, which
    the new pre-repair call would otherwise reach on every first gate failure.
  - **Dirty tree after the recheck.** A tree dirtied by the recheck returns a
    `dependency_selection` failure (it was not a base outcome), with the audit's
    revert commit left local on HEAD. The quality-failure report
    (`handleIssueFailure`) is skipped.
  - **Failed restore.** A failed `git reset --hard` after a non-exonerating
    recheck returns a `dependency_selection` failure; the base logged a warning
    and fell through to the normal quality-failure report, which is now skipped.
  - **Category.** Both failures use `dependency_selection`, not
    `internal_error`: `internal_error` is retried in-process as infrastructure,
    which re-entered the audit on a tree it had just refused.
  - **`qualityGateStages`.** The recheck's stages are kept only when the revert
    is kept (bump exonerated); when the bump is not exonerated the pre-recheck
    stages are restored, as on the base.
- **A refresh that cannot be rolled back stops the run.** When `bump-deps.sh`
  commits its own changes, or `git restore`/`git clean` fails after a refusal,
  `runBumpDeps` throws. `workOnIssueBumpDeps` now returns a
  `dependency_selection` failure for it and `workOnIssue` ends the run in phase
  `bump_deps` before the quality gate. Any other throw out of `runBumpDeps` is
  caught by the same handler and stops the run the same way.
- **CI-fix stand-down keeps the base's breadth.** The stand-down reads only the
  date through the new `parseDependencyAgeEligibility`, so `name@version`,
  range-led and prose-led dated verdicts still stand down; the name-and-version
  parse is required only to record an incident. Pinned by
  `pr_ci_processor_human_gate_test.ts::Issue #5751 - a dated verdict in name@version, range or prose form still stands down`
  and
  `dependency_incident_ledger_test.ts::parseDependencyAgeEligibility needs only a dated, exhausted verdict`.
- **Bounded, confined reads of repository files.** The new
  `readConfinedTextFile` resolves symlinks, refuses a path outside the
  repository root, and refuses a file over a byte limit (1 MiB for
  Renovate/pnpm/Deno config, 16 MiB for Cargo manifests and lockfiles); a
  refused file refuses the refresh. Pinned by
  `configured_dependency_age_test.ts` (oversized file, symlink escape, file at
  the limit).

## Evidence

This is a backend and CLI change. Verification uses deterministic local
registries, real git, real Cargo resolution and the production entry points
(`runBumpDeps`, `processPrCiFailure` through `runPass`).

```mermaid
flowchart TD
    A[CI check fails] --> B{classifyCiFailure: dependency-age?}
    B -->|no| P[Ordinary paid diagnosis]
    B -->|yes| C{Log carries dated, exhausted verdict?}
    C -->|yes| S[Stand down: no agent, no attempt, retry refunded]
    C -->|no| D{Open incident named on an age-signal line?}
    D -->|yes| S
    D -->|no| P
    P -->|no change + agent verdict line| R[recordDependencyIncident: repo+dependency+version, ≤30 days]
    S -->|eligibility reached| E[Log verdict: fresh CI rerun / incident: pruned, next failure diagnosed]
```

| Requirement                   | Delivery and limits                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configured age                | `configured_dependency_age.ts` reads Deno, Renovate (with Renovate's JSON5 fallback) and pnpm ages. The longest raises the fleet floor.              |
| Native selection and rollback | Cargo has bounded native trials and transactional rollback. Deno/npm and Actions have audit-and-rollback only, with no predecessor or parent search. |
| Advisory qualification        | `runAdvisoryQualify` stays the owner. Its known-exposure feedback drives Cargo retries.                                                              |
| Repair suppression            | The CI-fix incident record (host-local, expiry-cleared). Material registry and base-change rechecks are outstanding.                                 |
| Fleet detection               | Explicit native Deno zero-age workflow findings, deduplicated per workflow file. Other ecosystems are outstanding.                                   |

Issue provenance, verified with `gh issue view`: #5751 “Enforce dependency
minimum age at selection, not by stalling unrelated PRs”; #5717 “Implement
fix-aware dependency audit and deduplicated CVE issue lifecycle across the
fleet”.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Canonical security rule, coding standards, injected guidelines,
  CI-fix and reviewer prompts agree; no automatic quarantine bypass or routine
  waiting for newest release. Use configured age, not hard-coded universal 24h.
  — evidence: `worker/deno/tests/configured_dependency_age_test.ts`,
  `worker/deno/tests/bump_deps_phase_test.ts` — reviewer: met
- **partial** — Native resolution selects eligible direct and transitive
  versions across Rust, Deno/npm, Actions and other managed ecosystems; retain
  eligible lock graph or roll back optional bumps if necessary. Never downgrade
  into a prohibited advisory or use an unverified/yanked release as a supposed
  fix. Use age-aware repo scripts and deterministic checks; avoid duplicated
  resolver logic. — evidence: `worker/deno/tests/cargo_age_selection_test.ts`,
  `worker/deno/tests/bump_refresh_transaction_test.ts` — reviewer: partial —
  reason: Rust only; Deno/npm and Actions still lack native predecessor and
  parent selection.
- **partial** — Deterministically classify known age-only failures separately
  from unknown registry failure, scanner failures, and real test failures;
  downstream skipped-setup noise must not drive repairs. Reuse one verified
  incident/recheck state per affected dependency/constraint; no repeated model
  calls, PR churn, generic needs-human escalation, or CI reruns while no
  eligible version can change the outcome. Recheck after earliest eligibility or
  material registry/base change. Pure optional bump PRs can be
  withdrawn/recreated later; preserve substantive work. — evidence:
  `worker/deno/tests/pr_ci_processor_human_gate_test.ts`,
  `worker/deno/tests/dependency_incident_ledger_test.ts` — reviewer: partial —
  reason: incidents are host-local, rest on the agent's declared verdict, and
  clear only at eligibility. Material registry/base-change rechecks, withdrawal
  of pure bump PRs, and separate Cargo unknown/exhausted statuses are
  outstanding.
- **partial** — Best-practices/workflow audit finds violations fleet-wide and
  files deduplicated issues; normal reviewed rollout, no direct protected-branch
  edits. Test too-young latest with aged predecessor, transitive/parent
  downgrade, no suitable version/yanked graph, older eligible fix, unknown age,
  different configured ages, threshold crossing, and no repeated paid repair.
  Preserve all quality and security gates. — evidence:
  `worker/deno/tests/dependency_age_workflow_scanner_test.ts`,
  `worker/deno/tests/cargo_age_selection_test.ts` — reviewer: partial — reason:
  only explicit native Deno zero-age workflow bypasses are detected; the test
  matrix is Cargo-only.
- **met** — This issue owns age-selection and retry mechanics; #5717 owns
  advisory qualification and CVE issue lifecycle. — evidence:
  `worker/deno/tests/advisory_qualify_test.ts` — reviewer: met
- **partial** — Implement this before considering the work complete; demonstrate
  unrelated PRs can merge on successful policy qualification while the separate
  remediation issue stays open. — evidence:
  `worker/deno/tests/advisory_qualify_test.ts` — reviewer: partial — reason: the
  tracked-risk pass mechanism is already on main (#5765). No fleet merge
  demonstration was performed.
- **unrequested** — A pre-repair bump fallback runs before the paid repair, in
  addition to the retained post-repair audit (Issue #1613/#1714). — reviewer:
  not re-reviewed in this pass — reason: the owner's transactional-fallback
  comment asks for the optional bump to be rolled back before a paid repair; the
  earlier version of this entry described removing the post-repair audit, which
  this pass reverted.
- **unrequested** — A `rejected_by_quarantine` result with changed files clears
  the bump-script failure streak. — reviewer: unrequested — reason: changed
  files prove the script ran successfully. Leaving the streak would mean a
  record of a bad condition survives a healthy run.
- **unrequested** — `fileExists` in the bump phase now throws on errors other
  than not-found. — reviewer: unrequested — reason: fail loud; an unreadable
  script path must not be reported as "no script".
- **unrequested** — The bump commit refuses unsafe paths before staging, and
  uses `--literal-pathspecs`. — reviewer: unrequested — reason: the checkpoint
  now stages deliberate edits, so the commit safety rule applies to it.
- **unrequested** — The `dependency_selection` failure category is stamped on
  `runBumpDeps` rejection reasons. — reviewer: unrequested — reason: a
  worker-written marker so quoted tool text cannot choose the failure category
  (`WORKER_GATE_MARKERS` rule).
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5751.json` was
  updated. — reviewer: unrequested — reason: the completeness gate requires
  every new `lib/` module to be registered.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Absolute wall-clock threshold in a regex hostile-input test —
  evidence: `worker/deno/tests/dependency_incident_ledger_test.ts` — reason:
  fixed in this diff
- **violation** — The PR summary contradicted the head — evidence:
  `docs/archive/pr-summaries/pr-summary-5751.md` — reason: fixed in this diff
- **violation** — The incident matcher fired on look-alike mentions — evidence:
  `worker/deno/lib/dependency_incident_ledger.ts` — reason: fixed in this diff
  (matches only `dependencyAgeSignalLines`, with a mention-elsewhere negative
  test)
- **violation** — A failure record had no clear on a healthy path — evidence:
  `worker/deno/lib/dependency_incident_ledger.ts` — reason: fixed in this diff
  (expiry clear tested; the docs and this summary state why no other healthy
  path is observable)
- **violation** — A vacuous negative `retryPackages` assertion — evidence:
  `worker/deno/tests/advisory_qualify_test.ts` — reason: fixed in this diff (a
  discriminating fixture with a retryable hit plus a registry failure)
- **violation** — A checkpoint refusal counted in the bump-script streak —
  evidence: `worker/deno/lib/bump_deps.ts` — reason: fixed in this diff
  (`scriptRan: false`, phase test)
- **violation** — Cargo tests had no toolchain guard — evidence:
  `worker/deno/tests/cargo_age_selection_test.ts` — reason: fixed in this diff
- **violation** — The incident prose dropped conditions — evidence:
  `prompts/ci_fix/prompt.md` — reason: fixed in this diff
- **violation** — Pre-filer counts and the best-effort sentence were left false
  — evidence: `docs/EXTENDING.md` — reason: fixed in this diff (also
  `docs/SECURITY-SCAN.md`)
- **violation** — A "how" call-count assertion was re-counted — evidence:
  `worker/deno/tests/quality_gate_bump_audit_history_test.ts` — reason: fixed in
  this diff (deleted)
- **violation** — The corrupt-ledger test did not assert its cause — evidence:
  `worker/deno/tests/dependency_incident_ledger_test.ts` — reason: fixed in this
  diff
- **violation** — The checkpoint commit lacked an issue reference — evidence:
  `worker/deno/lib/phases/bump_deps_phase.ts` — reason: fixed in this diff
- **violation** — The Renovate `.json` parse was stricter than Renovate —
  evidence: `worker/deno/lib/configured_dependency_age.ts` — reason: fixed in
  this diff (`parseJsonWithFallback` semantics)
- **clean** — Australian English; `WORKER_GATE_MARKERS` registration; path
  confinement order with `..` and symlink tests; destructive rollback inventory;
  temp-directory and clock hygiene; secret redaction on bump reasons;
  issue-number provenance; pinned `json5` dependency. Review-enforced rules
  checked: check where you insert, documentation-drift tests, dummy tests, "how"
  tests.

## Test Plan

- `worker/deno/tests/dependency_incident_ledger_test.ts` (new) covers:
  - verdict parsing, accepted and rejected;
  - `recorded`, `already-open` and `refused` (past, over 30 days);
  - whole-token matching, including the `serde`/`serde_json` and
    `pin-project`/`pin-project-lite` negatives;
  - other-repo isolation;
  - expiry pruning, asserting the file no longer holds the entry;
  - a corrupt ledger, with a warning that names the cause;
  - hostile regex inputs, each asserting its parse result.
- `worker/deno/tests/pr_ci_processor_human_gate_test.ts` adds four processor
  tests:
  - An agent-proven native age failure records an incident. A second PR then
    stands down with zero agent runs, and the agent runs again after
    eligibility. This test was observed failing with only the record call
    disabled (19 passed, 1 failed) and passing after it was restored.
  - A non-age failure records nothing.
  - A different package's age failure is not suppressed.
  - A mention of the incident's package on a non-age line does not suppress the
    failure.

  Existing assertions are unchanged.
- `worker/deno/tests/ci_failure_classifier_test.ts` adds a unit test for
  `dependencyAgeSignalLines`.
- `worker/deno/tests/configured_dependency_age_test.ts`: the old expectation
  that a JSON5-syntax `renovate.json` is rejected was untrue under Renovate's
  `parseJsonWithFallback`. It now asserts 72h is read, and a new negative case
  asserts that text invalid under both parsers is `invalid`.
- `worker/deno/tests/advisory_qualify_test.ts`: the base test is restored to its
  `origin/main` assertions. A new test asserts `retryPackages` is withheld on
  registry failure even with a retryable hit present.
- `worker/deno/tests/quality_gate_bump_audit_history_test.ts`: the Issue #1714
  fixtures again commit and push the repair _during_ the agent call. Their
  verdicts gain one failing entry for the pre-repair fallback (for example
  `[false, false, false, true]`: initial, pre-repair fallback, after repair,
  post-repair audit passes), so they again prove a repair made in this run ships
  without the bump. The `gateRuns` counts were raised by one for the extra
  pre-repair check, and the live scenario asserts 4 again. The new pre-repair
  test sits beside them and expects four gate runs for an unrelated failure.
  Three new tests drive `workOnIssueQualityGate` with real git:
  - an untracked file and a modified tracked file each refuse the rollback: the
    bump stays `applied`, HEAD and the file are untouched, the agent repair
    still runs and the normal failure report is made (red without the guard);
  - a recheck that dirties the tree fails as `dependency_selection`, with no
    paid repair and no quality-failure report, the bump `applied` and the revert
    commit local;
  - a failing `git reset --hard` fails as `dependency_selection` with the same
    effects.
- `worker/deno/tests/bump_refusal_stops_run_test.ts` (new) drives `workOnIssue`
  with a real `bump-deps.sh` in a temporary repository: a script that changes
  HEAD, and a failing `git restore` rollback, each end the run in phase
  `bump_deps` with category `dependency_selection` and no `quality_gate` or
  `completion` timing. Both fail with the `issue_worker.ts` stop removed.
- `worker/deno/tests/bump_refresh_transaction_test.ts`: the refused-checkpoint
  expectation now asserts both "Pre-refresh checkpoint failed" and "refused to
  commit unsafe paths", matching the reworded error.
- `worker/deno/tests/bump_deps_phase_test.ts`: a new test checks that a refused
  checkpoint never runs the script and leaves the streak file empty.
- `worker/deno/tests/failure_comment_no_vibecoder_numbers_4585_test.ts`: adds
  the `dependency_selection` category to its exhaustive map (type check).
- Focused run after the review fixes, `deno test -A` over
  `tests/quality_gate*_test.ts`, `bump_refusal_stops_run_test.ts`,
  `bump_deps_phase_test.ts`, `bump_refresh_transaction_test.ts` and
  `worker_gate_markers_3735_test.ts`: 335 passed, 0 failed;
  `issue_worker_test.ts` with `issue_worker_wiring_test.ts`: 164 passed, 0
  failed.
- Full unit suite, `deno task test:unit < /dev/null`, on the earlier code commit
  `ff339206c` (before the PR #5858 review fixes; not re-run since): passed (exit
  0), with the git guard shim on `PATH` and again with it removed, as the
  worker's pre-push gate runs it. The earlier attempt's pre-push `test:unit`
  failure did not reproduce, and no touched test file is over the unit-time
  budget without the shim.
- Full gate, `./quality.sh < /dev/null`, on `ff339206c` (before the review
  fixes; not re-run): passed (exit 0). Config integration and Checkov reported
  SKIPPED (tool or `.config.json` unavailable); every other stage passed.

## Deno regression avoided

JSON5 uses pinned Deno imports and lockfiles; no Node tooling was introduced.
The two `json5@2.2.3` lockfile entries trace to the worker import and the
container seed import.

## Merge verification

Required CI and the routine code review are pending.

## Remaining work and risks

These parts of the issue are not done:

- native predecessor and parent selection for Deno/npm, Actions and other
  ecosystems;
- material registry/base-change rechecks;
- fleet-wide (not host-local) incident identity;
- withdrawal of pure bump PRs;
- broader workflow-audit detection;
- a live fleet merge demonstration.

These were not run or verified: the GRQ-AutoTrader#7859 live-registry replay and
any macOS host run of the Cargo tests (they are skipped when `cargo` or `tar` is
absent).
