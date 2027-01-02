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
- A verification-only issue with `Requires deployment of #N`, whose body states
  no repository work, is closed with its result stated as unknown. If another
  open issue depends on it, it is deferred a week at a time and re-checked by
  the intake, with no model run.
- An issue that waits only on a required check an administrator must configure
  is held by the check's name. Discovery reads the setting and releases the hold
  once the default branch requires the check. No further documentation PR is
  raised meanwhile. This covers the owner's comment of 1 January 2027.
- A milestone fallback whose every run failed and then passed on the same tree
  files no issue. It leaves one private-safe record in the self-heal log. A
  deterministic fault still files its coding issue, even when a later refusal in
  the same streak was intermittent.
- The worker's question about a deployment loop no longer offers to split the
  verification into its own issue.

Closes #6334

## Spec

### Intent and Rationale

- The queue should hold only work the fleet can finish. Missing live evidence is
  recorded as unknown; it never relaxes a gate or grants access.
- This replaces the owner's 25 December decision to let split verification
  issues start themselves. The issue's later direction, 30 December, is to
  create no such issue.

### Essential Design Decisions

- **One owner for the rule:** `isUnknownEvidence` and `partitionUnmetCriteria`
  in `worker/deno/lib/mixed_verification_intake.ts`. Every doubt is owed. A
  criterion that asks for a diagnostic, a collector, evidence collection or
  anything automated is coding work, even when written `external: unknown —`.
  Outside that explicit form, naming a live account or production is not enough:
  the reason must say the observation is unavailable or unproved, or (for a
  post-release criterion) open with the observation itself. "Ran out of time",
  what the repository's own tests or code do not do, a refused admin write, or a
  flag that is still off, is owed.
- **A stated step is owed whatever its verb.** A reason that names an operator,
  owner, maintainer, administrator, person or somebody is owed unless the role
  only observes (reads, checks, confirms, observes, verifies, views, records,
  compares or reports) and no further step is joined by "and" or "then". A
  passive "must be armed" with nobody named is owed the same way. Gate wordings
  (approving, enabling, activating, switching or turning on, go-live) and
  release verbs still apply where no role is named. A bare `release` is not an
  operation word, so `external: post-release observation` stays unknown. The
  cost is that some observations, such as "the figure was seen by the owner",
  stay owed, which is the intended direction of doubt.
- **The required-check hold extends #6094** rather than adding a second hold.
  The line in the worker record block may name a check:
  ``Awaiting external action from #N (required check `NAME`)``. Any other
  outstanding manual step leaves the plain line, which only a maintainer
  releases. The worker only reads the setting, and an unreadable one keeps the
  hold.
- **The issue prompt lists the same check-name characters as the code.** A
  test reads the accepted punctuation from `isRequiredCheckName` and compares it
  with the prompt's list.
- **The sync ledger gains `refusalReasons`.** It reads the old shape: an entry
  without the field counts as not recorded, so its fallback is filed rather than
  treated as having no defect.
