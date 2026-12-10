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
  issue linked in `.pr_response_message`; never for the remainder of the issue's
  own criteria (rules 5 and 6).
- `prompts/coding_guidelines/prompt.md` (Stay in scope, Human Escalation),
  `.claude/skills/review-fleet-prs/SKILL.md`, `DESIGN-PRINCIPLES.md`,
  `docs/workflows/pr-feedback.md` and `CODING-STANDARDS.md` restate the rules.
- `.claude/skills/review-fleet-prs/scripts/post.ts`: every issue the fleet
  reviewer files from `unrelatedIssues` carries `idle-task`, through
  `guardedLabelArgs`, after `ensureIdleTaskLabel` (shared helper in
  `worker/deno/lib/label_operations.ts`) ensures the label exists.
- `evals/review_scope_5896/`: an offline two-arm evaluation of the brief.

The fleet babysitter's repair path is not changed, so the babysitter criteria
stay partial. Part of #5896.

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
  stderr: a finding is never dropped (SKILL.md), at the cost of not queueing it.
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
- The eval reviewers ran on `claude-opus-5-5`; the Spec and Standards reviewers
  were first dispatched on the Fable model and refused with HTTP 429, then run
  on Opus.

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
    U --> W[Worker claims it at the idle-task tier]
```

Offline eval (`evals/review_scope_5896/README.md`, one sample per arm):
candidate brief approves K1 (#5888 review 2 replay, transitive path as
`unrelatedIssues`), K2 (split-out link → `blocked`), K3 (log4j → approve plus
issue), K4 (partial increment); the K5 real defect still requests changes. The
baseline brief requested changes on K1 and K2.

Issue numbers the diff adds as provenance: #5896: Merge the issue, split out
what is found on the way: stop scope creep in review rounds.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — `pr_review_brief` steps 8 and 10, `earlierFindings` guidance,
  `pr_feedback`, `coding_guidelines` (Human Escalation, Stay in scope),
  `.claude/skills/review-fleet-prs/SKILL.md` and `DESIGN-PRINCIPLES.md` state
  rules 1–6 consistently (the existing restatement-consistency tests cover every
  copy) — evidence: `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`
  — reviewer: partial — reason: the reviewer found SKILL.md lacked rule 5 and
  brief step 3 still asked for every edge case; both fixed in commit d0c6f49535.
  Step 2's red-audit rule is kept deliberately (Essential Design Decisions).
- **met** — An eval replays #5888's second review: the transitive-ancestor
  finding comes back as an `unrelatedIssues` entry, not a blocking finding —
  evidence: `evals/review_scope_5896/results-20261210.json` (K1) — reviewer: met
- **partial** — An eval shows a babysitter round that splits out a finding: an
  issue is filed and linked, and the next review does not raise the finding
  again — evidence: `evals/review_scope_5896/inputs.md` (K2) — reviewer: partial
  — reason: K2 shows the next review accepting the link; the fleet babysitter's
  repair agent has a read-only issues token
  (`worker/deno/lib/fleet_babysitter_app.ts`) and its verifier accepts only
  `fixed` (`worker/deno/lib/babysitter_review_verifier.ts`), so it cannot yet
  file or have a split-out accepted.
- **partial** — An eval with a pre-existing vulnerable dependency the PR did not
  add (the log4j case) shows the PR approved and an issue filed and queued for
  work — evidence: `evals/review_scope_5896/results-20261210.json` (K3),
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts` —
  reviewer: partial — reason: the eval shows approval and the issue entry;
  filing with `idle-task` is tested separately, and no test drives the worker's
  claim of such an issue.
- **partial** — A split-out issue filed by the reviewer or babysitter carries
  `idle-task` (through `guardedLabelArgs`, never `work-on`) and is picked up by
  the worker without a human adding a label — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts::three split-out issues are all filed labelled idle-task, never work-on`
  — reviewer: partial — reason: the reviewer path is done; the babysitter path
  is not (see above), and pickup needs the filing account to be a trusted
  `idle-task` adder.
- **met** — Filing 3 split-out issues in one repository leaves all 3 labelled
  `idle-task` — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts::three split-out issues are all filed labelled idle-task, never work-on`
  — reviewer: met
- **met** — An eval shows a correct partial increment with a `partial` closure
  entry gets no blocking finding and keeps `Part of #N` — evidence:
  `evals/review_scope_5896/results-20261210.json` (K4) — reviewer: met
