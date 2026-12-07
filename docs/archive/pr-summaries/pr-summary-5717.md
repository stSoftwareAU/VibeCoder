## Summary

Hardened fix selection, default-branch advisory reconciliation and optional
refresh rollback. Scheduled Deno inventories run independently; Dependabot
retains low and medium findings, and incomplete histories cannot silently trigger
duplicate filing. Preserved the checkpointed tracker concurrency changes.
Part of #5717.

- [x] Revalidate earlier deliveries and record the remaining acceptance scope.
- [x] Verify the shared minimum-age/tracked-risk contract without inventing deadlines.
- [ ] Complete fleet scan/qualification templates and native exposure coverage.
- [ ] Adopt existing alert issues and finish cross-feed lifecycle reconciliation.
- [ ] Complete cross-writer arbitration, priority and mitigation transitions.
- [ ] Finish refresh lifecycle reporting beyond the implemented safe rollback.
- [ ] Cover the remaining acceptance cases beyond the focused regressions.
- [ ] Complete the final quality gate, independent reviews and live fleet evidence.

## Spec

### Intent and Rationale

- Extend the existing identity, suitability, lifecycle and dependency-bump
  owners. Earlier merged deliveries already supply VibeCoder's required
  non-regression qualification and canonical tracker; this diff addresses
  verified gaps rather than replacing them.
- Preserve deliberate PR dependency edits when an optional native refresh is
  refused, while keeping required qualification and quality checks blocking.

### Essential Design Decisions

- Configured minimum ages remain selection constraints. Choose the highest
  semantic version among dated, verified candidates admitted by the existing
  compatibility checks, including releases beyond the first fixed boundary.
  Those checks do not prove full native-resolver compatibility. No numerical
  deadline is invented; commands still have no emergency-exception input.
- Persisted markers gain optional inventory digests. Legacy markers remain
  readable and migrate when affected; absent coverage cannot authorise closure.
  Public issue bodies withhold inventory paths and exposure details.
- Snapshot pending tracked and non-ignored untracked work before refreshing.
  Restore the whole optional update on script, age or commit rejection; refuse
  unexpected HEAD changes. The generic script supplies no independent update
  groups, so selective retention is not implemented. The existing quality
  fallback reverts the separate bump commit and revalidates.
- Workflow concurrency covers scheduled/manual tracker jobs. Direct invocations
  and separate alert-feed writers still lack shared transactional arbitration.

### Undiscoverable Facts

- Intent revalidation: review — reviewed main@932c9d50dffd — since 2026-12-01T18:58:25Z (issue opened) — 7 overlapping, 0 cited by an owner, 2 delivered by this issue — INCOMPLETE: `commands/notify_audit_failure.ts` is not a file at that path on main and no commit since the issue was opened touched it, so it was not checked. Classification: **partially superseded**. Reviewed the listed commits and their PRs through GitHub; the missing path is `worker/deno/commands/notify_audit_failure.ts`, delivered by #5765. `INTENT.md` is absent locally and returned HTTP 404 on main.
- The issue's owner clarification authorises optimistic optional refresh with
  transactional fallback, including intentional PR dependency edits. #5751:
  Enforce dependency minimum age at selection, not by stalling unrelated PRs.
- A live read-only VibeCoder qualification attempt failed for both snapshots:
  `OSV querybatch request failed: fetch failed`. No live clean-scan or fleet
  deployment claim follows from that result.
- The executor instruction explicitly says “Do not delegate.” Independent
  reviewer agents were not dispatched and no reviewer provenance is claimed.
  Graft tools were absent from tool discovery; repository searches were used.

## Evidence

Backend, CLI, workflow and documentation changes; no UI surface changed.

| Scope | Delivery and remaining boundary |
| --- | --- |
| Delivered before this diff | #5765 supplies qualification/tracking; #5805 supplies cross-feed suppression for existing canonical issues. Existing Deno/Rust inventory, transitive-path and retained-yanked tests remain in place. |
| Fix selection | `advisory_fix_suitability.ts` owns semantic ordering. `osv_advisory_scan.ts` queries registry candidates beyond the first fix and verifies them against fresh OSV results; candidate verification failures fail closed. |
| Reconciliation | `advisory_track.ts` verifies local inputs against an immutable current default-branch snapshot, checks freshness before writes, retains historical aliases and earliest first seen, and resolves only verified inventory coverage. |
| Optional refresh | `createBumpDepsRuntimeDeps` saves pending work, uses the existing path safety owner, restores tracked paths and removes only newly created listed paths. Ignored files, other branches, stash, reflogs and local config are not reset. |
| Fleet remainder | Plain Rust fleet audit templates, Cargo feature/exposure comparison, legacy alert adoption, global writer arbitration and live fleet demonstrations remain incomplete. |

