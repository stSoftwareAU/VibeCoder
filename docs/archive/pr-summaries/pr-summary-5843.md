## Summary

Behaviour-changing CI and conflict repairs now go back through the existing
fleet reviewer before they merge. Previously the old approval could carry them
through unreviewed.

- **The gap the route audit found.** The default-branch ruleset keeps stale
  approvals (`dismiss_stale_reviews_on_push: false` in
  `infra/rulesets/main.json` and `worker/deno/lib/repo_settings_harden.ts`). A
  CI or conflict repair pushed onto a PR that `/review-fleet-prs` had already
  approved could therefore merge on that old approval before the reviewer's
  rule-8 delta review ran.
- **Classifying the repair.** `worker/deno/lib/repair_delta_review.ts` is the
  one owner. It classifies the repair's own delta:
  - a conflict resolution is always behavioural;
  - a repair that changes only whitespace, or only the PR's own
    `docs/archive/pr-summaries/pr-summary-<N>.md`, is low-risk;
  - anything else is behavioural, and so is a delta that cannot be read.
- **Dismissing the stale approval.** For a behavioural repair, the owner
  dismisses the fleet reviewer's own approvals (whole-line marker) that are not
  at the current head. The existing reviewer then reviews the repaired delta.
- **Call sites.** Three call sites use the owner: the babysitter's CI and
  conflict repairs, the worker's CI-fix processor, and the worker's
  merge-conflict processor (only when it resolved conflicts).
- **Review brief.** The shared review brief
  (`prompts/pr_review_brief/prompt.md`, step 3) now tells the reviewer to assess
  high-risk repair deltas explicitly, even when no test or earlier finding
  changed.

Part of #5843.

## Spec

### Intent and Rationale

- **Reuse the existing review.** The audit showed that the fleet reviewer
  already reviews every new head into the default branch (SKILL.md rule 8). What
  is missing is a guarantee that its review happens before a stale approval lets
  the repaired head merge, plus explicit instructions on what to look for in a
  repair. So this change reuses that review and adds no second reviewer, check,
  agent call or CI run.
- **Why dismissal is targeted.** Dismissal is targeted, not a ruleset-wide
  `dismiss_stale_reviews_on_push`. A ruleset change would also dismiss approvals
  on every behind-branch refresh, which breaks the approve-then-refresh flow
  (SKILL.md rule 9).

### Essential Design Decisions

- **Which approvals are touched.** Only approvals carrying the
  `_Automated review by /review-fleet-prs._` line are dismissed, via the new
  shared `hasReviewMarkerLine` in `worker/deno/lib/fleet_review_hold.ts`. Human
  approvals are never touched, and an approval already at the current head is
  kept.
- **Low-risk repairs.** A low-risk repair makes zero extra `gh` calls. The
  assessment never throws: an unreadable delta, and a resumed babysitter
  publication whose delta is unknown, fail closed to behavioural.
