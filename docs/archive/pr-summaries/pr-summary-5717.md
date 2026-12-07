## Summary

Extended native Cargo exposure comparison, adopted legacy advisory issues,
reconciled racing writers and shared-label ownership, deferred unfixable repair
work, and added repository-owned fleet qualification distribution. Optional
refresh failures preserve deliberate edits and report restored resolved versions.
Part of #5717. Implementation and validation gaps remain below.

## Spec

### Intent and Rationale

- Extend the existing suitability, inventory, lifecycle and refresh owners;
  preserve the earlier merged qualification/tracking deliveries.
- Compare current base and candidate Cargo metadata with default and all features,
  including resolved reverse paths, rather than relying on lockfile names alone.
- Distribute a self-contained local gate snapshot; each repository commits and
  owns its workflow and gate. No shared cross-repository runtime action is added.

### Essential Design Decisions

- Minimum ages constrain selection. Semantic ordering and fresh candidate OSV
  checks choose an eligible release; native verification of each proposed fix
  is still incomplete. No numerical remediation deadline is invented. The
  existing exception API now scopes its waiver to an exact version; CLI
  commands still accept no exception input.
- Existing marker shapes remain readable. Aliases, earliest first seen and
  verified inventory coverage survive reconciliation. Label removal requires
  recorded ownership. Public advisory bodies withhold inventory/exposure detail.
- One bounded post-create reconciliation converges simultaneous trackers;
  workflow reporting is serialised. Cross-service creation is not atomic.
  Deferred/unknown findings stay out of repair claims until fresh scans promote
  their existing issue; severe unfixable findings receive mitigation escalation.
- Checkpoint deliberate work before optional refresh. Restore the entire
  optional update on failure and revalidate. Generic scripts expose no safe
  independent update groups, so selective retention remains unimplemented.
  Reports measure restored Deno/Cargo versions, including later deliberate edits.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@932c9d50dffd — since 2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2 delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is not a file at that path on main and no commit since the issue was opened touched it, so it was not checked. Classification: **partially superseded**. Reviewed the listed commits and PRs through GitHub. The correct notifier path is `worker/deno/commands/notify_audit_failure.ts`; #5765 delivered it. `INTENT.md` is absent locally and returned HTTP 404 on main. GitHub still reports main at `932c9d50dffd41a04a4bde6c18a058919fd37282`.
- Reviewed #5790, #5769, #5696, #5752, #5718 and #5755 policy changes and earlier
  deliveries #5765, #5782, #5794, #5795 and #5805. Their newer regression,
  release and minimum-age contracts are preserved.
- Read-only live OSV verification could not finish: the proxy returned
  `curl: (56) CONNECT tunnel failed, response 403` for `api.osv.dev`.
  Inventory parsing and native Cargo metadata succeeded; they do not establish
  successful live advisory qualification or a merge demonstration.
- This executor explicitly prohibited delegation. No independent Spec or
  Standards reviewer ran and no reviewer provenance is claimed. Graft tools
  were absent from tool discovery, so repository searches were used.

## Evidence

Backend, CLI, workflow and documentation changes; no UI surface changed.

- `readCargoResolvedExposure` uses bounded native Cargo metadata for both
  checkouts and refuses lock changes or incomplete metadata. Qualification and
  tracking use the same owner.
- `advisory_track.ts` adopts anchored producer-generated alert-fingerprint
  issues, preserves historical identities, verifies default-branch bytes and
  freshness before writes, and reconciles duplicate issues after creation.
  Unknown suitability is tracked but makes the scan fail.
- `trackingLabels` and `reconcileTrackingLabels` own severity, actionable
  `idle-task`, mitigation escalation and provenance-aware removal. Shared
  collectors use `time_deferral.ts` to avoid futile deferred repairs.
- The fleet catalogue validates supported YAML structure, reachable local gate
  commands, base checkout, read-only PR jobs, parallel complete inventories,
  stable aggregate qualification and trusted reporting. Sync requests provide
  an immutable GitHub blob and SHA-256, migration steps and the stable required
  check. The auditor verifies local snapshot presence, not its contents.
- The unminified snapshot uses blob `12bd8c0f1f92407e15077185231a3dd828d81e31`
  and SHA-256 `38ef87e8f36f52d5c713a696f19addd0c6e69e503c87a9de2b2ead6321477c15`.
  A GitHub raw-blob request was checked against a committed base file and
  returned identical bytes; the catalogue checksum test verifies the snapshot.
