# PR Summary — Issue #5726

## Summary

When the newest attempt on an issue is an external stall (`host-disk`,
`rate-limit`, `killed`, a setup-phase timeout and the like), the self-heal
decision returned `defer-external` at once. The execute phase treats that as a
plain run, so the timeouts before the stall were ignored. Unchanged or
unknown-progress work was sent the same full-size prompt again on the next host,
which criterion 4 forbids. This issue's own tally has that shape: `host-disk`
releases with an unchanged `work=6b32728e3da0`.

`decideSelfHealRecovery` now skips the trailing external stalls and
fleet-stopped runs and decides the recovery the earlier attempts call for. When
that recovery is `decompose` or `narrow-scope`, it stands. When the stalled run
recorded a work fingerprint different from the earlier timeouts' newest one,
that is progress, so the decision is `defer-external`, or `resume` when a
fleet-stopped release is last. The recovery carries the newest work fingerprint
recorded, so an open draft PR cannot excuse the next unchanged timeout. No new
cooldown, backoff or retry is added. Closes #5726.

## Spec

### Intent and Rationale

- An external stall is not caused by the issue, so it must not erase the
  evidence of the issue's own earlier timeouts. The rest of the rule already
  skipped stalls when counting timeouts; only the newest-stall early return did
  not.