- **unrequested** — `docs/workflows/pr-feedback.md` and `CODING-STANDARDS.md`
  reworded for the split-out exit — reviewer: unrequested — reason: the operator
  doc and standards restated the old two-exit rule, so the docs change is owed
  by the prompt change.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a new case re-reads the text it reaches: a split-out reply
  could trip the escape-hatch detector — evidence:
  `prompts/pr_feedback/prompt.md:128` — reason: fixed in this diff
- **violation** — claim about another component: the brief said the pre-PR
  verifier files `unrelatedIssues` — evidence:
  `prompts/pr_review_brief/prompt.md:327` — reason: fixed in this diff
- **violation** — restatements disagree on an over-claimed `met` entry —
  evidence: `.claude/skills/review-fleet-prs/SKILL.md:438` — reason: fixed in
  this diff
- **violation** — SKILL.md omitted the split-out `blocked` verdict — evidence:
  `.claude/skills/review-fleet-prs/SKILL.md:413` — reason: fixed in this diff
- **violation** — operator doc still offered only decide or rebut — evidence:
  `docs/workflows/pr-feedback.md:717` — reason: fixed in this diff
- **violation** — standards said the prompt offers no issue at all — evidence:
  `CODING-STANDARDS.md:2227` — reason: fixed in this diff
- **violation** — label helper re-implemented instead of reused — evidence:
  `.claude/skills/review-fleet-prs/scripts/post.ts:257` — reason: fixed in this
  diff
- **violation** — documentation-drift test pinned whole-file text and retyped
  the label — evidence:
  `worker/deno/tests/review_scope_split_out_5896_docs_test.ts:122` — reason:
  fixed in this diff
- **violation** — edited expectation no longer guarded the rule it pins —
  evidence: `worker/deno/tests/pr_review_brief_shared_3395_test.ts:163` —
  reason: fixed in this diff
- **violation** — "how" test asserted label-call count and order — evidence:
  `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts:84` —
  reason: fixed in this diff
- **clean** — workflow files untouched; `work-on` refused by `guardedLabelArgs`;
  pickup claim backed by `collect_idle_task_candidates.ts`; failure reasons
  quote the cause; Australian English; commit safety. Review-enforced rules
  checked: drift-test scoping and live values, dummy/"how" tests, re-implemented
  helpers.

## Test Plan

- New `worker/deno/tests/review_fleet_prs_split_out_idle_task_5896_test.ts`:
  drives `fileUnrelatedIssues` with a fake `gh` that refuses
  `issue create --label idle-task` until the label exists (GitHub's
  `could not add label: 'idle-task' not found`). Cases: three issues all
  labelled `idle-task`, never `work-on`; label already exists; another label
  failure (HTTP 403) reported with its cause and the issue still filed
  unlabelled; an open same-title issue linked, not recreated.
- New `worker/deno/tests/review_scope_split_out_5896_docs_test.ts`:
  section-scoped checks that each copy states the rules, and that "when in
  doubt, it is a finding" and "These follow-ups carry no label" are gone.
- Edited tests:
  - `pr_feedback_finding_resolution_2917_test.ts`: the pinned phrase "ends fixed
    or rebutted" became "ends fixed, rebutted or split out" (rule 5 makes the
    old text untrue); every other pin kept, plus pins for `--label idle-task`
    and the `.pr_response_message` link.
  - `pr_feedback_title_not_rebuilt_5239_docs_test.ts` and
    `unmet_criteria_gate_test.ts`: section title updated to the renamed heading;
    assertions unchanged.
  - `pr_review_brief_shared_3395_test.ts`: "Every `partial` or `missing` entry"
    (rule 4 makes it untrue) now pins "The one blocking **finding** is on the PR
    description", the over-claim rule SKILL.md's clause resolves.
  - `review_fleet_prs_issue_retry_test.ts`: its fake answers the label helper's
    `label list` and `api` calls; retry assertions unchanged.
    `review_fleet_prs_unrelated_dedupe_3598_test.ts`: fake answers
    `label create`; dedupe assertions unchanged.
- On the final head: the 13 changed and directly related test files passed (76
  passed, 0 failed); every test file reading the changed docs (222 files) gave
  2583 passed, 0 failed, and the parallel pass was marked failed only by the
  slow-test budget on `worker/deno/tests/pre_push_gate_test.ts` (1.34 s), a file
  this diff does not touch.
- `./quality.sh` ran once: every stage before the unit tests passed (semgrep,
  gitleaks, markdownlint, mermaid, completeness), and the run hit its 1700 s
  bound in the unit-test stage on a loaded host.

<!-- vibe-quality-gate-skipped reason="the full gate ran but hit its 1700 s bound in the unit-test stage on a loaded host; all earlier stages passed" -->