- Live read-only inventories: VibeCoder's worker lock contained 4 npm packages;
  a public Rust default-branch snapshot contained 269 crates.io packages.
  Native Cargo metadata produced 46,311 combined feature/path tokens across
  those 269 packages. An authorised private Deno inventory parsed 168 packages;
  private repository details are withheld. These are single-host observations from `vibe-coder-76114` on 7 December 2026; no fleet telemetry archive or fleet-wide rollout was available.
- Issue provenance checked: #5717: Implement fix-aware dependency audit and
  deduplicated CVE issue lifecycle across the fleet; #1275: An unvalidated SARIF
  rule id closes the alert-fingerprint marker. Incorrect inherited references
  in the touched workflow/parser comments were removed.

```mermaid
flowchart TD
    PR[Every non-draft PR] --> B[Base and candidate inventory union]
    B --> Q[Parallel local qualification]
    Q --> G[Stable required aggregate result]
    S[Trusted default-branch scan] --> T[Adopt and reconcile canonical issues]
    T --> D[Deferred until scanner promotion]
    T --> A[Actionable repair or mitigation]
    W[Deliberate working graph] --> C[Checkpoint]
    C --> U[Optional native refresh]
    U -->|failure| R[Restore and report actual retained versions]
    R --> V[Required validation]
```

## Acceptance Criteria

Independent review was not run under the explicit no-delegation instruction.
These are implementation assessments, not reviewer verdicts.

- **partial** — Use complete inventories and fresh advisory data on every release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's own audit workflow and reusable fleet patterns; run independent inventories/jobs in parallel; keep scheduled scans to detect disclosures between merges, never as a substitute for PR audit or a deployment gate. Distinguish scanner/registry errors or malformed results from successfully scanned no-fix advisories; errors fail closed. Prefer structured scanner output; do not blanket continue-on-error, ignore IDs indefinitely, or rely on free-text model guesses. — evidence: `worker/deno/tests/advisory_qualify_test.ts`, `worker/deno/tests/cargo_resolved_exposure_test.ts`, `worker/deno/tests/fleet_advisory_workflow_test.ts` — reason: Local and fleet-template wiring is implemented; fleet rollout/ruleset installation is not demonstrated, nested-only repositories are not selected by the new catalogue entry, and newly added/removed whole inventories currently fail closed. Full final validation remains incomplete.

- **partial** — File/reconcile one deduplicated issue per canonical upstream advisory and affected dependency in each affected repo, including low/medium severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs, capture affected resolved versions/inventories, source URL, severity, exposure, first seen, verified fixed version (or explicitly none/unknown), fix availability date, remediation deadline per canonical policy, and next review. Reuse existing issues/markers and feeds, do not create an issue per PR or per scan; distinguish internal vulnerabilities and keep sensitive exploit/exposure detail private in public repos. Preserve least privilege: untrusted PR job read-only, issue writes via trusted reporting/scheduled service; no pull_request_target execution of untrusted code or token escalation. — evidence: `worker/deno/tests/advisory_track_test.ts`, `worker/deno/tests/advisory_lifecycle_test.ts`, `worker/deno/tests/alert_feed_template_test.ts` — reason: Legacy adoption, aliases, ownership and bounded tracker-race reconciliation are implemented. Fully atomic arbitration across independent writers and comprehensive internal/private advisory-feed reconciliation remain incomplete; proposed-fix compatibility is not verified through a native resolver for every candidate.

- **partial** — No available fix: report and create/update tracked issue, keep it open, defer repair execution with a recheck date rather than burning agent tokens attempting the impossible. Recheck on subsequent scans/schedule; when a verified fix appears update the SAME issue, clear defer marker, assign actionable severity/priority and remediation deadline under agreed policy. Active exploitation/severe risk escalated for mitigation/owner review even without patch. A verified safe removal/replacement may be proposed and tested. Do not call unknown status no-fix. Fix available: enforce canonical pre-merge remediation rule; normal independent tests/reviews; no forced merges. Close only after fresh evidence default branch inventory is not affected (or verified non-exposure per policy), not just because a PR was opened or a feed became unavailable. — evidence: `worker/deno/tests/advisory_track_test.ts`, `worker/deno/tests/time_deferral_test.ts`, `worker/deno/tests/collect_label_candidates_test.ts` — reason: Same-issue promotion, deferred repair suppression, severity labels, mitigation escalation and fresh conservative closure are covered. A live exploitation feed is not integrated (OSV observations currently set knownExploited false); no numerical deadline is defined by policy. Selective optional-upgrade retention is not implemented.