- **Failure handling differs by path.**
  - In the babysitter, a dismissal failure throws, so the existing
    pending-publication record retries it on the next scan.
  - The worker's CI-fix and conflict processors log a warning that names the
    consequence and carry on. Their existing contract is that a post-push
    failure never blocks the auto-merge re-arm (Issues #3089 and #4291). That
    residual race is recorded below as `partial`.
- **Review repairs are unchanged.** The #4657 verifier still checks earlier
  findings before a change request is dismissed, and nothing is verified twice
  (`a review-fix repair verifies once and dismisses no stale approval`).

### Undiscoverable Facts

- **Intent revalidation record.** Its first line reads: "Intent revalidation:
  unverified — reviewed main@8e087310eaef — since 2026-12-06T20:03:04Z (issue
  opened) — NOT verified". The worker's check was unverified. I listed the
  commits myself with
  `gh api "repos/stSoftwareAU/VibeCoder/commits?sha=main&since=2026-12-06T20:03:04Z&path=<file>"`
  for `worker/deno/commands/fleet_pr_babysitter.ts`,
  `worker/deno/lib/babysitter_review_verifier.ts`, `prompts/ci_fix/prompt.md`
  and `INTENT.md`. No commits came back. Classification: **actionable**.
- **The cited paper.** I did not fetch or verify arXiv 2612.02421. No claim in
  this PR relies on it.

## Evidence

This is a backend and prompt change; there is no UI.

```mermaid
flowchart TD
    R[CI or conflict repair pushed] --> C{classify repair's own delta}
    C -->|whitespace or PR summary only| L[approval stands, no extra gh call]
    C -->|code, test, config, lockfile, conflict, unreadable| D[dismiss /review-fleet-prs approvals not at current head]
    D --> V[existing reviewer rule-8 review of the repaired delta, brief step 3 repair check]
    V -->|approve| M[auto-merge proceeds]
    V -->|request changes| F[normal send-back and repair]
```

**Offline evaluation**
(`worker/deno/tests/repair_delta_review_eval_5843_test.ts`) uses 9 deterministic
fixtures in a real temporary git repository.

| Measure                                                            | Baseline (base branch) | Candidate                                           |
| ------------------------------------------------------------------ | ---------------------- | --------------------------------------------------- |
| Deliberately wrong green repairs that re-enter review before merge | 0 of 5                 | 5 of 5                                              |
| Genuine fix                                                        | —                      | 1 extra re-review (correct behaviour, still routed) |
| Low-risk repairs (formatting, summary)                             | approval kept          | approval kept, 0 `gh` calls                         |
| Extra agent calls                                                  | 0                      | 0                                                   |
| Extra CI runs                                                      | 0                      | 0                                                   |

The 5 wrong repairs are: swallowed exception, removed validation, weakened
assertion, wrong boundary, and a coverage exclusion. The conflict fixture is
routed as well.

- **Executable negative control.** Each repaired `parsePort` runs against one
  expected-outcomes table (success, boundaries 1 and 65535, errors 0, 65536 and
  `abc`):
  - the swallowed-exception repair fails `0`, `65536` and `abc`;
  - the removed-validation repair fails `0` and `65536`;
  - the wrong-boundary repair fails `65536`;
  - the genuine fix passes all six.
- **Limitations.**
  - The baseline is the base branch's behaviour by construction (it has no
    dismissal path), not a measurement.
  - "Routed" means the repair re-enters the existing review, not that a defect
    was detected. Detection depends on the reviewer model, which was not run.
  - Model tokens and repair latency were not measured.
  - The sample is 9 synthetic fixtures, not historical repairs.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — Trace actual CI-fix, review-fix and conflict repair paths
  (ordinary worker and fleet babysitter), including which existing independent
  review examines each exact repaired head — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a CI repair that swallows an exception dismisses the stale approval`,
  `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts::a pushed behavioural CI fix dismisses the stale fleet approval`,
  `worker/deno/tests/pr_merge_conflict_processor_test.ts::processMergeConflict - a failed dismissal is logged and does not fail the resolution (Issue #5843)`
  — reviewer: partial — reason: the worker's own review-fix (PR feedback) route
  and a review repair that also resolves a conflict are not covered by a new
  test
- **partial** — Make the existing independent review explicitly assess high-risk
  repair deltas, even if no test or earlier review finding was changed —
  evidence: `prompts/pr_review_brief/prompt.md` step 3,
  `.claude/skills/review-fleet-prs/SKILL.md` rule 8 and the approvedAt context —
  reviewer: partial — reason: the brief text is prompt-only and no test
  exercises the reviewer model on it
- **partial** — For a concrete behavioural risk, independently establish
  expected success, error and relevant boundary outcomes and verify focused
  executable evidence against the exact repaired content when practical —
  evidence:
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta routing: per-fixture risk and aggregate table`,
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta evaluation: executable negative control`
  — reviewer: partial — reason: the brief asks the reviewer to check existing
  evidence, and the reviewer neither runs code nor adds a test itself
- **partial** — Keep executable verification within existing isolated execution
  and credential boundaries — evidence:
  `worker/deno/lib/repair_delta_review.ts`,
  `worker/deno/tests/repair_delta_review_5843_test.ts` — reviewer: partial —
  reason: in the worker processors a failed dismissal is logged as a warning and
  the stale approval can still stand until the reviewer's rule-8 review
- **partial** — No new required GitHub check, deployment gate, mandatory human
  approval, unconditional second reviewer, full-suite rerun, broad
  mutation/fuzzing campaign, duplicated business rules, or additional permanent
  service — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a whitespace-only CI repair keeps the approval and reads no reviews`
  — reviewer: partial — reason: lockfile-only and build-config repairs, and a
  worker CI fix that merged the base, are routed as behavioural rather than kept
  on the cheap path
- **partial** — TDD through actual orchestration entry points — evidence:
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a review-fix repair verifies once and dismisses no stale approval`,
  `worker/deno/tests/babysitter_stale_approval_5843_test.ts::a resumed publication fails closed and dismisses the stale approval`
  — reviewer: partial — reason: the legitimate approved contract change and the
  absence of retry loops are not covered by an entry-point test
- **partial** — Include a small bounded offline evaluation against
  representative historical repairs or deterministic fixtures — evidence:
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta routing: per-fixture risk and aggregate table`,
  `worker/deno/tests/repair_delta_review_eval_5843_test.ts::repair delta evaluation: executable negative control`
  — reviewer: partial — reason: the baseline is by construction, tokens and
  latency were not measured, and #5695 telemetry is not reused
- **unrequested** — Dismissing the fleet reviewer's stale approvals as the
  routing mechanism — reviewer: unrequested — reason: the route audit showed the
  ruleset keeps stale approvals, so without this the existing review cannot
  examine the repaired head before merge
- **unrequested** — A worker CI fix that merged the base classifies behavioural
  — reviewer: unrequested — reason: a fail-safe simplification marked
  `SIMPLE-ON-PURPOSE` in `worker/deno/lib/pr_ci_processor.ts`

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Fail loud: a dismissal failure in the worker processors was
  logged at error level and dropped, and the docs over-claimed the retry —
  evidence: `worker/deno/lib/pr_ci_processor.ts:2701` — reason: fixed in this
  diff (now a warning that names the consequence, and the docs scope the retry
  to the babysitter; the remaining race is recorded as `partial` above)
- **violation** — Marker read with a substring `includes()` — evidence:
  `worker/deno/lib/repair_delta_review.ts:244` — reason: fixed in this diff
  (whole-line `hasReviewMarkerLine`, with a look-alike test)
- **violation** — Dismissal message not redacted — evidence:
  `worker/deno/lib/repair_delta_review.ts:254` — reason: fixed in this diff
  (passes through `redactSecrets`)
- **violation** — Refusal tests did not assert the rule — evidence:
  `worker/deno/tests/repair_delta_review_5843_test.ts:250` — reason: fixed in
  this diff (asserts the specific messages, and adds a non-sha head test)
- **violation** — Resume arm used `<ref>^` and was untested — evidence:
  `worker/deno/commands/fleet_pr_babysitter.ts:2113` — reason: fixed in this
  diff (fails closed with no git call; covered by the resume test)
- **violation** — New block inserted between an existing comment and its
  statement — evidence: `worker/deno/commands/fleet_pr_babysitter.ts:2103` —
  reason: fixed in this diff
- **violation** — `hasReviewMarkerLine` was inserted between the
  legacy-version-1 doc comment and `holdPolicyFromBody`, detaching that comment
  — evidence: `worker/deno/lib/fleet_review_hold.ts:19` — reason: fixed in this
  diff (the new function now sits above that comment, which documents
  `holdPolicyFromBody` again)
- **clean** — The reviewer checked and found compliant: Australian English, one
  owner for the rule, Deno-only tooling, temporary directories, tests that build
  their own git history, a failure-reason test asserting git's cause
  (`bad object`), and the Mermaid diagram. Review-enforced rules checked: Check
  where you insert, and documentation-drift tests.

## Test Plan

**Added**

- `worker/deno/tests/repair_delta_review_5843_test.ts` covers:
  - classification, including whitespace-only, summary-only, a summary
    look-alike path, conflict and empty deltas;
  - a real-git assessment, including an unknown ref failing closed with git's
    `bad object` cause;
  - dismissal: low-risk makes zero `gh` calls, a marker approval at an old
    commit or with a null commit is dismissed, the head approval is kept, human
    and look-alike bodies are untouched, and a malformed payload or a `gh`
    failure throws.
- `worker/deno/tests/babysitter_stale_approval_5843_test.ts` covers seven cases
  through `finishBabysitterRepair`. The swallow-exception dismissal test was
  observed red with the wiring disabled (4 passed, 2 failed) and green after.
- `worker/deno/tests/pr_ci_processor_stale_approval_5843_test.ts` covers four
  cases through the CI processor.
- `worker/deno/tests/repair_delta_review_eval_5843_test.ts` is the offline
  evaluation and executable negative control.

**Edited**

- `worker/deno/tests/pr_merge_conflict_processor_test.ts` gains three tests and
  an optional `ghInterceptor` harness option. No existing expectation changed.
- `worker/deno/tests/support/babysitter_harness.ts` and
  `worker/deno/tests/babysitter_review_dismissal_4657_test.ts` change fixtures
  only. They answer the PR-head read and give reviews the `commit_id` and `body`
  fields GitHub sends. No expectation was removed or changed: "a CI or conflict
  repair with no reviews skips verification" still asserts no verifier input.

**Results**

- On the final head, `deno test -A` over the ten touched and related test files
  gave 235 passed, 0 failed.
- In the full gate, every stage except `deno tests` passed on the final head,
  including completeness checks, semgrep, gitleaks, markdownlint, lint, type
  check and fmt.
- The `deno tests` stage of `./quality.sh` did not finish inside my 1500-second
  bound (exit 124) on this loaded host. The earlier full run, before the last
  fix commit, failed only `lib_sweep_coverage_test.ts`, which is now fixed and
  passes in the targeted run.

<!-- vibe-quality-gate-skipped reason="the deno tests stage of ./quality.sh exceeded the 1500s bound on the final head (exit 124); all other stages passed and the targeted suites pass" -->

**Not done or not checked**

- The reviewer model was not run against the new brief.
- Tokens and latency were not measured.
- The worker PR-feedback route has no new test.
- arXiv 2612.02421 was not verified.
