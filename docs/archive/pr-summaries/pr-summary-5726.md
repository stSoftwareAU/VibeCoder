# PR Summary — Issue #5726

## Summary

This continues the self-heal work that #5732, #5750 and #5756 merged.

- **Clarity as a size signal.** The clarity assessment's `too_complex` verdict
  (the existing `analyseIssueClarity`) now counts as a size signal, alongside
  the long-job labels.
- **PR summary feeds the decision.** The PR summary in the checkout is now an
  input to the classification. If the branch's closure block records every
  assessed criterion met, the run narrows to closing work only and is not split
  into sub-issues.
- **Timeouts are classified by phase.** A timeout in the setup phase is an
  external stall. A timeout in a check phase (`quality_gate`, `quality_fix`)
  resumes only when the work changed. Repeated check-phase timeouts that leave
  the work unchanged split instead of resuming forever, including timeouts that
  recorded no fingerprint.
- **A last rung on the narrow-scope ladder.** A sixth unchanged timeout no
  longer gets the fifth's prompt again. The new terminal rung stops
  implementation and delivers what is already committed as `Part of #N`.
- **The claim reads the branch's summary too.** Before a claim-time `decompose`
  verdict drops the runway floor, the claim lookup reads the exact issue
  branch's PR summary through `gh api`. An all-met branch then narrows and keeps
  the floor, as it does in the execute phase. If the read fails, or there is
  more than one issue branch, the floor stays and a warning is logged.

Criterion 4 is still partial. Part of #5726.

## Spec

### Intent and Rationale

- Repeating a full-size task that keeps timing out is not recovery. Each signal
  reuses an existing mechanism: `analyseIssueClarity`, `parseClosureEntries`
  (through `remainingCriteriaFromSummary`), the attempt tally's phase and its
  work fingerprint. Nothing infers size from elapsed time, and this change adds
  no scheduler, label or cooldown.
- The narrow-scope ladder now ends in "stop implementing and deliver what is
  committed". After the owner-decision rung, that is the one recovery left that
  differs from it, and it ends with a pull request instead of another attempt.

### Essential Design Decisions

