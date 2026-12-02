## Summary

The self-heal recovery decision (PR #5732) was read only in the execute phase,
after the claim. The adaptive claim floor (Issue #245) could therefore hold an
issue whose repeated, unchanged timeouts mean its next run will hand it to
planning before any billed agent call, waiting cycle after cycle for a
full-execute runway that run never uses. The floor now reads the same decision
before claiming, through one rule owner (`decideSelfHealFromThread`), and a
`decompose` verdict claims with no adaptive floor. Several criteria are still
partial (see below). Part of #5726.

## Spec

### Intent and Rationale

- The issue asks for oversized work to be identified from run history before
  claiming as well as before resuming. The claim floor already reads the same
  fleet-authored release comments, so it reuses the existing decision rather
  than a second rule.
- A run that decomposes ends early (`self_heal_decomposed`) before the agent
  call, so demanding three quarters of an execute budget for it only delays the
  decomposition.

### Essential Design Decisions

- One owner: `decideSelfHealFromThread` in
  `worker/deno/lib/self_heal_recovery.ts` filters fleet comments, matches
  long-job labels, works out whether the planning hand-off is available and
  calls `decideSelfHealRecovery`. `loadSelfHealDecision` (execute phase) and
  `fetchIssueClaimEvidence` (claim time) both call it. Only `decompose` is used
  at claim time; every other verdict leaves the floor as before.
- The claim-time read can be stale; the execute phase re-reads the decision and
  is what hands off. If that hand-off is then refused or fails, the run falls
  back to `narrow-scope` on whatever runway is left, and the hard-cap kill
  preserves the work. This trade-off is accepted: the hand-off conditions
  (`work-on` anchor, no prior hand-off marker) are the same ones the claim-time
  read checks.
- The claim lookup now requests `labels,comments,body`; `body` carries the
  analysis-only marker (`hasAnalysisOnlyMarker`, the same check the execute
  phase uses). A reply without a `body` string is a lookup error, so the claim
  proceeds on the plain floor and the error is logged.
- A floor dropped this way logs one line,
  `[adaptive-floor] <repo>#<n>: no adaptive floor — <evidence>`, so the claim is
  not silent.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@778ef3bfde2b — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable** (resumed after PR
  #5732 merged as `Part of #5726`).
- The Fable-tier reviewer sub-agents failed with HTTP 429 ("You've reached your
  Fable limit"); both reviews were re-run on Opus.

## Evidence

Backend-only change; no UI file is touched.

```mermaid
flowchart TD
    C["Claim candidate"] --> L["gh issue view --json labels,comments,body"]
    L --> D["decideSelfHealFromThread<br/>(one rule owner)"]
    D -->|decompose| N["Claim with no adaptive floor<br/>log [adaptive-floor] … no adaptive floor"]
    D -->|resume / narrow-scope / proceed / defer-external| F["Adaptive floor as before (#245)"]
    N --> E["Execute phase re-reads the decision"]
    E -->|hand-off applied| P["Planning hand-off before any agent call"]
    E -->|hand-off refused| R["narrow-scope note on the runway left"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - two unchanged timeouts with the planning anchor decompose before any agent call`,
  `worker/deno/tests/run_core_adaptive_claim_test.ts::adaptive claim #5726 - a doomed slice still claims when the next run decomposes before any agent call`
  — reviewer: partial — reason: claim time now reads the decision, but only its
  `decompose` verdict; slow checks have no category of their own and remaining
  acceptance criteria are not an input.
- **partial** — Resume useful checkpoints from the exact issue branch; never
  restart from scratch when valid WIP exists. Give productive runs the existing
  bounded runway where available; do not remove hard limits or multiply token
  budgets indiscriminately. — evidence:
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - productive timeouts (changing fingerprints) keep the floor`
  — reviewer: met — reason: the reviewer judged it met on the base code (resume
  and WIP preservation from PR #5732 and earlier); this diff only shows
  productive runs keep the existing floor and adds no new runway evidence, so it
  is not recorded as delivered here.
- **partial** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/lib/self_heal_recovery.ts::buildSelfHealPlanningReason` —
  reviewer: partial — reason: carrying every criterion, reusing children and PRs
  and keeping atomic changes whole are asked of planning in the hand-off reason;
  no code verifies them.
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/lib/self_heal_recovery.ts::decideSelfHealFromThread` — reviewer:
  partial — reason: `defer-external` is logged only and relies on the existing
  transient cooldown, not event-driven backoff; no owner-question path exists.
- **partial** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - an analysis-only issue is never decomposed`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts` — reviewer: partial —
  reason: no #5726 test for a dependency-blocked issue (the existing
  `isDependencyBlocked` gate covers it) and no concurrent-claim test.
- **met** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `DESIGN-PRINCIPLES.md` (Repeated timeouts change the recovery, not
  the host), `docs/workflows/issue-processing.md` (Repeated timeouts change the
  recovery (Issue #5726)), `docs/CONFIGURATION.md` (Adaptive claim floor) —
  reviewer: met
- **unrequested** — a `gh issue view` reply without a `body` string now discards
  all claim evidence (`lookupError`) instead of returning the label and comment
  evidence — reviewer: unrequested — reason: the format guarantees the key, so
  its absence is a malformed reply under the fail-loud standard; the caller
  already logs a lookup error and claims on the plain floor.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Nothing exists only for a test to read: the new claim evidence
  phrase reached no production output, only a test — evidence:
  `worker/deno/lib/claim_runway_evidence.ts:129` — reason: fixed in this diff
  (`deferClaimForAdaptiveFloor` in `worker/deno/lib/run_core.ts` logs it, and
  `docs/CONFIGURATION.md` names the log line)
- **violation** — A test must be able to fail on the wrong input: an added "flag
  absent" assertion used a fixture that could never decompose — evidence:
  `worker/deno/tests/claim_evidence_lookup_test.ts:61` — reason: fixed in this
  diff (assertion removed; the #5726 tests cover the flag)
- **clean** — fail loud on the missing `body` key, one owner per rule
  (`decideSelfHealFromThread`), the inline copy in `loadSelfHealDecision`
  removed, `claimLongJobLabels` passed on both paths, existing tests still reach
  their assertions after the new `body` check, negative tests carry the
  forbidden input, docs agree with `execute_phase.ts`, Australian English; no
  rule in `CODING-STANDARDS.md` is worded "by review only", and the
  review-directed rules (dummy and "how" tests, test-only members, check where
  you insert) were checked.

## Test Plan

- `worker/deno/tests/claim_evidence_lookup_test.ts`: six new tests through
  `fetchIssueClaimEvidence` with a real attempt tally built by
  `formatAttemptBlock`: two unchanged timeouts with `work-on` set the flag; a
  prior planning hand-off, an analysis-only body, a tally by an untrusted author
  and changing fingerprints each leave it unset; a reply with no `body` is a
  lookup error naming `body`. Existing tests edited: `body` added to three
  payloads so they pass the new check and still reach their assertions (no
  assertion removed); the "one gh call" test also asserts the requested fields
  are `labels,comments,body`.
- `worker/deno/tests/claim_runway_evidence_test.ts`: a
  `decomposeBeforeAgentCall` verdict claims with 900 s left and required runway
  0; the same evidence without the flag is refused (control).
- `worker/deno/tests/run_core_adaptive_claim_test.ts`: the #245 doomed-slice
  scenario plus the flag is claimed and logs exactly one `no adaptive floor`
  line; the existing "an evidenced issue claims once the runway can host an
  execute" test also asserts no such line for a plain claim.
- `worker/deno/tests/self_heal_recovery_5726_test.ts`:
  `decideSelfHealFromThread` returns `decompose` with the `work-on` anchor and
  `narrow-scope` without it.
- Red runs before the fixes: the new lookup tests (a) and (e), the
  `decideAdaptiveClaim` test and the run_core log assertion failed; the negative
  lookup tests passed already, as expected, since the flag did not exist.
- Touched test files, on the final head:
  `deno task test:unit tests/claim_runway_evidence_test.ts tests/claim_evidence_lookup_test.ts tests/self_heal_recovery_5726_test.ts tests/run_core_adaptive_claim_test.ts tests/execute_phase_self_heal_5726_test.ts`
  (from `worker/deno`): 73 passed, 0 failed on b333d85b8.
- `./quality.sh < /dev/null` on b333d85b8:
  `Result: PASSED (with skipped
  checks)` — config integration and checkov
  skipped.
