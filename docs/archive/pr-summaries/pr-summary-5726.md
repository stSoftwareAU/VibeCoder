# PR Summary — Issue #5726

## Summary

This is the third slice of self-healing recovery. #5732 and #5750 (both merged)
added the attempt fingerprints, the recovery decision, the claim-time decompose
path and the narrow-scope note. This slice adds four things:

- The narrow-scope note escalates once three consecutive timeouts have left the
  work unchanged, and climbs one rung per further unchanged timeout, so the next
  host gets a different prompt until the terminal rung, which then repeats. The
  rungs are a smaller slice, then one criterion test-first, then a terminal
  rung. On it the run makes any design choice it can and names only a decision
  that needs the owner's authority, with at least two concrete alternatives, on
  the pull request.
- Both recoveries now use the issue's remaining acceptance criteria as input.
  These are the `partial` and `missing` entries in the PR summary already in the
  checkout. The narrow-scope note lists them as fenced data. The planning
  hand-off reason ends with a count of them.
- New tests cover the second-host hand-off, final completion assessing every
  criterion, a quality-gate stop not counting as a no-progress timeout, and the
  execute-phase wiring of the remaining criteria.
- A new test races two concurrent claims on one issue whose history decomposes:
  exactly one host wins, and the loser leaves no lock or assignment behind.

Several criteria are still partial (see below). Part of #5726.

## Spec

### Intent and Rationale

- Repeating the same narrowed prompt after it has already failed twice is not a
  different recovery. From the third unchanged timeout the note adds an "Earlier
  narrowed runs changed nothing" paragraph naming the unchanged fingerprint. Its
  text is one rung of `NARROW_SCOPE_RUNGS`, chosen by the repeat count. At three
  timeouts it asks for a strictly smaller slice. At four it asks for a change of
  method: one criterion, test-first, committed at once. From five it uses the
  terminal rung: no further attempt at the same change. On that rung a design
  choice the run can make is made and recorded under
  `### Essential Design Decisions`. Only a decision that needs the owner's
  authority is recorded `missing`, with at least two concrete alternatives, so
  the pull request carries it to the owner. No label is added, which keeps the
  issue prompt's "never stop to ask" and "no hand-back" rules.
- The rungs change only prompt text. They add no scheduler, label, cooldown or
  retry ladder. `DESIGN-PRINCIPLES.md` and `docs/workflows/issue-processing.md`
  now say so.
- The PR summary already records which criteria remain. Reusing it through
  `loadPrSummary` and `parseClosureEntries` gives recovery the remaining work
  without a new record or a second parser.

### Essential Design Decisions

- The remaining criteria only add to the recovery's output (the note and the
  reason). They do not change `decideSelfHealRecovery`, whose inputs stay
  attempt outcomes, fingerprints and labels, never elapsed time.
- The summary is read only when the action is `decompose` or `narrow-scope`. If
  it is absent or has no such entries, nothing is added. A read error logs a
  warning, and recovery goes ahead without the criteria. It never invents any.
- The quoted entries are text an earlier agent wrote. They are capped at 8
  entries of 300 characters each, held in a `~~~~text` fence in which any run of
  three or more `~` becomes `-`, and labelled as data, not instructions.
- The count comes last in the planning reason. The 500-character cap therefore
  trims it before the atomic-change and no-follow-up instructions.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@5d2fd4e20e17 — since
  2026-12-02T05:50:48Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**. This branch builds on
  the two merged slices, #5732 and #5750.
- Two earlier runs on this branch were parked at the host disk floor
  (`host-disk`). Each committed one slice, and the worker's handover note
  `docs/archive/handover/issue-5726.md` records them.

## Evidence

Backend only, with no UI files. Unit tests and execute-phase tests cover the
change; see the Test Plan.

