# PR Summary — Issue #5971

## Summary

PRs #5985, #5991 and #5995 (all merged) split mixed code and post-release
verification issues at intake and keep evidence issues out of milestones. One
gap was left: when a split needed a person's decision, intake failed the run as
an `internal_error` and asked nobody anything. That happened whenever the
evidence issue it would reuse, or the one an already-split body names, lacked
the parent's `Requires deployment of #N` line or a criterion being moved. The
issue came back on every claim and counted as a coding failure.

This PR makes intake ask the one unresolved choice instead. It changes neither
issue and posts one comment on the code issue naming the two workable choices.
It adds no label, releases the claim and ends the run early, which is not a
failure. The next claim re-checks and continues with whichever choice was made.
Every other refusal still fails loudly with `mixed_verification_rejected`. The
#5892 PR-stage path is still open because #5892 is. Part of #5971.

## Spec

### Intent and Rationale

- The issue says: "If splitting requires a trusted decision, ask only the
  specific unresolved choice; do not mark routine dependency or code work
  needs-human". The owner's comment adds: "do not count waiting human evidence
  as coding failure". Both successor-shortfall cases are such a decision. The
  worker cannot tell whether the existing issue or the code issue should owe
  the criteria, so it asks instead of failing.
- The question is a plain comment, with no label. The owner asked that no
  successor need "routine trusted-human relabelling", and that a worker never
  self-authorise a privileged label.

### Essential Design Decisions

- **The choices offered.** For a successor reused by title, the choices are:
  make it carry the prerequisite and every criterion, or remove those criteria
  from the code issue. "Close it" is not offered: `findRoutingDuplicates`
  (`worker/deno/lib/issue_routing_github.ts`) still matches a same-titled
  issue closed in the last 30 days, so the next filing would be suppressed.
  For a successor named by a split body, the choices are: make it carry them,
  or undo the split.
- **Not posting the question twice.** Dedup matches the whole comment body
  against fleet-authored comments only, using `selectFleetAuthoredComments`.
  A forged copy by anyone else does not suppress the question. If the fleet
  author set cannot be resolved, the question is posted again, so nothing
  fails silently.
- **Untrusted text.** Criterion text quoted in the fleet-authored comment goes
  through `neutraliseCommentDelimiters`. The marker line is built from the two
  issue numbers only.
- **Failures that still fail the run.** A successor that cannot be read at all
  still fails the run. So does a failure to read comments or post the
  question, and a `gh issue view` response with no `comments` key. Those are
  faults, not decisions.
- **Re-claiming.** The issue keeps its pickup label, so each cycle may claim
  it, find the same shortfall, post nothing and release it. This is the same
  churn the old failing path had, but without the failure count.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@6a216fce4ae5 — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **partially superseded**. PRs #5985,
  #5991 and #5995 already deliver the intake split, the milestone detach and
  the unclaimed-evidence milestone scan. This PR implements the "ask only the
  specific unresolved choice" remainder.
- #5892 is still open (checked with `gh issue view 5892`), so the PR-stage
  split path it owns does not exist on main.
- The defined `spec-reviewer` and `standards-reviewer` agents failed with
  `API Error: You've reached your Fable limit ... (HTTP 429)`. Both reviews
  were run as general-purpose read-only sub-agents with the same briefs, the
  diff and either the issue body or `CODING-STANDARDS.md`.

## Evidence

Backend-only change; no UI files are touched.

```mermaid
flowchart LR
    I[intake on claim] --> M{mixed or already split?}
    M -- successor carries everything --> S[split or admit]
    M -- successor falls short --> D{fleet already asked this exact question?}
    D -- no --> Q[post the one-choice comment]
    D -- yes --> N[post nothing]
    Q --> R[release claim, early exit, no label]
    N --> R
    M -- filing, read, edit or comment fault --> F[mixed_verification_rejected run failure]
```