- **No compatibility path for the split.** A GitHub search of the organisation
  for the two split markers found no open evidence issue and no open split
  parent; the two known ones (#6022 and #6016) are closed. The retired config
  key `self_schedule_verifications_enabled` still loads, with no effect.

### Undiscoverable Facts

- Intent revalidation: unverified — reviewed main@73361d5e97ec — since
  2026-12-29T20:24:34Z (issue opened) — NOT verified: `merge_fallback_issue.ts`
  is named without a directory and is not a file at the root of main, so it was
  not checked. This run checked it: the newest commit on main to
  `worker/deno/lib/merge_fallback_issue.ts` is b96500d5 (2026-11-12 UTC), and
  `INTENT.md` has not changed since either. No commit to main since the issue
  opened contradicts it. Classification: **actionable**.
- #6350 was the intermittent fallback and is closed. The merged #6355 fixed a
  different, deterministic case.
- The owner's comment reports two repositories where documentation PRs repeated
  after a required-check update was refused. The tests use synthetic names.

## Evidence

Backend, prompts and docs only; no UI file changed.

```mermaid
flowchart TD
    U["Unmet criterion"] --> Q{"Which kind?"}
    Q -->|doable work| O["Part of #N<br/>issue stays queued"]
    Q -->|"blocked:"| B["Part of #N<br/>waits for the dependency"]
    Q -->|"external: action or gate"| H["Part of #N<br/>held until a maintainer releases it"]
    Q -->|"external: required check"| R["Part of #N<br/>held until the check is required"]
    Q -->|"external: unknown"| K["Closes #N<br/>listed as unknown, not accepted"]
```

**Related rules checked.** The `Part of` / `Closes` rules, "Finish every unmet
criterion", the blocked and external routing, and the planning rule that each
sub-issue is completable were all brought into line in `prompts/`,
`CODING-STANDARDS.md` and the docs. The new rule was applied to this PR's own
diff: no criterion below is unmet, so nothing here is recorded as unknown.

Issue numbers the diff cites as provenance:

- #6334: Keep implementation issues fleet-completable (this issue)
- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation
- #6094: Issue whose only unmet criteria are `external:` is re-queued with no
  hold, so each run raises another attempt-log PR
- #2535: Post the held-issue gate comment from the scan and retire the
  stand-alone chain-root comment
- #5135: Merged-PR closers close an issue whose PR body says only `Part of #N`
- #5990: Complete holiday regression for trusted split successors and
  post-release evidence routing
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR

**Quality gate: no full local `./quality.sh` run on the final head.** CI passed
every required check on `27d64e938`, the head before the last review fix. That
fix (a stated step is owed whatever its verb) was then checked locally:

- Red then green: the new stated-step test, the new "setting the flag" case for
  both closers and the extended hostile-input test failed before the fix (45
  passed, 4 failed). After it, the classifier, closer, hold, dependency,
  stacked-child and claim test files pass (235 passed, 0 failed).
- Format check, lint and type check of the whole Deno tree: passed.
- The 750 test files that import the changed module within three steps, or
  mention the projects doc, a PR summary, the issue prompt, the record block or
  the acceptance criteria: 10,447 passed, 0 failed.

**Corpus run.** The classifier was run over the unmet entries in the other
Markdown files of `docs/archive/pr-summaries/`: 1,803 files, 409 entries. It
called none unknown and none a required-check wait, so there are no false
positives. Two entries could be read as pure observations and stay owed, which
is the intended direction: the host cycle in `pr-summary-5797.md` and the
scheduled run in `pr-summary-6183.md`.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — #9975-style all-external remainder with plain-language reasons is
  not repeatedly picked up as failed implementation; do not manufacture a
  documentation PR, request credentials or demand manual evidence. — reviewer:
  met — evidence: `worker/deno/tests/unknown_evidence_6334_test.ts`,
  `worker/deno/tests/unknown_evidence_closure_6334_test.ts`
- **met** — #10008-style mixed acceptance: real coding and tests remain
  actionable, the correct PR can close the coding issue after ordinary reviewed
  merge, and external results remain explicitly unknown. A required live
  activation gate is not waived. — reviewer: partial — reason: the reviewer
  found that "the feature flag is still off in production" was read as an
  unknown result; it is now owed in both forms, and tested — evidence:
  `worker/deno/tests/unknown_evidence_6334_test.ts`,
  `worker/deno/tests/unknown_evidence_closure_6334_test.ts`,
  `worker/deno/tests/pr_body_stacked_child_6564_test.ts`
- **met** — Automated evidence collection and diagnostics are ordinary coding
  tasks with specific version-controlled deliverables and synthetic fixtures;
  genuine unrelated coding work stays queued with its existing tier even when a
  dependency is held. — reviewer: partial — reason: the reviewer found that
  intake closed a body opening with a change verb missing from the list ("Make
  the health endpoint …"); the list is extended and the case tested — evidence:
  `worker/deno/tests/unknown_evidence_6334_test.ts`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/required_check_hold_6334_test.ts`
- **met** — Repeated intake/PR reconciliation is idempotent; no stand-alone
  requests for routine manual evidence, no duplicate evidence issues, no changes
  to trust checks, required CI or normal approval. A required manual deploy
  still has its proper route. — reviewer: partial — reason: the reviewer found
  that "the operator has not released the build" was read as unknown, now owed
  and tested; it also noted unlabelled issues already split under #5971, and a
  GitHub search of the organisation found none open — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/external_action_hold_6094_test.ts`
- **met** — Update canonical design/workflow docs and relevant prompts/tests;
  remove conflicting old guidance. Reuse the existing #5971/#6094 routing rather
  than adding parallel rules. No private account data or live trading actions in
  tests. — reviewer: met — evidence: `DESIGN-PRINCIPLES.md`,
  `docs/workflows/projects-and-dependencies.md`, `prompts/issue/prompt.md`
- **met** — Intermittent fallback regression: a synthetic private-repo fallback
  leaves a deduplicated, private-safe record in ordinary diagnostics and no
  standalone task, a confirmed deterministic fault keeps its coding issue, and a
  closed historical flag does not recur. — reviewer: met — evidence:
  `worker/deno/tests/merge_fallback_intermittent_6334_test.ts`
- **met** — Owner comment, 1 January 2027: treat unavailable admin authority as
  a precise hold, never repeat an evidence-only or documentation PR, and resume
  automatically when read-only verification confirms the prerequisite, without
  broad access or a relaxed check. — reviewer: partial — reason: the reviewer
  found that a check named `Build & Test` was refused by the name grammar, so
  its hold could not release itself; `&` and brackets are now accepted and
  tested — evidence: `worker/deno/tests/required_check_hold_6334_test.ts`
- **unrequested** — the content-approval exemption for a body already split
  under #5971 is removed — reviewer: unrequested — reason: the split it served
  is gone, so a split body is now an edit like any other; this is stricter, and
  no such parent is open

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the stacked-child body still treated unknown entries as owed —
  evidence: `worker/deno/lib/stacked_child_summary.ts:311` — reason: fixed in
  this diff
- **violation** — the new module was in no sweep-coverage slice — evidence:
  `docs/audits/lib-sweep-coverage/top-up-6334.json:10` — reason: fixed in this
  diff
- **violation** — a full dependant listing was read as complete — evidence:
  `worker/deno/lib/phases/clarity_assessment_phase.ts:179` — reason: fixed in
  this diff, a full listing with no dependant found fails the intake
- **violation** — the no-change marker's text was cut before redaction, and its
  check name was not redacted — evidence:
  `worker/deno/lib/required_check_wait.ts:48` — reason: fixed in this diff
- **violation** — new patterns had no hostile-input case — evidence:
  `worker/deno/lib/required_check_wait.ts:31` — reason: fixed in this diff
- **violation** — the bad-slug test passed without the slug guard — evidence:
  `worker/deno/tests/required_check_hold_6334_test.ts:581` — reason: fixed in
  this diff
- **violation** — the retired-split fixture stayed "changed" with the old
  exemption in place — evidence:
  `worker/deno/tests/content_approval_evidence_split_5971_test.ts:60` — reason:
  fixed in this diff
- **violation** — the dependant hold was never cleared when the dependants
  closed — evidence: `worker/deno/lib/phases/clarity_assessment_phase.ts:184` —
  reason: fixed in this diff, it is now a weekly deferral the intake re-checks
- **violation** — the hold line gained an undocumented third meaning — evidence:
  `worker/deno/lib/worker_record_block.ts:107` — reason: fixed in this diff, the
  dependant hold no longer writes that line
- **violation** — the owed/unknown rule was restated with different answers —
  evidence: `CODING-STANDARDS.md:2489`, `prompts/issue/prompt.md:579` — reason:
  fixed in this diff, every restatement now gives the code's answer
- **violation** — two assertions on a rejected intake were lost — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts:497` — reason: fixed
  in this diff, both restored
- **violation** — an empty issue body could be written back as the whole
  description — evidence: `worker/deno/lib/required_check_wait.ts:131` — reason:
  fixed in this diff, it is refused
- **violation** — three patterns had no hostile-input case — evidence:
  `worker/deno/lib/worker_record_block.ts:112` — reason: fixed in this diff
- **violation** — "no open issue waits on it" claimed more than the search
  covers — evidence: `docs/workflows/projects-and-dependencies.md:395` — reason:
  fixed in this diff, scoped to the same owner
- **violation** — doable work ("the broker reconnect path has not been
  verified") was read as unknown, and no corpus run was reported — evidence:
  `worker/deno/lib/mixed_verification_intake.ts:339` — reason: fixed in this
  diff, and the corpus counts are under Evidence
- **violation** — docs and posted comments said every scan reads the required
  checks, but the answer is cached — evidence:
  `docs/workflows/projects-and-dependencies.md:357` — reason: fixed in this diff
- **clean** — Australian English; one owner per rule; dummy and "how" tests;
  private temporary directories in tests; log levels; named tests exist; no
  workflow file changed

## Test Plan

**Rule owner and callers.** `partitionUnmetCriteria` owns the owed/unknown
answer. It is called directly by `blocked_criteria_dependencies.ts`,
`issue_lifecycle.ts`, `issue_query.ts`, `missing_criterion_close_guard.ts`,
`pr_body_sync.ts`, `pr_issue_linking.ts`, `stacked_child_summary.ts` and
`phases/completion_phase.ts`. Through `findOwedCriteria` it serves
`babysitter_pr_body_guard.ts`, `claim_freshness.ts`, `merged_partial_prs.ts`,
`pr_summary_check.ts` and `self_heal_recovery.ts`. `degraded_delivery.ts` calls
`isUnknownEvidence`. `requiredCheckWaits` in the same module owns which entries
wait on a check.

**Added**

- `worker/deno/tests/unknown_evidence_6334_test.ts`: the classifier, its
  refusals (each gate and release wording included, adjacent and split, and a
  named role's step with any verb), the observing steps that stay unknown, and
  hostile inputs.
- `worker/deno/tests/unknown_evidence_closure_6334_test.ts`: both closers, the
  PR body, the claim gate and repeat passes. Doable work, a manual deploy, an
  activation gate, an `external: enabling …` step, an `external: turning the
  order route on …` step, an `external: setting the live order flag …` step and
  a blocked entry each keep the issue open.
- `worker/deno/tests/required_check_hold_6334_test.ts`: the named hold from both
  closers, release once the check is required, failed and malformed reads, a
  manual step beside a check, the no-change marker and its redaction, an empty
  body that is not written back, and unrelated `low-priority` and `work-on` work
  selected at its own tier while another issue is held.
- `worker/deno/tests/merge_fallback_intermittent_6334_test.ts`: a synthetic
  private repository, one record per incident, mixed and deterministic runs that
  still file, a log that cannot be written, and refusal streaks: an earlier
  deterministic refusal files, an old ledger files, and a reset clears the
  reasons. One case goes through the pre-cut sync; the sweep's own case is in
  `worker/deno/tests/milestone_merge_gate_verdict_test.ts`.
- Cases in `worker/deno/tests/claim_freshness_test.ts`,
  `worker/deno/tests/already_resolved_outcome_test.ts`,
  `worker/deno/tests/handle_no_changes_phase_test.ts`,
  `worker/deno/tests/config_unknown_keys_test.ts`,
  `worker/deno/tests/diagnose_issue_test.ts`,
  `worker/deno/tests/worker_record_block_test.ts` and
  `worker/deno/tests/pr_body_stacked_child_6564_test.ts`.

**Expectations changed, because the behaviour they pinned is what #6334 ends.**
Each line gives the old behaviour, what is still required and the covering test.

- `worker/deno/tests/external_action_hold_6094_test.ts`: a post-release
  observation was split out or held. It now closes the issue with no hold. An
  operation for the same criterion is still held:
  `worker/deno/tests/external_action_hold_6094_test.ts::${name} - an external operation for a post-release criterion of ${label} is held (Issue #6094)`
  and
  `worker/deno/tests/external_action_hold_6094_test.ts::${name} - an external post-release observation of ${label} is not held and the issue closes (Issue #6334)`.
- `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts`: a merged PR
  with only a post-release check left the issue open. It now records nothing and
  closes:
  `worker/deno/tests/blocked_criteria_dependencies_5892_test.ts::closeIssuesForMergedPrs - a post-release check marked external is not recorded and the issue closes (Issue #6334)`.
- `worker/deno/tests/mixed_verification_intake_5971_test.ts`: successor filing,
  body splitting and restoring, the split question and the PR-stage split are
  removed with their callers. A mixed issue is admitted untouched, and a
  verification-only one is closed or deferred:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::intake 6334 - a mixed issue is admitted with no gh write and keeps its claim, however often it runs`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::intake 6334 - a verification-only issue is closed once with results unknown, and no issue is filed`
  and
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::intake 6334 - an approval or activation gate beside the evidence is not closed`.
- `worker/deno/tests/mixed_verification_gates_5971_test.ts`: the successor draft
  and split parent no longer exist. A verification issue still waits for
  deployment, and the PR gate still names an omitted criterion:
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::a verification issue is held until the parent's revision is deployed, not merely closed`
  and
  `worker/deno/tests/mixed_verification_gates_5971_test.ts::the PR gate still names an outstanding verification criterion that the summary omits`.
- `worker/deno/tests/mixed_verification_milestone_5971_test.ts`: evidence beside
  a sign-off gate was split. It is now admitted and stays in its milestone:
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts::milestone intake - evidence beside a sign-off gate is admitted, not detached, and the issue stays in the milestone`.
- `worker/deno/tests/content_approval_evidence_split_5971_test.ts`: the split
  note was exempt from the content digest. A split body is now a changed body,
  which is stricter:
  `worker/deno/tests/content_approval_evidence_split_5971_test.ts::content approval - a body carrying the retired split note is ordinary changed content (Issue #6334)`.
- `worker/deno/tests/unattended_holiday_successors_5990_test.ts`: a successor
  was filed and started itself. Nothing is filed now, deployment is still
  awaited and untrusted edits still widen nothing:
  `worker/deno/tests/unattended_holiday_successors_5990_test.ts::Issue #5990: a mixed issue is admitted unchanged and worked without filing a successor`,
  `worker/deno/tests/unattended_holiday_successors_5990_test.ts::Issue #5990: a verification-only issue waits for a successful deployment of that code, then closes with no agent run`
  and
  `worker/deno/tests/unattended_holiday_successors_5990_test.ts::Issue #5990: no untrusted child, comment, label or body edit starts or widens work`.
  Time deferral stays covered by
  `worker/deno/tests/time_deferral_test.ts` and
  `worker/deno/tests/completion_census_5989_test.ts`, but no longer through the
  whole worker loop in this file.
- `worker/deno/tests/split_verification_5971_test.ts` (file removed): it covered
  split verification issues starting without a label and the
  `self_schedule_verifications_enabled` setting. Both are gone with their
  callers; the retired key still loads:
  `worker/deno/tests/config_unknown_keys_test.ts`.
- `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts`
  (file removed): it covered the intake's own split edit passing the
  content-integrity gate. The intake no longer edits a body, and the split note
  is an ordinary change:
  `worker/deno/tests/content_approval_evidence_split_5971_test.ts::content approval - a body carrying the retired split note is ordinary changed content (Issue #6334)`.
- `worker/deno/tests/prompt_builder_test.ts`,
  `worker/deno/tests/pr_claims_verified_3058_test.ts`,
  `worker/deno/tests/unmet_criteria_gate_test.ts`,
  `worker/deno/tests/draft_continuation_4146_test.ts` and
  `worker/deno/tests/worker_gate_markers_3735_test.ts`: pinned wording changed
  from any partial or missing criterion to an owed one, or quoted the retired
  successor. The same tests still assert the closing-keyword rule and the marker
  handling.

**Branch outcomes.** Intake: admitted, closed, deferred, detached and rejected.
Required-check hold: held, released, unreadable (stays held) and refused marker.
Fallback: recorded, filed and record-failed.

**Guards on the new close path.** The merged-and-landed check, the roll-back
check and the owed-criteria check still run before an all-unknown close. Only
the "named only as `Part of`" check is skipped, because that wording came from
the unknown entry itself.

**Hold set and clear pairs.** `refusalReasons` is set and cleared with
`refusedCycles`, on a charged failure and on a landed sync. The required-check
hold is set by the closers or the no-change marker, and stops counting once the
setting is read as required. The dependant deferral is set by the intake, and
the intake closes the issue when nothing waits. A plain external-action hold is
still deleted by a maintainer, as in #6094.

**Not checked, and remaining risk**

- The full gate and the whole test suite were not run locally after the last
  review fix (see Evidence); CI runs them on the pushed head.
- No live ruleset was read; the reads are tested against fakes.
- Several tests were written alongside or after the code, so a red run was not
  seen for each of them.
- Only the default branch's required checks are read.
- Before a hold is recorded, "do not repeat a documentation PR" is prompt
  guidance, not code.
- An untrusted edit that deletes a no-change run's hold, or some of several
  check lines, is not written back. The worst effect is an earlier claim
  (`SECURITY.md`).
- The classifier matches wording. Words such as "automated" or "diagnostic" in a
  live observation make it owed, so an unusual entry can cost a retry.
- An `external: unknown —` reason that names no role and no "must be" is still
  trusted when its verb is not a listed gate or operation, for example "arming
  the strategy is outstanding". The same words without `unknown` are owed.
- The dependant search covers repositories of the same owner, so a dependant
  under another owner is not seen.
