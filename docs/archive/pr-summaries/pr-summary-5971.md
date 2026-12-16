## Summary

PR #5985 (merged) splits issues that mix code and post-release verification
criteria at intake. This PR covers the milestone part of the rule. An issue
being admitted whose acceptance criteria are all post-release verification, and
that sits in a milestone, is now taken out of that milestone. Its body and
labels stay unchanged, one comment says why, and the claim is released. The
milestone can then complete without waiting for verification of its own rollup.

`DESIGN-PRINCIPLES.md` no longer says the intake split is undelivered. The
operator doc describes the new path, including both of its failure outcomes.

The #5892 PR-stage path, a code-PR merge-gate fixture and an "ask the one
unresolved choice" path are still open. Criterion 3 (milestone rollup) is
delivered only for an issue that is claimed; an unclaimable evidence issue with
no deployment prerequisite stays in its milestone. Part of #5971.

## Spec

### Intent and Rationale

- The owner rule is that a milestone must not contain post-release verification
  that waits on its own rollup. Successors filed by the split are already
  created without a milestone. This PR also covers a pure evidence issue that
  was put in a milestone by hand or by an earlier plan.
- Detaching at intake reuses the existing split chokepoint
  (`runMixedVerificationIntake`). It needs no new scan, and it runs before
  anything is implemented.

### Essential Design Decisions

- The issue body is never edited by a detach, so the content-approval gate is
  not touched. The detached issue therefore gains no `Requires deployment of #N`
  line. A run that finds the code not yet deployed ends with the issue prompt's
  `Requires deployment of #N` blocked shape, which holds it.
  - The Spec reviewer called this wrong against "Dependency must be on the
    code's landed/released revision".
  - I kept it because an evidence issue sitting in a milestone names no code
    issue the worker could choose without guessing.
  - The run that follows asks for no human verification and claims no success.
- The #5725 detach's one-attempt guard (`canDetachVerification` and its recovery
  record) is deliberately not applied. That guard respects a person putting the
  issue back. Here the owner rule says evidence issues sit outside every
  milestone, so a re-attached issue is detached again, once per claim, with one
  comment each time. The guards that are kept:
  - fail-loud rejection with `mixed_verification_rejected:`
  - claim release on every exit
  - consequential gates classified as code, so an issue carrying one is never
    detached
- `detachFromMilestone` removes the milestone first and posts the comment
  second. If the removal fails, the issue stays in its milestone. If the comment
  fails after a removal, the issue is already out. Either way the run fails
  loud.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@278c98897b60 — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. PR #5985
  (merge commit 278c98897b) already delivers the intake split. This PR
  implements the milestone remainder.
- #5892 is still open, so the PR-stage path it owns does not exist on main.
- The Spec and Standards reviewers failed on their default model with
  `You've reached your Fable limit` (HTTP 429). Both were re-run on Opus.

## Evidence

Backend and worker change only; no UI file is touched.

```mermaid
flowchart LR
    A[Claim: clarity phase] --> B{Criteria mixed?}
    B -- yes --> S[Split to an unmilestoned successor\nPR #5985]
    B -- no --> P{All criteria post-release evidence\nand issue in a milestone?}
    P -- no --> C[Admit, implement as before]
    P -- yes --> D[gh issue edit --remove-milestone\nthen one comment]
    D --> R[Release claim, early exit\nmixed_verification_detached]
    R --> N[Next cycle: runs outside the milestone]
    D -. removal or comment fails .-> F[failure: mixed_verification_rejected]
```

Issue numbers cited in the diff:

- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR
- #5725: the existing lone-verification milestone detach in
  `milestone_deadlock_recovery.ts`

## Reproduction

- **symptom** — a pure post-release evidence issue inside a milestone was
  admitted unchanged and kept its milestone, so the milestone waited on
  verification of its own rollup.
- **status** — `verified` — the base `mixed_verification_intake.ts` and
  `clarity_assessment_phase.ts` were restored with the final test file kept, and
  `deno test -A --no-check tests/mixed_verification_milestone_5971_test.ts` gave
  `FAILED | 4 passed | 4 failed`. The red tests are the detach, the rollup
  through the summary-PR merge gate, the failed removal and the comment failure.
  At the head all 8 pass.
