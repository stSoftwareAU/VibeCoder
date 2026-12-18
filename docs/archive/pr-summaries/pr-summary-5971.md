# PR Summary — Issue #5971

## Summary

PRs #5985, #5991, #5995 and #6002 (all merged) split mixed code and post-release
verification issues at intake, keep evidence issues out of milestones and ask
the one choice a split needs. The last open part was the PR stage: "If an
existing PR is correct but mixed acceptance was missed at intake, use #5892's
existing incremental split path". #5892 has now merged (closed 2026-12-18), so
this PR routes that case through it. It adds no new gate logic.

- **Prompts.** The issue, PR-feedback and fleet-review prompts now list a
  post-release check of the change itself as an `external:` action. The PR is
  never held for it, and the reviewer must not ask for proof of a release that
  has not happened.
- **Docs.** `docs/workflows/projects-and-dependencies.md` replaces "Not yet:
  #5892 will add …" with the delivered path. `DESIGN-PRINCIPLES.md` states it,
  and drops the "#5892 (still open)" sentence.
- **Tests.** Hermetic tests drive both merge paths and then the intake.

Closes #5971.

## Spec

### Intent and Rationale

- The issue says to "complement #5892 … without duplicating that handler". So
  the PR-stage case reuses #5892's merge path
  (`recordBlockedCriteriaDependencies`) and the existing intake split, and adds
  no handler of its own.
- An `external:` post-release criterion records no `Depends on` line, so the
  issue stays queued after the merge. The next claim's intake then reads the
  unchanged mixed body and moves the criterion to an evidence issue, reusing one
  with the same title.

### Essential Design Decisions

- **No production code changed.** The behaviour the criterion needs already
  exists on main. Changing the merge path to split or close at merge would be a
  second split handler, which the issue forbids.
- **Every restatement is scoped alike.** The issue prompt, the operator doc and
  the principle all say the intake moves the criterion only when it recognises
  it as post-release verification.
- **The code issue closes the normal way.** After the split, only code criteria
  remain, and they are already merged. A run that finds them delivered reports
  the issue resolved, as for any delivered issue. The merged PR body still marks
  the moved criterion `missing`, so the merge path itself never closes the
  issue.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@ae95e1fb39b5 — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. PRs #5985,
  #5991, #5995 and #6002 already deliver every other part, and this PR
  implements the PR-stage remainder.
- #5892 is closed (checked with `gh issue view 5892`: CLOSED
  2026-12-18T04:52:24Z), and its merge path is on main
  (`worker/deno/lib/issue_lifecycle.ts`, `worker/deno/lib/pr_issue_linking.ts`).
- The defined `spec-reviewer` and `standards-reviewer` agents first failed with
  `API Error: You've reached your Fable limit … (HTTP 429)`. Both were re-run on
  the `opus` model with the same briefs and inputs.

## Evidence

Backend, prompt and docs change; no UI files are touched.

```mermaid
flowchart LR
    P[PR marks post-release check external:] --> M[merge: issue left open, labels kept]
    M --> R{recordBlockedCriteriaDependencies}
    R -- external only --> Q[nothing recorded, issue stays queued]
    R -- external beside blocked:#N --> H[Depends on #N, held until #N closes]
    Q --> I[next claim: intake split]
    H --> I
    I --> S[evidence issue filed or reused by title, criterion moved]
    S --> C[code-only issue: run finds it delivered]
```

Claims about code, with the file that implements each:

- An `external:` entry is neither doable nor a dependency:
  `worker/deno/lib/blocked_criteria_dependencies.ts`
  (`blockedCriteriaDependencies`, `recordBlockedCriteriaDependencies`).
- The merge keeps the issue open with its labels:
  `worker/deno/lib/issue_lifecycle.ts` (`ensureIssueClosedIfPrMerged`, the Issue
  #3177 branch) and `worker/deno/lib/pr_issue_linking.ts`
  (`closeIssuesForMergedPrs`).
- The intake runs on every claim, before anything else:
  `worker/deno/lib/phases/clarity_assessment_phase.ts`
  (`workOnIssueClarityPhase`).
- The successor is reused by title:
  `worker/deno/lib/mixed_verification_intake.ts` (`runMixedVerificationIntake`).

Issue numbers the diff cites: #5971 ("Reject mixed coding/post-release human
verification tasks at intake; split before implementation"), #5892 ("Merge
partial increments: split dependency-blocked criteria into a gated issue instead
of holding the PR"), #3177 (already cited in `issue_lifecycle.ts` for the
merged-PR missing-criteria hold).

## Reproduction

- **symptom** — a correct PR whose mixed acceptance was missed at intake had no
  path to merge without the post-release proof, and the docs said no such path
  existed