```mermaid
flowchart LR
    D[Deliberate working graph] --> S[Checkpoint]
    S --> U[Optional native refresh]
    U -->|rejection| R[Restore snapshot]
    U -->|accepted| B[Separate bump commit]
    R --> Q[Required qualification and quality]
    B --> Q
    F[Verified default-branch inventories] --> A[Fresh advisory scans]
    A --> T[Aliases and inventory coverage]
    T --> I[Update or promote existing issue]
    T -->|complete matching scope| C[Resolve absent advisory]
```

## Acceptance Criteria

No independent Spec review was run because this executor was instructed not to
delegate. The following are implementation assessments, not reviewer verdicts.

- **partial** — Use complete inventories and fresh advisory data on every release-bound non-draft PR (unchanged lockfiles included). Migrate VibeCoder's own audit workflow and reusable fleet patterns; run independent inventories/jobs in parallel; keep scheduled scans to detect disclosures between merges, never as a substitute for PR audit or a deployment gate. Distinguish scanner/registry errors or malformed results from successfully scanned no-fix advisories; errors fail closed. Prefer structured scanner output; do not blanket continue-on-error, ignore IDs indefinitely, or rely on free-text model guesses. — evidence: `worker/deno/tests/audit_config_test.ts`, `worker/deno/tests/advisory_qualify_test.ts`, `worker/deno/tests/osv_advisory_scan_test.ts` — reason: VibeCoder has the required check and parallel inventories; fleet workflow templates/ruleset migration and complete Cargo feature/exposure comparison remain unfinished.
- **partial** — File/reconcile one deduplicated issue per canonical upstream advisory and affected dependency in each affected repo, including low/medium severity and confirmed no-fix cases; alias CVE/GHSA/RUSTSEC IDs, capture affected resolved versions/inventories, source URL, severity, exposure, first seen, verified fixed version (or explicitly none/unknown), fix availability date, remediation deadline per canonical policy, and next review. Reuse existing issues/markers and feeds, do not create an issue per PR or per scan; distinguish internal vulnerabilities and keep sensitive exploit/exposure detail private in public repos. Preserve least privilege: untrusted PR job read-only, issue writes via trusted reporting/scheduled service; no pull_request_target execution of untrusted code or token escalation. — evidence: `worker/deno/tests/advisory_track_test.ts`, `worker/deno/tests/alert_feed_template_test.ts`, `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts` — reason: severity coverage, historical aliases, evidence and fail-closed histories are implemented; pre-existing alert-fingerprint issues are not adopted into the canonical lifecycle, internal/private feed reconciliation is incomplete, and separate writers can still race.
- **partial** — No available fix: report and create/update tracked issue, keep it open, defer repair execution with a recheck date rather than burning agent tokens attempting the impossible. Recheck on subsequent scans/schedule; when a verified fix appears update the SAME issue, clear defer marker, assign actionable severity/priority and remediation deadline under agreed policy. Active exploitation/severe risk escalated for mitigation/owner review even without patch. A verified safe removal/replacement may be proposed and tested. Do not call unknown status no-fix. Fix available: enforce canonical pre-merge remediation rule; normal independent tests/reviews; no forced merges. Close only after fresh evidence default branch inventory is not affected (or verified non-exposure per policy), not just because a PR was opened or a feed became unavailable. — evidence: `worker/deno/tests/advisory_track_test.ts`, `worker/deno/tests/advisory_lifecycle_test.ts` — reason: fresh default-branch evidence, same-issue promotion and conservative closure are protected; priority automation, mitigation escalation beyond issue text and lifecycle integration of other feeds remain incomplete. Numerical deadlines are explicitly undefined under the current contract.
- **partial** — Tests: repeated observations dedup, cross-feed aliases, unfixable finding passes advisory qualification but files issue, newly fixable promotes existing issue, deadline transition, mixed fixable/unfixable findings, unaffected versions, malformed/empty/unavailable feed, no stale results, PR unchanged-lock check required, concurrent filing, safe permissions, no duplicate post-merge validation. Retain SAST/secrets requirements and current supply-chain controls. Document migration and demonstrate on VibeCoder and a representative Deno/Rust fleet repo without blocking current AutoTrader deployment recovery. — evidence: the focused test files below and `docs/ADVISORY-LIFECYCLE.md` — reason: local deterministic Deno/Rust cases and workflow guards are covered; cross-writer concurrency, a policy-defined deadline transition and live fleet merge demonstrations are not established. The live OSV attempt failed closed.

