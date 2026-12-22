## Summary

Apply material, scoped review across the fleet and independently verify
finding-specific rebuttals through the existing reviewer. No-change and mixed
rounds can resolve disproved claims without unnecessary production edits.

Closes #6047.

## Spec

### Intent and Rationale

- Material regressions, newly exposed/aggravated defects and unmet approved
  requirements in the delivered scope need correction. Unrelated existing
  defects use deduplicated linked issues; insignificant preferences need no
  changes or tickets. Correct partial increments retain the existing `Part of`
  rule.
- Extend the existing earlier-finding contract and verifier instead of adding
  another reviewer, deployment check or blanket gate.

### Essential Design Decisions

- `verifiedEarlierDisproofs` owns citation validation. The pre-PR verifier,
  feedback verifier, babysitter verifier and fleet posting path call it.
  Evidence identifies the original finding, exact head/base, base contract text
  and relevant head implementation/caller text. The independent reviewer judges
  meaning; matching citations establish provenance.
- Legacy persisted verdicts remain readable. Evidence is required only for the
  new `disproved` outcome, and validated index sets are regenerated per pass.
  Existing fixed/blocked records need no key migration.
- Settlement requires conclusive independent resolution and successful posting.
  Disproofs additionally check the live head/base. Missing, duplicate,
  malformed, fabricated, stale and unknown evidence stays unresolved. An outage
  can allow a fix push while leaving its review outstanding.
- Preserve claim/lease, branch/freshness, pre-flight, remote-push, description
  publication, fix-PR, independent review, human contract holds, bounded retry
  and auto-merge handling. Only review-repair settlement gains the conditional
  verifier path when finalisation had no push callback.

### Undiscoverable Facts

- Worker record: Intent revalidation: unverified — reviewed main@684ce0443fd4 —
  since 2026-12-20T19:49:10Z (issue opened) — NOT verified:
  `babysitter_review_verifier.ts` is named without a directory and is not a file
  at the root of main, so it was not checked; `earlier_findings.ts` is named
  without a directory and is not a file at the root of main, so it was not
  checked; `pr_feedback_processor.ts` is named without a directory and is not a
  file at the root of main, so it was not checked; `pr_feedback_verifier.ts` is
  named without a directory and is not a file at the root of main, so it was not
  checked
- Classification: actionable. Queried GitHub commit history since issue creation
  for the four resolved module paths, PR-feedback guidance and `INTENT.md`; none
  had newer commits. `INTENT.md` returns 404 on main. Read commit
  `684ce0443fd4344344282814a1e1a7e96851926b` and PR #6050; its
  replacement-removal contract remains intact.
- #5847 is open and its historical corpus is absent from this checkout.
  Deterministic repository fixtures and the existing scope fixtures exercise
  delivery and settlement, not model accuracy; no paid model calls were made.

## Evidence

Backend, prompts and documentation only; no visual surface changed.

```mermaid
flowchart LR
    F[Finding and implementer reply] --> V[Existing independent verifier]
    V --> C[Fixed or verified split-out]
    V --> D[Disproved with head/base and source citations]
    V --> U[Unresolved or unavailable]
    D --> G[Live revision check and per-finding reply]
    C --> P[Existing publication and settlement guards]
    G --> P
    U --> R[Existing independent review and retry]
```

