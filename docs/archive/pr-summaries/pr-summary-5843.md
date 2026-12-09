## Summary

Behaviour-changing repairs now go back through the existing fleet reviewer
before they merge, instead of merging on an approval of an older head.

- **The gap the route audit found.** The default-branch ruleset keeps stale
  approvals (`dismiss_stale_reviews_on_push: false` in
  `infra/rulesets/main.json` and `worker/deno/lib/repo_settings_harden.ts`). A
  repair pushed onto a PR that `/review-fleet-prs` had already approved could
  therefore merge on that old approval before the reviewer's rule-8 delta review
  ran.
- **One owner.** `worker/deno/lib/repair_delta_review.ts` classifies the
  repair's own delta and fails closed. It does this in three steps:
  - A conflict resolution is always behavioural.
  - A repair that changes nothing, or only a PR summary file
    (`docs/archive/pr-summaries/pr-summary-<N>.md`), is low-risk.
  - Any other content change is behavioural, whitespace included, and so is a
    delta that cannot be read. For a behavioural repair it dismisses the fleet
    reviewer's own approvals (by whole-line marker) that are not at the current
    head. The existing reviewer then reviews the repaired delta.
- **Four call sites.**
  - The babysitter's CI, conflict and review repairs. A conflicting PR is
    treated as a conflict repair whatever else it fixes.
  - The worker's CI-fix processor.
  - The worker's merge-conflict processor, when it resolved conflicts or the
    agent repaired a failing pre-push check on a clean merge (that repair fails
    closed as behavioural).
  - The worker's PR-feedback (review-fix) processor, when it pushed to the PR's
    own head.
- **Review brief.** The shared review brief
  (`prompts/pr_review_brief/prompt.md`, step 3) now tells the reviewer to assess
  high-risk repair deltas explicitly, even when no test or earlier finding
  changed. The brief is shared by the read-only fleet reviewer and the pre-PR
  verifier, so its evidence rule defers to each caller's review context: a
  caller that may run tests runs the focused test against the head, a read-only
  one reads the CI run at the head and never runs the change's code, and neither
  may claim a test ran when it did not.

Part of #5843.

## Spec

### Intent and Rationale

- **Reuse the existing review.** The fleet reviewer already reviews every new
  head into the default branch (SKILL.md rule 8). What was missing was a
  guarantee that this review decides before a stale approval lets the repaired
  head merge, plus explicit instructions on what to look for in a repair. So no
  second reviewer, check, agent call or CI run is added.
- **Targeted dismissal.** Dismissal is targeted, not a ruleset-wide
  `dismiss_stale_reviews_on_push`. The ruleset setting would also dismiss
  approvals on every behind-branch refresh, which breaks the
  approve-then-refresh flow (SKILL.md rule 9).

### Essential Design Decisions

- **Fail closed on classification.** Classification is by path only: any content
  change other than a PR summary file is behavioural. An earlier
  whitespace-insensitive diff (`-w`) let a string-literal or Python/YAML
  indentation change keep a stale approval. The trade-off is that a
  formatting-only repair now waits for the reviewer's re-review, which runs on
  every new head anyway. It costs no extra agent call or CI run, only merge
  latency.
- **Which approvals are touched.** Only approvals with the
  `_Automated review by /review-fleet-prs._` line on its own line are dismissed
  (`hasReviewMarkerLine` in `worker/deno/lib/fleet_review_hold.ts`). Approvals
  without that line, such as human approvals, are kept, and so is one already at
  the pushed head. Every route passes the pushed commit, and the dismissal
  re-reads the PR until GitHub reports it (the PR read lags a push); if GitHub
  never does, it throws rather than keep an approval of the pre-push head.
  Change requests are never dismissed by this path.