- Event-driven backoff for external dependencies already exists at the host, and
  the issue forbids a duplicate retry mechanism. The host claim gates stop
  claiming until the condition clears: host disk (`run_core.ts`, Issue #226),
  work volume (Issue #229), and the quota pause until the reset time (Issue
  #342). This change sends work that did not change to a different recovery and
  leaves the pacing to those gates.

### Essential Design Decisions

- The stall branch re-runs `decideSelfHealRecovery` on the attempts with the
  trailing `external` and `released` attempts trimmed, using the same `skipped`
  predicate as the timeout run. There is one rule owner, and the claim-time
  floor (`claim_evidence_lookup.ts`) gets the same answer through
  `decideSelfHealFromThread`.
- Only `decompose` and `narrow-scope` override `defer-external`. `resume` and
  `proceed` change nothing in the prompt, so the existing `defer-external` log
  and its tests stay as they were.
- A stall whose own fingerprint differs from the earlier timeouts' newest one is
  progress, judged by the shared `progressed` helper (both fingerprints present
  and different). Unknown progress keeps the earlier recovery.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@41d8513fc76a — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The earlier PRs for
  this issue (#5771, #5773) are already on the base. This PR finishes the
  remaining part of criterion 4.
- The named `spec-reviewer` and `standards-reviewer` agents failed with "You've
  reached your Fable limit" (HTTP 429). The same briefs ran as general-purpose
  Opus sub-agents.

## Evidence

Backend-only change. Earlier test results below apply to the named revisions;
the scheduled-release regression is added in the review follow-up and awaits CI.

```mermaid
flowchart TD
    S["Newest attempt is an external stall or fleet release"] --> T["Trim trailing external and<br/>fleet-stopped attempts"]
    T --> P["prior = decision on the earlier attempts"]
    P --> G{"Stall recorded a different<br/>work fingerprint?"}
    G -->|"yes: progress"| D["defer-external or resume,<br/>carries the newest fingerprint"]
    G -->|"no"| Q{"prior is decompose<br/>or narrow-scope?"}
    Q -->|"yes"| K["prior stands, plus one evidence line<br/>naming the skipped stall"]
    Q -->|"no"| D2["defer-external or prior decision,<br/>carries the newest fingerprint"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::an external stall that changed the work shows progress, so the earlier split no longer applies (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::an external stall after unproductive timeouts keeps their recovery instead of re-sending the prompt (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive external stalls followed by fleet releases keep their progress (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts` — reviewer: partial —
  reason: the re-review's only gap was that progress recorded by a trailing
  stall was ignored. 392ca13df fixes it, and the first test above asserts it
  (`[timeout A, timeout A, killed B]` → `defer-external` carrying B).
- **met** — Resume useful checkpoints from the exact issue branch; never restart
  from scratch when valid WIP exists. Give productive runs the existing bounded
  runway where available; do not remove hard limits or multiply token budgets
  indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::an external stall after unproductive timeouts keeps their recovery instead of re-sending the prompt (Issue #5726)`
  (productive control stays `defer-external`), plus
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive external stalls followed by fleet releases keep their progress (Issue #5726)`
  (shared thread decision resumes) — reviewer: met
- **met** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/self_heal_completion_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::an external stall after unproductive timeouts keeps their recovery instead of re-sending the prompt (Issue #5726)`
  — reviewer: met
- **met** — Fingerprint repeated failures and progress. When unchanged, choose a
  different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - an external stall after fingerprint-less timeouts still narrows the scope (Issue #5726)`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - an external stall does not let an open draft PR excuse a repeated unchanged timeout (Issue #5726)`,
  `worker/deno/lib/self_heal_recovery.ts` (external-stall branch); the
  event-driven pacing for external stalls is the existing host claim gates in
  `worker/deno/lib/run_core.ts` (host disk Issue #226, work volume Issue #229,
  quota pause Issue #342), as the issue forbids a duplicate retry mechanism —
  reviewer: met
- **met** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts`,
  `worker/deno/tests/self_heal_claim_gates_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts`,
  `worker/deno/tests/self_heal_completion_5726_test.ts` — reviewer: met
- **met** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `DESIGN-PRINCIPLES.md` (prose and flowchart),
  `docs/workflows/issue-processing.md` (decision-table row and the open-PR
  shortcut bullet) — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — DRY, one owner per rule: the trailing-stall trim restated the
  `skipped` predicate instead of calling it — evidence:
  `worker/deno/lib/self_heal_recovery.ts:276` — reason: fixed in this diff
  (7d4476009 hoists `skipped` and the loop calls it; 392ca13df also hoists
  `progressed` to one module-level copy)
- **clean** — Australian English; a code change owes a docs change (module
  header, `DESIGN-PRINCIPLES.md`, `docs/workflows/issue-processing.md`, and
  `docs/CONFIGURATION.md` still accurate since claim time uses only
  `decompose`); twinned rule (claim time and execute phase share
  `decideSelfHealFromThread`); a new path to an existing outcome keeps its
  guards (the recursion reuses the full decision, so the analysis-only and
  all-met guards still apply); every outcome of the new branch is tested; a test
  must be able to fail on the wrong input (same versus different fingerprint
  fixtures); no dummy or "how" tests; nothing exists only for a test to read;
  temp directories via `Deno.makeTempDir`; no existing expectation changed, and
  the reviewer saw every new test fail with the base `self_heal_recovery.ts`.

## Test Plan

- Added to `worker/deno/tests/self_heal_recovery_5726_test.ts`:
  - "an external stall after unproductive timeouts keeps their recovery instead
    of re-sending the prompt (Issue #5726)" covers `decompose` and
    unknown-progress `narrow-scope` behind `host-disk`, several trailing stalls,
    a trailing `scheduled-release`, and controls. The productive, single-timeout
    and delivered-reset controls stay `defer-external`, and
    `[timeout A, host-disk]` carries fingerprint A.
  - "an external stall that changed the work shows progress, so the earlier
    split no longer applies (Issue #5726)": a stall fingerprint that differs
    gives `defer-external` carrying it, an unknown-progress narrow-scope keeps
    the stall's fingerprint, and an equal fingerprint still decomposes.
- Added to `worker/deno/tests/execute_phase_self_heal_5726_test.ts`:
  - "execute_phase self-heal - an external stall after fingerprint-less timeouts
    still narrows the scope (Issue #5726)". It goes through the real execute
    phase: the prompt carries the narrow-scope note and names `host-disk`, and
    no label or comment is posted.
  - "execute_phase self-heal - an external stall does not let an open draft PR
    excuse a repeated unchanged timeout (Issue #5726)". It goes through the
    open-PR shortcut: an unchanged run fails as a timeout after two timeouts and
    a stall, after one timeout and a stall, and after a stall that recorded the
    run's work. The controls with other work continue.
  - `resumedTimeoutRun` gains an optional `thread` argument. Existing callers
    are unchanged.
- No existing assertion was edited or removed.
- Red against the base `self_heal_recovery.ts`: each new test failed (for
  example, `defer-external` where `decompose` was expected, and the prompt was
  `mock prompt` without the recovery note).
- Green on head 392ca13df: the six self-heal and claim-evidence test files, 100
  passed and 0 failed.
- `./quality.sh < /dev/null` on head 392ca13df: Result: PASSED (with skipped
  checks). Config integration was skipped (no `.config.json`) and checkov was
  skipped (not on PATH; the CI checkov job stays authoritative).
