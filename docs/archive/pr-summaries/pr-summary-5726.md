# PR Summary — Issue #5726

## Summary

Before this change, two or more execute-phase timeouts with unknown progress on
an issue with no size signal returned `proceed`. Progress is unknown when the
newest two did not record two different work fingerprints, usually because one
recorded none. `proceed` sends the same full-size prompt to another host, which
criterion 4 rules out. `decideSelfHealRecovery` now returns `narrow-scope` for
this case. It never returns `decompose`, because unknown progress is no evidence
for a split. Further such timeouts climb the existing narrow-scope rungs.

The rule compares execute-phase timeouts only, so a check-phase timeout between
them cannot hide progress. When the two execute fingerprints on either side of a
check-phase timeout differ, the result is `resume`. That check now runs before
the size rule, so it holds on a long-job or `too_complex` issue too: those
issues used to decompose. Event-driven backoff for external stalls is still not
done. Part of #5726.

## Spec

### Intent and Rationale

- Earlier PRs (#5732, #5750, #5756, #5771) kept `proceed` for fingerprint-less
  timeouts with no size signal, so that productive work would not be split.
  `narrow-scope` changes the prompt without splitting the issue, so it keeps
  that protection (Issue #4147: scope alone never splits) and still avoids
  repeating the same prompt.
- A timeout that preserves work or resumes a branch records a fingerprint
  (`run_wip_preservation.ts`). A fingerprint-less execute timeout is therefore a
  fresh run that kept nothing, a failed `git ls-tree`, a token cut by the
  900-character bound, or a tally entry from before fingerprints shipped.

### Essential Design Decisions

- Execute-phase progress around a check-phase timeout
  (`[FP1, quality_gate,
  FP2]`) resumes before the size rule is read, the same
  as for `demonstrated` progress: productive progress outranks a size signal.
  The new unknown-progress rule runs after the size-signal rule, so a long-job
  label or a `too_complex` verdict with no demonstrated progress still
  decomposes. The all-met override still turns it into the closing-only
  `narrow-scope` (`narrowOrSplit`).
- The rung count is the number of consecutive pairs of execute-phase timeouts,
  counted back from the newest, that did not record two different fingerprints.
  `progressed()` is the one check for "both defined and different", and
  `demonstrated` uses it too.
- For this rule the escalation paragraph is headed "Earlier timeouts showed no
  progress", not "Earlier narrowed runs changed nothing". Timeouts from before
  this change ran as `proceed`, not narrowed. The shared rung text (for example
  "The smaller slice changed nothing either") is unchanged, so on the first run
  after deploy it can name a narrowed run that never happened. That costs prompt
  text only.
- Criterion 4's event-driven backoff for external stalls is not in this diff.
  `defer-external` is still decided and logged only.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@fc8837cda5a7 — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The branch started
  from main at fc8837cda, which already contains #5771.
- The defined `spec-reviewer` and `standards-reviewer` agents failed with
  "You've reached your Fable limit" (HTTP 429). The same briefs then ran as
  general-purpose `opus` agents, on the diff before the review-fix commit
  6ad5ad993. After the pre-PR verifier's findings, a general-purpose `opus` spec
  reviewer re-reviewed criteria 1, 2 and 4 at head 88484a02d.

## Evidence

This is a backend change, so there is no UI to show. The behaviour is covered by
deterministic unit tests and one execute-phase wiring test.

```mermaid
flowchart TD
    T["2+ execute-phase timeouts, no unchanged pair"] --> C{"newest two execute fingerprints both defined and different?"}
    C -->|yes, progress behind a check-phase timeout, size signal or not| R["resume the exact branch"]
    C -->|no| S{"long-job label or too_complex?"}
    S -->|yes| D["decompose (existing size rule)"]
    S -->|no, progress unknown| A{"PR summary all met?"}
    A -->|yes| CL["closing-only narrow-scope"]
    A -->|no| N["narrow-scope, never decompose; rungs climb per stalled pair"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a check-phase timeout between execute timeouts does not hide their progress (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::clarity too_complex plus two fingerprint-less timeouts decomposes; a plain body narrows (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts` — reviewer: met (re-review
  of head 88484a02d; the earlier review said partial because productive progress
  behind a check-phase timeout was misread, and that case now resumes with and
  without a size signal)
- **met** — Resume useful checkpoints from the exact issue branch; never restart
  from scratch when valid WIP exists. Give productive runs the existing bounded
  runway where available; do not remove hard limits or multiply token budgets
  indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a check-phase timeout between execute timeouts does not hide their progress (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::two execute-phase timeouts with unknown progress narrow instead of re-running the same prompt (Issue #5726)`
  — reviewer: met (re-review of head 88484a02d: `[FP1, quality_gate, FP2]`
  resumes with a long-job label, with `too_complex` and with neither, and the
  test asserts all three)
- **met** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a slow check stays a resume and a size signal still decomposes (Issue #5726)`,
  `worker/deno/tests/self_heal_completion_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts` — reviewer: met
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::two execute-phase timeouts with unknown progress narrow instead of re-running the same prompt (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::unknown-progress timeouts climb the rungs from the last pair that showed progress (Issue #5726)`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - two fingerprint-less timeouts with no size signal narrow the scope without a hand-off (Issue #5726)`
  — reviewer: met (re-review of head 88484a02d; the earlier review and the
  pre-PR verifier said partial) — reason: kept `partial` because the
  event-driven part is not delivered. External stalls other than setup faults
  (`defer-external`) are still only logged and left to the existing time-based
  cooldown. Event-driven backoff for them is not done.
- **met** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts`,
  `worker/deno/tests/self_heal_claim_gates_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts`,
  `worker/deno/tests/self_heal_completion_5726_test.ts` — reviewer: partial —
  reason: the reviewer found one untruthful piece of evidence, which is now
  fixed. A false escalation claim behind a check-phase timeout is covered by the
  check-phase test. The heading claim is covered by the rungs test, which
  asserts "Earlier timeouts showed no progress".
- **met** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `DESIGN-PRINCIPLES.md`, `docs/workflows/issue-processing.md` —
  reviewer: met
- **unrequested** — the "on a issue" → "on an issue" grammar fix in
  `DESIGN-PRINCIPLES.md` — reviewer: unrequested — reason: the sentence was
  already being edited for this rule.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new case re-reads the text it now reaches: the
  unknown-progress decision reached the "Earlier narrowed runs changed nothing"
  heading and the "previous slice was still too large" verdict, and both can be
  false for it — evidence: `worker/deno/lib/self_heal_recovery.ts:588` — reason:
  fixed in this diff (6ad5ad993 gives `progressUnknown` its own heading and
  verdict, and the rungs test asserts both)
- **clean** — These review-enforced rules were checked and found compliant:
  Australian English; nothing exists only for a test to read (`progressUnknown`
  is read by `buildNarrowScopeBaseNote`); a new branch must be reachable by the
  input it exists for; a new path to an existing outcome keeps its guards (the
  all-met override through `narrowOrSplit`); every changed call site has a test
  that goes red without it; replacing a rule deletes the old one, and both docs
  and the module header were updated; no dummy or "how" tests. The reviewer
  confirmed that each edited expectation still fails without the new code. It
  also noted optionally that the `stalled` loop restated the "both defined and
  different" rule. That is fixed: `progressed()` is shared.

## Test Plan

- Added, in `worker/deno/tests/self_heal_recovery_5726_test.ts`:
  - "two execute-phase timeouts with unknown progress narrow instead of
    re-running the same prompt (Issue #5726)". The planning hand-off is
    available, so a wrong split would show as `decompose`. Controls: one timeout
    resumes, FP1→FP2 resumes, FP1→FP1 decomposes.
  - "unknown-progress timeouts climb the rungs from the last pair that showed
    progress (Issue #5726)".
  - "a check-phase timeout between execute timeouts does not hide their progress
    (Issue #5726)".
  - "an all-met branch with unknown-progress timeouts narrows to the closing
    deliverables (Issue #5726)".
  - "a slow check stays a resume and a size signal still decomposes (Issue
    #5726)".
- Added, in `worker/deno/tests/execute_phase_self_heal_5726_test.ts`:
  "execute_phase self-heal - two fingerprint-less timeouts with no size signal
  narrow the scope without a hand-off (Issue #5726)". It goes through
  `workOnIssueExecuteClaude` and asserts the recovery note is in the agent
  prompt, that no label is added and no comment is posted, and that one timeout
  adds no note.
- Edited expectations in existing tests. Each `proceed` became wrong because
  criterion 4 says "When unchanged, choose a different supported recovery ...
  not the same prompt on another host":
  - "old-shape attempts without a fingerprint never decompose":
    `[timeout(), timeout()]` and `[timeout(), timeout(FP1)]` changed from
    `proceed` to `narrow-scope`. The protection the title names (never
    decompose) remains: `base` has the planning hand-off available, so a split
    would return `decompose` and fail.
  - "escalation names the missing fingerprint instead of a work code span":
    three fingerprint-less timeouts changed from `proceed`/0 to
    `narrow-scope`/2. The hand-built-decision assertions are unchanged, and the
    never-decompose property is covered by the new tests above.
  - The clarity test was renamed from "… a plain body proceeds" to "… a plain
    body narrows". The plain body changed from `proceed` to `narrow-scope`. The
    `too_complex` body still asserts `decompose`.
- The check-phase test now also runs `[FP1, quality_gate, FP2]` with a long-job
  label and with a `too_complex` verdict and asserts `resume`. It also runs
  `[FP1, quality_gate, FP1]` under each and asserts `decompose`, so unchanged
  work still splits.
- Red run against the base-branch lib (fc8837cda), using the head test files:
  `deno test -A --no-check tests/self_heal_recovery_5726_test.ts tests/execute_phase_self_heal_5726_test.ts`
  gave `FAILED | 61 passed | 8 failed`. There are nine new or edited tests:
  three edited and five new in `self_heal_recovery_5726_test.ts`, and one new in
  `execute_phase_self_heal_5726_test.ts`. Eight fail on the base. The ninth, "a
  slow check stays a resume and a size signal still decomposes", is a control
  that passes on the base by design.
- Red run for the size-signal fix: the same command with the head test files
  against the previous head's lib (05a2a063a) gave
  `FAILED | 68 passed | 1
  failed`, and the failing test is the check-phase
  test.
- Green run on the final head (c88b67971, code as of 88484a02d):
  - The self-heal test files (`self_heal_recovery_5726_test.ts`,
    `execute_phase_self_heal_5726_test.ts`, `claim_evidence_lookup_test.ts`,
    `self_heal_claim_gates_5726_test.ts`, `self_heal_completion_5726_test.ts`,
    `self_heal_concurrent_claim_5726_test.ts`,
    `run_core_adaptive_claim_test.ts`) passed: `ok | 111 passed | 0 failed`.
  - The full `./quality.sh < /dev/null` passed with skipped checks. Config
    integration and checkov were skipped because neither is configured in the
    container.