- **regression test** —
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts::milestone intake - a pure-evidence issue is removed from its milestone so the milestone can roll up`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — A coding issue must have an independently achievable
  merge/closure criterion … Any actual-account, owner/operator, production-read,
  real-client or post-release empirical verification of that implementation MUST
  be a separate linked issue — evidence:
  `worker/deno/lib/mixed_verification_intake.ts`,
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts` — reviewer:
  partial — reason: enforced where the wording classifier matches; no new
  grill/planning hook in this PR (the planning and grill-me prompts carry the
  rule from PR #5985).
- **partial** — At grill/planning, direct work-on/top-priority and retry intake,
  classify acceptance criteria … Reject mixed-form tickets from direct
  implementation until safely split or clarified — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue files an unlabelled, unmilestoned successor, splits the parent and releases the claim`
  — reviewer: partial — reason: no "ask only the specific unresolved choice"
  path; a reused successor lacking a criterion is rejected each cycle until
  corrected.
- **partial** — A milestone must not contain post-release verification that
  waits on its own rollup. Place evidence successors outside the milestone —
  evidence:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts::milestone intake - a pure-evidence issue is removed from its milestone so the milestone can roll up`
  — reviewer: partial — reason: the detached issue gains no deployment
  prerequisite until its own run reports one. The detach happens only when the
  issue is claimed, so an unclaimed evidence issue with no deployment line still
  waits in its milestone (one held by `Requires deployment` is never claimed).
- **partial** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path … No duplicate successor
  on repeated scans, no lost acceptance — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts` — reviewer: partial
  — reason: blocked: stSoftwareAU/VibeCoder#5892 — the PR-stage path does not
  exist on main yet; repeated scans already reuse one successor.
- **met** — 1. Mixed Rust/PWA task with automated tests + actual IBKR
  observation after deploy: admission/planning refuses mixed form, splits into a
  work issue and standalone verification issue — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue files an unlabelled, unmilestoned successor, splits the parent and releases the claim`
  (now also asserts nothing is closed or commented as done),
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - mixed Rust/PWA fixture splits the IBKR line only`
  — reviewer: met
- **met** — 2. Real ChatGPT connector login after deployed metadata: a code-only
  issue is actionable, actual-client check is a separate dependent issue —
  evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - real ChatGPT connector fixture is mixed`
  — reviewer: met
- **partial** — 3. A milestone with only its own post-release validation
  outstanding must roll up after coding passes; evidence is outside milestone,
  not a circular dependency — evidence:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts::milestone intake - after the detach the milestone's summary PR may merge; an evidence issue kept in it blocks the rollup`
  (the real `decideSummaryPrMerge` blocks while the evidence issue is kept, and
  allows the merge after the detach) — reviewer: partial — reason: the test
  proves only the claimed-issue case, where the detach runs inside
  `workOnIssueClarityPhase`. A pure evidence issue that is never claimed (for
  example `needs-human`, excluded by `issue_filter.ts`, with no
  `Requires deployment` line) never reaches that phase, so it stays in the
  milestone. `milestone_deadlock.ts` recovery needs a declared
  dependency/deployment edge and does not cover it, and
  `milestone_children_gate.ts` still reports `open-children`. That milestone can
  still be held. Left open under #5971.
- **met** — 4. A pure coding or pure evidence task is not split. A
  security-mandated approval or real-account capability gate for enabling
  dangerous/live behaviour is not bypassed — evidence:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts::milestone intake - evidence beside a sign-off gate is split, not detached, and the gate stays in the milestone`
  — reviewer: met
- **partial** — 5. Verify with hermetic fixtures of intake, dependency/phase
  routing, milestone and PR gate paths … Update the canonical design principles
  and workflow docs — evidence:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts` (including the
  summary-PR merge-gate rollup test), `DESIGN-PRINCIPLES.md`,
  `docs/workflows/projects-and-dependencies.md` — reviewer: partial — reason:
  intake, phase and milestone-rollup fixtures exist, but no code-PR merge-gate
  fixture does; the milestone removal is a second hand-written detach beside
  #5725 (scoped differently, see Essential Design Decisions).

## Merge verification

- CI on the head: pending until observed.
- Routine code review: awaiting code review.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — prose about the PR's own change must match the head: the doc
  said a failed detach leaves the issue in its milestone, but a comment failure
  after the removal does not — evidence:
  `docs/workflows/projects-and-dependencies.md` — reason: fixed in this diff
  (both outcomes described; the comment-failure test added)
- **violation** — every outcome of a branch needs a test: edit succeeds, comment
  fails — evidence:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts` — reason: fixed
  in this diff
- **violation** — a new path to an existing outcome keeps that outcome's guards:
  the #5725 detach's one-attempt record is not applied — evidence:
  `worker/deno/lib/mixed_verification_intake.ts` — reason: fixed in this diff
  (exclusion stated with its reason in the operator doc and under Essential
  Design Decisions: the owner rule says evidence issues sit outside every
  milestone, so a re-attachment is undone once per claim)
- **violation** — remove only what you can prove you added (milestone removed
  without provenance) — evidence:
  `worker/deno/lib/phases/clarity_assessment_phase.ts` — reason: fixed in this
  diff (the removal is what the issue requires, not the release of the worker's
  own state; the comment records each removal and the doc names the repeat)
- **clean** — secret redaction via the `gh` chokepoint; fail loud; new argument
  reaches the production caller (`ctx.milestoneTitle`); tests drive
  `buildProductionIntakeDeps` over the stateful store and assert outcomes, not
  calls; new tests go red on base; refusal test reaches its rule; Australian
  English; no workflow change; edited existing tests only gain a rejecting
  `detachFromMilestone` fake and still reach the split. No rule in
  `CODING-STANDARDS.md` is marked review-only. Optional items addressed: the
  file header and `@param deps` now name the detach; "never claimed" is scoped
  to while the hold stands.

## Test Plan

- `worker/deno/tests/mixed_verification_milestone_5971_test.ts` (new, 8 tests),
  driving `workOnIssueClarityPhase` with `buildProductionIntakeDeps` over the
  fake store in `worker/deno/tests/support/routing_fake_gh.ts`. That fake now
  models `issue edit --remove-milestone` and `issue list --milestone`.
  - A pure-evidence issue in a milestone is detached. The body and labels are
    unchanged, there is one comment, the claim is released, and
    `listOpenMilestoneIssueNumbers` for the milestone is `[]`.
  - With no milestone, or an empty milestone title, the issue continues
    untouched.
  - A code-only issue stays in its milestone.
  - Evidence beside a sign-off gate is split, not detached.
  - A failed removal keeps the milestone and fails with
    `mixed_verification_rejected` naming `HTTP 502`.
  - A comment failure after the removal fails loud with the issue already out.
  - The milestone rolls up: `decideSummaryPrMerge`, reading the milestone's
    members from the same store, blocks the summary PR on the evidence issue
    while it is kept in the milestone (coding issue closed) and allows it
    (`no-open-children`) after the detach. The evidence issue stays open.
- `worker/deno/tests/mixed_verification_intake_5971_test.ts`: the mixed Rust/PWA
  phase test also asserts no false success: the run exits early, and the work
  issue and the verification issue are both open with no comment on the work
  issue.
- Three existing test files gain a rejecting `detachFromMilestone` fake:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/content_approval_evidence_split_5971_test.ts` and
  `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts`. No
  expected value changed. Their inputs carry no milestone, so they still reach
  the split.
- Every test file importing the fake or the intake (11 files):
  `ok | 267 passed | 0 failed | 1 ignored` before the review-fix commit. After
  it, the two intake test files gave 80 passed, 0 failed. With the rollup and
  no-false-success tests added: `ok | 81 passed | 0 failed`.
- Full gate: `./quality.sh < /dev/null` at `8780c83e65`:
  `Result: PASSED (with
  skipped checks)`. The config integration and checkov
  stages were skipped by the gate.
- Related rules checked: the `DESIGN-PRINCIPLES.md` verification-issue principle
  and the "Fully unattended operation" bullet (the stale "not yet delivered:
  #5971" sentence was fixed). I applied the rule to this PR's own diff: the new
  successor and the detached issue are both outside milestones, and nothing else
  was flagged.

### Not done

- The #5892 PR-stage path (still open), a code-PR merge-gate fixture, and an
  "ask the one unresolved choice" path.
- A deployment prerequisite added to a detached issue, and a detach for an
  evidence issue that is never claimed (for example `needs-human` with no
  `Requires deployment` line). Regression criterion 3 is therefore partial: such
  an issue stays in its milestone and `milestone_children_gate.ts` still reports
  `open-children`.