## Standards Review

Independent Standards review was not run under the no-delegation executor
constraint. Self-review checked secret-safe staging, least privilege, shared
owners, additive persisted-marker compatibility, error causes/redaction,
rollback state preservation and existing assertion protection. This is not an
independent clean verdict.

## Test Plan

- Formatter, linter and type check passed for the changed TypeScript files.
  The focused unit command passed 628 tests across the 14 changed test files
  and four existing Cargo/quality regression files on the final code head.
- Selection and production wiring:
  `worker/deno/tests/advisory_fix_suitability_test.ts`,
  `worker/deno/tests/osv_advisory_scan_test.ts`,
  `worker/deno/tests/advisory_qualify_test.ts` cover semantic ordering,
  immature/unknown dates, existing scoped exception rules, later eligible
  patches, vulnerable candidate exclusion and candidate verification outages.
  “qualification reports the selected later eligible registry patch on unchanged
  exposure” drives the qualifier; the tracker promotion test drives its caller.
- Lifecycle and writer evidence:
  `worker/deno/tests/advisory_lifecycle_test.ts`,
  `worker/deno/tests/advisory_track_test.ts` cover legacy marker reads, historical
  aliases, earliest first seen, same-issue promotion, default-byte mismatch,
  branch advancement, missing fields, unknown visibility, public redaction,
  matching/narrower coverage and failed scans. Existing closure fixtures now
  supply verified scope; their resolution assertions remain. The invalid-alias
  parser fixture retains a valid alias beside the invalid one, preserving the
  original whole-marker refusal check after writer validation was added.
- Feed handling:
  `worker/deno/lib/alert_feeds/dependabot_alerts_test.ts`,
  `worker/deno/tests/alert_feed_template_test.ts`,
  `worker/deno/tests/alert_feed_dedup_test.ts` cover four severities, malformed
  and blank responses, explicit empty arrays, failed/truncated histories,
  confirmed issue URLs and write failures with allowed controls. The old
  failed-history-as-empty expectation is intentionally replaced by refusal;
  successful history/dedup assertions remain. The old blank Dependabot output
  expectation now refuses; an explicit empty array remains accepted.
  Mixed severity fixtures now use
  the API's `medium` value and retain the high/critical assertions.
- Refresh and classification:
  `worker/deno/tests/bump_age_audit_test.ts`,
  `worker/deno/tests/bump_deps_test.ts`,
  `worker/deno/tests/bump_deps_phase_test.ts`,
  `worker/deno/tests/deno_path_docs_test.ts`,
  `worker/deno/tests/failure_diagnosis_test.ts` cover mixed known/unknown ages,
  real npm adapter failure causes, credential redaction, refused checkpoints,
  deliberate staged/unstaged/untracked work, checkpoint-error redaction,
  ignored state, staged renames,
  script/age/commit failures and unexpected script commits. The interface rename
  updates existing doubles without dropping assertions. The three prior
  unknown-age pass expectations now refuse, as required by the unknown-result
  policy. Existing age thresholds and internal exemptions remain protected.
- `worker/deno/tests/worker_gate_markers_3735_test.ts`: removed the assertion
  requiring one marker per category, which pinned registry layout rather than
  classification behaviour. Distinct-marker and non-overlap assertions remain.
  Existing per-marker classification/host-fault tests and
  `worker/deno/tests/failure_diagnosis_test.ts` protect the shared category.
  The completed full gate reproduced the obsolete assertion (4 categories,
  7 markers); the focused repair run passed 308 tests, including
  `worker/deno/tests/worker_gate_marker_rule_3735_test.ts`.