```mermaid
flowchart TD
    D[decideSelfHealFromThread] -->|decompose or narrow-scope| L[loadPrSummary in checkout]
    L -->|ok| R[remainingCriteriaFromSummary: partial and missing]
    L -->|read error| W[warn; no criteria]
    R --> P{decompose hand-off applied?}
    W --> P
    P -->|yes| H[planning reason + remaining count]
    P -->|no| N[narrow-scope note + Remaining acceptance criteria section]
    N --> E{3+ unchanged timeouts?}
    E -->|yes| X[add 'Earlier narrowed runs changed nothing' + one rung by repeat count]
    X --> Y[3: smaller slice / 4: one criterion test-first / 5+: owner-authority decision, no label]
```

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Before claiming or resuming, use existing planning/clarity and
  run-history mechanisms to identify oversized issues and remaining work; do not
  infer complexity from elapsed time alone. Distinguish external stalls, slow
  checks, productive progress and repeated no-progress runs using structured
  outcomes, checkpoints and remaining acceptance criteria. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - the narrow-scope note lists the PR summary's remaining criteria (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::a worker quality-gate failure is a slow or failing check, not a no-progress timeout (Issue #5726)`,
  `worker/deno/tests/claim_evidence_lookup_test.ts::claim evidence #5726 - two unchanged timeouts with the planning anchor decompose before any agent call`
  — reviewer: partial — reason: the clarity assessment is not consulted, so
  "oversized" comes only from long-job labels and timeout history. The remaining
  criteria are read only at execute time and shape only the note and the
  planning reason, never `decideSelfHealRecovery`'s classification. A slow check
  that times out is not told apart from an execute timeout.
- **met** — Resume useful checkpoints from the exact issue branch; never restart
  from scratch when valid WIP exists. Give productive runs the existing bounded
  runway where available; do not remove hard limits or multiply token budgets
  indiscriminately. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`
  — reviewer: met
- **partial** — If remaining work cannot reasonably fit, automatically construct
  small independently testable/mergeable steps via the existing planning and
  dependency mechanism, preserve every original acceptance criterion and
  existing work, and ensure the parent can complete. Do not split a mandatory
  atomic change across unsafe intermediate states. Reuse existing children/PRs;
  do not create duplicates or unbounded follow-ups. — evidence:
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - the decompose reason counts the PR summary's remaining criteria (Issue #5726)`,
  `worker/deno/tests/self_heal_completion_5726_test.ts::a second host after a self-heal hand-off narrows instead of handing off again (Issue #5726)`
  `worker/deno/tests/self_heal_claim_gates_5726_test.ts::self-heal #5726 - a decomposed parent is blocked while a child is open and claimable once all close`
  — reviewer: partial — reason: the hand-off reason and the prompt only ask
  planning to keep every criterion, reuse children and PRs, and keep atomic
  changes whole. No code or test checks the sub-issues planning produces.
