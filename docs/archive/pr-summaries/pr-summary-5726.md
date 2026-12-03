# PR Summary — Issue #5726

## Summary

This continues the self-heal work that #5732, #5750 and #5756 merged. It closes
the gaps the last summary left in criteria 1 and 4:

- The clarity assessment's `too_complex` verdict (the existing
  `analyseIssueClarity`) is now a size signal next to the long-job labels.
- The PR summary in the checkout feeds the classification. A branch whose
  closure block records every assessed criterion met narrows to a closing-only
  run instead of being decomposed into sub-issues.
- A timeout is classified by the phase it stopped in. A setup-phase timeout is
  an external stall with no cooldown. A check-phase timeout resumes only when
  the work changed. Unchanged check-phase timeouts, fingerprint-less ones
  included, split instead of resuming the same prompt forever.

Part of #5726.

## Spec

### Intent and Rationale

- The last summary recorded three gaps. The clarity assessment was never
  consulted. The remaining criteria shaped only the prompt note, never the
  classification. A slow check that timed out looked like an execute timeout.
- Each signal reuses an existing mechanism: `analyseIssueClarity`,
  `parseClosureEntries` through `remainingCriteriaFromSummary`, and the attempt
  tally's phase. Nothing infers size from elapsed time, and no new scheduler,
  label or cooldown is added.

### Essential Design Decisions