An early exit from the clarity phase is recorded with `success: true`
(`worker/deno/lib/issue_worker.ts`, the `clarityResult.status === "early_exit"`
branch), so the new path is not counted as a coding failure.

Issue numbers the diff cites: #5971 ("Reject mixed coding/post-release human
verification tasks at intake; split before implementation").

## Reproduction

- **symptom** — an evidence successor without the parent's
  `Requires deployment of #N` line or a moved criterion made every claim fail
  with `mixed_verification_rejected` / `internal_error`, and no one was asked
  for the choice that settles it
- **status** — `verified` — I ran a one-off reproduction test against the
  base-branch `worker/deno/lib/mixed_verification_intake.ts` (reused successor
  #77 lacking the moved criterion). It failed with `0 passed | 1 failed`,
  because the outcome was `rejected`. Against the head it passed
  (`1 passed | 0 failed`). The committed regression tests below take the same
  path.
- **regression test** —
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - reused successor missing a moved criterion asks the one choice and the parent is unchanged`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — If splitting requires a trusted decision, ask only the specific
  unresolved choice; do not mark routine dependency or code work needs-human —
  evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - a stale reused successor asks the one choice, adds no label and releases the claim`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::renderSplitDecisionQuestion - each situation offers exactly its two choices`
  — reviewer: met — reason: the reviewer flagged that an unreadable named
  successor still fails the run; that is a read fault rather than a decision,
  and it is kept fail-loud (see Essential Design Decisions)
- **met** — Never self-authorise a privileged operational label or broaden a
  worker's trust — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::buildProductionIntakeDeps - askDecision ignores a forged copy of the question from a non-fleet author`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::renderSplitDecisionQuestion - neutralises comment delimiters quoted in the gap`
  — reviewer: met
- **met** — Verify with hermetic fixtures of intake, dependency/phase routing,
  milestone and PR gate paths — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `worker/deno/tests/mixed_verification_gates_5971_test.ts`,
  `worker/deno/tests/mixed_verification_milestone_5971_test.ts` — reviewer:
  partial — reason: the reviewer judged this diff alone partial and the
  criterion met together with the base fixtures from the earlier PRs. The new
  path has intake and phase fixtures, including both failure modes.
- **missing** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path — reviewer: missing —
  reason: blocked: stSoftwareAU/VibeCoder#5892 — still open, so its PR-stage
  split handler does not exist on main
- **unrequested** — `buildProductionIntakeDeps` takes an optional `authors`
  argument and passes it to `fileRoutedIssue` and the question dedup —
  reviewer: unrequested — reason: this is a seam for the fleet-author set.
  Production passes nothing and reads the configured fleet, the same as
  `fileRoutedIssue` already does. The phase test needs it to reuse a seeded
  successor.
- **unrequested** — `commentAuthors` on the routing fake's `FakeIssue` —
  reviewer: unrequested — reason: test support only. Comments now carry an
  author, so the fleet-author dedup can be tested.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — the question offered "close #M, so the next claim files a
  fresh evidence issue". That choice does not work for 30 days, because
  `findRoutingDuplicates` matches recently closed same-titled issues —
  evidence: `worker/deno/lib/mixed_verification_intake.ts:506` — reason: fixed
  in this diff (now "remove those verification criteria from this issue's
  acceptance list"; docs updated, with a test that the next claim is admitted)
- **violation** — test-only member: the `question` field on the
  `decision_needed` outcome — evidence:
  `worker/deno/lib/mixed_verification_intake.ts:574` — reason: fixed in this
  diff (field removed; tests assert the posted comment)
- **violation** — test-only export: `SPLIT_DECISION_MARKER` — evidence:
  `worker/deno/lib/mixed_verification_intake.ts:481` — reason: fixed in this
  diff (module-private constant)
- **clean** — Areas checked and found compliant:
  - fleet-author-verified dedup, including the forged-copy and repeat-run tests;
  - neutralisation of untrusted text in the fleet comment;
  - fail-loud handling of a missing `comments` key and of comment read or post
    failures;
  - docs matching the code;
  - edited existing tests that still go red without their guard;
  - early-exit category and log level matching the sibling exits.

  Review-enforced rules checked: Australian English, check where you insert,
  no over-engineering (reuses the existing neutraliser and comment parser), a
  test named for one step reaches that step, and an edited expectation still
  goes red without its guard.

## Test Plan

- **Existing tests edited**, in
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`. The issue
  requirement "ask only the specific unresolved choice" makes the old
  `rejected` expectation untrue. Each of these tests now asserts
  `decision_needed`, the successor number, the gap text it previously asserted
  in `cause`, the marker line, and exactly one posted question. Each keeps its
  unchanged-parent-body assertion.
  - "a hand-applied split naming an unrelated successor asks the one choice"
  - "reused successor missing a moved criterion asks the one choice and the
    parent is unchanged"
  - "reused successor without the parent's deployment prerequisite asks the one
    choice"
  - "persistent store: edit failure then a changed-criteria retry keeps every
    criterion owed"
  - "each situation offers exactly its two choices": its assertion that the
    reused variant offered "close #77" is replaced, because that choice was
    wrong (see Standards Review). It now asserts "close #77" is absent and the
    remove-criteria choice is present.
- **New tests**, all in that file (the names are listed under Acceptance
  Criteria and Reproduction):
  - delimiter neutralisation;
  - the question is posted once across two runs;
  - removing the criteria after a same-title question admits the next claim and
    asks nothing;
  - a forged copy by a non-fleet author is ignored;
  - a failed question comment is rejected with the error text;
  - a missing `comments` key is rejected, naming the field;
  - the phase-level test: early exit, labels unchanged as `["work-on"]`, claim
    released, one marker comment.
  - The existing "rejected intake fails the run" phase test is unchanged and
    passes: a filing failure is still an `internal_error`.
- **Other test files edited**:
  - `worker/deno/tests/content_approval_evidence_split_5971_test.ts` and
    `worker/deno/tests/work_on_content_integrity_evidence_split_5971_test.ts`
    each gain only an `askDecision` dependency that rejects with "must not ask".
  - `worker/deno/tests/support/routing_fake_gh.ts`: comments now report an
    author, which is `FLEET_LOGIN` unless `commentAuthors` says otherwise.
- **Targeted run on the head**: the 5971 test files, `owned_reuse_cap_test.ts`
  and every user of the routing fake: `ok | 298 passed | 0 failed | 1 ignored`.
- **`deno task check:manifests`**: `ok | 852 passed | 0 failed | 1 ignored`.
- **`./quality.sh < /dev/null`**: the first full run on an earlier head failed
  only `owned_reuse_cap_test.ts` (`39480 passed | 1 failed`) and the
  completeness checks that include it. They flagged the `"reused"` literal
  argument to `renderSplitDecisionQuestion`. Renaming it to `same_title` fixed
  both (see the targeted results above).
- **Full gate re-run on the final code head**: I started
  `timeout 1700 ./quality.sh < /dev/null` and it was stopped at 1700 s, during
  the `deno tests` stage, which had not reported by then. Every stage before it
  passed: completeness checks (88.1s), semgrep, gitleaks, markdownlint, mermaid,
  workflow hygiene and the chokepoint scans. Config integration and checkov
  were skipped, as on every run on this host. `deno fmt --check`, `deno lint`
  and `deno check` passed on the six changed TypeScript files. The worker runs
  the gate again before the PR is raised.

<!-- vibe-quality-gate-skipped reason="the full ./quality.sh re-run on the final head hit its 1700 s bound in the deno tests stage, and the run budget left no room for another 25-minute run; every stage before it passed, and the targeted tests and check:manifests passed" -->

Not done or not checked: no live GitHub run of the question path was made; only
the fake-`gh` tests above. The #5892 criterion remains missing.