- **partial** — Fingerprint repeated failures and progress. When unchanged,
  choose a different supported recovery (or event-driven backoff for external
  dependencies), not the same prompt on another host. Continue unrelated work.
  Ask owner only for genuine design or authority decisions, with concrete
  alternatives. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::narrow-scope escalates after three unchanged timeouts with no hand-off (Issue #5726)`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::each further unchanged timeout gets a different narrowed recovery, ending in an owner decision (Issue #5726)`
  — reviewer: partial — reason: from the fifth unchanged timeout the terminal
  rung repeats for every later host. The "authority decisions only, with at
  least two concrete alternatives" rule is prompt text that nothing checks.
  `defer-external` is decided and logged only, on the existing time-based
  cooldown, with no event-driven backoff. Nothing on the branch shows that
  unrelated work continues.
- **met** — Deterministic tests: productive timeout with WIP, repeated
  no-progress timeout, genuinely oversized work, analysis-only issue,
  dependency-blocked issue, restart/concurrent claim idempotence, and final
  completion retaining all criteria. Preserve truthful failure evidence and
  existing security/quality gates. — evidence:
  `worker/deno/tests/self_heal_recovery_5726_test.ts::productive timeout with WIP resumes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::repeated no-progress timeout decomposes, or narrows without a hand-off`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::long-job label plus two fingerprint-less timeouts decomposes`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::analysis-only issue is never decomposed`,
  `worker/deno/tests/self_heal_claim_gates_5726_test.ts::self-heal #5726 - the dependency gate blocks an issue whose history alone would decompose`,
  `worker/deno/tests/self_heal_recovery_5726_test.ts::restart idempotence: a prior planning hand-off narrows instead of decomposing again`,
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts::self-heal #5726 - two hosts racing one decompose claim: exactly one wins`,
  `worker/deno/tests/self_heal_completion_5726_test.ts::final completion must assess every original criterion (Issue #5726)`,
  `worker/deno/tests/execute_phase_self_heal_5726_test.ts::execute_phase self-heal - an unreadable PR summary warns and adds no criteria section (Issue #5726)`
  — reviewer: met
- **met** — Update canonical design/workflow guidance. Coordinate with #5725
  (dependency deadlocks); no second scheduler or duplicate retry mechanism. —
  evidence: `docs/workflows/issue-processing.md` (the `decompose` and
  `narrow-scope` bullets, and "no new scheduler, label, cooldown or retry
  ladder"), `DESIGN-PRINCIPLES.md` ("Repeated timeouts change the recovery, not
  the host", now describing the rungs and that the terminal rung repeats) —
  reviewer: met
- **unrequested** — the worker-written handover note
  `docs/archive/handover/issue-5726.md` — reviewer: unrequested — reason: the
  worker committed it when the earlier runs were parked; such notes are kept in
  the archive.
- **unrequested** — the 8-entry and 300-character caps and the tilde-run
  neutralising in the remaining-criteria section — reviewer: unrequested —
  reason: they keep agent-written text quoted into a prompt as bounded data,
  keeping the security gates the issue says to preserve.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Every changed call site needs a test that goes red without it:
  no test covered the remaining count passed to the decompose reason — evidence:
  `worker/deno/lib/phases/execute_phase.ts:1225` — reason: fixed in this diff
  (the decompose-reason test, with a no-summary control)
- **violation** — Every outcome of a branch you add needs a test: the
  unreadable-summary warning branch had no test — evidence:
  `worker/deno/lib/phases/execute_phase.ts:1208` — reason: fixed in this diff
  (the unreadable-summary test, using a directory in place of the summary)
- **violation** — Check where you insert: the new sentence made "the code does
  not verify that planning does so" read as if planning counts the criteria —
  evidence: `docs/workflows/issue-processing.md:820` — reason: fixed in this
  diff (the clause is back after the planning requests)
- **violation** — Prose about the PR's own change: the note and the doc named
  only the archive path, but `loadPrSummary` also reads the legacy paths and can
  fail — evidence: `worker/deno/lib/self_heal_recovery.ts:311` — reason: fixed
  in this diff (the note names `value.source`; the doc names all three paths and
  the read-failure case)
- **violation** — Prompt Engineering Guidance, "Check the existing rules before
  you add one": the first wording of the terminal rung asked the agent to leave
  a decision for the owner and stop, which conflicts with the issue prompt's
  "never stop to ask" and "do not ask a person to take over" (rules checked:
  `prompts/issue/prompt.md` "Unclear requirements → state your assumptions" and
  "This issue is never handed back", and the note's own base text) — evidence:
  `worker/deno/lib/self_heal_recovery.ts` (`NARROW_SCOPE_RUNGS`) — reason: fixed
  in this diff (the rung makes any design choice it can and records it under
  `### Essential Design Decisions`; only an authority decision is recorded
  `missing`; no label)
- **violation** — Dummy tests are refused: the race test posted the hand-off
  comment itself and then counted it — evidence:
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts` — reason: fixed in
  this diff (that tail is gone and the test is renamed; the refused second
  hand-off stays pinned in `self_heal_completion_5726_test.ts`)
- **violation** — TDD "control clocks" / "Rendezvous, never sleep, to prove
  concurrency": the fake stamped comments with a fixed date while the claim code
  compares them with the real clock, and the race relied on `setTimeout(0)`
  ordering — evidence:
  `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts` — reason: fixed in
  this diff (stamps come from `Date.now()` plus a counter; two
  `createRendezvous(2)` points hold both hosts before posting and before
  re-reading)
- **violation** — A Code Change Owes a Docs Change: this summary still described
  one escalation and the old reviewer reasons — evidence:
  `docs/archive/pr-summaries/pr-summary-5726.md` — reason: fixed in this diff
- **violation** — Boy Scout Rule: an edited module-header line was 129
  characters — evidence: `worker/deno/lib/self_heal_recovery.ts:23` — reason:
  fixed in this diff (re-wrapped)
- **clean** — Behaviour tests through `workOnIssueExecuteClaude`, temp dirs from
  `Deno.makeTempDir`, the `Result` convention, required parameters for the new
  inputs, fenced untrusted text, and Australian English. Review-enforced rules
  checked: dummy and "how" tests refused, Check where you insert, and
  over-engineering. Two constants that only tests read
  (`MAX_REMAINING_CRITERIA_LISTED` and `NARROW_SCOPE_ESCALATION_REPEATS`) were
  unexported in this diff. The regexes on agent text have hostile-run cases.

## Test Plan

- `worker/deno/tests/self_heal_recovery_5726_test.ts`:
  - New tests: `remainingCriteriaFromSummary` returning only the partial and
    missing texts in order, and returning `[]` without a closure block; the note
    listing the remaining criteria and staying unchanged without them; at most
    eight criteria, with the rest counted; a fence that an entry cannot close,
    and long entries cut; the planning reason ending with the count so the cap
    cuts it first; hostile whitespace and tilde runs; the escalation after three
    unchanged timeouts but not after two, and naming a missing fingerprint; a
    quality-gate stop is not a no-progress timeout; each further unchanged
    timeout gets a different rung (three, four and five pairwise different, six
    equal to five, `#N` replaced by the issue number).
  - Edited test: "completion retains all criteria in the plan reason and prompt
    note" gains only the new arguments (`0`, and an empty criteria list). Every
    assertion is unchanged, and with those inputs the builders produce the same
    text as before.
- `worker/deno/tests/execute_phase_self_heal_5726_test.ts`: four new tests
  through the execute phase. The note lists a missing entry and leaves out the
  met one. Without a summary file there is no section. The decompose reason
  posts `1 acceptance criterion is still partial or missing`, with a no-summary
  control. An unreadable summary logs a warning, still reaches the agent, and
  adds no section.
- `worker/deno/tests/self_heal_completion_5726_test.ts` (new file): the
  second-host hand-off, a slice PR leaving the parent open, and final completion
  assessing every criterion. These pin behaviour already on the base branch and
  are expected to pass there.
- `worker/deno/tests/self_heal_concurrent_claim_5726_test.ts` (new file):
  `self-heal #5726 - two hosts racing one decompose claim: exactly one wins`.
  Two `claimIssue` calls run under `Promise.all` against one stateful fake
  thread. Both reach `decompose` from the same history. Exactly one is claimed
  and the other returns `race_lost`. One lock remains, owned by the winner, who
  is the sole assignee, and every `gh` call is modelled. It pins the existing
  claim lock, so it passes on the base branch too. It is not a red-first test.
- TDD (the rung ladder): the new rung test failed on the previous head, whose
  four-timeout note has no "change the method", and passes with the change.
- TDD: the `remainingCriteriaFromSummary` tests and the execute-phase
  narrow-scope test were run before the implementation and failed. The module
  did not export the function, and the prompt lacked
  `### Remaining acceptance criteria`. All four self-heal test files then
  passed: 51 passed, 0 failed.
- This turn: the five self-heal test files that cover the change
  (`self_heal_recovery_5726_test.ts`, `self_heal_concurrent_claim_5726_test.ts`,
  `execute_phase_self_heal_5726_test.ts`, `self_heal_completion_5726_test.ts`,
  `self_heal_claim_gates_5726_test.ts`) were run with stdin from `/dev/null`: 53
  passed, 0 failed. `claim_evidence_lookup_test.ts`, which imports the module,
  also passed: 11 passed. The worker re-runs the full quality gate over this
  tree.
- `./quality.sh < /dev/null` on 8fef497a9:
  `Result: PASSED (with skipped
  checks)`. The skipped checks were config
  integration and checkov.