- **Scope alone never splits an approved issue (Issue #4147).** A `too_complex`
  verdict, like a long-job label, splits only after two or more execute-phase
  timeouts without progress. Two fingerprint-less execute-phase timeouts with no
  size signal still `proceed`. Without fingerprints, progress is unknown, and
  splitting on that could split productive work.
- **All-met branches narrow, never resume.** A branch whose summary records all
  criteria met gets `closingOnly` narrow-scope. Resuming would send the same
  prompt to another host. Its escalation text names closing-only runs, not
  slices.
- **The summary read may be stale.** It reads whatever `pr-summary-<N>.md` the
  checkout holds, which can be a copy an earlier merged PR left on the default
  branch. At claim time there is no checkout, so the lookup reads the same
  paths, in the same order, from the exact issue branch
  (`git/matching-refs/heads/issue-<N>`). It does this only for a `decompose`
  verdict, so other verdicts make no extra call. No branch, or no summary on it
  (HTTP 404), leaves the criteria unknown. Any other failure, or two issue
  branches, keeps the floor rather than guessing.
- **The terminal rung repeats by design.** It makes no code change, so it ends
  in a pull request rather than another timeout.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f79b4bd71f95 — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. The issue names no
  file, so only INTENT.md was checked. Earlier PRs #5732, #5750 and #5756
  delivered part of the issue, and this PR builds on them.
- The quality-gate path records no work fingerprint, so a real `quality_gate`
  timeout usually carries no `work=`.
- The defined `spec-reviewer` and `standards-reviewer` agents failed with
  "You've reached your Fable limit" (HTTP 429). The same briefs then ran as
  general-purpose `opus` agents.
- `docs/archive/handover/issue-5726.md` is a worker-written handover note,
  committed when an earlier run was parked at the host disk floor.

## Evidence

This is a backend-only change with no UI files. The tests are listed under Test
Plan.

```mermaid
flowchart TD
    T["Attempt tally (phase + work fingerprint)"] --> S{"Newest counted attempts"}
    S -->|"setup-phase timeout"| X["defer-external, no cooldown"]
    S -->|"unchanged fingerprint, or 2+ check-phase timeouts without progress"| SP{"Split"}
    S -->|"one check-phase timeout, or changed fingerprint"| R["resume"]
    S -->|"long-job label or too_complex clarity, 2+ execute timeouts without progress"| SP
    SP -->|"checkout PR summary: all assessed criteria met"| C["narrow-scope, closing-only note"]
    SP -->|"planning available"| D["decompose"]
    SP -->|"planning unavailable"| N["narrow-scope"]
    N -->|"3, 4, 5 unchanged"| L["smaller slice, then test-first criterion, then owner decision"]
    L -->|"6+ unchanged"| Z["terminal: no further change, deliver what is committed"]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a timeout is classified by the phase it stopped in (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::clarity too_complex plus two fingerprint-less timeouts decomposes; a plain body proceeds (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts` — reviewer: met
- **met** — Resume useful checkpoints from the exact issue branch; never restart
  from scratch when valid WIP exists. Give productive runs the existing bounded
  runway where available; do not remove hard limits or multiply token budgets
  indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a check-phase timeout resumes unless its fingerprint repeats (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - a branch whose PR summary records every criterion met keeps the floor instead of decomposing`,
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - a failed branch summary read keeps the floor and is reported`,
  `worker/deno/tests/run_core_adaptive_claim_test.ts::adaptive claim #5726 - an unread branch summary is logged and the floor still defers`
  — reviewer: met
- **met** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - a too_complex issue with two fingerprint-less timeouts decomposes (Issue #5726)`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - a branch whose summary records every criterion met narrows instead of splitting (Issue #5726)`,
  `worker/deno/tests/self_heal_completion_5726_test.ts`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts` — reviewer: met
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::each further unchanged timeout gets a different narrowed recovery, ending in delivering what is committed (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::fingerprint-less repeated slow checks split instead of resuming forever (Issue #5726)`
  — reviewer: partial — reason: three things are still outstanding. External
  stalls other than setup faults keep the time-based transient cooldown, with no
  event-driven backoff. Two fingerprint-less execute-phase timeouts with no size
  signal still `proceed` (see Essential Design Decisions). The terminal rung
  repeats by design.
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
  evidence: `DESIGN-PRINCIPLES.md`, `docs/workflows/issue-processing.md`,
  `docs/CONFIGURATION.md` — reviewer: met
- **unrequested** — the closing-only `narrow-scope` (`closingOnly`,
  `branchCriteriaFromSummary`) — reviewer: unrequested — reason: a split with no
  criterion left to split must still change the recovery. Decomposing an all-met
  branch would file sub-issues for finished work, which goes against "ensure the
  parent can complete".
- **unrequested** — setup timeouts recorded as "no cooldown" in the
  `defer-external` evidence text — reviewer: unrequested — reason: the evidence
  states what `coding_failure_ladder.ts` already does for a setup fault, so the
  log tells the truth.
- **unrequested** — `title` added to the claim-time `gh issue view` call, which
  now fails loud without it — reviewer: unrequested — reason: the title is an
  input to the clarity verdict. A missing key that the request guarantees is a
  malformed reply, and "Never Fail Silently" requires it to fail.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — A new case re-reads the text it now reaches: the escalation
  said "ended on the same work …, so the previous slice was still too large" for
  closing-only runs and for fingerprint-less slow checks — evidence:
  `worker/deno/lib/self_heal_recovery.ts:506` — reason: fixed in this diff (the
  sentence now depends on the case: "recorded no work fingerprint" without a
  fingerprint, and "the earlier closing-only run did not finish" for
  closing-only runs)
- **violation** — A Code Change Owes a Docs Change: the doc said the claim
  lookup requests `labels,comments,body` and that only a missing `body` is a
  lookup error — evidence: `docs/CONFIGURATION.md:2475` — reason: fixed in this
  diff
- **violation** — A Code Change Owes a Docs Change: the all-met table row named
  two split rules, but there are three — evidence:
  `docs/workflows/issue-processing.md:814` — reason: fixed in this diff (it now
  also names the check-phase split)
- **violation** — DRY, one owner per rule: `demonstrated` repeated the
  `productive` expression — evidence:
  `worker/deno/lib/self_heal_recovery.ts:315` — reason: fixed in this diff (one
  `demonstrated` const)
- **clean** — Australian spelling; fail-loud on a missing `title`; no change to
  persisted shape; Deno conventions; nothing only for a test to read; the new
  title precondition does not stop existing tests short; the regex has no
  backtracking risk; the setup-phase branch is reachable; no prompt repeats the
  rungs. The reviewer checked these review-enforced rules: no dummy or "how"
  tests, the refusal test, "a test must be able to fail on the wrong input",
  every branch outcome tested, every changed call site tested, new paths keep
  the existing guards, and an edited expectation still goes red without its
  guard.

## Test Plan

- **New tests in `worker/deno/tests/self_heal_recovery_5726_test.ts`:**
  - phase classification and the setup-phase external stall;
  - the clarity signal and "alone never splits";
  - all-met narrows;
  - `branchCriteriaFromSummary`;
  - fingerprint-less repeated slow checks split;
  - the closing-only note;
  - the size-rule evidence counts execute-phase timeouts only;
  - "the escalation note states only what the evidence shows (Issue #5726)":
    fingerprint-less runs say "recorded no work fingerprint", and fingerprinted
    ones still say "ended on the same work" and "previous slice was still too
    large".
- **New tests in `worker/deno/tests/execute_phase_self_heal_5726_test.ts` and
  `worker/deno/tests/claim_evidence_lookup_test.ts`:**
  - a `too_complex` issue hands off, with a plain-body control;
  - an all-met branch gets the closing-only note;
  - a reply without `title` is rejected and the error names `title`.
- **Edited: "each further unchanged timeout gets a different narrowed recovery,
  ending in delivering what is committed".**
  - Removed: `rung(six) === rung(five)`. The issue line "When unchanged, choose
    a different supported recovery … not the same prompt on another host" makes
    it untrue.
  - Now: six says "stop implementing" and "Part of #7", four distinct rungs
    cover three to six, and seven equals six (the terminal rung).
  - Kept: every three/four/five assertion.
  - Red on the unedited implementation:
    `Expected actual: "\n" to contain: "stop implementing"`.
- **Edited: the closing-only escalation test, and "escalation names the missing
  fingerprint instead of a work code span".**
  - Changed: the expected text moves from "ended on the same work …, so the
    previous slice was still too large" and "no fingerprint" to the
    case-specific wording. A Standards finding showed the old text was false for
    these cases.
  - The tests still assert that the run count and the missing fingerprint
    appear. Both failed against the unedited implementation, with the note
    reading "ended on the same work (no fingerprint)".
- **Edited: "a check-phase timeout resumes unless its fingerprint repeats" (from
  an earlier commit on this branch).**
  - Before: `[timeout(FP1), gateTimeout(FP1)]` resumed.
  - Now: that sequence decomposes, because the issue rules out the same prompt
    on another host.
  - Still covered: `[timeout(FP1), gateTimeout(FP2)] → resume` proves the
    slow-check resume.
- **New tests for the claim-time branch read
  (`worker/deno/tests/claim_evidence_lookup_test.ts`,
  `worker/deno/tests/run_core_adaptive_claim_test.ts`):**
  - an all-met branch keeps the floor and reads `ref=issue-5726-self-heal`, not
    `issue-57260-x`;
  - a branch with remaining criteria still decomposes;
  - a branch without a summary (HTTP 404) decomposes as before;
  - a failed read (HTTP 403) keeps the floor and reports a warning;
  - two issue branches are ambiguous, so the floor stays;
  - the branch is read only for a `decompose` verdict;
  - a legacy `docs/pr-summary-5726.md` on the branch is read, in the execute
    phase's path order (`prSummaryCandidatePaths`);
  - the run loop logs `Claim-evidence branch summary unread` and still defers.
  - Red on the previous implementation: the all-met, failed-read and ambiguous
    tests failed (3 failed, 16 passed).
- **Fixture-only edits.** Other existing tests changed only their fixtures, to
  supply the new required inputs: `oversizedByClarity`, `branchCriteria`, and a
  title and body. These are in `self_heal_claim_gates_5726_test.ts`,
  `self_heal_completion_5726_test.ts`,
  `self_heal_concurrent_claim_5726_test.ts`,
  `work_fingerprint_recording_5726_test.ts` and `claim_evidence_lookup_test.ts`.
  No expectation changed.
- **Results for the claim-time read.** `deno test` on
  `claim_evidence_lookup_test.ts`, `run_core_adaptive_claim_test.ts`,
  `self_heal_recovery_5726_test.ts`, `self_heal_claim_gates_5726_test.ts`,
  `self_heal_concurrent_claim_5726_test.ts` and `run_core_slot_pool_test.ts`
  gave 145 passed, 0 failed. After the legacy-path change,
  `claim_evidence_lookup_test.ts` and `run_core_adaptive_claim_test.ts` gave 35
  passed, 0 failed. `deno fmt --check`, `deno lint` and `deno check` are clean
  on the changed files.
- **Results at the earlier head.** `deno test` on
  `worker/deno/tests/self_heal_recovery_5726_test.ts`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts` and
  `worker/deno/tests/claim_evidence_lookup_test.ts` gave 75 passed, 0 failed.
  `deno fmt`, `deno lint` and `deno check` on the changed `.ts` files are clean.
- **Related rules checked.** "Repeated timeouts change the recovery" in
  `docs/workflows/issue-processing.md` and `DESIGN-PRINCIPLES.md` (updated), and
  "scope alone never splits" from Issue #4147 (kept).

- **`./quality.sh`.** Run once on the head after merging `origin/main`
  (`f46d43c42`): "Result: PASSED (with skipped checks)". Config integration (no
  `.config.json`) and checkov (not installed) were skipped.
- **Pre-push gate failure from the previous run.** That run's pre-push gate
  failed `deno task test:unit` with exit code 1. The failing test was not
  quoted, and the failure did not reproduce here. On the merged head the full
  `deno task test:unit` passed. The 17 files whose time-budget check the git
  guard shim marks "NOT ENFORCED" were re-run without the shim: 98 passed, and
  no time-budget failure was reported. The slowest test this PR's files contain,
  `execute_phase self-heal - a resumed timeout that changed nothing
  opens no draft PR`,
  takes 15 s on `origin/main` too. That is a warning only, because the budget
  fails a file only when every test in it is slow.
- `deno task pr-summary-check` reported 0 gates blocked and 0 not checked.

Not done or not checked:

- event-driven backoff for external stalls other than setup faults;
- a check that planning's coverage table lists every original criterion;
- splitting two fingerprint-less execute-phase timeouts that carry no size
  signal (deliberately not done; see Essential Design Decisions).

## Recovery closure review follow-up

Both claim and execute recovery now reconcile the tracked summary with the current issue using the existing acceptance-closure validator and a one-to-one criterion-text match. Missing, stale, duplicate, or invalid assessments cannot select closing-only recovery; conservative text mismatches retain normal decomposition or narrowed implementation. Third-timeout escalation retains implementation when coverage is uncertain and rechecks closure evidence rather than freezing the old block.

Added regressions in `self_heal_recovery_5726_test.ts` for incomplete, stale, duplicate, and evidence-free summaries, including the third-timeout escalation and a complete control; `claim_evidence_lookup_test.ts` covers the stale summary at claim time. The execute-path complete control now supplies actual current criteria and evidence. These changes were made through the connector; targeted tests and full quality have not been run locally. The independent gates remain required.
