## Summary

A coding issue no longer stays open, loops or files a second issue because
nobody can supply a live result.

- An unmet criterion is now either **owed** or an **unknown external result**.
  Owed is doable work, a `blocked:` entry, or an `external:` operation, manual
  deploy, credential, gate or decision, and is routed as before. An unknown
  result is an observation that needs a live account, broker, device, client or
  production read. It is listed under `## External results not verified`, never
  accepted, never asked for, and does not keep the issue open.
- The mixed-verification split (#5971) is removed: no evidence issue is filed,
  none starts itself, and a mixed issue is admitted unchanged.
- A verification-only issue with `Requires deployment of #N` is closed with its
  result stated as unknown. If another open issue depends on it, it is held
  open instead, so that issue stays blocked.
- A milestone fallback whose every run failed and then passed on the same tree
  files no issue. It leaves one private-safe record in the self-heal log. A
  deterministic fault still files its coding issue.

Closes #6334

## Spec

### Intent and Rationale

- The queue should hold only work the fleet can finish. Missing live evidence
  is recorded as unknown; it never relaxes a gate or grants access.
- This replaces the owner's 25 December decision to let split verification
  issues start themselves. The issue's later direction, 30 December, is to
  create no such issue.

### Essential Design Decisions

- **One owner for the rule:** `isUnknownEvidence` and `partitionUnmetCriteria`
  in `worker/deno/lib/mixed_verification_intake.ts`. Every doubt is owed: an
  entry that names an approval or activation gate, an operation somebody must
  carry out, a manual deploy or unfinished repository work is never unknown,
  even when written `external: unknown —`.
- **No compatibility path for the split.** A GitHub search of the organisation
  found one evidence issue (#6022) and one split parent (#6016), both closed.
  Removing the label-less start and the split exemption from content approval
  narrows what starts unlabelled and which edits are accepted.
- **The config key stays tolerated.** `self_schedule_verifications_enabled` is
  still a known key with no effect, like `pr_reviewer_auto_release`, so old
  config files load without a warning and the release contract is unchanged.
- **Held, not closed, when something waits.** The dependency gate blocks only
  while the dependency is open, so closing a verification-only issue could have
  released an activation issue. The hold reuses the #6094 line.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@b6a0f7919110 — since
  2026-12-29T20:24:34Z (issue opened) — NOT verified: `merge_fallback_issue.ts`
  is named without a directory and is not a file at the root of main, so it was
  not checked. This run checked it: the newest commit to
  `worker/deno/lib/merge_fallback_issue.ts` is b96500d5 (2026-11-12), and
  `INTENT.md` has none. Classification: **actionable**.
- #6350 was the intermittent fallback and is closed. The merged #6355 fixed a
  different, deterministic case.

## Evidence

Backend, prompts and docs only; no UI file changed.

```mermaid
flowchart TD
    U["Unmet criterion"] --> Q{"Which kind?"}
    Q -->|doable work| O["Part of #N<br/>issue stays queued"]
    Q -->|"blocked:"| B["Part of #N<br/>waits for the dependency"]
    Q -->|"external: action or gate"| H["Part of #N<br/>held until a maintainer releases it"]
    Q -->|"external: unknown"| K["Closes #N<br/>listed as unknown, not accepted"]
```

**Archive check of the text rule.** Run over the 409 `partial` or `missing`
entries in the 1,791 archived PR summaries, before the final tightening, it
classed none as unknown. That shows no false positive, and no real example of a
positive either; the positive cases rest on eight #9975 and #10008 style
reasons in the tests. Five entries that only wait on later review rounds stay
owed on purpose (PR summaries 3063, 3250, 3356, 3530 and 3680).

**Related rules checked.** The `Part of` / `Closes` rules, "Finish every unmet
criterion", the blocked and external routing, and the planning rule that each
sub-issue is completable were all brought into line in `prompts/`,
`CODING-STANDARDS.md` and the docs. The new rule was applied to this PR's own
diff: no criterion below is unmet, so nothing here is recorded as unknown.

Issue numbers the diff cites as provenance:

- #6334: Keep implementation issues fleet-completable (this issue)
- #5971: Mixed-verification classification and split
- #6094: External-action hold
- #5892: Blocked criteria recorded as dependencies

**Quality gate: not completed.** `./quality.sh` ran once and hit its 15-minute
limit. Every stage it reported had passed (repository checks, completeness,
mermaid, markdownlint, semgrep, gitleaks), but its Deno stages never reported.
Run separately after the review fixes: `deno fmt --check`, `deno lint` and
`deno check '**/*.ts'` were clean, and the unit tests of the 306 test files that
import a changed module passed. The last two review fixes came after that run
and were covered by the intake, classifier and closure tests only. The full
suite was not run here; CI runs it.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — #9975-style all-external remainder with plain-language reasons is not repeatedly picked up as failed implementation; do not manufacture a documentation PR, request credentials or demand manual evidence. — reviewer: met — evidence: `worker/deno/tests/unknown_evidence_6334_test.ts`, `worker/deno/tests/unknown_evidence_closure_6334_test.ts`
- **met** — #10008-style mixed acceptance: real coding and tests remain actionable, the correct PR can close the coding issue after ordinary reviewed merge, and external results remain explicitly unknown. A required live activation gate is not waived. — reviewer: met — evidence: `worker/deno/tests/unknown_evidence_closure_6334_test.ts`
- **met** — Automated evidence collection and diagnostics are ordinary coding tasks with specific version-controlled deliverables and synthetic fixtures; genuine unrelated coding work stays queued with its existing tier even when a dependency is held. — reviewer: met — evidence: `prompts/planning/prompt.md`, `worker/deno/tests/unknown_evidence_closure_6334_test.ts`
- **met** — Repeated intake/PR reconciliation is idempotent; no stand-alone requests for routine manual evidence, no duplicate evidence issues, no changes to trust checks, required CI or normal approval. A required manual deploy still has its proper route. — reviewer: met — evidence: `worker/deno/tests/mixed_verification_intake_5971_test.ts`, `worker/deno/tests/external_action_hold_6094_test.ts`
- **met** — Update canonical design/workflow docs and relevant prompts/tests; remove conflicting old guidance. Reuse the existing #5971/#6094 routing rather than adding parallel rules. No private account data or live trading actions in tests. — reviewer: met — evidence: `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md`, `prompts/issue/prompt.md`
- **met** — Intermittent fallback regression: a synthetic private-repo fallback leaves a deduplicated, private-safe record in ordinary diagnostics and no standalone task, a confirmed deterministic fault keeps its coding issue, and a closed historical flag does not recur. — reviewer: met — evidence: `worker/deno/tests/merge_fallback_intermittent_6334_test.ts`

The first review gave the fourth and fifth criteria `partial`. It found that an
explicit `external: unknown` could hide a deploy, that closing a
verification-only issue could release a dependant, and that two planning
statements still conflicted. All were fixed, and the verdicts above are from
the re-review, which also found and then cleared two narrower cases of the
first two gaps.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the prose and the code disagreed on which `external: unknown` entries are owed — evidence: `prompts/issue/prompt.md:568` — reason: fixed here
- **violation** — docs still said any unmet entry keeps the issue open — evidence: `DESIGN-PRINCIPLES.md:34` — reason: fixed here
- **violation** — docs still read a missing `fallback_flagged` only as a fault — evidence: `docs/workflows/milestones.md:738` — reason: fixed here
- **violation** — an export used only by a test — evidence: `worker/deno/lib/missing_criterion_close_guard.ts:192` — reason: fixed here, removed
- **violation** — a rationale still said the intake splits issues — evidence: `worker/deno/lib/run_outcome_classifier.ts:555` — reason: fixed here
- **clean** — Australian English; one owner per rule; dummy and "how" tests; refusal tests paired with an accepted case; hostile-input cases for new patterns; private temporary directories in tests; redaction and comment neutralising; log levels; named tests exist; no permissive stub; no workflow file changed

## Test Plan

**Rule owner and callers moved to it.** `partitionUnmetCriteria` is now used by
`missing_criterion_close_guard.ts`, `issue_lifecycle.ts`, `pr_issue_linking.ts`,
`issue_query.ts`, `pr_body_sync.ts`, `babysitter_pr_body_guard.ts`,
`merged_partial_prs.ts`, `pr_summary_check.ts`, `claim_freshness.ts`,
`self_heal_recovery.ts`, `blocked_criteria_dependencies.ts` and
`phases/completion_phase.ts`; `degraded_delivery.ts` calls `isUnknownEvidence`.

**Added**

- `worker/deno/tests/unknown_evidence_6334_test.ts`: the classifier, its gate,
  operation and unfinished-work refusals, and hostile inputs.
- `worker/deno/tests/unknown_evidence_closure_6334_test.ts`: both closers, the
  PR body, the claim gate and repeat passes. Doable work, a manual deploy, an
  activation gate and a blocked entry each keep the issue open.
- `worker/deno/tests/merge_fallback_intermittent_6334_test.ts`: a synthetic
  private repository, one record per incident, mixed and deterministic runs
  that still file, and an unwritable log that warns.
- Cases in `worker/deno/tests/claim_freshness_test.ts`,
  `worker/deno/tests/already_resolved_outcome_test.ts`,
  `worker/deno/tests/handle_no_changes_phase_test.ts` and
  `worker/deno/tests/config_unknown_keys_test.ts`.

**Expectations changed, because the behaviour they pinned is what #6334 ends**

- `worker/deno/tests/external_action_hold_6094_test.ts`: a live observation now
  closes with no hold. The hold assertions are kept, using "an operator must
  run the production migration".
- `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`: a post-release
  observation now closes the issue.
- `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/mixed_verification_gates_5971_test.ts` and
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts`: split cases
  removed; classification, gate, milestone, close and hold cases remain.
- `worker/deno/tests/content_approval_evidence_split_5971_test.ts`: a split body
  is now a changed body, like any other edit.
- `worker/deno/tests/unattended_holiday_successors_5990_test.ts`: no successor
  is filed. Time deferral stays covered by
  `worker/deno/tests/time_deferral_test.ts` and
  `worker/deno/tests/completion_census_5989_test.ts`, but no longer through the
  whole worker loop in this file.
- `worker/deno/tests/prompt_builder_test.ts` and
  `worker/deno/tests/pr_claims_verified_3058_test.ts`: reworded prompt text.

**Deleted with the code they covered:** the split-verification collector test
and the work-on content-integrity split test (both #5971).

**Branch outcomes.** Intake: admitted, closed, held, detached and rejected.
Fallback: recorded, filed and record-failed.

**Guards on the new close path.** The merged-and-landed check, the roll-back
check and the owed-criteria check still run before an all-unknown close. Only
the "named only as `Part of`" check is skipped, because that wording came from
the unknown entry itself.

**Hold clear path.** The dependant hold is deleted by a trusted maintainer once
nothing waits on the issue; the next intake then closes it.

**Not checked**

- Several tests were written alongside or after the code, so a red run was not
  seen for each of them.
- No test checks that an unrelated issue keeps its tier while a dependency is
  held; that selection code is unchanged.
- A no-change run that omits the `vibe-already-resolved` marker is still
  retried; that case relies on the prompt.
- The dependant search covers repositories of the same owner and at most 100
  results per search. The operation check matches wording, so an unusual
  phrasing of a mislabelled operation could pass it; the prompts and the
  reviewer brief are the second check.