- **status** — `not-run` — reason: the path became available when #5892 merged,
  before this run, so the new tests pin behaviour that is already on the base
  branch (main@ae95e1fb3) and pass there. No red run exists for this PR.
- **regression test** —
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::ensureIssueClosedIfPrMerged - PR stage (Issue #5971): a merged increment whose only unmet criterion is external is not held or edited, and the intake then splits it once`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — At grill/planning, direct work-on/top-priority and retry intake,
  classify acceptance criteria by executable local/CI requirements versus future
  production evidence, actual account access or genuinely human action. Reject
  mixed-form tickets from direct implementation until safely split or clarified
  — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - pure code issue is admitted without filing`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - real ChatGPT connector fixture is mixed`
  (delivered by the earlier PRs) — reviewer: met
- **met** — A milestone must not contain post-release verification that waits on
  its own rollup. Place evidence successors outside the milestone — evidence:
  `worker/deno/tests/milestone_evidence_detach_5971_test.ts::detach 5971 - milestone completion scan detaches evidence and lets a milestone holding only evidence complete`
  — reviewer: met
- **met** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path; do not endlessly
  re-review/ask owner to prove a future release. No duplicate successor on
  repeated scans, no lost acceptance — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::ensureIssueClosedIfPrMerged - PR stage (Issue #5971): a merged increment whose only unmet criterion is external is not held or edited, and the intake then splits it once`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::ensureIssueClosedIfPrMerged - PR stage (Issue #5971): an external post-release check beside a blocked criterion does not count as doable, so the blocked dependency is recorded`,
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - a post-release check marked external is neither recorded nor closed (Issue #5971)`,
  `prompts/pr_review_brief/prompt.md` — reviewer: partial — reason: the reviewer
  raised two points. (1) The merge path never closes the code issue after the
  split. It closes the normal way instead: the next run finds the code criteria
  delivered and reports the issue resolved. Closing at merge would add the
  second handler the issue forbids. (2) An `external:` criterion the intake
  classifier does not recognise is not moved. Which wording counts as
  post-release verification is the intake criterion's classifier (met above),
  and the docs state that limit.
- **met** — On the evidence task, capture result/limitations, raise separate
  narrowly scoped remediation code issues on failure, then reverify; no code
  implementation mixed into verification itself — evidence:
  `worker/deno/lib/mixed_verification_intake.ts` (`buildEvidenceSuccessorDraft`
  writes that instruction into every evidence issue),
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::buildEvidenceSuccessorDraft - ChatGPT successor waits for the parent deployment`
  — reviewer: met — reason: the reviewer wrote "met only in docs". The
  instruction is also in the body of every evidence issue the intake files.
- **met** — Mixed Rust/PWA task with automated tests + actual IBKR observation
  after deploy: admission/planning refuses mixed form, splits into a work issue
  and standalone verification issue; the code PR/CI can merge and deploy
  independently; no false success of human verification — evidence:
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the code PR closes the split parent with only the executable criteria met`,
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the evidence successor is held until the parent's revision is deployed, not merely closed`
  — reviewer: met
- **met** — Real ChatGPT connector login after deployed metadata: a code-only
  issue is actionable, actual-client check is a separate dependent issue. No
  user credentials in worker context — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::buildEvidenceSuccessorDraft - ChatGPT successor waits for the parent deployment`
  — reviewer: met
- **met** — A milestone with only its own post-release validation outstanding
  must roll up after coding passes; evidence is outside milestone, not a
  circular dependency — evidence:
  `worker/deno/tests/milestone_evidence_detach_5971_test.ts::detach 5971 - milestone completion scan detaches evidence and lets a milestone holding only evidence complete`
  — reviewer: met
- **met** — A pure coding or pure evidence task is not split. A
  security-mandated approval or real-account capability gate for enabling
  dangerous/live behaviour is not bypassed; disabled wiring can merge with
  synthetic tests while actual enablement stays separately gated. Repeated scans
  preserve existing successors and acceptance — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - security gate stays in the code issue`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - pure evidence issue is admitted, not split`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - repeated scan of a split body is not mixed`
  — reviewer: met
- **met** — Verify with hermetic fixtures of intake, dependency/phase routing,
  milestone and PR gate paths; tests fail when a mixed issue is admitted
  unchanged, verification blocks its own deploy, code is falsely marked
  validated, or a real security/approval gate is bypassed. Update the canonical
  design principles and workflow docs; do not create competing gate logic —
  evidence:
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::failure check: a mixed issue admitted unsplit puts post-release verification on the code PR gate`,
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - a post-release check marked external is neither recorded nor closed (Issue #5971)`,
  `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md` —
  reviewer: partial — reason: the reviewer named two gaps. The
  `closeIssuesForMergedPrs` path had no PR-stage fixture; one was added after
  the review. The other gap is the code issue's closure after the split, which
  is covered in the entry above.
- **unrequested** — `DESIGN-PRINCIPLES.md` replaces "#5892 (still open) will
  split dependency-blocked criteria into a gated issue" with what #5892 does —
  reviewer: unrequested — reason: the old sentence became false when #5892
  merged, and it sits in the same bullet as this issue's own statement.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — Prose about the PR's own change: the #5892 sentence dropped
  the all-blocked-or-external condition — evidence: `DESIGN-PRINCIPLES.md:141` —
  reason: fixed in this diff (the condition is now named)
- **violation** — Every restatement of a rule gives the same answer: the
  principle said the next claim's intake moves the criterion, with no scope —
  evidence: `DESIGN-PRINCIPLES.md:83` — reason: fixed in this diff (now "a later
  claim's intake … when it recognises it as post-release verification")
- **violation** — A test must be able to fail on the wrong input: the positive
  control's only unmet entry was `blocked:`, so it could not tell `external:`
  from doable — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts:1690` — reason:
  fixed in this diff. The control now puts an external check beside a blocked
  one, and records `Depends on #77` only while `external:` is not doable. Test 1
  also asserts the missing-criteria reason text, so it proves the branch was
  reached.
- **violation** — PR Summary and Evidence: the summary on the base was an
  earlier PR's, and still said #5892 was open — evidence:
  `docs/archive/pr-summaries/pr-summary-5971.md:18` — reason: fixed in this diff
  (rewritten for this head)
- **clean** — Areas checked and found compliant:
  - Australian English.
  - Twinned rules: the external-action list is updated alike in the issue,
    PR-feedback and review prompts.
  - No forward references remain to #5892.
  - Provenance numbers: #3177, #5892 and #5971.
  - Every named test exists.
  - The fake `gh` rejects every call it does not model.
  - No host temp paths: the watermark uses `Deno.makeTempDir`.
  - No existing test expectation changed.
  - The test reuses the existing harness rather than copying it.

  Review-enforced rules checked: the "still review findings" clause of
  Documentation-drift tests (no drift test added), live-value pins (none), and
  "Avoid over-engineering". The reviewer's optional note that the comment in
  `worker/deno/tests/unattended_holiday_completion_5972_test.ts:21` is stale
  concerns a file outside this diff.

## Test Plan

- Added to `worker/deno/tests/mixed_verification_intake_5971_test.ts`:
  - "ensureIssueClosedIfPrMerged - PR stage (Issue #5971): a merged increment
    whose only unmet criterion is external is not held or edited, and the intake
    then splits it once". It asserts that the merge path:
    - does not close or edit the issue;
    - records no `Depends on`;
    - returns the missing-criteria reason.

    It then asserts that the intake splits the issue into successor #5801. That
    successor carries `Requires deployment of #5800` and the IBKR criterion, and
    the parent keeps the two code criteria. A repeat intake is `admitted` with
    one successor, and a re-merge writes nothing.
  - "… PR stage (Issue #5971): an external post-release check beside a blocked
    criterion does not count as doable, so the blocked dependency is recorded".
    This is the positive control showing that the fake records a hold.
- Added to `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`:
  - "closeIssuesForMergedPrs - a post-release check marked external is neither
    recorded nor closed (Issue #5971)". It asserts the issue body and state are
    unchanged and PR 2459 is marked processed.
  - The shared helpers `mergedPrGh` and `sweepMergedPr` gained an optional
    `reason` parameter, defaulting to the old `blocked: #77 — plan`. The
    existing tests are unchanged and still pass.
- All three new tests pin behaviour already on the base branch, so they are
  expected green on base (see Reproduction).
- Existing assertions removed: none.
- `deno task test:unit tests/mixed_verification_intake_5971_test.ts`: 83 passed,
  0 failed.
  `deno task test:unit tests/blocked_criteria_dependencies_5892_test.ts`: 24
  passed, 0 failed.
- `./quality.sh < /dev/null` on head 1bd9590f7:
  `Result: PASSED (with skipped
  checks)`. Config integration was skipped
  (`deno or .config.json not
  available`), and checkov was skipped because it
  is not installed on this host.
- Rules checked against this diff: the external-action rule in
  `prompts/issue/prompt.md`, `prompts/pr_feedback/prompt.md` and
  `prompts/pr_review_brief/prompt.md` are the three restatements found. All
  three are changed alike, and applying the rule to this PR's own diff found
  nothing further.

Not done or not checked:

- The full flow through `workOnIssueClarityPhase` is not driven end to end in
  the new test. The intake is called directly.
- An `external:` criterion the intake classifier does not recognise still
  re-queues the issue, as #5892 left it.
