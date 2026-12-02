# PR Summary — Issue #5726

## Summary

A timed-out issue used to be resumed with the same full-size prompt however many
times it stalled. The worker now records a **work fingerprint** for each
preserved attempt. Before the billed agent call it reads the durable attempt
tally, and when two consecutive timeouts left the work unchanged, or a long-job
issue has timed out twice with no progress shown, it picks a different recovery.
That recovery is the existing audited planning hand-off, or, when planning
cannot take the issue, a narrow-scope `Part of` slice. Productive runs resume as
before, and external stalls stay with the existing cooldown. Several criteria
are still partial (see below). Part of #5726.

## Spec

### Intent and Rationale

- Repeating the same full-size prompt after a timeout is not recovery. The
  evidence must be structured and durable, readable by any host, and must not
  come from elapsed time.
- The release comment's attempt tally (Issue #4327) already survives a change of
  host, so the fingerprint rides it as a `work=<12 hex>` token rather than a new
  store or a new ladder.
- Decomposition reuses `handOffOversizedIssueToPlanning`, the same audited
  hand-off the context-budget ceiling uses, so it is one mechanism with one loop
  guard.

### Essential Design Decisions

- The fingerprint is the SHA-256 of the sorted `git ls-tree -r HEAD` entries,
  minus the worker's own handover note, truncated to 12 hex characters. It needs
  no history (it works in the `--depth=1` checkout) and is the same on every
  host. A resumed run that changed nothing records the unchanged branch's
  fingerprint, and that is what makes no progress visible. It is a separate
  `workFingerprint` field on `PhaseState` and the `no_pr` outcome, so
  `preserved` / `state.preservedWip` keep their meaning ("this run put work on a
  pushed branch"): such a run opens no draft continuation PR, writes no
  `**Work in progress:**` line, and its release comment carries a
  `**Work fingerprint:** work=<hex>.` line instead.
- Only `timeout` outcomes count. A run the fleet stopped (`scheduled-release`)
  is skipped like an external stall: it neither counts as a no-progress timeout
  nor breaks a run of real timeouts.
- The attempts are read from the fullest tally on the thread (highest `total`),
  not the newest fleet comment, through `parseFullestAttemptTally` in
  `worker/deno/lib/heartbeat_storage.ts`, which
  `countConsecutiveTokenScopeReleases` now shares. A later comment can carry a
  shorter, stale tally beside the canonical one (#4327), and the newest-first
  read picked it.
- **Open draft PR and a repeated timeout:** a first timeout that preserved work
  opens a draft continuation PR (#4146), and the existing "PR already exists
  despite timeout, treating as success" shortcut (`execute_phase.ts`) used to
  turn every later timeout into a `continue`, so the tally never recorded the
  second timeout. The shortcut now yields only when the run's branch fingerprint
  differs from the last recorded timeout's. A run the fleet did not stop whose
  fingerprint equals it falls through to the timeout failure, so the tally shows
  `[timeout A, timeout A]` and the next claim decomposes. A run with no
  fingerprint to compare (lookup failed, git unreadable, or the self-heal
  decision carries no latest timeout fingerprint: an analysis-only issue, or a
  newest attempt that was an external stall, delivered or `other`) and a
  fleet-stopped run keep the shortcut: the first is absent evidence and the
  second is a fleet stop, not a wording guess. The superseded (merged or closed
  PR) exit is evaluated after it and is unaffected.
- The tally reader trusts the same fleet set as the claim-evidence reader
  (`resolveFleetMaintenanceAuthorSet`: this host, `fleet_pr_authors`,
  `service_accounts`), never the human `allowed_authors`.
- **Persisted shape:** this PR reads the old shape rather than bumping a key.
  Tally lines and release bodies without the token carry no fingerprint, so they
  never count as a repeat of identical work: without a size label an old-shape
  tally never decomposes
  (`worker/deno/tests/self_heal_recovery_5726_test.ts::old-shape attempts without a fingerprint never decompose`).
  On a long-job-labelled issue (`size/l`, `size/xl`, `epic`) the opposite holds
  by choice: a timeout without a fingerprint, which includes every pre-deploy
  tally entry, counts as no demonstrated progress, so two of them decompose (or
  narrow), even a mixed `[old-shape timeout, timeout work=A]` pair. The absence
  of a token cannot be told apart from a recorded no-work run, so the size label
  plus two full attempts is the rule
  (`worker/deno/tests/self_heal_recovery_5726_test.ts::old-shape timeouts on a long-job issue count as no demonstrated progress (Issue #5726)`).
  The token is appended after the existing ``no PR (`…`, phase `…`)`` text, so
  `claim_runway_evidence.ts` still matches it.
- **Decision owner:** `decideSelfHealRecovery` in
  `worker/deno/lib/self_heal_recovery.ts` is the only place the rules live.
  - analysis-only → proceed
  - external stall → `defer-external`, logged only
  - two or more equal fingerprints on consecutive `timeout` attempts (external
    stalls and `scheduled-release` skipped) → decompose, or narrow-scope
  - newest two fingerprints differ → resume
  - long-job label plus two timeouts without progress → decompose, or
    narrow-scope
  - one timeout → resume
  - anything else → proceed
- Dependency-blocked issues are refused before claim by `isDependencyBlocked`
  (`worker/deno/lib/issue_finder_common.ts`), so the decision has no dependency
  input; #5725 owns dependency deadlocks. A lookup failure, or a malformed `gh`
  reply, is logged and the run proceeds unchanged.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@4b93102e90ca — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- The issue carries `top-priority`, not `work-on`, so the run's own
  `vibe-needs-planning` marker would not be honoured. This run therefore
  implemented the change rather than requesting planning.
- #5725 ("Self-heal dependency and milestone deadlocks that require deployed
  code for verification") is open. This PR adds no scheduler, label, cooldown or
  retry ladder.

## Evidence

Backend/CLI change; no UI files. Evidence is the new tests (listed under Test
Plan) and the full gate.

```mermaid
flowchart TD
    P["preserveRunWip"] -->|"work=fingerprint on attempt tally"| T["Release comment tally"]
    T --> L["execute phase: loadSelfHealDecision<br/>(before the billed call)"]
    L --> D{"decideSelfHealRecovery"}
    D -->|"equal fingerprints / long-job without progress"| H{"planning hand-off applied?"}
    H -->|yes| X["early exit: self_heal_decomposed"]
    H -->|"no anchor / already handed off / label add failed"| N["narrow-scope note:<br/>Part of slice, all criteria recorded"]
    D -->|"fingerprints differ / one timeout"| R["resume branch, existing runway"]
    D -->|"external stall / analysis-only / other"| G["proceed (existing cooldown, gates)"]
```

Issue numbers this diff cites as provenance:

- #5726: Self-heal oversized issues and repeated timeouts using durable progress
  and bounded decomposition
- #5725: Self-heal dependency and milestone deadlocks that require deployed code
  for verification

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/lib/self_heal_recovery.ts::decideSelfHealRecovery`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts` — reviewer: partial —
  reason: the decision runs in the execute phase, before the billed call but
  after the claim. Remaining acceptance criteria and slow checks are not inputs.
  `execute_claude_phase.ts` is not wired.
- **partial** — Resume useful checkpoints from the exact issue branch; never
  restart from scratch when valid WIP exists. Give productive runs the existing
  bounded runway where available; do not remove hard limits or multiply token
  budgets indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeouts resume even on a long-job-labelled issue`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a single timeout on a long-job issue resumes with the full runway`
  — reviewer: partial — reason: the review fix makes one timeout on a long-job
  issue resume. Resume and runway still rest on the existing branch resume
  (#4170/#771) and adaptive claim floor (#245); this diff adds no new runway
  evidence.
- **partial** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - repeated no-progress timeouts decompose before any agent call (Issue #5726)`
  — reviewer: partial — reason: decomposition reuses the existing hand-off, but
  carrying every criterion, reusing children and PRs, and keeping atomic changes
  whole are only asked of planning in the hand-off reason; no code verifies
  them.
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence: `worker/deno/lib/work_fingerprint.ts`,
  `worker/deno/tests/work_fingerprint_recording_5726_test.ts::preserveRunWip records a stable fingerprint that ignores only the handover note (Issue #5726)`
  — reviewer: partial — reason: only timeout attempts are compared (after the
  verifier fix, fleet-stopped `scheduled-release` runs are skipped).
  `defer-external` is logged; the pacing comes from the existing transient
  cooldown. No owner-question path was added.
- **partial** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts` — reviewer: partial —
  reason: there is no concurrent-claim race test (only restart idempotence
  through the hand-off marker). "Final completion" is asserted on the reason and
  note text only. After the review fix, a dependency-blocked issue is covered by
  the existing dependency gate, not a new test.
- **partial** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `DESIGN-PRINCIPLES.md` (Repeated timeouts change the recovery, not
  the host), `docs/workflows/issue-processing.md` (Repeated timeouts change the
  recovery (Issue #5726)) — reviewer: partial — reason: the guidance is updated
  and no scheduler or ladder is added. Coordination with #5725 is stated in the
  docs, not wired in code. The reviewer's objection that the docs describe
  dependency deferral as present was fixed by removing that claim.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5726.json` claims the
  two new modules in the lib-sweep ledger — reviewer: unrequested — reason:
  required by the repository's completeness gate
  (`tests/lib_sweep_coverage_test.ts`) for every new `lib/` module.
- **unrequested** — the warn messages in `handOffOversizedIssueToPlanning`
  changed from "Context budget ceiling: …" to "Planning hand-off: …" — reviewer:
  unrequested — reason: the shared helper now has a second caller, and the old
  text was false for it.
- **unrequested** — the narrow-scope prompt note (`buildNarrowScopePromptNote`)
  — reviewer: unrequested — reason: the reviewer called this borderline. It is
  the "different supported recovery" when the planning hand-off is refused,
  built on the existing `Part of` incremental delivery.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — new branch unreachable by its realistic input: a resumed
  no-change run returned before the fingerprint was recorded — evidence:
  `worker/deno/lib/phases/run_wip_preservation.ts` — reason: fixed in this diff
  (a resumed, unchanged run now records the branch's fingerprint; tested with a
  real git repo)
- **violation** — test-only members `dependencyBlocked`, `noProgressRepeats`,
  `latestFingerprint` — evidence: `worker/deno/lib/self_heal_recovery.ts` —
  reason: fixed in this diff (`dependencyBlocked` and `defer-dependency`
  removed; the other two are now logged by
  `worker/deno/lib/phases/execute_phase.ts`)
- **violation** — docs claimed behaviour no production path produces (dependency
  deferral, criteria carried as fact, fingerprint "never" cut) — evidence:
  `docs/workflows/issue-processing.md` — reason: fixed in this diff (docs,
  `DESIGN-PRINCIPLES.md` and doc comments now match the code)
- **violation** — check where you insert: a wrapper was placed between a doc
  comment and its function, and a declaration between a comment block and its
  item — evidence: `worker/deno/lib/phases/execute_phase.ts` — reason: fixed in
  this diff (comments restored onto their items)
- **violation** — a missing key in the `gh issue view` reply was read as the
  empty state — evidence: `worker/deno/lib/self_heal_recovery.ts` — reason:
  fixed in this diff (a missing `labels`/`comments` array or a `null` reply is a
  `lookupError` naming the field; tested)
- **violation** — the decompose-but-hand-off-refused outcome had no test —
  evidence: `worker/deno/tests/execute_phase_self_heal_5726_test.ts` — reason:
  fixed in this diff (`a failed hand-off narrows the scope instead`)
- **violation** — unanchored fingerprint read over a body that quotes the
  failure message — evidence: `worker/deno/lib/heartbeat_storage.ts` — reason:
  fixed in this diff (read only from a line starting `**Work in progress:**`
  that ends with the worker's `Work fingerprint: work=<hex>.`; look-alike test
  added)
- **violation** — a fleet-stopped `scheduled-release` run counted as a
  no-progress timeout — evidence: `worker/deno/lib/self_heal_recovery.ts` —
  reason: fixed in this diff (pre-PR verifier finding; skipped like an external
  stall; tested)
- **violation** — the resumed-unchanged path changed what `preserved` means (a
  no-change run opened a draft continuation PR) — evidence:
  `worker/deno/lib/phases/run_wip_preservation.ts` — reason: fixed in this diff
  (pre-PR verifier finding; separate `workFingerprint` field; execute-phase test
  asserts no `gh pr create`)
- **violation** — the tally reader's fleet set dropped `service_accounts` and
  added human `allowed_authors` — evidence:
  `worker/deno/lib/phases/execute_phase.ts` — reason: fixed in this diff (pre-PR
  verifier finding; `resolveFleetMaintenanceAuthorSet`; tested)
- **violation** — PR #5732 review: the tally reader took the newest tally, the
  open-draft shortcut hid a repeated timeout, old-shape wording was false for
  long-job issues, and `PreservedRunWip.workFingerprint` was read only by a test
  — evidence: `worker/deno/lib/self_heal_recovery.ts`,
  `worker/deno/lib/phases/execute_phase.ts`,
  `worker/deno/lib/phases/run_wip_preservation.ts` — reason: fixed in this diff
  (fullest-tally helper shared with the token-scope bound; the shortcut yields
  only to a different fingerprint; the old-shape long-job rule is stated and
  tested; the field is dropped and tests assert `state.workFingerprint`)
- **clean** — review-enforced rules checked: "Check where you insert" (breached,
  fixed) and documentation-drift scoping (no drift test added). Also checked:
  the persisted-data old shape is read, a lookup error fails loud, tests call
  real code, the fingerprint needs no history, temp directories are made per
  test, and Australian English throughout. Optional notes taken: the hard-coded
  `500` now imports `MAX_PLANNING_REASON_LENGTH`; the reworded logs are
  caller-neutral.

## Test Plan

- Added `worker/deno/tests/work_fingerprint_5726_test.ts`, 5 tests:
  - the same tree gives the same fingerprint, and a changed blob changes it;
  - the handover entry is excluded;
  - line order is irrelevant;
  - the token round-trips, and a malformed token is rejected.
- Added `worker/deno/tests/work_fingerprint_recording_5726_test.ts`, 6 tests:
  - the token is appended only when recorded;
  - it round-trips through the release body and the tally;
  - `preserveRunWip` against a real temporary git repo: two resumed no-change
    runs record the same fingerprint, a handover-only change keeps it, a real
    file change alters it, and a non-resumed clean run records none;
  - a look-alike token on a non-worker line is ignored;
  - the resumed no-change run sets no `preserved`/`state.preservedWip`, and its
    `workFingerprint` round-trips through the `**Work fingerprint:**` line and
    the tally;
  - the whole chain for two resumed, unchanged timeouts: the real
    `preserveRunWip` fills the run state, `outcomeForResult`
    (`worker/deno/lib/issue_worker.ts`, the one place the state's fingerprint
    reaches the release outcome, called by `workOnIssueRecorded`) derives the
    outcome, the real release body is rendered and parsed, and
    `decideSelfHealRecovery` fed that written tally returns `decompose`; red
    when the `workFingerprint` pass-through in `outcomeForResult` is removed.
- Added `worker/deno/tests/self_heal_recovery_5726_test.ts`, 21 tests:
  - productive resume;
  - repeated no-progress → decompose, or narrow-scope;
  - long-job rules;
  - analysis-only;
  - external stall;
  - the old shape, including long-job-labelled old-shape timeouts (decompose by
    choice);
  - the delivered and other reset;
  - restart idempotence through a prior hand-off marker;
  - a forged non-fleet tally is ignored;
  - a lookup failure, and a malformed reply;
  - the reason and note keep every criterion;
  - tally reading: the fullest tally wins over a shorter, stale later one, in
    both directions;
  - a tally rendered by the real `describeAttemptOutcome` for two unchanged
    resumed timeouts decomposes;
  - a fleet-stopped run is never a no-progress timeout:
    `[timeout F, scheduled-release F]` resumes,
    `[scheduled-release F, scheduled-release F]` and
    `[killed F, scheduled-release F, scheduled-release F]` proceed.
- Added `worker/deno/tests/execute_phase_self_heal_5726_test.ts`, 8 tests,
  driving the real execute phase:
  - decompose exits before any agent call;
  - a prior hand-off narrows the scope;
  - a failed hand-off narrows the scope;
  - productive runs get no note;
  - a lookup failure proceeds and warns;
  - a tally written by a `service_accounts` sibling is read, one by an
    `allowed_authors` human is not;
  - a resumed timeout that changed nothing is fingerprinted, sets no
    `preservedWip` and runs no `gh pr create`;
  - with an open draft PR for the issue, a resumed unchanged timeout whose
    fingerprint equals the last recorded timeout's fails as a timeout, while a
    different last fingerprint, no earlier timeout, and a fleet-stopped run
    still continue (red against the previous `execute_phase.ts`: `continue`
    instead of `failure`).
- No existing test was edited.
- Existing execute-phase suites still reach what they assert. Their fake
  `runGhCommand` returns no JSON, which yields a `lookupError` and leaves the
  run unchanged (`tests/execute_phase_context_budget_test.ts`,
  `tests/resume_handover_phase_771_test.ts`).
- On the PR #5732 review-fix head: the 40 tests in the four `*5726*` files, the
  neighbouring execute-phase, heartbeat, run-outcome, preservation and
  claim-runway suites, `deno fmt --check`, `deno lint`, `deno check` of the
  changed files and markdownlint of the changed documents pass. Two tests that
  do not touch this diff fail in this container only because it is not the
  worker image: `execute_phase_assignment_3718_test.ts` (no `codex` provider
  installed) and `issue_worker_test.ts` "logs the prompts commit before
  execution" (the prompts directory resolves to `/workspace/prompts`, which is
  not a git checkout here). The full gate is re-run in CI on the pushed head.
- `./quality.sh < /dev/null` on 130e59fb0 (the PR #5732 review fixes): **PASSED
  (with skipped checks)**; config integration and checkov skipped as below.
- `./quality.sh < /dev/null` on 94df7ceda: **PASSED (with skipped checks)**.
  - Parallel unit pass PASSED in 11m08s; serial pass PASSED in 4m23s.
  - Skipped by the environment: config integration (no `.config.json`) and
    checkov (no checkov binary or image).
  - The earlier gate run on dbf65f2f7 failed only on the lib-sweep completeness
    check, fixed by `top-up-5726.json`.

### Not checked

- No concurrent-claim race test: two hosts racing the hand-off is prevented by
  the existing claim lock, not by this diff.
- `worker/deno/lib/execute_claude_phase.ts`, the second entry point, does not
  run the self-heal decision.
- The outcome block's overall 900-character bound can cut the fingerprint token
  from a long release body. That attempt then has no fingerprint (never a repeat
  of identical work; no demonstrated progress on a long-job issue), and the case
  is not measured.
- Remaining acceptance criteria are not part of the fingerprint.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
