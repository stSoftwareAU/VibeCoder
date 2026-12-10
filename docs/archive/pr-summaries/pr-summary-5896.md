# PR Summary — Issue #5896: merge the issue, split out what is found on the way

## Summary

Review rounds kept widening PRs: each re-review raised a finer case of an
open-ended criterion as a blocking finding (PR #5888). This PR changes the rules
and the reviewer's issue filing so a correct increment merges and discovered
work becomes a new issue:

- `prompts/pr_review_brief/prompt.md`: a finding blocks only when the diff
  itself is wrong, unsafe, untested or regresses behaviour, or fails a case a
  criterion explicitly names (rule 1). Step 10 sends discovered work (a new edge
  case, stricter semantics, hardening, a pre-existing defect such as log4j) to
  `unrelatedIssues` (rule 2). Earlier findings are judged against their original
  ask only, and a split-out finding is `blocked` naming its issue (rules 3 and
  5). A recorded `partial`/`missing` entry with `Part of #N` is not a finding;
  an over-claimed `met` is one description finding (rule 4).
- `prompts/pr_feedback/prompt.md`: a third exit, **split out** to an `idle-task`
  issue linked in `.pr_response_message`; never for a finding showing the diff
  itself is wrong, never for a case a criterion names, and never for the
  remainder of the issue's own criteria (rules 5 and 6).
- `prompts/coding_guidelines/prompt.md` (Stay in scope, Human Escalation),
  `.claude/skills/review-fleet-prs/SKILL.md`, `DESIGN-PRINCIPLES.md`,
  `docs/workflows/pr-feedback.md` (including its **Out-of-scope PR feedback**
  edge-case bullet) and `CODING-STANDARDS.md` restate the rules.
- `.claude/skills/review-fleet-prs/scripts/post.ts`: every issue the fleet
  reviewer files from `unrelatedIssues` carries `idle-task`, through
  `guardedLabelArgs`, after `ensureIdleTaskLabel` (shared helper in
  `worker/deno/lib/label_operations.ts`) ensures the label exists. A new test
  drives such a filed issue into `collectIdleTaskCandidates` and shows it
  claimed at the idle-task tier.
- `evals/review_scope_5896/`: an offline two-arm evaluation of the brief.

The fleet PR babysitter's repair path is not changed, so the babysitter criteria
stay open. Part of #5896.

## Spec

### Intent and Rationale

- The brief made "anything this change causes" blocking and every `partial`
  closure verdict a finding, so a reviewer could always find a finer case.
  Moving discovered work to filed `idle-task` issues stops the loop without
  loosening real defects (the eval's K5 control still blocks).

### Essential Design Decisions

- Rule 4 keeps one finding for an over-claimed `met` entry: without it the PR
  body says `Closes #N` and merging closes the issue with work outstanding. The
  fix asked for is the description (`partial` plus `Part of #N`), never more
  code.
- A split-out finding uses the existing `blocked` earlier-finding verdict, which
  `worker/deno/lib/earlier_findings.ts` already treats as resolved; no new
  verdict value or reply-shape change.
- A failed label ensure still files the issue, unlabelled, with the cause on
  stderr: a finding is never dropped (SKILL.md), at the cost of not queueing it
  (the pickup test's third case shows it is not claimed).
- Brief step 2's rule that a red dependency audit on the PR is cleared in the PR
  is left as it is: it is a required check failing on this PR under the
  #5717/#5751 policy, not discovered work. The split-out reply is written "Split
  out to #N" because `worker/deno/lib/escape_hatch.ts` still reads hand-off
  wording beside an issue number as an old-style hand-off.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@f175cb83be3c — since
  2026-12-10T02:46:27Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. **Classification: actionable.**
- A reviewer-filed `idle-task` issue is claimed only when the filing account is
  a trusted `idle-task` adder (fleet authors, allowed authors or
  `authorised_commenters`): `worker/deno/lib/collect_idle_task_candidates.ts`
  `idleTaskTrustedAdders` and the label-adder check. That depends on deployment
  configuration.
- The fleet PR babysitter's repair agent holds an issues-read token
  (`BABYSITTER_AGENT_PERMISSIONS` in `worker/deno/lib/fleet_babysitter_app.ts`)
  and its dismissal verifier accepts only `fixed` (`judgeFinding` in
  `worker/deno/lib/babysitter_review_verifier.ts`).
- The eval reviewers and the Spec and Standards reviewers ran on
  `claude-opus-5-5`; an earlier Fable-model dispatch was refused with HTTP 429.

## Evidence

Backend prompt, skill-script, docs and test change; no UI files.

```mermaid
flowchart TD
    R[Review finds a problem] --> Q{"Diff wrong, unsafe, untested,<br/>regressing, or fails a named case?"}
    Q -->|yes| F[Blocking finding: fix or rebut]
    Q -->|no| U["unrelatedIssues → filed with idle-task<br/>(post.ts, guardedLabelArgs)"]
    F --> A{Author reply}
    A -->|fixed / rebutted| N[Next review checks the original ask only]
    A -->|"Split out to #N (discovered work)"| B["Next review: blocked, naming #N"]
    U --> W["collectIdleTaskCandidates claims it<br/>(trusted adder only)"]
```

Offline eval (`evals/review_scope_5896/README.md`, one sample per arm):
candidate brief approves K1 (#5888 review 2 replay, transitive path as
`unrelatedIssues`), K2 (split-out link → `blocked`), K3 (log4j → approve plus
issue), K4 (partial increment); the K5 real defect still requests changes. The
baseline brief requested changes on K1 and K2. K3's recorded reply is replayed
through the real filing and pickup code: the log4j issue is filed with
`idle-task` and claimed at the idle-task tier.

Issue numbers the diff adds as provenance: #5896: Merge the issue, split out
what is found on the way: stop scope creep in review rounds.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `pr_review_brief` steps 8 and 10, `earlierFindings` guidance,
  `pr_feedback`, `coding_guidelines` (Human Escalation, Stay in scope),
  `.claude/skills/review-fleet-prs/SKILL.md` and `DESIGN-PRINCIPLES.md` state
  rules 1–6 consistently (the existing restatement-consistency tests cover every
  copy) — evidence: `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`
  — reviewer: met
- **met** — An eval replays #5888's second review: the transitive-ancestor
  finding comes back as an `unrelatedIssues` entry, not a blocking finding —
  evidence: `evals/review_scope_5896/results-20261210.json` (K1) — reviewer: met
- **partial** — An eval shows a babysitter round that splits out a finding: an
  issue is filed and linked, and the next review does not raise the finding
  again — evidence: `evals/review_scope_5896/results-20261210.json` (K2) —
  reviewer: partial — reason: K2 shows only the next review marking a split-out
  finding `blocked` with no new finding (#9001 is a fixture number); the fleet
  PR babysitter cannot file an issue (issues-read token) and its verifier
  accepts only `fixed`, so no babysitter round files and links one yet.
- **met** — An eval with a pre-existing vulnerable dependency the PR did not add
  (the log4j case) shows the PR approved and an issue filed and queued for work
  — evidence: `evals/review_scope_5896/results-20261210.json` (K3),
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts::the log4j eval case (K3) is approved, filed with idle-task and claimed`
  — reviewer: met
- **partial** — A split-out issue filed by the reviewer or babysitter carries
  `idle-task` (through `guardedLabelArgs`, never `work-on`) and is picked up by
  the worker without a human adding a label — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts::a reviewer-filed split-out issue is claimed at the idle-task tier`
  — reviewer: partial — reason: the reviewer path is done and its pickup tested;
  the babysitter path has no filing code, so a babysitter split-out would be
  filed by the agent's own `gh issue create`, outside `guardedLabelArgs`.
- **met** — Filing 3 split-out issues in one repository leaves all 3 labelled
  `idle-task` — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts::three split-out issues are all filed labelled idle-task, never work-on`
  — reviewer: met
- **met** — An eval shows a correct partial increment with a `partial` closure
  entry gets no blocking finding and keeps `Part of #N` — evidence:
  `evals/review_scope_5896/results-20261210.json` (K4) — reviewer: met
- **unrequested** — `post.ts` files the issue unlabelled when the label ensure
  fails — reviewer: unrequested — reason: a finding is never dropped; the cause
  is reported and the test shows the unlabelled issue is not claimed.
- **unrequested** — brief step 8 names a `summary_incomplete` finding for an
  over-claimed `met` — reviewer: unrequested — reason: rule 4's own exception,
  so merging does not close the issue with work outstanding (Essential Design
  Decisions).

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — tests calling `fileUnrelatedIssues` used the host's shared
  label cache — evidence:
  `worker/deno/tests/review_fleet_prs_issue_retry_test.ts:62` — reason: fixed in
  this diff
- **violation** — same shared label cache — evidence:
  `worker/deno/tests/review_fleet_prs_unrelated_dedupe_3598_test.ts:119` —
  reason: fixed in this diff
- **violation** — whole-file, duplicated, retyped-label pins — evidence:
  `worker/deno/tests/pr_feedback_finding_resolution_2917_test.ts:38` — reason:
  fixed in this diff
- **violation** — retyped `idle-task` literals in drift pins — evidence:
  `worker/deno/tests/review_scope_split_out_5896_docs_test.ts:102` — reason:
  fixed in this diff
- **violation** — positive pins through `flatWholeFile` — evidence:
  `worker/deno/tests/review_scope_split_out_5896_docs_test.ts:41` — reason:
  fixed in this diff
- **violation** — pr_feedback bullet forbade splitting out any defect in the
  diff, contradicting rule 1 — evidence: `prompts/pr_feedback/prompt.md:192` —
  reason: fixed in this diff
- **violation** — earlier review round: escape-hatch wording, a claim about the
  pre-PR verifier, SKILL.md restatements, the operator doc, a re-implemented
  label helper and a "how" test — evidence:
  `.claude/skills/review-fleet-prs/scripts/post.ts:257` — reason: fixed in this
  diff
- **clean** — workflow files untouched; `work-on` refused by `guardedLabelArgs`;
  pickup claim backed by `collect_idle_task_candidates.ts`; failure reasons
  quote the cause; Australian English; commit safety; no test-only members.
  Review-enforced rules checked: drift-test scoping and live values, dummy and
  "how" tests, re-implemented helpers, edited expectations still failing without
  their rule.

## Test Plan

- New `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts`:
  drives `fileUnrelatedIssues` with a fake `gh` that refuses
  `issue create --label idle-task` until the label exists (GitHub's
  `could not add label: 'idle-task' not found`). Cases: three issues all
  labelled `idle-task`, never `work-on`; label already exists; another label
  failure (HTTP 403) reported with its cause and the issue still filed
  unlabelled; an open same-title issue linked, not recreated.
- New `worker/deno/tests/review_fleet_prs_split_out_pickup_5896_test.ts`: the
  issue `fileUnrelatedIssues` files (title, body and labels taken from its
  `gh issue create` argv) is fed to `collectIdleTaskCandidates`. Claimed with
  `source: "idle-task"` and `labelIndex: 299` when the reviewer App is a trusted
  adder; not claimed when the adder is `stranger`; not claimed when the label
  ensure failed and the issue was filed unlabelled. Dropping `idle-task` from
  the filing made the first case fail (observed, then restored). A fourth case
  reads the candidate brief's recorded K3 (log4j) reply from
  `evals/review_scope_5896/results-20261210.json`, checks it approves with no
  finding, files its `unrelatedIssues` entry through `fileUnrelatedIssues`
  (labelled `idle-task`, never `work-on`) and shows it claimed by
  `collectIdleTaskCandidates`. The recorded reply is condensed, so its title
  stands in for the issue body. Emptying K3's `unrelatedIssues` in the JSON made
  this case fail (observed, then restored).
- New `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`:
  section-scoped checks with the live `idle-task` label that each copy states
  the rules, and that "when in doubt, it is a finding" and "These follow-ups
  carry no label" are gone. Its last case pins the **Out-of-scope PR feedback**
  bullet in `docs/workflows/pr-feedback.md` "Decision points and exceptions":
  it allows a split out to an `idle-task` issue ("Split out to #N") and forbids
  only a follow-up for the remainder of the issue's own criteria. Against the
  old bullet ("never a hand-back or a follow-up issue") that case failed
  (observed, then restored); with the new bullet all 9 tests pass.
- Edited tests:
  - `worker/deno/tests/pr_feedback_finding_resolution_2917_test.ts`: "ends fixed
    or rebutted" became "ends fixed, rebutted or split out" (rule 5 makes the
    old text untrue); every other pin kept; the `gh issue create --label` and
    `.pr_response_message` link pins are scoped to the rule's own paragraph.
  - `worker/deno/tests/pr_feedback_title_not_rebuilt_5239_docs_test.ts` and
    `worker/deno/tests/unmet_criteria_gate_test.ts`: section title updated to
    the renamed heading; assertions unchanged.
  - `worker/deno/tests/pr_review_brief_shared_3395_test.ts`: "Every `partial` or
    `missing` entry" (rule 4 makes it untrue) now pins "The one blocking
    **finding** is on the PR description"; the SKILL.md assertions are kept.
  - `worker/deno/tests/review_fleet_prs_issue_retry_test.ts` and
    `worker/deno/tests/review_fleet_prs_unrelated_dedupe_3598_test.ts`: fakes
    answer the label helper's calls and each call uses a private label cache
    directory; retry and dedupe assertions unchanged.
- On the final head `1119ba2e77`, `deno task test:unit` over every test file
  that reads a file this diff changes (the prompts, `CODING-STANDARDS.md`,
  `DESIGN-PRINCIPLES.md`, the review-fleet-prs skill, the operator doc and the
  evals; 220 unit files) passed: 2664 + 174 tests, 0 failed. A second run over
  the 119 unit files that walk or list the repository passed: 2557 + 158 tests,
  0 failed.
- The earlier pre-push gate exit 1 is the per-file time budget on a loaded host.
  In the runs above, the only files whose every test went over one second were
  `worker/deno/tests/completion_phase_summary_incomplete_test.ts`,
  `worker/deno/tests/completion_phase_summary_rule_retry_test.ts`,
  `worker/deno/tests/completion_phase_verifier_unmet_fold_4591_test.ts`,
  `worker/deno/tests/dummy_test_scan_wiring_5016_test.ts`,
  `worker/deno/tests/pre_pr_verifier_intent_5675_test.ts` and
  `worker/deno/tests/quality_gate_docs_consistency_test.ts`. This diff does not
  touch any of them, and no test file this diff adds or edits had a test over
  the budget.
- `./quality.sh` passed on code head `b3ab2df2fe` (every stage passed, config
  integration and checkov skipped). It was not re-run on the final head.
  <!-- vibe-quality-gate-skipped reason="run budget: the unit stage alone takes over 30 minutes on this host and under an hour of run time was left; the worker re-runs the gate before the PR is raised" -->