- **Failure handling differs by route.**
  - In the babysitter the dismissal runs before the body sync, so a failed sync
    or publish cannot skip it. A review repair's failure throws, so its
    pending-publication record retries it on the next scan. A CI or conflict
    repair has no such record, so its dismissal is retried in the same pass (3
    attempts) and a final failure is logged as a warning that the approval
    stands.
  - The worker's three processors log a warning naming the consequence and carry
    on. Their existing contract (Issues #3089, #4291) is that a post-push
    failure never blocks the run or the auto-merge re-arm. That residual race is
    recorded as `partial` below.
- **No double verification.** A babysitter review repair is still verified once
  by the #4657 verifier. The stale-approval dismissal is not a verification.

### Undiscoverable Facts

- **Intent revalidation record.** Its first line reads: "Intent revalidation:
  unverified — reviewed main@8e087310eaef — since 2026-12-06T20:03:04Z (issue
  opened) — NOT verified". The worker's check was unverified. An earlier run on
  this branch listed the commits with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-06T20:03:04Z&path=<file>"`
  for `worker/deno/commands/fleet_pr_babysitter.ts`,
  `worker/deno/lib/babysitter_review_verifier.ts`, `prompts/ci_fix/prompt.md`
  and `INTENT.md`, and none came back. Classification: **actionable**.
- **The cited paper.** arXiv 2612.02421 was not fetched or verified. No claim
  here relies on it.
- **The PR-feedback route.** The worker's PR-feedback processor does not re-arm
  auto-merge itself (`worker/deno/lib/pr_feedback_processor.ts` has no
  `enableAutoMerge` call), so its dismissal sits after the body sync.

## Evidence

This is a backend and prompt change; there is no UI.

```mermaid
flowchart TD
    R[CI, conflict or review-fix repair pushed] --> C{classify the repair's own paths}
    C -->|no change, or only a PR summary file| L[approval stands, no extra gh call]
    C -->|any other change, a conflict, or unreadable| D[dismiss /review-fleet-prs approvals not at the pushed head]
    D --> V[existing reviewer's rule-8 review of the repaired delta, brief step 3 repair check]
    V -->|approve| M[auto-merge proceeds]
    V -->|request changes| F[normal send-back and repair]
```

**Offline evaluation.**
`worker/deno/tests/repair_delta_review_eval_5843_test.ts` runs 9 deterministic
fixtures through the real `assessRepairDelta` in a temporary git repository,
against a stateful GitHub fake. The aggregates are computed and asserted by the
test:

| Measure                                              | Candidate (this PR)                    |
| ---------------------------------------------------- | -------------------------------------- |
| Deliberately wrong green repairs routed to re-review | 5 of 5                                 |
| Harmless repairs routed (false positives)            | 1 of 2 (the formatting-only re-indent) |
| Summary-only repair                                  | kept, 0 `gh` calls                     |
| Genuine fix                                          | routed: one correct re-review          |
| Conflict repair                                      | routed                                 |

- **The 5 wrong repairs.** Swallowed exception, removed validation, weakened
  assertion, wrong boundary, and a coverage exclusion.
- **Baseline.** The base branch has no dismissal path, so every repair keeps the
  approval: 0 of 5 wrong repairs routed. This is by construction, not measured.
- **Executable negative control.** Each repaired `parsePort` runs against one
  expected-outcomes table: success, boundaries 1 and 65535, and errors 0, 65536
  and `abc`.
  - The swallowed-exception repair fails on 0, 65536 and `abc`.
  - The removed-validation repair fails on 0 and 65536.
  - The wrong-boundary repair fails on 65536.
  - The genuine fix passes all six.
  - Every fixture that fails the table is asserted, through the real classifier,
    to be `behavioural`, and its approval ends `DISMISSED`.
- **Limitations.**
  - "Routed" means the repair re-enters the existing review, not that a defect
    was detected. Detection depends on the reviewer model, which was not run.
  - Model tokens and repair latency were not measured.
  - No extra agent calls or CI runs are made by construction: the change adds
    only `gh` API calls.
  - The sample is 9 synthetic fixtures, not historical repairs.

**Issue numbers cited:**

- #4657: independent review-dismissal verifier.
- #5149: approvedAt delta review.
- #3089 and #4291: post-push failures never block the re-arm.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace actual CI-fix, review-fix and conflict repair paths
  (ordinary worker and fleet babysitter), including which existing independent
  review examines each exact repaired head — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a review repair that also resolves a conflict dismisses the stale approval as a conflict repair`,
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts::a pushed behavioural review fix dismisses the stale fleet approval`,
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::a pushed behavioural CI fix dismisses the stale fleet approval`
  — reviewer: partial — reason: in the worker processors a failed dismissal is
  only a warning, so the old approval can still stand there; the babysitter
  review-repair route the reviewer flagged is now routed and tested
- **met** — Make the existing independent review explicitly assess high-risk
  repair deltas, even if no test or earlier review finding was changed —
  evidence: `prompts/pr_review_brief/prompt.md` step 3,
  `.claude/skills/review-fleet-prs/SKILL.md` rule 8,
  `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts` — reviewer:
  met
- **met** — For a concrete behavioural risk, independently establish expected
  success, error and relevant boundary outcomes and verify focused executable
  evidence against the exact repaired content when practical — evidence:
  `prompts/pr_review_brief/prompt.md` step 3,
  `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts::the repair check defers its access rule to the caller's review context`,
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta evaluation: executable negative control`
  — reviewer: met (the brief is prompt text; no test runs the reviewer model on
  it)
- **partial** — Keep executable verification within existing isolated execution
  and credential boundaries — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::fix(): a CI repair whose first dismissal fails still ends with the stale approval DISMISSED`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a second scan after a successful dismissal dismisses nothing more`
  — reviewer: partial — reason: "invalidate only materially stale evidence" is
  not met, because any non-summary change invalidates the approval (it fails
  closed), and the worker processors' failure race remains
- **partial** — No new required GitHub check, deployment gate, mandatory human
  approval, unconditional second reviewer, full-suite rerun, broad
  mutation/fuzzing campaign, duplicated business rules, or additional permanent
  service — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a summary-only CI repair keeps the approval and makes no review reads`
  — reviewer: partial — reason: formatting-only, build-only and lockfile repairs
  now wait for the re-review (no extra agent call or CI run, only merge
  latency), and a worker CI fix that merged the base is routed
- **partial** — TDD through actual orchestration entry points — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a CI repair that swallows an exception dismisses the stale approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a legitimate approved contract change still proceeds and re-enters review`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a review-fix repair verifies once and dismisses the stale fleet approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a resumed publication fails closed and dismisses the stale approval`
  — reviewer: partial — reason: removed validation, weakened assertion and wrong
  boundary run through the owner functions in the evaluation, not through an
  orchestration entry point; the outcome asserted is routing, not the reviewer's
  verdict
- **partial** — Include a small bounded offline evaluation against
  representative historical repairs or deterministic fixtures — evidence:
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta routing: measured gh calls, dismissals and aggregates`
  — reviewer: partial — reason: #5695's lifecycle/learning telemetry is not
  reused, tokens and latency are not measured, and the baseline is by
  construction
- **unrequested** — Dismissing the fleet reviewer's stale approvals as the
  routing mechanism — reviewer: unrequested — reason: the route audit showed the
  ruleset keeps stale approvals, so without this the existing review cannot
  decide on the repaired head before merge
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5843.json` —
  reviewer: unrequested — reason: the repository's lib sweep-coverage check
  requires a ledger entry for the new `repair_delta_review.ts` module
- **unrequested** — A worker CI fix that merged the base, and a resumed
  babysitter publication, always route the approval — reviewer: unrequested —
  reason: fail-closed simplifications where the repair's own delta is not known
  (`SIMPLE-ON-PURPOSE` in `worker/deno/lib/pr_ci_processor.ts`)

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Writing a gate over text: a whitespace-insensitive diff let
  string-literal and indentation changes classify low (fail open), and an
  unparsable numstat row was skipped — evidence:
  `worker/deno/lib/repair_delta_review.ts:129` — reason: fixed in this diff
  (classification is by path from `--name-only`, so any content change is
  behavioural; tests cover a string-literal change, a TypeScript re-indent and a
  Python re-indent)
- **violation** — Tautological evaluation: the baseline literal was asserted
  against itself, and the negative control called no production code — evidence:
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts:312` — reason: fixed
  in this diff (aggregates are measured from a stateful fake, and the control
  asserts through `assessRepairDelta` that every failing fixture is
  `behavioural`)
- **violation** — Nothing exists only for a test to read: the dismissal return
  value and `RepairDeltaAssessment.files` were read only by tests — evidence:
  `worker/deno/lib/repair_delta_review.ts:287` — reason: fixed in this diff
  (both removed; tests assert the fake's final review states)
- **violation** — Fakes asserted only recorded request arguments — evidence:
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts:66` — reason:
  fixed in this diff (the CI, PR-feedback and merge-conflict fakes validate
  `PUT`, `event=DISMISS` and a non-empty `message`, flip the review to
  `DISMISSED`, and the tests assert final states)
- **violation** — The shared brief's repair check hard-coded the read-only fleet
  reviewer's rule ("Never run the change's code yourself"), contradicting the
  pre-PR verifier's shell-mode context that renders the same brief — evidence:
  `prompts/pr_review_brief/prompt.md:78` — reason: fixed in this diff (the rule
  defers to `{{REVIEW_CONTEXT}}`; pinned by
  `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts`)
- **violation** — The PR summary described an earlier iteration (three call
  sites, no feedback-route test) — evidence:
  `docs/archive/pr-summaries/pr-summary-5843.md:22` — reason: fixed in this diff
  (rewritten against the head)
- **violation** — The docs said a conflict resolution is always behavioural and
  that every repair is classified, but babysitter review repairs, including
  conflicting ones, skipped the dismissal — evidence:
  `docs/workflows/fleet-pr-babysitter.md:433` — reason: fixed in this diff (the
  babysitter now routes every pushed repair, and a conflicting PR as a conflict
  repair)
- **clean** — The reviewer found these compliant:
  - Review-enforced rules: Check where you insert (all hunks);
    documentation-drift tests (none added).
  - Australian English and the `SIMPLE-ON-PURPOSE` form.
  - Redaction of the dismissal message and a missing-key rejection for
    `commit_id`.
  - A failure-reason test that asserts git's `bad object` cause.
  - Shallow-checkout safety, temporary-directory isolation and one owner module.
  - No named-but-absent tests and no workflow change.
  - The Mermaid diagram.
  - Existing-test edits are fixture-only, with no expected value changed.

## Test Plan

**Added**

- `worker/deno/tests/repair_delta_review_5843_test.ts` (22 tests):
  - path classification, including summary look-alikes and conflicts;
  - real-git assessment of a TypeScript re-indent, a string-literal whitespace
    change and a Python re-indent (all behavioural), a summary-only change and
    no change (both low);
  - an unknown ref failing closed with git's `bad object` cause;
  - dismissal against a stateful fake: final review states, kind-named messages,
    human and look-alike approvals kept, malformed payloads and `gh` failures
    throwing.
- `worker/deno/tests/babysitter_stale_approval_5843_test.ts` (14 tests, through
  `finishBabysitterRepair` and `fix()`). It covers:
  - CI, conflict and review repairs, and a review repair on a conflicting PR;
  - a summary-only repair (0 review reads) and a whitespace re-indent (routed);
  - an approval at the pushed head, and a human approval;
  - a resumed publication and an approved contract change;
  - through the real `fix()` with production wiring: a CI repair whose first
    dismissal fails still ends DISMISSED in the same pass, one whose dismissal
    keeps failing logs that the approval stands, and a failed description
    publish no longer skips the dismissal. All three were observed red against
    the previous babysitter code;
  - through the real `fix()`, a review repair whose dismissal fails every
    attempt: `fix()` rejects, the change request and the approval are left
    alone, and the next scan resumes the pending record, dismisses the approval
    and the change request with no second agent session. Observed red with the
    review-repair `throw` path replaced by the CI warn path.
- `worker/deno/tests/repair_delta_review_5843_test.ts`, the CI processor suite
  and the merge-conflict suite also cover a PR read that still reports the
  pre-push head: the stale approval still ends DISMISSED, and a read that never
  reaches the pushed head throws instead of reporting "dismissed 0".
- `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts` (4 tests),
  `worker/deno/tests/pr_feedback_processor_stale_approval_5843_test.ts` (3
  tests) and five Issue #5843 tests in
  `worker/deno/tests/pr_merge_conflict_processor_test.ts`, including a clean
  merge the agent repaired through a pre-push repair round (the approval ends
  DISMISSED, the human approval stays APPROVED; observed red without the
  `repairRounds` route). These cover each
  worker processor's entry point, with stateful fakes. The feedback suite was
  observed red (1 passed, 2 failed) with the new call commented out, and green
  after it was restored.
- `worker/deno/tests/repair_delta_review_eval_5843_test.ts`: the offline
  evaluation and the executable negative control.
- `worker/deno/tests/pr_review_brief_repair_evidence_5843_test.ts` (3 tests):
  renders the brief through `buildPrePrVerifierPrompt` in its shell and
  read-only modes, and asserts the repair check defers its access rule to the
  review context instead of forbidding a run outright. All 3 were observed red
  against the previous brief text and green after the fix.

**Edited existing tests (fixture-only)**

- `worker/deno/tests/support/babysitter_harness.ts`,
  `worker/deno/tests/babysitter_review_dismissal_4657_test.ts` and
  `worker/deno/tests/fleet_pr_babysitter_test.ts`: the fakes answer the PR-head
  read and give reviews the `commit_id` and `body` fields GitHub sends. The
  babysitter now routes review repairs, so these suites reach that read. No
  expectation was removed or changed. The #4657 verifier assertions still fail
  without the code they are named for.

**Results on the final head**

- `./quality.sh < /dev/null` passed on the head before the brief fix
  (`Result: PASSED (with skipped checks)`; `config integration` and `checkov`
  skipped by the gate itself). That includes `deno tests`, lint, type check,
  fmt, semgrep, gitleaks, markdownlint and the completeness checks.
- The executors' targeted runs on these suites passed: 24 (repair delta and
  evaluation), 46 (babysitter stale-approval and #4657), 126 (the three
  processor suites) and 125 (`fleet_pr_babysitter_test.ts`), all with 0
  failures.
- After the brief fix, every suite that reads
  `prompts/pr_review_brief/prompt.md` passed: 202 tests, 0 failures.

**Not done or not checked**

- The reviewer model was not run against the new brief.
- Tokens and latency were not measured, and #5695 telemetry is not reused.
- arXiv 2612.02421 was not verified.
- The spec reviewer re-judged only the brief-evidence criteria (the second and
  third) after the brief fix, and rated both met. The other criteria and the
  standards review were judged before the last fix commits; their findings are
  answered above but were not re-reviewed.