- **partial** — Tests: repeated observations dedup, cross-feed aliases, unfixable finding passes advisory qualification but files issue, newly fixable promotes existing issue, deadline transition, mixed fixable/unfixable findings, unaffected versions, malformed/empty/unavailable feed, no stale results, PR unchanged-lock check required, concurrent filing, safe permissions, no duplicate post-merge validation. Retain SAST/secrets requirements and current supply-chain controls. Document migration and demonstrate on VibeCoder and a representative Deno/Rust fleet repo without blocking current AutoTrader deployment recovery. — evidence: `worker/deno/tests/fleet_advisory_test.ts`, `worker/deno/tests/osv_advisory_scan_test.ts`, `worker/deno/tests/fleet_advisory_gitleaks_test.ts`, `docs/ADVISORY-LIFECYCLE.md` — reason: 938 targeted tests pass, including repaired documentation drift and native secret-scan controls. Full SAST/final quality, independent reviews, live OSV qualification and the requested fleet merge demonstration remain unverified.

## Standards Review

No independent Standards review ran under the executor's no-delegation
constraint. Self-review checked existing policy ownership, old-marker reads,
label provenance, public redaction, bounded native tools, reversible rollback,
secret-safe staging and preserved assertions. This is not an independent clean
verdict.

## Test Plan

- The final targeted `deno task test:unit` command ran 30 files: **938 passed**,
  zero failed. Formatter, linter and targeted type checks passed.
- Native graph and workflow coverage:
  `worker/deno/tests/cargo_resolved_exposure_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts`,
  `worker/deno/tests/fleet_advisory_test.ts`,
  `worker/deno/tests/fleet_advisory_workflow_test.ts`,
  `worker/deno/tests/audit_config_test.ts` cover feature/exposure increases,
  unknown metadata, lock mutation, JSONC age configuration, unchanged locks,
  exclusions, reporting admission, missing local artefacts, malformed reads,
  disabled/swallowed commands, wrong base and failed aggregate outcomes.
- Lifecycle/claims coverage:
  `worker/deno/tests/advisory_track_test.ts`,
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/time_deferral_test.ts`,
  `worker/deno/tests/collect_label_candidates_test.ts` cover real producer
  legacy bodies, aliases/first seen, racing trackers, unknown results,
  same-issue promotion, shared versus owned labels, mitigation recovery,
  deferred claim suppression and fresh default-branch closure guards.
- Selection/feed coverage:
  `worker/deno/tests/advisory_fix_suitability_test.ts`,
  `worker/deno/tests/osv_advisory_scan_test.ts`,
  `worker/deno/tests/alert_feed_template_test.ts`,
  `worker/deno/tests/alert_feed_dedup_test.ts` and
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts` cover eligible older
  patches, semantic ordering, exact-version exceptions, candidate advisory
  verification, all dependency severities and malformed/empty/failed histories.
  The moved semver API retains its behaviour on hostile numeric/prerelease tails.
- Refresh coverage:
  `worker/deno/tests/bump_deps_test.ts`,
  `worker/deno/tests/bump_deps_phase_test.ts`,
  `worker/deno/tests/quality_gate_bump_audit_history_test.ts`,
  `worker/deno/tests/quality_gate_phase_bump_audit_test.ts`,
  `worker/deno/tests/completion_phase_bump_comment_test.ts`,
  `worker/deno/tests/bump_age_audit_test.ts` and
  `worker/deno/tests/deno_path_docs_test.ts` cover real git rollback, deliberate
  edits and staged renames, checkpoint refusal versus updater failure, actual
  restored versions after later commits, unknown ages, redaction and old
  outcomes without the optional retained-graph field. The real streak helper
  preserves checkpoint-refusal state and clears it after a healthy refresh.
- Catalogue/caller regression files also passed:
  `worker/deno/tests/workflow_auditor_test.ts`,
  `worker/deno/tests/workflow_template_audit_conformance_test.ts`,
  `worker/deno/tests/setup_workflow_sync_test.ts`,
  `worker/deno/tests/required_status_check_guidance_test.ts`,
  `worker/deno/tests/unit_test_time_budget_test.ts`,
  `worker/deno/tests/token_economizer_trial_docs_test.ts`,
  `worker/deno/tests/failure_diagnosis_test.ts` and
  `worker/deno/tests/worker_gate_markers_3735_test.ts`.