- Scope alone never splits an approved issue (Issue #4147). A `too_complex`
  verdict, like a long-job label, needs at least two execute-phase timeouts
  without demonstrated progress. One timeout resumes and none proceeds.
- An all-met branch narrows (`closingOnly`) and never resumes. Resuming would
  send the same prompt to another host, which the issue rules out. The
  closing-only note has its own escalation text, because the slice rungs assume
  work remains.
- The summary read is whatever `pr-summary-<N>.md` the checkout holds, which can
  be a copy an earlier merged PR left on the default branch. At claim time there
  is no checkout, so the criteria are unknown. A claim-time `decompose` that the
  execute phase narrows runs on whatever runway is left, like the existing
  stale-read fallback.
- A claim-time reply without a `title` string is a lookup error, as a missing
  `body` already was. The claim then proceeds on the plain runway floor, which
  follows "Never Fail Silently".

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@3d6165ced692 — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The issue names no
  file, so only INTENT.md was checked. Earlier PRs #5732, #5750 and #5756
  delivered part of the issue, and this PR builds on them.
- The quality-gate path records no work fingerprint, so a real `quality_gate`
  timeout usually carries no `work=`. That is why repeated fingerprint-less
  check-phase timeouts get their own escalation rule.
- The two independent reviewers had to run as general-purpose `opus` agents. The
  defined `spec-reviewer` and `standards-reviewer` agents failed with "You've
  reached your Fable limit" (HTTP 429).

## Evidence

Backend-only change: no UI files. The tests are named under Test Plan.

```mermaid
flowchart TD
    T["Attempt tally (phase + work fingerprint)"] --> S{"Newest counted attempts"}
    S -->|"setup-phase timeout"| X["defer-external, no cooldown"]
    S -->|"unchanged fingerprint, or 2+ check-phase timeouts without progress"| SP{"Split"}
    S -->|"one check-phase timeout, or changed fingerprint"| R["resume"]
    S -->|"long-job label or too_complex clarity, 2+ execute timeouts without progress"| SP
    SP -->|"checkout PR summary: all assessed criteria met"| C["narrow-scope, closing-only note"]
    SP -->|"planning available"| D["decompose"]
    SP -->|"planning unavailable"| N["narrow-scope, slice rungs"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::clarity too_complex plus two fingerprint-less timeouts decomposes; a plain body proceeds (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a timeout is classified by the phase it stopped in (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - a too_complex body with two fingerprint-less timeouts decomposes before any agent call`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - a branch whose summary records every criterion met narrows instead of splitting (Issue #5726)`
  — reviewer: met
- **partial** — Resume useful checkpoints from the exact issue branch; never
  restart from scratch when valid WIP exists. Give productive runs the existing
  bounded runway where available; do not remove hard limits or multiply token
  budgets indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a check-phase timeout resumes unless its fingerprint repeats (Issue #5726)`
  — reviewer: partial — reason: at claim time the branch criteria are unknown. A
  claim-time `decompose` drops the runway floor, and the execute phase can then
  narrow an all-met branch on the reduced runway that is left.
- **partial** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - a too_complex issue with two fingerprint-less timeouts decomposes (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::the closing-only note drops the slice paragraph and its escalation avoids the rungs (Issue #5726)`
  — reviewer: partial — reason: the reviewer found that the all-met branch
  reused the slice note ("Raise it as `Part of #N`"); it now gets the
  closing-only note. What remains: planning's coverage gate
  (`plan_coverage_gate.ts`) checks that each listed ask is covered, but nothing
  checks that the table lists every original criterion.
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::fingerprint-less repeated slow checks split instead of resuming forever (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a check-phase timeout resumes unless its fingerprint repeats (Issue #5726)`
  — reviewer: partial — reason: the reviewer found that repeated
  fingerprint-less check-phase timeouts resumed forever; this is fixed in this
  diff. Still outstanding: `defer-external` keeps the time-based cooldown, with
  no event-driven backoff, and the terminal rung (or the closing-only
  escalation) repeats for every later host.
- **met** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::repeated no-progress timeout decomposes, or narrows without a hand-off`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::analysis-only issue is never decomposed`,
  `worker/deno/tests/self_heal_claim_gates_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts`,
  `worker/deno/tests/self_heal_completion_5726_test.ts` — reviewer: met
- **met** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `docs/workflows/issue-processing.md` (the "Repeated timeouts change
  the recovery" rule table and Decision bullet), `DESIGN-PRINCIPLES.md`
  ("Repeated timeouts change the recovery, not the host" and its chart) —
  reviewer: met
- **unrequested** — the worker-written handover note
  `docs/archive/handover/issue-5726.md` — reviewer: unrequested — reason: the
  worker committed it when an earlier run was parked at the host disk floor;
  such notes are kept in the archive.
- **unrequested** — a claim-time reply without `title` is a lookup error —
  reviewer: unrequested — reason: the title is an input to the clarity verdict,
  and a missing key the request guarantees must fail loud.
- **unrequested** — the shortened `DESIGN-PRINCIPLES.md` chart label
  ("Analysis-only or external stall?") — reviewer: unrequested — reason: the
  check-phase edge moved off that node, so the old label became false.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A Code Change Owes a Docs Change: the doc said the execute
  phase requests `labels,comments,body,title` — evidence:
  `docs/workflows/issue-processing.md` — reason: fixed in this diff (the execute
  phase requests `labels,comments`; only the claim-time lookup asks for
  `body,title`)
- **violation** — A new case re-reads the text it now reaches: the all-met case
  reused the slice note — evidence: `worker/deno/lib/self_heal_recovery.ts` —
  reason: fixed in this diff (`closingOnly` and its own escalation text)
- **violation** — DRY, one owner per rule: `branchCriteriaFromSummary` repeated
  the partial/missing filter — evidence: `worker/deno/lib/self_heal_recovery.ts`
  — reason: fixed in this diff (it calls `remainingCriteriaFromSummary`)
- **violation** — A new case re-reads the text it now reaches: the size-rule
  evidence counted check-phase timeouts — evidence:
  `worker/deno/lib/self_heal_recovery.ts` — reason: fixed in this diff (it
  counts execute-phase timeouts only)
- **clean** — the reviewer checked the setup and check-phase classification (the
  setup no-cooldown claim matches `coding_failure_ladder.ts`), the
  `assessed > 0` guard, the fail-loud `title` check and its fixtures, production
  wiring at both callers, and the persisted attempt-text shape (unchanged). It
  checked these review-enforced rules: Australian English, avoid
  over-engineering, `SIMPLE-ON-PURPOSE`, issue numbers cited as provenance,
  check where you insert, no dummy or "how" tests, nothing only for a test to
  read, and the Mermaid update. It found that edited existing tests keep their
  expectations, apart from the changes listed under Test Plan.

## Test Plan

- New tests in `worker/deno/tests/self_heal_recovery_5726_test.ts`:
  - phase classification;
  - setup-phase external stall (asserts "no cooldown");
  - the clarity signal (decompose, with a plain-body control) and "alone never
    splits";
  - all-met narrows, for both the repeat rule and the size rule;
  - `branchCriteriaFromSummary` returns `{3, 2}`;
  - fingerprint-less repeated slow checks split, with changed-fingerprint and
    single-check controls;
  - the closing-only decision and its note;
  - the size-rule evidence counts execute-phase timeouts only.
- New tests in `worker/deno/tests/execute_phase_self_heal_5726_test.ts`: a
  `too_complex` issue hands off to planning, with a plain-body control that runs
  the agent. An all-met branch gets the closing-only narrow-scope note and no
  hand-off.
- New tests in `worker/deno/tests/claim_evidence_lookup_test.ts`: a reply
  without `title` is rejected naming `title`, and a `too_complex` body sets
  `decomposeBeforeAgentCall`, with a plain-body control.
- Edited test "a check-phase timeout resumes unless its fingerprint repeats":
  - **Removed:** `[timeout(FP1), gateTimeout(FP1)] → resume` and
    `[timeout(FP1), gateTimeout(FP1), timeout(FP1)] → resume`. The issue line
    "When unchanged, choose a different supported recovery … not the same prompt
    on another host" makes both untrue.
  - **Now:** `[timeout(FP1), gateTimeout(FP1)] → decompose` (repeats 1).
    `[timeout(FP1), gateTimeout(FP2)] → resume`, with `quality_gate` in the
    evidence, still proves the slow-check resume.
  - **Kept:** the long-job assertions and the unchanged-execute control.
- Other existing tests changed only their fixtures, for the new required inputs:
  `oversizedByClarity: false`, `branchCriteria: null`, an issue title and body,
  and a `title` in the claim-lookup replies. These are in
  `self_heal_claim_gates_5726_test.ts`, `self_heal_completion_5726_test.ts`,
  `self_heal_concurrent_claim_5726_test.ts`,
  `work_fingerprint_recording_5726_test.ts` and `claim_evidence_lookup_test.ts`.
  No expectation changed.
- **Red then green.** I disabled `|| input.oversizedByClarity` and the all-met
  guard on the head, and the five new clarity and all-met tests failed. With
  `slowRun >= 2` disabled, the repeated-slow-check test failed. Each passes on
  the restored code.
- `deno test` on the ten self-heal test files at the head: 149 passed, 0 failed.
  The files are `self_heal_recovery_5726`, `execute_phase_self_heal_5726`,
  `claim_evidence_lookup`, `self_heal_claim_gates_5726`,
  `self_heal_completion_5726`, `self_heal_concurrent_claim_5726`,
  `work_fingerprint_recording_5726`, `self_heal_events`,
  `milestone_branch_self_heal` and `claim_runway_evidence`. `deno check`,
  `deno
  fmt --check` and `deno lint` on the changed files are clean.
- I checked these existing rules: "Repeated timeouts change the recovery" in
  `docs/workflows/issue-processing.md` and `DESIGN-PRINCIPLES.md` (updated), and
  Issue #4147's "scope alone never splits" in `clarity_assessment_phase.ts`
  (kept).

<!-- vibe-quality-gate-skipped reason="./quality.sh ran on the head and every stage passed except deno tests: its parallel unit pass hit the gate's own 1800 s subprocess cap on this host with no test reported failing, so the serial pass never ran; completeness, mermaid, markdownlint, semgrep, gitleaks, release-tag ruleset, deno lint, deno type check and deno fmt passed; the worker re-runs the gate before the PR is raised" -->

Not done or not checked:

- event-driven backoff for external stalls;
- a check that planning's coverage table lists every original criterion;
- a bound on the terminal rung repeating;
- the full unit suite inside `./quality.sh`, because of the timeout above. The
  branch's changed test files plus `worker/deno/tests/gh_guard_shim_test.ts`
  passed through `deno task test:unit` (121 passed, 0 failed).
