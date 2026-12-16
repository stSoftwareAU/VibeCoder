## Summary

At intake, the worker now splits an issue whose acceptance criteria mix code
criteria with post-release human or production verification. The verification
criteria move to a filed evidence successor carrying
`Requires deployment of #N`, and the code-only issue is implemented on the next
cycle. This redo (restart 1 after PR #5974 stalled) carries forward PR #5974's
branch and fixes its open review findings:

- The split is now byte-preserving and exactly invertible. The content-approval
  gate accepts that exact split by content, whoever made the edit, so the
  worker's own edit no longer escalates the issue to `needs-human`.
- Approval, authorisation, sign-off and activation criteria are never moved.
- Intake checks the successor named by an issue that is already split.
- Mock-interaction tests are replaced by outcome tests over a stateful fake
  issue store.

Milestone placement, the #5892 PR-stage path and the PR-gate fixtures remain
open. Part of #5971.

## Spec

### Intent and Rationale

- The owner's directive is that coding and post-release human verification can
  never be one task. A mixed issue either waits forever for evidence that only
  the release can produce, or closes on evidence it never had.
- The split is recognised by content, not by editor, the same edit-not-editor
  rule `worker_record_block.ts` applies. Trusting the fleet login would broaden
  trust. Re-baselining on one host would leave every other host's baseline
  stale.
- Restoring the pre-split body (`restoreSplitBody`) hides no text: it only
  re-orders the approved body's own lines. It is accepted only when re-splitting
  the restored body reproduces the current body byte for byte.

### Essential Design Decisions

- The note marker
  `<!-- vibe-evidence-split successor="#M" at="start:count,..." -->` records
  each moved item's original line position and line count. Moved items are
  copied verbatim, keeping their CRLF line endings. A machine-owned record block
  stays after the note. If a record block is not a tail of the body, the split
  is rejected and the parent is left unchanged.
- `restoreSplitBody` re-runs the classifier. A forged note that moves a code
  criterion is therefore refused. If the classifier changes between the split
  and the check, the restore fails closed to the ordinary editor check, so a
  hand-off is possible but nothing is bypassed.
- Because the exact split is accepted whoever made it, an editor could
  hand-apply it with a made-up successor number. Intake therefore reads the
  named successor. It admits the issue only when that successor carries
  `Requires deployment of #N` and every moved criterion; otherwise it rejects
  with `mixed_verification_rejected:`.
- A criterion that names approval, authorisation, sign-off, enabling,
  activating, going live, live trading or live orders, or order submission is a
  consequential gate and stays with the code issue (`CONSEQUENTIAL_GATE_RE`). An
  ambiguous gate is never moved. The cost is that an owner sign-off on a
  just-built feature is also kept, so that issue is admitted unchanged rather
  than split.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@bb819eb4e48e — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- PR #5974 was closed by the worker after two stalled feedback attempts. Its
  branch was merged into this one unchanged, then fixed.
- The owner's follow-up comment says a split must not need routine trusted-human
  relabelling and must not self-approve privileged work. The successor is
  therefore filed with no label and no milestone, and the integrity fix avoids
  `needs-human`.

## Evidence

Backend and worker change only; no UI file is touched.

```mermaid
flowchart LR
    A[Claim: clarity phase] --> B{Criteria mix code and post-release verification?}
    B -- no --> S{Body carries a split marker that restores exactly?}
    S -- no --> C[Implement as before]
    S -- yes --> V{Named successor carries the deployment prerequisite and every moved criterion?}
    V -- yes --> C
    V -- no --> R
    B -- yes --> D[fileRoutedIssue: evidence successor\nRequires deployment of #N\nno label, no milestone]
    D --> E[Invertible split: items moved verbatim\ninto the marked note]
    E --> F[Release claim]
    F --> G[Next scan: content gate accepts restoreSplitBody = approved body]
    G --> B
    D -. filing, reuse check or edit fails .-> R[failure: mixed_verification_rejected:]
```

Issue numbers cited in the diff:

- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR
- #5725: cited by the existing `deployment_prerequisites.ts` and
  `worker_record_block.ts` headers for `Requires deployment of #N`
- #5974: the stalled PR whose review findings this branch fixes

## Reproduction

- **symptom** — a work-on issue split at intake was edited by the fleet login.
  On the next scan the content-integrity gate read the edit as an untrusted
  modification and added `needs-human` instead of implementing the code-only
  issue (PR #5974 review finding 1).
- **status** — `verified` — `content_approval_evidence_split_5971_test.ts` gave
  `0 passed | 5 failed` with the base `candidateApprovalBodies`. In
  `work_on_content_integrity_evidence_split_5971_test.ts` the proceed case
  failed at `assertEquals(result, {verdict:"proceed"})`. Both pass with the fix.
- **regression test** —
  `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts::work_on_content_integrity - the intake split by an untrusted fleet login proceeds on the next scan (Issue #5971)`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — A coding issue must have an independently achievable
  merge/closure criterion … Any actual-account, owner/operator, production-read,
  real-client or post-release empirical verification of that implementation MUST
  be a separate linked issue — evidence:
  `worker/deno/lib/mixed_verification_intake.ts`, `DESIGN-PRINCIPLES.md`,
  `docs/workflows/projects-and-dependencies.md` — reviewer: partial — reason:
  enforced only where the wording classifier matches; a verification criterion
  worded without a verification term and a post-release context is still
  admitted unchanged.
- **partial** — At grill/planning, direct work-on/top-priority and retry intake,
  classify acceptance criteria … Reject mixed-form tickets from direct
  implementation until safely split or clarified — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue files an unlabelled, unmilestoned successor, splits the parent and releases the claim`,
  `prompts/planning/prompt.md`, `prompts/grill-me/prompt.md` — reviewer: partial
  — reason: there is no "ask only the specific unresolved choice" path. A reused
  successor that lacks a criterion added later is rejected on every cycle until
  the successor is corrected.
- **partial** — A milestone must not contain post-release verification that
  waits on its own rollup. Place evidence successors outside the milestone —
  evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue files an unlabelled, unmilestoned successor, splits the parent and releases the claim`,
  `CONSEQUENTIAL_GATE_RE` — reviewer: partial — reason: new successors are filed
  outside milestones with `Requires deployment of #N`, but evidence children
  already inside a milestone are not moved out.
- **partial** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path … No duplicate successor
  on repeated scans, no lost acceptance — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - a hand-applied split naming an unrelated successor is rejected`
  — reviewer: partial — reason: blocked: stSoftwareAU/VibeCoder#5892 — the
  PR-stage path does not exist on main yet; repeated scans reuse one successor
  and lose no criterion.
- **met** — 1. Mixed Rust/PWA task with automated tests + actual IBKR
  observation after deploy: admission/planning refuses mixed form, splits into a
  work issue and standalone verification issue — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - mixed Rust/PWA fixture splits the IBKR line only`,
  `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts` —
  reviewer: met
- **met** — 2. Real ChatGPT connector login after deployed metadata: a code-only
  issue is actionable, actual-client check is a separate dependent issue —
  evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - real ChatGPT connector fixture is mixed`
  — reviewer: met
- **partial** — 3. A milestone with only its own post-release validation
  outstanding must roll up after coding passes; evidence is outside milestone,
  not a circular dependency — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - split body declares no dependency on the successor`
  — reviewer: partial — reason: no test drives the milestone rollup path, and
  existing in-milestone evidence is not moved out.
- **partial** — 4. A pure coding or pure evidence task is not split. A
  security-mandated approval or real-account capability gate for enabling
  dangerous/live behaviour is not bypassed — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - a sign-off gate beside a code criterion is admitted and the parent is not edited`
  — reviewer: partial — reason: gates are recognised by wording, so a gate
  worded with none of the listed terms can still be moved.
- **partial** — 5. Verify with hermetic fixtures of intake, dependency/phase
  routing, milestone and PR gate paths … Update the canonical design principles
  and workflow docs — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/content_approval_evidence_split_5971_test.ts`,
  `DESIGN-PRINCIPLES.md` — reviewer: partial — reason: intake, phase and
  integrity fixtures exist; milestone and PR-gate path fixtures do not.
- **unrequested** — `docs/audits/lib-sweep-coverage/top-up-5971.json` claims the
  new module for a sweep slice — reviewer: unrequested — reason: the lib-sweep
  coverage test requires every lib module to be claimed.
- **unrequested** — the intake runs before the documentation-label bypass, so
  documentation issues are checked too — reviewer: unrequested — reason: a mixed
  documentation issue would otherwise be admitted unchanged, which the invariant
  forbids.

## Merge verification

- CI on the head: pending until observed.
- Routine code review: awaiting code review.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — a summary that contradicts the diff (stale known-gap text,
  test counts, gate word list) — evidence:
  `docs/archive/pr-summaries/pr-summary-5971.md` — reason: fixed in this diff
- **violation** — a failure reason quoting text the worker did not write opens
  with a worker marker — evidence:
  `worker/deno/lib/phases/clarity_assessment_phase.ts` — reason: fixed in this
  diff (`MIXED_VERIFICATION_REJECTED_MARKER` matched first in
  `detectFailureCategory` and `classifyRunFailure`). It is not added to
  `WORKER_GATE_MARKERS`, because that registry maps agent-outcome categories.
- **violation** — a missing key is a malformed response — evidence:
  `worker/deno/lib/phases/clarity_assessment_phase.ts` — reason: fixed in this
  diff (`readIssueBody` throws when `body` is missing)
- **violation** — vet every regex on untrusted text, one hostile case per
  pattern — evidence: `worker/deno/lib/mixed_verification_intake.ts` — reason:
  fixed in this diff (hostile cases for `ACTIVATION_GATE_RE`,
  `CONSEQUENTIAL_GATE_RE`, `AUTOMATED_CHECK_RE` and `SPLIT_MARKER_RE`)
- **violation** — a gate over text reads the worker's marker only where the
  worker writes it — evidence: `worker/deno/lib/mixed_verification_intake.ts` —
  reason: fixed in this diff (the last marker is read, then validated by an
  exact re-split; a quoted marker is tested)
- **violation** — changing what a shared helper finds changes every caller —
  evidence: `worker/deno/lib/content_approval_tracker.ts` — reason: fixed in
  this diff
  (`worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts`
  drives the real integrity entry point)
- **violation** — dummy tests and "how" tests are refused; fake the external
  service, do not assert the request — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts` — reason: fixed in
  this diff (review 6375268952). The intake and phase tests asserted fake call
  records (edited bodies, filed drafts, `unassignIssue` calls, `gh issue create`
  flags). They now read the outcome back from the stateful issue store in
  `worker/deno/tests/support/routing_fake_gh.ts`: the parent's body and
  assignees, and the successor's body, labels and milestone. Two wiring tests
  the phase test now covers were removed.
- **clean** — named tests exist; no stub of another repository's binary; no
  workflow change; no fixed `/tmp` write; no dummy or "how" tests (the
  `successorReads` mock-interaction assertions were removed); literal expected
  values; failure-reason tests assert the cause; Australian English; DRY
  (closure-gate regexes imported). No rule in `CODING-STANDARDS.md` is marked
  review-only. Optional, not chased: the THREAT-MODEL C10 module column does not
  list the new module.

## Test Plan

- `worker/deno/tests/mixed_verification_intake_5971_test.ts` (73 tests):
  - Classifier fixtures, including the sign-off gate worded without
    before/until/unless and a plain real-account observation control.
  - Round trips through `restoreSplitBody` for LF, CRLF, multi-line,
    unterminated last-line and record-block bodies.
  - Refusals: forged note, edited prose, a moved item made non-evidence, and no
    marker.
  - A quoted marker restores exactly.
  - Successor verification: genuine, unrelated, read failure, and a plain body
    admitted even when no successor can be read.
  - GitHub is a stateful fake issue store (`routing_fake_gh.ts`, extended with
    milestones, assignees, `gh` short flags and `storeGitHubClient`, a
    `GitHubClient` over the same store). Every intake and phase test asserts
    what the store holds afterwards, never which calls were made.
  - The three phase tests drive `workOnIssueClarityPhase` with
    `buildProductionIntakeDeps` over that store. The mixed case reads back an
    unlabelled, unmilestoned successor, the split parent body and the released
    claim; the pure-code case keeps the claim; the rejected case leaves the
    parent unchanged and releases the claim.
  - `readIssueBody` with a missing `body` field.
  - Hostile-input cases for each regex.
- Edited expectations in that file:
  - The marker assertion now includes `at="5:2"`.
  - A moved item is asserted verbatim, keeping its checkbox and continuation
    line.
  - The continuation-line absence is checked before the note heading.
  - "A split body is admitted on the next scan" now uses a genuine successor
    body, because an unrelated successor is now rejected.
  - "Created successor is not re-read" asserted only a fake's call record. It is
    now "a created successor splits the parent even when the successor cannot be
    read back", and asserts the `split` outcome and the stored parent's
    criteria.
  - Review 6375268952: two wiring tests were removed. The `fileSuccessor` test
    asserted `gh issue create` flags, and the `editIssueBody` test asserted a
    call record. The mixed phase test reads the same outcomes from the store.
    Each rewritten test was checked against a broken implementation: a client
    that accepts the edit but leaves the body, a production edit or claim
    release removed, and a successor filed with `-l` or `--milestone`. Each
    fails at least one test.
- `worker/deno/tests/content_approval_evidence_split_5971_test.ts` (5 tests):
  two unchanged cases (with and without a record block) and three changed cases.
  With the base `candidateApprovalBodies` it gave `0 passed | 5 failed`; at the
  head all 5 pass.
- `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts` (2
  tests): an untrusted fleet editor's split proceeds through
  `verifyWorkOnContentIntegrityDetailed` without `needs-human`, and an unrelated
  edit is still blocked with `content-modified-after-approval`. The proceed case
  was red with the base `candidateApprovalBodies`.
- `worker/deno/tests/worker_gate_markers_3735_test.ts`: marked hostile quotes
  (`rate limit`, `timeout`, `ENOSPC`, secondary rate limit) classify as
  `internal_error` / `worker-crash`. The unmarked `ENOSPC` control stays
  `disk-full`.
- Review 6375268952 fix: the four #5971 test files plus every suite that uses
  `routing_fake_gh.ts`: `ok | 287 passed | 0 failed | 1 ignored`.
- Affected suites at the head (acceptance gate, clarity, content approval,
  content integrity, deployment prerequisites, lib sweep, record block, gate
  markers, run outcome classifier, failure diagnosis):
  `ok | 698 passed |
  0 failed`.
- Full gate: `./quality.sh < /dev/null` at commit 21df302f49. Every stage up to
  and including the release-tag ruleset passed. It was then stopped by a
  1500-second `timeout` during the test stage. See the note below.
- Related rules checked: `prompts/planning/prompt.md`,
  `prompts/grill-me/prompt.md` and `DESIGN-PRINCIPLES.md` "Unmet acceptance
  criteria are named, never a follow-up issue". I applied the split rule to this
  PR's own diff and found nothing it flags.

<!-- vibe-quality-gate-skipped reason="./quality.sh passed every stage through the release-tag ruleset, then the deno test stage exceeded a 1500 s timeout; the affected suites were run directly (698 passed). The worker re-runs the gate before the PR is raised." -->

### Not done

- Moving evidence children that already sit inside a milestone, and fixtures for
  the milestone rollup and PR-gate paths.
- An "ask the one unresolved choice" path. A rejected split is retried and fails
  loud with `mixed_verification_rejected:` until its cause is fixed.
- The #5892 PR-stage path (not on main yet).
- Gate recognition is by wording only; the full `./quality.sh` result at the
  head was not observed.