Canonical scope delivery is updated in the standards, design principles, shared
core guidelines, reviewer brief/skill, feedback prompt and babysitter repair
prompt. Related rules checked: scoped split-out and correct increments (#5896),
independent review intent (#5846), affected defect paths/copies, required
checks, side-effect-preserving lint repairs and current contract/test
protection. Applied the revised rule to this diff: the change remains within
review adjudication/delivery; no unrelated production cleanup was added.

Provenance: #6047 — Apply material, scoped PR review fleet-wide and verify
evidence-backed rebuttals; #5896 — Merge the issue, split out what is found on
the way: stop scope creep in review rounds; #5846 — Preserve cross-provider
independent review and record actual provider pairing without disrupting
delivery; #5847 — Build a bounded offline reviewer accuracy benchmark from
confirmed historical PR outcomes.

## Test Plan

- Observed the new `independently disproved` parser regression in
  `worker/deno/tests/earlier_findings_3784_test.ts` and unsupported no-change
  settlement regression in
  `worker/deno/tests/pr_feedback_review_dismissal_3383_test.ts` fail against the
  original implementation, then pass. The new duplicate-diagnostic regression in
  `worker/deno/tests/pr_feedback_verifier_3784_test.ts` also went red before its
  correction.
- `worker/deno/tests/pr_feedback_verifier_3784_test.ts` —
  `feedback verifier - repository-grounded arithmetic, stale-anchor and lint
  rebuttals need no production edit`;
  actual disposable-verifier/source reads.
- `worker/deno/tests/babysitter_review_verifier_4657_test.ts` —
  `babysitter verifier - mixed valid and invalid advice resolves only after a
  contract-preserving display fix`;
  display and ledger both retain signed -3.
- `worker/deno/tests/pr_feedback_review_dismissal_3383_test.ts` and
  `worker/deno/tests/babysitter_review_dismissal_4657_test.ts` cover real
  settlement entry points, evidence replies, revision changes, failed posting,
  recovery without a commit and verifier outages.
- `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts` —
  `posting - scoped feature, dependency, CI, rollup and docs improvements survive
  unrelated debt; material findings still send back`;
  the unchanged malformed parser defect is reproduced, an existing issue is
  linked without duplication, and material regression/missed-acceptance fixtures
  still request changes.
- `worker/deno/tests/coding_guidelines_layers_2574_test.ts` pins delivery
  through every registered phase and babysitter repair kind. Existing
  shared-brief, scope, split-out, verifier, comments and processor regressions
  were retained.
- Existing expectation changes: an unavailable verifier still permits a fix
  push, but no longer retires its unverified review, as #6047 requires. Legacy
  fixed-record coverage remains. Successful verifier doubles now report a
  conclusive settlement result. The milestone fix-PR failure fixture and
  `worker/deno/tests/pr_feedback_reviewer_no_change_test.ts` supply that
  precondition so their original posting/retry/failure assertions remain live.
  `worker/deno/tests/review_scope_split_out_5896_docs_test.ts` also pins that
  current approved contracts supersede older issue wording. The
  dismissal-message assertion now describes rejected findings accurately in both
  mixed and no-change rounds. No existing test/assertion was removed.
- Final targeted Deno matrix: 367 passed, 0 failed across 19 relevant files.
  Formatting, targeted lint/type checks and Markdown linting passed. The initial
  gate's house-vocabulary failure is corrected.
- The completed full-gate run reported 39,937 parallel tests passed and three
  failures: two legacy no-change fixtures lacked the new independent-verdict
  precondition, and the opening-scope pin needed its scoped affected-instance
  wording retained. Those failures are repaired and pass in the final targeted
  matrix. Its formatting failure is also repaired; `deno fmt --check` passes.
  The gate's serial test pass was not run after the parallel failure.
- Completeness, type checking, lint, Mermaid, Markdown linting, Semgrep,
  Gitleaks and structural checks passed in that gate run. Config integration was
  skipped without a local `.config.json`; Checkov was skipped because neither
  the pinned binary nor its container image was available.

## Merge verification

The after-correction full-gate rerun was not started because the worker's budget
file refused it. Normal CI and independent review remain pending.

<!-- vibe-quality-gate-skipped required="1080s" remaining="637s" -->

**Full quality gate skipped — not enough run budget.** The full gate is skipped:
it needs 1080s (gate assumed 15m plus 180s to fix, commit and push) and only
637s of run budget remain. The targeted checks (formatter, linter, type check
and the tests covering the change) were run instead; the worker runs the full
gate again before the PR is raised.

## Not checked and residual risk

No live model-accuracy evaluation, deployment verification, push or PR creation
was performed by this executor. Citation provenance does not prove a rebuttal's
logic; the existing independent reviewer remains responsible for that judgement.