- Existing caller regressions passed:
  `worker/deno/tests/cargo_candidate_eligibility_test.ts`,
  `worker/deno/tests/advisory_yanked_retention_test.ts`,
  `worker/deno/tests/quality_gate_bump_audit_history_test.ts`,
  `worker/deno/tests/quality_gate_phase_bump_audit_test.ts`. The last two protect
  the retained bump-revert/revalidation path and unrelated failure handling.
- Workflow validation:
  `worker/deno/tests/audit_config_test.ts` retains the existing permissions,
  unchanged-lockfile qualification and no-post-merge guards; adds parallel
  inventory, cancellation, exclusion and directory/environment
  rejection cases. Corpus: all 16 workflow files on base and head were examined;
  one is applicable and 15 explicitly not applicable. The base audit has five
  missing matrix invariants, the head has none; observed false positives and
  false negatives were zero for that known applicable case. File-scoped Actions
  checks reported no findings for the changed audit workflow. All five existing
  action pins were resolved through GitHub and matched their version comments.
  No archive prose
  corpus applies to this YAML validator.
- Regression evidence: copied the current tests into a disposable worktree at
  `origin/main` (`932c9d50dffd`) with base production code. New history,
  selection, coverage and freshness cases failed there. A separate focused
  rollback run reached the attempted refresh and reproduced `1.2.0` instead of
  the saved deliberate `1.1.0` graph; the unexpected script commit was accepted
  on base. Those cases pass on this branch. Failures from renamed old doubles
  in the broad base run are not claimed as behavioural reproduction.
- Rule/docs sweep checked dependency severity, optional refresh, publication
  ordering and unknown-result wording across standards, injected coding/CI
  prompts and operator docs. Related policy owners remain
  `CODING-STANDARDS.md`, `SECURITY.md`, `prompts/coding_guidelines/prompt.md`
  and `prompts/ci_fix/prompt.md`; #5751 already aligns their contract. Applied
  the edited alert-feed rules to this diff and its examples: dependency
  low/medium findings are included, code-scanning remains high/critical,
  failed histories refuse filing, and unavailable feeds remain explicit notes.

- `deno task pr-summary-check` passed closure, prompt scrubbing, result
  placeholders and issue-reference checks. It blocked independent two-axis
  review because no reviewer agents were run under the explicit no-delegation
  instruction. Review provenance and verdicts were not fabricated.

## Merge verification

The complete quality result is **unverified on the final head**. A completed
run reported 38,365 passed, one failed and four ignored tests in its parallel
pass, then skipped the serial pass because of that failure. The failure was the
category-cardinality assertion repaired above; the focused repair suite passes.
The final full rerun was stopped during its unit suite when the worker's
`.vibe-run-budget.md` ordered wind-down. It had passed completeness, workflow
hygiene, Mermaid, Markdown lint, SAST, secret scanning and ruleset checks.
Configuration integration and Checkov were reported skipped, not passed.

<!-- vibe-quality-gate-skipped reason="budget" detail="complete final run unavailable: interrupted during unit suite at worker wind-down" -->

Resume from commit `5b9e7d12`. Run `timeout 900 ./quality.sh < /dev/null` from
the repository root with sufficient runway, then reconcile the acceptance gaps
above. No PR was created over the incomplete gate. Independent Spec/Standards
reviews remain blocked by the executor's explicit no-delegation instruction;
the summary checker reports that block rather than fabricated provenance.

The checkpoint-refusal path currently shares `rejected_by_script` and the
existing bump-script rejection reporting/streak path; its reporting semantics
remain part of the refresh lifecycle work to reconcile. Fleet templates,
legacy alert adoption, global writer arbitration and full native graph
compatibility also remain unfinished. No issue was filed for this remainder.

Security self-check: new GitHub response fields are validated; Git operations
use argument arrays and the existing path-safety owner; public tracking bodies
withhold inventory/exposure details; tracker errors and publication-age and
checkpoint refusal reasons redact credentials. No token scope, external
dependency or path-confinement guard was added by this change.
The marker change reads the old persisted shape and tests its migration.

Issue provenance additionally checked: #3735: Fleet PRs add failure reasons
that quote tool or agent output without a leading worker marker every
classifier checks first, so the quoted text picks the category
(VibeCoder#3440, #3716).

Skipped/not checked: the completed final quality gate, independent reviews,
successful live OSV qualification and fleet demonstrations. Remaining risks are
the implementation gaps named above; CI, merge and deployment are unverified.