- Existing expectation changes retain their outcome assertions. Invalid or
  missing histories/ages now refuse instead of succeeding; closure fixtures
  provide verified coverage; exception fixtures name their exact authorised
  version. Three OSV fixtures now contain valid introduced events so package
  mismatch, malicious-package and mixed-group tests reach their original rules.
  Catalogue lists include the new member; concurrency preserves PR cancellation
  while serialising reports; required-check guidance uses the stable aggregate.
  The earlier marker-category cardinality assertion was a layout check;
  per-marker classification and non-overlap protection remain.
- Reproduced regressions against base `932c9d50dffd` in a disposable worktree:
  legacy duplicate filing, tracker races, unknown-success handling, feature
  worsening, deferred claims, malformed OSV events and missing restored-version
  reporting failed. The OSV run used the updated valid fixtures against base
  production code. The dedicated quality-fallback report case had four existing
  tests pass and the new case fail for missing `npm:dep@1.1.0`; it now passes.
- Native `worker/deno/tests/fleet_advisory_gitleaks_test.ts` runs the real engine:
  the bundle alone passes, while a generated private key on the exempt
  sequence's line is refused by `private-key`. No whole-line/file exclusion is
  added. Its native runtime is explicitly retained in `IN_GATE_SCRIPT_SUITES`;
  the general time budget is unchanged. The final committed-history Gitleaks
  scan passed. Temporary key material was removed by the test.
- Workflow corpus: base/head each had 16 existing workflow files, none matching
  the new supported local-gate profile. Among 14 workflow catalogue templates,
  only the new qualification template was accepted. The archive/test corpus
  contained 4,417 files and no accepted workflow. Supported-profile fixture expectations had
  zero false positives/negatives; other workflow architectures are not claimed
  equivalent. The own-audit validator separately examined its one applicable
  workflow and rejected the base's missing trusted-writer contract.
- Related policy copies checked: standards, security guidance and injected
  coding/CI prompts already carry #5751's selection/non-regression contract.
  Edited alert-feed rules, their examples and this diff consistently include
  low/medium dependency findings, retain high/critical code scanning and refuse
  failed histories. No conflicting remediation deadline was added.

## Deno regression avoided

The local gate snapshot uses native `deno bundle --no-config --no-lock`;
no Node build tool or product lockfile change was introduced by this work.

- `deno task pr-summary-check` passed closure, prompt scrubbing, result
  placeholders and closing-keyword consistency. It returned
  `[BLOCKED] Independent two-axis review (#663)` because no reviewer provenance
  or verdicts exist under the explicit no-delegation constraint. No review was
  fabricated. All 30 named test paths were checked with `git ls-files`.

## Merge verification

The full `./quality.sh` run **failed**: its parallel unit pass reported 38,382
passed, 21 failed and four ignored; serial tests were not run. All 21 failures
were the generated bundle's missing TokenEconomizer purge-list entry, now
repaired and covered by the final targeted run. The initial Gitleaks failures
were exact PEM-header constants, now covered by narrow native-tested exceptions.
The two formatter failures were repaired. Completeness, workflow hygiene,
Markdown, Mermaid, lint and type check passed. Configuration integration and
Checkov were explicitly skipped by the gate, not passed.

Initial SAST reported nine warnings in the minified generated file. A default
scan of the unminified snapshot reported zero findings but three rule timeouts;
a stricter 30-second-per-rule scan hit its 120-second command timeout with no
complete report. **Complete final SAST remains unverified.** No scan suppression
was added. A final full-gate rerun cannot fit the remaining runway after the
observed gate cost and the worker's wind-down instruction.

<!-- vibe-quality-gate-skipped reason="budget" detail="final full rerun skipped after an observed gate costing over eleven minutes; worker ordered wind-down" -->

CI, independent reviews and fleet merge verification remain pending. No PR was
created over this incomplete validation.

## Resume

Start from this branch's committed head. Resolve the generated bundle's SAST
cost, preferably by isolating unnecessary worker modules from the standalone
entry point; keep both native secret-scan controls. Rebuild the snapshot,
update its content-addressed blob/SHA-256 metadata, then run
`timeout 900 ./quality.sh < /dev/null` from the root. Re-run the summary checker
with the issue body and labels after recording actual results. Finish native
proposed-fix compatibility, cross-feed/private reconciliation, exploitation
signals, selective refresh retention where feasible and authorised live fleet
qualification before marking the issue complete.

Skipped/not checked: final complete SAST/quality, config integration, Checkov,
independent reviews, live OSV qualification and fleet rollout/merge evidence.
Remaining risk: the broader acceptance scope above is still partial.
