## Summary

An issue whose acceptance criteria mix code work with post-release verification
is now split before implementation. The worker files (or reuses) a standalone
verification issue that carries `Requires deployment of #N`, has no milestone
and no reserved label. It moves those criteria out of the code issue's
acceptance list into a marked section, releases the claim, and implements the
code-only issue on the next cycle. The planning and grill-me prompts,
`DESIGN-PRINCIPLES.md` and `docs/workflows/projects-and-dependencies.md` state
the same rule. Some criteria remain partial (milestone migration of existing
evidence issues, the #5892 PR-stage path, a clarify path), so this is Part of
#5971.

## Spec

### Intent and Rationale

- The owner ruled that code and the human verification of that code can never
  share a task. The verification cannot pass until release, so a mixed issue
  deadlocks.
- The split runs in `workOnIssueClarityPhase`, which every direct
  work-on/top-priority claim and every retry passes through. It sits after label
  routing and before the documentation bypass.
- It reuses existing parts instead of adding a competing gate:
  `extractAcceptanceCriteria` (the closure gate's own list reader),
  `fileRoutedIssue` (the routed filing chokepoint with title dedup and reuse),
  and `Requires deployment of #N` (the deployment-prerequisite gate from #5725).

### Essential Design Decisions

- A criterion is verification only when it names a verification term and a
  post-release or real-world context, and it is neither an activation or
  security gate (`stays disabled`, `before enabling`,
  `until the owner approves`) nor an automated check (`unit test`, `fixture`,
  `hermetic`, `in CI`). Anything else stays in the code issue.
- An issue with no acceptance-criteria list, or whose criteria are all code or
  all verification, is never split.
- The successor is filed before the parent body is edited. The edit fails closed
  when the remaining criteria would not be exactly the code criteria. A failure
  returns a `failure` phase result with a `mixed_verification_rejected: <cause>`
  reason, and the next claim tries again.
- The successor gets no label: the worker must not self-authorise a reserved
  workflow label, so a trusted human labels it after deployment. The parent
  never declares `Depends on` the successor, so verification cannot hold the
  code's merge or a milestone rollup.

### Undiscoverable Facts

- Intent revalidation: clear — reviewed main@9437d101e5c0 — since
  2026-12-15T19:09:20Z (issue opened) — 0 overlapping, 0 cited by an owner, 0
  delivered by this issue. Classification: **actionable**.
- #5892 is open and its incremental split path is not at the head, so the docs
  describe it as planned only.
- `issue_kind: "diagnostic"` was chosen for the successor's routing decision so
  `issue_routing_resolve.ts` keeps it in the parent's repository.

## Evidence

Backend/worker change only; no UI file is touched.

```mermaid
flowchart LR
    A[Claim: clarity phase] --> B{Criteria mix code and post-release verification?}
    B -- no --> C[Implement as before]
    B -- yes --> D[fileRoutedIssue: verification issue\nRequires deployment of #N\nno label, no milestone]
    D --> E[Move criteria out of the parent's acceptance list\ninto 'Post-release verification (split out to #M)']
    E --> F[Release claim]
    F --> G[Next cycle: code-only issue implemented, merged, deployed]
    G --> H[Deployment gate releases #M for verification]
    D -. filing or edit fails .-> R[failure: mixed_verification_rejected]
```

Issue numbers cited in the diff:

- #5971: Reject mixed coding/post-release human verification tasks at intake;
  split before implementation
- #5892: Merge partial increments: split dependency-blocked criteria into a
  gated issue instead of holding the PR
- #5725: cited by the existing `deployment_prerequisites.ts` header for
  `Requires deployment of #N`

## Reproduction

- **symptom** — a coding issue that also demanded post-release human
  verification was admitted unchanged, so its PR or milestone waited on evidence
  that only the release could produce
- **status** — `partial` — reason: on the base branch the new test file fails to
  load because `lib/mixed_verification_intake.ts` does not exist
  (`error: Module not found`). That is red, but it is not an observed admission
  of a mixed issue through the base clarity phase. At the head all 36 tests
  pass.
- **regression test** —
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue exits early and releases the claim`

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **partial** — At grill/planning, direct work-on/top-priority and retry intake,
  classify acceptance criteria by executable local/CI requirements versus future
  production evidence, actual account access or genuinely human action. Reject
  mixed-form tickets from direct implementation until safely split or clarified.
  — evidence: `worker/deno/lib/mixed_verification_intake.ts`,
  `worker/deno/lib/phases/clarity_assessment_phase.ts`,
  `prompts/planning/prompt.md`, `prompts/grill-me/prompt.md`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::workOnIssueClarityPhase - mixed issue exits early and releases the claim`
  — reviewer: partial — reason: classification is wording-based, so a human
  action without verification or post-release wording is admitted unchanged; no
  path asks the single unresolved choice when a split keeps failing (the run now
  fails loud each cycle); the successor gets no workflow label because reserved
  labels are a trusted human's to apply
- **partial** — A milestone must not contain post-release verification that
  waits on its own rollup. Place evidence successors outside the milestone. —
  evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::buildProductionIntakeDeps - fileSuccessor files an unlabelled, unmilestoned successor`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - split body declares no dependency on the successor`
  — reviewer: partial — reason: new successors are outside any milestone and the
  parent never depends on them, but an evidence issue already inside a milestone
  is not moved out
- **partial** — If an existing PR is correct but mixed acceptance was missed at
  intake, use #5892's existing incremental split path — evidence:
  `docs/workflows/projects-and-dependencies.md`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - a split body is admitted on the next scan`
  — reviewer: partial — reason: blocked: stSoftwareAU/VibeCoder#5892 — that path
  does not exist at the head yet; repeat scans reuse the successor and keep
  every criterion
- **met** — 1. Mixed Rust/PWA task with automated tests + actual IBKR
  observation after deploy — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - mixed Rust/PWA fixture splits the IBKR line only`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - created successor splits the parent`
  — reviewer: met
- **met** — 2. Real ChatGPT connector login after deployed metadata — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - real ChatGPT connector fixture is mixed`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::buildEvidenceSuccessorDraft - ChatGPT successor waits for the parent deployment`
  — reviewer: met
- **partial** — 3. A milestone with only its own post-release validation
  outstanding must roll up after coding passes — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - split body declares no dependency on the successor`
  — reviewer: missing — reason: added after review: the split parent declares no
  dependency on its successor and the successor carries no milestone, so nothing
  holds the rollup; no milestone-rollup fixture drives the rollup path itself
- **met** — 4. A pure coding or pure evidence task is not split. A
  security-mandated approval or real-account capability gate for enabling
  dangerous/live behaviour is not bypassed — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - pure code issue is admitted without filing`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::runMixedVerificationIntake - pure evidence issue is admitted, not split`,
  `worker/deno/tests/mixed_verification_intake_5971_test.ts::assessMixedVerification - security gate stays in the code issue`
  — reviewer: met
- **partial** — 5. Verify with hermetic fixtures of intake, dependency/phase
  routing, milestone and PR gate paths — evidence:
  `worker/deno/tests/mixed_verification_intake_5971_test.ts`,
  `DESIGN-PRINCIPLES.md`, `docs/workflows/projects-and-dependencies.md` —
  reviewer: partial — reason: intake, phase and dependency fixtures exist and
  the design principles and workflow doc are updated; no milestone-rollup or
  PR-gate fixture
- **unrequested** — the intake runs before the documentation-label bypass, so
  documentation issues are checked too — reviewer: unrequested — reason: a
  documentation issue can carry mixed criteria as well; skipping it would admit
  the mixed form the issue forbids
- **unrequested** — hostile-input tests for the new regexes — reviewer:
  unrequested — reason: required by the coding standard's rule to vet every
  regex on untrusted text

## Merge verification

- CI on the head: pending until observed.

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **violation** — vet every regex on untrusted text: unanchored trailing `\s+$`
  on the issue body — evidence: `worker/deno/lib/mixed_verification_intake.ts` —
  reason: fixed in this diff (`trimEnd()`)
- **violation** — DRY: list-item, checkbox and heading regexes copied from the
  closure gate — evidence: `worker/deno/lib/mixed_verification_intake.ts` —
  reason: fixed in this diff (now imports `LIST_ITEM_RE`, `CHECKBOX_RE` and
  `ANY_HEADING_RE` exported from `worker/deno/lib/acceptance_criteria_gate.ts`)
- **violation** — nothing exists only for a test: unused `repo` input field —
  evidence: `worker/deno/lib/mixed_verification_intake.ts` — reason: fixed in
  this diff (field removed)
- **violation** — every changed call site needs a test: production intake wiring
  untested — evidence: `worker/deno/lib/phases/clarity_assessment_phase.ts` —
  reason: fixed in this diff (`buildProductionIntakeDeps` is tested through the
  routed filing fake gh and a recording client)
- **violation** — every outcome of a branch needs a test: null successor number,
  failed edit and fail-closed split were unreached — evidence:
  `worker/deno/lib/mixed_verification_intake.ts` — reason: fixed in this diff
  (three `runMixedVerificationIntake` tests added)
- **violation** — fail loud: a rejected intake returned `early_exit`, which the
  worker maps to success — evidence:
  `worker/deno/lib/phases/clarity_assessment_phase.ts` — reason: fixed in this
  diff (returns `failure` with `classifyRunFailure`)
- **violation** — behaviour another issue delivers described as present (#5892)
  — evidence: `docs/workflows/projects-and-dependencies.md` — reason: fixed in
  this diff (reworded as planned)
- **clean** — named tests exist; no stub of another repository's binary; no
  workflow file change; literal expected values (no dummy or "how" tests);
  failure-reason tests assert the cause (`HTTP 502`, `HTTP 403`); refusal test
  has an allowed control; claim release kept on the new exits; no labels added
  or removed; no shared `/tmp` paths in tests; Australian English; the nine
  existing `workOnIssueClarityPhase` calls in
  `worker/deno/tests/issue_worker_test.ts` still reach their logic (none has a
  mixed body)

## Test Plan

- Added `worker/deno/tests/mixed_verification_intake_5971_test.ts` (36 tests):
  classifier positives, negatives, activation-gate and automated-check
  exclusions, and two hostile-input cases; Rust/PWA, ChatGPT, pure-code,
  pure-evidence and security-gate fixtures; successor draft
  (`Requires deployment of #N`, no `Depends on`); body split with checkbox and
  continuation lines and both fail-closed paths; `runMixedVerificationIntake`
  created/reused/suppressed/null-number/filing-error/edit-error outcomes; the
  phase-level split, continue and rejected paths; production wiring through
  `worker/deno/tests/support/routing_fake_gh.ts` (no `--label`, no
  `--milestone`) and the `editIssue` client call.
- Added `docs/audits/lib-sweep-coverage/top-up-5971.json` so the new module is
  claimed by a sweep slice.
- No existing test is edited. `worker/deno/lib/acceptance_criteria_gate.ts` only
  gains `export` on three existing regexes, and the
  `acceptance_criteria_gate*_test.ts` files pass.
- Red on base: restoring the base `clarity_assessment_phase.ts` and
  `acceptance_criteria_gate.ts` and removing the new module makes the test file
  fail (`Module not found`). At the head: `ok | 36 passed | 0 failed`.
- Full gate: `./quality.sh < /dev/null` at commit 155e53025 gave
  `Result: PASSED (with skipped checks)`; `config integration` and `checkov`
  were skipped by the gate itself.
- Related rules checked: `prompts/planning/prompt.md` ("Completable by the
  implementing run", `Requires deployment of`), `prompts/grill-me/prompt.md`
  (repository-completable accepted scope), `prompts/issue/prompt.md`
  (`external:` and `Requires deployment of #N`), `DESIGN-PRINCIPLES.md` "Unmet
  acceptance criteria are named, never a follow-up issue". The intake split
  happens before implementation, so it is not a remainder follow-up. I checked
  the new rule against this PR's own diff and found nothing it would flag.

### Not done

- The criteria marked partial above: no clarify path; existing in-milestone
  evidence issues are not migrated; no milestone-rollup or PR-gate fixture;
  #5892's path does not exist yet.
- Not run against live GitHub; the filing path ran only against the in-repo fake
  gh.
